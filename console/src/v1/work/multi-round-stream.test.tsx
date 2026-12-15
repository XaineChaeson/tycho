// Guards Wave 2G Multi-Round Execution Stream behavior inside TaskDetailPane:
// - Explicit Round Turn Headers (`R1 · 初始派发`, `R2 · 拍板答复`, `R3 · 续跑指令`) with clean
//   2-line instruction previews and in-place Q&A / Markdown expansion (zero raw JSON / `\n`).
// - Historical rounds start collapsed without fetching `/events`; expanding loads on demand while
//   the live running round streams continuously.
// - `全部轮次 | 仅看当前轮` switcher appears ONLY for >= 2 rounds (hidden for single-round tasks).
// - Clicking Wave 2F ThreadCockpit round capsules (`R1` / `R2`) auto-expands and selects that round.
// - Queued follow-up inputs render cleanly in a `待下一轮接棒` tail handoff block.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open } from '@/test/harness';
import './index.tsx';

const NOW_ISO = new Date(Date.now() - 10 * 60_000).toISOString();
const EARLIER_ISO = new Date(Date.now() - 40 * 60_000).toISOString();
const MID_ISO = new Date(Date.now() - 25 * 60_000).toISOString();

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('multi-round stream renders turn headers, lazy-loads historical steps, links cockpit capsules, and shows queued handoff', async () => {
  const qaPayload = JSON.stringify([
    {
      question: '缩放倍率区间是否定在 1×–5× 且双击 2.5×？',
      context: '移动端触屏体验拍板',
      answer: '确认 **1×–5×** 区间与双击 `2.5×`，并确保按钮热区 `>= 40px`。',
    },
  ]);

  const task = {
    id: 't-multi',
    project_id: 'p1',
    title: 'Wave 2G 多轮常驻打磨',
    state: 'running',
    tier: 'standard',
    revision: 2,
    goal: '切换后的新任务目标',
    created_at: EARLIER_ISO,
    updated_at: NOW_ISO,
    thread_pinned: true,
    summary: { dot: 'running', text: '', counts: {}, leaf: true },
    assignment: { tier: 'standard', login_name: '主力 Codex', executor: 'codex', machine_name: 'srv47-210', placed_by: 'order', is_live: true },
  };

  const runs = [
    {
      instruction: { goal: '原定的灯箱手势', acceptance: '核对双指缩放', inputs: [], files: ['手势示例.png'] },
      id: 'run-1', task_id: 't-multi', task_revision: 1, login_id: null, host: 'srv47-210', session_ref: null,
      state: 'ended', exit_kind: 'completed', executor: 'codex',
      receipt: { status: 'waiting', summary: '第一轮已完成手势模型，待确认缩放倍率区间。' },
      error: null, created_at: EARLIER_ISO, started_at: EARLIER_ISO, ended_at: MID_ISO,
    },
    {
      id: 'run-2', task_id: 't-multi', task_revision: 1, login_id: null, host: 'srv47-210', session_ref: null,
      state: 'ended', exit_kind: 'completed', executor: 'claude',
      receipt: { status: 'done', summary: '第二轮已落地 1×–5× 与暗色悬浮条。' },
      error: null, created_at: MID_ISO, started_at: MID_ISO, ended_at: NOW_ISO,
    },
    {
      id: 'run-3', task_id: 't-multi', task_revision: 2, login_id: null, host: 'srv47-210', session_ref: null,
      state: 'running', exit_kind: null, executor: 'gemini',
      receipt: null,
      error: null, created_at: NOW_ISO, started_at: NOW_ISO, ended_at: null,
    },
  ];

  const { user, reads } = open('#/agents/p1/work?task=t-multi', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '控制台', sources: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [task], children: [] };
    if (path === '/api/tasks/t-multi') {
      return {
        task,
        work: task,
        children: [],
        runs,
        inputs: [
          { id: 'in-qa', run_id: 'run-2', text: qaPayload, state: 'consumed', created_at: MID_ISO },
          { id: 'in-follow', run_id: 'run-3', text: '第三轮请补齐多轮实时流分界与暗色实拍。', state: 'consumed', created_at: NOW_ISO },
          { id: 'in-next', run_id: null, text: '收尾前再跑一遍 docs:check 并确认零横向溢出。', state: 'queued', created_at: NOW_ISO },
        ],
        approvals: [],
        releases: { version: '1.3', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (path === '/api/runs/run-1/events') {
      return { events: [{ kind: 'tool.start', id: 'c1', category: 'read', name: 'read_file', title: '读 image-zoom-math.ts' }] };
    }
    if (path === '/api/runs/run-2/events') {
      return { events: [{ kind: 'tool.start', id: 'c2', category: 'edit', name: 'edit_file', title: '改 image-zoom-canvas.tsx' }] };
    }
    if (path === '/api/runs/run-3/events') {
      return { events: [{ kind: 'tool.start', id: 'c3', category: 'run', name: 'bash', title: 'npx vitest run multi-round-stream' }] };
    }
    return undefined;
  });

  const inspector = await screen.findByRole('complementary', { name: '任务检视页签' });
  await waitFor(() => expect(inspector.querySelector('[data-slot="task-live-stream"]')).not.toBeNull());
  const stream = inspector.querySelector('[data-slot="task-live-stream"]') as HTMLElement;

  // Mode toggle is shown for >= 2 rounds and defaults to `全部轮次`.
  const modeSwitch = within(stream).getByRole('group', { name: '执行流轮次显示模式' });
  expect(within(modeSwitch).getByRole('button', { name: '全部轮次' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(modeSwitch).getByRole('button', { name: '仅看当前轮' })).toHaveAttribute('aria-pressed', 'false');

  // All 3 rounds render with explicit trigger badges.
  const r1Card = stream.querySelector('[data-round-id="run-1"]') as HTMLElement;
  const r2Card = stream.querySelector('[data-round-id="run-2"]') as HTMLElement;
  const r3Card = stream.querySelector('[data-round-id="run-3"]') as HTMLElement;
  expect(r1Card.querySelector('[data-slot="round-trigger-badge"]')).toHaveTextContent('初始派发');
  expect(r2Card.querySelector('[data-slot="round-trigger-badge"]')).toHaveTextContent('拍板答复');
  expect(r3Card.querySelector('[data-slot="round-trigger-badge"]')).toHaveTextContent('续跑指令');

  // Historical R1 & R2 start collapsed (no eager /events fetch); active R3 starts expanded & streaming.
  expect(r1Card).toHaveAttribute('data-round-expanded', 'false');
  expect(r2Card).toHaveAttribute('data-round-expanded', 'false');
  expect(r3Card).toHaveAttribute('data-round-expanded', 'true');
  expect(await within(r3Card).findByText('npx vitest run multi-round-stream')).toBeVisible();
  expect(reads).toContain('/api/runs/run-3/events');
  expect(reads).not.toContain('/api/runs/run-1/events');
  expect(reads).not.toContain('/api/runs/run-2/events');

  // Zero raw JSON or literal `\n` leaks anywhere in inspector.
  expect(inspector.textContent).not.toContain('[{"question":');
  expect(inspector.textContent).not.toContain('\\n');

  expect(r1Card).toHaveTextContent('原定的灯箱手势');
  await user.click(within(r1Card).getByRole('button', { name: /展开指令/ }));
  expect(r1Card).toHaveTextContent('核对双指缩放');
  expect(r1Card).toHaveTextContent('手势示例.png');
  expect(r1Card).not.toHaveTextContent('切换后的新任务目标');
  expect(reads.filter(path => path.endsWith('/snapshot'))).toEqual([]);

  // Expand R2 instruction preview in-place -> renders formatted Q&A card.
  await user.click(within(r2Card).getByRole('button', { name: /展开指令/ }));
  expect(r2Card.querySelector('[data-slot="task-input-qa"]')).not.toBeNull();
  expect(within(r2Card).getByText('移动端触屏体验拍板')).toBeVisible();

  // Clicking R1 capsule in ThreadCockpit updates selection and lazily expands R1 steps.
  const cockpit = inspector.querySelector('[data-slot="v1-thread-cockpit"]') as HTMLElement;
  await user.click(within(cockpit).getByRole('button', { name: /查看第 1 轮/ }));
  expect(await within(r1Card).findByText('读 image-zoom-math.ts')).toBeVisible();
  expect(r1Card).toHaveAttribute('data-round-expanded', 'true');
  expect(r1Card).toHaveAttribute('data-round-selected', 'true');

  // Queued handoff block appears at stream tail with editable input (single instance, no duplication).
  const handoff = stream.querySelector('[data-slot="round-queued-handoff"]') as HTMLElement;
  expect(handoff).not.toBeNull();
  expect(handoff).toHaveTextContent('待下一轮接棒');
  expect(handoff).toHaveTextContent('收尾前再跑一遍 docs:check');
  expect(within(inspector).getAllByRole('button', { name: '编辑' })).toHaveLength(1);

  // Switch to `仅看当前轮` -> only currently selected R1 remains rendered.
  await user.click(within(modeSwitch).getByRole('button', { name: '仅看当前轮' }));
  expect(stream.querySelector('[data-round-id="run-1"]')).not.toBeNull();
  expect(stream.querySelector('[data-round-id="run-2"]')).toBeNull();
  expect(stream.querySelector('[data-round-id="run-3"]')).toBeNull();
});

test('single-round task hides the all/single mode switcher (Occam razor)', async () => {
  const task = {
    id: 't-single',
    project_id: 'p1',
    title: '单轮快修任务',
    state: 'running',
    goal: '单轮任务直接展示实时流',
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    summary: { dot: 'running', text: '', counts: {}, leaf: true },
  };
  open('#/agents/p1/work?task=t-single', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '控制台', sources: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [task], children: [] };
    if (path === '/api/tasks/t-single') {
      return {
        task,
        runs: [{ id: 'r-only', task_id: 't-single', task_revision: 1, state: 'running', executor: 'codex', host: 'srv-1', created_at: NOW_ISO }],
        inputs: [],
        approvals: [],
      };
    }
    if (path === '/api/runs/r-only/events') return { events: [] };
    return undefined;
  });

  const inspector = await screen.findByRole('complementary', { name: '任务检视页签' });
  await waitFor(() => expect(inspector.querySelector('[data-slot="task-live-stream"]')).not.toBeNull());
  expect(inspector.querySelector('[data-slot="stream-mode-switch"]')).toBeNull();
});
