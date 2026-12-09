import { slotOf, moveSlot, writableSlots } from './inline-policy';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Plus, RotateCcw, Sparkles, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useLocation, useSearchParams } from 'react-router';
import { deriveEffectiveTierSlots, type DispatchSlotName } from '@shared/dispatch-slots.ts';
import { formatTime } from '@shared/time.ts';
import type { TierId } from '@shared/tiers.ts';
import { api, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountMembers, effectiveSlots, resolveLogicalAccounts, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, configProposalsQuery, PAGE } from '@/lib/queries';
import type { AccountsAndMachines, ConfigProposalRecord, SettingsPage } from '@/lib/types';
import { settingDestination } from '@/lib/setting-destination';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath, V1Badge,
  V1Button,
  V1ConfirmDialog,

} from '../primitives.tsx';

const PRESET_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CONCURRENCY_OPTIONS = [null, ...Array.from({ length: 64 }, (_, i) => i + 1)];

export interface DispatchPresetEntry {
  tier: TierId;
  prefer_executor?: string | null;
}

type PresetMap = Record<string, DispatchPresetEntry>;

function parsePresetMap(raw: unknown): PresetMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: PresetMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    const tier: TierId = obj.tier === 'light' ? 'light' : 'standard';
    const prefer = typeof obj.prefer_executor === 'string' && obj.prefer_executor.trim()
      ? obj.prefer_executor.trim()
      : null;
    out[k] = { tier, ...(prefer ? { prefer_executor: prefer } : {}) };
  }
  return out;
}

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
  const select = <select aria-label={t('w3b.compute.cap')} disabled={disabled || !targets.length}
    value={members.length === 1 ? String(cap ?? '') : 'choose'}
    onChange={e => onEdit(targets, e.target.value === '' ? null : Number(e.target.value))}>
    {members.length > 1 && <option value="choose" disabled>{t('w3b.compute.checked', { n: checked.length })}</option>}
    {[...new Set([...CONCURRENCY_OPTIONS, ...members.map(m => m.cap)])].map(n =>
      <option key={String(n)} value={String(n ?? '')}>{n ?? t('v1b3.compute.slotsUnlimitedCap')}</option>)}
  </select>;
  if (members.length === 1) return select;
  return <details className="min-w-0 text-xs">
    <summary className="cursor-pointer">{caps.size > 1 ? t('w3b.compute.mixed', { n: members.length })
      : t('w3b.compute.caps', { cap: cap ?? t('v1b3.compute.slotsUnlimitedCap'), n: members.length })}</summary>
    <fieldset disabled={disabled} className="grid gap-2 py-3">
      <label><input type="checkbox" checked={checked.length === members.length} onChange={e => setChecked(e.target.checked ? members.map(m => m.id) : [])} /> {t('w3b.compute.all')}</label>
      {members.map(m => <label key={m.id}><input type="checkbox" aria-label={m.name} checked={checked.includes(m.id)}
        onChange={e => setChecked(e.target.checked ? [...checked, m.id] : checked.filter(id => id !== m.id))} /> {m.name} · {String((m.id in draft ? draft[m.id] : m.cap) ?? t('v1b3.compute.slotsUnlimitedCap'))}</label>)}
      {select}
    </fieldset>
  </details>;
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

export function SlotMatrix({ accounts, page, changes, resets }: {
  accounts: ResolvedLogicalAccount[]; page?: AccountsAndMachines;
  changes?: Partial<Record<TierId, Record<string, DispatchSlotName>>>;
  resets?: Partial<Record<TierId, boolean>>;
}) {
  const { t } = useI18n();
  return <section data-slot="slot-matrix" className="compute-matrix">
    <h2>{t('v1b3.compute.tabSlots')}</h2>
    {(['standard', 'light'] as const).map(tier => {
      const groups = resets?.[tier] ? deriveEffectiveTierSlots(accounts.map(a => a.slotKey), undefined) : effectiveSlots(accounts, page, tier);
      for (const [key, slot] of Object.entries(changes?.[tier] ?? {})) moveSlot(groups, key, slot);
      return <section key={tier}>
        <h3>{t(tier === 'standard' ? 'v1.dispatch.tierStandard' : 'v1.dispatch.tierLight')}</h3>
        <div className="compute-lanes">{(['p1', 'p2', 'off'] as const).map(position =>
          <div key={position}>
            <h4>{position === 'off' ? t('v1.dispatch.slotOff') : position.toUpperCase()} <small>{groups[position].length}</small></h4>
            <ol>{groups[position].map(key => {
              const account = accounts.find(a => a.slotKey === key);
              return <li key={key}>{humanizeDisplayPath(account?.name ?? key)}</li>;
            })}</ol>
          </div>)}</div>
      </section>;
    })}
  </section>;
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
  const presetInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const control = marked === 'dispatch.presets' ? presetInput.current : marked === 'config.agentAutoApply' ? autoApply.current : null;
    control?.focus();
    control?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [marked, navigationKey]);

  // Internal settings query (`?include_internal=1`) reads `dispatch.presets` + `quota.warnPercent` + `dispatch.maxRunsPerMachine`.
  const internalSettingsQuery = useQuery({
    queryKey: [PAGE, 'v1-settings-internal'],
    queryFn: ({ signal }) => api<SettingsPage>('/api/settings?include_internal=1', { signal }),
    retry: false,
  });
  const proposalsQuery = useQuery(configProposalsQuery);

  const logicalAccounts = useMemo(
    () => (accountsPage ? resolveLogicalAccounts(accountsPage) : []),
    [accountsPage],
  );
  const availableExecutors = useMemo(() => {
    const set = new Set<string>(accountsPage?.executors ?? ['claude', 'codex', 'gemini', 'dsh']);
    for (const acc of logicalAccounts) set.add(acc.executor);
    return [...set].sort();
  }, [accountsPage?.executors, logicalAccounts]);

  const [activeTier, setActiveTier] = useState<TierId>('standard');
  const [changes, setChanges] = useState<Partial<Record<TierId, Record<string, DispatchSlotName>>>>({});
  const [resets, setResets] = useState<Partial<Record<TierId, boolean>>>({});
  const [caps, setCaps] = useState<Record<string, number | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Presets editor state
  const [presetKey, setPresetKey] = useState('');
  const [presetTier, setPresetTier] = useState<TierId>('standard');
  const [presetPrefer, setPresetPrefer] = useState('');
  const [deletePresetKey, setDeletePresetKey] = useState<string | null>(null);

  // Proposal revert confirmation
  const [revertProposal, setRevertProposal] = useState<ConfigProposalRecord | null>(null);

  const saved = effectiveSlots(logicalAccounts, accountsPage, activeTier);
  const effective = resets[activeTier] ? deriveEffectiveTierSlots(logicalAccounts.map(a => a.slotKey), undefined) : saved;

  const members = logicalAccounts.flatMap(accountMembers);
  const capChanges = Object.entries(caps).filter(([id, cap]) => members.some(m => m.id === id && m.cap !== cap));
  const changeCount = Object.values(changes).reduce((n, value) => n + Object.keys(value).length, 0)
    + Object.values(resets).filter(Boolean).length + capChanges.length;

  const settings = internalSettingsQuery.data?.settings ?? [];
  const warnPercent = useMemo(() => {
    const raw = settings.find((s) => s.key === 'quota.warnPercent')?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 85;
  }, [settings]);
  const maxRunsPerMachine = useMemo(() => {
    const raw = settings.find((s) => s.key === 'dispatch.maxRunsPerMachine')?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  }, [settings]);
  const presets = useMemo<PresetMap>(
    () => parsePresetMap(settings.find((s) => s.key === 'dispatch.presets')?.value),
    [settings],
  );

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
      await Promise.all([
        invalidateDomains(client, ['settings']),
        client.invalidateQueries({ queryKey: [PAGE, 'v1-settings-internal'] }),
      ]);
      return true;
    } catch (err) {
      setError(messageOf(err));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function handleSavePreset(): Promise<void> {
    const cleanKey = presetKey.trim().toLowerCase();
    if (!PRESET_KEY_RE.test(cleanKey)) {
      setError(t('v1b3.compute.presetsKeyInvalid'));
      return;
    }
    const next: PresetMap = {
      ...presets,
      [cleanKey]: {
        tier: presetTier,
        ...(presetPrefer ? { prefer_executor: presetPrefer } : {}),
      },
    };
    setError(null);
    setNotice(null);
    if (!await saveSettingValue('dispatch.presets', next)) return;
    setPresetKey('');
    setPresetPrefer('');
    setNotice(t('v1b3.compute.presetsSaved'));
  }

  async function handleConfirmDeletePreset(): Promise<void> {
    if (!deletePresetKey) return;
    const next: PresetMap = { ...presets };
    delete next[deletePresetKey];
    if (!await saveSettingValue('dispatch.presets', next)) return;
    setDeletePresetKey(null);
    setNotice(t('v1b3.compute.presetsSaved'));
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
        client.invalidateQueries({ queryKey: [PAGE, 'v1-settings-internal'] }),
      ]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  const proposals = proposalsQuery.data?.proposals ?? [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const recentProposals = proposals.filter((p) => p.status !== 'pending').slice(0, 6);
  const presetEntries = Object.entries(presets).sort(([a], [b]) => a.localeCompare(b));

  return (
    <div data-slot="v1-compute-slots" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[var(--content-max)] flex-col divide-y divide-[var(--border-subtle)] px-6 py-6">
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

        <div className="grid items-start gap-5 xwide:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
        {/* Section 1: Unified standard / light × P1 / P2 / off Slot Matrix */}
        <section className="flex flex-col gap-4 pb-7">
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
                        ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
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

          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {logicalAccounts.map((acc) => {
              const assigned = changes[activeTier]?.[acc.slotKey] ?? slotOf(effective, acc.slotKey);
              return (
                <div key={acc.key} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="flex min-w-[200px] flex-1 items-center gap-2">
                    <span className="font-medium text-[var(--fg-primary)]">{humanizeDisplayPath(acc.slotTitle || acc.name)}</span>
                    <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                      {acc.providerLabel}
                    </span>
                    <span className="text-[11px] text-[var(--fg-tertiary)]">{humanizeDisplayPath(acc.slotScopeShort)}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <div
                      role="radiogroup"
                      aria-label={`${acc.name} ${activeTier}`}
                      className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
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

                    <MemberCaps account={acc} disabled={Boolean(busy)} draft={caps}
                      onEdit={(ids, cap) => setCaps(prev => ({ ...prev, ...Object.fromEntries(ids.map(id => [id, cap])) }))} />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Threshold & per-machine cap strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 pt-1 text-xs">
            <Link className="underline" to={settingDestination('quota.warnPercent')}>{t('w3b.compute.threshold', { pct: 100 - warnPercent })}</Link>
            <Link className="underline" to={settingDestination('dispatch.maxRunsPerMachine')}>{t('v1b3.compute.slotsMachineCapLabel')} · {maxRunsPerMachine || t('v1b3.compute.slotsUnlimitedCap')}</Link>
          </div>
        </section>

        <aside className="hidden min-w-0 xwide:block"><SlotMatrix accounts={logicalAccounts} page={accountsPage} changes={changes} resets={resets} /></aside>
        </div>
        <div className="sticky bottom-0 z-10 flex justify-end border-y border-[var(--border-section)] bg-[var(--surface-primary)] py-3">
          <V1Button variant="primary" disabled={Boolean(busy) || changeCount === 0} onClick={() => void applyChanges()}>{t('w3b.compute.apply', { n: changeCount })}</V1Button>
        </div>

        {/* Section 3: `dispatch.presets` & `prefer_executor` Management UI */}
        <section data-slot="v1-compute-presets" className="flex flex-col gap-4 py-6">
          <div className="flex flex-col gap-1">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.presetsTitle')}</h2>
            <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.compute.presetsDesc')}</p>
          </div>

          {presetEntries.length > 0 ? (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {presetEntries.map(([key, cfg]) => (
                <div key={key} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-medium text-[var(--fg-primary)]">{key}</span>
                    <V1Badge tone="neutral">
                      {cfg.tier === 'light' ? t('v1.dispatch.tierLight') : t('v1.dispatch.tierStandard')}
                    </V1Badge>
                    {cfg.prefer_executor ? (
                      <V1Badge tone="neutral" className="font-mono">
                        {t('v1b3.compute.presetsPreferLabel')} · {cfg.prefer_executor}
                      </V1Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1">
                    <V1Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setPresetKey(key);
                        setPresetTier(cfg.tier);
                        setPresetPrefer(cfg.prefer_executor ?? '');
                      }}
                    >
                      {t('common.edit')}
                    </V1Button>
                    <V1Button
                      size="icon"
                      variant="ghost"
                      className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                      aria-label={t('common.delete')}
                      onClick={() => setDeletePresetKey(key)}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </V1Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.presetsEmpty')}</p>
          )}

          {/* Inline preset add / edit row */}
          <div className="grid grid-cols-1 gap-3 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 sm:grid-cols-[1fr_140px_160px_auto] sm:items-end">
            <div className="flex flex-col gap-1">
              <label htmlFor="v1-preset-key" className="text-xs text-[var(--fg-secondary)]">
                {t('v1b3.compute.presetsKeyLabel')}
              </label>
              <input
                ref={presetInput}
                id="v1-preset-key"
                type="text"
                value={presetKey}
                onChange={(event) => setPresetKey(event.target.value)}
                placeholder={t('v1b3.compute.presetsKeyPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 focus:outline-2 focus:outline-ring font-mono text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="v1-preset-tier" className="text-xs text-[var(--fg-secondary)]">
                {t('v1b3.compute.presetsTierLabel')}
              </label>
              <select
                id="v1-preset-tier"
                value={presetTier}
                onChange={(event) => setPresetTier(event.target.value === 'light' ? 'light' : 'standard')}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
              >
                <option value="standard">{t('v1.dispatch.tierStandard')}</option>
                <option value="light">{t('v1.dispatch.tierLight')}</option>
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="v1-preset-prefer" className="text-xs text-[var(--fg-secondary)]">
                {t('v1b3.compute.presetsPreferLabel')}
              </label>
              <select
                id="v1-preset-prefer"
                value={presetPrefer}
                onChange={(event) => setPresetPrefer(event.target.value)}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
              >
                <option value="">{t('w3b.compute.noPreference')}</option>
                {availableExecutors.map((ex) => (
                  <option key={ex} value={ex}>{ex}</option>
                ))}
              </select>
            </div>

            <V1Button
              size="md"
              variant="primary"
              disabled={Boolean(busy) || !presetKey.trim()}
              onClick={() => void handleSavePreset()}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>{t('v1b3.compute.presetsAddBtn')}</span>
            </V1Button>
          </div>
        </section>

        {/* Section 4: Config Tuning Proposals */}
        <section data-slot="v1-compute-proposals" className="flex flex-col gap-4 pt-6">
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

          {pendingProposals.length === 0 && recentProposals.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.proposalsEmpty')}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {[...pendingProposals, ...recentProposals].map((prop) => {
                const canApprove = prop.status === 'pending';
                const canRevert = prop.status === 'applied' || prop.status === 'auto_applied';
                return (
                  <div key={prop.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-xs">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <V1Badge
                          tone={
                            prop.status === 'pending'
                              ? 'waiting'
                              : prop.status === 'applied' || prop.status === 'auto_applied'
                                ? 'success'
                                : 'ended'
                          }
                        >
                          {t(({ pending: 'set.proposals.statusPending', applied: 'set.proposals.statusApplied', auto_applied: 'set.proposals.statusAutoApplied', rejected: 'set.proposals.statusRejected', reverted: 'set.proposals.statusReverted' })[prop.status])}
                        </V1Badge>
                        <span className="font-medium text-[var(--fg-primary)]">{prop.summary}</span>
                        <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                          {formatTime(prop.created_at)}
                        </span>
                      </div>
                      <p className="text-[var(--fg-secondary)] wrap-anywhere">{prop.reason}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-tertiary)] wrap-anywhere">
                        {prop.before_text} → {prop.after_text}
                      </p>
                    </div>

                    <div className="flex flex-none items-center gap-1.5">
                      {canApprove ? (
                        <>
                          <V1Button
                            size="xs"
                            variant="primary"
                            disabled={Boolean(busy)}
                            onClick={() => void handleProposalAction(prop.id, 'approve')}
                          >
                            <Check className="size-3" aria-hidden="true" />
                            <span>{t('v1b3.compute.proposalsApprove')}</span>
                          </V1Button>
                          <V1Button
                            size="xs"
                            variant="ghost"
                            disabled={Boolean(busy)}
                            onClick={() => void handleProposalAction(prop.id, 'reject')}
                          >
                            <X className="size-3" aria-hidden="true" />
                            <span>{t('v1b3.compute.proposalsReject')}</span>
                          </V1Button>
                        </>
                      ) : null}
                      {canRevert ? (
                        <V1Button
                          size="xs"
                          variant="secondary"
                          disabled={Boolean(busy)}
                          onClick={() => setRevertProposal(prop)}
                        >
                          <RotateCcw className="size-3" aria-hidden="true" />
                          <span>{t('v1b3.compute.proposalsRevert')}</span>
                        </V1Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <V1ConfirmDialog
        open={Boolean(deletePresetKey)}
        title={t('v1b3.compute.presetsDeleteTitle', { key: deletePresetKey ?? '' })}
        description={t('v1b3.compute.presetsDeleteDesc')}
        confirmLabel={t('v1b3.compute.presetsDeleteConfirm')}
        destructive
        busy={Boolean(busy)}
        onConfirm={handleConfirmDeletePreset}
        onClose={() => setDeletePresetKey(null)}
      />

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
