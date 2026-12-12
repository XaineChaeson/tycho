// End-to-end production notification routing & physical Outbox delivery tests (Wave 2E-8).
//
// Failures guarded by this suite:
//   - `service/pushes.ts` bypassing `classifyNotification` / `createOutboxRouter` / SQLite
//     `LedgerNotificationStore`, or bypassing `service/outbox.ts` + `service/outbox-sender.ts`
//     as the single physical delivery path;
//   - wrong priority or conditional classification: blocking requests losing priority over digest
//     batches in `outbox.takeDue()`, `ready_delivery` ignoring `notifyOwner`, or
//     `node_unverified_offline` ignoring `blocksActiveWork`;
//   - quiet-hours bugs: failing across midnight (`23:00` -> `08:00`), wrong exclusive end boundary,
//     allowing urgent bypass when only the message or only the policy allows it, or auto-flushing
//     digests / reminders inside quiet hours;
//   - idempotency & conflict regressions: duplicate `(recipient, key, event, payload)` creating
//     duplicate outbox rows, or same key with different payload/recipient/event silently overwriting
//     instead of throwing `NOTIFICATION_KEY_CONFLICT`;
//   - breaker storm: emitting more than one unsuppressed `breaker_opened` interrupt per
//     `(breaker_scope, breaker_epoch)`, or quiet-hours downgraded breaker digests consuming the slot;
//   - non-atomic batch commit leaving orphan `notification_batch`, `push`, or partial multi-channel
//     `outbox` rows when a channel insert fails midway, or holding a SQLite transaction/lock during
//     async network delivery (`await send(row)`);
//   - multi-channel settlement defects: partial channel delivery releasing items and re-sending the
//     already-delivered channel, uncertain (`DeliveryUncertainError` / unknown) deliveries getting
//     retried or swept into a new batch key, non-Error throws falsely settling as `sent`, or
//     explicit owner confirmation / not_delivered reconciliation failing to advance batch state;
//   - legacy v66 coexistence & recovery defects: pre-migration `push` (`route_status IS NULL`) and
//     legacy `outbox` rows failing to drain alongside routed rows, reminders / daily brief /
//     `supplementResult` breaking, `Db.reopen()` leaving a closed SQLite handle inside the
//     notification store, or formal reports ever being reconstructed from diagnostics.
import './guard.ts';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { InputError } from '../service/errors.ts';
import { createNotify } from '../service/notify.ts';
import { NotificationError } from '../service/notification-routing.ts';
import { DeliveryUncertainError, type OutboxRow } from '../service/outbox.ts';
import { createOutboxSender } from '../service/outbox-sender.ts';
import { DEFAULT_PUSH_POLICY, type PushPolicy } from '../service/pushes.ts';
import { fixture, retryAfter, tune, tuned, USER } from './helpers.ts';

const OWNER = 'owner-1';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse('2026-12-08T04:00:00.000Z'); // 12:00 UTC+8 (daytime)

function virtualClock(startMs = T0) {
  let current = startMs;
  return {
    now: () => current,
    date: () => new Date(current),
    set: (ms: number) => { current = ms; },
    advance: (ms: number) => { current += ms; },
  };
}

async function until(read: () => unknown, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await sleep(5);
  }
}

function isNotificationCode(code: string) {
  return (err: unknown): boolean => {
    assert.ok(err instanceof NotificationError, `expected NotificationError, got ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  };
}

function setupDualChannel(
  t: TestContext,
  opts: {
    clock?: ReturnType<typeof virtualClock>;
    policy?: Partial<PushPolicy>;
    enableWeixin?: boolean;
  } = {},
) {
  const clock = opts.clock ?? virtualClock();
  const policy: PushPolicy = { ...DEFAULT_PUSH_POLICY, ...opts.policy };
  const weixinTarget = { channel: 'weixin', target: { chatid: 'weixin:bot:owner', chat_type: 1 as const } };
  const f = fixture(t, {
    clock: clock.now,
    pushPolicy: () => policy,
    ...(opts.enableWeixin === false ? {} : { noticeTargets: () => [weixinTarget] }),
  });
  f.ledger.setWhitelist({ wecom: [OWNER], weixin: [OWNER], console: ['console'] }, USER);
  f.ledger.setChannels(opts.enableWeixin === false ? ['console', 'wecom'] : ['console', 'wecom', 'weixin']);
  const notify = createNotify({
    ledger: f.ledger,
    owner: () => OWNER,
    publicUrl: () => 'https://tycho.example',
    direct: async () => {},
  });
  const outboxRows = (filter?: (row: OutboxRow) => boolean): OutboxRow[] => {
    const all = f.peek<OutboxRow>('SELECT * FROM outbox ORDER BY rowid');
    return filter ? all.filter(filter) : all;
  };
  return { f, clock, policy, notify, outboxRows, weixinTarget };
}

test('classification tiers, conditional interrupts, and blocking priority in outbox.takeDue', (t) => {
  const { f, clock, outboxRows } = setupDualChannel(t, { enableWeixin: false });

  // Silent events are logged in push (`route_status = 'logged'`) and never enter outbox.
  const silent = f.ledger.notifications.enqueue({
    dedupeKey: 'silent-hb-1',
    recipientKey: 'owner',
    event: { type: 'heartbeat' },
    payload: { seq: 1 },
  });
  assert.equal(silent.status, 'queued');
  assert.equal(silent.record?.tier, 'silent');
  assert.equal(silent.record?.status, 'logged');
  assert.equal(silent.outboxRows.length, 0);
  assert.equal(outboxRows().length, 0);

  // Unknown event types fail closed with INVALID_INPUT.
  assert.throws(
    () => f.ledger.notifications.enqueue({
      dedupeKey: 'bad-type-1',
      recipientKey: 'owner',
      event: { type: 'unknown_kind' as never },
      payload: {},
    }),
    isNotificationCode('INVALID_INPUT'),
  );

  // ready_delivery respects notifyOwner: false -> digest (no outbox), true -> interrupt (outbox).
  const readyDigest = f.ledger.notifications.enqueue({
    dedupeKey: 'ready-digest-1',
    recipientKey: 'owner',
    event: { type: 'ready_delivery', notifyOwner: false },
    payload: { task_id: 't-1', summary: 'routine ready' },
  });
  assert.equal(readyDigest.record?.tier, 'digest');
  assert.equal(readyDigest.record?.status, 'pending');
  assert.equal(readyDigest.outboxRows.length, 0);

  const readyInterrupt = f.ledger.notifications.enqueue({
    dedupeKey: 'ready-interrupt-1',
    recipientKey: 'owner',
    event: { type: 'ready_delivery', notifyOwner: true },
    payload: { task_id: 't-2', summary: 'owner requested ready' },
  });
  assert.equal(readyInterrupt.record?.tier, 'interrupt');
  assert.equal(readyInterrupt.outboxRows.length, 1);

  // node_unverified_offline respects blocksActiveWork: false -> digest, true -> interrupt.
  const offlineDigest = f.ledger.notifications.enqueue({
    dedupeKey: 'offline-idle-1',
    recipientKey: 'owner',
    event: { type: 'node_unverified_offline', blocksActiveWork: false },
    payload: { machine_id: 'm-idle' },
  });
  assert.equal(offlineDigest.record?.tier, 'digest');
  assert.equal(offlineDigest.outboxRows.length, 0);

  const offlineInterrupt = f.ledger.notifications.enqueue({
    dedupeKey: 'offline-active-1',
    recipientKey: 'owner',
    event: { type: 'node_unverified_offline', blocksActiveWork: true },
    payload: { machine_id: 'm-active' },
  });
  assert.equal(offlineInterrupt.record?.tier, 'interrupt');
  assert.equal(offlineInterrupt.outboxRows.length, 1);

  // Commit the pending digest items FIRST, then enqueue a blocking_decision AFTER it.
  // `outbox.takeDue()` must still deliver blocking/interrupt notifications ahead of digest batches!
  const batch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'digest-priority-1',
    windowEndAt: clock.now(),
  });
  assert.equal(batch.status, 'committed');
  assert.equal(batch.batch?.itemIds.length, 2);
  assert.equal(batch.outboxRows.length, 1);

  clock.advance(1000);
  const blocking = f.ledger.notifications.enqueue({
    dedupeKey: 'blocking-dec-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision' },
    payload: { title: '生产发布前审批', content: '需要你立即审批生产变更' },
  });
  assert.equal(blocking.record?.tier, 'interrupt');
  assert.equal(blocking.outboxRows.length, 1);

  const due = f.ledger.outbox.takeDue(new Date(Math.max(Date.now(), clock.now()) + 5000));
  const blockingIdx = due.findIndex((row) => row.id === blocking.outboxRows[0]!.id);
  const batchIdx = due.findIndex((row) => row.id === batch.outboxRows[0]!.id);
  assert.ok(blockingIdx >= 0 && batchIdx >= 0);
  assert.ok(blockingIdx < batchIdx, `blocking request (idx=${blockingIdx}) must take priority over digest batch (idx=${batchIdx})`);
});

test('quiet hours cross midnight with explicit UTC offset and require both event+policy for urgent bypass', (t) => {
  // 2026-12-08T15:30:00.000Z + 480 min (UTC+8) = 23:30 local time (inside [23:00, 08:00)).
  const nightBeforeMidnight = Date.parse('2026-12-08T15:30:00.000Z');
  const nightAfterMidnight = Date.parse('2026-12-08T16:15:00.000Z'); // 00:15 UTC+8 (inside)
  const exactWindowEnd = Date.parse('2026-12-09T00:00:00.000Z');     // 08:00 UTC+8 (outside, exclusive)

  const clock = virtualClock(nightBeforeMidnight);
  const { f, outboxRows } = setupDualChannel(t, {
    clock,
    enableWeixin: false,
    policy: {
      quietHours: { startMinute: 23 * 60, endMinute: 8 * 60 },
      utcOffsetMinutes: 480,
      allowUrgentBypass: false,
      digestWindowMs: 0,
    },
  });

  // 1. Non-urgent interrupt at 23:30 is downgraded to digest (no outbox row).
  const normalNight = f.ledger.notifications.enqueue({
    dedupeKey: 'night-normal-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision' },
    payload: { content: '普通审批' },
  });
  assert.equal(normalNight.record?.tier, 'digest');
  assert.equal(normalNight.outboxRows.length, 0);

  // 2. Urgent event with policy allowUrgentBypass=false stays digest!
  const urgentBlocked = f.ledger.notifications.enqueue({
    dedupeKey: 'night-urgent-blocked',
    recipientKey: 'owner',
    event: { type: 'blocking_decision', urgent: true },
    payload: { content: '紧急但策略未放行' },
  });
  assert.equal(urgentBlocked.record?.tier, 'digest');
  assert.equal(urgentBlocked.outboxRows.length, 0);

  // 3. Cross-midnight at 00:15: non-urgent event with policy allowUrgentBypass=true STILL stays digest!
  clock.set(nightAfterMidnight);
  const nonUrgentEvenWithPolicy = f.ledger.notifications.enqueue({
    dedupeKey: 'night-policy-only',
    recipientKey: 'owner',
    event: { type: 'blocking_decision', urgent: false },
    payload: { content: '策略允许但消息不紧急' },
    policy: { allowUrgentBypass: true },
  });
  assert.equal(nonUrgentEvenWithPolicy.record?.tier, 'digest');
  assert.equal(nonUrgentEvenWithPolicy.outboxRows.length, 0);

  // 4. Both message urgent=true AND policy allowUrgentBypass=true bypass quiet hours!
  const urgentAllowed = f.ledger.notifications.enqueue({
    dedupeKey: 'night-urgent-allowed',
    recipientKey: 'owner',
    event: { type: 'critical_persistence_failure', urgent: true },
    payload: { content: '磁盘写入严重故障' },
    policy: { allowUrgentBypass: true },
  });
  assert.equal(urgentAllowed.record?.tier, 'interrupt');
  assert.equal(urgentAllowed.outboxRows.length, 1);

  // 5. pushTick DURING quiet hours must NOT auto-flush the overnight digests.
  f.ledger.pushTick(new Date(nightAfterMidnight + 30 * MINUTE));
  assert.equal(outboxRows().length, 1, 'only the double-allowed urgent interrupt went to outbox at night');
  assert.equal(f.ledger.notifications.list({ recipientKey: 'owner', tier: 'digest', status: 'pending' }).length, 3);

  // 6. At exact 08:00 (endMinute is exclusive), interrupts work normally AND pushTick flushes overnight digests!
  clock.set(exactWindowEnd);
  const morningInterrupt = f.ledger.notifications.enqueue({
    dedupeKey: 'morning-interrupt-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision' },
    payload: { content: '早间审批' },
  });
  assert.equal(morningInterrupt.record?.tier, 'interrupt');
  assert.equal(morningInterrupt.outboxRows.length, 1);

  f.ledger.pushTick(new Date(exactWindowEnd));
  assert.equal(f.ledger.notifications.list({ recipientKey: 'owner', tier: 'digest', status: 'pending' }).length, 0);
  const batches = f.ledger.notifications.listBatches({ recipientKey: 'owner' });
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.status, 'committed');
  assert.equal(batches[0]!.itemIds.length, 3);
  assert.equal(outboxRows().length, 3, 'urgent night + morning interrupt + flushed morning digest batch');
});

test('idempotent replay on canonical payload, explicit conflict on mismatch, and single breaker interrupt per epoch', (t) => {
  const clock = virtualClock(T0);
  const { f, outboxRows } = setupDualChannel(t, { clock, enableWeixin: false });

  // Idempotent replay with reordered JSON keys produces 0 extra outbox rows.
  const first = f.ledger.notifications.enqueue({
    dedupeKey: 'idem-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision' },
    payload: { b: 2, a: 1, content: '审批 A' },
  });
  assert.equal(first.status, 'queued');
  assert.equal(first.outboxRows.length, 1);

  const replay = f.ledger.notifications.enqueue({
    dedupeKey: 'idem-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision' },
    payload: { content: '审批 A', a: 1, b: 2 },
  });
  assert.equal(replay.status, 'duplicate');
  assert.equal(replay.record?.id, first.record?.id);
  assert.equal(replay.outboxRows.length, 0);
  assert.equal(outboxRows().length, 1);

  // Same key with different payload / recipient / event throws NOTIFICATION_KEY_CONFLICT.
  assert.throws(
    () => f.ledger.notifications.enqueue({
      dedupeKey: 'idem-1',
      recipientKey: 'owner',
      event: { type: 'blocking_decision' },
      payload: { a: 1, b: 999, content: '审批 A' },
    }),
    isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
  );
  assert.throws(
    () => f.ledger.notifications.enqueue({
      dedupeKey: 'idem-1',
      recipientKey: 'other-recipient',
      event: { type: 'blocking_decision' },
      payload: { a: 1, b: 2, content: '审批 A' },
    }),
    isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
  );
  assert.throws(
    () => f.ledger.notifications.enqueue({
      dedupeKey: 'idem-1',
      recipientKey: 'owner',
      event: { type: 'critical_persistence_failure' },
      payload: { a: 1, b: 2, content: '审批 A' },
    }),
    isNotificationCode('NOTIFICATION_KEY_CONFLICT'),
  );

  // Breaker single-interrupt per (breaker_scope, breaker_epoch):
  // Quiet-hours downgraded digest does NOT consume the interrupt slot.
  const quietPolicy = { quietHours: { startMinute: 23 * 60, endMinute: 8 * 60 }, localMinuteOfDay: 23 * 60 + 30 };
  const brkQuiet = f.ledger.notifications.enqueue({
    dedupeKey: 'brk-quiet-1',
    recipientKey: 'owner',
    event: { type: 'breaker_opened', scopeKey: 'scope-x', breakerEpoch: 3 },
    payload: { reason: 'night' },
    policy: quietPolicy,
  });
  assert.equal(brkQuiet.status, 'queued');
  assert.equal(brkQuiet.record?.tier, 'digest');
  assert.equal(brkQuiet.outboxRows.length, 0);
  assert.equal(f.ledger.notifications.getBreakerEpoch('scope-x', 3), null);

  // First unsuppressed interrupt claims (scope-x, 3) and emits 1 outbox row.
  const brkFirst = f.ledger.notifications.enqueue({
    dedupeKey: 'brk-first-1',
    recipientKey: 'owner',
    event: { type: 'breaker_opened', scopeKey: 'scope-x', breakerEpoch: 3 },
    payload: { reason: 'day' },
  });
  assert.equal(brkFirst.status, 'queued');
  assert.equal(brkFirst.record?.tier, 'interrupt');
  assert.equal(brkFirst.outboxRows.length, 1);
  assert.equal(f.ledger.notifications.getBreakerEpoch('scope-x', 3)?.notificationId, brkFirst.record?.id);

  // Repeat observation for SAME (scope-x, 3) with a DIFFERENT dedupeKey is suppressed & emits 0 outbox rows!
  const brkRepeat = f.ledger.notifications.enqueue({
    dedupeKey: 'brk-repeat-2',
    recipientKey: 'owner',
    event: { type: 'breaker_opened', scopeKey: 'scope-x', breakerEpoch: 3 },
    payload: { reason: 'repeat' },
  });
  assert.equal(brkRepeat.status, 'suppressed_duplicate_epoch');
  assert.equal(brkRepeat.record?.status, 'suppressed');
  assert.equal(brkRepeat.suppression?.firstNotificationId, brkFirst.record?.id);
  assert.equal(brkRepeat.outboxRows.length, 0);
  assert.equal(f.ledger.notifications.listSuppressions().length, 1);

  // Next epoch (scope-x, 4) emits cleanly.
  const brkNextEpoch = f.ledger.notifications.enqueue({
    dedupeKey: 'brk-epoch-4',
    recipientKey: 'owner',
    event: { type: 'breaker_opened', scopeKey: 'scope-x', breakerEpoch: 4 },
    payload: { reason: 'new-epoch' },
  });
  assert.equal(brkNextEpoch.status, 'queued');
  assert.equal(brkNextEpoch.outboxRows.length, 1);

  // Legacy `enqueueNotification(wecom, 'breaker_open', ...)` also enforces single interrupt per epoch!
  f.ledger.enqueueNotification('wecom', 'breaker_open', {
    external_id: 'breaker-open:scope-legacy:1',
    scope_key: 'scope-legacy',
    agent_id: `project:${f.projectId}`,
    origin: 'external',
    budget_key: 'default',
    generation: 1,
    reason: 'root_chain_rate',
    project_id: f.projectId,
  });
  f.ledger.enqueueNotification('wecom', 'breaker_open', {
    external_id: 'breaker-open:scope-legacy:1:dup',
    scope_key: 'scope-legacy',
    agent_id: `project:${f.projectId}`,
    origin: 'external',
    budget_key: 'default',
    generation: 1,
    reason: 'root_chain_rate',
    project_id: f.projectId,
  });
  const legacyBreakerOutbox = outboxRows((row) => row.kind === 'breaker_open');
  assert.equal(legacyBreakerOutbox.length, 1, 'duplicate breaker_open in same epoch must emit only 1 outbox row');
});

test('atomic single-transaction batch commit rolls back notification_batch, push items, and outbox rows together on failure', (t) => {
  const { f, clock, outboxRows } = setupDualChannel(t, { enableWeixin: true });

  const d1 = f.ledger.notifications.enqueue({
    dedupeKey: 'atom-d1',
    recipientKey: 'owner',
    event: { type: 'task_completed' },
    payload: { project_id: f.projectId, summary: '完成 1' },
  });
  const d2 = f.ledger.notifications.enqueue({
    dedupeKey: 'atom-d2',
    recipientKey: 'owner',
    event: { type: 'advisory' },
    payload: { project_id: f.projectId, summary: '提示 2' },
  });

  // Inject a SQLite trigger that aborts when inserting the SECOND channel (`weixin`) outbox row.
  f.force(`
    CREATE TRIGGER abort_weixin_batch_insert BEFORE INSERT ON outbox
    WHEN NEW.channel = 'weixin' AND json_extract(NEW.payload_json, '$.batch_key') = 'batch-atomic-fail'
    BEGIN
      SELECT RAISE(ABORT, 'simulated second-channel outbox failure');
    END;
  `);

  assert.throws(
    () => f.ledger.notifications.commitDigestBatch({
      recipientKey: 'owner',
      batchKey: 'batch-atomic-fail',
      windowEndAt: clock.now(),
    }),
    /simulated second-channel outbox failure/,
  );

  // Entire transaction rolled back: 0 notification_batch, both pushes remain pending/unbatched, 0 outbox rows (even wecom)!
  assert.equal(f.ledger.notifications.getBatch('batch-atomic-fail'), null);
  assert.equal(f.ledger.notifications.get(d1.record!.id)?.status, 'pending');
  assert.equal(f.ledger.notifications.get(d1.record!.id)?.batchKey, null);
  assert.equal(f.ledger.notifications.get(d2.record!.id)?.status, 'pending');
  assert.equal(f.ledger.notifications.get(d2.record!.id)?.batchKey, null);
  assert.equal(outboxRows().length, 0, 'first-channel wecom row must roll back with second-channel failure');

  // Drop trigger and commit cleanly -> notification_batch + both push members + both channel outbox rows land together.
  f.force('DROP TRIGGER abort_weixin_batch_insert');
  const committed = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-atomic-ok',
    windowEndAt: clock.now(),
  });
  assert.equal(committed.status, 'committed');
  assert.deepEqual(committed.batch?.itemIds, [d1.record!.id, d2.record!.id]);
  assert.deepEqual(committed.outboxRows.map((row) => row.channel).sort(), ['wecom', 'weixin']);
  assert.equal(f.ledger.notifications.get(d1.record!.id)?.status, 'batched');
  assert.equal(f.ledger.notifications.get(d2.record!.id)?.status, 'batched');
});

test('multi-channel independent settlement, no lock during await, uncertain never auto-resends, and explicit reconciliation', async (t) => {
  const { f, clock, outboxRows, notify } = setupDualChannel(t, { enableWeixin: true });

  // 1. Two-channel digest batch: WeCom succeeds, Weixin throws DeliveryUncertainError (unknown).
  const item1 = f.ledger.notifications.enqueue({
    dedupeKey: 'mc-uncertain-1',
    recipientKey: 'owner',
    event: { type: 'consolidation_summary' },
    payload: { project_id: f.projectId, summary: '夜间知识整理完成' },
  });
  const committed = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'mc-batch-uncertain',
    windowEndAt: clock.now(),
  });
  assert.equal(committed.status, 'committed');
  assert.equal(committed.outboxRows.length, 2);

  // Verify notify.render cleanly renders every generated outbox row without throwing!
  for (const row of committed.outboxRows) {
    const rendered = notify.render(row);
    assert.ok(rendered, `channel ${row.channel} must render cleanly`);
  }

  let wecomCalls = 0;
  let weixinCalls = 0;
  let sqliteUnlockedDuringAwait = false;
  const sender = createOutboxSender({
    outbox: f.ledger.outbox,
    channels: {
      wecom: async (row) => {
        wecomCalls += 1;
        // Prove no SQLite write lock is held while awaiting network I/O by performing an independent write.
        await sleep(10);
        f.force(`UPDATE setting SET value_json = value_json WHERE key = 'schema_version'`);
        sqliteUnlockedDuringAwait = true;
        assert.ok(row.id);
      },
      weixin: async () => {
        weixinCalls += 1;
        await sleep(10);
        throw new DeliveryUncertainError('socket closed after submit');
      },
    },
    giveUpAfterMs: () => HOUR,
    retryFirstMs: tuned('outbox.retryFirstMs'),
    retryMaxMs: tuned('outbox.retryMaxMs'),
    intervalMs: 10,
    log: () => {},
  });
  t.after(() => sender.stop());

  sender.start();
  await until(() => {
    const rows = outboxRows((r) => JSON.parse(r.payload_json).batch_key === 'mc-batch-uncertain');
    return rows.length === 2 && rows.some(r => r.state === 'sent') && f.ledger.notifications.getBatch('mc-batch-uncertain')?.status === 'indeterminate';
  }, '多渠道首轮结算');
  await sleep(40);
  await sender.stop();

  assert.equal(sqliteUnlockedDuringAwait, true, 'SQLite must not be locked during async channel send');
  assert.equal(wecomCalls, 1);
  assert.equal(weixinCalls, 1, 'uncertain delivery must NEVER be retried automatically');

  const batchRows = outboxRows((r) => JSON.parse(r.payload_json).batch_key === 'mc-batch-uncertain');
  const wecomRow = batchRows.find((r) => r.channel === 'wecom')!;
  const weixinRow = batchRows.find((r) => r.channel === 'weixin')!;
  assert.equal(wecomRow.state, 'sent');
  assert.equal(weixinRow.state, 'given_up');

  // Batch transitioned to `indeterminate`; member item stays `batched` (held, never released!).
  assert.equal(f.ledger.notifications.getBatch('mc-batch-uncertain')?.status, 'indeterminate');
  assert.equal(f.ledger.notifications.get(item1.record!.id)?.status, 'batched');

  // Trying to sweep into a NEW batch key produces empty (never creates a new key to resend!).
  const noNewKey = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'mc-batch-should-stay-empty',
    windowEndAt: clock.now() + MINUTE,
  });
  assert.equal(noNewKey.status, 'empty');
  assert.equal(noNewKey.outboxRows.length, 0);

  // Normal outbox.retry on the uncertain row is REFUSED.
  assert.throws(() => f.ledger.outbox.retry(weixinRow.id, USER), InputError);

  // Cannot reconcile as `not_delivered` while WeCom already delivered!
  assert.throws(
    () => f.ledger.notifications.reconcileBatch('mc-batch-uncertain', { outcome: 'not_delivered' }, USER),
    InputError,
  );

  // Owner explicitly confirms receipt on Weixin -> all channels now sent -> batch becomes `delivered`!
  f.ledger.outbox.confirmReceived(weixinRow.id, USER);
  assert.equal(f.ledger.notifications.getBatch('mc-batch-uncertain')?.status, 'delivered');
  assert.equal(f.ledger.notifications.get(item1.record!.id)?.status, 'delivered');
  assert.equal(wecomCalls, 1, 'confirming Weixin must never resend WeCom');
  assert.equal(weixinCalls, 1, 'confirming Weixin must never resend Weixin');
});

test('multi-channel partial failure holds items without resending delivered channel; all-channel definite failure releases items for re-batching', (t) => {
  const { f, clock } = setupDualChannel(t, { enableWeixin: true });

  // Case 1: Partial failure (wecom sent, weixin definitely failed past giveUpAfterMs).
  const pItem = f.ledger.notifications.enqueue({
    dedupeKey: 'partial-1',
    recipientKey: 'owner',
    event: { type: 'recovery_notice' },
    payload: { content: '恢复通知' },
  });
  const pBatch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-partial',
    windowEndAt: clock.now(),
  });
  const pWecom = pBatch.outboxRows.find((r) => r.channel === 'wecom')!;
  const pWeixin = pBatch.outboxRows.find((r) => r.channel === 'weixin')!;

  f.ledger.outbox.markSent(pWecom.id);
  assert.equal(f.ledger.notifications.getBatch('batch-partial')?.status, 'committed', 'still waiting on weixin');

  // Weixin fails past giveUpAfterMs (definite failure).
  f.ledger.outbox.markFailed(pWeixin.id, '微信网关 503', retryAfter(0), new Date(clock.now()));
  assert.equal(f.ledger.notifications.getBatch('batch-partial')?.status, 'indeterminate', 'partial delivery holds batch rather than releasing');
  assert.equal(f.ledger.notifications.get(pItem.record!.id)?.status, 'batched');

  // Owner retries ONLY the failed weixin row -> succeeds -> batch settles to delivered!
  f.ledger.outbox.retry(pWeixin.id, USER);
  f.ledger.outbox.markSent(pWeixin.id);
  assert.equal(f.ledger.notifications.getBatch('batch-partial')?.status, 'delivered');
  assert.equal(f.ledger.notifications.get(pItem.record!.id)?.status, 'delivered');

  // Case 2: All channels definitely fail -> batch transitions to `failed` and releases items back to `pending`!
  const fItem = f.ledger.notifications.enqueue({
    dedupeKey: 'all-fail-1',
    recipientKey: 'owner',
    event: { type: 'compute_pool_sleep_wake' },
    payload: { content: '算力池休眠' },
  });
  const fBatch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-all-fail',
    windowEndAt: clock.now(),
  });
  for (const row of fBatch.outboxRows) {
    f.ledger.outbox.markFailed(row.id, '通道离线', retryAfter(0), new Date(clock.now()));
  }
  assert.equal(f.ledger.notifications.getBatch('batch-all-fail')?.status, 'failed');
  assert.equal(f.ledger.notifications.get(fItem.record!.id)?.status, 'pending');
  assert.equal(f.ledger.notifications.get(fItem.record!.id)?.batchKey, null);

  // Obsolete failed-batch outbox row cannot be retried directly once batch released its items.
  assert.throws(() => f.ledger.outbox.retry(fBatch.outboxRows[0]!.id, USER), InputError);

  // Re-commit released item under a fresh batch key and deliver cleanly!
  const retryBatch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-all-fail-recommit',
    windowEndAt: clock.now() + MINUTE,
  });
  assert.equal(retryBatch.status, 'committed');
  assert.deepEqual(retryBatch.batch?.itemIds, [fItem.record!.id]);
  for (const row of retryBatch.outboxRows) f.ledger.outbox.markSent(row.id);
  assert.equal(f.ledger.notifications.getBatch('batch-all-fail-recommit')?.status, 'delivered');
  assert.equal(f.ledger.notifications.get(fItem.record!.id)?.status, 'delivered');
});

test('single-channel uncertain batch supports explicit not_delivered reconciliation before re-batching', (t) => {
  const { f, clock } = setupDualChannel(t, { enableWeixin: false });
  const item = f.ledger.notifications.enqueue({
    dedupeKey: 'reconcile-nd-1',
    recipientKey: 'owner',
    event: { type: 'task_completed' },
    payload: { content: '单通道未知测试' },
  });
  const batch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-nd-1',
    windowEndAt: clock.now(),
  });
  f.ledger.outbox.markUncertain(batch.outboxRows[0]!.id, 'timeout waiting for ack');
  assert.equal(f.ledger.notifications.getBatch('batch-nd-1')?.status, 'indeterminate');
  assert.equal(f.ledger.notifications.get(item.record!.id)?.status, 'batched');

  // Reconcile as not_delivered releases items -> fresh batch succeeds.
  const released = f.ledger.notifications.reconcileBatch('batch-nd-1', { outcome: 'not_delivered' }, USER);
  assert.equal(released.status, 'released');
  assert.equal(f.ledger.notifications.get(item.record!.id)?.status, 'pending');
  assert.equal(f.ledger.notifications.get(item.record!.id)?.batchKey, null);

  const next = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'batch-nd-2',
    windowEndAt: clock.now() + MINUTE,
  });
  assert.equal(next.status, 'committed');
  assert.deepEqual(next.batch?.itemIds, [item.record!.id]);
  f.ledger.outbox.markSent(next.outboxRows[0]!.id);
  assert.equal(f.ledger.notifications.getBatch('batch-nd-2')?.status, 'delivered');
});

test('outbox-sender never mis-marks non-Error or empty-message throws as sent', async (t) => {
  const { f, outboxRows } = setupDualChannel(t, { enableWeixin: false });
  const row1 = f.ledger.outbox.enqueue('wecom', 'markdown', { external_id: 'throw-str', content: 'a' });
  const row2 = f.ledger.outbox.enqueue('wecom', 'markdown', { external_id: 'throw-empty-err', content: 'b' });

  const sender = createOutboxSender({
    outbox: f.ledger.outbox,
    channels: {
      wecom: async (row) => {
        if (row.id === row1.id) throw 'raw-string-error';
        throw new Error('');
      },
    },
    giveUpAfterMs: () => HOUR,
    retryFirstMs: () => HOUR,
    retryMaxMs: () => HOUR,
    intervalMs: 10,
    log: () => {},
  });
  t.after(() => sender.stop());

  sender.start();
  await until(() => {
    const rows = outboxRows((r) => r.id === row1.id || r.id === row2.id);
    return rows.every((r) => r.tries >= 1);
  }, '异常记为失败');
  await sender.stop();

  const after1 = outboxRows((r) => r.id === row1.id)[0]!;
  const after2 = outboxRows((r) => r.id === row2.id)[0]!;
  assert.equal(after1.state, 'given_up');
  assert.match(after1.error!, /未确认/);
  assert.equal(after2.state, 'given_up');
  assert.ok(after2.error && after2.error.length > 0);
});

test('legacy v66 push rows (route_status IS NULL) and legacy outbox rows drain cleanly alongside routed notifications, reminders, daily brief, and supplementResult', (t) => {
  const clock = virtualClock(T0);
  const { f, outboxRows, notify } = setupDualChannel(t, {
    clock,
    enableWeixin: false,
    policy: { remindMs: 30 * MINUTE, remindMax: 2, resultWindowMs: 10 * MINUTE },
  });

  // Seed pre-migration legacy `push` rows (route_status IS NULL): one open wait approval and one open held result.
  const legacyTask = f.queuedTask();
  const legacyApprovalId = f.ledger.openApproval(legacyTask.id, [{ question: '旧问题？' }], USER);
  // Convert that push row back into a pre-v67 legacy shape (`route_status = NULL`, `delivery_tier = NULL`, etc.).
  f.force(
    `UPDATE push
     SET recipient_key = NULL, event_type = NULL, event_key = NULL, delivery_tier = NULL,
         route_status = NULL, payload_hash = NULL, batch_key = NULL, breaker_scope = NULL,
         breaker_epoch = NULL, first_notification_id = NULL, created_at = ?, last_at = ?
     WHERE key = ?`,
    new Date(T0).toISOString(),
    new Date(T0).toISOString(),
    `approval:${legacyApprovalId}`,
  );

  const legacyResultTask = f.newTask();
  f.force(`UPDATE task SET state = 'ready' WHERE id = ?`, legacyResultTask.id);
  f.force(
    `INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state, reminded, last_at)
     VALUES ('legacy-res-1', ?, 'work-ready:legacy-run-1', 'result', 'work_ready', ?, ?, 'open', 0, NULL)`,
    new Date(T0).toISOString(),
    f.projectId,
    JSON.stringify({ external_id: 'work-ready:legacy-run-1', task_id: legacyResultTask.id, run_id: 'legacy-run-1' }),
  );
  // Seed a pre-migration legacy outbox row.
  const legacyOutbox = f.ledger.outbox.enqueue('wecom', 'markdown', { external_id: 'legacy-outbox-1', content: '旧通知' });

  // Supplement the legacy held result before flush.
  f.ledger.supplementResult('work-ready:legacy-run-1', '旧成果补充一句话');
  assert.equal(f.ledger.resultDelivery('work-ready:legacy-run-1'), 'held');

  // Enqueue a new routed digest notification alongside the legacy rows.
  const routed = f.ledger.notifications.enqueue({
    dedupeKey: 'coexist-routed-1',
    recipientKey: 'owner',
    event: { type: 'advisory' },
    payload: { project_id: f.projectId, content: '新路由提示' },
  });
  assert.equal(routed.record?.status, 'pending');

  // Advance past remindMs & resultWindowMs and run pushTick:
  //   - legacy wait approval gets reminded;
  //   - legacy held result drains with supplemented summary;
  //   - new routed digest batches cleanly;
  //   - legacy outbox row marks sent without touching routed tables.
  clock.advance(31 * MINUTE);
  f.ledger.pushTick(clock.date());

  const reminds = outboxRows((r) => r.kind === 'remind');
  assert.equal(reminds.length, 1, 'legacy wait push still reminds');
  const legacyFlushed = outboxRows((r) => r.kind === 'work_ready' && JSON.parse(r.payload_json).external_id === 'work-ready:legacy-run-1');
  assert.equal(legacyFlushed.length, 1, 'legacy held result flushed to outbox');
  assert.match(notify.render(legacyFlushed[0]!)!.body.msgtype === 'markdown' ? (notify.render(legacyFlushed[0]!)!.body as { markdown: { content: string } }).markdown.content : '', /旧成果补充一句话/);

  const routedBatches = f.ledger.notifications.listBatches({ recipientKey: 'owner' });
  assert.equal(routedBatches.length, 1, 'new routed digest committed into notification_batch');

  // Drain legacy outbox & routed batch outbox cleanly.
  f.ledger.outbox.markSent(legacyOutbox.id);
  for (const row of f.ledger.outbox.takeDue(new Date(Math.max(Date.now(), clock.now()) + 5000))) f.ledger.outbox.markSent(row.id);
  assert.equal(f.ledger.notifications.getBatch(routedBatches[0]!.batchKey)?.status, 'delivered');
  assert.equal(f.ledger.notifications.get(routed.record!.id)?.status, 'delivered');

  // Daily brief still works as expected.
  const day0 = new Date(Date.UTC(2026, 11, 10, 1));
  const day1 = new Date(Date.UTC(2026, 11, 11, 1));
  assert.equal(f.ledger.dailyBrief(day0, day0), false);
  const held = f.queuedTask();
  f.ledger.holdTask(held.id, '人工挂起', USER);
  assert.equal(f.ledger.dailyBrief(day1, day1), true);
  assert.equal(outboxRows((r) => r.kind === 'brief').length, 1);
});

test('Db.reopen() recovery transparently rebinds notification store without holding a closed SQLite handle', (t) => {
  const clock = virtualClock(T0);
  let failOnce = true;
  const f = fixture(t, {
    clock: clock.now,
    testHooks: {
      beforeOutboxMarkSent(db) {
        if (failOnce) {
          failOnce = false;
          db.run('PRAGMA query_only = ON');
        }
      },
    },
  });

  const before = f.ledger.notifications.enqueue({
    dedupeKey: 'reopen-before-1',
    recipientKey: 'owner',
    event: { type: 'task_completed' },
    payload: { step: 1 },
  });
  const intr = f.ledger.notifications.enqueue({
    dedupeKey: 'reopen-intr-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision' },
    payload: { content: '恢复前阻塞通知' },
  });
  assert.equal(intr.outboxRows.length, 1);

  // Provoke degraded mode via real read-only SQLite write failure, then recover() which calls `db.reopen()`.
  assert.throws(() => f.ledger.outbox.markSent(intr.outboxRows[0]!.id));
  assert.equal(f.ledger.dispatchConditions().degraded, true);
  assert.equal(f.ledger.recover(), true);
  assert.equal(f.ledger.dispatchConditions().degraded, false);

  // Immediately read, enqueue, commit batch, and settle after `Db.reopen()`: must NEVER hit closed-handle errors!
  assert.equal(f.ledger.notifications.get(before.record!.id)?.status, 'pending');
  clock.advance(1000);
  const after = f.ledger.notifications.enqueue({
    dedupeKey: 'reopen-after-2',
    recipientKey: 'owner',
    event: { type: 'advisory' },
    payload: { step: 2 },
  });
  assert.equal(after.status, 'queued');

  const batch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'reopen-batch-1',
    windowEndAt: clock.now() + MINUTE,
  });
  assert.equal(batch.status, 'committed');
  assert.deepEqual(batch.batch?.itemIds, [before.record!.id, after.record!.id]);

  // Settle both the pre-reopen interrupt and post-reopen batch.
  f.ledger.outbox.markSent(intr.outboxRows[0]!.id);
  f.ledger.outbox.markSent(batch.outboxRows[0]!.id);
  assert.equal(f.ledger.notifications.get(intr.record!.id)?.status, 'delivered');
  assert.equal(f.ledger.notifications.getBatch('reopen-batch-1')?.status, 'delivered');
});

test('settings tunables control quiet hours & urgent bypass live without touching formal run report semantics', (t) => {
  // 2026-12-08T15:30:00.000Z + 480 = 23:30 local.
  const clock = virtualClock(Date.parse('2026-12-08T15:30:00.000Z'));
  const f = fixture(t, { clock: clock.now });
  tune(f.ledger, 'push.quietHoursEnabled', true);
  tune(f.ledger, 'push.quietHoursStart', '23:00');
  tune(f.ledger, 'push.quietHoursEnd', '08:00');
  tune(f.ledger, 'push.quietHoursUtcOffsetMinutes', 480);
  tune(f.ledger, 'push.quietHoursAllowUrgentBypass', false);

  // Blocking approval during configured quiet hours is downgraded to digest.
  const task = f.queuedTask();
  f.ledger.openApproval(task.id, [{ question: '夜间问题？' }], USER);
  assert.equal(f.peek("SELECT id FROM outbox WHERE kind = 'approval'").length, 0, 'quiet hours holds non-urgent approval out of outbox');

  // Enable urgent bypass via settings tunable -> urgent interrupt goes out immediately.
  tune(f.ledger, 'push.quietHoursAllowUrgentBypass', true);
  const urgent = f.ledger.notifications.enqueue({
    dedupeKey: 'settings-urgent-1',
    recipientKey: 'owner',
    event: { type: 'blocking_decision', urgent: true },
    payload: { content: '紧急放行' },
  });
  assert.equal(urgent.record?.tier, 'interrupt');
  assert.equal(urgent.outboxRows.length, 1);

  // Formal report invariant: settling a run without a finalReply report leaves `runReport` undefined
  // (never reconstructed from notification payload or diagnostic tail).
  const { run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, {
    status: 'done',
    summary: '仅摘要无正式正文',
    artifacts: [{ kind: 'report', ref: '最后一条消息' }],
  });
  assert.equal(f.ledger.runReport(run.id), undefined, 'formal report must only come from settlement finalReply, never reconstructed');
});

test('uncertain approval suppresses new remind keys and survives full close/reopen restart without resending', async (t) => {
  const clock = virtualClock(T0);
  const { f, outboxRows } = setupDualChannel(t, {
    clock,
    enableWeixin: true,
    policy: { remindMs: 10 * MINUTE, remindMax: 3 },
  });

  // 1. Approval whose initial delivery is uncertain must never generate a fresh remind key.
  const task = f.queuedTask();
  const approvalId = f.ledger.openApproval(task.id, [{ question: '要继续吗？' }], USER);
  const approvalOutbox = outboxRows((r) => r.kind === 'approval');
  assert.equal(approvalOutbox.length, 2, 'wecom + weixin');
  const apWecom = approvalOutbox.find((r) => r.channel === 'wecom')!;
  const apWeixin = approvalOutbox.find((r) => r.channel === 'weixin')!;
  f.ledger.outbox.markSent(apWecom.id);
  f.ledger.outbox.markUncertain(apWeixin.id, 'uncertain network reset');

  clock.advance(20 * MINUTE);
  f.ledger.pushTick(clock.date());
  assert.equal(outboxRows((r) => r.kind === 'remind').length, 0, 'must not mint a new remind key while initial send is uncertain');
  assert.equal(f.ledger.notifications.findByDedupeKey(`approval:${approvalId}`)?.status, 'pending');

  // 2. Digest batch with one uncertain channel survives full close + reopen on disk without re-sending.
  const item = f.ledger.notifications.enqueue({
    dedupeKey: 'restart-uncertain-1',
    recipientKey: 'owner',
    event: { type: 'node_unverified_offline', blocksActiveWork: false },
    payload: { machine_id: 'node-idle-9', content: '空闲节点失联' },
  });
  assert.equal(item.record?.tier, 'digest');
  const batch = f.ledger.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'restart-batch-1',
    windowEndAt: clock.now(),
  });
  const bWecom = batch.outboxRows.find((r) => r.channel === 'wecom')!;
  const bWeixin = batch.outboxRows.find((r) => r.channel === 'weixin')!;
  f.ledger.outbox.markSent(bWecom.id);
  f.ledger.outbox.markUncertain(bWeixin.id, 'socket EOF before response');
  assert.equal(f.ledger.notifications.getBatch('restart-batch-1')?.status, 'indeterminate');

  // Close and reopen from disk as a fresh process.
  f.ledger.close();
  const reopened = f.open({
    clock: clock.now,
    noticeTargets: () => [{ channel: 'weixin', target: { chatid: 'weixin:bot:owner', chat_type: 1 } }],
  });
  reopened.setChannels(['console', 'wecom', 'weixin']);

  assert.equal(reopened.notifications.getBatch('restart-batch-1')?.status, 'indeterminate');
  assert.equal(reopened.notifications.get(item.record!.id)?.status, 'batched');
  assert.equal(reopened.notifications.commitDigestBatch({
    recipientKey: 'owner',
    batchKey: 'restart-batch-new-key',
    windowEndAt: clock.now() + MINUTE,
  }).status, 'empty', 'restarted host must not sweep held indeterminate items under a new key');

  // Run outbox-sender after restart -> ZERO sends!
  let postRestartSends = 0;
  const sender = createOutboxSender({
    outbox: reopened.outbox,
    channels: {
      wecom: async () => { postRestartSends += 1; },
      weixin: async () => { postRestartSends += 1; },
    },
    giveUpAfterMs: () => HOUR,
    retryFirstMs: tuned('outbox.retryFirstMs'),
    retryMaxMs: tuned('outbox.retryMaxMs'),
    intervalMs: 10,
    log: () => {},
  });
  t.after(() => sender.stop());
  sender.start();
  await sleep(40);
  await sender.stop();
  assert.equal(postRestartSends, 0, 'no uncertain delivery may be auto-resent after restart');

  // Explicit owner confirmation after restart settles both the uncertain approval and the indeterminate batch!
  reopened.outbox.confirmReceived(apWeixin.id, USER);
  assert.equal(reopened.notifications.findByDedupeKey(`approval:${approvalId}`)?.status, 'delivered');
  reopened.outbox.confirmReceived(bWeixin.id, USER);
  assert.equal(reopened.notifications.getBatch('restart-batch-1')?.status, 'delivered');
  assert.equal(reopened.notifications.get(item.record!.id)?.status, 'delivered');
});

test('legacy no_machine respects blocks_active_work flag for interrupt vs digest classification', (t) => {
  const { f, outboxRows } = setupDualChannel(t, { enableWeixin: false });

  // Non-blocking offline alert -> digest (no immediate outbox row).
  f.ledger.enqueueNotification('wecom', 'no_machine', {
    external_id: 'no-machine:idle:1',
    login_id: 'login-idle',
    login_name: 'idle/claude',
    since: new Date(T0).toISOString(),
    blocks_active_work: false,
  });
  assert.equal(outboxRows((r) => r.kind === 'no_machine').length, 0);
  assert.equal(f.ledger.notifications.findByDedupeKey('no-machine:idle:1')?.tier, 'digest');

  // Blocking offline alert -> interrupt (immediate outbox row).
  f.ledger.enqueueNotification('wecom', 'no_machine', {
    external_id: 'no-machine:active:1',
    login_id: 'login-active',
    login_name: 'active/claude',
    since: new Date(T0).toISOString(),
    blocks_active_work: true,
  });
  assert.equal(outboxRows((r) => r.kind === 'no_machine').length, 1);
  assert.equal(f.ledger.notifications.findByDedupeKey('no-machine:active:1')?.tier, 'interrupt');
});

test('concurrent attempts hold digest members through recovery and reject premature reconciliation', t => {
  const { f, clock } = setupDualChannel(t);
  const item = f.ledger.notifications.enqueue({
    dedupeKey: 'interrupted', recipientKey: 'owner', event: { type: 'consolidation_summary' },
    payload: { project_id: f.projectId, summary: '汇总' },
  });
  const batchKey = 'in-flight';
  const batch = f.ledger.notifications.commitDigestBatch({ recipientKey: 'owner', batchKey, windowEndAt: clock.now() });
  const [one, two] = batch.outboxRows.map(row => f.ledger.outbox.beginAttempt(row.id)!);
  f.ledger.outbox.settleAttempt(one!, { outcome: 'sent' });
  assert.equal(f.ledger.notifications.getBatch(batchKey)?.status, 'committed');
  for (const outcome of ['delivered', 'not_delivered'] as const) {
    assert.throws(() => f.ledger.notifications.reconcileBatch(batchKey, { outcome }, USER), /正在发送/);
  }
  f.ledger.close();
  const reopened = f.open();
  const [interrupted] = reopened.outbox.unsettledAttempts();
  assert.equal(interrupted!.attemptId, two!.attemptId);
  reopened.outbox.settleAttempt(interrupted!, { outcome: 'unknown', reason: '未确认' });
  assert.equal(reopened.notifications.getBatch(batchKey)?.status, 'indeterminate');
  assert.equal(reopened.notifications.get(item.record!.id)?.status, 'batched');
  reopened.outbox.confirmReceived(two!.row.id, USER);
  assert.equal(reopened.notifications.getBatch(batchKey)?.status, 'delivered');
  assert.equal(reopened.notifications.get(item.record!.id)?.status, 'delivered');
});
