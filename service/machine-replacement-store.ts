// Transactional v72 store for permanent-machine replacement and stale-registration cleanup.
// Persists preview plans in SQLite `machine_replacement_plan` (bound to actor_id, scope_hash,
// decision_hash, state_fingerprint, expires_at, and unique idempotency_key), enforces strict
// `{ plan_id, idempotency_key }` apply, updates `task.machine_uid` + `task.machine_id` only for
// verified UID pins, and never writes placement/controller, task.login_id, or desktop_client.
import { createHash } from 'node:crypto';
import { machineConfig } from '../runner/snapshot.ts';
import { machineLoginName } from '../shared/logins.ts';
import type {
  MachineReplacementApplyRequest,
  MachineReplacementApplyResult,
  MachineReplacementMode,
  MachineReplacementPlan,
  MachineReplacementPreview,
  MachineReplacementPreviewRequest,
  MachineReplacementProjectResult,
  ReplacementDecision,
  SoleMachineAction,
  SourceReplacementDecision,
} from '../shared/machine-replacement.ts';
import type { Source, TaskSource } from '../shared/sources.ts';
import { nowIso, writeChange, type Ctx, type Db } from './db.ts';
import { ConfigConflict, InputError } from './errors.ts';
import { ulid } from './ids.ts';
import type { MachineRecord } from './ledger.ts';
import {
  buildReplacementPlan,
  PLAN_TTL_MS,
  type BuiltReplacementPlan,
  type LiveMachineObservation,
  type VerifiedPathEntry,
} from './machine-replacement-plan.ts';
import {
  desktopBindingsFor,
  loadLeads,
  loadProjects,
  parseSourcesSafe,
  parseStringList,
  scanMachineReferences,
  scanStaleRegistrations,
  type UnfinishedTaskScanRow,
} from './machine-replacement-scan.ts';
import type { DesktopClientRetirementPort } from './machine-replacement-l2.ts';

export type { LiveMachineObservation, VerifiedPathEntry };

export class MachineReplacementConflictError extends ConfigConflict {
  readonly code:
    | 'PLAN_STALE'
    | 'PLAN_EXPIRED'
    | 'PLAN_DECISION_MISMATCH'
    | 'IDEMPOTENCY_CONFLICT'
    | 'PLACEMENT_REQUIRES_L2'
    | 'MACHINE_SCOPE_REQUIRES_L2'
    | 'DESKTOP_REVOKE_UNAVAILABLE'
    | 'STALE_DESKTOP_CLEANUP_REQUIRED'
    | 'DESKTOP_REVOKE_INCOMPLETE';

  constructor(
    code: MachineReplacementConflictError['code'],
    message: string,
  ) {
    super();
    this.message = message;
    this.code = code;
  }
}

export function replacementScopeHash(scope: { surface?: string; role?: string } = {}): string {
  return createHash('sha256')
    .update(JSON.stringify({ role: scope.role ?? 'owner', surface: scope.surface ?? 'local' }))
    .digest('hex');
}

export const DEFAULT_REPLACEMENT_SCOPE_HASH = replacementScopeHash();

interface StoredConfirmations {
  readonly confirm_l2_changes: boolean;
  readonly acknowledge_offline_output_risk: boolean;
  readonly confirm_widen_projects: readonly string[];
  readonly confirm_default_changes: readonly string[];
}

interface StoredDecisionPayload extends ReplacementDecision {
  readonly repin_unfinished_tasks?: boolean;
  readonly request_project_ids?: readonly string[] | null;
  readonly sole_machine_modes?: readonly { project_id: string; action: SoleMachineAction }[];
  readonly confirmations?: StoredConfirmations;
}

interface PlanTableRow {
  plan_id: string;
  actor_id: string;
  scope_hash: string;
  decision_json: string;
  decision_hash: string;
  state_fingerprint: string;
  created_at: string;
  expires_at: string;
  idempotency_key: string | null;
  result_json: string | null;
  committed_at: string | null;
}

export interface MachineReplacementStoreDeps {
  readonly write: <T>(fn: () => T) => T;
  readonly listMachines: () => MachineRecord[];
  readonly roundsOn: (machineId: string) => { active: number; unread: number };
  readonly scrubDispatchOrders: (removedIds: ReadonlySet<string>) => void;
  readonly pruneMachineSkillBindings: (machineId: string) => void;
}

function buildStoredDecision(
  built: BuiltReplacementPlan,
  request: MachineReplacementPreviewRequest,
): StoredDecisionPayload {
  const { preview, taskRows } = built;
  const sourceDecisions: ReplacementDecision['source_decisions'][number][] = [];
  const soleDecisions: ReplacementDecision['sole_machine_decisions'][number][] = [];
  const soleModes: { project_id: string; action: SoleMachineAction }[] = [];
  const taskDecisions: ReplacementDecision['task_decisions'][number][] = [];

  for (const project of [...preview.projects].sort((a, b) => a.project_id.localeCompare(b.project_id))) {
    for (const src of project.folder_sources) {
      if (src.action === 'remap') {
        sourceDecisions.push({ project_id: project.project_id, source_id: src.source_id, action: 'remap', path: src.mapped_path });
      } else {
        sourceDecisions.push({ project_id: project.project_id, source_id: src.source_id, action: src.action });
      }
    }
    if (project.is_sole_machine) {
      const mappedAction: 'replace' | 'keep' | 'remove' =
        project.machines_action === 'replace' ? 'replace'
          : project.machines_action === 'widen_all' ? 'remove'
            : 'keep';
      soleDecisions.push({ project_id: project.project_id, action: mappedAction });
      if (project.machines_action === 'keep_restricted' || project.machines_action === 'widen_all') {
        soleModes.push({ project_id: project.project_id, action: project.machines_action });
      }
    }
    for (const task of [...project.unfinished_tasks].sort((a, b) => a.task_id.localeCompare(b.task_id))) {
      const row = taskRows.get(task.task_id);
      if (!row) continue;
      taskDecisions.push({
        task_id: task.task_id,
        expected_revision: row.revision,
        action: task.action === 'repin' ? 'repin' : 'keep',
      });
    }
  }

  return {
    mode: preview.mode,
    old_uid: preview.old_registration.uid,
    target_uid: preview.target_machine?.uid ?? null,
    retire_old: preview.retire_old,
    project_ids: preview.projects.filter((p) => p.selected).map((p) => p.project_id).sort(),
    source_decisions: sourceDecisions,
    sole_machine_decisions: soleDecisions,
    task_decisions: taskDecisions,
    repin_unfinished_tasks: preview.repin_unfinished_tasks,
    request_project_ids: Array.isArray(request.project_ids) ? [...new Set(request.project_ids)].sort() : null,
    sole_machine_modes: soleModes,
    confirmations: {
      confirm_l2_changes: request.confirm_l2_changes === true,
      acknowledge_offline_output_risk: request.acknowledge_offline_output_risk === true,
      confirm_widen_projects: [...new Set((request.confirm_widen_projects ?? []).map((id) => id.trim()).filter(Boolean))].sort(),
      confirm_default_changes: [...new Set((request.confirm_default_changes ?? []).map((id) => id.trim()).filter(Boolean))].sort(),
    },
  };
}

function requestFromStoredDecision(stored: StoredDecisionPayload): MachineReplacementPreviewRequest {
  const sourceDecisions: SourceReplacementDecision[] = stored.source_decisions.map((item) => (
    item.action === 'remap'
      ? { project_id: item.project_id, source_id: item.source_id, action: 'remap', path: item.path }
      : { project_id: item.project_id, source_id: item.source_id, action: item.action }
  ));
  const soleDecisions = stored.sole_machine_modes && stored.sole_machine_modes.length > 0
    ? stored.sole_machine_modes.map((item) => ({ project_id: item.project_id, action: item.action }))
    : stored.sole_machine_decisions
      .filter((item) => item.action === 'keep' || item.action === 'remove')
      .map((item) => ({
        project_id: item.project_id,
        action: (item.action === 'remove' ? 'widen_all' : 'keep_restricted') as SoleMachineAction,
      }));
  return {
    old_uid: stored.old_uid,
    mode: stored.mode,
    target_uid: stored.target_uid,
    retire_old: stored.retire_old,
    repin_unfinished_tasks: stored.repin_unfinished_tasks,
    ...(stored.request_project_ids ? { project_ids: [...stored.request_project_ids] } : {}),
    ...(sourceDecisions.length > 0 ? { source_decisions: sourceDecisions } : {}),
    ...(soleDecisions.length > 0 ? { sole_machine_decisions: soleDecisions } : {}),
    confirm_l2_changes: stored.confirmations?.confirm_l2_changes === true,
    acknowledge_offline_output_risk: stored.confirmations?.acknowledge_offline_output_risk === true,
    confirm_widen_projects: [...(stored.confirmations?.confirm_widen_projects ?? [])],
    confirm_default_changes: [...(stored.confirmations?.confirm_default_changes ?? [])],
  };
}

// Updates task source / machine pin atomically with CAS on revision.
// Never backfills a NULL legacy `task.machine_uid` by name and never clears `task.login_id`.
function repinTaskMachine(
  db: Db,
  task: UnfinishedTaskScanRow,
  next: {
    sourceJson: string | null;
    machineId: string | null;
    machineUid: string | null;
    preferMachineId: string | null;
  },
  meta: { mode: MachineReplacementMode; oldUid: string; targetUid: string | null },
  ctx: Ctx,
): boolean {
  if (
    next.sourceJson === task.source_json
    && next.machineId === task.machine_id
    && next.machineUid === (task.machine_uid ?? null)
    && next.preferMachineId === task.prefer_machine_id
  ) {
    return false;
  }
  // Hard invariant: never turn an unverified (machine_uid IS NULL) or foreign task pin into targetUid.
  if (next.machineUid !== (task.machine_uid ?? null) && task.machine_uid !== meta.oldUid) {
    throw new InputError(`任务「${task.title}」的机器登记未核实，禁止自动改派 machine_uid`);
  }
  db.run(
    'UPDATE task SET source_json = ?, machine_id = ?, machine_uid = ?, prefer_machine_id = ?, revision = ? WHERE id = ? AND revision = ?',
    next.sourceJson, next.machineId, next.machineUid, next.preferMachineId, task.revision + 1, task.id, task.revision,
  );
  if ((db.get<{ n: number }>('SELECT changes() AS n')?.n ?? 0) !== 1) {
    throw new MachineReplacementConflictError('PLAN_STALE', `任务「${task.title}」在预览后已发生变化，请重新预览`);
  }
  writeChange(db, 'task.source_machine', ctx, { taskId: task.id }, {
    mode: meta.mode,
    old_uid: meta.oldUid,
    target_uid: meta.targetUid,
    revision: task.revision + 1,
    ...(next.machineId !== task.machine_id ? { machine_id: { from: task.machine_id, to: next.machineId } } : {}),
    ...(next.machineUid !== (task.machine_uid ?? null) ? { machine_uid: { from: task.machine_uid ?? null, to: next.machineUid } } : {}),
    ...(next.preferMachineId !== task.prefer_machine_id ? { prefer_machine_id: { from: task.prefer_machine_id, to: next.preferMachineId } } : {}),
    ...(next.sourceJson !== task.source_json ? { source_updated: true } : {}),
  });
  return true;
}

export function replacementStore(db: Db, deps?: MachineReplacementStoreDeps) {
  function requireDeps(): MachineReplacementStoreDeps {
    if (!deps) throw new Error('replacementStore requires ledger dependencies for write operations');
    return deps;
  }

  function get(actorId: string, scopeHash: string, planId: string): MachineReplacementPlan | undefined {
    const row = db.get<Omit<MachineReplacementPlan, 'decision'> & { decision_json: string }>(
      `SELECT plan_id, actor_id, scope_hash, decision_json, decision_hash, state_fingerprint, created_at, expires_at
       FROM machine_replacement_plan WHERE actor_id = ? AND scope_hash = ? AND plan_id = ?`,
      actorId, scopeHash, planId,
    );
    if (!row) return undefined;
    const { decision_json, ...rest } = row;
    return { ...rest, decision: JSON.parse(decision_json) as ReplacementDecision };
  }

  function getPlanRow(planId: string): PlanTableRow | undefined {
    return db.get<PlanTableRow>(
      `SELECT plan_id, actor_id, scope_hash, decision_json, decision_hash, state_fingerprint,
              created_at, expires_at, idempotency_key, result_json, committed_at
       FROM machine_replacement_plan WHERE plan_id = ?`,
      planId,
    );
  }

  function findReplay(
    idempotencyKey: string,
    planId: string,
    actorId: string,
    scopeHash = DEFAULT_REPLACEMENT_SCOPE_HASH,
  ): MachineReplacementApplyResult | null {
    const key = idempotencyKey.trim();
    if (!key) return null;
    const row = db.get<Pick<PlanTableRow, 'plan_id' | 'actor_id' | 'scope_hash' | 'result_json' | 'committed_at'>>(
      `SELECT plan_id, actor_id, scope_hash, result_json, committed_at
       FROM machine_replacement_plan WHERE idempotency_key = ?`,
      key,
    );
    if (!row) return null;
    if (row.actor_id === actorId && row.scope_hash === scopeHash && row.plan_id === planId && row.result_json) {
      const parsed = JSON.parse(row.result_json) as MachineReplacementApplyResult;
      return { ...parsed, idempotent_replay: true };
    }
    throw new MachineReplacementConflictError(
      'IDEMPOTENCY_CONFLICT',
      '同一个幂等键不能用于不同的接替计划或操作人，请重新预览并生成新的请求',
    );
  }

  function getPlanMeta(planId: string) {
    const row = getPlanRow(planId);
    if (!row) return undefined;
    return {
      plan_id: row.plan_id,
      actor_id: row.actor_id,
      scope_hash: row.scope_hash,
      decision_hash: row.decision_hash,
      state_fingerprint: row.state_fingerprint,
      expires_at: row.expires_at,
      committed_at: row.committed_at,
    };
  }

  function hasAttestationFlags(request: MachineReplacementPreviewRequest): boolean {
    return request.confirm_l2_changes === true
      || request.acknowledge_offline_output_risk === true
      || (request.confirm_widen_projects?.length ?? 0) > 0
      || (request.confirm_default_changes?.length ?? 0) > 0
      || request.stage_machine_scope_proposals === true;
  }

  function previewPlan(
    request: MachineReplacementPreviewRequest,
    observe: (machine: MachineRecord) => LiveMachineObservation,
    verifiedPaths: ReadonlyMap<string, VerifiedPathEntry>,
    actor = 'console',
    persistPlan = true,
    scopeHash = DEFAULT_REPLACEMENT_SCOPE_HASH,
    opts: { canRevokeDesktopBindings?: boolean } = {},
  ): MachineReplacementPreview {
    const d = requireDeps();
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const attesting = hasAttestationFlags(request);

    if (attesting) {
      const expPlanId = request.expected_plan_id?.trim() ?? '';
      const expDecisionHash = request.expected_decision_hash?.trim() ?? '';
      const expStateFingerprint = request.expected_state_fingerprint?.trim() ?? '';
      if (!expPlanId || !expDecisionHash || !expStateFingerprint) {
        throw new InputError('确认或发起 L2 范围审批必须提供服务端已签发的 expected_plan_id、expected_decision_hash 与 expected_state_fingerprint');
      }
      const base = getPlanRow(expPlanId);
      if (!base) {
        throw new MachineReplacementConflictError('PLAN_EXPIRED', '引用的预览计划不存在或已过期，请重新预览');
      }
      if (base.actor_id !== actor || base.scope_hash !== scopeHash) {
        throw new MachineReplacementConflictError('PLAN_DECISION_MISMATCH', '引用的预览计划归属于其他会话或作用域，请重新预览');
      }
      if (base.committed_at !== null) {
        throw new MachineReplacementConflictError('PLAN_STALE', '引用的预览计划已提交，请重新预览');
      }
      if (Date.parse(base.expires_at) <= nowMs) {
        throw new MachineReplacementConflictError('PLAN_EXPIRED', '引用的预览计划已超过有效期，请重新预览');
      }
      if (base.decision_hash !== expDecisionHash) {
        throw new MachineReplacementConflictError('PLAN_DECISION_MISMATCH', '提交确认的决策摘要与已签发预览不一致，请重新预览');
      }
      if (base.state_fingerprint !== expStateFingerprint) {
        throw new MachineReplacementConflictError('PLAN_STALE', '引用的预览状态指纹不一致，请重新核对预览');
      }
    }

    const stagingOnly = request.stage_machine_scope_proposals === true;
    const planId = stagingOnly
      ? request.expected_plan_id!.trim()
      : (persistPlan ? `mrp_${ulid()}` : undefined);
    const built = buildReplacementPlan(db, d, request, observe, verifiedPaths, actor, {
      planId,
      nowMs,
      canRevokeDesktopBindings: opts.canRevokeDesktopBindings,
    });

    if (request.expected_decision_hash && built.preview.decision_hash !== request.expected_decision_hash) {
      throw new MachineReplacementConflictError('PLAN_DECISION_MISMATCH', '提交确认的决策与已核对预览不一致，请重新预览');
    }
    if (request.expected_state_fingerprint && built.preview.state_fingerprint !== request.expected_state_fingerprint) {
      throw new MachineReplacementConflictError('PLAN_STALE', '机器、项目、放置或任务状态在预览后发生了变化，请重新核对预览后再确认');
    }

    if (persistPlan && !stagingOnly) {
      const storedDecision = buildStoredDecision(built, request);
      const decisionJson = JSON.stringify(storedDecision);
      d.write(() => {
        db.run(
          'DELETE FROM machine_replacement_plan WHERE committed_at IS NULL AND expires_at < ?',
          createdAt,
        );
        db.run(
          `INSERT INTO machine_replacement_plan
             (plan_id, actor_id, scope_hash, decision_json, decision_hash, state_fingerprint, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          built.preview.plan_id,
          actor,
          scopeHash,
          decisionJson,
          built.preview.decision_hash,
          built.preview.state_fingerprint,
          createdAt,
          built.preview.expires_at,
        );
      });
    }
    return built.preview;
  }

  function applyPlan(
    applyReq: MachineReplacementApplyRequest,
    observe: (machine: MachineRecord) => LiveMachineObservation,
    verifiedPaths: ReadonlyMap<string, VerifiedPathEntry>,
    ctx: Ctx,
    scopeHash = DEFAULT_REPLACEMENT_SCOPE_HASH,
    opts: { revokeDesktopBindings?: DesktopClientRetirementPort['revokeMachineBindings'] } = {},
  ): { result: MachineReplacementApplyResult; routerChanged: boolean } {
    const d = requireDeps();
    const planId = applyReq.plan_id.trim();
    const idempotencyKey = applyReq.idempotency_key.trim();
    if (!planId || !idempotencyKey) {
      throw new InputError('缺少必填的 plan_id 或 idempotency_key');
    }

    let routerChanged = false;
    const result = d.write((): MachineReplacementApplyResult => {
      const replay = findReplay(idempotencyKey, planId, ctx.actor, scopeHash);
      if (replay) return replay;

      const row = getPlanRow(planId);
      if (!row) {
        throw new MachineReplacementConflictError('PLAN_EXPIRED', '预览计划不存在或已过期，请重新核对预览后再提交');
      }
      if (row.actor_id !== ctx.actor || row.scope_hash !== scopeHash) {
        throw new MachineReplacementConflictError('PLAN_DECISION_MISMATCH', '预览计划与当前会话或操作作用域不匹配，请重新预览');
      }
      if (row.committed_at !== null) {
        throw new MachineReplacementConflictError('PLAN_STALE', '该预览计划已提交执行，请重新预览');
      }
      const nowMs = Date.now();
      if (Date.parse(row.expires_at) <= nowMs) {
        throw new MachineReplacementConflictError('PLAN_EXPIRED', '预览已超过有效期，请重新核对预览后再提交');
      }

      const stored = JSON.parse(row.decision_json) as StoredDecisionPayload;
      const reconstructed = requestFromStoredDecision(stored);
      const built = buildReplacementPlan(db, d, reconstructed, observe, verifiedPaths, ctx.actor, {
        planId,
        nowMs,
        canRevokeDesktopBindings: Boolean(opts.revokeDesktopBindings),
      });
      const { preview, oldMachine, targetMachine, oldLoginIds, projectRows, taskRows } = built;

      if (preview.state_fingerprint !== row.state_fingerprint) {
        throw new MachineReplacementConflictError('PLAN_STALE', '机器、项目、放置或任务状态在预览后发生了变化，请重新核对预览后再确认');
      }
      if (preview.decision_hash !== row.decision_hash) {
        throw new MachineReplacementConflictError('PLAN_DECISION_MISMATCH', '提交决策与预览计划不一致，请重新预览');
      }

      // Hard L2 & security boundaries: checked before ANY mutation.
      const scopeBlocker = preview.blockers.find((b) => b.code === 'machine_scope_requires_l2');
      if (scopeBlocker) {
        throw new MachineReplacementConflictError('MACHINE_SCOPE_REQUIRES_L2', scopeBlocker.message);
      }
      const placementBlocker = preview.blockers.find((b) => b.code === 'placement_requires_l2');
      if (placementBlocker) {
        throw new MachineReplacementConflictError('PLACEMENT_REQUIRES_L2', placementBlocker.message);
      }
      const staleDesktopBlocker = preview.blockers.find((b) => b.code === 'stale_desktop_client_requires_cleanup');
      if (staleDesktopBlocker) {
        throw new MachineReplacementConflictError('STALE_DESKTOP_CLEANUP_REQUIRED', staleDesktopBlocker.message);
      }
      const desktopBlocker = preview.blockers.find((b) => b.code === 'desktop_client_revoke_unavailable');
      if (desktopBlocker) {
        throw new MachineReplacementConflictError('DESKTOP_REVOKE_UNAVAILABLE', desktopBlocker.message);
      }
      if (preview.blockers.length > 0) {
        throw new InputError(preview.blockers[0]!.message);
      }

      // Enforce all explicit owner confirmations recorded in the attested plan.
      const conf = stored.confirmations;
      if (preview.requires_l2_confirm && conf?.confirm_l2_changes !== true) {
        throw new InputError('本次操作会变更目录来源、未完成任务、撤销旧登记桌面端绑定或清理旧机登录引用，请先完成确认后再提交');
      }
      if (preview.requires_offline_output_ack && conf?.acknowledge_offline_output_risk !== true) {
        throw new InputError('旧设备当前离线，请先勾选确认知晓离线输出风险后再退役');
      }
      if (preview.default_source_changes.length > 0) {
        const confirmedDef = new Set(conf?.confirm_default_changes ?? []);
        const missing = preview.default_source_changes.filter((c) => !confirmedDef.has(c.project_id));
        if (missing.length > 0) {
          throw new InputError(`以下项目的默认代码来源将发生变化，请先显式确认：${missing.map((c) => c.project_name).join('、')}`);
        }
      }

      // Verify task expected revisions against the persisted plan before writing.
      for (const td of stored.task_decisions) {
        if (td.action !== 'repin') continue;
        const current = taskRows.get(td.task_id);
        if (!current || current.revision !== td.expected_revision) {
          throw new MachineReplacementConflictError('PLAN_STALE', '未完成任务在预览后已更新，请重新预览');
        }
      }

      const updatedProjects: MachineReplacementProjectResult[] = [];
      const oldUid = preview.old_registration.uid;

      for (const pImpact of preview.projects) {
        if (!pImpact.selected) continue;
        const rowProj = projectRows.get(pImpact.project_id);
        if (!rowProj) continue;

        // Hard L2 invariant: NEVER mutate `project.machines_json` here; all machine-scope
        // mutations must go through independent L2 `project.machines.update` approvals first.
        let sourcesUpdated = false;
        let tasksUpdated = 0;

        const currentSources = parseSourcesSafe(rowProj.sources_json);
        const sourceById = new Map(pImpact.folder_sources.map((f) => [f.source_id, f]));
        const nextSources: Source[] = [];
        const remappedById = new Map<string, Extract<Source, { kind: 'folder' }>>();
        for (const source of currentSources) {
          const decision = sourceById.get(source.id);
          if (!decision || source.kind !== 'folder') {
            nextSources.push(source);
            continue;
          }
          if (decision.action === 'remove') {
            sourcesUpdated = true;
            continue;
          }
          if (decision.action === 'remap' && targetMachine) {
            const remapped: Extract<Source, { kind: 'folder' }> = {
              ...source,
              machine_uid: targetMachine.uid,
              path: decision.mapped_path,
            };
            nextSources.push(remapped);
            remappedById.set(source.id, remapped);
            if (remapped.machine_uid !== source.machine_uid || remapped.path !== source.path) {
              sourcesUpdated = true;
            }
          } else {
            nextSources.push(source);
          }
        }
        if (sourcesUpdated) {
          db.run('UPDATE project SET sources_json = ? WHERE id = ?', JSON.stringify(nextSources), rowProj.id);
          writeChange(db, 'project.update', ctx, {}, {
            project_id: rowProj.id,
            machine_replacement: { mode: preview.mode, old_uid: oldUid, target_uid: targetMachine?.uid ?? null },
            sources_count: { from: currentSources.length, to: nextSources.length },
          });
          routerChanged = true;
        }

        // Hard R-02 invariant: NEVER modify project/lead placement_machines_json, placement_mode,
        // local_access, or default_machine_id here. Placement changes MUST go through L2 agent.placement.set.

        for (const tImpact of pImpact.unfinished_tasks) {
          if (tImpact.action !== 'repin' || !targetMachine) continue;
          const task = taskRows.get(tImpact.task_id);
          if (!task) continue;
          let nextSourceJson = task.source_json;
          if (tImpact.pinned_to_old_source_id) {
            const remapped = remappedById.get(tImpact.pinned_to_old_source_id);
            if (remapped) {
              const pinned: TaskSource = { source_id: remapped.id, pinned: remapped };
              nextSourceJson = JSON.stringify(pinned);
            }
          }
          const nextMachineId = tImpact.pinned_to_old_machine ? targetMachine.id : task.machine_id;
          const nextMachineUid = tImpact.pinned_to_old_machine ? targetMachine.uid : (task.machine_uid ?? null);
          const nextPreferId = tImpact.prefers_old_machine ? targetMachine.id : task.prefer_machine_id;
          if (repinTaskMachine(
            db,
            task,
            {
              sourceJson: nextSourceJson,
              machineId: nextMachineId,
              machineUid: nextMachineUid,
              preferMachineId: nextPreferId,
            },
            { mode: preview.mode, oldUid, targetUid: targetMachine.uid },
            ctx,
          )) {
            tasksUpdated += 1;
          }
        }

        if (sourcesUpdated || tasksUpdated > 0) {
          updatedProjects.push({
            project_id: rowProj.id,
            project_name: rowProj.name,
            machines_updated: false,
            sources_updated: sourcesUpdated,
            placement_updated: false,
            leads_updated: 0,
            tasks_updated: tasksUpdated,
          });
        }
      }

      let retiredOld = false;
      let clearedRouterBindings = 0;
      let revokedDesktopIds: readonly string[] = [];

      const clearDanglingRouterBindings = (machineLabel: string) => {
        if (oldLoginIds.size === 0) return;
        for (const project of loadProjects(db)) {
          if (project.router_account && oldLoginIds.has(project.router_account)) {
            db.run('UPDATE project SET router_account = NULL, router_tier = NULL WHERE id = ?', project.id);
            writeChange(db, 'project.update', ctx, {}, {
              project_id: project.id,
              machine_deleted: machineLabel,
              router_account: { from: project.router_account, to: null },
              reason: '旧设备退役，清空悬空的旧机本机登录总控绑定',
            });
            clearedRouterBindings += 1;
            routerChanged = true;
          }
        }
        const at = nowIso();
        for (const lead of loadLeads(db)) {
          if (lead.router_account && oldLoginIds.has(lead.router_account)) {
            db.run('UPDATE project_lead SET router_account = NULL, router_tier = NULL, updated_at = ? WHERE id = ?', at, lead.id);
            writeChange(db, 'lead.update', ctx, {}, {
              project_id: lead.project_id,
              lead_id: lead.id,
              machine_deleted: machineLabel,
              router_account: { from: lead.router_account, to: null },
              reason: '旧设备退役，清空悬空的旧机本机登录分管绑定',
            });
            clearedRouterBindings += 1;
            routerChanged = true;
          }
        }
      };

      const revokeOldDesktopBindings = (targetUid: string): readonly string[] => {
        if ((preview.old_registration.desktop_client_count ?? 0) <= 0) return [];
        if (!opts.revokeDesktopBindings) {
          throw new MachineReplacementConflictError('DESKTOP_REVOKE_UNAVAILABLE', '当前服务尚未接入桌面端撤销接口（依赖 #225），已阻止错误结案');
        }
        const ids = opts.revokeDesktopBindings(targetUid, ctx, db).revoked_install_ids;
        const expected = built.desktopInstallIds;
        if (ids.length !== expected.size || new Set(ids).size !== expected.size
          || ids.some(id => !expected.has(id)) || desktopBindingsFor(db, targetUid).length > 0) {
          throw new MachineReplacementConflictError('DESKTOP_REVOKE_INCOMPLETE', '桌面端撤销结果与预览不一致，已回滚本次清理');
        }
        return ids;
      };

      if (preview.retire_old && oldMachine) {
        d.scrubDispatchOrders(oldLoginIds);
        for (const project of loadProjects(db)) {
          const logins = parseStringList(project.logins_json);
          const kept = logins.filter((id) => !oldLoginIds.has(id));
          if (kept.length !== logins.length) {
            db.run('UPDATE project SET logins_json = ? WHERE id = ?', JSON.stringify(kept), project.id);
            writeChange(db, 'project.update', ctx, {}, {
              project_id: project.id,
              machine_deleted: oldMachine.id,
              logins: { from: logins, to: kept },
            });
            routerChanged = true;
          }
        }
        clearDanglingRouterBindings(oldMachine.id);
        revokedDesktopIds = revokeOldDesktopBindings(oldMachine.uid);
        db.run('DELETE FROM machine WHERE uid = ?', oldMachine.uid);
        for (const login of db.all<{ id: string; machine_id: string; executor: string }>(
          'SELECT id, machine_id, executor FROM machine_login WHERE machine_uid = ?',
          oldMachine.uid,
        )) {
          db.run('DELETE FROM login_state WHERE id = ?', login.id);
          writeChange(db, 'machine_login.delete', ctx, {}, {
            login_id: login.id,
            login_name: machineLoginName(login.machine_id, login.executor),
            machine_id: oldMachine.id,
            machine_uid: oldMachine.uid,
          });
        }
        db.run('DELETE FROM machine_login WHERE machine_uid = ?', oldMachine.uid);
        db.run('DELETE FROM machine_login_refusal WHERE machine_uid = ?', oldMachine.uid);
        d.pruneMachineSkillBindings(oldMachine.id);
        writeChange(db, 'machine.delete', ctx, {}, {
          machine_id: oldMachine.id,
          machine_uid: oldMachine.uid,
          machine: machineConfig(oldMachine),
          active_runs: 0,
        });
        retiredOld = true;
      } else if (!oldMachine) {
        clearDanglingRouterBindings(preview.old_registration.name);
        if (preview.mode === 'retire') {
          revokedDesktopIds = revokeOldDesktopBindings(oldUid);
        }
      }

      const summary = preview.mode === 'replace' && targetMachine
        ? `已由「${targetMachine.id}」接替旧登记（更新 ${updatedProjects.length} 个项目${retiredOld ? '，并已退役旧登记' : ''}）`
        : updatedProjects.length === 0 && revokedDesktopIds.length > 0
          ? `已清理旧登记并撤销 ${revokedDesktopIds.length} 个桌面端绑定`
          : `已清理旧登记引用（更新 ${updatedProjects.length} 个项目${revokedDesktopIds.length > 0 ? `，撤销 ${revokedDesktopIds.length} 个桌面端绑定` : ''}${retiredOld ? '，并已退役旧登记' : ''}）`;

      writeChange(db, preview.mode === 'replace' ? 'machine.replace' : 'machine.retire_cleanup', ctx, {}, {
        idempotency_key: idempotencyKey,
        actor: ctx.actor,
        scope_hash: scopeHash,
        plan_id: planId,
        plan_fingerprint: preview.plan_fingerprint,
        decision_hash: preview.decision_hash,
        state_fingerprint: preview.state_fingerprint,
        mode: preview.mode,
        old_uid: preview.old_registration.uid,
        old_name: preview.old_registration.name,
        target_uid: targetMachine?.uid ?? null,
        target_name: targetMachine?.id ?? null,
        retired_old: retiredOld,
        revoked_desktop_client_ids: [...revokedDesktopIds],
        cleared_router_bindings: clearedRouterBindings,
        updated_projects: updatedProjects,
        summary,
      });
      const auditSeq = db.get<{ seq: number }>('SELECT max(seq) AS seq FROM change')?.seq ?? null;

      const applyResult: MachineReplacementApplyResult = {
        ok: true,
        idempotent_replay: false,
        mode: preview.mode,
        old_uid: preview.old_registration.uid,
        target_uid: targetMachine?.uid ?? null,
        retired_old: retiredOld,
        ...(revokedDesktopIds.length > 0 ? { revoked_desktop_clients: revokedDesktopIds.length } : {}),
        ...(clearedRouterBindings > 0 ? { cleared_router_bindings: clearedRouterBindings } : {}),
        updated_projects: updatedProjects,
        audit_seq: auditSeq,
        summary,
      };

      const committedAt = nowIso();
      db.run(
        `UPDATE machine_replacement_plan
         SET idempotency_key = ?, result_json = ?, committed_at = ?
         WHERE plan_id = ? AND committed_at IS NULL`,
        idempotencyKey,
        JSON.stringify(applyResult),
        committedAt,
        planId,
      );
      if ((db.get<{ n: number }>('SELECT changes() AS n')?.n ?? 0) !== 1) {
        throw new MachineReplacementConflictError('PLAN_STALE', '该预览计划已被其他请求提交，请重新预览');
      }

      return applyResult;
    });

    return { result, routerChanged };
  }

  return {
    get,
    getPlanMeta,
    listStaleRegistrations: () => scanStaleRegistrations(db, requireDeps().listMachines()),
    machineReferencesBatch: () => scanMachineReferences(db, requireDeps().listMachines()),
    findReplay,
    preview: previewPlan,
    apply: applyPlan,
  };
}
