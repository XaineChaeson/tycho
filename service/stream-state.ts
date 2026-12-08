import type { CommitNews } from './db.ts';
import type { Ledger } from './ledger.ts';

// The periodic reconciliation also covers changes made while the connection was retired.
const RECONCILE_MS = 60_000;
type State = { id: string; state: string };

export function createStreamState(
  ledger: Pick<Ledger, 'listTaskStates' | 'runStates' | 'dispatchConditions'>,
  subscriptions: Map<string, { stop(): void }>,
  publish: (row: State) => void,
) {
  const states = new Map<string, string>();
  const dirtyTasks = new Set<string>();
  const dirtyRuns = new Set<string>();
  let full = true;
  let baseline = false;
  let reconcileAt = 0;

  return {
    get size() { return states.size; },
    reset() {
      states.clear();
      dirtyTasks.clear();
      dirtyRuns.clear();
      full = true;
      baseline = false;
    },
    changed(news: CommitNews) {
      for (const id of news.taskIds ?? []) dirtyTasks.add(id);
      for (const id of news.runIds ?? []) if (subscriptions.has(id)) dirtyRuns.add(id);
    },
    tick(now: number) {
      if (now >= reconcileAt) full = true;
      if (!full && !dirtyTasks.size && !dirtyRuns.size) return;
      if (full && ledger.dispatchConditions().paused === null) return;
      const runs = full ? [...subscriptions.keys()] : [...dirtyRuns];
      if (runs.length) {
        const live = new Set(ledger.runStates(runs).filter(row => row.state !== 'ended').map(row => row.id));
        for (const id of runs) {
          if (live.has(id)) continue;
          subscriptions.get(id)?.stop();
          subscriptions.delete(id);
        }
      }
      const rows = ledger.listTaskStates(full ? undefined : [...dirtyTasks]);
      const present = new Set(rows.map(row => row.id));
      for (const id of full ? states.keys() : dirtyTasks) if (!present.has(id)) states.delete(id);
      for (const row of rows) {
        if (states.get(row.id) === row.state) continue;
        states.set(row.id, row.state);
        if (baseline) publish(row);
      }
      if (full) reconcileAt = now + RECONCILE_MS;
      baseline = true;
      full = false;
      dirtyTasks.clear();
      dirtyRuns.clear();
    },
  };
}
