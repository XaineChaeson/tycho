import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { GitFork, Network } from 'lucide-react';
import { taskStateLabel } from '@shared/labels.ts';
import { toneOf } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { V1Empty, V1StatusGlyph } from '../primitives';
import { taskElapsed, taskExecutionLabel } from '../task-presentation';
import { dispatchForest, relatedNodes } from './dispatch-forest';
import './dispatch-graph.css';

export interface ExecutionPanelProps {
  tasks: readonly Task[];
  agentById: ReadonlyMap<string,Project>;
  scope: 'agent' | 'global';
  selectedTaskId: string | null;
  onSelectTask(task: string, run?: string): void;
  complete: boolean;
}

function graphTone(task: Task, review: boolean) {
  if (review || task.state === 'waiting_timer') return 'review';
  if (task.state === 'queued') return 'waiting';
  return toneOf(task.state);
}

const gap = 66;
const inset = 18;
const cardHeight = 70;
const row = 88;
const center = (index: number) => inset + cardHeight / 2 + index * row;

function traceSection(left: number, from: number, right: number, to: number) {
  if (from === to) return 'H' + right;
  const mid = (left + right) / 2;
  const cut = Math.min(12, Math.abs(to - from) / 2, (right - left) / 4);
  const dy = Math.sign(to - from) * cut;
  return `H${mid - cut} l${cut} ${dy} V${to - dy} l${cut} ${dy} H${right}`;
}

function trace(left: number, from: number, right: number, to: number, obstacles: number[]) {
  const path = `M${left} ${from} `;
  if (!obstacles.length) return path + traceSection(left, from, right, to);
  // A second upstream may skip columns. Cross those columns in a free aisle.
  const clearance = cardHeight / 2 + 5;
  const aisles = [to, ...obstacles.flatMap(y => [y - clearance, y + clearance])];
  aisles.sort((a, b) => Math.abs(a - to) - Math.abs(b - to));
  const aisle = aisles.find(y => obstacles.every(mid => Math.abs(y - mid) >= clearance))!;
  return path + traceSection(left, from, left + gap, aisle) + traceSection(right - gap, aisle, right, to);
}

export function DispatchGraph({ tasks, agentById, scope, selectedTaskId, onSelectTask, complete }: ExecutionPanelProps) {
  const { t, locale } = useI18n();
  const graph = useMemo(() => dispatchForest(tasks),[tasks]);
  const [hover, setHover] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [ownerSelection, setOwnerSelection] = useState<string | null>(null);
  const selected = ownerSelection ?? selectedTaskId;
  const active = hover ?? focus ?? selected;
  const related = useMemo(() => active && graph.byId.has(active) ? relatedNodes(graph.edges,active) : null,[active,graph]);
  const wrap = useRef<HTMLDivElement>(null);
  const [width,setWidth] = useState(0);
  const [now,setNow] = useState(Date.now);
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
  const hasOwner = graph.nodes.some(node => !node.task);
  const available = width - 2 * inset - (graph.columns - 1) * gap;
  const ownerWidth = Math.min(164, available / Math.max(1, graph.columns));
  const columnWidth = hasOwner ? (available - ownerWidth) / Math.max(1, graph.columns - 1) : available / Math.max(1, graph.columns);
  const compact = width < 560 || columnWidth < 145;
  const nodeWidth = (depth: number) => hasOwner && depth === 0 ? ownerWidth : columnWidth;
  const left = (depth: number) => depth === 0 ? inset : inset + nodeWidth(0) + gap + (depth - 1) * (columnWidth + gap);
  return <div ref={wrap} data-slot="dispatch-graph" data-layout={compact?'tree':'columns'}
    className="execution-graph min-h-0 min-w-0 flex-1 overflow-auto">
    {!tasks.length && complete ? <V1Empty title={t('v1.work.emptyTitle')} /> : null}
    <div className={compact?'grid gap-1.5 px-3 py-2':'relative'} style={compact?undefined:{height:graph.rows*row+inset*2}}>
      {!compact && <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full">
        {graph.edges.map(edge => {
          const a = graph.byId.get(edge.from)!, b = graph.byId.get(edge.to)!;
          const x1 = left(a.depth)+nodeWidth(a.depth), x2 = left(b.depth);
          const y1 = center(a.row), y2 = center(b.row);
          const muted = related && !(related.has(edge.from) && related.has(edge.to)) || undefined;
          const obstacles = b.depth > a.depth + 1
            ? graph.nodes.filter(node => node.depth > a.depth && node.depth < b.depth).map(node => center(node.row))
            : [];
          const tone = graphTone(b.task!, edge.review);
          return <g key={edge.from+':'+edge.to} style={{color:`var(--state-${tone}-mark)`}}>
            <path d={trace(x1, y1, x2, y2, obstacles)} fill="none" stroke="currentColor" strokeWidth="1.7"
              strokeLinejoin="round" data-edge-kind={edge.review?'review':'dispatch'} data-running={b.task?.state==='running'||undefined} data-muted={muted} />
            <g data-muted={muted}>
              <circle cx={x1 + 2} cy={y1} r="2.6" fill="var(--surface-elevated)" stroke="currentColor" strokeWidth="1.6" />
              <circle cx={x2 - 2} cy={y2} r="2.6" fill="currentColor" />
            </g>
          </g>;
        })}
      </svg>}
      {graph.nodes.map(node => {
        const {task} = node;
        const ownerName = [scope === 'global' ? agentById.get(node.project ?? '')?.name : null,node.lead || t('v1.work.memberMain')].filter(Boolean).join(' · ');
        const execution = task && (taskExecutionLabel(task) || (task.latest_run || task.run_spans?.length ? '—' : t('proj.graph.actorPending')));
        const elapsed = task && taskElapsed(task,now);
        const style: CSSProperties = compact
          ? { marginInlineStart:Math.min(node.depth,5)*10 }
          : { position:'absolute', left:left(node.depth), top:center(node.row)-cardHeight/2, width:nodeWidth(node.depth), height:cardHeight };
        const interaction = {
          'data-muted': related && !related.has(node.id) || undefined,
          'data-active': active === node.id || undefined,
          onPointerEnter: () => setHover(node.id),
          onPointerLeave: () => setHover(null),
          onFocus: () => setFocus(node.id),
          onBlur: () => setFocus(null),
        };
        if (!task) return <button type="button" key={node.id} style={style} {...interaction} aria-pressed={ownerSelection === node.id}
          onClick={() => setOwnerSelection(ownerSelection === node.id ? null : node.id)}
          className="graph-owner flex items-center gap-2 rounded-[var(--radius-v1-md)] px-3 py-2 text-left text-xs font-semibold">
          <Network className="size-4 shrink-0" aria-hidden="true" /><span className="min-w-0 wrap-anywhere">{ownerName}</span>
        </button>;
        const tone = graphTone(task, !!task.review_of_json);
        const parentTitle = task.parent_id && graph.byId.get(task.parent_id)?.task?.title;
        const reviewedTitle = node.reviewedId && graph.byId.get(node.reviewedId)?.task?.title;
        return <button type="button" key={task.id} data-task-open={task.id} {...interaction}
          style={{...style, '--graph-ink': `var(--state-${tone})`, '--graph-mark': `var(--state-${tone}-mark)`} as CSSProperties}
          title={[task.title,execution,elapsed].join(' · ')} aria-current={task.id === selected || undefined}
          onClick={() => { setOwnerSelection(null); onSelectTask(task.id); }}
          className="graph-node flex min-w-0 flex-col justify-center gap-0.5 rounded-[var(--radius-v1-md)] px-3 py-2 text-left">
          <span className="flex w-full items-center gap-1 text-[11px] leading-tight text-[var(--graph-ink)]">
            <V1StatusGlyph state={task.state} className="size-3.5 text-[var(--graph-ink)]" />
            {task.review_of_json && <GitFork className="size-3 shrink-0" aria-label={t('w3b.work.review')}/>}
            {taskStateLabel(task.state,locale)}
            {elapsed !== '—' && <span className="ms-auto shrink-0 text-[var(--fg-tertiary)] tabular-nums">{elapsed}</span>}
          </span>
          <span className="w-full truncate text-[13px] leading-snug font-semibold">{task.title}</span>
          <span className="w-full truncate text-[11px] leading-snug text-[var(--fg-secondary)]">{execution}</span>
          {compact && node.reviewedId && <span className="mt-1 grid gap-0.5 text-xs wrap-anywhere text-[var(--fg-secondary)]">
            {task.parent_id && <span>{parentTitle ? t('proj.graph.dispatchedBy', { title:parentTitle }) : t('proj.graph.dispatchParentOutside')}</span>}
            <span>{reviewedTitle ? t('proj.graph.reviewsTask', { title:reviewedTitle }) : t('proj.graph.reviewTargetOutside')}</span>
          </span>}
        </button>;
      })}
    </div>
  </div>;
}
