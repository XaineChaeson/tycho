// Batch 3 exclusive slot (`console/src/v1/compute/**`): mounts real AccountsPage & MachinesPage
// behind a crisp v1 sub-bar until Batch 3 redesigns Compute & Models natively.
import { Menu as MenuIcon } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { AccountsPage } from '@/pages/accounts';
import { MachinesPage } from '@/pages/machines';
import { V1Button } from '../primitives.tsx';
import { useV1MobileNav } from '../shell.tsx';

export default function V1ComputePage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'machines' ? 'machines' : 'accounts';

  function selectTab(next: 'accounts' | 'machines'): void {
    const copy = new URLSearchParams(params);
    if (next === 'accounts') copy.delete('tab');
    else copy.set('tab', next);
    setParams(copy, { replace: true });
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      <header className="flex h-12 flex-none items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4">
        <button
          type="button"
          onClick={mobileNav.openDrawer}
          aria-label={t('v1.shell.openNav')}
          className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
        >
          <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
        </button>
        <h1 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1.shell.navCompute')}</h1>
        <span aria-hidden="true" className="h-4 w-px bg-[var(--border-section)]" />
        <div className="flex items-center gap-1">
          <V1Button size="xs" variant={tab === 'accounts' ? 'primary' : 'ghost'} onClick={() => selectTab('accounts')}>
            {t('v1.compute.tabAccounts')}
          </V1Button>
          <V1Button size="xs" variant={tab === 'machines' ? 'primary' : 'ghost'} onClick={() => selectTab('machines')}>
            {t('v1.compute.tabMachines')}
          </V1Button>
        </div>
      </header>
      <div data-v1-embed="project-body" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
        {tab === 'machines' ? <MachinesPage /> : <AccountsPage />}
      </div>
    </div>
  );
}
