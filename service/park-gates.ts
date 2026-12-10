// The park and destroy gates, and the words a refusal uses (v1.4.0 Wave 3B-b, split out of
// `service/compute-pool.ts` in Wave B5 so the engine keeps its ratchet): what occupancy blocks a
// teardown, whether a resource has been idle long enough to be parked, and the canonical order a
// caller's reasons are read in. Pure functions of the facts handed in — the ledger owns those
// facts, and an unreadable source blocks rather than opens.
import type { ComputeInstanceState } from '../shared/compute-provider.ts';

// What the pool's own layer knows about occupancy: active runs on the machine, work that would
// lose its site, output a Worker still owes, and reservations that will want the machine soon.
// The scheduler owns the guard window, so it reports counts, not timestamps.
export interface ComputePoolGuardFacts {
  readonly activeRuns: number;
  readonly unfinishedDependentWork: number;
  readonly pendingOutputs: number;
  readonly scheduledWakes: number;
}

export type ParkBlockReason =
  | 'state_not_active'
  | 'active_runs'
  | 'unfinished_dependent_work'
  | 'pending_outputs'
  | 'scheduled_wake'
  | 'open_operation'
  | 'idle_too_short'
  | 'guard_facts_unavailable';

// Canonical order, so a refusal reads the same every time.
export const PARK_BLOCK_REASONS: readonly ParkBlockReason[] = [
  'state_not_active',
  'active_runs',
  'unfinished_dependent_work',
  'pending_outputs',
  'scheduled_wake',
  'open_operation',
  'idle_too_short',
  'guard_facts_unavailable',
];

export interface ParkEligibilityInput {
  readonly state: ComputeInstanceState;
  readonly lastIdleAt: string | null;
  readonly openOperations: number;
  // `null` means the occupancy source could not be read: the gate then blocks (never assumes empty).
  readonly facts: ComputePoolGuardFacts | null;
  readonly nowMs: number;
  readonly idleParkMs: number;
}

export interface ParkEligibility {
  readonly eligible: boolean;
  readonly blocks: readonly ParkBlockReason[];
  readonly idleMs: number;
  readonly requiredIdleMs: number;
}

export const orderBlocks = (blocks: readonly ParkBlockReason[]): ParkBlockReason[] =>
  PARK_BLOCK_REASONS.filter((reason) => blocks.includes(reason));

// Occupancy that blocks any teardown — park and destroy share it. A destroy needs no idle time:
// tearing down a machine that just finished work is exactly the point.
export const occupancyBlocks = (facts: ComputePoolGuardFacts | null, openOperations: number): ParkBlockReason[] => {
  const blocks: ParkBlockReason[] = [];
  if (!facts) {
    blocks.push('guard_facts_unavailable');
  } else {
    if (facts.activeRuns > 0) blocks.push('active_runs');
    if (facts.unfinishedDependentWork > 0) blocks.push('unfinished_dependent_work');
    if (facts.pendingOutputs > 0) blocks.push('pending_outputs');
    if (facts.scheduledWakes > 0) blocks.push('scheduled_wake');
  }
  if (openOperations > 0) blocks.push('open_operation');
  return blocks;
};

export function evaluateParkEligibility(input: ParkEligibilityInput): ParkEligibility {
  const parsedIdle = input.lastIdleAt == null ? null : Date.parse(input.lastIdleAt);
  const idleMs = parsedIdle != null && Number.isFinite(parsedIdle) ? Math.max(0, input.nowMs - parsedIdle) : 0;
  const blocks = occupancyBlocks(input.facts, input.openOperations);
  if (input.state !== 'active') blocks.push('state_not_active');
  if (idleMs < input.idleParkMs) blocks.push('idle_too_short');
  const ordered = orderBlocks(blocks);
  return { eligible: ordered.length === 0, blocks: ordered, idleMs, requiredIdleMs: input.idleParkMs };
}
