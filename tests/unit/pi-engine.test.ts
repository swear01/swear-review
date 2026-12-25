import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { blockedPath, type PiAgentInput, type PiAgentResult } from '../../src/review/pi-agent.js';
import { PI_ENGINE_VERSION, findSecondsFor, groupDuplicates, parseFindings, parseJson, runPiReview } from '../../src/review/pi-engine.js';
import { createLogger } from '../../src/util/logger.js';
import { cleanupLocalRepo, createLocalRepo, type LocalRepo } from '../helpers/local-repo.js';

let repo: LocalRepo;
let workspaceDir: string;
beforeAll(() => { repo = createLocalRepo(); });
afterAll(() => cleanupLocalRepo(repo));
beforeEach(() => { workspaceDir = mkdtempSync(path.join(tmpdir(), 'swear-pi-')); });
afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

const finding = (title: string, extra: Record<string, unknown> = {}) => ({ path: 'src/main.ts', line: 9, severity: 'high', category: 'bug', title, body: `${title} body`, ...extra });
const step = (prompt: string) => prompt.includes('### Finding') ? 'verify' : prompt.includes('Group the ones') ? 'merge'
  : prompt.includes('wrong results') ? 'logic' : prompt.includes('state over time') ? 'state' : 'contract';

function review(answer: (step: string, input: PiAgentInput) => string | Error, extra: { split?: number; verifyModel?: string; signal?: AbortSignal; baseSha?: string } = {}) {
  const calls: Array<{ step: string; input: PiAgentInput }> = [];
  const runner = {
    verifyModel: extra.verifyModel,
    async run(input: PiAgentInput): Promise<PiAgentResult> {
      calls.push({ step: step(input.prompt), input });
      const text = answer(step(input.prompt), input);
      if (text instanceof Error) throw text;
      return { text, cut: false, seconds: 1, turns: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1 };
    },
  };
  const result = runPiReview({
    runner, repoDir: repo.dir, workspaceDir, baseSha: extra.baseSha ?? repo.baseSha, headSha: repo.headSha, model: 'm', gitEnv: process.env,
    findSeconds: 100, verifySeconds: 20, split: extra.split ?? 1, blockCategories: ['bug', 'security'], signal: extra.signal, log: createLogger('silent'),
  });
  return { result, calls };
}
const none = '{"findings":[]}';

describe('findSecondsFor', () => {
  const pr = (...changes: number[]) => ({ files: changes.map((n, i) => ({ path: `f${i}`, changes: n, binary: false })), omitted: [] as string[] });
  it('gives small pull requests less time and large or unattached ones all of it', () => {
    expect(findSecondsFor(pr(8), 240)).toBe(110);
    expect(findSecondsFor(pr(200, 100), 240)).toBe(180);
    expect(findSecondsFor(pr(5000), 240)).toBe(240);
    expect(findSecondsFor({ ...pr(1), omitted: ['f0'] }, 240)).toBe(240);
    expect(findSecondsFor(pr(8), 60)).toBe(60);
  });
});

describe('runPiReview', () => {
  it('keeps confirmed findings and drops refuted ones', async () => {
    const { result } = review((s, input) => {
      if (s === 'logic') return `Here it is:\n\`\`\`json\n${JSON.stringify({ findings: [finding('Real {brace}'), finding('Wrong')] })}\n\`\`\``;
      if (s === 'verify') return JSON.stringify({ verdict: input.prompt.includes('Wrong') ? 'drop' : 'keep', proof: 'repository', why: 'src/main.ts:9' });
      return none;
    });
    expect(await result).toMatchObject({ status: 'complete', engine: PI_ENGINE_VERSION, comments: [{ path: 'src/main.ts', startLine: 9, title: 'Real {brace}', category: 'bug', severity: 'high' }] });
  });

  it('keeps a finding when its verification fails or gives no verdict', async () => {
    const { result } = review((s, input) => {
      if (s === 'logic') return JSON.stringify({ findings: [finding('A'), finding('B')] });
      if (s === 'verify') return input.prompt.includes('A body') ? new Error('gateway down') : 'I am not sure';
      return s === 'merge' ? '{"groups":[]}' : none;
    });
    // Nothing confirmed the claimed "high", so it is not published as such.
    expect((await result).comments.map((c) => [c.title, c.severity])).toEqual([['A', 'medium'], ['B', 'medium']]);
  });

  it('retries a pass once with half the time and then succeeds', async () => {
    let tries = 0;
    const { result, calls } = review((s) => (s === 'state' && ++tries === 1 ? 'thinking...' : none));
    expect((await result).status).toBe('complete');
    expect(calls.filter((c) => c.step === 'state').map((c) => c.input.softSeconds)).toEqual([100, 50]);
  });

  it('reports a pass without a result as partial, never as a clean review', async () => {
    const { result } = review((s) => (s === 'state' ? new Error('HTTP 429') : none));
    expect(await result).toMatchObject({ status: 'partial', coverage: { selected: 3, completed: 2, failed: 1 }, message: expect.stringContaining('state: HTTP 429') });
    const all = review(() => 'nothing useful');
    expect((await all.result).status).toBe('failed');
  });

  it('gives a problem reported by several passes one verdict', async () => {
    const { result, calls } = review((s) => {
      if (s === 'logic') return JSON.stringify({ findings: [finding('Low copy', { severity: 'low' })] });
      if (s === 'contract') return JSON.stringify({ findings: [finding('High copy')] });
      if (s === 'verify') return '{"verdict":"keep","why":"x"}';
      return s === 'merge' ? '{"groups":[[1,2]]}' : none;
    });
    expect((await result).comments.map((c) => c.title)).toEqual(['High copy']);
    const checks = calls.filter((c) => c.step === 'verify').map((c) => c.input.prompt);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain('Low copy body');
  });

  it('publishes the severity of the verifier, and no "high" that rests on a fact from memory', async () => {
    const { result } = review((s, input) => {
      if (s === 'logic') return JSON.stringify({ findings: [finding('Small'), finding('Memory'), finding('Unstated'), finding('Proven', { severity: 'low' })] });
      if (s === 'verify') {
        const [severity, proof] = input.prompt.includes('Small body') ? ['low', 'repository'] : input.prompt.includes('Memory body') ? ['high', 'outside'] : input.prompt.includes('Unstated body') ? ['high', undefined] : ['high', 'repository'];
        return JSON.stringify({ verdict: 'keep', severity, proof, why: 'x' });
      }
      return s === 'merge' ? '{"groups":[]}' : none;
    });
    expect((await result).comments.map((c) => [c.title, c.severity])).toEqual([['Small', 'low'], ['Memory', 'medium'], ['Unstated', 'medium'], ['Proven', 'high']]);
  });

  it('checks findings with the separate verifier and falls back to the main model', async () => {
    const { result, calls } = review((s, input) => {
      if (s === 'logic') return JSON.stringify({ findings: [finding('Refused'), finding('Wrong')] });
      if (s !== 'verify') return s === 'merge' ? '{"groups":[]}' : none;
      if (input.prompt.includes('Refused body')) return input.useVerifyModel ? new Error('blocked') : '{"verdict":"keep","severity":"high","proof":"repository","why":"x"}';
      return '{"verdict":"drop","why":"x"}';
    }, { verifyModel: 'claude-x' });
    expect((await result).comments.map((c) => c.title)).toEqual(['Refused']);
    const used = (body: string) => calls.filter((c) => c.step === 'verify' && c.input.prompt.includes(body)).map((c) => c.input.useVerifyModel);
    expect(used('Refused body')).toEqual([true, false]);
    expect(used('Wrong body')).toEqual([true]);
    expect(calls.filter((c) => c.step !== 'verify').every((c) => !c.input.useVerifyModel)).toBe(true);
  });

  it('ignores a background file that links out of the checkout', async () => {
    mkdirSync(path.join(repo.dir, '.opencodereview'));
    symlinkSync('/etc/hostname', path.join(repo.dir, '.opencodereview/background.md'));
    try {
      expect((await review(() => none).result).status).toBe('complete');
    } finally {
      rmSync(path.join(repo.dir, '.opencodereview'), { recursive: true });
    }
  });

  it('limits how many findings of one pass are verified', async () => {
    const { result, calls } = review((s) => {
      if (s === 'logic') return JSON.stringify({ findings: Array.from({ length: 40 }, (_, i) => finding(`F${i}`)) });
      return s === 'verify' ? '{"verdict":"keep","why":"x"}' : s === 'merge' ? '{"groups":[]}' : none;
    });
    expect(await result).toMatchObject({ message: expect.stringContaining('25 more reported') });
    expect((await result).comments).toHaveLength(15);
    expect(calls.filter((c) => c.step === 'verify')).toHaveLength(15);
  });

  it('gives each file group its own passes', async () => {
    const { result, calls } = review(() => none, { split: 2 });
    await result;
    expect(calls).toHaveLength(3); // one changed file cannot be split
  });

  it('skips an empty range without calling the model', async () => {
    const { result, calls } = review(() => none, { baseSha: repo.headSha });
    expect((await result).status).toBe('skipped');
    expect(calls).toHaveLength(0);
  });

  it('stops when the review is cancelled', async () => {
    const ac = new AbortController();
    const { result } = review(() => { ac.abort(); return new Error('aborted'); }, { signal: ac.signal });
    await expect(result).rejects.toThrow();
  });
});

describe('answer parsing', () => {
  it('uses the last matching object and rejects unusable answers', () => {
    expect(parseJson('draft {"findings":[1]} final {"findings":[2]} done}', 'findings')).toEqual({ findings: [2] });
    expect(parseFindings('no json')).toBeUndefined();
    expect(parseFindings('{"findings":"none"}')).toBeUndefined();
    expect(parseFindings('{"findings":[{"title":"no path"}]}')).toBeUndefined();
    expect(parseFindings('{"findings":[{"path":"./a.ts","line":"12","category":"odd","body":"b"}]}')).toMatchObject([{ path: 'a.ts', startLine: 12, category: 'bug' }]);
  });

  it('groups duplicates and ignores malformed groups', () => {
    const findings = [{ path: 'a', message: '1' }, { path: 'b', message: '2' }];
    const apart = findings.map((f) => [f]);
    expect(groupDuplicates(findings, { groups: [[1, 9]] }, ['bug'])).toEqual(apart);
    expect(groupDuplicates(findings, undefined, ['bug'])).toEqual(apart);
    const mixed = [{ path: 'a', message: '1', category: 'performance', severity: 'high' }, { path: 'a', message: '2', category: 'bug', severity: 'low' }];
    expect(groupDuplicates(mixed, { groups: [[1, 2]] }, ['bug'])).toEqual([[mixed[1], mixed[0]]]);
    expect(groupDuplicates(mixed, { groups: [[1, 2]] }, ['performance'])).toEqual([[mixed[0], mixed[1]]]);
    expect(groupDuplicates(findings, { groups: [[1, 2], [2, 1]] }, ['bug'])).toEqual([findings]);
    const three = [...findings, { path: 'c', message: '3' }];
    expect(groupDuplicates(three, { groups: [[1, 2], [1, 3]] }, ['bug'])).toEqual([three]);
    expect(groupDuplicates(three, { groups: [[3, 2]] }, ['bug'])).toEqual([[three[0]], [three[1], three[2]]]);
  });
});

describe('blockedPath', () => {
  it('allows only the checkout and the listed files, and resolves symlinks', () => {
    const root = realpathSync(workspaceDir);
    const checkout = path.join(root, 'repo');
    const sibling = path.join(root, 'repo-other');
    mkdirSync(path.join(checkout, 'src'), { recursive: true });
    mkdirSync(sibling);
    writeFileSync(path.join(checkout, 'src/a.ts'), '');
    writeFileSync(path.join(root, 'secret.env'), 'KEY=1');
    writeFileSync(path.join(root, 'review.diff'), '');
    symlinkSync(path.join(root, 'secret.env'), path.join(checkout, 'link.txt'));
    symlinkSync(root, path.join(checkout, 'linkdir'));
    const check = (p: unknown) => blockedPath(p, checkout, [path.join(root, 'review.diff')]);
    for (const ok of [undefined, '.', 'src/a.ts', path.join(checkout, 'src'), path.join(root, 'review.diff')]) expect(check(ok)).toBeUndefined();
    for (const bad of ['..', '../secret.env', '../repo-other', '/etc/passwd', '~/.ssh', '@/etc/passwd', 'link.txt', 'linkdir', 'linkdir/secret.env', 'missing.ts', 42]) expect(check(bad), String(bad)).toBeTypeOf('string');
  });
});
