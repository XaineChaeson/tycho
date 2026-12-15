// Single Source of Truth (SSOT) for Tycho's Task/Run/Approval/Lead state machines,
// display buckets, and owner-attention ownership.
//
// Imported by BOTH `service/*` and `console/src/*` so every backend aggregator, push gate,
// and frontend view agrees mathematically on:
//   - all 11 canonical `TaskState` values (compile-time exhaustive via `assertNever`)
//   - whether a `ready` task is owned by the Router/Lead vs waiting on the human owner
//   - which of the 4 mutually exclusive display buckets (`attention_owner`, `running`,
//     `scheduled`, `ended`) a task belongs to
//   - review detection (`isTaskInReview` / `isTaskReviewHeld`), resumability, and recency.

export const TASK_STATES = [
  'draft',
  'queued',
  'running',
  'stopping',
  'ready',
  'done',
  'held',
  'waiting_person',
  'waiting_timer',
  'needs_verification',
  'abandoned',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const RUN_STATES = ['launching', 'running', 'stopping', 'unknown', 'ended'] as const;
export type RunState = (typeof RUN_STATES)[number];

export const EXIT_KINDS = ['completed', 'failed', 'interrupted', 'lost', 'quota', 'auth'] as const;
export type ExitKind = (typeof EXIT_KINDS)[number];

export const APPROVAL_STATES = ['open', 'answered', 'closed'] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

export const DECISION_MODES = ['blocking', 'default_timeout', 'advisory'] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

export const LEAD_STATES = ['active', 'dormant', 'retired'] as const;
export type LeadState = (typeof LEAD_STATES)[number];

export const SUMMARY_DOTS = TASK_STATES;
export type SummaryDot = TaskState;

export const TASK_BUCKETS = ['attention_owner', 'running', 'scheduled', 'ended'] as const;
export type TaskBucket = (typeof TASK_BUCKETS)[number];

export const ATTENTION_OWNERS = ['owner', 'router', 'lead', 'none'] as const;
export type AttentionOwner = (typeof ATTENTION_OWNERS)[number];

// Grace period during which a `ready` task under an `accept`-granted healthy Router/Lead stays
// out of the human owner's todo/notifications even after an initial turn ends; if the scope
// remains idle past this grace window without accepting, ownership auto-escalates to `'owner'`.
export const READY_HANDOFF_GRACE_MS = 5 * 60_000;

export function assertNever(value: never, label = 'Unexpected value'): never {
  throw new Error(`${label}: ${String(value)}`);
}

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value);
}

export function isTerminalTaskState(state: TaskState | string): boolean {
  return state === 'done' || state === 'abandoned';
}

export function isScheduledTaskState(state: TaskState | string): boolean {
  return state === 'waiting_timer';
}

export function isActiveExecutionState(state: TaskState | string): boolean {
  return state === 'queued' || state === 'running' || state === 'stopping' || state === 'needs_verification';
}

export function canContinueTaskState(state: TaskState | string): boolean {
  return state === 'done' || state === 'ready' || state === 'held' || state === 'waiting_timer' || state === 'draft';
}

export type TaskWaitCategory =
  | 'owner_paused'
  | 'technical_blocked'
  | 'env_waiting'
  | 'needs_owner_approval'
  | 'none';

export type TaskHoldKind = Exclude<TaskWaitCategory, 'none'>;

const OWNER_PAUSE_ACTORS = new Set(['console', 'owner', 'user']);

export interface TaskHoldClassificationInput {
  readonly state: string;
  readonly reason?: string | null;
  readonly holdActor?: string | null;
  readonly hasOpenApproval?: boolean;
  readonly isOwnerConfirmReason?: boolean;
  readonly isOwnerPauseReason?: boolean;
  readonly hasPendingAutoRecovery?: boolean;
  readonly ownerAcceptRequired?: boolean;
  readonly reviewHeld?: boolean;
  readonly scopePaused?: boolean;
  readonly blockedBy?: string | null;
  readonly blockingLayer?: import('./dispatch-diagnostics.ts').BlockingLayer | 'none' | 'unknown';
}

// Distinguishes the four mutually exclusive wait/hold categories:
//   - owner_paused: owner explicitly paused the task or its scope (never auto-started, not in owner inbox)
//   - env_waiting: waiting for offline node, timer, quota rest, capacity, or an active repair/recheck
//   - technical_blocked: blocked by source, executor env, auth, breaker, or run failure
//   - needs_owner_approval: truly requires an explicit owner decision/approval/acceptance
export function classifyTaskWaitCategory(input: TaskHoldClassificationInput): TaskWaitCategory {
  if (input.state === 'waiting_person') {
    return 'needs_owner_approval';
  }
  if (input.state === 'ready') {
    if (input.reviewHeld || input.ownerAcceptRequired) return 'needs_owner_approval';
    return 'none';
  }
  if (input.state === 'waiting_timer') {
    return input.scopePaused ? 'owner_paused' : 'env_waiting';
  }
  if (input.state === 'queued') {
    if (input.scopePaused || input.blockedBy === 'paused' || input.blockedBy === 'project_paused') {
      return 'owner_paused';
    }
    if (
      input.blockingLayer === 'source_error'
      || input.blockingLayer === 'executor_env_error'
      || input.blockingLayer === 'auth_error'
      || input.blockedBy === 'breaker_open'
      || input.blockedBy === 'breaker_half_open_busy'
    ) {
      return 'technical_blocked';
    }
    if (input.blockedBy) {
      return 'env_waiting';
    }
    return 'none';
  }
  if (input.state === 'held') {
    if (input.hasOpenApproval || input.isOwnerConfirmReason) {
      return 'needs_owner_approval';
    }
    const actor = (input.holdActor ?? '').trim().toLowerCase();
    if ((actor && OWNER_PAUSE_ACTORS.has(actor)) || input.isOwnerPauseReason) {
      return 'owner_paused';
    }
    if (input.hasPendingAutoRecovery) {
      return 'env_waiting';
    }
    return 'technical_blocked';
  }
  return 'none';
}

export function isOwnerActionableCategory(category: TaskWaitCategory): boolean {
  return category === 'needs_owner_approval';
}

export interface TaskSemanticsInput {
  state: TaskState | string;
  summary?: {
    dot?: SummaryDot | string | null;
    leaf?: boolean;
    counts?: Readonly<Record<string, number>>;
  } | null;
  review_gate?: { kind?: string | null } | null;
  active_review?: string | null;
  attention_owner?: AttentionOwner | null;
  hold_kind?: TaskHoldKind | null;
  acceptance_handoff?: 'router_processing' | 'router_queued' | 'owner' | null;
  resumable?: boolean | null;
  thread_lifecycle?: 'active' | 'live' | 'pinned' | 'warm' | 'archived' | 'none' | null;
  thread_pinned?: boolean | null;
  thread_archived_at?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  updated_at?: string | null;
  finished_at?: string | null;
  closed_at?: string | null;
}

// Single SSOT for "ready task currently undergoing independent review".
export function isTaskInReview(
  task: Pick<TaskSemanticsInput, 'state' | 'summary' | 'review_gate' | 'active_review' | 'attention_owner' | 'acceptance_handoff'>,
): boolean {
  if (task.state !== 'ready') return false;
  if (task.review_gate?.kind === 'in_review' || Boolean(task.active_review)) return true;
  // Legacy fallback (`summary.dot === 'running'`) applies only when the task is NOT
  // marked as Router/Lead acceptance delegation (`counts.router_ready` / `attention_owner`).
  const isDelegated = task.attention_owner === 'router'
    || task.attention_owner === 'lead'
    || task.acceptance_handoff === 'router_processing'
    || task.acceptance_handoff === 'router_queued'
    || (task.summary?.counts?.router_ready ?? 0) > 0;
  return !isDelegated && task.summary?.dot === 'running';
}

// Single SSOT for "ready task whose independent review is held / blocked".
export function isTaskReviewHeld(task: Pick<TaskSemanticsInput, 'state' | 'summary' | 'review_gate'>): boolean {
  return task.state === 'ready' && (
    task.review_gate?.kind === 'review_held'
    || task.summary?.dot === 'held'
  );
}

// Whether a `ready` task requires the human owner's acceptance action (vs. delegated to Router/Lead).
// When the backend supplies canonical `attention_owner`, it is authoritative.
// Legacy/test fixtures omitting `attention_owner` fall back to `acceptance_handoff`.
export function isTaskReadyForOwner(
  task: Pick<TaskSemanticsInput, 'state' | 'summary' | 'review_gate' | 'active_review' | 'attention_owner' | 'acceptance_handoff'>,
): boolean {
  if (task.state !== 'ready') return false;
  if (isTaskInReview(task) || isTaskReviewHeld(task)) return false;
  if (task.attention_owner !== undefined && task.attention_owner !== null) {
    return task.attention_owner === 'owner';
  }
  return task.acceptance_handoff !== 'router_processing' && task.acceptance_handoff !== 'router_queued';
}

// Whether a `ready` task is currently delegated to the Project Router or Domain Lead for acceptance.
export function isTaskDelegatedReady(
  task: Pick<TaskSemanticsInput, 'state' | 'summary' | 'review_gate' | 'active_review' | 'attention_owner' | 'acceptance_handoff'>,
): boolean {
  if (task.state !== 'ready') return false;
  if (isTaskInReview(task) || isTaskReviewHeld(task)) return false;
  if (task.attention_owner !== undefined && task.attention_owner !== null) {
    return task.attention_owner === 'router' || task.attention_owner === 'lead';
  }
  return task.acceptance_handoff === 'router_processing' || task.acceptance_handoff === 'router_queued';
}

// A held task without ownership evidence is not a request for owner action.
export function heldNeedsOwner(task: TaskSemanticsInput): boolean {
  return task.state === 'held' && (task.hold_kind != null
    ? task.hold_kind === 'needs_owner_approval'
    : task.attention_owner === 'owner');
}

// Exhaustive bucket classification from a task's effective state + attention ownership.
export function taskBucketOf(task: TaskSemanticsInput): TaskBucket {
  if (task.state === 'ready') {
    if (isTaskInReview(task)) return 'running';
    if (isTaskReviewHeld(task)) return 'attention_owner';
    return isTaskReadyForOwner(task) ? 'attention_owner' : 'running';
  }
  const raw = task.summary?.leaf === false ? task.summary.dot ?? task.state : task.state;
  const effective: TaskState = isTaskState(raw) ? raw : 'running';
  switch (effective) {
    case 'waiting_person':
      return 'attention_owner';
    case 'held':
      return heldNeedsOwner(task) ? 'attention_owner' : 'scheduled';
    case 'ready':
      // Composite parent work whose summary.dot rolled up to 'ready' (only happens when an
      // owner-actionable ready child exists once work-summary tracks router_ready separately).
      if (task.attention_owner === 'router' || task.attention_owner === 'lead') return 'running';
      return 'attention_owner';
    case 'waiting_timer':
      return 'scheduled';
    case 'draft':
    case 'queued':
    case 'running':
    case 'stopping':
    case 'needs_verification':
      return 'running';
    case 'done':
    case 'abandoned':
      return 'ended';
    default:
      return assertNever(effective, 'Unhandled TaskState in taskBucketOf');
  }
}

export function taskNeedsOwnerAttention(task: TaskSemanticsInput): boolean {
  // A roll-up is not another decision alongside its individual children.
  return task.summary?.leaf !== false && taskBucketOf(task) === 'attention_owner';
}

// Canonical check for whether a finished thread can be continued from sidebar/palette/rail.
export function isTaskResumable(task: Pick<TaskSemanticsInput, 'resumable'>): boolean {
  return task.resumable === true;
}

// Canonical task recency timestamp (ms) used uniformly across Sidebar, Rail, Palette, Overview & WorkList.
export function taskRecencyMs(
  task: Pick<TaskSemanticsInput, 'updated_at' | 'finished_at' | 'closed_at' | 'started_at' | 'created_at'>,
): number {
  const raw = task.updated_at ?? task.finished_at ?? task.closed_at ?? task.started_at ?? task.created_at;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

// ---- Canonical Decision Attribution & AI-Unreviewed SSOT (shared by http.ts & Console) ----

export type DecisionAttribution = 'owner' | 'ai' | 'timeout' | 'overridden';

export interface DecisionAttributionInput {
  state?: string | null;
  answered_by?: string | null;
  answered_via?: string | null;
  prior_answers?: readonly unknown[] | null;
  reviewed_at?: string | null;
}

export function decisionAttribution(card: Pick<DecisionAttributionInput, 'answered_by' | 'answered_via' | 'prior_answers'>): DecisionAttribution {
  if (Array.isArray(card.prior_answers) && card.prior_answers.length > 0) return 'overridden';
  if (card.answered_via === 'timeout' || card.answered_by === 'auto') return 'timeout';
  if (card.answered_via === 'advisory' || card.answered_via === 'router' || card.answered_by === 'router') return 'ai';
  return 'owner';
}

export function isUnreviewedAiDecision(card: DecisionAttributionInput): boolean {
  if (card.state !== undefined && card.state !== 'answered') return false;
  const attr = decisionAttribution(card);
  return (attr === 'ai' || attr === 'timeout') && !card.reviewed_at;
}

export const AI_SPOT_CHECK_MS = 72 * 60 * 60 * 1000;

export function decisionInboxLane(
  card: DecisionAttributionInput & { mode?: string; task_state?: string | null; decided_at?: string | null; created_at?: string },
  now: number,
): 'pending' | 'ai' | 'history' {
  if (card.task_state && isTerminalTaskState(card.task_state)) return 'history';
  if (card.state === 'open') return card.mode === 'advisory' ? 'history' : 'pending';
  if (!isUnreviewedAiDecision(card)) return 'history';
  const at = Date.parse(card.decided_at ?? card.created_at ?? '');
  return Number.isFinite(at) && now >= at + AI_SPOT_CHECK_MS ? 'history' : 'ai';
}

// ---- Canonical Machine Classification & Lifecycle SSOT (shared by http.ts, tools.ts & Console) ----

export const MACHINE_CLASSES = ['permanent', 'pool_member', 'ephemeral'] as const;
export type MachineClass = (typeof MACHINE_CLASSES)[number];

export const MACHINE_LIFECYCLES = ['active', 'draining', 'retired'] as const;
export type MachineLifecycle = (typeof MACHINE_LIFECYCLES)[number];

export function classifyMachine(input: {
  poolId?: string | null;
  ephemeral?: boolean;
  drainAt?: string | null;
  leftAt?: string | null;
}): { machine_class: MachineClass; lifecycle: MachineLifecycle } {
  const machine_class: MachineClass = input.poolId
    ? 'pool_member'
    : input.ephemeral
      ? 'ephemeral'
      : 'permanent';
  const lifecycle: MachineLifecycle = input.leftAt
    ? 'retired'
    : input.drainAt
      ? 'draining'
      : 'active';
  return { machine_class, lifecycle };
}
