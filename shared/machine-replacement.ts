export interface ReplacementDecision {
  readonly mode: 'replace' | 'retire';
  readonly old_uid: string;
  readonly target_uid: string | null;
  readonly retire_old: boolean;
  readonly project_ids: readonly string[];
  readonly source_decisions: readonly ({ project_id: string; source_id: string } &
    ({ action: 'remap'; path: string } | { action: 'remove' | 'keep' }))[];
  readonly sole_machine_decisions: readonly { project_id: string; action: 'replace' | 'keep' | 'remove' }[];
  readonly task_decisions: readonly { task_id: string; expected_revision: number; action: 'repin' | 'keep' }[];
}

export interface MachineReplacementPlan {
  readonly plan_id: string;
  readonly actor_id: string;
  readonly scope_hash: string;
  readonly decision: ReplacementDecision;
  readonly decision_hash: string;
  readonly state_fingerprint: string;
  readonly created_at: string;
  readonly expires_at: string;
}
export interface ReplacementApply {
  readonly plan_id: string;
  readonly idempotency_key: string;
}
export type ReplacementConflict = 'PLAN_DECISION_MISMATCH' | 'PLAN_EXPIRED' | 'PLAN_STALE' | 'IDEMPOTENCY_CONFLICT';

export function isReplacementApply(value: unknown): value is ReplacementApply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return Object.keys(data).length === 2 && ['plan_id','idempotency_key'].every(key =>
    Object.hasOwn(data,key) && typeof data[key] === 'string' && data[key].trim().length > 0);
}
