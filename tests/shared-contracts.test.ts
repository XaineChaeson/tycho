// Guards fail-closed capability lookup, input narrowing and v7 reports with absent or unknown fields.
import './guard.ts';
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
