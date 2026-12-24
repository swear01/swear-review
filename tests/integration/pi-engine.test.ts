import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/config/schema.js';
import { FakeGitHubApi } from '../helpers/fake-github.js';
import { createHarness, prEventPayload, waitFor } from '../helpers/harness.js';
import { cleanupLocalRepo, createLocalRepo, type LocalRepo } from '../helpers/local-repo.js';

interface ModelRequest { headers: IncomingMessage['headers']; body: { messages: Array<{ role: string; content: unknown }>; max_tokens: number; reasoning_effort?: string; thinking?: { type: string } }; text: string }
type Reply = { status: number } | { hang: true } | { drop: string } | { text?: string; thinking?: string; finish?: string; tool?: { name: string; args: unknown } };

let repo: LocalRepo;
let root: string;
let server: Server;
let requests: ModelRequest[];
let reply: (request: ModelRequest) => Reply;

beforeEach(async () => {
  repo = createLocalRepo();
  root = mkdtempSync(path.join(tmpdir(), 'swear-pi-e2e-'));
  requests = [];
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const request: ModelRequest = { headers: req.headers, body, text: JSON.stringify(body.messages) };
      requests.push(request);
      const r = reply(request);
      if ('status' in r) { res.writeHead(r.status, { 'content-type': 'application/json' }).end('{"error":{"message":"refused"}}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if ('hang' in r) { send({ role: 'assistant', reasoning_content: 'still thinking' }); return; }
      if ('drop' in r) { send({ role: 'assistant', reasoning_content: r.drop }); res.end('data: {"error":{"message":"unexpected EOF","type":"server_error"}}\n\n'); return; }
      if (r.thinking) send({ role: 'assistant', reasoning_content: r.thinking });
      if (r.text) send({ role: 'assistant', content: r.text });
      if (r.tool) send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] });
      send({}, r.finish ?? (r.tool ? 'tool_calls' : 'stop'));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  cleanupLocalRepo(repo);
  rmSync(root, { recursive: true, force: true });
});

async function run(configure?: (config: AppConfig) => void, during?: (harness: ReturnType<typeof createHarness>) => Promise<void>) {
  const config = FakeGitHubApi.config({ binary: '/nonexistent/ocr', workspaceDir: path.join(root, 'ws'), cloneTemplate: `file://${repo.bareDir}` });
  config.review.engine = 'pi';
  config.llm.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
  configure?.(config);
  const github = new FakeGitHubApi();
  github.prBaseSha = repo.baseSha;
  github.prHeadSha = repo.headSha;
  const harness = createHarness(config, github);
  try {
    const event = prEventPayload();
    event.pull_request = { ...(event.pull_request as object), head: { sha: repo.headSha }, base: { sha: repo.baseSha } };
    await harness.scheduler.handleEvent('pull_request', event);
    await during?.(harness);
    await waitFor(() => ['completed', 'failed', 'cancelled'].includes(harness.db.getLatestJob('test-owner', 'demo', 42)?.status ?? ''), 60_000);
    const job = harness.db.getLatestJob('test-owner', 'demo', 42)!;
    const summary = [...github.callsTo('issues.createComment'), ...github.callsTo('issues.updateComment')].map((c) => String(c.params.body)).join('\n');
    return { job, github, summary, run: harness.db.getRun(job.review_run_id!)! };
  } finally {
    harness.cleanup();
  }
}

const isVerify = (r: ModelRequest) => r.text.includes('### Finding');
const isLogic = (r: ModelRequest) => r.text.includes('wrong results');
const findings = JSON.stringify({ findings: [{ path: 'src/main.ts', line: 9, severity: 'high', category: 'bug', title: 'Bad call', body: 'It breaks.' }] });

describe('Pi engine through the worker', () => {
  it('publishes a verified finding, isolates conversations and reads only the checkout', async () => {
    writeFileSync(path.join(root, 'secret.txt'), 'TOP-SECRET');
    reply = (r) => {
      if (isVerify(r)) return { text: '{"verdict":"keep","why":"src/main.ts:9"}' };
      if (!isLogic(r)) return { text: '{"findings":[]}' };
      const tools = r.body.messages.filter((m) => m.role === 'tool').length;
      if (tools === 0) return { tool: { name: 'read', args: { path: path.join(root, 'secret.txt') } } };
      if (tools === 1) return { tool: { name: 'read', args: { file_path: path.join(root, 'secret.txt') } } };
      if (tools === 2) return { tool: { name: 'grep', args: { pattern: 'SECRET', path: root } } };
      if (tools === 3) return { tool: { name: 'read', args: { path: 'src/main.ts' } } };
      return { text: findings };
    };
    const { job, github, summary, run: record } = await run();
    expect(job.status).toBe('completed');
    expect(summary).toContain('Engine: Pi ');
    expect(record.ocr_version).toMatch(/^Pi \d/);
    const comments = github.callsTo('pulls.createReview').flatMap((c) => c.params.comments as Array<Record<string, unknown>>);
    expect(comments).toMatchObject([{ path: 'src/main.ts', line: 9 }]);
    expect(comments[0]).not.toHaveProperty('start_line');
    expect(String(comments[0]!.body)).toContain('**Bad call**');
    const all = requests.map((r) => r.text).join('\n');
    expect(all).not.toContain('TOP-SECRET');
    expect(all).toContain('outside the repository under review');
    expect(all).toContain('return trimmed.toUpperCase()');
    const sessions = new Set(requests.map((r) => r.headers['x-opencode-session']));
    expect(sessions.size).toBe(4); // three passes and one verification
    expect(new Set(requests.filter(isLogic).map((r) => r.headers['x-opencode-session'])).size).toBe(1);
    expect(requests.every((r) => r.headers['user-agent'] === 'swear-review' && r.headers['x-session-id'] === r.headers['x-opencode-session'])).toBe(true);
    expect(requests.every((r) => r.headers.authorization === 'Bearer test-opencode-key')).toBe(true);
  }, 90_000);

  it('continues from its notes when a step hits the token limit', async () => {
    reply = (r) => {
      if (!isLogic(r)) return { text: isVerify(r) ? '{"verdict":"keep","why":"x"}' : '{"findings":[]}' };
      return r.text.includes('Your unfinished notes') ? { text: findings } : { thinking: 'NOTE-42 the call is wrong', finish: 'length' };
    };
    const { job, github } = await run();
    expect(job.status).toBe('completed');
    expect(requests.some((r) => r.text.includes('NOTE-42'))).toBe(true);
    expect(github.callsTo('pulls.createReview')).toHaveLength(1);
  }, 90_000);

  it('writes up its notes without thinking when a step ends with no answer', async () => {
    reply = (r) => {
      if (!isLogic(r)) return { text: isVerify(r) ? '{"verdict":"keep","why":"x"}' : '{"findings":[]}' };
      return r.text.includes('Time is up') ? { text: findings } : { thinking: 'NOTE-43', text: 'I will look further.' };
    };
    const { job, github } = await run((config) => { config.pi.no_thinking_params = [{ thinking: { type: 'disabled' }, reasoning_effort: 'off' }]; });
    expect(job.status).toBe('completed');
    const logic = requests.filter(isLogic);
    expect(logic).toHaveLength(2);
    expect(logic[0]!.body).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
    expect(logic[1]!.body).toMatchObject({ thinking: { type: 'disabled' }, reasoning_effort: 'off' });
    expect(logic[1]!.text).toContain('NOTE-43');
    expect(github.callsTo('pulls.createReview')).toHaveLength(1);
  }, 90_000);

  it.each(['write-up', 'cut step'])('tries the next no-thinking parameters when a backend rejects the first (%s)', async (mode) => {
    reply = (r) => {
      if (!isLogic(r)) return { text: isVerify(r) ? '{"verdict":"keep","why":"x"}' : '{"findings":[]}' };
      if (r.body.reasoning_effort === 'off') return { status: 400 };
      if (r.body.reasoning_effort === 'none') return { text: findings };
      return mode === 'write-up' ? { thinking: 'NOTE-44', text: 'I will look further.' } : { thinking: 'NOTE-44', finish: 'length' };
    };
    const { job, github } = await run((config) => {
      config.pi.no_thinking_params = [{ reasoning_effort: 'off' }, { reasoning_effort: 'none' }];
      if (mode === 'cut step') config.pi.find_seconds = 5; // closing from the first step
    });
    expect(job.status).toBe('completed');
    const logic = requests.filter(isLogic);
    expect(logic.map((r) => r.body.reasoning_effort).slice(-2)).toEqual(['off', 'none']);
    expect(logic.at(-1)!.text).toMatch(/Your unfinished notes:\\nNOTE-44/);
    expect(github.callsTo('pulls.createReview')).toHaveLength(1);
  }, 90_000);

  it('continues the same conversation after the connection drops mid-answer', async () => {
    let dropped = false;
    reply = (r) => {
      if (!isLogic(r)) return { text: isVerify(r) ? '{"verdict":"keep","why":"x"}' : '{"findings":[]}' };
      if (!r.body.messages.some((m) => m.role === 'tool')) return { tool: { name: 'read', args: { path: 'src/main.ts' } } };
      if (dropped) return { text: findings };
      dropped = true;
      return { drop: 'NOTE-45' };
    };
    const { job, github } = await run();
    expect(job.status).toBe('completed');
    const logic = requests.filter(isLogic);
    expect(new Set(logic.map((r) => r.headers['x-opencode-session'])).size).toBe(1);
    expect(logic.at(-1)!.text).toContain('NOTE-45');
    expect(logic.at(-1)!.body.messages.some((m) => m.role === 'tool')).toBe(true);
    expect(github.callsTo('pulls.createReview')).toHaveLength(1);
  }, 90_000);

  it('fails the check and does not record a reviewed head when a pass gives no result', async () => {
    reply = (r) => (isLogic(r) ? { status: 400 } : { text: '{"findings":[]}' });
    const { job, github, summary } = await run();
    expect(job.status).toBe('failed');
    expect(summary).toContain('1 of 3 review passes gave no result');
    expect(github.callsTo('checks.update').at(-1)?.params.conclusion).not.toBe('success');
  }, 90_000);

  it('stops the model requests when the review is superseded', async () => {
    reply = () => ({ hang: true });
    const { job } = await run(undefined, async (harness) => {
      await waitFor(() => requests.length === 3);
      harness.worker.requestCancel(harness.db.getLatestJob('test-owner', 'demo', 42)!.id);
    });
    expect(job.status).toBe('cancelled');
    expect(requests).toHaveLength(3);
  }, 90_000);
});
