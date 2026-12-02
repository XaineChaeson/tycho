import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productStale, type Product } from '../service/review.ts';
import { resolveTier, TIER_IDS } from '../shared/tiers.ts';
import type { ReviewOf } from '../shared/review.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const AT = '2026-10-01T00:00:00.000Z';
test('only canonical tiers resolve; light can use standard content', () => {
  assert.deepEqual(TIER_IDS, ['light', 'standard']);
  const value = { kind: 'content', text: '' };
  const login = { tiers: { standard: value } };
  for (const retired of ['operate', 'execute', 'decide', 'constructor', '__proto__']) {
    assert.equal(resolveTier(retired, login), undefined);
  }
  assert.deepEqual(resolveTier('light', login), { from: 'standard', value });
  assert.equal(resolveTier('standard', { tiers: { light: value } }), undefined);
});

test('the review binds the material and its revision', () => {
  const binding: ReviewOf = { task_id: 't', run_id: 'r', revision: 1, title: 'Title', goal: 'Goal',
    scope: null, acceptance: null, files: [], writers: [], at: AT };
  const product: Product = { runId: 'r', revision: 1, files: [], needsReview: true, reviewed: null, pinned: null };
  assert.equal(productStale(binding, product), null);
  assert.match(productStale(binding, { ...product, revision: 2 })!, /修订/);
  assert.match(productStale(binding, { ...product, files: [{ name: 'proof.txt', bytes: 0, sha256: 'changed' }] })!, /文件/);
});

test('dispatch updates reject stale versions and retired tiers; project preferences take precedence', async (t) => {
  const { f, send } = await consoleApp(t);
  const global = '/api/dispatch/slots';
  const project = '/api/projects/' + f.projectId;
  const primary = { p1: ['t1'], p2: [], off: [] };
  const off = { p1: [], p2: [], off: ['t1'] };
  const before = f.ledger.dispatchConfigVersion(null);
  const projectVersion = f.ledger.dispatchConfigVersion(f.projectId);
  assert.equal((await send('PUT', global, { tier: 'execute', ...off })).status, 400);
  assert.equal((await send('PUT', global, { tier: 'standard', ...off, config_version: before })).status, 200);
  assert.equal((await send('PUT', global, { tier: 'light', ...primary, config_version: before })).status, 409);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', f.projectId).slots, off);
  assert.equal((await send('PUT', project, { dispatch_slots: { standard: primary }, dispatch_config_version: projectVersion })).status, 409);
  assert.equal((await send('PUT', project, { dispatch_slots: { standard: primary } })).status, 200);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', f.projectId).slots, primary);
  assert.deepEqual(f.ledger.dispatchSlots()?.standard, off);
});

test('accounts use one tier dictionary and protect concurrent edits and in-flight snapshots', async (t) => {
  const { f, send } = await consoleApp(t);
  const endpoint = '/api/accounts/t1';
  const current = f.ledger.loginConfigVersion('t1');
  const light = { kind: 'content', text: '' };
  const edit = (tiers: Record<string, unknown>, config_version?: string) =>
    send('PUT', endpoint, { name: 't1', executor: 'claude', tiers, config_version });
  assert.equal((await edit({ light }, current)).status, 200);
  assert.equal((await edit({ standard: light }, current)).status, 409);
  const before = f.ledger.getAccount('t1')!;
  assert.deepEqual(before.tiers.light, light);
  const task = f.ledger.createTask({ projectId: f.projectId, title: '任务', goal: '目标', loginId: 't1' }, USER);
  f.ledger.queueTask(task.id, USER);
  const run = f.ledger.createRun(task.id, { ...f.login, login: before }, USER);
  f.ledger.markRunRunning(run.id, { sessionRef: 'in-flight' });
  const snapshot = f.run(run.id).snapshot_json;
  const standard = { kind: 'content', text: '{"model":"new"}' };
  assert.equal((await edit({ standard })).status, 200);
  assert.deepEqual({ ...f.ledger.getAccount('t1')!.tiers }, { ...before.tiers, standard });
  assert.deepEqual([f.run(run.id).state, f.run(run.id).session_ref, f.run(run.id).snapshot_json], ['running', 'in-flight', snapshot]);
});

test('authenticated independent-review intent applies only to its message', async (t) => {
  const { f, post } = await consoleApp(t);
  const result = await post('/api/messages', { text: 'Review the report', project_id: f.projectId,
    task_intent: { independent_review: true, review_focus: 'Evidence', owner_accept_required: true } });
  assert.equal(result.status, 201);
  const { id } = await result.json() as { id: string };
  const fields = { projectId: f.projectId, title: 'Task', goal: 'Goal' };
  const task = f.ledger.createTask(fields, { actor: 'router', messageId: id });
  assert.deepEqual([task.independent_review, task.review_focus, task.owner_accept_required], [1, 'Evidence', 1]);
  const other = f.ledger.createTask(fields, { actor: 'router' });
  assert.deepEqual([other.independent_review, other.review_focus, other.owner_accept_required], [0, null, 0]);
});

test('review updates require the current revision', async (t) => {
  const { f, send } = await consoleApp(t);
  const task = f.newTask();
  const path = `/api/tasks/${task.id}/dispatch`;
  assert.equal((await send('PUT', path, { independent_review: true })).status, 400);
  assert.equal((await send('PUT', path, { independent_review: true, expected_revision: task.revision })).status, 200);
  assert.equal((await send('PUT', path, { independent_review: false, expected_revision: task.revision })).status, 409);
  assert.equal(f.ledger.getTask(task.id).independent_review, 1);
});

test('lead tiers use the same value on creation, read and update', async (t) => {
  const { f, send, get } = await consoleApp(t);
  const path = `/api/projects/${f.projectId}/leads`;
  const result = await send('POST', path, { name: 'Lead', charter: 'Check work', router_tier: 'standard' });
  assert.equal(result.status, 201);
  const { lead } = await result.json() as { lead: { id: string; router_tier: string } };
  assert.equal(lead.router_tier, 'standard');
  assert.equal((await send('PUT', `${path}/${lead.id}`, { router_tier: 'light' })).status, 200);
  const current = await (await get(path)).json() as { leads: { id: string; router_tier: string }[] };
  assert.equal(current.leads.find(each => each.id === lead.id)?.router_tier, 'light');
});

test('lead polls aggregate elapsed time by project, minute and outcome', (t) => {
  const f = fixture(t);
  const minute = Date.parse(AT);
  const other = f.ledger.createProject({ name: 'Other' }, USER);
  assert.throws(() => f.ledger.recordLeadPoll(f.projectId, minute + 1, 'running', 12), /采样无效/);
  assert.throws(() => f.ledger.recordLeadPoll(f.projectId, minute, 'running', -1), /采样无效/);
  assert.throws(() => f.ledger.recordLeadPoll(f.projectId, minute, 'preflight_disconnected', 1), /采样无效/);
  assert.equal(f.count('perf_lead_poll'), 0);
  assert.equal(f.peek("SELECT * FROM setting WHERE key = 'perf_lead_poll_since'").length, 0);
  f.ledger.recordLeadPoll(f.projectId, minute, 'running', 12);
  f.ledger.recordLeadPoll(f.projectId, minute, 'running', 18);
  f.ledger.recordLeadPoll(f.projectId, minute, 'preflight_disconnected', 0);
  f.ledger.recordLeadPoll(f.projectId, minute + 60_000, 'running', 14);
  f.ledger.recordLeadPoll(other, minute, 'running', 16);
  const buckets = f.peek('SELECT minute_ms, outcome, n, total_ms FROM perf_lead_poll WHERE project_id = ? ORDER BY minute_ms, outcome', f.projectId);
  assert.deepEqual(buckets.map(row => Object.values(row as object)), [
    [minute, 'preflight_disconnected', 1, 0], [minute, 'running', 2, 30], [minute + 60_000, 'running', 1, 14],
  ]);
  assert.equal(f.count('perf_lead_poll'), 4);
  assert.equal(f.peek("SELECT * FROM setting WHERE key = 'perf_lead_poll_since'").length, 1);
});
