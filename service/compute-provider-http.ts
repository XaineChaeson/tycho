// The one compute-pool provider this host ships with: a plain HTTP cluster API.
//
// Nothing about a cluster is compiled in. The binding's `config.endpoint` is the base address
// (there is no default — a pool that does not carry one is an unbuildable binding, not a pool
// that quietly talks to some host), and the credential named by `secretRef` is read through the
// resolver the caller passes, from wherever this host keeps secrets. A provider with an address
// and no credential usable in code is exactly what Wave B5's "config-driven, zero hardcoded
// credentials" asks for.
//
// The wire contract, so that a cluster can implement it without reading tycho:
//
//   GET    {endpoint}/instances/{resourceUid}
//          -> 200 {"state": "active" | "parked" | "gone" | "unknown", "evidence"?: string}
//          -> 404 the instance does not exist (reported as `destroyed`: gone is gone)
//          -> 5xx / no answer / unreadable body: a failed read, reported as `unknown` + `error`
//             — never as an observed state, and never as "destroyed"
//   POST   {endpoint}/instances/{resourceUid}/{wake|sleep|destroy}
//          body {"operation_id": "...", "expected_revision": N}
//          -> 200 {"outcome": "confirmed"|"pending"|"refused"|"unknown",
//                  "observed_state"?: "active"|"parked"|"destroyed",
//                  "op_ref"?: string, "reason"?: string}
//
// Repeating a POST with the same `operation_id` is the cluster's own idempotency unit, so this
// provider declares `idempotentOps`; a read that answers with a state is the cluster's own word
// about the instance, so it declares `authoritativeStatus`. Both are the contract, not a hope.
import {
  ComputePoolError,
  providerCapabilities,
  type ComputeProvider,
  type ProviderBinding,
  type ProviderOpRequest,
  type ProviderOpResult,
  type ProviderStatusResult,
} from '../shared/compute-provider.ts';
import type { ComputeProviderFactory, ComputeProviderRegistry } from './compute-providers.ts';
import { registerComputeProviderDefaults } from './compute-providers.ts';
import { poolSecretFile, readSecret } from './secrets.ts';

export const CLUSTER_API_KIND = 'cluster-api';
const DEFAULT_TIMEOUT_MS = 10_000;

// The credential a binding names, read through the host's own secret store. Returning an empty
// string is "there is none"; it is never a reason to fall back on some other credential.
export type ProviderSecretResolver = (secretRef: string) => string;

export interface ClusterApiProviderOptions {
  readonly binding: ProviderBinding;
  readonly resolveSecret?: ProviderSecretResolver;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

// Why this binding cannot build a provider, or null when it can. The endpoint is the only
// required setting, and it must be a bare http(s) base: credentials and query strings in a
// config value would end up in logs and change rows.
export function clusterApiBindingProblem(binding: ProviderBinding): string | null {
  const endpoint = binding.config?.endpoint;
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return 'endpoint_missing';
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    return 'endpoint_invalid';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'endpoint_invalid';
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') return 'endpoint_invalid';
  return null;
}

const trimSlash = (value: string): string => value.replace(/\/+$/, '');

function stateOfWire(value: unknown): 'active' | 'parked' | 'gone' | 'destroyed' | null {
  return value === 'active' || value === 'parked' || value === 'gone' || value === 'destroyed' ? value : null;
}

function outcomeOfWire(value: unknown): ProviderOpResult['outcome'] | null {
  return value === 'confirmed' || value === 'pending' || value === 'refused' || value === 'unknown' ? value : null;
}

export function createClusterApiProvider(options: ClusterApiProviderOptions): ComputeProvider {
  const binding = options.binding;
  const problem = clusterApiBindingProblem(binding);
  if (problem !== null) {
    throw new ComputePoolError('PROVIDER_UNCONFIGURED', `compute provider "${CLUSTER_API_KIND}" binding is not usable`, {
      kind: binding.kind,
      hasSecret: binding.secretRef != null && String(binding.secretRef).length > 0,
      configKeys: Object.keys(binding.config ?? {}).sort(),
      reason: problem,
    });
  }
  const secretRef = binding.secretRef == null ? '' : String(binding.secretRef);
  const token = secretRef === '' ? '' : (options.resolveSecret?.(secretRef) ?? '');
  if (secretRef !== '' && token === '') {
    // Named a credential and it is not there: refusing to build is the only honest answer, and
    // the diagnostic stays as redacted as every other one (`describeBinding`).
    throw new ComputePoolError('PROVIDER_UNCONFIGURED', `compute provider "${CLUSTER_API_KIND}" has no usable credential`, {
      kind: binding.kind,
      hasSecret: true,
      configKeys: Object.keys(binding.config ?? {}).sort(),
      reason: 'credential_unavailable',
    });
  }
  const base = trimSlash(String(binding.config.endpoint).trim());
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0
    ? (options.timeoutMs as number)
    : DEFAULT_TIMEOUT_MS;

  const headers = (): Record<string, string> => ({
    accept: 'application/json',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
  });

  const call = async (
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal },
  ): Promise<{ status: number; body: unknown }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('provider request timed out')), timeoutMs);
    const onAbort = (): void => controller.abort(init.signal?.reason);
    init.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await doFetch(`${base}${path}`, {
        method: init.method,
        headers: { ...headers(), ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      });
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return { status: response.status, body };
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onAbort);
    }
  };

  const instancePath = (resourceUid: string): string => `/instances/${encodeURIComponent(resourceUid)}`;
  const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  const status = async (resourceUid: string, signal?: AbortSignal): Promise<ProviderStatusResult> => {
    const observedAt = new Date().toISOString();
    try {
      const { status: code, body } = await call(instancePath(resourceUid), { method: 'GET', ...(signal ? { signal } : {}) });
      if (code === 404) return { state: 'destroyed', observedAt, evidence: 'http_404' };
      if (code < 200 || code >= 300) return { state: 'unknown', observedAt, error: `http_${code}` };
      const wire = stateOfWire((body as { state?: unknown } | null)?.state);
      if (wire === null) return { state: 'unknown', observedAt, error: 'unreadable_state' };
      const evidence = (body as { evidence?: unknown }).evidence;
      return {
        state: wire === 'gone' || wire === 'destroyed' ? 'destroyed' : wire,
        observedAt,
        ...(typeof evidence === 'string' && evidence !== '' ? { evidence } : {}),
      };
    } catch (error) {
      return { state: 'unknown', observedAt, error: failure(error) };
    }
  };

  const act = (action: 'wake' | 'sleep' | 'destroy') => async (request: ProviderOpRequest, signal?: AbortSignal): Promise<ProviderOpResult> => {
    try {
      const { status: code, body } = await call(`${instancePath(request.resourceUid)}/${action}`, {
        method: 'POST',
        body: { operation_id: request.operationId, expected_revision: request.expectedRevision },
        ...(signal ? { signal } : {}),
      });
      if (code < 200 || code >= 300) return { outcome: 'unknown', error: `http_${code}` };
      const record = body as { outcome?: unknown; observed_state?: unknown; op_ref?: unknown; reason?: unknown } | null;
      const outcome = outcomeOfWire(record?.outcome);
      if (outcome === null) return { outcome: 'unknown', error: 'unreadable_outcome' };
      const observed = record?.observed_state === undefined ? null : stateOfWire(record.observed_state);
      return {
        outcome,
        ...(typeof record?.op_ref === 'string' && record.op_ref !== '' ? { providerOpRef: record.op_ref } : {}),
        ...(observed === null
          ? {}
          : { observedState: observed === 'gone' || observed === 'destroyed' ? 'destroyed' : observed }),
        ...(typeof record?.reason === 'string' && record.reason !== '' ? { reason: record.reason } : {}),
      };
    } catch (error) {
      return { outcome: 'unknown', error: failure(error) };
    }
  };

  return {
    kind: CLUSTER_API_KIND,
    capabilities: providerCapabilities({ wake: true, sleep: true, destroy: true, idempotentOps: true, authoritativeStatus: true }),
    status,
    wake: act('wake'),
    sleep: act('sleep'),
    destroy: act('destroy'),
  };
}

// The factory the host registers for `cluster-api`. It reads the credential at resolve time —
// a rotated secret takes effect on the next resolve, and never lands anywhere but this closure.
export function clusterApiProviderFactory(options: { resolveSecret?: ProviderSecretResolver; timeoutMs?: number; fetchImpl?: typeof fetch } = {}): ComputeProviderFactory {
  return {
    kind: CLUSTER_API_KIND,
    create: (binding) => createClusterApiProvider({
      binding,
      ...(options.resolveSecret ? { resolveSecret: options.resolveSecret } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    }),
  };
}

// What a host starting up registers: the kinds it ships, reading their credentials from this
// host's own secret store (`<data>/secrets/pools/<secretRef>`). A factory already registered for a
// kind wins (a stage, a test, a plugin), so a built-in default never quietly takes its place.
export function registerBuiltInComputeProviders(
  registry: ComputeProviderRegistry,
  dataDir: string,
): string[] {
  return registerComputeProviderDefaults(registry, [
    clusterApiProviderFactory({ resolveSecret: (ref) => readSecret(poolSecretFile(dataDir, ref)) }),
  ]);
}
