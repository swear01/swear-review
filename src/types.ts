/** Shared domain types for Swear Review. */

/** A normalized review finding. */
export interface Finding {
  path: string;
  startLine?: number;
  endLine?: number;
  title?: string;
  message: string;
  category?: string;
  severity?: string;
  suggestionCode?: string;
  existingCode?: string;
}

export type ReviewMode = 'full' | 'incremental';

export type JobStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'cancelled'
  | 'superseded'
  | 'completed'
  | 'failed';

export type RunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'stale';

export type CheckConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'skipped'
  | 'timed_out'
  | 'action_required';

export type ReviewGateState =
  | { status: 'in_progress'; conclusion: null }
  | { status: 'completed'; conclusion: 'success' | 'failure' };

export type StoredReviewGateState = ReviewGateState | { status: 'legacy'; conclusion: null };

/** What a review engine run produced. */
export interface ReviewResult {
  /** `partial`: at least one pass gave no result. `skipped`: nothing in the diff to review. */
  status: 'complete' | 'partial' | 'failed' | 'skipped';
  model: string;
  /** Engine and version, such as `Pi 1.10.0`. */
  engine: string;
  comments: Finding[];
  message?: string;
  coverage?: { selected: number; completed: number; failed: number };
  elapsedMs?: number;
}

/** A job row from the SQLite queue. */
export interface JobRecord {
  id: number;
  installation_id: number;
  repo_owner: string;
  repo_name: string;
  pr_number: number;
  base_sha: string;
  head_sha: string;
  mode: ReviewMode;
  status: JobStatus;
  trigger: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  superseded_by: number | null;
  check_run_id: number | null;
  review_run_id: number | null;
}

/** A review run row. */
export interface RunRecord {
  id: number;
  installation_id: number;
  repo_owner: string;
  repo_name: string;
  pr_number: number;
  mode: ReviewMode;
  base_sha: string;
  head_sha: string;
  /** Engine and version; the column keeps its original name so a rollback can still read the database. */
  ocr_version: string | null;
  model: string | null;
  started_at: string;
  completed_at: string | null;
  status: RunStatus;
  finding_count: number;
  check_run_id: number | null;
  error_message: string | null;
}

export interface GitHubPullRequestInfo {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  draft: boolean;
  repoPrivate: boolean;
  authorLogin: string;
  installationId: number;
  repoId?: number;
  title?: string;
}
