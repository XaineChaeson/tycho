// Guards the v1.4.1 cleanup of one-off pool instances, their provider reconciliation and the
// compute ledger they leave behind. The failures this file stands in the way of:
//   - a pool node that was never ephemeral (a `--ephemeral=false` enrollment) or that lost its
//     `pool_id` when the owner deleted the pool staying behind forever, as an immortal "ghost";
//   - a pool deleted while it still had members, leaving rows nothing can attribute to a pool
//     again because `ON DELETE SET NULL` took the only field the cleanup looked at;
//   - a hand-joined permanent machine being swept up by any of that;
//   - the provider reconciliation running only when some operation was already open, so a
//     container that vanished without ever issuing one is never confirmed gone;
//   - a pool with no provider configured being "asked" anyway, or one pool's failure stopping
//     its pool-mates;
//   - the ended compute operations and confirmed-destroyed instances growing without bound —
//     and runs, tasks, changes or usage being deleted with them;
//   - the default history window being anything but the owner's three days.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  providerCapabilities,
  type ComputeOpAction,
  type ComputeProvider,
  type ProviderOpRequest,
  type ProviderStatusResult,
} from '../shared/compute-provider.ts';
import { createComputeProviderRegistry } from '../service/compute-providers.ts';
import { dueHistoricalPoolMachines, MACHINE_POOL_RETIRED_ACTION } from '../service/machine-retention.ts';
import { createPoolReconciler } from '../service/pool-reconcile.ts';
import { SETTINGS } from '../service/settings.ts';
import { fixture, tune, USER, type Fixture } from './helpers.ts';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const now = new Date('2026-06-01T00:00:00.000Z');
const old = '2026-01-01T00:00:00.000Z';
const recent = '2026-05-31T00:00:00.000Z';

// A recording provider: what it answered and what it was asked.
interface RecordingProvider extends ComputeProvider {
  readonly statusCalls: string[];
  statusOutcome: ProviderStatusResult | Error;
}

function makeProvider(kind: string): RecordingProvider {
  const provider: RecordingProvider = {
    kind,
    capabilities: providerCapabilities({}),
    statusCalls: [],
    statusOutcome: { state: 'active', observedAt: new Date().toISOString() },
    async status(resourceUid) {
      provider.statusCalls.push(resourceUid);
      const outcome = provider.statusOutcome;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    async wake(_request: ProviderOpRequest) { return { outcome: 'confirmed', observedState: 'active' } as const; },
    async sleep(_request: ProviderOpRequest) { return { outcome: 'confirmed', observedState: 'parked' } as const; },
    async destroy(_request: ProviderOpRequest) { return { outcome: 'confirmed', observedState: 'destroyed' } as const; },
  };
  return provider;
}

function registryWith(provider: ComputeProvider) {
  const registry = createComputeProviderRegistry();
  registry.register({ kind: provider.kind, create: () => provider });
  return registry;
}

// A pool, with or without a provider binding.
function pool(f: Fixture, id = 'workers', kind: string | null = 'v141-cloud'): string {
  const { token } = f.ledger.nodePools.createPool({
    id,
    name: id,
    project_ids: [f.projectId],
    trust_local_executors: ['claude'],
    ...(kind === null ? {} : { provider_binding: { kind, config: { endpoint: 'https://cluster.example/api' } } }),
  }, USER);
  return token;
}

function enroll(
  f: Fixture,
  token: string,
  opts: { machineId: string; nodeSeed: string; externalId: string | null; poolId?: string; ephemeral?: boolean },
) {
  const poolId = opts.poolId ?? 'workers';
  return f.ledger.redeemPoolJoin({
    poolId,
    poolToken: token,
    claimHash: hashOf(`claim-${opts.machineId}-${opts.nodeSeed}`),
    facts: { node_id: opts.nodeSeed.repeat(32), name: opts.machineId, hostname: opts.machineId, platform: 'linux' },
    machineId: opts.machineId,
    tokenHash: hashOf(`tok-${opts.machineId}-${opts.nodeSeed}`),
    ephemeral: opts.ephemeral ?? true,
    externalId: opts.externalId,
  }, USER);
}

function insertInstance(f: Fixture, row: { resourceUid: string; poolId: string; state: string; observedAt: string; machineUid?: string | null }) {
  f.db().run(
    `INSERT INTO compute_instance (resource_uid, pool_id, machine_uid, state, revision, last_idle_at, observed_at, needs_verification, verification_reason)
     VALUES (?, ?, ?, ?, 1, NULL, ?, 0, NULL)`,
    row.resourceUid, row.poolId, row.machineUid ?? null, row.state, row.observedAt,
  );
}

function insertOperation(f: Fixture, row: { id: string; resourceUid: string; state: string; updatedAt: string; action?: ComputeOpAction }) {
  f.db().run(
    `INSERT INTO compute_operation (id, pool_id, resource_uid, expected_revision, action, state, intent_hash, provider_op_ref, reason, next_at, created_at, updated_at)
     VALUES (?, 'workers', ?, 1, ?, ?, 'digest', NULL, NULL, NULL, ?, ?)`,
    row.id, row.resourceUid, row.action ?? 'sleep', row.state, row.updatedAt, row.updatedAt,
  );
}

test('the history of a pool node is cleared after the owner\'s three days, whichever enrollment it was', (t) => {
  assert.equal(SETTINGS['retention.poolHistoryDays'].default, 3, 'the default window is three days');
  const f = fixture(t);
  const token = pool(f);
  // Ended three and a half days before `now`: due on the third day, not the fourth.
  const endedAt = '2026-05-28T12:00:00.000Z';
  // The owner's own machine is not a pool node however old or ended it is.
  f.ledger.joinMachine({ id: 'manual', host: 'manual', nodeId: 'm'.repeat(32), tokenHash: hashOf('tok-manual'), platform: 'linux', source: null, ephemeral: false }, USER);
  f.force('UPDATE machine SET left_at = ?, destroyed_at = ? WHERE id = ?', old, old, 'manual');

  // A pool enrollment that was not ephemeral (an older `--ephemeral=false` pool script) is still a
  // pool node: the provider made it, and once it has a historical ending it goes like the rest.
  const kept = enroll(f, token, { machineId: 'worker-kept', nodeSeed: 'k', externalId: 'instance-kept', ephemeral: false });
  f.ledger.leaveMachine(kept.id, 'leave', USER);
  f.ledger.confirmMachineDestroyed(kept.id, USER);
  f.force('UPDATE machine SET left_at = ?, destroyed_at = ? WHERE id = ?', endedAt, endedAt, kept.id);

  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 3).map((row) => row.id), [kept.id]);
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 4), [], 'due on the third day, not the fourth');
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 0), [], 'zero keeps them forever');
  assert.equal(dueHistoricalPoolMachines(f.db(), now, 3)[0]!.ended_at, endedAt);

  const removed = f.ledger.dropPoolMachineHistory(now);
  assert.deepEqual(removed.map((row) => row.machine_id), [kept.id]);
  assert.equal(f.ledger.getMachine('manual')?.id, 'manual', 'a hand-joined machine is never touched');
  assert.ok(f.peek("SELECT seq FROM change WHERE action = 'machine.delete'").length > 0, 'the ending is still audited');
});

test('deleting a pool leaves each member an ending the history cleanup can find', (t) => {
  const f = fixture(t);
  const token = pool(f);
  const live = enroll(f, token, { machineId: 'worker-live', nodeSeed: 'l', externalId: 'instance-live' });
  const ended = enroll(f, token, { machineId: 'worker-ended', nodeSeed: 'e', externalId: 'instance-ended' });
  f.ledger.leaveMachine(ended.id, 'leave', USER);
  f.force('UPDATE machine SET left_at = ? WHERE id = ?', old, ended.id);

  f.ledger.nodePools.deletePool('workers', USER);

  // The rows survive with their pool gone; the audit is the fact that ends them.
  const audits = f.peek<{ detail_json: string }>(`SELECT detail_json FROM change WHERE action = '${MACHINE_POOL_RETIRED_ACTION}'`);
  assert.deepEqual(audits.map((row) => (JSON.parse(row.detail_json) as { machine_uid: string }).machine_uid).sort(),
    [live.uid, ended.uid].sort(), 'one audit per member, keyed by the uid that is never reused');
  for (const id of [live.id, ended.id]) {
    const machine = f.ledger.getMachine(id)!;
    assert.equal(machine.poolId, undefined, 'the pool column is empty after the delete');
    assert.equal(machine.ephemeral, true, 'it is still a one-off, never a permanent machine');
    assert.ok(machine.leftAt, 'its registration ended when the pool did');
  }

  // Too soon: nothing is taken. A day before the window both are still kept; three and a half
  // days after the pool ended they are due, and the pool-retired audit is what the guards
  // recognise now that `pool_id` is null.
  f.force('UPDATE machine SET left_at = ? WHERE id IN (?, ?)', recent, live.id, ended.id);
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 3).map((row) => row.id), []);
  f.force('UPDATE machine SET left_at = ? WHERE id IN (?, ?)', '2026-05-28T12:00:00.000Z', live.id, ended.id);
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 4).map((row) => row.id), []);
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 3).map((row) => row.id).sort(), [live.id, ended.id].sort());
  f.force('UPDATE machine SET left_at = ? WHERE id IN (?, ?)', old, live.id, ended.id);
  const removed = f.ledger.dropPoolMachineHistory(now);
  assert.deepEqual(removed.map((row) => row.machine_id).sort(), [live.id, ended.id].sort());
  assert.deepEqual(f.peek('PRAGMA foreign_key_check'), []);
});

test('the ended compute ledger is cleared on the same window, and the audit history is not', (t) => {
  const f = fixture(t);
  pool(f);
  const before = {
    runs: f.count('run'),
    tasks: f.count('task'),
    changes: f.count('change'),
    usage: f.count('usage'),
  };
  // One resource with an old terminal operation and a destroyed instance no operation names.
  insertInstance(f, { resourceUid: 'instance-gone', poolId: 'workers', state: 'destroyed', observedAt: old });
  insertOperation(f, { id: 'op-old', resourceUid: 'instance-gone', state: 'confirmed', updatedAt: old });
  // Still open, however old: an operation this host never heard back about is not bookkeeping.
  insertInstance(f, { resourceUid: 'instance-open', poolId: 'workers', state: 'active', observedAt: old });
  insertOperation(f, { id: 'op-open', resourceUid: 'instance-open', state: 'queued', updatedAt: old });
  // A destroyed instance a live operation still names, and a recent terminal operation.
  insertInstance(f, { resourceUid: 'instance-busy', poolId: 'workers', state: 'destroyed', observedAt: old });
  insertOperation(f, { id: 'op-busy', resourceUid: 'instance-busy', state: 'confirmed', updatedAt: recent });
  // An active instance, and an instance destroyed before the window nothing names.
  insertInstance(f, { resourceUid: 'instance-active', poolId: 'workers', state: 'active', observedAt: old });
  insertInstance(f, { resourceUid: 'instance-old-gone', poolId: 'workers', state: 'destroyed', observedAt: old });

  const removed = f.ledger.dropComputeHistory(now);
  assert.equal(removed.days, 3);
  assert.equal(removed.operations, 1, 'only the terminal operation older than the window');
  assert.equal(removed.instances, 2, 'the old destroyed instance and the one its operation no longer names');
  assert.deepEqual(f.peek('SELECT id FROM compute_operation ORDER BY id').map((row) => (row as { id: string }).id), ['op-busy', 'op-open']);
  assert.deepEqual(f.peek('SELECT resource_uid FROM compute_instance ORDER BY resource_uid').map((row) => (row as { resource_uid: string }).resource_uid),
    ['instance-active', 'instance-busy', 'instance-open']);

  assert.deepEqual({
    runs: f.count('run'),
    tasks: f.count('task'),
    changes: f.count('change'),
    usage: f.count('usage'),
  }, before, 'runs, tasks, changes and usage are the audit history and stay');

  // Zero keeps the compute ledger as it is too.
  tune(f.ledger, 'retention.poolHistoryDays', 0);
  assert.deepEqual(f.ledger.dropComputeHistory(now), { operations: 0, instances: 0, days: 0 });
  assert.equal(f.count('compute_operation'), 2);
});

test('every configured pool is asked even with no open operation, and one failure does not stop the rest', async (t) => {
  const cloud = makeProvider('v141-cloud');
  const second = makeProvider('v141-other');
  const f = fixture(t, { computeProviders: registryWithMultiple(cloud, second) });
  const workers = pool(f, 'workers', 'v141-cloud');
  const others = pool(f, 'others', 'v141-other');
  pool(f, 'unconfigured', null);
  const worker = enroll(f, workers, { machineId: 'worker', nodeSeed: 'w', externalId: 'instance-w' });
  const other = enroll(f, others, { machineId: 'other', nodeSeed: 'o', externalId: 'instance-o', poolId: 'others' });
  const silent = enroll(f, pool(f, 'park', null), { machineId: 'parked', nodeSeed: 'p', externalId: 'instance-p', poolId: 'park' });
  assert.equal(f.ledger.computePool.listOperations({ openOnly: true }).length, 0, 'nothing is open: the old early return would skip everything');

  cloud.statusOutcome = { state: 'active', observedAt: new Date().toISOString() };
  second.statusOutcome = new Error('provider unreachable');
  const lines: string[] = [];
  await createPoolReconciler({ ledger: f.ledger, blocked: () => false, log: (line) => lines.push(line) }).runOnce();

  assert.deepEqual(cloud.statusCalls, ['instance-w']);
  assert.deepEqual(second.statusCalls, ['instance-o'], 'one failing provider does not keep its pool-mate from being asked');
  assert.equal(f.ledger.getMachine(worker.id)!.lastRemoteState, 'active');
  assert.equal(f.ledger.getMachine(other.id)!.lastRemoteState, 'unknown', 'an unreachable provider is unknown, never destroyed');
  assert.equal(f.ledger.getMachine(silent.id)!.lastRemoteState ?? null, null, 'a pool with no provider configured is not asked at all');

  // A stop, a degraded ledger or a recovery inventory holds the pass before it asks anything.
  const held: RecordingProvider = makeProvider('v141-cloud');
  const g = fixture(t, { computeProviders: registryWith(held) });
  const token = pool(g, 'workers', 'v141-cloud');
  enroll(g, token, { machineId: 'worker', nodeSeed: 'w', externalId: 'instance-w' });
  await createPoolReconciler({ ledger: g.ledger, blocked: () => true, log: () => {} }).runOnce();
  assert.deepEqual(held.statusCalls, [], 'a blocked pass asks nothing');

  // The cadence: the retention pass also fires on start-up and on a project delete, so a pass
  // within the tick's window is not repeated — the pool's own clock is the tick.
  const third = makeProvider('v141-cloud');
  const h = fixture(t, { computeProviders: registryWith(third) });
  const hourly = pool(h, 'workers', 'v141-cloud');
  enroll(h, hourly, { machineId: 'worker', nodeSeed: 'w', externalId: 'instance-w' });
  let clock = 1_000_000;
  const ticker = createPoolReconciler({
    ledger: h.ledger, blocked: () => false, log: () => {},
    intervalMs: () => 3_600_000, now: () => clock,
  });
  await ticker.runOnce();
  assert.deepEqual(third.statusCalls, ['instance-w']);
  clock += 60_000;
  await ticker.runOnce();
  assert.deepEqual(third.statusCalls, ['instance-w'], 'a second pass inside the window is not a second ask');
  clock += 3_600_000;
  await ticker.runOnce();
  assert.deepEqual(third.statusCalls, ['instance-w', 'instance-w'], 'the next tick asks again');
});

// The registry the reconciler resolves through, with both providers registered.
function registryWithMultiple(...providers: ComputeProvider[]) {
  const registry = createComputeProviderRegistry();
  for (const provider of providers) {
    registry.register({ kind: provider.kind, create: () => provider });
  }
  return registry;
}
