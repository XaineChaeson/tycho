import { useEffect, useMemo, useRef, useState } from 'react';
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
  {hours:1,label:'proj.graph.ganttZoom1h'}, {hours:6,label:'proj.graph.ganttZoom6h'},
  {hours:24,label:'proj.graph.ganttZoom24h'}, {hours:168,label:'acct.telemetry.last7d'}, {hours:Infinity,label:'proj.graph.scopeAll'},
];
const phases = {queue:'waiting',run:'running',review:'review',retry:'ended'} as const;
export function PhaseLegend() {
  const {t} = useI18n();
  return <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)]">
    {Object.entries(phases).map(([phase,tone]) => <span key={phase} className="inline-flex items-center gap-1.5"><i aria-hidden="true" className="execution-span h-2 w-4 rounded-sm" data-phase={phase} data-tone={tone} data-retry={phase === 'retry' || undefined}/>{t('w3b.work.'+phase)}</span>)}
    <span className="inline-flex items-center gap-1.5"><i aria-hidden="true" className="trace-bracket h-1.5 w-4"/>{t('proj.graph.traceEnvelope')}</span>
  </div>;
}

export function V1TimelinePanel({ tasks, agentById, scope, complete, selectedTaskId, onSelectTask, fromMs, toMs }: ExecutionPanelProps & {fromMs?: number; toMs?: number}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [hours, setHours] = useState<number | null>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const [rulerWidth,setRulerWidth] = useState(360);
  const live = tasks.some(task => task.state === 'running' || task.state === 'stopping');
  useEffect(() => {
    if (!live) return;
    const clock = window.setInterval(() => setNow(Date.now()),10_000);
    return () => clearInterval(clock);
  },[live]);
  const model = useMemo(() => {
    const all = traceLanes(tasks,now);
    const segments = all.flatMap(lane => lane.spans).filter(s => s.end >= (fromMs ?? -Infinity) && s.start <= (toMs ?? Infinity));
    const latest = segments.reduce((max,s) => Math.max(max,s.end),-Infinity);
    const earliest = segments.reduce((min,s) => Math.min(min,s.start),Infinity);
    const windowHours = hours ?? (fromMs !== undefined || toMs !== undefined ? Infinity : 1);
    const end = Math.min(toMs ?? Infinity, hours !== null && hours !== Infinity ? now : latest);
    const start = Math.max(fromMs ?? -Infinity, windowHours === Infinity ? earliest : end-windowHours*HOUR);
    const inWindow = (span: Interval) => span.end >= start && span.start <= end;
    const lanes = all.map(lane => ({...lane,spans:lane.spans.filter(inWindow),bracket:lane.bracket && inWindow(lane.bracket) ? lane.bracket : null}))
      .filter(lane => lane.spans.length || lane.bracket);
    lanes.sort((a,b) => (a.bracket?.start ?? a.spans[0]!.start) - (b.bracket?.start ?? b.spans[0]!.start)
      || (a.sequence ?? 0) - (b.sequence ?? 0));
    return { lanes, axis:activeAxis(segments,start,Math.max(end,start+1)), windowHours, start, end, hasSpans:segments.length>0 };
  },[tasks,now,hours,fromMs,toMs]);
  const {lanes,axis,start,end} = model;
  useEffect(() => {
    const el = ruler.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setRulerWidth(entry.contentRect.width); });
    observer.observe(el);
    return () => observer.disconnect();
  },[Boolean(lanes.length)]);
  const time = new Intl.DateTimeFormat(locale, {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const dayLabels = new Date(start).toDateString() !== new Date(end).toDateString();
  const tickFormat = new Intl.DateTimeFormat(locale, {month:dayLabels?'2-digit':undefined,day:dayLabels?'2-digit':undefined,hour:'2-digit',minute:'2-digit',second:end-start<5*60_000?'2-digit':undefined,hourCycle:'h23'});
  const tickCount = Math.max(2, Math.min(9,Math.floor(rulerWidth/(dayLabels?112:72))));
  const breaks = axis.breaks.map(gap => {
    const left = axis.project(gap.start), right = axis.project(gap.end);
    const duration = formatDurationCompact(gap.end-gap.start);
    return <i key={gap.start} title={t('v1.dispatch.idleBreak',{duration})} className="pointer-events-auto absolute inset-y-0 border-x border-dashed border-[var(--border-section)] bg-[var(--surface-subtle)]"
      style={{left:left*100+'%',width:(right-left)*100+'%'}}/>;
  });
  function position(span: Interval) {
    const left = axis.project(span.start) * 100, right = axis.project(span.end) * 100;
    return {left:`min(${left}%, calc(100% - 2px))`,width:`max(2px,${right-left}%)`};
  }
  return <section data-slot="v1-timeline-panel" className="execution-lanes flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex min-h-9 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1 text-xs">
      <div role="group" aria-label={t('proj.graph.ganttZoomAria')} className="flex items-center gap-1">
        {windows.map(choice => <button key={choice.label} type="button" aria-pressed={choice.hours === model.windowHours}
          onClick={() => setHours(choice.hours)} className="min-h-7 rounded-[var(--radius-v1-sm)] px-2 tabular-nums text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:font-semibold aria-pressed:text-[var(--accent)]">{t(choice.label)}</button>)}
      </div>
    </header>
    {!lanes.length ? complete && <V1Empty title={t(model.hasSpans?'v1.w2.noMatches':'w3b.work.empty')} /> :
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="execution-lane execution-ruler sticky top-0 z-10 min-h-8 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[11px] text-[var(--fg-secondary)]">
          <span className="lane-label pl-3">{t('proj.graph.ganttColWork')}</span>
          <div ref={ruler} className="track relative flex h-7 items-center justify-between gap-1 overflow-hidden tabular-nums">
            {axis.breaks.map(gap => <i key={gap.start} aria-hidden="true" className="axis-break" style={{left:100*(axis.project(gap.start)+axis.project(gap.end))/2+'%'}} />)}
            {Array.from({length:tickCount},(_,i) => <time className="whitespace-nowrap" key={i}>{tickFormat.format(axis.at(i/(tickCount-1)))}</time>)}
          </div>
          <span className="pr-3 text-right">{t('proj.graph.traceRuntime')}</span>
        </div>
        {lanes.map(({task,spans,bracket,elapsedMs,sequence}) => {
          const metadata = [scope === 'global' && agentById.get(task.project_id ?? '')?.name,taskExecutionLabel(task)].filter(Boolean).join(' · ');
          return <div key={task.id} className="execution-lane border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]" data-selected={selectedTaskId===task.id || undefined}>
            <button type="button" onClick={() => onSelectTask(task.id)} className="lane-label flex min-w-0 items-center gap-2 px-3 py-2 text-left">
              <span className="min-w-0">
                <span className="block truncate text-xs font-semibold" title={task.title}>{task.title}</span>
                {metadata && <span className="block truncate text-[11px] text-[var(--fg-secondary)]" title={metadata}>{metadata}</span>}
              </span>
              {sequence !== null && <span className="trace-order order-first">#{sequence}</span>}
            </button>
            <div className="track lane-track relative h-7">
              {breaks}
              {bracket && <span role="img" aria-label={[t('proj.graph.traceEnvelope'),time.format(bracket.start),time.format(bracket.end)].join(' · ')}
                className="trace-bracket absolute top-0 h-1.5" style={{...position(bracket),borderColor:`var(--state-${task.review_of_json ? 'review' : toneOf(task.summary?.dot ?? task.state)})`}}/>}
              {roundsOf(spans).map(roundSpans => {
                const first = roundSpans[0]!, last = roundSpans.at(-1)!;
                const {run,round} = first;
                const width = axis.project(last.end)-axis.project(first.start);
                const descriptions = roundSpans.map(({phase,start,end}) => [t('w3b.work.'+phase),task.title,time.format(start)+' – '+time.format(end)].join(' · '));
                const text = [...descriptions,run.exit_kind ? exitKindLabel(run.exit_kind,locale) : runStateLabel(run.state,locale),t('w3b.work.round')+' '+round,run.login_name && !isBareUlid(run.login_name) && run.login_name,run.host && !isBareUlid(run.host) && run.host].filter(Boolean).join(' · ');
                return <button type="button" key={run.id} title={text} aria-label={text} onClick={() => onSelectTask(task.id,run.id)}
                  className="absolute inset-y-0 flex cursor-pointer items-center hover:brightness-90" style={position({start:first.start,end:last.end})}>
                  {roundSpans.map(({phase,tone,retry,start,end},index) => <i key={phase} aria-hidden="true" title={descriptions[index]}
                    data-phase={phase} data-tone={tone} data-retry={retry || undefined} data-live={phase !== 'queue' && run.state === 'running' || undefined}
                    className="execution-span block h-2.5 min-w-px rounded-sm" style={{flexGrow:width ? 100*(axis.project(end)-axis.project(start))/width : 1}}/>)}
                </button>;
              })}
            </div>
            <span className="pr-3 text-right font-mono text-xs whitespace-nowrap tabular-nums text-[var(--fg-secondary)]">{elapsedMs === null ? '—' : formatDurationCompact(elapsedMs)}</span>
          </div>;
        })}
      </div>}
  </section>;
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
