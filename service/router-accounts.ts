import { isSubscription, routerSubscriptions, subscriptionCandidate, subscriptionChoice, subscriptionGroups, type SubscriptionLedger } from './router-subscriptions.ts';
import type { InheritedRouter } from '../shared/router-candidates.ts';
import type { Settings } from './settings.ts';
import { resolveRouterBinding } from './router-binding.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import { writeChange, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { Ctx, Ledger } from './ledger.ts';
import { rankedLogins, routerTierProblem } from './router-quota-target.ts';
import { routerCandidate } from './router-placement.ts';

export function projectRouterWriter(db: Db, write: <T>(fn: () => T) => T) {
  return function setProjectRouter(projectId: string, account: string | null, tier: string | null, ctx: Ctx): void {
    write(() => {
      const project = db.get<{router_account: string | null; router_tier: string | null}>('SELECT router_account, router_tier FROM project WHERE id = ?', projectId);
      if (!project) throw new InputError('没有这个项目');
      if (account === null && tier !== null) throw new InputError('沿用服务默认负责人时也沿用它的档位');
      if (tier !== null && !isTierId(tier)) throw new InputError('负责人档位无效');
      if (project.router_account === account && project.router_tier === tier) return;
      db.run('UPDATE project SET router_account = ?, router_tier = ? WHERE id = ?', account, tier, projectId);
      writeChange(db, 'project.update', ctx, {}, { project_id: projectId, router: { account, tier } });
    });
  };
}

export function projectRouterCandidates(ledger: Ledger, logins: LoginStore, projectId: string,
  placement = ledger.agentPlacement(projectId), allowed = new Set(ledger.loginPool({project_id: projectId}, true).ids)) {
  const host = ledger.hostMachine();
  const machines = new Map(ledger.listMachines().map(m => [m.id, m.uid]));
  const all = logins.list();
  const groups = subscriptionGroups(all, ledger.loginStates(), allowed);
  return [...groups.values()].map(group => subscriptionCandidate(group, machines, host, placement))
    .concat(all.map(login => routerCandidate(login, placement.placement_mode, placement.placement_machines,
      host, login.machine ? machines.get(login.machine) : null, allowed.has(login.id))));
}

type RouterFields = { router_account: string | null; router_tier: string | null };

// Omit the edited level so that switching an unsaved draft back to inheritance
// uses the upstream choice, even if the current placement cannot run it.
function inheritedRouter(settings: Pick<Settings, 'get'>, project?: RouterFields): InheritedRouter | null {
  const { account, tier, source } = resolveRouterBinding({project,
    globalAccount: settings.get('router.account'), globalTier: settings.get('router.tier')});
  return source !== 'lead' && account && (!tier || isTierId(tier)) ? {account, tier, source} : null;
}

// A provider override may split or merge an otherwise verified subscription.
function sameSubscriptionMembers(ids: string[], members: Login[] | undefined) {
  const expected = new Set(ids);
  return members?.length === expected.size && members.every(m => expected.has(m.id));
}

// Only the unfiltered, tier-specific identity index can be shared across projects in one response.
export function routerPreferences(ledger: Ledger, logins: LoginStore, settings: Pick<Settings, 'get'>) {
  const global = inheritedRouter(settings);
  const tiers = new Map<string, ReturnType<typeof routerSubscriptions>>();
  return (row: RouterFields & {id: string}, placement: ReturnType<Ledger['agentPlacement']>) => {
    const allowed = new Set(ledger.loginPool({project_id: row.id}, true).ids);
    const candidates = projectRouterCandidates(ledger, logins, row.id, placement, allowed);
    function available(choice: InheritedRouter | null) {
      if (!choice) return null;
      const candidate = candidates.find(c => c.id === choice.account);
      if (!candidate?.can_route || candidate.blocked_reason) return null;
      if (!candidate.subscription) {
        if (candidate.machine_refs.length || candidates.some(c => c.member_ids?.includes(choice.account))) return null;
        const login = logins.list().find(l => l.id === choice.account);
        if (login?.credential !== 'set') return null;
        if (choice.tier) {
          const value = resolveTier(choice.tier, login)?.value;
          if (!value || routerTierProblem(login.executor, choice.tier, value)) return null;
        }
        return rankedLogins(ledger, logins, row.id, choice.tier, [login]).length ? choice : null;
      }
      if (!candidate.member_ids?.length) return null;
      if (choice.tier) {
        if (!tiers.has(choice.tier)) tiers.set(choice.tier, routerSubscriptions(ledger, undefined, choice.tier));
        const members = tiers.get(choice.tier)!.get(choice.account)?.members.filter(m => allowed.has(m.id));
        if (!sameSubscriptionMembers(candidate.member_ids, members)) return null;
      }
      return choice;
    }
    const account = row.router_account;
    const router = available(global);
    return {
      router_candidates: candidates,
      router: {account, account_name: candidates.find(c => c.id === account)?.name ?? null, tier:row.router_tier},
      router_inheritance: {router, lead: account === null ? router : available(inheritedRouter(settings, row))},
    };
  };
}

type SelectionLedger = SubscriptionLedger & Pick<Ledger, 'getMachine' | 'hostMachine' | 'agentPlacement'>;

export function validateProjectRouter(ledger: SelectionLedger, logins: LoginStore, projectId: string,
  account: string | null, leadId: string | null = null) {
  if (account === null) return;
  const placement = ledger.agentPlacement(projectId, leadId);
  validateRouterSelection(ledger, id => logins.get(id), projectId, account, placement.placement_mode, placement.placement_machines);
}

export function validateRouterSelection(ledger: SelectionLedger, lookup: (id: string) => Login | undefined, projectId: string, account: string,
  mode: 'machine' | 'host', refs: string[]) {
  if (isSubscription(account)) {
    const group = routerSubscriptions(ledger, projectId).get(account);
    if (!group) throw new InputError('这个订阅没有得到项目授权的负责人登录');
    return;
  }
  const login = lookup(account);
  if (!login) throw new InputError('负责人账号已不存在');
  const { reason } = routerCandidate(login, mode, refs, ledger.hostMachine(),
    login.machine ? ledger.getMachine(login.machine)?.uid : null, ledger.loginPool({ project_id: projectId }, true).ids.includes(login.id));
  if (reason) throw new InputError(reason);
}

export function globalRouterProblem(ledger: Ledger, account: unknown) {
  if (account === '') return null;
  if (typeof account !== 'string') return '请选择负责人账号';
  if (isSubscription(account)) return routerSubscriptions(ledger).has(account) ? null : '未找到已核实的账号';
  const login = ledger.getAccount(account) ?? ledger.getMachineLoginById(account);
  return login ? routerCandidate(login, 'host', [], ledger.hostMachine(), null, true).reason : '负责人账号不存在';
}

export function subscriptionChoices(ledger: Ledger) {
  return [...routerSubscriptions(ledger).values()].map(subscriptionChoice);
}

export function routerAccountName(ledger: SubscriptionLedger, logins: LoginStore, account: string | null, projectId: string) {
  if (!account) return null;
  if (isSubscription(account)) return routerSubscriptions(ledger, projectId).get(account)?.name ?? null;
  return logins.get(account)?.name ?? null;
}

export function parseRouterForm(raw: unknown, logins: LoginStore) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InputError('负责人设置无效');
  const { account, tier } = raw as Record<string, unknown>;
  if (account !== null && (typeof account !== 'string' || !account)) throw new InputError('请选择负责人账号');
  if (tier !== null && !isTierId(tier)) throw new InputError('请选择有效的负责人档位');
  if (account && tier && !isSubscription(account) && !resolveTier(tier, logins.get(account) ?? { tiers: {} })) throw new InputError('这个登录没有所选档位');
  return { account, tier };
}
