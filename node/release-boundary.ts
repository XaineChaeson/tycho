// The only safe point to stop polling is after the last delivered command has reported.
import type { NodeCommand } from '../shared/node-protocol.ts';
import type { ReleaseBusy } from './follow.ts';
import type { surveyLocalRuns } from './run-survey.ts';

export type PendingCommands = Map<Promise<void>, NodeCommand['kind']>;
export function releaseBusyCounts(survey: Awaited<ReturnType<typeof surveyLocalRuns>>, rescan: number,
  leads: number, signIns: number, jobs: PendingCommands): ReleaseBusy {
  const commands = jobs.size;
  return {
    runs: survey.workers + survey.unknown + leads + rescan, commands, signIns,
    counts: { workers: survey.workers, unknown: survey.unknown, unowned: survey.unowned,
      leads, rescan, commands, sign_ins: signIns, ...(commands && { command_kinds: [...new Set(jobs.values())].sort() }) },
  };
}

const finiteReads = new Set<NodeCommand['kind']>(['state', 'list', 'read_output', 'read_capture', 'read_result',
  'read_file', 'artifacts', 'browse_dirs', 'probe', 'lead_turn_status', 'lead_turn_output', 'check_release']);

export async function atReleaseBoundary(jobs: PendingCommands, busyNow: () => ReleaseBusy, local: boolean,
  confirmed: () => boolean, canCarry: (count: number) => Promise<boolean>) {
  const before = busyNow();
  const live = local && process.platform === 'darwin';
  // Keep serving control commands while a local resource cannot be handed over.
  if (jobs.size && !before.signIns && (!before.runs || live && before.runs === before.counts?.workers)
    && [...jobs.values()].every(kind => finiteReads.has(kind))) await Promise.allSettled(jobs.keys());
  const busy = busyNow();
  const c = busy.counts!;
  const carry = live && confirmed() && !c.unowned && c.workers > 0 && busy.runs === c.workers
    && !busy.commands && !busy.signIns && await canCarry(c.workers);
  if (c.workers && !c.unknown && !carry) c.worker_gate = !live ? 'local' : !confirmed() ? 'receipt' : 'evidence';
  return { busy, carry };
}
