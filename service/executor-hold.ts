// Both maintenance consent and recovery must identify the same uninterrupted hold.
import type { Ledger, TaskRow } from './ledger.ts';

const HOLD_EXIT_ACTIONS = new Set([
  'task.resume',
  'task.rework',
  'task.continue',
  'task.queue',
  'task.wake',
  'task.ask',
  'task.schedule',
  'task.timer',
  'task.auto_continue',
  'task.early_failover',
  'task.accept',
  'task.abandon',
  'task.conclude',
  'task.revert_ready',
  'run.create',
]);

export interface AuthoritativeHoldEvent {
  kind: 'task_hold' | 'run_settle';
  seq: number;
  actor: string;
  reason: string;
  runId: string | null;
}

function parseChangeDetail(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

// Resolve the exact server-authoritative hold event in `change` (ordered by AUTOINCREMENT `seq`)
// that accounts for the task's current `held` state. Returns null when no trailing authoritative
// hold transition exists (e.g. already exited `held` without a newer hold, or missing audit row).
export function authoritativeHoldEvent(
  ledger: Pick<Ledger, 'listChanges'>,
  task: Pick<TaskRow, 'id'> & Partial<Pick<TaskRow, 'reason'>>,
): AuthoritativeHoldEvent | null {
  const changes = ledger.listChanges({ taskId: task.id });
  let activeHold: AuthoritativeHoldEvent | null = null;
  for (const row of changes) {
    if (row.action === 'task.hold') {
      const detail = parseChangeDetail(row.detail_json);
      const reason = typeof detail.reason === 'string' ? detail.reason : (task.reason ?? '');
      activeHold = {
        kind: 'task_hold',
        seq: row.seq,
        actor: row.actor,
        reason,
        runId: null,
      };
      continue;
    }
    if (row.action === 'run.settle') {
      const detail = parseChangeDetail(row.detail_json);
      if (detail.task_state === 'held') {
        activeHold = {
          kind: 'run_settle',
          seq: row.seq,
          actor: row.actor,
          reason: task.reason ?? '',
          runId: row.run_id ?? null,
        };
      } else {
        activeHold = null;
      }
      continue;
    }
    if (row.action === 'run.settle_late') {
      const detail = parseChangeDetail(row.detail_json);
      if (detail.reason === 'revision') activeHold = null;
      continue;
    }
    if (HOLD_EXIT_ACTIONS.has(row.action)) {
      activeHold = null;
    }
  }
  if (!activeHold || !Number.isSafeInteger(activeHold.seq) || activeHold.seq <= 0) {
    return null;
  }
  return activeHold;
}

export function taskHoldEpoch(
  ledger: Pick<Ledger, 'listChanges'>,
  taskId: string,
): number | null {
  return authoritativeHoldEvent(ledger, { id: taskId })?.seq ?? null;
}
