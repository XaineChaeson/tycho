// Adaptive Agent Settings (`#/v1/agents/:id/settings`):
// Editorial `max-w-[760px]` `divide-y` layout (zero box-in-box cards) adapting automatically to `useV1Agent()`:
// - Always visible at top level: Basic Info, Delivery Grants, Default Compute/Slot Overrides, Group Chats & Triggers, Pause/Archive/Delete.
// - Adaptive "Advanced Collaboration & Code Engineering" (`<details>`):
//   collapsed by default for direct personal agents (`leads.length === 0 && sources.length === 0`),
//   expanded by default for orchestrated multi-lead / code-engineering agents.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowUpRight,
  ChevronRight,
  Clock,
  MessageSquare,
  Pause,
  Play,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { DispatchSlotName, DispatchSlotsConfig } from '@shared/dispatch-slots.ts';
import type { TierId } from '@shared/tiers.ts';
import { ApiError, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { resolveLogicalAccounts } from '@/lib/logical-accounts';
import { isPermanentActiveMachine } from '@/lib/machines';
import { changed, draftOf, projectBody, type ProjectDraft } from '@/lib/projects';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, projectGroupsQuery, triggersQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
  V1SectionLabel,
} from '../primitives.tsx';
import { AgentLeadsSection } from './leads-section.tsx';
import { AgentSourcesSection } from './sources-section.tsx';

const GRANT_SPECS = [
  { id: 'accept', labelKey: 'v1b3.agentSettings.grantAccept', hintKey: 'v1b3.agentSettings.grantAcceptHint' },
  { id: 'integrate', labelKey: 'v1b3.agentSettings.grantIntegrate', hintKey: 'v1b3.agentSettings.grantIntegrateHint' },
  { id: 'release', labelKey: 'v1b3.agentSettings.grantRelease', hintKey: 'v1b3.agentSettings.grantReleaseHint' },
] as const;

export default function V1ProjectSettingsPage() {
  const { agent, agentId, leads, hasSubLeads, hasCodeSources } = useV1Agent();
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();

  const { data: accountsPage } = useQuery({ ...accountsQuery, retry: false });
  const { data: groupsPage } = useQuery({ ...projectGroupsQuery(agentId), enabled: Boolean(agentId), retry: false });
  const { data: triggersPage } = useQuery({ ...triggersQuery(agentId), enabled: Boolean(agentId), retry: false });

  // Direct personal agent heuristic: zero active leads AND zero code sources.
  const isDirectPersonalAgent = !hasSubLeads && !hasCodeSources;

  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [customSlots, setCustomSlots] = useState<DispatchSlotsConfig | null | undefined>(undefined);
  const [slotTier, setSlotTier] = useState<TierId>('standard');
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => !isDirectPersonalAgent);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [forceDeleteNeeded, setForceDeleteNeeded] = useState(false);

  // Reset form & adaptive collapse whenever switching agents or topology changes.
  useEffect(() => {
    setDraft(null);
    setCustomSlots(undefined);
    setError(null);
    setNotice(null);
    setForceDeleteNeeded(false);
    setAdvancedOpen(!isDirectPersonalAgent);
  }, [agentId, isDirectPersonalAgent]);

  const logicalAccounts = useMemo(
    () => (accountsPage ? resolveLogicalAccounts(accountsPage) : []),
    [accountsPage],
  );

  const routerAccounts = useMemo(() => {
    if (!accountsPage) return [];
    const list: { id: string; name: string; executor: string }[] = [];
    for (const acc of accountsPage.accounts) {
      if (acc.can_route) list.push({ id: acc.id, name: acc.name, executor: acc.executor });
    }
    for (const m of accountsPage.machines) {
      for (const l of m.logins ?? []) {
        if (l.can_route && l.configured && l.id) {
          list.push({ id: l.id, name: l.name, executor: l.executor });
        }
      }
    }
    return list;
  }, [accountsPage]);

  const permanentMachines = useMemo(
    () => (accountsPage?.machines ?? []).filter(isPermanentActiveMachine).map((m) => ({ uid: m.uid, name: m.id })),
    [accountsPage?.machines],
  );

  if (!agent) {
    return <V1Empty title={t('v1.shell.projectNotFound')} />;
  }

  const shown = draft ?? draftOf(agent);
  const shownSlots: DispatchSlotsConfig | null = customSlots !== undefined ? customSlots : (agent.dispatch_slots ?? null);
  const slotsDirty = customSlots !== undefined;
  const baseDirty = draft !== null && changed(agent, draft);
  const dirty = baseDirty || slotsDirty;

  function edit(patch: Partial<ProjectDraft>): void {
    setDraft({ ...shown, ...patch });
    setNotice(null);
  }

  function toggleGrant(grantId: string): void {
    const next = shown.grants.includes(grantId)
      ? shown.grants.filter((g) => g !== grantId)
      : [...shown.grants, grantId];
    edit({ grants: next });
  }

  function setAgentSlot(slotKey: string, nextSlot: DispatchSlotName): void {
    const base: DispatchSlotsConfig = shownSlots ?? {
      standard: { p1: [], p2: logicalAccounts.map((a) => a.slotKey), off: [] },
      light: { p1: [], p2: logicalAccounts.map((a) => a.slotKey), off: [] },
    };
    const tierCfg = base[slotTier] ?? { p1: [], p2: [], off: [] };
    const p1 = tierCfg.p1.filter((k) => k !== slotKey);
    const p2 = tierCfg.p2.filter((k) => k !== slotKey);
    const off = tierCfg.off.filter((k) => k !== slotKey);
    if (nextSlot === 'p1') p1.push(slotKey);
    else if (nextSlot === 'off') off.push(slotKey);
    else p2.push(slotKey);
    setCustomSlots({ ...base, [slotTier]: { p1, p2, off } });
    setNotice(null);
  }

  async function handleSave(): Promise<void> {
    if (!dirty || busy || !agent) return;
    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = {
        ...(draft ? projectBody(agent, draft) : {}),
        ...(slotsDirty ? { dispatch_slots: shownSlots, dispatch_config_version: agent.dispatch_config_version } : {}),
      };
      await put(`/api/projects/${encodeURIComponent(agent.id)}`, body);
      setDraft(null);
      setCustomSlots(undefined);
      setNotice(t('v1b3.agentSettings.savedNotice'));
      await invalidateDomains(client, ['projects', 'overview'], { projectId: agent.id });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleTogglePause(): Promise<void> {
    if (busy || !agent) return;
    setBusy('pause');
    setError(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agent.id)}/pause`, { paused: !agent.paused_at });
      await invalidateDomains(client, ['projects', 'overview'], { projectId: agent.id });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleArchive(): Promise<void> {
    if (busy || !agent) return;
    setBusy('archive');
    setError(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agent.id)}/archive`, { archived: !agent.archived_at });
      setConfirmArchiveOpen(false);
      await invalidateDomains(client, ['projects', 'overview'], { projectId: agent.id });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmDelete(): Promise<void> {
    if (busy || !agent) return;
    setBusy('delete');
    setError(null);
    try {
      await del(`/api/projects/${encodeURIComponent(agent.id)}`, forceDeleteNeeded ? { force: true } : undefined);
      setConfirmDeleteOpen(false);
      await invalidateDomains(client, ['projects', 'overview', 'tasks']);
      void navigate('/v1/dispatch', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 400) && !forceDeleteNeeded) {
        setForceDeleteNeeded(true);
      } else {
        setError(messageOf(err));
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleTrigger(triggerId: string, enabled: boolean): Promise<void> {
    if (busy || !agent) return;
    setBusy(`trig:${triggerId}`);
    setError(null);
    try {
      await put(`/api/projects/${encodeURIComponent(agent.id)}/triggers/${encodeURIComponent(triggerId)}`, { enabled });
      await invalidateDomains(client, ['triggers'], { projectId: agent.id });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  const boundGroups = groupsPage?.bindings ?? [];
  const triggers = triggersPage?.triggers ?? [];

  return (
    <div
      data-slot="v1-agent-settings"
      data-agent-mode={isDirectPersonalAgent ? 'direct' : 'orchestrated'}
      className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]"
    >
      <div className="mx-auto flex w-full max-w-[760px] flex-col divide-y divide-[var(--border-subtle)] px-6 py-7">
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

        {/* Section 1: Basic Information (always visible) */}
        <section data-slot="v1-settings-basic" className="flex flex-col gap-4 pb-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.basicTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.agentSettings.basicDesc')}</p>
            </div>
            <V1Button
              size="sm"
              variant="primary"
              disabled={!dirty || Boolean(busy) || !shown.name.trim()}
              onClick={() => void handleSave()}
            >
              {busy === 'save' ? t('common.saving') : t('v1b3.agentSettings.saveBtn')}
            </V1Button>
          </div>

          <div className="grid grid-cols-1 gap-4 text-xs sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="v1-agent-name" className="text-[var(--fg-secondary)]">
                {t('v1b3.agentSettings.nameLabel')}
              </label>
              <input
                id="v1-agent-name"
                type="text"
                value={shown.name}
                disabled={Boolean(busy)}
                onChange={(e) => edit({ name: e.target.value })}
                autoComplete="off"
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="v1-agent-category" className="text-[var(--fg-secondary)]">
                {t('v1b3.agentSettings.categoryLabel')}
              </label>
              <input
                id="v1-agent-category"
                type="text"
                value={shown.category}
                disabled={Boolean(busy)}
                onChange={(e) => edit({ category: e.target.value })}
                placeholder={t('v1b3.agentSettings.categoryPlaceholder')}
                autoComplete="off"
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="v1-agent-router-account" className="text-[var(--fg-secondary)]">
                {t('v1b3.agentSettings.routerAccountLabel')}
              </label>
              <select
                id="v1-agent-router-account"
                value={shown.router?.account ?? ''}
                disabled={Boolean(busy)}
                onChange={(e) => edit({
                  router: {
                    account: e.target.value || null,
                    tier: shown.router?.tier ?? null,
                  },
                })}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
              >
                <option value="">{t('v1b3.agentSettings.routerAccountDefault')}</option>
                {routerAccounts.map((ra) => (
                  <option key={ra.id} value={ra.id}>{ra.name} ({ra.executor})</option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="v1-agent-router-tier" className="text-[var(--fg-secondary)]">
                {t('v1b3.agentSettings.routerTierLabel')}
              </label>
              <select
                id="v1-agent-router-tier"
                value={shown.router?.tier ?? ''}
                disabled={Boolean(busy)}
                onChange={(e) => edit({
                  router: {
                    account: shown.router?.account ?? null,
                    tier: e.target.value || null,
                  },
                })}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
              >
                <option value="">{t('v1b3.agentSettings.routerAccountDefault')}</option>
                <option value="standard">{t('v1.dispatch.tierStandard')}</option>
                <option value="light">{t('v1.dispatch.tierLight')}</option>
              </select>
            </div>
          </div>

          <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-[var(--fg-primary)]">
            <input
              type="checkbox"
              checked={shown.pinned}
              disabled={Boolean(busy)}
              onChange={(e) => edit({ pinned: e.target.checked })}
              className="accent-[var(--cta-bg)]"
            />
            <span>{t('v1b3.agentSettings.pinnedLabel')}</span>
          </label>
        </section>

        {/* Section 2: Delivery Grants (always visible, flat divide-y switches) */}
        <section data-slot="v1-settings-grants" className="flex flex-col gap-3 py-6">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.grantsTitle')}</h2>
            <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.agentSettings.grantsDesc')}</p>
          </div>
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {GRANT_SPECS.map((g) => (
              <label
                key={g.id}
                className="flex cursor-pointer items-start justify-between gap-4 py-3 text-xs"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium text-[var(--fg-primary)]">{t(g.labelKey)}</span>
                  <span className="text-[11.5px] text-[var(--fg-secondary)]">{t(g.hintKey)}</span>
                </div>
                <input
                  type="checkbox"
                  checked={shown.grants.includes(g.id)}
                  disabled={Boolean(busy)}
                  onChange={() => toggleGrant(g.id)}
                  className="mt-0.5 size-4 accent-[var(--cta-bg)]"
                />
              </label>
            ))}
          </div>
        </section>

        {/* Section 3: Default Compute & Slot Overrides (always visible) */}
        <section data-slot="v1-settings-compute" className="flex flex-col gap-4 py-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.computeTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.agentSettings.computeDesc')}</p>
            </div>
            <Link
              to="/v1/compute?tab=slots"
              className="inline-flex items-center gap-1 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
            >
              <span>{t('v1b3.agentSettings.manageGlobalSlots')}</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          </div>

          <div className="flex flex-wrap gap-2 text-xs">
            <V1Button
              size="xs"
              variant={shown.loginMode === 'all' ? 'primary' : 'secondary'}
              onClick={() => edit({ loginMode: 'all' })}
            >
              {t('v1b3.agentSettings.loginScopeAll')}
            </V1Button>
            <V1Button
              size="xs"
              variant={shown.loginMode === 'selected' ? 'primary' : 'secondary'}
              onClick={() => edit({ loginMode: 'selected' })}
            >
              {t('v1b3.agentSettings.loginScopeSelected')}
            </V1Button>
          </div>

          {shown.loginMode === 'selected' && logicalAccounts.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {logicalAccounts.map((acc) => {
                const targetId = acc.centralAccount?.id ?? acc.refreshLoginId;
                const checked = shown.logins.includes(targetId);
                return (
                  <label
                    key={acc.key}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-xs text-[var(--fg-primary)]"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={Boolean(busy)}
                      onChange={() => {
                        const next = checked
                          ? shown.logins.filter((id) => id !== targetId)
                          : [...shown.logins, targetId];
                        edit({ logins: next });
                      }}
                      className="accent-[var(--cta-bg)]"
                    />
                    <span>{acc.name}</span>
                  </label>
                );
              })}
            </div>
          ) : null}

          {/* Slot override mode */}
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <V1Button
              size="xs"
              variant={shownSlots === null ? 'primary' : 'secondary'}
              onClick={() => setCustomSlots(null)}
            >
              {t('v1b3.agentSettings.slotInherit')}
            </V1Button>
            <V1Button
              size="xs"
              variant={shownSlots !== null ? 'primary' : 'secondary'}
              onClick={() => {
                if (shownSlots === null) {
                  setCustomSlots({
                    standard: { p1: [], p2: logicalAccounts.map((a) => a.slotKey), off: [] },
                    light: { p1: [], p2: logicalAccounts.map((a) => a.slotKey), off: [] },
                  });
                }
              }}
            >
              {t('v1b3.agentSettings.slotCustom')}
            </V1Button>
          </div>

          {shownSlots !== null && logicalAccounts.length > 0 ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1">
                {(['standard', 'light'] as const).map((tier) => (
                  <V1Button
                    key={tier}
                    size="xs"
                    variant={slotTier === tier ? 'primary' : 'ghost'}
                    onClick={() => setSlotTier(tier)}
                  >
                    {tier === 'standard' ? t('v1.dispatch.tierStandard') : t('v1.dispatch.tierLight')}
                  </V1Button>
                ))}
              </div>
              <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                {logicalAccounts.map((acc) => {
                  const cfg = shownSlots[slotTier];
                  const cur: DispatchSlotName = cfg?.p1.includes(acc.slotKey)
                    ? 'p1'
                    : cfg?.off.includes(acc.slotKey)
                      ? 'off'
                      : 'p2';
                  return (
                    <div key={acc.key} className="flex items-center justify-between gap-3 py-2 text-xs">
                      <span className="text-[var(--fg-primary)]">{acc.name}</span>
                      <div className="inline-flex items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5">
                        {(['p1', 'p2', 'off'] as const).map((s) => (
                          <button
                            key={s}
                            type="button"
                            onClick={() => setAgentSlot(acc.slotKey, s)}
                            className={cn(
                              'h-5.5 cursor-pointer rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium',
                              cur === s ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]' : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                            )}
                          >
                            {s === 'p1' ? t('v1.dispatch.slotP1') : s === 'p2' ? t('v1.dispatch.slotP2') : t('v1.dispatch.slotOff')}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </section>

        {/* Section 4: Group Chats & Scheduled Triggers (always visible) */}
        <section data-slot="v1-settings-channels" className="flex flex-col gap-4 py-6">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.channelsTitle')}</h2>
            <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.agentSettings.channelsDesc')}</p>
          </div>

          <div className="flex flex-col gap-2">
            <V1SectionLabel>{t('v1b3.agentSettings.groupsHeading', { count: boundGroups.length })}</V1SectionLabel>
            {boundGroups.length === 0 ? (
              <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.agentSettings.groupsEmpty')}</p>
            ) : (
              <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                {boundGroups.map((g) => (
                  <div key={g.id} className="flex items-center justify-between gap-2 py-2 text-xs">
                    <span className="inline-flex items-center gap-2 text-[var(--fg-primary)]">
                      <MessageSquare className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="font-medium">{g.chat_name}</span>
                      <V1Badge tone="neutral">{g.channel}</V1Badge>
                    </span>
                    <V1Badge tone={g.enabled ? 'success' : 'ended'}>
                      {g.enabled ? t('set.inbound.badgeEnabled') : t('set.inbound.disableBtn')}
                    </V1Badge>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <V1SectionLabel>{t('v1b3.agentSettings.triggersHeading', { count: triggers.length })}</V1SectionLabel>
            {triggers.length === 0 ? (
              <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.agentSettings.triggersEmpty')}</p>
            ) : (
              <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                {triggers.map((trig) => (
                  <div key={trig.id} className="flex items-center justify-between gap-3 py-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <Clock className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="truncate font-medium text-[var(--fg-primary)]">{trig.name}</span>
                      <span className="truncate text-[11px] text-[var(--fg-tertiary)]">{trig.schedule_text}</span>
                    </div>
                    <input
                      type="checkbox"
                      aria-label={trig.name}
                      checked={trig.enabled}
                      disabled={Boolean(busy)}
                      onChange={(e) => void handleToggleTrigger(trig.id, e.target.checked)}
                      className="size-4 cursor-pointer accent-[var(--cta-bg)]"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Section 5: Adaptive Advanced Collaboration & Code Engineering
            Collapsed by default for direct personal agents (`leads.length === 0 && sources.length === 0`),
            expanded by default for orchestrated multi-lead / code-engineering agents. */}
        <section className="py-6">
          <details
            data-slot="v1-agent-advanced-engineering"
            data-direct-agent={isDirectPersonalAgent ? 'true' : 'false'}
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            className="flex flex-col"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-1 transition-[color] duration-[75ms] hover:text-[var(--fg-primary)] [&::-webkit-details-marker]:hidden">
              <div className="flex items-center gap-2">
                <ChevronRight
                  className={cn('size-4 flex-none text-[var(--fg-tertiary)] transition-transform duration-150', advancedOpen && 'rotate-90')}
                  aria-hidden="true"
                />
                <span className="text-sm font-semibold text-[var(--fg-primary)]">
                  {t('v1b3.agentSettings.advancedTitle')}
                </span>
              </div>
              <span className="text-xs text-[var(--fg-tertiary)]">
                {isDirectPersonalAgent
                  ? t('v1b3.agentSettings.advancedDirectSummary')
                  : t('v1b3.agentSettings.advancedOrchestratedSummary', {
                    leads: leads.length,
                    sources: agent.sources.length,
                  })}
              </span>
            </summary>

            <div className="mt-5 flex flex-col divide-y divide-[var(--border-subtle)] pl-6">
              <div className="pb-6">
                <AgentLeadsSection agentId={agent.id} />
              </div>
              <div className="pt-6">
                <AgentSourcesSection
                  sources={shown.sources}
                  machines={shown.machines}
                  allMachines={permanentMachines}
                  spawnMachines={shown.spawnMachines}
                  disabled={Boolean(busy)}
                  onChangeSources={(next) => edit({ sources: next })}
                  onChangeMachines={(next) => edit({ machines: next })}
                  onChangeSpawnMachines={(next) => edit({ spawnMachines: next })}
                />
              </div>
            </div>
          </details>
        </section>

        {/* Section 6: Pause, Archive & Delete (always visible) */}
        <section data-slot="v1-settings-lifecycle" className="flex flex-col gap-4 pt-6">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.lifecycleTitle')}</h2>

          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)] text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.pauseLabel')}</span>
                <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.pauseHint')}</span>
              </div>
              <V1Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => void handleTogglePause()}>
                {agent.paused_at ? <Play className="size-3.5" aria-hidden="true" /> : <Pause className="size-3.5" aria-hidden="true" />}
                <span>{agent.paused_at ? t('v1b3.agentSettings.resumeBtn') : t('v1b3.agentSettings.pauseBtn')}</span>
              </V1Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-[var(--fg-primary)]">
                  {agent.archived_at ? t('v1b3.agentSettings.unarchiveBtn') : t('v1b3.agentSettings.archiveBtn')}
                </span>
                <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.archiveDesc')}</span>
              </div>
              <V1Button
                size="sm"
                variant="secondary"
                disabled={Boolean(busy)}
                onClick={() => {
                  if (agent.archived_at) void handleToggleArchive();
                  else setConfirmArchiveOpen(true);
                }}
              >
                <Archive className="size-3.5" aria-hidden="true" />
                <span>{agent.archived_at ? t('v1b3.agentSettings.unarchiveBtn') : t('v1b3.agentSettings.archiveBtn')}</span>
              </V1Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-[var(--state-failed)]">{t('v1b3.agentSettings.deleteBtn')}</span>
                <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.deleteDesc')}</span>
              </div>
              <V1Button
                size="sm"
                variant="danger"
                disabled={Boolean(busy)}
                onClick={() => { setForceDeleteNeeded(false); setConfirmDeleteOpen(true); }}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                <span>{t('v1b3.agentSettings.deleteBtn')}</span>
              </V1Button>
            </div>
          </div>
        </section>
      </div>

      <V1ConfirmDialog
        open={confirmArchiveOpen}
        title={t('v1b3.agentSettings.archiveTitle', { name: agent.name })}
        description={t('v1b3.agentSettings.archiveDesc')}
        confirmLabel={t('v1b3.agentSettings.archiveConfirm')}
        busy={busy === 'archive'}
        onConfirm={handleToggleArchive}
        onClose={() => setConfirmArchiveOpen(false)}
      />

      <V1ConfirmDialog
        open={confirmDeleteOpen}
        title={t('v1b3.agentSettings.deleteTitle', { name: agent.name })}
        description={forceDeleteNeeded ? t('v1b3.agentSettings.deleteForceDesc') : t('v1b3.agentSettings.deleteDesc')}
        confirmLabel={forceDeleteNeeded ? t('v1b3.agentSettings.deleteForceConfirm') : t('v1b3.agentSettings.deleteConfirm')}
        destructive
        busy={busy === 'delete'}
        onConfirm={handleConfirmDelete}
        onClose={() => { if (busy !== 'delete') { setConfirmDeleteOpen(false); setForceDeleteNeeded(false); } }}
      />
    </div>
  );
}
