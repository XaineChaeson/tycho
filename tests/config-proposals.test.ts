// Guards approval, atomic rollback, project isolation and machine registration identity.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createConfigProposals } from '../service/config-proposals.ts';
import { openLedger } from '../service/ledger.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { claudeTier, memoryLogins } from './helpers.ts';

function setup(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-cfg-prop-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const ctx = { actor: 'test' };
  const settings = createSettings({ ledger });
  ledger.joinMachine({ id: 'm1', host: 'm1', nodeId: 'n1', tokenHash: 'h1', platform: 'linux', source: null, ephemeral: false }, ctx);
  ledger.putAccount({ id: 'acc-codex', name: 'codex 账号', executor: 'codex', tiers: { standard: claudeTier('/x') } }, ctx, 'cred-1');
  ledger.putMachineLogin({ machine: 'm1', executor: 'gemini', tiers: { standard: claudeTier('/y') } }, ctx);
  const ml = ledger.getMachineLogin('m1', 'gemini')!;
  const projectA = ledger.createProject({ name: 'alpha', loginMode: 'all' }, ctx);
  const projectB = ledger.createProject({ name: 'beta', loginMode: 'all' }, ctx);

  let changedCount = 0;
  let routerKicks = 0;
  const logins = memoryLogins({
    'acc-codex': { id: 'acc-codex', name: 'codex 账号', executor: 'codex', tiers: { standard: claudeTier('/x') } },
    [ml.id]: { id: ml.id, name: 'm1/gemini', executor: 'gemini', machine: 'm1', tiers: { standard: claudeTier('/y') } },
  });
  const liveLogins = {
    get: (id: string) => {
      const acct = ledger.getAccount(id);
      if (acct) return acct;
      return ledger.getMachineLoginById(id) ?? logins.get(id);
    },
    list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins()],
    accounts: () => ledger.listAccounts(),
    machineLogins: () => ledger.listMachineLogins(),
  };
  const proposals = createConfigProposals({
    ledger,
    settings,
    logins: liveLogins,
    connected: () => true,
    onChanged: () => { changedCount += 1; },
    onRouterChanged: () => { routerKicks += 1; },
  });

  const tools = createTools({
    ledger,
    runner: {
      interrupt: async () => 'ended',
      events: () => [],
      abandon: async () => {},
    },
    logins: liveLogins,
    machines: { list: () => [] },
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
    configProposals: proposals,
    dispatchPolicy: (projectId) => {
      const p = ledger.getProject(projectId);
      return {
        warn_percent: settings.get('quota.warnPercent'),
        max_runs_per_machine: settings.get('dispatch.maxRunsPerMachine'),
        agent_auto_apply: settings.get('config.agentAutoApply'),
        global_slots: ledger.dispatchSlots(),
        project_slots: ledger.projectDispatchSlots(projectId),
        project_router: { account: p.router_account, tier: p.router_tier },
      };
    },
  });

  return {
    ledger,
    settings,
    proposals,
    tools,
    projectA,
    projectB,
    mlId: ml.id,
    get changedCount() { return changedCount; },
    get routerKicks() { return routerKicks; },
  };
}

test('configProposals enforces strict security allowlist and project isolation', (t) => {
  const s = setup(t);

  // Forbidden security-redline settings are rejected outright
  for (const key of ['http.port', 'http.host', 'wecom.botId', 'router.cli', 'config.agentAutoApply', 'backup.dir']) {
    assert.throws(
      () => s.proposals.propose({
        projectId: s.projectA,
        actor: 'router:alpha',
        reason: 'try forbidden',
        change: { kind: 'global_setting', key: key as never, value: '123' },
      }),
      /安全护栏拒绝/,
      `should forbid ${key}`,
    );
  }

  // Cross-project mutation is blocked
  assert.throws(
    () => s.proposals.propose({
      projectId: s.projectA,
      actor: 'router:alpha',
      reason: 'touch other project',
      change: { kind: 'project_router', project_id: s.projectB, account: 'acc-codex', tier: 'standard' },
    }),
    /不能跨项目/,
  );
});

test('configProposals default approval lifecycle supports dedupe, approve, reject, and 1-click revert', (t) => {
  const s = setup(t);
  assert.equal(s.settings.get('quota.warnPercent'), 85);

  const first = s.proposals.propose({
    projectId: s.projectA,
    actor: 'router:alpha',
    reason: 'Codex 7d 仅剩 9%，建议调低切流阈值',
    change: { kind: 'global_setting', key: 'quota.warnPercent', value: '75' },
  });
  assert.equal(first.auto_applied, false);
  assert.equal(first.deduped, false);
  assert.equal(first.proposal.status, 'pending');
  assert.equal(first.proposal.before_text, '剩 ≤ 15%');
  assert.equal(first.proposal.after_text, '剩 ≤ 25%');
  assert.equal(s.settings.get('quota.warnPercent'), 85, 'not applied until owner approves');

  // Identical pending proposal dedupes cleanly
  const dup = s.proposals.propose({
    projectId: s.projectA,
    actor: 'router:alpha',
    reason: 'repeat',
    change: { kind: 'global_setting', key: 'quota.warnPercent', value: 75 },
  });
  assert.equal(dup.deduped, true);
  assert.equal(dup.proposal.id, first.proposal.id);

  // Approve -> applies immediately
  const approved = s.proposals.approve(first.proposal.id, { actor: 'owner' });
  assert.equal(approved.status, 'applied');
  assert.equal(s.settings.get('quota.warnPercent'), 75);

  // Revert -> restores exact previous value (85)
  const reverted = s.proposals.revert(first.proposal.id, { actor: 'owner' });
  assert.equal(reverted.status, 'reverted');
  assert.equal(s.settings.get('quota.warnPercent'), 85);

  // Reject path
  const p2 = s.proposals.propose({
    projectId: s.projectA,
    actor: 'router:alpha',
    reason: 'limit machine concurrency',
    change: { kind: 'global_setting', key: 'dispatch.maxRunsPerMachine', value: 2 },
  });
  const rejected = s.proposals.reject(p2.proposal.id, { actor: 'owner' }, '暂不需要');
  assert.equal(rejected.status, 'rejected');
  assert.equal(s.settings.get('dispatch.maxRunsPerMachine'), 0);
});

test('the dispatch policy callback exposes the saved router tier', async (t) => {
  const { ledger, projectA, tools } = setup(t);
  ledger.setProjectRouter(projectA, 'acc-codex', 'light', { actor: 'console' });
  ledger.setProjectRouter(projectA, 'acc-codex', 'standard', { actor: 'console' });
  const response = await tools.call('get_dispatch_policy', {}, { actor: 'router' }, { projectId: projectA });
  assert.equal(response.isError, undefined);
  assert.deepEqual(JSON.parse(response.content[0]!.text).project_router, { account: 'acc-codex', tier: 'standard' });
});

test('configProposals autopilot mode applies safe tuning immediately and supports 1-click revert across all 5 change kinds', async (t) => {
  const s = setup(t);
  s.settings.set('config.agentAutoApply', true, { actor: 'owner' });

  // 1. Router MCP get_dispatch_policy
  const policyRes = await s.tools.call('get_dispatch_policy', {}, { actor: 'router' }, { projectId: s.projectA });
  assert.equal(policyRes.isError, undefined);
  const policy = JSON.parse(policyRes.content[0]!.text) as { warn_percent: number; agent_auto_apply: boolean; logins: { id: string }[] };
  assert.equal(policy.warn_percent, 85);
  assert.equal(policy.agent_auto_apply, true);
  assert.equal(policy.logins.length, 2);

  // 2. login_max_runs via Router MCP propose_config_change -> auto-applies
  const maxRunsRes = await s.tools.call(
    'propose_config_change',
    { kind: 'login_max_runs', login_id: s.mlId, max_runs: 2, reason: '防止单机并发过载' },
    { actor: 'router' },
    { projectId: s.projectA },
  );
  assert.equal(maxRunsRes.isError, undefined);
  const maxRunsParsed = JSON.parse(maxRunsRes.content[0]!.text) as { id: string; status: string; auto_applied: boolean };
  assert.equal(maxRunsParsed.status, 'auto_applied');
  assert.equal(maxRunsParsed.auto_applied, true);
  assert.equal(s.ledger.getMachineLoginById(s.mlId)?.maxRuns, 2);

  // Revert login_max_runs -> back to unlimited (undefined)
  s.proposals.revert(maxRunsParsed.id, { actor: 'owner' });
  assert.equal(s.ledger.getMachineLoginById(s.mlId)?.maxRuns, undefined);

  // 3. global_dispatch_slots via MCP
  const slotRes = await s.tools.call(
    'propose_config_change',
    { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: [s.mlId], p2: ['acc-codex'], off: [] }, reason: 'Codex 额度偏低，先走 Gemini' },
    { actor: 'router' },
    { projectId: s.projectA },
  );
  assert.equal(slotRes.isError, undefined);
  assert.deepEqual(s.ledger.dispatchSlots()?.standard, { p1: [s.mlId], p2: ['acc-codex'], off: [] });

  // 4. project_router via MCP -> kicks Router
  const kicksBefore = s.routerKicks;
  const routerRes = await s.tools.call(
    'propose_config_change',
    { kind: 'project_router', account: 'acc-codex', tier: 'standard', reason: '切换本项目负责人' },
    { actor: 'router' },
    { projectId: s.projectA },
  );
  assert.equal(routerRes.isError, undefined);
  assert.equal(s.ledger.getProject(s.projectA).router_account, 'acc-codex');
  assert.equal(s.routerKicks, kicksBefore + 1);

  // 5. list_config_proposals returns history
  const listRes = await s.tools.call('list_config_proposals', {}, { actor: 'router' }, { projectId: s.projectA });
  assert.equal(listRes.isError, undefined);
  const listed = JSON.parse(listRes.content[0]!.text) as { proposals: unknown[] };
  assert.ok(listed.proposals.length >= 3);
});

test('project machine changes require the signed-in owner and commit the binding with the decision', async t => {
  const {consoleApp, TOOL_TOKEN} = await import('./console-helpers.ts');
  const {fixture, USER} = await import('./helpers.ts');
  let rejectAudit = false, online = true;
  const f = fixture(t, {testHooks: {beforeCommit(actions) {
    if (rejectAudit && actions.includes('config.proposal.approve')) throw new Error('decision write failed');
  }}});
  const machine = f.ledger.joinMachine({id:'worker-a',host:'worker-a',nodeId:'node-a',tokenHash:'hash',platform:'linux',source:null,ephemeral:false},USER);
  const proposals = createConfigProposals({ledger:f.ledger, settings:createSettings({ledger:f.ledger}), logins:memoryLogins({}), connected:() => online});
  const app = await consoleApp(t, {f, configProposals:proposals});
  app.state.current = f.ledger.receiveMessage({channel:'console',externalId:'machines',actor:'console',projectId:f.projectId,text:'调整项目机器'}).id;
  app.settings.set('config.agentAutoApply',true,USER);
  const bearer = {Authorization:'Bearer '+TOOL_TOKEN};
  const propose = async (action: string, machine_id = machine.id) => {
    const response = await app.post('/tools/call', {name:'propose_config_change', arguments:{kind:'project_machines',action,machine_id,reason:'调整项目机器'}}, bearer);
    return response.json() as Promise<{isError?:boolean;content:{text:string}[]}>;
  };
  const bindings = () => f.ledger.projectMachines(f.projectId).machines.map(m => m.name);
  const before = bindings();
  assert.equal((await propose('add','no-such-node')).isError,true);
  const result = await propose('add');
  assert.ok(!result.isError, result.content[0]!.text);
  const card = JSON.parse(result.content[0]!.text);
  assert.equal(card.status,'pending'); assert.deepEqual(bindings(),before);
  const url = '/api/config-proposals/'+card.id;
  assert.equal((await app.post(url+'/approve',{},bearer)).status,401);
  online = false;
  assert.equal((await app.post(url+'/approve',{})).status,400);
  online = true; rejectAudit = true;
  assert.throws(() => proposals.approve(card.id, USER), /decision write failed/);
  assert.deepEqual(bindings(),before); assert.equal(proposals.list()[0]?.status,'pending');
  rejectAudit = false;
  assert.equal((await app.post(url+'/approve',{})).status,200);
  assert.deepEqual(bindings(),[...before,machine.id]);
  assert.equal((await app.post(url+'/revert',{})).status,200);
  assert.deepEqual(bindings(),before);
  assert.deepEqual(f.peek<{action:string}>("SELECT action FROM change WHERE action IN ('config.proposal.approve','config.proposal.revert') ORDER BY seq").map(row=>row.action),['config.proposal.approve','config.proposal.revert']);
});

test('removing the final machine discloses unrestricted dispatch, and a replacement cannot inherit approval', t => {
  const s = setup(t), {ledger, projectA, proposals} = s;
  const machine = ledger.getMachine('m1')!;
  ledger.setProjectMachines(projectA, [machine.uid], {actor:'console'});
  const change = {kind:'project_machines', project_id:projectA, action:'remove', machine_id:machine.id} as const;
  const request = {projectId:projectA, actor:'router', reason:'移出机器', change};
  assert.throws(() => proposals.propose({...request,projectId:s.projectB}),/跨项目/);
  const card = proposals.propose(request).proposal;
  assert.equal(card.after_text, '不限常驻机器');
  proposals.approve(card.id, {actor:'console'});
  assert.deepEqual(ledger.projectMachines(projectA).machines, []);
  proposals.revert(card.id, {actor:'console'});
  assert.deepEqual(ledger.projectMachines(projectA).machines.map(m => m.uid), [machine.uid]);
  ledger.setProjectMachines(projectA, [], {actor:'console'});
  const adding = proposals.propose({...request, change:{...change,action:'add'}}).proposal;
  ledger.deleteMachine(machine.id,{actor:'console'});
  ledger.joinMachine({id:machine.id,host:'new',nodeId:'new-node',tokenHash:'new-hash',platform:'linux',source:null,ephemeral:false},{actor:'console'});
  assert.throws(() => proposals.approve(adding.id,{actor:'console'}));
  assert.deepEqual(ledger.projectMachines(projectA).machines, []);
});

test('global and project slot proposals preserve disabled keys without a visible login', async t => {
  const { ledger, projectA, tools, proposals } = setup(t);
  const ctx = { actor: 'owner' };
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await tools.call(name, args, { actor: 'router' }, { projectId: projectA });
    assert.equal(res.isError, undefined, res.content[0]!.text);
    return JSON.parse(res.content[0]!.text);
  };
  for (const scope of ['global', 'project']) {
    const slots = { p1: [], p2: ['acc-codex'], off: ['executor:dsh:deepseek-official', 'retired-' + scope] };
    if (scope === 'global') ledger.setTierDispatchSlots('standard', slots);
    else ledger.setProjectDispatchSlots(projectA, { standard: slots }, ctx);
    const view = (await call('get_dispatch_policy', {}))[scope + '_slots'].standard;
    assert.deepEqual(view, slots);
    const adjusted = { ...view, p1: view.p2, p2: [] };
    const proposal = await call('propose_config_change', {
      kind: scope + '_dispatch_slots', tier: 'standard', slots: adjusted, reason: '调整启用顺序',
    });
    proposals.approve(proposal.id, ctx);
    assert.deepEqual((scope === 'global' ? ledger.dispatchSlots() : ledger.projectDispatchSlots(projectA))?.standard,
      { ...slots, p1: slots.p2, p2: [] });
  }
});
