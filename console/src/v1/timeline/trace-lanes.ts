import type { Task } from '@/lib/types';
import { runSegments, type Interval, type Segment } from './active-axis';

export interface TraceLane {
  task: Task;
  spans: Segment[];
  elapsedMs: number | null;
  extent: Interval | null;
  bracket: Interval | null;
  sequence: number | null;
  parentId: string | null;
  reviewedId: string | null;
  parentStartMs: number | null;
  depth: number;
  hasChildren: boolean;
}

export interface OrderedTraceLane extends TraceLane {
  displayDepth: number;
}

function cover(a: Interval | null, b: Interval): Interval {
  return a ? { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) } : { start: b.start, end: b.end };
}

function parseReviewedTaskId(task: Task): string | null {
  if (!task.review_of_json) return null;
  try {
    const id = JSON.parse(task.review_of_json)?.task_id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export function traceLanes(tasks: readonly Task[], now: number): TraceLane[] {
  const rows: TraceLane[] = tasks.map(task => {
    const spans = runSegments(task, now);
    let elapsedMs: number | null = null;
    let extent: Interval | null = null;
    for (const span of spans) {
      extent = cover(extent, span);
      if (span.phase !== 'queue') elapsedMs = (elapsedMs ?? 0) + span.end - span.start;
    }
    return {
      task,
      spans,
      elapsedMs,
      extent,
      bracket: null,
      sequence: null,
      parentId: null,
      reviewedId: null,
      parentStartMs: null,
      depth: 0,
      hasChildren: false,
    };
  });

  // Rank by the first observed dispatch, before clipping to the time window.
  const dispatched = rows.filter(row => row.extent)
    .sort((a, b) => a.extent!.start - b.extent!.start || a.task.id.localeCompare(b.task.id));
  dispatched.forEach((row, index) => { row.sequence = index + 1; });

  // Resolve parent/review links and compute each parent's full subtree span once all children contribute.
  const byId = new Map(rows.map(row => [row.task.id, row]));
  const remaining = new Map<string, number>();
  for (const row of rows) {
    const { task } = row;
    if (task.parent_id && task.parent_id !== task.id && byId.has(task.parent_id)) {
      row.parentId = task.parent_id;
      remaining.set(task.parent_id, (remaining.get(task.parent_id) ?? 0) + 1);
      byId.get(task.parent_id)!.hasChildren = true;
    }
    const rev = parseReviewedTaskId(task);
    if (rev && rev !== task.id && byId.has(rev)) {
      row.reviewedId = rev;
    }
  }

  const leaves = rows.filter(row => !remaining.has(row.task.id));
  for (const row of leaves) {
    const parent = row.parentId ? byId.get(row.parentId) : undefined;
    if (!parent) continue;
    const bounds = row.bracket ?? row.extent;
    if (bounds) parent.bracket = cover(parent.bracket ?? parent.extent, bounds);
    const count = remaining.get(parent.task.id)! - 1;
    remaining.set(parent.task.id, count);
    if (!count) leaves.push(parent);
  }

  // Compute hierarchy depth and parent dispatch start for causality lead-ins (cycle-safe).
  const depthCache = new Map<string, number>();
  function resolveDepth(row: TraceLane, trail: Set<string>): number {
    const cached = depthCache.get(row.task.id);
    if (cached !== undefined) return cached;
    if (!row.parentId || trail.has(row.task.id)) return 0;
    const parent = byId.get(row.parentId);
    if (!parent) return 0;
    trail.add(row.task.id);
    const d = resolveDepth(parent, trail) + 1;
    trail.delete(row.task.id);
    depthCache.set(row.task.id, d);
    return d;
  }

  for (const row of rows) {
    row.depth = resolveDepth(row, new Set());
    if (row.parentId) {
      const parent = byId.get(row.parentId);
      row.parentStartMs = parent?.extent?.start ?? parent?.bracket?.start ?? null;
    }
  }

  return rows;
}

function laneOrderStart(lane: TraceLane): number {
  return lane.bracket?.start ?? lane.spans[0]?.start ?? lane.extent?.start ?? Infinity;
}

// Group visible child lanes directly beneath their visible parent while sorting each sibling tier
// chronologically so the timeline reads top-left to bottom-right like a classic Gantt waterfall.
export function orderTraceLanes(visibleLanes: readonly TraceLane[]): OrderedTraceLane[] {
  const byId = new Map(visibleLanes.map(lane => [lane.task.id, lane]));
  const childrenByParent = new Map<string, TraceLane[]>();
  const roots: TraceLane[] = [];

  for (const lane of visibleLanes) {
    if (lane.parentId && byId.has(lane.parentId)) {
      const bucket = childrenByParent.get(lane.parentId);
      if (bucket) bucket.push(lane);
      else childrenByParent.set(lane.parentId, [lane]);
    } else {
      roots.push(lane);
    }
  }

  const compare = (a: TraceLane, b: TraceLane) => {
    const startDiff = laneOrderStart(a) - laneOrderStart(b);
    if (startDiff !== 0) return startDiff;
    const ownDiff = (a.spans[0]?.start ?? a.extent?.start ?? Infinity) - (b.spans[0]?.start ?? b.extent?.start ?? Infinity);
    if (ownDiff !== 0) return ownDiff;
    return (a.sequence ?? Infinity) - (b.sequence ?? Infinity);
  };

  roots.sort(compare);
  for (const list of childrenByParent.values()) list.sort(compare);

  const ordered: OrderedTraceLane[] = [];
  const seen = new Set<string>();
  function walk(lane: TraceLane, displayDepth: number) {
    if (seen.has(lane.task.id)) return;
    seen.add(lane.task.id);
    ordered.push({ ...lane, displayDepth });
    for (const child of childrenByParent.get(lane.task.id) ?? []) {
      walk(child, displayDepth + 1);
    }
  }
  for (const root of roots) walk(root, 0);
  // Guard against disconnected cycles so no visible lane is ever dropped.
  for (const lane of visibleLanes) walk(lane, 0);
  return ordered;
}

// Collect the full upstream + downstream causal lineage (parent chains + review links) for hover highlight.
export function traceLineage(lanes: readonly TraceLane[], targetId: string | null): Set<string> | null {
  if (!targetId) return null;
  const byId = new Map(lanes.map(lane => [lane.task.id, lane]));
  if (!byId.has(targetId)) return null;

  const upstream = new Map<string, string[]>();
  const downstream = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    if (!byId.has(from) || !byId.has(to) || from === to) return;
    const d = downstream.get(from);
    if (d) d.push(to);
    else downstream.set(from, [to]);
    const u = upstream.get(to);
    if (u) u.push(from);
    else upstream.set(to, [from]);
  };

  for (const lane of lanes) {
    if (lane.parentId) link(lane.parentId, lane.task.id);
    if (lane.reviewedId) link(lane.reviewedId, lane.task.id);
  }

  const keep = new Set<string>([targetId]);
  for (const adj of [upstream, downstream]) {
    const seen = new Set<string>([targetId]);
    const stack = [targetId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const next of adj.get(cur) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        keep.add(next);
        stack.push(next);
      }
    }
  }
  return keep;
}
