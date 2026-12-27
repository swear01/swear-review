import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { PiAgentInput, PiAgentResult } from './pi-agent.js';

const PROVIDER = 'opencode';
const AGENT = 'review';
const NO_THINKING = 'no-thinking';
const START_TIMEOUT_MS = 30_000;
const POLL_MS = 500;
/** Same cut as the Pi runner: a step may run past the soft limit by this share, at most 45 s. */
const CUT_AFTER_SHARE = 0.2;
const MAX_CUT_AFTER_S = 45;
const CLOSING_MARGIN_S = 10;
const WRITE_UP_S = 75;
/** An interrupted session must become idle within this time. */
const INTERRUPT_MS = 15_000;
const LIMIT_ERROR = /FreeUsageLimitError|usage (limit|exceeded)/i;
const NOTES_CHARS = 20_000;
/**
 * The free model has a context of 200,000 tokens, and OpenCode summarizes the conversation from about
 * 168,000. A longer prompt is summarized before the first step, which removes the attached diff. This
 * size (at most about 70,000 tokens) leaves room to read the repository.
 */
const MAX_PROMPT_BYTES = 200_000;

/** The free allowance of an account is used up. */
export class FreeLimitError extends Error {}

export function assertPromptFits(prompt: string): void {
  const bytes = Buffer.byteLength(prompt);
  if (bytes > MAX_PROMPT_BYTES) throw new Error(`the prompt is too long for the free model: ${bytes} bytes`);
}

export interface OpenCodeOptions {
  binary: string;
  model: string;
  apiKey: string;
  repoDir: string;
  /** Private to one job; holds the session database. */
  homeDir: string;
  /** Files outside the repository that agents may read. */
  extraFiles: string[];
  /** Tests replace the sandbox and the endpoint. */
  sandbox?: boolean;
  baseUrl?: string;
}

interface ApiError {
  message: string;
  response?: { body: string };
}
interface Message {
  id: string;
  type: string;
  content?: Array<{ type: string; text?: string }>;
  finish?: string;
  tokens?: { input: number; output: number; reasoning: number; cache?: { read?: number } };
  error?: ApiError;
  /** Set while OpenCode waits before it repeats a failed request. */
  retry?: { error: ApiError };
}

/** Three read-only tools and a one-line prompt; the task itself is the same prompt that Pi gets. */
export function openCodeConfig(model: string, extraFiles: string[], baseUrl?: string): Record<string, unknown> {
  const rule = (action: string, effect: 'allow' | 'deny', resource = '*') => ({ action, resource, effect });
  return {
    share: 'disabled', update: 'disable', snapshots: false, lsp: false, formatter: false,
    model: `${PROVIDER}/${model}`,
    default_agent: AGENT,
    providers: {
      [PROVIDER]: {
        ...(baseUrl ? { settings: { baseURL: baseUrl } } : {}),
        models: { [model]: { variants: [{ id: 'high', settings: { reasoningEffort: 'high' } }, { id: 'low', settings: { reasoningEffort: 'low' } }, { id: NO_THINKING, body: { thinking: { type: 'disabled' } } }] } },
      },
    },
    agents: {
      [AGENT]: {
        mode: 'primary',
        system: 'You are a code review agent. Use the read, grep and glob tools to inspect the repository.',
        // The last matching rule wins.
        permissions: [
          rule('*', 'deny'), rule('read', 'allow'), rule('grep', 'allow'), rule('glob', 'allow'), rule('external_directory', 'deny'),
          ...extraFiles.map((file) => rule('external_directory', 'allow', path.join(path.dirname(file), '*'))),
        ],
      },
    },
  };
}

/**
 * OpenCode's grep follows a link in the checkout even when its target may not be read directly. Such a
 * link reached the account's key in `/proc/self/environ`, so a checkout with a link that leaves it, or
 * that cannot be resolved here, is not opened.
 */
export async function assertNoOutsideLinks(repoDir: string, signal?: AbortSignal): Promise<void> {
  const root = realpathSync(repoDir);
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-s', '-z'], { cwd: root, signal, maxBuffer: 256 * 1024 * 1024 });
  for (const entry of stdout.split('\0')) {
    if (!entry.startsWith('120000 ')) continue;
    const link = entry.slice(entry.indexOf('\t') + 1);
    let target: string | undefined;
    try { target = realpathSync(path.join(root, link)); } catch { /* dangling here, but perhaps not in the sandbox */ }
    if (target === undefined || !(target === root || target.startsWith(root + path.sep))) throw new Error(`the checkout has a link that leaves it: ${link}`);
  }
}

/**
 * The process only sees the system libraries, its own binary and home, the checkout and the listed
 * files. OpenCode does not start without /proc, which shows its environment and so the account's key;
 * the `external_directory` rule and `assertNoOutsideLinks` keep agents away from it.
 */
export function sandboxArgs(options: Pick<OpenCodeOptions, 'binary' | 'repoDir' | 'homeDir' | 'extraFiles'>): string[] {
  const readOnly = ['/usr', options.binary, options.repoDir, ...options.extraFiles];
  const optional = ['/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/hosts'];
  return [
    '--unshare-all', '--share-net', '--die-with-parent', '--new-session',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...readOnly.flatMap((file) => ['--ro-bind', file, file]),
    ...optional.flatMap((file) => ['--ro-bind-try', file, file]),
    '--bind', options.homeDir, options.homeDir,
    '--chdir', options.repoDir,
    options.binary,
  ];
}

/** One OpenCode server for one review job; every agent gets its own session on it. */
export class OpenCodeServer {
  private constructor(private readonly child: ChildProcess, private readonly url: string, private readonly auth: string, private readonly model: string, private readonly repoDir: string) {}

  static async start(options: OpenCodeOptions, signal?: AbortSignal): Promise<OpenCodeServer> {
    signal?.throwIfAborted();
    await assertNoOutsideLinks(options.repoDir, signal);
    mkdirSync(options.homeDir, { recursive: true, mode: 0o700 });
    const real = { ...options, binary: realpathSync(options.binary), repoDir: realpathSync(options.repoDir), homeDir: realpathSync(options.homeDir), extraFiles: options.extraFiles.map((file) => realpathSync(file)) };
    const password = randomBytes(24).toString('hex');
    const serve = ['serve', '--hostname', '127.0.0.1', '--port', '0'];
    const [command, args] = options.sandbox === false ? [real.binary, serve] : ['bwrap', [...sandboxArgs(real), ...serve]];
    const child = spawn(command, args, {
      cwd: real.repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Only what OpenCode needs: the service's own secrets stay out. The key is not an argument, so `ps` does not show it.
      env: {
        PATH: '/usr/bin:/bin', HOME: real.homeDir,
        OPENCODE_API_KEY: options.apiKey,
        OPENCODE_PASSWORD: password,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeConfig(options.model, real.extraFiles, options.baseUrl)),
        // The checkout must not bring its own configuration, plugins or instructions.
        OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_FILEWATCHER: '1',
      },
    });
    let output = '';
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenCode did not start: ${output.slice(-300)}`)), START_TIMEOUT_MS);
      const read = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-4000);
        const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(match[1]!); }
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', read);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`OpenCode exited with code ${code}: ${output.slice(-300)}`)); });
    }).catch((err: unknown) => {
      child.kill('SIGKILL');
      throw err;
    });
    return new OpenCodeServer(child, url, `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, options.model, real.repoDir);
  }

  stop(): void {
    this.child.kill('SIGKILL');
  }

  private async call<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(this.url + route, {
      method,
      headers: { authorization: this.auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`OpenCode ${method} ${route.replace(/ses_\w+/, ':id')}: ${response.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async messages(session: string, query: string, signal?: AbortSignal): Promise<{ data: Message[]; cursor: { next?: string | null } }> {
    return this.call('GET', `/api/session/${session}/message?${query}`, undefined, signal);
  }

  /** Sends one prompt and waits until the session is idle, `stopWhen` holds, or a limit is hit. Returns the model's steps. */
  private async prompt(session: string, text: string, variant: string, stopWhen: (step: string | undefined) => boolean, signal?: AbortSignal): Promise<{ steps: Message[]; cut: boolean }> {
    const route = `/api/session/${session}`;
    await this.call('POST', `${route}/model`, { model: { providerID: PROVIDER, id: this.model, variant } }, signal);
    const before = (await this.messages(session, 'limit=1&order=desc', signal)).data[0]?.id;
    await this.call('POST', `${route}/prompt`, { text }, signal);
    let cutSince: number | undefined;
    for (;;) {
      await sleep(POLL_MS, undefined, { signal });
      const newest = (await this.messages(session, 'limit=1&order=desc', signal)).data[0];
      const last = newest?.id === before ? undefined : newest;
      const failure = last?.retry?.error ?? last?.error;
      if (failure && LIMIT_ERROR.test(`${failure.message} ${failure.response?.body ?? ''}`)) {
        throw new FreeLimitError(failure.message.slice(0, 200));
      }
      if (last?.type === 'idle') break;
      if (cutSince !== undefined) {
        if (Date.now() - cutSince > INTERRUPT_MS) throw new Error('OpenCode did not stop when interrupted');
      } else if (stopWhen(last?.type === 'assistant' ? last.id : undefined)) {
        cutSince = Date.now();
        await this.call('POST', `${route}/interrupt`, undefined, signal);
      }
    }
    const cut = cutSince !== undefined;
    const steps: Message[] = [];
    for (let query = 'limit=50&order=desc'; ;) {
      const page = await this.messages(session, query, signal);
      for (const message of page.data) {
        if (message.id === before) return { steps: steps.reverse(), cut };
        if (message.type === 'assistant') steps.push(message);
      }
      if (!page.cursor.next || page.data.length === 0) return { steps: steps.reverse(), cut };
      query = `limit=50&cursor=${encodeURIComponent(page.cursor.next)}`;
    }
  }

  async run(input: PiAgentInput): Promise<PiAgentResult> {
    const started = Date.now();
    const elapsed = () => (Date.now() - started) / 1000;
    const result: PiAgentResult = { text: '', cut: false, seconds: 0, turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
    const read = (steps: Message[]) => {
      for (const { content = [], tokens } of steps) {
        result.turns++;
        result.toolCalls += content.filter((part) => part.type === 'tool').length;
        result.inputTokens += (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0);
        result.outputTokens += (tokens?.output ?? 0) + (tokens?.reasoning ?? 0);
      }
      const last = steps.at(-1);
      result.error = last?.error?.message.slice(0, 300);
      result.text = last?.error ? '' : (last?.content ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('');
    };

    const { id } = (await this.call<{ data: { id: string } }>('POST', '/api/session', { title: 'review', agent: AGENT, location: { directory: this.repoDir } }, input.signal)).data;
    const cutAt = input.softSeconds + Math.min(MAX_CUT_AFTER_S, input.softSeconds * CUT_AFTER_SHARE);
    let stepAtLimit: string | undefined;
    try {
      const first = await this.prompt(id, input.tools === false ? `${input.prompt}\n\nDo not call tools.` : input.prompt, input.thinking ?? 'high', (step) => {
        if (elapsed() > input.softSeconds - CLOSING_MARGIN_S) stepAtLimit ??= step;
        // Let the step in progress finish, then stop before the next one gets far.
        return elapsed() > cutAt || (stepAtLimit !== undefined && step !== undefined && step !== stepAtLimit);
      }, input.signal);
      result.cut = first.cut;
      read(first.steps);
      if (first.cut || (!result.error && !result.text.includes('}'))) {
        result.cut = true;
        const closing = Date.now();
        const last = await this.prompt(id, `Time is up. Your unfinished notes:\n${notesOf(first.steps)}\n\nReply now with only the final JSON in the format asked for. Include only what these notes and your earlier steps established: at most 8 findings, the most important first, each body under 100 words. Do not call tools.`, NO_THINKING, () => Date.now() - closing > WRITE_UP_S * 1000, input.signal);
        read(last.steps);
        if (last.cut) result.text = '';
      }
      return result;
    } finally {
      result.seconds = Math.round(elapsed());
      // Also ends OpenCode's own retries of a request that will not succeed.
      await this.call('POST', `/api/session/${id}/interrupt`).catch(() => undefined);
    }
  }
}

/** The latest thinking or text, which an interrupted step would otherwise lose. */
function notesOf(steps: Message[]): string {
  const texts = steps.map(({ content = [] }) => content.filter((part) => part.type === 'reasoning' || part.type === 'text').map((part) => part.text ?? '').join('\n'));
  return (texts.findLast((text) => text.trim()) ?? '').slice(-NOTES_CHARS);
}
