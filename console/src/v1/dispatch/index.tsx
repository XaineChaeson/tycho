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
import { Gauge, Menu as MenuIcon, Search, SlidersHorizontal, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { isActiveMachine } from '@/lib/machines';
import { activeProjects, archivedProjectIds } from '@/lib/projects';
import { accountsQuery, overviewQuery, projectsQuery, settingsQuery, stateQuery, tasksQuery } from '@/lib/queries';
import type { Project } from '@/lib/types';
import { cn } from '@/lib/utils';
import { isUncertainDelivery } from '../inbox/inbox-model.ts';
import { V1Button } from '../primitives.tsx';
import { quotaQuery } from '../queries.ts';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { ViewSwitch } from '../timeline/view-switch';
import { PhaseLegend } from '../timeline/index.tsx';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { DispatchInlineMetrics, type DispatchStatusFilter, type LiveStripMetrics } from './live-strip.tsx';
import { QuotaSlotHeatmap } from './quota-heatmap.tsx';
import { DispatchTaskList } from './task-list.tsx';
import { DateFields, WorkScopeSwitch } from '../work/date-window';
import { EndedPageStatus } from '../work/use-ended-tasks';
import { isAccessRevokedError, purgeRevokedQueryData, summarizeTaskFacts, useExecutionPipeline, type TaskFact } from '../work/execution-tasks';
import {
  ExecutionViewBody,
  InspectorResizeHandle,
  PendingNewBanner,
  readStorage,
  useInspectorSplit,
  writeStorage,
} from '../work/execution-shared';

const TaskDetailPane = lazy(async () => ({ default: (await import('../task-detail-pane')).TaskDetailPane }));

const INSPECTOR_WIDTH_KEY = 'tycho.v1.dispatchInspectorWidth';
const QUOTA_MATRIX_OPEN_KEY = 'tycho.v1.quotaMatrixOpen';
const DEFAULT_INSPECTOR_WIDTH = 560;
const MIN_INSPECTOR_WIDTH = 340;
const MAX_INSPECTOR_WIDTH = 720;
const MAXIMIZED_INSPECTOR_WIDTH = 840;
const DISPATCH_EXTRA_REVOKE_KEYS = [overviewQuery.queryKey] as const;

export default function V1DispatchPage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const editingKeyword = useRef(false);
  const [quotaMatrixOpen, setQuotaMatrixOpen] = useState<boolean>(() => readStorage(QUOTA_MATRIX_OPEN_KEY) === '1');

  const statusFilter = (params.get('status') as DispatchStatusFilter | null) ?? 'all';
  // Canonical `?agent=` with seamless fallback to legacy `?project=`.
  const agentFilter = params.get('agent') ?? params.get('project') ?? '';
  const executorFilter = params.get('executor') ?? '';
  const machineFilter = params.get('machine') ?? '';
  const trimmedSearch = (params.get('q') ?? '').trim();
  const hasSecondaryFilters = Boolean(statusFilter !== 'all' || executorFilter || machineFilter || trimmedSearch);

  const dismissInspector = useCallback(() => {
    const next = new URLSearchParams(params);
    next.delete('task');
    next.delete('run');
    setParams(next, { replace: true });
  }, [params, setParams]);

  const { data: listing, error: tasksError, isPending: tasksPending } = useQuery(tasksQuery);
  const { data: overview, error: overviewError } = useQuery(overviewQuery);
  const tasksRevoked = isAccessRevokedError(tasksError);
  const overviewRevoked = isAccessRevokedError(overviewError);
  const safeListing = tasksRevoked ? undefined : listing;
  const safeOverview = tasksRevoked || overviewRevoked ? undefined : overview;
  const { data: projects } = useQuery(projectsQuery);
  const { data: service } = useQuery(stateQuery);
  const client = useQueryClient();
  useEffect(() => {
    if (overviewRevoked) purgeRevokedQueryData(client, DISPATCH_EXTRA_REVOKE_KEYS);
  }, [overviewRevoked, client]);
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

  const filterPredicate = useMemo(() => {
    const kw = trimmedSearch.toLowerCase();
    if (statusFilter === 'all' && !executorFilter && !machineFilter && !kw) return undefined;
    return (fact: TaskFact): boolean => {
      const { task } = fact;
      if (statusFilter === 'running' && task.state !== 'running') return false;
      if (statusFilter === 'queued' && task.state !== 'queued') return false;
      if (statusFilter === 'attention' && !fact.needsOwnerAttention) return false;
      if (statusFilter === 'scheduled' && task.state !== 'waiting_timer') return false;
      if (statusFilter === 'verify' && task.state !== 'needs_verification') return false;
      if (executorFilter && fact.executor !== executorFilter) return false;
      if (machineFilter && fact.machine !== machineFilter) return false;
      if (kw) {
        const agentName = task.project_id ? (agentById.get(task.project_id)?.name ?? '') : '';
        const haystack = `${task.id} ${task.title} ${agentName} ${fact.executor} ${fact.machine} ${task.assignment?.login_name ?? ''}`.toLowerCase();
        if (!haystack.includes(kw)) return false;
      }
      return true;
    };
  }, [statusFilter, executorFilter, machineFilter, trimmedSearch, agentById]);

  const pipeline = useExecutionPipeline({
    params,
    setParams,
    hasListing: Boolean(safeListing),
    hasBaseError: Boolean(tasksError || overviewError),
    baseRevoked: tasksRevoked,
    extraRevokeKeys: DISPATCH_EXTRA_REVOKE_KEYS,
    filterKeySuffix: `${statusFilter}|${agentFilter}|${executorFilter}|${machineFilter}`,
    baseSources: [safeListing?.tasks, safeListing?.children, safeOverview?.moving, safeOverview?.recent],
    excludeProjects: archivedIds,
    scopeProjectId: agentFilter || undefined,
    bucketByProject: true,
    ended: {
      project: agentFilter,
      lead: '',
      allowEnded: statusFilter === 'all',
    },
    filterPredicate,
    groupListTasks: true,
  });

  const { win, viewMode, selectedTaskId, searchText, selectScope, history, listTasks, selectedTaskSummary } = pipeline;
  const { activePreset, from, to, hasExplicitDates } = win;
  const { visibleTasks, pendingNewCount, mergePendingNew } = pipeline.stable;

  const split = useInspectorSplit({
    containerRef: workspaceRef,
    storageKey: INSPECTOR_WIDTH_KEY,
    selectedTaskId,
    minWidth: MIN_INSPECTOR_WIDTH,
    maxWidth: MAX_INSPECTOR_WIDTH,
    maxedWidth: MAXIMIZED_INSPECTOR_WIDTH,
    defaultWidth: DEFAULT_INSPECTOR_WIDTH,
    onDismiss: dismissInspector,
  });

  const baseStats = useMemo(() => summarizeTaskFacts([pipeline.baseIndex.facts]), [pipeline.baseIndex.facts]);
  const taskStats = useMemo(
    () => (pipeline.allExtras.length === 0 ? baseStats : summarizeTaskFacts([pipeline.baseIndex.facts, pipeline.allExtras])),
    [baseStats, pipeline.baseIndex.facts, pipeline.allExtras],
  );

  const warnPercent = useMemo(() => {
    const raw = settingsPage?.settings?.find((s) => s.key === 'quota.warnPercent')?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  }, [settingsPage?.settings]);

  const activeMachines = useMemo(() => (accountsPage?.machines ?? []).filter(isActiveMachine), [accountsPage?.machines]);

  const metrics = useMemo<LiveStripMetrics>(() => {
    const onlineMachines = activeMachines.filter((m) => Boolean(m.node?.connected)).length;
    const offlineMachines = Math.max(0, activeMachines.length - onlineMachines);
    const reloginAcc = (accountsPage?.accounts ?? []).filter(
      (a) => a.credential === 'missing' || a.credential === 'rejected' || a.status?.rejected === true,
    ).length;
    const reloginQuota = (quotaPage?.logins ?? []).filter((l) => l.status?.rejected === true).length;
    const pausedAgents = shownAgents.filter((a) => a.paused_at != null).length;
    const outboxFailures = safeOverview?.outbox?.failures ?? safeOverview?.state?.outbox?.failures ?? [];
    const outboxUnknown = outboxFailures.filter((item) => isUncertainDelivery(item.error)).length;
    const outboxGivenUp = Math.max(
      outboxFailures.length,
      safeOverview?.outbox?.given_up ?? service?.outbox?.given_up ?? 0,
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
      running: taskStats.running,
      queued: taskStats.queued,
      attention: taskStats.attention,
      scheduled: taskStats.scheduled,
      onlineMachines,
      totalMachines: activeMachines.length,
      activeRuns: taskStats.running,
      reloginAccounts: Math.max(reloginAcc, reloginQuota),
      paused: Boolean(service?.dispatch?.paused),
      pausedAgents,
      degraded: Boolean(service?.dispatch?.degraded),
      needsVerification: taskStats.needsVerification,
      outboxUnknown,
      outboxGivenUp,
      offlineMachines,
      launchingRuns: service?.launching_runs?.length ?? 0,
      poolParked,
      poolOpenOps,
      poolNeedsVerify,
    };
  }, [accountsPage, activeMachines, taskStats, safeOverview?.outbox, safeOverview?.state?.outbox, quotaPage?.logins, service, shownAgents]);

  const executorOptions = useMemo(
    () => [...new Set([...(accountsPage?.executors ?? []), ...taskStats.executors])].sort(),
    [accountsPage?.executors, taskStats.executors],
  );

  const machineOptions = useMemo(
    () => [...new Set([...activeMachines.map((m) => m.id), ...taskStats.machines])].sort(),
    [activeMachines, taskStats.machines],
  );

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
    + (trimmedSearch ? 1 : 0);

  function clearFilters(): void {
    const next = new URLSearchParams(params);
    for (const key of ['from', 'to', 'window', 'history', 'status', 'agent', 'project', 'executor', 'machine', 'q']) {
      next.delete(key);
    }
    setParams(next, { replace: true });
  }

  function toggleQuotaMatrix(): void {
    setQuotaMatrixOpen((prev) => {
      const next = !prev;
      writeStorage(QUOTA_MATRIX_OPEN_KEY, next ? '1' : '0');
      return next;
    });
  }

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

            <V1Button
              size="xs"
              className="@max-[500px]/dispatch:ms-auto"
              disabled={typeof service?.dispatch?.paused !== 'boolean' || pause.isPending}
              title={t(service?.dispatch?.paused ? 'w3.paused' : 'w3.running', { count: metrics.running })}
              onClick={() => pause.mutate(!service?.dispatch?.paused)}
            >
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
                    'inline-flex h-7 max-sm:min-h-10 max-sm:min-w-10 pointer-coarse:min-h-10 pointer-coarse:min-w-10 justify-center cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium transition-[background-color,color] duration-[75ms]',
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
                <div data-slot="v1-dispatch-filters" className="grid gap-4">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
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
                  {[
                    { key: 'agent', value: agentFilter, label: t('v1.dispatch.filterProjectAll'), items: shownAgents.map((a) => [a.id, a.name] as const) },
                    { key: 'executor', value: executorFilter, label: t('v1.dispatch.filterExecutorAll'), items: executorOptions.map((ex) => [ex, ex] as const) },
                    { key: 'machine', value: machineFilter, label: t('v1.dispatch.filterMachineAll'), items: machineOptions.map((m) => [m, m] as const) },
                  ].map((sel) => (
                    <select
                      key={sel.key}
                      aria-label={sel.label}
                      value={sel.value}
                      onChange={(event) => updateParam(sel.key, event.target.value || null)}
                      className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
                    >
                      <option value="">{sel.label}</option>
                      {sel.items.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
                    </select>
                  ))}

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
          activeRunsByLogin={taskStats.activeRunsByLogin}
          open={quotaMatrixOpen}
          onToggleOpen={toggleQuotaMatrix}
        />

        {(overviewError || tasksError) ? (
          <div
            role="alert"
            className="flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--state-failed-soft)] px-4 py-2 text-xs text-[var(--state-failed)]"
          >
            <span>
              {tasksRevoked
                ? messageOf(tasksError)
                : overviewRevoked
                  ? messageOf(overviewError)
                  : ((safeListing && tasksError) || (safeOverview && overviewError))
                    ? t('v1.w2.stale', { reason: messageOf(overviewError ?? tasksError) })
                    : messageOf(overviewError ?? tasksError)}
            </span>
          </div>
        ) : null}

        {pause.error && <p role="alert" className="px-4 text-xs">{messageOf(pause.error)}</p>}
        {service?.dispatch?.paused && <p role="status" className="border-b border-[var(--border-subtle)] px-4 py-1.5 text-xs">{t('w3.paused', { count: metrics.running })}</p>}
        <PendingNewBanner count={pendingNewCount} onMerge={mergePendingNew} />

        {/* Live Task Stream (occupies 85%+ of viewport height at 1440x900) */}
        <ExecutionViewBody
          scope="global"
          isPending={tasksPending}
          pipeline={pipeline}
          hasSecondaryFilters={hasSecondaryFilters}
          showNoMatches={activeFilterCount > 0 || hasSecondaryFilters}
          agentById={agentById}
          onClearFilters={clearFilters}
          onSelectGraphTask={(id) => updateParam('task', id)}
          renderList={() => (
            <DispatchTaskList
              tasks={listTasks}
              allTasks={visibleTasks}
              agentById={agentById}
              selectedTaskId={selectedTaskId}
              revoked={tasksRevoked || overviewRevoked || history.revoked}
              scopeKey={`${agentFilter}|${win.scope}`}
              onSelectTask={(id) => updateParam('task', id)}
              footer={history.enabled ? <EndedPageStatus history={history} /> : undefined}
            />
          )}
        />
      </div>

      {/* On-Demand Right Inspector: slides out ONLY when a task is selected */}
      {selectedTaskId && !tasksRevoked ? (
        <>
          <InspectorResizeHandle split={split} resetValue={DEFAULT_INSPECTOR_WIDTH} />
          <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
            <TaskDetailPane
              key={selectedTaskId}
              dispatch
              sheet={!split.showDocked}
              taskId={selectedTaskId}
              taskSummary={selectedTaskSummary}
              agent={selectedTaskSummary?.project_id ? agentById.get(selectedTaskSummary.project_id) : undefined}
              accountsPage={accountsPage}
              width={split.width}
              maximized={split.maximized}
              onToggleMaximize={split.toggleMaximize}
              onClose={() => updateParam('task', null)}
            />
          </Suspense>
        </>
      ) : null}
    </div>
  );
}
