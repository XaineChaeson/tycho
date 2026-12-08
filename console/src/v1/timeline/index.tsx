import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import type { Project, Run, Task, TaskRunSpan } from '@/lib/types';
import { isBareUlid, V1Empty } from '../primitives';
import { taskForest } from '../work/task-hierarchy';

type Phase = 'queue' | 'run' | 'review' | 'retry';
const treatments: Record<Phase, string> = {
  queue: 'border border-dashed border-[var(--fg-secondary)] bg-[var(--surface-primary)]',
  run: 'bg-[var(--fg-primary)]',
  review: 'border-[3px] border-double border-[var(--fg-primary)] bg-[var(--surface-primary)]',
  retry: 'border-y-2 border-[var(--fg-primary)] bg-[var(--surface-muted)]',
};
type Segment = { phase: Phase; start: number; end: number; run: TaskRunSpan | Run; round: number };

function segments(task: Task, now: number): Segment[] {
  const result: Segment[] = [];
  const runs = task.run_spans ?? (task.latest_run ? [task.latest_run] : []);
  runs.forEach((run, i) => {
    const created = Date.parse(run.created_at);
    const started = Date.parse(run.started_at ?? '');
    const end = run.ended_at ? Date.parse(run.ended_at) : ['running','launching','stopping'].includes(run.state) ? now : NaN;
    const waitEnd = Number.isFinite(started) ? started : end;
    if (waitEnd > created) result.push({phase:'queue', start:created, end:waitEnd, run, round:i+1});
    if (end >= started) {
      const retry = i > 0 && runs[i-1]?.exit_kind && runs[i-1]?.exit_kind !== 'completed';
      result.push({phase:task.review_of_json ? 'review' : retry ? 'retry' : 'run', start:started, end, run, round:i+1});
    }
  });
  return result;
}

export function V1TimelinePanel({ tasks, agentById, selectedTaskId, onSelectTask, fromMs, toMs }: {
  tasks: readonly Task[]; agentById: ReadonlyMap<string,Project>; selectedTaskId: string | null;
  onSelectTask: (task: string, run?: string) => void; fromMs?: number; toMs?: number;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [zoom, setZoom] = useState(1);
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(clock);
  }, []);
  const lanes = useMemo(() => {
    const byId = new Map(tasks.map(task => [task.id, segments(task,now)]));
    const {roots,children} = taskForest(tasks);
    const rows: {task:Task; spans:Segment[]; depth:number}[] = [];
    function visit(task: Task, depth: number) {
      const spans = byId.get(task.id)!.filter(s => s.end >= (fromMs ?? -Infinity) && s.start < (toMs ?? Infinity));
      if (spans.length) rows.push({task, spans, depth});
      children.get(task.id)?.forEach(child => visit(child,depth+1));
    }
    roots.forEach(task => visit(task,0));
    return rows;
  }, [tasks, now, fromMs, toMs]);
  const time = new Intl.DateTimeFormat(locale, {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  const first = fromMs ?? lanes.reduce((min,lane) => lane.spans.reduce((a,s) => Math.min(a,s.start),min), Infinity);
  const last = toMs ?? lanes.reduce((max,lane) => lane.spans.reduce((a,s) => Math.max(a,s.end),max), -Infinity);
  const position = (ms:number) => Math.min(100, Math.max(0, (ms-first) / Math.max(1,last-first) * 100));
  const laneIndex = new Map(lanes.map((row,i) => [row.task.id,i]));
  const active = focus ?? selectedTaskId;
  const selectedRow = lanes.find(row => row.task.id === active);
  const connected = (id: string) => Boolean(active && (active === id || selectedRow?.task.parent_id === id || lanes[laneIndex.get(id) ?? -1]?.task.parent_id === active));
  return <section data-slot="v1-timeline-panel" className="flex min-h-0 flex-1 flex-col">
    <header className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2">
      <div className="flex flex-wrap items-center gap-4 text-xs">{(Object.keys(treatments) as Phase[]).map(phase =>
        <span key={phase} className="inline-flex items-center gap-1.5"><i className={'h-2 w-4 rounded-sm '+treatments[phase]}/>{t('w3b.work.'+phase)}</span>
      )}</div>
      <label className="inline-flex items-center gap-1.5 text-xs">{t('w3b.work.zoom')}
        <select value={zoom} onChange={e => setZoom(Number(e.target.value))} className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1">
          {[1,2,4,8].map(f => <option key={f} value={f}>{f}×</option>)}
        </select>
      </label>
    </header>
    {!lanes.length ? <V1Empty title={t('w3b.work.empty')} /> :
      <div className="min-h-0 overflow-auto" onMouseLeave={() => setFocus(null)} onBlur={e => {if (!e.currentTarget.contains(e.relatedTarget)) setFocus(null);}}>
        <div style={{width: (zoom*100)+'%'}} className="grid min-w-[38rem] grid-cols-[clamp(12rem,22vw,20rem)_minmax(0,1fr)]">
          <div className="sticky left-0 z-10 border-b border-r border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4 py-2 text-xs">{t('v1.dispatch.colTask')}</div>
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-1 text-[10px] tabular-nums text-[var(--fg-secondary)]">
            {[0,0.25,0.5,0.75,1].map(f => <time key={f}>{time.format(first+(last-first)*f)}</time>)}
          </div>
          <div className="sticky left-0 z-10 bg-[var(--surface-primary)]">{lanes.map(({task,depth}) =>
            <button key={task.id} onMouseEnter={() => setFocus(task.id)} onFocus={() => setFocus(task.id)}
              onClick={() => onSelectTask(task.id)} style={{paddingInlineStart:16+Math.min(depth,5)*10}}
              className="flex h-12 w-full flex-col justify-center border-b border-r border-[var(--border-subtle)] pr-2 text-left hover:bg-[var(--bg-hover)]">
              <span className="w-full truncate text-xs font-medium">{task.title}</span>
              <span className="w-full truncate text-[11px] text-[var(--fg-secondary)]">{[agentById.get(task.project_id ?? '')?.name,task.lead_name].filter(Boolean).join(' / ')}</span>
            </button>)}</div>
          <div className="relative">
            <svg aria-hidden="true" viewBox={'0 0 1000 '+48*lanes.length} preserveAspectRatio="none" className="pointer-events-none absolute inset-0 h-full w-full text-[var(--fg-secondary)]">
              {lanes.map(({task,spans},i) => {
                const p = laneIndex.get(task.parent_id ?? '') ?? -1;
                if (p < 0) return null;
                const x1 = position(lanes[p]!.spans[0]!.start)*10;
                const x2 = position(spans[0]!.start)*10;
                return <path key={task.id} d={`M${x1},${p*48+24} V${i*48+24} H${x2}`} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeWidth={connected(task.id)?2:1} strokeDasharray={connected(task.id)?undefined:'2 3'}/>;
              })}
            </svg>
            {lanes.map(({task,spans}) => <div key={task.id} className="relative h-12 border-b border-[var(--border-subtle)]">
              {spans.map(({phase,start,end,run,round}) => {
                const text = [t('w3b.work.'+phase), task.title, t('w3b.work.round')+' '+round, time.format(start)+' – '+time.format(end),
                  ((end-start)/1000).toLocaleString(locale,{maximumFractionDigits:3})+' s', run.host && !isBareUlid(run.host) ? run.host : t('w3b.work.machine'),run.login_name && !isBareUlid(run.login_name) ? run.login_name : t('w3b.work.login')].join(' · ');
                return <button key={run.id+phase} title={text} aria-label={text} onFocus={() => setFocus(task.id)} onMouseEnter={() => setFocus(task.id)}
                  onClick={() => onSelectTask(task.id, run.id)} className={'absolute top-1/2 h-4 min-w-px -translate-y-1/2 rounded-sm hover:outline '+treatments[phase]}
                  style={{left:position(start)+'%',width:(position(end)-position(start))+'%'}}/>;
              })}
            </div>)}
          </div>
        </div>
      </div>}
  </section>;
}
