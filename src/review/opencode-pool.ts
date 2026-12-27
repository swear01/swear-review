import type { AppConfig } from '../config/schema.js';
import type { Logger } from '../util/logger.js';
import { FreeLimitError, OpenCodeServer } from './opencode-agent.js';
import type { PiAgentInput, PiAgentResult } from './pi-agent.js';

export const OPENCODE_ENGINE = 'OpenCode (free model)';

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
  /** The free model's terms allow training on what it gets, so private code never goes there. */
  isPublic: boolean;
  changedLines: number;
  homeDir: string;
  repoDir: string;
}

/**
 * Puts OpenCode's free model in front of the gateway keys. A pull request always uses the same
 * account, chosen by its number. When that account's free allowance is used up or OpenCode fails, the
 * job goes on with the gateway keys, never with the other account, and the account rests until the
 * allowance returns.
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
            const until = err instanceof FreeLimitError ? err.until : undefined;
            if (until !== undefined) this.restsUntil.set(account, Math.max(until, this.restsUntil.get(account) ?? 0));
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
