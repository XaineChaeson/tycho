// Complete Screen #1 — Global Dispatch Command Center (`#/v1/dispatch`).
// Layout architecture (Batch 1.5):
// - Horizontal split `[Center Column | On-Demand Right Inspector]` so left sidebar, center
//   header, and inspector header share the EXACT single 48px (`h-12`) horizontal baseline.
// - Wide layouts keep the default top chrome within 80px:
//   Layer 1 (48px): Title + inline status metrics + <= 1 anomaly pill | List/Timeline switch + Filter trigger + Quota trigger.
//   Layer 2 (32px): Single-row collapsed quota summary ribbon (expands to borderless slot matrix on demand).
// - Right Inspector slides in ONLY when a task is selected (`?task=`), leaving 1440px full-width
//   and airy by default (`440px` default, `340–580px` draggable, `840px` maximize, center >= `420px`).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gauge, Menu as MenuIcon, Search, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { taskNeedsOwnerAttention, taskRecencyMs } from '@shared/task-semantics.ts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { isActiveMachine } from '@/lib/machines';
import { activeProjects, archivedProjectIds } from '@/lib/projects';
import { accountsQuery, overviewQuery, projectsQuery, settingsQuery, stateQuery, tasksQuery } from '@/lib/queries';
import type { Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { isUncertainDelivery } from '../inbox/inbox-model.ts';
import { V1Button, V1ResizeHandle } from '../primitives.tsx';
import { quotaQuery } from '../queries.ts';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { executionView, ViewSwitch } from '../timeline/view-switch';
import { DispatchGraph } from '../timeline/dispatch-graph';
import { PhaseLegend, V1TimelinePanel } from '../timeline/index.tsx';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { taskGroup, taskGroupOrder } from '../task-presentation';
import { DispatchInlineMetrics, type DispatchStatusFilter, type LiveStripMetrics } from './live-strip.tsx';
import { QuotaSlotHeatmap } from './quota-heatmap.tsx';
import { DispatchTaskList } from './task-list.tsx';
import {
  applyWorkScopeParams,
  countRecentEnded48h,
  dateWindow,
  DateFields,
  inWorkScope,
  withOpenCausalAncestors,
  WorkOpenEmptyState,
  WorkRecentEmptyState,
  WorkScopeSwitch,
  type WorkScopePreset,
} from '../work/date-window';
import { useWorkCopy } from '../work/work-copy';
import { EndedPageStatus, useEndedTasks } from '../work/use-ended-tasks';
import { useStableTasks } from './use-stable-tasks.ts';


const TaskDetailPane = lazy(async () => ({ default: (await import('../task-detail-pane')).TaskDetailPane }));

const INSPECTOR_WIDTH_KEY = 'tycho.v1.dispatchInspectorWidth';
const QUOTA_MATRIX_OPEN_KEY = 'tycho.v1.quotaMatrixOpen';
const DEFAULT_INSPECTOR_WIDTH = 560;
const MIN_INSPECTOR_WIDTH = 340;
const MAX_INSPECTOR_WIDTH = 720;
const MAXIMIZED_INSPECTOR_WIDTH = 840;
const MIN_CENTER_WIDTH = 420;

function readInspectorWidth(): number {
  try {
    const raw = localStorage.getItem(INSPECTOR_WIDTH_KEY);
    if (!raw) return DEFAULT_INSPECTOR_WIDTH;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_INSPECTOR_WIDTH;
    return Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, Math.round(n)));
  } catch {
    return DEFAULT_INSPECTOR_WIDTH;
  }
}

function writeInspectorWidth(width: number): void {
  try {
    localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width));
  } catch {
    // Ignore storage refusal.
  }
}

function readQuotaMatrixOpen(): boolean {
  try {
    return localStorage.getItem(QUOTA_MATRIX_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeQuotaMatrixOpen(open: boolean): void {
  try {
    localStorage.setItem(QUOTA_MATRIX_OPEN_KEY, open ? '1' : '0');
  } catch {
    // Ignore storage refusal.
  }
}

export default function V1DispatchPage() {
  const { t } = useI18n();
  const workCopy = useWorkCopy();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const editingKeyword = useRef(false);
  const [workspaceWidth, setWorkspaceWidth] = useState(1200);
  const [inspectorWidth, setInspectorWidth] = useState<number>(readInspectorWidth);
  const [maximized, setMaximized] = useState(false);
  const [quotaMatrixOpen, setQuotaMatrixOpen] = useState<boolean>(readQuotaMatrixOpen);

  const selectedTaskId = params.get('task') || null;
  const rawView = params.get('view');
  const viewMode = executionView(rawView);
  const statusFilter = (params.get('status') as DispatchStatusFilter | null) ?? 'all';
  // Canonical `?agent=` with seamless fallback to legacy `?project=`.
  const agentFilter = params.get('agent') ?? params.get('project') ?? '';
  const executorFilter = params.get('executor') ?? '';
  const machineFilter = params.get('machine') ?? '';
  const searchText = params.get('q') ?? '';

  const [windowAnchor] = useState(() => Date.now());
  const win = useMemo(() => dateWindow(params, windowAnchor), [params, windowAnchor]);
  const {
    scope,
    activePreset,
    from,
    to,
    dateStart,
    dateEnd,
    explicitStart,
    explicitEnd,
    recentCutoffMs,
    hasExplicitDates,
    invalidDates,
  } = win;
  const hasSecondaryFilters = Boolean(statusFilter !== 'all' || executorFilter || machineFilter || searchText.trim());
  // Track workspace container width so right inspector NEVER compresses center pane below 420px.
  useEffect(() => {
    const el = workspaceRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width > 0) setWorkspaceWidth(Math.round(width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Dismiss on-demand inspector on Escape (when no modal dialog or input owns focus).
  useEffect(() => {
    if (!selectedTaskId) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (document.querySelector('dialog[open], [role="dialog"][data-state="open"]')) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      const next = new URLSearchParams(params);
      next.delete('task');
      next.delete('run');
      setParams(next, { replace: true });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedTaskId, params, setParams]);

  const { data: listing, error: tasksError, isPending: tasksPending } = useQuery(tasksQuery);
  const { data: overview, error: overviewError } = useQuery(overviewQuery);
  const { data: projects } = useQuery(projectsQuery);
  const { data: service } = useQuery(stateQuery);
  const client = useQueryClient();
  const pause = useMutation({
    mutationFn: (paused: boolean) => post('/api/pause', { paused }),
    onSuccess: () => invalidateDomains(client, ['state', 'overview']),
  });
  const { data: accountsPage } = useQuery({ ...accountsQuery, retry: false });
  const { data: quotaPage } = useQuery({ ...quotaQuery, retry: false });
  const { data: settingsPage } = useQuery({ ...settingsQuery, enabled: quotaMatrixOpen, retry: false });

  const shownAgents = useMemo(() => activeProjects(projects ?? []), [projects]);
  const archivedIds = useMemo(() => archivedProjectIds(projects ?? []), [projects]);
  const agentById = useMemo(
    () => new Map<string, Project>((projects ?? []).map((p) => [p.id, p])),
    [projects],
  );

  // Combine top-level and child tasks into one deduplicated canonical list (excluding archived agents).
  // Default `open` scope skips /api/tasks/ended entirely; `48h` graph reuses /api/tasks?top=1;
  // `all` and explicit ranges load ended history on demand with list pagination inside `v1-list-footer`.
  const endedEnabled = !invalidDates && statusFilter === 'all' && (
    scope === 'all'
    || scope === 'custom'
    || (scope === '48h' && (viewMode !== 'graph' || Boolean(executorFilter || machineFilter || searchText.trim())))
  );
  const history = useEndedTasks(
    agentFilter,
    '',
    searchText,
    endedEnabled,
    scope === 'all' ? undefined : dateStart,
    scope === 'custom' ? dateEnd : undefined,
  );
  const allTasks = useMemo(() => {
    const map = new Map<string, Task>();
    for (const item of [...(listing?.tasks ?? []), ...(listing?.children ?? []), ...(overview?.moving ?? []), ...(overview?.recent ?? []), ...history.tasks]) {
      if (item.project_id && archivedIds.has(item.project_id)) continue;
      if (!map.has(item.id)) map.set(item.id, item);
    }
    return [...map.values()].sort((a, b) => {
      const diff = taskGroupOrder.indexOf(taskGroup(a)) - taskGroupOrder.indexOf(taskGroup(b));
      if (diff !== 0) return diff;
      return taskRecencyMs(b) - taskRecencyMs(a);
    });
  }, [listing?.tasks, listing?.children, overview?.moving, overview?.recent, history.tasks, archivedIds]);

  // Active concurrency map by login_id for QuotaSlotHeatmap.
  const activeRunsByLogin = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of allTasks) {
      if (task.state !== 'running') continue;
      const lid = task.latest_run?.login_id ?? task.login_id;
      if (lid) counts.set(lid, (counts.get(lid) ?? 0) + 1);
    }
    return counts;
  }, [allTasks]);

  const warnPercent = useMemo(() => {
    const raw = settingsPage?.settings?.find((s) => s.key === 'quota.warnPercent')?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  }, [settingsPage?.settings]);

  // Compute live inline metrics from real service data.
  const metrics = useMemo<LiveStripMetrics>(() => {
    const activeMachines = (accountsPage?.machines ?? []).filter(isActiveMachine);
    const onlineMachines = activeMachines.filter((m) => Boolean(m.node?.connected)).length;
    const offlineMachines = Math.max(0, activeMachines.length - onlineMachines);
    const running = allTasks.filter((task) => task.state === 'running').length;
    const queued = allTasks.filter((task) => task.state === 'queued').length;
    const attention = allTasks.filter((task) => taskNeedsOwnerAttention(task)).length;
    const scheduled = allTasks.filter((task) => task.state === 'waiting_timer').length;
    const needsVerification = allTasks.filter((task) => task.state === 'needs_verification').length;
    const reloginAcc = (accountsPage?.accounts ?? []).filter(
      (a) => a.credential === 'missing' || a.credential === 'rejected' || a.status?.rejected === true,
    ).length;
    const reloginQuota = (quotaPage?.logins ?? []).filter((l) => l.status?.rejected === true).length;
    const pausedAgents = shownAgents.filter((a) => a.paused_at != null).length;
    const outboxFailures = overview?.outbox?.failures ?? overview?.state?.outbox?.failures ?? [];
    const outboxUnknown = outboxFailures.filter((item) => isUncertainDelivery(item.error)).length;
    const outboxGivenUp = Math.max(
      outboxFailures.length,
      overview?.outbox?.given_up ?? service?.outbox?.given_up ?? 0,
    );
    let poolParked = 0;
    let poolOpenOps = 0;
    let poolNeedsVerify = 0;
    for (const pool of accountsPage?.pools ?? []) {
      if (!pool.compute) continue;
      poolParked += pool.compute.parked;
      poolOpenOps += pool.compute.open_operations;
      poolNeedsVerify += Math.max(pool.compute.needs_verification, pool.compute.unknown);
    }

    return {
      running,
      queued,
      attention,
      scheduled,
      onlineMachines,
      totalMachines: activeMachines.length,
      activeRuns: running,
      reloginAccounts: Math.max(reloginAcc, reloginQuota),
      paused: Boolean(service?.dispatch?.paused),
      pausedAgents,
      degraded: Boolean(service?.dispatch?.degraded),
      needsVerification,
      outboxUnknown,
      outboxGivenUp,
      offlineMachines,
      launchingRuns: service?.launching_runs?.length ?? 0,
      poolParked,
      poolOpenOps,
      poolNeedsVerify,
    };
  }, [accountsPage, allTasks, overview?.outbox, overview?.state?.outbox, quotaPage?.logins, service, shownAgents]);

  const executorOptions = useMemo(() => {
    const set = new Set<string>();
    for (const ex of accountsPage?.executors ?? []) set.add(ex);
    for (const task of allTasks) {
      const ex = task.assignment?.executor ?? task.latest_run?.executor;
      if (ex) set.add(ex);
    }
    return [...set].sort();
  }, [accountsPage?.executors, allTasks]);

  const machineOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of (accountsPage?.machines ?? []).filter(isActiveMachine)) set.add(m.id);
    for (const task of allTasks) {
      const m = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host;
      if (m) set.add(m);
    }
    return [...set].sort();
  }, [accountsPage?.machines, allTasks]);

  // Apply one shared scope + filter source across graph, timeline, and list views.
  const scopedPool = useMemo(
    () => (agentFilter ? allTasks.filter((task) => task.project_id === agentFilter) : allTasks),
    [allTasks, agentFilter],
  );
  const recentEnded48hCount = useMemo(
    () => countRecentEnded48h(scopedPool, recentCutoffMs),
    [scopedPool, recentCutoffMs],
  );
  const filteredTasks = useMemo(() => {
    const kw = searchText.trim().toLowerCase();
    return scopedPool.filter((task) => {
      if (!inWorkScope(task, win)) return false;
      if (statusFilter === 'running' && task.state !== 'running') return false;
      if (statusFilter === 'queued' && task.state !== 'queued') return false;
      if (statusFilter === 'attention' && !taskNeedsOwnerAttention(task)) return false;
      if (statusFilter === 'scheduled' && task.state !== 'waiting_timer') return false;
      if (statusFilter === 'verify' && task.state !== 'needs_verification') return false;
      const ex = task.assignment?.executor ?? task.latest_run?.executor ?? '';
      if (executorFilter && ex !== executorFilter) return false;
      const mach = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host ?? '';
      if (machineFilter && mach !== machineFilter) return false;
      if (kw) {
        const agentName = task.project_id ? (agentById.get(task.project_id)?.name ?? '') : '';
        const haystack = `${task.id} ${task.title} ${agentName} ${ex} ${mach} ${task.assignment?.login_name ?? ''}`.toLowerCase();
        if (!haystack.includes(kw)) return false;
      }
      return true;
    });
  }, [scopedPool, win, statusFilter, executorFilter, machineFilter, searchText, agentById]);

  const filterKey = `${scope}|${from}|${to}|${statusFilter}|${agentFilter}|${executorFilter}|${machineFilter}|${searchText.trim().toLowerCase()}`;
  const { visibleTasks, pendingNewCount, mergePendingNew } = useStableTasks(
    filteredTasks,
    listing ? filterKey : null,
    selectedTaskId,
    viewMode === 'list',
    history.appendedIds,
  );
  const graphTasks = useMemo(
    () => (scope === 'open' ? withOpenCausalAncestors(visibleTasks, scopedPool) : visibleTasks),
    [scope, visibleTasks, scopedPool],
  );
  const complete = !tasksError && !overviewError && (!history.enabled || history.query.isSuccess && !history.query.isFetching);

  function selectScope(preset: WorkScopePreset): void {
    const next = new URLSearchParams(params);
    applyWorkScopeParams(next, preset);
    setParams(next, { replace: true });
  }

  function updateParam(key: string, value: string | null, replace = true): void {
    const next = new URLSearchParams(params);
    if (key === 'task') next.delete('run');
    if (key === 'agent') next.delete('project');
    if (key === 'from' || key === 'to') {
      next.delete('window');
      next.delete('history');
    }
    if (!value || (key === 'status' && value === 'all')) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace });
  }

  const activeFilterCount =
    (statusFilter !== 'all' ? 1 : 0)
    + (hasExplicitDates ? 1 : 0)
    + (agentFilter ? 1 : 0)
    + (executorFilter ? 1 : 0)
    + (machineFilter ? 1 : 0)
    + (searchText.trim() ? 1 : 0);

  const listTasks = useMemo(
    () => taskGroupOrder.flatMap(group => visibleTasks.filter(task => taskGroup(task) === group)),
    [visibleTasks],
  );

  function clearFilters(): void {
    const next = new URLSearchParams(params);
    next.delete('from');
    next.delete('to');
    next.delete('window');
    next.delete('history');
    next.delete('status');
    next.delete('agent');
    next.delete('project');
    next.delete('executor');
    next.delete('machine');
    next.delete('q');
    setParams(next, { replace: true });
  }

  function toggleQuotaMatrix(): void {
    setQuotaMatrixOpen((prev) => {
      const next = !prev;
      writeQuotaMatrixOpen(next);
      return next;
    });
  }

  // Clamp effective right inspector width so center column strictly satisfies >= 420px.
  const maxAllowedInspector = Math.max(MIN_INSPECTOR_WIDTH, workspaceWidth - MIN_CENTER_WIDTH);
  const effectiveInspectorWidth = Math.min(
    maximized ? MAXIMIZED_INSPECTOR_WIDTH : inspectorWidth,
    maxAllowedInspector,
  );
  const showInspector = Boolean(selectedTaskId) && workspaceWidth >= MIN_CENTER_WIDTH + MIN_INSPECTOR_WIDTH;

  const selectedTaskSummary = useMemo(
    () => allTasks.find((task) => task.id === selectedTaskId),
    [allTasks, selectedTaskId],
  );

  return (
    <div
      ref={workspaceRef}
      data-slot="v1-dispatch-page"
      className="flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--surface-primary)]"
    >
      {/* Center Primary Column: owns Layer 1 (48px) + Layer 2 (32px) + 85%+ Live Task Stream */}
      <div
        data-slot="v1-dispatch-center"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]"
      >
        <header
          data-slot="v1-topbar"
          className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-1 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2 @max-[500px]/dispatch:py-1 @min-[640px]/dispatch:gap-x-3 @min-[640px]/dispatch:px-4 @max-[640px]/dispatch:[&_button]:min-h-11 @max-[640px]/dispatch:[&_button]:min-w-11"
        >
          <div className="flex min-w-0 items-center gap-1 @max-[500px]/dispatch:w-full @min-[640px]/dispatch:gap-3">
            <button
              type="button"
              onClick={mobileNav.openDrawer}
              aria-label={t('v1.shell.openNav')}
              className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
            >
              <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
            </button>

            <MobileQuotaButton />
            <h1 className="flex-none text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
              {t('v1.dispatch.title')}
            </h1>

            <V1Button size="xs" className="@max-[500px]/dispatch:ms-auto" disabled={typeof service?.dispatch?.paused !== 'boolean' || pause.isPending}
              title={t(service?.dispatch?.paused ? 'w3.paused' : 'w3.running', { count: metrics.running })}
              onClick={() => pause.mutate(!service?.dispatch?.paused)}>
              {t(service?.dispatch?.paused ? 'w3.resume' : 'w3.pause')}
            </V1Button>
            <DispatchInlineMetrics
              metrics={metrics}
              activeFilter={statusFilter}
              onSelectFilter={(next) => updateParam('status', next)}
            />
          </div>

          {/* Right cluster: View switch + Scope switch + compact Filter trigger + Quota matrix trigger */}
          <div className="ms-auto flex flex-none flex-wrap items-center justify-end gap-1.5 @max-[500px]/dispatch:w-full @max-[500px]/dispatch:gap-y-1 @max-[500px]/dispatch:[&_[role=tablist]]:me-auto">
            <ViewSwitch value={viewMode} compact onChange={view => updateParam('view', view)} />
            <WorkScopeSwitch
              value={activePreset}
              compact
              onChange={selectScope}
              className="@max-[500px]/dispatch:order-last"
            />

            <Sheet>
              <SheetTrigger asChild>
            <button
              type="button"
              aria-label={t('v1.dispatch.filterToggleAria')}
              title={t('v1.dispatch.filterToggleAria')}
              className={cn(
                'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium transition-[background-color,color] duration-[75ms]',
                activeFilterCount > 0
                  ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
              )}
            >
              <SlidersHorizontal className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              <span className="hidden @min-[780px]/dispatch:inline">{t('v1.dispatch.filterToggle')}</span>
              {activeFilterCount > 0 ? (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--cta-bg)] px-1 font-mono text-[10px] leading-none text-[var(--cta-fg)] tabular-nums">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
              </SheetTrigger>
              <SheetContent title={t('v1.dispatch.filterToggle')} className="sm:max-w-sm">
          <div
            data-slot="v1-dispatch-filters"
            className="grid gap-4"
          >
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]"
                strokeWidth={1.65}
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchText}
                onFocus={() => { editingKeyword.current = false; }}
                onChange={event => {
                  updateParam('q', event.target.value, editingKeyword.current);
                  editingKeyword.current = true;
                }}
                placeholder={t('v1.dispatch.filterSearchPlaceholder')}
                aria-label={t('v1.dispatch.filterSearchAria')}
                autoComplete="off"
                className="h-7 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] pr-2.5 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--accent-focus)]"
              />
            </div>

            {viewMode === 'timeline' && <PhaseLegend />}
            <DateFields from={from} to={to} activePreset={activePreset} onSelectScope={selectScope} change={updateParam} />
            <select
              aria-label={t('v1.dispatch.filterProjectAll')}
              value={agentFilter}
              onChange={(event) => updateParam('agent', event.target.value || null)}
              className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
            >
              <option value="">{t('v1.dispatch.filterProjectAll')}</option>
              {shownAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </select>

            <select
              aria-label={t('v1.dispatch.filterExecutorAll')}
              value={executorFilter}
              onChange={(event) => updateParam('executor', event.target.value || null)}
              className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
            >
              <option value="">{t('v1.dispatch.filterExecutorAll')}</option>
              {executorOptions.map((ex) => (
                <option key={ex} value={ex}>{ex}</option>
              ))}
            </select>

            <select
              aria-label={t('v1.dispatch.filterMachineAll')}
              value={machineFilter}
              onChange={(event) => updateParam('machine', event.target.value || null)}
              className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
            >
              <option value="">{t('v1.dispatch.filterMachineAll')}</option>
              {machineOptions.map((mach) => (
                <option key={mach} value={mach}>{mach}</option>
              ))}
            </select>

            {activeFilterCount > 0 ? (
              <V1Button size="xs" variant="ghost" onClick={clearFilters}>
                <X className="size-3" aria-hidden="true" />
                <span>{t('v1.dispatch.filterClear')}</span>
              </V1Button>
            ) : null}
          </div>

              </SheetContent>
            </Sheet>

            <button
              type="button"
              aria-expanded={quotaMatrixOpen}
              aria-label={t('v1.dispatch.quotaSummaryTrigger')}
              title={quotaMatrixOpen ? t('v1.dispatch.quotaCollapse') : t('v1.dispatch.quotaExpand')}
              onClick={toggleQuotaMatrix}
              className={cn(
                'inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium transition-[background-color,color] duration-[75ms]',
                quotaMatrixOpen
                  ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
              )}
            >
              <Gauge className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              <span className="hidden @min-[1120px]/dispatch:inline">{t('v1.dispatch.quotaSummaryTrigger')}</span>
            </button>
          </div>
        </header>

        {/* Layer 2: 32px Single-Row Collapsible Quota Summary Ribbon (default collapsed) */}
        <QuotaSlotHeatmap
          accountsPage={accountsPage}
          quotaPage={quotaPage}
          warnPercent={warnPercent}
          activeRunsByLogin={activeRunsByLogin}
          open={quotaMatrixOpen}
          onToggleOpen={toggleQuotaMatrix}
        />

        {(overviewError || tasksError) ? (
          <div
            role="alert"
            className="flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--state-failed-soft)] px-4 py-2 text-xs text-[var(--state-failed)]"
          >
            <span>{listing && tasksError || overview && overviewError ? t('v1.w2.stale', { reason: messageOf(overviewError ?? tasksError) }) : messageOf(overviewError ?? tasksError)}</span>
          </div>
        ) : null}

        {/* On-Demand Compact Filter Row (collapsed by default so default top chrome stays strictly 80px) */}
        {pause.error && <p role="alert" className="px-4 text-xs">{messageOf(pause.error)}</p>}
        {service?.dispatch?.paused && <p role="status" className="border-b border-[var(--border-subtle)] px-4 py-1.5 text-xs">{t('w3.paused', { count: metrics.running })}</p>}
        {/* Trigger.dev non-jumping live arrival pill */}
        {pendingNewCount > 0 ? (
          <div className="pointer-events-none sticky top-2 z-20 flex justify-center px-4 pt-2">
            <button
              type="button"
              onClick={mergePendingNew}
              className="pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--cta-bg)] px-3 text-xs font-medium text-[var(--cta-fg)] shadow-[var(--shadow-popover)] transition-[background-color] duration-[75ms] hover:bg-[var(--cta-hover)]"
            >
              <Sparkles className="size-3" strokeWidth={1.75} aria-hidden="true" />
              <span>{t('v1.dispatch.pendingNewBanner', { count: pendingNewCount })}</span>
            </button>
          </div>
        ) : null}

        {/* Live Task Stream (occupies 85%+ of viewport height at 1440x900) */}
        {viewMode !== 'list' && history.enabled && history.query.error ? (
          <div
            role="alert"
            className="flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--state-failed-soft)] px-4 py-2 text-xs text-[var(--state-failed)]"
          >
            <span>{messageOf(history.query.error)}</span>
          </div>
        ) : null}
        {invalidDates ? <p role="alert" className="p-4 text-xs">{t('w3.invalidDates')}</p> : tasksPending ? <p role="status" className="p-4 text-xs">{t('common.loading')}</p> : !listing ? null
          : !visibleTasks.length && complete && scope === 'open' && !hasSecondaryFilters ? (
            <WorkOpenEmptyState recentEndedCount={recentEnded48hCount} onViewRecent={() => selectScope('48h')} />
          ) : !visibleTasks.length && complete && scope === '48h' && !hasSecondaryFilters ? (
            <WorkRecentEmptyState onViewAll={() => selectScope('all')} />
          ) : !visibleTasks.length && complete && (activeFilterCount > 0 || hasSecondaryFilters) ? (
            <div className="flex flex-wrap items-center gap-2 p-4 text-xs">
              <p>{t('v1.w2.noMatches')}</p>
              <V1Button size="xs" onClick={clearFilters}>{t('v1.dispatch.filterClear')}</V1Button>
              {scope === 'open' ? (
                <V1Button size="xs" variant="ghost" onClick={() => selectScope('all')}>{workCopy('empty.viewAll')}</V1Button>
              ) : null}
            </div>
          ) : viewMode === 'graph' ? (
            <DispatchGraph tasks={graphTasks} agentById={agentById} scope="global" complete={complete} selectedTaskId={selectedTaskId} onSelectTask={id => updateParam('task', id)} />
          ) : viewMode === 'timeline' ? (
          <V1TimelinePanel scope="global" complete={complete}
            fromMs={explicitStart}
            toMs={explicitEnd}
            tasks={visibleTasks}
            agentById={agentById}
            selectedTaskId={selectedTaskId}
            onSelectTask={(taskId, runId) => {
              const next = new URLSearchParams(params);
              next.set('task', taskId);
              if (runId) next.set('run', runId); else next.delete('run');
              setParams(next);
            }}
          />
        ) : (
          <DispatchTaskList
            tasks={listTasks}
            allTasks={visibleTasks}
            agentById={agentById}
            selectedTaskId={selectedTaskId}
            onSelectTask={(id) => updateParam('task', id)}
            footer={history.enabled ? <EndedPageStatus history={history} /> : undefined}
          />
        )}
      </div>

      {/* On-Demand Right Inspector: slides out ONLY when a task is selected */}
      {selectedTaskId ? (
        <>
          {showInspector && <V1ResizeHandle
            side="left"
            value={effectiveInspectorWidth}
            min={MIN_INSPECTOR_WIDTH}
            max={Math.min(MAX_INSPECTOR_WIDTH, maxAllowedInspector)}
            label={t('v1.dispatch.inspectorResize')}
            onResize={(next) => {
              setMaximized(false);
              setInspectorWidth(next);
              writeInspectorWidth(next);
            }}
            onReset={() => {
              setMaximized(false);
              setInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
              writeInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
            }}
          />}
          <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
            <TaskDetailPane key={selectedTaskId} dispatch sheet={!showInspector}
              taskId={selectedTaskId}
              taskSummary={selectedTaskSummary}
              agent={selectedTaskSummary?.project_id ? agentById.get(selectedTaskSummary.project_id) : undefined}
              accountsPage={accountsPage}
              width={effectiveInspectorWidth}
              maximized={maximized}
              onToggleMaximize={() => setMaximized((prev) => !prev)}
              onClose={() => updateParam('task', null)}
            />
          </Suspense>
        </>
      ) : null}
    </div>
  );
}
