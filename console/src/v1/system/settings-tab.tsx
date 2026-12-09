import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { PassphraseSetup } from '@/components/passphrase-setup';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { loginChoices } from '@/lib/logins';
import { accountsQuery, settingsQuery } from '@/lib/queries';
import { V1Button } from '../primitives';
import { AdmitForm } from './admission';
import { DeviceManager } from './device-manager';
import { settingDestination, settingOwner } from '@/lib/setting-destination';
import { SettingEditor, type SettingDraft } from './setting-editor';

export function SystemSettingsTab({section}: {section:'settings'|'security'}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const marked = params.get('setting') ?? '';
  const [drafts, setDrafts] = useState<Record<string, SettingDraft>>({});
  const [query, setQuery] = useState(marked);
  useEffect(() => { setQuery(marked); }, [marked]);
  const [showKey, setShowKey] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [restartNotice, setRestartNotice] = useState('');
  const [restarting, setRestarting] = useState(false);
  const { data, error } = useQuery(settingsQuery);
  const { data: accounts } = useQuery({...accountsQuery, enabled:section === 'settings'});
  if (marked && settingOwner(marked) !== section) return <Navigate replace to={settingDestination(marked, params)} />;
  const kw = query.trim().toLocaleLowerCase();
  const settings = (data?.settings ?? []).filter(s => settingOwner(s.key) === section && s.visibility !== 'internal'
    && (section === 'security' || [s.key, s.title, s.help].some(v => v?.toLocaleLowerCase().includes(kw))));
  const logins = loginChoices(accounts);
  const routeLogins = new Set([
    ...(accounts?.accounts ?? []).filter(account => account.can_route).map(account => account.id),
    ...(accounts?.machines ?? []).flatMap(machine => (machine.logins ?? []).filter(login => login.can_route).map(login => login.id)),
  ]);
  const controls = settings.map(s => <SettingEditor key={s.key} setting={s} showKey={showKey}
    draft={drafts[s.key] ?? null} onDraftChange={change => setDrafts(previous => {
      const current = previous[s.key] ?? null;
      const next = typeof change === 'function' ? change(current) : change;
      if (next === current) return previous;
      const updated = { ...previous };
      if (next === null) delete updated[s.key];
      else updated[s.key] = next;
      return updated;
    })}
    logins={s.key === 'router.account' ? logins.filter(login => routeLogins.has(login.id)) : logins} tierForms={accounts?.tier_forms}/>);

  return <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 wide:px-8" data-slot="v1-system-settings">
    {error && <p role="alert">{messageOf(error)}</p>}
    {section === 'security' ? <div className="grid items-start gap-x-10 gap-y-8 wide:grid-cols-2">
      <div className="grid min-w-0 gap-8">
        <section className="grid gap-4"><h2 className="font-semibold">{t('w3b.system.admit')}</h2><AdmitForm /></section>
        <PassphraseSetup />
      </div>
      <div className="grid min-w-0 gap-8">
        <DeviceManager />
        <section className="grid gap-1"><h2 className="font-semibold">{t('w3b.system.sessionPolicy')}</h2>{controls}</section>
      </div>
    </div> : <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label={t('v1b3.system.paramsTitle')} type="search" className="h-9 min-w-0 rounded border px-3" value={query}
          placeholder={t('v1b3.system.paramsSearchPlaceholder')} onChange={e => setQuery(e.target.value)} />
        {data ? <span role="status">{t('w3b.system.paramCount', {count: settings.length})}</span> : !error && <span role="status">{t('common.loading')}</span>}
        {query && <V1Button size="xs" onClick={() => setQuery('')}>{t('w3b.system.clearSearch')}</V1Button>}
        <label className="flex items-center gap-2"><input type="checkbox" checked={showKey} onChange={e => setShowKey(e.target.checked)} />{t('w3b.system.showKeys')}</label>
      </div>
      <details open={expanded || Boolean(kw)} onToggle={e => { if (!kw) setExpanded(e.currentTarget.open); }} className="border-y py-3">
        <summary className="cursor-pointer font-medium">{t('v1b3.system.tabSettings')}</summary>
        {(expanded || kw) && <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,27rem),1fr))] items-start gap-x-8">{controls}</div>}
      </details>
      <V1Button size="sm" disabled={restarting} onClick={async () => {
        setRestarting(true);
        try { await post('/api/router/restart', {}); setRestartNotice(t('v1b3.system.routerRestarted')); }
        catch(err) { setRestartNotice(messageOf(err)); }
        finally { setRestarting(false); }
      }}>{t('v1b3.system.routerRestartBtn')}</V1Button>
      {restartNotice && <p role="status">{restartNotice}</p>}
    </div>}
  </div>;
}
