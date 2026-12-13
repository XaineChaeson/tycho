import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useI18n } from '@/lib/i18n';
import type { Task } from '@/lib/types';

export function useToggleSet() {
  const [ids, setIds] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  return [ids, toggle] as const;
}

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
  const [expanded, toggle] = useToggleSet();
  const forest = useMemo(() => {
    const tree = taskForest(tasks);
    if (tasks === primary) return tree;
    const order = new Map(primary.map((task, index) => [task.id, index]));
    const roots: Task[] = [];
    // An active child of an archived parent stays visible; an archived child of an
    // active parent remains reachable from that parent's disclosure.
    function findRoots(task: Task) {
      if (order.has(task.id)) roots.push(task);
      else tree.children.get(task.id)?.forEach(findRoots);
    }
    tree.roots.forEach(findRoots);
    roots.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    return { ...tree, roots };
  }, [primary, tasks]);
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
  return { rows, depths, expanded, toggle, ...forest };
}

export function ChildToggle({ task, hierarchy }: { task: Task; hierarchy: ReturnType<typeof useTaskHierarchy> }) {
  const { t } = useI18n();
  if (!hierarchy.children.has(task.id)) return null;
  const open = hierarchy.expanded.has(task.id);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={t(open ? 'w3b.work.collapse' : 'w3b.work.expand') + ' · ' + task.title}
      className="flex h-7 shrink-0 items-center gap-0.5 rounded px-1 text-xs tabular-nums hover:bg-[var(--bg-hover)]"
      onClick={() => hierarchy.toggle(task.id)}
    >
      <Icon aria-hidden="true" className="size-3.5" />{hierarchy.children.get(task.id)?.length}
    </button>
  );
}

// Flow-spacer virtualizer keeping sticky headers/labels, section landmarks, and dynamic row heights intact.
export function VirtualFlowRows<T>(props: {
  items: readonly T[];
  itemKey: (item: T) => string;
  scrollRef: RefObject<HTMLDivElement | null>;
  estimateSize: (index: number) => number;
  scrollMargin?: number;
  measureOffset?: boolean;
  overscan?: number;
  initialWidth?: number;
  rowClassName?: string;
  listClassName?: string;
  unwrap?: boolean;
  renderItem: (item: T) => ReactNode;
}) {
  const { items, itemKey, scrollRef, estimateSize, measureOffset = false, unwrap = false, renderItem } = props;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [measuredMargin, setMeasuredMargin] = useState(props.scrollMargin ?? 0);
  const useVirtual = items.length > 50;

  useLayoutEffect(() => {
    if (!useVirtual || !measureOffset || !wrapRef.current) return;
    const next = wrapRef.current.offsetTop;
    setMeasuredMargin((prev) => (prev === next ? prev : next));
  }, [useVirtual, measureOffset, items]);

  const effectiveMargin = measureOffset ? measuredMargin : (props.scrollMargin ?? 0);
  const virtualizer = useVirtualizer({
    count: useVirtual ? items.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    overscan: props.overscan ?? 10,
    scrollMargin: effectiveMargin,
    initialRect: { width: props.initialWidth ?? 960, height: 680 },
  });

  const virtualItems = useVirtual ? virtualizer.getVirtualItems() : [];
  const renderVirtualized = useVirtual && virtualItems.length > 0;
  const content = renderVirtualized ? (
    <>
      {virtualItems[0]!.start - effectiveMargin > 0 ? (
        <div aria-hidden="true" style={{ height: virtualItems[0]!.start - effectiveMargin }} />
      ) : null}
      {virtualItems.map((row) => (
        <div key={itemKey(items[row.index]!)} data-index={row.index} ref={virtualizer.measureElement} className={props.rowClassName}>
          {renderItem(items[row.index]!)}
        </div>
      ))}
      {virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]!.end - effectiveMargin) > 0 ? (
        <div aria-hidden="true" style={{ height: virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]!.end - effectiveMargin) }} />
      ) : null}
    </>
  ) : (
    items.map((item) => (unwrap ? renderItem(item) : <div key={itemKey(item)}>{renderItem(item)}</div>))
  );

  return unwrap ? content : <div ref={wrapRef} className={renderVirtualized ? undefined : props.listClassName}>{content}</div>;
}
