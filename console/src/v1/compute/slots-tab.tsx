// Dispatch Slots tab inside Compute & Models (`#/v1/compute?tab=slots`):
// 1. Unified `standard / light` × `P1 / P2 / off` matrix (`PUT /api/dispatch/slots`) + concurrency & thresholds.
// 2. Live Dispatch Simulator supporting soft `prefer_executor`.
// 3. `dispatch.presets` (`?include_internal=1`) & `prefer_executor` CRUD management UI.
// 4. Config Tuning Proposals approval, rejection, and rollback (`GET/POST /api/config-proposals*`).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Play, Plus, RotateCcw, Sparkles, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { DispatchSlotName } from '@shared/dispatch-slots.ts';
import { formatTime } from '@shared/time.ts';
import type { TierId } from '@shared/tiers.ts';
import { api, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { resolveLogicalAccounts, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import { configProposalsQuery, PAGE } from '@/lib/queries';
import type { AccountsAndMachines, ConfigProposalRecord, SettingsPage } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';

const PRESET_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CONCURRENCY_OPTIONS: readonly (number | null)[] = [null, 1, 2, 3, 4, 6, 8];
const MACHINE_CAP_OPTIONS = [0, 1, 2, 3, 4, 6] as const;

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

function slotOfAccount(
  acc: ResolvedLogicalAccount,
  slots: { p1: string[]; p2: string[]; off: string[] } | undefined,
): DispatchSlotName {
  if (!slots) return 'p2';
  const keys = [acc.slotKey, ...acc.fallbackSlotKeys, ...acc.memberLoginIds];
  if (keys.some((k) => slots.p1.includes(k))) return 'p1';
  if (keys.some((k) => slots.off.includes(k))) return 'off';
  return 'p2';
}

function peakUsedPct(acc: ResolvedLogicalAccount): number | null {
  let peak: number | null = null;
  for (const fig of acc.usage) {
    if (fig.window.startsWith('gateway_unlimited')) continue;
    if (Number.isFinite(fig.used)) {
      // `fig.used` is a [0..1] fraction (see `remainingPercent` in `@shared/labels.ts`).
      const pct = Math.round(fig.used * 100);
      peak = peak === null ? pct : Math.max(peak, pct);
    }
  }
  return peak;
}

export function ComputeSlotsTab({
  accountsPage,
}: {
  accountsPage: AccountsAndMachines | undefined;
}) {
  const { t } = useI18n();
  const client = useQueryClient();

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
  const [slotDraft, setSlotDraft] = useState<Record<string, DispatchSlotName>>({});
  const [simPrefer, setSimPrefer] = useState<string>('');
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

  const savedTierSlots = accountsPage?.dispatch_slots?.[activeTier];
  useEffect(() => {
    const map: Record<string, DispatchSlotName> = {};
    for (const acc of logicalAccounts) {
      map[acc.slotKey] = slotOfAccount(acc, savedTierSlots);
    }
    setSlotDraft(map);
  }, [activeTier, logicalAccounts, savedTierSlots]);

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

  // Live 4-pass Dispatch Simulator with soft `prefer_executor` inside the winning active slot.
  const simResult = useMemo(() => {
    const p1 = logicalAccounts.filter((a) => (slotDraft[a.slotKey] ?? 'p2') === 'p1');
    const p2 = logicalAccounts.filter((a) => (slotDraft[a.slotKey] ?? 'p2') === 'p2');
    const passes: Array<{ slot: 'P1' | 'P2'; list: ResolvedLogicalAccount[]; freshOnly: boolean }> = [
      { slot: 'P1', list: p1, freshOnly: true },
      { slot: 'P2', list: p2, freshOnly: true },
      { slot: 'P1', list: p1, freshOnly: false },
      { slot: 'P2', list: p2, freshOnly: false },
    ];
    for (const pass of passes) {
      const eligible = pass.list.filter((acc) => {
        if (acc.needsRelogin || acc.resting) return false;
        if (!acc.supportedTiers[activeTier]) return false;
        const activeRuns = acc.status?.active_runs ?? 0;
        if (acc.maxRuns !== null && activeRuns >= acc.maxRuns) return false;
        const peak = peakUsedPct(acc);
        if (pass.freshOnly && peak !== null && peak >= warnPercent) return false;
        return true;
      });
      if (eligible.length === 0) continue;
      const sortByLoad = (list: ResolvedLogicalAccount[]) => [...list].sort((a, b) => {
        const diff = (a.status?.active_runs ?? 0) - (b.status?.active_runs ?? 0);
        if (diff !== 0) return diff;
        return (peakUsedPct(a) ?? 0) - (peakUsedPct(b) ?? 0);
      });
      if (simPrefer) {
        const preferred = sortByLoad(eligible.filter((a) => a.executor === simPrefer));
        if (preferred[0]) {
          return {
            winner: preferred[0],
            slot: pass.slot,
            reason: t('v1b3.compute.simMatchNote'),
          };
        }
        const fallback = sortByLoad(eligible)[0]!;
        return {
          winner: fallback,
          slot: pass.slot,
          reason: t('v1b3.compute.simFallbackNote'),
        };
      }
      const winner = sortByLoad(eligible)[0]!;
      return {
        winner,
        slot: pass.slot,
        reason: pass.freshOnly ? t('v1.dispatch.slotReason.configured') : t('v1.dispatch.quotaWarnMark', { pct: warnPercent }),
      };
    }
    return null;
  }, [logicalAccounts, slotDraft, activeTier, warnPercent, simPrefer, t]);

  async function saveSlots(reset = false): Promise<void> {
    if (busy) return;
    setBusy('slots');
    setError(null);
    setNotice(null);
    try {
      const p1: string[] = [];
      const p2: string[] = [];
      const off: string[] = [];
      for (const acc of logicalAccounts) {
        const s = slotDraft[acc.slotKey] ?? 'p2';
        if (s === 'p1') p1.push(acc.slotKey);
        else if (s === 'off') off.push(acc.slotKey);
        else p2.push(acc.slotKey);
      }
      await put('/api/dispatch/slots', reset
        ? { tier: activeTier, reset: true, config_version: accountsPage?.dispatch_config_version }
        : { tier: activeTier, p1, p2, off, config_version: accountsPage?.dispatch_config_version });
      setNotice(t('v1b3.compute.slotsSaved'));
      await invalidateDomains(client, ['accounts', 'settings']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function updateMaxRuns(loginId: string, maxRuns: number | null): Promise<void> {
    if (busy) return;
    setBusy(`cap:${loginId}`);
    setError(null);
    try {
      await put(`/api/logins/${encodeURIComponent(loginId)}/max-runs`, { max_runs: maxRuns });
      await invalidateDomains(client, ['accounts']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function saveSettingValue(key: string, value: unknown): Promise<void> {
    if (busy) return;
    setBusy(`set:${key}`);
    setError(null);
    try {
      await put(`/api/settings/${encodeURIComponent(key)}`, { value });
      await Promise.all([
        invalidateDomains(client, ['settings']),
        client.invalidateQueries({ queryKey: [PAGE, 'v1-settings-internal'] }),
      ]);
    } catch (err) {
      setError(messageOf(err));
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
    await saveSettingValue('dispatch.presets', next);
    setPresetKey('');
    setPresetPrefer('');
    setNotice(t('v1b3.compute.presetsSaved'));
  }

  async function handleConfirmDeletePreset(): Promise<void> {
    if (!deletePresetKey) return;
    const next: PresetMap = { ...presets };
    delete next[deletePresetKey];
    await saveSettingValue('dispatch.presets', next);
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

  const slotsDirty = useMemo(
    () => logicalAccounts.some((acc) => (slotDraft[acc.slotKey] ?? 'p2') !== slotOfAccount(acc, savedTierSlots)),
    [logicalAccounts, slotDraft, savedTierSlots],
  );

  const proposals = proposalsQuery.data?.proposals ?? [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const recentProposals = proposals.filter((p) => p.status !== 'pending').slice(0, 6);
  const presetEntries = Object.entries(presets).sort(([a], [b]) => a.localeCompare(b));

  return (
    <div data-slot="v1-compute-slots" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col divide-y divide-[var(--border-subtle)] px-6 py-6">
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
              <V1Button size="sm" variant="primary" disabled={Boolean(busy) || !slotsDirty} onClick={() => void saveSlots(false)}>
                {t('v1b3.compute.slotsSaveBtn')}
              </V1Button>
              <V1Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => void saveSlots(true)}>
                {t('v1b3.compute.slotsResetBtn')}
              </V1Button>
            </div>
          </div>

          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {logicalAccounts.map((acc) => {
              const assigned = slotDraft[acc.slotKey] ?? 'p2';
              const targetLoginId = acc.centralAccount?.id ?? acc.refreshLoginId;
              return (
                <div key={acc.key} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="flex min-w-[200px] flex-1 items-center gap-2">
                    <span className="font-medium text-[var(--fg-primary)]">{acc.slotTitle || acc.name}</span>
                    <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                      {acc.providerLabel}
                    </span>
                    <span className="text-[11px] text-[var(--fg-tertiary)]">{acc.slotScopeShort}</span>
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
                          onClick={() => setSlotDraft((prev) => ({ ...prev, [acc.slotKey]: slot }))}
                          className={cn(
                            'h-6 cursor-pointer rounded-[var(--radius-v1-xs)] px-2.5 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                            assigned === slot
                              ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                              : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                          )}
                        >
                          {slot === 'p1' ? t('v1.dispatch.slotP1') : slot === 'p2' ? t('v1.dispatch.slotP2') : t('v1.dispatch.slotOff')}
                        </button>
                      ))}
                    </div>

                    <select
                      aria-label={t('v1b3.compute.slotsConcurrencyAria', { name: acc.name })}
                      value={acc.maxRuns === null ? '' : String(acc.maxRuns)}
                      disabled={Boolean(busy)}
                      onChange={(event) => {
                        const raw = event.target.value;
                        void updateMaxRuns(targetLoginId, raw === '' ? null : Number(raw));
                      }}
                      className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 font-mono text-[11.5px] text-[var(--fg-primary)] tabular-nums"
                    >
                      {CONCURRENCY_OPTIONS.map((opt) => (
                        <option key={String(opt)} value={opt === null ? '' : String(opt)}>
                          {opt === null ? t('v1b3.compute.slotsUnlimitedCap') : `${opt}x`}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Threshold & per-machine cap strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 pt-1 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[var(--fg-secondary)] tabular-nums">
                {t('v1b3.compute.slotsWarnLabel', { pct: warnPercent })}
              </span>
              {[75, 85, 95, 100].map((pct) => (
                <V1Button
                  key={pct}
                  size="xs"
                  variant={warnPercent === pct ? 'primary' : 'secondary'}
                  disabled={Boolean(busy)}
                  onClick={() => void saveSettingValue('quota.warnPercent', pct)}
                >
                  {pct}%
                </V1Button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="v1-machine-cap" className="text-[var(--fg-secondary)]">
                {t('v1b3.compute.slotsMachineCapLabel')}
              </label>
              <select
                id="v1-machine-cap"
                value={String(maxRunsPerMachine)}
                disabled={Boolean(busy)}
                onChange={(event) => void saveSettingValue('dispatch.maxRunsPerMachine', Number(event.target.value))}
                className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 font-mono text-xs text-[var(--fg-primary)] tabular-nums"
              >
                {MACHINE_CAP_OPTIONS.map((cap) => (
                  <option key={cap} value={String(cap)}>
                    {cap === 0 ? t('v1b3.compute.slotsUnlimitedCap') : String(cap)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>

        {/* Section 2: Dispatch Simulator */}
        <section data-slot="v1-compute-simulator" className="flex flex-col gap-3 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.simTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.compute.simDesc')}</p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="v1-sim-prefer" className="text-[var(--fg-secondary)]">
                {t('v1b3.compute.simPreferLabel')}
              </label>
              <select
                id="v1-sim-prefer"
                value={simPrefer}
                onChange={(event) => setSimPrefer(event.target.value)}
                className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
              >
                <option value="">{t('v1b3.compute.simNoPrefer')}</option>
                {availableExecutors.map((ex) => (
                  <option key={ex} value={ex}>{ex}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center gap-2.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs">
            <Play className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
            {simResult ? (
              <span className="text-[var(--fg-primary)]">
                {t('v1b3.compute.simWinner', {
                  name: simResult.winner.name,
                  slot: simResult.slot,
                  reason: simResult.reason,
                })}
              </span>
            ) : (
              <span className="text-[var(--state-waiting)]">{t('v1b3.compute.simNoWinner')}</span>
            )}
          </div>
        </section>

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
                        prefer_executor: {cfg.prefer_executor}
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
                id="v1-preset-key"
                type="text"
                value={presetKey}
                onChange={(event) => setPresetKey(event.target.value)}
                placeholder={t('v1b3.compute.presetsKeyPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 font-mono text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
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
                <option value="">{t('v1b3.compute.simNoPrefer')}</option>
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
                          {prop.status}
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
