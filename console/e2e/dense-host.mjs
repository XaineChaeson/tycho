// Dense, isolated host for comparing real API responses and production console builds.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
const root = resolve(process.argv[2]);
const load = file => import(pathToFileURL(join(root, file)));
await load('tests/guard.ts');
const { stage, signIn, LOGIN } = await load('tests/stage.ts');
const cleanup = [];
const fixture = stage({ after: fn => cleanup.push(fn) }, { own: LOGIN });
const service = await fixture.start({ consoleDir: join(root, 'console/dist'), dispatchIntervalMs: 600000,
  watchIntervalMs: 600000, outboxIntervalMs: 600000 });
const { ledger, machines } = service;
const api = await signIn(service);
const actor = { actor: 'owner' };
const project = name => ledger.createProject({ name, logins: [LOGIN.id] }, actor);
const dispatch = project('工程交付'), team = project('项目协作'), history = project('历史复核');
const ids=[];
const historyIds = [], runIds = [];
const db = new DatabaseSync(join(fixture.dataDir, 'ledger.db'));
function task(projectId, title, run) {
  const t = ledger.createTask({projectId, title, goal:'核对执行结果与交付范围'}, actor);
  ledger.queueTask(t.id, actor);
  if (run) {
    const machine = machines.get(LOGIN.machine);
    const r = ledger.createRun(t.id, {login:LOGIN, machine, expectedRevision:t.revision,
      snapshot:{executor:LOGIN.executor, machine_uid:machine.uid, tier:'standard', timeout_ms:60000}}, actor);
    ledger.markRunRunning(r.id);
    ledger.settleRun(r.id, 0, {status:'done',summary:'交付报告已就绪', artifacts:[]});
    runIds.push(r.id);
  }
  return t.id;
}
ledger.transaction(() => {
  for(let i=0;i<8;i++) ledger.createLead(team, {name:'交付组'+i, charter:'复核交付'},actor);
  for(let i=0;i<36;i++) task(team,'团队协作 '+i,false);
  for(let i=1199;i>=0;i--) ids[i]=task(dispatch,'验收 '+String(i).padStart(4,'0')+' · 核对项目目录和部署结果 '+(i%3?'':'LongUnbrokenDeliveryIdentifierForRegressionTests'), i===1199);
  for(const n of [1,30,100,450]) historyIds.push(task(history,'项目交接与复盘 '+n,true));
  for (const id of [team,dispatch,history]) {
    for (let turn; (turn=ledger.takeNextTurn(id));)
      for (const msg of [turn.message,...turn.attached]) ledger.finishMessage(msg.id,'processed');
  }
});
const iso = n => new Date(n).toISOString();
const now = Date.now();
db.exec('BEGIN');
const shared=db.prepare('PRAGMA table_info(run)').all().map(c=>c.name).filter(n=>!['id','task_id'].includes(n));
const clone=db.prepare('INSERT INTO run(id,task_id,'+shared+') SELECT ?,?,'+shared+' FROM run WHERE id=?');
for(let i=0;i<366;i++){
 const id='D'+String(i).padStart(25,'0');
 clone.run(id,ids[i],runIds[0]);
 db.prepare("UPDATE task SET state='ready' WHERE id=?").run(ids[i]);
 runIds.push(id);
}
const clock = db.prepare('UPDATE run SET created_at=?, started_at=?, ended_at=? WHERE id=?');
for (let i=0;i<367;i++){
  const t=now-(i+1)*6500;
  clock.run(iso(t-75000),iso(t-60000),iso(t),i===0?runIds[0]:runIds[i+4]);
}
const fields=db.prepare('PRAGMA table_info(run)').all().map(c=>c.name).filter(n=>!['id','created_at','started_at','ended_at'].includes(n));
const duplicate=db.prepare('INSERT INTO run(id,created_at,started_at,ended_at,'+fields+') SELECT ?,?,?,?,'+fields+' FROM run WHERE id=?');
for(const [k,n] of [1,30,100,450].entries()) for(let j=1;j<n;j++){
  const t=now-j*90000;
  duplicate.run(('H'+k+String(j).padStart(24,'0')),iso(t-60000),iso(t-55000),iso(t),runIds[1+k]);
}
db.exec('COMMIT');
db.close();
assert.equal((await api.post('/api/pause',{paused:true})).status,200);
const paths=['/api/tasks?top=1','/api/projects/'+team+'/leads',...historyIds.map(id=>'/api/tasks/'+id)];
const listing=await (await api.get(paths[0])).json();
const rows=listing.tasks.filter(t=>t.project_id===dispatch);
console.error('density', rows.length, rows.filter(t=>t.run_spans?.length).length, rows[0]?.state);
assert.equal(rows.length,1200);
assert.equal(rows.filter(t=>t.run_spans?.length).length,367);
for(const path of paths.slice(1)){
  const data=await (await api.get(path)).json();
  console.error('count',data.leads?.length??data.runs?.length);
}
if(process.send) {
  process.send({base:api.base,cookie:api.cookie,dispatch,team,historyIds,paths});
  await new Promise(resolve=>process.once('message',resolve));
} 
for(const fn of cleanup.reverse())await fn();
