import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, USER } from './helpers.ts';

test('a task has a stored standard budget and independent review is opt-in', t => {
  const f = fixture(t);
  const ordinary = f.newTask();
  assert.equal(ordinary.tier, 'standard');
  assert.equal(ordinary.independent_review, 0);
  assert.equal(ordinary.review_focus, null);
  const opted = f.ledger.createTask({
    projectId: f.projectId, title: 'Research', goal: 'Compare the methods',
    independentReview: true, reviewFocus: 'Check the evidence', tier: 'light',
  }, USER);
  assert.equal(opted.independent_review, 1);
  assert.equal(opted.review_focus, 'Check the evidence');
  assert.equal(opted.tier, 'light');
  const changed = f.ledger.updateTask(opted.id, {
    independentReview: false, reviewFocus: null, expectedRevision: opted.revision,
  }, { actor: 'console' });
  assert.equal(changed.independent_review, 0);
  assert.equal(changed.review_focus, null);
  assert.equal(changed.tier, 'light');
});

test('a prepared snapshot cannot start after the task revision and tier change', t => {
  const f = fixture(t);
  const task = f.queuedTask();
  f.ledger.updateTask(task.id, { tier: 'light' }, USER);
  assert.throws(() => f.ledger.createRun(task.id, f.login, USER), /快照|修订|档位/);
  assert.equal(f.task(task.id).state, 'queued');
  assert.equal(f.count('run'), 0);
});
