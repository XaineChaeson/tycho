// 32px Single-Row Collapsible Quota Summary Ribbon + Borderless Expanded P1/P2 Slot Matrix.
// Defaults to COLLAPSED (`open = false`) so Global Dispatch stays sleek (<= 80px total header)
// and hands 85%+ of viewport height directly to the live task stream.
// Connects directly to `/api/accounts`, `/api/quota`, `/api/settings` (`quota.warnPercent`),
// and `/api/dispatch/slots`, reusing `resolveLogicalAccounts` & `effectiveSlotsByTier`.
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Infinity as InfinityIcon, RefreshCw, ShieldAlert } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { DispatchSlotName } from '@shared/dispatch-slots.ts';
import { remainingPercent, type LoginStatus } from '@shared/labels.ts';
import { quotaSeverityTone } from '@shared/logical-accounts.ts';
import type { TierId } from '@shared/tiers.ts';
import type { QuotaPage } from '@shared/usage.ts';
import { formatResetCountdown, formatSpecialQuotaLabel } from '@/components/account-quota-popover';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { effectiveSlots, resolveLogicalAccounts, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { accountsOnlyQuery, accountsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge } from '../primitives.tsx';
import { quotaQuery } from '../queries.ts';

type UsageFigure = LoginStatus['usage'][number];

function windowTone(remaining: number, reservePct: number | null) {
  const tone = quotaSeverityTone(remaining);
  return tone === 'success' && reservePct !== null && remaining <= reservePct ? 'waiting' : tone;
}

function barFillClass(tone: ReturnType<typeof windowTone>): string {
  if (tone === 'failed') return 'bg-[var(--state-failed-mark)]';
  if (tone === 'waiting') return 'bg-[var(--state-waiting-mark)]';
  return 'bg-[var(--state-success-mark)]';
}

function summarizeAccountQuota(
  acct: ResolvedLogicalAccount,
  reservePct: number | null,
  activeCount: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): { value: string | null; tone: 'failed' | 'waiting' | 'success' | 'neutral' } {
  if (acct.needsRelogin) {
    return { value: t('v1.dispatch.quotaRelogin'), tone: 'failed' };
  }
  if (acct.resting) {
    const cd = acct.restUntil ? formatResetCountdown(acct.restUntil) : null;
    return { value: cd ? `${t('v1.dispatch.quotaResting')} ${cd}` : t('v1.dispatch.quotaResting'), tone: 'waiting' };
  }
  const isUnlimited = acct.usage.some((u) => u.window.startsWith('gateway_unlimited:'));
  if (isUnlimited) {
    return { value: t('v1.dispatch.quotaUnlimited'), tone: 'success' };
  }
  const fiveHour = acct.usage.find((u) => u.window === 'five_hour') ?? null;
  const sevenDay = acct.usage.find((u) => u.window === 'seven_day')
    ?? acct.usage.find((u) => u.window.startsWith('seven_day_'))
    ?? null;
  const primary = fiveHour ?? sevenDay;
  if (primary) {
    const rem = remainingPercent(primary.used);
    const severity = windowTone(rem, reservePct);
    const tone = severity === 'success' ? 'neutral' : severity;
    return { value: `${rem}%`, tone };
  }
  for (const u of acct.usage) {
    const parsed = formatSpecialQuotaLabel(u.window);
    if (parsed) return { value: parsed.value, tone: 'neutral' };
  }
  if (activeCount > 0) {
    return { value: t('v1.dispatch.quotaActiveOnly', { active: activeCount }), tone: 'neutral' };
  }
  // Never duplicate provider name when `slotTitle` already carries it (e.g. "h1 · Claude").
  if (acct.slotTitle.toLowerCase().includes(acct.providerLabel.toLowerCase())) {
    return { value: null, tone: 'neutral' };
  }
  return { value: acct.providerLabel, tone: 'neutral' };
}

function MicroQuotaBar({
  label,
  figure,
  reservePct,
}: {
  label: string;
  figure: UsageFigure;
  reservePct: number | null;
}) {
  const { t } = useI18n();
  const rem = remainingPercent(figure.used);
  const tone = windowTone(rem, reservePct);
  const countdown = formatResetCountdown(figure.resets_at);

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[11px] leading-3.5">
        <span className="font-mono text-[var(--fg-tertiary)]">{label}</span>
        <span className="flex items-center gap-1 font-mono tabular-nums">
          <span
            className={cn(
              'font-medium',
              tone === 'failed'
                ? 'text-[var(--state-failed)]'
                : tone === 'waiting'
                  ? 'text-[var(--state-waiting)]'
                  : 'text-[var(--fg-primary)]',
            )}
          >
            {rem}%
          </span>
          {countdown ? <span className="text-[var(--fg-faint)]">· {countdown}</span> : null}
        </span>
      </div>
      {/* 3px micro bar + quota.warnPercent remaining-reserve threshold tick */}
      <div
        className="relative h-[3px] w-full overflow-visible rounded-full bg-[var(--surface-muted)]"
        title={reservePct === null ? undefined : t('v1.dispatch.quotaWarnMark', { pct: reservePct })}
      >
        <div
          className={cn('h-full rounded-full transition-[width] duration-150 motion-reduce:transition-none', barFillClass(tone))}
          style={{ width: `${rem}%` }}
        />
        {reservePct !== null && reservePct > 0 && reservePct < 100 ? (
          <span
            aria-hidden="true"
            style={{ left: `${reservePct}%` }}
            className="pointer-events-none absolute -top-[2px] h-[7px] w-px bg-[var(--fg-tertiary)] opacity-75"
          />
        ) : null}
      </div>
    </div>
  );
}

export function QuotaSlotHeatmap({
  accountsPage,
  quotaPage,
  warnPercent,
  activeRunsByLogin,
  open,
  onToggleOpen,
}: {
  accountsPage: AccountsAndMachines | undefined;
  quotaPage: QuotaPage | undefined;
  warnPercent: number | null;
  activeRunsByLogin: ReadonlyMap<string, number>;
  open: boolean;
  onToggleOpen: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [tier, setTier] = useState<TierId>('standard');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const reservePct = warnPercent === null ? null : Math.max(0, Math.min(99, Math.round(100 - warnPercent)));

  // Overlay freshest `/api/quota` readings by login_id onto logical accounts.
  const quotaOverrideMap = useMemo(() => {
    const map = new Map<string, UsageFigure[]>();
    for (const row of quotaPage?.logins ?? []) {
      const figures = row.status?.usage;
      if (figures && figures.length > 0) {
        map.set(row.login_id, [...figures]);
        for (const alias of row.aliases ?? []) {
          if (!map.has(alias.login_id)) map.set(alias.login_id, [...figures]);
        }
      }
    }
    return map;
  }, [quotaPage?.logins]);

  const resolvedAccounts = useMemo(
    () => resolveLogicalAccounts(accountsPage, { usageByAccount: quotaOverrideMap }),
    [accountsPage, quotaOverrideMap],
  );

  const tierSlots = useMemo(() => effectiveSlots(resolvedAccounts, accountsPage, tier), [accountsPage, resolvedAccounts, tier]);

  function slotOf(slotKey: string): DispatchSlotName {
    if (!tierSlots) return 'p2';
    if (tierSlots.p1.includes(slotKey)) return 'p1';
    if (tierSlots.off.includes(slotKey)) return 'off';
    return 'p2';
  }

  async function handleRefreshAll(): Promise<void> {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const answer = await post<QuotaPage>('/api/quota/refresh', { all: true });
      client.setQueryData(quotaQuery.queryKey, answer);
      await Promise.all([
        client.invalidateQueries({ queryKey: quotaQuery.queryKey }),
        client.invalidateQueries({ queryKey: accountsQuery.queryKey }),
        client.invalidateQueries({ queryKey: accountsOnlyQuery.queryKey }),
      ]);
    } catch (err) {
      setRefreshError(messageOf(err));
    } finally {
      setRefreshing(false);
    }
  }

  const slotOrder: Record<DispatchSlotName, number> = { p1: 0, p2: 1, off: 2 };
  const sortedAccounts = useMemo(
    () => [...resolvedAccounts].sort((a, b) => slotOrder[slotOf(a.slotKey)] - slotOrder[slotOf(b.slotKey)]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resolvedAccounts, tierSlots],
  );

  const summaryAccounts = sortedAccounts.filter((acct) => slotOf(acct.slotKey) !== 'off').slice(0, 4);
  const hiddenSummaryCount = Math.max(0, sortedAccounts.length - summaryAccounts.length);

  return (
    <section
      data-slot="v1-quota-heatmap"
      data-open={open ? 'true' : 'false'}
      aria-label={t('v1.dispatch.quotaTitle')}
      className="flex-none border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      {/* Layer 2: Crisp exact-32px (31px body + 1px hairline) single-row quota summary strip */}
      <div className="flex h-[31px] min-w-0 items-center justify-between gap-3 px-4 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap">
          <button
            type="button"
            onClick={() => setTier((prev) => (prev === 'standard' ? 'light' : 'standard'))}
            title={t('v1.dispatch.tierSwitchAria')}
            aria-label={t('v1.dispatch.tierSwitchAria')}
            className="inline-flex h-5 flex-none cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-1.5 font-mono text-[11px] font-medium text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            {tier === 'standard' ? t('v1.dispatch.tierStandard') : t('v1.dispatch.tierLight')}
          </button>

          {summaryAccounts.length === 0 ? (
            <span className="truncate text-[11px] text-[var(--fg-tertiary)]">
              {t('v1.dispatch.quotaNoData')}
            </span>
          ) : (
            <div className="flex min-w-0 items-center gap-2 overflow-hidden text-[11.5px]">
              {summaryAccounts.map((acct) => {
                const activeCount = acct.memberLoginIds.reduce((sum, id) => sum + (activeRunsByLogin.get(id) ?? 0), 0);
                const summary = summarizeAccountQuota(acct, reservePct, activeCount, t);
                return (
                  <Fragment key={acct.key}>
                    <span aria-hidden="true" className="flex-none text-[var(--fg-faint)]">·</span>
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span className="max-w-[140px] truncate text-[var(--fg-secondary)]" title={acct.name}>
                        {acct.slotTitle}
                      </span>
                      {summary.value ? (
                        <span
                          className={cn(
                            'flex-none font-mono text-[11px] font-medium tabular-nums',
                            summary.tone === 'failed'
                              ? 'text-[var(--state-failed)]'
                              : summary.tone === 'waiting'
                                ? 'text-[var(--state-waiting)]'
                                : summary.tone === 'success'
                                  ? 'text-[var(--state-success)]'
                                  : 'text-[var(--fg-primary)]',
                          )}
                        >
                          {summary.value}
                        </span>
                      ) : null}
                    </span>
                  </Fragment>
                );
              })}
              {hiddenSummaryCount > 0 ? (
                <span className="flex-none font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                  {t('v1.dispatch.quotaMoreCount', { count: hiddenSummaryCount })}
                </span>
              ) : null}
            </div>
          )}
        </div>

        {/* Right controls: subtle refresh + expand/collapse slot matrix */}
        <div className="flex flex-none items-center gap-1">
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefreshAll()}
            aria-label={t('v1.dispatch.quotaRefresh')}
            title={refreshing ? t('v1.dispatch.quotaRefreshing') : t('v1.dispatch.quotaRefresh')}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] disabled:pointer-events-none disabled:opacity-45"
          >
            <RefreshCw className={cn('size-3', refreshing && 'motion-safe:animate-turn')} strokeWidth={1.75} aria-hidden="true" />
          </button>

          <button
            type="button"
            aria-expanded={open}
            onClick={onToggleOpen}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] font-medium text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <span>{open ? t('v1.dispatch.quotaCollapse') : t('v1.dispatch.quotaExpand')}</span>
            {open ? (
              <ChevronUp className="size-3 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {refreshError ? (
        <p role="alert" className="border-t border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4 py-1.5 text-xs text-[var(--state-failed)]">
          {refreshError}
        </p>
      ) : null}

      {/* Expanded P1/P2 Slot Matrix: borderless surface grid separated by single ultra-fine hairlines (zero nested cards) */}
      {open ? (
        <div
          data-slot="v1-quota-matrix"
          className="border-t border-[var(--border-subtle)] bg-[var(--surface-primary)]"
        >
          {/* Tier segmented toggle inside expanded matrix */}
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-1.5">
            <span className="text-[11px] font-medium text-[var(--fg-tertiary)]">
              {t('v1.dispatch.quotaTitle')}
            </span>
            <div
              role="group"
              aria-label={t('v1.dispatch.tierSwitchAria')}
              className="inline-flex items-center gap-0.5 rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5"
            >
              {(['standard', 'light'] as const).map((tierId) => (
                <button
                  key={tierId}
                  type="button"
                  aria-pressed={tier === tierId}
                  onClick={() => setTier(tierId)}
                  className={cn(
                    'h-5 cursor-pointer rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                    tier === tierId
                      ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                      : 'text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  {tierId === 'standard' ? t('v1.dispatch.tierStandard') : t('v1.dispatch.tierLight')}
                </button>
              ))}
            </div>
          </div>

          {sortedAccounts.length === 0 ? (
            <p className="px-4 py-3 text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.quotaNoData')}</p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] divide-y divide-[var(--border-subtle)] sm:divide-x sm:divide-y-0">
              {sortedAccounts.map((acct) => {
                const slot = slotOf(acct.slotKey);
                const activeCount = acct.memberLoginIds.reduce((sum, id) => sum + (activeRunsByLogin.get(id) ?? 0), 0);
                const fiveHour = acct.usage.find((u) => u.window === 'five_hour') ?? null;
                const sevenDay = acct.usage.find((u) => u.window === 'seven_day')
                  ?? acct.usage.find((u) => u.window.startsWith('seven_day_'))
                  ?? null;
                const specials = acct.usage
                  .map((u) => ({ figure: u, parsed: formatSpecialQuotaLabel(u.window) }))
                  .filter((e): e is { figure: UsageFigure; parsed: NonNullable<ReturnType<typeof formatSpecialQuotaLabel>> } => e.parsed !== null);
                const isGatewayUnlimited = acct.usage.some((u) => u.window.startsWith('gateway_unlimited:'));

                return (
                  <div
                    key={acct.key}
                    data-slot="v1-quota-slot"
                    className={cn(
                      'flex min-w-0 flex-col gap-2 px-4 py-3',
                      slot === 'off' && 'opacity-55',
                    )}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            'inline-flex h-4 flex-none items-center rounded-[var(--radius-v1-xs)] px-1 font-mono text-[10px] font-semibold',
                            slot === 'p1'
                              ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                              : slot === 'p2'
                                ? 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]'
                                : 'bg-[var(--surface-muted)] text-[var(--fg-faint)]',
                          )}
                        >
                          {slot === 'p1' ? t('v1.dispatch.slotP1') : slot === 'p2' ? t('v1.dispatch.slotP2') : t('v1.dispatch.slotOff')}
                        </span>
                        <span className="min-w-0 truncate text-xs font-medium text-[var(--fg-primary)]" title={acct.name}>
                          {acct.slotTitle}
                        </span>
                      </div>

                      <span className="flex-none font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                        {acct.maxRuns !== null
                          ? t('v1.dispatch.quotaActiveCap', { active: activeCount, max: acct.maxRuns })
                          : activeCount > 0
                            ? t('v1.dispatch.quotaActiveOnly', { active: activeCount })
                            : acct.providerLabel}
                      </span>
                    </div>

                    {acct.needsRelogin ? (
                      <Link
                        to="/compute"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--state-failed)] no-underline hover:underline"
                      >
                        <ShieldAlert className="size-3 flex-none" strokeWidth={1.75} aria-hidden="true" />
                        <span>{t('v1.dispatch.quotaRelogin')}</span>
                      </Link>
                    ) : acct.resting ? (
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--state-waiting)]">
                        <V1Badge tone="waiting">{t('v1.dispatch.quotaResting')}</V1Badge>
                        {acct.restUntil ? (
                          <span className="truncate font-mono tabular-nums">{formatResetCountdown(acct.restUntil)}</span>
                        ) : null}
                      </div>
                    ) : null}

                    {fiveHour || sevenDay ? (
                      <div className={cn('grid gap-2', fiveHour && sevenDay && 'grid-cols-2')}>
                        {fiveHour ? <MicroQuotaBar label="5h" figure={fiveHour} reservePct={reservePct} /> : null}
                        {sevenDay ? <MicroQuotaBar label="7d" figure={sevenDay} reservePct={reservePct} /> : null}
                      </div>
                    ) : specials.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        {isGatewayUnlimited ? (
                          <span className="inline-flex items-center gap-1 font-medium text-[var(--state-success)]">
                            <InfinityIcon className="size-3" strokeWidth={1.75} aria-hidden="true" />
                            <span>{t('v1.dispatch.quotaUnlimited')}</span>
                          </span>
                        ) : null}
                        {specials.map(({ figure, parsed }) => (
                          <span key={figure.window} className="truncate font-mono text-[var(--fg-secondary)] tabular-nums" title={parsed.label}>
                            {parsed.value}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="flex items-center justify-between text-[11px] text-[var(--fg-tertiary)]">
                        <span className="truncate">{acct.slotScopeShort}</span>
                        <span className="font-mono">{acct.providerLabel}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
