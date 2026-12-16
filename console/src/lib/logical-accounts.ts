import { mergeAccountTelemetry, type LogicalAccountSummary } from '@shared/logical-accounts.ts';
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
import { isActiveMachine, isPermanentActiveMachine } from '@/lib/machines';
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
  centralAccounts: Account[];
  identityVerified: boolean;
  machines: LogicalAccountMachineMember[];
  pools: PoolLoginView[];

  /** Merged status, freshest quota windows, and summed telemetry across all coverages: */
  usage: UsageFigure[];
  telemetry: LoginTelemetry | null;
  status: LoginStatus | undefined;
  summary?: LogicalAccountSummary;
  unavailable?: boolean;
  offline?: boolean;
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
  return [
    ...account.centralAccounts.map(login => ({ kind: 'central' as const, id: login.id, name: login.name, cap: login.max_runs ?? null, login })),
    ...account.machines.flatMap(({ login, machine }) => login.id ? [{
      kind: 'machine' as const, id: login.id, name: machine.note || machine.host || machine.id, cap: login.max_runs ?? null, login,
    }] : []),
    ...account.pools.map(login => ({ kind: 'pool' as const, id: login.id, name: login.pool_name, cap: login.max_runs ?? null, login })),
  ];
}

export function findWindow(usage: readonly UsageFigure[], kind: '5h' | '7d'): UsageFigure | null {
  const exact = usage.find(fig => fig.window === (kind === '5h' ? 'five_hour' : 'seven_day'));
  if (exact) return exact;
  for (const fig of usage) {
    const w = fig.window.toLowerCase();
    if (kind === '5h' && (w === '5h' || w.includes('5h') || w.includes('five_hour'))) return fig;
    if (kind === '7d' && (w === '7d' || w.includes('7d') || w.includes('seven_day') || w.includes('week'))) return fig;
  }
  return null;
}

// Use the same slot identity even when the chrome only has the lightweight response.
export function summarySlots(rows: readonly LogicalAccountSummary[] | undefined) {
  const counts = new Map<string, number>();
  for (const row of rows ?? []) counts.set(row.slot_key, (counts.get(row.slot_key) ?? 0) + 1);
  return (row: LogicalAccountSummary) => {
    const split = !row.has_central_account && counts.get(row.slot_key)! > 1;
    return {
      slotKey: split ? row.key : row.slot_key,
      fallbackSlotKeys: split ? [row.slot_key, ...row.fallback_slot_keys] : row.fallback_slot_keys,
    };
  };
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

// Editing another row must not clear an explicit member override (especially off).
export function retainMemberSlots(accounts: readonly SlotAccount[], prior: TierDispatchSlots | undefined,
  next: TierDispatchSlots, changed: ReadonlySet<string>): TierDispatchSlots {
  if (!prior) return next;
  const untouched = new Set(accounts.filter(a => !changed.has(a.slotKey)).flatMap(a => a.memberLoginIds));
  const placed = new Set([...next.p1, ...next.p2, ...next.off]);
  for (const position of ['p1', 'p2', 'off'] as const) {
    for (const key of prior[position]) {
      if (untouched.has(key) && !placed.has(key)) next[position].push(key);
    }
  }
  return next;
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

interface RawCluster {
  centralAccounts: Account[];
  identityVerified: boolean;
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

  // Prefer the Host's partition. Filter members before choosing a representative so
  // restricted views never acquire a sibling's grant, status or telemetry.
  const canonicalSlot = summarySlots(page.logical_accounts);
  const groups = page.logical_accounts?.map(a => a.member_login_ids) ?? page.login_groups ?? [];
  const byId = new Map<string, number>();
  groups.forEach((ids, i) => ids.forEach(id => byId.set(id, i)));
  const byKey = new Map<string, RawCluster>();
  function cluster(id: string, executor: string, route: string | null, label?: string | null, plan?: string | null, mixed = false) {
    const group = mixed ? undefined : byId.get(id);
    const key = group === undefined ? 'single:' + id : 'group:' + executor + ':' + group;
    let row = byKey.get(key);
    if (!row) {
      row = {
        clusterId: id, executor, centralAccount: null, centralAccounts: [], machines: [], pools: [],
        accountLabel: null, planLabel: null, route: null, identityMixed: mixed, serverGroup: group,
        identityVerified: group !== undefined && (page?.logical_accounts?.[group]?.identity_verified ?? groups[group]!.length > 1),
      };
      byKey.set(key, row);
    }
    row.route ??= route;
    if (!mixed) {
      row.accountLabel ??= label ?? null;
      row.planLabel ??= plan ?? null;
    }
    return row;
  }
  for (const account of page.accounts ?? []) {
    if (allowed && !allowed.has(account.id)) continue;
    const row = cluster(account.id, account.executor, centralRoute(account), account.account_label, account.plan_label);
    row.centralAccount ??= account;
    row.centralAccounts.push(account);
  }
  for (const machine of activeMachines.filter(isPermanentActiveMachine)) {
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id || (allowed && !allowed.has(login.id))) continue;
      const row = cluster(login.id, login.executor, effectiveRouteOfLogin(login), login.account_label, login.plan_label);
      row.machines.push({ key: '/own/' + machine.uid + '/' + login.id, machine, login });
    }
  }
  for (const pool of page.pool_logins ?? []) {
    if (projectId && pool.project_ids && !pool.project_ids.includes(projectId)) continue;
    if ((allowed && !allowed.has(pool.id)) || !poolLoginHasAccountEvidence(pool)) continue;
    cluster(pool.id, pool.executor, effectiveRouteOfLogin(pool), pool.account_label, pool.plan_label, pool.identity_mixed).pools.push(pool);
  }
  const clusters = [...byKey.values()];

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
      ...c.centralAccounts.map(a => a.id),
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

    const summary = c.serverGroup === undefined ? undefined : page.logical_accounts?.[c.serverGroup];
    const complete = summary && summary.member_login_ids.length === memberLoginIds.length
      && summary.member_login_ids.every(id => memberLoginIds.includes(id)) ? summary : undefined;
    let slotKey: string;
    const fallbackSlotKeys: string[] = [];
    if (complete && !allowed && !projectId) {
      const canonical = canonicalSlot(complete);
      slotKey = canonical.slotKey;
      fallbackSlotKeys.push(...canonical.fallbackSlotKeys);
    } else if (c.centralAccount) {
      slotKey = c.centralAccount.id;
    } else if (c.identityMixed) {
      slotKey = primaryScopedId;
      if (slotKey !== execKey) fallbackSlotKeys.push(execKey);
    } else if (sameExecRouteCount <= 1 && summary?.identity_verified !== false) {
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
          : primaryScopedId;

    const customAlias = uiKind === 'central'
      ? c.centralAccount!.name
      : uiKind === 'machine'
        ? (c.machines[0]!.login.display_name || (c.machines[0]!.login.id ? aliases[c.machines[0]!.login.id] : undefined))
        : uiKind === 'pool' && c.pools.length === 1
          ? aliases[c.pools[0]!.id]
          : (aliases[primaryScopedId] ?? aliases[canonicalGroupAliasKey]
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

    // Never mix a second read into the Host snapshot. Rebuild partial selections
    // from their own members only, even on an old Host that still sends aliases.
    const usage = complete?.usage ?? (() => {
      const sources = [...c.centralAccounts, ...c.machines.map(m => m.login), ...c.pools].map(member => {
        const override = !summary && !allowed && !projectId && member.id ? options?.usageByAccount?.get(member.id) : undefined;
        const figures = [...(override ?? member.status?.usage ?? [])];
        return c.executor === 'dsh' && c.serverGroup !== undefined ? figures : quotaWindowsForRoute(figures, c.route);
      });
      return sources.length ? latestQuota(sources, figures => figures) : [];
    })();

    // Summed telemetry across every absorbed surface (central + machines + pools).
    const telemetry = mergeAccountTelemetry(memberLoginIds.map((id) => telemetryMap[id]));

    // Combined online machines (permanent + pool members).
    const poolOnlineIds = c.pools.filter(p => p.signed_in_members > 0 && !p.status?.rejected).flatMap((p) => onlinePoolMachinesByPool.get(p.pool_id) ?? []);
    const permOnlineIds = c.machines.filter((m) => Boolean(m.machine.node?.connected) && !m.login.refused && m.login.signed_in !== false && !m.login.status?.rejected && m.login.usable_here !== false).map((m) => m.machine.id);
    const usableManaged = c.centralAccounts.filter(a => !a.status?.rejected && a.credential !== 'missing' && a.credential !== 'rejected');
    const usablePool = c.pools.find(p => p.online_members && p.signed_in_members && !p.status?.rejected);
    const onlineMachines = usableManaged.length
      ? [...new Set([...onlineAllMachines, ...poolOnlineIds])]
      : [...new Set([...permOnlineIds, ...poolOnlineIds])];

    // Combined standing / relogin / rest state.
    const status: LoginStatus | undefined = c.centralAccount?.status
      ?? c.machines.find((m) => Boolean(m.machine.node?.connected))?.login.status
      ?? c.machines[0]?.login.status
      ?? c.pools[0]?.status;

    const surfaceStates: { needsRelogin: boolean; resting: boolean; restUntil: string | null }[] = [];
    for (const account of c.centralAccounts) {
      const nr = account.credential === 'missing' || account.credential === 'rejected' || account.status?.rejected === true;
      surfaceStates.push({ needsRelogin: nr, resting: !nr && Boolean(account.status?.rest), restUntil: account.status?.rest?.until ?? null });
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
    const unavailable = complete ? complete.standing === 'unavailable' : !usableManaged.length && !permOnlineIds.length && !usablePool;
    const needsRelogin = complete?.needs_relogin ?? (unavailable && surfaceStates.some(s => s.needsRelogin));
    const resting = !needsRelogin && ((complete?.resting ?? surfaceStates.some((s) => s.resting)) || quotaUsedUp(usage));
    const restUntil = complete ? complete.rest_until : resting
      ? (surfaceStates.map((s) => s.restUntil).filter((v): v is string => Boolean(v)).sort().at(-1) ?? null)
      : null;

    const refreshLoginId = usableManaged[0]?.id
      ?? c.machines.find(m => permOnlineIds.includes(m.machine.id))?.login.id
      ?? usablePool?.id
      ?? c.centralAccount?.id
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
      ...c.centralAccounts.map(a => a.tiers),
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
      centralAccounts: c.centralAccounts,
      identityVerified: c.identityVerified,
      machines: c.machines,
      pools: c.pools,
      usage,
      telemetry,
      status,
      summary: !allowed && !projectId ? complete : undefined,
      offline: !c.centralAccount && !c.machines.some(m => m.machine.node.connected) && !c.pools.some(p => p.online_members),
      unavailable,
      canRoute: usableManaged.some(a => a.can_route) || c.machines.some(m => m.login.can_route && permOnlineIds.includes(m.machine.id)),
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
