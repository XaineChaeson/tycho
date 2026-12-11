import { useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { fullTime } from '@shared/time.ts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { momentText } from '@/lib/machines';
import type { Machine, NodePool } from '@/lib/types';
import { V1Button, humanizeDisplayPath } from '../primitives';

export function RemoteObservation({machine}: {machine: Pick<Machine,'last_remote_state'|'last_remote_confirmed_at'>}) {
  const {t} = useI18n();
  const state = machine.last_remote_state;
  const at = machine.last_remote_confirmed_at;
  if (!state) return null;
  return <span className="inline-flex flex-wrap gap-x-1 text-xs text-[var(--fg-secondary)]">
    {t(`v1.remote.${state}`)}
    {at && <time dateTime={at} title={fullTime(at)}>{momentText(at, Date.now())}</time>}
  </span>;
}

export function ReconcilePool({pool, disabled, refresh, children}: {children?: ReactNode; pool: NodePool; disabled: boolean; refresh: () => Promise<unknown>}) {
  const {t} = useI18n();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function reconcile() {
    if (pool.provider?.status !== 'ready') {
      setNotice(pool.provider?.configured ? t('v1.compute.pool3b.disabledProviderNotReady') : t('v1.remote.noProvider'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      await post('/api/pools/' + encodeURIComponent(pool.id) + '/compute/reconcile', {});
      await refresh();
      setNotice(t('v1.remote.finished'));
    } catch (error) {
      setNotice(humanizeDisplayPath(messageOf(error)));
    } finally { setBusy(false); }
  }
  return <div className="grid min-w-0 gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <V1Button disabled={busy || disabled} onClick={() => void reconcile()}><RefreshCw aria-hidden="true" size={14}/>{t('v1.remote.check')}</V1Button>
      {children}
    </div>
    {notice && <span role="status" className="w-0 min-w-full text-xs wrap-anywhere">{notice}</span>}
  </div>;
}
