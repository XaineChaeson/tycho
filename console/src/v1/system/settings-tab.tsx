import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { loginChoices } from '@/lib/logins';
import { accountsQuery, settingsQuery } from '@/lib/queries';
import { settingOwner } from '@/lib/setting-destination';
import { humanizeDisplayPath } from '../primitives';
import { SettingList } from './setting-list';

export function SystemSettingsTab({ query = '' }: { query?: string }) {
  const { t } = useI18n();
  const [changedOnly, setChangedOnly] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const { data, error } = useQuery(settingsQuery);
  const { data: accounts } = useQuery(accountsQuery);
  const term = query.trim().toLocaleLowerCase();
  const settings = (data?.settings ?? []).filter(s => settingOwner(s.key) === 'settings' && s.visibility !== 'internal'
    && (!changedOnly || s.overridden || s.stored)
    && [s.key,s.title,s.group,s.help].some(value => value?.toLocaleLowerCase().includes(term)));
  const routeLogins = new Set([
    ...(accounts?.accounts ?? []).filter(account => account.can_route).map(account => account.id),
    ...(accounts?.machines ?? []).flatMap(machine => (machine.logins ?? []).filter(login => login.can_route).map(login => login.id)),
  ].filter(id => id !== null));
  return <div className="grid min-w-0 gap-6" data-slot="v1-system-settings">
    {error && <p role="alert">{humanizeDisplayPath(messageOf(error))}</p>}
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
      <label className="inline-flex items-center gap-2"><input type="checkbox" checked={changedOnly} onChange={e => setChangedOnly(e.target.checked)} />{t('sys.modifiedOnly')}</label>
      <label className="inline-flex items-center gap-2"><input type="checkbox" checked={showKey} onChange={e => setShowKey(e.target.checked)} />{t('w3b.system.showKeys')}</label>
      <span role="status" className="text-xs text-muted-foreground">{data ? t('w3b.system.paramCount', {count:settings.length}) : !error && t('common.loading')}</span>
    </div>
    {data && settings.length === 0 && <p className="text-sm text-muted-foreground">{t(changedOnly && !term ? 'sys.noOverrides' : 'sys.noParameters')}</p>}
    <SettingList settings={settings} groupOf={s => s.group || t('v1b3.system.paramsTitle')} showKey={showKey}
      logins={loginChoices(accounts)} routeLogins={routeLogins} tierForms={accounts?.tier_forms} />
  </div>;
}
