// Guards Wave 2F Thread Lifecycle state machine, Occam's-razor optional stage omission,
// exception branch anchoring, ball ownership, live pulse heartbeat, round rework loops,
// deliverable anchors, overview micro-projection, and zh-CN / en locale key & placeholder parity.
import { describe, expect, test } from 'vitest';
import { interpolate } from '@shared/i18n.ts';
import type { Site } from '@/lib/timeline';
import type { Run, Task, TaskPage } from '@/lib/types';
import en from './en.json';
import zh from './zh-CN.json';
import {
  deriveBallOwner,
  deriveDeliverableAnchors,
  deriveLivePulse,
  deriveRoundLoop,
  deriveTaskMicroProjection,
  deriveThreadLifecycle,
  type WorkCopyFn,
} from './thread-lifecycle';

const copy: WorkCopyFn = (key, params) => interpolate(zh[key], params);
const NOW = Date.parse('2026-12-10T02:00:00Z');

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't-1',
    project_id: 'p-1',
    title: '重构核心执行链路',
    state: 'running',
    tier: 'standard',
    revision: 1,
    source: null,
    source_state: null,
    source_label: null,
    created_at: '2026-12-10T00:00:00Z',
    updated_at: '2026-12-10T01:58:00Z',
    assignment: {
      tier: 'standard',
      login_name: '研究集群算力池 (gemini)',
      executor: 'gemini',
      machine_name: 'srv47-210',
      placed_by: 'order',
      is_live: true,
    },
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'r-1',
    task_id: 't-1',
    task_revision: 1,
    login_id: 'l-1',
    login_name: '研究集群算力池 (gemini)',
    machine_id: 'srv47-210',
    host: 'srv47-210',
    session_ref: null,
    state: 'running',
    exit_kind: null,
    executor: 'gemini',
    receipt: null,
    error: null,
    created_at: '2026-12-10T00:00:00Z',
    started_at: '2026-12-10T00:00:00Z',
    ended_at: null,
    ...overrides,
  };
}

describe('work locale parity', () => {
  test('zh-CN.json and en.json have identical keys and placeholder variables', () => {
    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    expect(zhKeys).toEqual(enKeys);
    const placeholders = (text: string) => [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
    for (const key of zhKeys as (keyof typeof zh)[]) {
      expect(zh[key].trim().length).toBeGreaterThan(0);
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(placeholders(zh[key])).toEqual(placeholders(en[key]));
    }
  });
});

describe('deriveThreadLifecycle', () => {
  test('omits optional review and landing nodes when not applicable (Occam razor)', () => {
    const task = makeTask({ state: 'running', independent_review: false });
    const run = makeRun();
    const model = deriveThreadLifecycle(task, [run], undefined, copy, NOW);
    expect(model.stages.map((s) => s.id)).toEqual(['queued', 'running', 'ready', 'done']);
    expect(model.stages.map((s) => s.status)).toEqual(['completed', 'active', 'upcoming', 'upcoming']);
    expect(model.branch).toBeNull();
  });

  test('includes review and landing nodes only when independent review or PR/release exists', () => {
    const task = makeTask({ state: 'ready', independent_review: true, active_review: 'rev-1' });
    const run = makeRun({
      state: 'ended',
      exit_kind: 'completed',
      receipt: { status: 'done', summary: 'ok', artifacts: [{ kind: 'pr', ref: 'https://github.com/org/repo/pull/128' }] },
    });
    const model = deriveThreadLifecycle(task, [run], undefined, copy, NOW);
    expect(model.stages.map((s) => s.id)).toEqual(['queued', 'running', 'review', 'ready', 'landing', 'done']);
    expect(model.activeStageId).toBe('review');
    expect(model.stages.find((s) => s.id === 'review')?.tone).toBe('review');
  });

  test('anchors waiting_person branch under running stage without overwriting rail', () => {
    const task = makeTask({ state: 'waiting_person' });
    const run = makeRun({ state: 'ended', exit_kind: 'completed' });
    const detail = {
      task,
      runs: [run],
      approvals: [{ id: 'app-1', state: 'open', questions: [{ question: '是否按两段切立项？' }] }],
    } as unknown as TaskPage;

    const model = deriveThreadLifecycle(task, [run], detail, copy, NOW);
    expect(model.stages.map((s) => s.id)).toEqual(['queued', 'running', 'ready', 'done']);
    expect(model.stages[0]!.status).toBe('completed');
    expect(model.stages[1]!.status).toBe('blocked');
    expect(model.branch).toMatchObject({
      kind: 'waiting_person',
      anchorStage: 'running',
      anchorIndex: 1,
      title: '等你拍板',
      reason: '是否按两段切立项？',
      openApprovalId: 'app-1',
    });
  });

  test('anchors held and abandoned branches with accurate unblock flags', () => {
    const heldTask = makeTask({ state: 'held', reason: 'quota exhausted on primary pool' });
    const heldModel = deriveThreadLifecycle(heldTask, [makeRun({ state: 'ended' })], undefined, copy, NOW);
    expect(heldModel.branch).toMatchObject({
      kind: 'held',
      anchorStage: 'running',
      canResume: true,
      reason: 'quota exhausted on primary pool',
    });

    const abandonedTask = makeTask({ state: 'abandoned', reason: '已被新方案替代' });
    const abandonedModel = deriveThreadLifecycle(abandonedTask, [], undefined, copy, NOW);
    expect(abandonedModel.branch).toMatchObject({
      kind: 'abandoned',
      anchorStage: 'queued',
      canResume: false,
      reason: '已被新方案替代',
    });
  });

  test('tracks done + landable as landing stage, and done + already_integrated as completed done', () => {
    const task = makeTask({ state: 'done' });
    const run = makeRun({ state: 'ended', exit_kind: 'completed', ended_at: '2026-12-10T01:30:00Z' });
    const readyToLand = {
      task,
      runs: [run],
      landable: { landable: true, pr: 'https://github.com/org/repo/pull/99', commit: 'dc0562c2', already_integrated: false, active_landing_task_id: null, reason: null },
    } as unknown as TaskPage;
    const m1 = deriveThreadLifecycle(task, [run], readyToLand, copy, NOW);
    expect(m1.activeStageId).toBe('landing');

    const landed = {
      ...readyToLand,
      landable: { ...readyToLand.landable!, landable: false, already_integrated: true },
    } as unknown as TaskPage;
    const m2 = deriveThreadLifecycle(task, [run], landed, copy, NOW);
    expect(m2.activeStageId).toBe('done');
    expect(m2.stages.every((s) => s.status === 'completed')).toBe(true);
  });
});

describe('ball ownership, pulse, round loop, deliverables, and micro-projection', () => {
  test('derives real ball ownership across worker, owner, lead, and landing states', () => {
    const running = deriveBallOwner(makeTask(), makeRun(), undefined, copy, NOW);
    expect(running.label).toBe('Worker 执行中');
    expect(running.detail).toContain('gemini');
    expect(running.detail).toContain('srv47-210');
    expect(running.elapsed).toBe('2h 0m');

    const delegated = deriveBallOwner(
      makeTask({ state: 'ready', lead_name: '量子平台', acceptance_handoff: 'router_processing', attention_owner: 'lead' }),
      makeRun({ state: 'ended', ended_at: '2026-12-10T01:00:00Z' }),
      undefined,
      copy,
      NOW,
    );
    expect(delegated.label).toBe('量子平台验收中');
  });

  test('derives live pulse with latest running tool and heartbeat age', () => {
    const site: Site = {
      rows: [
        {
          kind: 'tool',
          id: 'c1',
          call: { category: 'run', name: 'bash', title: 'cargo test --workspace --locked' },
          status: 'running',
        },
      ],
      diagnostics: [],
      changes: [],
      calls: 12,
      failures: 1,
    };
    const fresh = deriveLivePulse(site, NOW - 8_000, copy, NOW);
    expect(fresh.stepText).toBe('cargo test --workspace --locked');
    expect(fresh.heartbeatText).toBe('心跳 8s 前');
    expect(fresh.stale).toBe(false);

    const stale = deriveLivePulse(site, NOW - 150_000, copy, NOW);
    expect(stale.stale).toBe(true);
  });

  test('builds round & rework loop with interleaved review verdicts and omits single-round noise', () => {
    const r1 = makeRun({ id: 'r1', state: 'ended', exit_kind: 'completed', receipt: { status: 'done', summary: 'v1' }, ended_at: '2026-12-10T00:40:00Z' });
    const r2 = makeRun({ id: 'r2', state: 'running', executor: 'codex' });
    expect(deriveRoundLoop([r1], 'r1', undefined, NOW)).toEqual([]);

    const detail = {
      review: {
        of: null,
        verdict: null,
        needs_review: true,
        blocked: null,
        escalations: [],
        reviews: [{
          id: 'rev-1',
          title: '独立复核 R1',
          state: 'done',
          reason: null,
          verdict: { result: 'reject', summary: '边界未覆盖', run_id: 'r1', at: '2026-12-10T00:50:00Z', current: false },
        }],
      },
    } as unknown as TaskPage;

    const loop = deriveRoundLoop([r1, r2], 'r2', detail, NOW);
    expect(loop.map((item) => item.kind === 'run' ? `R${item.round}:${item.status}` : `rev:${item.status}`)).toEqual([
      'R1:done',
      'rev:reject',
      'R2:running',
    ]);

    // When `verdict.run_id` holds the review task's own run id, chronological `verdict.at`
    // still interleaves the rejection strictly between R1 and R2.
    const r2Later = makeRun({ id: 'r2', state: 'running', executor: 'codex', created_at: '2026-12-10T01:00:00Z', started_at: '2026-12-10T01:00:00Z' });
    const detailByTime = {
      review: {
        ...detail.review,
        reviews: [{
          id: 'rev-1',
          title: '独立复核 R1',
          state: 'done',
          reason: null,
          verdict: { result: 'reject', summary: '边界未覆盖', run_id: 'rev-own-run-id', at: '2026-12-10T00:50:00Z', current: false },
        }],
      },
    } as unknown as TaskPage;
    const chronoLoop = deriveRoundLoop([r1, r2Later], 'r2', detailByTime, NOW);
    expect(chronoLoop.map((item) => item.kind === 'run' ? `R${item.round}:${item.status}` : `rev:${item.status}`)).toEqual([
      'R1:done',
      'rev:reject',
      'R2:running',
    ]);
  });

  test('extracts PR, short commit, report count, and artifact count anchors', () => {
    const run = makeRun({
      id: 'r2',
      state: 'ended',
      receipt: {
        status: 'done',
        summary: '完成',
        artifacts: [
          { kind: 'pr', ref: 'https://github.com/XaineChaeson/tycho/pull/126' },
          { kind: 'branch', ref: 'refactor/ql-lean-fast-core' },
          { kind: 'commit', ref: 'dc0562c299123456' },
        ],
      },
      report_files: [{ ref: 'report.md', name: 'report.md', kind: 'file' } as never],
    });
    const detail = {
      landable: { landable: true, pr: 'https://github.com/XaineChaeson/tycho/pull/126', commit: 'dc0562c299123456', already_integrated: false, active_landing_task_id: null, reason: null },
      releases: { version: '1.3', last: null, intent: null, attempting: false, fetch: { run_id: 'r2', registered: { at: '', files: ['shot.png', 'diff.txt'] }, failed: null }, packages: [] },
      deliverables: [{ id: 'f1' }],
    } as unknown as TaskPage;

    const anchors = deriveDeliverableAnchors(run, [run], detail);
    expect(anchors).toMatchObject({
      prLabel: 'PR #126',
      prStatus: 'ready',
      branch: 'refactor/ql-lean-fast-core',
      shortCommit: 'dc0562c',
      reportCount: 1,
      artifactCount: 3,
      hasAny: true,
    });

    // Running rework round inherits PR opened by an earlier round.
    const runningRework = makeRun({ id: 'r3', state: 'running', receipt: null });
    const inherited = deriveDeliverableAnchors(runningRework, [run, runningRework], undefined);
    expect(inherited.prLabel).toBe('PR #126');
    expect(inherited.prStatus).toBe('linked');
  });

  test('produces restrained micro-projections for overview lists', () => {
    expect(deriveTaskMicroProjection(makeTask({ state: 'running' }), copy)).toEqual({
      stage: '执行中',
      owner: 'gemini',
      tone: 'running',
    });
    expect(deriveTaskMicroProjection(makeTask({ state: 'waiting_person' }), copy)).toEqual({
      stage: '等待答复',
      owner: '等你拍板',
      tone: 'waiting',
    });
    expect(deriveTaskMicroProjection(makeTask({ state: 'ready', attention_owner: 'owner' }), copy)).toEqual({
      stage: '待验收',
      owner: '等你验收',
      tone: 'waiting',
    });
    expect(deriveTaskMicroProjection(makeTask({ state: 'done' }), copy)).toEqual({
      stage: '已完成',
      owner: null,
      tone: 'success',
    });
  });

  test('preserves reported model identity in ball ownership detail via taskExecutionLabel', () => {
    const run = makeRun({
      id: 'run-model-a',
      state: 'ended',
      executor: 'claude',
      login_name: 'claude',
      host: 'h1',
      model: { name: 'review-model-A', source: 'reported' },
    });
    const task = makeTask({
      state: 'ready',
      latest_run: run,
      assignment: {
        executor: 'claude',
        login_name: 'claude',
        machine_name: 'h1',
        tier: 'standard',
        placed_by: 'auto',
        is_live: false,
        model: { name: 'review-model-A', source: 'reported' },
      },
    });
    const ball = deriveBallOwner(task, run, undefined, copy, NOW);
    expect(ball.detail).toBe('review-model-A · claude · h1');
  });
});

test('verification distinguishes unreachable, unconfirmed, missing login and unreadable exit', () => {
  const lost = { eligible_at: new Date(NOW + 60000).toISOString(), stopping: false, blocked: null };
  const read = (facts: Task['lost']) => deriveTaskMicroProjection(makeTask({ state:'needs_verification', lost:facts }), copy, NOW).stage;
  expect(read({...lost,cause:'unreachable'})).toBe('机器失联');
  expect(read({...lost,cause:'unconfirmed'})).toBe('启动未确认');
  expect(read({...lost,unverifiable:'unreadable'})).toBe('核实执行现场');
  expect(read({...lost,missing_login:'gone'})).toBe('核实执行现场');
});

test('queued cards and the detail branch share the recorded reason and prefer concrete live evidence', () => {
  const reason = '机器 lab-a.local 未检测到 dsh';
  const task = makeTask({ state: 'queued', reason, waiting: { rest: null, full: [], no_machine: ['dsh 账号'] } });
  expect(deriveTaskMicroProjection(task, copy).owner).toBe(reason);
  expect(deriveThreadLifecycle(task, [], undefined, copy).branch?.reason).toBe(reason);
  const outdated = { ...task, waiting: { ...task.waiting!, outdated: ['lab-a.local'] } };
  expect(deriveTaskMicroProjection(outdated, copy)).toMatchObject({ stage: '等待节点升级', owner: 'lab-a.local' });
  const ordinary = makeTask({ state: 'queued', reason: ' ', waiting: { rest: null, full: [], no_machine: [] } });
  expect(deriveTaskMicroProjection(ordinary, copy).owner).toBe('等派发');
  expect(deriveThreadLifecycle(ordinary, [], undefined, copy).branch).toBeNull();
  expect(deriveTaskMicroProjection({ ...task, state: 'running' }, copy).owner).not.toBe(reason);
});

test('a wake belongs to the current task only and uses local calendar time with an offset', () => {
  const task = makeTask({ state: 'waiting_timer', wake_at: '2032-01-01T16:30:00Z', reason: '等低峰窗口' });
  const micro = deriveTaskMicroProjection(task, copy);
  expect(micro.stage).toBe('已预约');
  expect(micro.owner).toMatch(/2032-01-0[12] \d\d:\d\d UTC[+-]\d\d:\d\d/);
  expect(micro.owner).toContain('等低峰窗口');
  expect(deriveThreadLifecycle(task, [], undefined, copy, NOW).branch?.reason).toContain('等低峰窗口');
  expect(deriveBallOwner(task, null, undefined, copy, NOW).label).toContain('系统');
  for (const wake_at of [null, '', 'bad', '2027-02-30T04:30:00Z', '2027-02-28T04:30']) {
    expect(deriveTaskMicroProjection({ ...task, wake_at }, copy).owner).toContain('时间未确认');
  }
  for (const state of ['running', 'queued', 'done', 'stopping']) {
    expect(JSON.stringify(deriveTaskMicroProjection({ ...task, state, reason: null }, copy))).not.toMatch(/预约|低峰/);
  }
  expect(deriveTaskMicroProjection({ ...task, state: 'queued' }, copy).owner).not.toContain('低峰');
});

test('holds, verification and approval do not inherit a previous worker or expose diagnostics', () => {
  for (const [hold_kind, message] of [
    ['technical_blocked', '技术受阻'], ['env_waiting', '等待环境恢复'],
    ['owner_paused', '已暂停'], ['needs_owner_approval', '等你确认'],
  ] as const) {
    const task = makeTask({ state: 'held', hold_kind, reason: 'Error: /private/key token=secret' });
    expect(deriveTaskMicroProjection(task, copy).stage).toBe(message);
    expect(deriveBallOwner(task, null, undefined, copy).label).toBe(message);
    expect(JSON.stringify(deriveThreadLifecycle(task, [], undefined, copy).branch)).not.toContain('secret');
  }
  for (const state of ['waiting_timer', 'queued', 'held', 'needs_verification']) {
    for (const reason of ['C:\\home\\private', 'token=secret', '01M9W48BZXG94PQJQQYCN6RT2J', 'Error: ECONNRESET', 'Bearer abcdef', 'see /etc/hosts']) {
      const task = makeTask({ state, reason });
      expect(JSON.stringify(deriveTaskMicroProjection(task, copy))).not.toContain(reason);
      expect(deriveThreadLifecycle(task, [], undefined, copy).branch?.reason).not.toBe(reason);
    }
  }
  expect(deriveTaskMicroProjection(makeTask({ state: 'held', reason: '回执无法解析' }), copy).stage).toContain('回执');
  expect(deriveTaskMicroProjection(makeTask({ state: 'needs_verification' }), copy).stage).toContain('核实');
});

test('a manual pause keeps a safe explanation without exposing process diagnostics', () => {
  const paused = makeTask({ state: 'held', hold_kind: 'owner_paused', reason: '等夜间备份结束' });
  const branch = (reason: string) => deriveThreadLifecycle({ ...paused, reason }, [], undefined, copy).branch;
  expect(branch('等夜间备份结束')?.reason).toContain('等夜间备份结束');
  expect(branch('Error: /private/key token=secret')?.reason).toBe('手动恢复后再派发');
});

test('the deadline never implies execution, and queued backoff is distinct from a reservation', () => {
  const wake_at = new Date(NOW).toISOString();
  const task = makeTask({ state: 'waiting_timer', wake_at });
  const show = (ms: number) => deriveTaskMicroProjection(task, copy, ms);
  expect(show(NOW - 1).stage).toBe('已预约');
  expect(show(NOW).stage).toBe('预约已到');
  expect(show(NOW + 1).appointment).toMatchObject({ actor: '待系统确认', reason: '未注明原因' });
  const queued = makeTask({ state: 'queued', wake_at, reason: '上轮等待', waiting: null });
  expect(deriveTaskMicroProjection(queued, copy, NOW - 1).stage).toContain('系统重试');
  expect(deriveTaskMicroProjection({ ...queued, wake_at: null, waiting: { rest: null, full: ['slot'], no_machine: [] } }, copy).owner).toContain('等空位');
  expect(deriveTaskMicroProjection({ ...queued, wake_at: null, waiting: { rest: null, full: [], no_machine: [], source_offline: 'node' } }, copy).stage).toBe('来源机器离线');
});

test('unrecognized task states and unsafe technical reasons cannot claim a result', () => {
  const unknown = makeTask({ state: 'future_state' });
  expect(deriveTaskMicroProjection(unknown, copy).stage).toBe('状态待确认');
  expect(deriveBallOwner(unknown, null, undefined, copy).label).toBe('状态待确认');
  const queued = makeTask({ state: 'queued', reason: 'TypeError: /private/settings' });
  expect(deriveTaskMicroProjection(queued, copy).owner).toBe('原因已隐藏');
  expect(deriveThreadLifecycle(queued, [], undefined, copy).branch?.openDiag).toBe(true);
});

test('output admission names the pin without confusing one candidate, old reasons, slots or upgrades', () => {
  const waiting = { rest: null, full: [], no_machine: [], output_waiting: ['LAB-QA-NODEWEST'] };
  const task = makeTask({ state: 'queued', waiting, output_target: 'fixed', machine_id: 'LAB-QA-NODEWEST',
    reason: '等待机器 LAB-QA-NODEWEST 提供可用的待传输出容量' });
  const micro = (patch: Partial<Task>) => deriveTaskMicroProjection({ ...task, ...patch }, copy);
  expect(micro({})).toMatchObject({ stage: '待传输出容量受限', owner: '已固定 · LAB-QA-NODEWEST' });
  expect(micro({output_target:'auto', machine_id:null}).owner).toContain('未固定');
  expect(micro({output_target:undefined}).owner).toContain('未知');
  expect(micro({waiting:null}).owner).not.toContain('待传输出');
  expect(micro({waiting:{...waiting,outdated:['lab']}}).stage).toBe('等待节点升级');
  expect(micro({waiting:{...waiting,full:['login'],output_waiting:[]}}).owner).toContain('等空位');
  expect(micro({state:'running'}).stage).toBe('执行中');
});

test('only current admission evidence identifies a node version hold', () => {
  const waiting = { rest: null, full: [], no_machine: [], outdated: ['lab-a', 'lab-a', 'lab-b'] };
  const task = makeTask({ state: 'queued', waiting, reason: '等待机器换到主机版本' });
  const micro = (patch: Partial<Task>) => deriveTaskMicroProjection({ ...task, ...patch }, copy);
  expect(micro({}).stage).toBe('等待节点升级');
  expect(micro({}).owner?.match(/lab-a/g)).toHaveLength(1);
  expect(deriveThreadLifecycle(task, [], undefined, copy).branch?.title).toBe('等待节点升级');
  expect(deriveBallOwner(task, null, undefined, copy).label).toBe('等待节点升级');
  expect(micro({ waiting: null }).owner).not.toContain('换到主机版本');
  expect(micro({ state: 'running' }).stage).toBe('执行中');
  expect(micro({ waiting: { ...waiting, outdated: [] } }).stage).toBe('排队');
  expect(micro({ waiting: { ...waiting, outdated: ['bad/token=secret'] } }).owner).not.toContain('secret');
});
