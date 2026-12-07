// Collapsible Right Companion Rail (`340px`, parent guarantees center >= `420px`) for Agent Chat.
// Displays:
// 1. Live Worklines (`实时工作线`): scoped to current agent/sub-lead with single-line live streaming
//    tool step preview (`useRunStreams` + `projectSite`) and Snooze mute toggle.
// 2. Round Outputs (`本轮产出`): files, interactive artifacts, and reports with 1-click jump to
//    `#/v1/agents/:id/files?file=...` or attach into Composer.
import { useQuery } from '@tanstack/react-query';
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
import { taskLine } from '@shared/labels.ts';
import { taskNeedsOwnerAttention, taskRecencyMs } from '@shared/task-semantics.ts';
import { formatFileSize } from '@/components/project-files';
import { useRunStreams } from '@/hooks/use-run-streams';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery, tasksQuery } from '@/lib/queries';
import { projectSite } from '@/lib/timeline';
import type { ProjectFileSummary, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { formatElapsedCompact, V1Button, V1SectionLabel, V1StatusGlyph } from '../primitives.tsx';
import { projectFileCatalogQuery } from '../queries.ts';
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

  const fallback = taskLine(task);
  const text = latestStep
    ? t('v1.chat.companionLiveStep', { step: latestStep })
    : fallback;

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

  const { data: listing } = useQuery(tasksQuery);
  const catalogRes = useQuery({ ...projectFileCatalogQuery(agentId, { limit: 40 }), retry: false });
  const filesRes = useQuery({ ...projectFilesQuery(agentId), retry: false });

  const scopedTasks = useMemo(() => {
    const raw = (listing?.tasks ?? []).filter((task) => {
      if (task.project_id !== agentId) return false;
      if (leadId !== null) return task.lead_id === leadId;
      return true;
    });
    return [...raw].sort((a, b) => {
      const rank = (x: Task) => (x.state === 'running' ? 0 : taskNeedsOwnerAttention(x) ? 1 : x.thread_pinned ? 2 : 3);
      const diff = rank(a) - rank(b);
      return diff !== 0 ? diff : taskRecencyMs(b) - taskRecencyMs(a);
    });
  }, [listing?.tasks, agentId, leadId]);

  const { isSnoozed, toggleSnooze } = useSnoozedTasks(scopedTasks);

  const { activeTasks, recentTasks, snoozedTasks } = useMemo(() => {
    const active: Task[] = [];
    const recent: Task[] = [];
    const snoozed: Task[] = [];
    for (const task of scopedTasks) {
      if (isSnoozed(task.id)) {
        snoozed.push(task);
      } else if (task.state === 'done' || task.state === 'abandoned') {
        if (task.thread_pinned || task.resumable || recent.length < 6) recent.push(task);
      } else {
        active.push(task);
      }
    }
    return { activeTasks: active, recentTasks: recent, snoozedTasks: snoozed };
  }, [scopedTasks, isSnoozed]);

  const outputFiles = useMemo(() => {
    const catalogItems = catalogRes.data?.items ?? [];
    if (catalogItems.length > 0) {
      return catalogItems.filter((item) => !item.is_ephemeral).slice(0, 24);
    }
    return (filesRes.data?.files ?? []).map((f) => ({
      id: f.id,
      file_id: f.id,
      name: f.name,
      size: f.size,
      kind: f.kind,
      source: 'project_file' as const,
      summary: f.summary,
      rawSummary: f,
    }));
  }, [catalogRes.data?.items, filesRes.data?.files]);

  const rawFileById = useMemo(
    () => new Map((filesRes.data?.files ?? []).map((f) => [f.id, f])),
    [filesRes.data?.files],
  );

  function renderWorkItem(task: Task, snoozed: boolean) {
    const selected = selectedTaskId === task.id;
    const elapsed = formatElapsedCompact(
      task.latest_run?.started_at ?? task.latest_run?.created_at ?? task.created_at,
      task.state === 'running' ? null : (task.latest_run?.ended_at ?? task.finished_at ?? null),
    );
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
            {task.state === 'running' ? (
              <SingleLineLiveStep task={task} />
            ) : (
              <span className="block truncate text-[11px] text-[var(--fg-tertiary)]">
                {taskLine(task)}
              </span>
            )}
          </span>
        </button>
        <V1Button
          size="icon"
          variant="ghost"
          className="size-6 flex-none opacity-0 transition-opacity duration-[75ms] group-hover/item:opacity-100 focus-visible:opacity-100"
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
      className="flex h-full w-[340px] min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      {/* Compact 38px Header matching lead capsule strip */}
      <header className="flex h-[38px] flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3">
        <div role="tablist" className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'work'}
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
            {activeTasks.length > 0 ? (
              <span className="font-mono text-[10px] text-[var(--fg-tertiary)] tabular-nums">{activeTasks.length}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'}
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
            {outputFiles.length > 0 ? (
              <span className="font-mono text-[10px] text-[var(--fg-tertiary)] tabular-nums">{outputFiles.length}</span>
            ) : null}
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
        {tab === 'work' ? (
          activeTasks.length === 0 && recentTasks.length === 0 && snoozedTasks.length === 0 ? (
            <p className="px-2 py-8 text-center text-xs text-[var(--fg-tertiary)]">
              {t('v1.chat.companionWorkEmpty')}
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              {activeTasks.length > 0 ? (
                <section className="flex flex-col gap-1">
                  <div className="px-2 pb-0.5">
                    <V1SectionLabel>{t('v1.work.groupActive')} ({activeTasks.length})</V1SectionLabel>
                  </div>
                  {activeTasks.map((task) => renderWorkItem(task, false))}
                </section>
              ) : null}

              {recentTasks.length > 0 ? (
                <section className="flex flex-col gap-1 border-t border-[var(--border-subtle)] pt-3">
                  <div className="px-2 pb-0.5">
                    <V1SectionLabel>{t('v1.work.groupRecent')} ({recentTasks.length})</V1SectionLabel>
                  </div>
                  {recentTasks.map((task) => renderWorkItem(task, false))}
                </section>
              ) : null}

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
        ) : outputFiles.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs text-[var(--fg-tertiary)]">
            {t('v1.chat.companionFilesEmpty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {outputFiles.map((item) => {
              const fileId = item.file_id ?? item.id;
              const rawSummary = rawFileById.get(fileId);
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
                    to={`/v1/agents/${encodeURIComponent(agentId)}/files?file=${encodeURIComponent(item.id)}`}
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
                  {onAttachFile && rawSummary ? (
                    <V1Button
                      size="icon"
                      variant="ghost"
                      className="size-6 opacity-0 transition-opacity duration-[75ms] group-hover/file:opacity-100 focus-visible:opacity-100"
                      aria-label={t('v1.chat.composerAttach')}
                      title={t('v1.chat.composerAttach')}
                      onClick={() => onAttachFile(rawSummary)}
                    >
                      <Paperclip className="size-3" aria-hidden="true" />
                    </V1Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Footer shortcuts */}
      <footer className="flex flex-none items-center justify-between border-t border-[var(--border-subtle)] px-3.5 py-2 text-[11px]">
        <Link
          to={`/v1/agents/${encodeURIComponent(agentId)}/work${leadId ? `?lead=${encodeURIComponent(leadId)}` : ''}`}
          className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          <span>{t('v1.chat.companionOpenWork')}</span>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </Link>
        <Link
          to={`/v1/agents/${encodeURIComponent(agentId)}/files`}
          className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          <span>{t('v1.chat.companionOpenFiles')}</span>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </Link>
      </footer>
    </aside>
  );
}
