// Compute & Models Workspace (`#/v1/compute`):
// Canonical 48px (`h-12`) top bar with 3 crisp `border-block-end` 1.5px ink Tabs:
// Accounts & Quota | Dispatch Slots (with presets & prefer_executor) | Machines & Pools.
import { lazy, Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Menu as MenuIcon } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { accountsQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { moveTabFocus } from '../primitives';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { ComputeAccountsTab } from './accounts-tab.tsx';
import { ComputeMachinesTab } from './machines-tab.tsx';
import { ComputeSlotsTab } from './slots-tab.tsx';

const UsageTab = lazy(() => import('./usage-tab'));
type ComputeTabId = 'accounts' | 'usage' | 'machines';

export default function V1ComputePage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();
  const accounts = useQuery({ ...accountsQuery, retry: false });
  const accountsPage = accounts.data;

  const rawTab = params.get('tab');
  const activeTab: ComputeTabId = params.has('pool') || params.has('machine') || rawTab === 'machines' ? 'machines' : rawTab === 'usage' ? 'usage' : 'accounts';

  function selectTab(next: ComputeTabId): void {
    const copy = new URLSearchParams();
    if (next === 'accounts') copy.delete('tab');
    else copy.set('tab', next);
    setParams(copy, { replace: true });
  }

  const tabs: readonly { id: ComputeTabId; label: string }[] = [
    { id: 'accounts', label: t('w3b.compute.accounts') },
    { id: 'machines', label: t('v1b3.compute.tabMachines') },
    { id: 'usage', label: t('w3b.compute.usage') },
  ];

  return (
    <div data-slot="v1-compute-page" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]">
      {/* Canonical 48px single-row header bar aligned flush with left rail */}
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

        <h1 className="sr-only sm:not-sr-only sm:flex-none text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
          {t('v1.shell.navCompute')}
        </h1>

        <span aria-hidden="true" className="hidden h-3.5 w-px sm:block bg-[var(--border-section)]" />

        <div
          role="tablist" onKeyDown={moveTabFocus}
          aria-label={t('v1b3.compute.tabsAria')}
          className="flex h-full min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none]"
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active} tabIndex={active ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                className={cn(
                  'relative inline-flex h-full flex-none cursor-pointer items-center px-2.5 text-[12.5px] whitespace-nowrap transition-[color] duration-[75ms]',
                  active
                    ? 'font-medium text-[var(--fg-primary)] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[1.5px] after:border-[var(--fg-primary)]'
                    : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </header>

      {activeTab === 'accounts' ? (
        rawTab === 'slots' ? <ComputeSlotsTab accountsPage={accountsPage} onBack={() => selectTab('accounts')} />
          : <ComputeAccountsTab accountsPage={accountsPage} onPolicy={() => setParams({ tab: 'slots' })} />
      ) : activeTab === 'usage' ? (
        <Suspense><UsageTab /></Suspense>
      ) : (
        <ComputeMachinesTab accounts={accounts} />
      )}
    </div>
  );
}
