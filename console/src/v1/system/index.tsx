// Batch 3 exclusive slot (`console/src/v1/system/**`): mounts real Settings, Inbound, Skills, and Usage pages.
import { Menu as MenuIcon } from 'lucide-react';
import { useNavigate, useParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { InboundPage } from '@/pages/inbound';
import { SettingsPage } from '@/pages/settings';
import { SkillsPage } from '@/pages/skills';
import { UsagePage } from '@/pages/usage';
import { V1Button } from '../primitives.tsx';
import { useV1MobileNav } from '../shell.tsx';

type SystemTab = 'settings' | 'inbound' | 'skills' | 'usage';

export default function V1SystemPage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const navigate = useNavigate();
  const { tab } = useParams();
  const active: SystemTab = tab === 'inbound' || tab === 'skills' || tab === 'usage' ? tab : 'settings';

  const items: readonly { id: SystemTab; label: string; to: string }[] = [
    { id: 'settings', label: t('v1.system.tabSettings'), to: '/v1/system' },
    { id: 'inbound', label: t('v1.system.tabInbound'), to: '/v1/system/inbound' },
    { id: 'skills', label: t('v1.system.tabSkills'), to: '/v1/system/skills' },
    { id: 'usage', label: t('v1.system.tabUsage'), to: '/v1/system/usage' },
  ];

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
        <h1 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1.shell.navSystem')}</h1>
        <span aria-hidden="true" className="h-4 w-px bg-[var(--border-section)]" />
        <div className="flex items-center gap-1 overflow-x-auto">
          {items.map((item) => (
            <V1Button
              key={item.id}
              size="xs"
              variant={active === item.id ? 'primary' : 'ghost'}
              onClick={() => void navigate(item.to)}
            >
              {item.label}
            </V1Button>
          ))}
        </div>
      </header>
      <div data-v1-embed="project-body" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
        {active === 'inbound' ? <InboundPage /> : active === 'skills' ? <SkillsPage /> : active === 'usage' ? <UsagePage /> : <SettingsPage />}
      </div>
    </div>
  );
}
