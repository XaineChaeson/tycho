// Prevents filter/scope changes from racing with stale `orderedIds` reconciliation:
// - Switching scope in non-holding views (Graph/Timeline) must never duplicate newly revealed tasks.
// - Switching scope in holding views (List) must reveal newly matched tasks immediately instead of buffering them as pending.
import { useLayoutEffect } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Task } from '@/lib/types';
import { useStableTasks, type StableTasksResult } from './use-stable-tasks.ts';

function task(id: string, state: Task['state'] = 'running'): Task {
  return {
    id,
    project_id: 'p1',
    title: `Task ${id}`,
    goal: '',
    state,
    revision: 1,
    created_at: '2026-04-20T00:00:00Z',
    updated_at: '2026-04-20T00:00:00Z',
  } as Task;
}

describe('useStableTasks', () => {
  it('does not duplicate newly revealed tasks when filterKey changes with holdNewRows=false', () => {
    const snapshots: StableTasksResult[] = [];
    function Harness({ incoming, filterKey }: { incoming: Task[]; filterKey: string }) {
      const result = useStableTasks(incoming, filterKey, null, false);
      snapshots.push(result);
      return <div data-ids={result.visibleTasks.map((item) => item.id).join(',')} />;
    }

    const openTasks = [task('t-open-1', 'running'), task('t-open-2', 'queued')];
    const recent48hTasks = [...openTasks, task('t-done-1', 'done'), task('t-done-2', 'done')];

    const view = render(<Harness incoming={openTasks} filterKey="open" />);
    expect(view.container.querySelector('[data-ids]')?.getAttribute('data-ids')).toBe('t-open-1,t-open-2');

    view.rerender(<Harness incoming={recent48hTasks} filterKey="48h" />);
    const finalIds = snapshots.at(-1)!.visibleTasks.map((item) => item.id);
    expect(finalIds).toEqual(['t-open-1', 't-open-2', 't-done-1', 't-done-2']);
    expect(new Set(finalIds).size).toBe(finalIds.length);
  });

  it('reveals newly matched tasks immediately when filterKey changes with holdNewRows=true', () => {
    const snapshots: StableTasksResult[] = [];
    function Harness({ incoming, filterKey }: { incoming: Task[]; filterKey: string }) {
      const result = useStableTasks(incoming, filterKey, null, true);
      snapshots.push(result);
      return <div data-ids={result.visibleTasks.map((item) => item.id).join(',')} data-pending={result.pendingNewCount} />;
    }

    const openTasks = [task('t-open-1', 'running')];
    const recent48hTasks = [...openTasks, task('t-done-1', 'done')];

    const view = render(<Harness incoming={openTasks} filterKey="open" />);
    expect(view.container.querySelector('[data-ids]')?.getAttribute('data-ids')).toBe('t-open-1');

    view.rerender(<Harness incoming={recent48hTasks} filterKey="48h" />);
    const latest = snapshots.at(-1)!;
    expect(latest.visibleTasks.map((item) => item.id)).toEqual(['t-open-1', 't-done-1']);
    expect(latest.pendingNewCount).toBe(0);

    // Also when switching between disjoint filter slices (e.g. changing agent/status filter),
    // the second slice must replace immediately rather than being stashed in pendingNewCount.
    view.rerender(<Harness incoming={[task('t-other-1', 'running')]} filterKey="agent-b" />);
    const switched = snapshots.at(-1)!;
    expect(switched.visibleTasks.map((item) => item.id)).toEqual(['t-other-1']);
    expect(switched.pendingNewCount).toBe(0);
  });

  it('still buffers live arriving tasks within the same filterKey when holdNewRows=true', () => {
    const snapshots: StableTasksResult[] = [];
    function Harness({ incoming, filterKey }: { incoming: Task[]; filterKey: string }) {
      const result = useStableTasks(incoming, filterKey, null, true);
      snapshots.push(result);
      return <div data-ids={result.visibleTasks.map((item) => item.id).join(',')} data-pending={result.pendingNewCount} />;
    }

    const initial = [task('t-1', 'running')];
    const withLiveArrival = [task('t-2', 'running'), ...initial];

    const view = render(<Harness incoming={initial} filterKey="open" />);
    view.rerender(<Harness incoming={withLiveArrival} filterKey="open" />);
    const latest = snapshots.at(-1)!;
    expect(latest.visibleTasks.map((item) => item.id)).toEqual(['t-1']);
    expect(latest.pendingNewCount).toBe(1);
  });
});

it('commits only the new filter and never paints the previous intersection or pending count', () => {
  const commits: string[][] = [];
  const { rerender } = renderHook(({ items, key }) => {
    const { visibleTasks, pendingNewCount } = useStableTasks(items, key, null);
    useLayoutEffect(() => {
      commits.push([String(pendingNewCount), ...visibleTasks.map(item => item.id)]);
    });
  }, { initialProps: { items: [task('a'), task('b')], key: 'open' } });
  rerender({ items: [task('c'), task('a'), task('b')], key: 'open' });
  commits.length = 0;
  rerender({ items: [task('b'), task('d')], key: 'other' });
  expect(commits).toEqual([['0', 'b', 'd']]);
});

it('keeps live order through reversed refresh, a missing selection, paging, merge and view switches', () => {
  const page = new Set(['history']);
  const { result, rerender } = renderHook(({ items, hold }) => useStableTasks(items, 'open', 'b', hold, page), {
    initialProps: { items: [task('a'), task('b'), task('c')], hold: true },
  });
  const ids = () => result.current.visibleTasks.map(item => item.id);
  const changed = task('a', 'held');
  rerender({ items: [task('new'), task('c'), changed, task('history')], hold: true });
  expect(ids()).toEqual(['a', 'c', 'history']);
  expect(result.current.visibleTasks[0]).toBe(changed);
  expect(result.current.pendingNewCount).toBe(1);
  rerender({ items: [task('newer'), task('history'), task('c'), task('b'), changed], hold: true });
  expect(ids()).toEqual(['a', 'b', 'c', 'history']);
  expect(result.current.pendingNewCount).toBe(1);
  act(() => result.current.mergePendingNew());
  expect(ids()).toEqual(['newer', 'a', 'b', 'c', 'history']);
  rerender({ items: [task('c'), task('next'), changed], hold: false });
  expect(ids()).toEqual(['next', 'a', 'c']);
  expect(result.current.pendingNewCount).toBe(0);
  rerender({ items: [], hold: true });
  expect(ids()).toEqual([]);
});

it('merges thousands of rows without rereading every prefix for every retained task', () => {
  let reads = 0;
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    ...task(String(i)),
    get id() { reads++; return String(i); },
  }));
  const { result, rerender } = renderHook(items => useStableTasks(items, 'open', null), { initialProps: rows });
  rerender([task('new'), ...rows.toReversed()]);
  reads = 0;
  act(() => result.current.mergePendingNew());
  expect(result.current.visibleTasks.map(item => item.id)).toEqual(['new', ...rows.map(item => item.id)]);
  expect(reads).toBeLessThan(20 * rows.length);
});

it('uses a cached snapshot immediately and releases even selected positions on a project switch', () => {
  const cached = [task('a'), task('b')];
  const { result, rerender } = renderHook(({ items, key }: { items: Task[]; key: string | null }) =>
    useStableTasks(items, key, 'a'), { initialProps: { items: cached, key: 'p1' as string | null } });
  rerender({ items: [task('c'), task('b', 'held')], key: 'p1' });
  expect(result.current.visibleTasks).toEqual([task('b', 'held')]);
  expect(result.current.pendingNewCount).toBe(1);
  rerender({ items: [task('b'), task('a')], key: 'p1' });
  expect(result.current.visibleTasks).toEqual(cached);
  rerender({ items: [task('history')], key: null });
  rerender({ items: [task('new'), task('history')], key: 'p2' });
  expect(result.current.visibleTasks).toEqual([task('new'), task('history')]);
  expect(result.current.pendingNewCount).toBe(0);
});

it('does not count a missing selected id or a newly appended history page as a retained readable row', () => {
  const history = new Set(['page']);
  const { result, rerender } = renderHook(items => useStableTasks(items, 'open', 'a', true, history), {
    initialProps: [task('a')],
  });
  const b = task('b');
  rerender([b, b, task('page')]);
  expect(result.current.visibleTasks).toEqual([b, task('page')]);
  expect(result.current.pendingNewCount).toBe(0);
  const returned = task('a', 'held');
  rerender([task('page'), returned, b, task('c')]);
  expect(result.current.visibleTasks).toEqual([b, returned, task('page')]);
  expect(result.current.visibleTasks[1]).toBe(returned);
  expect(result.current.pendingNewCount).toBe(1);
  rerender([task('c')]);
  expect(result.current.visibleTasks).toEqual([task('c')]);
  expect(result.current.pendingNewCount).toBe(0);
});
