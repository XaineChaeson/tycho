// Shared types and helpers for Multi-Machine CLI Fleet Updates (version matrix,
// idle-safe remote executor CLI upgrades, and optional scheduled auto-update policy).
import type { ExecutorInstallPlan, NodeExecutorStatus, WorkerAssistance } from './node-protocol.ts';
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

type ProbeFacts = Partial<Pick<NodeExecutorStatus, 'executor' | 'installed' | 'version' | 'path' | 'logged_in' |
  'worker_issue' | 'worker_path' | 'chatgpt_present' | 'command_missing' | 'desktop_present' | 'probe_failure' | 'install_block' | 'update_supported' | 'update_plan'>> &
  { identity?: unknown; credential?: unknown; quota?: unknown };

export function probeEvidence(item: ProbeFacts): Partial<NodeExecutorStatus> {
  const facts: Partial<NodeExecutorStatus> = {};
  if (item.worker_path && ['inherited','refreshed','fallback','missing','unknown'].includes(item.worker_path)) facts.worker_path = item.worker_path;
  if (item.chatgpt_present === true && item.executor === 'codex') facts.chatgpt_present = true;
  if (!item.installed && item.worker_issue && ['runtime','denied','exit'].includes(item.worker_issue)) facts.worker_issue = item.worker_issue;
  if (item.installed || !item.probe_failure || !['launch','timeout','version','missing'].includes(item.probe_failure)) return facts;
  const probe_failure = item.probe_failure;
  if (probe_failure !== 'missing' || item.command_missing !== true || item.path != null || item.version !== null ||
      item.logged_in !== null || item.identity || item.credential || item.quota) return { ...facts, probe_failure };
  return { ...facts, probe_failure, command_missing: true,
    ...(item.desktop_present === true && { desktop_present: true }),
    ...(item.install_block === 'disabled' || item.install_block === 'unsupported' ? { install_block: item.install_block } : {}) };
}

export function workerInstallable(item?: ProbeFacts) {
  return !!item && item.installed === false && !!probeEvidence(item).command_missing && !item.install_block &&
    item.update_supported === true && !!item.update_plan && item.update_plan.resources === null &&
    ((item.executor === 'codex' && item.update_plan.method === 'codex-install') ||
      (item.executor === 'gemini' && item.update_plan.method === 'agy-install'));
}

export function workerRepairable(item?: ProbeFacts) {
  return !!item && item.installed === false && item.probe_failure === 'version' && item.worker_issue === 'exit' &&
    !item.command_missing && item.version === null && item.logged_in === null && !item.install_block &&
    item.update_supported === true && item.update_plan?.resources === null &&
    ((item.executor === 'codex' && item.update_plan.method === 'codex-repair') ||
      (item.executor === 'gemini' && item.update_plan.method === 'agy-repair'));
}

export interface ExecutorUpdateJobView {
  queries?: number;
  assist?: Omit<WorkerAssistance, 'attempt'> & { machine: string; uid: string };
  worker_install?: { scope?: string; access?: string; report: string; project: string | null; task: string | null; revision: number | null };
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
