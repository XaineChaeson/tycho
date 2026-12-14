// Logical-account priority slots per tier (P1 primary load-balanced, P2 fallback, off excluded).
// Centralized accounts keep their opaque account id; machine-authorized logins of the same
// executor and effective channel/route share one logical key (`executor:<executor>` or
// `executor:<executor>:<route>`) so identical multi-machine logins stay collapsed into one row
// while distinct routes/providers (e.g. office LAN `lan-gw` vs paid `deepseek-official`)
// naturally split into independent priority slots.
import { isGatewayOwner } from './logins.ts';
import { t } from './i18n.ts';
import { TIER_IDS, type TierId } from './tiers.ts';

export type DispatchSlotName = 'p1' | 'p2' | 'off';

export interface TierDispatchSlots {
  p1: string[];
  p2: string[];
  off: string[];
}

export type DispatchSlotsConfig = Partial<Record<TierId, TierDispatchSlots>>;

export const DISPATCH_SLOTS_SETTING_KEY = 'dispatch_slots';

const TIER_PROVIDER_LINE = /^\s*["']?provider["']?\s*[:=]\s*["']?([A-Za-z0-9._:/-]+)["']?\s*,?\s*(?:#.*)?$/gm;

export interface SlotLoginLike {
  id: string;
  executor: string;
  machine?: string | null;
  poolId?: string | null;
  route?: string | null;
  routeLabel?: string | null;
  route_label?: string | null;
  tiers?: Record<string, { text?: string } | undefined> | null;
}

export function normalizeRouteKey(route: string | null | undefined): string | null {
  if (typeof route !== 'string') return null;
  const trimmed = route.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function providersInTierText(text: string | undefined): string[] {
  if (typeof text !== 'string' || !text.includes('provider')) return [];
  const providers: string[] = [];
  TIER_PROVIDER_LINE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TIER_PROVIDER_LINE.exec(text)) !== null) {
    const value = match[1]?.trim();
    if (value && !providers.includes(value)) providers.push(value);
  }
  return providers;
}

// Extract the effective route/provider of a login: when `tier` is given, that tier's explicit
// `provider` takes priority so multi-provider tiers route independently; otherwise a single
// consistent tier `provider` wins over the machine-reported default `routeLabel`.
export function effectiveRouteOfLogin(
  login: {
    route?: string | null;
    routeLabel?: string | null;
    route_label?: string | null;
    tiers?: Record<string, { text?: string } | undefined> | null;
  },
  tier?: TierId | null,
): string | null {
  if (typeof login.route === 'string') {
    const trimmed = login.route.trim();
    if (trimmed) return trimmed;
  }
  const reported = (login.routeLabel ?? login.route_label)?.trim() || null;
  if (tier) {
    // An explicitly blank patch uses the machine default. Only a missing light
    // patch can inherit another tier's provider.
    const patch = login.tiers?.[tier] ?? (tier === 'light' ? login.tiers?.standard : undefined);
    const tierProviders = providersInTierText(patch?.text);
    return tierProviders.length === 1 ? tierProviders[0]! : reported;
  }
  const providers: string[] = [];
  if (login.tiers && typeof login.tiers === 'object') {
    for (const entry of Object.values(login.tiers)) {
      for (const value of providersInTierText(entry?.text)) {
        if (!providers.includes(value)) providers.push(value);
      }
    }
  }
  if (providers.length === 1) return providers[0]!;
  return reported;
}

export interface SlotIdentityLike {
  organizationId?: string | null;
  quotaOwner?: string | null;
  accountLabel?: string | null;
  routeLabel?: string | null;
}

// A local probe identifies the default provider, not every provider the tier can select.
export function routeQuotaOwner(executor: string, identity: SlotIdentityLike | undefined, route?: string | null) {
  const reported = normalizeRouteKey(identity?.routeLabel);
  if (executor === 'dsh' && reported && reported !== normalizeRouteKey(route)) return null;
  return identity?.quotaOwner?.trim() || null;
}

// Resolve every peer login id (centralized accounts first, then peer machine/pool logins)
// that provably represents the exact same billing/subscription identity as `login`, so
// dispatch slot priority follows Account identity regardless of machine or NodePool placement.
export function equivalentSlotKeys(
  login: SlotLoginLike,
  allLogins: readonly SlotLoginLike[],
  identityOf: (loginId: string) => SlotIdentityLike | undefined,
  tier?: TierId | null,
): string[] {
  if (!login.machine && !login.poolId) return [];
  const ownId = identityOf(login.id);
  const ownOrg = ownId?.organizationId?.trim() || null;
  const ownLabel = login.executor === 'dsh' ? null : ownId?.accountLabel?.trim().toLowerCase() || null;
  const ownRoute = effectiveRouteOfLogin({ routeLabel: ownId?.routeLabel, tiers: login.tiers }, tier)?.toLowerCase() || null;
  const ownOwner = routeQuotaOwner(login.executor, ownId, ownRoute);
  if (!ownOrg && !ownOwner && !ownLabel) return [];
  const centralKeys: string[] = [];
  const peerKeys: string[] = [];
  for (const candidate of allLogins) {
    if (candidate.id === login.id || candidate.executor !== login.executor) continue;
    const candId = identityOf(candidate.id);
    if (!candId) continue;
    const sameOrg = Boolean(ownOrg && candId.organizationId?.trim() === ownOrg);
    const candRoute = effectiveRouteOfLogin({ routeLabel: candId.routeLabel, tiers: candidate.tiers }, tier)?.toLowerCase() || null;
    const sameOwner = ownOwner && routeQuotaOwner(candidate.executor, candId, candRoute) === ownOwner
      && (login.executor !== 'dsh' || isGatewayOwner(ownOwner) || ownRoute === candRoute || !ownId?.routeLabel);
    const sameLabel = Boolean(
      !(ownOwner && candId.quotaOwner) && !(ownOrg && candId.organizationId) && ownLabel
      && candId.accountLabel?.trim().toLowerCase() === ownLabel
      && ownRoute === candRoute,
    );
    if (!sameOrg && !sameOwner && !sameLabel) continue;
    if (!candidate.machine && !candidate.poolId) {
      centralKeys.push(candidate.id);
    } else {
      peerKeys.push(candidate.id);
    }
  }
  return [...centralKeys, ...peerKeys];
}

export function logicalAccountKey(login: SlotLoginLike, tier?: TierId | null): string {
  if (!login.machine && !login.poolId) return login.id;
  const route = normalizeRouteKey(login.route !== undefined ? login.route : effectiveRouteOfLogin(login, tier));
  return route ? `executor:${login.executor}:${route}` : `executor:${login.executor}`;
}

export function parseExecutorSlotKey(key: string): { executor: string; route: string | null } | null {
  if (!key.startsWith('executor:')) return null;
  const rest = key.slice('executor:'.length);
  if (!rest) return null;
  const sep = rest.indexOf(':');
  if (sep < 0) return { executor: rest, route: null };
  const executor = rest.slice(0, sep);
  const route = normalizeRouteKey(rest.slice(sep + 1));
  return executor ? { executor, route } : null;
}

export function isExecutorSlotKey(key: string): boolean {
  return parseExecutorSlotKey(key) !== null;
}

export function executorOfSlotKey(key: string): string | null {
  return parseExecutorSlotKey(key)?.executor ?? null;
}

function dedupeStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

// Normalize a single tier's slots so every key appears in at most one slot (p1 > p2 > off).
export function normalizeTierSlots(raw: unknown): TierDispatchSlots | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.p1 === undefined && obj.p2 === undefined && obj.off === undefined) return null;
  const seen = new Set<string>();
  const take = (list: unknown): string[] => {
    const out: string[] = [];
    for (const key of dedupeStrings(list)) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  };
  return {
    p1: take(obj.p1),
    p2: take(obj.p2),
    off: take(obj.off),
  };
}

export function normalizeDispatchSlotsConfig(raw: unknown, tiers: readonly TierId[] = TIER_IDS): DispatchSlotsConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: DispatchSlotsConfig = {};
  for (const tier of tiers) {
    const normalized = Object.hasOwn(obj, tier) ? normalizeTierSlots(obj[tier]) : null;
    if (normalized) out[tier] = normalized;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function parseDispatchSlots(raw: string | null | undefined, tiers?: readonly TierId[]): DispatchSlotsConfig | null {
  if (!raw) return null;
  try {
    return normalizeDispatchSlotsConfig(JSON.parse(raw), tiers);
  } catch {
    return null;
  }
}

// Parse project `dispatch_order_json`, supporting both new priority-slot configs (per-tier
// `{ p1, p2, off }` objects) and legacy linear login-id arrays (`string[]`) seamlessly without
// a database migration.
export function parseProjectDispatchConfig(raw: string | null | undefined, tiers: readonly TierId[] = TIER_IDS): {
  slots: DispatchSlotsConfig | null;
  order: Partial<Record<TierId, string[]>> | null;
} {
  if (!raw) return { slots: null, order: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { slots: null, order: null };
    const obj = parsed as Record<string, unknown>;
    const slots: DispatchSlotsConfig = {};
    const order: Partial<Record<TierId, string[]>> = {};
    for (const tier of tiers) {
      if (!Object.hasOwn(obj, tier)) continue;
      const value = obj[tier];
      if (Array.isArray(value)) {
        const unique = dedupeStrings(value);
        if (unique.length > 0) order[tier] = unique;
      } else {
        const normalized = normalizeTierSlots(value);
        if (normalized) slots[tier] = normalized;
      }
    }
    return {
      slots: Object.keys(slots).length > 0 ? slots : null,
      order: Object.keys(order).length > 0 ? order : null,
    };
  } catch {
    return { slots: null, order: null };
  }
}

// Resolve a login's slot within a tier's configured slots, matching from most specific to broadest:
//   1. Exact login.id
//   2. Route-qualified logical key (`executor:<executor>:<route>`)
//   3. Legacy executor-wide logical key (`executor:<executor>`)
// Unmentioned logical keys default to slot 2 (safe fallback) so newly added accounts work
// immediately without unexpectedly hijacking P1.
export function slotMatch(
  login: SlotLoginLike,
  tierSlots: TierDispatchSlots | undefined,
  extraKeys: readonly string[] = [],
  tier?: TierId | null,
): { slot: 1 | 2 | 'off' | undefined; key: string | null } {
  if (!tierSlots) return { slot: undefined, key: null };
  const candidates: string[] = [login.id];
  for (const key of extraKeys) {
    if (key && !candidates.includes(key)) candidates.push(key);
  }
  const specific = logicalAccountKey(login, tier);
  if (!candidates.includes(specific)) candidates.push(specific);
  if (login.machine || login.poolId) {
    const broad = `executor:${login.executor}`;
    if (!candidates.includes(broad)) candidates.push(broad);
  }
  for (const key of candidates) {
    if (tierSlots.off.includes(key)) return { slot: 'off', key };
    if (tierSlots.p1.includes(key)) return { slot: 1, key };
    if (tierSlots.p2.includes(key)) return { slot: 2, key };
  }
  return { slot: 2, key: null };
}

// Resolve the effective tier content first, including light's fallback to standard.
export function dispatchSlotIdentity(login: SlotLoginLike, identity: SlotIdentityLike | undefined, tier: TierId | null, tierValue?: { text?: string }) {
  const route = effectiveRouteOfLogin({ routeLabel: identity?.routeLabel, tiers: tier ? { [tier]: tierValue } : login.tiers }, tier);
  return { ...login, route };
}

export function matchDispatchSlot(login: SlotLoginLike, slots: TierDispatchSlots | undefined, all: readonly SlotLoginLike[],
  identityOf: (id: string) => SlotIdentityLike | undefined, tier: TierId | null, tierValue?: { text?: string }) {
  const scoped = dispatchSlotIdentity(login, identityOf(login.id), tier, tierValue);
  return slotMatch(scoped, slots, slots ? equivalentSlotKeys(login, all, identityOf, tier) : [], tier);
}

export function slotForLogin(login: SlotLoginLike, slots: TierDispatchSlots | undefined, extraKeys: readonly string[] = [], tier?: TierId | null) {
  return slotMatch(login, slots, extraKeys, tier).slot;
}

// Derive a clean default P1/P2 slot view from configured slots (with smooth inheritance from
// legacy broad `executor:<exec>` keys to route-split keys `executor:<exec>:<route>`) or from
// legacy linear dispatch_order when explicit slots have not yet been saved.
export function deriveEffectiveTierSlots(
  logicalKeys: readonly string[],
  configured: TierDispatchSlots | undefined,
  legacyOrder: readonly string[] = [],
  fallbackKeys?: ReadonlyMap<string, readonly string[]>,
): TierDispatchSlots {
  const known = new Set(logicalKeys);
  if (configured) {
    const p1 = configured.p1.filter((k) => known.has(k));
    const p2 = configured.p2.filter((k) => known.has(k));
    const off = configured.off.filter((k) => known.has(k));
    const placed = new Set([...p1, ...p2, ...off]);
    for (const key of logicalKeys) {
      if (placed.has(key)) continue;
      const fallbacks: string[] = [];
      const extra = fallbackKeys?.get(key);
      if (extra) fallbacks.push(...extra);
      const parsed = parseExecutorSlotKey(key);
      if (parsed?.route) fallbacks.push(`executor:${parsed.executor}`);
      let inherited = false;
      for (const broad of fallbacks) {
        if (configured.off.includes(broad)) {
          off.push(key);
          inherited = true;
          break;
        }
        if (configured.p1.includes(broad)) {
          p1.push(key);
          inherited = true;
          break;
        }
        if (configured.p2.includes(broad)) {
          p2.push(key);
          inherited = true;
          break;
        }
      }
      if (!inherited) p2.push(key);
    }
    return { p1, p2, off };
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const key of [...legacyOrder, ...logicalKeys]) {
    if (!known.has(key) || seen.has(key)) continue;
    seen.add(key);
    ordered.push(key);
  }
  if (ordered.length === 0) return { p1: [], p2: [], off: [] };
  return {
    p1: [ordered[0]!],
    p2: ordered.slice(1),
    off: [],
  };
}


export interface QuotaWindowInput {
  window: string;
  used: number;
  resets_at?: string | null;
  resetsAt?: string | null;
}

// Wallet reports can include several providers on one machine. Their existing window
// names are the evidence of ownership; a subscription window has no such route tag.
export function quotaWindowsForRoute<T extends { window: string }>(windows: readonly T[], route: string | null | undefined): T[] {
  const provider = normalizeRouteKey(route);
  const official = provider === 'deepseek-official' || provider === 'official';
  const wallet = /^(?:balance|bonus_balance|api_balance):/;
  const gateway = /^gateway_(?:budget|unlimited):(?:([^:$]+):)?/;
  const sources = new Set<string>();
  if (provider === null) {
    for (const { window } of windows) {
      if (wallet.test(window)) sources.add('wallet');
      const match = gateway.exec(window);
      if (match) sources.add('gateway:' + (normalizeRouteKey(match[1]) ?? ''));
    }
  }
  const mixed = sources.size > 1;
  return windows.filter(({ window }) => {
    if (wallet.test(window)) return !mixed && (provider === null || official);
    const match = gateway.exec(window);
    if (!match) return true;
    return !mixed && !official && (!match[1] || provider === null || normalizeRouteKey(match[1]) === provider);
  });
}

export interface QuotaPressureSummary {
  /** Largest active subscription window usage in [0, 1], or undefined if no subscription window exists. */
  peakUsage?: number;
  /** Monotonic scarcity score (lower = dispatch here first). */
  pressure: number;
  /** Classification of the login's quota profile. */
  kind: 'subscription' | 'unlimited' | 'payg' | 'unknown';
}

function estimateWindowResetHours(windowName: string, resetsIso: string | null | undefined, now: number): number {
  if (typeof resetsIso === 'string' && resetsIso.trim() !== '') {
    const parsed = Date.parse(resetsIso);
    if (Number.isFinite(parsed)) {
      return Math.max(0.25, (parsed - now) / 3_600_000);
    }
  }
  if (/five_hour|5h/i.test(windowName)) return 5;
  if (/day|24h/i.test(windowName) && !/seven_day|7d/i.test(windowName)) return 24;
  if (/seven_day|7d|week/i.test(windowName)) return 120;
  return 24;
}

// Burn-rate aware scarcity scoring for the live dispatcher:
//   - Subscription windows weigh both current utilization (`used`) and remaining horizon until reset:
//     a window resetting soon (e.g. 5h window in 2h) has LOWER pressure than a long-horizon window
//     at the same utilization (e.g. 7d window resetting in 4 days), so expiring quota is used first
//     while scarce long-horizon quota (e.g. Codex 91% used with 3.7d left) is protected.
//   - Unlimited LAN gateways (`gateway_unlimited:*`) receive low pressure (0.20).
//   - Pay-as-you-go wallets (`balance:*`/`spend:*`) receive 0.75 and unreadable/unknown quotas
//     receive 0.65 so healthy subscriptions (<55% used) are never starved by unknown/payg logins.
export function quotaPressureOf(windows: readonly QuotaWindowInput[], now: number): QuotaPressureSummary {
  let hasUnlimited = false;
  let hasPayg = false;
  let peakUsage: number | undefined;
  let subPressure = 0;

  for (const item of windows) {
    const resets = item.resets_at ?? item.resetsAt ?? null;
    if (typeof resets === 'string' && resets.trim() !== '') {
      const ts = Date.parse(resets);
      if (Number.isFinite(ts) && ts <= now) continue;
    }
    const name = item.window ?? '';
    if (name.startsWith('gateway_unlimited:')) {
      hasUnlimited = true;
      continue;
    }
    if (
      name.startsWith('balance:')
      || name.startsWith('bonus_balance:')
      || name.startsWith('api_balance:')
      || name.startsWith('spend:')
    ) {
      hasPayg = true;
      continue;
    }
    if (typeof item.used !== 'number' || !Number.isFinite(item.used)) continue;
    const clamped = Math.max(0, Math.min(1, item.used));
    peakUsage = peakUsage === undefined ? clamped : Math.max(peakUsage, clamped);
    const hours = estimateWindowResetHours(name, resets, now);
    const horizonWeight = 0.75 + 0.25 * Math.min(2.0, Math.log2(1 + hours / 5) / 2.2);
    const weighted = clamped * horizonWeight;
    if (weighted > subPressure) subPressure = weighted;
  }

  if (peakUsage !== undefined) {
    return { kind: 'subscription', peakUsage, pressure: Number(subPressure.toFixed(4)) };
  }
  if (hasUnlimited) {
    return { kind: 'unlimited', pressure: 0.2 };
  }
  if (hasPayg) {
    return { kind: 'payg', pressure: 0.75 };
  }
  return { kind: 'unknown', pressure: 0.65 };
}

export function sameTierSlots(a: TierDispatchSlots | undefined, b: TierDispatchSlots | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const sameList = (x: readonly string[], y: readonly string[]): boolean =>
    x.length === y.length && x.every((v, i) => v === y[i]);
  return sameList(a.p1, b.p1) && sameList(a.p2, b.p2) && sameList(a.off, b.off);
}

export function sameDispatchSlotsConfig(a: DispatchSlotsConfig | null | undefined, b: DispatchSlotsConfig | null | undefined): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return TIER_IDS.every((tier) => sameTierSlots(a[tier], b[tier]));
}

// Omitting the catalogue preserves the built-in descriptions. Passing an unloaded
// catalogue must never have the same effect as choosing that legacy overload.
export function executionPermissionSummary(
  executor: string | null | undefined,
  permissionMode: string | null | undefined,
  ...catalogue: [] | [permissionModes: Readonly<Record<string, readonly string[]>> | null | undefined]
): {
  mode: string;
  label: string;
  autoFullAccess: boolean;
} {
  const unknown = () => ({ mode: 'unknown', label: t('sh.dispatchSlots.perm.unknown'), autoFullAccess: false });
  if (typeof executor !== 'string' || !executor) return unknown();
  const summary = describePermission(executor, permissionMode);
  if (!summary) return unknown();
  if (!catalogue.length) return summary;
  const [modes] = catalogue;
  const allowed = modes && Object.hasOwn(modes, executor) ? modes[executor] : undefined;
  if (!Array.isArray(allowed)) return unknown();
  return Array.prototype.some.call(allowed, (mode, i) => Object.hasOwn(allowed, i) && mode === summary.mode)
    ? summary : unknown();
}

function describePermission(executor: string, raw: string | null | undefined) {
  if (executor === 'claude') {
    const mode = raw ?? 'bypassPermissions';
    if (mode === 'bypassPermissions') return { mode, label: t('sh.dispatchSlots.perm.fullAuto'), autoFullAccess: true };
    if (mode === 'acceptEdits') return { mode, label: t('sh.dispatchSlots.perm.claudeAcceptEdits'), autoFullAccess: false };
    if (mode === 'plan') return { mode, label: t('sh.dispatchSlots.perm.planReadOnly'), autoFullAccess: false };
    if (mode === 'default') return { mode, label: t('sh.dispatchSlots.perm.custom', { mode }), autoFullAccess: false };
  }
  if (executor === 'gemini') {
    const mode = raw ?? 'dangerously-skip-permissions';
    if (mode === 'dangerously-skip-permissions') return { mode, label: t('sh.dispatchSlots.perm.geminiFullAuto'), autoFullAccess: true };
    if (mode === 'accept-edits') return { mode, label: t('sh.dispatchSlots.perm.geminiAcceptEdits'), autoFullAccess: false };
    if (mode === 'plan') return { mode, label: t('sh.dispatchSlots.perm.planReadOnly'), autoFullAccess: false };
    if (mode === 'auto') return { mode, label: t('sh.dispatchSlots.perm.geminiNative', { mode }), autoFullAccess: false };
  }
  if (executor === 'dsh') {
    const mode = raw ?? 'danger-full-access';
    if (mode === 'danger-full-access') return { mode, label: t('sh.dispatchSlots.perm.fullAuto'), autoFullAccess: true };
    if (mode === 'workspace-write') return { mode, label: t('sh.dispatchSlots.perm.workspaceWrite'), autoFullAccess: false };
    if (mode === 'read-only') return { mode, label: t('sh.dispatchSlots.perm.readOnly'), autoFullAccess: false };
  }
  if (executor === 'codex') {
    const mode = raw ?? 'danger-full-access';
    if (mode === 'danger-full-access') return { mode, label: t('sh.dispatchSlots.perm.codexFullAuto'), autoFullAccess: true };
    if (mode === 'inherit-machine') return { mode, label: t('sh.dispatchSlots.perm.codexInherit'), autoFullAccess: false };
    if (mode === 'workspace-write') return { mode, label: t('sh.dispatchSlots.perm.workspaceWrite'), autoFullAccess: false };
    if (mode === 'read-only') return { mode, label: t('sh.dispatchSlots.perm.readOnly'), autoFullAccess: false };
  }
}
