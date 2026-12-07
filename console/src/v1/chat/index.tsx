// Batch 2 exclusive slot (`console/src/v1/chat/**`): mounts real live project conversation
// inside V1ProjectWorkspace without duplicating the classic top ProjectBar.
import { ProjectPage } from '@/pages/project';
import { useV1Project } from '../project-workspace.tsx';

export default function V1ProjectChatPage() {
  const { projectId } = useV1Project();
  return (
    <div data-v1-embed="project-body" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      <ProjectPage key={projectId} id={projectId} />
    </div>
  );
}
