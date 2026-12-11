import { isSubscription, routerSubscriptions, subscriptionCandidate, type SubscriptionLedger } from './router-subscriptions.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import { writeChange, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { Ctx, Ledger } from './ledger.ts';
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

export function projectRouterCandidates(ledger: Ledger, logins: LoginStore, projectId: string) {
  const placement = ledger.agentPlacement(projectId);
  const host = ledger.hostMachine();
  const machines = new Map(ledger.listMachines().map(m => [m.id, m.uid]));
  const groups = [...routerSubscriptions(ledger, projectId).values()].map(group => subscriptionCandidate(group, ledger, placement));
  return groups.concat(logins.list().map(login => routerCandidate(login, placement.placement_mode, placement.placement_machines,
    host, login.machine ? machines.get(login.machine) : null)));
}

export function validateProjectRouter(ledger: Ledger, logins: LoginStore, projectId: string, account: string | null) {
  if (account === null) return;
  const placement = ledger.agentPlacement(projectId);
  validateRouterSelection(ledger, id => logins.get(id), projectId, account, placement.placement_mode, placement.placement_machines);
}

export function validateRouterSelection(ledger: Ledger, lookup: (id: string) => Login | undefined, projectId: string, account: string,
  mode: 'machine' | 'host', refs: string[]) {
  if (isSubscription(account)) {
    const group = routerSubscriptions(ledger, projectId).get(account);
    if (!group) throw new InputError('这个订阅没有得到项目授权的负责人登录');
    return;
  }
  const login = lookup(account);
  if (!login) throw new InputError('负责人账号已不存在');
  const { reason } = routerCandidate(login, mode, refs, ledger.hostMachine(),
    login.machine ? ledger.getMachine(login.machine)?.uid : null);
  if (reason) throw new InputError(reason);
}

export function subscriptionChoices(ledger: Ledger) {
  return [...routerSubscriptions(ledger).values()].map(({ id, name, executor }) => ({ id, name, executor }));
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
