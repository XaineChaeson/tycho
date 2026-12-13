// Virtualized Live Dispatch Task List with container-query adaptive columns,
// clean left-aligned title + right-aligned metadata (Agent, Executor/Login, Machine, Status/Duration),
// inline streaming tool-call expansion, and native `<dialog>` write gates.
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  GitPullRequest,
  Pause,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { useCallback, useRef, type ReactNode } from 'react';
import { tierDisplayLabel } from '@shared/labels.ts';
import { pullRequestReading } from '@shared/pull-request.ts';
import { ProjectMark } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import {
  isBareUlid,
  V1Badge,
  V1Empty,
} from '../primitives.tsx';

import { useTaskRows } from '../work/task-row';
import { useListClock, useTaskHierarchy } from '../work/task-hierarchy';

function isFailoverPlaced(task: Task): boolean {
  const placed = task.assignment?.placed_by ?? task.latest_run?.placed_by ?? '';
  return placed.includes('failover');
}

function displayLoginOf(task: Task, fallbackLabel: string): string | null {
  const raw = task.assignment?.login_name ?? task.latest_run?.login_name ?? task.login_name ?? null;
  if (!raw) return null;
  return isBareUlid(raw) ? fallbackLabel : raw;
}

export function DispatchTaskList({
  tasks: inputTasks,
  width,
  agentById,
  selectedTaskId,
  onSelectTask,
  footer,
}: {
  tasks: readonly Task[];
  width: number;
  agentById: ReadonlyMap<string, Project>;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const hierarchy = useTaskHierarchy(inputTasks);
  const tasks = hierarchy.rows;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nowMs = useListClock(tasks);
  const { expandedIds, renderRow, dialog } = useTaskRows(hierarchy, nowMs, selectedTaskId, onSelectTask);

  const useVirtual = tasks.length > 50;
  const virtualizer = useVirtualizer({
    count: useVirtual ? tasks.length : 0,
    getItemKey: useCallback((index: number) => tasks[index]!.id, [tasks]),
    getScrollElement: () => scrollRef.current,
    estimateSize: index => expandedIds.has(tasks[index]!.id) ? 220 : width < 540 ? 108 : 44,
    overscan: 8,
    scrollMargin: 26,
    initialRect: { width: 960, height: 680 },
  });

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
    const agent = task.project_id ? agentById.get(task.project_id) : undefined;
    const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;
    const loginLabel = displayLoginOf(task, t('v1.dispatch.deletedLogin'));
    const machine = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host ?? null;
    const tier = task.assignment?.tier ?? task.tier ?? null;
    const failover = isFailoverPlaced(task);
    const pr = pullRequestReading(task.latest_run?.receipt);
    return renderRow(
      task,
      <>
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
      </>,
      <>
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
      </>,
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

      {dialog}
    </>
  );
}
