// Guards the inbox's 72-hour boundary, task closure beyond the recent list, and resolved delivery evidence.
import './guard.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionInboxLane } from '../shared/task-semantics.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

test('an answer stops blocking immediately and leaves spot checks exactly 72 hours after decision', () => {
  const at = '2026-12-05T12:00:00Z';
  const deadline = Date.parse(at) + 72 * 3_600_000;
  const answer = { state: 'answered', answered_by: 'router', decided_at: at };
  assert.equal(decisionInboxLane(answer, deadline - 1), 'ai');
  assert.equal(decisionInboxLane(answer, deadline), 'history');
  assert.equal(decisionInboxLane({ ...answer, task_state: 'done' }, deadline - 1), 'history');
  assert.equal(decisionInboxLane({ state: 'open', task_state: 'abandoned' }, deadline), 'history');
  assert.equal(decisionInboxLane({ state: 'open', mode: 'advisory' }, deadline), 'history');
  assert.equal(decisionInboxLane({ state: 'open', mode: 'blocking' }, deadline), 'pending');
});

test('history distinguishes confirmed, retried and never-failed notifications', t => {
  const f = fixture(t);
  const add = () => f.ledger.outbox.enqueue('wecom', 'note', {});
  const confirmed = add(), retried = add(), ordinary = add(), disabled = add();
  f.force("UPDATE outbox SET state = 'given_up', error = '通道未启用' WHERE id = ?", disabled.id);
  for (const row of [confirmed, retried]) f.force("UPDATE outbox SET state = 'given_up', first_failed_at = created_at, error = 'offline' WHERE id = ?", row.id);
  f.ledger.outbox.confirmReceivedBatch([confirmed.id], { actor: 'console' });
  f.ledger.outbox.retry(retried.id, { actor: 'console' });
  f.ledger.outbox.markSent(retried.id);
  f.ledger.outbox.markSent(ordinary.id);
  assert.equal(f.ledger.outbox.listInboxFailures(false).find(row => row.id === disabled.id)?.channel_disabled, 1);
  assert.deepEqual(new Set(f.ledger.outbox.listInboxFailures(true).map(row => row.id)), new Set([confirmed.id, retried.id]));
});

test('batch review is atomic, honors AI eligibility, and undo preserves a subsequent answer revision', async t => {
  const { f, post } = await consoleApp(t);
  const ask = () => f.ledger.openApproval(f.queuedTask().id, [{ question: '发布吗？' }], USER);
  const first = ask(), second = ask(), blocked = ask();
  for (const id of [first, second]) f.ledger.answerApproval(id, ['先试用'], 'router', 'router');
  const review = (ids: string[]) => post('/api/inbox/review', { ids });
  assert.equal((await review([first, blocked])).status, 400);
  assert.equal(f.ledger.getApprovalCard(first)?.reviewed_at, null);
  const success = await review([first, second]);
  assert.equal(success.status, 200);
  const { token } = await success.json() as { token: string };
  assert.equal(f.ledger.getApprovalCard(first)?.reviewed_by, 'console');
  f.ledger.overrideApproval(second, ['暂缓'], 'console', 'console');
  const undo = async () => (await post('/api/inbox/undo-review', { token })).json();
  assert.deepEqual(await undo(), { restored: 1 });
  assert.equal(f.ledger.getApprovalCard(first)?.reviewed_at, null);
  assert.equal(f.ledger.getApprovalCard(second)?.answers_json, JSON.stringify(['暂缓']));
  await review([first]);
  assert.deepEqual(await undo(), { restored: 0 });
  assert.ok(f.ledger.getApprovalCard(first)?.reviewed_at);
});

test('the task listing preserves explicit acceptance and notify_owner handoff, including zero', async t => {
  const { f, get } = await consoleApp(t);
  for (const fields of [{ ownerAcceptRequired: true }, { onReady: 'notify_owner' as const }, {}]) {
    const task = f.ledger.createTask({ projectId: f.projectId, title: '交付', goal: '目标', ...fields }, USER);
    f.force("UPDATE task SET state = 'ready' WHERE id = ?", task.id);
    const { tasks } = await (await get('/api/tasks?top=1')).json() as { tasks: { id: string; owner_accept_required: number }[] };
    const row = tasks.find(row => row.id === task.id);
    assert.equal(row?.owner_accept_required, Object.keys(fields).length ? 1 : 0);
  }
});
