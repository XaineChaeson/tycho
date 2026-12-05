// What a v64 ledger must survive becoming a v65 one: `run` gains the four narrow columns the hot
// read paths project, every existing round gets them parsed from the snapshot the ledger already
// held, and nothing else moves. The failures this file guards:
//   - a round whose snapshot records its role the way a retired ledger did (an object, or a bare
//     string), one that records nothing, JSON nulls or empty strings, or valid JSON that is not an
//     object: the backfill must parse each of them exactly as `json_extract` read them, down to the
//     storage class, or the usage report would start printing a different answer;
//   - one row's malformed JSON taking the whole upgrade down with it;
//   - the recorded input of a round being rewritten "on the way through": the snapshot is the
//     input that was actually sent, and the columns are an addition to it, never a replacement;
//   - no copy taken before the upgrade, or a copy readable by other users;
//   - a second open replaying the step, or a crash on either side of its commit leaving a ledger
//     that is neither version.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';

const AT = '2026-12-20T00:00:00.000Z';

// Every shape a v64 ledger can hold a round in, by hand: the current one, the retired three tiers
// with a role object, a role that is the bare string an even older ledger wrote, a snapshot that
// records nothing, one whose fields are JSON null, one whose tier and executor are the empty
// string, valid JSON that is not an object, and one that is not JSON at all.
const RUNS: readonly { id: string; snapshot: string }[] = [
  { id: 'r-current', snapshot: JSON.stringify({ brief: 'b', executor: 'claude', login: { executor: 'claude' }, tier: 'standard' }) },
  { id: 'r-role-object', snapshot: JSON.stringify({ brief: 'b', executor: 'codex', login: { executor: 'codex' }, tier: 'decide', role: { id: 'review', name: '独立复核', description: '读产物', default_tier: 'decide', permission: 'read', deliverable: 'verdict', needs_review: false } }) },
  { id: 'r-role-string', snapshot: JSON.stringify({ brief: 'b', login: { executor: 'claude' }, tier: 'execute', role: 'implement' }) },
  { id: 'r-absent', snapshot: '{}' },
  { id: 'r-nulls', snapshot: JSON.stringify({ role: null, tier: null, executor: null, login: { executor: 'dsh' } }) },
  { id: 'r-blank', snapshot: JSON.stringify({ tier: '', executor: '', login: { executor: 'claude' } }) },
  { id: 'r-non-object', snapshot: '[1,2]' },
  { id: 'r-numbers', snapshot: JSON.stringify({ tier: 3, executor: true, role: { id: 7, name: false } }) },
  { id: 'r-malformed', snapshot: '{not json' },
];

interface Fixture {
  path: string;
  copy: string;
}

// A v64 ledger as the program that wrote it left it: one project, one Task that belongs to no
// project (a knowledge gate makes those, and it is what a deletion of a project leaves behind),
// the rounds above, and a round that reported nothing beside one that did.
function v64Ledger(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v65-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'ledger.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(readFileSync(new URL('./fixtures/ledger/schema-v64.sql', import.meta.url), 'utf8'));
    db.prepare("INSERT INTO setting VALUES ('s', ?, 'schema_version', '64')").run(AT);
    db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p', AT, '项目');
    const task = db.prepare('INSERT INTO task (id, created_at, project_id, title, goal, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)');
    task.run('t', AT, 'p', '任务', '目标', 'done', 'owner');
    task.run('t-ownerless', AT, null, '不属于任何项目的任务', '目标', 'done', 'owner');
    const run = db.prepare(`INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, snapshot_json, started_at, ended_at)
      VALUES (?, ?, ?, 1, 'h1', 'ended', ?, ?, ?, ?)`);
    for (const [index, each] of RUNS.entries()) {
      run.run(each.id, AT, index === RUNS.length - 1 ? 't-ownerless' : 't', `tycho-run:${each.id}`, each.snapshot,
        '2026-11-01T00:00:00.000Z', `2026-11-01T00:0${index}:00.000Z`);
    }
    // One round that reported use, and one that reported nothing at all: the empty bill the report
    // still counts.
    db.prepare(`INSERT INTO usage (id, at, run_id, model, model_basis, input_tokens, output_tokens) VALUES (?, ?, ?, ?, 'reported', 10, 2)`)
      .run('u-1', '2026-11-01T00:00:00.000Z', 'r-current', 'claude-sonnet-4-6');
  } finally {
    db.close();
  }
  return { path, copy: join(dir, 'ledger.before-v65.db') };
}

function read(file: string, sql: string): Record<string, unknown>[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  return (conn.prepare(sql).all() as Record<string, unknown>[]).map((row) => ({ ...row }));
}

function columns(file: string): { name: string; type: string; notnull: number; dflt_value: string | null }[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  return (conn.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('run')").all() as
    { name: string; type: string; notnull: number; dflt_value: string | null }[]).map((row) => ({ ...row }));
}

function narrowRows(file: string): Record<string, unknown>[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  // `json_valid` first: the expressions the pre-v65 program ran raise on a snapshot that is not
  // JSON, which is exactly the row this file insists the upgrade survives.
  const value = (path: string): string => `CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '${path}') END`;
  return (conn.prepare(`SELECT id, role_id, role_name, tier, executor,
      ${value('$.role.id')} AS old_role_id,
      ${value('$.role.name')} AS old_role_name,
      ${value('$.tier')} AS old_tier,
      COALESCE(${value('$.executor')}, ${value('$.login.executor')}) AS old_executor
    FROM run ORDER BY rowid`).all() as Record<string, unknown>[]).map((row) => ({ ...row }));
}

function hasColumn(file: string, name: string): boolean {
  return columns(file).some((column) => column.name === name);
}

test('v64 becomes v65: four columns are added, every existing round gets them from its own snapshot', (t) => {
  const f = v64Ledger(t);
  new Db(f.path, false).close();

  assert.equal(SCHEMA_VERSION, 65);
  for (const name of ['role_id', 'role_name', 'tier', 'executor']) assert.equal(hasColumn(f.path, name), true, `${name} 应已加上`);
  // No declared type on purpose: `json_extract` answers with the value's own storage class, and
  // TEXT affinity would turn the recorded number 3 into the string '3'.
  for (const name of ['role_id', 'role_name', 'tier', 'executor']) {
    const column = columns(f.path).find((each) => each.name === name)!;
    assert.deepEqual([column.type, column.notnull, column.dflt_value], ['', 0, null]);
  }

  const rows = narrowRows(f.path);
  assert.equal(rows.length, RUNS.length);
  for (const row of rows) {
    if (row.id === 'r-malformed') {
      // The one row the ledger cannot read: it keeps the input it was given and its metadata is
      // absent, rather than stopping the upgrade.
      assert.deepEqual([row.role_id, row.role_name, row.tier, row.executor], [null, null, null, null]);
      continue;
    }
    assert.deepEqual(
      [row.role_id, row.role_name, row.tier, row.executor],
      [row.old_role_id, row.old_role_name, row.old_tier, row.old_executor],
      `${String(row.id)}: 窄列与快照必须给出同一个答案`,
    );
  }
  // The corpus reaches the shapes the backfill exists for, or the loop above proves nothing.
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  assert.deepEqual([byId.get('r-role-object')!.role_id, byId.get('r-role-object')!.role_name, byId.get('r-role-object')!.tier], ['review', '独立复核', 'decide']);
  assert.deepEqual([byId.get('r-role-string')!.role_id, byId.get('r-role-string')!.executor], [null, 'claude']);
  assert.deepEqual([byId.get('r-absent')!.role_id, byId.get('r-absent')!.tier, byId.get('r-absent')!.executor], [null, null, null]);
  assert.deepEqual([byId.get('r-nulls')!.role_id, byId.get('r-nulls')!.executor], [null, 'dsh']);
  assert.deepEqual([byId.get('r-blank')!.tier, byId.get('r-blank')!.executor], ['', '']);
  assert.deepEqual([byId.get('r-non-object')!.role_id, byId.get('r-non-object')!.tier], [null, null]);
  // A number and a boolean are answers of their own kind, not text.
  assert.deepEqual([byId.get('r-numbers')!.tier, byId.get('r-numbers')!.executor], [3, 1]);
  assert.deepEqual([byId.get('r-numbers')!.role_id, byId.get('r-numbers')!.role_name], [7, 0]);

  // The table is made again, so what DROP TABLE took with it has to be back: the hot-path indexes
  // are ensured on every open, the three below are not.
  using conn = new DatabaseSync(f.path, { readOnly: true });
  const indexes = new Set((conn.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'run'`).all() as { name: string }[]).map((row) => row.name));
  for (const name of ['run_one_active', 'perf_run_by_task_created', 'perf_run_by_ended_task', 'run_by_task_summary', 'run_by_task_resumable', 'run_active_by_login']) {
    assert.equal(indexes.has(name), true, `${name} 应随表重建一起回来`);
  }
  assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(conn.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
});

test('a fresh ledger and an upgraded one lay a round out the same way', (t) => {
  const f = v64Ledger(t);
  new Db(f.path, false).close();
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v65-fresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const fresh = join(dir, 'ledger.db');
  new Db(fresh, false).close();

  // The column order is a physical decision (a column after `snapshot_json` is reached by walking
  // its overflow pages), so a fresh ledger and an upgraded one must not disagree about it — which
  // is why both take their definition from one place (service/db.ts, RUN_TABLE_COLUMNS).
  const layout = (file: string) => columns(file).map((column) => [column.name, column.type, column.dflt_value]);
  assert.deepEqual(layout(f.path), layout(fresh));
  assert.equal(layout(fresh).at(-1)![0], 'snapshot_json', '记录下来的输入排在最后：放在它后面的列都要走过它的溢出页');
});

test('the recorded input of every round is byte for byte what it was', (t) => {
  const f = v64Ledger(t);
  const before = new Map(read(f.path, 'SELECT id, snapshot_json FROM run ORDER BY rowid').map((row) => [row.id, row.snapshot_json]));
  new Db(f.path, false).close();
  const after = new Map(read(f.path, 'SELECT id, snapshot_json FROM run ORDER BY rowid').map((row) => [row.id, row.snapshot_json]));
  assert.deepEqual(after, before);
});

test('the copy kept before the upgrade is a whole v64 ledger without the columns', (t) => {
  const f = v64Ledger(t);
  new Db(f.path, false).close();

  if (process.platform !== 'win32') assert.equal(statSync(f.copy).mode & 0o777, 0o600);
  assert.equal(verifySnapshot(f.copy).get('schema_version'), '64');
  for (const name of ['role_id', 'role_name', 'tier', 'executor']) assert.equal(hasColumn(f.copy, name), false);
  using conn = new DatabaseSync(f.copy, { readOnly: true });
  assert.equal((conn.prepare('SELECT COUNT(*) AS c FROM run').get() as { c: number }).c, RUNS.length);
  assert.equal((conn.prepare('SELECT COUNT(*) AS c FROM usage').get() as { c: number }).c, 1);
});

for (const stage of ['beforeMigrationCommit', 'afterMigrationCommit'] as const) {
  test(`crashing at ${stage} of the v65 step leaves a ledger the next open can finish`, (t) => {
    const f = v64Ledger(t);
    assert.throws(
      () => new Db(f.path, false, { [stage](from: number) { if (from === 64) throw Error('injected crash'); } }),
      /injected crash/,
    );
    // The step is one transaction with the version it leaves: either the columns are absent under
    // v64, or they are present and filled under v65.
    const committed = stage === 'afterMigrationCommit';
    assert.equal(verifySnapshot(f.path).get('schema_version'), committed ? '65' : '64');
    assert.equal(hasColumn(f.path, 'role_id'), committed);

    new Db(f.path, false).close();
    assert.equal(verifySnapshot(f.path).get('schema_version'), String(SCHEMA_VERSION));
    const rows = narrowRows(f.path);
    assert.equal(rows.length, RUNS.length);
    assert.equal(rows.find((row) => row.id === 'r-role-object')!.role_name, '独立复核');
    assert.equal(rows.find((row) => row.id === 'r-malformed')!.role_id, null);
  });
}

test('a second open neither migrates again nor answers anything differently', (t) => {
  const f = v64Ledger(t);
  new Db(f.path, false).close();
  const before = narrowRows(f.path);
  assert.deepEqual(narrowRows(f.path), before);
  new Db(f.path, false).close();
  assert.deepEqual(narrowRows(f.path), before);
  assert.equal(verifySnapshot(f.path).get('schema_version'), String(SCHEMA_VERSION));
});
