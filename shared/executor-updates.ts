// Shared types and helpers for Multi-Machine CLI Fleet Updates (version matrix,
// idle-safe remote executor CLI upgrades, and optional scheduled auto-update policy).
import {
  ALLOWED_ASSIST_ACTIONS,
  executorAuthState,
  hasReportedAuthEvidence,
  type ExecutorAssistAction,
  type ExecutorAssistTransfer,
  type ExecutorAssistance,
  type ExecutorInstallPlan,
  type ExecutorAuthEvidence,
  type NodeExecutorStatus,
} from './node-protocol.ts';
export { ALLOWED_ASSIST_ACTIONS, type ExecutorAssistAction, type ExecutorAssistTransfer, type ExecutorAssistance };
import { compareVersions, versionOf } from './version.ts';
export { compareVersions, versionOf };

export const EXECUTOR_AUTO_UPDATE_SETTING_KEY = 'executor_auto_update_policy';
export const EXECUTOR_UPDATE_HISTORY_MAX = 30;
export const EXECUTOR_UPDATE_OUTPUT_MAX_CHARS = 3072;

export interface ExecutorAutoUpdatePolicy {
  // Master switch for scheduled automatic updates (off by default).
  enabled: boolean;
  // How often to check upstream versions & run idle auto-updates (hours, clamped 1..168).
  intervalHours: number;
  // Optional daily maintenance window in host local hours (0..23).
  // When windowStartHour === windowEndHour, updates may run at any idle hour.
  windowStartHour: number;
  windowEndHour: number;
  // Per-executor opt-in map (e.g. { codex: true, claude: true, gemini: false, dsh: false }).
  executors: Record<string, boolean>;
}

export const DEFAULT_EXECUTOR_AUTO_UPDATE_POLICY: ExecutorAutoUpdatePolicy = {
  enabled: false,
  intervalHours: 24,
  windowStartHour: 2,
  windowEndHour: 6,
  executors: {},
};

export function normalizeExecutorAutoUpdatePolicy(raw: unknown): ExecutorAutoUpdatePolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_EXECUTOR_AUTO_UPDATE_POLICY, executors: {} };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const rawHours = typeof obj.intervalHours === 'number' && Number.isFinite(obj.intervalHours) ? Math.round(obj.intervalHours) : 24;
  const intervalHours = Math.max(1, Math.min(168, rawHours));
  const clampHour = (value: unknown, fallback: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const rounded = Math.floor(value);
    return ((rounded % 24) + 24) % 24;
  };
  const windowStartHour = clampHour(obj.windowStartHour, 2);
  const windowEndHour = clampHour(obj.windowEndHour, 6);
  const executors: Record<string, boolean> = {};
  if (obj.executors && typeof obj.executors === 'object' && !Array.isArray(obj.executors)) {
    for (const [key, value] of Object.entries(obj.executors as Record<string, unknown>)) {
      const k = key.trim();
      if (k !== '' && typeof value === 'boolean') executors[k] = value;
    }
  }
  return { enabled, intervalHours, windowStartHour, windowEndHour, executors };
}

export function parseExecutorAutoUpdatePolicy(raw: string | undefined | null): ExecutorAutoUpdatePolicy {
  if (!raw) return { ...DEFAULT_EXECUTOR_AUTO_UPDATE_POLICY, executors: {} };
  try {
    return normalizeExecutorAutoUpdatePolicy(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_EXECUTOR_AUTO_UPDATE_POLICY, executors: {} };
  }
}

export function inMaintenanceWindow(policy: Pick<ExecutorAutoUpdatePolicy, 'windowStartHour' | 'windowEndHour'>, date: Date = new Date()): boolean {
  const start = ((Math.floor(policy.windowStartHour) % 24) + 24) % 24;
  const end = ((Math.floor(policy.windowEndHour) % 24) + 24) % 24;
  if (start === end) return true;
  const hour = date.getHours();
  if (start < end) return hour >= start && hour < end;
  // Wraps across midnight, e.g. 23 -> 5
  return hour >= start || hour < end;
}

export type ExecutorUpdateState = 'waiting_idle' | 'updating' | 'reconciling' | 'succeeded' | 'unsupported' | 'failed';
export type ExecutorUpdateTrigger = 'manual' | 'auto';

// Heuristic for whether an installed CLI is managed by an external desktop bundle rather than
// a standard CLI package manager (used to present a neutral "manual update" cue and avoid
// failing auto-update runs; users can still configure ~/.tycho/executor-updaters.json).
export function isLikelyManualUpdate(executor: string, installedPath: string | null | undefined): boolean {
  if (executor !== 'dsh') return false;
  if (!installedPath) return true;
  const p = installedPath.replace(/\\/g, '/').toLowerCase();
  const npmLike = p.includes('/node_modules/')
    || p.includes('/appdata/roaming/npm/')
    || p.includes('/.nvm/')
    || p.includes('/fnm')
    || p.includes('/volta/')
    || p.includes('/npm-global/')
    || p.includes('/.tycho/cli/')
    || p.includes('/n/bin/')
    || p.includes('/nodenv/');
  return !npmLike;
}

export function installationsOverlap(a?: ExecutorInstallPlan, b?: ExecutorInstallPlan): boolean {
  return !a?.resources?.length || !b?.resources?.length || a.resources.some(key => b.resources!.includes(key));
}

export function readInstallPlan(raw: unknown): ExecutorInstallPlan | undefined {
  const plan = raw as Partial<ExecutorInstallPlan> | undefined;
  const hash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  if (!hash(plan?.key) || typeof plan.method !== 'string' || !/^[a-z-]{1,40}$/.test(plan.method)) return;
  const keys = plan.resources;
  if (keys !== null && (!Array.isArray(keys) || !keys.length || keys.length > 8 || !keys.every(hash))) return;
  return { key: plan.key, method: plan.method, resources: keys };
}

// A probe may explicitly clear an old label. A missing probe or a conflicting
// identity, even with a rejected login, is never consent to replace a login.
export function confirmedSignedOut(item?: ExecutorAuthEvidence & {error?:string}) {
  return item?.logged_in === false && executorAuthState(item) === 'signed_out' && !item.error &&
    (!item.auth_state || item.auth_state === 'signed_out') && !hasReportedAuthEvidence({identity:item.identity, quota:item.quota});
}

export type ExecutorRepairMode = ExecutorUpdateMode | 'check';
export type ExecutorRepairChannel = ExecutorUpdateChannel;

export interface ExecutorRepairRequest {
  machine_id: string;
  machine_uid: string;
  executor: string;
  mode: ExecutorRepairMode;
  channel?: ExecutorRepairChannel;
  before_version: string | null;
  plan_key: string | null;
  report_at?: string;
  request_id?: string;
  project_id?: string | null;
  task_id?: string | null;
  task_revision?: number | null;
  access?: 'managed' | 'local' | 'none' | null;
  scope_digest?: string | null;
  auto_recover_on_recheck?: boolean;
  blocked_epoch?: number | null;
  assist?: {
    helper_id: string;
    host_key_sha256: string;
    action: ExecutorAssistAction;
    expires_at: string;
    transfer?: ExecutorAssistTransfer;
  };
}

export interface RepairTargetView {
  machine_id: string;
  uid: string;
  executor: string;
  project: string;
  task: string;
  revision: number;
  access: 'managed' | 'local' | 'none';
  scope: string;
  blocked_epoch?: number;
}

export interface TaskRepairSuggestion {
  scope_digest?: string;
  access?: 'managed' | 'local' | 'none';
  project_id: string;
  machine_id: string;
  machine_uid: string;
  platform: string;
  connected: boolean;
  executor: string;
  action: 'install' | 'repair' | 'sign_in' | 'local_bootstrap';
  channel: 'direct' | 'assisted_ssh' | 'local_minimal_bootstrap';
  reason: string;
  plan_key: string | null;
  before_version?: string | null;
  report_at?: string | null;
  blocked_epoch?: number | null;
  probe_failure: NodeExecutorStatus['probe_failure'] | null;
  worker_issue: NodeExecutorStatus['worker_issue'] | null;
  desktop_present: boolean;
  helper_machine_id?: string;
  local_bootstrap_steps?: string[];
  login_required_after_install: boolean;
  can_auto_recover: boolean;
}

type ProbeFacts = Partial<Pick<
  NodeExecutorStatus,
  | 'executor'
  | 'installed'
  | 'version'
  | 'path'
  | 'logged_in'
  | 'worker_issue'
  | 'worker_path'
  | 'command_missing'
  | 'desktop_present'
  | 'probe_failure'
  | 'install_block'
  | 'adapter_hints'
  | 'update_supported'
  | 'update_plan'
>> & { identity?: unknown; credential?: unknown; quota?: unknown };

const ADAPTER_HINT_KEY_RE = /^[a-z0-9_]{1,48}$/;

function sanitizeAdapterHints(raw: unknown): Record<string, string | boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries: [string, string | boolean][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ADAPTER_HINT_KEY_RE.test(k)) continue;
    if (typeof v === 'boolean') entries.push([k, v]);
    else if (typeof v === 'string' && v.length <= 120 && !/[\u0000-\u001f\u007f]/.test(v)) entries.push([k, v]);
    if (entries.length >= 8) break;
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function probeEvidence(item: ProbeFacts): Partial<NodeExecutorStatus> {
  const facts: Partial<NodeExecutorStatus> = {};
  if (item.worker_path && ['inherited', 'refreshed', 'fallback', 'missing', 'unknown'].includes(item.worker_path)) {
    facts.worker_path = item.worker_path;
  }
  const hints = sanitizeAdapterHints(item.adapter_hints);
  if (hints) facts.adapter_hints = hints;
  if (!item.installed && item.worker_issue && ['runtime', 'denied', 'exit', 'gui'].includes(item.worker_issue)) {
    facts.worker_issue = item.worker_issue;
  }
  if (item.installed) return facts;
  if (item.probe_failure && ['launch', 'timeout', 'version', 'missing'].includes(item.probe_failure)) {
    facts.probe_failure = item.probe_failure;
  }
  // Preserve explicit command_missing only when corroborated as a genuine lookup miss (never timeout/launch/version).
  const lookupMiss =
    item.command_missing === true
    && (!facts.probe_failure || facts.probe_failure === 'missing')
    && !facts.worker_issue
    && item.path == null
    && item.version === null
    && item.logged_in === null
    && !item.identity
    && !item.credential
    && !item.quota;
  if (lookupMiss) {
    facts.command_missing = true;
    if (item.desktop_present === true) facts.desktop_present = true;
    if (item.install_block === 'disabled' || item.install_block === 'unsupported') {
      facts.install_block = item.install_block;
    }
  } else if (item.install_block === 'disabled' || item.install_block === 'unsupported') {
    facts.install_block = item.install_block;
  }
  return facts;
}

export function executorInstallable(item?: ProbeFacts): boolean {
  if (!item || item.installed !== false) return false;
  const ev = probeEvidence(item);
  return ev.command_missing === true
    && !item.install_block
    && item.update_supported === true
    && Boolean(item.update_plan)
    && item.update_plan?.resources === null
    && (item.update_plan.method === 'npm-tycho-local' || item.update_plan.method.endsWith('-install'));
}

export function executorRepairable(item?: ProbeFacts): boolean {
  if (!item || item.installed !== false) return false;
  const ev = probeEvidence(item);
  return ev.probe_failure === 'version'
    && ev.worker_issue === 'exit'
    && !ev.command_missing
    && item.version === null
    && item.logged_in === null
    && !item.install_block
    && item.update_supported === true
    && Boolean(item.update_plan)
    && item.update_plan?.resources === null
    && item.update_plan.method.endsWith('-repair');
}

export function resolveRepairChannel(input: {
  targetConnected: boolean;
  helper?: { id: string } | null;
}): { mode: 'direct' | 'assisted_ssh' | 'local_minimal_bootstrap'; remoteExec: boolean } {
  if (input.helper) return { mode: 'assisted_ssh', remoteExec: true };
  if (input.targetConnected) return { mode: 'direct', remoteExec: false };
  return { mode: 'local_minimal_bootstrap', remoteExec: false };
}

export interface ExecutorJobAssistMeta extends Omit<ExecutorAssistance, 'attempt'> {
  helper_machine_id: string;
}

export interface ExecutorJobRepairMeta {
  mode: ExecutorRepairMode;
  project_id: string | null;
  task_id: string | null;
  task_revision: number | null;
  explicit_task_revision?: number | null;
  report_at: string;
  access?: 'managed' | 'local' | 'none' | null;
  scope_digest?: string | null;
  auto_recover_on_recheck?: boolean;
  blocked_epoch?: number | null;
  explicit_blocked_epoch?: number | null;
  intent_digest?: string | null;
  login_required_after_install?: boolean;
}

export interface ExecutorUpdateJobView {
  mode?: ExecutorUpdateMode;
  channel?: ExecutorUpdateChannel;
  sent_status_queries?: number;
  authorized_ttl_ms?: number;
  install_project?: string;
  // Correlates a lost HTTP response. Never accepted as approval or sent to the node.
  install_request?: string;
  // Only an uninterrupted install can supply a report for the next sign-in. Null is final.
  install_report_at?: string | null;
  // Unified repair/recovery metadata and optional trusted SSH assist binding.
  repair?: ExecutorJobRepairMeta;
  assist?: ExecutorJobAssistMeta;
  // Explicit termination cause when a job ends because registration/revocation changed.
  termination_reason?: 'registration_changed' | 'revoked' | 'expired' | 'not_started' | 'assist_failed';
  machine_uid?: string;
  node_id?: string;
  plan?: ExecutorInstallPlan;
  attempt_id?: string;
  attempt?: number;
  wait_reason?: 'offline' | 'occupied' | 'unknown' | 'receipt' | 'legacy' | 'changed';
  blocker?: string;
  id: string;
  machine_id: string;
  executor: string;
  trigger: ExecutorUpdateTrigger;
  // Frozen comparator for an outdated-only request, rechecked after waiting for idle.
  target_version?: string;
  state: ExecutorUpdateState;
  method: string | null;
  before_version: string | null;
  after_version: string | null;
  updated: boolean;
  error: string | null;
  output: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface UpstreamVersionInfo {
  executor: string;
  latest: string | null;
  source: string | null;
  checked_at: string;
  error: string | null;
}

export interface ExecutorFleetStatus {
  policy: ExecutorAutoUpdatePolicy;
  upstream: Record<string, UpstreamVersionInfo>;
  jobs: ExecutorUpdateJobView[];
  active_by_key: Record<string, ExecutorUpdateJobView>;
  // Mutual-exclusion slot table keyed by `machine_uid::executor` (eliminates same-name re-registration deadlocks).
  active_by_slot?: Record<string, ExecutorUpdateJobView>;
  admission: {
    host_block: 'recovering' | 'restore_pending' | 'unavailable' | null;
    unverified_by_machine: Record<string, number>;
  };
}

// Compare an installed CLI version string against a reference version (fleet max or upstream latest).
// Returns true only when both contain valid semver and installed < reference.
export function isVersionBehind(installed: string | null | undefined, reference: string | null | undefined): boolean {
  if (!installed || !reference) return false;
  const a = versionOf(installed);
  const b = versionOf(reference);
  if (!a || !b) return false;
  return compareVersions(a, b) < 0;
}

// Pick the highest semantic version string from a list of reported CLI version strings.
export function highestSemver(versions: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const raw of versions) {
    if (!raw) continue;
    const v = versionOf(raw);
    if (!v) continue;
    if (best === null || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

export function cliReference(upstream: string | null | undefined, installed: readonly (string | null | undefined)[]) {
  const latest = upstream && versionOf(upstream);
  const best = highestSemver(installed);
  if (latest && (!best || compareVersions(latest, best) >= 0)) return { ref: latest, source: 'upstream' as const };
  return { ref: best, source: best ? 'fleet' as const : null };
}

export function jobKey(machineId: string, executor: string): string {
  return `${machineId}/${executor}`;
}

export function slotKey(machineUid: string, executor: string): string {
  return `${machineUid}::${executor}`;
}

export type ExecutorUpdateMode = 'update' | 'install' | 'repair';
export type ExecutorUpdateChannel = 'direct' | 'assisted_ssh';
export interface RecoveryIntent {
  readonly scope_digest?: string;
  readonly task_id: string;
  readonly project_id?: string;
  readonly expected_revision: number;
  readonly blocked_epoch: number;
  readonly blocked_layer: 'executor_env_error';
  readonly machine_uid: string;
  readonly node_id: string;
  readonly executor: string;
  readonly attempt_id: string;
  readonly auto_recover_on_recheck: true;
}
