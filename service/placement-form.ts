// The console form's own field adapters for a project's or a lead's placement (v1.4.0 Wave B4).
//
// Split-domain leaf of `service/http.ts` (scripts/check-architecture.ts `SPLIT_DOMAINS`): the
// console writes one body shape, the ledger takes another, and the conversion lives here rather
// than in the route handlers. It never runtime-imports `service/http.ts`.
import type { UpdateLeadInput } from './leads.ts';

// The optional fields a lead create or update may carry, converted once: an empty string names
// nothing, and a field the body does not have is left for the ledger to keep as it is. The
// `local_access` value is validated by the ledger's own normalizer rather than refused here: the
// console may set `readonly` or the owner's `controller` grant.
export function leadFields(body: Record<string, unknown>): UpdateLeadInput {
  return {
    ...(typeof body.placement_mode === 'string' ? { placement_mode: body.placement_mode as 'host' | 'machine' } : {}),
    ...(Array.isArray(body.placement_machines) ? { placement_machines: body.placement_machines as string[] } : {}),
    ...(typeof body.offline_policy === 'string' ? { offline_policy: body.offline_policy as 'queue' | 'fallback_host' } : {}),
    ...(body.local_access !== undefined ? { local_access: body.local_access as 'readonly' | 'controller' } : {}),
    ...(body.router_account !== undefined ? { router_account: body.router_account === null || body.router_account === '' ? null : String(body.router_account) } : {}),
    ...(body.router_tier !== undefined ? { router_tier: body.router_tier === null || body.router_tier === '' ? null : String(body.router_tier) } : {}),
    ...(body.default_source_id !== undefined ? { default_source_id: body.default_source_id === null || body.default_source_id === '' ? null : String(body.default_source_id) } : {}),
    ...(body.default_machine_id !== undefined ? { default_machine_id: body.default_machine_id === null || body.default_machine_id === '' ? null : String(body.default_machine_id) } : {}),
    ...(body.default_pool_id !== undefined ? { default_pool_id: body.default_pool_id === null || body.default_pool_id === '' ? null : String(body.default_pool_id) } : {}),
    ...(Array.isArray(body.wiki_prefixes) ? { wiki_prefixes: body.wiki_prefixes as string[] } : {}),
    ...(body.grants_override !== undefined ? { grants_override: body.grants_override === null ? null : (body.grants_override as string[]) } : {}),
    ...(body.dormant_after_days !== undefined ? { dormant_after_days: body.dormant_after_days === null || body.dormant_after_days === '' ? null : Number(body.dormant_after_days) } : {}),
    ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
  };
}

// The placement fields a project's own body may carry. A field the body does not carry is absent,
// so the ledger keeps what it had; an empty result means "nothing to change".
export function projectPlacementPatch(body: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(body.placement_mode !== undefined ? { placement_mode: body.placement_mode } : {}),
    ...(body.placement_machines !== undefined ? { placement_machines: body.placement_machines } : {}),
    ...(body.offline_policy !== undefined ? { offline_policy: body.offline_policy } : {}),
    ...(body.local_access !== undefined ? { local_access: body.local_access } : {}),
  };
}
