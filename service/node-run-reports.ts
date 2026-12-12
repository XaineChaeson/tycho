import type { NodeFacts, NodeRunSummary } from '../shared/node-protocol.ts';
import type { Ledger } from './ledger.ts';

export function machineRunReports(
  ledger: Pick<Ledger, 'getMachine' | 'settledForeignNodeRun'>,
  machineId: string,
  poll: { facts: NodeFacts; runs: NodeRunSummary[] } | undefined,
): NodeRunSummary[] {
  if (!poll) return [];
  const { runs, facts } = poll;
  const candidate = (run: NodeRunSummary) => run?.alive === null && run.shared_exit_only === true
    && typeof run.task_id === 'string' && typeof run.run_id === 'string';
  if (!runs.some(candidate)) return runs;
  try {
    const nodeId = ledger.getMachine(machineId)?.nodeId;
    if (!nodeId || facts.node_id !== nodeId) return runs;

    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const run of runs) {
      if (typeof run?.run_id !== 'string') continue;
      if (seen.has(run.run_id)) repeated.add(run.run_id);
      seen.add(run.run_id);
    }
    return runs.filter(run => !candidate(run) || repeated.has(run.run_id)
      || !ledger.settledForeignNodeRun(run.task_id, run.run_id, machineId, nodeId));
  } catch {
    // A ledger read failure cannot turn a previously unknown process into spare capacity.
    return runs;
  }
}
