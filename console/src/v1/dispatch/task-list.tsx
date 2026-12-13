// Virtualized Live Dispatch Task List with container-query adaptive columns,
// clean left-aligned title + right-aligned metadata (Agent, Executor/Login, Machine, Status/Duration),
// inline streaming tool-call expansion, and native `<dialog>` write gates.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  GitPullRequest,
  Pause,
  Pin,
  Play,
  ShieldAlert,
  ShieldCheck,
  Square,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { tierDisplayLabel } from '@shared/labels.ts';
import { pullRequestReading } from '@shared/pull-request.ts';
import { deriveTaskMicroProjection, type CockpitTone } from '../work/thread-lifecycle';
import { useWorkCopy } from '../work/work-copy';
import { ProjectMark } from '@/components/bits';
import { SiteRows } from '@/components/run-site';
import { useRunStreams } from '@/hooks/use-run-streams';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import { diagnosticsSummary, projectSite } from '@/lib/timeline';
import type { Project, Task } from '@/lib/types';
import { taskControls, taskElapsed } from '../task-presentation';
import { cn } from '@/lib/utils';
import {
  isBareUlid,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
  V1StatusGlyph,
} from '../primitives.tsx';

import { ChildToggle, useTaskHierarchy } from '../work/task-hierarchy';

export type QuickActionKind = 'interrupt' | 'resume' | 'accept';

export interface PendingQuickAction {
  task: Task;
  action: QuickActionKind;
}

function isFailoverPlaced(task: Task): boolean {
  const placed = task.assignment?.placed_by ?? task.latest_run?.placed_by ?? '';
  return placed.includes('failover');
}

function displayLoginOf(task: Task, fallbackLabel: string): string | null {
  const raw = task.assignment?.login_name ?? task.latest_run?.login_name ?? task.login_name ?? null;
  if (!raw) return null;
  return isBareUlid(raw) ? fallbackLabel : raw;
}

// Inline expanded streaming execution site for a single task row (collapsed by default).
function InlineRunStream({ task }: { task: Task }) {
  const { t } = useI18n();
  const { data: detail, isPending } = useQuery(taskQuery(task.id));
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
    <div
      data-slot="v1-inline-stream"
      className="border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] py-3 pr-5 pl-12 text-xs"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-tertiary)]">
        <span className="font-mono tabular-nums">{t('v1.dispatch.liveStepsCount', { calls: site.calls })}</span>
        {site.failures > 0 ? (
          <span className="font-mono text-[var(--state-failed)] tabular-nums">
            · {t('v1.dispatch.liveFailuresCount', { failures: site.failures })}
          </span>
        ) : null}
        {diagText ? <span>· {diagText}</span> : null}
        {streams.status ? <span className="text-[var(--state-waiting)]">· {streams.status}</span> : null}
      </div>

      {isPending && events.length === 0 ? (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
      ) : site.rows.length > 0 || site.diagnostics.length > 0 ? (
        <div className="max-h-56 overflow-y-auto [scrollbar-gutter:stable] pr-1">
          <SiteRows site={site} id={`v1-inline:${task.id}:${latestRun?.id ?? 'none'}`} />
        </div>
      ) : (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
      )}
    </div>
  );
}

const DISPATCH_MICRO_TONE: Record<CockpitTone, string> = {
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--fg-tertiary)]',
  review: 'text-[var(--state-review)]',
  ended: 'text-[var(--fg-tertiary)]',
};

export function DispatchTaskList({
  tasks: inputTasks,
  allTasks,
  agentById,
  selectedTaskId,
  onSelectTask,
  footer,
}: {
  tasks: readonly Task[];
  allTasks?: readonly Task[];
  agentById: ReadonlyMap<string, Project>;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  const hierarchy = useTaskHierarchy(inputTasks, allTasks);
  const tasks = hierarchy.rows;
  const client = useQueryClient();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [confirmAction, setConfirmAction] = useState<PendingQuickAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const hasRunning = useMemo(() => tasks.some((task) => task.state === 'running'), [tasks]);
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const useVirtual = tasks.length > 50;
  const virtualizer = useVirtualizer({
    count: useVirtual ? tasks.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (expandedIds.has(tasks[index]?.id ?? '') ? 220 : 44),
    overscan: 8,
    scrollMargin: 26,
    initialRect: { width: 960, height: 680 },
  });

  function toggleExpand(taskId: string): void {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  async function executeQuickAction(): Promise<void> {
    if (!confirmAction || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(confirmAction.task.id)}/${confirmAction.action}`, {});
      await invalidateDomains(client, ['tasks', 'overview', 'approvals', 'projects'], {
        taskId: confirmAction.task.id,
        ...(confirmAction.task.project_id ? { projectId: confirmAction.task.project_id } : {}),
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

  if (tasks.length === 0) {
    return (
      <div
        ref={scrollRef}
        data-slot="v1-dispatch-list"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
      >
        <div className="flex flex-1 flex-col justify-center">
          <V1Empty
            title={t('v1.dispatch.emptyTitle')}
            description={t('v1.dispatch.emptyDesc')}
          />
        </div>
        {footer ? (
          <div
            data-slot="v1-list-footer"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-[var(--table-cell-px)] py-2.5 text-xs"
          >
            {footer}
          </div>
        ) : null}
      </div>
    );
  }

  const virtualItems = useVirtual ? virtualizer.getVirtualItems() : [];
  const renderVirtualized = useVirtual && virtualItems.length > 0;

  function renderTaskRow(task: Task) {
    const selected = selectedTaskId === task.id;
    const expanded = expandedIds.has(task.id);
    const agent = task.project_id ? agentById.get(task.project_id) : undefined;
    const roundCount = task.run_spans?.length ?? (task.latest_run ? 1 : 0);
    const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;
    const loginLabel = displayLoginOf(task, t('v1.dispatch.deletedLogin'));
    const machine = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host ?? null;
    const tier = task.assignment?.tier ?? task.tier ?? null;
    const failover = isFailoverPlaced(task);
    const pr = pullRequestReading(task.latest_run?.receipt);
    const elapsed = taskElapsed(task, nowMs);
    const micro = deriveTaskMicroProjection(task, copy);
    const { isRunning, canResume, canAccept } = taskControls(task);

    return (
      <>
        <div
          style={{
            paddingInlineStart: `calc(var(--table-cell-px) + ${12 * Math.min(6, hierarchy.depths.get(task.id) ?? 0)}px)`,
          }}
          data-slot="v1-dispatch-row"
          data-selected={selected ? 'true' : undefined}
          className={cn(
            'group/row flex min-h-[var(--table-row-h)] items-center gap-3 px-[var(--table-cell-px)] py-1.5 text-[13px]',
            'transition-[background-color] duration-[75ms]',
            selected
              ? 'bg-[var(--bg-active)]'
              : 'bg-transparent hover:bg-[var(--bg-hover)]',
          )}
        >
          {/* Expand inline stream toggle */}
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? t('v1.dispatch.collapseStreamAria') : t('v1.dispatch.expandStreamAria')}
            onClick={() => toggleExpand(task.id)}
            className="-ml-1 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-faint)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>

          <ChildToggle task={task} hierarchy={hierarchy} />
          <V1StatusGlyph state={task.summary?.dot ?? task.state} />

          {/* Main clickable title + restrained inline badges */}
          <button
            type="button"
            data-task-open={task.id}
            onClick={() => onSelectTask(task.id)}
            aria-current={selected ? 'true' : undefined}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span className="min-w-0 truncate font-medium text-[var(--fg-primary)]" title={task.title}>
              {task.title}
            </span>

            {roundCount > 0 ? (
              <span className="flex-none font-mono text-[10.5px] leading-none text-[var(--fg-tertiary)] tabular-nums">
                {t('v1.dispatch.roundBadge', { count: roundCount })}
              </span>
            ) : null}

            {task.thread_pinned ? (
              <span
                title={t('v1.dispatch.pinnedBadge')}
                className="inline-flex flex-none items-center text-[var(--fg-tertiary)]"
              >
                <Pin className="size-3" strokeWidth={1.65} aria-hidden="true" />
              </span>
            ) : null}

            {task.review_of_json ? (
              <V1Badge tone="waiting">
                <ShieldCheck className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.dispatch.reviewBadge')}</span>
              </V1Badge>
            ) : null}

            {failover ? (
              <V1Badge tone="waiting" title={t('v1.dispatch.failoverTitle')}>
                <Zap className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.dispatch.failoverBadge')}</span>
              </V1Badge>
            ) : null}

            {task.state === 'queued' && agent?.paused_at != null ? (
              <V1Badge tone="waiting">
                <Pause className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.dispatch.scopePausedBadge')}</span>
              </V1Badge>
            ) : null}

            {/* i18n-ignore */}
            {task.state === 'held' && task.reason && /breaker_open|BREAKER_OPEN|熔断/i.test(task.reason) ? (
              <V1Badge tone="failed" title={task.reason}>
                <ShieldAlert className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.dispatch.breakerBadge')}</span>
              </V1Badge>
            ) : null}

            {pr && 'url' in pr ? (
              <span className="inline-flex flex-none items-center gap-0.5 font-mono text-[10.5px] font-medium text-[var(--state-success)]">
                <GitPullRequest className="size-3" strokeWidth={1.75} aria-hidden="true" />
                <span>{t('v1.dispatch.prLinked')}</span>
              </span>
            ) : pr && 'problem' in pr ? (
              <span
                title={pr.problem}
                className="inline-flex flex-none items-center text-[var(--state-failed)]"
              >
                <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
              </span>
            ) : null}
          </button>

          {/* Right-aligned clean metadata columns (container-query adaptive) */}
          <div data-dispatch-col="agent" className="flex w-28 flex-none items-center justify-end gap-1.5">
            <ProjectMark
              id={agent?.id}
              name={agent?.name ?? t('v1.dispatch.unassignedProject')}
              identity={agent?.identity}
              className="size-3.5 rounded-[3px] text-[9px]"
            />
            <span className="min-w-0 truncate text-xs text-[var(--fg-secondary)]">
              {agent?.name ?? t('v1.dispatch.unassignedProject')}
            </span>
          </div>

          <div data-dispatch-col="executor" className="flex w-40 flex-none items-center justify-end gap-1 overflow-hidden">
            {executor ? (
              <span className="flex-none font-mono text-[11px] text-[var(--fg-primary)]">{executor}</span>
            ) : null}
            {loginLabel ? (
              <span className="min-w-0 truncate text-[11px] text-[var(--fg-tertiary)]" title={loginLabel}>
                · {loginLabel}
              </span>
            ) : null}
          </div>

          <div data-dispatch-col="machine" className="flex w-28 flex-none items-center justify-end gap-1.5 overflow-hidden">
            {machine ? (
              <span className="min-w-0 truncate font-mono text-[11px] text-[var(--fg-secondary)]" title={machine}>
                {machine}
              </span>
            ) : (
              <span className="font-mono text-[11px] text-[var(--fg-faint)]">
                {t('v1.dispatch.unassignedMachine')}
              </span>
            )}
            {tier ? (
              <span className="flex-none text-[10.5px] text-[var(--fg-tertiary)]">
                {tierDisplayLabel(tier)}
              </span>
            ) : null}
          </div>

          {/* Micro-projection (stage · ball owner) + tabular-nums duration */}
          <div data-slot="v1-micro-projection" className="flex w-40 flex-none items-center justify-end gap-2">
            <span
              className={cn('truncate text-right text-[11.5px]', DISPATCH_MICRO_TONE[micro.tone])}
              title={micro.owner ? `${micro.stage} · ${micro.owner}` : micro.stage}
            >
              {micro.stage}{micro.owner ? ` · ${micro.owner}` : ''}
            </span>
            <span className="w-14 flex-none text-right font-mono text-[11.5px] whitespace-nowrap text-[var(--fg-secondary)] tabular-nums">
              {elapsed}
            </span>
          </div>

          {/* Hover / focus quick actions (always reachable on touch via hover:none) */}
          <div className="flex w-14 flex-none items-center justify-end opacity-0 transition-opacity duration-[75ms] group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100">
            {isRunning ? (
              <V1Button
                size="xs"
                variant="danger"
                onClick={() => { setActionError(null); setConfirmAction({ task, action: 'interrupt' }); }}
              >
                <Square className="size-2.5" aria-hidden="true" />
                <span>{t('v1.dispatch.actionInterrupt')}</span>
              </V1Button>
            ) : canResume ? (
              <V1Button
                size="xs"
                variant="secondary"
                onClick={() => { setActionError(null); setConfirmAction({ task, action: 'resume' }); }}
              >
                <Play className="size-2.5" aria-hidden="true" />
                <span>{t('v1.dispatch.actionResume')}</span>
              </V1Button>
            ) : canAccept ? (
              <V1Button
                size="xs"
                variant="primary"
                onClick={() => { setActionError(null); setConfirmAction({ task, action: 'accept' }); }}
              >
                <Check className="size-2.5" aria-hidden="true" />
                <span>{t('v1.dispatch.actionAccept')}</span>
              </V1Button>
            ) : null}
          </div>
        </div>

        {expanded ? <InlineRunStream task={task} /> : null}
      </>
    );
  }

  return (
    <>
      <div
        ref={scrollRef}
        data-slot="v1-dispatch-list"
        className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
      >
        {/* Minimal 26px sticky column header aligned with row cell padding and scrollMargin: 26 */}
        <div
          aria-hidden="true"
          className="sticky top-0 z-10 flex h-[26px] items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-[var(--table-cell-px)] text-[11px] font-medium text-[var(--fg-tertiary)] select-none"
        >
          <span className="-ml-1 w-5 flex-none" />
          <span className="w-4 flex-none" />
          <span className="min-w-0 flex-1">{t('v1.dispatch.colTask')}</span>
          <span data-dispatch-col="agent" className="w-28 flex-none text-right">{t('v1.dispatch.colAgent')}</span>
          <span data-dispatch-col="executor" className="w-40 flex-none text-right">{t('v1.dispatch.colExecutor')}</span>
          <span data-dispatch-col="machine" className="w-28 flex-none text-right">{t('v1.dispatch.colMachine')}</span>
          <span className="w-40 flex-none text-right">{t('v1.dispatch.colStatusDuration')}</span>
          <span className="w-14 flex-none" />
        </div>

        {renderVirtualized ? (
          <div
            style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}
          >
            {virtualItems.map((virtualRow) => {
              const task = tasks[virtualRow.index]!;
              return (
                <div
                  key={task.id}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
                  }}
                  className="border-b border-[var(--border-subtle)]"
                >
                  {renderTaskRow(task)}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)]">
            {tasks.map((task) => (
              <div key={task.id}>{renderTaskRow(task)}</div>
            ))}
          </div>
        )}

        {footer ? (
          <div
            data-slot="v1-list-footer"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-[var(--table-cell-px)] py-2.5 text-xs"
          >
            {footer}
          </div>
        ) : null}
      </div>

      {confirmCopy ? (
        <V1ConfirmDialog
          open={confirmAction !== null}
          title={confirmCopy.title}
          description={confirmCopy.description}
          confirmLabel={confirmCopy.confirmLabel}
          destructive={confirmCopy.destructive}
          busy={actionBusy}
          error={actionError}
          onConfirm={executeQuickAction}
          onClose={() => { if (!actionBusy) setConfirmAction(null); }}
        />
      ) : null}
    </>
  );
}
