// Batch 3 exclusive slot (`console/src/v1/wiki/**`): mounts real global WikiPage
// and project-scoped ProjectCollaboration (Wiki room & context preview).
import { ProjectCollaboration } from '@/components/project-collaboration';
import { WikiPage } from '@/pages/wiki';
import { useV1Project } from '../project-workspace.tsx';

export function V1ProjectWikiRoomPage() {
  const { projectId } = useV1Project();
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-4">
      <ProjectCollaboration projectId={projectId} />
    </div>
  );
}

export default function V1WikiPage() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      <WikiPage />
    </div>
  );
}
