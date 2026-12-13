import { useMemo, useState } from 'react';
import type { Task } from '@/lib/types';

export interface StableTasksResult {
  visibleTasks: Task[];
  pendingNewCount: number;
  mergePendingNew: () => void;
}

export function useStableTasks(
  incoming: readonly Task[],
  filterKey: string | null,
  selectedTaskId: string | null,
  holdNewRows = true,
  appendedIds?: ReadonlySet<string>,
): StableTasksResult {
  const byId = useMemo(() => new Map(incoming.map(task => [task.id, task])), [incoming]);
  const [order, setOrder] = useState(() => ({ filterKey, ids: [...byId.keys()] }));

  // Remember positions only. Even a selected row that vanishes and comes back
  // must read its data exclusively from the latest scoped response.
  const { next, pending } = useMemo(() => {
    if (order.filterKey !== filterKey || (!order.ids.length && byId.size)) {
      return { next: { filterKey, ids: [...byId.keys()] }, pending: [] };
    }
    const known = new Set(order.ids);
    const kept = order.ids.filter(id => byId.has(id) || id === selectedTaskId);
    const fresh: string[] = [];
    for (const id of byId.keys()) {
      if (known.has(id)) continue;
      if (holdNewRows && appendedIds?.has(id)) kept.push(id);
      else fresh.push(id);
    }
    // Explicit history belongs at the tail. Live arrivals wait only while
    // reading a nonempty list, never on the graph or timeline.
    // Overview and history can precede the first usable (possibly cached) listing.
    const hold = filterKey !== null && holdNewRows && kept.length > 0;
    const ids = hold ? kept : [...fresh, ...kept];
    const changed = ids.length !== order.ids.length || ids.some((id, i) => id !== order.ids[i]);
    return { next: changed ? { filterKey, ids } : order, pending: hold ? fresh : [] };
  }, [order, byId, filterKey, selectedTaskId, holdNewRows, appendedIds]);

  // Reconcile before children commit so a scope change cannot paint a partial tree.
  if (next !== order) setOrder(next);
  const visibleTasks = useMemo(() => {
    const rows: Task[] = [];
    for (const id of next.ids) {
      const task = byId.get(id);
      if (task) rows.push(task);
    }
    return rows;
  }, [next, byId]);

  return {
    visibleTasks,
    pendingNewCount: pending.length,
    mergePendingNew: () => setOrder({ filterKey, ids: [...pending, ...next.ids] }),
  };
}
