import { routerCandidateReason, type RouterCandidate } from '../shared/router-candidates.ts';
import { t } from '../shared/i18n.ts';
import type { Source } from '../shared/sources.ts';
import type { AgentPlacement } from './agent-placement.ts';
import type { RemoteLeadPlacement } from './session-host.ts';
import { resolveRouterCwd, type RouterBindingChoice } from './router-binding.ts';
import { isRouterExecutor } from '../adapters/all.ts';

export type RemoteRouterExecutor = 'claude' | 'codex' | 'gemini';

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

const DEFAULT_REMOTE_EXECUTOR_ORDER: Record<RemoteRouterExecutor, number> = {
  claude: 0,
  codex: 1,
  gemini: 2,
};

// Choose the best router-capable local executor on a target node when a Domain Lead does not
// have an explicit same-machine or usable centralized account binding.
// Ranking (lexicographic, lowest wins):
//   1. Healthy (not resting/refused/quota-exhausted) ALWAYS beats exhausted
//   2. Matches the inherited project/global router executor (e.g. kr/gemini -> node/gemini)
//   3. Has a configured machine_login on the target node (carries tiers & quota tracking)
//   4. Effective dispatch slot (P1 < P2 < off)
//   5. Stable tie-break: claude < codex < gemini
export function pickRemoteFallbackExecutor(
  candidates: readonly RemoteFallbackCandidate[],
  inheritedExecutor: RemoteRouterExecutor | null,
): RemoteRouterExecutor | null {
  const eligible = candidates.filter((c) => c.installed && c.usable && c.loggedIn !== false && !c.exhausted && c.slotRank !== 2);
  if (eligible.length === 0) return null;
  const sorted = [...eligible].sort((a, b) => {
    const healthDiff = (a.exhausted ? 1 : 0) - (b.exhausted ? 1 : 0);
    if (healthDiff !== 0) return healthDiff;
    const inheritDiff = (a.executor === inheritedExecutor ? 0 : 1) - (b.executor === inheritedExecutor ? 0 : 1);
    if (inheritDiff !== 0) return inheritDiff;
    const cfgDiff = (a.configured ? 0 : 1) - (b.configured ? 0 : 1);
    if (cfgDiff !== 0) return cfgDiff;
    if (a.slotRank !== b.slotRank) return a.slotRank - b.slotRank;
    return DEFAULT_REMOTE_EXECUTOR_ORDER[a.executor] - DEFAULT_REMOTE_EXECUTOR_ORDER[b.executor];
  });
  return sorted[0]!.executor;
}


interface CandidateMachine {
  id: string;
  uid: string;
  connected: boolean;
  supportsTurns: boolean;
  controller: boolean;
}

export function chooseRouterMachine(placement: AgentPlacement, pool: CandidateMachine[], stickyUid?: string | null): RemoteLeadPlacement {
  if (placement.placement_mode === 'host') return { mode: 'host' };
  if (pool.length === 0) {
    const reason = '未配置有效的候选托管机器';
    return placement.offline_policy === 'fallback_host'
      ? { mode: 'host', fallbackReason: reason }
      : { mode: 'queue', reason };
  }

  const connectedPool = pool.filter((m) => m.connected && m.supportsTurns);
  // A `controller` turn may only run where the client itself declared it hosts one. When the
  // owner granted it and the candidate machines are online without that declaration, the turn
  // waits here with the reason said out loud: running it read-only would be a silent downgrade,
  // and running it on the Host would be a different machine than the owner named.
  const eligible = placement.local_access === 'controller'
    ? connectedPool.filter((m) => m.controller)
    : connectedPool;
  if (placement.local_access === 'controller' && eligible.length === 0 && connectedPool.length > 0) {
    return {
      mode: 'queue',
      reason: `托管机器（${connectedPool.map((m) => m.id).join('、')}）在线的节点客户端尚未声明支持本机执行权（controller），升级后自动续接；已按主人授权等待，不降级执行`,
    };
  }
  if (eligible.length > 0) {
    // Prompt Cache affinity: prefer the machine already holding this lead's open context.
    const sticky = eligible.find(m => m.uid === stickyUid);
    const chosen = sticky ?? eligible[0]!;
    return {
      mode: 'machine',
      machineId: chosen.id,
      machineUid: chosen.uid,
      localAccess: placement.local_access,
    };
  }

  const onlineWithoutCap = pool.filter((m) => m.connected);
  const names = pool.map((m) => m.id).join('、');
  const reason = onlineWithoutCap.length > 0
    ? `托管机器（${onlineWithoutCap.map((m) => m.id).join('、')}）已在线，但节点客户端尚未升级到支持负责人托管的版本`
    : `托管机器（${names}）当前离线，上线后将自动续接`;
  return placement.offline_policy === 'fallback_host'
    ? { mode: 'host', fallbackReason: reason }
    : { mode: 'queue', reason };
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
  if (location.mode === 'queue') problem = location.reason;
  else if (choice.account) {
    if (!login) problem = '负责人绑定的账号已不存在';
    else if (!isRouterExecutor(login.executor)) problem = login.executor + ' 仅支持 Worker';
    else if (login.poolId || (login.machine && login.machine !== machine)) problem = '该登录只在原机器可用：' + (login.machine ?? login.name);
    else if (remote && facts.installationProblem) problem = facts.installationProblem;
    else if (login.credential === 'missing') problem = '登录凭据缺失';
    else if (remote && !explicit && !login.machine && facts.exhausted) problem = '继承的账号正在歇息或额度已用完';
  }
  if (remote && (!choice.account || (problem && !explicit))) {
    if (fallback) {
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
