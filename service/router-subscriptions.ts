// Display clusters may include quota-window or masked-label matches. Execution requires
// an identity from the probe and a project grant for the individual login on every read.
import { createHash } from 'node:crypto';
import { isRouterExecutor, ADAPTERS } from '../adapters/all.ts';
import type { Login } from '../runner/snapshot.ts';
import type { ExecutorIdentity } from '../shared/logins.ts';
import { normalizeRouteKey } from '../shared/dispatch-slots.ts';
import { routerCandidateReason, type RouterCandidate } from '../shared/router-candidates.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';
import type { AgentPlacement } from './agent-placement.ts';
import type { Ledger } from './ledger.ts';
import { quotaRouteOf } from './quota-group.ts';
import { routerTierProblem } from './router-quota-target.ts';

export const isSubscription = (id: string) => /^subscription:[a-f0-9]{64}$/.test(id);

function subscriptionId(executor: string, identity: ExecutorIdentity | undefined, route: string | null) {
  const owner = identity?.quotaOwner?.trim() || null;
  const org = identity?.organizationId?.trim() || null;
  if (!owner && !org) return null;
  const key = JSON.stringify([executor, owner, org, normalizeRouteKey(route)]);
  return 'subscription:' + createHash('sha256').update(key).digest('hex');
}

export interface RouterSubscription { id: string; name: string; executor: string; members: Login[] }

export type SubscriptionLedger = Pick<Ledger, 'loginPool' | 'listAccounts' | 'listMachineLogins' | 'loginStates'>;

export function routerSubscriptions(ledger: SubscriptionLedger, projectId?: string, tier?: string) {
  const allowed = projectId ? new Set(ledger.loginPool({ project_id: projectId }, true).ids) : null;
  const groups = new Map<string, RouterSubscription>();
  const states = ledger.loginStates();
  for (const login of [...ledger.listAccounts(), ...ledger.listMachineLogins()]) {
    if (!isRouterExecutor(login.executor) || (allowed && !allowed.has(login.id))) continue;
    const state = states.get(login.id);
    const route = quotaRouteOf(login, state, isTierId(tier) ? tier : null);
    const id = subscriptionId(login.executor, state?.identity, route);
    if (!id) continue;
    const label = state?.identity.accountLabel || login.name;
    const group = groups.get(id) ?? { id, name: route ? label + ' · ' + route : label, executor: login.executor, members: [] };
    group.members.push(login);
    groups.set(id, group);
  }
  return groups;
}

export function subscriptionCandidate(group: RouterSubscription, ledger: Ledger, placement: AgentPlacement): RouterCandidate {
  const central = group.members.some(login => !login.machine);
  const machines = group.members.flatMap(login => login.machine ? [login.machine, ledger.getMachine(login.machine)?.uid ?? login.machine] : []);
  const facts = { id: group.id, name: group.name, executor: group.executor, subscription: true, can_route: true,
    machine_refs: central ? [] : machines, host_allowed: central || machines.includes(ledger.hostMachine() ?? '') };
  return { ...facts, reason: routerCandidateReason(facts, placement.placement_mode, placement.placement_machines) };
}

export function subscriptionMemberFits(ledger: Ledger, login: Login, ref: string, tier: string, status?: NodeExecutorStatus) {
  if (login.machine) {
    if (!status?.installed || status.logged_in !== true || status.unusable ||
      subscriptionId(login.executor, status.identity, status.identity?.routeLabel ?? null) !== ref) return false;
  }
  if (!tier) return true;
  const value = resolveTier(tier, login)?.value;
  if (!value || routerTierProblem(login.executor, tier, value)) return false;
  const fields = ADAPTERS[login.executor]?.tierForm?.parse(value.text);
  if (!fields?.model) return true;
  const catalog = login.machine ? status?.models?.list : ledger.routeCatalog(login, tier);
  const model = catalog?.find(entry => entry.id === fields.model);
  return Boolean(model && (!fields.effort || model.efforts?.includes(fields.effort)));
}
