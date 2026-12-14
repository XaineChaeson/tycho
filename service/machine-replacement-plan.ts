// Pure preview / impact plan builder for permanent-machine replacement and stale cleanup.
// Computes deterministic `state_fingerprint`, `decision_hash`, and `plan_fingerprint` bound to
// operator actor, complete normalized decisions, authorization scope, placement state, and probes.
import { createHash } from 'node:crypto';
import { machineLoginName } from '../shared/logins.ts';
import {
  folderDisplayTail,
  staleDisplayName,
  type FolderPathCheckStatus,
  type FolderSourceImpact,
  type LeadReplacementImpact,
  type MachineReplacementIssue,
  type MachineReplacementMode,
  type MachineReplacementOutputState,
  type MachineReplacementPreview,
  type MachineReplacementPreviewRequest,
  type MachineScopeHandoffItem,
  type PlacementHandoffItem,
  type ProjectReplacementImpact,
  type SoleMachineAction,
  type SourceReplacementAction,
  type TaskReplacementImpact,
} from '../shared/machine-replacement.ts';
import { sourceLabel, type Source } from '../shared/sources.ts';
import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { MachineRecord } from './ledger.ts';
import {
  buildMachineScopeHandoff,
  collectProjectPlacementHandoffs,
} from './machine-replacement-l2.ts';
import {
  desktopBindingsFor,
  countPendingLeadStops,
  countUndisposedOutputs,
  hasAnyMatch,
  isPermanentActive,
  loadLeads,
  loadProjects,
  loadUnfinishedTasks,
  lookupDeletedLoginIdsForUid,
  lookupHistoryMeta,
  parseSourcesSafe,
  parseStringList,
  parseTaskSourceSafe,
  readHostMachineUid,
  skillBindingCountFor,
  type LeadScanRow,
  type ProjectScanRow,
  type UnfinishedTaskScanRow,
} from './machine-replacement-scan.ts';

export interface LiveMachineObservation {
  readonly connected: boolean;
  readonly lastSeenAt: string | null;
  readonly reportedRuns: number;
  readonly reportedUnknown: number;
  readonly outputReported: boolean;
  readonly reservedBytes: number;
  readonly unknownOutputSources: number;
  readonly executors: readonly { executor: string; installed: boolean; logged_in: boolean | null }[];
}

export interface VerifiedPathEntry {
  readonly status: FolderPathCheckStatus;
  readonly error?: string;
}

export interface BuiltReplacementPlan {
  preview: MachineReplacementPreview;
  oldMachine: MachineRecord | undefined;
  targetMachine: MachineRecord | undefined;
  oldMatchSet: Set<string>;
  oldLoginIds: Set<string>;
  desktopInstallIds: Set<string>;
  projectRows: Map<string, ProjectScanRow>;
  leadRows: Map<string, LeadScanRow[]>;
  taskRows: Map<string, UnfinishedTaskScanRow>;
}

const REPINNABLE_TASK_STATES = new Set(['draft', 'queued', 'held']);
export const PLAN_TTL_MS = 10 * 60 * 1000;

const NOT_COPIED_ITEMS: readonly string[] = [
  '旧设备的本机执行器登录与凭据不会复制到新设备，请在新设备各自完成登录',
  '旧设备的外部隔离信任记录与桌面端设备绑定（desktop_client）不会复制到新设备，请在新设备单独核验并重新配对',
  '项目总控与分管的运行放置（placement）及本机执行权（controller）绝不由接替改写，必须经 agent.placement.set 独立 L2 审批',
  '旧设备上的本地文件夹内容与工作树不会自动复制，只核对并更新目录绑定',
  '历史任务与历史运行轮次仍归属旧设备登记，保持原样可查',
];

function safePlacementMode(raw: string): 'host' | 'machine' {
  return raw === 'machine' ? 'machine' : 'host';
}

function safeLocalAccess(raw: string): 'readonly' | 'controller' {
  return raw === 'controller' ? 'controller' : 'readonly';
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function buildReplacementPlan(
  db: Db,
  deps: {
    listMachines: () => MachineRecord[];
    roundsOn: (machineId: string) => { active: number; unread: number };
  },
  request: MachineReplacementPreviewRequest,
  observe: (machine: MachineRecord) => LiveMachineObservation,
  verifiedPaths: ReadonlyMap<string, VerifiedPathEntry>,
  actor = 'console',
  planMeta: { planId?: string; nowMs?: number; canRevokeDesktopBindings?: boolean } = {},
): BuiltReplacementPlan {
  const oldUid = String(request.old_uid ?? '').trim();
  if (!oldUid) throw new InputError('缺少要处理的旧设备登记标识');
  const mode: MachineReplacementMode = request.mode;
  if (mode !== 'replace' && mode !== 'retire') throw new InputError('操作类型必须是 replace 或 retire');

  const machines = deps.listMachines();
  const liveUids = new Set(machines.map((m) => m.uid));
  const oldMachine = machines.find((m) => m.uid === oldUid);
  if (oldMachine && !isPermanentActive(oldMachine)) {
    throw new InputError('仅适用于普通常驻机器；算力池节点、临时节点或已退役节点请走对应流程');
  }

  const targetUidRaw = request.target_uid ? String(request.target_uid).trim() : null;
  let targetMachine: MachineRecord | undefined;
  if (targetUidRaw) {
    if (targetUidRaw === oldUid) throw new InputError('接替设备不能是同一条旧设备登记');
    targetMachine = machines.find((m) => m.uid === targetUidRaw);
    if (!targetMachine) throw new InputError('找不到所选的新设备登记，请刷新机器列表后重新选择');
    if (!isPermanentActive(targetMachine)) {
      throw new InputError(`机器「${targetMachine.id}」不是可用的普通常驻机器，不能作为接替目标`);
    }
  }

  const oldObs = oldMachine ? observe(oldMachine) : null;
  const targetObs = targetMachine ? observe(targetMachine) : null;
  const oldLogins = oldMachine
    ? db.all<{ id: string; executor: string; machine_id: string }>(
      'SELECT id, executor, machine_id FROM machine_login WHERE machine_uid = ? ORDER BY rowid',
      oldUid,
    )
    : [];
  const oldLoginById = new Map(oldLogins.map((l) => [l.id, l]));
  const oldLoginIds = new Set<string>(oldMachine ? oldLogins.map((l) => l.id) : [...lookupDeletedLoginIdsForUid(db, oldUid)]);
  const oldMatchSet = new Set<string>(oldMachine ? [oldUid, oldMachine.id] : [oldUid]);

  const rounds = oldMachine ? deps.roundsOn(oldMachine.id) : { active: 0, unread: 0 };
  const staleActiveRuns = oldMachine
    ? 0
    : (db.get<{ n: number }>(
      `SELECT count(*) AS n FROM run WHERE state != 'ended' AND json_valid(snapshot_json) AND json_extract(snapshot_json, '$.machine_uid') = ?`,
      oldUid,
    )?.n ?? 0);
  const activeRuns = oldMachine ? rounds.active : staleActiveRuns;
  const unreadRuns = oldMachine ? rounds.unread : 0;
  const undisposedOutputs = countUndisposedOutputs(db, oldUid, oldMachine);
  const pendingLeadStops = countPendingLeadStops(db, oldUid, oldMachine);
  const desktopBindings = desktopBindingsFor(db, oldUid);
  const desktopClientCount = desktopBindings.length;

  // Offline machines must never be misread as clean from stale in-memory cache.
  const outputState: MachineReplacementOutputState = !oldMachine
    ? (undisposedOutputs > 0 ? 'pending' : 'clean')
    : (oldObs!.reservedBytes > 0 || undisposedOutputs > 0
      ? 'pending'
      : oldObs!.unknownOutputSources > 0
        ? 'unknown_sources'
        : (!oldObs!.connected && !oldObs!.outputReported)
          ? 'offline_unknown'
          : (!oldObs!.connected ? 'offline_unknown' : 'clean'));

  const retireOld = oldMachine
    ? (request.retire_old !== undefined ? request.retire_old === true : true)
    : false;
  const repinTasks = mode === 'replace'
    ? (request.repin_unfinished_tasks !== undefined ? request.repin_unfinished_tasks === true : true)
    : false;

  const sourceDecisionMap = new Map<string, { action: SourceReplacementAction; path?: string }>();
  for (const item of request.source_decisions ?? []) {
    if (item.action !== 'remap' && item.action !== 'keep' && item.action !== 'remove') {
      throw new InputError(`不支持的目录处理方式：${String(item.action)}`);
    }
    sourceDecisionMap.set(`${item.project_id}:${item.source_id}`, {
      action: item.action,
      ...(typeof item.path === 'string' ? { path: item.path.trim() } : {}),
    });
  }
  const soleDecisionMap = new Map<string, SoleMachineAction>();
  for (const item of request.sole_machine_decisions ?? []) {
    if (item.action !== 'keep_restricted' && item.action !== 'widen_all') {
      throw new InputError(`不支持的唯一允许设备处理方式：${String(item.action)}`);
    }
    soleDecisionMap.set(item.project_id, item.action);
  }

  const projects = loadProjects(db);
  const leads = loadLeads(db);
  const leadsByProject = new Map<string, LeadScanRow[]>();
  for (const lead of leads) {
    const list = leadsByProject.get(lead.project_id);
    if (list) list.push(lead);
    else leadsByProject.set(lead.project_id, [lead]);
  }
  const allUnfinished = loadUnfinishedTasks(db, oldUid, oldMachine);
  const taskRows = new Map(allUnfinished.map((t) => [t.id, t]));

  const selectedSet = Array.isArray(request.project_ids) ? new Set(request.project_ids) : null;
  const projectRows = new Map<string, ProjectScanRow>();
  const projectImpacts: ProjectReplacementImpact[] = [];
  const machineScopeHandoffs: MachineScopeHandoffItem[] = [];
  const placementHandoffs: PlacementHandoffItem[] = [];
  const blockers: MachineReplacementIssue[] = [];
  const warnings: MachineReplacementIssue[] = [];
  const widenProjects: { project_id: string; project_name: string }[] = [];
  const defaultSourceChanges: MachineReplacementPreview['default_source_changes'] = [];

  if (mode === 'replace' && !targetMachine) {
    blockers.push({ code: 'target_required', severity: 'blocker', message: '请先选择一台已验证的常驻机器作为接替设备' });
  }

  let hasAnyProjectMutation = false;

  for (const project of projects) {
    const mList = parseStringList(project.machines_json);
    const inMachinesList = mList.includes(oldUid);
    const otherValidCount = mList.filter((u) => u !== oldUid && liveUids.has(u)).length;
    const isSoleMachine = inMachinesList && otherValidCount === 0;

    const sources = parseSourcesSafe(project.sources_json);
    const oldFolderSources = sources
      .map((source, index) => ({ source, index }))
      .filter((entry): entry is { source: Extract<Source, { kind: 'folder' }>; index: number } =>
        entry.source.kind === 'folder' && entry.source.machine_uid === oldUid);

    const projectLogins = parseStringList(project.logins_json);
    const oldLoginRefs = projectLogins
      .filter((id) => oldLoginIds.has(id))
      .map((id) => {
        const l = oldLoginById.get(id);
        return { id, name: l ? machineLoginName(l.machine_id, l.executor) : '已删除旧机登录' };
      });
    const projectRouterOnOldLogin = Boolean(project.router_account && oldLoginIds.has(project.router_account));

    const projectPlacementList = parseStringList(project.placement_machines_json);
    const placementAffected = hasAnyMatch(projectPlacementList, oldMatchSet);
    const projectPlacementMode = safePlacementMode(project.placement_mode);
    const projectLocalAccess = safeLocalAccess(project.local_access);

    const projectLeads = leadsByProject.get(project.id) ?? [];
    const leadImpacts: LeadReplacementImpact[] = [];
    for (const lead of projectLeads) {
      const leadPlacementList = parseStringList(lead.placement_machines_json);
      const inLeadPlacement = hasAnyMatch(leadPlacementList, oldMatchSet);
      const isDefaultMachine = Boolean(oldMachine && lead.default_machine_id === oldMachine.id);
      const leadRouterOnOldLogin = Boolean(lead.router_account && oldLoginIds.has(lead.router_account));
      const leadPlacementMode = safePlacementMode(lead.placement_mode);
      const leadLocalAccess = safeLocalAccess(lead.local_access);
      if (inLeadPlacement || isDefaultMachine || leadRouterOnOldLogin) {
        leadImpacts.push({
          lead_id: lead.id,
          lead_name: lead.name,
          in_placement: inLeadPlacement,
          is_default_machine: isDefaultMachine,
          placement_mode: leadPlacementMode,
          local_access: leadLocalAccess,
          router_account_on_old_login: leadRouterOnOldLogin,
        });
      }
    }

    placementHandoffs.push(...collectProjectPlacementHandoffs({
      project,
      projectLeads,
      oldMatchSet,
      oldMachineId: oldMachine?.id ?? null,
      safePlacementMode,
      safeLocalAccess,
    }));

    const relatedTasks = allUnfinished.filter((task) => {
      if (task.project_id !== project.id) return false;
      const pinned = parseTaskSourceSafe(task.source_json);
      return (pinned?.pinned.kind === 'folder' && pinned.pinned.machine_uid === oldUid)
        || task.machine_uid === oldUid
        || Boolean(oldMachine && task.machine_id === oldMachine.id && task.machine_uid === null)
        || Boolean(oldMachine && task.prefer_machine_id === oldMachine.id)
        || Boolean(task.login_id && oldLoginIds.has(task.login_id))
        || Boolean(oldMachine && task.last_run_machine_id === oldMachine.id && (task.last_run_node_id === null || task.last_run_node_id === oldMachine.nodeId))
        || task.active_run_on_old > 0;
    });

    if (
      !inMachinesList
      && oldFolderSources.length === 0
      && oldLoginRefs.length === 0
      && !projectRouterOnOldLogin
      && !placementAffected
      && leadImpacts.length === 0
      && relatedTasks.length === 0
    ) {
      continue;
    }

    projectRows.set(project.id, project);
    const selected = selectedSet === null || selectedSet.has(project.id);

    // Retiring old machine or cleaning stale dangling bindings clears dead local-login references.
    if ((retireOld || !oldMachine) && (oldLoginRefs.length > 0 || projectRouterOnOldLogin || leadImpacts.some((l) => l.router_account_on_old_login))) {
      hasAnyProjectMutation = true;
    }
    if (projectRouterOnOldLogin || leadImpacts.some((l) => l.router_account_on_old_login)) {
      warnings.push({
        code: 'router_account_on_old_login',
        severity: 'warning',
        project_id: project.id,
        message: `项目「${project.name}」的总控或分管绑定了旧设备本机登录，接替不会自动迁移或替换身份，请在项目「执行与模型」重新选择账号`,
      });
    }

    let machinesAction: ProjectReplacementImpact['machines_action'] = 'unchanged';
    if (selected && inMachinesList) {
      if (mode === 'replace') machinesAction = targetMachine ? 'replace' : 'unchanged';
      else if (isSoleMachine) machinesAction = soleDecisionMap.get(project.id) ?? 'keep_restricted';
      else machinesAction = 'remove';
    }
    if (machinesAction === 'replace' || machinesAction === 'remove' || machinesAction === 'widen_all') {
      machineScopeHandoffs.push(buildMachineScopeHandoff({
        project,
        mList,
        oldUid,
        targetUid: targetMachine?.uid ?? null,
        liveUids,
        isSoleMachine,
        machinesAction,
      }));
    }
    if (machinesAction === 'widen_all') {
      widenProjects.push({ project_id: project.id, project_name: project.name });
    }

    const folderImpacts: FolderSourceImpact[] = [];
    const remappedSourceIds = new Set<string>();
    const removedSourceIds = new Set<string>();
    for (const { source, index } of oldFolderSources) {
      const key = `${project.id}:${source.id}`;
      const decision = sourceDecisionMap.get(key);
      const action: SourceReplacementAction = !selected ? 'keep' : (decision?.action ?? (mode === 'replace' ? 'remap' : 'remove'));
      const mappedPath = action === 'remap' ? (decision?.path || source.path) : source.path;
      let pathStatus: FolderPathCheckStatus = 'not_checked';
      let pathError: string | undefined;

      if (action === 'keep') {
        pathStatus = 'kept';
        if (retireOld) {
          warnings.push({
            code: 'kept_source_will_become_stale',
            severity: 'warning',
            project_id: project.id,
            source_id: source.id,
            message: `项目「${project.name}」的目录来源「${folderDisplayTail(source.path)}」保留在旧登记上，旧设备注销后将失效`,
          });
        }
      } else if (action === 'remove') {
        pathStatus = 'removed';
        removedSourceIds.add(source.id);
        hasAnyProjectMutation = true;
      } else if (action === 'remap') {
        remappedSourceIds.add(source.id);
        hasAnyProjectMutation = true;
        if (!targetMachine) {
          pathStatus = 'not_checked';
        } else if (!targetObs?.connected) {
          pathStatus = 'unverified_offline';
          pathError = `接替设备「${targetMachine.id}」当前不在线，无法核对目标目录`;
          blockers.push({
            code: 'target_offline',
            severity: 'blocker',
            project_id: project.id,
            source_id: source.id,
            message: `接替设备「${targetMachine.id}」离线，无法核对项目「${project.name}」的目录「${folderDisplayTail(mappedPath)}」`,
          });
        } else {
          const checked = verifiedPaths.get(key);
          pathStatus = checked?.status ?? 'not_checked';
          pathError = checked?.error;
          if (pathStatus === 'missing') {
            blockers.push({
              code: 'path_missing',
              severity: 'blocker',
              project_id: project.id,
              source_id: source.id,
              message: `项目「${project.name}」的目录「${folderDisplayTail(mappedPath)}」在「${targetMachine.id}」上不存在，请重新选择目录`,
            });
          } else if (pathStatus === 'check_failed' || pathStatus === 'not_checked') {
            blockers.push({
              code: 'path_check_failed',
              severity: 'blocker',
              project_id: project.id,
              source_id: source.id,
              message: `核对项目「${project.name}」目录失败：${pathError ?? '无法访问或核实目标目录'}`,
            });
          }
        }
      }

      folderImpacts.push({
        source_id: source.id,
        index,
        is_default: index === 0,
        path: source.path,
        action,
        mapped_path: mappedPath,
        path_status: pathStatus,
        ...(pathError ? { path_error: pathError } : {}),
      });
    }

    // Removing the default source ALWAYS requires explicit confirmation, including when it is the LAST source.
    if (selected && removedSourceIds.size > 0 && sources.length > 0 && removedSourceIds.has(sources[0]!.id)) {
      const nextFirst = sources.find((s) => !removedSourceIds.has(s.id));
      defaultSourceChanges.push({
        project_id: project.id,
        project_name: project.name,
        source_id: sources[0]!.id,
        next_default_label: nextFirst
          ? (nextFirst.kind === 'repo' ? sourceLabel(nextFirst) : folderDisplayTail(nextFirst.path))
          : null,
      });
    }

    const targetAllowedAfter = Boolean(
      targetMachine && (mList.length === 0 || mList.includes(targetMachine.uid) || machinesAction === 'replace'),
    );
    const taskImpacts: TaskReplacementImpact[] = [];
    for (const task of relatedTasks) {
      const pinned = parseTaskSourceSafe(task.source_json);
      const pinnedOldSourceId = pinned?.pinned.kind === 'folder' && pinned.pinned.machine_uid === oldUid ? pinned.source_id : null;
      // Only verified `task.machine_uid === oldUid` counts as a machine pin on this registration.
      // Legacy name-only rows (`machine_uid === null`) are NEVER auto-repinned or authorized by name.
      const pinnedOldMachine = task.machine_uid === oldUid;
      const hasUnverifiedMachinePin = Boolean(oldMachine && task.machine_id === oldMachine.id && task.machine_uid === null);
      const prefersOldMachine = Boolean(oldMachine && task.prefer_machine_id === oldMachine.id);
      const oldLogin = task.login_id ? oldLoginById.get(task.login_id) : undefined;
      const isReview = task.review_of_json !== null;
      const hasActiveRun = task.active_run_on_old > 0;
      const repinnableState = REPINNABLE_TASK_STATES.has(task.state) && task.active_run_count === 0;

      let action: TaskReplacementImpact['action'] = 'keep_history';
      if (hasActiveRun) {
        action = 'blocked_active';
      } else if (hasUnverifiedMachinePin) {
        action = 'keep_history';
        warnings.push({
          code: 'unverified_task_machine_pin',
          severity: 'warning',
          project_id: project.id,
          task_id: task.id,
          message: `未完成任务「${task.title}」仅按旧机器名固定且缺少有效登记 UID，按规则绝不自动改派或恢复授权，请在任务详情核实后手动解除固定并重新指定`,
        });
      } else if (isReview && (pinnedOldSourceId || pinnedOldMachine)) {
        action = 'frozen_review';
        warnings.push({
          code: 'frozen_review_task',
          severity: 'warning',
          project_id: project.id,
          task_id: task.id,
          message: `复核任务「${task.title}」的来源绑定已冻结，接替时保持原样`,
        });
      } else if (selected && mode === 'replace' && targetMachine && repinTasks && repinnableState) {
        if (pinnedOldSourceId) action = remappedSourceIds.has(pinnedOldSourceId) ? 'repin' : 'blocked_unremapped';
        else if (pinnedOldMachine || prefersOldMachine) action = targetAllowedAfter ? 'repin' : 'blocked_unremapped';
        else if (oldLogin) action = 'keep_login_wait_reselect';
      } else if (retireOld && (pinnedOldSourceId || pinnedOldMachine)) {
        action = 'blocked_unremapped';
      } else if (oldLogin) {
        action = 'keep_login_wait_reselect';
      }

      if (oldLogin && (action === 'repin' || action === 'keep_login_wait_reselect')) {
        warnings.push({
          code: 'task_explicit_login_waits_reselect',
          severity: 'warning',
          project_id: project.id,
          task_id: task.id,
          message: `未完成任务「${task.title}」显式指定了旧机本机登录，不会清空 login_id 或静默切换身份；旧登录退役后该任务将保持等待直至显式重选登录`,
        });
      }

      if (action === 'blocked_unremapped' && retireOld) {
        blockers.push({
          code: 'unfinished_task_unremapped',
          severity: 'blocker',
          project_id: project.id,
          task_id: task.id,
          message: `未完成任务「${task.title}」仍指向旧设备目录或固定机器，请先接替或改派该任务后再退役旧设备`,
        });
      }
      if (action === 'repin') hasAnyProjectMutation = true;

      taskImpacts.push({
        task_id: task.id,
        title: task.title,
        state: task.state,
        has_active_run: hasActiveRun,
        is_review: isReview,
        pinned_to_old_source_id: pinnedOldSourceId,
        pinned_to_old_machine: pinnedOldMachine,
        ...(hasUnverifiedMachinePin ? { has_unverified_machine_pin: true } : {}),
        prefers_old_machine: prefersOldMachine,
        pinned_to_old_login_executor: oldLogin?.executor ?? null,
        action,
      });
    }

    projectImpacts.push({
      project_id: project.id,
      project_name: project.name,
      archived: project.archived_at !== null,
      selected,
      in_machines_list: inMachinesList,
      is_sole_machine: isSoleMachine,
      other_valid_machines_count: otherValidCount,
      machines_action: machinesAction,
      folder_sources: folderImpacts,
      placement_affected: placementAffected,
      placement_mode: projectPlacementMode,
      local_access: projectLocalAccess,
      old_login_refs: oldLoginRefs,
      router_account_on_old_login: projectRouterOnOldLogin,
      lead_impacts: leadImpacts,
      unfinished_tasks: taskImpacts,
    });
  }

  if (!oldMachine && projectImpacts.length === 0 && desktopClientCount === 0) {
    throw new InputError('这条旧设备登记已不存在，且没有任何项目、任务或未撤销桌面端引用它');
  }

  // Machine scope L2 boundary: replacement NEVER executes raw UPDATE project.machines_json.
  // Every scope change (replace, remove, widen_all) must complete through L2 project.machines.update first.
  if (machineScopeHandoffs.length > 0) {
    const names = machineScopeHandoffs.map((h) => h.project_name).join('、');
    blockers.push({
      code: 'machine_scope_requires_l2',
      severity: 'blocker',
      message: `以下项目的常驻机器范围变更必须先经独立 L2 审批（project.machines.update）完成：${names}。请先发起并批准对应 L2 提案，再重新核对并完成接替`,
    });
  }

  // Placement & controller hard safety boundary (R-02): replacement NEVER mutates placement_machines_json
  // or local_access directly. Any placement/controller reference blocks retirement until updated via L2 agent.placement.set.
  if (placementHandoffs.length > 0) {
    const hasController = placementHandoffs.some((h) => h.local_access === 'controller');
    const scopes = placementHandoffs
      .map((h) => {
        const label = h.scope_kind === 'lead' ? `${h.project_name} / ${h.lead_name}` : h.project_name;
        return h.local_access === 'controller' ? `${label}（controller）` : `${label}（只读）`;
      })
      .join('、');
    if (retireOld || (!oldMachine && mode === 'retire')) {
      blockers.push({
        code: 'placement_requires_l2',
        severity: 'blocker',
        message: hasController
          ? `以下范围仍配置了旧设备托管且含本机执行权（controller）：${scopes}。接替与退役绝不直接改写放置或继承 controller，请先在项目「执行与模型」通过 agent.placement.set 完成独立 L2 放置审批后再退役`
          : `以下范围的运行放置仍引用旧设备：${scopes}。所有放置变更一律走独立 L2 审批（agent.placement.set），请先在项目「执行与模型」完成调整后再退役`,
      });
    } else {
      warnings.push({
        code: 'placement_not_migrated',
        severity: 'warning',
        message: hasController
          ? `本次接替不会修改 ${scopes} 的运行放置或转移本机执行权（controller）；请随后在项目「执行与模型」通过 agent.placement.set 独立 L2 审批并调整放置`
          : `本次接替不会修改 ${scopes} 的运行放置；请随后在项目「执行与模型」通过 agent.placement.set 独立 L2 审批调整放置后再退役旧设备`,
      });
    }
  }

  if (retireOld && oldMachine) {
    if (activeRuns > 0) {
      blockers.push({ code: 'active_runs', severity: 'blocker', message: `旧设备仍有 ${activeRuns} 个运行中的任务轮次，不能强删或假装停机，请等待轮次结束或结算` });
    }
    if (oldObs!.connected && oldObs!.reportedRuns > 0) {
      blockers.push({ code: 'reported_runs', severity: 'blocker', message: `旧设备当前回报仍有 ${oldObs!.reportedRuns} 个存活进程，请等待空闲后再退役` });
    }
    if (oldObs!.reportedUnknown > 0) {
      blockers.push({ code: 'reported_unknown', severity: 'blocker', message: `旧设备有 ${oldObs!.reportedUnknown} 个进程状态无法核实，请先核实后再退役` });
    }
    if (oldObs!.reservedBytes > 0) {
      blockers.push({ code: 'pending_output', severity: 'blocker', message: '旧设备仍有待回收/未传出的输出预留，必须先完成输出保全后才能退役' });
    }
    if (undisposedOutputs > 0) {
      blockers.push({ code: 'undisposed_outputs', severity: 'blocker', message: `旧设备仍有 ${undisposedOutputs} 条未处置的轮次输出记录，必须先完成输出处置后才能退役` });
    }
    if (oldObs!.unknownOutputSources > 0) {
      blockers.push({ code: 'unknown_output_sources', severity: 'blocker', message: `旧设备有 ${oldObs!.unknownOutputSources} 项来源不明的待传输出，暂不允许自动清理或退役` });
    }
    if (pendingLeadStops > 0) {
      blockers.push({ code: 'pending_lead_stops', severity: 'blocker', message: `旧设备仍有 ${pendingLeadStops} 条未决的远程负责人停止请求（lead_stop），请等待停止核实或超时后再退役` });
    }
    if (outputState === 'offline_unknown') {
      warnings.push({ code: 'offline_output_unknown', severity: 'warning', message: '旧设备当前离线，主机无法核实其本机是否残留未传出输出；退役只会撤销登记，不会假装已在离线设备上停机' });
    }
    if (unreadRuns > 0) {
      warnings.push({ code: 'unread_rounds', severity: 'warning', message: `旧设备有 ${unreadRuns} 轮按失联结束且结果未交回的历史轮次，历史记录将继续保留` });
    }
  } else if (!oldMachine && (activeRuns > 0 || undisposedOutputs > 0 || pendingLeadStops > 0)) {
    if (activeRuns > 0) blockers.push({ code: 'active_runs', severity: 'blocker', message: `旧登记仍有 ${activeRuns} 个未结束轮次，请先完成结算` });
    if (undisposedOutputs > 0) blockers.push({ code: 'undisposed_outputs', severity: 'blocker', message: `旧登记仍有 ${undisposedOutputs} 条未处置输出，请先完成处置` });
    if (pendingLeadStops > 0) blockers.push({ code: 'pending_lead_stops', severity: 'blocker', message: `旧登记仍有 ${pendingLeadStops} 条未决停止请求，请稍后再清理` });
  }

  const hostMachineBound = readHostMachineUid(db) === oldUid;
  if (hostMachineBound) {
    warnings.push({ code: 'host_machine_binding', severity: 'warning', message: '旧登记曾绑定为主机本机节点；若主机已重装，请在本机重新执行本机接入以恢复绑定，不会将其他机器误绑定为主机' });
  }
  if (oldLogins.length > 0) {
    warnings.push({ code: 'local_logins_not_copied', severity: 'warning', message: `旧设备上的 ${oldLogins.length} 条本机执行器登录不会复制到新设备，退役后将清除其旧绑定` });
  }
  if (oldMachine?.externalIsolationTrust) {
    warnings.push({ code: 'isolation_trust_not_copied', severity: 'warning', message: '旧设备的外部隔离信任配置不会复制到新设备，请在新设备单独核验并开启' });
  }
  const willRevokeDesktopClients = desktopClientCount > 0 && ((Boolean(oldMachine) && retireOld) || (!oldMachine && mode === 'retire'));
  if (desktopClientCount > 0) {
    if (willRevokeDesktopClients) {
      if (!planMeta.canRevokeDesktopBindings) {
        blockers.push({
          code: 'desktop_client_revoke_unavailable',
          severity: 'blocker',
          message: `旧登记仍绑定了 ${desktopClientCount} 个未撤销的桌面端设备，当前服务尚未接入桌面端撤销接口（依赖 #225），为防止清理后留下可用旧绑定，暂不允许结案`,
        });
      } else {
        warnings.push({
          code: 'desktop_clients_not_copied',
          severity: 'warning',
          message: `旧登记关联了 ${desktopClientCount} 个桌面端绑定；本次确认清理后将经桌面端撤销接口仅撤销该旧登记的绑定，绝不复制到新设备或影响同名新设备及其他设备`,
        });
      }
    } else if (!oldMachine && mode === 'replace') {
      blockers.push({
        code: 'stale_desktop_client_requires_cleanup',
        severity: 'blocker',
        message: planMeta.canRevokeDesktopBindings
          ? `该已注销旧登记仍绑定了 ${desktopClientCount} 个未撤销的桌面端设备；接替模式不会悄悄遗漏或静默扩大撤销范围，请先切换至「单独退役 / 清理」确认撤销旧登记的桌面端绑定，再继续接替`
          : `该已注销旧登记仍绑定了 ${desktopClientCount} 个未撤销的桌面端设备；接替模式不会悄悄遗漏或静默扩大撤销范围，且当前服务尚未接入桌面端撤销接口（依赖 #225），请待接入后先经「单独退役 / 清理」撤销旧绑定再继续接替`,
      });
    } else {
      warnings.push({
        code: 'desktop_clients_not_copied',
        severity: 'warning',
        message: `旧设备关联了 ${desktopClientCount} 个桌面端绑定，接替不会复制或继承设备信任，也不会误撤销仍保留的旧设备绑定`,
      });
    }
  }
  const skillBindingCount = oldMachine ? skillBindingCountFor(db, oldMachine.id) : 0;
  if (retireOld && skillBindingCount > 0) {
    warnings.push({ code: 'skill_bindings_pruned', severity: 'warning', message: `退役旧设备将移除 ${skillBindingCount} 条指向旧设备的目录技能定向范围` });
  }

  const historyMeta = oldMachine ? null : (lookupHistoryMeta(db, [oldUid]).get(oldUid) ?? null);
  const totalRunsOnOld = oldMachine
    ? (db.get<{ n: number }>('SELECT count(*) AS n FROM run WHERE machine_id = ?', oldMachine.id)?.n ?? 0)
    : (db.get<{ n: number }>(`SELECT count(*) AS n FROM run WHERE json_valid(snapshot_json) AND json_extract(snapshot_json, '$.machine_uid') = ?`, oldUid)?.n ?? 0);
  const completedTasksOnOld = oldMachine
    ? (db.get<{ n: number }>(`SELECT count(DISTINCT r.task_id) AS n FROM run r JOIN task t ON t.id = r.task_id WHERE r.machine_id = ? AND t.state IN ('done', 'abandoned')`, oldMachine.id)?.n ?? 0)
    : (db.get<{ n: number }>(`SELECT count(DISTINCT r.task_id) AS n FROM run r JOIN task t ON t.id = r.task_id WHERE json_valid(r.snapshot_json) AND json_extract(r.snapshot_json, '$.machine_uid') = ? AND t.state IN ('done', 'abandoned')`, oldUid)?.n ?? 0);

  const statePayload = {
    // A different installation can replace one the operator saw without changing the count.
    desktopBindings,
    old: oldMachine
      ? {
        kind: 'active', uid: oldMachine.uid, id: oldMachine.id, nodeId: oldMachine.nodeId, leftAt: oldMachine.leftAt ?? null,
        connected: oldObs!.connected, reportedRuns: oldObs!.reportedRuns, reportedUnknown: oldObs!.reportedUnknown,
        outputReported: oldObs!.outputReported, reservedBytes: oldObs!.reservedBytes, unknownOutputSources: oldObs!.unknownOutputSources,
        activeRuns, unreadRuns, undisposedOutputs, pendingLeadStops,
        logins: oldLogins.map((l) => l.id), hasTrust: Boolean(oldMachine.externalIsolationTrust), desktopClientCount, hostMachineBound,
      }
      : { kind: 'stale', uid: oldUid, activeRuns, undisposedOutputs, pendingLeadStops, desktopClientCount, hostMachineBound },
    target: targetMachine
      ? { uid: targetMachine.uid, id: targetMachine.id, nodeId: targetMachine.nodeId, leftAt: targetMachine.leftAt ?? null, connected: targetObs!.connected, platform: targetMachine.platform ?? null }
      : null,
    projects: [...projectRows.values()].sort((a, b) => a.id.localeCompare(b.id)).map((p) => ({
      id: p.id,
      machines_json: p.machines_json,
      logins_json: p.logins_json,
      sources_json: p.sources_json,
      placement_mode: p.placement_mode,
      placement_machines_json: p.placement_machines_json,
      offline_policy: p.offline_policy,
      local_access: p.local_access,
      router_account: p.router_account,
      leads: (leadsByProject.get(p.id) ?? []).map((l) => ({
        id: l.id,
        placement_mode: l.placement_mode,
        placement_machines_json: l.placement_machines_json,
        offline_policy: l.offline_policy,
        local_access: l.local_access,
        router_account: l.router_account,
        default_machine_id: l.default_machine_id,
      })),
    })),
    tasks: allUnfinished
      .filter((t) => t.project_id !== null && projectRows.has(t.project_id))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((t) => ({
        id: t.id, revision: t.revision, state: t.state, source_json: t.source_json,
        machine_id: t.machine_id, machine_uid: t.machine_uid, prefer_machine_id: t.prefer_machine_id, login_id: t.login_id,
        active_run_count: t.active_run_count, active_run_on_old: t.active_run_on_old,
      })),
    verified_paths: [...verifiedPaths.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => ({ key, status: entry.status })),
  };

  const requiresL2Confirm = hasAnyProjectMutation || willRevokeDesktopClients;
  const decisionPayload = {
    actor,
    mode,
    old_uid: oldUid,
    target_uid: targetMachine?.uid ?? null,
    retire_old: retireOld,
    repin_unfinished_tasks: repinTasks,
    requires_l2_confirm: requiresL2Confirm,
    requires_offline_output_ack: retireOld && outputState === 'offline_unknown',
    projects: [...projectImpacts]
      .sort((a, b) => a.project_id.localeCompare(b.project_id))
      .map((p) => ({
        project_id: p.project_id,
        selected: p.selected,
        machines_action: p.machines_action,
        old_login_refs: p.old_login_refs.map((l) => l.id).sort(),
        folder_sources: p.folder_sources.map((f) => ({
          source_id: f.source_id,
          is_default: f.is_default,
          action: f.action,
          mapped_path: f.mapped_path,
          path_status: f.path_status,
        })),
        tasks: p.unfinished_tasks.map((t) => ({ task_id: t.task_id, action: t.action })).sort((a, b) => a.task_id.localeCompare(b.task_id)),
      })),
    machine_scope_handoffs: machineScopeHandoffs.map((h) => ({
      project_id: h.project_id,
      machines_action: h.machines_action,
      after_machines: h.after_machines,
    })),
    placement_handoffs: placementHandoffs.map((h) => ({
      scope_kind: h.scope_kind,
      project_id: h.project_id,
      lead_id: h.lead_id,
      placement_mode: h.placement_mode,
      local_access: h.local_access,
      is_sole_candidate: h.is_sole_candidate,
      is_default_machine: h.is_default_machine,
    })),
    widen_projects: [...widenProjects].sort((a, b) => a.project_id.localeCompare(b.project_id)).map((w) => w.project_id),
    default_source_changes: [...defaultSourceChanges]
      .sort((a, b) => a.project_id.localeCompare(b.project_id))
      .map((d) => ({ project_id: d.project_id, source_id: d.source_id, next_default_label: d.next_default_label })),
  };

  const stateFingerprint = sha256Json(statePayload);
  const decisionHash = sha256Json(decisionPayload);
  const planFingerprint = sha256Json({ actor, state_fingerprint: stateFingerprint, decision_hash: decisionHash });
  const nowMs = planMeta.nowMs ?? Date.now();
  const planId = planMeta.planId ?? `mrp_${planFingerprint.slice(0, 20)}`;

  const oldName = oldMachine
    ? (oldMachine.note?.trim() || oldMachine.id)
    : staleDisplayName({ last_known_name: historyMeta?.lastKnownName ?? null, last_known_host: historyMeta?.lastKnownHost ?? null }, '已注销的旧设备');

  const requiresOfflineOutputAck = retireOld && outputState === 'offline_unknown';
  const confirmedWidenSet = new Set(request.confirm_widen_projects ?? []);
  const confirmedDefaultSet = new Set(request.confirm_default_changes ?? []);
  const confirmed = (!requiresL2Confirm || request.confirm_l2_changes === true)
    && (!requiresOfflineOutputAck || request.acknowledge_offline_output_risk === true)
    && widenProjects.every((p) => confirmedWidenSet.has(p.project_id))
    && defaultSourceChanges.every((d) => confirmedDefaultSet.has(d.project_id));

  const preview: MachineReplacementPreview = {
    plan_id: planId,
    plan_fingerprint: planFingerprint,
    decision_hash: decisionHash,
    state_fingerprint: stateFingerprint,
    expires_at: new Date(nowMs + PLAN_TTL_MS).toISOString(),
    confirmed,
    mode,
    retire_old: retireOld,
    repin_unfinished_tasks: repinTasks,
    old_registration: {
      uid: oldUid,
      kind: oldMachine ? 'active' : 'stale',
      id: oldMachine?.id ?? null,
      name: oldName,
      host: oldMachine?.host ?? historyMeta?.lastKnownHost ?? null,
      connected: oldObs?.connected ?? false,
      last_seen_at: oldObs?.lastSeenAt ?? null,
      deleted_at: historyMeta?.deletedAt ?? null,
      host_machine_bound: hostMachineBound,
      has_isolation_trust: Boolean(oldMachine?.externalIsolationTrust),
      desktop_client_count: desktopClientCount,
      skill_binding_count: skillBindingCount,
      machine_logins: oldLogins.map((l) => ({ id: l.id, executor: l.executor, name: machineLoginName(l.machine_id, l.executor) })),
      output_state: outputState,
      active_runs: activeRuns,
      reported_runs: oldObs?.reportedRuns ?? 0,
      reported_unknown: oldObs?.reportedUnknown ?? 0,
      unread_runs: unreadRuns,
      reserved_bytes: oldObs?.reservedBytes ?? 0,
      unknown_output_sources: oldObs?.unknownOutputSources ?? 0,
    },
    target_machine: targetMachine
      ? {
        uid: targetMachine.uid,
        id: targetMachine.id,
        name: targetMachine.note?.trim() || targetMachine.id,
        host: targetMachine.host,
        connected: targetObs!.connected,
        platform: targetMachine.platform ?? null,
        executors: [...targetObs!.executors],
      }
      : null,
    projects: projectImpacts,
    machine_scope_handoffs: machineScopeHandoffs,
    placement_handoffs: placementHandoffs,
    blockers,
    warnings,
    requires_l2_confirm: requiresL2Confirm,
    requires_offline_output_ack: retireOld && outputState === 'offline_unknown',
    widen_projects: widenProjects,
    default_source_changes: defaultSourceChanges,
    historical_summary: { total_runs_on_old: totalRunsOnOld, completed_tasks_on_old: completedTasksOnOld },
    not_copied: [...NOT_COPIED_ITEMS],
    can_apply: blockers.length === 0,
  };

  const desktopInstallIds = new Set(desktopBindings.map(binding => binding.install_id));
  return { preview, oldMachine, targetMachine, oldMatchSet, oldLoginIds, desktopInstallIds, projectRows, leadRows: leadsByProject, taskRows };
}
