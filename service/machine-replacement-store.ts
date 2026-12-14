// Transactional store for permanent-machine replacement and stale-registration cleanup.
// Delegates scanning and plan building to `machine-replacement-scan.ts` and `machine-replacement-plan.ts`.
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
import type { MachineRecord } from './ledger.ts';
import {
  buildReplacementPlan,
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
} from './machine-replacement-scan.ts';

export type { LiveMachineObservation, VerifiedPathEntry };

export interface MachineReplacementStoreDeps {
  readonly write: <T>(fn: () => T) => T;
  readonly listMachines: () => MachineRecord[];
  readonly roundsOn: (machineId: string) => { active: number; unread: number };
  readonly scrubDispatchOrders: (removedIds: ReadonlySet<string>) => void;
  readonly pruneMachineSkillBindings: (machineId: string) => void;
}

export function createMachineReplacementStore(db: Db, deps: MachineReplacementStoreDeps) {
  function findReplay(
    idempotencyKey: string,
    request: Pick<MachineReplacementApplyRequest, 'old_uid' | 'mode' | 'target_uid'>,
  ): MachineReplacementApplyResult | null {
    const key = idempotencyKey.trim();
    if (!key) return null;
    const prior = db.get<{ seq: number; detail_json: string }>(
      `SELECT seq, detail_json FROM change
       WHERE action IN ('machine.replace', 'machine.retire_cleanup')
         AND json_valid(detail_json)
         AND json_extract(detail_json, '$.idempotency_key') = ?
       ORDER BY seq DESC LIMIT 1`,
      key,
    );
    if (!prior) return null;
    const saved = JSON.parse(prior.detail_json) as {
      old_uid?: string;
      mode?: MachineReplacementMode;
      target_uid?: string | null;
      retired_old?: boolean;
      updated_projects?: MachineReplacementProjectResult[];
      summary?: string;
    };
    const reqTarget = request.target_uid ? String(request.target_uid).trim() : null;
    if (saved.old_uid !== request.old_uid || saved.mode !== request.mode || (saved.target_uid ?? null) !== reqTarget) {
      throw new InputError('重复提交键已被其他机器变更占用，请重新预览后再试');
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

    let routerChanged = false;
    const result = deps.write(() => {
      if (idempotencyKey) {
        const replayed = findReplay(idempotencyKey, request);
        if (replayed) return replayed;
      }

      const built = buildReplacementPlan(db, deps, request, observe, verifiedPaths);
      const { preview, oldMachine, targetMachine, oldMatchSet, oldLoginIds, projectRows, leadRows, taskRows } = built;

      if (preview.plan_fingerprint !== fingerprint) throw new ConfigConflict();
      if (preview.blockers.length > 0) throw new InputError(preview.blockers[0]!.message);
      if (preview.requires_l2_confirm && request.confirm_l2_changes !== true) {
        throw new InputError('此操作涉及项目机器范围、代码来源或运行放置（L2），需要主人显式确认');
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
      const at = nowIso();

      for (const impact of preview.projects) {
        if (!impact.selected) continue;
        const row = projectRows.get(impact.project_id)!;
        let machinesUpdated = false;
        let sourcesUpdated = false;
        let placementUpdated = false;
        let leadsUpdated = 0;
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

        if (impact.placement_affected) {
          const currentPlacement = parseStringList(row.placement_machines_json);
          const nextPlacement = preview.mode === 'replace' && targetMachine
            ? replaceUidInList(currentPlacement, oldMatchSet, targetMachine.uid)
            : removeUidFromList(currentPlacement, oldMatchSet);
          if (JSON.stringify(nextPlacement) !== JSON.stringify(currentPlacement)) {
            db.run('UPDATE project SET placement_machines_json = ? WHERE id = ?', JSON.stringify(nextPlacement), row.id);
            writeChange(db, 'project.update', ctx, {}, {
              project_id: row.id,
              placement_machines: { from: currentPlacement, to: nextPlacement },
            });
            placementUpdated = true;
            routerChanged = true;
          }
        }

        const projectLeads = leadRows.get(row.id) ?? [];
        for (const leadImpact of impact.lead_impacts) {
          const lead = projectLeads.find((l) => l.id === leadImpact.lead_id);
          if (!lead) continue;
          const currentLeadPlacement = parseStringList(lead.placement_machines_json);
          const nextLeadPlacement = preview.mode === 'replace' && targetMachine
            ? replaceUidInList(currentLeadPlacement, oldMatchSet, targetMachine.uid)
            : removeUidFromList(currentLeadPlacement, oldMatchSet);
          const nextDefaultMachine = leadImpact.is_default_machine
            ? (preview.mode === 'replace' && targetMachine ? targetMachine.id : null)
            : lead.default_machine_id;
          if (JSON.stringify(nextLeadPlacement) !== JSON.stringify(currentLeadPlacement) || nextDefaultMachine !== lead.default_machine_id) {
            db.run(
              'UPDATE project_lead SET placement_machines_json = ?, default_machine_id = ?, updated_at = ? WHERE id = ?',
              JSON.stringify(nextLeadPlacement), nextDefaultMachine, at, lead.id,
            );
            writeChange(db, 'lead.update', ctx, {}, {
              project_id: row.id,
              lead_id: lead.id,
              placement_machines: { from: currentLeadPlacement, to: nextLeadPlacement },
              ...(nextDefaultMachine === lead.default_machine_id ? {} : { default_machine_id: { from: lead.default_machine_id, to: nextDefaultMachine } }),
            });
            leadsUpdated += 1;
            routerChanged = true;
          }
        }

        for (const tImpact of impact.unfinished_tasks) {
          if (tImpact.action !== 'repin' && tImpact.action !== 'clear_old_login_only') continue;
          const task = taskRows.get(tImpact.task_id);
          if (!task) continue;
          let nextSourceJson = task.source_json;
          let nextMachineId = task.machine_id;
          let nextPreferMachineId = task.prefer_machine_id;
          let nextLoginId = task.login_id;

          if (tImpact.action === 'repin' && targetMachine) {
            if (tImpact.pinned_to_old_source_id) {
              const remapped = remappedById.get(tImpact.pinned_to_old_source_id);
              if (remapped) {
                const filled: TaskSource = { source_id: remapped.id, pinned: remapped };
                nextSourceJson = JSON.stringify(filled);
              }
            }
            if (tImpact.pinned_to_old_machine) nextMachineId = targetMachine.id;
            if (tImpact.prefers_old_machine) nextPreferMachineId = targetMachine.id;
          }
          if (task.login_id && oldLoginIds.has(task.login_id) && (preview.retire_old || tImpact.action === 'repin')) {
            nextLoginId = null;
          }
          if (
            nextSourceJson !== task.source_json
            || nextMachineId !== task.machine_id
            || nextPreferMachineId !== task.prefer_machine_id
            || nextLoginId !== task.login_id
          ) {
            db.run(
              'UPDATE task SET source_json = ?, machine_id = ?, prefer_machine_id = ?, login_id = ?, revision = ? WHERE id = ?',
              nextSourceJson, nextMachineId, nextPreferMachineId, nextLoginId, task.revision + 1, task.id,
            );
            writeChange(db, 'task.source_machine', ctx, { taskId: task.id }, {
              mode: preview.mode,
              old_uid: preview.old_registration.uid,
              target_uid: targetMachine?.uid ?? null,
              ...(nextSourceJson !== task.source_json ? { source_updated: true } : {}),
              ...(nextMachineId !== task.machine_id ? { machine_id: { from: task.machine_id, to: nextMachineId } } : {}),
              ...(nextPreferMachineId !== task.prefer_machine_id ? { prefer_machine_id: { from: task.prefer_machine_id, to: nextPreferMachineId } } : {}),
              ...(nextLoginId !== task.login_id ? { login_cleared: true, reason: '旧设备本机登录不自动复制，已解除旧绑定' } : {}),
            });
            tasksUpdated += 1;
          }
        }

        if (machinesUpdated || sourcesUpdated || placementUpdated || leadsUpdated > 0 || tasksUpdated > 0) {
          updatedProjects.push({
            project_id: row.id,
            project_name: row.name,
            machines_updated: machinesUpdated,
            sources_updated: sourcesUpdated,
            placement_updated: placementUpdated,
            leads_updated: leadsUpdated,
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

      writeChange(db, preview.mode === 'replace' ? 'machine.replace' : 'machine.retire_cleanup', ctx, {}, {
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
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
    ): MachineReplacementPreview {
      return buildReplacementPlan(db, deps, request, observe, verifiedPaths).preview;
    },
    apply: applyPlan,
  };
}
