// The node's whole-run count describes its default policy. Only the diagnostic
// tail may shrink. Rehosting has to fund the exact previously frozen spec.
import { outputCost, type CaptureSpec, type OutputCapacity } from '../shared/node-output.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import type { Nodes } from './nodes.ts';
import type { HostMemory } from './host-memory.ts';
import { policyOf } from './node-output.ts';

const MiB = 1024 ** 2;
const compactRaw = (raw: number) => Math.min(MiB, raw);
export function captureLimits(rawMb: number, resultMb: number, compact = false) {
  return { raw_bytes: compact ? compactRaw(rawMb * MiB) : rawMb * MiB, result_bytes: resultMb * MiB };
}

export function outputFits(capacity: OutputCapacity, policy: ReturnType<typeof policyOf>, need?: CaptureSpec | boolean) {
  if (capacity.issue !== undefined) return false;
  const free = Math.min(capacity.free_bytes,
    Math.min(capacity.limit_bytes, policy.store_bytes) - capacity.reserved_bytes - capacity.external_bytes);
  const normal = outputCost(policy.raw_bytes, policy.result_bytes);
  if (typeof need === 'object') return free >= outputCost(need.raw_bytes, need.result_bytes);
  if (free >= normal) return capacity.available_runs > 0;
  return need === true && free >= outputCost(compactRaw(policy.raw_bytes), policy.result_bytes);
}

export function resourceAdmission(
  ledger: Pick<Ledger, 'hostMachine' | 'policy'>, memory: HostMemory,
  get: Parameters<typeof policyOf>[0],
  report: (id: string) => OutputCapacity | undefined,
) {
  const startReady = (id: string, take = false) => id !== ledger.hostMachine() || memory.ready(take);
  function outputReady(id: string, task?: TaskRow | CaptureSpec) {
    const capacity = report(id);
    if (!capacity) return false;
    const policy = policyOf(get);
    if (task && 'raw_bytes' in task) return outputFits(capacity, policy, task);
    if (outputFits(capacity, policy)) return true;
    if (!task || !outputFits(capacity, policy, true)) return false;
    return task.tier === 'light' || task.review_of_json !== null || ledger.policy.resolveTaskPolicy(task.id).origin === 'external';
  }
  function outputState(id: string) {
    const capacity = report(id);
    if (!capacity) return 'waiting';
    const policy = policyOf(get);
    return outputFits(capacity, policy) ? 'normal' : outputFits(capacity, policy, true) ? 'compact' : 'waiting';
  }
  return { outputReady, startReady, outputState };
}

export function liveMachineFacts(nodes: Pick<Nodes, 'connected' | 'reportedRuns' | 'reportedOutput'>, machineId: string) {
  if (!nodes.connected(machineId)) return null;
  const runs = nodes.reportedRuns(machineId);
  const aliveRuns = runs.filter((run) => run.alive === true || run.alive === null).length;
  const output = nodes.reportedOutput(machineId);
  if (!output) return null;
  const pendingOutputs = Number(Boolean(output.capacity.issue)) + Number(Boolean(output.references.next))
    + output.references.items.filter((ref) => ref.phase !== 'released').length + output.legacy.items.length;
  return { aliveRuns, pendingOutputs };
}
