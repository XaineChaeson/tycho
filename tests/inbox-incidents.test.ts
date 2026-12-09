// Guards against counting resolved breakers or losing old admissions when the live queue clears.
import './guard.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, USER } from './helpers.ts';

test('clearing one of two open circuits moves only that incident to history', t => {
  const { ledger, projectId } = fixture(t);
  const scope = { agentId: 'service', origin: 'internal', budgetKey: 'service' } as const;
  const trip = (budgetKey: string = scope.budgetKey) => {
    for (let i = 0; i < 5; i++) {
      ledger.policy.settleEffect({ scope: { ...scope, budgetKey }, end: { kind: 'technical_failure', reason: 'executor_crash' } });
    }
  };
  trip();
  const [first] = ledger.inboxIncidents(true);
  assert.equal(first?.label, 'inbox.triage.consecutiveFailures');
  trip('another-budget');
  ledger.policy.clearBreaker(scope, USER);
  const [second] = ledger.inboxIncidents(true);
  assert.ok(second && first && second.id !== first.id);
  ledger.recordDeviceLoginDecision(false, { device: 'Test browser', entry: 'inside' }, USER);
  const task = ledger.createTask({ projectId, title: 'Source data', goal: 'Inspect source data' }, USER);
  ledger.abandonTask(task.id, 'Owner cancelled', { actor: 'console' });
  const history = ledger.inboxIncidents(false);
  assert.ok(history.some(item => item.kind === 'delivery' && item.title === task.title && item.note === 'Owner cancelled'));
  assert.ok(history.some(item => item.id === first.id && !item.active));
  assert.ok(history.some(item => item.title === 'Test browser' && item.label === 'inbox.triage.deviceRejected'));
  assert.ok(!history.some(item => item.id === second.id));
});
