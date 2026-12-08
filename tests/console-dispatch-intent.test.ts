// Guards the Console → message → create_task contract: a preference can be lost in transit,
// drift when its preset changes, or leak from another turn, project, or lead.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MESSAGE_REQUEST_HEADER } from '../shared/contracts/messages.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import { DISPATCH_PRESETS_KEY } from '../service/settings.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { DONE, fixture, USER } from './helpers.ts';

async function setup(t: TestContext) {
  const f = fixture(t);
  let turn: { projectId: string; leadId?: string; messageId: string; messageIds: string[] };
  const app = await consoleApp(t, { f, session: {
    admitTool: () => ({ ...turn, origin: 'owner', recheck: () => undefined, done: () => {} }),
  } });
  app.settings.set(DISPATCH_PRESETS_KEY, { quick: { tier: 'light', prefer_executor: 'codex' } }, USER);
  const text = '请核对交付。';
  const say = async (intent?: Record<string, unknown>, scope?: { project_id?: string; lead_id?: string }) => {
    const response = await app.post('/api/messages', {
      project_id: f.projectId, text, ...scope, ...(intent ? { task_intent: intent } : {}),
    });
    assert.equal(response.status, 201);
    const { id } = await response.json() as { id: string };
    assert.equal(f.ledger.getMessage(id).text, text);
    return id;
  };
  const call = async (messageIds: string[], name: string, args: Record<string, unknown>, leadId?: string) => {
    turn = { projectId: f.projectId, leadId, messageId: messageIds[0]!, messageIds };
    const response = await app.post('/tools/call', { name, arguments: args }, { Authorization: `Bearer ${TOOL_TOKEN}` });
    assert.equal(response.status, 200);
    const result = await response.json() as { isError?: boolean; content: { text: string }[] };
    assert.ok(!result.isError, result.content[0]?.text);
  };
  let serial = 0;
  const create = async (messageIds: string[], args: Record<string, unknown> = {}, leadId?: string) => {
    const title = '任务 ' + ++serial;
    await call(messageIds, 'create_task', { title, goal: '核对', acceptance: '列出结果', ...args }, leadId);
    const task = f.ledger.listTasks({ projectId: f.projectId }).find(row => row.title === title);
    assert.ok(task);
    return task;
  };
  return { app, f, say, create, call };
}

test('the authenticated owner selection reaches the created task alongside existing review requirements', async t => {
  const { f, app, say, create } = await setup(t);
  const id = await say({ preset: 'quick', prefer_executor: 'dsh', independent_review: true,
    review_focus: '检查证据', owner_accept_required: true });
  const task = await create([id], { tier: 'standard', prefer_executor: 'claude', independent_review: false });
  assert.deepEqual([task.tier, parseTaskPrefer(task.prefer_json)?.executor, task.independent_review,
    task.review_focus, task.owner_accept_required], ['light', 'dsh', 1, '检查证据', 1]);
  const clear = await create([await say({ preset: 'quick', prefer_executor: null })], { prefer_executor: 'claude' });
  assert.deepEqual([clear.tier, parseTaskPrefer(clear.prefer_json)], ['light', null]);
  const explicit = await create([await say({ prefer_executor: 'gemini' })], { tier: 'light' });
  assert.deepEqual([explicit.tier, parseTaskPrefer(explicit.prefer_json)?.executor], ['light', 'gemini']);
  app.settings.set(DISPATCH_PRESETS_KEY, { quick: { tier: 'light' } }, USER);
  const tierOnly = await create([await say({ preset: 'quick' })], { prefer_executor: 'dsh' });
  assert.deepEqual([tierOnly.tier, parseTaskPrefer(tierOnly.prefer_json)?.executor], ['light', 'dsh']);
  const other = await create([await say()]);
  assert.deepEqual([other.tier, parseTaskPrefer(other.prefer_json), other.independent_review,
    other.owner_accept_required, other.lead_id, other.project_id], ['standard', null, 0, 0, null, f.projectId]);
});

test('an accepted message freezes its preset and an identical retry survives deleting the preset', async t => {
  const { app, f, create } = await setup(t);
  const request = { project_id: f.projectId, text: '请核对交付。', task_intent: { preset: 'quick' } };
  const headers = { ...app.browser, [MESSAGE_REQUEST_HEADER]: '8'.repeat(32) };
  const first = await app.post('/api/messages', request, headers);
  assert.equal(first.status, 201);
  const { id } = await first.json() as { id: string };
  app.settings.set(DISPATCH_PRESETS_KEY, { quick: { tier: 'standard', prefer_executor: 'claude' } }, USER);
  const changed = await app.post('/api/messages', request, headers);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json() as { id: string }).id, id);
  app.settings.set(DISPATCH_PRESETS_KEY, {}, USER);
  const replay = await app.post('/api/messages', request, headers);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as { id: string }).id, id);
  const task = await create([id]);
  assert.deepEqual([task.tier, parseTaskPrefer(task.prefer_json)?.executor], ['light', 'codex']);
  assert.equal((await app.post('/api/messages', { ...request, task_intent: { prefer_executor: 'dsh' } }, headers)).status, 409);
  assert.equal((await app.post('/api/messages', request)).status, 400);
});

test('bound review and PR landing keep their own tier and executor despite the originating Console intent', async t => {
  const { f, say, create, call } = await setup(t);
  const { task, run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, { ...DONE, artifacts: [...DONE.artifacts,
    { kind: 'pr', ref: 'https://github.com/example/repo/pull/7' }] });
  f.ledger.acceptTask(task.id, '已核对', USER);
  f.ledger.setProjectGrants(f.projectId, ['integrate'], USER);
  const id = await say({ preset: 'quick', independent_review: true });
  const review = await create([id], { review_of: task.id });
  assert.deepEqual([JSON.parse(review.review_of_json!).run_id, review.tier, parseTaskPrefer(review.prefer_json),
    review.independent_review], [run.id, 'standard', null, 0]);
  await call([id], 'integrate_task', { task_id: task.id });
  const landed = f.ledger.listTasks({ projectId: f.projectId }).find(row => row.landing_json !== null);
  assert.ok(landed);
  assert.deepEqual([landed.parent_id, landed.tier, parseTaskPrefer(landed.prefer_json)], [task.id, 'standard', null]);
});

test('batch order selects only fields from messages belonging to the same project and lead', async t => {
  const { f, say, create } = await setup(t);
  const other = f.ledger.createProject({ name: '其他智能体' }, USER);
  const lead = f.ledger.createLead(f.projectId, { name: '核验分管', charter: '核对交付' }, USER);
  const head = await say();
  const preset = await say({ preset: 'quick' });
  const prefer = await say({ prefer_executor: 'dsh' });
  const foreign = await say({ preset: 'quick' }, { project_id: other });
  const delegated = await say({ prefer_executor: 'gemini' }, { lead_id: lead.id });
  const root = await create([head, preset, prefer, foreign, delegated]);
  assert.deepEqual([root.tier, parseTaskPrefer(root.prefer_json)?.executor], ['light', 'dsh']);
  const reversed = await create([head, prefer, preset]);
  assert.deepEqual([reversed.tier, parseTaskPrefer(reversed.prefer_json)?.executor], ['light', 'codex']);
  const scoped = await create([delegated, preset, foreign], {}, lead.id);
  assert.deepEqual([scoped.tier, parseTaskPrefer(scoped.prefer_json)?.executor, scoped.lead_id],
    ['standard', 'gemini', lead.id]);
  const plain = await create([head, foreign, delegated], { tier: 'light', prefer_executor: 'claude' });
  assert.deepEqual([plain.tier, parseTaskPrefer(plain.prefer_json)?.executor], ['light', 'claude']);
});

test('invalid dispatch choices leave no message and do not start a turn', async t => {
  const { app, f } = await setup(t);
  for (const intent of [{ preset: 'missing' }, { prefer_executor: 'unknown' }]) {
    const response = await app.post('/api/messages', { project_id: f.projectId, text: '拒绝无效选择', task_intent: intent });
    assert.equal(response.status, 400);
  }
  assert.equal(app.state.kicks, 0);
  assert.equal(f.ledger.takeNextTurn(f.projectId), undefined);
});

test('a root turn requesting a delegated child keeps owner review requirements inside the turn and dispatch choices inside the lead', async t => {
  const { f, say, create } = await setup(t);
  const lead = f.ledger.createLead(f.projectId, { name: '交付分管', charter: '核对交付' }, USER);
  const parent = f.ledger.createTask({
    projectId: f.projectId, leadId: lead.id, title: '分管工作线', goal: '完成交付',
  }, USER);
  const message = await say({ preset: 'quick', independent_review: true, review_focus: '检查交付材料',
    owner_accept_required: true });
  const child = await create([message], { parent_id: parent.id });
  assert.deepEqual([child.parent_id, child.lead_id], [parent.id, lead.id]);
  assert.deepEqual([child.tier, parseTaskPrefer(child.prefer_json)], ['standard', null]);
  assert.deepEqual([child.independent_review, child.review_focus, child.owner_accept_required],
    [1, '检查交付材料', 1]);
});
