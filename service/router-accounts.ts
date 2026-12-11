import type { LoginStore } from '../runner/snapshot.ts';
import { isTierId } from '../shared/tiers.ts';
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
  return logins.list().map(login => routerCandidate(login, placement.placement_mode, placement.placement_machines,
    host, login.machine ? machines.get(login.machine) : null));
}

export function validateProjectRouter(ledger: Ledger, logins: LoginStore, projectId: string, account: string | null) {
  if (account === null) return;
  const login = logins.get(account);
  if (!login) throw new InputError('负责人账号已不存在');
  const placement = ledger.agentPlacement(projectId);
  const { reason } = routerCandidate(login, placement.placement_mode, placement.placement_machines, ledger.hostMachine(),
    login.machine ? ledger.getMachine(login.machine)?.uid : null);
  if (reason) throw new InputError(reason);
}
