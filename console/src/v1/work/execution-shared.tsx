// Shared execution-surface shell helpers, task row chrome, quick-action dialog, and 3-view body switch
// for Global Dispatch (`#/dispatch`) and Agent Worklines (`#/agents/:id/work`).
import { useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, Pin, Play, Sparkles, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ApiError, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Button, V1ConfirmDialog, V1ResizeHandle, V1StatusGlyph } from '../primitives';
import { taskActivity, useTimelineCopy } from '../timeline/timeline-copy';
import { summarizeMembers, taskControls, taskElapsed } from '../task-presentation';
import { DispatchGraph } from '../timeline/dispatch-graph';
import { V1TimelinePanel } from '../timeline/index';
import { WorkOpenEmptyState, WorkRecentEmptyState } from './date-window';
import type { useExecutionPipeline } from './execution-tasks';
import { WorkInlineStream } from './inline-stream';
import { ChildToggle, type useTaskHierarchy } from './task-hierarchy';
import { EndedPageStatus } from './use-ended-tasks';
import { deriveTaskMicroProjection, type CockpitTone } from './thread-lifecycle';
import { useWorkCopy } from './work-copy';

export type TaskQuickActionKind = 'interrupt' | 'resume' | 'accept' | 'archive' | 'hold' | 'abandon';

const MICRO_TONE_CLASS: Record<CockpitTone, string> = {
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--fg-tertiary)]',
  review: 'text-[var(--state-review)]',
  ended: 'text-[var(--fg-tertiary)]',
};

export function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Ignore storage refusal.
  }
}

function readStoredWidth(key: string, min: number, max: number): number | null {
  const raw = readStorage(key);
  const n = Number(raw);
  return raw && Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : null;
}

// Track container width, enforce center >= 420px, persist draggable width, and dismiss on Escape.
export function useInspectorSplit(cfg: {
  containerRef: RefObject<HTMLElement | null>;
  storageKey: string;
  selectedTaskId: string | null;
  minWidth: number;
  maxWidth: number;
  maxedWidth: number;
  defaultWidth: number | ((containerWidth: number) => number);
  preferredMinWidth?: number;
  onDismiss: () => void;
}) {
  const MIN_CENTER = 420;
  const [containerWidth, setContainerWidth] = useState(1200);
  const [savedWidth, setSavedWidth] = useState(() => readStoredWidth(cfg.storageKey, cfg.minWidth, cfg.maxWidth));
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const el = cfg.containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry?.contentRect.width;
      if (next && next > 0) setContainerWidth((prev) => (prev === Math.round(next) ? prev : Math.round(next)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [cfg.containerRef]);

  useEffect(() => {
    if (!cfg.selectedTaskId) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (document.querySelector('dialog[open], [role="dialog"][data-state="open"]')) return;
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      cfg.onDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cfg.selectedTaskId, cfg.onDismiss]);

  const maxAllowed = Math.max(cfg.minWidth, containerWidth - MIN_CENTER);
  const baseWidth = savedWidth ?? (typeof cfg.defaultWidth === 'function' ? cfg.defaultWidth(containerWidth) : cfg.defaultWidth);
  const desired = maximized ? cfg.maxedWidth : Math.max(baseWidth, cfg.preferredMinWidth ?? 0);
  const width = Math.min(desired, maxAllowed);
  const showDocked = Boolean(cfg.selectedTaskId) && containerWidth >= MIN_CENTER + cfg.minWidth;
  const centerWidth = showDocked ? Math.max(MIN_CENTER, containerWidth - width) : containerWidth;

  function resize(next: number): void {
    setMaximized(false);
    setSavedWidth(next);
    writeStorage(cfg.storageKey, String(next));
  }

  function reset(fallback: number | null): void {
    setMaximized(false);
    setSavedWidth(fallback);
    writeStorage(cfg.storageKey, fallback === null ? null : String(fallback));
  }

  return {
    width,
    maxResize: Math.min(cfg.maxWidth, maxAllowed),
    minWidth: cfg.minWidth,
    maximized,
    showDocked,
    centerWidth,
    toggleMaximize: () => setMaximized((prev) => !prev),
    resize,
    reset,
  };
}

export function InspectorResizeHandle({
  split,
  resetValue,
}: {
  split: ReturnType<typeof useInspectorSplit>;
  resetValue: number | null;
}) {
  const { t } = useI18n();
  if (!split.showDocked) return null;
  return (
    <V1ResizeHandle
      side="left"
      value={split.width}
      min={split.minWidth}
      max={split.maxResize}
      label={t('v1.dispatch.inspectorResize')}
      onResize={split.resize}
      onReset={() => split.reset(resetValue)}
    />
  );
}

export function PendingNewBanner({ count, onMerge }: { count: number; onMerge: () => void }) {
  const { t } = useI18n();
  if (count <= 0) return null;
  return (
    <div className="pointer-events-none sticky top-2 z-20 flex justify-center px-4 pt-2">
      <button
        type="button"
        onClick={onMerge}
        className="pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--cta-bg)] px-3 text-xs font-medium text-[var(--cta-fg)] shadow-[var(--shadow-popover)] transition-[background-color] duration-[75ms] hover:bg-[var(--cta-hover)]"
      >
        <Sparkles className="size-3" strokeWidth={1.75} aria-hidden="true" />
        <span>{t('v1.dispatch.pendingNewBanner', { count })}</span>
      </button>
    </div>
  );
}

export function ExecutionTaskRow(props: {
  task: Task;
  variant: 'dispatch' | 'work';
  selected: boolean;
  expanded: boolean;
  hierarchy: ReturnType<typeof useTaskHierarchy>;
  nowMs: number;
  showQuickActions?: boolean;
  badges?: ReactNode;
  meta?: ReactNode;
  menu?: ReactNode;
  onToggleExpand: () => void;
  onSelect: () => void;
  onRequestAction: (task: Task, action: TaskQuickActionKind, trigger: HTMLButtonElement) => void;
  actionRef?: (button: HTMLButtonElement | null) => void | (() => void);
}) {
  const { task, selected, expanded, hierarchy, onRequestAction } = props;
  const { t } = useI18n();
  const copy = useWorkCopy();
  const depth = Math.min(6, hierarchy.depths.get(task.id) ?? 0);
  const roundCount = task.run_spans?.length ?? (task.latest_run ? 1 : 0);
  const elapsed = taskElapsed(task, props.nowMs);
  const micro = deriveTaskMicroProjection(task, copy);
  const { isRunning, canResume, canAccept } = taskControls(task);
  const isDispatch = props.variant === 'dispatch';

  return (
    <>
      <div
        style={{ paddingInlineStart: isDispatch ? `calc(var(--table-cell-px) + ${12 * depth}px)` : 16 + 12 * depth }}
        data-slot={isDispatch ? 'v1-dispatch-row' : 'v1-work-row'}
        data-selected={selected ? 'true' : undefined}
        className={cn(
          'group/row flex items-center py-1.5 text-[13px] transition-[background-color] duration-[75ms]',
          isDispatch ? 'min-h-[var(--table-row-h)] gap-3 px-[var(--table-cell-px)]' : 'min-h-[40px] gap-2.5 px-4',
          selected ? 'bg-[var(--bg-active)]' : 'bg-transparent hover:bg-[var(--bg-hover)]',
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? t('v1.dispatch.collapseStreamAria') : t('v1.dispatch.expandStreamAria')}
          onClick={props.onToggleExpand}
          className="-ml-1 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-faint)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
        >
          {expanded ? <ChevronDown className="size-3.5" strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />}
        </button>

        <ChildToggle task={task} hierarchy={hierarchy} />
        <V1StatusGlyph state={task.state} />

        <button
          type="button"
          data-task-open={task.id}
          onClick={props.onSelect}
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
            <span title={t('v1.dispatch.pinnedBadge')} className="inline-flex flex-none items-center text-[var(--fg-tertiary)]">
              <Pin className="size-3" strokeWidth={1.65} aria-hidden="true" />
            </span>
          ) : null}
          {props.badges}
        </button>

        {props.meta}

        <div
          data-slot="v1-micro-projection"
          className={cn('flex flex-none items-center justify-end gap-2', isDispatch ? 'w-40' : 'max-w-[196px]')}
        >
          <span
            className={cn('truncate text-right', isDispatch ? 'text-[11.5px]' : 'text-[11px]', MICRO_TONE_CLASS[micro.tone])}
            title={micro.owner ? `${micro.stage} · ${micro.owner}` : micro.stage}
          >
            {micro.stage}{micro.owner ? ` · ${micro.owner}` : ''}
          </span>
          <span className={cn('w-14 flex-none text-right font-mono whitespace-nowrap text-[var(--fg-secondary)] tabular-nums', isDispatch ? 'text-[11.5px]' : 'text-[11px]')}>
            {elapsed}
          </span>
        </div>

        {props.menu}

        {props.showQuickActions !== false ? (
          <div data-slot="task-quick-actions" className={cn('flex flex-none items-center opacity-0 transition-opacity duration-[75ms] group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100', isDispatch ? 'w-14 justify-end' : 'gap-1')}>
            {isRunning ? (
              <V1Button key={`interrupt-${task.id}`} ref={props.actionRef} size="xs" variant="danger" onClick={event => onRequestAction(task, 'interrupt', event.currentTarget)}>
                <Square className="size-2.5" aria-hidden="true" />
                <span>{t('v1.dispatch.actionInterrupt')}</span>
              </V1Button>
            ) : canResume ? (
              <V1Button key={`resume-${task.id}`} ref={props.actionRef} size="xs" variant="secondary" onClick={event => onRequestAction(task, 'resume', event.currentTarget)}>
                <Play className="size-2.5" aria-hidden="true" />
                <span>{t('v1.dispatch.actionResume')}</span>
              </V1Button>
            ) : canAccept ? (
              <V1Button key={`accept-${task.id}`} ref={props.actionRef} size="xs" variant="primary" onClick={event => onRequestAction(task, 'accept', event.currentTarget)}>
                <Check className="size-2.5" aria-hidden="true" />
                <span>{t('v1.dispatch.actionAccept')}</span>
              </V1Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {expanded ? <WorkInlineStream task={task} idPrefix={isDispatch ? 'v1-inline' : 'v1-work-inline'} /> : null}
    </>
  );
}

export type TaskResumeMode = 'keep_queued' | 'override_queued';

export interface TaskQuickActionGuard {
  revoked?: boolean;
  scopeKey?: string;
}

type PendingQuickAction = {
  task: Task;
  action: TaskQuickActionKind;
  scopeKey: string | undefined;
  token: number;
};

export function useTaskQuickAction(
  projectIdOverride?: string,
  onAfterSuccess?: (taskId: string) => Promise<void> | void,
  resumeOpts?: {
    payload?: (mode?: TaskResumeMode) => Record<string, unknown>;
    onModelStale?: (taskId: string) => void;
  },
  guard?: TaskQuickActionGuard,
) {
  const { t } = useI18n();
  const client = useQueryClient();
  const revoked = Boolean(guard?.revoked);
  const scopeKey = guard?.scopeKey;
  const [confirmAction, setConfirmAction] = useState<PendingQuickAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resumeConflict, setResumeConflict] = useState(false);

  const mountedRef = useRef(true);
  const nextTokenRef = useRef(1);
  const activeTokenRef = useRef<number | null>(null);
  const submittingRef = useRef<number | null>(null);
  const revokedRef = useRef(revoked);
  const scopeKeyRef = useRef(scopeKey);
  revokedRef.current = revoked;
  scopeKeyRef.current = scopeKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeTokenRef.current = null;
    };
  }, []);

  const invalidated = Boolean(confirmAction) && (revoked || confirmAction!.scopeKey !== scopeKey);

  // Clear stale dialog state synchronously before paint on revocation or scope change so
  // old titles/errors never flash, re-authorization cannot resurface them, and late
  // responses from already-in-flight POSTs are ignored without falsely aborting them.
  useLayoutEffect(() => {
    if (!revoked && (!confirmAction || confirmAction.scopeKey === scopeKey)) return;
    activeTokenRef.current = null;
    if (confirmAction !== null) setConfirmAction(null);
    if (actionBusy) setActionBusy(false);
    if (actionError !== null) setActionError(null);
    if (resumeConflict) setResumeConflict(false);
  }, [revoked, scopeKey, confirmAction, actionBusy, actionError, resumeConflict]);

  function requestAction(task: Task, action: TaskQuickActionKind): void {
    if (revokedRef.current) return;
    const token = nextTokenRef.current++;
    activeTokenRef.current = token;
    setActionBusy(false);
    setActionError(null);
    setResumeConflict(false);
    setConfirmAction({ task, action, scopeKey: scopeKeyRef.current, token });
  }

  function closeAction(): void {
    if (actionBusy || !confirmAction || activeTokenRef.current !== confirmAction.token || submittingRef.current === confirmAction.token) return;
    activeTokenRef.current = null;
    setConfirmAction(null);
    setActionError(null);
    setResumeConflict(false);
  }

  async function confirm(resumeMode?: TaskResumeMode): Promise<void> {
    const current = confirmAction;
    if (
      !current
      || actionBusy
      || submittingRef.current === current.token
      || revokedRef.current
      || current.scopeKey !== scopeKeyRef.current
      || activeTokenRef.current !== current.token
    ) return;
    const token = current.token;
    // React may not have committed the disabled buttons before another activation.
    submittingRef.current = token;
    setActionBusy(true);
    setActionError(null);
    setResumeConflict(false);
    try {
      const archive = current.action === 'archive';
      const payload = archive
        ? { archived: true }
        : current.action === 'resume'
          ? (resumeOpts?.payload?.(resumeMode) ?? (resumeMode === 'override_queued' ? { override_queued_inputs: true } : {}))
          : {};
      await post(
        `/api/tasks/${encodeURIComponent(current.task.id)}/${archive ? 'thread' : current.action}`,
        payload,
      );
      if (!mountedRef.current || revokedRef.current || activeTokenRef.current !== token) return;
      const projectId = projectIdOverride ?? current.task.project_id ?? undefined;
      await invalidateDomains(client, ['tasks', 'overview', 'approvals', 'projects'], {
        taskId: current.task.id,
        ...(projectId ? { projectId } : {}),
      });
      if (!mountedRef.current || revokedRef.current || activeTokenRef.current !== token) return;
      await onAfterSuccess?.(current.task.id);
      if (!mountedRef.current || revokedRef.current || activeTokenRef.current !== token) return;
      activeTokenRef.current = null;
      setConfirmAction(null);
    } catch (err) {
      if (!mountedRef.current || revokedRef.current || activeTokenRef.current !== token) return;
      if (err instanceof ApiError && err.status === 409 && err.body.code === 'MODEL_BATCH_CONFLICT') {
        setResumeConflict(true);
        setActionError(t('chat.taskResumeBatchConflict'));
      } else if (err instanceof ApiError && err.status === 409 && err.body.code === 'MODEL_SELECTION_STALE') {
        resumeOpts?.onModelStale?.(current.task.id);
        setActionError(t('chat.taskModelStale'));
      } else {
        setActionError(messageOf(err));
      }
    } finally {
      if (submittingRef.current === token) submittingRef.current = null;
      if (mountedRef.current && activeTokenRef.current === token) {
        setActionBusy(false);
      }
    }
  }

  return {
    confirmAction: invalidated ? null : confirmAction,
    actionBusy: invalidated ? false : actionBusy,
    actionError: invalidated ? null : actionError,
    resumeConflict: invalidated ? false : resumeConflict,
    requestAction,
    closeAction,
    confirm,
  };
}

export function TaskQuickActionDialog({ state }: { state: ReturnType<typeof useTaskQuickAction> }) {
  const { t } = useI18n();
  const { confirmAction, actionBusy, actionError, resumeConflict, confirm, closeAction } = state;
  if (!confirmAction) return null;
  const title = confirmAction.task.title;
  const specs = {
    archive: { title: t('v1.work.archiveThread'), description: title, confirmLabel: t('v1.work.archiveThread'), destructive: false },
    abandon: { title: t('tsk.actions.abandonTask'), description: t('tsk.actions.abandonConfirm'), confirmLabel: t('tsk.actions.abandonBtn'), destructive: true },
    hold: { title: t('v1.dispatch.confirmHoldTitle'), description: t('v1.dispatch.confirmHoldDesc', { title }), confirmLabel: t('v1.dispatch.confirmHoldBtn'), destructive: false },
    interrupt: { title: t('v1.dispatch.confirmInterruptTitle'), description: t('v1.dispatch.confirmInterruptDesc', { title }), confirmLabel: t('v1.dispatch.confirmInterruptBtn'), destructive: true },
    resume: { title: t('v1.dispatch.confirmResumeTitle'), description: t('v1.dispatch.confirmResumeDesc', { title }), confirmLabel: t('v1.dispatch.confirmResumeBtn'), destructive: false },
    accept: { title: t('v1.dispatch.confirmAcceptTitle'), description: t('v1.dispatch.confirmAcceptDesc', { title }), confirmLabel: t('v1.dispatch.confirmAcceptBtn'), destructive: false },
  }[confirmAction.action];
  return (
    <V1ConfirmDialog open {...specs} busy={actionBusy} error={actionError} onConfirm={() => void confirm()} onClose={closeAction}>
      {resumeConflict && confirmAction.action === 'resume' ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <V1Button size="xs" type="button" disabled={actionBusy} onClick={() => void confirm('keep_queued')}>
            {t('chat.taskResumeKeepQueued')}
          </V1Button>
          <V1Button size="xs" variant="primary" type="button" disabled={actionBusy} onClick={() => void confirm('override_queued')}>
            {t('chat.taskResumeOverrideQueued')}
          </V1Button>
        </div>
      ) : null}
    </V1ConfirmDialog>
  );
}

function ListTaskCount({ tasks }: { tasks: readonly Task[] }) {
  const copy = useTimelineCopy();
  const stats = useMemo(() => tasks.some(task => task.parent_id) ? summarizeMembers(tasks) : null, [tasks]);
  if (!stats) return null;
  return (
    <div data-slot="list-task-count" className="flex-none border-b border-[var(--border-subtle)] px-4 py-1 text-xs tabular-nums">
      {[copy('graph.ownerTasks', { count: stats.count }), taskActivity(copy, stats)].filter(Boolean).join(' · ')}
    </div>
  );
}

export function ExecutionViewBody(props: {
  scope: 'global' | 'agent';
  isPending: boolean;
  pipeline: ReturnType<typeof useExecutionPipeline>;
  hasSecondaryFilters: boolean;
  showNoMatches: boolean;
  agentById: ReadonlyMap<string, Project>;
  onClearFilters: () => void;
  onSelectGraphTask: (taskId: string) => void;
  renderList: () => ReactNode;
}) {
  const { t } = useI18n();
  const workCopy = useWorkCopy();
  const {
    win, viewMode, hasListing, selectedTaskId, history, recentEnded48hCount,
    graphTasks, complete, selectScope, selectTimelineTask,
  } = props.pipeline;
  const { visibleTasks } = props.pipeline.stable;

  return (
    <>
      {viewMode !== 'list' && history.enabled && (history.query.isPending || history.query.error || history.query.hasNextPage) ? (
        <div className="flex flex-none justify-center px-4 py-2"><EndedPageStatus history={history} /></div>
      ) : null}
      {win.invalidDates ? (
        <p role="alert" className="p-4 text-xs">{t('w3.invalidDates')}</p>
      ) : props.isPending ? (
        <p role="status" className="p-4 text-xs">{t('common.loading')}</p>
      ) : !hasListing ? null : !visibleTasks.length && complete && win.scope === 'open' && !props.hasSecondaryFilters ? (
        <WorkOpenEmptyState recentEndedCount={recentEnded48hCount} onViewRecent={() => selectScope('48h')} />
      ) : !visibleTasks.length && complete && win.scope === '48h' && !props.hasSecondaryFilters ? (
        <WorkRecentEmptyState onViewAll={() => selectScope('all')} />
      ) : !visibleTasks.length && complete && props.showNoMatches ? (
        <div className="flex flex-wrap items-center gap-2 p-4 text-xs">
          <p>{t('v1.w2.noMatches')}</p>
          <V1Button size="xs" onClick={props.onClearFilters}>{t('v1.dispatch.filterClear')}</V1Button>
          {win.scope === 'open' ? (
            <V1Button size="xs" variant="ghost" onClick={() => selectScope('all')}>{workCopy('empty.viewAll')}</V1Button>
          ) : null}
        </div>
      ) : viewMode === 'graph' ? (
        <DispatchGraph tasks={graphTasks} agentById={props.agentById} scope={props.scope} complete={complete} selectedTaskId={selectedTaskId} onSelectTask={props.onSelectGraphTask} />
      ) : viewMode === 'timeline' ? (
        <V1TimelinePanel
          scope={props.scope}
          complete={complete}
          fromMs={win.explicitStart}
          toMs={win.explicitEnd}
          tasks={visibleTasks}
          agentById={props.agentById}
          selectedTaskId={selectedTaskId}
          onSelectTask={selectTimelineTask}
        />
      ) : (
        <><ListTaskCount tasks={visibleTasks} />{props.renderList()}</>
      )}
    </>
  );
}
