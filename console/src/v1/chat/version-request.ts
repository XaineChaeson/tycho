import { useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLive } from '@/lib/live-context';
import { accountsQuery, taskQuery, tasksQuery } from '@/lib/queries';
import type { Task } from '@/lib/types';
import { placementLimit } from '../work/node-version';
import { versionTargets } from '../work/task-wait';
import { useWorkCopy } from '../work/work-copy';

// The dispatch form edits tiers and review policy. Only the lead can move a target
// via update_task. Prepare an exact task reference, never send or mutate on click.
export function useVersionRequest(enabled: boolean, onDraft: () => void) {
  const client = useQueryClient();
  const live = useLive();
  const copy = useWorkCopy();
  const allowed = useRef(enabled);
  allowed.current = enabled;
  return async (row: Task) => {
    const focus = live.getState().focus;
    const changed = copy('version.changed');
    if (!enabled || !focus || focus.project !== row.project_id || (focus.lead ?? null) !== (row.lead_id ?? null)) return changed;
    try {
      const { task, runs, queued_round } = await client.fetchQuery({ ...taskQuery(row.id), staleTime: 0, retry: false });
      const state = live.getState();
      if (!allowed.current || state.focus !== focus || state.sending !== null ||
        client.getQueryState(accountsQuery.queryKey)?.status !== 'success' ||
        client.getQueryState(tasksQuery.queryKey)?.status !== 'success' ||
        task.id !== row.id || task.project_id !== row.project_id || (task.lead_id ?? null) !== (row.lead_id ?? null) ||
        !Number.isSafeInteger(task.revision) || task.revision !== row.revision || !versionTargets(task).length ||
        JSON.stringify(versionTargets(task)) !== JSON.stringify(versionTargets(row))) return changed;
      const limit = placementLimit(task, copy);
      if (limit) return limit;
      if (queued_round?.locked || !Array.isArray(runs) || runs.some(run => run.state !== 'ended' || run.session_ref)) return copy('version.policy');
      if (state.draft || state.references.length || state.attachments.length || state.quotes.length ||
        !live.addReference({ kind: 'task', id: task.id, title: task.title, state: task.state, detail: copy('version.blocked') })) {
        return copy('version.draft');
      }
      live.type(copy('version.ask'));
      onDraft();
      return null;
    } catch { return changed; }
  };
}
