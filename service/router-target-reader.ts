import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import type { ChatIssue, RouterModel } from '../shared/router-model.ts';
import { routerModelPlan, freshRouterFacts } from './router-model.ts';
import { hostExecutorAvailable, quotaTarget, rankedLogins } from './router-quota-target.ts';
import { LEGACY_ROUTER_EXECUTOR } from '../adapters/router-executor.ts';
import { isRouterExecutor } from '../adapters/access.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import { inForce } from './settings.ts';
import { t } from '../shared/i18n.ts';
import { slotForLogin } from '../shared/dispatch-slots.ts';
import { quotaUsedUp } from '../shared/labels.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import { loginRefused, type Ledger } from './ledger.ts';
import type { Nodes } from './nodes.ts';
import {
  chooseRouterMachine,
  pickRemoteFallbackExecutor,
  resolveRouterTarget,
  type RemoteFallbackCandidate,
} from './router-placement.ts';
import {
  isSubscription,
  routerSubscriptions,
  subscriptionMemberFits,
} from './router-subscriptions.ts';
import { resolveRouterBinding, type RouterBindingChoice } from './router-binding.ts';

type NodeFacts = Partial<Pick<Nodes, 'connected' | 'supportsLeadTurns' | 'reportedCapabilities' | 'reportedExecutors'>>;

export function routerScopeChoice(ledger: Ledger, projectId?: string, leadId?: string | null) {
  const settings = ledger.getTunables();
  return resolveRouterBinding({
    project: projectId ? ledger.getProject(projectId) : undefined,
    lead: leadId ? ledger.findLeadRouting(leadId) : null,
    globalAccount: inForce(settings, 'router.account'),
    globalTier: inForce(settings, 'router.tier'),
  });
}

// One placement decision can examine several nodes. Resolve the grant, standings and
// quota once per decision, never across decisions or an asynchronous credential refresh.
export function subscriptionPicker(
  ledger: Ledger,
  store: LoginStore,
  nodes: NodeFacts | undefined,
  projectId: string | null,
  choice: RouterBindingChoice,
  selection?: RouterModel | null,
) {
  if (!isSubscription(choice.account)) return;
  const { tier } = choice;
  const group = routerSubscriptions(ledger, projectId ?? undefined, tier).get(choice.account);
  const ids = new Set(group?.members.map(login => login.id));
  const members = group ? store.list().filter(login => ids.has(login.id) && !login.poolId) : [];
  const now = Date.now();
  const candidates = rankedLogins(ledger, store, projectId, tier, members, now);
  const fresh = freshRouterFacts(ledger, now);
  function at(machine: string | null | undefined, remote: boolean): { member?: Login; problem?: string; issue?: ChatIssue } {
    if (!group) return { issue: 'chat.issue.subscription', problem: '当前项目没有该账号的已核实登录，请检查账号身份和项目授权' };
    const target = machine ? ledger.getMachine(machine) : undefined;
    if (target?.scope?.executors && !target.scope.executors.includes(group.executor))
      return { issue: 'chat.issue.scope', problem: '这台机器不允许使用所选执行器' };
    const report = machine ? nodes?.reportedExecutors?.(machine) : undefined;
    const status = report?.executors.find(e => e.executor === group.executor);
    const hasCandidate = members.some(login => !login.machine || login.machine === machine);
    if ((remote || report) && (!fresh(report?.at) || !status)) {
      const issue: ChatIssue = !hasCandidate ? 'chat.issue.subscription'
        : !report ? 'chat.issue.missing' : !fresh(report.at) ? 'chat.issue.stale' : 'chat.issue.executor';
      return { issue, problem: '缺少近期的机器探测结果，请重新探测' };
    }
    if (status?.installed === false)
      return { issue: hasCandidate ? 'chat.issue.install' : 'chat.issue.subscription', problem: '这台机器未安装 ' + group.executor };
    if (status?.unusable)
      return { issue: hasCandidate ? 'chat.issue.upgrade' : 'chat.issue.subscription', problem: '这台机器上的执行器暂不可用，请检查版本和探测结果' };
    const member = candidates.find(({ login }) =>
      (!login.machine || login.machine === machine) &&
      (login.machine
        ? !quotaUsedUp((status?.quota?.windows ?? []).filter(w => !w.resets_at || Date.parse(w.resets_at) > now))
        : status?.credential?.adopted !== false) &&
      subscriptionMemberFits(ledger, login, group.id, selection ? '' : tier, status) &&
      (!selection || (projectId && machine && !routerModelPlan(ledger, projectId, login, tier, selection, machine, report).problem)),
    )?.login;
    if (member) return { member };
    if (!members.some(login => !login.machine || login.machine === machine))
      return { problem: '这台机器没有获项目允许的同账号登录' };
    return { problem: selection
      ? '当前运行位置没有支持所选模型和推理强度的可用订阅成员，请核对授权和模型目录'
      : '当前运行位置没有已获授权、身份已核实且支持所选档位的可用订阅成员' };
  }
  return { group, at };
}

export function readRouterMachine(
  ledger: Ledger,
  nodes: NodeFacts | undefined,
  projectId: string,
  leadId: string | null,
  picker?: ReturnType<typeof subscriptionPicker>,
) {
  const placement = ledger.agentPlacement(projectId, leadId);
  if (placement.placement_mode === 'host') return { mode: 'host' } as const;
  const explicit = leadId ? ledger.findLeadRouting(leadId)?.router_account : ledger.getProject(projectId).router_account;
  const pinned = explicit ? ledger.getMachineLoginById(explicit)?.machine : undefined;
  const machines = ledger.composerMachines(projectId).filter(m => !m.poolId && !m.drainAt && !m.ephemeral);
  const pool = placement.placement_machines.flatMap(ref => {
    const machine = machines.find(m => m.id === ref || m.uid === ref);
    if (!machine || (pinned && machine.id !== pinned)) return [];
    const { id, uid } = machine;
    return [{
      id, uid, connected: nodes?.connected?.(id), supportsTurns: nodes?.supportsLeadTurns?.(id) === true,
      controller: placement.local_access === 'controller' && nodes?.reportedCapabilities?.(id)?.controller_turns === true,
    }];
  });
  if (pinned && !pool.length)
    return { mode: 'queue', reason: '负责人显式绑定的机器 ' + pinned + ' 不在候选机器中' } as const;
  return chooseRouterMachine(pinned ? { ...placement, offline_policy: 'queue' } : placement, pool,
    ledger.currentContext(projectId, leadId)?.host_machine_uid, picker && (id => !!picker.at(id, true).member));
}

export function routerTargetReader(ledger: Ledger, logins: LoginStore, nodes?: NodeFacts) {
  function alternatives(project: string, choice: RouterBindingChoice, machine: string | null | undefined) {
    const ids = new Set(ledger.loginPool({ project_id: project }, true).ids);
    const allowed = logins
      .list()
      .filter(
        (login) =>
          ids.has(login.id) &&
          !login.poolId &&
          isRouterExecutor(login.executor) &&
          (!login.machine || login.machine === machine),
      );
    return rankedLogins(ledger, logins, project, choice.tier, allowed);
  }
  function resolve(
    projectId: string,
    leadId: string | null,
    choice: RouterBindingChoice,
    selection: RouterModel | null,
    reportedExecutors: NonNullable<NodeFacts['reportedExecutors']>,
  ) {
    const picker = subscriptionPicker(ledger, logins, {reportedExecutors}, projectId, choice, selection);
    const location = readRouterMachine(ledger, nodes, projectId, leadId, picker);
    const login = choice.account && !picker ? logins.get(choice.account) : undefined;
    const facts = {
      location,
      leadId,
      choice,
      login,
      deletedAccountName: choice.account && !login && !picker ? ledger.deletedAccountName(choice.account) : null,
      hostId: ledger.hostMachine(),
      hostUid: ledger.hostMachineUid(),
      sources: ledger.projectSources(projectId),
      defaultId: leadId ? ledger.findLeadRouting(leadId)?.default_source_id : null,
    };
    const machine = location.mode === 'machine' ? location.machineId : facts.hostId;
    if (picker) {
      const { member, problem, issue } = location.mode === 'queue'
        ? { member: undefined, problem: location.reason, issue: undefined }
        : picker.at(machine, location.mode === 'machine');
      const result = resolveRouterTarget({ ...facts, login: member, exhausted: false });
      return {
        ...result,
        account_id: member?.id ?? null,
        account_name: member?.name ?? picker.group?.name ?? '已选订阅',
        executor: picker.group?.executor ?? null,
        problem: problem ?? result.problem,
        ...(issue ? { issue } : {}),
      };
    }
    const allowed = new Set(ledger.loginPool({ project_id: projectId }, true).ids);
    if (login && !allowed.has(login.id)) {
      return { ...resolveRouterTarget({ ...facts, exhausted: false }), account_id: null,
        grantBlocked: true, problem: t('v1.agentSettings.runtimeProjectDenied') };
    }
    if (login && !isRouterExecutor(login.executor)) return resolveRouterTarget({ ...facts, exhausted: false });
    const report = machine ? reportedExecutors(machine) : undefined;
    const reportedExhausted = (executor: string) =>
      quotaUsedUp(
        (report?.executors.find((item) => item.executor === executor)?.quota?.windows ?? []).filter(
          (window) => !window.resets_at || Date.parse(window.resets_at) > Date.now(),
        ),
      );
    const compatible = (candidate: Login) => {
      if (candidate.machine && candidate.machine !== machine) return false;
      if (selection && routerModelPlan(ledger, projectId, candidate, choice.tier, selection, machine, report).problem)
        return false;
      const status = report?.executors.find((item) => item.executor === candidate.executor);
      if ((location.mode === 'machine' || report) && !status?.installed) return false;
      if (
        !report &&
        location.mode === 'host' &&
        candidate.executor !== (login?.executor ?? LEGACY_ROUTER_EXECUTOR) &&
        !hostExecutorAvailable(candidate.executor, ledger)
      )
        return false;
      return (
        !status?.unusable &&
        !(!candidate.machine && status?.credential?.adopted === false) &&
        !(candidate.machine && (status?.logged_in === false || reportedExhausted(candidate.executor)))
      );
    };
    if (
      selection?.executor &&
      choice.source === 'global' &&
      location.mode !== 'queue' &&
      (!login || !compatible(login))
    ) {
      const available = alternatives(projectId, choice, machine).filter(
        (row) => row.login.executor === selection.executor && compatible(row.login),
      );
      const picked = available.find((row) => row.login.id === choice.account) ?? available[0];
      if (!picked)
        return {
          ...resolveRouterTarget({ ...facts, exhausted: false }),
          problem: '当前位置没有已授权且支持所选组合的可用登录，请重新选择或跟随默认',
        };
      const selected = picked.login;
      return {
        ...resolveRouterTarget({
          ...facts,
          choice: { ...choice, account: selected.id },
          login: selected,
          exhausted: false,
        }),
        substituted:
          login && login.id !== selected.id
            ? { configured: login.name, used: selected.name, why: '按话题选择执行器和模型' }
            : null,
      };
    }
    const withQuota = (original: ReturnType<typeof resolveRouterTarget>, primary?: Login) =>
      quotaTarget(
        ledger,
        logins,
        projectId,
        leadId,
        choice,
        original,
        primary,
        compatible,
        !!primary?.machine && reportedExhausted(primary.executor),
      ) ?? original;
    if (location.mode !== 'machine') {
      const own = !choice.account && machine ? ledger.getMachineLogin(machine, LEGACY_ROUTER_EXECUTOR) : undefined;
      return withQuota(resolveRouterTarget({ ...facts, exhausted: false }), login ?? (own && logins.get(own.id)));
    }
    const machineId = location.machineId;
    const installed = report?.executors.find((e) => e.executor === login?.executor);
    const installationProblem =
      installed?.installed === false ? machineId + ' 未检测到 ' + installed.executor : undefined;
    const tierKey = isTierId(choice.tier) ? choice.tier : 'standard';
    const tierSlots = ledger.taskDispatchPolicy(tierKey, projectId).slots;
    const allowAmbient = ledger.getProject(projectId).login_mode === 'all';
    const candidates: RemoteFallbackCandidate[] = [...new Set(report?.executors.map(row => row.executor))].filter(isRouterExecutor).map((exec) => {
      const st = report?.executors.find((each) => each.executor === exec);
      const local = ledger.getMachineLogin(machineId, exec);
      const reportQuotaUsedUp = reportedExhausted(exec);
      const slot = slotForLogin({
        id: local?.id ?? `executor:${exec}`,
        executor: exec,
        machine: machineId,
        tiers: local && tierSlots ? { [tierKey]: resolveTier(tierKey, local)?.value } : undefined,
      }, tierSlots, [], tierKey);
      const slotRank: 0 | 1 | 2 = slot === 1 ? 0 : slot === 'off' ? 2 : 1;
      return {
        executor: exec,
        installed: Boolean(st?.installed),
        usable:
          !st?.unusable &&
          (!selection || (!!local && compatible(local))) &&
          (local
            ? allowed.has(local.id) && !loginRefused(ledger.loginState(local.id), ledger.accountCredentialRef(local.id))
            : allowAmbient),
        loggedIn: st?.logged_in ?? null,
        configured: local !== undefined,
        exhausted: !local && reportQuotaUsedUp,
        slotRank,
      };
    });
    const preferred = pickRemoteFallbackExecutor(candidates, isRouterExecutor(login?.executor) ? login.executor : null);
    const local = preferred ? ledger.getMachineLogin(machineId, preferred) : undefined;
    const fallback =
      local ?? (preferred ? { id: null, name: machineId + '/' + preferred, executor: preferred } : undefined);
    const target = resolveRouterTarget({
      ...facts,
      fallback,
      installationProblem,
      exhausted: !!login && loginRefused(ledger.loginState(login.id), ledger.accountCredentialRef(login.id)),
    });
    return withQuota(target, target.account_id ? logins.get(target.account_id) : undefined);
  }
  return (
    projectId: string,
    leadId: string | null,
    choice: RouterBindingChoice,
    includeModels = false,
    browse = false,
  ) => {
    const selection = includeModels ? ledger.routerModel(projectId, leadId) : ledger.turnModel(projectId, leadId);
    // Keep the snapshot local to this synchronous read. A later launch or grant check must sample again.
    const reports = new Map<string, NodeExecutorReport | null>();
    function reportedExecutors(id: string) {
      if (!reports.has(id)) reports.set(id, nodes?.reportedExecutors?.(id) ?? null);
      return reports.get(id)!;
    }
    const target = resolve(projectId, leadId, choice, selection, reportedExecutors);
    const machine = browse && target.mode === 'queue' ? undefined : target.machineId ?? ledger.hostMachine();
    const login = target.account_id
      ? logins.get(target.account_id)
      : !choice.account && machine && target.mode === 'host'
        ? ledger.getMachineLogin(machine, LEGACY_ROUTER_EXECUTOR)
        : undefined;
    const report = machine && (selection || includeModels) ? reportedExecutors(machine) : null;
    const modelPlan = (candidate: Login | undefined, requested: RouterModel | null, list: boolean) =>
      routerModelPlan(ledger, projectId, candidate, choice.tier, requested, machine, report, list);
    const plan = selection || includeModels ? modelPlan(login, selection, includeModels) : undefined;
    const problem = target.problem ?? (selection ? (plan?.problem ?? null) : null);
    const groups: { executor: string; models: import('../shared/adapter-types.ts').ModelInfo[] }[] = [];
    if (browse && plan && machine && target.mode !== 'queue') {
      const fallback = isSubscription(choice.account) && !login ? resolve(projectId, leadId, choice, null, reportedExecutors) : undefined;
      const available = login ?? (fallback?.account_id ? logins.get(fallback.account_id) : undefined);
      const pool =
        choice.source === 'global' && !isSubscription(choice.account)
          ? alternatives(projectId, choice, machine).map((r) => r.login)
          : available
            ? [available]
            : [];
      for (const candidate of pool) {
        const view = candidate === login && !selection ? plan : modelPlan(candidate, null, true);
        if (!view.models.length) continue;
        let group = groups.find((g) => g.executor === candidate.executor);
        if (!group) groups.push((group = { executor: candidate.executor, models: [] }));
        for (const model of view.models) {
          const same = group.models.find((m) => m.id === model.id);
          if (!same) group.models.push(model);
          else same.efforts = [...new Set([...(same.efforts ?? []), ...(model.efforts ?? [])])];
        }
      }
    }
    return {
      ...target,
      problem,
      ...((selection || browse) && login && !target.account_id
        ? { account_id: login.id, executor: login.executor, account_name: login.name }
        : {}),
      ...(plan
        ? {
            requested: plan.requested,
            model_view: {
              ...plan,
              ...(!login && 'issue' in target && target.issue ? { issue: target.issue } : {}),
              executor: login?.executor,
              ...(browse ? { groups } : {}),
              problem: problem ?? plan.problem,
            },
          }
        : {}),
    };
  };
}
