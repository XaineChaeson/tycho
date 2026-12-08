// Guards against the compute-pool engine losing control of a resource's lifecycle: reviving a
// destroyed resource, sending a second side effect for one intent, acting on a stale revision,
// parking a machine something still needs, or settling an operation on a guess instead of on an
// authoritative provider answer. Every case runs on a fake provider, a virtual clock and the
// in-memory store, so nothing here touches a real cluster, a real clock or a real ledger.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ComputePoolError,
  DEFAULT_IDLE_PARK_MS,
  impliedStateForAction,
  providerCapabilities,
  type ComputeOpAction,
  type ComputePoolErrorCode,
  type ComputeProvider,
  type ComputeInstanceState,
  type ProviderBinding,
  type ProviderCapabilities,
  type ProviderOpRequest,
  type ProviderOpResult,
  type ProviderStatusResult,
} from '../shared/compute-provider.ts';
import {
  createComputePool,
  createMemoryComputePoolStore,
  evaluateParkEligibility,
  type ComputeInstanceRecord,
  type ComputeOperationRecord,
  type ComputePool,
  type ComputePoolGuardFacts,
  type ComputePoolStore,
  type LifecycleRequest,
  type ParkBlockReason,
  type ParkEligibilityInput,
} from '../service/compute-pool.ts';
import { createComputeProviderRegistry, describeBinding } from '../service/compute-providers.ts';

const POOL = 'pool-a';
const RESOURCE = 'res-1';
const AUTHORIZATION = { authorized: true, rebuildableEvidence: 'image + cloud-init profile' };
const EMPTY_FACTS: ComputePoolGuardFacts = { activeRuns: 0, unfinishedDependentWork: 0, pendingOutputs: 0, scheduledWakes: 0 };
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function virtualClock(startMs = T0) {
  let current = startMs;
  return {
    now: () => current,
    at: () => current,
    advance: (ms: number) => { current += ms; },
  };
}

function deferred() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

type StatusScript = ProviderStatusResult | Error | ((resourceUid: string) => ProviderStatusResult | Error);

interface FakeProvider extends ComputeProvider {
  readonly calls: { action: ComputeOpAction; request: ProviderOpRequest }[];
  readonly statusCalls: string[];
  statusOutcome: StatusScript;
  opOutcomes: Partial<Record<ComputeOpAction, ProviderOpResult | Error>>;
  gate: { promise: Promise<void>; resolve: () => void } | null;
}

function fakeProvider(options: { kind?: string; capabilities?: Partial<ProviderCapabilities> } = {}): FakeProvider {
  const provider: FakeProvider = {
    kind: options.kind ?? 'fake',
    capabilities: providerCapabilities(options.capabilities),
    calls: [],
    statusCalls: [],
    statusOutcome: { state: 'unknown', observedAt: iso(T0) },
    opOutcomes: {},
    gate: null,
    async status(resourceUid) {
      provider.statusCalls.push(resourceUid);
      const script = typeof provider.statusOutcome === 'function' ? provider.statusOutcome(resourceUid) : provider.statusOutcome;
      if (script instanceof Error) throw script;
      return script;
    },
    async wake(request) { return run('wake', request); },
    async sleep(request) { return run('sleep', request); },
    async destroy(request) { return run('destroy', request); },
  };
  // The call is recorded synchronously, before the (optional) gate: a test can therefore observe
  // an attempt that is on the wire but not answered, which is the window a crash leaves behind.
  const run = async (action: ComputeOpAction, request: ProviderOpRequest): Promise<ProviderOpResult> => {
    provider.calls.push({ action, request });
    if (provider.gate) await provider.gate.promise;
    const outcome = provider.opOutcomes[action];
    if (outcome instanceof Error) throw outcome;
    return outcome ?? { outcome: 'confirmed', observedState: impliedStateForAction(action) };
  };
  return provider;
}

interface Fixture {
  readonly store: ComputePoolStore;
  readonly providers: Map<string, ComputeProvider>;
  readonly pool: ComputePool;
  readonly clock: ReturnType<typeof virtualClock>;
  restart(): ComputePool;
}

function fixture(options: {
  poolId?: string;
  provider?: ComputeProvider;
  store?: ComputePoolStore;
  facts?: ComputePoolGuardFacts | null | (() => ComputePoolGuardFacts | null);
  idleParkMs?: number;
} = {}): Fixture {
  const poolId = options.poolId ?? POOL;
  const clock = virtualClock();
  const store = options.store ?? createMemoryComputePoolStore();
  const providers = new Map<string, ComputeProvider>();
  if (options.provider) providers.set(poolId, options.provider);
  const factsOption = options.facts;
  const factsOf = (): ComputePoolGuardFacts | null =>
    typeof factsOption === 'function' ? factsOption() : factsOption ?? EMPTY_FACTS;
  const idleParkMs = options.idleParkMs ?? DEFAULT_IDLE_PARK_MS;
  const build = (): ComputePool => createComputePool({
    store,
    providerFor: (id) => providers.get(id) ?? null,
    parkGuardFacts: () => factsOf(),
    now: clock.now,
    idleParkMs,
  });
  return { store, providers, pool: build(), clock, restart: build };
}

function register(fix: Fixture, options: {
  resourceUid?: string;
  poolId?: string;
  state?: ComputeInstanceState;
  revision?: number;
  lastIdleAt?: string | null;
} = {}): ComputeInstanceRecord {
  return fix.pool.registerInstance({
    poolId: options.poolId ?? POOL,
    resourceUid: options.resourceUid ?? RESOURCE,
    machineUid: 'machine-1',
    state: options.state ?? 'active',
    revision: options.revision,
    lastIdleAt: options.lastIdleAt === undefined ? iso(fix.clock.at() - DEFAULT_IDLE_PARK_MS * 2) : options.lastIdleAt,
    observedAt: iso(fix.clock.at()),
  });
}

const lifecycle = (operationId: string, expectedRevision: number, resourceUid = RESOURCE): LifecycleRequest =>
  ({ poolId: POOL, resourceUid, operationId, expectedRevision });

// `assert.rejects` wants a validator, not a thrower: this returns a predicate that also explains
// itself when it fails.
function refuses(code: ComputePoolErrorCode, check?: (error: ComputePoolError) => void) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ComputePoolError, `expected ComputePoolError, got ${String(error)}`);
    assert.equal(error.code, code);
    check?.(error);
    return true;
  };
}

const actionsOf = (provider: FakeProvider): ComputeOpAction[] => provider.calls.map((call) => call.action);

// ---------------------------------------------------------------------------
// 1. Lifecycle transitions and the destroyed terminal state
// ---------------------------------------------------------------------------

test('the lifecycle moves active -> parked -> active, one revision per state change', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  const first = register(fix);
  assert.equal(first.state, 'active');
  assert.equal(first.revision, 1);

  const parked = await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(parked.operation.state, 'confirmed');
  assert.equal(parked.operation.providerOpRef, null);
  assert.equal(parked.instance.state, 'parked');
  assert.equal(parked.instance.revision, 2);

  const awake = await fix.pool.requestWake(lifecycle('wake-1', 2));
  assert.equal(awake.operation.state, 'confirmed');
  assert.equal(awake.instance.state, 'active');
  assert.equal(awake.instance.revision, 3);
  assert.deepEqual(actionsOf(provider), ['sleep', 'wake']);
  assert.deepEqual(provider.calls.map((call) => call.request.resourceUid), [RESOURCE, RESOURCE]);
});

test('active -> destroyed and parked -> destroyed both land in the terminal state', async () => {
  const active = fakeProvider();
  const fromActive = fixture({ provider: active });
  register(fromActive);
  const destroyed = await fromActive.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });
  assert.equal(destroyed.operation.state, 'confirmed');
  assert.equal(destroyed.instance.state, 'destroyed');
  assert.equal(destroyed.instance.revision, 2);

  const parkedProvider = fakeProvider();
  const fromParked = fixture({ provider: parkedProvider });
  register(fromParked);
  await fromParked.pool.requestSleep(lifecycle('sleep-1', 1));
  const later = await fromParked.pool.requestDestroy({ ...lifecycle('destroy-1', 2), authorization: AUTHORIZATION });
  assert.equal(later.instance.state, 'destroyed');
  assert.equal(later.instance.revision, 3);
  assert.deepEqual(actionsOf(parkedProvider), ['sleep', 'destroy']);
});

test('destroyed is terminal: no operation revives it and a conflicting report cannot either', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  await fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });

  await assert.rejects(fix.pool.requestWake(lifecycle('wake-1', 2)), refuses('RESOURCE_TERMINAL'));
  await assert.rejects(fix.pool.requestSleep(lifecycle('sleep-1', 2)), refuses('RESOURCE_TERMINAL'));
  await assert.rejects(
    fix.pool.requestDestroy({ ...lifecycle('destroy-2', 2), authorization: AUTHORIZATION }),
    refuses('RESOURCE_TERMINAL'),
  );
  assert.deepEqual(actionsOf(provider), ['destroy']);

  // An operation whose provider call failed stays open; an out-of-band destroy happens; then the
  // provider insists the resource is alive. The terminal state must survive, as evidence.
  const conflicting = fakeProvider();
  const second = fixture({ provider: conflicting });
  register(second);
  conflicting.opOutcomes.sleep = new Error('connection reset');
  const held = await second.pool.requestSleep(lifecycle('sleep-9', 1));
  assert.equal(held.operation.state, 'unknown');
  assert.equal(held.instance.state, 'active');
  // A capable provider is simply waiting for a read, so no alarm is raised yet.
  assert.equal(held.instance.needsVerification, false);

  second.store.writeInstance({ ...held.instance, state: 'destroyed', revision: 2 });
  conflicting.statusOutcome = { state: 'active', observedAt: iso(second.clock.at()) };
  const reconciled = await second.pool.reconcileOperation('sleep-9');
  assert.equal(reconciled.settled, true);

  const record = second.pool.getInstance(RESOURCE)!.instance;
  assert.equal(record.state, 'destroyed');
  assert.equal(record.revision, 2, 'a conflicting report must not move the revision');
  assert.equal(record.needsVerification, true);
  assert.equal(record.verificationReason, 'terminal_state_conflict');
  assert.equal(second.pool.getOperation('sleep-9')!.state, 'refused');
});

// ---------------------------------------------------------------------------
// 2. Idempotency, intent binding and the revision CAS
// ---------------------------------------------------------------------------

test('replaying one operationId with the same intent reaches the provider exactly once', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { state: 'parked' });

  const first = await fix.pool.requestWake(lifecycle('wake-1', 1));
  const replay = await fix.pool.requestWake(lifecycle('wake-1', 1));
  assert.equal(provider.calls.length, 1);
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.merged, false);
  assert.equal(replay.operation.id, first.operation.id);
  assert.equal(replay.operation.state, 'confirmed');
  assert.deepEqual(replay.instance, first.instance);
});

test('one operationId bound to a different intent is refused instead of reinterpreted', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  await fix.pool.requestSleep(lifecycle('op-1', 1));

  await assert.rejects(fix.pool.requestWake(lifecycle('op-1', 1)), refuses('OPERATION_CONFLICT', (error) => {
    assert.equal(error.detail.operationId, 'op-1');
    assert.deepEqual(error.detail.recorded, { resourceUid: RESOURCE, action: 'sleep', expectedRevision: 1 });
    assert.deepEqual(error.detail.requested, { resourceUid: RESOURCE, action: 'wake', expectedRevision: 1 });
  }));
  await assert.rejects(fix.pool.requestSleep(lifecycle('op-1', 2)), refuses('OPERATION_CONFLICT'));
  assert.equal(provider.calls.length, 1);
});

test('a stale expectedRevision is refused instead of acted on', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(fix.pool.getInstance(RESOURCE)!.instance.revision, 2);

  await assert.rejects(fix.pool.requestWake(lifecycle('wake-1', 1)), refuses('REVISION_CONFLICT', (error) => {
    assert.equal(error.detail.expectedRevision, 1);
    assert.equal(error.detail.actualRevision, 2);
  }));
  assert.equal(provider.calls.length, 1);
  assert.equal(fix.pool.getOperation('wake-1'), null);
});

test('a resource carries at most one unresolved operation', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending' };
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));

  await assert.rejects(fix.pool.requestSleep(lifecycle('sleep-2', 1)), refuses('OPERATION_IN_FLIGHT', (error) => {
    assert.deepEqual(error.detail.open, [{ operationId: 'sleep-1', action: 'sleep', state: 'pending' }]);
  }));
  assert.equal(provider.calls.length, 1);
  assert.equal(fix.pool.listOperations({ resourceUid: RESOURCE, openOnly: true }).length, 1);
});

// ---------------------------------------------------------------------------
// 3. Reconcile: settling sleep, wake and destroy after a crash or a lost answer
// ---------------------------------------------------------------------------

test('a pending sleep is settled by an authoritative read that advances state and revision', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending', providerOpRef: 'provider-op-7' };

  const requested = await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(requested.operation.state, 'pending');
  assert.equal(requested.operation.providerOpRef, 'provider-op-7');
  assert.equal(requested.operation.nextAt, null, 'the engine never invents a retry time');
  assert.equal(requested.instance.state, 'active');
  assert.equal(requested.instance.revision, 1);

  provider.statusOutcome = { state: 'parked', observedAt: iso(fix.clock.at()), evidence: 'hypervisor reports parked' };
  const settled = await fix.pool.reconcileOperation('sleep-1');
  assert.equal(settled.settled, true);
  assert.equal(settled.state, 'confirmed');
  assert.match(settled.operation.reason ?? '', /reconciled_confirmed \| observed:parked@/);
  assert.match(settled.operation.reason ?? '', /hypervisor reports parked/, 'what the read said is kept as evidence');  const record = fix.pool.getInstance(RESOURCE)!.instance;
  assert.equal(record.state, 'parked');
  assert.equal(record.revision, 2);
  assert.equal(provider.calls.length, 1, 'reconcile reads, it does not resend');
});

test('pending wake and pending destroy recover from a crash the same way', async () => {
  const wakeProvider = fakeProvider();
  const waking = fixture({ provider: wakeProvider });
  register(waking, { state: 'parked' });
  wakeProvider.opOutcomes.wake = { outcome: 'pending' };
  await waking.pool.requestWake(lifecycle('wake-1', 1));
  assert.equal(waking.pool.getInstance(RESOURCE)!.instance.state, 'parked');
  wakeProvider.statusOutcome = { state: 'active', observedAt: iso(waking.clock.at()) };
  assert.equal((await waking.pool.reconcileOperation('wake-1')).settled, true);
  assert.equal(waking.pool.getInstance(RESOURCE)!.instance.state, 'active');
  assert.equal(waking.pool.getInstance(RESOURCE)!.instance.revision, 2);

  const destroyProvider = fakeProvider();
  const destroying = fixture({ provider: destroyProvider });
  register(destroying);
  destroyProvider.opOutcomes.destroy = { outcome: 'pending' };
  await destroying.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });
  destroyProvider.statusOutcome = { state: 'destroyed', observedAt: iso(destroying.clock.at()) };
  assert.equal((await destroying.pool.reconcileOperation('destroy-1')).settled, true);
  assert.equal(destroying.pool.getInstance(RESOURCE)!.instance.state, 'destroyed');
  assert.equal(destroying.pool.getInstance(RESOURCE)!.instance.revision, 2);
  assert.equal(destroyProvider.calls.length, 1);
});

test('an unreadable status keeps the operation open: a read failure is not a state', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { state: 'parked' });
  provider.opOutcomes.wake = { outcome: 'unknown' };

  const requested = await fix.pool.requestWake(lifecycle('wake-1', 1));
  assert.equal(requested.operation.state, 'unknown');

  const thrown = new Error('tls handshake failed');
  provider.statusOutcome = thrown;
  const failed = await fix.pool.reconcileOperation('wake-1');
  assert.equal(failed.settled, false);
  assert.equal(failed.state, 'unknown');
  assert.match(fix.pool.getOperation('wake-1')!.reason ?? '', /status_read_failed \| tls handshake failed/);
  const record = fix.pool.getInstance(RESOURCE)!.instance;
  assert.equal(record.state, 'parked', 'a failed read must not fabricate a state');
  assert.equal(record.revision, 1);
  assert.equal(record.needsVerification, true);
  assert.equal(record.verificationReason, 'status_read_failed');

  // A provider that answers "I cannot tell" is not read as "it is fine" either.
  provider.statusOutcome = { state: 'unknown', observedAt: iso(fix.clock.at()) };
  const unsure = await fix.pool.reconcileOperation('wake-1');
  assert.equal(unsure.settled, false);
  assert.equal(fix.pool.getInstance(RESOURCE)!.instance.verificationReason, 'provider_status_unknown');
});

test('a state that contradicts the intent closes the operation instead of leaving it open', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending' };
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  provider.statusOutcome = { state: 'active', observedAt: iso(fix.clock.at()) };

  const settled = await fix.pool.reconcileOperation('sleep-1');
  assert.equal(settled.settled, true);
  assert.equal(settled.state, 'refused');
  assert.match(settled.operation!.reason ?? '', /observation_contradicts_intent \| observed:active@/);
  assert.equal(fix.pool.getInstance(RESOURCE)!.instance.state, 'active');
  assert.equal(fix.pool.getInstance(RESOURCE)!.instance.revision, 1, 'the state never moved');
  // The resource is free for the next operation, which is the point of closing it.
  const awake = await fix.pool.requestWake(lifecycle('wake-1', 1));
  assert.equal(awake.operation.state, 'cancelled');
  assert.equal(awake.operation.reason, 'already_active');
});

// ---------------------------------------------------------------------------
// 4. Providers that cannot absorb a repeat, or cannot be believed
// ---------------------------------------------------------------------------

test('idempotentOps:false never resends an unknown attempt; a read settles it instead', async () => {
  const provider = fakeProvider({ capabilities: { idempotentOps: false } });
  const fix = fixture({ provider });
  register(fix, { state: 'parked' });
  provider.opOutcomes.wake = new Error('connection reset');

  const attempt = await fix.pool.requestWake(lifecycle('wake-1', 1));
  assert.equal(attempt.operation.state, 'unknown');
  assert.equal(attempt.instance.needsVerification, true);
  assert.equal(attempt.instance.verificationReason, 'idempotent_ops_unsupported');
  assert.equal(provider.calls.length, 1);

  provider.statusOutcome = { state: 'active', observedAt: iso(fix.clock.at()) };
  const settled = await fix.pool.reconcileOperation('wake-1');
  assert.equal(settled.settled, true);
  assert.equal(fix.pool.getOperation('wake-1')!.state, 'confirmed');
  assert.equal(fix.pool.getInstance(RESOURCE)!.instance.state, 'active');
  assert.equal(provider.calls.length, 1, 'settling by observation must not resend the side effect');
});

test('authoritativeStatus:false records evidence but never advances the resource', async () => {
  const provider = fakeProvider({ capabilities: { authoritativeStatus: false } });
  const fix = fixture({ provider });
  register(fix, { state: 'parked' });
  provider.opOutcomes.wake = { outcome: 'unknown' };

  const attempt = await fix.pool.requestWake(lifecycle('wake-1', 1));
  assert.equal(attempt.operation.state, 'unknown');
  assert.equal(attempt.instance.needsVerification, true);
  assert.equal(attempt.instance.verificationReason, 'provider_status_not_authoritative');

  provider.statusOutcome = { state: 'active', observedAt: iso(fix.clock.at()) };
  const reconciled = await fix.pool.reconcileOperation('wake-1');
  assert.equal(reconciled.settled, false);
  const operation = fix.pool.getOperation('wake-1')!;
  assert.equal(operation.state, 'unknown');
  assert.match(operation.reason ?? '', /not_authoritative \| observed:active@/);
  const record = fix.pool.getInstance(RESOURCE)!.instance;
  assert.equal(record.state, 'parked');
  assert.equal(record.revision, 1);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.statusCalls.length, 1);
});

test('a crash between the attempt write and its answer: retry only when a repeat is harmless', async () => {
  const idempotent = fakeProvider();
  const soft = fixture({ provider: idempotent });
  register(soft, { state: 'parked' });
  const gate = deferred();
  idempotent.gate = { promise: gate.promise, resolve: gate.release };
  const orphan = soft.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(soft.pool.getOperation('sleep-1')!.state, 'queued');
  idempotent.gate = null;

  // A fresh engine over the same store: the attempt died with its process, so it is not in flight.
  const recovered = await soft.restart().requestSleep(lifecycle('sleep-1', 1));
  assert.equal(recovered.replayed, false);
  assert.equal(recovered.operation.state, 'confirmed');
  assert.equal(recovered.instance.state, 'parked');
  assert.equal(idempotent.calls.length, 2);

  const strict = fakeProvider({ capabilities: { idempotentOps: false } });
  const hard = fixture({ provider: strict });
  register(hard, { state: 'parked' });
  const heldGate = deferred();
  strict.gate = { promise: heldGate.promise, resolve: heldGate.release };
  const heldOrphan = hard.pool.requestSleep(lifecycle('sleep-1', 1));
  strict.gate = null;

  const held = await hard.restart().requestSleep(lifecycle('sleep-1', 1));
  assert.equal(held.operation.state, 'unknown');
  assert.match(held.operation.reason ?? '', /unsent_operation_unverifiable/);
  assert.equal(held.instance.needsVerification, true);
  assert.equal(held.instance.verificationReason, 'idempotent_ops_unsupported');
  assert.equal(strict.calls.length, 1, 'a provider that cannot absorb a repeat is never asked twice');
  void orphan; void heldOrphan;
});

// ---------------------------------------------------------------------------
// 5. The park gates
// ---------------------------------------------------------------------------

const parkInput = (patch: Partial<ParkEligibilityInput> = {}): ParkEligibilityInput => ({
  state: 'active',
  lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2),
  openOperations: 0,
  facts: EMPTY_FACTS,
  nowMs: T0,
  idleParkMs: DEFAULT_IDLE_PARK_MS,
  ...patch,
});

test('each park condition blocks on its own and names itself', () => {
  const open = evaluateParkEligibility(parkInput());
  assert.equal(open.eligible, true);
  assert.deepEqual(open.blocks, []);
  assert.equal(open.idleMs, DEFAULT_IDLE_PARK_MS * 2);
  assert.equal(open.requiredIdleMs, DEFAULT_IDLE_PARK_MS);

  const cases: [Partial<ParkEligibilityInput>, ParkBlockReason][] = [
    [{ facts: { ...EMPTY_FACTS, activeRuns: 1 } }, 'active_runs'],
    [{ facts: { ...EMPTY_FACTS, unfinishedDependentWork: 2 } }, 'unfinished_dependent_work'],
    [{ facts: { ...EMPTY_FACTS, pendingOutputs: 1 } }, 'pending_outputs'],
    [{ facts: { ...EMPTY_FACTS, scheduledWakes: 1 } }, 'scheduled_wake'],
    [{ openOperations: 1 }, 'open_operation'],
    [{ lastIdleAt: iso(T0 - 1000) }, 'idle_too_short'],
    [{ lastIdleAt: null }, 'idle_too_short'],
    [{ state: 'parked' }, 'state_not_active'],
    [{ facts: null }, 'guard_facts_unavailable'],
  ];
  for (const [patch, reason] of cases) {
    const result = evaluateParkEligibility(parkInput(patch));
    assert.equal(result.eligible, false, `${reason} must block a park`);
    assert.deepEqual(result.blocks, [reason]);
  }
});

test('every blocking reason is listed in one canonical order', () => {
  const result = evaluateParkEligibility(parkInput({
    lastIdleAt: iso(T0 - 1),
    openOperations: 1,
    facts: { activeRuns: 1, unfinishedDependentWork: 1, pendingOutputs: 0, scheduledWakes: 2 },
  }));
  assert.deepEqual(result.blocks, [
    'active_runs',
    'unfinished_dependent_work',
    'scheduled_wake',
    'open_operation',
    'idle_too_short',
  ]);
});

test('the idle window is a threshold: 30 minutes exactly passes, a millisecond short does not', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  const registered = register(fix, { lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS) });
  const atThreshold = await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE });
  assert.equal(atThreshold.eligible, true);
  assert.equal(atThreshold.idleMs, DEFAULT_IDLE_PARK_MS);

  fix.store.writeInstance({ ...registered, lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS + 1) });
  const short = await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE });
  assert.equal(short.eligible, false);
  assert.deepEqual(short.blocks, ['idle_too_short']);

  fix.clock.advance(1);
  const crossed = await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE });
  assert.equal(crossed.eligible, true);
  assert.deepEqual(crossed.blocks, []);
  assert.equal(provider.calls.length, 0);
});

test('requestPark refuses with every reason and sleeps once the gates open', async () => {
  const provider = fakeProvider();
  let facts: ComputePoolGuardFacts = { activeRuns: 1, unfinishedDependentWork: 1, pendingOutputs: 1, scheduledWakes: 1 };
  const fix = fixture({ provider, facts: () => facts });
  register(fix);

  await assert.rejects(fix.pool.requestPark(lifecycle('park-1', 1)), refuses('PARK_BLOCKED', (error) => {
    assert.deepEqual(error.detail.blocks, ['active_runs', 'unfinished_dependent_work', 'pending_outputs', 'scheduled_wake']);
    assert.equal(error.detail.requiredIdleMs, DEFAULT_IDLE_PARK_MS);
  }));
  assert.equal(provider.calls.length, 0);

  facts = { ...EMPTY_FACTS, pendingOutputs: 1 };
  await assert.rejects(fix.pool.requestPark(lifecycle('park-1', 1)), refuses('PARK_BLOCKED', (error) => {
    assert.deepEqual(error.detail.blocks, ['pending_outputs']);
  }));

  facts = EMPTY_FACTS;
  const parked = await fix.pool.requestPark(lifecycle('park-1', 1));
  assert.equal(parked.operation.state, 'confirmed');
  assert.equal(parked.instance.state, 'parked');
  assert.deepEqual(actionsOf(provider), ['sleep']);
});

test('an occupancy source that cannot be read blocks a park instead of allowing one', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider, facts: () => { throw new Error('ledger busy'); } });
  register(fix);

  const eligibility = await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE });
  assert.equal(eligibility.eligible, false);
  assert.deepEqual(eligibility.blocks, ['guard_facts_unavailable']);
  await assert.rejects(fix.pool.requestPark(lifecycle('park-1', 1)), refuses('PARK_BLOCKED'));
  assert.equal(provider.calls.length, 0);
});

test('an active operation blocks a park even when the clock says the machine is idle', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending' };
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));

  const eligibility = await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE });
  assert.deepEqual(eligibility.blocks, ['open_operation']);
});

test('markIdle restarts the clock the park gate reads', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { lastIdleAt: null });
  assert.deepEqual((await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE })).blocks, ['idle_too_short']);

  fix.pool.markIdle(RESOURCE, T0 - DEFAULT_IDLE_PARK_MS);
  const open = await fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE });
  assert.equal(open.eligible, true);
  assert.equal(open.idleMs, DEFAULT_IDLE_PARK_MS);

  const parked = await fix.pool.requestPark(lifecycle('park-1', 1));
  assert.equal(parked.instance.state, 'parked');
});

// ---------------------------------------------------------------------------
// 6. Wake against sleep: cancellation, reconciliation and merging
// ---------------------------------------------------------------------------

test('a demand reads provider status after a crash with an unacknowledged sleep', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  const gate = deferred();
  provider.gate = { promise: gate.promise, resolve: gate.release };
  const orphan = fix.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(fix.pool.getOperation('sleep-1')!.state, 'queued');
  // The sleeping process died: a fresh engine no longer has that attempt in flight.
  provider.gate = null;

  provider.statusOutcome = { state: 'parked', observedAt: iso(T0) };
  const wake = await fix.restart().requestWake(lifecycle('wake-1', 1));
  assert.deepEqual(provider.statusCalls, [RESOURCE]);
  assert.equal(wake.operation.state, 'confirmed');
  assert.equal(wake.instance.state, 'active');
  assert.equal(fix.pool.getOperation('sleep-1')!.state, 'confirmed');
  assert.deepEqual(actionsOf(provider), ['sleep', 'wake']);
  void orphan;
});

test('a wake reconciles a sleep already on the wire before sending its own operation', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending' };
  const requested = await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(requested.operation.state, 'pending');
  assert.equal(requested.instance.revision, 1);

  provider.statusOutcome = { state: 'parked', observedAt: iso(fix.clock.at()) };
  const wake = await fix.pool.requestWake(lifecycle('wake-1', 1));

  assert.deepEqual(actionsOf(provider), ['sleep', 'wake'], 'exactly one wake follows the read');
  assert.equal(fix.pool.getOperation('sleep-1')!.state, 'confirmed');
  assert.equal(wake.operation.state, 'confirmed');
  assert.equal(wake.operation.expectedRevision, 2, 'issued against the revision the read established');
  assert.equal(wake.instance.state, 'active');
  assert.equal(wake.instance.revision, 3);
  const replay = await fix.restart().requestWake(lifecycle('wake-1', 1));
  assert.equal(replay.replayed, true);
  await assert.rejects(fix.pool.requestWake(lifecycle('wake-1', 2)), refuses('OPERATION_CONFLICT'));
  await assert.rejects(fix.pool.requestWake({ ...lifecycle('wake-1', 1), poolId: 'another-pool' }), refuses('OPERATION_CONFLICT'));
  assert.deepEqual(actionsOf(provider), ['sleep', 'wake']);
});

test('two wake replays waiting on sleep both observe the winning wake even when the second status arrives late', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending' };
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  const oldRead = deferred();
  const status = provider.status.bind(provider);
  let reads = 0;
  provider.status = async (uid) => {
    if (++reads === 1) await oldRead.promise;
    return status(uid);
  };
  provider.statusOutcome = { state: 'parked', observedAt: iso(T0) };
  const lateWake = fix.pool.requestWake(lifecycle('wake-1', 1));
  const winningWake = await fix.pool.requestWake(lifecycle('wake-1', 1));
  oldRead.release();
  assert.deepEqual((await lateWake).operation, winningWake.operation);
  assert.deepEqual(actionsOf(provider), ['sleep', 'wake']);
});

test('a sleep nobody can account for keeps the resource: the wake waits instead of racing it', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.sleep = { outcome: 'pending' };
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));

  provider.statusOutcome = { state: 'unknown', observedAt: iso(fix.clock.at()), error: 'provider timeout' };
  await assert.rejects(fix.pool.requestWake(lifecycle('wake-1', 1)), refuses('OPERATION_IN_FLIGHT'));
  assert.deepEqual(actionsOf(provider), ['sleep']);
  assert.equal(fix.pool.getInstance(RESOURCE)!.instance.verificationReason, 'status_read_failed');
});

test('N concurrent demands for one resource become a single provider call', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { state: 'parked' });
  const gate = deferred();
  provider.gate = { promise: gate.promise, resolve: gate.release };

  const demands = [1, 2, 3, 4, 5].map((n) => fix.pool.requestWake(lifecycle(`wake-${n}`, 1)));
  assert.equal(provider.calls.length, 1, 'the first demand is on the wire before the others arrive');
  gate.release();
  const handles = await Promise.all(demands);

  assert.equal(provider.calls.length, 1);
  assert.equal(new Set(handles.map((handle) => handle.operation.id)).size, 1);
  assert.equal(handles[0]!.merged, false);
  assert.equal(handles.filter((handle) => handle.merged).length, 4);
  assert.equal(handles[0]!.instance.state, 'active');
});

test('concurrent replays of one operationId are one provider call', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { state: 'parked' });
  const gate = deferred();
  provider.gate = { promise: gate.promise, resolve: gate.release };

  const demands = [1, 2, 3].map(() => fix.pool.requestWake(lifecycle('wake-1', 1)));
  assert.equal(provider.calls.length, 1);
  gate.release();
  const handles = await Promise.all(demands);

  assert.equal(provider.calls.length, 1);
  assert.equal(handles.every((handle) => handle.operation.id === 'wake-1'), true);
  assert.equal(handles.filter((handle) => handle.merged || handle.replayed).length, 2);
});

test('a pool-wide wake merges duplicate demands and isolates a resource that cannot wake', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { resourceUid: 'res-1', state: 'parked' });
  register(fix, { resourceUid: 'res-2', state: 'parked' });
  register(fix, { resourceUid: 'res-3', state: 'destroyed' });

  const outcomes = await fix.pool.requestWakeForPool({
    poolId: POOL,
    requests: [
      { resourceUid: 'res-1', operationId: 'wake-1a', expectedRevision: 1 },
      { resourceUid: 'res-1', operationId: 'wake-1b', expectedRevision: 1 },
      { resourceUid: 'res-2', operationId: 'wake-2', expectedRevision: 1 },
      { resourceUid: 'res-3', operationId: 'wake-3', expectedRevision: 1 },
    ],
  });

  assert.equal(outcomes.length, 4);
  assert.deepEqual(
    provider.calls.filter((call) => call.action === 'wake').map((call) => call.request.resourceUid),
    ['res-1', 'res-2'],
  );
  assert.equal(outcomes[0]!.error, null);
  assert.equal(outcomes[0]!.handle!.operation.state, 'confirmed');
  assert.equal(outcomes[1]!.error, null);
  assert.equal(outcomes[1]!.handle!.operation.id, 'wake-1a');
  assert.equal(outcomes[1]!.handle!.merged, true);
  assert.equal(outcomes[2]!.error, null);
  assert.equal(outcomes[2]!.handle!.operation.id, 'wake-2');
  assert.equal(outcomes[3]!.handle, null);
  assert.equal(outcomes[3]!.error!.code, 'RESOURCE_TERMINAL');
  assert.equal(outcomes[3]!.resourceUid, 'res-3');
  assert.equal(fix.pool.getInstance('res-1')!.instance.state, 'active');
  assert.equal(fix.pool.getInstance('res-2')!.instance.state, 'active');
});

// ---------------------------------------------------------------------------
// 7. Destroy authorization and rebuild evidence
// ---------------------------------------------------------------------------

test('destroy needs an explicit authorization, non-empty evidence and no occupancy', async () => {
  const provider = fakeProvider();
  let facts: ComputePoolGuardFacts = EMPTY_FACTS;
  const fix = fixture({ provider, facts: () => facts });
  register(fix);

  await assert.rejects(fix.pool.requestDestroy(lifecycle('destroy-1', 1)), refuses('DESTROY_FORBIDDEN', (error) => {
    assert.equal(error.detail.reason, 'authorization_missing');
  }));
  await assert.rejects(
    fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: { authorized: false, rebuildableEvidence: 'because I said so' } }),
    refuses('DESTROY_FORBIDDEN'),
  );
  await assert.rejects(
    fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: { authorized: true, rebuildableEvidence: '   ' } }),
    refuses('DESTROY_FORBIDDEN', (error) => assert.equal(error.detail.reason, 'rebuildable_evidence_missing')),
  );

  facts = { ...EMPTY_FACTS, activeRuns: 1 };
  await assert.rejects(
    fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION }),
    refuses('PARK_BLOCKED', (error) => assert.deepEqual(error.detail.blocks, ['active_runs'])),
  );
  assert.equal(provider.calls.length, 0);

  facts = EMPTY_FACTS;
  const destroyed = await fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });
  assert.equal(destroyed.operation.state, 'confirmed');
  assert.equal(destroyed.instance.state, 'destroyed');
  assert.deepEqual(actionsOf(provider), ['destroy']);
});

test('a destroy needs no idle time, and a destroyed resource refuses every later entry', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  const fresh = register(fix, { lastIdleAt: iso(T0) });
  assert.equal(fresh.lastIdleAt, iso(T0));

  const destroyed = await fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });
  assert.equal(destroyed.instance.state, 'destroyed');
  await assert.rejects(
    fix.pool.requestDestroy({ ...lifecycle('destroy-2', 2), authorization: AUTHORIZATION }),
    refuses('RESOURCE_TERMINAL'),
  );
  await assert.rejects(fix.pool.requestPark(lifecycle('park-1', 2)), refuses('RESOURCE_TERMINAL'));
  await assert.rejects(fix.pool.evaluatePark({ poolId: POOL, resourceUid: RESOURCE }), refuses('RESOURCE_TERMINAL'));
  assert.equal(provider.calls.length, 1);
});

test('a destroy retried with the same operationId does not re-send the side effect', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  provider.opOutcomes.destroy = { outcome: 'pending' };

  const first = await fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });
  assert.equal(first.operation.state, 'pending');
  const retry = await fix.pool.requestDestroy({ ...lifecycle('destroy-1', 1), authorization: AUTHORIZATION });
  assert.equal(retry.replayed, true, 'the recorded attempt answers the retry, so nothing is sent');
  assert.equal(retry.operation.state, 'pending');
  assert.equal(provider.calls.length, 1);
});

// ---------------------------------------------------------------------------
// 8. Degraded pools, the registry, fault isolation and entry validation
// ---------------------------------------------------------------------------

test('a pool with no provider keeps its known state readable and refuses every write', async () => {
  const pool = createComputePool({
    store: createMemoryComputePoolStore(),
    providerFor: () => null,
    parkGuardFacts: () => EMPTY_FACTS,
  });
  const legacy = pool.registerInstance({ poolId: 'legacy', resourceUid: RESOURCE, state: 'parked' });
  assert.equal(legacy.state, 'parked');

  const view = pool.getInstance(RESOURCE);
  assert.equal(view!.providerConfigured, false);
  assert.equal(view!.instance.state, 'parked');
  assert.equal(view!.openOperation, null);
  assert.equal(pool.providerConfigured('legacy'), false);
  assert.deepEqual(pool.listInstances('legacy').map((entry) => entry.instance.resourceUid), [RESOURCE]);

  await assert.rejects(pool.requestWake({ ...lifecycle('wake-1', 1), poolId: 'legacy' }), refuses('PROVIDER_UNCONFIGURED'));
  await assert.rejects(pool.requestSleep({ ...lifecycle('sleep-1', 1), poolId: 'legacy' }), refuses('PROVIDER_UNCONFIGURED'));
  await assert.rejects(
    pool.requestDestroy({ ...lifecycle('destroy-1', 1), poolId: 'legacy', authorization: AUTHORIZATION }),
    refuses('PROVIDER_UNCONFIGURED'),
  );
  assert.equal(pool.providerConfigured('legacy'), false);
  assert.equal(pool.listOperations().length, 0, 'a refused write leaves no record');
  assert.equal(pool.getInstance(RESOURCE)!.instance.state, 'parked');
});

test('an unreadable provider during reconcile is reported on the resource, not shared by the pool', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { resourceUid: 'res-1', state: 'parked' });
  register(fix, { resourceUid: 'res-2', state: 'parked' });
  provider.opOutcomes.wake = { outcome: 'pending' };
  await fix.pool.requestWake(lifecycle('wake-1', 1, 'res-1'));
  await fix.pool.requestWake(lifecycle('wake-2', 1, 'res-2'));
  provider.statusOutcome = (resourceUid) => resourceUid === 'res-1'
    ? new Error('res-1 unreachable')
    : { state: 'active', observedAt: iso(fix.clock.at()) };

  const outcomes = await fix.pool.reconcilePool(POOL);
  assert.deepEqual(outcomes.map((outcome) => outcome.resourceUid), ['res-1', 'res-2']);
  assert.equal(outcomes[0]!.settled, false);
  assert.equal(outcomes[0]!.state, 'pending');
  assert.equal(outcomes[0]!.error, null, 'a failed read is recorded on the record, not thrown away');
  assert.equal(outcomes[1]!.settled, true);
  assert.equal(outcomes[1]!.state, 'confirmed');
  assert.equal(fix.pool.getInstance('res-1')!.instance.needsVerification, true);
  assert.equal(fix.pool.getInstance('res-1')!.instance.state, 'parked', 'an unread resource keeps its known state');
  assert.equal(fix.pool.getInstance('res-2')!.instance.state, 'active');
});

test('a storage failure for one resource does not hold up its pool-mate', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix, { resourceUid: 'res-1', state: 'parked' });
  register(fix, { resourceUid: 'res-2', state: 'parked' });
  provider.opOutcomes.wake = { outcome: 'pending' };
  await fix.pool.requestWake(lifecycle('wake-1', 1, 'res-1'));
  await fix.pool.requestWake(lifecycle('wake-2', 1, 'res-2'));
  provider.statusOutcome = (resourceUid) => resourceUid === 'res-1'
    ? new Error('res-1 unreachable')
    : { state: 'active', observedAt: iso(fix.clock.at()) };

  const failing: ComputePoolStore = {
    ...fix.store,
    writeInstance(record) {
      if (record.resourceUid === 'res-1') throw new Error('ledger busy');
      fix.store.writeInstance(record);
    },
  };
  const restarted = createComputePool({ store: failing, providerFor: () => provider, now: fix.clock.now, parkGuardFacts: () => EMPTY_FACTS });
  const isolated = await restarted.reconcilePool(POOL);

  assert.equal(isolated.length, 2);
  assert.equal(isolated[0]!.resourceUid, 'res-1');
  assert.equal(isolated[0]!.settled, false);
  assert.equal(isolated[0]!.error!.code, null);
  assert.equal(isolated[0]!.error!.message, 'ledger busy');
  assert.equal(isolated[1]!.resourceUid, 'res-2');
  assert.equal(isolated[1]!.settled, true);
  assert.equal(isolated[1]!.state, 'confirmed');
  assert.equal(fix.pool.getInstance('res-2')!.instance.state, 'active');
});

test('an unknown provider kind and an unbound pool both refuse without leaking the secret', () => {
  const registry = createComputeProviderRegistry();
  const secret = 'top-secret-pointer-value';
  const binding: ProviderBinding = { kind: 'ghost', config: { region: 'somewhere' }, secretRef: secret };

  assert.throws(() => registry.resolve(binding), refuses('PROVIDER_UNCONFIGURED', (error) => {
    assert.equal(error.detail.reason, 'unknown_kind');
    assert.equal(error.detail.kind, 'ghost');
    assert.equal(JSON.stringify(error.detail).includes(secret), false);
    assert.equal(error.message.includes(secret), false);
  }));
  assert.throws(() => registry.resolve(null), refuses('PROVIDER_UNCONFIGURED', (error) => {
    assert.equal(error.detail.reason, 'no_binding');
  }));
  assert.throws(() => registry.resolve({ kind: 'Ghost', config: {} }), refuses('INVALID_INPUT'));
  assert.deepEqual(describeBinding(binding), { kind: 'ghost', hasSecret: true, configKeys: ['region'] });
  assert.equal(JSON.stringify(describeBinding(binding)).includes(secret), false);
  assert.deepEqual(describeBinding(null), { kind: '', hasSecret: false, configKeys: [] });
});

test('provider factories register once, may be replaced explicitly, and must match their kind', () => {
  const registry = createComputeProviderRegistry();
  const provider = fakeProvider({ kind: 'cloud-a' });
  const factory = { kind: 'cloud-a', create: () => provider };

  registry.register(factory);
  assert.deepEqual(registry.list(), ['cloud-a']);
  assert.equal(registry.has('cloud-a'), true);
  assert.equal(registry.has('CLOUD-A'), false);
  assert.equal(registry.resolve({ kind: 'cloud-a', config: {} }), provider);

  assert.throws(() => registry.register(factory), refuses('INVALID_INPUT', (error) => {
    assert.equal(error.detail.reason, 'already_registered');
  }));
  registry.register(factory, { replace: true });
  assert.deepEqual(registry.list(), ['cloud-a']);

  assert.equal(registry.unregister('cloud-a'), true);
  assert.equal(registry.unregister('cloud-a'), false);
  assert.equal(registry.has('cloud-a'), false);
  assert.throws(() => registry.resolve({ kind: 'cloud-a', config: {} }), refuses('PROVIDER_UNCONFIGURED'));

  registry.register({ kind: 'cloud-b', create: () => fakeProvider({ kind: 'cloud-c' }) });
  assert.throws(() => registry.resolve({ kind: 'cloud-b', config: {} }), refuses('INVALID_INPUT', (error) => {
    assert.equal(error.detail.reason, 'factory_kind_mismatch');
  }));
  assert.throws(() => registry.register({ kind: 'Cloud D', create: () => provider }), refuses('INVALID_INPUT'));
  assert.throws(() => registry.register({ kind: 'cloud-d' } as unknown as { kind: string; create: () => ComputeProvider }), refuses('INVALID_INPUT'));
});

test('a provider that cannot perform an action says so instead of being called', async () => {
  const provider = fakeProvider({ capabilities: { sleep: false } });
  const fix = fixture({ provider });
  register(fix);

  await assert.rejects(fix.pool.requestSleep(lifecycle('sleep-1', 1)), refuses('PROVIDER_UNSUPPORTED_ACTION', (error) => {
    assert.equal(error.detail.action, 'sleep');
  }));
  assert.equal(provider.calls.length, 0);
  assert.equal(fix.pool.listOperations().length, 0);
});

test('malformed entry input is refused before anything is written', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);

  await assert.rejects(fix.pool.requestWake(lifecycle('', 1)), refuses('INVALID_INPUT'));
  await assert.rejects(fix.pool.requestWake(lifecycle('wake-1', 1, '')), refuses('INVALID_INPUT'));
  await assert.rejects(fix.pool.requestWake(lifecycle('  ', 1)), refuses('INVALID_INPUT'));
  await assert.rejects(fix.pool.requestWake({ ...lifecycle('wake-1', 1), expectedRevision: 1.5 }), refuses('INVALID_INPUT'));
  await assert.rejects(fix.pool.requestWake({ ...lifecycle('wake-1', 1), expectedRevision: -1 }), refuses('INVALID_INPUT'));
  await assert.rejects(fix.pool.requestWake(lifecycle('wake-1', 1, 'ghost')), refuses('RESOURCE_NOT_FOUND'));
  await assert.rejects(fix.pool.requestWake({ ...lifecycle('wake-1', 1), poolId: 'pool-b' }), refuses('INVALID_INPUT', (error) => {
    assert.equal(error.detail.actualPoolId, POOL);
  }));
  await assert.rejects(fix.pool.reconcileOperation(''), refuses('INVALID_INPUT'));
  await assert.rejects(fix.pool.reconcileOperation('ghost'), refuses('RESOURCE_NOT_FOUND'));
  await assert.rejects(fix.pool.requestWakeForPool({ poolId: POOL, requests: [] }), refuses('INVALID_INPUT'));
  assert.equal(provider.calls.length, 0);
  assert.equal(fix.pool.listOperations().length, 0);
  assert.equal(fix.pool.getInstance('ghost'), null);

  assert.throws(() => register(fix), refuses('INVALID_INPUT', (error) => {
    assert.equal(error.detail.reason, 'already_registered');
  }));
  assert.throws(
    () => fix.pool.registerInstance({ poolId: POOL, resourceUid: 'res-9', state: 'alive' as ComputeInstanceState }),
    refuses('INVALID_INPUT'),
  );
  assert.throws(
    () => fix.pool.registerInstance({ poolId: POOL, resourceUid: 'res-9', state: 'active', lastIdleAt: 'yesterday' }),
    refuses('INVALID_INPUT'),
  );
  assert.throws(() => createComputePool({ store: fix.store, providerFor: null as unknown as () => ComputeProvider }), refuses('INVALID_INPUT'));
  assert.throws(
    () => createComputePool({ store: fix.store, providerFor: () => null, idleParkMs: -1 }),
    refuses('INVALID_INPUT'),
  );
});

test('the store hands out values, so a returned record cannot be edited behind the engine', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  const registered = register(fix);

  const returned = fix.pool.getInstance(RESOURCE)!.instance;
  (returned as { state: ComputeInstanceState }).state = 'destroyed';
  (registered as { revision: number }).revision = 99;

  const stored = fix.store.readInstance(RESOURCE)!;
  assert.equal(stored.state, 'active');
  assert.equal(stored.revision, 1);
  const parked = await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  assert.equal(parked.operation.state, 'confirmed');
  assert.equal(parked.instance.state, 'parked');
});

test('operation records keep the fields the state machine reasons about', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));

  const operation: ComputeOperationRecord = fix.pool.getOperation('sleep-1')!;
  assert.equal(operation.id, 'sleep-1');
  assert.equal(operation.poolId, POOL);
  assert.equal(operation.resourceUid, RESOURCE);
  assert.equal(operation.expectedRevision, 1);
  assert.equal(operation.action, 'sleep');
  assert.equal(operation.state, 'confirmed');
  assert.equal(operation.intentHash, fix.pool.getOperation('sleep-1')!.intentHash);
  assert.match(operation.intentHash, /^[0-9a-f]{64}$/);
  assert.equal(operation.createdAt, operation.updatedAt);
  assert.ok(!Number.isNaN(Date.parse(operation.createdAt)));

  // Same action and revision for another resource is a different intent.
  register(fix, { resourceUid: 'res-2' });
  await fix.pool.requestSleep(lifecycle('sleep-2', 1, 'res-2'));
  assert.notEqual(fix.pool.getOperation('sleep-2')!.intentHash, operation.intentHash);
});

test('an operation state that is no longer open is left alone by reconcile', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);
  await fix.pool.requestSleep(lifecycle('sleep-1', 1));
  const before = fix.pool.getOperation('sleep-1')!;

  const settled = await fix.pool.reconcileOperation('sleep-1');
  assert.equal(settled.settled, true);
  assert.equal(settled.state, 'confirmed');
  assert.deepEqual(fix.pool.getOperation('sleep-1'), before);
  assert.equal(provider.statusCalls.length, 0, 'a settled operation is not re-read');
  assert.equal((await fix.pool.reconcilePool(POOL)).length, 0);
});

test('pool ids and resource ids live in separate namespaces', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  fix.providers.set('twin', provider);
  register(fix, { poolId: 'twin', resourceUid: 'twin' });
  register(fix, { poolId: 'twin', resourceUid: 'res-2' });

  const view = fix.pool.getInstance('twin');
  assert.equal(view!.instance.poolId, 'twin');
  assert.equal(view!.providerConfigured, true);
  assert.deepEqual(fix.pool.listInstances('twin').map((entry) => entry.instance.resourceUid), ['res-2', 'twin']);

  const parked = await fix.pool.requestSleep({ poolId: 'twin', resourceUid: 'twin', operationId: 'sleep-1', expectedRevision: 1 });
  assert.equal(parked.instance.state, 'parked');
  // A resource is only ever driven through its own pool's binding.
  await assert.rejects(
    fix.pool.requestSleep({ poolId: POOL, resourceUid: 'twin', operationId: 'sleep-2', expectedRevision: 1 }),
    refuses('INVALID_INPUT', (error) => assert.equal(error.detail.actualPoolId, 'twin')),
  );
});

test('requestPark and requestDestroy replay confirmed intents idempotently and refuse conflicting intents', async () => {
  const provider = fakeProvider();
  const fix = fixture({ provider });
  register(fix);

  const parked = await fix.pool.requestPark(lifecycle('park-idem', 1));
  assert.equal(parked.replayed, false);
  assert.equal(parked.instance.state, 'parked');
  const replayedPark = await fix.pool.requestPark(lifecycle('park-idem', 1));
  assert.equal(replayedPark.replayed, true);
  assert.equal(replayedPark.operation.state, 'confirmed');
  assert.equal(provider.calls.length, 1);

  await assert.rejects(
    fix.pool.requestPark(lifecycle('park-idem', 2)),
    refuses('OPERATION_CONFLICT'),
  );

  const destroyed = await fix.pool.requestDestroy({ ...lifecycle('destroy-idem', 2), authorization: AUTHORIZATION });
  assert.equal(destroyed.replayed, false);
  assert.equal(destroyed.instance.state, 'destroyed');
  const replayedDestroy = await fix.pool.requestDestroy({ ...lifecycle('destroy-idem', 2), authorization: AUTHORIZATION });
  assert.equal(replayedDestroy.replayed, true);
  assert.equal(replayedDestroy.operation.state, 'confirmed');
  assert.equal(provider.calls.length, 2);

  await assert.rejects(
    fix.pool.requestDestroy({ ...lifecycle('destroy-idem', 3), authorization: AUTHORIZATION }),
    refuses('OPERATION_CONFLICT'),
  );
});

test('describeProvider enriches PROVIDER_UNCONFIGURED refusals without leaking secrets', async () => {
  const pool = createComputePool({
    store: createMemoryComputePoolStore(),
    providerFor: () => null,
    describeProvider: () => ({
      status: 'unsupported_kind',
      summary: { kind: 'unknown-cloud', hasSecret: true, configKeys: ['region'] },
      reason: 'unknown_kind',
    }),
    parkGuardFacts: () => EMPTY_FACTS,
  });
  pool.registerInstance({ poolId: POOL, resourceUid: RESOURCE, state: 'parked', revision: 1 });
  await assert.rejects(
    pool.requestWake(lifecycle('wake-unsupported', 1)),
    refuses('PROVIDER_UNCONFIGURED', (error) => {
      assert.equal(error.detail.reason, 'unknown_kind');
      assert.equal(error.detail.kind, 'unknown-cloud');
      assert.equal(error.detail.hasSecret, true);
      assert.deepEqual(error.detail.configKeys, ['region']);
    }),
  );
});
