import { Search } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Empty, Mono, Note, Problem } from '@/components/bits';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { skillSourcesQuery, skillsQuery } from '@/lib/queries';
import { SkillDetail } from './skill-detail';
import { SkillList, SkillRow, skillScopeLabel } from './skill-row';

export function SkillDirectoryPanel({slug}: {slug:string | null}) {
  const { t } = useI18n();
  const catalog = useQuery(skillsQuery);
  const sources = useQuery(skillSourcesQuery);
  const [query, setQuery] = useState('');
  const word = query.trim().toLowerCase();
  const shown = catalog.data?.skills.filter(skill => `${skill.name} ${skill.slug} ${skill.description}`.toLowerCase().includes(word)) ?? [];
  const error = catalog.error || sources.error;
  const sourceBySlug = new Map(sources.data?.flatMap(source => source.synced_slugs.map(key => [key, source.name] as const)));
  return <div data-slot="v1-skills-directory" className="@container/skills w-full max-w-[60rem] px-4 pb-4 sm:px-6">
    {catalog.isPending && <Note role="status">{t('common.loading')}</Note>}
    {error && <Problem role="alert">{error.message}</Problem>}
    {catalog.data && (catalog.data.skills.length === 0
      ? <Empty title={t('know.skills.dirEmptyTitle')}>{t('know.skills.dirEmptyBody')}</Empty>
      : <>
        <div className="flex items-center gap-2 py-3">
          <div className="relative min-w-0 max-w-sm flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true"/>
            <Input type="search" aria-label={t('know.skills.searchAria')} placeholder={t('know.skills.searchPlaceholder')}
              value={query} onChange={event => setQuery(event.target.value)} className="h-8 pl-8 text-xs"/>
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">{t('proj.collab.skillCount',{count:shown.length})}</span>
        </div>
        <nav aria-label={t('know.memory.skills')}>
          {shown.length ? <SkillList>
            {shown.map(skill => <SkillRow key={skill.slug} slug={skill.slug} name={skill.name} description={skill.description}
              scope={skill.binding.enabled ? skillScopeLabel(skill.binding.project_ids !== null, skill.binding.machine_ids) : t('common.disabled')}
              source={sourceBySlug.get(skill.slug) ?? (sources.data ? t('proj.collab.directorySource') : '')}/>)}
          </SkillList> : <Note className="py-3 text-xs">{t('know.skills.noMatch')}</Note>}
        </nav>
        <details className="mt-3 text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer">{t('proj.collab.directorySource')}</summary>
          <Mono className="mt-1 block break-all">{catalog.data.dir}</Mono>
        </details>
        {catalog.data.ignored.length > 0 && <p className="mt-1 text-xs text-waiting-foreground">{t('know.catalog.ignoredTitle', {count:catalog.data.ignored.length})}</p>}
      </>)}
    {slug && <SkillDetail key={slug} slug={slug}/>}
  </div>;
}
