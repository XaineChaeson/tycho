// Prevent unconditional ended-history flooding on graph view, floating top-left Load More, and row jumping on pagination.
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
    summary: { dot: state, text: '', counts: {}, leaf: true, ...(state === 'done' ? { ended_at: iso } : {}) },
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

test('default dispatch graph keeps 48h window, skips /api/tasks/ended, and never renders a floating Load More button', async () => {
  const { reads } = open('#/dispatch', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '核心平台', sources: [], logins: [], machines: [] }] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          makeTask('t-live', '近两小时活跃任务', 'running', 2),
          makeTask('t-recent', '十二小时前完结任务', 'done', 12),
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
  expect(screen.getByText('十二小时前完结任务')).toBeInTheDocument();
  // Cold ended history (>48h) is hidden on default graph open.
  expect(screen.queryByText('八天前冷历史任务')).toBeNull();
  // Graph view does NOT unconditionally fetch /api/tasks/ended.
  expect(reads.some(path => path.startsWith('/api/tasks/ended'))).toBe(false);
  // Zero floating "加载更多" button on graph view.
  expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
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

  const { user } = open('#/dispatch?view=list&history=1', (call) => {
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
