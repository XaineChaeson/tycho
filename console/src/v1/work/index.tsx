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
import {
  BellOff,
  BellRing,
  Ellipsis,
  ExternalLink,
  SlidersHorizontal,
  Pin,
  PinOff,
  Search,
  Sparkles,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { tierDisplayLabel } from '@shared/labels.ts';
import { TaskRow, useTaskRows } from './task-row';
import { useWorkCopy } from './work-copy';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, projectsQuery, projectTeamQuery, tasksQuery } from '@/lib/queries';
import type { Project, Task } from '@/lib/types';
import { orderedTasks, taskGroupOrder } from '../task-presentation';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import { useStableTasks } from '../dispatch/use-stable-tasks.ts';
import {
  isBareUlid,
  V1Badge,
  V1Button,
  V1Empty,
  V1ResizeHandle,
  V1SectionLabel,
} from '../primitives.tsx';
import { useListClock, useTaskHierarchy } from './task-hierarchy';
import { executionView, ViewSwitch } from '../timeline/view-switch';
import { DispatchGraph } from '../timeline/dispatch-graph';
import { Sheet, SheetTrigger, SheetContent } from '@/components/ui/dialog';
import { PhaseLegend, V1TimelinePanel } from '../timeline/index.tsx';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { HistoryEvidence } from '@/components/history-evidence';
import { TaskDetailPane, type WorkInspectorTab } from '../task-detail-pane';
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
} from './date-window';
import { EndedPageStatus, useEndedTasks } from './use-ended-tasks';
import { useSnoozedTasks } from './snooze.ts';


const WORK_INSPECTOR_WIDTH_KEY = 'tycho.v1.workInspectorWidth';
const DEFAULT_INSPECTOR_FLOOR = 560;
const DIFF_PREFERRED_WIDTH = 760;
const MIN_INSPECTOR_WIDTH = 360;
const MAX_INSPECTOR_WIDTH = 780;
const MAXIMIZED_INSPECTOR_WIDTH = 920;
const MIN_CENTER_WIDTH = 420;

function readWidth(): number | null {
  try {
    const raw = localStorage.getItem(WORK_INSPECTOR_WIDTH_KEY);
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, Math.round(n)));
  } catch {
    return null;
  }
}

function writeWidth(w: number | null): void {
  try {
    if (w === null) localStorage.removeItem(WORK_INSPECTOR_WIDTH_KEY);
    else localStorage.setItem(WORK_INSPECTOR_WIDTH_KEY, String(w));
  } catch {
    // Ignore storage refusal.
  }
}

export default function V1AgentWorkPage() {
  const { agentId, leads: briefLeads, hasSubLeads: workspaceHasLeads } = useV1Agent();
  const { t } = useI18n();
  const copy = useWorkCopy();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(1200);
  const [savedWidth, setInspectorWidth] = useState(readWidth);
  const [maximized, setMaximized] = useState(false);
  const search = params.get('q') ?? '';
  const [showSnoozed, setShowSnoozed] = useState(false);
  const rawView = params.get('view');
  const viewMode = executionView(rawView);
  const memberFilter = params.get('lead') || 'all';
  const selectedTaskId = params.get('task') || null;
  const rawTab = params.get('tab');
  const inspectorTab: WorkInspectorTab = rawTab === 'diff' ? 'diff' : rawTab === 'diag' ? 'diag' : 'live';

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setContainerWidth(Math.round(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Dismiss inspector cleanly on Escape.
  useEffect(() => {
    if (!selectedTaskId) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (document.querySelector('dialog[open], [role="dialog"][data-state="open"]')) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
      const next = new URLSearchParams(params);
      next.delete('task');
      next.delete('run');
      next.delete('tab');
      setParams(next, { replace: true });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedTaskId, params, setParams]);

  const { data: listing, error: listingError, isPending: listingPending } = useQuery(tasksQuery);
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

  const [windowAnchor] = useState(Date.now);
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
    hasExplicitDates,
    invalidDates,
  } = win;
  const endedEnabled = !invalidDates && (
    scope === 'all'
    || scope === 'custom'
    || (scope === '48h' && (viewMode !== 'graph' || Boolean(search.trim()) || memberFilter !== 'all'))
  );
  const history = useEndedTasks(
    agentId,
    memberFilter === 'all' ? '' : memberFilter,
    search,
    endedEnabled,
    scope === 'all' ? undefined : dateStart,
    scope === 'custom' ? dateEnd : undefined,
  );
  const agentTasks = useMemo(() => orderedTasks(
    [listing?.tasks, listing?.children, history.tasks],
    task => task.project_id === agentId,
  ), [listing?.tasks, listing?.children, history.tasks, agentId]);

  const hasSubLeads = workspaceHasLeads || liveLeads.length > 0 || agentTasks.some((task) => Boolean(task.lead_id));
  const { isSnoozed, toggleSnooze } = useSnoozedTasks(agentTasks);

  const nowMs = useListClock(viewMode === 'list' ? agentTasks : undefined);

  const memberScopedTasks = useMemo(() => {
    if (!hasSubLeads || memberFilter === 'all') return agentTasks;
    return agentTasks.filter((task) => (
      memberFilter === 'root' ? !task.lead_id : task.lead_id === memberFilter
    ));
  }, [agentTasks, hasSubLeads, memberFilter]);
  const filteredTasks = useMemo(() => {
    const bounds = { scope, dateStart, explicitStart, explicitEnd };
    const kw = search.trim().toLowerCase();
    return memberScopedTasks.filter((task) => {
      if (!inWorkScope(task, bounds)) return false;
      if (kw) {
        const ex = task.assignment?.executor ?? task.latest_run?.executor ?? '';
        const mach = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? '';
        const hay = `${task.id} ${task.title} ${ex} ${mach} ${task.lead_name ?? ''}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [memberScopedTasks, scope, dateStart, explicitStart, explicitEnd, search]);

  const filterKey = `${agentId}|${scope}|${from}|${to}|${memberFilter}|${search.trim().toLowerCase()}`;
  const { visibleTasks, pendingNewCount, mergePendingNew } = useStableTasks(
    filteredTasks,
    listing ? filterKey : null,
    selectedTaskId,
    viewMode === 'list',
    history.appendedIds,
  );
  const graphTasks = useMemo(
    () => (viewMode === 'graph' && scope === 'open' ? withOpenCausalAncestors(visibleTasks, memberScopedTasks) : visibleTasks),
    [viewMode, scope, visibleTasks, memberScopedTasks],
  );
  const complete = !listingError && (!history.enabled || history.query.isSuccess && !history.query.isFetching);
  const hasSecondaryFilters = Boolean(search.trim());
  const activeFilterCount = (hasSecondaryFilters ? 1 : 0) + (hasExplicitDates ? 1 : 0) + (hasSubLeads && memberFilter !== 'all' ? 1 : 0);

  const { awake, snoozedTasks } = useMemo(() => {
    const awake: Task[] = [];
    const snoozedTasks: Task[] = [];
    for (const task of visibleTasks) {
      if (isSnoozed(task.id)) snoozedTasks.push(task);
      else awake.push(task);
    }
    return { awake, snoozedTasks };
  }, [visibleTasks, isSnoozed]);
  const hierarchy = useTaskHierarchy(viewMode === 'list' ? awake : undefined);

  function selectScope(preset: WorkScopePreset): void {
    const next = new URLSearchParams(params);
    applyWorkScopeParams(next, preset);
    setParams(next, { replace: true });
  }

  function updateParam(key: string, value: string | null, clearSearch = false): void {
    const next = new URLSearchParams(params);
    if (key === 'lead') {
      next.delete('task');
      next.delete('run');
      next.delete('thread');
      next.delete('tab');
    }
    if (key === 'from' || key === 'to') {
      next.delete('window');
      next.delete('history');
    }
    if (clearSearch) {
      next.delete('q');
      next.delete('from');
      next.delete('to');
      next.delete('window');
      next.delete('history');
    }
    if (!value || (key === 'lead' && value === 'all')) {
      next.delete(key);
    } else {
      next.set(key, value);
    }
    setParams(next, { replace: true });
  }

  function selectTask(taskId: string, tab?: WorkInspectorTab): void {
    const next = new URLSearchParams(params);
    next.delete('run');
    next.set('task', taskId);
    if (tab) next.set('tab', tab);
    setParams(next, { replace: true });
  }

  function closeInspector(): void {
    const next = new URLSearchParams(params);
    next.delete('task');
    next.delete('run');
    next.delete('tab');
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

  const maxAllowedInspector = Math.max(MIN_INSPECTOR_WIDTH, containerWidth - MIN_CENTER_WIDTH);
  const inspectorWidth = savedWidth ?? Math.min(MAX_INSPECTOR_WIDTH, Math.max(DEFAULT_INSPECTOR_FLOOR, Math.round(containerWidth * 0.42)));
  const desiredWidth = maximized
    ? MAXIMIZED_INSPECTOR_WIDTH
    : inspectorTab === 'diff'
      ? Math.max(inspectorWidth, DIFF_PREFERRED_WIDTH)
      : inspectorWidth;
  const effectiveInspectorWidth = Math.min(desiredWidth, maxAllowedInspector);
  const showInspector = Boolean(selectedTaskId) && containerWidth >= MIN_CENTER_WIDTH + MIN_INSPECTOR_WIDTH;
  const centerWidth = showInspector ? Math.max(MIN_CENTER_WIDTH, containerWidth - effectiveInspectorWidth) : containerWidth;
  const showRowMeta = centerWidth >= 740;
  const { rowProps, confirm, dialog } = useTaskRows(hierarchy, nowMs, selectedTaskId, selectTask, agentId);
  const showRowHoverActions = centerWidth >= 560;

  const selectedTaskSummary = useMemo(
    () => agentTasks.find((task) => task.id === selectedTaskId),
    [agentTasks, selectedTaskId],
  );

  function renderWorkRow(task: Task, snoozed: boolean): React.ReactNode {
    const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;
    const rawLogin = task.assignment?.login_name ?? task.latest_run?.login_name ?? null;
    const loginLabel = rawLogin && !isBareUlid(rawLogin) ? rawLogin : null;
    const tier = task.assignment?.tier ?? task.tier ?? null;
    return (
      <div key={task.id}>
        <TaskRow
          {...rowProps(task)}
          badges={hasSubLeads && memberFilter === 'all' && task.lead_name ? (
            <V1Badge tone="neutral">{task.lead_name}</V1Badge>
          ) : null}
          metadata={showRowMeta ? (
            <div className="flex flex-none items-center gap-1.5 font-mono text-[11px] text-[var(--fg-tertiary)]">
              {executor ? <span className="text-[var(--fg-secondary)]">{executor}</span> : null}
              {loginLabel ? <span className="max-w-[110px] truncate">· {loginLabel}</span> : null}
              {tier ? <span>· {tierDisplayLabel(tier)}</span> : null}
            </div>
          ) : null}
          menu={<Menu>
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
              {task.state === 'done' && !task.thread_archived_at && <MenuItem onSelect={() => confirm(task, 'archive')}>{t('v1.work.archiveThread')}</MenuItem>}
            </MenuContent>
          </Menu>}
          quick={showRowHoverActions}
        />
        {hierarchy.expanded.has(task.id) && hierarchy.children.get(task.id)?.map(child => renderWorkRow(child, isSnoozed(child.id)))}
      </div>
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
                <V1Button size="xs" variant="ghost" aria-label={t('v1.dispatch.filterToggle')}>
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
                <button
                  type="button"
                  aria-pressed={memberFilter === 'all'}
                  onClick={() => updateParam('lead', 'all')}
                  className={cn(
                    'inline-flex h-6 cursor-pointer items-center rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-[75ms]',
                    memberFilter === 'all'
                      ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                      : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  {t('v1.work.memberAll')}
                </button>
                <button
                  type="button"
                  aria-pressed={memberFilter === 'root'}
                  onClick={() => updateParam('lead', 'root')}
                  className={cn(
                    'inline-flex h-6 cursor-pointer items-center rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-[75ms]',
                    memberFilter === 'root'
                      ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                      : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  {t('v1.work.memberMain')}
                </button>
                {liveLeads.map((lead) => (
                  <button
                    key={lead.id}
                    type="button"
                    aria-pressed={memberFilter === lead.id}
                    onClick={() => updateParam('lead', lead.id)}
                    className={cn(
                      'inline-flex h-6 max-w-[140px] cursor-pointer items-center truncate rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-[75ms]',
                      memberFilter === lead.id
                        ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                        : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                    )}
                  >
                    <span className="truncate">{lead.name}</span>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="relative w-full">
              <Search
                className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]"
                strokeWidth={1.65}
                aria-hidden="true"
              />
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
              <details className="text-xs"><summary className="cursor-pointer">{t('proj.work.historyEvidenceTitle')}</summary><HistoryEvidence key={agentId} projectId={agentId} /></details>
              </div>
            </SheetContent>
          </Sheet>
          </div>
        </div>

        {/* Trigger.dev non-jumping live arrival pill */}
        {viewMode === 'list' && pendingNewCount > 0 ? (
          <div className="pointer-events-none sticky top-2 z-20 flex justify-center px-4 pt-2">
            <button
              type="button"
              onClick={mergePendingNew}
              className="pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--cta-bg)] px-3 text-xs font-medium text-[var(--cta-fg)] shadow-[var(--shadow-popover)] transition-colors duration-[75ms] hover:bg-[var(--cta-hover)]"
            >
              <Sparkles className="size-3" strokeWidth={1.75} aria-hidden="true" />
              <span>{t('v1.dispatch.pendingNewBanner', { count: pendingNewCount })}</span>
            </button>
          </div>
        ) : null}

        {/* Active View Body */}
        {listingError && <p role="alert" className="p-3 text-xs">{listing ? t('v1.w2.stale', { reason: messageOf(listingError) }) : messageOf(listingError)}</p>}
        {viewMode !== 'list' && history.enabled && history.query.error ? (
          <p role="alert" className="p-3 text-xs text-[var(--state-failed)]">{messageOf(history.query.error)}</p>
        ) : null}
        {invalidDates ? <p role="alert">{t('w3.invalidDates')}</p> : listingPending ? <p role="status" className="p-4 text-xs">{t('common.loading')}</p> : !listing ? null
          : !visibleTasks.length && complete && scope === 'open' && !hasSecondaryFilters ? (
            <WorkOpenEmptyState recentEndedCount={countRecentEnded48h(memberScopedTasks, win.recentCutoffMs)} onViewRecent={() => selectScope('48h')} />
          ) : !visibleTasks.length && complete && scope === '48h' && !hasSecondaryFilters ? (
            <WorkRecentEmptyState onViewAll={() => selectScope('all')} />
          ) : !visibleTasks.length && complete && (hasSecondaryFilters || hasExplicitDates) ? (
            <div className="flex flex-wrap items-center gap-2 p-4 text-xs">
              <p>{t('v1.w2.noMatches')}</p>
              <V1Button size="xs" onClick={() => updateParam('lead', 'all', true)}>{t('v1.dispatch.filterClear')}</V1Button>
              {scope === 'open' ? (
                <V1Button size="xs" variant="ghost" onClick={() => selectScope('all')}>{copy('empty.viewAll')}</V1Button>
              ) : null}
            </div>
          ) : viewMode === 'graph' ? (
            <DispatchGraph tasks={graphTasks} agentById={agentById} scope="agent" complete={complete} selectedTaskId={selectedTaskId} onSelectTask={id => selectTask(id)} />
          ) : viewMode === 'timeline' ? (
          <V1TimelinePanel scope="agent" complete={complete} fromMs={explicitStart} toMs={explicitEnd}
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
          <div className="@container min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
            {!visibleTasks.length && complete && <V1Empty title={t('v1.work.emptyTitle')} description={t('v1.work.emptyDesc')} />}
            {taskGroupOrder.map(group => {
              const items = hierarchy.groups[group];
              if (!items.length) return null;
              const label = t({ attention: 'v1.w2.attention', active: 'v1.w2.active', pinned: 'v1.work.groupPinned', history: 'v1.w2.history' }[group]);
              return <section key={group} data-slot={`v1-work-${group}`} className="border-b border-[var(--border-subtle)]">
                <div className="flex h-7 items-center gap-2 bg-[var(--surface-subtle)] px-4">
                  <V1SectionLabel>{label}</V1SectionLabel>
                  <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{items.length}</span>
                </div>
                <div className="divide-y divide-[var(--border-subtle)]">{items.map(task => renderWorkRow(task, false))}</div>
              </section>;
            })}
            {history.enabled ? (
              <div
                data-slot="v1-list-footer"
                className="flex items-center justify-center px-[var(--table-cell-px)] py-2.5"
              >
                <EndedPageStatus history={history} />
              </div>
            ) : null}
            {/* 4. Snoozed (collapsible) */}
            {showSnoozed && snoozedTasks.length > 0 ? (
              <section data-slot="v1-work-snoozed">
                <div className="flex h-7 items-center gap-2 bg-[var(--surface-subtle)] px-4">
                  <BellOff className="size-3 text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <V1SectionLabel>{t('v1.work.groupSnoozed')}</V1SectionLabel>
                  <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                    {snoozedTasks.length}
                  </span>
                </div>
                <div className="divide-y divide-[var(--border-subtle)]">
                  {snoozedTasks.map((task) => renderWorkRow(task, true))}
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>

      {/* On-Demand Right Task Inspector (`实时流` / `派发诊断` / `变更 Diff`) */}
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
              writeWidth(next);
            }}
            onReset={() => {
              setMaximized(false);
              setInspectorWidth(null);
              writeWidth(null);
            }}
          />}
          <TaskDetailPane key={selectedTaskId} sheet={!showInspector}
            taskId={selectedTaskId}
            projectId={agentId} leadId={memberFilter === 'all' ? undefined : memberFilter === 'root' ? null : memberFilter}
            taskSummary={selectedTaskSummary}
            accountsPage={accountsPage}
            width={effectiveInspectorWidth}
            maximized={maximized}
            activeTab={inspectorTab}
            onTabChange={(nextTab) => updateParam('tab', nextTab === 'live' ? null : nextTab)}
            onToggleMaximize={() => setMaximized((prev) => !prev)}
            onClose={closeInspector}
          />
        </>
      ) : null}

      {dialog}
    </div>
  );
}
