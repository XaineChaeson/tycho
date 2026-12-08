// Compute-pool lifecycle engine (Wave 3A).
//
// This is the one authority for what state a pool resource is in, which operation may run
// against it, and when an idle resource may be parked. It depends only on the narrow
// `ComputePoolStore` port, so the same engine runs on the in-memory reference store here and
// on the ledger store in Wave 3B.
//
// Invariants kept here:
//   * `destroyed` is terminal for the original resourceUid: no confirmation may revive it, and a
//     conflicting provider report is kept as evidence instead of a state.
//   * Only a provider `confirmed` outcome advances `ComputeInstanceRecord.state`; `revision`
//     counts those advances, and it is the CAS token for the next operation.
//   * At most one unresolved operation per resourceUid; the same operationId with the same
//     intent never reaches the provider twice.
//   * A provider that cannot absorb a repeated side effect, or whose status may not be believed,
//     stops at `unknown` + `needsVerification` instead of resending on a guess.
//   * One resource's failure never blocks its pool-mates: `reconcilePool` isolates per resource.
import { createHash } from 'node:crypto';
import {
  ComputePoolError,
  DEFAULT_IDLE_PARK_MS,
  canTransitionInstanceState,
  impliedStateForAction,
  invalidComputeInput,
  isComputeInstanceState,
  isComputeOpAction,
  isOpenComputeOpState,
  isProviderOpOutcome,
  isProviderStatusFailure,
  isTerminalComputeOpState,
  isTerminalInstanceState,
  providerSupportsAction,
  requireComputeId,
  requireExpectedRevision,
  requireInstant,
  requireNonNegativeInteger,
  type ComputeInstanceState,
  type ComputeOpAction,
  type ComputeOpState,
  type ComputePoolErrorCode,
  type ComputeProvider,
  type ProviderOpResult,
  type ProviderStatusResult,
} from '../shared/compute-provider.ts';

export interface ComputeInstanceRecord {
  readonly poolId: string;
  readonly resourceUid: string;
  readonly machineUid: string | null;
  readonly state: ComputeInstanceState;
  // Number of authoritative state advances; 0 until the first confirmed observation.
  readonly revision: number;
  // When the resource last became idle. `null` means "not known to be idle", which fails a park
  // gate closed rather than open.
  readonly lastIdleAt: string | null;
  // When tycho last observed the state, on tycho's clock — never a provider's claim about time.
  readonly observedAt: string;
  readonly needsVerification: boolean;
  readonly verificationReason?: string | null;
}

export interface ComputeOperationRecord {
  readonly id: string;
  readonly poolId: string;
  readonly resourceUid: string;
  readonly expectedRevision: number;
  readonly action: ComputeOpAction;
  readonly state: ComputeOpState;
  // Stable hash of (resourceUid, action, expectedRevision): the intent an operationId is bound to.
  readonly intentHash: string;
  readonly providerOpRef?: string | null;
  readonly reason?: string | null;
  // Left null by this engine: a retry cadence is a scheduling decision, and the engine never
  // invents a backoff time that no one agreed to.
  readonly nextAt?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ComputeOperationQuery {
  readonly poolId?: string;
  readonly resourceUid?: string;
  readonly openOnly?: boolean;
}

// The narrow port Wave 3B implements on the ledger. Ordering is part of the contract: both
// listings are deterministic (instances by pool then resource, operations by creation then id).
// `settleOperation` and `transact` bind instance revision CAS and operation settlement into a
// single synchronous write transaction — never held across any provider `await`.
export interface ComputePoolStore {
  readInstance(resourceUid: string): ComputeInstanceRecord | null;
  listInstances(poolId?: string): ComputeInstanceRecord[];
  writeInstance(record: ComputeInstanceRecord): void;
  readOperation(operationId: string): ComputeOperationRecord | null;
  listOperations(query?: ComputeOperationQuery): ComputeOperationRecord[];
  writeOperation(record: ComputeOperationRecord): ComputeOperationRecord | void;
  settleOperation?(instance: ComputeInstanceRecord, terminal: ComputeOperationRecord): ComputeOperationRecord;
  transact?<T>(fn: () => T): T;
}

// Values cross the port by value: `registerInstance`/`writeInstance` cannot hand out a mutable
// reference to stored state, so an engine bug cannot corrupt the record behind a caller's back.
const copyInstance = (record: ComputeInstanceRecord): ComputeInstanceRecord => ({ ...record });
const copyOperation = (record: ComputeOperationRecord): ComputeOperationRecord => ({ ...record });

export function createMemoryComputePoolStore(): ComputePoolStore {
  const instances = new Map<string, ComputeInstanceRecord>();
  const operations = new Map<string, ComputeOperationRecord>();

  const byInstanceOrder = (a: ComputeInstanceRecord, b: ComputeInstanceRecord): number =>
    a.poolId.localeCompare(b.poolId) || a.resourceUid.localeCompare(b.resourceUid);
  const byOperationOrder = (a: ComputeOperationRecord, b: ComputeOperationRecord): number =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

  return {
    readInstance(resourceUid) {
      const found = instances.get(resourceUid);
      return found ? copyInstance(found) : null;
    },
    listInstances(poolId) {
      return [...instances.values()]
        .filter((record) => poolId === undefined || record.poolId === poolId)
        .map(copyInstance)
        .sort(byInstanceOrder);
    },
    writeInstance(record) {
      instances.set(record.resourceUid, copyInstance(record));
    },
    readOperation(operationId) {
      const found = operations.get(operationId);
      return found ? copyOperation(found) : null;
    },
    listOperations(query) {
      return [...operations.values()]
        .filter((record) => query?.poolId === undefined || record.poolId === query.poolId)
        .filter((record) => query?.resourceUid === undefined || record.resourceUid === query.resourceUid)
        .filter((record) => query?.openOnly !== true || isOpenComputeOpState(record.state))
        .map(copyOperation)
        .sort(byOperationOrder);
    },
    writeOperation(record) {
      const saved = copyOperation(record);
      operations.set(record.id, saved);
      return copyOperation(saved);
    },
    settleOperation(instance, terminal) {
      if (!isTerminalComputeOpState(terminal.state) || terminal.resourceUid !== instance.resourceUid
        || terminal.poolId !== instance.poolId) {
        throw invalidComputeInput('settlement requires a terminal operation for the supplied instance');
      }
      const saved = operations.get(terminal.id);
      if (!saved) {
        throw new ComputePoolError('RESOURCE_NOT_FOUND', 'compute operation is missing', { operationId: terminal.id });
      }
      if (saved.intentHash !== terminal.intentHash || saved.resourceUid !== terminal.resourceUid
        || saved.poolId !== terminal.poolId || saved.expectedRevision !== terminal.expectedRevision
        || saved.action !== terminal.action) {
        throw new ComputePoolError('OPERATION_CONFLICT', `operation "${terminal.id}" is bound to another intent`, { operationId: terminal.id });
      }
      if (isTerminalComputeOpState(saved.state)) return copyOperation(saved);
      const current = instances.get(saved.resourceUid);
      if (!current) {
        throw new ComputePoolError('RESOURCE_NOT_FOUND', 'compute instance is missing', { resourceUid: saved.resourceUid });
      }
      if (current.poolId !== saved.poolId) throw invalidComputeInput('compute instance belongs to another pool');
      if (terminal.state === 'confirmed' && current.revision !== saved.expectedRevision) {
        throw new ComputePoolError('REVISION_CONFLICT', 'compute instance revision changed', {
          resourceUid: current.resourceUid, expectedRevision: saved.expectedRevision, actualRevision: current.revision,
        });
      }
      if (instance.revision !== current.revision + Number(instance.state !== current.state)) {
        throw invalidComputeInput('a state change must advance the instance revision exactly once');
      }
      instances.set(instance.resourceUid, copyInstance(instance));
      const settled = copyOperation(terminal);
      operations.set(terminal.id, settled);
      return copyOperation(settled);
    },
    transact<T>(fn: () => T): T {
      return fn();
    },
  };
}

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

const orderBlocks = (blocks: readonly ParkBlockReason[]): ParkBlockReason[] =>
  PARK_BLOCK_REASONS.filter((reason) => blocks.includes(reason));

// Occupancy that blocks any teardown — park and destroy share it. A destroy needs no idle time:
// tearing down a machine that just finished work is exactly the point.
const occupancyBlocks = (facts: ComputePoolGuardFacts | null, openOperations: number): ParkBlockReason[] => {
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

export interface ComputeInstanceView {
  readonly instance: ComputeInstanceRecord;
  // `false` for a pool whose provider binding is gone: its records stay readable, its writes refuse.
  readonly providerConfigured: boolean;
  readonly openOperation: ComputeOperationRecord | null;
}

export interface ComputeOpHandle {
  readonly operation: ComputeOperationRecord;
  readonly instance: ComputeInstanceRecord;
  // The provider was not called: this operationId already answered the request.
  readonly replayed: boolean;
  // The provider was not called: the request folded into an attempt already under way.
  readonly merged: boolean;
}

export interface ReconcileOutcome {
  readonly operationId: string;
  readonly resourceUid: string;
  readonly operation: ComputeOperationRecord;
  readonly state: ComputeOpState;
  readonly settled: boolean;
  readonly instance: ComputeInstanceRecord | null;
  readonly error: { readonly code: ComputePoolErrorCode | null; readonly message: string } | null;
}

export interface LifecycleRequest {
  readonly poolId: string;
  readonly resourceUid: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly signal?: AbortSignal;
}

export interface DestroyAuthorization {
  readonly authorized: boolean;
  // Why the resource can be rebuilt. Required and non-empty: a destroy is a promise that the
  // pool can get this capacity back, and nobody should be able to make it silently.
  readonly rebuildableEvidence: string;
}

export interface DestroyRequest extends LifecycleRequest {
  readonly authorization?: DestroyAuthorization;
}

export interface PoolWakeItem {
  readonly resourceUid: string;
  readonly operationId: string;
  readonly expectedRevision: number;
}

export interface PoolWakeRequest {
  readonly poolId: string;
  readonly requests: readonly PoolWakeItem[];
  readonly signal?: AbortSignal;
}

export interface PoolWakeOutcome {
  readonly resourceUid: string;
  readonly handle: ComputeOpHandle | null;
  readonly error: { readonly code: ComputePoolErrorCode | null; readonly message: string } | null;
}

export interface RegisterInstanceInput {
  readonly poolId: string;
  readonly resourceUid: string;
  readonly machineUid?: string | null;
  readonly state: ComputeInstanceState;
  readonly lastIdleAt?: string | null;
  readonly revision?: number;
  readonly observedAt?: string;
}

export interface ComputePoolProviderDiagnosis {
  readonly status: string;
  readonly summary: {
    readonly kind: string;
    readonly hasSecret: boolean;
    readonly configKeys: readonly string[];
  };
  readonly reason: string | null;
}

export interface ComputePoolOptions {
  readonly store: ComputePoolStore;
  // Resolves the provider bound to a pool. `null` is a legitimate answer: a pool adopted without
  // a provider keeps its known state readable and refuses writes.
  readonly providerFor: (poolId: string) => ComputeProvider | null;
  // Optional redacted diagnostic hook so write refusals distinguish `no_binding`, `unknown_kind`,
  // and `invalid_binding_json` without leaking secrets.
  readonly describeProvider?: (poolId: string) => ComputePoolProviderDiagnosis | null;
  // Answers occupancy, or `null` when it cannot tell — both block a park or a destroy.
  readonly parkGuardFacts?: (input: { poolId: string; resourceUid: string }) => ComputePoolGuardFacts | null | Promise<ComputePoolGuardFacts | null>;
  readonly now?: () => number;
  readonly idleParkMs?: number;
}

export interface ComputePool {
  providerConfigured(poolId: string): boolean;
  registerInstance(input: RegisterInstanceInput): ComputeInstanceRecord;
  markIdle(resourceUid: string, atMs?: number): ComputeInstanceRecord;
  getInstance(resourceUid: string): ComputeInstanceView | null;
  listInstances(poolId?: string): ComputeInstanceView[];
  getOperation(operationId: string): ComputeOperationRecord | null;
  listOperations(query?: ComputeOperationQuery): ComputeOperationRecord[];
  // Raw lifecycle operations, for a caller that has already established safety.
  requestSleep(input: LifecycleRequest): Promise<ComputeOpHandle>;
  requestWake(input: LifecycleRequest): Promise<ComputeOpHandle>;
  requestWakeForPool(input: PoolWakeRequest): Promise<PoolWakeOutcome[]>;
  // Authorized and occupancy-checked; the only destroy entry.
  requestDestroy(input: DestroyRequest): Promise<ComputeOpHandle>;
  // The safe park entry: gate first, then the same sleep the raw operation issues.
  evaluatePark(input: { poolId: string; resourceUid: string }): Promise<ParkEligibility>;
  requestPark(input: LifecycleRequest): Promise<ComputeOpHandle>;
  reconcileOperation(operationId: string, signal?: AbortSignal): Promise<ReconcileOutcome>;
  reconcilePool(poolId: string, signal?: AbortSignal): Promise<ReconcileOutcome[]>;
}

interface NormalizedIntent {
  readonly poolId: string;
  readonly resourceUid: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly action: ComputeOpAction;
  readonly signal?: AbortSignal;
}

export function createComputePool(options: ComputePoolOptions): ComputePool {
  if (!options || typeof options.providerFor !== 'function') {
    throw invalidComputeInput('a createComputePool options object with providerFor(poolId) is required', { field: 'providerFor' });
  }
  const store = options.store;
  if (!store) throw invalidComputeInput('a ComputePoolStore is required', { field: 'store' });
  const providerFor = options.providerFor;
  const parkGuardFacts = options.parkGuardFacts;
  const clock = options.now ?? Date.now;
  const idleParkMs = options.idleParkMs ?? DEFAULT_IDLE_PARK_MS;
  if (!Number.isFinite(idleParkMs) || idleParkMs < 0) {
    throw invalidComputeInput('idleParkMs must be a finite non-negative number of milliseconds', { field: 'idleParkMs' });
  }

  // The attempt currently on the wire, per resource. A second request for the same resource folds
  // into this promise, which is what makes N arriving demands one provider call.
  const inFlight = new Map<string, Promise<ComputeOpHandle>>();

  const nowMs = (): number => clock();
  const iso = (ms: number): string => new Date(ms).toISOString();
  const nowIso = (): string => iso(nowMs());
  const describeFailure = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  const writeInstance = (record: ComputeInstanceRecord): ComputeInstanceRecord => {
    store.writeInstance(record);
    return record;
  };
  const writeOperation = (record: ComputeOperationRecord): ComputeOperationRecord =>
    store.writeOperation(record) ?? record;
  const inStoreTx = <T>(fn: () => T): T => (store.transact ? store.transact(fn) : fn());

  const configuredProvider = (poolId: string): ComputeProvider | null => providerFor(poolId) ?? null;

  const requireProvider = (poolId: string): ComputeProvider => {
    const provider = configuredProvider(poolId);
    if (provider) return provider;
    const diag = options.describeProvider?.(poolId) ?? null;
    if (diag && diag.status === 'unsupported_kind') {
      throw new ComputePoolError('PROVIDER_UNCONFIGURED', `compute provider kind "${diag.summary.kind}" for pool "${poolId}" is not supported`, {
        poolId,
        ...diag.summary,
        reason: diag.reason ?? 'unknown_kind',
      });
    }
    if (diag && diag.status === 'invalid_binding') {
      throw new ComputePoolError('PROVIDER_UNCONFIGURED', `pool "${poolId}" has an invalid compute provider binding`, {
        poolId,
        ...diag.summary,
        reason: diag.reason ?? 'invalid_binding_json',
      });
    }
    throw new ComputePoolError('PROVIDER_UNCONFIGURED', `pool "${poolId}" has no bound compute provider`, { poolId, reason: 'no_binding' });
  };

  const requireInstance = (resourceUid: string): ComputeInstanceRecord => {
    const record = store.readInstance(resourceUid);
    if (!record) {
      throw new ComputePoolError('RESOURCE_NOT_FOUND', `no compute resource is known as "${resourceUid}"`, { resourceUid });
    }
    return record;
  };

  const assertPoolMatch = (instance: ComputeInstanceRecord, poolId: string): void => {
    if (instance.poolId === poolId) return;
    throw invalidComputeInput(`resource "${instance.resourceUid}" belongs to pool "${instance.poolId}", not "${poolId}"`, {
      resourceUid: instance.resourceUid,
      poolId,
      actualPoolId: instance.poolId,
    });
  };

  const terminalError = (instance: ComputeInstanceRecord, action: ComputeOpAction): ComputePoolError =>
    new ComputePoolError('RESOURCE_TERMINAL', `resource "${instance.resourceUid}" is destroyed; ${action} is no longer possible`, {
      resourceUid: instance.resourceUid,
      poolId: instance.poolId,
      state: instance.state,
      action,
    });

  const revisionConflict = (instance: ComputeInstanceRecord, expectedRevision: number): ComputePoolError =>
    new ComputePoolError('REVISION_CONFLICT', `resource "${instance.resourceUid}" is at revision ${instance.revision}, not ${expectedRevision}`, {
      resourceUid: instance.resourceUid,
      expectedRevision,
      actualRevision: instance.revision,
    });

  const operationInFlight = (resourceUid: string, open: readonly ComputeOperationRecord[]): ComputePoolError =>
    new ComputePoolError('OPERATION_IN_FLIGHT', `resource "${resourceUid}" already has an unresolved operation`, {
      resourceUid,
      open: open.map((operation) => ({ operationId: operation.id, action: operation.action, state: operation.state })),
    });

  const mergeReason = (...parts: readonly (string | null | undefined)[]): string | null => {
    const kept = parts.filter((part): part is string => typeof part === 'string' && part.length > 0);
    return kept.length > 0 ? kept.join(' | ') : null;
  };

  // What a read actually said, kept as evidence on the operation record: the state the provider
  // reported, its own instant, and whatever proof it volunteered.
  const describeObservation = (status: ProviderStatusResult): string => {
    const proof = typeof status.evidence === 'string' && status.evidence.length > 0 ? ` ${status.evidence}` : '';
    return `observed:${status.state}@${status.observedAt}${proof}`;
  };

  const intentHashFor = (resourceUid: string, action: ComputeOpAction, expectedRevision: number): string =>
    createHash('sha256').update(JSON.stringify([resourceUid, action, expectedRevision])).digest('hex');

  const assertSameIntent = (
    existing: ComputeOperationRecord,
    intentHash: string,
    requested: { resourceUid: string; action: ComputeOpAction; expectedRevision: number },
  ): void => {
    if (existing.intentHash === intentHash) return;
    // The detail is exactly the intent triple the hash is built from — never the binding, never a
    // secret, and never the caller's AbortSignal.
    const intentOf = (source: { resourceUid: string; action: ComputeOpAction; expectedRevision: number }) => ({
      resourceUid: source.resourceUid,
      action: source.action,
      expectedRevision: source.expectedRevision,
    });
    throw new ComputePoolError('OPERATION_CONFLICT', `operation id "${existing.id}" is already bound to a different intent`, {
      operationId: existing.id,
      recorded: intentOf(existing),
      requested: intentOf(requested),
    });
  };

  const handleFor = (
    operation: ComputeOperationRecord,
    flags: { replayed?: boolean; merged?: boolean } = {},
  ): ComputeOpHandle => ({
    operation,
    instance: requireInstance(operation.resourceUid),
    replayed: flags.replayed === true,
    merged: flags.merged === true,
  });

  const markVerification = (resourceUid: string, reason: string): ComputeInstanceRecord => {
    const instance = requireInstance(resourceUid);
    if (instance.needsVerification && instance.verificationReason === reason) return instance;
    return writeInstance({ ...instance, needsVerification: true, verificationReason: reason });
  };

  const clearVerificationRecord = (instance: ComputeInstanceRecord, observedAt: string): ComputeInstanceRecord => {
    if (!instance.needsVerification && instance.verificationReason == null) {
      return { ...instance, observedAt };
    }
    return { ...instance, observedAt, needsVerification: false, verificationReason: null };
  };

  // Pure observation transition: computes the next authoritative instance record without mutating
  // storage, so the caller can commit instance + operation settlement in one atomic transaction.
  const nextInstanceForObservation = (
    instance: ComputeInstanceRecord,
    observed: ComputeInstanceState,
    observedAt: string,
  ): ComputeInstanceRecord => {
    if (isTerminalInstanceState(instance.state)) {
      // An out-of-band report that a destroyed resource is alive again cannot revive the
      // resourceUid: keep the terminal state and leave the conflict as verification evidence.
      if (observed === instance.state) return clearVerificationRecord(instance, observedAt);
      return { ...instance, observedAt, needsVerification: true, verificationReason: 'terminal_state_conflict' };
    }
    if (observed === instance.state) return clearVerificationRecord(instance, observedAt);
    if (!canTransitionInstanceState(instance.state, observed)) {
      return { ...instance, observedAt, needsVerification: true, verificationReason: 'illegal_transition' };
    }
    return {
      ...instance,
      state: observed,
      revision: instance.revision + 1,
      observedAt,
      needsVerification: false,
      verificationReason: null,
    };
  };

  // Atomic synchronous settlement boundary: commits the instance observation (with revision CAS
  // on `confirmed`) and the terminal operation state in one SQLite write transaction.
  const commitSettlement = (
    operation: ComputeOperationRecord,
    observed: ComputeInstanceState,
    terminalBuilder: (nextInstance: ComputeInstanceRecord) => ComputeOperationRecord,
  ): { operation: ComputeOperationRecord; instance: ComputeInstanceRecord } => inStoreTx(() => {
    const current = requireInstance(operation.resourceUid);
    const nextInstance = nextInstanceForObservation(current, observed, nowIso());
    const terminalOp = terminalBuilder(nextInstance);
    if (store.settleOperation) {
      const settled = store.settleOperation(nextInstance, terminalOp);
      return { operation: settled, instance: requireInstance(operation.resourceUid) };
    }
    if (terminalOp.state === 'confirmed' && current.revision !== operation.expectedRevision) {
      throw revisionConflict(current, operation.expectedRevision);
    }
    const savedInstance = writeInstance(nextInstance);
    const savedOperation = writeOperation(terminalOp);
    return { operation: savedOperation, instance: savedInstance };
  });

  const verificationReasonFor = (provider: ComputeProvider): string =>
    provider.capabilities.idempotentOps ? 'provider_status_not_authoritative' : 'idempotent_ops_unsupported';

  const unsettledVerification = (provider: ComputeProvider): boolean =>
    !provider.capabilities.idempotentOps || !provider.capabilities.authoritativeStatus;

  // Turns one provider answer into the operation's next state. `confirmed` is the only outcome
  // allowed to move the authoritative resource state, committed atomically via `settleOperation`.
  const settle = (operation: ComputeOperationRecord, result: ProviderOpResult): ComputeOpHandle => {
    const outcome = isProviderOpOutcome(result?.outcome) ? result.outcome : 'unknown';
    const base: ComputeOperationRecord = {
      ...operation,
      providerOpRef: result?.providerOpRef ?? operation.providerOpRef,
      reason: mergeReason(operation.reason, result?.reason, result?.error),
      nextAt: null,
      updatedAt: nowIso(),
    };
    if (outcome === 'confirmed') {
      const observed = isComputeInstanceState(result?.observedState) ? result.observedState : impliedStateForAction(operation.action);
      const { operation: settled, instance } = commitSettlement(operation, observed, (nextInstance) => ({
        ...base,
        state: nextInstance.verificationReason === 'terminal_state_conflict' || nextInstance.verificationReason === 'illegal_transition'
          ? 'refused'
          : 'confirmed',
      }));
      return { operation: settled, instance, replayed: false, merged: false };
    }
    if (outcome === 'refused') {
      return { operation: writeOperation({ ...base, state: 'refused' }), instance: requireInstance(operation.resourceUid), replayed: false, merged: false };
    }
    if (outcome === 'pending') {
      return { operation: writeOperation({ ...base, state: 'pending' }), instance: requireInstance(operation.resourceUid), replayed: false, merged: false };
    }
    // Unknown (or an unreadable outcome): never guess. When the provider cannot absorb a repeated
    // side effect, or cannot be asked authoritatively, the resource is flagged for a human instead.
    const provider = configuredProvider(operation.poolId);
    return inStoreTx(() => {
      const instance = provider && unsettledVerification(provider)
        ? markVerification(operation.resourceUid, verificationReasonFor(provider))
        : requireInstance(operation.resourceUid);
      return { operation: writeOperation({ ...base, state: 'unknown' }), instance, replayed: false, merged: false };
    });
  };

  const sendAttempt = (operation: ComputeOperationRecord, recovered: boolean, signal?: AbortSignal): Promise<ComputeOpHandle> => {
    const provider = requireProvider(operation.poolId);
    if (recovered && !provider.capabilities.idempotentOps) {
      // The attempt was recorded but never acknowledged. A provider that cannot absorb a repeated
      // side effect is not asked again on a guess: the record waits, flagged for verification.
      const heldHandle = inStoreTx(() => {
        const instance = markVerification(operation.resourceUid, 'idempotent_ops_unsupported');
        const held = writeOperation({
          ...operation,
          state: 'unknown',
          reason: mergeReason(operation.reason, 'unsent_operation_unverifiable'),
          nextAt: null,
          updatedAt: nowIso(),
        });
        return { operation: held, instance, replayed: false, merged: false };
      });
      return Promise.resolve(heldHandle);
    }

    // Persist `queued` intent synchronously and release the SQLite transaction BEFORE awaiting
    // any external provider call so no database lock is ever held across network I/O.
    const started = writeOperation({ ...operation, state: 'queued', nextAt: null, updatedAt: nowIso() });
    if (started.state !== 'queued') {
      return Promise.resolve(handleFor(started, { replayed: true }));
    }
    const attempt = (async (): Promise<ComputeOpHandle> => {
      let result: ProviderOpResult;
      try {
        const request = { resourceUid: started.resourceUid, operationId: started.id, expectedRevision: started.expectedRevision };
        result = await provider[started.action](request, signal);
      } catch (error) {
        result = { outcome: 'unknown', error: describeFailure(error) };
      }
      return settle(started, result);
    })();
    const tracked: Promise<ComputeOpHandle> = attempt.then(
      (handle) => {
        if (inFlight.get(operation.resourceUid) === tracked) inFlight.delete(operation.resourceUid);
        return handle;
      },
      (error: unknown) => {
        if (inFlight.get(operation.resourceUid) === tracked) inFlight.delete(operation.resourceUid);
        throw error;
      },
    );
    inFlight.set(operation.resourceUid, tracked);
    return tracked;
  };

  // A request that folds into an attempt already under way reports itself as merged and returns
  // the very operation the first caller will see.
  const mergeInto = async (resourceUid: string, fallback: ComputeOperationRecord): Promise<ComputeOpHandle> => {
    const flying = inFlight.get(resourceUid);
    if (flying) return { ...(await flying), merged: true };
    return handleFor(fallback, { merged: true });
  };

  const validateRequest = (input: LifecycleRequest | undefined, action: ComputeOpAction): NormalizedIntent => {
    const resourceUid = requireComputeId(input?.resourceUid, 'resourceUid');
    const operationId = requireComputeId(input?.operationId, 'operationId');
    const expectedRevision = requireExpectedRevision(input?.expectedRevision);
    const poolId = requireComputeId(input?.poolId, 'poolId');
    return { poolId, resourceUid, operationId, expectedRevision, action, signal: input?.signal };
  };

  const issueOperation = async (intent: NormalizedIntent): Promise<ComputeOpHandle> => {
    if (!isComputeOpAction(intent.action)) throw invalidComputeInput('action must be wake, sleep or destroy', { field: 'action' });
    const intentHash = intentHashFor(intent.resourceUid, intent.action, intent.expectedRevision);

    const recorded = store.readOperation(intent.operationId);
    if (recorded) {
      assertSameIntent(recorded, intentHash, intent);
      if (!isOpenComputeOpState(recorded.state)) return handleFor(recorded, { replayed: true });
      if (inFlight.has(intent.resourceUid)) return mergeInto(intent.resourceUid, recorded);
      // `pending`/`unknown` may already have reached the provider: report, never resend.
      if (recorded.state !== 'queued') return handleFor(recorded, { replayed: true });
      // `queued` and not under way: the attempt was written but never acknowledged, so a provider
      // that can absorb a repeat is asked again and one that cannot is flagged by `sendAttempt`.
      return sendAttempt(recorded, true, intent.signal);
    }

    const instance = requireInstance(intent.resourceUid);
    assertPoolMatch(instance, intent.poolId);
    if (isTerminalInstanceState(instance.state)) throw terminalError(instance, intent.action);
    if (instance.revision !== intent.expectedRevision) throw revisionConflict(instance, intent.expectedRevision);
    const provider = requireProvider(intent.poolId);
    if (!providerSupportsAction(provider, intent.action)) {
      throw new ComputePoolError('PROVIDER_UNSUPPORTED_ACTION', `provider "${provider.kind}" cannot ${intent.action} a resource`, {
        poolId: intent.poolId,
        kind: provider.kind,
        action: intent.action,
      });
    }
    const open = store.listOperations({ resourceUid: intent.resourceUid, openOnly: true });
    if (open.length > 0) throw operationInFlight(intent.resourceUid, open);

    const createdAt = nowIso();
    const fresh: ComputeOperationRecord = {
      id: intent.operationId,
      poolId: intent.poolId,
      resourceUid: intent.resourceUid,
      expectedRevision: intent.expectedRevision,
      action: intent.action,
      state: 'queued',
      intentHash,
      providerOpRef: null,
      reason: null,
      nextAt: null,
      createdAt,
      updatedAt: createdAt,
    };
    return sendAttempt(fresh, false, intent.signal);
  };

  const requestSleep = (input: LifecycleRequest): Promise<ComputeOpHandle> =>
    issueOperation(validateRequest(input, 'sleep'));

  const requestWake = async (input: LifecycleRequest): Promise<ComputeOpHandle> => {
    const intent = validateRequest(input, 'wake');
    const intentHash = intentHashFor(intent.resourceUid, intent.action, intent.expectedRevision);

    const recorded = store.readOperation(intent.operationId);
    if (recorded) {
      assertSameIntent(recorded, intentHash, intent);
      if (!isOpenComputeOpState(recorded.state)) return handleFor(recorded, { replayed: true });
      if (inFlight.has(intent.resourceUid)) return mergeInto(intent.resourceUid, recorded);
      if (recorded.state !== 'queued') return handleFor(recorded, { replayed: true });
    }

    const open = store
      .listOperations({ resourceUid: intent.resourceUid, openOnly: true })
      .filter((operation) => operation.id !== intent.operationId);
    const destroying = open.find((operation) => operation.action === 'destroy');
    if (destroying) throw operationInFlight(intent.resourceUid, open);
    const wakening = open.find((operation) => operation.action === 'wake');
    // A demand that arrives while a wake is already under way IS that wake.
    if (wakening) return mergeInto(intent.resourceUid, wakening);

    const instance = requireInstance(intent.resourceUid);
    assertPoolMatch(instance, intent.poolId);
    if (isTerminalInstanceState(instance.state)) throw terminalError(instance, intent.action);
    if (instance.revision !== intent.expectedRevision) throw revisionConflict(instance, intent.expectedRevision);

    const sleeping = open.find((operation) => operation.action === 'sleep');
    if (sleeping) {
      const flying = inFlight.get(intent.resourceUid);
      if (flying) {
        // Let the attempt finish before deciding: it cannot be called back off the wire.
        try {
          await flying;
        } catch {
          // The attempt reports its own failure through the record; the wake decides from state.
        }
      } else if (sleeping.state === 'queued') {
        // Never sent: the new demand cancels it outright, without asking the provider anything.
        writeOperation({
          ...sleeping,
          state: 'cancelled',
          reason: mergeReason(sleeping.reason, 'superseded_by_wake'),
          nextAt: null,
          updatedAt: nowIso(),
        });
      } else {
        // Already on the wire (or its fate is unknown): ask for the authoritative state first, so
        // the wake never races a sleep nobody can account for.
        await reconcileOperation(sleeping.id, intent.signal);
      }
    }

    const current = requireInstance(intent.resourceUid);
    if (isTerminalInstanceState(current.state)) throw terminalError(current, intent.action);
    // A sleep whose fate could not be settled still owns the resource: refusing the wake is
    // honest, and the caller retries once someone has verified the machine.
    const stillOpen = store
      .listOperations({ resourceUid: intent.resourceUid, openOnly: true })
      .filter((operation) => operation.id !== intent.operationId);
    if (stillOpen.length > 0) throw operationInFlight(intent.resourceUid, stillOpen);
    if (current.state === 'active') {
      // The demand is already satisfied. Record why no wake reached the provider, so a caller can
      // tell "nothing to do" apart from "we asked and it failed".
      const createdAt = nowIso();
      return {
        operation: writeOperation({
          id: intent.operationId,
          poolId: current.poolId,
          resourceUid: intent.resourceUid,
          expectedRevision: intent.expectedRevision,
          action: 'wake',
          state: 'cancelled',
          intentHash,
          providerOpRef: null,
          reason: 'already_active',
          nextAt: null,
          createdAt,
          updatedAt: createdAt,
        }),
        instance: current,
        replayed: false,
        merged: false,
      };
    }
    // The engine's own reconcile may have advanced the revision since the request arrived; the
    // wake is then issued against the state just observed, which is what a correct caller would do
    // after noticing it moved. An unrelated revision change still fails the CAS above.
    return issueOperation({ ...intent, expectedRevision: current.revision });
  };

  const requestWakeForPool = async (input: PoolWakeRequest): Promise<PoolWakeOutcome[]> => {
    const poolId = requireComputeId(input?.poolId, 'poolId');
    if (!Array.isArray(input?.requests) || input.requests.length === 0) {
      throw invalidComputeInput('requests must be a non-empty array of wake requests', { field: 'requests' });
    }
    // No de-duplication here: two entries for one resource meet the same open operation and the
    // same in-flight attempt, and merge into a single provider call by the rule above.
    const settled = await Promise.allSettled(
      input.requests.map(async (item): Promise<PoolWakeOutcome> => {
        const resourceUid = requireComputeId(item?.resourceUid, 'resourceUid');
        try {
          const handle = await requestWake({
            poolId,
            resourceUid,
            operationId: requireComputeId(item?.operationId, 'operationId'),
            expectedRevision: requireExpectedRevision(item?.expectedRevision),
            signal: input.signal,
          });
          return { resourceUid, handle, error: null };
        } catch (error) {
          return { resourceUid, handle: null, error: toErrorSummary(error) };
        }
      }),
    );
    return settled.map((result, index) => {
      if (result.status === 'fulfilled') return result.value;
      const resourceUid = typeof input.requests[index]?.resourceUid === 'string' ? input.requests[index]!.resourceUid : '';
      return { resourceUid, handle: null, error: toErrorSummary(result.reason) };
    });
  };

  const gatherFacts = async (poolId: string, resourceUid: string): Promise<ComputePoolGuardFacts | null> => {
    if (!parkGuardFacts) return null;
    try {
      return await parkGuardFacts({ poolId, resourceUid });
    } catch {
      // An unreadable occupancy source blocks a park or a destroy; it never opens one.
      return null;
    }
  };

  const requestDestroy = async (input: DestroyRequest): Promise<ComputeOpHandle> => {
    const intent = validateRequest(input, 'destroy');
    const authorization = input?.authorization;
    if (authorization?.authorized !== true) {
      throw new ComputePoolError('DESTROY_FORBIDDEN', `destroying "${intent.resourceUid}" needs an explicit authorization`, {
        resourceUid: intent.resourceUid,
        poolId: intent.poolId,
        reason: 'authorization_missing',
      });
    }
    const evidence = typeof authorization.rebuildableEvidence === 'string' ? authorization.rebuildableEvidence.trim() : '';
    if (evidence.length === 0) {
      throw new ComputePoolError('DESTROY_FORBIDDEN', `destroying "${intent.resourceUid}" needs non-empty rebuildable evidence`, {
        resourceUid: intent.resourceUid,
        poolId: intent.poolId,
        reason: 'rebuildable_evidence_missing',
      });
    }
    const intentHash = intentHashFor(intent.resourceUid, intent.action, intent.expectedRevision);
    const recorded = store.readOperation(intent.operationId);
    if (recorded) {
      assertSameIntent(recorded, intentHash, intent);
      if (!isOpenComputeOpState(recorded.state)) return handleFor(recorded, { replayed: true });
      if (inFlight.has(intent.resourceUid)) return mergeInto(intent.resourceUid, recorded);
      if (recorded.state !== 'queued') return handleFor(recorded, { replayed: true });
    }
    const instance = requireInstance(intent.resourceUid);
    assertPoolMatch(instance, intent.poolId);
    if (isTerminalInstanceState(instance.state)) throw terminalError(instance, intent.action);

    const facts = await gatherFacts(intent.poolId, intent.resourceUid);
    // The destroy's own retry is not occupancy: an operation with this very id is the same intent.
    const openOperations = store
      .listOperations({ resourceUid: intent.resourceUid, openOnly: true })
      .filter((operation) => operation.id !== intent.operationId).length;
    const blocks = orderBlocks(occupancyBlocks(facts, openOperations));
    if (blocks.length > 0) {
      throw new ComputePoolError('PARK_BLOCKED', `resource "${intent.resourceUid}" is still occupied (${blocks.join(', ')})`, {
        resourceUid: intent.resourceUid,
        poolId: intent.poolId,
        blocks,
      });
    }
    return issueOperation(intent);
  };

  const evaluateParkFor = async (
    input: { poolId: string; resourceUid: string },
    excludeOperationId?: string,
  ): Promise<ParkEligibility> => {
    const poolId = requireComputeId(input?.poolId, 'poolId');
    const resourceUid = requireComputeId(input?.resourceUid, 'resourceUid');
    const instance = requireInstance(resourceUid);
    assertPoolMatch(instance, poolId);
    // A destroyed resource can never be parked again: say so instead of reporting gate reasons
    // that sound like the machine is merely busy.
    if (isTerminalInstanceState(instance.state)) throw terminalError(instance, 'sleep');
    const facts = await gatherFacts(poolId, resourceUid);
    const openOperations = store
      .listOperations({ resourceUid, openOnly: true })
      .filter((operation) => operation.id !== excludeOperationId).length;
    return evaluateParkEligibility({
      state: instance.state,
      lastIdleAt: instance.lastIdleAt,
      openOperations,
      facts,
      nowMs: nowMs(),
      idleParkMs,
    });
  };

  const evaluatePark = (input: { poolId: string; resourceUid: string }): Promise<ParkEligibility> =>
    evaluateParkFor(input);

  const requestPark = async (input: LifecycleRequest): Promise<ComputeOpHandle> => {
    const intent = validateRequest(input, 'sleep');
    const intentHash = intentHashFor(intent.resourceUid, intent.action, intent.expectedRevision);
    const recorded = store.readOperation(intent.operationId);
    if (recorded) {
      assertSameIntent(recorded, intentHash, intent);
      if (!isOpenComputeOpState(recorded.state)) return handleFor(recorded, { replayed: true });
      if (inFlight.has(intent.resourceUid)) return mergeInto(intent.resourceUid, recorded);
      if (recorded.state !== 'queued') return handleFor(recorded, { replayed: true });
    }
    const eligibility = await evaluateParkFor(
      { poolId: intent.poolId, resourceUid: intent.resourceUid },
      recorded?.state === 'queued' ? intent.operationId : undefined,
    );
    if (!eligibility.eligible) {
      throw new ComputePoolError('PARK_BLOCKED', `resource "${intent.resourceUid}" cannot be parked (${eligibility.blocks.join(', ')})`, {
        resourceUid: intent.resourceUid,
        poolId: intent.poolId,
        blocks: eligibility.blocks,
        idleMs: eligibility.idleMs,
        requiredIdleMs: eligibility.requiredIdleMs,
      });
    }
    return issueOperation(intent);
  };

  const reconcileOperation = async (operationId: string, signal?: AbortSignal): Promise<ReconcileOutcome> => {
    const id = requireComputeId(operationId, 'operationId');
    const operation = store.readOperation(id);
    if (!operation) {
      throw new ComputePoolError('RESOURCE_NOT_FOUND', `no compute operation is recorded as "${id}"`, { operationId: id });
    }
    if (isTerminalComputeOpState(operation.state)) {
      return {
        operationId: id,
        resourceUid: operation.resourceUid,
        operation,
        state: operation.state,
        settled: true,
        instance: store.readInstance(operation.resourceUid),
        error: null,
      };
    }

    const provider = configuredProvider(operation.poolId);
    if (!provider) {
      // A pool whose provider is gone keeps its records: the operation is held open and the
      // resource is flagged, rather than silently cancelled or reopened.
      return inStoreTx(() => {
        const instance = markVerification(operation.resourceUid, 'provider_unconfigured');
        const held = writeOperation({
          ...operation,
          state: 'unknown',
          reason: mergeReason(operation.reason, 'provider_unconfigured'),
          nextAt: null,
          updatedAt: nowIso(),
        });
        return { operationId: id, resourceUid: operation.resourceUid, operation: held, state: held.state, settled: false, instance, error: null };
      });
    }

    let status: ProviderStatusResult;
    try {
      status = await provider.status(operation.resourceUid, signal);
    } catch (error) {
      status = { state: 'unknown', observedAt: nowIso(), error: describeFailure(error) };
    }
    const observed = status?.state;
    if (isProviderStatusFailure(status) || !isComputeInstanceState(observed)) {
      // A failed read is not a state. Keep the record open, say the read failed, flag the resource.
      return inStoreTx(() => {
        const instance = markVerification(operation.resourceUid, 'status_read_failed');
        const held = writeOperation({
          ...operation,
          state: operation.state === 'queued' ? 'unknown' : operation.state,
          reason: mergeReason(operation.reason, 'status_read_failed', status?.error),
          nextAt: null,
          updatedAt: nowIso(),
        });
        return { operationId: id, resourceUid: operation.resourceUid, operation: held, state: held.state, settled: false, instance, error: null };
      });
    }
    if (!provider.capabilities.authoritativeStatus) {
      // Evidence, not truth: record what was seen and leave the decision to a human.
      return inStoreTx(() => {
        const instance = markVerification(operation.resourceUid, 'provider_status_not_authoritative');
        const held = writeOperation({
          ...operation,
          state: 'unknown',
          reason: mergeReason(operation.reason, 'not_authoritative', describeObservation(status)),
          nextAt: null,
          updatedAt: nowIso(),
        });
        return { operationId: id, resourceUid: operation.resourceUid, operation: held, state: held.state, settled: false, instance, error: null };
      });
    }
    if (observed === 'unknown') {
      return inStoreTx(() => {
        const instance = markVerification(operation.resourceUid, 'provider_status_unknown');
        const held = writeOperation({
          ...operation,
          state: 'unknown',
          reason: mergeReason(operation.reason, 'status_unknown', describeObservation(status)),
          nextAt: null,
          updatedAt: nowIso(),
        });
        return { operationId: id, resourceUid: operation.resourceUid, operation: held, state: held.state, settled: false, instance, error: null };
      });
    }

    const { operation: settled, instance } = commitSettlement(operation, observed, (nextInstance) => {
      const matchesIntent = observed === impliedStateForAction(operation.action)
        && nextInstance.verificationReason !== 'terminal_state_conflict'
        && nextInstance.verificationReason !== 'illegal_transition';
      if (matchesIntent) {
        return {
          ...operation,
          state: 'confirmed',
          reason: mergeReason(operation.reason, 'reconciled_confirmed', describeObservation(status)),
          nextAt: null,
          updatedAt: nowIso(),
        };
      }
      // The authoritative state is not what this operation asked for, so it can no longer take
      // effect. Closing it (instead of leaving it open) frees the resource for the next operation.
      return {
        ...operation,
        state: 'refused',
        reason: mergeReason(operation.reason, 'observation_contradicts_intent', describeObservation(status)),
        nextAt: null,
        updatedAt: nowIso(),
      };
    });
    return {
      operationId: id,
      resourceUid: operation.resourceUid,
      operation: settled,
      state: settled.state,
      settled: true,
      instance,
      error: null,
    };
  };

  const reconcilePool = async (poolId: string, signal?: AbortSignal): Promise<ReconcileOutcome[]> => {
    const pool = requireComputeId(poolId, 'poolId');
    const open = store.listOperations({ poolId: pool, openOnly: true });
    // Isolated per resource and run together: one provider that cannot be reached must not hold
    // its pool-mates back.
    const settled = await Promise.allSettled(open.map((operation) => reconcileOperation(operation.id, signal)));
    return settled.map((result, index) => {
      const operation = open[index]!;
      if (result.status === 'fulfilled') return result.value;
      return {
        operationId: operation.id,
        resourceUid: operation.resourceUid,
        operation,
        state: operation.state,
        settled: false,
        instance: store.readInstance(operation.resourceUid),
        error: toErrorSummary(result.reason),
      };
    });
  };

  const viewOf = (record: ComputeInstanceRecord): ComputeInstanceView => ({
    instance: record,
    providerConfigured: configuredProvider(record.poolId) != null,
    openOperation: store.listOperations({ resourceUid: record.resourceUid, openOnly: true })[0] ?? null,
  });

  return {
    providerConfigured(poolId) {
      return configuredProvider(requireComputeId(poolId, 'poolId')) != null;
    },
    registerInstance(input) {
      const poolId = requireComputeId(input?.poolId, 'poolId');
      const resourceUid = requireComputeId(input?.resourceUid, 'resourceUid');
      if (!isComputeInstanceState(input?.state)) {
        throw invalidComputeInput('state must be one of active, parked, destroyed, unknown', { field: 'state', value: input?.state });
      }
      const machineUid = input.machineUid == null ? null : requireComputeId(input.machineUid, 'machineUid');
      const revision = input.revision === undefined ? 1 : requireNonNegativeInteger(input.revision, 'revision');
      const lastIdleAt = input.lastIdleAt == null ? null : requireInstant(input.lastIdleAt, 'lastIdleAt');
      const observedAt = input.observedAt === undefined ? nowIso() : requireInstant(input.observedAt, 'observedAt');
      // Registering must not be a second way to move state: an existing resourceUid is refused.
      // A migration that adopts legacy rows writes through the store port instead.
      if (store.readInstance(resourceUid)) {
        throw invalidComputeInput(`compute resource "${resourceUid}" is already registered`, { resourceUid, reason: 'already_registered' });
      }
      return writeInstance({
        poolId,
        resourceUid,
        machineUid,
        state: input.state,
        revision,
        lastIdleAt,
        observedAt,
        needsVerification: false,
        verificationReason: null,
      });
    },
    markIdle(resourceUid, atMs) {
      const instance = requireInstance(requireComputeId(resourceUid, 'resourceUid'));
      const idleAt = atMs === undefined ? nowMs() : atMs;
      if (!Number.isFinite(idleAt)) throw invalidComputeInput('atMs must be a finite epoch time in milliseconds', { field: 'atMs' });
      return writeInstance({ ...instance, lastIdleAt: iso(idleAt) });
    },
    getInstance(resourceUid) {
      const record = store.readInstance(requireComputeId(resourceUid, 'resourceUid'));
      return record ? viewOf(record) : null;
    },
    listInstances(poolId) {
      const records = store.listInstances(poolId === undefined ? undefined : requireComputeId(poolId, 'poolId'));
      return records.map(viewOf);
    },
    getOperation(operationId) {
      return store.readOperation(requireComputeId(operationId, 'operationId'));
    },
    listOperations(query) {
      return store.listOperations(query);
    },
    requestSleep,
    requestWake,
    requestWakeForPool,
    requestDestroy,
    evaluatePark,
    requestPark,
    reconcileOperation,
    reconcilePool,
  };
}

function toErrorSummary(error: unknown): { code: ComputePoolErrorCode | null; message: string } {
  if (error instanceof ComputePoolError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: null, message: error.message };
  return { code: null, message: String(error) };
}
