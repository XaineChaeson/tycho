import type { RunState } from '../shared/task-semantics.ts';
import { SETTINGS } from './settings.ts';
import type { RunRow } from './ledger.ts';

// How a Run was judged gone without a result. `seen`: the host answered and nothing of
// the Run was there. `removed`: its machine left the account. `presumed`: out of contact
// for longer than the grace period. `not_started`: no machine took the upload.
// `abandoned`: its Task was given up while it could not be reached. `superseded`: the
// instance already holds a later round of the Task.
export type LostBasis = 'seen' | 'removed' | 'presumed' | 'not_started' | 'abandoned' | 'superseded';

export type ThreadLifecycle = 'active' | 'pinned' | 'warm' | 'archived';

// A completed thread stays warm (hot prompt/session cache, worth continuing) for `thread.warmTtlHours`
// (default 36 hours) after completion unless explicitly concluded/archived, integrated, or pinned by the owner.
export const WARM_THREAD_TTL_MS = SETTINGS['thread.warmTtlHours'].default * 60 * 60 * 1000;

export function threadLifecycleOf(
  task: {
    state: string;
    closed_at?: string | null;
    created_at?: string;
    thread_pinned?: number | boolean | null;
    thread_archived_at?: string | null;
  },
  resumable: boolean,
  nowMs: number = Date.now(),
  warmTtlMs: number = WARM_THREAD_TTL_MS,
): ThreadLifecycle {
  if (task.state !== 'done' && task.state !== 'abandoned') return 'active';
  if (task.state === 'abandoned') return 'archived';
  if (Boolean(task.thread_pinned)) return 'pinned';
  if (task.thread_archived_at) return 'archived';
  if (!resumable) return 'archived';
  const refAt = task.closed_at ?? task.created_at ?? null;
  if (!refAt) return 'archived';
  const closedMs = Date.parse(refAt);
  if (Number.isNaN(closedMs)) return 'archived';
  return closedMs >= nowMs - warmTtlMs ? 'warm' : 'archived';
}

export function unknownFrom(run: Pick<RunRow, 'state' | 'error_json'>): RunState | undefined {
  return run.error_json ? (JSON.parse(run.error_json) as { unknown_from?: RunState }).unknown_from : undefined;
}

export interface UnknownMarks {
  unknown_from?: RunState;
  unreachable_since?: string;
  unconfirmed_since?: string;
  // The machine's own words for why it cannot tell.
  unverifiable?: string;
  no_target?: true;
}

export function unknownMarks(run: Pick<RunRow, 'state' | 'error_json'>): UnknownMarks {
  return run.state === 'unknown' && run.error_json ? (JSON.parse(run.error_json) as UnknownMarks) : {};
}

// When the stretch out of contact an unknown Run is in began: the first failed contact
// since the last one that got an answer. Gone as soon as its machine answers.
export function unreachableSince(run: Pick<RunRow, 'state' | 'error_json'>): string | undefined {
  return unknownMarks(run).unreachable_since;
}

// When a machine that answers was first seen to hold no trace of this Run's start. Kept
// while the Run is unknown: a start nobody confirmed is waited for from then.
export function unconfirmedSince(run: Pick<RunRow, 'state' | 'error_json'>): string | undefined {
  return unknownMarks(run).unconfirmed_since;
}

// Why a machine that answers cannot tell where this Run is, in its own words.
export function unverifiableReason(run: Pick<RunRow, 'state' | 'error_json'>): string | undefined {
  return unknownMarks(run).unverifiable;
}

// Unknown because the ledger holds no configuration for the Run's login and never did.
export function loginMissing(run: Pick<RunRow, 'state' | 'error_json'>): boolean {
  return unknownMarks(run).no_target === true;
}

export function lostBasis(run: Pick<RunRow, 'exit_kind' | 'error_json'>): LostBasis | undefined {
  if (run.exit_kind !== 'lost') return undefined;
  return (JSON.parse(run.error_json ?? '{}') as { lost?: { basis?: LostBasis } }).lost?.basis ?? 'seen';
}

// A round whose machine took it and whose Worker it confirmed never ran: held for the owner
// with why (nothing here fixes a missing or unusable executor), and, like a round no machine
// took, one that wrote nothing and was handed nothing.
export function workerNeverRan(run: Pick<RunRow, 'error_json'>): boolean {
  return typeof (JSON.parse(run.error_json ?? '{}') as { worker_not_started?: unknown }).worker_not_started === 'string';
}

// A round no machine took: nothing of it ever ran, so it is neither a result nor a loss.
export function neverStarted(run: Pick<RunRow, 'exit_kind' | 'error_json'>): boolean {
  return lostBasis(run) === 'not_started';
}
