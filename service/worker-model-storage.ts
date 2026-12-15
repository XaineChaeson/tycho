// Single-source persistence adapter for Worker model selection, CAS version, pending round state,
// and frozen queued inputs. Automatically uses WP0's v72 first-class SQLite columns on `task` &
// `input` when present (zero `change` table scans), and falls back to a clean single-writer bridge
// on v71 ledgers until WP0's v72 schema migration lands — without touching `service/db.ts`.
import type { RouterModel, WorkerInputKind } from '../shared/router-model.ts';
import { writeChange, type Db } from './db.ts';
import { ulid } from './ids.ts';
import type { Ctx } from './ledger.ts';

export type TaskEmptyReturnState = 'ready' | 'held' | 'done' | 'draft' | 'waiting_timer';

export interface StoredPendingRound {
  pending: {
    source: 'queue' | 'resume' | 'retry';
    selection: RouterModel | null;
    strict: boolean;
  } | null;
  return_state_when_empty: TaskEmptyReturnState | null;
}

export interface StoredTaskModelState {
  selection: RouterModel | null;
  version: number;
}

export interface QueuedInputRecord {
  id: string;
  text: string;
  kind: WorkerInputKind;
  worker_model: RouterModel | null;
}

export const EMPTY_PENDING_ROUND: StoredPendingRound = {
  pending: null,
  return_state_when_empty: null,
};

const VALID_INPUT_KINDS = new Set<WorkerInputKind>(['followup', 'approval', 'override', 'continue', 'rework', 'auto_continue']);
const VALID_RETURN_STATES = new Set<TaskEmptyReturnState>(['ready', 'held', 'done', 'draft', 'waiting_timer']);
const LEGACY_INPUT_ACTIONS = "'task.continue','task.rework','input.add','approval.answer','approval.auto_proceed','approval.override'";

export function parseModelJson(raw: string | null | undefined): RouterModel | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RouterModel | null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function sameWorkerModel(a: RouterModel | null | undefined, b: RouterModel | null | undefined): boolean {
  return (a?.executor ?? null) === (b?.executor ?? null)
    && (a?.model ?? null) === (b?.model ?? null)
    && (a?.effort ?? null) === (b?.effort ?? null);
}

function normalizeKind(raw: unknown): WorkerInputKind {
  if (raw === 'auto_proceed') return 'approval';
  return typeof raw === 'string' && VALID_INPUT_KINDS.has(raw as WorkerInputKind) ? (raw as WorkerInputKind) : 'followup';
}

export function parseStoredPendingRound(raw: string | null | undefined): StoredPendingRound {
  if (!raw) return EMPTY_PENDING_ROUND;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_PENDING_ROUND;
    const rawPending = parsed.pending as Record<string, unknown> | null | undefined;
    let pending: StoredPendingRound['pending'] = null;
    if (rawPending && typeof rawPending === 'object' && !Array.isArray(rawPending)) {
      const source = rawPending.source;
      if (source === 'queue' || source === 'resume' || source === 'retry') {
        const sel = rawPending.selection && typeof rawPending.selection === 'object' && !Array.isArray(rawPending.selection)
          ? (rawPending.selection as RouterModel)
          : null;
        pending = { source, selection: sel, strict: Boolean(rawPending.strict) };
      }
    }
    const rawReturn = parsed.return_state_when_empty;
    const returnState = typeof rawReturn === 'string' && VALID_RETURN_STATES.has(rawReturn as TaskEmptyReturnState)
      ? (rawReturn as TaskEmptyReturnState)
      : null;
    return { pending, return_state_when_empty: returnState };
  } catch {
    return EMPTY_PENDING_ROUND;
  }
}

function tableHasColumns(db: Db, table: string, required: readonly string[]): boolean {
  const cols = new Set(db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
  return required.every((name) => cols.has(name));
}

export function hasV72WorkerModelColumns(db: Db): boolean {
  return tableHasColumns(db, 'task', ['model_selection_json', 'model_selection_version', 'pending_round_json'])
    && tableHasColumns(db, 'input', ['kind', 'worker_model_json']);
}

export interface WorkerModelStorage {
  readonly mode: 'v72_columns' | 'v71_bridge';
  readTaskModel(taskId: string): StoredTaskModelState;
  writeTaskModel(taskId: string, selection: RouterModel | null, nextVersion: number, ctx: Ctx): void;
  readPendingRound(taskId: string): StoredPendingRound;
  writePendingRound(taskId: string, state: StoredPendingRound): void;
  insertInput(args: {
    id: string;
    createdAt: string;
    taskId: string;
    text: string;
    actor: string;
    messageId: string | null;
    kind: WorkerInputKind;
    workerModel: RouterModel | null;
  }): void;
  rebindQueuedInputs(taskId: string, inputIds: readonly string[], workerModel: RouterModel | null): void;
  readQueuedInputs(taskId: string): QueuedInputRecord[];
}

const V71_STATE_KEY_PREFIX = 'worker_model_state.';

interface V71TaskState {
  selection: RouterModel | null;
  version: number;
  pending: StoredPendingRound['pending'];
  return_state_when_empty: TaskEmptyReturnState | null;
  inputs: Record<string, { kind: WorkerInputKind; worker_model: RouterModel | null }>;
}

export function taskModelFromRow(
  row: { model_selection_json?: string | null; model_selection_version?: number } | undefined,
): StoredTaskModelState {
  return {
    selection: parseModelJson(row?.model_selection_json),
    version: typeof row?.model_selection_version === 'number' ? row.model_selection_version : 0,
  };
}

export function queuedInputRecordsFromRows(
  rows: readonly { id: string; text: string; state?: string; kind?: string | null; worker_model_json?: string | null }[],
): QueuedInputRecord[] {
  const out: QueuedInputRecord[] = [];
  for (const row of rows) {
    if (row.state !== undefined && row.state !== 'queued') continue;
    out.push({
      id: row.id,
      text: row.text,
      kind: normalizeKind(row.kind),
      worker_model: parseModelJson(row.worker_model_json),
    });
  }
  return out;
}

export function createWorkerModelStorage(db: Db): WorkerModelStorage {
  if (hasV72WorkerModelColumns(db)) {
    return {
      mode: 'v72_columns',
      readTaskModel(taskId) {
        const row = db.get<{ model_selection_json: string | null; model_selection_version: number }>(
          'SELECT model_selection_json, model_selection_version FROM task WHERE id = ?',
          taskId,
        );
        return taskModelFromRow(row);
      },
      writeTaskModel(taskId, selection, nextVersion, ctx) {
        db.run(
          'UPDATE task SET model_selection_json = ?, model_selection_version = ? WHERE id = ?',
          selection ? JSON.stringify(selection) : null,
          nextVersion,
          taskId,
        );
        writeChange(db, 'task.model', ctx, { taskId }, { selection, version: nextVersion });
      },
      readPendingRound(taskId) {
        const row = db.get<{ pending_round_json: string | null }>(
          'SELECT pending_round_json FROM task WHERE id = ?',
          taskId,
        );
        return parseStoredPendingRound(row?.pending_round_json);
      },
      writePendingRound(taskId, state) {
        const raw = state.pending === null && state.return_state_when_empty === null ? null : JSON.stringify(state);
        db.run('UPDATE task SET pending_round_json = ? WHERE id = ?', raw, taskId);
      },
      insertInput({ id, createdAt, taskId, text, actor, messageId, kind, workerModel }) {
        db.run(
          `INSERT INTO input (id, created_at, task_id, text, actor, message_id, state, kind, worker_model_json)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
          id,
          createdAt,
          taskId,
          text,
          actor,
          messageId,
          kind,
          workerModel ? JSON.stringify(workerModel) : null,
        );
      },
      rebindQueuedInputs(taskId, inputIds, workerModel) {
        const raw = workerModel ? JSON.stringify(workerModel) : null;
        for (const id of inputIds) {
          db.run(`UPDATE input SET worker_model_json = ? WHERE id = ? AND task_id = ? AND state = 'queued'`, raw, id, taskId);
        }
      },
      readQueuedInputs(taskId) {
        const rows = db.all<{ id: string; text: string; kind: string | null; worker_model_json: string | null }>(
          `SELECT id, text, kind, worker_model_json FROM input WHERE task_id = ? AND state = 'queued' ORDER BY rowid`,
          taskId,
        );
        return queuedInputRecordsFromRows(rows);
      },
    };
  }

  // Pre-WP0 v71 bridge: persists per-task single-writer state in one O(1) `setting` row
  // (`worker_model_state.<taskId>`) inside the caller's SQLite transaction — zero extra `change`
  // rows, zero table additions, zero 11-action reverse-engineering, and full `Db.reopen()` durability.
  function readV71State(taskId: string): V71TaskState | null {
    const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', V71_STATE_KEY_PREFIX + taskId);
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json) as Partial<V71TaskState>;
      const pendingState = parseStoredPendingRound(row.value_json);
      return {
        selection: parsed.selection && typeof parsed.selection === 'object' ? parsed.selection : null,
        version: typeof parsed.version === 'number' && Number.isInteger(parsed.version) ? parsed.version : 0,
        pending: pendingState.pending,
        return_state_when_empty: pendingState.return_state_when_empty,
        inputs: parsed.inputs && typeof parsed.inputs === 'object' && !Array.isArray(parsed.inputs) ? { ...parsed.inputs } : {},
      };
    } catch {
      return null;
    }
  }

  function legacyTaskModel(taskId: string): StoredTaskModelState {
    const row = db.get<{ detail_json: string }>(
      "SELECT detail_json FROM change WHERE task_id = ? AND action = 'task.model' ORDER BY seq DESC LIMIT 1",
      taskId,
    );
    if (!row) return { selection: null, version: 0 };
    const parsed = JSON.parse(row.detail_json) as { selection?: RouterModel | null; version?: number };
    const version = typeof parsed.version === 'number' && Number.isInteger(parsed.version)
      ? parsed.version
      : db.get<{ n: number }>("SELECT COUNT(*) AS n FROM change WHERE task_id = ? AND action = 'task.model'", taskId)?.n ?? 0;
    return { selection: parsed.selection ?? null, version };
  }

  function loadOrInitV71State(taskId: string): V71TaskState {
    const existing = readV71State(taskId);
    if (existing) return existing;
    const legacy = legacyTaskModel(taskId);
    return { selection: legacy.selection, version: legacy.version, pending: null, return_state_when_empty: null, inputs: {} };
  }

  function saveV71State(taskId: string, state: V71TaskState): void {
    const key = V71_STATE_KEY_PREFIX + taskId;
    const isEmpty = state.selection === null
      && state.version === 0
      && state.pending === null
      && state.return_state_when_empty === null
      && Object.keys(state.inputs).length === 0;
    if (isEmpty) {
      db.run('DELETE FROM setting WHERE key = ?', key);
      return;
    }
    db.run(
      `INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      ulid(),
      new Date().toISOString(),
      key,
      JSON.stringify(state),
    );
  }

  return {
    mode: 'v71_bridge',
    readTaskModel(taskId) {
      const existing = readV71State(taskId);
      if (existing) return { selection: existing.selection, version: existing.version };
      return legacyTaskModel(taskId);
    },
    writeTaskModel(taskId, selection, nextVersion, ctx) {
      const state = loadOrInitV71State(taskId);
      state.selection = selection;
      state.version = nextVersion;
      saveV71State(taskId, state);
      writeChange(db, 'task.model', ctx, { taskId }, { selection, version: nextVersion });
    },
    readPendingRound(taskId) {
      const existing = readV71State(taskId);
      if (!existing) return EMPTY_PENDING_ROUND;
      return { pending: existing.pending, return_state_when_empty: existing.return_state_when_empty };
    },
    writePendingRound(taskId, next) {
      const state = loadOrInitV71State(taskId);
      state.pending = next.pending;
      state.return_state_when_empty = next.return_state_when_empty;
      // Prune metadata for inputs that are no longer queued so the state blob stays O(queued).
      if (Object.keys(state.inputs).length > 0) {
        const queuedIds = new Set(
          db.all<{ id: string }>(`SELECT id FROM input WHERE task_id = ? AND state = 'queued'`, taskId).map((r) => r.id),
        );
        for (const id of Object.keys(state.inputs)) {
          if (!queuedIds.has(id)) delete state.inputs[id];
        }
      }
      saveV71State(taskId, state);
    },
    insertInput({ id, createdAt, taskId, text, actor, messageId, kind, workerModel }) {
      db.run(
        `INSERT INTO input (id, created_at, task_id, text, actor, message_id, state) VALUES (?, ?, ?, ?, ?, ?, 'queued')`,
        id,
        createdAt,
        taskId,
        text,
        actor,
        messageId,
      );
      const state = loadOrInitV71State(taskId);
      state.inputs[id] = { kind, worker_model: workerModel };
      saveV71State(taskId, state);
    },
    rebindQueuedInputs(taskId, inputIds, workerModel) {
      const state = loadOrInitV71State(taskId);
      for (const id of inputIds) {
        const existing = state.inputs[id];
        state.inputs[id] = { kind: existing ? normalizeKind(existing.kind) : 'followup', worker_model: workerModel };
      }
      saveV71State(taskId, state);
    },
    readQueuedInputs(taskId) {
      const rows = db.all<{ id: string; text: string }>(
        `SELECT id, text FROM input WHERE task_id = ? AND state = 'queued' ORDER BY rowid`,
        taskId,
      );
      if (rows.length === 0) return [];
      const state = readV71State(taskId);
      return rows.map((row) => {
        const meta = state?.inputs[row.id];
        if (meta) {
          return {
            id: row.id,
            text: row.text,
            kind: normalizeKind(meta.kind),
            worker_model: meta.worker_model ?? null,
          };
        }
        const legacy = db.get<{ model: string | null }>(
          `SELECT json_extract(detail_json, '$.worker_model') AS model FROM change
           WHERE task_id = ? AND action IN (${LEGACY_INPUT_ACTIONS})
             AND json_extract(detail_json, '$.input_id') = ?
           ORDER BY seq DESC LIMIT 1`,
          taskId,
          row.id,
        );
        return {
          id: row.id,
          text: row.text,
          kind: 'followup' as const,
          worker_model: parseModelJson(legacy?.model),
        };
      });
    },
  };
}
