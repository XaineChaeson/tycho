import { routerCandidateReason, type RouterCandidate } from '../shared/router-candidates.ts';
import { isEnglish, t } from '../shared/i18n.ts';
import type { Source } from '../shared/sources.ts';
import type { AgentPlacement } from './agent-placement.ts';
import type { RemoteLeadPlacement } from './session-host.ts';
import { resolveRouterCwd, type RouterBindingChoice } from './router-binding.ts';
import { isRouterExecutor, registeredAdapter } from '../adapters/access.ts';
import { routerRoleProblem } from '../adapters/router-executor.ts';

export type RemoteRouterExecutor = string;

export interface RemoteFallbackCandidate {
  executor: RemoteRouterExecutor;
  installed: boolean;
  usable: boolean;
  loggedIn: boolean | null;
  configured: boolean;
  exhausted: boolean;
  /** 0 = P1, 1 = P2/default, 2 = off */
  slotRank: 0 | 1 | 2;
}

function fallbackOrder(executor: string): number {
  return registeredAdapter(executor)?.display?.fallbackOrder ?? Number.MAX_SAFE_INTEGER;
}

function canFallback(executor: string, configured: boolean): boolean {
  return isRouterExecutor(executor) && (configured || registeredAdapter(executor)?.display?.allowsAmbientRouterFallback === true);
}

// Choose the best router-capable local executor on a target node when a Domain Lead does not
// have an explicit same-machine or usable centralized account binding.
// Rank healthy executors by inheritance, configured login, slot, then stable default order.
export function pickRemoteFallbackExecutor(
  candidates: readonly RemoteFallbackCandidate[],
  inheritedExecutor: RemoteRouterExecutor | null,
): RemoteRouterExecutor | null {
  const eligible = candidates.filter((c) => canFallback(c.executor, c.configured)
    && c.installed && c.usable && c.loggedIn !== false && !c.exhausted && c.slotRank !== 2);
  if (eligible.length === 0) return null;
  const sorted = [...eligible].sort((a, b) => {
    const inheritDiff = (a.executor === inheritedExecutor ? 0 : 1) - (b.executor === inheritedExecutor ? 0 : 1);
    if (inheritDiff !== 0) return inheritDiff;
    const cfgDiff = (a.configured ? 0 : 1) - (b.configured ? 0 : 1);
    if (cfgDiff !== 0) return cfgDiff;
    if (a.slotRank !== b.slotRank) return a.slotRank - b.slotRank;
    return fallbackOrder(a.executor) - fallbackOrder(b.executor);
  });
  return sorted[0]!.executor;
}


interface CandidateMachine {
  id: string;
  uid: string;
  connected: boolean | undefined;
  supportsTurns: boolean;
  controller: boolean;
}

export function chooseRouterMachine(placement: AgentPlacement, pool: CandidateMachine[], stickyUid?: string | null,
  hasMember?: (machineId: string) => boolean): RemoteLeadPlacement {
  if (placement.placement_mode === 'host') return { mode: 'host' };
  const online = pool.filter(m => m.connected);
  const names = (machines: CandidateMachine[]) => machines.map(m => m.id).join(isEnglish() ? ', ' : '、');
  if (!online.length) {
    // Missing registrations, revoked access and absent telemetry are not evidence of disconnection.
    if (!pool.length || pool.length !== placement.placement_machines.length || pool.some(m => m.connected !== false))
      return { mode: 'queue', reason: t('v1.agentSettings.runtimeOfflineUnknown') };
    const reason = t('v1.agentSettings.runtimeOffline', {machines:names(pool)});
    return placement.offline_policy === 'fallback_host'
      ? { mode: 'host', fallbackReason: reason }
      : { mode: 'queue', reason };
  }
  const capable = online.filter(m => m.supportsTurns);
  if (!capable.length)
    return { mode: 'queue', reason: `托管机器（${names(online)}）已在线，请升级节点客户端以支持负责人托管` };
  const eligible = placement.local_access === 'controller' ? capable.filter(m => m.controller) : capable;
  if (!eligible.length)
    return { mode: 'queue', reason: `托管机器（${names(capable)}）尚未声明支持本机执行权（controller），请升级节点客户端` };

  // If no member fits, retain the intended location for the account diagnostic.
  const sticky = eligible.find(m => m.uid === stickyUid);
  const preferred = sticky ?? eligible[0]!;
  const chosen = hasMember && !hasMember(preferred.id)
    ? eligible.find(m => m !== preferred && hasMember(m.id)) ?? preferred
    : preferred;
  return { mode: 'machine', machineId: chosen.id, machineUid: chosen.uid, localAccess: placement.local_access };
}

export function machineRouterCwd(sources: readonly Source[], machineUid: string, defaultId?: string | null) {
  const preferred = defaultId ? sources.find(s => s.id === defaultId) : sources[0];
  const folder = preferred?.kind === 'folder' && preferred.machine_uid === machineUid
    ? preferred : sources.find(s => s.kind === 'folder' && s.machine_uid === machineUid);
  return folder?.kind === 'folder'
    ? { mode: 'machine_folder' as const, path: folder.path, reason: null }
    : { mode: 'router_empty' as const, path: null, reason: 'remote_machine_folder' as const };
}

type TargetLogin = { id: string; name: string; executor: string; machine?: string | null; credential?: string; poolId?: string | null };
export interface RouterTargetFacts {
  location: RemoteLeadPlacement;
  choice: RouterBindingChoice;
  leadId: string | null;
  hostId: string | null | undefined;
  hostUid: string | null;
  sources: readonly Source[];
  defaultId?: string | null;
  login?: TargetLogin;
  deletedAccountName?: string | null;
  fallback?: Omit<TargetLogin, 'id'> & { id: string | null };
  exhausted: boolean;
  installationProblem?: string;
}

export function resolveRouterTarget(facts: RouterTargetFacts) {
  const { location, choice, login, fallback } = facts;
  const remote = location.mode === 'machine';
  const machine = remote ? location.machineId : facts.hostId;
  const cwd = remote ? machineRouterCwd(facts.sources, location.machineUid, facts.defaultId)
    : resolveRouterCwd({ defaultSource: location.mode === 'queue' ? undefined : facts.sources[0], hostMachineUid: facts.hostUid });
  const explicit = choice.source === (facts.leadId === null ? 'project' : 'lead');
  let used: { id: string | null; name: string; executor: string } | undefined = login;
  let substituted: { configured: string; used: string; why: string } | null = null;
  let problem: string | null = null;
  // Losing a role is not an offline or exhausted login. A substitute must not hide this denial.
  const roleProblem = login && routerRoleProblem(login.executor);
  if (location.mode === 'queue') problem = location.reason;
  else if (roleProblem) problem = roleProblem;
  else if (choice.account) {
    if (!login) problem = '负责人绑定的账号已不存在';
    else if (login.poolId || (login.machine && login.machine !== machine)) problem = '该登录只在原机器可用：' + (login.machine ?? login.name);
    else if (remote && facts.installationProblem) problem = facts.installationProblem;
    else if (login.credential === 'missing') problem = '登录凭据缺失';
    else if (remote && !explicit && !login.machine && facts.exhausted) problem = '继承的账号正在歇息或额度已用完';
  }
  if (remote && !roleProblem && (!choice.account || (problem && !explicit))) {
    if (fallback && canFallback(fallback.executor, fallback.id !== null)) {
      if (choice.account && problem) substituted = { configured: login?.name ?? facts.deletedAccountName ?? '已删除的账号', used: fallback.name, why: problem };
      used = fallback;
      problem = null;
    } else problem ??= '托管机器没有可用的负责人执行器';
  }
  return { mode: location.mode, ...(remote ? { machineId: location.machineId, machineUid: location.machineUid } : {}),
    cwd, account_id: used ? used.id : (choice.account || null), account_name: used?.name ?? null,
    executor: used?.executor ?? null, tier: choice.tier || null, substituted, problem };
}
export type RouterTarget = ReturnType<typeof resolveRouterTarget>;

export function routerCandidate(login: TargetLogin, mode: AgentPlacement['placement_mode'], refs: readonly string[],
  hostId: string | null | undefined, machineUid: string | null | undefined, allowed: boolean): RouterCandidate {
  const facts = { id: login.id, executor: login.executor, name: login.name,
    ...(!allowed ? { blocked_reason: t('v1.agentSettings.runtimeProjectDenied') } : {}),
    can_route: !login.poolId && isRouterExecutor(login.executor),
    host_allowed: !login.machine || login.machine === hostId,
    machine_refs: login.machine ? [login.machine, ...(machineUid ? [machineUid] : [])] : [] };
  return { ...facts, reason: routerCandidateReason(facts, mode, refs) };
}
