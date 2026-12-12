import { isRouterExecutor } from '../adapters/all.ts';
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
