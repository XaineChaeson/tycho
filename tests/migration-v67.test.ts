// v66 → v67 physical migration, startup-sweep retirement, Wiki CLI v67/v68+ compatibility,
// live upgraded Db store integration, and project-home handoff boundary tests (Wave 2E-4).
//
// Failures guarded by this suite:
//   - a real v66 ledger upgraded via `Db` diverging from a fresh v67 `Db` in tables, columns,
//     indexes, triggers, `setting.schema_version = 67`, `PRAGMA user_version = 0`, `integrity_check`,
//     or `foreign_key_check`, or failing to keep `ledger.before-v67.db`;
//   - `package.json` `tycho.ledger` drifting from `SCHEMA_VERSION`, `run` gaining physical columns
//     after `snapshot_json`, `task.skills_json` / `run.role_id` / `run.role_name` being dropped,
//     or forbidden `execution_mode` / `episode` schema objects appearing;
//   - a mid-migration crash before commit leaving partial v67 DDL or closed approvals, or a
//     read-only open upgrading a v66 ledger;
//   - v66 data (skills, narrow run metadata, legacy `push(route_status IS NULL)`, `project_ask`
//     history, answered/task-bound/unknown approvals) mutating across upgrade, or retired open
//     `deliver_project_message` cards firing outbound rows or being re-scanned on subsequent v67
//     restarts after the startup sweep is removed;
//   - any of the three Wave 2E SQLite stores (`ledger-policy-store`, `ledger-notification-store`,
//     `ledger-consolidation-store`) failing to operate or roll back atomically on a real upgraded
//     `Db` instance;
//   - `tycho wiki migrate-v66` failing to recognize/converge a v67 ledger or silently accepting an
//     unknown future v68+ ledger;
//   - project handoff (`service/project-home-transfer.ts`) or `service/project-home-guard.ts`
//     silently dropping v67 project rows, hitting FK/UNIQUE errors on target, leaking host-local
//     tables (`machine.external_isolation_trust_json`, `consolidation_*`, `notification_batch`),
//     failing to block active v67 state, or allowing writes to a frozen project's v67 tables.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { runCli } from '../cli/main.ts';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { openLedger, type Ledger } from '../service/ledger.ts';
import {
  V67_NEW_TABLES,
  V67_SCHEMA_VERSION,
} from '../service/migrate-v67.ts';
import {
  formatV66MigrationReport,
  planV66Migration,
  runV66Migration,
  type V66MigrationReport,
} from '../service/migrate-v66.ts';
import {
  breakerScopeKey,
  pauseEpochToken,
  type AgentHierarchy,
} from '../service/execution-policy.ts';
import {
  createLedgerBreakerStore,
  createLedgerCircuitBreaker,
  createLedgerEventStore,
} from '../service/ledger-policy-store.ts';
import { createLedgerNotificationStore } from '../service/ledger-notification-store.ts';
import { createOutboxRouter } from '../service/notification-routing.ts';
import {
  createLedgerConsolidationSourceReader,
  createLedgerConsolidationStore,
} from '../service/ledger-consolidation-store.ts';
import { consolidationOperationKey } from '../service/consolidation.ts';
import { createProjectHome } from '../service/project-home.ts';
import {
  exportProjectHandoff,
  freezeProjectHandoff,
  importProjectHandoff,
  stageProjectHandoff,
} from '../service/project-home-transfer.ts';
import { readSchemaV66Sql } from './v67-store-fixture.ts';
import { stage as cliStage } from './cli-helpers.ts';
import { USER } from './helpers.ts';

const AT = '2026-12-07T10:00:00.000Z';
const LATER = '2026-12-07T11:00:00.000Z';
const AT_MS = Date.parse(AT);
const GIT_AUTHOR = ['-c', 'user.name=Tycho Test', '-c', 'user.email=test@tycho.local'];

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

function tableNames(conn: DatabaseSync): string[] {
  return (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
}

function tableColumns(conn: DatabaseSync, table: string): ColumnInfo[] {
  return (conn.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all() as unknown as ColumnInfo[])
    .map((row) => ({
      name: row.name,
      type: row.type,
      notnull: row.notnull,
      dflt_value: row.dflt_value,
      pk: row.pk,
    }));
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function indexDescriptors(conn: DatabaseSync, table: string): { unique: number; partial: number; columns: string[]; sql: string | null }[] {
  const list = conn.prepare(`SELECT name, "unique", partial FROM pragma_index_list('${table}')`).all() as {
    name: string;
    unique: number;
    partial: number;
  }[];
  return list
    .map((entry) => {
      const cols = (conn.prepare(`SELECT name FROM pragma_index_info('${entry.name}') ORDER BY seqno`).all() as { name: string | null }[])
        .map((c) => c.name ?? '');
      const row = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(entry.name) as { sql: string | null } | undefined;
      return {
        unique: entry.unique,
        partial: entry.partial,
        columns: cols,
        sql: row?.sql ? normalizeSql(row.sql) : null,
      };
    })
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function triggers(conn: DatabaseSync): { name: string; tbl_name: string; sql: string }[] {
  return (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as {
    name: string;
    tbl_name: string;
    sql: string;
  }[]).map((row) => ({
    name: row.name,
    tbl_name: row.tbl_name,
    sql: normalizeSql(row.sql),
  }));
}

function assertIntegrityAndForeignKeys(conn: DatabaseSync): void {
  const integrity = conn.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  assert.deepEqual(integrity.map((row) => row.integrity_check), ['ok']);
  const fk = conn.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fk, []);
}

function makeV66File(t: TestContext, seed?: (conn: DatabaseSync) => void): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v67-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec('PRAGMA foreign_keys = ON');
    conn.exec(readSchemaV66Sql());
    seed?.(conn);
  } finally {
    conn.close();
  }
  return { dir, path };
}

function ledgerBytes(path: string): string {
  const hash = createHash('sha256');
  for (const suffix of ['', '-wal', '-shm'] as const) {
    if (existsSync(path + suffix)) hash.update(suffix).update(readFileSync(path + suffix));
  }
  return hash.digest('hex');
}

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...GIT_AUTHOR, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

test('real v66 fixture upgraded through Db is isomorphic to a fresh latest Db, preserves pre-upgrade copy, and rolls back cleanly on crash', (t) => {
  assert.ok(SCHEMA_VERSION >= 68);
  assert.equal(V67_SCHEMA_VERSION, 67);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    tycho: { ledger: number; basis: string };
  };
  assert.equal(pkg.tycho.ledger, SCHEMA_VERSION);
  assert.ok(pkg.tycho.basis.includes(`${SCHEMA_VERSION - 1} → ${SCHEMA_VERSION}`));

  const { dir, path: v66Path } = makeV66File(t, (conn) => {
    conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('01J00000000000000000000001', AT, 'Crash Check');
    conn.prepare(
      `INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json)
       VALUES ('ap-crash', ?, NULL, '01J00000000000000000000001', '[]', 'open', '{"kind":"deliver_project_message"}')`,
    ).run(AT);
  });

  // Read-only open refuses v66 without touching it.
  const beforeBytes = ledgerBytes(v66Path);
  assert.throws(() => new Db(v66Path, true), new RegExp(`比程序的 ${SCHEMA_VERSION} 旧`));
  assert.equal(ledgerBytes(v66Path), beforeBytes);
  assert.equal(existsSync(join(dir, 'ledger.before-v67.db')), false);

  // Crash right before commit of step 66 rolls back DDL, approval closure, and schema_version.
  class Crash extends Error {}
  assert.throws(
    () => new Db(v66Path, false, {
      beforeMigrationCommit(from) {
        if (from === 66) throw new Crash('injected crash before v67 commit');
      },
    }, { log: () => {} }),
    Crash,
  );
  assert.equal(verifySnapshot(v66Path).get('schema_version'), '66');
  assert.equal(existsSync(join(dir, 'ledger.before-v67.db')), true);
  assert.equal(verifySnapshot(join(dir, 'ledger.before-v67.db')).get('schema_version'), '66');
  {
    using afterCrash = new DatabaseSync(v66Path, { readOnly: true });
    assert.equal(tableNames(afterCrash).includes('accepted_event'), false);
    assert.equal((afterCrash.prepare("SELECT state FROM approval WHERE id = 'ap-crash'").get() as { state: string }).state, 'open');
    assert.equal((afterCrash.prepare('SELECT count(*) AS n FROM change').get() as { n: number }).n, 0);
  }

  // Subsequent open completes 66 → 67 → 68 cleanly.
  const upgraded = new Db(v66Path, false, {}, { log: () => {} });
  upgraded.close();
  assert.equal(verifySnapshot(v66Path).get('schema_version'), String(SCHEMA_VERSION));

  // Fresh latest database built from SCHEMA.
  const freshPath = join(dir, 'fresh-latest.db');
  const fresh = new Db(freshPath, false, {}, { log: () => {} });
  fresh.close();
  assert.equal(verifySnapshot(freshPath).get('schema_version'), String(SCHEMA_VERSION));

  // Full schema isomorphism across tables, columns, indexes, triggers, and PRAGMAs.
  using upConn = new DatabaseSync(v66Path, { readOnly: true });
  using frConn = new DatabaseSync(freshPath, { readOnly: true });

  assert.equal((upConn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assert.equal((frConn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assertIntegrityAndForeignKeys(upConn);
  assertIntegrityAndForeignKeys(frConn);

  const upTables = tableNames(upConn);
  const frTables = tableNames(frConn);
  assert.deepEqual(upTables, frTables);
  for (const name of V67_NEW_TABLES) assert.ok(upTables.includes(name), `missing ${name}`);
  for (const kept of ['project', 'project_lead', 'task', 'run']) assert.ok(upTables.includes(kept), `missing ${kept}`);
  for (const forbidden of ['episode', 'episode_fts', 'agent', 'thread', 'thread_session']) {
    assert.equal(upTables.includes(forbidden), false, `must not create ${forbidden}`);
  }

  for (const table of frTables) {
    const upCols = tableColumns(upConn, table);
    const frCols = tableColumns(frConn, table);
    assert.deepEqual(upCols, frCols, `column shape mismatch on ${table}`);
    assert.equal(upCols.some((c) => c.name === 'execution_mode'), false, `execution_mode forbidden on ${table}`);
    assert.deepEqual(indexDescriptors(upConn, table), indexDescriptors(frConn, table), `index mismatch on ${table}`);
  }
  assert.deepEqual(triggers(upConn), triggers(frConn));

  // Physical layout invariants on `run` and `task`.
  const runCols = tableColumns(upConn, 'run');
  assert.equal(runCols.at(-1)?.name, 'snapshot_json');
  assert.ok(runCols.findIndex((c) => c.name === 'role_id') < runCols.length - 1);
  assert.ok(runCols.findIndex((c) => c.name === 'role_name') < runCols.length - 1);
  assert.ok(tableColumns(upConn, 'task').some((c) => c.name === 'skills_json'));
});

test('v66 existing data survives verbatim; retired deliver_project_message cards close once in migration with zero outbound rows and no startup rescan', (t) => {
  const P1 = '01J00000000000000000000011';
  const P2 = '01J00000000000000000000012';
  const PRIOR_DECIDED = '2026-12-01T00:00:00.000Z';
  const { path: ledgerPath } = makeV66File(t, (conn) => {
    conn.prepare('INSERT INTO project (id, created_at, name, paused_at, login_mode) VALUES (?, ?, ?, ?, ?)').run(P1, AT, 'Alpha', AT, 'all');
    conn.prepare('INSERT INTO project (id, created_at, name, login_mode) VALUES (?, ?, ?, ?)').run(P2, AT, 'Beta', 'all');
    conn.prepare(
      `INSERT INTO project_lead (id, created_at, updated_at, project_id, name, last_active_at)
       VALUES ('lead-1', ?, ?, ?, 'kernel', ?)`,
    ).run(AT, AT, P1, AT);
    conn.prepare(
      `INSERT INTO task (id, created_at, project_id, lead_id, title, goal, state, created_by, skills_json)
       VALUES ('task-1', ?, ?, 'lead-1', 'Keep Skills', 'Goal', 'done', 'owner', '["skill-alpha","skill-beta"]')`,
    ).run(AT, P1);
    conn.prepare(
      `INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, role_id, role_name, tier, executor, snapshot_json)
       VALUES ('run-1', ?, 'task-1', 1, 'host-a', 'ended', 'm-1', 'implement', '工程交付', 'standard', 'codex', '{"brief":"verbatim-v66"}')`,
    ).run(AT);
    conn.prepare(
      `INSERT INTO machine (id, uid, created_at, updated_at, host, node_id)
       VALUES ('mac-1', 'uid-mac-1', ?, ?, 'host-a', 'node-a')`,
    ).run(AT, AT);
    // Legacy push row (no v67 routing columns yet).
    conn.prepare(
      `INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state)
       VALUES ('push-v66', ?, 'legacy-push-key', 'result', 'done', ?, '{"summary":"legacy"}', 'sent')`,
    ).run(AT, P1);
    // Historical project_ask playback messages & legacy setting.
    conn.prepare(
      `INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, at, project_id)
       VALUES ('msg-ask', ?, 'project_ask', 'ask-1', 'in', ?, '旧问询历史正文', 'processed', ?, ?)`,
    ).run(AT, P2, AT, P1);
    conn.prepare(
      `INSERT INTO setting (id, created_at, key, value_json)
       VALUES ('set-ask', ?, 'project_ask_policy', '{"enabled":false}')`,
    ).run(AT);

    const insApproval = conn.prepare(
      `INSERT INTO approval (id, created_at, task_id, project_id, title, questions_json, state, decided_at, answers_json, action_json)
       VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
    );
    insApproval.run('ap-retire-1', AT, null, P1, '旧跨项目待确认 1', 'open', null, null, '{"kind":"deliver_project_message","to":"beta"}');
    insApproval.run('ap-retire-2', AT, null, null, '旧跨项目待确认 2', 'open', null, null, '{"kind":"deliver_project_message"}');
    insApproval.run('ap-answered', AT, null, P1, '已答跨项目卡', 'answered', PRIOR_DECIDED, '["拒绝"]', '{"kind":"deliver_project_message"}');
    insApproval.run('ap-task-bound', AT, 'task-1', P1, '绑定任务卡', 'open', null, null, '{"kind":"deliver_project_message"}');
    insApproval.run('ap-unknown-action', AT, null, P1, '未知动作卡', 'open', null, null, '{"kind":"future_action"}');
    insApproval.run('ap-bad-json', AT, null, P1, '坏 JSON 卡', 'open', null, null, '{broken');
    insApproval.run('ap-normal', AT, null, P1, '普通决策卡', 'open', null, null, null);
  });

  const opened: Ledger[] = [];
  t.after(() => {
    for (const item of opened) item.close();
  });

  const ledger = openLedger(ledgerPath, { log: () => {} });
  opened.push(ledger);
  assert.equal(ledger.getTask('task-1').skills_json, '["skill-alpha","skill-beta"]');
  assert.equal(ledger.getMessage('msg-ask').channel, 'project_ask');
  assert.equal(ledger.getMessage('msg-ask').text, '旧问询历史正文');
  assert.equal(ledger.getApprovalCard('ap-retire-1')?.state, 'closed');
  assert.equal(ledger.getApprovalCard('ap-retire-2')?.state, 'closed');
  assert.equal(ledger.getApprovalCard('ap-answered')?.state, 'answered');
  assert.equal(ledger.getApprovalCard('ap-answered')?.answers_json, '["拒绝"]');
  assert.equal(ledger.getApprovalCard('ap-task-bound')?.state, 'open');
  assert.equal(ledger.getApprovalCard('ap-unknown-action')?.state, 'open');
  assert.equal(ledger.getApprovalCard('ap-bad-json')?.state, 'open');
  assert.equal(ledger.getApprovalCard('ap-normal')?.state, 'open');
  ledger.close();
  opened.pop();

  {
    using inspect = new DatabaseSync(ledgerPath, { readOnly: true });
    const run = inspect.prepare('SELECT role_id, role_name, tier, executor, snapshot_json FROM run WHERE id = ?').get('run-1') as Record<string, unknown>;
    assert.deepEqual({ ...run }, { role_id: 'implement', role_name: '工程交付', tier: 'standard', executor: 'codex', snapshot_json: '{"brief":"verbatim-v66"}' });
    const push = inspect.prepare('SELECT id, state, route_status, recipient_key, breaker_scope FROM push WHERE id = ?').get('push-v66') as Record<string, unknown>;
    assert.deepEqual({ ...push }, { id: 'push-v66', state: 'sent', route_status: null, recipient_key: null, breaker_scope: null });
    const proj = inspect.prepare('SELECT paused_at, pause_epoch FROM project WHERE id = ?').get(P1) as Record<string, unknown>;
    assert.deepEqual({ ...proj }, { paused_at: AT, pause_epoch: 0 });
    const lead = inspect.prepare('SELECT paused_at, pause_epoch FROM project_lead WHERE id = ?').get('lead-1') as Record<string, unknown>;
    assert.deepEqual({ ...lead }, { paused_at: null, pause_epoch: 0 });
    const mac = inspect.prepare('SELECT external_isolation_trust_json FROM machine WHERE id = ?').get('mac-1') as { external_isolation_trust_json: string | null };
    assert.equal(mac.external_isolation_trust_json, null);

    // Exactly two approval.close rows from the migration transaction, zero outbound side effects.
    const closes = inspect.prepare("SELECT actor, detail_json FROM change WHERE action = 'approval.close' ORDER BY seq").all() as { actor: string; detail_json: string }[];
    assert.deepEqual(
      closes.map((row) => ({ actor: row.actor, detail: JSON.parse(row.detail_json) })),
      [
        { actor: 'service', detail: { approval_id: 'ap-retire-1', project_id: P1, reason: 'retired_project_message' } },
        { actor: 'service', detail: { approval_id: 'ap-retire-2', project_id: null, reason: 'retired_project_message' } },
      ],
    );
    assert.equal((inspect.prepare('SELECT count(*) AS n FROM outbox').get() as { n: number }).n, 0);
    assert.equal((inspect.prepare('SELECT count(*) AS n FROM push').get() as { n: number }).n, 1);
    assert.equal((inspect.prepare('SELECT count(*) AS n FROM message').get() as { n: number }).n, 1);
  }

  // Startup sweep is retired: inserting an open matching row AFTER v67 upgrade must NOT be scanned or closed on reopen.
  {
    using writer = new DatabaseSync(ledgerPath);
    writer.prepare(
      `INSERT INTO approval (id, created_at, task_id, project_id, title, questions_json, state, action_json)
       VALUES ('ap-post-v67', ?, NULL, ?, 'post-upgrade', '[]', 'open', '{"kind":"deliver_project_message"}')`,
    ).run(LATER, P1);
  }
  const reopened = openLedger(ledgerPath, { log: () => {} });
  opened.push(reopened);
  assert.equal(reopened.getApprovalCard('ap-post-v67')?.state, 'open', 'v67 重启不再执行旧确认卡启动扫描');
  reopened.close();
  opened.pop();

  using verify = new DatabaseSync(ledgerPath, { readOnly: true });
  assert.equal((verify.prepare("SELECT count(*) AS n FROM change WHERE action = 'approval.close'").get() as { n: number }).n, 2);
  assertIntegrityAndForeignKeys(verify);
});

test('all three Wave 2E SQLite stores operate end-to-end and roll back atomically on a real upgraded Db instance', async (t) => {
  const P1 = '01J00000000000000000000021';
  const T1 = '01J00000000000000000000022';
  const R1 = '01J00000000000000000000023';
  const M1 = '01J00000000000000000000024';
  const AP1 = '01J00000000000000000000025';
  const V1 = '01J00000000000000000000026';

  const { path: ledgerPath } = makeV66File(t, (conn) => {
    conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run(P1, AT, 'Store Integration');
    conn.prepare(
      `INSERT INTO task (id, created_at, project_id, title, goal, state, created_by)
       VALUES (?, ?, ?, 'End-to-End Task', 'Verify stores', 'done', 'owner')`,
    ).run(T1, AT, P1);
    conn.prepare(
      `INSERT INTO run (id, created_at, task_id, task_revision, host, state, exit_kind, ended_at, marker, role_id, role_name, tier, executor, receipt_json, snapshot_json)
       VALUES (?, ?, ?, 1, 'host-1', 'ended', 'completed', ?, 'm-1', 'implement', '实现', 'standard', 'codex', ?, '{}')`,
    ).run(R1, AT, T1, AT, JSON.stringify({ status: 'done', summary: '完成', artifacts: [{ kind: 'report', ref: '最后一条消息' }] }));
    conn.prepare(
      `INSERT INTO change (id, created_at, at, actor, task_id, run_id, action, detail_json)
       VALUES ('01J00000000000000000000027', ?, ?, 'runner', ?, ?, 'run.report', ?)`,
    ).run(AT, AT, T1, R1, JSON.stringify({
      text: '正式交付报告正文', complete: true, source: 'settlement', bytes: 24, original_bytes: 24,
      sha256: createHash('sha256').update('正式交付报告正文').digest('hex'),
    }));
    conn.prepare(
      `INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, at, project_id)
       VALUES (?, ?, 'console', 'ext-m1', 'in', 'owner', '以后部署都走标准流程', 'processed', ?, ?)`,
    ).run(M1, AT, AT, P1);
    conn.prepare(
      `INSERT INTO approval (id, created_at, task_id, project_id, title, task_revision, questions_json, state)
       VALUES (?, ?, ?, ?, '确认部署策略', 1, '[{"question":"确认吗？"}]', 'open')`,
    ).run(AP1, AT, T1, P1);
    conn.prepare(
      `INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state)
       VALUES ('push-legacy-v66', ?, 'legacy-v66-key', 'result', 'done', ?, '{"legacy":true}', 'sent')`,
    ).run(AT, P1);
    conn.prepare(
      `INSERT INTO wiki_vault (id, created_at, updated_at, name, repo_path)
       VALUES (?, ?, ?, 'Main Wiki', '/tmp/wiki')`,
    ).run(V1, AT, AT);
  });

  const db = new Db(ledgerPath, false, {}, { log: () => {} });
  t.after(() => db.close());

  const clock = () => AT_MS;
  const eventStore = createLedgerEventStore(db.sqlite, { clock });
  const breakerStore = createLedgerBreakerStore(db.sqlite);
  const notificationStore = createLedgerNotificationStore(db.sqlite);
  const consolidationStore = createLedgerConsolidationStore(db);
  const sourceReader = createLedgerConsolidationSourceReader(db);

  // 1. EventStore + BreakerStore directly on upgraded Db.
  const hierarchy: AgentHierarchy = {
    [`project:${P1}`]: { parentAgentId: null, pausedAt: null, pauseEpoch: 1, grants: [] },
  };
  const epochToken = pauseEpochToken(`project:${P1}`, hierarchy, { paused: false, pauseEpoch: 0 });
  const accepted = eventStore.acceptEvent({
    eventId: 'ev-store-1',
    recipientAgentId: `project:${P1}`,
    threadId: `task:${T1}`,
    kind: 'owner_message',
    origin: 'owner',
    sourceBinding: 'console:direct',
    externalId: 'ext-m1',
    payload: { text: '以后部署都走标准流程' },
    pauseEpochSnapshot: epochToken,
  }, clock, { messageId: M1 });
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.event.acceptedSeq, 1);

  const dup = eventStore.acceptEvent({
    eventId: 'ev-store-1-replay',
    recipientAgentId: `project:${P1}`,
    threadId: `task:${T1}`,
    kind: 'owner_message',
    origin: 'owner',
    sourceBinding: 'console:direct',
    externalId: 'ext-m1',
    payload: { text: '以后部署都走标准流程' },
    pauseEpochSnapshot: epochToken,
  }, clock, { messageId: M1 });
  assert.equal(dup.status, 'duplicate');
  assert.equal(dup.event.eventId, accepted.event.eventId);

  eventStore.registerQuestion({ questionId: AP1, revision: 1, threadOrigin: 'owner' }, { originEventId: accepted.event.eventId });
  const consumed1 = eventStore.consumeQuestionAnswer(
    { questionId: AP1, expectedRevision: 1, answerOrigin: 'owner' },
    clock,
    { answers: ['确认'], answeredBy: 'owner', answeredVia: 'console' },
  );
  assert.equal(consumed1.revision, 1);
  eventStore.registerQuestion({ questionId: AP1, revision: 2, threadOrigin: 'owner' });
  const consumed2 = eventStore.consumeQuestionAnswer(
    { questionId: AP1, expectedRevision: 2, answerOrigin: 'owner' },
    clock,
    { answers: ['改为灰度发布'], answeredBy: 'owner', answeredVia: 'console' },
  );
  assert.equal(consumed2.revision, 2);
  const proj = eventStore.readQuestionProjection(AP1)!;
  assert.equal(proj.answerRevision, 2);
  assert.equal(proj.originEventId, accepted.event.eventId);
  assert.equal(proj.priorAnswersJson, '["确认"]');

  let now = AT_MS;
  const breaker = createLedgerCircuitBreaker(db.sqlite, { failureLimit: 2 }, () => now);
  const scope = { agentId: `project:${P1}`, origin: 'external' as const, budgetKey: 'default' };
  breaker.settleEffect({ ...scope, runId: 'run-fail-1', end: { kind: 'technical_failure', reason: 'transport_error' } });
  const openedRes = breaker.settleEffect({ ...scope, runId: 'run-fail-2', end: { kind: 'technical_failure', reason: 'transport_error' } });
  assert.equal(openedRes.state, 'open');
  assert.equal(openedRes.generation, 1);
  assert.equal(breakerStore.read(breakerScopeKey(scope))?.generation, 1);

  // 2. NotificationStore + OutboxRouter directly on upgraded Db.
  const router = createOutboxRouter(notificationStore, () => now);
  // Legacy v66 push is invisible to routed queries.
  assert.equal(notificationStore.getNotification('push-legacy-v66'), null);
  assert.deepEqual(notificationStore.listNotifications(), []);

  const firstBreakerNotif = router.enqueueNotification({
    recipientKey: 'owner',
    event: { type: 'breaker_opened', scopeKey: breakerScopeKey(scope), breakerEpoch: 1 },
    payload: { project_id: P1, reason: 'timeout-2' },
    dedupeKey: `breaker:${P1}:1:first`,
  });
  assert.equal(firstBreakerNotif.status, 'queued');
  assert.equal(firstBreakerNotif.record?.status, 'pending');
  const secondBreakerNotif = router.enqueueNotification({
    recipientKey: 'owner',
    event: { type: 'breaker_opened', scopeKey: breakerScopeKey(scope), breakerEpoch: 1 },
    payload: { project_id: P1, reason: 'timeout-2' },
    dedupeKey: `breaker:${P1}:1:second`,
  });
  assert.equal(secondBreakerNotif.status, 'suppressed_duplicate_epoch');
  assert.equal(secondBreakerNotif.record?.status, 'suppressed');
  assert.equal(secondBreakerNotif.suppression?.firstNotificationId, firstBreakerNotif.record!.id);

  router.enqueueNotification({
    recipientKey: 'owner',
    event: { type: 'task_completed' },
    payload: { project_id: P1, task_id: T1 },
    dedupeKey: `done:${T1}`,
  });
  const committedBatch = router.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: `digest:${P1}:1`,
    windowEndAt: now + 60_000,
  });
  assert.equal(committedBatch.status, 'committed');
  assert.ok(committedBatch.batch !== null);
  router.markBatchDelivered(committedBatch.batch.batchKey);
  assert.equal(notificationStore.listBatches({ recipientKey: 'owner', status: 'delivered' }).length, 1);

  // 3. ConsolidationStore & ConsolidationSourceReader directly on upgraded Db wrapper.
  const page = sourceReader.readSourcePage({
    agentId: `project:${P1}`,
    vaultId: V1,
    mode: 'nightly',
    threadId: null,
    cursor: null,
    limit: 20,
    at: AT_MS,
  });
  assert.equal(page.scope?.projectId, P1);
  assert.ok(page.items.some((item) => item.sourceKind === 'run' && item.sourceRef.sourceId === R1));
  assert.ok(page.items.some((item) => item.sourceKind === 'approval' && item.sourceRef.sourceId === AP1 && item.answerRevision === 2));
  assert.ok(page.items.some((item) => item.sourceKind === 'message' && item.sourceRef.sourceId === M1));
  assert.ok(page.nextCursor !== null);
  consolidationStore.setCursor(`project:${P1}`, V1, page.nextCursor!);
  assert.equal(consolidationStore.getCursor(`project:${P1}`, V1), page.nextCursor);

  const digest = 'a'.repeat(64);
  const opKey = consolidationOperationKey(V1, digest);
  db.run(
    `INSERT INTO wiki_commit (vault_id, commit_sha, parent_sha, at, actor_ref, origin, operation_key, reverts_sha, summary, paths_json)
     VALUES (?, ?, NULL, ?, 'service', 'consolidation', ?, NULL, 'consolidate', '["projects/p/rule.md"]')`,
    V1, '1'.repeat(40), AT, opKey,
  );
  consolidationStore.putSubmission({
    vaultId: V1,
    digest,
    operationKey: opKey,
    targetPath: `projects/${P1}/rule.md`,
    kind: 'owner_decision',
    status: 'committed',
    commitSha: '1'.repeat(40),
    at: AT_MS,
  });
  assert.equal(consolidationStore.findSubmission(V1, digest)?.commitSha, '1'.repeat(40));

  // Revert in wiki_commit is projected by findRevertedDigest.
  db.run(
    `INSERT INTO wiki_commit (vault_id, commit_sha, parent_sha, at, actor_ref, origin, operation_key, reverts_sha, summary, paths_json)
     VALUES (?, ?, ?, ?, 'owner', 'console', NULL, ?, 'revert', '["projects/p/rule.md"]')`,
    V1, '2'.repeat(40), '1'.repeat(40), LATER, '1'.repeat(40),
  );
  assert.equal(consolidationStore.findRevertedDigest(digest)?.revertCommitSha, '2'.repeat(40));

  // 4. Outer Db.transaction rollback atomically reverts nested writes across ALL THREE stores.
  assert.throws(() => {
    db.transaction(() => {
      eventStore.acceptEvent({
        eventId: 'ev-rolled-back',
        recipientAgentId: `project:${P1}`,
        threadId: `task:${T1}`,
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console:direct',
        externalId: 'rolled-back-ext',
        payload: { text: 'must rollback' },
        pauseEpochSnapshot: epochToken,
      }, clock);
      breakerStore.write({
        ...breakerStore.read(breakerScopeKey(scope))!,
        generation: 99,
      });
      notificationStore.putNotification({
        id: 'ntf-rolled-back',
        dedupeKey: 'rolled-back-key',
        recipientKey: 'owner',
        eventType: 'task_completed',
        eventKey: 'rolled-back',
        tier: 'digest',
        status: 'pending',
        payloadHash: 'f'.repeat(64),
        payload: JSON.stringify({ project_id: P1 }),
        createdAt: AT_MS,
        batchKey: null,
        suppressedReason: null,
      });
      consolidationStore.setCursor(`project:${P1}`, V1, 'rolled-back-cursor');
      throw new Error('abort outer transaction');
    });
  }, /abort outer transaction/);

  assert.equal(eventStore.listAccepted(`project:${P1}`).length, 1);
  assert.equal(breakerStore.read(breakerScopeKey(scope))?.generation, 1);
  assert.equal(notificationStore.getNotification('ntf-rolled-back'), null);
  assert.equal(consolidationStore.getCursor(`project:${P1}`, V1), page.nextCursor);

  // Close & reopen confirms persistence & integrity.
  db.close();
  const reopened = new Db(ledgerPath, false, {}, { log: () => {} });
  try {
    assertIntegrityAndForeignKeys(reopened.sqlite);
    assert.equal(createLedgerEventStore(reopened.sqlite).readAcceptedEvent(accepted.event.eventId)?.acceptedSeq, 1);
    assert.equal(createLedgerBreakerStore(reopened.sqlite).read(breakerScopeKey(scope))?.generation, 1);
    assert.equal(createLedgerNotificationStore(reopened.sqlite).listBatches({ recipientKey: 'owner' }).length, 1);
    assert.equal(createLedgerConsolidationStore(reopened).getCursor(`project:${P1}`, V1), page.nextCursor);
  } finally {
    reopened.close();
  }
});

test('migrate-v66 CLI and API verify/converge v67 and v68 ledgers faithfully and explicitly refuse v69+', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v67-wiki-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Build a real Git repo for a latest ledger with a historical migrate-v66 commit.
  const repo = join(dir, 'wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  mkdirSync(dirname(join(repo, 'env/a.md')), { recursive: true });
  writeFileSync(join(repo, 'env/a.md'), '# A\n\n初始正文\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const initSha = git(repo, ['rev-parse', 'HEAD']);

  writeFileSync(join(repo, 'env/a.md'), '# A\n\nv66 迁移提交的正文\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'migrate v66']);
  const migratedSha = git(repo, ['rev-parse', 'HEAD']);

  const s = cliStage(t);
  mkdirSync(s.dataDir, { recursive: true });
  const ledgerPath = join(s.dataDir, 'ledger.db');
  const db = new Db(ledgerPath, false, {}, { log: () => {} });
  db.run(
    `INSERT INTO wiki_vault (id, created_at, updated_at, name, repo_path, branch, published_commit, remote_url, last_pushed_commit, is_default)
     VALUES ('v1', ?, ?, '手册', ?, 'main', ?, NULL, NULL, 1)`,
    AT, AT, repo, initSha,
  );
  db.run(
    `INSERT INTO wiki_commit (vault_id, commit_sha, parent_sha, at, actor_ref, origin, operation_key, reverts_sha, summary, paths_json)
     VALUES ('v1', ?, ?, ?, 'migration', 'migrate-v66', 'v65-proposal:test', NULL, '迁移提交', '["env/a.md"]')`,
    migratedSha, initSha, AT,
  );
  db.close();

  const runWikiCli = async (...argv: string[]): Promise<{ code: number; out: string; err: string }> => {
    const outStart = s.out.length;
    const errStart = s.err.length;
    const code = await runCli(['wiki', ...argv], s.cli);
    return { code, out: s.out.slice(outStart).join('\n'), err: s.err.slice(errStart).join('\n') };
  };

  const currentVer = String(SCHEMA_VERSION);
  const futureVer = String(SCHEMA_VERSION + 1);

  // Case 1: v68 ledger with missing repo while behind -> needs_convergence (exit 1) reporting actual version.
  const away = repo + '.away';
  renameSync(repo, away);
  try {
    const missing = await runWikiCli('migrate-v66', '--json');
    assert.equal(missing.code, 1, missing.out);
    const report = JSON.parse(missing.out) as V66MigrationReport;
    assert.equal(report.status, 'needs_convergence');
    assert.equal(report.schema_version, currentVer);
    assert.equal(report.from_schema_version, currentVer);
    assert.deepEqual(report.convergence.map((c) => c.action), ['unavailable']);
  } finally {
    renameSync(away, repo);
  }

  // Case 2: v68 ledger with repo back -> converges page index & published_commit to migratedSha (exit 0).
  const converged = await runWikiCli('migrate-v66', '--json');
  assert.equal(converged.code, 0, converged.err);
  const convReport = JSON.parse(converged.out) as V66MigrationReport;
  assert.equal(convReport.status, 'done');
  assert.equal(convReport.schema_version, currentVer);
  assert.equal(convReport.from_schema_version, currentVer);
  assert.deepEqual(convReport.convergence.map((c) => c.action), ['converged']);
  assert.match(formatV66MigrationReport(convReport).join('\n'), new RegExp(`v${currentVer}`));
  {
    using read = new DatabaseSync(ledgerPath, { readOnly: true });
    const vault = read.prepare("SELECT published_commit FROM wiki_vault WHERE id = 'v1'").get() as { published_commit: string };
    assert.equal(vault.published_commit, migratedSha);
    const page = read.prepare("SELECT body, commit_sha FROM wiki_page WHERE vault_id = 'v1' AND path = 'env/a.md'").get() as { body: string; commit_sha: string };
    assert.match(page.body, /v66 迁移提交的正文/);
    assert.equal(page.commit_sha, migratedSha);
  }

  // Case 3: Settled v68 ledger -> already_migrated (exit 0), zero bytes written.
  const settledHash = ledgerBytes(ledgerPath);
  const settled = await runWikiCli('migrate-v66', '--json');
  assert.equal(settled.code, 0, settled.err);
  const settledReport = JSON.parse(settled.out) as V66MigrationReport;
  assert.equal(settledReport.status, 'already_migrated');
  assert.equal(settledReport.schema_version, currentVer);
  assert.equal(ledgerBytes(ledgerPath), settledHash);

  // Case 4: Unknown future v69 ledger -> explicitly refused by plan, run, and CLI (exit 1, zero writes).
  {
    using bump = new DatabaseSync(ledgerPath);
    bump.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(futureVer);
  }
  const futureHash = ledgerBytes(ledgerPath);
  const planFuture = await planV66Migration({ dbPath: ledgerPath, log: () => {} });
  assert.equal(planFuture.status, 'unsupported');
  assert.equal(planFuture.schema_version, futureVer);
  assert.match(planFuture.warnings.join('\n'), new RegExp(`v${futureVer}.*高于.*v${currentVer}`));

  const runFuture = await runV66Migration({ dbPath: ledgerPath, log: () => {} });
  assert.equal(runFuture.status, 'unsupported');
  assert.equal(runFuture.schema_version, futureVer);

  const cliFuture = await runWikiCli('migrate-v66', '--json');
  assert.equal(cliFuture.code, 1);
  assert.equal((JSON.parse(cliFuture.out) as V66MigrationReport).status, 'unsupported');
  assert.equal(ledgerBytes(ledgerPath), futureHash, '拒绝未来版本时账本一字节不改');
});

test('project handoff and project-home guard handle all v67 tables and columns without silent loss, FK errors, or host leakage', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-v67-handoff-'));
  const opened: { close(): void }[] = [];
  t.after(() => {
    for (const item of opened.reverse()) item.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const srcDir = join(root, 'source');
  const dstDir = join(root, 'target');
  const srcHome = createProjectHome(srcDir);
  const dstHome = createProjectHome(dstDir);
  opened.push(srcHome, dstHome);

  const srcLedger = openLedger(join(srcDir, 'ledger.db'), { projectHome: srcHome });
  const dstLedger = openLedger(join(dstDir, 'ledger.db'), { projectHome: dstHome });
  opened.push(srcLedger, dstLedger);

  srcLedger.setWhitelist({ console: ['owner'] }, USER);
  dstLedger.setWhitelist({ console: ['owner'] }, USER);
  const P = srcLedger.createProject({ name: 'Wave 2E-4 Handoff', loginMode: 'all' }, USER);
  const Q = srcLedger.createProject({ name: 'Staying Sibling', loginMode: 'all' }, USER);
  const ensured = srcLedger.ensureLead(P, { name: 'kernel', charter: '内核治理', ownerExplicit: true }, USER);
  assert.equal(ensured.outcome, 'created');
  const lead = ensured.lead;
  const msg = srcLedger.receiveMessage({ channel: 'console', externalId: 'v67-handoff-msg', actor: 'owner', text: '移交核对', projectId: P, leadId: lead.id });
  assert.ok(srcLedger.takeNextTurn(P, undefined, lead.id));
  srcLedger.finishMessage(msg.id, 'processed');
  const task = srcLedger.createTask({ projectId: P, leadId: lead.id, title: '移交任务', goal: '核对 v67 列', acceptance: '全部保真' }, USER);
  const decision = srcLedger.openProjectDecision(P, { title: '发布审批', mode: 'blocking', questions: [{ question: '批准吗？' }] }, USER);
  srcLedger.pushTick(new Date('2099-01-01'));
  for (const row of srcLedger.outbox.takeDue(new Date('2099-01-01'))) srcLedger.outbox.markSent(row.id);
  const scopeKeyP = breakerScopeKey({ agentId: `project:${P}`, origin: 'external', budgetKey: 'default' });
  const scopeKeyQ = breakerScopeKey({ agentId: `project:${Q}`, origin: 'external', budgetKey: 'default' });
  const hierarchy: AgentHierarchy = {
    [`project:${P}`]: { parentAgentId: null, pausedAt: AT, pauseEpoch: 4, grants: [] },
  };
  const pauseToken = pauseEpochToken(`project:${P}`, hierarchy, { paused: false, pauseEpoch: 0 });
  srcLedger.setProjectPaused(P, true, USER);
  srcLedger.close();
  dstLedger.close();
  opened.splice(opened.indexOf(srcLedger), 2);

  // Seed v67 columns & tables on source and target directly under projectHome authority.
  const srcTrust = JSON.stringify({ mechanism: 'bwrap', verified_at: AT, host: 'src-host' });
  const dstTrust = JSON.stringify({ mechanism: 'sandbox-exec', verified_at: AT, host: 'dst-host' });
  let ev1Id = '';
  let ev2Id = '';
  {
    const srcDb = new Db(join(srcDir, 'ledger.db'), false, {}, { projectHome: srcHome });
    try {
      srcDb.transaction(() => {
        // Project & lead pause epochs.
        srcDb.run('UPDATE project SET pause_epoch = 4 WHERE id = ?', P);
        srcDb.run('UPDATE project_lead SET pause_epoch = 2, paused_at = ? WHERE id = ?', AT, lead.id);
        // Host-local machine isolation trust.
        srcDb.run(
          `INSERT INTO machine (id, uid, created_at, updated_at, host, node_id, external_isolation_trust_json)
           VALUES ('src-mac', 'uid-src-mac', ?, ?, 'src-host', 'node-src', ?)`,
          AT, AT, srcTrust,
        );
        // Accepted events (integer epoch + JSON PauseEpochToken) and approval provenance + revision.
        const evStore = createLedgerEventStore(srcDb.sqlite, { clock: () => AT_MS });
        const e1 = evStore.acceptEvent({
          eventId: 'handoff-ev-id-1',
          recipientAgentId: `project:${P}`,
          threadId: `task:${task.id}`,
          kind: 'owner_message',
          origin: 'owner',
          sourceBinding: 'console:direct',
          externalId: 'handoff-ev-1',
          payload: { ok: 1 },
          pauseEpochSnapshot: '4',
        }, () => AT_MS, { messageId: msg.id });
        const e2 = evStore.acceptEvent({
          eventId: 'handoff-ev-id-2',
          recipientAgentId: `project:${P}:lead:${lead.id}`,
          threadId: `task:${task.id}`,
          kind: 'owner_message',
          origin: 'owner',
          sourceBinding: 'console:direct',
          externalId: 'handoff-ev-2',
          payload: { ok: 2 },
          pauseEpochSnapshot: pauseToken,
        }, () => AT_MS);
        ev1Id = e1.event.eventId;
        ev2Id = e2.event.eventId;
        // Also an event on sibling Q (must NOT travel).
        evStore.acceptEvent({
          eventId: 'sibling-ev-id',
          recipientAgentId: `project:${Q}`,
          threadId: 'thread:q',
          kind: 'owner_message',
          origin: 'owner',
          sourceBinding: 'console:direct',
          externalId: 'sibling-ev',
          payload: { sibling: true },
          pauseEpochSnapshot: '0',
        }, () => AT_MS);

        evStore.registerQuestion({ questionId: decision.id, revision: 1, threadOrigin: 'owner' }, { originEventId: ev1Id });
        evStore.consumeQuestionAnswer({ questionId: decision.id, expectedRevision: 1, answerOrigin: 'owner' }, () => AT_MS, { answers: ['是'], answeredBy: 'owner', answeredVia: 'console' });
        evStore.registerQuestion({ questionId: decision.id, revision: 2, threadOrigin: 'owner' });
        evStore.consumeQuestionAnswer({ questionId: decision.id, expectedRevision: 2, answerOrigin: 'owner' }, () => AT_MS, { answers: ['是，附条件'], answeredBy: 'owner', answeredVia: 'console' });
        // Mark the legacy reminder push created by openProjectDecision as closed now that the decision is answered.
        srcDb.run("UPDATE push SET state = 'closed' WHERE project_id = ? AND route_status IS NULL", P);

        // Breaker scope for P (closed at generation 3) and sibling Q (must NOT travel).
        const brStore = createLedgerBreakerStore(srcDb.sqlite);
        brStore.write({
          scopeKey: scopeKeyP, agentId: `project:${P}`, origin: 'external', budgetKey: 'default',
          state: 'closed', generation: 3, failures: [], rootAcceptances: {}, scopeAcceptances: [],
          openUntilAt: null, openStep: 0, openReason: null, probeLeaseId: null, probeStartedAt: null,
          interruptEmittedGeneration: 3, updatedAt: AT,
        });
        brStore.write({
          scopeKey: scopeKeyQ, agentId: `project:${Q}`, origin: 'external', budgetKey: 'default',
          state: 'closed', generation: 1, failures: [], rootAcceptances: {}, scopeAcceptances: [],
          openUntilAt: null, openStep: 0, openReason: null, probeLeaseId: null, probeStartedAt: null,
          interruptEmittedGeneration: 1, updatedAt: AT,
        });

        // Routed push rows: one project_id = P delivered + suppressed citing it, and one project_id = NULL scoped via breaker_scope.
        const ntfStore = createLedgerNotificationStore(srcDb.sqlite);
        ntfStore.putNotification({
          id: 'ntf-p-int-3', dedupeKey: 'k-p-int-3', recipientKey: 'owner',
          eventType: 'breaker_opened', eventKey: `${scopeKeyP}|3`, tier: 'interrupt', status: 'delivered',
          payloadHash: 'a'.repeat(64), payload: JSON.stringify({ project_id: P }), createdAt: AT_MS, batchKey: null, suppressedReason: null,
        });
        ntfStore.putNotification({
          id: 'ntf-p-sup-3', dedupeKey: 'k-p-sup-3', recipientKey: 'owner',
          eventType: 'breaker_opened', eventKey: `${scopeKeyP}|3`, tier: 'interrupt', status: 'suppressed',
          payloadHash: 'b'.repeat(64), payload: JSON.stringify({ project_id: P }), createdAt: AT_MS + 1000, batchKey: null, suppressedReason: 'duplicate_breaker_epoch',
        });
        ntfStore.putNotification({
          id: 'ntf-p-nullproj-2', dedupeKey: 'k-p-nullproj-2', recipientKey: 'owner',
          eventType: 'breaker_opened', eventKey: `${scopeKeyP}|2`, tier: 'interrupt', status: 'delivered',
          payloadHash: 'c'.repeat(64), payload: JSON.stringify({ note: 'no-project-id-in-payload' }), createdAt: AT_MS - 1000, batchKey: null, suppressedReason: null,
        });
        // Settled digest batch & consolidation host-local rows (must stay on source, not block export).
        ntfStore.putNotification({
          id: 'ntf-p-dig-1', dedupeKey: 'k-p-dig-1', recipientKey: 'owner',
          eventType: 'task_completed', eventKey: `task:${task.id}`, tier: 'digest', status: 'delivered',
          payloadHash: 'd'.repeat(64), payload: JSON.stringify({ project_id: P }), createdAt: AT_MS, batchKey: 'batch-done-1', suppressedReason: null,
        });
        srcDb.run(
          `INSERT INTO notification_batch (batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json)
           VALUES ('batch-done-1', 'owner', ?, ?, 'delivered', '["ntf-p-dig-1"]')`,
          AT, AT,
        );
        srcDb.run(
          `INSERT INTO consolidation_cursor (agent_key, vault_id, cursor) VALUES (?, 'src-vault', 'cur-1')`,
          `project:${P}`,
        );
        srcDb.run(
          `INSERT INTO consolidation_attempt (vault_id, digest, target_path, kind, status, at)
           VALUES ('src-vault', ?, ?, 'owner_decision', 'committed', ?)`,
          'e'.repeat(64), `projects/${P}/note.md`, AT,
        );
      });
    } finally {
      srcDb.close();
    }
    const dstDb = new Db(join(dstDir, 'ledger.db'), false, {}, { projectHome: dstHome });
    try {
      dstDb.transaction(() => {
        dstDb.run(
          `INSERT INTO machine (id, uid, created_at, updated_at, host, node_id, external_isolation_trust_json)
           VALUES ('dst-mac', 'uid-dst-mac', ?, ?, 'dst-host', 'node-dst', ?)`,
          AT, AT, dstTrust,
        );
      });
    } finally {
      dstDb.close();
    }
  }

  // Verify active/non-portable v67 states block export cleanly without freezing source.
  const assertBlockedWhile = (mutate: (db: Db) => void, undo: (db: Db) => void, pattern: RegExp, label: string): void => {
    const db = new Db(join(srcDir, 'ledger.db'), false, {}, { projectHome: srcHome });
    try { db.transaction(() => mutate(db)); } finally { db.close(); }
    assert.throws(() => exportProjectHandoff(srcDir, P), pattern, label);
    const revert = new Db(join(srcDir, 'ledger.db'), false, {}, { projectHome: srcHome });
    try { revert.transaction(() => undo(revert)); } finally { revert.close(); }
  };

  assertBlockedWhile(
    (db) => db.run("UPDATE push SET route_status = 'pending' WHERE id = 'ntf-p-nullproj-2'"),
    (db) => db.run("UPDATE push SET route_status = 'delivered' WHERE id = 'ntf-p-nullproj-2'"),
    /等待发送/,
    'pending routed push with project_id=NULL must block export',
  );
  assertBlockedWhile(
    (db) => db.run("UPDATE notification_batch SET status = 'indeterminate' WHERE batch_key = 'batch-done-1'"),
    (db) => db.run("UPDATE notification_batch SET status = 'delivered' WHERE batch_key = 'batch-done-1'"),
    /汇总通知批次/,
    'unsettled notification_batch referencing project push must block export',
  );
  assertBlockedWhile(
    (db) => db.run("UPDATE breaker_scope SET record_json = json_set(record_json, '$.state', 'half_open', '$.probeLeaseId', 'lease-1') WHERE scope_key = ?", scopeKeyP),
    (db) => db.run("UPDATE breaker_scope SET record_json = json_set(record_json, '$.state', 'closed', '$.probeLeaseId', json('null')) WHERE scope_key = ?", scopeKeyP),
    /熔断探针/,
    'half_open breaker probe must block export',
  );
  assertBlockedWhile(
    (db) => db.run("UPDATE consolidation_attempt SET status = 'indeterminate' WHERE vault_id = 'src-vault'"),
    (db) => db.run("UPDATE consolidation_attempt SET status = 'committed' WHERE vault_id = 'src-vault'"),
    /知识整理提交/,
    'unresolved consolidation_attempt in project room must block export',
  );
  assertBlockedWhile(
    (db) => db.run("UPDATE project_lead SET router_account = 'src-acct' WHERE id = ?", lead.id),
    (db) => db.run('UPDATE project_lead SET router_account = NULL WHERE id = ?', lead.id),
    /领域分管/,
    'host-bound project_lead must block export',
  );

  // Full export -> stage -> freeze -> import.
  const bundleBytes = exportProjectHandoff(srcDir, P);
  const wire = JSON.parse(bundleBytes.toString('utf8')) as {
    schema: number;
    rows: Record<string, Record<string, unknown>[]>;
  };
  assert.equal(wire.schema, SCHEMA_VERSION);
  for (const excluded of ['machine', 'consolidation_cursor', 'consolidation_attempt', 'notification_batch']) {
    assert.equal(Object.hasOwn(wire.rows, excluded), false, `${excluded} must stay host-local`);
  }
  assert.equal(bundleBytes.toString('utf8').includes('src-host'), false, 'machine isolation trust must not leak');
  assert.equal(wire.rows.project_lead!.length, 1);
  // 1 runtime `accepted_event` created by `receiveMessage` + 2 manually seeded events for P (sibling Q excluded).
  assert.equal(wire.rows.accepted_event!.length, 3);
  assert.equal(wire.rows.accepted_event!.some((row) => row.id === 'sibling-ev-id'), false);
  assert.equal(wire.rows.breaker_scope!.length, 1);
  // 1 legacy closed approval reminder push + 4 v67 routed pushes (including project_id=NULL breaker row).
  assert.equal(wire.rows.push!.length, 5);

  // Wire-boundary tampering checks before staging.
  const tamperedPause = structuredClone(wire);
  tamperedPause.rows.project![0]!.pause_epoch = -1;
  assert.throws(() => stageProjectHandoff(dstDir, Buffer.from(JSON.stringify(tamperedPause)), srcHome.identity), /暂停代次/);

  const tamperedEvent = structuredClone(wire);
  tamperedEvent.rows.accepted_event![0]!.recipient_key = `project:${Q}`;
  assert.throws(() => stageProjectHandoff(dstDir, Buffer.from(JSON.stringify(tamperedEvent)), srcHome.identity), /归属/);

  const stagedTarget = stageProjectHandoff(dstDir, bundleBytes, srcHome.identity);
  const receipt = freezeProjectHandoff(srcDir, bundleBytes, stagedTarget.id);
  const adopted = importProjectHandoff(dstDir, bundleBytes, receipt);
  assert.equal(adopted.generation, 2);

  // Verify target DB fidelity across all v67 tables & columns.
  {
    const targetDb = new Db(join(dstDir, 'ledger.db'), false, {}, { projectHome: dstHome });
    try {
      assertIntegrityAndForeignKeys(targetDb.sqlite);
      assert.equal((targetDb.get<{ pause_epoch: number }>('SELECT pause_epoch FROM project WHERE id = ?', P))?.pause_epoch, 4);
      const importedLead = targetDb.get<{ pause_epoch: number; paused_at: string | null }>('SELECT pause_epoch, paused_at FROM project_lead WHERE id = ?', lead.id);
      assert.deepEqual({ ...importedLead }, { pause_epoch: 2, paused_at: AT });

      const targetEventStore = createLedgerEventStore(targetDb.sqlite, { clock: () => AT_MS });
      assert.equal(targetEventStore.readAcceptedRecord(ev1Id)?.pauseEpoch, 4);
      assert.equal(targetEventStore.readAcceptedRecord(ev2Id)?.pauseEpoch, pauseToken);
      const projection = targetEventStore.readQuestionProjection(decision.id)!;
      assert.equal(projection.originEventId, ev1Id);
      assert.equal(projection.answerRevision, 2);
      assert.equal(projection.answersJson, '["是，附条件"]');
      assert.equal(projection.priorAnswersJson, '["是"]');

      const targetBreakerStore = createLedgerBreakerStore(targetDb.sqlite);
      assert.equal(targetBreakerStore.read(scopeKeyP)?.generation, 3);
      assert.equal(targetBreakerStore.read(scopeKeyQ), null);

      const targetNtfStore = createLedgerNotificationStore(targetDb.sqlite);
      assert.equal(targetNtfStore.getNotification('ntf-p-int-3')?.status, 'delivered');
      assert.equal(targetNtfStore.getNotification('ntf-p-sup-3')?.status, 'suppressed');
      assert.equal(targetNtfStore.getNotification('ntf-p-nullproj-2')?.status, 'delivered');
      assert.equal(targetNtfStore.listBatches().length, 0, 'host-local notification_batch stays on source');

      // Target machine's own external_isolation_trust_json is preserved untouched.
      assert.equal(
        targetDb.get<{ external_isolation_trust_json: string }>('SELECT external_isolation_trust_json FROM machine WHERE id = ?', 'dst-mac')?.external_isolation_trust_json,
        dstTrust,
      );
      assert.equal(targetDb.get('SELECT 1 FROM machine WHERE id = ?', 'src-mac'), undefined);
    } finally {
      targetDb.close();
    }
  }

  // Verify frozen source refuses writes to P's v67 tables via project-home-guard while allowing sibling Q.
  {
    const frozenDb = new Db(join(srcDir, 'ledger.db'), false, {}, { projectHome: srcHome });
    try {
      assert.throws(() => frozenDb.transaction(() => {
        frozenDb.run(
          `INSERT INTO accepted_event (id, recipient_key, seq, thread_key, kind, origin, root_id, source_binding, payload_hash, pause_epoch, constraints_json, created_at)
           VALUES ('ev-frozen', ?, 99, 't', 'owner_message', 'owner', 'ev-frozen', 'console', 'h', 0, '[]', ?)`,
          `project:${P}`, AT,
        );
      }), /冻结/);
      assert.throws(() => frozenDb.transaction(() => {
        frozenDb.run('UPDATE breaker_scope SET record_json = record_json WHERE scope_key = ?', scopeKeyP);
      }), /冻结/);
      assert.throws(() => frozenDb.transaction(() => {
        frozenDb.run('UPDATE consolidation_cursor SET cursor = ? WHERE agent_key = ?', 'cur-2', `project:${P}`);
      }), /冻结/);
      assert.throws(() => frozenDb.transaction(() => {
        frozenDb.run("UPDATE push SET route_status = 'logged' WHERE id = 'ntf-p-nullproj-2'");
      }), /冻结/);
      assert.throws(() => frozenDb.transaction(() => {
        frozenDb.run("UPDATE notification_batch SET status = 'released' WHERE batch_key = 'batch-done-1'");
      }), /冻结/);

      // Sibling project Q remains writable on source, and source machine trust stays intact.
      assert.doesNotThrow(() => frozenDb.transaction(() => {
        frozenDb.run('UPDATE breaker_scope SET record_json = record_json WHERE scope_key = ?', scopeKeyQ);
        frozenDb.run('INSERT INTO consolidation_cursor (agent_key, vault_id, cursor) VALUES (?, ?, ?)', `project:${Q}`, 'src-vault', 'cur-q');
      }));
      assert.equal(
        frozenDb.get<{ external_isolation_trust_json: string }>('SELECT external_isolation_trust_json FROM machine WHERE id = ?', 'src-mac')?.external_isolation_trust_json,
        srcTrust,
      );
    } finally {
      frozenDb.close();
    }
  }
});
