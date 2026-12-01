// Logical-account Routing Matrix (P1 primary load-balanced, P2 fallback, off excluded) shared by
// AccountsPage (global defaults + Dispatch Simulator) and ProjectSettings (per-project overrides).
import { ArrowDown, ChevronDown, Layers, SlidersHorizontal } from 'lucide-react';
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { t as translate } from '@shared/i18n.ts';
import { tierDisplayLabel } from '@shared/labels.ts';
import { TIERS, tierValueFrom, type TierId } from '@shared/tiers.ts';
import {
  deriveEffectiveTierSlots,
  effectiveRouteOfLogin,
  logicalAccountKey,
  quotaPressureOf,
  type DispatchSlotName,
  type DispatchSlotsConfig,
  type TierDispatchSlots,
} from '@shared/dispatch-slots.ts';
import { latestQuota } from '@shared/usage.ts';
import { formatProviderName, formatSpecialQuotaLabel } from '@/components/account-quota-popover';
import { Dot, Problem } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import { isActiveMachine } from '@/lib/machines';
import type { Account, AccountsAndMachines, Machine, MachineLogin } from '@/lib/types';
import { cn } from '@/lib/utils';

export interface LogicalAccountEntry {
  key: string;
  name: string;
  identityHint: string | null;
  executor: string;
  route: string | null;
  scopeShort: string;
  quotaLabel: string;
  /** Remaining share 0..100 for simulator display (higher is fresher; 100 for unlimited/unknown). */
  quotaRemain: number;
  /** Peak subscription window usage in [0, 1], undefined for unlimited/payg/unknown. */
  peakUsage?: number;
  /** Burn-rate scarcity score from `quotaPressureOf()` (lower = preferred on active tie). */
  pressure: number;
  maxRuns: number | null;
  availableMachines: string[];
  allMachines: boolean;
  /** True for NodePool virtual local-executor logins (`pool:<pool_id>:<executor>`). */
  isPool?: boolean;
  /** Underlying login IDs belonging to this logical account (for legacy dispatch_order derivation). */
  loginIds: string[];
  /** Broad fallback keys (e.g. `executor:gemini`) used to inherit existing saved slot placement. */
  fallbackKeys: string[];
  /** Per-tier support map derived from underlying logins' configured tiers (true for all if none declared). */
  supportedTiers: Record<TierId, boolean>;
}

function usageSummaryOf(usage: NonNullable<Account['status']>['usage']): { label: string; remain: number } {
  if (usage.length === 0) return { label: translate('acct.slots.usagePayg'), remain: 100 };
  for (const item of usage) {
    const special = formatSpecialQuotaLabel(item.window);
    if (special) return { label: `${special.label} ${special.value}`, remain: 100 };
  }
  let peak = usage[0]!;
  for (const item of usage) {
    if (item.used > peak.used) peak = item;
  }
  const remain = Math.max(0, Math.min(100, Math.round((1 - peak.used) * 100)));
  const prefix = peak.window === 'five_hour' ? '5h' : peak.window === 'seven_day' ? '7d' : translate('acct.slots.windowGeneric');
  return { label: translate('acct.slots.windowRemain', { prefix, remain }), remain };
}

function supportedTiersOf(tiersList: readonly (Record<string, { kind: string; text: string } | undefined> | undefined)[]): Record<TierId, boolean> {
  const hasAny = tiersList.some((raw) => raw && Object.keys(raw).length > 0);
  if (!hasAny) return { operate: true, execute: true, decide: true };
  const supports = (tierId: TierId): boolean =>
    tiersList.some((raw) => {
      if (!raw) return false;
      return tierValueFrom(raw, tierId) !== undefined || Boolean(raw[tierId]);
    });
  return {
    operate: supports('operate'),
    execute: supports('execute'),
    decide: supports('decide'),
  };
}

// Map machine-local login IDs that are provably the exact same subscription account as a
// centralized `全机分发` account (via confirmed `login_groups` or identical non-empty
// `(executor, account_label)` without a distinct route) -> that centralized account's id.
export function coveredMachineLoginsByAccount(page: AccountsAndMachines): Map<string, string> {
  const map = new Map<string, string>();
  const accountById = new Map(page.accounts.map((a) => [a.id, a]));
  for (const group of page.login_groups ?? []) {
    const central = group.find((id) => accountById.has(id));
    if (!central) continue;
    for (const id of group) {
      if (id !== central && !accountById.has(id)) map.set(id, central);
    }
  }
  for (const machine of page.machines) {
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id || map.has(login.id)) continue;
      const label = login.account_label?.trim().toLowerCase();
      if (!label) continue;
      const route = effectiveRouteOfLogin({ routeLabel: login.route_label, tiers: login.tiers });
      if (route) continue;
      const matched = page.accounts.find((a) =>
        a.executor === login.executor
        && a.account_label?.trim().toLowerCase() === label
        && !a.provider?.line,
      );
      if (matched) map.set(login.id, matched.id);
    }
  }
  return map;
}

export function buildLogicalAccountEntries(
  page: AccountsAndMachines,
  usageByAccount?: ReadonlyMap<string, NonNullable<Account['status']>['usage']>,
  options?: { allowedLoginIds?: ReadonlySet<string> | null; projectId?: string | null },
): LogicalAccountEntry[] {
  const allowed = options?.allowedLoginIds ?? null;
  const projectId = options?.projectId ?? null;
  const entries: LogicalAccountEntry[] = [];
  const activeMachines = (page.machines ?? []).filter(isActiveMachine);
  const onlineMachines = activeMachines.filter((m) => Boolean(m.node?.connected)).map((m) => m.id);
  const covered = coveredMachineLoginsByAccount(page);
  const entryByAccountId = new Map<string, LogicalAccountEntry>();

  const now = Date.now();
  for (const account of page.accounts) {
    if (allowed !== null && !allowed.has(account.id)) continue;
    const usage = usageByAccount?.get(account.id) ?? account.status?.usage ?? [];
    const q = usageSummaryOf(usage);
    const pressure = quotaPressureOf(usage, now);
    const identityHint = [account.account_label, account.plan_label].filter(Boolean).join(' · ') || null;
    const entry: LogicalAccountEntry = {
      key: logicalAccountKey({ id: account.id, executor: account.executor, machine: null }),
      name: account.name,
      identityHint,
      executor: account.executor,
      route: account.provider?.line ?? null,
      scopeShort: translate('acct.scope.allMachines'),
      quotaLabel: q.label,
      quotaRemain: q.remain,
      ...(pressure.peakUsage === undefined ? {} : { peakUsage: pressure.peakUsage }),
      pressure: pressure.pressure,
      maxRuns: account.max_runs ?? null,
      availableMachines: onlineMachines,
      allMachines: true,
      loginIds: [account.id],
      fallbackKeys: [],
      supportedTiers: supportedTiersOf([account.tiers]),
    };
    entries.push(entry);
    entryByAccountId.set(account.id, entry);
  }

  const aliases = page.login_aliases ?? {};
  // Build confirmed login_groups index so verified multi-machine logins stay grouped while
  // unverified or distinct-account logins (e.g. multiple agy/gemini machines) split into
  // independently slottable rows that still inherit legacy broad `executor:<exec>` slots.
  const groupIdxByLogin = new Map<string, number>();
  (page.login_groups ?? []).forEach((group, idx) => {
    for (const id of group) groupIdxByLogin.set(id, idx);
  });

  const collected: { machine: Machine; login: MachineLogin; route: string | null }[] = [];
  for (const machine of page.machines) {
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id) continue;
      if (allowed !== null && !allowed.has(login.id)) continue;
      const parentAccountId = covered.get(login.id);
      if (parentAccountId) {
        const parentEntry = entryByAccountId.get(parentAccountId);
        if (parentEntry) {
          if (!parentEntry.loginIds.includes(login.id)) parentEntry.loginIds.push(login.id);
          continue;
        }
      }
      const route = effectiveRouteOfLogin({ routeLabel: login.route_label, tiers: login.tiers });
      collected.push({ machine, login, route });
    }
  }

  // Count how many route-less machine logins exist per executor so a single machine keeps its
  // clean broad key (`executor:<exec>`), while multiple unverified/distinct accounts split cleanly.
  const routelessCountByExec = new Map<string, number>();
  const verifiedClusterByKey = new Map<string, string>();
  for (const item of collected) {
    if (!item.route) {
      routelessCountByExec.set(item.login.executor, (routelessCountByExec.get(item.login.executor) ?? 0) + 1);
    }
  }

  const byLogicalKey = new Map<string, { executor: string; route: string | null; fallbackKeys: string[]; members: { machine: Machine; login: MachineLogin }[] }>();
  for (const { machine, login, route } of collected) {
    const broadKey = logicalAccountKey({ id: login.id!, executor: login.executor, machine: machine.id, route });
    const execKey = `executor:${login.executor}`;
    let key = broadKey;
    const fallbackKeys: string[] = [];

    if (!route && (routelessCountByExec.get(login.executor) ?? 0) > 1) {
      const gIdx = groupIdxByLogin.get(login.id!);
      const acctLabel = login.account_label?.trim().toLowerCase() || '';
      if (gIdx !== undefined) {
        const clusterId = `grp:${login.executor}:${gIdx}`;
        const existingKey = verifiedClusterByKey.get(clusterId);
        if (existingKey) {
          key = existingKey;
        } else {
          // If this verified cluster is the only cluster for this executor, keep broadKey; else use first login.id.
          const othersHaveDifferentIdentity = collected.some((other) => (
            other.login.executor === login.executor
            && !other.route
            && groupIdxByLogin.get(other.login.id!) !== gIdx
          ));
          key = othersHaveDifferentIdentity ? login.id! : broadKey;
          verifiedClusterByKey.set(clusterId, key);
        }
      } else if (acctLabel) {
        const clusterId = `lbl:${login.executor}:${acctLabel}`;
        const existingKey = verifiedClusterByKey.get(clusterId);
        if (existingKey) {
          key = existingKey;
        } else {
          const othersDiffer = collected.some((other) => (
            other.login.executor === login.executor
            && !other.route
            && (other.login.account_label?.trim().toLowerCase() || '') !== acctLabel
          ));
          key = othersDiffer ? login.id! : broadKey;
          verifiedClusterByKey.set(clusterId, key);
        }
      } else {
        // Unverified machine login alongside other logins of the same executor: keep independent!
        key = login.id!;
      }
    }

    if (key !== broadKey) fallbackKeys.push(broadKey);
    if (key !== execKey && !fallbackKeys.includes(execKey)) fallbackKeys.push(execKey);

    const existing = byLogicalKey.get(key);
    if (existing) {
      existing.members.push({ machine, login });
      if (!existing.route && route) existing.route = route;
      for (const fb of fallbackKeys) if (!existing.fallbackKeys.includes(fb)) existing.fallbackKeys.push(fb);
    } else {
      byLogicalKey.set(key, { executor: login.executor, route, fallbackKeys, members: [{ machine, login }] });
    }
  }

  for (const [key, bucket] of byLogicalKey) {
    const { executor, route, fallbackKeys, members } = bucket;
    const provider = formatProviderName(executor);
    const first = members[0]!;
    const routes = [...new Set(members.map((m) => effectiveRouteOfLogin({ routeLabel: m.login.route_label, tiers: m.login.tiers })).filter((r): r is string => Boolean(r)))];
    const accounts = [...new Set(members.map((m) => m.login.account_label).filter((a): a is string => Boolean(a)))];
    const plans = [...new Set(members.map((m) => m.login.plan_label).filter((p): p is string => Boolean(p)))];
    const idNorm = accounts.length === 1 ? accounts[0]!.trim().toLowerCase() : '';
    const routeNorm = route ? route.toLowerCase() : '';
    const groupSuffix = [idNorm, routeNorm].filter(Boolean).join(':');
    const canonicalGroupKey = groupSuffix ? `/group/${executor}:${groupSuffix}` : `/group/${executor}`;
    const routeOnlyGroupKey = routeNorm ? `/group/${executor}:${routeNorm}` : `/group/${executor}`;
    const isIndividualSplit = members.length === 1 && key === first.login.id;
    const groupAlias = isIndividualSplit
      ? undefined
      : (aliases[canonicalGroupKey]
        ?? aliases[routeOnlyGroupKey]
        ?? (routeNorm ? aliases[`group:${executor}:${routeNorm}`] : undefined)
        ?? (routes.length === 0 ? (aliases[`/group/${executor}`] ?? aliases[`group:${executor}`]) : undefined));
    const singleAlias = members.length === 1 ? (first.login.display_name || (first.login.id ? aliases[first.login.id] : undefined)) : undefined;
    const label = singleAlias
      ?? groupAlias
      ?? (isIndividualSplit
        ? `${first.machine.id} · ${provider}`
        : members.length === 1 && first.login.account_label
          ? first.login.account_label
          : route
            ? `${provider} · ${route}`
            : routes.length === 1
              ? `${provider} · ${routes[0]}`
              : provider);
    const machineNames = members.map((m) => m.machine.id);
    const identityHint = [
      ...(accounts.length === 1 && accounts[0] !== label ? [accounts[0]] : []),
      ...(plans.length === 1 ? [plans[0]] : []),
      ...(route && !label.includes(route) ? [translate('acct.routeLabel', { route })] : []),
      ...(members.length === 1 && route ? [machineNames[0]] : []),
    ].join(' · ') || null;
    const online = members.filter((m) => Boolean(m.machine.node?.connected)).map((m) => m.machine.id);
    const freshest = latestQuota(members, (m) => m.login.status?.usage ?? []).login.status?.usage ?? [];
    const q = usageSummaryOf(freshest);
    const pressure = quotaPressureOf(freshest, now);
    const maxRuns = members.map((m) => m.login.max_runs).find((v): v is number => typeof v === 'number' && v > 0) ?? null;
    entries.push({
      key,
      name: label,
      identityHint,
      executor,
      route,
      scopeShort: isIndividualSplit
        ? first.machine.id
        : translate('acct.slots.scopeMachines', { online: online.length, total: members.length }),
      quotaLabel: q.label,
      quotaRemain: q.remain,
      ...(pressure.peakUsage === undefined ? {} : { peakUsage: pressure.peakUsage }),
      pressure: pressure.pressure,
      maxRuns,
      availableMachines: online,
      allMachines: false,
      loginIds: members.map((m) => m.login.id!).filter(Boolean),
      fallbackKeys,
      supportedTiers: supportedTiersOf(members.map((m) => m.login.tiers)),
    });
  }

  for (const poolLogin of page.pool_logins ?? []) {
    if (projectId !== null && poolLogin.project_ids !== null && !poolLogin.project_ids.includes(projectId)) continue;
    if (allowed !== null && !allowed.has(poolLogin.id)) continue;
    const usage = usageByAccount?.get(poolLogin.id) ?? poolLogin.status?.usage ?? [];
    const q = usageSummaryOf(usage);
    const pressure = quotaPressureOf(usage, now);
    const provider = formatProviderName(poolLogin.executor);
    const alias = aliases[poolLogin.id];
    const name = alias ?? `${poolLogin.pool_name} · ${provider}`;
    const identityHint = [
      poolLogin.identity_mixed ? translate('acct.pool.identityMixed') : poolLogin.account_label,
      poolLogin.plan_label,
      poolLogin.route_label ? translate('acct.routeLabel', { route: poolLogin.route_label }) : null,
      translate('acct.pool.readySummary', { signedIn: poolLogin.signed_in_members, online: poolLogin.online_members }),
    ].filter(Boolean).join(' · ') || null;
    const poolOnlineMembers = activeMachines
      .filter((m) => m.pool_id === poolLogin.pool_id && Boolean(m.node?.connected))
      .map((m) => m.id);
    entries.push({
      key: poolLogin.id,
      name,
      identityHint,
      executor: poolLogin.executor,
      route: poolLogin.route_label ?? null,
      scopeShort: translate('acct.pool.scopeShort', { pool: poolLogin.pool_name }),
      quotaLabel: q.label,
      quotaRemain: q.remain,
      ...(pressure.peakUsage === undefined ? {} : { peakUsage: pressure.peakUsage }),
      pressure: pressure.pressure,
      maxRuns: poolLogin.max_runs ?? null,
      availableMachines: poolOnlineMembers,
      allMachines: false,
      isPool: true,
      loginIds: [poolLogin.id],
      fallbackKeys: [`executor:${poolLogin.executor}`],
      supportedTiers: supportedTiersOf([poolLogin.tiers]),
    });
  }

  return entries;
}

export function effectiveSlotsByTier(
  page: AccountsAndMachines,
  entries: readonly LogicalAccountEntry[],
  overrideSlots?: DispatchSlotsConfig | null,
  overrideLegacyOrder?: Partial<Record<TierId, string[]>> | null,
): Record<TierId, TierDispatchSlots> {
  const keys = entries.map((e) => e.key);
  const idToKey = new Map<string, string>();
  const fallbackKeysMap = new Map<string, readonly string[]>();
  for (const entry of entries) {
    idToKey.set(entry.key, entry.key);
    for (const id of entry.loginIds) idToKey.set(id, entry.key);
    if (entry.fallbackKeys.length > 0) fallbackKeysMap.set(entry.key, entry.fallbackKeys);
  }
  const out = {} as Record<TierId, TierDispatchSlots>;
  for (const tier of TIERS) {
    const rawLegacy = overrideLegacyOrder?.[tier.id] ?? page.dispatch_order?.[tier.id] ?? [];
    const legacyKeys: string[] = [];
    const seen = new Set<string>();
    for (const id of rawLegacy) {
      const k = idToKey.get(id);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      legacyKeys.push(k);
    }
    const configured = overrideSlots?.[tier.id] ?? (overrideLegacyOrder?.[tier.id] ? undefined : page.dispatch_slots?.[tier.id]);
    out[tier.id] = deriveEffectiveTierSlots(keys, configured, legacyKeys, fallbackKeysMap);
  }
  return out;
}

export interface LiveBalancingPolicyProps {
  warnPercent: number;
  maxRunsPerMachine: number;
  savingKey: string | null;
  savedKey: string | null;
  onChangeWarnPercent: (next: number) => void;
  onChangeMaxRunsPerMachine: (next: number) => void;
}

const CONCURRENCY_OPTIONS = [null, 1, 2, 3, 4, 6, 8] as const;
// `value` is the canonical `quota.warnPercent` setting (used %, 1..100) persisted by the service;
// UI presents the remaining-quota reserve (`100 - value`) to match all remaining-% displays.
const WARN_PRESETS = [
  { value: 100, key: 'set.presets.off' },
  { value: 95, key: 'set.presets.aggressive' },
  { value: 85, key: 'set.presets.recommended' },
  { value: 75, key: 'set.presets.conservative' },
] as const;
const MACHINE_CAP_PRESETS = [0, 1, 2, 3, 4, 6] as const;

function warnToReservePercent(warnPercent: number): number {
  if (!Number.isFinite(warnPercent)) return 15;
  return Math.max(0, Math.min(99, Math.round(100 - warnPercent)));
}

function reserveToWarnPercent(reservePercent: number): number {
  return Math.max(1, Math.min(100, Math.round(100 - reservePercent)));
}

export function DispatchSlotsPanel({
  page,
  entries,
  slotsByTier,
  busy,
  error,
  onSaveTier,
  livePolicy,
  onSetConcurrency,
  compact = false,
  hideSimulator = false,
  showTierSupport = false,
  ariaLabel,
  hint,
}: {
  page: AccountsAndMachines;
  entries: readonly LogicalAccountEntry[];
  slotsByTier: Record<TierId, TierDispatchSlots>;
  busy: boolean;
  error?: string | null;
  onSaveTier: (tier: TierId, next: TierDispatchSlots) => void;
  livePolicy?: LiveBalancingPolicyProps;
  onSetConcurrency?: (loginIds: readonly string[], maxRuns: number | null) => void;
  compact?: boolean;
  hideSimulator?: boolean;
  showTierSupport?: boolean;
  ariaLabel?: string;
  hint?: ReactNode;
}) {
  const { locale, t } = useI18n();
  const resolvedAriaLabel = ariaLabel ?? t('acct.slots.defaultAria');
  const [simOpen, setSimOpen] = useState(false);
  const [simTier, setSimTier] = useState<TierId>('execute');
  const [simMachine, setSimMachine] = useState<string>('any');
  const [simBusy, setSimBusy] = useState<Record<string, number>>({});
  const [draftWarn, setDraftWarn] = useState<number | null>(null);

  const effectiveWarn = draftWarn ?? livePolicy?.warnPercent ?? 85;
  const effectiveReserve = warnToReservePercent(effectiveWarn);
  const reserveSliderMax = Math.max(50, effectiveReserve);
  const effectiveReserveLabel = effectiveReserve === 0
    ? t('acct.slots.cockpitReserveOff')
    : t('acct.slots.cockpitReserveValue', { reserve: effectiveReserve });
  const entryMap = useMemo(() => new Map(entries.map((e) => [e.key, e])), [entries]);
  const machineOptions = useMemo(
    () => (page.machines ?? []).filter(isActiveMachine).map((m) => ({ id: m.id, online: Boolean(m.node?.connected) })),
    [page.machines],
  );

  function slotOf(tier: TierId, key: string): DispatchSlotName {
    const s = slotsByTier[tier];
    if (s.p1.includes(key)) return 'p1';
    if (s.off.includes(key)) return 'off';
    return 'p2';
  }

  function moveKey(tier: TierId, accountKey: string, target: DispatchSlotName): void {
    const current = slotsByTier[tier];
    const next: TierDispatchSlots = {
      p1: current.p1.filter((k) => k !== accountKey),
      p2: current.p2.filter((k) => k !== accountKey),
      off: current.off.filter((k) => k !== accountKey),
    };
    next[target].push(accountKey);
    onSaveTier(tier, next);
  }

  const simulation = useMemo(() => {
    const tierSlots = slotsByTier[simTier];
    const warnAt = effectiveWarn / 100;
    const eligible = (entry: LogicalAccountEntry): boolean => {
      if (simMachine === 'any') return entry.allMachines ? entry.availableMachines.length > 0 || page.machines.length === 0 : entry.availableMachines.length > 0;
      return entry.allMachines || entry.availableMachines.includes(simMachine);
    };
    const isFresh = (entry: LogicalAccountEntry): boolean =>
      !(entry.peakUsage !== undefined && entry.peakUsage >= warnAt);
    const pickFrom = (keys: readonly string[], freshOnly: boolean): LogicalAccountEntry[] => keys
      .map((k) => entryMap.get(k))
      .filter((e): e is LogicalAccountEntry => e !== undefined && eligible(e))
      .filter((e) => e.maxRuns === null || (simBusy[e.key] ?? 0) < e.maxRuns)
      .filter((e) => !freshOnly || isFresh(e));

    const passes: readonly (readonly ['P1' | 'P2', readonly string[], boolean])[] = [
      ['P1', tierSlots.p1, true],
      ['P2', tierSlots.p2, true],
      ['P1', tierSlots.p1, false],
      ['P2', tierSlots.p2, false],
    ];

    for (const [slotName, keys, freshOnly] of passes) {
      const candidates = pickFrom(keys, freshOnly);
      if (candidates.length > 0) {
        const sorted = [...candidates].sort((a, b) => {
          const activeDiff = (simBusy[a.key] ?? 0) - (simBusy[b.key] ?? 0);
          if (activeDiff !== 0) return activeDiff;
          return a.pressure - b.pressure;
        });
        const winner = sorted[0]!;
        const host = simMachine === 'any'
          ? (winner.availableMachines[0] ?? t('acct.slots.simAnyOnlineHost'))
          : simMachine;
        return {
          ok: true as const,
          slot: slotName,
          winner,
          host,
          reason: candidates.length > 1
            ? t('acct.slots.simBurnReason', { slot: slotName, active: simBusy[winner.key] ?? 0, quota: winner.quotaLabel })
            : slotName === 'P2'
              ? t('acct.slots.simReasonFallback')
              : t('acct.slots.simReasonPrimary'),
        };
      }
    }
    return {
      ok: false as const,
      reason: t('acct.slots.simReasonNoCandidate'),
    };
  }, [slotsByTier, simTier, simMachine, simBusy, entryMap, page.machines.length, effectiveWarn, t]);

  const showSim = !hideSimulator && entries.length > 0;

  return (
    <section aria-label={resolvedAriaLabel} className={cn('space-y-3', !compact && 'max-w-[960px]')}>
      {/* Compact single-line principle hint */}
      {hint !== null ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <SlidersHorizontal className="size-3.5 text-primary" aria-hidden="true" />
          <span>{hint ?? t('acct.slots.cockpitBurnHint')}</span>
        </p>
      ) : null}

      {/* Unified Live Balancing Controls Cockpit (quota spillover slider + per-machine concurrency cap) */}
      {livePolicy ? (
        <div className="grid gap-3 rounded-xl border border-border bg-raised px-4 py-3 text-xs shadow-card md:grid-cols-2">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="cockpit-warn-percent" className="font-medium text-foreground">
                {t('acct.slots.cockpitWarnLabel')}
              </label>
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold text-primary tabular-nums">{effectiveReserveLabel}</span>
                {livePolicy.savedKey === 'quota.warnPercent' ? (
                  <span role="status" className="text-2xs text-success-foreground">{t('acct.slots.cockpitSaved')}</span>
                ) : null}
              </div>
            </div>
            <input
              id="cockpit-warn-percent"
              type="range"
              min={0}
              max={reserveSliderMax}
              step={5}
              value={effectiveReserve}
              aria-valuetext={effectiveReserveLabel}
              disabled={busy || livePolicy.savingKey === 'quota.warnPercent'}
              className="tycho-range"
              style={{
                '--attr-min': 0,
                '--attr-max': reserveSliderMax,
                '--control-value': effectiveReserve,
              } as CSSProperties}
              onChange={(event) => setDraftWarn(reserveToWarnPercent(Number(event.target.value)))}
              onMouseUp={() => {
                if (draftWarn !== null && draftWarn !== livePolicy.warnPercent) {
                  livePolicy.onChangeWarnPercent(draftWarn);
                }
                setDraftWarn(null);
              }}
              onTouchEnd={() => {
                if (draftWarn !== null && draftWarn !== livePolicy.warnPercent) {
                  livePolicy.onChangeWarnPercent(draftWarn);
                }
                setDraftWarn(null);
              }}
              onKeyUp={() => {
                if (draftWarn !== null && draftWarn !== livePolicy.warnPercent) {
                  livePolicy.onChangeWarnPercent(draftWarn);
                }
                setDraftWarn(null);
              }}
            />
            <div className="flex flex-wrap items-center gap-1">
              {WARN_PRESETS.map((preset) => {
                const active = effectiveWarn === preset.value;
                return (
                  <button
                    key={preset.value}
                    type="button"
                    disabled={busy || livePolicy.savingKey === 'quota.warnPercent'}
                    aria-pressed={active}
                    onClick={() => {
                      setDraftWarn(null);
                      if (preset.value !== livePolicy.warnPercent) livePolicy.onChangeWarnPercent(preset.value);
                    }}
                    className={cn(
                      'cursor-pointer rounded border px-2 py-0.5 text-2xs transition-colors disabled:opacity-50',
                      active
                        ? 'border-primary bg-brand-soft font-medium text-brand-foreground'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t(preset.key)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2 md:border-l md:border-border/70 md:pl-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{t('acct.slots.cockpitMachineCapLabel')}</span>
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold text-foreground tabular-nums">
                  {livePolicy.maxRunsPerMachine === 0
                    ? t('set.unlimited')
                    : t('set.machineCapCount', { count: livePolicy.maxRunsPerMachine })}
                </span>
                {livePolicy.savedKey === 'dispatch.maxRunsPerMachine' ? (
                  <span role="status" className="text-2xs text-success-foreground">{t('acct.slots.cockpitSaved')}</span>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('acct.slots.cockpitMachineCapLabel')}>
              {MACHINE_CAP_PRESETS.map((cap) => {
                const active = livePolicy.maxRunsPerMachine === cap;
                return (
                  <button
                    key={cap}
                    type="button"
                    disabled={busy || livePolicy.savingKey === 'dispatch.maxRunsPerMachine'}
                    aria-pressed={active}
                    onClick={() => {
                      if (cap !== livePolicy.maxRunsPerMachine) livePolicy.onChangeMaxRunsPerMachine(cap);
                    }}
                    className={cn(
                      'cursor-pointer rounded border px-2.5 py-1 text-2xs font-medium tabular-nums transition-colors disabled:opacity-50',
                      active
                        ? 'border-primary bg-brand-soft text-brand-foreground'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {cap === 0 ? t('set.unlimited') : cap}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {error ? <Problem role="alert">{error}</Problem> : null}

      {/* Flat, border-light Routing Matrix */}
      <div className={cn('overflow-hidden rounded-xl border border-border bg-raised', !compact && 'shadow-card')}>
        {/* Matrix Header (desktop) */}
        <div className={cn(
          'hidden items-center gap-2 border-b border-border bg-muted/55 px-4 py-2 text-xs font-medium text-muted-foreground sm:grid',
          compact ? 'grid-cols-[minmax(0,1fr)_112px_112px_112px]' : 'grid-cols-[minmax(0,1fr)_128px_128px_128px]',
        )}>
          <span>{t('slots.headerAccount')}</span>
          {TIERS.map((tier) => (
            <span key={tier.id} className="text-center">{tierDisplayLabel(tier.id, locale)}</span>
          ))}
        </div>

        {/* Account Rows */}
        {entries.length > 0 ? (
          <div className="divide-y divide-border/70">
            {entries.map((entry) => (
              <div
                key={entry.key}
                className={cn(
                  'grid grid-cols-1 items-center gap-2.5 px-4 transition-colors hover:bg-hover/35 sm:gap-2',
                  compact ? 'py-2.5 sm:grid-cols-[minmax(0,1fr)_112px_112px_112px]' : 'py-3 sm:grid-cols-[minmax(0,1fr)_128px_128px_128px]',
                )}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Dot tone={entry.availableMachines.length > 0 || page.machines.length === 0 ? 'success' : 'waiting'} />
                    <span className="truncate text-sm font-semibold text-foreground">{entry.name}</span>
                    <span className="flex-none rounded bg-hover/80 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                      {entry.executor}
                    </span>
                    <span className="flex-none rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                      {entry.scopeShort}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 pl-4 text-xs text-muted-foreground tabular-nums">
                    <span className="truncate">{[entry.identityHint, entry.quotaLabel].filter(Boolean).join(' · ')}</span>
                    {entry.peakUsage !== undefined && entry.peakUsage >= effectiveWarn / 100 ? (
                      <span className="flex-none rounded border border-waiting-border bg-waiting-soft px-1.5 py-0.5 text-2xs font-medium text-waiting-foreground">
                        {effectiveReserve === 0
                          ? t('acct.slots.simWarnExhausted')
                          : t('acct.slots.simWarnDemoted', { reserve: effectiveReserve })}
                      </span>
                    ) : null}
                    {onSetConcurrency && !entry.isPool && entry.loginIds.length > 0 ? (
                      <label className="inline-flex flex-none items-center gap-1 text-2xs text-faint">
                        <span>{t('acct.slots.concurrencyLabel')}</span>
                        <select
                          aria-label={t('acct.slots.concurrencyAria', { name: entry.name })}
                          disabled={busy}
                          value={entry.maxRuns === null ? '' : String(entry.maxRuns)}
                          onChange={(event) => {
                            const raw = event.target.value;
                            const next = raw === '' ? null : Number(raw);
                            onSetConcurrency(entry.loginIds, next);
                          }}
                          className="h-5 cursor-pointer rounded border border-border bg-background px-1.5 font-mono text-2xs text-foreground hover:border-border-strong disabled:opacity-50"
                        >
                          {CONCURRENCY_OPTIONS.map((opt) => (
                            <option key={opt === null ? 'unlimited' : String(opt)} value={opt === null ? '' : String(opt)}>
                              {opt === null ? t('acct.slots.concurrencyUnlimited') : t('acct.slots.concurrencyCount', { count: opt })}
                            </option>
                          ))}
                          {entry.maxRuns !== null && !CONCURRENCY_OPTIONS.includes(entry.maxRuns as never) ? (
                            <option value={String(entry.maxRuns)}>{t('acct.slots.concurrencyCount', { count: entry.maxRuns })}</option>
                          ) : null}
                        </select>
                      </label>
                    ) : null}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 sm:contents">
                  {TIERS.map((tier) => {
                    const supported = !showTierSupport || entry.supportedTiers[tier.id];
                    const current = slotOf(tier.id, entry.key);
                    const tierLabel = tierDisplayLabel(tier.id, locale);
                    return (
                      <div key={tier.id} className="flex flex-col items-center gap-1 sm:justify-center">
                        <span className="text-2xs text-muted-foreground sm:hidden">{tierLabel}</span>
                        {!supported ? (
                          <span className="text-2xs text-faint">{t('slots.unconfiguredTier')}</span>
                        ) : (
                          <div
                            role="group"
                            aria-label={t('acct.slots.rowGroupAria', { tier: tierLabel, name: entry.name })}
                            className="inline-flex items-center rounded-md border border-border bg-muted/70 p-0.5 text-2xs"
                          >
                            {([
                              ['p1', 'P1'],
                              ['p2', 'P2'],
                              ['off', t('slots.offLabel')],
                            ] as const).map(([slotKey, label]) => {
                              const active = current === slotKey;
                              return (
                                <button
                                  key={slotKey}
                                  type="button"
                                  disabled={busy}
                                  aria-pressed={active}
                                  aria-label={t('acct.slots.setSlotAria', { name: entry.name, slot: label })}
                                  onClick={() => { if (!active) moveKey(tier.id, entry.key, slotKey); }}
                                  className={cn(
                                    'cursor-pointer rounded px-2 py-0.5 font-mono transition-colors disabled:opacity-50',
                                    active
                                      ? slotKey === 'p1'
                                        ? 'bg-primary font-semibold text-primary-foreground'
                                        : slotKey === 'p2'
                                          ? 'bg-waiting-soft font-semibold text-waiting-foreground'
                                          : 'bg-raised font-semibold text-foreground shadow-xs'
                                      : 'text-muted-foreground hover:text-foreground',
                                  )}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="px-4 py-4 text-xs text-muted-foreground">{t('acct.slots.emptyEntries')}</p>
        )}

        {/* Built-in Live Effective Topology Footer — 3-column tier-aligned cards */}
        <div className="space-y-3 border-t border-border bg-muted/35 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-muted-foreground">{t('slots.effectiveTitle')}</span>
            {showSim ? (
              <button
                type="button"
                aria-expanded={simOpen}
                onClick={() => setSimOpen((prev) => !prev)}
                className="inline-flex flex-none cursor-pointer items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                {simOpen ? t('slots.simClose') : t('slots.simOpen')}
                <ChevronDown aria-hidden="true" className={cn('size-3.5 transition-transform duration-150', simOpen && 'rotate-180')} />
              </button>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
            {TIERS.map((tier) => {
              const s = slotsByTier[tier.id];
              const p1 = s.p1
                .map((k) => entryMap.get(k))
                .filter((e): e is LogicalAccountEntry => e !== undefined && (!showTierSupport || e.supportedTiers[tier.id]))
                .map((e) => e.name);
              const p2 = s.p2
                .map((k) => entryMap.get(k))
                .filter((e): e is LogicalAccountEntry => e !== undefined && (!showTierSupport || e.supportedTiers[tier.id]))
                .map((e) => e.name);
              const tierTitle = tierDisplayLabel(tier.id, locale);
              const modeLabel = p1.length >= 2
                ? t('slots.modeBalanced', { count: p1.length })
                : p1.length === 1
                  ? t('slots.modeSingle')
                  : t('slots.modeEmpty');
              return (
                <div
                  key={tier.id}
                  role="region"
                  aria-label={t('acct.slots.tierRegionAria', { tier: tierTitle })}
                  className="flex flex-col gap-2 rounded-lg border border-border/80 bg-raised/90 p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{tierTitle}</span>
                    <span className={cn(
                      'rounded-full px-1.5 py-0.5 text-2xs font-medium',
                      p1.length >= 2
                        ? 'bg-brand-soft text-brand-foreground'
                        : 'bg-muted text-muted-foreground',
                    )}>
                      {modeLabel}
                    </span>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="mr-0.5 flex-none font-mono text-2xs font-semibold text-primary">P1</span>
                      {p1.length > 0 ? (
                        p1.map((name) => (
                          <span
                            key={name}
                            className="max-w-full truncate rounded border border-brand-border bg-brand-soft px-1.5 py-0.5 font-medium text-brand-foreground"
                            title={name}
                          >
                            {name}
                          </span>
                        ))
                      ) : (
                        <span className="text-2xs text-faint">{t('slots.noPrimary')}</span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1 border-t border-border/50 pt-1.5">
                      <span className="mr-0.5 inline-flex flex-none items-center gap-0.5 font-mono text-2xs text-muted-foreground">
                        <ArrowDown className="size-2.5 text-faint" aria-hidden="true" />
                        P2
                      </span>
                      {p2.length > 0 ? (
                        p2.map((name) => (
                          <span
                            key={name}
                            className="max-w-full truncate rounded border border-waiting-border bg-waiting-soft px-1.5 py-0.5 text-waiting-foreground"
                            title={name}
                          >
                            {name}
                          </span>
                        ))
                      ) : (
                        <span className="text-2xs text-faint">{t('slots.noFallback')}</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Collapsible Compact Simulator Drawer */}
      {showSim && simOpen ? (
        <div className="space-y-2.5 rounded-xl border border-border bg-raised px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-muted-foreground">
                {t('slots.simTargetMachine')}
                <select
                  aria-label={t('acct.slots.simTargetMachineAria')}
                  value={simMachine}
                  onChange={(e) => setSimMachine(e.target.value)}
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="any">{t('slots.simAnyMachine')}</option>
                  {machineOptions.map((m) => (
                    <option key={m.id} value={m.id}>{t(m.online ? 'acct.slots.simPinMachine' : 'acct.slots.simPinMachineOffline', { id: m.id })}</option>
                  ))}
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 text-muted-foreground">
                {t('slots.simTier')}
                <select
                  aria-label={t('acct.slots.simTierAria')}
                  value={simTier}
                  onChange={(e) => setSimTier(e.target.value as TierId)}
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  {TIERS.map((tier) => <option key={tier.id} value={tier.id}>{tierDisplayLabel(tier.id, locale)}</option>)}
                </select>
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">{t('slots.simConcurrency')}</span>
              {entries.map((entry) => {
                const cur = simBusy[entry.key] ?? 0;
                const cap = entry.maxRuns ?? 5;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => setSimBusy((prev) => ({ ...prev, [entry.key]: ((prev[entry.key] ?? 0) + 1) % (cap + 1) }))}
                    className="cursor-pointer rounded border border-border bg-background px-2 py-0.5 text-2xs tabular-nums transition-colors hover:border-primary"
                  >
                    {entry.name} <strong className="font-mono">{cur}</strong>
                  </button>
                );
              })}
              {Object.values(simBusy).some((v) => v > 0) ? (
                <button
                  type="button"
                  onClick={() => setSimBusy({})}
                  className="cursor-pointer text-2xs text-muted-foreground underline hover:text-foreground"
                >
                  {t('acct.slots.simResetBusy')}
                </button>
              ) : null}
            </div>
          </div>

          <div
            className={cn(
              'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs',
              simulation.ok
                ? 'border-success-border bg-success-soft text-success-foreground'
                : 'border-waiting-border bg-waiting-soft text-waiting-foreground',
            )}
          >
            <Layers className="size-3.5 flex-none" />
            <span>
              {simulation.ok
                ? <><strong>{t('acct.slots.simMatched', { name: simulation.winner.name, host: simulation.host, slot: simulation.slot })}</strong> · {simulation.reason}</>
                : <><strong>{t('acct.slots.simWaiting')}</strong>{simulation.reason}</>}
            </span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
