// Wave 2F 5-Dimensional Compact Thread Cockpit (~110-135px desktop height):
// Serves both the Chat right slide-over drawer and Work/Dispatch inspector panes with zero
// redundant status/executor repetition:
//   - Top Chrome (36px): glyph, title, pinned micro-badge, tier/rev once, agent link, max/close.
//   - Band 1: Explicit lifecycle state machine rail (`queued -> running -> [review] -> ready ->
//     [landing] -> done`) with anchored exception branch callouts (`waiting_person` / `held` /
//     `abandoned` / `review_held` / `needs_verification`) + live ball ownership (`v1-run-identity`).
//   - Band 2: High-density fact strip (running live pulse + heartbeat age, clickable round &
//     rework loop capsules, deliverable anchors) + view tabs & 1-2 contextual primary actions.
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  FileDiff,
  FileText,
  Gauge,
  GitCommitHorizontal,
  GitPullRequest,
  Maximize2,
  Minimize2,
  Package,
  Pause,
  Pin,
  Play,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { tierDisplayLabel } from '@shared/labels.ts';
import type { Site } from '@/lib/timeline';
import type { Project, Run, Task, TaskPage } from '@/lib/types';
import { cn } from '@/lib/utils';
import { moveTabFocus, V1Button, V1StatusGlyph } from '../primitives';
import { taskControls } from '../task-presentation';
import {
  deriveBallOwner,
  deriveDeliverableAnchors,
  deriveLivePulse,
  deriveRoundLoop,
  deriveThreadLifecycle,
  type CockpitTone,
  type LifecycleStageNode,
} from './thread-lifecycle';
import { useWorkCopy } from './work-copy';
import { useI18n } from '@/lib/i18n';
import './thread-cockpit.css';

export type CockpitTab = 'live' | 'diag' | 'diff';
export type CockpitAction = 'interrupt' | 'resume' | 'accept' | 'hold' | 'abandon';

const BALL_TONE_CLASS: Record<CockpitTone, string> = {
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--state-success)]',
  review: 'text-[var(--state-review)]',
  ended: 'text-[var(--fg-secondary)]',
};

const BALL_DOT_CLASS: Record<CockpitTone, string> = {
  running: 'bg-[var(--state-running-mark)]',
  waiting: 'bg-[var(--state-waiting-mark)]',
  failed: 'bg-[var(--state-failed-mark)]',
  success: 'bg-[var(--state-success-mark)]',
  review: 'bg-[var(--state-review-mark)]',
  ended: 'bg-[var(--state-ended-mark)]',
};

function stageNodeIcon(stage: LifecycleStageNode) {
  if (stage.status === 'completed') {
    return <Check className="size-2.5" strokeWidth={2.5} aria-hidden="true" />;
  }
  if (stage.status === 'blocked') {
    if (stage.tone === 'ended') return <X className="size-2.5" strokeWidth={2.25} aria-hidden="true" />;
    if (stage.tone === 'failed') return <AlertTriangle className="size-2.5" strokeWidth={2.25} aria-hidden="true" />;
    return <Pause className="size-2" strokeWidth={2.4} aria-hidden="true" />;
  }
  if (stage.status === 'active') {
    return <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />;
  }
  return null;
}

function roundStatusMark(status: 'running' | 'done' | 'failed' | 'interrupted' | 'waiting') {
  if (status === 'done') return <Check className="size-2.5 text-[var(--state-success)]" strokeWidth={2.4} aria-hidden="true" />;
  if (status === 'running') return <span className="size-1.5 rounded-full bg-[var(--state-running-mark)]" aria-hidden="true" />;
  if (status === 'failed' || status === 'interrupted') return <X className="size-2.5 text-[var(--state-failed)]" strokeWidth={2.4} aria-hidden="true" />;
  return <Clock className="size-2.5 text-[var(--state-waiting)]" strokeWidth={2} aria-hidden="true" />;
}

export interface ThreadCockpitProps {
  task: Task | undefined;
  detail: TaskPage | undefined;
  runs: readonly Run[];
  selectedRun: Run | null;
  currentRun: Run | null;
  site: Site | null;
  heartbeatMs: number | null;
  nowMs: number;
  agent?: Project;
  sheet?: boolean;
  maximized?: boolean;
  activeTab: CockpitTab;
  onSelectTab: (tab: CockpitTab) => void;
  onSelectRun: (runId: string) => void;
  onAction: (action: CockpitAction) => void;
  onToggleMaximize?: () => void;
  onClose: () => void;
  onJumpToLive?: () => void;
  onJumpToDeliverables?: () => void;
}

export function ThreadCockpit({
  task,
  detail,
  runs,
  selectedRun,
  currentRun,
  site,
  heartbeatMs,
  nowMs,
  agent,
  sheet,
  maximized = false,
  activeTab,
  onSelectTab,
  onSelectRun,
  onAction,
  onToggleMaximize,
  onClose,
  onJumpToLive,
  onJumpToDeliverables,
}: ThreadCockpitProps) {
  const { t } = useI18n();
  const copy = useWorkCopy();

  const lifecycle = useMemo(
    () => (task ? deriveThreadLifecycle(task, runs, detail, copy, nowMs) : null),
    [task, runs, detail, copy, nowMs],
  );
  const ballOwner = useMemo(
    () => (task ? deriveBallOwner(task, currentRun, detail, copy, nowMs) : null),
    [task, currentRun, detail, copy, nowMs],
  );
  const isLiveRunning = Boolean(
    task && (task.state === 'running' || currentRun?.state === 'running' || currentRun?.state === 'launching'),
  );
  const livePulse = useMemo(
    () => (site && isLiveRunning ? deriveLivePulse(site, heartbeatMs, copy, nowMs) : null),
    [isLiveRunning, site, heartbeatMs, copy, nowMs],
  );
  const roundLoop = useMemo(
    () => deriveRoundLoop(runs, selectedRun?.id ?? null, detail, nowMs),
    [runs, selectedRun?.id, detail, nowMs],
  );
  const deliverables = useMemo(
    () => deriveDeliverableAnchors(selectedRun, runs, detail),
    [selectedRun, runs, detail],
  );

  const { isRunning, canHold, canResume, canAccept, canAbandon } = taskControls(detail ? task : undefined);
  const hasFactStrip = Boolean(livePulse || deliverables.hasAny);
  const reviewHref = (reviewId: string) =>
    task?.project_id
      ? `/agents/${encodeURIComponent(task.project_id)}/work?task=${encodeURIComponent(reviewId)}`
      : `/dispatch?task=${encodeURIComponent(reviewId)}`;

  const anchorPct = lifecycle?.branch
    ? `${(((lifecycle.branch.anchorIndex + 0.5) / Math.max(1, lifecycle.stages.length)) * 100).toFixed(1)}%`
    : '25%';

  return (
    <div data-slot="v1-thread-cockpit" className="v1-cockpit">
      {/* Compact 34px Title Chrome: single-pass identity (pinned badge + tier/rev once) */}
      <header
        data-slot="v1-inspector-topbar"
        className="flex h-[34px] pointer-coarse:h-11 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {task ? <V1StatusGlyph state={task.state} /> : null}
          <h2 className="min-w-0 truncate text-[13px] font-semibold text-[var(--fg-primary)]" title={task?.title}>
            {task?.title ?? t('common.loading')}
          </h2>
          {task?.thread_pinned ? (
            <span
              data-slot="v1-cockpit-pinned"
              className="inline-flex h-4 flex-none items-center gap-0.5 rounded-[var(--radius-v1-xs)] bg-[var(--accent-soft)] px-1.5 text-[10px] font-medium text-[var(--accent)]"
            >
              <Pin className="size-2.5" strokeWidth={2} aria-hidden="true" />
              <span>{copy('cockpit.pinnedBadge')}</span>
            </span>
          ) : null}
          {task?.tier ? (
            <span className="hidden flex-none text-[10.5px] text-[var(--fg-tertiary)] tabular-nums @min-[420px]/inspector:inline">
              {tierDisplayLabel(task.tier)}
              {task.revision && task.revision > 1 ? ` · rev ${task.revision}` : ''}
            </span>
          ) : null}
        </div>

        <div className="flex flex-none items-center gap-0.5">
          {agent ? (
            <Link to={`/agents/${encodeURIComponent(agent.id)}/chat`} className="max-w-24 truncate px-1 text-[11px] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]">
              {agent.name}
            </Link>
          ) : null}
          {onToggleMaximize && !sheet ? (
            <V1Button
              size="icon"
              variant="ghost"
              className="size-6 pointer-coarse:size-11"
              aria-label={maximized ? t('v1.dispatch.inspectorRestore') : t('v1.dispatch.inspectorMaximize')}
              title={maximized ? t('v1.dispatch.inspectorRestore') : t('v1.dispatch.inspectorMaximize')}
              onClick={onToggleMaximize}
            >
              {maximized ? (
                <Minimize2 className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              ) : (
                <Maximize2 className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              )}
            </V1Button>
          ) : null}
          <V1Button
            size="icon"
            variant="ghost"
            className="size-6 pointer-coarse:size-11"
            data-slot="task-detail-close"
            aria-label={t('v1.dispatch.inspectorClose')}
            title={t('v1.dispatch.inspectorClose')}
            onClick={onClose}
          >
            <X className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
          </V1Button>
        </div>
      </header>

      {/* Band 1: Explicit Lifecycle State Machine Track + Ball Ownership & Round Loop (+ Anchored Exception Branch) */}
      {lifecycle && ballOwner ? (
        <section
          data-slot="v1-cockpit-lifecycle"
          aria-label={copy('cockpit.trackAria')}
          className={cn(
            'flex flex-none flex-col border-b border-[var(--border-subtle)] px-3.5',
            livePulse ? 'gap-0.5 py-0.5' : 'gap-1 py-1',
          )}
        >
          <ol role="list" data-slot="v1-cockpit-track" className="v1-lifecycle-track">
            {lifecycle.stages.map((stage, index) => (
              <li key={stage.id} className="v1-lifecycle-step">
                <span
                  data-stage={stage.id}
                  data-stage-status={stage.status}
                  data-tone={stage.tone}
                  aria-current={stage.status === 'active' || stage.status === 'blocked' ? 'step' : undefined}
                  className="v1-lifecycle-node"
                >
                  <span className="v1-lifecycle-dot">{stageNodeIcon(stage)}</span>
                  <span>{stage.label}</span>
                </span>
                {index < lifecycle.stages.length - 1 ? (
                  <span
                    aria-hidden="true"
                    data-done={stage.status === 'completed' ? 'true' : 'false'}
                    className="v1-lifecycle-connector"
                  />
                ) : null}
              </li>
            ))}
          </ol>

          {/* Live Ball Ownership line (preserves `data-slot="v1-run-identity"` with executor/machine info) */}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-0.5 text-[11px] leading-[1.4]">
            <div
              data-slot="v1-run-identity"
              className="flex min-w-0 flex-auto flex-wrap items-center gap-x-1.5 tabular-nums"
            >
              <span
                className={cn('size-1.5 flex-none rounded-full', BALL_DOT_CLASS[ballOwner.tone])}
                aria-hidden="true"
              />
              <span className={cn('flex-none font-medium', BALL_TONE_CLASS[ballOwner.tone])}>
                {ballOwner.label}
              </span>
              {ballOwner.detail ? (
                <span className="min-w-0 truncate font-mono text-[11px] text-[var(--fg-secondary)]" title={ballOwner.detail}>
                  · {ballOwner.detail}
                </span>
              ) : null}
              {ballOwner.elapsed ? (
                <span className="flex-none font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                  · {ballOwner.elapsed}
                </span>
              ) : null}
              {ballOwner.reviewTaskId ? (
                <Link
                  to={reviewHref(ballOwner.reviewTaskId)}
                  className="inline-flex flex-none items-center gap-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
                >
                  <span>{copy('branch.action.viewReview')}</span>
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </Link>
              ) : null}
            </div>

            {/* Wrap the whole strip before shrinking the status to make room for a long history. */}
            {roundLoop.length > 0 ? (
              <RoundLoopBar
                entries={roundLoop}
                reviewHref={reviewHref}
                onSelectRun={onSelectRun}
              />
            ) : null}
          </div>

          {/* Anchored exception branch bar — never overwrites the lifecycle rail */}
          {lifecycle.branch ? (
            <div
              role="status"
              data-slot="v1-cockpit-branch"
              data-branch-kind={lifecycle.branch.kind}
              data-anchor-stage={lifecycle.branch.anchorStage}
              data-tone={lifecycle.branch.tone}
              style={{ ['--branch-anchor-pct' as string]: anchorPct }}
              className="v1-lifecycle-branch"
            >
              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                {lifecycle.branch.tone === 'failed' ? (
                  <AlertTriangle className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
                ) : (
                  <AlertCircle className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
                )}
                <div className="min-w-0 flex-1">
                  <span className="font-semibold">{lifecycle.branch.title}</span>
                  {lifecycle.branch.reason ? (
                    <span className="ml-1.5 [overflow-wrap:anywhere]">{lifecycle.branch.reason}</span>
                  ) : null}
                </div>
              </div>
              <div className="flex flex-none items-center gap-1.5">
                {lifecycle.branch.openApprovalId ? (
                  <Link
                    to={`/inbox?item=decision:${encodeURIComponent(lifecycle.branch.openApprovalId)}`}
                    className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--cta-bg)] px-2 text-[11px] font-medium text-[var(--cta-fg)] no-underline transition-[background-color] duration-[75ms] hover:bg-[var(--cta-hover)]"
                  >
                    <span>{copy('branch.action.decide')}</span>
                    <ArrowUpRight className="size-3" aria-hidden="true" />
                  </Link>
                ) : null}
                {lifecycle.branch.reviewTaskId ? (
                  <Link
                    to={reviewHref(lifecycle.branch.reviewTaskId)}
                    className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] border border-current/30 bg-[var(--surface-primary)] px-2 text-[11px] font-medium text-[var(--fg-primary)] no-underline transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)]"
                  >
                    <span>{copy('branch.action.viewReview')}</span>
                    <ArrowUpRight className="size-3" aria-hidden="true" />
                  </Link>
                ) : null}
                {detail && lifecycle.branch.canResume ? (
                  <V1Button size="xs" variant="primary" onClick={() => onAction('resume')}>
                    <Play className="size-2.5" aria-hidden="true" />
                    <span>{copy('branch.action.resume')}</span>
                  </V1Button>
                ) : null}
                {lifecycle.branch.openDiag ? (
                  <V1Button size="xs" variant="secondary" onClick={() => onSelectTab('diag')}>
                    <Gauge className="size-2.5" aria-hidden="true" />
                    <span>{copy('branch.action.viewDiag')}</span>
                  </V1Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Band 2A: High-Density Aggregated Fact Strip (Real-Time Pulse + Deliverable Anchors) */}
      {hasFactStrip ? (
        <div
          data-slot="v1-cockpit-facts"
          className="v1-cockpit-fact-strip flex flex-none items-center justify-between gap-x-2.5 gap-y-0.5 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-3.5 py-[3px] text-[11px] leading-4"
        >
          {/* Real-time Pulse (running only) */}
          {livePulse ? (
            <button
              type="button"
              data-slot="v1-cockpit-pulse"
              aria-label={copy('cockpit.jumpLiveStream')}
              onClick={() => {
                if (activeTab !== 'live') onSelectTab('live');
                onJumpToLive?.();
              }}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-xs)] text-left transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
            >
              <span className="v1-pulse-dot" data-stale={livePulse.stale ? 'true' : 'false'} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--fg-primary)]" title={livePulse.stepText}>
                {livePulse.stepText}
              </span>
              <span
                className={cn(
                  'flex-none font-mono text-[10.5px] tabular-nums',
                  livePulse.stale ? 'text-[var(--state-waiting)]' : 'text-[var(--fg-tertiary)]',
                )}
              >
                {livePulse.heartbeatText}
              </span>
            </button>
          ) : null}

          {deliverables.hasAny ? (
            <div data-slot="v1-cockpit-deliverables" className="flex min-w-0 flex-none flex-wrap items-center gap-1.5">
                {deliverables.prUrl && deliverables.prLabel ? (
                  <a
                    href={deliverables.prUrl}
                    target="_blank"
                    rel="noreferrer"
                    className={cn(
                      'inline-flex h-5 items-center gap-1 rounded-[var(--radius-v1-xs)] border px-1.5 font-mono text-[10.5px] font-medium no-underline transition-[background-color] duration-[75ms] hover:opacity-90',
                      deliverables.prStatus === 'merged'
                        ? 'border-[var(--state-success-border)] bg-[var(--state-success-soft)] text-[var(--state-success)]'
                        : deliverables.prStatus === 'ready'
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--surface-muted)] text-[var(--fg-primary)]',
                    )}
                  >
                    <GitPullRequest className="size-3" strokeWidth={1.8} aria-hidden="true" />
                    <span>{deliverables.prLabel}</span>
                    {deliverables.prStatus === 'merged' ? (
                      <span>· {copy('cockpit.prMerged')}</span>
                    ) : deliverables.prStatus === 'merging' ? (
                      <span>· {copy('cockpit.prMerging')}</span>
                    ) : deliverables.prStatus === 'ready' ? (
                      <span>· {copy('cockpit.prReady')}</span>
                    ) : null}
                  </a>
                ) : deliverables.prProblem ? (
                  <span
                    title={deliverables.prProblem}
                    className="inline-flex h-5 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-1.5 text-[10.5px] font-medium text-[var(--state-failed)]"
                  >
                    <AlertTriangle className="size-3" aria-hidden="true" />
                    <span>{copy('cockpit.prProblem')}</span>
                  </span>
                ) : null}

                {deliverables.shortCommit ? (
                  <button
                    type="button"
                    title={deliverables.branch ? `${deliverables.branch} @ ${deliverables.shortCommit}` : deliverables.shortCommit}
                    aria-label={copy('cockpit.jumpDiff')}
                    onClick={() => onSelectTab('diff')}
                    className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 font-mono text-[10.5px] text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                  >
                    <GitCommitHorizontal className="size-3" aria-hidden="true" />
                    <span>{deliverables.shortCommit}</span>
                  </button>
                ) : null}

                {deliverables.reportCount > 0 ? (
                  <button
                    type="button"
                    aria-label={copy('cockpit.jumpDeliverables')}
                    onClick={() => {
                      if (activeTab !== 'live') onSelectTab('live');
                      onJumpToDeliverables?.();
                    }}
                    className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 text-[10.5px] text-[var(--fg-secondary)] tabular-nums transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                  >
                    <FileText className="size-3" aria-hidden="true" />
                    <span>{copy('cockpit.reportsCount', { count: deliverables.reportCount })}</span>
                  </button>
                ) : null}

                {deliverables.artifactCount > 0 ? (
                  <button
                    type="button"
                    aria-label={copy('cockpit.jumpDeliverables')}
                    onClick={() => {
                      if (activeTab !== 'live') onSelectTab('live');
                      onJumpToDeliverables?.();
                    }}
                    className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 text-[10.5px] text-[var(--fg-secondary)] tabular-nums transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                  >
                    <Package className="size-3" aria-hidden="true" />
                    <span>{copy('cockpit.artifactsCount', { count: deliverables.artifactCount })}</span>
                  </button>
                ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Band 2B: View Switcher Tabs + Contextual 1-2 Primary Actions */}
      <div className="flex flex-none flex-wrap items-center justify-between gap-2 bg-[var(--surface-primary)] px-3.5 py-[3px]">
        <div
          role="tablist"
          onKeyDown={moveTabFocus}
          aria-label={t('v1.work.inspectorTabsAria')}
          className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
        >
          {([
            { id: 'live' as const, label: t('v1.work.inspectorTabLive'), icon: Activity },
            { id: 'diag' as const, label: t('v1.work.inspectorTabDiag'), icon: Gauge },
            { id: 'diff' as const, label: t('v1.work.inspectorTabDiff'), icon: FileDiff },
          ]).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              tabIndex={activeTab === id ? 0 : -1}
              onClick={() => onSelectTab(id)}
              className={cn(
                'inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11.5px] font-medium transition-[background-color,color] duration-[75ms]',
                activeTab === id
                  ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              <Icon className="size-3" strokeWidth={1.65} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          {canAbandon ? (
            <V1Button size="xs" variant="ghost" onClick={() => onAction('abandon')}>
              {t('tsk.actions.abandonTask')}
            </V1Button>
          ) : null}
          {canAccept ? (
            <V1Button size="xs" variant="primary" onClick={() => onAction('accept')}>
              <Check className="size-3" aria-hidden="true" />
              <span>{t('v1.dispatch.actionAccept')}</span>
            </V1Button>
          ) : null}
          {canResume && !lifecycle?.branch?.canResume ? (
            <V1Button size="xs" variant={lifecycle?.branch?.openApprovalId ? 'secondary' : 'primary'} onClick={() => onAction('resume')}>
              <Play className="size-3" aria-hidden="true" />
              <span>{t('v1.dispatch.actionResume')}</span>
            </V1Button>
          ) : null}
          {canHold ? (
            <V1Button size="xs" variant="secondary" onClick={() => onAction('hold')}>
              <Pause className="size-3" aria-hidden="true" />
              <span>{t('v1.dispatch.actionHold')}</span>
            </V1Button>
          ) : null}
          {isRunning ? (
            <V1Button size="xs" variant="danger" onClick={() => onAction('interrupt')}>
              <Square className="size-3" aria-hidden="true" />
              <span>{t('v1.dispatch.actionInterrupt')}</span>
            </V1Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RoundLoopBar({
  entries,
  reviewHref,
  onSelectRun,
}: {
  entries: ReturnType<typeof deriveRoundLoop>;
  reviewHref: (id: string) => string;
  onSelectRun: (runId: string) => void;
}) {
  const copy = useWorkCopy();

  return (
    <div
      role="group"
      data-slot="v1-cockpit-rounds"
      aria-label={copy('round.groupAria')}
      className="flex min-w-0 max-w-full items-center gap-0.5 overflow-x-auto"
    >
      {entries.map((entry, idx) => (
        <div key={entry.kind === 'run' ? entry.run.id : `rev:${entry.id}`} className="flex flex-none items-center gap-0.5">
          {idx > 0 ? (
            <ChevronRight className="size-2.5 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
          ) : null}
          {entry.kind === 'run' ? (
            <button
              type="button"
              data-round-id={entry.run.id}
              data-round-index={entry.round}
              aria-pressed={entry.selected}
              aria-label={copy('round.selectAria', {
                round: entry.round,
                executor: entry.executor,
                status: copy(`round.status.${entry.status}`),
              })}
              title={`R${entry.round} · ${entry.executor} · ${copy(`round.status.${entry.status}`)}${entry.elapsed !== '—' ? ` · ${entry.elapsed}` : ''}`}
              onClick={() => onSelectRun(entry.run.id)}
              className={cn(
                'v1-round-pill inline-flex h-[18px] cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border px-1.5 font-mono text-[10.5px] font-medium tabular-nums transition-[background-color,color,border-color] duration-[75ms]',
                'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]',
                entry.selected
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
              )}
            >
              <span>R{entry.round}</span>
              {roundStatusMark(entry.status)}
            </button>
          ) : (
            <Link
              to={reviewHref(entry.id)}
              data-review-verdict={entry.status}
              aria-label={copy('round.reviewAria', { title: entry.title })}
              title={`${entry.title} · ${copy(
                entry.status === 'pass'
                  ? 'round.status.reviewPass'
                  : entry.status === 'reject'
                    ? 'round.status.reviewReject'
                    : entry.status === 'cannot'
                      ? 'round.status.reviewCannot'
                      : 'round.status.reviewRunning',
              )}`}
              className={cn(
                'v1-round-pill inline-flex h-[18px] items-center gap-0.5 rounded-[var(--radius-v1-xs)] border px-1.5 text-[10.5px] font-medium no-underline transition-[opacity] duration-[75ms] hover:opacity-85',
                entry.status === 'pass'
                  ? 'border-[var(--state-success-border)] bg-[var(--state-success-soft)] text-[var(--state-success)]'
                  : entry.status === 'reject'
                    ? 'border-[var(--state-failed-border)] bg-[var(--state-failed-soft)] text-[var(--state-failed)]'
                    : entry.status === 'running'
                      ? 'border-[var(--state-review-border)] bg-[var(--state-review-soft)] text-[var(--state-review)]'
                      : 'border-[var(--state-waiting-border)] bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]',
              )}
            >
              <ShieldCheck className="size-2.5" aria-hidden="true" />
              <span>{copy('round.reviewLabel')}</span>
              {entry.status === 'pass' ? (
                <Check className="size-2.5" strokeWidth={2.4} aria-hidden="true" />
              ) : entry.status === 'reject' ? (
                <X className="size-2.5" strokeWidth={2.4} aria-hidden="true" />
              ) : entry.status === 'running' ? (
                <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
              ) : (
                <AlertTriangle className="size-2.5" aria-hidden="true" />
              )}
            </Link>
          )}
        </div>
      ))}
    </div>
  );
}
