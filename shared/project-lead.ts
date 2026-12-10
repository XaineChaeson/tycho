import type { LeadState } from './task-semantics.ts';

// Where an agent runs, and what it may do on the machine it runs on. The Project Router and a
// Domain Lead carry the same four fields under the same names and the same legal values: the
// single-agent model has no second mode switch, and these declarations are its only vocabulary.
export type LeadPlacementMode = 'host' | 'machine';
export type AgentPlacementMode = LeadPlacementMode;
export type AgentOfflinePolicy = 'queue' | 'fallback_host';
// `readonly` is orchestration only: the agent plans and dispatches, and never writes code or runs
// commands on the machine hosting it. `controller` is the owner's explicit grant to do both in
// that machine's own working directory, while keeping every Tycho dispatch tool.
export type AgentLocalAccess = 'readonly' | 'controller';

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
