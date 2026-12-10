// The single compute-provider registry (Wave 3A).
//
// Adding a provider costs one implementation file plus one `register()` line — the orchestration
// layer never learns a provider's name. Registration is explicit and refuses a silent overwrite;
// resolving is total: a pool with no binding, and a binding whose kind is not registered, both
// fail with `PROVIDER_UNCONFIGURED` and a `reason` in `detail` that says which.
//
// Nothing here reads, logs or copies `binding.secretRef`: the binding is handed to the factory
// that owns the credential, and every diagnostic goes through `describeBinding()`.
import {
  ComputePoolError,
  isProviderKind,
  requireProviderKind,
  type ComputeProvider,
  type ProviderBinding,
} from '../shared/compute-provider.ts';

export interface ComputeProviderFactory {
  readonly kind: string;
  // May return a cached instance; the registry holds no instance state, so a changed binding
  // takes effect on the next resolve.
  create(binding: ProviderBinding): ComputeProvider;
}

export interface ComputeProviderRegistry {
  register(factory: ComputeProviderFactory, options?: { readonly replace?: boolean }): void;
  unregister(kind: string): boolean;
  has(kind: string): boolean;
  list(): string[];
  resolve(binding: ProviderBinding | null | undefined): ComputeProvider;
}

export interface ProviderBindingSummary {
  readonly kind: string;
  readonly hasSecret: boolean;
  readonly configKeys: string[];
}

// The only shape in which a binding may reach a log, an error or the console.
export function describeBinding(binding: ProviderBinding | null | undefined): ProviderBindingSummary {
  if (!binding) return { kind: '', hasSecret: false, configKeys: [] };
  const config = binding.config && typeof binding.config === 'object' && !Array.isArray(binding.config) ? binding.config : {};
  return {
    kind: typeof binding.kind === 'string' ? binding.kind : '',
    hasSecret: binding.secretRef != null && String(binding.secretRef).length > 0,
    configKeys: Object.keys(config).sort(),
  };
}

export function createComputeProviderRegistry(): ComputeProviderRegistry {
  const factories = new Map<string, ComputeProviderFactory>();

  const resolve = (binding: ProviderBinding | null | undefined): ComputeProvider => {
    if (binding == null) {
      throw new ComputePoolError('PROVIDER_UNCONFIGURED', 'this pool has no compute provider binding', { reason: 'no_binding' });
    }
    const kind = requireProviderKind(binding.kind);
    const factory = factories.get(kind);
    if (!factory) {
      throw new ComputePoolError('PROVIDER_UNCONFIGURED', `no compute provider is registered for kind "${kind}"`, {
        ...describeBinding(binding),
        reason: 'unknown_kind',
      });
    }
    const provider = factory.create(binding);
    if (!provider || provider.kind !== kind) {
      throw new ComputePoolError('INVALID_INPUT', `the factory for kind "${kind}" did not return a provider of that kind`, {
        kind,
        reason: 'factory_kind_mismatch',
      });
    }
    return provider;
  };

  return {
    register(factory, options) {
      if (!factory || typeof factory.create !== 'function') {
        throw new ComputePoolError('INVALID_INPUT', 'a provider factory must implement create(binding)', { field: 'factory' });
      }
      const kind = requireProviderKind(factory.kind);
      if (factories.has(kind) && options?.replace !== true) {
        // A silent overwrite would make the running provider set depend on import order.
        throw new ComputePoolError('INVALID_INPUT', `compute provider kind "${kind}" is already registered`, { kind, reason: 'already_registered' });
      }
      factories.set(kind, factory);
    },
    unregister(kind) {
      return factories.delete(requireProviderKind(kind));
    },
    has(kind) {
      // A question, not a command: an unusable key is simply "not registered" instead of a throw.
      return isProviderKind(kind) && factories.has(kind);
    },
    list() {
      return [...factories.keys()].sort();
    },
    resolve,
  };
}

// The process-wide registry: one place a provider registration lands, one place resolution reads.
export const computeProviderRegistry: ComputeProviderRegistry = createComputeProviderRegistry();

// The routing of a host's own provider kinds into the one registry, so a pool bound to a kind this
// host ships with is `ready` instead of `unsupported_kind` (v1.4.0 Wave B5). A caller that
// registered its own factory for a kind first keeps it: what is already registered is the more
// specific answer, and a built-in default must never quietly take its place. Registration is
// explicit and per kind, so nothing here knows how a provider works — the factories do.
export function registerComputeProviderDefaults(
  registry: ComputeProviderRegistry,
  factories: readonly ComputeProviderFactory[],
): string[] {
  const registered: string[] = [];
  for (const factory of factories) {
    if (registry.has(factory.kind)) continue;
    registry.register(factory);
    registered.push(factory.kind);
  }
  return registered;
}
