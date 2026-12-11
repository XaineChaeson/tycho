import { EXECUTOR_IDS, isRouterExecutor } from '../adapters/all.ts';
import type { LoginStore } from '../runner/snapshot.ts';
import { slotForLogin } from '../shared/dispatch-slots.ts';
import { quotaUsedUp } from '../shared/labels.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import { loginRefused, restingUntil, usageNow, type Ledger } from './ledger.ts';
import type { Nodes } from './nodes.ts';
import { ownerKeysOf } from './quota-group.ts';
import { chooseRouterMachine, pickRemoteFallbackExecutor, resolveRouterTarget, type RemoteFallbackCandidate } from './router-placement.ts';
import type { RouterBindingChoice } from './router-binding.ts';

type NodeFacts = Partial<Pick<Nodes, 'connected' | 'supportsLeadTurns' | 'reportedCapabilities' | 'reportedExecutors'>>;

export function readRouterMachine(ledger: Ledger, nodes: NodeFacts | undefined, projectId: string, leadId: string | null) {
  const placement = ledger.agentPlacement(projectId, leadId);
  if (placement.placement_mode === 'host') return { mode: 'host' } as const;
  const explicit = leadId ? ledger.findLead(leadId)?.router_account : ledger.getProject(projectId).router_account;
  const pinned = explicit ? ledger.getMachineLoginById(explicit)?.machine : undefined;
  const machines = ledger.listMachines();
  const pool = placement.placement_machines.flatMap(ref => {
    const m = machines.find(m => m.id === ref || m.uid === ref);
    if (!m || (pinned && m.id !== pinned)) return [];
    return [{ id: m.id, uid: m.uid, connected: nodes?.connected?.(m.id) === true,
      supportsTurns: nodes?.supportsLeadTurns?.(m.id) === true,
      controller: placement.local_access === 'controller' && nodes?.reportedCapabilities?.(m.id)?.controller_turns === true }];
  });
  if (pinned && !pool.length) return { mode: 'queue', reason: '负责人显式绑定的机器 ' + pinned + ' 不在候选机器中' } as const;
  return chooseRouterMachine(placement, pool, ledger.currentContext(projectId, leadId)?.host_machine_uid);
}

export function routerTargetReader(ledger: Ledger, logins: LoginStore, nodes?: NodeFacts) {
  return (projectId: string, leadId: string | null, choice: RouterBindingChoice) => {
    const location = readRouterMachine(ledger, nodes, projectId, leadId);
    const login = choice.account ? logins.get(choice.account) : undefined;
    const facts = { location, leadId, choice, login,
      deletedAccountName: choice.account && !login ? ledger.deletedAccountName(choice.account) : null, hostId: ledger.hostMachine(), hostUid: ledger.hostMachineUid(),
      sources: ledger.projectSources(projectId), defaultId: leadId ? ledger.findLead(leadId)?.default_source_id : null };
    if (location.mode !== 'machine') return resolveRouterTarget({ ...facts, exhausted: false });
    const machineId = location.machineId;
    const now = Date.now();
    const allStates = ledger.loginStates();
    const allLogins = logins.list();
    const exhaustedOwnerKeys = new Set<string>();
    const executorTotals = new Map<string, { total: number; exhausted: number }>();
    for (const each of allLogins) {
      const st = allStates.get(each.id);
      const refused = loginRefused(st, ledger.accountCredentialRef(each.id));
      const resting = restingUntil(st, now) !== undefined;
      const usedUp = quotaUsedUp(usageNow(st, now));
      const bad = refused || resting || usedUp;
      const counter = executorTotals.get(each.executor) ?? { total: 0, exhausted: 0 };
      counter.total += 1;
      if (bad) counter.exhausted += 1;
      executorTotals.set(each.executor, counter);
      if (resting || usedUp) {
        for (const key of ownerKeysOf(each.executor, st?.identity)) exhaustedOwnerKeys.add(key);
      }
    }
    const isLoginExhausted = (loginId: string, exec: string): boolean => {
      const st = allStates.get(loginId);
      if (loginRefused(st, ledger.accountCredentialRef(loginId))) return true;
      if (restingUntil(st, now) !== undefined) return true;
      if (quotaUsedUp(usageNow(st, now))) return true;
      return ownerKeysOf(exec, st?.identity).some((key) => exhaustedOwnerKeys.has(key));
    };
    const report = nodes?.reportedExecutors?.(machineId);
    const installed = report?.executors.find(e => e.executor === login?.executor);
    const installationProblem = installed?.installed === false ? machineId + ' 未检测到 ' + installed.executor : undefined;
    const tierKey = isTierId(choice.tier) ? choice.tier : 'standard';
    const tierSlots = ledger.taskDispatchPolicy(tierKey, projectId).slots;
    const candidates: RemoteFallbackCandidate[] = EXECUTOR_IDS.filter(isRouterExecutor).map((exec) => {
      const st = report?.executors.find((each) => each.executor === exec);
      const local = ledger.getMachineLogin(machineId, exec);
      const reportQuotaUsedUp = Boolean(st?.quota?.windows && quotaUsedUp(st.quota.windows));
      const execTotals = executorTotals.get(exec);
      const allKnownExecExhausted = !local && execTotals !== undefined && execTotals.total > 0 && execTotals.exhausted === execTotals.total;
      const exhausted = reportQuotaUsedUp
        || (local ? isLoginExhausted(local.id, exec) : allKnownExecExhausted);
      const slot = local && tierSlots
        ? slotForLogin({ id: local.id, executor: exec, machine: machineId, tiers: { [tierKey]: resolveTier(tierKey, local)?.value } }, tierSlots, [], tierKey)
        : tierSlots
          ? slotForLogin({ id: `executor:${exec}`, executor: exec, machine: machineId }, tierSlots, [], tierKey)
          : undefined;
      const slotRank: 0 | 1 | 2 = slot === 1 ? 0 : slot === 'off' ? 2 : 1;
      return {
        executor: exec,
        installed: Boolean(st?.installed),
        usable: !st?.unusable,
        loggedIn: st?.logged_in ?? null,
        configured: local !== undefined,
        exhausted,
        slotRank,
      };
    });
    const preferred = pickRemoteFallbackExecutor(candidates, isRouterExecutor(login?.executor) ? login.executor : null);
    const local = preferred ? ledger.getMachineLogin(machineId, preferred) : undefined;
    const fallback = local ?? (preferred ? { id: null, name: machineId + '/' + preferred, executor: preferred } : undefined);
    return resolveRouterTarget({ ...facts, fallback, installationProblem, exhausted: !!login && isLoginExhausted(login.id, login.executor) });
  };
}
