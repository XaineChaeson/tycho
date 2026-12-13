import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Tabs } from 'radix-ui';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, projectsQuery, skillsQuery, SKILLS } from '@/lib/queries';
import { MobileNavigation } from '../mobile-nav.tsx';
import { SkillDirectoryPanel } from './skill-directory-panel.tsx';
import { SkillSourcesPanel } from './skill-sources-panel.tsx';

function SkillDirectory({ slug }: {slug: string | null}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const catalog = useQuery(skillsQuery);
  const machines = useQuery(accountsQuery);
  const projects = useQuery(projectsQuery);
  const [notice, setNotice] = useState('');
  const error = catalog.error || machines.error || projects.error;
  return <>
    {error && <p role="alert" className="px-4 py-2 text-xs">{error.message}</p>}
    {notice && <p role="status" className="px-4 py-2 text-xs">{notice}</p>}
    {catalog.isPending && <p role="status" className="p-4 text-xs">{t('common.loading')}</p>}
    {catalog.data && <SkillDirectoryPanel {...catalog.data} selectedSlug={slug}
      projects={projects.data ?? []} machines={machines.data?.machines ?? []}
      onNotice={setNotice} onChanged={() => void client.invalidateQueries({queryKey: SKILLS})} />}
  </>;
}

export function V1SkillsPage() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'sources' ? 'sources' : 'directory';
  function selectTab(value: string) {
    const next = new URLSearchParams(params);
    if (value === 'sources') next.set('tab', value);
    else next.delete('tab');
    setParams(next, { replace: true });
  }
  return <Tabs.Root value={tab} onValueChange={selectTab} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]">
    <header data-slot="v1-topbar" className="flex min-h-12 min-w-0 flex-none flex-wrap items-center gap-x-2 border-b border-[var(--border-subtle)] px-3 shell:gap-4 shell:px-4">
      <MobileNavigation />
      <h1 className="flex-none text-sm font-semibold">{t('know.memory.skills')}</h1>
      <Tabs.List aria-label={t('know.memory.skills')} className="flex flex-wrap items-stretch self-stretch gap-1">
        {([['directory', 'know.memory.bindings'], ['sources', 'know.memory.sources']] as const).map(([id, label]) =>
          <Tabs.Trigger key={id} value={id}
            className="flex-none cursor-pointer border-b-2 border-transparent px-2 text-xs whitespace-nowrap text-muted-foreground hover:text-foreground data-[state=active]:border-[var(--accent)] data-[state=active]:font-medium data-[state=active]:text-foreground">
            {t(label)}
          </Tabs.Trigger>)}
      </Tabs.List>
    </header>
    <Tabs.Content value="directory" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip data-[state=inactive]:hidden">
      <SkillDirectory slug={params.get('skill')?.replace(/^host:/, '') ?? null} />
    </Tabs.Content>
    <Tabs.Content value="sources" className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-4 [scrollbar-gutter:stable]">
      <SkillSourcesPanel />
    </Tabs.Content>
  </Tabs.Root>;
}
