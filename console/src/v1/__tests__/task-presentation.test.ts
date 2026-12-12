// Completed resumable work stays in history and its last run stops the clock.
import { expect, test } from 'vitest';
import type { Task } from '@/lib/types';
import { orderedTasks, taskElapsed, taskGroup } from '../task-presentation';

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

test('scope precedes deduplication, first source wins ties, and each date is read once', () => {
  let dates = 0;
  const rows = Array.from({ length: 400 }, (_, i) => ({
    project_id: 'p',
    state: 'running',
    id: String(i),
    get updated_at() { dates++; return new Date((i % 5) * 1000).toISOString(); },
  } as Task));
  const other = { ...rows[0]!, project_id: 'other' };
  const duplicate = { ...rows[4]!, state: 'held' } as Task;
  const review = { ...rows[0]!, state: 'held', id: 'held' } as Task;
  dates = 0;
  const result = orderedTasks([[other], rows, [duplicate, review]], item => item.project_id === 'p');
  expect(result.map(item => item.id)).toEqual(['held', ...[4, 3, 2, 1, 0].flatMap(rem =>
    rows.filter((_, i) => i % 5 === rem).map(item => item.id))]);
  expect(result[1]).toBe(rows[4]);
  expect(result.find(item => item.id === '0')).toBe(rows[0]);
  expect(dates).toBe(rows.length);
});
