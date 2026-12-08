// Compute-pool provider binding parser, serializer, diagnostics and factory resolver (Wave 3B-b).
//
// Single authoritative boundary for `node_pool.provider_binding_json`:
//   - Parses and validates `{ kind, config, secretRef }` once at write/read boundaries.
//   - Never hardcodes vendor credentials, never fakes success for an unregistered provider `kind`,
//     and never exposes `secretRef` or raw JSON in logs, errors, or Console diagnostics (every
//     external summary flows exclusively through `describeBinding()`).
import {
  ComputePoolError,
  invalidComputeInput,
  isComputePoolError,
  requireComputeId,
  requireProviderKind,
  type ComputeProvider,
  type ProviderBinding,
  type ProviderCapabilities,
} from '../shared/compute-provider.ts';
import {
  computeProviderRegistry,
  describeBinding,
  type ComputeProviderRegistry,
  type ProviderBindingSummary,
} from './compute-providers.ts';

export type PoolProviderStatus =
  | 'unconfigured'
  | 'invalid_binding'
  | 'unsupported_kind'
  | 'ready';

export interface PoolProviderDiagnostic {
  readonly status: PoolProviderStatus;
  readonly configured: boolean;
  readonly supported: boolean;
  // Strictly redacted summary from `describeBinding()` — never carries `secretRef`.
  readonly summary: ProviderBindingSummary;
  readonly capabilities: ProviderCapabilities | null;
  readonly reason: string | null;
}

export interface ParsedProviderBindingResult {
  readonly binding: ProviderBinding | null;
  readonly error: string | null;
}

const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeConfigValue(value: unknown, depth: number): unknown {
  if (depth > 8) throw invalidComputeInput('provider config exceeds maximum nesting depth', { field: 'config' });
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalidComputeInput('provider config numbers must be finite', { field: 'config' });
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeConfigValue(item, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_CONFIG_KEYS.has(key)) {
        throw invalidComputeInput(`provider config must not contain key "${key}"`, { field: 'config' });
      }
      const next = value[key];
      if (next !== undefined) out[key] = sanitizeConfigValue(next, depth + 1);
    }
    return out;
  }
  throw invalidComputeInput('provider config must contain only JSON-serializable values', { field: 'config', type: typeof value });
}

// Parses and normalizes a `ProviderBinding` object (or `null`/`undefined`). Accepts either
// camelCase `secretRef` or snake_case `secret_ref` at API boundaries and refuses conflicting pairs.
export function parseProviderBinding(input: unknown): ProviderBinding | null {
  if (input === null || input === undefined) return null;
  if (!isPlainObject(input)) {
    throw invalidComputeInput('provider binding must be a JSON object or null', { field: 'provider_binding' });
  }
  const kind = requireProviderKind(input.kind);

  let config: Record<string, unknown> = {};
  if (input.config !== undefined) {
    if (!isPlainObject(input.config)) {
      throw invalidComputeInput('provider binding config must be a plain JSON object', { field: 'config' });
    }
    config = sanitizeConfigValue(input.config, 0) as Record<string, unknown>;
  }

  const hasCamel = Object.hasOwn(input, 'secretRef') && input.secretRef !== undefined;
  const hasSnake = Object.hasOwn(input, 'secret_ref') && input.secret_ref !== undefined;
  if (hasCamel && hasSnake && input.secretRef !== input.secret_ref) {
    throw invalidComputeInput('provider binding must not specify conflicting secretRef and secret_ref', { field: 'secretRef' });
  }
  const rawSecretRef = hasCamel ? input.secretRef : hasSnake ? input.secret_ref : null;
  let secretRef: string | null = null;
  if (rawSecretRef !== null && rawSecretRef !== '') {
    if (typeof rawSecretRef !== 'string') {
      throw invalidComputeInput('secretRef must be a non-empty string or null', { field: 'secretRef', type: typeof rawSecretRef });
    }
    secretRef = requireComputeId(rawSecretRef, 'secretRef');
  }

  return { kind, config, secretRef };
}

export function serializeProviderBinding(input: unknown): string | null {
  const binding = parseProviderBinding(input);
  return binding === null ? null : JSON.stringify(binding);
}

// Safe read-path parser for persisted `node_pool.provider_binding_json`. Never echoes raw JSON
// into the returned error string because raw text could include a `secretRef`.
export function parseProviderBindingJson(raw: string | null | undefined): ParsedProviderBindingResult {
  if (raw === null || raw === undefined || raw === '') {
    return { binding: null, error: null };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return { binding: parseProviderBinding(parsed), error: null };
  } catch {
    return { binding: null, error: 'invalid_binding_json' };
  }
}

export function inspectPoolProvider(
  rawOrBinding: string | ProviderBinding | null | undefined,
  registry: ComputeProviderRegistry = computeProviderRegistry,
): PoolProviderDiagnostic {
  let binding: ProviderBinding | null;
  if (typeof rawOrBinding === 'string') {
    const parsed = parseProviderBindingJson(rawOrBinding);
    if (parsed.error !== null) {
      return {
        status: 'invalid_binding',
        configured: false,
        supported: false,
        summary: describeBinding(null),
        capabilities: null,
        reason: parsed.error,
      };
    }
    binding = parsed.binding;
  } else if (rawOrBinding === null || rawOrBinding === undefined) {
    binding = null;
  } else {
    try {
      binding = parseProviderBinding(rawOrBinding);
    } catch {
      return {
        status: 'invalid_binding',
        configured: false,
        supported: false,
        summary: describeBinding(null),
        capabilities: null,
        reason: 'invalid_binding',
      };
    }
  }

  if (binding === null) {
    return {
      status: 'unconfigured',
      configured: false,
      supported: false,
      summary: describeBinding(null),
      capabilities: null,
      reason: 'no_binding',
    };
  }

  const summary = describeBinding(binding);
  if (!registry.has(binding.kind)) {
    return {
      status: 'unsupported_kind',
      configured: true,
      supported: false,
      summary,
      capabilities: null,
      reason: 'unknown_kind',
    };
  }

  try {
    const provider = registry.resolve(binding);
    return {
      status: 'ready',
      configured: true,
      supported: true,
      summary,
      capabilities: provider.capabilities,
      reason: null,
    };
  } catch (error) {
    return {
      status: 'invalid_binding',
      configured: true,
      supported: false,
      summary,
      capabilities: null,
      reason: isComputePoolError(error) ? error.code : 'provider_init_failed',
    };
  }
}

// Strict resolution entry: throws redacted `ComputePoolError('PROVIDER_UNCONFIGURED', ...)` when
// no binding is set, when the binding JSON is invalid, or when `kind` has no registered factory.
export function resolvePoolProvider(
  rawOrBinding: string | ProviderBinding | null | undefined,
  registry: ComputeProviderRegistry = computeProviderRegistry,
): ComputeProvider {
  if (typeof rawOrBinding === 'string') {
    const parsed = parseProviderBindingJson(rawOrBinding);
    if (parsed.error !== null) {
      throw new ComputePoolError('PROVIDER_UNCONFIGURED', 'pool compute provider binding JSON is invalid', {
        ...describeBinding(null),
        reason: parsed.error,
      });
    }
    return registry.resolve(parsed.binding);
  }
  const binding = parseProviderBinding(rawOrBinding);
  return registry.resolve(binding);
}

export interface PoolProviderResolver {
  readonly registry: ComputeProviderRegistry;
  // Non-throwing lookup for `createComputePool({ providerFor })`: returns `null` when unconfigured,
  // malformed, or bound to an unregistered vendor kind so read/reconcile paths stay responsive.
  providerFor(poolId: string): ComputeProvider | null;
  inspect(poolId: string): PoolProviderDiagnostic;
  resolveOrThrow(poolId: string): ComputeProvider;
}

export function createPoolProviderResolver(options: {
  readonly getBindingRaw: (poolId: string) => string | null;
  readonly registry?: ComputeProviderRegistry;
}): PoolProviderResolver {
  const registry = options.registry ?? computeProviderRegistry;
  const readRaw = options.getBindingRaw;

  return {
    registry,
    providerFor(poolId) {
      const raw = readRaw(poolId);
      if (raw === null || raw === '') return null;
      const parsed = parseProviderBindingJson(raw);
      if (parsed.error !== null || parsed.binding === null) return null;
      if (!registry.has(parsed.binding.kind)) return null;
      try {
        return registry.resolve(parsed.binding);
      } catch {
        return null;
      }
    },
    inspect(poolId) {
      return inspectPoolProvider(readRaw(poolId), registry);
    },
    resolveOrThrow(poolId) {
      return resolvePoolProvider(readRaw(poolId), registry);
    },
  };
}
