// Prevent done/abandoned noise on default open-only dispatch, conflicting filter state across views/drawer,
// zero-active blank canvases, stale row actions, and unnecessary work on merge or pagination.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import * as lifecycle from '../work/thread-lifecycle';
import { deferred, go, IDLE_STATE, open, refusal, shellStream } from '@/test/harness';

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

for (const first of ['overview', 'listing', 'failed listing'] as const) {
  test(`cold list starts with the complete ordered snapshot after ${first}, then holds only live arrivals`, async () => {
    const late = deferred();
    const a = makeTask('a', '概览已有', 'running', 2);
    const b = makeTask('b', '同组较新', 'running', 1);
    const child = makeTask('c', '同批子项', 'running', 1, { parent_id: 'a' });
    let snapshot = { tasks: [a, b], children: [child] };
    const overview = { moving: [a], recent: [], state: IDLE_STATE };
    let ready = false;
    open('#/dispatch?view=list', ({ path }) => {
      if (path === '/api/overview') return first === 'listing' && !ready ? late.promise : overview;
      if (path === '/api/tasks?top=1') {
        if (first === 'failed listing' && !ready) throw refusal('列表暂时不可读', 503);
        return first === 'overview' && !ready ? late.promise : snapshot;
      }
    });
    const ids = () => [...document.querySelectorAll<HTMLElement>('[data-slot=v1-dispatch-row] [data-task-open]')].map(el => el.dataset.taskOpen);
    if (first === 'listing') await screen.findByText('同组较新');
    else await waitFor(() => expect(document.querySelector('[data-slot=v1-inline-metrics] button')).toHaveTextContent('1'));
    if (first === 'failed listing') await screen.findByText('列表暂时不可读');
    ready = true;
    await act(async () => {
      if (first === 'failed listing') shellStream().emit('changed', {});
      else late.resolve(first === 'listing' ? overview : snapshot);
    });
    await screen.findByText('概览已有');
    expect(ids()).toEqual(['b', 'a']);
    expect(screen.queryByText(/并入列表/)).toBeNull();
    const list = document.querySelector('[data-slot=v1-dispatch-list]')!;
    list.scrollTop = 44;
    snapshot = { tasks: [makeTask('live', '新增线程', 'running', 0), a, b], children: [child] };
    await act(async () => shellStream().emit('changed', {}));
    await screen.findByText('新增 1 条任务 · 并入列表');
    expect(ids()).toEqual(['b', 'a']);
    expect(list.scrollTop).toBe(44);
  });
}

test('project switches reuse the shell snapshot, while a failed refresh preserves the reading order', async () => {
  const a = makeTask('a', '一号任务', 'running', 2);
  const b = makeTask('b', '二号任务', 'running', 1, { project_id: 'p2' });
  const projects = ['p1', 'p2'].map(id => ({ id, name: id, sources: [], logins: [], machines: [], moving: 1 }));
  let tasks = [a, b];
  let failed = false;
  open('#/dispatch?view=list', ({ path }) => {
    if (path === '/api/projects') return { projects };
    if (path === '/api/tasks?top=1') {
      if (failed) throw refusal('暂时不能刷新', 503);
      return { tasks };
    }
  });
  await screen.findByText('二号任务');
  failed = true;
  for (const [id, title] of [['p1', '一号任务'], ['p2', '二号任务']] as const) {
    await go(`#/agents/${id}/work?view=list`);
    await waitFor(() => {
      const rows = document.querySelectorAll('[data-slot=v1-work-row]');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent(title);
    });
    expect(screen.queryByText(/并入列表/)).toBeNull();
  }
  await act(async () => shellStream().emit('changed', {}));
  await screen.findByText(/暂时不能刷新/);
  expect(document.querySelector('[data-slot=v1-work-row]')).toHaveTextContent('二号任务');
  failed = false;
  tasks = [makeTask('c', '二号新到', 'running', 0, { project_id: 'p2' }), b, a];
  await act(async () => shellStream().emit('changed', {}));
  await screen.findByText(/并入列表/);
  expect(document.querySelector('[data-slot=v1-work-row]')).toHaveTextContent('二号任务');
  expect(screen.queryByText('二号新到')).toBeNull();
});

for (const page of ['dispatch', 'agents/p1/work']) {
  for (const gap of [false, true]) {
    test(`${page} shows a new arrival when only the open inspector remains (empty interval: ${gap})`, async () => {
      let selected = makeTask('a', '原任务', 'running', 2);
      let tasks = [selected];
      const { user } = open(`#/${page}?view=list`, ({ path }) => {
        if (path === '/api/projects') return { projects: [{ id: 'p1', name: '测试项目', sources: [], logins: [], machines: [] }] };
        if (path === '/api/tasks?top=1') return { tasks };
        if (path === '/api/tasks/a') return { task: selected, work: selected, runs: [], children: [], inputs: [] };
      });
      const row = () => document.querySelector('[data-slot=v1-dispatch-row], [data-slot=v1-work-row]');
      await user.click((await screen.findByText('原任务')).closest('button')!);
      const inspector = await waitFor(() => {
        const el = document.querySelector('[data-slot=v1-thread-cockpit]');
        expect(el).toBeInTheDocument();
        return el!;
      });
      const change = async (items: typeof tasks) => {
        tasks = items;
        await act(async () => shellStream().emit('changed', {}));
      };
      selected = makeTask('a', '原任务已关闭', 'done', 1, { closed_at: new Date().toISOString() });
      if (gap) {
        await change([]);
        await waitFor(() => expect(document.querySelector('[data-slot=v1-open-empty]')).toBeInTheDocument());
      }
      const next = makeTask('b', '刚到的任务', 'running', 0);
      await change(gap ? [next] : [selected, next]);
      await waitFor(() => expect({
        row: row()?.querySelector('[data-task-open]')?.getAttribute('data-task-open'),
        empty: !!document.querySelector('[data-slot=v1-open-empty]'),
        pending: screen.queryByText(/并入列表/)?.textContent,
      }).toEqual({ row: 'b', empty: false, pending: undefined }));
      expect(row()).not.toHaveTextContent('原任务');
      expect(document.querySelector('[data-slot=v1-open-empty]')).toBeNull();
      expect(screen.queryByText(/并入列表/)).toBeNull();
      expect(inspector).toBeInTheDocument();
      expect(location.hash).toContain('task=a');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(inspector).not.toBeInTheDocument());
      expect(row()).toHaveTextContent('刚到的任务');
    });
  }
}

test('merging a reversed arrival reuses unchanged rows but follows fresh data, children and URL', async () => {
  const a = makeTask('a', '甲任务', 'ready', 2);
  const b = makeTask('b', '乙任务', 'ready', 1);
  const c = makeTask('c', '丙任务', 'ready', 0);
  let snapshot = { tasks: [a, b], children: [] as ReturnType<typeof makeTask>[] };
  const { user } = open('#/dispatch?view=list', ({ path }) => {
    if (path === '/api/tasks?top=1') return snapshot;
  });
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-task-open="${id}"]`)!;
  const refresh = () => act(async () => { shellStream().emit('changed', {}); });
  await screen.findByText('甲任务');
  const original = button('a');
  snapshot = { tasks: [c, b, a], children: [] };
  await refresh();
  const merge = await screen.findByRole('button', { name: /并入列表/ });
  const projection = vi.spyOn(lifecycle, 'deriveTaskMicroProjection');
  try {
    await user.click(merge);
    await screen.findByText('丙任务');
    expect(new Set(projection.mock.calls.map(([task]) => task.id))).toEqual(new Set(['c']));
    expect(button('a')).toBe(original);
  } finally {
    projection.mockRestore();
  }
  snapshot = {
    tasks: [c, { ...b, title: '乙任务已更名' }, a],
    children: [makeTask('d', '甲任务子项', 'held', 0, { parent_id: 'a' })],
  };
  await refresh();
  await screen.findByText('乙任务已更名');
  await user.click(await screen.findByRole('button', { name: /并入列表/ }));
  await user.click(await screen.findByRole('button', { name: /展开子任务.*甲任务/ }));
  await screen.findByText('甲任务子项');
  await go('#/dispatch?view=list&q=任务&run=old');
  await user.click(button('a'));
  await waitFor(() => expect(new URLSearchParams(location.hash.split('?')[1]).get('task')).toBe('a'));
  const params = new URLSearchParams(location.hash.split('?')[1]);
  expect(params.get('q')).toBe('任务');
  expect(params.has('run')).toBe(false);
});
