import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, GitFork, Layers, Network } from 'lucide-react';
import { deriveTaskMicroProjection } from '../work/thread-lifecycle';
import { useWorkCopy } from '../work/work-copy';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { V1Empty, V1StatusGlyph } from '../primitives';
import { collectLineage, taskElapsed, taskExecutionLabel, summarizeOwners, taskOwnerKey } from '../task-presentation';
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
  const { t } = useI18n();
  const workCopy = useWorkCopy();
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

  const ownerStats = useMemo(() => summarizeOwners(tasks), [tasks]);

  const nodeDisplayById = useMemo(() => {
    const pendingLabel = t('proj.graph.actorPending');
    const map = new Map<string, {
      execution: string; stage: string; tone: string; owner: string | null; running: boolean;
      parentTitle?: string; reviewedTitle?: string; membership?: string;
    }>();
    for (const node of graph.nodes) {
      if (!node.task) continue;
      const { task } = node;
      const micro = deriveTaskMicroProjection(task, workCopy, now);
      const parent = graph.byId.get(node.parentId ?? '')?.task;
      const source = graph.byId.get(node.sourceId ?? '')?.task;
      const upstream = source ?? parent;
      const key = taskOwnerKey(task);
      const showOwner = upstream ? taskOwnerKey(upstream) !== key : !!(task.parent_id || task.review_of_json);
      const membership = showOwner ? [
        scope === 'global' && agentById.get(task.project_id ?? '')?.name,
        task.lead_id ? task.lead_name || workCopy('wait.unknownOwner') : t('v1.work.memberMain'),
        !graph.byId.has(key) && copy('graph.ownerTasks', { count: ownerStats.get(key)!.count }),
      ].filter(Boolean).join(' · ') : undefined;
      map.set(node.id, {
        membership, stage: micro.stage, tone: micro.tone,
        owner: micro.unblocked || micro.tone === 'running' && !micro.appointment && task.state !== 'ready'
          ? null : micro.appointment?.time ?? micro.owner,
        running: task.state === 'running' || task.state === 'stopping',
        execution: taskExecutionLabel(task) || (task.latest_run || task.run_spans?.length ? '—' : pendingLabel),
        parentTitle: parent?.title, reviewedTitle: source?.title,
      });
    }
    return map;
  }, [graph, t, copy, workCopy, scope, agentById, ownerStats, now]);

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
      const display = nodeDisplayById.get(edge.to);
      const tone = display?.tone ?? targetNode?.batch?.summary.tone ?? 'ended';
      const running = display?.running ?? Boolean(targetNode?.batch?.summary.running);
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
  }, [compact, graph, nodeDisplayById]);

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

  function activity(stat: { running: number; verifying: number; held: number }) {
    return [
      stat.verifying && copy('graph.batchVerify', { count: stat.verifying }),
      stat.running && copy('graph.batchRunning', { count: stat.running }),
      stat.held && copy('graph.batchHeld', { count: stat.held }),
    ].filter(Boolean).join(' · ');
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
              const { parentId, merge, directCount, expanded, summary } = node.batch;
              const { tone, done, other } = summary;
              const title = expanded
                ? copy(merge ? 'graph.batchCollapseMerge' : 'graph.batchCollapse', { count: directCount })
                : copy(merge ? 'graph.batchMergeTitle' : 'graph.batchTitle', { count: directCount });
              const meta = [activity(summary), done && copy('graph.batchDone', { count: done }),
                other && copy('graph.batchOther', { count: other })].filter(Boolean).join(' · ');
              return (
                <button
                  type="button"
                  key={'batch:' + parentId}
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
                    <span className="min-w-0 wrap-anywhere">{meta}</span>
                    {expanded
                      ? <ChevronDown className="ms-auto size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />
                      : <ChevronRight className="ms-auto size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />}
                  </span>
                  <span className="graph-node-title">{title}</span>
                  {!expanded && (
                    <span className="graph-node-meta">{copy('graph.batchExpandHint', { count: summary.count })}</span>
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
              const ownerTone = stat && (stat.running || stat.verifying || stat.held) ? stat.tone : 'accent';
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
                  {stat && activity(stat) && <span className="graph-owner-head">{activity(stat)}</span>}
                </button>
              );
            }

            const display = nodeDisplayById.get(node.id)!;
            const { execution, tone, stage, owner, membership, parentTitle, reviewedTitle } = display;
            const detail = [membership, task.state === 'queued' && task.machine_id && taskExecutionLabel(task),
              owner,
            ].filter(Boolean).join(' · ');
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
                title={[task.title, detail, execution, elapsed].filter(Boolean).join(' · ')}
                aria-current={task.id === selected || undefined}
                onClick={() => { setOwnerSelection(null); onSelectTask(task.id); }}
                className="graph-node flex flex-col justify-center gap-1 px-3 py-2 text-left"
              >
                <span className="graph-node-status text-[var(--graph-ink)]">
                  <V1StatusGlyph state={task.state} className="size-3.5 shrink-0 text-[var(--graph-ink)]" />
                  {task.review_of_json && <GitFork className="size-3 shrink-0" aria-label={t('w3b.work.review')} />}
                  <span className="truncate">{stage}</span>
                  {elapsed !== '—' && <span className="ms-auto shrink-0 text-[var(--fg-tertiary)] tabular-nums">{elapsed}</span>}
                </span>
                <span className="graph-node-title">{task.title}</span>
                {detail && <span className="graph-node-meta graph-context">{detail}</span>}
                {task.parent_id && !parentTitle && !node.reviewedId && (
                  <span className="graph-node-meta">{t('proj.graph.dispatchParentOutside')}</span>
                )}
                {node.reviewedId && (compact || !reviewedTitle || (task.parent_id && !parentTitle)) && (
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
