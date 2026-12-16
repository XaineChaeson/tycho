import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronRight,
  KeyRound,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { formatSpecialQuotaWindow, remainingPercent } from '@shared/labels.ts';
import { accountCounts, accountPresentation, quotaSeverityTone } from '@shared/logical-accounts.ts';
import type { ProviderDraft } from '@shared/provider-form.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import type { QuotaLogin } from '@shared/usage.ts';
import { AddAccountWindow } from '@/components/add-account';
import { Input } from '@/components/ui/input';
import { accountBody, type AccountForm } from '@/lib/accounts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountMembers, effectiveSlots, findWindow, slotOf, resolveLogicalAccounts, type ResolvedLogicalAccount, type UsageFigure } from '@/lib/logical-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import type { AccountsAndMachines } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1Empty,
} from '../primitives.tsx';
import { quotaQuery } from '../queries.ts';
import { AccountDetailInspector } from './account-inspector';
import './accounts.css';
import { useComputeCopy } from './copy';
import { InlineCap, SEARCH_THRESHOLD } from './inline-policy';
import { fleetBreakdown } from './machine-status';
import { AccountMembersSubRow } from './member-subrow';
import { QuotaCell, quotaTextClass } from './quota-meter';

function parseGatewayUnlimited(usage: readonly UsageFigure[]): { spent: string | null } | null {
  for (const fig of usage) {
    if (!fig.window.startsWith('gateway_unlimited')) continue;
    const parts = fig.window.split(':');
    const last = parts.at(-1)?.trim();
    const spent = last && last !== 'gateway_unlimited' ? last : null;
    return { spent };
  }
  return null;
}

export function ComputeAccountsTab({
  accountsPage, slotControl, capControl, readError,
}: {
  readError?: boolean;
  slotControl?: (account: ResolvedLogicalAccount) => ReactNode;
  capControl?: (account: ResolvedLogicalAccount) => ReactNode;
  accountsPage: AccountsAndMachines | undefined;
}) {
  const { t } = useI18n();
  const copy = useComputeCopy();
  const client = useQueryClient();
  const legacy = accountsPage && !accountsPage.logical_accounts?.every(row => row.quota_read);
  const quota = useQuery({ ...quotaQuery, enabled: Boolean(legacy), retry: false });
  const quotaPage = legacy ? quota.data : undefined;

  const detailTrigger = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);

  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [expandedMembers, setExpandedMembers] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState('');
  const [executorFilter, setExecutorFilter] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function openDetail(key: string, trigger: HTMLButtonElement) {
    detailTrigger.current = trigger;
    setDetailKey(key);
  }

  const quotaByLoginId = useMemo(() => {
    const map = new Map<string, QuotaLogin>();
    for (const q of quotaPage?.logins ?? []) {
      map.set(q.login_id, q);
      for (const alias of q.aliases ?? []) map.set(alias.login_id, q);
    }
    return map;
  }, [quotaPage?.logins]);

  const usageByAccount = useMemo(() => {
    const map = new Map<string, readonly UsageFigure[]>();
    for (const q of quotaPage?.logins ?? []) {
      if (q.status?.usage?.length) {
        map.set(q.login_id, q.status.usage);
        for (const alias of q.aliases ?? []) map.set(alias.login_id, q.status.usage);
      }
    }
    return map;
  }, [quotaPage?.logins]);

  const logicalAccounts = useMemo<ResolvedLogicalAccount[]>(() => {
    if (!accountsPage) return [];
    return resolveLogicalAccounts(accountsPage, { usageByAccount });
  }, [accountsPage, usageByAccount]);

  const executors = useMemo(() => {
    const set = new Set<string>(accountsPage?.executors ?? []);
    for (const acc of logicalAccounts) set.add(acc.executor);
    return [...set].sort();
  }, [accountsPage?.executors, logicalAccounts]);

  const visibleAccounts = useMemo(
    () => logicalAccounts.filter(a => (!executorFilter || a.executor === executorFilter) &&
      (!search || [a.name, a.route, a.accountLabel, ...accountMembers(a).map(m => m.name), ...a.machines.map(m => m.machine.host)].join(' ').toLowerCase().includes(search.toLowerCase()))),
    [logicalAccounts, executorFilter, search],
  );

  const location = useLocation();
  const requestedLogin = location.state?.inspectQuotaAccount;
  useEffect(() => {
    if (requestedLogin) setDetailKey(requestedLogin);
  }, [location.key, requestedLogin]);

  const selected = logicalAccounts.find(a => a.key === detailKey || a.memberLoginIds.includes(detailKey ?? ''));
  const picked = selected?.centralAccounts.find(a => a.id === detailKey);
  const detail = selected && picked ? { ...selected, centralAccount: picked, name: picked.name, aliasTarget: picked.id } : selected;

  async function refreshCaches(): Promise<void> {
    await Promise.all([
      invalidateDomains(client, ['accounts', 'quota', 'overview']),
      client.invalidateQueries({ queryKey: quotaQuery.queryKey }),
    ]);
  }

  async function handleRefreshQuota(loginId?: string): Promise<void> {
    const key = loginId ? `refresh:${loginId}` : 'refresh:all';
    if (busyKey) return;
    setBusyKey(key);
    setError(null);
    try {
      await post('/api/quota/refresh', loginId ? { login_id: loginId } : { all: true });
      await refreshCaches();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateAccount(form: AccountForm, provider?: ProviderDraft): Promise<void> {
    setBusyKey('create');
    setError(null);
    try {
      const raw = accountBody(form, accountsPage?.permission_modes?.[form.executor] ?? [], provider);
      const { name, ...rest } = raw;
      const body = name === '' ? rest : raw;
      await post('/api/accounts', body);
      await refreshCaches();
    } finally {
      setBusyKey(null);
    }
  }

  function scopeText(acc: ResolvedLogicalAccount): string {
    if (acc.uiKind === 'central') return t('v1b3.compute.scopeCentral');
    if (acc.uiKind === 'pool') return t('v1b3.compute.scopePool');
    if (acc.uiKind === 'group') return t('v1b3.compute.scopeGroup', { count: acc.memberLoginIds.length });
    return t('v1b3.compute.scopeMachine', { count: Math.max(1, acc.machines.length) });
  }

  function closeDetail() {
    setDetailKey(null);
    requestAnimationFrame(() => (detailTrigger.current?.isConnected ? detailTrigger.current : filterButton.current)?.focus());
  }

  useEffect(() => {
    if (accountsPage && detailKey && !detail) closeDetail();
  }, [accountsPage, detailKey, detail]);

  const remaining = logicalAccounts.flatMap(a => {
    const figure = findWindow(a.usage, '5h');
    return figure && Number.isFinite(figure.used) ? [remainingPercent(figure.used)] : [];
  });
  const min5h = remaining.length ? Math.min(...remaining) : null;
  const reloginCount = logicalAccounts.filter(a => a.needsRelogin).length;
  const counts = fleetBreakdown(accountsPage);
  const { pending, verified, logins: loginCount } = accountCounts(logicalAccounts);
  const standardSlots = useMemo(() => effectiveSlots(logicalAccounts, accountsPage, 'standard'), [logicalAccounts, accountsPage]);
  const lightSlots = useMemo(() => effectiveSlots(logicalAccounts, accountsPage, 'light'), [logicalAccounts, accountsPage]);
  const anyReading = logicalAccounts.some(row => row.summary?.quota_read?.reading) || Boolean(quotaPage?.logins.some((l) => l.read?.reading));

  function toggleMembers(key: string) {
    setExpandedMembers(prev => ({ ...prev, [key]: !prev[key] }));
  }

  if (!accountsPage) return (
    <p className="p-6 text-sm" role={readError ? 'alert' : 'status'}>
      {readError ? copy('compute.workspace.readError') : copy('compute.workspace.loading')}
    </p>
  );

  return (
    <div data-slot="v1-compute-accounts" className={slotControl ? "min-w-0" : "min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]"}>
      <div className={slotControl ? "min-w-0" : "mx-auto w-full min-w-0 max-w-[var(--content-max)] px-4 pb-6 sm:px-6 wide:px-8"}>
        <div className="compute-summary">
          <strong>{copy('compute.workspace.accounts', { n: verified })}</strong>
          <span>{copy('compute.workspace.logins', { n: loginCount })}</span>
          {pending > 0 && <span>{copy('compute.workspace.unknown', { n: pending })}</span>}
          <span className={cn(reloginCount > 0 && 'font-medium text-[var(--state-failed)]')}>
            {copy('compute.workspace.relogin', { n: reloginCount })}
          </span>
          <span>
            {copy('compute.workspace.minQuota')}{' '}
            <b className={min5h !== null ? quotaTextClass(quotaSeverityTone(min5h)) : undefined}>
              {min5h !== null ? `${min5h}%` : '—'}
            </b>
          </span>
          <span data-summary-online className="flex flex-wrap gap-x-4 gap-y-1">
            {(['permanent', 'pool', 'temporary'] as const).map(kind => kind !== 'temporary' || counts[kind].total > 0
              ? <span key={kind}>{copy(`compute.workspace.${kind}`)}{' '}<b>{accountsPage ? counts[kind].online + '/' + counts[kind].total : '—'}</b></span> : null)}
            {counts.retired > 0 && <span>{copy('compute.workspace.retired', { n: counts.retired })}</span>}
          </span>
        </div>

        <section className="grid min-w-0 gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <V1Button
                size="xs"
                variant={executorFilter === '' ? 'primary' : 'ghost'}
                ref={filterButton}
                onClick={() => setExecutorFilter('')}
              >
                {t('v1b3.compute.allExecutors')}
              </V1Button>
              {executors.map((ex) => (
                <V1Button
                  key={ex}
                  size="xs"
                  variant={executorFilter === ex ? 'primary' : 'ghost'}
                  onClick={() => setExecutorFilter(ex)}
                >
                  {ex}
                </V1Button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Link className="text-xs font-medium text-link underline" to={slotControl ? '/compute' : '/compute?edit=slots'}>
                {t(slotControl ? 'v1b3.compute.finishEditing' : 'v1b3.compute.editSlots')}
              </Link>
              <V1Button
                size="sm"
                variant="secondary"
                disabled={Boolean(busyKey) || anyReading}
                onClick={() => void handleRefreshQuota()}
              >
                <RefreshCw className={cn('size-3.5', (busyKey === 'refresh:all' || anyReading) && 'motion-safe:animate-spin')} aria-hidden="true" />
                <span>{busyKey === 'refresh:all' || anyReading ? t('v1b3.compute.refreshing') : t('v1b3.compute.refreshAllBtn')}</span>
              </V1Button>
              {accountsPage ? (
                <V1Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>{t('v1b3.compute.addAccountBtn')}</span>
                </V1Button>
              ) : null}
            </div>
          </div>

          {error ? (
            <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
              {error}
            </p>
          ) : null}

          {logicalAccounts.length > SEARCH_THRESHOLD && (
            <Input aria-label={t('w3b.compute.find')} placeholder={t('w3b.compute.find')} type="search" value={search} onChange={e => setSearch(e.target.value)} />
          )}

          {visibleAccounts.length === 0 ? (
            <V1Empty
              icon={<KeyRound className="size-6" strokeWidth={1.4} />}
              title={logicalAccounts.length ? copy('compute.workspace.filtered') : t('v1b3.compute.emptyAccountsTitle')}
              description={logicalAccounts.length ? undefined : t('v1b3.compute.emptyAccountsDesc')}
              action={!logicalAccounts.length && accountsPage ? (
                <V1Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>{t('v1b3.compute.addAccountBtn')}</span>
                </V1Button>
              ) : undefined}
            />
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-label={t('v1b3.compute.tabAccounts')}
              className="compute-account-table"
            >
              <table
                className="w-full border-collapse text-left text-xs"
                onKeyDown={event => {
                  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
                  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('th[scope="row"] button'));
                  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  if (at < 0) return;
                  event.preventDefault();
                  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : at + (event.key === 'ArrowUp' ? -1 : 1);
                  buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
                }}
              >
                <colgroup>{[22, 12, 12, 12, 12, 12, 14, 4].map((width, i) => <col key={i} style={{ width: width + '%' }} />)}</colgroup>
                <thead className="sticky top-0 bg-[var(--surface-subtle)]">
                  <tr className="border-b border-[var(--border-section)]">
                    <th scope="col" className="text-left">{t('v1b3.compute.colAccount')}</th>
                    <th scope="col">{t('v1b3.compute.colScope')}</th>
                    <th scope="col">{t('v1b3.compute.colRemain5h')}</th>
                    <th scope="col">{t('v1b3.compute.colRemain7d')}</th>
                    <th scope="col">{t('v1b3.compute.colSlots')}</th>
                    <th scope="col">{copy('compute.workspace.limit')}</th>
                    <th scope="col">{t('v1b3.compute.colStatus')}</th>
                    <th scope="col" className="text-right">{t('v1b3.compute.colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {visibleAccounts.map((acc) => {
                    const qRow = quotaByLoginId.get(acc.refreshLoginId)
                      ?? acc.memberLoginIds.map((id) => quotaByLoginId.get(id)).find(Boolean);
                    const readInfo = acc.summary?.quota_read ?? qRow?.read;
                    const unlimited = parseGatewayUnlimited(acc.usage);
                    const win5h = findWindow(acc.usage, '5h');
                    const win7d = findWindow(acc.usage, '7d');
                    const isMissingCred = acc.needsRelogin && acc.centralAccounts.some(a => a.credential === 'missing');
                    const is401 = !isMissingCred && acc.needsRelogin;
                    const retryTime = readInfo?.limited ? readInfo.retry_at : null;
                    const balance = acc.usage.filter(w => /^(balance|bonus_balance|api_balance|gateway_budget):/.test(w.window));
                    const members = accountMembers(acc);
                    const isMultiMember = members.length > 1;
                    const isExpanded = Boolean(expandedMembers[acc.key]);
                    const { health, disabled, standard: stdSlot, light: ltSlot } = accountPresentation(acc,
                      slotOf(standardSlots, acc.slotKey), slotOf(lightSlots, acc.slotKey));
                    const label = (slot: typeof stdSlot) => slot === 'mixed' ? copy('compute.workspace.mixedSlots')
                      : slot === 'off' ? t('v1.dispatch.slotOff') : slot.toUpperCase();
                    const slotEmphasis = stdSlot === 'p1' || ltSlot === 'p1' ? 'p1' : stdSlot === 'off' && ltSlot === 'off' ? 'off' : 'p2';

                    return (
                      <Fragment key={acc.key}>
                        <tr
                          onClick={e => {
                            if ((e.target as Element).closest('a,button,input,label,select,summary')) return;
                            const trigger = e.currentTarget.querySelector<HTMLButtonElement>('th button');
                            if (trigger) openDetail(acc.key, trigger);
                          }}
                          data-account-key={acc.key}
                          className="hover:bg-[var(--bg-hover)]"
                        >
                          <th scope="row" data-cell="account" className="font-normal">
                            <div className="flex flex-col gap-0.5">
                              <div className="flex items-center gap-2">
                                <button type="button" className="cursor-pointer text-left font-medium leading-[1.4] text-[var(--fg-primary)] hover:underline" onClick={event => openDetail(acc.key, event.currentTarget)}>
                                  {humanizeDisplayPath(acc.name)}
                                </button>
                                <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                                  {acc.providerLabel}
                                </span>
                                {acc.planLabel ? (
                                  <span className="text-[11px] text-[var(--fg-tertiary)]">{acc.planLabel}</span>
                                ) : null}
                              </div>
                              {!acc.identityVerified && <span className="text-[var(--fg-secondary)]">{copy(acc.identityMixed ? 'compute.workspace.mixed' : 'compute.workspace.pending')}</span>}
                              {acc.summary?.quota_group != null && <span>{copy('compute.workspace.sharedQuota')}</span>}
                              {balance.map(w => (
                                <span key={w.window} className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                                  {formatSpecialQuotaWindow(w.window, w.used)}
                                </span>
                              ))}
                              {acc.accountLabel && acc.accountLabel.trim().toLowerCase() !== humanizeDisplayPath(acc.name).trim().toLowerCase() ? (
                                <span className="truncate font-mono text-[11px] text-[var(--fg-tertiary)]">{acc.accountLabel}</span>
                              ) : null}
                            </div>
                          </th>

                          <td data-cell="scope" data-label={t('v1b3.compute.colScope')} className="text-[var(--fg-secondary)]">
                            <div className="flex flex-col gap-0.5">
                              <span>{scopeText(acc)}</span>
                              {acc.uiKind === 'machine' && <span>{humanizeDisplayPath(members[0]!.name)}</span>}
                              {acc.uiKind === 'pool' && <span>{humanizeDisplayPath(members[0]!.name)}</span>}
                              {acc.route ? (
                                <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)]">{acc.route}</span>
                              ) : null}
                              {acc.centralAccount?.provider && accountsPage?.provider_forms?.[acc.executor] ? (() => {
                                const prov = acc.centralAccount!.provider!;
                                const lineLabel = accountsPage.provider_forms![acc.executor]!.lines.find((l) => l.id === prov.line)?.label ?? prov.line;
                                return <span className="truncate text-[10.5px] text-[var(--fg-tertiary)]">{lineLabel}</span>;
                              })() : null}
                            </div>
                          </td>

                          {unlimited ? (
                            <td colSpan={2} data-cell="quota-unlimited">
                              <QuotaCell figure={null} unlimited={unlimited} t={t} />
                            </td>
                          ) : (
                            <>
                              <td data-cell="quota-5h" data-label="5h">
                                <QuotaCell figure={win5h} knownAbsent={acc.usage.length > 0 && !readInfo?.failure} unlimited={null} t={t} />
                              </td>
                              <td data-cell="quota-7d" data-label="7d">
                                <QuotaCell figure={win7d} knownAbsent={acc.usage.length > 0 && !readInfo?.failure} unlimited={null} t={t} />
                              </td>
                            </>
                          )}

                          <td data-cell="slots" data-label={t('v1b3.compute.colSlots')}>
                            {slotControl ? slotControl(acc) : <Link
                              to="/compute?edit=slots"
                              data-slot-capsule={acc.key}
                              data-slot-emphasis={slotEmphasis}
                              title={t('v1b3.compute.slotSummaryHint')}
                              className="compute-slot-capsule"
                            >
                              {t('v1b3.compute.slotSummary', {
                                standard: label(stdSlot),
                                light: label(ltSlot),
                              })}
                            </Link>}
                          </td>

                          <td data-cell="limit" data-label={copy('compute.workspace.limit')}>
                            {capControl ? capControl(acc) : isMultiMember ? (
                              <button
                                type="button"
                                data-members-toggle={acc.key}
                                aria-expanded={isExpanded}
                                aria-label={t('v1b3.compute.membersToggleAria', { name: humanizeDisplayPath(acc.name), count: members.length })}
                                onClick={() => toggleMembers(acc.key)}
                                className={cn(
                                  'compute-members-toggle inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors duration-[75ms]',
                                  isExpanded
                                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                    : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--fg-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]',
                                )}
                              >
                                <ChevronRight className={cn('size-3.5 flex-none transition-transform duration-150 motion-reduce:transition-none', isExpanded && 'rotate-90')} aria-hidden="true" />
                                <span>{t('w3b.compute.members')} · {members.length}</span>
                              </button>
                            ) : members[0] ? (
                              <InlineCap member={members[0]} page={accountsPage!} />
                            ) : null}
                          </td>

                          <td data-cell="status" data-label={t('v1b3.compute.colStatus')}>
                            <div className="flex flex-col items-start gap-1">
                              {slotControl && (stdSlot === 'mixed' || ltSlot === 'mixed') && <span>{copy('compute.workspace.mixedSlots')}</span>}
                              {health === 'offline' && acc.resting && <span>{t(acc.restUntil ? 'acct.status.resting' : 'acct.usage.quotaExhausted')}</span>}
                              {disabled && <span>{copy('compute.workspace.disabled')}</span>}
                              {acc.summary?.active_runs ? <span>{t('acct.usage.runningRounds', { count: acc.summary.active_runs })}</span> : null}
                              {health === 'offline' ? (
                                <span className="text-xs text-[var(--fg-secondary)]">
                                  {t('w3b.compute.offline')}{' '}
                                  {acc.machines[0] ? (
                                    <Link className="underline" to={'/compute?tab=machines&machine=' + encodeURIComponent(acc.machines[0].machine.id)}>
                                      {t('w3b.compute.viewMachine', { name: acc.machines[0].machine.host })}
                                    </Link>
                                  ) : null}
                                </span>
                              ) : is401 ? (
                                <V1Badge tone="failed" className="h-auto min-h-5 py-0.5 leading-normal">
                                  <AlertTriangle className="size-3 flex-none" aria-hidden="true" />
                                  <span>{t('v1b3.compute.statusRelogin')}</span>
                                </V1Badge>
                              ) : isMissingCred ? (
                                <V1Badge tone="waiting" className="h-auto min-h-5 py-0.5 leading-normal">{t('v1b3.compute.statusMissingCred')}</V1Badge>
                              ) : retryTime ? (
                                <V1Badge tone="waiting" className="h-auto min-h-5 py-0.5 leading-normal tabular-nums" title={fullTime(retryTime)}>
                                  {t('v1b3.compute.status429Window', { time: formatTime(retryTime) })}
                                </V1Badge>
                              ) : readInfo?.limited ? (
                                <V1Badge tone="neutral" className="h-auto min-h-5 py-0.5 leading-normal">
                                  {acc.summary ? readInfo.limited : t('v1b3.compute.status429NoWindow')}
                                </V1Badge>
                              ) : health === 'unavailable' ? (
                                <span>{copy('compute.workspace.unavailable')}</span>
                              ) : acc.resting ? (
                                <V1Badge tone="waiting" className="h-auto min-h-5 py-0.5 leading-normal">{acc.restUntil
                                  ? t('acct.usage.restingUntil', { time: formatTime(acc.restUntil) })
                                  : t('acct.usage.quotaExhausted')}</V1Badge>
                              ) : (
                                health === 'full' ? <span>{copy('compute.workspace.full')}</span>
                                  : disabled ? null : <V1Badge tone="success" className="h-auto min-h-5 py-0.5 leading-normal">{copy('compute.workspace.loginReady')}</V1Badge>
                              )}
                              {readInfo?.failure ? (
                                <span className="max-w-[220px] text-[11px] text-[var(--state-failed)] wrap-anywhere">
                                  {humanizeDisplayPath(readInfo.failure)}
                                </span>
                              ) : null}
                            </div>
                          </td>

                          <td data-cell="actions" className="text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              <V1Button size="xs" variant="ghost" className="compute-detail-trigger" aria-label={t('w3b.compute.details') + ' · ' + acc.name} onClick={event => openDetail(acc.key, event.currentTarget)}>
                                <ChevronRight className="size-4" aria-hidden="true" />
                              </V1Button>
                            </div>
                          </td>
                        </tr>
                        {isMultiMember && isExpanded ? (
                          <tr className="compute-members-subrow" data-members-subrow={acc.key}>
                            <td colSpan={8}>
                              <AccountMembersSubRow account={acc} page={accountsPage!} />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {accountsPage ? (
        <>
          {detail ? (
            <AccountDetailInspector
              key={detail.centralAccount?.id ?? detail.key}
              onSelectLogin={setDetailKey}
              detail={detail}
              accountsPage={accountsPage}
              logicalAccounts={logicalAccounts}
              scopeText={scopeText}
              busyKey={busyKey}
              error={error}
              setBusyKey={setBusyKey}
              setError={setError}
              onClose={closeDetail}
              onRefreshCaches={refreshCaches}
              onRefreshQuota={handleRefreshQuota}
              onOpenAdd={() => setAddOpen(true)}
            />
          ) : null}
          <AddAccountWindow
            open={addOpen}
            page={accountsPage}
            busy={busyKey === 'create'}
            onCreate={handleCreateAccount}
            onClose={() => setAddOpen(false)}
          />
        </>
      ) : null}
    </div>
  );
}
