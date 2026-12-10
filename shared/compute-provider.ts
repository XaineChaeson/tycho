// Vendor-neutral compute-pool provider contract (Wave 3A).
//
// A compute pool owns resources ("machines") that a provider can wake, park or destroy.
// Nothing here knows a concrete cluster: a pool carries a `ProviderBinding` whose `kind`
// names an implementation registered in `service/compute-providers.ts`, `secretRef` is an
// opaque pointer into the secret store (never the secret itself), and a resource is only
// ever addressed by its opaque `resourceUid`.
//
// Error messages here are developer-facing English on purpose: the machine-readable contract
// is the error `code`, and a new pool provider must not require an i18n catalog edit.
//
// The lifecycle authority (state machine, idempotency, park gates) lives in
// `service/compute-pool.ts`; SQLite wiring and retirement reclamation land in Wave 3B.

export type ComputeInstanceState = 'active' | 'parked' | 'destroyed' | 'unknown';

export const COMPUTE_INSTANCE_STATES: readonly ComputeInstanceState[] = ['active', 'parked', 'destroyed', 'unknown'];

export type ComputeOpAction = 'wake' | 'sleep' | 'destroy';

export const COMPUTE_OP_ACTIONS: readonly ComputeOpAction[] = ['wake', 'sleep', 'destroy'];

export type ProviderOpOutcome = 'confirmed' | 'pending' | 'refused' | 'unknown';

export const PROVIDER_OP_OUTCOMES: readonly ProviderOpOutcome[] = ['confirmed', 'pending', 'refused', 'unknown'];

// The persisted state of one operation attempt. `queued` means "written, not yet acknowledged
// by the provider"; `pending` means the provider accepted it and has not finished.
export type ComputeOpState = 'queued' | 'pending' | 'confirmed' | 'refused' | 'cancelled' | 'unknown';

export const COMPUTE_OP_STATES: readonly ComputeOpState[] = ['queued', 'pending', 'confirmed', 'refused', 'cancelled', 'unknown'];

// An operation that still owns its resourceUid: no second operation may be issued for it.
export const OPEN_COMPUTE_OP_STATES: readonly ComputeOpState[] = ['queued', 'pending', 'unknown'];

// An operation that will never send anything again: a replay only returns it.
export const TERMINAL_COMPUTE_OP_STATES: readonly ComputeOpState[] = ['confirmed', 'refused', 'cancelled'];

// The state a resource reaches when an action succeeds and the provider reports no state.
export const TERMINAL_COMPUTE_INSTANCE_STATE: ComputeInstanceState = 'destroyed';

export const isComputeInstanceState = (value: unknown): value is ComputeInstanceState =>
  typeof value === 'string' && (COMPUTE_INSTANCE_STATES as readonly string[]).includes(value);

export const isComputeOpAction = (value: unknown): value is ComputeOpAction =>
  typeof value === 'string' && (COMPUTE_OP_ACTIONS as readonly string[]).includes(value);

export const isComputeOpState = (value: unknown): value is ComputeOpState =>
  typeof value === 'string' && (COMPUTE_OP_STATES as readonly string[]).includes(value);

export const isProviderOpOutcome = (value: unknown): value is ProviderOpOutcome =>
  typeof value === 'string' && (PROVIDER_OP_OUTCOMES as readonly string[]).includes(value);

export const isOpenComputeOpState = (state: ComputeOpState): boolean =>
  (OPEN_COMPUTE_OP_STATES as readonly string[]).includes(state);

export const isTerminalComputeOpState = (state: ComputeOpState): boolean =>
  (TERMINAL_COMPUTE_OP_STATES as readonly string[]).includes(state);

export const isTerminalInstanceState = (state: ComputeInstanceState): boolean =>
  state === TERMINAL_COMPUTE_INSTANCE_STATE;

// `destroyed` is the one state nothing may leave: the original resourceUid is gone for good.
const ALLOWED_INSTANCE_TRANSITIONS: Readonly<Record<ComputeInstanceState, readonly ComputeInstanceState[]>> = {
  unknown: ['unknown', 'active', 'parked', 'destroyed'],
  active: ['active', 'parked', 'destroyed'],
  parked: ['parked', 'active', 'destroyed'],
  destroyed: ['destroyed'],
};

export const canTransitionInstanceState = (from: ComputeInstanceState, to: ComputeInstanceState): boolean =>
  ALLOWED_INSTANCE_TRANSITIONS[from].includes(to);

// The state an action asks for when the provider does not say what it observed.
export const impliedStateForAction = (action: ComputeOpAction): ComputeInstanceState =>
  action === 'wake' ? 'active' : action === 'sleep' ? 'parked' : 'destroyed';

export interface ProviderBinding {
  readonly kind: string;
  // Non-secret provider configuration (region, project, endpoint shape, ...). A credential
  // belongs behind `secretRef`: the core layer never reads or copies it.
  readonly config: Readonly<Record<string, unknown>>;
  readonly secretRef?: string | null;
}

export interface ProviderCapabilities {
  readonly wake: boolean;
  readonly sleep: boolean;
  readonly destroy: boolean;
  // Whether repeating an operation is harmless. When false, an attempt whose fate is unknown
  // is never resent: it waits for an authoritative read and is flagged for verification.
  readonly idempotentOps: boolean;
  // Whether `status()` may be believed. When false, a read can be recorded as evidence but
  // never advances the authoritative resource state.
  readonly authoritativeStatus: boolean;
}

export const ALL_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  wake: true,
  sleep: true,
  destroy: true,
  idempotentOps: true,
  authoritativeStatus: true,
};

export const providerCapabilities = (overrides: Partial<ProviderCapabilities> = {}): ProviderCapabilities => ({
  ...ALL_PROVIDER_CAPABILITIES,
  ...overrides,
});

export const providerSupportsAction = (provider: ComputeProvider, action: ComputeOpAction): boolean =>
  provider.capabilities[action] === true;

// A failed read is reported as `error`, never disguised as an observed `active`/`destroyed`.
export interface ProviderStatusResult {
  readonly state: ComputeInstanceState;
  readonly observedAt: string;
  readonly evidence?: string | null;
  readonly error?: string | null;
}

export const isProviderStatusFailure = (result: ProviderStatusResult | null | undefined): boolean =>
  result?.error != null;

export interface ProviderOpRequest {
  readonly resourceUid: string;
  readonly operationId: string;
  readonly expectedRevision: number;
}

export interface ProviderOpResult {
  readonly outcome: ProviderOpOutcome;
  readonly providerOpRef?: string | null;
  readonly observedState?: ComputeInstanceState | null;
  readonly reason?: string | null;
  readonly error?: string | null;
}

export interface ComputeProvider {
  readonly kind: string;
  readonly capabilities: ProviderCapabilities;
  status(resourceUid: string, signal?: AbortSignal): Promise<ProviderStatusResult>;
  wake(request: ProviderOpRequest, signal?: AbortSignal): Promise<ProviderOpResult>;
  sleep(request: ProviderOpRequest, signal?: AbortSignal): Promise<ProviderOpResult>;
  destroy(request: ProviderOpRequest, signal?: AbortSignal): Promise<ProviderOpResult>;
}

// How long a resource with no occupancy must have been idle before an automatic park.
export const DEFAULT_IDLE_PARK_MS = 30 * 60 * 1000;

// What the pool provider last confirmed about a machine's remote instance, seen from the outside
// (ledger v71 `machine.last_remote_state`). `unknown` is a real answer here — the provider could
// not be asked, or did not say — and is never written as `gone`: a lost question is not a
// destroyed instance.
export type RemoteInstanceState = 'active' | 'parked' | 'gone' | 'unknown';

export const REMOTE_INSTANCE_STATES: readonly RemoteInstanceState[] = ['active', 'parked', 'gone', 'unknown'];

export const isRemoteInstanceState = (value: unknown): value is RemoteInstanceState =>
  typeof value === 'string' && (REMOTE_INSTANCE_STATES as readonly string[]).includes(value);

export const COMPUTE_POOL_ERROR_CODES = [
  'PROVIDER_UNCONFIGURED',
  'PROVIDER_UNSUPPORTED_ACTION',
  'RESOURCE_NOT_FOUND',
  'RESOURCE_TERMINAL',
  'REVISION_CONFLICT',
  'OPERATION_IN_FLIGHT',
  'OPERATION_CONFLICT',
  'PARK_BLOCKED',
  'DESTROY_FORBIDDEN',
  'INVALID_INPUT',
] as const;

export type ComputePoolErrorCode = (typeof COMPUTE_POOL_ERROR_CODES)[number];

export class ComputePoolError extends Error {
  override name = 'ComputePoolError';
  readonly code: ComputePoolErrorCode;
  // Structured context for the caller (never a secret: see `describeBinding`).
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(code: ComputePoolErrorCode, message: string, detail: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export const isComputePoolError = (value: unknown): value is ComputePoolError => value instanceof ComputePoolError;

export const invalidComputeInput = (message: string, detail: Readonly<Record<string, unknown>> = {}): ComputePoolError =>
  new ComputePoolError('INVALID_INPUT', message, detail);

// Registered provider kinds are keys: keep them short, lowercase and free of whitespace so a
// kind can never masquerade as another or smuggle text into a message.
export const COMPUTE_PROVIDER_KIND_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const COMPUTE_ID_MAX = 200;

// An opaque identifier (pool, resource, machine, operation). It is used verbatim — no trimming,
// no case folding: two spellings are two identities — and only rejected when it cannot be one.
export function requireComputeId(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalidComputeInput(`${field} must be a string`, { field, type: typeof value });
  if (value.trim().length === 0) throw invalidComputeInput(`${field} must not be empty`, { field });
  if (value.length > COMPUTE_ID_MAX) throw invalidComputeInput(`${field} must be at most ${COMPUTE_ID_MAX} characters`, { field, length: value.length });
  if (value !== value.trim()) throw invalidComputeInput(`${field} must not have leading or trailing whitespace`, { field });
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalidComputeInput(`${field} must not contain control characters`, { field });
  return value;
}

export const isProviderKind = (value: unknown): value is string =>
  typeof value === 'string' && COMPUTE_PROVIDER_KIND_RE.test(value);

export function requireProviderKind(value: unknown): string {
  if (!isProviderKind(value)) {
    throw invalidComputeInput('provider kind must match [a-z0-9][a-z0-9._-]{0,63}', { field: 'kind', value: typeof value === 'string' ? value : typeof value });
  }
  return value;
}

export function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidComputeInput(`${field} must be a non-negative integer`, { field, value: typeof value === 'number' ? value : typeof value });
  }
  return value;
}

export const requireExpectedRevision = (value: unknown): number => requireNonNegativeInteger(value, 'expectedRevision');

// Instants travel as ISO-8601 strings so a snapshot stays readable and comparable as text.
export function requireInstant(value: unknown, field: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw invalidComputeInput(`${field} must be an ISO-8601 instant`, { field, value: typeof value === 'string' ? value : typeof value });
  }
  return value;
}
