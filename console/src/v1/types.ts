// Wire contracts for Console v1 APIs (dispatch-diagnostics, project file-catalog, Wave 2E runtime fields).
import type {
  NodeIsolationCapabilitiesReport,
  NodeIsolationMechanism,
} from '@shared/node-protocol.ts';
import type {
  MachineNode,
  OutboxFailure,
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
  items: ProjectFileCatalogItem[];
  next_cursor: string | null;
}

export type FileCatalogApiKind = 'artifact' | 'doc' | 'upload' | 'report' | 'ephemeral' | null;
