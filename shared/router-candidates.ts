import { t } from './i18n.ts';
import type { AgentPlacementMode } from './project-lead.ts';

export type InheritedRouter = { account: string; source: 'global' | 'project'; tier: string };

export interface RouterCandidate {
  id: string;
  name: string;
  executor: string;
  subscription?: boolean;
  member_ids?: string[];
  blocked_reason?: string;
  can_route: boolean;
  machine_refs: string[];
  host_allowed: boolean;
  reason: string | null;
}

export function routerCandidateReason(facts: Pick<RouterCandidate, 'can_route' | 'machine_refs' | 'host_allowed' | 'blocked_reason' | 'subscription'>,
  mode: AgentPlacementMode, refs: readonly string[]): string | null {
  if (!facts.can_route) return t('v1.agentSettings.runtimeWorkerOnly');
  if (facts.blocked_reason) return facts.blocked_reason;
  if (facts.subscription) return null;
  const reachable = mode === 'host' ? facts.host_allowed
    : !facts.machine_refs.length || facts.machine_refs.some(ref => refs.includes(ref));
  return reachable ? null : t('v1.agentSettings.runtimeOutsideScope');
}
