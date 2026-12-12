// A stop must outlive the Host without reviving the turn, its tool grants or its input.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { recordInterrupts } from '../service/lead-stops.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import type { Ledger } from '../service/ledger.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

const facts = { node_id: 'a1b2c3d4e5f60708', name: 'remote', hostname: 'test', platform: 'test' };
const epoch = 1_800_000_000_000;

function setup(t: TestContext) {
  const f = fixture(t);
  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, log() {} });
  const machine = nodes.approve(nodes.register(facts).code, USER)!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [machine.uid] }, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: '远程分管', charter: '项目', placement_mode: 'machine', placement_machines: [machine.uid],
  }, USER);
  let now = epoch;
  function restart(ledger: Ledger) {
    const nodes = createNodes({ ...NODES_TUNED, ledger, log() {} });
    const auth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
    const remote = createRemoteLeadTurns({
      ledger, nodes, leadTurnAuth: auth, toolNamesFor: () => [], now: () => now, log() {},
    });
    function poll(cursor?: string, id = machine.id, info = facts) {
      const pending = nodes.poll(id, { facts: info, runs: [], capabilities: { lead_turns: true }, cursor });
      remote.onNodePoll(id);
      return pending;
    }
    return { nodes, remote, auth, poll };
  }
  return { f, machine, lead, restart, at: (ms: number) => { now = epoch + ms; } };
}

for (const root of [true, false]) for (const cut of ['before-send', 'after-unknown']) {
  test(`replacement Host resumes only the ${root ? 'router' : 'lead'} stop, ${cut}`, async t => {
    const { f, machine, lead, at, restart } = setup(t);
    const msg = f.ledger.receiveMessage({ projectId: f.projectId, leadId: root ? null : lead.id,
      channel: 'internal', externalId: 'one', actor: 'test', text: 'private request' });
    f.ledger.close();
    const child = spawnSync(process.execPath, [join(import.meta.dirname, 'remote-stop-host.ts'), f.dir,
      f.projectId, machine.id, root ? 'root' : lead.id, cut, String(epoch)], {
      encoding: 'utf8', timeout: 20_000, env: { ...process.env, TYCHO_DATA: f.dir, TYCHO_PREFIX: join(f.dir, 'prefix') },
    });
    assert.equal(child.status, cut === 'before-send' ? 77 : 0, child.stderr);
    const { turn, lost, token } = JSON.parse(child.stdout);
    const db = f.open();
    assert.deepEqual(db.leadStops.list(), [{
      turnId: turn, machineId: machine.id, machineUid: machine.uid, expiresAt: epoch + 30_000,
    }]);
    assert.equal(db.getMessage(msg.id).state, cut === 'before-send' ? 'processing' : 'unverified');
    db.markProcessingUnverified();
    assert.equal(db.getMessage(msg.id).state, 'unverified');
    at(root ? 17_327 : 21_144);
    const one = restart(db);
    assert.equal(one.auth.authenticate(token), undefined);
    assert.equal(one.remote.credentialForTurn(turn, machine.id), null);
    assert.equal(one.remote.activeCount(), 0);
    assert.equal(one.nodes.report(machine.id, lost, true, { turn_id: turn, state: 'completed' }), false);
    const pending = one.poll();
    assert.equal(one.nodes.status().inFlight, 1);
    one.remote.onNodePoll(machine.id);
    assert.equal(one.nodes.status().queued, 0);
    const first = await pending;
    assert.equal(first?.kind, 'lead_turn_stop');
    assert.equal(first.turn_id, turn);
    db.close();
    at(29_999);
    const next = f.open();
    const two = restart(next);
    const retry = await two.poll(first.id);
    assert.equal(retry?.kind, 'lead_turn_stop');
    assert.equal(retry.turn_id, turn);
    assert.equal(two.nodes.report(machine.id, first.id, true, { stopped: true, state: 'interrupted' }), false);
    assert.equal(two.nodes.report(machine.id, retry.id, true, { stopped: false, state: 'running' }), true);
    await nextTurn();
    assert.equal(next.getMessage(msg.id).state, 'unverified');
    assert.equal(next.hasReceivedMessage(f.projectId, root ? null : lead.id), false);
    assert.deepEqual(next.leadStops.list(), []);
    next.close();
    const three = restart(f.open());
    void three.poll();
    assert.equal(three.nodes.status().inFlight, 0);
  });
}

test('pending stops stay separate and queued redelivery rechecks UID and the exclusive deadline', async t => {
  const { f, machine, at, restart } = setup(t);
  const otherFacts = { ...facts, name: 'other', node_id: 'a2b2c3d4e5f60708' };
  const registrations = createNodes({ ...NODES_TUNED, ledger: f.ledger, log() {} });
  const other = registrations.approve(registrations.register(otherFacts).code, USER)!;
  const target = { machineId: machine.id, machineUid: machine.uid, expiresAt: epoch + 30_000 };
  const store = f.ledger.leadStops;
  for (const turnId of ['a', 'b', 'c']) store.put({ ...target, turnId });
  store.put({ ...target, turnId: 'c', expiresAt: epoch + 60_000 });
  assert.equal(store.list().length, 3);
  const h = restart(f.ledger);
  const unrelated = h.poll(undefined, other.id, otherFacts);
  const sent = h.nodes.send(other.id, { kind: 'lead_turn_status', turn_id: 'other' });
  const probe = await unrelated;
  assert.equal(probe?.kind, 'lead_turn_status');
  h.nodes.report(other.id, probe.id, true, {});
  await sent;
  at(29_900);
  const first = await h.poll();
  assert.equal(first?.kind, 'lead_turn_stop');
  assert.equal(h.nodes.status().queued, 2);
  const replacement = t.mock.method(f.ledger, 'getMachine', () => ({ ...machine, uid: 'new' }));
  void h.poll(first.id);
  assert.equal(h.nodes.status().queued, 0);
  assert.equal(h.nodes.status().inFlight, 1);
  replacement.mock.restore();
  at(30_000);
  h.remote.onNodePoll(machine.id);
  assert.deepEqual(store.list(), []);
  h.nodes.report(machine.id, first.id, true, { state: 'running', stopped: false });
  await nextTurn();
  assert.deepEqual(store.list(), []);
});

test('expiry needs no reconnect, and a restart at the deadline cannot renew it', t => {
  const { f, machine, at, restart } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const put = () => f.ledger.leadStops.put({
    machineId: machine.id, machineUid: machine.uid, turnId: 'expired', expiresAt: epoch + 30_000,
  });
  put();
  restart(f.ledger);
  at(30_000);
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.ledger.leadStops.list(), []);
  put();
  f.ledger.close();
  const db = f.open();
  const h = restart(db);
  void h.poll();
  assert.equal(h.nodes.status().inFlight, 0);
  assert.deepEqual(db.leadStops.list(), []);
});

test('scoped Console interruption rolls back the audit and intent together', t => {
  const { f, machine, lead } = setup(t);
  const scopes = [null, lead.id].map(lead_id => {
    const msg = f.ledger.receiveMessage({ projectId: f.projectId, leadId: lead_id,
      channel: 'internal', externalId: lead_id ?? 'root', actor: 'test', text: 'private' });
    return { project_id: f.projectId, lead_id, turn: msg.id };
  });
  const record = (projectId: string, leadId: string | null) => {
    assert.equal(projectId, f.projectId);
    f.ledger.leadStops.put({ turnId: leadId ?? 'root', machineId: machine.id, machineUid: machine.uid, expiresAt: epoch + 30_000 });
  };
  const audits = () => f.peek("SELECT id FROM change WHERE action = 'message.interrupt'").length;
  assert.throws(() => recordInterrupts(f.ledger, scopes, f.projectId, undefined, 'user', (id, leadId) => {
    record(id, leadId);
    if (leadId) throw new Error('rollback');
  }), /rollback/);
  assert.equal(audits(), 0);
  assert.deepEqual(f.ledger.leadStops.list(), []);
  recordInterrupts(f.ledger, scopes, f.projectId, null, 'user', record);
  assert.equal(audits(), 1);
  assert.deepEqual(f.ledger.leadStops.list().map(s => s.turnId), ['root']);
  recordInterrupts(f.ledger, scopes, f.projectId, lead.id, 'user', record);
  assert.equal(audits(), 2);
  assert.deepEqual(new Set(f.ledger.leadStops.list().map(s => s.turnId)), new Set(['root', lead.id]));
});

test('a stop that lost its cursor cannot leave the queue at the deadline', async t => {
  const { f, machine, at, restart } = setup(t);
  f.ledger.leadStops.put({ turnId: 'old', machineId: machine.id, machineUid: machine.uid, expiresAt: epoch + 30_000 });
  const h = restart(f.ledger);
  const stop = await h.poll();
  assert.equal(stop?.kind, 'lead_turn_stop');
  const ordinary = h.nodes.send(machine.id, { kind: 'lead_turn_status', turn_id: 'unrelated' });
  at(30_000);
  const fresh = await h.poll();
  assert.equal(fresh?.kind, 'lead_turn_status');
  assert.equal(fresh.turn_id, 'unrelated');
  assert.equal(h.nodes.report(machine.id, stop.id, true, { state: 'running', stopped: false }), false);
  h.nodes.report(machine.id, fresh.id, true, {});
  await ordinary;
  assert.deepEqual(f.ledger.leadStops.list(), []);
});
