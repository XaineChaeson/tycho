import type { ChangeRow } from './messages.ts';
import { registeredAdapter } from '../adapters/access.ts';

// A preference edit need not change the revision. Follow the task's audit
// sequence up to each run.create, never the current task or today's candidates.
export function roundPreferences(changes: readonly ChangeRow[]): Map<string, string | null> {
  const result = new Map<string, string | null>();
  let executor: string | null | undefined;
  for (const { action, detail_json, run_id } of changes) {
    if (action === 'run.create' && run_id) {
      if (executor !== undefined) result.set(run_id, executor);
      continue;
    }
    if (action !== 'task.create' && action !== 'task.update') continue;
    try {
      const detail = JSON.parse(detail_json ?? 'null');
      if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
        executor = undefined;
        continue;
      }
      if (action === 'task.update' && !Object.hasOwn(detail, 'prefer')) continue;
      const prefer = action === 'task.create' ? detail.prefer : detail.prefer?.to;
      const id = prefer?.executor;
      executor = typeof id === 'string' && registeredAdapter(id) ? id
        : prefer === null || (Array.isArray(prefer?.login_ids) && id === undefined) ? null : undefined;
    } catch {
      executor = undefined;
    }
  }
  return result;
}
