import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLive } from '@/lib/live-context';
import { accountsQuery, taskQuery, tasksQuery } from '@/lib/queries';
import type { AccountsAndMachines, Task } from '@/lib/types';
import { isLiveMachine } from '../compute/machine-status';
import { nodeVersion, placementLimit } from '../work/node-version';
import { outputLimit, outputReading } from '../work/node-output';
import { nodeWaitTargets, outputWait } from '../work/task-wait';
import { useWorkCopy } from '../work/work-copy';

// The dispatch form edits tiers and review policy. Only the lead can move a target
// via update_task. Prepare an exact task reference, never send or mutate on click.
export function useNodeWaitRequest(enabled: boolean, onDraft: () => void) {
  const client = useQueryClient();
  const live = useLive();
  const copy = useWorkCopy();
  const allowed = useRef(enabled);
  useEffect(() => {
    allowed.current = enabled;
    return () => { allowed.current = false; };
  }, [enabled]);
  return async (row: Task) => {
    const focus = live.getState().focus;
    const changed = copy('version.changed');
    if (!enabled || !focus || focus.project !== row.project_id || (focus.lead ?? null) !== (row.lead_id ?? null)) return changed;
    const prior = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
    try {
      const [{ task, runs, queued_round }, fleet] = await Promise.all([
        client.fetchQuery({ ...taskQuery(row.id), staleTime: 0, retry: false }),
        client.fetchQuery({ ...accountsQuery, staleTime: 0, retry: false }),
      ]);
      const state = live.getState();
      const output = outputWait(task);
      if (output !== outputWait(row) || (output && (task.output_target !== row.output_target ||
        task.machine_id !== row.machine_id || task.source?.source_id !== row.source?.source_id))) return changed;
      if (!allowed.current || state.focus !== focus || state.sending !== null ||
        client.getQueryState(accountsQuery.queryKey)?.status !== 'success' ||
        client.getQueryState(tasksQuery.queryKey)?.status !== 'success' ||
        task.id !== row.id || task.project_id !== row.project_id || (task.lead_id ?? null) !== (row.lead_id ?? null) ||
        !Number.isSafeInteger(task.revision) || (row.revision !== undefined && task.revision !== row.revision) || !nodeWaitTargets(task).length ||
        JSON.stringify(nodeWaitTargets(task)) !== JSON.stringify(nodeWaitTargets(row))) return changed;
      for (const id of nodeWaitTargets(task)) {
        const before = prior?.machines.find(m => m.id === id);
        const after = fleet.machines.find(m => m.id === id);
        if (!before?.uid || before.uid !== after?.uid || !after.node || !isLiveMachine(after)
          || (output ? outputReading(after) === 'output.ready' : nodeVersion(after, fleet.host_version, copy).matched)) return changed;
      }
      const limit = output ? outputLimit(task, copy, !!runs?.length) : placementLimit(task, copy);
      if (limit) return limit;
      if (queued_round?.locked || !Array.isArray(runs) || runs.some(run => run.state !== 'ended' || run.session_ref)) return copy('version.policy');
      if (state.draft || state.references.length || state.attachments.length || state.quotes.length ||
        !live.addReference({ kind: 'task', id: task.id, title: task.title, state: task.state, detail: copy(output ? 'output.blocked' : 'version.blocked') })) {
        return copy('version.draft');
      }
      live.type(output && task.machine_id ? copy('output.askUnpin', { name: task.machine_id })
        : copy(output ? 'output.ask' : 'version.ask'));
      onDraft();
      return null;
    } catch { return changed; }
  };
}
