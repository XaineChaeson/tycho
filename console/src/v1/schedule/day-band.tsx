import { useState } from 'react';
import { useI18n } from '@/lib/i18n';
import type { ScheduleTimeline, TimelineNode } from '@/lib/triggers';

export function DayBand({timeline,onSelect}: {timeline:ScheduleTimeline; onSelect:(node:TimelineNode)=>void}) {
  const {t} = useI18n();
  const [expanded,setExpanded] = useState<number|null>(null);
  const buckets = Array.from({length:12},(_,i)=>timeline.nodes.filter(node=>Math.floor(node.minutes/120)===i));
  const choices = expanded === null ? [] : buckets[expanded]!;
  return <section aria-label={t('schedule.axis')} className="border-y border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-3 sm:px-5">
    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
      <h3 className="font-semibold">{t('schedule.axis')}</h3>
      <span className="text-[var(--fg-secondary)]">{timeline.dateLabel} · {timeline.zone}</span>
    </div>
    <div className="relative">
      <div className="grid grid-cols-12 border-y border-[var(--border-subtle)]">
        {buckets.map((nodes,i)=>{
          const marks = nodes.map(n=><span key={n.id} className="absolute bottom-1 top-2 w-0.5 rounded-full bg-[var(--fg-primary)]"
            style={{left:Math.min(98,(n.minutes % 120)/120*100)+'%'}} />);
          return nodes.length ? <button type="button" key={i}
            aria-label={t('schedule.slot',{hour:i*2,count:nodes.length})} aria-expanded={expanded===i}
            title={nodes.map(n=>n.timeLabel+' '+n.name).join('\n')}
            className="relative h-9 border-s border-[var(--border-subtle)] hover:bg-[var(--surface-muted)] aria-expanded:bg-[var(--surface-muted)]"
            onClick={()=>{setExpanded(expanded===i?null:i); if(nodes.length===1)onSelect(nodes[0]!);}}>{marks}</button>
          : <div key={i} className="relative h-9 border-s border-[var(--border-subtle)]"/>;
        })}
      </div>
      {timeline.nowPct !== null && <div aria-hidden="true" title={timeline.nowLabel ?? undefined}
        style={{left:timeline.nowPct+'%'}} className="pointer-events-none absolute inset-y-0 border-s border-dashed border-[var(--fg-secondary)]"/>}
    </div>
    <div aria-hidden="true" className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-[var(--fg-secondary)]">
      {['00','06','12','18','24'].map(hour=><span key={hour}>{hour}</span>)}
    </div>
    {choices.length>0 && <div className="mt-2 flex flex-wrap gap-2">
      {choices.map(node=><button type="button" key={node.id} onClick={()=>onSelect(node)}
        className="max-w-full rounded border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2 py-1 text-xs break-words hover:underline">
        <span className="font-mono">{node.timeLabel}</span> · {node.name}</button>)}
    </div>}
    {!timeline.nodes.length && <p className="mt-1 text-xs text-[var(--fg-secondary)]">{t('schedule.noDay')}</p>}
  </section>;
}
