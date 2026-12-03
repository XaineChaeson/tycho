import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';

const AT = '2026-10-01T00:00:00.000Z';
const LEGACY_SNAPSHOT = '{"tier":"decide","role":{"needs_review":true}}';
const LEGACY_TIERS = '{"operate":{"kind":"content","text":""},"execute":{"kind":"content","text":"{}"},"decide":{"kind":"content","text":"{\\"model\\":\\"different\\"}"},"standard":{"kind":"content","text":"retired"}}';

// SQLite stores each CREATE statement exactly as the schema's author wrote it, comments and all.
// The upgrade path reaches some of the same columns through `ALTER TABLE ... ADD COLUMN`, which
// SQLite appends as a bare definition without the inline `--` comments the fresh schema carries,
// so the stored texts differ by comments alone while the columns, defaults, CHECKs, keys and
// indexes are identical. Comparing the SQL with its comments removed keeps every one of those
// compared (the columns are also compared field by field through `pragma_table_xinfo` below);
// what it stops comparing is prose. Comments are stripped before whitespace is collapsed, or a
// comment turned into one line would swallow the rest of the statement.
function withoutSqlComments(sql: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (quote !== null) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += sql[i + 1]; i += 1; } else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') { quote = ch === '[' ? ']' : ch; out += ch; continue; }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 1;
      out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

function oldLedger(t: TestContext, version: 58 | 59 = 58): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `tycho-v${version}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL(`./fixtures/ledger/schema-v${version}.sql`, import.meta.url), 'utf8'));
  db.prepare("INSERT INTO setting VALUES ('schema', ?, 'schema_version', ?)").run(AT, String(version));
  db.prepare("INSERT INTO project(id,created_at,name,login_mode) VALUES ('p',?,'Project','all')").run(AT);
  const role = db.prepare("INSERT INTO role(id,created_at,updated_at,name,description,default_tier,permission,deliverable,needs_review) VALUES (?, ?, ?, ?, ?, ?, 'write', 'commit', 1)");
  role.run('implement', AT, AT, 'My role', 'My custom description', 'decide');
  role.run('retired', AT, AT, 'Retired', 'Retired tier', 'standard');
  const task = db.prepare(`INSERT INTO task(id,created_at,project_id,title,goal,state,created_by,role_id,tier_override)
    VALUES (?,?,'p','Task','Goal',?,'console',?,?)`);
  task.run('running', AT, 'running', 'implement', null);
  task.run('ready', AT, 'ready', 'implement', 'execute');
  task.run('done', AT, 'done', 'implement', null);
  task.run('retired', AT, 'queued', 'retired', null);
  db.prepare(`INSERT INTO run(id,created_at,task_id,task_revision,host,state,marker,session_ref,snapshot_json)
    VALUES ('run',?,'running',1,'host','running','marker','author-session',?)`).run(AT, LEGACY_SNAPSHOT);
  db.prepare(`INSERT INTO account(id,name,created_at,updated_at,executor,tiers_json)
    VALUES ('login','Account',?,?,'claude',?)`).run(AT, AT, LEGACY_TIERS);
  db.close();
  return { path, dir };
}

for (const version of [58, 59] as const) test(`v${version} upgrade and fresh v60 create the same schema, defaults and constraints`, (t) => {
  const { path, dir } = oldLedger(t, version);
  const freshPath = join(dir, 'fresh.db');
  new Db(path, false).close();
  new Db(freshPath, false).close();
  function schema(dbPath: string) {
    using conn = new DatabaseSync(dbPath, { readOnly: true });
    const objects = conn.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
    assert.deepEqual(conn.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(), []);
    const columns = conn.prepare(`SELECT s.name, c.cid, c.name AS field, c.type, c.[notnull], c.dflt_value, c.pk, c.hidden
      FROM sqlite_schema s JOIN pragma_table_xinfo(s.name) c WHERE s.type='table' ORDER BY s.name,c.cid`).all();
    return { columns, objects: objects.map(({ sql, ...object }) => ({ ...object,
      sql: typeof sql === 'string' ? withoutSqlComments(sql).replaceAll('"', '').replace(/\s+/g, ' ').replace(/\s*([,()=])\s*/g, '$1').trim() : sql,
    })) };
  }
  assert.deepEqual(schema(path), schema(freshPath));
  for (const dbPath of [path, freshPath]) {
    using conn = new DatabaseSync(dbPath);
    conn.prepare(`INSERT INTO task(id,created_at,title,goal,state,created_by)
      VALUES ('defaults',?,'Task','Goal','queued','console')`).run(AT);
    const defaults = conn.prepare("SELECT tier,independent_review,review_focus,owner_accept_required FROM task WHERE id='defaults'").get()!;
    assert.deepEqual({ ...defaults }, { tier: 'standard', independent_review: 0, review_focus: null, owner_accept_required: 0 });
    assert.throws(() => conn.exec("UPDATE task SET tier='decide' WHERE id='defaults'"), /CHECK constraint/i);
    assert.throws(() => conn.exec("UPDATE task SET independent_review=2 WHERE id='defaults'"), /CHECK constraint/i);
  }
});

test('v58 migration preserves running and ended history and existing owner approval requirements', t => {
  const { path, dir } = oldLedger(t);
  const db = new Db(path, false);
  try {
    assert.deepEqual(db.all<Record<string, unknown>>("SELECT id, tier, independent_review, owner_accept_required FROM task ORDER BY id").map(Object.values), [
      ['done', 'standard', 1, 0], ['ready', 'standard', 1, 1], ['retired', 'standard', 1, 1], ['running', 'standard', 1, 1],
    ]);
    assert.deepEqual(Object.values(db.get<Record<string, unknown>>('SELECT snapshot_json, session_ref FROM run')!), [LEGACY_SNAPSHOT, 'author-session']);
    db.transaction(() => db.run("UPDATE task SET revision=2 WHERE id='ready'"));
    assert.deepEqual(db.all<Record<string, unknown>>("SELECT revision FROM perf_task_state WHERE task_id='ready' ORDER BY event_seq").map(Object.values), [[1], [2]]);
    assert.throws(() => db.run("UPDATE task SET independent_review=2 WHERE id='ready'"), /CHECK/);
    assert.throws(() => db.run("UPDATE task SET tier='decide' WHERE id='ready'"), /CHECK/);
  } finally { db.close(); }
  assert.equal(SCHEMA_VERSION, 61);
  assert.ok(existsSync(join(dir, 'ledger.before-v59.db')));
  assert.equal(verifySnapshot(join(dir, 'ledger.before-v59.db')).get('schema_version'), '58');
  assert.equal(verifySnapshot(path).get('schema_version'), String(SCHEMA_VERSION));
});

for (const stage of ['beforeMigrationCommit', 'afterMigrationCommit'] as const) {
  for (const version of [58, 59] as const) {
    test(`crashing at ${stage} of v${version} preserves a recoverable ledger`, t => {
      const { path } = oldLedger(t, version);
      assert.throws(() => new Db(path, false, { [stage](from: number) { if (from === version) throw Error('injected crash'); } }), /injected crash/);
      assert.equal(verifySnapshot(path).get('schema_version'), String(stage === 'beforeMigrationCommit' ? version : version + 1));
      new Db(path, false).close();
      assert.equal(verifySnapshot(path).get('schema_version'), String(SCHEMA_VERSION));
    });
  }
}

test('v59 consolidates per-task review intent and binary dispatch settings in the original ledger', t => {
  const { path } = oldLedger(t, 59);
  const content = (text: string) => ({ kind: 'content', text });
  const old = { operate: content('small'), execute: content('implementation'), decide: content('reasoning'), standard: content('retired') };
  const explicit = { standard: content(''), light: { kind: 'invalid' } };
  const a = { p1: ['core', 'x'], p2: [], off: ['disabled'] };
  const b = { p1: ['core'], p2: ['x'], off: ['disconnected'] };
  const merged = { p1: ['core'], p2: ['x'], off: ['disabled', 'disconnected'] };
  const configured = { light: a, standard: merged };
  {
    using db = new DatabaseSync(path);
    db.exec(`INSERT INTO role(id,created_at,updated_at,name,description,default_tier,permission,deliverable,needs_review)
      VALUES('orchestrate','then','then','协调者','旧任务','decide','write','report',0);
      UPDATE task SET role_id='orchestrate' WHERE id='running';
      UPDATE task SET role_id=NULL,review_policy='fast_diff',legacy_tier_hint='operate' WHERE id='done';
      UPDATE task SET review_policy='none' WHERE id='ready';
      UPDATE task SET review_of_json='{"tier":"operate","review_policy":"strict","title":"bound"}' WHERE id='retired';
      UPDATE project SET router_tier='decide',router_tier_v2='light';
      INSERT INTO project_lead (id,project_id,created_at,updated_at,name,last_active_at,router_tier)
      VALUES ('lead','p','then','then','lead','then','decide');
      INSERT INTO machine_login(id,machine_uid,machine_id,executor,created_at,updated_at,tiers_json)
      VALUES ('m/claude','m','m','claude','then','then','{}');
      INSERT INTO node_pool(id,name,created_at,updated_at) VALUES ('pool','Pool','then','then');`);
    db.prepare('UPDATE account SET tiers_json=?,tiers_v2_json=?').run(JSON.stringify(old), JSON.stringify(explicit));
    db.prepare('UPDATE machine_login SET tiers_json=?').run(JSON.stringify(old));
    db.prepare('UPDATE node_pool SET tier_defaults_json=?,tier_defaults_v2_json=?').run(JSON.stringify({ claude: old }),JSON.stringify({ claude: explicit }));
    db.prepare('UPDATE project SET dispatch_order_json=?,dispatch_order_v2_json=?').run(JSON.stringify({ execute: a, decide: b }),JSON.stringify({light:a}));
    db.exec(`INSERT INTO message (id,created_at,channel,external_id,direction,text,at,state,project_id)
      VALUES ('intent','then','console','intent','in','ask','then','received','p');
      INSERT INTO change (id,created_at,at,actor,message_id,action,detail_json)
      VALUES ('owner-intent','then','then','console','intent','message.task_intent','{"review_policy":"strict"}')`);
    const setting = db.prepare("INSERT INTO setting(id,created_at,key,value_json) VALUES (?, 'then', ?, ?)");
    for (const [key,value] of Object.entries({
      tunables: {'dispatch.order.operate': ['first'], 'dispatch.order.execute': ['x'], 'dispatch.order.decide': ['y'], 'router.tier': 'decide', keep: 42 },
      dispatch_order_v2: { light: [] }, router_tier_v2: 'light',
      dispatch_slots_v1: { execute:a, decide:b }, dispatch_slots_v2: { light:a },
    })) setting.run(key,key,JSON.stringify(value));
    db.prepare(`INSERT INTO trigger_rule(id,created_at,updated_at,project_id,name,enabled,source,params_json,instruction,missed,push_final,revision,created_by)
      VALUES ('rule','then','then','p','rule',1,'event',?,'run','skip',0,1,'console')`).run(JSON.stringify({
        topic:'webhook',task_intent:{review_policy:'strict',owner_accept_required:true},review_policy_authorized:true,
      }));
  }
  const db = new Db(path, false);
  try {
    assert.equal(db.get<Record<string, unknown>>("SELECT name FROM sqlite_schema WHERE name='role'"), undefined);
    for (const [table, column] of Object.entries({ project:'dispatch_order_v2_json', project_lead:'router_tier_v2', node_pool:'tier_defaults_v2_json',
      account:'tiers_v2_json', machine_login:'tiers_v2_json', task:'role_id' })) {
      assert.ok(!db.all<{ name: string }>(`PRAGMA table_info(${table})`).some(r => r.name === column));
    }
    assert.deepEqual(db.all<Record<string, unknown>>('SELECT id,tier,independent_review FROM task ORDER BY id').map(Object.values),
      [['done','light',1],['ready','standard',0],['retired','light',0],['running','standard',0]]);
    assert.deepEqual(JSON.parse(String(db.get<Record<string, unknown>>("SELECT review_of_json AS j FROM task WHERE id='retired'")!.j)),{tier:'light',title:'bound'});
    assert.deepEqual(JSON.parse(String(db.get<Record<string, unknown>>('SELECT tiers_json AS j FROM account')!.j)),{light:old.operate,standard:explicit.standard});
    assert.deepEqual(JSON.parse(String(db.get<Record<string, unknown>>('SELECT tiers_json AS j FROM machine_login')!.j)),{light:old.operate,standard:old.execute});
    assert.deepEqual(JSON.parse(String(db.get<Record<string, unknown>>('SELECT tier_defaults_json AS j FROM node_pool')!.j)),{claude:{light:old.operate,standard:explicit.standard}});
    const discarded = db.all<{detail_json: string}>(`SELECT detail_json FROM change
      WHERE actor = 'migration' AND action = 'migration.tier_entries_discarded' ORDER BY seq`).map(r => JSON.parse(r.detail_json));
    assert.deepEqual(discarded, [
      {table:'account', id:'login', column:'tiers_v2_json', keys:['light']},
      {table:'account', id:'login', column:'tiers_json', keys:['decide','execute','standard']},
      {table:'machine_login', id:'m/claude', column:'tiers_json', keys:['decide','standard']},
      {table:'node_pool', id:'pool', column:'tier_defaults_v2_json', executor:'claude', keys:['light']},
      {table:'node_pool', id:'pool', column:'tier_defaults_json', executor:'claude', keys:['decide','execute','standard']},
    ]);
    assert.equal(db.get<Record<string, unknown>>('SELECT router_tier FROM project')!.router_tier,'light');
    assert.equal(db.get<Record<string, unknown>>('SELECT router_tier FROM project_lead')!.router_tier,'standard');
    assert.deepEqual(JSON.parse(String(db.get<Record<string, unknown>>('SELECT dispatch_order_json AS j FROM project')!.j)),configured);
    const saved = (key: string) => db.get<{value_json:string}>('SELECT value_json FROM setting WHERE key=?',key)?.value_json;
    assert.deepEqual(JSON.parse(saved('dispatch_slots')!), configured);
    assert.deepEqual(JSON.parse(saved('tunables')!), {'dispatch.order.light':[],'dispatch.order.standard':['x','y'],'router.tier':'light',keep:42});
    for (const key of ['dispatch_slots_v1','dispatch_slots_v2','dispatch_order_v2','router_tier_v2']) assert.equal(saved(key),undefined);
    assert.deepEqual(JSON.parse(String(db.get<Record<string, unknown>>('SELECT params_json AS j FROM trigger_rule')!.j)),
      {topic:'webhook',task_intent:{independent_review:true,owner_accept_required:true}});
    assert.deepEqual(db.all<{actor:string;detail_json:string}>("SELECT actor, detail_json FROM change WHERE message_id='intent' ORDER BY seq").map(r => [r.actor,JSON.parse(r.detail_json)]),
      [['console',{review_policy:'strict'}],['migration',{independent_review:true}]]);
    assert.equal(db.get<Record<string, unknown>>('SELECT snapshot_json FROM run')!.snapshot_json, LEGACY_SNAPSHOT);
    assert.deepEqual(db.all<Record<string, unknown>>('PRAGMA foreign_key_check'),[]);
    assert.equal(db.get<Record<string, unknown>>('PRAGMA integrity_check')!.integrity_check,'ok');
  } finally { db.close(); }
});

test('pending v59 reviews exclude all report authors and stale same-author passes cannot open acceptance', t => {
  const { path } = oldLedger(t, 59);
  const verdict = (run: string) => JSON.stringify({ result: 'pass', current: true, run_id: run });
  const binding = (task: string) => JSON.stringify({ task_id: task, run_id: 'source', writers: ['dsh'] });
  const snapshot = JSON.stringify({ login: {executor: 'claude'}, role: { permission: 'read', deliverable: 'report' } });
  {
    using db = new DatabaseSync(path);
    const add = db.prepare(`INSERT INTO task(id,created_at,project_id,title,goal,state,created_by,review_of_json,verdict_json)
      VALUES (?,'now','p','review','review',?,'console',?,?)`);
    add.run('pending','running',binding('ready'), null);
    add.run('old-pass','done',binding('ready'), verdict('self-review'));
    add.run('other-pass','done',binding('ready'), verdict('independent'));
    add.run('history','done',binding('done'), verdict('accepted'));
    const run = db.prepare(`INSERT INTO run(id,created_at,task_id,task_revision,host,state,marker,snapshot_json,exit_kind,error_json)
      VALUES (?,'now',?,1,'host','ended','marker',?,?,?)`);
    run.run('source','ready',snapshot,'completed',null);
    run.run('never-started','ready',JSON.stringify({executor:'unused'}),'lost',JSON.stringify({lost:{basis:'not_started'}}));
    run.run('self-review','old-pass',snapshot,'completed',null);
    run.run('independent','other-pass',JSON.stringify({executor:'codex'}),'completed',null);
    run.run('accepted','history',snapshot,'completed',null);
  }
  const db = new Db(path, false);
  try {
    const review = (id: string) => db.get<{review_of_json: string; verdict_json: string}>('SELECT review_of_json, verdict_json FROM task WHERE id=?',id)!;
    assert.deepEqual(JSON.parse(review('pending').review_of_json).writers, ['claude','dsh']);
    assert.equal(JSON.parse(review('old-pass').verdict_json).current, false);
    assert.equal(JSON.parse(review('other-pass').verdict_json).current, true);
    assert.equal(review('history').review_of_json, binding('done'));
    assert.equal(review('history').verdict_json, verdict('accepted'));
    assert.equal(db.get<{snapshot_json:string}>("SELECT snapshot_json FROM run WHERE id='source'")!.snapshot_json,snapshot);
  } finally { db.close(); }
});

test('v59 corruption holds unbound work, clears unreadable verdicts and disables invalid triggers', t => {
  const { path } = oldLedger(t, 59);
  {
    using db = new DatabaseSync(path);
    db.exec(`UPDATE task SET review_of_json='{bad', verdict_json='{"current":true,"result":"pass"}' WHERE id='running';
      UPDATE task SET review_of_json='{"task_id":"ready"}', verdict_json='broken' WHERE id='retired';
      UPDATE task SET review_of_json='[]' WHERE id='done';
      INSERT INTO trigger_rule(id,created_at,updated_at,project_id,name,enabled,source,params_json,instruction,missed,push_final,revision,created_by)
      VALUES ('rule','then','then','p','rule',1,'event','{','run','skip',0,1,'console')`);
  }
  const db = new Db(path, false);
  try {
    assert.deepEqual(Object.values(db.get(`SELECT state,revision,review_of_json,verdict_json,owner_accept_required
      FROM task WHERE id='running'`)!), ['held',2,null,null,1]);
    assert.deepEqual(Object.values(db.get("SELECT state,review_of_json FROM task WHERE id='done'")!), ['done',null]);
    assert.deepEqual(Object.values(db.get("SELECT json_extract(review_of_json,'$.task_id'),verdict_json FROM task WHERE id='retired'")!), ['ready',null]);
    assert.deepEqual(Object.values(db.get('SELECT enabled, params_json FROM trigger_rule')!), [0,'{}']);
    assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
    assert.equal(db.get<{integrity_check:string}>('PRAGMA integrity_check')!.integrity_check, 'ok');
  } finally { db.close(); }
});
