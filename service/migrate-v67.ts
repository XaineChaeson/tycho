// v66 → v67 ledger incremental DDL contract (Wave 2E-0).
//
// Single source of truth for the v67 schema additions, shared between incremental migration
// (`applyV67Migration`) and future fresh v67 ledger initialization (Wave 2E-4) so both paths
// produce identical table and index shapes.
//
// Invariants frozen here:
//   - Existing physical entity names (`project`, `project_lead`, `task`, `run`) stay unchanged.
//   - `task.skills_json` and `run.role_id` / `run.role_name` stay intact; `run` adds zero physical
//     columns so narrow hot-path columns remain ahead of `run.snapshot_json`.
//   - No `execution_mode` column and no `episode` / `episode_fts` tables are introduced.
//   - Retired open cross-project `deliver_project_message` approval cards are closed once in the
//     same transaction with the exact predicate and `approval.close` audit row format from
//     `service/ledger.ts`, with zero external delivery side effects.
import type { DatabaseSync } from 'node:sqlite';
import { ulid } from './ids.ts';

export const V66_SCHEMA_VERSION = 66;
export const V67_SCHEMA_VERSION = 67;

export const V67_NEW_TABLES = [
  'accepted_event',
  'breaker_scope',
  'consolidation_cursor',
  'consolidation_attempt',
  'notification_batch',
] as const;

export type V67AlteredTable = 'project' | 'project_lead' | 'approval' | 'machine' | 'push';

export interface V67ColumnAddition {
  readonly table: V67AlteredTable;
  readonly name: string;
  readonly definition: string;
}

export const V67_PROJECT_COLUMNS = [
  { table: 'project', name: 'pause_epoch', definition: 'pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0)' },
] as const satisfies readonly V67ColumnAddition[];

export const V67_PROJECT_LEAD_COLUMNS = [
  { table: 'project_lead', name: 'pause_epoch', definition: 'pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0)' },
  { table: 'project_lead', name: 'paused_at', definition: 'paused_at TEXT' },
] as const satisfies readonly V67ColumnAddition[];

export const V67_APPROVAL_COLUMNS = [
  { table: 'approval', name: 'origin_event_id', definition: 'origin_event_id TEXT' },
  { table: 'approval', name: 'answer_revision', definition: 'answer_revision INTEGER NOT NULL DEFAULT 0' },
] as const satisfies readonly V67ColumnAddition[];

export const V67_MACHINE_COLUMNS = [
  { table: 'machine', name: 'external_isolation_trust_json', definition: 'external_isolation_trust_json TEXT' },
] as const satisfies readonly V67ColumnAddition[];

export const V67_PUSH_COLUMNS = [
  { table: 'push', name: 'recipient_key', definition: 'recipient_key TEXT' },
  { table: 'push', name: 'event_type', definition: 'event_type TEXT' },
  { table: 'push', name: 'event_key', definition: 'event_key TEXT' },
  { table: 'push', name: 'delivery_tier', definition: 'delivery_tier TEXT' },
  { table: 'push', name: 'route_status', definition: 'route_status TEXT' },
  { table: 'push', name: 'payload_hash', definition: 'payload_hash TEXT' },
  { table: 'push', name: 'batch_key', definition: 'batch_key TEXT' },
  { table: 'push', name: 'breaker_scope', definition: 'breaker_scope TEXT' },
  { table: 'push', name: 'breaker_epoch', definition: 'breaker_epoch INTEGER' },
  { table: 'push', name: 'first_notification_id', definition: 'first_notification_id TEXT' },
] as const satisfies readonly V67ColumnAddition[];

export const V67_ALTER_COLUMNS: readonly V67ColumnAddition[] = [
  ...V67_PROJECT_COLUMNS,
  ...V67_PROJECT_LEAD_COLUMNS,
  ...V67_APPROVAL_COLUMNS,
  ...V67_MACHINE_COLUMNS,
  ...V67_PUSH_COLUMNS,
];

// Ready-to-splice column DDL fragments for fresh v67 CREATE TABLE definitions (Wave 2E-4).
const formatColumnFragment = (columns: readonly V67ColumnAddition[]): string =>
  columns.map((column) => `  ${column.definition}`).join(',\n');

export const V67_PROJECT_COLUMNS_DDL = formatColumnFragment(V67_PROJECT_COLUMNS);
export const V67_PROJECT_LEAD_COLUMNS_DDL = formatColumnFragment(V67_PROJECT_LEAD_COLUMNS);
export const V67_APPROVAL_COLUMNS_DDL = formatColumnFragment(V67_APPROVAL_COLUMNS);
export const V67_MACHINE_COLUMNS_DDL = formatColumnFragment(V67_MACHINE_COLUMNS);
export const V67_PUSH_COLUMNS_DDL = formatColumnFragment(V67_PUSH_COLUMNS);

// `pause_epoch` keeps INTEGER affinity per the frozen v67 contract without a typeof CHECK so
// SQLite stores both integer epochs and JSON PauseEpochToken snapshots faithfully if needed.
export const V67_ACCEPTED_EVENT_DDL = `CREATE TABLE IF NOT EXISTS accepted_event (
  id TEXT PRIMARY KEY,
  recipient_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  thread_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  root_id TEXT NOT NULL,
  cause_id TEXT,
  source_binding TEXT NOT NULL,
  external_id TEXT,
  dedup_key TEXT,
  payload_hash TEXT NOT NULL,
  pause_epoch INTEGER NOT NULL,
  constraints_json TEXT NOT NULL,
  message_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (recipient_key, seq),
  UNIQUE (dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_accepted_event_message_id ON accepted_event(message_id);
CREATE INDEX IF NOT EXISTS idx_accepted_event_root_id ON accepted_event(root_id);`;

export const V67_BREAKER_SCOPE_DDL = `CREATE TABLE IF NOT EXISTS breaker_scope (
  scope_key TEXT PRIMARY KEY,
  record_json TEXT NOT NULL
);`;

export const V67_CONSOLIDATION_DDL = `CREATE TABLE IF NOT EXISTS consolidation_cursor (
  agent_key TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  PRIMARY KEY (agent_key, vault_id)
);
CREATE TABLE IF NOT EXISTS consolidation_attempt (
  vault_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  target_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (vault_id, digest)
);`;

// Matches `service/notification-routing.ts` vocabulary:
//   - event_type: 'breaker_opened' (INTERRUPT_EVENT_TYPES)
//   - delivery_tier: 'interrupt' (NOTIFICATION_TIERS; digest-downgraded breaker events are excluded)
//   - route_status: non-NULL and != 'suppressed' (OUTBOX_NOTIFICATION_STATUSES: 'pending'/'delivered'
//     stay unique per (breaker_scope, breaker_epoch); legacy rows have route_status IS NULL, and
//     repeated suppressed observations have route_status = 'suppressed').
export const V67_NOTIFICATION_DDL = `CREATE INDEX IF NOT EXISTS idx_push_recipient_route_created ON push(recipient_key, route_status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_breaker_interrupt_once ON push(breaker_scope, breaker_epoch)
  WHERE event_type = 'breaker_opened'
    AND delivery_tier = 'interrupt'
    AND route_status IS NOT NULL
    AND route_status != 'suppressed'
    AND breaker_scope IS NOT NULL
    AND breaker_epoch IS NOT NULL;
CREATE TABLE IF NOT EXISTS notification_batch (
  batch_key TEXT PRIMARY KEY,
  recipient_key TEXT NOT NULL,
  window_end_at TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  status TEXT NOT NULL,
  item_ids_json TEXT NOT NULL
);`;

export const V67_TABLES_AND_INDEXES_DDL = [
  V67_ACCEPTED_EVENT_DDL,
  V67_BREAKER_SCOPE_DDL,
  V67_CONSOLIDATION_DDL,
  V67_NOTIFICATION_DDL,
].join('\n\n');

// Exact predicate from `service/ledger.ts` open-time retirement sweep for legacy cross-project
// delivery approval cards: only open, task-unbound rows whose `action_json` is valid JSON with
// `$.kind = 'deliver_project_message'` are closed.
export const RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE = `task_id IS NULL AND state = 'open'
  AND CASE WHEN json_valid(action_json) THEN json_extract(action_json, '$.kind') END = 'deliver_project_message'`;

export interface ClosedRetiredApproval {
  readonly id: string;
  readonly project_id: string | null;
}

export interface V67MigrationResult {
  readonly applied: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly closedApprovals: readonly ClosedRetiredApproval[];
}

function requireIsoInstant(value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || !Number.isFinite(Date.parse(value))) {
    throw new Error(`无效的迁移时间戳：${String(value)}`);
  }
  return value;
}

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

function readSchemaVersion(db: DatabaseSync): number | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setting'").get()) {
    return undefined;
  }
  const row = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as
    | { value_json: string }
    | undefined;
  if (!row || !/^\d+$/.test(row.value_json)) return undefined;
  return Number(row.value_json);
}

function hasColumn(db: DatabaseSync, table: V67AlteredTable, column: string): boolean {
  return db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column) !== undefined;
}

// Closes legacy open cross-project `deliver_project_message` approval cards and records one
// `approval.close` audit row per closed card in the same transaction, with zero external delivery.
export function closeRetiredProjectMessageApprovals(
  db: DatabaseSync,
  now: string = new Date().toISOString(),
): ClosedRetiredApproval[] {
  const at = requireIsoInstant(now);
  return inTransaction(db, () => {
    const hasMatches = db.prepare(`SELECT 1 FROM approval WHERE ${RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE} LIMIT 1`).get();
    if (!hasMatches) return [];
    const closed = db.prepare(
      `UPDATE approval SET state = 'closed', decided_at = ? WHERE ${RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE} RETURNING id, project_id`,
    ).all(at) as unknown as { id: string; project_id: string | null }[];
    const ordered: ClosedRetiredApproval[] = closed
      .map((row) => ({ id: String(row.id), project_id: row.project_id === null ? null : String(row.project_id) }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const insertChange = db.prepare(
      `INSERT INTO change (id, created_at, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id)
       VALUES (?, ?, ?, 'service', NULL, NULL, NULL, 'approval.close', ?, NULL)`,
    );
    for (const { id, project_id } of ordered) {
      insertChange.run(
        ulid(),
        at,
        at,
        JSON.stringify({ approval_id: id, project_id, reason: 'retired_project_message' }),
      );
    }
    return ordered;
  });
}

// Applies the v66 → v67 schema migration atomically inside the caller's transaction or a fresh
// `BEGIN IMMEDIATE` transaction. Follows `service/db.ts`'s `migrate()` convention: an already-v67
// ledger is an idempotent no-op that writes nothing, while any version other than 66 or 67 fails
// loudly without mutating the database.
export function applyV67Migration(
  db: DatabaseSync,
  now: string = new Date().toISOString(),
): V67MigrationResult {
  const at = requireIsoInstant(now);
  const initialVersion = readSchemaVersion(db);
  if (initialVersion === undefined) {
    throw new Error('无法执行 v66 → v67 迁移：缺少有效的 setting.schema_version');
  }
  if (initialVersion === V67_SCHEMA_VERSION) {
    return {
      applied: false,
      fromVersion: V67_SCHEMA_VERSION,
      toVersion: V67_SCHEMA_VERSION,
      closedApprovals: [],
    };
  }
  if (initialVersion !== V66_SCHEMA_VERSION) {
    throw new Error(`无法执行 v66 → v67 迁移：当前数据库 schema_version 为 ${initialVersion}，仅支持从 ${V66_SCHEMA_VERSION} 升级`);
  }

  return inTransaction(db, () => {
    const currentVersion = readSchemaVersion(db);
    if (currentVersion === V67_SCHEMA_VERSION) {
      return {
        applied: false,
        fromVersion: V67_SCHEMA_VERSION,
        toVersion: V67_SCHEMA_VERSION,
        closedApprovals: [],
      };
    }
    if (currentVersion !== V66_SCHEMA_VERSION) {
      throw new Error(`无法执行 v66 → v67 迁移：当前数据库 schema_version 为 ${String(currentVersion)}，仅支持从 ${V66_SCHEMA_VERSION} 升级`);
    }

    for (const column of V67_ALTER_COLUMNS) {
      if (!hasColumn(db, column.table, column.name)) {
        db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${column.definition}`);
      }
    }
    db.exec(V67_TABLES_AND_INDEXES_DDL);
    const closedApprovals = closeRetiredProjectMessageApprovals(db, at);
    db.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'")
      .run(JSON.stringify(V67_SCHEMA_VERSION));

    return {
      applied: true,
      fromVersion: V66_SCHEMA_VERSION,
      toVersion: V67_SCHEMA_VERSION,
      closedApprovals,
    };
  });
}
