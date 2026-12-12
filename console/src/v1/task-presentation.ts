import { isTaskInReview, isTerminalTaskState, taskBucketOf, taskRecencyMs } from '@shared/task-semantics.ts';
import type { Run, Task } from '@/lib/types';
import { parseLoginName } from '@shared/logins.ts';
import { t } from '@shared/i18n.ts';
import { formatElapsedCompact, isBareUlid } from './primitives';

export const taskGroupOrder = ['attention', 'active', 'pinned', 'history'] as const;

export function taskGroup(task: Task): typeof taskGroupOrder[number] {
  const bucket = taskBucketOf(task);
  if (bucket === 'attention_owner') return 'attention';
  if (bucket !== 'ended') return 'active';
  return task.thread_pinned ? 'pinned' : 'history';
}

// Earlier sources own duplicates. Equal ranks and timestamps retain source order.
export function orderedTasks(sources: (readonly Task[] | undefined)[], include: (task: Task) => boolean): Task[] {
  const seen = new Set<string>();
  const rows = [];
  for (const source of sources) {
    for (const task of source ?? []) {
      if (seen.has(task.id) || !include(task)) continue;
      seen.add(task.id);
      rows.push({ task, rank: taskGroupOrder.indexOf(taskGroup(task)), time: taskRecencyMs(task) });
    }
  }
  rows.sort((a, b) => a.rank - b.rank || b.time - a.time);
  return rows.map(row => row.task);
}

export function taskExecutionLabel(task: Task, selectedRun?: Run): string {
  const latest = task.latest_run ?? task.run_spans?.at(-1);
  const run = selectedRun ?? latest;
  const current = !selectedRun || selectedRun.id === latest?.id;
  const assignment = current ? task.assignment : undefined;
  const login = run?.login_name || assignment?.login_name || (current ? task.login_name : null);
  const ref = login && !isBareUlid(login) ? parseLoginName(login) : null;
  const executor = selectedRun?.executor || assignment?.executor || (current ? task.latest_run?.executor : null) || (ref?.kind === 'machine' ? ref.executor : null);
  const account = ref?.kind === 'account' && ref.account !== executor ? ref.account : null;
  const machine = [assignment?.machine_name, run?.host, ref?.kind === 'machine' && ref.machine]
    .find(name => typeof name === 'string' && name && !isBareUlid(name));
  const model = selectedRun ? selectedRun.model : task.latest_run?.model ?? assignment?.model;
  const modelName = model?.source === 'configured' ? t('tsk.diag.tierModelLabel') + ' ' + model.name : model?.name;
  return [modelName, [executor, account].filter(Boolean).join(' / '), machine].filter(Boolean).join(' · ');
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
