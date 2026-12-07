// Batch 3 exclusive slot (`console/src/v1/project-settings/**`): mounts real ProjectSettings directly.
import { useI18n } from '@/lib/i18n';
import { ProjectSettings } from '@/pages/project-settings';
import { useV1Project } from '../project-workspace.tsx';
import { V1Empty } from '../primitives.tsx';

export default function V1ProjectSettingsPage() {
  const { project } = useV1Project();
  const { t } = useI18n();
  if (!project) {
    return <V1Empty title={t('v1.shell.projectNotFound')} />;
  }
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-5">
      <div className="mx-auto max-w-3xl">
        <ProjectSettings key={project.id} project={project} />
      </div>
    </div>
  );
}
