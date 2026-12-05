// Guards against granting acceptance on a stale or unapproved product, or spending failover twice.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { content, DONE, fixture, RUN_LIMIT_MS, USER, type Fixture } from './helpers.ts';

const EPOCH = Date.parse('2026-01-01T12:00:00Z');
const PASS = { status: 'done', summary: 'pass', verdict: { result: 'pass', summary: 'verified' } };
const acceptances = (f: Fixture, taskId: string) =>
  f.peek<{ detail_json: string }>("SELECT detail_json FROM change WHERE action = 'task.accept' AND task_id = ?", taskId)
    .map(({ detail_json }) => JSON.parse(detail_json));

function preparedReview(f: Fixture) {
  const task = f.newTask({ independentReview: true });
  f.ledger.queueTask(task.id, USER);
  const run = f.ledger.createRun(task.id, f.login, USER);
  f.ledger.markRunRunning(run.id);
  f.ledger.settleRun(run.id, 0, DONE);
  const registration = f.ledger.registerArtifacts(run.id, []);
  f.ledger.putAccount({
    id: 'review-codex', name: 'review-codex', executor: 'codex', tiers: { standard: content('model="m"') },
  }, USER, 'review-ref');
  const review = f.ledger.createTask({
    projectId: f.projectId, title: 'review', goal: 'review', acceptance: 'verdict',
    reviewOf: { taskId: task.id, runId: run.id, revision: task.revision, registration },
  }, USER);
  f.ledger.queueTask(review.id, USER);
  const reviewRun = f.ledger.createRun(review.id, {
    login: f.ledger.getAccount('review-codex')!, machine: f.login.machine, snapshot: { timeout_ms: RUN_LIMIT_MS },
    expectedRevision: review.revision,
  }, USER);
  return { task, run, review, reviewRun };
}

test('a current review pass accepts in the settlement transaction, once', (t) => {
  const f = fixture(t);
  const { task, run, reviewRun } = preparedReview(f);
  f.ledger.settleRun(reviewRun.id, 0, PASS);
  assert.equal(f.task(task.id).state, 'done');
  f.ledger.settleRun(reviewRun.id, 0, PASS);
  const [acceptance, ...duplicates] = acceptances(f, task.id);
  assert.deepEqual(duplicates, []);
  assert.equal(acceptance.origin, 'host_auto');
  assert.equal(acceptance.product_run_id, run.id);
  assert.equal(acceptance.review_run_id, reviewRun.id);
});

for (const veto of ['revoked grant', 'owner flag', 'notify owner', 'paused', 'archived', 'pending input', 'conflict', 'new files'] as const) {
  test(`review still settles with ${veto} but cannot accept`, (t) => {
    const f = fixture(t);
    const { task, run, review, reviewRun } = preparedReview(f);
    switch (veto) {
      case 'revoked grant': f.ledger.setProjectGrants(f.projectId, [], USER); break;
      case 'owner flag': f.force('UPDATE task SET owner_accept_required = 1 WHERE id = ?', task.id); break;
      case 'notify owner': f.force("UPDATE change SET detail_json = json_set(detail_json, '$.on_ready', 'notify_owner') WHERE action = 'task.create' AND task_id = ?", task.id); break;
      case 'paused': f.force("UPDATE project SET paused_at = '2026-01-01' WHERE id = ?", f.projectId); break;
      case 'archived': f.force("UPDATE task SET thread_archived_at = '2026-01-01' WHERE id = ?", task.id); break;
      case 'pending input': f.ledger.addInput(task.id, 'more work', USER); f.force("UPDATE task SET state = 'ready' WHERE id = ?", task.id); break;
      case 'conflict': {
        const rejected = f.ledger.createTask({
          projectId: f.projectId, title: 'other review', goal: 'review', acceptance: 'verdict',
          reviewOf: { taskId: task.id, runId: run.id, revision: task.revision, registration: f.ledger.artifactsOfRun(run.id)!.registration!.id },
        }, USER);
        f.force('UPDATE task SET verdict_json = ? WHERE id = ?', JSON.stringify({ result: 'reject', current: true }), rejected.id);
        break;
      }
      case 'new files': f.ledger.registerArtifacts(run.id, [{ name: 'different', bytes: 1, sha256: 'b'.repeat(64) }]); break;
    }
    f.ledger.settleRun(reviewRun.id, 0, PASS);
    assert.equal(f.task(review.id).state, 'done');
    assert.equal(f.task(task.id).state, 'ready');
    assert.deepEqual(acceptances(f, task.id), []);
  });
}

for (const mode of ['inherit', 'empty', 'explicit', 'retired'] as const) {
  test(`Host acceptance honors the current lead's ${mode} grant`, (t) => {
    const f = fixture(t);
    const { task, reviewRun } = preparedReview(f);
    const lead = f.ledger.createLead(f.projectId, { name: 'domain', charter: 'Review products',
      ...(mode === 'inherit' ? {} : { grants_override: mode === 'empty' ? [] : ['accept'] }) }, USER);
    f.force('UPDATE task SET lead_id = ? WHERE id = ?', lead.id, task.id);
    if (mode === 'explicit') f.ledger.setProjectGrants(f.projectId, [], USER);
    if (mode === 'retired') f.force("UPDATE project_lead SET state = 'retired' WHERE id = ?", lead.id);
    f.ledger.settleRun(reviewRun.id, 0, PASS);
    if (mode === 'inherit' || mode === 'explicit') {
      assert.equal(f.task(task.id).state, 'done');
      assert.deepEqual(acceptances(f, task.id)[0].authorization, { project_id: f.projectId, lead_id: lead.id });
    } else {
      assert.equal(f.task(task.id).state, 'ready');
    }
  });
}

test('a write failure after auto-accept rolls back the verdict, the product state and the acceptance', (t) => {
  let fail = false;
  const f = fixture(t, { testHooks: { beforeCommit: (actions) => {
    if (fail && actions.includes('task.accept')) throw new Error('commit failed');
  } } });
  const { task, review, reviewRun } = preparedReview(f);
  fail = true;
  assert.throws(() => f.ledger.settleRun(reviewRun.id, 0, PASS), /commit failed/);
  assert.equal(f.task(task.id).state, 'ready');
  assert.equal(f.task(review.id).verdict_json, null);
  assert.notEqual(f.run(reviewRun.id).state, 'ended');
  assert.deepEqual(acceptances(f, task.id), []);
  fail = false;
  f.ledger.settleRun(reviewRun.id, 0, PASS);
  assert.equal(f.task(task.id).state, 'done');
  assert.equal(acceptances(f, task.id).length, 1);
  assert.deepEqual(f.peek("SELECT 1 FROM push WHERE kind = 'work_ready'"), []);
});

for (const scenario of ['59999', '60000', 'negative', 'dirty', 'network text', 'network work', 'alias', 'pinned', 'legacy budget'] as const) {
  test(`early failover requires proof, distinct backup and unspent budget (${scenario})`, (t) => {
    const f = fixture(t);
    const clock = t.mock.timers;
    clock.enable({ apis: ['Date'], now: EPOCH });
    const tier = content('model="m"');
    f.ledger.putAccount({ id: 'a', executor: 'codex', tiers: { standard: tier } }, USER, 'a-ref');
    f.ledger.putAccount({ id: 'b', executor: 'codex', tiers: { standard: tier } }, USER, scenario === 'alias' ? 'a-ref' : 'b-ref');
    f.ledger.setProjectLogins(f.projectId, ['a', 'b'], USER, 'selected');
    const task = f.ledger.createTask({
      projectId: f.projectId, title: 'work', goal: 'work', ...(scenario === 'pinned' ? { loginId: 'a' } : {}),
    }, USER);
    f.ledger.queueTask(task.id, USER);
    const runFields = { login: f.ledger.getAccount('a')!, machine: f.login.machine, snapshot: { timeout_ms: RUN_LIMIT_MS }, expectedRevision: task.revision };
    if (scenario === 'legacy budget') {
      const prior = f.ledger.createRun(task.id, runFields, USER);
      f.ledger.settleRun(prior.id, 1, null, { reason: 'EOF' });
      f.force('UPDATE run SET error_json = ? WHERE id = ?', JSON.stringify({ startup_network_retry: true }), prior.id);
      f.ledger.resumeTask(task.id, USER);
    }
    const run = f.ledger.createRun(task.id, runFields, USER);
    clock.setTime(EPOCH + (scenario === '60000' ? 60_000 : scenario === 'negative' ? -1 : 59_999));
    // The two ways a round can prove it produced nothing and failed on the provider's link: the
    // machine's own "no Worker ran", and a network ending with zero tool calls. `network work` is
    // the same ending with real output behind it, which is not proof of anything.
    f.ledger.settleRun(run.id, 1, null, scenario === 'network text' || scenario === 'network work'
      ? { reason: 'fetch failed: EOF', toolCalls: scenario === 'network work' ? 3 : 0 }
      : {
          workerNotStarted: 'spawn failed',
          ...(scenario === 'dirty' ? { sourceHead: { kind: 'repo', start: 'a'.repeat(40), head: 'b'.repeat(40) } as const } : {}),
        });
    const mark = JSON.parse(f.run(run.id).error_json!).early_failover;
    const switched = scenario === '59999' || scenario === 'network text';
    assert.equal(f.task(task.id).state, switched ? 'queued' : 'held');
    assert.equal(mark?.proof, switched ? (scenario === 'network text' ? 'startup_network_timeout' : 'worker_not_started') : undefined);
    assert.equal(mark?.elapsed_ms, switched ? 59_999 : undefined);
    if (!switched) return;
    assert.deepEqual(f.open().earlyFailoverPlacement(f.task(task.id)), { runId: run.id, poolId: null, loginIds: ['b'] });
    assert.throws(() => f.ledger.createRun(task.id, { ...runFields, failoverOf: run.id }, USER), /候选登录/);
    const next = f.ledger.createRun(task.id, { ...runFields, login: f.ledger.getAccount('b')!, failoverOf: run.id }, USER);
    assert.equal(JSON.parse(next.snapshot_json).early_failover_of, run.id);
    assert.equal(f.open().earlyFailoverPlacement(f.task(task.id)), undefined);
  });
}
