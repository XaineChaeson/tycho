// Execution policy (Wave 2C): where an event came from, what an agent may do with it, and the two
// deterministic ways a subtree stops starting new work.
//
// Provenance has one vocabulary and one composition order: external > owner > internal. A taint is
// inherited and never washed, and nothing here derives an origin from a message body, a receipt or a
// social identity field.
//
// `authorizeAction` answers the one question the Host asks at acceptance, at reservation and just
// before an external write: may this agent, under this origin, take this action now? Pause and the
// circuit stop new starts and new side effects only; work already admitted settles through the
// `settle_run` action, which neither of them gates.
//
// The circuit has exactly two rules an operator can explain from two counters — inbound chain rate
// and consecutive technical failures — plus a half-open probe that one lease at a time may take.
// It deliberately holds no statistical engine: a rule nobody can read off two numbers is not a rule.
//
// Pause state lives here as data and pure helpers; the ledger owns its rows and the console owns the
// button. The ledger-backed stores for the two ports below land in Wave 2E.
//
// Error messages are developer-facing English on purpose: the machine-readable contract is the error
// `code`, so this module needs no i18n catalog edit.
import { createHash } from 'node:crypto';

// The instant source every entry point takes, so a test runs on a virtual clock and never on a real
// wait: milliseconds since the epoch, as the service already reads time elsewhere.
export type Clock = () => number;

// ----------------------------------------------------------------------------------------------
// Provenance
// ----------------------------------------------------------------------------------------------

export const EVENT_ORIGINS = ['owner', 'internal', 'external'] as const;

export type EventOrigin = (typeof EVENT_ORIGINS)[number];

export function isEventOrigin(value: unknown): value is EventOrigin {
  return typeof value === 'string' && (EVENT_ORIGINS as readonly string[]).includes(value);
}

// The one order taints compose in. `external` outranks everything: an external ancestor can never be
// washed by a later owner step, and an owner ancestor can never be lowered to internal.
const ORIGIN_RANK: Readonly<Record<EventOrigin, number>> = { internal: 0, owner: 1, external: 2 };

// The one composition of a set of origins. An empty set is refused rather than answered: a caller
// with no origin at all would otherwise get the most permissive answer by accident.
export function mergeOrigins(origins: readonly EventOrigin[]): EventOrigin {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw invalidPolicyInput('mergeOrigins needs at least one origin', { field: 'origins' });
  }
  let winner: EventOrigin = 'internal';
  for (const origin of origins) {
    if (!isEventOrigin(origin)) {
      throw invalidPolicyInput('every origin must be owner, internal or external', { field: 'origins', value: origin });
    }
    if (ORIGIN_RANK[origin] > ORIGIN_RANK[winner]) winner = origin;
  }
  return winner;
}

// Every derived event carries the taint of what it came from, whatever layer derived it: a timer, a
// cross-agent message, a reply, a continuation and a retrospective all land here. `extraAncestors`
// is how a caller hands in the origins of ancestors it already knows (a parent event, the root of
// the chain) — never a body, a receipt or an identity field, which cannot be inputs to this function
// by construction.
export function deriveChildOrigin(parentOrigin: EventOrigin, extraAncestors: readonly EventOrigin[] = []): EventOrigin {
  if (!isEventOrigin(parentOrigin)) {
    throw invalidPolicyInput('the parent origin must be owner, internal or external', { field: 'parentOrigin', value: parentOrigin });
  }
  return mergeOrigins([parentOrigin, ...extraAncestors]);
}

// ----------------------------------------------------------------------------------------------
// Errors
// ----------------------------------------------------------------------------------------------

export const POLICY_ERROR_CODES = [
  'INVALID_INPUT',
  'NOT_FOUND',
  'AGENT_CYCLE_DETECTED',
  'AGENT_TARGET_REFUSED',
  'EXTERNAL_READ_ONLY',
  'GRANT_MISSING',
  'PAUSED',
  'STALE_PAUSE_EPOCH',
  'BREAKER_OPEN',
  'BREAKER_HALF_OPEN_BUSY',
  'EVENT_ID_CONFLICT',
  'ANSWER_ALREADY_CONSUMED',
] as const;

export type PolicyErrorCode = (typeof POLICY_ERROR_CODES)[number];

export class PolicyError extends Error {
  override name = 'PolicyError';
  readonly code: PolicyErrorCode;
  // Structured context for the caller. It never carries a message body: a refusal that quoted the
  // text it refused would put a stranger's words into the service's own logs.
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(code: PolicyErrorCode, message: string, detail: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export const invalidPolicyInput = (message: string, detail: Readonly<Record<string, unknown>> = {}): PolicyError =>
  new PolicyError('INVALID_INPUT', message, detail);

// An opaque identifier (agent, thread, binding, event, run, budget). Used verbatim — no trimming,
// no case folding: two spellings are two identities — and refused only when it cannot be one.
export const POLICY_ID_MAX = 200;

export function requirePolicyId(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalidPolicyInput(`${field} must be a string`, { field, type: typeof value });
  if (value.trim().length === 0) throw invalidPolicyInput(`${field} must not be empty`, { field });
  if (value.length > POLICY_ID_MAX) throw invalidPolicyInput(`${field} must be at most ${POLICY_ID_MAX} characters`, { field, length: value.length });
  if (value !== value.trim()) throw invalidPolicyInput(`${field} must not have leading or trailing whitespace`, { field });
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalidPolicyInput(`${field} must not contain control characters`, { field });
  return value;
}

// Instants travel as ISO-8601 strings so a snapshot stays readable and comparable as text.
export function requireInstant(value: unknown, field: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw invalidPolicyInput(`${field} must be an ISO-8601 instant`, { field, value: typeof value === 'string' ? value : typeof value });
  }
  return value;
}

export function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidPolicyInput(`${field} must be a non-negative integer`, { field, value: typeof value === 'number' ? value : typeof value });
  }
  return value;
}

// ----------------------------------------------------------------------------------------------
// Actions and authorization
// ----------------------------------------------------------------------------------------------

// One vocabulary for what an agent takes on, and for what a grant allows: a grant names an
// ActionKind the agent may take without asking. `settle_run` is the service recording the outcome of
// work already admitted — the one action pause and the circuit must never stop.
export const ACTION_KINDS = [
  'read_query',
  'cross_agent_read',
  'reply',
  'ask_user',
  'wiki_write',
  'direct_write',
  'delegate_write',
  'merge',
  'release',
  'schedule_write',
  'settle_run',
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];

export function isActionKind(value: unknown): value is ActionKind {
  return typeof value === 'string' && (ACTION_KINDS as readonly string[]).includes(value);
}

export const requireActionKind = (value: unknown, field = 'action'): ActionKind => {
  if (!isActionKind(value)) throw invalidPolicyInput(`${field} must be a known ActionKind`, { field, value: typeof value === 'string' ? value : typeof value });
  return value;
};

// What an origin reaches out and changes.
export const WRITE_ACTIONS: readonly ActionKind[] = ['wiki_write', 'direct_write', 'delegate_write', 'merge', 'release', 'schedule_write'];

// What an external origin may still do: read, hand a read to one other agent, answer, and ask. It may
// never write, delegate a write, merge, release or schedule a write.
export const EXTERNAL_ALLOWED_ACTIONS: readonly ActionKind[] = ['read_query', 'cross_agent_read', 'reply', 'ask_user'];

export const isExternalAllowedAction = (action: ActionKind): boolean => (EXTERNAL_ALLOWED_ACTIONS as readonly string[]).includes(action);

// What pause and the circuit stop: everything that starts new work or hands a new side effect to
// someone. A read query, a reply, an ask and a settlement are not gated — the service keeps taking
// messages and settling runs while a subtree is paused or a circuit is open.
export const GATED_ACTIONS: readonly ActionKind[] = [...WRITE_ACTIONS, 'cross_agent_read'];

export const isGatedAction = (action: ActionKind): boolean => (GATED_ACTIONS as readonly string[]).includes(action);

// What an agent needs an explicit grant for. Asking and answering are the agent's own voice; settling
// admitted work already passed its admission.
export const GRANT_REQUIRED_ACTIONS: readonly ActionKind[] = ['read_query', 'cross_agent_read', ...WRITE_ACTIONS];

export const isGrantRequiredAction = (action: ActionKind): boolean => (GRANT_REQUIRED_ACTIONS as readonly string[]).includes(action);

export interface ActionAuthorizationRequest {
  readonly agentId: string;
  readonly origin: EventOrigin;
  readonly action: ActionKind;
  // The pause layer and ancestry, so the subtree walk lives here rather than in every caller.
  readonly hierarchy: AgentHierarchy;
  readonly globalPause: GlobalPauseState;
  // The agent's effective grants: its own list already narrowed by every ancestor
  // (effectiveAgentGrants in service/agent-events.ts, which owns that intersection).
  readonly grants: readonly ActionKind[];
  // The constraints frozen with the event this action answers. Only an internal origin intersects
  // them; missing constraints therefore allow only the actions no grant is needed for.
  readonly eventConstraints?: readonly ActionKind[];
  // The circuit in front of this agent+origin+budget, when the caller consults one. `half_open` with
  // a lease in hand is the probe continuing; no lease is a second request and is refused.
  readonly breaker?: { readonly state: BreakerState; readonly probeLeaseId?: string | null } | null;
  // The chain root an external hand-off must carry; required for `cross_agent_read`.
  readonly rootEventId?: string | null;
}

export interface ActionAuthorization {
  readonly allowed: boolean;
  readonly code: PolicyErrorCode | null;
  readonly origin: EventOrigin;
  readonly action: ActionKind;
  // The stable machine-readable outcome of this judgement.
  readonly reason: string;
  // Developer-facing English, for a log line or a trace — never shown to the owner.
  readonly message: string;
  // What an allowed external hand-off must pass on: the taint and the chain root it came from.
  readonly propagate: { readonly origin: 'external'; readonly rootEventId: string } | null;
}

// The one judgement the Host reuses at three points. Malformed input throws (a bug in the caller);
// a policy outcome is returned, so the caller decides how to refuse without exceptions as control
// flow.
export function authorizeAction(request: ActionAuthorizationRequest): ActionAuthorization {
  if (request === null || typeof request !== 'object') throw invalidPolicyInput('an ActionAuthorizationRequest is required');
  const agentId = requirePolicyId(request.agentId, 'agentId');
  const action = requireActionKind(request.action);
  const origin = request.origin;
  if (!isEventOrigin(origin)) throw invalidPolicyInput('origin must be owner, internal or external', { field: 'origin' });
  // An unknown agent is a refusal, not a default: nothing here answers for an agent it cannot name.
  agentNode(request.hierarchy, agentId);
  const grants = requireGrantList(request.grants, 'grants');
  const eventConstraints = request.eventConstraints === undefined ? [] : requireGrantList(request.eventConstraints, 'eventConstraints');
  const paused = isEffectivelyPaused(agentId, request.hierarchy, request.globalPause);

  const refuse = (code: PolicyErrorCode, reason: string, message: string): ActionAuthorization =>
    ({ allowed: false, code, origin, action, reason, message, propagate: null });
  const allow = (propagate: ActionAuthorization['propagate'] = null): ActionAuthorization =>
    ({ allowed: true, code: null, origin, action, reason: 'allowed', message: `${action} is allowed for "${agentId}"`, propagate });

  // 1. An external origin is hard read-only, whatever grants the target agent holds: a stranger's
  //    request never becomes a write of this system's own knowledge or main line.
  let propagate: ActionAuthorization['propagate'] = null;
  if (origin === 'external') {
    if (!isExternalAllowedAction(action)) {
      return refuse('EXTERNAL_READ_ONLY', 'external_read_only', `an external origin may not take "${action}"`);
    }
    if (action === 'cross_agent_read') {
      if (request.rootEventId === null || request.rootEventId === undefined) {
        return refuse('EXTERNAL_READ_ONLY', 'root_event_missing', 'an external hand-off must carry the chain root it came from');
      }
      // Verbatim: an id is an identity, and the next agent merges this origin again rather than
      // trusting the hand-off's own words.
      propagate = { origin: 'external', rootEventId: requirePolicyId(request.rootEventId, 'rootEventId') };
    }
  }

  // 2. Pause and the circuit stop new starts and new side effects only; existing work settles.
  if (isGatedAction(action)) {
    if (paused) {
      return refuse('PAUSED', 'subtree_paused', `"${agentId}" or an ancestor is paused`);
    }
    const breaker = request.breaker ?? null;
    if (breaker !== null) {
      if (!isBreakerState(breaker.state)) throw invalidPolicyInput('breaker.state must be closed, open or half_open', { field: 'breaker.state' });
      if (breaker.state === 'open') {
        return refuse('BREAKER_OPEN', 'circuit_open', `the circuit for "${agentId}" is open`);
      }
      if (breaker.state === 'half_open' && !isProbeLeaseId(breaker.probeLeaseId)) {
        return refuse('BREAKER_HALF_OPEN_BUSY', 'half_open_busy', `a probe lease is already out for "${agentId}"`);
      }
    }
  }

  // 3. Grants. An internal origin is also bound by the constraints frozen with the event, so a later
  //    internal turn can never widen what the accepted event allowed.
  if (isGrantRequiredAction(action)) {
    const granted = origin === 'internal'
      ? grants.filter((grant) => eventConstraints.includes(grant))
      : grants;
    if (!granted.includes(action)) {
      return refuse('GRANT_MISSING', 'grant_missing', origin === 'internal'
        ? `"${agentId}" was not granted "${action}" for this event's frozen constraints`
        : `"${agentId}" does not hold the "${action}" grant`);
    }
  }

  return allow(propagate);
}

const requireGrantList = (value: unknown, field: string): ActionKind[] => {
  if (!Array.isArray(value)) throw invalidPolicyInput(`${field} must be an array of ActionKinds`, { field, type: typeof value });
  return value.map((grant, index) => requireActionKind(grant, `${field}[${index}]`));
};

// ----------------------------------------------------------------------------------------------
// Pause: the global switch and the subtree switch
// ----------------------------------------------------------------------------------------------

export interface AgentHierarchyNode {
  // Null for a top-level agent.
  readonly parentAgentId: string | null;
  // When this layer was paused; null while it is running. The instant is kept so a page can say
  // since when, and a repeat pause does not invent a new generation.
  readonly pausedAt: string | null;
  // Advances whenever this layer's pause state changes. Work admitted under an epoch may not start
  // once any layer covering it has moved.
  readonly pauseEpoch: number;
  // What this agent may do on its own; a child's effective list is narrowed by every ancestor.
  readonly grants: readonly ActionKind[];
}

export type AgentHierarchy = Readonly<Record<string, AgentHierarchyNode>>;

// The owner's one global switch. It carries no instant: the console shows the ledger's audit line.
export interface GlobalPauseState {
  readonly paused: boolean;
  readonly pauseEpoch: number;
}

export const INITIAL_GLOBAL_PAUSE: GlobalPauseState = { paused: false, pauseEpoch: 0 };

// The one accessor of a node. It refuses anything that cannot be a node rather than handing a
// half-shaped object to a caller: an unknown agent is NOT_FOUND (answered without a word about what
// else exists), and a missing field, a non-integer epoch or a grant that is not a string is a
// refusal, never a default.
export function agentNode(hierarchy: AgentHierarchy, agentId: string): AgentHierarchyNode {
  if (hierarchy === null || typeof hierarchy !== 'object' || Array.isArray(hierarchy)) {
    throw invalidPolicyInput('an agent hierarchy is required', { field: 'hierarchy' });
  }
  if (!Object.hasOwn(hierarchy, agentId)) {
    throw new PolicyError('NOT_FOUND', `no agent is known as "${agentId}"`, { agentId });
  }
  const node = hierarchy[agentId]!;
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw invalidPolicyInput(`hierarchy["${agentId}"] must be an object`, { agentId });
  }
  if (node.parentAgentId !== null && typeof node.parentAgentId !== 'string') {
    throw invalidPolicyInput(`hierarchy["${agentId}"].parentAgentId must be a string or null`, { agentId });
  }
  if (node.pausedAt !== null) requireInstant(node.pausedAt, `hierarchy["${agentId}"].pausedAt`);
  requireNonNegativeInteger(node.pauseEpoch, `hierarchy["${agentId}"].pauseEpoch`);
  if (!Array.isArray(node.grants)) throw invalidPolicyInput(`hierarchy["${agentId}"].grants must be an array`, { agentId });
  for (const [index, grant] of node.grants.entries()) {
    if (typeof grant !== 'string') throw invalidPolicyInput(`hierarchy["${agentId}"].grants[${index}] must be a string`, { agentId, index });
  }
  return node;
}

// The agent and every ancestor, nearest first. A cycle is refused rather than walked forever: a
// forged hierarchy must not become an infinite loop inside whichever caller asked.
export function ancestorChain(hierarchy: AgentHierarchy, agentId: string): readonly string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = agentId;
  while (cursor !== null) {
    if (seen.has(cursor)) {
      throw new PolicyError('AGENT_CYCLE_DETECTED', `agent "${cursor}" is its own ancestor`, { agentId, chain: [...seen, cursor] });
    }
    seen.add(cursor);
    chain.push(cursor);
    cursor = agentNode(hierarchy, cursor).parentAgentId;
  }
  return chain;
}

const requirePauseEpoch = (value: unknown, field: string): number => requireNonNegativeInteger(value, field);

const requireGlobalPause = (globalState: GlobalPauseState): GlobalPauseState => {
  if (globalState === null || typeof globalState !== 'object') throw invalidPolicyInput('a global pause state is required', { field: 'globalState' });
  requirePauseEpoch(globalState.pauseEpoch, 'globalState.pauseEpoch');
  if (typeof globalState.paused !== 'boolean') throw invalidPolicyInput('globalState.paused must be a boolean', { field: 'globalState.paused' });
  return globalState;
};

// A global pause covers everything; an ancestor's pause covers its whole subtree. The agent's own
// layer counts as an ancestor of itself: pausing an agent stops it and everything under it.
export function isEffectivelyPaused(agentId: string, hierarchy: AgentHierarchy, globalState: GlobalPauseState): boolean {
  const id = requirePolicyId(agentId, 'agentId');
  if (requireGlobalPause(globalState).paused) return true;
  return ancestorChain(hierarchy, id).some((ancestor) => agentNode(hierarchy, ancestor).pausedAt !== null);
}

// The epoch of one subtree as one comparable value: the global switch's epoch and every layer's
// epoch along the chain, including the agent itself. A single maximum would hide a layer whose own
// epoch is lower than another's — a subtree paused at a low epoch would then not invalidate work
// admitted under a high one — so the whole vector is what a caller captures and what is compared.
export type PauseEpochToken = string;

export function pauseEpochToken(agentId: string, hierarchy: AgentHierarchy, globalState: GlobalPauseState): PauseEpochToken {
  const id = requirePolicyId(agentId, 'agentId');
  const globalEpoch = requirePauseEpoch(requireGlobalPause(globalState).pauseEpoch, 'globalState.pauseEpoch');
  const layers = ancestorChain(hierarchy, id).map((ancestor) => [
    ancestor,
    requirePauseEpoch(agentNode(hierarchy, ancestor).pauseEpoch, `hierarchy["${ancestor}"].pauseEpoch`),
  ]);
  // JSON, so two different chains cannot spell the same token however the agent ids are chosen.
  return JSON.stringify([globalEpoch, ...layers]);
}

export const requirePauseEpochToken = (value: unknown, field: string): PauseEpochToken => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidPolicyInput(`${field} must be a non-empty pause epoch token from pauseEpochToken`, { field, type: typeof value });
  }
  return value;
};

// Any layer moving its epoch invalidates work admitted under the old one. Called just before a start:
// a stale admission is refused, never repaired by guessing which layer moved.
export function verifyPauseEpoch(captured: PauseEpochToken, current: PauseEpochToken): void {
  const capturedEpoch = requirePauseEpochToken(captured, 'captured');
  const currentEpoch = requirePauseEpochToken(current, 'current');
  if (currentEpoch !== capturedEpoch) {
    throw new PolicyError(
      'STALE_PAUSE_EPOCH',
      'the pause epoch moved; work admitted under the old epoch may not start',
      { captured: capturedEpoch, current: currentEpoch },
    );
  }
}

// A repeated pause keeps the instant and the epoch it already has, so nothing that was captured is
// invalidated twice and the console can still say since when.
export function pauseGlobal(globalState: GlobalPauseState): GlobalPauseState {
  const state = requireGlobalPause(globalState);
  if (state.paused) return state;
  return { paused: true, pauseEpoch: state.pauseEpoch + 1 };
}

export function resumeGlobal(globalState: GlobalPauseState): GlobalPauseState {
  const state = requireGlobalPause(globalState);
  if (!state.paused) return state;
  return { paused: false, pauseEpoch: state.pauseEpoch + 1 };
}

export function pauseAgent(hierarchy: AgentHierarchy, agentId: string, at: string): AgentHierarchy {
  const id = requirePolicyId(agentId, 'agentId');
  const node = agentNode(hierarchy, id);
  if (node.pausedAt !== null) return hierarchy;
  return { ...hierarchy, [id]: { ...node, pausedAt: requireInstant(at, 'at'), pauseEpoch: node.pauseEpoch + 1 } };
}

// Resuming lifts the target layer only: every other layer keeps its pause, and a circuit already
// open stays open (its own `clear` is the owner's act, never a side effect of resuming).
export function resumeAgent(hierarchy: AgentHierarchy, agentId: string): AgentHierarchy {
  const id = requirePolicyId(agentId, 'agentId');
  const node = agentNode(hierarchy, id);
  if (node.pausedAt === null) return hierarchy;
  return { ...hierarchy, [id]: { ...node, pausedAt: null, pauseEpoch: node.pauseEpoch + 1 } };
}

// ----------------------------------------------------------------------------------------------
// Circuit: two rules, one probe
// ----------------------------------------------------------------------------------------------

export const BREAKER_STATES = ['closed', 'open', 'half_open'] as const;

export type BreakerState = (typeof BREAKER_STATES)[number];

export function isBreakerState(value: unknown): value is BreakerState {
  return typeof value === 'string' && (BREAKER_STATES as readonly string[]).includes(value);
}

// Why the circuit stands open: the inbound rate rule, a run of technical failures or a failed probe,
// or a probe that was never answered (no recovery was observed).
export type BreakerOpenReason = 'inbound_rate' | 'consecutive_failures' | 'probe_timeout';

// What an event is, in one vocabulary. The last four spend no inbound budget: a repeat of an already
// accepted event, a poll, a diagnostic read and a streamed fragment are not new work.
export const EVENT_KINDS = [
  'owner_message',
  'inbound',
  'internal_event',
  'cross_agent_message',
  'timer',
  'reply',
  'continuation',
  'retrospective',
  'idempotent_retry',
  'poll',
  'diagnostic',
  'stream_delta',
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

export function isEventKind(value: unknown): value is EventKind {
  return typeof value === 'string' && (EVENT_KINDS as readonly string[]).includes(value);
}

export const requireEventKind = (value: unknown, field = 'kind'): EventKind => {
  if (!isEventKind(value)) throw invalidPolicyInput(`${field} must be a known EventKind`, { field, value: typeof value === 'string' ? value : typeof value });
  return value;
};

export const UNCOUNTED_EVENT_KINDS: readonly EventKind[] = ['idempotent_retry', 'poll', 'diagnostic', 'stream_delta'];

export const isCountedEventKind = (kind: EventKind): boolean => !(UNCOUNTED_EVENT_KINDS as readonly string[]).includes(kind);

// What a run's end is in the circuit's terms. A technical failure is a failure of the machinery; the
// rest are ordinary life — a person cancelling, waiting on someone, a long run heartbeating, its
// logs, an expected quota rest, or a retry after the network came back — and none of them may
// accumulate into an open circuit.
export const TECHNICAL_FAILURE_REASONS = ['executor_crash', 'tool_failure', 'transport_error', 'protocol_error', 'executor_timeout'] as const;

export type TechnicalFailureReason = (typeof TECHNICAL_FAILURE_REASONS)[number];

export const NON_TECHNICAL_REASONS = ['owner_cancel', 'waiting_person', 'long_run_heartbeat', 'log_output', 'quota_rest', 'network_recovery_retry'] as const;

export type NonTechnicalReason = (typeof NON_TECHNICAL_REASONS)[number];

export type RunEnd =
  | { readonly kind: 'reliable_success' }
  | { readonly kind: 'technical_failure'; readonly reason: TechnicalFailureReason }
  | { readonly kind: 'non_technical_end'; readonly reason: NonTechnicalReason };

export const RUN_END_KINDS = ['reliable_success', 'technical_failure', 'non_technical_end'] as const;

export const isTechnicalFailureReason = (value: unknown): value is TechnicalFailureReason =>
  typeof value === 'string' && (TECHNICAL_FAILURE_REASONS as readonly string[]).includes(value);

export const isNonTechnicalReason = (value: unknown): value is NonTechnicalReason =>
  typeof value === 'string' && (NON_TECHNICAL_REASONS as readonly string[]).includes(value);

// The knobs an operator may move, in one shape with the defaults. The brief's numbers, nothing else.
export interface BreakerConfig {
  // Rule 1: new counted acceptances in this window, per chain root and per agent+origin scope.
  readonly acceptanceWindowMs: number;
  readonly rootChainLimit: number;
  readonly agentOriginLimit: number;
  // Rule 2: settled technical failures in this window.
  readonly failureWindowMs: number;
  readonly failureLimit: number;
  // The first open, then each re-open after a failed probe: 5 / 10 / 20 / 40 / 60 minutes, capped.
  readonly backoffMs: readonly number[];
  // How long one probe lease may be held without an answer. A probe nobody heard from is not a
  // failure to invent, but no recovery was observed either, so the circuit re-opens one rung up the
  // ladder rather than standing half open for ever.
  readonly probeTimeoutMs: number;
}

export const DEFAULT_BREAKER_CONFIG: BreakerConfig = {
  acceptanceWindowMs: 60_000,
  rootChainLimit: 30,
  agentOriginLimit: 120,
  failureWindowMs: 600_000,
  failureLimit: 5,
  backoffMs: [300_000, 600_000, 1_200_000, 2_400_000, 3_600_000],
  probeTimeoutMs: 900_000,
};

export function breakerConfig(overrides: Partial<BreakerConfig> = {}): BreakerConfig {
  const merged = { ...DEFAULT_BREAKER_CONFIG, ...overrides };
  requirePositiveInteger(merged.acceptanceWindowMs, 'acceptanceWindowMs');
  requirePositiveInteger(merged.rootChainLimit, 'rootChainLimit');
  requirePositiveInteger(merged.agentOriginLimit, 'agentOriginLimit');
  requirePositiveInteger(merged.failureWindowMs, 'failureWindowMs');
  requirePositiveInteger(merged.failureLimit, 'failureLimit');
  requirePositiveInteger(merged.probeTimeoutMs, 'probeTimeoutMs');
  if (!Array.isArray(merged.backoffMs) || merged.backoffMs.length === 0) {
    throw invalidPolicyInput('backoffMs must be a non-empty list of milliseconds', { field: 'backoffMs' });
  }
  for (const [index, value] of merged.backoffMs.entries()) requirePositiveInteger(value, `backoffMs[${index}]`);
  return merged;
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw invalidPolicyInput(`${field} must be a positive integer`, { field, value: typeof value === 'number' ? value : typeof value });
  }
  return value;
}

// The circuit's scope: one agent, one origin, one budget. Two scopes are two independent circuits, so
// a noisy project cannot open the circuit of a quiet one.
export interface BreakerScope {
  readonly agentId: string;
  readonly origin: EventOrigin;
  readonly budgetKey: string;
}

export const breakerScopeKey = (scope: BreakerScope): string => JSON.stringify([scope.agentId, scope.origin, scope.budgetKey]);

interface FailureEntry {
  // Null when the caller has no run identity: such a report always counts, because there is nothing
  // to recognise it by.
  readonly runId: string | null;
  readonly at: string;
}

// The whole state of one scope, as the port stores it. Every field is plain data so Wave 2E can put
// it in a row without re-deriving anything.
export interface BreakerScopeRecord {
  readonly scopeKey: string;
  readonly agentId: string;
  readonly origin: EventOrigin;
  readonly budgetKey: string;
  readonly state: BreakerState;
  // Advances once per open; one interrupt per generation is what keeps the owner from being
  // notified again and again by the same open circuit.
  readonly generation: number;
  readonly failures: readonly FailureEntry[];
  // Acceptances inside the window, per chain root and for the scope as a whole.
  readonly rootAcceptances: Readonly<Record<string, readonly number[]>>;
  readonly scopeAcceptances: readonly number[];
  readonly openUntilAt: string | null;
  // How many times this circuit has re-opened consecutively: the backoff ladder's position.
  readonly openStep: number;
  readonly openReason: BreakerOpenReason | null;
  // The one probe lease handed out while half open; null when none is outstanding.
  readonly probeLeaseId: string | null;
  // When that lease was handed out, on our clock: a lease nobody answered expires rather than
  // holding the circuit for ever.
  readonly probeStartedAt: string | null;
  readonly interruptEmittedGeneration: number;
  readonly updatedAt: string;
}

// What the port must keep. Wave 2E implements it on the ledger; the memory store below is the
// reference the tests and any caller without a ledger use.
export interface BreakerStore {
  read(scopeKey: string): BreakerScopeRecord | null;
  write(record: BreakerScopeRecord): void;
  remove(scopeKey: string): void;
}

// Values cross the port by value: an engine bug cannot corrupt the stored record behind a caller.
const copyBreakerRecord = (record: BreakerScopeRecord): BreakerScopeRecord => ({
  ...record,
  failures: record.failures.map((entry) => ({ ...entry })),
  rootAcceptances: Object.fromEntries(Object.entries(record.rootAcceptances).map(([root, list]) => [root, [...list]])),
  scopeAcceptances: [...record.scopeAcceptances],
});

export function createMemoryBreakerStore(): BreakerStore {
  const records = new Map<string, BreakerScopeRecord>();
  return {
    read(scopeKey) {
      const found = records.get(scopeKey);
      return found ? copyBreakerRecord(found) : null;
    },
    write(record) {
      records.set(record.scopeKey, copyBreakerRecord(record));
    },
    remove(scopeKey) {
      records.delete(scopeKey);
    },
  };
}

export interface BreakerSnapshot {
  readonly scope: BreakerScope;
  readonly state: BreakerState;
  readonly generation: number;
  readonly failureCount: number;
  readonly openUntilAt: string | null;
  readonly openStep: number;
  readonly openReason: BreakerOpenReason | null;
  readonly probeLeaseId: string | null;
  readonly probeStartedAt: string | null;
  readonly retryAfterMs: number;
}

// One judgement. `allowed` always answers the same question — may a new effect start now — so a
// settlement that leaves the circuit open reports `allowed: false` without having been refused.
export interface BreakerDecision {
  readonly scopeKey: string;
  readonly state: BreakerState;
  readonly generation: number;
  readonly allowed: boolean;
  // Why a new effect may not start now; null while it may.
  readonly code: PolicyErrorCode | null;
  // What this observation did, machine-readable.
  readonly reason: string;
  // Developer-facing English for a log line.
  readonly message: string;
  // Whether this observation spent an inbound or failure budget.
  readonly counted: boolean;
  // True exactly once per open generation: the owner is told once, not repeatedly.
  readonly emitInterrupt: boolean;
  readonly retryAfterMs: number;
  readonly probeLeaseId: string | null;
}

export interface EffectRequest extends BreakerScope {
  readonly kind: EventKind;
  // Required for a counted kind: the chain this acceptance arrived on.
  readonly rootEventId?: string | null;
  // Present only when a lease handed out earlier is being continued.
  readonly probeLeaseId?: string | null;
}

export interface SettlementReport extends BreakerScope {
  readonly end: RunEnd;
  // The run whose end this is. The same run reported twice counts once.
  readonly runId?: string | null;
  // Present only when this settlement resolves a lease handed out while half open.
  readonly probeLeaseId?: string | null;
}

export interface CircuitBreaker {
  beginEffect(request: EffectRequest): BreakerDecision;
  settleEffect(report: SettlementReport): BreakerDecision;
  stateOf(scope: BreakerScope): BreakerSnapshot | null;
  // The owner's explicit reset after the cause is fixed. Resuming a pause never does this.
  clear(scope: BreakerScope): void;
}

interface DecisionFields {
  readonly allowed: boolean;
  readonly code: PolicyErrorCode | null;
  readonly reason: string;
  readonly message: string;
  readonly counted: boolean;
  readonly emitInterrupt: boolean;
  readonly probeLeaseId: string | null;
}

interface RefreshOutcome {
  readonly record: BreakerScopeRecord;
  readonly changed: boolean;
}

// The shape of the one lease a half-open circuit hands out. The authorization judgement checks it,
// so a caller cannot hand in an old or misspelled token as "the probe is mine".
export const PROBE_LEASE_PREFIX = 'probe:';

export const isProbeLeaseId = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(PROBE_LEASE_PREFIX) && value.length > PROBE_LEASE_PREFIX.length;

export function createCircuitBreaker(store: BreakerStore, config: Partial<BreakerConfig> = {}, clock: Clock = Date.now): CircuitBreaker {
  if (store === null || typeof store !== 'object' || typeof store.read !== 'function' || typeof store.write !== 'function' || typeof store.remove !== 'function') {
    throw invalidPolicyInput('a BreakerStore with read, write and remove is required', { field: 'store' });
  }
  if (typeof clock !== 'function') throw invalidPolicyInput('clock must be a function returning milliseconds', { field: 'clock' });
  const settings = breakerConfig(config);

  const now = (): number => clock();
  const iso = (ms: number): string => new Date(ms).toISOString();

  const requireScope = (value: BreakerScope): BreakerScope => {
    if (value === null || typeof value !== 'object') throw invalidPolicyInput('a breaker scope is required');
    const agentId = requirePolicyId(value.agentId, 'agentId');
    const budgetKey = requirePolicyId(value.budgetKey, 'budgetKey');
    if (!isEventOrigin(value.origin)) throw invalidPolicyInput('origin must be owner, internal or external', { field: 'origin' });
    return { agentId, origin: value.origin, budgetKey };
  };

  const freshRecord = (scope: BreakerScope, at: string): BreakerScopeRecord => ({
    scopeKey: breakerScopeKey(scope),
    agentId: scope.agentId,
    origin: scope.origin,
    budgetKey: scope.budgetKey,
    state: 'closed',
    generation: 0,
    failures: [],
    rootAcceptances: {},
    scopeAcceptances: [],
    openUntilAt: null,
    openStep: 0,
    openReason: null,
    probeLeaseId: null,
    probeStartedAt: null,
    interruptEmittedGeneration: 0,
    updatedAt: at,
  });

  // One rung up the ladder: the first open from a closed circuit, then each re-open after a probe or a
  // probe timeout. A closed circuit starts a fresh ladder; anything else climbs it, capped at the top.
  const openRecord = (record: BreakerScopeRecord, reason: BreakerOpenReason, nowMs: number, nowIso: string): BreakerScopeRecord => {
    const step = record.state === 'closed' ? 0 : Math.min(record.openStep + 1, settings.backoffMs.length - 1);
    return {
      ...record,
      state: 'open',
      generation: record.generation + 1,
      openUntilAt: iso(nowMs + settings.backoffMs[step]!),
      openStep: step,
      openReason: reason,
      probeLeaseId: null,
      probeStartedAt: null,
      updatedAt: nowIso,
    };
  };

  // Windows slide lazily, on the next observation, which is what keeps the engine free of timers: a
  // virtual clock and a real one walk the same code. An entry exactly at the window's width has left
  // it; one millisecond younger is still inside.
  const refreshWindows = (record: BreakerScopeRecord, nowMs: number): RefreshOutcome => {
    // A state the store cannot read is a refusal, never a default: an unknown state read as "not
    // open" would let every request through while the circuit believed itself engaged.
    if (!isBreakerState(record.state)) {
      throw invalidPolicyInput('the stored circuit state is not closed, open or half_open', { field: 'state', value: record.state, scopeKey: record.scopeKey });
    }
    const acceptCutoff = nowMs - settings.acceptanceWindowMs;
    const failCutoff = nowMs - settings.failureWindowMs;
    const nowIso = iso(nowMs);
    const scopeAcceptances = record.scopeAcceptances.filter((at) => at > acceptCutoff);
    const failures = record.failures.filter((entry) => Date.parse(entry.at) > failCutoff);
    const rootAcceptances: Record<string, readonly number[]> = {};
    let changed = scopeAcceptances.length !== record.scopeAcceptances.length || failures.length !== record.failures.length;
    for (const [root, list] of Object.entries(record.rootAcceptances)) {
      const kept = list.filter((at) => at > acceptCutoff);
      if (kept.length !== list.length) changed = true;
      if (kept.length > 0) rootAcceptances[root] = kept;
    }
    let state = record.state;
    let openUntilAt = record.openUntilAt;
    let probeLeaseId = record.probeLeaseId;
    let probeStartedAt = record.probeStartedAt;
    // A window the store cannot read — a missing instant, or one that is not an instant — is read as
    // due, never as "not yet": a record a later wave wrote badly, or a column it never backfilled,
    // must not be able to freeze a circuit for ever.
    const openUntil = openUntilAt === null ? null : Date.parse(openUntilAt);
    const probeStarted = probeStartedAt === null ? null : Date.parse(probeStartedAt);
    if (state === 'open' && (openUntil === null || !Number.isFinite(openUntil) || nowMs >= openUntil)) {
      // The window is over: the next counted request may take the one probe lease.
      state = 'half_open';
      openUntilAt = null;
      changed = true;
    } else if (state === 'half_open' && probeLeaseId !== null
      && (probeStarted === null || !Number.isFinite(probeStarted) || nowMs >= probeStarted + settings.probeTimeoutMs)) {
      // The probe was never answered. No failure was observed, so none is invented; but no recovery
      // was observed either, so the circuit does not stand half open for ever: it re-opens one rung
      // up the ladder, which bounds how often a hanging executor is probed and tells the owner once
      // for the new generation. `openRecord` clears the lease, so the next request after that window
      // may take the one probe.
      const base: BreakerScopeRecord = { ...record, state, openUntilAt, probeLeaseId, probeStartedAt, scopeAcceptances, failures, rootAcceptances };
      return { record: openRecord(base, 'probe_timeout', nowMs, nowIso), changed: true };
    }
    if (!changed) return { record, changed: false };
    return { record: { ...record, state, openUntilAt, probeLeaseId, probeStartedAt, scopeAcceptances, failures, rootAcceptances }, changed: true };
  };

  const recordAcceptance = (record: BreakerScopeRecord, rootEventId: string, nowMs: number, nowIso: string): BreakerScopeRecord => ({
    ...record,
    rootAcceptances: { ...record.rootAcceptances, [rootEventId]: [...(record.rootAcceptances[rootEventId] ?? []), nowMs] },
    scopeAcceptances: [...record.scopeAcceptances, nowMs],
    updatedAt: nowIso,
  });

  // One interrupt per open generation, handed to whichever observation sees the open state first.
  const takeInterrupt = (record: BreakerScopeRecord, nowIso: string): { readonly record: BreakerScopeRecord; readonly emitInterrupt: boolean; readonly changed: boolean } => {
    if (record.interruptEmittedGeneration === record.generation) return { record, emitInterrupt: false, changed: false };
    return { record: { ...record, interruptEmittedGeneration: record.generation, updatedAt: nowIso }, emitInterrupt: true, changed: true };
  };

  // The same claim for a decision that did not itself open the circuit: an open state inherited from
  // an earlier engine still owes the owner its one notification, and a state that is not open owes
  // none.
  const claimInterrupt = (record: BreakerScopeRecord, nowIso: string): { readonly record: BreakerScopeRecord; readonly emitInterrupt: boolean; readonly changed: boolean } =>
    record.state === 'open' ? takeInterrupt(record, nowIso) : { record, emitInterrupt: false, changed: false };

  const retryAfter = (record: BreakerScopeRecord, nowMs: number): number => {
    if (record.state !== 'open' || record.openUntilAt === null) return 0;
    const until = Date.parse(record.openUntilAt);
    return Number.isFinite(until) ? Math.max(0, until - nowMs) : 0;
  };

  const gateState = (record: BreakerScopeRecord): { readonly allowed: boolean; readonly code: PolicyErrorCode | null } => {
    if (record.state === 'open') return { allowed: false, code: 'BREAKER_OPEN' };
    if (record.state === 'half_open' && record.probeLeaseId !== null) return { allowed: false, code: 'BREAKER_HALF_OPEN_BUSY' };
    return { allowed: true, code: null };
  };

  const judge = (record: BreakerScopeRecord, nowMs: number, fields: DecisionFields): BreakerDecision => ({
    scopeKey: record.scopeKey,
    state: record.state,
    generation: record.generation,
    retryAfterMs: retryAfter(record, nowMs),
    ...fields,
  });

  const appendFailure = (failures: readonly FailureEntry[], runId: string | null, at: string): { readonly failures: readonly FailureEntry[]; readonly added: boolean } => {
    if (runId !== null && failures.some((entry) => entry.runId === runId)) return { failures, added: false };
    return { failures: [...failures, { runId, at }], added: true };
  };

  // A probe lease names the one effect allowed through a half-open circuit. The id is derived, not
  // random, so a replayed engine decision and a test stay reproducible.
  const newProbeLeaseId = (scopeKey: string, generation: number, at: string): string =>
    `${PROBE_LEASE_PREFIX}${createHash('sha256').update(`${scopeKey}\u0000${generation}\u0000${at}`).digest('hex').slice(0, 16)}`;

  const beginEffect = (request: EffectRequest): BreakerDecision => {
    const scope = requireScope(request);
    const kind = requireEventKind(request.kind);
    const rootEventId = request.rootEventId === null || request.rootEventId === undefined ? null : requirePolicyId(request.rootEventId, 'rootEventId');
    if (isCountedEventKind(kind) && rootEventId === null) {
      throw invalidPolicyInput('a counted kind needs the rootEventId of the chain it arrived on', { field: 'rootEventId', kind });
    }
    const carriedLease = request.probeLeaseId === null || request.probeLeaseId === undefined ? null : requirePolicyId(request.probeLeaseId, 'probeLeaseId');
    const nowMs = now();
    const nowIso = iso(nowMs);
    const refreshed = refreshWindows(store.read(breakerScopeKey(scope)) ?? freshRecord(scope, nowIso), nowMs);
    let record = refreshed.record;
    let dirty = refreshed.changed;

    // A kind that spends no budget is admitted whatever the state: a poll or a repeat cannot be
    // mistaken for new inbound work, and refusing one would turn an open circuit into an outage.
    if (!isCountedEventKind(kind)) {
      const claim = claimInterrupt(record, nowIso);
      record = claim.record;
      dirty = dirty || claim.changed;
      if (dirty) store.write(record);
      return judge(record, nowMs, {
        allowed: true, code: null, reason: 'uncounted_kind', message: `kind "${kind}" spends no inbound budget`,
        counted: false, emitInterrupt: claim.emitInterrupt, probeLeaseId: null,
      });
    }

    if (record.state === 'open') {
      const interrupt = takeInterrupt(record, nowIso);
      record = interrupt.record;
      dirty = dirty || interrupt.changed;
      if (dirty) store.write(record);
      return judge(record, nowMs, {
        allowed: false, code: 'BREAKER_OPEN', reason: 'circuit_open',
        message: `the circuit for "${scope.agentId}" is open until ${record.openUntilAt}`,
        counted: false, emitInterrupt: interrupt.emitInterrupt, probeLeaseId: null,
      });
    }

    if (record.state === 'half_open') {
      if (record.probeLeaseId !== null) {
        if (carriedLease !== record.probeLeaseId) {
          if (dirty) store.write(record);
          return judge(record, nowMs, {
            allowed: false, code: 'BREAKER_HALF_OPEN_BUSY', reason: 'half_open_busy',
            message: `a probe lease is already out for "${scope.agentId}"`,
            counted: false, emitInterrupt: false, probeLeaseId: null,
          });
        }
        // The very lease continuing: the same probe, spending nothing a second time.
        if (dirty) store.write(record);
        return judge(record, nowMs, {
          allowed: true, code: null, reason: 'half_open_probe', message: 'the lease already handed out is continued',
          counted: false, emitInterrupt: false, probeLeaseId: record.probeLeaseId,
        });
      }
      // The one lease is always derived here, never taken from the caller: a caller-chosen token
      // could not be recognised by the authorization gate, and there is nothing a caller gains by
      // naming it.
      const lease = newProbeLeaseId(record.scopeKey, record.generation, nowIso);
      record = { ...record, probeLeaseId: lease, probeStartedAt: nowIso, scopeAcceptances: [...record.scopeAcceptances, nowMs], updatedAt: nowIso };
      store.write(record);
      return judge(record, nowMs, {
        allowed: true, code: null, reason: 'half_open_probe', message: 'one probe lease is handed out',
        counted: true, emitInterrupt: false, probeLeaseId: lease,
      });
    }

    record = recordAcceptance(record, rootEventId!, nowMs, nowIso);
    const rootCount = record.rootAcceptances[rootEventId!]?.length ?? 0;
    const rootTripped = rootCount >= settings.rootChainLimit;
    const scopeTripped = record.scopeAcceptances.length >= settings.agentOriginLimit;
    if (rootTripped || scopeTripped) {
      // The acceptance that reaches the limit is the one refused: the limit is a ceiling, not a
      // notification. `counted: true` records that this is what tripped it.
      const opened = openRecord(record, 'inbound_rate', nowMs, nowIso);
      const interrupt = takeInterrupt(opened, nowIso);
      store.write(interrupt.record);
      return judge(interrupt.record, nowMs, {
        allowed: false, code: 'BREAKER_OPEN',
        reason: rootTripped ? 'root_chain_rate' : 'agent_origin_rate',
        message: rootTripped
          ? `chain root "${rootEventId}" reached ${settings.rootChainLimit} acceptances in ${settings.acceptanceWindowMs}ms`
          : `"${scope.agentId}/${scope.origin}" reached ${settings.agentOriginLimit} acceptances in ${settings.acceptanceWindowMs}ms`,
        counted: true, emitInterrupt: interrupt.emitInterrupt, probeLeaseId: null,
      });
    }
    store.write(record);
    return judge(record, nowMs, { allowed: true, code: null, reason: 'accepted', message: 'accepted', counted: true, emitInterrupt: false, probeLeaseId: null });
  };

  const settleEffect = (report: SettlementReport): BreakerDecision => {
    const scope = requireScope(report);
    const end = report.end;
    if (end === null || typeof end !== 'object') throw invalidPolicyInput('a settlement report needs an end', { field: 'end' });
    // The shape is checked here, not only in the type: Wave 2E feeds this from ledger rows, where an
    // unrecognised kind would otherwise fall through to the success branch and clear a circuit on a
    // report nobody understands.
    if (typeof end.kind !== 'string' || !(RUN_END_KINDS as readonly string[]).includes(end.kind)) {
      throw invalidPolicyInput('end.kind must be reliable_success, technical_failure or non_technical_end', { field: 'end.kind', value: (end as { kind?: unknown }).kind });
    }
    if (end.kind === 'reliable_success' && 'reason' in end) {
      throw invalidPolicyInput('a reliable success carries no failure reason', { field: 'end.reason' });
    }
    const runId = report.runId === null || report.runId === undefined ? null : requirePolicyId(report.runId, 'runId');
    const carriedLease = report.probeLeaseId === null || report.probeLeaseId === undefined ? null : requirePolicyId(report.probeLeaseId, 'probeLeaseId');
    const nowMs = now();
    const nowIso = iso(nowMs);
    const refreshed = refreshWindows(store.read(breakerScopeKey(scope)) ?? freshRecord(scope, nowIso), nowMs);
    let record = refreshed.record;
    let dirty = refreshed.changed;
    // Only the lease this circuit handed out resolves its probe; any other settlement is ordinary
    // work admitted before the circuit opened.
    const probeMatches = record.state === 'half_open' && record.probeLeaseId !== null && carriedLease === record.probeLeaseId;

    if (end.kind === 'non_technical_end') {
      if (!isNonTechnicalReason(end.reason)) throw invalidPolicyInput('non_technical_end needs a non-technical reason', { field: 'end.reason', value: end.reason });
      if (probeMatches) {
        // The probe ended without a verdict: the lease is released so another probe may be taken.
        record = { ...record, probeLeaseId: null, probeStartedAt: null, updatedAt: nowIso };
        dirty = true;
      }
      const claim = claimInterrupt(record, nowIso);
      record = claim.record;
      dirty = dirty || claim.changed;
      if (dirty) store.write(record);
      const gate = gateState(record);
      return judge(record, nowMs, {
        ...gate, reason: 'non_technical_end',
        message: `"${end.reason}" is not a technical failure and changes nothing`,
        counted: false, emitInterrupt: claim.emitInterrupt, probeLeaseId: null,
      });
    }

    if (end.kind === 'technical_failure') {
      if (!isTechnicalFailureReason(end.reason)) throw invalidPolicyInput('technical_failure needs a technical reason', { field: 'end.reason', value: end.reason });
      const appended = appendFailure(record.failures, runId, nowIso);
      dirty = dirty || appended.added;
      record = { ...record, failures: appended.failures, updatedAt: nowIso };

      const opens = probeMatches || (record.state === 'closed' && appended.failures.length >= settings.failureLimit);
      if (opens) {
        // A failed probe re-opens one step further up the ladder; the failure limit opens at the
        // first step.
        const opened = openRecord(record, 'consecutive_failures', nowMs, nowIso);
        const interrupt = takeInterrupt(opened, nowIso);
        store.write(interrupt.record);
        const gate = gateState(interrupt.record);
        return judge(interrupt.record, nowMs, {
          ...gate,
          reason: probeMatches ? 'probe_failed' : 'failure_limit',
          message: probeMatches
            ? `the probe failed ("${end.reason}"); the circuit re-opens at step ${interrupt.record.openStep}`
            : `${appended.failures.length} settled technical failures in ${settings.failureWindowMs}ms`,
          counted: appended.added, emitInterrupt: interrupt.emitInterrupt, probeLeaseId: null,
        });
      }
      // Already engaged, or below the limit: the failure is recorded for the window's honesty but
      // neither re-opens nor extends the window.
      const claim = claimInterrupt(record, nowIso);
      record = claim.record;
      dirty = dirty || claim.changed;
      if (dirty) store.write(record);
      const gate = gateState(record);
      return judge(record, nowMs, {
        ...gate,
        reason: appended.added ? 'failure_recorded' : 'duplicate_failure_report',
        message: appended.added ? `recorded a technical failure ("${end.reason}")` : `run "${runId}" was already counted`,
        counted: appended.added, emitInterrupt: claim.emitInterrupt, probeLeaseId: null,
      });
    }

    // A reliable success: the path works, so the failure window and the ladder go back to zero. It
    // closes a circuit opened for anything but inbound volume — a probe verdict, a run of failures or
    // a probe that timed out all end the same way when health is observed again; a rate-opened one
    // stays open, because the rate window still governs.
    const reset: BreakerScopeRecord = { ...record, failures: [], openStep: 0, updatedAt: nowIso };
    const closes = probeMatches || (reset.state !== 'closed' && reset.openReason !== 'inbound_rate');
    const next: BreakerScopeRecord = closes
      ? { ...reset, state: 'closed', openUntilAt: null, probeLeaseId: null, probeStartedAt: null, openReason: null }
      : reset;
    const claim = claimInterrupt(next, nowIso);
    const final = claim.record;
    dirty = dirty || record.failures.length > 0 || record.openStep !== 0 || closes || claim.changed;
    if (dirty) store.write(final);
    const gate = gateState(final);
    return judge(final, nowMs, {
      ...gate,
      reason: 'reliable_success',
      message: closes ? 'a reliable success closed the failure-opened circuit' : 'the failure window and the ladder are cleared',
      counted: false, emitInterrupt: claim.emitInterrupt, probeLeaseId: null,
    });
  };

  const stateOf = (scope: BreakerScope): BreakerSnapshot | null => {
    const key = breakerScopeKey(requireScope(scope));
    const stored = store.read(key);
    if (stored === null) return null;
    const nowMs = now();
    const refreshed = refreshWindows(stored, nowMs);
    if (refreshed.changed) store.write(refreshed.record);
    const record = refreshed.record;
    return {
      scope: { agentId: record.agentId, origin: record.origin, budgetKey: record.budgetKey },
      state: record.state,
      generation: record.generation,
      failureCount: record.failures.length,
      openUntilAt: record.openUntilAt,
      openStep: record.openStep,
      openReason: record.openReason,
      probeLeaseId: record.probeLeaseId,
      probeStartedAt: record.probeStartedAt,
      retryAfterMs: retryAfter(record, nowMs),
    };
  };

  return {
    beginEffect,
    settleEffect,
    stateOf,
    clear(scope) {
      store.remove(breakerScopeKey(requireScope(scope)));
    },
  };
}
