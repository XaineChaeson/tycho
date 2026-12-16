// Wave 2G Multi-Round Execution Stream:
// - Renders explicit Round Turn Headers (`R1` / `R2` / `R3` + trigger badge + executor/machine/time
//   + 2-line instruction preview expandable in-place via Wave 2F `TaskInputBody` / `Markdown`).
// - Provides lightweight `全部轮次` (default) | `仅看当前轮` switcher strictly when `runs.length >= 2`.
// - Keeps historical rounds collapsed into compact high-density cards (trigger + 2-line prompt +
//   status/duration/steps + receipt summary) and lazily loads `/api/runs/:id/events` only on expand.
// - Connects smoothly with Wave 2F ThreadCockpit round capsules (`expand + scrollIntoView`) and
//   renders unconsumed queued inputs as a calm `待下一轮接棒` tail handoff block.
import { RouterReceipt } from '../chat/router-receipt';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, Clock, CornerDownRight, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Time } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { FileChanges, SiteRows } from '@/components/run-site';
import type { RunStreams } from '@/hooks/use-run-streams';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { diagnosticsSummary, projectSite, type Site } from '@/lib/timeline';
import type { Run, RunEvents, Task, TaskInput, TaskPage } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1SectionLabel } from '../primitives';
import { QueuedInputCard } from '../task-inputs';
import {
  deriveRoundTurnModels,
  queuedInputsOf,
  type RoundStatusKind,
  type RoundTurnModel,
} from './round-stream';
import { TaskInputBody } from './task-input-renderer';
import { useWorkCopy } from './work-copy';
import './thread-cockpit.css';

export type StreamViewMode = 'all' | 'single';

const KEEP_LASTING_MS = 30 * 60_000;
const NO_EVENTS: RunEvents['events'] = [];

function isLastingRun(run: Run): boolean {
  return run.state === 'ended' && run.exit_kind !== 'lost' && run.error?.lost == null;
}

function sanitizeGoalMarkdown(value: string): string {
  return value.replace(/(\]\([^\s)]*\))|\b[0-9A-HJKMNP-TV-Z]{26}\b/g,
    (text, destination: string | undefined) => (destination ? text : humanizeDisplayPath(text)));
}

function RoundStatusBadge({ status }: { status: RoundStatusKind }) {
  const copy = useWorkCopy();
  const label = copy(`round.status.${status}`);
  return (
    <span
      data-slot="round-status-badge"
      data-status={status}
      className={cn(
        'inline-flex h-[19px] flex-none items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[10.5px] font-medium whitespace-nowrap',
        status === 'running'
          ? 'bg-[var(--state-running-soft)] text-[var(--state-running)]'
          : status === 'done'
            ? 'bg-[var(--state-success-soft)] text-[var(--state-success)]'
            : status === 'waiting'
              ? 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]'
              : 'bg-[var(--state-failed-soft)] text-[var(--state-failed)]',
      )}
    >
      {status === 'running' ? (
        <span className="size-1.5 rounded-full bg-[var(--state-running-mark)]" aria-hidden="true" />
      ) : status === 'done' ? (
        <Check className="size-2.5" strokeWidth={2.5} aria-hidden="true" />
      ) : status === 'waiting' ? (
        <Clock className="size-2.5" strokeWidth={2} aria-hidden="true" />
      ) : (
        <X className="size-2.5" strokeWidth={2.5} aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  );
}

function RoundInstructionBlock({
  model,
  projectId,
}: {
  model: RoundTurnModel;
  projectId?: string;
}) {
  const copy = useWorkCopy();
  const [open, setOpen] = useState(false);

  const { t } = useI18n();
  const files = model.run.instruction?.files ?? [];
  if (!model.hasExpandableInstruction) return (
    <p className="text-xs text-[var(--fg-secondary)]">{copy('stream.missing')}</p>
  );

  return (
    <div data-slot="round-instruction" className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="v1-round-preview-btn pointer-coarse:min-h-11"
      >
        <span className={cn('min-w-0 flex-1 text-[11.5px] leading-[17px] text-[var(--fg-secondary)] wrap-anywhere', open ? 'line-clamp-1 text-[var(--fg-tertiary)]' : 'line-clamp-2')}>
          {model.instructionPreview || copy('stream.summary')}
        </span>
        <span className="mt-0.5 inline-flex flex-none items-center gap-0.5 text-[10.5px] font-medium text-[var(--accent)] whitespace-nowrap">
          <span>{open ? copy('stream.collapseInstruction') : copy('stream.expandInstruction')}</span>
          {open ? (
            <ChevronDown className="size-3" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3" aria-hidden="true" />
          )}
        </span>
      </button>

      {open ? (
        <div
          data-slot="round-instruction-full"
          className="mt-1.5 grid min-w-0 gap-2 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2.5 py-2 text-xs"
        >
          <h4 className="font-medium text-[var(--fg-secondary)]">
            {copy('stream.revision', { revision: model.run.task_revision ?? '—' })}
          </h4>
          {model.boundInputs.map((input) => (
            <TaskInputBody key={input.id} text={input.text} projectId={projectId} collapsible={false} defaultExpanded />
          ))}
          {model.reviewNote && !model.boundInputs.length ? <Markdown text={model.reviewNote} projectId={projectId} /> : null}
          <dl className="wide-reading grid min-w-0 gap-2 leading-relaxed text-[var(--fg-primary)] wrap-anywhere">
            {[[t('tsk.brief.goal'), model.initialGoal], [t('task.acceptance'), model.initialAcceptance]].map(([label, value]) => (
              <div key={label}>
                <dt className="text-[var(--fg-secondary)]">{label}</dt>
                <dd>{value ? <Markdown text={sanitizeGoalMarkdown(value)} /> : copy('stream.unrecorded')}</dd>
              </div>
            ))}
            {files.length > 0 ? <div>
              <dt className="text-[var(--fg-secondary)]">{t('tsk.brief.files')}</dt>
              <dd>{files.map(humanizeDisplayPath).join(' · ')}</dd>
            </div> : null}
          </dl>
          {model.run.instruction?.truncated ? <p>{copy('stream.truncated')}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function EndedRoundSteps({
  taskId,
  run,
  isPending,
  error,
  data,
  site,
  onSelectQuote,
}: {
  taskId: string;
  run: Run;
  isPending: boolean;
  error: unknown;
  data: RunEvents | undefined;
  site: Site;
  onSelectQuote: (text: string) => void;
}) {
  const { t } = useI18n();
  const events = data?.events ?? NO_EVENTS;
  const historyProblem = data?.loaded === false
    ? t('core.runStreams.historyNotLoaded', { reason: data.reason ?? t('core.runStreams.unknownReason') })
    : data?.reason ?? null;

  if (isPending) {
    return <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>;
  }
  if (error) {
    return (
      <p role="alert" className="text-xs text-[var(--state-failed)]">
        {t('tsk.timeline.readFailedRetrying')} ({messageOf(error)})
      </p>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {historyProblem ? <p role="alert" className="text-xs text-[var(--state-waiting)]">{historyProblem}</p> : null}
      {historyProblem && events.length === 0 ? null : site.rows.length > 0 || site.diagnostics.length > 0 ? (
        <div
          className="min-w-0 text-xs"
          onPointerUp={() => onSelectQuote(window.getSelection()?.toString().trim() ?? '')}
          onKeyUp={() => onSelectQuote(window.getSelection()?.toString().trim() ?? '')}
        >
          <SiteRows site={site} id={`v1-work-insp:${taskId}:${run.id}`} />
          <FileChanges changes={site.changes} id={`v1-work-insp:${taskId}:${run.id}`} />
        </div>
      ) : (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
      )}
    </div>
  );
}

function LiveRoundSteps({
  taskId,
  run,
  site,
  loaded,
  problem,
  hasEvents,
  onSelectQuote,
}: {
  taskId: string;
  run: Run;
  site: Site;
  loaded: boolean;
  problem: string | null;
  hasEvents: boolean;
  onSelectQuote: (text: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {problem ? <p role="alert" className="text-xs text-[var(--state-waiting)]">{problem}</p> : null}
      {problem && !hasEvents ? null : !loaded && !hasEvents ? (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
      ) : site.rows.length > 0 || site.diagnostics.length > 0 ? (
        <div
          className="min-w-0 text-xs"
          onPointerUp={() => onSelectQuote(window.getSelection()?.toString().trim() ?? '')}
          onKeyUp={() => onSelectQuote(window.getSelection()?.toString().trim() ?? '')}
        >
          <SiteRows site={site} id={`v1-work-insp:${taskId}:${run.id}`} />
          <FileChanges changes={site.changes} id={`v1-work-insp:${taskId}:${run.id}`} />
        </div>
      ) : (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
      )}
    </div>
  );
}

function RoundTurnCard({
  taskId,
  projectId,
  model,
  multi,
  selected,
  expanded,
  showReceiptInline,
  isLiveRun,
  liveSite,
  liveStreams,
  onToggleExpand,
  onSelectRound,
  onSelectQuote,
  registerRef,
}: {
  taskId: string;
  projectId?: string;
  model: RoundTurnModel;
  multi: boolean;
  selected: boolean;
  expanded: boolean;
  showReceiptInline: boolean;
  isLiveRun: boolean;
  liveSite: Site;
  liveStreams: RunStreams;
  onToggleExpand: () => void;
  onSelectRound: () => void;
  onSelectQuote: (text: string) => void;
  registerRef: (el: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  const lasting = isLastingRun(model.run);
  const endedQuery = useQuery({
    queryKey: ['run-record', model.run.id],
    queryFn: ({ signal }) => api<RunEvents>(`/api/runs/${encodeURIComponent(model.run.id)}/events`, { signal }),
    enabled: !isLiveRun && expanded,
    staleTime: lasting ? Infinity : 0,
    gcTime: lasting ? KEEP_LASTING_MS : 60_000,
    retry: false,
    ...(lasting ? { meta: { lasting: true } } : {}),
  });

  const endedSite = useMemo(
    () => (endedQuery.data?.events ? projectSite(endedQuery.data.events, true) : null),
    [endedQuery.data?.events],
  );
  const cachedCalls = isLiveRun ? liveSite.calls : (endedSite ? endedSite.calls : null);

  const diagSummary = isLiveRun ? diagnosticsSummary(liveSite.diagnostics) : null;
  const triggerLabel = copy(`stream.trigger.${model.triggerKind}`);
  const metaParts = [model.executorLabel, model.machineLabel].filter(Boolean);

  return (
    <div className="v1-round-row">
      {multi ? (
        <button
          type="button"
          onClick={onSelectRound}
          data-status={model.status}
          data-selected={selected ? 'true' : 'false'}
          aria-label={copy('stream.roundCardAria', { round: model.round, trigger: triggerLabel })}
          className="v1-round-spine-node cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]"
        >
          R{model.round}
        </button>
      ) : null}

      <article
        ref={registerRef}
        id={`task-round-${model.run.id}`}
        data-slot="round-turn-card"
        data-round-id={model.run.id}
        data-round-index={model.round}
        data-round-trigger={model.triggerKind}
        data-round-status={model.status}
        data-round-selected={selected ? 'true' : 'false'}
        data-round-expanded={expanded ? 'true' : 'false'}
        aria-label={copy('stream.roundCardAria', { round: model.round, trigger: triggerLabel })}
        className="v1-round-card"
      >
        {/* Round Turn Header: R# + Trigger Tag + Executor/Machine/Time + Status/Duration/Steps + 2-line Prompt */}
        <header data-slot="round-turn-header" className="v1-round-header">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'inline-flex h-[19px] flex-none items-center rounded-[var(--radius-v1-xs)] px-1.5 font-mono text-[10.5px] font-semibold tabular-nums',
                  model.status === 'running'
                    ? 'bg-[var(--state-running-soft)] text-[var(--state-running)]'
                    : selected
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]',
                )}
              >
                R{model.round}
              </span>
              <span
                data-slot="round-trigger-badge"
                data-trigger-kind={model.triggerKind}
                className="v1-round-trigger"
              >
                {triggerLabel}
              </span>
              {metaParts.length > 0 ? (
                <span className="min-w-0 truncate font-mono text-[11px] text-[var(--fg-secondary)]">
                  {metaParts.join(' · ')}
                </span>
              ) : null}
              {model.timestamp ? (
                <Time at={model.timestamp} className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums" />
              ) : null}
            </div>

            <div className="flex flex-none items-center gap-1.5">
              <RoundStatusBadge status={model.status} />
              {model.elapsed ? (
                <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                  {model.elapsed}
                </span>
              ) : null}
              {cachedCalls !== null ? (
                <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                  {copy('stream.stepsCount', { calls: cachedCalls })}
                </span>
              ) : null}
              {isLiveRun && liveSite.failures > 0 ? (
                <span className="font-mono text-[10.5px] text-[var(--state-failed)] tabular-nums">
                  · {t('v1.dispatch.liveFailuresCount', { failures: liveSite.failures })}
                </span>
              ) : null}
              {diagSummary ? (
                <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)]">
                  · {diagSummary}
                </span>
              ) : null}
              <button
                type="button"
                data-slot="round-steps-toggle"
                aria-expanded={expanded}
                aria-label={copy('stream.toggleStepsAria', { round: model.round })}
                onClick={onToggleExpand}
                className="inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] font-medium text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]"
              >
                <span className="hidden @min-[420px]/inspector:inline">
                  {expanded ? copy('stream.collapseSteps') : copy('stream.expandSteps')}
                </span>
                <ChevronRight
                  className={cn(
                    'size-3.5 transition-transform duration-150',
                    expanded && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>

          <RoundInstructionBlock model={model} projectId={projectId} />
        </header>
        {model.run.worker_receipt&&<RouterReceipt receipt={model.run.worker_receipt}/>}

        {/* Compact receipt summary strip when historical round steps are collapsed */}
        {!expanded && showReceiptInline && model.receiptPreview ? (
          <button
            type="button"
            data-slot="round-collapsed-receipt"
            onClick={onToggleExpand}
            className="flex min-w-0 cursor-pointer items-start gap-2 border-t border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2.5 py-2 text-left transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-focus)]"
          >
            <span
              className={cn(
                'mt-0.5 flex-none rounded-[var(--radius-v1-xs)] px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap',
                model.isErrorReceipt
                  ? 'bg-[var(--state-failed-soft)] text-[var(--state-failed)]'
                  : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]',
              )}
            >
              {model.isErrorReceipt ? copy('stream.errorReceiptLabel') : copy('stream.receiptLabel')}
            </span>
            <span className="min-w-0 flex-1 line-clamp-2 text-[11.5px] leading-[17px] text-[var(--fg-primary)] wrap-anywhere">
              {model.receiptPreview}
            </span>
          </button>
        ) : null}

        {/* Expanded on-demand steps stream + round receipt */}
        {expanded ? (
          <div data-slot="round-steps-body" className="flex min-w-0 flex-col gap-3 px-3 py-2.5">
            {isLiveRun ? (
              <LiveRoundSteps
                taskId={taskId}
                run={model.run}
                site={liveSite}
                loaded={liveStreams.loaded(model.run.id)}
                problem={liveStreams.history(model.run.id) || liveStreams.status}
                hasEvents={liveStreams.events(model.run.id).length > 0}
                onSelectQuote={onSelectQuote}
              />
            ) : (
              <EndedRoundSteps
                taskId={taskId}
                run={model.run}
                isPending={endedQuery.isPending}
                error={endedQuery.isError ? endedQuery.error : null}
                data={endedQuery.data}
                site={endedSite ?? projectSite(NO_EVENTS, true)}
                onSelectQuote={onSelectQuote}
              />
            )}

            {showReceiptInline && model.receiptSummary ? (
              <div
                data-slot="round-expanded-receipt"
                className="flex min-w-0 flex-col gap-1 border-t border-[var(--border-subtle)] pt-2"
              >
                <span
                  className={cn(
                    'text-[10.5px] font-semibold',
                    model.isErrorReceipt ? 'text-[var(--state-failed)]' : 'text-[var(--fg-secondary)]',
                  )}
                >
                  {model.isErrorReceipt ? copy('stream.errorReceiptLabel') : copy('stream.receiptLabel')}
                </span>
                <div className="wide-reading min-w-0 text-xs leading-relaxed text-[var(--fg-primary)]">
                  <Markdown text={model.receiptSummary} projectId={projectId} />
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </article>
    </div>
  );
}

export interface MultiRoundStreamProps {
  task: Task | undefined;
  taskId: string;
  detail: TaskPage | undefined;
  runs: readonly Run[];
  inputs: readonly TaskInput[];
  activeRun: Run | null;
  liveRun: Run | null;
  liveSite: Site;
  liveStreams: RunStreams;
  streamMode: StreamViewMode;
  onStreamModeChange: (mode: StreamViewMode) => void;
  expandedRunIds: ReadonlySet<string>;
  onToggleRoundExpand: (runId: string) => void;
  onSelectRun: (runId: string) => void;
  onSelectQuote: (text: string) => void;
  registerRoundElement: (runId: string, el: HTMLElement | null) => void;
  nowMs: number;
  sectionRef: (el: HTMLElement | null) => void;
  showQueuedModel?: boolean;
}

export function MultiRoundStream({
  task,
  taskId,
  detail,
  runs,
  inputs,
  activeRun,
  liveRun,
  liveSite,
  liveStreams,
  streamMode,
  onStreamModeChange,
  expandedRunIds,
  onToggleRoundExpand,
  onSelectRun,
  onSelectQuote,
  registerRoundElement,
  nowMs,
  sectionRef,
  showQueuedModel = false,
}: MultiRoundStreamProps) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  const projectId = task?.project_id ?? undefined;

  const roundModels = useMemo(
    () => deriveRoundTurnModels(task, runs, inputs, detail, nowMs),
    [task, runs, inputs, detail, nowMs],
  );
  const queuedInputs = useMemo(() => queuedInputsOf(inputs), [inputs]);
  const isMultiRound = roundModels.length >= 2;

  if (roundModels.length === 0) return null;

  // Single-round task: zero mode-switcher chrome (Occam's razor), preserves single-click
  // `实时执行流` disclosure button and adds the crisp R1 turn header.
  if (!isMultiRound) {
    const only = roundModels[0]!;
    const isLive = liveRun?.id === only.run.id;
    const expanded = expandedRunIds.has(only.run.id);
    const diagSummary = isLive ? diagnosticsSummary(liveSite.diagnostics) : null;

    return (
      <section
        ref={sectionRef}
        id={`task-live-stream-${taskId}`}
        data-slot="task-live-stream"
        className="flex min-w-0 flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-3.5"
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => onToggleRoundExpand(only.run.id)}
          className="inline-flex cursor-pointer items-center justify-between gap-2 text-left"
        >
          <V1SectionLabel>{t('v1.dispatch.inspectorLiveSection')}</V1SectionLabel>
          {expanded && isLive ? (
            <span className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
              <span>{t('v1.dispatch.liveStepsCount', { calls: liveSite.calls })}</span>
              {liveSite.failures > 0 ? (
                <span className="text-[var(--state-failed)]">
                  · {t('v1.dispatch.liveFailuresCount', { failures: liveSite.failures })}
                </span>
              ) : null}
              {diagSummary ? <span>· {diagSummary}</span> : null}
            </span>
          ) : null}
          <ChevronRight
            className={cn(
              'size-3.5 text-[var(--fg-tertiary)] transition-transform duration-150',
              expanded && 'rotate-90',
            )}
            aria-hidden="true"
          />
        </button>

        <RoundTurnCard
          taskId={taskId}
          projectId={projectId}
          model={only}
          multi={false}
          selected
          expanded={expanded}
          showReceiptInline={false}
          isLiveRun={isLive}
          liveSite={liveSite}
          liveStreams={liveStreams}
          onToggleExpand={() => onToggleRoundExpand(only.run.id)}
          onSelectRound={() => onSelectRun(only.run.id)}
          onSelectQuote={onSelectQuote}
          registerRef={(el) => registerRoundElement(only.run.id, el)}
        />

        {queuedInputs.length > 0 ? (
          <QueuedHandoffBlock taskId={taskId} projectId={projectId} inputs={queuedInputs} showModel={showQueuedModel} />
        ) : null}
      </section>
    );
  }

  const shownModels = streamMode === 'single'
    ? roundModels.filter((item) => item.run.id === (activeRun?.id ?? roundModels.at(-1)?.run.id))
    : roundModels;

  return (
    <section
      ref={sectionRef}
      id={`task-live-stream-${taskId}`}
      data-slot="task-live-stream"
      data-stream-mode={streamMode}
      className="flex min-w-0 flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-3.5"
    >
      {/* Multi-round header with lightweight `全部轮次 | 仅看当前轮` switcher */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <V1SectionLabel>{t('v1.dispatch.inspectorLiveSection')}</V1SectionLabel>
          <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
            {copy('stream.roundCount', { count: roundModels.length })}
          </span>
        </div>

        <div
          role="group"
          data-slot="stream-mode-switch"
          aria-label={copy('stream.modeAria')}
          className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
        >
          {(['all', 'single'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={streamMode === mode}
              onClick={() => onStreamModeChange(mode)}
              className={cn(
                'inline-flex h-[22px] cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]',
                streamMode === mode
                  ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              {mode === 'all' ? copy('stream.modeAll') : copy('stream.modeSingle')}
            </button>
          ))}
        </div>
      </div>

      {/* Continuous chronological multi-round timeline */}
      <div className="v1-round-timeline" data-multi={streamMode === 'all' ? 'true' : 'false'}>
        {shownModels.map((model) => (
          <RoundTurnCard
            key={model.run.id}
            taskId={taskId}
            projectId={projectId}
            model={model}
            multi={streamMode === 'all'}
            selected={model.run.id === activeRun?.id}
            expanded={expandedRunIds.has(model.run.id)}
            showReceiptInline={streamMode === 'all'}
            isLiveRun={liveRun?.id === model.run.id}
            liveSite={liveSite}
            liveStreams={liveStreams}
            onToggleExpand={() => onToggleRoundExpand(model.run.id)}
            onSelectRound={() => onSelectRun(model.run.id)}
            onSelectQuote={onSelectQuote}
            registerRef={(el) => registerRoundElement(model.run.id, el)}
          />
        ))}
      </div>

      {/* Pending queued inputs waiting for next round */}
      {queuedInputs.length > 0 ? (
        <QueuedHandoffBlock taskId={taskId} projectId={projectId} inputs={queuedInputs} showModel={showQueuedModel} />
      ) : null}
    </section>
  );
}

function QueuedHandoffBlock({
  taskId,
  projectId,
  inputs,
  showModel = false,
}: {
  taskId: string;
  projectId?: string;
  inputs: readonly TaskInput[];
  showModel?: boolean;
}) {
  const copy = useWorkCopy();
  return (
    <section
      data-slot="round-queued-handoff"
      aria-label={copy('stream.queuedHandoffTitle')}
      className="v1-round-queued-handoff"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
          <CornerDownRight className="size-3.5 text-[var(--accent)]" aria-hidden="true" />
          <span>{copy('stream.queuedHandoffTitle')}</span>
          <span className="rounded-[var(--radius-v1-xs)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)] tabular-nums">
            {copy('stream.queuedHandoffCount', { count: inputs.length })}
          </span>
        </span>
        <span className="text-[10.5px] text-[var(--fg-tertiary)]">
          {copy('stream.queuedHandoffHint')}
        </span>
      </div>
      <div className="grid min-w-0 gap-2">
        {inputs.map((input) => (
          <QueuedInputCard key={input.id} taskId={taskId} input={input} projectId={projectId} showModel={showModel} />
        ))}
      </div>
    </section>
  );
}
