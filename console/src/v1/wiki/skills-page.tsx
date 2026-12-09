import { Menu } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { KnowledgeNav } from './knowledge-nav.tsx';
import { SkillDirectoryPanel } from './skill-directory-panel.tsx';
import { SkillSourcesPanel } from './skill-sources-panel.tsx';

export function V1SkillsPage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const [params] = useSearchParams();
  const sources = params.get('tab') === 'sources';
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-primary)]">
    <header className="flex h-12 flex-none items-center gap-3 border-b border-[var(--border-subtle)] px-4">
      <button type="button" onClick={mobileNav.openDrawer} aria-label={t('v1.shell.openNav')} className="shell:hidden"><Menu className="size-4" /></button>
        <MobileQuotaButton />
      <h1 className="text-sm font-semibold">{t('v1b3.wiki.title')}</h1>
      <KnowledgeNav />
    </header>
    <div className="flex h-10 flex-none items-stretch gap-4 border-b border-[var(--border-subtle)] px-4 text-xs">
      {([['/skills', 'know.memory.bindings', !sources], ['/skills?tab=sources', 'know.memory.sources', sources]] as const).map(([to, label, active]) =>
        <Link key={to} to={to} aria-current={active ? 'page' : undefined} className="inline-flex items-center hover:underline aria-[current=page]:border-b-2">{t(label)}</Link>)}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {sources ? <div className="p-4"><SkillSourcesPanel /></div> : <SkillDirectoryPanel slug={params.get('skill')?.replace(/^host:/, '') ?? null} />}
    </div>
  </div>;
}
