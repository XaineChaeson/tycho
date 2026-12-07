// SQLite ledger-backed EventStore, BreakerStore, and approval question projection tests (Wave 2E-2a).
//
// Failures guarded by this suite:
//   - SQLite `EventStore` diverging from `createMemoryEventStore` on `acceptEvent`, `registerQuestion`,
//     or `consumeQuestionAnswer` (deduplication, canonical payload conflicts, origin escalation
//     conflicts, causal root/taint inheritance, multiple NULL `dedup_key` rows, `(recipient_key, seq)`
//     monotonicity, or `listAccepted` ordering);
//   - lossy storage of `pause_epoch` (either integer epochs or JSON `PauseEpochToken` vectors) or
//     `constraints_json` / `message_id` metadata on `accepted_event`;
//   - `approval` + `change` question projection losing `origin_event_id` taint, clobbering
//     `task_revision`/`answers_json`/`prior_*`, violating `approval_one_open` during owner corrections,
//     allowing duplicate or stale revision consumption, or silently tolerating revision downgrades;
//   - SQLite `BreakerStore` or `createLedgerCircuitBreaker` diverging from `createMemoryBreakerStore`
//     on rate/failure windows, backoff ladder, single `half_open` probe lease, probe timeout,
//     unreadable timestamps, unknown states, or by-value isolation;
//   - file-backed ledger losing sequences, deduplication keys, question revisions/owner corrections,
//     or circuit/probe lease state across close and reopen;
//   - two independent `DatabaseSync` connections contending on the same file DB losing writes,
//     colliding on `(recipient_key, seq)`, or issuing two simultaneous `half_open` probe leases;
//   - nested transactions or failing outer transactions leaking partial mutations into
//     `accepted_event`, `approval`, `change`, or `breaker_scope`.
import './guard.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  DEFAULT_BREAKER_CONFIG,
  INITIAL_GLOBAL_PAUSE,
  NON_TECHNICAL_REASONS,
  PolicyError,
  TECHNICAL_FAILURE_REASONS,
  UNCOUNTED_EVENT_KINDS,
  authorizeAction,
  breakerScopeKey,
  createCircuitBreaker,
  createMemoryBreakerStore,
  isProbeLeaseId,
  pauseAgent,
  pauseEpochToken,
  verifyPauseEpoch,
  type ActionKind,
  type AgentHierarchy,
  type BreakerConfig,
  type BreakerScope,
  type BreakerScopeRecord,
  type BreakerStore,
  type CircuitBreaker,
  type EventOrigin,
  type PauseEpochToken,
  type PolicyErrorCode,
  type TechnicalFailureReason,
} from '../service/execution-policy.ts';
import {
  acceptEvent,
  consumeQuestionAnswer,
  createMemoryEventStore,
  externalAcceptanceKey,
  payloadHashOf,
  registerQuestion,
  type EventStore,
} from '../service/agent-events.ts';
import {
  createLedgerBreakerStore,
  createLedgerCircuitBreaker,
  createLedgerEventStore,
  withWriteTransaction,
} from '../service/ledger-policy-store.ts';
import { createV67StoreFixture } from './v67-store-fixture.ts';

const T0 = Date.parse('2026-12-07T00:00:00.000Z');
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

function virtualClock(startMs = T0) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function refuses(code: PolicyErrorCode, check?: (error: PolicyError) => void) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof PolicyError, `expected PolicyError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    check?.(error);
    return true;
  };
}

const HIERARCHY: AgentHierarchy = {
  root: { parentAgentId: null, pausedAt: null, pauseEpoch: 1, grants: ['read_query', 'cross_agent_read', 'wiki_write', 'merge'] },
  'project:p1': { parentAgentId: 'root', pausedAt: null, pauseEpoch: 2, grants: ['read_query', 'cross_agent_read', 'wiki_write'] },
};

const EPOCH_TOKEN: PauseEpochToken = pauseEpochToken('project:p1', HIERARCHY, INITIAL_GLOBAL_PAUSE);
const SCOPE: BreakerScope = { agentId: 'project:p1', origin: 'owner', budgetKey: 'default' };

function assertIntegrity(db: DatabaseSync): void {
  const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  assert.deepEqual(integrity.map((row) => row.integrity_check), ['ok']);
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fk, []);
}

function runWorkerScript<T>(code: string, workerData: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData });
    let settled = false;
    worker.once('message', (msg: T) => {
      settled = true;
      resolve(msg);
    });
    worker.once('error', (err) => {
      settled = true;
      reject(err);
    });
    worker.once('exit', (exitCode) => {
      if (!settled) {
        reject(new Error(`worker exited unexpectedly with code ${exitCode}`));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Parity with createMemoryEventStore and createMemoryBreakerStore
// ---------------------------------------------------------------------------

for (const mode of ['memory', 'file'] as const) {
  test(`SQLite EventStore matches createMemoryEventStore on acceptEvent, dedup, causality, and ordering (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode, now: iso(T0) });
    const memClock = virtualClock();
    const sqlClock = virtualClock();
    const mem: EventStore = createMemoryEventStore();
    const sql = createLedgerEventStore(fixture.db, { clock: sqlClock.now });

    const runBoth = <T>(fn: (store: EventStore, now: () => number) => T): { mem: T; sql: T } => {
      const m = fn(mem, memClock.now);
      const s = fn(sql, sqlClock.now);
      assert.deepEqual(s, m);
      return { mem: m, sql: s };
    };

    // First external acceptance on recipient a.
    const root = runBoth((store, now) =>
      acceptEvent(store, {
        eventId: 'ev-1',
        recipientAgentId: 'project:p1',
        threadId: 'thread:1',
        kind: 'inbound',
        origin: 'external',
        sourceBinding: 'webhook:1',
        externalId: 'ext-1',
        payload: { b: 2, a: 1 },
        pauseEpochSnapshot: EPOCH_TOKEN,
      }, now),
    );
    assert.equal(root.sql.status, 'accepted');
    assert.equal(root.sql.event.acceptedSeq, 1);

    // Idempotent duplicate with different key order returns duplicate without moving seq.
    const dup = runBoth((store, now) =>
      acceptEvent(store, {
        eventId: 'ev-1-replay',
        recipientAgentId: 'project:p1',
        threadId: 'thread:1',
        kind: 'inbound',
        origin: 'internal',
        sourceBinding: 'webhook:1',
        externalId: 'ext-1',
        payload: { a: 1, b: 2 },
        pauseEpochSnapshot: EPOCH_TOKEN,
      }, now),
    );
    assert.equal(dup.sql.status, 'duplicate');
    assert.equal(dup.sql.event.eventId, 'ev-1');
    assert.equal(dup.sql.event.origin, 'external');

    // Payload conflict on same externalId is refused identically.
    for (const [store, now] of [[mem, memClock.now], [sql, sqlClock.now]] as const) {
      assert.throws(
        () => acceptEvent(store, {
          eventId: 'ev-conflict',
          recipientAgentId: 'project:p1',
          threadId: 'thread:1',
          kind: 'inbound',
          origin: 'external',
          sourceBinding: 'webhook:1',
          externalId: 'ext-1',
          payload: { a: 999 },
          pauseEpochSnapshot: EPOCH_TOKEN,
        }, now),
        refuses('EVENT_ID_CONFLICT', (err) => assert.equal(err.detail.reason, 'payload_conflict')),
      );
    }

    // Causal derivation inherits rootEventId and external taint.
    memClock.advance(1000);
    sqlClock.advance(1000);
    const child = runBoth((store, now) =>
      acceptEvent(store, {
        eventId: 'ev-2',
        recipientAgentId: 'project:p1',
        threadId: 'thread:1',
        kind: 'cross_agent_message',
        origin: 'owner',
        sourceBinding: 'agent:router',
        causationId: 'ev-1',
        externalId: null,
        payload: { note: 'handoff' },
        pauseEpochSnapshot: EPOCH_TOKEN,
      }, now),
    );
    assert.equal(child.sql.event.acceptedSeq, 2);
    assert.equal(child.sql.event.origin, 'external');
    assert.equal(child.sql.event.rootEventId, 'ev-1');

    // Multiple NULL dedup_key events coexist on the same recipient.
    const anon = runBoth((store, now) =>
      acceptEvent(store, {
        eventId: 'ev-3',
        recipientAgentId: 'project:p1',
        threadId: 'thread:1',
        kind: 'timer',
        origin: 'internal',
        sourceBinding: 'timer:daily',
        externalId: '   ',
        payload: { tick: 1 },
        pauseEpochSnapshot: EPOCH_TOKEN,
      }, now),
    );
    assert.equal(anon.sql.event.acceptedSeq, 3);
    assert.equal(anon.sql.event.externalId, null);

    // Origin escalation conflict under same externalId.
    runBoth((store, now) =>
      acceptEvent(store, {
        eventId: 'ev-4',
        recipientAgentId: 'project:p2',
        threadId: 'thread:2',
        kind: 'internal_event',
        origin: 'internal',
        sourceBinding: 'cron:1',
        externalId: 'ext-internal',
        payload: { job: 'sync' },
        pauseEpochSnapshot: EPOCH_TOKEN,
      }, now),
    );
    for (const [store, now] of [[mem, memClock.now], [sql, sqlClock.now]] as const) {
      assert.throws(
        () => acceptEvent(store, {
          eventId: 'ev-4-escalated',
          recipientAgentId: 'project:p2',
          threadId: 'thread:2',
          kind: 'inbound',
          origin: 'external',
          sourceBinding: 'cron:1',
          externalId: 'ext-internal',
          payload: { job: 'sync' },
          pauseEpochSnapshot: EPOCH_TOKEN,
        }, now),
        refuses('EVENT_ID_CONFLICT', (err) => assert.equal(err.detail.reason, 'origin_conflict')),
      );
      assert.throws(
        () => acceptEvent(store, {
          eventId: 'ev-4',
          recipientAgentId: 'project:p2',
          threadId: 'thread:2',
          kind: 'internal_event',
          origin: 'internal',
          sourceBinding: 'cron:1',
          externalId: 'ext-other',
          payload: { job: 'sync' },
          pauseEpochSnapshot: EPOCH_TOKEN,
        }, now),
        refuses('INVALID_INPUT', (err) => assert.equal(err.detail.reason, 'event_id_reused')),
      );
      assert.throws(
        () => acceptEvent(store, {
          eventId: 'ev-missing-cause',
          recipientAgentId: 'project:p2',
          threadId: 'thread:2',
          kind: 'reply',
          origin: 'owner',
          sourceBinding: 'console',
          causationId: 'does-not-exist',
          pauseEpochSnapshot: EPOCH_TOKEN,
        }, now),
        refuses('NOT_FOUND'),
      );
    }

    // Exact read and list parity, including multi-recipient sort order.
    assert.deepEqual(sql.listAccepted(), mem.listAccepted());
    assert.deepEqual(sql.listAccepted('project:p1'), mem.listAccepted('project:p1'));
    assert.deepEqual(sql.listAccepted('project:p2'), mem.listAccepted('project:p2'));
    assert.deepEqual(sql.readAcceptedEvent('ev-1'), mem.readAcceptedEvent('ev-1'));
    assert.equal(sql.readAcceptedEvent('unknown'), null);
    assert.deepEqual(
      sql.readAcceptedByExternalKey(externalAcceptanceKey('project:p1', 'webhook:1', 'ext-1')),
      mem.readAcceptedByExternalKey(externalAcceptanceKey('project:p1', 'webhook:1', 'ext-1')),
    );

    // Values cross the store by value: mutating a returned event never mutates SQLite.
    const returned = sql.readAcceptedEvent('ev-1')!;
    (returned as { origin: string }).origin = 'internal';
    assert.equal(sql.readAcceptedEvent('ev-1')!.origin, 'external');

    assertIntegrity(fixture.db);
  });

  test(`SQLite EventStore lossless round-trip for pause_epoch (int & JSON token), constraints_json, and message_id (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode, now: iso(T0) });
    const clock = virtualClock();
    const store = createLedgerEventStore(fixture.db, { clock: clock.now });

    // JSON PauseEpochToken + constraints + messageId.
    const constraints: readonly ActionKind[] = ['read_query', 'wiki_write'];
    const tokenRes = store.acceptEvent(
      {
        eventId: 'ev-token',
        recipientAgentId: 'project:p1',
        threadId: 'thread:p1',
        kind: 'internal_event',
        origin: 'internal',
        sourceBinding: 'trigger:nightly',
        externalId: 'run-1',
        payload: { step: 1 },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      clock.now,
      { constraints, messageId: 'msg-100' },
    );
    assert.equal(tokenRes.status, 'accepted');
    assert.equal(tokenRes.event.pauseEpochSnapshot, EPOCH_TOKEN);
    assert.doesNotThrow(() => verifyPauseEpoch(tokenRes.event.pauseEpochSnapshot, EPOCH_TOKEN));

    const tokenRec = store.readAcceptedRecord('ev-token')!;
    assert.equal(tokenRec.event.pauseEpochSnapshot, EPOCH_TOKEN);
    assert.equal(tokenRec.pauseEpoch, EPOCH_TOKEN);
    assert.deepEqual(tokenRec.constraints, constraints);
    assert.equal(tokenRec.messageId, 'msg-100');
    assert.equal(tokenRec.dedupKey, externalAcceptanceKey('project:p1', 'trigger:nightly', 'run-1'));

    // Frozen constraints drive real authorizeAction accurately.
    const allowed = authorizeAction({
      agentId: 'project:p1',
      origin: 'internal',
      action: 'wiki_write',
      hierarchy: HIERARCHY,
      globalPause: INITIAL_GLOBAL_PAUSE,
      grants: ['read_query', 'wiki_write'],
      eventConstraints: tokenRec.constraints,
    });
    assert.equal(allowed.allowed, true);
    const refused = authorizeAction({
      agentId: 'project:p1',
      origin: 'internal',
      action: 'merge',
      hierarchy: HIERARCHY,
      globalPause: INITIAL_GLOBAL_PAUSE,
      grants: ['read_query', 'wiki_write', 'merge'],
      eventConstraints: tokenRec.constraints,
    });
    assert.equal(refused.allowed, false);
    assert.equal(refused.code, 'GRANT_MISSING');

    // Integer pause_epoch (both via string integer token and direct SQL integer column).
    const intRes = store.acceptEvent(
      {
        eventId: 'ev-int-str',
        recipientAgentId: 'project:p1',
        threadId: 'thread:p1',
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console',
        externalId: null,
        payload: { text: 'go' },
        pauseEpochSnapshot: '42',
      },
      clock.now,
      { messageId: 'msg-100' },
    );
    assert.equal(intRes.status, 'accepted');
    const intRawType = fixture.db
      .prepare('SELECT typeof(pause_epoch) AS ty, pause_epoch FROM accepted_event WHERE id = ?')
      .get('ev-int-str') as { ty: string; pause_epoch: number };
    assert.equal(intRawType.ty, 'integer');
    assert.equal(intRawType.pause_epoch, 42);

    const intRec = store.readAcceptedRecord('ev-int-str')!;
    assert.equal(intRec.pauseEpoch, 42);
    assert.equal(intRec.event.pauseEpochSnapshot, '42');
    assert.doesNotThrow(() => verifyPauseEpoch(intRec.event.pauseEpochSnapshot, '42'));
    assert.deepEqual(intRec.constraints, []);

    // Direct SQL integer pause_epoch = 0 also reads back cleanly.
    fixture.db.prepare(
      `INSERT INTO accepted_event (
         id, recipient_key, seq, thread_key, kind, origin, root_id, cause_id,
         source_binding, external_id, dedup_key, payload_hash, pause_epoch,
         constraints_json, message_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ev-sql-int', 'project:p1', 99, 'thread:p1', 'timer', 'internal', 'ev-token', 'ev-token',
      'sql:seed', null, null, payloadHashOf({ seeded: true }), 0, '["read_query"]', 'msg-100', iso(T0),
    );
    const seededRec = store.readAcceptedRecord('ev-sql-int')!;
    assert.equal(seededRec.pauseEpoch, 0);
    assert.equal(seededRec.event.pauseEpochSnapshot, '0');
    assert.deepEqual(seededRec.constraints, ['read_query']);

    // Indexed queries by message_id and root_id.
    const byMsg = store.listAcceptedByMessageId('msg-100');
    assert.deepEqual(byMsg.map((r) => r.event.eventId), ['ev-token', 'ev-int-str', 'ev-sql-int']);
    const byRoot = store.listAcceptedByRoot('ev-token');
    assert.deepEqual(byRoot.map((r) => r.event.eventId), ['ev-token', 'ev-sql-int']);

    // Mutating returned constraints array does not affect stored row.
    (seededRec.constraints as ActionKind[]).push('merge');
    assert.deepEqual(store.readAcceptedRecord('ev-sql-int')!.constraints, ['read_query']);

    // Invalid constraints are rejected before writing.
    assert.throws(
      () => store.acceptEvent(
        {
          eventId: 'ev-bad-constraint',
          recipientAgentId: 'project:p1',
          threadId: 'thread:p1',
          kind: 'internal_event',
          origin: 'internal',
          sourceBinding: 'trigger:1',
          pauseEpochSnapshot: EPOCH_TOKEN,
        },
        clock.now,
        { constraints: ['not_an_action' as ActionKind] },
      ),
      refuses('INVALID_INPUT'),
    );
    assert.equal(store.readAcceptedEvent('ev-bad-constraint'), null);

    // Pause epoch changed after acceptance is detected by verifyPauseEpoch.
    const movedToken = pauseEpochToken('project:p1', pauseAgent(HIERARCHY, 'root', iso(T0)), INITIAL_GLOBAL_PAUSE);
    assert.throws(() => verifyPauseEpoch(tokenRec.event.pauseEpochSnapshot, movedToken), refuses('STALE_PAUSE_EPOCH'));

    assertIntegrity(fixture.db);
  });

  test(`SQLite EventStore matches createMemoryEventStore on registerQuestion / consumeQuestionAnswer and projects approval + change (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode, now: iso(T0) });
    const memClock = virtualClock();
    const sqlClock = virtualClock();
    const mem = createMemoryEventStore();
    const sql = createLedgerEventStore(fixture.db, { clock: sqlClock.now });

    // Exact parity on standalone question registration, consumption, duplicate/stale refusal, and revision advance.
    assert.deepEqual(
      registerQuestion(sql, { questionId: 'q-1', revision: 3, threadOrigin: 'external' }),
      registerQuestion(mem, { questionId: 'q-1', revision: 3, threadOrigin: 'external' }),
    );
    assert.deepEqual(sql.readQuestion('q-1'), mem.readQuestion('q-1'));

    assert.deepEqual(
      consumeQuestionAnswer(sql, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, sqlClock.now),
      consumeQuestionAnswer(mem, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, memClock.now),
    );
    assert.deepEqual(sql.readQuestion('q-1'), mem.readQuestion('q-1'));

    for (const [store, now] of [[mem, memClock.now], [sql, sqlClock.now]] as const) {
      assert.throws(
        () => consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, now),
        refuses('ANSWER_ALREADY_CONSUMED'),
      );
      assert.throws(
        () => consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 2, answerOrigin: 'owner' }, now),
        refuses('INVALID_INPUT'),
      );
      assert.throws(
        () => consumeQuestionAnswer(store, { questionId: 'ghost', expectedRevision: 1, answerOrigin: 'owner' }, now),
        refuses('NOT_FOUND'),
      );
      assert.throws(
        () => registerQuestion(store, { questionId: 'q-1', revision: 2, threadOrigin: 'external' }),
        refuses('INVALID_INPUT', (err) => assert.equal(err.detail.reason, 'revision_not_ahead')),
      );
      // Same-revision re-registration keeps consumed state.
      assert.deepEqual(
        registerQuestion(store, { questionId: 'q-1', revision: 3, threadOrigin: 'external' }).consumedRevisions,
        [3],
      );
      assert.throws(
        () => consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, now),
        refuses('ANSWER_ALREADY_CONSUMED'),
      );
    }

    // Re-asked at revision 4 opens a fresh unconsumed instance; origin mismatch still refused.
    assert.deepEqual(
      registerQuestion(sql, { questionId: 'q-1', revision: 4, threadOrigin: 'external' }),
      registerQuestion(mem, { questionId: 'q-1', revision: 4, threadOrigin: 'external' }),
    );
    assert.deepEqual(sql.readQuestion('q-1'), mem.readQuestion('q-1'));
    assert.deepEqual(
      consumeQuestionAnswer(sql, { questionId: 'q-1', expectedRevision: 4, answerOrigin: 'internal' }, sqlClock.now),
      consumeQuestionAnswer(mem, { questionId: 'q-1', expectedRevision: 4, answerOrigin: 'internal' }, memClock.now),
    );
    assert.throws(
      () => registerQuestion(sql, { questionId: 'q-1', revision: 4, threadOrigin: 'owner' }),
      refuses('INVALID_INPUT'),
    );

    // Revision 0 edge case works cleanly without colliding with DEFAULT 0.
    assert.deepEqual(
      registerQuestion(sql, { questionId: 'q-zero', revision: 0, threadOrigin: 'internal' }),
      registerQuestion(mem, { questionId: 'q-zero', revision: 0, threadOrigin: 'internal' }),
    );
    assert.deepEqual(
      consumeQuestionAnswer(sql, { questionId: 'q-zero', expectedRevision: 0, answerOrigin: 'owner' }, sqlClock.now),
      consumeQuestionAnswer(mem, { questionId: 'q-zero', expectedRevision: 0, answerOrigin: 'owner' }, memClock.now),
    );
    assert.throws(
      () => consumeQuestionAnswer(sql, { questionId: 'q-zero', expectedRevision: 0, answerOrigin: 'owner' }, sqlClock.now),
      refuses('ANSWER_ALREADY_CONSUMED'),
    );
    assert.deepEqual(
      registerQuestion(sql, { questionId: 'q-zero', revision: 1, threadOrigin: 'internal' }),
      registerQuestion(mem, { questionId: 'q-zero', revision: 1, threadOrigin: 'internal' }),
    );
    assert.equal(
      consumeQuestionAnswer(sql, { questionId: 'q-zero', expectedRevision: 1, answerOrigin: 'owner' }, sqlClock.now).origin,
      'owner',
    );

    // Real approval table + origin_event_id + task_revision + owner correction preserving prior_* & approval_one_open.
    fixture.db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p1', iso(T0), 'Proj 1');
    fixture.db.prepare(
      'INSERT INTO task (id, created_at, project_id, title, goal, revision, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('t1', iso(T0), 'p1', 'Task 1', 'Ship', 2, 'waiting_person', 'owner');

    sql.acceptEvent(
      {
        eventId: 'ev-origin',
        recipientAgentId: 'project:p1',
        threadId: 'task:t1',
        kind: 'inbound',
        origin: 'external',
        sourceBinding: 'wecom:bot',
        externalId: 'msg-ext-1',
        payload: { ask: true },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      sqlClock.now,
    );

    // Seed an open task approval bound to ev-origin at task_revision = 2, answer_revision = 0.
    fixture.db.prepare(
      `INSERT INTO approval (
         id, created_at, task_id, project_id, task_revision, questions_json, state, mode, origin_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ap-task', iso(T0), 't1', 'p1', 2, '[{"question":"Choice?"}]', 'open', 'blocking', 'ev-origin');

    // Projection derives threadOrigin from accepted_event and revision from task_revision = 2.
    assert.deepEqual(sql.readQuestion('ap-task'), {
      questionId: 'ap-task',
      revision: 2,
      threadOrigin: 'external',
      consumedRevisions: [],
    });

    // Initial consumption records answer on approval and preserves external taint.
    const firstAns = sql.consumeQuestionAnswer(
      { questionId: 'ap-task', expectedRevision: 2, answerOrigin: 'owner' },
      sqlClock.now,
      { answers: ['方案 A'], answeredBy: 'router', answeredVia: 'router' },
    );
    assert.equal(firstAns.origin, 'external');
    assert.equal(firstAns.revision, 2);

    // A second open approval can now exist on the same task (approval_one_open index is active).
    fixture.db.prepare(
      `INSERT INTO approval (
         id, created_at, task_id, project_id, task_revision, questions_json, state, mode, origin_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ap-task-next', iso(T0), 't1', 'p1', 2, '[{"question":"Next?"}]', 'open', 'blocking', 'ev-origin');

    // Owner corrects ap-task at revision 3: must NOT reopen ap-task (would violate approval_one_open!)
    // and must preserve prior_* alongside the corrected answers.
    sqlClock.advance(5000);
    sql.registerQuestion({ questionId: 'ap-task', revision: 3, threadOrigin: 'external' }, { originEventId: 'ev-origin' });
    const corrected = sql.consumeQuestionAnswer(
      { questionId: 'ap-task', expectedRevision: 3, answerOrigin: 'owner' },
      sqlClock.now,
      { answers: ['方案 B'], answeredBy: 'owner', answeredVia: 'console' },
    );
    assert.equal(corrected.origin, 'external');
    assert.equal(corrected.revision, 3);

    const proj = sql.readQuestionProjection('ap-task')!;
    assert.deepEqual(proj.record, {
      questionId: 'ap-task',
      revision: 3,
      threadOrigin: 'external',
      consumedRevisions: [3],
    });
    assert.equal(proj.originEventId, 'ev-origin');
    assert.equal(proj.taskId, 't1');
    assert.equal(proj.taskRevision, 2);
    assert.equal(proj.answerRevision, 3);
    assert.equal(proj.state, 'answered');
    assert.deepEqual(JSON.parse(proj.answersJson!), ['方案 B']);
    assert.equal(proj.answeredBy, 'owner');
    assert.equal(proj.answeredVia, 'console');
    assert.deepEqual(JSON.parse(proj.priorAnswersJson!), ['方案 A']);
    assert.equal(proj.priorAnsweredBy, 'router');
    assert.equal(proj.priorAnsweredVia, 'router');

    // Stale rev 2 and duplicate rev 3 are both blocked.
    assert.throws(
      () => sql.consumeQuestionAnswer({ questionId: 'ap-task', expectedRevision: 2, answerOrigin: 'owner' }, sqlClock.now),
      refuses('INVALID_INPUT'),
    );
    assert.throws(
      () => sql.consumeQuestionAnswer({ questionId: 'ap-task', expectedRevision: 3, answerOrigin: 'owner' }, sqlClock.now),
      refuses('ANSWER_ALREADY_CONSUMED'),
    );

    // External override bumping answer_revision = 4 directly on approval is projected as unconsumed rev 4.
    fixture.db.prepare(
      `UPDATE approval SET answer_revision = 4, answers_json = '["方案 C"]' WHERE id = ?`,
    ).run('ap-task');
    assert.deepEqual(sql.readQuestion('ap-task'), {
      questionId: 'ap-task',
      revision: 4,
      threadOrigin: 'external',
      consumedRevisions: [],
    });
    assert.equal(
      sql.consumeQuestionAnswer({ questionId: 'ap-task', expectedRevision: 4, answerOrigin: 'owner' }, sqlClock.now).revision,
      4,
    );
    assert.throws(
      () => sql.consumeQuestionAnswer({ questionId: 'ap-task', expectedRevision: 4, answerOrigin: 'owner' }, sqlClock.now),
      refuses('ANSWER_ALREADY_CONSUMED'),
    );

    // Closed approval cannot be consumed or re-registered.
    fixture.db.prepare(
      `INSERT INTO approval (
         id, created_at, task_id, project_id, task_revision, questions_json, state, mode, origin_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ap-closed', iso(T0), null, 'p1', 1, '[]', 'closed', 'blocking', 'ev-origin');
    assert.throws(
      () => sql.consumeQuestionAnswer({ questionId: 'ap-closed', expectedRevision: 1, answerOrigin: 'owner' }, sqlClock.now),
      refuses('ANSWER_ALREADY_CONSUMED'),
    );
    assert.throws(
      () => sql.registerQuestion({ questionId: 'ap-closed', revision: 2, threadOrigin: 'external' }),
      refuses('INVALID_INPUT'),
    );

    // Pre-answered approval bound via origin_event_id blocks duplicate rev 1 and allows owner correction at rev 2.
    fixture.db.prepare(
      `INSERT INTO approval (
         id, created_at, task_id, project_id, task_revision, questions_json, state, mode,
         answers_json, answered_by, answered_via, decided_at, origin_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ap-pre-answered', iso(T0), null, 'p1', 1, '[{"question":"Ship?"}]', 'answered', 'advisory', '["先发版"]', 'router', 'advisory', iso(T0), 'ev-origin');
    assert.throws(
      () => sql.consumeQuestionAnswer({ questionId: 'ap-pre-answered', expectedRevision: 1, answerOrigin: 'owner' }, sqlClock.now),
      refuses('ANSWER_ALREADY_CONSUMED'),
    );
    sql.registerQuestion({ questionId: 'ap-pre-answered', revision: 2, threadOrigin: 'external' });
    const preCorrected = sql.consumeQuestionAnswer(
      { questionId: 'ap-pre-answered', expectedRevision: 2, answerOrigin: 'owner' },
      sqlClock.now,
      { answers: ['暂缓发版'], answeredBy: 'owner', answeredVia: 'console' },
    );
    assert.equal(preCorrected.origin, 'external');
    assert.deepEqual(JSON.parse(sql.readQuestionProjection('ap-pre-answered')!.priorAnswersJson!), ['先发版']);
    assert.deepEqual(JSON.parse(sql.readQuestionProjection('ap-pre-answered')!.answersJson!), ['暂缓发版']);

    // Unregistered legacy approval (origin_event_id = NULL, no policy change) reads as null and can be adopted in-place.
    fixture.db.prepare(
      `INSERT INTO approval (
         id, created_at, task_id, project_id, task_revision, questions_json, state, mode
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ap-legacy', iso(T0), null, 'p1', 2, '[{"question":"Legacy?"}]', 'open', 'blocking');
    assert.equal(sql.readQuestion('ap-legacy'), null);
    assert.throws(
      () => sql.registerQuestion({ questionId: 'ap-legacy', revision: 2, threadOrigin: 'external' }, { originEventId: 'ev-missing' }),
      refuses('NOT_FOUND'),
    );
    assert.throws(
      () => sql.registerQuestion({ questionId: 'ap-legacy', revision: 2, threadOrigin: 'owner' }, { originEventId: 'ev-origin' }),
      refuses('INVALID_INPUT'),
    );
    sql.registerQuestion({ questionId: 'ap-legacy', revision: 2, threadOrigin: 'external' }, { originEventId: 'ev-origin' });
    const adopted = sql.readQuestionProjection('ap-legacy')!;
    assert.equal(adopted.originEventId, 'ev-origin');
    assert.equal(adopted.taskRevision, 2);
    assert.equal(adopted.answerRevision, 2);
    assert.deepEqual(adopted.record, { questionId: 'ap-legacy', revision: 2, threadOrigin: 'external', consumedRevisions: [] });

    // Direct appendAccepted enforces UNIQUE(id), UNIQUE(recipient_key, seq), and UNIQUE(dedup_key).
    const baseAccepted = sql.readAcceptedEvent('ev-origin')!;
    assert.throws(() => sql.appendAccepted(baseAccepted, null), /UNIQUE constraint failed/);
    assert.throws(
      () => sql.appendAccepted({ ...baseAccepted, eventId: 'ev-dup-seq' }, null),
      /UNIQUE constraint failed/,
    );
    assert.throws(
      () => sql.appendAccepted(
        { ...baseAccepted, eventId: 'ev-dup-dedup', acceptedSeq: 99 },
        externalAcceptanceKey('project:p1', 'wecom:bot', 'msg-ext-1'),
      ),
      /UNIQUE constraint failed/,
    );

    // Corrupt backward answer_revision downgrade fails loudly instead of reopening consumption.
    fixture.db.prepare('UPDATE approval SET answer_revision = 1 WHERE id = ?').run('ap-task');
    assert.throws(() => sql.readQuestion('ap-task'), refuses('INVALID_INPUT'));

    // Restore valid answer_revision before integrity check.
    fixture.db.prepare('UPDATE approval SET answer_revision = 4 WHERE id = ?').run('ap-task');

    // Audit trail in `change` recorded question register and answer consume actions.
    const changeActions = (fixture.db.prepare(
      `SELECT action FROM change WHERE json_valid(detail_json) AND json_extract(detail_json, '$.approval_id') = ? ORDER BY seq`,
    ).all('ap-task') as { action: string }[]).map((r) => r.action);
    assert.deepEqual(changeActions, [
      'approval.answer_consume',
      'approval.question_register',
      'approval.answer_consume',
      'approval.answer_consume',
    ]);

    assertIntegrity(fixture.db);
  });

  test(`SQLite BreakerStore matches createMemoryBreakerStore across rate, failure, backoff, probe timeout, and edge records (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode, now: iso(T0) });
    const memClock = virtualClock();
    const sqlClock = virtualClock();
    const memStore: BreakerStore = createMemoryBreakerStore();
    const sqlStore = createLedgerBreakerStore(fixture.db);
    const memBreaker: CircuitBreaker = createCircuitBreaker(memStore, {}, memClock.now);
    const sqlBreaker: CircuitBreaker = createCircuitBreaker(sqlStore, {}, sqlClock.now);

    // 1) Root chain rate limit (29 ok + uncounted kinds ok + 30th trips).
    for (let n = 1; n <= 29; n += 1) {
      assert.deepEqual(
        sqlBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'root-1' }),
        memBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'root-1' }),
      );
    }
    for (const kind of UNCOUNTED_EVENT_KINDS) {
      assert.deepEqual(
        sqlBreaker.beginEffect({ ...SCOPE, kind, rootEventId: null }),
        memBreaker.beginEffect({ ...SCOPE, kind, rootEventId: null }),
      );
    }
    const trippedSql = sqlBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'root-1' });
    const trippedMem = memBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'root-1' });
    assert.deepEqual(trippedSql, trippedMem);
    assert.equal(trippedSql.code, 'BREAKER_OPEN');
    assert.equal(trippedSql.emitInterrupt, true);

    // Repeat while open emits no second interrupt.
    assert.deepEqual(
      sqlBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'root-1' }),
      memBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'root-1' }),
    );
    assert.deepEqual(sqlBreaker.stateOf(SCOPE), memBreaker.stateOf(SCOPE));

    // Clear resets scope.
    sqlBreaker.clear(SCOPE);
    memBreaker.clear(SCOPE);
    assert.equal(sqlBreaker.stateOf(SCOPE), null);
    assert.equal(memBreaker.stateOf(SCOPE), null);

    // 2) Non-technical ends never accumulate failures; duplicate runId counts once; 5 failures open & walk ladder.
    for (const reason of NON_TECHNICAL_REASONS) {
      assert.deepEqual(
        sqlBreaker.settleEffect({ ...SCOPE, runId: `nt-${reason}`, end: { kind: 'non_technical_end', reason } }),
        memBreaker.settleEffect({ ...SCOPE, runId: `nt-${reason}`, end: { kind: 'non_technical_end', reason } }),
      );
    }
    for (let n = 0; n < 3; n += 1) {
      assert.deepEqual(
        sqlBreaker.settleEffect({ ...SCOPE, runId: 'run-dup', end: { kind: 'technical_failure', reason: 'transport_error' } }),
        memBreaker.settleEffect({ ...SCOPE, runId: 'run-dup', end: { kind: 'technical_failure', reason: 'transport_error' } }),
      );
    }
    for (let n = 1; n < 5; n += 1) {
      const reason: TechnicalFailureReason = TECHNICAL_FAILURE_REASONS[n % TECHNICAL_FAILURE_REASONS.length]!;
      assert.deepEqual(
        sqlBreaker.settleEffect({ ...SCOPE, runId: `run-${n}`, end: { kind: 'technical_failure', reason } }),
        memBreaker.settleEffect({ ...SCOPE, runId: `run-${n}`, end: { kind: 'technical_failure', reason } }),
      );
    }
    assert.deepEqual(sqlBreaker.stateOf(SCOPE), memBreaker.stateOf(SCOPE));
    assert.equal(sqlBreaker.stateOf(SCOPE)!.state, 'open');

    // Backoff expires -> half_open -> probe handed out -> probe timeout climbs ladder -> healthy probe closes.
    memClock.advance(5 * MINUTE);
    sqlClock.advance(5 * MINUTE);
    const probeSql = sqlBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-1' });
    const probeMem = memBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-1' });
    assert.deepEqual(probeSql, probeMem);
    assert.ok(isProbeLeaseId(probeSql.probeLeaseId));

    // Concurrent second request while probe is out gets BREAKER_HALF_OPEN_BUSY.
    assert.deepEqual(
      sqlBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-2' }),
      memBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-2' }),
    );

    // Probe timeout re-opens at step 1 (10 min).
    memClock.advance(DEFAULT_BREAKER_CONFIG.probeTimeoutMs);
    sqlClock.advance(DEFAULT_BREAKER_CONFIG.probeTimeoutMs);
    assert.deepEqual(sqlBreaker.stateOf(SCOPE), memBreaker.stateOf(SCOPE));
    assert.equal(sqlBreaker.stateOf(SCOPE)!.openReason, 'probe_timeout');
    assert.equal(sqlBreaker.stateOf(SCOPE)!.openStep, 1);

    // After 10 min backoff, take probe and settle reliable_success -> closed.
    memClock.advance(10 * MINUTE);
    sqlClock.advance(10 * MINUTE);
    const probe2Sql = sqlBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-3' });
    const probe2Mem = memBreaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-3' });
    assert.deepEqual(probe2Sql, probe2Mem);
    assert.deepEqual(
      sqlBreaker.settleEffect({ ...SCOPE, runId: 'probe-ok', probeLeaseId: probe2Sql.probeLeaseId!, end: { kind: 'reliable_success' } }),
      memBreaker.settleEffect({ ...SCOPE, runId: 'probe-ok', probeLeaseId: probe2Mem.probeLeaseId!, end: { kind: 'reliable_success' } }),
    );
    assert.deepEqual(sqlBreaker.stateOf(SCOPE), memBreaker.stateOf(SCOPE));
    assert.equal(sqlBreaker.stateOf(SCOPE)!.state, 'closed');

    // By-value isolation: mutating a read record cannot alter stored row.
    const key = breakerScopeKey(SCOPE);
    const readRec = sqlStore.read(key)!;
    (readRec as { state: string }).state = 'open';
    assert.equal(sqlStore.read(key)!.state, 'closed');

    // Unreadable openUntilAt & unknown state behave identically to memory store.
    const badWindowRecord: BreakerScopeRecord = {
      scopeKey: key,
      agentId: SCOPE.agentId,
      origin: SCOPE.origin,
      budgetKey: SCOPE.budgetKey,
      state: 'open',
      generation: 1,
      failures: [],
      rootAcceptances: {},
      scopeAcceptances: [],
      openUntilAt: 'not-an-instant',
      openStep: 0,
      openReason: 'consecutive_failures',
      probeLeaseId: null,
      probeStartedAt: null,
      interruptEmittedGeneration: 1,
      updatedAt: iso(T0),
    };
    sqlStore.write(badWindowRecord);
    memStore.write(badWindowRecord);
    assert.deepEqual(sqlBreaker.stateOf(SCOPE), memBreaker.stateOf(SCOPE));
    assert.equal(sqlBreaker.stateOf(SCOPE)!.state, 'half_open');

    sqlStore.write({ ...badWindowRecord, state: 'halted' as unknown as 'open' });
    assert.throws(() => sqlBreaker.stateOf(SCOPE), refuses('INVALID_INPUT', (err) => assert.equal(err.detail.field, 'state')));

    assertIntegrity(fixture.db);
  });
}

// ---------------------------------------------------------------------------
// 2. Reopen persistence (file mode)
// ---------------------------------------------------------------------------

test('file-backed ledger preserves sequences, idempotency, question revisions/owner corrections, and breaker probe leases across close & reopen', () => {
  using fixture = createV67StoreFixture({ mode: 'file', now: iso(T0) });
  const clock = virtualClock();
  const dbPath = fixture.path;

  let persistedLeaseId: string;
  let persistedProbeStartedAt: string;

  // Session 1: write events, question + owner correction, and half-open breaker with active probe lease.
  {
    const eventStore = createLedgerEventStore(fixture.db, { clock: clock.now });
    const breaker = createLedgerCircuitBreaker(fixture.db, {}, clock.now);

    const e1 = eventStore.acceptEvent(
      {
        eventId: 'ev-p1',
        recipientAgentId: 'project:p1',
        threadId: 'thread:p1',
        kind: 'inbound',
        origin: 'external',
        sourceBinding: 'wecom:bot',
        externalId: 'ext-persist-1',
        payload: { msg: 'hello' },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      clock.now,
      { constraints: ['read_query'], messageId: 'msg-p1' },
    );
    assert.equal(e1.status, 'accepted');
    assert.equal(e1.event.acceptedSeq, 1);

    const e2 = eventStore.acceptEvent(
      {
        eventId: 'ev-p2',
        recipientAgentId: 'project:p1',
        threadId: 'thread:p1',
        kind: 'timer',
        origin: 'internal',
        sourceBinding: 'timer:1',
        externalId: null,
        payload: { tick: 2 },
        pauseEpochSnapshot: '7',
      },
      clock.now,
    );
    assert.equal(e2.event.acceptedSeq, 2);

    eventStore.registerQuestion({ questionId: 'q-persist', revision: 1, threadOrigin: 'external' }, { originEventId: 'ev-p1' });
    eventStore.consumeQuestionAnswer(
      { questionId: 'q-persist', expectedRevision: 1, answerOrigin: 'owner' },
      clock.now,
      { answers: ['初版结论'], answeredBy: 'router', answeredVia: 'router' },
    );
    clock.advance(1000);
    eventStore.registerQuestion({ questionId: 'q-persist', revision: 2, threadOrigin: 'external' }, { originEventId: 'ev-p1' });
    eventStore.consumeQuestionAnswer(
      { questionId: 'q-persist', expectedRevision: 2, answerOrigin: 'owner' },
      clock.now,
      { answers: ['主人纠正结论'], answeredBy: 'owner', answeredVia: 'console' },
    );

    // Trip breaker with 5 technical failures, advance past backoff, take half_open probe lease.
    for (let n = 0; n < 5; n += 1) {
      breaker.settleEffect({ ...SCOPE, runId: `fail-${n}`, end: { kind: 'technical_failure', reason: 'executor_crash' } });
    }
    clock.advance(5 * MINUTE);
    const probe = breaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-persist' });
    assert.equal(probe.allowed, true);
    assert.ok(probe.probeLeaseId);
    persistedLeaseId = probe.probeLeaseId!;
    persistedProbeStartedAt = breaker.stateOf(SCOPE)!.probeStartedAt!;

    fixture.db.close();
  }

  // Session 2: reopen fresh DatabaseSync on the same file.
  const reopened = new DatabaseSync(dbPath);
  try {
    reopened.exec('PRAGMA foreign_keys = ON');
    const eventStore = createLedgerEventStore(reopened, { clock: clock.now });
    const breaker = createLedgerCircuitBreaker(reopened, {}, clock.now);

    // Sequence continues at 3 without colliding or resetting.
    const e3 = eventStore.acceptEvent(
      {
        eventId: 'ev-p3',
        recipientAgentId: 'project:p1',
        threadId: 'thread:p1',
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console',
        externalId: null,
        payload: { msg: 'after reopen' },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      clock.now,
    );
    assert.equal(e3.status, 'accepted');
    assert.equal(e3.event.acceptedSeq, 3);

    // Idempotent replay and payload conflict survive reopen.
    const replay = eventStore.acceptEvent(
      {
        eventId: 'ev-p1-again',
        recipientAgentId: 'project:p1',
        threadId: 'thread:p1',
        kind: 'inbound',
        origin: 'external',
        sourceBinding: 'wecom:bot',
        externalId: 'ext-persist-1',
        payload: { msg: 'hello' },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      clock.now,
    );
    assert.equal(replay.status, 'duplicate');
    assert.equal(replay.event.eventId, 'ev-p1');
    assert.equal(replay.event.acceptedSeq, 1);
    assert.throws(
      () => eventStore.acceptEvent(
        {
          eventId: 'ev-p1-mutated',
          recipientAgentId: 'project:p1',
          threadId: 'thread:p1',
          kind: 'inbound',
          origin: 'external',
          sourceBinding: 'wecom:bot',
          externalId: 'ext-persist-1',
          payload: { msg: 'tampered' },
          pauseEpochSnapshot: EPOCH_TOKEN,
        },
        clock.now,
      ),
      refuses('EVENT_ID_CONFLICT'),
    );

    // Metadata & integer pause_epoch survived reopen.
    const rec1 = eventStore.readAcceptedRecord('ev-p1')!;
    assert.deepEqual(rec1.constraints, ['read_query']);
    assert.equal(rec1.messageId, 'msg-p1');
    assert.equal(rec1.pauseEpoch, EPOCH_TOKEN);
    const rec2 = eventStore.readAcceptedRecord('ev-p2')!;
    assert.equal(rec2.pauseEpoch, 7);
    assert.equal(rec2.event.pauseEpochSnapshot, '7');

    // Question revision, consumption guard, and owner correction prior_* survived reopen.
    const proj = eventStore.readQuestionProjection('q-persist')!;
    assert.deepEqual(proj.record, {
      questionId: 'q-persist',
      revision: 2,
      threadOrigin: 'external',
      consumedRevisions: [2],
    });
    assert.deepEqual(JSON.parse(proj.priorAnswersJson!), ['初版结论']);
    assert.deepEqual(JSON.parse(proj.answersJson!), ['主人纠正结论']);
    assert.throws(
      () => eventStore.consumeQuestionAnswer({ questionId: 'q-persist', expectedRevision: 2, answerOrigin: 'owner' }, clock.now),
      refuses('ANSWER_ALREADY_CONSUMED'),
    );
    assert.throws(
      () => eventStore.consumeQuestionAnswer({ questionId: 'q-persist', expectedRevision: 1, answerOrigin: 'owner' }, clock.now),
      refuses('INVALID_INPUT'),
    );
    // A further owner correction at rev 3 succeeds cleanly after reopen.
    eventStore.registerQuestion({ questionId: 'q-persist', revision: 3, threadOrigin: 'external' });
    const rev3 = eventStore.consumeQuestionAnswer(
      { questionId: 'q-persist', expectedRevision: 3, answerOrigin: 'owner' },
      clock.now,
      { answers: ['二次纠正'], answeredBy: 'owner', answeredVia: 'console' },
    );
    assert.equal(rev3.origin, 'external');
    assert.equal(rev3.revision, 3);

    // Breaker half_open state & probe lease survived reopen.
    const snap = breaker.stateOf(SCOPE)!;
    assert.equal(snap.state, 'half_open');
    assert.equal(snap.generation, 1);
    assert.equal(snap.probeLeaseId, persistedLeaseId);
    assert.equal(snap.probeStartedAt, persistedProbeStartedAt);

    // Second request is refused while persisted probe lease is still active.
    const busy = breaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', rootEventId: 'probe-other' });
    assert.equal(busy.allowed, false);
    assert.equal(busy.code, 'BREAKER_HALF_OPEN_BUSY');

    // Continuing and settling the persisted probe lease closes the circuit.
    const continued = breaker.beginEffect({
      ...SCOPE,
      kind: 'cross_agent_message',
      rootEventId: 'probe-persist',
      probeLeaseId: persistedLeaseId,
    });
    assert.equal(continued.allowed, true);
    assert.equal(continued.counted, false);
    const settled = breaker.settleEffect({
      ...SCOPE,
      runId: 'probe-run-1',
      probeLeaseId: persistedLeaseId,
      end: { kind: 'reliable_success' },
    });
    assert.equal(settled.allowed, true);
    assert.equal(breaker.stateOf(SCOPE)!.state, 'closed');

    assertIntegrity(reopened);
  } finally {
    if (reopened.isOpen) reopened.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Dual-connection contention on the same file DB
// ---------------------------------------------------------------------------

test('two independent DatabaseSync connections concurrently accept events and update breaker_scope without lost writes, seq collisions, or double probe leases', async () => {
  using fixture = createV67StoreFixture({ mode: 'file', now: iso(T0) });
  // WAL + reasonable busy_timeout mirrors real multi-connection SQLite usage on a file ledger.
  fixture.db.exec('PRAGMA journal_mode = WAL');
  fixture.db.exec('PRAGMA busy_timeout = 5000');
  const dbPath = fixture.path;
  const storeModuleUrl = new URL('../service/ledger-policy-store.ts', import.meta.url).href;

  // 3A. Concurrent event acceptances on the SAME recipient + concurrent breaker scope acceptances across two worker threads.
  const perWorkerEvents = 25;
  const perWorkerEffects = 20;
  const barrier = new SharedArrayBuffer(8);
  const workerScript = `
    import { DatabaseSync } from 'node:sqlite';
    import { workerData, parentPort } from 'node:worker_threads';

    const { dbPath, storeModuleUrl, workerId, perWorkerEvents, perWorkerEffects, epochToken, barrier, startMs } = workerData;
    const mod = await import(storeModuleUrl);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    try {
      const eventStore = mod.createLedgerEventStore(db, { clock: () => startMs });
      const breaker = mod.createLedgerCircuitBreaker(
        db,
        { rootChainLimit: 1000, agentOriginLimit: 1000 },
        () => startMs,
      );
      const sync = new Int32Array(barrier);
      Atomics.add(sync, 0, 1);
      while (Atomics.load(sync, 0) < 2) {
        Atomics.wait(sync, 0, 1, 5);
      }

      const seqs = [];
      for (let i = 0; i < perWorkerEvents; i += 1) {
        const res = eventStore.acceptEvent(
          {
            eventId: \`w\${workerId}-ev-\${i}\`,
            recipientAgentId: 'project:contended',
            threadId: 'thread:contended',
            kind: 'owner_message',
            origin: 'owner',
            sourceBinding: \`worker:\${workerId}\`,
            externalId: null,
            payload: { workerId, i },
            pauseEpochSnapshot: epochToken,
          },
          () => startMs + i,
        );
        seqs.push(res.event.acceptedSeq);
      }

      // Contended identical externalId replay across both connections.
      const sharedDup = eventStore.acceptEvent(
        {
          eventId: \`w\${workerId}-shared-ext\`,
          recipientAgentId: 'project:contended',
          threadId: 'thread:contended',
          kind: 'inbound',
          origin: 'external',
          sourceBinding: 'webhook:shared',
          externalId: 'shared-ext-id',
          payload: { same: true },
          pauseEpochSnapshot: epochToken,
        },
        () => startMs + 500,
      );

      let acceptedEffects = 0;
      for (let i = 0; i < perWorkerEffects; i += 1) {
        const decision = breaker.beginEffect({
          agentId: 'project:contended',
          origin: 'owner',
          budgetKey: 'contended',
          kind: 'cross_agent_message',
          rootEventId: \`w\${workerId}-root-\${i}\`,
        });
        if (decision.allowed) acceptedEffects += 1;
      }

      parentPort.postMessage({ seqs, sharedStatus: sharedDup.status, sharedEventId: sharedDup.event.eventId, acceptedEffects });
    } finally {
      if (db.isOpen) db.close();
    }
  `;

  const [r1, r2] = await Promise.all([
    runWorkerScript<{ seqs: number[]; sharedStatus: string; sharedEventId: string; acceptedEffects: number }>(
      workerScript,
      { dbPath, storeModuleUrl, workerId: 1, perWorkerEvents, perWorkerEffects, epochToken: EPOCH_TOKEN, barrier, startMs: T0 },
    ),
    runWorkerScript<{ seqs: number[]; sharedStatus: string; sharedEventId: string; acceptedEffects: number }>(
      workerScript,
      { dbPath, storeModuleUrl, workerId: 2, perWorkerEvents, perWorkerEffects, epochToken: EPOCH_TOKEN, barrier, startMs: T0 },
    ),
  ]);

  const allSeqs = [...r1.seqs, ...r2.seqs];
  assert.equal(allSeqs.length, perWorkerEvents * 2);
  // Plus the single accepted shared externalId event = 51 total events with seq 1..51 without gaps or collisions.
  const statuses = [r1.sharedStatus, r2.sharedStatus].sort();
  assert.deepEqual(statuses, ['accepted', 'duplicate']);
  assert.equal(r1.sharedEventId, r2.sharedEventId);

  const checkStore = createLedgerEventStore(fixture.db);
  const persistedEvents = checkStore.listAccepted('project:contended');
  assert.equal(persistedEvents.length, perWorkerEvents * 2 + 1);
  assert.deepEqual(
    persistedEvents.map((e) => e.acceptedSeq),
    Array.from({ length: perWorkerEvents * 2 + 1 }, (_, idx) => idx + 1),
  );

  // Breaker recorded all 40 acceptances with zero lost updates.
  assert.equal(r1.acceptedEffects, perWorkerEffects);
  assert.equal(r2.acceptedEffects, perWorkerEffects);
  const checkBreakerStore = createLedgerBreakerStore(fixture.db);
  const breakerRec = checkBreakerStore.read(
    breakerScopeKey({ agentId: 'project:contended', origin: 'owner', budgetKey: 'contended' }),
  )!;
  assert.equal(breakerRec.scopeAcceptances.length, perWorkerEffects * 2);

  // 3B. Concurrent half_open probe lease race across two independent connections:
  // across multiple rounds, EXACTLY ONE connection acquires the single probe lease.
  const probeScope: BreakerScope = { agentId: 'project:probe-race', origin: 'external', budgetKey: 'race' };
  const probeRounds = 8;
  for (let round = 0; round < probeRounds; round += 1) {
    const baseMs = T0 + round * 3_600_000;
    const setupBreaker = createLedgerCircuitBreaker(fixture.db, {}, () => baseMs);
    setupBreaker.clear(probeScope);
    for (let n = 0; n < 5; n += 1) {
      setupBreaker.settleEffect({
        ...probeScope,
        runId: `race-${round}-${n}`,
        end: { kind: 'technical_failure', reason: 'transport_error' },
      });
    }
    assert.equal(setupBreaker.stateOf(probeScope)!.state, 'open');

    const probeAtMs = baseMs + 5 * MINUTE;
    const raceBarrier = new SharedArrayBuffer(8);
    const probeScript = `
      import { DatabaseSync } from 'node:sqlite';
      import { workerData, parentPort } from 'node:worker_threads';

      const { dbPath, storeModuleUrl, workerId, probeScope, probeAtMs, raceBarrier } = workerData;
      const mod = await import(storeModuleUrl);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('PRAGMA busy_timeout = 5000');
      try {
        const breaker = mod.createLedgerCircuitBreaker(db, {}, () => probeAtMs);
        const sync = new Int32Array(raceBarrier);
        Atomics.add(sync, 0, 1);
        while (Atomics.load(sync, 0) < 2) {
          Atomics.wait(sync, 0, 1, 5);
        }
        const decision = breaker.beginEffect({
          ...probeScope,
          kind: 'cross_agent_message',
          rootEventId: \`race-worker-\${workerId}\`,
        });
        parentPort.postMessage(decision);
      } finally {
        if (db.isOpen) db.close();
      }
    `;
    const [d1, d2] = await Promise.all([
      runWorkerScript<{ allowed: boolean; code: string | null; probeLeaseId: string | null; reason: string }>(
        probeScript,
        { dbPath, storeModuleUrl, workerId: 1, probeScope, probeAtMs, raceBarrier },
      ),
      runWorkerScript<{ allowed: boolean; code: string | null; probeLeaseId: string | null; reason: string }>(
        probeScript,
        { dbPath, storeModuleUrl, workerId: 2, probeScope, probeAtMs, raceBarrier },
      ),
    ]);

    const winners = [d1, d2].filter((d) => d.allowed);
    const losers = [d1, d2].filter((d) => !d.allowed);
    assert.equal(winners.length, 1, `round ${round}: expected exactly 1 half_open probe winner`);
    assert.equal(losers.length, 1, `round ${round}: expected exactly 1 refused contender`);
    assert.ok(isProbeLeaseId(winners[0]!.probeLeaseId));
    assert.equal(losers[0]!.code, 'BREAKER_HALF_OPEN_BUSY');
    assert.equal(losers[0]!.probeLeaseId, null);

    // Stored record keeps the exact winning probe lease intact.
    const snap = createLedgerCircuitBreaker(fixture.db, {}, () => probeAtMs).stateOf(probeScope)!;
    assert.equal(snap.state, 'half_open');
    assert.equal(snap.probeLeaseId, winners[0]!.probeLeaseId);
  }

  // 3C. Concurrent question answer consumption race across two independent connections:
  // exactly one connection consumes the revision and the other receives ANSWER_ALREADY_CONSUMED.
  {
    const raceEventStore = createLedgerEventStore(fixture.db, { clock: () => T0 });
    raceEventStore.registerQuestion({ questionId: 'q-race', revision: 1, threadOrigin: 'external' });
    const qBarrier = new SharedArrayBuffer(8);
    const qScript = `
      import { DatabaseSync } from 'node:sqlite';
      import { workerData, parentPort } from 'node:worker_threads';

      const { dbPath, storeModuleUrl, qBarrier, startMs } = workerData;
      const mod = await import(storeModuleUrl);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('PRAGMA busy_timeout = 5000');
      try {
        const eventStore = mod.createLedgerEventStore(db, { clock: () => startMs });
        const sync = new Int32Array(qBarrier);
        Atomics.add(sync, 0, 1);
        while (Atomics.load(sync, 0) < 2) {
          Atomics.wait(sync, 0, 1, 5);
        }
        try {
          const consumed = eventStore.consumeQuestionAnswer(
            { questionId: 'q-race', expectedRevision: 1, answerOrigin: 'owner' },
            () => startMs,
          );
          parentPort.postMessage({ ok: true, origin: consumed.origin });
        } catch (err) {
          parentPort.postMessage({ ok: false, code: err?.code ?? null });
        }
      } finally {
        if (db.isOpen) db.close();
      }
    `;
    const [q1, q2] = await Promise.all([
      runWorkerScript<{ ok: boolean; origin?: string; code?: string | null }>(qScript, { dbPath, storeModuleUrl, qBarrier, startMs: T0 }),
      runWorkerScript<{ ok: boolean; origin?: string; code?: string | null }>(qScript, { dbPath, storeModuleUrl, qBarrier, startMs: T0 }),
    ]);
    const okOnes = [q1, q2].filter((r) => r.ok);
    const failedOnes = [q1, q2].filter((r) => !r.ok);
    assert.equal(okOnes.length, 1);
    assert.equal(okOnes[0]!.origin, 'external');
    assert.equal(failedOnes.length, 1);
    assert.equal(failedOnes[0]!.code, 'ANSWER_ALREADY_CONSUMED');
  }

  // 3D. Dual independent connections in-process using updateScope sequentially/atomically.
  const conn2 = new DatabaseSync(dbPath);
  try {
    conn2.exec('PRAGMA foreign_keys = ON');
    conn2.exec('PRAGMA busy_timeout = 5000');
    const store1 = createLedgerBreakerStore(fixture.db);
    const store2 = createLedgerBreakerStore(conn2);
    const updateScopeTarget: BreakerScope = { agentId: 'project:upd', origin: 'internal', budgetKey: 'b1' };
    const key = breakerScopeKey(updateScopeTarget);
    const initial: BreakerScopeRecord = {
      scopeKey: key,
      agentId: updateScopeTarget.agentId,
      origin: updateScopeTarget.origin,
      budgetKey: updateScopeTarget.budgetKey,
      state: 'closed',
      generation: 0,
      failures: [],
      rootAcceptances: {},
      scopeAcceptances: [T0],
      openUntilAt: null,
      openStep: 0,
      openReason: null,
      probeLeaseId: null,
      probeStartedAt: null,
      interruptEmittedGeneration: 0,
      updatedAt: iso(T0),
    };
    store1.write(initial);
    store2.updateScope(updateScopeTarget, (cur) => ({
      record: { ...cur!, scopeAcceptances: [...cur!.scopeAcceptances, T0 + 1000] },
      value: cur!.scopeAcceptances.length,
    }));
    store1.updateScope(updateScopeTarget, (cur) => ({
      record: { ...cur!, scopeAcceptances: [...cur!.scopeAcceptances, T0 + 2000] },
      value: cur!.scopeAcceptances.length,
    }));
    assert.deepEqual(store2.read(key)!.scopeAcceptances, [T0, T0 + 1000, T0 + 2000]);
  } finally {
    if (conn2.isOpen) conn2.close();
  }

  assertIntegrity(fixture.db);
});

test('two independent DatabaseSync connections contend safely under default rollback journal mode with busy_timeout', async () => {
  using fixture = createV67StoreFixture({ mode: 'file', now: iso(T0) });
  fixture.db.exec('PRAGMA busy_timeout = 5000');
  const dbPath = fixture.path;
  const storeModuleUrl = new URL('../service/ledger-policy-store.ts', import.meta.url).href;

  const barrier = new SharedArrayBuffer(8);
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { workerData, parentPort } from 'node:worker_threads';

    const { dbPath, storeModuleUrl, workerId, epochToken, barrier, startMs } = workerData;
    const mod = await import(storeModuleUrl);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    try {
      const store = mod.createLedgerEventStore(db, { clock: () => startMs });
      const breaker = mod.createLedgerCircuitBreaker(
        db,
        { rootChainLimit: 100, agentOriginLimit: 100 },
        () => startMs,
      );
      const sync = new Int32Array(barrier);
      Atomics.add(sync, 0, 1);
      while (Atomics.load(sync, 0) < 2) {
        Atomics.wait(sync, 0, 1, 5);
      }
      for (let i = 0; i < 10; i += 1) {
        store.acceptEvent(
          {
            eventId: \`rb-w\${workerId}-\${i}\`,
            recipientAgentId: 'project:rollback-journal',
            threadId: 'thread:rj',
            kind: 'owner_message',
            origin: 'owner',
            sourceBinding: \`rj:\${workerId}\`,
            externalId: null,
            payload: { workerId, i },
            pauseEpochSnapshot: epochToken,
          },
          () => startMs + i,
        );
        breaker.beginEffect({
          agentId: 'project:rollback-journal',
          origin: 'owner',
          budgetKey: 'rj',
          kind: 'cross_agent_message',
          rootEventId: \`rb-w\${workerId}-\${i}\`,
        });
      }
      parentPort.postMessage({ ok: true });
    } finally {
      if (db.isOpen) db.close();
    }
  `;

  const [a, b] = await Promise.all([
    runWorkerScript<{ ok: boolean }>(script, { dbPath, storeModuleUrl, workerId: 1, epochToken: EPOCH_TOKEN, barrier, startMs: T0 }),
    runWorkerScript<{ ok: boolean }>(script, { dbPath, storeModuleUrl, workerId: 2, epochToken: EPOCH_TOKEN, barrier, startMs: T0 }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  const events = createLedgerEventStore(fixture.db).listAccepted('project:rollback-journal');
  assert.equal(events.length, 20);
  assert.deepEqual(events.map((e) => e.acceptedSeq), Array.from({ length: 20 }, (_, i) => i + 1));

  const rec = createLedgerBreakerStore(fixture.db).read(
    breakerScopeKey({ agentId: 'project:rollback-journal', origin: 'owner', budgetKey: 'rj' }),
  )!;
  assert.equal(rec.scopeAcceptances.length, 20);

  assertIntegrity(fixture.db);
});

// ---------------------------------------------------------------------------
// 4. Sliding window release and circuit recovery
// ---------------------------------------------------------------------------

for (const mode of ['memory', 'file'] as const) {
  test(`sliding windows expire counts and backoff expiry transitions open -> half_open with single probe recovery (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode, now: iso(T0) });
    const clock = virtualClock();
    const config: Partial<BreakerConfig> = {
      acceptanceWindowMs: 60_000,
      rootChainLimit: 4,
      agentOriginLimit: 10,
      failureWindowMs: 300_000,
      failureLimit: 3,
      backoffMs: [120_000, 240_000],
      probeTimeoutMs: 60_000,
    };
    const breaker = createLedgerCircuitBreaker(fixture.db, config, clock.now);
    const rateScope: BreakerScope = { agentId: 'project:win', origin: 'external', budgetKey: 'rate' };

    // 3 acceptances stay below limit=4.
    for (let i = 0; i < 3; i += 1) {
      assert.equal(breaker.beginEffect({ ...rateScope, kind: 'inbound', rootEventId: 'r-1' }).allowed, true);
    }
    // At 59,999ms they are still inside window -> advancing 1 more ms drops all 3!
    clock.advance(60_000);
    const afterExpiry = breaker.beginEffect({ ...rateScope, kind: 'inbound', rootEventId: 'r-1' });
    assert.equal(afterExpiry.allowed, true);
    assert.equal(breaker.stateOf(rateScope)!.state, 'closed');

    // Failure window release: 2 failures expire after failureWindowMs so 1 later failure does not trip limit=3.
    const failScope: BreakerScope = { agentId: 'project:win', origin: 'owner', budgetKey: 'fail' };
    breaker.settleEffect({ ...failScope, runId: 'f1', end: { kind: 'technical_failure', reason: 'executor_crash' } });
    breaker.settleEffect({ ...failScope, runId: 'f2', end: { kind: 'technical_failure', reason: 'executor_crash' } });
    assert.equal(breaker.stateOf(failScope)!.failureCount, 2);
    clock.advance(300_000);
    breaker.settleEffect({ ...failScope, runId: 'f3', end: { kind: 'technical_failure', reason: 'executor_crash' } });
    assert.equal(breaker.stateOf(failScope)!.state, 'closed');
    assert.equal(breaker.stateOf(failScope)!.failureCount, 1);

    // Now trip with 2 more failures -> open for 120s.
    breaker.settleEffect({ ...failScope, runId: 'f4', end: { kind: 'technical_failure', reason: 'tool_failure' } });
    const tripped = breaker.settleEffect({ ...failScope, runId: 'f5', end: { kind: 'technical_failure', reason: 'tool_failure' } });
    assert.equal(tripped.state, 'open');
    assert.equal(tripped.emitInterrupt, true);
    assert.equal(tripped.retryAfterMs, 120_000);

    // 1ms before backoff expiry -> still open.
    clock.advance(119_999);
    assert.equal(breaker.beginEffect({ ...failScope, kind: 'cross_agent_message', rootEventId: 'r-early' }).code, 'BREAKER_OPEN');

    // At exact expiry -> half_open, single probe passes, second refused, reliable_success closes circuit.
    clock.advance(1);
    assert.equal(breaker.stateOf(failScope)!.state, 'half_open');
    const probe = breaker.beginEffect({ ...failScope, kind: 'cross_agent_message', rootEventId: 'r-probe' });
    assert.equal(probe.allowed, true);
    assert.ok(isProbeLeaseId(probe.probeLeaseId));
    assert.equal(
      breaker.beginEffect({ ...failScope, kind: 'cross_agent_message', rootEventId: 'r-second' }).code,
      'BREAKER_HALF_OPEN_BUSY',
    );
    const recovered = breaker.settleEffect({
      ...failScope,
      runId: 'probe-run',
      probeLeaseId: probe.probeLeaseId!,
      end: { kind: 'reliable_success' },
    });
    assert.equal(recovered.allowed, true);
    assert.equal(breaker.stateOf(failScope)!.state, 'closed');
    assert.equal(breaker.stateOf(failScope)!.failureCount, 0);

    assertIntegrity(fixture.db);
  });
}

// ---------------------------------------------------------------------------
// 5. Outer transaction rollback (zero leakage + nested SAVEPOINT semantics)
// ---------------------------------------------------------------------------

for (const mode of ['memory', 'file'] as const) {
  test(`outer transaction rollback leaks zero rows to accepted_event, approval, change, or breaker_scope (${mode})`, () => {
    using fixture = createV67StoreFixture({ mode, now: iso(T0) });
    const { db } = fixture;
    const clock = virtualClock();
    const eventStore = createLedgerEventStore(db, { clock: clock.now });
    const breakerStore = createLedgerBreakerStore(db);
    const breaker = createLedgerCircuitBreaker(db, {}, clock.now);

    // Establish committed baseline across all four tables.
    const baseEv = eventStore.acceptEvent(
      {
        eventId: 'ev-base',
        recipientAgentId: 'project:rb',
        threadId: 'thread:rb',
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console',
        externalId: 'ext-base',
        payload: { v: 0 },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      clock.now,
    );
    assert.equal(baseEv.event.acceptedSeq, 1);
    eventStore.registerQuestion({ questionId: 'q-base', revision: 1, threadOrigin: 'owner' }, { originEventId: 'ev-base' });
    breaker.beginEffect({ agentId: 'project:rb', origin: 'owner', budgetKey: 'rb', kind: 'owner_message', rootEventId: 'ev-base' });

    const snapshotTables = () => ({
      events: db.prepare('SELECT * FROM accepted_event ORDER BY id').all(),
      approvals: db.prepare('SELECT * FROM approval ORDER BY id').all(),
      changes: db.prepare('SELECT id, action, detail_json FROM change ORDER BY seq').all(),
      breakers: db.prepare('SELECT * FROM breaker_scope ORDER BY scope_key').all(),
    });
    const baseline = snapshotTables();

    // 5A. Outer withWriteTransaction throws after nested writes -> full rollback.
    assert.throws(() => {
      withWriteTransaction(db, () => {
        const innerEv = eventStore.acceptEvent(
          {
            eventId: 'ev-rolled-back',
            recipientAgentId: 'project:rb',
            threadId: 'thread:rb',
            kind: 'inbound',
            origin: 'external',
            sourceBinding: 'webhook',
            externalId: 'ext-rolled-back',
            payload: { v: 1 },
            pauseEpochSnapshot: EPOCH_TOKEN,
          },
          clock.now,
          { constraints: ['read_query'], messageId: 'msg-rb' },
        );
        assert.equal(innerEv.event.acceptedSeq, 2);

        eventStore.consumeQuestionAnswer(
          { questionId: 'q-base', expectedRevision: 1, answerOrigin: 'owner' },
          clock.now,
          { answers: ['temp'], answeredBy: 'owner', answeredVia: 'console' },
        );
        eventStore.registerQuestion({ questionId: 'q-new-rb', revision: 1, threadOrigin: 'external' });

        breaker.settleEffect({
          agentId: 'project:rb',
          origin: 'owner',
          budgetKey: 'rb',
          runId: 'rb-fail',
          end: { kind: 'technical_failure', reason: 'executor_crash' },
        });
        breaker.beginEffect({
          agentId: 'project:rb-other',
          origin: 'external',
          budgetKey: 'rb',
          kind: 'inbound',
          rootEventId: 'ev-rolled-back',
        });

        throw new Error('outer tx boom');
      });
    }, /outer tx boom/);

    assert.equal(db.isTransaction, false);
    assert.deepEqual(snapshotTables(), baseline);

    // 5B. Raw SQL BEGIN IMMEDIATE ... ROLLBACK also rolls back all nested SAVEPOINT operations cleanly.
    db.exec('BEGIN IMMEDIATE');
    try {
      eventStore.acceptEvent(
        {
          eventId: 'ev-raw-rb',
          recipientAgentId: 'project:rb',
          threadId: 'thread:rb',
          kind: 'owner_message',
          origin: 'owner',
          sourceBinding: 'console',
          externalId: null,
          payload: { raw: true },
          pauseEpochSnapshot: EPOCH_TOKEN,
        },
        clock.now,
      );
      // Inner failing savepoint caught by caller leaves outer transaction intact until outer ROLLBACK.
      assert.throws(() => {
        withWriteTransaction(db, () => {
          eventStore.registerQuestion({ questionId: 'q-inner-fail', revision: 1, threadOrigin: 'internal' });
          throw new Error('inner savepoint fail');
        });
      }, /inner savepoint fail/);
      assert.equal(eventStore.readQuestion('q-inner-fail'), null);
      assert.ok(eventStore.readAcceptedEvent('ev-raw-rb') !== null);
      breakerStore.remove(breakerScopeKey({ agentId: 'project:rb', origin: 'owner', budgetKey: 'rb' }));
    } finally {
      db.exec('ROLLBACK');
    }

    assert.equal(db.isTransaction, false);
    assert.deepEqual(snapshotTables(), baseline);

    // Sequence 2 was NOT leaked by rolled-back transactions: next accepted event gets seq = 2.
    const nextEv = eventStore.acceptEvent(
      {
        eventId: 'ev-after-rb',
        recipientAgentId: 'project:rb',
        threadId: 'thread:rb',
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console',
        externalId: 'ext-rolled-back',
        payload: { v: 2 },
        pauseEpochSnapshot: EPOCH_TOKEN,
      },
      clock.now,
    );
    assert.equal(nextEv.status, 'accepted');
    assert.equal(nextEv.event.acceptedSeq, 2);

    // Question q-base at rev 1 is still unconsumed after rollback.
    assert.deepEqual(eventStore.readQuestion('q-base'), {
      questionId: 'q-base',
      revision: 1,
      threadOrigin: 'owner',
      consumedRevisions: [],
    });

    assertIntegrity(db);
  });
}
