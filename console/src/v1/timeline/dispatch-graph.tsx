import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, GitFork, Layers, Network } from 'lucide-react';
import { taskStateLabel } from '@shared/labels.ts';
import { toneOf } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { V1Empty, V1StatusGlyph } from '../primitives';
import { taskElapsed, taskExecutionLabel } from '../task-presentation';
import { dispatchForest, relatedNodes, routeOrthogonalEdge, type ForestEdge, type ForestNode, type NodeBox } from './dispatch-forest';
import { useTimelineCopy } from './timeline-copy';
import './dispatch-graph.css';

export interface ExecutionPanelProps {
  tasks: readonly Task[];
  agentById: ReadonlyMap<string, Project>;
  scope: 'agent' | 'global';
  selectedTaskId: string | null;
  onSelectTask(task: string, run?: string): void;
  complete: boolean;
}

interface MeasuredEdge {
  edge: ForestEdge;
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  tone: string;
  running: boolean;
}

function graphTone(task: Task, review: boolean) {
  if (review || task.state === 'waiting_timer') return 'review';
  if (task.state === 'queued') return 'waiting';
  return toneOf(task.state);
}

function batchTone(tasks: readonly Task[]): string {
  if (tasks.some(t => t.state === 'running' || t.state === 'stopping')) return 'running';
  if (tasks.some(t => t.state === 'held' || t.state === 'needs_verification' || t.state === 'waiting_person' || t.state === 'queued')) return 'waiting';
  if (tasks.every(t => t.state === 'done')) return 'success';
  return 'ended';
}

function cardBorderToken(tone: string): string {
  if (tone === 'running' || tone === 'failed' || tone === 'review' || tone === 'waiting') {
    return `var(--state-${tone}-border)`;
  }
  return 'var(--border-section)';
}

export function DispatchGraph({ tasks, agentById, scope, selectedTaskId, onSelectTask, complete }: ExecutionPanelProps) {
  const { t, locale } = useI18n();
  const copy = useTimelineCopy();
  const [expandedBatches, setExpandedBatches] = useState<Set<string>>(() => new Set());
  const graph = useMemo(
    () => dispatchForest(tasks, { expandedBatches, selectedTaskId }),
    [tasks, expandedBatches, selectedTaskId],
  );
  const [hover, setHover] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [ownerSelection, setOwnerSelection] = useState<string | null>(null);
  const selected = ownerSelection ?? selectedTaskId;
  const active = hover ?? focus ?? selected;
  const related = useMemo(() => active && graph.byId.has(active) ? relatedNodes(graph.edges, active) : null, [active, graph]);

  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const nodeElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [measured, setMeasured] = useState<{ width: number; height: number; edges: MeasuredEdge[] }>({
    width: 0,
    height: 0,
    edges: [],
  });

  const live = tasks.some(task => task.state === 'running');
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [live]);

  const hasOwner = graph.nodes.some(node => !node.task && !node.batch);
  const taskCols = hasOwner ? Math.max(0, graph.columns - 1) : graph.columns;
  const minNeededWidth = 48 + (hasOwner ? 164 : 0) + taskCols * 220 + Math.max(0, graph.columns - 1) * 48;
  const compact = width > 0 && (width < 560 || (width < 1000 && minNeededWidth > width));

  const setNodeRef = useCallback((id: string) => (el: HTMLButtonElement | null) => {
    if (el) nodeElsRef.current.set(id, el);
    else nodeElsRef.current.delete(id);
  }, []);

  const toggleBatch = useCallback((parentId: string) => {
    setExpandedBatches(prev => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  }, []);

  const measureEdges = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || compact) {
      setMeasured(prev => (prev.edges.length === 0 ? prev : { width: 0, height: 0, edges: [] }));
      return;
    }
    const canvasRect = canvas.getBoundingClientRect();
    const boxes = new Map<string, NodeBox>();
    const colBounds = new Map<number, { left: number; right: number }>();

    for (const node of graph.nodes) {
      const el = nodeElsRef.current.get(node.id);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const left = r.left - canvasRect.left;
      const right = r.right - canvasRect.left;
      const top = r.top - canvasRect.top;
      const bottom = r.bottom - canvasRect.top;
      const box: NodeBox = { id: node.id, depth: node.depth, left, right, top, bottom, cy: (top + bottom) / 2 };
      boxes.set(node.id, box);
      const col = colBounds.get(node.depth);
      if (col) {
        col.left = Math.min(col.left, left);
        col.right = Math.max(col.right, right);
      } else {
        colBounds.set(node.depth, { left, right });
      }
    }

    const allBoxes = [...boxes.values()];
    const routed: MeasuredEdge[] = [];
    for (const edge of graph.edges) {
      const fromBox = boxes.get(edge.from);
      const toBox = boxes.get(edge.to);
      if (!fromBox || !toBox) continue;
      const targetNode = graph.byId.get(edge.to);
      const tone = targetNode?.task
        ? graphTone(targetNode.task, edge.review)
        : targetNode?.batch
          ? batchTone(targetNode.batch.tasks)
          : 'ended';
      const running = targetNode?.task?.state === 'running'
        || Boolean(targetNode?.batch?.tasks.some(item => item.state === 'running'));
      const path = routeOrthogonalEdge(fromBox, toBox, allBoxes, colBounds);
      routed.push({
        edge,
        d: path.d,
        x1: fromBox.right,
        y1: fromBox.cy,
        x2: toBox.left,
        y2: toBox.cy,
        tone,
        running,
      });
    }
    const nextWidth = Math.max(canvas.scrollWidth, Math.ceil(canvasRect.width));
    const nextHeight = Math.max(canvas.scrollHeight, Math.ceil(canvasRect.height));
    setMeasured({ width: nextWidth, height: nextHeight, edges: routed });
  }, [compact, graph]);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    measureEdges();
    const canvas = canvasRef.current;
    if (!canvas || compact || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureEdges());
    observer.observe(canvas);
    for (const el of nodeElsRef.current.values()) observer.observe(el);
    let activeFonts = true;
    document.fonts?.ready.then(() => { if (activeFonts) measureEdges(); });
    return () => {
      activeFonts = false;
      observer.disconnect();
    };
  }, [compact, measureEdges]);

  const mergePrefix = copy('graph.mergePrefix');
  const isMergeBatch = (batchTasks: readonly Task[]) =>
    batchTasks.length > 0 && batchTasks.every(item => Boolean(item.landing_json) || item.title.startsWith(mergePrefix));

  function batchSummaryMeta(batchTasks: readonly Task[]): string {
    const running = batchTasks.filter(item => item.state === 'running' || item.state === 'stopping').length;
    const done = batchTasks.filter(item => item.state === 'done').length;
    const other = batchTasks.length - running - done;
    const parts: string[] = [];
    if (running > 0) parts.push(copy('graph.batchRunning', { count: running }));
    if (done > 0) parts.push(copy('graph.batchDone', { count: done }));
    if (other > 0) parts.push(copy('graph.batchOther', { count: other }));
    return parts.join(' · ') || copy('graph.batchExpandHint', { count: batchTasks.length });
  }

  function placementStyle(node: ForestNode): CSSProperties {
    if (compact) {
      return { marginInlineStart: Math.min(node.depth, 5) * 10 };
    }
    const alignSelf = (!node.task && !node.batch) || node.rowSpan > 6 ? 'start' : 'center';
    return {
      gridColumn: node.depth + 1,
      gridRow: `${node.rowStart} / span ${node.rowSpan}`,
      alignSelf,
    };
  }

  const canvasStyle: CSSProperties | undefined = compact
    ? undefined
    : ({
      '--graph-task-cols': String(Math.max(1, taskCols)),
      '--graph-owner-w': hasOwner ? '164px' : '0px',
      '--graph-gaps': String(Math.max(0, graph.columns - 1)),
    } as CSSProperties);

  return (
    <div
      ref={wrapRef}
      data-slot="dispatch-graph"
      data-layout={compact ? 'tree' : 'columns'}
      className="execution-graph min-h-0 min-w-0 flex-1 overflow-auto"
    >
      {!tasks.length && complete ? <V1Empty title={t('v1.work.emptyTitle')} /> : null}
      {graph.nodes.length > 0 ? (
        <div
          ref={canvasRef}
          data-has-owner={hasOwner ? 'true' : 'false'}
          data-task-cols={taskCols}
          className={compact ? 'grid gap-2 px-3 py-2.5' : 'graph-canvas'}
          style={canvasStyle}
        >
          {!compact && measured.edges.length > 0 && (
            <svg
              aria-hidden="true"
              width={measured.width}
              height={measured.height}
              className="graph-edges"
            >
              {measured.edges.map(({ edge, d, x1, y1, x2, y2, tone, running }) => {
                const muted = related && !(related.has(edge.from) && related.has(edge.to)) || undefined;
                return (
                  <g key={`${edge.from}:${edge.to}`} style={{ color: `var(--state-${tone}-mark)` }}>
                    <path
                      d={d}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      data-edge-kind={edge.review ? 'review' : 'dispatch'}
                      data-edge-from={edge.from}
                      data-edge-to={edge.to}
                      data-running={running || undefined}
                      data-muted={muted}
                    />
                    <g data-muted={muted}>
                      <circle cx={x1 + 2.5} cy={y1} r="2.5" fill="var(--surface-elevated)" stroke="currentColor" strokeWidth="1.5" />
                      <circle cx={x2 - 2.5} cy={y2} r="2.5" fill="currentColor" />
                    </g>
                  </g>
                );
              })}
            </svg>
          )}
          {graph.nodes.map(node => {
            const chainId = node.batch?.expanded ? node.batch.parentId : node.id;
            const interaction = {
              'data-node-id': node.id,
              'data-depth': node.depth,
              'data-row-start': node.rowStart,
              'data-row-span': node.rowSpan,
              'data-muted': related && !related.has(chainId) || undefined,
              'data-active': active === chainId && !node.batch?.expanded || undefined,
              onPointerEnter: () => setHover(chainId),
              onPointerLeave: () => setHover(null),
              onFocus: () => setFocus(chainId),
              onBlur: () => setFocus(null),
            };
            const placement = placementStyle(node);

            if (node.batch) {
              const { parentId, tasks: batchTasks, expanded } = node.batch;
              const merge = isMergeBatch(batchTasks);
              const tone = batchTone(batchTasks);
              const title = expanded
                ? copy(merge ? 'graph.batchCollapseMerge' : 'graph.batchCollapse', { count: batchTasks.length })
                : copy(merge ? 'graph.batchMergeTitle' : 'graph.batchTitle', { count: batchTasks.length });
              const meta = batchSummaryMeta(batchTasks);
              return (
                <button
                  ref={setNodeRef(node.id)}
                  type="button"
                  key={node.id}
                  data-batch-toggle={parentId}
                  aria-expanded={expanded}
                  {...interaction}
                  style={{
                    ...placement,
                    '--graph-ink': `var(--state-${tone})`,
                    '--graph-mark': `var(--state-${tone}-mark)`,
                  } as CSSProperties}
                  onClick={() => toggleBatch(parentId)}
                  className="graph-node graph-batch flex flex-col justify-center gap-1 px-3 py-2 text-left"
                >
                  <span className="graph-node-status text-[var(--graph-ink)]">
                    <Layers className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">{meta}</span>
                    {expanded
                      ? <ChevronDown className="ms-auto size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />
                      : <ChevronRight className="ms-auto size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />}
                  </span>
                  <span className="graph-node-title">{title}</span>
                  {!expanded && (
                    <span className="graph-node-meta">{copy('graph.batchExpandHint', { count: batchTasks.length })}</span>
                  )}
                </button>
              );
            }

            const { task } = node;
            if (!task) {
              const ownerName = [
                scope === 'global' ? agentById.get(node.project ?? '')?.name : null,
                node.lead || t('v1.work.memberMain'),
              ].filter(Boolean).join(' · ');
              return (
                <button
                  ref={setNodeRef(node.id)}
                  type="button"
                  key={node.id}
                  style={placement}
                  {...interaction}
                  aria-pressed={ownerSelection === node.id}
                  onClick={() => setOwnerSelection(ownerSelection === node.id ? null : node.id)}
                  className="graph-owner flex items-center gap-2 px-3 py-2 text-left text-xs font-semibold"
                >
                  <Network className="size-4 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />
                  <span className="min-w-0 wrap-anywhere">{ownerName}</span>
                </button>
              );
            }

            const execution = taskExecutionLabel(task) || (task.latest_run || task.run_spans?.length ? '—' : t('proj.graph.actorPending'));
            const elapsed = taskElapsed(task, now);
            const tone = graphTone(task, !!task.review_of_json);
            const parentTitle = task.parent_id && graph.byId.get(task.parent_id)?.task?.title;
            const reviewedTitle = node.reviewedId && graph.byId.get(node.reviewedId)?.task?.title;

            return (
              <button
                ref={setNodeRef(node.id)}
                type="button"
                key={task.id}
                data-task-open={task.id}
                data-parent-id={task.parent_id ?? undefined}
                data-tone={tone}
                {...interaction}
                style={{
                  ...placement,
                  '--graph-ink': `var(--state-${tone})`,
                  '--graph-mark': `var(--state-${tone}-mark)`,
                  '--graph-border': cardBorderToken(tone),
                } as CSSProperties}
                title={[task.title, execution, elapsed].join(' · ')}
                aria-current={task.id === selected || undefined}
                onClick={() => { setOwnerSelection(null); onSelectTask(task.id); }}
                className="graph-node flex flex-col justify-center gap-1 px-3 py-2 text-left"
              >
                <span className="graph-node-status text-[var(--graph-ink)]">
                  <V1StatusGlyph state={task.state} className="size-3.5 shrink-0 text-[var(--graph-ink)]" />
                  {task.review_of_json && <GitFork className="size-3 shrink-0" aria-label={t('w3b.work.review')} />}
                  <span className="truncate">{taskStateLabel(task.state, locale)}</span>
                  {elapsed !== '—' && <span className="ms-auto shrink-0 text-[var(--fg-tertiary)] tabular-nums">{elapsed}</span>}
                </span>
                <span className="graph-node-title">{task.title}</span>
                <span className="graph-node-meta">{execution}</span>
                {compact && node.reviewedId && (
                  <span className="mt-1 grid gap-0.5 text-xs wrap-anywhere text-[var(--fg-secondary)]">
                    {task.parent_id && <span>{parentTitle ? t('proj.graph.dispatchedBy', { title: parentTitle }) : t('proj.graph.dispatchParentOutside')}</span>}
                    <span>{reviewedTitle ? t('proj.graph.reviewsTask', { title: reviewedTitle }) : t('proj.graph.reviewTargetOutside')}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
