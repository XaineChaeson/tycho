export const PERFORMANCE_DAY_MS = 86_400_000;
export const PERFORMANCE_MAX_DAYS = 90;
export const PERFORMANCE_PHASES = [
  'draft', 'queued', 'launch_or_unconfirmed', 'execute', 'review', 'ready_wait',
  'held', 'stopping', 'needs_verification', 'waiting_person', 'waiting_timer', 'unknown',
] as const;
export type PerformancePhase = (typeof PERFORMANCE_PHASES)[number];

export const PERFORMANCE_EXECUTORS = ['claude', 'codex', 'dsh', 'gemini', 'unknown'] as const;
export type PerformanceExecutor = (typeof PERFORMANCE_EXECUTORS)[number];

export const LEAD_POLL_REPLIES = ['running', 'completed', 'failed', 'interrupted', 'missing'] as const;
export type PerformanceGap = { from: string; to: string; metric: 'state' | 'lead_poll' };

export interface PerfV1 {
  version: 1;
  from: string;
  to: string;
  as_of: string;
  coverage: {
    state_since: string | null;
    lead_poll_since: string | null;
    poll_from: string | null;
    poll_to: string | null;
    unknown_pool_runs: number;
    invalid_rows: number;
    excluded_unstarted: number;
    open_runs: number;
    gaps: PerformanceGap[];
  };
  fragmentation: {
    roots: number;
    tasks: number;
    tasks_per_root: number | null;
    runs: number;
    runs_per_root: number | null;
    split_rate: number | null;
    messages: number;
    direct_tasks: number;
    direct_per_message: number | null;
  };
  reuse: {
    opportunities: number;
    attempted: number;
    confirmed: number;
    failed: number;
    unconfirmed: number;
    unknown: number;
    hit_rate: number | null;
    confirmation_rate: number | null;
  };
  phases: { phase: PerformancePhase; task_ms: number }[];
  reviews: {
    pass: number;
    reject: number;
    cannot: number;
    stale: number;
    invalid: number;
    pass_rate: number | null;
    reject_rate: number | null;
    rejected_products: number;
    confirmed_reworked: number;
    unattributed_rework: number;
    confirmed_rework_rate: number | null;
  };
  latencies: PerformanceLatency[];
  held: { held_ms: number; idle_ms: number; open: number };
  lead_status: {
    attempts: number;
    replies: number;
    transport_errors: number;
    timeouts: number;
    away: number;
    refused: number;
    invalid_response: number;
    other: number;
    preflight_disconnected: number;
    remote_failed: number;
    remote_missing: number;
    success_rate: number | null;
    mean_rtt_ms: number | null;
  };
}

export type PerformanceLatency = ({ dimension: 'executor'; group: PerformanceExecutor }
  | { dimension: 'pool'; group: `pool:${number}` | 'unknown' | 'unpooled' })
  & { n: number; p50_ms: number; p90_ms: number };
