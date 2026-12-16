// Backend Single Source of Truth (SSOT) for LogicalAccount aggregation and Fleet Machine counts.
// Feeds `/api/accounts` (`logical_accounts`), `/api/machines` (`fleet_counts`), and
// `/api/usage/competence` (logical-account grouping) so every backend & frontend surface
// reads the exact same account identity, primary quota window, standing, and compute coverage.
import { resolveTier, TIER_IDS } from '../shared/tiers.ts';
import type { Login } from '../runner/snapshot.ts';
import type { LoginState } from './ledger.ts';
import { isRouterExecutor } from '../adapters/access.ts';
import { effectiveRouteOfLogin, logicalAccountKey, matchDispatchSlot, normalizeRouteKey, type DispatchSlotsConfig } from '../shared/dispatch-slots.ts';
import { loginFull, quotaUsedUp, type LoginStatus } from '../shared/labels.ts';
import {
  mergeAccountTelemetry,
  selectPrimaryQuotaWindow,
  type LogicalAccountStanding,
  type LogicalAccountSummary,
  type LogicalAccountTelemetry,
  type QuotaWindowFigure,
} from '../shared/logical-accounts.ts';
import { classifyMachine } from '../shared/task-semantics.ts';
import { latestQuota } from '../shared/usage.ts';

export interface BackendAccountInput {
  id: string;
  name: string;
  executor: string;
  account_label: string | null;
  plan_label: string | null;
  provider?: { line?: string | null } | null;
  tiers?: BackendMachineLoginInput['tiers'];
  status?: LoginStatus;
  can_route?: boolean;
  signed_in?: boolean;
  credential?: string;
}

export interface BackendMachineLoginInput {
  id: string | null;
  executor: string;
  configured: boolean;
  account_label?: string | null;
  plan_label?: string | null;
  route_label?: string | null;
  tiers?: Record<string, { kind: string; text: string } | undefined>;
  status?: LoginStatus;
  signed_in?: boolean | null;
  refused?: boolean;
  usable_here?: boolean;
}

export interface BackendMachineInput {
  id: string;
  pool_id: string | null;
  node: {
    connected: boolean;
    ephemeral: boolean;
    ends?: { left_at?: string | null; drain_at?: string | null } | null;
  };
  logins?: BackendMachineLoginInput[];
}

export interface BackendPoolLoginInput {
  id: string;
  pool_id: string;
  pool_name: string;
  executor: string;
  account_label: string | null;
  plan_label: string | null;
  route_label: string | null;
  identity_mixed: boolean;
  signed_in_members: number;
  online_members: number;
  tiers?: Record<string, { kind: string; text: string } | undefined>;
  status?: LoginStatus;
}

function poolHasEvidence(pl: BackendPoolLoginInput): boolean {
  return pl.signed_in_members > 0
    || (pl.status?.usage?.length ?? 0) > 0
    || Boolean(pl.status?.rest)
    || pl.status?.rejected === true;
}

function providerLabelOf(executor: string): string {
  const lower = executor.toLowerCase();
  if (lower === 'claude') return 'Claude';
  if (lower === 'codex') return 'Codex';
  if (lower === 'gemini') return 'Gemini';
  if (lower === 'dsh') return 'DSH';
  return executor.length > 0 ? `${executor[0]!.toUpperCase()}${executor.slice(1)}` : executor;
}

export function resolveBackendLogicalAccounts(input: {
  accounts: readonly BackendAccountInput[];
  machines: readonly BackendMachineInput[];
  pool_logins: readonly BackendPoolLoginInput[];
  login_groups: readonly (readonly string[])[];
  login_aliases: Readonly<Record<string, string>>;
  login_telemetry: Readonly<Record<string, {
    five_hour_tokens: number;
    five_hour_runs: number;
    day_tokens: number;
    day_runs: number;
    week_tokens?: number;
    week_runs?: number;
    total_tokens?: number;
    total_runs?: number;
    last_at: string | null;
  }>>;
  verified?: ReadonlySet<string>;
  policy?: { logins: readonly Login[]; states: ReadonlyMap<string, LoginState>; slots: DispatchSlotsConfig | null };
  merged?: ReadonlyMap<string, { restUntil?: number }>;
  quotaGroups?: ReadonlyMap<string, number>;
  sharedUsage?: ReadonlyMap<string, QuotaWindowFigure[]>;
  nowMs?: number;
}): LogicalAccountSummary[] {
  const nowMs = input.nowMs ?? Date.now();
  const policy = input.policy;
  const globalSlots = new Map<string, NonNullable<LogicalAccountSummary['global_slots']>>();
  if (policy?.slots) {
    for (const login of policy.logins) {
      const positions: NonNullable<LogicalAccountSummary['global_slots']> = {};
      for (const tier of TIER_IDS) {
        if (!policy.slots[tier]) continue;
        const { slot } = matchDispatchSlot(login, policy.slots[tier], policy.logins, id => policy.states.get(id)?.identity,
          tier, resolveTier(tier, login)?.value);
        positions[tier] = slot === 'off' ? 'off' : slot === 1 ? 'p1' : 'p2';
      }
      globalSlots.set(login.id, positions);
    }
  }
  const groupIndexById = new Map<string, number>();
  input.login_groups.forEach((group, idx) => {
    for (const id of group) groupIndexById.set(id, idx);
  });

  const activePermanentMachines = input.machines.filter((m) => {
    const { machine_class, lifecycle } = classifyMachine({
      poolId: m.pool_id,
      ephemeral: m.node.ephemeral,
      drainAt: m.node.ends?.drain_at ?? null,
      leftAt: m.node.ends?.left_at ?? null,
    });
    return machine_class === 'permanent' && lifecycle !== 'retired';
  });

  interface Cluster {
    key: string;
    executor: string;
    central: BackendAccountInput | null;
    additionalCentral: BackendAccountInput[];
    machines: { machine: BackendMachineInput; login: BackendMachineLoginInput }[];
    pools: BackendPoolLoginInput[];
    route: string | null;
    accountLabel: string | null;
    planLabel: string | null;
    identityMixed: boolean;
    serverGroup: number | undefined;
  }

  const clusters: Cluster[] = [];

  // Pass 1: Centralized accounts anchor their own cluster.
  for (const acc of input.accounts) {
    const route = normalizeRouteKey(effectiveRouteOfLogin(acc) ?? acc.provider?.line);
    const group = groupIndexById.get(acc.id);
    const existing = group === undefined ? undefined : clusters.find(c => c.executor === acc.executor && c.serverGroup === group);
    if (existing) { existing.additionalCentral.push(acc); continue; }
    clusters.push({
      key: acc.id,
      executor: acc.executor,
      central: acc, additionalCentral: [],
      machines: [],
      pools: [],
      route,
      accountLabel: acc.account_label ?? null,
      planLabel: acc.plan_label ?? null,
      identityMixed: false,
      serverGroup: groupIndexById.get(acc.id),
    });
  }

  // The Host already grouped every entry, including singleton and ambiguous rows.
  const findMatchingCluster = (executor: string, id: string) => {
    const group = groupIndexById.get(id);
    return group === undefined ? undefined
      : clusters.find(c => c.executor === executor && c.serverGroup === group && !c.identityMixed);
  };

  // Pass 2: Permanent machine logins attach to matching cluster or start a new one.
  for (const machine of activePermanentMachines) {
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id) continue;
      const route = effectiveRouteOfLogin({ routeLabel: login.route_label, tiers: login.tiers });
      const label = login.account_label ?? null;
      const existing = findMatchingCluster(login.executor, login.id);
      if (existing) {
        existing.machines.push({ machine, login });
        if (!existing.accountLabel && label) existing.accountLabel = label;
        if (!existing.planLabel && login.plan_label) existing.planLabel = login.plan_label;
        if (!existing.route && route) existing.route = route;
      } else {
        clusters.push({
          key: login.id,
          executor: login.executor,
          central: null, additionalCentral: [],
          machines: [{ machine, login }],
          pools: [],
          route,
          accountLabel: label,
          planLabel: login.plan_label ?? null,
          identityMixed: false,
          serverGroup: groupIndexById.get(login.id),
        });
      }
    }
  }

  // Pools without login evidence are provisioning state only.
  for (const pl of input.pool_logins) {
    if (!poolHasEvidence(pl)) continue;
    const route = effectiveRouteOfLogin({ routeLabel: pl.route_label, tiers: pl.tiers });
    const existing = !pl.identity_mixed && findMatchingCluster(pl.executor, pl.id);
    if (existing) {
      existing.pools.push(pl);
      if (!existing.accountLabel && pl.account_label) existing.accountLabel = pl.account_label;
      if (!existing.planLabel && pl.plan_label) existing.planLabel = pl.plan_label;
      if (!existing.route && route) existing.route = route;
    } else {
      clusters.push({
        key: pl.id,
        executor: pl.executor,
        central: null, additionalCentral: [],
        machines: [],
        pools: [pl],
        route,
        accountLabel: pl.account_label ?? null,
        planLabel: pl.plan_label ?? null,
        identityMixed: pl.identity_mixed,
        serverGroup: groupIndexById.get(pl.id),
      });
    }
  }

  return clusters.map((c): LogicalAccountSummary => {
    const memberIds: string[] = [
      ...(c.central ? [c.central.id] : []), ...c.additionalCentral.map(a => a.id),
      ...c.machines.map((m) => m.login.id!).filter(Boolean),
      ...c.pools.map((p) => p.id),
    ];
    const positions: NonNullable<LogicalAccountSummary['global_slots']> = {};
    for (const tier of TIER_IDS) {
      const slots = new Set(memberIds.map(id => globalSlots.get(id)?.[tier]));
      const first = slots.values().next().value;
      if (first) positions[tier] = slots.size === 1 ? first : 'mixed';
    }
    const coveredMachines = c.machines.map((m) => m.machine.id);
    const coveredPools = c.pools.map((p) => p.pool_id);

    // Canonical slot key mirrors `shared/dispatch-slots.ts` `logicalAccountKey`.
    const slotKey = c.central
      ? c.central.id
      : c.identityMixed || (input.verified && !input.verified.has(c.key))
        ? c.key
        : (c.machines.length + c.pools.length > 1 || c.route)
          ? logicalAccountKey({ id: c.key, executor: c.executor, machine: 'cluster', route: c.route })
          : c.key;

    const fallbackKeys = new Set<string>();
    const broadExecKey = logicalAccountKey({ id: c.key, executor: c.executor, machine: 'cluster', route: null });
    if (!c.central && c.route) {
      const routeKey = logicalAccountKey({ id: c.key, executor: c.executor, machine: 'cluster', route: c.route });
      if (routeKey !== slotKey) fallbackKeys.add(routeKey);
    }
    if (!c.central && broadExecKey !== slotKey) fallbackKeys.add(broadExecKey);
    for (const mid of memberIds) {
      if (mid !== slotKey) fallbackKeys.add(mid);
    }

    // Merge freshest usage windows across all surfaces.
    const usageSources: QuotaWindowFigure[][] = [
      ...c.additionalCentral.map(a => a.status?.usage ?? []),
      ...(c.central?.status?.usage ? [c.central.status.usage] : []),
      ...c.machines.map((m) => m.login.status?.usage ?? []),
      ...c.pools.map((p) => p.status?.usage ?? []),
    ].filter((u) => u.length > 0);
    const usage = input.sharedUsage?.get(c.key) ?? (usageSources.length > 0
      ? latestQuota(usageSources, (u) => u)
      : []);

    const primaryWindow = selectPrimaryQuotaWindow(usage, nowMs);

    // Unified standing & rest_until across central + machines + pools.
    const ready: LoginStatus[] = [];
    function addReady(id: string, status?: LoginStatus) {
      if (!status) return;
      const rest = input.merged?.get(id);
      if (!rest) ready.push(status);
      else ready.push({ ...status, rest: rest.restUntil ? { until: new Date(rest.restUntil).toISOString(), reason: null } : null });
    }
    const statuses = [c.central, ...c.additionalCentral, ...c.machines.map(m => m.login), ...c.pools].flatMap(m => m?.status ? [m.status] : []);
    const offline = !c.central && !c.machines.some(m => m.machine.node.connected) && !c.pools.some(p => p.online_members);
    let needsRelogin = false;
    let anyUsable = false;
    let canRoute = false;

    for (const account of [...(c.central ? [c.central] : []), ...c.additionalCentral]) {
      if (account.status?.rejected || account.credential === 'missing' || account.credential === 'rejected') needsRelogin = true;
      else {
        anyUsable = true;
        addReady(account.id, account.status);
        if (account.can_route) canRoute = true;
      }
    }
    for (const { machine, login } of c.machines) {
      if (login.refused || login.signed_in === false || login.status?.rejected) needsRelogin = true;
      if (machine.node.connected && login.usable_here && login.signed_in !== false && !login.refused && !login.status?.rejected) {
        anyUsable = true;
        addReady(login.id!, login.status);
        if (isRouterExecutor(login.executor)) canRoute = true;
      }
    }
    for (const pl of c.pools) {
      if (pl.status?.rejected || (pl.online_members && !pl.signed_in_members)) needsRelogin = true;
      if (!pl.status?.rejected && pl.online_members > 0 && pl.signed_in_members > 0) {
        anyUsable = true;
        addReady(pl.id, pl.status);
      }
    }

    // A disconnected machine can still have a live cooldown. Keep both facts.
    const candidates = ready.length ? ready : statuses;
    const futureRests = candidates.flatMap(status => status.rest ? [status.rest.until] : [])
      .map((iso) => ({ iso, ms: Date.parse(iso) }))
      .filter((r) => Number.isFinite(r.ms) && r.ms > nowMs)
      .sort((a, b) => a.ms - b.ms);
    const restUntil = futureRests.length === candidates.length ? futureRests[0]?.iso ?? null : null;
    const resting = restUntil !== null;
    const exhausted = quotaUsedUp(usage);

    let standing: LogicalAccountStanding = 'usable';
    if (needsRelogin && !anyUsable) standing = 'needs_relogin';
    else if (resting) standing = 'resting';
    else if (exhausted) standing = 'quota_exhausted';
    else if (!anyUsable) standing = 'unavailable';

    const alias = memberIds.map((id) => input.login_aliases[id]).find((v) => typeof v === 'string' && v.trim() !== '');
    const provider = providerLabelOf(c.executor);
    const name = c.central?.name
      || alias
      || c.accountLabel
      || (c.route ? `${provider} · ${c.route}` : c.pools.length === 1 && c.machines.length === 0 ? `${c.pools[0]!.pool_name} · ${provider}` : provider);

    const telemetry = mergeAccountTelemetry(memberIds.map((id) => input.login_telemetry[id]));

    const refreshLoginId = c.central?.id
      ?? c.machines.find((m) => m.machine.node.connected)?.login.id
      ?? c.machines[0]?.login.id
      ?? c.pools.find((p) => p.online_members > 0)?.id
      ?? c.pools[0]?.id
      ?? c.key;

    return {
      key: c.key,
      global_slots: positions,
      quota_group: input.quotaGroups?.get(c.key),
      active_runs: statuses.length === memberIds.length ? statuses.reduce((n, status) => n + status.active_runs, 0) : undefined,
      full: ready.length > 0 && ready.every(loginFull),
      offline,
      slot_key: slotKey,
      fallback_slot_keys: [...fallbackKeys],
      member_login_ids: memberIds,
      executor: c.executor,
      name,
      account_label: c.accountLabel,
      plan_label: c.planLabel,
      route: c.route,
      identity_mixed: c.identityMixed,
      identity_verified: input.verified?.has(c.key),
      has_central_account: c.central !== null,
      covered_machines: coveredMachines,
      covered_pools: coveredPools,
      standing,
      can_route: canRoute,
      needs_relogin: needsRelogin && !anyUsable,
      resting,
      rest_until: restUntil,
      primary_quota_window: primaryWindow,
      usage,
      telemetry,
      refresh_login_id: refreshLoginId,
    };
  });
}

// Maps every member login ID (central + machine + pool:*) to its canonical logical account key & display name
// for consistent attribution across `/api/usage` and `/api/usage/competence`.
export function buildLogicalLoginAliasMap(
  logicalAccounts: readonly LogicalAccountSummary[],
): Map<string, { key: string; name: string }> {
  const map = new Map<string, { key: string; name: string }>();
  for (const la of logicalAccounts) {
    for (const id of la.member_login_ids) {
      map.set(id, { key: la.key, name: la.name });
    }
  }
  return map;
}

export { computeFleetMachineCounts } from '../shared/logical-accounts.ts';
