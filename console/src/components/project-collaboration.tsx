import { useQuery } from '@tanstack/react-query';
import { Note, Problem } from '@/components/bits';
import { ProjectKnowledge } from '@/components/project-knowledge';
import { PageLead } from '@/components/page';
import { useI18n } from '@/lib/i18n';
import { projectCollaborationQuery } from '@/lib/queries';

export function ProjectCollaboration({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { data, isPending, error } = useQuery(projectCollaborationQuery(projectId));

  if (isPending) return <Note>{t('common.loading')}</Note>;
  if (error) return <Problem role="alert">{error.message}</Problem>;

  return (
    <div className="grid grid-cols-1 gap-8">
      <PageLead className="mb-0">{t('proj.collab.lead')}</PageLead>

      <ProjectKnowledge projectId={projectId} access={data} />
    </div>
  );
}
