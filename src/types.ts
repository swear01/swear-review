/** Shared domain types for Swear Review. */

/** A normalized review finding produced by the OCR adapter. */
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

export type OcrFailureClass =
  | 'provider'
  | 'timeout'
  | 'cancelled'
  | 'configuration'
  | 'input'
  | 'budget'
  | 'panic'
  | 'unknown';

export interface OcrFailure {
  path: string;
  classification: OcrFailureClass;
  reason?: string;
}

/** Review result: parsed + validated OCR output (see tests/fixtures/), or the Pi engine's result in the same shape. */
export interface OcrResult {
  status: string;
  /** Engine that produced the result; absent = OCR. */
  engine?: 'pi';
  model?: string;
  message?: string;
  summary?: {
    filesReviewed: number;
    comments: number;
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    elapsed?: string;
  };
  comments: Finding[];
  sessionId?: string;
  /** OCR release, or the Pi engine's version label. */
  ocrVersion?: string;
  configuredConcurrency?: number;
  /** Every failed logical provider request exhausted retries on HTTP 429. */
  providerRateLimitExhausted?: boolean;
  coverage?: {
    selected: number;
    completed: number;
    reused: number;
    failed: number;
    waived: number;
    failures: OcrFailure[];
  };
  elapsedMs?: number;
  toolCalls?: { total: number; byTool: Record<string, number> };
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
