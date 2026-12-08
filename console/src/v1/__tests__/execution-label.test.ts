// Same-executor runs must remain distinguishable, including a selected historical round.
import { expect, test } from 'vitest';
import type { Run, Task } from '@/lib/types';
import { taskExecutionLabel } from '../task-presentation';

test('keeps the selected model, its provenance, executor, account and machine', () => {
  const task = { latest_run: { id: 'b' }, assignment: { model: { name: 'review-model-B', source: 'reported' },
    executor: 'claude', login_name: 'Lab', machine_name: 'h1' } } as Task;
  expect(taskExecutionLabel(task)).toBe('review-model-B · claude / Lab · h1');
  const selected = { id: 'a', model: { name: 'review-model-A', source: 'configured' }, executor: 'claude', host: 'h2' } as Run;
  expect(taskExecutionLabel(task, selected)).toBe('档位模型 review-model-A · claude · h2');
  expect(taskExecutionLabel(task, { ...selected, model: null })).toBe('claude · h2');
});
