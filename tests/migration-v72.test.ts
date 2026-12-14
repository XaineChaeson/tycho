// Guards v71 in-flight work, accepted choices, registration identity and both sides of the migration commit.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { applyV71Migration } from '../service/migrate-v71.ts';
import { applyV72Migration } from '../service/migrate-v72.ts';
import { Db, verifySnapshot } from '../service/db.ts';
import { restoreBackup } from '../service/restore.ts';
import { openLedger } from '../service/ledger.ts';

const snapshot = ' { "machine_uid": "old", "brief": "原文🌒", "unknown": [1, 2] }\n';
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v72-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  using c = new DatabaseSync(path);
  c.exec(readFileSync(new URL('./fixtures/ledger/schema-v71.sql',import.meta.url),'utf8'));
  c.exec(`
    INSERT INTO setting VALUES ('s','now','schema_version','71');
    INSERT INTO project(id,created_at,name) VALUES ('p','now','test');
    INSERT INTO machine(id,uid,created_at,updated_at,host,node_id) VALUES ('same','new','now','now','host','new-node');
    INSERT INTO task(id,created_at,project_id,title,goal,state,created_by,machine_id)
      VALUES ('t','now','p','title','goal','running','user','same');
    INSERT INTO message(id,created_at,at,project_id,channel,external_id,direction,state,text)
      VALUES ('m','now','now','p','console','e','in','processing',' 原话 ');
    INSERT INTO router_context(id,created_at,project_id,marker,state,login_id,credential_ref,session_ref,host_machine_uid)
      VALUES ('c','now','p','mark','open','login','opaque','resume','old');
    INSERT INTO input(id,created_at,task_id,text,actor,state) VALUES ('i','now','t','续写','user','queued');
    INSERT INTO change(id,created_at,at,actor,task_id,action,detail_json) VALUES
      ('a','now','now','user','t','task.model','{"selection":{"executor":"test","model":"old"}}'),
      ('b','now','now','user','t','input.add','{"input_id":"i","worker_model":{"executor":"test","model":"old"}}'),
      ('d','now','now','user','t','task.model','{"selection":null}'),
      ('e','now','now','user',NULL,'message.receive','{"message_id":"m","project_id":"p","router_model":{"model":"old"}}');
  `);
  c.prepare(`INSERT INTO run(id,created_at,task_id,task_revision,login_id,host,state,marker,machine_id,node_id,snapshot_json)
    VALUES ('r','now','t',1,'login','host','running','marker','same','old-node',?)`).run(snapshot);
  return { dir, path, copy:join(dir,'ledger.before-v72.db') };
}

test('v71 → v72 keeps the original active registration, frozen input and exact snapshot bytes', t => {
  const {path,copy,dir} = fixture(t);
  const before = readFileSync(path);
  assert.throws(() => new Db(path,true),/只读/);
  assert.deepEqual(readFileSync(path),before);
  for (let i=0;i<2;i++) new Db(path,false).close();
  assert.equal(verifySnapshot(copy).get('schema_version'),'71');
  const fresh = join(dir,'fresh.db');
  new Db(fresh,false).close();
  using c = new DatabaseSync(path);
  const shape = (file:string) => {
    using db = new DatabaseSync(file);
    return db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  };
  assert.deepEqual(shape(path),shape(fresh));
  assert.equal(c.prepare('pragma user_version').get()!.user_version,0);
  assert.deepEqual(c.prepare('pragma foreign_key_check').all(),[]);
  assert.equal(c.prepare('pragma integrity_check').get()!.integrity_check,'ok');
  assert.equal(c.prepare("SELECT name FROM pragma_table_info('run') ORDER BY cid DESC LIMIT 1").get()!.name,'snapshot_json');
  assert.deepEqual(Object.values(c.prepare('SELECT machine_uid,model_selection_json,model_selection_version,origin_message_id FROM task').get()!),[null,null,2,null]);
  assert.deepEqual(Object.values(c.prepare('SELECT text,state,origin_json,router_model_json,attempt_seq FROM message').get()!),[' 原话 ','processing',null,'{"model":"old"}',0]);
  assert.deepEqual(Object.values(c.prepare('SELECT state,session_ref,login_id,credential_ref,host_machine_uid FROM router_context').get()!),['open','resume','login','opaque','old']);
  assert.deepEqual(Object.values(c.prepare('SELECT node_id,state,login_id,hex(snapshot_json) FROM run').get()!),['old-node','running','login',Buffer.from(snapshot).toString('hex').toUpperCase()]);
  const ledger = openLedger(path);
  try {
    assert.equal(ledger.workerModel('t'),null);
    assert.deepEqual(ledger.workerSelection('t'),{executor:'test',model:'old'});
  } finally { ledger.close(); }
});

for (const point of ['beforeMigrationCommit','afterMigrationCommit'] as const) {
  test('atomic v72 recovery at '+point,t=>{
    const {path,copy} = fixture(t);
    assert.throws(()=>new Db(path,false,{[point]:()=>{throw new Error('fault');}}),/fault/);
    const committed = point==='afterMigrationCommit';
    assert.equal(verifySnapshot(path).get('schema_version'),committed?'72':'71');
    assert.equal(verifySnapshot(copy).get('schema_version'),'71');
    using c = new DatabaseSync(path);
    assert.equal(!!c.prepare("SELECT 1 FROM sqlite_schema WHERE name='desktop_client'").get(),committed);
    assert.equal(!!c.prepare("SELECT 1 FROM pragma_table_info('task') WHERE name='machine_uid'").get(),committed);
    c.close();
    new Db(path,false).close();
    assert.equal(verifySnapshot(path).get('schema_version'),'72');
  });
}

test('restore refuses a pre-upgrade copy over a newer ledger with new writes', t=>{
  const {path,dir,copy} = fixture(t);
  new Db(path,false).close();
  {
    using c = new DatabaseSync(path);
    c.exec("UPDATE task SET title='new write'");
  }
  assert.throws(()=>restoreBackup(dir,copy),/旧版备份/);
  using c = new DatabaseSync(path);
  assert.equal(c.prepare('SELECT title FROM task').get()!.title,'new write');
});

test('only the original folder registration can confirm a legacy task pin', t => {
  const { path } = fixture(t);
  {
    using c = new DatabaseSync(path);
    assert.deepEqual(applyV71Migration(c), { applied:false, fromVersion:71, toVersion:71, superseded:[] });
    assert.throws(() => applyV72Migration(c), /事务/);
    c.exec(`UPDATE task SET source_json='{"pinned":{"kind":"folder","machine_uid":"new"}}'`);
  }
  new Db(path,false).close();
  using c = new DatabaseSync(path);
  assert.equal(c.prepare('SELECT machine_uid FROM task').get()!.machine_uid,'new');
});
