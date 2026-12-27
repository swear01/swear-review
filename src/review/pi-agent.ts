import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
  type AgentSession,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';

export const PI_VERSION = VERSION;

const PROVIDER = 'swear-review';
const CLAUDE_PROVIDER = 'swear-review-claude';
/** Conservative output speed (tokens/s) used to turn the remaining time into a token limit. */
const TOKENS_PER_SECOND = 60;
const MAX_STEP_TOKENS = 16_000;
const MIN_STEP_TOKENS = 3_000;
const CLOSING_TOKENS = 4_000;
/** Closing starts this long before the soft limit. */
const CLOSING_MARGIN_S = 10;
/** A step still running this share of the soft limit after it, at most 45 s, is cut and its notes are written up. */
const CUT_AFTER_SHARE = 0.2;
const MAX_CUT_AFTER_S = 45;
/** The write-up itself is cut after this. */
const WRITE_UP_S = 75;
const NOTES_CHARS = 20_000;
/** Waits before continuing after a dropped stream or while every key of the gateway is cooling down. */
const RESUME_WAITS_S = [5, 20, 60];
/** Errors that waiting does not fix. */
const PERMANENT_ERROR = /^4(?!08|25|29)\d\d\b/;

export interface PiModelConfig {
  /** Chat-completions URL, or its base URL. */
  url: string;
  model: string;
  apiKey: string;
  /** Request parameters that turn thinking off for the final write-up; the next entry is tried when a backend rejects one. */
  noThinkingParams: Record<string, unknown>[];
  /** Claude model that checks findings, reached through the Messages API of the same gateway. */
  verifyModel?: string;
}

export interface PiAgentInput {
  prompt: string;
  repoDir: string;
  /** Files outside the repository that the agent may read. */
  extraFiles?: string[];
  softSeconds: number;
  tools?: boolean;
  thinking?: 'low' | 'high';
  /** Run on the configured `verifyModel` instead of the main model. */
  useVerifyModel?: boolean;
  signal?: AbortSignal;
}

export interface PiAgentResult {
  text: string;
  /** What answered, when it was not the Pi runner. */
  engine?: string;
  /** Last provider or session error, when there was one. */
  error?: string;
  /** How often the conversation continued after a provider error. */
  resumed?: number;
  /** The time limit ended the investigation. */
  cut: boolean;
  seconds: number;
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
}

/** Returns why `requested` may not be read, or undefined when it is inside the repository. */
export function blockedPath(requested: unknown, repoDir: string, extraFiles: string[] = []): string | undefined {
  if (requested === undefined || requested === null || requested === '') return undefined;
  if (typeof requested !== 'string') return 'The path must be a string.';
  let real: string;
  let root: string;
  try {
    root = realpathSync(repoDir);
    // Resolving symlinks matters: a pull request can add a link to a file outside its checkout.
    // Pi also expands `~`, a leading `@` and look-alike characters; none of those resolve here.
    real = realpathSync(path.resolve(repoDir, requested));
  } catch {
    return `Path not found: ${requested}`;
  }
  if (real === root || real.startsWith(root + path.sep) || extraFiles.includes(real)) return undefined;
  return 'That path is outside the repository under review.';
}

interface Limits {
  closing: boolean;
  writeUp: boolean;
  /** Parameters that turn thinking off for the backend in use. */
  noThinking: Record<string, unknown>;
  /** Whether the latest request carried them. */
  sentNoThinking?: boolean;
}

/** One process-wide model connection; every agent gets its own conversation. */
export class PiAgentRunner {
  private constructor(private readonly runtime: ModelRuntime, private readonly model: string, private readonly agentDir: string, private readonly noThinkingParams: Record<string, unknown>[], private readonly resumeWaits: number[], readonly verifyModel?: string) {}

  static async create(config: PiModelConfig, agentDir: string, resumeWaits = RESUME_WAITS_S): Promise<PiAgentRunner> {
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    // Pi looks up its own `rg` and `fd` here instead of in the service user's ~/.pi.
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const runtime = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'), modelsPath: null, modelsStorePath: path.join(agentDir, 'models-store.json'), refreshOnCreate: false,
    });
    runtime.registerProvider(PROVIDER, {
      baseUrl: config.url.replace(/\/chat\/completions\/?$/, ''),
      // Pi expands `$NAME` and `!command` in this value, so the real key is set below instead.
      apiKey: 'set-at-runtime',
      api: 'openai-completions',
      models: [{
        id: config.model, name: config.model, reasoning: true, input: ['text'], contextWindow: 1_000_000, maxTokens: 384_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high' },
        compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' },
      }],
    });
    await runtime.setRuntimeApiKey(PROVIDER, config.apiKey);
    if (config.verifyModel) {
      runtime.registerProvider(CLAUDE_PROVIDER, {
        baseUrl: config.url.replace(/(\/v1)?(\/chat\/completions)?\/?$/, ''),
        apiKey: 'set-at-runtime',
        api: 'anthropic-messages',
        models: [{
          id: config.verifyModel, name: config.verifyModel, reasoning: true, input: ['text'], contextWindow: 1_000_000, maxTokens: 64_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          thinkingLevelMap: { minimal: null, low: 'low', medium: 'medium', high: 'high' },
          compat: { forceAdaptiveThinking: true },
        }],
      });
      await runtime.setRuntimeApiKey(CLAUDE_PROVIDER, config.apiKey);
    }
    return new PiAgentRunner(runtime, config.model, agentDir, config.noThinkingParams, resumeWaits, config.verifyModel);
  }

  async run(input: PiAgentInput): Promise<PiAgentResult> {
    input.signal?.throwIfAborted();
    const started = Date.now();
    const elapsed = () => (Date.now() - started) / 1000;
    const result: PiAgentResult = { text: '', cut: false, seconds: 0, turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
    const claude = input.useVerifyModel ? this.verifyModel : undefined;
    const model = claude ? this.runtime.getModel(CLAUDE_PROVIDER, claude) : this.runtime.getModel(PROVIDER, this.model);
    if (!model) throw new Error(`Pi model ${claude ?? this.model} is not registered`);
    const noThinkingParams = claude ? [{ thinking: { type: 'disabled' } }] : this.noThinkingParams;
    const limits: Limits = { closing: false, writeUp: false, noThinking: noThinkingParams[0] ?? {} };
    const settingsManager = SettingsManager.inMemory({});
    const resourceLoader = new DefaultResourceLoader({
      cwd: input.repoDir, agentDir: this.agentDir, settingsManager,
      // The checkout is untrusted: load no extension, skill, prompt or AGENTS.md from it.
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [timeLimit(input, elapsed, limits)],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: input.repoDir, agentDir: this.agentDir, settingsManager, modelRuntime: this.runtime, model, resourceLoader,
      thinkingLevel: input.thinking ?? 'high',
      ...(input.tools === false ? { noTools: 'all' as const } : { tools: ['read', 'grep', 'find', 'ls'] }),
      sessionManager: SessionManager.inMemory(),
    });

    let partial: unknown;
    session.subscribe((event) => {
      // A rejected request also updates the message, but with nothing in it; keep the last real notes.
      if (event.type === 'message_update' && textOf(event.message)) partial = event.message;
      if (event.type === 'tool_execution_start') result.toolCalls++;
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const usage = event.message.usage;
        result.turns++;
        result.inputTokens += (usage?.input ?? 0) + (usage?.cacheRead ?? 0);
        result.outputTokens += usage?.output ?? 0;
        result.error = event.message.stopReason === 'error' ? (event.message.errorMessage ?? 'unknown provider error').slice(0, 300) : undefined;
      }
    });
    const abort = () => { void session.abort(); };
    input.signal?.addEventListener('abort', abort, { once: true });
    const cut = setTimeout(() => { result.cut = true; abort(); }, (input.softSeconds + Math.min(MAX_CUT_AFTER_S, input.softSeconds * CUT_AFTER_SHARE)) * 1000);
    let writeUp: NodeJS.Timeout | undefined;
    try {
      // The signal may have fired while the session was being created, before the listener existed.
      input.signal?.throwIfAborted();
      await session.prompt(input.prompt);
      for (const wait of this.resumeWaits) {
        input.signal?.throwIfAborted();
        if (!result.error || result.cut || PERMANENT_ERROR.test(result.error) || elapsed() + wait > input.softSeconds - CLOSING_MARGIN_S) break;
        await sleep(wait * 1000, undefined, { signal: input.signal });
        result.resumed = (result.resumed ?? 0) + 1;
        result.error = undefined;
        await session.prompt(`The connection failed during your last step. Your unfinished notes:\n${textOf(partial)}\n\nContinue from there.`);
      }
      clearTimeout(cut);
      input.signal?.throwIfAborted();
      result.text = answerOf(session);
      // A gateway can move the conversation to another provider when a key runs out of quota, and
      // that provider may reject the parameters that turned thinking off on the first one.
      const rejected = () => limits.sentNoThinking === true && /^400\b/.test(result.error ?? '');
      const variants = rejected() ? noThinkingParams.slice(1) : noThinkingParams;
      if (!result.text.includes('}') && (!result.error || rejected())) {
        // The step was cut mid-thought. Its notes already hold the conclusions; writing them up needs no more thinking.
        result.cut = true;
        limits.closing = limits.writeUp = true;
        const notes = textOf(partial);
        writeUp = setTimeout(abort, WRITE_UP_S * 1000);
        for (const variant of variants) {
          limits.noThinking = variant;
          result.error = undefined;
          await session.prompt(`Time is up. Your unfinished notes:\n${notes}\n\nReply now with only the final JSON in the format asked for. Include only what these notes and your earlier steps established: at most 8 findings, the most important first, each body under 100 words. Do not call tools.`);
          input.signal?.throwIfAborted();
          result.text = answerOf(session);
          if (!rejected()) break;
        }
      }
      return result;
    } finally {
      result.seconds = Math.round(elapsed());
      clearTimeout(cut);
      clearTimeout(writeUp);
      input.signal?.removeEventListener('abort', abort);
      session.dispose();
    }
  }
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  return content.map((c: { thinking?: string; text?: string }) => c.thinking ?? c.text ?? '').join('\n').slice(-NOTES_CHARS);
}

function answerOf(session: AgentSession): string {
  const last = session.messages.findLast((m) => m.role === 'assistant');
  return last && last.stopReason !== 'aborted' && last.stopReason !== 'error' ? session.getLastAssistantText() ?? '' : '';
}

/** Keeps every step short enough that the agent can still answer at its soft time limit. */
function timeLimit(input: PiAgentInput, elapsed: () => number, limits: Limits) {
  const sessionId = randomUUID();
  let cuts = 0;
  return (pi: ExtensionAPI): void => {
    pi.on('before_provider_headers', (event) => {
      // OpenCode Go asks for an own user agent and one stable session ID per conversation.
      event.headers['User-Agent'] = 'swear-review';
      event.headers['x-opencode-session'] = sessionId;
      event.headers['X-Session-ID'] = sessionId;
      // OpenRouter names the app by these, not by the user agent.
      event.headers['HTTP-Referer'] = 'https://github.com/swear01/swear-review';
      event.headers['X-OpenRouter-Title'] = 'Swear Review';
      event.headers['X-OpenRouter-App-Visibility'] = 'hidden';
    });
    pi.on('before_provider_request', (event) => {
      const payload = { ...(event.payload as Record<string, unknown>) };
      limits.sentNoThinking = false;
      const left = input.softSeconds - elapsed();
      const closingBefore = limits.closing;
      if (left < CLOSING_MARGIN_S) limits.closing = true;
      payload.max_tokens = limits.closing
        ? CLOSING_TOKENS
        : Math.max(MIN_STEP_TOKENS, Math.min(MAX_STEP_TOKENS, Math.round(left * TOKENS_PER_SECOND)));
      if (limits.writeUp || (closingBefore && cuts > 0)) {
        delete payload.reasoning_effort;
        delete payload.output_config;
        Object.assign(payload, limits.noThinking);
        limits.sentNoThinking = true;
      }
      return payload;
    });
    pi.on('tool_call', (event) => {
      if (limits.closing || elapsed() > input.softSeconds) {
        limits.closing = true;
        return { block: true, reason: 'Time is up. Do not call tools again. Reply now with the final JSON, using only what you have already established.' };
      }
      const args = event.input as Record<string, unknown>;
      const alias = Object.keys(args).find((key) => key !== 'path' && /path|file|dir/i.test(key));
      const reason = alias ? `Use "path" instead of "${alias}".` : blockedPath(args.path, input.repoDir, input.extraFiles);
      return reason ? { block: true, reason } : undefined;
    });
    pi.on('turn_end', (event) => {
      const message = event.message;
      if (message.role !== 'assistant' || message.stopReason !== 'length' || event.toolResults.length > 0 || cuts >= 4) return undefined;
      cuts++;
      const next = limits.closing || input.softSeconds - elapsed() < CLOSING_MARGIN_S
        ? 'Time is up. Reply now with only the final JSON, using what these notes establish: at most 8 findings, each body under 100 words.'
        : 'Continue from these notes. Keep each step short.';
      return {
        continue: true,
        entries: [...event.entries, { type: 'custom_message' as const, customType: 'time-limit', display: false, content: `Your last step was cut off. Your unfinished notes:\n${textOf(message)}\n\n${next}` }],
      };
    });
  };
}
