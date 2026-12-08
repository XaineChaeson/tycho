import type { LeadState } from './task-semantics.ts';

export type LeadPlacementMode = 'host' | 'machine';

export interface ProjectLeadBrief {
  id: string;
  name: string;
  state: LeadState;
  placement_mode: LeadPlacementMode;
  active_tasks: number;
  // Older hosts omitted these signals from the directory.
  paused_at?: string | null;
  open_decisions?: number;
}

export function projectLeadBrief(lead: ProjectLeadBrief): ProjectLeadBrief {
  return {
    id: lead.id,
    name: lead.name,
    state: lead.state,
    placement_mode: lead.placement_mode,
    active_tasks: lead.active_tasks,
    paused_at: lead.paused_at,
    open_decisions: lead.open_decisions,
  };
}
