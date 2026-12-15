// Virtualized Live Dispatch Task List with container-query adaptive columns,
// clean left-aligned title + right-aligned metadata (Agent, Executor/Login, Machine, Status/Duration),
// inline streaming tool-call expansion, and native `<dialog>` write gates.
import { AlertTriangle, GitPullRequest, Pause, ShieldAlert, ShieldCheck, Zap } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { tierDisplayLabel } from '@shared/labels.ts';
import { pullRequestReading } from '@shared/pull-request.ts';
import { useWakeBoundary } from '../work/use-wake-boundary';
import { ProjectMark } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { isBareUlid, V1Badge, V1Empty } from '../primitives.tsx';
import { ExecutionTaskRow, TaskQuickActionDialog, useTaskQuickAction } from '../work/execution-shared';
import { useTaskHierarchy, useToggleSet, VirtualFlowRows } from '../work/task-hierarchy';

function focusViewTab(page: Element | null) {
  if (page?.isConnected && document.activeElement === document.body) {
    page.querySelector<HTMLElement>('[data-slot="v1-topbar"] [role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
  }
}

// A focused action can leave the virtual window even after the dialog has closed.
function trackAction(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (document.activeElement !== button) return;
    const list = button.closest<HTMLElement>('[data-slot="v1-dispatch-list"]');
    const page = list?.closest('[data-slot="v1-dispatch-page"]');
    queueMicrotask(() => {
      if (document.activeElement !== document.body) return;
      if (list?.isConnected) list.focus({ preventScroll: true });
      else focusViewTab(page ?? null);
    });
  };
}

function inListViewport(list: HTMLElement) {
  const bounds = list.getBoundingClientRect();
  const top = list.firstElementChild?.getBoundingClientRect().bottom ?? bounds.top;
  return (button: HTMLButtonElement) => {
    const rect = button.getBoundingClientRect();
    return rect.top >= top && rect.bottom <= bounds.bottom;
  };
}

function displayLoginOf(task: Task, fallbackLabel: string): string | null {
  const raw = task.assignment?.login_name ?? task.latest_run?.login_name ?? task.login_name ?? null;
  if (!raw) return null;
  return isBareUlid(raw) ? fallbackLabel : raw;
}

export function DispatchTaskList({
  tasks: inputTasks,
  allTasks,
  agentById,
  selectedTaskId,
  revoked,
  scopeKey,
  onSelectTask,
  footer,
}: {
  tasks: readonly Task[];
  allTasks?: readonly Task[];
  agentById: ReadonlyMap<string, Project>;
  selectedTaskId: string | null;
  revoked?: boolean;
  scopeKey?: string;
  onSelectTask: (taskId: string) => void;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const hierarchy = useTaskHierarchy(inputTasks, allTasks);
  const tasks = hierarchy.rows;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [expandedIds, toggleExpand] = useToggleSet();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const quickAction = useTaskQuickAction(undefined, undefined, undefined, { revoked: revoked || !tasks.length, scopeKey });
  const origin = useRef<{ button: HTMLButtonElement; scopeKey?: string } | null>(null);
  useLayoutEffect(() => {
    const list = scrollRef.current;
    if (!list) return;
    const page = list.closest('[data-slot="v1-dispatch-page"]');
    if (quickAction.confirmAction) {
      // A filter or access change can replace the entire list with an empty/error state.
      return () => queueMicrotask(() => {
        if (!list.isConnected) focusViewTab(page);
      });
    }
    const source = origin.current;
    origin.current = null;
    if (!source || document.activeElement !== document.body) return;
    if (revoked || source.scopeKey !== scopeKey || !tasks.length) {
      focusViewTab(page);
      return;
    }
    // The button is keyed by both task and action. Never look up a row by index or title.
    const { button } = source;
    if (list.contains(button) && !button.disabled && inListViewport(list)(button)) {
      button.focus({ preventScroll: true });
    }
    if (document.activeElement === document.body) list.focus({ preventScroll: true });
  }, [quickAction.confirmAction, revoked, scopeKey, tasks.length]);

  useWakeBoundary(tasks);
  const hasRunning = useMemo(() => tasks.some((task) => task.state === 'running'), [tasks]);
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const footerNode = footer ? (
    <div
      data-slot="v1-list-footer"
      className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-[var(--table-cell-px)] py-2.5 text-xs"
    >
      {footer}
    </div>
  ) : null;

  if (tasks.length === 0) {
    return (
      <div
        ref={scrollRef}
        data-slot="v1-dispatch-list"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
      >
        <div className="flex flex-1 flex-col justify-center">
          <V1Empty title={t('v1.dispatch.emptyTitle')} description={t('v1.dispatch.emptyDesc')} />
        </div>
        {footerNode}
      </div>
    );
  }

  function renderTaskRow(task: Task) {
    const agent = task.project_id ? agentById.get(task.project_id) : undefined;
    const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;
    const loginLabel = displayLoginOf(task, t('v1.dispatch.deletedLogin'));
    const machine = task.assignment?.machine_name ?? task.latest_run?.machine_id ?? task.latest_run?.host ?? null;
    const tier = task.assignment?.tier ?? task.tier ?? null;
    const failover = (task.assignment?.placed_by ?? task.latest_run?.placed_by ?? '').includes('failover');
    const pr = pullRequestReading(task.latest_run?.receipt);

    return (
      <ExecutionTaskRow
        task={task}
        variant="dispatch"
        selected={selectedTaskId === task.id}
        expanded={expandedIds.has(task.id)}
        hierarchy={hierarchy}
        nowMs={nowMs}
        onToggleExpand={() => toggleExpand(task.id)}
        onSelect={() => onSelectTask(task.id)}
        actionRef={trackAction}
        onRequestAction={(item, action, button) => {
          if (revoked) return;
          origin.current = { button, scopeKey };
          quickAction.requestAction(item, action);
        }}
        badges={(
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
              <V1Badge tone="failed">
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
              <span title={pr.problem} className="inline-flex flex-none items-center text-[var(--state-failed)]">
                <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
              </span>
            ) : null}
          </>
        )}
        meta={(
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
              {executor ? <span className="flex-none font-mono text-[11px] text-[var(--fg-primary)]">{executor}</span> : null}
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
                <span className="font-mono text-[11px] text-[var(--fg-faint)]">{t('v1.dispatch.unassignedMachine')}</span>
              )}
              {tier ? <span className="flex-none text-[10.5px] text-[var(--fg-tertiary)]">{tierDisplayLabel(tier)}</span> : null}
            </div>
          </>
        )}
      />
    );
  }

  return (
    <>
      <div
        ref={scrollRef}
        data-slot="v1-dispatch-list"
        role="region"
        aria-label={t('v1.dispatch.viewList')}
        tabIndex={-1}
        onKeyDown={event => {
          const list = event.currentTarget;
          if (event.target !== list || event.key !== 'Tab' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
          // Native Tab would scroll back to the first overscan row above the viewport.
          const buttons = list.querySelectorAll<HTMLButtonElement>('[data-slot="v1-dispatch-row"] button:enabled');
          const first = Array.from(buttons).find(inListViewport(list));
          if (!first) return;
          first.focus({ preventScroll: true });
          if (document.activeElement === first) event.preventDefault();
        }}
        className="min-h-0 flex-1 scroll-pt-[26px] overflow-y-auto [scrollbar-gutter:stable] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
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

        <VirtualFlowRows
          items={tasks}
          itemKey={(task) => task.id}
          scrollRef={scrollRef}
          estimateSize={(index) => (expandedIds.has(tasks[index]?.id ?? '') ? 220 : 44)}
          scrollMargin={26}
          overscan={8}
          rowClassName="border-b border-[var(--border-subtle)]"
          listClassName="divide-y divide-[var(--border-subtle)]"
          renderItem={renderTaskRow}
        />

        {footerNode}
      </div>

      <TaskQuickActionDialog state={quickAction} />
    </>
  );
}
