import path from 'node:path';
import type { AppConfig } from '../config/schema.js';
import type { ServiceContext } from '../context.js';
import type { JobRecord, ReviewResult } from '../types.js';
import type { Logger } from '../util/logger.js';
import { checkoutRepository, cleanupWorkspace, buildGitEnv, type CheckoutResult } from './checkout.js';
import { OpenCodePool } from './opencode-pool.js';
import { PiAgentRunner } from './pi-agent.js';
import { readPullRequestDiff } from './pi-diff.js';
import { PI_ENGINE_VERSION, runPiReview } from './pi-engine.js';
import { publishReviewResult } from './publisher.js';
import { computeGateDecision } from '../gate/policy.js';
import { reconcileGateForRepository } from '../gate/managed-gate.js';
import { reconcileProviderGateForPullRequest } from '../gate/provider-gate.js';
import { createCheckRun, completeCheckRun, renderCheckOutputText } from '../github/checks.js';
import { upsertStickySummary } from '../github/comments.js';
import { resolveRepoConfig } from '../config/load.js';
import { ReviewError } from '../util/errors.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ReviewRun {
  job: JobRecord;
  resolved: AppConfig;
  checkout: CheckoutResult;
  /** First commit of the reviewed range; the job's head is the last. */
  fromSha: string;
  token: string;
  signal: AbortSignal;
  log: Logger;
}

/** Reviews one checked-out range. A `failed` result or an exception fails the job. */
export type ReviewFn = (run: ReviewRun) => Promise<ReviewResult>;

/**
 * Review worker: claims jobs from the SQLite queue and executes them with up
 * to `workers.max_review_jobs` concurrent PR-level jobs.
 */
export class Worker {
  private active = new Map<number, AbortController>();
  private pendingCancel = new Set<number>();
  private running = false;
  private stopRequested = false;
  private piRunner: Promise<PiAgentRunner> | undefined;

  private readonly review: ReviewFn;
  private readonly openCode: OpenCodePool;

  constructor(private readonly ctx: ServiceContext, review?: ReviewFn) {
    this.openCode = new OpenCodePool(ctx.config.opencode, ctx.opencodeFreeKeys ?? []);
    this.review = review ?? ((run) => this.reviewWithPi(run));
  }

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

      // A queued job can wait a long time; skip it before checkout if the PR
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
      const review = await this.review({ job, resolved, checkout, fromSha, token, signal: ac.signal, log });
      if (review.status === 'failed') throw new ReviewError('review', `Review failed: ${review.message ?? 'unknown error'}`);
      // A missing pass is an incomplete review, never a clean one.
      const reviewError = review.status === 'partial' ? `Review incomplete: ${review.message}` : undefined;

      const findings = review.comments;
      this.ctx.metrics.findingsTotal.inc({ repo: `${job.repo_owner}/${job.repo_name}` }, findings.length);
      log.info(
        { findingCount: findings.length, engine: review.engine, model: review.model, elapsedMs: review.elapsedMs, coverage: review.coverage },
        'review passes finished',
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
        review,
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
            model: review.model,
            engine: review.engine,
            findingsCount: publish.totalFindings,
            durationSec,
            counts: publish.counts,
            statusLine: reviewError ? 'incomplete' : gateDecision.conclusion === 'success' ? 'completed' : gateDecision.conclusion,
            extra: reviewError ?? ([
              review.message,
              gateDecision.blocking ? `Blocking categories: ${resolved.gate.block_categories.join(', ')}` : undefined,
            ].filter(Boolean).join('\n') || undefined),
          }),
        },
      });
      this.ctx.db.completeRun(runId, reviewError ? 'failed' : 'completed', publish.totalFindings, reviewError ?? null, {
        engine: review.engine,
        model: review.model,
      });
      this.ctx.db.setJobStatus(job.id, reviewError ? 'failed' : 'completed', { finished: true });
      if (!reviewError) {
        this.ctx.db.setPullRequestReviewed(job.repo_owner, job.repo_name, job.pr_number, job.head_sha, job.mode, true);
        this.ctx.db.setRepositoryReviewed(job.repo_owner, job.repo_name, job.head_sha, job.mode, true);
      }
      await this.reconcileAnyProviderGate(job, resolved, log).catch((err) => log.warn({ err: (err as Error).message }, 'provider gate reconciliation failed'));

      if (reviewError) {
        this.ctx.metrics.reviewsFailed.inc({ repo: `${job.repo_owner}/${job.repo_name}`, kind: 'incomplete' });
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
          engine: review.engine,
          model: review.model,
        },
        reviewError ? 'review incomplete' : 'review completed',
      );
    } catch (err) {
      if (ac.signal.aborted) {
        await this.cancelJob(job, runId, checkRunId, ac, 'superseded (cancelled)', log);
        return;
      }
      await this.failJob(job, runId, checkRunId, err as Error, log, startedAt);
    } finally {
      if (workspaceDir) cleanupWorkspace(workspaceDir);
      this.active.delete(job.id);
      this.pendingCancel.delete(job.id);
    }
  }

  private async reviewWithPi({ job, resolved, checkout, fromSha, token, signal, log }: ReviewRun): Promise<ReviewResult> {
    this.piRunner ??= PiAgentRunner.create(
      { url: resolved.llm.url, model: resolved.llm.model, apiKey: this.ctx.opencodeKey, noThinkingParams: resolved.pi.no_thinking_params, verifyModel: resolved.pi.verify_model },
      path.join(this.ctx.config.workers.workspace_dir, 'pi-home'),
    ).catch((err: unknown) => {
      this.piRunner = undefined;
      throw err;
    });
    const pi = await this.piRunner;
    const gitEnv = buildGitEnv(token);
    const { files } = await readPullRequestDiff({ repoDir: checkout.repoDir, baseSha: fromSha, headSha: job.head_sha, env: gitEnv, signal });
    const runner = this.openCode.forJob({
      prNumber: job.pr_number,
      isPublic: this.ctx.db.isPublicRepository(job.repo_owner, job.repo_name),
      changedLines: files.reduce((sum, file) => sum + file.changes, 0),
      homeDir: path.join(checkout.workspaceDir, 'opencode-home'),
      repoDir: checkout.repoDir,
    }, pi, PI_ENGINE_VERSION, log);
    return runPiReview({
      runner,
      repoDir: checkout.repoDir,
      workspaceDir: checkout.workspaceDir,
      baseSha: fromSha,
      headSha: job.head_sha,
      model: resolved.llm.model,
      gitEnv,
      findSeconds: resolved.pi.find_seconds,
      verifySeconds: resolved.pi.verify_seconds,
      split: resolved.pi.split,
      blockCategories: resolved.gate.block_categories,
      signal,
      log,
    }).finally(() => runner.close());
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

  private async failJob(job: JobRecord, runId: number | null, checkRunId: number | null, err: Error, log: Logger, startedAt: number): Promise<void> {
    const duration = (Date.now() - startedAt) / 1000;
    const kind = err instanceof ReviewError ? err.kind : 'unknown';
    const resolved = resolveRepoConfig(this.ctx.config, job.repo_owner, job.repo_name);
    const model = resolved.llm.model;
    const engine = `Engine: ${PI_ENGINE_VERSION}`;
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
