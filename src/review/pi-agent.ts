import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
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
/** Conservative output speed (tokens/s) used to turn the remaining time into a token limit. */
const TOKENS_PER_SECOND = 60;
const MAX_STEP_TOKENS = 16_000;
const MIN_STEP_TOKENS = 3_000;
const CLOSING_TOKENS = 4_000;
/** Closing starts this long before the soft limit. */
const CLOSING_MARGIN_S = 10;
/** A step still running this long after the soft limit is cut, and its notes are written up. */
const CUT_AFTER_S = 45;
/** The write-up itself is cut after this. */
const WRITE_UP_S = 75;
const NOTES_CHARS = 20_000;

export interface PiModelConfig {
  /** Chat-completions URL, or its base URL. */
  url: string;
  model: string;
  apiKey: string;
  /** Request parameters that turn thinking off for the final write-up. */
  noThinkingParams: Record<string, unknown>;
}

export interface PiAgentInput {
  prompt: string;
  repoDir: string;
  /** Files outside the repository that the agent may read. */
  extraFiles?: string[];
  softSeconds: number;
  tools?: boolean;
  thinking?: 'low' | 'high';
  signal?: AbortSignal;
}

export interface PiAgentResult {
  text: string;
  /** Last provider or session error, when there was one. */
  error?: string;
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

/** One process-wide model connection; every agent gets its own conversation. */
export class PiAgentRunner {
  private constructor(private readonly runtime: ModelRuntime, private readonly model: string, private readonly agentDir: string, private readonly noThinkingParams: Record<string, unknown>) {}

  static async create(config: PiModelConfig, agentDir: string): Promise<PiAgentRunner> {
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
    return new PiAgentRunner(runtime, config.model, agentDir, config.noThinkingParams);
  }

  async run(input: PiAgentInput): Promise<PiAgentResult> {
    input.signal?.throwIfAborted();
    const started = Date.now();
    const elapsed = () => (Date.now() - started) / 1000;
    const result: PiAgentResult = { text: '', cut: false, seconds: 0, turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
    const model = this.runtime.getModel(PROVIDER, this.model);
    if (!model) throw new Error(`Pi model ${this.model} is not registered`);
    const limits = { closing: false, writeUp: false };
    const settingsManager = SettingsManager.inMemory({});
    const resourceLoader = new DefaultResourceLoader({
      cwd: input.repoDir, agentDir: this.agentDir, settingsManager,
      // The checkout is untrusted: load no extension, skill, prompt or AGENTS.md from it.
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [timeLimit(input, elapsed, limits, this.noThinkingParams)],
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
      if (event.type === 'message_update') partial = event.message;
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
    const cut = setTimeout(() => { result.cut = true; abort(); }, (input.softSeconds + CUT_AFTER_S) * 1000);
    let writeUp: NodeJS.Timeout | undefined;
    try {
      // The signal may have fired while the session was being created, before the listener existed.
      input.signal?.throwIfAborted();
      await session.prompt(input.prompt);
      clearTimeout(cut);
      input.signal?.throwIfAborted();
      result.text = answerOf(session);
      if (!result.text.includes('}') && !result.error) {
        // The step was cut mid-thought. Its notes already hold the conclusions; writing them up needs no more thinking.
        result.cut = true;
        limits.closing = limits.writeUp = true;
        writeUp = setTimeout(abort, WRITE_UP_S * 1000);
        await session.prompt(`Time is up. Your unfinished notes:\n${textOf(partial)}\n\nReply now with only the final JSON in the format asked for. Include only what these notes and your earlier steps established: at most 8 findings, the most important first, each body under 100 words. Do not call tools.`);
        input.signal?.throwIfAborted();
        result.text = answerOf(session);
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
function timeLimit(input: PiAgentInput, elapsed: () => number, limits: { closing: boolean; writeUp: boolean }, noThinkingParams: Record<string, unknown>) {
  const sessionId = randomUUID();
  let cuts = 0;
  return (pi: ExtensionAPI): void => {
    pi.on('before_provider_headers', (event) => {
      // OpenCode Go asks for an own user agent and one stable session ID per conversation.
      event.headers['User-Agent'] = 'swear-review';
      event.headers['x-opencode-session'] = sessionId;
      event.headers['X-Session-ID'] = sessionId;
    });
    pi.on('before_provider_request', (event) => {
      const payload = { ...(event.payload as Record<string, unknown>) };
      const left = input.softSeconds - elapsed();
      const closingBefore = limits.closing;
      if (left < CLOSING_MARGIN_S) limits.closing = true;
      payload.max_tokens = limits.closing
        ? CLOSING_TOKENS
        : Math.max(MIN_STEP_TOKENS, Math.min(MAX_STEP_TOKENS, Math.round(left * TOKENS_PER_SECOND)));
      if (limits.writeUp || (closingBefore && cuts > 0)) {
        delete payload.reasoning_effort;
        Object.assign(payload, noThinkingParams);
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
