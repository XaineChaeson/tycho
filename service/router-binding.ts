// The Router's binding and its working directory, decided once, in one place that touches no
// store: which account and tier a Router runs as, and whether its project's default source is a
// folder on this machine. service/main.ts, service/session-host.ts, service/http.ts and the
// Router's read projection all read these; a chain written twice had already drifted once (a lead
// whose account fell back to the project while its tier did not), so it is written here only.
import type { Source } from '../shared/sources.ts';
import type { AgentLocalAccess, AgentOfflinePolicy, AgentPlacementMode } from '../shared/project-lead.ts';
import type { AgentPlacement } from './agent-placement.ts';

// Which level supplied the account. It is also the level the tier comes from, so the two can
// never be resolved apart.
export type RouterBindingSource = 'lead' | 'project' | 'global';

export interface RouterBindingChoice {
  account: string;
  tier: string;
  source: RouterBindingSource;
}

// The inheritance chain: a lead's own account, else the project's, else the global setting. Null
// (and undefined) fall through; an empty string does not, because "bound to nothing" is a choice
// the owners' pages let the owner make at the level they made it.
//
// The tier follows the level that supplied the account instead of being resolved on its own: a
// lead bound to its own account that names no tier inherits nothing from the project's account,
// which may be an entirely different executor. An absent tier is the empty string, the sentinel
// the callers already read as "none named".
export function resolveRouterBinding(input: {
  lead?: { router_account: string | null; router_tier: string | null } | null;
  project?: { router_account: string | null; router_tier: string | null } | null;
  globalAccount: string;
  globalTier: string;
}): RouterBindingChoice {
  const lead = input.lead ?? null;
  if (lead?.router_account != null) return { account: lead.router_account, tier: lead.router_tier ?? '', source: 'lead' };
  const project = input.project ?? null;
  if (project?.router_account != null) return { account: project.router_account, tier: project.router_tier ?? '', source: 'project' };
  return { account: input.globalAccount, tier: input.globalTier, source: 'global' };
}

// How a Router's working directory is planned. `host_folder` is the project's default source read
// where it already is; `router_empty` is the empty directory, and `reason` says which rule sent it
// there, so a page can tell the owner instead of showing a blank.
export type CwdPlanMode = 'host_folder' | 'router_empty';
export type CwdFallbackReason = 'no_source' | 'repo_source' | 'remote_machine_folder';

// Whether the project's default source (its first source) is a folder on this host, and which
// path that is. A repository would have to be cloned onto the host, which tycho does not do for a
// Router, and a folder is only usable where it lives; both read nothing rather than somewhere
// else. The caller still probes the disk before running in the folder: this decision is about
// which folder the machine uid names, not about whether it is there.
export function resolveRouterCwd(input: {
  defaultSource: Source | undefined;
  hostMachineUid: string | null;
}): { mode: CwdPlanMode; path: string | null; reason: CwdFallbackReason | null } {
  const source = input.defaultSource;
  if (source === undefined) return { mode: 'router_empty', path: null, reason: 'no_source' };
  if (source.kind === 'repo') return { mode: 'router_empty', path: null, reason: 'repo_source' };
  // A host that has not joined itself as a machine has no registration uid to compare with, so
  // every folder is another machine's.
  if (input.hostMachineUid === null || source.machine_uid !== input.hostMachineUid) {
    return { mode: 'router_empty', path: null, reason: 'remote_machine_folder' };
  }
  return { mode: 'host_folder', path: source.path, reason: null };
}

// Which level the effective runtime came from, as a page reads it: a project-level binding is the
// project's, a global one is the global setting's unless nothing is configured at all, which is
// the executor's own default. A lead's own binding lies inside the project's scope and is reported
// as the project's: the caller knows which lead it asked about.
export type EffectiveRuntimeSource = 'project' | 'global' | 'default';

export interface EffectiveRuntime {
  account_id: string | null;
  account_name: string | null;
  executor: string | null;
  tier: string | null;
  source: EffectiveRuntimeSource;
  cwd_mode: CwdPlanMode;
  cwd_path: string | null;
  cwd_fallback_reason: CwdFallbackReason | null;
  tool_count: number;
  // Where this scope's Router runs and what it may do there (v1.4.0 Wave B4, v70): the same four
  // fields the console's lead shape carries, so both orchestrators project one shape.
  placement_mode: AgentPlacementMode;
  placement_machines: string[];
  offline_policy: AgentOfflinePolicy;
  local_access: AgentLocalAccess;
}

// The one projection of a binding for a reader that holds no store: the empty-account and
// empty-tier sentinels are collapsed to null here, once, so no page has to know them. The caller
// resolves the account name and executor from its own stores, and passes null for both when the
// account is null — a name for nothing would be worse than no name.
export function effectiveRuntime(input: {
  choice: RouterBindingChoice;
  accountName: string | null;
  executor: string | null;
  toolCount: number;
  defaultSource: Source | undefined;
  hostMachineUid: string | null;
  // Already resolved through the one placement model (service/agent-placement.ts), so this file
  // adds no second reading of the same four columns.
  placement: AgentPlacement;
}): EffectiveRuntime {
  const cwd = resolveRouterCwd({ defaultSource: input.defaultSource, hostMachineUid: input.hostMachineUid });
  const source: EffectiveRuntimeSource = input.choice.source === 'global'
    ? (input.choice.account === '' ? 'default' : 'global')
    : 'project';
  return {
    account_id: input.choice.account === '' ? null : input.choice.account,
    account_name: input.accountName,
    executor: input.executor,
    tier: input.choice.tier === '' ? null : input.choice.tier,
    source,
    cwd_mode: cwd.mode,
    cwd_path: cwd.path,
    cwd_fallback_reason: cwd.reason,
    tool_count: input.toolCount,
    placement_mode: input.placement.placement_mode,
    placement_machines: input.placement.placement_machines,
    offline_policy: input.placement.offline_policy,
    local_access: input.placement.local_access,
  };
}

// What a reader needs to answer "which Router would this scope run as": the project and its lead,
// a login, the global defaults, this host's registration, the scope's default source and how many
// tools that scope sees. Each caller resolves these from its own stores — the decision stays here.
// Which account a scope binds by itself, without falling back to the global setting: what a page
// asks when it wants to know whether this project or lead names an account of its own at all (a
// rest the scope is responsible for, a host-level error that does or does not apply). Null means it
// names none, which is not the same question as which account would end up effective.
export function scopeOwnAccount(input: {
  lead?: { router_account: string | null } | null;
  project?: { router_account: string | null } | null;
}): string | null {
  return input.lead?.router_account ?? input.project?.router_account ?? null;
}

export interface EffectiveRouterPorts {
  project(projectId: string): { router_account: string | null; router_tier: string | null };
  lead(leadId: string): { router_account: string | null; router_tier: string | null } | undefined;
  login(id: string): { name: string; executor: string } | undefined;
  globalRouter(projectId: string): { account: string; tier: string };
  hostMachineUid(): string | null;
  defaultSource(projectId: string): Source | undefined;
  toolCount(projectId: string, leadId: string | null): number;
  // The scope's own placement, already resolved through the one model in `service/agent-placement.ts`.
  placement(projectId: string, leadId: string | null): AgentPlacement;
}

// The read projection a page and the Router's own read tools share: one builder, so the answer a
// page shows and the chain a launch follows cannot be two different answers.
export function createEffectiveRouterReader(
  ports: EffectiveRouterPorts,
): (projectId: string, leadId: string | null) => EffectiveRuntime {
  return (projectId, leadId) => {
    const lead = leadId === null ? undefined : ports.lead(leadId);
    const global = ports.globalRouter(projectId);
    const choice = resolveRouterBinding({
      ...(lead === undefined ? {} : { lead }),
      project: ports.project(projectId),
      globalAccount: global.account,
      globalTier: global.tier,
    });
    const held = choice.account === '' ? undefined : ports.login(choice.account);
    return effectiveRuntime({
      choice,
      accountName: held?.name ?? null,
      executor: held?.executor ?? null,
      toolCount: ports.toolCount(projectId, leadId),
      defaultSource: ports.defaultSource(projectId),
      hostMachineUid: ports.hostMachineUid(),
      placement: ports.placement(projectId, leadId),
    });
  };
}
