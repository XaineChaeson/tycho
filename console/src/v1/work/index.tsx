// Agent Worklines (`#/v1/agents/:id/work`) — Batch 2 complete rewrite.
// Replaces the classic WorkRow / ProjectDispatchGraph bridge with Console v1 twenty × orca craft:
// - Compact single-row secondary toolbar (h-10): List / Timeline switch,
//   optional agent member filter (`全部 / 主智能体 / 分管`, shown only when `hasSubLeads`),
//   search filter, Snooze toggle, and Global Dispatch shortcut.
// - Live List adopts Trigger.dev non-jumping live refresh (`useStableTasks`), Pinned Threads group,
//   inline streaming tool-call expansion, Snooze/Unsnooze, Pin/Unpin, and native `<dialog>` write gates.
// - On-demand right `V1WorkInspector` (`实时流` / `派发诊断` / `变更 Diff` with Orca-style `V1DiffPanel`),
//   enforcing center width >= 420px.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellOff, BellRing, Ellipsis, ExternalLink, Pin, PinOff, Search, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { tierDisplayLabel } from '@shared/labels.ts';
import { useWakeBoundary } from './use-wake-boundary';
import { HistoryEvidence } from '@/components/history-evidence';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, projectsQuery, projectTeamQuery, tasksQuery } from '@/lib/queries';
import type { Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import { isBareUlid, V1Badge, V1Button, V1Empty, V1SectionLabel } from '../primitives.tsx';
import { TaskDetailPane, type WorkInspectorTab } from '../task-detail-pane';
import { useTimelineCopy } from '../timeline/timeline-copy';
import { taskGroup, taskGroupOrder } from '../task-presentation';
import { PhaseLegend } from '../timeline/index.tsx';
import { ViewSwitch } from '../timeline/view-switch';
import { DateFields, WorkScopeSwitch } from './date-window';
import {
  ExecutionTaskRow,
  ExecutionViewBody,
  InspectorResizeHandle,
  PendingNewBanner,
  TaskQuickActionDialog,
  useInspectorSplit,
  useTaskQuickAction,
} from './execution-shared';
import { isAccessRevokedError, useExecutionPipeline, type TaskFact, type TaskGroup } from './execution-tasks';
import { useSnoozedTasks } from './snooze.ts';
import { useTaskHierarchy, useToggleSet, VirtualFlowRows } from './task-hierarchy';
import { EndedPageStatus } from './use-ended-tasks';

const WORK_INSPECTOR_WIDTH_KEY = 'tycho.v1.workInspectorWidth';
const DEFAULT_INSPECTOR_FLOOR = 560;
const DIFF_PREFERRED_WIDTH = 760;
const MIN_INSPECTOR_WIDTH = 360;
const MAX_INSPECTOR_WIDTH = 780;
const MAXIMIZED_INSPECTOR_WIDTH = 920;
const EMPTY_TASKS: readonly Task[] = [];

export default function V1AgentWorkPage() {
  const { agentId, leads: briefLeads, hasSubLeads: workspaceHasLeads } = useV1Agent();
  const { t } = useI18n();
  const timelineCopy = useTimelineCopy();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const [expandedIds, toggleExpand] = useToggleSet();
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const memberFilter = params.get('lead') || 'all';
  const trimmedSearch = (params.get('q') ?? '').trim();
  const rawTab = params.get('tab');
  const inspectorTab: WorkInspectorTab = rawTab === 'diff' ? 'diff' : rawTab === 'diag' ? 'diag' : 'live';

  const closeInspector = useCallback(() => {
    const next = new URLSearchParams(params);
    next.delete('task');
    next.delete('run');
    next.delete('tab');
    setParams(next, { replace: true });
  }, [params, setParams]);

  const { data: listing, error: listingError, isPending: listingPending } = useQuery(tasksQuery);
  const listingRevoked = isAccessRevokedError(listingError);
  const safeListing = listingRevoked ? undefined : listing;
  const { data: projects } = useQuery(projectsQuery);
  const { data: accountsPage } = useQuery({ ...accountsQuery, retry: false });
  const { data: teamData } = useQuery({ ...projectTeamQuery(agentId), retry: false });

  const agentById = useMemo(
    () => new Map<string, Project>((projects ?? []).map((p) => [p.id, p])),
    [projects],
  );

  const liveLeads = useMemo(() => {
    if (teamData?.leads && teamData.leads.length > 0) {
      return teamData.leads.filter((l) => l.state !== 'retired');
    }
    return briefLeads;
  }, [teamData?.leads, briefLeads]);

  const filterPredicate = useMemo(() => {
    const kw = trimmedSearch.toLowerCase();
    if (!kw) return undefined;
    return (fact: TaskFact): boolean => {
      const { task } = fact;
      const mach = fact.machine;
      return `${task.id} ${task.title} ${fact.executor} ${mach} ${task.lead_name ?? ''}`.toLowerCase().includes(kw);
    };
  }, [trimmedSearch]);

  const pipeline = useExecutionPipeline({
    params,
    setParams,
    hasListing: Boolean(safeListing),
    hasBaseError: Boolean(listingError),
    baseRevoked: listingRevoked,
    filterKeySuffix: `${agentId}|${memberFilter}`,
    baseSources: [safeListing?.tasks, safeListing?.children],
    onlyProjectId: agentId,
    ended: {
      project: agentId,
      lead: memberFilter === 'all' ? '' : memberFilter,
      allowEnded: true,
    },
    knownSubLeads: workspaceHasLeads || liveLeads.length > 0,
    memberFilter,
    filterPredicate,
  });

  const {
    win, viewMode, selectedTaskId, searchText: search, selectScope,
    history, projectFacts, factById, hasSubLeads, hasRunning, complete, selectedTaskSummary,
  } = pipeline;
  const { activePreset, from, to, hasExplicitDates } = win;
  const { visibleTasks, pendingNewCount, mergePendingNew } = pipeline.stable;
  const quickAction = useTaskQuickAction(agentId, undefined, undefined, {
    revoked: listingRevoked || history.revoked,
    scopeKey: `${agentId}|${memberFilter}|${win.scope}`,
  });

  const split = useInspectorSplit({
    containerRef,
    storageKey: WORK_INSPECTOR_WIDTH_KEY,
    selectedTaskId,
    minWidth: MIN_INSPECTOR_WIDTH,
    maxWidth: MAX_INSPECTOR_WIDTH,
    maxedWidth: MAXIMIZED_INSPECTOR_WIDTH,
    defaultWidth: (w) => Math.min(MAX_INSPECTOR_WIDTH, Math.max(DEFAULT_INSPECTOR_FLOOR, Math.round(w * 0.42))),
    preferredMinWidth: inspectorTab === 'diff' ? DIFF_PREFERRED_WIDTH : undefined,
    onDismiss: closeInspector,
  });

  const agentTasks = useMemo(() => projectFacts.map((fact) => fact.task), [projectFacts]);
  const { isSnoozed, toggleSnooze } = useSnoozedTasks(agentTasks);

  useWakeBoundary(agentTasks);
  // Only tick per-second duration updates while the list view is active and showing a live run.
  useEffect(() => {
    if (viewMode !== 'list' || !hasRunning) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [viewMode, hasRunning]);

  const hasSecondaryFilters = Boolean(trimmedSearch);
  const activeFilterCount = (hasSecondaryFilters ? 1 : 0) + (hasExplicitDates ? 1 : 0) + (hasSubLeads && memberFilter !== 'all' ? 1 : 0);

  const { snoozedTasks, awake } = useMemo(() => {
    const snoozedList: Task[] = [];
    const awakeList: Task[] = [];
    for (const task of visibleTasks) {
      if (isSnoozed(task.id)) snoozedList.push(task);
      else awakeList.push(task);
    }
    return { snoozedTasks: snoozedList, awake: awakeList };
  }, [visibleTasks, isSnoozed]);

  const activeListTasks = viewMode === 'list' ? awake : EMPTY_TASKS;
  const hierarchy = useTaskHierarchy(activeListTasks, activeListTasks);

  // `hierarchy.rows` is already DFS-flattened (each root followed immediately by its expanded subtree),
  // so one pass partitions both section root counts and virtualizable rows without re-walking children.
  const groupSections = useMemo(() => {
    const counts: Record<TaskGroup, number> = { attention: 0, active: 0, pinned: 0, history: 0 };
    const rows: Record<TaskGroup, Task[]> = { attention: [], active: [], pinned: [], history: [] };
    if (viewMode !== 'list') return { counts, rows };
    let currentGroup: TaskGroup = 'history';
    for (const task of hierarchy.rows) {
      if ((hierarchy.depths.get(task.id) ?? 0) === 0) {
        currentGroup = factById.get(task.id)?.group ?? taskGroup(task);
        counts[currentGroup] += 1;
      }
      rows[currentGroup].push(task);
    }
    return { counts, rows };
  }, [viewMode, hierarchy.rows, hierarchy.depths, factById]);

  function updateParam(key: string, value: string | null, clearSearch = false): void {
    const next = new URLSearchParams(params);
    if (key === 'lead') {
      for (const k of ['task', 'run', 'thread', 'tab']) next.delete(k);
    }
    if (key === 'from' || key === 'to') {
      next.delete('window');
      next.delete('history');
    }
    if (clearSearch) {
      for (const k of ['q', 'from', 'to', 'window', 'history']) next.delete(k);
    }
    if (!value || (key === 'lead' && value === 'all')) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  }

  function selectTask(taskId: string, tab?: WorkInspectorTab): void {
    const next = new URLSearchParams(params);
    next.delete('run');
    next.set('task', taskId);
    if (tab) next.set('tab', tab);
    setParams(next, { replace: true });
  }

  async function togglePin(task: Task): Promise<void> {
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/thread`, { pinned: !task.thread_pinned });
      await invalidateDomains(client, ['tasks', 'overview'], { taskId: task.id });
    } catch {
      // Ignore transient errors; user sees unchanged state.
    }
  }

  const showRowMeta = split.centerWidth >= 740;
  const showRowHoverActions = split.centerWidth >= 560;

  function renderWorkRow(task: Task, snoozed: boolean): ReactNode {
    const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;
    const rawLogin = task.assignment?.login_name ?? task.latest_run?.login_name ?? null;
    const loginLabel = rawLogin && !isBareUlid(rawLogin) ? rawLogin : null;
    const tier = task.assignment?.tier ?? task.tier ?? null;

    return (
      <ExecutionTaskRow
        task={task}
        variant="work"
        selected={selectedTaskId === task.id}
        expanded={expandedIds.has(task.id)}
        hierarchy={hierarchy}
        nowMs={nowMs}
        showQuickActions={showRowHoverActions}
        onToggleExpand={() => toggleExpand(task.id)}
        onSelect={() => selectTask(task.id)}
        onRequestAction={quickAction.requestAction}
        badges={hasSubLeads && memberFilter === 'all' && task.lead_name ? <V1Badge tone="neutral">{task.lead_name}</V1Badge> : null}
        meta={showRowMeta ? (
          <div className="flex flex-none items-center gap-1.5 font-mono text-[11px] text-[var(--fg-tertiary)]">
            {executor ? <span className="text-[var(--fg-secondary)]">{executor}</span> : null}
            {loginLabel ? <span className="max-w-[110px] truncate">· {loginLabel}</span> : null}
            {tier ? <span>· {tierDisplayLabel(tier)}</span> : null}
          </div>
        ) : null}
        menu={(
          <Menu>
            <MenuTrigger asChild>
              <V1Button size="icon" variant="ghost" aria-label={t('common.more')} title={task.title}>
                <Ellipsis className="size-4" aria-hidden="true" />
              </V1Button>
            </MenuTrigger>
            <MenuContent>
              <MenuItem onSelect={() => void togglePin(task)}>
                {task.thread_pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
                {t(task.thread_pinned ? 'v1.work.unpinThread' : 'v1.work.pinThread')}
              </MenuItem>
              <MenuItem onSelect={() => toggleSnooze(task)}>
                {snoozed ? <BellRing aria-hidden="true" /> : <BellOff aria-hidden="true" />}
                {t(snoozed ? 'v1.work.unsnooze' : 'v1.work.snooze')}
              </MenuItem>
              {task.state === 'done' && !task.thread_archived_at && (
                <MenuItem onSelect={() => quickAction.requestAction(task, 'archive')}>
                  {t('v1.work.archiveThread')}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
        )}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      data-slot="v1-work-page"
      className="flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--surface-primary)]"
    >
      {/* Center Primary Pane (strictly >= 420px) */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
        {/* Compact Single-Row Secondary Toolbar (h-10) */}
        <div
          data-slot="v1-work-toolbar"
          className="flex min-h-10 flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-1.5"
        >
          <ViewSwitch value={viewMode} onChange={view => updateParam('view', view)} />
          <div className="ms-auto flex flex-wrap items-center gap-1.5">
            <WorkScopeSwitch value={activePreset} onChange={selectScope} />
            <Sheet>
              <SheetTrigger asChild>
                <V1Button size="xs" variant="ghost" className="max-sm:min-h-10 pointer-coarse:min-h-10" aria-label={t('v1.dispatch.filterToggle')}>
                  <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.filterToggle')}</span>
                  {activeFilterCount > 0 ? (
                    <span aria-hidden="true" className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--cta-bg)] px-1 font-mono text-[10px] leading-none text-[var(--cta-fg)] tabular-nums">
                      {activeFilterCount}
                    </span>
                  ) : null}
                </V1Button>
              </SheetTrigger>
              <SheetContent title={t('v1.dispatch.filterToggle')} className="sm:max-w-sm">
                <div className="flex flex-col gap-4">
                  {/* Agent Member Filter — ONLY shown when `hasSubLeads` */}
                  {hasSubLeads ? (
                    <div
                      role="group"
                      data-slot="v1-work-member-filter"
                      aria-label={t('v1.work.memberFilterAria')}
                      className="inline-flex flex-wrap items-center gap-1"
                    >
                      {[
                        { id: 'all', label: t('v1.work.memberAll'), clamp: false },
                        { id: 'root', label: t('v1.work.memberMain'), clamp: false },
                        ...liveLeads.map((lead) => ({ id: lead.id, label: lead.name, clamp: true })),
                      ].map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={memberFilter === opt.id}
                          onClick={() => updateParam('lead', opt.id)}
                          className={cn(
                            'inline-flex h-6 cursor-pointer items-center rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-[75ms]',
                            opt.clamp && 'max-w-[140px] truncate',
                            memberFilter === opt.id
                              ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                              : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                          )}
                        >
                          {opt.clamp ? <span className="truncate">{opt.label}</span> : opt.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <div className="relative w-full">
                    <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
                    <input
                      type="search"
                      value={search}
                      onChange={event => updateParam('q', event.target.value)}
                      placeholder={t('v1.work.searchPlaceholder')}
                      aria-label={t('v1.work.searchAria')}
                      autoComplete="off"
                      className="h-6 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] pr-2 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
                    />
                  </div>

                  {snoozedTasks.length > 0 ? (
                    <button
                      type="button"
                      aria-pressed={showSnoozed}
                      onClick={() => setShowSnoozed((prev) => !prev)}
                      className={cn(
                        'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-colors duration-[75ms]',
                        showSnoozed
                          ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                          : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                      )}
                    >
                      <BellOff className="size-3" aria-hidden="true" />
                      <span>{t('v1.work.snoozedPill', { count: snoozedTasks.length })}</span>
                    </button>
                  ) : null}

                  {showRowMeta ? (
                    <Link
                      to={`/dispatch?agent=${encodeURIComponent(agentId)}`}
                      className="inline-flex items-center gap-1 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
                    >
                      <span>{t('v1.work.openGlobalDispatch')}</span>
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </Link>
                  ) : null}
                  <DateFields from={from} to={to} activePreset={activePreset} onSelectScope={selectScope} change={updateParam} />
                  {viewMode === 'timeline' && <PhaseLegend />}
                  <details className="text-xs">
                    <summary className="cursor-pointer">{t('proj.work.historyEvidenceTitle')}</summary>
                    <HistoryEvidence key={agentId} projectId={agentId} />
                  </details>
                </div>
              </SheetContent>
            </Sheet>
          </div>
        </div>

        <PendingNewBanner count={viewMode === 'list' ? pendingNewCount : 0} onMerge={mergePendingNew} />
        {listingError && (
          <p role="alert" className="p-3 text-xs">
            {safeListing ? t('v1.w2.stale', { reason: messageOf(listingError) }) : messageOf(listingError)}
          </p>
        )}

        <ExecutionViewBody
          scope="agent"
          isPending={listingPending}
          pipeline={pipeline}
          hasSecondaryFilters={hasSecondaryFilters}
          showNoMatches={hasSecondaryFilters || hasExplicitDates}
          agentById={agentById}
          onClearFilters={() => updateParam('lead', 'all', true)}
          onSelectGraphTask={(id) => selectTask(id)}
          renderList={() => (
            <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
              {!visibleTasks.length && complete && (
                <V1Empty title={t('v1.work.emptyTitle')} description={t('v1.work.emptyDesc')} />
              )}
              {taskGroupOrder.map((group) => {
                const count = groupSections.counts[group];
                const rows = groupSections.rows[group];
                if (!count) return null;
                const label = t({
                  attention: 'v1.w2.attention',
                  active: 'v1.w2.active',
                  pinned: 'v1.work.groupPinned',
                  history: 'v1.w2.history',
                }[group]);
                return (
                  <section key={group} data-slot={`v1-work-${group}`} className="border-b border-[var(--border-subtle)]">
                    <div className="flex h-7 items-center gap-2 bg-[var(--surface-subtle)] px-4">
                      <V1SectionLabel>{label}</V1SectionLabel>
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                        {hierarchy.children.size ? timelineCopy('list.rootCount', { count }) : count}
                      </span>
                    </div>
                    <VirtualFlowRows
                      items={rows}
                      itemKey={(task) => task.id}
                      scrollRef={listScrollRef}
                      estimateSize={(i) => (expandedIds.has(rows[i]?.id ?? '') ? 220 : 40)}
                      measureOffset
                      rowClassName="border-b border-[var(--border-subtle)]"
                      listClassName="divide-y divide-[var(--border-subtle)]"
                      renderItem={(task) => renderWorkRow(task, false)}
                    />
                  </section>
                );
              })}
              {history.enabled ? (
                <div
                  data-slot="v1-list-footer"
                  className="flex items-center justify-center px-[var(--table-cell-px)] py-2.5"
                >
                  <EndedPageStatus history={history} />
                </div>
              ) : null}
              {showSnoozed && snoozedTasks.length > 0 ? (
                <section data-slot="v1-work-snoozed">
                  <div className="flex h-7 items-center gap-2 bg-[var(--surface-subtle)] px-4">
                    <BellOff className="size-3 text-[var(--fg-tertiary)]" aria-hidden="true" />
                    <V1SectionLabel>{t('v1.work.groupSnoozed')}</V1SectionLabel>
                    <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                      {snoozedTasks.length}
                    </span>
                  </div>
                  <VirtualFlowRows
                    items={snoozedTasks}
                    itemKey={(task) => task.id}
                    scrollRef={listScrollRef}
                    estimateSize={(i) => (expandedIds.has(snoozedTasks[i]?.id ?? '') ? 220 : 40)}
                    measureOffset
                    rowClassName="border-b border-[var(--border-subtle)]"
                    listClassName="divide-y divide-[var(--border-subtle)]"
                    renderItem={(task) => renderWorkRow(task, true)}
                  />
                </section>
              ) : null}
            </div>
          )}
        />
      </div>

      {/* On-Demand Right Task Inspector (`实时流` / `派发诊断` / `变更 Diff`) */}
      {selectedTaskId && !listingRevoked ? (
        <>
          <InspectorResizeHandle split={split} resetValue={null} />
          <TaskDetailPane
            key={selectedTaskId}
            sheet={!split.showDocked}
            taskId={selectedTaskId}
            projectId={agentId}
            leadId={memberFilter === 'all' ? undefined : memberFilter === 'root' ? null : memberFilter}
            taskSummary={selectedTaskSummary}
            accountsPage={accountsPage}
            width={split.width}
            maximized={split.maximized}
            activeTab={inspectorTab}
            onTabChange={(nextTab) => updateParam('tab', nextTab === 'live' ? null : nextTab)}
            onToggleMaximize={split.toggleMaximize}
            onClose={closeInspector}
          />
        </>
      ) : null}

      <TaskQuickActionDialog state={quickAction} />
    </div>
  );
}
