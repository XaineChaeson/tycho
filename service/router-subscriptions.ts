// Execution independently requires
// an identity from the probe and a project grant for the individual login on every read.
import { createHash } from 'node:crypto';
import { isRouterExecutor, registeredAdapter } from '../adapters/access.ts';
import type { Login } from '../runner/snapshot.ts';
import { verifiedAccountKey } from '../shared/dispatch-slots.ts';
import type { ExecutorIdentity } from '../shared/logins.ts';
import { routerCandidateReason, type RouterCandidate } from '../shared/router-candidates.ts';
import { isTierId, resolveTier } from '../shared/tiers.ts';
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';
import type { AgentPlacement } from './agent-placement.ts';
import type { Ledger, LoginState } from './ledger.ts';
import { ownerKeysOf, quotaRouteOf } from './quota-group.ts';
import { reportedAuthState } from './executor-status.ts';
import { routerTierProblem } from './router-quota-target.ts';

export const isSubscription = (id: string) => /^subscription:[a-f0-9]{64}$/.test(id);

function subscriptionId(executor: string, identity: ExecutorIdentity | undefined, route: string | null) {
  if (!identity || !verifiedAccountKey(executor, identity, route)) return null;
  if (registeredAdapter(executor)?.subscriptionIdentity?.(identity) === false) return null;
  const keys = ownerKeysOf(executor, identity, route);
  if (!keys.length) return null;
  return 'subscription:' + createHash('sha256').update(JSON.stringify(keys)).digest('hex');
}

export function reportedSubscription(item: NodeExecutorStatus, auth = reportedAuthState(item)) {
  if (auth !== 'signed_in' || item.error || !isRouterExecutor(item.executor)) return;
  return subscriptionId(item.executor, item.identity, item.identity?.routeLabel ?? null) ?? undefined;
}

export function routerExecutorView(item: NodeExecutorStatus, fresh: boolean) {
  const auth_state = reportedAuthState(item);
  const { quotaOwner: _owner, ...identity } = item.identity ?? {};
  return { ...item, identity: item.identity && identity, auth_state,
    subscription_id: fresh ? reportedSubscription(item, auth_state) : undefined };
}

export interface RouterSubscription { id: string; name: string; executor: string; members: Login[] }

export type SubscriptionLedger = Pick<Ledger, 'loginPool' | 'listAccounts' | 'listMachineLogins' | 'loginStates'>;

export function routerSubscriptions(ledger: SubscriptionLedger, projectId?: string, tier?: string) {
  const allowed = projectId ? new Set(ledger.loginPool({ project_id: projectId }, true).ids) : null;
  return subscriptionGroups([...ledger.listAccounts(), ...ledger.listMachineLogins()], ledger.loginStates(), allowed, tier);
}

export function subscriptionGroups(logins: Login[], states: ReadonlyMap<string, LoginState>, allowed: Set<string> | null, tier?: string) {
  const groups = new Map<string, RouterSubscription>();
  for (const login of logins) {
    if (login.poolId || !isRouterExecutor(login.executor) || (allowed && !allowed.has(login.id))) continue;
    const state = states.get(login.id);
    const route = quotaRouteOf(login, state, isTierId(tier) ? tier : null);
    const id = subscriptionId(login.executor, state?.identity, route);
    if (!id) continue;
    const label = state?.identity.accountLabel || (login.machine ? login.executor : login.name);
    const group = groups.get(id) ?? { id, name: route ? label + ' · ' + route : label, executor: login.executor, members: [] };
    group.members.push(login);
    groups.set(id, group);
  }
  const byName = new Map<string, RouterSubscription>();
  for (const group of groups.values()) {
    const key = group.executor + '/' + group.name;
    const first = byName.get(key);
    if (!first) byName.set(key, group);
    else {
      if (first.name === group.name) first.name += ' · #' + first.id.slice(-6);
      group.name += ' · #' + group.id.slice(-6);
    }
  }
  return groups;
}

export function subscriptionChoice({ id, name, executor, members }: RouterSubscription) {
  return { id, name, executor, member_ids: members.map(login => login.id) };
}

export function subscriptionCandidate(group: RouterSubscription, machines: ReadonlyMap<string, string>, host: string | null | undefined,
  placement: AgentPlacement): RouterCandidate {
  const central = group.members.some(login => !login.machine);
  const refs = central ? [] : group.members.flatMap(({ machine }) => machine ? [machine, machines.get(machine) ?? machine] : []);
  const facts = { ...subscriptionChoice(group), subscription: true, can_route: true,
    machine_refs: refs, host_allowed: central || refs.includes(host ?? '') };
  return { ...facts, reason: routerCandidateReason(facts, placement.placement_mode, placement.placement_machines) };
}

export function subscriptionMemberFits(ledger: Ledger, login: Login, ref: string, tier: string, status?: NodeExecutorStatus) {
  if (login.machine && (!status || status.executor !== login.executor || reportedSubscription(status) !== ref)) return false;
  if (!tier) return true;
  const value = resolveTier(tier, login)?.value;
  if (!value || routerTierProblem(login.executor, tier, value)) return false;
  const fields = registeredAdapter(login.executor)?.tierForm?.parse(value.text);
  if (!fields?.model) return true;
  const catalog = login.machine ? status?.models?.list : ledger.routeCatalog(login, tier);
  const model = catalog?.find(entry => entry.id === fields.model);
  return Boolean(model && (!fields.effort || model.efforts?.includes(fields.effort)));
}
