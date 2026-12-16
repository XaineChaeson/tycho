// Single v72 SQLite persistence store for task-level executor repair RecoveryIntent
// and monotonic recovery_consumed_epoch CAS (docs/design/ledger-v72.md).
import type { RecoveryIntent } from '../shared/executor-updates.ts';
import type { Db } from './db.ts';

interface RecoveryTaskRow {
  id: string;
  project_id: string | null;
  state: string;
  revision: number;
  recovery_json: string | null;
  recovery_consumed_epoch: number | null;
}

function parsePendingIntent(
  taskId: string,
  projectId: string | null,
  revision: number,
  rawJson: string | null,
  consumedEpoch: number | null,
): RecoveryIntent | undefined {
  if (!rawJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const intent = parsed as Partial<RecoveryIntent>;
  if (
    intent.task_id !== taskId
    || (intent.project_id !== undefined && intent.project_id !== projectId)
    || intent.expected_revision !== revision
    || intent.auto_recover_on_recheck !== true
    || intent.blocked_layer !== 'executor_env_error'
    || typeof intent.blocked_epoch !== 'number'
    || !Number.isSafeInteger(intent.blocked_epoch)
    || intent.blocked_epoch <= (consumedEpoch ?? -1)
    || typeof intent.machine_uid !== 'string' || intent.machine_uid.trim() === ''
    || typeof intent.node_id !== 'string' || intent.node_id.trim() === ''
    || typeof intent.executor !== 'string' || intent.executor.trim() === ''
    || typeof intent.attempt_id !== 'string' || intent.attempt_id.trim() === ''
  ) {
    return undefined;
  }
  return {
    task_id: intent.task_id,
    ...(intent.scope_digest !== undefined ? { scope_digest: intent.scope_digest } : {}),
    ...(typeof intent.project_id === 'string' && intent.project_id.trim() !== '' ? { project_id: intent.project_id.trim() } : {}),
    expected_revision: intent.expected_revision,
    blocked_epoch: intent.blocked_epoch,
    blocked_layer: 'executor_env_error',
    machine_uid: intent.machine_uid,
    node_id: intent.node_id,
    executor: intent.executor,
    attempt_id: intent.attempt_id,
    auto_recover_on_recheck: true,
  };
}

export type RegisterRecoveryInput = Omit<RecoveryIntent, 'blocked_epoch' | 'blocked_layer' | 'auto_recover_on_recheck'> & {
  blocked_epoch?: number;
};

export interface HeldTaskClassificationFacts {
  holdActor: string | null;
  hasOpenApproval: boolean;
  hasPendingAutoRecovery: boolean;
}

const HELD_FACTS_CHUNK_SIZE = 200;

export function repairStore(db: Db) {
  function pending(taskId: string): RecoveryIntent | undefined {
    const row = db.get<{ project_id: string | null; recovery_json: string; revision: number; recovery_consumed_epoch: number | null }>(
      "SELECT project_id,recovery_json,revision,recovery_consumed_epoch FROM task WHERE id=? AND state='held' AND recovery_json IS NOT NULL",
      taskId,
    );
    if (!row) return undefined;
    return parsePendingIntent(taskId, row.project_id, row.revision, row.recovery_json, row.recovery_consumed_epoch);
  }

  function listPendingForMachine(machineUid: string, nodeId?: string): RecoveryIntent[] {
    if (!machineUid) return [];
    const rows = db.all<RecoveryTaskRow>(
      "SELECT id,project_id,state,revision,recovery_json,recovery_consumed_epoch FROM task WHERE state='held' AND recovery_json IS NOT NULL",
    );
    const out: RecoveryIntent[] = [];
    for (const row of rows) {
      const intent = parsePendingIntent(row.id, row.project_id, row.revision, row.recovery_json, row.recovery_consumed_epoch);
      if (!intent) continue;
      if (intent.machine_uid !== machineUid) continue;
      if (nodeId && intent.node_id !== nodeId) continue;
      out.push(intent);
    }
    return out;
  }

  function register(input: RegisterRecoveryInput): RecoveryIntent | undefined {
    return db.savepoint(() => {
      const row = db.get<RecoveryTaskRow>(
        'SELECT id,project_id,state,revision,recovery_json,recovery_consumed_epoch FROM task WHERE id=?',
        input.task_id,
      );
      if (!row || row.state !== 'held' || row.revision !== input.expected_revision) return undefined;
      if (input.project_id !== undefined && row.project_id !== input.project_id) return undefined;
      const consumed = row.recovery_consumed_epoch ?? -1;
      const existing = parsePendingIntent(row.id, row.project_id, row.revision, row.recovery_json, row.recovery_consumed_epoch);
      const nextEpoch = input.blocked_epoch !== undefined
        ? input.blocked_epoch
        : Math.max(row.recovery_consumed_epoch ?? 0, existing?.blocked_epoch ?? 0) + 1;
      if (!Number.isSafeInteger(nextEpoch) || nextEpoch <= consumed) return undefined;
      if (!input.machine_uid.trim() || !input.node_id.trim() || !input.executor.trim() || !input.attempt_id.trim()) {
        return undefined;
      }
      const intent: RecoveryIntent = {
        task_id: row.id,
        ...(input.scope_digest ? { scope_digest: input.scope_digest } : {}),
        ...(row.project_id ? { project_id: row.project_id } : {}),
        expected_revision: row.revision,
        blocked_epoch: nextEpoch,
        blocked_layer: 'executor_env_error',
        machine_uid: input.machine_uid.trim(),
        node_id: input.node_id.trim(),
        executor: input.executor.trim(),
        attempt_id: input.attempt_id.trim(),
        auto_recover_on_recheck: true,
      };
      db.run(
        "UPDATE task SET recovery_json=? WHERE id=? AND state='held' AND revision=?",
        JSON.stringify(intent),
        row.id,
        row.revision,
      );
      return pending(row.id);
    });
  }

  // Atomic single-use CAS inside the active transaction: advances recovery_consumed_epoch
  // and clears recovery_json so duplicate or concurrent rechecks can never consume the same epoch twice.
  function consume(taskId: string, expectedRevision: number, blockedEpoch: number): boolean {
    if (!Number.isSafeInteger(blockedEpoch)) return false;
    return db.savepoint(() => {
      const cur = pending(taskId);
      if (!cur || cur.expected_revision !== expectedRevision || cur.blocked_epoch !== blockedEpoch) {
        return false;
      }
      db.run(
        "UPDATE task SET recovery_consumed_epoch=?, recovery_json=NULL WHERE id=? AND state='held' AND revision=? AND recovery_json IS NOT NULL AND (recovery_consumed_epoch IS NULL OR recovery_consumed_epoch < ?)",
        blockedEpoch,
        taskId,
        expectedRevision,
        blockedEpoch,
      );
      const after = db.get<{ recovery_consumed_epoch: number | null; recovery_json: string | null }>(
        'SELECT recovery_consumed_epoch, recovery_json FROM task WHERE id=?',
        taskId,
      );
      return after?.recovery_consumed_epoch === blockedEpoch && after.recovery_json === null;
    });
  }

  function clear(taskId: string): void {
    db.savepoint(() => {
      db.run('UPDATE task SET recovery_json=NULL WHERE id=?', taskId);
    });
  }

  function consumedEpoch(taskId: string): number | null {
    return db.get<{ recovery_consumed_epoch: number | null }>(
      'SELECT recovery_consumed_epoch FROM task WHERE id=?',
      taskId,
    )?.recovery_consumed_epoch ?? null;
  }

  // Batches only the three narrow facts required by `classifyHeldTask` (open approval existence,
  // latest `task.hold` actor without full `change`/`run.report` bodies, and validated pending
  // `RecoveryIntent`), chunked to stay well under SQLite's bind-parameter limit.
  function heldClassificationFacts(
    taskIds: readonly string[],
    chunkSize = HELD_FACTS_CHUNK_SIZE,
  ): Map<string, HeldTaskClassificationFacts> {
    const out = new Map<string, HeldTaskClassificationFacts>();
    if (taskIds.length === 0) return out;
    const unique = [...new Set(taskIds)];
    const openApprovals = new Set<string>();
    const lastHoldActors = new Map<string, string>();
    const lastHoldSeqs = new Map<string, number>();
    const pendingRecoveries = new Set<string>();

    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const marks = chunk.map(() => '?').join(', ');

      for (const row of db.all<{ task_id: string }>(
        `SELECT DISTINCT task_id FROM approval WHERE state = 'open' AND task_id IN (${marks})`,
        ...chunk,
      )) {
        openApprovals.add(row.task_id);
      }

      for (const row of db.all<{ task_id: string; actor: string; seq: number }>(
        `SELECT task_id, actor, seq FROM change WHERE task_id IN (${marks}) AND action = 'task.hold'`,
        ...chunk,
      )) {
        const prev = lastHoldSeqs.get(row.task_id);
        if (prev === undefined || row.seq > prev) {
          lastHoldSeqs.set(row.task_id, row.seq);
          lastHoldActors.set(row.task_id, row.actor);
        }
      }

      for (const row of db.all<{ id: string; project_id: string | null; revision: number; recovery_json: string; recovery_consumed_epoch: number | null }>(
        `SELECT id, project_id, revision, recovery_json, recovery_consumed_epoch
         FROM task
         WHERE id IN (${marks}) AND state = 'held' AND recovery_json IS NOT NULL`,
        ...chunk,
      )) {
        if (parsePendingIntent(row.id, row.project_id, row.revision, row.recovery_json, row.recovery_consumed_epoch)) {
          pendingRecoveries.add(row.id);
        }
      }
    }

    for (const id of unique) {
      out.set(id, {
        holdActor: lastHoldActors.get(id) ?? null,
        hasOpenApproval: openApprovals.has(id),
        hasPendingAutoRecovery: pendingRecoveries.has(id),
      });
    }
    return out;
  }

  return {
    pending,
    listPendingForMachine,
    register,
    consume,
    clear,
    consumedEpoch,
    heldClassificationFacts,
  };
}

export type RepairStore = ReturnType<typeof repairStore>;
