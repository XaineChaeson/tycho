// Strict eligibility verification and atomic single-use CAS recovery for held tasks
// blocked specifically by an executor environment error (architecture contract §5.2, M-04).
// Shared across Direct HTTP repair, L2 config proposals, diagnostics, and recheck listeners
// so registration and consumption enforce identical scope, identity, revision, epoch, and hold checks.
import { ADAPTERS, isRouterExecutor } from '../adapters/all.ts';
import { registry } from '../adapters/registry.ts';
import { classifyBlockingLayer } from '../shared/dispatch-diagnostics.ts';
import type { RecoveryIntent } from '../shared/executor-updates.ts';
import { classifyTaskWaitCategory, type TaskWaitCategory } from '../shared/task-semantics.ts';
import type { NodeExecutorReport, NodeExecutorStatus } from '../shared/node-protocol.ts';
import type { RepairStore } from './executor-repair-store.ts';
import { ownLoginHere, unusableHere } from './executor-status.ts';
import type { Ctx, Ledger, TaskRow } from './ledger.ts';

export const OWNER_CONFIRM_HOLD_RE = /备份恢复待确认|目标、范围、验收或代码来源已变更|请确认后继续|待主人确认|需要主人|审批|请拍板|等待确认/;
export const SOURCE_ERROR_RE = /没能把仓库|克隆仓库|签不出提交|签不出它的 HEAD|代码来源|不是一个可以接着做的仓库|文件夹.*(?:不存在|不可写|读不了)|git_clone|source_error|代码目录不可用|仓库来源/i;
const AUTH_ONLY_HOLD_RE = /未登录|尚未登录|鉴权失败|401|凭据失效|授权过期|登录失效|unauthorized|authentication failed|not logged in/i;
const POLICY_HOLD_RE = /熔断|项目已暂停|服务已暂停|额度已耗尽|歇息|撤权|执行隔离拒绝|host_typed_query_only/;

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

export function taskHoldEpoch(
  ledger: Pick<Ledger, 'listChanges'>,
  taskId: string,
): number {
  const holds = ledger.listChanges({ taskId }).filter((c) => c.action === 'task.hold').length;
  return Math.max(1, holds);
}

function unwrapRunErrorText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (!raw.startsWith('{')) return raw;
  try {
    const parsed = JSON.parse(raw) as { not_started?: unknown; reason?: unknown; message?: unknown };
    if (typeof parsed.not_started === 'string') return parsed.not_started;
    if (typeof parsed.reason === 'string') return parsed.reason;
    if (typeof parsed.message === 'string') return parsed.message;
  } catch { /* raw string */ }
  return raw;
}

function reasonNamesDifferentExecutor(reason: string | null | undefined, executor: string): boolean {
  if (!reason) return false;
  const lower = reason.toLowerCase();
  const targetEscaped = executor.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(^|[^a-z0-9_])${targetEscaped}([^a-z0-9_]|$)`, 'i').test(lower)) return false;
  for (const other of Object.keys(ADAPTERS)) {
    if (other === executor) continue;
    const escaped = other.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, 'i').test(lower)) return true;
  }
  return false;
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

export function classifyHeldTask(
  ledger: Pick<Ledger, 'listChanges' | 'listApprovals'> & Partial<Pick<Ledger, 'repairStore'>>,
  task: Pick<TaskRow, 'id' | 'state' | 'reason'>,
  options?: { repairStore?: Pick<RepairStore, 'pending'>; ignorePendingRecovery?: boolean },
): TaskWaitCategory {
  if (task.state !== 'held') {
    return task.state === 'waiting_person' ? 'needs_owner_approval' : 'env_waiting';
  }
  const openApprovals = ledger.listApprovals(task.id).filter((a) => a.state === 'open');
  const changes = ledger.listChanges({ taskId: task.id });
  const lastHold = [...changes].reverse().find((c) => c.action === 'task.hold');
  const store = options?.repairStore ?? ledger.repairStore;
  const recovery = options?.ignorePendingRecovery ? undefined : store?.pending(task.id);
  return classifyTaskWaitCategory({
    state: task.state,
    reason: task.reason,
    holdActor: lastHold?.actor ?? null,
    hasOpenApproval: openApprovals.length > 0,
    isOwnerConfirmReason: OWNER_CONFIRM_HOLD_RE.test(task.reason ?? ''),
    isOwnerPauseReason: task.reason === '主人暂停',
    hasPendingAutoRecovery: Boolean(recovery),
  });
}

function loginAllowedForTaskRecovery(
  ledger: RecoveryEligibilityLedger,
  task: Pick<TaskRow, 'project_id' | 'login_id'>,
  machine: { id: string; uid: string },
  executor: string,
  recheckStatus?: NodeExecutorStatus,
): boolean {
  const projectId = task.project_id;
  if (!projectId) return false;
  let loginMode: string | undefined;
  try {
    const project = ledger.getProject?.(projectId);
    if (project?.archived_at) return false;
    loginMode = project?.login_mode;
  } catch {
    return false;
  }

  const allowedIds = loginMode && loginMode !== 'all' && ledger.loginPool
    ? new Set(ledger.loginPool({ project_id: projectId }, true).ids)
    : null;

  if (task.login_id) {
    const account = ledger.getAccount?.(task.login_id);
    const machineLogin = ledger.listMachineLogins?.().find((ml) => ml.id === task.login_id);
    const matched = account ?? machineLogin;
    if (!matched) return false;
    if (matched.executor !== executor) return false;
    if (allowedIds && !allowedIds.has(task.login_id)) return false;
    if (machineLogin) {
      if (machineLogin.machine && machineLogin.machine !== machine.id) return false;
      if (recheckStatus && !ownLoginHere(recheckStatus)) return false;
    }
    return true;
  }

  // Unpinned login_id: when the project restricts logins, at least one allowed login must match this executor/machine.
  if (allowedIds) {
    const accounts = ledger.listAccounts?.() ?? [];
    const machineLogins = ledger.listMachineLogins?.() ?? [];
    const hasManaged = accounts.some((a) => allowedIds.has(a.id) && a.executor === executor);
    const hasLocal = machineLogins.some((ml) => allowedIds.has(ml.id) && ml.executor === executor && ml.machine === machine.id);
    if (!hasManaged && !hasLocal) return false;
    if (!hasManaged && hasLocal && recheckStatus && !ownLoginHere(recheckStatus)) return false;
  } else if (recheckStatus && recheckStatus.logged_in === false && !ownLoginHere(recheckStatus)) {
    const hasManaged = (ledger.listAccounts?.() ?? []).some((a) => a.executor === executor);
    if (!hasManaged) return false;
  }
  return true;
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

  // Strict hold-reason guard: exclude owner pause, approvals/confirmations, source errors, auth/policy holds, or other executors.
  const openApprovals = ledger.listApprovals(task.id).filter((a) => a.state === 'open');
  if (openApprovals.length > 0) return { ok: false, reason: 'open_approval' };
  const baseHoldKind = classifyHeldTask(ledger, task, { ignorePendingRecovery: true });
  if (baseHoldKind === 'owner_paused' || baseHoldKind === 'needs_owner_approval') {
    return { ok: false, reason: baseHoldKind };
  }
  if (task.reason === '主人暂停' || OWNER_CONFIRM_HOLD_RE.test(task.reason ?? '')) {
    return { ok: false, reason: 'owner_hold' };
  }
  if (looksLikeSourceError(task.reason)) return { ok: false, reason: 'source_error' };
  if (AUTH_ONLY_HOLD_RE.test(task.reason ?? '')) return { ok: false, reason: 'auth_error' };
  if (POLICY_HOLD_RE.test(task.reason ?? '')) return { ok: false, reason: 'policy_error' };
  if (reasonNamesDifferentExecutor(task.reason, executor)) return { ok: false, reason: 'different_executor' };

  const runs = ledger.listRuns?.(task.id) ?? [];
  const lastRun = runs[runs.length - 1];
  if (lastRun && looksLikeSourceError(unwrapRunErrorText(lastRun.error_json))) {
    return { ok: false, reason: 'source_error' };
  }

  const authorized = repairTarget(ledger, projectId, machineUid, executor, { allowAnyAdapter: true });
  if (!authorized || authorized.nodeId !== nodeId) {
    return { ok: false, reason: 'machine_unauthorized_or_changed' };
  }
  if (task.machine_uid && task.machine_uid !== machineUid) return { ok: false, reason: 'task_pinned_other_machine_uid' };
  if (task.machine_id && task.machine_id !== authorized.id) return { ok: false, reason: 'task_pinned_other_machine' };

  if (!loginAllowedForTaskRecovery(ledger, task, authorized, executor, options.recheckStatus)) {
    return { ok: false, reason: 'login_or_executor_mismatch' };
  }

  // At registration time, corroborate current machine probe is genuinely executor_env_error.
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

  // At consumption time, corroborate recheck probe is completely healthy for this executor.
  if (options.recheckStatus !== undefined) {
    const s = options.recheckStatus;
    if (!s.installed || unusableHere(s) !== undefined || s.probe_failure || s.worker_issue) {
      return { ok: false, reason: 'executor_still_unusable' };
    }
  }

  const currentEpoch = taskHoldEpoch(ledger, task.id);
  const blockedEpoch = options.blockedEpoch ?? currentEpoch;
  if (!Number.isSafeInteger(blockedEpoch) || blockedEpoch <= 0) {
    return { ok: false, reason: 'invalid_epoch' };
  }
  if (options.recheckStatus !== undefined && currentEpoch > blockedEpoch) {
    return { ok: false, reason: 'stale_hold_epoch' };
  }
  return { ok: true, machineId: authorized.id, blockedEpoch };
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
