import { lazy, Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Menu as MenuIcon } from 'lucide-react';
import { nodeVersion } from '../work/node-version';
import { useWorkCopy } from '../work/work-copy';
import { isLiveMachine } from './machine-status';
import { useLocation, useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { accountsQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { moveTabFocus } from '../primitives';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { useComputeCopy } from './copy';
import { ComputeAccountsTab } from './accounts-tab.tsx';
import { ComputeMachinesTab } from './machines-tab.tsx';
import { ComputePoolsTab } from './pools-tab.tsx';
import { ComputeSlotsTab } from './slots-tab.tsx';

const UsageTab = lazy(() => import('./usage-tab'));
export type ComputeTabId = 'accounts' | 'machines' | 'pools' | 'usage';

export default function V1ComputePage() {
  const { t } = useI18n();
  const copy = useComputeCopy();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();
  const output = params.get('check') === 'output';
  const accounts = useQuery({ ...accountsQuery, retry: false,
    refetchOnMount: output || params.get('check') === 'version' ? 'always' : true });
  const accountsPage = accounts.data;
  const versionCopy = useWorkCopy();
  const versionUid = useLocation().state?.versionUid;

  const rawTab = params.get('tab');
  const machineParam = params.get('machine');
  const check = machineParam && (output || params.get('check') === 'version');
  const fresh = accounts.isSuccess && accounts.isFetchedAfterMount;
  const target = check && fresh && versionUid && accountsPage?.machines.find(m =>
    m.id === machineParam && m.uid === versionUid && m.node && isLiveMachine(m));
  const facts = target ? nodeVersion(target, accountsPage?.host_version, versionCopy) : null;
  const machineBelongsToPool = Boolean(
    machineParam && accountsPage?.machines.some(m => m.id === machineParam && Boolean(m.pool_id)),
  );
  const activeTab: ComputeTabId = rawTab === 'pools' || params.has('pool') || machineBelongsToPool
    ? 'pools'
    : params.has('machine') || rawTab === 'machines'
      ? 'machines'
      : rawTab === 'usage'
        ? rawTab
        : 'accounts';

  function selectTab(next: ComputeTabId): void {
    const nextParams = new URLSearchParams();
    if (next === 'accounts') nextParams.delete('tab');
    else nextParams.set('tab', next);
    setParams(nextParams, { replace: true });
  }

  const tabs: readonly { id: ComputeTabId; label: string }[] = [
    { id: 'accounts', label: t('v1b3.compute.tabAccounts') },
    { id: 'machines', label: t('v1b3.compute.tabMachines') },
    { id: 'pools', label: t('v1b3.compute.tabPools') },
    { id: 'usage', label: t('v1b3.compute.tabUsage') },
  ];

  const shortKeys: Record<ComputeTabId, 'compute.workspace.accountTab' | 'compute.workspace.slotTab' | 'compute.workspace.machineTab' | 'compute.workspace.poolTab' | 'compute.workspace.usageTab'> = {
    accounts: 'compute.workspace.accountTab',
    machines: 'compute.workspace.machineTab',
    pools: 'compute.workspace.poolTab',
    usage: 'compute.workspace.usageTab',
  };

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
                aria-label={tab.label} aria-selected={active} tabIndex={active ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                className={cn(
                  'relative inline-flex h-full flex-none cursor-pointer items-center px-2.5 text-[12.5px] whitespace-nowrap transition-[color] duration-[75ms]',
                  active
                    ? 'font-medium text-[var(--fg-primary)] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[1.5px] after:border-[var(--fg-primary)]'
                    : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                )}
              >
                <span className="hidden sm:inline">{tab.label}</span>
                <span className="sm:hidden">{copy(shortKeys[tab.id])}</span>
              </button>
            );
          })}
        </div>
      </header>

      {check && !output && facts?.name && (
        <section data-slot="node-version-destination" className="max-h-[35vh] overflow-y-auto border-b border-[var(--border-subtle)] px-4 py-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="font-semibold">{versionCopy('version.destination', { name: facts.name })}</h2>
            <span className="tabular-nums">{facts.pair} · {facts.mode} · {facts.reason}</span>
            <button type="button" className="min-h-6 cursor-pointer text-[var(--link)] underline pointer-coarse:min-h-11 max-[839px]:min-h-11"
              disabled={accounts.isFetching} onClick={() => void accounts.refetch()}>{versionCopy('version.refresh')}</button>
          </div>
          {!facts.matched && <p>{versionCopy('version.how')}</p>}
        </section>
      )}
      {check && !facts?.name ? (!accounts.isError && !accounts.isFetchedAfterMount
        ? <p role="status" className="p-4">{versionCopy(output ? 'output.checking' : 'version.checking')}</p>
        : <p role="alert" className="p-4">{versionCopy('version.gone')}</p>)
        : activeTab === 'accounts' ? (
        rawTab === 'slots' || params.get('edit') === 'slots'
          ? <ComputeSlotsTab accountsPage={accountsPage} />
          : <ComputeAccountsTab accountsPage={accountsPage} readError={accounts.isError} />
      ) : activeTab === 'machines' ? (
        <ComputeMachinesTab accounts={accounts} />
      ) : activeTab === 'pools' ? (
        <ComputePoolsTab accounts={accounts} />
      ) : (
        <Suspense><UsageTab /></Suspense>
      )}
    </div>
  );
}
