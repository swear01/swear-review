import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config/schema.js';
import type { ServiceContext } from '../context.js';
import type { JobRecord, OcrResult } from '../types.js';
import type { Logger } from '../util/logger.js';
import { checkoutRepository, cleanupWorkspace, buildGitEnv, type CheckoutResult } from './checkout.js';
import type { PiAgentRunner } from './pi-agent.js';
import { runOcr, createOcrHome, type OcrRunInput, type OcrProcessResult } from './ocr-runner.js';
import { fingerprintFinding, isDuplicate } from './dedup.js';
import { parseOcrOutput } from './ocr-adapter.js';
import { publishReviewResult } from './publisher.js';
import { computeGateDecision } from '../gate/policy.js';
import { reconcileGateForRepository } from '../gate/managed-gate.js';
import { reconcileProviderGateForPullRequest } from '../gate/provider-gate.js';
import { createCheckRun, completeCheckRun, engineLine, renderCheckOutputText } from '../github/checks.js';
import { upsertStickySummary } from '../github/comments.js';
import { resolveRepoConfig } from '../config/load.js';
import { ReviewError } from '../util/errors.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface EngineRun {
  job: JobRecord;
  resolved: AppConfig;
  checkout: CheckoutResult;
  fromSha: string;
  token: string;
  ac: AbortController;
  runId: number;
  checkRunId: number;
  log: Logger;
  setAttemptedModel: (model: string) => void;
}

interface EngineOutcome {
  result: OcrResult;
  /** Set when the review is incomplete. */
  reviewError?: string;
}

/**
 * Review worker: claims jobs from the SQLite queue and executes them with up
 * to `workers.max_review_jobs` concurrent PR-level jobs.
 *
 * Note: this is a *service* resource cap. It is NOT a model-concurrency
 * fallback — OCR keeps its fixed `--concurrency 16`.
 */
export class Worker {
  private active = new Map<number, AbortController>();
  private pendingCancel = new Set<number>();
  private running = false;
  private stopRequested = false;
  private piRunner: Promise<PiAgentRunner> | undefined;

  constructor(private readonly ctx: ServiceContext) {}

  /** Called by the scheduler when a newer commit supersedes a running job. */
  requestCancel(jobId: number): void {
    const ac = this.active.get(jobId);
    if (ac) {
      ac.abort();
    } else {
      this.pendingCancel.add(jobId);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.ctx.db.recoverStaleJobs();
    void this.loop();
  }

  stop(): void {
    this.stopRequested = true;
    for (const ac of this.active.values()) ac.abort();
  }

  private async loop(): Promise<void> {
    const maxJobs = this.ctx.config.workers.max_review_jobs;
    const poll = this.ctx.config.workers.poll_interval_ms;
    while (!this.stopRequested) {
      let claimed = 0;
      while (claimed < maxJobs) {
        const job = this.ctx.db.claimNextJob(maxJobs);
        if (!job) break;
        claimed++;
        void this.processJob(job).catch((err) => {
          this.ctx.log.error({ err: (err as Error).message, jobId: job.id }, 'unhandled job processing error');
        });
      }
      await sleep(poll);
    }
  }

  private async processJob(job: JobRecord): Promise<void> {
    const log = this.ctx.log.child({
      job_id: job.id,
      installation_id: job.installation_id,
      repo: `${job.repo_owner}/${job.repo_name}`,
      pr: job.pr_number,
      head_sha: job.head_sha,
      review_mode: job.mode,
      trigger: job.trigger,
    });
    const ac = new AbortController();
    this.active.set(job.id, ac);
    let runId: number | null = null;
    let checkRunId: number | null = null;
    let workspaceDir: string | null = null;
    const startedAt = Date.now();
    let attemptedModel: string | undefined;

    try {
      // Cancellation requested before this job registered its controller.
      if (this.pendingCancel.has(job.id)) {
        this.pendingCancel.delete(job.id);
        await this.cancelJob(job, null, null, ac, 'cancelled before start', log);
        return;
      }
      // Re-check DB status — may have been superseded concurrently.
      const fresh = this.ctx.db.getJob(job.id);
      if (!fresh || fresh.status !== 'running') {
        await this.cancelJob(job, null, null, ac, 'superseded before start', log);
        return;
      }

      this.ctx.metrics.reviewsTotal.inc({ repo: `${job.repo_owner}/${job.repo_name}`, mode: job.mode });
      const resolved = resolveRepoConfig(this.ctx.config, job.repo_owner, job.repo_name);
      attemptedModel = resolved.llm.model;
      const octokit = await this.ctx.github.getOctokit(job.installation_id);

      // Check Run — always created (spec §22).
      checkRunId = await createCheckRun(octokit, log, {
        owner: job.repo_owner,
        repo: job.repo_name,
        headSha: job.head_sha,
        name: resolved.app.check_name,
        output: {
          title: 'Swear Review in progress',
          summary: `Reviewing ${job.mode === 'full' ? 'full PR diff' : 'incremental diff'} at ${job.head_sha.slice(0, 7)}`,
        },
      });
      this.ctx.db.setJobStatus(job.id, 'running', { checkRunId });

      runId = this.ctx.db.createRun({
        installationId: job.installation_id,
        owner: job.repo_owner,
        repo: job.repo_name,
        prNumber: job.pr_number,
        mode: job.mode,
        baseSha: job.base_sha,
        headSha: job.head_sha,
        checkRunId,
      });
      this.ctx.db.setJobStatus(job.id, 'running', { reviewRunId: runId });

      // A queued job can wait a long time; skip it before checkout/OCR if the PR
      // moved on. Fail open: if GitHub is unreachable, review anyway (the
      // publisher re-checks before publishing).
      let currentHead: string | undefined;
      try {
        currentHead = (await octokit.rest.pulls.get({ owner: job.repo_owner, repo: job.repo_name, pull_number: job.pr_number })).data.head.sha;
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'pre-start head check failed; reviewing anyway');
      }
      if (currentHead && currentHead !== job.head_sha) {
        log.info({ currentHead: currentHead.slice(0, 7) }, 'head changed while queued; skipping review');
        await this.markStale(job, runId, checkRunId, log, 'head sha changed before review started', 'started');
        return;
      }
      log.info({ runId }, 'review job started');

      throwIfAborted(ac.signal);

      // ---- checkout --------------------------------------------------------
      const token = await this.ctx.github.getInstallationToken(job.installation_id);
      const checkout = await checkoutRepository({
        installationToken: token,
        owner: job.repo_owner,
        repo: job.repo_name,
        baseSha: job.base_sha,
        headSha: job.head_sha,
        workspaceRoot: this.ctx.config.workers.workspace_dir,
        jobId: job.id,
        cloneUrlTemplate: this.ctx.config.workers.clone_url_template,
        partialClone: this.ctx.config.workers.partial_clone,
        log,
        signal: ac.signal,
      });
      workspaceDir = checkout.workspaceDir;
      const fromSha = job.mode === 'full' ? checkout.mergeBase : job.base_sha;
      log.info({ fromSha: fromSha.slice(0, 7), toSha: job.head_sha.slice(0, 7) }, 'checkout complete');

      throwIfAborted(ac.signal);

      // ---- engine ----------------------------------------------------------
      const run: EngineRun = { job, resolved, checkout, fromSha, token, ac, runId, checkRunId, log, setAttemptedModel: (model) => { attemptedModel = model; } };
      const outcome = resolved.review.engine === 'pi' ? await this.reviewWithPi(run) : await this.reviewWithOcr(run);
      if (!outcome) return;
      const { result: ocr, reviewError } = outcome;

      const findings = ocr.comments;
      this.ctx.metrics.findingsTotal.inc({ repo: `${job.repo_owner}/${job.repo_name}` }, findings.length);
      log.info(
        {
          findingCount: findings.length,
          ocrVersion: ocr.ocrVersion ?? resolved.ocr.version,
          model: ocr.model ?? resolved.llm.model,
          elapsedMs: ocr.elapsedMs,
          coverage: ocr.coverage,
        },
        'OCR review complete',
      );

      throwIfAborted(ac.signal);

      // ---- gate --------------------------------------------------------------
      const gateDecision = computeGateDecision({
        gateMode: resolved.gate.mode,
        blockCategories: resolved.gate.block_categories,
        findings,
        reviewError: reviewError !== undefined,
        failClosedOnReviewError: resolved.gate.fail_closed_on_review_error,
      });

      if (resolved.gate.mode === 'managed' && resolved.gate.strategy !== 'any') {
        // Ruleset reconciliation must never kill the review.
        await this.reconcileManagedGate(job, resolved, log, resolved.app.check_name);
      }

      // ---- publish -----------------------------------------------------------
      const publish = await publishReviewResult(this.ctx, {
        job,
        runId,
        ocr,
        mode: job.mode,
        gateMode: resolved.gate.mode,
        blocking: gateDecision.blocking,
        blockReason: gateDecision.reason,
        checkName: resolved.app.check_name,
        reviewError,
      });

      if (publish.stale) {
        await this.markStale(job, runId, checkRunId, log);
        return;
      }

      const durationSec = (Date.now() - startedAt) / 1000;

      await completeCheckRun(octokit, log, {
        owner: job.repo_owner,
        repo: job.repo_name,
        checkRunId,
        conclusion: gateDecision.conclusion,
        output: {
          title: gateDecision.conclusion === 'success' ? 'Swear Review completed' : 'Swear Review failed',
          summary: gateDecision.reason,
          text: renderCheckOutputText({
            mode: job.mode === 'full' ? 'Full' : 'Incremental',
            model: ocr.model ?? resolved.llm.model,
            ocrVersion: ocr.ocrVersion ?? resolved.ocr.version,
            engine: ocr.engine,
            findingsCount: publish.totalFindings,
            durationSec,
            counts: publish.counts,
            statusLine: reviewError ? 'incomplete' : gateDecision.conclusion === 'success' ? 'completed' : gateDecision.conclusion,
            extra: reviewError ?? ([
              ocr.status === 'skipped' || ocr.engine === 'pi' ? ocr.message : undefined,
              gateDecision.blocking ? `Blocking categories: ${resolved.gate.block_categories.join(', ')}` : undefined,
            ].filter(Boolean).join('\n') || undefined),
          }),
        },
      });
      this.ctx.db.completeRun(runId, reviewError ? 'failed' : 'completed', publish.totalFindings, reviewError ?? null, {
        ocrVersion: ocr.ocrVersion ?? resolved.ocr.version,
        model: ocr.model ?? resolved.llm.model,
      });
      this.ctx.db.setJobStatus(job.id, reviewError ? 'failed' : 'completed', { finished: true });
      if (!reviewError) {
        this.ctx.db.setPullRequestReviewed(job.repo_owner, job.repo_name, job.pr_number, job.head_sha, job.mode, true);
        this.ctx.db.setRepositoryReviewed(job.repo_owner, job.repo_name, job.head_sha, job.mode, true);
      }
      await this.reconcileAnyProviderGate(job, resolved, log).catch((err) => log.warn({ err: (err as Error).message }, 'provider gate reconciliation failed'));

      if (reviewError) {
        this.ctx.metrics.reviewsFailed.inc({ repo: `${job.repo_owner}/${job.repo_name}`, kind: resolved.review.engine });
        if (resolved.review.engine === 'ocr') this.ctx.metrics.ocrProcessFailures.inc({ repo: `${job.repo_owner}/${job.repo_name}` });
      } else {
        this.ctx.metrics.reviewsSuccess.inc({ repo: `${job.repo_owner}/${job.repo_name}`, mode: job.mode });
      }
      this.ctx.metrics.reviewDurationSeconds.observe(durationSec, { repo: `${job.repo_owner}/${job.repo_name}` });

      log.info(
        {
          exit_status: reviewError ? 'failure' : 'success',
          duration: Math.round(durationSec),
          finding_count: publish.totalFindings,
          inline: publish.inlinePublished,
          deduped: publish.deduped,
          routed: publish.routedToSummary,
          conclusion: gateDecision.conclusion,
          ocrVersion: ocr.ocrVersion ?? resolved.ocr.version,
          model: ocr.model ?? resolved.llm.model,
        },
        reviewError ? 'review incomplete' : 'review completed',
      );
    } catch (err) {
      if (ac.signal.aborted) {
        await this.cancelJob(job, runId, checkRunId, ac, 'superseded (cancelled)', log);
        return;
      }
      await this.failJob(job, runId, checkRunId, err as Error, log, startedAt, attemptedModel);
    } finally {
      if (workspaceDir) cleanupWorkspace(workspaceDir);
      this.active.delete(job.id);
      this.pendingCancel.delete(job.id);
    }
  }

  /** Returns null when the job was cancelled and already closed. */
  private async reviewWithOcr(run: EngineRun): Promise<EngineOutcome | null> {
    const { job, resolved, checkout, fromSha, token, ac, runId, checkRunId, log } = run;
    const homeDir = createOcrHome(checkout.workspaceDir);
    mkdirSync(homeDir, { recursive: true });
    const ocrStartedAt = Date.now();
    const input: OcrRunInput = {
      baseSha: fromSha,
      headSha: job.head_sha,
      concurrency: resolved.ocr.concurrency,
      timeoutMinutes: resolved.ocr.timeout_minutes,
      effort: resolved.ocr.effort,
      hardTimeoutMinutes: resolved.ocr.hard_timeout_minutes,
      binary: this.ctx.config.ocr.binary || 'ocr',
      repoDir: checkout.repoDir,
      homeDir,
      ocrEnv: {
        // OCR's git subprocesses lazy-fetch blobs in a partial clone;
        // without this auth the diff resolution fails with 0 selected files.
        ...buildGitEnv(token),
        OCR_LLM_URL: resolved.llm.url,
        OCR_LLM_TOKEN: this.ctx.opencodeKey,
        OCR_LLM_MODEL: resolved.llm.model,
        OCR_USE_ANTHROPIC: String(resolved.llm.use_anthropic),
        ...resolved.ocr.extra_env,
      },
      signal: ac.signal,
      log,
    };
    let proc = await runOcr(input);

    if (ac.signal.aborted || proc.killed) {
      await this.cancelJob(job, runId, checkRunId, ac, proc.timedOut ? 'timed out' : 'superseded (cancelled)', log);
      return null;
    }

    let ocr;
    try {
      ocr = parseOcrOutput(proc.stdout);
    } catch (err) {
      this.ctx.metrics.ocrProcessFailures.inc({ repo: `${job.repo_owner}/${job.repo_name}` });
      throw new ReviewError('parse', (err as Error).message);
    }

    let fallbackError: string | undefined;
    const fallback = resolved.llm.chatgpt_fallback;
    if (fallback && isGatewayQuotaExhaustion(proc, ocr)) {
      const primary = ocr;
      const primaryProc = proc;
      const remainingMinutes = resolved.ocr.hard_timeout_minutes - (Date.now() - ocrStartedAt) / 60_000;
      if (remainingMinutes > 0) {
        throwIfAborted(ac.signal);
        let attemptedModel = fallback.model ?? 'ChatGPT (account default)';
        run.setAttemptedModel(attemptedModel);
        log.warn({ model: attemptedModel }, 'DeepSeek gateway rate-limit retries exhausted; attempting ChatGPT once');
        try {
          proc = await runOcr({ ...input, chatgpt: fallback, homeDir: createOcrHome(checkout.workspaceDir) + '-chatgpt', hardTimeoutMinutes: remainingMinutes });
          if (proc.killed && !ac.signal.aborted && primary.comments.length > 0) {
            throw new ReviewError('ocr', proc.timedOut ? 'ChatGPT fallback timed out' : 'ChatGPT fallback was interrupted');
          }
          if (ac.signal.aborted || proc.killed) {
            await this.cancelJob(job, runId, checkRunId, ac, proc.timedOut ? 'timed out' : 'superseded (cancelled)', log);
            return null;
          }
          ocr = parseOcrOutput(proc.stdout);
          attemptedModel = ocr.model ?? attemptedModel;
          run.setAttemptedModel(attemptedModel);
          ocr.model ??= attemptedModel;
          if (!['complete', 'success'].includes(ocr.status)
            || (ocr.coverage?.completed ?? 0) < (primary.coverage?.selected ?? 1)
            || (ocr.coverage?.failed ?? 0) > 0) {
            fallbackError = 'ChatGPT fallback did not complete the selected PR range';
          }
        } catch (err) {
          if (ac.signal.aborted || primary.comments.length === 0) throw err;
          fallbackError = `ChatGPT fallback failed: ${(err as Error).message}`;
          ocr = primary;
          proc = primaryProc;
        }
        if (primary.comments.length > 0) {
          const existing = ocr.comments.map((f) => ({
            path: f.path, start_line: f.startLine ?? null, end_line: f.endLine ?? null,
            category: f.category ?? null, body: f.message,
            fingerprint: fingerprintFinding({ owner: job.repo_owner, repo: job.repo_name, prNumber: job.pr_number, ...f }),
          }));
          const retained = primary.comments.filter((f) => !isDuplicate(existing, f,
            fingerprintFinding({ owner: job.repo_owner, repo: job.repo_name, prNumber: job.pr_number, ...f })));
          ocr.comments = [...ocr.comments, ...retained];
          ocr.model = `${primary.model ?? resolved.llm.model} + ${attemptedModel}`;
          if (ocr.status === 'failed') ocr.status = 'partial';
        }
      }
    }

    if (ocr.status === 'failed') {
      this.ctx.metrics.ocrProcessFailures.inc({ repo: `${job.repo_owner}/${job.repo_name}` });
      throw new ReviewError('ocr', `OCR review failed: ${ocr.message ?? 'unknown error'}`);
    }
    if (ocr.status === 'skipped') {
      // OCR selected no files (e.g. docs-only PR): benign empty review.
      log.info({ message: ocr.message }, 'OCR skipped (no items selected)');
    }
    if (ocr.configuredConcurrency !== undefined && ocr.configuredConcurrency !== resolved.ocr.concurrency) {
      log.warn({ ocrConcurrency: ocr.configuredConcurrency, expected: resolved.ocr.concurrency }, 'OCR reported unexpected concurrency');
    }
    const reviewError = fallbackError ?? (proc.exitCode !== 0 || !['complete', 'success', 'skipped'].includes(ocr.status) || (ocr.coverage?.failed ?? 0) > 0
      ? `OCR review incomplete: status=${ocr.status}, exit=${proc.exitCode}, failed items=${ocr.coverage?.failed ?? 'unknown'}`
      : undefined);
    return { result: ocr, reviewError };
  }

  private async reviewWithPi(run: EngineRun): Promise<EngineOutcome> {
    const { job, resolved, checkout, fromSha, token, ac, log } = run;
    // Loaded on first use: an OCR-only service does not pay for the Pi SDK.
    const [{ PiAgentRunner }, { runPiReview }] = await Promise.all([import('./pi-agent.js'), import('./pi-engine.js')]);
    this.piRunner ??= PiAgentRunner.create(
      { url: resolved.llm.url, model: resolved.llm.model, apiKey: this.ctx.opencodeKey, noThinkingParams: resolved.pi.no_thinking_params },
      path.join(this.ctx.config.workers.workspace_dir, 'pi-home'),
    ).catch((err: unknown) => {
      this.piRunner = undefined;
      throw err;
    });
    const result = await runPiReview({
      runner: await this.piRunner,
      repoDir: checkout.repoDir,
      workspaceDir: checkout.workspaceDir,
      baseSha: fromSha,
      headSha: job.head_sha,
      model: resolved.llm.model,
      gitEnv: buildGitEnv(token),
      findSeconds: resolved.pi.find_seconds,
      verifySeconds: resolved.pi.verify_seconds,
      split: resolved.pi.split,
      blockCategories: resolved.gate.block_categories,
      signal: ac.signal,
      log,
    });
    if (result.status === 'failed') throw new ReviewError('pi', `Pi review failed: ${result.message ?? 'unknown error'}`);
    // A missing pass is an incomplete review, never a clean one.
    return { result, reviewError: result.status === 'partial' ? `Pi review incomplete: ${result.message}` : undefined };
  }

  private async cancelJob(job: JobRecord, runId: number | null, checkRunId: number | null, ac: AbortController, reason: string, log: Logger): Promise<void> {
    void ac;
    const duration = 0;
    if (runId != null) this.ctx.db.completeRun(runId, 'cancelled', 0, reason);
    if (checkRunId != null) {
      try {
        const octokit = await this.ctx.github.getOctokit(job.installation_id);
        await completeCheckRun(octokit, log, {
          owner: job.repo_owner,
          repo: job.repo_name,
          checkRunId,
          conclusion: 'cancelled',
          output: { title: 'Swear Review cancelled', summary: reason },
        });
      } catch {
        /* best-effort */
      }
    }
    this.ctx.db.setJobStatus(job.id, 'cancelled', { finished: true });
    this.ctx.metrics.reviewsCancelled.inc({ repo: `${job.repo_owner}/${job.repo_name}` });
    log.info({ reason, duration }, 'review job cancelled');
  }

  private async markStale(job: JobRecord, runId: number | null, checkRunId: number | null, log: Logger, reason = 'head sha changed before publication', before: 'started' | 'finished' = 'finished'): Promise<void> {
    if (runId != null) this.ctx.db.completeRun(runId, 'stale', 0, reason);
    if (checkRunId != null) {
      try {
        const octokit = await this.ctx.github.getOctokit(job.installation_id);
        await completeCheckRun(octokit, log, {
          owner: job.repo_owner,
          repo: job.repo_name,
          checkRunId,
          conclusion: 'cancelled',
          output: { title: 'Swear Review superseded', summary: before === 'started' ? 'A newer commit was pushed; this queued review was skipped.' : 'A newer commit was pushed; this review result was discarded.' },
        });
        await upsertStickySummary(octokit, log, {
          owner: job.repo_owner,
          repo: job.repo_name,
          prNumber: job.pr_number,
          body: `Mode: ${job.mode === 'full' ? 'Full PR' : 'Incremental'}\nCommit: ${job.head_sha.slice(0, 7)}\n\nStatus: ❌ Superseded — a newer commit was pushed before this review ${before}.`,
        }).catch(() => undefined);
      } catch {
        /* best-effort */
      }
    }
    this.ctx.db.setJobStatus(job.id, 'cancelled', { finished: true });
    this.ctx.metrics.reviewsCancelled.inc({ repo: `${job.repo_owner}/${job.repo_name}` });
    log.info({}, 'stale review discarded');
  }

  private async reconcileAnyProviderGate(job: JobRecord, resolved: ReturnType<typeof resolveRepoConfig>, log: Logger): Promise<void> {
    if (resolved.gate.mode === 'off' || resolved.gate.strategy !== 'any') return;
    await Promise.all([
      reconcileProviderGateForPullRequest(this.ctx.github, this.ctx.db, log, {
        installationId: job.installation_id,
        owner: job.repo_owner,
        repo: job.repo_name,
        prNumber: job.pr_number,
        headSha: job.head_sha,
        checkName: resolved.gate.check_name,
        providers: resolved.gate.providers,
      }),
      // Any-provider managed rulesets require the aggregate gate, not the review check.
      this.reconcileManagedGate(job, resolved, log, resolved.gate.check_name),
    ]);
  }

  private async reconcileManagedGate(
    job: JobRecord,
    resolved: ReturnType<typeof resolveRepoConfig>,
    log: Logger,
    checkName: string,
  ): Promise<void> {
    if (resolved.gate.mode !== 'managed') return;
    try {
      await reconcileGateForRepository(this.ctx.github, this.ctx.db, log, {
        installationId: job.installation_id,
        owner: job.repo_owner,
        repo: job.repo_name,
        gateMode: resolved.gate.mode,
        checkName,
        integrationId: resolved.gate.integration_id,
      });
    } catch (gateErr) {
      log.warn({ err: (gateErr as Error).message }, 'managed gate refresh failed');
    }
  }

  private async failJob(job: JobRecord, runId: number | null, checkRunId: number | null, err: Error, log: Logger, startedAt: number, attemptedModel?: string): Promise<void> {
    const duration = (Date.now() - startedAt) / 1000;
    const kind = err instanceof ReviewError ? err.kind : 'unknown';
    if (kind === 'ocr' || kind === 'parse') {
      this.ctx.metrics.ocrProcessFailures.inc({ repo: `${job.repo_owner}/${job.repo_name}` });
    }
    const resolved = resolveRepoConfig(this.ctx.config, job.repo_owner, job.repo_name);
    const model = attemptedModel ?? resolved.llm.model;
    const engine = resolved.review.engine === 'pi' ? 'Engine: Pi' : engineLine(resolved.ocr.version);
    const failClosed = resolved.gate.fail_closed_on_review_error;

    if (runId != null) {
      this.ctx.db.completeRun(runId, 'failed', 0, err.message.slice(0, 2000), { model });
    }
    if (checkRunId != null) {
      try {
        const octokit = await this.ctx.github.getOctokit(job.installation_id);
        await completeCheckRun(octokit, log, {
          owner: job.repo_owner,
          repo: job.repo_name,
          checkRunId,
          conclusion: failClosed ? 'failure' : 'neutral',
          output: {
            title: 'Swear Review failed',
            summary: 'Review infrastructure/model failure',
            text: `Mode: ${job.mode}\nModel: ${model}\n${engine}\n\nReview failed (${kind}): ${err.message.slice(0, 2000)}`,
          },
        });
        await upsertStickySummary(octokit, log, {
          owner: job.repo_owner,
          repo: job.repo_name,
          prNumber: job.pr_number,
          body: `Mode: ${job.mode === 'full' ? 'Full PR' : 'Incremental'}\nModel: ${model}\n${engine}\n\nStatus: ❌ Failed — review infrastructure/model failure.\nReason: ${err.message.slice(0, 500)}\n\nYou can retry with \`/swear-review full\`.`,
        }).catch(() => undefined);
      } catch {
        /* best-effort */
      }
    }
    this.ctx.db.setJobStatus(job.id, 'failed', { finished: true });
    await this.reconcileAnyProviderGate(job, resolved, log).catch((gateErr) => log.warn({ err: (gateErr as Error).message }, 'provider gate reconciliation failed'));
    this.ctx.metrics.reviewsFailed.inc({ repo: `${job.repo_owner}/${job.repo_name}`, kind });
    log.error(
      { exit_status: 'failure', duration: Math.round(duration), kind, err: err.message.slice(0, 500) },
      'review job failed',
    );
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new ReviewError('unknown', 'aborted');
}

function isGatewayQuotaExhaustion(proc: OcrProcessResult, ocr: OcrResult): boolean {
  const failures = ocr.coverage?.failures ?? [];
  return !proc.killed && !proc.timedOut && ['failed', 'partial'].includes(ocr.status)
    && ocr.providerRateLimitExhausted === true && failures.length > 0
    && failures.every((failure) => failure.classification === 'provider');
}
