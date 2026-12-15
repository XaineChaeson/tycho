// Strict eligibility verification and atomic single-use CAS recovery for held tasks
// blocked specifically by an executor environment error (architecture contract §5.2, M-04).
// Shared across Direct HTTP repair, L2 config proposals, diagnostics, and recheck listeners
// so registration and consumption enforce identical scope, identity, revision, authoritative
// hold epoch, positive target/fault-origin proof, and authorization checks.
import { ADAPTERS } from '../adapters/all.ts';
import { isRouterExecutor } from '../adapters/access.ts';
import { registry } from '../adapters/registry.ts';
import { classifyBlockingLayer } from '../shared/dispatch-diagnostics.ts';
import type { RecoveryIntent } from '../shared/executor-updates.ts';
import { classifyTaskWaitCategory, type TaskWaitCategory } from '../shared/task-semantics.ts';
import type { NodeExecutorReport, NodeExecutorStatus } from '../shared/node-protocol.ts';
import type { HeldTaskClassificationFacts, RepairStore } from './executor-repair-store.ts';
import { ownLoginHere, unusableHere } from './executor-status.ts';
import type { Ctx, Ledger, TaskRow } from './ledger.ts';

export const OWNER_CONFIRM_HOLD_RE = /备份恢复待确认|目标、范围、验收或代码来源已变更|请确认后继续|待主人确认|需要主人|审批|请拍板|等待确认/;
export const SOURCE_ERROR_RE = /没能把仓库|克隆仓库|签不出提交|签不出它的 HEAD|代码来源|不是一个可以接着做的仓库|文件夹.*(?:不存在|不可写|读不了)|git_clone|source_error|代码目录不可用|仓库来源/i;
const AUTH_ONLY_HOLD_RE = /未登录|尚未登录|鉴权失败|401|凭据失效|授权过期|登录失效|unauthorized|authentication failed|not logged in/i;
const POLICY_HOLD_RE = /熔断|项目已暂停|服务已暂停|额度已耗尽|歇息|撤权|执行隔离拒绝|host_typed_query_only/;
const UNRELATED_TECH_HOLD_RE = /回执无法解析|进程退出码|未能并入主线|连续\s*\d+\s*次执行都丢失|等待要求冲突|输出超限|已中断|启动网络|网络断开|无法并入/;
const EXECUTOR_ENV_HOLD_RE = /未检测到|未安装|没装|找不到.{0,24}(?:命令|可执行|执行器|cli)|缺少.{0,12}运行库|版本核对失败|版本不可用|版本过低|版本损坏|命令核对超时|命令启动失败|仅检测到桌面应用|只检测到桌面应用|执行器.{0,16}(?:不可用|异常|损坏|缺失)|不可用（[^）]*(?:版本|运行库|权限|超时|启动|桌面|没装|未装|缺失|退出)[^）]*）|启动命令为空|executor.{0,20}(?:missing|not found|unusable|broken|runtime|version)|command_missing|probe_failure|worker_issue|0xc0000135/i;

const HOLD_EXIT_ACTIONS = new Set([
  'task.resume',
  'task.rework',
  'task.continue',
  'task.queue',
  'task.wake',
  'task.ask',
  'task.schedule',
  'task.timer',
  'task.auto_continue',
  'task.early_failover',
  'task.accept',
  'task.abandon',
  'task.conclude',
  'task.revert_ready',
  'run.create',
]);

export function looksLikeSourceError(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.trim() !== '' && SOURCE_ERROR_RE.test(reason);
}

export function repairTarget(
  ledger: Pick<Ledger, 'composerMachines'>,
  project: string,
  uid: unknown,
  executor: unknown,
  options?: { allowAnyAdapter?: boolean },
) {
  if (typeof executor !== 'string') return;
  const validExecutor = options?.allowAnyAdapter ? Boolean(registry.get(executor)) : isRouterExecutor(executor);
  if (!validExecutor) return;
  try {
    return ledger.composerMachines(project).find(
      (m) => m.uid === uid && !m.drainAt && !m.ephemeral && !m.poolId
        && (!m.scope?.executors || m.scope.executors.includes(executor)),
    );
  } catch {
    return;
  }
}

export interface AuthoritativeHoldEvent {
  kind: 'task_hold' | 'run_settle';
  seq: number;
  actor: string;
  reason: string;
  runId: string | null;
}

function parseChangeDetail(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

// Resolve the exact server-authoritative hold event in `change` (ordered by AUTOINCREMENT `seq`)
// that accounts for the task's current `held` state. Returns null when no trailing authoritative
// hold transition exists (e.g. already exited `held` without a newer hold, or missing audit row).
export function authoritativeHoldEvent(
  ledger: Pick<Ledger, 'listChanges'>,
  task: Pick<TaskRow, 'id'> & Partial<Pick<TaskRow, 'reason'>>,
): AuthoritativeHoldEvent | null {
  const changes = ledger.listChanges({ taskId: task.id });
  let activeHold: AuthoritativeHoldEvent | null = null;
  for (const row of changes) {
    if (row.action === 'task.hold') {
      const detail = parseChangeDetail(row.detail_json);
      const reason = typeof detail.reason === 'string' ? detail.reason : (task.reason ?? '');
      activeHold = {
        kind: 'task_hold',
        seq: row.seq,
        actor: row.actor,
        reason,
        runId: null,
      };
      continue;
    }
    if (row.action === 'run.settle') {
      const detail = parseChangeDetail(row.detail_json);
      if (detail.task_state === 'held') {
        activeHold = {
          kind: 'run_settle',
          seq: row.seq,
          actor: row.actor,
          reason: task.reason ?? '',
          runId: row.run_id ?? null,
        };
      } else {
        activeHold = null;
      }
      continue;
    }
    if (row.action === 'run.settle_late') {
      const detail = parseChangeDetail(row.detail_json);
      if (detail.reason === 'revision') activeHold = null;
      continue;
    }
    if (HOLD_EXIT_ACTIONS.has(row.action)) {
      activeHold = null;
    }
  }
  if (!activeHold || !Number.isSafeInteger(activeHold.seq) || activeHold.seq <= 0) {
    return null;
  }
  return activeHold;
}

export function taskHoldEpoch(
  ledger: Pick<Ledger, 'listChanges'>,
  taskId: string,
): number | null {
  return authoritativeHoldEvent(ledger, { id: taskId })?.seq ?? null;
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsToken(text: string | null | undefined, token: string): boolean {
  if (!text || !token) return false;
  return new RegExp(`(^|[^a-z0-9_.-])${escapeRe(token)}([^a-z0-9_.-]|$)`, 'i').test(text);
}

function executorAliases(executor: string): string[] {
  const out = [executor];
  const cmd = ADAPTERS[executor]?.probe?.command;
  if (typeof cmd === 'string' && cmd.trim() && cmd.trim().toLowerCase() !== executor.toLowerCase()) {
    out.push(cmd.trim());
  }
  return out;
}

function reasonMentionsExecutor(reason: string | null | undefined, executor: string): boolean {
  if (!reason) return false;
  return executorAliases(executor).some((alias) => textMentionsToken(reason, alias));
}

function reasonNamesDifferentExecutor(reason: string | null | undefined, executor: string): boolean {
  if (!reason) return false;
  if (reasonMentionsExecutor(reason, executor)) return false;
  for (const other of Object.keys(ADAPTERS)) {
    if (other === executor) continue;
    if (reasonMentionsExecutor(reason, other)) return true;
  }
  return false;
}

function extractNamedMachines(reason: string | null | undefined): string[] {
  if (!reason) return [];
  const names: string[] = [];
  const re = /(?:机器|节点|machine)\s+([A-Za-z0-9][A-Za-z0-9._-]{0,63})/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(reason)) !== null) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

function parseRunErrorJson(raw: string | null | undefined): {
  workerNotStarted?: string;
  notStartedPhase?: string;
  reason?: string;
} {
  if (!raw) return {};
  if (!raw.startsWith('{')) return { reason: raw };
  try {
    const parsed = JSON.parse(raw) as {
      worker_not_started?: unknown;
      not_started?: unknown;
      not_started_phase?: unknown;
      reason?: unknown;
      message?: unknown;
    };
    const wns = typeof parsed.worker_not_started === 'string'
      ? parsed.worker_not_started
      : typeof parsed.not_started === 'string'
        ? parsed.not_started
        : undefined;
    return {
      ...(wns ? { workerNotStarted: wns } : {}),
      ...(typeof parsed.not_started_phase === 'string' ? { notStartedPhase: parsed.not_started_phase } : {}),
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : typeof parsed.message === 'string' ? { reason: parsed.message } : {}),
    };
  } catch {
    return { reason: raw };
  }
}

export type RecoveryEligibilityLedger = Pick<
  Ledger,
  'getTask' | 'composerMachines' | 'listChanges' | 'listApprovals'
> & Partial<Pick<
  Ledger,
  | 'getMachine'
  | 'getProject'
  | 'getAccount'
  | 'listAccounts'
  | 'listMachineLogins'
  | 'getMachineLogin'
  | 'loginPool'
  | 'listRuns'
  | 'dispatchConditions'
  | 'scopePaused'
  | 'repairStore'
>>;

export type { HeldTaskClassificationFacts };

// Single-source held-task wait classifier shared by batched views and direct `classifyHeldTask` callers.
export function classifyHeldTaskFromFacts(
  task: Pick<TaskRow, 'state' | 'reason'>,
  facts: HeldTaskClassificationFacts,
): TaskWaitCategory {
  if (task.state !== 'held') {
    return task.state === 'waiting_person' ? 'needs_owner_approval' : 'env_waiting';
  }
  return classifyTaskWaitCategory({
    state: task.state,
    reason: task.reason,
    holdActor: facts.holdActor,
    hasOpenApproval: facts.hasOpenApproval,
    isOwnerConfirmReason: OWNER_CONFIRM_HOLD_RE.test(task.reason ?? ''),
    isOwnerPauseReason: task.reason === '主人暂停',
    hasPendingAutoRecovery: facts.hasPendingAutoRecovery,
  });
}

export function classifyHeldTask(
  ledger: Pick<Ledger, 'listChanges' | 'listApprovals'> & Partial<Pick<Ledger, 'repairStore'>>,
  task: Pick<TaskRow, 'id' | 'state' | 'reason'>,
  options?: { repairStore?: Pick<RepairStore, 'pending'>; ignorePendingRecovery?: boolean },
): TaskWaitCategory {
  if (task.state !== 'held') {
    return task.state === 'waiting_person' ? 'needs_owner_approval' : 'env_waiting';
  }
  if (!options?.repairStore && ledger.repairStore?.heldClassificationFacts) {
    const facts = ledger.repairStore.heldClassificationFacts([task.id]).get(task.id);
    if (facts) {
      return classifyHeldTaskFromFacts(task, {
        ...facts,
        hasPendingAutoRecovery: options?.ignorePendingRecovery ? false : facts.hasPendingAutoRecovery,
      });
    }
  }
  const openApprovals = ledger.listApprovals(task.id).filter((a) => a.state === 'open');
  const changes = ledger.listChanges({ taskId: task.id });
  const lastHold = [...changes].reverse().find((c) => c.action === 'task.hold');
  const store = options?.repairStore ?? ledger.repairStore;
  const recovery = options?.ignorePendingRecovery ? undefined : store?.pending(task.id);
  return classifyHeldTaskFromFacts(task, {
    holdActor: lastHold?.actor ?? null,
    hasOpenApproval: openApprovals.length > 0,
    hasPendingAutoRecovery: Boolean(recovery),
  });
}

function loginAllowedForTaskRecovery(
  ledger: RecoveryEligibilityLedger,
  task: Pick<TaskRow, 'project_id' | 'login_id'>,
  machine: { id: string; uid: string },
  executor: string,
  recheckStatus?: NodeExecutorStatus,
): { ok: boolean; pinnedExecutor: string | null; pinnedMachine: string | null } {
  const projectId = task.project_id;
  if (!projectId) return { ok: false, pinnedExecutor: null, pinnedMachine: null };
  let loginMode: string | undefined;
  try {
    const project = ledger.getProject?.(projectId);
    if (project?.archived_at) return { ok: false, pinnedExecutor: null, pinnedMachine: null };
    loginMode = project?.login_mode;
  } catch {
    return { ok: false, pinnedExecutor: null, pinnedMachine: null };
  }

  const allowedIds = loginMode && loginMode !== 'all' && ledger.loginPool
    ? new Set(ledger.loginPool({ project_id: projectId }, true).ids)
    : null;

  if (task.login_id) {
    const account = ledger.getAccount?.(task.login_id);
    const machineLogin = ledger.listMachineLogins?.().find((ml) => ml.id === task.login_id);
    const matched = account ?? machineLogin;
    if (!matched) return { ok: false, pinnedExecutor: null, pinnedMachine: null };
    if (matched.executor !== executor) return { ok: false, pinnedExecutor: matched.executor, pinnedMachine: machineLogin?.machine ?? null };
    if (allowedIds && !allowedIds.has(task.login_id)) return { ok: false, pinnedExecutor: matched.executor, pinnedMachine: machineLogin?.machine ?? null };
    if (machineLogin) {
      if (machineLogin.machine && machineLogin.machine !== machine.id) {
        return { ok: false, pinnedExecutor: matched.executor, pinnedMachine: machineLogin.machine };
      }
      if (recheckStatus && !ownLoginHere(recheckStatus)) {
        return { ok: false, pinnedExecutor: matched.executor, pinnedMachine: machineLogin.machine ?? null };
      }
    }
    return { ok: true, pinnedExecutor: matched.executor, pinnedMachine: machineLogin?.machine ?? null };
  }

  if (allowedIds) {
    const accounts = ledger.listAccounts?.() ?? [];
    const machineLogins = ledger.listMachineLogins?.() ?? [];
    const hasManaged = accounts.some((a) => allowedIds.has(a.id) && a.executor === executor);
    const hasLocal = machineLogins.some((ml) => allowedIds.has(ml.id) && ml.executor === executor && ml.machine === machine.id);
    if (!hasManaged && !hasLocal) return { ok: false, pinnedExecutor: null, pinnedMachine: null };
    if (!hasManaged && hasLocal && recheckStatus && !ownLoginHere(recheckStatus)) {
      return { ok: false, pinnedExecutor: null, pinnedMachine: null };
    }
  } else if (recheckStatus && recheckStatus.logged_in === false && !ownLoginHere(recheckStatus)) {
    const hasManaged = (ledger.listAccounts?.() ?? []).some((a) => a.executor === executor);
    if (!hasManaged) return { ok: false, pinnedExecutor: null, pinnedMachine: null };
  }
  return { ok: true, pinnedExecutor: null, pinnedMachine: null };
}

function checkExclusionPatterns(text: string | null | undefined, executor: string): string | null {
  if (!text) return null;
  if (text === '主人暂停' || OWNER_CONFIRM_HOLD_RE.test(text)) return 'owner_hold';
  if (looksLikeSourceError(text)) return 'source_error';
  if (AUTH_ONLY_HOLD_RE.test(text)) return 'auth_error';
  if (POLICY_HOLD_RE.test(text)) return 'policy_error';
  if (UNRELATED_TECH_HOLD_RE.test(text)) return 'unrelated_technical_hold';
  if (reasonNamesDifferentExecutor(text, executor)) return 'different_executor';
  return null;
}

export function evaluateHeldTaskRecoveryEligibility(options: {
  ledger: RecoveryEligibilityLedger;
  task: TaskRow;
  projectId: string;
  machineUid: string;
  nodeId: string;
  executor: string;
  expectedRevision?: number;
  blockedEpoch?: number;
  currentBrokenStatus?: NodeExecutorStatus | null;
  recheckStatus?: NodeExecutorStatus;
}): { ok: true; machineId: string; blockedEpoch: number } | { ok: false; reason: string } {
  const { ledger, task, projectId, machineUid, nodeId, executor } = options;
  if (!task.project_id || task.project_id !== projectId) return { ok: false, reason: 'project_mismatch' };
  if (task.state !== 'held') return { ok: false, reason: 'not_held' };
  const expectedRevision = options.expectedRevision ?? task.revision;
  if (task.revision !== expectedRevision) return { ok: false, reason: 'revision_mismatch' };

  const conditions = ledger.dispatchConditions?.();
  if (conditions && (conditions.degraded || conditions.recovering || conditions.paused)) {
    return { ok: false, reason: 'host_blocked' };
  }
  if (ledger.scopePaused?.(task.project_id, task.lead_id ?? null)) {
    return { ok: false, reason: 'scope_paused' };
  }

  // 1. Authoritative server-side hold record & exact monotonic epoch binding.
  const authHold = authoritativeHoldEvent(ledger, task);
  if (!authHold) return { ok: false, reason: 'unverifiable_hold_epoch' };
  if (options.blockedEpoch !== undefined) {
    if (!Number.isSafeInteger(options.blockedEpoch) || options.blockedEpoch <= 0) {
      return { ok: false, reason: 'invalid_epoch' };
    }
    if (options.blockedEpoch < authHold.seq) return { ok: false, reason: 'stale_hold_epoch' };
    if (options.blockedEpoch > authHold.seq) return { ok: false, reason: 'future_hold_epoch' };
  } else if (options.recheckStatus !== undefined) {
    return { ok: false, reason: 'missing_blocked_epoch' };
  }
  const consumed = ledger.repairStore?.consumedEpoch?.(task.id);
  if (typeof consumed === 'number' && consumed >= authHold.seq) {
    return { ok: false, reason: 'epoch_already_consumed' };
  }

  // 2. Exclude owner pauses, approvals, confirmations, and non-env holds.
  const openApprovals = ledger.listApprovals(task.id).filter((a) => a.state === 'open');
  if (openApprovals.length > 0) return { ok: false, reason: 'open_approval' };
  const baseHoldKind = classifyHeldTask(ledger, task, { ignorePendingRecovery: true });
  if (baseHoldKind === 'owner_paused' || baseHoldKind === 'needs_owner_approval') {
    return { ok: false, reason: baseHoldKind };
  }

  // 3. Machine & login authorization checks.
  const authorized = repairTarget(ledger, projectId, machineUid, executor, { allowAnyAdapter: true });
  if (!authorized || authorized.nodeId !== nodeId) {
    return { ok: false, reason: 'machine_unauthorized_or_changed' };
  }
  if (task.machine_uid && task.machine_uid !== machineUid) return { ok: false, reason: 'task_pinned_other_machine_uid' };
  if (task.machine_id && task.machine_id !== authorized.id) return { ok: false, reason: 'task_pinned_other_machine' };

  const loginCheck = loginAllowedForTaskRecovery(ledger, task, authorized, executor, options.recheckStatus);
  if (!loginCheck.ok) {
    return { ok: false, reason: 'login_or_executor_mismatch' };
  }

  // 4. POSITIVE fault-origin & target-binding proof for THIS specific authoritative hold.
  if (authHold.kind === 'run_settle') {
    const runs = ledger.listRuns?.(task.id) ?? [];
    const holdRun = authHold.runId ? runs.find((r) => r.id === authHold.runId) : undefined;
    if (!holdRun) return { ok: false, reason: 'missing_hold_run' };
    const err = parseRunErrorJson(holdRun.error_json);
    if (!err.workerNotStarted || !err.workerNotStarted.trim()) {
      return { ok: false, reason: 'run_started_or_unrelated_failure' };
    }
    if (err.notStartedPhase && err.notStartedPhase !== 'executor' && err.notStartedPhase !== 'launch') {
      return { ok: false, reason: `not_started_phase_${err.notStartedPhase}` };
    }
    const excluded = checkExclusionPatterns(err.workerNotStarted, executor)
      ?? checkExclusionPatterns(task.reason, executor);
    if (excluded) return { ok: false, reason: excluded };
    if (!EXECUTOR_ENV_HOLD_RE.test(err.workerNotStarted)) {
      return { ok: false, reason: 'uncorroborated_hold_origin' };
    }
    // Positive machine & executor corroboration from the failed-to-start run itself.
    let snap: { executor?: unknown; machine_uid?: unknown; node_id?: unknown } = {};
    try {
      const parsed = JSON.parse(holdRun.snapshot_json);
      if (parsed && typeof parsed === 'object') snap = parsed as typeof snap;
    } catch { /* ignore */ }
    if (typeof snap.machine_uid === 'string' && snap.machine_uid !== machineUid) {
      return { ok: false, reason: 'hold_run_other_machine_uid' };
    }
    if (typeof snap.node_id === 'string' && snap.node_id !== nodeId) {
      return { ok: false, reason: 'hold_run_other_node' };
    }
    const runMachineId = holdRun.machine_id ?? holdRun.host;
    if (runMachineId !== authorized.id) {
      return { ok: false, reason: 'hold_run_other_machine' };
    }
    const runLoginExec = holdRun.login_id
      ? (ledger.getAccount?.(holdRun.login_id)?.executor
        ?? ledger.listMachineLogins?.().find((ml) => ml.id === holdRun.login_id)?.executor
        ?? null)
      : null;
    const runExec = typeof snap.executor === 'string' ? snap.executor : runLoginExec;
    if (runExec !== executor) {
      return { ok: false, reason: 'hold_run_other_executor' };
    }
  } else {
    // `task.hold`: ONLY dispatcher-originated environment holds qualify.
    if (authHold.actor !== 'dispatcher') {
      return { ok: false, reason: 'non_dispatcher_hold' };
    }
    const holdReason = (authHold.reason || task.reason || '').trim();
    if (!holdReason) return { ok: false, reason: 'missing_hold_reason' };
    const excluded = checkExclusionPatterns(holdReason, executor)
      ?? checkExclusionPatterns(task.reason, executor);
    if (excluded) return { ok: false, reason: excluded };
    if (!EXECUTOR_ENV_HOLD_RE.test(holdReason)) {
      return { ok: false, reason: 'uncorroborated_hold_origin' };
    }
    const namedMachines = extractNamedMachines(holdReason);
    if (namedMachines.length > 0 && !namedMachines.includes(authorized.id)) {
      return { ok: false, reason: 'different_machine_in_reason' };
    }
    const hasMachineEvidence =
      task.machine_uid === machineUid
      || task.machine_id === authorized.id
      || loginCheck.pinnedMachine === authorized.id
      || textMentionsToken(holdReason, authorized.id);
    if (!hasMachineEvidence) {
      return { ok: false, reason: 'missing_target_machine_evidence' };
    }
    const hasExecutorEvidence =
      loginCheck.pinnedExecutor === executor
      || reasonMentionsExecutor(holdReason, executor);
    if (!hasExecutorEvidence) {
      return { ok: false, reason: 'missing_target_executor_evidence' };
    }
  }

  // 5. Probe corroboration: broken at registration, completely healthy at consumption.
  if (options.currentBrokenStatus !== undefined) {
    const s = options.currentBrokenStatus;
    const layer = s
      ? classifyBlockingLayer({
        project_paused: false,
        source_error: null,
        executor_installed: s.installed,
        command_missing: s.command_missing === true || (!s.installed && !s.probe_failure && !s.worker_issue),
        probe_failure: s.probe_failure ?? null,
        worker_issue: s.worker_issue ?? null,
        unusable: s.unusable ?? null,
        logged_in: s.logged_in,
      })
      : 'unknown';
    if (layer !== 'executor_env_error') return { ok: false, reason: `blocking_layer_${layer}` };
  }
  if (options.recheckStatus !== undefined) {
    const s = options.recheckStatus;
    if (!s.installed || unusableHere(s) !== undefined || s.probe_failure || s.worker_issue) {
      return { ok: false, reason: 'executor_still_unusable' };
    }
  }

  return { ok: true, machineId: authorized.id, blockedEpoch: authHold.seq };
}

export function registerTaskRecovery(
  ledger: RecoveryEligibilityLedger & Pick<Ledger, 'transaction' | 'repairStore'>,
  input: {
    taskId: string;
    projectId: string;
    machineUid: string;
    nodeId: string;
    executor: string;
    attemptId: string;
    autoRecoverOnRecheck?: boolean;
    expectedRevision?: number;
    blockedEpoch?: number;
    currentBrokenStatus?: NodeExecutorStatus | null;
  },
): RecoveryIntent | undefined {
  // Explicit opt-in required: default OFF unless caller explicitly sets autoRecoverOnRecheck === true.
  if (input.autoRecoverOnRecheck !== true) return undefined;
  let task: TaskRow | undefined;
  try {
    task = ledger.getTask(input.taskId);
  } catch {
    return undefined;
  }
  if (!task) return undefined;
  const check = evaluateHeldTaskRecoveryEligibility({
    ledger,
    task,
    projectId: input.projectId,
    machineUid: input.machineUid,
    nodeId: input.nodeId,
    executor: input.executor,
    expectedRevision: input.expectedRevision,
    blockedEpoch: input.blockedEpoch,
    currentBrokenStatus: input.currentBrokenStatus,
  });
  if (!check.ok) return undefined;
  return ledger.transaction(() => ledger.repairStore.register({
    task_id: task!.id,
    project_id: input.projectId,
    expected_revision: input.expectedRevision ?? task!.revision,
    machine_uid: input.machineUid,
    node_id: input.nodeId,
    executor: input.executor,
    attempt_id: input.attemptId,
    blocked_epoch: check.blockedEpoch,
  }));
}

// Single-use, CAS-protected recheck recovery for held tasks waiting on executor_env_error.
// Reads pending RecoveryIntent from WP0's v72 ledger.repairStore and atomically advances
// task.recovery_consumed_epoch in the same transaction as resumeTask so duplicate, restarted,
// or concurrent rechecks transition an eligible task at most once, while ineligible tasks start 0 times.
export function recoverHeldTasksOnRecheck(options: {
  ledger: RecoveryEligibilityLedger & Pick<Ledger, 'getMachine' | 'resumeTask' | 'transaction' | 'repairStore'>;
  machineId: string;
  report: NodeExecutorReport;
  ctx?: Ctx;
}): { recovered: string[] } {
  const { ledger, machineId, report } = options;
  const ctx: Ctx = options.ctx ?? { actor: 'service' };
  const conditions = ledger.dispatchConditions?.();
  if (conditions && (conditions.degraded || conditions.recovering || conditions.paused)) return { recovered: [] };
  const machine = ledger.getMachine(machineId);
  if (!machine || machine.leftAt || machine.drainAt) return { recovered: [] };

  const statusByExecutor = new Map<string, NodeExecutorStatus>(
    report.executors.map((item) => [item.executor, item]),
  );

  return ledger.transaction(() => {
    const intents = ledger.repairStore.listPendingForMachine(machine.uid, machine.nodeId);
    if (intents.length === 0) return { recovered: [] };
    const recovered: string[] = [];

    for (const intent of intents) {
      if (intent.auto_recover_on_recheck !== true || intent.blocked_layer !== 'executor_env_error') continue;
      if (intent.machine_uid !== machine.uid || intent.node_id !== machine.nodeId) continue;
      const status = statusByExecutor.get(intent.executor);
      if (!status) continue;

      let task: TaskRow;
      try {
        task = ledger.getTask(intent.task_id);
      } catch {
        continue;
      }
      if (!task.project_id) continue;
      if (intent.project_id && intent.project_id !== task.project_id) continue;

      const check = evaluateHeldTaskRecoveryEligibility({
        ledger,
        task,
        projectId: intent.project_id ?? task.project_id,
        machineUid: machine.uid,
        nodeId: machine.nodeId,
        executor: intent.executor,
        expectedRevision: intent.expected_revision,
        blockedEpoch: intent.blocked_epoch,
        recheckStatus: status,
      });
      if (!check.ok || check.machineId !== machine.id) continue;

      // Atomic SQLite CAS inside this transaction before resuming the task.
      if (!ledger.repairStore.consume(task.id, intent.expected_revision, intent.blocked_epoch)) continue;
      ledger.resumeTask(task.id, ctx);
      recovered.push(task.id);
    }

    return { recovered };
  });
}
