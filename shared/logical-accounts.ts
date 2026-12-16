// Canonical LogicalAccount & Quota Presentation SSOT shared across Backend (`service/`)
// and Console (`console/src/`). Zero external dependencies.
//
// Guarantees:
//   1. Single primary quota window selection: remaining percentage and reset countdown ALWAYS
//      come from the EXACT SAME tightest quota window (never 7d % paired with 5h reset).
//   2. Single quota severity threshold across all UI meters (< 20% failed, 20%-40% waiting, > 40% success).
//   3. Single wire contract (`LogicalAccountSummary`) emitted by `/api/accounts` and consumed by
//      Accounts, Dispatch Slots, Quota Popover, Overview Fleet Panel, Usage, and Competence views.
import type { DispatchSlotName } from './dispatch-slots.ts';
import type { TierId } from './tiers.ts';
import type { QuotaLogin } from './usage.ts';
import { remainingPercent, type LoginStatus } from './labels.ts';

export type QuotaWindowFigure = LoginStatus['usage'][number];

export type QuotaSeverityTone = 'failed' | 'waiting' | 'success';

export const QUOTA_CRITICAL_PCT = 20;
export const QUOTA_LOW_PCT = 20;
export const QUOTA_WARN_PCT = 40;

export function quotaSeverityTone(remainingPct: number): QuotaSeverityTone {
  if (remainingPct < QUOTA_CRITICAL_PCT) return 'failed';
  if (remainingPct <= QUOTA_WARN_PCT) return 'waiting';
  return 'success';
}

export interface PrimaryQuotaWindow {
  window: string;
  used: number;
  remaining_pct: number;
  resets_at: string | null;
  at: string | null;
}

const SPECIAL_WINDOW_PREFIXES = ['balance:', 'bonus_balance:', 'api_balance:', 'gateway_budget:', 'gateway_unlimited:', 'spend:'] as const;

export function isPercentageQuotaWindow(figure: Pick<QuotaWindowFigure, 'window' | 'used'>): boolean {
  if (typeof figure.used !== 'number' || !Number.isFinite(figure.used)) return false;
  for (const prefix of SPECIAL_WINDOW_PREFIXES) {
    if (figure.window.startsWith(prefix)) return false;
  }
  return true;
}

// Selects the single tightest active percentage quota window and pairs its `remaining_pct`
// with THAT EXACT SAME window's `resets_at` (eliminating cross-window countdown drift).
export function selectPrimaryQuotaWindow(
  usage: readonly QuotaWindowFigure[],
  nowMs: number = Date.now(),
): PrimaryQuotaWindow | null {
  let best: PrimaryQuotaWindow | null = null;
  for (const fig of usage) {
    if (!isPercentageQuotaWindow(fig)) continue;
    if (fig.resets_at) {
      const resetMs = Date.parse(fig.resets_at);
      if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
    }
    const rem = remainingPercent(fig.used);
    if (rem === null) continue;
    if (
      best === null
      || rem < best.remaining_pct
      || (rem === best.remaining_pct && fig.window.includes('seven_day'))
    ) {
      best = {
        window: fig.window,
        used: fig.used,
        remaining_pct: rem,
        resets_at: fig.resets_at ?? null,
        at: fig.at ?? null,
      };
    }
  }
  return best;
}

export type LogicalAccountStanding = 'usable' | 'resting' | 'quota_exhausted' | 'needs_relogin' | 'unavailable';

export interface LogicalAccountTelemetry {
  five_hour_tokens: number;
  five_hour_runs: number;
  day_tokens: number;
  day_runs: number;
  week_tokens: number;
  week_runs: number;
  total_tokens: number;
  total_runs: number;
  last_at: string | null;
}

// One login's figure as a store reports it: the short windows are always there, the longer ones
// may be absent and then stand for the window they cover.
export type AccountTelemetryFigure = Pick<
  LogicalAccountTelemetry,
  'five_hour_tokens' | 'five_hour_runs' | 'day_tokens' | 'day_runs'
> & Partial<Omit<LogicalAccountTelemetry, 'five_hour_tokens' | 'five_hour_runs' | 'day_tokens' | 'day_runs'>>;

// The one accumulation of a logical account's telemetry over its member logins: absent longer
// windows fall back to the window they contain, and the latest reading wins for `last_at`.
export function mergeAccountTelemetry(list: readonly (AccountTelemetryFigure | undefined)[]): LogicalAccountTelemetry | null {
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

export interface LogicalAccountSummary {
  active_runs?: number;
  // Response-local ordinal. Never persist it or use it as a login/permission key.
  quota_group?: number;
  global_slots?: Partial<Record<TierId, DispatchSlotName | 'mixed'>>;
  quota_read?: Pick<QuotaLogin['read'], 'reading' | 'failure' | 'limited' | 'retry_at' | 'tried_at'>;
  full?: boolean;
  offline?: boolean;
  key: string;
  slot_key: string;
  fallback_slot_keys: string[];
  member_login_ids: string[];
  executor: string;
  name: string;
  account_label: string | null;
  plan_label: string | null;
  route: string | null;
  identity_mixed: boolean;
  identity_verified?: boolean;
  has_central_account: boolean;
  covered_machines: string[];
  covered_pools: string[];
  standing: LogicalAccountStanding;
  can_route: boolean;
  needs_relogin: boolean;
  resting: boolean;
  rest_until: string | null;
  primary_quota_window: PrimaryQuotaWindow | null;
  usage: QuotaWindowFigure[];
  telemetry: LogicalAccountTelemetry | null;
  refresh_login_id: string;
}

export interface FleetMachineCounts {
  permanent: number;
  permanent_online: number;
  pool_members: number;
  pool_members_online: number;
  ephemeral_active: number;
  ephemeral_online?: number;
  retired: number;
  total_active: number;
  total_online: number;
}

interface FleetMember {
  pool_id?: string | null;
  lifecycle?: string;
  node: {
    ephemeral?: boolean;
    connected: boolean;
    ends?: Partial<Record<'drain_at' | 'left_at' | 'destroyed_at' | 'retained_at' | 'superseded_at', string | null>> | null;
  };
}

export function retiredMachine(machine: Pick<FleetMember, 'node' | 'lifecycle'>) {
  const ends = machine.node?.ends;
  return machine.lifecycle === 'retired' || Boolean(ends?.left_at || ends?.destroyed_at || ends?.retained_at || ends?.superseded_at);
}

export function computeFleetMachineCounts(
  machines: readonly FleetMember[],
): FleetMachineCounts {
  let permanent = 0;
  let permanent_online = 0;
  let pool_members = 0;
  let pool_members_online = 0;
  let ephemeral_active = 0;
  let ephemeral_online = 0;
  let retired = 0;
  let total_active = 0;
  let total_online = 0;

  for (const m of machines) {
    if (retiredMachine(m)) {
      retired += 1;
      continue;
    }
    total_active += 1;
    const online = m.node?.connected && m.lifecycle !== 'draining' && !m.node.ends?.drain_at;
    if (online) total_online += 1;
    if (!m.pool_id && !m.node?.ephemeral) {
      permanent += 1;
      if (online) permanent_online += 1;
    } else if (m.pool_id) {
      pool_members += 1;
      if (online) pool_members_online += 1;
    } else {
      ephemeral_active += 1;
      if (online) ephemeral_online += 1;
    }
  }

  return {
    permanent,
    permanent_online,
    pool_members,
    pool_members_online,
    ephemeral_active,
    ephemeral_online,
    retired,
    total_active,
    total_online,
  };
}

// Login health and automatic dispatch policy are independent. A task may explicitly pin
// a login, and its project can override either global tier.
export function accountPresentation(row: {
  needsRelogin: boolean;
  resting: boolean;
  restUntil: string | null;
  unavailable?: boolean;
  offline?: boolean;
  summary?: LogicalAccountSummary;
}, standard: DispatchSlotName, light: DispatchSlotName) {
  const summary = row.summary;
  const health = (summary?.offline ?? row.offline) ? 'offline'
    : row.needsRelogin ? 'relogin'
    : row.unavailable || summary?.standing === 'unavailable' ? 'unavailable'
    : row.resting ? row.restUntil ? 'rest' : 'exhausted'
    : summary?.full ? 'full' : 'ready';
  const std = summary?.global_slots?.standard ?? standard;
  const lite = summary?.global_slots?.light ?? light;
  return { health, standard: std, light: lite, disabled: std === 'off' && lite === 'off' };
}

export function accountCounts(rows: readonly { identityVerified: boolean; memberLoginIds: readonly string[] }[]) {
  const pending = rows.filter(row => !row.identityVerified).length;
  return { verified: rows.length - pending, pending, logins: rows.reduce((sum, row) => sum + row.memberLoginIds.length, 0) };
}
