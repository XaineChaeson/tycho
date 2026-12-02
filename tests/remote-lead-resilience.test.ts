import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes, NodeCommandTimeout } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import { fixture, NODES_TUNED, ROUTER_TUNED, USER } from './helpers.ts';

const FACTS = { node_id: 'a1b2c3d4e5f60708', name: 'remote-lead', hostname: 'remote-lead', platform: 'test' };

function hostedLead(t: TestContext, graceMs = 4000) {
  const f = fixture(t);
  const logs: string[] = [];
  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 1000, log: (line) => logs.push(line) });
  const registration = nodes.register(FACTS);
  const machine = nodes.approve(registration.code, USER)!;
  const lead = f.ledger.createLead(f.projectId, {
    name: '远程分管', charter: '管理项目', placement_mode: 'machine', placement_machines: [machine.uid],
  }, USER);
  const auth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
  const remote = createRemoteLeadTurns({
    ledger: f.ledger, nodes, leadTurnAuth: auth, toolNamesFor: () => [], pollIntervalMs: 50,
    commandTimeoutMs: 120, disconnectGraceMs: () => graceMs, log: (line) => logs.push(line),
  });
  const message = f.ledger.receiveMessage({
    projectId: f.projectId, leadId: lead.id, channel: 'internal', externalId: 'remote-resilience', actor: 'test', text: 'private prompt',
  });
  const context = f.ledger.openContext({
    projectId: f.projectId, leadId: lead.id, segmentId: f.ledger.ensureSegment(f.projectId, lead.id).id,
    marker: 'remote-context', hostMachineUid: machine.uid, launch: {}, knowledge: [],
  });
  const changed: boolean[] = [];
  const unknown = Promise.withResolvers<void>();
  const defaults: Parameters<typeof remote.runner.runTurn>[0] = {
    projectId: f.projectId, leadId: lead.id, machineId: machine.id, machineUid: machine.uid, localAccess: 'readonly',
    context: { ...context, session_ref: 'previous-session' }, message: f.ledger.getMessage(message.id), attached: [],
    material: null, knowledgeCatalog: '', inputText: 'private prompt', prompt: 'private prompt', spec: { claude: ['claude'] },
    turnTimeoutMs: 4000, onDraft: () => {},
    onStatusUnknown: (value) => { changed.push(value); if (value) unknown.resolve(); },
  };
  const poll = (cursor?: string, signal?: AbortSignal) => nodes.poll(machine.id, {
    facts: FACTS, runs: [], cursor, capabilities: { lead_turns: true },
  }, signal);
  const report = (id: string, result: unknown) => nodes.report(machine.id, id, true, result);
  return {
    ...f, nodes, machine, auth, remote, logs, changed, unknown: unknown.promise, poll, report, defaults,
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
