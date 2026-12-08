// Wire contracts for Console v1 APIs (dispatch-diagnostics, project file-catalog, Wave 2E runtime fields).
import type {
  NodeIsolationCapabilitiesReport,
  NodeIsolationMechanism,
} from '@shared/node-protocol.ts';
import type {
  MachineNode,
  OutboxFailure,
  PoolComputeSummaryView,
  PoolProviderDiagnosticView,
  ProjectFileKind,
  ProjectFileOrigin,
  ProjectLead,
  ProjectLeadBrief,
} from '@/lib/types';

// Host-owned external execution isolation trust configuration (`machine.external_isolation_trust_json`),
// returned by `GET /api/machines` as `node.isolation_trust` and updated via `PUT /api/machines/:id`.
export type RealIsolationMechanism = Exclude<NodeIsolationMechanism, 'none'>;

export interface NodeIsolationTrustRecord {
  nodeId: string;
  trustedForExternalIsolation: boolean;
  allowedMechanisms: RealIsolationMechanism[];
  expectedBootId: string;
  maxProbeAgeMs?: number;
}

export interface MachineNodeWithIsolation extends MachineNode {
  isolation?: NodeIsolationCapabilitiesReport | null;
  isolation_trust?: NodeIsolationTrustRecord | null;
}

// Wave 2E-5 adds `paused_at` / `pause_epoch` to `GET /api/projects/:id/leads` views.
export interface ProjectLeadRuntime extends ProjectLead {
  paused_at?: string | null;
  pause_epoch?: number;
}

export interface ProjectLeadBriefWithSignals extends ProjectLeadBrief {
  paused_at?: string | null;
  open_decisions?: number;
}

// Wave 2E-8 real SQLite `outbox` fields included in `/api/overview` `outbox.failures`.
export interface OutboxFailureWithMeta extends OutboxFailure {
  channel?: string;
  kind?: string;
  tries?: number;
  state?: 'pending' | 'sent' | 'given_up';
}

export interface DispatchDiagnosticQuotaWindow {
  window: string;
  used: number;
  resets_at?: string | null;
  at: string;
  age_ms: number;
}

export interface DispatchDiagnosticCandidate {
  id: string;
  name: string;
  executor: string;
  slot: 'p1' | 'p2' | 'off' | null;
  matched_key: string | null;
  slot_reason: 'configured' | 'default_p2' | 'linear_order';
  eligible: boolean;
  blocked_by: string | null;
  active_runs_global: number;
  active_runs_project: number;
  max_runs: number | null;
  rest_until: string | null;
  quota_kind: string;
  peak_used_pct: number | null;
  quota_windows: DispatchDiagnosticQuotaWindow[];
  burn_pressure: number | null;
  quota_band: 'unknown' | 'near_limit' | 'fresh';
}

export interface DispatchDiagnosticPrediction {
  login_id: string;
  placed_by: string | null;
  affinity: boolean;
  prefer_executor: string | null;
  preference: 'none' | 'matched' | 'fallback';
}

export interface DispatchDiagnosticRegisteredRun {
  id: string;
  task_revision: number;
  login_id: string | null;
  machine_id: string | null;
  state: string;
}

export interface DispatchDiagnosticsResponse {
  as_of: string;
  revision: number;
  tier: string | null;
  policy_source: string | null;
  candidates: DispatchDiagnosticCandidate[];
  blocked_by: string | null;
  prediction: DispatchDiagnosticPrediction | null;
  registered_runs: DispatchDiagnosticRegisteredRun[];
}

export type FileCatalogAvailability = 'local' | 'missing' | 'not_retrieved' | 'cleared' | 'invalid';

export type FileCatalogSource = 'project_file' | 'run_artifact' | 'run_report';

export interface ProjectFileCatalogItem {
  id: string;
  source: FileCatalogSource;
  kind: ProjectFileKind | 'report';
  name: string;
  created_at: string;
  is_ephemeral: boolean;
  availability: FileCatalogAvailability;
  // Project file fields:
  file_id?: string;
  project_id?: string;
  mime?: string;
  size?: number;
  origin?: ProjectFileOrigin;
  summary?: string | null;
  message_id?: string | null;
  updated_at?: string;
  previewable?: boolean;
  is_image?: boolean;
  expires_at?: string | null;
  retention?: 'project' | 'temporary';
  raw_url?: string | null;
  preview_url?: string | null;
  // Run artifact & report fields:
  task_id?: string;
  task_title?: string;
  task_revision?: number;
  run_id?: string;
  ref?: string;
  report_url?: string | null;
}

export interface ProjectFileCatalogResponse {
  total?: number;
  counts?: Record<import('@shared/file-catalog.ts').FilesCategoryTab, number>;
  items: ProjectFileCatalogItem[];
  next_cursor: string | null;
}

export type FileCatalogApiKind = 'artifact' | 'doc' | 'upload' | 'report' | 'ephemeral' | null;

// Wave 3B compute-pool sleep/wake/reconcile wire contracts (`GET /api/pools/:id/compute`).
export type ComputeInstanceState = 'active' | 'parked' | 'destroyed' | 'unknown';
export type ComputeOperationAction = 'wake' | 'sleep' | 'destroy';
export type ComputeOperationState = 'queued' | 'pending' | 'confirmed' | 'refused' | 'cancelled' | 'unknown';
export type ParkBlockReason =
  | 'state_not_active'
  | 'active_runs'
  | 'unfinished_dependent_work'
  | 'pending_outputs'
  | 'scheduled_wake'
  | 'open_operation'
  | 'idle_too_short'
  | 'guard_facts_unavailable';

export interface ComputeOperationApiView {
  id: string;
  pool_id: string;
  resource_uid: string;
  expected_revision: number;
  action: ComputeOperationAction;
  state: ComputeOperationState;
  intent_hash: string;
  provider_op_ref: string | null;
  reason: string | null;
  next_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ComputeInstanceParkEligibility {
  eligible: boolean;
  blocks: ParkBlockReason[];
  idle_ms: number | null;
  required_idle_ms: number;
}

export interface ComputeInstanceApiView {
  pool_id: string;
  resource_uid: string;
  machine_uid: string | null;
  state: ComputeInstanceState;
  revision: number;
  last_idle_at: string | null;
  observed_at: string | null;
  needs_verification: boolean;
  verification_reason: string | null;
  provider_configured: boolean;
  open_operation: ComputeOperationApiView | null;
  park_eligibility?: ComputeInstanceParkEligibility | null;
}

export interface PoolComputeResponse {
  pool_id: string;
  provider: PoolProviderDiagnosticView;
  instances: ComputeInstanceApiView[];
  open_operations: ComputeOperationApiView[];
  operations: ComputeOperationApiView[];
}

export type { PoolComputeSummaryView, PoolProviderDiagnosticView };
