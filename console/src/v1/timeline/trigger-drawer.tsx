// Unique "Manage Triggers" drawer hosted inside Console v1 Timeline (`#/v1/dispatch?view=timeline`
// and `#/v1/agents/:id/work?view=timeline`).
// Uses native `<dialog>` (`showModal()` + `v1-drawer-dialog` right-aligned sheet) per
// modern-web-guidance `dialog` contract: zero custom focus trap, zero `role="dialog"`,
// `overscroll-behavior: contain`, visible close button, and destructive confirmation via `V1ConfirmDialog`.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bell, Clock, Pause, Pencil, Play, Plus, Radio, Trash2, X, Zap } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { INTERNAL_EVENT_KINDS, INTERNAL_EVENT_LABELS, type InternalEventKind } from '@shared/internal-events.ts';
import {
  MISSED_LABELS,
  MISSED_POLICIES,
  SCHEDULE_KINDS,
  SCHEDULE_LABELS,
  SOURCE_LABELS,
  TRIGGER_SOURCES,
  type MissedPolicy,
  type ScheduleKind,
} from '@shared/triggers.ts';
import { nextMoment, parseSchedule } from '../../../../service/schedule.ts';
import { Time } from '@/components/bits';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, tasksQuery, triggersQuery } from '@/lib/queries';
import {
  cloneDraftOf,
  draftOf,
  emptyDraft,
  fireLine,
  isTriggerActive,
  isTriggerEnded,
  nextLine,
  triggerBody,
  triggerClockMeta,
  type TriggerDraft,
  type TriggerSource,
} from '@/lib/triggers';
import type { Project, Trigger } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1ConfirmDialog, V1Empty, V1SectionLabel } from '../primitives.tsx';

export type TriggerDrawerTab = 'active' | 'disabled' | 'ended' | 'wakes';

export interface V1TriggerDrawerProps {
  open: boolean;
  initialTab?: TriggerDrawerTab;
  scopedAgentId: string | null;
  agents: readonly Project[];
  onClose: () => void;
}

export function V1TriggerDrawer({
  open,
  initialTab = 'active',
  scopedAgentId,
  agents,
  onClose,
}: V1TriggerDrawerProps) {
  const { t } = useI18n();
  const client = useQueryClient();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pressedOutsideRef = useRef(false);

  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => scopedAgentId ?? agents[0]?.id ?? '');
  const [tab, setTab] = useState<TriggerDrawerTab>(initialTab);
  const [editing, setEditing] = useState<{ id: string | null; draft: TriggerDraft } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Trigger | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setEditing(null);
    setError(null);
  }, [open, initialTab, scopedAgentId]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') {
          el.showModal();
        } else {
          el.setAttribute('open', '');
        }
      }
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open]);

  const activeAgentId = scopedAgentId ?? (agents.some(a => a.id === selectedAgentId) ? selectedAgentId : agents[0]?.id ?? '');
  const query = triggersQuery(activeAgentId);
  const { data, isPending, error: loadError } = useQuery({
    ...query,
    enabled: open && Boolean(activeAgentId),
    retry: false,
  });

  const triggers = data?.triggers ?? [];
  const scheduledTasks = data?.scheduled_tasks ?? [];
  const recent = data?.recent ?? [];
  const leads = data?.leads ?? [];
  const taskList = useQuery({ ...tasksQuery, enabled: editing?.draft.source === 'event' });
  const projectTasks = [...(taskList.data?.tasks ?? []), ...(taskList.data?.children ?? [])].filter(task => task.project_id === activeAgentId);
  const zone = data?.zone ?? 'UTC';
  const nowMs = Date.now();

  const buckets = useMemo(() => ({
    active: triggers.filter(isTriggerActive),
    disabled: triggers.filter((item) => !item.enabled && !isTriggerEnded(item)),
    ended: triggers.filter(isTriggerEnded),
    wakes: scheduledTasks,
  }), [triggers, scheduledTasks]);

  const visibleTriggers = tab === 'active'
    ? buckets.active
    : tab === 'disabled'
      ? buckets.disabled
      : tab === 'ended'
        ? buckets.ended
        : [];

  async function mutate(fn: () => Promise<unknown>): Promise<boolean> {
    if (busy || !activeAgentId) return false;
    setBusy(true);
    setError(null);
    try {
      await fn();
      await Promise.all([
        client.invalidateQueries({ queryKey: query.queryKey }),
        client.invalidateQueries({ queryKey: tasksQuery.queryKey }),
        client.invalidateQueries({ queryKey: [PAGE] }),
      ]);
      return true;
    } catch (err) {
      setError(messageOf(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(): Promise<void> {
    if (!editing || !activeAgentId) return;
    const body = triggerBody(editing.draft);
    const ok = await mutate(() => (
      editing.id === null
        ? post(`/api/projects/${encodeURIComponent(activeAgentId)}/triggers`, body)
        : put(`/api/triggers/${encodeURIComponent(editing.id)}`, body)
    ));
    if (ok) setEditing(null);
  }

  async function handleToggle(trigger: Trigger): Promise<void> {
    await mutate(() => post(`/api/triggers/${encodeURIComponent(trigger.id)}/enabled`, { enabled: !trigger.enabled }));
  }

  async function handleDeleteConfirmed(): Promise<void> {
    if (!confirmDelete) return;
    const target = confirmDelete;
    const ok = await mutate(() => del(`/api/triggers/${encodeURIComponent(target.id)}`));
    if (ok) setConfirmDelete(null);
  }

  function isPointerOutsidePanel(clientX: number, clientY: number): boolean {
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return false;
    return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
  }

  const updateDraft = (patch: Partial<TriggerDraft>) => {
    setEditing((prev) => (prev ? { ...prev, draft: { ...prev.draft, ...patch } } : prev));
  };

  const agentSelect = !scopedAgentId && (
    <select aria-label={t('v1.timeline.drawerAgentSelect')} value={activeAgentId}
      disabled={busy || Boolean(editing?.id)}
      onChange={event => {
        setSelectedAgentId(event.target.value);
        if (editing) updateDraft({ leadId: '', eventTask: '', broadcastGroups: false, broadcastGroupIds: [], held: {} });
      }}
      className="h-7 max-w-[200px] rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]">
      {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
    </select>
  );
  const rule = editing?.draft;
  const expiresField = rule && (
    <label className="flex flex-col gap-1 text-xs">
      <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldExpires')}</span>
      <input
        type="datetime-local"
        value={rule.expires}
        disabled={busy}
        onChange={(event) => updateDraft({ expires: event.target.value })}
        className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
      />
    </label>
  );
  const simple = rule?.kind === 'cron' && /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(rule.cron);
  const weekday = simple ? simple[3]! : '*';
  const local = simple ? simple[2]!.padStart(2, '0') + ':' + simple[1]!.padStart(2, '0') : '08:00';
  function setSimple(day: string, time: string) {
    if (!time) return;
    const [hour, minute] = time.split(':').map(Number);
    updateDraft({ kind:'cron', cron:minute + ' ' + hour + ' * * ' + day });
  }
  const [previewClock, setPreviewClock] = useState(Date.now);
  const preview = useMemo(() => {
    if (!rule || rule.source !== 'schedule') return null;
    try {
      const body = triggerBody(rule);
      const schedule = parseSchedule(body.schedule);
      const result: { at: number; label: string }[] = [];
      let cursor = new Date();
      for (let i = 0; i < 3; i++) {
        const next = nextMoment(schedule, cursor);
        if (!next || (body.expires_at && next.getTime() > Date.parse(body.expires_at))) break;
        result.push({ at: next.getTime(), label: next.toLocaleString(undefined, { timeZone: rule.zone, timeZoneName: 'short' }) });
        cursor = next;
      }
      return { dates: result };
    } catch (err) {
      return { error: messageOf(err) };
    }
  }, [rule, previewClock]);

  useEffect(() => {
    const first = preview?.dates?.[0];
    if (!open || !first) return;
    // Browser timers use a signed 32-bit delay. Rare schedules can be months away.
    const delay = Math.min(2_147_483_647, Math.max(0, first.at - Date.now()));
    const timer = window.setTimeout(() => setPreviewClock(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [open, preview]);

  return (
    <>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        data-slot="v1-trigger-drawer"
        className="v1-drawer-dialog justify-end"
        onPointerDown={(event) => {
          pressedOutsideRef.current = isPointerOutsidePanel(event.clientX, event.clientY);
        }}
        onPointerUp={(event) => {
          if (pressedOutsideRef.current && !busy && isPointerOutsidePanel(event.clientX, event.clientY)) {
            onClose();
          }
          pressedOutsideRef.current = false;
        }}
        onCancel={(event) => {
          if (busy) {
            event.preventDefault();
            return;
          }
          onClose();
        }}
        onClose={(event) => {
          event.currentTarget.returnValue = '';
          if (open) onClose();
        }}
      >
        <div
          ref={panelRef}
          className="flex h-full w-[min(560px,96vw)] flex-col border-l border-[var(--border-section)] bg-[var(--surface-primary)] text-[var(--fg-primary)] shadow-[var(--shadow-popover)]"
        >
          {/* 48px Drawer Header */}
          <header className="flex h-12 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5">
            <div className="flex min-w-0 items-center gap-2">
              <Clock className="size-4 flex-none text-[var(--fg-secondary)]" strokeWidth={1.65} aria-hidden="true" />
              <h2 id={titleId} className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
                {t('v1.timeline.drawerTitle')}
              </h2>
            </div>
            <div className="flex flex-none items-center gap-1.5">
              {activeAgentId && data && !editing ? (
                <V1Button
                  size="xs"
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setEditing({ id: null, draft: emptyDraft(zone) });
                  }}
                >
                  <Plus className="size-3" aria-hidden="true" />
                  <span>{t('v1.timeline.drawerCreate')}</span>
                </V1Button>
              ) : null}
              <V1Button
                size="icon"
                variant="ghost"
                aria-label={t('v1.timeline.drawerClose')}
                title={t('v1.timeline.drawerClose')}
                disabled={busy}
                onClick={onClose}
              >
                <X className="size-4" strokeWidth={1.65} aria-hidden="true" />
              </V1Button>
            </div>
          </header>

          {/* Agent scope selector (global Dispatch mode) + filter tabs */}
          <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-2">
            {!editing && (agentSelect || <span className="text-[11px] text-[var(--fg-tertiary)]">{t('v1.timeline.drawerSubtitle')}</span>)}

            {!editing ? (
              <div role="group" className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5 text-xs">
                {([
                  { id: 'active' as const, label: t('v1.timeline.drawerTabActive'), count: buckets.active.length },
                  { id: 'disabled' as const, label: t('v1.timeline.drawerTabDisabled'), count: buckets.disabled.length },
                  { id: 'wakes' as const, label: t('v1.timeline.drawerTabWakes'), count: buckets.wakes.length },
                  ...(buckets.ended.length > 0
                    ? [{ id: 'ended' as const, label: t('v1.timeline.drawerTabEnded'), count: buckets.ended.length }]
                    : []),
                ]).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={tab === item.id}
                    onClick={() => setTab(item.id)}
                    className={cn(
                      'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11.5px] font-medium transition-[background-color,color] duration-[75ms]',
                      tab === item.id
                        ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                        : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                    )}
                  >
                    <span>{item.label}</span>
                    <span className="font-mono text-[10px] text-[var(--fg-tertiary)] tabular-nums">{item.count}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-5">
            {!activeAgentId ? (
              <V1Empty title={t('v1.timeline.drawerNoAgent')} />
            ) : loadError ? (
              <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {loadError.message}
              </p>
            ) : isPending ? (
              <p className="text-xs text-[var(--fg-tertiary)]">{t('common.loading')}</p>
            ) : editing ? (
              <form
                className="flex flex-col gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSave();
                }}
              >
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
                  <h3 className="text-xs font-semibold text-[var(--fg-primary)]">
                    {editing.id ? t('v1.timeline.drawerEdit') : t('v1.timeline.drawerCreate')}
                  </h3>
                  <V1Button size="xs" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>
                    {t('common.cancel')}
                  </V1Button>
                </div>

                {agentSelect && <label className="flex flex-col gap-1 text-xs">
                  <span>{t('v1.timeline.drawerAgentSelect')}</span>{agentSelect}
                </label>}
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldName')}</span>
                  <input
                    type="text"
                    required
                    disabled={busy}
                    value={editing.draft.name}
                    placeholder={t('v1.timeline.drawerFieldNamePlaceholder')}
                    onChange={(event) => updateDraft({ name: event.target.value })}
                    className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldInstruction')}</span>
                  <textarea
                    rows={3}
                    required
                    disabled={busy}
                    value={editing.draft.instruction}
                    placeholder={t('v1.timeline.drawerFieldInstructionPlaceholder')}
                    onChange={(event) => updateDraft({ instruction: event.target.value })}
                    className="rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-2.5 text-xs text-[var(--fg-primary)]"
                  />
                </label>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldSource')}</span>
                    <select
                      value={editing.draft.source}
                      disabled={busy || editing.id !== null}
                      onChange={(event) => updateDraft({ source: event.target.value as TriggerSource })}
                      className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
                    >
                      {TRIGGER_SOURCES.map((src) => (
                        <option key={src} value={src}>{SOURCE_LABELS[src]}</option>
                      ))}
                    </select>
                  </label>

                  {leads.length > 0 ? (
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldLead')}</span>
                      <select
                        value={editing.draft.leadId}
                        disabled={busy}
                        onChange={(event) => updateDraft({ leadId: event.target.value })}
                        className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
                      >
                        <option value="">{t('v1.timeline.drawerLeadRoot')}</option>
                        {leads.map((lead) => (
                          <option key={lead.id} value={lead.id}>{lead.name}</option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </div>

                {editing.draft.source === 'event' ? (
                  <div className="grid gap-2"><label className="flex flex-col gap-1 text-xs">
                    <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldEventKind')}</span>
                    <select
                      value={editing.draft.eventKind}
                      disabled={busy}
                      onChange={(event) => updateDraft({ eventKind: event.target.value as InternalEventKind })}
                      className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
                    >
                      {INTERNAL_EVENT_KINDS.map((kind) => (
                        <option key={kind} value={kind}>{INTERNAL_EVENT_LABELS[kind]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1 text-xs">{t('proj.trig.selectTaskAria')}
                    <select value={editing.draft.eventTask} onChange={event => updateDraft({ eventTask: event.target.value })}>
                      <option value="">{t('proj.trig.allProjectTasks')}</option>
                      {editing.draft.eventTask && !projectTasks.some(task => task.id === editing.draft.eventTask) &&
                        <option value={editing.draft.eventTask}>{t('proj.trig.manualTaskAria')}</option>}
                      {projectTasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
                    </select>
                  </label></div>
                ) : (
                  <div className="flex flex-col gap-3 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
                    <div className="flex flex-wrap gap-3 text-xs">
                      <label>{t('w2.schedule.freq')} <select value={simple ? weekday.length === 1 && weekday !== '*' ? 'week' : weekday : 'custom'} onChange={event => setSimple(event.target.value === 'week' ? '1' : event.target.value, local)}>
                        {!simple && <option value="custom">{t('w2.schedule.custom')}</option>}
                        <option value="*">{t('w2.schedule.daily')}</option><option value="1-5">{t('w2.schedule.weekdays')}</option><option value="week">{t('w2.schedule.weekly')}</option>
                      </select></label>
                      {simple && weekday !== '*' && weekday !== '1-5' && <label>{t('w2.schedule.weekday')} <select value={weekday} onChange={event => setSimple(event.target.value, local)}>
                        {Array.from({length:7}, (_, i) => <option key={i} value={i}>{new Date(Date.UTC(2024, 0, 7+i)).toLocaleDateString(undefined, {weekday:'long', timeZone:'UTC'})}</option>)}
                      </select></label>}
                      {simple && <label>{t('w2.schedule.local')} <input type="time" value={local} onChange={event => setSimple(weekday, event.target.value)} /> {editing.draft.zone}</label>}
                    </div>
                    <details open={!simple || undefined}><summary className="cursor-pointer text-xs">{t('w2.schedule.advanced')}</summary>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldScheduleKind')}</span>
                        <select
                          value={editing.draft.kind}
                          disabled={busy}
                          onChange={(event) => updateDraft({ kind: event.target.value as ScheduleKind })}
                          className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                        >
                          {SCHEDULE_KINDS.map((k) => (
                            <option key={k} value={k}>{SCHEDULE_LABELS[k]}</option>
                          ))}
                        </select>
                      </label>

                      <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldMissed')}</span>
                        <select
                          value={editing.draft.missed}
                          disabled={busy}
                          onChange={(event) => updateDraft({ missed: event.target.value as MissedPolicy })}
                          className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                        >
                          {MISSED_POLICIES.map((p) => (
                            <option key={p} value={p}>{MISSED_LABELS[p]}</option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {editing.draft.kind === 'once' ? (
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldAt')}</span>
                        <input
                          type="datetime-local"
                          value={editing.draft.at}
                          disabled={busy}
                          onChange={(event) => updateDraft({ at: event.target.value })}
                          className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                        />
                      </label>
                    ) : editing.draft.kind === 'every' ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldEveryMin')}</span>
                          <input
                            type="number"
                            min={1}
                            value={editing.draft.everyMinutes}
                            disabled={busy}
                            onChange={(event) => updateDraft({ everyMinutes: event.target.value })}
                            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldStartAt')}</span>
                          <input
                            type="datetime-local"
                            value={editing.draft.startAt}
                            disabled={busy}
                            onChange={(event) => updateDraft({ startAt: event.target.value })}
                            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                          />
                        </label>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldCron')}</span>
                          <input
                            type="text"
                            value={editing.draft.cron}
                            disabled={busy}
                            onChange={(event) => updateDraft({ cron: event.target.value })}
                            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 font-mono text-xs text-[var(--fg-primary)]"
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldZone')}</span>
                          <input
                            type="text"
                            value={editing.draft.zone}
                            disabled={busy}
                            onChange={(event) => updateDraft({ zone: event.target.value })}
                            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 font-mono text-xs text-[var(--fg-primary)]"
                          />
                        </label>
                      </div>
                    )}
                    {expiresField}
                    </details>
                  </div>
                )}

                {editing.draft.source === 'event' && <details><summary className="text-xs">{t('w2.schedule.advanced')}</summary>
                    {expiresField}
                </details>}
                <div className="flex flex-col gap-2 text-xs">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
                    <input
                      type="checkbox"
                      checked={editing.draft.pushFinal}
                      disabled={busy}
                      onChange={(event) => updateDraft({ pushFinal: event.target.checked })}
                    />
                    <span>{t('v1.timeline.drawerPushFinal')}</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
                    <input
                      type="checkbox"
                      checked={editing.draft.broadcastGroups}
                      disabled={busy}
                      onChange={(event) => updateDraft({ broadcastGroups: event.target.checked })}
                    />
                    <span>{t('v1.timeline.drawerBroadcastGroups')}</span>
                  </label>
                  {editing.draft.broadcastGroups && Boolean(data?.groups?.length) && <fieldset>
                    <legend>{t('proj.trig.limitGroupsHint')}</legend>
                    {data?.groups?.map(group => <label key={group.id} className="flex items-center gap-2 py-1">
                      <input type="checkbox" checked={editing.draft.broadcastGroupIds.includes(group.id)}
                        onChange={e => updateDraft({ broadcastGroupIds: e.target.checked ? [...editing.draft.broadcastGroupIds, group.id]
                          : editing.draft.broadcastGroupIds.filter(id => id !== group.id) })} />
                      {group.chat_name || group.chat_id}
                    </label>)}
                  </fieldset>}
                </div>

                {error ? (
                  <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                    {error}
                  </p>
                ) : null}

                {preview && <div className="text-xs text-[var(--fg-secondary)]">
                  <V1SectionLabel>{t('w2.schedule.next')}</V1SectionLabel>
                  {preview.error ? <p role="status">{preview.error}</p> : preview.dates?.length
                    ? <ol aria-label={t('w2.schedule.next')}>{preview.dates.map(date =>
                      <li key={date.at}>{date.label}</li>
                    )}</ol>
                    : <p>{t('w2.schedule.none')}</p>}
                </div>}
                <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
                  <V1Button size="sm" variant="secondary" disabled={busy} onClick={() => setEditing(null)}>
                    {t('common.cancel')}
                  </V1Button>
                  <V1Button size="sm" variant="primary" type="submit" disabled={busy}>
                    {busy ? t('v1.timeline.drawerSaving') : t('v1.timeline.drawerSave')}
                  </V1Button>
                </div>
              </form>
            ) : tab === 'wakes' ? (
              buckets.wakes.length === 0 ? (
                <V1Empty title={t('v1.timeline.drawerEmpty')} />
              ) : (
                <ul className="divide-y divide-[var(--border-subtle)]">
                  {buckets.wakes.map((wake) => (
                    <li key={wake.id} className="flex items-center justify-between gap-3 py-3 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-[var(--fg-primary)]">{wake.title}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-tertiary)]">
                          <Time at={wake.wake_at} className="font-mono tabular-nums" />
                          {wake.reason ? <span className="truncate">· {wake.reason}</span> : null}
                        </div>
                      </div>
                      <div className="flex flex-none items-center gap-1.5">
                        <V1Button
                          size="xs"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => void mutate(() => post(`/api/tasks/${encodeURIComponent(wake.id)}/continue`, { note: '' }))}
                        >
                          <Play className="size-3" aria-hidden="true" />
                          <span>{t('v1.timeline.drawerWakeNow')}</span>
                        </V1Button>
                        <V1Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void mutate(() => post(`/api/tasks/${encodeURIComponent(wake.id)}/hold`, { reason: '' }))}
                        >
                          <Pause className="size-3" aria-hidden="true" />
                          <span>{t('v1.timeline.drawerHoldWake')}</span>
                        </V1Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <div className="flex flex-col gap-5">
                {error ? (
                  <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                    {error}
                  </p>
                ) : null}

                {visibleTriggers.length === 0 ? (
                  <V1Empty title={t('v1.timeline.drawerEmpty')} />
                ) : (
                  <ul className="divide-y divide-[var(--border-subtle)]">
                    {visibleTriggers.map((trig) => {
                      const meta = triggerClockMeta(trig, zone, nowMs);
                      const ended = isTriggerEnded(trig);
                      const hasIssue = Boolean(trig.problem || trig.next_error || trig.rejected);
                      return (
                        <li key={trig.id} className="flex flex-col gap-2 py-3 text-xs">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {meta.isEvent ? (
                                  <Zap className="size-3.5 flex-none text-[var(--fg-secondary)]" aria-hidden="true" />
                                ) : (
                                  <Clock className="size-3.5 flex-none text-[var(--fg-secondary)]" aria-hidden="true" />
                                )}
                                <span className="truncate font-semibold text-[var(--fg-primary)]">{trig.name}</span>
                                <V1Badge tone={ended ? 'ended' : trig.enabled ? 'success' : 'neutral'}>
                                  {meta.clock} · {meta.dateTag}
                                </V1Badge>
                                {trig.push_final ? (
                                  <span title={t('v1.timeline.drawerPushFinal')} className="text-[var(--fg-tertiary)]">
                                    <Bell className="size-3" aria-hidden="true" />
                                  </span>
                                ) : null}
                                {trig.broadcast_groups ? (
                                  <span title={t('v1.timeline.drawerBroadcastGroups')} className="text-[var(--fg-tertiary)]">
                                    <Radio className="size-3" aria-hidden="true" />
                                  </span>
                                ) : null}
                                {hasIssue ? (
                                  <AlertTriangle className="size-3.5 text-[var(--state-failed)]" aria-hidden="true" />
                                ) : null}
                              </div>
                              <p className="mt-1 text-[11px] text-[var(--fg-secondary)]">
                                {trig.schedule_text} · {nextLine(trig)}
                              </p>
                              <p className="mt-1 line-clamp-2 text-[11px] text-[var(--fg-tertiary)]">
                                {trig.instruction}
                              </p>
                            </div>
                            <div className="flex flex-none items-center gap-1">
                              <V1Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => {
                                  setError(null);
                                  setEditing({ id: trig.id, draft: draftOf(trig) });
                                }}
                              >
                                <Pencil className="size-3" aria-hidden="true" />
                                <span>{t('common.edit')}</span>
                              </V1Button>
                              <V1Button size="xs" variant="ghost" disabled={busy} onClick={() => {
                                setError(null);
                                setEditing({ id: null, draft: cloneDraftOf(trig, zone) });
                              }}>{t('proj.trig.cloneBtn')}</V1Button>
                              {!ended ? (
                                <V1Button
                                  size="xs"
                                  variant="secondary"
                                  disabled={busy}
                                  onClick={() => void handleToggle(trig)}
                                >
                                  {trig.enabled ? t('v1.timeline.drawerDisable') : t('v1.timeline.drawerEnable')}
                                </V1Button>
                              ) : null}
                              <V1Button
                                size="icon"
                                variant="ghost"
                                className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                                aria-label={t('v1.timeline.drawerDelete')}
                                disabled={busy}
                                onClick={() => setConfirmDelete(trig)}
                              >
                                <Trash2 className="size-3.5" aria-hidden="true" />
                              </V1Button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {recent.length > 0 ? (
                  <section className="border-t border-[var(--border-subtle)] pt-4">
                    <h3 className="mb-2 text-[11px] font-semibold text-[var(--fg-tertiary)]">
                      {t('v1.timeline.drawerRecentFires')} ({recent.length})
                    </h3>
                    <ul className="divide-y divide-[var(--border-subtle)] text-[11px]">
                      {recent.slice(0, 8).map((fire) => {
                        const bad = fire.outcome === 'missed' || fire.outcome === 'expired';
                        return (
                          <li key={fire.id} className="flex items-center justify-between gap-2 py-1.5">
                            <span className="flex min-w-0 items-center gap-2">
                              <span
                                className={cn(
                                  'size-1.5 flex-none rounded-full',
                                  bad ? 'bg-[var(--state-failed)]' : 'bg-[var(--state-success)]',
                                )}
                              />
                              <span className="truncate text-[var(--fg-primary)]">{fire.trigger_name}</span>
                            </span>
                            <span className="flex flex-none items-center gap-2 text-[var(--fg-tertiary)]">
                              <span>{fireLine(fire)}</span>
                              <Time at={fire.scheduled_at ?? fire.created_at} className="font-mono tabular-nums" />
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </dialog>

      <V1ConfirmDialog
        open={confirmDelete !== null}
        title={t('v1.timeline.drawerConfirmDeleteTitle')}
        description={t('v1.timeline.drawerConfirmDeleteDesc', { name: confirmDelete?.name ?? '' })}
        confirmLabel={t('v1.timeline.drawerConfirmDeleteBtn')}
        destructive
        busy={busy}
        error={error}
        onConfirm={handleDeleteConfirmed}
        onClose={() => { if (!busy) setConfirmDelete(null); }}
      />
    </>
  );
}
