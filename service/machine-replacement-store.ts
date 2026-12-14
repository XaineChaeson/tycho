// Transactional store for permanent-machine replacement and stale-registration cleanup.
// Enforces R-01 (decision+state binding), R-02 (zero direct placement/controller writes,
// zero silent login/trust transfer), and R-03 (strict idempotency replay vs 409 conflict).
// Note: WP0 will introduce v72 `machine_replacement_plan` table and `task.machine_uid`;
// `planCache` and `repinTaskMachine` below are the single integration seams for that cutover.
import { createHash } from 'node:crypto';
import { machineConfig } from '../runner/snapshot.ts';
import { machineLoginName } from '../shared/logins.ts';
import type {
  MachineReplacementApplyRequest,
  MachineReplacementApplyResult,
  MachineReplacementMode,
  MachineReplacementPreview,
  MachineReplacementPreviewRequest,
  MachineReplacementProjectResult,
} from '../shared/machine-replacement.ts';
import type { Source, TaskSource } from '../shared/sources.ts';
import { nowIso, writeChange, type Ctx, type Db } from './db.ts';
import { ConfigConflict, InputError } from './errors.ts';
import { ulid } from './ids.ts';
import type { MachineRecord } from './ledger.ts';
import {
  buildReplacementPlan,
  PLAN_TTL_MS,
  type LiveMachineObservation,
  type VerifiedPathEntry,
} from './machine-replacement-plan.ts';
import {
  loadProjects,
  parseSourcesSafe,
  parseStringList,
  removeUidFromList,
  replaceUidInList,
  scanMachineReferences,
  scanStaleRegistrations,
  type UnfinishedTaskScanRow,
} from './machine-replacement-scan.ts';

export type { LiveMachineObservation, VerifiedPathEntry };

export class MachineReplacementConflictError extends ConfigConflict {
  readonly code:
    | 'PLAN_STALE'
    | 'PLAN_EXPIRED'
    | 'PLAN_DECISION_MISMATCH'
    | 'IDEMPOTENCY_CONFLICT'
    | 'PLACEMENT_REQUIRES_L2';

  constructor(
    code: MachineReplacementConflictError['code'],
    message: string,
  ) {
    super();
    this.message = message;
    this.code = code;
  }
}

interface StoredPreviewPlan {
  planId: string;
  actor: string;
  planFingerprint: string;
  decisionHash: string;
  stateFingerprint: string;
  expiresAtMs: number;
}

const MAX_CACHED_PLANS = 256;

function normalizedRequestDigest(
  request: Pick<
    MachineReplacementApplyRequest,
    'old_uid' | 'mode' | 'target_uid' | 'retire_old' | 'repin_unfinished_tasks' | 'project_ids' | 'source_decisions' | 'sole_machine_decisions'
  >,
  actor: string,
): string {
  const canonical = {
    actor,
    old_uid: request.old_uid.trim(),
    mode: request.mode,
    target_uid: request.target_uid ? String(request.target_uid).trim() : null,
    retire_old: request.retire_old ?? null,
    repin_unfinished_tasks: request.repin_unfinished_tasks ?? null,
    project_ids: Array.isArray(request.project_ids) ? [...new Set(request.project_ids)].sort() : null,
    source_decisions: [...(request.source_decisions ?? [])]
      .map((s) => ({ project_id: s.project_id.trim(), source_id: s.source_id.trim(), action: s.action, path: s.path?.trim() ?? null }))
      .sort((a, b) => `${a.project_id}:${a.source_id}`.localeCompare(`${b.project_id}:${b.source_id}`)),
    sole_machine_decisions: [...(request.sole_machine_decisions ?? [])]
      .map((s) => ({ project_id: s.project_id.trim(), action: s.action }))
      .sort((a, b) => a.project_id.localeCompare(b.project_id)),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export interface MachineReplacementStoreDeps {
  readonly write: <T>(fn: () => T) => T;
  readonly listMachines: () => MachineRecord[];
  readonly roundsOn: (machineId: string) => { active: number; unread: number };
  readonly scrubDispatchOrders: (removedIds: ReadonlySet<string>) => void;
  readonly pruneMachineSkillBindings: (machineId: string) => void;
}

// Integration seam for WP0's v72 `ledger.repinTaskMachine` (`task.machine_uid` + `task.machine_id`).
// Intentionally NEVER clears or modifies `task.login_id` so explicit old-machine login tasks stay
// explicitly waiting instead of silently switching identity.
function repinTaskMachine(
  db: Db,
  task: UnfinishedTaskScanRow,
  next: { sourceJson: string | null; machineId: string | null; preferMachineId: string | null },
  meta: { mode: MachineReplacementMode; oldUid: string; targetUid: string | null },
  ctx: Ctx,
): boolean {
  if (
    next.sourceJson === task.source_json
    && next.machineId === task.machine_id
    && next.preferMachineId === task.prefer_machine_id
  ) {
    return false;
  }
  db.run(
    'UPDATE task SET source_json = ?, machine_id = ?, prefer_machine_id = ?, revision = ? WHERE id = ?',
    next.sourceJson, next.machineId, next.preferMachineId, task.revision + 1, task.id,
  );
  writeChange(db, 'task.source_machine', ctx, { taskId: task.id }, {
    mode: meta.mode,
    old_uid: meta.oldUid,
    target_uid: meta.targetUid,
    ...(next.sourceJson !== task.source_json ? { source_updated: true } : {}),
    ...(next.machineId !== task.machine_id ? { machine_id: { from: task.machine_id, to: next.machineId } } : {}),
    ...(next.preferMachineId !== task.prefer_machine_id ? { prefer_machine_id: { from: task.prefer_machine_id, to: next.preferMachineId } } : {}),
  });
  return true;
}

export function createMachineReplacementStore(db: Db, deps: MachineReplacementStoreDeps) {
  // Process-local plan cache (WP0 seam for v72 `machine_replacement_plan` table).
  const plansById = new Map<string, StoredPreviewPlan>();
  const plansByFingerprint = new Map<string, StoredPreviewPlan>();

  function rememberPlan(preview: MachineReplacementPreview, actor: string, nowMs: number): void {
    const entry: StoredPreviewPlan = {
      planId: preview.plan_id,
      actor,
      planFingerprint: preview.plan_fingerprint,
      decisionHash: preview.decision_hash,
      stateFingerprint: preview.state_fingerprint,
      expiresAtMs: nowMs + PLAN_TTL_MS,
    };
    plansById.set(entry.planId, entry);
    plansByFingerprint.set(entry.planFingerprint, entry);
    if (plansById.size > MAX_CACHED_PLANS) {
      const oldestKey = plansById.keys().next().value;
      if (oldestKey) {
        const oldest = plansById.get(oldestKey);
        plansById.delete(oldestKey);
        if (oldest && plansByFingerprint.get(oldest.planFingerprint)?.planId === oldestKey) {
          plansByFingerprint.delete(oldest.planFingerprint);
        }
      }
    }
  }

  function findReplay(
    idempotencyKey: string,
    request: Pick<
      MachineReplacementApplyRequest,
      | 'old_uid'
      | 'mode'
      | 'target_uid'
      | 'retire_old'
      | 'repin_unfinished_tasks'
      | 'project_ids'
      | 'source_decisions'
      | 'sole_machine_decisions'
      | 'plan_id'
      | 'plan_fingerprint'
      | 'decision_hash'
    >,
    actor: string,
  ): MachineReplacementApplyResult | null {
    const key = idempotencyKey.trim();
    if (!key) return null;
    const prior = db.get<{ seq: number; actor: string; detail_json: string }>(
      `SELECT seq, actor, detail_json FROM change
       WHERE action IN ('machine.replace', 'machine.retire_cleanup')
         AND json_valid(detail_json)
         AND json_extract(detail_json, '$.idempotency_key') = ?
       ORDER BY seq DESC LIMIT 1`,
      key,
    );
    if (!prior) return null;
    const saved = JSON.parse(prior.detail_json) as {
      actor?: string;
      request_digest?: string | null;
      plan_id?: string | null;
      plan_fingerprint?: string | null;
      decision_hash?: string | null;
      old_uid?: string;
      mode?: MachineReplacementMode;
      target_uid?: string | null;
      retired_old?: boolean;
      updated_projects?: MachineReplacementProjectResult[];
      summary?: string;
    };
    const reqTarget = request.target_uid ? String(request.target_uid).trim() : null;
    const reqPlanId = request.plan_id?.trim() || null;
    const reqFingerprint = request.plan_fingerprint.trim();
    const reqDecisionHash = request.decision_hash?.trim() || null;
    const reqDigest = normalizedRequestDigest(request, actor);
    const savedActor = saved.actor ?? prior.actor;

    const mismatch = savedActor !== actor
      || saved.old_uid !== request.old_uid
      || saved.mode !== request.mode
      || (saved.target_uid ?? null) !== reqTarget
      || (saved.request_digest && saved.request_digest !== reqDigest)
      || (saved.plan_fingerprint && saved.plan_fingerprint !== reqFingerprint)
      || (reqPlanId && saved.plan_id && saved.plan_id !== reqPlanId)
      || (reqDecisionHash && saved.decision_hash && saved.decision_hash !== reqDecisionHash);

    if (mismatch) {
      throw new MachineReplacementConflictError(
        'IDEMPOTENCY_CONFLICT',
        '重复提交键已被另一份不同的机器变更计划占用，请重新预览后再提交',
      );
    }
    return {
      ok: true,
      idempotent_replay: true,
      mode: saved.mode!,
      old_uid: saved.old_uid!,
      target_uid: saved.target_uid ?? null,
      retired_old: Boolean(saved.retired_old),
      updated_projects: saved.updated_projects ?? [],
      audit_seq: prior.seq,
      summary: saved.summary ?? '已完成（重复提交幂等返回）',
    };
  }

  function applyPlan(
    request: MachineReplacementApplyRequest,
    observe: (machine: MachineRecord) => LiveMachineObservation,
    verifiedPaths: ReadonlyMap<string, VerifiedPathEntry>,
    ctx: Ctx,
  ): { result: MachineReplacementApplyResult; routerChanged: boolean } {
    const idempotencyKey = typeof request.idempotency_key === 'string' && request.idempotency_key.trim()
      ? request.idempotency_key.trim()
      : null;
    if (idempotencyKey && idempotencyKey.length > 128) {
      throw new InputError('重复提交键过长');
    }
    const fingerprint = typeof request.plan_fingerprint === 'string' ? request.plan_fingerprint.trim() : '';
    if (!fingerprint) throw new InputError('缺少预览指纹，请先预览影响后再确认执行');
    const requestedPlanId = typeof request.plan_id === 'string' && request.plan_id.trim()
      ? request.plan_id.trim()
      : null;
    const requestedDecisionHash = typeof request.decision_hash === 'string' && request.decision_hash.trim()
      ? request.decision_hash.trim()
      : null;

    let routerChanged = false;
    const result = deps.write(() => {
      // Check idempotency BEFORE state-stale checks so safe retries after a lost response
      // succeed even though the first commit already mutated projects or retired the old machine.
      if (idempotencyKey) {
        const replayed = findReplay(idempotencyKey, request, ctx.actor);
        if (replayed) return replayed;
      }

      const nowMs = Date.now();
      const stored = (requestedPlanId ? plansById.get(requestedPlanId) : undefined)
        ?? plansByFingerprint.get(fingerprint);

      if (stored && stored.expiresAtMs <= nowMs) {
        throw new MachineReplacementConflictError('PLAN_EXPIRED', '预览计划已过期，请点击「重新核对」刷新后再确认');
      }

      const built = buildReplacementPlan(db, deps, request, observe, verifiedPaths, ctx.actor, { nowMs });
      const { preview, oldMachine, targetMachine, oldLoginIds, projectRows, taskRows } = built;

      if (stored) {
        if (stored.actor !== ctx.actor) {
          throw new MachineReplacementConflictError(
            'PLAN_DECISION_MISMATCH',
            '提交操作人与预览操作人不一致，请重新核对后再确认',
          );
        }
        if (stored.stateFingerprint !== preview.state_fingerprint) {
          throw new MachineReplacementConflictError(
            'PLAN_STALE',
            '机器、项目、放置或任务状态已发生变化，请重新核对后再确认',
          );
        }
        if (stored.decisionHash !== preview.decision_hash) {
          throw new MachineReplacementConflictError(
            'PLAN_DECISION_MISMATCH',
            '提交的变更决策与上次核对预览不一致，请重新核对后再确认',
          );
        }
      }
      if (requestedDecisionHash && requestedDecisionHash !== preview.decision_hash) {
        throw new MachineReplacementConflictError(
          'PLAN_DECISION_MISMATCH',
          '提交的变更决策摘要与服务端重算结果不一致，请重新核对后再确认',
        );
      }
      if (preview.plan_fingerprint !== fingerprint) {
        throw new MachineReplacementConflictError(
          'PLAN_STALE',
          '机器、项目、放置或任务状态已发生变化，请重新核对后再确认',
        );
      }

      const placementBlocker = preview.blockers.find((b) => b.code === 'placement_requires_l2');
      if (placementBlocker) {
        throw new MachineReplacementConflictError('PLACEMENT_REQUIRES_L2', placementBlocker.message);
      }
      if (preview.blockers.length > 0) throw new InputError(preview.blockers[0]!.message);

      if (preview.requires_l2_confirm && request.confirm_l2_changes !== true) {
        throw new InputError('此操作涉及项目机器范围或代码来源（L2），需要主人显式确认');
      }
      if (preview.requires_offline_output_ack && request.acknowledge_offline_output_risk !== true) {
        throw new InputError('旧设备离线且无法核实本机是否仍有未传出输出，请先勾选确认离线输出风险后再退役');
      }

      const confirmedWidens = new Set(request.confirm_widen_projects ?? []);
      for (const item of preview.widen_projects) {
        if (!confirmedWidens.has(item.project_id)) {
          throw new InputError(`项目「${item.project_name}」仅授权了旧设备，直接清空会让项目变为不限常驻机器；请先改选接替设备、保留受限状态或显式确认放开范围`);
        }
      }
      const confirmedDefaults = new Set(request.confirm_default_changes ?? []);
      for (const item of preview.default_source_changes) {
        if (!confirmedDefaults.has(item.project_id)) {
          throw new InputError(`项目「${item.project_name}」正在移除默认代码来源，需要显式确认默认来源切换`);
        }
      }

      const updatedProjects: MachineReplacementProjectResult[] = [];

      for (const impact of preview.projects) {
        if (!impact.selected) continue;
        const row = projectRows.get(impact.project_id)!;
        let machinesUpdated = false;
        let sourcesUpdated = false;
        let tasksUpdated = 0;

        const currentMachines = parseStringList(row.machines_json);
        let nextMachines = currentMachines;
        if (impact.machines_action === 'replace' && targetMachine) {
          nextMachines = replaceUidInList(currentMachines, new Set([preview.old_registration.uid]), targetMachine.uid);
        } else if (impact.machines_action === 'remove' || impact.machines_action === 'widen_all') {
          nextMachines = removeUidFromList(currentMachines, new Set([preview.old_registration.uid]));
        }
        if (JSON.stringify(nextMachines) !== JSON.stringify(currentMachines)) {
          db.run('UPDATE project SET machines_json = ? WHERE id = ?', JSON.stringify(nextMachines), row.id);
          writeChange(db, 'project.update', ctx, {}, {
            project_id: row.id,
            machine_replacement: {
              mode: preview.mode,
              old_uid: preview.old_registration.uid,
              target_uid: targetMachine?.uid ?? null,
              action: impact.machines_action,
            },
            machines_uids: { from: currentMachines, to: nextMachines },
          });
          machinesUpdated = true;
        }

        const currentSources = parseSourcesSafe(row.sources_json);
        const bySourceId = new Map(impact.folder_sources.map((s) => [s.source_id, s]));
        const remappedById = new Map<string, Extract<Source, { kind: 'folder' }>>();
        const nextSources: Source[] = [];
        for (const source of currentSources) {
          const fImpact = bySourceId.get(source.id);
          if (!fImpact || source.kind !== 'folder') {
            nextSources.push(source);
            continue;
          }
          if (fImpact.action === 'remove') continue;
          if (fImpact.action === 'remap' && targetMachine) {
            const remapped: Extract<Source, { kind: 'folder' }> = {
              id: source.id,
              kind: 'folder',
              machine_uid: targetMachine.uid,
              path: fImpact.mapped_path,
            };
            nextSources.push(remapped);
            remappedById.set(source.id, remapped);
          } else {
            nextSources.push(source);
          }
        }
        if (JSON.stringify(nextSources) !== JSON.stringify(currentSources)) {
          db.run('UPDATE project SET sources_json = ? WHERE id = ?', JSON.stringify(nextSources), row.id);
          writeChange(db, 'project.update', ctx, {}, {
            project_id: row.id,
            sources: { from: currentSources, to: nextSources },
            reason: preview.mode === 'replace' ? '接替旧设备时更新目录来源' : '清理失效设备登记时调整目录来源',
          });
          sourcesUpdated = true;
        }

        // Placement & controller columns are NEVER written here (R-02).
        for (const tImpact of impact.unfinished_tasks) {
          if (tImpact.action !== 'repin' || !targetMachine) continue;
          const task = taskRows.get(tImpact.task_id);
          if (!task) continue;
          let nextSourceJson = task.source_json;
          let nextMachineId = task.machine_id;
          let nextPreferMachineId = task.prefer_machine_id;

          if (tImpact.pinned_to_old_source_id) {
            const remapped = remappedById.get(tImpact.pinned_to_old_source_id);
            if (remapped) {
              const filled: TaskSource = { source_id: remapped.id, pinned: remapped };
              nextSourceJson = JSON.stringify(filled);
            }
          }
          if (tImpact.pinned_to_old_machine) nextMachineId = targetMachine.id;
          if (tImpact.prefers_old_machine) nextPreferMachineId = targetMachine.id;

          if (repinTaskMachine(
            db,
            task,
            { sourceJson: nextSourceJson, machineId: nextMachineId, preferMachineId: nextPreferMachineId },
            { mode: preview.mode, oldUid: preview.old_registration.uid, targetUid: targetMachine.uid },
            ctx,
          )) {
            tasksUpdated += 1;
          }
        }

        if (machinesUpdated || sourcesUpdated || tasksUpdated > 0) {
          updatedProjects.push({
            project_id: row.id,
            project_name: row.name,
            machines_updated: machinesUpdated,
            sources_updated: sourcesUpdated,
            placement_updated: false,
            leads_updated: 0,
            tasks_updated: tasksUpdated,
          });
        }
      }

      let retiredOld = false;
      if (preview.retire_old && oldMachine) {
        deps.scrubDispatchOrders(oldLoginIds);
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
          });
        }
        db.run('DELETE FROM machine_login WHERE machine_uid = ?', oldMachine.uid);
        db.run('DELETE FROM machine_login_refusal WHERE machine_uid = ?', oldMachine.uid);
        deps.pruneMachineSkillBindings(oldMachine.id);
        writeChange(db, 'machine.delete', ctx, {}, {
          machine_id: oldMachine.id,
          machine_uid: oldMachine.uid,
          machine: machineConfig(oldMachine),
          active_runs: 0,
        });
        retiredOld = true;
      }

      const summary = preview.mode === 'replace' && targetMachine
        ? `已由「${targetMachine.id}」接替旧登记（更新 ${updatedProjects.length} 个项目${retiredOld ? '，并已退役旧登记' : ''}）`
        : `已清理旧登记引用（更新 ${updatedProjects.length} 个项目${retiredOld ? '，并已退役旧登记' : ''}）`;

      const committedPlanId = requestedPlanId ?? preview.plan_id;
      const reqDigest = normalizedRequestDigest(request, ctx.actor);
      writeChange(db, preview.mode === 'replace' ? 'machine.replace' : 'machine.retire_cleanup', ctx, {}, {
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        actor: ctx.actor,
        request_digest: reqDigest,
        plan_id: committedPlanId,
        plan_fingerprint: preview.plan_fingerprint,
        decision_hash: preview.decision_hash,
        state_fingerprint: preview.state_fingerprint,
        mode: preview.mode,
        old_uid: preview.old_registration.uid,
        old_name: preview.old_registration.name,
        target_uid: targetMachine?.uid ?? null,
        target_name: targetMachine?.id ?? null,
        retired_old: retiredOld,
        updated_projects: updatedProjects,
        summary,
      });
      const auditSeq = db.get<{ seq: number }>('SELECT max(seq) AS seq FROM change')?.seq ?? null;

      return {
        ok: true as const,
        idempotent_replay: false,
        mode: preview.mode,
        old_uid: preview.old_registration.uid,
        target_uid: targetMachine?.uid ?? null,
        retired_old: retiredOld,
        updated_projects: updatedProjects,
        audit_seq: auditSeq,
        summary,
      };
    });

    return { result, routerChanged };
  }

  return {
    listStaleRegistrations: () => scanStaleRegistrations(db, deps.listMachines()),
    machineReferencesBatch: () => scanMachineReferences(db, deps.listMachines()),
    findReplay,
    preview(
      request: MachineReplacementPreviewRequest,
      observe: (machine: MachineRecord) => LiveMachineObservation,
      verifiedPaths: ReadonlyMap<string, VerifiedPathEntry>,
      actor = 'console',
      persistPlan = true,
    ): MachineReplacementPreview {
      const nowMs = Date.now();
      const planId = persistPlan ? `mrp_${ulid()}` : undefined;
      const built = buildReplacementPlan(db, deps, request, observe, verifiedPaths, actor, { planId, nowMs });
      if (persistPlan) rememberPlan(built.preview, actor, nowMs);
      return built.preview;
    },
    apply: applyPlan,
  };
}
