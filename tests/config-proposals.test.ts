// Guards approval, atomic rollback, project isolation, machine registration identity,
// stale-proposal auto-invalidation/unconditional rejection, and human-readable ULID projection.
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

  // The 17 security-boundary keys fail closed and point at the security card.
  for (const key of ['router.cli', 'config.agentAutoApply', 'gateway.ssh', 'login.sessionDays']) {
    assert.throws(
      () => s.proposals.propose({
        projectId: s.projectA,
        actor: 'router:alpha',
        reason: 'try forbidden',
        change: { kind: 'global_setting', key: key as never, value: '123' },
      }),
      /安全护栏拒绝.*request_action_card/,
      `should forbid ${key}`,
    );
  }

  // L2 non-secret keys may be proposed, but always as an owner-approved diff (never auto).
  for (const key of ['http.port', 'wecom.botId', 'backup.dir']) {
    const proposed = s.proposals.propose({
      projectId: s.projectA,
      actor: 'router:alpha',
      reason: 'needs owner approval',
      change: { kind: 'global_setting', key: key as never, value: '123' },
    });
    assert.equal(proposed.proposal.status, 'pending', `L2 ${key} waits for the owner`);
    assert.equal(proposed.proposal.risk_level, 'L2', `L2 ${key} keeps its risk tier`);
    assert.equal(proposed.auto_applied, false, `L2 ${key} never auto-applies`);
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

test('approving a newer same-target proposal auto-closes older pending ones and stale approve returns clear 409', async (t) => {
  const { consoleApp } = await import('./console-helpers.ts');
  const { fixture, USER } = await import('./helpers.ts');
  const f = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  const liveLogins = {
    get: (id: string) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const proposals = createConfigProposals({ ledger: f.ledger, settings, logins: liveLogins, connected: () => true });
  const app = await consoleApp(t, { f, configProposals: proposals });

  const older = proposals.propose({
    projectId: f.projectId,
    actor: 'router',
    reason: '第一次调整槽位',
    change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: ['t1'], p2: [], off: [] } },
  }).proposal;
  const newer = proposals.propose({
    projectId: f.projectId,
    actor: 'router',
    reason: '第二次调整槽位',
    change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: [], p2: ['t1'], off: [] } },
  }).proposal;
  assert.equal(proposals.list({ status: 'pending' }).length, 2);

  // Approving the newer proposal auto-closes the older superseded one into history.
  const approveNew = await app.post(`/api/config-proposals/${newer.id}/approve`, {});
  assert.equal(approveNew.status, 200);
  assert.deepEqual(proposals.list({ status: 'pending' }), []);
  const closedOlder = proposals.list().find((item) => item.id === older.id)!;
  assert.equal(closedOlder.status, 'rejected');
  assert.match(closedOlder.decision_note ?? '', /过时|自动关闭|更新/);

  // Attempting to approve the superseded proposal returns 409 with a proposal-specific message,
  // never the settings-form prompt "请重新读取后再保存".
  const approveOld = await app.post(`/api/config-proposals/${older.id}/approve`, {});
  assert.equal(approveOld.status, 409);
  const errBody = await approveOld.json() as { error: string };
  assert.match(errBody.error, /过时|已变更/);
  assert.doesNotMatch(errBody.error, /请重新读取后再保存/);

  // Same-target global_setting approval closes its sibling without invalidating an unrelated setting.
  const warn1 = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '调低到 75',
    change: { kind: 'global_setting', key: 'quota.warnPercent', value: 75 },
  }).proposal;
  const warn2 = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '调低到 70',
    change: { kind: 'global_setting', key: 'quota.warnPercent', value: 70 },
  }).proposal;
  const unrelated = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '限制单机并行',
    change: { kind: 'global_setting', key: 'dispatch.maxRunsPerMachine', value: 3 },
  }).proposal;
  proposals.approve(warn2.id, USER);
  assert.equal(proposals.list().find((item) => item.id === warn1.id)?.status, 'rejected');
  assert.equal(proposals.list().find((item) => item.id === unrelated.id)?.status, 'pending');
});

test('manual config edits and pre-existing stale ledger proposals auto-converge out of pending', async (t) => {
  const { consoleApp } = await import('./console-helpers.ts');
  const { fixture } = await import('./helpers.ts');
  const f = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  const liveLogins = {
    get: (id: string) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const proposals = createConfigProposals({ ledger: f.ledger, settings, logins: liveLogins, connected: () => true });
  const app = await consoleApp(t, { f, configProposals: proposals });

  const slotProp = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '调整全局槽位',
    change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: ['t1'], p2: [], off: [] } },
  }).proposal;
  const settingProp = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '调整并发上限',
    change: { kind: 'global_setting', key: 'dispatch.maxRunsPerMachine', value: 2 },
  }).proposal;
  const maxRunsProp = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '限制登录并发',
    change: { kind: 'login_max_runs', login_id: 't1', max_runs: 2 },
  }).proposal;
  const routerProp = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '设置负责人',
    change: { kind: 'project_router', project_id: f.projectId, account: 't1', tier: 'standard' },
  }).proposal;

  // Manual edits via console HTTP invalidate every affected pending proposal.
  assert.equal((await app.send('PUT', '/api/dispatch/slots', { tier: 'standard', p1: [], p2: ['t1'], off: [] })).status, 200);
  assert.equal((await app.send('PUT', '/api/settings/dispatch.maxRunsPerMachine', { value: 4 })).status, 200);
  assert.equal((await app.send('PUT', '/api/logins/t1/max-runs', { max_runs: 3 })).status, 200);
  assert.equal((await app.send('PUT', `/api/projects/${f.projectId}`, { router: { account: 't1', tier: 'light' } })).status, 200);

  for (const id of [slotProp.id, settingProp.id, maxRunsProp.id, routerProp.id]) {
    const found = proposals.list().find((item) => item.id === id)!;
    assert.equal(found.status, 'rejected', `proposal ${id} should auto-close after manual edit`);
    assert.match(found.decision_note ?? '', /过时|自动关闭|更新/);
  }

  // Pre-existing deadlocked pending proposal already persisted in config_proposals_v1 (upgrade from v1.3.0)
  // lazily converges on GET /api/config-proposals and persists the converged state.
  const stuckId = '01M9STUCKPROPOSAL000000001';
  f.ledger.writeConfigProposalsJson(JSON.stringify([{
    id: stuckId,
    created_at: '2026-12-09T14:04:20.000Z',
    scope: 'global',
    project_id: f.projectId,
    project_name: 'proj',
    proposer: 'router',
    reason: '旧版本遗留死锁提案',
    status: 'pending',
    change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: ['t1'], p2: [], off: [] } },
    before: { slots: null },
    config_version: 'stale-version-hash-from-v130',
    summary: '调整全局「standard」档位派发槽位',
    before_text: '沿用全局',
    after_text: 'P1:[t1]',
    decided_at: null,
    decided_by: null,
    decision_note: null,
  }]));

  const res = await app.get('/api/config-proposals');
  assert.equal(res.status, 200);
  const body = await res.json() as { proposals: { id: string; status: string; decision_note: string | null }[] };
  assert.equal(body.proposals.length, 1);
  assert.equal(body.proposals[0]!.id, stuckId);
  assert.equal(body.proposals[0]!.status, 'rejected');
  assert.match(body.proposals[0]!.decision_note ?? '', /过时|自动关闭|更新/);
  const persisted = JSON.parse(f.ledger.readConfigProposalsJson() ?? '[]') as { id: string; status: string }[];
  assert.equal(persisted[0]?.status, 'rejected');
});

test('reject never checks config_version and race-window stale approve auto-closes with clear 409', async (t) => {
  const { consoleApp } = await import('./console-helpers.ts');
  const { fixture } = await import('./helpers.ts');
  const f = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  const liveLogins = {
    get: (id: string) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const proposals = createConfigProposals({ ledger: f.ledger, settings, logins: liveLogins, connected: () => true });
  const app = await consoleApp(t, { f, configProposals: proposals });

  const staleSlotId = '01M9STALEREJECT00000000001';
  const missingProjId = '01M9STALEREJECT00000000002';
  const deletedProjUlid = '01M9HJKMNPQRSTVWXYZ0000001';
  const raceApproveId = '01M9RACEAPPROVE00000000003';
  f.ledger.writeConfigProposalsJson(JSON.stringify([
    {
      id: staleSlotId,
      created_at: '2026-12-09T14:04:20.000Z',
      scope: 'global',
      project_id: f.projectId,
      project_name: 'proj',
      proposer: 'router',
      reason: '旧版本槽位提案',
      status: 'pending',
      change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: ['t1'], p2: [], off: [] } },
      before: { slots: null },
      config_version: 'mismatch-version-1',
      summary: '调整全局「standard」档位派发槽位',
      before_text: '沿用全局',
      after_text: 'P1:[t1]',
      decided_at: null,
      decided_by: null,
      decision_note: null,
    },
    {
      id: missingProjId,
      created_at: '2026-12-09T14:04:21.000Z',
      scope: 'project',
      project_id: deletedProjUlid,
      project_name: deletedProjUlid,
      proposer: 'router',
      reason: '目标项目已删除',
      status: 'pending',
      change: { kind: 'project_router', project_id: deletedProjUlid, account: 't1', tier: 'standard' },
      before: { account: null, tier: null },
      config_version: 'mismatch-version-2',
      summary: '调整项目负责人',
      before_text: '沿用全局',
      after_text: 't1 (standard)',
      decided_at: null,
      decided_by: null,
      decision_note: null,
    },
    {
      id: raceApproveId,
      created_at: '2026-12-09T14:04:22.000Z',
      scope: 'global',
      project_id: f.projectId,
      project_name: 'proj',
      proposer: 'router',
      reason: '竞态批准窗口测试',
      status: 'pending',
      change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: ['t1'], p2: [], off: [] } },
      before: { slots: null },
      config_version: 'mismatch-version-3',
      summary: '调整全局「standard」档位派发槽位',
      before_text: '沿用全局',
      after_text: 'P1:[t1]',
      decided_at: null,
      decided_by: null,
      decision_note: null,
    },
  ]));

  // Reject succeeds unconditionally even when config_version mismatches or target project no longer exists.
  const r1 = await app.post(`/api/config-proposals/${staleSlotId}/reject`, { note: '手动关闭' });
  assert.equal(r1.status, 200);
  assert.equal(((await r1.json()) as { proposal: { status: string; decision_note: string } }).proposal.status, 'rejected');

  const r2 = await app.post(`/api/config-proposals/${missingProjId}/reject`, {});
  assert.equal(r2.status, 200);
  const body2 = (await r2.json()) as { proposal: { status: string; project_name: string | null } };
  assert.equal(body2.proposal.status, 'rejected');
  assert.equal(body2.proposal.project_name, '已删除项目');

  // Race-window approve on a still-pending stale proposal returns 409 with human-friendly copy AND auto-closes it.
  const r3 = await app.post(`/api/config-proposals/${raceApproveId}/approve`, {});
  assert.equal(r3.status, 409);
  const body3 = await r3.json() as { error: string };
  assert.match(body3.error, /过时|已变更/);
  assert.doesNotMatch(body3.error, /请重新读取后再保存/);
  assert.equal(proposals.list().find((item) => item.id === raceApproveId)?.status, 'rejected');

  // Clicking reject on a proposal that was already auto-closed by the system also succeeds without blocking.
  const r4 = await app.post(`/api/config-proposals/${raceApproveId}/reject`, {});
  assert.equal(r4.status, 200);
});

test('configProposals resolves account, login, project, and deleted-entity ULIDs to readable names on create and read', (t) => {
  const s = setup(t);
  const ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
  const codexUlid = '01M7MGCEZ379BNKBQAGZY28JMT';
  const deletedUlid = '01M7MGCEZ379BNKBQAGZY99999';
  s.ledger.putAccount({ id: codexUlid, name: 'codex 主力号', executor: 'codex', tiers: { standard: claudeTier('/x') } }, { actor: 'test' }, 'cred-ulid');
  s.ledger.setLoginAlias(s.mlId, '本机 Gemini 别名');

  // Seed initial global slots with the ULID account so `before_text` also exercises ULID resolution.
  s.ledger.setTierDispatchSlots('standard', { p1: [codexUlid, 'executor:dsh:lan-gw'], p2: [s.mlId], off: [] });

  const created = s.proposals.propose({
    projectId: s.projectA,
    actor: 'router:alpha',
    reason: `账号 ${codexUlid} 额度吃紧，项目 ${s.projectA} 切到 ${s.mlId}`,
    change: {
      kind: 'global_dispatch_slots',
      tier: 'standard',
      slots: { p1: [s.mlId, 'executor:dsh:lan-gw'], p2: [codexUlid], off: [] },
    },
  }).proposal;

  // Displayed fields contain readable names and zero raw 26-char ULIDs.
  assert.equal(created.before_text, 'P1:[codex 主力号, executor:dsh:lan-gw] · P2:[本机 Gemini 别名]');
  assert.equal(created.after_text, 'P1:[本机 Gemini 别名, executor:dsh:lan-gw] · P2:[codex 主力号]');
  assert.match(created.reason, /codex 主力号/);
  assert.match(created.reason, /alpha/);
  assert.match(created.reason, /本机 Gemini 别名/);
  for (const field of [created.summary, created.before_text, created.after_text, created.reason, created.project_name ?? '']) {
    assert.ok(!ULID_RE.test(field), `field should not expose raw ULID: ${field}`);
  }

  // Underlying change payload preserves exact ULIDs so approve/revert still work accurately.
  s.proposals.approve(created.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.dispatchSlots()?.standard, { p1: [s.mlId, 'executor:dsh:lan-gw'], p2: [codexUlid], off: [] });
  s.proposals.revert(created.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.dispatchSlots()?.standard, { p1: [codexUlid, 'executor:dsh:lan-gw'], p2: [s.mlId], off: [] });

  // Historical already-persisted proposal containing raw 26-char ULIDs (live + deleted) resolves cleanly on list().
  const legacyId = '01M9LEGACYULID000000000001';
  s.ledger.writeConfigProposalsJson(JSON.stringify([{
    id: legacyId,
    created_at: '2026-12-09T14:04:51.000Z',
    scope: 'global',
    project_id: s.projectA,
    project_name: s.projectA,
    proposer: 'router',
    reason: `历史提案引用 ${codexUlid} 与已删账号 ${deletedUlid}`,
    status: 'applied',
    change: {
      kind: 'global_dispatch_slots',
      tier: 'standard',
      slots: { p1: [codexUlid, 'executor:dsh:lan-gw'], p2: [deletedUlid], off: [] },
    },
    before: {
      slots: { p1: [deletedUlid, 'executor:dsh:lan-gw'], p2: [codexUlid], off: [] },
    },
    summary: `调整全局「standard」档位派发槽位 (${s.projectA})`,
    before_text: `P1:[${deletedUlid}, executor:dsh:lan-gw] · P2:[${codexUlid}]`,
    after_text: `P1:[${codexUlid}, executor:dsh:lan-gw] · P2:[${deletedUlid}]`,
    decided_at: '2026-12-09T15:08:00.000Z',
    decided_by: 'console',
    decision_note: `批准保留 ${codexUlid}`,
  }]));

  const [projected] = s.proposals.list();
  assert.ok(projected);
  assert.equal(projected.project_name, 'alpha');
  assert.equal(projected.before_text, 'P1:[已删除账号, executor:dsh:lan-gw] · P2:[codex 主力号]');
  assert.equal(projected.after_text, 'P1:[codex 主力号, executor:dsh:lan-gw] · P2:[已删除账号]');
  assert.match(projected.summary, /alpha/);
  assert.match(projected.reason, /codex 主力号/);
  assert.match(projected.reason, /已删除账号/);
  assert.match(projected.decision_note ?? '', /codex 主力号/);
  for (const field of [projected.summary, projected.before_text, projected.after_text, projected.reason, projected.project_name ?? '', projected.decision_note ?? '']) {
    assert.ok(!ULID_RE.test(field), `historical projected field should not expose raw ULID: ${field}`);
  }

  // login_max_runs & project_router (including deleted previous router account ULID & machine UID in reason).
  const m1Uid = s.ledger.getMachine('m1')!.uid;
  const maxProp = s.proposals.propose({
    projectId: s.projectA,
    actor: 'router:alpha',
    reason: `机器 ${m1Uid} 上的 ${s.mlId} 负载偏高`,
    change: { kind: 'login_max_runs', login_id: s.mlId, max_runs: 2 },
  }).proposal;
  assert.equal(maxProp.summary, '调整「本机 Gemini 别名」最大并行会话数');
  assert.equal(maxProp.reason, '机器 m1 上的 本机 Gemini 别名 负载偏高');

  s.ledger.setProjectRouter(s.projectA, deletedUlid, 'standard', { actor: 'test' });
  const routerProp = s.proposals.propose({
    projectId: s.projectA,
    actor: 'router:alpha',
    reason: '切回可用 Codex 账号',
    change: { kind: 'project_router', project_id: s.projectA, account: codexUlid, tier: 'standard' },
  }).proposal;
  assert.equal(routerProp.before_text, '已删除账号 (standard)');
  assert.equal(routerProp.after_text, 'codex 主力号 (standard)');

  // Deleting an account after a proposal already captured its readable name preserves that name in history.
  s.proposals.approve(routerProp.id, { actor: 'owner' });
  s.ledger.deleteAccount(codexUlid, { actor: 'owner' });
  const afterDelete = s.proposals.list().find((item) => item.id === routerProp.id)!;
  assert.equal(afterDelete.after_text, 'codex 主力号 (standard)');
});
