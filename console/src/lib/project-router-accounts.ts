import type { AccountsAndMachines } from './types';

export function projectRouterAccounts(data?: AccountsAndMachines) {
  if (!data) return [];
  return [
    ...data.accounts.filter(a=>a.can_route).map(a=>({id:a.id,name:a.name,executor:a.executor,signedIn:a.signed_in === true})),
    ...data.machines.flatMap(m=>(m.logins ?? []).filter(l=>l.can_route && l.configured && l.id)
      .map(l=>({id:l.id!,name:l.name,executor:l.executor,signedIn:l.signed_in === true}))),
  ];
}
