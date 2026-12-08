// A replay or competing writer must not replace a pending intent, advance an instance twice,
// or leave half a settlement behind. After a restart, only provider evidence can resolve doubt.
import './guard.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { providerCapabilities } from '../shared/compute-provider.ts';
import type { ComputeProvider, ComputeInstanceState } from '../shared/compute-provider.ts';
import { createComputePool, createMemoryComputePoolStore } from '../service/compute-pool.ts';
import type { ComputeInstanceRecord, ComputeOperationRecord, ComputePoolStore } from '../service/compute-pool.ts';
import { Db } from '../service/db.ts';
import {
  COMPUTE_POOL_TABLES_AND_INDEXES_DDL,
  createLedgerComputePoolStore,
  ensureComputePoolSchema,
  withWriteTransaction,
} from '../service/ledger-compute-store.ts';
import { createV67StoreFixture } from './v67-store-fixture.ts';

const at = '2026-12-07T00:00:00.987Z';
const instance: ComputeInstanceRecord = {
  resourceUid: 'res', poolId: 'pool', machineUid: 'machine', state: 'active', revision: 4,
  observedAt: at, lastIdleAt: null, needsVerification: false, verificationReason: null,
};
const queued: ComputeOperationRecord = {
  id: 'op', resourceUid: 'res', poolId: 'pool', action: 'sleep', expectedRevision: 4,
  state: 'queued', intentHash: 'sleep-res-4', providerOpRef: null, reason: null, nextAt: null,
  createdAt: at, updatedAt: at,
};
const parked: ComputeInstanceRecord = { ...instance, state: 'parked', revision: 5 };
const confirmed: ComputeOperationRecord = { ...queued, state: 'confirmed', providerOpRef: 'provider-ack' };

function provider(readState: () => ComputeInstanceState, calls: string[]): ComputeProvider {
  return {
    kind: 'fake', capabilities: providerCapabilities({ idempotentOps: false }),
    async status(uid) {
      calls.push('status ' + uid);
      return { state: readState(), observedAt: at };
    },
    async sleep() { calls.push('sleep'); return { outcome: 'pending', providerOpRef: 'provider-ack' }; },
    async wake() { calls.push('wake'); return { outcome: 'confirmed' }; },
    async destroy() { throw new Error('unexpected destroy'); },
  };
}

async function lifecycle(store: ComputePoolStore) {
  const calls: string[] = [];
  const fake = provider(() => 'parked', calls);
  const pool = createComputePool({ store, providerFor: () => fake, now: () => Date.parse(at) });
  const request = { poolId: 'pool', resourceUid: 'res', operationId: 'ä-sleep', expectedRevision: 4 };
  pool.registerInstance(instance);
  pool.registerInstance({ ...instance, resourceUid: 'Z', poolId: 'Other' });
  pool.registerInstance({ ...instance, resourceUid: 'ä' });
  const pending = await pool.requestSleep(request);
  const pendingView = pool.listOperations({ poolId: 'pool', resourceUid: 'res', openOnly: true });
  const replay = await pool.requestSleep(request);
  const settled = await pool.reconcileOperation(request.operationId);
  const awake = await pool.requestWake({ ...request, operationId: 'Z-wake', expectedRevision: 5 });
  assert.deepEqual(calls, ['sleep', 'status res', 'wake']);
  assert.equal(awake.instance.revision, 6);
  return {
    pending, replay, settled, awake, pendingView, instances: pool.listInstances(),
    poolInstances: pool.listInstances('pool'), operations: pool.listOperations(),
    open: pool.listOperations({ openOnly: true }), other: pool.listOperations({ poolId: 'Other' }),
  };
}

for (const mode of ['memory', 'file'] as const) {
  test(`${mode}: the ledger drives the same lifecycle and listings as the reference store`, async () => {
    using fixture = createV67StoreFixture({ mode });
    fixture.db.exec(COMPUTE_POOL_TABLES_AND_INDEXES_DDL);
    ensureComputePoolSchema(fixture.db);
    const actual = await lifecycle(createLedgerComputePoolStore(fixture.db));
    assert.deepEqual(actual, await lifecycle(createMemoryComputePoolStore()));
  });

  test(`${mode}: operation keys preserve intent and the database enforces one open row`, () => {
    using fixture = createV67StoreFixture({ mode });
    const { db } = fixture;
    ensureComputePoolSchema(db);
    const store = createLedgerComputePoolStore(db);
    store.writeInstance(instance);
    store.writeOperation(queued);
    const other = { ...queued, id: 'other' };
    for (const state of ['queued', 'pending', 'unknown'] as const) {
      const row = { ...queued, state, reason: state === 'queued' ? null : state };
      store.writeOperation(row);
      assert.deepEqual(store.writeOperation({ ...queued, reason: 'duplicate' }), row);
      assert.throws(() => store.writeOperation({ ...queued, action: 'destroy', intentHash: 'different' }),
        { code: 'OPERATION_CONFLICT' });
      assert.throws(() => store.writeOperation(other), { code: 'OPERATION_IN_FLIGHT' });
      assert.throws(() => db.prepare(`INSERT INTO compute_operation
        (id, pool_id, resource_uid, expected_revision, action, state, intent_hash, created_at, updated_at)
        SELECT ?, pool_id, resource_uid, expected_revision, action, ?, intent_hash, created_at, updated_at
        FROM compute_operation WHERE id = ?`).run(other.id, state, queued.id), /UNIQUE constraint failed/);
      assert.deepEqual(store.listOperations({ openOnly: true }), [row]);
    }
    store.settleOperation(parked, confirmed);
    assert.deepEqual(store.writeOperation(queued), confirmed);
    store.writeOperation({ ...other, expectedRevision: 5, action: 'wake', intentHash: 'wake-res-5' });
    assert.deepEqual(store.listOperations({ openOnly: true }).map(row => row.id), [other.id]);
  });

  test(`${mode}: settlement compares the persisted revision and composes with outer rollback`, () => {
    using fixture = createV67StoreFixture({ mode });
    const { db } = fixture;
    ensureComputePoolSchema(db);
    const store = createLedgerComputePoolStore(db);
    store.writeInstance(instance);
    store.writeOperation(queued);
    const assertUnsettled = () => {
      assert.deepEqual(store.readInstance(instance.resourceUid), instance);
      assert.deepEqual(store.readOperation(queued.id), queued);
    };
    assert.throws(() => withWriteTransaction(db, () => {
      store.settleOperation(parked, confirmed);
      assert.deepEqual(store.readInstance('res'), parked);
      assert.deepEqual(store.readOperation('op'), confirmed);
      throw new Error('abort outer');
    }), /abort outer/);
    assertUnsettled();

    withWriteTransaction(db, () => {
      store.writeInstance({ ...instance, resourceUid: 'another' });
      db.exec(`CREATE TEMP TRIGGER abort_settlement BEFORE UPDATE OF state ON compute_operation
        WHEN NEW.state = 'confirmed' BEGIN SELECT RAISE(ABORT, 'operation fault'); END`);
      assert.throws(() => store.settleOperation(parked, confirmed), /operation fault/);
      assertUnsettled();
      db.exec('DROP TRIGGER abort_settlement');
    });
    assert.ok(store.readInstance('another'));
    const newer = { ...instance, revision: 8 };
    store.writeInstance(newer);
    for (const state of ['confirmed', 'refused'] as const) {
      assert.throws(() => store.settleOperation({ ...parked, revision: newer.revision + 1 }, { ...confirmed, state }), { code: 'REVISION_CONFLICT' });
    }
    assert.deepEqual(store.readInstance('res'), newer);
    assert.deepEqual(store.readOperation('op'), queued);
    store.writeInstance(instance);
    assert.deepEqual(store.settleOperation(parked, confirmed), confirmed);
    assert.deepEqual(store.settleOperation(parked, { ...confirmed, reason: 'late' }), confirmed);
    assert.deepEqual(store.readInstance('res'), parked);
  });

  test(`${mode}: the ledger retains millisecond precision and canonical UTC text`, () => {
    using fixture = createV67StoreFixture({ mode });
    const { db } = fixture;
    ensureComputePoolSchema(db);
    const store = createLedgerComputePoolStore(db);
    const offset = '2026-12-07T08:00:00.987+08:00';
    store.writeInstance({ ...instance, observedAt: offset, lastIdleAt: offset });
    store.writeOperation({ ...queued, createdAt: offset, updatedAt: offset, nextAt: offset });
    assert.deepEqual(store.readInstance('res'), { ...instance, lastIdleAt: at });
    assert.deepEqual(store.readOperation('op'), { ...queued, nextAt: at });
    assert.deepEqual({ ...db.prepare('SELECT observed_at, last_idle_at FROM compute_instance').get() },
      { observed_at: at, last_idle_at: at });
    assert.deepEqual({ ...db.prepare('SELECT created_at, updated_at, next_at FROM compute_operation').get() },
      { created_at: at, updated_at: at, next_at: at });
  });
}

test('reopening keeps all open operations and a late status is checked before settlement', async () => {
  using fixture = createV67StoreFixture({ mode: 'file' });
  ensureComputePoolSchema(fixture.db);
  const first = createLedgerComputePoolStore(fixture.db);
  for (const state of ['queued', 'pending', 'unknown'] as const) {
    first.writeInstance({ ...instance, resourceUid: state, needsVerification: state === 'unknown',
      verificationReason: state === 'unknown' ? 'provider_status_unknown' : null });
    first.writeOperation({ ...queued, id: state, resourceUid: state, state, intentHash: state,
      nextAt: at, providerOpRef: state === 'queued' ? null : 'remote-' + state });
  }
  const instances = first.listInstances();
  const operations = first.listOperations();
  fixture.db.close();
  using reopened = new DatabaseSync(fixture.path);
  const store = createLedgerComputePoolStore(reopened);
  assert.deepEqual(store.listInstances(), instances);
  assert.deepEqual(store.listOperations({ openOnly: true }), operations);
  const calls: string[] = [];
  let status: ComputeInstanceState = 'unknown';
  const reporting = provider(() => status, calls);
  const pool = createComputePool({ store, providerFor: () => reporting, now: () => Date.parse(at) });
  assert.deepEqual(calls, []);
  const held = await pool.reconcileOperation('unknown');
  assert.equal(held.settled, false);
  assert.equal(held.instance?.state, 'active');
  assert.equal(held.instance?.revision, 4);
  assert.equal(held.instance?.needsVerification, true);
  status = 'parked';
  const settled = await pool.reconcileOperation('unknown');
  assert.equal(settled.state, 'confirmed');
  assert.equal(settled.instance?.revision, 5);
  assert.equal(settled.instance?.needsVerification, false);
  assert.deepEqual(calls, ['status unknown', 'status unknown']);
  assert.deepEqual(store.listOperations({ openOnly: true }).map(row => row.id), ['pending', 'queued']);
});

test('competing connections contend on the same write lock and retry against the committed intent', () => {
  using fixture = createV67StoreFixture({ mode: 'file' });
  const { db } = fixture;
  ensureComputePoolSchema(db);
  using second = new DatabaseSync(fixture.path);
  second.exec('PRAGMA busy_timeout = 100');
  const winner = createLedgerComputePoolStore(db);
  const challenger = createLedgerComputePoolStore(second);
  const other = { ...queued, id: 'other' };
  winner.writeInstance(instance);
  withWriteTransaction(db, () => {
    winner.writeOperation(queued);
    assert.equal(challenger.readOperation(queued.id), null);
    assert.throws(() => challenger.writeOperation(other), { errcode: 5 }); // SQLITE_BUSY
  });
  assert.throws(() => challenger.writeOperation(other), { code: 'OPERATION_IN_FLIGHT' });
  assert.deepEqual(challenger.writeOperation(queued), queued);
  assert.deepEqual(challenger.listOperations(), [queued]);
});

test('store bound to Db rebinds prepared statements seamlessly across Db.reopen()', () => {
  using fixture = createV67StoreFixture({ mode: 'file' });
  fixture.db.close();
  const db = new Db(fixture.path, false, {}, { log: () => {} });
  try {
    const store = createLedgerComputePoolStore(db);
    store.writeInstance(instance);
    store.writeOperation(queued);

    db.reopen();
    assert.deepEqual(store.readInstance(instance.resourceUid), instance);
    assert.deepEqual(store.readOperation(queued.id), queued);
    assert.deepEqual(store.settleOperation(parked, confirmed), confirmed);
    assert.deepEqual(store.readInstance(instance.resourceUid), parked);
  } finally {
    db.close();
  }
});
