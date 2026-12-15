// Cross-View Task Semantics & Anti-Disturbance Parity Suite (Wave 2):
// Verifies that all backend read surfaces (/api/overview, /api/tasks, /api/projects,
// /api/projects/:id/leads, /api/projects/:id/triggers, /api/summary, and notify.skipReason)
// project identical facts from the canonical 11-state `shared/task-semantics.ts` SSOT.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TASK_STATES, READY_HANDOFF_GRACE_MS, taskBucketOf, isTaskReadyForOwner, isTaskDelegatedReady } from '../shared/task-semantics.ts';
import { taskDotClasses, taskLine, taskStateLabels, WORK_GROUPS, workGroup } from '../shared/labels.ts';
import { createNotify } from '../service/notify.ts';
import type { OutboxRow } from '../service/outbox.ts';
import { consoleApp } from './console-helpers.ts';
import { USER } from './helpers.ts';

const json = async (response: Response): Promise<any> => response.json();

const DONE_RECEIPT = {
  status: 'done' as const,
  summary: '验证完成',
  artifacts: [{ kind: 'commit' as const, ref: 'abc123' }, { kind: 'report' as const, ref: 'report.md' }],
};

test('all 11 canonical TaskStates have exhaustive labels, dot classes, buckets, and workGroups', () => {
  assert.equal(TASK_STATES.length, 11);
  for (const state of TASK_STATES) {
    assert.ok(taskStateLabels[state], `missing label for ${state}`);
    assert.ok(taskDotClasses[state], `missing dot class for ${state}`);
    const bucket = taskBucketOf({ state });
    assert.ok(['attention_owner', 'running', 'scheduled', 'ended'].includes(bucket), `unexpected bucket ${bucket} for ${state}`);
    const group = workGroup({ state });
    assert.ok(Object.values(WORK_GROUPS).includes(group), `unexpected workGroup ${group} for ${state}`);
  }
  // Delegated ready belongs in running/moving, not owner attention.
  assert.equal(taskBucketOf({ state: 'ready', attention_owner: 'router' }), 'running');
  assert.equal(workGroup({ state: 'ready', attention_owner: 'lead' }), WORK_GROUPS.moving);
  assert.equal(isTaskReadyForOwner({ state: 'ready', attention_owner: 'router' }), false);
  assert.equal(isTaskDelegatedReady({ state: 'ready', attention_owner: 'lead' }), true);
  // Owner-actionable ready belongs in attention_owner / ready group.
  assert.equal(taskBucketOf({ state: 'ready', attention_owner: 'owner' }), 'attention_owner');
  assert.equal(workGroup({ state: 'ready', attention_owner: 'owner' }), WORK_GROUPS.ready);
  // waiting_timer formats wake_at + reason cleanly.
  const line = taskLine({ state: 'waiting_timer', wake_at: '2026-12-03T08:30:00.000Z', reason: '等待窗口切换' });
  assert.ok(line.includes('等待窗口切换'), `expected reason in taskLine: ${line}`);
});

test('delegated ready task with accept grant never disturbs owner across overview, tasks, projects, leads, and notify; escalates after grace or processed turn', async (t) => {
  const { f, get } = await consoleApp(t);
  // Default grants include `accept`; create a Domain Lead too.
  const lead = f.ledger.createLead(f.projectId, { name: '数据分管', charter: '负责数据链路' }, USER);
  const task = f.ledger.createTask({
    projectId: f.projectId,
    leadId: lead.id,
    title: '回归校验任务',
    goal: '检查数据一致性',
    acceptance: '对比无差异',
  }, USER);
  f.ledger.queueTask(task.id, USER);
  const run = f.ledger.createRun(task.id, { ...f.login, snapshot: f.login.snapshot }, USER);
  f.ledger.markRunRunning(run.id);
  f.ledger.settleRun(run.id, 0, DONE_RECEIPT);

  // 1) Immediately after settlement: delegated to Domain Lead -> ZERO owner disturbance everywhere.
  const overview = await json(await get('/api/overview'));
  const tasksRes = await json(await get('/api/tasks?top=1'));
  const projectsRes = await json(await get('/api/projects'));
  const leadsRes = await json(await get(`/api/projects/${f.projectId}/leads`));
  const presented = tasksRes.tasks.find((row: any) => row.id === task.id);
  const project = projectsRes.projects.find((row: any) => row.id === f.projectId);
  const leadView = leadsRes.leads.find((row: any) => row.id === lead.id);

  assert.equal(overview.counts.ready, 0, 'overview counts.ready must be 0 when delegated to Lead');
  assert.equal(overview.counts.moving, 1, 'delegated ready work stays in overview moving');
  assert.equal(presented.attention_owner, 'lead');
  assert.equal(presented.display_bucket, 'running');
  assert.equal(presented.summary.dot, 'running');
  assert.equal(project.waiting, 0, 'sidebar project waiting badge must be 0');
  assert.equal(project.moving, 1, 'sidebar project moving count includes delegated ready');
  assert.equal(leadView.ready_tasks, 0, 'lead presence ready_tasks excludes delegated ready');

  // Outbox push is also suppressed while coordinator is handling acceptance.
  const notify = createNotify({
    ledger: f.ledger,
    owner: () => 'owner',
    direct: async () => undefined,
    log: () => undefined,
  });
  const readyOutbox = f.peek<OutboxRow>('SELECT * FROM outbox ORDER BY rowid').find((row) => row.kind === 'work_ready');
  assert.ok(readyOutbox, 'work_ready outbox row exists');
  assert.equal(notify.skipReason(readyOutbox), '负责人自动验收中');

  // 2) If Lead processes the settlement turn and intentionally leaves task in `ready`, hand off to owner immediately.
  const taken = f.ledger.takeNextTurn(f.projectId, undefined, lead.id);
  assert.ok(taken, 'lead takes settlement turn');
  f.ledger.finishMessage(taken.message.id, 'processed');
  const afterProcessedOverview = await json(await get('/api/overview'));
  const afterProcessedTask = (await json(await get('/api/tasks?top=1'))).tasks.find((row: any) => row.id === task.id);
  assert.equal(afterProcessedOverview.counts.ready, 1, 'hands back to owner once coordinator processed turn without accepting');
  assert.equal(afterProcessedTask.attention_owner, 'owner');
  assert.equal(notify.skipReason(readyOutbox), undefined, 'notification allowed once handed back to owner');

  // 3) Grace timeout escalation test on a fresh task with no settlement message processed and timestamp > 5m ago.
  const staleTask = f.ledger.createTask({ projectId: f.projectId, title: '超时未验收', goal: '测试', acceptance: '通过' }, USER);
  f.ledger.queueTask(staleTask.id, USER);
  const staleRun = f.ledger.createRun(staleTask.id, { ...f.login, snapshot: f.login.snapshot }, USER);
  f.ledger.markRunRunning(staleRun.id);
  f.ledger.settleRun(staleRun.id, 0, DONE_RECEIPT);
  // Remove pending inbound message so scope is completely idle, and backdate all changes beyond READY_HANDOFF_GRACE_MS.
  const oldIso = new Date(Date.now() - READY_HANDOFF_GRACE_MS - 60_000).toISOString();
  f.force(`UPDATE message SET state = 'discarded' WHERE external_id = ?`, `run:${staleRun.id}`);
  f.force('UPDATE change SET at = ? WHERE task_id = ?', oldIso, staleTask.id);
  f.force('UPDATE task SET created_at = ? WHERE id = ?', oldIso, staleTask.id);
  const stalePresented = (await json(await get('/api/tasks?top=1'))).tasks.find((row: any) => row.id === staleTask.id);
  assert.equal(stalePresented.attention_owner, 'owner', 'idle delegated task escalates to owner after 5-minute grace window');
});

test('waiting_timer preserves reason, surfaces across overview, triggers, and leads without inflating running, and skips paused projects on fireDueWakes', async (t) => {
  const { f, get } = await consoleApp(t);
  const lead = f.ledger.createLead(f.projectId, { name: '上线分管', charter: '管理窗口切换' }, USER);
  const task = f.ledger.createTask({
    projectId: f.projectId,
    leadId: lead.id,
    title: '切换生产定时任务',
    goal: '盘后窗口切换',
    acceptance: '切换完成',
  }, USER);
  f.ledger.queueTask(task.id, USER);
  const run = f.ledger.createRun(task.id, f.login, USER);
  f.ledger.markRunRunning(run.id);
  const wakeAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  f.ledger.settleRun(run.id, 0, {
    status: 'waiting',
    summary: '等待盘后窗口',
    later: { at: wakeAt, about: '15:30 盘后窗口切换' },
  });

  const saved = f.ledger.getTask(task.id);
  assert.equal(saved.state, 'waiting_timer');
  assert.equal(saved.wake_at, wakeAt);
  assert.equal(saved.reason, '15:30 盘后窗口切换', 'receipt.later.about persisted into task.reason');

  const overview = await json(await get('/api/overview'));
  assert.equal(overview.counts.scheduled, 1);
  assert.equal(overview.scheduled.length, 1);
  assert.equal(overview.scheduled[0].id, task.id);
  assert.equal(overview.scheduled[0].wake_at, wakeAt);
  assert.equal(overview.scheduled[0].reason, '15:30 盘后窗口切换');
  assert.equal(overview.counts.moving, 0, 'waiting_timer does not inflate active moving count');

  const triggers = await json(await get(`/api/projects/${f.projectId}/triggers`));
  assert.equal(triggers.scheduled_tasks.length, 1);
  assert.equal(triggers.scheduled_tasks[0].id, task.id);
  assert.equal(triggers.scheduled_tasks[0].wake_at, wakeAt);
  assert.equal(triggers.scheduled_tasks[0].reason, '15:30 盘后窗口切换');
  assert.equal(triggers.scheduled_tasks[0].lead_name, '上线分管');
  assert.equal(triggers.scheduled_tasks[0].paused, false);

  const leadsRes = await json(await get(`/api/projects/${f.projectId}/leads`));
  const leadView = leadsRes.leads.find((row: any) => row.id === lead.id);
  assert.equal(leadView.scheduled_tasks, 1);
  assert.equal(leadView.running_tasks, 0, 'waiting_timer is not counted as running_tasks');

  // Pause the project and ensure fireDueWakes skips due tasks on paused projects.
  f.ledger.setProjectPaused(f.projectId, true, USER);
  const pausedTriggers = await json(await get(`/api/projects/${f.projectId}/triggers`));
  assert.equal(pausedTriggers.scheduled_tasks[0].paused, true);
  const wokePaused = f.ledger.fireDueWakes(new Date(Date.parse(wakeAt) + 60_000));
  assert.deepEqual(wokePaused, [], 'paused project waiting_timer must not wake');
  assert.equal(f.ledger.getTask(task.id).state, 'waiting_timer');

  // Resume the project and confirm it wakes cleanly.
  f.ledger.setProjectPaused(f.projectId, false, USER);
  const wokeResumed = f.ledger.fireDueWakes(new Date(Date.parse(wakeAt) + 60_000));
  assert.deepEqual(wokeResumed, [task.id]);
  assert.equal(f.ledger.getTask(task.id).state, 'queued');
});

test('abandoned tasks emit abandoned summary dot (never done) and review_held deduplicates parent/review pair in overview', async (t) => {
  const { f, get, post } = await consoleApp(t);
  f.ledger.setProjectGrants(f.projectId, [], USER);

  // 1) Abandoned task dot must be 'abandoned', never 'done'.
  const ab = f.queuedTask();
  f.ledger.abandonTask(ab.id, '取消执行', USER);
  const abDetail = await json(await get(`/api/tasks/${ab.id}`));
  assert.equal(abDetail.task.summary.dot, 'abandoned');
  const endedList = await json(await get('/api/tasks/ended'));
  const abEnded = endedList.works.find((w: any) => w.id === ab.id);
  assert.equal(abEnded.summary.dot, 'abandoned');

  // 2) review_held: parent task (ready + held review) must appear once in overview.held and NOT in counts.ready.
  const { task: implTask, run: implRun } = f.runningRun();
  f.ledger.settleRun(implRun.id, 0, DONE_RECEIPT);
  const revResp = await json(await post(`/api/tasks/${implTask.id}/review`, {}));
  const reviewTaskId = revResp.review?.id ?? revResp.task?.id ?? revResp.task_id ?? revResp.review_task_id;
  assert.ok(reviewTaskId, 'review task created via HTTP route');
  f.ledger.holdTask(reviewTaskId, '缺少独立审阅账号', USER);

  const overview = await json(await get('/api/overview'));
  assert.equal(overview.counts.ready, 0, 'review_held parent must not be counted in counts.ready');
  const heldIds = overview.held.map((h: any) => h.id);
  assert.ok(heldIds.includes(implTask.id), 'parent task with review_held surfaced in overview.held');
  assert.ok(!heldIds.includes(reviewTaskId), 'standalone held review task deduplicated when parent is shown');
});

test('continuing early clears the reservation from list and detail, and the old deadline cannot requeue a live attempt', async t => {
  const { f, get } = await consoleApp(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: '复查报表', goal: '对账' }, USER);
  f.ledger.queueTask(task.id, USER);
  const at = new Date(Date.now() + 60_000);
  f.ledger.scheduleWake(task.id, at, USER, '等报表生成');
  const listing = async () => (await json(await get('/api/tasks?top=1'))).tasks.find((row: { id: string }) => row.id === task.id);
  assert.equal((await listing()).wake_at, at.toISOString());
  assert.equal(f.ledger.continueTask(task.id, '报表已到，现在复查', task.revision, USER).queued, true);
  assert.equal((await listing()).state, 'queued');
  const run = f.ledger.createRun(task.id, f.login, USER);
  f.ledger.markRunRunning(run.id);
  f.ledger.fireDueWakes(new Date(at.getTime() + 1000));
  for (const row of [await listing(), (await json(await get('/api/tasks/' + task.id))).task]) {
    assert.equal(row.state, 'running');
    assert.equal(row.wake_at, null);
    assert.equal(row.reason, null);
    assert.equal(row.attention_owner, 'none');
  }
  assert.equal((await json(await get('/api/overview'))).counts.scheduled, 0);
});
