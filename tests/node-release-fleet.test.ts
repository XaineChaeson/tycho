// Verify actual supervised exit 75 and hard machine pins across a two-node release drain.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeRecord } from '../cli/record.ts';
import { consoleSession, serviceState } from '../cli/service-client.ts';
import { runningClient } from '../node/cli.ts';
import { factsOf, identityOf, requestClientStop, writeToken } from '../node/client.ts';
import { openLedger } from '../service/ledger.ts';
import { createNodes } from '../service/nodes.ts';
import { endChild, ownProcess, realApp, serviceEnv } from './cli-helpers.ts';
import { installVersion, liveStage, oldUp, ownUnit } from './cli-release-live-fixture.ts';
import { claudeTier, NODES_TUNED, seed, signedInEverywhere, testCredentialRef, USER, writeTokenFile } from './helpers.ts';
import { options, tableReadable, until } from './node-run-fixture.ts';

test('两台受管节点硬绑 3+2 任务，自动和手动换版后各启动一次', options, async t => {
  if (!await tableReadable()) return t.skip('进程表不可读');
  const live = liveStage(t);
  const { s, prefix, source } = live;
  const from = '1.7.0', target = '1.7.1';
  const git = process.env.PATH!.split(delimiter).find(dir => existsSync(join(dir, process.platform === 'win32' ? 'git.exe' : 'git')));
  assert.ok(git);
  const mutate = (root: string) => {
    const entry = join(root, 'service/main.ts');
    const plan = JSON.stringify({argv:[process.execPath, join(import.meta.dirname,'fake-executor.mjs')], env:{}});
    const original = readFileSync(entry,'utf8');
    const injected = original.replace('const service = await startService({ dataDir: dataDirFromEnv(),',
      `process.env.PATH += ${JSON.stringify(delimiter + git)};
      const service = await startService({ dataDir: dataDirFromEnv(), dispatchIntervalMs: 30, watchIntervalMs: 50,
        reportedExecutors: () => (${JSON.stringify(signedInEverywhere(['claude'])())}),
        adapters: { claude: { ...ADAPTERS.claude, launch: () => (${plan}), resume: () => (${plan}),
          credentialCheck: undefined, listModels: undefined, quotaRead: undefined } },`);
    assert.notEqual(injected, original);
    writeFileSync(entry, injected);
  };
  assert.equal(await installVersion(live, target, {automatic:false, mutate}), 0, s.text());
  ownUnit(s,prefix);
  seed(s.dataDir, {settings:{'node.pollHoldMs':5000}});
  const file = join(s.dataDir,'ledger.db');
  const ledger = openLedger(file);
  const hub = createNodes({ ledger, ...NODES_TUNED });
  const fleet = ['east','west'].map((id, index) => {
    const data = join(s.dir,id);
    const home = join(s.dir,id+'-install');
    const identity = identityOf(data);
    const request = hub.register(factsOf(identity,id));
    const machine = hub.approve(request.code,USER)!;
    const admitted = hub.claim(request.secret);
    assert.equal(admitted.state,'approved');
    writeToken(identity,admitted.token);
    const old = realApp(join(home,'versions',from),from,{source});
    realApp(join(home,'versions',target),target,{source});
    writeFileSync(join(home,'current'),from);
    writeRecord(home,{files:[],paths:[],autostart:{host:{dataDir:join(home,'host')}}});
    writeTokenFile(s.dataDir,id,'test-token');
    ledger.putAccount({id,name:id,executor:'claude',tiers:{standard:claudeTier('stub')}},USER,testCredentialRef(id));
    const projectId = ledger.createProject({name:id,logins:[id],machines:[machine.uid]},USER);
    const tasks = Array.from({length:3-index},(_,i)=>{
      const row = ledger.createTask({projectId,title:id+i,goal:'一次',loginId:id,machineId:machine.id,machineUid:machine.uid},USER);
      ledger.queueTask(row.id,USER);
      return row.id;
    });
    return { machine, data, home, old, tasks, log:'', pid:0 };
  });
  ledger.close();
  await oldUp(t,prefix,s.dataDir);
  const state = await serviceState(s.dataDir);
  assert.equal(state.state,'running');
  const session = await consoleSession(s.dataDir,state);
  assert.ok('cookie' in session);
  const origin = 'http://127.0.0.1:'+state.port;
  const headers = {cookie:session.cookie,origin,'content-type':'application/json'};
  using db = new DatabaseSync(file, {readOnly:true});
  db.exec('PRAGMA busy_timeout=5000');
  const rows = () => db.prepare('SELECT task_id,machine_id,state,exit_kind FROM run').all();
  let reads = 0;
  type Row = { id:string; node:{release_check?:string;release?:{version:string;upgrade?:{state:string}}} };
  const read = async (version:string) => {
    const deadline = performance.now()+40000;
    for (;;) {
      reads++;
      const response = await fetch(origin+'/api/machines',{headers});
      assert.equal(response.status,200);
      const {machines} = await response.json() as {machines:Row[]};
      if (fleet.every(m => machines.some(r=>r.id===m.machine.id && r.node.release?.version===version &&
        (version===target || (r.node.release_check && r.node.release.upgrade?.state==='waiting'))))) return machines;
      assert.ok(performance.now()<deadline, JSON.stringify(machines.map(m=>[m.id,m.node.release])));
      await sleep(100);
    }
  };
  try {
    for (const m of fleet) {
      const child = spawn(process.execPath,[join(m.old,'cli/main.ts'),'node','run','--to',origin,'--home-projection','none'],{
        env:serviceEnv(m.home,{TYCHO_DATA:m.data,TYCHO_PREFIX:m.home}),windowsHide:true,stdio:['ignore','pipe','pipe'],
      });
      ownProcess(t,()=>endChild(child));
      child.stdout.on('data', bytes=>{m.log+=bytes;});
      child.stderr.on('data', bytes=>{m.log+=bytes;});
    }
    const old = await read(from);
    assert.equal(rows().length,0);
    assert.equal(db.prepare("SELECT count(*) n FROM task WHERE state='queued'").get()?.n,5);
    for (const m of fleet) m.pid=runningClient(m.data)!.pid;
    const started=performance.now();
    const [auto,manual]=fleet as [typeof fleet[number],typeof fleet[number]];
    writeFileSync(join(auto.home,'current'),target);
    const ticket = old.find(r=>r.id===manual.machine.id)!.node.release_check;
    const check = await fetch(origin+'/api/machines/'+manual.machine.id+'/follow-release',{
      method:'POST',headers,body:JSON.stringify({confirm:true,uid:manual.machine.uid,version:from,target,ticket}),
    });
    assert.equal(check.status,202,await check.text());
    writeFileSync(join(manual.home,'current'),target);
    await read(target);
    const elapsed = performance.now()-started;
    await until(()=>rows().filter(r=>r.state==='ended').length===5,'五轮完成',60000);
    const results=rows();
    assert.equal(results.length,5);
    for (const m of fleet) {
      assert.notEqual(runningClient(m.data)!.pid,m.pid);
      assert.equal(m.log.match(/重新启动客户端/g)?.length,1);
      for (const id of m.tasks) assert.ok(results.some(r=>r.task_id===id && r.machine_id===m.machine.id && r.exit_kind==='completed'));
    }
    assert.equal(db.prepare("SELECT count(*) n FROM change WHERE action='run.settle'").get()?.n,5);
    for (const m of fleet) requestClientStop(identityOf(m.data),runningClient(m.data)!.pid);
    await until(()=>fleet.every(m=>!runningClient(m.data)),'试验节点正常退出');
    t.diagnostic(JSON.stringify({clients:2,queued:5,settled:5,reads,switchMs:Math.round(elapsed)}));
  } catch (error) {
    for (const m of fleet) t.diagnostic(m.log.slice(-850));
    t.diagnostic(JSON.stringify(rows()));
    throw error;
  }
});
