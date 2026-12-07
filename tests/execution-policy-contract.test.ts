// Guards against the execution policy losing control of provenance, authorization, or the two ways
// a subtree stops: an external taint washed by a later owner step, a write admitted for an external
// event, a pause that leaks across layers or fails to cover a subtree, a stale admission started
// under an old pause epoch, an agent cycle walked forever, a narrowed grant widened again, a
// replayed external id accepted twice (or a changed body silently taken as the same event), an
// answered question answered twice, an inbound flood or a run of technical failures neither seen nor
// bounded, a long healthy run counted as a failure, a second probe let through, or the owner
// notified twice for one open circuit.
//
// Everything runs on a virtual clock and the in-memory reference stores: no setTimeout, no real
// wait, no ledger, no executor.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACTION_KINDS,
  DEFAULT_BREAKER_CONFIG,
  EVENT_ORIGINS,
  INITIAL_GLOBAL_PAUSE,
  NON_TECHNICAL_REASONS,
  PolicyError,
  TECHNICAL_FAILURE_REASONS,
  UNCOUNTED_EVENT_KINDS,
  WRITE_ACTIONS,
  ancestorChain,
  authorizeAction,
  createCircuitBreaker,
  createMemoryBreakerStore,
  deriveChildOrigin,
  isEffectivelyPaused,
  isEventOrigin,
  isProbeLeaseId,
  mergeOrigins,
  pauseAgent,
  pauseEpochToken,
  pauseGlobal,
  resumeAgent,
  resumeGlobal,
  verifyPauseEpoch,
  type ActionAuthorization,
  type ActionKind,
  type AgentHierarchy,
  type AgentHierarchyNode,
  type BreakerConfig,
  type BreakerScope,
  type BreakerState,
  type CircuitBreaker,
  type EffectRequest,
  type EventOrigin,
  type GlobalPauseState,
  type NonTechnicalReason,
  type PauseEpochToken,
  type PolicyErrorCode,
  type SettlementReport,
  type TechnicalFailureReason,
} from '../service/execution-policy.ts';
import {
  acceptEvent,
  consumeQuestionAnswer,
  createMemoryEventStore,
  effectiveAgentGrants,
  payloadHashOf,
  registerQuestion,
  validateAgentHierarchy,
  validateCrossAgentTarget,
  type AcceptedEvent,
  type EventStore,
} from '../service/agent-events.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const MINUTE = 60_000;

function virtualClock(startMs = T0) {
  let current = startMs;
  return {
    now: () => current,
    at: () => current,
    advance: (ms: number) => { current += ms; },
  };
}

type VirtualClock = ReturnType<typeof virtualClock>;
type Clock = () => number;

// `assert.throws` wants a validator, not a thrower: this one also explains itself when it fails.
function refuses(code: PolicyErrorCode, check?: (error: PolicyError) => void) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof PolicyError, `expected PolicyError, got ${String(error)}`);
    assert.equal(error.code, code);
    check?.(error);
    return true;
  };
}

const node = (
  parentAgentId: string | null,
  grants: readonly ActionKind[],
  extra: Partial<AgentHierarchyNode> = {},
): AgentHierarchyNode => ({ parentAgentId, grants, pausedAt: null, pauseEpoch: 0, ...extra });

const ALL_ACTIONS: ActionKind[] = [...ACTION_KINDS];

// One pause epoch token for the acceptance tests. They are not about pause; they freeze the epoch an
// acceptance was admitted under the way the Host always does.
const ACCEPT_EPOCH: PauseEpochToken = pauseEpochToken('a', { a: node(null, []) }, INITIAL_GLOBAL_PAUSE);

// ---------------------------------------------------------------------------
// 1. Origin composition and taint propagation
// ---------------------------------------------------------------------------

test('every combination of origins composes to the most exposed one', () => {
  // Derived from membership, not from the module's own rank table: a wrong table must not be able to
  // define its own expected answer.
  const expected = (origins: readonly EventOrigin[]): EventOrigin =>
    origins.includes('external') ? 'external' : origins.includes('owner') ? 'owner' : 'internal';

  for (const parent of EVENT_ORIGINS) {
    assert.equal(mergeOrigins([parent]), parent);
    for (const ancestor of EVENT_ORIGINS) {
      assert.equal(mergeOrigins([parent, ancestor]), expected([parent, ancestor]));
      for (const older of EVENT_ORIGINS) {
        assert.equal(mergeOrigins([parent, ancestor, older]), expected([parent, ancestor, older]));
      }
    }
  }
  assert.equal(mergeOrigins(['internal', 'owner', 'external']), 'external');
  assert.equal(mergeOrigins(['owner', 'internal']), 'owner');
  assert.equal(mergeOrigins(['internal']), 'internal');
});

test('an empty origin set is refused rather than answered permissively', () => {
  assert.throws(() => mergeOrigins([]), refuses('INVALID_INPUT'));
  assert.throws(() => mergeOrigins(['owner', 'contributor' as EventOrigin]), refuses('INVALID_INPUT', (error) => {
    assert.equal(error.detail.field, 'origins');
  }));
  assert.equal(isEventOrigin('external'), true);
  assert.equal(isEventOrigin('EXTERNAL'), false);
});

test('an external taint survives every layer of derivation: timer, cross-agent, reply, continuation, retrospective', () => {
  let origin: EventOrigin = deriveChildOrigin('external');
  assert.equal(origin, 'external', 'a timer derived from an external line is external');
  for (const layer of ['cross_agent_message', 'reply', 'continuation', 'retrospective'] as const) {
    origin = deriveChildOrigin(origin);
    assert.equal(origin, 'external', `${layer} must inherit the taint, never wash it`);
  }

  // The same for a chain that starts lower: once an external ancestor joins, nothing lowers it.
  let mixed: EventOrigin = 'internal';
  mixed = deriveChildOrigin(mixed, ['external']);
  assert.equal(mixed, 'external');
  mixed = deriveChildOrigin(mixed, ['internal', 'owner']);
  assert.equal(mixed, 'external');

  // A body, a receipt or a social identity field is not an origin: passing one is refused.
  assert.throws(() => deriveChildOrigin('external', ['owner-ish' as EventOrigin]), refuses('INVALID_INPUT'));
  assert.throws(() => deriveChildOrigin('worker' as EventOrigin), refuses('INVALID_INPUT'));
});

test('a derived event inherits the chain root and the taint from its parent, whatever its payload claims', () => {
  const store = createMemoryEventStore();
  const clock = virtualClock();
  const ownerishPayload = { fromOwner: true, role: 'owner', ownerConfirmed: true };

  const root = acceptEvent(store, {
    eventId: 'e-1', recipientAgentId: 'a', threadId: 't-1', kind: 'inbound', origin: 'external',
    sourceBinding: 'webhook', externalId: 'ext-1', payload: { question: 'read this' }, pauseEpochSnapshot: ACCEPT_EPOCH,
  }, clock.now);
  assert.equal(root.status, 'accepted');
  assert.equal(root.event.origin, 'external');
  assert.equal(root.event.rootEventId, 'e-1');

  // Layer 2: a cross-agent hand-off. Layer 3: a reply. Layer 4: a continuation. Layer 5: a
  // retrospective. Each one names its parent rather than describing where it thinks it came from.
  const handoff = acceptEvent(store, {
    eventId: 'e-2', recipientAgentId: 'b', threadId: 't-1', kind: 'cross_agent_message', origin: 'internal',
    sourceBinding: 'agent-a', causationId: 'e-1', payload: { note: 'handed over' }, pauseEpochSnapshot: ACCEPT_EPOCH,
  }, clock.now);
  const reply = acceptEvent(store, {
    eventId: 'e-3', recipientAgentId: 'a', threadId: 't-1', kind: 'reply', origin: 'owner',
    sourceBinding: 'agent-b', causationId: 'e-2', payload: ownerishPayload, pauseEpochSnapshot: ACCEPT_EPOCH,
  }, clock.now);
  const continuation = acceptEvent(store, {
    eventId: 'e-4', recipientAgentId: 'a', threadId: 't-1', kind: 'continuation', origin: 'owner',
    sourceBinding: 'agent-a', causationId: 'e-3', payload: { receipt: { verdict: 'ok' }, files: ['out.txt'] }, pauseEpochSnapshot: ACCEPT_EPOCH,
  }, clock.now);
  const retrospective = acceptEvent(store, {
    eventId: 'e-5', recipientAgentId: 'a', threadId: 't-1', kind: 'retrospective', origin: 'owner',
    sourceBinding: 'agent-a', causationId: 'e-4', payload: ownerishPayload, pauseEpochSnapshot: ACCEPT_EPOCH,
  }, clock.now);

  for (const event of [handoff, reply, continuation, retrospective]) {
    assert.equal(event.status, 'accepted');
    assert.equal(event.event.origin, 'external', 'a receipt or a claimed owner cannot wash the taint');
    assert.equal(event.event.rootEventId, 'e-1', 'the chain root travels with every derived layer');
  }
  // Two ancestors that are both external compose to external and nothing else.
  assert.equal(mergeOrigins([handoff.event.origin, retrospective.event.origin, 'owner']), 'external');
});

// ---------------------------------------------------------------------------
// 2. An external origin is hard read-only
// ---------------------------------------------------------------------------

const externalFixture = () => {
  const hierarchy: AgentHierarchy = {
    root: node(null, ALL_ACTIONS),
    worker: node('root', ALL_ACTIONS),
  };
  const globalPause: GlobalPauseState = INITIAL_GLOBAL_PAUSE;
  const authorize = (patch: Partial<Parameters<typeof authorizeAction>[0]>): ActionAuthorization => authorizeAction({
    agentId: 'worker', origin: 'owner', action: 'read_query', hierarchy, globalPause,
    grants: effectiveAgentGrants(hierarchy, 'worker'), ...patch,
  });
  return { hierarchy, globalPause, authorize };
};

test('an external origin is refused every write, merge, release and scheduled write', () => {
  const { authorize } = externalFixture();
  for (const action of WRITE_ACTIONS) {
    const decision = authorize({ origin: 'external', action });
    assert.equal(decision.allowed, false, `${action} must be refused for an external origin`);
    assert.equal(decision.code, 'EXTERNAL_READ_ONLY');
    assert.equal(decision.reason, 'external_read_only');
  }
  // `settle_run` is not a write the owner may grant away: an external event never settles our runs.
  assert.equal(authorize({ origin: 'external', action: 'settle_run' }).code, 'EXTERNAL_READ_ONLY');
});

test('an external origin keeps read queries, a tainted hand-off, a reply and an ask', () => {
  const { authorize } = externalFixture();
  assert.equal(authorize({ origin: 'external', action: 'read_query' }).allowed, true);
  assert.equal(authorize({ origin: 'external', action: 'reply' }).allowed, true);
  assert.equal(authorize({ origin: 'external', action: 'ask_user' }).allowed, true);

  const handoff = authorize({ origin: 'external', action: 'cross_agent_read', rootEventId: 'e-9' });
  assert.equal(handoff.allowed, true);
  assert.deepEqual(handoff.propagate, { origin: 'external', rootEventId: 'e-9' });

  // A hand-off without the chain root would lose the taint, so it is refused as a whole.
  const withoutRoot = authorize({ origin: 'external', action: 'cross_agent_read' });
  assert.equal(withoutRoot.allowed, false);
  assert.equal(withoutRoot.reason, 'root_event_missing');
  assert.equal(withoutRoot.propagate, null);

  // The grant list never opens a write for an external origin: the origin gate answers first.
  const noGrants: AgentHierarchy = { root: node(null, []), worker: node('root', []) };
  const bare = authorizeAction({
    agentId: 'worker', origin: 'external', action: 'wiki_write', hierarchy: noGrants,
    globalPause: INITIAL_GLOBAL_PAUSE, grants: [], rootEventId: 'e-9',
  });
  assert.equal(bare.code, 'EXTERNAL_READ_ONLY');

  // A read outside the granted actions is still a missing grant.
  const ungranted = authorizeAction({
    agentId: 'worker', origin: 'external', action: 'read_query', hierarchy: noGrants,
    globalPause: INITIAL_GLOBAL_PAUSE, grants: [], rootEventId: 'e-9',
  });
  assert.equal(ungranted.code, 'GRANT_MISSING');
});

test('an internal origin is bound by the frozen event constraints as well as its grants', () => {
  const hierarchy: AgentHierarchy = { root: node(null, ALL_ACTIONS), worker: node('root', ALL_ACTIONS) };
  const grants = effectiveAgentGrants(hierarchy, 'worker');
  const constrained = authorizeAction({
    agentId: 'worker', origin: 'internal', action: 'wiki_write', hierarchy,
    globalPause: INITIAL_GLOBAL_PAUSE, grants, eventConstraints: ['read_query', 'merge'],
  });
  assert.equal(constrained.allowed, false);
  assert.equal(constrained.code, 'GRANT_MISSING');

  const inside = authorizeAction({
    agentId: 'worker', origin: 'internal', action: 'merge', hierarchy,
    globalPause: INITIAL_GLOBAL_PAUSE, grants, eventConstraints: ['read_query', 'merge'],
  });
  assert.equal(inside.allowed, true);

  // Missing constraints fail closed: no grant-required action survives an empty intersection.
  const unconstrained = authorizeAction({
    agentId: 'worker', origin: 'internal', action: 'merge', hierarchy,
    globalPause: INITIAL_GLOBAL_PAUSE, grants,
  });
  assert.equal(unconstrained.allowed, false);

  // The owner origin is bound by grants alone.
  assert.equal(authorizeAction({
    agentId: 'worker', origin: 'owner', action: 'merge', hierarchy,
    globalPause: INITIAL_GLOBAL_PAUSE, grants: ['read_query'],
  }).code, 'GRANT_MISSING');
});

// ---------------------------------------------------------------------------
// 3. Global and subtree pause
// ---------------------------------------------------------------------------

const pauseFixture = () => {
  const hierarchy: AgentHierarchy = {
    root: node(null, ALL_ACTIONS),
    mid: node('root', ALL_ACTIONS),
    leaf: node('mid', ALL_ACTIONS),
    other: node(null, ALL_ACTIONS),
  };
  return { hierarchy, global: INITIAL_GLOBAL_PAUSE as GlobalPauseState };
};

test('a global pause covers everything, and each layer resumes on its own', () => {
  const { hierarchy } = pauseFixture();
  const paused = pauseGlobal(INITIAL_GLOBAL_PAUSE);
  assert.equal(paused.paused, true);
  assert.equal(paused.pauseEpoch, 1);
  assert.equal(isEffectivelyPaused('other', hierarchy, paused), true);

  const resumed = resumeGlobal(paused);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.pauseEpoch, 2);
  assert.equal(isEffectivelyPaused('leaf', hierarchy, resumed), false);

  // A repeat of the same transition is not a new generation.
  assert.equal(pauseGlobal(paused), paused);
  assert.equal(resumeGlobal(resumed), resumed);
});

test('an ancestor pause covers the whole subtree, and resuming one layer does not lift the others', () => {
  const { hierarchy } = pauseFixture();
  const rootPaused = pauseAgent(hierarchy, 'root', iso(T0));
  assert.equal(isEffectivelyPaused('leaf', rootPaused, INITIAL_GLOBAL_PAUSE), true);
  assert.equal(isEffectivelyPaused('other', rootPaused, INITIAL_GLOBAL_PAUSE), false, 'a sibling subtree is not covered');

  const leafPaused = pauseAgent(rootPaused, 'leaf', iso(T0 + 1000));
  assert.equal(isEffectivelyPaused('leaf', leafPaused, INITIAL_GLOBAL_PAUSE), true);
  // Resuming the leaf lifts only the leaf: the ancestor's pause still covers it.
  const leafResumed = resumeAgent(leafPaused, 'leaf');
  assert.equal(leafResumed.leaf!.pausedAt, null);
  assert.equal(leafResumed.leaf!.pauseEpoch, 2);
  assert.equal(leafResumed.root!.pausedAt, iso(T0));
  assert.equal(isEffectivelyPaused('leaf', leafResumed, INITIAL_GLOBAL_PAUSE), true);
  assert.equal(isEffectivelyPaused('mid', leafResumed, INITIAL_GLOBAL_PAUSE), true);

  const rootResumed = resumeAgent(leafResumed, 'root');
  assert.equal(rootResumed.root!.pauseEpoch, 2);
  assert.equal(isEffectivelyPaused('leaf', rootResumed, INITIAL_GLOBAL_PAUSE), false);

  // Pausing twice keeps the instant and the epoch it already has.
  assert.equal(pauseAgent(rootPaused, 'root', iso(T0 + 5000)), rootPaused);
  assert.equal(resumeAgent(rootResumed, 'root'), rootResumed);
});

test('any layer advancing its epoch refuses work admitted under the old one', () => {
  const { hierarchy } = pauseFixture();
  const captured = pauseEpochToken('leaf', hierarchy, INITIAL_GLOBAL_PAUSE);
  assert.deepEqual(ancestorChain(hierarchy, 'leaf'), ['leaf', 'mid', 'root']);

  const pausedRoot = pauseAgent(hierarchy, 'root', iso(T0));
  const current = pauseEpochToken('leaf', pausedRoot, INITIAL_GLOBAL_PAUSE);
  assert.notEqual(current, captured);
  assert.throws(() => verifyPauseEpoch(captured, current), refuses('STALE_PAUSE_EPOCH', (error) => {
    assert.equal(error.detail.captured, captured);
    assert.equal(error.detail.current, current);
  }));
  assert.doesNotThrow(() => verifyPauseEpoch(current, current));

  // Resuming moves the epoch too: work admitted while paused may not start after it.
  const resumedRoot = resumeAgent(pausedRoot, 'root');
  assert.throws(() => verifyPauseEpoch(current, pauseEpochToken('leaf', resumedRoot, INITIAL_GLOBAL_PAUSE)), refuses('STALE_PAUSE_EPOCH'));

  // The global switch is a layer like any other.
  assert.throws(
    () => verifyPauseEpoch(pauseEpochToken('leaf', hierarchy, INITIAL_GLOBAL_PAUSE), pauseEpochToken('leaf', hierarchy, pauseGlobal(INITIAL_GLOBAL_PAUSE))),
    refuses('STALE_PAUSE_EPOCH'),
  );

  // The token is the whole vector, not a maximum: a layer whose own epoch is far below another's
  // still invalidates work the moment it pauses, which a maximum would hide.
  let global: GlobalPauseState = INITIAL_GLOBAL_PAUSE;
  for (let round = 0; round < 5; round += 1) global = resumeGlobal(pauseGlobal(global));
  assert.equal(global.pauseEpoch, 10);
  const beforeLowPause = pauseEpochToken('leaf', hierarchy, global);
  const lowPaused = pauseAgent(hierarchy, 'root', iso(T0));
  assert.equal(lowPaused.root!.pauseEpoch, 1, 'the low layer only moved its own epoch');
  assert.notEqual(pauseEpochToken('leaf', lowPaused, global), beforeLowPause);
  assert.throws(() => verifyPauseEpoch(beforeLowPause, pauseEpochToken('leaf', lowPaused, global)), refuses('STALE_PAUSE_EPOCH'));

  // An unrelated subtree moving does not invalidate this one.
  const sibling = pauseFixture();
  assert.equal(pauseEpochToken('leaf', sibling.hierarchy, global), beforeLowPause);
  assert.equal(pauseEpochToken('leaf', pauseAgent(sibling.hierarchy, 'other', iso(T0)), global), beforeLowPause);

  assert.throws(() => verifyPauseEpoch(0 as unknown as PauseEpochToken, 1 as unknown as PauseEpochToken), refuses('INVALID_INPUT'));
});

test('pause and an open circuit stop new starts and new side effects, never a settlement', () => {
  const { hierarchy } = pauseFixture();
  const paused = pauseAgent(hierarchy, 'mid', iso(T0));
  const grants = effectiveAgentGrants(paused, 'leaf');
  const ask = (patch: Partial<Parameters<typeof authorizeAction>[0]>) => authorizeAction({
    agentId: 'leaf', origin: 'owner', action: 'read_query', hierarchy: paused, globalPause: INITIAL_GLOBAL_PAUSE, grants, ...patch,
  });

  const write = ask({ action: 'wiki_write' });
  assert.equal(write.allowed, false);
  assert.equal(write.code, 'PAUSED');
  assert.equal(write.reason, 'subtree_paused');

  // A read, an ask, a reply and a settlement are not new side effects.
  assert.equal(ask({ action: 'read_query' }).allowed, true);
  assert.equal(ask({ action: 'ask_user' }).allowed, true);
  assert.equal(ask({ action: 'settle_run' }).allowed, true);

  // The circuit behaves the same way, and a probe lease is what opens the half-open gate for a
  // single new effect. It is judged on a running subtree, so the pause is not the reason here.
  const running = pauseFixture();
  const circuitAsk = (patch: Partial<Parameters<typeof authorizeAction>[0]>) => authorizeAction({
    agentId: 'leaf', origin: 'owner', action: 'read_query', hierarchy: running.hierarchy,
    globalPause: INITIAL_GLOBAL_PAUSE, grants: effectiveAgentGrants(running.hierarchy, 'leaf'), ...patch,
  });
  const open = circuitAsk({ action: 'wiki_write', breaker: { state: 'open' } });
  assert.equal(open.code, 'BREAKER_OPEN');
  assert.equal(open.reason, 'circuit_open');
  assert.equal(circuitAsk({ action: 'wiki_write', breaker: { state: 'half_open' } }).code, 'BREAKER_HALF_OPEN_BUSY');
  assert.equal(circuitAsk({ action: 'wiki_write', breaker: { state: 'half_open', probeLeaseId: 'probe:1' } }).allowed, true);
  assert.equal(circuitAsk({ action: 'settle_run', breaker: { state: 'open' } }).allowed, true);
  assert.throws(() => circuitAsk({ action: 'wiki_write', breaker: { state: 'closed-ish' as unknown as BreakerState } }), refuses('INVALID_INPUT'));
});

// ---------------------------------------------------------------------------
// 4. The agent tree: cycles and the grant intersection
// ---------------------------------------------------------------------------

test('a self-loop, a two-hop cycle, a three-hop cycle and a missing parent are all refused', () => {
  const selfLoop: AgentHierarchy = { a: node('a', []) };
  assert.throws(() => validateAgentHierarchy(selfLoop), refuses('AGENT_CYCLE_DETECTED'));

  const twoHop: AgentHierarchy = { a: node('b', []), b: node('a', []) };
  assert.throws(() => validateAgentHierarchy(twoHop), refuses('AGENT_CYCLE_DETECTED'));

  const threeHop: AgentHierarchy = { a: node('b', []), b: node('c', []), c: node('a', []) };
  assert.throws(() => validateAgentHierarchy(threeHop), refuses('AGENT_CYCLE_DETECTED'));

  const orphan: AgentHierarchy = { a: node('ghost', []) };
  assert.throws(() => validateAgentHierarchy(orphan), refuses('NOT_FOUND'));

  // A malformed node is refused, never defaulted.
  assert.throws(() => validateAgentHierarchy({ a: { parentAgentId: null, pausedAt: null, pauseEpoch: 1.5, grants: [] } } as unknown as AgentHierarchy), refuses('INVALID_INPUT'));
  assert.throws(() => validateAgentHierarchy({ a: node(null, ['read_query', 7 as unknown as ActionKind]) }), refuses('INVALID_INPUT'));

  const valid: AgentHierarchy = {
    root: node(null, ALL_ACTIONS),
    mid: node('root', ALL_ACTIONS),
    leaf: node('mid', ALL_ACTIONS),
  };
  assert.doesNotThrow(() => validateAgentHierarchy(valid));
  assert.deepEqual(ancestorChain(valid, 'leaf'), ['leaf', 'mid', 'root']);
  assert.throws(() => ancestorChain(valid, 'ghost'), refuses('NOT_FOUND'));
});

test('a child grant is the strict intersection with every ancestor and can only shrink', () => {
  // The root holds neither release nor direct_write, so nothing below it may either.
  const ROOT_GRANTS: ActionKind[] = ['read_query', 'cross_agent_read', 'reply', 'ask_user', 'settle_run', 'merge', 'wiki_write'];
  const hierarchy: AgentHierarchy = {
    root: node(null, ROOT_GRANTS),
    mid: node('root', ['read_query', 'merge', 'release', 'ghost_grant' as ActionKind]),
    leaf: node('mid', ['read_query', 'merge', 'release', 'wiki_write']),
    loose: node('mid', ['read_query', 'merge', 'release', 'wiki_write', 'direct_write']),
  };
  // `release` is not held by the root, and the leaf's `wiki_write` is not held by the mid, so neither
  // appears; the unknown grant id in the mid means nothing.
  assert.deepEqual(effectiveAgentGrants(hierarchy, 'leaf'), ['read_query', 'merge']);
  assert.deepEqual(effectiveAgentGrants(hierarchy, 'loose'), ['read_query', 'merge'], 'a child cannot widen what the ancestors allow');
  assert.deepEqual(effectiveAgentGrants(hierarchy, 'mid'), ['read_query', 'merge']);
  assert.deepEqual(effectiveAgentGrants(hierarchy, 'root'), ROOT_GRANTS);
  assert.throws(() => effectiveAgentGrants(hierarchy, 'ghost'), refuses('NOT_FOUND'));
});

test('a cross-agent target excludes the caller itself, archived agents and anything out of scope', () => {
  const hierarchy: AgentHierarchy = {
    root: node(null, ALL_ACTIONS),
    worker: node('root', ALL_ACTIONS),
    'worker-2': node('root', ALL_ACTIONS),
    'worker-3': node('root', ALL_ACTIONS),
  };
  const base = { fromAgentId: 'worker', hierarchy, visibleAgentIds: ['root', 'worker', 'worker-2', 'worker-3'] };

  assert.throws(() => validateCrossAgentTarget({ ...base, targetAgentId: 'worker' }), refuses('AGENT_TARGET_REFUSED', (error) => {
    assert.equal(error.detail.reason, 'self');
  }));
  assert.throws(() => validateCrossAgentTarget({ ...base, targetAgentId: 'worker-3', archivedAgentIds: ['worker-3'] }), refuses('AGENT_TARGET_REFUSED', (error) => {
    assert.equal(error.detail.reason, 'archived');
  }));
  // Out of scope is answered as missing, without disclosing that the agent exists elsewhere.
  assert.throws(() => validateCrossAgentTarget({ ...base, targetAgentId: 'worker-2', visibleAgentIds: ['root', 'worker'] }), refuses('NOT_FOUND'));
  assert.throws(() => validateCrossAgentTarget({ ...base, targetAgentId: 'ghost', visibleAgentIds: ['root', 'worker', 'ghost'] }), refuses('NOT_FOUND'));
  assert.throws(() => validateCrossAgentTarget({ ...base, fromAgentId: 'ghost', targetAgentId: 'root' }), refuses('NOT_FOUND'));
  assert.doesNotThrow(() => validateCrossAgentTarget({ ...base, targetAgentId: 'worker-2' }));
});

// ---------------------------------------------------------------------------
// 5. Acceptance: idempotency, conflicts and one answer per revision
// ---------------------------------------------------------------------------

const acceptInput = (patch: Record<string, unknown> = {}) => ({
  eventId: 'e-1', recipientAgentId: 'a', threadId: 't-1', kind: 'inbound' as const, origin: 'external' as EventOrigin,
  sourceBinding: 'webhook', externalId: 'ext-1', payload: { question: 'read this' }, pauseEpochSnapshot: ACCEPT_EPOCH,
  ...patch,
});

test('the same external id with the same body is one event, and never moves the inbox position', () => {
  const store = createMemoryEventStore();
  const clock = virtualClock();
  const first = acceptEvent(store, acceptInput(), clock.now);
  assert.equal(first.status, 'accepted');
  const event: AcceptedEvent = first.event;
  assert.equal(event.acceptedSeq, 1);
  assert.equal(event.eventId, 'e-1');
  assert.equal(event.recipientAgentId, 'a');
  assert.equal(event.threadId, 't-1');
  assert.equal(event.kind, 'inbound');
  assert.equal(event.origin, 'external');
  assert.equal(event.rootEventId, 'e-1');
  assert.equal(event.causationId, null);
  assert.equal(event.sourceBinding, 'webhook');
  assert.equal(event.externalId, 'ext-1');
  assert.match(event.payloadHash, /^[0-9a-f]{64}$/);
  assert.equal(event.pauseEpochSnapshot, ACCEPT_EPOCH);
  assert.equal(event.createdAt, iso(T0));

  // The same body written in another key order is the same body.
  const replay = acceptEvent(store, acceptInput({ payload: { question: 'read this' } }), clock.now);
  assert.equal(replay.status, 'duplicate');
  assert.deepEqual(replay.event, first.event);
  assert.equal(replay.event.acceptedSeq, 1, 'a duplicate does not spend a position');
  assert.equal(store.listAccepted('a').length, 1);

  // Another id is another event, and the position moves once.
  const next = acceptEvent(store, acceptInput({ eventId: 'e-2', externalId: 'ext-2', payload: { question: 'again' } }), clock.now);
  assert.equal(next.status, 'accepted');
  assert.equal(next.event.acceptedSeq, 2);

  // Another source binding is another identity space.
  const elsewhere = acceptEvent(store, acceptInput({ eventId: 'e-3', sourceBinding: 'other-source' }), clock.now);
  assert.equal(elsewhere.status, 'accepted');

  // A recipient's own inbox counts from one.
  const listener = acceptEvent(store, acceptInput({ eventId: 'e-4', recipientAgentId: 'b' }), clock.now);
  assert.equal(listener.status, 'accepted');
  assert.equal(listener.event.acceptedSeq, 1);

  // Without an external id there is nothing to deduplicate by: two arrivals are two events.
  const anonymousA = acceptEvent(store, acceptInput({ eventId: 'e-5', externalId: null }), clock.now);
  const anonymousB = acceptEvent(store, acceptInput({ eventId: 'e-6', externalId: '   ' }), clock.now);
  assert.equal(anonymousA.status, 'accepted');
  assert.equal(anonymousB.status, 'accepted');
  assert.equal(anonymousA.event.externalId, null);
  assert.equal(anonymousB.event.externalId, null);
});

test('the same external id with another body is a conflict, not a second event', () => {
  const store = createMemoryEventStore();
  const clock = virtualClock();
  acceptEvent(store, acceptInput(), clock.now);
  assert.throws(
    () => acceptEvent(store, acceptInput({ eventId: 'e-2', payload: { question: 'something else' } }), clock.now),
    refuses('EVENT_ID_CONFLICT', (error) => {
      assert.equal(error.detail.reason, 'payload_conflict');
      assert.equal(error.detail.externalId, 'ext-1');
      assert.equal(error.detail.sourceBinding, 'webhook');
      assert.equal(error.detail.existingEventId, 'e-1');
      // The body itself never appears in the refusal.
      assert.equal(JSON.stringify(error.detail).includes('something else'), false);
    }),
  );
  assert.equal(store.listAccepted('a').length, 1);
  assert.equal(store.listAccepted('a')[0]!.acceptedSeq, 1);

  // An event id is an identity too: another event cannot reuse one. It is asked about a distinct
  // external id, since the same one would answer as a duplicate before the event id is read.
  assert.throws(
    () => acceptEvent(store, acceptInput({ eventId: 'e-1', externalId: 'ext-2' }), clock.now),
    refuses('INVALID_INPUT', (error) => assert.equal(error.detail.reason, 'event_id_reused')),
  );

  // A payload the ledger cannot hash is refused before anything is written.
  assert.throws(() => payloadHashOf({ value: 1n }), refuses('INVALID_INPUT'));
  assert.throws(() => acceptEvent(store, acceptInput({ eventId: 'e-9', externalId: 'ext-9', payload: { value: 1n } }), clock.now), refuses('INVALID_INPUT'));
});

test('a payload hash is canonical and is derived here, never asserted by the caller', () => {
  assert.equal(payloadHashOf({ a: 1, b: [2, 3] }), payloadHashOf({ b: [2, 3], a: 1 }));
  assert.notEqual(payloadHashOf({ a: 1 }), payloadHashOf({ a: 2 }));
  assert.match(payloadHashOf(null), /^[0-9a-f]{64}$/);

  // A caller cannot hand in a hash of its own and have a different body pass as already seen: the
  // body that arrived is what is hashed.
  const store = createMemoryEventStore();
  const first = acceptEvent(store, acceptInput({ payload: { v: 1 } }), virtualClock().now);
  assert.equal(first.status, 'accepted');
  assert.notEqual(first.event.payloadHash, payloadHashOf({ v: 2 }));
  assert.throws(() => acceptEvent(store, acceptInput({ eventId: 'e-2', payload: { v: 2 } }), virtualClock().now), refuses('EVENT_ID_CONFLICT'));
  // A missing epoch is refused, not read as a fresh one.
  assert.throws(
    () => acceptEvent(store, acceptInput({ eventId: 'e-3', externalId: 'ext-3', pauseEpochSnapshot: '' }), virtualClock().now),
    refuses('INVALID_INPUT'),
  );
});

test('a replay under the same external id cannot present itself as more exposed', () => {
  const store = createMemoryEventStore();
  const clock = virtualClock();
  const recorded = acceptEvent(store, acceptInput({ origin: 'internal' }), clock.now);
  assert.equal(recorded.event.origin, 'internal');

  // The same identity arriving with a more exposed claim is not the same event: it would otherwise
  // return the older, lower origin and quietly drop a stranger's taint.
  assert.throws(
    () => acceptEvent(store, acceptInput({ eventId: 'e-2', origin: 'external', rootEventId: 'e-9' }), clock.now),
    refuses('EVENT_ID_CONFLICT', (error) => {
      assert.equal(error.detail.reason, 'origin_conflict');
      assert.equal(error.detail.recordedOrigin, 'internal');
      assert.equal(error.detail.arrivingOrigin, 'external');
    }),
  );
  assert.equal(store.listAccepted('a').length, 1);

  // The other direction is a plain duplicate: the recorded taint is kept, never lowered.
  const external = acceptEvent(store, acceptInput({ eventId: 'e-9', externalId: 'ext-9', origin: 'external' }), clock.now);
  const replay = acceptEvent(store, acceptInput({ eventId: 'e-10', externalId: 'ext-9', origin: 'internal' }), clock.now);
  assert.equal(replay.status, 'duplicate');
  assert.equal(replay.event.eventId, external.event.eventId);
  assert.equal(replay.event.origin, 'external');
});

test('a causation id must name an accepted event, and it carries the root and the taint', () => {
  const store = createMemoryEventStore();
  const clock = virtualClock();
  assert.throws(
    () => acceptEvent(store, acceptInput({ eventId: 'e-2', causationId: 'e-1' }), clock.now),
    refuses('NOT_FOUND', (error) => assert.equal(error.detail.causationId, 'e-1')),
  );

  const root = acceptEvent(store, acceptInput(), clock.now);
  const child = acceptEvent(store, acceptInput({ eventId: 'e-2', causationId: 'e-1', kind: 'cross_agent_message', origin: 'internal', externalId: null }), clock.now);
  assert.equal(child.event.rootEventId, root.event.rootEventId);
  assert.equal(child.event.origin, 'external');
  assert.equal(child.event.causationId, 'e-1');

  // Ancestor origins a caller already knows are merged in the same way.
  const withAncestors = acceptEvent(store, acceptInput({ eventId: 'e-3', externalId: null, origin: 'internal', ancestorOrigins: ['external'] }), clock.now);
  assert.equal(withAncestors.event.origin, 'external');
  assert.throws(
    () => acceptEvent(store, acceptInput({ eventId: 'e-4', externalId: null, ancestorOrigins: ['bogus' as EventOrigin] }), clock.now),
    refuses('INVALID_INPUT'),
  );
});

test('a question at a revision is consumed once, and the thread keeps its taint', () => {
  const store: EventStore = createMemoryEventStore();
  const clock = virtualClock();
  registerQuestion(store, { questionId: 'q-1', revision: 3, threadOrigin: 'external' });

  const answer = consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, clock.now);
  assert.equal(answer.origin, 'external', 'an owner answer never washes an external thread');
  assert.equal(answer.revision, 3);
  assert.equal(answer.consumedAt, iso(T0));

  assert.throws(
    () => consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, clock.now),
    refuses('ANSWER_ALREADY_CONSUMED', (error) => {
      assert.equal(error.detail.questionId, 'q-1');
      assert.equal(error.detail.revision, 3);
    }),
  );
  // A superseded revision is refused rather than applied.
  assert.throws(() => consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 2, answerOrigin: 'owner' }, clock.now), refuses('INVALID_INPUT'));
  assert.throws(() => consumeQuestionAnswer(store, { questionId: 'ghost', expectedRevision: 1, answerOrigin: 'owner' }, clock.now), refuses('NOT_FOUND'));

  // A revision is only ever a later one. Accepting an older registration would replace the consumed
  // record with a fresh one, and the same (question, revision) could then be consumed twice.
  assert.throws(
    () => registerQuestion(store, { questionId: 'q-1', revision: 2, threadOrigin: 'external' }),
    refuses('INVALID_INPUT', (error) => assert.equal(error.detail.reason, 'revision_not_ahead')),
  );
  // Re-registering the same revision keeps the consumed record as it is.
  registerQuestion(store, { questionId: 'q-1', revision: 3, threadOrigin: 'external' });
  assert.throws(
    () => consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 3, answerOrigin: 'owner' }, clock.now),
    refuses('ANSWER_ALREADY_CONSUMED'),
  );

  // Re-asked at a new revision: a new instance, and the answer merges with the frozen thread origin.
  registerQuestion(store, { questionId: 'q-1', revision: 4, threadOrigin: 'external' });
  const later = consumeQuestionAnswer(store, { questionId: 'q-1', expectedRevision: 4, answerOrigin: 'internal' }, clock.now);
  assert.equal(later.origin, 'external');
  assert.throws(() => registerQuestion(store, { questionId: 'q-1', revision: 4, threadOrigin: 'owner' }), refuses('INVALID_INPUT'));

  // The same question on an internal thread merges to the answer's origin instead.
  registerQuestion(store, { questionId: 'q-2', revision: 1, threadOrigin: 'internal' });
  assert.equal(consumeQuestionAnswer(store, { questionId: 'q-2', expectedRevision: 1, answerOrigin: 'owner' }, clock.now).origin, 'owner');
});

// ---------------------------------------------------------------------------
// 6. The inbound chain rate rule
// ---------------------------------------------------------------------------

interface BreakerFixture {
  readonly clock: VirtualClock;
  readonly store: ReturnType<typeof createMemoryBreakerStore>;
  readonly breaker: CircuitBreaker;
}

function breakerFixture(config: Partial<BreakerConfig> = {}): BreakerFixture {
  const clock = virtualClock();
  const store = createMemoryBreakerStore();
  const breaker = createCircuitBreaker(store, config, clock.now);
  return { clock, store, breaker };
}

const SCOPE: BreakerScope = { agentId: 'worker', origin: 'owner', budgetKey: 'proj' };

const effect = (fix: BreakerFixture, patch: Partial<EffectRequest> = {}) =>
  fix.breaker.beginEffect({ ...SCOPE, kind: 'cross_agent_message', ...patch });

const settle = (fix: BreakerFixture, patch: Partial<SettlementReport>) =>
  fix.breaker.settleEffect({ ...SCOPE, ...patch } as SettlementReport);

const technical = (reason: TechnicalFailureReason) => ({ kind: 'technical_failure' as const, reason });

// The scope key is the port's key; the tests read the store through it to prove a refusal wrote
// nothing.
const breakerScopeKeyOf = (scope: BreakerScope): string => JSON.stringify([scope.agentId, scope.origin, scope.budgetKey]);

test('thirty acceptances on one chain root inside the minute open the circuit', () => {
  const fix = breakerFixture();
  for (let n = 1; n <= 29; n += 1) {
    const decision = effect(fix, { rootEventId: 'root-1' });
    assert.equal(decision.allowed, true, `acceptance ${n} is inside the limit`);
    assert.equal(decision.counted, true);
  }
  // Retries, polls, diagnostics and streamed fragments never spend the budget, however many arrive.
  for (const kind of UNCOUNTED_EVENT_KINDS) {
    for (let n = 0; n < 15; n += 1) {
      const decision = effect(fix, { kind, rootEventId: null });
      assert.equal(decision.allowed, true);
      assert.equal(decision.counted, false, `${kind} must not count`);
      assert.equal(decision.reason, 'uncounted_kind');
    }
  }
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'closed');

  const tripped = effect(fix, { rootEventId: 'root-1' });
  assert.equal(tripped.allowed, false, 'the acceptance that reaches the limit is the one refused');
  assert.equal(tripped.code, 'BREAKER_OPEN');
  assert.equal(tripped.reason, 'root_chain_rate');
  assert.equal(tripped.counted, true);
  assert.equal(tripped.emitInterrupt, true, 'the owner is told once per generation');
  assert.equal(tripped.generation, 1);
  assert.equal(tripped.retryAfterMs, 5 * MINUTE);

  const snapshot = fix.breaker.stateOf(SCOPE)!;
  assert.equal(snapshot.state, 'open');
  assert.equal(snapshot.generation, 1);
  assert.equal(snapshot.openReason, 'inbound_rate');
  assert.equal(snapshot.openStep, 0);
  assert.equal(snapshot.openUntilAt, iso(T0 + 5 * MINUTE));
  assert.equal(snapshot.probeLeaseId, null);

  // The same generation never notifies twice, whatever observes it next.
  const repeat = effect(fix, { rootEventId: 'root-1' });
  assert.equal(repeat.code, 'BREAKER_OPEN');
  assert.equal(repeat.reason, 'circuit_open');
  assert.equal(repeat.emitInterrupt, false);
  assert.equal(repeat.counted, false);
  const settled = fix.breaker.settleEffect({ ...SCOPE, runId: 'run-1', end: { kind: 'reliable_success' } });
  assert.equal(settled.emitInterrupt, false);
});

test('one agent and origin reaching the wider limit opens its own circuit, and other scopes stay closed', () => {
  const fix = breakerFixture();
  for (let n = 1; n <= 119; n += 1) {
    // Every acceptance has its own chain root, so only the scope-wide rule can be reached.
    assert.equal(effect(fix, { rootEventId: `root-${n}` }).allowed, true);
  }
  const tripped = effect(fix, { rootEventId: 'root-120' });
  assert.equal(tripped.allowed, false);
  assert.equal(tripped.reason, 'agent_origin_rate');
  assert.equal(tripped.emitInterrupt, true);

  // Another agent, another origin and another budget are other circuits.
  const neighbour = effect(fix, { agentId: 'neighbour', rootEventId: 'root-1' });
  assert.equal(neighbour.allowed, true);
  assert.equal(fix.breaker.stateOf({ ...SCOPE, agentId: 'neighbour' })!.state, 'closed');
  assert.equal(fix.breaker.stateOf({ ...SCOPE, origin: 'internal' }), null);
});

test('the window slides: an arrival one millisecond inside it counts, exactly one minute later it has left', () => {
  const inside = breakerFixture();
  for (let n = 1; n <= 29; n += 1) assert.equal(effect(inside, { rootEventId: 'root-1' }).allowed, true);
  inside.clock.advance(60_000 - 1);
  assert.equal(effect(inside, { rootEventId: 'root-1' }).allowed, false, 'still inside the window');

  const outside = breakerFixture();
  for (let n = 1; n <= 29; n += 1) assert.equal(effect(outside, { rootEventId: 'root-1' }).allowed, true);
  outside.clock.advance(60_000);
  const after = effect(outside, { rootEventId: 'root-1' });
  assert.equal(after.allowed, true, 'the older arrivals have slid out');
  assert.equal(after.counted, true);
  assert.equal(outside.breaker.stateOf(SCOPE)!.state, 'closed');

  // A trip is not permanent: once the window is over the one probe lease is handed out, and a
  // healthy probe closes the circuit.
  const recovering = breakerFixture();
  for (let n = 1; n <= 30; n += 1) effect(recovering, { rootEventId: 'root-1' });
  assert.equal(recovering.breaker.stateOf(SCOPE)!.state, 'open');
  recovering.clock.advance(5 * MINUTE);
  const probe = effect(recovering, { rootEventId: 'root-1' });
  assert.equal(probe.allowed, true);
  assert.equal(probe.reason, 'half_open_probe');
  assert.ok(probe.probeLeaseId);
  const closed = recovering.breaker.settleEffect({ ...SCOPE, runId: 'run-ok', probeLeaseId: probe.probeLeaseId!, end: { kind: 'reliable_success' } });
  assert.equal(closed.allowed, true);
  assert.equal(recovering.breaker.stateOf(SCOPE)!.state, 'closed');
  assert.equal(recovering.breaker.stateOf(SCOPE)!.generation, 1);
});

test('a counted kind without its chain root and malformed scopes are refused before anything is written', () => {
  const fix = breakerFixture();
  assert.throws(() => effect(fix), refuses('INVALID_INPUT', (error) => assert.equal(error.detail.field, 'rootEventId')));
  assert.throws(() => effect(fix, { kind: 'poll', agentId: '' }), refuses('INVALID_INPUT'));
  assert.throws(() => effect(fix, { kind: 'poll', budgetKey: '  ' }), refuses('INVALID_INPUT'));
  assert.throws(() => effect(fix, { kind: 'poll', origin: 'nobody' as EventOrigin }), refuses('INVALID_INPUT'));
  assert.throws(() => effect(fix, { kind: 'invented' as EffectRequest['kind'] }), refuses('INVALID_INPUT'));
  assert.throws(() => effect(fix, { kind: 'poll', rootEventId: '  ' }), refuses('INVALID_INPUT'));
  assert.throws(() => fix.breaker.stateOf({ ...SCOPE, agentId: '' }), refuses('INVALID_INPUT'));
  assert.equal(fix.breaker.stateOf(SCOPE), null, 'a refused request writes nothing');
  assert.equal(fix.store.read(breakerScopeKeyOf(SCOPE)), null);

  // A breaker needs a store and a clock.
  assert.throws(() => createCircuitBreaker(null as unknown as ReturnType<typeof createMemoryBreakerStore>), refuses('INVALID_INPUT'));
  assert.throws(() => createCircuitBreaker(createMemoryBreakerStore(), { rootChainLimit: 0 }), refuses('INVALID_INPUT'));
  assert.throws(() => createCircuitBreaker(createMemoryBreakerStore(), { backoffMs: [] }), refuses('INVALID_INPUT'));
  assert.throws(() => createCircuitBreaker(createMemoryBreakerStore(), {}, 'now' as unknown as Clock), refuses('INVALID_INPUT'));
  assert.deepEqual(DEFAULT_BREAKER_CONFIG.backoffMs.map((ms) => ms / MINUTE), [5, 10, 20, 40, 60]);
});

// ---------------------------------------------------------------------------
// 7. The consecutive technical failure rule, and the long run it must not touch
// ---------------------------------------------------------------------------

test('two hours of a healthy long run accumulate nothing: heartbeats, logs, a quota rest, a waiting person, a cancel, a recovery', () => {
  const fix = breakerFixture();
  const reasons: NonTechnicalReason[] = [...NON_TECHNICAL_REASONS];
  const uncountedKinds = [...UNCOUNTED_EVENT_KINDS];
  // One counted acceptance first, so the zero below is read out of a record that really exists: a
  // regression that writes nothing would otherwise make the assertion vacuous.
  assert.equal(effect(fix, { rootEventId: 'root-1' }).counted, true);
  // Two hours in half-minute steps, with every kind of ordinary life in between.
  for (let step = 0; step < 240; step += 1) {
    fix.clock.advance(30_000);
    const progress = settle(fix, { runId: 'long-run', end: { kind: 'non_technical_end', reason: reasons[step % reasons.length]! } });
    assert.equal(progress.counted, false, `${reasons[step % reasons.length]} must not count`);
    const poll = effect(fix, { kind: uncountedKinds[step % uncountedKinds.length]!, rootEventId: null });
    assert.equal(poll.allowed, true);
    assert.equal(poll.counted, false);
  }
  const snapshot = fix.breaker.stateOf(SCOPE);
  assert.ok(snapshot !== null, 'the run left a record to read');
  assert.equal(snapshot.failureCount, 0, 'a healthy long run leaves zero failures');
  assert.equal(snapshot.state, 'closed');
});

test('one run reported twice counts once, and a reliable success puts the count back to zero', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 10; n += 1) {
    const decision = settle(fix, { runId: 'run-1', end: technical('transport_error') });
    assert.equal(decision.counted, n === 0, 'the same run is recognised after its first report');
    assert.equal(decision.reason, n === 0 ? 'failure_recorded' : 'duplicate_failure_report');
    // `allowed` answers whether a new effect may start, not whether the report was taken; the circuit
    // is still closed and below the limit here.
    assert.equal(decision.allowed, true);
  }
  assert.equal(fix.breaker.stateOf(SCOPE)!.failureCount, 1);

  // A report without a run identity has nothing to recognise it by, so each one counts.
  const anonymous = settle(fix, { runId: null, end: technical('tool_failure') });
  assert.equal(anonymous.counted, true);
  assert.equal(fix.breaker.stateOf(SCOPE)!.failureCount, 2);

  const success = settle(fix, { runId: 'run-1', end: { kind: 'reliable_success' } });
  assert.equal(success.counted, false);
  assert.equal(success.allowed, true);
  assert.equal(fix.breaker.stateOf(SCOPE)!.failureCount, 0);
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'closed');

  // Every reason is in one of the two vocabularies and nowhere else.
  for (const reason of TECHNICAL_FAILURE_REASONS) {
    const fresh = breakerFixture();
    assert.equal(settle(fresh, { runId: `r-${reason}`, end: technical(reason) }).counted, true, `${reason} is a technical failure`);
    assert.equal(fresh.breaker.stateOf(SCOPE)!.failureCount, 1);
  }
  for (const reason of NON_TECHNICAL_REASONS) {
    const fresh = breakerFixture();
    assert.equal(settle(fresh, { runId: `r-${reason}`, end: { kind: 'non_technical_end', reason } }).counted, false, `${reason} is ordinary life`);
  }
  assert.throws(() => settle(fix, { runId: 'r-x', end: { kind: 'technical_failure', reason: 'owner_cancel' as TechnicalFailureReason } }), refuses('INVALID_INPUT'));
  assert.throws(() => settle(fix, { runId: 'r-x', end: { kind: 'non_technical_end', reason: 'executor_crash' as NonTechnicalReason } }), refuses('INVALID_INPUT'));
});

test('a settlement report no one can recognise is refused instead of read as a healthy path', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 5; n += 1) settle(fix, { runId: `run-${n}`, end: technical('executor_crash') });
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'open');

  // Wave 2E feeds this from ledger rows, where a kind nobody knows could otherwise fall through to
  // the success branch and clear a circuit on a report no one understands.
  assert.throws(() => settle(fix, { runId: 'run-x', end: { kind: 'reliable_sucess' } as unknown as SettlementReport['end'] }), refuses('INVALID_INPUT'));
  assert.throws(() => settle(fix, { runId: 'run-x', end: {} as SettlementReport['end'] }), refuses('INVALID_INPUT'));
  assert.throws(
    () => settle(fix, { runId: 'run-x', end: { kind: 'reliable_success', reason: 'transport_error' } as unknown as SettlementReport['end'] }),
    refuses('INVALID_INPUT'),
  );

  // Nothing the refused reports said reached the circuit.
  const snapshot = fix.breaker.stateOf(SCOPE)!;
  assert.equal(snapshot.state, 'open');
  assert.equal(snapshot.failureCount, 5);
  assert.equal(snapshot.openStep, 0);
});

test('five settled technical failures open the circuit, which then walks the ladder 5 / 10 / 20 / 40 / 60 / 60', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 5; n += 1) {
    const decision = settle(fix, { runId: `run-${n}`, end: technical('executor_crash') });
    assert.equal(decision.counted, true);
    assert.equal(decision.emitInterrupt, n === 4, 'only the opening generation notifies');
  }
  let snapshot = fix.breaker.stateOf(SCOPE)!;
  assert.equal(snapshot.state, 'open');
  assert.equal(snapshot.openReason, 'consecutive_failures');
  assert.equal(snapshot.openStep, 0);
  assert.equal(snapshot.failureCount, 5);
  assert.equal(snapshot.retryAfterMs, 5 * MINUTE);

  // Each failed probe re-opens one rung higher, capped at the last one.
  for (const expectedMinutes of [10, 20, 40, 60, 60]) {
    snapshot = fix.breaker.stateOf(SCOPE)!;
    assert.equal(snapshot.state, 'open');
    fix.clock.advance(snapshot.retryAfterMs);
    const probe = effect(fix, { rootEventId: `probe-${expectedMinutes}` });
    assert.equal(probe.allowed, true, 'the window is over, so one probe may go out');
    assert.equal(probe.reason, 'half_open_probe');
    assert.ok(probe.probeLeaseId);
    assert.equal(probe.emitInterrupt, false, 'the generation did not change by handing out a lease');

    const failed = settle(fix, {
      runId: `probe-run-${expectedMinutes}`, probeLeaseId: probe.probeLeaseId!,
      end: { kind: 'technical_failure', reason: 'executor_crash' },
    });
    assert.equal(failed.reason, 'probe_failed');
    assert.equal(failed.allowed, false);
    assert.equal(failed.emitInterrupt, true, 'a new generation notifies once');
    assert.equal(failed.retryAfterMs, expectedMinutes * MINUTE);
    // The same generation does not notify again.
    assert.equal(effect(fix, { rootEventId: `after-${expectedMinutes}` }).emitInterrupt, false);
  }

  // A healthy probe closes the circuit and clears the ladder.
  snapshot = fix.breaker.stateOf(SCOPE)!;
  fix.clock.advance(snapshot.retryAfterMs);
  const probe = effect(fix, { rootEventId: 'probe-ok' });
  assert.equal(probe.allowed, true);
  assert.ok(probe.probeLeaseId);
  const recovered = settle(fix, { runId: 'run-ok', probeLeaseId: probe.probeLeaseId!, end: { kind: 'reliable_success' } });
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.reason, 'reliable_success');
  snapshot = fix.breaker.stateOf(SCOPE)!;
  assert.equal(snapshot.state, 'closed');
  assert.equal(snapshot.openStep, 0);
  assert.equal(snapshot.failureCount, 0);
  assert.equal(snapshot.probeLeaseId, null);
});

test('a half-open circuit lets exactly one probe lease through', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 5; n += 1) settle(fix, { runId: `run-${n}`, end: technical('protocol_error') });
  fix.clock.advance(5 * MINUTE);
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'half_open');

  const first = effect(fix, { rootEventId: 'probe-1' });
  assert.equal(first.allowed, true);
  assert.ok(first.probeLeaseId);
  assert.equal(fix.breaker.stateOf(SCOPE)!.probeLeaseId, first.probeLeaseId);

  // A second concurrent request is refused without touching the lease.
  const second = effect(fix, { rootEventId: 'probe-2' });
  assert.equal(second.allowed, false);
  assert.equal(second.code, 'BREAKER_HALF_OPEN_BUSY');
  assert.equal(second.reason, 'half_open_busy');
  assert.equal(second.probeLeaseId, null);

  // The very lease continuing is the same probe, spending nothing again.
  const carried = effect(fix, { rootEventId: 'probe-1', probeLeaseId: first.probeLeaseId });
  assert.equal(carried.allowed, true);
  assert.equal(carried.counted, false);
  assert.equal(carried.probeLeaseId, first.probeLeaseId);

  // A probe that ends with no verdict releases the lease so another may take it.
  const inconclusive = settle(fix, { runId: 'run-x', probeLeaseId: first.probeLeaseId!, end: { kind: 'non_technical_end', reason: 'waiting_person' } });
  assert.equal(inconclusive.counted, false);
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'half_open');
  assert.equal(fix.breaker.stateOf(SCOPE)!.probeLeaseId, null);
  assert.equal(effect(fix, { rootEventId: 'probe-3' }).allowed, true);
});

test('a probe nobody answers re-opens the circuit one rung up instead of standing half open for ever', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 5; n += 1) settle(fix, { runId: `run-${n}`, end: technical('tool_failure') });
  fix.clock.advance(5 * MINUTE);
  const probe = effect(fix, { rootEventId: 'probe-1' });
  assert.equal(probe.allowed, true);
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'half_open');
  const lease = fix.breaker.stateOf(SCOPE)!.probeLeaseId;
  assert.equal(lease, probe.probeLeaseId);
  assert.equal(fix.breaker.stateOf(SCOPE)!.probeStartedAt, iso(T0 + 5 * MINUTE));
  assert.equal(fix.breaker.stateOf(SCOPE)!.generation, 1);

  // The probe is never heard from. No failure is invented, but no recovery was observed either, so
  // the circuit cannot stay half open for ever: it re-opens one rung up, which bounds how often a
  // hanging executor is probed and tells the owner once for the new generation.
  fix.clock.advance(DEFAULT_BREAKER_CONFIG.probeTimeoutMs);
  const snapshot = fix.breaker.stateOf(SCOPE)!;
  assert.equal(snapshot.state, 'open');
  assert.equal(snapshot.openReason, 'probe_timeout');
  assert.equal(snapshot.openStep, 1, 'the ladder moved up one rung');
  assert.equal(snapshot.generation, 2);
  assert.equal(snapshot.probeLeaseId, null, 'the unanswered lease is gone');
  assert.equal(snapshot.retryAfterMs, 10 * MINUTE);

  // A new start is still refused, and the new generation notifies the owner exactly once.
  const refused = effect(fix, { rootEventId: 'probe-2' });
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, 'BREAKER_OPEN');
  assert.equal(refused.emitInterrupt, true);
  assert.equal(effect(fix, { rootEventId: 'probe-3' }).emitInterrupt, false);

  // After the new window one probe may go out again; it is the module's own lease this time.
  fix.clock.advance(10 * MINUTE);
  const next = effect(fix, { rootEventId: 'probe-4' });
  assert.equal(next.allowed, true);
  assert.equal(next.reason, 'half_open_probe');
  assert.equal(isProbeLeaseId(next.probeLeaseId), true, 'the lease is never the caller\'s own token');
  assert.notEqual(next.probeLeaseId, lease);

  // A second unanswered probe climbs another rung rather than standing still: the executor that hangs
  // on every probe is probed less and less often, and each new generation tells the owner once.
  fix.clock.advance(DEFAULT_BREAKER_CONFIG.probeTimeoutMs);
  const second = fix.breaker.stateOf(SCOPE)!;
  assert.equal(second.state, 'open');
  assert.equal(second.openStep, 2);
  assert.equal(second.generation, 3);
  assert.equal(second.retryAfterMs, 20 * MINUTE);

  // A verdict that arrives after the lease expired is still an observation, just not that probe's: a
  // reliable success closes the circuit for anything but inbound volume.
  const late = settle(fix, { runId: 'run-probe-1', probeLeaseId: lease!, end: { kind: 'reliable_success' } });
  assert.equal(late.reason, 'reliable_success');
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'closed');
});

test('an instant the store cannot read does not freeze a circuit', () => {
  const fix = breakerFixture();
  // A record a later wave wrote badly: the open window is not an instant. Read as "not due yet" it
  // would hold the circuit for ever, so it is read as due.
  fix.store.write({
    scopeKey: breakerScopeKeyOf(SCOPE),
    agentId: SCOPE.agentId, origin: SCOPE.origin, budgetKey: SCOPE.budgetKey,
    state: 'open', generation: 1, failures: [], rootAcceptances: {}, scopeAcceptances: [],
    openUntilAt: 'not-an-instant', openStep: 0, openReason: 'consecutive_failures',
    probeLeaseId: null, probeStartedAt: null, interruptEmittedGeneration: 1, updatedAt: iso(T0),
  });
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'half_open');
  assert.equal(fix.breaker.stateOf(SCOPE)!.retryAfterMs, 0);
  const probe = effect(fix, { rootEventId: 'probe-1' });
  assert.equal(probe.allowed, true);

  // The same for a probe whose start cannot be read: it is treated as timed out and re-opens.
  fix.store.write({ ...fix.store.read(breakerScopeKeyOf(SCOPE))!, probeStartedAt: 'whenever' });
  const reopened = fix.breaker.stateOf(SCOPE)!;
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.openReason, 'probe_timeout');
  assert.equal(reopened.openStep, 1);
  assert.equal(reopened.retryAfterMs, 10 * MINUTE);
  assert.equal(reopened.generation, 2);

  // A column a migration never backfilled is the same thing as an instant nobody can read: an open
  // circuit with no window, and a leased probe with no start, both move rather than hold.
  const noWindow = breakerFixture();
  noWindow.store.write({
    scopeKey: breakerScopeKeyOf(SCOPE),
    agentId: SCOPE.agentId, origin: SCOPE.origin, budgetKey: SCOPE.budgetKey,
    state: 'open', generation: 1, failures: [], rootAcceptances: {}, scopeAcceptances: [],
    openUntilAt: null, openStep: 0, openReason: 'consecutive_failures',
    probeLeaseId: null, probeStartedAt: null, interruptEmittedGeneration: 1, updatedAt: iso(T0),
  });
  assert.equal(noWindow.breaker.stateOf(SCOPE)!.state, 'half_open');
  assert.equal(effect(noWindow, { rootEventId: 'probe-1' }).allowed, true);

  const noStart = breakerFixture();
  noStart.store.write({
    scopeKey: breakerScopeKeyOf(SCOPE),
    agentId: SCOPE.agentId, origin: SCOPE.origin, budgetKey: SCOPE.budgetKey,
    state: 'half_open', generation: 1, failures: [], rootAcceptances: {}, scopeAcceptances: [],
    openUntilAt: null, openStep: 0, openReason: 'consecutive_failures',
    probeLeaseId: 'probe:0123456789abcdef', probeStartedAt: null, interruptEmittedGeneration: 1, updatedAt: iso(T0),
  });
  assert.equal(noStart.breaker.stateOf(SCOPE)!.state, 'open');
  assert.equal(noStart.breaker.stateOf(SCOPE)!.openStep, 1);

  // A state nobody wrote is refused rather than read as "not open", which would let every request
  // through while the circuit believed itself engaged.
  const bogus = breakerFixture();
  bogus.store.write({
    scopeKey: breakerScopeKeyOf(SCOPE),
    agentId: SCOPE.agentId, origin: SCOPE.origin, budgetKey: SCOPE.budgetKey,
    state: 'halted' as unknown as 'open', generation: 1, failures: [], rootAcceptances: {}, scopeAcceptances: [],
    openUntilAt: null, openStep: 0, openReason: null,
    probeLeaseId: null, probeStartedAt: null, interruptEmittedGeneration: 0, updatedAt: iso(T0),
  });
  assert.throws(() => effect(bogus, { rootEventId: 'root-1' }), refuses('INVALID_INPUT', (error) => assert.equal(error.detail.field, 'state')));
  assert.throws(() => bogus.breaker.stateOf(SCOPE), refuses('INVALID_INPUT'));
});

test('an open circuit stops new starts and never the settlement of a run already under way', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 5; n += 1) settle(fix, { runId: `run-${n}`, end: technical('executor_timeout') });
  const before = fix.breaker.stateOf(SCOPE)!;
  assert.equal(before.state, 'open');

  // A new start is refused.
  assert.equal(effect(fix, { rootEventId: 'root-new' }).allowed, false);

  // A settlement of admitted work is taken, and it does not extend the open window. The report is
  // never refused — only the `allowed` field says no new start may follow.
  const recorded = settle(fix, { runId: 'run-existing', end: technical('transport_error') });
  assert.equal(recorded.counted, true, 'the settlement was recorded');
  assert.equal(recorded.reason, 'failure_recorded');
  assert.equal(recorded.state, 'open');
  assert.equal(fix.breaker.stateOf(SCOPE)!.openUntilAt, before.openUntilAt, 'the window was not extended');
  assert.equal(fix.breaker.stateOf(SCOPE)!.openStep, before.openStep, 'the ladder did not move');

  // A reliable success on that existing run is evidence the path works: the failure-opened circuit
  // closes and the ladder is cleared.
  const success = settle(fix, { runId: 'run-existing', end: { kind: 'reliable_success' } });
  assert.equal(success.allowed, true);
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'closed');
  assert.equal(fix.breaker.stateOf(SCOPE)!.openStep, 0);

  // An explicit reset clears the scope outright.
  fix.breaker.clear(SCOPE);
  assert.equal(fix.breaker.stateOf(SCOPE), null);

  // A rate-opened circuit is not closed by one success: the rate window still governs.
  const rate = breakerFixture();
  for (let n = 1; n <= 30; n += 1) effect(rate, { rootEventId: 'root-1' });
  assert.equal(rate.breaker.stateOf(SCOPE)!.openReason, 'inbound_rate');
  const stillOpen = settle(rate, { runId: 'run-1', end: { kind: 'reliable_success' } });
  assert.equal(stillOpen.allowed, false);
  assert.equal(rate.breaker.stateOf(SCOPE)!.state, 'open');
});

test('the breaker store hands out values, so a returned record cannot be edited behind the engine', () => {
  const fix = breakerFixture();
  for (let n = 0; n < 5; n += 1) settle(fix, { runId: `run-${n}`, end: technical('executor_crash') });
  const returned = fix.store.read(breakerScopeKeyOf(SCOPE))!;
  (returned as { state: string }).state = 'closed';
  assert.equal(fix.breaker.stateOf(SCOPE)!.state, 'open');
  assert.equal(fix.store.read(breakerScopeKeyOf(SCOPE))!.state, 'open');
});

// ---------------------------------------------------------------------------
// 8. Source guards: the shapes this wave must not smuggle back in
// ---------------------------------------------------------------------------

const sourceOf = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('the two new modules carry one agent and two circuit rules, with no statistical engine', () => {
  const policy = sourceOf('../service/execution-policy.ts');
  const events = sourceOf('../service/agent-events.ts');
  for (const [name, source] of [['execution-policy', policy], ['agent-events', events]] as const) {
    // One kind of agent: no dual execution mode anywhere, and no bare enum values for it either.
    assert.equal(/\bexecution_mode\b/.test(source), false, `${name} must not declare an execution mode`);
    assert.equal(/\bmode\s*:\s*['"](?:direct|delegate)['"]/.test(source), false, `${name} must not declare a dual mode`);
    assert.equal(/['"]direct['"]/.test(source), false, `${name} must not hold the "direct" enum value`);
    assert.equal(/['"]delegate['"]/.test(source), false, `${name} must not hold the "delegate" enum value`);

    // Two deterministic rules, not a statistical engine.
    assert.equal(/\b(?:median|percentile|quantile|p95|p99)\b/i.test(source), false, `${name} must hold no statistical engine`);
    assert.equal(/\bbuckets?\b/i.test(source), false, `${name} must hold no bucket counters`);

    // Windows slide on an injected clock; nothing waits on a real timer.
    assert.equal(/setTimeout|setInterval/.test(source), false, `${name} must not wait on a timer`);

    // SQLite wiring is Wave 2E's: this wave adds policy, not tables.
    assert.equal(/openLedger|\bnode:sqlite\b|better-sqlite/i.test(source), false, `${name} must not touch the ledger`);
  }

  // The two rules and their knobs are where the config says they are.
  assert.equal(DEFAULT_BREAKER_CONFIG.rootChainLimit, 30);
  assert.equal(DEFAULT_BREAKER_CONFIG.agentOriginLimit, 120);
  assert.equal(DEFAULT_BREAKER_CONFIG.failureLimit, 5);
  assert.equal(DEFAULT_BREAKER_CONFIG.acceptanceWindowMs, MINUTE);
  assert.equal(DEFAULT_BREAKER_CONFIG.failureWindowMs, 10 * MINUTE);
});

test('the modules export the vocabulary the brief fixes', () => {
  assert.deepEqual([...EVENT_ORIGINS], ['owner', 'internal', 'external']);
  assert.deepEqual([...UNCOUNTED_EVENT_KINDS], ['idempotent_retry', 'poll', 'diagnostic', 'stream_delta']);
  assert.deepEqual([...TECHNICAL_FAILURE_REASONS], ['executor_crash', 'tool_failure', 'transport_error', 'protocol_error', 'executor_timeout']);
  assert.deepEqual([...NON_TECHNICAL_REASONS], ['owner_cancel', 'waiting_person', 'long_run_heartbeat', 'log_output', 'quota_rest', 'network_recovery_retry']);
  // The policed action vocabulary is one list, and the gates read from it rather than beside it.
  assert.equal(ACTION_KINDS.includes('settle_run'), true);
  assert.equal(WRITE_ACTIONS.every((action) => ACTION_KINDS.includes(action)), true);
});
