import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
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
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { tasksQuery } from '@/lib/queries';
import { triggerBody, type TriggerDraft, type TriggerSource } from '@/lib/triggers';
import type { TriggersPage } from '@/lib/types';
import { V1Button, V1SectionLabel } from '../primitives.tsx';

export function RuleForm({projectId, id, initial, data, busy, error, onSave, onCancel}: {
  projectId: string; id: string | null; initial: TriggerDraft; data: TriggersPage;
  busy: boolean; error: string | null; onSave: (draft: TriggerDraft) => Promise<void>; onCancel: () => void;
}) {
  const {t, locale} = useI18n();
  const [draft,setDraft] = useState(initial);
  const updateDraft = (patch: Partial<TriggerDraft>) => setDraft(current => ({...current,...patch}));
  const leads = data.leads ?? [];
  const taskList = useQuery({...tasksQuery, enabled: draft.source === 'event'});
  const projectTasks = [...(taskList.data?.tasks ?? []), ...(taskList.data?.children ?? [])].filter(task => task.project_id === projectId);
  const rule = draft;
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
        result.push({ at: next.getTime(), label: next.toLocaleString(locale, { timeZoneName: 'short' }) });
        cursor = next;
      }
      return { dates: result };
    } catch (err) {
      return { error: messageOf(err) };
    }
  }, [rule, previewClock, locale]);

  useEffect(() => {
    const first = preview?.dates?.[0];
    if (!first) return;
    // Browser timers use a signed 32-bit delay. Rare schedules can be months away.
    const delay = Math.min(2_147_483_647, Math.max(0, first.at - Date.now()));
    const timer = window.setTimeout(() => setPreviewClock(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [preview]);

  return (
  <form aria-label={id ? t('v1.timeline.drawerEdit') : t('schedule.create')}
    className="grid min-w-0 gap-4 @min-[900px]/schedule:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @min-[900px]/schedule:gap-x-8 [&_input]:min-w-0 [&_input]:max-w-full [&_select]:min-w-0 [&_select]:max-w-full"
    onSubmit={(event) => {
      event.preventDefault();
      void onSave(draft);
    }}
  >
    <div className="col-span-full border-b border-[var(--border-subtle)] pb-2">
      <h3 className="text-xs font-semibold text-[var(--fg-primary)]">
        {id ? t('v1.timeline.drawerEdit') : t('schedule.create')}
      </h3>

    </div>

    <div className="flex min-w-0 flex-col gap-4">
    <label className="flex flex-col gap-1 text-xs">
      <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldName')}</span>
      <input
        type="text"
        required
        disabled={busy}
        value={draft.name}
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
        value={draft.instruction}
        placeholder={t('v1.timeline.drawerFieldInstructionPlaceholder')}
        onChange={(event) => updateDraft({ instruction: event.target.value })}
        className="rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-2.5 text-xs text-[var(--fg-primary)]"
      />
    </label>

    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-xs">
        <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldSource')}</span>
        <select
          value={draft.source}
          disabled={busy || id !== null}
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
            value={draft.leadId}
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

    {draft.source === 'event' ? (
      <div className="grid gap-2"><label className="flex flex-col gap-1 text-xs">
        <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldEventKind')}</span>
        <select
          value={draft.eventKind}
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
        <select value={draft.eventTask} onChange={event => updateDraft({ eventTask: event.target.value })}>
          <option value="">{t('proj.trig.allProjectTasks')}</option>
          {draft.eventTask && !projectTasks.some(task => task.id === draft.eventTask) &&
            <option value={draft.eventTask}>{t('proj.trig.manualTaskAria')}</option>}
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
          {simple && <label>{t('w2.schedule.local')} <input type="time" value={local} onChange={event => setSimple(weekday, event.target.value)} /> {draft.zone}</label>}
        </div>
        <details open={!simple || undefined}><summary className="cursor-pointer text-xs">{t('w2.schedule.advanced')}</summary>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldScheduleKind')}</span>
            <select
              value={draft.kind}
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
              value={draft.missed}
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

        {draft.kind === 'once' ? (
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldAt')}</span>
            <input
              type="datetime-local"
              value={draft.at}
              disabled={busy}
              onChange={(event) => updateDraft({ at: event.target.value })}
              className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
            />
          </label>
        ) : draft.kind === 'every' ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldEveryMin')}</span>
              <input
                type="number"
                min={1}
                value={draft.everyMinutes}
                disabled={busy}
                onChange={(event) => updateDraft({ everyMinutes: event.target.value })}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldStartAt')}</span>
              <input
                type="datetime-local"
                value={draft.startAt}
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
                value={draft.cron}
                disabled={busy}
                onChange={(event) => updateDraft({ cron: event.target.value })}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 font-mono text-xs text-[var(--fg-primary)]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-[var(--fg-secondary)]">{t('v1.timeline.drawerFieldZone')}</span>
              <input
                type="text"
                value={draft.zone}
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

    {draft.source === 'event' && <details><summary className="text-xs">{t('w2.schedule.advanced')}</summary>
        {expiresField}
    </details>}
    </div>
    <div className="flex min-w-0 flex-col gap-4">
    <fieldset disabled={busy} className="min-w-0 border-t border-[var(--border-subtle)] text-xs">
      <legend className="pr-2 font-medium">{t('schedule.taskRequirements')}</legend>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        {([
          ['independent_review', 'v1.dispatch.reviewBadge'],
          ['owner_accept_required', 'tsk.reviewPolicy.owner'],
        ] as const).map(([key, label]) => (
          <label key={key} className="flex min-w-0 flex-col gap-1">
            <span className="font-medium text-[var(--fg-secondary)]">{t(label)}</span>
            <select name={key} value={draft.taskIntent[key]?.toString() ?? ''}
              onChange={event => updateDraft({taskIntent:{...draft.taskIntent,
                [key]:event.target.value === '' ? undefined : event.target.value === 'true'}})}
              className="min-h-10 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-[var(--fg-primary)]">
              {/* An omitted field on PUT retains its saved value. */}
              {(!id || initial.taskIntent[key] === undefined) && <option value="">{t('schedule.taskDefault')}</option>}
              <option value="true">{t('schedule.required')}</option>
              <option value="false">{t('schedule.notRequired')}</option>
            </select>
          </label>
        ))}
        <label className="flex min-w-0 flex-col gap-1 sm:col-span-2">
          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.chat.composerReviewFocus')}</span>
          <textarea name="review_focus" rows={2} value={draft.taskIntent.review_focus ?? ''}
            onChange={event => updateDraft({taskIntent:{...draft.taskIntent, review_focus:event.target.value || null}})}
            className="rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-2 text-[var(--fg-primary)]"/>
        </label>
      </div>
    </fieldset>
    <div className="flex flex-col gap-2 text-xs">
      <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
        <input
          type="checkbox"
          checked={draft.pushFinal}
          disabled={busy}
          onChange={(event) => updateDraft({ pushFinal: event.target.checked })}
        />
        <span>{t('v1.timeline.drawerPushFinal')}</span>
      </label>
      <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
        <input
          type="checkbox"
          checked={draft.broadcastGroups}
          disabled={busy}
          onChange={(event) => updateDraft({ broadcastGroups: event.target.checked })}
        />
        <span>{t('v1.timeline.drawerBroadcastGroups')}</span>
      </label>
      {draft.broadcastGroups && Boolean(data.groups?.length) && <fieldset>
        <legend>{t('proj.trig.limitGroupsHint')}</legend>
        {data.groups?.map(group => <label key={group.id} className="flex items-center gap-2 py-1">
          <input type="checkbox" checked={draft.broadcastGroupIds.includes(group.id)}
            onChange={e => updateDraft({ broadcastGroupIds: e.target.checked ? [...draft.broadcastGroupIds, group.id]
              : draft.broadcastGroupIds.filter(id => id !== group.id) })} />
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
    </div>
    <div className="col-span-full flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
      <V1Button size="sm" variant="secondary" disabled={busy} onClick={onCancel}>
        {t('common.cancel')}
      </V1Button>
      <V1Button size="sm" variant="primary" type="submit" disabled={busy}>
        {busy ? t('v1.timeline.drawerSaving') : t('v1.timeline.drawerSave')}
      </V1Button>
    </div>
  </form>
  );
}
