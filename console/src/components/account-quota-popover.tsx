// Compact multi-account quota chip for the Shell footer, with an upward popover showing
// per-account status, 5h/7d remaining bars, reset countdowns, and 1-click refresh.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronUp, Gauge, RefreshCw } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { t as translate } from '@shared/i18n.ts';
import { quotaUsedUp, remainingPercent, type LoginStatus } from '@shared/labels.ts';
import { QUOTA_CRITICAL_PCT, QUOTA_LOW_PCT, quotaSeverityTone, type LogicalAccountSummary } from '@shared/logical-accounts.ts';
import { loginName } from '@shared/logins.ts';
import { formatTime } from '@shared/time.ts';
import { latestQuota } from '@shared/usage.ts';
import { Dot, Mono } from '@/components/bits';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/menu';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { resolveLogicalAccounts } from '@/lib/logical-accounts';
import { accountsOnlyQuery, accountsQuery } from '@/lib/queries';
import type { Account, AccountsAndMachines, LoginTelemetry, MachineLogin, PoolLoginView } from '@/lib/types';
import { cn } from '@/lib/utils';

type UsageFigure = LoginStatus['usage'][number];

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function formatSpecialQuotaLabel(windowName: string): { label: string; value: string; isUnlimited?: boolean } | null {
  for (const [prefix, labelKey] of [
    ['balance:', 'acct.quota.officialBalance'],
    ['bonus_balance:', 'acct.quota.officialBonus'],
    ['api_balance:', 'acct.quota.apiBalance'],
  ] as const) {
    if (windowName.startsWith(prefix)) {
      const parts = windowName.split(':');
      const currency = parts[1] ?? 'CNY';
      const amount = parts.slice(2).join(':');
      const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `;
      return { label: translate(labelKey), value: amount ? `${symbol}${amount}` : translate('acct.status.available'), isUnlimited: true };
    }
  }
  if (windowName.startsWith('gateway_budget:')) {
    const rest = windowName.slice('gateway_budget:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0 && !rest.startsWith('$')) {
      return { label: translate('acct.quota.gatewayNamed', { name: rest.slice(0, sep) }), value: rest.slice(sep + 1) };
    }
    return { label: translate('acct.quota.gatewayBudget'), value: rest };
  }
  if (windowName.startsWith('gateway_unlimited:')) {
    const rest = windowName.slice('gateway_unlimited:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      return {
        label: translate('acct.quota.gatewayNamed', { name: rest.slice(0, sep) }),
        value: translate('acct.quota.gatewayUnlimited30d', { spent: rest.slice(sep + 1) }),
        isUnlimited: true,
      };
    }
    return {
      label: translate('acct.quota.gatewayUsed'),
      value: translate('acct.quota.gatewayUnlimitedValue', { spent: rest }),
      isUnlimited: true,
    };
  }
  return null;
}

export interface QuotaLoginItem {
  id: string;
  key: string;
  kind: 'account' | 'machine' | 'group' | 'pool';
  name: string;
  executor: string;
  providerLabel: string;
  machine: string | null;
  machines?: readonly string[];
  coverageChip?: { label: string; title: string };
  pool?: {
    id: string;
    name: string;
    memberCount: number;
    onlineMembers: number;
    signedInMembers: number;
    accountLabel: string | null;
    identityMixed: boolean;
  };
  canRoute: boolean;
  status: LoginStatus | undefined;
  usage: readonly UsageFigure[];
  telemetry: LoginTelemetry | null;
  unavailable?: boolean;
  needsRelogin: boolean;
  resting: boolean;
  restUntil: string | null;
  tightestRemaining: number | null;
  fiveHour: UsageFigure | null;
  sevenDay: UsageFigure | null;
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  dsh: 'DSH',
};

export function formatProviderName(executor: string): string {
  const key = executor.toLowerCase();
  if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key]!;
  return executor.length > 0 ? `${executor[0]!.toUpperCase()}${executor.slice(1)}` : executor;
}

export const remainingPct = remainingPercent;

export function formatResetCountdown(iso: string | null | undefined, now: number = Date.now()): string | null {
  if (!iso) return null;
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return null;
  const diff = target - now;
  if (diff <= 0) return translate('acct.quota.resettingSoon');
  const totalMinutes = Math.max(1, Math.ceil(diff / 60_000));
  if (totalMinutes < 60) return translate('acct.quota.inMinutes', { minutes: totalMinutes });
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0
      ? translate('acct.quota.inHoursMinutes', { hours: totalHours, minutes: remMinutes })
      : translate('acct.quota.inHours', { hours: totalHours });
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0
    ? translate('acct.quota.inDaysHours', { days, hours: remHours })
    : translate('acct.quota.inDays', { days });
}

function resolveGroupedUsage(data: AccountsAndMachines): Map<string, readonly UsageFigure[]> {
  const map = new Map<string, readonly UsageFigure[]>();
  const groups = data.login_groups ?? [];
  if (groups.length === 0) return map;

  type Member = { id: string; kind: 'account' | 'machine' | 'pool'; usage: UsageFigure[] };
  const members: Member[] = [
    ...(data.accounts ?? []).map((account) => ({
      id: account.id,
      kind: 'account' as const,
      usage: account.status?.usage ?? [],
    })),
    ...(data.machines ?? []).flatMap((machine) =>
      (machine.logins ?? [])
        .filter((login) => login.configured && login.id !== null)
        .map((login) => ({
          id: login.id!,
          kind: 'machine' as const,
          usage: login.status?.usage ?? [],
        })),
    ),
    ...(data.pool_logins ?? []).map((poolLogin) => ({
      id: poolLogin.id,
      kind: 'pool' as const,
      usage: poolLogin.status?.usage ?? [],
    })),
  ];

  for (const ids of groups) {
    const matched = members.filter((member) => ids.includes(member.id));
    if (matched.length < 2) continue;
    const freshest = latestQuota(matched, (member) => member.usage).usage;
    for (const member of matched) {
      if (member.kind === 'account' || member.kind === 'pool') map.set(member.id, freshest);
    }
  }
  return map;
}

function isNonPercentBalanceWindow(windowName: string): boolean {
  return windowName.startsWith('balance:')
    || windowName.startsWith('bonus_balance:')
    || windowName.startsWith('api_balance:')
    || windowName.startsWith('gateway_unlimited:');
}

function summarizeWindows(usage: readonly UsageFigure[]): {
  fiveHour: UsageFigure | null;
  sevenDay: UsageFigure | null;
  tightestRemaining: number | null;
} {
  const fiveHour = usage.find((figure) => figure.window === 'five_hour') ?? null;
  const sevenDay = usage.find((figure) => figure.window === 'seven_day')
    ?? usage.find((figure) => figure.window.startsWith('seven_day_'))
    ?? null;

  const general = usage.filter((figure) => figure.window === 'five_hour' || figure.window === 'seven_day');
  const pool = general.length > 0 ? general : usage.filter((figure) => !isNonPercentBalanceWindow(figure.window));
  if (pool.length === 0) return { fiveHour, sevenDay, tightestRemaining: null };

  let tightest = 100;
  for (const figure of pool) {
    const rem = remainingPct(figure.used);
    if (rem < tightest) tightest = rem;
  }
  return { fiveHour, sevenDay, tightestRemaining: tightest };
}

function buildAccountItem(
  account: Account,
  groupedUsage: ReadonlyMap<string, readonly UsageFigure[]>,
  telemetryMap: Readonly<Record<string, LoginTelemetry>> | undefined,
): QuotaLoginItem {
  const status = account.status;
  const usage = groupedUsage.get(account.id) ?? status?.usage ?? [];
  const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(usage);
  const needsRelogin = account.credential === 'missing'
    || account.credential === 'rejected'
    || status?.rejected === true;
  const resting = !needsRelogin && (Boolean(status?.rest) || quotaUsedUp(usage));
  return {
    id: account.id,
    key: account.id,
    kind: 'account',
    name: account.name,
    executor: account.executor,
    providerLabel: formatProviderName(account.executor),
    machine: null,
    canRoute: Boolean(account.can_route),
    status,
    usage,
    telemetry: telemetryMap?.[account.id] ?? null,
    needsRelogin,
    resting,
    restUntil: status?.rest?.until ?? null,
    tightestRemaining: resting && tightestRemaining === null ? 0 : tightestRemaining,
    fiveHour,
    sevenDay,
  };
}

export function titleMentionsProvider(name: string, providerLabel: string, executor: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes(providerLabel.toLowerCase()) || lower.includes(executor.toLowerCase());
}

function buildMachineLoginItem(
  machineId: string,
  login: MachineLogin,
  telemetryMap: Readonly<Record<string, LoginTelemetry>> | undefined,
  aliases?: Readonly<Record<string, string>>,
  compactTitle = true,
): QuotaLoginItem {
  const status = login.status;
  const usage = status?.usage ?? [];
  const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(usage);
  const needsRelogin = Boolean(login.refused)
    || status?.rejected === true
    || login.signed_in === false;
  const resting = !needsRelogin && (Boolean(status?.rest) || quotaUsedUp(usage));
  const customAlias = login.display_name || (login.id ? aliases?.[login.id] : undefined);
  const identity = login.account_label?.trim() || null;
  const displayTitle = compactTitle
    ? (customAlias ?? identity ?? machineId)
    : (customAlias ?? (identity ? `${identity} · ${machineId}` : loginName(login.name)));
  return {
    id: login.id!,
    key: `machine:${machineId}:${login.executor}`,
    kind: 'machine',
    name: displayTitle,
    executor: login.executor,
    providerLabel: formatProviderName(login.executor),
    machine: machineId,
    canRoute: Boolean(login.can_route),
    status,
    usage,
    telemetry: login.id ? (telemetryMap?.[login.id] ?? null) : null,
    needsRelogin,
    resting,
    restUntil: status?.rest?.until ?? null,
    tightestRemaining: resting && tightestRemaining === null ? 0 : tightestRemaining,
    fiveHour,
    sevenDay,
  };
}

function buildPoolLoginItem(
  poolLogin: PoolLoginView,
  groupedUsage: ReadonlyMap<string, readonly UsageFigure[]>,
  telemetryMap: Readonly<Record<string, LoginTelemetry>> | undefined,
  aliases?: Readonly<Record<string, string>>,
): QuotaLoginItem {
  const status = poolLogin.status;
  const usage = groupedUsage.get(poolLogin.id) ?? status?.usage ?? [];
  const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(usage);
  const needsRelogin = status?.rejected === true
    || (poolLogin.online_members > 0 && poolLogin.signed_in_members === 0);
  const resting = !needsRelogin && (Boolean(status?.rest) || quotaUsedUp(usage));
  const customAlias = aliases?.[poolLogin.id];
  const identity = poolLogin.identity_mixed
    ? translate('acct.pool.identityMixed')
    : (poolLogin.account_label?.trim() || null);
  const displayTitle = customAlias
    ?? (identity ? `${poolLogin.pool_name} · ${identity}` : poolLogin.pool_name);
  return {
    id: poolLogin.id,
    key: poolLogin.id,
    kind: 'pool',
    name: displayTitle,
    executor: poolLogin.executor,
    providerLabel: formatProviderName(poolLogin.executor),
    machine: null,
    pool: {
      id: poolLogin.pool_id,
      name: poolLogin.pool_name,
      memberCount: poolLogin.member_count,
      onlineMembers: poolLogin.online_members,
      signedInMembers: poolLogin.signed_in_members,
      accountLabel: poolLogin.account_label,
      identityMixed: poolLogin.identity_mixed,
    },
    canRoute: false,
    status,
    usage,
    telemetry: telemetryMap?.[poolLogin.id] ?? null,
    needsRelogin,
    resting,
    restUntil: status?.rest?.until ?? null,
    tightestRemaining: resting && tightestRemaining === null ? 0 : tightestRemaining,
    fiveHour,
    sevenDay,
  };
}

export function collectIndividualQuotaLogins(data: AccountsAndMachines | undefined): QuotaLoginItem[] {
  if (!data) return [];
  const groupedUsage = resolveGroupedUsage(data);
  const telemetryMap = data.login_telemetry;
  const items: QuotaLoginItem[] = [];
  for (const account of data.accounts ?? []) {
    items.push(buildAccountItem(account, groupedUsage, telemetryMap));
  }
  for (const machine of data.machines ?? []) {
    for (const login of machine.logins ?? []) {
      if (!login.configured || login.id === null) continue;
      items.push(buildMachineLoginItem(machine.id, login, telemetryMap, undefined, false));
    }
  }
  for (const poolLogin of data.pool_logins ?? []) {
    items.push(buildPoolLoginItem(poolLogin, groupedUsage, telemetryMap, data.login_aliases));
  }
  return items;
}

function collectQuotaLoginsFromBackendSummary(
  data: AccountsAndMachines,
  summaries: readonly LogicalAccountSummary[],
): QuotaLoginItem[] {
  const aliases = data.login_aliases ?? {};
  const accountsById = new Map((data.accounts ?? []).map((acc) => [acc.id, acc]));
  const poolLogins = data.pool_logins ?? [];

  return summaries.map((acct): QuotaLoginItem => {
    const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(acct.usage);
    const matchedPools = acct.covered_pools
      .map((poolId) => poolLogins.find((pl) => pl.pool_id === poolId && pl.executor === acct.executor))
      .filter((pl): pl is PoolLoginView => pl !== undefined);
    const machineCount = acct.covered_machines.length;
    const poolCount = acct.covered_pools.length;

    const kind: QuotaLoginItem['kind'] = acct.has_central_account
      ? 'account'
      : machineCount === 0 && poolCount === 1
        ? 'pool'
        : machineCount === 1 && poolCount === 0
          ? 'machine'
          : 'group';

    const singlePool = kind === 'pool' && matchedPools.length === 1 ? matchedPools[0]! : null;
    const singleMachine = kind === 'machine' && machineCount === 1 ? acct.covered_machines[0]! : null;

    let displayTitle = acct.name;
    if (singlePool) {
      const customAlias = aliases[singlePool.id];
      const identity = singlePool.identity_mixed
        ? translate('acct.pool.identityMixed')
        : (singlePool.account_label?.trim() || null);
      displayTitle = customAlias ?? (identity ? `${singlePool.pool_name} · ${identity}` : singlePool.pool_name);
    }

    const poolTitles = matchedPools.map((p) => `${p.pool_name} (${p.signed_in_members}/${p.online_members})`);
    const coverageBadge = acct.has_central_account
      ? translate('acct.scope.allAndPools', { pools: poolCount })
      : machineCount > 0
        ? translate('acct.scope.machinesAndPools', { machines: machineCount, pools: poolCount })
        : translate('acct.scope.poolsCount', { count: poolCount });
    const coverageChip = !singlePool && poolCount > 0
      ? {
          label: coverageBadge,
          title: [...acct.covered_machines, ...poolTitles].join(' · ') || coverageBadge,
        }
      : undefined;

    const needsRelogin = acct.needs_relogin;
    const resting = !needsRelogin && (acct.resting || quotaUsedUp(acct.usage));
    const centralAccount = acct.has_central_account ? accountsById.get(acct.key) : undefined;

    return {
      id: acct.has_central_account ? acct.key : acct.refresh_login_id,
      key: acct.key,
      kind,
      name: displayTitle,
      executor: acct.executor,
      providerLabel: formatProviderName(acct.executor),
      machine: singleMachine,
      ...(machineCount > 1 ? { machines: acct.covered_machines } : {}),
      ...(coverageChip ? { coverageChip } : {}),
      ...(singlePool
        ? {
            pool: {
              id: singlePool.pool_id,
              name: singlePool.pool_name,
              memberCount: singlePool.member_count,
              onlineMembers: singlePool.online_members,
              signedInMembers: singlePool.signed_in_members,
              accountLabel: singlePool.account_label,
              identityMixed: singlePool.identity_mixed,
            },
          }
        : {}),
      canRoute: acct.can_route,
      status: centralAccount?.status ?? singlePool?.status,
      usage: acct.usage,
      telemetry: acct.telemetry,
      unavailable: acct.standing === 'unavailable',
      needsRelogin,
      resting,
      restUntil: acct.rest_until,
      tightestRemaining: resting && tightestRemaining === null ? 0 : tightestRemaining,
      fiveHour,
      sevenDay,
    };
  });
}

export function collectQuotaLogins(data: AccountsAndMachines | undefined): QuotaLoginItem[] {
  if (!data) return [];
  // When loaded via lightweight `/api/accounts` without `/api/machines`, project directly from
  // the backend SSOT `logical_accounts` so permanent machines and pools stay 100% accurate.
  if (Array.isArray(data.logical_accounts) && (!data.machines || data.machines.length === 0)) {
    return collectQuotaLoginsFromBackendSummary(data, data.logical_accounts);
  }
  const groupedUsage = resolveGroupedUsage(data);
  const resolved = resolveLogicalAccounts(data, { usageByAccount: groupedUsage });
  const aliases = data.login_aliases ?? {};

  return resolved.map((acct): QuotaLoginItem => {
    const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(acct.usage);
    const kind: QuotaLoginItem['kind'] = acct.uiKind === 'central'
      ? 'account'
      : acct.uiKind === 'pool'
        ? 'pool'
        : acct.uiKind === 'machine'
          ? 'machine'
          : 'group';

    const singlePool = acct.uiKind === 'pool' && acct.pools.length === 1 ? acct.pools[0]! : null;
    const singleMachine = acct.uiKind === 'machine' && acct.machines.length === 1 ? acct.machines[0]! : null;

    let displayTitle = acct.name;
    if (singlePool) {
      const customAlias = aliases[singlePool.id];
      const identity = singlePool.identity_mixed
        ? translate('acct.pool.identityMixed')
        : (singlePool.account_label?.trim() || null);
      displayTitle = customAlias ?? (identity ? `${singlePool.pool_name} · ${identity}` : singlePool.pool_name);
    } else if (singleMachine) {
      const customAlias = singleMachine.login.display_name || (singleMachine.login.id ? aliases[singleMachine.login.id] : undefined);
      const identity = singleMachine.login.account_label?.trim() || null;
      displayTitle = customAlias ?? identity ?? singleMachine.machine.id;
    }

    const machineNames = acct.machines.map((m) => m.machine.id);
    const poolTitles = acct.pools.map((p) => `${p.pool_name} (${p.signed_in_members}/${p.online_members})`);
    const coverageChip = !singlePool && acct.pools.length > 0
      ? {
          label: acct.coverageBadge,
          title: [...machineNames, ...poolTitles].join(' · ') || acct.coverageBadge,
        }
      : undefined;

    return {
      id: acct.centralAccount ? acct.centralAccount.id : acct.refreshLoginId,
      key: acct.key,
      kind,
      name: displayTitle,
      executor: acct.executor,
      providerLabel: acct.providerLabel,
      machine: singleMachine ? singleMachine.machine.id : null,
      ...(machineNames.length > 1 ? { machines: machineNames } : {}),
      ...(coverageChip ? { coverageChip } : {}),
      ...(singlePool
        ? {
            pool: {
              id: singlePool.pool_id,
              name: singlePool.pool_name,
              memberCount: singlePool.member_count,
              onlineMembers: singlePool.online_members,
              signedInMembers: singlePool.signed_in_members,
              accountLabel: singlePool.account_label,
              identityMixed: singlePool.identity_mixed,
            },
          }
        : {}),
      canRoute: acct.canRoute,
      status: acct.status,
      usage: acct.usage,
      telemetry: acct.telemetry,
      needsRelogin: acct.needsRelogin,
      resting: acct.resting,
      restUntil: acct.restUntil,
      tightestRemaining: acct.resting && tightestRemaining === null ? 0 : tightestRemaining,
      fiveHour,
      sevenDay,
    };
  });
}

export function standingBadgeOf(item: QuotaLoginItem): { label: string; tone: BadgeTone } {
  if (item.needsRelogin) return { label: translate('acct.quota.badgeRelogin'), tone: 'failed' };
  if (item.resting) return { label: translate('acct.quota.badgeResting'), tone: 'waiting' };
  if (item.unavailable) return { label: translate('w3a.chat.unavailableLogin'), tone: 'ended' };
  return { label: translate('acct.status.available'), tone: 'success' };
}

function barColorClass(remaining: number): string {
  const tone = quotaSeverityTone(remaining);
  if (tone === 'failed') return 'bg-failed';
  if (tone === 'waiting') return 'bg-waiting';
  return 'bg-success';
}

function WindowBar({ label, figure }: { label: string; figure: UsageFigure }) {
  const { t } = useI18n();
  const rem = remainingPct(figure.used);
  const countdown = formatResetCountdown(figure.resets_at);
  const exactReset = figure.resets_at ? t('acct.quota.resetsAt', { time: formatTime(figure.resets_at) }) : undefined;
  return (
    <div className="grid gap-0.5">
      <div className="flex items-center justify-between gap-2 text-2xs leading-4">
        <span className="font-mono text-muted-foreground">{label}</span>
        <span className="flex items-center gap-1.5 tabular-nums">
          <span className={cn('font-medium', rem <= 10 ? 'text-destructive' : rem <= 20 ? 'text-waiting-foreground' : 'text-foreground')}>
            {t('acct.quota.remainingPct', { pct: rem })}
          </span>
          {countdown ? (
            <span className="text-faint" title={exactReset}>
              · {countdown}
            </span>
          ) : null}
        </span>
      </div>
      <span aria-hidden="true" className="block h-1 overflow-hidden rounded-full bg-muted">
        <span
          className={cn('block h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none', barColorClass(rem))}
          style={{ width: `${rem}%` }}
        />
      </span>
    </div>
  );
}

export function QuotaMiniBars({
  item,
  compact = false,
  compactTelemetry = false,
}: {
  item: QuotaLoginItem;
  compact?: boolean;
  compactTelemetry?: boolean;
}) {
  const { t } = useI18n();
  const windows: { label: string; figure: UsageFigure }[] = [];
  const special = item.usage
    .map((figure) => ({ figure, parsed: formatSpecialQuotaLabel(figure.window) }))
    .filter((entry): entry is { figure: UsageFigure; parsed: NonNullable<ReturnType<typeof formatSpecialQuotaLabel>> } => entry.parsed !== null);

  if (item.fiveHour) windows.push({ label: '5h', figure: item.fiveHour });
  if (item.sevenDay) windows.push({ label: '7d', figure: item.sevenDay });
  if (windows.length === 0 && special.length === 0 && item.usage.length > 0) {
    windows.push({ label: item.usage[0]!.window, figure: item.usage[0]! });
  }

  const fullTelemetryLine = (() => {
    const tel = item.telemetry;
    if (!tel) return null;
    const week = tel.week_tokens ?? tel.day_tokens;
    const total = tel.total_tokens ?? week;
    if (tel.day_tokens > 0 || tel.day_runs > 0) {
      const base = t('acct.quota.tel5h24h', {
        tokens5h: formatCompactTokens(tel.five_hour_tokens),
        runs5h: tel.five_hour_runs,
        tokens24h: formatCompactTokens(tel.day_tokens),
      });
      return week > tel.day_tokens ? t('acct.quota.telWith7d', { base, tokens7d: formatCompactTokens(week) }) : base;
    }
    if (week > 0) return t('acct.quota.tel7d', { tokens: formatCompactTokens(week), runs: tel.week_runs ?? 0 });
    if (total > 0) return t('acct.quota.telTotal', { tokens: formatCompactTokens(total), runs: tel.total_runs ?? 0 });
    return null;
  })();

  const compactTelemetryLine = (() => {
    const tel = item.telemetry;
    if (!tel) return null;
    const week = tel.week_tokens ?? tel.day_tokens;
    if (tel.day_tokens > 0 || tel.day_runs > 0) {
      return t('acct.quota.telCompact24h', { tokens: formatCompactTokens(tel.day_tokens), runs: tel.day_runs });
    }
    if (tel.five_hour_tokens > 0 || tel.five_hour_runs > 0) {
      return t('acct.quota.telCompact5h', { tokens: formatCompactTokens(tel.five_hour_tokens), runs: tel.five_hour_runs });
    }
    if (week > 0) {
      return t('acct.quota.telCompact7d', { tokens: formatCompactTokens(week), runs: tel.week_runs ?? 0 });
    }
    return fullTelemetryLine;
  })();

  const shownTelemetry = compactTelemetry ? compactTelemetryLine : fullTelemetryLine;

  if (windows.length === 0 && special.length === 0) {
    const restCountdown = item.restUntil ? formatResetCountdown(item.restUntil) : null;
    return (
      <div className="grid min-w-0 gap-0.5">
        {item.restUntil ? (
          <p className="truncate text-2xs text-waiting-foreground tabular-nums">
            {t('acct.quota.restingUntil', { time: formatTime(item.restUntil) })}
            {restCountdown ? t('acct.paren', { text: restCountdown }) : ''}
          </p>
        ) : null}
        {!compactTelemetry && item.machines && item.machines.length > 0 ? (
          <p className="truncate font-mono text-2xs text-faint" title={item.machines.join(' · ')}>
            {item.machines.join(' · ')}
          </p>
        ) : null}
        {shownTelemetry ? (
          <p
            className="truncate font-mono text-2xs text-muted-foreground tabular-nums"
            title={fullTelemetryLine ?? undefined}
          >
            {shownTelemetry}
          </p>
        ) : (
          <p className="text-2xs text-faint">{t('w3a.chat.unknownQuota')} · {t('acct.quota.noTelemetry')}</p>
        )}
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-1.5">
      {special.map(({ figure, parsed }) => (
        <div key={figure.window} className="grid min-w-0 gap-0.5">
          <div className="flex min-w-0 items-center justify-between gap-2 text-2xs leading-4">
            <span className="min-w-0 truncate font-mono text-muted-foreground" title={parsed.label}>{parsed.label}</span>
            <span className="flex-none whitespace-nowrap font-mono font-medium text-foreground tabular-nums">{parsed.value}</span>
          </div>
          {!parsed.isUnlimited ? (
            <span aria-hidden="true" className="block h-1 overflow-hidden rounded-full bg-muted">
              <span
                className={cn('block h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none', barColorClass(remainingPct(figure.used)))}
                style={{ width: `${remainingPct(figure.used)}%` }}
              />
            </span>
          ) : null}
        </div>
      ))}
      {windows.length > 0 ? (
        <div className={cn('grid min-w-0 gap-1.5', compact && windows.length > 1 && 'grid-cols-2 gap-2.5')}>
          {windows.map(({ label, figure }) => (
            <WindowBar key={figure.window} label={label} figure={figure} />
          ))}
        </div>
      ) : null}
      {shownTelemetry ? (
        <p
          className="truncate font-mono text-2xs text-faint tabular-nums"
          title={fullTelemetryLine ?? undefined}
        >
          {shownTelemetry}
        </p>
      ) : null}
    </div>
  );
}

const SHORT_WINDOW_ALERT_PCT = QUOTA_LOW_PCT;

export function selectPillQuota(item: QuotaLoginItem): { remaining: number; windowTag: '5h' | '7d' | null } | null {
  const rem7d = item.sevenDay ? remainingPct(item.sevenDay.used) : null;
  const rem5h = item.fiveHour ? remainingPct(item.fiveHour.used) : null;

  if (rem7d !== null && rem5h !== null) {
    if (rem5h <= SHORT_WINDOW_ALERT_PCT && rem5h < rem7d) {
      return { remaining: rem5h, windowTag: '5h' };
    }
    return { remaining: rem7d, windowTag: '7d' };
  }
  if (rem7d !== null) return { remaining: rem7d, windowTag: '7d' };
  if (rem5h !== null) return { remaining: rem5h, windowTag: '5h' };
  if (item.tightestRemaining !== null) return { remaining: item.tightestRemaining, windowTag: null };
  return null;
}

export function AccountQuotaPopover({ className, container, onNavigate, compact = false }: { compact?: boolean; className?: string; container?: HTMLElement | null; onNavigate?: () => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  // Keep this observer active even while the popover is closed so SSE `changed` invalidations
  // always refresh sidebar quota/resting status across every route — using lightweight
  // `accountsOnlyQuery` so chrome never polls `/api/machines` when backend SSOT is present.
  const { data, error, isPending } = useQuery({
    ...accountsOnlyQuery,
    retry: false,
    refetchInterval: open ? accountsOnlyQuery.refetchInterval : false,
  });
  const [refreshing, setRefreshing] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const inflightRef = useRef(new Set<string>());

  const logins = useMemo(() => collectQuotaLogins(data), [data, locale]);

  const summary = useMemo(() => {
    const byProvider = new Map<string, { label: string; remaining: number; windowTag: '5h' | '7d' | null; count: number; seenGroups: Set<string> }>();
    const groupOfId = new Map<string, string>();
    (data?.login_groups ?? []).forEach((group, idx) => {
      for (const id of group) groupOfId.set(id, `lg:${idx}`);
    });
    let hasCritical = false;
    let hasLow = false;

    for (const item of logins) {
      const pill = selectPillQuota(item);
      if (item.needsRelogin || item.resting || item.tightestRemaining === 0) {
        hasCritical = true;
      } else if (pill !== null && pill.remaining <= SHORT_WINDOW_ALERT_PCT) {
        hasLow = true;
      }

      if (pill !== null) {
        const key = item.executor.toLowerCase();
        const groupId = groupOfId.get(item.id) ?? item.key;
        const prev = byProvider.get(key);
        if (!prev) {
          byProvider.set(key, { label: item.providerLabel, remaining: pill.remaining, windowTag: pill.windowTag, count: 1, seenGroups: new Set([groupId]) });
        } else {
          if (!prev.seenGroups.has(groupId)) {
            prev.seenGroups.add(groupId);
            prev.count += 1;
          }
          if (pill.remaining < prev.remaining) {
            prev.remaining = pill.remaining;
            prev.windowTag = pill.windowTag;
          }
        }
      }
    }

    const providers = [...byProvider.values()];
    const formatEntry = (p: { label: string; remaining: number; windowTag: '5h' | '7d' | null; count: number }): string => {
      const head = p.count > 1 ? `${p.label}(${p.count})` : p.label;
      return p.windowTag ? `${head} ${p.windowTag} ${p.remaining}%` : `${head} ${p.remaining}%`;
    };
    const text = providers.length > 0
      ? providers.slice(0, 2).map(formatEntry).join(' · ')
        + (providers.length > 2 ? ` +${providers.length - 2}` : '')
      : t('acct.quota.accountsCount', { count: logins.length });

    return { text, hasCritical, hasLow };
  }, [logins, data?.login_groups, t]);

  const triggerText = error ? t('w2.loadError') : isPending ? t('common.loading') : summary.text;
  const closeForNavigation = () => { setOpen(false); onNavigate?.(); };

  async function refreshAccount(item?: QuotaLoginItem): Promise<void> {
    const key = item?.key ?? 'all';
    if (inflightRef.current.has(key)) return;
    inflightRef.current.add(key);
    setRefreshing((prev) => ({ ...prev, [key]: true }));
    setErrors(({ [key]: _gone, ...rest }) => rest);
    try {
      // Every logical account kind (centralized account, permanent machine, group, or pool)
      // refreshes its quota via the single canonical `/api/quota/refresh` endpoint.
      await post('/api/quota/refresh', item ? { login_id: item.id } : { all: true });
      await Promise.all([
        client.invalidateQueries({ queryKey: accountsOnlyQuery.queryKey }),
        client.invalidateQueries({ queryKey: accountsQuery.queryKey }),
      ]);
    } catch (failure) {
      setErrors((prev) => ({ ...prev, [key]: messageOf(failure) }));
    } finally {
      inflightRef.current.delete(key);
      setRefreshing(({ [key]: _done, ...rest }) => rest);
    }
  }

  const dotTone = summary.hasCritical ? 'failed' : summary.hasLow ? 'waiting' : 'success';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="account-quota-trigger"
          aria-label={t('acct.quota.triggerAria', { summary: triggerText })}
          className={cn(
            'flex min-h-7 w-full grayscale items-center gap-2 rounded-md border px-2 py-1 text-left text-xs transition-colors duration-100 focus-visible:-outline-offset-2',
            summary.hasCritical
              ? 'border-failed-border/80 bg-failed-soft/65 text-foreground hover:bg-failed-soft'
              : summary.hasLow
                ? 'border-waiting-border bg-waiting-soft/75 text-waiting-foreground hover:bg-waiting-soft'
                : 'border-border/80 bg-raised/75 text-muted-foreground hover:bg-hover hover:text-foreground',
            compact && 'size-7 w-7 flex-none justify-center border-0 bg-transparent p-0',
            className,
          )}
        >
          {compact ? <Gauge aria-hidden="true" className="size-4" /> : <>
          <Dot tone={dotTone} pulse={false} className="size-1.5" />
          <span className="min-w-0 flex-1 truncate font-medium tabular-nums">{triggerText}</span>
          <ChevronUp
            aria-hidden="true"
            className={cn('size-3 flex-none text-faint transition-transform duration-150 motion-reduce:transition-none', open && 'rotate-180')}
          />
          </>}
        </button>
      </PopoverTrigger>
      <PopoverContent
        container={container}
        side={compact ? "bottom" : "top"}
        align="start"
        sideOffset={8}
        aria-label={t('acct.quota.popoverTitle')}
        className="w-[340px] max-w-[calc(100vw-1.5rem)] overflow-hidden p-0 grayscale"
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="text-xs font-semibold text-foreground">{t('acct.quota.popoverTitle')}</span>
          <span className="rounded-full bg-hover px-1.5 text-2xs leading-4 text-muted-foreground tabular-nums">
            {logins.length}
          </span>
        </div>

        {error && <p role="status" className="px-3 py-2 text-xs">{messageOf(error)}</p>}
        <div className="max-h-[340px] divide-y divide-border/70 overflow-x-hidden overflow-y-auto overscroll-contain">
          {logins.map((item) => {
            const standing = standingBadgeOf(item);
            const busy = Boolean(refreshing[item.key]);
            const rowError = errors[item.key];
            const restCountdown = formatResetCountdown(item.restUntil);
            const isAlert = item.needsRelogin || item.resting || item.unavailable;
            const showProviderTag = !titleMentionsProvider(item.name, item.providerLabel, item.executor);
            const machineChip = item.coverageChip
              ? item.coverageChip
              : item.pool
                ? {
                    label: t('acct.pool.popoverChip', { signedIn: item.pool.signedInMembers, online: item.pool.onlineMembers }),
                    title: t('acct.pool.readyDetail', { signedIn: item.pool.signedInMembers, online: item.pool.onlineMembers, total: item.pool.memberCount }),
                  }
                : item.machines && item.machines.length > 1
                  ? { label: t('acct.quota.machinesChip', { count: item.machines.length }), title: item.machines.join(' · ') }
                  : item.machine && item.machine !== item.name
                    ? { label: item.machine, title: item.machine }
                    : null;
            return (
              <div key={item.key} className="grid min-w-0 gap-1.5 px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Dot
                    tone={item.needsRelogin ? 'failed' : item.resting ? 'waiting' : item.unavailable ? 'ended' : 'success'}
                    pulse={false}
                    title={standing.label}
                    className="size-1.5"
                  />
                  <Link to={`/compute?tab=accounts&account=${encodeURIComponent(item.id)}`} onClick={closeForNavigation} className="min-w-0 flex-1 truncate text-xs font-medium text-foreground hover:underline" title={item.name}>
                    {item.name}
                  </Link>
                  {showProviderTag ? (
                    <Mono className="flex-none rounded bg-hover px-1 py-px text-2xs text-muted-foreground">
                      {item.providerLabel}
                    </Mono>
                  ) : null}
                  {machineChip ? (
                    <span
                      className="max-w-[84px] flex-none truncate rounded bg-muted px-1 py-px font-mono text-2xs text-muted-foreground tabular-nums"
                      title={machineChip.title}
                    >
                      {machineChip.label}
                    </span>
                  ) : null}
                  {isAlert ? (
                    <Badge tone={standing.tone} className="min-h-4 flex-none px-1.5 py-0 text-2xs leading-4">
                      {standing.label}
                    </Badge>
                  ) : null}
                  <button
                    type="button"
                    aria-label={t('acct.quota.refreshAria', { name: item.name })}
                    title={t('acct.quota.refreshTitle')}
                    disabled={busy || refreshing.all}
                    onClick={() => void refreshAccount(item)}
                    className="inline-flex size-6 flex-none items-center justify-center rounded-sm text-faint transition-colors hover:bg-hover hover:text-foreground disabled:opacity-50"
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className={cn('size-3', busy && 'animate-spin motion-reduce:animate-none')}
                    />
                  </button>
                </div>

                {item.resting && item.restUntil && (item.fiveHour || item.sevenDay) ? (
                  <p className="truncate text-2xs text-waiting-foreground tabular-nums">
                    {t('acct.quota.restingUntil', { time: formatTime(item.restUntil) })}
                    {restCountdown ? t('acct.paren', { text: restCountdown }) : ''}
                  </p>
                ) : null}

                <QuotaMiniBars item={item} compactTelemetry />

                {rowError ? (
                  <p role="alert" className="text-2xs text-destructive wrap-anywhere">
                    {rowError}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>

        {errors.all && <p role="alert" className="px-3 text-xs">{errors.all}</p>}
        <div className="flex items-center justify-between border-t border-border bg-muted/40 px-3 py-2">
          <button type="button" disabled={isPending || logins.length === 0 || Object.keys(refreshing).length > 0} onClick={() => void refreshAccount()} className="text-xs font-medium disabled:opacity-50">
            {t('v1b3.compute.refreshAllBtn')}
          </button>
          <Link
            to="/compute?tab=accounts"
            onClick={closeForNavigation}
            className="text-xs font-medium text-link no-underline hover:underline"
          >
            {t('acct.quota.manageAll')}
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
