import { isTerminalTaskState } from '@shared/task-semantics.ts';
import type { Task } from '@/lib/types';

export const BATCH_COLLAPSE_THRESHOLD = 8;

export interface BatchInfo {
  parentId: string;
  tasks: Task[];
  expanded: boolean;
}

export interface ForestEdge {
  from: string;
  to: string;
  review: boolean;
}

export interface ForestNode {
  id: string;
  task?: Task;
  batch?: BatchInfo;
  reviewedId?: string;
  project?: string | null;
  lead?: string | null;
  depth: number;
  row: number;
  rowStart: number;
  rowSpan: number;
}

export interface DispatchForestOptions {
  expandedBatches?: ReadonlySet<string>;
  selectedTaskId?: string | null;
}

export interface NodeBox {
  id: string;
  depth: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  cy: number;
}

export interface RoutedEdge {
  d: string;
  points: [number, number][];
}

function reviewedTask(task: Task): string | undefined {
  if (!task.review_of_json) return;
  try { return JSON.parse(task.review_of_json)?.task_id; } catch { return; }
}

function hasSubtreeTarget(
  children: ReadonlyMap<string, ForestNode[]>,
  startNodes: readonly ForestNode[],
  targetId: string,
): boolean {
  const stack = [...startNodes];
  const visited = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.id === targetId) return true;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    for (const next of children.get(cur.id) ?? []) stack.push(next);
  }
  return false;
}

function collectSubtreeIds(
  children: ReadonlyMap<string, ForestNode[]>,
  startNodes: readonly ForestNode[],
): Set<string> {
  const hidden = new Set<string>();
  const stack = [...startNodes];
  while (stack.length) {
    const cur = stack.pop()!;
    if (hidden.has(cur.id)) continue;
    hidden.add(cur.id);
    for (const next of children.get(cur.id) ?? []) stack.push(next);
  }
  return hidden;
}

export function dispatchForest(tasks: readonly Task[], options?: DispatchForestOptions) {
  const nodes: ForestNode[] = [];
  let edges: ForestEdge[] = [];
  const byId = new Map<string, ForestNode>();
  const children = new Map<string, ForestNode[]>();
  const ids = new Set(tasks.map(t => t.id));
  const roots: ForestNode[] = [];

  for (const task of tasks) {
    const review = reviewedTask(task);
    const node: ForestNode = { id: task.id, task, reviewedId: review, depth: 0, row: 0, rowStart: 1, rowSpan: 1 };
    byId.set(task.id, node);
    const source = review && ids.has(review) && review !== task.id ? review : undefined;
    const parent = task.parent_id && ids.has(task.parent_id) && task.parent_id !== task.id ? task.parent_id : undefined;
    if (!source && !parent && (task.parent_id || task.review_of_json || !task.project_id)) {
      // A filter or history cursor can hide the actual parent. Preserve the fragment
      // without drawing an invented dispatch from the project owner.
      roots.push(node);
      continue;
    }
    const upstream = source ?? parent ?? `owner:${task.project_id ?? ''}:${task.lead_id ?? ''}`;
    if (!source && !parent && !byId.has(upstream)) {
      const owner: ForestNode = { id: upstream, project: task.project_id, lead: task.lead_name, depth: 0, row: 0, rowStart: 1, rowSpan: 1 };
      byId.set(upstream, owner);
      roots.push(owner);
    }
    edges.push({ from: upstream, to: task.id, review: !!source });
    if (source && parent && source !== parent) edges.push({ from: parent, to: task.id, review: false });
    const siblings = children.get(upstream) ?? [];
    siblings.push(node);
    children.set(upstream, siblings);
  }

  // Collapse >= 8 direct subtasks of a task parent into a single expandable batch summary node.
  const expandedBatches = options?.expandedBatches;
  const selectedTaskId = options?.selectedTaskId ?? null;
  const hiddenIds = new Set<string>();
  const collapseControls: { control: ForestNode; parent: ForestNode }[] = [];

  for (const [parentId, directChildren] of [...children.entries()]) {
    const parentNode = byId.get(parentId);
    if (!parentNode?.task) continue;
    if (directChildren.length < BATCH_COLLAPSE_THRESHOLD) continue;
    if (hiddenIds.has(parentId)) continue;

    const batchTasks = directChildren.map(child => child.task!).filter(Boolean);
    const isExpanded = Boolean(
      expandedBatches?.has(parentId)
      || (selectedTaskId && hasSubtreeTarget(children, directChildren, selectedTaskId)),
    );

    if (!isExpanded) {
      const subtree = collectSubtreeIds(children, directChildren);
      for (const id of subtree) {
        hiddenIds.add(id);
        byId.delete(id);
      }
      const batchId = `batch:${parentId}`;
      const batchNode: ForestNode = {
        id: batchId,
        batch: { parentId, tasks: batchTasks, expanded: false },
        depth: 0,
        row: 0,
        rowStart: 1,
        rowSpan: 1,
      };
      byId.set(batchId, batchNode);
      children.set(parentId, [batchNode]);
      edges.push({ from: parentId, to: batchId, review: false });
    } else {
      const collapseId = `batch-collapse:${parentId}`;
      const collapseNode: ForestNode = {
        id: collapseId,
        batch: { parentId, tasks: batchTasks, expanded: true },
        depth: 0,
        row: 0,
        rowStart: 1,
        rowSpan: 1,
      };
      byId.set(collapseId, collapseNode);
      children.set(parentId, [collapseNode, ...directChildren]);
      collapseControls.push({ control: collapseNode, parent: parentNode });
    }
  }

  if (hiddenIds.size > 0) {
    edges = edges.filter(edge => !hiddenIds.has(edge.from) && !hiddenIds.has(edge.to));
  }

  // Keep active work at the top of each sibling group; within each tier, read dispatch chains before standalone leaves.
  const siblingRank = (node: ForestNode): number => {
    if (node.batch?.expanded) return -2;
    if (node.task && !isTerminalTaskState(node.task.state)) return 0;
    return 1;
  };
  for (const siblings of children.values()) {
    siblings.sort((a, b) => {
      const tierDiff = siblingRank(a) - siblingRank(b);
      if (tierDiff !== 0) return tierDiff;
      return Number(children.has(b.id)) - Number(children.has(a.id));
    });
  }

  let nextRow = 0;
  const seen = new Set<string>();
  const subtreeBounds = new Map<string, { start: number; end: number }>();
  function visit(node: ForestNode, depth: number): boolean {
    if (seen.has(node.id) || hiddenIds.has(node.id)) return false;
    seen.add(node.id);
    node.depth = depth;
    nodes.push(node);
    const descendants = children.get(node.id) ?? [];
    const placed: ForestNode[] = [];
    for (const child of descendants) {
      if (visit(child, depth + 1)) placed.push(child);
    }
    if (placed.length > 0) {
      const bounds = placed.map(c => subtreeBounds.get(c.id)!);
      const fullStart = Math.min(...bounds.map(b => b.start));
      const fullEnd = Math.max(...bounds.map(b => b.end));
      subtreeBounds.set(node.id, { start: fullStart, end: fullEnd });
      // Align a parent with its actual task/batch children (excluding the synthetic expanded collapse bar)
      // so the parent aligns flush with its first real child rather than drifting above it.
      const realPlaced = placed.filter(c => !c.batch?.expanded);
      const anchorNodes = realPlaced.length > 0 ? realPlaced : placed;
      const anchorBounds = anchorNodes.map(c => subtreeBounds.get(c.id)!);
      const minStart = Math.min(...anchorBounds.map(b => b.start));
      const maxEnd = Math.max(...anchorBounds.map(b => b.end));
      node.rowStart = minStart;
      node.rowSpan = Math.max(1, maxEnd - minStart + 1);
      node.row = (anchorNodes[0]!.row + anchorNodes.at(-1)!.row) / 2;
    } else {
      const r = nextRow++;
      node.row = r;
      node.rowStart = r + 1;
      node.rowSpan = 1;
      subtreeBounds.set(node.id, { start: r + 1, end: r + 1 });
    }
    return true;
  }
  for (const root of roots) visit(root, 0);

  // The review source determines the row. Its dispatcher can be on a deeper branch,
  // so both inputs must contribute to the final column before positioning descendants.
  const links = causalIndex(byId);
  const remaining = new Map<string, number>();
  for (const edge of edges) {
    if (!links.add(edge.from, edge.to)) continue;
    remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
  }
  const ready = roots.filter(root => !hiddenIds.has(root.id));
  for (const source of ready) {
    for (const id of links.downstream.get(source.id) ?? []) {
      const target = byId.get(id)!;
      target.depth = Math.max(target.depth, source.depth + 1);
      const pending = remaining.get(target.id)! - 1;
      remaining.set(target.id, pending);
      if (!pending) ready.push(target);
    }
  }
  // Keep expanded batch collapse headers aligned with their children's column after topological depth bumps.
  for (const { control, parent } of collapseControls) {
    control.depth = parent.depth + 1;
  }

  return { nodes, edges, byId, links, rows: nextRow, columns: nodes.reduce((max, n) => Math.max(max, n.depth + 1), 0) };
}

// Index only what this projection can show. Walk each direction separately:
// crossing from an ancestor back down would highlight unrelated siblings.
export function causalIndex(visible: { has(id: string): boolean }) {
  const upstream = new Map<string, string[]>();
  const downstream = new Map<string, string[]>();
  function append(map: Map<string, string[]>, id: string, neighbor: string) {
    const list = map.get(id);
    if (list) list.push(neighbor);
    else map.set(id, [neighbor]);
  }
  function add(from: string, to: string) {
    if (!visible.has(from) || !visible.has(to) || from === to) return false;
    append(upstream, to, from);
    append(downstream, from, to);
    return true;
  }
  function related(id: string | null) {
    if (!id || !visible.has(id)) return null;
    const result = new Set([id]);
    for (const neighbors of [upstream, downstream]) {
      const seen = new Set([id]);
      for (const current of seen) {
        for (const next of neighbors.get(current) ?? []) {
          seen.add(next);
          result.add(next);
        }
      }
    }
    return result;
  }
  return { add, downstream, related };
}

function simplifyOrthogonal(points: readonly [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const pt of points) {
    const prev = out.at(-1);
    if (prev && Math.abs(prev[0] - pt[0]) < 0.25 && Math.abs(prev[1] - pt[1]) < 0.25) continue;
    if (out.length >= 2) {
      const a = out[out.length - 2]!;
      const b = out[out.length - 1]!;
      const sameX = Math.abs(a[0] - b[0]) < 0.25 && Math.abs(b[0] - pt[0]) < 0.25;
      const sameY = Math.abs(a[1] - b[1]) < 0.25 && Math.abs(b[1] - pt[1]) < 0.25;
      if (sameX || sameY) {
        out[out.length - 1] = pt;
        continue;
      }
    }
    out.push(pt);
  }
  return out;
}

function roundedOrthogonalPath(rawPoints: readonly [number, number][], maxRadius = 8): RoutedEdge {
  const points = simplifyOrthogonal(rawPoints);
  if (points.length === 0) return { d: '', points: [] };
  if (points.length === 1) return { d: `M${points[0]![0]} ${points[0]![1]}`, points };
  const parts: string[] = [`M${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)}`];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const next = points[i + 1]!;
    const dx1 = cur[0] - prev[0];
    const dy1 = cur[1] - prev[1];
    const len1 = Math.hypot(dx1, dy1);
    const dx2 = next[0] - cur[0];
    const dy2 = next[1] - cur[1];
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(maxRadius, len1 / 2, len2 / 2);
    if (r < 0.5) {
      parts.push(`L${cur[0].toFixed(1)} ${cur[1].toFixed(1)}`);
    } else {
      const inX = cur[0] - (dx1 / len1) * r;
      const inY = cur[1] - (dy1 / len1) * r;
      const outX = cur[0] + (dx2 / len2) * r;
      const outY = cur[1] + (dy2 / len2) * r;
      parts.push(`L${inX.toFixed(1)} ${inY.toFixed(1)} Q${cur[0].toFixed(1)} ${cur[1].toFixed(1)} ${outX.toFixed(1)} ${outY.toFixed(1)}`);
    }
  }
  const end = points.at(-1)!;
  parts.push(`L${end[0].toFixed(1)} ${end[1].toFixed(1)}`);
  return { d: parts.join(' '), points };
}

function findClearAisle(
  fromY: number,
  toY: number,
  obstacles: readonly NodeBox[],
): number {
  if (obstacles.length === 0) return toY;
  const sorted = [...obstacles].sort((a, b) => a.top - b.top);
  const merged: { top: number; bottom: number }[] = [];
  for (const box of sorted) {
    const last = merged.at(-1);
    if (last && box.top <= last.bottom + 2) {
      last.bottom = Math.max(last.bottom, box.bottom);
    } else {
      merged.push({ top: box.top, bottom: box.bottom });
    }
  }
  const clearance = 3;
  const isClear = (y: number) => merged.every(obs => y <= obs.top - clearance || y >= obs.bottom + clearance);
  const candidates: number[] = [toY, fromY];
  for (let i = 0; i < merged.length - 1; i++) {
    const gapTop = merged[i]!.bottom;
    const gapBottom = merged[i + 1]!.top;
    if (gapBottom - gapTop >= clearance * 2) {
      candidates.push((gapTop + gapBottom) / 2);
    }
  }
  candidates.push(merged[0]!.top - 10, merged.at(-1)!.bottom + 10);
  const target = (fromY + toY) / 2;
  const valid = candidates.filter(isClear);
  if (valid.length === 0) return merged.at(-1)!.bottom + 10;
  valid.sort((a, b) => Math.abs(a - target) - Math.abs(b - target));
  return valid[0]!;
}

// Compute a rounded orthogonal connector routed strictly inside column-gap corridors and free row aisles.
export function routeOrthogonalEdge(
  fromBox: NodeBox,
  toBox: NodeBox,
  allBoxes: readonly NodeBox[],
  colBounds: ReadonlyMap<number, { left: number; right: number }>,
): RoutedEdge {
  const x1 = fromBox.right;
  const y1 = fromBox.cy;
  const x2 = toBox.left;
  const y2 = toBox.cy;

  if (toBox.depth <= fromBox.depth + 1) {
    const gapLeft = colBounds.get(fromBox.depth)?.right ?? x1;
    const gapRight = colBounds.get(toBox.depth)?.left ?? x2;
    const midX = (gapLeft + gapRight) / 2;
    const radius = Math.max(0, Math.min(12, (gapRight - gapLeft) / 3));
    if (Math.abs(y2 - y1) < 0.5) {
      return roundedOrthogonalPath([[x1, y1], [x2, y2]], radius);
    }
    return roundedOrthogonalPath([[x1, y1], [midX, y1], [midX, y2], [x2, y2]], radius);
  }

  const gap1Left = colBounds.get(fromBox.depth)?.right ?? x1;
  const gap1Right = colBounds.get(fromBox.depth + 1)?.left ?? (x1 + 48);
  const gap1X = (gap1Left + gap1Right) / 2;
  const gap2Left = colBounds.get(toBox.depth - 1)?.right ?? (x2 - 48);
  const gap2Right = colBounds.get(toBox.depth)?.left ?? x2;
  const gap2X = (gap2Left + gap2Right) / 2;
  const radius = Math.max(0, Math.min(12, (gap1Right - gap1Left) / 3, (gap2Right - gap2Left) / 3));

  const obstacles = allBoxes.filter(
    box => box.id !== fromBox.id && box.id !== toBox.id && box.depth > fromBox.depth && box.depth < toBox.depth,
  );
  const aisleY = findClearAisle(y1, y2, obstacles);
  return roundedOrthogonalPath(
    [[x1, y1], [gap1X, y1], [gap1X, aisleY], [gap2X, aisleY], [gap2X, y2], [x2, y2]],
    radius,
  );
}
