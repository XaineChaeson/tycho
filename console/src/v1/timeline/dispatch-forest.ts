import type { Task } from '@/lib/types';

type Edge = { from: string; to: string; review: boolean };
type Node = { id: string; task?: Task; reviewedId?: string; project?: string | null; lead?: string | null; depth: number; row: number };

function reviewedTask(task: Task): string | undefined {
  if (!task.review_of_json) return;
  try { return JSON.parse(task.review_of_json)?.task_id; } catch { return; }
}

export function dispatchForest(tasks: readonly Task[]) {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const byId = new Map<string, Node>();
  const children = new Map<string, Node[]>();
  const ids = new Set(tasks.map(t => t.id));
  const roots: Node[] = [];

  for (const task of tasks) {
    const review = reviewedTask(task);
    const node = { id:task.id, task, reviewedId:review, depth:0, row:0 };
    byId.set(task.id,node);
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
      const owner = {id:upstream, project:task.project_id, lead:task.lead_name, depth:0, row:0};
      byId.set(upstream, owner);
      roots.push(owner);
    }
    edges.push({from:upstream,to:task.id,review:!!source});
    if (source && parent && source !== parent) edges.push({from:parent,to:task.id,review:false});
    const siblings = children.get(upstream) ?? [];
    siblings.push(node);
    children.set(upstream,siblings);
  }

  // Read the dispatch chain first; independent historical leaves follow it.
  for (const siblings of children.values()) {
    siblings.sort((a,b) => Number(children.has(b.id)) - Number(children.has(a.id)));
  }
  let nextRow = 0;
  const seen = new Set<string>();
  function visit(node: Node, depth: number) {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    node.depth = depth;
    nodes.push(node);
    const descendants = children.get(node.id) ?? [];
    for (const child of descendants) visit(child,depth+1);
    node.row = descendants.length ? (descendants[0]!.row + descendants.at(-1)!.row) / 2 : nextRow++;
  }
  for (const root of roots) visit(root,0);

  // The review source determines the row. Its dispatcher can be on a deeper branch,
  // so both inputs must contribute to the final column before positioning descendants.
  const downstream = new Map<string, Node[]>();
  const remaining = new Map<string, number>();
  for (const edge of edges) {
    const targets = downstream.get(edge.from) ?? [];
    targets.push(byId.get(edge.to)!);
    downstream.set(edge.from, targets);
    remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
  }
  const ready = [...roots];
  for (const source of ready) {
    for (const target of downstream.get(source.id) ?? []) {
      target.depth = Math.max(target.depth, source.depth + 1);
      const pending = remaining.get(target.id)! - 1;
      remaining.set(target.id, pending);
      if (!pending) ready.push(target);
    }
  }
  return {nodes, edges, byId, rows:nextRow, columns:nodes.reduce((max,n) => Math.max(max,n.depth+1),0)};
}

export function relatedNodes(edges: readonly Edge[], id: string) {
  const related = new Set([id]);
  function walk(start: string, backwards: boolean) {
    const neighbors = new Map<string, string[]>();
    for (const edge of edges) {
      const source = backwards ? edge.to : edge.from;
      const targets = neighbors.get(source) ?? [];
      targets.push(backwards ? edge.from : edge.to);
      neighbors.set(source, targets);
    }
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const current = queue.pop()!;
      for (const next of neighbors.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        related.add(next);
        queue.push(next);
      }
    }
  }
  walk(id,true);
  walk(id,false);
  return related;
}
