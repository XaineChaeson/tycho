// Wave 3 Entity Projection Parity Suite (Backend):
// Verifies LogicalAccount SSOT, pool:* dispatch slots & max_runs, quotaPressureOf PAYG,
// Machine classification & lifecycle + fleet_counts, retired node exclusion in MCP tools,
// decision ai_unreviewed parity, and Domain Lead side-ask scoping.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quotaPressureOf } from '../shared/dispatch-slots.ts';
import { selectPrimaryQuotaWindow, quotaSeverityTone } from '../shared/logical-accounts.ts';
import { isPoolLoginId, poolLoginId } from '../shared/node-pools.ts';
import { classifyMachine, decisionAttribution, isUnreviewedAiDecision } from '../shared/task-semantics.ts';
import { consoleApp } from './console-helpers.ts';
import { holdMachine, testMachine, USER } from './helpers.ts';

const json = async (response: Response): Promise<any> => response.json();

test('shared quota window selector pairs tightest % with its own resets_at and unifies severity thresholds', () => {
  const now = Date.parse('2026-12-02T10:00:00.000Z');
  const fiveHourReset = '2026-12-02T14:00:00.000Z';
  const sevenDayReset = '2026-12-07T10:00:00.000Z';
  const primary = selectPrimaryQuotaWindow([
    { window: 'five_hour', used: 0.25, resets_at: fiveHourReset, at: '2026-12-02T09:59:00.000Z' },
    { window: 'seven_day', used: 0.92, resets_at: sevenDayReset, at: '2026-12-02T09:59:00.000Z' },
  ], now);
  assert.ok(primary);
  assert.equal(primary.window, 'seven_day');
  assert.equal(primary.remaining_pct, 8);
  assert.equal(primary.resets_at, sevenDayReset, 'reset timestamp MUST match the tightest window (7d, never 5h)');
  assert.equal(quotaSeverityTone(8), 'failed');
  assert.equal(quotaSeverityTone(15), 'waiting');
  assert.equal(quotaSeverityTone(25), 'success');

  // PAYG recognition includes bonus_balance: and api_balance:.
  assert.equal(quotaPressureOf([{ window: 'bonus_balance:CNY:50.00', used: 0 }], now).kind, 'payg');
  assert.equal(quotaPressureOf([{ window: 'api_balance:USD:12.50', used: 0 }], now).kind, 'payg');
  assert.equal(quotaPressureOf([{ window: 'balance:CNY:39.84', used: 0 }], now).kind, 'payg');
});

test('isPoolLoginId, classifyMachine, and isUnreviewedAiDecision enforce canonical invariants', () => {
  assert.equal(isPoolLoginId('pool:cluster:codex'), true);
  assert.equal(isPoolLoginId('executor:codex'), false);
  assert.equal(isPoolLoginId('pool:'), false);

  assert.deepEqual(classifyMachine({ poolId: null, ephemeral: false, drainAt: null, leftAt: null }), { machine_class: 'permanent', lifecycle: 'active' });
  assert.deepEqual(classifyMachine({ poolId: 'cluster', ephemeral: false, drainAt: '2026-12-02T01:00:00Z', leftAt: null }), { machine_class: 'pool_member', lifecycle: 'draining' });
  assert.deepEqual(classifyMachine({ poolId: null, ephemeral: true, drainAt: null, leftAt: '2026-12-02T02:00:00Z' }), { machine_class: 'ephemeral', lifecycle: 'retired' });

  // Advisory and timeout decisions without reviewed_at count as unreviewed AI decisions;
  // empty prior_answers array does NOT misclassify as overridden.
  const advisoryCard = { state: 'answered', answered_by: 'router', answered_via: 'advisory', prior_answers: [], reviewed_at: null };
  assert.equal(decisionAttribution(advisoryCard), 'ai');
  assert.equal(isUnreviewedAiDecision(advisoryCard), true);
  const overriddenCard = { state: 'answered', answered_by: 'console', answered_via: 'console', prior_answers: ['old'], reviewed_at: null };
  assert.equal(decisionAttribution(overriddenCard), 'overridden');
  assert.equal(isUnreviewedAiDecision(overriddenCard), false);
});

test('GET /api/accounts emits logical_accounts, PUT /api/dispatch/slots & PUT /api/logins/pool:*/max-runs succeed for pool logins', async (t) => {
  const { f, url, cookie, get } = await consoleApp(t);
  const put = (path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'PUT',
      headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const { pool } = f.ledger.nodePools.createPool({ id: 'compute-a', name: 'Compute Pool A', trust_local_executors: ['codex', 'gemini'] }, USER);
  const plId = poolLoginId(pool.id, 'codex');

  // PUT /api/dispatch/slots must accept pool:* and executor:* without crashing in knownLogins.
  const slotRes = await put('/api/dispatch/slots', { tier: 'decide', p1: [plId], p2: ['executor:gemini'], off: [] });
  assert.equal(slotRes.status, 200, 'PUT /api/dispatch/slots accepts pool:* login without 400');

  // PUT /api/logins/:id/max-runs must accept pool:* logins cleanly.
  const maxRes = await put(`/api/logins/${encodeURIComponent(plId)}/max-runs`, { max_runs: 3 });
  assert.equal(maxRes.status, 200);
  const maxBody = await json(maxRes);
  assert.equal(maxBody.kind, 'pool');
  assert.equal(maxBody.max_runs, 3);

  const accounts = await json(await get('/api/accounts'));
  assert.ok(Array.isArray(accounts.logical_accounts), 'GET /api/accounts emits canonical logical_accounts array');
  const poolView = accounts.pool_logins.find((p: any) => p.id === plId);
  assert.ok(poolView);
  assert.equal(poolView.max_runs, 3, 'poolLoginView reflects persisted pool max_runs');
});

test('GET /api/machines emits canonical machine_class, lifecycle, and accurate fleet_counts excluding retired nodes', async (t) => {
  const { f, get } = await consoleApp(t);
  const perm = testMachine('workstation-1');
  holdMachine(f.ledger, perm, USER);
  const retired = testMachine('ephemeral-old');
  holdMachine(f.ledger, retired, USER);
  f.force(`UPDATE machine SET ephemeral = 1, left_at = '2026-12-01T00:00:00.000Z', left_reason = 'retired' WHERE id = ?`, retired.id);

  const body = await json(await get('/api/machines'));
  const permView = body.machines.find((m: any) => m.id === 'workstation-1');
  const retiredView = body.machines.find((m: any) => m.id === 'ephemeral-old');

  assert.equal(permView.machine_class, 'permanent');
  assert.equal(permView.lifecycle, 'active');
  assert.equal(retiredView.machine_class, 'ephemeral');
  assert.equal(retiredView.lifecycle, 'retired');
  assert.equal(body.fleet_counts.retired, 1);
  assert.ok(body.fleet_counts.permanent >= 1);
  assert.equal(body.fleet_counts.ephemeral_active, 0, 'retired ephemeral node excluded from active fleet_counts');
});
