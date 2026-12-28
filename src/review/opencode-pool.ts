import type { AppConfig } from '../config/schema.js';
import type { Logger } from '../util/logger.js';
import { assertPromptFits, FreeLimitError, OpenCodeServer } from './opencode-agent.js';
import type { PiAgentInput, PiAgentResult } from './pi-agent.js';

export const OPENCODE_ENGINE = 'OpenCode (free model)';
const DAY_MS = 24 * 60 * 60_000;
const RETRY_AT_MS = 90 * 60_000;

/**
 * The allowance is daily. One account had it back at 00:06 UTC, another only between 00:13 and 01:20, so
 * a refused account rests until 01:30. OpenCode's own `Retry-After` always says about an hour.
 */
export function nextReset(now: number): number {
  return (Math.floor((now - RETRY_AT_MS) / DAY_MS) + 1) * DAY_MS + RETRY_AT_MS;
}

interface Runner {
  run(input: PiAgentInput): Promise<PiAgentResult>;
  readonly verifyModel?: string;
}

export interface JobRunner extends Runner {
  /** Names what answered so far, for the review summary. */
  engine(): string;
  close(): void;
}

export interface FreeJob {
  prNumber: number;
  /** Private code stays on the gateway keys. */
  isPublic: boolean;
  changedLines: number;
  homeDir: string;
  repoDir: string;
}

/**
 * Puts OpenCode's free model in front of the gateway keys. A pull request always uses the same
 * account, chosen by its number. When that account's free allowance is used up or OpenCode fails, the
 * job goes on with the gateway keys, never with the other account, and the account rests until the
 * next daily reset. A restart forgets this, which costs one refused request per account.
 */
export class OpenCodePool {
  private readonly restsUntil = new Map<number, number>();
  private servers = 0;

  constructor(private readonly config: AppConfig['opencode'], private readonly keys: string[], private readonly start = OpenCodeServer.start) {}

  /** Why this job goes straight to the gateway, or undefined when the free model takes it. */
  private skipReason(job: FreeJob, account: number): string | undefined {
    if (!this.config.enabled) return 'disabled';
    if (this.keys.length === 0) return 'no account';
    if (!job.isPublic) return 'private repository';
    if (job.changedLines > this.config.max_changed_lines) return 'too many changed lines';
    if (Date.now() < (this.restsUntil.get(account) ?? 0)) return 'free allowance used up';
    if (this.servers >= this.config.max_servers) return 'all servers busy';
    return undefined;
  }

  forJob(job: FreeJob, fallback: Runner, fallbackEngine: string, log: Logger): JobRunner {
    const account = this.keys.length > 0 ? job.prNumber % this.keys.length : 0;
    const skip = this.skipReason(job, account);
    if (this.config.enabled) log.info({ account: account + 1, changedLines: job.changedLines, skip }, skip ? 'review uses the gateway' : 'review starts on the free OpenCode model');
    let free = skip === undefined;
    let holdsSlot = free;
    let running = 0;
    if (holdsSlot) this.servers++;
    let server: Promise<OpenCodeServer> | undefined;
    const used = new Set<string>();

    const release = () => {
      free = false;
      if (!holdsSlot) return;
      holdsSlot = false;
      void (server ?? Promise.resolve(undefined)).then((s) => s?.stop(), () => undefined).finally(() => { this.servers--; });
    };
    return {
      verifyModel: fallback.verifyModel,
      run: async (input) => {
        if (free && !input.useVerifyModel) {
          running++;
          try {
            assertPromptFits(input.prompt);
            server ??= this.start({
              binary: this.config.binary, model: this.config.model, apiKey: this.keys[account]!,
              repoDir: job.repoDir, homeDir: job.homeDir, extraFiles: input.extraFiles ?? [],
            }, input.signal);
            const result = await (await server).run(input);
            if (result.error) throw new Error(result.error);
            used.add(OPENCODE_ENGINE);
            return { ...result, engine: OPENCODE_ENGINE };
          } catch (err) {
            input.signal?.throwIfAborted();
            const until = err instanceof FreeLimitError ? nextReset(Date.now()) : undefined;
            if (until !== undefined) this.restsUntil.set(account, until);
            if (free) log.warn({ account: account + 1, reason: (err as Error).message.slice(0, 300), until: until && new Date(until).toISOString() }, 'free OpenCode model unavailable; the review continues on the gateway');
            free = false;
          } finally {
            running--;
            // Agents that still work may finish; the last one ends the server.
            if (!free && running === 0) release();
          }
        }
        used.add(fallbackEngine);
        return fallback.run(input);
      },
      engine: () => [...used].sort().join(' + ') || fallbackEngine,
      close: release,
    };
  }
}
