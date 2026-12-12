import { mergeAccountTelemetry } from '@shared/logical-accounts.ts';
// Single Source of Truth (SSOT) decoupling Account identity (billing / quota / dispatch priority)
// from Compute Surfaces (centralized credentials, permanent machines, and NodePools).
//
// Consumed uniformly by:
//   - Account list and scheduling policy
//   - Dispatch heatmap and agent settings
//   - AccountQuotaPopover (`console/src/components/account-quota-popover.tsx`)
//
// Hard invariants enforced here:
//   1. Adding N NodePools running the same subscription/gateway NEVER creates duplicate account rows
//      or bloats dispatch slots — pools attach as compute coverage under the matching logical account.
//   2. Unsigned pools (`signed_in_members === 0` with no usage/rest/rejection) are provisioning states,
//      NEVER phantom billing accounts; they are surfaced separately via `unsignedPoolsForExecutor()`.
//   3. Two genuinely distinct identities (different email/org/route, mixed-identity pool, or two
//      unverified route-less machines) NEVER silently collapse into one row.
import { deriveEffectiveTierSlots, type DispatchSlotName, type TierDispatchSlots, type DispatchSlotsConfig, effectiveRouteOfLogin, logicalAccountKey, normalizeRouteKey, quotaWindowsForRoute } from '@shared/dispatch-slots.ts';
import { t as translate } from '@shared/i18n.ts';
import { quotaUsedUp, type LoginStatus } from '@shared/labels.ts';
import { loginName } from '@shared/logins.ts';
import { tierValueFrom, type TierId } from '@shared/tiers.ts';
import { latestQuota } from '@shared/usage.ts';
import { isActiveMachine } from '@/lib/machines';
import type { Account, AccountsAndMachines, LoginTelemetry, Machine, MachineLogin, PoolLoginView } from '@/lib/types';

export type UsageFigure = LoginStatus['usage'][number];

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  dsh: 'DSH',
};

export function providerLabelOf(executor: string): string {
  const key = executor.toLowerCase();
  if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key]!;
  return executor.length > 0 ? `${executor[0]!.toUpperCase()}${executor.slice(1)}` : executor;
}

export interface LogicalAccountMachineMember {
  key: string;
  machine: Machine;
  login: MachineLogin;
}

export type LogicalAccountUiKind = 'central' | 'group' | 'machine' | 'pool';

export interface ResolvedLogicalAccount {
  /** Stable UI selection & deduplication key. */
  key: string;
  /** Primary UI presentation archetype. */
  uiKind: LogicalAccountUiKind;
  /** Canonical dispatch slot key (`account.id`, `executor:<exec>`, `executor:<exec>:<route>`, or distinct login id). */
  slotKey: string;
  /** Broad/legacy fallback slot keys used to inherit existing saved slot configs without regressions. */
  fallbackSlotKeys: string[];
  /** Every underlying raw login id absorbed into this logical account (central + permanent machines + pools). */
  memberLoginIds: string[];
  /** Absorbed alias keys (e.g. `pool:*`, covered machine login ids) to scrub when saving canonical dispatch slots. */
  scrubSlotKeys: string[];

  executor: string;
  providerLabel: string;
  /** Display title for Accounts rail / detail / Quota popover. */
  name: string;
  /** Compact title for dispatch priority (prefers concise provider/route when unnamed). */
  slotTitle: string;
  /** Alias target key for `PUT /api/logins/alias`. */
  aliasTarget: string;
  accountLabel: string | null;
  planLabel: string | null;
  route: string | null;
  identityMixed: boolean;

  /** Orthogonal Compute Coverage surfaces: */
  centralAccount: Account | null;
  machines: LogicalAccountMachineMember[];
  pools: PoolLoginView[];

  /** Merged status, freshest quota windows, and summed telemetry across all coverages: */
  usage: UsageFigure[];
  telemetry: LoginTelemetry | null;
  status: LoginStatus | undefined;
  canRoute: boolean;
  needsRelogin: boolean;
  resting: boolean;
  restUntil: string | null;
  maxRuns: number | null;
  /** Best login_id to pass to `POST /api/quota/refresh`. */
  refreshLoginId: string;
  /** Online machine IDs (permanent + pool pods) available to run this account. */
  onlineMachines: string[];
  /** Short coverage badge for Accounts rail / Quota popover (e.g. "全机 + 2 池", "5 机 + 2 池"). */
  coverageBadge: string;
  /** Short coverage label for dispatch priority (e.g. "4/5 台 + 2 池"). */
  slotScopeShort: string;
  /** Union of supported tiers across covered logins (all true when none declared). */
  supportedTiers: Record<TierId, boolean>;
}

// The same concrete registrations back both the global concurrency editor and agent allowances.
export function accountMembers(account: ResolvedLogicalAccount) {
  const central = account.centralAccount;
  return [
    ...(central ? [{ kind: 'central' as const, id: central.id, name: central.name, cap: central.max_runs ?? null, login: central }] : []),
    ...account.machines.flatMap(({ login, machine }) => login.id ? [{
      kind: 'machine' as const, id: login.id, name: machine.note || machine.host || machine.id, cap: login.max_runs ?? null, login,
    }] : []),
    ...account.pools.map(login => ({ kind: 'pool' as const, id: login.id, name: login.pool_name, cap: login.max_runs ?? null, login })),
  ];
}

type SlotAccount = Pick<ResolvedLogicalAccount, 'slotKey' | 'memberLoginIds' | 'fallbackSlotKeys'>;

export function slotOf(groups: TierDispatchSlots, key: string): DispatchSlotName {
  return groups.off.includes(key) ? 'off' : groups.p1.includes(key) ? 'p1' : 'p2';
}

export function effectiveSlots(accounts: readonly SlotAccount[], page: AccountsAndMachines | undefined, tier: TierId,
  overrideSlots?: DispatchSlotsConfig | null, overrideLegacyOrder?: Partial<Record<TierId, string[]>> | null) {
  const idToKey = new Map<string,string>();
  const fallbacks = new Map<string,string[]>();
  for (const account of accounts) {
    idToKey.set(account.slotKey, account.slotKey);
    for (const member of account.memberLoginIds) idToKey.set(member, account.slotKey);
    fallbacks.set(account.slotKey, [...account.memberLoginIds, ...account.fallbackSlotKeys]);
  }
  const configured = overrideSlots?.[tier] ?? (overrideLegacyOrder?.[tier] ? undefined : page?.dispatch_slots?.[tier]);
  const order = [...(overrideLegacyOrder?.[tier] ?? []), ...(page?.dispatch_order?.[tier] ?? [])];
  return deriveEffectiveTierSlots(accounts.map(account=>account.slotKey), configured,
    order.flatMap(id=>idToKey.has(id) ? [idToKey.get(id)!] : []), fallbacks);
}

export interface ResolveLogicalAccountsOptions {
  usageByAccount?: ReadonlyMap<string, readonly UsageFigure[]>;
  allowedLoginIds?: ReadonlySet<string> | null;
  projectId?: string | null;
}

export function poolLoginHasAccountEvidence(poolLogin: PoolLoginView): boolean {
  return poolLogin.signed_in_members > 0
    || (poolLogin.status?.usage?.length ?? 0) > 0
    || Boolean(poolLogin.status?.rest)
    || poolLogin.status?.rejected === true;
}

export function unsignedPoolsForExecutor(
  page: AccountsAndMachines | undefined,
  executor: string,
  projectId?: string | null,
): PoolLoginView[] {
  if (!page?.pool_logins) return [];
  return page.pool_logins.filter((pl) =>
    pl.executor === executor
    && (projectId == null || pl.project_ids === null || pl.project_ids.includes(projectId))
    && !poolLoginHasAccountEvidence(pl),
  );
}


function supportedTiersOf(
  tiersList: readonly (Record<string, { kind: string; text: string } | undefined> | undefined)[],
): Record<TierId, boolean> {
  const hasAny = tiersList.some((raw) => raw && Object.keys(raw).length > 0);
  if (!hasAny) return { light: true, standard: true };
  const supports = (tierId: TierId): boolean =>
    tiersList.some((raw) => {
      if (!raw) return false;
      return tierValueFrom(raw, tierId) !== undefined || Boolean(raw[tierId]);
    });
  return {
    light: supports('light'),
    standard: supports('standard'),
  };
}

function normalizeLabel(label: string | null | undefined): string {
  return label?.trim().toLowerCase() ?? '';
}

function centralRoute(account: Account): string | null {
  return effectiveRouteOfLogin(account) ?? account.provider?.line ?? null;
}

function routesCompatible(a: string | null, b: string | null): boolean {
  const na = normalizeRouteKey(a) ?? '';
  const nb = normalizeRouteKey(b) ?? '';
  return na === nb;
}

// Map machine-local (and pool-local) login IDs that represent the exact same subscription account
// as a centralized account -> that centralized account's id.
export function coveredLoginsByCentralAccount(page: AccountsAndMachines): Map<string, string> {
  const map = new Map<string, string>();
  const accountById = new Map((page.accounts ?? []).map((a) => [a.id, a]));
  for (const group of page.login_groups ?? []) {
    const central = group.find((id) => accountById.has(id));
    if (!central) continue;
    for (const id of group) {
      if (id !== central && !accountById.has(id)) map.set(id, central);
    }
  }
  const matchCentral = (
    executor: string,
    accountLabel: string | null | undefined,
    route: string | null,
    identityMixed = false,
  ): string | undefined => {
    if (identityMixed || executor === 'dsh') return undefined;
    const label = normalizeLabel(accountLabel);
    if (label) {
      const matched = (page.accounts ?? []).find((a) =>
        a.executor === executor
        && normalizeLabel(a.account_label) === label
        && routesCompatible(centralRoute(a), route),
      );
      if (matched) return matched.id;
    }
    const routeNorm = normalizeRouteKey(route);
    if (!label && routeNorm) {
      const matched = (page.accounts ?? []).find((a) =>
        a.executor === executor
        && !normalizeLabel(a.account_label)
        && normalizeRouteKey(centralRoute(a)) === routeNorm,
      );
      if (matched) return matched.id;
    }
    return undefined;
  };
  for (const machine of page.machines ?? []) {
    if (!isActiveMachine(machine) || machine.pool_id) continue;
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id || map.has(login.id)) continue;
      const route = effectiveRouteOfLogin({ routeLabel: login.route_label, tiers: login.tiers });
      const centralId = matchCentral(login.executor, login.account_label, route);
      if (centralId) map.set(login.id, centralId);
    }
  }
  for (const poolLogin of page.pool_logins ?? []) {
    if (!poolLoginHasAccountEvidence(poolLogin) || map.has(poolLogin.id)) continue;
    const route = effectiveRouteOfLogin({ routeLabel: poolLogin.route_label, tiers: poolLogin.tiers });
    const centralId = matchCentral(poolLogin.executor, poolLogin.account_label, route, poolLogin.identity_mixed);
    if (centralId) map.set(poolLogin.id, centralId);
  }
  return map;
}

interface RawCluster {
  clusterId: string;
  executor: string;
  centralAccount: Account | null;
  machines: LogicalAccountMachineMember[];
  pools: PoolLoginView[];
  route: string | null;
  accountLabel: string | null;
  planLabel: string | null;
  identityMixed: boolean;
  serverGroup: number | undefined;
}

export function resolveLogicalAccounts(
  page: AccountsAndMachines | undefined,
  options?: ResolveLogicalAccountsOptions,
): ResolvedLogicalAccount[] {
  if (!page) return [];
  const allowed = options?.allowedLoginIds ?? null;
  const projectId = options?.projectId ?? null;
  const aliases = page.login_aliases ?? {};
  const telemetryMap = page.login_telemetry ?? {};

  const activeMachines = (page.machines ?? []).filter(isActiveMachine);
  const onlineAllMachines = activeMachines.filter((m) => Boolean(m.node?.connected)).map((m) => m.id);
  const onlinePoolMachinesByPool = new Map<string, string[]>();
  for (const m of activeMachines) {
    if (!m.pool_id || !m.node?.connected) continue;
    const list = onlinePoolMachinesByPool.get(m.pool_id);
    if (list) list.push(m.id);
    else onlinePoolMachinesByPool.set(m.pool_id, [m.id]);
  }

  const serverGroupOf = new Map<string, number>();
  (page.login_groups ?? []).forEach((group, gi) => {
    for (const id of group) serverGroupOf.set(id, gi);
  });

  const covered = coveredLoginsByCentralAccount(page);
  const clusters: RawCluster[] = [];
  const centralClusterById = new Map<string, RawCluster>();

  // 1. Seed one cluster per centralized account.
  for (const account of page.accounts ?? []) {
    if (allowed !== null && !allowed.has(account.id)) continue;
    const cluster: RawCluster = {
      clusterId: `acc:${account.id}`,
      executor: account.executor,
      centralAccount: account,
      machines: [],
      pools: [],
      route: centralRoute(account),
      accountLabel: account.account_label ?? null,
      planLabel: account.plan_label ?? null,
      identityMixed: false,
      serverGroup: serverGroupOf.get(account.id),
    };
    clusters.push(cluster);
    centralClusterById.set(account.id, cluster);
  }

  // 2. Collect permanent machine logins & signed-in pool logins, absorbing matches into centralized accounts first.
  const remainingMachines: { member: LogicalAccountMachineMember; route: string | null }[] = [];
  for (const machine of activeMachines) {
    // Pool members are represented by pool_logins (never double-counted as permanent machines).
    if (machine.pool_id) continue;
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id) continue;
      if (allowed !== null && !allowed.has(login.id)) continue;
      const member: LogicalAccountMachineMember = {
        key: `/own/${machine.id}/${login.executor}`,
        machine,
        login,
      };
      const parentCentralId = covered.get(login.id);
      const parentCluster = parentCentralId ? centralClusterById.get(parentCentralId) : undefined;
      if (parentCluster) {
        parentCluster.machines.push(member);
        if (!parentCluster.accountLabel && login.account_label) parentCluster.accountLabel = login.account_label;
        if (!parentCluster.planLabel && login.plan_label) parentCluster.planLabel = login.plan_label;
        continue;
      }
      const route = effectiveRouteOfLogin({ routeLabel: login.route_label, tiers: login.tiers });
      remainingMachines.push({ member, route });
    }
  }

  const remainingPools: { poolLogin: PoolLoginView; route: string | null }[] = [];
  for (const poolLogin of page.pool_logins ?? []) {
    if (projectId !== null && poolLogin.project_ids !== null && !poolLogin.project_ids.includes(projectId)) continue;
    if (allowed !== null && !allowed.has(poolLogin.id)) continue;
    if (!poolLoginHasAccountEvidence(poolLogin)) continue;
    const parentCentralId = covered.get(poolLogin.id);
    const parentCluster = parentCentralId ? centralClusterById.get(parentCentralId) : undefined;
    if (parentCluster) {
      parentCluster.pools.push(poolLogin);
      if (!parentCluster.accountLabel && poolLogin.account_label) parentCluster.accountLabel = poolLogin.account_label;
      if (!parentCluster.planLabel && poolLogin.plan_label) parentCluster.planLabel = poolLogin.plan_label;
      continue;
    }
    const route = effectiveRouteOfLogin({ routeLabel: poolLogin.route_label, tiers: poolLogin.tiers });
    remainingPools.push({ poolLogin, route });
  }

  // 3. Cluster remaining scoped surfaces (permanent machines + signed-in pools) by canonical identity/route.
  const scopedByKey = new Map<string, RawCluster>();
  const scopedClusterKeyFor = (input: {
    id: string;
    executor: string;
    accountLabel: string | null | undefined;
    route: string | null;
    identityMixed?: boolean;
  }): string => {
    if (input.identityMixed) return `mixed:${input.id}`;
    const gIdx = serverGroupOf.get(input.id);
    if (gIdx !== undefined) return `grp:${input.executor}:${gIdx}`;
    if (input.executor === 'dsh') return `single:${input.id}`;
    const labelNorm = normalizeLabel(input.accountLabel);
    const routeNorm = normalizeRouteKey(input.route) ?? '';
    if (labelNorm) return `lbl:${input.executor}:${labelNorm}:${routeNorm}`;
    if (routeNorm) return `rte:${input.executor}:${routeNorm}`;
    return `single:${input.id}`;
  };

  for (const { member, route } of remainingMachines) {
    const id = member.login.id!;
    const cKey = scopedClusterKeyFor({
      id,
      executor: member.login.executor,
      accountLabel: member.login.account_label,
      route,
    });
    let bucket = scopedByKey.get(cKey);
    if (!bucket) {
      bucket = {
        clusterId: cKey,
        executor: member.login.executor,
        centralAccount: null,
        machines: [],
        pools: [],
        route,
        accountLabel: member.login.account_label ?? null,
        planLabel: member.login.plan_label ?? null,
        identityMixed: false,
        serverGroup: serverGroupOf.get(id),
      };
      scopedByKey.set(cKey, bucket);
      clusters.push(bucket);
    }
    bucket.machines.push(member);
    if (!bucket.route && route) bucket.route = route;
    if (!bucket.accountLabel && member.login.account_label) bucket.accountLabel = member.login.account_label;
    if (!bucket.planLabel && member.login.plan_label) bucket.planLabel = member.login.plan_label;
  }

  for (const { poolLogin, route } of remainingPools) {
    const cKey = scopedClusterKeyFor({
      id: poolLogin.id,
      executor: poolLogin.executor,
      accountLabel: poolLogin.account_label,
      route,
      identityMixed: poolLogin.identity_mixed,
    });
    let bucket = scopedByKey.get(cKey);
    if (!bucket) {
      bucket = {
        clusterId: cKey,
        executor: poolLogin.executor,
        centralAccount: null,
        machines: [],
        pools: [],
        route,
        accountLabel: poolLogin.identity_mixed ? null : (poolLogin.account_label ?? null),
        planLabel: poolLogin.identity_mixed ? null : (poolLogin.plan_label ?? null),
        identityMixed: poolLogin.identity_mixed,
        serverGroup: poolLogin.identity_mixed ? undefined : serverGroupOf.get(poolLogin.id),
      };
      scopedByKey.set(cKey, bucket);
      clusters.push(bucket);
    }
    bucket.pools.push(poolLogin);
    if (!bucket.route && route) bucket.route = route;
    if (!poolLogin.identity_mixed) {
      if (!bucket.accountLabel && poolLogin.account_label) bucket.accountLabel = poolLogin.account_label;
      if (!bucket.planLabel && poolLogin.plan_label) bucket.planLabel = poolLogin.plan_label;
    }
  }

  // Count how many non-central clusters share each `(executor, routeNorm)` so a single unique cluster
  // keeps its clean broad key (`executor:<exec>` or `executor:<exec>:<route>`), while genuinely
  // distinct accounts on the same executor disambiguate cleanly via their primary login id.
  const scopedCountByExecRoute = new Map<string, number>();
  for (const c of clusters) {
    if (c.centralAccount) continue;
    const key = `${c.executor}::${normalizeRouteKey(c.route) ?? ''}`;
    scopedCountByExecRoute.set(key, (scopedCountByExecRoute.get(key) ?? 0) + 1);
  }

  // 4. Project each canonical cluster into a unified ResolvedLogicalAccount.
  return clusters.map((c): ResolvedLogicalAccount => {
    const providerLabel = providerLabelOf(c.executor);
    const routeNorm = normalizeRouteKey(c.route) ?? '';
    const idNorm = normalizeLabel(c.accountLabel);
    const memberLoginIds = [
      ...(c.centralAccount ? [c.centralAccount.id] : []),
      ...c.machines.map((m) => m.login.id!).filter(Boolean),
      ...c.pools.map((p) => p.id),
    ];
    const primaryScopedId = c.machines[0]?.login.id ?? c.pools[0]?.id ?? c.centralAccount?.id ?? c.clusterId;

    const uiKind: LogicalAccountUiKind = c.centralAccount
      ? 'central'
      : c.machines.length === 0
        ? 'pool'
        : c.machines.length === 1 && c.pools.length === 0
          ? 'machine'
          : 'group';

    const groupSuffix = [idNorm, routeNorm].filter(Boolean).join(':');
    const canonicalGroupAliasKey = groupSuffix ? `/group/${c.executor}:${groupSuffix}` : `/group/${c.executor}`;
    const routeOnlyAliasKey = routeNorm ? `/group/${c.executor}:${routeNorm}` : `/group/${c.executor}`;

    const key = uiKind === 'central'
      ? c.centralAccount!.id
      : uiKind === 'machine'
        ? c.machines[0]!.key
        : uiKind === 'pool' && c.pools.length === 1
          ? c.pools[0]!.id
          : `/group/${c.executor}:${c.clusterId}`;

    // Canonical dispatch slot key aligned 1:1 with `shared/dispatch-slots.ts` & `service/dispatcher.ts`.
    const broadKey = logicalAccountKey({
      id: primaryScopedId,
      executor: c.executor,
      machine: c.machines[0]?.machine.id ?? null,
      poolId: c.pools[0]?.pool_id ?? null,
      route: c.route,
    });
    const execKey = `executor:${c.executor}`;
    const sameExecRouteCount = scopedCountByExecRoute.get(`${c.executor}::${routeNorm}`) ?? 0;

    let slotKey: string;
    const fallbackSlotKeys: string[] = [];
    if (c.centralAccount) {
      slotKey = c.centralAccount.id;
    } else if (c.identityMixed) {
      slotKey = primaryScopedId;
      if (slotKey !== execKey) fallbackSlotKeys.push(execKey);
    } else if (sameExecRouteCount <= 1) {
      slotKey = broadKey;
      if (slotKey !== execKey) fallbackSlotKeys.push(execKey);
    } else {
      slotKey = primaryScopedId;
      if (slotKey !== broadKey) fallbackSlotKeys.push(broadKey);
      if (slotKey !== execKey && !fallbackSlotKeys.includes(execKey)) fallbackSlotKeys.push(execKey);
    }
    // Smooth migration from pre-decoupling saved `pool:<pool_id>:<exec>` slots: inherit if slotKey isn't saved yet,
    // and scrub them on next save so stale pool keys never conflict with canonical account priority.
    for (const p of c.pools) {
      if (p.id !== slotKey && !fallbackSlotKeys.includes(p.id)) fallbackSlotKeys.push(p.id);
    }
    const scrubSlotKeys = [...new Set(memberLoginIds.filter((id) => id !== slotKey))];

    // Resolve alias & display title.
    const aliasTarget = uiKind === 'central'
      ? c.centralAccount!.id
      : uiKind === 'machine'
        ? c.machines[0]!.login.id!
        : uiKind === 'pool' && c.pools.length === 1
          ? c.pools[0]!.id
          : canonicalGroupAliasKey;

    const customAlias = uiKind === 'central'
      ? c.centralAccount!.name
      : uiKind === 'machine'
        ? (c.machines[0]!.login.display_name || (c.machines[0]!.login.id ? aliases[c.machines[0]!.login.id] : undefined))
        : uiKind === 'pool' && c.pools.length === 1
          ? aliases[c.pools[0]!.id]
          : (aliases[canonicalGroupAliasKey]
            ?? aliases[routeOnlyAliasKey]
            ?? (routeNorm ? aliases[`group:${c.executor}:${routeNorm}`] : undefined)
            ?? (!routeNorm ? (aliases[`/group/${c.executor}`] ?? aliases[`group:${c.executor}`]) : undefined));

    const isIndividualSplit = !c.centralAccount && c.machines.length === 1 && c.pools.length === 0 && slotKey === c.machines[0]!.login.id;

    const name = customAlias
      ?? (c.identityMixed && c.pools[0]
        ? `${c.pools[0].pool_name} · ${providerLabel}`
        : c.accountLabel
          ? c.accountLabel
          : c.route
            ? `${providerLabel} · ${c.route}`
            : uiKind === 'pool' && c.pools.length === 1
              ? `${c.pools[0]!.pool_name} · ${providerLabel}`
              : uiKind === 'machine'
                ? loginName(c.machines[0]!.login.name)
                : providerLabel);

    const slotTitle = customAlias
      ?? (c.identityMixed && c.pools[0]
        ? `${c.pools[0].pool_name} · ${providerLabel}`
        : isIndividualSplit
          ? `${c.machines[0]!.machine.id} · ${providerLabel}`
          : c.route
            ? `${providerLabel} · ${c.route}`
            : uiKind === 'pool' && c.pools.length === 1
              ? (c.accountLabel ? `${providerLabel} · ${c.accountLabel}` : `${c.pools[0]!.pool_name} · ${providerLabel}`)
              : providerLabel);

    // Freshest quota usage across central + permanent machines + pools.
    const usageSources: { usage: UsageFigure[] }[] = [];
    if (c.centralAccount) {
      const override = options?.usageByAccount?.get(c.centralAccount.id);
      usageSources.push({ usage: override ? [...override] : [...(c.centralAccount.status?.usage ?? [])] });
    }
    for (const m of c.machines) {
      const override = m.login.id ? options?.usageByAccount?.get(m.login.id) : undefined;
      usageSources.push({ usage: override ? [...override] : [...(m.login.status?.usage ?? [])] });
    }
    for (const p of c.pools) {
      const override = options?.usageByAccount?.get(p.id);
      usageSources.push({ usage: override ? [...override] : [...(p.status?.usage ?? [])] });
    }
    // The Host already scoped each verified gateway member to its own local alias.
    const scopedUsage = usageSources.map(({ usage }) => c.executor === 'dsh' && c.serverGroup !== undefined
      ? usage : quotaWindowsForRoute(usage, c.route));
    const usage = scopedUsage.length > 0 ? latestQuota(scopedUsage, (figures) => figures) : [];

    // Summed telemetry across every absorbed surface (central + machines + pools).
    const telemetry = mergeAccountTelemetry(memberLoginIds.map((id) => telemetryMap[id]));

    // Combined online machines (permanent + pool members).
    const poolOnlineIds = c.pools.flatMap((p) => onlinePoolMachinesByPool.get(p.pool_id) ?? []);
    const permOnlineIds = c.machines.filter((m) => Boolean(m.machine.node?.connected)).map((m) => m.machine.id);
    const onlineMachines = c.centralAccount
      ? [...new Set([...onlineAllMachines, ...poolOnlineIds])]
      : [...new Set([...permOnlineIds, ...poolOnlineIds])];

    // Combined standing / relogin / rest state.
    const status: LoginStatus | undefined = c.centralAccount?.status
      ?? c.machines.find((m) => Boolean(m.machine.node?.connected))?.login.status
      ?? c.machines[0]?.login.status
      ?? c.pools[0]?.status;

    const surfaceStates: { needsRelogin: boolean; resting: boolean; restUntil: string | null }[] = [];
    if (c.centralAccount) {
      const nr = c.centralAccount.credential === 'missing'
        || c.centralAccount.credential === 'rejected'
        || c.centralAccount.status?.rejected === true;
      surfaceStates.push({
        needsRelogin: nr,
        resting: !nr && Boolean(c.centralAccount.status?.rest),
        restUntil: c.centralAccount.status?.rest?.until ?? null,
      });
    }
    for (const m of c.machines) {
      const nr = Boolean(m.login.refused) || m.login.status?.rejected === true || m.login.signed_in === false;
      surfaceStates.push({
        needsRelogin: nr,
        resting: !nr && Boolean(m.login.status?.rest),
        restUntil: m.login.status?.rest?.until ?? null,
      });
    }
    for (const p of c.pools) {
      const nr = p.status?.rejected === true || (p.online_members > 0 && p.signed_in_members === 0);
      surfaceStates.push({
        needsRelogin: nr,
        resting: !nr && Boolean(p.status?.rest),
        restUntil: p.status?.rest?.until ?? null,
      });
    }
    const needsRelogin = c.centralAccount
      ? surfaceStates[0]!.needsRelogin
      : surfaceStates.length > 0 && surfaceStates.every((s) => s.needsRelogin);
    const resting = !needsRelogin && (surfaceStates.some((s) => s.resting) || quotaUsedUp(usage));
    const restUntil = resting
      ? (surfaceStates.map((s) => s.restUntil).filter((v): v is string => Boolean(v)).sort()[0] ?? null)
      : null;

    // Best refresh target: prefer an online permanent machine login (direct local probe), else central account, else online pool login.
    const refreshLoginId = c.machines.find((m) => Boolean(m.machine.node?.connected) && m.login.id)?.login.id
      ?? c.centralAccount?.id
      ?? c.pools.find((p) => p.online_members > 0)?.id
      ?? primaryScopedId;

    const maxRuns = c.centralAccount
      ? (c.centralAccount.max_runs ?? null)
      : (c.machines.map((m) => m.login.max_runs).find((v): v is number => typeof v === 'number' && v > 0)
        ?? c.pools.map((p) => p.max_runs).find((v): v is number => typeof v === 'number' && v > 0)
        ?? null);

    // Concise compute-coverage badges.
    const poolCount = c.pools.length;
    const machineCount = c.machines.length;
    const coverageBadge = c.centralAccount
      ? (poolCount > 0 ? translate('acct.scope.allAndPools', { pools: poolCount }) : translate('acct.scope.allMachines'))
      : machineCount > 0 && poolCount > 0
        ? translate('acct.scope.machinesAndPools', { machines: machineCount, pools: poolCount })
        : machineCount > 0
          ? translate('acct.group.authorizedBadge', { count: machineCount })
          : poolCount === 1
            ? translate('acct.pool.railBadge')
            : translate('acct.scope.poolsCount', { count: poolCount });

    const slotScopeShort = c.centralAccount
      ? (poolCount > 0 ? translate('acct.scope.allAndPools', { pools: poolCount }) : translate('acct.scope.allMachines'))
      : machineCount > 0 && poolCount > 0
        ? translate('acct.scope.slotsMachinesAndPools', { online: permOnlineIds.length, total: machineCount, pools: poolCount })
        : isIndividualSplit
          ? c.machines[0]!.machine.id
          : machineCount > 0
            ? translate('acct.slots.scopeMachines', { online: permOnlineIds.length, total: machineCount })
            : poolCount === 1
              ? translate('acct.pool.scopeShort', { pool: c.pools[0]!.pool_name })
              : translate('acct.scope.poolsCount', { count: poolCount });

    const supportedTiers = supportedTiersOf([
      ...(c.centralAccount ? [c.centralAccount.tiers] : []),
      ...c.machines.map((m) => m.login.tiers),
      ...c.pools.map((p) => p.tiers),
    ]);

    return {
      key,
      uiKind,
      slotKey,
      fallbackSlotKeys,
      memberLoginIds,
      scrubSlotKeys,
      executor: c.executor,
      providerLabel,
      name,
      slotTitle,
      aliasTarget,
      accountLabel: c.accountLabel,
      planLabel: c.planLabel,
      route: c.route,
      identityMixed: c.identityMixed,
      centralAccount: c.centralAccount,
      machines: c.machines,
      pools: c.pools,
      usage,
      telemetry,
      status,
      canRoute: Boolean(c.centralAccount?.can_route || c.machines.some((m) => m.login.can_route)),
      needsRelogin,
      resting,
      restUntil,
      maxRuns,
      refreshLoginId,
      onlineMachines,
      coverageBadge,
      slotScopeShort,
      supportedTiers,
    };
  });
}
