import './companion-rail.css';
import { useFileDeskUrl } from '@/hooks/use-file-desk-url';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ArrowUpRight,
  BellOff,
  BellRing,
  ChevronDown,
  FolderOpen,
  Pin,
  X,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { isTerminalTaskState, taskRecencyMs } from '@shared/task-semantics.ts';
import { fileTitle, fileDetail, recentFiles } from '@/lib/file-reference';
import { FileReferenceAction } from '@/components/file-reference-action';
import { CatalogThumbnail } from '@/components/catalog-thumbnail';
import { useRunStreams } from '@/hooks/use-run-streams';
import { useI18n } from '@/lib/i18n';
import { PAGE, tasksQuery } from '@/lib/queries';
import { individualTask, taskElapsed, taskExecutionLabel, taskGroup, taskGroupOrder } from '../task-presentation';
import { activeSiteStatus } from '@/lib/lead-process';
import { projectSite } from '@/lib/timeline';
import type { Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { moveTabFocus, V1Button, V1SectionLabel, V1StatusGlyph } from '../primitives.tsx';
import { projectFileCatalogQuery } from '../queries.ts';
import { EndedPageStatus, isAccessRevokedError, purgeRevokedQueryData, useEndedTasks } from '../work/use-ended-tasks';
import { useSnoozedTasks } from '../work/snooze.ts';
import { deriveTaskMicroProjection, type CockpitTone } from '../work/thread-lifecycle';
import { useWakeBoundary } from '../work/use-wake-boundary';
import { NodeWaitOptions } from '../work/node-wait-options';
import { publicWaitText, nodeWaitTargets } from '../work/task-wait';
import { useWorkCopy } from '../work/work-copy';

const COMPANION_TONE: Record<CockpitTone, string> = {
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--fg-tertiary)]',
  review: 'text-[var(--state-review)]',
  ended: 'text-[var(--fg-tertiary)]',
};

const tabs = [
  ['work', Activity, 'v1.chat.companionTabWork'],
  ['files', FolderOpen, 'v1.chat.companionTabFiles'],
] as const;

function SingleLineLiveStep({ task }: { task: Task }) {
  const { t } = useI18n();
  const latestRun = task.latest_run ?? null;
  const runs = useMemo(() => (latestRun && task.state === 'running' ? [latestRun] : []), [latestRun, task.state]);
  const streams = useRunStreams(runs, runs[0]?.id ?? null);
  const events = runs[0] ? streams.events(runs[0].id) : [];
  const site = useMemo(() => projectSite(events, false), [events]);

  const latestStep = useMemo(() => {
    const status = activeSiteStatus(site);
    if (status.retrying) {
      return status.retrying.attempt === undefined
        ? t('tsk.site.retrying')
        : t('v1.chat.activeRetrying', { attempt: status.retrying.attempt, max: status.retrying.maxRetries ?? '?' });
    }
    if (status.currentTool) {
      return status.currentTool.call.title || status.currentTool.call.name || status.currentTool.call.category;
    }
    if (status.activeProgress) {
      return status.activeProgress.text || status.activeProgress.name || t('tsk.site.progressFallback');
    }
    for (let i = site.rows.length - 1; i >= 0; i -= 1) {
      const row = site.rows[i]!;
      if (row.kind === 'tool') {
        const title = row.call.title || row.call.name || row.call.category;
        if (title) return title;
      } else if (row.kind === 'group' && row.tools.length > 0) {
        const last = row.tools[row.tools.length - 1]!;
        return last.call.title || last.call.name || last.call.category;
      }
    }
    return null;
  }, [site, t]);

  const text = latestStep
    ? publicWaitText(t('v1.chat.companionLiveStep', { step: latestStep }))
    : null;

  if (!text) return null;
  return (
    <span className="block truncate font-mono text-[11px] text-[var(--fg-tertiary)]" title={text}>
      {text}
    </span>
  );
}

// The transcript, rail and detail fallback must agree on the current row for each id.
export function useChatTasks(agentId: string, leadId: string | null, selectedId: string | null, scopeDenied: boolean) {
  const client = useQueryClient();
  const { data, error, isPending } = useQuery(tasksQuery);
  const denied = isAccessRevokedError(error);
  const inaccessible = denied || scopeDenied;
  useEffect(() => {
    if (denied) purgeRevokedQueryData(client, [
      tasksQuery.queryKey, [PAGE, 'ended-tasks'], [PAGE, 'task'], [PAGE, 'v1-dispatch-diagnostics'],
    ]);
    else if (scopeDenied) purgeRevokedQueryData(client, [[PAGE, 'ended-tasks', agentId]]);
  }, [client, denied, scopeDenied, agentId]);
  const liveTasks = useMemo(() => {
    const rows = new Map<string, Task>();
    if (!data || inaccessible) return rows;
    for (const task of data.children ?? []) rows.set(task.id, task);
    for (const task of data.tasks) rows.set(task.id, task);
    return rows;
  }, [data, inaccessible]);
  // Opening the inspector unmounts the rail. Keep only the clicked terminal row, never the page.
  const [history, setHistory] = useState<{ scope: string; task: Task }>();
  const scope = JSON.stringify([agentId, leadId, selectedId]);
  const live = selectedId ? liveTasks.get(selectedId) : undefined;
  const taskSummary = live ?? (!inaccessible && history?.scope === scope ? history.task : undefined);
  const clearHistory = useCallback(() => setHistory(undefined), []);
  useEffect(() => {
    setHistory(prev => !inaccessible && !live && prev?.scope === scope ? prev : undefined);
  }, [scope, inaccessible, live]);
  function rememberHistory({ id, project_id, lead_id, title, state, updated_at }: Task) {
    setHistory({ scope: JSON.stringify([agentId, leadId, id]), task: {
      id, project_id, lead_id, title, state, updated_at, source: null, source_state: null, source_label: null,
    } });
  }
  return { liveTasks, inaccessible, scope, taskSummary, rememberHistory, clearHistory,
    tasksError: !!error, loadingTasks: isPending, hasMoreHistory: (data?.ended_counts?.[agentId] ?? 0) > 0 };
}

export function V1ChatCompanionRail({
  agentId,
  leadId,
  threads,
  selectedTaskId,
  onSelectTask,
  onClose,
}: {
  agentId: string;
  leadId: string | null;
  threads: ReturnType<typeof useChatTasks>;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onClose: () => void;
}) {
  const fileDesk = useFileDeskUrl(agentId);
  const { t } = useI18n();
  const copy = useWorkCopy();
  const [tab, setTab] = useState<typeof tabs[number][0]>('work');
  const workTab = useRef<HTMLButtonElement>(null);
  const [snoozedOpen, setSnoozedOpen] = useState(false);

  const [filter, setFilter] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const { liveTasks, loadingTasks, tasksError, hasMoreHistory } = threads;
  const history = useEndedTasks(agentId, leadId ?? '', filter, historyOpen);
  const { scopedTasks, containers } = useMemo(() => {
    const matches = (task: Task) => task.project_id === agentId && (leadId === null || task.lead_id === leadId);
    const rows = new Map<string, Task>();
    const containers = new Set<string>();
    for (const task of liveTasks.values()) {
      if (task.parent_id && task.project_id === agentId && liveTasks.get(task.parent_id)?.state === 'draft') {
        containers.add(task.parent_id);
      }
      if (matches(task)) rows.set(task.id, individualTask(task));
    }
    // History pages contain whole trees, including unexecuted draft containers.
    // A page cannot create work or override a reopened or reassigned task.
    if (historyOpen) for (const task of history.tasks) {
      if (matches(task) && isTerminalTaskState(task.state) && !liveTasks.has(task.id) && !rows.has(task.id)) {
        rows.set(task.id, individualTask(task));
      }
    }
    const scopedTasks = [...rows.values()].sort((a, b) => taskRecencyMs(b) - taskRecencyMs(a));
    return { scopedTasks, containers };
  }, [liveTasks, historyOpen, history.tasks, agentId, leadId]);

  useWakeBoundary(scopedTasks);
  const { isSnoozed, toggleSnooze } = useSnoozedTasks(scopedTasks);
  const groups = { attention: [], active: [], pinned: [], history: [] } as Record<ReturnType<typeof taskGroup>, Task[]>;
  const snoozedTasks: Task[] = [];
  for (const task of scopedTasks) {
    if (isSnoozed(task.id)) snoozedTasks.push(task);
    else if (containers.has(task.id)) {
      // Group-only drafts remain expandable in the tree. Keep explicit pins here too.
      if (task.thread_pinned) groups.pinned.push(task);
    } else groups[taskGroup(task)].push(task);
  }
  const activeCount = groups.attention.length + groups.active.length;
  const labels = { attention: 'v1.chat.attention', active: 'v1.work.groupActive', pinned: 'v1.work.groupPinned', history: 'v1.chat.history' } as const;
  function renderWorkItem(task: Task, snoozed: boolean) {
    const selected = selectedTaskId === task.id;
    const waiting = ['waiting_timer', 'held', 'needs_verification', 'waiting_person', 'queued'].includes(task.state);
    const nodeWait = nodeWaitTargets(task).length > 0;
    const elapsed = taskElapsed(task, Date.now());
    const micro = deriveTaskMicroProjection(task, copy);
    const rawIdentity = waiting ? null : publicWaitText(taskExecutionLabel(task));
    const identity = micro.owner && rawIdentity?.startsWith(micro.owner + ' · ')
      ? rawIdentity.slice(micro.owner.length + 3) : rawIdentity;
    const action = t(snoozed ? 'v1.work.unsnooze' : 'v1.work.snooze');
    return (
      <div
        key={task.id}
        data-slot="v1-companion-work-item"
        className={cn(
          'group/item relative flex flex-wrap items-start gap-x-2 rounded-[var(--radius-v1-sm)] px-2.5 py-2 transition-colors duration-[75ms]',
          selected ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
        )}
      >
        <button
          type="button"
          data-task-open={task.id}
          onClick={() => {
            if (!liveTasks.has(task.id)) threads.rememberHistory(task);
            onSelectTask(task.id);
          }}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
        >
          <V1StatusGlyph state={task.state} className="mt-0.5" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              {task.thread_pinned ? <Pin className="size-3 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" /> : null}
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--fg-primary)]" title={task.title}>
                {task.title}
              </span>
              {!waiting && elapsed !== '—' && (
                <span className="flex-none font-mono text-[10.5px] text-[var(--fg-secondary)] tabular-nums">{elapsed}</span>
              )}
            </span>
            <span data-slot="v1-micro-projection" className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[11.5px] leading-relaxed tabular-nums">
              <span className={cn('min-w-0 max-w-full font-medium [overflow-wrap:anywhere]', COMPANION_TONE[micro.tone])}>
                {micro.stage}{micro.appointment ? <> · {micro.appointment.time.split(' ').map((part, i) => (
                  <Fragment key={i}>{i > 0 && ' '}<span className="whitespace-nowrap">{part}</span></Fragment>
                ))}</> : !nodeWait && micro.owner ? ` · ${micro.owner}` : ''}
              </span>
              {micro.appointment && (
                <span className="basis-full text-[var(--fg-secondary)] [overflow-wrap:anywhere]">
                  {micro.appointment.actor} · {micro.appointment.reason}
                </span>
              )}
              {identity ? <span className="min-w-0 truncate text-[var(--fg-tertiary)]" title={identity}>{identity}</span> : null}
            </span>
            {task.state === 'running' ? (
              <SingleLineLiveStep task={task} />
            ) : null}
          </span>
        </button>
        <V1Button
          size="icon"
          variant="ghost"
          className="size-6 opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          aria-label={action}
          title={action}
          onClick={event => {
            // Moving between groups unmounts the focused button.
            if (event.detail === 0) workTab.current?.focus();
            toggleSnooze(task);
          }}
        >
          {snoozed ? <BellRing className="size-3" aria-hidden="true" /> : <BellOff className="size-3" aria-hidden="true" />}
        </V1Button>
        {nodeWait && <div className="basis-full pl-5"><NodeWaitOptions task={task} /></div>}
      </div>
    );
  }

  return (
    <aside
      data-slot="v1-chat-companion"
      aria-label={t('v1.chat.companionTabWork')}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.currentTarget.closest('[role="dialog"]')) return;
        // Chromium otherwise clears the committed text in a search input as well.
        if (event.nativeEvent.isComposing) event.preventDefault();
        else onClose();
      }}
      className="flex h-full w-full min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      <header className="flex min-h-[38px] flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1">
        <div role="tablist" aria-label={t('v1.chat.companionToggle')} onKeyDown={moveTabFocus}
          className="inline-flex min-w-0 items-stretch rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5">
          {tabs.map(([key, Icon, label]) => (
            <button key={key} type="button" role="tab" ref={key === 'work' ? workTab : undefined}
              id={`companion-${key}`} aria-controls="companion-panel"
              aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
              onClick={() => setTab(key)}
              className={cn(
                'inline-flex min-h-6 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11.5px] leading-tight font-medium transition-colors duration-[75ms]',
                tab === key ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]' : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              <Icon className="size-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
              <span className="text-balance">{t(label)}</span>
              {key === 'work' && activeCount > 0 && <span className="font-mono text-[10px] whitespace-nowrap text-[var(--fg-tertiary)] tabular-nums">{activeCount}</span>}
            </button>
          ))}
        </div>
        <V1Button
          size="icon"
          variant="ghost"
          className="size-6"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <X className="size-3.5" aria-hidden="true" />
        </V1Button>
      </header>

      <div id="companion-panel" role="tabpanel" aria-labelledby={`companion-${tab}`}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-py-1 [scrollbar-gutter:stable] p-2.5">
        {tab === 'work' && tasksError && <p role="alert" className="px-2 py-2 text-xs">{copy(liveTasks.size ? 'wait.failed' : 'wait.unavailable')}</p>}
        {tab === 'work' ? (
          loadingTasks ? <p role="status">{t('v1.shell.loadingView')}</p> : scopedTasks.length === 0 && !hasMoreHistory ? (
            tasksError ? null : <p className="px-2 py-8 text-center text-xs text-[var(--fg-tertiary)]">{t('v1.chat.companionWorkEmpty')}</p>
          ) : (
            <div className="flex flex-col gap-4">
              {taskGroupOrder.map(group => {
                const tasks = groups[group];
                if (!tasks.length && !(group === 'history' && hasMoreHistory)) return null;
                return group === 'history' ? (
                  <details key={group} onToggle={event => setHistoryOpen(event.currentTarget.open)} className="border-t border-[var(--border-subtle)] pt-2">
                    <summary className="cursor-pointer px-2 py-1 text-xs text-[var(--fg-secondary)]">{t(labels.history)}{!hasMoreHistory ? ` (${tasks.length})` : null}</summary>
                    <input aria-label={t('v1.chat.historyFilter')} placeholder={t('v1.chat.historyFilter')}
                      value={filter} onChange={e => setFilter(e.target.value)}
                      className="m-1 w-[calc(100%-8px)] rounded border border-[var(--border-input)] px-2 py-1 text-xs" />
                    {historyOpen && tasks.filter(task => task.title.toLowerCase().includes(filter.toLowerCase())).map(task => renderWorkItem(task, false))}
                    {historyOpen && <EndedPageStatus history={history} />}
                  </details>
                ) : (
                  <section key={group} className="flex flex-col gap-1">
                    <div className="px-2"><V1SectionLabel>{t(labels[group])} ({tasks.length})</V1SectionLabel></div>
                    {tasks.map(task => renderWorkItem(task, false))}
                  </section>
                );
              })}
              {snoozedTasks.length > 0 ? (
                <section className="border-t border-[var(--border-subtle)] pt-2">
                  <button
                    type="button"
                    aria-expanded={snoozedOpen}
                    onClick={() => setSnoozedOpen((prev) => !prev)}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-xs)] px-2 py-1 text-left text-[11px] font-medium text-[var(--fg-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                  >
                    <BellOff className="size-3" aria-hidden="true" />
                    <span>{t('v1.work.groupSnoozed')} ({snoozedTasks.length})</span>
                    <ChevronDown className={cn('ml-auto size-3.5 transition-transform', snoozedOpen && 'rotate-180')} aria-hidden="true" />
                  </button>
                  {snoozedOpen ? (
                    <div className="mt-1 flex flex-col gap-1">
                      {snoozedTasks.map((task) => renderWorkItem(task, true))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </div>
          )
        ) : <CompanionFiles agentId={agentId} />}
      </div>

      <footer className="flex flex-none items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-3.5 py-2 text-[11px]">
        {([
          [`/agents/${encodeURIComponent(agentId)}/work${leadId ? `?lead=${encodeURIComponent(leadId)}` : ''}`, 'v1.chat.companionOpenWork'],
          [fileDesk(), 'v1.chat.companionOpenFiles'],
        ] as const).map(([to, label]) => (
          <Link key={label} to={to} className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]">
            <span>{t(label)}</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Link>
        ))}
      </footer>
    </aside>
  );
}

function CompanionFiles({ agentId }: { agentId: string }) {
  const fileDesk = useFileDeskUrl(agentId);
  const { t } = useI18n();
  const [search, setSearch] = useState('');
  const catalogRes = useQuery({ ...projectFileCatalogQuery(agentId, { q: search.trim(), limit: 50 }), retry: false });
  const outputFiles = recentFiles(catalogRes.data?.items ?? []);
  return (
    <>
      <p className="mb-2 px-2 text-xs text-[var(--fg-secondary)]">{t('v1.chat.filesScope')}</p>
      <input type="search" aria-label={t('v1.files.searchAria')} placeholder={t('v1.files.searchAria')} value={search} onChange={event => setSearch(event.target.value)}
        className="mb-2 w-full rounded border border-[var(--border-input)] px-2 py-1 text-xs" />
      {search.trim() && catalogRes.data?.total !== undefined && <p role="status" className="mb-2 px-2 text-xs">
        <Link className="inline-flex items-center underline" to={fileDesk({ q: search.trim() })}>
          {t('w3a.files.matches', { n: catalogRes.data.total })} · {t('v1.chat.artifactOpenFiles')}
        </Link>
      </p>}
      {catalogRes.error && <p role="alert" className="p-2 text-xs">{catalogRes.data ? t('v1.w2.stale', {reason: catalogRes.error.message}) : catalogRes.error.message}</p>}
      {catalogRes.isPending ? <p role="status">{t('v1.shell.loadingView')}</p> : catalogRes.isError && !catalogRes.data ? null : outputFiles.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs text-[var(--fg-tertiary)]">
            {search.trim() ? t('proj.files.noMatchTitle') : t('v1.chat.companionFilesEmpty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {outputFiles.map(item => <li key={item.id} className="flex items-center gap-2 rounded px-1.5 py-1.5 hover:bg-[var(--bg-hover)]">
              <CatalogThumbnail item={item} />
              <Link to={fileDesk({ file: item.id })}
                className="min-w-0 flex-1 no-underline hover:no-underline" title={fileTitle(item)}>
                <span className="block truncate text-xs font-medium text-[var(--fg-primary)]">{fileTitle(item)}</span>
                <span className="block truncate text-xs text-muted-foreground" title={fileDetail(item)}>{fileDetail(item)}</span>
              </Link>
              <FileReferenceAction source={item} iconOnly />
            </li>)}
          </ul>
        )}
    </>
  );
}
