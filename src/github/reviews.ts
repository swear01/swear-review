import { setTimeout as sleep } from 'node:timers/promises';
import type { InstallationOctokit } from './app.js';
import type { Logger } from '../util/logger.js';
import type { Finding } from '../types.js';

export interface PublishedInlineComment {
  githubCommentId: number | null;
  path: string;
  line: number;
  startLine: number | null;
}

interface InlineCommentInput {
  path: string;
  line: number;
  startLine?: number;
  body: string;
}

interface RawReviewComment {
  id: number | bigint;
  path?: string | null;
  line?: number | null;
  original_line?: number | null;
}

/**
 * Converts a finding into a GitHub review-comment payload.
 * GitHub inline comments require the line to exist in the PR diff; findings
 * without a usable line are routed to the summary by the caller.
 */
export function findingToInlineComment(f: Finding): InlineCommentInput | null {
  if (!f.startLine || f.startLine <= 0) return null;
  const start = f.startLine;
  const end = f.endLine && f.endLine > f.startLine ? f.endLine : f.startLine;
  const body = buildCommentBody(f);
  return { path: f.path, line: end, startLine: start < end ? start : undefined, body };
}

export function buildCommentBody(f: Finding): string {
  const lines: string[] = [];
  if (f.title) lines.push(`**${f.title}**`);
  lines.push(f.message);
  if (f.suggestionCode) {
    lines.push('', '```suggestion', f.suggestionCode.replace(/```/g, '``\u200b`'), '```');
  }
  if (f.category || f.severity) {
    lines.push('', `_${[f.severity, f.category].filter(Boolean).join(' · ')}_`);
  }
  lines.push('', '— *Swear Review*');
  return lines.join('\n');
}

/**
 * Attaches real GitHub comment ids to the just-published batch.
 * `pulls.createReview` and `pulls.listCommentsForReview` return no line
 * positions (real GitHub behavior), so we match against the repo-level review
 * comments endpoint (newest first, per (path, line)).
 */
async function attachCommentIds(
  octokit: InstallationOctokit,
  input: { owner: string; repo: string; prNumber: number },
  batch: InlineCommentInput[],
): Promise<Array<{ id: number | null; path: string; line: number; startLine: number | null }>> {
  const wanted = batch.map((c) => ({ path: c.path, line: c.line, startLine: c.startLine ?? null }));
  const wantedKeys = new Set(wanted.map((w) => `${w.path}:${w.line}`));
  const found = new Map<string, RawReviewComment>();
  let page = 1;
  while (found.size < wantedKeys.size && page <= 10) {
    const res = await octokit.rest.pulls.listReviewCommentsForRepo({
      owner: input.owner,
      repo: input.repo,
      pull_number: input.prNumber,
      per_page: 100,
      sort: 'created',
      direction: 'desc',
      page,
    });
    for (const c of res.data) {
      const key = `${c.path ?? ''}:${c.line ?? c.original_line ?? ''}`;
      if (wantedKeys.has(key) && !found.has(key)) found.set(key, c as RawReviewComment);
    }
    if (res.data.length < 100) break;
    page++;
  }
  return wanted.map((w) => {
    const rc = found.get(`${w.path}:${w.line}`);
    return rc ? { id: Number(rc.id), path: w.path, line: w.line, startLine: w.startLine } : { id: null, path: w.path, line: w.line, startLine: w.startLine };
  });
}

const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_DEFAULT_WAIT_SECONDS = 60;
const RATE_LIMIT_MAX_WAIT_SECONDS = 300;

/** Seconds to wait when GitHub rejected a call for rate limiting, else null. */
export function rateLimitWaitSeconds(err: unknown): number | null {
  const e = err as { status?: number; message?: string; response?: { headers?: Record<string, string | undefined> } };
  if (e.status === 422 && /submitted too quickly/i.test(e.message ?? '')) return RATE_LIMIT_DEFAULT_WAIT_SECONDS;
  if (e.status !== 403 && e.status !== 429) return null;
  const retryAfter = Number(e.response?.headers?.['retry-after']);
  const hasRetryAfter = Number.isFinite(retryAfter) && retryAfter > 0;
  if (e.status === 403 && !hasRetryAfter && !/rate limit/i.test(e.message ?? '')) return null;
  return Math.min(hasRetryAfter ? retryAfter : RATE_LIMIT_DEFAULT_WAIT_SECONDS, RATE_LIMIT_MAX_WAIT_SECONDS);
}

/**
 * Publishes inline review comments in batches of `batchSize`.
 *
 * GitHub rejects a whole review when one line is not in the diff, so a rejected
 * batch (422) is split in half until the bad comments are isolated. A rate-limited
 * batch is retried after the requested wait; posting its comments one by one
 * would only extend the limit. If the limit persists, nothing more is posted.
 * Other errors are not about a single comment, so the batch is not split.
 * Unpublished comments are returned in `failed`.
 */
export async function postInlineComments(
  octokit: InstallationOctokit,
  log: Logger,
  input: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    comments: InlineCommentInput[];
    batchSize: number;
    mode: string;
    ocrVersion: string;
    engine?: 'pi';
    model: string;
    sleep?: (ms: number) => Promise<unknown>;
  },
): Promise<{ published: PublishedInlineComment[]; failed: InlineCommentInput[] }> {
  const wait = input.sleep ?? sleep;
  const posted: InlineCommentInput[] = [];
  const failed: InlineCommentInput[] = [];
  const queue: InlineCommentInput[][] = [];
  // GitHub rejects a range that does not start before its last line.
  const comments = input.comments.map((c) => (c.startLine !== undefined && c.startLine >= c.line ? { ...c, startLine: undefined } : c));
  for (let i = 0; i < comments.length; i += input.batchSize) {
    queue.push(comments.slice(i, i + input.batchSize));
  }

  let rateLimitRetries = 0;
  while (queue.length > 0) {
    const batch = queue.shift()!;
    try {
      await octokit.rest.pulls.createReview({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.prNumber,
        commit_id: input.headSha,
        event: 'COMMENT',
        body: `Swear Review — ${input.mode === 'full' ? 'Full PR' : 'Incremental'} review · ${batch.length} comment(s) · ${input.engine === 'pi' ? '' : 'OCR '}${input.ocrVersion} · ${input.model}`,
        comments: batch.map((c) => ({
          path: c.path,
          line: c.line,
          ...(c.startLine !== undefined ? { start_line: c.startLine, start_side: 'RIGHT' as const } : {}),
          side: 'RIGHT' as const,
          body: c.body,
        })),
      });
      posted.push(...batch);
      rateLimitRetries = 0;
    } catch (err) {
      const message = (err as Error).message;
      const waitSeconds = rateLimitWaitSeconds(err);
      if (waitSeconds !== null) {
        queue.unshift(batch);
        if (rateLimitRetries >= RATE_LIMIT_RETRIES) {
          const rest = queue.splice(0).flat();
          log.warn({ err: message, comments: rest.length }, 'GitHub rate limit persists; routing remaining comments to summary');
          failed.push(...rest);
          break;
        }
        rateLimitRetries++;
        log.warn({ err: message, waitSeconds, attempt: rateLimitRetries }, 'GitHub rate limit; waiting before retrying the batch');
        await wait(waitSeconds * 1000);
      } else if (batch.length > 1 && (err as { status?: number }).status === 422) {
        log.warn({ err: message, batchSize: batch.length }, 'review batch failed; splitting it');
        const middle = Math.ceil(batch.length / 2);
        queue.unshift(batch.slice(0, middle), batch.slice(middle));
      } else {
        log.warn({ err: message, comments: batch.map((c) => `${c.path}:${c.line}`) }, 'inline comments failed; routing to summary');
        failed.push(...batch);
      }
    }
  }

  // The comments are already public here: a failed id lookup must not repost them.
  let ids: Awaited<ReturnType<typeof attachCommentIds>> | undefined;
  if (posted.length > 0) {
    try {
      ids = await attachCommentIds(octokit, input, posted);
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'could not look up published comment ids');
    }
  }
  return {
    published: posted.map((c, i) => ({ githubCommentId: ids?.[i]?.id ?? null, path: c.path, line: c.line, startLine: c.startLine ?? null })),
    failed,
  };
}
