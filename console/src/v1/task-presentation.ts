import { isTaskInReview, isTerminalTaskState, taskBucketOf } from '@shared/task-semantics.ts';
import type { Run, Task } from '@/lib/types';
import { parseLoginName } from '@shared/logins.ts';
import { t } from '@shared/i18n.ts';
import { formatElapsedCompact, isBareUlid } from './primitives';

export const taskGroupOrder = ['attention', 'active', 'pinned', 'history'] as const;

export function parseReviewedTaskId(task: Pick<Task, 'review_of_json'>): string | null {
  if (!task.review_of_json) return null;
  try {
    const id = (JSON.parse(task.review_of_json) as { task_id?: unknown } | null)?.task_id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export interface LineageIndex {
  upstream: ReadonlyMap<string, string[]>;
  downstream: ReadonlyMap<string, string[]>;
}

// Shared directed upstream/downstream adjacency & BFS used by Dispatch Graph and Swimlanes
// so hover/focus lineage highlighting runs in O(lineage) without rebuilding maps per pointer move.
export function buildLineageIndex(edges: Iterable<readonly [from: string, to: string]>): LineageIndex {
  const upstream = new Map<string, string[]>();
  const downstream = new Map<string, string[]>();
  for (const [from, to] of edges) {
    if (from === to) continue;
    const out = downstream.get(from);
    if (out) out.push(to);
    else downstream.set(from, [to]);
    const inc = upstream.get(to);
    if (inc) inc.push(from);
    else upstream.set(to, [from]);
  }
  return { upstream, downstream };
}

export function collectLineage(index: LineageIndex, targetId: string): Set<string> {
  const related = new Set([targetId]);
  for (const neighbors of [index.upstream, index.downstream]) {
    const seen = new Set([targetId]);
    const stack = [targetId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const next of neighbors.get(cur) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        related.add(next);
        stack.push(next);
      }
    }
  }
  return related;
}

// Flat rows and details describe one task. Even ready's legacy review fallback
// must not interpret a sibling branch's activity as this task's review.
export function individualTask(task: Task): Task {
  return task.summary?.leaf === false ? { ...task, summary: undefined } : task;
}

export function taskGroup(task: Task): typeof taskGroupOrder[number] {
  const bucket = taskBucketOf(task);
  if (bucket === 'attention_owner') return 'attention';
  if (bucket !== 'ended') return 'active';
  return task.thread_pinned ? 'pinned' : 'history';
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
