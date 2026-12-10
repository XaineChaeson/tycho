// Guards against a history read that returns the whole table, a page boundary that skips or
// repeats a row, a cursor that silently reports the end of history, a `?limit=` the console can
// push past the ceiling, and a bounded timeline that keeps the oldest rounds of a long task.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InputError } from '../service/errors.ts';
import {
  DEFAULT_AUDIT_LIMIT,
  DEFAULT_HISTORY_LIMIT,
  MAX_AUDIT_LIMIT,
  MAX_HISTORY_LIMIT,
  auditLimit,
  historyLimit,
  isHistoryCursor,
} from '../shared/history-page.ts';
import { fixture, retryAfter, USER, type Fixture } from './helpers.ts';

// A cursor of the right shape that no row has: every read must refuse it rather than answer "empty".
const STALE = 'A'.repeat(26);

function staleCursor(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof InputError && /历史游标已失效/.test((error as Error).message));
}

// A task with `count` settled rounds: the public operations a restart would leave behind, so a
// bounded read is exercised against rows the ledger itself wrote.
function taskWithRuns(f: Fixture, count: number): { taskId: string; runIds: string[] } {
  const task = f.queuedTask();
  const runIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const run = f.ledger.createRun(task.id, { ...f.login, expectedRevision: f.ledger.getTask(task.id).revision }, USER);
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(run.id, 1, null);
    runIds.push(run.id);
    if (i < count - 1) f.ledger.resumeTask(task.id, USER);
  }
  return { taskId: task.id, runIds };
}

// One breaker opened and cleared: an audit incident that the non-active list serves.
function clearedBreaker(f: Fixture, budgetKey: string): void {
  const scope = { agentId: 'service', origin: 'internal', budgetKey } as const;
  for (let i = 0; i < 5; i++) {
    f.ledger.policy.settleEffect({ scope, end: { kind: 'technical_failure', reason: 'executor_crash' } });
  }
  f.ledger.policy.clearBreaker(scope, USER);
}

function openBreaker(f: Fixture, budgetKey: string): void {
  const scope = { agentId: 'service', origin: 'internal', budgetKey } as const;
  for (let i = 0; i < 5; i++) {
    f.ledger.policy.settleEffect({ scope, end: { kind: 'technical_failure', reason: 'executor_crash' } });
  }
}

test('historyLimit defaults, refuses what is not a positive integer, and caps at the ceiling', () => {
  assert.equal(historyLimit(null), DEFAULT_HISTORY_LIMIT);
  assert.equal(historyLimit(undefined), DEFAULT_HISTORY_LIMIT);
  assert.equal(historyLimit(''), DEFAULT_HISTORY_LIMIT);
  assert.equal(historyLimit('   '), DEFAULT_HISTORY_LIMIT);
  for (const raw of ['0', '-1', 'abc', '1.5', '1e1', '+5', ' 0 ']) assert.equal(historyLimit(raw), null, raw);
  assert.equal(historyLimit('200'), 200);
  assert.equal(historyLimit('9999'), MAX_HISTORY_LIMIT);
  assert.equal(historyLimit('50'), 50);
});

test('auditLimit keeps the analysis reads above any browser page size', () => {
  assert.equal(auditLimit(null), DEFAULT_AUDIT_LIMIT);
  assert.equal(auditLimit(undefined), DEFAULT_AUDIT_LIMIT);
  assert.equal(auditLimit('  '), DEFAULT_AUDIT_LIMIT);
  for (const raw of ['0', '-1', 'abc', '1.5', '1e1', '+5']) assert.equal(auditLimit(raw), null, raw);
  assert.equal(auditLimit('2000'), 2000);
  assert.equal(auditLimit('9999'), MAX_AUDIT_LIMIT);
  assert.ok(MAX_AUDIT_LIMIT > MAX_HISTORY_LIMIT, 'a counted audit read is not cut to a browsable page');
});

test('isHistoryCursor accepts the 26-character ULID shape the routes already use', () => {
  assert.equal(isHistoryCursor('01JZZZZZZZZZZZZZZZZZZZZZZZ'), true);
  assert.equal(isHistoryCursor('A'.repeat(26)), true);
  assert.equal(isHistoryCursor(null), false);
  assert.equal(isHistoryCursor(undefined), false);
  assert.equal(isHistoryCursor(''), false);
  assert.equal(isHistoryCursor('01JZZZZZZZZZZZZZZZZZZZZZZ'), false);
  assert.equal(isHistoryCursor('01JZZZZZZZZZZZZZZZZZZZZZZZ '), false);
  assert.equal(isHistoryCursor('01jzzzzzzzzzzzzzzzzzzzzzzz'), false);
});

test('outbox failures page oldest-last without limit, and the resolved list pages the same way', (t) => {
  const f = fixture(t);
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const row = f.ledger.outbox.enqueue('wecom', 'note', { n: i });
    f.ledger.outbox.markFailed(row.id, '断线', retryAfter(0));
    ids.push(row.id);
  }
  const all = f.ledger.outbox.listInboxFailures(false);
  assert.deepEqual(all.map((row) => row.id), [...ids].reverse(), 'no limit still returns every failed row');

  const first = f.ledger.outbox.listInboxFailures(false, { limit: 2 });
  assert.deepEqual(first.map((row) => row.id), [ids[3], ids[2]]);
  const second = f.ledger.outbox.listInboxFailures(false, { limit: 2, cursor: first.at(-1)!.id });
  assert.deepEqual(second.map((row) => row.id), [ids[1], ids[0]], 'page two continues exactly where page one ended');
  assert.deepEqual([...first, ...second].map((row) => row.id), all.map((row) => row.id));
  assert.deepEqual(f.ledger.outbox.listInboxFailures(false, { limit: all.length, cursor: all.at(-1)!.id }), [], 'no row is older than the last one');

  staleCursor(() => f.ledger.outbox.listInboxFailures(false, { cursor: STALE }));

  f.ledger.outbox.confirmReceived(ids[0], USER);
  f.ledger.outbox.confirmReceived(ids[1], USER);
  const resolved = f.ledger.outbox.listInboxFailures(true);
  assert.deepEqual(resolved.map((row) => row.id), [ids[1], ids[0]]);
  const resolvedFirst = f.ledger.outbox.listInboxFailures(true, { limit: 1 });
  assert.deepEqual(resolvedFirst.map((row) => row.id), [ids[1]]);
  assert.deepEqual(
    f.ledger.outbox.listInboxFailures(true, { limit: 1, cursor: resolvedFirst.at(-1)!.id }).map((row) => row.id),
    [ids[0]],
  );
  staleCursor(() => f.ledger.outbox.listInboxFailures(true, { cursor: STALE }));
});

test('incidents are one newest-first stream across audit and delivery rows', (t) => {
  const f = fixture(t);
  clearedBreaker(f, 'history-page');
  const task = f.ledger.createTask({ projectId: f.projectId, title: '被放弃的', goal: '目标' }, USER);
  f.ledger.abandonTask(task.id, '不要了', { actor: 'console' });

  const all = f.ledger.inboxIncidents(false);
  const delivery = all.find((row) => row.kind === 'delivery');
  const breaker = all.find((row) => row.kind === 'breaker');
  assert.ok(delivery && breaker);
  assert.ok(all.indexOf(delivery) < all.indexOf(breaker), 'the later seq comes first, whichever branch it came from');
  assert.equal(all.indexOf(breaker), all.lastIndexOf(breaker));

  const k = 2;
  const first = f.ledger.inboxIncidents(false, { limit: k });
  assert.deepEqual(first.map((row) => row.id), all.slice(0, k).map((row) => row.id));
  const second = f.ledger.inboxIncidents(false, { limit: k, cursor: first.at(-1)!.id });
  assert.deepEqual(second.map((row) => row.id), all.slice(k, 2 * k).map((row) => row.id));
  assert.deepEqual([...first, ...second].map((row) => row.id), all.slice(0, 2 * k).map((row) => row.id), 'no row skipped, none repeated');
  assert.deepEqual(f.ledger.inboxIncidents(false, { limit: all.length, cursor: all.at(-1)!.id }), []);
  staleCursor(() => f.ledger.inboxIncidents(false, { cursor: STALE }));

  // The active case is the same read: only breaker/join/device rows, paged by the same cursor.
  openBreaker(f, 'history-page-active');
  const active = f.ledger.inboxIncidents(true);
  assert.ok(active.length > 0);
  assert.ok(active.every((row) => row.active && row.kind !== 'delivery'), 'the active list never carries a delivery row');
  const activeFirst = f.ledger.inboxIncidents(true, { limit: 1 });
  assert.deepEqual(activeFirst.map((row) => row.id), active.slice(0, 1).map((row) => row.id));
  assert.deepEqual(
    f.ledger.inboxIncidents(true, { limit: 1, cursor: activeFirst.at(-1)!.id }).map((row) => row.id),
    active.slice(1).map((row) => row.id),
    'one cursor governs the whole active list',
  );
  assert.deepEqual(f.ledger.inboxIncidents(true, { cursor: active.at(-1)!.id }), []);
  staleCursor(() => f.ledger.inboxIncidents(true, { cursor: STALE }));
});

test('approval cards page in both orders, and the decided_at tie keeps its rowid tiebreak', (t) => {
  const f = fixture(t);
  const task = f.queuedTask();
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push(f.ledger.openApproval(task.id, [{ question: `问题 ${i}` }], USER));
  const at = ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z'];
  for (let i = 0; i < ids.length; i++) f.force('UPDATE approval SET decided_at = ? WHERE id = ?', at[i]!, ids[i]!);

  const oldestFirst = f.ledger.listApprovalCards();
  assert.deepEqual(oldestFirst.map((row) => row.id), ids, 'no limit still returns the whole board in rowid order');
  const ascending = f.ledger.listApprovalCards({ limit: 2 });
  assert.deepEqual(ascending.map((row) => row.id), ids.slice(0, 2));
  assert.deepEqual(
    f.ledger.listApprovalCards({ limit: 2, cursor: ascending.at(-1)!.id }).map((row) => row.id),
    ids.slice(2),
  );
  staleCursor(() => f.ledger.listApprovalCards({ cursor: STALE }));

  const newestFirst = f.ledger.listApprovalCards({ newestFirst: true });
  assert.deepEqual(newestFirst.map((row) => row.id), [ids[3], ids[2], ids[1], ids[0]], 'newest decided first, rowid breaks the tie');
  const descending = f.ledger.listApprovalCards({ newestFirst: true, limit: 3 });
  assert.deepEqual(descending.map((row) => row.id), [ids[3], ids[2], ids[1]]);
  assert.deepEqual(
    f.ledger.listApprovalCards({ newestFirst: true, limit: 3, cursor: descending.at(-1)!.id }).map((row) => row.id),
    [ids[0]],
  );
  // A cursor on the newer row of the tie must still hand over the older one, not skip it.
  assert.deepEqual(
    f.ledger.listApprovalCards({ newestFirst: true, limit: 2, cursor: ids[2] }).map((row) => row.id),
    [ids[1], ids[0]],
  );
  assert.deepEqual(f.ledger.listApprovalCards({ newestFirst: true, limit: newestFirst.length, cursor: newestFirst.at(-1)!.id }), []);
  staleCursor(() => f.ledger.listApprovalCards({ newestFirst: true, cursor: STALE }));
});

test('a bounded change list keeps a task\'s most recent turns in ascending order', (t) => {
  const f = fixture(t);
  const { taskId } = taskWithRuns(f, 3);
  const all = f.ledger.listChanges({ taskId });
  assert.ok(all.length > 3, 'the fixture wrote several audit rows');

  const bounded = f.ledger.listChanges({ taskId }, { limit: 3 });
  assert.deepEqual(bounded.map((row) => row.seq), all.slice(-3).map((row) => row.seq), 'the newest three, still oldest first');
  assert.deepEqual(f.ledger.listChanges({ taskId }, { limit: all.length + 5 }).map((row) => row.seq), all.map((row) => row.seq));
  assert.deepEqual(f.ledger.listChanges({ taskId }, { limit: 0 }).map((row) => row.seq), all.map((row) => row.seq), 'a limit that is not positive leaves the read unbounded');
});

test('a bounded run list keeps a task\'s most recent rounds in ascending order', (t) => {
  const f = fixture(t);
  const { taskId, runIds } = taskWithRuns(f, 3);
  const all = f.ledger.listRuns(taskId);
  assert.deepEqual(all.map((row) => row.id), runIds, 'no limit still returns every round oldest first');

  assert.deepEqual(f.ledger.listRuns(taskId, { limit: 2 }).map((row) => row.id), runIds.slice(1), 'the newest two, oldest first');
  assert.deepEqual(f.ledger.listRuns(taskId, { limit: 99 }).map((row) => row.id), runIds);
});
