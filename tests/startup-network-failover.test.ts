// Guards the transient-network failover of a Worker round and the short sit-out that goes with it
// against: switching a Task whose round really did work, spending the one switch of a revision
// twice, treating an auth refusal or a used-up quota as a network hiccup, and letting one login's
// network sit-out idle the other logins of the same subscription.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SettleOptions, TaskRow } from '../service/ledger.ts';
import { TRANSIENT_REST_REASON } from '../service/ledger.ts';
import { content, fixture, RUN_LIMIT_MS, USER, type Fixture } from './helpers.ts';

const EPOCH = Date.parse('2026-01-01T12:00:00Z');
const MINUTE = 60_000;
const TIER = content('model="m"');
const NETWORK = { reason: 'fetch failed: connection reset by peer', toolCalls: 0 } as const;

// One Task with a second, distinct healthy login of the same pool: the switch has somewhere to go.
// The clock is the test's own, so a round's elapsed time and its login's sit-out are exact.
function switchable(t: TestContext) {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: EPOCH });
  f.ledger.putAccount({ id: 'a', executor: 'codex', tiers: { standard: TIER } }, USER, 'a-ref');
  f.ledger.putAccount({ id: 'b', executor: 'codex', tiers: { standard: TIER } }, USER, 'b-ref');
  f.ledger.setProjectLogins(f.projectId, ['a', 'b'], USER, 'selected');
  return f;
}

function queued(f: Fixture, title = 'work'): TaskRow {
  const task = f.ledger.createTask({ projectId: f.projectId, title, goal: title }, USER);
  f.ledger.queueTask(task.id, USER);
  return task;
}

function start(f: Fixture, task: TaskRow, login = 'a', failoverOf?: string) {
  return f.ledger.createRun(task.id, {
    login: f.ledger.getAccount(login)!, machine: f.login.machine, snapshot: { timeout_ms: RUN_LIMIT_MS },
    expectedRevision: task.revision, ...(failoverOf === undefined ? {} : { failoverOf }),
  }, USER);
}

const failoverOf = (f: Fixture, runId: string): Record<string, any> | undefined =>
  (JSON.parse(f.run(runId).error_json ?? '{}') as Record<string, any>).early_failover;

const restUntil = (f: Fixture, login: string): string | null => f.ledger.loginState(login).rest_until;

test('a round that lost the network with nothing produced switches to another login and sits that login out briefly', (t) => {
  const f = switchable(t);
  const task = queued(f);
  const run = start(f, task);
  t.mock.timers.setTime(EPOCH + 2 * MINUTE);
  f.ledger.settleRun(run.id, 1, null, NETWORK);

  const mark = failoverOf(f, run.id)!;
  assert.deepEqual(
    [f.task(task.id).state, mark.proof, mark.elapsed_ms, mark.from_login_uid, mark.pool_id],
    ['queued', 'startup_network_timeout', 2 * MINUTE, 'a', null],
  );
  assert.equal((JSON.parse(f.run(run.id).error_json!) as Record<string, unknown>).startup_network_retry, true, '一次切流已经用掉');
  // The short sit-out is the login's own; the peer the work was handed to is not resting at all.
  assert.equal(restUntil(f, 'a'), new Date(EPOCH + 4 * MINUTE).toISOString());
  assert.equal(restUntil(f, 'b'), null);
});

test('the same revision is switched only once, so a provider-wide outage cannot ping-pong a Task', (t) => {
  const f = switchable(t);
  const task = queued(f);
  const first = start(f, task);
  t.mock.timers.setTime(EPOCH + MINUTE);
  f.ledger.settleRun(first.id, 1, null, NETWORK);
  assert.equal(f.task(task.id).state, 'queued');

  const second = start(f, task, 'b', first.id);
  t.mock.timers.setTime(EPOCH + 2 * MINUTE);
  f.ledger.settleRun(second.id, 1, null, NETWORK);
  assert.equal(f.task(task.id).state, 'held');
  assert.equal(failoverOf(f, second.id), undefined);
  // The budget is what stopped it, not a missing backup: the reason is the executor's own words.
  assert.equal(f.task(task.id).reason, NETWORK.reason);
});

for (const [why, opts, at] of [
  ['a tool call was made', { reason: 'fetch failed', toolCalls: 1 }, EPOCH],
  ['the executor reported what it used', { reason: 'fetch failed', toolCalls: 0, usage: [{ model: 'm', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }] }, EPOCH],
  ['the round had something to say', { reason: 'fetch failed', toolCalls: 0, finalReply: '做到了这里' }, EPOCH],
  ['the round moved its source on', { reason: 'fetch failed', toolCalls: 0, sourceHead: { kind: 'repo', start: 'a'.repeat(40), head: 'b'.repeat(40) } }, EPOCH],
  ['it ran far past the startup window', NETWORK, EPOCH + 7 * MINUTE],
] as const) {
  test(`a network failure that is not provably empty does not switch: ${why}`, (t) => {
    const f = switchable(t);
    const task = queued(f);
    const run = start(f, task);
    t.mock.timers.setTime(at);
    f.ledger.settleRun(run.id, 1, null, opts as unknown as SettleOptions);
    assert.equal(f.task(task.id).state, 'held');
    assert.equal(failoverOf(f, run.id), undefined);
    assert.equal(restUntil(f, 'a'), null, '没有切流就不短歇');
  });
}

for (const [why, opts] of [
  ['a refused login', { kind: 'auth', reason: 'fetch failed', toolCalls: 0 }],
  ['a used-up quota', { kind: 'quota', reason: 'fetch failed', toolCalls: 0, quota: { message: '429' } }],
] as const) {
  test(`the network path never claims ${why}`, (t) => {
    const f = switchable(t);
    const task = queued(f);
    const run = start(f, task);
    t.mock.timers.setTime(EPOCH + MINUTE);
    f.ledger.settleRun(run.id, 1, null, opts as unknown as SettleOptions);
    assert.equal(failoverOf(f, run.id), undefined, 'auth 与 quota 有各自的收尾');
    assert.notEqual(f.ledger.loginState('a').rest_reason, TRANSIENT_REST_REASON, '不套用网络短冷却');
  });
}

test('a network failure with no other login to hand the work to stays held and says why', (t) => {
  const f = switchable(t);
  f.ledger.setProjectLogins(f.projectId, ['a'], USER, 'selected');
  const task = queued(f);
  const run = start(f, task);
  t.mock.timers.setTime(EPOCH + MINUTE);
  f.ledger.settleRun(run.id, 1, null, NETWORK);
  assert.equal(f.task(task.id).state, 'held');
  assert.equal(failoverOf(f, run.id), undefined);
  assert.match(f.task(task.id).reason!, /网络中断且同一算力池内没有可换用的合格登录/);
});

test('consecutive network rounds lengthen the login\'s sit-out to a ceiling, and a round that goes through clears the streak', (t) => {
  const f = switchable(t);
  const ladder = [2, 4, 8, 10, 10];
  let at = EPOCH;
  for (const [index, minutes] of ladder.entries()) {
    t.mock.timers.setTime(at);
    const task = queued(f, `work ${index}`);
    const run = start(f, task);
    const ended = at + MINUTE;
    t.mock.timers.setTime(ended);
    f.ledger.settleRun(run.id, 1, null, NETWORK);
    assert.equal(restUntil(f, 'a'), new Date(ended + minutes * MINUTE).toISOString(), `第 ${index + 1} 次的短冷却`);
    assert.equal(restUntil(f, 'b'), null, '同一订阅的其他登录不受牵连');
    // Past this login's sit-out: the next round is a fresh try of the same login.
    at = ended + minutes * MINUTE + 1;
  }
  assert.equal(f.ledger.loginState('a').rest_streak, ladder.length);

  t.mock.timers.setTime(at);
  const good = queued(f, 'good');
  const run = start(f, good);
  t.mock.timers.setTime(at + MINUTE);
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok' });
  assert.equal(f.task(good.id).state, 'ready');
  assert.equal(f.ledger.loginState('a').rest_streak, 0);
});
