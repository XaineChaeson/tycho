import { isTaskInReview, isTerminalTaskState, taskBucketOf } from '@shared/task-semantics.ts';
import type { Task } from '@/lib/types';
import { formatElapsedCompact } from './primitives';

export const taskGroupOrder = ['attention', 'active', 'pinned', 'history'] as const;

export function taskGroup(task: Task): typeof taskGroupOrder[number] {
  const bucket = taskBucketOf(task);
  if (bucket === 'attention_owner') return 'attention';
  if (bucket !== 'ended') return 'active';
  return task.thread_pinned ? 'pinned' : 'history';
}

export function taskElapsed(task: Task, nowMs: number): string {
  const run = task.run_spans?.at(-1) ?? task.latest_run;
  if (!run) return '—';
  const end = run.ended_at ?? task.finished_at;
  if (!end && (run.state === 'ended' || (task.state !== 'running' && task.state !== 'stopping'))) return '—';
  return formatElapsedCompact(run.started_at ?? run.created_at, end, nowMs);
}

export function taskControls(task: Task | undefined) {
  return {
    isRunning: task?.state === 'running',
    canHold: task?.state === 'queued' || task?.state === 'waiting_timer',
    canResume: task?.state === 'held' || task?.state === 'waiting_person',
    canAccept: task?.state === 'ready' && !isTaskInReview(task) && !task.accept_blocked,
    canAbandon: !!task && !isTerminalTaskState(task.state),
  };
}
