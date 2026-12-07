// PR-A4 exclusive mount point: Project Files & Artifacts Studio (`#/v1/projects/:id/files`).
// Replaced in place by PR-A4 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery } from '@/lib/queries';
import { V1CountBadge, V1LoadingCard, V1Panel, V1StatusBadge } from '../primitives.tsx';
import { useV1ProjectWorkspace } from '../project-workspace.tsx';

export function V1FilesPage() {
  const { t } = useI18n();
  const { project } = useV1ProjectWorkspace();
  const { data, isLoading } = useQuery(projectFilesQuery(project.id));

  const files = data?.files ?? [];
  const persistentCount = files.filter((file) => !file.is_ephemeral).length;
  const ephemeralCount = files.filter((file) => file.is_ephemeral).length;

  return (
    <div data-slot="v1-files-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      {isLoading && !data ? (
        <V1LoadingCard rows={3} />
      ) : (
        <V1Panel
          title={t('v1.project.tabFiles')}
          description={t('v1.stub.filesDesc')}
          action={<V1StatusBadge tone="info" label={t('v1.stub.connectedBadge')} />}
        >
          <dl className="grid grid-cols-2 gap-3 sm:max-w-[360px]">
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.filesPersistent')}
              </dt>
              <dd>
                <V1CountBadge tone="accent" value={persistentCount} />
              </dd>
            </div>
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.filesEphemeral')}
              </dt>
              <dd>
                <V1CountBadge tone="idle" value={ephemeralCount} />
              </dd>
            </div>
          </dl>
        </V1Panel>
      )}
    </div>
  );
}

export default V1FilesPage;
