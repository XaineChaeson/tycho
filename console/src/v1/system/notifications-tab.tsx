import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { deferInterrupt, inQuietWindow, minuteAtOffset, parseClockMinute, utcMinuteOfDayAt } from '@shared/quiet-hours.ts';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { settingsQuery } from '@/lib/queries';
import { settingOwner } from '@/lib/setting-destination';
import type { Setting } from '@/lib/types';
import { SettingList } from './setting-list';

function quietPreference(s: Setting) {
  return s.key.startsWith('push.quietHours') || s.key === 'push.digestWindowMs';
}

function clockText(minutes: number) {
  return [Math.floor(minutes / 60), minutes % 60].map(v => String(v).padStart(2,'0')).join(':');
}

function DeliveryExample({settings}: {settings: Setting[]}) {
  const {t} = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), 60000 - (now % 60000));
    return () => window.clearTimeout(timer);
  }, [now]);
  const values = new Map(settings.map(s => [s.key, s.value]));
  const enabled = values.get('push.quietHoursEnabled');
  const start = values.get('push.quietHoursStart');
  const end = values.get('push.quietHoursEnd');
  const offset = values.get('push.quietHoursUtcOffsetMinutes');
  const urgent = values.get('push.quietHoursAllowUrgentBypass');
  const merge = values.get('push.digestWindowMs');
  if (typeof start !== 'string' || typeof end !== 'string' || typeof offset !== 'number' ||
      typeof enabled !== 'boolean' || typeof urgent !== 'boolean' || typeof merge !== 'number') return null;

  const minute = minuteAtOffset(utcMinuteOfDayAt(now),offset);
  const from = parseClockMinute(start);
  const to = parseClockMinute(end);
  const quiet = enabled && inQuietWindow(from, to, minute);
  const ranges: [number, number][] = !enabled || from === to ? [] : from < to ? [[from,to]] : [[0,to], [from,1440]];
  const zone = 'UTC' + (offset < 0 ? '−' : '+') + clockText(Math.abs(offset));
  return <section aria-label={t('sys.notificationExample')} className="min-w-0 space-y-3 border-b border-border pb-5">
    <h3 className="text-sm font-semibold">{t('sys.notificationExample')}</h3>
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <span className="text-sm font-medium">{t(!enabled ? 'sys.quietOff' : quiet ? 'sys.quietNow' : 'sys.outsideQuiet')}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{clockText(minute)} · {zone}</span>
    </div>
    <div aria-hidden="true">
      <div className="relative h-2 overflow-hidden rounded-full bg-muted">
        {ranges.map(([lo,hi]) => <span key={lo} className="absolute inset-y-0 bg-primary/45" style={{left:lo/1440*100+'%',width:(hi-lo)/1440*100+'%'}} />)}
        <span className="absolute inset-y-0 w-0.5 bg-foreground" style={{left:minute/1440*100+'%'}} />
      </div>
      <div className="mt-1 flex justify-between text-xs text-muted-foreground tabular-nums"><span>00:00</span><span>12:00</span><span>24:00</span></div>
    </div>
    {enabled && <p className="text-xs tabular-nums">{from === to ? t('sys.emptyWindow') : t('sys.quietInterval',{start,end})}</p>}
    <p className="text-sm">
      {t(quiet ? 'sys.normalDeferred' : 'sys.normalImmediate')}
      {t(deferInterrupt(quiet,urgent,true) ? 'sys.urgentDeferred' : 'sys.urgentImmediate')}
    </p>
    <p className="text-xs text-muted-foreground">{merge === 0 ? t('sys.batchNextScan') : t('sys.batchWindow',{minutes:merge/60000})}</p>
  </section>;
}

export function SystemNotificationsTab() {
  const {t} = useI18n();
  const {data,error} = useQuery(settingsQuery);
  if (error && !data) return <p role="alert">{messageOf(error)}</p>;
  if (!data) return <p role="status">{t('common.loading')}</p>;
  const settings = data.settings.filter(s => settingOwner(s.key) === 'notifications' && s.visibility !== 'internal');
  const ordered = [...settings.filter(quietPreference), ...settings.filter(s => !quietPreference(s))];
  return <div className="grid min-w-0 gap-6" data-slot="v1-system-notifications">
    {error && <p role="alert">{messageOf(error)}</p>}
    <DeliveryExample settings={settings} />
    <SettingList settings={ordered} groupOf={s => t(quietPreference(s) ? 'sys.quietPreferences' : 'sys.notificationSchedule')} />
  </div>;
}
