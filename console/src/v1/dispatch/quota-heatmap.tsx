// Collapsible Account Quota & P1/P2 Slot Heatmap bar.
// Connects directly to `/api/accounts`, `/api/quota`, `/api/settings` (`quota.warnPercent`),
// and `/api/dispatch/slots`, reusing `resolveLogicalAccounts` & `effectiveSlotsByTier`.
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Infinity as InfinityIcon, RefreshCw, ShieldAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { DispatchSlotName } from '@shared/dispatch-slots.ts';
import type { LoginStatus } from '@shared/labels.ts';
import { quotaSeverityTone } from '@shared/logical-accounts.ts';
import type { TierId } from '@shared/tiers.ts';
import type { QuotaPage } from '@shared/usage.ts';
import { formatResetCountdown, formatSpecialQuotaLabel, remainingPct } from '@/components/account-quota-popover';
import { buildLogicalAccountEntries, effectiveSlotsByTier } from '@/components/dispatch-slots-panel';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { resolveLogicalAccounts } from '@/lib/logical-accounts';
import { accountsOnlyQuery, accountsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1SectionLabel } from '../primitives.tsx';
import { quotaQuery } from '../queries.ts';

type UsageFigure = LoginStatus['usage'][number];

const HEATMAP_OPEN_KEY = 'tycho.v1.quotaHeatmapOpen';

function readOpenPref(): boolean {
  try {
    return localStorage.getItem(HEATMAP_OPEN_KEY) !== '0';
  } catch {
    return true;
  }
}

function writeOpenPref(open: boolean): void {
  try {
    localStorage.setItem(HEATMAP_OPEN_KEY, open ? '1' : '0');
  } catch {
    // Ignore storage refusal.
  }
}

function barFillClass(remaining: number): string {
  const tone = quotaSeverityTone(remaining);
  if (tone === 'failed') return 'bg-[var(--state-failed)]';
  if (tone === 'waiting') return 'bg-[var(--state-waiting)]';
  return 'bg-[var(--state-success)]';
}

function MicroQuotaBar({
  label,
  figure,
  reservePct,
}: {
  label: string;
  figure: UsageFigure;
  reservePct: number;
}) {
  const { t } = useI18n();
  const rem = remainingPct(figure.used);
  const countdown = formatResetCountdown(figure.resets_at);

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[11px] leading-3.5">
        <span className="font-mono text-[var(--fg-tertiary)]">{label}</span>
        <span className="flex items-center gap-1 font-mono tabular-nums">
          <span
            className={cn(
              'font-medium',
              rem <= 10
                ? 'text-[var(--state-failed)]'
                : rem <= Math.max(20, reservePct)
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
        title={t('v1.dispatch.quotaWarnMark', { pct: reservePct })}
      >
        <div
          className={cn('h-full rounded-full transition-[width] duration-150 motion-reduce:transition-none', barFillClass(rem))}
          style={{ width: `${rem}%` }}
        />
        {reservePct > 0 && reservePct < 100 ? (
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
}: {
  accountsPage: AccountsAndMachines | undefined;
  quotaPage: QuotaPage | undefined;
  warnPercent: number;
  activeRunsByLogin: ReadonlyMap<string, number>;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [open, setOpen] = useState<boolean>(readOpenPref);
  const [tier, setTier] = useState<TierId>('standard');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const reservePct = Math.max(0, Math.min(99, Math.round(100 - warnPercent)));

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

  const slotsByTier = useMemo(() => {
    if (!accountsPage) return null;
    const entries = buildLogicalAccountEntries(accountsPage, quotaOverrideMap);
    return effectiveSlotsByTier(accountsPage, entries);
  }, [accountsPage, quotaOverrideMap]);

  function slotOf(slotKey: string): DispatchSlotName {
    const tierSlots = slotsByTier?.[tier];
    if (!tierSlots) return 'p2';
    if (tierSlots.p1.includes(slotKey)) return 'p1';
    if (tierSlots.off.includes(slotKey)) return 'off';
    return 'p2';
  }

  function toggleOpen(): void {
    setOpen((prev) => {
      const next = !prev;
      writeOpenPref(next);
      return next;
    });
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
    [resolvedAccounts, slotsByTier, tier],
  );

  return (
    <section
      data-slot="v1-quota-heatmap"
      aria-label={t('v1.dispatch.quotaTitle')}
      className="flex-none border-b border-[var(--border-subtle)] bg-[var(--surface-primary)]"
    >
      {/* Compact bar header */}
      <div className="flex h-8 items-center justify-between gap-2 px-4">
        <button
          type="button"
          aria-expanded={open}
          onClick={toggleOpen}
          className="inline-flex cursor-pointer items-center gap-1.5 text-left transition-[color] duration-[75ms] hover:text-[var(--fg-primary)]"
        >
          {open ? (
            <ChevronDown className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
          )}
          <V1SectionLabel>{t('v1.dispatch.quotaTitle')}</V1SectionLabel>
          <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
            ({sortedAccounts.length})
          </span>
        </button>

        <div className="flex items-center gap-1.5">
          {/* Standard / Light tier switch */}
          <div
            role="group"
            aria-label={t('v1.dispatch.quotaTitle')}
            className="inline-flex items-center rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-0.5"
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
                    ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                    : 'text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]',
                )}
              >
                {tierId === 'standard' ? t('v1.dispatch.tierStandard') : t('v1.dispatch.tierLight')}
              </button>
            ))}
          </div>

          <V1Button
            size="xs"
            variant="ghost"
            disabled={refreshing}
            onClick={() => void handleRefreshAll()}
            title={t('v1.dispatch.quotaRefresh')}
          >
            <RefreshCw className={cn('size-3', refreshing && 'motion-safe:animate-turn')} strokeWidth={1.75} aria-hidden="true" />
            <span>{refreshing ? t('v1.dispatch.quotaRefreshing') : t('v1.dispatch.quotaRefresh')}</span>
          </V1Button>
        </div>
      </div>

      {refreshError ? (
        <p role="alert" className="px-4 pb-2 text-xs text-[var(--state-failed)]">{refreshError}</p>
      ) : null}

      {open ? (
        <div className="px-4 pb-2.5">
          {sortedAccounts.length === 0 ? (
            <p className="py-2 text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.quotaNoData')}</p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 wide:grid-cols-4">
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
                    data-slot="v1-quota-card"
                    className={cn(
                      'flex min-w-0 flex-col gap-1.5 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-2',
                      slot === 'off' && 'opacity-60',
                    )}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-1.5">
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

                    {/* Alert states: 401 relogin / resting / unlimited */}
                    {acct.needsRelogin ? (
                      <Link
                        to="/v1/compute"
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

                    {/* Quota bars or gateway_unlimited / special balances */}
                    {fiveHour || sevenDay ? (
                      <div className={cn('grid gap-1.5', fiveHour && sevenDay && 'grid-cols-2 gap-2')}>
                        {fiveHour ? <MicroQuotaBar label="5h" figure={fiveHour} reservePct={reservePct} /> : null}
                        {sevenDay ? <MicroQuotaBar label="7d" figure={sevenDay} reservePct={reservePct} /> : null}
                      </div>
                    ) : specials.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        {isGatewayUnlimited ? (
                          <V1Badge tone="success">
                            <InfinityIcon className="size-3" strokeWidth={1.75} aria-hidden="true" />
                            <span>{t('v1.dispatch.quotaUnlimited')}</span>
                          </V1Badge>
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
