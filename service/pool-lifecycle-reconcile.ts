// Instance-level reconciliation of one pool (v1.4.0 Wave B5, docs/design/node-pools.md §7).
//
// `reconcilePool` in `service/compute-pool.ts` answers one question: what became of the operations
// this host issued and never heard back about. This module answers the other one, about the pool's
// own instances: does the remote instance a machine names still exist, and if not, may the ledger
// say so. It runs on the pool's whole set of not-yet-destroyed instances — active, draining, and
// the ones that left with their external instance kept — and it is deliberately the only place
// that turns a provider's answer into a ledger fact about a machine.
//
// The judgment table, in full. There is no fourth case and no guess:
//
//   confirmed_gone (`destroyed` from the provider)
//       the instance really is gone. `destroyed_at` is written only when nothing on that machine
//       is still open — no round that has not ended, no round whose output was never dispositioned,
//       no unfinished task whose latest round ran there, no unresolved compute operation. With
//       anything open the machine keeps its state, gains no `destroyed_at`, and is left for a
//       person: an instance reported gone while a round is still running is news, not a decision.
//   active / parked (the provider confirmed it exists)
//       `last_remote_confirmed_at` and `last_remote_state` are refreshed. No state is invented:
//       tycho's own instance state stays what tycho observed.
//   unknown, a timeout, unreachable, 5xx, an unreadable body, a provider that is not configured,
//   or a binding with no `external_id` to ask about
//       `last_remote_state = 'unknown'` and `destroyed_at` is never written. "I could not find
//       out" is a fact; "it is gone" is not.
//
// Isolation is per instance, and one instance's failure never stops its pool-mates: the whole set
// is asked together and every answer is applied on its own. Nothing here writes outside the
// caller's transaction, and nothing here reads a secret.
import type { ComputeProvider, ProviderStatusResult, RemoteInstanceState } from '../shared/compute-provider.ts';

export type { RemoteInstanceState } from '../shared/compute-provider.ts';

// Why this pass recorded what it recorded. One word per case of the table above, so a report or a
// test can name the case instead of parsing prose.
export type PoolInstanceReconcileReason =
  | 'remote_active'
  | 'remote_parked'
  | 'remote_confirmed_gone'
  | 'remote_state_unknown'
  | 'instance_busy'
  | 'no_external_id'
  | 'provider_unconfigured'
  | 'provider_not_authoritative'
  | 'status_read_failed';

export interface PoolInstanceRef {
  readonly machineId: string;
  readonly machineUid: string;
  // The provider's own name for the instance. Null: this machine names no remote instance, so
  // there is nothing to ask about.
  readonly externalId: string | null;
}

// What is still open on a machine. `null` means the caller could not tell — which blocks an
// automatic destroy exactly as a non-empty list does.
export interface PoolInstanceOccupancy {
  readonly activeRuns: number;
  readonly unverifiedRounds: number;
  readonly unfinishedTasks: number;
  readonly openOperations: number;
}

export interface PoolInstanceObservation {
  readonly machineId: string;
  readonly remoteState: RemoteInstanceState;
  // The moment of the provider's last definite answer about this instance, on tycho's clock: that
  // it exists, or that it is gone. Null only when there was no definite answer (`unknown`).
  readonly confirmedAt: string | null;
  readonly resourceUid: string | null;
  readonly reason: PoolInstanceReconcileReason;
  // Set only when this observation may write `destroyed_at` (the `confirmed_gone` case, unblocked).
  readonly destroy: boolean;
}

export interface PoolInstanceReconcilePort {
  // Every pool instance not yet confirmed destroyed, including the ones that left with their
  // external instance kept: their instance may still exist and is worth a read.
  listPoolInstances(poolId: string): readonly PoolInstanceRef[];
  providerFor(poolId: string): ComputeProvider | null;
  // What is still open on a machine, or null when it cannot be told.
  occupancy(machineId: string): PoolInstanceOccupancy | null;
  now(): number;
  // One machine's observation, in the caller's transaction. Called once per machine, never in a
  // batch: a machine whose write fails does not take its pool-mates' writes with it.
  noteObservation(observation: PoolInstanceObservation): void;
}

export interface PoolInstanceReconcileOptions {
  readonly port: PoolInstanceReconcilePort;
  readonly poolId: string;
  readonly signal?: AbortSignal;
}

const blocked = (occupancy: PoolInstanceOccupancy | null): boolean =>
  occupancy === null
  || occupancy.activeRuns > 0
  || occupancy.unverifiedRounds > 0
  || occupancy.unfinishedTasks > 0
  || occupancy.openOperations > 0;

// One instance's read, turned into the observation the table above allows. Pure but for the
// provider call, so the caller can test the judgment without a database.
export async function observePoolInstance(
  input: {
    readonly ref: PoolInstanceRef;
    readonly provider: ComputeProvider | null;
    readonly occupancy: PoolInstanceOccupancy | null;
    readonly nowIso: string;
    readonly signal?: AbortSignal;
  },
): Promise<PoolInstanceObservation> {
  const { ref } = input;
  const base = { machineId: ref.machineId, resourceUid: ref.externalId, destroy: false } as const;
  if (ref.externalId === null || ref.externalId === '') {
    return { ...base, remoteState: 'unknown', confirmedAt: null, reason: 'no_external_id' };
  }
  const provider = input.provider;
  if (provider === null) {
    return { ...base, remoteState: 'unknown', confirmedAt: null, reason: 'provider_unconfigured' };
  }
  let status: ProviderStatusResult;
  try {
    status = await provider.status(ref.externalId, input.signal);
  } catch (error) {
    return {
      ...base,
      remoteState: 'unknown',
      confirmedAt: null,
      reason: 'status_read_failed',
    };
  }
  if (status?.error != null || (status?.state !== 'active' && status?.state !== 'parked' && status?.state !== 'destroyed')) {
    return { ...base, remoteState: 'unknown', confirmedAt: null, reason: 'status_read_failed' };
  }
  if (!provider.capabilities.authoritativeStatus) {
    // The read is evidence, never an authoritative state: it is recorded as unknown and nothing
    // is destroyed on its word.
    return { ...base, remoteState: 'unknown', confirmedAt: null, reason: 'provider_not_authoritative' };
  }
  if (status.state === 'active' || status.state === 'parked') {
    return {
      ...base,
      remoteState: status.state,
      confirmedAt: input.nowIso,
      reason: status.state === 'active' ? 'remote_active' : 'remote_parked',
    };
  }
  // The instance is gone. Whether the ledger may say so is a separate question.
  const held = blocked(input.occupancy);
  return {
    ...base,
    remoteState: 'gone',
    confirmedAt: input.nowIso,
    reason: held ? 'instance_busy' : 'remote_confirmed_gone',
    destroy: !held,
  };
}

export async function reconcilePoolInstances(
  options: PoolInstanceReconcileOptions,
): Promise<PoolInstanceObservation[]> {
  const { port } = options;
  const instances = port.listPoolInstances(options.poolId);
  if (instances.length === 0) return [];
  const provider = port.providerFor(options.poolId);
  const nowIso = new Date(port.now()).toISOString();
  // Asked together, applied one by one: a provider that cannot be reached for one instance must
  // not hold its pool-mates back, and one write that fails must not undo the others.
  const settled = await Promise.allSettled(instances.map(async (ref) => observePoolInstance({
    ref,
    provider,
    occupancy: port.occupancy(ref.machineId),
    nowIso,
    ...(options.signal ? { signal: options.signal } : {}),
  })));
  const observations: PoolInstanceObservation[] = [];
  settled.forEach((result, index) => {
    const ref = instances[index]!;
    const observation = result.status === 'fulfilled'
      ? result.value
      : { machineId: ref.machineId, resourceUid: ref.externalId, remoteState: 'unknown' as const, confirmedAt: null, reason: 'status_read_failed' as const, destroy: false };
    try {
      port.noteObservation(observation);
    } catch {
      // The ledger refused this one write (a machine removed meanwhile, a closed ledger): the
      // next pass asks again. The others already stand.
    }
    observations.push(observation);
  });
  return observations;
}
