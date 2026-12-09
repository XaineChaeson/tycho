import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { exitKindLabel, runStateLabel, taskStateLabel } from '@shared/labels.ts';
import { toneOf } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import { formatDurationCompact, isBareUlid, V1Empty, V1StatusGlyph } from '../primitives';
import { taskExecutionLabel } from '../task-presentation';
import { activeAxis, type Interval, type Segment } from './active-axis';
import { orderTraceLanes, traceLanes, traceLineage } from './trace-lanes';
import type { ExecutionPanelProps } from './dispatch-graph';
import { useTimelineCopy } from './timeline-copy';
import './execution.css';

const HOUR = 3600_000;
const windows = [
  { hours: 1, label: 'proj.graph.ganttZoom1h' },
  { hours: 6, label: 'proj.graph.ganttZoom6h' },
  { hours: 24, label: 'proj.graph.ganttZoom24h' },
  { hours: 168, label: 'acct.telemetry.last7d' },
  { hours: Infinity, label: 'proj.graph.scopeAll' },
];
const phases = { queue: 'waiting', run: 'running', review: 'review', retry: 'ended' } as const;

export function PhaseLegend({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  return (
    <div className={compact ? 'lane-legend flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--fg-secondary)]' : 'flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)]'}>
      {Object.entries(phases).map(([phase, tone]) => (
        <span key={phase} className="inline-flex items-center gap-1.5">
          <i aria-hidden="true" className="execution-span execution-span-chip h-2.5 w-4 rounded-[2px]" data-phase={phase} data-tone={tone} data-retry={phase === 'retry' || undefined} />
          {t('w3b.work.' + phase)}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <i aria-hidden="true" className="trace-bracket h-1.5 w-4 rounded-t-[2px]" />
        {t('proj.graph.traceEnvelope')}
      </span>
    </div>
  );
}

export function V1TimelinePanel({
  tasks,
  agentById,
  scope,
  complete,
  selectedTaskId,
  onSelectTask,
  fromMs,
  toMs,
}: ExecutionPanelProps & { fromMs?: number; toMs?: number }) {
  const { t, locale } = useI18n();
  const copy = useTimelineCopy();
  const [now, setNow] = useState(Date.now);
  const [hours, setHours] = useState<number | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const [rulerWidth, setRulerWidth] = useState(360);
  const live = tasks.some(task => task.state === 'running' || task.state === 'stopping');
  const hasQueued = tasks.some(task => task.state === 'queued');

  useEffect(() => {
    if (!live) return;
    const clock = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(clock);
  }, [live]);

  const model = useMemo(() => {
    const all = traceLanes(tasks, now);
    const segments = all
      .flatMap(lane => lane.spans)
      .filter(s => s.end >= (fromMs ?? -Infinity) && s.start <= (toMs ?? Infinity));
    const latest = segments.reduce((max, s) => Math.max(max, s.end), -Infinity);
    const earliest = segments.reduce((min, s) => Math.min(min, s.start), Infinity);
    const hasCustomRange = fromMs !== undefined || toMs !== undefined;

    let activeWindowHours: number | null;
    let start: number;
    let end: number;

    if (hours !== null) {
      activeWindowHours = hours;
      if (hours === Infinity) {
        end = Math.min(toMs ?? Infinity, latest);
        start = Math.max(fromMs ?? -Infinity, earliest);
      } else {
        end = Math.min(toMs ?? Infinity, now);
        start = Math.max(fromMs ?? -Infinity, end - hours * HOUR);
      }
    } else if (hasCustomRange) {
      // Custom URL date range does not correspond to any preset zoom toggle.
      activeWindowHours = null;
      end = Math.min(toMs ?? Infinity, Number.isFinite(latest) ? latest : now);
      start = Math.max(fromMs ?? -Infinity, Number.isFinite(earliest) ? earliest : end - HOUR);
    } else {
      // Pick the tightest preset window anchored to `now` that actually covers the latest span,
      // so `aria-pressed` strictly reflects the rendered interval and clicking it is idempotent.
      const picked = segments.length === 0
        ? 1
        : (windows.find(choice => choice.hours === Infinity || latest >= now - choice.hours * HOUR)?.hours ?? Infinity);
      activeWindowHours = picked;
      if (picked === Infinity) {
        end = latest;
        start = earliest;
      } else {
        end = now;
        start = end - picked * HOUR;
      }
    }

    const inWindow = (span: Interval) => span.end >= start && span.start <= end;
    const visible = all
      .map(lane => ({
        ...lane,
        spans: lane.spans.filter(inWindow),
        bracket: lane.bracket && inWindow(lane.bracket) ? lane.bracket : null,
      }))
      .filter(lane => lane.spans.length || lane.bracket);
    const lanes = orderTraceLanes(visible);
    return {
      lanes,
      axis: activeAxis(segments, start, Math.max(end, start + 1)),
      activeWindowHours,
      start,
      end,
      hasSpans: segments.length > 0,
    };
  }, [tasks, now, hours, fromMs, toMs]);

  const { lanes, axis, start, end } = model;
  const activeId = hoveredId ?? focusedId;
  const lineage = useMemo(() => traceLineage(lanes, activeId), [lanes, activeId]);

  useLayoutEffect(() => {
    const el = ruler.current;
    if (!el) return;
    if (el.clientWidth > 0) setRulerWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setRulerWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [Boolean(lanes.length)]);

  const time = new Intl.DateTimeFormat(locale, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const clockFormat = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const dayLabels = new Date(start).toDateString() !== new Date(end).toDateString();
  const tickFormat = new Intl.DateTimeFormat(locale, {
    month: dayLabels ? '2-digit' : undefined,
    day: dayLabels ? '2-digit' : undefined,
    hour: '2-digit',
    minute: '2-digit',
    second: end - start < 5 * 60_000 ? '2-digit' : undefined,
    hourCycle: 'h23',
  });
  const tickCount = Math.max(2, Math.min(10, Math.floor(rulerWidth / (dayLabels ? 128 : 92))));
  const tickFractions = Array.from({ length: tickCount }, (_, i) => i / (tickCount - 1));
  const showNow = (live || hasQueued) && now >= start && now <= end;
  const nowPct = showNow ? Math.max(0, Math.min(100, axis.project(now) * 100)) : null;

  const breaks = axis.breaks.map(gap => {
    const left = axis.project(gap.start);
    const right = axis.project(gap.end);
    const duration = formatDurationCompact(gap.end - gap.start);
    return (
      <i
        key={gap.start}
        title={t('v1.dispatch.idleBreak', { duration })}
        className="pointer-events-auto absolute inset-y-0 border-x border-dashed border-[var(--border-section)] bg-[var(--surface-subtle)]"
        style={{ left: left * 100 + '%', width: (right - left) * 100 + '%' }}
      />
    );
  });

  function position(span: Interval) {
    const left = axis.project(span.start) * 100;
    const right = axis.project(span.end) * 100;
    return { left: `min(${left}%, calc(100% - 2px))`, width: `max(2px,${right - left}%)` };
  }

  return (
    <section data-slot="v1-timeline-panel" className="execution-lanes flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-3 py-1.5 text-xs">
        <div role="group" aria-label={t('proj.graph.ganttZoomAria')} className="flex flex-wrap items-center gap-1">
          {windows.map(choice => (
            <button
              key={choice.label}
              type="button"
              aria-pressed={choice.hours === model.activeWindowHours}
              onClick={() => setHours(choice.hours)}
              className="min-h-7 cursor-pointer rounded-[var(--radius-v1-sm)] px-2 tabular-nums text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:font-semibold aria-pressed:text-[var(--accent)]"
            >
              {t(choice.label)}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {lanes.length > 0 && (
            <span className="font-mono text-[11px] tabular-nums text-[var(--fg-tertiary)]">
              {copy('graph.ownerTasks', { count: lanes.length })}
            </span>
          )}
          <PhaseLegend compact />
        </div>
      </header>
      {!lanes.length ? complete && <V1Empty title={t(model.hasSpans ? 'v1.w2.noMatches' : 'w3b.work.empty')} /> : (
        <div className="execution-lanes-scroll min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
          <div className="execution-lanes-body">
            <div className="execution-lane execution-ruler sticky top-0 z-10 min-h-[var(--table-head-h)] border-b border-[var(--border-section)] bg-[var(--surface-subtle)] text-[11px] font-medium text-[var(--fg-secondary)]">
              <span className="lane-label lane-label-head pl-3">{t('proj.graph.ganttColWork')}</span>
              <div
                ref={ruler}
                aria-label={t('proj.graph.ganttAxisAria')}
                className="track relative h-8 overflow-visible font-mono text-[10.5px] tabular-nums"
              >
                {axis.breaks.map(gap => (
                  <i
                    key={gap.start}
                    aria-hidden="true"
                    className="axis-break"
                    style={{ left: 100 * (axis.project(gap.start) + axis.project(gap.end)) / 2 + '%' }}
                  />
                ))}
                {tickFractions.map((fraction, i) => {
                  const pct = fraction * 100;
                  if (nowPct !== null && Math.abs(pct - nowPct) < 12) return null;
                  const alignClass = i === 0
                    ? 'translate-x-0'
                    : i === tickFractions.length - 1
                      ? '-translate-x-full'
                      : '-translate-x-1/2';
                  return (
                    <time
                      key={i}
                      style={{ left: `${pct}%` }}
                      className={`absolute top-1/2 -translate-y-1/2 whitespace-nowrap ${alignClass}`}
                    >
                      {tickFormat.format(axis.at(fraction))}
                    </time>
                  );
                })}
                {nowPct !== null && (
                  <span
                    data-slot="timeline-now-pill"
                    style={{ left: `${nowPct}%` }}
                    className={`lane-now-pill absolute top-1/2 inline-flex -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-[var(--radius-v1-xs)] border border-[var(--state-running-border)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-[var(--state-running)] tabular-nums ${
                      nowPct > 86 ? '-translate-x-full' : nowPct < 14 ? 'translate-x-0' : '-translate-x-1/2'
                    }`}
                  >
                    <span aria-hidden="true" className="lane-now-dot size-1.5 rounded-full bg-[var(--state-running-mark)]" />
                    {t('proj.graph.ganttNow')} · {clockFormat.format(now)}
                  </span>
                )}
              </div>
              <span className="pr-3 text-right">{t('proj.graph.traceRuntime')}</span>
            </div>

            <div className="execution-lanes-rows relative" onPointerLeave={() => setHoveredId(null)}>
              {/* Shared vertical dashed gridlines and live NOW cursor aligned strictly to the ruler column */}
              <div aria-hidden="true" className="lane-grid-overlay execution-lane pointer-events-none absolute inset-0 z-0">
                <span />
                <div className="track relative h-full">
                  {tickFractions.map((fraction, i) => (
                    <span
                      key={i}
                      className="lane-gridline"
                      style={{ left: `${fraction * 100}%` }}
                    />
                  ))}
                  {nowPct !== null && (
                    <span
                      data-slot="timeline-now-line"
                      className="lane-now-line"
                      style={{ left: `${nowPct}%` }}
                    />
                  )}
                </div>
                <span />
              </div>

              {lanes.map(({ task, spans, bracket, elapsedMs, sequence, displayDepth, parentStartMs }) => {
                const rowTone = task.review_of_json ? 'review' : toneOf(task.summary?.dot ?? task.state);
                const metadata = [scope === 'global' && agentById.get(task.project_id ?? '')?.name, taskExecutionLabel(task)].filter(Boolean).join(' · ');
                const rounds = roundsOf(spans);
                const isRelated = Boolean(lineage && lineage.has(task.id));
                const isMuted = Boolean(lineage && !isRelated);
                const isHighlighted = activeId === task.id;

                const ownFirstStart = spans[0]?.start ?? null;
                const showParentLead = displayDepth > 0
                  && parentStartMs !== null
                  && ownFirstStart !== null
                  && ownFirstStart > parentStartMs
                  && ownFirstStart >= start;
                const leadLeftPct = showParentLead ? axis.project(Math.max(start, parentStartMs!)) * 100 : 0;
                const leadRightPct = showParentLead ? axis.project(ownFirstStart!) * 100 : 0;
                const leadWidthPct = Math.max(0, leadRightPct - leadLeftPct);

                const showLifecycleRail = rounds.length > 1 && spans.length > 1;
                const lifecycleInterval: Interval | null = showLifecycleRail
                  ? { start: spans[0]!.start, end: spans.at(-1)!.end }
                  : null;

                return (
                  <div
                    key={task.id}
                    data-lane-id={task.id}
                    data-depth={displayDepth}
                    data-tone={rowTone}
                    data-selected={selectedTaskId === task.id || undefined}
                    data-related={isRelated || undefined}
                    data-highlighted={isHighlighted || undefined}
                    data-muted={isMuted || undefined}
                    onPointerEnter={() => setHoveredId(task.id)}
                    onPointerLeave={() => setHoveredId(cur => (cur === task.id ? null : cur))}
                    onFocus={() => setFocusedId(task.id)}
                    onBlur={() => setFocusedId(cur => (cur === task.id ? null : cur))}
                    style={{
                      '--lane-ink': `var(--state-${rowTone})`,
                      '--lane-mark': `var(--state-${rowTone}-mark)`,
                      '--lane-indent': `${Math.min(displayDepth, 4) * 16}px`,
                    } as CSSProperties}
                    className="execution-lane execution-lane-row relative z-[1] border-b border-[var(--border-subtle)]"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectTask(task.id)}
                      className="lane-label flex min-w-0 cursor-pointer items-center gap-1.5 py-2 pr-3 text-left"
                    >
                      {/* Keep task title first in DOM so accessible button names always start with the title. */}
                      <span className="lane-text min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold text-[var(--fg-primary)]" title={task.title}>
                          {task.title}
                        </span>
                        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-tight text-[var(--fg-secondary)]">
                          {metadata && <span className="min-w-0 truncate" title={metadata}>{metadata}</span>}
                          {metadata && <span aria-hidden="true" className="flex-none text-[var(--fg-faint)]">·</span>}
                          <span className="flex-none font-medium" style={{ color: 'var(--lane-ink)' }}>
                            {taskStateLabel(task.state, locale)}
                          </span>
                          {rounds.length > 1 && (
                            <>
                              <span aria-hidden="true" className="flex-none text-[var(--fg-faint)]">·</span>
                              <span className="flex-none font-mono text-[10.5px] tabular-nums">
                                {t('proj.graph.ganttRounds', { count: rounds.length })}
                              </span>
                            </>
                          )}
                        </span>
                      </span>
                      {displayDepth > 0 && (
                        <span aria-hidden="true" className="lane-tree-branch font-mono text-[10.5px] leading-none text-[var(--fg-faint)]">
                          └─
                        </span>
                      )}
                      {sequence !== null && <span className="trace-order">#{sequence}</span>}
                      <V1StatusGlyph state={task.summary?.dot ?? task.state} className="lane-glyph size-3.5 shrink-0" />
                    </button>

                    <div className="track lane-track relative h-9">
                      {breaks}
                      {showParentLead && leadWidthPct > 0.4 && (
                        <span
                          aria-hidden="true"
                          data-lane-lead={task.id}
                          className="lane-parent-lead pointer-events-none absolute top-[20px]"
                          style={{ left: `${leadLeftPct}%`, width: `${leadWidthPct}%` }}
                        />
                      )}
                      {lifecycleInterval && (
                        <span
                          aria-hidden="true"
                          data-lane-lifecycle={task.id}
                          className="lane-lifecycle-rail pointer-events-none absolute top-[19px]"
                          style={{ ...position(lifecycleInterval), background: 'var(--lane-mark)' }}
                        />
                      )}
                      {bracket && (
                        <span
                          role="img"
                          aria-label={[t('proj.graph.traceEnvelope'), time.format(bracket.start), time.format(bracket.end)].join(' · ')}
                          className="trace-bracket absolute top-0.5 h-[6px] rounded-t-[2px]"
                          style={{
                            ...position(bracket),
                            borderColor: 'var(--lane-mark)',
                          }}
                        />
                      )}
                      {rounds.map(roundSpans => {
                        const first = roundSpans[0]!;
                        const last = roundSpans.at(-1)!;
                        const { run, round } = first;
                        const width = axis.project(last.end) - axis.project(first.start);
                        const hasQueue = roundSpans.some(s => s.phase === 'queue');
                        const descriptions = roundSpans.map(({ phase, start: segStart, end: segEnd }) =>
                          [t('w3b.work.' + phase), task.title, time.format(segStart) + ' – ' + time.format(segEnd)].join(' · '));
                        const segmentMeta = roundSpans.map((seg) => {
                          const segFrac = axis.project(seg.end) - axis.project(seg.start);
                          const segPx = segFrac * rulerWidth;
                          const showInlineClock = seg.phase !== 'queue' && segPx >= 68;
                          const inlineClock = rounds.length > 1
                            ? `R${round} · ${clockFormat.format(seg.start)}`
                            : clockFormat.format(seg.start);
                          return { seg, segFrac, showInlineClock, inlineClock, clippedLeft: seg.start < start };
                        });
                        const baseText = [
                          ...descriptions,
                          run.exit_kind ? exitKindLabel(run.exit_kind, locale) : runStateLabel(run.state, locale),
                          t('w3b.work.round') + ' ' + round,
                          run.login_name && !isBareUlid(run.login_name) && run.login_name,
                          run.host && !isBareUlid(run.host) && run.host,
                        ].filter(Boolean).join(' · ');
                        // WCAG 2.5.3 (Label in Name): ensure any visible inline round clock text is included verbatim in aria-label.
                        const missingVisibleLabels = segmentMeta
                          .filter((m) => m.showInlineClock && !baseText.includes(m.inlineClock))
                          .map((m) => m.inlineClock);
                        const text = missingVisibleLabels.length > 0
                          ? `${baseText} · ${missingVisibleLabels.join(' · ')}`
                          : baseText;
                        return (
                          <button
                            type="button"
                            key={run.id}
                            title={text}
                            aria-label={text}
                            onClick={() => onSelectTask(task.id, run.id)}
                            className="execution-round-btn absolute top-[11px] flex h-[18px] cursor-pointer items-center"
                            style={position({ start: first.start, end: last.end })}
                          >
                            {segmentMeta.map(({ seg: { phase, tone, retry }, segFrac, showInlineClock, inlineClock, clippedLeft }, index) => {
                              const radiusClass = clippedLeft
                                ? 'rounded-r-[3px]'
                                : phase === 'queue'
                                  ? (roundSpans.length > 1 ? 'rounded-l-[3px] border-r-0' : 'rounded-[3px]')
                                  : hasQueue
                                    ? 'rounded-r-[3px]'
                                    : 'rounded-[3px]';
                              return (
                                <i
                                  key={phase}
                                  aria-hidden="true"
                                  title={descriptions[index]}
                                  data-phase={phase}
                                  data-tone={tone}
                                  data-retry={retry || undefined}
                                  data-clipped-left={clippedLeft || undefined}
                                  data-live={phase !== 'queue' && run.state === 'running' || undefined}
                                  className={`execution-span flex h-[18px] min-w-px items-center ${radiusClass}`}
                                  style={{ flexGrow: width ? 100 * segFrac / width : 1 }}
                                >
                                  {showInlineClock && (
                                    <span className="execution-span-label truncate px-1.5 font-mono text-[10px] leading-none font-medium not-italic tabular-nums">
                                      {inlineClock}
                                    </span>
                                  )}
                                </i>
                              );
                            })}
                          </button>
                        );
                      })}
                    </div>

                    <span
                      className="lane-duration pr-3 text-right font-mono text-xs font-medium whitespace-nowrap tabular-nums"
                      style={{ color: elapsedMs === null ? 'var(--fg-tertiary)' : 'var(--lane-ink)' }}
                    >
                      {elapsedMs === null ? '—' : formatDurationCompact(elapsedMs)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// Both phases open the same Run. Keep one focus and tap target, including for short queues.
function roundsOf(spans: readonly Segment[]) {
  const rounds: Segment[][] = [];
  for (const span of spans) {
    const previous = rounds.at(-1);
    if (previous?.[0]?.run.id === span.run.id) previous.push(span);
    else rounds.push([span]);
  }
  return rounds;
}
