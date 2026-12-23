import { describe, expect, it, vi } from 'vitest';
import type { InstallationOctokit } from '../../src/github/app.js';
import { postInlineComments, rateLimitWaitSeconds } from '../../src/github/reviews.js';
import { buildSummaryBody } from '../../src/review/publisher.js';
import type { Finding } from '../../src/types.js';
import type { Logger } from '../../src/util/logger.js';

const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const httpError = (status: number, message: string, headers: Record<string, string> = {}) => Object.assign(new Error(message), { status, response: { headers } });
const secondaryLimit = () => httpError(403, 'You have exceeded a secondary rate limit', { 'retry-after': '7' });

function run(count: number, createReview: (lines: number[]) => void, listComments: () => unknown[] = () => []) {
  const posted: number[] = [];
  const create = vi.fn(async (p: { comments: Array<{ line: number }> }) => {
    const lines = p.comments.map((c) => c.line);
    createReview(lines);
    posted.push(...lines);
    return { data: { id: 1 } };
  });
  const octokit = {
    rest: { pulls: { createReview: create, listReviewCommentsForRepo: async () => ({ data: listComments() }) } },
  } as unknown as InstallationOctokit;
  const sleep = vi.fn(async () => undefined);
  const result = postInlineComments(octokit, log, {
    owner: 'o', repo: 'r', prNumber: 1, headSha: 'a'.repeat(40), batchSize: 50, mode: 'full', ocrVersion: '1', model: 'm', sleep,
    comments: Array.from({ length: count }, (_, i) => ({ path: 'a.ts', line: i + 1, body: `finding ${i + 1}` })),
  });
  return { result, posted, create, sleep };
}

describe('postInlineComments', () => {
  it('isolates a line outside the diff without posting every comment separately', async () => {
    const { result, posted, create } = run(50, (lines) => {
      if (lines.includes(33)) throw httpError(422, 'line must be part of the diff');
    });
    const { published, failed } = await result;
    expect(failed.map((c) => c.line)).toEqual([33]);
    expect(published).toHaveLength(49);
    expect(new Set(posted).size).toBe(49);
    expect(create.mock.calls.length).toBeLessThan(15);
  });

  it('waits out a secondary rate limit and retries the same batch', async () => {
    let calls = 0;
    const { result, create, sleep } = run(50, () => {
      if (++calls === 1) throw secondaryLimit();
    });
    const { published, failed } = await result;
    expect(published).toHaveLength(50);
    expect(failed).toEqual([]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it('stops calling GitHub when the rate limit persists and returns every comment', async () => {
    const { result, create } = run(120, () => {
      throw secondaryLimit();
    });
    const { published, failed } = await result;
    expect(published).toEqual([]);
    expect(failed).toHaveLength(120);
    expect(create).toHaveBeenCalledTimes(4);
  });

  it('does not repost comments when the id lookup fails', async () => {
    const { result, create } = run(3, () => undefined, () => {
      throw new Error('lookup outage');
    });
    const { published, failed } = await result;
    expect(published.map((p) => p.githubCommentId)).toEqual([null, null, null]);
    expect(failed).toEqual([]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not split a batch that failed for a reason unrelated to its lines', async () => {
    const { result, create } = run(50, () => {
      throw httpError(403, 'Resource not accessible by integration');
    });
    expect((await result).failed).toHaveLength(50);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('treats a plain permission error as permanent', () => {
    expect(rateLimitWaitSeconds(httpError(403, 'Resource not accessible by integration'))).toBeNull();
    expect(rateLimitWaitSeconds(httpError(429, 'Too many requests'))).toBe(60);
    expect(rateLimitWaitSeconds(secondaryLimit())).toBe(7);
  });
});

describe('buildSummaryBody routed findings', () => {
  const body = (routedFindings: Finding[]) => buildSummaryBody({
    mode: 'full', model: 'm', ocrVersion: '1', headSha: 'a'.repeat(40), counts: { bug: routedFindings.length }, total: routedFindings.length,
    inlinePublished: 0, routedToSummary: routedFindings.length, routedFindings, status: 'Completed',
  });
  const finding = (i: number, message = `problem ${i}\nsecond line ${i}`): Finding => ({ path: 'a.ts', startLine: i, category: 'bug', severity: 'high', message });

  it('keeps the full text of more than 20 findings', () => {
    const text = body(Array.from({ length: 45 }, (_, i) => finding(i + 1)));
    expect(text).toContain('`a.ts:45` _(high · bug)_ — problem 45\n  second line 45');
    expect(text).not.toContain('did not fit');
  });

  it('skips one oversized finding and still shows the ones after it', () => {
    const text = body([finding(1, 'x'.repeat(70_000)), finding(2)]);
    expect(text).toContain('`a.ts:2`');
    expect(text).toContain('⚠️ 1 more finding(s) did not fit');
  });

  it('stays under the GitHub limit and states how many findings are missing', () => {
    const text = body(Array.from({ length: 100 }, (_, i) => finding(i + 1, 'x'.repeat(1000))));
    expect(text.length).toBeLessThan(65_000);
    expect(text).toMatch(/⚠️ \d+ more finding\(s\) did not fit/);
    expect(text).toContain('Status: ✅ Completed');
  });
});
