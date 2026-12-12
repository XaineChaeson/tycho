import { routerCandidateReason } from '@shared/router-candidates.ts';
import type { Placement, Project, RouterCandidate } from './types';

// Quota peers and display labels are not evidence that one login can replace another.
export function subscriptionMembers(groups: readonly {member_ids?: string[]}[]) {
  return new Set(groups.flatMap(group => group.member_ids ?? []));
}

export function projectRouterAccounts(project: Project, placement: Pick<Placement, 'placement_mode' | 'placement_machines'>,
  selected?: string | null): RouterCandidate[] {
  const candidates = project.router_candidates ?? [];
  const covered = subscriptionMembers(candidates);
  return candidates.filter(c => c.id === selected || (c.can_route && !covered.has(c.id))).map(c => ({
    ...c,
    reason: routerCandidateReason(c, placement.placement_mode, placement.placement_machines),
  }));
}
