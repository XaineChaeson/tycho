// Accounts & Quota tab inside Compute & Models (`#/v1/compute`).
// Reuses `lib/logical-accounts.ts`, renders 5h/7d REMAINING % (`未读到` when absent),
// `gateway_unlimited` badges, 401 re-login, 429 with vs without retry window, and OAuth/Add flows.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Infinity as InfinityIcon,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { formatSpecialQuotaWindow, remainingPercent } from '@shared/labels.ts';
import type { ProviderDraft } from '@shared/provider-form.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import type { QuotaLogin } from '@shared/usage.ts';
import { formatResetCountdown } from '@/components/account-quota-popover';
import { AddAccountWindow } from '@/components/add-account';
import { Field, Problem } from '@/components/bits';
import { ReloginWindow, type LoginTarget } from '@/components/claude-login';
import { CodexReloginWindow } from '@/components/codex-login';
import { LoginEditor } from '@/components/login-form';
import { LineFields, sendableLine } from '@/components/provider-steps';
import { Button } from '@/components/ui/button';
import { Dialog, DialogActions, DialogContent, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { accountBody, formOf, tierEditorOf, tierRefusal, withField, type AccountForm, type TierProblem, type TierRow } from '@/lib/accounts';
import { ApiError, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { effectiveSlots, resolveLogicalAccounts, type ResolvedLogicalAccount, type UsageFigure } from '@/lib/logical-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery } from '@/lib/queries';
import type { Account, AccountsAndMachines } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
} from '../primitives.tsx';
import './accounts.css';
import { AccountMembers } from './account-members';
import { quotaQuery } from '../queries.ts';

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

function findWindow(usage: readonly UsageFigure[], kind: '5h' | '7d'): UsageFigure | null {
  for (const fig of usage) {
    const w = fig.window.toLowerCase();
    if (kind === '5h' && (w === '5h' || w.includes('5h') || w.includes('five_hour'))) return fig;
    if (kind === '7d' && (w === '7d' || w.includes('7d') || w.includes('seven_day') || w.includes('week'))) return fig;
  }
  return null;
}

function QuotaCell({
  figure,
  unlimited,
  knownAbsent = false,
  t,
}: {
  figure: UsageFigure | null;
  unlimited: { spent: string | null } | null;
  knownAbsent?: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  if (unlimited) {
    return (
      <V1Badge tone="neutral">
        <InfinityIcon className="size-3" aria-hidden="true" />
        <span>
          {unlimited.spent
            ? t('v1b3.compute.quotaUnlimitedSpent', { spent: unlimited.spent })
            : t('v1b3.compute.quotaUnlimited')}
        </span>
      </V1Badge>
    );
  }
  if (!figure || !Number.isFinite(figure.used)) {
    return <span className="text-xs text-[var(--fg-tertiary)]">{t(knownAbsent ? 'w3b.compute.missing' : 'v1b3.compute.quotaUnread')}</span>;
  }
  const rem = remainingPercent(figure.used);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--surface-muted)]" aria-hidden="true">
          <div className="h-full rounded-full bg-[var(--fg-primary)]" style={{ width: `${Math.max(0, Math.min(100, rem))}%` }} />
        </div>
        <span className="font-mono text-xs font-medium text-[var(--fg-primary)] tabular-nums">
          {rem}%
        </span>
      </div>
      {figure.resets_at ? (
        <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums" title={fullTime(figure.resets_at)}>
          {formatResetCountdown(figure.resets_at)}
        </span>
      ) : null}
    </div>
  );
}

export function ComputeAccountsTab({
  accountsPage, onPolicy,
}: {
  onPolicy(): void;
  accountsPage: AccountsAndMachines | undefined;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data: quotaPage } = useQuery({ ...quotaQuery, retry: false });

  const detailTrigger = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  function openDetail(key: string, trigger: HTMLButtonElement) {
    detailTrigger.current = trigger;
    setDetailKey(key);
    setCheckResult(null);
  }
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [checkResult, setCheckResult] = useState<{ target: string; at: string; output: string } | null>(null);
  const [executorFilter, setExecutorFilter] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [reloginPageTarget, setReloginPageTarget] = useState<Extract<LoginTarget, { mode: 'relogin' }> | null>(null);
  const [reloginDeviceTarget, setReloginDeviceTarget] = useState<Extract<LoginTarget, { mode: 'relogin' }> | null>(null);
  const [editingAccount, setEditingAccount] = useState<{ account: Account; form: AccountForm; line?: ProviderDraft; error: string | null; tierProblem: TierProblem | null } | null>(null);
  const [tokenAccount, setTokenAccount] = useState<{ account: Account; value: string; error: string | null } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ id: string; name: string; forceInfo?: { queued: number; active: number } } | null>(null);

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
      (!search || [a.name, ...a.machines.map(m => m.machine.host), ...a.pools.map(p => p.pool_name)].join(' ').toLowerCase().includes(search.toLowerCase()))),
    [logicalAccounts, executorFilter, search],
  );

  const detail = logicalAccounts.find(account => account.key === detailKey);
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

  async function handleRetryEarly(acc: ResolvedLogicalAccount): Promise<void> {
    if (busyKey) return;
    setBusyKey(`retry:${acc.key}`);
    setError(null);
    try {
      if (acc.centralAccount) {
        await post(`/api/accounts/${encodeURIComponent(acc.centralAccount.id)}/retry`, {});
      } else {
        await post(`/api/logins/${encodeURIComponent(acc.refreshLoginId)}/retry`, {});
      }
      await refreshCaches();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCheckAccount(accountId: string): Promise<void> {
    if (busyKey) return;
    setBusyKey(`check:${accountId}`);
    setError(null);
    try {
      const reply = await post<Record<string, unknown>>(`/api/accounts/${encodeURIComponent(accountId)}/check`, {});
      const { account_id, ...result } = reply;
      setCheckResult({ target: accountId, at: new Date().toISOString(), output: JSON.stringify(result, null, 2) });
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

  async function handleSaveEditAccount(): Promise<void> {
    if (!editingAccount || !accountsPage || busyKey) return;
    const { account, form, line } = editingAccount;
    const providerForm = accountsPage.provider_forms?.[account.executor];
    const providerDraft = line && providerForm ? sendableLine(line, providerForm) : undefined;
    const lineRoute = providerDraft && providerForm
      ? providerForm.lines.find((l) => l.id === providerDraft.line)?.route
      : undefined;
    const editor = tierEditorOf(accountsPage.tier_forms, account.executor);
    const tiers = lineRoute
      ? withField(form.tiers, editor, 'provider', lineRoute)
      : form.tiers;
    const problem = tierRefusal(tiers, editor);
    if (problem) {
      setEditingAccount((prev) => (prev ? { ...prev, tierProblem: problem, error: null } : null));
      return;
    }
    const nextForm: AccountForm = { ...form, tiers };
    setBusyKey(`edit:${account.id}`);
    setEditingAccount((prev) => (prev ? { ...prev, error: null, tierProblem: null } : null));
    try {
      await put(
        `/api/accounts/${encodeURIComponent(account.id)}`,
        { ...accountBody(nextForm, accountsPage.permission_modes?.[account.executor] ?? [], providerDraft), config_version: account.config_version },
      );
      setEditingAccount(null);
      await refreshCaches();
    } catch (err) {
      setEditingAccount((prev) => (prev ? { ...prev, error: messageOf(err) } : null));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveCredential(): Promise<void> {
    if (!tokenAccount || busyKey) return;
    const { account, value } = tokenAccount;
    setBusyKey(`cred:${account.id}`);
    setTokenAccount((prev) => (prev ? { ...prev, error: null } : null));
    try {
      await put(`/api/accounts/${encodeURIComponent(account.id)}/credential`, { value });
      setTokenAccount(null);
      await refreshCaches();
    } catch (err) {
      setTokenAccount((prev) => (prev ? { ...prev, error: messageOf(err) } : null));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRemove(): Promise<void> {
    if (!removeTarget || busyKey) return;
    setBusyKey(`remove:${removeTarget.id}`);
    setError(null);
    try {
      const qs = removeTarget.forceInfo ? '?confirm=1' : '';
      await del(`/api/accounts/${encodeURIComponent(removeTarget.id)}${qs}`);
      setRemoveTarget(null);
      await refreshCaches();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !removeTarget.forceInfo) {
        const body = err.body as { queued_tasks?: number; active_runs?: number } | undefined;
        setRemoveTarget({
          ...removeTarget,
          forceInfo: {
            queued: body?.queued_tasks ?? 0,
            active: body?.active_runs ?? 0,
          },
        });
      } else {
        setError(messageOf(err));
      }
    } finally {
      setBusyKey(null);
    }
  }

  function openRelogin(acc: ResolvedLogicalAccount): void {
    if (!acc.centralAccount || !accountsPage) return;
    setDetailKey(null);
    const offers = accountsPage.account_logins?.[acc.executor] ?? [];
    const target: Extract<LoginTarget, { mode: 'relogin' }> = {
      mode: 'relogin',
      account: acc.centralAccount.id,
      name: acc.centralAccount.name,
    };
    if (offers.some((o) => o.way === 'device')) {
      setReloginDeviceTarget(target);
    } else if (offers.some((o) => o.way === 'page')) {
      setReloginPageTarget(target);
    } else {
      setAddOpen(true);
    }
  }

  function scopeText(acc: ResolvedLogicalAccount): string {
    if (acc.uiKind === 'central') return t('v1b3.compute.scopeCentral');
    if (acc.uiKind === 'pool') return t('v1b3.compute.scopePool');
    if (acc.uiKind === 'group') return t('v1b3.compute.scopeGroup', { count: acc.memberLoginIds.length });
    return t('v1b3.compute.scopeMachine', { count: Math.max(1, acc.machines.length) });
  }

  const anyReading = Boolean(quotaPage?.logins.some((l) => l.read?.reading));

  return (
    <div data-slot="v1-compute-accounts" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full flex-col gap-5 px-4 py-4 sm:px-6 wide:px-10">
        {/* Compact toolbar */}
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

          <div className="flex items-center gap-2">
            <V1Button
              size="sm"
              variant="secondary"
              disabled={Boolean(busyKey) || anyReading}
              onClick={() => void handleRefreshQuota()}
            >
              <RefreshCw className={cn('size-3.5', (busyKey === 'refresh:all' || anyReading) && 'motion-safe:animate-spin')} aria-hidden="true" />
              <span>{busyKey === 'refresh:all' || anyReading ? t('v1b3.compute.refreshing') : t('v1b3.compute.refreshAllBtn')}</span>
            </V1Button>
            <V1Button size="sm" variant="secondary" onClick={onPolicy}>{t('w3b.compute.order')}</V1Button>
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

        {logicalAccounts.length > 5 && <Input aria-label={t('w3b.compute.find')} placeholder={t('w3b.compute.find')} type="search" value={search} onChange={e => setSearch(e.target.value)} />}
        {visibleAccounts.length === 0 ? (
          <V1Empty
            icon={<KeyRound className="size-6" strokeWidth={1.4} />}
            title={t('v1b3.compute.emptyAccountsTitle')}
            description={t('v1b3.compute.emptyAccountsDesc')}
            action={accountsPage ? (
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
            className="compute-account-table overflow-x-auto border-y border-[var(--border-subtle)]"
          >
            <table className="w-full border-collapse text-left text-xs" onKeyDown={event => {
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('th[scope="row"] button'));
              const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
              if (at < 0) return;
              event.preventDefault();
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : at + (event.key === 'ArrowUp' ? -1 : 1);
              buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
            }}>
              <thead className="sticky top-0 bg-[var(--surface-primary)]">
                <tr className="border-b border-[var(--border-section)] text-[11px] font-medium text-[var(--fg-tertiary)]">
                  <th scope="col" className="py-2.5 pr-4 pl-2 font-medium">{t('v1b3.compute.colAccount')}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{t('v1b3.compute.colScope')}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{t('v1b3.compute.colRemain5h')}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{t('v1b3.compute.colRemain7d')}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{t('v1b3.compute.colStatus')}</th>
                  <th scope="col" className="py-2.5 pr-2 pl-3 text-right font-medium">{t('v1b3.compute.colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {visibleAccounts.map((acc) => {
                  const qRow = quotaByLoginId.get(acc.refreshLoginId)
                    ?? acc.memberLoginIds.map((id) => quotaByLoginId.get(id)).find(Boolean);
                  const readInfo = qRow?.read;
                  const unlimited = parseGatewayUnlimited(acc.usage);
                  const win5h = findWindow(acc.usage, '5h');
                  const win7d = findWindow(acc.usage, '7d');
                  const isMissingCred = acc.centralAccount?.credential === 'missing';
                  const is401 = (!isMissingCred && acc.needsRelogin) || acc.centralAccount?.credential === 'rejected';
                  const has429Window = Boolean(
                    acc.resting && acc.restUntil
                    || (readInfo?.limited && readInfo.retry_at),
                  );
                  const has429NoWindow = Boolean(!has429Window && readInfo?.limited && !readInfo.retry_at);
                  const retryTime = acc.restUntil ?? readInfo?.retry_at ?? null;
                  const offline = !acc.onlineMachines.length && !acc.centralAccount;
                  const balance = acc.usage.filter(w => /^(balance|bonus_balance|api_balance):/.test(w.window));

                  return (
                    <tr key={acc.key} data-account-key={acc.key} className="transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)]">
                      <th scope="row" className="py-3 pr-4 pl-2 align-top font-normal">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <button type="button" className="cursor-pointer text-left font-medium text-[var(--fg-primary)] hover:underline" onClick={event => openDetail(acc.key, event.currentTarget)}>{acc.name}</button>
                            <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                              {acc.providerLabel}
                            </span>
                            {acc.planLabel ? (
                              <span className="text-[11px] text-[var(--fg-tertiary)]">{acc.planLabel}</span>
                            ) : null}
                          </div>
                          {balance.map(w => <span key={w.window}>{formatSpecialQuotaWindow(w.window, w.used)}</span>)}
                          {acc.accountLabel ? (
                            <span className="font-mono text-[11px] text-[var(--fg-tertiary)]">{acc.accountLabel}</span>
                          ) : null}
                        </div>
                      </th>

                      <td className="px-3 py-3 align-top text-[var(--fg-secondary)]">
                        <div className="flex flex-col gap-0.5">
                          <span>{scopeText(acc)}</span>
                          {acc.route ? (
                            <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)]">{acc.route}</span>
                          ) : null}
                          {acc.centralAccount?.provider && accountsPage?.provider_forms?.[acc.executor] ? (() => {
                            const prov = acc.centralAccount!.provider!;
                            const lineLabel = accountsPage.provider_forms![acc.executor]!.lines.find((l) => l.id === prov.line)?.label ?? prov.line;
                            const baseURL = typeof prov.baseURL === 'string' && prov.baseURL.trim() ? prov.baseURL.trim() : null;
                            return (
                              <span className="text-[10.5px] text-[var(--fg-tertiary)]">
                                {baseURL ? `${lineLabel} · ${baseURL}` : lineLabel}
                              </span>
                            );
                          })() : null}
                        </div>
                      </td>

                      {unlimited ? (
                        <td colSpan={2} className="px-3 py-3 align-top">
                          <QuotaCell figure={null} unlimited={unlimited} t={t} />
                        </td>
                      ) : (
                        <>
                          <td className="px-3 py-3 align-top">
                            <QuotaCell figure={win5h} knownAbsent={acc.usage.length > 0 && !readInfo?.failure} unlimited={null} t={t} />
                          </td>
                          <td className="px-3 py-3 align-top">
                            <QuotaCell figure={win7d} knownAbsent={acc.usage.length > 0 && !readInfo?.failure} unlimited={null} t={t} />
                          </td>
                        </>
                      )}

                      <td className="px-3 py-3 align-top">
                        <div className="flex flex-col items-start gap-1">
                          {offline ? <span>{t('w3b.compute.offline')} {acc.machines[0] && <a href={'#/compute?machine=' + encodeURIComponent(acc.machines[0].machine.id)}>{t('w3b.compute.viewMachine', { name: acc.machines[0].machine.host })}</a>}</span> : is401 ? (
                            <V1Badge tone="failed">
                              <AlertTriangle className="size-3" aria-hidden="true" />
                              <span>{t('v1b3.compute.statusRelogin')}</span>
                            </V1Badge>
                          ) : isMissingCred ? (
                            <V1Badge tone="waiting">{t('v1b3.compute.statusMissingCred')}</V1Badge>
                          ) : has429Window && retryTime ? (
                            <V1Badge tone="waiting" className="tabular-nums" title={fullTime(retryTime)}>
                              {t('v1b3.compute.status429Window', { time: formatTime(retryTime) })}
                            </V1Badge>
                          ) : has429NoWindow ? (
                            <V1Badge tone="neutral">
                              {t('v1b3.compute.status429NoWindow')}
                            </V1Badge>
                          ) : (
                            <V1Badge tone="neutral">{t('v1b3.compute.statusReady')}</V1Badge>
                          )}
                          {readInfo?.failure ? (
                            <span className="max-w-[220px] text-[11px] text-[var(--state-failed)] wrap-anywhere">
                              {readInfo.failure}
                            </span>
                          ) : null}
                        </div>
                      </td>

                      <td className="py-3 pr-2 pl-3 align-top text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          <V1Button size="xs" variant="ghost" aria-label={t('w3b.compute.details') + ' · ' + acc.name} onClick={event => openDetail(acc.key, event.currentTarget)}>{t('w3b.compute.details')}</V1Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {accountsPage ? (
        <>
          <Sheet open={Boolean(detail)} onOpenChange={open => { if (!open) setDetailKey(null); }}>
            {detail && <SheetContent title={detail.name} onCloseAutoFocus={event => {
              event.preventDefault();
              setDetailKey(current => current === detail.key ? null : current);
              (detailTrigger.current?.isConnected ? detailTrigger.current : filterButton.current)?.focus();
            }} className="sm:max-w-[38rem]">
              <div className="grid min-w-0 gap-4 text-sm">
                <p>{[detail.providerLabel, scopeText(detail), detail.planLabel].filter(Boolean).join(' · ')}</p>
                <div className="flex flex-wrap gap-5">
                  {(['5h', '7d'] as const).map(w => <div key={w}><span>{w}</span><QuotaCell figure={findWindow(detail.usage, w)} unlimited={null} t={t} /></div>)}
                  {detail.usage.map(w => { const label = formatSpecialQuotaWindow(w.window, w.used); return label ? <span key={w.window}>{label}</span> : null; })}
                </div>
                <p>{(['standard', 'light'] as const).map(tier => {
                  const slots = effectiveSlots(logicalAccounts, accountsPage, tier);
                  return t(tier === 'light' ? 'v1.dispatch.tierLight' : 'v1.dispatch.tierStandard') + ' · ' +
                    t(slots.off.includes(detail.slotKey) ? 'v1.dispatch.slotOff' : slots.p1.includes(detail.slotKey) ? 'w3b.compute.p1' : 'w3b.compute.p2');
                }).join('　')}</p>
                <AccountMembers key={detail.key} account={detail} page={accountsPage} onPolicy={onPolicy} refresh={refreshCaches} />
                <div className="flex flex-wrap gap-2">
                  {(() => { const acc = detail; return <>
                          {(() => {
                            const central = acc.centralAccount;
                            if (!central || !accountsPage) return null;
                            const offers = accountsPage.account_logins?.[acc.executor] ?? [];
                            const signInOffer = offers.find((o) => o.way === 'page' || o.way === 'device') ?? null;
                            const wantsRelogin = Boolean(
                              signInOffer
                              && (central.signed_in === true
                                || (central.signed_in == null && !offers.some((o) => o.way === 'key'))
                                || acc.needsRelogin),
                            );
                            const wantsKeyReplace = Boolean(
                              !wantsRelogin
                              && !central.signed_in
                              && (accountsPage.credential_executors ?? []).includes(acc.executor),
                            );
                            return (
                              <>
                                {wantsRelogin && signInOffer ? (
                                  <V1Button
                                    size="xs"
                                    variant={acc.needsRelogin ? 'primary' : 'ghost'}
                                    disabled={Boolean(busyKey) || !signInOffer.available}
                                    title={signInOffer.available ? undefined : signInOffer.why}
                                    onClick={() => openRelogin(acc)}
                                  >
                                    {t('acct.action.relogin')}
                                  </V1Button>
                                ) : null}
                                {wantsKeyReplace ? (
                                  <V1Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={Boolean(busyKey)}
                                    onClick={() => setTokenAccount({ account: central, value: '', error: null })}
                                  >
                                    {t('sh.labels.cred.typed.change')}
                                  </V1Button>
                                ) : null}
                              </>
                            );
                          })()}
                          {acc.resting ? (
                            <V1Button
                              size="xs"
                              variant="secondary"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleRetryEarly(acc)}
                            >
                              <RotateCcw className="size-3" aria-hidden="true" />
                              <span>{t('v1b3.compute.retryEarlyBtn')}</span>
                            </V1Button>
                          ) : null}
                          {!acc.needsRelogin ? (
                            <V1Button
                              size="xs"
                              variant="ghost"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleRefreshQuota(acc.refreshLoginId)}
                            >
                              <RefreshCw className={'size-3'} aria-hidden="true" />
                              <span>{t('v1b3.compute.refreshOneBtn')}</span>
                            </V1Button>
                          ) : null}
                          {acc.centralAccount ? (
                            <V1Button
                              size="xs"
                              variant="ghost"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleCheckAccount(acc.centralAccount!.id)}
                            >
                              {t('v1b3.compute.testBtn')}
                            </V1Button>
                          ) : null}
                          {acc.centralAccount ? (
                            <V1Button
                              size="xs"
                              variant="ghost"
                              disabled={Boolean(busyKey)}
                              onClick={() => setEditingAccount({
                                account: acc.centralAccount!,
                                form: formOf(acc.centralAccount!),
                                line: acc.centralAccount!.provider ?? undefined,
                                error: null,
                                tierProblem: null,
                              })}
                            >
                              <Pencil className="size-3" aria-hidden="true" />
                              <span>{t('common.edit')}</span>
                            </V1Button>
                          ) : null}
                          {acc.centralAccount ? (
                            <V1Button
                              size="icon"
                              variant="ghost"
                              className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                              aria-label={t('v1b3.compute.removeAccountBtn')}
                              onClick={() => setRemoveTarget({ id: acc.centralAccount!.id, name: acc.centralAccount!.name })}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            </V1Button>
                          ) : null}

                  </>; })()}
                </div>
                {checkResult?.target === detail.centralAccount?.id && checkResult && <div role="status"><p>{t('w3b.compute.probe')} · {detail.name} · {formatTime(checkResult.at)}</p><pre className="whitespace-pre-wrap wrap-anywhere">{checkResult.output}</pre></div>}
                {error && <Problem role="alert">{error}</Problem>}
              </div>
            </SheetContent>}
          </Sheet>
          <AddAccountWindow
            open={addOpen}
            page={accountsPage}
            busy={busyKey === 'create'}
            onCreate={handleCreateAccount}
            onClose={() => setAddOpen(false)}
          />
          <ReloginWindow
            target={reloginPageTarget}
            page={accountsPage}
            onClose={() => {
              setReloginPageTarget(null);
              void client.invalidateQueries({ queryKey: accountsQuery.queryKey });
            }}
          />
          <CodexReloginWindow
            target={reloginDeviceTarget}
            page={accountsPage}
            onClose={() => {
              setReloginDeviceTarget(null);
              void client.invalidateQueries({ queryKey: accountsQuery.queryKey });
            }}
          />
          <Sheet
            open={editingAccount !== null}
            onOpenChange={(open) => { if (!open && !busyKey) setEditingAccount(null); }}
          >
            {editingAccount ? (
              <SheetContent title={t('acct.sheet.editTitle', { name: editingAccount.account.name })}>
                <LoginEditor
                  account={editingAccount.account}
                  form={editingAccount.form}
                  saving={busyKey === `edit:${editingAccount.account.id}`}
                  busy={Boolean(busyKey)}
                  page={accountsPage}
                  problem={editingAccount.tierProblem}
                  {...(editingAccount.line && accountsPage.provider_forms?.[editingAccount.account.executor] ? {
                    hidden: ['provider'] as const,
                    before: (
                      <LineFields
                        form={accountsPage.provider_forms[editingAccount.account.executor]!}
                        draft={editingAccount.line}
                        disabled={Boolean(busyKey)}
                        onChange={(next) => setEditingAccount((prev) => (prev ? { ...prev, line: next } : null))}
                      />
                    ),
                  } : {})}
                  onEdit={(name, value) => setEditingAccount((prev) => {
                    if (!prev) return null;
                    return {
                      ...prev,
                      form: { ...prev.form, [name]: value as string & TierRow[] },
                      ...(name === 'tiers' ? { tierProblem: null } : {}),
                    };
                  })}
                  onSave={() => void handleSaveEditAccount()}
                  onCancel={() => setEditingAccount(null)}
                />
                {editingAccount.error ? <Problem role="alert" className="mt-3">{editingAccount.error}</Problem> : null}
              </SheetContent>
            ) : null}
          </Sheet>
          <Dialog
            open={tokenAccount !== null}
            onOpenChange={(open) => { if (!open && !busyKey) setTokenAccount(null); }}
          >
            {tokenAccount ? (
              <DialogContent
                title={t('acct.dialog.replaceCredTitle', { name: tokenAccount.account.name, label: t('sh.labels.cred.typed.label') })}
                description={t('acct.dialog.replaceCredDesc')}
              >
                <form
                  className="grid gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSaveCredential();
                  }}
                >
                  <Field label={t('sh.labels.cred.typed.label')} htmlFor="v1-replace-cred-input">
                    <Input
                      id="v1-replace-cred-input"
                      type="password"
                      autoFocus
                      autoComplete="off"
                      value={tokenAccount.value}
                      disabled={Boolean(busyKey)}
                      onChange={(event) => setTokenAccount((prev) => (prev ? { ...prev, value: event.target.value } : null))}
                    />
                  </Field>
                  {tokenAccount.error ? <Problem role="alert">{tokenAccount.error}</Problem> : null}
                  <DialogActions>
                    <Button type="button" variant="ghost" disabled={Boolean(busyKey)} onClick={() => setTokenAccount(null)}>
                      {t('common.cancel')}
                    </Button>
                    <Button type="submit" variant="primary" disabled={Boolean(busyKey) || tokenAccount.value.trim() === ''}>
                      {t('common.save')}
                    </Button>
                  </DialogActions>
                </form>
              </DialogContent>
            ) : null}
          </Dialog>
        </>
      ) : null}

      <V1ConfirmDialog
        open={Boolean(removeTarget)}
        title={t('v1b3.compute.removeAccountTitle', { name: removeTarget?.name ?? '' })}
        description={
          removeTarget?.forceInfo
            ? t('v1b3.compute.removeAccountForceDesc', {
              queued: removeTarget.forceInfo.queued,
              active: removeTarget.forceInfo.active,
            })
            : t('v1b3.compute.removeAccountDesc')
        }
        confirmLabel={t('v1b3.compute.removeAccountConfirm')}
        destructive
        busy={busyKey?.startsWith('remove:') ?? false}
        onConfirm={handleConfirmRemove}
        onClose={() => setRemoveTarget(null)}
      />
    </div>
  );
}
