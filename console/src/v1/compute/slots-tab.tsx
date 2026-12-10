import { slotOf, moveSlot, writableSlots } from './inline-policy';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useLocation, useSearchParams } from 'react-router';
import { deriveEffectiveTierSlots, type DispatchSlotName } from '@shared/dispatch-slots.ts';
import type { TierId } from '@shared/tiers.ts';
import { messageOf, post, put } from '@/lib/api';
import { ConfigProposalCard } from '@/components/config-proposal-card';
import { useI18n } from '@/lib/i18n';
import { accountMembers, effectiveSlots, resolveLogicalAccounts, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, configProposalsQuery, settingsQuery } from '@/lib/queries';
import type { AccountsAndMachines, ConfigProposalRecord } from '@/lib/types';
import { settingDestination } from '@/lib/setting-destination';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  V1Button,
  V1ConfirmDialog,
} from '../primitives.tsx';

const CONCURRENCY_OPTIONS = [null, ...Array.from({ length: 64 }, (_, i) => i + 1)];

// Unified concurrency cap control: single-member `<select>` and multi-member `<details>` share
// exact height, border, width, and elevation so `[首选][后备][停用]` aligns identically on every row.
function MemberCaps({ account, draft, onEdit, disabled }: {
  account: ResolvedLogicalAccount; draft: Record<string, number | null>; disabled: boolean;
  onEdit(ids: string[], cap: number | null): void;
}) {
  const { t } = useI18n();
  const members = accountMembers(account);
  const [checked, setChecked] = useState<string[]>([]);
  const caps = new Set(members.map(m => m.id in draft ? draft[m.id] : m.cap));
  const cap = [...caps][0];
  const targets = members.length === 1 ? [members[0]!.id] : checked;
  const select = (
    <div className="relative w-full">
      <select
        aria-label={t('w3b.compute.cap')}
        disabled={disabled || !targets.length}
        className="h-7 w-full cursor-pointer appearance-none rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-elevated)] pl-2.5 pr-7 text-xs text-[var(--fg-primary)] tabular-nums transition-colors duration-[75ms] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
        value={members.length === 1 ? String(cap ?? '') : 'choose'}
        onChange={e => onEdit(targets, e.target.value === '' ? null : Number(e.target.value))}>
        {members.length > 1 && <option value="choose" disabled>{t('w3b.compute.checked', { n: checked.length })}</option>}
        {[...new Set([...CONCURRENCY_OPTIONS, ...members.map(m => m.cap)])].map(n =>
          <option key={String(n)} value={String(n ?? '')}>{n ?? t('v1b3.compute.slotsUnlimitedCap')}</option>)}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]" aria-hidden="true" />
    </div>
  );

  if (members.length === 1) {
    return <div data-slot="slot-member-cap" className="w-full">{select}</div>;
  }

  return (
    <details data-slot="slot-member-cap" className="group/cap min-w-0 w-full text-xs">
      <summary className="flex h-7 w-full cursor-pointer list-none items-center justify-between gap-1.5 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)] tabular-nums transition-colors duration-[75ms] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 truncate">
          {caps.size > 1
            ? t('w3b.compute.mixed', { n: members.length })
            : t('w3b.compute.caps', { cap: cap ?? t('v1b3.compute.slotsUnlimitedCap'), n: members.length })}
        </span>
        <ChevronDown className="size-3.5 flex-none text-[var(--fg-tertiary)] transition-transform duration-100 group-open/cap:rotate-180" aria-hidden="true" />
      </summary>
      <fieldset
        disabled={disabled}
        className="mt-2 grid gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2.5"
      >
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--fg-primary)]">
          <input type="checkbox" className="accent-[var(--cta-bg)]" checked={checked.length === members.length} onChange={e => setChecked(e.target.checked ? members.map(m => m.id) : [])} />
          <span>{t('w3b.compute.all')}</span>
        </label>
        {members.map(m => (
          <label key={m.id} className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--fg-secondary)]">
            <input
              type="checkbox"
              aria-label={m.name}
              className="accent-[var(--cta-bg)]"
              checked={checked.includes(m.id)}
              onChange={e => setChecked(e.target.checked ? [...checked, m.id] : checked.filter(id => id !== m.id))}
            />
            <span className="truncate">{m.name} · {String((m.id in draft ? draft[m.id] : m.cap) ?? t('v1b3.compute.slotsUnlimitedCap'))}</span>
          </label>
        ))}
        {select}
      </fieldset>
    </details>
  );
}

function DraftGuard() {
  const { t } = useI18n();
  const blocker = useBlocker(true);
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, []);
  return <V1ConfirmDialog open={blocker.state === 'blocked'} title={t('proj.settings.unsavedBarText')}
    description="" confirmLabel={t('w3b.agent.discard')}
    onConfirm={() => blocker.proceed?.()} onClose={() => blocker.reset?.()} />;
}

function SlotLaneStrip({
  accounts,
  page,
  tier,
  changes,
  resets,
}: {
  accounts: ResolvedLogicalAccount[];
  page?: AccountsAndMachines;
  tier: TierId;
  changes?: Partial<Record<TierId, Record<string, DispatchSlotName>>>;
  resets?: Partial<Record<TierId, boolean>>;
}) {
  const { t } = useI18n();
  const groups = resets?.[tier]
    ? deriveEffectiveTierSlots(accounts.map(a => a.slotKey), undefined)
    : effectiveSlots(accounts, page, tier);
  for (const [key, slot] of Object.entries(changes?.[tier] ?? {})) moveSlot(groups, key, slot);
  return (
    <div data-slot="slot-matrix" className="compute-slot-strip">
      {(['p1', 'p2', 'off'] as const).map(position => (
        <div key={position} className="compute-slot-lane">
          <h3>
            <span>{position === 'p1' ? `P1 · ${t('w3b.compute.p1')}` : position === 'p2' ? `P2 · ${t('w3b.compute.p2')}` : t('v1.dispatch.slotOff')}</span>
            <small className="tabular-nums">{groups[position].length}</small>
          </h3>
          {groups[position].length > 0 ? (
            <ol>
              {groups[position].map(key => {
                const account = accounts.find(a => a.slotKey === key);
                const label = humanizeDisplayPath(account?.name ?? key);
                return <li key={key} title={label}>{label}</li>;
              })}
            </ol>
          ) : (
            <span className="text-[11px] text-[var(--fg-faint)]">—</span>
          )}
        </div>
      ))}
    </div>
  );
}

export function ComputeSlotsTab({
  accountsPage,
}: {
  accountsPage: AccountsAndMachines | undefined;
}) {
  const { t } = useI18n();
  const client = useQueryClient();

  const [params] = useSearchParams();
  const marked = params.get('setting');
  const { key: navigationKey } = useLocation();
  const autoApply = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const control = marked === 'config.agentAutoApply' ? autoApply.current : null;
    control?.focus();
    control?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [marked, navigationKey]);

  const settingsRes = useQuery({ ...settingsQuery, retry: false });
  const proposalsQuery = useQuery(configProposalsQuery);

  const logicalAccounts = useMemo(
    () => (accountsPage ? resolveLogicalAccounts(accountsPage) : []),
    [accountsPage],
  );

  const [activeTier, setActiveTier] = useState<TierId>('standard');
  const [changes, setChanges] = useState<Partial<Record<TierId, Record<string, DispatchSlotName>>>>({});
  const [resets, setResets] = useState<Partial<Record<TierId, boolean>>>({});
  const [caps, setCaps] = useState<Record<string, number | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Proposal revert confirmation
  const [revertProposal, setRevertProposal] = useState<ConfigProposalRecord | null>(null);

  const saved = effectiveSlots(logicalAccounts, accountsPage, activeTier);
  const effective = resets[activeTier] ? deriveEffectiveTierSlots(logicalAccounts.map(a => a.slotKey), undefined) : saved;

  const members = logicalAccounts.flatMap(accountMembers);
  const capChanges = Object.entries(caps).filter(([id, cap]) => members.some(m => m.id === id && m.cap !== cap));
  const changeCount = Object.values(changes).reduce((n, value) => n + Object.keys(value).length, 0)
    + Object.values(resets).filter(Boolean).length + capChanges.length;

  const settings = settingsRes.data?.settings ?? [];
  const warnPercent = useMemo(() => {
    const raw = settings.find((s) => s.key === 'quota.warnPercent')?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 85;
  }, [settings]);
  const maxRunsPerMachine = useMemo(() => {
    const raw = settings.find((s) => s.key === 'dispatch.maxRunsPerMachine')?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  }, [settings]);

  async function applyChanges() {
    if (busy || !accountsPage) return;
    setBusy('policy');
    setError(null);
    setNotice(null);
    let version = accountsPage.dispatch_config_version;
    try {
      for (const tier of ['standard', 'light'] as const) {
        if (!resets[tier] && !Object.keys(changes[tier] ?? {}).length) continue;
        const groups = writableSlots(logicalAccounts, accountsPage, tier);
        for (const [key, slot] of Object.entries(changes[tier] ?? {})) {
          moveSlot(groups, key, slot);
        }
        const result = await put<{ dispatch_config_version: string }>('/api/dispatch/slots',
          { tier, ...(resets[tier] ? { reset: true } : groups), config_version: version });
        version = result.dispatch_config_version;
        setChanges(prev => ({ ...prev, [tier]: {} }));
        setResets(prev => ({ ...prev, [tier]: false }));
      }
      for (const [id, cap] of capChanges) {
        const reply = await put<{ login_id: string; max_runs: number | null }>(`/api/logins/${encodeURIComponent(id)}/max-runs`, { max_runs: cap });
        if (reply.login_id !== id || reply.max_runs !== cap) throw new Error(t('w3b.compute.readback'));
      }
      const refreshed = await client.fetchQuery({ ...accountsQuery, staleTime: 0 });
      const read = resolveLogicalAccounts(refreshed).flatMap(accountMembers);
      for (const [id, cap] of capChanges) {
        if (!read.some(m => m.id === id && m.cap === cap)) throw new Error(t('w3b.compute.verify', { name: members.find(m => m.id === id)!.name }));
      }
      setCaps({});
      setNotice(t('v1b3.compute.slotsSaved'));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      await invalidateDomains(client, ['accounts']);
      setBusy(null);
    }
  }

  async function saveSettingValue(key: string, value: unknown): Promise<boolean> {
    if (busy) return false;
    setBusy(`set:${key}`);
    setError(null);
    try {
      await put(`/api/settings/${encodeURIComponent(key)}`, { value });
      await invalidateDomains(client, ['settings']);
      return true;
    } catch (err) {
      setError(messageOf(err));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function handleProposalAction(id: string, action: 'approve' | 'reject' | 'revert'): Promise<void> {
    if (busy) return;
    setBusy(`prop:${id}`);
    setError(null);
    try {
      await post(`/api/config-proposals/${encodeURIComponent(id)}/${action}`, {});
      setRevertProposal(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: configProposalsQuery.queryKey }),
        invalidateDomains(client, ['accounts', 'settings']),
      ]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  const proposals = proposalsQuery.data?.proposals ?? [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const decidedProposals = proposals.filter((p) => p.status !== 'pending');

  return (
    <div data-slot="v1-compute-slots" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[var(--content-max)] flex-col divide-y divide-[var(--border-subtle)] px-4 py-5 sm:px-6 wide:px-8">
        {changeCount > 0 && <DraftGuard />}
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
            {notice}
          </p>
        ) : null}

        {/* Section 1: Full-width standard / light × P1 / P2 / off Slot Orchestration */}
        <section className="flex flex-col gap-4 pb-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.slotsTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.compute.slotsDesc')}</p>
            </div>
            <div className="flex items-center gap-2">
              <div
                role="group"
                aria-label={t('v1.dispatch.tierSwitchAria')}
                className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
              >
                {(['standard', 'light'] as const).map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    aria-pressed={activeTier === tier}
                    onClick={() => setActiveTier(tier)}
                    className={cn(
                      'h-6 cursor-pointer rounded-[var(--radius-v1-xs)] px-2.5 text-xs font-medium transition-[background-color,color] duration-[75ms]',
                      activeTier === tier
                        ? 'bg-[var(--surface-elevated)] text-[var(--fg-primary)] shadow-[var(--shadow-card)]'
                        : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                    )}
                  >
                    {tier === 'standard' ? t('v1.dispatch.tierStandard') : t('v1.dispatch.tierLight')}
                  </button>
                ))}
              </div>
              <V1Button size="sm" variant="ghost" disabled={Boolean(busy) || !accountsPage?.dispatch_slots?.[activeTier]} onClick={() => {
                setResets(prev => ({ ...prev, [activeTier]: true }));
                setChanges(prev => ({ ...prev, [activeTier]: {} }));
              }}>
                {t('v1b3.compute.slotsResetBtn')}
              </V1Button>
            </div>
          </div>

          <SlotLaneStrip accounts={logicalAccounts} page={accountsPage} tier={activeTier} changes={changes} resets={resets} />

          <div
            data-slot="v1-compute-slot-rows"
            className="overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] shadow-[var(--shadow-card)] divide-y divide-[var(--border-subtle)]"
          >
            {logicalAccounts.map((acc) => {
              const assigned = changes[activeTier]?.[acc.slotKey] ?? slotOf(effective, acc.slotKey);
              return (
                <div
                  key={acc.key}
                  data-slot-row={acc.key}
                  className="grid grid-cols-1 items-start gap-3 px-4 py-3 text-xs transition-colors duration-[75ms] hover:bg-[var(--bg-hover)] sm:grid-cols-[minmax(0,1fr)_auto_12.5rem]"
                >
                  <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium text-[var(--fg-primary)]">{humanizeDisplayPath(acc.slotTitle || acc.name)}</span>
                    <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                      {acc.providerLabel}
                    </span>
                    <span className="text-[11px] text-[var(--fg-tertiary)]">{humanizeDisplayPath(acc.slotScopeShort)}</span>
                  </div>

                  <div
                    role="radiogroup"
                    aria-label={`${acc.name} ${activeTier}`}
                    data-slot="slot-position-group"
                    className="inline-flex h-7 w-fit items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
                  >
                    {(['p1', 'p2', 'off'] as const).map((slot) => (
                      <button
                        key={slot}
                        type="button"
                        role="radio"
                        aria-checked={assigned === slot}
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setResets(prev => ({ ...prev, [activeTier]: false }));
                          setChanges(prev => {
                            const next = { ...prev[activeTier], [acc.slotKey]: slot };
                            if (slot === slotOf(saved, acc.slotKey)) delete next[acc.slotKey];
                            return { ...prev, [activeTier]: next };
                          });
                        }}
                        className={cn(
                          'h-6 cursor-pointer rounded-[var(--radius-v1-xs)] px-2.5 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                          assigned === slot
                            ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                            : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                        )}
                      >
                        {slot === 'p1' ? t('w3b.compute.p1') : slot === 'p2' ? t('w3b.compute.p2') : t('v1.dispatch.slotOff')}
                      </button>
                    ))}
                  </div>

                  <div className="w-full sm:w-[12.5rem]">
                    <MemberCaps account={acc} disabled={Boolean(busy)} draft={caps}
                      onEdit={(ids, cap) => setCaps(prev => ({ ...prev, ...Object.fromEntries(ids.map(id => [id, cap])) }))} />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Threshold & per-machine cap strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 pt-1 text-xs text-[var(--fg-secondary)]">
            <Link className="underline" to={settingDestination('quota.warnPercent')}>{t('w3b.compute.threshold', { pct: 100 - warnPercent })}</Link>
            <Link className="underline" to={settingDestination('dispatch.maxRunsPerMachine')}>{t('v1b3.compute.slotsMachineCapLabel')} · {maxRunsPerMachine || t('v1b3.compute.slotsUnlimitedCap')}</Link>
          </div>
        </section>

        <div className="sticky bottom-0 z-10 flex justify-end border-y border-[var(--border-section)] bg-[var(--surface-primary)] py-3">
          <V1Button variant="primary" disabled={Boolean(busy) || changeCount === 0} onClick={() => void applyChanges()}>{t('w3b.compute.apply', { n: changeCount })}</V1Button>
        </div>

        {/* Section 2: Config Tuning Proposals (pending expanded, decided folded by default) */}
        <section data-slot="v1-compute-proposals" className="flex flex-col gap-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 text-[var(--fg-tertiary)]" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.proposalsTitle')}</h2>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--fg-secondary)]">
              <input
                type="checkbox"
                ref={autoApply}
                checked={Boolean(proposalsQuery.data?.agent_auto_apply)}
                disabled={Boolean(busy)}
                onChange={(event) => void saveSettingValue('config.agentAutoApply', event.target.checked)}
                className="accent-[var(--cta-bg)]"
              />
              <span>{t('v1b3.compute.proposalsAutoApply')}</span>
            </label>
          </div>

          {pendingProposals.length === 0 && decidedProposals.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.proposalsEmpty')}</p>
          ) : (
            <div className="flex flex-col gap-3">
              {pendingProposals.length > 0 ? (
                pendingProposals.map((prop) => (
                  <ConfigProposalCard
                    key={prop.id}
                    proposal={prop}
                    variant="card"
                    busy={Boolean(busy)}
                    onApprove={() => void handleProposalAction(prop.id, 'approve')}
                    onReject={() => void handleProposalAction(prop.id, 'reject')}
                  />
                ))
              ) : (
                <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.proposalsPendingEmpty')}</p>
              )}

              {decidedProposals.length > 0 ? (
                <details
                  data-slot="v1-compute-decided-proposals"
                  className="group/decided rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-2.5 shadow-[var(--shadow-card)]"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 py-0.5 text-xs font-medium text-[var(--fg-secondary)] select-none hover:text-[var(--fg-primary)] [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className="size-3.5 flex-none text-[var(--fg-tertiary)] transition-transform duration-100 group-open/decided:rotate-90"
                      aria-hidden="true"
                    />
                    <span>{t('v1b3.compute.proposalsDecidedToggle', { count: decidedProposals.length })}</span>
                  </summary>
                  <div className="mt-3 flex flex-col gap-3 border-t border-[var(--border-subtle)] pt-3">
                    {decidedProposals.map((prop) => (
                      <ConfigProposalCard
                        key={prop.id}
                        proposal={prop}
                        variant="card"
                        busy={Boolean(busy)}
                        onRevert={prop.status === 'applied' || prop.status === 'auto_applied' ? () => setRevertProposal(prop) : undefined}
                      />
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          )}
        </section>
      </div>

      <V1ConfirmDialog
        open={Boolean(revertProposal)}
        title={t('v1b3.compute.proposalsRevertTitle')}
        description={t('v1b3.compute.proposalsRevertDesc')}
        confirmLabel={t('v1b3.compute.proposalsRevertConfirm')}
        destructive
        busy={Boolean(busy)}
        onConfirm={async () => {
          if (revertProposal) await handleProposalAction(revertProposal.id, 'revert');
        }}
        onClose={() => setRevertProposal(null)}
      />
    </div>
  );
}
