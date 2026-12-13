// Prevents behavioral drift between the unified execution task pipeline (`execution-tasks.ts`)
// and the original per-view filtering/sorting/projection logic across Dispatch Graph, Swimlanes,
// and List — including same timestamps, duplicate titles, unknown states, revocation/archiving,
// project switching, stale/late ended-history responses, live add/close, virtualization, focus,
// browser history, and 390px mobile view switching.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { taskNeedsOwnerAttention, taskRecencyMs } from '@shared/task-semantics.ts';
import type { Project, Task } from '@/lib/types';
import { deferred, open, refusal, shellStream } from '@/test/harness';
import { taskGroup, taskGroupOrder } from '../task-presentation';
import { activeAxis } from '../timeline/active-axis';
import { dispatchForest, relatedNodes } from '../timeline/dispatch-forest';
import { buildTraceLineageIndex, orderTraceLanes, traceLanes, traceLineage, traceLineageFromIndex } from '../timeline/trace-lanes';
import { countRecentEnded48h, dateWindow, inWorkScope, withOpenCausalAncestors } from './date-window';
import {
  buildTaskFactIndex,
  mergeHistoryFacts,
  orderTasksByGroup,
  parseReviewedTaskId,
  selectScopedTasks,
  summarizeTaskFacts,
} from './execution-tasks';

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
    const mach = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host ?? '';
    if (opts.machineFilter && mach !== opts.machineFilter) return false;
    if (kw) {
      const agentName = task.project_id ? (agentById.get(task.project_id)?.name ?? '') : '';
      const haystack = `${task.id} ${task.title} ${agentName} ${ex} ${mach} ${task.assignment?.login_name ?? ''}`.toLowerCase();
      if (!haystack.includes(kw)) return false;
    }
    return true;
  });
  const graphTasks = win.scope === 'open' ? withOpenCausalAncestors(filtered, scopedPool) : filtered;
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
      const graphTasks = win.scope === 'open' ? withOpenCausalAncestors(filteredTasks, scopedFacts.map(f => f.task), factById) : filteredTasks;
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

  test('revocation (403) surfaces error cleanly without leaking prior tasks', async () => {
    open('#/v1/dispatch?view=list&agent=p1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') throw refusal('无权访问该项目任务', 403);
      return undefined;
    });

    await screen.findByText(/无权访问该项目任务/);
    expect(document.querySelectorAll('[data-slot="v1-dispatch-row"]')).toHaveLength(0);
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

  test('timeline round click pushes URL history entry so browser back restores previous selection', async () => {
    const task = makeTask('t-hist', { project_id: 'p1', title: '历史栈核验任务', state: 'running' });
    const { user } = open('#/v1/dispatch?view=timeline&agent=p1', (call) => {
      if (call.path === '/api/projects') return { projects: agents };
      if (call.path === '/api/tasks?top=1') return { tasks: [task], children: [] };
      return undefined;
    });
    const runBtn = await screen.findByRole('button', { name: /实际运行 · 历史栈核验任务/ });
    const beforeLen = window.history.length;
    await user.click(runBtn);
    await waitFor(() => expect(window.location.hash).toContain('run=run-t-hist'));
    expect(window.history.length).toBeGreaterThan(beforeLen);
  });
});
