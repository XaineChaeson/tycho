import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Task } from '@/lib/types';
import { useI18n } from '@/lib/i18n';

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

export function useTaskHierarchy(primary: readonly Task[], tasks: readonly Task[] = primary) {
  const [expanded, setExpanded] = useState(new Set<string>());
  const forest = useMemo(() => {
    const tree = taskForest(tasks);
    if (tasks === primary) return tree;
    const order = new Map(primary.map((task,index) => [task.id,index]));
    const roots: Task[] = [];
    // An active child of an archived parent stays visible; an archived child of an
    // active parent remains reachable from that parent's disclosure.
    function findRoots(task: Task) {
      if (order.has(task.id)) roots.push(task);
      else tree.children.get(task.id)?.forEach(findRoots);
    }
    tree.roots.forEach(findRoots);
    roots.sort((a,b) => order.get(a.id)! - order.get(b.id)!);
    return { ...tree, roots };
  }, [primary,tasks]);
  const { rows, depths } = useMemo(() => {
    const rows: Task[] = [];
    const depths = new Map<string, number>();
    function visit(task: Task, depth: number) {
      if (depths.has(task.id)) return;
      depths.set(task.id, depth);
      rows.push(task);
      if (expanded.has(task.id)) forest.children.get(task.id)?.forEach(child => visit(child, depth + 1));
    }
    forest.roots.forEach(task => visit(task, 0));
    return { rows, depths };
  }, [forest, expanded]);
  function toggle(id: string) {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  return { rows, depths, expanded, toggle, ...forest };
}

export function ChildToggle({ task, hierarchy }: { task: Task; hierarchy: ReturnType<typeof useTaskHierarchy> }) {
  const { t } = useI18n();
  if (!hierarchy.children.has(task.id)) return null;
  const open = hierarchy.expanded.has(task.id);
  const Icon = open ? ChevronDown : ChevronRight;
  return <button type="button" aria-expanded={open}
    aria-label={t(open ? 'w3b.work.collapse' : 'w3b.work.expand') + ' · ' + task.title}
    className="flex h-7 shrink-0 items-center gap-0.5 rounded px-1 text-xs tabular-nums hover:bg-[var(--bg-hover)]"
    onClick={() => hierarchy.toggle(task.id)}>
    <Icon aria-hidden="true" className="size-3.5" />{hierarchy.children.get(task.id)?.length}
  </button>;
}
