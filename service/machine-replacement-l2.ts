// L2 proposal binding & verification helpers for permanent-machine replacement.
// Binds `project.machines.update` proposals strictly to (plan_id, actor_id, scope_hash,
// decision_hash, state_fingerprint, project_id, after_machines) and enforces L2 approval rules.
import { createHash } from 'node:crypto';
import type { ConfigProposalRecord } from '../shared/config-parity.ts';
import type { MachineScopeHandoffItem, PlacementHandoffItem } from '../shared/machine-replacement.ts';
import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { Ctx } from './ledger.ts';
import { dedupeStrings, hasAnyMatch, parseStringList, type LeadScanRow, type ProjectScanRow } from './machine-replacement-scan.ts';

export const REPLACEMENT_PROPOSAL_PREFIX = 'mrp:';

export interface DesktopClientRetirementPort {
  readonly revokeMachineBindings: (machineUid: string, ctx: Ctx, db?: Db) => { readonly revoked_install_ids: readonly string[] };
}

export function replacementProposalIdempotencyKey(input: {
  planId: string;
  actorId: string;
  scopeHash: string;
  decisionHash: string;
  stateFingerprint: string;
  projectId: string;
  afterMachines: readonly string[];
}): string {
  const digest = createHash('sha256')
    .update(JSON.stringify({
      action: 'project.machines.update',
      actor_id: input.actorId,
      scope_hash: input.scopeHash,
      plan_id: input.planId,
      decision_hash: input.decisionHash,
      state_fingerprint: input.stateFingerprint,
      project_id: input.projectId,
      after_machines: [...input.afterMachines],
    }))
    .digest('hex')
    .slice(0, 32);
  return `${REPLACEMENT_PROPOSAL_PREFIX}${input.planId}:${digest}`;
}

export function extractReplacementPlanId(idempotencyKey: string | null | undefined): string | null {
  if (!idempotencyKey || !idempotencyKey.startsWith(REPLACEMENT_PROPOSAL_PREFIX)) return null;
  const rest = idempotencyKey.slice(REPLACEMENT_PROPOSAL_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  return rest.slice(0, sep);
}

export function buildMachineScopeHandoff(input: {
  project: ProjectScanRow;
  mList: readonly string[];
  oldUid: string;
  targetUid: string | null;
  liveUids: ReadonlySet<string>;
  isSoleMachine: boolean;
  machinesAction: 'replace' | 'remove' | 'widen_all';
}): MachineScopeHandoffItem {
  const afterMachines = input.machinesAction === 'widen_all'
    ? []
    : input.machinesAction === 'replace' && input.targetUid
      ? dedupeStrings(input.mList.map((u) => (u === input.oldUid ? input.targetUid! : u)).filter((u) => input.liveUids.has(u)))
      : input.mList.filter((u) => u !== input.oldUid && input.liveUids.has(u));
  return {
    project_id: input.project.id,
    project_name: input.project.name,
    machines_action: input.machinesAction,
    is_sole_machine: input.isSoleMachine,
    widens_all: input.machinesAction === 'widen_all',
    before_machines: [...input.mList],
    after_machines: afterMachines,
    required_action: 'project.machines.update',
    required_risk_level: 'L2',
    proposal_id: null,
    proposal_status: 'none',
  };
}

export function collectProjectPlacementHandoffs(input: {
  project: ProjectScanRow;
  projectLeads: readonly LeadScanRow[];
  oldMatchSet: ReadonlySet<string>;
  oldMachineId: string | null;
  safePlacementMode: (raw: string) => 'host' | 'machine';
  safeLocalAccess: (raw: string) => 'readonly' | 'controller';
}): PlacementHandoffItem[] {
  const out: PlacementHandoffItem[] = [];
  for (const lead of input.projectLeads) {
    const leadPlacementList = parseStringList(lead.placement_machines_json);
    const inLeadPlacement = hasAnyMatch(leadPlacementList, input.oldMatchSet);
    const isDefaultMachine = Boolean(input.oldMachineId && lead.default_machine_id === input.oldMachineId);
    if (!inLeadPlacement && !isDefaultMachine) continue;
    const otherCandidates = leadPlacementList.filter((ref) => !input.oldMatchSet.has(ref));
    out.push({
      scope_kind: 'lead',
      project_id: input.project.id,
      project_name: input.project.name,
      lead_id: lead.id,
      lead_name: lead.name,
      placement_mode: input.safePlacementMode(lead.placement_mode),
      local_access: input.safeLocalAccess(lead.local_access),
      is_sole_candidate: inLeadPlacement && otherCandidates.length === 0,
      is_default_machine: isDefaultMachine,
      required_action: 'agent.placement.set',
      required_risk_level: 'L2',
    });
  }
  const projectPlacementList = parseStringList(input.project.placement_machines_json);
  if (hasAnyMatch(projectPlacementList, input.oldMatchSet)) {
    const otherCandidates = projectPlacementList.filter((ref) => !input.oldMatchSet.has(ref));
    out.push({
      scope_kind: 'project',
      project_id: input.project.id,
      project_name: input.project.name,
      lead_id: null,
      lead_name: null,
      placement_mode: input.safePlacementMode(input.project.placement_mode),
      local_access: input.safeLocalAccess(input.project.local_access),
      is_sole_candidate: otherCandidates.length === 0,
      is_default_machine: false,
      required_action: 'agent.placement.set',
      required_risk_level: 'L2',
    });
  }
  return out;
}

export function verifyReplacementStagedProposal(input: {
  proposal: Pick<ConfigProposalRecord, 'id' | 'action_id' | 'project_id' | 'proposer' | 'idempotency_key' | 'input'>;
  actorId: string;
  scopeHash: string;
  nowMs?: number;
  loadPlan: (planId: string) => {
    plan_id: string;
    actor_id: string;
    scope_hash: string;
    decision_hash: string;
    state_fingerprint: string;
    expires_at: string;
    committed_at: string | null;
  } | undefined;
}): { ok: true; planId: string } | { ok: false; status: 403 | 409; code: string; message: string } {
  const planId = extractReplacementPlanId(input.proposal.idempotency_key);
  if (!planId) return { ok: true, planId: '' };

  if (input.proposal.action_id !== 'project.machines.update' || !input.proposal.project_id) {
    return { ok: false, status: 409, code: 'PLAN_DECISION_MISMATCH', message: '该接替范围提案与 project.machines.update 项目绑定不一致' };
  }
  if (input.proposal.proposer !== input.actorId) {
    return { ok: false, status: 403, code: 'PLAN_DECISION_MISMATCH', message: '只有发起该接替预览的同一主人会话可以批准此 L2 范围提案' };
  }
  const plan = input.loadPlan(planId);
  if (!plan) {
    return { ok: false, status: 409, code: 'PLAN_EXPIRED', message: '关联的接替预览计划不存在或已过期，请重新预览' };
  }
  if (plan.actor_id !== input.actorId || plan.scope_hash !== input.scopeHash) {
    return { ok: false, status: 403, code: 'PLAN_DECISION_MISMATCH', message: '关联的接替预览计划归属于其他会话或作用域，拒绝批准' };
  }
  if (plan.committed_at !== null) {
    return { ok: false, status: 409, code: 'PLAN_STALE', message: '关联的接替计划已提交，禁止重复批准旧提案' };
  }
  if (Date.parse(plan.expires_at) <= (input.nowMs ?? Date.now())) {
    return { ok: false, status: 409, code: 'PLAN_EXPIRED', message: '关联的接替预览计划已超过有效期，请重新预览' };
  }
  const machines = Array.isArray(input.proposal.input?.machines)
    ? (input.proposal.input.machines as unknown[]).filter((m): m is string => typeof m === 'string')
    : null;
  if (!machines) {
    throw new InputError('接替范围提案缺少有效的 machines 清单');
  }
  const expectedKey = replacementProposalIdempotencyKey({
    planId: plan.plan_id,
    actorId: plan.actor_id,
    scopeHash: plan.scope_hash,
    decisionHash: plan.decision_hash,
    stateFingerprint: plan.state_fingerprint,
    projectId: input.proposal.project_id,
    afterMachines: machines,
  });
  if (expectedKey !== input.proposal.idempotency_key) {
    return { ok: false, status: 409, code: 'PLAN_DECISION_MISMATCH', message: '提案参数与已签发接替计划不一致，请重新预览' };
  }
  return { ok: true, planId };
}
