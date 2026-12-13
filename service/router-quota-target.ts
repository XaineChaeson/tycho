import { codexSettings } from '../adapters/tier.ts';
import type { Tier } from '../adapters/types.ts';
import { launchOf } from '../node/launch.ts';
import { claudePath } from './claude-cli.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import { ADAPTERS, isRouterExecutor } from '../adapters/all.ts';
import { quotaUsedUp } from '../shared/labels.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import { isTransientRestReason, restingUntil, usageNow, type Ledger } from './ledger.ts';
import { blockedBy, candidateLogins, loginStandings, pickLogin } from './pick.ts';
import { quotaPeersOf, quotaRouteOf } from './quota-group.ts';
import { inForce } from './settings.ts';
import { quotaClosed, quotaUnavailable } from './router-quota.ts';
import type { RouterBindingChoice } from './router-binding.ts';
import type { RouterTarget } from './router-placement.ts';

export function rankedLogins(ledger: Ledger, store: LoginStore, project: string | null, tier: string, members: Login[], now = Date.now()) {
  if (!members.length) return [];
  const key = isTierId(tier) ? tier : 'standard';
  const { slots } = ledger.taskDispatchPolicy(key, project);
  return loginStandings(ledger, store, members, project, now, key, slots)
    .filter(row => row.match.slot !== 'off' && !blockedBy(row, now) && !quotaUsedUp(row.quota.windows))
    .sort((a, b) => (a.slot ?? 2) - (b.slot ?? 2));
}

export function routerTierProblem(executor: string, tier: string, value: Tier): string | undefined {
  if (executor === 'codex' && codexSettings(value.text).some(({ key }) => !['model', 'model_reasoning_effort'].includes(key.trim()))) {
    return 'Codex 负责人目前只支持档位中的 model 和 model_reasoning_effort';
  }
  if (executor === 'gemini' && value.text.trim()) {
    try {
      const parsed: unknown = JSON.parse(value.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && Object.keys(parsed).some(key => !['model', 'effort'].includes(key))) return 'Gemini 负责人目前只支持档位中的 model 和 effort';
    } catch { /* The adapter reports malformed JSON. */ }
  }
  const why = ADAPTERS[executor]?.checkTier?.(value);
  return why ? `负责人的档位 ${tier} 用不了：${why}` : undefined;
}

export function hostExecutorAvailable(executor: string, ledger: Ledger): boolean {
  const adapter = ADAPTERS[executor];
  if (!adapter?.probe) return false;
  try {
    if (executor === 'claude') return !!claudePath(inForce(ledger.getTunables(), 'router.cli'));
    return !launchOf([adapter.probe.command], process.env, process.platform, { places: adapter.installs }).verbatim;
  } catch { return false; }
}

// Select a registered, separately usable login on the already chosen machine. Dispatch
// supplies authorization, subscription/route grouping, slot order and occupancy.
export function quotaTarget(ledger: Ledger, logins: LoginStore, projectId: string, leadId: string | null,
  choice: RouterBindingChoice, original: RouterTarget, current: Login | undefined,
  compatible: (login: Login) => boolean, reportedExhausted: boolean) {
  if (!current || original.problem || original.mode === 'queue') return;
  const tier = isTierId(choice.tier) ? choice.tier : 'standard';
  const now = Date.now();
  if (!reportedExhausted) {
    const states = ledger.loginStates();
    if (![...states.values()].some(st => (!isTransientRestReason(st.rest_reason) && restingUntil(st, now))
      || quotaUsedUp(usageNow(st, now)))) return;
    const state = states.get(current.id);
    const peers = quotaPeersOf(logins.list().map(login => {
      const peer = states.get(login.id);
      return { executor: login.executor, state: peer, route: quotaRouteOf(login, peer, tier) };
    }), now);
    const hardState = state && isTransientRestReason(state.rest_reason) ? { ...state, rest_until: null } : state;
    const quota = peers.of(current.executor, hardState, quotaRouteOf(current, state, tier));
    if (!quota.restUntil && !quotaUsedUp(quota.windows)) return;
  }
  const pinned = choice.source === (leadId === null ? 'project' : 'lead');
  if (!pinned) {
    const pool = candidateLogins({ login_id: null, tier }, ledger.loginPool({ project_id: projectId }, true).ids,
      logins, ledger.loginOrder(tier, projectId)).filter(login => login.id !== current.id && !login.poolId
        && isRouterExecutor(login.executor) && compatible(login)
        && !routerTierProblem(login.executor, tier, resolveTier(tier, login)!.value));
    const slots = ledger.taskDispatchPolicy(tier, projectId).slots;
    const candidates = loginStandings(ledger, logins, pool, projectId, now, tier, slots)
      .filter(row => row.match.slot !== 'off' && !quotaUsedUp(row.quota.windows));
    const config = ledger.getTunables();
    const picked = pickLogin(candidates, { now,
      lead: inForce(config, 'dispatch.frontLead'),
      warnAt: inForce(config, 'quota.warnPercent') / 100 });
    if ('pick' in picked) {
      const next = pool.find(login => login.id === picked.pick)!;
      return { ...original, account_id: next.id, account_name: next.name, executor: next.executor,
        substituted: { configured: current.name, used: next.name, why: quotaClosed }, problem: null, quotaBlocked: false };
    }
  }
  return { ...original, problem: pinned ? '负责人固定登录的额度已用完，等待该登录恢复。' : quotaUnavailable, quotaBlocked: true };
}
