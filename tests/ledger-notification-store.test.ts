// SQLite OutboxStore contract tests (Wave 2E-2b).
//
// Failures guarded by this suite:
//   - SQLite `OutboxStore` diverging from `createMemoryOutboxStore` when driven end-to-end by
//     `createOutboxRouter` (dedupe, conflicts, quiet hours, digest ordering, batch transitions);
//   - v66 legacy `push` rows (`route_status IS NULL`) crashing routed reads, leaking into digest
//     batches or suppression logs, or being overwritten by routed notifications or batch updates;
//   - lossy or invalid epoch-ms <-> ISO-8601 conversions on `push.created_at` and
//     `notification_batch.{window_end_at, committed_at}`;
//   - non-atomic batch commits leaving orphan `notification_batch` rows or half-updated `push`
//     items after validation errors, SQLite trigger/constraint aborts, outer transaction rollbacks,
//     or nested SAVEPOINT failures inside an outer transaction;
//   - misalignment with `idx_push_breaker_interrupt_once` (blocking quiet-hours digest downgrades
//     or suppressed duplicates, failing to block a second unsuppressed interrupt for the same
//     `(breaker_scope, breaker_epoch)`, losing `first_notification_id`, or blocking a fresh epoch);
//   - file-backed ledger close/reopen losing pending/batched notifications, unconfirmed
//     (`committed` / `indeterminate`) batches, or breaker epoch/suppression history, or allowing
//     re-send / blind delivery marking without explicit reconciliation;
//   - `push.project_id` FK violations when payload carries an unseeded project id, or retired
//     vocabulary / timers / host clocks creeping into `service/ledger-notification-store.ts`.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { breakerScopeKey } from '../service/execution-policy.ts';
import {
  NotificationError,
  canonicalPayloadJson,
  createMemoryOutboxStore,
  createOutboxRouter,
  type NotificationEnqueueInput,
  type NotificationEvent,
  type NotificationEventType,
  type NotificationPolicy,
  type OutboxNotificationRecord,
  type OutboxRouter,
  type OutboxStore,
} from '../service/notification-routing.ts';
import { createLedgerNotificationStore } from '../service/ledger-notification-store.ts';
import { createV67StoreFixture } from './v67-store-fixture.ts';

const T0 = Date.parse('2026-12-07T00:00:00.000Z');
const MINUTE = 60_000;
const QUIET_HOURS_NIGHT = { startMinute: 23 * 60, endMinute: 8 * 60 };
const NIGHT_MINUTE = 23 * 60 + 30;
const DAY_MINUTE = 12 * 60;

function virtualClock(startMs = T0) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function eventOf(overrides: Partial<NotificationEvent> & { type: NotificationEventType }): NotificationEvent {
  return { ...overrides };
}

function isNotificationCode(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof NotificationError, `expected NotificationError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function assertIntegrityAndForeignKeys(db: DatabaseSync): void {
  const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  assert.deepEqual(integrity.map((row) => row.integrity_check), ['ok']);
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fk, []);
}

function enqueueOrThrow(
  router: OutboxRouter,
  dedupeKey: string,
  event: NotificationEvent,
  payload: Readonly<Record<string, unknown>> = {},
  recipientKey = 'owner',
  policy?: NotificationPolicy | null,
): OutboxNotificationRecord {
  const input: NotificationEnqueueInput = {
    dedupeKey,
    recipientKey,
    event,
    payload,
    policy: policy ?? null,
  };
  const result = router.enqueueNotification(input);
  assert.ok(result.record !== null, `expected record for ${dedupeKey}`);
  return result.record;
}

function runParityScenario(store: OutboxStore) {
  const clock = virtualClock(T0);
  const router = createOutboxRouter(store, clock.now);

  // Enqueue same-timestamp digests out of key order to verify deterministic codepoint tie-breaking.
  const dB = router.enqueueNotification({
    dedupeKey: 'digest-b',
    recipientKey: 'owner',
    event: eventOf({ type: 'task_completed' }),
    payload: { b: 2, a: 1 },
  });
  const dA = router.enqueueNotification({
    dedupeKey: 'digest-a',
    recipientKey: 'owner',
    event: eventOf({ type: 'advisory' }),
    payload: { msg: 'alpha' },
  });
  // Idempotent duplicate with reordered keys.
  const dBDup = router.enqueueNotification({
    dedupeKey: 'digest-b',
    recipientKey: 'owner',
    event: eventOf({ type: 'task_completed' }),
    payload: { a: 1, b: 2 },
  });

  clock.advance(MINUTE);
  const dC = router.enqueueNotification({
    dedupeKey: 'digest-c',
    recipientKey: 'owner',
    event: eventOf({ type: 'consolidation_summary' }),
    payload: { pages: 3 },
  });
  const intr = router.enqueueNotification({
    dedupeKey: 'intr-1',
    recipientKey: 'owner',
    event: eventOf({ type: 'blocking_decision' }),
    payload: { approvalId: 'ap-1' },
  });
  const silent = router.enqueueNotification({
    dedupeKey: 'silent-1',
    recipientKey: 'owner',
    event: eventOf({ type: 'heartbeat' }),
    payload: { seq: 1 },
  });
  const otherRecipient = router.enqueueNotification({
    dedupeKey: 'other-digest',
    recipientKey: 'teammate',
    event: eventOf({ type: 'recovery_notice' }),
    payload: { ok: true },
  });

  // Breaker open + duplicate suppression + quiet downgrade.
  const bQuiet = router.enqueueNotification({
    dedupeKey: 'brk-quiet',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-q', breakerEpoch: 1 }),
    payload: { why: 'night' },
    policy: { quietHours: QUIET_HOURS_NIGHT, localMinuteOfDay: NIGHT_MINUTE },
  });
  const bFirst = router.enqueueNotification({
    dedupeKey: 'brk-first',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-q', breakerEpoch: 1 }),
    payload: { why: 'day' },
    policy: { quietHours: QUIET_HOURS_NIGHT, localMinuteOfDay: DAY_MINUTE },
  });
  const bRepeat = router.enqueueNotification({
    dedupeKey: 'brk-repeat',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-q', breakerEpoch: 1 }),
    payload: { why: 'again' },
    policy: { quietHours: QUIET_HOURS_NIGHT, localMinuteOfDay: DAY_MINUTE },
  });

  // Empty batch does not persist.
  const emptyBatch = router.commitDigestBatch({
    recipientKey: 'nobody',
    batchKey: 'batch-empty',
    windowEndAt: T0 + 10 * MINUTE,
  });

  // Bounded batch taking the first 2 items at T0 (digest-a, digest-b).
  const batch1 = router.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-1',
    windowEndAt: T0 + 2 * MINUTE,
    maxItems: 2,
  });
  const batch1Dup = router.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-1',
    windowEndAt: T0 + 2 * MINUTE,
  });

  // Fail batch-1 -> items released back to pending.
  const batch1Failed = router.markBatchFailed('batch-1');

  // Re-commit all waiting owner digests (digest-a, digest-b, brk-quiet, digest-c).
  clock.advance(MINUTE);
  const batch2 = router.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-2',
    windowEndAt: T0 + 2 * MINUTE,
  });
  const batch2Indeterminate = router.markBatchIndeterminate('batch-2');
  const batch2SweptWhileHeld = router.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-should-be-empty',
    windowEndAt: T0 + 5 * MINUTE,
  });
  const batch2Reconciled = router.reconcileBatch('batch-2', { outcome: 'delivered' });

  // Teammate batch: indeterminate -> not_delivered -> recommit -> delivered.
  const teamBatch1 = router.commitDigestBatch({
    recipientKey: 'teammate',
    batchKey: 'team-1',
    windowEndAt: T0 + 2 * MINUTE,
  });
  router.markBatchIndeterminate('team-1');
  const teamBatch1Released = router.reconcileBatch('team-1', { outcome: 'not_delivered' });
  const teamBatch2 = router.commitDigestBatch({
    recipientKey: 'teammate',
    batchKey: 'team-2',
    windowEndAt: T0 + 3 * MINUTE,
  });
  const teamBatch2Delivered = router.markBatchDelivered('team-2');

  // Sort lists deterministically before comparing against memory store's insertion order.
  const sortNotifs = (items: readonly OutboxNotificationRecord[]) =>
    items.slice().sort((l, r) => (l.createdAt - r.createdAt) || (l.dedupeKey < r.dedupeKey ? -1 : l.dedupeKey > r.dedupeKey ? 1 : 0));

  return {
    enqueues: [dB, dA, dBDup, dC, intr, silent, otherRecipient, bQuiet, bFirst, bRepeat],
    batches: {
      emptyBatch,
      batch1,
      batch1Dup,
      batch1Failed,
      batch2,
      batch2Indeterminate,
      batch2SweptWhileHeld,
      batch2Reconciled,
      teamBatch1,
      teamBatch1Released,
      teamBatch2,
      teamBatch2Delivered,
    },
    lookups: {
      emptyPersisted: store.getBatch('batch-empty'),
      batch1Persisted: store.getBatch('batch-1'),
      batch2Persisted: store.getBatch('batch-2'),
      team1Persisted: store.getBatch('team-1'),
      team2Persisted: store.getBatch('team-2'),
      byId: store.getNotification(bRepeat.record!.id),
      byKey: store.findNotificationByDedupeKey('digest-b'),
      breakerEpoch: store.getBreakerEpoch('scope-q', 1),
      missingBreakerEpoch: store.getBreakerEpoch('scope-q', 2),
      suppressions: store.listSuppressions(),
      all: sortNotifs(store.listNotifications()),
      ownerPending: sortNotifs(store.listNotifications({ recipientKey: 'owner', status: 'pending' })),
      ownerDelivered: sortNotifs(store.listNotifications({ recipientKey: 'owner', status: 'delivered' })),
      unbatched: sortNotifs(store.listNotifications({ batchKey: null })),
      inBatch2: sortNotifs(store.listNotifications({ batchKey: 'batch-2' })),
      silentOnly: sortNotifs(store.listNotifications({ tier: 'silent' })),
    },
  };
}

for (const mode of ['memory', 'file'] as const) {
  test(`end-to-end createOutboxRouter parity with createMemoryOutboxStore (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode });
    const memStore = createMemoryOutboxStore();
    const sqlStore = createLedgerNotificationStore(fixture.db);

    const expected = runParityScenario(memStore);
    const actual = runParityScenario(sqlStore);
    assert.deepEqual(actual, expected);

    // Verify conflicts match the contract on SQLite store as well.
    const clock = virtualClock(T0 + 10 * MINUTE);
    const router = createOutboxRouter(sqlStore, clock.now);
    assert.throws(
      () => router.enqueueNotification({
        dedupeKey: 'digest-b',
        recipientKey: 'owner',
        event: eventOf({ type: 'task_completed' }),
        payload: { a: 999 },
      }),
      isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
    );
    assert.throws(
      () => router.enqueueNotification({
        dedupeKey: 'digest-b',
        recipientKey: 'other',
        event: eventOf({ type: 'task_completed' }),
        payload: { a: 1, b: 2 },
      }),
      isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
    );
    assert.throws(
      () => router.commitDigestBatch({
        recipientKey: 'other',
        batchKey: 'batch-2',
        windowEndAt: T0 + 2 * MINUTE,
      }),
      isNotificationCode('BATCH_KEY_CONFLICT'),
    );
    assert.throws(
      () => router.commitDigestBatch({
        recipientKey: 'owner',
        batchKey: 'batch-2',
        windowEndAt: T0 + 99 * MINUTE,
      }),
      isNotificationCode('BATCH_KEY_CONFLICT'),
    );
    assert.throws(() => router.markBatchDelivered('missing'), isNotificationCode('BATCH_NOT_FOUND'));
    assert.throws(() => router.markBatchFailed('batch-2'), isNotificationCode('INVALID_BATCH_STATE'));
    assert.throws(() => router.reconcileBatch('batch-2', { outcome: 'delivered' }), isNotificationCode('BATCH_NOT_INDETERMINATE'));

    assertIntegrityAndForeignKeys(fixture.db);
  });
}

test('ISO-8601 <-> epoch ms lossless round-trip, push column mapping, FK safety, and index usage', () => {
  using fixture = createV67StoreFixture({
    mode: 'memory',
    seedV66: (db) => {
      db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run(
        'proj-real',
        '2026-12-07T00:00:00.000Z',
        'Real Project',
      );
    },
  });
  const { db } = fixture;
  const store = createLedgerNotificationStore(db);

  const edgeTimestamps = [
    0,
    -1,
    Date.parse('2026-01-01T00:00:00.001Z'),
    Date.parse('2026-12-07T23:59:59.999Z'),
    Date.parse('2099-12-31T23:59:59.999Z'),
  ];

  for (let i = 0; i < edgeTimestamps.length; i += 1) {
    const at = edgeTimestamps[i]!;
    const router = createOutboxRouter(store, () => at);
    const rec = enqueueOrThrow(
      router,
      `edge-ts-${i}`,
      eventOf({ type: 'task_completed' }),
      i === 0 ? { project_id: 'proj-real', idx: i } : i === 1 ? { project_id: 'proj-missing', idx: i } : { idx: i },
    );
    assert.equal(rec.createdAt, at);
    const loaded = store.getNotification(rec.id);
    assert.ok(loaded !== null);
    assert.equal(loaded.createdAt, at);
    assert.equal(loaded.payload, canonicalPayloadJson(
      i === 0 ? { project_id: 'proj-real', idx: i } : i === 1 ? { project_id: 'proj-missing', idx: i } : { idx: i },
    ));

    const raw = db.prepare(
      'SELECT created_at, level, kind, project_id, state, reminded, route_status, delivery_tier FROM push WHERE id = ?',
    ).get(rec.id) as {
      created_at: string;
      level: string;
      kind: string;
      project_id: string | null;
      state: string;
      reminded: number;
      route_status: string;
      delivery_tier: string;
    };
    assert.equal(raw.created_at, new Date(at).toISOString());
    assert.equal(Date.parse(raw.created_at), at);
    assert.equal(raw.level, 'digest');
    assert.equal(raw.kind, 'task_completed');
    assert.equal(raw.project_id, i === 0 ? 'proj-real' : null);
    assert.equal(raw.state, 'open');
    assert.equal(raw.reminded, 0);
    assert.equal(raw.route_status, 'pending');
    assert.equal(raw.delivery_tier, 'digest');
  }

  // Batch timestamp round-trip with sub-second precision.
  const windowEndAt = Date.parse('2099-12-31T23:59:59.999Z');
  const committedAt = Date.parse('2026-12-07T12:34:56.789Z');
  const batchRouter = createOutboxRouter(store, () => committedAt);
  const committed = batchRouter.commitDigestBatch({ recipientKey: 'owner', batchKey: 'edge-batch', windowEndAt });
  assert.equal(committed.status, 'committed');
  const loadedBatch = store.getBatch('edge-batch');
  assert.ok(loadedBatch !== null);
  assert.equal(loadedBatch.windowEndAt, windowEndAt);
  assert.equal(loadedBatch.committedAt, committedAt);

  const rawBatch = db.prepare('SELECT window_end_at, committed_at, status, item_ids_json FROM notification_batch WHERE batch_key = ?')
    .get('edge-batch') as { window_end_at: string; committed_at: string; status: string; item_ids_json: string };
  assert.equal(rawBatch.window_end_at, new Date(windowEndAt).toISOString());
  assert.equal(rawBatch.committed_at, new Date(committedAt).toISOString());
  assert.equal(rawBatch.status, 'committed');
  assert.equal(JSON.parse(rawBatch.item_ids_json).length, edgeTimestamps.length);

  // Delivery transitions update legacy `push.state` deterministically (`open` -> `sent`).
  batchRouter.markBatchDelivered('edge-batch');
  const statesAfterDelivery = db.prepare("SELECT DISTINCT state, route_status FROM push WHERE batch_key = 'edge-batch'").all() as {
    state: string;
    route_status: string;
  }[];
  assert.deepEqual(statesAfterDelivery.map((r) => ({ ...r })), [{ state: 'sent', route_status: 'delivered' }]);

  // Non-integer or out-of-range timestamps fail loudly with INVALID_INPUT.
  const badClockRouter = createOutboxRouter(store, () => 1234.5);
  assert.throws(
    () => badClockRouter.enqueueNotification({
      dedupeKey: 'bad-float-ts',
      recipientKey: 'owner',
      event: eventOf({ type: 'task_completed' }),
      payload: {},
    }),
    isNotificationCode('INVALID_INPUT'),
  );
  const hugeClockRouter = createOutboxRouter(store, () => 9e15);
  assert.throws(
    () => hugeClockRouter.enqueueNotification({
      dedupeKey: 'bad-range-ts',
      recipientKey: 'owner',
      event: eventOf({ type: 'task_completed' }),
      payload: {},
    }),
    isNotificationCode('INVALID_INPUT'),
  );

  // Verify SQLite uses the v67 indexes for recipient routing and breaker epoch lookup.
  const routePlan = (db.prepare(
    `EXPLAIN QUERY PLAN
     SELECT id FROM push
     WHERE route_status IS NOT NULL AND recipient_key = ? AND delivery_tier = ? AND route_status = ?
     ORDER BY created_at ASC, key ASC, id ASC`,
  ).all('owner', 'digest', 'pending') as { detail: string }[]).map((row) => row.detail).join(' | ');
  assert.match(routePlan, /idx_push_recipient_route_created/);

  const breakerPlan = (db.prepare(
    `EXPLAIN QUERY PLAN
     SELECT id FROM push
     WHERE event_type = 'breaker_opened'
       AND delivery_tier = 'interrupt'
       AND route_status IS NOT NULL
       AND route_status != 'suppressed'
       AND breaker_scope IS NOT NULL
       AND breaker_epoch IS NOT NULL
       AND breaker_scope = ?
       AND breaker_epoch = ?
     LIMIT 1`,
  ).all('scope-a', 1) as { detail: string }[]).map((row) => row.detail).join(' | ');
  assert.match(breakerPlan, /idx_push_breaker_interrupt_once/);

  assertIntegrityAndForeignKeys(db);
});

test('v66 legacy push rows (route_status IS NULL) coexist cleanly without leaking, failing, or being overwritten', () => {
  using fixture = createV67StoreFixture({
    mode: 'file',
    seedV66: (db) => {
      db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run(
        'p-legacy',
        '2026-12-01T00:00:00.000Z',
        'Legacy Project',
      );
      const insertLegacy = db.prepare(
        `INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state, reminded, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertLegacy.run(
        'leg-wait-1',
        '2026-12-01T08:00:00.000Z',
        'approval:ap-legacy-1',
        'wait',
        'approval',
        'p-legacy',
        '{"approval_id":"ap-legacy-1"}',
        'open',
        2,
        '2026-12-01T09:00:00.000Z',
      );
      insertLegacy.run(
        'leg-result-1',
        'now', // non-ISO historical value seen in legacy tests; must never crash routed queries
        'work_ready:t-legacy-1',
        'result',
        'work_ready',
        'p-legacy',
        '{"task_id":"t-legacy-1"}',
        'sent',
        0,
        '2026-12-01T10:00:00.000Z',
      );
    },
  });
  const { db } = fixture;
  const legacyBefore = db.prepare('SELECT * FROM push ORDER BY id').all().map((row) => ({ ...row }));

  const store = createLedgerNotificationStore(db);
  const clock = virtualClock(T0);
  const router = createOutboxRouter(store, clock.now);

  // Routed reads never see legacy rows and never fail on legacy `created_at = 'now'`.
  assert.equal(store.getNotification('leg-wait-1'), null);
  assert.equal(store.getNotification('leg-result-1'), null);
  assert.equal(store.findNotificationByDedupeKey('approval:ap-legacy-1'), null);
  assert.equal(store.findNotificationByDedupeKey('work_ready:t-legacy-1'), null);
  assert.deepEqual(store.listNotifications(), []);
  assert.deepEqual(store.listNotifications({ batchKey: null }), []);
  assert.deepEqual(store.listSuppressions(), []);
  assert.equal(store.getBreakerEpoch('scope-a', 1), null);

  // Normal routing, digest batching, and breaker suppression work alongside legacy rows.
  const digestRec = enqueueOrThrow(router, 'routed-digest-1', eventOf({ type: 'task_completed' }), { ok: true });
  const brk1 = enqueueOrThrow(router, 'routed-brk-1', eventOf({ type: 'breaker_opened', scopeKey: 'scope-a', breakerEpoch: 1 }));
  const brk2 = router.enqueueNotification({
    dedupeKey: 'routed-brk-2',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-a', breakerEpoch: 1 }),
    payload: {},
  });
  assert.equal(brk2.status, 'suppressed_duplicate_epoch');

  const batch = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'routed-batch-1', windowEndAt: T0 + MINUTE });
  assert.equal(batch.status, 'committed');
  assert.deepEqual(batch.batch!.itemIds, [digestRec.id]);
  assert.equal(store.listNotifications().length, 3);
  assert.equal(store.getBreakerEpoch('scope-a', 1)?.notificationId, brk1.id);
  assert.equal(store.listSuppressions().length, 1);

  // Colliding with a legacy push row's `id` or `key` refuses loudly without touching the legacy row.
  assert.throws(
    () => store.putNotification({
      id: 'leg-wait-1',
      dedupeKey: 'new-key-for-legacy-id',
      recipientKey: 'owner',
      eventType: 'task_completed',
      eventKey: null,
      tier: 'digest',
      status: 'pending',
      payloadHash: 'a'.repeat(64),
      payload: '{}',
      createdAt: T0,
      batchKey: null,
      suppressedReason: null,
    }),
    isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
  );
  assert.throws(
    () => router.enqueueNotification({
      dedupeKey: 'approval:ap-legacy-1',
      recipientKey: 'owner',
      event: eventOf({ type: 'task_completed' }),
      payload: { hijack: true },
    }),
    isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
  );
  assert.throws(
    () => store.applyBatchWrite({
      batch: {
        batchKey: 'bad-legacy-batch',
        recipientKey: 'owner',
        windowEndAt: T0 + MINUTE,
        committedAt: T0,
        status: 'committed',
        itemIds: ['leg-wait-1'],
      },
      items: [{ id: 'leg-wait-1', status: 'batched', batchKey: 'bad-legacy-batch' }],
    }),
    isNotificationCode('INVALID_INPUT'),
  );
  assert.equal(store.getBatch('bad-legacy-batch'), null);

  // Every single column of every legacy row remains byte-for-byte intact.
  const legacyAfter = db.prepare("SELECT * FROM push WHERE id IN ('leg-wait-1', 'leg-result-1') ORDER BY id")
    .all()
    .map((row) => ({ ...row }));
  assert.deepEqual(legacyAfter, legacyBefore);
  assertIntegrityAndForeignKeys(db);
});

test('batch writes are atomic under validation failure, mid-write SQLite abort, outer ROLLBACK, and nested SAVEPOINT', () => {
  using fixture = createV67StoreFixture({ mode: 'file' });
  const { db } = fixture;
  const store = createLedgerNotificationStore(db);
  const clock = virtualClock(T0);
  const router = createOutboxRouter(store, clock.now);

  const n1 = enqueueOrThrow(router, 'atom-1', eventOf({ type: 'task_completed' }), { n: 1 });
  const n2 = enqueueOrThrow(router, 'atom-2', eventOf({ type: 'advisory' }), { n: 2 });

  // 1. Validation failure on second item leaves zero orphan batch and first item untouched.
  assert.throws(
    () => store.applyBatchWrite({
      batch: {
        batchKey: 'batch-missing-item',
        recipientKey: 'owner',
        windowEndAt: T0 + MINUTE,
        committedAt: T0,
        status: 'committed',
        itemIds: [n1.id, 'ntf_does_not_exist'],
      },
      items: [
        { id: n1.id, status: 'batched', batchKey: 'batch-missing-item' },
        { id: 'ntf_does_not_exist', status: 'batched', batchKey: 'batch-missing-item' },
      ],
    }),
    isNotificationCode('INVALID_INPUT'),
  );
  assert.equal(store.getBatch('batch-missing-item'), null);
  assert.equal(store.getNotification(n1.id)!.status, 'pending');
  assert.equal(store.getNotification(n1.id)!.batchKey, null);

  // 2. Mid-write SQLite trigger failure on second item (after notification_batch insert and first
  //    item update) rolls back the entire top-level BEGIN IMMEDIATE transaction.
  db.exec(`
    CREATE TRIGGER abort_second_item BEFORE UPDATE ON push
    WHEN NEW.id = '${n2.id}' AND NEW.batch_key = 'batch-trigger-abort'
    BEGIN
      SELECT RAISE(ABORT, 'simulated mid-batch disk failure');
    END;
  `);
  assert.throws(
    () => router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'batch-trigger-abort', windowEndAt: T0 + MINUTE }),
    /simulated mid-batch disk failure/,
  );
  assert.equal(store.getBatch('batch-trigger-abort'), null);
  assert.equal(store.getNotification(n1.id)!.status, 'pending');
  assert.equal(store.getNotification(n1.id)!.batchKey, null);
  assert.equal(store.getNotification(n2.id)!.status, 'pending');
  assert.equal(store.getNotification(n2.id)!.batchKey, null);

  // 3. Outer transaction rollback undoes committed batch and item mutations together, and also
  //    leaves zero stale in-memory breaker staging.
  db.exec('BEGIN IMMEDIATE');
  const outerCommitted = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'batch-outer-rb', windowEndAt: T0 + MINUTE });
  assert.equal(outerCommitted.status, 'committed');
  assert.equal(store.getBatch('batch-outer-rb')?.status, 'committed');
  assert.equal(store.getNotification(n1.id)!.status, 'batched');
  const outerBreaker = router.enqueueNotification({
    dedupeKey: 'outer-rb-brk',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-rb', breakerEpoch: 1 }),
    payload: {},
  });
  assert.equal(outerBreaker.status, 'queued');
  db.exec('ROLLBACK');

  assert.equal(store.getBatch('batch-outer-rb'), null);
  assert.equal(store.getNotification(n1.id)!.status, 'pending');
  assert.equal(store.getNotification(n1.id)!.batchKey, null);
  assert.equal(store.getNotification(n2.id)!.status, 'pending');
  assert.equal(store.getNotification(n2.id)!.batchKey, null);
  assert.equal(store.getBreakerEpoch('scope-rb', 1), null);

  // 4. Inside an outer transaction, a failing applyBatchWrite rolls back ONLY to its SAVEPOINT,
  //    keeping earlier outer-transaction work intact when the outer transaction commits.
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run(
    'proj-outer-kept',
    new Date(T0).toISOString(),
    'Kept Outer Work',
  );
  assert.throws(
    () => router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'batch-trigger-abort', windowEndAt: T0 + MINUTE }),
    /simulated mid-batch disk failure/,
  );
  assert.equal(db.isTransaction, true, 'outer transaction must remain active after SAVEPOINT rollback');
  assert.equal(store.getBatch('batch-trigger-abort'), null);
  assert.equal(store.getNotification(n1.id)!.status, 'pending');
  assert.equal(store.getNotification(n1.id)!.batchKey, null);
  db.exec('COMMIT');

  const keptProject = db.prepare('SELECT name FROM project WHERE id = ?').get('proj-outer-kept') as { name: string } | undefined;
  assert.equal(keptProject?.name, 'Kept Outer Work');
  assert.equal(store.getBatch('batch-trigger-abort'), null);
  assert.equal(store.getNotification(n1.id)!.status, 'pending');

  db.exec('DROP TRIGGER abort_second_item');
  // Now the same batch succeeds cleanly.
  const ok = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'batch-final', windowEndAt: T0 + MINUTE });
  assert.equal(ok.status, 'committed');
  assert.deepEqual(ok.batch!.itemIds, [n1.id, n2.id]);
  assertIntegrityAndForeignKeys(db);
});

test('breaker deduplication aligns with idx_push_breaker_interrupt_once across quiet downgrades, suppressions, pipe scopes, and new epochs', () => {
  using fixture = createV67StoreFixture({ mode: 'memory' });
  const { db } = fixture;
  const store = createLedgerNotificationStore(db);
  const clock = virtualClock(T0);
  const router = createOutboxRouter(store, clock.now);

  // Use a real execution-policy scope key containing JSON brackets and a pipe in budgetKey.
  const scopeA = breakerScopeKey({ agentId: 'project:p1', origin: 'external', budgetKey: 'quota|main' });
  const scopeB = breakerScopeKey({ agentId: 'project:p2', origin: 'internal', budgetKey: 'default' });
  const nightPolicy: NotificationPolicy = { quietHours: QUIET_HOURS_NIGHT, localMinuteOfDay: NIGHT_MINUTE };
  const dayPolicy: NotificationPolicy = { quietHours: QUIET_HOURS_NIGHT, localMinuteOfDay: DAY_MINUTE };

  // Multiple quiet-hours downgraded digests for (scopeA, 1) do not conflict or claim the epoch.
  const quiet1 = router.enqueueNotification({
    dedupeKey: 'q-1',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeA, breakerEpoch: 1 }),
    payload: { seq: 1 },
    policy: nightPolicy,
  });
  const quiet2 = router.enqueueNotification({
    dedupeKey: 'q-2',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeA, breakerEpoch: 1 }),
    payload: { seq: 2 },
    policy: nightPolicy,
  });
  assert.equal(quiet1.status, 'queued');
  assert.equal(quiet1.record!.tier, 'digest');
  assert.equal(quiet2.status, 'queued');
  assert.equal(quiet2.record!.tier, 'digest');
  assert.equal(store.getBreakerEpoch(scopeA, 1), null);

  // Even after quiet digests are batched and delivered, the interrupt epoch slot stays unclaimed.
  const quietBatch = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'quiet-brk-batch', windowEndAt: T0 + MINUTE });
  assert.equal(quietBatch.status, 'committed');
  router.markBatchDelivered('quiet-brk-batch');
  assert.equal(store.getBreakerEpoch(scopeA, 1), null);

  // Daytime interrupt claims (scopeA, 1).
  clock.advance(MINUTE);
  const firstInt = router.enqueueNotification({
    dedupeKey: 'int-a-1',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeA, breakerEpoch: 1 }),
    payload: { seq: 3 },
    policy: dayPolicy,
  });
  assert.equal(firstInt.status, 'queued');
  assert.equal(firstInt.record!.tier, 'interrupt');
  assert.deepEqual(store.getBreakerEpoch(scopeA, 1), {
    scopeKey: scopeA,
    breakerEpoch: 1,
    notificationId: firstInt.record!.id,
    at: T0 + MINUTE,
  });

  // Verify physical breaker columns in SQLite match the unmangled scope key and integer epoch.
  const rawFirst = db.prepare(
    'SELECT breaker_scope, breaker_epoch, first_notification_id, delivery_tier, route_status FROM push WHERE id = ?',
  ).get(firstInt.record!.id) as {
    breaker_scope: string;
    breaker_epoch: number;
    first_notification_id: string | null;
    delivery_tier: string;
    route_status: string;
  };
  assert.deepEqual({ ...rawFirst }, {
    breaker_scope: scopeA,
    breaker_epoch: 1,
    first_notification_id: null,
    delivery_tier: 'interrupt',
    route_status: 'pending',
  });

  // Multiple subsequent interrupts for (scopeA, 1) are suppressed with first_notification_id pointing to firstInt.
  clock.advance(MINUTE);
  const sup1 = router.enqueueNotification({
    dedupeKey: 'int-a-1-sup-1',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeA, breakerEpoch: 1 }),
    payload: { seq: 4 },
    policy: dayPolicy,
  });
  clock.advance(MINUTE);
  const sup2 = router.enqueueNotification({
    dedupeKey: 'int-a-1-sup-2',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeA, breakerEpoch: 1 }),
    payload: { seq: 5 },
    policy: dayPolicy,
  });
  assert.equal(sup1.status, 'suppressed_duplicate_epoch');
  assert.equal(sup1.record!.status, 'suppressed');
  assert.equal(sup1.record!.suppressedReason, 'duplicate_breaker_epoch');
  assert.equal(sup1.suppression!.firstNotificationId, firstInt.record!.id);
  assert.equal(sup2.status, 'suppressed_duplicate_epoch');
  assert.equal(sup2.suppression!.firstNotificationId, firstInt.record!.id);

  const rawSup1 = db.prepare('SELECT breaker_scope, breaker_epoch, first_notification_id, route_status FROM push WHERE id = ?')
    .get(sup1.record!.id) as Record<string, unknown>;
  assert.deepEqual({ ...rawSup1 }, {
    breaker_scope: scopeA,
    breaker_epoch: 1,
    first_notification_id: firstInt.record!.id,
    route_status: 'suppressed',
  });
  assert.deepEqual(store.listSuppressions(), [
    { scopeKey: scopeA, breakerEpoch: 1, firstNotificationId: firstInt.record!.id, at: T0 + 2 * MINUTE },
    { scopeKey: scopeA, breakerEpoch: 1, firstNotificationId: firstInt.record!.id, at: T0 + 3 * MINUTE },
  ]);

  // Direct store write attempting a second unsuppressed interrupt for (scopeA, 1) is blocked by
  // SQLite's partial unique index `idx_push_breaker_interrupt_once` (both while pending and after delivered).
  assert.throws(
    () => store.putNotification({
      id: 'ntf_direct_dup_1',
      dedupeKey: 'direct-dup-1',
      recipientKey: 'owner',
      eventType: 'breaker_opened',
      eventKey: `${scopeA}|1`,
      tier: 'interrupt',
      status: 'pending',
      payloadHash: 'c'.repeat(64),
      payload: '{}',
      createdAt: T0 + 4 * MINUTE,
      batchKey: null,
      suppressedReason: null,
    }),
    /UNIQUE constraint failed/,
  );

  // Transition first interrupt to delivered: still blocks a second unsuppressed interrupt!
  store.putNotification({ ...firstInt.record!, status: 'delivered' });
  assert.equal(store.getBreakerEpoch(scopeA, 1)?.notificationId, firstInt.record!.id);
  assert.throws(
    () => store.putNotification({
      id: 'ntf_direct_dup_2',
      dedupeKey: 'direct-dup-2',
      recipientKey: 'owner',
      eventType: 'breaker_opened',
      eventKey: `${scopeA}|1`,
      tier: 'interrupt',
      status: 'delivered',
      payloadHash: 'd'.repeat(64),
      payload: '{}',
      createdAt: T0 + 5 * MINUTE,
      batchKey: null,
      suppressedReason: null,
    }),
    /UNIQUE constraint failed/,
  );

  // New epoch (scopeA, 2) and distinct scope (scopeB, 1) both open cleanly.
  const nextEpoch = router.enqueueNotification({
    dedupeKey: 'int-a-2',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeA, breakerEpoch: 2 }),
    payload: { seq: 6 },
    policy: dayPolicy,
  });
  const otherScope = router.enqueueNotification({
    dedupeKey: 'int-b-1',
    recipientKey: 'owner',
    event: eventOf({ type: 'breaker_opened', scopeKey: scopeB, breakerEpoch: 1 }),
    payload: { seq: 7 },
    policy: dayPolicy,
  });
  assert.equal(nextEpoch.status, 'queued');
  assert.equal(otherScope.status, 'queued');
  assert.equal(store.getBreakerEpoch(scopeA, 2)?.notificationId, nextEpoch.record!.id);
  assert.equal(store.getBreakerEpoch(scopeB, 1)?.notificationId, otherScope.record!.id);

  assertIntegrityAndForeignKeys(db);
});

test('file-backed close and reopen preserves unconfirmed batches, pending/unknown notifications, and breaker state without resending or mis-marking delivered', () => {
  using fixture = createV67StoreFixture({ mode: 'file' });
  const dbPath = fixture.path;
  const clock = virtualClock(T0);

  let pendingInterruptId = '';
  let futureDigestId = '';
  let committedItemIds: string[] = [];
  let unknownConfirmItemIds: string[] = [];
  let unknownReleaseItemIds: string[] = [];
  let firstBreakerId = '';
  let suppressedBreakerId = '';

  // Session 1: populate pending, committed, indeterminate (unknown), and breaker records, then close.
  {
    const store = createLedgerNotificationStore(fixture.db);
    const router = createOutboxRouter(store, clock.now);

    const pendingInt = enqueueOrThrow(router, 'rec-int-1', eventOf({ type: 'blocking_decision' }), { q: 'approve?' });
    pendingInterruptId = pendingInt.id;

    const c1 = enqueueOrThrow(router, 'rec-c-1', eventOf({ type: 'task_completed' }), { t: 'c1' });
    clock.advance(MINUTE);
    const c2 = enqueueOrThrow(router, 'rec-c-2', eventOf({ type: 'advisory' }), { t: 'c2' });
    const committed = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'b-committed', windowEndAt: T0 + MINUTE });
    assert.equal(committed.status, 'committed');
    committedItemIds = [...committed.batch!.itemIds];
    assert.deepEqual(committedItemIds, [c1.id, c2.id]);

    clock.advance(MINUTE);
    const u1 = enqueueOrThrow(router, 'rec-u-1', eventOf({ type: 'task_completed' }), { t: 'u1' });
    const u2 = enqueueOrThrow(router, 'rec-u-2', eventOf({ type: 'recovery_notice' }), { t: 'u2' });
    const unk1 = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'b-unknown-confirm', windowEndAt: T0 + 2 * MINUTE });
    assert.equal(unk1.status, 'committed');
    unknownConfirmItemIds = [...unk1.batch!.itemIds];
    assert.deepEqual(unknownConfirmItemIds, [u1.id, u2.id]);
    router.markBatchIndeterminate('b-unknown-confirm');

    clock.advance(MINUTE);
    const r1 = enqueueOrThrow(router, 'rec-r-1', eventOf({ type: 'consolidation_summary' }), { t: 'r1' });
    const unk2 = router.commitDigestBatch({ recipientKey: 'owner', batchKey: 'b-unknown-release', windowEndAt: T0 + 3 * MINUTE });
    assert.equal(unk2.status, 'committed');
    unknownReleaseItemIds = [...unk2.batch!.itemIds];
    assert.deepEqual(unknownReleaseItemIds, [r1.id]);
    router.markBatchIndeterminate('b-unknown-release');

    // A pending digest created after the previous windows.
    clock.advance(5 * MINUTE);
    const fut = enqueueOrThrow(router, 'rec-future-digest', eventOf({ type: 'compute_pool_sleep_wake' }), { parked: 1 });
    futureDigestId = fut.id;

    // Breaker open + suppressed repeat before shutdown.
    const b1 = router.enqueueNotification({
      dedupeKey: 'rec-brk-1',
      recipientKey: 'owner',
      event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-reopen', breakerEpoch: 5 }),
      payload: { gen: 5 },
    });
    const b2 = router.enqueueNotification({
      dedupeKey: 'rec-brk-2',
      recipientKey: 'owner',
      event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-reopen', breakerEpoch: 5 }),
      payload: { gen: 5, dup: true },
    });
    assert.equal(b1.status, 'queued');
    assert.equal(b2.status, 'suppressed_duplicate_epoch');
    firstBreakerId = b1.record!.id;
    suppressedBreakerId = b2.record!.id;

    // Close DB handle while keeping the fixture temp directory on disk.
    fixture.db.close();
  }

  // Session 2: reopen from disk and verify full durability, no blind resend, no blind delivery mark.
  {
    using reopened = new DatabaseSync(dbPath);
    reopened.exec('PRAGMA foreign_keys = ON');
    const store = createLedgerNotificationStore(reopened);
    const router = createOutboxRouter(store, clock.now);

    // Unconfirmed batches survive intact with exact timestamps and itemIds.
    const unconfirmed = store.listBatches({ recipientKey: 'owner' });
    assert.deepEqual(
      unconfirmed.map((b) => ({ batchKey: b.batchKey, status: b.status, itemIds: b.itemIds })),
      [
        { batchKey: 'b-committed', status: 'committed', itemIds: committedItemIds },
        { batchKey: 'b-unknown-confirm', status: 'indeterminate', itemIds: unknownConfirmItemIds },
        { batchKey: 'b-unknown-release', status: 'indeterminate', itemIds: unknownReleaseItemIds },
      ],
    );
    assert.equal(store.listBatches({ status: 'indeterminate' }).length, 2);

    // Pending notifications (interrupt + unbatched digest + breaker interrupt) survive intact.
    assert.equal(store.getNotification(pendingInterruptId)?.status, 'pending');
    assert.equal(store.getNotification(futureDigestId)?.status, 'pending');
    assert.equal(store.getNotification(suppressedBreakerId)?.status, 'suppressed');
    assert.equal(store.getNotification(suppressedBreakerId)?.suppressedReason, 'duplicate_breaker_epoch');

    // Held items of committed & indeterminate batches are NEVER swept into a new brief.
    const noResend = router.commitDigestBatch({
      recipientKey: 'owner',
      batchKey: 'b-after-reopen-old-window',
      windowEndAt: T0 + 3 * MINUTE,
    });
    assert.equal(noResend.status, 'empty');
    assert.equal(noResend.batch, null);
    assert.equal(store.getBatch('b-after-reopen-old-window'), null);

    // Re-running an existing batchKey is idempotent (duplicate).
    const dupUnk = router.commitDigestBatch({
      recipientKey: 'owner',
      batchKey: 'b-unknown-confirm',
      windowEndAt: T0 + 2 * MINUTE,
    });
    assert.equal(dupUnk.status, 'duplicate');
    assert.equal(dupUnk.batch!.status, 'indeterminate');

    // Indeterminate batch cannot be blindly marked delivered without reconcileBatch.
    assert.throws(() => router.markBatchDelivered('b-unknown-confirm'), isNotificationCode('INVALID_BATCH_STATE'));
    assert.throws(() => router.markBatchFailed('b-unknown-confirm'), isNotificationCode('INVALID_BATCH_STATE'));

    // Breaker epoch & suppressions survived reopen; another repeat is still suppressed.
    assert.equal(store.getBreakerEpoch('scope-reopen', 5)?.notificationId, firstBreakerId);
    assert.equal(store.listSuppressions().length, 1);
    clock.advance(MINUTE);
    const b3AfterReopen = router.enqueueNotification({
      dedupeKey: 'rec-brk-3-after-reopen',
      recipientKey: 'owner',
      event: eventOf({ type: 'breaker_opened', scopeKey: 'scope-reopen', breakerEpoch: 5 }),
      payload: {},
    });
    assert.equal(b3AfterReopen.status, 'suppressed_duplicate_epoch');
    assert.equal(b3AfterReopen.suppression!.firstNotificationId, firstBreakerId);
    assert.equal(store.listSuppressions().length, 2);

    // Explicit reconciliation: confirm `b-unknown-confirm` delivered, release `b-unknown-release`.
    const confirmed = router.reconcileBatch('b-unknown-confirm', { outcome: 'delivered' });
    assert.equal(confirmed.status, 'delivered');
    for (const id of unknownConfirmItemIds) {
      assert.equal(store.getNotification(id)?.status, 'delivered');
      assert.equal(store.getNotification(id)?.batchKey, 'b-unknown-confirm');
    }

    const released = router.reconcileBatch('b-unknown-release', { outcome: 'not_delivered' });
    assert.equal(released.status, 'released');
    for (const id of unknownReleaseItemIds) {
      assert.equal(store.getNotification(id)?.status, 'pending');
      assert.equal(store.getNotification(id)?.batchKey, null);
    }

    // Released item + future digest can now be batched cleanly; confirmed items are never re-picked.
    const nextBatch = router.commitDigestBatch({
      recipientKey: 'owner',
      batchKey: 'b-post-reconcile',
      windowEndAt: T0 + 10 * MINUTE,
    });
    assert.equal(nextBatch.status, 'committed');
    assert.deepEqual(nextBatch.batch!.itemIds, [...unknownReleaseItemIds, futureDigestId]);
    router.markBatchDelivered('b-post-reconcile');

    assertIntegrityAndForeignKeys(reopened);
  }

  // Session 3: reopen once more to confirm reconciled states persisted durably.
  {
    using verified = new DatabaseSync(dbPath, { readOnly: true });
    const store = createLedgerNotificationStore(verified);
    assert.equal(store.getBatch('b-committed')?.status, 'committed');
    assert.equal(store.getBatch('b-unknown-confirm')?.status, 'delivered');
    assert.equal(store.getBatch('b-unknown-release')?.status, 'released');
    assert.equal(store.getBatch('b-post-reconcile')?.status, 'delivered');
    assert.equal(store.getNotification(pendingInterruptId)?.status, 'pending');
    assert.equal(store.getNotification(futureDigestId)?.status, 'delivered');
    assert.equal(store.listSuppressions().length, 2);
  }
});

test('direct OutboxStore calls and custom resolveProjectId uphold persistence, staging cleanup, and FK invariants', () => {
  using fixture = createV67StoreFixture({
    mode: 'memory',
    seedV66: (db) => {
      db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run(
        'proj-custom',
        '2026-12-07T00:00:00.000Z',
        'Custom Project',
      );
    },
  });
  const { db } = fixture;

  // Custom resolveProjectId binds valid projects and fails loudly on invalid FK references.
  const boundStore = createLedgerNotificationStore(db, {
    resolveProjectId: (record) => (record.recipientKey === 'project:proj-custom' ? 'proj-custom' : null),
  });
  const router = createOutboxRouter(boundStore, () => T0);
  const bound = enqueueOrThrow(
    router,
    'custom-proj-1',
    eventOf({ type: 'task_completed' }),
    { ok: true },
    'project:proj-custom',
  );
  const boundRow = db.prepare('SELECT project_id FROM push WHERE id = ?').get(bound.id) as { project_id: string | null };
  assert.equal(boundRow.project_id, 'proj-custom');

  const badFkStore = createLedgerNotificationStore(db, { resolveProjectId: () => 'proj-nonexistent' });
  const badFkRouter = createOutboxRouter(badFkStore, () => T0);
  assert.throws(
    () => badFkRouter.enqueueNotification({
      dedupeKey: 'bad-fk-1',
      recipientKey: 'owner',
      event: eventOf({ type: 'task_completed' }),
      payload: {},
    }),
    /FOREIGN KEY constraint failed/,
  );

  // Direct store breaker staging & direct suppressed notification without prior putSuppression.
  const store = createLedgerNotificationStore(db);
  store.putBreakerEpoch({ scopeKey: 'direct-scope', breakerEpoch: 3, notificationId: 'ntf_direct_first', at: T0 });
  assert.deepEqual(store.getBreakerEpoch('direct-scope', 3), {
    scopeKey: 'direct-scope',
    breakerEpoch: 3,
    notificationId: 'ntf_direct_first',
    at: T0,
  });
  store.putNotification({
    id: 'ntf_direct_first',
    dedupeKey: 'direct-brk-first',
    recipientKey: 'owner',
    eventType: 'breaker_opened',
    eventKey: 'direct-scope|3',
    tier: 'interrupt',
    status: 'pending',
    payloadHash: 'e'.repeat(64),
    payload: '{}',
    createdAt: T0,
    batchKey: null,
    suppressedReason: null,
  });
  // Direct suppressed row resolves first_notification_id automatically from SQLite.
  store.putNotification({
    id: 'ntf_direct_sup',
    dedupeKey: 'direct-brk-sup',
    recipientKey: 'owner',
    eventType: 'breaker_opened',
    eventKey: 'direct-scope|3',
    tier: 'interrupt',
    status: 'suppressed',
    payloadHash: 'f'.repeat(64),
    payload: '{}',
    createdAt: T0 + MINUTE,
    batchKey: null,
    suppressedReason: 'duplicate_breaker_epoch',
  });
  assert.deepEqual(store.listSuppressions(), [
    { scopeKey: 'direct-scope', breakerEpoch: 3, firstNotificationId: 'ntf_direct_first', at: T0 + MINUTE },
  ]);
  assertIntegrityAndForeignKeys(db);
});

test('service/ledger-notification-store.ts carries no retired vocabulary, no timers, no host clock, and no non-Latin copy', () => {
  const source = readFileSync(new URL('../service/ledger-notification-store.ts', import.meta.url), 'utf8');
  const retired = ['episode_fts', 'episode', 'execution_mode', 'setTimeout', 'setInterval', 'Date.now', 'token_bucket'];
  const nonLatinCopy = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
  for (const token of retired) {
    assert.equal(source.includes(token), false, `ledger-notification-store.ts must not mention ${token}`);
  }
  assert.equal(nonLatinCopy.test(source), false, 'ledger-notification-store.ts must not carry hardcoded non-Latin copy');
});
