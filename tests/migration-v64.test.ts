// What a v63 ledger must survive becoming a v64 one: `wiki_grant` gains the on-demand
// `read_all_rooms` switch and nothing else moves. The failures this file guards:
//   - a grant that could not read another project's room suddenly reading one (the column must
//     default to 0, and an existing owner's widening decision must not be rewritten either way);
//   - a value outside the switch's own domain being accepted, so a rule that reads it cannot tell
//     a real "on" from junk;
//   - no copy taken before the upgrade, so the ledger cannot be taken back to the program that
//     wrote it, or a copy readable by other users;
//   - a second open replaying the step, or a crash on either side of its commit leaving a ledger
//     that is neither version.
// The step is observed where it lands (v64), because the program has moved on: v66 retires the
// switch and the write-policy columns the v61 step filled, and this file checks that the chain
// still reaches the latest version with them gone.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db, SCHEMA_VERSION, verifySnapshot, type DbHooks } from '../service/db.ts';

const AT = '2026-12-20T00:00:00.000Z';

interface Fixture {
  path: string;
  copy: string;
}

// A v63 ledger as the program that wrote it left it: three projects and four grants - one narrow,
// one whole-vault with the propose right, one pinned, and one on a second vault - so the default
// the step writes is visible on rows of different shapes.
function v63Ledger(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v64-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(readFileSync(new URL('./fixtures/ledger/schema-v63.sql', import.meta.url), 'utf8'));
    db.prepare("INSERT INTO setting VALUES ('s', ?, 'schema_version', '63')").run(AT);
    const project = db.prepare("INSERT INTO project(id,created_at,name) VALUES (?,?,?)");
    for (const [id, name] of [['p', '项目'], ['q', '另一个项目'], ['r', '第三个项目']] as const) project.run(id, AT, name);
    const vault = db.prepare(`INSERT INTO wiki_vault(id,created_at,updated_at,name,repo_path,branch,is_default)
      VALUES (?,?,?,?,?,'main',?)`);
    vault.run('v', AT, AT, '工程手册', '/repo', 1);
    vault.run('w', AT, AT, '私有手册', '/repo2', 0);
    const grant = db.prepare(`INSERT INTO wiki_grant(vault_id,project_id,created_at,pinned_commit,can_propose,path_prefixes_json,granted_by)
      VALUES (?,?,?,?,?,?,?)`);
    grant.run('v', 'p', AT, null, 0, '["global/"]', 'owner');
    grant.run('v', 'q', AT, null, 1, '[]', 'owner');
    grant.run('v', 'r', AT, 'a'.repeat(40), 0, '["env/"]', 'owner');
    grant.run('w', 'p', AT, null, 0, '[]', 'owner');
  } finally {
    db.close();
  }
  return { path, copy: join(dir, 'ledger.before-v64.db') };
}

// Opens the ledger and stops right after the step that leads to `target`, so a version the running
// program has moved past can still be observed. A ledger already at `target` is opened by nobody:
// there is nothing left to do, and opening the current program would migrate on.
function openTo(path: string, target: number, hooks: DbHooks = {}): void {
  if (Number(verifySnapshot(path).get('schema_version')) >= target) return;
  const stop = new Error(`停在版本 ${target}`);
  try {
    new Db(path, false, { ...hooks, afterMigrationCommit(from) { hooks.afterMigrationCommit?.(from); if (from === target - 1) throw stop; } },
      { log: () => {} }).close();
  } catch (error) {
    if (error !== stop) throw error;
  }
}

function grantRows(file: string): Record<string, unknown>[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  // `node:sqlite` hands back null-prototype rows; one plain record keeps a deep comparison about
  // the values rather than the prototype.
  return (conn.prepare('SELECT vault_id, project_id, read_all_rooms FROM wiki_grant ORDER BY vault_id, project_id').all() as Record<string, unknown>[])
    .map((row) => ({ ...row }));
}

function hasSwitchColumn(file: string): boolean {
  using conn = new DatabaseSync(file, { readOnly: true });
  return (conn.prepare("SELECT name FROM pragma_table_info('wiki_grant')").all() as { name: string }[])
    .some((column) => column.name === 'read_all_rooms');
}

test('v63 becomes v64: one column is added, every existing grant keeps exactly what it could read', (t) => {
  const f = v63Ledger(t);
  openTo(f.path, 64);

  assert.ok(SCHEMA_VERSION >= 64);
  assert.equal(hasSwitchColumn(f.path), true);
  // The switch is off for every row that predates it, including whole-vault grants: an empty
  // prefix list was never a licence to read another project's room.
  assert.deepEqual(grantRows(f.path), [
    { vault_id: 'v', project_id: 'p', read_all_rooms: 0 },
    { vault_id: 'v', project_id: 'q', read_all_rooms: 0 },
    { vault_id: 'v', project_id: 'r', read_all_rooms: 0 },
    { vault_id: 'w', project_id: 'p', read_all_rooms: 0 },
  ]);

  using conn = new DatabaseSync(f.path, { readOnly: true });
  const columns = conn.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('wiki_grant')").all() as
    { name: string; type: string; notnull: number; dflt_value: string | null }[];
  const added = columns.find((column) => column.name === 'read_all_rooms');
  assert.deepEqual([added?.type, added?.notnull, added?.dflt_value], ['INTEGER', 1, '0']);
  assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(conn.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
});

test('the switch refuses a value outside its own domain', (t) => {
  const f = v63Ledger(t);
  openTo(f.path, 64);
  using conn = new DatabaseSync(f.path);
  assert.equal((conn.prepare("UPDATE wiki_grant SET read_all_rooms = 1 WHERE vault_id = 'v' AND project_id = 'p'").run() as { changes: number }).changes, 1);
  assert.throws(
    () => conn.prepare("UPDATE wiki_grant SET read_all_rooms = 2 WHERE vault_id = 'v' AND project_id = 'p'").run(),
    /CHECK constraint/,
  );
  assert.deepEqual(grantRows(f.path).find((row) => row.vault_id === 'v' && row.project_id === 'p'),
    { vault_id: 'v', project_id: 'p', read_all_rooms: 1 });
});

test('the copy kept before the upgrade is a whole v63 ledger without the column', (t) => {
  const f = v63Ledger(t);
  openTo(f.path, 64);

  if (process.platform !== 'win32') assert.equal(statSync(f.copy).mode & 0o777, 0o600);
  assert.equal(verifySnapshot(f.copy).get('schema_version'), '63');
  assert.equal(hasSwitchColumn(f.copy), false);
  using conn = new DatabaseSync(f.copy, { readOnly: true });
  assert.equal((conn.prepare('SELECT COUNT(*) AS c FROM wiki_grant').get() as { c: number }).c, 4, '副本里四个授权都还在');
  assert.equal((conn.prepare('SELECT COUNT(*) AS c FROM project').get() as { c: number }).c, 3);
});

for (const stage of ['beforeMigrationCommit', 'afterMigrationCommit'] as const) {
  test(`crashing at ${stage} of the v64 step leaves a ledger the next open can finish`, (t) => {
    const f = v63Ledger(t);
    assert.throws(
      () => new Db(f.path, false, { [stage](from: number) { if (from === 63) throw Error('injected crash'); } }, { log: () => {} }),
      /injected crash/,
    );
    // The step is one transaction with the version it leaves: either the column is absent under
    // v63, or it is present with the default under v64.
    const committed = stage === 'afterMigrationCommit';
    assert.equal(verifySnapshot(f.path).get('schema_version'), committed ? '64' : '63');
    assert.equal(hasSwitchColumn(f.path), committed);

    // Resuming at v64 shows the v64 shape, and going on reaches the latest version, where the
    // switch (and the write-policy columns) are retired with the propose flow.
    openTo(f.path, 64);
    assert.deepEqual(grantRows(f.path).filter((row) => row.read_all_rooms !== 0), []);
    assert.equal(hasSwitchColumn(f.path), true);
    new Db(f.path, false, {}, { log: () => {} }).close();
    assert.equal(verifySnapshot(f.path).get('schema_version'), String(SCHEMA_VERSION));
    assert.equal(hasSwitchColumn(f.path), false);
  });
}

test('a second open neither migrates again nor loses a value the owner set', (t) => {
  const f = v63Ledger(t);
  openTo(f.path, 64);
  {
    // Scoped: the write connection is gone before anything opens the ledger again, so a migration
    // commit is never read through another connection's snapshot.
    using conn = new DatabaseSync(f.path);
    conn.prepare("UPDATE wiki_grant SET read_all_rooms = 1 WHERE vault_id = 'w'").run();
  }
  const before = grantRows(f.path);
  openTo(f.path, 64);
  assert.deepEqual(grantRows(f.path), before);
  new Db(f.path, false, {}, { log: () => {} }).close();
  assert.equal(verifySnapshot(f.path).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(hasSwitchColumn(f.path), false, 'v66 把只读扩权开关一并退役');
});
