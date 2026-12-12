// Only facts with a closed vocabulary cross the history boundary. Page bytes are read separately.
export type WikiRunStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'unknown'
  | 'empty'
  | 'pending'
  | 'missed'
  | 'expired'
  | 'replaced'
  | 'no_write'
  | 'sync_failed'
  | 'push_failed';
export type WikiOperationStatus =
  | 'committed'
  | 'unchanged'
  | 'claimed'
  | 'denied'
  | 'secret'
  | 'locked'
  | 'conflict'
  | 'dirty'
  | 'failed'
  | 'unknown'
  | 'skipped_duplicate'
  | 'skipped_reverted'
  | 'rejected_external_taint'
  | 'rejected_cross_room'
  | 'rejected_human_locked'
  | 'held_insufficient_evidence'
  | 'indeterminate'
  | 'transient_error'
  | 'read'
  | 'search'
  | 'list';

export interface WikiRunOperation {
  status: WikiOperationStatus;
  kind?: string;
  evidence?: number;
  vault?: string;
  commit?: string;
  reversals?: string[];
  revert_issue?: WikiOperationStatus;
  scope?: 'private' | 'sharedPage';
}

export interface WikiRun {
  id: string;
  at: string;
  source: 'manual' | 'timer' | 'nightly' | 'pre_archive' | 'pre_compact' | 'schedule';
  rule: number | null;
  status: WikiRunStatus;
  operations: WikiRunOperation[];
  project?: string;
  lead?: string | null;
  limit?: number;
  shared?: boolean;
  snapshot?: string | null;
  checked?: number | null;
  issues?: number | null;
  findings?: Record<string, number>;
  sync?: boolean;
}

export interface WikiRunPage {
  runs: WikiRun[];
  next_cursor: string | null;
}
export interface WikiRunDiff {
  before: string | null;
  after: string | null;
}
