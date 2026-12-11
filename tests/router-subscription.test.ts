// Protect an explicit subscription choice across reloads, changed grants, stale identities
// and incompatible target models. A physical pin and a group with no member must stay put.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, USER } from './helpers.ts';
import { projectRouterCandidates, validateProjectRouter } from '../service/router-accounts.ts';
import { routerTargetReader } from '../service/router-target-reader.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';

test('seven endpoints, one subscription choice, one authorized login on the chosen machine', t => {
  const f = fixture(t, {}, false);
  const { ledger, projectId } = f;
  const identity = { quotaOwner: 'fixture-subscription', accountLabel: 'reader@e***.test' };
  const names = ['kr', 'xaineubuntu', 'east', 'west', 'north', 'south', 'desk'];
  const ids = names.map(id => {
    ledger.joinMachine({ id, nodeId: id, host: id, platform: 'linux', local: id === 'kr',
      tokenHash: 'fixture-' + id, ephemeral: false, source: null }, USER);
    ledger.putMachineLogin({ machine: id, executor: 'gemini', tiers: { standard: {kind:'content', text:'{"model":"fixture-model"}'} } }, USER);
    const login = ledger.getMachineLogin(id, 'gemini')!;
    ledger.noteIdentity(login.id, identity);
    return login.id;
  });
  const store = { list: () => ledger.listMachineLogins(), get: (id: string) => ledger.getMachineLoginById(id) };
  const report: NodeExecutorReport = { at: new Date().toISOString(), executors: [{ executor:'gemini', installed:true,
    version:null, logged_in:true, identity, models:{ list:[{ id:'fixture-model' }] } }] };
  const nodes = { connected: () => true, supportsLeadTurns: () => true, reportedExecutors: () => report };
  const ref = projectRouterCandidates(ledger, store, projectId).find(row => row.id.startsWith('subscription:'))?.id;
  assert.ok(ref, 'a verified subscription can be selected independently of its endpoints');
  const place = { placement_mode: 'machine' as const, placement_machines: ['xaineubuntu'] };
  ledger.setProjectPlacement(projectId, place, USER);
  validateProjectRouter(ledger, store, projectId, ref);
  ledger.setProjectRouter(projectId, ref, 'standard', USER);
  const lead = ledger.createLead(projectId, { name:'负责资料', charter:'整理资料', ...place, router_account:ref }, USER);
  const reopened = f.open({});
  assert.equal(reopened.getProject(projectId).router_account, ref);
  assert.equal(reopened.findLead(lead.id)?.router_account, ref);
  const read = routerTargetReader(reopened, store, nodes);
  for (const source of ['global','project','lead'] as const) {
    const next = read(projectId, source === 'lead' ? lead.id : null, {account:ref, tier:'standard', source});
    assert.equal(next.problem, null);
    assert.equal(next.account_id, ids[1]);
  }
  const choice = {account:ref, tier:'standard', source:'project'} as const;
  const next = () => read(projectId, null, choice);
  ledger.setProjectPlacement(projectId, { placement_mode:'host' }, USER);
  assert.equal(next().account_id, ids[0]);
  ledger.setProjectPlacement(projectId, place, USER);
  ledger.setProjectLogins(projectId, [ids[0]!], USER);
  assert.ok(next().problem);
  ledger.setProjectLogins(projectId, ids, USER);
  ledger.noteIdentity(ids[1]!, {quotaOwner:null, accountLabel:identity.accountLabel});
  assert.ok(next().problem);
  ledger.noteIdentity(ids[1]!, identity);
  report.executors[0]!.models!.list = [{id:'other'}];
  assert.ok(next().problem);
  report.executors[0]!.models!.list = [{id:'fixture-model'}];
  ledger.setProjectRouter(projectId, ids[0]!, 'standard', USER);
  assert.match(read(projectId, null, {...choice, account:ids[0]!}).problem ?? '', /显式绑定/);
});
