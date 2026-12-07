// Shared Adaptive Broken-Axis Timeline (`V1TimelinePanel`), mounted inside both:
// 1. Global Dispatch Command Center (`#/v1/dispatch?view=timeline`)
// 2. Agent Worklines (`#/v1/agents/:id/work?view=timeline`)
//
// Craft & Invariants:
// - Symmetric Past/Future range (`2h | 6h | 24h | 7d`, explicitly annotated "过去 N · 未来 N").
// - `自适应 / 等比` scale switcher; up to 2–3 subtle hairline `//` axis breaks per side
//   (never full-height venetian-blind stripes).
// - Single `NOW` vertical alignment line; actual run bars strictly stop at `NOW`.
// - Future schedules render hollow diamonds (triggers), hollow circles (task wakes), and
//   same-moment aggregate capsules (`+N`), with high-frequency `7d` clustering & truncation cap.
// - Disabled triggers NEVER enter the track and surface cleanly as an "已停用 N" badge opening
//   the unique `管理触发器` drawer.
// - Causal chain highlighting uses dedicated accessible high-contrast tokens (ZERO `opacity` degradation).
import { useQueries } from '@tanstack/react-query';
import { AlertCircle, Clock, Link2, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { taskStateLabel } from '@shared/labels.ts';
import { ProjectMark } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import { triggersQuery } from '@/lib/queries';
import type { Project, ScheduledTaskWake, Task, Trigger } from '@/lib/types';
import { cn } from '@/lib/utils';
import { formatElapsedCompact, V1Badge, V1Button, V1Empty, V1StatusGlyph, v1ToneOf } from '../primitives.tsx';
import {
  buildAdaptiveAxis,
  clusterFuturePoints,
  expandFutureOccurrences,
  formatDurationShort,
  TIMELINE_RANGES,
  type FutureCluster,
  type PastSpanInput,
  type TimelineRangeId,
  type TimelineScaleMode,
} from './adaptive-axis.ts';
import { V1TriggerDrawer, type TriggerDrawerTab } from './trigger-drawer.tsx';

export interface V1TimelinePanelProps {
  tasks: readonly Task[];
  agentById: ReadonlyMap<string, Project>;
  agents: readonly Project[];
  scopedAgentId: string | null;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  /** Optional explicit clock override for deterministic tests. */
  nowMs?: number;
}

interface TimelineSpanBar {
  id: string;
  startMs: number;
  endMs: number;
  state: string;
  isLive: boolean;
}

interface TimelineTrackRow {
  task: Task;
  agentName: string;
  spans: TimelineSpanBar[];
  wakeAtMs: number | null;
}

function formatTickClock(ms: number, range: TimelineRangeId): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (range === '7d') {
    const mon = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${mon}-${day} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

function barFillClass(state: string, isCausalActive: boolean, isCausalDimmed: boolean): string {
  if (isCausalDimmed) {
    // Dedicated accessible muted token — strictly NO `opacity` degradation.
    return 'bg-[var(--surface-muted)] border border-[var(--border-subtle)]';
  }
  const tone = v1ToneOf(state);
  const ring = isCausalActive ? ' ring-1 ring-[var(--fg-primary)]' : '';
  if (tone === 'running') return `bg-[var(--state-running)]${ring}`;
  if (tone === 'waiting') return `bg-[var(--state-waiting)]${ring}`;
  if (tone === 'failed') return `bg-[var(--state-failed)]${ring}`;
  if (tone === 'success') return `bg-[var(--state-success)]${ring}`;
  return `bg-[var(--state-ended)]${ring}`;
}

function buildCausalSet(tasks: readonly Task[], anchorId: string | null): Set<string> {
  if (!anchorId) return new Set();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const related = new Set<string>([anchorId]);

  const linkedParentOf = (task: Task): string | null => {
    if (task.parent_id && byId.has(task.parent_id)) return task.parent_id;
    if (task.review_of_json) {
      try {
        const parsed = JSON.parse(task.review_of_json) as { task_id?: string };
        if (parsed.task_id && byId.has(parsed.task_id)) return parsed.task_id;
      } catch {
        // Ignore malformed JSON.
      }
    }
    return null;
  };

  // Walk upward to root ancestor.
  let cur = byId.get(anchorId);
  const guard = new Set<string>();
  while (cur && !guard.has(cur.id)) {
    guard.add(cur.id);
    const parentId = linkedParentOf(cur);
    if (!parentId) break;
    related.add(parentId);
    cur = byId.get(parentId);
  }

  // Expand downward across all descendants & bound independent reviews.
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (related.has(task.id)) continue;
      const parentId = linkedParentOf(task);
      if (parentId && related.has(parentId)) {
        related.add(task.id);
        changed = true;
      }
    }
  }
  return related;
}

export function V1TimelinePanel({
  tasks,
  agentById,
  agents,
  scopedAgentId,
  selectedTaskId,
  onSelectTask,
  nowMs: fixedNowMs,
}: V1TimelinePanelProps) {
  const { locale, t } = useI18n();
  const [range, setRange] = useState<TimelineRangeId>('24h');
  const [scale, setScale] = useState<TimelineScaleMode>('adaptive');
  const [liveNowMs, setLiveNowMs] = useState<number>(() => fixedNowMs ?? Date.now());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerInitialTab, setDrawerInitialTab] = useState<TriggerDrawerTab>('active');
  const [causalAnchorId, setCausalAnchorId] = useState<string | null>(null);
  const [openCluster, setOpenCluster] = useState<FutureCluster | null>(null);

  const nowMs = fixedNowMs ?? liveNowMs;

  useEffect(() => {
    if (fixedNowMs !== undefined) return undefined;
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [fixedNowMs]);

  // Fetch triggers for the scoped agent (or up to 6 active agents in global Dispatch view).
  const triggerAgentIds = useMemo(() => {
    if (scopedAgentId) return [scopedAgentId];
    return agents.slice(0, 6).map((a) => a.id);
  }, [scopedAgentId, agents]);

  const triggerResults = useQueries({
    queries: triggerAgentIds.map((agentId) => ({
      ...triggersQuery(agentId),
      retry: false,
    })),
  });

  const { allTriggers, allScheduledWakes } = useMemo(() => {
    const trigList: { agentId: string; trigger: Trigger }[] = [];
    const wakeList: { agentId: string; wake: ScheduledTaskWake }[] = [];
    const seenWakeIds = new Set<string>();

    for (let i = 0; i < triggerAgentIds.length; i += 1) {
      const aid = triggerAgentIds[i]!;
      const payload = triggerResults[i]?.data;
      if (!payload) continue;
      for (const trig of payload.triggers ?? []) {
        trigList.push({ agentId: aid, trigger: trig });
      }
      for (const wake of payload.scheduled_tasks ?? []) {
        if (!seenWakeIds.has(wake.id)) {
          seenWakeIds.add(wake.id);
          wakeList.push({ agentId: aid, wake });
        }
      }
    }

    // Also include `waiting_timer` tasks directly from `tasks` prop so wakes render even if
    // the triggers query is still loading or scoped globally.
    for (const task of tasks) {
      if (task.state === 'waiting_timer' && task.wake_at && !seenWakeIds.has(task.id)) {
        seenWakeIds.add(task.id);
        wakeList.push({
          agentId: task.project_id ?? '',
          wake: {
            id: task.id,
            title: task.title,
            lead_id: task.lead_id ?? null,
            lead_name: task.lead_name ?? null,
            wake_at: task.wake_at,
            reason: task.reason ?? null,
            paused: false,
          },
        });
      }
    }
    return { allTriggers: trigList, allScheduledWakes: wakeList };
  }, [triggerAgentIds, triggerResults, tasks]);

  const halfSpanMs = TIMELINE_RANGES.find((r) => r.id === range)?.halfSpanMs ?? 24 * 3_600_000;
  const windowStartMs = nowMs - halfSpanMs;
  const windowEndMs = nowMs + halfSpanMs;

  // Build track rows with past run spans strictly clamped <= nowMs.
  const { rows, pastInputs } = useMemo(() => {
    const outRows: TimelineTrackRow[] = [];
    const inputs: PastSpanInput[] = [];

    for (const task of tasks) {
      const spans: TimelineSpanBar[] = [];
      if (task.run_spans && task.run_spans.length > 0) {
        for (const sp of task.run_spans) {
          const s = Date.parse(sp.started_at ?? sp.created_at);
          if (!Number.isFinite(s)) continue;
          const rawEnd = sp.ended_at ? Date.parse(sp.ended_at) : nowMs;
          const e = Math.min(nowMs, Number.isFinite(rawEnd) ? rawEnd : nowMs);
          if (e < windowStartMs || s > nowMs) continue;
          spans.push({
            id: sp.id,
            startMs: s,
            endMs: Math.max(s, e),
            state: sp.state === 'ended' ? (task.state === 'done' ? 'done' : sp.exit_kind === 'error' ? 'held' : task.state) : sp.state,
            isLive: !sp.ended_at && task.state === 'running',
          });
          inputs.push({ id: sp.id, startMs: s, endMs: Math.max(s, e) });
        }
      } else {
        const startIso = task.latest_run?.started_at ?? task.latest_run?.created_at ?? task.created_at;
        const endIso = task.state === 'running'
          ? null
          : (task.latest_run?.ended_at ?? task.finished_at ?? task.updated_at ?? null);
        const s = startIso ? Date.parse(startIso) : NaN;
        if (Number.isFinite(s)) {
          const rawEnd = endIso ? Date.parse(endIso) : nowMs;
          const e = Math.min(nowMs, Number.isFinite(rawEnd) ? rawEnd : nowMs);
          if (e >= windowStartMs && s <= nowMs) {
            spans.push({
              id: task.latest_run?.id ?? `task:${task.id}`,
              startMs: s,
              endMs: Math.max(s, e),
              state: task.state,
              isLive: task.state === 'running',
            });
            inputs.push({ id: `task:${task.id}`, startMs: s, endMs: Math.max(s, e) });
          }
        }
      }

      const wakeMs = task.state === 'waiting_timer' && task.wake_at ? Date.parse(task.wake_at) : NaN;
      const wakeInWindow = Number.isFinite(wakeMs) && wakeMs >= nowMs && wakeMs <= windowEndMs ? wakeMs : null;

      if (spans.length > 0 || wakeInWindow !== null) {
        const agentName = task.project_id
          ? (agentById.get(task.project_id)?.name ?? t('v1.dispatch.unassignedProject'))
          : t('v1.dispatch.unassignedProject');
        outRows.push({
          task,
          agentName,
          spans,
          wakeAtMs: wakeInWindow,
        });
      }
    }

    return { rows: outRows, pastInputs: inputs };
  }, [tasks, nowMs, windowStartMs, windowEndMs, agentById, t]);

  const futureExpanded = useMemo(
    () => expandFutureOccurrences({
      triggers: allTriggers.map((item) => item.trigger),
      scheduledTasks: allScheduledWakes.map((item) => item.wake),
      nowMs,
      windowEndMs,
      agentId: scopedAgentId ?? undefined,
    }),
    [allTriggers, allScheduledWakes, nowMs, windowEndMs, scopedAgentId],
  );

  const axis = useMemo(
    () => buildAdaptiveAxis({
      nowMs,
      range,
      scale,
      pastSpans: pastInputs,
      futurePoints: futureExpanded.points,
    }),
    [nowMs, range, scale, pastInputs, futureExpanded.points],
  );

  const futureClusters = useMemo(
    () => clusterFuturePoints(futureExpanded.points, axis.project, 0.025),
    [futureExpanded.points, axis],
  );

  const activeCausalAnchor = causalAnchorId ?? selectedTaskId;
  const causalSet = useMemo(
    () => buildCausalSet(tasks, activeCausalAnchor),
    [tasks, activeCausalAnchor],
  );
  const hasCausalFocus = causalSet.size > 1;

  function openDrawer(tab: TriggerDrawerTab = 'active'): void {
    setDrawerInitialTab(tab);
    setDrawerOpen(true);
  }

  const hasContent = rows.length > 0 || futureClusters.length > 0;

  return (
    <div
      data-slot="v1-timeline-panel"
      data-range={range}
      data-scale={scale}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]"
    >
      {/* Compact single-row timeline controls bar (h-10) */}
      <div className="flex min-h-10 flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* Range Switcher: 2h / 6h / 24h / 7d */}
          <div
            role="group"
            aria-label={t('v1.timeline.rangeAria')}
            className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
          >
            {TIMELINE_RANGES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={range === opt.id}
                onClick={() => {
                  setRange(opt.id);
                  setOpenCluster(null);
                }}
                className={cn(
                  'inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-2 font-mono text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                  range === opt.id
                    ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                    : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                )}
              >
                {t(`v1.timeline.range${opt.id}`)}
              </button>
            ))}
          </div>

          <span className="text-[11px] font-medium text-[var(--fg-tertiary)] tabular-nums">
            {t('v1.timeline.rangeCaption', { range })}
          </span>

          {/* Adaptive vs Linear toggle */}
          <div
            role="group"
            aria-label={t('v1.timeline.scaleAria')}
            className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={scale === 'adaptive'}
              onClick={() => setScale('adaptive')}
              className={cn(
                'inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                scale === 'adaptive'
                  ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              {t('v1.timeline.scaleAdaptive')}
            </button>
            <button
              type="button"
              aria-pressed={scale === 'linear'}
              onClick={() => setScale('linear')}
              className={cn(
                'inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                scale === 'linear'
                  ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              {t('v1.timeline.scaleLinear')}
            </button>
          </div>

          {hasCausalFocus ? (
            <button
              type="button"
              onClick={() => setCausalAnchorId(null)}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-strong)] bg-[var(--bg-active)] px-2 text-[11px] font-medium text-[var(--fg-primary)] transition-colors duration-[75ms]"
            >
              <Link2 className="size-3" aria-hidden="true" />
              <span>{t('v1.timeline.causalBadge')} ({causalSet.size})</span>
              <X className="size-3 text-[var(--fg-tertiary)]" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {futureExpanded.truncated ? (
            <span
              data-slot="v1-timeline-truncated"
              className="inline-flex items-center gap-1 text-[11px] text-[var(--state-waiting)] tabular-nums"
            >
              <AlertCircle className="size-3 flex-none" aria-hidden="true" />
              <span>{t('v1.timeline.truncatedHighFreq', { count: futureExpanded.truncatedCount })}</span>
            </span>
          ) : null}

          {futureExpanded.disabledTriggerCount > 0 ? (
            <button
              type="button"
              data-slot="v1-timeline-disabled-pill"
              onClick={() => openDrawer('disabled')}
              className="inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2 text-[11px] font-medium text-[var(--fg-secondary)] tabular-nums transition-colors duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
            >
              {t('v1.timeline.disabledTriggers', { count: futureExpanded.disabledTriggerCount })}
            </button>
          ) : null}

          <V1Button size="xs" variant="secondary" onClick={() => openDrawer('active')}>
            <SlidersHorizontal className="size-3" aria-hidden="true" />
            <span>{t('v1.timeline.manageTriggers')}</span>
          </V1Button>
        </div>
      </div>

      {/* Main Scrollable Gantt Canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        {!hasContent ? (
          <V1Empty
            icon={<Clock className="size-6" strokeWidth={1.5} />}
            title={t('v1.timeline.emptyTitle')}
            description={t('v1.timeline.emptyDesc')}
            action={(
              <V1Button size="sm" variant="primary" onClick={() => openDrawer('active')}>
                {t('v1.timeline.manageTriggers')}
              </V1Button>
            )}
          />
        ) : (
          <div className="min-w-[680px]">
            {/* Sticky Axis Header with subtle `//` breaks and single NOW marker */}
            <div className="sticky top-0 z-10 flex h-9 items-stretch border-b border-[var(--border-subtle)] bg-[var(--surface-primary)]">
              <div className="flex w-[240px] flex-none items-center justify-between border-r border-[var(--border-subtle)] px-4 text-[11px] font-medium text-[var(--fg-tertiary)]">
                <span>{t('v1.timeline.trackAgent')}</span>
                <span className="font-mono text-[10px]">{t('v1.timeline.pastLabel')}</span>
              </div>

              <div className="relative min-w-0 flex-1 overflow-hidden select-none">
                {/* Ticks */}
                {axis.ticks.map((tick) => (
                  <div
                    key={`${tick.side}-${tick.atMs}`}
                    style={{ left: `${tick.x * 100}%` }}
                    className={cn(
                      'absolute inset-y-0 flex flex-col justify-end pb-1',
                      tick.x < 0.04 ? 'translate-x-1' : tick.x > 0.96 ? '-translate-x-full pr-1' : '-translate-x-1/2',
                    )}
                  >
                    {tick.isNow ? (
                      <span
                        data-slot="v1-timeline-now-label"
                        className="rounded-[var(--radius-v1-xs)] bg-[var(--cta-bg)] px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-[var(--cta-fg)]"
                      >
                        {t('v1.timeline.nowLabel')}
                      </span>
                    ) : (
                      <span className="font-mono text-[10px] text-[var(--fg-tertiary)] tabular-nums">
                        {formatTickClock(tick.atMs, range)}
                      </span>
                    )}
                  </div>
                ))}

                {/* Subtle axis break notches (`//`) — max 3 per side, upper header band so they never collide with ticks */}
                {axis.breaks.map((brk) => (
                  <div
                    key={brk.id}
                    data-slot="v1-timeline-break"
                    data-side={brk.side}
                    title={t('v1.timeline.breakTooltip', { duration: formatDurationShort(brk.durationMs) })}
                    style={{ left: `${brk.xCenter * 100}%` }}
                    className={cn(
                      'absolute top-1 z-10 flex items-center gap-0.5 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-1 py-px font-mono text-[9.5px] leading-none text-[var(--fg-tertiary)]',
                      brk.xCenter < 0.08
                        ? 'translate-x-1'
                        : brk.xCenter > 0.92
                          ? '-translate-x-full -ml-1'
                          : '-translate-x-1/2',
                    )}
                  >
                    <span aria-hidden="true">//</span>
                    <span className="hidden wide:inline tabular-nums">{formatDurationShort(brk.durationMs)}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Body Rows Container with single continuous NOW alignment hairline */}
            <div className="relative">
              {/* Single vertical NOW alignment axis across all tracks */}
              <div
                data-slot="v1-timeline-now-line"
                aria-hidden="true"
                style={{ left: `calc(240px + (100% - 240px) * ${axis.nowX})` }}
                className="pointer-events-none absolute inset-y-0 z-10 w-px bg-[var(--fg-primary)]"
              />

              {/* Dedicated Future Schedule & Trigger Track */}
              {futureClusters.length > 0 ? (
                <div
                  data-slot="v1-timeline-future-track"
                  className="flex h-10 items-center border-b border-[var(--border-section)] bg-[var(--surface-subtle)]"
                >
                  <div className="flex w-[240px] flex-none items-center justify-between gap-2 border-r border-[var(--border-subtle)] px-4 text-xs">
                    <span className="truncate font-medium text-[var(--fg-secondary)]">
                      {t('v1.timeline.trackSchedule')}
                    </span>
                    <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                      {futureExpanded.points.length}
                    </span>
                  </div>

                  <div className="relative h-full min-w-0 flex-1">
                    {futureClusters.map((cluster) => {
                      const isOpen = openCluster?.id === cluster.id;
                      const primary = cluster.items[0]!;
                      return (
                        <div
                          key={cluster.id}
                          style={{ left: `${cluster.x * 100}%` }}
                          className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2"
                        >
                          {cluster.shape === 'capsule' ? (
                            <button
                              type="button"
                              data-slot="v1-timeline-future-capsule"
                              aria-expanded={isOpen}
                              aria-label={t('v1.timeline.clusterTitle', { count: cluster.items.length })}
                              onClick={() => setOpenCluster(isOpen ? null : cluster)}
                              className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--surface-primary)] px-1.5 font-mono text-[10px] font-semibold text-[var(--fg-primary)] tabular-nums transition-colors duration-[75ms] hover:bg-[var(--bg-active)]"
                            >
                              <span>{t('v1.timeline.clusterCount', { count: cluster.items.length })}</span>
                            </button>
                          ) : cluster.shape === 'single_trigger' ? (
                            <button
                              type="button"
                              data-slot="v1-timeline-future-diamond"
                              title={`${formatTickClock(primary.atMs, range)} · ${primary.label}`}
                              aria-label={`${t('v1.timeline.kindTrigger')}: ${primary.label}`}
                              onClick={() => openDrawer('active')}
                              className="flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] hover:bg-[var(--bg-hover)]"
                            >
                              {/* Hollow diamond for scheduled trigger */}
                              <span className="block size-2.5 rotate-45 border-[1.5px] border-[var(--fg-primary)] bg-[var(--surface-primary)]" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-slot="v1-timeline-future-wake"
                              title={`${formatTickClock(primary.atMs, range)} · ${primary.label}`}
                              aria-label={`${t('v1.timeline.kindWake')}: ${primary.label}`}
                              onClick={() => { if (primary.taskId) onSelectTask(primary.taskId); }}
                              className="flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] hover:bg-[var(--bg-hover)]"
                            >
                              {/* Hollow circle for waiting_timer task wake */}
                              <span className="block size-2.5 rounded-full border-[1.5px] border-[var(--state-waiting)] bg-[var(--surface-primary)]" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Expanded same-moment cluster detail strip (if user clicked a +N capsule) */}
              {openCluster ? (
                <div
                  data-slot="v1-timeline-cluster-popover"
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--fg-primary)]">
                      {t('v1.timeline.clusterTitle', { count: openCluster.items.length })}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                      {formatTickClock(openCluster.atMs, range)}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {openCluster.items.slice(0, 8).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            if (item.taskId) onSelectTask(item.taskId);
                            else openDrawer('active');
                          }}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          <span className="max-w-[160px] truncate">{item.label}</span>
                          <span className="font-mono text-[10px] text-[var(--fg-tertiary)]">
                            {formatTickClock(item.atMs, range)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <V1Button size="icon" variant="ghost" className="size-6" aria-label={t('common.close')} onClick={() => setOpenCluster(null)}>
                    <X className="size-3.5" aria-hidden="true" />
                  </V1Button>
                </div>
              ) : null}

              {/* Per-Task Actual Execution Tracks */}
              <div className="divide-y divide-[var(--border-subtle)]">
                {rows.map(({ task, agentName, spans, wakeAtMs }) => {
                  const selected = selectedTaskId === task.id;
                  const isCausalMember = hasCausalFocus && causalSet.has(task.id);
                  const isCausalDimmed = hasCausalFocus && !causalSet.has(task.id);
                  const elapsed = formatElapsedCompact(
                    task.latest_run?.started_at ?? task.latest_run?.created_at ?? task.created_at,
                    task.state === 'running' ? null : (task.latest_run?.ended_at ?? task.finished_at ?? null),
                    nowMs,
                  );

                  return (
                    <div
                      key={task.id}
                      data-slot="v1-timeline-row"
                      data-causal-state={isCausalMember ? 'active' : isCausalDimmed ? 'muted' : 'normal'}
                      className={cn(
                        'flex h-9 items-center transition-[background-color] duration-[75ms]',
                        selected
                          ? 'bg-[var(--bg-active)]'
                          : isCausalMember
                            ? 'bg-[var(--surface-subtle)]'
                            : 'hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      {/* Left Label Cell (240px) */}
                      <div className="flex h-full w-[240px] flex-none items-center gap-2 border-r border-[var(--border-subtle)] px-4">
                        <V1StatusGlyph state={task.summary?.dot ?? task.state} />
                        <button
                          type="button"
                          onClick={() => {
                            onSelectTask(task.id);
                            setCausalAnchorId(task.id);
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                        >
                          <span
                            className={cn(
                              'min-w-0 flex-1 truncate text-xs font-medium',
                              isCausalDimmed ? 'text-[var(--fg-secondary)]' : 'text-[var(--fg-primary)]',
                            )}
                            title={task.title}
                          >
                            {task.title}
                          </span>
                        </button>
                        {!scopedAgentId ? (
                          <span
                            title={agentName}
                            className="hidden flex-none items-center gap-1 text-[10.5px] text-[var(--fg-tertiary)] wide:inline-flex"
                          >
                            <ProjectMark name={agentName} className="size-3 rounded-[2px] text-[8px]" />
                          </span>
                        ) : null}
                      </div>

                      {/* Right Timeline Track */}
                      <div className="relative h-full min-w-0 flex-1">
                        {spans.map((span) => {
                          const proj = axis.projectPastSpan(span.startMs, span.endMs);
                          if (!proj) return null;
                          const leftPct = proj.xStart * 100;
                          const maxRightPct = axis.nowX * 100;
                          const rawWidthPct = Math.max(0.6, (proj.xEnd - proj.xStart) * 100);
                          const widthPct = Math.min(rawWidthPct, Math.max(0.4, maxRightPct - leftPct));

                          return (
                            <button
                              key={span.id}
                              type="button"
                              data-slot="v1-timeline-bar"
                              onClick={() => {
                                onSelectTask(task.id);
                                setCausalAnchorId(task.id);
                              }}
                              title={`${task.title} · ${taskStateLabel(task.state, locale)} · ${elapsed}`}
                              style={{
                                left: `${leftPct}%`,
                                width: `${widthPct}%`,
                              }}
                              className={cn(
                                'absolute top-1/2 h-3.5 min-w-[6px] -translate-y-1/2 cursor-pointer rounded-[3px] transition-[background-color] duration-[75ms]',
                                barFillClass(span.state, isCausalMember, isCausalDimmed),
                              )}
                            />
                          );
                        })}

                        {/* Optional task-specific future wake marker */}
                        {wakeAtMs !== null ? (
                          <button
                            type="button"
                            data-slot="v1-timeline-row-wake"
                            style={{ left: `${Math.min(99, Math.max(axis.nowX * 100, axis.project(wakeAtMs) * 100))}%` }}
                            onClick={() => onSelectTask(task.id)}
                            title={`${t('v1.timeline.kindWake')}: ${formatTickClock(wakeAtMs, range)}`}
                            className="absolute top-1/2 flex size-4 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center"
                          >
                            <span className="block size-2.5 rounded-full border-[1.5px] border-[var(--state-waiting)] bg-[var(--surface-primary)]" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      <V1TriggerDrawer
        open={drawerOpen}
        initialTab={drawerInitialTab}
        scopedAgentId={scopedAgentId}
        agents={agents}
        onClose={() => setDrawerOpen(false)}
      />
    </div>
  );
}
