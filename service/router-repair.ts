import { randomUUID } from 'node:crypto';
import { confirmedSignedOut, jobKey, type ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import type { HttpOptions } from './http.ts';
import { routerPreferences } from './router-accounts.ts';
import { isSubscription, reportedSubscription, routerSubscriptions, subscriptionChoice } from './router-subscriptions.ts';
import { freshRouterFacts } from './router-model.ts';
import { isRouterExecutor } from '../adapters/access.ts';
import { InputError } from './errors.ts';
import type { Ledger } from './ledger.ts';

export function repairTarget(ledger: Pick<Ledger, 'composerMachines'>, project: string, uid: unknown, executor: unknown) {
  if (!isRouterExecutor(executor)) return;
  try {
    return ledger.composerMachines(project).find(m => m.uid === uid && !m.drainAt && !m.ephemeral && !m.poolId &&
      (!m.scope?.executors || m.scope.executors.includes(executor)));
  } catch {
    return;
  }
}

export function checkRepairSignIn(ledger: Ledger, project: unknown, machine: unknown, uid: unknown, executor: unknown) {
  if (typeof project !== 'string' || typeof machine !== 'string' || !isRouterExecutor(executor) ||
      repairTarget(ledger, project, uid, executor)?.id !== machine) throw new InputError('请重新选择项目允许的机器和执行器');
  if (ledger.getProject(project).login_mode === 'all') return;
  const login = ledger.getMachineLogin(machine, executor);
  if (!login || !ledger.loginPool({ project_id: project }, true).ids.includes(login.id))
    throw new InputError('请先将这份登录加入项目允许的账号');
}

// A browser may continue only the install it just requested. The short-lived approval
// never travels to the node, enters the ledger, or survives an HTTP service restart.
export function createRepairRequests({ ledger, nodes, logins, settings, executorUpdates, signIns }: Pick<HttpOptions, 'ledger' | 'nodes' | 'logins' | 'settings' | 'executorUpdates' | 'signIns'>) {
  const approvals = new Map<string, (job: ExecutorUpdateJobView, proof: unknown) => boolean>();
  function inheritedCandidate(raw: unknown, project: unknown, executor: unknown) {
    const stale = new InputError('继承的账号或授权已变化，请重新核对。');
    if (typeof project !== 'string' || !project) throw stale;
    const {lead_id, own, account, source, tier} = (raw ?? {}) as Record<string, unknown>;
    const row = ledger.getProject(project);
    const lead = typeof lead_id === 'string' && ledger.findLead(lead_id);
    if (row.archived_at || (lead_id !== null && lead_id !== true &&
        (!lead || lead.project_id !== project || lead.state === 'retired'))) throw stale;
    const saved = lead_id === null ? row.router_account : lead ? lead.router_account : null;
    const {router_inheritance, router_candidates} = routerPreferences(ledger, logins, settings)(row, ledger.agentPlacement(project));
    const choice = lead_id === null ? router_inheritance.router : router_inheritance.lead;
    if (!choice || own !== saved || choice.account !== account || choice.source !== source || choice.tier !== tier) throw stale;
    const candidate = router_candidates.find(c => c.id === account);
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
    if (group && group.executor === executor && group.members.every(m => m.machine)) return subscriptionChoice(group);
  }

  function run(updates: NonNullable<HttpOptions['executorUpdates']>, body: Record<string, unknown>) {
    const executor = typeof body.executor === 'string' ? body.executor.trim() : '';
    if (!executor) throw new InputError('请指定要更新的执行器');
    if (body.machine_ids !== undefined && (!Array.isArray(body.machine_ids) ||
      !body.machine_ids.every(id => typeof id === 'string' && id.trim()))) throw new InputError('机器清单无效');
    const machineIds = body.machine_ids as string[] | undefined;
    const trigger = () => updates.triggerUpdate({ executor, expectedVersion: body.target_version, approvals: body.approvals,
      installRequest: body.install_request,
      machineIds, outdatedOnly: body.outdated_only === true, trigger: 'manual' });
    const machine = machineIds?.[0];
    const approval = Array.isArray(body.approvals) && body.approvals[0];
    const { inherit, authorize } = body;
    const update = () => ({ queued: trigger(), status: updates.status() });
    if (authorize === undefined && inherit === undefined) return update();
    if (!machine || machineIds?.length !== 1 || !Array.isArray(approval) || approval[3] !== 'install')
      throw new InputError('请核对安装目标');
    const [uid,, key,, project] = approval;
    if (authorize === undefined) {
      inheritedCandidate(inherit, project, executor);
      if (!freshRouterFacts(ledger)(nodes.reportedExecutors(machine)?.at)) throw new InputError('请重新核对机器报告。');
      return update();
    }
    const { account, mode, access } = (authorize ?? {}) as Record<string, unknown>;
    if (!signIns || typeof account !== 'string' || (access !== 'readonly' && access !== 'controller'))
      throw new InputError('请核对安装和授权目标');
    const before = updates.status();
    const prior = before.active_by_key[jobKey(machine, executor)];
    const at = nodes.reportedExecutors(machine)?.at;
    const connection = nodes.connection?.(machine);
    const scope = () => {
      checkRepairSignIn(ledger, project, machine, uid, executor);
      const caps = nodes.reportedCapabilities?.(machine);
      if (!connection || nodes.connection?.(machine) !== connection || !nodes.connected(machine) || signIns.busy(machine, executor) || (mode === 'host' ? ledger.hostMachine() !== machine :
        mode !== 'machine' || !caps?.lead_turns || (access === 'controller' && !caps.controller_turns))) return;
      const row = ledger.getProject(project);
      const login = ledger.getMachineLogin(machine, executor);
      const group = machineGroup(inherit, project, executor, account);
      if (group ? group.id !== account : isSubscription(account) || login?.id !== account) return;
      return JSON.stringify([row.login_mode, row.logins_json, row.grants_json, ledger.projectMachines(project).machines.map(m => m.uid),
        group?.member_ids, login?.id]);
    };
    const allowed = scope();
    if (!allowed || !at || (prior && !prior.finished_at)) return { queued: [], status: before };
    const { queued, status } = update();
    const job = queued[0];
    if (!job || job.id === prior?.id || job.install_project !== project || job.machine_uid !== uid || job.plan?.key !== key)
      return { queued, status };
    for (const id of approvals.keys()) if (!status.jobs.some(j => j.id === id)) approvals.delete(id);
    const authorize_once = randomUUID();
    const expires = Date.now() + 5 * 60_000;
    approvals.set(job.id, (done, proof) => {
      if (proof !== authorize_once || Date.now() > expires) return false;
      const report = nodes.reportedExecutors(machine);
      const item = report?.executors.find(e => e.executor === executor);
      return done.install_project === project && done.machine_uid === uid && done.machine_id === machine &&
        done.executor === executor && done.plan?.key === key && done.node_id === ledger.getMachine(machine)?.nodeId &&
        done.state === 'succeeded' && done.updated && !!done.install_report_at && done.install_report_at === report?.at &&
        freshRouterFacts(ledger)(report.at) && Date.parse(report.at) > Date.parse(at) && confirmedSignedOut(item) &&
        item?.version === done.after_version && scope() === allowed;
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
      const done = status?.active_by_key[jobKey(String(machine), String(executor))];
      if (!valid || !done || done.id !== id || done.install_project !== project_id || done.machine_uid !== machine_uid ||
        status?.admission.host_block || status?.admission.unverified_by_machine[done.machine_id] || !valid(done, body.install_once))
        throw new InputError('安装或登录状态已变化。请关闭窗口，重新核对。');
    } else if (project_id !== undefined || body.account !== undefined || body.report_at !== undefined || body.replace !== undefined || body.inherit !== undefined) {
      checkRepairSignIn(ledger, project_id, machine, machine_uid, executor);
      const report = nodes.reportedExecutors(String(machine));
      const item = report?.executors.find(e => e.executor === executor);
      if (!report || body.report_at !== report.at || !freshRouterFacts(ledger)(report.at) || !item?.installed || signIns?.busy(String(machine), item.executor) ||
          body.replace !== !confirmedSignedOut(item)) throw new InputError('本机登录状态已变化。请关闭窗口，重新核对。');
      if (body.inherit !== undefined || body.account !== undefined || body.replace) {
        const group = machineGroup(body.inherit, String(project_id), executor, body.account);
        const live = reportedSubscription(item);
        if (!group || !nodes.connected(String(machine)) || (body.replace && (!live || live === group.id)))
          throw new InputError('请重新核对目标机上的账号和登录状态。');
      }
    }
    return body;
  }
  return {run,check};
}
