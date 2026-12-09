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
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  SlidersHorizontal,
  Pin,
  PinOff,
  Play,
  Search,
  Sparkles,
  Square,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { tierDisplayLabel } from '@shared/labels.ts';
import { taskRecencyMs } from '@shared/task-semantics.ts';
import { deriveTaskMicroProjection, type CockpitTone } from './thread-lifecycle';
import { useWorkCopy } from './work-copy';
import { SiteRows } from '@/components/run-site';
import { useRunStreams } from '@/hooks/use-run-streams';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, projectsQuery, projectTeamQuery, taskQuery, tasksQuery } from '@/lib/queries';
import { diagnosticsSummary, projectSite } from '@/lib/timeline';
import type { Project, Task } from '@/lib/types';
import { taskControls, taskElapsed, taskGroup, taskGroupOrder } from '../task-presentation';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import { useStableTasks } from '../dispatch/use-stable-tasks.ts';
import {
  isBareUlid,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
  V1ResizeHandle,
  V1SectionLabel,
  V1StatusGlyph,
} from '../primitives.tsx';
import { useTaskHierarchy, ChildToggle } from './task-hierarchy';
import { executionView, ViewSwitch } from '../timeline/view-switch';
import { DispatchGraph } from '../timeline/dispatch-graph';
import { Sheet, SheetTrigger, SheetContent } from '@/components/ui/dialog';
import { PhaseLegend, V1TimelinePanel } from '../timeline/index.tsx';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { HistoryEvidence } from '@/components/history-evidence';
import { TaskDetailPane, type WorkInspectorTab } from '../task-detail-pane';
import { dateWindow, DateFields, inDateWindow } from './date-window';
import { EndedPageStatus, useEndedTasks } from './use-ended-tasks';
import { useSnoozedTasks } from './snooze.ts';

type QuickActionKind = 'interrupt' | 'resume' | 'accept' | 'archive';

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

function WorkInlineStream({ task }: { task: Task }) {
  const { t } = useI18n();
  const { data: detail, isPending, error } = useQuery(taskQuery(task.id));
  const latestRun = detail?.runs?.at(-1) ?? task.latest_run ?? null;
  const runsForStream = useMemo(
    () => (detail?.runs && detail.runs.length > 0 ? detail.runs : latestRun ? [latestRun] : []),
    [detail?.runs, latestRun],
  );
  const streams = useRunStreams(runsForStream, latestRun?.id ?? null);
  const events = latestRun ? streams.events(latestRun.id) : [];
  const site = useMemo(() => projectSite(events, latestRun?.state === 'ended'), [events, latestRun?.state]);
  const diagText = useMemo(() => diagnosticsSummary(site.diagnostics), [site.diagnostics]);

  return (
    <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] py-3 pr-5 pl-12 text-xs">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-tertiary)]">
        <span className="font-mono tabular-nums">{t('v1.dispatch.liveStepsCount', { calls: site.calls })}</span>
        {site.failures > 0 ? (
          <span className="font-mono text-[var(--state-failed)] tabular-nums">
            · {t('v1.dispatch.liveFailuresCount', { failures: site.failures })}
          </span>
        ) : null}
        {diagText ? <span>· {diagText}</span> : null}
      </div>
      {(error || streams.status || (latestRun && streams.history(latestRun.id))) && <p role="alert">
        {error ? messageOf(error) : streams.status || (latestRun && streams.history(latestRun.id))}
      </p>}
      {(error || streams.status || (latestRun && streams.history(latestRun.id))) && !events.length ? null :
        (isPending || (latestRun && !streams.loaded(latestRun.id))) && events.length === 0 ? (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
      ) : site.rows.length > 0 || site.diagnostics.length > 0 ? (
        <div className="max-h-56 overflow-y-auto [scrollbar-gutter:stable] pr-1">
          <SiteRows site={site} id={`v1-work-inline:${task.id}:${latestRun?.id ?? 'none'}`} />
        </div>
      ) : (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
      )}
    </div>
  );
}

const MICRO_TONE_CLASS: Record<CockpitTone, string> = {
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--fg-tertiary)]',
  review: 'text-[var(--state-review)]',
  ended: 'text-[var(--fg-tertiary)]',
};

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
  const [historyOpen, setHistoryOpen] = useState(false);
  const search = params.get('q') ?? '';
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{ task: Task; action: QuickActionKind } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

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
      if (event.key !== 'Escape') return;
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

  const [windowAnchor] = useState(() => Date.now());
  const { from, to, dateStart, dateEnd, explicitStart, explicitEnd, isDefaultWindow, allHistory, invalidDates } = dateWindow(params, windowAnchor);
  const effectiveHistoryFrom = isDefaultWindow && (historyOpen || viewMode === 'timeline') ? undefined : dateStart;
  const effectiveHistoryTo = isDefaultWindow && (historyOpen || viewMode === 'timeline') ? undefined : dateEnd;
  const history = useEndedTasks(
    agentId,
    memberFilter === 'all' ? '' : memberFilter,
    search,
    !invalidDates && (historyOpen || viewMode === 'timeline' || Boolean(from || to || allHistory || search.trim()) || memberFilter !== 'all'),
    effectiveHistoryFrom,
    effectiveHistoryTo,
  );
  const agentTasks = useMemo(() => {
    const map = new Map<string, Task>();
    for (const item of [...(listing?.tasks ?? []), ...(listing?.children ?? []), ...history.tasks]) {
      if (item.project_id !== agentId) continue;
      if (!map.has(item.id)) map.set(item.id, item);
    }
    return [...map.values()].sort((a, b) => {
      const diff = taskGroupOrder.indexOf(taskGroup(a)) - taskGroupOrder.indexOf(taskGroup(b));
      if (diff !== 0) return diff;
      return taskRecencyMs(b) - taskRecencyMs(a);
    });
  }, [listing?.tasks, listing?.children, history.tasks, agentId]);

  const hasSubLeads = workspaceHasLeads || liveLeads.length > 0 || agentTasks.some((task) => Boolean(task.lead_id));
  const { isSnoozed, toggleSnooze } = useSnoozedTasks(agentTasks);

  const hasRunning = useMemo(() => agentTasks.some((task) => task.state === 'running'), [agentTasks]);
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const applyDateStart = isDefaultWindow && (historyOpen || viewMode === 'timeline') ? undefined : dateStart;
  const applyDateEnd = isDefaultWindow && (historyOpen || viewMode === 'timeline') ? undefined : dateEnd;
  const keepActiveInWindow = isDefaultWindow && !historyOpen;
  const filteredTasks = useMemo(() => {
    const kw = search.trim().toLowerCase();
    return agentTasks.filter((task) => {
      if (viewMode !== 'timeline' && !inDateWindow(task, applyDateStart, applyDateEnd, { keepActive: keepActiveInWindow })) return false;
      if (hasSubLeads && memberFilter !== 'all') {
        if (memberFilter === 'root' && task.lead_id) return false;
        if (memberFilter !== 'root' && task.lead_id !== memberFilter) return false;
      }
      if (kw) {
        const ex = task.assignment?.executor ?? task.latest_run?.executor ?? '';
        const mach = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? '';
        const hay = `${task.id} ${task.title} ${ex} ${mach} ${task.lead_name ?? ''}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [agentTasks, hasSubLeads, memberFilter, search, applyDateStart, applyDateEnd, keepActiveInWindow, viewMode]);

  const filterKey = `${agentId}|${from}|${to}|${allHistory ? 'all' : 'default'}|${memberFilter}|${search.trim().toLowerCase()}`;
  const { visibleTasks, pendingNewCount, mergePendingNew } = useStableTasks(
    filteredTasks,
    filterKey,
    selectedTaskId,
    viewMode === 'list',
    history.appendedIds,
  );
  const complete = !listingError && (!history.enabled || history.query.isSuccess && !history.query.isFetching);

  const snoozedTasks = visibleTasks.filter(task => isSnoozed(task.id));
  const awake = visibleTasks.filter(task => !isSnoozed(task.id));
  const hierarchy = useTaskHierarchy(history.enabled ? awake : awake.filter(task => taskGroup(task) !== 'history'), awake);
  // Partition into Pinned Threads, Active/Waiting, Recent Completed, and Snoozed.
  const groups = useMemo(() => {
    const result: Record<ReturnType<typeof taskGroup> | 'snoozedList', Task[]> = {
      attention: [], active: [], pinned: [], history: [], snoozedList: snoozedTasks,
    };
    for (const task of hierarchy.roots) {
      result[isSnoozed(task.id) ? 'snoozedList' : taskGroup(task)].push(task);
    }
    return result;
  }, [hierarchy.roots, isSnoozed, snoozedTasks]);

  function updateParam(key: string, value: string | null, clearSearch = false): void {
    const next = new URLSearchParams(params);
    if (key === 'lead') {
      next.delete('task');
      next.delete('run');
      next.delete('thread');
      next.delete('tab');
    }
    if (key === 'from' || key === 'to') next.delete('window');
    if (clearSearch) next.delete('q');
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

  function toggleExpand(taskId: string): void {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  async function togglePin(task: Task): Promise<void> {
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/thread`, { pinned: !task.thread_pinned });
      await invalidateDomains(client, ['tasks', 'overview'], { taskId: task.id });
    } catch {
      // Ignore transient errors; user sees unchanged state.
    }
  }

  async function runQuickAction(): Promise<void> {
    if (!confirmAction || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const archive = confirmAction.action === 'archive';
      await post(`/api/tasks/${encodeURIComponent(confirmAction.task.id)}/${archive ? 'thread' : confirmAction.action}`, archive ? { archived: true } : {});
      await invalidateDomains(client, ['tasks', 'overview', 'approvals', 'projects'], {
        taskId: confirmAction.task.id,
        projectId: agentId,
      });
      setConfirmAction(null);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }

  const confirmCopy = (() => {
    if (!confirmAction) return null;
    const title = confirmAction.task.title;
    if (confirmAction.action === 'archive') return {
      title: t('v1.work.archiveThread'), description: title, confirmLabel: t('v1.work.archiveThread'), destructive: false,
    };
    if (confirmAction.action === 'interrupt') {
      return {
        title: t('v1.dispatch.confirmInterruptTitle'),
        description: t('v1.dispatch.confirmInterruptDesc', { title }),
        confirmLabel: t('v1.dispatch.confirmInterruptBtn'),
        destructive: true,
      };
    }
    if (confirmAction.action === 'resume') {
      return {
        title: t('v1.dispatch.confirmResumeTitle'),
        description: t('v1.dispatch.confirmResumeDesc', { title }),
        confirmLabel: t('v1.dispatch.confirmResumeBtn'),
        destructive: false,
      };
    }
    return {
      title: t('v1.dispatch.confirmAcceptTitle'),
      description: t('v1.dispatch.confirmAcceptDesc', { title }),
      confirmLabel: t('v1.dispatch.confirmAcceptBtn'),
      destructive: false,
    };
  })();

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
  const showRowHoverActions = centerWidth >= 560;

  const selectedTaskSummary = useMemo(
    () => agentTasks.find((task) => task.id === selectedTaskId),
    [agentTasks, selectedTaskId],
  );

  function renderWorkRow(task: Task, snoozed: boolean): React.ReactNode {
    const selected = selectedTaskId === task.id;
    const expanded = expandedIds.has(task.id);
    const roundCount = task.run_spans?.length ?? (task.latest_run ? 1 : 0);
    const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;
    const rawLogin = task.assignment?.login_name ?? task.latest_run?.login_name ?? null;
    const loginLabel = rawLogin && !isBareUlid(rawLogin) ? rawLogin : null;
    const tier = task.assignment?.tier ?? task.tier ?? null;
    const elapsed = taskElapsed(task, nowMs);
    const micro = deriveTaskMicroProjection(task, copy);
    const { isRunning, canResume, canAccept } = taskControls(task);

    return (
      <div key={task.id}>
        <div
          style={{ paddingInlineStart: 16 + 12 * Math.min(6, hierarchy.depths.get(task.id) ?? 0) }}
          data-slot="v1-work-row"
          data-selected={selected ? 'true' : undefined}
          className={cn(
            'group/row flex min-h-[40px] items-center gap-2.5 px-4 py-1.5 text-[13px] transition-[background-color] duration-[75ms]',
            selected ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
          )}
        >
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? t('v1.dispatch.collapseStreamAria') : t('v1.dispatch.expandStreamAria')}
            onClick={() => toggleExpand(task.id)}
            className="-ml-1 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-faint)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>

          <ChildToggle task={task} hierarchy={hierarchy} />
          <V1StatusGlyph state={task.summary?.dot ?? task.state} />

          <button
            type="button"
            data-task-open={task.id}
            onClick={() => selectTask(task.id)}
            aria-current={selected ? 'true' : undefined}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span className="min-w-0 truncate font-medium text-[var(--fg-primary)]" title={task.title}>
              {task.title}
            </span>
            {roundCount > 0 ? (
              <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                {t('v1.dispatch.roundBadge', { count: roundCount })}
              </span>
            ) : null}
            {task.thread_pinned ? (
              <Pin className="size-3 flex-none text-[var(--fg-secondary)]" aria-hidden="true" />
            ) : null}
            {hasSubLeads && memberFilter === 'all' && task.lead_name ? (
              <V1Badge tone="neutral">{task.lead_name}</V1Badge>
            ) : null}
          </button>

          {/* Right metadata — container-aware so narrow split center never crushes task titles */}
          {showRowMeta ? (
            <div className="flex flex-none items-center gap-1.5 font-mono text-[11px] text-[var(--fg-tertiary)]">
              {executor ? <span className="text-[var(--fg-secondary)]">{executor}</span> : null}
              {loginLabel ? <span className="max-w-[110px] truncate">· {loginLabel}</span> : null}
              {tier ? <span>· {tierDisplayLabel(tier)}</span> : null}
            </div>
          ) : null}

          <div data-slot="v1-micro-projection" className="flex max-w-[196px] flex-none items-center justify-end gap-2">
            <span className={cn('truncate text-[11px]', MICRO_TONE_CLASS[micro.tone])} title={micro.owner ? `${micro.stage} · ${micro.owner}` : micro.stage}>
              {micro.stage}{micro.owner ? ` · ${micro.owner}` : ''}
            </span>
            <span className="w-14 flex-none text-right font-mono text-[11px] whitespace-nowrap text-[var(--fg-secondary)] tabular-nums">
              {elapsed}
            </span>
          </div>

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
              {task.state === 'done' && !task.thread_archived_at && <MenuItem onSelect={() => {
                setActionError(null);
                setConfirmAction({ task, action: 'archive' });
              }}>{t('v1.work.archiveThread')}</MenuItem>}
            </MenuContent>
          </Menu>
          {showRowHoverActions ? (
            <div className="flex flex-none items-center gap-1 opacity-0 transition-opacity duration-[75ms] group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100">
              {isRunning ? (
                <V1Button size="xs" variant="danger" onClick={() => { setActionError(null); setConfirmAction({ task, action: 'interrupt' }); }}>
                  <Square className="size-2.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.actionInterrupt')}</span>
                </V1Button>
              ) : canResume ? (
                <V1Button size="xs" variant="secondary" onClick={() => { setActionError(null); setConfirmAction({ task, action: 'resume' }); }}>
                  <Play className="size-2.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.actionResume')}</span>
                </V1Button>
              ) : canAccept ? (
                <V1Button size="xs" variant="primary" onClick={() => { setActionError(null); setConfirmAction({ task, action: 'accept' }); }}>
                  <Check className="size-2.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.actionAccept')}</span>
                </V1Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {expanded ? <WorkInlineStream task={task} /> : null}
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
          <ViewSwitch value={viewMode} onChange={view => updateParam('view',view)} />
          <Sheet>
            <SheetTrigger asChild><V1Button size="xs" variant="ghost"><SlidersHorizontal className="size-3.5" aria-hidden="true"/>{t('v1.dispatch.filterToggle')}</V1Button></SheetTrigger>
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

            {groups.snoozedList.length > 0 ? (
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
                <span>{t('v1.work.snoozedPill', { count: groups.snoozedList.length })}</span>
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
              <DateFields from={from} to={to} isDefaultWindow={isDefaultWindow} allHistory={allHistory} change={updateParam} />
              {viewMode === 'timeline' && <PhaseLegend />}
              <details className="text-xs"><summary className="cursor-pointer">{t('proj.work.historyEvidenceTitle')}</summary><HistoryEvidence key={agentId} projectId={agentId} /></details>
              </div>
            </SheetContent>
          </Sheet>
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
          : !visibleTasks.length && complete && (search.trim() || memberFilter !== 'all') ? (
            <div className="p-4 text-xs"><p>{t('v1.w2.noMatches')}</p>
              <V1Button size="xs" onClick={() => updateParam('lead', 'all', true)}>{t('v1.dispatch.filterClear')}</V1Button>
            </div>
          ) : viewMode === 'graph' ? (
            <DispatchGraph tasks={visibleTasks} agentById={agentById} scope="agent" complete={complete} selectedTaskId={selectedTaskId} onSelectTask={id => selectTask(id)} />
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
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
            {!visibleTasks.length && complete && <V1Empty title={t('v1.work.emptyTitle')} description={t('v1.work.emptyDesc')} />}
            {taskGroupOrder.map(group => {
              const items = groups[group];
              if (!items.length && group !== 'history') return null;
              const open = group !== 'history' || history.enabled;
              const label = t({ attention: 'v1.w2.attention', active: 'v1.w2.active', pinned: 'v1.work.groupPinned', history: 'v1.w2.history' }[group]);
              return <section key={group} data-slot={`v1-work-${group}`} className="border-b border-[var(--border-subtle)]">
                <div className="flex h-7 items-center gap-2 bg-[var(--surface-subtle)] px-4">
                  {group === 'history' ? (
                    <button type="button" aria-expanded={open} onClick={() => setHistoryOpen(!historyOpen)} className="inline-flex items-center gap-1 text-xs">
                      {open ? <ChevronDown className="size-3"/> : <ChevronRight className="size-3"/>}{label}
                    </button>
                  ) : <V1SectionLabel>{label}</V1SectionLabel>}
                  <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{group !== 'history' || items.length > 0 ? items.length : ''}</span>
                </div>
                {open && <div className="divide-y divide-[var(--border-subtle)]">{items.map(task => renderWorkRow(task, false))}</div>}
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
            {showSnoozed && groups.snoozedList.length > 0 ? (
              <section data-slot="v1-work-snoozed">
                <div className="flex h-7 items-center gap-2 bg-[var(--surface-subtle)] px-4">
                  <BellOff className="size-3 text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <V1SectionLabel>{t('v1.work.groupSnoozed')}</V1SectionLabel>
                  <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                    {groups.snoozedList.length}
                  </span>
                </div>
                <div className="divide-y divide-[var(--border-subtle)]">
                  {groups.snoozedList.map((task) => renderWorkRow(task, true))}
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

      {confirmCopy ? (
        <V1ConfirmDialog
          open={confirmAction !== null}
          title={confirmCopy.title}
          description={confirmCopy.description}
          confirmLabel={confirmCopy.confirmLabel}
          destructive={confirmCopy.destructive}
          busy={actionBusy}
          error={actionError}
          onConfirm={runQuickAction}
          onClose={() => { if (!actionBusy) setConfirmAction(null); }}
        />
      ) : null}
    </div>
  );
}
