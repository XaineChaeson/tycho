import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { exitKindLabel, runStateLabel } from '@shared/labels.ts';
import { toneOf } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import { formatDurationCompact, isBareUlid, V1Empty } from '../primitives';
import { taskExecutionLabel } from '../task-presentation';
import { activeAxis, type Interval, type Segment } from './active-axis';
import { traceLanes } from './trace-lanes';
import type { ExecutionPanelProps } from './dispatch-graph';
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

export function PhaseLegend() {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)]">
      {Object.entries(phases).map(([phase, tone]) => (
        <span key={phase} className="inline-flex items-center gap-1.5">
          <i aria-hidden="true" className="execution-span h-2 w-4 rounded-sm" data-phase={phase} data-tone={tone} data-retry={phase === 'retry' || undefined} />
          {t('w3b.work.' + phase)}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <i aria-hidden="true" className="trace-bracket h-1.5 w-4" />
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
  const [now, setNow] = useState(Date.now);
  const [hours, setHours] = useState<number | null>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const [rulerWidth, setRulerWidth] = useState(360);
  const live = tasks.some(task => task.state === 'running' || task.state === 'stopping');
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
    const lanes = all
      .map(lane => ({
        ...lane,
        spans: lane.spans.filter(inWindow),
        bracket: lane.bracket && inWindow(lane.bracket) ? lane.bracket : null,
      }))
      .filter(lane => lane.spans.length || lane.bracket);
    lanes.sort(
      (a, b) => (a.bracket?.start ?? a.spans[0]!.start) - (b.bracket?.start ?? b.spans[0]!.start)
        || (a.sequence ?? 0) - (b.sequence ?? 0),
    );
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
  const dayLabels = new Date(start).toDateString() !== new Date(end).toDateString();
  const tickFormat = new Intl.DateTimeFormat(locale, {
    month: dayLabels ? '2-digit' : undefined,
    day: dayLabels ? '2-digit' : undefined,
    hour: '2-digit',
    minute: '2-digit',
    second: end - start < 5 * 60_000 ? '2-digit' : undefined,
    hourCycle: 'h23',
  });
  const tickCount = Math.max(2, Math.min(12, Math.floor(rulerWidth / (dayLabels ? 120 : 84))));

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
      <header className="flex min-h-9 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1 text-xs">
        <div role="group" aria-label={t('proj.graph.ganttZoomAria')} className="flex flex-wrap items-center gap-1">
          {windows.map(choice => (
            <button
              key={choice.label}
              type="button"
              aria-pressed={choice.hours === model.activeWindowHours}
              onClick={() => setHours(choice.hours)}
              className="min-h-7 rounded-[var(--radius-v1-sm)] px-2 tabular-nums text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:font-semibold aria-pressed:text-[var(--accent)]"
            >
              {t(choice.label)}
            </button>
          ))}
        </div>
      </header>
      {!lanes.length ? complete && <V1Empty title={t(model.hasSpans ? 'v1.w2.noMatches' : 'w3b.work.empty')} /> : (
        <div className="execution-lanes-scroll min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
          <div className="execution-lanes-body">
            <div className="execution-lane execution-ruler sticky top-0 z-10 min-h-[var(--table-head-h)] border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[11px] text-[var(--fg-secondary)]">
              <span className="lane-label lane-label-head pl-3">{t('proj.graph.ganttColWork')}</span>
              <div ref={ruler} className="track relative flex h-7 items-center justify-between gap-1 overflow-hidden tabular-nums">
                {axis.breaks.map(gap => (
                  <i
                    key={gap.start}
                    aria-hidden="true"
                    className="axis-break"
                    style={{ left: 100 * (axis.project(gap.start) + axis.project(gap.end)) / 2 + '%' }}
                  />
                ))}
                {Array.from({ length: tickCount }, (_, i) => (
                  <time className="whitespace-nowrap" key={i}>
                    {tickFormat.format(axis.at(i / (tickCount - 1)))}
                  </time>
                ))}
              </div>
              <span className="pr-3 text-right">{t('proj.graph.traceRuntime')}</span>
            </div>
            {lanes.map(({ task, spans, bracket, elapsedMs, sequence }) => {
              const metadata = [scope === 'global' && agentById.get(task.project_id ?? '')?.name, taskExecutionLabel(task)].filter(Boolean).join(' · ');
              return (
                <div
                  key={task.id}
                  className="execution-lane execution-lane-row border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                  data-selected={selectedTaskId === task.id || undefined}
                >
                  <button
                    type="button"
                    onClick={() => onSelectTask(task.id)}
                    className="lane-label flex min-w-0 items-center gap-2 px-3 py-1.5 text-left"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-semibold" title={task.title}>{task.title}</span>
                      {metadata && <span className="block truncate text-[11px] text-[var(--fg-secondary)]" title={metadata}>{metadata}</span>}
                    </span>
                    {sequence !== null && <span className="trace-order order-first">#{sequence}</span>}
                  </button>
                  <div className="track lane-track relative h-7">
                    {breaks}
                    {bracket && (
                      <span
                        role="img"
                        aria-label={[t('proj.graph.traceEnvelope'), time.format(bracket.start), time.format(bracket.end)].join(' · ')}
                        className="trace-bracket absolute top-0 h-1.5"
                        style={{
                          ...position(bracket),
                          borderColor: `var(--state-${task.review_of_json ? 'review' : toneOf(task.summary?.dot ?? task.state)})`,
                        }}
                      />
                    )}
                    {roundsOf(spans).map(roundSpans => {
                      const first = roundSpans[0]!;
                      const last = roundSpans.at(-1)!;
                      const { run, round } = first;
                      const width = axis.project(last.end) - axis.project(first.start);
                      const descriptions = roundSpans.map(({ phase, start, end }) =>
                        [t('w3b.work.' + phase), task.title, time.format(start) + ' – ' + time.format(end)].join(' · '));
                      const text = [
                        ...descriptions,
                        run.exit_kind ? exitKindLabel(run.exit_kind, locale) : runStateLabel(run.state, locale),
                        t('w3b.work.round') + ' ' + round,
                        run.login_name && !isBareUlid(run.login_name) && run.login_name,
                        run.host && !isBareUlid(run.host) && run.host,
                      ].filter(Boolean).join(' · ');
                      return (
                        <button
                          type="button"
                          key={run.id}
                          title={text}
                          aria-label={text}
                          onClick={() => onSelectTask(task.id, run.id)}
                          className="absolute inset-y-0 flex cursor-pointer items-center hover:brightness-90"
                          style={position({ start: first.start, end: last.end })}
                        >
                          {roundSpans.map(({ phase, tone, retry, start, end }, index) => (
                            <i
                              key={phase}
                              aria-hidden="true"
                              title={descriptions[index]}
                              data-phase={phase}
                              data-tone={tone}
                              data-retry={retry || undefined}
                              data-live={phase !== 'queue' && run.state === 'running' || undefined}
                              className="execution-span block h-2.5 min-w-px rounded-sm"
                              style={{ flexGrow: width ? 100 * (axis.project(end) - axis.project(start)) / width : 1 }}
                            />
                          ))}
                        </button>
                      );
                    })}
                  </div>
                  <span className="pr-3 text-right font-mono text-xs whitespace-nowrap tabular-nums text-[var(--fg-secondary)]">
                    {elapsedMs === null ? '—' : formatDurationCompact(elapsedMs)}
                  </span>
                </div>
              );
            })}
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
