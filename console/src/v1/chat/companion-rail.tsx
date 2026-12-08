import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AppWindow,
  ArrowUpRight,
  BellOff,
  BellRing,
  ChevronDown,
  FileText,
  FolderOpen,
  Paperclip,
  Pin,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { taskRecencyMs } from '@shared/task-semantics.ts';
import { formatFileSize } from '@/components/project-files';
import { useRunStreams } from '@/hooks/use-run-streams';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery, tasksQuery } from '@/lib/queries';
import { taskElapsed, taskExecutionLabel, taskGroup, taskGroupOrder } from '../task-presentation';
import { projectSite } from '@/lib/timeline';
import type { ProjectFileSummary, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { moveTabFocus, V1Button, V1SectionLabel, V1StatusGlyph } from '../primitives.tsx';
import { projectFileCatalogQuery } from '../queries.ts';
import { EndedPageStatus, useEndedTasks } from '../work/use-ended-tasks';
import { useSnoozedTasks } from '../work/snooze.ts';

type CompanionTab = 'work' | 'files';

function SingleLineLiveStep({ task }: { task: Task }) {
  const { t } = useI18n();
  const latestRun = task.latest_run ?? null;
  const runs = useMemo(() => (latestRun && task.state === 'running' ? [latestRun] : []), [latestRun, task.state]);
  const streams = useRunStreams(runs, runs[0]?.id ?? null);
  const events = runs[0] ? streams.events(runs[0].id) : [];
  const site = useMemo(() => projectSite(events, false), [events]);

  const latestStep = useMemo(() => {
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
  }, [site.rows]);

  const text = latestStep
    ? t('v1.chat.companionLiveStep', { step: latestStep })
    : null;

  if (!text) return null;
  return (
    <span className="block truncate font-mono text-[11px] text-[var(--fg-tertiary)]" title={text}>
      {text}
    </span>
  );
}

export function V1ChatCompanionRail({
  agentId,
  leadId,
  selectedTaskId,
  onSelectTask,
  onAttachFile,
  onClose,
}: {
  agentId: string;
  leadId: string | null;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onAttachFile?: (file: ProjectFileSummary) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<CompanionTab>('work');
  const [snoozedOpen, setSnoozedOpen] = useState(false);

  const [filter, setFilter] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const { data: listing, error: tasksError, isPending: loadingTasks } = useQuery(tasksQuery);

  const history = useEndedTasks(agentId, leadId ?? '', filter, historyOpen);
  const hasMoreHistory = (listing?.ended_counts?.[agentId] ?? 0) > 0;
  const scopedTasks = useMemo(() => {
    const rows = [...listing?.tasks ?? [], ...listing?.children ?? [], ...history.tasks];
    const raw = [...new Map(rows.map(task => [task.id, task])).values()].filter((task) => {
      if (task.project_id !== agentId) return false;
      if (leadId !== null) return task.lead_id === leadId;
      return true;
    });
    return raw.sort((a, b) => taskRecencyMs(b) - taskRecencyMs(a));
  }, [listing, history.tasks, agentId, leadId]);

  const { isSnoozed, toggleSnooze } = useSnoozedTasks(scopedTasks);
  const groups = { attention: [], active: [], pinned: [], history: [] } as Record<ReturnType<typeof taskGroup>, Task[]>;
  const snoozedTasks: Task[] = [];
  for (const task of scopedTasks) {
    if (isSnoozed(task.id)) snoozedTasks.push(task);
    else groups[taskGroup(task)].push(task);
  }
  const activeCount = groups.attention.length + groups.active.length;
  const labels = { attention: 'v1.chat.attention', active: 'v1.work.groupActive', pinned: 'v1.work.groupPinned', history: 'v1.chat.history' } as const;
  function renderWorkItem(task: Task, snoozed: boolean) {
    const selected = selectedTaskId === task.id;
    const identity = taskExecutionLabel(task);
    const elapsed = taskElapsed(task, Date.now());
    return (
      <div
        key={task.id}
        data-slot="v1-companion-work-item"
        className={cn(
          'group/item relative flex items-start gap-2 rounded-[var(--radius-v1-sm)] px-2.5 py-2 transition-colors duration-[75ms]',
          selected ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
        )}
      >
        <button
          type="button"
          data-task-open={task.id}
          onClick={() => onSelectTask(task.id)}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
        >
          <V1StatusGlyph state={task.summary?.dot ?? task.state} className="mt-0.5" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              {task.thread_pinned ? <Pin className="size-3 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" /> : null}
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--fg-primary)]" title={task.title}>
                {task.title}
              </span>
              <span className="flex-none font-mono text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                {elapsed}
              </span>
            </span>
            {identity && <span className="block break-words text-[11px] text-[var(--fg-secondary)]">{identity}</span>}
            {task.state === 'running' ? (
              <SingleLineLiveStep task={task} />
            ) : null}
          </span>
        </button>
        <V1Button
          size="icon"
          variant="ghost"
          className="size-6 flex-none opacity-0 transition-opacity duration-[75ms] group-hover/item:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          aria-label={snoozed ? t('v1.work.unsnooze') : t('v1.work.snooze')}
          title={snoozed ? t('v1.work.unsnooze') : t('v1.work.snooze')}
          onClick={() => toggleSnooze(task)}
        >
          {snoozed ? <BellRing className="size-3" aria-hidden="true" /> : <BellOff className="size-3" aria-hidden="true" />}
        </V1Button>
      </div>
    );
  }

  return (
    <aside
      data-slot="v1-chat-companion"
      aria-label={t('v1.chat.companionTabWork')}
      className="flex h-full w-full min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      {/* Compact 38px Header matching lead capsule strip */}
      <header className="flex h-[38px] flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3">
        <div role="tablist" aria-label={t('v1.chat.companionToggle')} onKeyDown={moveTabFocus} className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'work'} tabIndex={tab === 'work' ? 0 : -1}
            onClick={() => setTab('work')}
            className={cn(
              'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11.5px] font-medium transition-colors duration-[75ms]',
              tab === 'work'
                ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
            )}
          >
            <Activity className="size-3" strokeWidth={1.65} aria-hidden="true" />
            <span>{t('v1.chat.companionTabWork')}</span>
            {activeCount > 0 ? (
              <span className="font-mono text-[10px] text-[var(--fg-tertiary)] tabular-nums">{activeCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'} tabIndex={tab === 'files' ? 0 : -1}
            onClick={() => setTab('files')}
            className={cn(
              'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11.5px] font-medium transition-colors duration-[75ms]',
              tab === 'files'
                ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
            )}
          >
            <FolderOpen className="size-3" strokeWidth={1.65} aria-hidden="true" />
            <span>{t('v1.chat.companionTabFiles')}</span>

          </button>
        </div>

        <V1Button
          size="icon"
          variant="ghost"
          className="size-6"
          aria-label={t('v1.chat.companionToggle')}
          onClick={onClose}
        >
          <X className="size-3.5" aria-hidden="true" />
        </V1Button>
      </header>

      {/* Scrollable Rail Body */}
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-2.5">
        {tab === 'work' && tasksError && <p role="alert" className="px-2 py-2 text-xs">{listing ? t('v1.w2.stale', { reason: tasksError.message }) : tasksError.message}</p>}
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
        ) : <CompanionFiles agentId={agentId} onAttachFile={onAttachFile} />}
      </div>

      {/* Footer shortcuts */}
      <footer className="flex flex-none items-center justify-between border-t border-[var(--border-subtle)] px-3.5 py-2 text-[11px]">
        <Link
          to={`/agents/${encodeURIComponent(agentId)}/work${leadId ? `?lead=${encodeURIComponent(leadId)}` : ''}`}
          className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          <span>{t('v1.chat.companionOpenWork')}</span>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </Link>
        <Link
          to={`/agents/${encodeURIComponent(agentId)}/files`}
          className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          <span>{t('v1.chat.companionOpenFiles')}</span>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </Link>
      </footer>
    </aside>
  );
}

function CompanionFiles({ agentId, onAttachFile }: { agentId: string; onAttachFile?: (file: ProjectFileSummary) => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [fileError, setFileError] = useState('');
  const [search, setSearch] = useState('');
  const catalogRes = useQuery({ ...projectFileCatalogQuery(agentId, { q: search.trim(), limit: 50 }), retry: false });
  const outputFiles = catalogRes.data?.items ?? [];
  async function attach(fileId: string) {
    setFileError('');
    try {
      const { files } = await client.fetchQuery(projectFilesQuery(agentId));
      const file = files.find(f => f.id === fileId);
      if (!file) throw new Error(t('v1.chat.fileUnavailable'));
      onAttachFile?.(file);
    } catch (err) { setFileError(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <>
      <p className="mb-2 px-2 text-xs text-[var(--fg-secondary)]">{t('v1.chat.filesScope')}</p>
      <input type="search" aria-label={t('v1.files.searchAria')} placeholder={t('v1.files.searchAria')} value={search} onChange={event => setSearch(event.target.value)}
        className="mb-2 w-full rounded border border-[var(--border-input)] px-2 py-1 text-xs" />
      {search.trim() && catalogRes.data?.total !== undefined && <p role="status" className="mb-2 px-2 text-xs">
        <Link className="underline" to={'/agents/' + encodeURIComponent(agentId) + '/files?q=' + encodeURIComponent(search.trim())}>
          {t('w3a.files.matches', { n: catalogRes.data.total })} · {t('v1.chat.artifactOpenFiles')}
        </Link>
      </p>}
      {fileError && <p role="alert" className="p-2 text-xs">{fileError}</p>}
      {catalogRes.error && <p role="alert" className="p-2 text-xs">{catalogRes.data ? t('v1.w2.stale', {reason: catalogRes.error.message}) : catalogRes.error.message}</p>}
      {catalogRes.isPending ? <p role="status">{t('v1.shell.loadingView')}</p> : catalogRes.isError && !catalogRes.data ? null : outputFiles.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs text-[var(--fg-tertiary)]">
            {search.trim() ? t('proj.files.noMatchTitle') : t('v1.chat.companionFilesEmpty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {outputFiles.map((item) => {
              const fileId = item.file_id ?? item.id;
              const isArt = item.kind === 'artifact';
              return (
                <li
                  key={item.id}
                  className="group/file flex items-center gap-2 rounded-[var(--radius-v1-sm)] px-2.5 py-2 transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
                >
                  {isArt ? (
                    <AppWindow className="size-3.5 flex-none text-[var(--fg-secondary)]" aria-hidden="true" />
                  ) : (
                    <FileText className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                  )}
                  <Link
                    to={`/agents/${encodeURIComponent(agentId)}/files?file=${encodeURIComponent(item.id)}`}
                    className="min-w-0 flex-1 no-underline"
                    title={item.name}
                  >
                    <span className="block truncate text-xs font-medium text-[var(--fg-primary)]">{item.name}</span>
                    {typeof item.size === 'number' ? (
                      <span className="block font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                        {formatFileSize(item.size)}
                      </span>
                    ) : null}
                  </Link>
                  {onAttachFile && item.source === 'project_file' ? (
                    <V1Button
                      size="icon"
                      variant="ghost"
                      className="size-6 opacity-0 transition-opacity duration-[75ms] group-hover/file:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                      aria-label={t('v1.chat.composerAttach')}
                      title={t('v1.chat.composerAttach')}
                      onClick={() => void attach(fileId)}
                    >
                      <Paperclip className="size-3" aria-hidden="true" />
                    </V1Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
    </>
  );
}
