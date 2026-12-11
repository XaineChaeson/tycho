import { t } from './i18n.ts';
import type { AgentPlacementMode } from './project-lead.ts';

export interface RouterCandidate {
  id: string;
  name: string;
  executor: string;
  subscription?: boolean;
  can_route: boolean;
  machine_refs: string[];
  host_allowed: boolean;
  reason: string | null;
}

export function routerCandidateReason(facts: Pick<RouterCandidate, 'can_route' | 'machine_refs' | 'host_allowed'>,
  mode: AgentPlacementMode, refs: readonly string[]): string | null {
  if (!facts.can_route) return t('v1.agentSettings.runtimeWorkerOnly');
  const reachable = mode === 'host' ? facts.host_allowed
    : !facts.machine_refs.length || facts.machine_refs.some(ref => refs.includes(ref));
  return reachable ? null : t('v1.agentSettings.runtimeOutsideScope');
}
