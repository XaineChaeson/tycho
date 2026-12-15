import './account-quota-popover.css';
// Compact multi-account quota chip for the Shell footer, with an upward popover showing
// per-account status, 5h/7d remaining bars, reset countdowns, and 1-click refresh.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronUp, Gauge, RefreshCw } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { t as translate } from '@shared/i18n.ts';
import { quotaUsedUp, remainingPercent, type LoginStatus } from '@shared/labels.ts';
import { QUOTA_LOW_PCT, quotaSeverityTone, type LogicalAccountSummary } from '@shared/logical-accounts.ts';
import { formatTime } from '@shared/time.ts';
import { latestQuota } from '@shared/usage.ts';
import { Dot, type Tone } from '@/components/bits';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/menu';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useComputeCopy } from '@/v1/compute/copy';
import { effectiveSlots, findWindow, providerLabelOf, resolveLogicalAccounts, slotOf } from '@/lib/logical-accounts';
import { accountsOnlyQuery, accountsQuery, fetchRawMachines, PAGE } from '@/lib/queries';
import type { AccountsAndMachines, LoginTelemetry, PoolLoginView } from '@/lib/types';
import { quotaQuery } from '@/v1/queries';
import type { QuotaLogin } from '@shared/usage.ts';
import { cn } from '@/lib/utils';

type UsageFigure = LoginStatus['usage'][number];

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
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

interface QuotaLoginItem {
  id: string;
  key: string;
  name: string;
  executor: string;
  providerLabel: string;
  slotKey: string;
  fallbackSlotKeys: string[];
  memberLoginIds: string[];
  scope: string;
  gateway: string | null;
  usage: readonly UsageFigure[];
  telemetry: LoginTelemetry | null;
  identityVerified: boolean;
  identityMixed: boolean;
  unavailable?: boolean;
  needsRelogin: boolean;
  resting: boolean;
  restUntil: string | null;
  tightestRemaining: number | null;
  fiveHour: UsageFigure | null;
  sevenDay: UsageFigure | null;
}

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
  const fiveHour = findWindow(usage, '5h');
  const sevenDay = findWindow(usage, '7d');

  const general = usage.filter((figure) => figure.window === 'five_hour' || figure.window === 'seven_day');
  const pool = general.length > 0 ? general : usage.filter((figure) => !isNonPercentBalanceWindow(figure.window));
  if (pool.length === 0) return { fiveHour, sevenDay, tightestRemaining: null };

  let tightest = 100;
  for (const figure of pool) {
    const rem = remainingPercent(figure.used);
    if (rem < tightest) tightest = rem;
  }
  return { fiveHour, sevenDay, tightestRemaining: tightest };
}

function gatewayLabel(route: string | null, usage: readonly UsageFigure[]): string | null {
  const named = usage.find(w => /^gateway_(?:unlimited|budget):[^:$]+:/.test(w.window));
  if (named) return formatSpecialQuotaLabel(named.window)?.label ?? null;
  return route && !['official', 'deepseek-official'].includes(route.toLowerCase())
    ? translate('acct.quota.gatewayNamed', { name: route }) : null;
}

function collectQuotaLoginsFromBackendSummary(
  data: AccountsAndMachines,
  summaries: readonly LogicalAccountSummary[],
): QuotaLoginItem[] {
  const aliases = data.login_aliases ?? {};
  const poolLogins = data.pool_logins ?? [];
  const slotMultiplicity = new Map<string, number>();
  for (const account of summaries) {
    slotMultiplicity.set(account.slot_key, (slotMultiplicity.get(account.slot_key) ?? 0) + 1);
  }

  return summaries.map((acct): QuotaLoginItem => {
    const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(acct.usage);
    const matchedPools = acct.covered_pools
      .map((poolId) => poolLogins.find((pl) => pl.pool_id === poolId && pl.executor === acct.executor))
      .filter((pl): pl is PoolLoginView => pl !== undefined);
    const machineCount = acct.covered_machines.length;
    const poolCount = acct.covered_pools.length;

    const singlePool = !acct.has_central_account && !machineCount && poolCount === 1 ? matchedPools[0] : null;
    const singleMachine = !acct.has_central_account && machineCount === 1 && !poolCount ? acct.covered_machines[0] : null;

    let displayTitle = acct.name;
    if (singlePool) {
      const customAlias = aliases[singlePool.id];
      const identity = singlePool.identity_mixed
        ? translate('acct.pool.identityMixed')
        : (singlePool.account_label?.trim() || null);
      displayTitle = customAlias ?? (identity ? `${singlePool.pool_name} · ${identity}` : singlePool.pool_name);
    }

    const scope = singlePool
      ? translate('acct.pool.popoverChip', { signedIn: singlePool.signed_in_members, online: singlePool.online_members })
      : acct.has_central_account
        ? poolCount ? translate('acct.scope.allAndPools', { pools: poolCount }) : translate('acct.scope.allMachines')
        : poolCount ? translate('acct.scope.machinesAndPools', { machines: machineCount, pools: poolCount })
          : singleMachine ?? translate('acct.quota.machinesChip', { count: machineCount });

    // Separate subscriptions on the same gateway inherit the broad route until individually placed.
    const splitSlot = slotMultiplicity.get(acct.slot_key)! > 1 && !acct.has_central_account;
    const needsRelogin = acct.needs_relogin;
    const resting = !needsRelogin && (acct.resting || quotaUsedUp(acct.usage));

    return {
      id: acct.has_central_account ? acct.key : acct.refresh_login_id,
      key: acct.key,
      name: displayTitle,
      executor: acct.executor,
      providerLabel: providerLabelOf(acct.executor),
      slotKey: splitSlot ? acct.key : acct.slot_key,
      memberLoginIds: acct.member_login_ids,
      fallbackSlotKeys: splitSlot ? [acct.slot_key, ...acct.fallback_slot_keys] : acct.fallback_slot_keys,
      scope,
      gateway: gatewayLabel(acct.route, acct.usage),
      usage: acct.usage,
      telemetry: acct.telemetry,
      identityVerified: acct.identity_verified ?? acct.member_login_ids.length > 1,
      identityMixed: acct.identity_mixed,
      unavailable: acct.standing === 'unavailable',
      needsRelogin,
      resting,
      restUntil: acct.rest_until,
      tightestRemaining,
      fiveHour,
      sevenDay,
    };
  });
}

export function collectQuotaLogins(data: AccountsAndMachines | undefined): QuotaLoginItem[] {
  if (!data) return [];
  // The shared cache may also hold machines. Their arrival must not regroup the server’s account rows.
  if (Array.isArray(data.logical_accounts)) {
    return collectQuotaLoginsFromBackendSummary(data, data.logical_accounts);
  }
  const groupedUsage = resolveGroupedUsage(data);
  const resolved = resolveLogicalAccounts(data, { usageByAccount: groupedUsage });
  const aliases = data.login_aliases ?? {};

  return resolved.map((acct): QuotaLoginItem => {
    const { fiveHour, sevenDay, tightestRemaining } = summarizeWindows(acct.usage);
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

    const scope = singlePool
      ? translate('acct.pool.popoverChip', { signedIn: singlePool.signed_in_members, online: singlePool.online_members })
      : singleMachine?.machine.id ?? (acct.machines.length && !acct.centralAccount && !acct.pools.length
        ? translate('acct.quota.machinesChip', { count: acct.machines.length }) : acct.coverageBadge);

    return {
      id: acct.centralAccount ? acct.centralAccount.id : acct.refreshLoginId,
      key: acct.key,
      name: displayTitle,
      executor: acct.executor,
      providerLabel: acct.providerLabel,
      slotKey: acct.slotKey,
      memberLoginIds: acct.memberLoginIds,
      fallbackSlotKeys: acct.fallbackSlotKeys,
      scope,
      gateway: gatewayLabel(acct.route, acct.usage),
      usage: acct.usage,
      telemetry: acct.telemetry,
      identityVerified: acct.identityVerified,
      identityMixed: acct.identityMixed,
      needsRelogin: acct.needsRelogin,
      resting: acct.resting,
      restUntil: acct.restUntil,
      tightestRemaining,
      fiveHour,
      sevenDay,
    };
  });
}

function standingBadgeOf(item: QuotaLoginItem): { label: string; tone: Tone } {
  if (item.needsRelogin) return { label: translate('acct.quota.badgeRelogin'), tone: 'failed' };
  if (item.resting) return { label: translate(item.restUntil ? 'acct.status.resting' : 'acct.usage.quotaExhausted'), tone: 'waiting' };
  if (item.unavailable) return { label: translate('w3a.chat.unavailableLogin'), tone: 'ended' };
  return { label: translate('acct.status.available'), tone: 'success' };
}

function barColorClass(remaining: number): string {
  const tone = quotaSeverityTone(remaining);
  if (tone === 'failed') return 'bg-[var(--state-danger)]';
  if (tone === 'waiting') return 'bg-[var(--state-warn)]';
  return 'bg-[var(--state-ok)]';
}

function QuotaReading({ text }: { text: string }) {
  return text.split(/([$¥€£]?\d+(?:[.,]\d+)*(?:[%kMhdm])?)/g).map((part, i) =>
    i % 2 ? <span key={i} className="tabular-nums">{part}</span> : part);
}

function WindowBar({ label, figure }: { label: string; figure: UsageFigure }) {
  const { t } = useI18n();
  const rem = remainingPercent(figure.used);
  const tone = quotaSeverityTone(rem);
  const countdown = formatResetCountdown(figure.resets_at);
  return (
    <div className="quota-window">
      <span>{label}</span>
      <span aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-muted">
        <span className={cn('block h-full rounded-full', barColorClass(rem))} style={{ width: rem + '%' }} />
      </span>
      <span className={cn('font-medium', tone === 'failed' ? 'text-failed-foreground' : tone === 'waiting' ? 'text-waiting-foreground' : 'text-success-foreground')}>
        <QuotaReading text={t('acct.quota.remainingPct', { pct: rem })} />
      </span>
      {countdown && <span className="tabular-nums">{countdown}</span>}
    </div>
  );
}

function QuotaMiniBars({ item }: { item: QuotaLoginItem }) {
  const { t } = useI18n();
  const windows = [];
  if (item.fiveHour) windows.push({ label: '5h', figure: item.fiveHour });
  if (item.sevenDay) windows.push({ label: '7d', figure: item.sevenDay });
  const special = item.usage.flatMap(figure => {
    const parsed = formatSpecialQuotaLabel(figure.window);
    return parsed ? [{ figure, parsed }] : [];
  });
  if (!windows.length && !special.length && item.usage[0]) {
    windows.push({ label: item.usage[0].window, figure: item.usage[0] });
  }
  const tel = item.telemetry;
  const telemetry = tel && [
    { key: 'acct.quota.telCompact24h', tokens: tel.day_tokens, runs: tel.day_runs },
    { key: 'acct.quota.telCompact5h', tokens: tel.five_hour_tokens, runs: tel.five_hour_runs },
    { key: 'acct.quota.telCompact7d', tokens: tel.week_tokens ?? 0, runs: tel.week_runs ?? 0 },
    { key: 'acct.quota.telTotal', tokens: tel.total_tokens ?? 0, runs: tel.total_runs ?? 0 },
  ].find(period => period.tokens > 0 || period.runs > 0);
  return <>
    {windows.map(({label, figure}) => <WindowBar key={figure.window} label={label} figure={figure} />)}
    {special.map(({figure, parsed}) => <div key={figure.window}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        {parsed.label !== item.gateway && <span>{parsed.label}</span>}
        <span className="font-medium text-foreground"><QuotaReading text={parsed.value} /></span>
      </div>
      {!parsed.isUnlimited && <div aria-hidden="true" className="mt-1 h-1 rounded-full bg-muted">
        <div className={cn('h-full rounded-full', barColorClass(remainingPercent(figure.used)))} style={{ width: remainingPercent(figure.used) + '%' }} />
      </div>}
    </div>)}
    {item.restUntil && <p>{t('acct.quota.restingUntil', { time: formatTime(item.restUntil) })}</p>}
    {telemetry ? <p><QuotaReading text={t(telemetry.key, { tokens: formatCompactTokens(telemetry.tokens), runs: telemetry.runs })} /></p>
      : !windows.length && !special.length && <p>{t('w3a.chat.unknownQuota')} · {t('acct.quota.noTelemetry')}</p>}
  </>;
}

// Quota rows can already include several logins. Only apply a grouped count when
// all of its aliases belong to the same logical account.
function liveRuns(ids: string[], counts: Map<string, number>, groups?: readonly QuotaLogin[]): number | null {
  if (ids.every(id => counts.has(id))) return ids.reduce((sum, id) => sum + counts.get(id)!, 0);
  const missing = new Set(ids);
  let total = 0;
  for (const group of groups ?? []) {
    const members = [group.login_id, ...(group.aliases ?? []).map(a => a.login_id)];
    if (!members.every(id => missing.has(id))) continue;
    total += group.status.active_runs;
    for (const id of members) missing.delete(id);
  }
  for (const id of missing) {
    const count = counts.get(id);
    if (count === undefined) return null;
    total += count;
  }
  return total;
}

function selectPillQuota(item: QuotaLoginItem): { remaining: number; windowTag: '5h' | '7d' | null } | null {
  const rem7d = item.sevenDay ? remainingPercent(item.sevenDay.used) : null;
  const rem5h = item.fiveHour ? remainingPercent(item.fiveHour.used) : null;

  if (rem7d !== null && rem5h !== null) {
    if (rem5h <= QUOTA_LOW_PCT && rem5h < rem7d) {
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
  const copy = useComputeCopy();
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

  const counts = useMemo(() => {
    const byId = new Map<string, number>();
    const members = [...(data?.accounts ?? []), ...(data?.pool_logins ?? []),
      ...(data?.machines ?? []).flatMap(m => m.logins ?? [])];
    for (const m of members) if (m.id && m.status) byId.set(m.id, m.status.active_runs);
    return byId;
  }, [data]);
  const needsCounts = open && logins.some(item => item.memberLoginIds.some(id => !counts.has(id)));
  const quota = useQuery({ ...quotaQuery, enabled: needsCounts, retry: false });
  const partialGroups = needsCounts && (quota.isError || (quota.isSuccess && logins.some(item =>
    liveRuns(item.memberLoginIds, counts, quota.data.logins) === null)));
  const fallback = useQuery({
    queryKey: [PAGE, 'quota-member-counts'], queryFn: fetchRawMachines, enabled: partialGroups,
    refetchInterval: accountsOnlyQuery.refetchInterval, retry: false,
  });
  const memberCounts = new Map(counts);
  if (partialGroups) for (const machine of fallback.data?.machines ?? []) {
    for (const login of machine.logins ?? []) {
      if (login.id && login.status) memberCounts.set(login.id, login.status.active_runs);
    }
  }
  const standard = effectiveSlots(logins, data, 'standard');
  const light = effectiveSlots(logins, data, 'light');

  const summary = useMemo(() => {
    type Provider = { label: string; quota: ReturnType<typeof selectPillQuota>; coolingWithoutReading: boolean; groups: Set<string> };
    const byProvider = new Map<string, Provider>();
    let hasCritical = false;
    let hasLow = false;

    for (const item of logins) {
      const pill = selectPillQuota(item);
      const severity = pill && quotaSeverityTone(pill.remaining);
      if (item.needsRelogin || severity === 'failed') {
        hasCritical = true;
      } else if (item.resting || severity === 'waiting') {
        hasLow = true;
      }

      if (!pill && !item.resting) continue;
      const key = item.executor.toLowerCase();
      const provider = byProvider.get(key) ?? {
        label: item.providerLabel, quota: null, coolingWithoutReading: false, groups: new Set<string>(),
      };
      provider.groups.add(item.key);
      if (pill && (!provider.quota || pill.remaining < provider.quota.remaining)) provider.quota = pill;
      if (!pill && item.resting) provider.coolingWithoutReading = true;
      byProvider.set(key, provider);
    }

    const providers = [...byProvider.values()];
    const formatEntry = (p: Provider): string => {
      const head = p.groups.size > 1 ? `${p.label}(${p.groups.size})` : p.label;
      return [head, p.quota?.windowTag, p.quota && `${p.quota.remaining}%`,
        p.coolingWithoutReading && t('acct.quota.badgeResting')].filter(Boolean).join(' ');
    };
    const text = providers.length > 0
      ? providers.slice(0, 2).map(formatEntry).join(' · ')
        + (providers.length > 2 ? ` +${providers.length - 2}` : '')
      : t('acct.quota.accountsCount', { count: logins.length });

    return { text, hasCritical, hasLow };
  }, [logins, t]);

  const pending = logins.filter(item => !item.identityVerified).length;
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
        client.invalidateQueries({ queryKey: quotaQuery.queryKey }),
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
            'flex min-h-7 w-full items-center gap-2 rounded-md border px-2 py-1 text-left text-xs transition-colors duration-100 focus-visible:-outline-offset-2',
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
        collisionPadding={8}
        className="quota-popover flex w-[400px] max-w-[calc(100vw-16px)] flex-col overflow-hidden p-0 font-sans"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 border-b border-border px-3 py-2 text-xs leading-[1.35]">
          <span className="font-semibold text-foreground">{t('acct.quota.popoverTitle')}</span>
          <span className="text-muted-foreground tabular-nums">
            {copy('compute.workspace.accounts', { n: logins.length - pending })}
            {pending > 0 && <> · {copy('compute.workspace.unknown', { n: pending })}</>}
          </span>
        </div>

        {error && <p role="status" className="px-3 py-2 text-xs">{messageOf(error)}</p>}
        <div className="min-h-0 divide-y divide-border overflow-y-auto overscroll-contain" data-slot="quota-list">
          {logins.map((item) => {
            const standing = standingBadgeOf(item);
            const busy = Boolean(refreshing[item.key]);
            const rowError = errors[item.key];
            const runs = liveRuns(item.memberLoginIds, memberCounts, needsCounts ? quota.data?.logins : undefined);
            const role = (tier: typeof standard) => {
              const slot = slotOf(tier, item.slotKey);
              return slot === 'off' ? t('v1.dispatch.slotOff') : slot.toUpperCase();
            };
            const std = role(standard);
            const lite = role(light);
            return (
              <div key={item.key} className="quota-account grid min-w-0 gap-0.5 px-3.5 py-1.5 text-xs text-muted-foreground">
                <div className="quota-heading">
                  <span role="img" aria-label={standing.label} className="inline-flex">
                    <Dot tone={standing.tone} pulse={false} className="size-1.5" />
                  </span>
                  <Link to={`/compute?tab=accounts&account=${encodeURIComponent(item.id)}`} state={{ inspectQuotaAccount: item.id }}
                    onClick={closeForNavigation} className="quota-name min-w-0 rounded-sm text-sm font-semibold text-foreground">
                    {item.name}
                  </Link>
                  <span className="justify-self-start whitespace-nowrap rounded bg-muted px-1.5 font-medium" data-slot="quota-provider">{item.providerLabel}</span>
                  <span className="grid justify-items-end whitespace-nowrap font-medium text-muted-foreground">
                    {std === lite ? std : <>
                      <span>{t('acct.quota.standardSlot', { slot: std })}</span>
                      <span>{t('acct.quota.lightSlot', { slot: lite })}</span>
                    </>}
                  </span>
                  <button type="button" aria-label={t('acct.quota.refreshAria', { name: item.name })}
                    disabled={busy || refreshing.all} onClick={() => void refreshAccount(item)}
                    className="quota-refresh grid size-6 shrink-0 place-items-center rounded hover:bg-hover hover:text-foreground disabled:opacity-50">
                    <RefreshCw aria-hidden="true" className={cn('size-3.5', busy && 'animate-spin motion-reduce:animate-none')} />
                  </button>
                </div>
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span>{[item.gateway, item.scope].filter(Boolean).join(' · ')}</span>
                  {!item.identityVerified && <span>{copy(item.identityMixed ? 'compute.workspace.mixed' : 'compute.workspace.pending')}</span>}
                  {runs === null && (quota.isError || fallback.isError) && <span>{t('acct.quota.runsUnknown')}</span>}
                  {runs !== null && runs > 0 && <span className="font-medium text-running-foreground"><QuotaReading text={t('acct.usage.runningRounds', { count: runs })} /></span>}
                  {(item.needsRelogin || item.resting || item.unavailable) && <span className="font-medium text-foreground">{standing.label}</span>}
                </div>
                <QuotaMiniBars item={item} />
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
        <div className="quota-actions flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-t border-border bg-muted/40 px-3 py-1.5">
          <button type="button" disabled={isPending || logins.length === 0 || Object.keys(refreshing).length > 0} onClick={() => void refreshAccount()} className="text-xs font-medium disabled:opacity-50">
            {t('acct.quota.refreshAll')}
          </button>
          <Link to="/compute?edit=slots" onClick={closeForNavigation} className="text-xs font-medium text-link">
            {t('acct.quota.adjustSlots')}
          </Link>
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
