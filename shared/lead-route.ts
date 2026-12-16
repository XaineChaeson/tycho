// Canonical v1 managed lead-route contract shared by Host, Node, and Adapters.
//
// Scope & security invariants:
// - Pure, stateless, zero-dependency implementation (runs identically on Node 24 and Vite/browser).
// - Executor-agnostic: never branches on executor names; never grants roles, trust, or authorization.
// - Never includes raw URLs, provider fields, credentials, login IDs, or JSON snippets in error text.
// - Duplicate keys in wire JSON can ONLY be detected before/during parsing raw JSON text
//   (`parseStrictJson`, `parseLeadRouteJson`, `parseLeadRouteStampJson`, `parseLeadRouteCredentialEcho`).
//   Validators accepting already-parsed JS objects cannot detect keys collapsed by `JSON.parse`.
import { t } from './i18n.ts';
import {
  compareCodePoints,
  isWellFormedUnicode,
  parseStrictJsonRaw,
  sha256Hex,
  utf8ByteLength,
} from './lead-route-codec.ts';

export { isWellFormedUnicode };

export const LEAD_ROUTE_VERSION = 1 as const;
export type LeadRouteVersion = typeof LEAD_ROUTE_VERSION;

// Aligned with `NODE_CHUNK_BYTES` (256 KiB) to stay safely inside the 1 MiB gateway body limit
// while rejecting oversized route payloads whole without truncating model catalogs.
export const LEAD_ROUTE_MAX_BYTES = 256 * 1024;
export const LEAD_ROUTE_MAX_DEPTH = 16;
export const LEAD_ROUTE_REVISION_PREFIX_LEN = 12;

export type LeadRouteProvider = Readonly<Record<string, unknown>>;

export type LeadRouteStamp = Readonly<{
  v: 1;
  executor: string;
  login_id: string;
  revision: string;
}>;

export type LeadRoute = Readonly<{
  stamp: LeadRouteStamp;
  provider: LeadRouteProvider;
}>;

export interface LeadRouteLimits {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
}

export type LeadRouteErrorCode =
  | 'invalid_json'
  | 'duplicate_key'
  | 'payload_too_large'
  | 'unsupported_version'
  | 'invalid_structure'
  | 'invalid_unicode'
  | 'invalid_executor'
  | 'invalid_login_id'
  | 'invalid_revision'
  | 'revision_mismatch'
  | 'stamp_mismatch'
  | 'executor_mismatch'
  | 'login_mismatch'
  | 'provider_mismatch'
  | 'route_required'
  | 'route_unexpected'
  | 'ambiguous_route_source'
  | 'tier_mismatch';

// Fixed safe diagnostic keys (no placeholders): never echo raw URLs, provider payloads, or credentials.
export const LEAD_ROUTE_ERROR_KEYS: Readonly<Record<LeadRouteErrorCode, string>> = Object.freeze({
  invalid_json: 'sh.leadRoute.error.invalid_json',
  duplicate_key: 'sh.leadRoute.error.duplicate_key',
  payload_too_large: 'sh.leadRoute.error.payload_too_large',
  unsupported_version: 'sh.leadRoute.error.unsupported_version',
  invalid_structure: 'sh.leadRoute.error.invalid_structure',
  invalid_unicode: 'sh.leadRoute.error.invalid_unicode',
  invalid_executor: 'sh.leadRoute.error.invalid_executor',
  invalid_login_id: 'sh.leadRoute.error.invalid_login_id',
  invalid_revision: 'sh.leadRoute.error.invalid_revision',
  revision_mismatch: 'sh.leadRoute.error.revision_mismatch',
  stamp_mismatch: 'sh.leadRoute.error.stamp_mismatch',
  executor_mismatch: 'sh.leadRoute.error.executor_mismatch',
  login_mismatch: 'sh.leadRoute.error.login_mismatch',
  provider_mismatch: 'sh.leadRoute.error.provider_mismatch',
  route_required: 'sh.leadRoute.error.route_required',
  route_unexpected: 'sh.leadRoute.error.route_unexpected',
  ambiguous_route_source: 'sh.leadRoute.error.ambiguous_route_source',
  tier_mismatch: 'sh.leadRoute.error.tier_mismatch',
});

export function leadRouteErrorMessage(code: LeadRouteErrorCode): string {
  return t(LEAD_ROUTE_ERROR_KEYS[code]);
}

export type LeadRouteFailure = {
  readonly ok: false;
  readonly code: LeadRouteErrorCode;
  readonly message: string;
};

export type LeadRouteResult<T> =
  | { readonly ok: true; readonly value: T }
  | LeadRouteFailure;

export class LeadRouteError extends Error {
  readonly code: LeadRouteErrorCode;

  constructor(code: LeadRouteErrorCode) {
    super(leadRouteErrorMessage(code));
    this.name = 'LeadRouteError';
    this.code = code;
  }
}

export interface LeadRouteProviderHookHost {
  readonly provider?: {
    readonly leadRouteV1?: unknown;
  };
}

export interface LeadRouteLaunchPolicyInput {
  readonly requiresRouteV1: boolean;
  readonly route?: unknown;
  readonly expectedStamp?: LeadRouteStamp;
  readonly expectedExecutor?: string;
  readonly expectedLoginId?: string;
  readonly legacyBaseUrl?: string | null;
  readonly legacyProvider?: unknown;
}

export type LeadRouteLaunchDecision =
  | { readonly mode: 'v1'; readonly route: LeadRoute }
  | { readonly mode: 'legacy' };

export type LeadRouteNodeNegotiationDecision =
  | { readonly action: 'proceed_v1' }
  | { readonly action: 'proceed_legacy' }
  | { readonly action: 'queue'; readonly reason: 'node_capability_missing' };

export type LeadRouteNodeCommandDecision =
  | { readonly mode: 'v1'; readonly stamp: LeadRouteStamp; readonly tierText: string }
  | { readonly mode: 'legacy' };

export type ParsedLeadRouteCredentialEcho =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'v1'; readonly lead_route: LeadRouteStamp; readonly tier_text: string };

export type LeadRouteCredentialEchoExpectation =
  | { readonly required: true; readonly stamp: LeadRouteStamp; readonly tierText: string }
  | { readonly required: false };

export type LeadRouteContextReuseDecision =
  | { readonly reuse: true; readonly reason: 'stamp_matched' | 'legacy' }
  | {
      readonly reuse: false;
      readonly reason: 'saved_missing' | 'saved_invalid' | 'stamp_changed' | 'saved_v1_on_legacy';
      readonly problemCode?: LeadRouteErrorCode;
    };

const EXECUTOR_RE = /^[a-z][a-z0-9-]{0,63}$/;
const REVISION_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const LOGIN_ID_MAX_CHARS = 256;
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const STAMP_KEYS: readonly string[] = ['executor', 'login_id', 'revision', 'v'];
const ROUTE_KEYS: readonly string[] = ['provider', 'stamp'];
const ECHO_KEYS: readonly string[] = ['lead_route', 'tier_text'];
const UTF8_ENCODER = new TextEncoder();

function fail(code: LeadRouteErrorCode): LeadRouteFailure {
  return { ok: false, code, message: leadRouteErrorMessage(code) };
}

function ok<T>(value: T): LeadRouteResult<T> {
  return { ok: true, value };
}

function resolveLimits(options?: LeadRouteLimits): { maxBytes: number; maxDepth: number } {
  const maxBytes = options?.maxBytes ?? LEAD_ROUTE_MAX_BYTES;
  const maxDepth = options?.maxDepth ?? LEAD_ROUTE_MAX_DEPTH;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw new LeadRouteError('invalid_structure');
  }
  return { maxBytes, maxDepth };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Rejects getters/setters (TOCTOU mutation risk), symbol keys, non-enumerable keys,
// prototype-polluting keys, and ill-formed Unicode key strings.
function inspectOwnObjectKeys(obj: Record<string, unknown>): LeadRouteResult<string[]> {
  if (Object.getOwnPropertySymbols(obj).length > 0) return fail('invalid_structure');
  const names = Object.getOwnPropertyNames(obj);
  for (const key of names) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return fail('invalid_structure');
    if (!isWellFormedUnicode(key)) return fail('invalid_unicode');
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return fail('invalid_structure');
    }
  }
  return ok(names);
}

function sameExactKeySet(actual: readonly string[], expectedSorted: readonly string[]): boolean {
  if (actual.length !== expectedSorted.length) return false;
  const sorted = [...actual].sort(compareCodePoints);
  for (let i = 0; i < expectedSorted.length; i += 1) {
    if (sorted[i] !== expectedSorted[i]) return false;
  }
  return true;
}

function validateExecutor(value: unknown): LeadRouteResult<string> {
  if (typeof value !== 'string') return fail('invalid_executor');
  if (!isWellFormedUnicode(value)) return fail('invalid_unicode');
  return EXECUTOR_RE.test(value) ? ok(value) : fail('invalid_executor');
}

function validateLoginId(value: unknown): LeadRouteResult<string> {
  if (typeof value !== 'string') return fail('invalid_login_id');
  if (!isWellFormedUnicode(value)) return fail('invalid_unicode');
  if (value.length === 0 || value.length > LOGIN_ID_MAX_CHARS) return fail('invalid_login_id');
  if (value !== value.trim() || CONTROL_CHAR_RE.test(value)) return fail('invalid_login_id');
  return ok(value);
}

export function isValidLeadRouteRevision(value: unknown): value is string {
  return typeof value === 'string' && REVISION_RE.test(value);
}

export function leadRouteRevisionPrefix(revision: unknown): string {
  return isValidLeadRouteRevision(revision) ? revision.slice(0, LEAD_ROUTE_REVISION_PREFIX_LEN) : 'invalid';
}

export function requiresLeadRouteV1(adapter: LeadRouteProviderHookHost | null | undefined): boolean {
  return typeof adapter?.provider?.leadRouteV1 === 'function';
}

// Wire-boundary strict RFC 8259 JSON parser (rejects duplicate keys during decode).
export function parseStrictJson(raw: string, options?: LeadRouteLimits): LeadRouteResult<unknown> {
  const res = parseStrictJsonRaw(raw, resolveLimits(options));
  return res.ok ? ok(res.value) : fail(res.code);
}

// Validates, deep-clones, recursively freezes, and canonically serializes a v1 provider projection.
// Allowed v1 values: well-formed strings, booleans, dense arrays, and plain objects with fixed
// non-polluting keys (optional fields must be omitted; numbers, null, undefined, and non-JSON values
// are rejected). Tracks UTF-8 byte budget incrementally to reject DAG/billion-laughs expansions safely.
export function canonicalizeLeadRouteProvider(
  input: unknown,
  options?: LeadRouteLimits,
): LeadRouteResult<{ readonly provider: LeadRouteProvider; readonly json: string; readonly bytes: number }> {
  const { maxBytes, maxDepth } = resolveLimits(options);
  if (!isPlainObject(input)) return fail('invalid_structure');

  const ancestors = new Set<object>();
  let usedBytes = 0;
  const charge = (delta: number): LeadRouteFailure | undefined => {
    usedBytes += delta;
    return usedBytes > maxBytes ? fail('payload_too_large') : undefined;
  };

  function walk(value: unknown, depth: number, isRoot: boolean): LeadRouteResult<{ value: unknown; json: string }> {
    if (typeof value === 'string') {
      if (!isWellFormedUnicode(value)) return fail('invalid_unicode');
      const serialized = JSON.stringify(value);
      const over = charge(utf8ByteLength(serialized));
      return over ?? ok({ value, json: serialized });
    }
    if (typeof value === 'boolean') {
      const serialized = value ? 'true' : 'false';
      const over = charge(serialized.length);
      return over ?? ok({ value, json: serialized });
    }
    if (Array.isArray(value)) {
      if (isRoot || ancestors.has(value) || depth > maxDepth) return fail('invalid_structure');
      if (Object.getOwnPropertySymbols(value).length > 0 || Object.getOwnPropertyNames(value).length !== value.length + 1) {
        return fail('invalid_structure');
      }
      const openOver = charge(2);
      if (openOver) return openOver;

      ancestors.add(value);
      const cloned: unknown[] = [];
      const parts: string[] = [];
      try {
        for (let i = 0; i < value.length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(value, i);
          if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
            return fail('invalid_structure');
          }
          if (i > 0) {
            const commaOver = charge(1);
            if (commaOver) return commaOver;
          }
          const child = walk(desc.value, depth + 1, false);
          if (!child.ok) return child;
          cloned.push(child.value.value);
          parts.push(child.value.json);
        }
      } finally {
        ancestors.delete(value);
      }
      return ok({ value: Object.freeze(cloned), json: `[${parts.join(',')}]` });
    }
    if (isPlainObject(value)) {
      if (ancestors.has(value) || depth > maxDepth) return fail('invalid_structure');
      const keysRes = inspectOwnObjectKeys(value);
      if (!keysRes.ok) return keysRes;
      if (isRoot && keysRes.value.length === 0) return fail('invalid_structure');
      const openOver = charge(2);
      if (openOver) return openOver;

      const sortedKeys = [...keysRes.value].sort(compareCodePoints);
      ancestors.add(value);
      const cloned: Record<string, unknown> = {};
      const parts: string[] = [];
      try {
        for (let i = 0; i < sortedKeys.length; i += 1) {
          const key = sortedKeys[i]!;
          const encodedKey = JSON.stringify(key);
          const keyOver = charge(utf8ByteLength(encodedKey) + 1 + (i > 0 ? 1 : 0));
          if (keyOver) return keyOver;
          const child = walk(value[key], depth + 1, false);
          if (!child.ok) return child;
          Object.defineProperty(cloned, key, {
            value: child.value.value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          parts.push(`${encodedKey}:${child.value.json}`);
        }
      } finally {
        ancestors.delete(value);
      }
      return ok({ value: Object.freeze(cloned), json: `{${parts.join(',')}}` });
    }
    return fail('invalid_structure');
  }

  const walked = walk(input, 1, true);
  if (!walked.ok) return walked;
  return ok({ provider: walked.value.value as LeadRouteProvider, json: walked.value.json, bytes: usedBytes });
}

// Computes revision = SHA256(UTF8(compactJSON([1, executor, login_id, P]))) as 64 lowercase hex chars.
export function computeLeadRouteRevision(
  executor: string,
  loginId: string,
  provider: unknown,
  options?: LeadRouteLimits,
): LeadRouteResult<{ readonly revision: string; readonly canonicalJson: string; readonly provider: LeadRouteProvider }> {
  const { maxBytes, maxDepth } = resolveLimits(options);
  const execRes = validateExecutor(executor);
  if (!execRes.ok) return execRes;
  const loginRes = validateLoginId(loginId);
  if (!loginRes.ok) return loginRes;

  const prefix = `[${LEAD_ROUTE_VERSION},${JSON.stringify(execRes.value)},${JSON.stringify(loginRes.value)},`;
  const envelopeOverhead = utf8ByteLength(prefix) + 1;
  if (envelopeOverhead >= maxBytes) return fail('payload_too_large');

  const providerRes = canonicalizeLeadRouteProvider(provider, { maxBytes: maxBytes - envelopeOverhead, maxDepth });
  if (!providerRes.ok) return providerRes;

  const canonicalJson = `${prefix}${providerRes.value.json}]`;
  const revision = sha256Hex(UTF8_ENCODER.encode(canonicalJson));
  return ok({ revision, canonicalJson, provider: providerRes.value.provider });
}

// Creates a deeply frozen v1 LeadRoute from validated executor, login_id, and provider projection.
export function createLeadRoute(
  input: { readonly executor: string; readonly loginId: string; readonly provider: unknown },
  options?: LeadRouteLimits,
): LeadRouteResult<LeadRoute> {
  const computed = computeLeadRouteRevision(input.executor, input.loginId, input.provider, options);
  if (!computed.ok) return computed;
  const stamp: LeadRouteStamp = Object.freeze({
    v: LEAD_ROUTE_VERSION,
    executor: input.executor,
    login_id: input.loginId,
    revision: computed.value.revision,
  });
  return ok(Object.freeze({ stamp, provider: computed.value.provider }));
}

// Closed-object validation of a v1 LeadRouteStamp. Returns a fresh frozen copy on success.
export function validateLeadRouteStamp(
  input: unknown,
  expected?: { readonly executor?: string; readonly loginId?: string },
): LeadRouteResult<LeadRouteStamp> {
  if (!isPlainObject(input)) return fail('invalid_structure');
  const keysRes = inspectOwnObjectKeys(input);
  if (!keysRes.ok) return keysRes;

  if (!Object.hasOwn(input, 'v')) return fail('invalid_structure');
  const rawVersion = input.v;
  if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion)) return fail('invalid_structure');
  if (rawVersion !== LEAD_ROUTE_VERSION) return fail('unsupported_version');
  if (!sameExactKeySet(keysRes.value, STAMP_KEYS)) return fail('invalid_structure');

  const execRes = validateExecutor(input.executor);
  if (!execRes.ok) return execRes;
  const loginRes = validateLoginId(input.login_id);
  if (!loginRes.ok) return loginRes;
  if (typeof input.revision !== 'string') return fail('invalid_revision');
  if (!isWellFormedUnicode(input.revision)) return fail('invalid_unicode');
  if (!isValidLeadRouteRevision(input.revision)) return fail('invalid_revision');

  if (expected?.executor !== undefined && execRes.value !== expected.executor) return fail('executor_mismatch');
  if (expected?.loginId !== undefined && loginRes.value !== expected.loginId) return fail('login_mismatch');

  return ok(Object.freeze({
    v: LEAD_ROUTE_VERSION,
    executor: execRes.value,
    login_id: loginRes.value,
    revision: input.revision,
  }));
}

// Closed-object validation and digest recomputation for a full v1 LeadRoute.
// Always returns a fresh, deeply frozen copy detached from the caller's object graph.
export function validateLeadRoute(
  input: unknown,
  options?: LeadRouteLimits & {
    readonly expectedStamp?: LeadRouteStamp;
    readonly expectedExecutor?: string;
    readonly expectedLoginId?: string;
  },
): LeadRouteResult<LeadRoute> {
  const limits = resolveLimits(options);
  if (!isPlainObject(input)) return fail('invalid_structure');
  const keysRes = inspectOwnObjectKeys(input);
  if (!keysRes.ok) return keysRes;
  if (!sameExactKeySet(keysRes.value, ROUTE_KEYS)) return fail('invalid_structure');

  const stampRes = validateLeadRouteStamp(input.stamp, {
    executor: options?.expectedExecutor,
    loginId: options?.expectedLoginId,
  });
  if (!stampRes.ok) return stampRes;
  if (options?.expectedStamp !== undefined && !sameLeadRouteStamp(stampRes.value, options.expectedStamp)) {
    return fail('stamp_mismatch');
  }

  const computed = computeLeadRouteRevision(stampRes.value.executor, stampRes.value.login_id, input.provider, limits);
  if (!computed.ok) return computed;
  if (computed.value.revision !== stampRes.value.revision) return fail('revision_mismatch');

  return ok(Object.freeze({ stamp: stampRes.value, provider: computed.value.provider }));
}

// Verifies that an adapter's re-projected provider (after `check` + `leadRouteV1`) matches the
// received `LeadRoute` item-for-item, preventing silent acceptance when `check` drops unknown fields.
export function verifyLeadRouteProjection(
  received: unknown,
  projectedProvider: unknown,
  options?: LeadRouteLimits & {
    readonly expectedStamp?: LeadRouteStamp;
    readonly expectedExecutor?: string;
    readonly expectedLoginId?: string;
  },
): LeadRouteResult<LeadRoute> {
  const validated = validateLeadRoute(received, options);
  if (!validated.ok) return validated;
  const receivedCanon = canonicalizeLeadRouteProvider(validated.value.provider, options);
  if (!receivedCanon.ok) return receivedCanon;
  const projectedCanon = canonicalizeLeadRouteProvider(projectedProvider, options);
  if (!projectedCanon.ok || receivedCanon.value.json !== projectedCanon.value.json) return fail('provider_mismatch');

  const recomputed = computeLeadRouteRevision(
    validated.value.stamp.executor,
    validated.value.stamp.login_id,
    projectedCanon.value.provider,
    options,
  );
  if (!recomputed.ok || recomputed.value.revision !== validated.value.stamp.revision) return fail('provider_mismatch');
  return validated;
}

export function sameLeadRouteStamp(
  a: LeadRouteStamp | null | undefined,
  b: LeadRouteStamp | null | undefined,
): boolean {
  const va = validateLeadRouteStamp(a);
  if (!va.ok) return false;
  const vb = validateLeadRouteStamp(b);
  if (!vb.ok) return false;
  return va.value.v === vb.value.v
    && va.value.executor === vb.value.executor
    && va.value.login_id === vb.value.login_id
    && va.value.revision === vb.value.revision;
}

export function sameLeadRouteProvider(a: unknown, b: unknown, options?: LeadRouteLimits): boolean {
  const ca = canonicalizeLeadRouteProvider(a, options);
  if (!ca.ok) return false;
  const cb = canonicalizeLeadRouteProvider(b, options);
  if (!cb.ok) return false;
  return ca.value.json === cb.value.json;
}

export function parseLeadRouteStampJson(
  raw: string,
  expected?: { readonly executor?: string; readonly loginId?: string },
  options?: LeadRouteLimits,
): LeadRouteResult<LeadRouteStamp> {
  const parsed = parseStrictJson(raw, options);
  return parsed.ok ? validateLeadRouteStamp(parsed.value, expected) : parsed;
}

export function parseLeadRouteJson(
  raw: string,
  options?: LeadRouteLimits & {
    readonly expectedStamp?: LeadRouteStamp;
    readonly expectedExecutor?: string;
    readonly expectedLoginId?: string;
  },
): LeadRouteResult<LeadRoute> {
  const { maxBytes, maxDepth } = resolveLimits(options);
  // The outer `{ stamp, provider }` envelope adds one nesting level above `provider`.
  const parsed = parseStrictJson(raw, { maxBytes, maxDepth: maxDepth + 1 });
  return parsed.ok ? validateLeadRoute(parsed.value, options) : parsed;
}

// Parses `POST /api/node/lead-turns/:turn_id/credential` raw JSON body at the HTTP boundary.
// Protocol 7 clients send an empty body, `{}` or just their protocol number; v1 clients echo `{ lead_route, tier_text }`.
export function parseLeadRouteCredentialEcho(
  raw: string,
  options?: LeadRouteLimits,
): LeadRouteResult<ParsedLeadRouteCredentialEcho> {
  const { maxBytes, maxDepth } = resolveLimits(options);
  if (typeof raw !== 'string') return fail('invalid_json');
  if (!isWellFormedUnicode(raw)) return fail('invalid_unicode');
  if (utf8ByteLength(raw) > maxBytes) return fail('payload_too_large');
  if (raw.trim() === '') return ok({ kind: 'legacy' });

  const parsed = parseStrictJson(raw, { maxBytes, maxDepth });
  if (!parsed.ok) return parsed;
  if (!isPlainObject(parsed.value)) return fail('invalid_structure');

  const keysRes = inspectOwnObjectKeys(parsed.value);
  if (!keysRes.ok) return keysRes;
  if (keysRes.value.length === 0 || (keysRes.value.length === 1 && keysRes.value[0] === 'protocol' && parsed.value.protocol === 7)) return ok({ kind: 'legacy' });
  if (!sameExactKeySet(keysRes.value, ECHO_KEYS)) return fail('invalid_structure');

  const stampRes = validateLeadRouteStamp(parsed.value.lead_route);
  if (!stampRes.ok) return stampRes;
  const tierText = parsed.value.tier_text;
  if (typeof tierText !== 'string') return fail('invalid_structure');
  if (!isWellFormedUnicode(tierText)) return fail('invalid_unicode');
  if (tierText.length === 0) return fail('tier_mismatch');

  return ok(Object.freeze({ kind: 'v1' as const, lead_route: stampRes.value, tier_text: tierText }));
}

export function verifyLeadRouteCredentialEcho(
  parsed: ParsedLeadRouteCredentialEcho,
  expected: LeadRouteCredentialEchoExpectation,
): LeadRouteResult<ParsedLeadRouteCredentialEcho> {
  if (!expected.required) return parsed.kind === 'legacy' ? ok(parsed) : fail('route_unexpected');
  if (parsed.kind !== 'v1') return fail('route_required');
  if (!sameLeadRouteStamp(parsed.lead_route, expected.stamp)) return fail('stamp_mismatch');
  if (typeof expected.tierText !== 'string' || expected.tierText.length === 0 || parsed.tier_text !== expected.tierText) {
    return fail('tier_mismatch');
  }
  return ok(parsed);
}

// Shared launch-boundary policy for Host, Node, and Adapter drivers.
// Enforces fail-closed anti-downgrade: v1-declared drivers require a valid v1 LeadRoute and refuse
// co-transmitted legacy `baseUrl`/`provider`; undeclared legacy drivers refuse v1 `route` data.
export function checkLeadRouteLaunchPolicy(
  input: LeadRouteLaunchPolicyInput,
  options?: LeadRouteLimits,
): LeadRouteResult<LeadRouteLaunchDecision> {
  const hasRoute = input.route !== undefined;
  const hasLegacySource = input.legacyBaseUrl !== undefined || input.legacyProvider !== undefined;

  if (!input.requiresRouteV1) {
    return hasRoute || input.expectedStamp !== undefined ? fail('route_unexpected') : ok({ mode: 'legacy' });
  }
  if (!hasRoute || input.route === null) return fail('route_required');
  if (hasLegacySource) return fail('ambiguous_route_source');

  const validated = validateLeadRoute(input.route, {
    ...options,
    expectedStamp: input.expectedStamp,
    expectedExecutor: input.expectedExecutor,
    expectedLoginId: input.expectedLoginId,
  });
  return validated.ok ? ok({ mode: 'v1', route: validated.value }) : validated;
}

// Host-side protocol 7 capability check before dispatching `NodeLeadTurnStart`.
// Only strict boolean `true` counts as advertised `lead_route_v1`; missing/stale capability queues.
export function checkNodeLeadRouteNegotiation(input: {
  readonly requiresRouteV1: boolean;
  readonly nodeLeadRouteV1Cap: unknown;
}): LeadRouteNodeNegotiationDecision {
  if (!input.requiresRouteV1) return { action: 'proceed_legacy' };
  return input.nodeLeadRouteV1Cap === true
    ? { action: 'proceed_v1' }
    : { action: 'queue', reason: 'node_capability_missing' };
}

// Node-side pre-credential validation of `NodeLeadTurnStart` before calling `/credential`.
export function checkNodeLeadRouteCommand(input: {
  readonly requiresRouteV1: boolean;
  readonly commandExecutor: string;
  readonly commandLeadRoute: unknown;
  readonly commandTierText: unknown;
}): LeadRouteResult<LeadRouteNodeCommandDecision> {
  const hasStamp = input.commandLeadRoute !== undefined;
  if (!input.requiresRouteV1) return hasStamp ? fail('route_unexpected') : ok({ mode: 'legacy' });
  if (!hasStamp || input.commandLeadRoute === null) return fail('route_required');

  const stampRes = validateLeadRouteStamp(input.commandLeadRoute, { executor: input.commandExecutor });
  if (!stampRes.ok) return stampRes;
  if (typeof input.commandTierText !== 'string') return fail('tier_mismatch');
  if (!isWellFormedUnicode(input.commandTierText)) return fail('invalid_unicode');
  if (input.commandTierText.length === 0) return fail('tier_mismatch');

  return ok(Object.freeze({ mode: 'v1' as const, stamp: stampRes.value, tierText: input.commandTierText }));
}

// Host-side context persistence / warm-process / restart reuse check for `HeldLaunch.lead_route`.
// Does NOT replace loginVersion, credentialRef, quotaGeneration, uid, epoch, or grant checks.
export function decideLeadRouteContextReuse(input: {
  readonly requiresRouteV1: boolean;
  readonly savedStampRaw: unknown;
  readonly currentStamp?: LeadRouteStamp;
}): LeadRouteResult<LeadRouteContextReuseDecision> {
  const hasSaved = input.savedStampRaw !== undefined && input.savedStampRaw !== null;
  if (!input.requiresRouteV1) {
    if (input.currentStamp !== undefined) return fail('route_unexpected');
    return input.savedStampRaw !== undefined
      ? ok({ reuse: false, reason: 'saved_v1_on_legacy' })
      : ok({ reuse: true, reason: 'legacy' });
  }
  if (input.currentStamp === undefined) return fail('route_required');
  const currentRes = validateLeadRouteStamp(input.currentStamp);
  if (!currentRes.ok) return currentRes;

  if (!hasSaved) return ok({ reuse: false, reason: 'saved_missing' });
  const savedRes = validateLeadRouteStamp(input.savedStampRaw);
  if (!savedRes.ok) return ok({ reuse: false, reason: 'saved_invalid', problemCode: savedRes.code });
  return sameLeadRouteStamp(savedRes.value, currentRes.value)
    ? ok({ reuse: true, reason: 'stamp_matched' })
    : ok({ reuse: false, reason: 'stamp_changed' });
}
