import { routerCandidateReason } from '@shared/router-candidates.ts';
import type { Placement, Project } from './types';

export function projectRouterAccounts(project: Project, placement: Pick<Placement, 'placement_mode' | 'placement_machines'>) {
  return (project.router_candidates ?? []).map(candidate => ({ ...candidate,
    reason: routerCandidateReason(candidate, placement.placement_mode, placement.placement_machines) }));
}
