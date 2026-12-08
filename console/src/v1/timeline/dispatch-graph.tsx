import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { GitFork, Network } from 'lucide-react';
import { taskStateLabel } from '@shared/labels.ts';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { V1Empty, V1StatusGlyph } from '../primitives';
import { taskElapsed, taskExecutionLabel } from '../task-presentation';
import { dispatchForest, relatedNodes } from './dispatch-forest';
import './execution.css';

export interface ExecutionPanelProps {
  tasks: readonly Task[];
  agentById: ReadonlyMap<string,Project>;
  scope: 'agent' | 'global';
  selectedTaskId: string | null;
  onSelectTask(task: string, run?: string): void;
  complete: boolean;
}

export function DispatchGraph({ tasks, agentById, scope, selectedTaskId, onSelectTask, complete }: ExecutionPanelProps) {
  const { t, locale } = useI18n();
  const graph = useMemo(() => dispatchForest(tasks),[tasks]);
  const [hover, setHover] = useState<string | null>(null);
  const active = hover ?? selectedTaskId;
  const related = useMemo(() => active ? relatedNodes(graph.edges,active) : null,[active,graph]);
  const wrap = useRef<HTMLDivElement>(null);
  const [width,setWidth] = useState(0);
  const [now,setNow] = useState(Date.now);
  const marker = useId().replaceAll(':','');
  const live = tasks.some(task => task.state === 'running');
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()),10_000);
    return () => window.clearInterval(timer);
  },[live]);
  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setWidth(entry.contentRect.width); });
    observer.observe(el);
    return () => observer.disconnect();
  },[]);
  const inset = 14, gap = 32, row = 84;
  const ownerWidth = graph.nodes.some(node => !node.task) ? Math.min(168,width/5) : Math.min(320,(width-inset*2)/Math.max(1,graph.columns));
  const column = (width-inset*2-ownerWidth)/Math.max(1,graph.columns-1);
  const compact = width < 560 || column-gap < 145;
  const left = (depth: number) => depth === 0 ? inset : inset + ownerWidth + gap + (depth-1)*column;
  const nodeWidth = (depth: number) => depth === 0 ? ownerWidth : column-gap;
  const center = (index: number) => inset+index*row+row/2;
  return <div ref={wrap} data-slot="dispatch-graph" data-layout={compact?'tree':'columns'}
    className="execution-graph min-h-0 min-w-0 flex-1 overflow-auto"
    onPointerLeave={() => setHover(null)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setHover(null); }}>
    {!tasks.length && complete ? <V1Empty title={t('v1.work.emptyTitle')} /> : null}
    <div className={compact?'grid gap-1.5 px-3 py-2':'relative'} style={compact?undefined:{height:graph.rows*row+inset*2}}>
      {!compact && <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full">
        <defs><marker id={marker} viewBox="0 0 6 6" refX="5" refY="3" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0 6 3 0 6z" fill="context-stroke"/></marker></defs>
        {graph.edges.map(edge => {
          const a = graph.byId.get(edge.from)!, b = graph.byId.get(edge.to)!;
          const x1 = left(a.depth)+nodeWidth(a.depth), x2 = left(b.depth)-2;
          const y1 = center(a.row), y2 = center(b.row);
          return <path key={edge.from+':'+edge.to} d={`M${x1} ${y1} H${(x1+x2)/2} V${y2} H${x2}`} markerEnd={`url(#${marker})`}
            fill="none" stroke="currentColor" strokeWidth="1.5" data-edge-kind={edge.review?'review':'dispatch'} data-running={b.task?.state==='running'||undefined}
            data-muted={related && !(related.has(edge.from) && related.has(edge.to)) || undefined} />;
        })}
      </svg>}
      {graph.nodes.map(node => {
        const {task} = node;
        const ownerName = [scope === 'global' ? agentById.get(node.project ?? '')?.name : null,node.lead || t('v1.work.memberMain')].filter(Boolean).join(' · ');
        const metadata = task && [taskExecutionLabel(task) || (task.latest_run || task.run_spans?.length ? '—' : t('proj.graph.actorPending')),taskElapsed(task,now)].join(' · ');
        const style: CSSProperties = compact
          ? { marginInlineStart:Math.min(node.depth,5)*10 }
          : { position:'absolute', left:left(node.depth), top:center(node.row)-31, width:nodeWidth(node.depth), height:62 };
        if (!task) return <div key={node.id} style={style} data-muted={related && !related.has(node.id) || undefined}
          className="graph-owner flex items-center gap-2 rounded-[var(--radius-v1-md)] border border-[var(--border-section)] bg-[var(--surface-subtle)] px-3 py-2 text-xs font-semibold text-[var(--fg-primary)]">
          <Network className="size-4 shrink-0" aria-hidden="true" /><span>{ownerName}</span>
        </div>;
        const parentTitle = task.parent_id && graph.byId.get(task.parent_id)?.task?.title;
        const reviewedTitle = node.reviewedId && graph.byId.get(node.reviewedId)?.task?.title;
        return <button type="button" key={task.id} data-task-open={task.id} style={style} title={[task.title,metadata].join(' · ')}
          aria-current={task.id === selectedTaskId || undefined} data-muted={related && !related.has(task.id) || undefined}
          onPointerEnter={() => setHover(task.id)} onFocus={() => setHover(task.id)} onClick={() => { setHover(task.id); onSelectTask(task.id); }}
          className="graph-node flex min-w-0 flex-col justify-center gap-1 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-3 py-2 text-left hover:border-[var(--fg-secondary)]">
          <span className="flex w-full items-center gap-1.5"><V1StatusGlyph state={task.summary?.dot ?? task.state}/><span className="truncate text-[13px] font-semibold">{task.title}</span></span>
          <span className="flex w-full items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
            {task.review_of_json && <GitFork className="size-3 shrink-0" aria-label={t('w3b.work.review')}/>}
            <span className="min-w-0 flex-1 truncate">{metadata}</span><span className="shrink-0">{taskStateLabel(task.state,locale)}</span>
          </span>
          {compact && node.reviewedId && <span className="grid gap-0.5 text-xs wrap-anywhere text-[var(--fg-secondary)]">
            {task.parent_id && <span>{parentTitle ? t('proj.graph.dispatchedBy', { title:parentTitle }) : t('proj.graph.dispatchParentOutside')}</span>}
            <span>{reviewedTitle ? t('proj.graph.reviewsTask', { title:reviewedTitle }) : t('proj.graph.reviewTargetOutside')}</span>
          </span>}
        </button>;
      })}
    </div>
  </div>;
}
