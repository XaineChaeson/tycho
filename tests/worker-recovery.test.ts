// Keep repair consent separate from absence, and SSH consent separate from an arbitrary remote command.
import './guard.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { win32, join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fixture } from './helpers.ts';
import { probeExecutors } from '../node/executors.ts';
import { workerPath, desktopPresent } from '../node/windows-worker.ts';
import { installation } from '../node/executor-install.ts';
import { workerRepairable, workerInstallable, probeEvidence } from '../shared/executor-updates.ts';
import { workerAssist, acceptRequest } from '../node/worker-assist.ts';

test('terminal and service PATH are independent and ChatGPT alone is not Codex Desktop', async()=>{
  const app = 'C:\\Tools\\agy.exe';
  const fresh = {Path:'C:\\Tools'};
  assert.equal(workerPath(app,{},fresh),'refreshed');
  assert.equal(workerPath(app,fresh,fresh),'inherited');
  assert.equal(workerPath(app,{},{}),'fallback');
  assert.equal(await desktopPresent('codex',{LOCALAPPDATA:'C:\\Temp'},p=>String(p).includes('ChatGPT'),()=>false),false);
  assert.deepEqual(probeEvidence({executor:'codex',chatgpt_present:true}),{chatgpt_present:true});
});

test('only a failed version exit at the verified standalone location can request repair', async t => {
  const home = process.platform === 'win32' ? fixture(t,{},false).dir : 'C:\\Users\\Fixture';
  const env = {USERPROFILE:home,LOCALAPPDATA:win32.join(home,'AppData','Local'),SystemRoot:'C:\\Windows'};
  const path = win32.join(env.LOCALAPPDATA,'agy','bin','agy.exe');
  const probe = async (code: number | null, found: string, reason?: 'denied') => {
    const result = await probeExecutors({questions:[{executor:'gemini',command:'agy',version:['--version']}],
      run:async()=>({stdout:'',stderr:'sensitive',path:found,code,reason})});
    const item = result.executors[0]!;
    assert.ok(!JSON.stringify(item).includes('sensitive'));
    item.update_plan = installation(item,env,'win32')?.descriptor;
    item.update_supported = !!item.update_plan;
    return item;
  };
  for (const bad of [await probe(null,path,'denied'), await probe(0,path), await probe(1,'X:\\other.exe'),
    await probe(0xc0000135,path)]) assert.equal(workerRepairable(bad),false);
  assert.equal(probeEvidence(await probe(null,path,'denied')).worker_issue,'denied');
  assert.equal(probeEvidence(await probe(0xc0000135,path)).worker_issue,'runtime');
  if (process.platform !== 'win32') {
    const failed = await probe(1,path);
    assert.equal(workerInstallable(failed),false);
    assert.equal(workerRepairable(failed),true);
    assert.equal(workerRepairable({...failed,installed:true,logged_in:false}),false);
    assert.equal(workerRepairable({...failed,probe_failure:'timeout'}),false);
  }
});

test('pinned helper only confirms an armed action for the original registration and principal', async t => {
  const data = fixture(t,{},false).dir;
  const key = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020','hex'),Buffer.alloc(32,1)]);
  const request = {helper:'helper-node',target:'win-node',project:'fixture',executor:'codex',action:'install' as const,
    fingerprint:'SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=$/,''),expires:Date.now()+60000,attempt:'original-attempt-01',plan:'a'.repeat(64)};
  const policy = {...request,hostKey:key.toString('base64'),address:'fixture.invalid',user:'fixture',port:22};
  writeFileSync(join(data,'worker-assist.json'),JSON.stringify(policy));
  const target = {dir:data,node:request.target,principal:()=> 'test-user'};
  let calls = 0;
  const helper = {...target,node:request.helper,run:async (args:string[])=>{
    calls++;
    assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('BatchMode=yes'));
    const match = /^tycho node worker-request ([a-f0-9]{64})$/.exec(args.at(-1)!);
    assert.ok(match);
    assert.throws(()=>acceptRequest({...target,principal:()=> 'another'},match[1]!));
    assert.throws(()=>acceptRequest({...target,node:'changed'},match[1]!));
    acceptRequest(target,match[1]!);
    assert.throws(()=>acceptRequest(target,match[1]!));
  }};
  await workerAssist(target,'prepare',request);
  await assert.rejects(workerAssist(helper,'trigger',{...request,fingerprint:'changed'}));
  await assert.rejects(workerAssist(helper,'trigger',{...request,action:'repair'}));
  await assert.rejects(workerAssist(helper,'trigger',{...request,expires:1}));
  await assert.rejects(workerAssist({...helper,run:async()=>{throw Error('private detail')}},'trigger',request),/SSH/);
  await assert.rejects(workerAssist(target,'consume',request));
  await workerAssist(helper,'trigger',request);
  await workerAssist(target,'consume',request);
  await assert.rejects(workerAssist(target,'consume',request));
  assert.equal(calls,1);
});

import { executorAttempts } from '../node/executor-attempts.ts';
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';

test('a completed update that breaks the CLI releases its claim for separately approved repair',async t=>{
  const dataDir = fixture(t,{},false).dir;
  const home = process.platform==='win32' ? dataDir : 'C:\\Users\\Fixture';
  const env = {USERPROFILE:home,LOCALAPPDATA:win32.join(home,'AppData','Local'),SystemRoot:'C:\\Windows'};
  const path = win32.join(env.LOCALAPPDATA,'agy','bin','agy.exe');
  const old: NodeExecutorStatus = {executor:'gemini',installed:true,logged_in:true,path,version:'1.0.0'};
  const plan = installation(old,env,'win32')!.descriptor;
  const broken: NodeExecutorStatus = {executor:'gemini',installed:false,logged_in:null,version:null,probe_failure:'version',worker_issue:'exit'};
  let writes = 0;
  const probe = async()=>({at:new Date().toISOString(),executors:[writes ? broken : old]});
  const nodeId='fixture-node-001';
  const worker = executorAttempts({dataDir,nodeId,report:()=>null,probe,env:async()=>env,occupants:async()=>[],
    runtime:{platform:'win32',run:async()=>{writes++;return {stdout:'',stderr:'',code:1};}}});
  const reply = await worker.execute({id:'fixture',node_id:nodeId,executor:'gemini',kind:'apply_executor_update',
    attempt_id:'00000000000000000000000001-1',plan_key:plan.key,before_version:old.version});
  assert.equal(reply.ok,false);
  assert.ok(!reply.pending);
  assert.equal(worker.blocking('gemini'),undefined);
  assert.equal(writes,1);
});
