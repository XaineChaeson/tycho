// Completed resumable work stays in history and its last run stops the clock.
import { expect, test } from 'vitest';
import type { Task } from '@/lib/types';
import { taskElapsed, taskGroup } from '../task-presentation';

test('groups tasks by action and records elapsed time only from actual runs', () => {
  const task = { state: 'done', resumable: true, run_spans: [{
    state: 'ended', started_at: '2026-12-08T00:00:00Z', ended_at: '2026-12-08T00:00:08Z',
  }] } as unknown as Task;
  expect(taskGroup(task)).toBe('history');
  expect(taskGroup({ ...task, thread_pinned: true })).toBe('pinned');
  expect(taskGroup({ ...task, thread_pinned: true, state: 'ready' })).toBe('attention');
  expect(taskGroup({ ...task, thread_pinned: true, state: 'running' })).toBe('active');
  expect(taskElapsed(task, Date.parse('2026-12-09T01:00:00Z'))).toBe('8s');
  expect(taskElapsed({ ...task, run_spans: [] }, Date.now())).toBe('—');
});
