// Guards pure multi-round execution stream derivation:
// - Accurate trigger classification (`initial`, `followup`, `approval_reply`, `review_rework`)
// - Clean 2-line instruction previews with ZERO raw Q&A JSON, ZERO literal `\n`, and ZERO bare 26-char ULIDs
// - Chronological binding of inputs, review rejections, durations, and queued handoff inputs
import { describe, expect, test } from 'vitest';
import type { Run, Task, TaskInput, TaskPage } from '@/lib/types';
import { deriveRoundTurnModels, queuedInputsOf } from './round-stream';

function makeRun(id: string, over: Partial<Run> = {}): Run {
  return {
    id,
    task_id: 't1',
    task_revision: 1,
    login_id: null,
    login_name: '主力 Codex',
    machine_id: 'srv47-210',
    host: 'srv47-210',
    session_ref: null,
    state: 'ended',
    exit_kind: 'completed',
    executor: 'codex',
    receipt: { status: 'done', summary: `完成 ${id}` },
    error: null,
    created_at: '2026-12-10T01:00:00Z',
    started_at: '2026-12-10T01:00:05Z',
    ended_at: '2026-12-10T01:02:15Z',
    ...over,
  };
}

const BASE_TASK: Task = {
  id: '01M9E725747SX9R1GP53TTTVPH',
  project_id: 'p1',
  title: '多轮常驻执行线程',
  state: 'running',
  goal: '**第一轮目标**：实现共享灯箱并清理 `01M98V18XR91F17M8NTRYQVMK0` 遗留问题\\n\\n补齐回归测试。',
  acceptance: '- 390px 与 1920px 实拍验收',
  source: null,
  source_state: null,
  source_label: null,
};

describe('deriveRoundTurnModels', () => {
  test('reopening after a revision never substitutes today’s definition or rebound inputs', () => {
    const task = { ...BASE_TASK, revision: 2, goal: '新目标', acceptance: '新验收' };
    const runs = [
      { ...makeRun('first'), instruction: { goal: '原目标', acceptance: '原验收', inputs: [], files: ['原图.png'] } },
      { ...makeRun('retry'), instruction: { goal: '原目标', acceptance: '原验收', inputs: [{ id: 'a', text: '重试前' }], files: [] } },
      { ...makeRun('next', { task_revision: 2 }), instruction: { goal: '新目标', acceptance: '新验收', inputs: [], files: [] } },
      makeRun('legacy', { task_revision: 2 }),
    ];
    const models = deriveRoundTurnModels(task, runs, [
      { id: 'a', run_id: 'next', text: '改写的补充', state: 'consumed', created_at: '' },
    ], undefined);
    expect(models[0]?.instructionPreview).toBe('原目标');
    expect(models[0]?.initialAcceptance).toBe('原验收');
    expect(models[1]?.instructionPreview).toBe('重试前');
    expect(models[2]?.instructionPreview).toBe('新目标');
    expect(models[3]?.instructionPreview).toBeNull();
    expect(deriveRoundTurnModels(task, [runs[3]!], [], undefined)[0]?.initialGoal).toBeNull();
  });

  test('classifies initial, approval_reply, review_rework, and followup rounds with sanitized previews', () => {
    const r1 = makeRun('r1', {
      instruction: { goal: BASE_TASK.goal!, acceptance: BASE_TASK.acceptance!, inputs: [], files: [] },
      created_at: '2026-12-10T01:00:00Z',
      started_at: '2026-12-10T01:00:00Z',
      ended_at: '2026-12-10T01:03:00Z',
      receipt: { status: 'waiting', summary: '已定位瓶颈，请拍板方案。' },
    });
    const r2 = makeRun('r2', {
      created_at: '2026-12-10T01:10:00Z',
      started_at: '2026-12-10T01:10:02Z',
      ended_at: '2026-12-10T01:14:32Z',
      executor: 'claude',
      receipt: { status: 'done', summary: '已按拍板方案落盘并推分支。' },
    });
    const r3 = makeRun('r3', {
      created_at: '2026-12-10T01:25:00Z',
      started_at: '2026-12-10T01:25:01Z',
      ended_at: '2026-12-10T01:28:01Z',
      executor: 'codex',
      receipt: { status: 'done', summary: '已补齐复核要求的边界用例。' },
    });
    const r4 = makeRun('r4', {
      created_at: '2026-12-10T01:40:00Z',
      started_at: '2026-12-10T01:40:00Z',
      ended_at: null,
      state: 'running',
      exit_kind: null,
      executor: 'gemini',
      receipt: null,
    });

    const qaJson = JSON.stringify([
      {
        question: '是否采用统一暗色悬浮缩放栏？',
        context: '手机 390px 触控方案',
        answer: '采用统一暗色悬浮栏（推荐）：\\n\\n1. 触控热区 >= 40px\\n2. 双击 1×↔2.5×',
      },
    ]);

    const inputs: TaskInput[] = [
      { id: 'in-qa', run_id: 'r2', text: qaJson, state: 'consumed', created_at: '2026-12-10T01:09:50Z' },
      { id: 'in-follow', run_id: 'r4', text: '继续补一张暗色模式 1920px 截图并同步 README。', state: 'consumed', created_at: '2026-12-10T01:39:50Z' },
      { id: 'in-queued', run_id: null, text: '完成后请顺手检查 CI 三项绿灯。', state: 'queued', created_at: '2026-12-10T01:41:00Z' },
    ];

    const detail = {
      task: BASE_TASK,
      runs: [r1, r2, r3, r4],
      inputs,
      approvals: [],
      review: {
        of: null,
        verdict: null,
        needs_review: true,
        blocked: null,
        escalations: [],
        reviews: [
          {
            id: 'rev-r2',
            title: '独立复核 R2',
            state: 'done',
            reason: null,
            verdict: {
              result: 'reject' as const,
              summary: '缺少 390px 触屏边界平移回归断言',
              run_id: 'r2',
              at: '2026-12-10T01:20:00Z',
              current: false,
            },
          },
        ],
      },
    } as unknown as TaskPage;

    const models = deriveRoundTurnModels(BASE_TASK, [r1, r2, r3, r4], inputs, detail, Date.parse('2026-12-10T01:42:00Z'));
    expect(models).toHaveLength(4);

    // R1: initial dispatch with normalized goal preview and zero bare ULIDs.
    expect(models[0]!.round).toBe(1);
    expect(models[0]!.triggerKind).toBe('initial');
    expect(models[0]!.instructionPreview).toContain('第一轮目标');
    expect(models[0]!.instructionPreview).not.toContain('01M98V18XR91F17M8NTRYQVMK0');
    expect(models[0]!.instructionPreview).not.toContain('\\n');
    expect(models[0]!.elapsed).toBe('3m 00s');

    // R2: approval_reply parsed cleanly from structured Q&A JSON with zero raw JSON brackets.
    expect(models[1]!.round).toBe(2);
    expect(models[1]!.triggerKind).toBe('approval_reply');
    expect(models[1]!.instructionPreview).toContain('是否采用统一暗色悬浮缩放栏');
    expect(models[1]!.instructionPreview).toContain('采用统一暗色悬浮栏');
    expect(models[1]!.instructionPreview).not.toContain('[{"question":');
    expect(models[1]!.instructionPreview).not.toContain('\\n');

    // R3: review_rework inheriting rejected review verdict summary when no explicit input was attached.
    expect(models[2]!.round).toBe(3);
    expect(models[2]!.triggerKind).toBe('review_rework');
    expect(models[2]!.instructionPreview).toContain('缺少 390px 触屏边界平移回归断言');
    expect(models[2]!.reviewNote).toContain('缺少 390px 触屏边界平移回归断言');

    // R4: followup instruction + live running state.
    expect(models[3]!.round).toBe(4);
    expect(models[3]!.triggerKind).toBe('followup');
    expect(models[3]!.status).toBe('running');
    expect(models[3]!.instructionPreview).toContain('暗色模式 1920px 截图');
    expect(models[3]!.elapsed).toBe('2m 00s');

    // Queued handoff inputs are separated cleanly.
    const queued = queuedInputsOf(inputs);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.id).toBe('in-queued');
  });

  test('never leaks bare 26-char ULID machine ids in round metadata', () => {
    const r1 = makeRun('r1', { machine_id: '01M9E725747SX9R1GP53TTTVPH', host: '01M9E725747SX9R1GP53TTTVPH' });
    const models = deriveRoundTurnModels(BASE_TASK, [r1], [], undefined);
    expect(models[0]!.machineLabel).toBeNull();
  });
});
