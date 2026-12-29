import type { Project } from '../../../contracts/api.ts'
import { WikiWorkspace } from '../wiki/WikiWorkspace.tsx'

export function WikiView({ project, compact }: { project: Project; compact?: boolean }) {
  return <WikiWorkspace project={project} compact={compact} />
}

export default WikiView
