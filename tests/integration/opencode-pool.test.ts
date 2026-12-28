import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../../src/config/schema.js';
import { OpenCodeServer, openCodeConfig, sandboxArgs, type OpenCodeOptions } from '../../src/review/opencode-agent.js';
import { nextReset, OPENCODE_ENGINE, OpenCodePool, type FreeJob } from '../../src/review/opencode-pool.js';
import type { PiAgentInput, PiAgentResult } from '../../src/review/pi-agent.js';
import { runPiReview } from '../../src/review/pi-engine.js';
import { createLogger } from '../../src/util/logger.js';
import { cleanupLocalRepo, createLocalRepo, type LocalRepo } from '../helpers/local-repo.js';

const fake = fileURLToPath(new URL('../helpers/fake-opencode.mjs', import.meta.url));
let binary: string;
const log = createLogger('silent');
let repo: LocalRepo;
let root: string;
beforeEach(() => {
  repo = createLocalRepo();
  root = mkdtempSync(path.join(tmpdir(), 'swear-oc-'));
  // The server gets a bare PATH, which need not contain node.
  binary = path.join(root, 'opencode');
  writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o755 });
});
afterEach(() => {
  cleanupLocalRepo(repo);
  rmSync(root, { recursive: true, force: true });
});

const start = (options: OpenCodeOptions, signal?: AbortSignal) => OpenCodeServer.start({ ...options, sandbox: false }, signal);
const pool = (keys: string[], config = {}) => new OpenCodePool({ ...defaultConfig().opencode, enabled: true, binary, ...config }, keys, start);
const job = (extra: Partial<FreeJob> = {}): FreeJob => ({ prNumber: 0, isPublic: true, changedLines: 10, homeDir: path.join(root, 'home'), repoDir: repo.dir, ...extra });
const answer = (text: string): PiAgentResult => ({ text, cut: false, seconds: 0, turns: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1 });
function gateway(verifyModel?: string) {
  const run = vi.fn(async (input: PiAgentInput) => answer(input.tools === false ? '{"groups":[[1,2]]}' : input.prompt.includes('### Finding') ? '{"verdict":"keep","why":"src/main.ts:9"}' : '{"findings":[{"path":"src/main.ts","line":9,"severity":"high","category":"bug","title":"Bad call","body":"It breaks."}]}'));
  return { run, verifyModel };
}
const review = (runner: ReturnType<OpenCodePool['forJob']>, seconds = 30) => runPiReview({
  runner, repoDir: repo.dir, workspaceDir: root, baseSha: repo.baseSha, headSha: repo.headSha, model: 'm', gitEnv: process.env,
  findSeconds: seconds, verifySeconds: seconds, split: 1, blockCategories: [], log,
}).finally(() => runner.close());
const starts = () => (existsSync(path.join(root, 'home/starts')) ? readFileSync(path.join(root, 'home/starts'), 'utf8').trim().split('\n') : []);
const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };

describe('free OpenCode model', () => {
  it('reviews with one server, leaves the gateway alone and stops the server', async () => {
    const pi = gateway();
    const result = await review(pool(['ok']).forJob(job(), pi, 'Pi x', log));
    expect(result).toMatchObject({ status: 'complete', engine: OPENCODE_ENGINE, comments: [] });
    expect(pi.run).not.toHaveBeenCalled();
    expect(starts()).toHaveLength(1);
    await vi.waitFor(() => expect(alive(starts()[0]!)).toBe(false));
  });

  it('completes the same review on the gateway when the allowance ends in the middle, and rests only that account', async () => {
    const accounts = pool(['limit-after-1', 'ok']);
    const pi = gateway();
    const result = await review(accounts.forJob(job(), pi, 'Pi x', log));
    expect(result).toMatchObject({ status: 'complete', engine: `${OPENCODE_ENGINE} + Pi x`, coverage: { selected: 3, completed: 3, failed: 0 } });
    expect(result.comments).toMatchObject([{ path: 'src/main.ts', startLine: 9 }]);
    expect(starts()).toHaveLength(1);

    await review(accounts.forJob(job({ prNumber: 2 }), pi, 'Pi x', log));
    expect(starts()).toHaveLength(1);
    expect((await review(accounts.forJob(job({ prNumber: 3 }), pi, 'Pi x', log))).engine).toBe(OPENCODE_ENGINE);
  });

  it('rests until the next 01:30 UTC', () => {
    const iso = (now: string) => new Date(nextReset(Date.parse(now))).toISOString();
    expect(iso('2026-12-27T18:12:00Z')).toBe('2026-12-28T01:30:00.000Z');
    // The allowance can return late, so a refusal just after midnight does not cost the whole day.
    expect(iso('2026-12-28T00:06:00Z')).toBe('2026-12-28T01:30:00.000Z');
    expect(iso('2026-12-28T01:30:00Z')).toBe('2026-12-29T01:30:00.000Z');
  });

  it('does not start OpenCode for a prompt that it would summarize', async () => {
    const pi = gateway();
    const accounts = pool(['ok']);
    const runner = accounts.forJob(job(), pi, 'Pi x', log);
    await runner.run({ prompt: '\u5b57'.repeat(70_000), repoDir: repo.dir, softSeconds: 5 });
    runner.close();
    expect(pi.run).toHaveBeenCalledOnce();
    expect(starts()).toHaveLength(0);
    // The account itself does not rest.
    expect((await review(accounts.forJob(job(), pi, 'Pi x', log))).engine).toBe(OPENCODE_ENGINE);
  });

  it('uses the gateway when OpenCode does not start', async () => {
    const pi = gateway();
    expect(await review(pool(['crash']).forJob(job(), pi, 'Pi x', log))).toMatchObject({ status: 'complete', engine: 'Pi x' });
  });

  it.each([['/proc/self/environ', false], ['/etc', false], ['../../nowhere', false], ['src/main.ts', true]])('opens a checkout with a link to %s: %s', async (target, opened) => {
    symlinkSync(target, path.join(repo.dir, 'link'));
    execFileSync('git', ['add', 'link'], { cwd: repo.dir });
    const pi = gateway();
    const runner = pool(['ok']).forJob(job(), pi, 'Pi x', log);
    await runner.run({ prompt: 'p', repoDir: repo.dir, softSeconds: 5 });
    runner.close();
    expect(starts()).toHaveLength(opened ? 1 : 0);
    expect(pi.run).toHaveBeenCalledTimes(opened ? 0 : 1);
  });

  it('goes on with the gateway when the server never answers', async () => {
    const pi = gateway();
    const runner = pool(['silent']).forJob(job(), pi, 'Pi x', log);
    await runner.run({ prompt: 'p', repoDir: repo.dir, softSeconds: 1 });
    runner.close();
    expect(pi.run).toHaveBeenCalledOnce();
  }, 30_000);

  it('writes up the notes of a step that runs out of time, with thinking off', async () => {
    const server = await start({ binary, model: 'm', apiKey: 'hang', repoDir: repo.dir, homeDir: path.join(root, 'home'), extraFiles: [] });
    try {
      const result = await server.run({ prompt: 'review', repoDir: repo.dir, softSeconds: 1 });
      expect(result).toMatchObject({ cut: true, error: undefined });
      expect(JSON.parse(result.text).findings[0]).toMatchObject({ title: 'from notes', body: 'no-thinking' });
    } finally {
      server.stop();
    }
  });

  it.each([
    ['private repository', {}, { isPublic: false }],
    ['large PR', { max_changed_lines: 9 }, {}],
    ['switched off', { enabled: false }, {}],
  ])('goes straight to the gateway: %s', async (_name, config, extra) => {
    const runner = pool(['ok'], config).forJob(job(extra), gateway(), 'Pi x', log);
    expect((await runner.run({ prompt: 'p', repoDir: repo.dir, softSeconds: 5 })).engine).toBeUndefined();
    runner.close();
    expect(starts()).toHaveLength(0);
  });

  it('limits the number of servers and frees the slot of a finished job', async () => {
    const accounts = pool(['ok'], { max_servers: 1 });
    const run = (runner: ReturnType<OpenCodePool['forJob']>) => runner.run({ prompt: 'p', repoDir: repo.dir, softSeconds: 5 });
    const first = accounts.forJob(job(), gateway(), 'Pi x', log);
    expect((await run(first)).engine).toBe(OPENCODE_ENGINE);
    expect((await run(accounts.forJob(job(), gateway(), 'Pi x', log))).engine).toBeUndefined();
    first.close();
    first.close();
    await vi.waitFor(async () => {
      const next = accounts.forJob(job(), gateway(), 'Pi x', log);
      const engine = (await run(next)).engine;
      next.close();
      expect(engine).toBe(OPENCODE_ENGINE);
    });
  });

  it('leaves checks by a separate model to the gateway', async () => {
    const pi = gateway('claude-x');
    const runner = pool(['ok']).forJob(job(), pi, 'Pi x', log);
    await runner.run({ prompt: 'p', repoDir: repo.dir, softSeconds: 5, useVerifyModel: true });
    runner.close();
    expect(pi.run).toHaveBeenCalledOnce();
  });

  it('allows three read-only tools and only the listed outside files', () => {
    const { permissions } = (openCodeConfig('m', ['/ws/review.diff']) as { agents: { review: { permissions: unknown[] } } }).agents.review;
    expect(permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' }, { action: 'grep', resource: '*', effect: 'allow' }, { action: 'glob', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'deny' }, { action: 'external_directory', resource: '/ws/*', effect: 'allow' },
    ]);
    const args = sandboxArgs({ binary: '/b', repoDir: '/ws/repo', homeDir: '/ws/home', extraFiles: ['/ws/review.diff'] });
    expect(args.filter((_, i) => args[i - 1] === '--bind')).toEqual(['/ws/home']);
    expect(args.filter((_, i) => args[i - 1] === '--ro-bind')).toEqual(['/usr', '/b', '/ws/repo', '/ws/review.diff']);
  });
});
