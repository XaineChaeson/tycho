// PR-A5 exclusive mount point: Project Work View (`#/v1/projects/:id/work`).
// Replaced in place by PR-A5 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { useI18n } from '@/lib/i18n';
import { tasksQuery } from '@/lib/queries';
import { V1CountBadge, V1LoadingCard, V1Panel, V1StatusBadge } from '../primitives.tsx';
import { useV1ProjectWorkspace } from '../project-workspace.tsx';

export function V1WorkPage() {
  const { t } = useI18n();
  const { project, leadId } = useV1ProjectWorkspace();
  const { data: listing, isLoading } = useQuery(tasksQuery);

  const projectTasks = (listing?.tasks ?? []).filter((task) => (
    task.project_id === project.id && (!leadId || task.lead_id === leadId)
  ));

  return (
    <div data-slot="v1-work-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      {isLoading && !listing ? (
        <V1LoadingCard rows={3} />
      ) : (
        <V1Panel
          title={t('v1.project.tabWork')}
          description={t('v1.stub.workDesc')}
          action={<V1StatusBadge tone="info" label={t('v1.stub.connectedBadge')} />}
        >
          <div className="flex flex-wrap items-center gap-3">
            <span style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.workActiveTasks')}
            </span>
            <V1CountBadge tone="accent" value={projectTasks.length} />
          </div>
        </V1Panel>
      )}
    </div>
  );
}

export default V1WorkPage;
