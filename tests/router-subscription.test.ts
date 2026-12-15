// Protect an explicit subscription choice across reloads, changed grants, stale identities
// and incompatible target models. A physical pin and a group with no member must stay put.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, NODES_TUNED, USER, writeTokenFile } from './helpers.ts';
import { projectRouterCandidates, subscriptionChoices, validateProjectRouter } from '../service/router-accounts.ts';
import { consoleApp } from './console-helpers.ts';
import { createNodes } from '../service/nodes.ts';
import { createLogins } from '../service/logins.ts';
import { ADAPTERS } from '../adapters/all.ts';
import type { RouterCandidate } from '../shared/router-candidates.ts';
import { routerScopeChoice, routerTargetReader } from '../service/router-target-reader.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';

test('seven endpoints, one subscription choice, one authorized login on the chosen machine', t => {
  const f = fixture(t, {}, false);
  const { ledger, projectId } = f;
  const identity = { quotaOwner: 'fixture-subscription', accountLabel: 'reader@e***.test' };
  const names = ['host-a', 'workstation-b', 'east', 'west', 'north', 'south', 'desk'];
  const ids = names.map(id => {
    ledger.joinMachine({ id, nodeId: id, host: id, platform: 'linux', local: id === 'host-a',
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
  const place = { placement_mode: 'machine' as const, placement_machines: ['workstation-b'] };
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
  ledger.setProjectPlacement(projectId, { placement_mode:'machine', placement_machines:['east', 'workstation-b'] }, USER);
  ledger.setProjectLogins(projectId, [ids[0]!, ids[1]!], USER);
  assert.equal(next().account_id, ids[1]);
  report.executors[0]!.logged_in = null;
  assert.equal(next().account_id, ids[1], 'a verified identity works without a dedicated login-status command');
  report.executors[0]!.logged_in = false;
  assert.equal(next().account_id, null);
  report.executors[0]!.logged_in = true;
  report.executors[0]!.identity = {...identity, quotaOwner:'different-live-owner'};
  assert.equal(next().account_id, null);
  report.executors[0]!.identity = identity;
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

test('a missing managed credential cannot mask a usable peer and disjoint routes or weak labels never match', t => {
  const {ledger, projectId} = fixture(t, {}, false);
  const identity = {quotaOwner:'fixture-owner', accountLabel:'same label', routeLabel:'verified'};
  const ids = ['missing', 'ready', 'other-route', 'label-only', 'worker'];
  for (const id of ids) {
    ledger.putAccount({id, name:id, executor:id === 'worker' ? 'dsh' : 'gemini', tiers:{}}, USER, 'fixture-' + id);
    ledger.noteIdentity(id, id === 'label-only' ? {accountLabel:identity.accountLabel}
      : id === 'other-route' ? {...identity, routeLabel:'other'} : identity);
  }
  const list = () => ledger.listAccounts().map(login => ({...login, credential:login.id === 'missing' ? 'missing' as const : 'set' as const}));
  const store = {list, get:(id:string) => list().find(login => login.id === id)};
  const candidates = projectRouterCandidates(ledger, store, projectId);
  assert.equal(candidates.filter(row => row.subscription).length, 2);
  const ref = candidates.find(row => row.subscription && row.name.endsWith('verified'))!.id;
  const read = routerTargetReader(ledger, store, {reportedExecutors:() => ({at:new Date().toISOString(),
    executors:[{executor:'gemini', installed:true, logged_in:true, version:null}]})});
  const target = () => read(projectId, null, {account:ref, tier:'', source:'global'});
  assert.equal(target().account_id, 'ready');
  ledger.setProjectLogins(projectId, ids.filter(id => id !== 'ready'), USER);
  assert.ok(target().problem);
  assert.equal(target().account_id, null);
});

test('a gateway fingerprint already binds the endpoint and credential, independent of its local alias', t => {
  const {ledger, projectId} = fixture(t, {}, false);
  for (const [id, routeLabel] of [['one','alias-one'], ['two','alias-two']] as const) {
    ledger.putAccount({id, name:id, executor:'gemini', tiers:{}}, USER, 'fixture-' + id);
    ledger.noteIdentity(id, {quotaOwner:'gateway-v2:' + 'f'.repeat(64), routeLabel});
  }
  const store = {list:() => ledger.listAccounts(), get:(id:string) => ledger.getAccount(id)};
  assert.equal(projectRouterCandidates(ledger, store, projectId).filter(row => row.subscription).length, 1);
});

test('the account chooser exposes only confirmed members, never a masked label, shared tenant or email alone', t => {
  const { ledger, projectId } = fixture(t, {}, false);
  const org = '4aed9333-b6d6-47be-b19d-84611765de02';
  const owner = 'v1:' + 'f'.repeat(64);
  const add = (id: string, executor: string, identity: import('../shared/logins.ts').ExecutorIdentity) => {
    ledger.putAccount({ id, name: id, executor, tiers: {} }, USER, 'fixture-' + id);
    ledger.noteIdentity(id, { accountLabel: 'same@a***.test', ...identity });
  };
  add('one', 'codex', { quotaOwner: owner, planLabel: 'Plus' });
  add('two', 'codex', { quotaOwner: owner, planLabel: 'Pro' });
  add('other-tenant', 'codex', { quotaOwner: owner, organizationId: org, planLabel: 'Team' });
  add('team', 'codex', { quotaOwner: owner, planLabel: 'Team' });
  add('unknown', 'codex', { quotaOwner: owner });
  add('personal', 'claude', { organizationId: org, planLabel: 'Pro' });
  add('second-person', 'claude', { organizationId: org, planLabel: 'Pro' });
  add('org-only', 'claude', { organizationId: org });
  add('unverified', 'claude', {});
  add('gateway', 'gemini', { quotaOwner: owner });
  const store = { list: () => ledger.listAccounts(), get: (id: string) => ledger.getAccount(id) };
  const candidates = () => projectRouterCandidates(ledger, store, projectId);
  const subscriptions = () => candidates().filter(c => c.subscription);
  const groups = [['one', 'two'], ['other-tenant'], ['gateway']];
  assert.deepEqual(subscriptions().map(group => group.member_ids), groups);
  assert.deepEqual(subscriptionChoices(ledger).map(group => group.member_ids), groups);
  assert.notEqual(subscriptions()[0]!.name, subscriptions()[1]!.name);
  const chosen = subscriptions()[0]!.id;
  ledger.setProjectLogins(projectId, ['two'], USER);
  assert.deepEqual(subscriptions().map(group => group.member_ids), [['two']]);
  assert.equal(subscriptions()[0]!.id, chosen);
  const denied = candidates().find(c => c.id === 'one')!;
  assert.ok(denied.blocked_reason);
  assert.equal(denied.reason, denied.blocked_reason);
  assert.throws(() => validateProjectRouter(ledger, store, projectId, 'one'), /项目/);
  assert.throws(() => ledger.createLead(projectId, { name: '资料', charter: '整理', router_account: 'one' }, USER), /项目/);
  const read = routerTargetReader(ledger, store);
  assert.match(read(projectId, null, { account: 'one', source: 'project', tier: '' }).problem ?? '', /项目/);
  ledger.noteIdentity('two', { planLabel: 'Team' });
  assert.throws(() => validateProjectRouter(ledger, store, projectId, chosen), /项目/);
  assert.equal(read(projectId, null, { account: chosen, source: 'project', tier: '' }).account_id, null);
});

test('a stale report or a machine outside the project cannot take a subscription turn, even with matching cached identities', t => {
  const { ledger, projectId } = fixture(t, {}, false);
  const identity = { quotaOwner: 'fixture-owner' };
  const reports = new Map<string, NodeExecutorReport>();
  const ids = ['old', 'ready'].map(id => {
    const machine = ledger.joinMachine({ id, nodeId: id, host: id, platform: 'linux', tokenHash: id, ephemeral: false, source: null }, USER);
    ledger.putMachineLogin({ machine: id, executor: 'gemini', tiers: {} }, USER);
    ledger.noteMachineIdentity(ledger.getMachineLogin(id, 'gemini')!.id, identity);
    reports.set(id, { at: id === 'old' ? '2000-01-01T00:00:00Z' : new Date().toISOString(),
      executors: [{ executor: 'gemini', installed: true, logged_in: true, version: null, identity }] });
    return machine.uid;
  });
  const store = { list: () => ledger.listMachineLogins(), get: (id: string) => ledger.getMachineLoginById(id) };
  const nodes = { connected: () => true, supportsLeadTurns: () => true, reportedExecutors: (id: string) => reports.get(id)! };
  const account = projectRouterCandidates(ledger, store, projectId).find(c => c.subscription)!.id;
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ids }, USER);
  const read = routerTargetReader(ledger, store, nodes);
  const target = () => read(projectId, null, { account, source: 'project', tier: '' });
  assert.equal(target().machineId, 'ready');
  assert.equal(target().account_id, ledger.getMachineLogin('ready', 'gemini')!.id);
  ledger.setProjectMachines(projectId, ids.slice(0, 1), USER);
  assert.ok(target().problem);
  assert.equal(target().account_id, null);
  reports.get('old')!.at = new Date().toISOString();
  assert.equal(target().account_id, ledger.getMachineLogin('old', 'gemini')!.id);
  const get = ledger.getMachine;
  const restricted = t.mock.method(ledger, 'getMachine', (id: string) => {
    const machine = get(id);
    return machine && {...machine, scope:{project_id:projectId, executors:['claude']}};
  });
  assert.equal(target().account_id, null);
  assert.match(target().problem ?? '', /不允许使用所选执行器/);
  restricted.mock.restore();
  reports.get('old')!.executors[0]!.identity = { quotaOwner: 'unexpected' };
  assert.ok(target().problem);
  assert.equal(target().account_id, null);
});

test('an explicit remote login cannot be moved to the Host by offline fallback', t => {
  const { ledger, projectId } = fixture(t, {}, false);
  const machine = ledger.joinMachine({ id: 'away', nodeId: 'away', host: 'away', platform: 'linux',
    tokenHash: 'fixture', ephemeral: false, source: null }, USER);
  ledger.putMachineLogin({ machine: machine.id, executor: 'gemini', tiers: {} }, USER);
  const account = ledger.getMachineLogin(machine.id, 'gemini')!.id;
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: [machine.uid], offline_policy: 'fallback_host' }, USER);
  ledger.setProjectRouter(projectId, account, null, USER);
  const store = { list: () => ledger.listMachineLogins(), get: (id: string) => ledger.getMachineLoginById(id) };
  const target = routerTargetReader(ledger, store)(projectId, null, { account, tier: '', source: 'project' });
  assert.equal(target.mode, 'queue');
  assert.match(target.problem ?? '', /离线/);
});

test('machine and project reads separate cached membership from what a new report proves for both scopes', async t => {
  const f = fixture(t);
  const {ledger, projectId} = f;
  const nodes = createNodes({...NODES_TUNED, ledger, log:()=>{}});
  const facts = {node_id:'aeaf000011112222', name:'workstation', hostname:'workstation', platform:'test'};
  const machine = nodes.approve(nodes.register(facts).code, USER)!;
  const abort = new AbortController();
  const held = nodes.poll(machine.id, {facts, runs:[], capabilities:{lead_turns:true}}, abort.signal);
  t.after(async () => { abort.abort(); await held; });
  const {get, send, accounts, settings} = await consoleApp(t, {f,nodes});
  const read = routerTargetReader(ledger, createLogins({ledger,accounts,executors:ADAPTERS}), nodes);
  const projectPath = '/api/projects/' + projectId;
  const project = async () => (await (await get(projectPath)).json() as {
    project:{router_candidates:RouterCandidate[]; effective_runtime:ReturnType<typeof read>}
  }).project;
  const machines = async () => {
    type Report = {fresh:boolean; executors:{subscription_id?:string;logged_in:boolean}[]};
    const response = await (await get('/api/machines')).json() as {machines:{
      id:string; node:{executors:Report}; logins:{id:string; configured:boolean; usable_here:boolean; can_route:boolean}[]
    }[]};
    const row = response.machines.find(m => m.id === machine.id)!;
    assert.ok(!JSON.stringify(row).includes('quotaOwner'));
    return row;
  };
  const identity = {quotaOwner:'v1:'+'1'.repeat(64)};
  const report = (patch:Partial<NodeExecutorReport['executors'][number]>, at = new Date().toISOString()) =>
    assert.ok(nodes.noteExecutors(machine.id,{at,executors:[{executor:'claude',installed:true,logged_in:true,version:'2.1.0',...patch}]}));
  ledger.noteMachineIdentity(f.login.login.id, identity);
  ledger.putMachineLogin({machine:machine.id, executor:'claude', tiers:{}}, USER);
  report({identity}, new Date(0).toISOString());
  const local = ledger.getMachineLogin(machine.id, 'claude')!.id;
  const groups = async () => (await project()).router_candidates.filter(c => c.subscription);
  const [group, duplicate] = await groups();
  assert.ok(group && !duplicate);
  assert.deepEqual(new Set(group.member_ids), new Set([local, f.login.login.id]));
  settings.set('router.account', group.id, USER);
  const placement = {placement_mode:'machine' as const, placement_machines:[machine.uid]};
  const lead = ledger.createLead(projectId, {name:'build', charter:'scope', ...placement}, USER);
  const save = async (account:string | null) => {
    assert.equal((await send('PUT', projectPath, {...placement, router:{account, tier:null}})).status, 200);
    assert.equal((await send('PUT', projectPath+'/leads/'+lead.id, {router_account:account})).status, 200);
    assert.equal(ledger.getProject(projectId).router_account, account);
    assert.equal(ledger.findLead(lead.id)?.router_account, account);
  };
  const check = async (account:string | null) => {
    const view = (await project()).effective_runtime;
    for (const target of [view, ...[null,lead.id].map(id => read(projectId,id,routerScopeChoice(ledger,projectId,id)))]) {
      assert.equal(target.machineUid, machine.uid);
      assert.equal(target.account_id, account);
      assert.equal(!!target.problem, account === null);
      assert.equal(target.substituted, null);
    }
  };
  await save(group.id);
  await check(null);
  const stale = (await machines()).node.executors;
  report({});
  const unknown = await machines();
  assert.ok(unknown.logins.some(l => l.id === local && l.configured && l.usable_here && l.can_route));
  assert.equal(unknown.node.executors.executors[0]!.logged_in, true);
  assert.equal(unknown.node.executors.executors[0]!.subscription_id, undefined);
  assert.ok((await groups())[0]!.member_ids?.includes(local));
  await check(null);
  await save(null);
  await check(null);
  report({identity,error:'probe failed'});
  assert.equal((await machines()).node.executors.executors[0]!.subscription_id, undefined);
  assert.equal(stale.executors[0]!.subscription_id, undefined);
  assert.equal(stale.fresh, false);
  assert.equal(unknown.node.executors.fresh, true);
  await check(null);
  report({identity});
  assert.equal((await machines()).node.executors.executors[0]!.subscription_id, group.id);
  await check(local);
  report({identity:{quotaOwner:'v1:'+'2'.repeat(64)}});
  const wrong = (await machines()).node.executors.executors[0]!.subscription_id;
  assert.ok(wrong && wrong !== group.id);
  await check(null);
  await save(group.id);
  await check(null);
  report({identity});
  await check(local);
  report({});
  await save(local);
  await check(local);
  assert.equal((await send('PUT',projectPath,{placement_machines:[ledger.getMachine('h1')!.uid]})).status,400);
  await check(local);

  writeTokenFile(f.dir,'t1','synthetic-only');
  ledger.noteIdentity('t1',identity);
  await save(group.id);
  assert.deepEqual((await groups())[0]!.machine_refs, []);
  await check('t1');
  report({credential:{adopted:false}});
  await check(null);
  report({identity,credential:{adopted:false}});
  await check(local);
  ledger.setProjectLogins(projectId,['t1'],USER);
  await check(null);
  report({logged_in:false,credential:{adopted:true}});
  await check('t1');
});
