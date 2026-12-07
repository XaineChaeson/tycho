// PR-A6 exclusive mount point: Memory Wiki (`#/v1/wiki` and `#/v1/projects/:id/wiki`).
// Accepts optional `projectId` so both global Wiki and project Memory Room share one entry
// without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { useI18n } from '@/lib/i18n';
import { projectsQuery, wikiQuery } from '@/lib/queries';
import { V1CountBadge, V1Panel, V1StatusBadge } from '../primitives.tsx';
import type { V1WikiViewProps } from '../types.ts';

export function V1WikiPage({ projectId }: V1WikiViewProps) {
  const { t } = useI18n();
  const { data: wiki } = useQuery(wikiQuery);
  const { data: projects } = useQuery(projectsQuery);

  const scopedProject = projectId
    ? (projects ?? []).find((project) => project.id === projectId) ?? null
    : null;
  const vaultCount = wiki?.vaults?.length ?? 0;

  if (projectId) {
    return (
      <div data-slot="v1-wiki-stub" data-scope="project" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
        <V1Panel
          title={scopedProject ? t('v1.stub.wikiProjectTitle', { project: scopedProject.name }) : t('v1.project.tabWiki')}
          description={t('v1.stub.wikiProjectDesc')}
          action={<V1StatusBadge tone="info" label={t('v1.stub.connectedBadge')} />}
        >
          <div className="flex items-center gap-3">
            <span style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.wikiVaultCount')}
            </span>
            <V1CountBadge tone="accent" value={vaultCount} />
          </div>
        </V1Panel>
      </div>
    );
  }

  return (
    <div data-slot="v1-wiki-stub" data-scope="global" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1
            style={{ color: 'var(--fg-primary)' }}
            className="text-[18px] leading-[24px] font-semibold tracking-[-0.02em]"
          >
            {t('v1.nav.wiki')}
          </h1>
          <p style={{ color: 'var(--fg-muted)' }} className="mt-1 text-[13px] leading-[19px]">
            {t('v1.stub.wikiGlobalDesc')}
          </p>
        </div>
        <V1StatusBadge tone="info" label={t('v1.stub.connectedBadge')} />
      </header>

      <V1Panel title={t('v1.nav.wiki')}>
        <div className="flex items-center gap-3">
          <span style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
            {t('v1.stub.wikiVaultCount')}
          </span>
          <V1CountBadge tone="accent" value={vaultCount} />
        </div>
      </V1Panel>
    </div>
  );
}

export default V1WikiPage;
