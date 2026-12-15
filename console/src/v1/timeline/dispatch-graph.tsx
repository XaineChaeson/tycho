import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, GitFork, Layers, Network } from 'lucide-react';
import { taskStateLabel } from '@shared/labels.ts';
import { toneOf } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { V1Empty, V1StatusGlyph } from '../primitives';
import { collectLineage, taskElapsed, taskExecutionLabel } from '../task-presentation';
import { useToggleSet } from '../work/task-hierarchy';
import {
  buildEdgeAdjacency,
  dispatchForest,
  routeOrthogonalEdge,
  type ForestEdge,
  type ForestNode,
  type NodeBox,
} from './dispatch-forest';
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
  settled: boolean;
}

function edgeLayerOrder(item: MeasuredEdge, isRelated: boolean, muted: boolean): number {
  if (muted) return 0;
  let score = item.settled ? 1 : item.tone === 'running' ? 4 : item.tone === 'failed' ? 3 : 2;
  if (item.running) score = Math.max(score, 4);
  if (isRelated) score += 10;
  return score;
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

function sameMeasuredEdges(
  prev: { width: number; height: number; edges: MeasuredEdge[] },
  nextWidth: number,
  nextHeight: number,
  nextEdges: MeasuredEdge[],
): boolean {
  if (prev.width !== nextWidth || prev.height !== nextHeight || prev.edges.length !== nextEdges.length) return false;
  return nextEdges.every((b, i) => {
    const a = prev.edges[i]!;
    return a.d === b.d && a.tone === b.tone && a.running === b.running && a.settled === b.settled
      && a.edge.from === b.edge.from && a.edge.to === b.edge.to && a.edge.review === b.edge.review;
  });
}

export function DispatchGraph({ tasks, agentById, scope, selectedTaskId, onSelectTask, complete }: ExecutionPanelProps) {
  const { t, locale } = useI18n();
  const copy = useTimelineCopy();
  const [expandedBatches, toggleBatch] = useToggleSet();
  const baseGraph = useMemo(
    () => dispatchForest(tasks, { expandedBatches }),
    [tasks, expandedBatches],
  );
  // Only re-run forest layout on selection if the selected task is currently hidden inside a collapsed batch.
  const selectedHiddenInBatch = Boolean(
    selectedTaskId && !baseGraph.byId.has(selectedTaskId) && tasks.some(task => task.id === selectedTaskId),
  );
  const graph = useMemo(
    () => (selectedHiddenInBatch ? dispatchForest(tasks, { expandedBatches, selectedTaskId }) : baseGraph),
    [selectedHiddenInBatch, tasks, expandedBatches, selectedTaskId, baseGraph],
  );
  const [hover, setHover] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [ownerSelection, setOwnerSelection] = useState<string | null>(null);
  const selected = ownerSelection ?? selectedTaskId;
  const active = hover ?? focus ?? selected;
  const edgeAdjacency = useMemo(() => buildEdgeAdjacency(graph.edges), [graph]);
  const related = useMemo(
    () => (active && graph.byId.has(active) ? collectLineage(edgeAdjacency, active) : null),
    [active, graph, edgeAdjacency],
  );

  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [measured, setMeasured] = useState<{ width: number; height: number; edges: MeasuredEdge[] }>({
    width: 0,
    height: 0,
    edges: [],
  });

  const live = useMemo(() => tasks.some(task => task.state === 'running'), [tasks]);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [live]);

  const hasOwner = useMemo(() => graph.nodes.some(node => !node.task && !node.batch), [graph]);
  const taskCols = hasOwner ? Math.max(0, graph.columns - 1) : graph.columns;
  const minNeededWidth = 48 + (hasOwner ? 200 : 0) + taskCols * 220 + Math.max(0, graph.columns - 1) * 48;
  const compact = width > 0 && (width < 560 || (width < 1000 && minNeededWidth > width));

  const ownerStats = useMemo(() => {
    const outgoing = edgeAdjacency.downstream;
    const stats = new Map<string, { count: number; tone: string }>();
    for (const node of graph.nodes) {
      if (node.task || node.batch) continue;
      const visited = new Set<string>([node.id]);
      const stack = [...(outgoing.get(node.id) ?? [])];
      const taskIds = new Set<string>();
      let hasRunning = false;
      let hasFailed = false;
      let hasWaiting = false;
      const record = (item: Task) => {
        taskIds.add(item.id);
        const tTone = graphTone(item, !!item.review_of_json);
        if (item.state === 'running' || item.state === 'stopping') hasRunning = true;
        else if (tTone === 'failed') hasFailed = true;
        else if (tTone === 'waiting') hasWaiting = true;
      };
      while (stack.length > 0) {
        const curId = stack.pop()!;
        if (visited.has(curId)) continue;
        visited.add(curId);
        const cur = graph.byId.get(curId);
        if (cur?.task) record(cur.task);
        else if (cur?.batch) cur.batch.tasks.forEach(record);
        for (const nextId of outgoing.get(curId) ?? []) stack.push(nextId);
      }
      const tone = hasRunning ? 'running' : hasFailed ? 'failed' : hasWaiting ? 'waiting' : 'accent';
      stats.set(node.id, { count: taskIds.size, tone });
    }
    return stats;
  }, [graph, edgeAdjacency]);

  const nodeDisplayById = useMemo(() => {
    const pendingLabel = t('proj.graph.actorPending');
    const map = new Map<string, { execution: string; tone: string; parentTitle: string | undefined; reviewedTitle: string | undefined }>();
    for (const node of graph.nodes) {
      if (!node.task) continue;
      const { task } = node;
      map.set(node.id, {
        execution: taskExecutionLabel(task) || (task.latest_run || task.run_spans?.length ? '—' : pendingLabel),
        tone: graphTone(task, !!task.review_of_json),
        parentTitle: task.parent_id ? graph.byId.get(task.parent_id)?.task?.title : undefined,
        reviewedTitle: node.reviewedId ? graph.byId.get(node.reviewedId)?.task?.title : undefined,
      });
    }
    return map;
  }, [graph, t]);

  const measureEdges = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || compact) {
      setMeasured(prev => (prev.edges.length === 0 ? prev : { width: 0, height: 0, edges: [] }));
      return;
    }
    const canvasRect = canvas.getBoundingClientRect();
    const boxes = new Map<string, NodeBox>();
    const boxesByDepth = new Map<number, NodeBox[]>();
    const colBounds = new Map<number, { left: number; right: number }>();

    for (const el of canvas.querySelectorAll<HTMLElement>('[data-node-id]')) {
      const id = el.dataset.nodeId;
      if (!id) continue;
      const node = graph.byId.get(id);
      if (!node) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const left = r.left - canvasRect.left;
      const right = r.right - canvasRect.left;
      const top = r.top - canvasRect.top;
      const bottom = r.bottom - canvasRect.top;
      const box: NodeBox = { id: node.id, depth: node.depth, left, right, top, bottom, cy: (top + bottom) / 2 };
      boxes.set(node.id, box);
      const depthBucket = boxesByDepth.get(node.depth);
      if (depthBucket) depthBucket.push(box);
      else boxesByDepth.set(node.depth, [box]);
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
      const settled = !running && !edge.review && (tone === 'success' || tone === 'ended');
      const path = routeOrthogonalEdge(fromBox, toBox, allBoxes, colBounds, boxesByDepth);
      routed.push({
        edge,
        d: path.d,
        x1: fromBox.right,
        y1: fromBox.cy,
        x2: toBox.left,
        y2: toBox.cy,
        tone,
        running,
        settled,
      });
    }
    const nextWidth = Math.max(canvas.scrollWidth, Math.ceil(canvasRect.width));
    const nextHeight = Math.max(canvas.scrollHeight, Math.ceil(canvasRect.height));
    setMeasured(prev => (
      sameMeasuredEdges(prev, nextWidth, nextHeight, routed)
        ? prev
        : { width: nextWidth, height: nextHeight, edges: routed }
    ));
  }, [compact, graph]);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        const next = Math.round(entry.contentRect.width);
        setWidth(prev => (prev === next ? prev : next));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    measureEdges();
    const canvas = canvasRef.current;
    if (!canvas || compact || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureEdges();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(canvas);
    // Avoid attaching hundreds of per-card observers on large graphs; canvas resize covers grid reflows.
    if (graph.nodes.length <= 120) {
      for (const el of canvas.querySelectorAll<HTMLElement>('[data-node-id]')) observer.observe(el);
    }
    let activeFonts = true;
    document.fonts?.ready.then(() => { if (activeFonts) measureEdges(); });
    return () => {
      activeFonts = false;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [compact, graph.nodes.length, measureEdges]);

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
    return {
      gridColumn: node.depth + 1,
      gridRow: `${node.rowStart} / span ${node.rowSpan}`,
      alignSelf: 'center',
    };
  }

  const orderedEdges = useMemo(() => {
    if (measured.edges.length === 0) return [];
    return measured.edges
      .map((item, idx) => {
        const isRelated = Boolean(related && related.has(item.edge.from) && related.has(item.edge.to));
        const muted = Boolean(related && !isRelated);
        return { item, idx, isRelated, muted, order: edgeLayerOrder(item, isRelated, muted) };
      })
      .sort((a, b) => (a.order - b.order) || (a.idx - b.idx));
  }, [measured.edges, related]);

  const canvasStyle: CSSProperties | undefined = compact
    ? undefined
    : ({
      '--graph-task-cols': String(Math.max(1, taskCols)),
      '--graph-owner-w': hasOwner ? '200px' : '0px',
      '--graph-gaps': String(Math.max(0, graph.columns - 1)),
    } as CSSProperties);

  return (
    <div
      ref={wrapRef}
      data-slot="dispatch-graph"
      data-layout={compact ? 'tree' : 'columns'}
      className="execution-graph min-h-0 min-w-0 flex-1 overflow-auto"
    >
      {!tasks.length && complete ? <V1Empty title={t('v1.work.emptyTitle')} className="m-auto" /> : null}
      {graph.nodes.length > 0 ? (
        <div
          ref={canvasRef}
          data-has-owner={hasOwner ? 'true' : 'false'}
          data-task-cols={taskCols}
          onPointerLeave={() => setHover(null)}
          className={compact ? 'grid gap-2 px-3 py-2.5' : 'graph-canvas'}
          style={canvasStyle}
        >
          {!compact && orderedEdges.length > 0 && (
            <svg
              aria-hidden="true"
              width={measured.width}
              height={measured.height}
              className="graph-edges"
            >
              {orderedEdges.map(({ item: { edge, d, x1, y1, x2, y2, tone, running, settled }, isRelated, muted }) => {
                const mutedAttr = muted || undefined;
                const relatedAttr = isRelated || undefined;
                const settledAttr = (settled && !isRelated) || undefined;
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
                      data-settled={settledAttr}
                      data-related={relatedAttr}
                      data-muted={mutedAttr}
                    />
                    <g className="graph-edge-pins" data-settled={settledAttr} data-related={relatedAttr} data-muted={mutedAttr}>
                      <circle cx={x1 + 1.5} cy={y1} r="3" fill="var(--surface-elevated)" stroke="currentColor" strokeWidth="1.6" />
                      <circle cx={x2 - 1.5} cy={y2} r="3" fill="currentColor" />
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
              'data-node-kind': node.batch ? 'batch' : node.task ? 'task' : 'owner',
              'data-depth': node.depth,
              'data-row-start': node.rowStart,
              'data-row-span': node.rowSpan,
              'data-related': related && related.has(chainId) || undefined,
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
              const stat = ownerStats.get(node.id);
              const ownerTone = stat?.tone ?? 'accent';
              const ownerMark = ownerTone === 'accent' ? 'var(--accent)' : `var(--state-${ownerTone}-mark)`;
              const ownerBorder = ownerTone === 'accent' ? 'var(--accent-border)' : cardBorderToken(ownerTone);
              return (
                <button
                  type="button"
                  key={node.id}
                  data-tone={ownerTone}
                  style={{
                    ...placement,
                    '--graph-mark': ownerMark,
                    '--graph-border': ownerBorder,
                  } as CSSProperties}
                  {...interaction}
                  aria-pressed={ownerSelection === node.id}
                  onClick={() => setOwnerSelection(ownerSelection === node.id ? null : node.id)}
                  className="graph-owner flex flex-col justify-center gap-1 px-3 py-2 text-left"
                >
                  <span className="graph-owner-head">
                    <Network className="size-3.5 shrink-0 text-[var(--graph-mark)]" aria-hidden="true" />
                    {stat && stat.count > 0 && (
                      <span className="truncate">{copy('graph.ownerTasks', { count: stat.count })}</span>
                    )}
                  </span>
                  <span className="graph-owner-title">{ownerName}</span>
                </button>
              );
            }

            const display = nodeDisplayById.get(node.id)!;
            const { execution, tone, parentTitle, reviewedTitle } = display;
            const elapsed = taskElapsed(task, now);

            return (
              <button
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
