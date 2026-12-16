// Prevent replay after ambiguous delivery and loss of healthy sessions or queued work before delivery.
// A busy node must still deliver controls promptly and sample every active turn.
// Receipt of a start command must not preserve a revoked controller grant.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { routerScopeChoice, routerTargetReader } from '../service/router-target-reader.ts';
import { projectRouterCandidates } from '../service/router-accounts.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes, NodeCommandTimeout } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import { consoleApp } from './console-helpers.ts';
import { NODE_LEAD_TOOLS_PREFIX } from '../shared/node-protocol.ts';
import { fixture, NODES_TUNED, ROUTER_TUNED, USER } from './helpers.ts';

const FACTS = { node_id: 'a1b2c3d4e5f60708', name: 'remote-lead', hostname: 'remote-lead', platform: 'test' };
const remoteOnly = { find: async () => [], kill: async () => assert.fail('unexpected local process') };

function hostedLead(t: TestContext, graceMs = 4000, degraded = () => false, { commandTimeoutMs = 120, pollIntervalMs = 50, root = false, phasedReply = true } = {}) {
  const cut = new AbortController();
  const f = fixture(t, root ? { testHooks: { afterCommit(actions) {
    if (actions.includes('task.create')) cut.abort();
  } } } : {});
  const logs: string[] = [];
  const nodes = createNodes({
    ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 1000, log: (line) => logs.push(line),
    barriers: () => ({ degraded: degraded(), recovering: false }),
  });
  const registration = nodes.register(FACTS);
  const machine = nodes.approve(registration.code, USER)!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [machine.uid] }, USER);
  const leadId = root ? null : f.ledger.createLead(f.projectId, {
    name: '远程分管', charter: '管理项目', placement_mode: 'machine', placement_machines: [machine.uid],
  }, USER).id;
  const auth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
  const remote = createRemoteLeadTurns({
    ledger: f.ledger, nodes, leadTurnAuth: auth, toolNamesFor: () => [], pollIntervalMs,
    commandTimeoutMs, disconnectGraceMs: () => graceMs, log: (line) => logs.push(line),
  });
  const message = f.ledger.receiveMessage({
    projectId: f.projectId, leadId, channel: 'internal', externalId: 'remote-resilience', actor: 'test', text: 'private prompt',
  });
  const context = f.ledger.openContext({
    projectId: f.projectId, leadId, segmentId: f.ledger.ensureSegment(f.projectId, leadId).id,
    marker: 'remote-context', hostMachineUid: machine.uid, launch: {}, knowledge: [],
  });
  const changed: boolean[] = [];
  const unknown = Promise.withResolvers<void>();
  const defaults: Parameters<typeof remote.runner.runTurn>[0] = {
    projectId: f.projectId, leadId, machineId: machine.id, machineUid: machine.uid, localAccess: 'readonly',
    context: { ...context, session_ref: 'previous-session' }, message: f.ledger.getMessage(message.id), attached: [],
    material: null, knowledgeCatalog: '', inputText: 'private prompt', prompt: 'private prompt', spec: { claude: ['claude'], executor: 'claude' as const },
    turnTimeoutMs: 4000, onDraft: () => {},
    onStatusUnknown: (value) => { changed.push(value); if (value) unknown.resolve(); },
  };
  const poll = (cursor?: string, signal?: AbortSignal, controller = false) => nodes.poll(machine.id, {
    facts: FACTS, runs: [], cursor, capabilities: { lead_turns: true, controller_turns: controller, ...(phasedReply && { phased_reply: 1 as const }) },
  }, signal);
  const report = (id: string, result: unknown) => nodes.report(machine.id, id, true, result);
  return {
    ...f, f, cut, nodes, machine, auth, remote, logs, changed, unknown: unknown.promise, poll, report, defaults,
    run: (turnTimeoutMs = defaults.turnTimeoutMs) => remote.runner.runTurn({ ...defaults, turnTimeoutMs }),
  };
}

for (const dropped of [1, 3]) {
  test(`keeps one resumed lead turn when ${dropped} status replies time out`, { timeout: 8000 }, async (t) => {
    const h = hostedLead(t);
    const firstPoll = h.poll();
    const finished = h.run();
    const start = await firstPoll;
    assert.equal(start?.kind, 'lead_turn_start');
    const { turn_id } = start;
    const grant = h.remote.credentialForTurn(turn_id, h.machine.id)!;
    assert.equal(h.report(start.id, { turn_id, started: true, pid: null }), true);
    let cursor = start.id;
    let firstLate = '';
    for (let i = 0; i < dropped; i += 1) {
      const status = await h.poll(cursor);
      assert.equal(status?.kind, 'lead_turn_status');
      assert.equal(status.turn_id, turn_id);
      if (!firstLate) firstLate = status.id;
      cursor = status.id;
    }
    await h.unknown;
    assert.equal(h.remote.activeCount(), 1);
    assert.equal(h.auth.authenticate(grant.tools_token)?.turnId, turn_id);
    assert.equal((await h.run()).outcomeUnknown, true, 'a competing run cannot replace the live turn');
    assert.equal(h.auth.authenticate(grant.tools_token)?.turnId, turn_id);
    const again = await h.poll(cursor);
    assert.equal(again?.kind, 'lead_turn_status');
    assert.equal(again.turn_id, turn_id);
    assert.equal(h.report(firstLate, { turn_id, state: 'failed', error: 'private failure' }), false);
    assert.equal(h.report(again.id, { turn_id, state: 'completed', final_text: 'private reply' }), true);
    assert.equal((await finished).finalText, 'private reply');
    assert.deepEqual(h.changed, [true, false]);
    assert.equal(h.auth.activeCount(), 0);
    assert.equal(h.remote.activeCount(), 0);
    assert.ok(h.logs.some((line) => line.includes(`command_id=${firstLate}`) && line.includes(`turn_id=${turn_id}`) && line.endsWith('accepted:false')));
    assert.doesNotMatch(h.logs.join('\n'), /private prompt|private reply|private failure/);
  });
}

test('an uncertain start and a brief disconnect keep the original turn and grant', { timeout: 8000 }, async (t) => {
  const h = hostedLead(t);
  const broken = new AbortController();
  const startPoll = h.poll(undefined, broken.signal);
  const finished = h.run();
  const start = await startPoll;
  assert.equal(start?.kind, 'lead_turn_start');
  const { turn_id } = start;
  const grant = h.remote.credentialForTurn(turn_id, h.machine.id)!;
  broken.abort();
  await h.unknown;
  assert.equal(h.auth.authenticate(grant.tools_token), undefined);
  assert.equal(h.auth.activeCount(), 1);
  assert.equal(h.remote.activeCount(), 1);

  const status = await h.poll(start.id);
  assert.equal(status?.kind, 'lead_turn_status');
  assert.equal(status.turn_id, turn_id);
  assert.equal(h.auth.authenticate(grant.tools_token)?.turnId, turn_id);
  // The node can still be waiting on credentials during the first retry.
  assert.equal(h.report(status.id, { turn_id, state: 'missing' }), true);
  const recovered = await h.poll(status.id);
  assert.equal(recovered?.kind, 'lead_turn_status');
  assert.equal(recovered.turn_id, turn_id);
  assert.equal(h.report(recovered.id, { turn_id, state: 'completed', final_text: 'done' }), true);
  assert.equal((await finished).finalText, 'done');
  assert.deepEqual(h.changed, [true, false]);
});

for (const exit of [true, false]) {
  test(`lost running and two queued stops at 9699ms, exit proof=${exit}`, async t => {
    const h = hostedLead(t, 4000, undefined, { commandTimeoutMs: 10_000, pollIntervalMs: 1000, root: true });
    const app = await consoleApp(t, { f: h.f, nodes: h.nodes, leadTurnAuth: h.auth, remoteLeadTurns: h.remote });
    const create = (token: string, key: string, signal?: AbortSignal) => fetch(app.url + NODE_LEAD_TOOLS_PREFIX + '/call', {
      method: 'POST', signal, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'create_task', arguments: { title: 'root-after', goal: 'probe', operation_key: key } }),
    });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    t.mock.method(performance, 'now', () => Date.now());
    const advance = async (ms: number) => { t.mock.timers.tick(ms); await nextTurn(); };
    const first = h.poll();
    const run = () => h.run(60_000);
    const finished = run();
    const start = await first;
    assert.equal(start?.kind, 'lead_turn_start');
    const { turn_id } = start;
    const grant = h.remote.credentialForTurn(turn_id, h.machine.id)!;
    h.report(start.id, { turn_id, started: true });
    const lost = await h.poll(start.id);
    assert.equal(lost?.kind, 'lead_turn_status');
    const key = 'root-after-once';
    await assert.rejects(create(grant.tools_token, key, h.cut.signal), { name: 'AbortError' });
    const calls = () => h.ledger.routerTurnTrace(h.projectId, h.defaults.message.id, null).calls;
    const call = calls()[0]!;
    assert.equal(call.committed.filter(item => item.action === 'task.create').length, 1);
    const stop = () => h.remote.stopTurn(h.projectId, null);
    const stopping = Promise.all([stop(), stop()]);
    assert.equal(h.auth.authenticate(grant.tools_token), undefined);
    assert.equal(h.remote.credentialForTurn(turn_id, h.machine.id), null);
    assert.equal((await create(grant.tools_token, 'forbidden-write')).status, 401);
    await advance(2000);
    await stopping;
    await advance(2000);
    assert.equal(h.logs.filter(line => line.includes('phase=stop_unconfirmed')).length, 2);
    await advance(5699);
    assert.equal(h.nodes.connected(h.machine.id), true);
    const probe = await h.poll(lost.id);
    assert.equal(probe?.kind, 'lead_turn_status');
    h.report(probe.id, { turn_id, state: 'running' });
    await nextTurn();
    assert.equal(h.nodes.status().queued, 1, 'resend on recovery without sleeping away the last 301ms');
    const retry = await h.poll(probe.id);
    assert.equal(retry?.kind, 'lead_turn_stop');
    assert.equal(retry.turn_id, turn_id);
    h.report(retry.id, { stopped: false, state: 'running' });
    await nextTurn();
    assert.equal(h.nodes.status().queued, 1);
    const proof = await h.poll(retry.id);
    assert.equal(proof?.kind, 'lead_turn_status');
    assert.equal(proof.turn_id, turn_id);
    const interrupted = { turn_id, state: 'interrupted', exit_observed: true, exit_code: null };
    if (exit) { h.report(proof.id, interrupted); await nextTurn(); }
    await advance(301);
    assert.equal(h.remote.activeCount(), 0);
    const result = await finished;
    assert.equal(result.ok, false);
    assert.equal(result.interrupted, exit ? true : undefined);
    assert.equal(result.outcomeUnknown, exit ? undefined : true);
    h.remote.onNodePoll(h.machine.id);
    assert.equal(h.nodes.status().queued, 0, 'an acknowledged retry must not be rearmed on settlement');
    assert.deepEqual(h.ledger.leadStops.list(), []);
    assert.equal(h.report(lost.id, { turn_id, state: 'completed', final_text: 'late', confirmed_receipts: [call.id] }), false);
    assert.equal(h.report(proof.id, interrupted), false);
    assert.equal(h.auth.authenticate(grant.tools_token), undefined);
    assert.equal(calls()[0]?.receipt_confirmed, false);

    const next = run();
    const fresh = await h.poll(proof.id);
    assert.equal(fresh?.kind, 'lead_turn_start');
    assert.notEqual(fresh.turn_id, turn_id);
    h.report(fresh.id, { turn_id: fresh.turn_id, started: true });
    const token = h.remote.credentialForTurn(fresh.turn_id, h.machine.id)!.tools_token;
    assert.equal((await create(grant.tools_token, 'forbidden-write')).status, 401);
    assert.equal((await create(token, key)).status, 200);
    assert.equal(calls().length, 2);
    assert.equal(calls()[1]?.result_state, 'returned');
    assert.deepEqual(calls()[1]?.committed, []);
    assert.equal(h.ledger.listTasks({ projectId: h.projectId }).length, 1);
    const live = await h.poll(fresh.id);
    assert.equal(live?.kind, 'lead_turn_status');
    h.report(live.id, { turn_id: fresh.turn_id, state: 'completed', final_text: 'fresh' });
    assert.equal((await next).finalText, 'fresh');
  });
}

test('an expired verification can clean up only the old turn on the original machine', async t => {
  const h = hostedLead(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const first = h.poll();
  const finished = h.run();
  const start = await first;
  assert.equal(start?.kind, 'lead_turn_start');
  h.report(start.id, { turn_id: start.turn_id, started: true });
  const lost = await h.poll(start.id);
  assert.equal(lost?.kind, 'lead_turn_status');
  const stopping = h.remote.stopTurn(h.projectId, h.defaults.leadId);
  t.mock.timers.tick(120);
  await stopping;
  assert.equal((await finished).outcomeUnknown, true);
  const poll = () => h.remote.onNodePoll(h.machine.id);
  const original = h.ledger.getMachine;
  const replaced = t.mock.method(h.ledger, 'getMachine', (id: string) => ({ ...original(id), uid: 'different' }));
  poll();
  await nextTurn();
  assert.equal(h.nodes.status().queued, 0);
  replaced.mock.restore();
  t.mock.timers.tick(50);
  const next = h.run();
  const fresh = await h.poll(lost.id);
  assert.equal(fresh?.kind, 'lead_turn_start');
  poll();
  poll();
  assert.equal(h.nodes.status().queued, 1);
  const cleanup = await h.poll(fresh.id);
  assert.equal(cleanup?.kind, 'lead_turn_stop');
  assert.equal(cleanup.turn_id, start.turn_id);
  h.report(cleanup.id, { stopped: false, state: 'running' });
  await nextTurn();
  poll();
  assert.equal(h.nodes.status().queued, 0);
  h.report(fresh.id, { turn_id: fresh.turn_id, started: true });
  const probe = await h.poll(cleanup.id);
  assert.equal(probe?.kind, 'lead_turn_status');
  h.report(probe.id, { turn_id: fresh.turn_id, state: 'completed', final_text: 'still active' });
  assert.equal((await next).finalText, 'still active');
  assert.equal((await finished).outcomeUnknown, true);
});

test('accepting a stop command without exit evidence leaves the interrupted request unknown', { timeout: 8000 }, async (t) => {
  const h = hostedLead(t);
  const first = h.poll();
  const finished = h.run();
  const start = await first;
  assert.equal(start?.kind, 'lead_turn_start');
  h.report(start.id, { turn_id: start.turn_id, started: true });
  const status = await h.poll(start.id);
  assert.equal(status?.kind, 'lead_turn_status');
  h.report(status.id, { turn_id: start.turn_id, state: 'running' });
  const stopping = h.remote.stopTurn(h.projectId, h.defaults.leadId);
  const stop = await h.poll(status.id);
  assert.equal(stop?.kind, 'lead_turn_stop');
  h.report(stop.id, { stopped: true, state: 'interrupted' });
  await stopping;
  const probe = await h.poll(stop.id);
  assert.equal(probe?.kind, 'lead_turn_status');
  h.report(probe.id, { turn_id: start.turn_id, state: 'interrupted' });
  const result = await finished;
  assert.equal(result.outcomeUnknown, true);
  assert.equal(result.interrupted, undefined);
});

test('cancellation can verify exit while the original start acknowledgement is still missing', async (t) => {
  const h = hostedLead(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const first = h.poll();
  const finished = h.run();
  const start = await first;
  assert.equal(start?.kind, 'lead_turn_start');
  const stopping = h.remote.stopTurn(h.projectId, h.defaults.leadId);
  const stop = await h.poll(start.id);
  assert.equal(stop?.kind, 'lead_turn_stop');
  h.report(stop.id, { stopped: false, state: 'running' });
  await stopping;
  await nextTurn();
  assert.equal(h.nodes.status().queued, 1, 'verify exit without waiting for the old start timeout');
  const probe = await h.poll(stop.id);
  assert.equal(probe?.kind, 'lead_turn_status');
  h.report(probe.id, { turn_id: start.turn_id, state: 'interrupted', exit_observed: true, exit_code: null });
  assert.equal((await finished).interrupted, true);
  t.mock.timers.tick(120);
});

test('cancellation retries on the original turn if stop reached the node before registration', async (t) => {
  const h = hostedLead(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const first = h.poll();
  const finished = h.run();
  const start = await first;
  assert.equal(start?.kind, 'lead_turn_start');
  const stopping = h.remote.stopTurn(h.projectId, h.defaults.leadId);
  const stop = await h.poll(start.id);
  assert.equal(stop?.kind, 'lead_turn_stop');
  h.report(stop.id, { stopped: true, state: 'missing' });
  await stopping;
  const missing = await h.poll(stop.id);
  assert.equal(missing?.kind, 'lead_turn_status');
  h.report(missing.id, { turn_id: start.turn_id, state: 'missing' });
  await nextTurn();
  t.mock.timers.tick(50);
  const retried = await h.poll(missing.id);
  assert.equal(retried?.kind, 'lead_turn_stop');
  assert.equal(retried.turn_id, start.turn_id);
  h.report(retried.id, { stopped: false, state: 'running' });
  const exit = await h.poll(retried.id);
  assert.equal(exit?.kind, 'lead_turn_status');
  h.report(exit.id, { turn_id: start.turn_id, state: 'interrupted', exit_observed: true, exit_code: null });
  assert.equal((await finished).interrupted, true);
  t.mock.timers.tick(120);
});

for (const expiry of ['deadline', 'disconnect grace']) {
  test(`settles unknown at the ${expiry} and attempts to stop the original turn`, { timeout: 8000 }, async (t) => {
    const h = hostedLead(t, expiry === 'deadline' ? 4000 : 280);
    const startPoll = h.poll();
    const finished = h.run(expiry === 'deadline' ? 280 : 4000);
    const start = await startPoll;
    assert.equal(start?.kind, 'lead_turn_start');
    const { turn_id } = start;
    assert.equal(h.report(start.id, { turn_id, started: true, pid: null }), true);
    let cursor = start.id;
    for (;;) {
      const command = await h.poll(cursor);
      assert.ok(command);
      assert.ok(command.kind === 'lead_turn_status' || command.kind === 'lead_turn_stop');
      assert.equal(command.turn_id, turn_id);
      cursor = command.id;
      if (command.kind === 'lead_turn_stop') break;
    }
    assert.equal(h.report(cursor, { stopped: true, state: 'interrupted' }), true);
    const result = await finished;
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true, 'session host must not replay a message with an unknown outcome');
    assert.match(result.error!, expiry === 'deadline' ? /超时/ : /宽限期/);
    assert.equal(h.remote.activeCount(), 0);
    assert.equal(h.auth.activeCount(), 0);
  });
}

test('node command timeout reports the furthest observed delivery stage', { timeout: 8000 }, async (t) => {
  const h = hostedLead(t);
  const command = { kind: 'lead_turn_status' as const, turn_id: 'delivery-turn' };
  const check = (sent: Promise<unknown>, phase: NodeCommandTimeout['phase'], message: RegExp) =>
    assert.rejects(sent, (error: unknown) => error instanceof NodeCommandTimeout && error.phase === phase && message.test(error.message));
  const ready = h.poll();
  const named = h.nodes.send(h.machine.id, command, 1000);
  const initial = await ready;
  assert.ok(initial);
  assert.equal(h.report(initial.id, {}), true);
  await named;
  await check(h.nodes.send(h.machine.id, command, 40), 'queued', /尚未交付/);
  const unanswered = h.poll(initial.id);
  const unconfirmed = check(h.nodes.send(h.machine.id, command, 60), 'handed_out', /cursor/);
  const handed = await unanswered;
  assert.ok(handed);
  await unconfirmed;
  const next = h.poll(handed.id);
  const confirmed = check(h.nodes.send(h.machine.id, command, 60), 'received', /未在时限内回报/);
  const received = await next;
  assert.ok(received);
  const idle = h.poll(received.id);
  await confirmed;
  assert.equal(h.report(received.id, {}), false);
  assert.equal(await idle, null);
});

test('a disconnected node rejects a new start before delivery', async (t) => {
  const h = hostedLead(t);
  const result = await h.run();
  assert.equal(result.notDelivered, true);
  assert.equal(result.toolsAdmitted, 0);
  assert.deepEqual(h.changed, []);
  assert.equal(h.auth.activeCount(), 0);
});

test('dropping a handed-out start behind a ledger barrier preserves the original turn', async (t) => {
  let degraded = false;
  const h = hostedLead(t, 4000, () => degraded);
  const listening = h.poll();
  const finished = h.run();
  const start = await listening;
  assert.equal(start?.kind, 'lead_turn_start');
  degraded = true;
  assert.equal(await h.poll(start.id), null);
  await h.unknown;
  degraded = false;
  const status = await h.poll(start.id);
  assert.equal(status?.kind, 'lead_turn_status');
  assert.equal(status.turn_id, start.turn_id);
  h.report(status.id, { turn_id: start.turn_id, state: 'completed', final_text: 'original completed' });
  assert.equal((await finished).finalText, 'original completed');
});

test('a domain lead launch failure on its inherited binding only halts that lead', async (t) => {
  const h = hostedLead(t);
  const notices: string[] = [];
  const host = createSessionHost({
    ...ROUTER_TUNED, ledger: h.ledger, dataDir: h.dir, processes: remoteOnly, toolNames: [], turnTimeoutMs: () => 4000,
    launchWith: async () => h.defaults.spec, log: () => {}, onHalt: (reason) => notices.push(reason),
    remoteLeadTurn: {
      ...h.remote.runner,
      shouldHandle: () => ({ mode: 'machine', machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'readonly' }),
      resolveLaunch: async () => { throw new Error('account unavailable'); },
    },
  });
  try {
    await host.start(1);
    await nextTurn();
    assert.match(host.status().projects.find((row) => row.lead_id === h.defaults.leadId)?.error ?? '', /account unavailable/);
    assert.equal(host.status().error, null);
    assert.deepEqual(notices, []);
    assert.equal(h.ledger.getMessage(h.defaults.message.id).state, 'received');
  } finally {
    await host.stop();
  }
});

test('restart and lead retry leave a remote verification in flight until the node answers', async (t) => {
  const h = hostedLead(t);
  const { leadId, message } = h.defaults;
  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  let stops = 0;
  const host = createSessionHost({
    ...ROUTER_TUNED, ledger: h.ledger, dataDir: h.dir, processes: remoteOnly, toolNames: [], turnTimeoutMs: () => 600000,
    launchWith: async () => h.defaults.spec, log: () => {},
    remoteLeadTurn: {
      shouldHandle: () => ({ mode: 'machine', machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'readonly' }),
      async runTurn(args) {
        starts++;
        args.onStatusUnknown?.(true);
        inFlight.resolve();
        await release.promise;
        return { ok: true, replied: false };
      },
      async stopTurn() { stops++; },
    },
  });
  try {
    await host.start(1);
    await inFlight.promise;
    assert.deepEqual(h.ledger.markProcessingUnverified(host.isScopeBusy), []);
    host.retryLead(h.projectId, leadId);
    const restarted = host.restart();
    await nextTurn();
    assert.equal(host.status().restarting, false);
    await restarted;
    assert.deepEqual([starts, stops], [1, 0]);
    assert.equal(host.status().projects.find((p) => p.lead_id === leadId)?.remote_status_unknown, true);
    assert.equal(h.ledger.getMessage(message.id).state, 'processing');
    release.resolve();
    await nextTurn();
    assert.equal(h.ledger.getMessage(message.id).state, 'processed');
  } finally {
    release.resolve();
    await host.stop();
  }
});

for (const wake of ['timer', 'reclaim', 'offline recovery']) {
  test(`a start that timed out in the host queue resumes intact after ${wake}`, async (t) => {
    const h = hostedLead(t);
    const { context, message, leadId } = h.defaults;
    h.ledger.setContextRef(context.id, context.session_ref!);
    const second = h.ledger.receiveMessage({
      projectId: h.projectId, leadId, channel: 'console', externalId: 'next', actor: 'user', text: 'second',
    });
    const taken: string[] = [];
    const host = createSessionHost({
      ...ROUTER_TUNED, ledger: h.ledger, dataDir: h.dir, processes: remoteOnly, toolNames: [],
      launchWith: async () => h.defaults.spec, log: (line) => h.logs.push(line),
      turnTimeoutMs: () => 4000,
      remoteLeadTurn: { ...h.remote.runner, resolveLaunch: async () => h.defaults.spec },
      observer: {
        onQueued() {}, onTurnStart(id) { taken.push(id); }, onDraft() {}, onTool() {}, onTurnEnd() {},
      },
    });
    try {
      const initial = h.poll();
      const ready = h.nodes.send(h.machine.id, { kind: 'lead_turn_status', turn_id: 'ready' });
      h.report((await initial)!.id, {});
      await ready;
      h.nodes.onReclaim((id) => host.machineBack(id));
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      await host.start(1);
      await nextTurn();
      for (const [i, delay] of (wake === 'timer' ? [5000, 10000, 20000, 30000, 60000, 60000] : [5000]).entries()) {
        t.mock.timers.tick(120);
        await nextTurn();
        assert.equal(h.ledger.getContext(context.id)?.state, 'open', h.ledger.getContext(context.id)?.closed_reason ?? '');
        assert.equal(h.ledger.currentContext(h.projectId, leadId)?.session_ref, 'previous-session');
        assert.deepEqual([message.id, second.id].map((id) => h.ledger.getMessage(id).state), ['received', 'received']);
        const scope = host.status().projects.find((p) => p.lead_id === leadId)!;
        assert.equal(scope.error, null);
        assert.equal(scope.remote_notice?.kind, 'retrying');
        assert.equal(scope.remote_notice.attempts, i + 1);
        assert.equal(scope.remote_notice.next_retry_at, new Date(Date.now() + delay).toISOString());
        host.kick();
        await nextTurn();
        assert.deepEqual(taken, Array(i + 1).fill(message.id));
        if (wake === 'timer') {
          t.mock.timers.tick(delay);
          await nextTurn();
        }
      }
      if (wake !== 'timer') h.nodes.leave(h.machine.id);
      if (wake === 'offline recovery') {
        t.mock.timers.tick(5000);
        await nextTurn();
        const offline = host.status().projects.find((p) => p.lead_id === leadId)?.remote_notice;
        assert.equal(offline?.kind, 'offline');
        assert.equal(offline.next_retry_at, undefined);
      }
      const start = await h.poll();
      assert.equal(start?.kind, 'lead_turn_start');
      assert.equal(start.session_ref, 'previous-session');
      h.report(start.id, { turn_id: start.turn_id, started: true, pid: null });
      const status = await h.poll(start.id);
      assert.equal(status?.kind, 'lead_turn_status');
      h.report(status.id, { turn_id: start.turn_id, state: 'completed', final_text: 'first reply' });
      const next = await h.poll(status.id);
      assert.equal(next?.kind, 'lead_turn_start');
      h.report(next.id, { turn_id: next.turn_id, started: true, pid: null });
      const nextStatus = await h.poll(next.id);
      assert.equal(nextStatus?.kind, 'lead_turn_status');
      h.report(nextStatus.id, { turn_id: next.turn_id, state: 'completed', final_text: 'second reply' });
      await nextTurn();
      assert.deepEqual([message.id, second.id].map((id) => h.ledger.getMessage(id).state), ['processed', 'processed']);
      assert.equal(host.status().projects.find((p) => p.lead_id === leadId)?.remote_notice, null);
    } finally {
      const stopping = host.stop();
      t.mock.timers.tick(60000);
      t.mock.timers.reset();
      await stopping;
    }
  });
}

test('session host keeps the resumed message processing and settles it once when verification expires', { timeout: 8000 }, async (t) => {
  const h = hostedLead(t);
  const { context, message, leadId } = h.defaults;
  h.ledger.setContextRef(context.id, context.session_ref!);
  const verifying = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<string>();
  const host = createSessionHost({
    ...ROUTER_TUNED, ledger: h.ledger, dataDir: h.dir, toolNames: [],
    launchWith: async () => h.defaults.spec,
    turnTimeoutMs: () => 500, pollMs: 20, log: () => {},
    remoteLeadTurn: {
      ...h.remote.runner,
      resolveLaunch: async () => h.defaults.spec,
      runTurn: (args) => h.remote.runner.runTurn({
        ...args,
        onStatusUnknown: (unknown) => { args.onStatusUnknown?.(unknown); if (unknown) verifying.resolve(); },
      }),
    },
    observer: {
      onQueued() {}, onTurnStart() {}, onDraft() {}, onTool() {},
      onTurnEnd(id, state) { if (id === message.id) ended.resolve(state); },
    },
  });
  try {
    const firstPoll = h.poll();
    await host.start(1);
    host.kick(message.id);
    const start = await firstPoll;
    assert.equal(start?.kind, 'lead_turn_start', JSON.stringify(host.status().projects));
    assert.equal(start.session_ref, 'previous-session');
    assert.equal(h.report(start.id, { turn_id: start.turn_id, started: true, pid: null }), true);
    const status = await h.poll(start.id);
    assert.equal(status?.kind, 'lead_turn_status');
    await verifying.promise;
    assert.equal(h.ledger.getMessage(message.id).state, 'processing');
    assert.equal(host.status().projects.find((scope) => scope.lead_id === leadId)?.remote_status_unknown, true);
    let cursor = status.id;
    for (;;) {
      const command = await h.poll(cursor);
      assert.ok(command?.kind === 'lead_turn_status' || command?.kind === 'lead_turn_stop');
      assert.equal(command.turn_id, start.turn_id);
      cursor = command.id;
      if (command.kind === 'lead_turn_stop') break;
    }
    assert.equal(h.report(cursor, { stopped: true, state: 'interrupted' }), true);
    assert.equal(await ended.promise, 'unverified');
    assert.equal(h.ledger.getMessage(message.id).state, 'unverified');
    assert.equal(await h.poll(cursor), null, 'no automatic resume for the unsettled original outcome');
    assert.equal(host.status().projects.find((scope) => scope.lead_id === leadId)?.remote_status_unknown, false);
  } finally {
    await host.stop();
  }
});

test('lead controls overtake queued status in FIFO order while status still gets a turn', async (t) => {
  const h = hostedLead(t);
  const firstPoll = h.poll();
  const send = (command: Parameters<typeof h.nodes.send>[1]) => h.nodes.send(h.machine.id, command);
  const status = (turn_id: string) => send({ kind: 'lead_turn_status', turn_id });
  const first = status('in-flight');
  const held = (await firstPoll)!;
  const statuses = ['one', 'two'].map(status);
  const controls = [
    send({ kind: 'lead_turn_steer', turn_id: 'steer', text: 'hello' }),
    send({ kind: 'lead_turn_start', turn_id: 'start', project_id: h.projectId, lead_id: h.defaults.leadId,
      executor: 'claude', local_access: 'readonly', system_prompt: '', input_text: '', marker: 'test', tools_names: [], timeout_ms: 4000 }),
    send({ kind: 'lead_turn_stop', turn_id: 'stop' }),
  ];
  const tail = Array.from({ length: 16 }, (_, i) => 'tail-' + i);
  controls.push(...tail.map(turn_id => send({ kind: 'lead_turn_stop', turn_id })));
  let cursor = held.id;
  const order: string[] = [];
  for (let i = 0; i < statuses.length + controls.length; i++) {
    const cmd = await h.poll(cursor);
    assert.ok(cmd && 'turn_id' in cmd);
    order.push(cmd.turn_id);
    cursor = cmd.id;
    assert.equal(h.report(cmd.id, cmd.turn_id), true);
  }
  assert.deepEqual(order.slice(0, 3), ['steer', 'start', 'stop']);
  assert.ok(order.indexOf('two') < order.indexOf(tail.at(-1)!));
  assert.deepEqual(order.filter(id => id === 'one' || id === 'two'), ['one', 'two']);
  assert.deepEqual(order.filter(id => id !== 'one' && id !== 'two'), ['steer', 'start', 'stop', ...tail]);
  assert.equal(h.report(held.id, 'received before controls'), true);
  assert.equal(h.report(held.id, 'duplicate'), false);
  assert.equal(await first, 'received before controls');
  await Promise.all([...statuses, ...controls]);
});

test('queued probes share a report, keep each caller deadline and never reuse an in-flight probe', async (t) => {
  const h = hostedLead(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cmd = { kind: 'lead_turn_status' as const, turn_id: 'same' };
  const probe = (ms: number) => h.nodes.send(h.machine.id, cmd, ms);
  const listening = h.poll();
  const inFlight = probe(500);
  const first = (await listening)!;
  const short = assert.rejects(probe(50), (err: unknown) => err instanceof NodeCommandTimeout && err.phase === 'queued');
  const longer = [probe(200), probe(300)];
  assert.equal(h.nodes.status().queued, 1);
  t.mock.timers.tick(50);
  await short;
  const shared = (await h.poll(first.id))!;
  assert.notEqual(shared.id, first.id);
  assert.equal(h.report(shared.id, 'new reading'), true);
  assert.deepEqual(await Promise.all(longer), ['new reading', 'new reading']);
  assert.equal(h.report(first.id, 'older reading'), true);
  assert.equal(await inFlight, 'older reading');
  assert.equal(h.nodes.status().queued, 0);
});

test('healthy polling slows within its budget and wakes for steer and stop', async (t) => {
  const h = hostedLead(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const listening = h.poll();
  const finished = h.remote.runner.runTurn({ ...h.defaults, spec: { ...h.defaults.spec, executor: 'codex' } });
  const start = await listening;
  assert.equal(start?.kind, 'lead_turn_start');
  h.report(start.id, { started: true, turn_id: start.turn_id });
  let cursor = start.id;
  const running = async () => {
    const probe = await h.poll(cursor);
    assert.equal(probe?.kind, 'lead_turn_status');
    cursor = probe.id;
    h.report(cursor, { turn_id: start.turn_id, state: 'running', init_seen: true });
    await nextTurn();
  };
  await running();
  for (const delay of [50, 100, 120]) {
    t.mock.timers.tick(delay - 1);
    await nextTurn();
    assert.equal(h.nodes.status().queued, 0, 'next status before the interval elapsed');
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(h.nodes.status().queued, 1);
    await running();
  }
  const steering = h.remote.steerTurn(h.projectId, h.defaults.leadId, 'update', []);
  const steer = await h.poll(cursor);
  assert.equal(steer?.kind, 'lead_turn_steer');
  h.report(steer.id, { steered: true });
  assert.equal((await steering).steered, true);
  cursor = steer.id;
  await running();
  const stopping = h.remote.stopTurn(h.projectId, h.defaults.leadId);
  const stop = await h.poll(cursor);
  assert.equal(stop?.kind, 'lead_turn_stop');
  const [received, unconfirmed] = ['A'.repeat(26), 'B'.repeat(26)];
  for (const id of [received!, unconfirmed!]) {
    h.ledger.startRouterCall({ id, name: 'get_project', request: '{}', projectId: h.projectId,
      messageId: h.defaults.message.id, messageIds: [h.defaults.message.id], contextId: h.defaults.context.id });
    h.ledger.finishRouterCall(id, 'returned', '{}');
  }
  h.report(stop.id, { confirmed_receipts: [unconfirmed] });
  await stopping;
  const proof = await h.poll(stop.id);
  assert.equal(proof?.kind, 'lead_turn_status');
  h.report(proof.id, { turn_id: start.turn_id, state: 'interrupted', exit_code: null, exit_observed: true,
    confirmed_receipts: [received] });
  assert.equal((await finished).interrupted, true);
  assert.equal(h.ledger.routerCall(h.projectId, received!)?.receipt_confirmed, true);
  assert.equal(h.ledger.routerCall(h.projectId, unconfirmed!)?.receipt_confirmed, false);
});

test('a steady polling interval is clipped at the turn deadline', async (t) => {
  const h = hostedLead(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const listening = h.poll();
  const finished = h.run(125);
  const start = await listening;
  assert.equal(start?.kind, 'lead_turn_start');
  h.report(start.id, { started: true, turn_id: start.turn_id });
  let cursor = start.id;
  for (const delay of [50, 75]) {
    const cmd = await h.poll(cursor);
    assert.equal(cmd?.kind, 'lead_turn_status');
    cursor = cmd.id;
    h.report(cmd.id, { state: 'running', turn_id: start.turn_id });
    await nextTurn();
    t.mock.timers.tick(delay);
    await nextTurn();
    assert.equal(h.nodes.status().queued, 1);
  }
  const stop = await h.poll(cursor);
  assert.equal(stop?.kind, 'lead_turn_stop');
  h.report(stop.id, {});
  assert.equal((await finished).outcomeUnknown, true);
});

test('concurrent router and lead on one machine can stop and complete independently', async t => {
  const h = hostedLead(t);
  const first = h.poll();
  const lead = h.run();
  const a = await first;
  assert.equal(a?.kind, 'lead_turn_start');
  const message = h.ledger.receiveMessage({ projectId: h.projectId, leadId: null, channel: 'internal',
    externalId: 'concurrent-root', actor: 'test', text: 'root' });
  const context = h.ledger.openContext({ projectId: h.projectId, leadId: null,
    segmentId: h.ledger.ensureSegment(h.projectId, null).id, marker: 'root', hostMachineUid: h.machine.uid,
    launch: {}, knowledge: [] });
  const root = h.remote.runner.runTurn({ ...h.defaults, context, leadId: null, message: h.ledger.getMessage(message.id) });
  const b = await h.poll(a.id);
  assert.equal(b?.kind, 'lead_turn_start');
  const grant = h.remote.credentialForTurn(b.turn_id, h.machine.id)!;
  const stopping = h.remote.stopTurn(h.projectId, h.defaults.leadId);
  const stop = await h.poll(b.id);
  assert.equal(stop?.kind, 'lead_turn_stop');
  assert.equal(stop.turn_id, a.turn_id);
  assert.equal(h.auth.authenticate(grant.tools_token)?.turnId, b.turn_id);
  assert.equal(h.remote.activeCount(), 2);
  h.report(b.id, { turn_id: b.turn_id, started: true });
  const probe = await h.poll(stop.id);
  assert.equal(probe?.kind, 'lead_turn_status');
  assert.equal(probe.turn_id, b.turn_id);
  h.report(probe.id, { turn_id: b.turn_id, state: 'completed', final_text: 'done' });
  assert.equal((await root).finalText, 'done');
  assert.equal(h.ledger.leadStops.list()[0]?.turnId, a.turn_id);
  h.report(stop.id, { stopped: false, state: 'running' });
  await stopping;
  const proof = await h.poll(probe.id);
  assert.equal(proof?.kind, 'lead_turn_status');
  assert.equal(proof.turn_id, a.turn_id);
  h.report(proof.id, { turn_id: a.turn_id, state: 'interrupted', exit_observed: true, exit_code: null });
  assert.equal((await lead).interrupted, true);
  assert.deepEqual(h.ledger.leadStops.list(), []);
});

for (const change of ['login identity', 'controller access', 'missing identity', 'stale report', 'probe error']) {
  test(`a named account cannot reclaim the turn credential after changing ${change}`, async t => {
    const h = hostedLead(t);
    const { ledger, machine, projectId, defaults: { leadId } } = h;
    const identity = { quotaOwner: 'fixture-owner' };
    ledger.putMachineLogin({ machine: machine.id, executor: 'gemini', tiers: {} }, USER);
    const login = ledger.getMachineLogin(machine.id, 'gemini')!;
    ledger.noteMachineIdentity(login.id, identity);
    const logins = { list: () => ledger.listMachineLogins(), get: (id: string) => ledger.getMachineLoginById(id) };
    const group = projectRouterCandidates(ledger, logins, projectId).find(c => c.subscription)!;
    ledger.updateLead(leadId!, { router_account: group.id, local_access: 'controller' }, USER);
    let changed = false;
    const nodes = { ...h.nodes, reportedExecutors: () => ({
      at: new Date(changed && change === 'stale report' ? 0 : Date.now()).toISOString(),
      executors: [{ executor: 'gemini', installed: true, logged_in: true, version: '1.5.9',
        identity: changed && change === 'missing identity' ? undefined : identity,
        ...(changed && change === 'probe error' && {error: 'probe failed'}) }],
    }) };
    const remote = createRemoteLeadTurns({ ledger, nodes, logins, leadTurnAuth: h.auth, toolNamesFor: () => [] });
    const firstPoll = h.poll(undefined, undefined, true);
    const target = routerTargetReader(ledger, logins, nodes)(projectId, leadId, routerScopeChoice(ledger, projectId, leadId));
    assert.equal(target.account_id, login.id);
    assert.equal(target.machineUid, machine.uid);
    assert.equal(target.problem, null);
    const spec = { ...h.defaults.spec, executor: 'gemini' as const, target, account: login.id, loginGeneration: ledger.quotaGeneration(login.id) };
    const running = remote.runner.runTurn({ ...h.defaults, localAccess: 'controller', spec });
    const start = await firstPoll;
    assert.equal(start?.kind, 'lead_turn_start');
    assert.equal(start.local_access, 'controller');
    if (change === 'login identity') {
      assert.ok(remote.credentialForTurn(start.turn_id, machine.id));
      h.auth.recordToolCall(start.turn_id);
      ledger.noteMachineIdentity(login.id, { quotaOwner: 'different-owner' });
    } else if (change === 'controller access') ledger.updateLead(leadId!, { local_access: 'readonly' }, USER);
    else changed = true;
    const stale = remote.credentialForTurn(start.turn_id, machine.id);
    if (change === 'login identity') ledger.noteMachineIdentity(login.id, identity);
    else if (change === 'controller access') ledger.updateLead(leadId!, { local_access: 'controller' }, USER);
    else changed = false;
    const restored = remote.credentialForTurn(start.turn_id, machine.id);
    h.report(start.id, { turn_id: start.turn_id, started: false, error: 'credential unavailable' });
    const result = await running;
    assert.equal(result.toolsAdmitted, change === 'login identity' ? 1 : 0);
    assert.ok(stale === null);
    assert.ok(restored === null);
  });
}

for (const change of ['project access', 'lead access', 'location', 'machine grant', 'node capability', 'registration', 'external']) {
  test(`a turn without a named login rechecks ${change} before credential pickup`, async t => {
    const h = hostedLead(t, 4000, undefined, { root: change === 'project access' });
    const { ledger, projectId, machine, remote, defaults: { leadId } } = h;
    const grant = (local_access: 'controller' | 'readonly') => leadId
      ? ledger.updateLead(leadId, { local_access }, USER)
      : ledger.setProjectPlacement(projectId, { local_access }, USER);
    grant('controller');
    const external = change === 'external';
    ledger.setWhitelist({ trigger: ['inbound:src'] }, USER);
    const message = external ? ledger.getMessage(ledger.receiveMessage({
      projectId, leadId, channel: 'trigger', actor: 'inbound:src', externalId: 'inbound', text: '查状态',
    }).id) : h.defaults.message;
    const poll = h.poll(undefined, undefined, true);
    const running = remote.runner.runTurn({ ...h.defaults, message, localAccess: 'controller' });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    assert.equal(start.local_access, external ? 'readonly' : 'controller');
    const abort = new AbortController();
    const replacement = change === 'registration' ? t.mock.method(ledger, 'getMachine', () => ({ ...machine, uid: 'new' })) : null;
    if (change === 'location') ledger.updateLead(leadId!, { placement_mode: 'host' }, USER);
    else if (change === 'machine grant') ledger.setProjectMachines(projectId, [ledger.getMachine('h1')!.uid], USER);
    else if (change === 'node capability') void h.poll(start.id, abort.signal);
    else if (!replacement) grant('readonly');
    const received = !!remote.credentialForTurn(start.turn_id, machine.id);
    const active = h.auth.activeCount();
    replacement?.mock.restore();
    grant('controller');
    const repeated = !!remote.credentialForTurn(start.turn_id, machine.id);
    h.report(start.id, { turn_id: start.turn_id, started: false, error: 'credential check complete' });
    abort.abort();
    await running;
    assert.equal(received, external);
    assert.equal(active, external ? 1 : 0);
    assert.equal(repeated, external);
  });
}

test('revocation during remote credential lookup rejects the first tool call before argument capture', async t => {
  const h = hostedLead(t, 4000, undefined, { root: true });
  const app = await consoleApp(t, { f: h.f, nodes: h.nodes, leadTurnAuth: h.auth, remoteLeadTurns: h.remote });
  h.ledger.setProjectPlacement(h.projectId, { local_access: 'controller' }, USER);
  const poll = h.poll(undefined, undefined, true);
  const running = h.remote.runner.runTurn({ ...h.defaults, localAccess: 'controller' });
  const start = await poll;
  assert.equal(start?.kind, 'lead_turn_start');
  const { turn_id } = start;
  const grant = h.remote.credentialForTurn(turn_id, h.machine.id)!;
  h.ledger.setProjectPlacement(h.projectId, { local_access: 'readonly' }, USER);
  const result = await app.post(NODE_LEAD_TOOLS_PREFIX + '/call', {
    name: 'get_project', arguments: { probe: 'never record this' },
  }, { Authorization: 'Bearer ' + grant.tools_token });
  h.report(start.id, { turn_id, started: false, error: 'grant revoked' });
  await running;
  assert.equal(h.ledger.routerTurnTrace(h.projectId, h.defaults.message.id, null).calls.length, 0);
  assert.equal((await result.json() as { isError?: boolean }).isError, true);
});

for (const phased of [false, true]) {
  test(`phased lead rejects ${phased ? 'missing final text' : 'unclassified legacy output'} without replay`, async (t) => {
    const h = hostedLead(t);
    const first = h.poll();
    const drafts: string[] = [];
    const frames: unknown[] = [];
    const result = h.remote.runner.runTurn({
      ...h.defaults, spec: { claude: ['codex'], executor: 'codex' },
      onDraft: text => drafts.push(text), onProcessEvents: event => frames.push(event),
    });
    const start = await first;
    assert.equal(start?.kind, 'lead_turn_start');
    const { turn_id } = start;
    h.report(start.id, { turn_id, started: true, pid: null });
    const probe = await h.poll(start.id);
    assert.equal(probe?.kind, 'lead_turn_status');
    h.report(probe.id, { turn_id, state: 'completed', init_seen: true,
      ...(phased ? { phased_reply: 1, draft: '半句' } : { draft: 'UNKNOWN', final_text: 'UNKNOWN',
        events: [{ seq: 1, event: { kind: 'text', text: 'UNKNOWN' } }] }),
    });
    const terminal = await result;
    assert.equal(terminal.ok, false);
    assert.equal(terminal.outcomeUnknown, true);
    assert.doesNotMatch(JSON.stringify({ terminal, drafts, frames }), /UNKNOWN/);
    assert.equal(h.nodes.status().queued, 0);
  });
}

test('a legacy node cannot start phased work or receive credentials before upgrading', async t => {
  const h = hostedLead(t, 4000, () => false, { phasedReply: false });
  const abort = new AbortController();
  const poll = h.poll(undefined, abort.signal);
  const result = await h.remote.runner.runTurn({ ...h.defaults, spec: { claude: ['codex'], executor: 'codex' } });
  abort.abort();
  assert.equal(await poll, null);
  assert.equal(result.notDelivered, true);
  assert.match(result.error!, /升级/);
  assert.equal(h.auth.activeCount(), 0);
  assert.equal(h.nodes.status().queued, 0);
});
