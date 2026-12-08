// Frozen v66 → v67 incremental DDL contract tests (Wave 2E-0).
//
// Failures guarded by this suite:
//   - `tests/fixtures/ledger/schema-v66.sql` drifting from what a real v66 `Db` initializes, or
//     omitting `setting.schema_version = 66`;
//   - `applyV67Migration` renaming core tables (`project`, `project_lead`, `task`, `run`), dropping
//     `task.skills_json` or `run.role_id`/`run.role_name`, appending columns to `run` after
//     `snapshot_json`, or leaking unapproved `execution_mode` / `episode` schema objects;
//   - fresh v67 DDL fragments (`V67_*_COLUMNS_DDL` + `V67_TABLES_AND_INDEXES_DDL`) diverging from
//     the table and index shapes produced by migrating a v66 database;
//   - missing or broken NOT NULL, DEFAULT, CHECK (`pause_epoch >= 0`), PRIMARY KEY, UNIQUE
//     (`(recipient_key, seq)`, `dedup_key` allowing multiple NULLs), or partial UNIQUE
//     (`idx_push_breaker_interrupt_once` allowing legacy NULLs, digest-downgraded breaker events,
//     and multiple suppressed observations while rejecting a second unsuppressed interrupt);
//   - legacy `deliver_project_message` approval card closure missing matching rows, touching
//     answered/closed/task-bound/unknown/malformed cards, altering the `approval.close` audit
//     shape from `service/ledger.ts`, or creating outbound rows in `outbox`/`push`;
//   - mid-migration or outer-transaction failures leaving partial DDL or audit mutations behind;
//   - repeated migration mutating an already-v67 ledger, or accepting wrong/missing schema versions.
import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import {
  V66_SCHEMA_VERSION,
  V67_APPROVAL_COLUMNS_DDL,
  V67_MACHINE_COLUMNS_DDL,
  V67_NEW_TABLES,
  V67_PROJECT_COLUMNS_DDL,
  V67_PROJECT_LEAD_COLUMNS_DDL,
  V67_PUSH_COLUMNS_DDL,
  V67_SCHEMA_VERSION,
  V67_TABLES_AND_INDEXES_DDL,
  applyV67Migration,
  closeRetiredProjectMessageApprovals,
} from '../service/migrate-v67.ts';
import {
  breakerScopeKey,
  pauseEpochToken,
  type AgentHierarchy,
  type BreakerScopeRecord,
} from '../service/execution-policy.ts';
import { CANDIDATE_KINDS, SUBMISSION_STATUSES } from '../service/consolidation.ts';
import {
  DIGEST_BATCH_STATUSES,
  INTERRUPT_EVENT_TYPES,
  NOTIFICATION_TIERS,
  OUTBOX_NOTIFICATION_STATUSES,
} from '../service/notification-routing.ts';
import { createV67StoreFixture, readSchemaV66Sql } from './v67-store-fixture.ts';

const AT = '2026-12-07T12:00:00.000Z';
const LATER = '2026-12-07T13:00:00.000Z';

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

interface MasterObject {
  readonly type: string;
  readonly name: string;
  readonly sql: string;
}

function tableColumns(db: DatabaseSync, table: string): ColumnInfo[] {
  return (db.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all() as unknown as ColumnInfo[])
    .map((row) => ({
      name: row.name,
      type: row.type,
      notnull: row.notnull,
      dflt_value: row.dflt_value,
      pk: row.pk,
    }));
}

function masterObjects(db: DatabaseSync): MasterObject[] {
  return (db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
  ).all() as unknown as MasterObject[]).map((row) => ({
    type: row.type,
    name: row.name,
    sql: row.sql.replace(/\r\n/g, '\n'),
  }));
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`).all(table) as { name: string }[])
    .map((row) => row.name);
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function indexDescriptors(db: DatabaseSync, table: string): { unique: number; partial: number; columns: string[]; sql: string | null }[] {
  const list = db.prepare(`SELECT name, "unique", partial FROM pragma_index_list('${table}')`).all() as {
    name: string;
    unique: number;
    partial: number;
  }[];
  return list
    .map((entry) => {
      const cols = (db.prepare(`SELECT name FROM pragma_index_info('${entry.name}') ORDER BY seqno`).all() as { name: string | null }[])
        .map((c) => c.name ?? '');
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(entry.name) as { sql: string | null } | undefined;
      return {
        unique: entry.unique,
        partial: entry.partial,
        columns: cols,
        sql: row?.sql ? normalizeSql(row.sql) : null,
      };
    })
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function assertIntegrityAndForeignKeys(db: DatabaseSync): void {
  const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  assert.deepEqual(integrity.map((row) => row.integrity_check), ['ok']);
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fk, []);
}

function insertPushRow(
  db: DatabaseSync,
  fields: {
    id: string;
    key: string;
    created_at?: string;
    level?: string;
    kind?: string;
    project_id?: string | null;
    payload_json?: string;
    state?: string;
    recipient_key?: string | null;
    event_type?: string | null;
    event_key?: string | null;
    delivery_tier?: string | null;
    route_status?: string | null;
    payload_hash?: string | null;
    batch_key?: string | null;
    breaker_scope?: string | null;
    breaker_epoch?: number | null;
    first_notification_id?: string | null;
  },
): void {
  db.prepare(`INSERT INTO push (
    id, created_at, key, level, kind, project_id, payload_json, state,
    recipient_key, event_type, event_key, delivery_tier, route_status,
    payload_hash, batch_key, breaker_scope, breaker_epoch, first_notification_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    fields.id,
    fields.created_at ?? AT,
    fields.key,
    fields.level ?? 'wait',
    fields.kind ?? 'notification',
    fields.project_id ?? null,
    fields.payload_json ?? '{}',
    fields.state ?? 'open',
    fields.recipient_key ?? null,
    fields.event_type ?? null,
    fields.event_key ?? null,
    fields.delivery_tier ?? null,
    fields.route_status ?? null,
    fields.payload_hash ?? null,
    fields.batch_key ?? null,
    fields.breaker_scope ?? null,
    fields.breaker_epoch ?? null,
    fields.first_notification_id ?? null,
  );
}

function insertAcceptedEvent(
  db: DatabaseSync,
  overrides: Partial<Record<string, string | number | null>> = {},
): void {
  const row: Record<string, string | number | null> = {
    id: 'ev-1',
    recipient_key: 'project:p1',
    seq: 1,
    thread_key: 'task:t1',
    kind: 'owner_message',
    origin: 'owner',
    root_id: 'ev-1',
    cause_id: null,
    source_binding: 'console:direct',
    external_id: null,
    dedup_key: null,
    payload_hash: 'a'.repeat(64),
    pause_epoch: 0,
    constraints_json: '[]',
    message_id: null,
    created_at: AT,
    ...overrides,
  };
  db.prepare(`INSERT INTO accepted_event (
    id, recipient_key, seq, thread_key, kind, origin, root_id, cause_id,
    source_binding, external_id, dedup_key, payload_hash, pause_epoch,
    constraints_json, message_id, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id,
    row.recipient_key,
    row.seq,
    row.thread_key,
    row.kind,
    row.origin,
    row.root_id,
    row.cause_id,
    row.source_binding,
    row.external_id,
    row.dedup_key,
    row.payload_hash,
    row.pause_epoch,
    row.constraints_json,
    row.message_id,
    row.created_at,
  );
}

function spliceColumnFragment(tableSql: string, fragment: string): string {
  // SQLite requires all column definitions before table-level constraints (e.g. `project_lead`'s `UNIQUE`).
  const trailingUnique = /,\s*\n(\s*UNIQUE\s*\([^)]+\)\s*\n\))$/.exec(tableSql);
  if (trailingUnique && trailingUnique.index !== undefined) {
    return `${tableSql.slice(0, trailingUnique.index)},\n${fragment},\n${trailingUnique[1]}`;
  }
  const closing = tableSql.lastIndexOf(')');
  assert.ok(closing > 0, `expected CREATE TABLE closing paren in: ${tableSql}`);
  return `${tableSql.slice(0, closing).trimEnd()},\n${fragment}\n)`;
}

test('schema-v66.sql loads as a valid v66 ledger and upgrades via Db to match a fresh latest Db', (t) => {
  assert.equal(V66_SCHEMA_VERSION, 66);
  assert.equal(V67_SCHEMA_VERSION, 67);
  assert.ok(SCHEMA_VERSION >= V67_SCHEMA_VERSION);

  const dir = mkdtempSync(join(tmpdir(), 'tycho-v66-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const freshPath = join(dir, 'fresh.db');
  const freshDb = new Db(freshPath, false);
  freshDb.close();

  const snapshotPath = join(dir, 'snapshot.db');
  const snapshotConn = new DatabaseSync(snapshotPath);
  try {
    snapshotConn.exec('PRAGMA foreign_keys = ON');
    snapshotConn.exec(readSchemaV66Sql());
    assertIntegrityAndForeignKeys(snapshotConn);
    const userVersion = snapshotConn.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(userVersion.user_version, 0);
  } finally {
    snapshotConn.close();
  }

  const verifiedV66 = verifySnapshot(snapshotPath);
  assert.equal(verifiedV66.get('schema_version'), '66');

  const upgradedDb = new Db(snapshotPath, false, {}, { log: () => {} });
  upgradedDb.close();
  assert.equal(verifySnapshot(snapshotPath).get('schema_version'), String(SCHEMA_VERSION));

  using freshConn = new DatabaseSync(freshPath, { readOnly: true });
  using upgradedRead = new DatabaseSync(snapshotPath, { readOnly: true });
  const freshTables = tableNames(freshConn);
  assert.deepEqual(tableNames(upgradedRead), freshTables);
  for (const table of freshTables) {
    assert.deepEqual(tableColumns(upgradedRead, table), tableColumns(freshConn, table), `column mismatch on ${table}`);
    assert.deepEqual(indexDescriptors(upgradedRead, table), indexDescriptors(freshConn, table), `index mismatch on ${table}`);
  }
});

test('v67 store fixture supports memory and file modes, seed hooks, and cleanup on close or throw', () => {
  const order: string[] = [];
  const mem = createV67StoreFixture({
    now: AT,
    seedV66: (db) => {
      order.push('seedV66');
      const v = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string };
      assert.equal(v.value_json, '66');
      db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p1', AT, 'Project 1');
    },
    seed: (db) => {
      order.push('seed');
      const v = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string };
      assert.equal(v.value_json, '67');
      const proj = db.prepare('SELECT pause_epoch FROM project WHERE id = ?').get('p1') as { pause_epoch: number };
      assert.equal(proj.pause_epoch, 0);
    },
  });
  assert.deepEqual(order, ['seedV66', 'seed']);
  assert.equal(mem.path, ':memory:');
  assert.equal(mem.dir, null);
  assert.deepEqual(mem.migration, { applied: true, fromVersion: 66, toVersion: 67, closedApprovals: [] });
  mem.close();
  mem.close();
  assert.equal(mem.db.isOpen, false);

  let tempDir: string | null = null;
  {
    using fileFixture = createV67StoreFixture({ mode: 'file', now: AT });
    tempDir = fileFixture.dir;
    assert.ok(tempDir !== null && existsSync(fileFixture.path));
    assertIntegrityAndForeignKeys(fileFixture.db);
  }
  assert.ok(tempDir !== null && !existsSync(tempDir));

  let failedDir: string | null = null;
  assert.throws(() => {
    createV67StoreFixture({
      mode: 'file',
      seedV66: (db) => {
        const list = db.prepare('PRAGMA database_list').all() as { name: string; file: string }[];
        const mainFile = list.find((entry) => entry.name === 'main')?.file ?? '';
        failedDir = join(mainFile, '..');
        throw new Error('seed boom');
      },
    });
  }, /seed boom/);
  assert.ok(failedDir !== null && !existsSync(failedDir));
});

test('applyV67Migration establishes exact tables, columns, defaults, indexes, and preserves v66 invariants', () => {
  using v66Only = new DatabaseSync(':memory:');
  v66Only.exec(readSchemaV66Sql());
  const v66RunColumns = tableColumns(v66Only, 'run');
  const v66TaskColumns = tableColumns(v66Only, 'task');
  const v66Tables = tableNames(v66Only);

  using fixture = createV67StoreFixture({
    now: AT,
    seedV66: (db) => {
      db.prepare('INSERT INTO project (id, created_at, name, paused_at) VALUES (?, ?, ?, ?)').run('p1', AT, 'Core', '2026-12-06T00:00:00.000Z');
      db.prepare('INSERT INTO project_lead (id, created_at, updated_at, project_id, name, last_active_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('l1', AT, AT, 'p1', 'lead-a', AT);
      db.prepare('INSERT INTO task (id, created_at, project_id, title, goal, state, created_by, skills_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('t1', AT, 'p1', 'Task', 'Goal', 'done', 'owner', '["skill-a"]');
      db.prepare('INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, role_id, role_name, tier, executor, snapshot_json) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('r1', AT, 't1', 'h1', 'ended', 'm1', 'implement', '工程交付', 'standard', 'codex', '{"brief":"keep-verbatim"}');
      db.prepare('INSERT INTO machine (id, uid, created_at, updated_at, host, node_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run('m1', 'uid-1', AT, AT, 'host-1', 'node-1');
      db.prepare('INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state) VALUES (?, ?, ?, ?, ?, ?)')
        .run('ap-legacy', AT, 't1', 'p1', '[]', 'open');
      db.prepare('INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('push-legacy', AT, 'legacy-key', 'result', 'done', 'p1', '{"ok":true}', 'open');
    },
  });
  const { db } = fixture;

  // Version & PRAGMAs.
  const versionRow = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string };
  assert.equal(versionRow.value_json, '67');
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);

  // Table set: exactly v66 tables + 5 new tables; no renames; no episode/episode_fts.
  const actualTables = tableNames(db);
  assert.deepEqual(actualTables, [...v66Tables, ...V67_NEW_TABLES].sort());
  for (const name of ['project', 'project_lead', 'task', 'run']) assert.ok(actualTables.includes(name));
  for (const forbidden of ['episode', 'episode_fts', 'agent', 'thread', 'thread_session']) {
    assert.equal(actualTables.includes(forbidden), false, `must not create ${forbidden}`);
  }
  for (const table of actualTables) {
    const names = tableColumns(db, table).map((c) => c.name);
    assert.equal(names.includes('execution_mode'), false, `must not add execution_mode to ${table}`);
  }

  // `run` and `task` stay untouched; narrow run metadata stays before snapshot_json.
  assert.deepEqual(tableColumns(db, 'run'), v66RunColumns);
  assert.deepEqual(tableColumns(db, 'task'), v66TaskColumns);
  assert.equal(v66RunColumns.at(-1)?.name, 'snapshot_json');
  assert.ok(v66TaskColumns.some((c) => c.name === 'skills_json'));
  const keptTask = db.prepare('SELECT skills_json FROM task WHERE id = ?').get('t1') as { skills_json: string };
  assert.equal(keptTask.skills_json, '["skill-a"]');
  const keptRun = db.prepare('SELECT role_id, role_name, snapshot_json FROM run WHERE id = ?').get('r1') as Record<string, string>;
  assert.deepEqual({ ...keptRun }, { role_id: 'implement', role_name: '工程交付', snapshot_json: '{"brief":"keep-verbatim"}' });

  // Pause columns & defaults & CHECK.
  assert.deepEqual(tableColumns(db, 'project').find((c) => c.name === 'pause_epoch'), {
    name: 'pause_epoch', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0,
  });
  assert.deepEqual(tableColumns(db, 'project_lead').find((c) => c.name === 'pause_epoch'), {
    name: 'pause_epoch', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0,
  });
  assert.deepEqual(tableColumns(db, 'project_lead').find((c) => c.name === 'paused_at'), {
    name: 'paused_at', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0,
  });
  const p1 = db.prepare('SELECT paused_at, pause_epoch FROM project WHERE id = ?').get('p1') as { paused_at: string; pause_epoch: number };
  assert.deepEqual({ ...p1 }, { paused_at: '2026-12-06T00:00:00.000Z', pause_epoch: 0 });
  const l1 = db.prepare('SELECT paused_at, pause_epoch FROM project_lead WHERE id = ?').get('l1') as { paused_at: string | null; pause_epoch: number };
  assert.deepEqual({ ...l1 }, { paused_at: null, pause_epoch: 0 });
  assert.throws(() => db.prepare('UPDATE project SET pause_epoch = -1 WHERE id = ?').run('p1'));
  assert.throws(() => db.prepare('UPDATE project_lead SET pause_epoch = -1 WHERE id = ?').run('l1'));
  db.prepare('UPDATE project SET pause_epoch = 3 WHERE id = ?').run('p1');
  db.prepare('UPDATE project_lead SET pause_epoch = 2, paused_at = ? WHERE id = ?').run(AT, 'l1');

  // Approval columns & defaults.
  assert.deepEqual(tableColumns(db, 'approval').slice(-2), [
    { name: 'origin_event_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'answer_revision', type: 'INTEGER', notnull: 1, dflt_value: '0', pk: 0 },
  ]);
  const legacyApproval = db.prepare('SELECT origin_event_id, answer_revision FROM approval WHERE id = ?').get('ap-legacy') as {
    origin_event_id: string | null;
    answer_revision: number;
  };
  assert.deepEqual({ ...legacyApproval }, { origin_event_id: null, answer_revision: 0 });

  // Machine column & default.
  assert.deepEqual(tableColumns(db, 'machine').at(-1), {
    name: 'external_isolation_trust_json', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0,
  });
  const m1 = db.prepare('SELECT external_isolation_trust_json FROM machine WHERE id = ?').get('m1') as {
    external_isolation_trust_json: string | null;
  };
  assert.equal(m1.external_isolation_trust_json, null);

  // New tables exact schemas.
  assert.deepEqual(tableColumns(db, 'accepted_event'), [
    { name: 'id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 1 },
    { name: 'recipient_key', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'seq', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'thread_key', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'kind', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'origin', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'root_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'cause_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'source_binding', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'external_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'dedup_key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'payload_hash', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'pause_epoch', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'constraints_json', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'message_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'created_at', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  ]);
  assert.deepEqual(indexNames(db, 'accepted_event'), [
    'idx_accepted_event_message_id',
    'idx_accepted_event_root_id',
  ]);

  assert.deepEqual(tableColumns(db, 'breaker_scope'), [
    { name: 'scope_key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 1 },
    { name: 'record_json', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  ]);

  assert.deepEqual(tableColumns(db, 'consolidation_cursor'), [
    { name: 'agent_key', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
    { name: 'vault_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 2 },
    { name: 'cursor', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  ]);

  assert.deepEqual(tableColumns(db, 'consolidation_attempt'), [
    { name: 'vault_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
    { name: 'digest', type: 'TEXT', notnull: 1, dflt_value: null, pk: 2 },
    { name: 'target_path', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'kind', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'status', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'at', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  ]);

  assert.deepEqual(tableColumns(db, 'push').slice(-10), [
    { name: 'recipient_key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'event_type', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'event_key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'delivery_tier', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'route_status', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'payload_hash', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'batch_key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'breaker_scope', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'breaker_epoch', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'first_notification_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
  ]);
  assert.deepEqual(indexNames(db, 'push'), [
    'idx_push_breaker_interrupt_once',
    'idx_push_recipient_route_created',
    'push_open',
  ]);
  const legacyPush = db.prepare('SELECT route_status, recipient_key, breaker_scope, breaker_epoch FROM push WHERE id = ?').get('push-legacy') as Record<string, unknown>;
  assert.deepEqual({ ...legacyPush }, { route_status: null, recipient_key: null, breaker_scope: null, breaker_epoch: null });

  assert.deepEqual(tableColumns(db, 'notification_batch'), [
    { name: 'batch_key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 1 },
    { name: 'recipient_key', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'window_end_at', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'committed_at', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'status', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'item_ids_json', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  ]);

  // Existing `message(channel, external_id)` uniqueness survives intact.
  db.prepare("INSERT INTO message (id, created_at, channel, external_id, direction, text, at) VALUES ('m1', ?, 'wecom', 'ext-1', 'in', 'hi', ?)").run(AT, AT);
  assert.throws(() => {
    db.prepare("INSERT INTO message (id, created_at, channel, external_id, direction, text, at) VALUES ('m2', ?, 'wecom', 'ext-1', 'in', 'dup', ?)").run(AT, AT);
  });

  // Fresh CREATE TABLE using exported DDL fragments matches migrated v66 → v67 table & index shapes.
  const columnFragments: Readonly<Record<string, string>> = {
    project: V67_PROJECT_COLUMNS_DDL,
    project_lead: V67_PROJECT_LEAD_COLUMNS_DDL,
    approval: V67_APPROVAL_COLUMNS_DDL,
    machine: V67_MACHINE_COLUMNS_DDL,
    push: V67_PUSH_COLUMNS_DDL,
  };
  using freshV67 = new DatabaseSync(':memory:');
  for (const obj of masterObjects(v66Only)) {
    const sql = obj.type === 'table' && Object.hasOwn(columnFragments, obj.name)
      ? spliceColumnFragment(obj.sql, columnFragments[obj.name]!)
      : obj.sql;
    freshV67.exec(`${sql};`);
  }
  freshV67.exec(V67_TABLES_AND_INDEXES_DDL);
  assert.deepEqual(tableNames(freshV67), actualTables);
  for (const table of actualTables) {
    assert.deepEqual(tableColumns(freshV67, table), tableColumns(db, table), `column mismatch on ${table}`);
    assert.deepEqual(indexDescriptors(freshV67, table), indexDescriptors(db, table), `index mismatch on ${table}`);
  }

  assertIntegrityAndForeignKeys(db);
});

test('accepted_event enforces (recipient_key, seq) and dedup_key uniqueness while allowing multiple NULL dedup_key rows', () => {
  using fixture = createV67StoreFixture({ now: AT });
  const { db } = fixture;

  // Multiple rows with dedup_key = NULL coexist.
  insertAcceptedEvent(db, { id: 'ev-1', recipient_key: 'project:p1', seq: 1, dedup_key: null });
  insertAcceptedEvent(db, { id: 'ev-2', recipient_key: 'project:p1', seq: 2, dedup_key: null });

  // Same seq on a different recipient succeeds.
  insertAcceptedEvent(db, { id: 'ev-3', recipient_key: 'project:p2', seq: 1, dedup_key: null });

  // Duplicate (recipient_key, seq) fails.
  assert.throws(() => {
    insertAcceptedEvent(db, { id: 'ev-dup-seq', recipient_key: 'project:p1', seq: 1, dedup_key: null });
  }, /UNIQUE constraint failed/);

  // Non-NULL dedup_key is unique across the table.
  const dedupKey = JSON.stringify(['project:p1', 'wecom:bot', 'ext-42']);
  insertAcceptedEvent(db, { id: 'ev-4', recipient_key: 'project:p1', seq: 3, external_id: 'ext-42', dedup_key: dedupKey });
  assert.throws(() => {
    insertAcceptedEvent(db, { id: 'ev-dup-dedup', recipient_key: 'project:p2', seq: 2, external_id: 'ext-42', dedup_key: dedupKey });
  }, /UNIQUE constraint failed/);

  // Required NOT NULL columns reject NULL.
  for (const field of ['recipient_key', 'seq', 'thread_key', 'kind', 'origin', 'root_id', 'source_binding', 'payload_hash', 'pause_epoch', 'constraints_json', 'created_at']) {
    assert.throws(() => {
      insertAcceptedEvent(db, { id: `ev-null-${field}`, seq: 100, [field]: null });
    }, /NOT NULL constraint failed/, `expected ${field} to reject NULL`);
  }

  // PauseEpochToken JSON string from execution-policy.ts round-trips verbatim alongside integer epochs.
  const hierarchy: AgentHierarchy = {
    'project:p1': { parentAgentId: null, pausedAt: null, pauseEpoch: 2, grants: [] },
  };
  const token = pauseEpochToken('project:p1', hierarchy, { paused: false, pauseEpoch: 1 });
  insertAcceptedEvent(db, { id: 'ev-token', recipient_key: 'project:p1', seq: 4, pause_epoch: token });
  const stored = db.prepare('SELECT pause_epoch FROM accepted_event WHERE id = ?').get('ev-token') as { pause_epoch: string };
  assert.equal(stored.pause_epoch, token);

  assertIntegrityAndForeignKeys(db);
});

test('breaker_scope, consolidation_cursor, consolidation_attempt, and notification_batch enforce primary keys and NOT NULL', () => {
  using fixture = createV67StoreFixture({ now: AT });
  const { db } = fixture;

  // breaker_scope
  const scopeKey = breakerScopeKey({ agentId: 'project:p1', origin: 'external', budgetKey: 'default' });
  const record: BreakerScopeRecord = {
    scopeKey,
    agentId: 'project:p1',
    origin: 'external',
    budgetKey: 'default',
    state: 'closed',
    generation: 0,
    failures: [],
    rootAcceptances: {},
    scopeAcceptances: [],
    openUntilAt: null,
    openStep: 0,
    openReason: null,
    probeLeaseId: null,
    probeStartedAt: null,
    interruptEmittedGeneration: 0,
    updatedAt: AT,
  };
  db.prepare('INSERT INTO breaker_scope (scope_key, record_json) VALUES (?, ?)').run(scopeKey, JSON.stringify(record));
  assert.throws(() => {
    db.prepare('INSERT INTO breaker_scope (scope_key, record_json) VALUES (?, ?)').run(scopeKey, '{}');
  }, /UNIQUE constraint failed/);
  assert.throws(() => {
    db.prepare('INSERT INTO breaker_scope (scope_key, record_json) VALUES (?, ?)').run('other', null);
  }, /NOT NULL constraint failed/);

  // consolidation_cursor
  db.prepare('INSERT INTO consolidation_cursor (agent_key, vault_id, cursor) VALUES (?, ?, ?)').run('project:p1', 'v1', 'c1');
  db.prepare('INSERT INTO consolidation_cursor (agent_key, vault_id, cursor) VALUES (?, ?, ?)').run('project:p1', 'v2', 'c1');
  assert.throws(() => {
    db.prepare('INSERT INTO consolidation_cursor (agent_key, vault_id, cursor) VALUES (?, ?, ?)').run('project:p1', 'v1', 'c2');
  }, /UNIQUE constraint failed/);

  // consolidation_attempt
  const kind = CANDIDATE_KINDS[0];
  const status = SUBMISSION_STATUSES[0];
  const digest = 'b'.repeat(64);
  db.prepare('INSERT INTO consolidation_attempt (vault_id, digest, target_path, kind, status, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('v1', digest, 'projects/p1/note.md', kind, status, AT);
  db.prepare('INSERT INTO consolidation_attempt (vault_id, digest, target_path, kind, status, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('v2', digest, 'projects/p1/note.md', kind, status, AT);
  assert.throws(() => {
    db.prepare('INSERT INTO consolidation_attempt (vault_id, digest, target_path, kind, status, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('v1', digest, 'projects/p1/note.md', kind, status, LATER);
  }, /UNIQUE constraint failed/);

  // notification_batch
  db.prepare('INSERT INTO notification_batch (batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json) VALUES (?, ?, ?, ?, ?, ?)')
    .run('batch-1', 'owner', AT, AT, DIGEST_BATCH_STATUSES[0], '["n1","n2"]');
  assert.throws(() => {
    db.prepare('INSERT INTO notification_batch (batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run('batch-1', 'owner', AT, AT, DIGEST_BATCH_STATUSES[1], '[]');
  }, /UNIQUE constraint failed/);
  assert.throws(() => {
    db.prepare('INSERT INTO notification_batch (batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run('batch-2', 'owner', AT, AT, DIGEST_BATCH_STATUSES[0], null);
  }, /NOT NULL constraint failed/);

  assertIntegrityAndForeignKeys(db);
});

test('push partial unique index enforces single unsuppressed breaker_opened interrupt per (breaker_scope, breaker_epoch)', () => {
  // Sanity-check alignment with `service/notification-routing.ts` closed vocabularies.
  assert.ok(INTERRUPT_EVENT_TYPES.includes('breaker_opened'));
  assert.ok(NOTIFICATION_TIERS.includes('interrupt'));
  assert.ok(NOTIFICATION_TIERS.includes('digest'));
  assert.ok(OUTBOX_NOTIFICATION_STATUSES.includes('pending'));
  assert.ok(OUTBOX_NOTIFICATION_STATUSES.includes('delivered'));
  assert.ok(OUTBOX_NOTIFICATION_STATUSES.includes('suppressed'));

  using fixture = createV67StoreFixture({ now: AT });
  const { db } = fixture;

  // Legacy rows (route_status IS NULL) never collide.
  insertPushRow(db, { id: 'leg-1', key: 'k-leg-1', route_status: null });
  insertPushRow(db, { id: 'leg-2', key: 'k-leg-2', route_status: null });

  // Quiet-hours downgraded digest-tier breaker_opened rows do not consume the interrupt slot.
  insertPushRow(db, {
    id: 'dig-1', key: 'k-dig-1', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'digest', route_status: 'pending',
    breaker_scope: 'scope-a', breaker_epoch: 1,
  });
  insertPushRow(db, {
    id: 'dig-2', key: 'k-dig-2', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'digest', route_status: 'pending',
    breaker_scope: 'scope-a', breaker_epoch: 1,
  });

  // First unsuppressed interrupt for (scope-a, 1) succeeds.
  insertPushRow(db, {
    id: 'int-1', key: 'k-int-1', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'interrupt', route_status: 'pending',
    breaker_scope: 'scope-a', breaker_epoch: 1, first_notification_id: null,
  });

  // Second unsuppressed interrupt for (scope-a, 1) is rejected while pending.
  assert.throws(() => {
    insertPushRow(db, {
      id: 'int-dup-1', key: 'k-int-dup-1', recipient_key: 'owner',
      event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'interrupt', route_status: 'pending',
      breaker_scope: 'scope-a', breaker_epoch: 1,
    });
  }, /UNIQUE constraint failed/);

  // Still rejected after the first interrupt transitions to delivered.
  db.prepare("UPDATE push SET route_status = 'delivered' WHERE id = 'int-1'").run();
  assert.throws(() => {
    insertPushRow(db, {
      id: 'int-dup-2', key: 'k-int-dup-2', recipient_key: 'owner',
      event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'interrupt', route_status: 'pending',
      breaker_scope: 'scope-a', breaker_epoch: 1,
    });
  }, /UNIQUE constraint failed/);
  assert.throws(() => {
    insertPushRow(db, {
      id: 'int-dup-3', key: 'k-int-dup-3', recipient_key: 'owner',
      event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'interrupt', route_status: 'delivered',
      breaker_scope: 'scope-a', breaker_epoch: 1,
    });
  }, /UNIQUE constraint failed/);

  // Multiple suppressed observations for the same (scope-a, 1) are allowed.
  insertPushRow(db, {
    id: 'sup-1', key: 'k-sup-1', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'interrupt', route_status: 'suppressed',
    breaker_scope: 'scope-a', breaker_epoch: 1, first_notification_id: 'int-1',
  });
  insertPushRow(db, {
    id: 'sup-2', key: 'k-sup-2', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-a|1', delivery_tier: 'interrupt', route_status: 'suppressed',
    breaker_scope: 'scope-a', breaker_epoch: 1, first_notification_id: 'int-1',
  });

  // Distinct epoch or distinct scope succeeds.
  insertPushRow(db, {
    id: 'int-epoch-2', key: 'k-int-epoch-2', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-a|2', delivery_tier: 'interrupt', route_status: 'pending',
    breaker_scope: 'scope-a', breaker_epoch: 2,
  });
  insertPushRow(db, {
    id: 'int-scope-b', key: 'k-int-scope-b', recipient_key: 'owner',
    event_type: 'breaker_opened', event_key: 'scope-b|1', delivery_tier: 'interrupt', route_status: 'pending',
    breaker_scope: 'scope-b', breaker_epoch: 1,
  });

  // Non-breaker interrupts do not collide.
  insertPushRow(db, {
    id: 'other-1', key: 'k-other-1', recipient_key: 'owner',
    event_type: 'blocking_decision', delivery_tier: 'interrupt', route_status: 'pending',
    breaker_scope: 'scope-a', breaker_epoch: 1,
  });
  insertPushRow(db, {
    id: 'other-2', key: 'k-other-2', recipient_key: 'owner',
    event_type: 'blocking_decision', delivery_tier: 'interrupt', route_status: 'pending',
    breaker_scope: 'scope-a', breaker_epoch: 1,
  });

  // Existing `push.key` UNIQUE constraint remains enforced.
  assert.throws(() => {
    insertPushRow(db, { id: 'dup-key', key: 'k-int-1' });
  }, /UNIQUE constraint failed/);

  assertIntegrityAndForeignKeys(db);
});

test('applyV67Migration closes only open task-unbound deliver_project_message approvals with exact approval.close audit and zero outbound rows', () => {
  const PRIOR_DECIDED = '2026-12-01T00:00:00.000Z';
  using fixture = createV67StoreFixture({
    now: AT,
    seedV66: (db) => {
      db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p1', AT, 'Project 1');
      db.prepare('INSERT INTO task (id, created_at, project_id, title, goal, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('t1', AT, 'p1', 'Task 1', 'Goal', 'waiting_person', 'owner');

      const insertApproval = db.prepare(
        'INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, decided_at, answers_json, action_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      // Should be closed (inserted out of id order to assert deterministic audit order).
      insertApproval.run('ap-match-b', AT, null, 'p1', '[]', 'open', null, null, '{"kind":"deliver_project_message","target":"p2"}');
      insertApproval.run('ap-match-a', AT, null, null, '[]', 'open', null, null, '{"kind":"deliver_project_message"}');
      // Must be preserved untouched.
      insertApproval.run('ap-answered', AT, null, 'p1', '[]', 'answered', PRIOR_DECIDED, '{"ok":true}', '{"kind":"deliver_project_message"}');
      insertApproval.run('ap-closed', AT, null, 'p1', '[]', 'closed', PRIOR_DECIDED, null, '{"kind":"deliver_project_message"}');
      insertApproval.run('ap-task-bound', AT, 't1', 'p1', '[]', 'open', null, null, '{"kind":"deliver_project_message"}');
      insertApproval.run('ap-other-kind', AT, null, 'p1', '[]', 'open', null, null, '{"kind":"something_else"}');
      insertApproval.run('ap-invalid-json', AT, null, 'p1', '[]', 'open', null, null, '{not json');
      insertApproval.run('ap-array-json', AT, null, 'p1', '[]', 'open', null, null, '["deliver_project_message"]');
      insertApproval.run('ap-numeric-kind', AT, null, 'p1', '[]', 'open', null, null, '{"kind":123}');
      insertApproval.run('ap-null-action', AT, null, 'p1', '[]', 'open', null, null, null);
    },
  });
  const { db, migration } = fixture;

  assert.deepEqual(migration.closedApprovals, [
    { id: 'ap-match-a', project_id: null },
    { id: 'ap-match-b', project_id: 'p1' },
  ]);

  const states = new Map(
    (db.prepare('SELECT id, state, decided_at, answers_json, action_json FROM approval').all() as {
      id: string;
      state: string;
      decided_at: string | null;
      answers_json: string | null;
      action_json: string | null;
    }[]).map((row) => [row.id, row]),
  );

  assert.equal(states.get('ap-match-a')?.state, 'closed');
  assert.equal(states.get('ap-match-a')?.decided_at, AT);
  assert.equal(states.get('ap-match-b')?.state, 'closed');
  assert.equal(states.get('ap-match-b')?.decided_at, AT);
  assert.equal(states.get('ap-match-b')?.action_json, '{"kind":"deliver_project_message","target":"p2"}');

  assert.equal(states.get('ap-answered')?.state, 'answered');
  assert.equal(states.get('ap-answered')?.decided_at, PRIOR_DECIDED);
  assert.equal(states.get('ap-answered')?.answers_json, '{"ok":true}');
  assert.equal(states.get('ap-closed')?.state, 'closed');
  assert.equal(states.get('ap-closed')?.decided_at, PRIOR_DECIDED);
  for (const id of ['ap-task-bound', 'ap-other-kind', 'ap-invalid-json', 'ap-array-json', 'ap-numeric-kind', 'ap-null-action']) {
    assert.equal(states.get(id)?.state, 'open', `${id} must stay open`);
    assert.equal(states.get(id)?.decided_at, null, `${id} decided_at must stay NULL`);
  }

  // Exact `change` audit rows matching `service/ledger.ts:9971-9975`.
  const changes = db.prepare(
    'SELECT id, created_at, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id FROM change ORDER BY seq',
  ).all() as Record<string, unknown>[];
  assert.equal(changes.length, 2);
  for (const row of changes) {
    assert.equal(typeof row.id, 'string');
    assert.equal((row.id as string).length, 26);
    assert.equal(row.created_at, AT);
    assert.equal(row.at, AT);
    assert.equal(row.actor, 'service');
    assert.equal(row.message_id, null);
    assert.equal(row.task_id, null);
    assert.equal(row.run_id, null);
    assert.equal(row.action, 'approval.close');
    assert.equal(row.tool_call_id, null);
  }
  assert.equal(changes[0]!.detail_json, JSON.stringify({ approval_id: 'ap-match-a', project_id: null, reason: 'retired_project_message' }));
  assert.equal(changes[1]!.detail_json, JSON.stringify({ approval_id: 'ap-match-b', project_id: 'p1', reason: 'retired_project_message' }));

  // Zero outbound deliveries.
  assert.equal((db.prepare('SELECT count(*) AS n FROM outbox').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT count(*) AS n FROM push').get() as { n: number }).n, 0);

  // Calling the helper again finds nothing and adds zero audit rows.
  assert.deepEqual(closeRetiredProjectMessageApprovals(db, LATER), []);
  assert.equal((db.prepare('SELECT count(*) AS n FROM change').get() as { n: number }).n, 2);

  assertIntegrityAndForeignKeys(db);
});

test('applyV67Migration rolls back DDL, approval closures, audit rows, and schema_version on mid-transaction failure', () => {
  // Case A: failure raised inside applyV67Migration's own transaction right before version bump.
  using dbA = new DatabaseSync(':memory:');
  dbA.exec('PRAGMA foreign_keys = ON');
  dbA.exec(readSchemaV66Sql());
  dbA.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p1', AT, 'Project 1');
  dbA.prepare("INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json) VALUES ('ap-1', ?, NULL, 'p1', '[]', 'open', '{\"kind\":\"deliver_project_message\"}')").run(AT);
  dbA.exec(`CREATE TRIGGER fail_v67_bump BEFORE UPDATE ON setting
    WHEN NEW.key = 'schema_version' AND NEW.value_json = '67'
    BEGIN
      SELECT RAISE(ABORT, 'injected mid-migration failure');
    END;`);

  assert.throws(() => applyV67Migration(dbA, AT), /injected mid-migration failure/);
  assert.equal(dbA.isTransaction, false);
  assert.equal((dbA.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string }).value_json, '66');
  assert.equal(tableColumns(dbA, 'project').some((c) => c.name === 'pause_epoch'), false);
  assert.equal(tableColumns(dbA, 'push').some((c) => c.name === 'route_status'), false);
  for (const name of V67_NEW_TABLES) {
    assert.equal(tableNames(dbA).includes(name), false, `${name} must be rolled back`);
  }
  assert.equal((dbA.prepare("SELECT state FROM approval WHERE id = 'ap-1'").get() as { state: string }).state, 'open');
  assert.equal((dbA.prepare('SELECT count(*) AS n FROM change').get() as { n: number }).n, 0);

  // Once the fault clears, retrying succeeds cleanly.
  dbA.exec('DROP TRIGGER fail_v67_bump;');
  const retry = applyV67Migration(dbA, AT);
  assert.equal(retry.applied, true);
  assert.deepEqual(retry.closedApprovals, [{ id: 'ap-1', project_id: 'p1' }]);
  assert.equal((dbA.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string }).value_json, '67');
  assertIntegrityAndForeignKeys(dbA);

  // Case B: failure in caller's outer transaction rolls back the entire joined migration.
  using dbB = new DatabaseSync(':memory:');
  dbB.exec('PRAGMA foreign_keys = ON');
  dbB.exec(readSchemaV66Sql());
  dbB.prepare("INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json) VALUES ('ap-2', ?, NULL, NULL, '[]', 'open', '{\"kind\":\"deliver_project_message\"}')").run(AT);

  dbB.exec('BEGIN IMMEDIATE');
  const res = applyV67Migration(dbB, AT);
  assert.equal(res.applied, true);
  assert.equal(dbB.isTransaction, true);
  dbB.exec('ROLLBACK');

  assert.equal((dbB.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string }).value_json, '66');
  assert.equal(tableColumns(dbB, 'approval').some((c) => c.name === 'answer_revision'), false);
  assert.equal(tableNames(dbB).includes('accepted_event'), false);
  assert.equal((dbB.prepare("SELECT state FROM approval WHERE id = 'ap-2'").get() as { state: string }).state, 'open');
  assert.equal((dbB.prepare('SELECT count(*) AS n FROM change').get() as { n: number }).n, 0);
  assertIntegrityAndForeignKeys(dbB);
});

test('applyV67Migration is an idempotent no-op on v67 and refuses wrong versions, missing metadata, or invalid instants', () => {
  using fixture = createV67StoreFixture({ now: AT });
  const { db } = fixture;

  // Insert an open matching row AFTER v67 upgrade: a repeat call must be a strict no-op (writes nothing).
  db.prepare("INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json) VALUES ('ap-post', ?, NULL, NULL, '[]', 'open', '{\"kind\":\"deliver_project_message\"}')").run(AT);
  const second = applyV67Migration(db, LATER);
  assert.deepEqual(second, { applied: false, fromVersion: 67, toVersion: 67, closedApprovals: [] });
  assert.equal((db.prepare("SELECT state FROM approval WHERE id = 'ap-post'").get() as { state: string }).state, 'open');
  assert.equal((db.prepare('SELECT count(*) AS n FROM change').get() as { n: number }).n, 0);

  // Older (65), future (68), non-numeric, and missing schema_version are all refused without mutation.
  for (const badVersion of ['65', '68', '"66"', 'bad', null]) {
    using badDb = new DatabaseSync(':memory:');
    badDb.exec(readSchemaV66Sql());
    if (badVersion === null) {
      badDb.exec("DELETE FROM setting WHERE key = 'schema_version'");
    } else {
      badDb.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(badVersion);
    }
    assert.throws(() => applyV67Migration(badDb, AT), /v66 → v67/);
    assert.equal(tableNames(badDb).includes('accepted_event'), false);
    assert.equal(tableColumns(badDb, 'project').some((c) => c.name === 'pause_epoch'), false);
  }

  // Empty database with no setting table is refused.
  using emptyDb = new DatabaseSync(':memory:');
  assert.throws(() => applyV67Migration(emptyDb, AT), /schema_version/);

  // Invalid timestamp is refused before mutating a v66 ledger.
  using tsDb = new DatabaseSync(':memory:');
  tsDb.exec(readSchemaV66Sql());
  assert.throws(() => applyV67Migration(tsDb, 'not-a-timestamp'), /无效的迁移时间戳/);
  assert.equal((tsDb.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string }).value_json, '66');
  assert.equal(tableNames(tsDb).includes('accepted_event'), false);
});
