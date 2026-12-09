// Prevent done/abandoned noise on default open-only dispatch, conflicting filter state across views/drawer,
// zero-active blank canvases, floating top-left Load More, and row jumping on pagination.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { IDLE_STATE, open, shellStream } from '@/test/harness';

const HOUR = 3600_000;

function makeTask(id: string, title: string, state: string, hoursAgo: number, extra: Record<string, unknown> = {}) {
  const iso = new Date(Date.now() - hoursAgo * HOUR).toISOString();
  return {
    id,
    project_id: 'p1',
    title,
    state,
    tier: 'standard',
    revision: 1,
    created_at: iso,
    updated_at: iso,
    summary: { dot: state, text: '', counts: {}, leaf: true, ...(state === 'done' || state === 'abandoned' ? { ended_at: iso } : {}) },
    assignment: {
      tier: 'standard',
      login_name: '主力 Codex',
      executor: 'codex',
      machine_name: 'worker-01',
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

test('default dispatch opens in open-only mode across graph/swimlanes/list, stays synced with drawer, and skips /api/tasks/ended', async () => {
  const { user, reads } = open('#/dispatch', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '核心平台', sources: [], logins: [], machines: [] }] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          makeTask('t-live', '近两小时活跃任务', 'running', 2),
          makeTask('t-recent', '十二小时前完结任务', 'done', 12),
          makeTask('t-abandoned', '六小时前放弃任务', 'abandoned', 6),
          makeTask('t-cold', '八天前冷历史任务', 'done', 8 * 24),
        ],
        children: [],
      };
    }
    if (call.path.startsWith('/api/tasks/ended')) {
      return { works: [makeTask('t-ended', '翻页冷历史', 'done', 9 * 24)], children: [], next: 'page-2', total: 60 };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  expect(await screen.findByText('近两小时活跃任务')).toBeInTheDocument();
  // Default open-only hides done/abandoned tasks (both recent 48h and cold >48h).
  expect(screen.queryByText('十二小时前完结任务')).toBeNull();
  expect(screen.queryByText('六小时前放弃任务')).toBeNull();
  expect(screen.queryByText('八天前冷历史任务')).toBeNull();
  // Open-only does NOT fetch /api/tasks/ended and renders zero floating "加载更多".
  expect(reads.some(path => path.startsWith('/api/tasks/ended'))).toBe(false);
  expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();

  const topScope = screen.getByRole('group', { name: '线程范围' });
  expect(within(topScope).getByRole('button', { name: '未关闭' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(topScope).getByRole('button', { name: '最近 48h' })).toHaveAttribute('aria-pressed', 'false');
  expect(within(topScope).getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'false');

  // Switching to "最近 48h" reveals recent completed/abandoned tasks while keeping >48h cold tasks hidden.
  await user.click(within(topScope).getByRole('button', { name: '最近 48h' }));
  expect(await screen.findByText('十二小时前完结任务')).toBeInTheDocument();
  expect(screen.getByText('六小时前放弃任务')).toBeInTheDocument();
  expect(screen.queryByText('八天前冷历史任务')).toBeNull();
  expect(reads.some(path => path.startsWith('/api/tasks/ended'))).toBe(false);

  // Switching between Graph / Swimlanes / List preserves the selected 48h scope and keeps drawer in sync.
  await user.click(screen.getByRole('tab', { name: '列表' }));
  expect(await screen.findByText('十二小时前完结任务')).toBeInTheDocument();
  expect(within(topScope).getByRole('button', { name: '最近 48h' })).toHaveAttribute('aria-pressed', 'true');

  await user.click(screen.getByRole('button', { name: '展开或收起筛选栏' }));
  const drawer = document.querySelector('[data-slot="v1-dispatch-filters"]') as HTMLElement;
  expect(within(drawer).getByRole('button', { name: '最近 48h' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(within(drawer).getByRole('button', { name: '未关闭' }));
  await user.keyboard('{Escape}');
  expect(within(topScope).getByRole('button', { name: '未关闭' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText('十二小时前完结任务')).toBeNull();
});

test('zero-active scope renders restrained empty state with 48h count and one-click switch to recent completed', async () => {
  const { user } = open('#/dispatch', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '核心平台', sources: [], logins: [], machines: [] }] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          makeTask('done-1', '三小时前已完成任务一', 'done', 3),
          makeTask('done-2', '十小时前已完成任务二', 'done', 10),
          makeTask('cold-1', '六天前旧任务', 'done', 6 * 24),
        ],
        children: [],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  expect(await screen.findByText('当前无未关闭线程')).toBeInTheDocument();
  expect(screen.getByText('最近 48 小时已完成 2 项线程')).toBeInTheDocument();
  expect(screen.queryByText('三小时前已完成任务一')).toBeNull();

  // Clicking "查看最近已完成" immediately switches to `最近 48h` and reveals recent completions.
  await user.click(screen.getByRole('button', { name: '查看最近已完成' }));
  expect(await screen.findByText('三小时前已完成任务一')).toBeInTheDocument();
  expect(screen.getByText('十小时前已完成任务二')).toBeInTheDocument();
  expect(screen.queryByText('六天前旧任务')).toBeNull();
  const topScope = screen.getByRole('group', { name: '线程范围' });
  expect(within(topScope).getByRole('button', { name: '最近 48h' })).toHaveAttribute('aria-pressed', 'true');
});

test('open child under a closed parent keeps clean causal link in dispatch graph without dragging in closed siblings', async () => {
  open('#/dispatch?view=graph', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '核心平台', sources: [], logins: [], machines: [] }] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [makeTask('p-closed', '已完结父任务', 'done', 4)],
        children: [
          makeTask('s-closed-1', '已完结历史兄弟一', 'done', 3.5, { parent_id: 'p-closed' }),
          makeTask('s-closed-2', '已放弃历史兄弟二', 'abandoned', 3, { parent_id: 'p-closed' }),
          makeTask('c-running', '仍在跑的子任务', 'running', 0.5, { parent_id: 'p-closed' }),
        ],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  expect(await screen.findByText('仍在跑的子任务')).toBeInTheDocument();
  // Direct parent stays as causal anchor while closed siblings stay hidden.
  expect(screen.getByText('已完结父任务')).toBeInTheDocument();
  expect(screen.queryByText('已完结历史兄弟一')).toBeNull();
  expect(screen.queryByText('已放弃历史兄弟二')).toBeNull();
});

test('list pagination renders Load More inside v1-list-footer, keeps rendered prefix order stable, and preserves pendingNewIds', async () => {
  let activeTasks = [
    makeTask('active-1', '当前活跃任务一', 'running', 1),
  ];
  const page1 = [
    makeTask('hist-1', '历史任务甲', 'done', 5 * 24),
    makeTask('hist-2', '历史任务乙', 'done', 6 * 24),
  ];
  const page2 = [
    makeTask('hist-3', '历史任务丙', 'done', 7 * 24),
    makeTask('hist-4', '历史任务丁', 'done', 8 * 24),
  ];

  const { user } = open('#/dispatch?view=list&window=all', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '核心平台', sources: [], logins: [], machines: [] }] };
    if (call.path === '/api/tasks?top=1') return { tasks: activeTasks, children: [] };
    if (call.path === '/api/tasks/ended?limit=50') return { works: page1, children: [], next: 'cursor-2', total: 4 };
    if (call.path === '/api/tasks/ended?limit=50&after=cursor-2') return { works: page2, children: [], next: null, total: 4 };
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  expect(await screen.findByText('历史任务甲')).toBeInTheDocument();
  expect(screen.getByText('历史任务乙')).toBeInTheDocument();

  // "加载更多" lives strictly inside the scrollable list footer slot.
  const listContainer = document.querySelector('[data-slot="v1-dispatch-list"]') as HTMLElement;
  expect(listContainer).not.toBeNull();
  const footer = within(listContainer).getByRole('button', { name: '加载更多' }).closest('[data-slot="v1-list-footer"]');
  expect(footer).not.toBeNull();

  // Record initial row prefix order.
  const rowIds = () => [...listContainer.querySelectorAll<HTMLElement>('[data-task-open]')].map(el => el.dataset.taskOpen);
  const beforePrefix = rowIds();
  expect(beforePrefix).toEqual(['active-1', 'hist-1', 'hist-2']);

  // Trigger a live arrival so pendingNewIds becomes non-empty.
  activeTasks = [
    makeTask('live-new', '刚到达的实时任务', 'running', 0.1),
    ...activeTasks,
  ];
  await act(async () => {
    shellStream().emit('changed', {});
  });
  expect(await screen.findByRole('button', { name: '新增 1 条任务 · 并入列表' })).toBeInTheDocument();

  // Clicking "加载更多" appends page 2 WITHOUT changing prefix order AND WITHOUT clearing pendingNewIds!
  await user.click(within(listContainer).getByRole('button', { name: '加载更多' }));
  await waitFor(() => expect(screen.getByText('历史任务丁')).toBeInTheDocument());

  const afterIds = rowIds();
  expect(afterIds.slice(0, beforePrefix.length)).toEqual(beforePrefix);
  expect(afterIds).toEqual(['active-1', 'hist-1', 'hist-2', 'hist-3', 'hist-4']);
  // Pending live arrival banner is still intact!
  expect(screen.getByRole('button', { name: '新增 1 条任务 · 并入列表' })).toBeInTheDocument();
});
