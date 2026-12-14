// Guards fail-closed capability lookup, input narrowing and v7 reports with absent or unknown fields.
import './guard.ts';
import { fixture, USER } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registry, registerTestAdapter } from '../adapters/registry.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { capabilities } from './fixtures/fake-adapter/capabilities.ts';
import { remoteLeadAccess } from '../shared/adapter-capabilities.ts';
import { NODE_PROTOCOL, type NodeExecutorStatus } from '../shared/node-protocol.ts';
import { classifyBlockingLayer, type BlockingSignals } from '../shared/dispatch-diagnostics.ts';
import { isReplacementApply } from '../shared/machine-replacement.ts';

test('test registrations cannot overwrite builtins, and role flags alone grant no driver or access',()=>{
  const fake = {...ADAPTERS.dsh!,capabilities};
  assert.throws(()=>registerTestAdapter('dsh',fake));
  const remove = registerTestAdapter('fixture',fake);
  try {
    assert.equal(registry.supports('fixture','worker'),true);
    for(const id of ['fixture','constructor','__proto__','dsh','absent']){
      assert.equal(registry.supports(id,'lead'),false);
      assert.equal(registry.supports(id,'sideAsk'),false);
      assert.equal(remoteLeadAccess(registry.capabilitiesOf(id),'owner','controller',true),null);
    }
    assert.equal(registry.isolationOf('constructor').supported,false);
    assert.equal(registry.isolationOf('fixture').supported,false);
  } finally {remove();}
  assert.equal(registry.get('fixture'),undefined);
});

test('unknown v7 fields cannot authorize repair or impersonate known missing commands',()=>{
  assert.equal(NODE_PROTOCOL,7);
  const old: NodeExecutorStatus = {executor:'fixture', installed:false, version:null, logged_in:null};
  const report = {...old, future_repair:true};
  assert.equal(classifyBlockingLayer({probe_failure:'future'} as unknown as BlockingSignals),'unknown');
  assert.equal(classifyBlockingLayer({executor_installed:report.installed,logged_in:report.logged_in}),'unknown');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/contracts/contract-examples.json',import.meta.url),'utf8'));
  const cases: {signals:BlockingSignals; expect_layer:string}[] =
    fixture.suites.diagnostics_repair_and_recovery.find((c:{id:string})=>c.id.startsWith('M-05')).cases;
  for(const c of cases) assert.equal(classifyBlockingLayer(c.signals),c.expect_layer);
});

test('apply accepts only the opaque plan and operation references',()=>{
  const request = {plan_id:'plan',idempotency_key:'key'};
  assert.ok(isReplacementApply(request));
  assert.equal(isReplacementApply({...request,override_decision:{retire_old:true}}),false);
  assert.equal(isReplacementApply({plan_id:'plan'}),false);
});

test('a reused name never changes the pin on an ordinary edit or dispatch', t=>{
  const f = fixture(t);
  const {id} = f.ledger.createTask({projectId:f.projectId,title:'登记核实',goal:'核实',machineId:f.login.machine.id},USER);
  assert.equal(f.ledger.getTask(id).machine_uid,f.ledger.getMachine(f.login.machine.id)!.uid);
  for(const uid of [null,'previous']){
    if(uid===null) f.force('UPDATE task SET machine_uid=NULL WHERE id=?',id);
    else f.force('UPDATE task SET machine_uid=? WHERE id=?',uid,id);
    f.ledger.updateTask(id,{title:'改标题',machineId:f.login.machine.id},USER);
    assert.equal(f.ledger.getTask(id).machine_uid,uid);
    if (f.ledger.getTask(id).state==='draft') f.ledger.queueTask(id,USER);
    assert.throws(()=>f.ledger.createRun(id,f.login,USER),/登记/);
    assert.equal(f.ledger.listRuns(id).length,0);
  }
  f.ledger.updateTask(id,{machineId:null},USER);
  assert.equal(f.ledger.getTask(id).machine_uid,null);
});

test('host stores keep device keys private, revocation permanent and repair disabled without evidence',t=>{
  const f = fixture(t);
  f.force("INSERT INTO desktop_client(install_id,host_id,public_key,name,platform,created_at) VALUES('i','host','sample','label','test','now')");
  const row = f.ledger.desktopStore.get('host','i')!;
  assert.equal(row.execution_opt_in,false);
  assert.equal(row.machine_uid,null);
  assert.equal(Object.hasOwn(row,'public_key'),false);
  assert.equal(f.ledger.desktopStore.get('other','i'),undefined);
  f.force("UPDATE desktop_client SET revoked_at='end' WHERE install_id='i'");
  assert.throws(()=>f.force("UPDATE desktop_client SET revoked_at=NULL WHERE install_id='i'"),/DEVICE_REVOKED/);
  f.force(`INSERT INTO machine_replacement_plan(plan_id,actor_id,scope_hash,decision_json,decision_hash,state_fingerprint,created_at,expires_at)
    VALUES('plan','actor','scope','{}','digest','state','start','end')`);
  assert.equal(f.ledger.replacementStore.get('other','scope','plan'),undefined);
  assert.equal(f.ledger.replacementStore.get('actor','other','plan'),undefined);
  assert.equal(f.ledger.replacementStore.get('actor','scope','plan')!.decision_hash,'digest');
  assert.equal(f.ledger.repairStore.pending(f.newTask().id),undefined);
});
