import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { loginChoices } from '@/lib/logins';
import { accountsQuery, settingsQuery } from '@/lib/queries';
import { settingOwner, visibleSetting } from '@/lib/setting-destination';
import type { Setting } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { SettingList } from './setting-list';

function settingGroupRank(setting: Setting): number {
  if (setting.key.startsWith('router.')) return 0;
  if (setting.key.startsWith('tier.default.')) return 1;
  if (setting.key.startsWith('dispatch.') || setting.key.startsWith('run.') || setting.key.startsWith('quota.')) return 2;
  return 3;
}

function isAdvancedSetting(setting: Setting): boolean {
  if (setting.visibility !== undefined) return setting.visibility === 'advanced';
  return Boolean(setting.advanced);
}

function sortSettingsByPriority(items: readonly Setting[]): Setting[] {
  return [...items].sort((a, b) => settingGroupRank(a) - settingGroupRank(b));
}

export function SystemSettingsTab({ query = '' }: { query?: string }) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const marked = params.get('setting');
  const [changedOnly, setChangedOnly] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const { data, error } = useQuery(settingsQuery);
  const { data: accounts } = useQuery(accountsQuery);
  const term = query.trim().toLocaleLowerCase();
  const settings = (data?.settings ?? []).filter(s => settingOwner(s.key) === 'settings' && visibleSetting(s)
    && (!changedOnly || s.overridden || s.stored)
    && [s.key,s.title,s.group,s.help].some(value => value?.toLocaleLowerCase().includes(term)));
  const standardSettings = sortSettingsByPriority(settings.filter((s) => !isAdvancedSetting(s)));
  const advancedSettings = sortSettingsByPriority(settings.filter(isAdvancedSetting));
  const forceOpenAdvanced = term !== '' || changedOnly || Boolean(marked && advancedSettings.some((s) => s.key === marked));
  const showAdvanced = forceOpenAdvanced || advancedOpen;
  const subscriptions = (accounts?.router_subscriptions ?? []).map(row => ({ ...row, name:t('v1.agentSettings.followSubscription', { name:providerLabelOf(row.executor) + ' · ' + row.name }) }));
  const routeLogins = new Set([
    ...subscriptions.map(row => row.id),
    ...(accounts?.accounts ?? []).filter(account => account.can_route).map(account => account.id),
    ...(accounts?.machines ?? []).filter(machine => machine.id === accounts?.host_machine).flatMap(machine => (machine.logins ?? []).filter(login => login.can_route).map(login => login.id)),
  ].filter((id): id is string => id !== null));
  const allLogins = loginChoices(accounts);
  const groupOf = (s: Setting) => s.group || t('v1b3.system.paramsTitle');

  return <div className="grid min-w-0 gap-6" data-slot="v1-system-settings">
    {error && <p role="alert">{humanizeDisplayPath(messageOf(error))}</p>}
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
      <label className="inline-flex items-center gap-2"><input type="checkbox" checked={changedOnly} onChange={e => setChangedOnly(e.target.checked)} />{t('sys.modifiedOnly')}</label>
      <label className="inline-flex items-center gap-2"><input type="checkbox" checked={showKey} onChange={e => setShowKey(e.target.checked)} />{t('w3b.system.showKeys')}</label>
      <span role="status" className="text-xs text-muted-foreground">{data ? t('w3b.system.paramCount', {count:settings.length}) : !error && t('common.loading')}</span>
    </div>
    {data && settings.length === 0 && <p className="text-sm text-muted-foreground">{t(changedOnly && !term ? 'sys.noOverrides' : 'sys.noParameters')}</p>}
    {standardSettings.length > 0 && (
      <div data-slot="v1-system-standard-settings">
        <SettingList settings={standardSettings} groupOf={groupOf} showKey={showKey}
          logins={allLogins} routeLogins={routeLogins} subscriptions={subscriptions} tierForms={accounts?.tier_forms} />
      </div>
    )}
    {advancedSettings.length > 0 && (
      <details
        data-slot="v1-system-advanced-settings"
        open={showAdvanced}
        onToggle={(event) => {
          if (!forceOpenAdvanced) setAdvancedOpen(event.currentTarget.open);
        }}
        className="group/adv rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-3 shadow-[var(--shadow-card)]"
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 py-0.5 text-sm font-medium text-[var(--fg-primary)] select-none [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-4 flex-none text-[var(--fg-tertiary)] transition-transform duration-100 group-open/adv:rotate-90" aria-hidden="true" />
          <span>{t('w3b.system.advancedDisclosure', { count: advancedSettings.length })}</span>
          <span className="ml-auto hidden text-xs font-normal text-[var(--fg-tertiary)] sm:inline">
            {t('w3b.system.advancedDisclosureHint')}
          </span>
        </summary>
        <div className="mt-4 border-t border-[var(--border-subtle)] pt-4">
          <SettingList settings={advancedSettings} groupOf={groupOf} showKey={showKey}
            logins={allLogins} routeLogins={routeLogins} subscriptions={subscriptions} tierForms={accounts?.tier_forms} />
        </div>
      </details>
    )}
  </div>;
}
