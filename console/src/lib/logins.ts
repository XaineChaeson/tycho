import { isPermanentActiveMachine } from './machines.ts';
import type { AccountsAndMachines } from './types.ts';
import type { LoginChoice } from './settings.ts';

// Only configured logins (and synthesized NodePool logins) have an identity that can be selected or saved.
export const loginChoices = (page: Pick<AccountsAndMachines, 'accounts' | 'machines' | 'pool_logins'> | undefined): LoginChoice[] => [
  ...(page?.accounts.map(({ id, name, executor, account_label }) => ({ id, name, executor, accountLabel: account_label })) ?? []),
  ...(page?.machines.filter(isPermanentActiveMachine).flatMap((machine) => (machine.logins ?? []).flatMap((login) =>
    login.configured && login.id !== null ? [{ id: login.id, name: login.name, machine: machine.id, executor: login.executor, accountLabel: login.account_label, routeLabel: login.route_label }] : [])) ?? []),
  ...(page?.pool_logins?.map((login) => ({
    id: login.id,
    name: login.name,
    poolId: login.pool_id,
    executor: login.executor,
    accountLabel: login.account_label,
    routeLabel: login.route_label,
  })) ?? []),
];
