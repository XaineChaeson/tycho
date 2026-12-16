// Prevents behavioral drift between the unified execution task pipeline (`execution-tasks.ts`)
// and the original per-view filtering/sorting/projection logic across Dispatch Graph, Swimlanes,
// and List — including same timestamps, duplicate titles, unknown states, revocation/archiving,
// project switching, stale/late ended-history responses, live add/close, virtualization, focus,
// browser history, and 390px mobile view switching.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { taskNeedsOwnerAttention, taskRecencyMs } from '@shared/task-semantics.ts';
import { ApiError, session } from '@/lib/api';
import { I18nProvider } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { Project, Task } from '@/lib/types';
import { deferred, go, open, refusal, shellStream } from '@/test/harness';
import { taskGroup, taskGroupOrder } from '../task-presentation';
import { activeAxis } from '../timeline/active-axis';
import { dispatchForest, relatedNodes } from '../timeline/dispatch-forest';
import { buildTraceLineageIndex, orderTraceLanes, traceLanes, traceLineage, traceLineageFromIndex } from '../timeline/trace-lanes';
import { countRecentEnded48h, dateWindow, inWorkScope } from './date-window';
import {
  buildTaskFactIndex,
  isAccessRevokedError,
  mergeHistoryFacts,
  orderTasksByGroup,
  parseReviewedTaskId,
  purgeRevokedQueryData,
  selectScopedTasks,
  summarizeTaskFacts,
  useExecutionPipeline,
} from './execution-tasks';
import { useTaskQuickAction } from './execution-shared';

const NOW_MS = Date.now();
const HOUR = 3600_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  const state = overrides.state ?? 'running';
  const createdMs = NOW_MS - 2 * HOUR;
  const startedMs = NOW_MS - 90 * 60_000;
  const endedMs = state === 'done' || state === 'abandoned' ? NOW_MS - 30 * 60_000 : null;
  return {
    id,
    project_id: 'p1',
    parent_id: null,
    lead_id: null,
    lead_name: null,
    title: `任务 ${id}`,
    state,
    tier: 'standard',
    revision: 1,
    created_at: iso(createdMs),
    updated_at: iso(endedMs ?? startedMs),
    finished_at: endedMs ? iso(endedMs) : null,
    closed_at: endedMs ? iso(endedMs) : null,
    summary: { dot: state, text: '', counts: {}, leaf: true, ...(endedMs ? { ended_at: iso(endedMs) } : {}) },
    assignment: {
      tier: 'standard',
      login_id: 'l-codex',
      login_name: '主力 Codex',
      executor: 'codex',
      machine_name: 'mbp-01',
      placed_by: 'order',
      is_live: state === 'running',
    },
    run_spans: [{
      id: `run-${id}`,
      round: 1,
      state: endedMs ? 'ended' : 'running',
      exit_kind: endedMs ? 'completed' : null,
      created_at: iso(createdMs + 30_000),
      started_at: iso(startedMs),
      ended_at: endedMs ? iso(endedMs) : null,
      host: 'mbp-01',
      login_name: '主力 Codex',
      executor: 'codex',
    }],
    ...overrides,
  } as Task;
}

// Reference implementation matching baseline 142f2014 dispatch/index.tsx & work/index.tsx verbatim.
function baselineGlobalPipeline(
  listingTasks: readonly Task[],
  listingChildren: readonly Task[],
  overviewMoving: readonly Task[],
  overviewRecent: readonly Task[],
  historyTasks: readonly Task[],
  archivedIds: ReadonlySet<string>,
  agentById: ReadonlyMap<string, Project>,
  opts: {
    params: URLSearchParams;
    nowMs: number;
    agentFilter: string;
    statusFilter: string;
    executorFilter: string;
    machineFilter: string;
    searchText: string;
  },
) {
  const win = dateWindow(opts.params, opts.nowMs);
  const map = new Map<string, Task>();
  for (const item of [...listingTasks, ...listingChildren, ...overviewMoving, ...overviewRecent, ...historyTasks]) {
    if (item.project_id && archivedIds.has(item.project_id)) continue;
    if (!map.has(item.id)) map.set(item.id, item);
  }
  const allTasks = [...map.values()].sort((a, b) => {
    const diff = taskGroupOrder.indexOf(taskGroup(a)) - taskGroupOrder.indexOf(taskGroup(b));
    if (diff !== 0) return diff;
    return taskRecencyMs(b) - taskRecencyMs(a);
  });
  const scopedPool = opts.agentFilter ? allTasks.filter((t) => t.project_id === opts.agentFilter) : allTasks;
  const recentEnded48hCount = countRecentEnded48h(scopedPool, win.recentCutoffMs);
  const kw = opts.searchText.trim().toLowerCase();
  const filtered = scopedPool.filter((task) => {
    if (!inWorkScope(task, win)) return false;
    if (opts.statusFilter === 'running' && task.state !== 'running') return false;
    if (opts.statusFilter === 'queued' && task.state !== 'queued') return false;
    if (opts.statusFilter === 'attention' && !taskNeedsOwnerAttention(task)) return false;
    if (opts.statusFilter === 'scheduled' && task.state !== 'waiting_timer') return false;
    if (opts.statusFilter === 'verify' && task.state !== 'needs_verification') return false;
    const ex = task.assignment?.executor ?? task.latest_run?.executor ?? '';
    if (opts.executorFilter && ex !== opts.executorFilter) return false;
    const mach = task.state === 'queued' ? task.machine_id ?? '' : task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host ?? '';
    if (opts.machineFilter && mach !== opts.machineFilter) return false;
    if (kw) {
      const agentName = task.project_id ? (agentById.get(task.project_id)?.name ?? '') : '';
      const haystack = `${task.id} ${task.title} ${agentName} ${ex} ${mach} ${task.assignment?.login_name ?? ''}`.toLowerCase();
      if (!haystack.includes(kw)) return false;
    }
    return true;
  });
  const graphTasks = filtered;
  const listTasks = taskGroupOrder.flatMap((g) => filtered.filter((t) => taskGroup(t) === g));
  const counts = {
    running: allTasks.filter((t) => t.state === 'running').length,
    queued: allTasks.filter((t) => t.state === 'queued').length,
    attention: allTasks.filter((t) => taskNeedsOwnerAttention(t)).length,
    scheduled: allTasks.filter((t) => t.state === 'waiting_timer').length,
    needsVerification: allTasks.filter((t) => t.state === 'needs_verification').length,
  };
  return { allTasks, scopedPool, recentEnded48hCount, filtered, graphTasks, listTasks, counts };
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-ui');
});

test('changing only the view or inspector reuses the scoped snapshot, changing the date or source does not', () => {
  const client = new QueryClient();
  const tasks = Array.from({ length: 1200 }, (_, i) => makeTask(String(i)));
  const filterPredicate = vi.fn(() => true);
  const { result, rerender } = renderHook(({ search, rows }) => useExecutionPipeline({
    params: new URLSearchParams(search), setParams: vi.fn(), hasListing: true, hasBaseError: false,
    baseSources: [rows], filterKeySuffix: '', filterPredicate, groupListTasks: true,
    ended: { project: '', lead: '', allowEnded: false },
  }), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    initialProps: { search: 'view=timeline', rows: tasks },
  });
  const visible = result.current.stable.visibleTasks;
  expect(visible).toHaveLength(1200);
  filterPredicate.mockClear();
  rerender({ search: 'view=list', rows: tasks });
  rerender({ search: 'view=list&task=1', rows: tasks });
  expect(filterPredicate.mock.calls.length).toBe(0);
  expect(result.current.stable.visibleTasks).toBe(visible);
  expect(result.current.selectedTaskSummary).toBe(tasks[1]);
  rerender({ search: 'view=list&to=2000-01-01', rows: tasks });
  expect(result.current.listTasks).toHaveLength(0);
  rerender({ search: 'view=list', rows: tasks });
  rerender({ search: 'view=list', rows: tasks.slice(1) });
  expect(result.current.listTasks).toHaveLength(1199);
});

describe('same-tree baseline vs candidate equivalence across all 3 dispatch views', () => {
  test('matches baseline ordered IDs, groups, counts, graph layout, and swimlanes under ties, duplicate titles, unknown states, and archived projects', () => {
    const sameTs = iso(NOW_MS - 45 * 60_000);
    const oldTs = iso(NOW_MS - 72 * HOUR);
    const archivedIds = new Set(['p-archived']);
    const projects: Project[] = [
      { id: 'p1', name: '核心平台', sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 2, waiting: 1 },
      { id: 'p2', name: '终端工具', sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 1, waiting: 0 },
      { id: 'p-archived', name: '已归档旧库', archived_at: oldTs, sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 0, waiting: 0 },
    ] as Project[];
    const agentById = new Map(projects.map((p) => [p.id, p]));

    const closedAncestor = makeTask('t-ancestor', {
      project_id: 'p1',
      title: '同名任务',
      state: 'done',
      updated_at: oldTs,
      closed_at: oldTs,
      summary: { dot: 'done', text: '', counts: {}, leaf: false, ended_at: oldTs },
    });
    const openChild = makeTask('t-open-child', {
      project_id: 'p1',
      parent_id: 't-ancestor',
      title: '同名任务',
      state: 'running',
      updated_at: sameTs,
    });
    const sameTimeA = makeTask('t-tie-a', {
      project_id: 'p1',
      title: '同名任务',
      state: 'running',
      updated_at: sameTs,
    });
    const sameTimeB = makeTask('t-tie-b', {
      project_id: 'p1',
      title: '同名任务',
      state: 'running',
      updated_at: sameTs,
    });
    const reviewTask = makeTask('t-review', {
      project_id: 'p1',
      parent_id: 't-ancestor',
      review_of_json: JSON.stringify({ task_id: 't-open-child', run_id: 'run-t-open-child' }),
      title: '独立复核同名任务',
      state: 'waiting_person',
      updated_at: sameTs,
    });
    const unknownStateTask = makeTask('t-unknown', {
      project_id: 'p1',
      title: '未来扩展状态',
      state: 'future_custom_state' as Task['state'],
      summary: { dot: 'future_custom_state' as Task['state'], text: '', counts: {}, leaf: true },
      updated_at: sameTs,
    });
    const pinnedOld = makeTask('t-pinned-old', {
      project_id: 'p1',
      title: '置顶常驻线',
      state: 'done',
      thread_pinned: true,
      updated_at: oldTs,
      closed_at: oldTs,
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: oldTs },
    });
    const otherProject = makeTask('t-p2', {
      project_id: 'p2',
      title: '同名任务',
      state: 'queued',
      machine_id: 'dm-01',
      updated_at: sameTs,
      assignment: { tier: 'light', login_id: 'l-gemini', login_name: 'Gemini', executor: 'gemini', machine_name: 'dm-01', placed_by: 'order', is_live: true },
    });
    const archivedTask = makeTask('t-archived', {
      project_id: 'p-archived',
      title: '不应泄漏的归档任务',
      state: 'running',
      updated_at: sameTs,
    });
    const historyTie = makeTask('t-history-tie', {
      project_id: 'p1',
      title: '历史同时间戳',
      state: 'done',
      updated_at: sameTs,
      closed_at: sameTs,
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: sameTs },
    });
    const historyBadDate = makeTask('t-history-nan', {
      project_id: 'p1',
      title: '异常时间戳历史',
      state: 'done',
      updated_at: 'not-a-date',
      closed_at: 'not-a-date',
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: 'not-a-date' },
    });
    const historyArchivedLeak = makeTask('t-archived-hist', {
      project_id: 'p-archived',
      title: '历史里也不应出现的归档任务',
      state: 'done',
      updated_at: sameTs,
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: sameTs },
    });

    const listingTasks = [closedAncestor, sameTimeA, sameTimeB, unknownStateTask, pinnedOld, otherProject, archivedTask];
    const listingChildren = [openChild, reviewTask];
    const historyTasks = [historyTie, historyBadDate, historyArchivedLeak, sameTimeA]; // duplicate sameTimeA must dedup

    for (const scenario of [
      { agentFilter: '', statusFilter: 'all', executorFilter: '', machineFilter: '', searchText: '', query: '' },
      { agentFilter: 'p1', statusFilter: 'all', executorFilter: '', machineFilter: '', searchText: '', query: '' },
      { agentFilter: 'p1', statusFilter: 'all', executorFilter: '', machineFilter: '', searchText: '', query: 'window=48h' },
      { agentFilter: 'p1', statusFilter: 'all', executorFilter: '', machineFilter: '', searchText: '', query: 'window=all' },
      { agentFilter: '', statusFilter: 'attention', executorFilter: '', machineFilter: '', searchText: '', query: 'window=all' },
      { agentFilter: '', statusFilter: 'all', executorFilter: 'gemini', machineFilter: 'dm-01', searchText: '同名', query: 'window=all' },
    ]) {
      const params = new URLSearchParams(scenario.query);
      const win = dateWindow(params, NOW_MS);
      const base = baselineGlobalPipeline(listingTasks, listingChildren, [], [], historyTasks, archivedIds, agentById, {
        params,
        nowMs: NOW_MS,
        ...scenario,
      });

      const baseIndex = buildTaskFactIndex([listingTasks, listingChildren], { excludeProjects: archivedIds, bucketByProject: true });
      const baseScoped = scenario.agentFilter ? (baseIndex.byProject.get(scenario.agentFilter) ?? []) : baseIndex.facts;
      const { scopedFacts, allExtras } = mergeHistoryFacts(baseScoped, baseIndex.byId, historyTasks, {
        excludeProjects: archivedIds,
        scopeProjectId: scenario.agentFilter || undefined,
      });
      const stats = summarizeTaskFacts([baseIndex.facts, allExtras]);
      const kw = scenario.searchText.trim().toLowerCase();
      const pred = (fact: typeof scopedFacts[number]) => {
        if (scenario.statusFilter === 'attention' && !fact.needsOwnerAttention) return false;
        if (scenario.executorFilter && fact.executor !== scenario.executorFilter) return false;
        if (scenario.machineFilter && fact.machine !== scenario.machineFilter) return false;
        if (kw) {
          const agentName = fact.task.project_id ? (agentById.get(fact.task.project_id)?.name ?? '') : '';
          return `${fact.task.id} ${fact.task.title} ${agentName} ${fact.executor} ${fact.machine} ${fact.task.assignment?.login_name ?? ''}`
            .toLowerCase()
            .includes(kw);
        }
        return true;
      };
      const { filteredTasks, recentEnded48hCount } = selectScopedTasks(scopedFacts, win, pred);
      const factById = new Map(baseIndex.byId);
      for (const f of allExtras) factById.set(f.task.id, f);
      const graphTasks = filteredTasks;
      const listTasks = orderTasksByGroup(filteredTasks, factById);

      expect(filteredTasks.map(t => t.id)).toEqual(base.filtered.map(t => t.id));
      expect(graphTasks.map(t => t.id)).toEqual(base.graphTasks.map(t => t.id));
      expect(listTasks.map(t => t.id)).toEqual(base.listTasks.map(t => t.id));
      expect(recentEnded48hCount).toBe(base.recentEnded48hCount);
      expect({
        running: stats.running,
        queued: stats.queued,
        attention: stats.attention,
        scheduled: stats.scheduled,
        needsVerification: stats.needsVerification,
      }).toEqual(base.counts);
      // Monotonic canonical input must preserve exact identity so `useTaskHierarchy` takes its O(1) fast path.
      expect(listTasks).toBe(filteredTasks);
      expect(filteredTasks.some(t => t.project_id === 'p-archived')).toBe(false);

      // Verify Dispatch Graph & Swimlanes produce identical topologies and lineage sets.
      const forestBase = dispatchForest(base.graphTasks);
      const forestCand = dispatchForest(graphTasks);
      expect(forestCand.nodes.map(n => [n.id, n.depth, n.rowStart, n.rowSpan])).toEqual(
        forestBase.nodes.map(n => [n.id, n.depth, n.rowStart, n.rowSpan]),
      );
      expect(forestCand.edges).toEqual(forestBase.edges);

      const lanesBase = orderTraceLanes(traceLanes(base.filtered, NOW_MS));
      const lanesCand = orderTraceLanes(traceLanes(filteredTasks, NOW_MS));
      expect(lanesCand.map(l => [l.task.id, l.displayDepth, l.sequence])).toEqual(
        lanesBase.map(l => [l.task.id, l.displayDepth, l.sequence]),
      );
      if (lanesCand.length > 0) {
        const idx = buildTraceLineageIndex(lanesCand);
        for (const lane of lanesCand) {
          expect(traceLineageFromIndex(idx, lane.task.id)).toEqual(traceLineage(lanesCand, lane.task.id));
        }
      }
    }

    expect(parseReviewedTaskId(reviewTask)).toBe('t-open-child');
    expect(parseReviewedTaskId(openChild)).toBeNull();
    expect(parseReviewedTaskId({ review_of_json: '{bad json' })).toBeNull();
    expect(relatedNodes(dispatchForest([closedAncestor, openChild, reviewTask]).edges, 't-review')).toEqual(
      new Set(['t-review', 't-open-child', 't-ancestor', 'owner:p1:']),
    );
  });

  test('purgeRevokedQueryData scrubs QueryClient cache, cancels in-flight stale 200, and preserves 403 error state', async () => {
    expect(isAccessRevokedError(new ApiError('denied', 403, {}))).toBe(true);
    expect(isAccessRevokedError(new ApiError('login', 401, {}))).toBe(true);
    expect(isAccessRevokedError(new ApiError('busy', 503, {}))).toBe(false);
    expect(isAccessRevokedError(new TypeError('Failed to fetch'))).toBe(false);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const oldTask = makeTask('t-cached', { title: '缓存旧任务' });
    client.setQueryData(['tasks'], { tasks: [oldTask], children: [] });
    client.setQueryData([PAGE, 'overview'], { moving: [oldTask], recent: [] });
    client.setQueryData([PAGE, 'task', 't-cached'], { task: oldTask });

    // Simulate a 403 error on ['tasks'] and an overlapping in-flight slow 200 on ended-tasks.
    const slowEnded = deferred<{ works: Task[]; children: Task[]; next: null; total: number }>();
    const pendingFetch = client.fetchQuery({
      queryKey: [PAGE, 'ended-tasks', 'p1'],
      queryFn: () => slowEnded.promise,
    }).catch(() => undefined);

    const tasksEntry = client.getQueryCache().find({ queryKey: ['tasks'] })!;
    const err403 = new ApiError('无权访问', 403, {});
    tasksEntry.setState({ status: 'error', error: err403 });
    // Before purge, TanStack Query still holds the stale 200 payload alongside the 403 error.
    expect(client.getQueryData(['tasks'])).toBeDefined();

    purgeRevokedQueryData(client, [['tasks'], [PAGE, 'overview'], [PAGE, 'ended-tasks'], [PAGE, 'task']]);

    expect(client.getQueryData(['tasks'])).toBeUndefined();
    expect(client.getQueryData([PAGE, 'overview'])).toBeUndefined();
    expect(client.getQueryData([PAGE, 'task', 't-cached'])).toBeUndefined();
    expect(tasksEntry.state.status).toBe('error');
    expect(tasksEntry.state.error).toBe(err403);

    // Resolving the cancelled slow 200 afterwards must NOT repopulate QueryClient cache.
    slowEnded.resolve({ works: [oldTask], children: [], next: null, total: 1 });
    await pendingFetch;
    expect(client.getQueryData([PAGE, 'ended-tasks', 'p1'])).toBeUndefined();
    client.clear();
  });

  test('activeAxis binary search matches exact linear projection across dense intervals and boundary values', () => {
    const start = NOW_MS - 24 * HOUR;
    const end = NOW_MS;
    const spans = Array.from({ length: 300 }, (_, i) => ({
      start: start + i * 240_000,
      end: start + i * 240_000 + 60_000,
    }));
    const axis = activeAxis(spans, start, end);
    expect(axis.breaks.length).toBeGreaterThan(50);

    // Monotonicity and round-trip invertibility across 400 probe points + boundary & NaN edge cases.
    let prev = -1;
    for (let i = 0; i <= 400; i++) {
      const t = start + ((end - start) * i) / 400;
      const p = axis.project(t);
      expect(p).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
      prev = p;
    }
    expect(axis.project(start - 10_000)).toBe(0);
    expect(axis.project(end + 10_000)).toBe(1);
    expect(axis.project(Number.NaN)).toBe(1);
    expect(axis.at(0)).toBeCloseTo(start, 3);
    expect(axis.at(1)).toBe(end);
    for (const r of [0.05, 0.25, 0.5, 0.73, 0.99]) {
      const time = axis.at(r);
      expect(axis.project(time)).toBeCloseTo(r, 6);
    }
  });
});

describe('interactive DOM contracts: stale responses, project switching, live add/close, revocation, focus, and 390px mobile', () => {
  const agents = [
    { id: 'p1', name: '项目甲', sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 2, waiting: 0 },
    { id: 'p2', name: '项目乙', sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 1, waiting: 0 },
  ];

  test('ignores stale late /api/tasks/ended response from previous project after switching projects', async () => {
    const p1Ended = deferred();

    const p1Open = makeTask('p1-open', { project_id: 'p1', title: '甲项目活跃', state: 'running' });
    const p2Open = makeTask('p2-open', { project_id: 'p2', title: '乙项目活跃', state: 'running' });
    const p1Old = makeTask('p1-old-late', { project_id: 'p1', title: '甲项目晚到历史', state: 'done', closed_at: iso(NOW_MS - 96 * HOUR), summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 96 * HOUR) } });
    const p2Old = makeTask('p2-old-fast', { project_id: 'p2', title: '乙项目及时历史', state: 'done', closed_at: iso(NOW_MS - 96 * HOUR), summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 96 * HOUR) } });

    const { user } = open('#/v1/dispatch?view=list&window=all&agent=p1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') return { tasks: [p1Open, p2Open], children: [] };
      if (call.path.startsWith('/api/tasks/ended')) {
        const u = new URL(call.path, 'http://local');
        if (u.searchParams.get('project') === 'p1') return p1Ended.promise;
        if (u.searchParams.get('project') === 'p2') return { works: [p2Old], children: [], next: null, total: 1 };
      }
      return undefined;
    });

    await screen.findByText('甲项目活跃');

    // Switch project from p1 -> p2 BEFORE p1's slow ended response arrives.
    await user.click(screen.getByRole('button', { name: '展开或收起筛选栏' }));
    const projectSelect = await screen.findByLabelText('全部智能体');
    await user.selectOptions(projectSelect, 'p2');
    await screen.findByText('乙项目及时历史');

    // Now resolve the stale p1 response late and assert zero contamination of p2's list.
    await act(async () => {
      p1Ended.resolve({ works: [p1Old], children: [], next: null, total: 1 });
      await Promise.resolve();
    });
    expect(screen.getByText('乙项目活跃')).toBeVisible();
    expect(screen.getByText('乙项目及时历史')).toBeVisible();
    expect(screen.queryByText('甲项目晚到历史')).not.toBeInTheDocument();
  });

  test('live task addition buffers in list mode, closure removes from open scope, and Escape restores row focus', async () => {
    let currentTasks: Task[] = [
      makeTask('t-live-1', { project_id: 'p1', title: '初始运行任务', state: 'running' }),
    ];

    const { user, reads } = open('#/v1/dispatch?view=list&agent=p1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') return { tasks: currentTasks, children: [] };
      if (call.path.startsWith('/api/tasks/t-live-1/dispatch-diagnostics')) {
        return { task_id: 't-live-1', candidates: [], latest_run: null };
      }
      if (call.path === '/api/tasks/t-live-1') {
        return {
          task: currentTasks[0],
          work: currentTasks[0],
          runs: [],
          children: [],
          inputs: [],
          approvals: [],
          releases: { packages: [], intent: null, last: null },
          deliverables: [],
          summary: currentTasks[0]?.summary,
          review: { of: null, verdict: null, reviews: [], needs_review: false, blocked: null, gate: null, escalations: [] },
        };
      }
      return undefined;
    });

    const rowBtn = await screen.findByRole('button', { name: /初始运行任务/ });
    await user.click(rowBtn);
    await waitFor(() => expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeTruthy());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeNull());
    expect(document.activeElement?.getAttribute('data-task-open')).toBe('t-live-1');

    // Live SSE arrival adds a second running task: list buffers it in PendingNewBanner without jumping.
    currentTasks = [
      makeTask('t-live-2', { project_id: 'p1', title: '实时新增任务', state: 'running', updated_at: iso(NOW_MS) }),
      ...currentTasks,
    ];
    await act(async () => shellStream().emit('changed', {}));
    const banner = await screen.findByRole('button', { name: /新增 1 条任务/ });
    expect(screen.queryByText('实时新增任务')).not.toBeInTheDocument();
    await user.click(banner);
    await screen.findByText('实时新增任务');

    // Now close both tasks via SSE: open scope empties cleanly without calling /api/tasks/ended.
    const doneAt = iso(NOW_MS);
    currentTasks = currentTasks.map((t) => ({
      ...t,
      state: 'done',
      closed_at: doneAt,
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: doneAt },
    }));
    await act(async () => shellStream().emit('changed', {}));
    const empty = await screen.findByText('当前无未关闭线程');
    expect(empty).toBeVisible();
    expect(reads.filter(p => p.startsWith('/api/tasks/ended'))).toHaveLength(0);
  });

  test.each(['agents/p1/work', 'dispatch'])('list in %s keeps folded descendants in the matched total and activity', async path => {
    const root = makeTask('root', { state: 'done' });
    const children = Array.from({ length: 8 }, (_, i) => makeTask('child' + i, { state: 'done', parent_id: root.id }));
    children.push(makeTask('grand', { state: 'needs_verification', parent_id: 'child0' }));
    const { user } = open('#/v1/' + path + '?view=list&window=all', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/projects/p1/team') return { leads: [] };
      if (call.path === '/api/tasks?top=1') return { tasks: [root], children };
      if (call.path.startsWith('/api/tasks/ended')) return { works: [], children: [], next: null };
      return undefined;
    });
    const expand = await screen.findByRole('button', { name: '展开子任务 · 任务 root' });
    const summary = () => expect(document.querySelector('[data-slot="list-task-count"]')).toHaveTextContent('10 项任务 · 1 待核实');
    summary();
    await user.click(expand);
    await user.click(await screen.findByRole('button', { name: '展开子任务 · 任务 child0' }));
    expect(screen.getByText('任务 grand')).toBeVisible();
    summary();
  });

  test('virtualizes >50 rows on Agent Worklines list and Swimlanes without breaking section counts or view switches', async () => {
    const denseTasks = Array.from({ length: 120 }, (_, i) =>
      makeTask(`t-dense-${String(i).padStart(3, '0')}`, {
        project_id: 'p1',
        title: `批量线程 ${i + 1}`,
        state: i < 2 ? 'running' : 'queued',
        updated_at: iso(NOW_MS - i * 60_000),
      }),
    );

    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1200 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 680 });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.hasAttribute('data-index') ? 44 : 680; },
    });
    try {
      const { user } = open('#/v1/agents/p1/work?view=list', (call) => {
        if (call.path === '/api/projects') return { projects: agents };
        if (call.path === '/api/projects/p1/team') return { leads: [] };
        if (call.path === '/api/tasks?top=1') return { tasks: denseTasks, children: [] };
        return undefined;
      });

      const activeSection = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-slot="v1-work-active"]');
        expect(el).toBeTruthy();
        return el!;
      });
      // Header count reflects all 120 tasks while DOM mounts only the virtualized viewport slice (< 45).
      expect(within(activeSection).getByText('120')).toBeVisible();
      const mountedWorkRows = activeSection.querySelectorAll('[data-slot="v1-work-row"]').length;
      expect(mountedWorkRows).toBeGreaterThan(0);
      expect(mountedWorkRows).toBeLessThan(45);

      // Switch to Swimlanes: virtualized lane count is also bounded while total header count reports 120.
      await user.click(screen.getByRole('tab', { name: '泳道时间线' }));
      const timeline = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-slot="v1-timeline-panel"]');
        expect(el).toBeTruthy();
        return el!;
      });
      expect(within(timeline).getByText('120 项任务')).toBeVisible();
      const mountedLanes = timeline.querySelectorAll('.execution-lane-row').length;
      expect(mountedLanes).toBeGreaterThan(0);
      expect(mountedLanes).toBeLessThan(45);

      // Switch to Dispatch Graph and verify view switch works cleanly.
      await user.click(screen.getByRole('tab', { name: '派发图' }));
      await waitFor(() => expect(document.querySelector('[data-slot="dispatch-graph"]')).toBeTruthy());
    } finally {
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
      else delete (HTMLElement.prototype as { offsetHeight?: unknown }).offsetHeight;
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      else delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
    }
  });

  function makeTaskPage(task: Task, summaryText: string) {
    const detailedTask = { ...task, goal: '当前修订' };
    return {
      task: detailedTask,
      work: detailedTask,
      runs: (task.run_spans ?? []).map((span, i) => ({
        id: span.id,
        instruction: { goal: i === 0 ? summaryText : '新一轮', acceptance: null, inputs: [], files: [] },
        round: i + 1,
        state: span.state,
        exit_kind: span.exit_kind ?? null,
        created_at: span.created_at,
        started_at: span.started_at,
        ended_at: span.ended_at,
        host: span.host ?? 'mbp-01',
        login_name: span.login_name ?? '主力 Codex',
        executor: task.assignment?.executor ?? 'codex',
        receipt: null,
        report_files: [],
      })),
      children: [],
      inputs: [],
      approvals: [],
      releases: { packages: [], intent: null, last: null },
      deliverables: [],
      summary: task.summary,
      review: { of: null, verdict: null, reviews: [], needs_review: false, blocked: null, gate: null, escalations: [] },
    };
  }

  test('Global Dispatch 200 -> 403 revocation purges tasks, history, counts, detail, actions, and rejects late stale 200 across all 3 views', async () => {
    const runTask = makeTask('t-sec-run', { project_id: 'p1', title: '受控运行任务', state: 'running' });
    const attnTask = makeTask('t-sec-attn', { project_id: 'p1', title: '受控待确认任务', state: 'waiting_person' });
    const recentTask = makeTask('t-sec-recent', {
      project_id: 'p1',
      title: '受控近期完成任务',
      state: 'done',
      closed_at: iso(NOW_MS - 30 * 60_000),
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 30 * 60_000) },
    });
    const endedTask = makeTask('t-sec-ended', {
      project_id: 'p1',
      title: '受控归档历史任务',
      state: 'done',
      closed_at: iso(NOW_MS - 96 * HOUR),
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 96 * HOUR) },
    });
    const lateStaleTask = makeTask('t-late-200', { project_id: 'p1', title: '晚到过期任务绝不可回流', state: 'running' });
    const lateStaleEnded = makeTask('t-late-ended', {
      project_id: 'p1',
      title: '晚到过期历史绝不可回流',
      state: 'done',
      closed_at: iso(NOW_MS - 120 * HOUR),
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 120 * HOUR) },
    });

    let phase: 'ok' | 'slow' | 'revoked' = 'ok';
    const slowTasks = deferred<{ tasks: Task[]; children: Task[] }>();
    const slowOverview = deferred<Record<string, unknown>>();
    const slowEnded = deferred<{ works: Task[]; children: Task[]; next: null; total: number }>();

    const { user } = open('#/v1/dispatch?view=list&window=all&agent=p1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') {
        if (phase === 'ok') return { tasks: [runTask, attnTask], children: [] };
        if (phase === 'slow') return slowTasks.promise;
        throw refusal('无权访问该项目任务', 403);
      }
      if (call.path === '/api/overview') {
        if (phase === 'ok') {
          return { counts: { waiting: 1, moving: 1, ready: 1 }, approvals: [], moving: [runTask], recent: [recentTask] };
        }
        if (phase === 'slow') return slowOverview.promise;
        throw refusal('无权访问该项目任务', 403);
      }
      if (call.path.startsWith('/api/tasks/ended')) {
        if (phase === 'ok') return { works: [endedTask], children: [], next: null, total: 1 };
        if (phase === 'slow') return slowEnded.promise;
        throw refusal('无权访问该项目历史', 403);
      }
      if (call.path === '/api/tasks/t-sec-run') {
        if (phase === 'revoked') throw refusal('无权访问该任务详情', 403);
        return makeTaskPage(runTask, '绝密调度正文');
      }
      if (call.path.startsWith('/api/tasks/t-sec-run/dispatch-diagnostics')) {
        if (phase === 'revoked') throw refusal('无权访问派发诊断', 403);
        return { task_id: 't-sec-run', candidates: [], latest_run: null };
      }
      return undefined;
    });

    // Step 1: initial 200 renders tasks, history, counts, and open detail inspector.
    const rowBtn = await screen.findByRole('button', { name: /受控运行任务/ });
    await screen.findByText('受控待确认任务');
    await screen.findByText('受控归档历史任务');
    await user.click(rowBtn);
    await screen.findByText('绝密调度正文');
    const metricsBar = document.querySelector<HTMLElement>('[data-slot="v1-inline-metrics"]')!;
    expect(within(metricsBar).getByRole('button', { name: /1.*运行/ })).toBeInTheDocument();
    expect(within(metricsBar).getByRole('button', { name: /1.*待办/ })).toBeInTheDocument();

    // Step 2: start an in-flight slow 200 refetch, then immediately revoke (403) via SSE changed.
    phase = 'slow';
    await act(async () => shellStream().emit('changed', {}));
    await new Promise((r) => setTimeout(r, 320));

    phase = 'revoked';
    await act(async () => shellStream().emit('changed', {}));

    await screen.findByText('无权访问该项目任务');
    // Must surface direct refusal, NOT the transient stale banner.
    expect(screen.queryByText(/仍显示上次结果|可能过期/)).not.toBeInTheDocument();

    // Zero old titles, history, detail, actionable controls, or non-zero task counts may remain.
    for (const leaked of ['受控运行任务', '受控待确认任务', '受控近期完成任务', '受控归档历史任务', '绝密调度正文']) {
      expect(screen.queryByText(leaked)).not.toBeInTheDocument();
    }
    expect(document.querySelectorAll('[data-slot="v1-dispatch-row"]')).toHaveLength(0);
    expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeNull();
    expect(within(metricsBar).getByRole('button', { name: /0.*运行/ })).toBeInTheDocument();
    expect(within(metricsBar).getByRole('button', { name: /0.*待办/ })).toBeInTheDocument();

    // Step 3: resolve all earlier slow 200 responses AFTER 403 — zero stale resurrection!
    await act(async () => {
      slowTasks.resolve({ tasks: [lateStaleTask], children: [] });
      slowOverview.resolve({ counts: { waiting: 0, moving: 1, ready: 0 }, approvals: [], moving: [lateStaleTask], recent: [] });
      slowEnded.resolve({ works: [lateStaleEnded], children: [], next: null, total: 1 });
      await Promise.resolve();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('晚到过期任务绝不可回流')).not.toBeInTheDocument();
    expect(screen.queryByText('晚到过期历史绝不可回流')).not.toBeInTheDocument();
    expect(document.querySelectorAll('[data-slot="v1-dispatch-row"]')).toHaveLength(0);

    // Step 4: verify Graph and Swimlanes also show zero stale data when switching views while revoked.
    await user.click(screen.getByRole('tab', { name: '派发图' }));
    expect(document.querySelector('[data-slot="dispatch-graph"]')).toBeNull();
    expect(screen.queryByText('受控运行任务')).not.toBeInTheDocument();
    expect(screen.queryByText('晚到过期任务绝不可回流')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '泳道时间线' }));
    expect(document.querySelector('[data-slot="v1-timeline-panel"]')).toBeNull();
    expect(screen.queryByText('受控运行任务')).not.toBeInTheDocument();
    expect(screen.queryByText('晚到过期任务绝不可回流')).not.toBeInTheDocument();
  });

  test('Agent Worklines 200 -> 403 revocation purges all 3 views, section counts, history, detail, and rejects late stale 200', async () => {
    const runTask = makeTask('t-w-run', { project_id: 'p1', title: '分管受控运行', state: 'running' });
    const attnTask = makeTask('t-w-attn', { project_id: 'p1', title: '分管受控待确认', state: 'waiting_person' });
    const endedTask = makeTask('t-w-ended', {
      project_id: 'p1',
      title: '分管受控历史',
      state: 'done',
      closed_at: iso(NOW_MS - 96 * HOUR),
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 96 * HOUR) },
    });
    const lateEnded = makeTask('t-w-late', {
      project_id: 'p1',
      title: '分管晚到历史绝不可回流',
      state: 'done',
      closed_at: iso(NOW_MS - 120 * HOUR),
      summary: { dot: 'done', text: '', counts: {}, leaf: true, ended_at: iso(NOW_MS - 120 * HOUR) },
    });

    let phase: 'ok' | 'slow' | 'revoked' = 'ok';
    const slowEnded = deferred<{ works: Task[]; children: Task[]; next: null; total: number }>();

    const { user } = open('#/v1/agents/p1/work?view=list&window=all', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/projects/p1/team') return { leads: [] };
      if (call.path === '/api/tasks?top=1') {
        if (phase === 'revoked') throw refusal('无权查看此智能体线程', 403);
        return { tasks: [runTask, attnTask], children: [] };
      }
      if (call.path.startsWith('/api/tasks/ended')) {
        if (phase === 'ok') return { works: [endedTask], children: [], next: null, total: 1 };
        if (phase === 'slow') return slowEnded.promise;
        throw refusal('无权查看此智能体历史', 403);
      }
      if (call.path === '/api/tasks/t-w-run') {
        if (phase === 'revoked') throw refusal('无权查看该线程详情', 403);
        return makeTaskPage(runTask, '分管绝密详情');
      }
      return undefined;
    });

    const rowBtn = await screen.findByRole('button', { name: /分管受控运行/ });
    await screen.findByText('分管受控待确认');
    await screen.findByText('分管受控历史');
    await user.click(rowBtn);
    await screen.findByText('分管绝密详情');

    // Start slow ended fetch, then revoke via SSE changed.
    phase = 'slow';
    await act(async () => shellStream().emit('changed', {}));
    await new Promise((r) => setTimeout(r, 320));

    phase = 'revoked';
    await act(async () => shellStream().emit('changed', {}));

    await screen.findByText('无权查看此智能体线程');
    expect(screen.queryByText(/仍显示上次结果|可能过期/)).not.toBeInTheDocument();
    for (const leaked of ['分管受控运行', '分管受控待确认', '分管受控历史', '分管绝密详情']) {
      expect(screen.queryByText(leaked)).not.toBeInTheDocument();
    }
    expect(document.querySelectorAll('[data-slot="v1-work-row"]')).toHaveLength(0);
    expect(document.querySelector('[data-slot="v1-work-active"]')).toBeNull();
    expect(document.querySelector('[data-slot="v1-work-attention"]')).toBeNull();
    expect(document.querySelector('[data-slot="v1-work-history"]')).toBeNull();
    expect(document.querySelector('[data-slot="v1-work-inspector"]')).toBeNull();

    await act(async () => {
      slowEnded.resolve({ works: [lateEnded], children: [], next: null, total: 1 });
      await Promise.resolve();
    });
    expect(screen.queryByText('分管晚到历史绝不可回流')).not.toBeInTheDocument();

    // Switching to Graph and Swimlanes while revoked must also remain completely blank of old tasks.
    await user.click(screen.getByRole('tab', { name: '派发图' }));
    expect(document.querySelector('[data-slot="dispatch-graph"]')).toBeNull();
    expect(screen.queryByText('分管受控运行')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '泳道时间线' }));
    expect(document.querySelector('[data-slot="v1-timeline-panel"]')).toBeNull();
    expect(screen.queryByText('分管受控运行')).not.toBeInTheDocument();
  });

  test('TaskDetailPane 200 -> 403 hides revoked detail without falling back to taskSummary; 401 triggers login and clears view', async () => {
    const task = makeTask('t-det-sec', { project_id: 'p1', title: '详情受控任务', state: 'running' });
    let detailStatus: 200 | 403 = 200;
    let listStatus: 200 | 401 = 200;
    const toLoginSpy = vi.spyOn(session, 'toLogin').mockImplementation(() => undefined);

    try {
      const { user } = open('#/v1/dispatch?view=list&agent=p1', (call) => {
        if (call.path === '/api/projects') return { projects: agents };
        if (call.path === '/api/tasks?top=1') {
          if (listStatus === 401) throw refusal('需要登录', 401);
          return { tasks: [task], children: [] };
        }
        if (call.path === '/api/tasks/t-det-sec') {
          if (detailStatus === 403) throw refusal('该任务详情已撤销访问权限 /private/token=secret', 403);
          return makeTaskPage(task, '仅授权可见的详情正文');
        }
        return undefined;
      });

      const rowBtn = await screen.findByRole('button', { name: /详情受控任务/ });
      await user.click(rowBtn);
      await screen.findByText('仅授权可见的详情正文');
      expect(screen.getByPlaceholderText(/补充|追问|输入/)).toBeVisible();

      // Revoke detail endpoint only while list remains 200.
      detailStatus = 403;
      await act(async () => shellStream().emit('changed', {}));

      await screen.findByText('无权查看或操作此线程');
      expect(screen.queryByText(/token=secret/)).not.toBeInTheDocument();
      expect(screen.queryByText('仅授权可见的详情正文')).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText(/补充|追问|输入/)).not.toBeInTheDocument();
      expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeNull();

      // Now expire session (401) on list -> invokes session.toLogin and clears list rows.
      listStatus = 401;
      await act(async () => shellStream().emit('changed', {}));
      await waitFor(() => expect(toLoginSpy).toHaveBeenCalled());
      await waitFor(() => expect(document.querySelectorAll('[data-slot="v1-dispatch-row"]')).toHaveLength(0));
      expect(screen.queryByText('详情受控任务')).not.toBeInTheDocument();
    } finally {
      toLoginSpy.mockRestore();
    }
  });

  test('transient 503 failure keeps non-sensitive stale tasks and detail visible with stale banner', async () => {
    const task = makeTask('t-transient', { project_id: 'p1', title: '短暂故障保留任务', state: 'running' });
    let fail503 = false;

    const { user } = open('#/v1/dispatch?view=list&agent=p1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') {
        if (fail503) throw refusal('后端暂时繁忙', 503);
        return { tasks: [task], children: [] };
      }
      if (call.path === '/api/tasks/t-transient') {
        if (fail503) throw refusal('详情暂时繁忙', 503);
        return makeTaskPage(task, '短暂故障保留正文');
      }
      return undefined;
    });

    const rowBtn = await screen.findByRole('button', { name: /短暂故障保留任务/ });
    await user.click(rowBtn);
    await screen.findByText('短暂故障保留正文');

    fail503 = true;
    await act(async () => shellStream().emit('changed', {}));

    // Stale banner must appear while both list row and detail content remain readable.
    await screen.findByText(/后端暂时繁忙/);
    expect(document.querySelectorAll('[data-slot="v1-dispatch-row"]')).toHaveLength(1);
    expect(screen.getByText('短暂故障保留正文')).toBeVisible();
  });

  test('mobile 390px view switches across graph (tree layout), swimlanes, and list while preserving scope and history', async () => {
    const mobileTasks = [
      makeTask('m-1', { project_id: 'p1', title: '移动端任务一', state: 'running' }),
      makeTask('m-2', { project_id: 'p1', parent_id: 'm-1', title: '移动端任务二', state: 'queued' }),
    ];
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 390 });
    try {
      const { user } = open('#/v1/dispatch?view=graph&agent=p1', (call) => {
        if (call.path === '/api/projects') return { projects: agents };
        if (call.path === '/api/tasks?top=1') return { tasks: mobileTasks, children: [] };
        return undefined;
      });
      const graph = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-slot="dispatch-graph"]');
        expect(el).toBeTruthy();
        return el!;
      });
      expect(graph.getAttribute('data-layout')).toBe('tree');
      expect(within(graph).getByText('移动端任务一')).toBeVisible();

      await user.click(screen.getByRole('tab', { name: '泳道时间线' }));
      await waitFor(() => expect(document.querySelector('[data-slot="v1-timeline-panel"]')).toBeTruthy());
      expect(screen.getByText('移动端任务一')).toBeVisible();

      await user.click(screen.getByRole('tab', { name: '列表' }));
      await waitFor(() => expect(document.querySelector('[data-slot="v1-dispatch-list"]')).toBeTruthy());
      expect(screen.getByText('移动端任务一')).toBeVisible();
      expect(window.location.hash).toContain('view=list');
      expect(window.location.hash).toContain('agent=p1');
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    }
  });

  test('real browser back and forward restore task, run, original filters, and focus on Swimlanes', async () => {
    const histTask = makeTask('t-hist', {
      project_id: 'p1',
      title: '历史栈核验任务',
      state: 'running',
      run_spans: [
        {
          id: 'run-hist-1',
          state: 'ended',
          exit_kind: 'completed',
          created_at: iso(NOW_MS - 45 * 60_000),
          started_at: iso(NOW_MS - 44 * 60_000),
          ended_at: iso(NOW_MS - 30 * 60_000),
          host: 'mbp-01',
          login_name: '主力 Codex',
        },
        {
          id: 'run-hist-2',
          state: 'running',
          exit_kind: null,
          created_at: iso(NOW_MS - 20 * 60_000),
          started_at: iso(NOW_MS - 18 * 60_000),
          ended_at: null,
          host: 'mbp-01',
          login_name: '主力 Codex',
        },
      ],
    });
    const hiddenTask = makeTask('t-other', { project_id: 'p1', title: '不匹配筛选任务', state: 'running' });

    const { user } = open('#/v1/dispatch?view=timeline&agent=p1&window=48h&q=%E5%8E%86%E5%8F%B2%E6%A0%88', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') return { tasks: [histTask, hiddenTask], children: [] };
      if (call.path.startsWith('/api/tasks/ended')) return { works: [], children: [], next: null, total: 0 };
      if (call.path === '/api/tasks/t-hist') return makeTaskPage(histTask, '历史栈任务详情');
      return undefined;
    });

    await screen.findByText('历史栈核验任务');
    expect(screen.queryByText('不匹配筛选任务')).not.toBeInTheDocument();

    // Push entry 1: click Round 1 bar.
    const round1Btn = await screen.findByRole('button', { name: /轮次 1/ });
    await user.click(round1Btn);
    await waitFor(() => {
      expect(window.location.hash).toContain('task=t-hist');
      expect(window.location.hash).toContain('run=run-hist-1');
    });
    await screen.findByText('历史栈任务详情');

    // Push entry 2: click Round 2 bar.
    const round2Btn = await screen.findByRole('button', { name: /轮次 2/ });
    await user.click(round2Btn);
    await waitFor(() => expect(window.location.hash).toContain('run=run-hist-2'));

    // Real history.back() #1 -> restores task=t-hist & run=run-hist-1 with original filter preserved.
    await act(async () => { window.history.back(); });
    await waitFor(() => {
      expect(window.location.hash).toContain('task=t-hist');
      expect(window.location.hash).toContain('run=run-hist-1');
      expect(window.location.hash).toContain('agent=p1');
      expect(window.location.hash).toContain('window=48h');
    });
    expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeTruthy();
    expect(screen.queryByText('不匹配筛选任务')).not.toBeInTheDocument();

    // Move focus inside the inspector (simulating real interaction) before navigating back
    // so unmounting the inspector would lose focus to <body> unless DetailSurface restores it.
    const inspector = document.querySelector<HTMLElement>('[data-slot="v1-dispatch-inspector"]')!;
    const insideBtn = within(inspector).getByRole('button', { name: '关闭检视器' });
    insideBtn.focus();
    expect(document.activeElement).toBe(insideBtn);

    // Real history.back() #2 -> closes inspector, keeps original filters, and restores focus to task opener.
    await act(async () => { window.history.back(); });
    await waitFor(() => {
      expect(window.location.hash).not.toContain('task=');
      expect(window.location.hash).not.toContain('run=');
      expect(window.location.hash).toContain('agent=p1');
      expect(window.location.hash).toContain('window=48h');
      expect(window.location.hash).toContain('view=timeline');
    });
    await waitFor(() => expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeNull());
    expect(document.activeElement?.getAttribute('data-task-open')).toBe('t-hist');
    expect(screen.queryByText('不匹配筛选任务')).not.toBeInTheDocument();

    // Real history.forward() -> re-opens inspector with task=t-hist & run=run-hist-1 and preserves filters.
    await act(async () => { window.history.forward(); });
    await waitFor(() => {
      expect(window.location.hash).toContain('task=t-hist');
      expect(window.location.hash).toContain('run=run-hist-1');
      expect(window.location.hash).toContain('agent=p1');
      expect(window.location.hash).toContain('window=48h');
    });
    await waitFor(() => expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeTruthy());
    expect(screen.queryByText('不匹配筛选任务')).not.toBeInTheDocument();
  });

  test('v72 hold_kind bucketing stays consistent across pipeline index, counts, and all 3 views', () => {
    const ownerPaused = makeTask('t-hold-paused', {
      project_id: 'p1', title: '主人主动暂停', state: 'held', hold_kind: 'owner_paused', attention_owner: 'none',
    });
    const envWaiting = makeTask('t-hold-env', {
      project_id: 'p1', title: '等待机器恢复', state: 'held', hold_kind: 'env_waiting', attention_owner: 'none',
    });
    const techBlocked = makeTask('t-hold-tech', {
      project_id: 'p1', title: '技术阻塞待修复', state: 'held', hold_kind: 'technical_blocked', attention_owner: 'none',
    });
    const needsApproval = makeTask('t-hold-approval', {
      project_id: 'p1', title: '等待主人审批', state: 'held', hold_kind: 'needs_owner_approval', attention_owner: 'owner',
    });

    const idx = buildTaskFactIndex([[ownerPaused, envWaiting, techBlocked, needsApproval]]);
    expect(idx.byId.get('t-hold-approval')?.group).toBe('attention');
    expect(idx.byId.get('t-hold-approval')?.needsOwnerAttention).toBe(true);
    for (const id of ['t-hold-paused', 't-hold-env', 't-hold-tech']) {
      expect(idx.byId.get(id)?.group).toBe('active');
      expect(idx.byId.get(id)?.needsOwnerAttention).toBe(false);
    }
    const summary = summarizeTaskFacts([idx.facts]);
    expect(summary.attention).toBe(1);
    const ordered = orderTasksByGroup(idx.facts.map((f) => f.task), idx.byId);
    expect(ordered[0]!.id).toBe('t-hold-approval');
  });

  test('TaskDetailPane preserves WP1 resume expected_model_version CAS and MODEL_BATCH_CONFLICT alongside 200 -> 403 revocation purge', async () => {
    const heldTask = makeTask('t-cas-1', {
      project_id: 'p1',
      title: 'CAS 恢复与撤权任务',
      state: 'held',
      hold_kind: 'needs_owner_approval',
      attention_owner: 'owner',
    });
    let revoked = false;
    let resumeAttempts = 0;
    const postedResumes: Record<string, unknown>[] = [];

    const { user } = open('#/v1/dispatch?task=t-cas-1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') return { tasks: [heldTask], children: [] };
      if (call.path.startsWith('/api/tasks/ended')) return { works: [], children: [], next: null, total: 0 };
      if (call.path === '/api/tasks/t-cas-1/chat-model') {
        if (revoked) throw refusal('已撤权', 403);
        return { selection: { executor: 'claude', model: 'sonnet', effort: 'high' }, version: 7, groups: [], requested: {} };
      }
      if (call.path === '/api/tasks/t-cas-1') {
        if (revoked) throw refusal('访问权限已撤销', 403);
        return {
          ...makeTaskPage(heldTask, '敏感任务摘要正文'),
          worker_model: { executor: 'claude', model: 'sonnet', effort: 'high' },
          worker_model_version: 7,
          inputs: [
            {
              id: 'in-queued-1',
              task_id: 't-cas-1',
              text: '排队中的私密补充',
              state: 'queued',
              created_at: iso(NOW_MS - 10_000),
              actor: 'owner',
              worker_model: { executor: 'codex', model: 'gpt-5', effort: 'medium' },
              kind: 'followup',
            },
          ],
        };
      }
      if (call.method === 'POST' && call.path === '/api/tasks/t-cas-1/resume') {
        resumeAttempts += 1;
        postedResumes.push((call.body ?? {}) as Record<string, unknown>);
        if (resumeAttempts === 1) {
          throw refusal('排队输入模型冲突', 409, { code: 'MODEL_BATCH_CONFLICT' });
        }
        return { ok: true };
      }
      return undefined;
    });

    await screen.findByText('敏感任务摘要正文');
    const inspector = document.querySelector<HTMLElement>('[data-slot="v1-dispatch-inspector"]')!;
    const resumeBtn = within(inspector).getByRole('button', { name: '恢复执行' });
    await user.click(resumeBtn);

    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '确认续跑' }));
    expect(postedResumes[0]).toEqual({ expected_model_version: 7 });

    // 409 MODEL_BATCH_CONFLICT reveals both WP1 resolution buttons.
    const overrideBtn = await within(dialog).findByRole('button', { name: '改为当前选择并继续' });
    expect(within(dialog).getByRole('button', { name: '按原输入模型继续' })).toBeInTheDocument();
    await user.click(overrideBtn);
    await waitFor(() => expect(postedResumes).toHaveLength(2));
    expect(postedResumes[1]).toEqual({
      expected_model_version: 7,
      model_selection: { executor: 'claude', model: 'sonnet', effort: 'high' },
      override_queued_inputs: true,
    });

    // Now revoke 200 -> 403 and confirm zero stale WP1 detail/inputs leak.
    revoked = true;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
    await waitFor(() => {
      expect(screen.queryByText('敏感任务摘要正文')).not.toBeInTheDocument();
      expect(screen.queryByText('排队中的私密补充')).not.toBeInTheDocument();
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('无权查看或操作此线程');
  });

  test('Agent Worklines archive confirmation clears old title/error on 403/401 SSE refresh, blocks stale POST, ignores re-auth, and clears on scope switch', async () => {
    const doneTask = makeTask('t-done-secret', {
      project_id: 'p1',
      title: '已完成机密归档任务',
      state: 'done',
      thread_archived_at: null,
    });
    const p2Task = makeTask('t-p2-open', {
      project_id: 'p2',
      title: '另一项目普通任务',
      state: 'running',
    });
    let tasksStatus: 200 | 403 | 401 = 200;
    let endedStatus: 200 | 403 = 200;
    let archiveAttempts = 0;
    let archiveFailOnce = true;
    const toLogin = vi.spyOn(session, 'toLogin').mockImplementation(() => {});

    try {
      const { user } = open('#/agents/p1/work?view=list&window=all', (call) => {
        if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects: agents };
        if (call.path === '/api/projects/p1/leads' || call.path === '/api/projects/p2/leads') return { leads: [] };
        if (call.path === '/api/tasks?top=1') {
          if (tasksStatus === 403) throw refusal('访问权限已撤回', 403);
          if (tasksStatus === 401) throw refusal('请重新登录', 401);
          return { tasks: [p2Task], children: [] };
        }
        if (call.path.startsWith('/api/tasks/ended')) {
          if (endedStatus === 403) throw refusal('历史访问已撤回', 403);
          if (call.path.includes('project=p1')) return { works: [doneTask], children: [], next: null, total: 1 };
          return { works: [], children: [], next: null, total: 0 };
        }
        if (call.method === 'POST' && call.path === '/api/tasks/t-done-secret/thread') {
          archiveAttempts += 1;
          if (archiveFailOnce) {
            archiveFailOnce = false;
            throw refusal('临时归档写入失败', 500);
          }
          return { ok: true };
        }
        return undefined;
      });

      await screen.findByText('已完成机密归档任务');
      const moreBtn = screen.getByRole('button', { name: '更多' });
      await user.click(moreBtn);
      await user.click(await screen.findByRole('menuitem', { name: '归档线程' }));

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('已完成机密归档任务')).toBeInTheDocument();

      // Trigger a transient write error so error state is also populated inside the dialog.
      await user.click(within(dialog).getByRole('button', { name: '归档线程' }));
      expect(await within(dialog).findByText('临时归档写入失败')).toBeInTheDocument();
      expect(archiveAttempts).toBe(1);

      // 200 -> 403 via SSE refresh: dialog, stale title, and stale error must vanish immediately.
      tasksStatus = 403;
      await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.queryByText('已完成机密归档任务')).not.toBeInTheDocument();
        expect(screen.queryByText('临时归档写入失败')).not.toBeInTheDocument();
      });
      expect(archiveAttempts).toBe(1);

      // Re-authorization (403 -> 200) must NOT resurface the cleared dialog or prior error.
      tasksStatus = 200;
      await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
      await screen.findByText('已完成机密归档任务');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByText('临时归档写入失败')).not.toBeInTheDocument();

      // 200 -> 401 via SSE refresh also clears dialog immediately without sending POST.
      await user.click(screen.getByRole('button', { name: '更多' }));
      await user.click(await screen.findByRole('menuitem', { name: '归档线程' }));
      expect(await screen.findByRole('dialog')).toBeInTheDocument();
      tasksStatus = 401;
      await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.queryByText('已完成机密归档任务')).not.toBeInTheDocument();
      });
      expect(toLogin).toHaveBeenCalled();
      expect(archiveAttempts).toBe(1);

      // Re-open after 200, then ended-tasks 403 alone (while /api/tasks stays 200) must also clear archive dialog.
      tasksStatus = 200;
      await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
      await screen.findByText('已完成机密归档任务');
      await user.click(screen.getByRole('button', { name: '更多' }));
      await user.click(await screen.findByRole('menuitem', { name: '归档线程' }));
      expect(await screen.findByRole('dialog')).toBeInTheDocument();
      endedStatus = 403;
      await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.queryByText('已完成机密归档任务')).not.toBeInTheDocument();
      });
      expect(archiveAttempts).toBe(1);

      // Re-open on p1, then switch scope to p2 -> old confirmation must disappear cleanly.
      endedStatus = 200;
      await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
      await screen.findByText('已完成机密归档任务');
      await user.click(screen.getByRole('button', { name: '更多' }));
      await user.click(await screen.findByRole('menuitem', { name: '归档线程' }));
      expect(await screen.findByRole('dialog')).toBeInTheDocument();
      await act(async () => {
        window.location.hash = '#/agents/p2/work?view=list&window=all';
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await screen.findByText('另一项目普通任务');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByText('已完成机密归档任务')).not.toBeInTheDocument();
      expect(archiveAttempts).toBe(1);
    } finally {
      toLogin.mockRestore();
    }
  });

  test('TaskDetailPane clears quick-action dialog on 403 without resurfacing on re-auth, ignores late in-flight responses without false cancellation, and preserves WP1 CAS', async () => {
    const heldTask = makeTask('t-det-rev', {
      project_id: 'p1',
      title: '详情待续跑机密任务',
      state: 'held',
      hold_kind: 'needs_owner_approval',
      attention_owner: 'owner',
    });
    let detailStatus: 200 | 403 = 200;
    let pendingResume: ReturnType<typeof deferred<unknown>> | null = null;
    const postedBodies: Record<string, unknown>[] = [];
    let nextConflict = false;

    const { user } = open('#/v1/dispatch?task=t-det-rev', (call) => {
      if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects: agents };
      if (call.path === '/api/tasks?top=1') return { tasks: [heldTask], children: [] };
      if (call.path.startsWith('/api/tasks/ended')) return { works: [], children: [], next: null, total: 0 };
      if (call.path === '/api/tasks/t-det-rev/chat-model') {
        if (detailStatus === 403) throw refusal('详情权限已撤回', 403);
        return { selection: { executor: 'claude', model: 'sonnet', effort: 'high' }, version: 5, groups: [], requested: {} };
      }
      if (call.path === '/api/tasks/t-det-rev') {
        if (detailStatus === 403) throw refusal('详情权限已撤回', 403);
        return {
          ...makeTaskPage(heldTask, '详情机密正文'),
          worker_model: { executor: 'claude', model: 'sonnet', effort: 'high' },
          worker_model_version: 5,
        };
      }
      if (call.method === 'POST' && call.path === '/api/tasks/t-det-rev/resume') {
        postedBodies.push((call.body ?? {}) as Record<string, unknown>);
        if (pendingResume) return pendingResume.promise;
        if (nextConflict) {
          nextConflict = false;
          throw refusal('排队输入模型冲突', 409, { code: 'MODEL_BATCH_CONFLICT' });
        }
        return { ok: true };
      }
      return undefined;
    });

    await screen.findByText('详情机密正文');
    const inspector = () => document.querySelector<HTMLElement>('[data-slot="v1-dispatch-inspector"]')!;
    await user.click(within(inspector()).getByRole('button', { name: '恢复执行' }));
    expect(within(await screen.findByRole('dialog')).getByText(/详情待续跑机密任务/)).toBeInTheDocument();

    // 200 -> 403 hides detail and MUST clear confirmAction so re-auth (403 -> 200) never resurfaces it.
    detailStatus = 403;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByText('详情机密正文')).not.toBeInTheDocument();
    });

    detailStatus = 200;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
    await screen.findByText('详情机密正文');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Start an in-flight POST, revoke while in-flight -> dialog clears with NO false cancellation error;
    // then settle the late POST with 409 -> re-auth must stay clean and allow a fresh WP1 CAS resume.
    pendingResume = deferred();
    await user.click(within(inspector()).getByRole('button', { name: '恢复执行' }));
    const inFlightDialog = await screen.findByRole('dialog');
    await user.click(within(inFlightDialog).getByRole('button', { name: '确认续跑' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));

    detailStatus = 403;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryAllByRole('alert').map((el) => el.textContent ?? '').join(' ')).not.toMatch(/取消|Abort/i);

    // Late 409 rejection from pre-revocation in-flight POST must be ignored silently.
    const lateRef = pendingResume;
    pendingResume = null;
    await act(async () => {
      lateRef.reject(refusal('迟到冲突', 409, { code: 'MODEL_BATCH_CONFLICT' }));
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    detailStatus = 200;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'], project_id: 'p1' }));
    await screen.findByText('详情机密正文');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('迟到冲突')).not.toBeInTheDocument();

    // Fresh normal resume + 409 MODEL_BATCH_CONFLICT override still works cleanly after recovery.
    nextConflict = true;
    await user.click(within(inspector()).getByRole('button', { name: '恢复执行' }));
    const freshDialog = await screen.findByRole('dialog');
    await user.click(within(freshDialog).getByRole('button', { name: '确认续跑' }));
    const overrideBtn = await within(freshDialog).findByRole('button', { name: '改为当前选择并继续' });
    await user.click(overrideBtn);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(postedBodies[1]).toEqual({ expected_model_version: 5 });
    expect(postedBodies[2]).toEqual({
      expected_model_version: 5,
      model_selection: { executor: 'claude', model: 'sonnet', effort: 'high' },
      override_queued_inputs: true,
    });
  });

  test('dispatch returns to the exact accept button, respects moved focus and never submits on dismissal', async () => {
    const tasks = ['one', 'two'].map(id => makeTask(id, { state: 'ready', title: '同名交付' }));
    const posts: string[] = [];
    const { user } = open('#/dispatch?view=list', call => {
      if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
      if (call.method === 'POST') posts.push(call.path);
    });
    const [, trigger] = await screen.findAllByRole('button', { name: '验收' });
    await user.click(trigger!);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    const tab = screen.getByRole('tab', { name: '列表' });
    tab.focus();
    fireEvent(screen.getByRole('dialog'), new Event('cancel'));
    expect(tab).toHaveFocus();
    expect(posts.filter(path => path.endsWith('/accept'))).toEqual([]);
  });

  test.each([403, 409])('dispatch keeps the keyboard inside a refused confirmation (%i)', async status => {
    const response = deferred<never>();
    const { user } = open('#/dispatch?view=list', call => {
      if (call.path === '/api/tasks?top=1') return { tasks: [makeTask('one', { state: 'ready' })], children: [] };
      if (call.path === '/api/tasks/one/accept') return response.promise;
    });
    const trigger = await screen.findByRole('button', { name: '验收' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: '确认验收' });
    await user.click(submit);
    expect(submit).toBeDisabled();
    // Chromium drops focus when the submitting control becomes disabled.
    submit.blur();
    await act(async () => response.reject(refusal('请重新核对', status)));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('请重新核对');
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveFocus();
  });

  test('Tab from the list skips mounted rows above the sticky header', async () => {
    const tasks = ['outside', 'visible'].map(id => makeTask(id, { state: 'ready' }));
    const { user } = open('#/dispatch?view=list', call => {
      if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    });
    const list = await screen.findByRole('region', { name: '列表' });
    const [first, next] = within(list).getAllByRole('button', { name: '展开实时执行流' });
    vi.spyOn(first!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -50, 20, 20));
    vi.spyOn(next!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40, 20, 20));
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    vi.spyOn(list.firstElementChild!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 26));
    list.focus();
    await user.tab();
    expect(next).toHaveFocus();
  });

  test('dispatch does not refocus a replacement action or a different task after a live update', async () => {
    let tasks = [makeTask('one', { state: 'ready' }), makeTask('two', { state: 'queued' })];
    const { user } = open('#/dispatch?view=list', call => {
      if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    });
    await user.click(await screen.findByRole('button', { name: '验收' }));
    tasks = [makeTask('one', { state: 'running' }), tasks[1]!];
    await act(async () => shellStream().emit('changed', { domains: ['tasks'] }));
    await screen.findByRole('button', { name: '中断' });
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(screen.getByRole('region', { name: '列表' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '中断' }));
    tasks = [];
    await act(async () => shellStream().emit('changed', { domains: ['tasks'] }));
    await screen.findByText('当前无未关闭线程');
    expect(screen.getByRole('tab', { name: '列表' })).toHaveFocus();
  });

  test('a filter can remove the opener while another row still offers the same action', async () => {
    const tasks = ['one', 'two'].map(id => makeTask(id, { state: 'ready' }));
    const { user } = open('#/dispatch?view=list', call => {
      if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    });
    const title = await screen.findByRole('button', { name: /任务 one/ });
    title.focus();
    await user.tab();
    await user.keyboard('{Enter}');
    await go('#/dispatch?view=list&q=two');
    await waitFor(() => expect(title).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /任务 two/ })).toBeVisible();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(screen.getByRole('region', { name: '列表' })).toHaveFocus();
  });

  test('Global Dispatch List clears quick-action dialog on ended-history 403, full 403/401, and agent scope switch', async () => {
    const p1Running = makeTask('t-disp-run', {
      project_id: 'p1',
      title: '派发运行机密任务',
      state: 'running',
    });
    const p2Running = makeTask('t-disp-p2', {
      project_id: 'p2',
      title: '派发二号项目任务',
      state: 'running',
    });
    let tasksStatus: 200 | 403 = 200;
    let endedStatus: 200 | 403 = 200;
    let interruptPosts = 0;

    const { user } = open('#/v1/dispatch?view=list&window=all&agent=p1', (call) => {
      if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects: agents };
      if (call.path === '/api/tasks?top=1') {
        if (tasksStatus === 403) throw refusal('派发列表已撤权', 403);
        return { tasks: [p1Running, p2Running], children: [] };
      }
      if (call.path.startsWith('/api/tasks/ended')) {
        if (endedStatus === 403) throw refusal('派发历史已撤权', 403);
        return { works: [], children: [], next: null, total: 0 };
      }
      if (call.method === 'POST' && call.path === '/api/tasks/t-disp-run/interrupt') {
        interruptPosts += 1;
        return { ok: true };
      }
      return undefined;
    });

    await screen.findByText('派发运行机密任务');
    await user.click(screen.getByRole('button', { name: '中断' }));
    expect(within(await screen.findByRole('dialog')).getByText(/派发运行机密任务/)).toBeInTheDocument();

    // Ended-history 403 while /api/tasks stays 200 keeps DispatchTaskList mounted -> must still clear dialog!
    endedStatus = 403;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    expect(screen.getByRole('tab', { name: '列表' })).toHaveFocus();
    // Re-auth must not resurface old dialog; once ended-history recovers, fresh actions work again.
    endedStatus = 200;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'] }));
    await waitFor(() => expect(screen.queryByText('派发历史已撤权')).not.toBeInTheDocument());
    await screen.findByText('派发运行机密任务');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Switching agent scope (?agent=p1 -> ?agent=p2) while dialog is open must clear p1 confirmation immediately.
    await user.click(screen.getByRole('button', { name: '中断' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await act(async () => {
      window.location.hash = '#/dispatch?view=list&window=all&agent=p2';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await screen.findByText('派发二号项目任务');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('派发运行机密任务')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '列表' })).toHaveFocus();

    // Full listing 403 -> 200 cleanly removes dialog and does not resurface it.
    await act(async () => {
      window.location.hash = '#/v1/dispatch?view=list&window=all&agent=p1';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await screen.findByText('派发运行机密任务');
    await user.click(screen.getByRole('button', { name: '中断' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    tasksStatus = 403;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('tab', { name: '列表' })).toHaveFocus();
    tasksStatus = 200;
    await act(async () => shellStream().emit('changed', { domains: ['tasks'] }));
    await screen.findByText('派发运行机密任务');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(interruptPosts).toBe(0);
  });

  test('useTaskQuickAction blocks stale confirm() closures after revocation or scope switch and keeps in-flight POST unaborted without clobbering newer actions', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="zh-CN">{children}</I18nProvider>
      </QueryClientProvider>
    );
    const taskA = makeTask('t-hook-a', { project_id: 'p1', title: '钩子归档任务 A', state: 'done' });
    const taskB = makeTask('t-hook-b', { project_id: 'p2', title: '钩子归档任务 B', state: 'done' });
    const fetchCalls: { url: string; signalAborted: boolean }[] = [];
    let pendingFirst: ReturnType<typeof deferred<Response>> | null = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, signalAborted: Boolean(init?.signal?.aborted) });
      if (pendingFirst) {
        const cur = pendingFirst;
        pendingFirst = null;
        return cur.promise;
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }) as typeof fetch;

    try {
      const { result, rerender } = renderHook(
        ({ revoked, scopeKey }: { revoked: boolean; scopeKey: string }) =>
          useTaskQuickAction('p1', undefined, undefined, { revoked, scopeKey }),
        { wrapper, initialProps: { revoked: false, scopeKey: 'p1|all' } },
      );

      // 1. Capture pre-revocation confirm() closure, then revoke -> stale closure must NOT send POST.
      act(() => result.current.requestAction(taskA, 'archive'));
      expect(result.current.confirmAction?.task.id).toBe('t-hook-a');
      const staleConfirmAfterRevoke = result.current.confirm;

      rerender({ revoked: true, scopeKey: 'p1|all' });
      expect(result.current.confirmAction).toBeNull();
      await act(async () => { await staleConfirmAfterRevoke(); });
      expect(fetchCalls).toHaveLength(0);

      // requestAction while revoked is ignored.
      act(() => result.current.requestAction(taskA, 'archive'));
      expect(result.current.confirmAction).toBeNull();

      // 2. Capture pre-scope-switch confirm(), switch scope -> stale closure must NOT send POST.
      rerender({ revoked: false, scopeKey: 'p1|all' });
      expect(result.current.confirmAction).toBeNull();
      act(() => result.current.requestAction(taskA, 'archive'));
      const staleConfirmAfterScope = result.current.confirm;
      rerender({ revoked: false, scopeKey: 'p2|all' });
      expect(result.current.confirmAction).toBeNull();
      await act(async () => { await staleConfirmAfterScope(); });
      expect(fetchCalls).toHaveLength(0);

      // 3. In-flight POST during revocation is NOT aborted, emits no false error, and late failure
      //    never clobbers a brand-new dialog opened after re-authorization.
      const firstDeferred = deferred<Response>();
      pendingFirst = firstDeferred;
      act(() => result.current.requestAction(taskB, 'archive'));
      let inFlightPromise!: Promise<void>;
      act(() => { inFlightPromise = result.current.confirm(); void result.current.confirm(); });
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.signalAborted).toBe(false);

      rerender({ revoked: true, scopeKey: 'p2|all' });
      expect(result.current.confirmAction).toBeNull();
      expect(result.current.actionBusy).toBe(false);
      expect(result.current.actionError).toBeNull();

      // Re-authorize and open a fresh confirmation BEFORE the old in-flight POST finishes!
      rerender({ revoked: false, scopeKey: 'p2|all' });
      act(() => result.current.requestAction(taskB, 'hold'));
      expect(result.current.confirmAction?.action).toBe('hold');

      // Now reject the old in-flight POST -> must NOT inject an error into the fresh dialog or close it.
      await act(async () => {
        firstDeferred.reject(new Error('late network error'));
        await inFlightPromise;
      });
      expect(result.current.confirmAction?.action).toBe('hold');
      expect(result.current.actionError).toBeNull();
      expect(result.current.resumeConflict).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      queryClient.clear();
    }
  });
});
