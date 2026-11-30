import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { routerMaterial } from '../service/router-material.ts';
import { createTools } from '../service/tools.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const ROUTER = { actor: 'router' };

test('v53 → v54 migration rebuilds approval table, backfills project_id, and allows nullable task_id', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v53-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');

  // Seed a realistic v53 database with an existing task approval row.
  const first = new Db(path, false);
  first.close();
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = OFF');
  raw.exec(`
    DROP TABLE approval;
    CREATE TABLE approval (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES task(id),
      run_id TEXT REFERENCES run(id),
      task_revision INTEGER NOT NULL,
      questions_json TEXT NOT NULL,
      state TEXT NOT NULL,
      answers_json TEXT,
      answered_by TEXT,
      answered_via TEXT,
      decided_at TEXT,
      review_task_id TEXT
    );
    CREATE UNIQUE INDEX approval_one_open ON approval(task_id) WHERE state = 'open';
    INSERT INTO project (id, created_at, name) VALUES ('p1', '2026-01-01T00:00:00.000Z', 'Demo');
    INSERT INTO task (id, created_at, project_id, title, goal, state, created_by)
      VALUES ('t1', '2026-01-01T00:00:00.000Z', 'p1', 'Task 1', 'Do thing', 'waiting_person', 'router');
    INSERT INTO approval (id, created_at, task_id, run_id, task_revision, questions_json, state)
      VALUES ('a1', '2026-01-01T00:01:00.000Z', 't1', NULL, 1, '[{"question":"选哪个？"}]', 'open');
    UPDATE setting SET value_json = '53' WHERE key = 'schema_version';
  `);
  raw.exec('PRAGMA foreign_keys = ON');
  raw.close();

  const migrated = new Db(path, false);
  try {
    const versionRow = migrated.get<{ value_json: string }>(`SELECT value_json FROM setting WHERE key = 'schema_version'`)!;
    assert.equal(JSON.parse(versionRow.value_json), SCHEMA_VERSION);
    const row = migrated.get<{
      id: string;
      task_id: string | null;
      project_id: string | null;
      mode: string;
    }>('SELECT id, task_id, project_id, mode FROM approval WHERE id = ?', 'a1');
    assert.deepEqual({ ...row }, { id: 'a1', task_id: 't1', project_id: 'p1', mode: 'blocking' });

    // Multiple open project-level approvals (task_id IS NULL) are allowed by approval_one_open.
    migrated.run(
      `INSERT INTO approval (id, created_at, task_id, project_id, title, task_revision, questions_json, state, mode)
       VALUES ('pdec1', '2026-01-01T00:02:00.000Z', NULL, 'p1', 'D1', 0, '[{"question":"Q1"}]', 'open', 'blocking'),
              ('pdec2', '2026-01-01T00:03:00.000Z', NULL, 'p1', 'D2', 0, '[{"question":"Q2"}]', 'open', 'default_timeout')`,
    );
    const count = migrated.get<{ n: number }>(`SELECT count(*) AS n FROM approval WHERE task_id IS NULL AND state = 'open'`)!.n;
    assert.equal(count, 2);
  } finally {
    migrated.close();
  }
});

test('project-level ask_user supports advisory, default_timeout (auto-proceed), and blocking modes', (t) => {
  const f = fixture(t);

  // 1) advisory mode: immediately recorded as answered by router, no blocking outbox notification.
  const adv = f.ledger.openProjectDecision(f.projectId, {
    title: '表格交互细节',
    questions: [{ question: '排序交互采用哪种？', options: ['行内展开', '右侧抽屉'], recommend: 0 }],
    mode: 'advisory',
  }, ROUTER);
  assert.equal(adv.mode, 'advisory');
  assert.equal(adv.auto_proceed_at, null);
  const advCard = f.ledger.getApprovalCard(adv.id)!;
  assert.equal(advCard.state, 'answered');
  assert.equal(advCard.task_id, null);
  assert.equal(advCard.answered_by, 'router');
  assert.equal(advCard.answered_via, 'advisory');
  assert.deepEqual(JSON.parse(advCard.answers_json!), ['行内展开']);
  assert.equal(f.peek(`SELECT 1 FROM outbox WHERE kind = 'approval'`).length, 0);

  // 2) default_timeout mode: opens waiting card with auto_proceed_at, appears in router material,
  //    and auto-proceeds when timer fires while waking the project Router.
  const timed = f.ledger.openProjectDecision(f.projectId, {
    title: '团队环境区块布局',
    questions: [{ question: '采用哪个布局？', options: ['紧凑摘要卡', '精简内嵌表'], recommend: 0 }],
    mode: 'default_timeout',
    autoProceedAfterMinutes: 15,
  }, ROUTER);
  assert.equal(timed.mode, 'default_timeout');
  assert.ok(timed.auto_proceed_at);
  assert.equal(f.ledger.listProjectOpenDecisions(f.projectId).length, 1);

  const material = routerMaterial(f.ledger, f.projectId, 64_000);
  assert.match(material.text, /待拍板的项目级决策/);
  assert.match(material.text, /团队环境区块布局/);

  // Before deadline: does not auto-proceed.
  assert.deepEqual(f.ledger.processDueApprovals(new Date(Date.now() + 5 * 60_000)), []);
  assert.equal(f.ledger.getApprovalCard(timed.id)!.state, 'open');

  // After deadline: auto-proceeds with recommended answer and wakes project Router via internal message.
  const fired = f.ledger.processDueApprovals(new Date(Date.now() + 20 * 60_000));
  assert.deepEqual(fired, [timed.id]);
  const afterTimeout = f.ledger.getApprovalCard(timed.id)!;
  assert.equal(afterTimeout.state, 'answered');
  assert.equal(afterTimeout.answered_by, 'auto');
  assert.equal(afterTimeout.answered_via, 'timeout');
  assert.ok(afterTimeout.auto_proceeded_at);
  assert.deepEqual(JSON.parse(afterTimeout.answers_json!), ['紧凑摘要卡']);
  const wakeMsgs = f.peek<{ state: string; text: string; project_id: string }>(
    `SELECT state, text, project_id FROM message WHERE external_id = ?`,
    `approval_auto:${timed.id}`,
  );
  assert.equal(wakeMsgs.length, 1);
  assert.equal(wakeMsgs[0]!.state, 'received');
  assert.equal(wakeMsgs[0]!.project_id, f.projectId);
  assert.match(wakeMsgs[0]!.text, /等待超时/);

  // 3) blocking mode: waits indefinitely until owner answers, then wakes project Router.
  const blk = f.ledger.openProjectDecision(f.projectId, {
    title: '是否合并并升级生产门户',
    questions: [{ question: '允许立即升级生产门户吗？', options: ['立即升级', '延后'] }],
    mode: 'blocking',
  }, ROUTER);
  assert.equal(blk.mode, 'blocking');
  assert.equal(blk.auto_proceed_at, null);
  assert.deepEqual(f.ledger.processDueApprovals(new Date(Date.now() + 24 * 3600_000)), []);
  assert.equal(f.ledger.getApprovalCard(blk.id)!.state, 'open');

  const answered = f.ledger.answerApproval(blk.id, ['立即升级'], 'user', 'console');
  assert.equal(answered.status, 'accepted');
  const blkCard = f.ledger.getApprovalCard(blk.id)!;
  assert.equal(blkCard.state, 'answered');
  assert.equal(blkCard.answered_by, 'user');
  assert.equal(blkCard.answered_via, 'console');
  const ownerWake = f.peek<{ state: string; text: string }>(
    `SELECT state, text FROM message WHERE external_id = ?`,
    `approval_answer:${blk.id}`,
  );
  assert.equal(ownerWake.length, 1);
  assert.equal(ownerWake[0]!.state, 'received');
  assert.match(ownerWake[0]!.text, /主人已拍板/);
});

test('Router answer_approval tool answers Worker question with AI attribution, and owner override wakes Router + active task', async (t) => {
  const f = fixture(t);
  const { task, run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, {
    status: 'waiting',
    ask: [{ question: '权限网格采用行内展开还是抽屉？', options: ['行内展开', '右侧抽屉'], recommend: 0 }],
  });
  const [approval] = f.peek<{ id: string }>('SELECT id FROM approval WHERE task_id = ?', task.id);

  // Router calls answer_approval tool for the Worker's question.
  const tools = createTools({
    ledger: f.ledger,
    runner: {
      interrupt: async () => 'ended',
      abandon: async () => {},
      events: () => [],
    } as never,
    logins: { get: () => undefined, list: () => [] } as never,
    machines: { list: () => [], get: () => undefined } as never,
    accept: { register: async () => ({}) } as never,
  });
  const res = await tools.call(
    'answer_approval',
    { approval_id: approval!.id, answers: ['行内展开'] },
    ROUTER,
    { projectId: f.projectId },
  );
  assert.equal(res.isError, undefined);
  assert.match(res.content[0]!.text, /已代为敲定并推进任务/);
  assert.equal(f.task(task.id).state, 'queued');

  const decided = f.ledger.getApprovalCard(approval!.id)!;
  assert.equal(decided.state, 'answered');
  assert.equal(decided.answered_by, 'router');
  assert.equal(decided.answered_via, 'router');

  // Router cannot answer project-level open decisions via answer_approval.
  const projDec = f.ledger.openProjectDecision(f.projectId, {
    title: '发版确认',
    questions: [{ question: '现在发版？', options: ['是', '否'] }],
    mode: 'blocking',
  }, ROUTER);
  const refused = await tools.call(
    'answer_approval',
    { approval_id: projDec.id, answers: ['是'] },
    ROUTER,
    { projectId: f.projectId },
  );
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /项目级决策/);

  // Owner overrides the AI decision → prior_* preserved, Router woken, queued input added to active task.
  const overridden = f.ledger.overrideApproval(approval!.id, ['右侧抽屉'], 'user', 'console');
  assert.deepEqual(JSON.parse(overridden.answers_json!), ['右侧抽屉']);
  assert.equal(overridden.answered_by, 'user');
  assert.equal(overridden.answered_via, 'console');
  assert.deepEqual(JSON.parse(overridden.prior_answers_json!), ['行内展开']);
  assert.equal(overridden.prior_answered_by, 'router');
  assert.equal(overridden.prior_answered_via, 'router');

  const overrideWake = f.peek<{ text: string; state: string }>(
    `SELECT text, state FROM message WHERE external_id LIKE ?`,
    `approval_override:${approval!.id}:%`,
  );
  assert.equal(overrideWake.length, 1);
  assert.equal(overrideWake[0]!.state, 'received');
  assert.match(overrideWake[0]!.text, /\[决策变更\]/);
  assert.match(overrideWake[0]!.text, /右侧抽屉/);

  const inputs = f.ledger.listInputs(task.id);
  assert.equal(inputs.length, 2);
  assert.match(inputs[1]!.text, /decision_override/);
});

test('deleteProject cleans up project-level approvals and their pending outbox rows cleanly', (t) => {
  const f = fixture(t);
  const projectId = f.ledger.createProject({ name: 'DeleteMe' }, USER);
  const dec = f.ledger.openProjectDecision(projectId, {
    title: '临时决策',
    questions: [{ question: '继续？', options: ['是', '否'] }],
    mode: 'blocking',
  }, ROUTER);
  assert.equal(f.ledger.getApprovalCard(dec.id)?.project_id, projectId);

  f.ledger.setProjectArchived(projectId, true, USER);
  f.ledger.deleteProject(projectId, 'DeleteMe', USER);
  assert.equal(f.ledger.getApprovalCard(dec.id), undefined);
  assert.equal(f.peek(`SELECT 1 FROM approval WHERE project_id = ?`, projectId).length, 0);
});

test('HTTP endpoints expose answered_by, recent_decisions, override, and close with Router kick', async (t) => {
  const { f, get, post, state } = await consoleApp(t);
  const kicksBefore = state.kicks;

  const dec1 = f.ledger.openProjectDecision(f.projectId, {
    title: '架构方案',
    questions: [{ question: '选哪种方案？', options: ['方案 A', '方案 B'], recommend: 0 }],
    mode: 'advisory',
  }, ROUTER);
  const dec2 = f.ledger.openProjectDecision(f.projectId, {
    title: '待确认细节',
    questions: [{ question: '是否开启告警？', options: ['开启', '关闭'] }],
    mode: 'blocking',
  }, ROUTER);

  const ovRes = await get('/api/overview');
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json() as {
    counts: { waiting: number; ai_decisions_7d: number };
    approvals: { id: string; task_id: string | null }[];
    recent_decisions: { id: string; answered_by: string | null }[];
  };
  assert.equal(ov.counts.waiting, 1);
  assert.equal(ov.counts.ai_decisions_7d, 1);
  assert.equal(ov.approvals.length, 1);
  assert.equal(ov.approvals[0]!.id, dec2.id);
  assert.equal(ov.recent_decisions[0]!.id, dec1.id);
  assert.equal(ov.recent_decisions[0]!.answered_by, 'router');

  // Override AI decision via HTTP → wakes Router!
  const overrideRes = await post(`/api/approvals/${dec1.id}/override`, { answers: ['方案 B'] });
  assert.equal(overrideRes.status, 200);
  const overrideBody = await overrideRes.json() as {
    status: string;
    approval: { answers: string[]; prior_answers: string[]; prior_answered_by: string; answered_by: string };
  };
  assert.equal(overrideBody.status, 'overridden');
  assert.deepEqual(overrideBody.approval.answers, ['方案 B']);
  assert.deepEqual(overrideBody.approval.prior_answers, ['方案 A']);
  assert.equal(overrideBody.approval.prior_answered_by, 'router');
  assert.equal(overrideBody.approval.answered_by, 'console');
  assert.ok(state.kicks > kicksBefore);

  // Close open project decision via HTTP.
  const closeRes = await post(`/api/approvals/${dec2.id}/close`, {});
  assert.equal(closeRes.status, 200);
  assert.equal(f.ledger.getApprovalCard(dec2.id)!.state, 'closed');
});
