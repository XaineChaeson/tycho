import type { RouterModel } from '../shared/router-model.ts';
import { routerModelPlan } from './router-model.ts';
import { hostExecutorAvailable, quotaTarget } from './router-quota-target.ts';
import { EXECUTOR_IDS, isRouterExecutor } from '../adapters/all.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import { inForce } from './settings.ts';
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
  type RouterSubscription,
} from './router-subscriptions.ts';
import { blockedBy, loginStandings } from './pick.ts';
import { resolveRouterBinding, type RouterBindingChoice } from './router-binding.ts';

type NodeFacts = Partial<Pick<Nodes, 'connected' | 'supportsLeadTurns' | 'reportedCapabilities' | 'reportedExecutors'>>;

export function routerScopeChoice(ledger: Ledger, projectId?: string, leadId?: string | null) {
  const settings = ledger.getTunables();
  return resolveRouterBinding({
    project: projectId ? ledger.getProject(projectId) : undefined,
    lead: leadId ? ledger.findLead(leadId) : null,
    globalAccount: inForce(settings, 'router.account'),
    globalTier: inForce(settings, 'router.tier'),
  });
}

export function usableMember(
  ledger: Ledger,
  store: LoginStore,
  nodes: NodeFacts | undefined,
  projectId: string | null,
  group: RouterSubscription | undefined,
  tier: string,
  machine: string | null | undefined,
  remote: boolean,
  selection?: RouterModel | null,
) {
  if (!group) return;
  const target = machine ? ledger.getMachine(machine) : undefined;
  if (
    remote &&
    projectId &&
    !ledger.composerMachines(projectId).some((m) => m.id === machine && !m.poolId && !m.drainAt)
  )
    return;
  if (target?.scope?.executors && !target.scope.executors.includes(group.executor)) return;
  const status = machine
    ? nodes?.reportedExecutors?.(machine)?.executors.find((e) => e.executor === group.executor)
    : undefined;
  if (status?.unusable || (remote && !status?.installed) || status?.installed === false) return;
  const now = Date.now();
  const ids = new Set(group.members.map((login) => login.id));
  const members = store
    .list()
    .filter(
      (login) =>
        ids.has(login.id) &&
        !login.poolId &&
        (!login.machine || login.machine === machine) &&
        (login.machine
          ? !quotaUsedUp((status?.quota?.windows ?? []).filter((w) => !w.resets_at || Date.parse(w.resets_at) > now))
          : status?.credential?.adopted !== false) &&
        subscriptionMemberFits(ledger, login, group.id, selection ? '' : tier, status) &&
        (!selection ||
          (projectId &&
            machine &&
            !routerModelPlan(ledger, projectId, login, tier, selection, machine, nodes?.reportedExecutors?.(machine))
              .problem)),
    );
  if (!members.length) return;
  const key = isTierId(tier) ? tier : 'standard';
  const standings = loginStandings(
    ledger,
    store,
    members,
    projectId,
    now,
    key,
    ledger.taskDispatchPolicy(key, projectId).slots,
  );
  const usable = standings.filter(
    (row) => row.match.slot !== 'off' && !blockedBy(row, now) && !quotaUsedUp(row.quota.windows),
  );
  return (usable.find((row) => row.slot === 1) ?? usable[0])?.login;
}

export function readRouterMachine(
  ledger: Ledger,
  nodes: NodeFacts | undefined,
  projectId: string,
  leadId: string | null,
  choice?: RouterBindingChoice,
  logins?: LoginStore,
  selection = ledger.turnModel(projectId, leadId),
) {
  const placement = ledger.agentPlacement(projectId, leadId);
  if (placement.placement_mode === 'host') return { mode: 'host' } as const;
  const explicit = leadId ? ledger.findLead(leadId)?.router_account : ledger.getProject(projectId).router_account;
  const pinned = explicit ? ledger.getMachineLoginById(explicit)?.machine : undefined;
  const machines = ledger.listMachines();
  const pool = placement.placement_machines.flatMap((ref) => {
    const m = machines.find((m) => m.id === ref || m.uid === ref);
    if (!m || (pinned && m.id !== pinned)) return [];
    return [
      {
        id: m.id,
        uid: m.uid,
        connected: nodes?.connected?.(m.id) === true,
        supportsTurns: nodes?.supportsLeadTurns?.(m.id) === true,
        controller:
          placement.local_access === 'controller' && nodes?.reportedCapabilities?.(m.id)?.controller_turns === true,
      },
    ];
  });
  if (pinned && !pool.length)
    return { mode: 'queue', reason: '负责人显式绑定的机器 ' + pinned + ' 不在候选机器中' } as const;
  const binding = choice ?? (logins && routerScopeChoice(ledger, projectId, leadId));
  if (binding && logins && isSubscription(binding.account)) {
    const group = routerSubscriptions(ledger, projectId, binding.tier).get(binding.account);
    const available = pool.filter(
      (m) =>
        m.connected &&
        m.supportsTurns &&
        (placement.local_access !== 'controller' || m.controller) &&
        usableMember(ledger, logins, nodes, projectId, group, binding.tier, m.id, true, selection),
    );
    if (available.length)
      return chooseRouterMachine(placement, available, ledger.currentContext(projectId, leadId)?.host_machine_uid);
  }
  return chooseRouterMachine(placement, pool, ledger.currentContext(projectId, leadId)?.host_machine_uid);
}

export function routerTargetReader(ledger: Ledger, logins: LoginStore, nodes?: NodeFacts) {
  function alternatives(project: string, choice: RouterBindingChoice, machine: string | null | undefined) {
    const tier = isTierId(choice.tier) ? choice.tier : 'standard';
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
    const now = Date.now();
    return loginStandings(ledger, logins, allowed, project, now, tier, ledger.taskDispatchPolicy(tier, project).slots)
      .filter((row) => row.match.slot !== 'off' && !blockedBy(row, now) && !quotaUsedUp(row.quota.windows))
      .sort((a, b) => (a.slot ?? 2) - (b.slot ?? 2));
  }
  function resolve(
    projectId: string,
    leadId: string | null,
    choice: RouterBindingChoice,
    selection: RouterModel | null,
  ) {
    const location = readRouterMachine(ledger, nodes, projectId, leadId, choice, logins, selection);
    const login = choice.account ? logins.get(choice.account) : undefined;
    const facts = {
      location,
      leadId,
      choice,
      login,
      deletedAccountName: choice.account && !login ? ledger.deletedAccountName(choice.account) : null,
      hostId: ledger.hostMachine(),
      hostUid: ledger.hostMachineUid(),
      sources: ledger.projectSources(projectId),
      defaultId: leadId ? ledger.findLead(leadId)?.default_source_id : null,
    };
    const machine = location.mode === 'machine' ? location.machineId : facts.hostId;
    if (isSubscription(choice.account)) {
      const group = routerSubscriptions(ledger, projectId, choice.tier).get(choice.account);
      const member =
        location.mode === 'queue'
          ? undefined
          : usableMember(
              ledger,
              logins,
              nodes,
              projectId,
              group,
              choice.tier,
              machine,
              location.mode === 'machine',
              selection,
            );
      const result = resolveRouterTarget({ ...facts, login: member, exhausted: false });
      return {
        ...result,
        account_id: member?.id ?? null,
        account_name: member?.name ?? group?.name ?? '已选订阅',
        executor: group?.executor ?? null,
        problem:
          location.mode === 'queue'
            ? location.reason
            : member
              ? result.problem
              : selection
                ? '当前运行位置没有支持所选模型和推理强度的可用订阅成员，请核对授权和模型目录'
                : '当前运行位置没有已获授权、身份已核实且支持所选档位的可用订阅成员',
      };
    }
    const report = machine ? nodes?.reportedExecutors?.(machine) : undefined;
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
        candidate.executor !== (login?.executor ?? 'claude') &&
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
      const own = !choice.account && machine ? ledger.getMachineLogin(machine, 'claude') : undefined;
      return withQuota(resolveRouterTarget({ ...facts, exhausted: false }), login ?? (own && logins.get(own.id)));
    }
    const machineId = location.machineId;
    const installed = report?.executors.find((e) => e.executor === login?.executor);
    const installationProblem =
      installed?.installed === false ? machineId + ' 未检测到 ' + installed.executor : undefined;
    const tierKey = isTierId(choice.tier) ? choice.tier : 'standard';
    const tierSlots = ledger.taskDispatchPolicy(tierKey, projectId).slots;
    const allowed = new Set(ledger.loginPool({ project_id: projectId }, true).ids);
    const allowAmbient = ledger.getProject(projectId).login_mode === 'all';
    const candidates: RemoteFallbackCandidate[] = EXECUTOR_IDS.filter(isRouterExecutor).map((exec) => {
      const st = report?.executors.find((each) => each.executor === exec);
      const local = ledger.getMachineLogin(machineId, exec);
      const reportQuotaUsedUp = reportedExhausted(exec);
      const slot =
        local && tierSlots
          ? slotForLogin(
              {
                id: local.id,
                executor: exec,
                machine: machineId,
                tiers: { [tierKey]: resolveTier(tierKey, local)?.value },
              },
              tierSlots,
              [],
              tierKey,
            )
          : tierSlots
            ? slotForLogin({ id: `executor:${exec}`, executor: exec, machine: machineId }, tierSlots, [], tierKey)
            : undefined;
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
    const target = resolve(projectId, leadId, choice, selection);
    const machine = browse && target.mode === 'queue' ? undefined : target.machineId ?? ledger.hostMachine();
    const login = target.account_id
      ? logins.get(target.account_id)
      : !choice.account && machine && target.mode === 'host'
        ? ledger.getMachineLogin(machine, 'claude')
        : undefined;
    const plan =
      selection || includeModels
        ? routerModelPlan(
            ledger,
            projectId,
            login,
            choice.tier,
            selection,
            machine,
            machine ? nodes?.reportedExecutors?.(machine) : null,
            includeModels,
          )
        : undefined;
    const problem = target.problem ?? (selection ? (plan?.problem ?? null) : null);
    const groups: { executor: string; models: import('../shared/adapter-types.ts').ModelInfo[] }[] = [];
    if (browse && plan && machine && target.mode !== 'queue') {
      const fallback = isSubscription(choice.account) && !login ? resolve(projectId, leadId, choice, null) : undefined;
      const available = login ?? (fallback?.account_id ? logins.get(fallback.account_id) : undefined);
      const pool =
        choice.source === 'global' && !isSubscription(choice.account)
          ? alternatives(projectId, choice, machine).map((r) => r.login)
          : available
            ? [available]
            : [];
      for (const candidate of pool) {
        const view = routerModelPlan(
          ledger,
          projectId,
          candidate,
          choice.tier,
          null,
          machine,
          nodes?.reportedExecutors?.(machine),
          true,
        );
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
              executor: login?.executor,
              ...(browse ? { groups } : {}),
              problem: problem ?? plan.problem,
            },
          }
        : {}),
    };
  };
}
