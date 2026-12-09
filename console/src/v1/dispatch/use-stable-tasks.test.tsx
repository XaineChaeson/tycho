// Prevents filter/scope changes from racing with stale `orderedIds` reconciliation:
// - Switching scope in non-holding views (Graph/Timeline) must never duplicate newly revealed tasks.
// - Switching scope in holding views (List) must reveal newly matched tasks immediately instead of buffering them as pending.
import { render } from '@testing-library/react';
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
