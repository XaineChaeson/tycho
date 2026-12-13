import { NavLink } from 'react-router';
import { useI18n } from '@/lib/i18n';

export function KnowledgeNav() {
  const { t } = useI18n();
  return <nav aria-label={t('v1b3.wiki.title')} className="flex flex-wrap items-center gap-1 text-xs">
    {([['/wiki', 'know.memory.library'], ['/skills', 'know.memory.skills']] as const).map(([to, label]) =>
      <NavLink key={to} to={to} className="inline-flex items-center whitespace-nowrap rounded no-underline px-2 py-1.5 hover:bg-[var(--bg-hover)] aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-semibold">
        {t(label)}
      </NavLink>)}
  </nav>;
}
