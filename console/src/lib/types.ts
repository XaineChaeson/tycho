import type { ProjectLeadBrief, LeadPlacementMode } from '@shared/project-lead.ts';
import type { AgentIdentity } from '@shared/agent-identity.ts';
export type { AgentIdentity, SidebarGroupsConfig } from '@shared/agent-identity.ts';
import type { LoginTelemetry } from '@shared/usage.ts';
import type { ImChannel, ImGroupTriggerMode, ImGroupBindingView as ImGroupBinding, DiscoveredImGroup } from '@shared/im.ts';
import type { AttentionOwner, DecisionMode as CanonicalDecisionMode, LeadState as CanonicalLeadState, MachineClass, MachineLifecycle, SummaryDot, TaskBucket, TaskState } from '@shared/task-semantics.ts';
import type { ComposerReferences } from '@shared/composer-references.ts';
import type { FleetMachineCounts, LogicalAccountSummary } from '@shared/logical-accounts.ts';
import type { Locale } from '@shared/i18n.ts';
import type {OutputCapacity} from '@shared/node-output.ts';
import type { ReportDescriptor } from '@shared/report.ts';
export type { ReportDescriptor } from '@shared/report.ts';
import type { RouterCallTrace, RouterStepSummary } from '@shared/trajectory.ts';
import type { InboundKind, InboundReach } from '@shared/triggers.ts';
import type { InternalEventKind } from '@shared/internal-events.ts';
import type { MachineInputs } from '@shared/machine-inputs.ts';
// What the service's /api answers hold, as far as the pages read them.
import type { Lost, RemoteLeadNotice, RouterState, Summary, LoginStatus, Wait, CredentialState, MachineEnds, MachineSourceView } from '@shared/labels.ts';
import type { DirectorySkill, IgnoredSkillEntry, SkillRegistryMap } from '@shared/skill-catalog.ts';
import type { ReviewGateInfo, ReviewOf, SameExecutor, TaskCreationIntent, VerdictRecord } from '@shared/review.ts';
import type { DispatchSlotsConfig } from '@shared/dispatch-slots.ts';
import type { AccountLoginOffer, ExecutorIdentity } from '@shared/logins.ts';
import type { ExecutorAuthState, NodeCapabilities } from '@shared/node-protocol.ts';
import type { TierFormSpec } from '@shared/tier-form.ts';
import type { ProviderDraft, ProviderForm } from '@shared/provider-form.ts';
import type { TierId, TierSource } from '@shared/tiers.ts';
import type { DiagnosticLevel, FileChange, ModelInfo, NormalizedEvent, Tier, ToolCall, ToolCategory, ToolOutput } from '@shared/adapter-types.ts';
import type { SourceView, SnapshotSource, TaskSourceView } from '@shared/sources.ts';
import type { WikiCommit, WikiGrant, WikiPage, WikiPageStatus, WikiVault } from '@shared/wiki.ts';
import type { ProjectKnowledgeAccess } from '@shared/collaboration.ts';

export type { DiagnosticLevel, FileChange, Lost, ModelInfo, NormalizedEvent, ReviewGateInfo, RouterState, Tier, ToolCall, ToolCategory, ToolOutput };

export interface WorkSummary extends Summary {
  text: string;
  leaf: boolean;
  counts: Record<string, number>;
  // When the last of an ended work ended; null while any of it goes on.
  ended_at?: string | null;
}

export type ProjectFileKind = 'upload' | 'artifact' | 'doc';
export type ProjectFileOrigin = 'owner' | 'router' | 'worker';

export interface ProjectFileSummary {
  id: string;
  project_id: string;
  name: string;
  mime: string;
  size: number;
  kind: ProjectFileKind;
  origin: ProjectFileOrigin;
  summary: string | null;
  message_id: string | null;
  created_at: string;
  updated_at: string;
  previewable: boolean;
  is_image: boolean;
  is_ephemeral: boolean;
  unavailable?: true;
}

// A materialized run artifact is reused while it remains on the same unsent message.
export type DraftAttachment = ProjectFileSummary & { catalogId?: string };

export interface Message {
  router_receipt?: import('@shared/router-model.ts').RouterModelReceipt;
  id: string;
  direction: 'in' | 'out';
  channel?: string;
  external_id: string;
  text: string;
  state: string | null;
  final?: number | null;
  // When it was said: the ledger has always sent it; the conversation now shows it.
  created_at?: string;
  // Which project's conversation, and which segment of it (docs/design/project-sessions.md §1).
  // A message waiting to be taken has no segment yet; one in the old global record has none.
  project_id?: string | null;
  lead_id?: string | null;
  segment_id?: string | null;
  basis?: string | null;
  // Confirmed turn head message id derived by the service from `message.take` (null when
  // queued, unverified, requeued, or missing legacy take metadata).
  turn_message_id?: string | null;
  attachments?: ProjectFileSummary[];
  expired_attachment_ids?: string[];
  // What the owner picked from the chat box's `/` and `@` menus (docs/design/console.md): the
  // service derives these from the ledger, so the labels here are the service's, not a client's.
  references?: ComposerReferences;
}

export interface Change {
  action: string;
  at: string;
  actor?: string;
}

// A Task as a capsule under the turn that created it.
export interface TaskCapsule {
  id: string;
  title: string;
  state: string;
}

export interface TurnChanges {
  steps?: RouterStepSummary;
  process?: import('@shared/lead-process.ts').LeadProcessSummary;
  changes: Change[];
  tasks: TaskCapsule[];
}

export interface Question {
  question: string;
  about?: string;
  options?: string[];
  recommend?: number;
}

export type DecisionMode = CanonicalDecisionMode;

export type LeadState = CanonicalLeadState;
export type { ProjectLeadBrief, LeadPlacementMode } from '@shared/project-lead.ts';
export type LeadOfflinePolicy = 'queue' | 'fallback_host';
export type LeadLocalAccess = 'readonly' | 'controller';
export type { AttentionOwner, FleetMachineCounts, LogicalAccountSummary, MachineClass, MachineLifecycle, SummaryDot, TaskBucket, TaskState };

export interface ProjectLead {
  model_view?: import('@shared/router-model.ts').RouterModelView;
  paused_at?: string | null;
  pause_epoch?: number;
  id: string;
  created_at: string;
  updated_at: string;
  project_id: string;
  name: string;
  charter: string;
  state: LeadState;
  pinned: boolean;
  dormant_after_days: number | null;
  effective_dormant_days: number;
  placement_mode: LeadPlacementMode;
  placement_machines: string[];
  offline_policy: LeadOfflinePolicy;
  local_access: LeadLocalAccess;
  default_source_id: string | null;
  default_machine_id: string | null;
  default_pool_id?: string | null;
  router_account: string | null;
  router_tier: string | null;
  grants_override: string[] | null;
  wiki_prefixes: string[];
  sort_order: number;
  last_active_at: string;
  dormant_at: string | null;
  retired_at: string | null;
  retire_reason: string | null;
  active_tasks: number;
  open_tasks?: number;
  running_tasks?: number;
  queued_tasks?: number;
  scheduled_tasks?: number;
  held_tasks?: number;
  ready_tasks?: number;
  waiting_tasks?: number;
  running_titles?: string[];
  open_decisions: number;
  pending_messages: number;
  host_machine_uid: string | null;
  busy?: string | null;
  busy_since?: string | null;
  effective_grants?: string[];
  online_machines?: string[];
  offline_reason?: string | null;
  remote_notice?: RemoteLeadNotice | null;
  remote_status_unknown?: boolean;
  error?: string | null;
}

export interface ProjectRootRuntime {
  active_tasks: number;
  running_tasks: number;
  queued_tasks: number;
  scheduled_tasks?: number;
  held_tasks?: number;
  ready_tasks: number;
  waiting_tasks: number;
  running_titles: string[];
  open_decisions: number;
  pending_messages: number;
  busy: string | null;
  busy_since: string | null;
  effective_grants: string[];
  error?: string | null;
}

export interface ApprovalAction {
  kind: 'emergent_lead_created' | 'create_lead' | 'retire_lead' | string;
  lead_id?: string;
  project_id?: string;
  name?: string;
  [key: string]: unknown;
}

export interface Approval {
  task_state?: string | null;
  id: string;
  task_id: string | null;
  task_title: string;
  // The decision's or Task's project: project banner & Decision Board read this directly.
  project_id?: string | null;
  project_name?: string | null;
  lead_id?: string | null;
  lead_name?: string | null;
  action?: ApprovalAction | null;
  // Set when this approval was opened by a decide-tier review rejection.
  review_task_id?: string | null;
  state: string;
  mode?: DecisionMode;
  default_answers?: unknown[] | null;
  auto_proceed_at?: string | null;
  auto_proceeded_at?: string | null;
  questions: Question[];
  answers: unknown[] | null;
  answered_by?: string | null;
  answered_via: string | null;
  decided_at?: string | null;
  prior_answers?: unknown[] | null;
  prior_answered_by?: string | null;
  prior_answered_via?: string | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  next_step?: string | null;
  created_at?: string;
}

export interface ExecutionModel { name: string; source: 'reported' | 'configured'; }

export interface Run {
  worker_receipt?:import('@shared/router-model.ts').RouterModelReceipt;
  model?: ExecutionModel | null;
  id: string;
  task_id: string;
  task_revision: number;
  // Internal reference and the display name captured for this round.
  login_id: string | null;
  login_name?: string | null;
  machine_id?: string | null;
  host: string;
  session_ref: string | null;
  resume_command?: string | null;
  state: string;
  exit_kind: string | null;
  executor: string | null;
  // Which group of logins placed this round (roles-and-tiers.md): prefer, spread, order,
  // pinned, same_executor. Null for a Run from before the ledger recorded it.
  placed_by?: string | null;
  receipt: Receipt | null;
  report_files?: ReportDescriptor[];
  // `quota`: on a Run the executor's quota ended, where it ran and until when that target rests.
  error: { reason?: string; message?: string; lost?: unknown; quota?: { login_id?: string; login_name?: string; account_id?: string; target_id?: string; rest_until?: string | null } } | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

export type ReportContent = { run_id: string; ref: string; name: string; text: string } & (
  { source: 'registered' | 'node' } | {
    source: 'settlement' | 'recovered';
    complete: boolean;
    bytes: number;
    original_bytes: number;
    sha256: string;
    at: string;
  }
);

export interface Artifact {
  kind: string;
  ref?: unknown;
}

export interface Receipt {
  status: string;
  summary: string;
  artifacts?: Artifact[];
  ask?: Question[];
  later?: { at: string; about?: string };
}

export interface TaskRunSpan {
  id: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  state: string;
  exit_kind: string | null;
  login_name: string | null;
  host: string;
}

export interface TaskAssignment {
  model?: ExecutionModel | null;
  login_id?: string | null;
  tier: string | null;
  tier_source?: string | null;
  login_name: string | null;
  executor: string | null;
  machine_name: string | null;
  placed_by: string | null;
  is_live: boolean;
}

export type AcceptanceHandoff = 'router_processing' | 'router_queued' | 'owner';


export interface Task extends TaskSourceView {
  id: string;
  parent_id?: string | null;
  // Null for a knowledge gate or curation Task, which belongs to no project.
  project_id?: string | null;
  lead_id?: string | null;
  lead_name?: string | null;
  title: string;
  state: string;
  reason?: string | null;
  goal?: string;
  scope?: string | null;
  acceptance?: string | null;
  revision?: number;
  // The login the Task is pinned to; null lets the service pick one of its project's.
  login_id?: string | null;
  login_name?: string | null;
  // Optional target machine pinned on the Task; null lets the service choose.
  machine_id?: string | null;
  pool_id?: string | null;
  target_labels?: string[];
  prefer_machine_id?: string | null;
  // `source`, `source_state` and `source_label` (shared/sources.ts TaskSourceView) come from the
  // service's one projection of a Task's source: what it is pinned to, how the pin stands against
  // the project's list now, and how the owner reads it. Declared there so that the service and
  // this page cannot drift apart without the compiler saying so; all null for a Task of a project
  // with no source at all.
  tier?: string | null;
  review_of_json?: string | null;
  landing_json?: string | null;
  independent_review?: boolean | 0 | 1;
  review_focus?: string | null;
  owner_accept_required?: 0 | 1;
  // What the Task prefers beyond its tier, with why (roles-and-tiers.md): the executor to try
  // first inside the slot that already won, and the retired Router login list kept for
  // display. A preference, never a pin: the tier's global order is the fallback.
  prefer?: { executor?: string; login_ids: string[]; reason: string } | null;
  wake_at?: string | null;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  summary?: WorkSummary;
  lost?: Lost | null;
  // What a Task in the queue waits for when none of its targets can take it now.
  waiting?: Wait | null;
  accept_blocked?: string | null;
  active_review?: string | null;
  review_gate?: ReviewGateInfo | null;
  acceptance_handoff?: AcceptanceHandoff | null;
  attention_owner?: AttentionOwner;
  display_bucket?: TaskBucket;
  latest_run?: Run | null;
  run_spans?: TaskRunSpan[];
  finished_at?: string | null;
  resumable?: boolean;
  thread_pinned?: boolean;
  thread_archived_at?: string | null;
  thread_lifecycle?: 'active' | 'pinned' | 'warm' | 'archived';
  assignment?: TaskAssignment | null;
}

export interface TaskInput {
  id: string;
  run_id: string | null;
  text: string;
  state: string;
  created_at: string;
  kind?: import('@shared/router-model.ts').WorkerInputKind;
  worker_model?: import('@shared/router-model.ts').RouterModel | null;
}

// A release package a Run brought back, and how the last time one was put in place ended.
export interface ReleasePackage {
  blocked_reason?: string;
  run_id: string;
  at: string;
  // The package's name on the host, not its path: what a launch names.
  file: string;
  version: string;
  bytes: number;
  sha256: string;
}

export interface ReleaseResult {
  task_release?: { run_id: string; attempt_id: string };
  at: string;
  from: string | null;
  to: string;
  // A completed health verdict; pending names checks left after the candidate started.
  verified: boolean;
  pending?: readonly string[];
  ok: boolean;
  rolled_back: boolean;
  // The version `current` named once the attempt was over: the one installed, the one
  // gone back to, or null when it could not be read.
  in_use: string | null;
  lines: string[];
}

// A release the owner asked for that no result has answered yet. Where that package sits
// on this host is deliberately not here: the page names a version and a digest, not a path.
export interface ReleaseIntent {
  at: string;
  run_id: string;
  name: string;
  version: string;
  sha256: string;
  bytes: number;
}

export interface HostReleaseInfo {
  version: string;
  tag: string;
  published_at: string | null;
  url: string | null;
  notes: string;
  asset_name: string;
  bytes: number;
  sha256: string | null;
}

export interface DesktopAssetSummary {
  name: string;
  url: string;
  bytes: number;
}

export interface DesktopReleaseSummary {
  shell_version: string;
  release_tag: string;
  release_url: string | null;
  published_at: string | null;
  assets: {
    windows_portable?: DesktopAssetSummary;
    windows_setup?: DesktopAssetSummary;
    macos_dmg?: DesktopAssetSummary;
    linux_appimage?: DesktopAssetSummary;
    linux_deb?: DesktopAssetSummary;
  };
}

export interface HostUpdateStatus {
  current_version: string;
  current_ledger: number;
  installed: boolean;
  autostart_managed: boolean;
  autostart_reason: string | null;
  update_available: boolean;
  checking: boolean;
  last_checked_at: string | null;
  check_error: string | null;
  latest: HostReleaseInfo | null;
  desktop?: DesktopReleaseSummary | null;
  upgrading: boolean;
  last_result: ReleaseResult | null;
  intent: ReleaseIntent | null;
}

export type HostUpdateApplyResult =
  | {
      started: false;
      requires_migration_confirm: true;
      version: string;
      current_ledger: number;
      target_ledger: number;
      basis: string | null;
      sha256: string;
      bytes: number;
    }
  | {
      started: boolean;
      requires_migration_confirm?: false;
      version: string;
      sha256: string;
      bytes: number;
      backup_path: string | null;
    };

// What the host holds of this Task's newest Run's artifacts, both halves: the registration
// in use, and the last taking since it that failed. A failed re-taking leaves the earlier
// registration in use.
export interface ReleaseFetch {
  run_id: string;
  registered: { at: string; files: string[] } | null;
  failed: { at: string; problem: string } | null;
}

// A round whose registered copies the host cleared after its work ended and the retention
// period passed (service/retention.ts): the page says so, and offers nothing of it.
export interface DroppedRelease {
  run_id: string;
  at: string;
}

export interface TaskReleases {
  // The version the service is running now.
  version: string;
  last: ReleaseResult | null;
  // Asked for and not yet answered; `attempting` says whether its command is still at work.
  intent: ReleaseIntent | null;
  attempting: boolean;
  host_busy?: boolean;
  fetch: ReleaseFetch | null;
  earlier_fetches?: ReleaseFetch[];
  packages: ReleasePackage[];
  // Rounds the retention rule cleared. Absent from an older service.
  dropped?: DroppedRelease[];
}

export interface TaskDiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
}

export interface TaskDiffResponse {
  source: 'git' | 'executor' | 'none';
  commit: string | null;
  base: string | null;
  branch: string | null;
  files: TaskDiffFile[];
  truncated: boolean;
  reason?: string;
}

export interface LandableInfo {
  landable: boolean;
  pr: string | null;
  commit: string | null;
  already_integrated: boolean;
  active_landing_task_id: string | null;
  active_landing_task_state?: string | null;
  active_landing_task_title?: string | null;
  reason: string | null;
}

export interface TaskAutomation {
  router_busy: boolean;
  resting_until: string | null;
  active_review_id: string | null;
  active_review_state: string | null;
}

export interface TaskPage {
  task: Task & { goal: string; revision: number; created_at: string };
  work: Task;
  children: Task[];
  runs: Run[];
  inputs: TaskInput[];
  worker_model?: import('@shared/router-model.ts').RouterModel | null;
  worker_model_version?: number;
  queued_round?: import('@shared/router-model.ts').WorkerPendingRound | null;
  approvals: Omit<Approval, 'task_title'>[];
  releases: TaskReleases;
  // Review (docs/design/roles-and-tiers.md). Absent from an older service.
  review?: TaskReview;
  // Whether this Task's delivered PR/branch can be merged into main. Absent from an older service.
  landable?: LandableInfo | null;
  // Live automation context (Router busy/resting or active review). Absent from an older service.
  automation?: TaskAutomation | null;
  // Automatic dispatch / failover metadata for the latest run. Absent from an older service.
  dispatch_info?: {
    latest_login: string | null;
    latest_machine: string | null;
    failover_note: string | null;
  };
  // The skills the Task names (knowledge §4.1), as they are now. Absent from an older service.
  skills?: { id: string; title: string | null; revision: number | null; state: 'active' | 'retired' | null }[];
  // Visual/document deliverables automatically ingested from Worker runs into project files.
  deliverables?: ProjectFileSummary[];
}

export interface TaskReview {
  // For a review: what it is bound to, and the reviewed Task as it is now.
  of: (ReviewOf & { reviewed_title: string; reviewed_state: string }) | null;
  verdict: VerdictRecord | null;
  // For any Task: the reviews bound to it.
  reviews: { id: string; title: string; state: string; reason: string | null; verdict: VerdictRecord | null }[];
  needs_review: boolean;
  // Why it cannot be accepted yet, when it waits to be accepted and cannot.
  blocked: string | null;
  // Structured review gate status. Absent from an older service.
  gate?: ReviewGateInfo | null;
  // The times a review's rejection moved it up a tier.
  escalations: { at: string; review_task_id: string; from: string; to: string; reason?: string }[];
}

export interface RunEvents {
  events: NormalizedEvent[];
  first_index?: number;
  loaded?: boolean;
  reason?: string;
}

export interface RunSnapshot {
  inputs?: unknown[];
  history?: unknown[];
  brief?: string;
  tier?: string;
  // The tier whose content this round ran on, when it is not the Task's own: an operate
  // round on a login with no operate content runs on its execute content
  // (roles-and-tiers.md). Absent otherwise, and on every round from before.
  tier_from?: string;
  // The role as it was when this round went out, and where its tier came from. Absent on a
  // round from before roles.
  role?: { name?: string };
  tier_reason?: string;
  // Where this round's code came from, as that round's own snapshot recorded it (shared/sources.ts
  // SnapshotSource) — not the source the Task is pinned to now, which may have moved since.
  // Left out for a round whose project names no source: it worked in an empty task directory
  // (runner/snapshot.ts).
  source?: SnapshotSource;
  // The field a round from before code sources recorded instead: such a round had code, sent as
  // a bundle, so it is said as a round from before code sources rather than as one that worked
  // without any.
  repo?: unknown;
  // A review that ran on an executor that wrote its product, and why (roles-and-tiers §4 ②).
  same_executor?: SameExecutor;
  // How the round was run: read-only and to which layer, or writable. Absent on a round from
  // before read-only was carried out, which ran writable.
  // What the round may still read on its machine beyond the snapshot (knowledge §4.1, §1.3).
  // Absent on a round from before that was recorded.
  machine_inputs?: MachineInputs;
}

export interface Trace {
  trigger: { label: string; message?: { text: string } | null; change?: Change | null; tool_call?: RouterCallTrace | null };
  origin_call?: RouterCallTrace | null;
  inputs: { text: string }[];
  session_ref: string | null;
  task_revision: number;
  dispatchConditions?: unknown;
  changes: Change[];
  settlement?: { at: string; task_state: string | null; exit_kind: string | null; policy?: { rule: string; reason: string } | null; delivery: 'held' | 'pending' | 'sent' | 'given_up' | 'unknown' } | null;
}

interface Dispatch {
  degraded?: boolean;
  recovering?: boolean;
  paused?: boolean | null;
}

export interface LaunchingRun {
  id: string;
  task_id: string;
  task_title?: string;
  host?: string;
  unconfirmed?: boolean;
}

export interface OrphanReport {
  machine_id: string;
  host: string;
  runs: { run_id: string; task_id: string; alive: boolean }[] | null;
  error?: string;
}

export interface Restore {
  from: string;
  backup_at: string | null;
  restored_at: string;
  held_tasks: { id: string; title: string }[];
  unverified_messages: { id: string; text: string; at: string; changes: Change[] }[];
  runs: { id: string; task_id: string; task_title: string; host: string; state: string; exit_kind: string | null }[];
  orphan_runs: OrphanReport[];
  missing_logins?: string[];
  missing_credentials?: { id: string; name: string }[];
}

export interface Backup {
  configured: boolean;
  dir?: string;
  at?: string;
  last_ok_at?: string | null;
  last_ok_incomplete?: boolean;
  last_error?: { at: string; text: string } | null;
  running?: boolean;
}

export interface WecomState {
  connected?: boolean;
  error?: string | null;
}

export interface WeixinChannelState {
  state: string;
  error?: string | null;
}

interface GatewayState {
  state: 'off' | 'connecting' | 'connected' | 'down';
  since: string | null;
  error: string | null;
}

export interface ServiceState {
  // Absent when talking to a service from before the page-refresh notice.
  version?: string;
  locale?: Locale;
  dispatch: Dispatch;
  router: RouterState;
  channels?: { wecom?: WecomState | null; weixin?: WeixinChannelState | null } | null;
  gateway?: GatewayState;
  launching_runs?: LaunchingRun[];
  outbox?: Outbox | null;
  restore?: Restore | null;
}

export interface OutboxFailure {
  channel_disabled?: 0 | 1;
  task_state?: string | null;
  project_id?: string | null;
  id: string;
  payload_json: string;
  error?: string | null;
  created_at: string;
  first_failed_at?: string | null;
  task_title?: string | null;
}

export interface Outbox {
  pending?: number;
  given_up?: number;
  failures?: OutboxFailure[];
}

import type { InboxIncident } from '@shared/inbox-incident.ts';
export type { InboxIncident } from '@shared/inbox-incident.ts';

export interface PendingDevice {
  id: string;
  entry: 'inside' | 'outside';
  device: string;
  created_at: number;
  expires_at: number;
}

export interface Overview {
  pending_devices?: PendingDevice[];
  active_breakers?: InboxIncident[];
  counts: {
    waiting: number;
    moving: number;
    ready: number;
    scheduled?: number;
    ended_7d?: number;
    ended_total?: number;
    pending_joins?: number;
    pool_outdated_nodes?: number;
    pool_unreported_nodes?: number;
    ai_decisions_7d?: number;
    ai_unreviewed?: number;
  };
  approvals: Approval[];
  recent_decisions?: Approval[];
  moving: Task[];
  scheduled?: Task[];
  recent: Task[];
  daily_ended_7d?: { day: string; count: number }[];
  held?: Task[];
  parked_waiting?: Task[];
  no_machine?: { login_id: string; login_name?: string; since: string }[];
  launching?: LaunchingRun[];
  outbox?: Outbox;
  state: ServiceState;
  restore?: Restore | null;
  backup?: Backup;
}

export interface DoctorCheck {
  id: string;
  level: 'ok' | 'warn' | 'fail';
  title: string;
  text: string;
  fix: { label: string; href: string } | null;
}

export interface Setting {
  key: string;
  group: string;
  title: string;
  help: string;
  type: string;
  unit?: 'seconds' | 'minutes' | 'hours';
  executor?: string;
  tier?: TierId;
  choices?: string[];
  empty?: string;
  // A list of logins for an item of type 'logins'; an object for 'presets'.
  default: string | number | boolean | string[] | Record<string, unknown>;
  value: string | number | boolean | string[] | Record<string, unknown>;
  restart: boolean;
  advanced?: boolean;
  visibility?: 'standard' | 'advanced' | 'internal';
  stored: boolean;
  overridden: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

type WireProposal = import('@shared/config-parity.ts').ConfigProposalRecord;
export type ConfigProposalRecord = Pick<WireProposal, 'id' | 'created_at' | 'scope' | 'project_id' | 'project_name' |
  'proposer' | 'reason' | 'status' | 'summary' | 'before_text' | 'after_text' | 'decided_at' | 'decided_by' | 'decision_note'> &
  Partial<Pick<WireProposal, 'risk_level' | 'diff' | 'rollback_mode' | 'reverted_at' | 'segment_id' | 'lead_id' | 'message_id'>>;

export interface ConfigProposalsPage {
  proposals: ConfigProposalRecord[];
  agent_auto_apply: boolean;
  has_more?: boolean;
  next_cursor?: string | null;
  total?: number;
}

export interface SettingsPage {
  settings: Setting[];
  deployment: { title: string; value: string }[];
  wecom: { secret_set: boolean };
  router: RouterState;
}

// One executor on a machine that came back by itself, as that machine's own client read it
// when it asked (nodes.md §1.2): whether its command is on that machine at all, the version
// line it printed, and whether it is signed in. `logged_in` is null when the executor has no
// such command, or that command could not be run — `error` says which, in the owner's words.
export interface MachineExecutor {
  subscription_id?: string;
  update_supported?: boolean;
  update_plan?: import('@shared/node-protocol.ts').ExecutorInstallPlan;
  executor: string;
  installed: boolean;
  version: string | null;
  logged_in: boolean | null;
  // Where the machine found its command; when it is not installed, `error` says where it looked.
  path?: string;
  error?: string;
  // This version cannot run the service's commands at all, and why (shared/node-protocol.ts).
  unusable?: string;
  // Whether the executor's read-only way started there, and how far it reaches.
  // False when this executor offers no read-only way at all: no read-only task goes to it.
  identity?: ExecutorIdentity;
  models?: { list: { id: string }[]; error?: string };
  quota?: { at: string; windows: { window: string; used: number; resets_at?: string | null }[] };
  credential?: { adopted: boolean; error?: string };
  auth_state?: ExecutorAuthState;
}

// What a machine last reported of its own executors, and when it asked them. Null on a
// machine means it has not said yet — never that nothing is installed there.
export interface MachineExecutors {
  fresh?: boolean;
  at: string;
  executors: MachineExecutor[];
}

// A machine that came back to the service by itself: which client it is, and whether it is
// here right now. `source` is the round that spawned it, null when the owner let it in by
// hand; `scope` is what its quota allows it and `ends` its endings, each its own fact
// (nodes.md §1.3) — both only on a spawned machine. `reported_runs` is what the machine
// itself last said was alive on it, and `reported_unknown` the rounds it holds whose
// processes it could not read.
export interface MachineNode {
  isolation?: import('@shared/node-protocol.ts').NodeIsolationCapabilitiesReport | null;
  isolation_trust?: import('@shared/node-protocol.ts').ParsedNodeTrustRecord | null;
  auto_update?: boolean | null;
  capabilities?: NodeCapabilities | null;
  service_manager?: import('@shared/service-manager.ts').ServiceManagerReport | null;
  bounded_output?:1|null;
  output?:{capacity:OutputCapacity;unknown_sources?:number}|null;
  node_id: string;
  platform: string | null;
  joined_at: string | null;
  last_seen_at: string | null;
  connected: boolean;
  reported_runs: number;
  reported_unknown: number;
  source: MachineSourceView | null;
  ephemeral: boolean;
  scope: { project_id: string; executors: string[] | null } | null;
  ends: MachineEnds | null;
  // What the machine said about its own executors. Null: it has not reported yet.
  executors: MachineExecutors | null;
  // Read-only metadata summary of non-mirror local skills on this node (zero body/scripts).
  local_skills?: { slug: string; name: string; description: string }[];
  skill_projection?: { linked: number; local: number } | null;
  // What version its client runs and what it is doing about being behind the host
  // (docs/design/nodes.md §1.4). Null: a client too old to report it.
  release: NodeRelease | null;
}

// A machine's own report of the version it runs, and its last move towards the host's.
export interface NodeRelease {
  version: string;
  at: string;
  upgrade: null | { state: 'waiting' | 'failed'; target: string; detail: string };
}

// A machine's own login of one executor (docs/design/accounts-machines-decoupled.md): one
// the machine says it is signed in to, or one set up here. It runs on that machine alone,
// with the tiers and limits set here. `configured` false is one the machine reports and
// nobody has given tiers yet: it takes no work until it has them. A login with no operate
// content takes operate work on its execute content (roles-and-tiers.md).
export interface LoginTierView {
  tiers: Record<string, Tier>;
  tier_sources?: Partial<Record<TierId, TierSource>>;
  tier_origins?: Partial<Record<TierId, TierId | null>>;
}

export interface MachineLogin extends LoginTierView {
  display_name?: string | null;
  account_label?: string | null;
  plan_label?: string | null;
  route_label?: string | null;
  routes?: { id: string; label?: string; source?: 'account' | 'api-key' | 'custom' }[];
  can_route: boolean;
  router_reason: string | null;
  id: string | null;
  name: string;
  kind: 'machine';
  machine: string;
  executor: string;
  signed_in: boolean | null;
  configured: boolean;
  config_version?: string;
  permission_mode: string | null;
  timeout_ms: number | null;
  max_runs: number | null;
  status: LoginStatus;
  models?: AccountModels;
  queued_tasks: number;
  // Its executor refused it under a round, and nothing since has put that right.
  refused: boolean;
  // Whether what its machine said lets it work there: false while the machine says it is
  // signed out, or has not reported this executor.
  usable_here: boolean;
}

export interface UnfinishedTaskRef {
  task_id: string;
  title: string;
  state: string;
  project_id?: string | null;
}

export type PoolProviderStatus = 'unconfigured' | 'invalid_binding' | 'unsupported_kind' | 'ready';

export interface PoolProviderCapabilities {
  wake: boolean;
  sleep: boolean;
  destroy: boolean;
  idempotentOps: boolean;
  authoritativeStatus: boolean;
}

export interface PoolProviderDiagnosticView {
  status: PoolProviderStatus;
  configured: boolean;
  supported: boolean;
  kind: string | null;
  has_secret: boolean;
  config_keys: string[];
  capabilities: PoolProviderCapabilities | null;
  reason: string | null;
}

export interface PoolComputeSummaryView {
  instances: number;
  active: number;
  parked: number;
  destroyed: number;
  unknown: number;
  needs_verification: number;
  open_operations: number;
}

export interface NodePool {
  id: string;
  name: string;
  description: string | null;
  project_ids: string[] | null;
  max_nodes: number | null;
  trust_local_executors: string[];
  tier_defaults: Record<string, Record<string, Tier>> | null;
  token_prefix: string | null;
  token_expires_at: string | null;
  has_token: boolean;
  created_at: string;
  updated_at: string;
  outdated_nodes: number;
  unreported_nodes: number;
  total_nodes: number;
  online_nodes: number;
  idle_nodes: number;
  busy_nodes: number;
  queued_tasks: number;
  provider?: PoolProviderDiagnosticView;
  compute?: PoolComputeSummaryView;
}

// A machine joined by its own client and comes back by itself (docs/design/nodes.md §1.1).
// Its name and hostname are what that client said; the note is the owner's.
export type ManagedRoute = 'available' | 'missing' | 'rejected' | 'not_installed' | 'unreported';

export interface Machine {
  last_remote_state?: import('@shared/compute-provider.ts').RemoteInstanceState | null;
  last_remote_confirmed_at?: string | null;
  managed_routes?: Record<string, ManagedRoute>;
  pool_version?: import('@shared/node-pools.ts').PoolVersionState;
  id: string;
  // This registration of the machine, never used again: what a project's choice of machines
  // names (the name can come to mean another machine).
  uid: string;
  host: string;
  note: string | null;
  pool_id?: string | null;
  machine_class?: MachineClass;
  lifecycle?: MachineLifecycle;
  labels?: string[];
  external_id?: string | null;
  transport?: 'direct' | 'ssh_bridge';
  bridge_host?: string | null;
  active_runs?: number;
  idle_since?: string | null;
  unfinished_tasks?: UnfinishedTaskRef[];
  node: MachineNode;
  logins?: MachineLogin[];
}

// A join quota a round of a task asked for (nodes.md §1.3): what the machines it lets in may
// do, how many it may let in and until when, and what became of the materials it handed.
// Null executors: whichever the project allows.
export interface Invite {
  id: string;
  created_at: string;
  project_id: string;
  task_id: string;
  executors: string[] | null;
  expires_at: string;
  max_machines: number;
  used: number;
  revoked_at: string | null;
  last_handed_at: string | null;
  last_run_id: string | null;
  material: MachineEnds['material'];
  machines: string[];
}

// A machine that ran the join command and waits for the owner to let it in (nodes.md §1.1).
// The six digits only point at the request; the secret that becomes its token stays on that
// machine, so this list holds nothing secret.
export interface PendingJoin {
  code: string;
  name: string;
  platform: string;
  hostname: string;
  created_at: string;
  expires_at: string;
}

// A project: which logins its tasks may run as — accounts and machines' own logins in one
// list, with no order of preference (each tier's global order decides that) — which machines
// its work may go to, and where its code comes from, in order (docs/design/code-sources.md).
// The counts are of its top-level work.
export type LoginMode = 'all' | 'selected';

// What deleting a project would take, as the ledger reads it (project-sessions, "项目的生命周期"):
// the rows that go and the shared rows with this project removed from their scope.
export interface DeletionCount {
  label: string;
  count: number;
  unit: string;
}

export interface ProjectDeletion {
  allowed: boolean;
  reason: string | null;
  can_force?: boolean;
  active_runs?: number;
  live_routers?: number;
  counts: DeletionCount[];
  scope_removed: DeletionCount[];
}

export interface ProjectHome {
  phase: 'owned' | 'frozen' | 'incoming' | 'unknown';
  service_id: string;
  generation: number | null;
  target_service: string | null;
}

export type Placement = Pick<ProjectLead, 'placement_mode' | 'placement_machines' | 'offline_policy' | 'local_access'>;
export interface EffectiveRuntime extends Partial<Placement> {
  model_view?: import('@shared/router-model.ts').RouterModelView;
  account_id: string | null;
  account_name: string | null;
  executor: string | null;
  tier: string | null;
  source: 'project' | 'global' | 'default';
  mode?: 'host' | 'machine' | 'queue';
  machineId?: string;
  substituted?: { configured: string; used: string; why: string } | null;
  problem?: string | null;
  cwd_mode: 'host_folder' | 'machine_folder' | 'router_empty';
  cwd_path: string | null;
  cwd_fallback_reason: 'no_source' | 'repo_source' | 'remote_machine_folder' | null;
  tool_count: number;
}

import type { InheritedRouter } from '@shared/router-candidates.ts';
export type { RouterCandidate } from '@shared/router-candidates.ts';
export type RepairInheritance = InheritedRouter & {lead_id: string | true | null; own: string | null};

export interface Project extends Partial<Placement> {
  router_inheritance?: Record<'router' | 'lead', InheritedRouter | null>;
  router_candidates?: import('@shared/router-candidates.ts').RouterCandidate[];
  home?: ProjectHome | null;
  id: string;
  name: string;
  // Optional curated visual badge (icon / emoji / 1-2 char abbr + 8-color OKLCH palette).
  identity?: AgentIdentity | null;
  // True when the service derived `identity` automatically from id + name (zero stored override).
  identity_auto?: boolean;
  // Optional single-group category for organizing projects in the sidebar and projects directory.
  category?: string | null;
  // True when pinned to the top of the project list.
  pinned?: boolean;
  // Ascending display order within its bucket; newly created projects insert at top.
  sort_order?: number;
  // Its code sources in order of preference; the first is the default (shared/sources.ts).
  // Empty is a project whose work runs in an empty task directory.
  sources: SourceView[];
  logins: string[];
  // Every login, or only the ones listed; `pool` is what it runs as now.
  login_mode: LoginMode;
  pool?: string[];
  // The machines it allows: each by its registration, with the name it goes by now.
  machines: { uid: string; name: string }[];
  // How many machines the list names that were deleted since: they match nothing, and a list
  // of only them allows no machine.
  machines_gone?: number;
  // Whether its tasks may bring in machines of their own, with one-time join materials.
  spawn_machines: boolean;
  // When the owner paused it; null while it runs. Absent from an older service.
  paused_at?: string | null;
  // When the owner archived it; null while it is in sight. Absent from an older service.
  archived_at?: string | null;
  // Whether it may be deleted, why not, and what would go with it. Absent from an older service.
  deletable?: ProjectDeletion;
  // Every work not over, counted for the archive confirmation.
  unfinished?: number;
  // What its Router may do without asking (shared/grants.ts). Absent from an older service.
  grants?: string[];
  router?: { account: string | null; account_name?: string | null; tier: string | null };
  effective_runtime?: EffectiveRuntime;
  dispatch_order?: Partial<Record<TierId, string[]>> | null;
  dispatch_slots?: DispatchSlotsConfig | null;
  effective_dispatch_order?: Record<TierId, string[]>;
  dispatch_config_version?: string;
  moving: number;
  waiting: number;
  active_leads?: number;
  leads?: ProjectLeadBrief[];
}

// Tier is re-exported from `@shared/adapter-types.ts` above.

// The models the account's executor last reported, and when that was read. `refreshing`
// is a query on its way now, which is why the list beside it may be older than this moment.
export interface AccountModels {
  list: ModelInfo[];
  at: string | null;
  refreshing: boolean;
  // Why there is no list, when the service said.
  reason?: string | null;
}

export interface Account extends LoginTierView {
  config_version?: string;
  credential: CredentialState;
  signed_in?: boolean | null;
  id: string;
  name: string;
  executor: string;
  account_label?: string | null;
  plan_label?: string | null;
  // Whether this account's executor can be the Router, which binds it by id.
  can_route: boolean;
  permission_mode: string | null;
  timeout_ms: number | null;
  max_runs: number | null;
  // The line it is, for an executor whose account is a line to a model service; its key is
  // not in it. Null for any other account; absent from an older service.
  provider?: ProviderDraft | null;
  // Absent from a service with no model catalog: the form then takes a model typed by hand.
  models?: AccountModels;
  status?: LoginStatus;
  queued_tasks: number;
}

// What the console reads of the service's logins and machines, in one answer: the two pages
// that show them (账号 and 机器) share it, so a page that has just read one has the other's
// option declarations too. The service splits the same data over `/api/accounts` and
// `/api/machines`; this is that pair, joined.
export type { LoginTelemetry } from '@shared/usage.ts';

export interface PoolLoginView extends LoginTierView {
  id: string;
  name: string;
  pool_id: string;
  pool_name: string;
  executor: string;
  project_ids: string[] | null;
  permission_mode: string | null;
  timeout_ms: number | null;
  max_runs: number | null;
  can_route: false;
  account_label: string | null;
  plan_label: string | null;
  route_label: string | null;
  identity_mixed: boolean;
  member_count: number;
  online_members: number;
  signed_in_members: number;
  status: LoginStatus;
  queued_tasks: number;
}

export interface AccountsAndMachines {
  dispatch_config_version?: string;
  accounts: Account[];
  pool_logins?: PoolLoginView[];
  logical_accounts?: LogicalAccountSummary[];
  router_subscriptions?: {id:string; name:string; executor:string; member_ids?:string[]}[];
  login_aliases?: Record<string, string>;
  login_telemetry?: Record<string, LoginTelemetry>;
  login_groups?: string[][];
  machines: Machine[];
  fleet_counts?: FleetMachineCounts;
  pools?: NodePool[];
  invites: Invite[];
  // Each tier's dispatch order as it stands now (roles-and-tiers.md): logins the owner
  // listed first, then the rest. Absent from an answer from a service before this step.
  dispatch_order?: Record<string, string[]>;
  dispatch_slots?: DispatchSlotsConfig | null;
  host_machine?: string | null;
  // The version this service runs, for what each machine says it runs (nodes.md §1.4).
  host_version?: string | null;
  // The address the owner gave as this service's own; null when none was given. What a
  // machine joins at (docs/design/nodes.md §1.1).
  public_url?: string | null;
  executors: string[];
  // By executor: the permission modes its own command takes. An executor with none of its
  // own is absent, and then an account on it has no such field.
  permission_modes: Record<string, string[]>;
  // By executor: the shape its tier's text takes, which values the form edits and the
  // strengths its command takes. An executor with none is shown as its raw text.
  tier_forms: Record<string, TierFormSpec>;
  credential_executors: string[];
  // By executor: how an account of it gets the login tycho keeps, as the executor itself
  // declares it and in the order to offer them, with whether each can be done on this host
  // now. None for an executor whose login stays on its machines.
  account_logins: Record<string, AccountLoginOffer[]>;
  // By executor: what defines a line, for one whose account is a line and its key.
  provider_forms?: Record<string, ProviderForm>;
}

export interface MachineCheck {
  machine_id?: string;
  host: string;
  reachable: boolean;
  error?: string | null;
  version?: string | null;
  logged_in?: boolean | null;
  // `ref` tiers whose file this machine does not have, where the executor would go on with
  // its own configuration and say nothing. Absent when there are none.

}

// The host's own skills directory and every binding in it (`GET /api/skills`,
// shared/skill-catalog.ts). A skill's body and frontmatter are read from the file; the binding
// is the ledger row `PUT /api/skills/registry/:slug` writes.
export interface SkillsPage {
  dir: string;
  skills: DirectorySkill[];
  ignored: IgnoredSkillEntry[];
  registry: SkillRegistryMap;
}

// A project's conversation as the page reads it (docs/design/project-sessions.md §1): its
// segments, the one in view and whether it can be written to, and how much of the old global
// record is linked to the project.
export interface Segment {
  id: string;
  seq: number;
  state: 'current' | 'closed';
  created_at: string;
  closed_at: string | null;
}

export interface Conversation {
  model_selection?: import('@shared/router-model.ts').RouterModel | null;
  home?: ProjectHome | null;
  project: { id: string; name: string; paused_at?: string | null; archived_at?: string | null };
  lead_id?: string | null;
  segments: Segment[];
  linked?:string[];
  segment: string | null;
  writable: boolean;
  messages_total?: number;
  messages_truncated?: boolean;
  contexts: { id: string; created_at: string; state: string; closed_reason: string | null; closed_at: string | null; login_id: string | null }[];
  legacy: number;
  busy: string | null;
  router_error?: string | null;
  offline_reason?: string | null;
  remote_status_unknown?: boolean;
}

// A project's trigger as the service shows it (docs/design/triggers.md §1, §7): its rule, the next
// moment in its zone and in UTC, and what it last refused.
type TriggerSchedule =
  | { kind: 'once'; at: string }
  | { kind: 'every'; every_ms: number; anchor: string }
  | { kind: 'cron'; expr: string; zone: string };

export interface Trigger extends TaskCreationIntent {
  id: string;
  project_id: string;
  lead_id?: string | null;
  name: string;
  enabled: boolean;
  source: string;
  // One of the two, by source: a time rule, or the internal event it subscribes to.
  schedule: TriggerSchedule | null;
  event: { kind: InternalEventKind; task_id: string | null } | null;
  // What sets it off, in words.
  schedule_text: string;
  instruction: string;
  missed: 'latest' | 'skip';
  expires_at: string | null;
  push_final: boolean;
  broadcast_groups?: boolean;
  broadcast_group_ids?: string[];
  revision: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  zone: string;
  next_at: string | null;
  next_local: string | null;
  ended: 'done' | 'expired' | null;
  // Why the next moment is unknown: the rule cannot be worked out any more. Null otherwise.
  next_error: string | null;
  rejected: { count: number; at: string; reason: string; text: string } | null;
  // A problem of the trigger itself, while the service says it is still there (§8).
  problem: { kind: string; since: string; text: string } | null;
}

// One accepted occurrence, and how the turn of its message went.
export interface TriggerFire {
  id: string;
  created_at: string;
  // One of the two: the rule that fired, or the inbound source that delivered the event.
  trigger_id: string | null;
  source_id: string | null;
  project_id: string;
  trigger_name: string;
  event_id: string;
  scheduled_at: string | null;
  revision: number | null;
  outcome: 'delivered' | 'merged' | 'replaced' | 'missed' | 'expired';
  merged_into: string | null;
  merged_count: number;
  // merged_count is only a lower bound: the service stopped counting at its cap.
  merged_capped: boolean;
  message_id: string | null;
  message_state: string | null;
  push_final: boolean;
  public_reply?: string;
  data: Record<string, unknown>;
}

export interface ScheduledTaskWake {
  id: string;
  title: string;
  lead_id: string | null;
  lead_name: string | null;
  wake_at: string;
  reason: string | null;
  paused: boolean;
}

export interface TriggersPage {
  triggers: Trigger[];
  leads?: { id: string; name: string; state: string }[];
  scheduled_tasks?: ScheduledTaskWake[];
  recent: TriggerFire[];
  recent_total?: number;
  // The host's zone, for a new cron rule; how close two moments of a rule may come.
  zone: string;
  min_interval_ms: number;
  groups?: BroadcastGroupChoice[];
}

// An inbound source (docs/design/triggers.md §2.2): one caller of the whole tycho, the projects
// it may deliver to, its keys as ids and retirement times, and its own entrance.
export interface InboundSource {
  result_reply?: boolean;
  id: string;
  name: string;
  kind: InboundKind;
  kind_label: string;
  project_ids: string[];
  lead_routes?: Record<string, string | null>;
  note: string;
  push_final: boolean;
  broadcast_groups?: boolean;
  broadcast_group_ids?: string[];
  enabled: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
  rejected: { count: number; at: string; reason: string; text: string } | null;
  problem: { kind: string; since: string; text: string } | null;
  path: string;
  ready: boolean;
  keys: { id: string; created_at: string; retires_at: string | null }[];
}

export interface InboundPage {
  sources: InboundSource[];
  recent: TriggerFire[];
  recent_total?: number;
  recent_counts?: Record<string, number>;
  recent_by_source?: Record<string, TriggerFire[]>;
  projects: { id: string; name: string; repos: string[]; leads?: { id: string; name: string; state: string }[] }[];
  kinds: { kind: InboundKind; label: string; about: string }[];
  // Whether the internet can reach the sources now, and the address it would (§2.2).
  reach: { reach: InboundReach; reach_text: string; public_url: string | null };
  groups?: BroadcastGroupChoice[];
}

// An inbound key as the service hands it over, once.
export interface IssuedInboundKey {
  key_id: string;
  secret: string;
  source: InboundSource;
}

export type { ImChannel, ImGroupTriggerMode, ImGroupBinding, DiscoveredImGroup };

export interface ImGroupsPage {
  bindings: ImGroupBinding[];
  discovered: DiscoveredImGroup[];
  discovered_total?: number;
  projects: { id: string; name: string }[];
}

export interface ProjectGroupsPage {
  bindings: ImGroupBinding[];
  discovered: DiscoveredImGroup[];
  discovered_total?: number;
}

export interface BroadcastGroupChoice {
  id: string;
  channel: ImChannel;
  chat_id: string;
  chat_name: string;
  project_id?: string;
  enabled: boolean;
  notify_events: boolean;
}

// One page of the Audit Feed: newest-first commits plus the cursor of the page after them.
export interface WikiCommitsPage {
  commits: WikiCommit[];
  next_cursor?: string | null;
}

export interface WikiVaultSummary extends WikiVault {
  page_count: number;
  grants: WikiGrant[];
}

export interface WikiPageDetail extends Omit<WikiPage, 'mutation_version' | 'updated_at'> {
  mutation_version: number | null;
  updated_at: string | null;
  backlinks: string[];
  vault_name: string;
}

export interface WikiSearchHit {
  vault_id: string;
  vault_name: string;
  page_id: string;
  path: string;
  title: string;
  summary: string;
  owner: string;
  scope: string;
  status: WikiPageStatus;
  commit_sha: string;
  score: number;
  coverage: number;
}

export interface WikiConsolePage {
  vaults: WikiVaultSummary[];
  projects: { id: string; name: string; identity?: AgentIdentity | null; identity_auto?: boolean }[];
  patrol?: {
    interval_ms: number;
    sync_remote: boolean;
    last_run_at?: string | null;
  };
  consolidation?: { enabled?: boolean; interval_ms: number; batch_limit: number; last_run_at: string | null };
}

export type { SkillSource, SkillSourceSyncResult, SkippedSkillItem } from '@shared/skill-sources.ts';

export type ProjectCollaborationPage = ProjectKnowledgeAccess;
