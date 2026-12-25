import type { ReviewFn, ReviewRun } from '../../src/review/worker.js';
import type { ReviewResult } from '../../src/types.js';

/** Stands in for the review engine: records each run and returns three findings in `src/main.ts`, or `result`. */
export function fakeReview(result: Partial<ReviewResult> = {}): { review: ReviewFn; runs: ReviewRun[] } {
  const runs: ReviewRun[] = [];
  return {
    runs,
    review: async (run) => {
      runs.push(run);
      return {
        status: 'complete',
        engine: 'Pi test',
        model: run.resolved.llm.model,
        comments: [
          { path: 'src/main.ts', startLine: 8, endLine: 10, category: 'bug', severity: 'high', message: 'Possible null dereference of `input`.' },
          { path: 'src/main.ts', startLine: 12, endLine: 12, category: 'performance', severity: 'medium', message: 'Loop performs a query per item (N+1).' },
          { path: 'src/main.ts', startLine: 14, endLine: 14, category: 'security', severity: 'critical', message: 'Out of bounds access' },
        ],
        ...result,
      };
    },
  };
}
