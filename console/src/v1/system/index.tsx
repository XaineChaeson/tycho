import { Menu as MenuIcon } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { NavLink, useParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { SystemChannelsTab } from './channels-tab.tsx';
import { SystemHealthTab } from './health-tab.tsx';
import { SystemSettingsTab } from './settings-tab.tsx';

type SystemTabId = 'health' | 'channels' | 'security' | 'settings';

export default function V1SystemPage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const { tab } = useParams();

  const active: SystemTabId = tab === 'channels' || tab === 'inbound'
    ? 'channels'
    : tab === 'security' ? 'security' : tab === 'settings'
      ? 'settings'
      : 'health';

  const currentLink = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    currentLink.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const items: readonly { id: SystemTabId; label: string; to: string; end?: boolean }[] = [
    { id: 'health', label: t('v1b3.system.tabHealth'), to: '/system', end: true },
    { id: 'channels', label: t('v1b3.system.tabChannels'), to: '/system/channels' },
    { id: 'security', label: t('w3b.system.security'), to: '/system/security' },
    { id: 'settings', label: t('v1b3.system.tabSettings'), to: '/system/settings' },
  ];

  return (
    <div data-slot="v1-system-page" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]">
      {/* Canonical 48px single-row header bar */}
      <header
        data-slot="v1-topbar"
        className="flex h-12 flex-none items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4"
      >
        <button
          type="button"
          onClick={mobileNav.openDrawer}
          aria-label={t('v1.shell.openNav')}
          className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
        >
          <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
        </button>
        <MobileQuotaButton />

        <h1 className="flex-none text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
          {t('v1.shell.navSystem')}
        </h1>

        <span aria-hidden="true" className="h-3.5 w-px bg-[var(--border-section)]" />

        {/* Route-backed page navigation uses `<nav>` + `<NavLink>` (modern-web-guidance `tabs` rule) */}
        <nav
          aria-label={t('v1b3.system.tabsAria')}
          className="flex h-full min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none]"
        >
          {items.map((item) => {
            const isCurrent = active === item.id;
            return (
              <NavLink
                key={item.id}
                ref={isCurrent ? currentLink : undefined}
                to={item.to}
                end={item.end}
                aria-current={isCurrent ? 'page' : undefined}
                className={cn(
                  'v1-workspace-tab scroll-mx-1 last:me-1 inline-flex h-full flex-none items-center px-2.5 text-[12.5px] whitespace-nowrap no-underline transition-[color] duration-[75ms]',
                  isCurrent
                    ? 'font-medium text-[var(--fg-primary)]'
                    : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                )}
              >
                {item.label}
              </NavLink>
            );
          })}
        </nav>
      </header>

      {active === 'channels' ? (
        <SystemChannelsTab />
      ) : active === 'settings' || active === 'security' ? (
        <SystemSettingsTab key={active} section={active} />
      ) : (
        <SystemHealthTab />
      )}
    </div>
  );
}
