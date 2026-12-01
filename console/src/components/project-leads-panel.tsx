// Collapsible Domain Leads management section rendered inside Project Settings → Router tab.
// Zero-intrusion when empty; supports creating, editing, waking, retiring (with task migration),
// per-lead delivery grant overrides, and Host vs. Node-hosted placement pools.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Cpu, Layers, Pencil, Pin, Play, Plus, Power, RotateCcw, Server, ShieldCheck, Users } from 'lucide-react';
import { useState } from 'react';
import { GRANT_IDS, GRANTS, isGrantId, type GrantId } from '@shared/grants.ts';
import { loginName } from '@shared/logins.ts';
import { TIERS, tierValueFrom } from '@shared/tiers.ts';
import { Field, Note, Problem } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice, Radio } from '@/components/ui/checkbox';
import { Sheet, SheetContent } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { loginChoices } from '@/lib/logins';
import { isPermanentActiveMachine, machineRefMatches, resolveMachineDisplayName } from '@/lib/machines';
import { PAGE, projectLeadsQuery } from '@/lib/queries';
import type { AccountsAndMachines, LeadOfflinePolicy, LeadPlacementMode, Project, ProjectLead } from '@/lib/types';

interface LeadDraft {
  id: string | null;
  name: string;
  charter: string;
  customGrants: boolean;
  grants: GrantId[];
  placementMode: LeadPlacementMode;
  placementMachines: string[];
  offlinePolicy: LeadOfflinePolicy;
  dormantAfterDays: string;
  pinned: boolean;
  knowledgePrefixes: string;
  defaultPoolId: string;
  routerAccount: string;
  routerTier: string;
}

function normalizedGrants(raw: readonly string[] | undefined | null): GrantId[] {
  if (!raw) return [];
  return GRANT_IDS.filter((id) => raw.includes(id));
}

function emptyDraft(projectGrants: readonly GrantId[]): LeadDraft {
  return {
    id: null,
    name: '',
    charter: '',
    customGrants: false,
    grants: [...projectGrants],
    placementMode: 'host',
    placementMachines: [],
    offlinePolicy: 'queue',
    dormantAfterDays: '',
    pinned: false,
    knowledgePrefixes: '',
    defaultPoolId: '',
    routerAccount: '',
    routerTier: '',
  };
}

function draftFromLead(lead: ProjectLead, projectGrants: readonly GrantId[]): LeadDraft {
  const custom = lead.grants_override !== null;
  return {
    id: lead.id,
    name: lead.name,
    charter: lead.charter,
    customGrants: custom,
    grants: custom ? lead.grants_override!.filter(isGrantId) : [...projectGrants],
    placementMode: lead.placement_mode,
    placementMachines: [...lead.placement_machines],
    offlinePolicy: lead.offline_policy,
    dormantAfterDays: lead.dormant_after_days === null ? '' : String(lead.dormant_after_days),
    pinned: lead.pinned,
    knowledgePrefixes: lead.knowledge_prefixes.join(', '),
    defaultPoolId: lead.default_pool_id ?? '',
    routerAccount: lead.router_account ?? '',
    routerTier: lead.router_tier ?? '',
  };
}

export function ProjectLeadsPanel({
  project,
  options,
}: {
  project: Project;
  options: AccountsAndMachines | undefined;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [showRetired, setShowRetired] = useState(false);
  const leadsRes = useQuery(projectLeadsQuery(project.id, true));
  const allLeads = leadsRes.data ?? [];
  const liveLeads = allLeads.filter((l) => l.state !== 'retired');
  const retiredLeads = allLeads.filter((l) => l.state === 'retired');
  const shownLeads = showRetired ? allLeads : liveLeads;

  const [editing, setEditing] = useState<LeadDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyLeadId, setBusyLeadId] = useState<string | null>(null);

  const [retiring, setRetiring] = useState<ProjectLead | null>(null);
  const [retireTarget, setRetireTarget] = useState<string>('none');
  const [retireReason, setRetireReason] = useState('');
  const [retireError, setRetireError] = useState<string | null>(null);
  const [reorderStatus, setReorderStatus] = useState('');

  const allRawMachines = options?.machines ?? [];
  // Persistent Domain Lead placement only offers permanent active machines (never ephemeral/pool pods).
  const machines = allRawMachines.filter(isPermanentActiveMachine);
  const allPools = options?.pools ?? [];
  const pools = allPools.filter((pool) => pool.project_ids === null || pool.project_ids.includes(project.id));
  const poolNameOf = (poolId: string): string => allPools.find((p) => p.id === poolId)?.name ?? poolId;
  const projectGrants = normalizedGrants(project.grants);
  const formatGrantList = (list: readonly GrantId[]): string => (
    list.length > 0
      ? list.map((id) => GRANTS[id].label).join(' · ')
      : t('proj.leads.grantsNone')
  );
  const allLogins = loginChoices(options);
  const controllerLogins = options
    ? [
      ...options.accounts.filter((login) => login.can_route),
      ...options.machines.flatMap((machine) => (machine.logins ?? []).filter((login) => login.can_route && login.configured && login.id !== null)),
    ]
    : [];
  const selectedController = editing?.routerAccount
    ? controllerLogins.find((each) => each.id === editing.routerAccount)
    : undefined;

  async function refreshLeads(): Promise<void> {
    await Promise.all([
      client.invalidateQueries({ queryKey: [PAGE, 'project-leads', project.id] }),
      client.invalidateQueries({ queryKey: [PAGE, 'conversation', project.id] }),
      client.invalidateQueries({ queryKey: ['approvals'] }),
    ]);
  }

  async function saveDraft(): Promise<void> {
    if (!editing || saving) return;
    setSaving(true);
    setFormError(null);
    const prefixes = editing.knowledgePrefixes
      .split(/[,\n，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const body = {
      name: editing.name.trim(),
      charter: editing.charter.trim(),
      grants_override: editing.customGrants ? editing.grants : null,
      placement_mode: editing.placementMode,
      placement_machines: editing.placementMode === 'machine' ? editing.placementMachines : [],
      offline_policy: editing.offlinePolicy,
      dormant_after_days: editing.dormantAfterDays.trim() === '' ? null : Number(editing.dormantAfterDays.trim()),
      pinned: editing.pinned,
      knowledge_prefixes: prefixes,
      default_pool_id: editing.defaultPoolId || null,
      router_account: editing.routerAccount || null,
      router_tier: editing.routerAccount ? (editing.routerTier || null) : null,
    };
    try {
      if (editing.id) {
        await put(`/api/projects/${encodeURIComponent(project.id)}/leads/${encodeURIComponent(editing.id)}`, body);
      } else {
        await post(`/api/projects/${encodeURIComponent(project.id)}/leads`, body);
      }
      setEditing(null);
      await refreshLeads();
    } catch (error) {
      setFormError(messageOf(error));
    } finally {
      setSaving(false);
    }
  }

  async function activateLead(lead: ProjectLead): Promise<void> {
    setBusyLeadId(lead.id);
    setActionError(null);
    try {
      await post(`/api/projects/${encodeURIComponent(project.id)}/leads/${encodeURIComponent(lead.id)}/activate`, {});
      await refreshLeads();
    } catch (error) {
      setActionError(messageOf(error));
    } finally {
      setBusyLeadId(null);
    }
  }

  async function confirmRetire(): Promise<void> {
    if (!retiring) return;
    setBusyLeadId(retiring.id);
    setRetireError(null);
    const body: Record<string, unknown> = {
      ...(retireReason.trim() ? { reason: retireReason.trim() } : {}),
      ...(retireTarget === 'root' ? { migrate_to_project: true } : {}),
      ...(retireTarget !== 'none' && retireTarget !== 'root' ? { migrate_to_lead_id: retireTarget } : {}),
    };
    try {
      await post(`/api/projects/${encodeURIComponent(project.id)}/leads/${encodeURIComponent(retiring.id)}/retire`, body);
      setRetiring(null);
      setRetireReason('');
      setRetireTarget('none');
      await refreshLeads();
    } catch (error) {
      setRetireError(messageOf(error));
    } finally {
      setBusyLeadId(null);
    }
  }

  function togglePoolMachine(machineId: string, checked: boolean): void {
    if (!editing) return;
    const matched = allRawMachines.find((m) => m.id === machineId || m.uid === machineId);
    const already = editing.placementMachines.some((ref) => (matched ? machineRefMatches(matched, ref) : ref === machineId));
    const next = checked
      ? (already ? editing.placementMachines : [...editing.placementMachines, matched?.id ?? machineId])
      : editing.placementMachines.filter((ref) => !(matched ? machineRefMatches(matched, ref) : ref === machineId));
    setEditing({ ...editing, placementMachines: next });
  }

  function movePlacementMachine(index: number, delta: -1 | 1): void {
    if (!editing) return;
    const target = index + delta;
    if (target < 0 || target >= editing.placementMachines.length) return;
    const next = [...editing.placementMachines];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    setEditing({ ...editing, placementMachines: next });
    const name = resolveMachineDisplayName(allRawMachines, moved!);
    setReorderStatus(t('proj.leads.machineReorderedStatus', { machine: name, rank: target + 1 }));
  }

  function toggleLeadGrant(grantId: GrantId, enabled: boolean): void {
    if (!editing) return;
    const next = enabled
      ? GRANT_IDS.filter((id) => id === grantId || editing.grants.includes(id))
      : editing.grants.filter((id) => id !== grantId);
    setEditing({ ...editing, grants: next });
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Users className="size-3.5" aria-hidden="true" />
          <span>{liveLeads.length}</span>
          {retiredLeads.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowRetired((v) => !v)}
              className="cursor-pointer text-xs text-link hover:underline"
            >
              {showRetired ? t('proj.leads.hideRetired') : t('proj.leads.showRetired', { count: retiredLeads.length })}
            </button>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setFormError(null);
            setEditing(emptyDraft(projectGrants));
          }}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          {t('proj.leads.addBtn')}
        </Button>
      </div>

      {actionError ? <Problem role="alert">{actionError}</Problem> : null}

      {shownLeads.length === 0 ? (
        <Note className="rounded-lg border border-dashed border-border bg-muted/25 px-3 py-2.5 text-xs">
          {t('proj.leads.empty')}
        </Note>
      ) : (
        <ul className="grid gap-2">
          {shownLeads.map((lead) => {
            const stateTone = lead.state === 'active' ? 'success' : lead.state === 'dormant' ? 'waiting' : 'ended';
            const stateLabel = lead.state === 'active'
              ? t('proj.leads.stateActive')
              : lead.state === 'dormant'
                ? t('proj.leads.stateDormant')
                : t('proj.leads.stateRetired');
            const isBusy = busyLeadId === lead.id;
            return (
              <li
                key={lead.id}
                className="rounded-lg border border-border bg-background/80 p-3 text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-foreground">{lead.name}</span>
                      <Badge tone={stateTone}>{stateLabel}</Badge>
                      {lead.pinned ? (
                        <Badge tone="plain">
                          <Pin className="size-2.5" aria-hidden="true" />
                          {t('proj.leads.pinnedBadge')}
                        </Badge>
                      ) : null}
                      {lead.placement_mode === 'machine' ? (
                        <Badge tone={lead.offline_reason ? 'waiting' : 'running'}>
                          <Server className="size-2.5" aria-hidden="true" />
                          {t('proj.leads.placementMachine', {
                            machines: lead.placement_machines.map((ref) => resolveMachineDisplayName(allRawMachines, ref)).join(' → '),
                          })}
                        </Badge>
                      ) : (
                        <Badge tone="plain">
                          <Cpu className="size-2.5" aria-hidden="true" />
                          {t('proj.leads.placementHost')}
                        </Badge>
                      )}
                      {lead.default_pool_id ? (
                        <Badge tone="plain">
                          <Layers className="size-2.5" aria-hidden="true" />
                          {t('proj.leads.defaultPoolBadge', { pool: poolNameOf(lead.default_pool_id) })}
                        </Badge>
                      ) : null}
                      {lead.grants_override !== null ? (
                        <Badge tone="plain">
                          <ShieldCheck className="size-2.5" aria-hidden="true" />
                          {t('proj.leads.grantsCustomBadge', {
                            grants: formatGrantList(normalizedGrants(lead.grants_override)),
                          })}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">{lead.charter}</p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-faint">
                      <span>{t('proj.leads.dormantDays', { days: lead.effective_dormant_days })}</span>
                      {lead.placement_mode === 'machine' ? (
                        <span>{lead.offline_policy === 'fallback_host' ? t('proj.leads.offlineFallback') : t('proj.leads.offlineQueue')}</span>
                      ) : null}
                      {lead.offline_reason ? (
                        <span className="text-waiting-foreground">{lead.offline_reason}</span>
                      ) : null}
                    </div>
                  </div>
                  {lead.state !== 'retired' ? (
                    <div className="flex flex-none flex-wrap items-center gap-1">
                      {lead.state === 'dormant' ? (
                        <Button size="sm" variant="ghost" disabled={isBusy} onClick={() => void activateLead(lead)}>
                          <Play className="size-3" aria-hidden="true" />
                          {t('proj.leads.activateBtn')}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => {
                          setFormError(null);
                          setEditing(draftFromLead(lead, projectGrants));
                        }}
                      >
                        <Pencil className="size-3" aria-hidden="true" />
                        {t('proj.leads.editBtn')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => {
                          setRetireError(null);
                          setRetireReason('');
                          setRetireTarget(lead.active_tasks > 0 ? 'root' : 'none');
                          setRetiring(lead);
                        }}
                      >
                        <Power className="size-3" aria-hidden="true" />
                        {t('proj.leads.retireBtn')}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Sheet open={editing !== null} onOpenChange={(open) => { if (!open && !saving) setEditing(null); }}>
        {editing ? (
          <SheetContent title={editing.id ? t('proj.leads.sheetEditTitle') : t('proj.leads.sheetCreateTitle')}>
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void saveDraft();
              }}
            >
              <Field label={t('proj.leads.fieldName')}>
                <Input
                  value={editing.name}
                  placeholder={t('proj.leads.fieldNamePlaceholder')}
                  disabled={saving}
                  onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                />
              </Field>
              <Field label={t('proj.leads.fieldCharter')}>
                <Textarea
                  rows={3}
                  value={editing.charter}
                  placeholder={t('proj.leads.fieldCharterPlaceholder')}
                  disabled={saving}
                  onChange={(event) => setEditing({ ...editing, charter: event.target.value })}
                />
              </Field>
              <Field label={t('proj.leads.fieldGrants')} hint={t('proj.leads.grantsHint')}>
                <div className="grid gap-2.5">
                  <div className="flex flex-wrap gap-4">
                    <Choice>
                      <Radio
                        name="lead-grants-mode"
                        checked={!editing.customGrants}
                        disabled={saving}
                        onChange={() => setEditing({ ...editing, customGrants: false, grants: [...projectGrants] })}
                      />
                      <span>
                        {t('proj.leads.grantsInherit', { grants: formatGrantList(projectGrants) })}
                      </span>
                    </Choice>
                    <Choice>
                      <Radio
                        name="lead-grants-mode"
                        checked={editing.customGrants}
                        disabled={saving}
                        onChange={() => setEditing({ ...editing, customGrants: true })}
                      />
                      <span>{t('proj.leads.grantsCustom')}</span>
                    </Choice>
                  </div>
                  {editing.customGrants ? (
                    <div className="grid gap-2.5 rounded-lg border border-border bg-muted/35 p-3">
                      {GRANT_IDS.map((grantId) => {
                        const on = editing.grants.includes(grantId);
                        return (
                          <Choice key={grantId} className="items-start">
                            <Switch
                              aria-label={GRANTS[grantId].label}
                              className="mt-0.5"
                              checked={on}
                              disabled={saving}
                              onCheckedChange={(checked) => toggleLeadGrant(grantId, checked)}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block text-sm font-medium text-foreground">{GRANTS[grantId].label}</span>
                              <span className="block text-xs text-muted-foreground">{GRANTS[grantId].hint}</span>
                            </span>
                          </Choice>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              </Field>
              <Field label={t('proj.leads.fieldPlacement')}>
                <div className="flex flex-wrap gap-4">
                  <Choice>
                    <Radio
                      name="lead-placement-mode"
                      checked={editing.placementMode === 'host'}
                      disabled={saving}
                      onChange={() => setEditing({ ...editing, placementMode: 'host' })}
                    />
                    <span>{t('proj.leads.fieldPlacementHost')}</span>
                  </Choice>
                  <Choice>
                    <Radio
                      name="lead-placement-mode"
                      checked={editing.placementMode === 'machine'}
                      disabled={saving}
                      onChange={() => setEditing({ ...editing, placementMode: 'machine' })}
                    />
                    <span>{t('proj.leads.fieldPlacementMachine')}</span>
                  </Choice>
                </div>
              </Field>
              {editing.placementMode === 'machine' ? (
                <>
                  <Field label={t('proj.leads.fieldMachines')} hint={t('proj.leads.fieldMachinesHint')}>
                    <p role="status" className="sr-only">{reorderStatus}</p>
                    {machines.length === 0 && editing.placementMachines.length === 0 ? (
                      <Note>{t('proj.leads.fieldNoMachines')}</Note>
                    ) : (
                      <div className="grid gap-2">
                        {editing.placementMachines.length > 0 ? (
                          <ol aria-label={t('proj.leads.selectedPriorityAria')} className="grid gap-1 rounded-lg border border-border bg-surface/55 p-2">
                            {editing.placementMachines.map((ref, idx) => {
                              const resolved = allRawMachines.find((m) => machineRefMatches(m, ref));
                              const displayName = resolved?.id ?? ref;
                              const isLegacyInvalid = !resolved || !isPermanentActiveMachine(resolved);
                              return (
                                <li key={ref} className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-muted/50">
                                  <Badge tone={idx === 0 ? 'running' : 'plain'} className="w-7 justify-center font-mono text-[10px] tabular-nums">
                                    #{idx + 1}
                                  </Badge>
                                  <Checkbox
                                    checked
                                    disabled={saving}
                                    aria-label={displayName}
                                    onChange={() => togglePoolMachine(ref, false)}
                                  />
                                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{displayName}</span>
                                  {isLegacyInvalid ? (
                                    <Badge tone="waiting" className="text-[10px]">{t('proj.leads.machineInvalidBadge')}</Badge>
                                  ) : (
                                    <Badge tone={resolved.node?.connected ? 'success' : 'ended'} className="text-[10px]">
                                      {resolved.node?.connected ? t('updates.nodeStatusSynced') : t('updates.nodeStatusOffline')}
                                    </Badge>
                                  )}
                                  <div className="flex flex-none items-center gap-0.5">
                                    <Button
                                      type="button"
                                      size="icon-sm"
                                      variant="ghost"
                                      className="size-6"
                                      disabled={saving || idx === 0}
                                      aria-label={t('proj.leads.moveUpAria', { machine: displayName })}
                                      onClick={() => movePlacementMachine(idx, -1)}
                                    >
                                      <ArrowUp className="size-3" aria-hidden="true" />
                                    </Button>
                                    <Button
                                      type="button"
                                      size="icon-sm"
                                      variant="ghost"
                                      className="size-6"
                                      disabled={saving || idx === editing.placementMachines.length - 1}
                                      aria-label={t('proj.leads.moveDownAria', { machine: displayName })}
                                      onClick={() => movePlacementMachine(idx, 1)}
                                    >
                                      <ArrowDown className="size-3" aria-hidden="true" />
                                    </Button>
                                  </div>
                                </li>
                              );
                            })}
                          </ol>
                        ) : null}
                        {machines.filter((m) => !editing.placementMachines.some((ref) => machineRefMatches(m, ref))).length > 0 ? (
                          <div className="grid gap-1.5 rounded-lg border border-border p-2.5">
                            {machines
                              .filter((m) => !editing.placementMachines.some((ref) => machineRefMatches(m, ref)))
                              .map((m) => (
                                <Choice key={m.uid}>
                                  <Checkbox
                                    checked={false}
                                    disabled={saving}
                                    onChange={(event) => togglePoolMachine(m.id, event.target.checked)}
                                  />
                                  <span className="text-xs">{m.id}</span>
                                  <Badge tone={m.node?.connected ? 'success' : 'ended'} className="ml-auto">
                                    {m.node?.connected ? t('updates.nodeStatusSynced') : t('updates.nodeStatusOffline')}
                                  </Badge>
                                </Choice>
                              ))}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </Field>
                  <Field label={t('proj.leads.fieldOfflinePolicy')}>
                    <Select
                      value={editing.offlinePolicy}
                      disabled={saving}
                      onChange={(event) => setEditing({ ...editing, offlinePolicy: event.target.value as LeadOfflinePolicy })}
                    >
                      <Option value="queue">{t('proj.leads.offlineQueue')}</Option>
                      <Option value="fallback_host">{t('proj.leads.offlineFallback')}</Option>
                    </Select>
                  </Field>
                </>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('proj.leads.fieldDormantDays')}>
                  <Input
                    type="number"
                    min={1}
                    max={365}
                    value={editing.dormantAfterDays}
                    disabled={saving}
                    onChange={(event) => setEditing({ ...editing, dormantAfterDays: event.target.value })}
                  />
                </Field>
                <div className="flex items-end pb-1">
                  <Choice>
                    <Switch
                      checked={editing.pinned}
                      disabled={saving}
                      onCheckedChange={(checked) => setEditing({ ...editing, pinned: checked })}
                    />
                    <span className="text-xs">{t('proj.leads.fieldPinned')}</span>
                  </Choice>
                </div>
              </div>
              <Field label={t('proj.leads.fieldPrefixes')}>
                <Input
                  value={editing.knowledgePrefixes}
                  placeholder={t('proj.leads.fieldPrefixesPlaceholder')}
                  disabled={saving}
                  onChange={(event) => setEditing({ ...editing, knowledgePrefixes: event.target.value })}
                />
              </Field>
              {pools.length > 0 || editing.defaultPoolId ? (
                <Field label={t('proj.leads.fieldDefaultPool')} hint={t('proj.leads.fieldDefaultPoolHint')}>
                  <Select
                    value={editing.defaultPoolId}
                    disabled={saving}
                    onChange={(event) => setEditing({ ...editing, defaultPoolId: event.target.value })}
                  >
                    <Option value="">{t('proj.leads.defaultPoolNone')}</Option>
                    {editing.defaultPoolId && !pools.some((p) => p.id === editing.defaultPoolId) ? (
                      <Option value={editing.defaultPoolId}>
                        {t('proj.leads.defaultPoolUnavailable', { pool: editing.defaultPoolId })}
                      </Option>
                    ) : null}
                    {pools.map((pool) => (
                      <Option key={pool.id} value={pool.id}>{pool.name} ({pool.id})</Option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              {controllerLogins.length > 0 ? (
                <Field label={t('proj.leads.fieldRouterAccount')}>
                  <div className="grid gap-2">
                    <Select
                      value={editing.routerAccount}
                      disabled={saving}
                      onChange={(event) => setEditing({ ...editing, routerAccount: event.target.value, routerTier: '' })}
                    >
                      <Option value="">{t('proj.settings.routerDefaultOption')}</Option>
                      {controllerLogins.map(({ id, name, executor }) => (
                        <Option key={id} value={id!}>{loginName(allLogins.find((each) => each.id === id) ?? { name })} · {executor}</Option>
                      ))}
                    </Select>
                    {selectedController ? (
                      <Select
                        value={editing.routerTier}
                        disabled={saving}
                        onChange={(event) => setEditing({ ...editing, routerTier: event.target.value })}
                      >
                        <Option value="">{t('proj.settings.routerDefaultTier')}</Option>
                        {TIERS.filter(({ id }) => tierValueFrom(selectedController.tiers, id)).map(({ id, label }) => (
                          <Option key={id} value={id}>{label}</Option>
                        ))}
                      </Select>
                    ) : null}
                  </div>
                </Field>
              ) : null}
              {formError ? <Problem role="alert">{formError}</Problem> : null}
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="ghost" disabled={saving} onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
                <Button variant="primary" type="submit" disabled={saving || !editing.name.trim() || !editing.charter.trim()}>
                  {saving ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </form>
          </SheetContent>
        ) : null}
      </Sheet>

      <Sheet open={retiring !== null} onOpenChange={(open) => { if (!open && !busyLeadId) setRetiring(null); }}>
        {retiring ? (
          <SheetContent title={t('proj.leads.retireTitle', { name: retiring.name })}>
            <div className="grid gap-4">
              <Note>{t('proj.leads.retireDesc')}</Note>
              <Field label={t('proj.leads.retireMigrateLabel')}>
                <Select value={retireTarget} disabled={busyLeadId !== null} onChange={(event) => setRetireTarget(event.target.value)}>
                  <Option value="none">{t('proj.leads.retireMigrateNone')}</Option>
                  <Option value="root">{t('proj.leads.retireMigrateRoot')}</Option>
                  {liveLeads.filter((l) => l.id !== retiring.id).map((other) => (
                    <Option key={other.id} value={other.id}>{t('proj.leads.retireMigrateLead', { name: other.name })}</Option>
                  ))}
                </Select>
              </Field>
              <Field label={t('proj.leads.retireReason')}>
                <Input value={retireReason} disabled={busyLeadId !== null} onChange={(event) => setRetireReason(event.target.value)} />
              </Field>
              {retireError ? <Problem role="alert">{retireError}</Problem> : null}
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="ghost" disabled={busyLeadId !== null} onClick={() => setRetiring(null)}>{t('common.cancel')}</Button>
                <Button variant="danger-solid" disabled={busyLeadId !== null} onClick={() => void confirmRetire()}>
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  {t('proj.leads.retireConfirm')}
                </Button>
              </div>
            </div>
          </SheetContent>
        ) : null}
      </Sheet>
    </div>
  );
}
