import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Search } from 'lucide-react';
import { Link } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { messageOf } from '@/lib/api';
import { settingsQuery } from '@/lib/queries';
import { settingDestination, settingOwner, visibleSetting } from '@/lib/setting-destination';

export function SettingSearchInput({value, onChange}: {value:string; onChange:(value:string)=>void}) {
  const { t } = useI18n();
  return <label className="relative block w-full min-w-0 max-w-md">
    <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/>
    <input type="search" name="settings-search" autoComplete="off" aria-label={t('set.searchAria')}
      placeholder={t('set.searchAria')} value={value} onChange={event=>onChange(event.target.value)}
      className="h-9 w-full rounded-md border border-input bg-background ps-9 pe-3 text-sm outline-offset-2 focus-visible:outline-ring"/>
  </label>;
}

export function SettingSearchResults({query, advanced}: {query:string; advanced:boolean}) {
  const { t } = useI18n();
  const { data, error } = useQuery(settingsQuery);
  if (error) return <p role="alert">{messageOf(error)}</p>;
  if (!data) return <p role="status">{t('common.loading')}</p>;
  const text = query.trim().toLocaleLowerCase();
  const matches = data.settings.filter(item => visibleSetting(item) &&
    (!advanced || settingOwner(item.key) !== 'settings') &&
    [item.key,item.title,item.help].some(value=>value?.toLocaleLowerCase().includes(text)));
  if (!matches.length) return advanced ? null : <p role="status">{t('set.searchEmpty',{query})}</p>;
  return <ul aria-label={t('set.searchAria')} className="mb-5 divide-y divide-border border-y border-border">
    {matches.map(item=><li key={item.key}><Link to={settingDestination(item.key)} className="flex no-underline min-h-11 items-center gap-3 py-2 text-sm hover:text-primary">
      <span className="min-w-0 flex-1 break-words">{item.title}</span><ChevronRight aria-hidden="true" className="size-4 text-muted-foreground"/>
    </Link></li>)}
  </ul>;
}
