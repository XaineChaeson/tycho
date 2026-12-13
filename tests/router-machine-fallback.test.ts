// An online node that cannot host the requested turn must never be treated as offline,
// even if the node, placement or authority changed while launch parameters were loading.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { getActiveLocale, setActiveLocale } from '../shared/i18n.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { chooseRouterMachine } from '../service/router-placement.ts';
import { readRouterMachine } from '../service/router-target-reader.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';
import { FAKE, setup, until } from './session-host-fixture.ts';

const base = {
  placement_mode: 'machine', placement_machines: ['edge'],
  local_access: 'controller', offline_policy: 'fallback_host',
} as const;
const edge = { id: 'edge', uid: 'uid-edge', connected: true, supportsTurns: true, controller: true };

test('the working directory explains confirmed and unconfirmed offline states in English', t => {
  const locale = getActiveLocale();
  t.after(() => setActiveLocale(locale));
  setActiveLocale('en');
  const placement = { ...base, placement_machines: [edge.id], offline_policy: 'queue' as const };
  const queued = chooseRouterMachine(placement, [{...edge, connected:false}]);
  assert.equal(queued.mode, 'queue');
  assert.match(queued.reason, /edge.*offline.*resume/i);
  const unknown = chooseRouterMachine(placement, []);
  assert.equal(unknown.mode, 'queue');
  assert.match(unknown.reason, /cannot confirm/i);
});

for (const local_access of ['controller', 'readonly'] as const) {
  for (const offline_policy of ['queue', 'fallback_host'] as const) {
    for (const connected of [false, true]) for (const supportsTurns of [false, true]) for (const controller of [false, true]) {
      const expected = !connected ? (offline_policy === 'fallback_host' ? 'host' : 'queue')
        : supportsTurns && (local_access === 'readonly' || controller) ? 'machine' : 'queue';
      test(`${local_access} ${offline_policy} online=${connected} lead_turns=${supportsTurns} controller_turns=${controller} → ${expected}`, () => {
        const result = chooseRouterMachine({ ...base, placement_machines: [edge.id], local_access, offline_policy },
          [{ ...edge, connected, supportsTurns, controller }]);
        assert.equal(result.mode, expected);
        if (result.mode === 'machine') assert.equal(result.localAccess, local_access);
        if (result.mode === 'queue' && connected) {
          assert.match(result.reason, supportsTurns ? /controller/ : /负责人/);
          assert.match(result.reason, /edge.*升级/);
        }
      });
    }
  }
}

test('affinity and priority apply only to capable online candidates', () => {
  const other = { ...edge, id: 'other', uid: 'uid-other' };
  const policy = { ...base, placement_machines: [edge.id, other.id] };
  const pick = (a: typeof edge, b: typeof edge) => chooseRouterMachine(policy, [a, b], other.uid);
  const selected = (m: typeof edge) => ({ mode: 'machine', machineId: m.id, machineUid: m.uid, localAccess: 'controller' });
  assert.deepEqual(pick(edge, other), selected(other));
  assert.deepEqual(pick(edge, { ...other, supportsTurns: false }), selected(edge));
  assert.deepEqual(pick(edge, { ...other, controller: false }), selected(edge));
  assert.equal(pick({ ...edge, connected: false }, { ...other, supportsTurns: false }).mode, 'queue');
  assert.equal(pick({ ...edge, connected: false }, { ...other, connected: false }).mode, 'host');
  assert.equal(chooseRouterMachine(policy, []).mode, 'queue');
  assert.deepEqual(chooseRouterMachine(policy, [edge, other], other.uid, id => id === edge.id), selected(edge));
});

test('unknown connectivity and missing or revoked registrations cannot establish that every candidate is offline', t => {
  const { ledger, projectId } = fixture(t);
  const first = ledger.getMachine('h1')!;
  const second = ledger.joinMachine({ id: 'other', nodeId: 'n-other', host: 'other', platform: 'linux',
    tokenHash: 'other-token', source: null, ephemeral: false }, USER);
  ledger.setProjectPlacement(projectId, { ...base, placement_machines: [first.uid, second.uid] }, USER);
  const read = (connected?: (id: string) => boolean) => readRouterMachine(ledger, { connected, supportsLeadTurns: () => true }, projectId, null);
  assert.equal(read().mode, 'queue');
  assert.equal(read(() => false).mode, 'host');
  ledger.setProjectMachines(projectId, [second.uid], USER);
  assert.equal(read(id => id === first.id).mode, 'queue');
  ledger.setProjectPlacement(projectId, { placement_machines: [first.uid] }, USER);
  assert.equal(read(() => true).mode, 'queue');
  ledger.setProjectPlacement(projectId, { placement_machines: ['unregistered'] }, USER);
  assert.equal(read(() => false).mode, 'queue');
});

function harness(t: TestContext) {
  const { f: { ledger, projectId }, make, starts, state } = setup(t);
  ledger.setWhitelist({ console: ['user'], trigger: ['inbound:src'] }, USER);
  const nodes = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 1000, log: () => {} });
  const facts = { node_id: '1a2b3c4d5e6f7890', name: 'edge', hostname: 'edge', platform: 'test' };
  const machine = nodes.approve(nodes.register(facts).code, USER)!;
  const placement = { ...base, placement_machines: [machine.uid] };
  ledger.setProjectPlacement(projectId, placement, USER);
  const leadTurnAuth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
  const remote = createRemoteLeadTurns({
    ledger, nodes, leadTurnAuth, toolNamesFor: () => [], pollIntervalMs: 40, commandTimeoutMs: 2000,
  });
  const commands: string[] = [];
  let listening: AbortController | undefined;
  const poll = (capabilities: { lead_turns?: boolean; controller_turns?: boolean }) => {
    listening?.abort();
    const { signal } = listening = new AbortController();
    void (async () => {
      let cursor: string | undefined;
      while (!signal.aborted) {
        const command = await nodes.poll(machine.id, { facts, runs: [], cursor, capabilities }, signal).catch(() => null);
        if (!command) continue;
        cursor = command.id;
        if (command.kind === 'lead_turn_start') {
          commands.push([command.lead_id === null ? 'router' : 'lead', command.local_access].join('/'));
          nodes.report(machine.id, command.id, true, { turn_id: command.turn_id, started: true, pid: null });
        } else if (command.kind === 'lead_turn_status') {
          nodes.report(machine.id, command.id, true, { turn_id: command.turn_id, state: 'completed', final_text: 'ok', init_seen: true, session_ref: 'test' });
        }
      }
    })();
  };
  const send = (leadId: string | null, external = false) => ledger.receiveMessage({
    projectId, leadId, channel: external ? 'trigger' : 'console', actor: external ? 'inbound:src' : 'user',
    externalId: leadId ?? 'project', text: '检查运行位置',
  }).id;
  const launch = async () => ({ claude: [process.execPath, FAKE], executor: 'claude' as const });
  const open = (beforeHost?: () => void, beforeRemote?: () => void, account?: string) => make({
    quotaTarget: () => account && !ledger.loginPool({ project_id: projectId }, true).ids.includes(account)
      ? { account_id: null, problem: '项目已撤销登录授权' } : undefined,
    launchWith: async id => { if (id) beforeHost?.(); return launch(); },
    remoteLeadTurn: { ...remote.runner, resolveLaunch: async () => {
      const spec = { ...await launch(), ...(account && { account, loginGeneration: ledger.quotaGeneration(account) }) };
      beforeRemote?.();
      return spec;
    } },
  });
  const counts = () => [starts().length, commands.length];
  return { ledger, projectId, machine, placement, commands, send, poll, open, state, counts, close: () => listening?.abort() };
}

test('online legacy node queues the Router and lead with no starts, upgrade resumes there with the right trust', async t => {
  const h = harness(t);
  const lead = h.ledger.createLead(h.projectId, { name: '分管', ...h.placement }, USER);
  h.poll({});
  const owner = h.send(null), external = h.send(lead.id, true);
  const host = h.open();
  try {
    await host.start(1);
    await until(() => host.status().projects.filter(row => row.offline_reason).length === 2 || h.counts().some(Boolean), '两条等待原因或错误启动');
    assert.deepEqual(h.counts(), [0, 0]);
    assert.deepEqual([h.state(owner), h.state(external)], ['received', 'received']);
    for (const row of host.status().projects) assert.match(row.offline_reason ?? '', /edge.*升级.*负责人/);
    h.poll({ lead_turns: true });
    host.machineBack(h.machine.id);
    await until(() => host.status().projects.filter(row => row.offline_reason?.includes('controller')).length === 2
      || h.counts().some(Boolean), '等待支持本机执行权的客户端');
    assert.deepEqual(h.counts(), [0, 0]);
    h.poll({ lead_turns: true, controller_turns: true });
    host.machineBack(h.machine.id);
    await until(() => h.state(owner) === 'processed' && h.state(external) === 'processed', '节点升级后两条消息各自续接');
    assert.deepEqual(h.counts(), [0, 2]);
    assert.deepEqual(h.commands.sort(), ['lead/readonly', 'router/controller']);
  } finally {
    await host.stop();
    h.close();
  }
});

for (const change of ['pinned login offline', 'reconnected', 'revoked machine', 'revoked login', 'lost capability'] as const) {
  test(`no launch with unavailable placement: ${change}`, async t => {
    const h = harness(t);
    let account: string | undefined;
    if (change === 'pinned login offline' || change === 'revoked login') {
      h.ledger.putMachineLogin({ machine: h.machine.id, executor: 'claude', tiers: {} }, USER);
      account = h.ledger.getMachineLogin(h.machine.id, 'claude')!.id;
      h.ledger.setProjectRouter(h.projectId, account, null, USER);
    }
    if (change !== 'pinned login offline' && change !== 'reconnected') h.poll({ lead_turns: true, controller_turns: true });
    const id = h.send(null);
    const host = h.open(() => { if (change === 'reconnected') h.poll({}); }, () => {
      if (change === 'revoked machine') h.ledger.setProjectMachines(h.projectId, [h.ledger.getMachine('h1')!.uid], USER);
      else if (change === 'revoked login') h.ledger.setProjectLogins(h.projectId, [], USER);
      else h.poll({ controller_turns: true });
    }, account);
    try {
      await host.start(1);
      await until(() => host.status().projects.some(row => row.offline_reason || row.remote_notice?.message === '项目已撤销登录授权')
        || h.counts().some(Boolean), '异步准备后的排队或错误启动');
      assert.deepEqual(h.counts(), [0, 0]);
      assert.equal(h.state(id), 'received');
      assert.equal(h.ledger.currentContext(h.projectId), undefined);
    } finally {
      await host.stop();
      h.close();
    }
  });
}

test('revoking controller access during launch never sends the stale grant', async t => {
  const h = harness(t);
  h.poll({ lead_turns: true, controller_turns: true });
  const id = h.send(null);
  const host = h.open(undefined, () => h.ledger.setProjectPlacement(h.projectId, { local_access: 'readonly' }, USER));
  try {
    await host.start(1);
    await until(() => h.state(id) === 'processed', '按最新授权处理消息');
    assert.deepEqual(h.commands, ['router/readonly']);
    assert.deepEqual(h.counts(), [0, 1]);
  } finally {
    await host.stop();
    h.close();
  }
});
