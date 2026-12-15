import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  Palette as PaletteIcon,
  Pause,
  Play,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { sameTierSlots, type DispatchSlotName, type DispatchSlotsConfig } from '@shared/dispatch-slots.ts';
import { effectiveProjectIdentity, type AgentIdentity } from '@shared/agent-identity.ts';
import type { TierId } from '@shared/tiers.ts';
import { ProjectMark } from '@/components/bits';
import { messageOf, post, put } from '@/lib/api';
import { savedPreferenceDraft } from '@/lib/assistant-preferences';
import { useI18n } from '@/lib/i18n';
import { effectiveSlots as effectiveTierSlots, resolveLogicalAccounts, retainMemberSlots, slotOf } from '@/lib/logical-accounts';
import { isPermanentActiveMachine } from '@/lib/machines';
import type { Placement, Project } from '@/lib/types';
import { projectRouterAccounts } from '@/lib/project-router-accounts';
import { draftOf, projectBody, withProject, type ProjectDraft } from '@/lib/projects';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, projectsQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import {
  humanizeDisplayPath,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
} from '../primitives.tsx';
import { AgentIdentityEditor } from '../sidebar/agent-identity-picker.tsx';
import { GroupBindings } from '../system/group-bindings';
import { CategoryRename } from './category-rename';
import { DeleteAgent } from './delete-agent';
import { machineDisplayLabel, needsMachine } from './placement-fields';
import { AgentLeadsSection } from './leads-section.tsx';
import { MemberSelection } from './member-selection';
import { PersonalSettings } from './personal-settings';
import { AgentRuntimeSection } from './runtime-section.tsx';
import {
  AGENT_SETTINGS_SECTIONS,
  AgentSettingsNav,
  parseAgentSettingsSection,
  type AgentSettingsSectionId,
} from './settings-nav.tsx';
import { AgentSourcesSection } from './sources-section.tsx';

interface SettingsDraft {
  fields?: Partial<ProjectDraft>;
  slots?: DispatchSlotsConfig | null;
  slotVersion?: string;
}

function readDraft(key: string): SettingsDraft {
  try { return JSON.parse(sessionStorage.getItem(key) ?? '{}') ?? {}; }
  catch { return {}; }
}

const runtimeKeys = new Set(['router', 'placement_mode', 'placement_machines', 'offline_policy', 'local_access']);
const GRANT_SPECS = [
  { id: 'accept', labelKey: 'v1b3.agentSettings.grantAccept', hintKey: 'v1b3.agentSettings.grantAcceptHint' },
  { id: 'integrate', labelKey: 'v1b3.agentSettings.grantIntegrate', hintKey: 'v1b3.agentSettings.grantIntegrateHint' },
  { id: 'release', labelKey: 'v1b3.agentSettings.grantRelease', hintKey: 'v1b3.agentSettings.grantReleaseHint' },
] as const;

const fieldInputClass = 'min-h-[var(--hit)] w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]';

export default function V1ProjectSettingsPage() {
  const { agent } = useV1Agent();
  const { t } = useI18n();
  return agent ? <AgentSettings key={agent.id} agent={agent} /> : <V1Empty title={t('v1.shell.projectNotFound')} />;
}

function AgentSettings({ agent }: { agent: Project }) {
  const { agentId, hasSubLeads, hasCodeSources, leads } = useV1Agent();
  const { t } = useI18n();
  const client = useQueryClient();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const activeSection = parseAgentSettingsSection(searchParams.get('section'));
  const currentSpec = AGENT_SETTINGS_SECTIONS.find((s) => s.id === activeSection) ?? AGENT_SETTINGS_SECTIONS[0]!;
  const contentRef = useRef<HTMLDivElement | null>(null);

  const { data: accountsPage } = useQuery({ ...accountsQuery, retry: false });
  const isDirectPersonalAgent = !hasSubLeads && !hasCodeSources;
  const storageKey = 'tycho.agent.settings.' + agentId;
  const [draft, setDraft] = useState(() => readDraft(storageKey));
  const [editingSlots, setEditingSlots] = useState(false);
  const [prefDirty, setPrefDirty] = useState(() => savedPreferenceDraft(agentId) !== null);

  useEffect(() => {
    try {
      if (Object.keys(draft).length) sessionStorage.setItem(storageKey, JSON.stringify(draft));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The in-memory draft remains editable when browser storage is unavailable. */ }
  }, [storageKey, draft]);

  useLayoutEffect(() => {
    const pane = contentRef.current;
    if (pane) pane.scrollTop = 0;
    if (pane?.parentElement) pane.parentElement.scrollTop = 0;
  }, [activeSection]);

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

  const needDispatch = activeSection === 'dispatch' || !!draft.slots;
  const logicalAccounts = useMemo(
    () => (needDispatch && accountsPage ? resolveLogicalAccounts(accountsPage, { projectId: agentId }) : []),
    [needDispatch, accountsPage, agentId],
  );
  const targets = useMemo(() => (accountsPage?.machines ?? []).filter(isPermanentActiveMachine), [accountsPage?.machines]);


  const saved = useMemo(() => draftOf(agent), [agent]);
  const shown = { ...saved, ...draft.fields };

  const effectiveSlots = useMemo(() => (needDispatch && accountsPage ? {
    standard: effectiveTierSlots(logicalAccounts, accountsPage, 'standard', agent.dispatch_slots, agent.dispatch_order),
    light: effectiveTierSlots(logicalAccounts, accountsPage, 'light', agent.dispatch_slots, agent.dispatch_order),
  } : undefined), [needDispatch, logicalAccounts, accountsPage, agent.dispatch_slots, agent.dispatch_order]);
  const hasOverride = agent.dispatch_slots != null || agent.dispatch_order != null;
  const custom = draft.slots !== null && (editingSlots || draft.slots !== undefined || hasOverride);
  const shownSlots = custom && effectiveSlots ? { ...effectiveSlots, ...draft.slots } : null;
  const slotChanges = Object.fromEntries(Object.entries(draft.slots ?? {}).filter(
    ([tier, value]) => !sameTierSlots(value, effectiveSlots?.[tier as TierId]),
  ));
  for (const tier of ['standard', 'light'] as const) {
    const next = slotChanges[tier];
    const before = effectiveSlots?.[tier];
    if (!next || !before) continue;
    const changed = new Set(logicalAccounts.filter(a => slotOf(before, a.slotKey) !== slotOf(next, a.slotKey)).map(a => a.slotKey));
    slotChanges[tier] = retainMemberSlots(logicalAccounts, agent.dispatch_slots?.[tier] ?? accountsPage?.dispatch_slots?.[tier],
      { p1: [...next.p1], p2: [...next.p2], off: [...next.off] }, changed);
  }
  const slotsDirty = draft.slots === null ? hasOverride : Object.keys(slotChanges).length > 0;
  const patchBody = projectBody(agent, shown);
  const activePatchKeys = Object.keys(patchBody).filter(
    (key) => !(key === 'login_mode' && shown.loginMode === agent.login_mode),
  );
  const invalidPlacement = needsMachine(shown);
  const changeCount = activePatchKeys.length + Number(slotsDirty);

  const dirtySections = new Set<AgentSettingsSectionId>();
  if (activePatchKeys.some(k => ['name', 'category', 'pinned'].includes(k))) dirtySections.add('general');
  if (activePatchKeys.some(k => runtimeKeys.has(k))) dirtySections.add('runtime');
  if (prefDirty) dirtySections.add('preferences');
  if (activePatchKeys.some(k => ['sources', 'machines', 'spawn_machines'].includes(k))) dirtySections.add('sources');
  if (activePatchKeys.some(k => ['grants', 'logins', 'login_mode'].includes(k)) || slotsDirty) dirtySections.add('dispatch');

  const navBadges = useMemo(() => ({
    sources: agent.sources.length,
    team: leads.length,
  }), [agent.sources.length, leads.length]);

  const edit = useCallback((patch: Partial<ProjectDraft>) => {
    setDraft(previous => {
      const fields = { ...previous.fields, ...patch };
      for (const key of Object.keys(patch) as (keyof ProjectDraft)[]) {
        if (JSON.stringify(fields[key]) === JSON.stringify(saved[key])) delete fields[key];
      }
      return { ...previous, fields };
    });
    setNotice(null);
  }, [saved]);
  const editPlacement = useCallback(<K extends keyof Placement>(key: K, value: Placement[K]) => edit({[key]:value}), [edit]);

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
    setDraft({
      ...draft,
      slots: { ...draft.slots, [slotTier]: { p1, p2, off } },
      slotVersion: draft.slotVersion ?? agent.dispatch_config_version,
    });
    setNotice(null);
  }

  async function handleSave(): Promise<void> {
    if (!changeCount || busy) return;
    if (invalidPlacement) return;
    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      if (slotsDirty && draft.slotVersion && draft.slotVersion !== agent.dispatch_config_version) {
        throw new Error(t('w3b.agent.staleSlots'));
      }
      const body: Record<string, unknown> = {
        ...patchBody,
        ...(slotsDirty ? {
          dispatch_slots: draft.slots === null ? null : slotChanges,
          dispatch_config_version: draft.slotVersion ?? agent.dispatch_config_version,
        } : {}),
      };
      const key = projectsQuery.queryKey;
      const before = client.getQueryState<Project[]>(key);
      const { project } = await put<{ project: Project }>(`/api/projects/${encodeURIComponent(agent.id)}`, body);
      // A concurrent read or invalidation makes the receipt's ordering ambiguous.
      const confirmed = Object.keys(body).every(k => runtimeKeys.has(k)) &&
        project?.id === agent.id && before?.fetchStatus === 'idle' && !before.isInvalidated &&
        before === client.getQueryState(key) && before.data?.includes(agent);
      if (confirmed && before.data) client.setQueryData(key, withProject(before.data, project));
      setDraft({});
      setEditingSlots(false);
      setNotice(t('v1b3.agentSettings.savedNotice'));
      await invalidateDomains(client, [confirmed ? 'projectRuntime' : 'projects', 'overview'], { projectId: agent.id });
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
      data-section={activeSection}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-primary)] [--settings-nav:216px] [--settings-panel:820px]"
    >
      <div
        data-slot="agent-settings-layout"
        className="grid min-h-0 min-w-0 flex-1 content-start overflow-y-auto overscroll-contain wide:overflow-hidden wide:grid-cols-[var(--settings-nav)_minmax(0,1fr)] wide:grid-rows-1"
      >
        <AgentSettingsNav
          active={activeSection}
          search={location.search}
          dirtySections={dirtySections}
          badges={navBadges}
        />

        <div
          ref={contentRef}
          data-slot="agent-settings-content"
          className="min-h-0 min-w-0 wide:overflow-y-auto wide:overscroll-contain wide:[scrollbar-gutter:stable] px-4 pt-5 pb-12 sm:px-6 wide:px-10"
        >
          <div
            data-slot="agent-settings-panel"
            className="flex w-full min-w-0 max-w-[var(--settings-panel)] flex-col gap-6"
          >
            <header className="flex flex-col gap-1 border-b border-[var(--border-subtle)] pb-4">
              <h2 className="text-base font-semibold tracking-tight text-[var(--fg-primary)]">
                {t(currentSpec.labelKey)}
              </h2>
              <p className="text-xs text-balance leading-relaxed text-[var(--fg-secondary)]">
                {t(currentSpec.descKey)}
              </p>
            </header>

            {error && !changeCount ? (
              <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
                {humanizeDisplayPath(error)}
              </p>
            ) : null}
            {notice ? (
              <p role="status" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
                {notice}
              </p>
            ) : null}

            {activeSection === 'general' ? (
              <section data-slot="v1-settings-basic" className="flex min-w-0 flex-col gap-6">
                <div
                  data-slot="v1-agent-identity-card"
                  className="flex flex-col gap-3 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-4 shadow-[var(--shadow-card)]"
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
                      className="group/avatar flex min-h-[40px] min-w-0 cursor-pointer items-center gap-3 rounded-[var(--radius-v1-sm)] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
                    >
                      <ProjectMark
                        id={agent.id}
                        name={shown.name || agent.name}
                        identity={shownIdentity}
                        className="size-10 rounded-[8px] text-sm transition-transform duration-100 group-hover/avatar:scale-[1.03]"
                      />
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                          {t('v1.identity.sectionLabel')}
                        </span>
                        <span className="text-[11.5px] text-[var(--fg-secondary)]">
                          {t(`v1.identity.color.${effectiveProjectIdentity(agent.id, shown.name || agent.name, shownIdentity).identity.color}`)}
                          {!identityOpen && (agent.identity_auto ?? effectiveProjectIdentity(agent.id, shown.name || agent.name, agent.identity).auto)
                            ? ` · ${t('v1.identity.autoBadge')}`
                            : ''}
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
                            id={agent.id}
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
                      identityAuto={agent.identity_auto}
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

                <div className="flex flex-col gap-5 text-xs">
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="v1-agent-name" className="font-medium text-[var(--fg-primary)]">
                      {t('v1b3.agentSettings.nameLabel')}
                    </label>
                    <input
                      id="v1-agent-name"
                      name="agent_name"
                      type="text"
                      value={shown.name}
                      disabled={Boolean(busy)}
                      onChange={(e) => edit({ name: e.target.value })}
                      autoComplete="off"
                      className={fieldInputClass}
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor="v1-agent-category" className="font-medium text-[var(--fg-primary)]">
                        {t('v1b3.agentSettings.categoryLabel')}
                      </label>
                      {agent.category ? <CategoryRename category={agent.category} /> : null}
                    </div>
                    <input
                      id="v1-agent-category"
                      name="agent_category"
                      type="text"
                      value={shown.category}
                      disabled={Boolean(busy)}
                      onChange={(e) => edit({ category: e.target.value })}
                      placeholder={t('v1b3.agentSettings.categoryPlaceholder')}
                      autoComplete="off"
                      className={fieldInputClass}
                    />
                  </div>

                  <label className="flex min-h-[40px] cursor-pointer items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-4 text-xs text-[var(--fg-primary)]">
                    <span className="font-medium">{t('v1b3.agentSettings.pinnedLabel')}</span>
                    <input
                      type="checkbox"
                      checked={shown.pinned}
                      disabled={Boolean(busy)}
                      onChange={(e) => edit({ pinned: e.target.checked })}
                      className="size-4 accent-[var(--cta-bg)]"
                    />
                  </label>
                </div>
              </section>
            ) : null}

            {activeSection === 'runtime' ? (
              <AgentRuntimeSection
                agent={agent}
                placement={shown}
                machines={targets}
                edit={editPlacement}
                account={shown.router?.account ?? null}
                tier={shown.router?.tier ?? null}
                host={accountsPage?.host_machine}
                hasSlotOverride={hasOverride}
                disabled={Boolean(busy)}
                search={location.search}
                onChange={(next) => edit({ router: next })}
              />
            ) : null}

            {activeSection === 'preferences' ? (
              <PersonalSettings agent={agent} accounts={projectRouterAccounts(agent, shown, agent.router?.account).filter(a => !a.reason)} onDraftChange={setPrefDirty} />
            ) : null}

            {activeSection === 'sources' ? (
              <section className="flex min-w-0 flex-col gap-4">
                <details
                  data-slot="v1-agent-advanced-engineering"
                  data-direct-agent={isDirectPersonalAgent ? 'true' : 'false'}
                  open={advancedOpen}
                  onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
                  className="flex flex-col"
                >
                  <summary className="flex min-h-[40px] cursor-pointer list-none items-center justify-between gap-3 rounded-[var(--radius-v1-sm)] py-1 transition-[color] duration-[75ms] hover:text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] [&::-webkit-details-marker]:hidden">
                    <div className="flex items-center gap-2">
                      <ChevronRight
                        className={cn('size-4 flex-none text-[var(--fg-tertiary)] transition-transform duration-150', advancedOpen && 'rotate-90')}
                        aria-hidden="true"
                      />
                      <span className="text-sm font-semibold text-[var(--fg-primary)]">
                        {t('w3b.agent.sourcesHeading')}
                      </span>
                    </div>
                    <span className="text-xs text-[var(--fg-tertiary)] tabular-nums">
                      {t('w3b.agent.sourcesCount', { count: agent.sources.length })}
                    </span>
                  </summary>

                  <div className="mt-4 flex flex-col border-t border-[var(--border-subtle)] pt-5">
                    <AgentSourcesSection
                      sources={shown.sources}
                      machines={shown.machines}
                      goneMachines={shown.clearGoneMachines ? 0 : agent.machines_gone ?? 0}
                      onClearGone={() => edit({ clearGoneMachines: true })}
                      onWiden={() => edit({ machines: [], clearGoneMachines: true })}
                      allMachines={targets.map(m => ({uid:m.uid, name:machineDisplayLabel(m), online:Boolean(m.node?.connected)}))}
                      spawnMachines={shown.spawnMachines}
                      disabled={Boolean(busy)}
                      onChangeSources={(next) => edit({ sources: next })}
                      onChangeMachines={(next) => edit({ machines: next })}
                      onChangeSpawnMachines={(next) => edit({ spawnMachines: next })}
                    />
                  </div>
                </details>
              </section>
            ) : null}

            {activeSection === 'dispatch' ? (
              <div className="flex min-w-0 flex-col divide-y divide-[var(--border-subtle)]">
                <section data-slot="v1-settings-grants" className="flex flex-col gap-3 pb-6">
                  <div className="flex flex-col gap-0.5">
                    <h3 className="text-sm font-semibold text-[var(--fg-primary)]">{t('w3b.agent.grants')}</h3>
                    <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.agentSettings.grantsDesc')}</p>
                  </div>
                  <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                    {GRANT_SPECS.map((g) => (
                      <label
                        key={g.id}
                        className="flex min-h-[44px] cursor-pointer items-start justify-between gap-4 py-3 text-xs"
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
                          className="mt-0.5 size-4 flex-none accent-[var(--cta-bg)]"
                        />
                      </label>
                    ))}
                  </div>
                </section>

                <section data-slot="v1-settings-compute" className="flex flex-col gap-4 pt-6">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex flex-col gap-0.5">
                      <h3 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.computeTitle')}</h3>
                      <p className="text-xs text-[var(--fg-secondary)]">{t('w3b.agent.slotDescription')}</p>
                    </div>
                    <Link
                      to="/compute?edit=slots"
                      className="inline-flex min-h-[32px] items-center gap-1 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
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
                    <MemberSelection
                      accounts={logicalAccounts}
                      selected={shown.logins}
                      disabled={Boolean(busy)}
                      onChange={(logins) => edit({ logins })}
                    />
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                    <V1Button
                      size="xs"
                      variant={shownSlots === null ? 'primary' : 'secondary'}
                      onClick={() => {
                        setEditingSlots(false);
                        setDraft({
                          ...draft,
                          slots: hasOverride ? null : undefined,
                          slotVersion: agent.dispatch_config_version,
                        });
                      }}
                    >
                      {t('v1b3.agentSettings.slotInherit')}
                    </V1Button>
                    <V1Button
                      size="xs"
                      variant={shownSlots !== null ? 'primary' : 'secondary'}
                      disabled={!effectiveSlots || Boolean(busy)}
                      onClick={() => {
                        setEditingSlots(true);
                        if (draft.slots === null) setDraft({ ...draft, slots: undefined });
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
                          const label = humanizeDisplayPath(acc.name);
                          return (
                            <div key={acc.key} role="group" aria-label={label} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                              <span className="min-w-0 truncate text-[var(--fg-primary)]">{label}</span>
                              <div className="inline-flex items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5">
                                {(['p1', 'p2', 'off'] as const).map((s) => (
                                  <button
                                    key={s}
                                    type="button"
                                    aria-pressed={cur === s}
                                    disabled={Boolean(busy)}
                                    onClick={() => setAgentSlot(acc.slotKey, s)}
                                    className={cn(
                                      'min-h-[26px] cursor-pointer rounded-[var(--radius-v1-xs)] px-2.5 text-[11px] font-medium transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]',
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
              </div>
            ) : null}

            {activeSection === 'team' ? (
              <div className="flex min-w-0 flex-col divide-y divide-[var(--border-subtle)]">
                <section className="min-w-0 pb-6">
                  <AgentLeadsSection agent={agent} data={accountsPage} machines={targets} />
                </section>

                <section className="py-5">
                  <Link
                    to={`/agents/${encodeURIComponent(agent.id)}/schedule`}
                    className="group flex min-h-[44px] items-center justify-between gap-3 rounded-[var(--radius-v1-sm)] px-2 py-2 no-underline transition-[background-color] duration-150 hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]"
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <CalendarClock className="mt-0.5 size-4 flex-none text-[var(--fg-secondary)]" aria-hidden="true" />
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-sm font-medium text-[var(--fg-primary)] group-hover:text-[var(--accent)]">
                          {t('schedule.manage')}
                        </span>
                        <span className="text-xs text-[var(--fg-secondary)]">
                          {t('v1.agentSettings.scheduleRowDesc')}
                        </span>
                      </div>
                    </div>
                    <ChevronRight aria-hidden="true" className="size-4 flex-none text-[var(--fg-tertiary)] group-hover:text-[var(--fg-primary)]" />
                  </Link>
                </section>

                <section className="min-w-0 pt-6" data-slot="v1-settings-channels">
                  <h3 className="mb-3 text-sm font-semibold text-[var(--fg-primary)]">{t('w3b.agent.groupBindings')}</h3>
                  <GroupBindings projectId={agent.id} projectName={agent.name} />
                </section>
              </div>
            ) : null}

            {activeSection === 'danger' ? (
              <section data-slot="v1-settings-lifecycle" className="flex flex-col gap-4">
                <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)] text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.pauseLabel')}</span>
                      <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.pauseHint')}</span>
                    </div>
                    <V1Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => void handleTogglePause()}>
                      {agent.paused_at ? <Play className="size-3.5" aria-hidden="true" /> : <Pause className="size-3.5" aria-hidden="true" />}
                      <span>{agent.paused_at ? t('v1b3.agentSettings.resumeBtn') : t('v1b3.agentSettings.pauseBtn')}</span>
                    </V1Button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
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

                  <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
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
            ) : null}
          </div>
        </div>
      </div>

      {changeCount > 0 ? (
        <div
          data-slot="agent-settings-save-bar"
          className="flex-none border-t border-[var(--border-section)] px-4 py-2 sm:px-6 wide:px-10"
        >
          <div className="flex max-w-[var(--settings-panel)] flex-wrap items-center justify-end gap-2 wide:ml-[var(--settings-nav)] [&_button]:min-h-10">
            {error ? (
              <span role="alert" className="mr-auto text-xs text-[var(--state-failed)] wrap-anywhere">
                {humanizeDisplayPath(error)}
              </span>
            ) : (
              <span role="status" className="mr-auto text-xs leading-6 font-medium text-[var(--fg-secondary)] tabular-nums">
                {invalidPlacement ? t('v1.placement.required') : t(changeCount === 1 ? 'v1.agentSettings.unsavedOne' : 'v1.agentSettings.unsavedCount', { count: changeCount })}
              </span>
            )}
            <V1Button
              size="sm"
              variant="secondary"
              disabled={Boolean(busy)}
              onClick={() => { setDraft({}); setEditingSlots(false); setError(null); }}
            >
              {t('w3b.agent.discard')}
            </V1Button>
            <V1Button
              size="sm"
              variant="primary"
              className="placement-save"
              disabled={Boolean(busy) || invalidPlacement || !shown.name.trim()}
              onClick={() => void handleSave()}
            >
              {busy === 'save' ? t('common.saving') : t(changeCount === 1 ? 'w3b.agent.applyOne' : 'w3b.agent.apply', { count: changeCount })}
            </V1Button>
          </div>
        </div>
      ) : null}

      <V1ConfirmDialog
        open={confirmArchiveOpen}
        title={t('v1b3.agentSettings.archiveTitle', { name: agent.name })}
        description={t('v1b3.agentSettings.archiveDesc')}
        confirmLabel={t('v1b3.agentSettings.archiveConfirm')}
        busy={busy === 'archive'}
        onConfirm={handleToggleArchive}
        onClose={() => setConfirmArchiveOpen(false)}
      />

      {confirmDeleteOpen ? <DeleteAgent agent={agent} onClose={() => setConfirmDeleteOpen(false)} /> : null}
    </div>
  );
}
