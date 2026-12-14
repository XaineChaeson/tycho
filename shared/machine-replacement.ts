// Shared contract for replacing a reinstalled permanent machine and safely cleaning up stale
// registrations (projects, folder sources, unfinished tasks, placement handoffs, and retirement).
// Both `service/` and `console/` read these types so preview, confirmation, and apply stay aligned
// with v72 `machine_replacement_plan`, `task.machine_uid`, and strict `{ plan_id, idempotency_key }` apply.

export interface ReplacementDecision {
  readonly mode: 'replace' | 'retire';
  readonly old_uid: string;
  readonly target_uid: string | null;
  readonly retire_old: boolean;
  readonly project_ids: readonly string[];
  readonly source_decisions: readonly ({ project_id: string; source_id: string } &
    ({ action: 'remap'; path: string } | { action: 'remove' | 'keep' }))[];
  readonly sole_machine_decisions: readonly { project_id: string; action: 'replace' | 'keep' | 'remove' }[];
  readonly task_decisions: readonly { task_id: string; expected_revision: number; action: 'repin' | 'keep' }[];
}

export interface MachineReplacementPlan {
  readonly plan_id: string;
  readonly actor_id: string;
  readonly scope_hash: string;
  readonly decision: ReplacementDecision;
  readonly decision_hash: string;
  readonly state_fingerprint: string;
  readonly created_at: string;
  readonly expires_at: string;
}

export interface ReplacementApply {
  readonly plan_id: string;
  readonly idempotency_key: string;
}

export type ReplacementConflict =
  | 'PLAN_DECISION_MISMATCH'
  | 'PLAN_EXPIRED'
  | 'PLAN_STALE'
  | 'IDEMPOTENCY_CONFLICT';

export function isReplacementApply(value: unknown): value is ReplacementApply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return Object.keys(data).length === 2 && ['plan_id', 'idempotency_key'].every((key) =>
    Object.hasOwn(data, key) && typeof data[key] === 'string' && data[key].trim().length > 0);
}

export type MachineReplacementMode = 'replace' | 'retire';

export type MachineReplacementOutputState =
  | 'clean'
  | 'pending'
  | 'unknown_sources'
  | 'offline_unknown';

export type FolderPathCheckStatus =
  | 'verified'
  | 'missing'
  | 'unverified_offline'
  | 'check_failed'
  | 'not_checked'
  | 'kept'
  | 'removed';

export type SourceReplacementAction = 'remap' | 'keep' | 'remove';

export type SoleMachineAction = 'keep_restricted' | 'widen_all';

export interface StaleRegistrationSummary {
  uid: string;
  last_known_name: string | null;
  last_known_host: string | null;
  deleted_at: string | null;
  project_count: number;
  sole_machine_project_count: number;
  folder_source_count: number;
  default_source_count: number;
  placement_count: number;
  unfinished_task_count: number;
  desktop_client_count?: number;
}

export interface MachineReferenceSummary {
  project_count: number;
  sole_machine_project_count: number;
  folder_source_count: number;
  default_source_count: number;
  placement_count: number;
  queued_task_count: number;
  running_task_count: number;
  other_unfinished_task_count: number;
}

export interface SourceReplacementDecision {
  project_id: string;
  source_id: string;
  action: SourceReplacementAction;
  path?: string;
}

export interface SoleMachineDecision {
  project_id: string;
  action: SoleMachineAction;
}

export interface MachineReplacementConfirmations {
  confirm_l2_changes?: boolean;
  acknowledge_offline_output_risk?: boolean;
  confirm_widen_projects?: string[];
  confirm_default_changes?: string[];
  stage_machine_scope_proposals?: boolean;
  expected_plan_id?: string;
  expected_decision_hash?: string;
  expected_state_fingerprint?: string;
}

export interface MachineReplacementPreviewRequest extends MachineReplacementConfirmations {
  old_uid: string;
  mode: MachineReplacementMode;
  target_uid?: string | null;
  source_decisions?: SourceReplacementDecision[];
  sole_machine_decisions?: SoleMachineDecision[];
  project_ids?: string[];
  retire_old?: boolean;
  repin_unfinished_tasks?: boolean;
}

export type MachineReplacementApplyRequest = ReplacementApply;

export interface MachineReplacementIssue {
  code:
    | 'active_runs'
    | 'reported_runs'
    | 'reported_unknown'
    | 'pending_output'
    | 'undisposed_outputs'
    | 'unknown_output_sources'
    | 'pending_lead_stops'
    | 'placement_requires_l2'
    | 'placement_not_migrated'
    | 'machine_scope_requires_l2'
    | 'desktop_client_revoke_unavailable'
    | 'stale_desktop_client_requires_cleanup'
    | 'target_required'
    | 'target_offline'
    | 'path_missing'
    | 'path_check_failed'
    | 'sole_machine_widen_unconfirmed'
    | 'default_source_change_unconfirmed'
    | 'unfinished_task_unremapped'
    | 'unverified_task_machine_pin'
    | 'task_explicit_login_waits_reselect'
    | 'router_account_on_old_login'
    | 'offline_output_unknown'
    | 'unread_rounds'
    | 'host_machine_binding'
    | 'local_logins_not_copied'
    | 'isolation_trust_not_copied'
    | 'desktop_clients_not_copied'
    | 'skill_bindings_pruned'
    | 'kept_source_will_become_stale'
    | 'frozen_review_task';
  severity: 'blocker' | 'warning';
  message: string;
  project_id?: string;
  source_id?: string;
  task_id?: string;
}

export interface PlacementHandoffItem {
  scope_kind: 'project' | 'lead';
  project_id: string;
  project_name: string;
  lead_id: string | null;
  lead_name: string | null;
  placement_mode: 'host' | 'machine';
  local_access: 'readonly' | 'controller';
  is_sole_candidate: boolean;
  is_default_machine: boolean;
  required_action: 'agent.placement.set';
  required_risk_level: 'L2';
}

export interface MachineScopeHandoffItem {
  project_id: string;
  project_name: string;
  machines_action: 'replace' | 'remove' | 'widen_all';
  is_sole_machine: boolean;
  widens_all: boolean;
  before_machines: string[];
  after_machines: string[];
  required_action: 'project.machines.update';
  required_risk_level: 'L2';
  proposal_id: string | null;
  proposal_status: 'none' | 'pending' | 'applied' | 'rejected';
}

export interface FolderSourceImpact {
  source_id: string;
  index: number;
  is_default: boolean;
  path: string;
  action: SourceReplacementAction;
  mapped_path: string;
  path_status: FolderPathCheckStatus;
  path_error?: string;
}

export interface LeadReplacementImpact {
  lead_id: string;
  lead_name: string;
  in_placement: boolean;
  is_default_machine: boolean;
  placement_mode: 'host' | 'machine';
  local_access: 'readonly' | 'controller';
  router_account_on_old_login: boolean;
}

export interface TaskReplacementImpact {
  task_id: string;
  title: string;
  state: string;
  has_active_run: boolean;
  is_review: boolean;
  pinned_to_old_source_id: string | null;
  pinned_to_old_machine: boolean;
  has_unverified_machine_pin?: boolean;
  prefers_old_machine: boolean;
  pinned_to_old_login_executor: string | null;
  action:
    | 'blocked_active'
    | 'repin'
    | 'keep_login_wait_reselect'
    | 'frozen_review'
    | 'keep_history'
    | 'blocked_unremapped';
}

export interface ProjectReplacementImpact {
  project_id: string;
  project_name: string;
  archived: boolean;
  selected: boolean;
  in_machines_list: boolean;
  is_sole_machine: boolean;
  other_valid_machines_count: number;
  machines_action: 'replace' | 'remove' | 'keep_restricted' | 'widen_all' | 'unchanged';
  folder_sources: FolderSourceImpact[];
  placement_affected: boolean;
  placement_mode: 'host' | 'machine';
  local_access: 'readonly' | 'controller';
  old_login_refs: { id: string; name: string }[];
  router_account_on_old_login: boolean;
  lead_impacts: LeadReplacementImpact[];
  unfinished_tasks: TaskReplacementImpact[];
}

export interface MachineReplacementPreview {
  plan_id: string;
  plan_fingerprint: string;
  decision_hash: string;
  state_fingerprint: string;
  expires_at: string;
  confirmed: boolean;
  mode: MachineReplacementMode;
  retire_old: boolean;
  repin_unfinished_tasks: boolean;
  old_registration: {
    uid: string;
    kind: 'active' | 'stale';
    id: string | null;
    name: string;
    host: string | null;
    connected: boolean;
    last_seen_at: string | null;
    deleted_at: string | null;
    host_machine_bound: boolean;
    has_isolation_trust: boolean;
    desktop_client_count?: number;
    skill_binding_count: number;
    machine_logins: { id: string; executor: string; name: string }[];
    output_state: MachineReplacementOutputState;
    active_runs: number;
    reported_runs: number;
    reported_unknown: number;
    unread_runs: number;
    reserved_bytes: number;
    unknown_output_sources: number;
  };
  target_machine: {
    uid: string;
    id: string;
    name: string;
    host: string;
    connected: boolean;
    platform: string | null;
    executors: { executor: string; installed: boolean; logged_in: boolean | null }[];
  } | null;
  projects: ProjectReplacementImpact[];
  machine_scope_handoffs: MachineScopeHandoffItem[];
  placement_handoffs: PlacementHandoffItem[];
  blockers: MachineReplacementIssue[];
  warnings: MachineReplacementIssue[];
  requires_l2_confirm: boolean;
  requires_offline_output_ack: boolean;
  widen_projects: { project_id: string; project_name: string }[];
  default_source_changes: {
    project_id: string;
    project_name: string;
    source_id: string;
    next_default_label: string | null;
  }[];
  historical_summary: {
    total_runs_on_old: number;
    completed_tasks_on_old: number;
  };
  not_copied: string[];
  can_apply: boolean;
}

export interface MachineReplacementProjectResult {
  project_id: string;
  project_name: string;
  machines_updated: boolean;
  sources_updated: boolean;
  placement_updated: boolean;
  leads_updated: number;
  tasks_updated: number;
}

export interface MachineReplacementApplyResult {
  ok: true;
  idempotent_replay: boolean;
  mode: MachineReplacementMode;
  old_uid: string;
  target_uid: string | null;
  retired_old: boolean;
  revoked_desktop_clients?: number;
  cleared_router_bindings?: number;
  updated_projects: MachineReplacementProjectResult[];
  audit_seq: number | null;
  summary: string;
}

export function staleDisplayName(
  item: Pick<StaleRegistrationSummary, 'last_known_name' | 'last_known_host'>,
  fallback = 'retired-machine',
): string {
  const name = item.last_known_name?.trim() || item.last_known_host?.trim();
  return name || fallback;
}

export function folderDisplayTail(path: string): string {
  const clean = path.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!clean) return path || '/';
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join('/')}`;
}
