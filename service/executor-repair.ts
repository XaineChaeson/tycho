// Unified executor repair, recovery proposal validation, and single-use held task recovery.
// Merges first-install / repair authorization, task diagnostic repair targets, and idempotent
// recheck-driven recovery onto WP0's v72 ledger.repairStore & classifyBlockingLayer contracts.
import { randomUUID } from 'node:crypto';
import { freshRepairReport, repairScopeReader } from './executor-repair-scope.ts';
import { isRouterExecutor } from '../adapters/access.ts';
import { registry } from '../adapters/registry.ts';
import {
  confirmedSignedOut,
  executorInstallable,
  executorRepairable,
  jobKey,
  resolveRepairChannel,
  slotKey,
  type ExecutorRepairRequest,
  type ExecutorUpdateJobView,
  type RecoveryIntent,
  type TaskRepairSuggestion,
} from '../shared/executor-updates.ts';
import {
  classifyBlockingLayer,
  type BlockingLayer,
  type BlockingSignals,
} from '../shared/dispatch-diagnostics.ts';
import {
  classifyTaskWaitCategory,
  isOwnerActionableCategory,
  type TaskWaitCategory,
} from '../shared/task-semantics.ts';
import type { NodeExecutorReport, NodeExecutorStatus } from '../shared/node-protocol.ts';
import { InputError } from './errors.ts';
import { createLedgerHelperTrustStore, localBootstrapFallback, type HelperTrustStore } from './executor-assist.ts';
import {
  authoritativeHoldEvent,
  classifyHeldTask,
  classifyHeldTaskFromFacts,
  evaluateHeldTaskRecoveryEligibility,
  looksLikeSourceError,
  recoverHeldTasksOnRecheck,
  registerTaskRecovery,
  repairTarget,
  taskHoldEpoch,
  type HeldTaskClassificationFacts,
} from './executor-recovery-guard.ts';
import { executeAuthorizedRepair } from './executor-repair-dispatch.ts';
import { unusableHere, type Reported } from './executor-status.ts';
import type { HttpOptions } from './http.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import type { Machines } from './machines.ts';
import type { Nodes } from './nodes.ts';
import { routerPreferences } from './router-accounts.ts';
import { freshRouterFacts } from './router-model.ts';
import { isSubscription, reportedSubscription, routerSubscriptions, subscriptionChoice } from './router-subscriptions.ts';

// A poll can publish a later probe while the repair command is still in flight.
// Only recheck that job after settlement. Never republish an older probe to the fleet.
export function createRepairRecovery(ledger: Ledger, nodes: Pick<Nodes, 'connected' | 'reportedExecutors'>,
  onRecovered: () => void, log: (line: string) => void) {
  function recheck(machineId: string, report: NodeExecutorReport, settlement?: ExecutorUpdateJobView) {
    try {
      const { recovered } = recoverHeldTasksOnRecheck({ ledger, machineId, report, settlement });
      if (recovered.length) onRecovered();
    } catch (err) {
      log(`重检自动恢复任务失败：${String(err)}`);
    }
  }
  function onJobFinished(job: ExecutorUpdateJobView, receipt?: NodeExecutorReport) {
    if (job.state !== 'succeeded' || !job.repair?.auto_recover_on_recheck || !job.attempt_id
      || !receipt || !nodes.connected(job.machine_id)) return;
    const latest = nodes.reportedExecutors(job.machine_id);
    if (latest && Date.parse(latest.at) > Date.parse(receipt.at)) recheck(job.machine_id, latest, job);
  }
  return { recheck, onJobFinished };
}

export {
  authoritativeHoldEvent,
  classifyHeldTask,
  classifyHeldTaskFromFacts,
  evaluateHeldTaskRecoveryEligibility,
  executeAuthorizedRepair,
  looksLikeSourceError,
  recoverHeldTasksOnRecheck,
  registerTaskRecovery,
  repairTarget,
  type HeldTaskClassificationFacts,
  taskHoldEpoch,
};

export function checkRepairSignIn(ledger: Ledger, project: unknown, machine: unknown, uid: unknown, executor: unknown) {
  if (typeof project !== 'string' || typeof machine !== 'string' || !isRouterExecutor(executor)
    || repairTarget(ledger, project, uid, executor)?.id !== machine) {
    throw new InputError('请重新选择项目允许的机器和执行器');
  }
  if (ledger.getProject(project).login_mode === 'all') return;
  const login = ledger.getMachineLogin(machine, executor);
  if (!login || !ledger.loginPool({ project_id: project }, true).ids.includes(login.id)) {
    throw new InputError('请先将这份登录加入项目允许的账号');
  }
}

export function normalizeRepairRequest(body: Record<string, unknown>): ExecutorRepairRequest | null {
  const raw = body.repair;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const machine_id = typeof rec.machine_id === 'string' ? rec.machine_id.trim() : '';
  const machine_uid = typeof rec.machine_uid === 'string' ? rec.machine_uid.trim() : '';
  const executor = typeof rec.executor === 'string' ? rec.executor.trim() : '';
  const mode = rec.mode === 'repair' || rec.mode === 'install' || rec.mode === 'update' || rec.mode === 'check'
    ? rec.mode
    : rec.action === 'repair' ? 'repair' : rec.action === 'install' ? 'install' : null;
  const project_id = typeof rec.project_id === 'string' && rec.project_id.trim() ? rec.project_id.trim() : null;
  const plan_key = typeof rec.plan_key === 'string' && rec.plan_key.trim() ? rec.plan_key.trim() : null;
  const before_version = typeof rec.before_version === 'string' ? rec.before_version : null;
  const access = rec.access === 'managed' || rec.access === 'local' || rec.access === 'none'
    ? rec.access : 'none';
  if (!machine_id || !machine_uid || !executor || !mode || ((mode === 'install' || mode === 'repair') && (!project_id || !plan_key))) {
    throw new InputError('请核对修复目标参数（project_id、machine_id、machine_uid、executor、plan_key、mode）');
  }
  const channel = rec.channel === 'assisted_ssh' ? 'assisted_ssh' : 'direct';
  if ((rec.task_id != null && (typeof rec.task_id !== 'string' || !rec.task_id.trim()))
    || (!rec.task_id && (rec.scope_digest != null || rec.auto_recover_on_recheck === true || rec.blocked_epoch != null))) {
    throw new InputError('请核对原任务，机器管理不能代替任务确认恢复');
  }
  const rawAssist = rec.assist && typeof rec.assist === 'object' && !Array.isArray(rec.assist)
    ? rec.assist as Record<string, unknown>
    : null;
  const assist = rawAssist && typeof rawAssist.helper_id === 'string' && rawAssist.helper_id.trim()
    ? {
      helper_id: rawAssist.helper_id.trim(),
      host_key_sha256: typeof rawAssist.host_key_sha256 === 'string' ? rawAssist.host_key_sha256.trim() : '',
      action: (typeof rawAssist.action === 'string' ? rawAssist.action : 'controlled_install_trigger') as NonNullable<ExecutorRepairRequest['assist']>['action'],
      expires_at: typeof rawAssist.expires_at === 'string' ? rawAssist.expires_at : '',
      ...(rawAssist.transfer && typeof rawAssist.transfer === 'object' ? { transfer: rawAssist.transfer as NonNullable<NonNullable<ExecutorRepairRequest['assist']>['transfer']> } : {}),
    }
    : undefined;
  return {
    machine_id,
    machine_uid,
    executor,
    mode,
    channel,
    before_version,
    plan_key,
    project_id,
    access,
    ...(typeof rec.scope_digest === 'string' ? { scope_digest: rec.scope_digest } : {}),
    ...(typeof rec.report_at === 'string' ? { report_at: rec.report_at } : {}),
    ...(typeof rec.request_id === 'string' ? { request_id: rec.request_id } : {}),
    ...(typeof rec.task_id === 'string' && rec.task_id.trim() ? { task_id: rec.task_id.trim() } : {}),
    ...(typeof rec.task_revision === 'number' && Number.isInteger(rec.task_revision) ? { task_revision: rec.task_revision } : {}),
    ...(typeof rec.expected_revision === 'number' && Number.isInteger(rec.expected_revision) ? { task_revision: rec.expected_revision } : {}),
    ...(typeof rec.auto_recover_on_recheck === 'boolean' ? { auto_recover_on_recheck: rec.auto_recover_on_recheck } : {}),
    ...(typeof rec.blocked_epoch === 'number' && Number.isInteger(rec.blocked_epoch) ? { blocked_epoch: rec.blocked_epoch } : {}),
    ...(assist ? { assist } : {}),
  };
}

// A browser may continue only the install it just requested. The short-lived approval
// never travels to the node, enters the ledger, or survives an HTTP service restart.
export function createRepairRequests({
  ledger,
  nodes,
  logins,
  settings,
  executorUpdates,
  signIns,
  machines,
  trustStore,
}: Pick<HttpOptions, 'ledger' | 'nodes' | 'logins' | 'settings' | 'executorUpdates' | 'signIns' | 'machines'> & {
  trustStore?: HelperTrustStore;
}) {
  const approvals = new Map<string, (job: ExecutorUpdateJobView, proof: unknown) => boolean>();
  const resolvedTrustStore = trustStore ?? createLedgerHelperTrustStore(ledger);

  function inheritedCandidate(raw: unknown, project: unknown, executor: unknown) {
    const stale = new InputError('继承的账号或授权已变化，请重新核对。');
    if (typeof project !== 'string' || !project) throw stale;
    const { lead_id, own, account, source, tier } = (raw ?? {}) as Record<string, unknown>;
    const row = ledger.getProject(project);
    const lead = typeof lead_id === 'string' && ledger.findLead(lead_id);
    if (row.archived_at || (lead_id !== null && lead_id !== true
      && (!lead || lead.project_id !== project || lead.state === 'retired'))) throw stale;
    const saved = lead_id === null ? row.router_account : lead ? lead.router_account : null;
    const { router_inheritance, router_candidates } = routerPreferences(ledger, logins, settings)(row, ledger.agentPlacement(project));
    const choice = lead_id === null ? router_inheritance.router : router_inheritance.lead;
    if (!choice || own !== saved || choice.account !== account || choice.source !== source || choice.tier !== tier) throw stale;
    const candidate = router_candidates.find((c) => c.id === account);
    if (!candidate || candidate.executor !== executor) throw stale;
    return candidate;
  }

  function machineGroup(inherit: unknown, project: string, executor: unknown, account: unknown) {
    if (inherit !== undefined) {
      const candidate = inheritedCandidate(inherit, project, executor);
      if (!candidate.subscription || !candidate.machine_refs.length) throw new InputError('继承的账号不支持逐机登录。');
      return candidate;
    }
    if (typeof account !== 'string' || !isSubscription(account)) return;
    const group = routerSubscriptions(ledger, project).get(account);
    if (group && group.executor === executor && group.members.every((m) => m.machine)) return subscriptionChoice(group);
  }

  function run(updates: NonNullable<HttpOptions['executorUpdates']>, body: Record<string, unknown>) {
    const namedRepair = normalizeRepairRequest(body);
    if (namedRepair) {
      if (!namedRepair.project_id || !namedRepair.plan_key || (namedRepair.mode !== 'install' && namedRepair.mode !== 'repair')) {
        throw new InputError('请核对修复目标与项目授权');
      }
      return executeAuthorizedRepair(
        { ledger, machines, nodes, updates, trustStore: resolvedTrustStore },
        {
          project_id: namedRepair.project_id,
          machine_id: namedRepair.machine_id,
          machine_uid: namedRepair.machine_uid,
          executor: namedRepair.executor,
          mode: namedRepair.mode,
          channel: namedRepair.channel ?? 'direct',
          plan_key: namedRepair.plan_key,
          before_version: namedRepair.before_version,
          access: namedRepair.access ?? 'none',
          request_id: namedRepair.request_id ?? body.install_request,
          report_at: namedRepair.report_at,
          scope_digest: namedRepair.scope_digest,
          task_id: namedRepair.task_id ?? null,
          task_revision: namedRepair.task_revision ?? null,
          blocked_epoch: namedRepair.blocked_epoch ?? null,
          auto_recover_on_recheck: namedRepair.auto_recover_on_recheck === true,
          assist: namedRepair.assist
            ? {
              helper_id: namedRepair.assist.helper_id,
              host_key_sha256: namedRepair.assist.host_key_sha256 || undefined,
              action: namedRepair.assist.action,
              transfer: namedRepair.assist.transfer,
            }
            : undefined,
        },
      );
    }

    const executor = typeof body.executor === 'string' ? body.executor.trim() : '';
    if (!executor) throw new InputError('请指定要更新的执行器');
    if (body.machine_ids !== undefined && (!Array.isArray(body.machine_ids)
      || !body.machine_ids.every((id) => typeof id === 'string' && id.trim()))) throw new InputError('机器清单无效');
    const machineIds = body.machine_ids as string[] | undefined;
    const trigger = () => updates.triggerUpdate({
      executor,
      expectedVersion: body.target_version,
      approvals: body.approvals,
      installRequest: body.install_request,
      machineIds,
      outdatedOnly: body.outdated_only === true,
      trigger: 'manual',
    });
    const machine = machineIds?.[0];
    const approval = Array.isArray(body.approvals) && body.approvals[0];
    const { inherit, authorize } = body;
    const update = () => ({ queued: trigger(), status: updates.status() });
    if (authorize === undefined && inherit === undefined) return update();
    if (!machine || machineIds?.length !== 1 || !Array.isArray(approval) || (approval[3] !== 'install' && approval[3] !== 'repair')) {
      throw new InputError('请核对安装目标');
    }
    const [uid, , key, , project] = approval;
    if (authorize === undefined) {
      inheritedCandidate(inherit, project, executor);
      if (!freshRouterFacts(ledger)(nodes.reportedExecutors(machine)?.at)) throw new InputError('请重新核对机器报告。');
      return update();
    }
    const { account, mode, access } = (authorize ?? {}) as Record<string, unknown>;
    if (access === 'none') {
      const target = repairTarget(ledger, String(project), uid, executor, { allowAnyAdapter: true });
      if (!target || target.id !== machine) throw new InputError('请重新选择项目允许的机器和执行器');
      return { ...update(), login_required_after_install: true };
    }
    if (!signIns || typeof account !== 'string' || (access !== 'readonly' && access !== 'controller')) {
      throw new InputError('请核对安装和授权目标');
    }
    const before = updates.status();
    const prior = before.active_by_slot?.[slotKey(String(uid), executor)] ?? before.active_by_key[jobKey(machine, executor)];
    const at = nodes.reportedExecutors(machine)?.at;
    const connection = nodes.connection?.(machine);
    const scope = () => {
      checkRepairSignIn(ledger, project, machine, uid, executor);
      const caps = nodes.reportedCapabilities?.(machine);
      if (!connection || nodes.connection?.(machine) !== connection || !nodes.connected(machine) || signIns.busy(machine, executor)
        || (mode === 'host' ? ledger.hostMachine() !== machine
          : mode !== 'machine' || !caps?.lead_turns || (access === 'controller' && !caps.controller_turns))) return;
      const row = ledger.getProject(project);
      const login = ledger.getMachineLogin(machine, executor);
      const group = machineGroup(inherit, project, executor, account);
      if (group ? group.id !== account : isSubscription(account) || login?.id !== account) return;
      return JSON.stringify([row.login_mode, row.logins_json, row.grants_json, ledger.projectMachines(project).machines.map((m) => m.uid),
        group?.member_ids, login?.id]);
    };
    const allowed = scope();
    if (!allowed || !at || (prior && !prior.finished_at)) return { queued: [], status: before };
    const { queued, status } = update();
    const job = queued[0];
    if (!job || job.id === prior?.id || job.install_project !== project || job.machine_uid !== uid || job.plan?.key !== key) {
      return { queued, status };
    }
    for (const id of approvals.keys()) if (!status.jobs.some((j) => j.id === id)) approvals.delete(id);
    const authorize_once = randomUUID();
    const expires = Date.now() + 5 * 60_000;
    approvals.set(job.id, (done, proof) => {
      if (proof !== authorize_once || Date.now() > expires) return false;
      const report = nodes.reportedExecutors(machine);
      const item = report?.executors.find((e) => e.executor === executor);
      return done.install_project === project && done.machine_uid === uid && done.machine_id === machine
        && done.executor === executor && done.plan?.key === key && done.node_id === ledger.getMachine(machine)?.nodeId
        && done.state === 'succeeded' && done.updated && !!done.install_report_at && done.install_report_at === report?.at
        && freshRouterFacts(ledger)(report.at) && Date.parse(report.at) > Date.parse(at) && confirmedSignedOut(item)
        && item?.version === done.after_version && scope() === allowed;
    });
    return { queued, status, authorize_job: job.id, authorize_once };
  }

  function check(body: Record<string, unknown>) {
    const { machine, machine_uid, executor, project_id, install_job } = body;
    if (install_job !== undefined || body.install_once !== undefined) {
      const id = typeof install_job === 'string' ? install_job : '';
      const valid = approvals.get(id);
      approvals.delete(id);
      const status = executorUpdates?.status();
      const done = (typeof machine_uid === 'string' ? status?.active_by_slot?.[slotKey(machine_uid, String(executor))] : undefined)
        ?? status?.active_by_key[jobKey(String(machine), String(executor))];
      if (!valid || !done || done.id !== id || done.install_project !== project_id || done.machine_uid !== machine_uid
        || status?.admission.host_block || status?.admission.unverified_by_machine[done.machine_id] || !valid(done, body.install_once)) {
        throw new InputError('安装或登录状态已变化。请关闭窗口，重新核对。');
      }
    } else if (project_id !== undefined || body.account !== undefined || body.report_at !== undefined || body.replace !== undefined || body.inherit !== undefined) {
      checkRepairSignIn(ledger, project_id, machine, machine_uid, executor);
      const report = nodes.reportedExecutors(String(machine));
      const item = report?.executors.find((e) => e.executor === executor);
      if (!report || body.report_at !== report.at || !freshRouterFacts(ledger)(report.at) || !item?.installed || signIns?.busy(String(machine), item.executor)
        || body.replace !== !confirmedSignedOut(item)) throw new InputError('本机登录状态已变化。请关闭窗口，重新核对。');
      if (body.inherit !== undefined || body.account !== undefined || body.replace) {
        const group = machineGroup(body.inherit, String(project_id), executor, body.account);
        const live = reportedSubscription(item);
        if (!group || !nodes.connected(String(machine)) || (body.replace && (!live || live === group.id))) {
          throw new InputError('请重新核对目标机上的账号和登录状态。');
        }
      }
    }
    return body;
  }

  return { run, check };
}

export function repairTargetsForTask(options: {
  ledger: Pick<Ledger, 'composerMachines' | 'dispatchConditions' | 'scopePaused'> & Partial<Pick<Ledger, 'getTask' | 'listChanges' | 'listApprovals' | 'getProject' | 'getAccount' | 'listAccounts' | 'listMachineLogins' | 'loginPool' | 'listRuns' | 'repairStore'>>;
  nodes: Pick<Nodes, 'connected' | 'reportedExecutors'>;
  machines: Pick<Machines, 'list'>;
  task: Pick<TaskRow, 'id' | 'project_id' | 'lead_id' | 'state' | 'reason' | 'revision'> & Partial<Pick<TaskRow, 'login_id' | 'machine_id' | 'machine_uid'>>;
  executors: readonly string[];
  blockingLayer: BlockingLayer | 'none' | 'unknown';
  trustStore?: HelperTrustStore;
}): TaskRepairSuggestion[] {
  const { ledger, nodes, machines, task, executors, blockingLayer, trustStore } = options;
  if (blockingLayer !== 'executor_env_error' && blockingLayer !== 'auth_error') return [];
  if (!task.project_id) return [];
  const scopeFor = repairScopeReader(ledger, task.id, task.project_id);
  if (!scopeFor) return [];
  const allowed = ledger.composerMachines(task.project_id)
    .filter((m) => !m.drainAt && !m.ephemeral && !m.poolId);
  const allPermanent = machines.list().filter((m) => !m.leftAt && !m.drainAt && !m.ephemeral && !m.poolId);
  const targets: TaskRepairSuggestion[] = [];
  const seen = new Set<string>();


  for (const machine of allowed) {
    const connected = nodes.connected(machine.id);
    const reported = nodes.reportedExecutors(machine.id);
    const report = freshRepairReport(ledger, reported?.at) ? reported : undefined;
    for (const executor of executors) {
      if (!registry.get(executor)) continue;
      if (machine.scope?.executors && !machine.scope.executors.includes(executor)) continue;
      const dedupeKey = slotKey(machine.uid, executor);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const scope = scopeFor(machine, executor);
      if (!scope) continue;
      const holdEpoch = scope.epoch;
      const status = report?.executors.find((item) => item.executor === executor) ?? null;
      const problem = unusableHere(status);
      const installable = executorInstallable(status ?? undefined);
      const repairable = executorRepairable(status ?? undefined);
      const trustedHelper = connected && trustStore
        ? trustStore.list().find(
          (item) => item.trusted
            && item.target_machine_uid === machine.uid
            && allPermanent.some((h) => h.uid === item.helper_machine_uid && h.nodeId === item.helper_node_id && nodes.connected(h.id))
            && allowed.some((h) => h.uid === item.helper_machine_uid),
        )
        : undefined;
      const channel = resolveRepairChannel({
        targetConnected: connected,
        helper: trustedHelper ? { id: trustedHelper.helper_machine_id } : null,
      }).mode;
      const bootstrap = localBootstrapFallback(executor, machine.platform);

      if (blockingLayer === 'auth_error') {
        if (status?.installed && status.logged_in === false) {
          targets.push({
            project_id: task.project_id,
            machine_id: machine.id,
            machine_uid: machine.uid,
            platform: machine.platform ?? 'unknown',
            connected,
            executor,
            action: 'sign_in',
            channel,
            reason: `机器 ${machine.id} 上已安装 ${executor}，但尚未登录`,
            plan_key: null,
            before_version: status.version ?? null,
            report_at: report?.at ?? null,
            blocked_epoch: null,
            probe_failure: status.probe_failure ?? null,
            worker_issue: status.worker_issue ?? null,
            desktop_present: Boolean(status.desktop_present),
            login_required_after_install: false,
            can_auto_recover: false,
          });
        }
        continue;
      }

      if (!connected || !status || problem !== undefined) {
        const action: TaskRepairSuggestion['action'] = !connected
          ? 'local_bootstrap'
          : repairable
            ? 'repair'
            : installable
              ? 'install'
              : 'local_bootstrap';
        const reason = !connected
          ? `机器 ${machine.id} 当前离线`
          : !status ? '尚未收到执行器报告，请重新核对'
          : !status.installed && !status.command_missing && !status.probe_failure && !status.worker_issue
            ? '节点未核实命令是否缺失，请检查节点版本并重新核对'
          : problem && problem !== '没装'
            ? `机器 ${machine.id} 上的 ${executor} 不可用（${problem}）`
            : `机器 ${machine.id} 未检测到 ${executor}`;
        const canAutoRecover = task.state === 'held'
          && Boolean(ledger.getTask && ledger.listChanges && ledger.listApprovals)
          && evaluateHeldTaskRecoveryEligibility({
            ledger: ledger as Parameters<typeof evaluateHeldTaskRecoveryEligibility>[0]['ledger'],
            task: task as TaskRow,
            projectId: task.project_id,
            machineUid: machine.uid,
            nodeId: machine.nodeId,
            executor,
            expectedRevision: task.revision,
            blockedEpoch: holdEpoch ?? undefined,
            currentBrokenStatus: status,
          }).ok;
        targets.push({
          project_id: task.project_id,
          machine_id: machine.id,
          machine_uid: machine.uid,
          platform: machine.platform ?? 'unknown',
          connected,
          executor,
          action,
          channel,
          reason,
          plan_key: status?.update_plan?.key ?? null,
          before_version: status?.version ?? null,
          report_at: report?.at ?? null,
          blocked_epoch: holdEpoch,
          probe_failure: status?.probe_failure ?? null,
          worker_issue: status?.worker_issue ?? null,
          desktop_present: Boolean(status?.desktop_present),
          ...(trustedHelper ? { helper_machine_id: trustedHelper.helper_machine_id } : {}),
          ...(action === 'local_bootstrap' ? { local_bootstrap_steps: [...bootstrap.commands] } : {}),
          scope_digest: scope.digest,
          access: scope.access,
          login_required_after_install: scope.access !== 'managed',
          can_auto_recover: canAutoRecover,
        });
      }
    }
  }
  return targets;
}

function dispatchBlockOf(input: {
  blockedBy: string | null;
  projectPaused: boolean;
  breakerOpen: boolean;
  reason?: string | null;
}): BlockingSignals['dispatch_block'] {
  if (input.projectPaused || input.blockedBy === 'paused' || input.blockedBy === 'project_paused') return 'paused';
  if (input.breakerOpen || input.blockedBy === 'breaker_open' || input.blockedBy === 'breaker_half_open_busy') return 'breaker_open';
  if (input.blockedBy === 'degraded' || input.blockedBy === 'recovering') return 'paused';
  if (/执行隔离拒绝|host_typed_query_only/.test(input.reason ?? '')) return 'unsupported';
  return undefined;
}

export function classifyTaskDiagnosticsLayer(input: {
  task: Pick<TaskRow, 'state' | 'reason'>;
  blockedBy: string | null;
  projectPaused: boolean;
  breakerOpen: boolean;
  statuses: readonly (NodeExecutorStatus | null)[];
  latestRunError?: string | null;
}): { blocking_layer: BlockingLayer | 'none' | 'unknown'; source_error: string | null } {
  const errorText = input.latestRunError || input.task.reason || null;
  const sourceError = looksLikeSourceError(errorText) ? errorText : null;
  const anyInstalled = input.statuses.some((s) => s?.installed === true && unusableHere(s) === undefined);
  const anyAuthMissing = input.statuses.some((s) => s?.installed === true && unusableHere(s) === undefined && s.logged_in === false);
  const brokenStatus = input.statuses.find((s) => s !== null && unusableHere(s) !== undefined);
  const dispatchBlock = dispatchBlockOf({
    blockedBy: input.blockedBy,
    projectPaused: input.projectPaused,
    breakerOpen: input.breakerOpen,
    reason: input.task.reason,
  });
  const layer = classifyBlockingLayer({
    project_paused: input.projectPaused || input.blockedBy === 'paused' || input.blockedBy === 'project_paused',
    dispatch_block: dispatchBlock,
    source_error: sourceError,
    executor_installed: anyInstalled ? true : input.statuses.length > 0 ? false : null,
    command_missing: brokenStatus?.command_missing === true || (input.statuses.length > 0 && !anyInstalled && !brokenStatus?.probe_failure && !brokenStatus?.worker_issue && brokenStatus?.installed === false),
    probe_failure: brokenStatus?.probe_failure ?? null,
    worker_issue: brokenStatus?.worker_issue ?? null,
    unusable: brokenStatus?.unusable ?? null,
    logged_in: anyAuthMissing ? false : anyInstalled ? true : null,
  });
  return { blocking_layer: layer, source_error: sourceError };
}

// Compute layered diagnostic fields for dispatcher.diagnostics(task) without bloating dispatcher.ts.
export function buildTaskDiagnosticsExtras(input: {
  ledger: Pick<Ledger, 'composerMachines' | 'dispatchConditions' | 'scopePaused' | 'listChanges' | 'listApprovals' | 'jobWatermark' | 'noteJobWatermark'> & Partial<Pick<Ledger, 'getTask' | 'getProject' | 'getAccount' | 'listAccounts' | 'listMachineLogins' | 'loginPool' | 'listRuns' | 'repairStore'>>;
  machines: { list(): readonly { id: string; uid?: string; nodeId?: string; platform?: string; drainAt?: string; ephemeral?: boolean; poolId?: string; leftAt?: string; scope?: { executors?: string[] | null } }[] };
  connected?: (machineId: string) => boolean;
  reported?: Reported;
  task: Pick<TaskRow, 'id' | 'project_id' | 'lead_id' | 'state' | 'reason' | 'revision'> & Partial<Pick<TaskRow, 'login_id' | 'machine_id' | 'machine_uid'>>;
  executors: readonly string[];
  blockedBy: string | null;
  projectPaused: boolean;
  breakerOpen: boolean;
  latestRunError?: string | null;
}): {
  blocking_layer: BlockingLayer | 'none' | 'unknown';
  wait_category: TaskWaitCategory;
  source_error: string | null;
  repair_targets: TaskRepairSuggestion[];
} {
  const allowed = input.task.project_id
    ? input.ledger.composerMachines(input.task.project_id).filter((m) => !m.drainAt && !m.ephemeral && !m.poolId)
    : [];
  const targetExecutors = [...new Set(input.executors.filter((e) => Boolean(registry.get(e))))];
  const statuses: (NodeExecutorStatus | null)[] = [];
  for (const m of allowed) {
    for (const exec of targetExecutors) {
      const rep = input.reported?.(m.id, exec) ?? null;
      if (rep) statuses.push(rep);
    }
  }
  let parsedRunError: string | null = input.latestRunError ?? null;
  if (parsedRunError && parsedRunError.startsWith('{')) {
    try {
      const parsed = JSON.parse(parsedRunError) as { reason?: unknown; message?: unknown; not_started?: unknown };
      parsedRunError = typeof parsed.not_started === 'string'
        ? parsed.not_started
        : typeof parsed.reason === 'string'
          ? parsed.reason
          : typeof parsed.message === 'string'
            ? parsed.message
            : parsedRunError;
    } catch { /* keep raw string */ }
  }
  const { blocking_layer, source_error } = classifyTaskDiagnosticsLayer({
    task: input.task,
    blockedBy: input.blockedBy,
    projectPaused: input.projectPaused,
    breakerOpen: input.breakerOpen,
    statuses,
    latestRunError: parsedRunError,
  });
  const wait_category = input.task.state === 'held'
    ? classifyHeldTask(input.ledger, input.task)
    : input.task.state === 'waiting_person'
      ? 'needs_owner_approval'
      : blocking_layer === 'source_error' || blocking_layer === 'policy_or_dispatch_error'
        ? 'technical_blocked'
        : 'env_waiting';
  const trustStore = createLedgerHelperTrustStore(input.ledger);
  const repair_targets = repairTargetsForTask({
    ledger: input.ledger,
    nodes: {
      connected: (id) => input.connected?.(id) ?? true,
      reportedExecutors: (id) => {
        const list = targetExecutors
          .map((exec) => input.reported?.(id, exec))
          .filter((item): item is NonNullable<typeof item> => item != null);
        // machineReporter copies one node probe time onto each row. Mixed snapshots cannot authorize a plan.
        const at = list[0]?.asked_at;
        return at && list.every(item => item.asked_at === at) ? { at, executors: list } : null;
      },
    },
    machines: {
      list: () => input.machines.list() as ReturnType<Machines['list']>,
    },
    task: input.task,
    executors: targetExecutors,
    blockingLayer: blocking_layer,
    trustStore,
  });
  return { blocking_layer, wait_category, source_error, repair_targets };
}

export { isOwnerActionableCategory };
