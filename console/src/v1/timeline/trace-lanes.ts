import type { Task } from '@/lib/types';
import { runSegments, type Interval } from './active-axis';

function cover(a: Interval | null, b: Interval): Interval {
  return a ? {start:Math.min(a.start,b.start), end:Math.max(a.end,b.end)} : {start:b.start, end:b.end};
}

export function traceLanes(tasks: readonly Task[], now: number) {
  const rows = tasks.map(task => {
    const spans = runSegments(task,now);
    let elapsedMs: number | null = null;
    let extent: Interval | null = null;
    for (const span of spans) {
      extent = cover(extent,span);
      if (span.phase !== 'queue') elapsedMs = (elapsedMs ?? 0) + span.end - span.start;
    }
    return {task, spans, elapsedMs, extent, bracket:null as Interval | null, sequence:null as number | null};
  });
  // Rank by the first observed dispatch, before clipping to the time window.
  const dispatched = rows.filter(row => row.extent)
    .sort((a,b) => a.extent!.start - b.extent!.start || a.task.id.localeCompare(b.task.id));
  dispatched.forEach((row,index) => { row.sequence = index + 1; });

  // Resolve each recorded parent once all its children have contributed their bounds.
  const byId = new Map(rows.map(row => [row.task.id,row]));
  const remaining = new Map<string,number>();
  for (const {task} of rows) {
    if (task.parent_id && byId.has(task.parent_id)) remaining.set(task.parent_id,(remaining.get(task.parent_id) ?? 0) + 1);
  }
  const leaves = rows.filter(row => !remaining.has(row.task.id));
  for (const row of leaves) {
    const parent = row.task.parent_id && byId.get(row.task.parent_id);
    if (!parent) continue;
    const bounds = row.bracket ?? row.extent;
    if (bounds) parent.bracket = cover(parent.bracket ?? parent.extent,bounds);
    const count = remaining.get(parent.task.id)! - 1;
    remaining.set(parent.task.id,count);
    if (!count) leaves.push(parent);
  }
  return rows;
}
