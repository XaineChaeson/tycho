import { t } from '@shared/i18n.ts';
import { nextMoment, parseSchedule } from '../../../../service/schedule.ts';
import type { ScheduledTaskWake, Trigger, TriggersPage } from '@/lib/types';
import { isTriggerActive, isTriggerEnded } from '@/lib/triggers';

export const scheduleKinds = ['schedule','event','wakes'] as const;
export const scheduleStatuses = ['active','disabled','ended'] as const;
export type Kind = typeof scheduleKinds[number];
export type Status = typeof scheduleStatuses[number];

export interface ScheduleItem {
  id: string; name: string; kind: Kind; status: Status; at: string | null;
  rule?: Trigger; wake?: ScheduledTaskWake;
}

export function scheduleItems(page: TriggersPage): ScheduleItem[] {
  return [...page.triggers.map(ruleItem), ...(page.scheduled_tasks ?? []).map((wake): ScheduleItem => ({
    id: wake.id, name: wake.title, kind: 'wakes', status: wake.paused ? 'disabled' : 'active',
    at: wake.wake_at, wake,
  }))].sort(byNext);
}

export function ruleItem(rule: Trigger): ScheduleItem {
  return {
    id: rule.id, name: rule.name, kind: rule.source === 'event' ? 'event' : 'schedule',
    status: isTriggerEnded(rule) ? 'ended' : isTriggerActive(rule) ? 'active' : 'disabled',
    at: isTriggerActive(rule) && !rule.next_error ? rule.next_at : null, rule,
  };
}

export function byNext(a: ScheduleItem, b: ScheduleItem) {
  return (a.at ? Date.parse(a.at) : Infinity) - (b.at ? Date.parse(b.at) : Infinity)
    || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function nextTimes(rule: Trigger): Date[] {
  if (!isTriggerActive(rule) || rule.next_error || !rule.schedule || !rule.next_at) return [];
  const dates = [new Date(rule.next_at)];
  // The ledger owns the first pending moment. Project later ones using the host's own evaluator.
  const schedule = parseSchedule(rule.schedule);
  const expiry = rule.expires_at ? Date.parse(rule.expires_at) : Infinity;
  while (dates.length < 3) {
    const next = nextMoment(schedule, dates[dates.length-1]!);
    if (!next || +next > expiry) break;
    dates.push(next);
  }
  return dates;
}

export function cadence(rule: Trigger, locale: string) {
  const s = rule.schedule;
  if (!s) return rule.schedule_text;
  if (s.kind === 'every') {
    const hours = s.every_ms / 3_600_000;
    return Number.isInteger(hours) ? t('schedule.everyHours',{hours}) : t('set.trig.everyMin',{minutes:s.every_ms/60_000});
  }
  if (s.kind === 'once') return t('schedule.once');
  const pattern = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(s.expr);
  if (!pattern) return t('schedule.fallbackCron',{expr:s.expr});
  const day = pattern[3]!;
  const frequency = day === '*' ? t('w2.schedule.daily') : day === '1-5' ? t('w2.schedule.weekdays')
    : t('w2.schedule.weekly') + ' ' + new Date(Date.UTC(2024,0,7+Number(day))).toLocaleDateString(locale,{weekday:'short',timeZone:'UTC'});
  return t('schedule.at', {frequency, time:pattern[2]!.padStart(2,'0')+':'+pattern[1]!.padStart(2,'0'),zone:s.zone});
}

export function localTime(at: string | Date, locale: string) {
  return new Date(at).toLocaleString(locale,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit', timeZoneName:'short'});
}
