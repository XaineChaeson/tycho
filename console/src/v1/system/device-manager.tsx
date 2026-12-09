import { fullTime } from '@shared/time.ts';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useRef, useState } from 'react';
import { Callout, Problem } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { Confirm } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { messageOf, post, session } from '@/lib/api';
import { deviceSessionsQuery, SESSIONS, type ConsoleDevice } from './device-sessions';

const METHOD_KEYS: Record<string, string> = {
  link: 'core.devices.method.link',
  device: 'core.devices.method.device',
  wecom: 'core.devices.method.wecom',
  weixin: 'core.devices.method.weixin',
  passphrase: 'core.devices.method.passphrase',
};

export function DeviceManager() {
  const { t } = useI18n();
  const { data, error, isPending, isFetching, refetch } = useQuery(deviceSessionsQuery);
  const [confirmation, setConfirmation] = useState<ConsoleDevice | 'others' | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const pending = useRef(false);

  async function revoke() {
    if (!confirmation || pending.current) return;
    const target = confirmation;
    pending.current = true;
    setBusy(true);
    setFailure(null);
    setNotice(null);
    setConfirmation(null);
    try {
      if (target !== 'others' && target.current) {
        await post('/api/logout');
        session.toLogin();
      } else {
        await post(target === 'others' ? SESSIONS + '/revoke-others' : SESSIONS + '/' + encodeURIComponent(target.id) + '/revoke');
        setNotice(target === 'others' ? t('core.devices.revokedOthers') : t('core.devices.revokedOne', { device: target.device }));
        await refetch();
      }
    } catch (error) {
      setFailure(messageOf(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const others = confirmation === 'others';
  const selected = typeof confirmation === 'object' ? confirmation : null;
  const current = selected?.current ?? false;
  return (
    <div className="grid gap-4">
      <section aria-label={t('core.devices.sectionTitle')} className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-semibold">{t('core.devices.sectionTitle')}</h2>
          <Button variant="ghost" size="sm" disabled={isFetching || busy} onClick={() => { void refetch(); }}><RefreshCw />{t('core.devices.refresh')}</Button>
        </div>
        {isPending ? <Skeleton className="h-28" /> : null}
        {error ? <Problem role="alert">{messageOf(error)}</Problem> : null}
        {failure ? <Problem role="alert">{failure}</Problem> : null}
        {notice ? <Callout tone="plain" role="status">{notice}</Callout> : null}
        {data && !data.sessions.length && <p className="text-sm text-muted-foreground">{t('v1b3.system.sessionsEmpty')}</p>}
        {Boolean(data?.sessions.length) && <table aria-label={t('core.devices.sectionTitle')} className="w-full table-fixed text-left text-xs">
          <thead className="sr-only sm:not-sr-only"><tr className="border-b text-muted-foreground">
            <th scope="col" className="w-1/2 py-2 font-medium">{t('systemSections.device')}</th>
            <th scope="col" className="py-2 font-medium">{t('systemSections.lastSeen')}</th>
            <th scope="col" className="w-24 py-2 text-right font-medium">{t('systemSections.actions')}</th>
          </tr></thead>
          <tbody>{data?.sessions.map(device => {
            const method = device.method && METHOD_KEYS[device.method];
            return <tr key={device.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 border-b py-3 sm:table-row">
              <td className="min-w-0 pr-2 sm:py-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h3 className="font-medium wrap-anywhere">{device.device}</h3>
                  {device.current && <Badge tone="plain">{t('core.devices.thisDevice')}</Badge>}
                </div>
                <p className="mt-1 text-muted-foreground">{t(device.entry === 'outside' ? 'core.admit.entryOutside' : 'core.admit.entryInside')}
                  {device.method && ' · ' + (method ? t(method) : device.method)}</p>
              </td>
              <td className="col-start-1 row-start-2 pt-1 text-muted-foreground tabular-nums sm:py-3">
                <span className="sm:hidden">{t('core.devices.lastSeenAt')}</span>{fullTime(device.last_seen_at)}
                <details className="mt-1"><summary className="cursor-pointer">{t('w3b.system.sessionPolicy')}</summary>
                  <p>{t('core.devices.signedInAt')}{fullTime(device.created_at)}</p>
                  <p>{t('core.devices.expiresAt')}{fullTime(device.expires_at)}</p>
                </details>
              </td>
              <td className="col-start-2 row-span-2 row-start-1 text-right">
                <Button size="sm" disabled={busy} onClick={() => setConfirmation(device)}>
                  {device.current ? t('core.devices.logout') : t('core.devices.revoke')}
                </Button>
              </td>
            </tr>;
          })}</tbody>
        </table>}
        {data ? <Button className="justify-self-start" disabled={busy || !data.sessions.some((device) => !device.current)} onClick={() => setConfirmation('others')}>{t('core.devices.revokeOthers')}</Button> : null}
      </section>
      <Confirm
        open={confirmation !== null}
        title={others ? t('core.devices.confirmOthersTitle') : current ? t('core.devices.confirmCurrentTitle') : t('core.devices.confirmOneTitle')}
        description={others ? t('core.devices.confirmOthersDesc') : current ? t('core.devices.confirmCurrentDesc') : t('core.devices.confirmOneDesc', { device: selected?.device ?? '' })}
        confirm={current ? t('core.devices.confirmLogout') : t('core.devices.confirmRevoke')}
        onConfirm={() => { void revoke(); }}
        onCancel={() => setConfirmation(null)}
      />
    </div>
  );
}
