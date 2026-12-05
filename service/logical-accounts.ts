// Backend Single Source of Truth (SSOT) for LogicalAccount aggregation and Fleet Machine counts.
// Feeds `/api/accounts` (`logical_accounts`), `/api/machines` (`fleet_counts`), and
// `/api/usage/competence` (logical-account grouping) so every backend & frontend surface
// reads the exact same account identity, primary quota window, standing, and compute coverage.
import { effectiveRouteOfLogin, logicalAccountKey, normalizeRouteKey } from '../shared/dispatch-slots.ts';
import { quotaUsedUp, type LoginStatus } from '../shared/labels.ts';
import {
  selectPrimaryQuotaWindow,
  type FleetMachineCounts,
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

function normalizeLabel(label: string | null | undefined): string {
  return label?.trim().toLowerCase() ?? '';
}

function routesCompatible(a: string | null, b: string | null): boolean {
  return (normalizeRouteKey(a) ?? '') === (normalizeRouteKey(b) ?? '');
}

function poolHasEvidence(pl: BackendPoolLoginInput): boolean {
  return pl.signed_in_members > 0
    || (pl.status?.usage?.length ?? 0) > 0
    || Boolean(pl.status?.rest)
    || pl.status?.rejected === true;
}

function mergeTelemetry(
  list: readonly ({
    five_hour_tokens: number;
    five_hour_runs: number;
    day_tokens: number;
    day_runs: number;
    week_tokens?: number;
    week_runs?: number;
    total_tokens?: number;
    total_runs?: number;
    last_at: string | null;
  } | undefined)[],
): LogicalAccountTelemetry | null {
  let five_hour_tokens = 0;
  let five_hour_runs = 0;
  let day_tokens = 0;
  let day_runs = 0;
  let week_tokens = 0;
  let week_runs = 0;
  let total_tokens = 0;
  let total_runs = 0;
  let last_at: string | null = null;
  let any = false;
  for (const item of list) {
    if (!item) continue;
    any = true;
    five_hour_tokens += item.five_hour_tokens;
    five_hour_runs += item.five_hour_runs;
    day_tokens += item.day_tokens;
    day_runs += item.day_runs;
    week_tokens += item.week_tokens ?? item.day_tokens;
    week_runs += item.week_runs ?? item.day_runs;
    total_tokens += item.total_tokens ?? item.week_tokens ?? item.day_tokens;
    total_runs += item.total_runs ?? item.week_runs ?? item.day_runs;
    if (item.last_at && (!last_at || item.last_at > last_at)) last_at = item.last_at;
  }
  return any
    ? { five_hour_tokens, five_hour_runs, day_tokens, day_runs, week_tokens, week_runs, total_tokens, total_runs, last_at }
    : null;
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
  nowMs?: number;
}): LogicalAccountSummary[] {
  const nowMs = input.nowMs ?? Date.now();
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
    clusters.push({
      key: acc.id,
      executor: acc.executor,
      central: acc,
      machines: [],
      pools: [],
      route,
      accountLabel: acc.account_label ?? null,
      planLabel: acc.plan_label ?? null,
      identityMixed: false,
      serverGroup: groupIndexById.get(acc.id),
    });
  }

  const findMatchingCluster = (
    executor: string,
    loginId: string,
    accountLabel: string | null,
    route: string | null,
    identityMixed: boolean,
  ): Cluster | undefined => {
    const sg = groupIndexById.get(loginId);
    if (sg !== undefined) {
      const byGroup = clusters.find((c) => c.executor === executor && c.serverGroup === sg && !c.identityMixed);
      if (byGroup) return byGroup;
    }
    if (identityMixed) return undefined;
    const normLabel = normalizeLabel(accountLabel);
    if (normLabel) {
      const byLabel = clusters.find((c) =>
        c.executor === executor
        && !c.identityMixed
        && normalizeLabel(c.accountLabel) === normLabel
        && routesCompatible(c.route, route),
      );
      if (byLabel) return byLabel;
    }
    const normRoute = normalizeRouteKey(route);
    if (!normLabel && normRoute) {
      const byRoute = clusters.find((c) =>
        c.executor === executor
        && !c.identityMixed
        && !normalizeLabel(c.accountLabel)
        && normalizeRouteKey(c.route) === normRoute,
      );
      if (byRoute) return byRoute;
    }
    return undefined;
  };

  // Pass 2: Permanent machine logins attach to matching cluster or start a new one.
  for (const machine of activePermanentMachines) {
    for (const login of machine.logins ?? []) {
      if (!login.configured || !login.id) continue;
      const route = effectiveRouteOfLogin({ routeLabel: login.route_label, tiers: login.tiers });
      const label = login.account_label ?? null;
      const existing = findMatchingCluster(login.executor, login.id, label, route, false);
      if (existing) {
        existing.machines.push({ machine, login });
        if (!existing.accountLabel && label) existing.accountLabel = label;
        if (!existing.planLabel && login.plan_label) existing.planLabel = login.plan_label;
        if (!existing.route && route) existing.route = route;
      } else {
        clusters.push({
          key: login.id,
          executor: login.executor,
          central: null,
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

  // Pass 3: Pool logins with real account evidence attach to matching cluster (including
  // Pass 2A unique-route gateway bridge when a pool has a route and no email label).
  for (const pl of input.pool_logins) {
    if (!poolHasEvidence(pl)) continue;
    const route = effectiveRouteOfLogin({ routeLabel: pl.route_label, tiers: pl.tiers });
    let existing = findMatchingCluster(pl.executor, pl.id, pl.account_label, route, pl.identity_mixed);
    if (!existing && !pl.identity_mixed && !normalizeLabel(pl.account_label) && route) {
      const sameRoute = clusters.filter((c) =>
        c.executor === pl.executor
        && !c.identityMixed
        && normalizeRouteKey(c.route) === normalizeRouteKey(route),
      );
      if (sameRoute.length === 1) existing = sameRoute[0];
    }
    if (existing) {
      existing.pools.push(pl);
      if (!existing.accountLabel && pl.account_label) existing.accountLabel = pl.account_label;
      if (!existing.planLabel && pl.plan_label) existing.planLabel = pl.plan_label;
      if (!existing.route && route) existing.route = route;
    } else {
      clusters.push({
        key: pl.id,
        executor: pl.executor,
        central: null,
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
      ...(c.central ? [c.central.id] : []),
      ...c.machines.map((m) => m.login.id!).filter(Boolean),
      ...c.pools.map((p) => p.id),
    ];
    const coveredMachines = c.machines.map((m) => m.machine.id);
    const coveredPools = c.pools.map((p) => p.pool_id);

    // Canonical slot key mirrors `shared/dispatch-slots.ts` `logicalAccountKey`.
    const slotKey = c.central
      ? c.central.id
      : c.identityMixed
        ? c.key
        : (c.machines.length + c.pools.length > 1 || c.route)
          ? logicalAccountKey({ id: c.key, executor: c.executor, machine: 'cluster', route: c.route })
          : c.key;

    const fallbackKeys = new Set<string>();
    const broadExecKey = logicalAccountKey({ id: c.key, executor: c.executor, machine: 'cluster', route: null });
    if (broadExecKey !== slotKey) fallbackKeys.add(broadExecKey);
    if (c.route) {
      const routeKey = logicalAccountKey({ id: c.key, executor: c.executor, machine: 'cluster', route: c.route });
      if (routeKey !== slotKey) fallbackKeys.add(routeKey);
    }
    for (const mid of memberIds) {
      if (mid !== slotKey) fallbackKeys.add(mid);
    }

    // Merge freshest usage windows across all surfaces.
    const usageSources: QuotaWindowFigure[][] = [
      ...(c.central?.status?.usage ? [c.central.status.usage] : []),
      ...c.machines.map((m) => m.login.status?.usage ?? []),
      ...c.pools.map((p) => p.status?.usage ?? []),
    ].filter((u) => u.length > 0);
    const usage = usageSources.length > 0
      ? latestQuota(usageSources, (u) => u)
      : [];

    const primaryWindow = selectPrimaryQuotaWindow(usage, nowMs);

    // Unified standing & rest_until across central + machines + pools.
    const restCandidates: string[] = [];
    let needsRelogin = false;
    let anyUsable = false;
    let canRoute = false;

    if (c.central) {
      if (c.central.status?.rejected) needsRelogin = true;
      else anyUsable = true;
      if (c.central.can_route) canRoute = true;
      if (c.central.status?.rest?.until) restCandidates.push(c.central.status.rest.until);
    }
    for (const { machine, login } of c.machines) {
      if (login.refused || login.status?.rejected) needsRelogin = true;
      if (machine.node.connected && login.usable_here && !login.refused) {
        anyUsable = true;
        canRoute = true;
      }
      if (login.status?.rest?.until) restCandidates.push(login.status.rest.until);
    }
    for (const pl of c.pools) {
      if (pl.status?.rejected) needsRelogin = true;
      if (pl.online_members > 0 && pl.signed_in_members > 0) anyUsable = true;
      if (pl.status?.rest?.until) restCandidates.push(pl.status.rest.until);
    }

    const futureRests = restCandidates
      .map((iso) => ({ iso, ms: Date.parse(iso) }))
      .filter((r) => Number.isFinite(r.ms) && r.ms > nowMs)
      .sort((a, b) => b.ms - a.ms);
    const restUntil = futureRests[0]?.iso ?? null;
    const resting = restUntil !== null;
    const exhausted = quotaUsedUp(usage);

    let standing: LogicalAccountStanding = 'usable';
    if (needsRelogin) standing = 'needs_relogin';
    else if (resting) standing = 'resting';
    else if (exhausted) standing = 'quota_exhausted';
    else if (!anyUsable) standing = 'unavailable';

    const alias = memberIds.map((id) => input.login_aliases[id]).find((v) => typeof v === 'string' && v.trim() !== '');
    const provider = providerLabelOf(c.executor);
    const name = c.central?.name
      || alias
      || c.accountLabel
      || (c.route ? `${provider} · ${c.route}` : c.pools.length === 1 && c.machines.length === 0 ? `${c.pools[0]!.pool_name} · ${provider}` : provider);

    const telemetry = mergeTelemetry(memberIds.map((id) => input.login_telemetry[id]));

    const refreshLoginId = c.central?.id
      ?? c.machines.find((m) => m.machine.node.connected)?.login.id
      ?? c.machines[0]?.login.id
      ?? c.pools.find((p) => p.online_members > 0)?.id
      ?? c.pools[0]?.id
      ?? c.key;

    return {
      key: c.key,
      slot_key: slotKey,
      fallback_slot_keys: [...fallbackKeys],
      member_login_ids: memberIds,
      executor: c.executor,
      name,
      account_label: c.accountLabel,
      plan_label: c.planLabel,
      route: c.route,
      identity_mixed: c.identityMixed,
      has_central_account: c.central !== null,
      covered_machines: coveredMachines,
      covered_pools: coveredPools,
      standing,
      can_route: canRoute,
      needs_relogin: needsRelogin,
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

export function computeFleetMachineCounts(
  machines: readonly Pick<BackendMachineInput, 'pool_id' | 'node'>[],
): FleetMachineCounts {
  let permanent = 0;
  let permanent_online = 0;
  let pool_members = 0;
  let pool_members_online = 0;
  let ephemeral_active = 0;
  let retired = 0;
  let total_active = 0;
  let total_online = 0;

  for (const m of machines) {
    const { machine_class, lifecycle } = classifyMachine({
      poolId: m.pool_id,
      ephemeral: m.node.ephemeral,
      drainAt: m.node.ends?.drain_at ?? null,
      leftAt: m.node.ends?.left_at ?? null,
    });
    if (lifecycle === 'retired') {
      retired += 1;
      continue;
    }
    total_active += 1;
    const online = m.node.connected && lifecycle === 'active';
    if (online) total_online += 1;
    if (machine_class === 'permanent') {
      permanent += 1;
      if (online) permanent_online += 1;
    } else if (machine_class === 'pool_member') {
      pool_members += 1;
      if (online) pool_members_online += 1;
    } else {
      ephemeral_active += 1;
    }
  }

  return {
    permanent,
    permanent_online,
    pool_members,
    pool_members_online,
    ephemeral_active,
    retired,
    total_active,
    total_online,
  };
}
