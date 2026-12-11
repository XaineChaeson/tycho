// Guards the one place that decides whether a failed Router turn is put back
// (service/router-retries.ts): a lost link is tried again up to the ladder's length, a request the
// provider refused itself exactly once and at once, and neither of them where the turn had already
// admitted a tool call or committed anything at all — those are the owner's to settle, never to run
// a second time.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  createRouterRetries,
  REQUEST_REJECTED_REASON,
  TRANSIENT_RETRY_REASON,
  type RouterRetryKind,
} from '../service/router-retries.ts';
import { fixture } from './helpers.ts';

function harness(t: Parameters<typeof fixture>[0], delays: readonly number[] = [10, 20]) {
  const f = fixture(t);
  const logs: string[] = [];
  const closed: string[] = [];
  const waited: number[] = [];
  const retries = createRouterRetries({
    ledger: f.ledger,
    publish: () => {},
    log: (line) => logs.push(line),
    delays: () => delays,
  });
  // A turn the Host has taken: `requeueMessage` puts back what is being processed, and nothing
  // else, so each try between the ladder's rungs starts by taking it again.
  f.ledger.receiveMessage({ channel: 'console', externalId: randomUUID(), actor: 'user', text: '一条', projectId: f.projectId });
  const segment = f.ledger.ensureSegment(f.projectId);
  const row = f.ledger.takeNextTurn(f.projectId, segment.id)!.message;
  const retake = (): void => { f.ledger.takeNextTurn(f.projectId, segment.id); };
  const plan = (kind: RouterRetryKind, admitted = 0): boolean => retries.plan({
    headId: row.id,
    messageIds: [row.id],
    admitted,
    kind,
    closeContext: () => closed.push(row.id),
    retry: (delayMs) => waited.push(delayMs),
  });
  return {
    f,
    retries,
    row,
    plan,
    retake,
    logs,
    closed,
    waited,
    state: () => f.ledger.getMessage(row.id).state,
    requeues: () => f.peek(`SELECT 1 FROM change WHERE action = 'message.requeue'`).length,
  };
}

test('a lost link is tried again up to the ladder, and never past it', (t) => {
  const { retries, row, plan, retake, waited, logs, closed, state, requeues } = harness(t);
  assert.equal(plan('transient'), true, '第一次放回');
  assert.equal(state(), 'received', '放回队列，等下一次');
  retake();
  assert.equal(plan('transient'), true, '第二次放回');
  retake();
  assert.equal(plan('transient'), false, '阶梯只有两级，用完了');
  assert.deepEqual(waited, [10, 20], '每一级等自己的时间');
  assert.equal(retries.tried(row.id), 2, '试过的次数记在这条消息上');
  assert.equal(state(), 'processing', '用完之后消息留在这一轮，由主人处置');
  assert.equal(requeues(), 2);
  assert.equal(closed.length, 2, '每一次重试都把坏上下文带上');
  assert.ok(logs.every((line) => line.includes('瞬态网络中断')));
});

test('a request the provider refused is tried exactly once, at once, in a fresh session', (t) => {
  const { retries, row, plan, retake, logs, closed, waited, requeues, state } = harness(t);
  assert.equal(plan('rejected'), true, '放回一次');
  assert.equal(state(), 'received');
  assert.equal(plan('rejected'), false, '第二次拒绝不再重放：那已经是在说请求本身有问题');
  assert.deepEqual(waited, [0], '被拒绝的请求立刻换新会话，不等退避');
  assert.equal(retries.tried(row.id), 1, '一次就算用掉了');
  assert.equal(requeues(), 1);
  assert.equal(closed.length, 1);
  assert.ok(logs.some((line) => line.includes('被上游拒绝')));

  // The count is the message's, across both kinds: the refused try spent one rung, so a link that
  // breaks in the fresh session gets the ladder's remaining rungs and no more.
  retake();
  assert.equal(plan('transient'), true, '坏链接还能用剩下的那一级');
  assert.equal(plan('transient'), false, '只剩一级，用完了');
  assert.deepEqual(waited, [0, 20]);
});

test('a turn that admitted a tool call or committed something is never put back', (t) => {
  const { f, row, plan, closed, waited, requeues, state } = harness(t);
  assert.equal(plan('rejected', 1), false, '有已收单的工具调用，绝不重放');
  assert.equal(plan('transient', 1), false);
  assert.deepEqual(closed, [], '计划不接管时不动上下文，那是调用方的决定');
  assert.deepEqual(waited, []);
  assert.equal(state(), 'processing');

  // What a turn committed is what hangs on it: a reply of its own is not an operation, anything
  // else is.
  f.ledger.createTask({ projectId: f.projectId, title: '已经建好的任务', goal: '目标' }, { actor: 'router', messageId: row.id });
  assert.equal(plan('rejected'), false, '有副作用的回合绝不自动重放');
  assert.equal(plan('transient'), false);
  assert.equal(requeues(), 0);
  assert.deepEqual(closed, []);
});

test('forget clears a settled turn’s count so the next failure starts over', (t) => {
  const { retries, row, plan, retake } = harness(t);
  assert.equal(plan('rejected'), true);
  assert.equal(retries.tried(row.id), 1);
  retries.forget({ message: row, attached: [] });
  assert.equal(retries.tried(row.id), 0);
  retake();
  assert.equal(plan('rejected'), true, '上一条已经收尾，这一条重新算');
});

test('the retry reasons are the ones the owner is shown', () => {
  assert.match(TRANSIENT_RETRY_REASON, /临时中断/);
  assert.match(REQUEST_REJECTED_REASON, /上游拒绝了这次请求/);
});

test('a quota transfer cannot replay a committed action or lose its budget on restart', t => {
  const { f, plan, row, retake, retries } = harness(t);
  assert.equal(plan('quota', 1), false);
  assert.equal(plan('quota'), true);
  retries.forget({ message: row, attached: [] });
  retake();
  assert.equal(plan('quota'), false);
  assert.ok(f.open().quotaRetryUsed(row.id));
  const other = harness(t);
  other.f.ledger.createTask({ projectId: other.f.projectId, title: '已经建好', goal: 'test' },
    { actor: 'router', messageId: other.row.id });
  assert.equal(other.plan('quota'), false);
});
