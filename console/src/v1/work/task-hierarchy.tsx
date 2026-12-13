import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Task } from '@/lib/types';
import { taskGroup, taskGroupOrder } from '../task-presentation';

export function taskForest(tasks: readonly Task[]) {
  const ids = new Set(tasks.map(task => task.id));
  const children = new Map<string, Task[]>();
  const roots: Task[] = [];
  for (const task of tasks) {
    if (task.parent_id && ids.has(task.parent_id)) {
      const siblings = children.get(task.parent_id) ?? [];
      siblings.push(task);
      children.set(task.parent_id, siblings);
    } else roots.push(task);
  }
  return { roots, children };
}

export function useListClock(tasks: readonly Task[] | undefined) {
  const [now, setNow] = useState(0);
  const live = useMemo(() => tasks?.some(task => task.state === 'running' || task.state === 'stopping'), [tasks]);
  const started = useMemo(Date.now, [live]);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return Math.max(started, now);
}

export function useExpandedIds() {
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const toggle = useCallback((id: string) => {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);
  return [expanded, toggle] as const;
}

export function useTaskHierarchy(tasks: readonly Task[] | undefined) {
  const [expanded, toggle] = useExpandedIds();
  const forest = useMemo(() => {
    const groups: Record<ReturnType<typeof taskGroup>, Task[]> = {
      attention: [], active: [], pinned: [], history: [],
    };
    const tree = tasks ? taskForest(tasks) : { roots: [], children: new Map<string, Task[]>() };
    // Only roots move between groups. Child order follows the live list.
    for (const root of tree.roots) groups[taskGroup(root)].push(root);
    return { groups, children: tree.children };
  }, [tasks]);
  const { rows, depths } = useMemo(() => {
    const rows: Task[] = [];
    const depths = new Map<string, number>();
    function visit(task: Task, depth: number) {
      if (depths.has(task.id)) return;
      depths.set(task.id, depth);
      rows.push(task);
      if (expanded.has(task.id)) forest.children.get(task.id)?.forEach(child => visit(child, depth + 1));
    }
    for (const group of taskGroupOrder) forest.groups[group].forEach(task => visit(task, 0));
    return { rows, depths };
  }, [forest, expanded]);
  return { rows, depths, expanded, toggle, ...forest };
}
