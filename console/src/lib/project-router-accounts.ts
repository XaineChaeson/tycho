import { routerCandidateReason } from '@shared/router-candidates.ts';
import type { Placement, Project, RouterCandidate } from './types';

// Quota peers and display labels are not evidence that one login can replace another.
export function subscriptionMembers(groups: readonly {member_ids?: string[]}[]) {
  return new Set(groups.flatMap(group => group.member_ids ?? []));
}

export function routerChoices(candidates: RouterCandidate[] = [], selected?: string | null) {
  const covered = subscriptionMembers(candidates);
  return candidates.filter(c => c.id === selected || (c.can_route && !covered.has(c.id)));
}

export function projectRouterAccounts(project: Project, placement: Pick<Placement, 'placement_mode' | 'placement_machines'>,
  selected?: string | null): RouterCandidate[] {
  return routerChoices(project.router_candidates, selected).map(c => {
    const reason = routerCandidateReason(c, placement.placement_mode, placement.placement_machines);
    return c.reason === reason ? c : {...c, reason};
  });
}
