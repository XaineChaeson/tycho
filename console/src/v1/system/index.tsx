import { Menu } from 'lucide-react';
import { useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { SYSTEM_SECTIONS } from '@/components/nav';
import { settingDestination } from '@/lib/setting-destination';
import { useI18n } from '@/lib/i18n';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav';
import { SystemChannelsTab } from './channels-tab';
import { SystemHealthTab } from './health-tab';
import { SystemSecurityTab } from './security-tab';
import { SystemMaintenanceTab } from './maintenance-tab';
import { SystemNotificationsTab } from './notifications-tab';
import { SystemSettingsTab } from './settings-tab';
import { SettingSearchInput, SettingSearchResults } from './system-search';

const sections = {
  '/system': SystemHealthTab, '/system/channels': SystemChannelsTab, '/system/security': SystemSecurityTab,
  '/system/maintenance': SystemMaintenanceTab, '/system/notifications': SystemNotificationsTab, '/system/settings': SystemSettingsTab,
};

export default function V1SystemPage() {
  const location = useLocation();
  const marked = new URLSearchParams(location.search).get('setting');
  const { tab } = useParams();
  if (tab === 'inbound' && !marked) {
    const params = new URLSearchParams(location.search);
    params.set('connection', 'inbound');
    return <Navigate replace to={'/system/channels?' + params}/>;
  }
  const path = location.pathname.replace(/\/$/, '');
  const target = marked ? settingDestination(marked, location.search) : (Object.hasOwn(sections,path) ? path : '/system') + location.search;
  if (location.pathname + location.search !== target) return <Navigate replace to={target}/>;
  return <SystemWorkspace key={path} path={path as keyof typeof sections}/>;
}

function SystemWorkspace({path}: {path:keyof typeof sections}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { openDrawer } = useV1MobileNav();
  const {key} = useLocation();
  const [search, setSearch] = useState({key, value:''});
  const query = search.key === key ? search.value : '';
  const current = SYSTEM_SECTIONS.find(item=>item.to === path)!;
  const Content = sections[path];
  const searching = Boolean(query.trim());
  const advanced = path === '/system/settings';
  return <div data-slot="v1-system-page" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
    <header data-slot="v1-topbar" className="flex min-h-12 flex-none items-center gap-3 border-b border-border px-4">
      <button type="button" onClick={openDrawer} aria-label={t('v1.shell.openNav')} className="inline-grid size-8 place-items-center shell:hidden"><Menu className="size-4" aria-hidden="true"/></button>
      <MobileQuotaButton/><h1 className="text-sm font-semibold">{t('v1.shell.navSystem')}</h1>
    </header>
    <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)] wide:grid-cols-[216px_minmax(0,1fr)] wide:grid-rows-1">
      <nav aria-label={t('v1b3.system.tabsAria')} className="border-b border-border px-4 py-3 wide:overflow-y-auto wide:border-e wide:border-b-0 wide:py-6">
        <select aria-label={t('v1b3.system.tabsAria')} value={path} onChange={event=>navigate(event.target.value)}
          className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm font-medium wide:hidden">
          {SYSTEM_SECTIONS.map(item=><option key={item.to} value={item.to}>{t(item.titleKey)}</option>)}
        </select>
        <ul className="hidden space-y-1 wide:block">{SYSTEM_SECTIONS.map(({to,titleKey,icon:Icon})=><li key={to}>
          <Link to={to} aria-current={path === to ? 'page' : undefined} className="flex min-h-10 items-center gap-3 rounded-md px-3 text-sm no-underline text-muted-foreground hover:bg-muted aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-semibold aria-[current=page]:text-[var(--accent)]">
            <Icon aria-hidden="true" className="size-4"/>{t(titleKey)}
          </Link></li>)}</ul>
      </nav>
      <div data-slot="system-content" className="min-h-0 min-w-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] px-4 pt-5 pb-12 sm:px-6 wide:px-8">
        <div data-slot="system-content-inner" className="mx-auto w-full min-w-0 max-w-[var(--content-max)]">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
            <h2 className="text-xl font-semibold tracking-tight">{t(current.titleKey)}</h2>
            <SettingSearchInput value={query} onChange={value => setSearch({key,value})}/>
          </div>
          {searching && <SettingSearchResults query={query} advanced={advanced}/>}
          {(!searching || advanced) && <Content query={query}/>}
        </div>
      </div>
    </div>
  </div>;
}
