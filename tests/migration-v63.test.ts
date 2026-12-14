// What a v62 ledger must survive becoming a v63 one: the retired intra-project task artifact
// contract table and its three indexes go, and nothing else does. The failures this file guards:
//   - a "retired" table dropping rows of another table with it, or leaving a foreign key pointing
//     at what is gone;
//   - a still-pending contract wake notice reaching the Router after the vocabulary that read it
//     was deleted (the notice leaves the queue, the row it was stays readable, and the retirement
//     is written down);
//   - no copy taken before the upgrade, so the ledger cannot be taken back to the program that
//     wrote it;
//   - a second open replaying the step, or a crash on either side of its commit leaving a ledger
//     that is neither version.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { V67_NEW_TABLES } from '../service/migrate-v67.ts';
import { V68_NEW_TABLES } from '../service/migrate-compute-pool.ts';
import { V69_NEW_TABLES } from '../service/migrate-v69.ts';

const AT = '2026-12-20T00:00:00.000Z';
const CONTRACT_INDEXES = ['task_contract_by_consumer', 'task_contract_by_producer', 'task_contract_by_project'];

interface Fixture {
  path: string;
  copy: string;
}

// A v62 ledger as the program that wrote it left it: two projects' worth of rows, two registered
// contracts - one delivered with its wake notice still waiting in the queue - and the ordinary
// messages and audit rows beside them.
function v62Ledger(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v63-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(readFileSync(new URL('./fixtures/ledger/schema-v62.sql', import.meta.url), 'utf8'));
    db.prepare("INSERT INTO setting VALUES ('s', ?, 'schema_version', '62')").run(AT);
    const project = db.prepare("INSERT INTO project(id,created_at,name) VALUES (?,?,?)");
    project.run('p', AT, '项目');
    project.run('q', AT, '另一个项目');
    const task = db.prepare(`INSERT INTO task(id,created_at,project_id,title,goal,state,created_by)
      VALUES (?,?,'p',?,'目标','queued','console')`);
    task.run('prod', AT, '生产');
    task.run('cons', AT, '消费');
    const contract = db.prepare(`INSERT INTO task_contract(id,created_at,updated_at,project_id,producer_task_id,
        consumer_task_id,contract_name,artifact_path,registered_version,status,delivery_summary)
      VALUES (?,?,?,'p','prod','cons',?,?,?,'delivered',?)`);
    contract.run('c1', AT, AT, 'openapi-v2', 'docs/openapi.json', 1, '交付 OpenAPI v1');
    contract.run('c2', AT, AT, 'retired-twice', '', 0, null);
    const message = db.prepare(`INSERT INTO message(id,created_at,channel,external_id,direction,text,state,at,project_id)
      VALUES (?,?,'internal',?,'in',?,'received',?,'p')`);
    message.run('wake', AT, 'contract:c1:after:0', '上游任务有新的契约交付\n{"contract_id":"c1"}', AT);
    message.run('other', AT, 'run:r1', '这一轮的 Run 已结算', AT);
    db.prepare(`INSERT INTO message(id,created_at,channel,external_id,direction,text,state,at,project_id)
      VALUES ('taken',?,'internal','contract:c2:after:0','in','上游任务已登记契约交付','processed',?,'p')`).run(AT, AT);
    db.prepare(`INSERT INTO change(id,created_at,at,actor,action,detail_json)
      VALUES ('ch',?,?,'console','task.create','{}')`).run(AT, AT);
  } finally {
    db.close();
  }
  return { path, copy: join(dir, 'ledger.before-v63.db') };
}

function tablesOf(file: string): string[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  return conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((row) => String(row.name));
}

function indexesOf(file: string): string[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  return conn.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => String(row.name));
}

// Every table's rows, keyed by table: what "nothing else moved" is checked against.
function dump(file: string): Record<string, Record<string, unknown>[]> {
  using conn = new DatabaseSync(file, { readOnly: true });
  return Object.fromEntries(tablesOf(file).map((table) => [
    table,
    conn.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Record<string, unknown>[],
  ]));
}

test('v62 becomes v63: the contract table and its indexes go, every other row stays', (t) => {
  const f = v62Ledger(t);
  const before = dump(f.path);
  assert.equal(before.task_contract!.length, 2, '退出前账本里有两个契约');
  new Db(f.path, false).close();

  assert.ok(SCHEMA_VERSION >= 63);
  assert.equal(tablesOf(f.path).includes('task_contract'), false, '契约表应当已删除');
  const indexes = indexesOf(f.path);
  for (const name of CONTRACT_INDEXES) assert.equal(indexes.includes(name), false, `${name} 应当已删除`);

  const after = dump(f.path);
  assert.equal(after.task_contract, undefined);
  // This step owns the contract table; later steps may carry the ledger further (v66 retires
  // `wiki_proposal` for the Audit Feed's `wiki_commit`, v67 adds its five runtime/routing
  // tables plus `project.pause_epoch = 0`, v68 adds `compute_instance` / `compute_operation`
  // plus nullable `node_pool.provider_binding_json`, and v69 adds `config_proposal` / `action_card`),
  // so the comparison names those differences.
  const withLaterSteps = (tables: string[]): string[] => [
    ...tables.map((table) => (table === 'wiki_proposal' ? 'wiki_commit' : table)),
    ...V67_NEW_TABLES,
    ...V68_NEW_TABLES,
    ...V69_NEW_TABLES,
    'desktop_client', 'machine_replacement_plan',
  ].sort();
  assert.deepEqual(Object.keys(after).sort(), withLaterSteps(Object.keys(before).filter((table) => table !== 'task_contract')));
  for (const table of Object.keys(after)) {
    if (['change', 'message', 'setting'].includes(table)) continue; // the version and the records below
    if (before[table] === undefined) continue; // a table a later step added
    if (table === 'task') {
      assert.deepEqual(after.task!.map(row => ({...row})), before.task!.map(row => ({ ...row,
        machine_uid: null, model_selection_json: null, model_selection_version: 0,
      pending_round_json: null, recovery_json: null, recovery_consumed_epoch: null, origin_message_id: null })));
      continue;
    }
    if (table === 'project') {
      assert.deepEqual(
        after[table]!.map(({ pause_epoch, placement_mode, placement_machines_json, offline_policy, local_access, ...rest }) => {
          assert.equal(pause_epoch, 0, 'v67 新增的 project.pause_epoch 默认为 0');
          // v70 aligns `project` with `project_lead`: the four placement columns arrive at their
          // defaults, and no other column of an existing project row moves.
          assert.deepEqual(
            { placement_mode, placement_machines_json, offline_policy, local_access },
            { placement_mode: 'host', placement_machines_json: '[]', offline_policy: 'queue', local_access: 'readonly' },
            'v70 新增的 project 放置四列是默认值',
          );
          return rest;
        }),
        before[table]!.map((row) => ({ ...row })),
        `${table} 的行零丢失`,
      );
      continue;
    }
    assert.deepEqual(after[table], before[table]!, `${table} 的行零丢失`);
  }
  // The one setting the step owns is the version it leaves behind; every other key keeps its value.
  // A later step may carry the ledger further, so the answer is this program's version.
  const settings = (rows: Record<string, unknown>[]) => Object.fromEntries(rows.map((row) => [String(row.key), row.value_json]));
  assert.deepEqual(settings(after.setting!), { ...settings(before.setting!), schema_version: String(SCHEMA_VERSION) });

  // The notice that was still waiting leaves the queue; what it said is kept as the record it is.
  const messages = new Map(after.message!.map((row) => [String(row.id), row]));
  assert.equal(messages.get('wake')!.state, 'ignored');
  assert.match(String(messages.get('wake')!.text), /上游任务有新的契约交付/);
  assert.equal(messages.get('taken')!.state, 'processed', '已认领过的那条不动');
  assert.equal(messages.get('other')!.state, 'received', '别的内部事件不动');
  assert.equal(after.message!.length, before.message!.length);

  // And the retirement is written down where a cutover can be audited afterwards. Two steps on the
  // way to the running program's version write here: v63 retires the contract notices, v66 the Wiki
  // propose/approval flow.
  assert.equal(after.change!.length, before.change!.length + 2, '两步各留一条审计');
  const audit = after.change!.find((row) => row.action === 'migration.contract_notices_retired')!;
  assert.deepEqual(JSON.parse(String(audit.detail_json)), { total: 1, messages: ['wake'] });

  using conn = new DatabaseSync(f.path, { readOnly: true });
  assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(conn.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
});

test('the copy kept before the upgrade is a whole v62 ledger, contracts and all', (t) => {
  const f = v62Ledger(t);
  new Db(f.path, false).close();

  assert.equal(verifySnapshot(f.copy).get('schema_version'), '62');
  assert.equal(tablesOf(f.copy).includes('task_contract'), true);
  assert.equal(dump(f.copy).task_contract!.length, 2, '副本里两个契约都还在');
  assert.deepEqual(CONTRACT_INDEXES.filter((name) => indexesOf(f.copy).includes(name)), CONTRACT_INDEXES);
});

for (const stage of ['beforeMigrationCommit', 'afterMigrationCommit'] as const) {
  test(`crashing at ${stage} of the v63 step leaves a ledger the next open can finish`, (t) => {
    const f = v62Ledger(t);
    assert.throws(
      () => new Db(f.path, false, { [stage](from: number) { if (from === 62) throw Error('injected crash'); } }),
      /injected crash/,
    );
    // The step is one transaction with the version it leaves: either the contracts are all there
    // under v62, or they are gone under v63.
    assert.equal(verifySnapshot(f.path).get('schema_version'), stage === 'beforeMigrationCommit' ? '62' : '63');
    assert.equal(tablesOf(f.path).includes('task_contract'), stage === 'beforeMigrationCommit');

    new Db(f.path, false).close();
    assert.equal(verifySnapshot(f.path).get('schema_version'), String(SCHEMA_VERSION));
    assert.equal(tablesOf(f.path).includes('task_contract'), false);
    assert.equal(dump(f.path).change!.filter((row) => row.action === 'migration.contract_notices_retired').length, 1);
  });
}

test('a second open neither migrates again nor repeats the retirement it recorded', (t) => {
  const f = v62Ledger(t);
  new Db(f.path, false).close();
  const first = dump(f.path);
  new Db(f.path, false).close();
  assert.deepEqual(dump(f.path), first);
  assert.equal(verifySnapshot(f.path).get('schema_version'), String(SCHEMA_VERSION));
});
