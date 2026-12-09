import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowUpRight,
  ChevronRight,
  Palette as PaletteIcon,
  Pause,
  Play,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { sameTierSlots, type DispatchSlotName, type DispatchSlotsConfig } from '@shared/dispatch-slots.ts';
import { DEFAULT_AGENT_COLOR, type AgentIdentity } from '@shared/agent-identity.ts';
import type { TierId } from '@shared/tiers.ts';
import { ProjectMark } from '@/components/bits';
import { messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { effectiveSlots as effectiveTierSlots, resolveLogicalAccounts } from '@/lib/logical-accounts';
import { isPermanentActiveMachine } from '@/lib/machines';
import { draftOf, projectBody, type ProjectDraft } from '@/lib/projects';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import {
  humanizeDisplayPath,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
} from '../primitives.tsx';
import { machineDisplayLabel } from './lead-editor.tsx';
import { AgentLeadsSection } from './leads-section.tsx';
import { PersonalSettings } from './personal-settings';
import { projectRouterAccounts } from '@/lib/project-router-accounts';
import { AgentSourcesSection } from './sources-section.tsx';

import type { Project } from '@/lib/types';
import { CategoryRename } from './category-rename';
import { DeleteAgent } from './delete-agent';
import { MemberSelection } from './member-selection';
import { GroupBindings } from '../system/group-bindings';
import { AgentIdentityEditor } from '../sidebar/agent-identity-picker.tsx';

interface SettingsDraft {
  fields?: Partial<ProjectDraft>;
  slots?: DispatchSlotsConfig | null;
  slotVersion?: string;
}
function readDraft(key: string): SettingsDraft {
  try { return JSON.parse(sessionStorage.getItem(key) ?? '{}') ?? {}; }
  catch { return {}; }
}

const GRANT_SPECS = [
  { id: 'accept', labelKey: 'v1b3.agentSettings.grantAccept', hintKey: 'v1b3.agentSettings.grantAcceptHint' },
  { id: 'integrate', labelKey: 'v1b3.agentSettings.grantIntegrate', hintKey: 'v1b3.agentSettings.grantIntegrateHint' },
  { id: 'release', labelKey: 'v1b3.agentSettings.grantRelease', hintKey: 'v1b3.agentSettings.grantReleaseHint' },
] as const;

export default function V1ProjectSettingsPage() {
  const { agent } = useV1Agent();
  const { t } = useI18n();
  return agent ? <AgentSettings key={agent.id} agent={agent}/> : <V1Empty title={t('v1.shell.projectNotFound')} />;
}

function AgentSettings({agent}: {agent: Project}) {
  const {agentId, hasSubLeads, hasCodeSources} = useV1Agent();
  const {t} = useI18n();
  const client = useQueryClient();
  const { data: accountsPage } = useQuery({...accountsQuery, retry:false});
  const isDirectPersonalAgent = !hasSubLeads && !hasCodeSources;
  const storageKey = 'tycho.agent.settings.' + agentId;
  const [draft, setDraft] = useState(() => readDraft(storageKey));
  const [editingSlots, setEditingSlots] = useState(false);
  useEffect(() => {
    try {
      if (Object.keys(draft).length) sessionStorage.setItem(storageKey, JSON.stringify(draft));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The in-memory draft remains editable when browser storage is unavailable. */ }
  }, [storageKey, draft]);
  const [slotTier, setSlotTier] = useState<TierId>('standard');
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => !isDirectPersonalAgent);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [identityPreview, setIdentityPreview] = useState<AgentIdentity | null | undefined>(undefined);
  const shownIdentity = identityOpen && identityPreview !== undefined ? identityPreview : agent.identity;
  const logicalAccounts = useMemo(
    () => (accountsPage ? resolveLogicalAccounts(accountsPage, {projectId:agentId}) : []),
    [accountsPage, agentId],
  );

  const routerAccounts = useMemo(() => projectRouterAccounts(accountsPage), [accountsPage]);

  const permanentMachines = useMemo(
    () => (accountsPage?.machines ?? []).filter(isPermanentActiveMachine).map((m) => ({ uid: m.uid, name: machineDisplayLabel(m), online: Boolean(m.node?.connected) })),
    [accountsPage?.machines],
  );

  const saved = draftOf(agent);
  const shown = {...saved, ...draft.fields};
  const effectiveSlots = useMemo(() => accountsPage ? {
    standard: effectiveTierSlots(logicalAccounts, accountsPage, 'standard', agent.dispatch_slots, agent.dispatch_order),
    light: effectiveTierSlots(logicalAccounts, accountsPage, 'light', agent.dispatch_slots, agent.dispatch_order),
  } : undefined, [logicalAccounts, accountsPage, agent.dispatch_slots, agent.dispatch_order]);
  const hasOverride = agent.dispatch_slots != null || agent.dispatch_order != null;
  const custom = draft.slots !== null && (editingSlots || draft.slots !== undefined || hasOverride);
  const shownSlots = custom && effectiveSlots ? {...effectiveSlots,...draft.slots} : null;
  const slotChanges = Object.fromEntries(Object.entries(draft.slots ?? {}).filter(
    ([tier,value])=>!sameTierSlots(value,effectiveSlots?.[tier as TierId])));
  const slotsDirty = draft.slots === null ? hasOverride : Object.keys(slotChanges).length > 0;
  const patchBody = projectBody(agent, shown);
  const changeCount = Object.keys(patchBody).filter(key => !(key === 'login_mode' && shown.loginMode === agent.login_mode)).length + Number(slotsDirty);
  function edit(patch: Partial<ProjectDraft>): void {
    const fields = {...draft.fields, ...patch};
    for (const key of Object.keys(patch) as (keyof ProjectDraft)[]) {
      if (JSON.stringify(fields[key]) === JSON.stringify(saved[key])) delete fields[key];
    }
    setDraft({...draft, fields});
    setNotice(null);
  }

  function toggleGrant(grantId: string): void {
    const next = shown.grants.includes(grantId)
      ? shown.grants.filter((g) => g !== grantId)
      : [...shown.grants, grantId];
    edit({ grants: next });
  }

  function setAgentSlot(slotKey: string, nextSlot: DispatchSlotName): void {
    if (!shownSlots || !effectiveSlots) return;
    const base = shownSlots;
    const tierCfg = base[slotTier] ?? effectiveSlots[slotTier];
    if (tierCfg[nextSlot].includes(slotKey)) return;
    const p1 = tierCfg.p1.filter((k) => k !== slotKey);
    const p2 = tierCfg.p2.filter((k) => k !== slotKey);
    const off = tierCfg.off.filter((k) => k !== slotKey);
    if (nextSlot === 'p1') p1.push(slotKey);
    else if (nextSlot === 'off') off.push(slotKey);
    else p2.push(slotKey);
    setDraft({...draft, slots:{ ...draft.slots, [slotTier]: { p1, p2, off } },
      slotVersion: draft.slotVersion ?? agent.dispatch_config_version});
    setNotice(null);
  }

  async function handleSave(): Promise<void> {
    if (!changeCount || busy) return;
    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      if (slotsDirty && draft.slotVersion && draft.slotVersion !== agent.dispatch_config_version) {
        throw new Error(t('w3b.agent.staleSlots'));
      }
      const body: Record<string, unknown> = {
        ...patchBody,
        ...(slotsDirty ? { dispatch_slots: draft.slots === null ? null : slotChanges, dispatch_config_version: draft.slotVersion ?? agent.dispatch_config_version } : {}),
      };
      await put(`/api/projects/${encodeURIComponent(agent.id)}`, body);
      setDraft({});
      setEditingSlots(false);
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

  return (
    <div
      data-slot="v1-agent-settings"
      data-agent-mode={isDirectPersonalAgent ? 'direct' : 'orchestrated'}
      className="flex min-h-0 flex-1 flex-col bg-[var(--surface-primary)]"
    >
      <div className="@container/agent-settings min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"><div className="mx-auto grid min-w-0 max-w-[var(--content-max)] gap-x-8 gap-y-8 px-4 py-5 sm:px-6 @min-[64rem]/agent-settings:grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)] wide:px-8">
        {error && !changeCount ? (
          <p role="alert" className="col-span-full mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {humanizeDisplayPath(error)}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="col-span-full mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
            {notice}
          </p>
        ) : null}

        <PersonalSettings agent={agent} accounts={routerAccounts}/>
        <div className="min-w-0 divide-y divide-[var(--border-subtle)]">
          <h2 className="pb-2 text-base font-semibold">{t('w3b.agent.editHeading')}</h2>
        <section data-slot="v1-settings-basic" className="flex flex-col gap-4 py-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.basicTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.agentSettings.basicDesc')}</p>
            </div>
          </div>

          <div
            data-slot="v1-agent-identity-card"
            className="flex flex-col gap-3 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                data-slot="v1-agent-identity-trigger"
                aria-expanded={identityOpen}
                onClick={() => {
                  setIdentityPreview(undefined);
                  setIdentityOpen((open) => !open);
                }}
                className="group/avatar flex min-w-0 cursor-pointer items-center gap-3 rounded-[var(--radius-v1-sm)] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
              >
                <ProjectMark
                  name={shown.name || agent.name}
                  identity={shownIdentity}
                  className="size-10 rounded-[8px] text-sm transition-transform duration-100 group-hover/avatar:scale-[1.03]"
                />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                    {t('v1.identity.sectionLabel')}
                  </span>
                  <span className="text-[11.5px] text-[var(--fg-secondary)]">
                    {t(`v1.identity.color.${shownIdentity?.color ?? DEFAULT_AGENT_COLOR}`)}
                  </span>
                </div>
              </button>
              <div className="flex items-center gap-2">
                {identityOpen ? (
                  <span
                    aria-label={t('v1.identity.previewLabel')}
                    className="inline-flex max-w-[140px] items-center gap-1.5 rounded-[var(--radius-v1-sm)] bg-[var(--surface-chrome)] px-2 py-1 text-[11.5px] text-[var(--fg-secondary)]"
                  >
                    <ProjectMark
                      name={shown.name || agent.name}
                      identity={shownIdentity}
                      className="size-[15px] rounded-[3px] text-[9.5px]"
                    />
                    <span className="truncate">{shown.name || agent.name}</span>
                  </span>
                ) : null}
                <V1Button
                  size="xs"
                  variant="secondary"
                  aria-expanded={identityOpen}
                  onClick={() => {
                    setIdentityPreview(undefined);
                    setIdentityOpen((open) => !open);
                  }}
                >
                  <PaletteIcon className="size-3.5" aria-hidden="true" />
                  <span>{identityOpen ? t('v1.identity.closeEditor') : t('v1.identity.editButton')}</span>
                </V1Button>
              </div>
            </div>

            {identityOpen ? (
              <AgentIdentityEditor
                inline
                agentId={agent.id}
                agentName={shown.name || agent.name}
                currentIdentity={agent.identity}
                onPreviewChange={setIdentityPreview}
                onSaved={() => {
                  setIdentityPreview(undefined);
                  setIdentityOpen(false);
                  setNotice(t('v1.identity.saved'));
                }}
                onCancel={() => {
                  setIdentityPreview(undefined);
                  setIdentityOpen(false);
                }}
              />
            ) : null}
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
                  <option key={ra.id} value={ra.id}>{humanizeDisplayPath(ra.name)} ({ra.executor})</option>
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
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('w3b.agent.grants')}</h2>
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
              <p className="text-xs text-[var(--fg-secondary)]">{t('w3b.agent.slotDescription')}</p>
            </div>
            <Link
              to="/compute?tab=slots"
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
            <MemberSelection accounts={logicalAccounts} selected={shown.logins} disabled={Boolean(busy)}
              onChange={logins => edit({logins})} />
          ) : null}

          {/* Slot override mode */}
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <V1Button
              size="xs"
              variant={shownSlots === null ? 'primary' : 'secondary'}
              onClick={() => { setEditingSlots(false); setDraft({...draft, slots: hasOverride ? null : undefined, slotVersion: agent.dispatch_config_version}); }}
            >
              {t('v1b3.agentSettings.slotInherit')}
            </V1Button>
            <V1Button
              size="xs"
              variant={shownSlots !== null ? 'primary' : 'secondary'}
              disabled={!effectiveSlots || Boolean(busy)}
              onClick={() => { setEditingSlots(true); if (draft.slots === null) setDraft({...draft, slots: undefined}); }}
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
                  const label = humanizeDisplayPath(acc.name);
                  return (
                    <div key={acc.key} role="group" aria-label={label} className="flex items-center justify-between gap-3 py-2 text-xs">
                      <span className="text-[var(--fg-primary)]">{label}</span>
                      <div className="inline-flex items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5">
                        {(['p1', 'p2', 'off'] as const).map((s) => (
                          <button
                            key={s}
                            type="button"
                            aria-pressed={cur === s}
                            disabled={Boolean(busy)}
                            onClick={() => setAgentSlot(acc.slotKey, s)}
                            className={cn(
                              'h-5.5 cursor-pointer rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium',
                              cur === s ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]' : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                            )}
                          >
                            {s === 'p1' ? t('w3b.agent.primary') : s === 'p2' ? t('w3b.agent.fallback') : t('w3b.agent.off')}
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
                  {t('w3b.agent.sourcesHeading')}
                </span>
              </div>
              <span className="text-xs text-[var(--fg-tertiary)]">
                {t('w3b.agent.sourcesCount',{count:agent.sources.length})}
              </span>
            </summary>

            <div className="mt-5 flex flex-col divide-y divide-[var(--border-subtle)] pl-6">
              <div>
                <AgentSourcesSection
                  sources={shown.sources}
                  machines={shown.machines}
                  goneMachines={shown.clearGoneMachines ? 0 : agent.machines_gone ?? 0}
                  onWiden={() => edit({machines:[], clearGoneMachines:true})}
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

        </div>
        <div className="min-w-0 divide-y divide-[var(--border-subtle)]">
          <h2 className="pb-2 text-base font-semibold">{t('w3b.agent.immediate')}</h2>
          <section className="min-w-0 py-6"><AgentLeadsSection agent={agent}/></section>
          <Link to={`/agents/${encodeURIComponent(agent.id)}/schedule`} className="flex items-center justify-between gap-2 py-4 text-sm font-medium hover:underline">
            {t('schedule.manage')} <ChevronRight aria-hidden="true" className="size-4" />
          </Link>
          <section className="min-w-0 py-6" data-slot="v1-settings-channels">
            <h3 className="mb-3 text-sm font-semibold">{t('w3b.agent.groupBindings')}</h3>
            <GroupBindings projectId={agent.id} projectName={agent.name} />
          </section>
        {agent.category && <div className="flex items-center justify-between gap-2 py-5 text-sm">
          <span>{t('v1b3.agentSettings.categoryLabel')} · {agent.category}</span>
          <CategoryRename category={agent.category}/>
        </div>}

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
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                <span>{t('v1b3.agentSettings.deleteBtn')}</span>
              </V1Button>
            </div>
          </div>
        </section>
        </div>
      </div>
      </div>
      {changeCount > 0 && <div className="flex min-h-12 flex-none flex-wrap items-center justify-end gap-2 border-t border-[var(--border-section)] bg-[var(--surface-primary)] px-4 py-2 sm:px-8">
        {error && <span role="alert" className="mr-auto text-xs">{humanizeDisplayPath(error)}</span>}
        <V1Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={()=>{setDraft({});setEditingSlots(false);setError(null);}}>{t('w3b.agent.discard')}</V1Button>
        <V1Button size="sm" variant="primary" disabled={Boolean(busy) || !shown.name.trim()} onClick={()=>void handleSave()}>
          {busy === 'save' ? t('common.saving') : t('w3b.agent.apply',{count:changeCount})}
        </V1Button>
      </div>}
      <V1ConfirmDialog
        open={confirmArchiveOpen}
        title={t('v1b3.agentSettings.archiveTitle', { name: agent.name })}
        description={t('v1b3.agentSettings.archiveDesc')}
        confirmLabel={t('v1b3.agentSettings.archiveConfirm')}
        busy={busy === 'archive'}
        onConfirm={handleToggleArchive}
        onClose={() => setConfirmArchiveOpen(false)}
      />

      {confirmDeleteOpen && <DeleteAgent agent={agent} onClose={()=>setConfirmDeleteOpen(false)}/>}
    </div>
  );
}
