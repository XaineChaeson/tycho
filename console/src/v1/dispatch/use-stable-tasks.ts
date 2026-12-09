// Trigger.dev `useRunsLiveReload` non-jumping live list contract:
// - Already-visible tasks update in place (status, elapsed, latest step, assignment) without moving rows.
// - Newly arriving tasks while the user is reading/selecting buffer into `pendingNewIds` and surface
//   a subtle top pill ("N new tasks · Merge into list") instead of jumping rows or stealing focus.
// - Explicitly paged history rows (`appendedIds`) append cleanly at the tail without disturbing the
//   rendered prefix order or clearing `pendingNewIds`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Task } from '@/lib/types';

export interface StableTasksResult {
  visibleTasks: Task[];
  pendingNewCount: number;
  mergePendingNew: () => void;
}

export function useStableTasks(
  incoming: readonly Task[],
  filterKey: string,
  selectedTaskId: string | null,
  holdNewRows = true,
  appendedIds?: ReadonlySet<string>,
): StableTasksResult {
  const [orderedIds, setOrderedIds] = useState<string[] | null>(null);
  const [pendingNewIds, setPendingNewIds] = useState<string[]>([]);
  const lastFilterKeyRef = useRef(filterKey);

  // Reconcile filter/scope resets, incoming SSE/poll refreshes, and explicit pagination in one pass
  // so a filterKey change never races with stale `orderedIds` reconciliation.
  useEffect(() => {
    const incomingIds = incoming.map((task) => task.id);
    if (lastFilterKeyRef.current !== filterKey) {
      lastFilterKeyRef.current = filterKey;
      setOrderedIds(incomingIds);
      setPendingNewIds([]);
      return;
    }

    if (orderedIds === null) {
      if (incomingIds.length > 0) {
        setOrderedIds(incomingIds);
      }
      return;
    }

    const incomingSet = new Set(incomingIds);
    const knownSet = new Set(orderedIds);

    // If list was empty before, show incoming immediately without making the user click merge.
    if (orderedIds.length === 0) {
      if (incomingIds.length > 0) {
        setOrderedIds(incomingIds);
        setPendingNewIds([]);
      }
      return;
    }

    const brandNew = incomingIds.filter((id) => !knownSet.has(id));
    if (!holdNewRows && brandNew.length > 0) {
      setOrderedIds((prev) => {
        const base = (prev ?? []).filter((id) => incomingSet.has(id) || id === selectedTaskId);
        const existing = new Set(base);
        const fresh = incomingIds.filter((id) => !existing.has(id));
        return [...fresh, ...base];
      });
      setPendingNewIds([]);
      return;
    }

    const toAppend = appendedIds ? brandNew.filter((id) => appendedIds.has(id)) : [];
    const toHold = appendedIds ? brandNew.filter((id) => !appendedIds.has(id)) : brandNew;

    // Keep existing prefix order for already-seen rows; append newly paged rows at the tail.
    const pruned = orderedIds.filter((id) => incomingSet.has(id) || id === selectedTaskId);
    if (pruned.length !== orderedIds.length || toAppend.length > 0) {
      setOrderedIds([...pruned, ...toAppend]);
    }

    setPendingNewIds((prev) => {
      if (toHold.length === prev.length && toHold.every((id, idx) => id === prev[idx])) {
        return prev;
      }
      return toHold;
    });
  }, [filterKey, incoming, orderedIds, selectedTaskId, holdNewRows, appendedIds]);

  const mergePendingNew = useCallback(() => {
    setOrderedIds((prev) => {
      const incomingIds = incoming.map((task) => task.id);
      const existing = new Set(prev ?? []);
      const fresh = incomingIds.filter((id) => !existing.has(id));
      const kept = (prev ?? []).filter((id) => incoming.some((t) => t.id === id) || id === selectedTaskId);
      return [...fresh, ...kept];
    });
    setPendingNewIds([]);
  }, [incoming, selectedTaskId]);

  const visibleTasks = useMemo(() => {
    if (orderedIds === null) return [...incoming];
    const byId = new Map(incoming.map((task) => [task.id, task]));
    const out: Task[] = [];
    for (const id of orderedIds) {
      const task = byId.get(id);
      if (task) {
        out.push(task);
        byId.delete(id);
      }
    }
    return out;
  }, [incoming, orderedIds]);

  return {
    visibleTasks,
    pendingNewCount: pendingNewIds.length,
    mergePendingNew,
  };
}
