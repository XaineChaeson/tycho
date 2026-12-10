// How the compute pool's own records are shown over HTTP: the redacted provider diagnostic, one
// operation, and one instance. Pure shapes, kept out of `service/http.ts` so the route table stays
// a route table (the monolith keeps its ratchet) — the same reason `service/http-state.ts` exists.
//
// Nothing here decides anything: a field means exactly what the record behind it means, and a
// secret never reaches it (`PoolProviderDiagnostic` is already redacted by the factory).
import type { ComputeInstanceView, ComputeOperationRecord, ParkEligibility } from './compute-pool.ts';
import type { PoolProviderDiagnostic } from './compute-provider-factory.ts';

export const presentProviderDiagnostic = (diag: PoolProviderDiagnostic) => ({
  status: diag.status,
  configured: diag.configured,
  supported: diag.supported,
  kind: diag.summary.kind,
  has_secret: diag.summary.hasSecret,
  config_keys: [...diag.summary.configKeys],
  capabilities: diag.capabilities,
  reason: diag.reason,
});

export const presentComputeOperation = (op: ComputeOperationRecord) => ({
  id: op.id,
  pool_id: op.poolId,
  resource_uid: op.resourceUid,
  expected_revision: op.expectedRevision,
  action: op.action,
  state: op.state,
  intent_hash: op.intentHash,
  provider_op_ref: op.providerOpRef ?? null,
  reason: op.reason ?? null,
  next_at: op.nextAt ?? null,
  created_at: op.createdAt,
  updated_at: op.updatedAt,
});

export const presentComputeInstance = (view: ComputeInstanceView, parkEligibility?: ParkEligibility | null) => ({
  pool_id: view.instance.poolId,
  resource_uid: view.instance.resourceUid,
  machine_uid: view.instance.machineUid,
  state: view.instance.state,
  revision: view.instance.revision,
  last_idle_at: view.instance.lastIdleAt,
  observed_at: view.instance.observedAt,
  needs_verification: view.instance.needsVerification,
  verification_reason: view.instance.verificationReason ?? null,
  provider_configured: view.providerConfigured,
  open_operation: view.openOperation ? presentComputeOperation(view.openOperation) : null,
  ...(parkEligibility === undefined
    ? {}
    : {
        park_eligibility: parkEligibility === null
          ? null
          : {
              eligible: parkEligibility.eligible,
              blocks: [...parkEligibility.blocks],
              idle_ms: parkEligibility.idleMs,
              required_idle_ms: parkEligibility.requiredIdleMs,
            },
      }),
});
