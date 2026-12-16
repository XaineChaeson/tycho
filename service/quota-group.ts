// One reading of a subscription's quota, for everyone who asks about it
// (docs/design/usage.md §3, docs/design/roles-and-tiers.md): which logins share an owner, and
// how their reports of one window combine. The dispatcher's pick, the Router's tools and the
// usage page all read the figures from here, so a stale report on one machine's login cannot
// hide a fresh one on another login of the same subscription.
import { registeredAdapter } from '../adapters/access.ts';
import { effectiveRouteOfLogin, normalizeRouteKey, quotaWindowsForRoute, routeQuotaOwner, verifiedAccountKey } from '../shared/dispatch-slots.ts';
import type { Login } from '../runner/snapshot.ts';
import { NEEDS_LOGIN_TEXT } from '../shared/labels.ts';
import type { QuotaLogin } from '../shared/usage.ts';
import type { TierId } from '../shared/tiers.ts';
import { isGatewayOwner, type ExecutorIdentity } from '../shared/logins.ts';
import { isTransientRestReason, restingUntil, usageNow, type LoginState, type UsageWindow } from './ledger.ts';

export type QuotaOwnerKind = 'owner' | 'org';

// The key of one owner of quota. Two logins of one executor with the same key are the same
// subscription, whichever machine or pool holds them. JSON rather than a separator, so a
// login id can never be mistaken for one of these.
export function quotaOwnerKey(executor: string, kind: QuotaOwnerKind, value: string, route?: string | null): string {
  const provider = kind === 'owner' && isGatewayOwner(value) ? null : normalizeRouteKey(route);
  return JSON.stringify(provider === null ? [executor, kind, value] : [executor, kind, value, provider]);
}

// The owner keys of one login: the account's own (an opaque handle from the probe) and the
// organization it belongs to. Nothing when the login has reported neither.
export function ownerKeysOf(executor: string, identity: ExecutorIdentity | undefined | null, route = identity?.routeLabel): string[] {
  if (!identity) return [];
  const keys: string[] = [];
  const owner = routeQuotaOwner(executor, identity, route);
  if (owner) keys.push(quotaOwnerKey(executor, 'owner', owner, route));
  const organization = identity.organizationId?.trim();
  if (organization) keys.push(quotaOwnerKey(executor, 'org', organization, route));
  return keys;
}

// Gateway balances are snapshots. The amount and local alias in the label change
// on each read and cannot identify a rolling subscription window.
const gatewayBalance = (window: string) => /^gateway_(budget|unlimited):/.test(window);
const windowKey = (window: string) => gatewayBalance(window) ? 'gateway_budget:' : window;

function mergeReadings(target: Map<string, UsageWindow>, readings: UsageWindow[]) {
  for (const reading of readings) {
    const key = windowKey(reading.window);
    target.set(key, mergeUsageWindow(target.get(key), reading));
  }
}

export function routeReadings(windows: UsageWindow[], route?: string | null): UsageWindow[] {
  const scoped = quotaWindowsForRoute(windows, route);
  const monetary = (w: UsageWindow) => gatewayBalance(w.window) || /^(balance|bonus_balance|api_balance):/.test(w.window);
  const balances = scoped.filter(monetary);
  if (balances.length < 2) return scoped;
  const latest = balances.reduce((at, w) => Math.max(at, Date.parse(w.at) || 0), 0);
  return scoped.filter(w => !monetary(w) || Date.parse(w.at) === latest);
}

// One window as two peers of a subscription report it, kept as the report that says more:
// inside one cycle usage only grows, so the peak is kept and a stale peer cannot mask another
// peer's exhaustion; across cycles the later cycle is the one that still says anything.
export function mergeUsageWindow(prev: UsageWindow | undefined, next: UsageWindow): UsageWindow {
  if (!prev) return next;
  if (gatewayBalance(next.window)) return Date.parse(next.at) > Date.parse(prev.at) ? next : prev;
  const prevReset = prev.resets_at ? Date.parse(prev.resets_at) : NaN;
  const nextReset = next.resets_at ? Date.parse(next.resets_at) : NaN;
  const sameCycle = (Number.isNaN(prevReset) && Number.isNaN(nextReset))
    || (!Number.isNaN(prevReset) && !Number.isNaN(nextReset) && Math.abs(prevReset - nextReset) <= 10 * 60_000);
  if (sameCycle) return next.used > prev.used ? next : prev;
  if (!Number.isNaN(nextReset) && !Number.isNaN(prevReset)) return nextReset > prevReset ? next : prev;
  return Date.parse(next.at) >= Date.parse(prev.at) ? next : prev;
}

// One login as the merge reads it: what its executor reported, and the identity that says
// which subscription it belongs to.
export function quotaRouteOf(login: Pick<Login, 'provider' | 'tiers'>, state: LoginState | undefined, tier?: TierId | null): string | null {
  return effectiveRouteOfLogin({ tiers: login.tiers, routeLabel: state?.identity.routeLabel }, tier)
    ?? (typeof login.provider?.line === 'string' ? login.provider.line : null);
}

export interface QuotaPeer {
  executor: string;
  state: LoginState | undefined;
  route?: string | null;
}

export interface MergedQuota {
  // The subscription as it stands for this login: its own report, merged with every peer's.
  windows: UsageWindow[];
  // The latest rest among the peers of its subscriptions, in milliseconds.
  restUntil?: number;
}

export interface QuotaPeers {
  // One login's figures, merged with the peers of every subscription it shares.
  of(executor: string, state: LoginState | undefined, route?: string | null): MergedQuota;
}

// Every peer's report of one subscription, merged once: `of()` is then asked per login in the
// same read, so a tick that asks about many logins merges each subscription once.
export function quotaPeersOf(peers: readonly QuotaPeer[], at: number): QuotaPeers {
  const byKey = new Map<string, MergedQuota>();
  for (const peer of peers) {
    const route = peer.route ?? peer.state?.identity.routeLabel;
    const keys = ownerKeysOf(peer.executor, peer.state?.identity, route);
    if (keys.length === 0) continue;
    // A sit-out after the provider's link broke is per machine, not per subscription: it stays
    // that login's own and is not read as a peer's. A used-up quota is the subscription's fact
    // and does spread, which is the whole point of this merge (ledger.ts `restLoginTransient`).
    const rest = isTransientRestReason(peer.state?.rest_reason) ? undefined : restingUntil(peer.state, at);
    const windows = routeReadings(usageNow(peer.state, at), route);
    if (rest === undefined && windows.length === 0) continue;
    for (const key of keys) {
      const held = byKey.get(key) ?? { windows: [] };
      if (rest !== undefined && (held.restUntil === undefined || rest > held.restUntil)) held.restUntil = rest;
      if (windows.length > 0) {
        const merged = new Map(held.windows.map((window) => [windowKey(window.window), window]));
        mergeReadings(merged, windows);
        held.windows = [...merged.values()];
      }
      byKey.set(key, held);
    }
  }
  return {
    of(executor: string, state: LoginState | undefined, route = state?.identity.routeLabel): MergedQuota {
      const windows = new Map(routeReadings(usageNow(state, at), route).map((window) => [windowKey(window.window), window]));
      let rest = restingUntil(state, at);
      for (const key of ownerKeysOf(executor, state?.identity, route)) {
        const peer = byKey.get(key);
        if (!peer) continue;
        if (peer.restUntil !== undefined && (rest === undefined || peer.restUntil > rest)) rest = peer.restUntil;
        mergeReadings(windows, peer.windows);
      }
      return { windows: [...windows.values()], ...(rest === undefined ? {} : { restUntil: rest }) };
    },
  };
}

// Organization-only logins can share window readings, never credentials, readers or policy.
export function groupLogins<T extends { login_id: string; executor: string; identityMixed?: boolean; route?: string | null }>(
  rows: T[], stateOf: (id: string) => LoginState, now: number,
) {
  const groups = new Map<string, T[]>();
  const verified = new Set<string>();
  const bills = new Map<string, string[]>();
  const accounts = new Map<string, string>();
  const billing: (QuotaPeer & { id: string })[] = [];
  for (const row of rows) {
    const state = stateOf(row.login_id);
    const key = !row.identityMixed && verifiedAccountKey(row.executor, state.identity, row.route);
    if (key) verified.add(row.login_id);
    const bucket = key || JSON.stringify([row.login_id]);
    if (!row.identityMixed && registeredAdapter(row.executor)?.identity?.groupingPolicy === 'account') {
      const org = state.identity.organizationId?.trim();
      if (org) {
        const bill = quotaOwnerKey(row.executor, 'org', org, row.route ?? state.identity.routeLabel);
        accounts.set(row.login_id, bucket);
        const ids = bills.get(bill) ?? [];
        ids.push(row.login_id);
        bills.set(bill, ids);
      }
      // Match dispatch's same-cycle peak without letting an owner span different tenants.
      if (org || key) billing.push({ id: row.login_id, executor: row.executor, route: row.route,
        state: org ? { ...state, identity: { ...state.identity, quotaOwner: undefined } } : state });
    }
    const group = groups.get(bucket);
    if (group) group.push(row);
    else groups.set(bucket, [row]);
  }
  const peers = quotaPeersOf(billing, now);
  const merged = new Map(billing.map(p => [p.id, peers.of(p.executor, p.state, p.route)]));
  const sharedUsage = new Map([...merged].map(([id, quota]) => [id, quota.windows]));
  const quotaGroups = new Map<string, number>();
  let ordinal = 0;
  for (const ids of bills.values()) {
    if (new Set(ids.map(id => accounts.get(id))).size < 2) continue;
    for (const id of ids) quotaGroups.set(id, ordinal);
    ordinal++;
  }
  return { groups: [...groups.values()], verified, sharedUsage, quotaGroups, merged };
}

// The same source supplies the group's read status and both refresh actions.
// A managed reader needing login still owns its status.
export function quotaGroupReader<T extends Pick<QuotaLogin, 'machine' | 'read' | 'status'>>(members: readonly T[]): T {
  const managed = members.filter(row => row.machine === null);
  return managed.find(row => row.read.available)
    ?? managed.find(row => row.read.why === NEEDS_LOGIN_TEXT)
    ?? members.find(row => row.read.available)
    ?? members.find(row => row.read.failure)
    ?? members.find(row => !row.status.rejected)
    ?? members[0]!;
}
