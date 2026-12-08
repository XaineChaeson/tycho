// Guards Agent Worklines (`#/v1/agents/:id/work`) Batch 2 contracts:
// - Compact single-row toolbar: Live List / Delegation Tree / Timeline three-view switch,
//   member filter (`全部 / 主智能体 / 分管`) shown only when `hasSubLeads`, Pinned Threads group,
//   Snooze mute, and Trigger.dev non-jumping live refresh.
// - On-demand right `V1WorkInspector` supporting Live Stream / Dispatch Diagnostics / Orca Diff
//   tabs and gating state writes behind native `<dialog>` confirmation with Cancel focused first.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { IDLE_STATE, open, shellStream } from '@/test/harness';

const NOW_ISO = new Date(Date.now() - 15 * 60_000).toISOString();

function makeWorkTask(id: string, title: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    project_id: 'p1',
    title,
    state,
    tier: 'standard',
    revision: 1,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    summary: { dot: state, text: '', counts: {}, leaf: true },
    assignment: {
      tier: 'standard',
      login_name: '主力 Codex',
      executor: 'codex',
      machine_name: 'kr-gpu-01',
      placed_by: 'order',
      is_live: state === 'running',
    },
    ...extra,
  };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('Agent Worklines switches across Live List / Delegation Tree / Timeline, groups pinned threads, and opens 3-tab inspector with Orca Diff', async () => {
  const pinnedTask = makeWorkTask('w-pinned', '长期性能守护线程', 'done', { thread_pinned: true, lead_id: null });
  const runningTask = makeWorkTask('w-run', '重构前端工作线页面', 'running', { lead_id: 'lead-fe', lead_name: '前端分管' });
  let tasks = [pinnedTask, runningTask];

  const { user, calls } = open('#/v1/agents/p1/work', (call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [{
          id: 'p1',
          name: '核心智能体',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          moving: 1,
          waiting: 0,
          active_leads: 1,
          leads: [{ id: 'lead-fe', name: '前端分管', state: 'active', placement_mode: 'host', active_tasks: 1 }],
        }],
      };
    }
    if (call.path === '/api/projects/p1/leads') {
      return {
        leads: [{
          id: 'lead-fe',
          project_id: 'p1',
          name: '前端分管',
          charter: '负责控制台',
          state: 'active',
          pinned: false,
          dormant_after_days: null,
          effective_dormant_days: 7,
          placement_mode: 'host',
          placement_machines: [],
          offline_policy: 'queue',
          local_access: 'readonly',
          default_source_id: null,
          default_machine_id: null,
          router_account: null,
          router_tier: null,
          grants_override: null,
          wiki_prefixes: [],
          sort_order: 0,
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
          last_active_at: NOW_ISO,
          dormant_at: null,
          retired_at: null,
          retire_reason: null,
          active_tasks: 1,
          open_decisions: 0,
          pending_messages: 0,
          host_machine_uid: null,
        }],
      };
    }
    if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    if (call.path === '/api/tasks/w-run') {
      return {
        task: { ...runningTask, goal: '重构工作线' },
        work: runningTask,
        children: [],
        runs: [{
          id: 'run-w1',
          task_id: 'w-run',
          task_revision: 1,
          login_id: null,
          login_name: '主力 Codex',
          host: 'kr-gpu-01',
          session_ref: null,
          state: 'running',
          exit_kind: null,
          executor: 'codex',
          receipt: null,
          error: null,
          created_at: NOW_ISO,
          started_at: NOW_ISO,
          ended_at: null,
        }],
        inputs: [],
        approvals: [],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (call.path === '/api/runs/run-w1/events') return { events: [] };
    if (call.path.startsWith('/api/tasks/w-run/diff')) {
      return {
        source: 'git',
        commit: 'abc123456789',
        base: '00000000',
        branch: 'feat/work-ui',
        truncated: false,
        files: [{
          path: 'console/src/v1/work/index.tsx',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '@@ -1,1 +1,2 @@\n export {};\n+export const ok = true;',
        }],
      };
    }
    if (call.path === '/api/tasks/w-run/interrupt' && call.method === 'POST') return { ok: true };
    if (call.path === '/api/projects/p1/triggers') {
      return { triggers: [], scheduled_tasks: [], recent: [], zone: 'Asia/Shanghai', min_interval_ms: 60_000, groups: [], leads: [] };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  // Pinned thread renders inside Pinned Threads group, and Member filter appears because hasSubLeads=true.
  expect(await screen.findByText('置顶常驻')).toBeInTheDocument();
  expect(screen.getByText('长期性能守护线程')).toBeInTheDocument();
  expect(screen.getByText('重构前端工作线页面')).toBeInTheDocument();

  const memberGroup = document.querySelector('[data-slot="v1-work-member-filter"]') as HTMLElement;
  expect(memberGroup).not.toBeNull();
  expect(within(memberGroup).getByRole('button', { name: '全部' })).toBeInTheDocument();
  expect(within(memberGroup).getByRole('button', { name: '主智能体' })).toBeInTheDocument();
  expect(within(memberGroup).getByRole('button', { name: '前端分管' })).toBeInTheDocument();

  // Trigger.dev non-jumping live refresh buffers brand-new workline behind pill.
  tasks = [
    makeWorkTask('w-new', '刚触发的新工作线', 'queued'),
    ...tasks,
  ];
  await act(async () => {
    shellStream().emit('changed', {});
  });
  expect(await screen.findByRole('button', { name: '新增 1 条任务 · 并入列表' })).toBeInTheDocument();
  expect(screen.queryByText('刚触发的新工作线')).toBeNull();

  // Open on-demand 3-tab inspector on running task, inspect Orca Diff tab, and verify native `<dialog>` write gate.
  await user.click(screen.getByRole('button', { name: /重构前端工作线页面/ }));
  const inspector = await screen.findByRole('complementary', { name: '任务检视页签' });
  await user.click(within(inspector).getByRole('tab', { name: '变更 Diff' }));
  expect(await within(inspector).findByText('console/src/v1/work/index.tsx')).toBeInTheDocument();

  // Interrupt button opens native `<dialog>` with Cancel autofocused.
  await user.click(within(inspector).getByRole('button', { name: '中断' }));
  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));
  await user.click(within(dialog!).getByRole('button', { name: '确认中断' }));
  await waitFor(() => expect(calls).toContainEqual({ path: '/api/tasks/w-run/interrupt', method: 'POST', body: {} }));

  // Switch cleanly to Delegation Tree and Timeline views.
  await user.click(screen.getByRole('tab', { name: '委派树' }));
  expect(document.querySelector('[data-slot="v1-delegation-tree"]')).not.toBeNull();

  await user.keyboard('{End}');
  expect(screen.getByRole('tab', { name: '时间轴' })).toHaveFocus();
  expect(document.querySelector('[data-slot="v1-timeline-panel"]')).not.toBeNull();
});

test('history stays collapsed until searched and reports stay bound to the selected round', async () => {
  const task = makeWorkTask('archive', '巡检记录 53', 'done', { resumable: true });
  const tasks = Array.from({ length: 53 }, (_, i) => i === 52 ? task : { ...task, id: 'old-' + i, title: '巡检记录 ' + i });
  const { user, reads } = open('#/agents/p1/work', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '试跑', sources: [], leads: [] }] };
    if (path === '/api/projects' || path === '/api/projects?view=sidebar') return { projects: [{ id: 'p1', name: '审校', sources: [], logins: [], machines: [] }] };
    if (path === '/api/tasks?top=1') return { tasks, children: [] };
    if (path === '/api/tasks/archive') return { task, runs: ['old', 'new'].map(id => ({
      id, state: 'ended', receipt: { status: 'done', summary: '结论 ' + id },
      report_files: [{ ref: 'report.md', name: 'report.md' }],
    })) };
    if (path.includes('/report?ref=')) return { text: path.includes('/old/') ? '上轮报告' : '本轮报告' };
    return undefined;
  });
  expect(await screen.findByRole('button', { name: '已结束的工作线' })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText('巡检记录 53')).toBeNull();
  await user.type(screen.getByRole('searchbox', { name: '搜索智能体工作线' }), '记录 53');
  const row = await screen.findByRole('button', { name: /巡检记录 53/ });
  await user.click(row);
  expect(await screen.findByText('结论 new')).toBeVisible();
  expect(reads).not.toContain('/api/runs/new/events');
  await user.click(screen.getByRole('button', { name: '查看报告 report.md' }));
  expect(await screen.findByText('本轮报告')).toBeVisible();
  await user.selectOptions(screen.getByRole('combobox', { name: '切换执行轮次' }), 'old');
  expect(await screen.findByText('结论 old')).toBeVisible();
  expect(screen.queryByText('本轮报告')).toBeNull();
  await user.click(screen.getByRole('button', { name: '查看报告 report.md' }));
  expect(await screen.findByText('上轮报告')).toBeVisible();
  expect(reads).toContain('/api/runs/old/report?ref=report.md');
  await user.click(screen.getByRole('button', { name: '关闭检视器' }));
  expect(row).toHaveFocus();
});

test('a task link from another lead cannot expose its interrupt control', async () => {
  const activeTask = makeWorkTask('another-task', '同智能体下的其他工作', 'running', { lead_id: 'another' });
  open('#/agents/p1/work?lead=selected&task=another-task', ({ path }) => {
    if (path === '/api/projects' || path === '/api/projects?view=sidebar') return { projects: [{ id: 'p1', name: '审校', sources: [], logins: [], machines: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [activeTask], children: [] };
    if (path === '/api/tasks/another-task') return { task: activeTask, runs: [] };
    return undefined;
  });
  expect(await screen.findByText('这项任务不属于当前智能体或分管。')).toBeVisible();
  expect(screen.queryByRole('button', { name: '中断' })).toBeNull();
});

test('opens and pages ended work that has aged out of the current work feed', async () => {
  const first = makeWorkTask('old-1', '历史甲', 'done');
  const second = makeWorkTask('old-2', '历史乙', 'done');
  const { user, reads } = open('#/agents/p1/work', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '试跑', sources: [], leads: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (path === '/api/tasks/ended?limit=50&project=p1') return { total: 2, works: [first], children: [], next: 'cursor' };
    if (path === '/api/tasks/ended?limit=50&project=p1&after=cursor') return { total: 2, works: [second], children: [], next: null };
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: /已结束的工作线/ }));
  await waitFor(() => expect(reads.filter(path => path.includes('ended'))).toContain('/api/tasks/ended?limit=50&project=p1'));
  expect(await screen.findByText('历史甲')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '加载更多' }));
  expect(await screen.findByText('历史乙')).toBeInTheDocument();
});
