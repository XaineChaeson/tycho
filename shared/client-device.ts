// Shared contracts for Desktop installation identity (v72 `desktop_client` table), session binding,
// in-app local execution, and per-message / per-input verified sender origin ("本机").
// A registration is evidence about the sender. It grants no project or placement rights.

export interface DesktopClient {
  readonly install_id: string;
  readonly host_id: string;
  readonly name: string;
  readonly platform: string;
  readonly created_at: string;
  readonly last_seen_at: string | null;
  readonly execution_opt_in: boolean;
  readonly machine_uid: string | null;
  readonly node_id: string | null;
  readonly revoked_at: string | null;
}

export type VerifiedMessageOrigin =
  | {
    readonly kind: 'desktop';
    readonly verified: true;
    readonly host_id: string;
    readonly install_id: string;
    readonly machine_uid: string | null;
    readonly node_id: string | null;
  }
  | { readonly kind: 'web_browser' | 'channel'; readonly verified: true; readonly machine_uid: null };

export type ForwardedOrigin = VerifiedMessageOrigin | { readonly kind: 'mixed' | 'revoked_or_superseded' } | null;

export const DESKTOP_EXECUTION_STAGES = [
  'candidate', 'candidate_offline', 'other_host', 'ambiguous', 'invalid_node', 'pending_cli', 'unsupported',
  'checking_runtime', 'preparing_node', 'preparing_runtime', 'joining', 'linking',
  'console_only',
  'checking_deps',
  'downloading_runtime',
  'downloading_node',
  'installing_runtime',
  'awaiting_confirm',
  'connecting',
  'ready',
  'offline',
  'rejected',
  'revoked',
  'error',
] as const;

export type DesktopExecutionStage = (typeof DESKTOP_EXECUTION_STAGES)[number];

export const ORIGIN_EXECUTION_STATES = [
  'ready',
  'offline',
  'unauthorized_project',
  'console_only',
  'revoked_or_superseded',
  'unidentified_client',
] as const;

export type OriginExecutionState = (typeof ORIGIN_EXECUTION_STATES)[number];

export const VERIFIED_ORIGIN_KINDS = [
  'desktop',
  'browser',
  'im',
  'trigger',
  'internal',
  'project',
  'mixed',
  'unknown',
] as const;

export type VerifiedOriginKind = (typeof VERIFIED_ORIGIN_KINDS)[number];

export const DESKTOP_ERROR_CODES = {
  DEVICE_REVOKED: 'DEVICE_REVOKED',
  SESSION_ALREADY_BOUND: 'SESSION_ALREADY_BOUND',
  POOL_NODE_NOT_PERSONAL_DEVICE: 'POOL_NODE_NOT_PERSONAL_DEVICE',
  ORIGIN_MACHINE_NOT_AUTHORIZED: 'ORIGIN_MACHINE_NOT_AUTHORIZED',
  RATE_LIMITED: 'RATE_LIMITED',
} as const;

export type DesktopErrorCode = (typeof DESKTOP_ERROR_CODES)[keyof typeof DESKTOP_ERROR_CODES];

export const DESKTOP_ACTION_KINDS = [
  'enable_execution',
  'disable_execution',
  'runtime_bootstrap',
] as const;

export type DesktopActionKind = (typeof DESKTOP_ACTION_KINDS)[number];

// Internal server-side Desktop installation record backed by v72 `desktop_client` table.
// `secret_hash` maps to `desktop_client.public_key` and is NEVER returned by public views or `desktopStore.get()`.
export interface DesktopClientRecord {
  host_id?: string;
  install_id: string;
  secret_hash: string;
  device_label: string;
  platform: string;
  arch: string;
  app_version: string;
  // Links strictly to an existing `machine.uid` + `node_id` pair (never a second machine registry).
  machine_uid: string | null;
  node_id?: string | null;
  execution_opt_in: boolean;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

// Sanitized API/UI projection of a Desktop installation (never exposes secret_hash/public_key or tokens).
export interface DesktopClientView {
  install_id: string;
  device_label: string;
  platform: string;
  arch: string;
  app_version: string;
  execution_opt_in: boolean;
  machine_uid: string | null;
  machine_id: string | null;
  machine_connected: boolean;
  execution_state: OriginExecutionState;
  // Returned only to the native caller that supplied a one-use proof during binding.
  candidate_state?: 'online' | 'offline' | 'invalid' | 'conflict';
  project_state?: OriginExecutionState;
  project_authorized?: boolean;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
  current?: boolean;
}

// Immutable per-message / per-input snapshot captured strictly server-side at send time
// and persisted in v72 `message.origin_json` / `input.origin_json`.
export interface VerifiedOriginSnapshot {
  kind: VerifiedOriginKind;
  install_id?: string;
  device_label?: string;
  platform?: string;
  machine_uid?: string | null;
  machine_name?: string | null;
  channel: string;
  captured_at: string;
  // Set when an input was forwarded by the Lead on behalf of a verified owner message.
  via?: 'router';
}

// Live-resolved projection for UI display and Lead/Worker routing decisions.
export interface ResolvedMessageOrigin {
  kind: VerifiedOriginKind;
  channel: string;
  device_label: string | null;
  platform: string | null;
  state: OriginExecutionState;
  // Active machine name ONLY when `machine_uid` still resolves to a non-left registration.
  machine_id: string | null;
  // Never rendered as raw 26-char prose in UI; used by backend/tool verification.
  machine_uid: string | null;
  can_execute_here: boolean;
  captured_at: string;
  via?: 'router';
}

// Frozen per-input origin context handed to a Worker run inside `context.json` and `followup.md`.
export interface WorkerInputOriginContext {
  kind: VerifiedOriginKind;
  channel: string;
  device_label: string | null;
  platform: string | null;
  state: OriginExecutionState;
  origin_machine_id: string | null;
  origin_machine_uid: string | null;
  worker_machine_id: string | null;
  worker_machine_uid: string | null;
  same_machine: boolean;
  captured_at: string;
  via?: 'router';
}

// Safe status object pushed from native Rust Desktop shell to WebView (ZERO secrets or paths).
export interface DesktopBridgeState {
  stage: DesktopExecutionStage;
  bound: boolean;
  device_label?: string | null;
  platform?: string | null;
  arch?: string | null;
  app_version?: string | null;
  existing_node_detected?: boolean;
  join_code?: string | null;
  join_machine_name?: string | null;
  join_expires_at?: string | null;
  machine_id?: string | null;
  error?: string | null;
  updated_at?: string | null;
}

export interface DesktopRuntimeInfo {
  version: string;
  min_node: string;
  package: { sha256: string; bytes: number } | null;
  why?: string;
}

const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
const HEX_SECRET_RE = /^[0-9a-f]{64}$/;
const TICKET_RE = /^[0-9a-f]{64}$/;
const APP_VERSION_RE = /^[0-9A-Za-z._+-]{1,32}$/;
const PLATFORM_SET = new Set(['win32', 'darwin', 'linux', 'unknown']);
const ARCH_SET = new Set(['x64', 'arm64', 'ia32', 'unknown']);

export function isValidInstallId(value: unknown): value is string {
  return typeof value === 'string' && INSTALL_ID_RE.test(value);
}

export function isValidHexSecret(value: unknown): value is string {
  return typeof value === 'string' && HEX_SECRET_RE.test(value);
}

export function isValidHmacProof(value: unknown): value is string {
  return typeof value === 'string' && HEX_SECRET_RE.test(value);
}

export function isValidTicket(value: unknown): value is string {
  return typeof value === 'string' && TICKET_RE.test(value);
}

export function isValidAppVersion(value: unknown): value is string {
  return typeof value === 'string' && APP_VERSION_RE.test(value.trim());
}

export function normalizePlatform(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const low = value.trim().toLowerCase();
  if (low === 'windows') return 'win32';
  if (low === 'macos') return 'darwin';
  return PLATFORM_SET.has(low) ? low : 'unknown';
}

export function normalizeArch(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const low = value.trim().toLowerCase();
  if (low === 'x86_64' || low === 'amd64') return 'x64';
  if (low === 'aarch64') return 'arm64';
  return ARCH_SET.has(low) ? low : 'unknown';
}

export function sanitizeDeviceLabel(value: unknown, fallback = 'Tycho Desktop'): string {
  if (typeof value !== 'string') return fallback;
  // Strip control chars and collapse whitespace; display label is never an identity key.
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
  return clean || fallback;
}

export function parseVerifiedOriginSnapshot(raw: unknown): VerifiedOriginSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== 'string' || !(VERIFIED_ORIGIN_KINDS as readonly string[]).includes(obj.kind)) {
    return null;
  }
  if (typeof obj.channel !== 'string' || !obj.channel) return null;
  if (typeof obj.captured_at !== 'string' || !obj.captured_at) return null;
  const out: VerifiedOriginSnapshot = {
    kind: obj.kind as VerifiedOriginKind,
    channel: obj.channel,
    captured_at: obj.captured_at,
  };
  if (out.kind === 'desktop') {
    if (isValidInstallId(obj.install_id)) out.install_id = obj.install_id;
    if (typeof obj.device_label === 'string' && obj.device_label.trim()) {
      out.device_label = sanitizeDeviceLabel(obj.device_label);
    }
    if (typeof obj.platform === 'string') out.platform = normalizePlatform(obj.platform);
    out.machine_uid = typeof obj.machine_uid === 'string' && obj.machine_uid.trim() !== '' ? obj.machine_uid : null;
    out.machine_name = typeof obj.machine_name === 'string' && obj.machine_name.trim() !== '' ? obj.machine_name : null;
  }
  if (obj.via === 'router') out.via = 'router';
  return out;
}

export function isDesktopActionKind(value: unknown): value is DesktopActionKind {
  return typeof value === 'string' && (DESKTOP_ACTION_KINDS as readonly string[]).includes(value);
}

// Pure UX helper for showing a gentle non-blocking hint in the composer when the user refers
// to "本机" from a browser or console-only desktop without naming an explicit @machine target.
// Never used to infer identity or override explicit routing.
const LOCAL_DEVICE_PHRASE_RE = /(?:本机|这台电脑|这台机器|当前电脑|当前设备|我的电脑|this\s+(?:machine|computer|pc|laptop|device)|local\s+machine)/i; // i18n-ignore

export function mentionsLocalDevice(text: string): boolean {
  return LOCAL_DEVICE_PHRASE_RE.test(text);
}

export function platformDisplayName(platform: string | null | undefined): string {
  switch (platform) {
    case 'win32': return 'Windows';
    case 'darwin': return 'macOS';
    case 'linux': return 'Linux';
    default: return 'Desktop';
  }
}

// Pure formatter shared by `runner/snapshot.ts` (`followup.md`) and `service/message-origin.ts`.
export function renderWorkerInputOriginLine(ctx: WorkerInputOriginContext | undefined): string | null {
  if (!ctx) return null;
  if (ctx.kind === 'desktop') {
    const label = ctx.device_label ?? 'Tycho Desktop';
    const plat = platformDisplayName(ctx.platform);
    if (ctx.same_machine) {
      return `[来源设备：Tycho 桌面端「${label}」（${plat}），与当前 Worker 执行机（${ctx.worker_machine_id}）为同一台设备]`; // i18n-ignore
    }
    if (ctx.origin_machine_id) {
      return `[来源设备：Tycho 桌面端「${label}」（${plat}，节点 ${ctx.origin_machine_id}），注意：与当前 Worker 执行机（${ctx.worker_machine_id ?? '未知'}）不是同一台设备，勿将当前执行机当作发送端“本机”]`; // i18n-ignore
    }
    return `[来源设备：Tycho 桌面端「${label}」（${plat}，状态：${ctx.state}），注意：发送端并非当前 Worker 执行机（${ctx.worker_machine_id ?? '未知'}）]`; // i18n-ignore
  }
  if (ctx.kind === 'browser') {
    return `[来源设备：浏览器/网页端（无已验证本机绑定），注意：若补充指令提及“本机”，请勿默认当作当前 Worker 执行机（${ctx.worker_machine_id ?? '未知'}）]`; // i18n-ignore
  }
  if (ctx.kind === 'mixed') {
    return `[来源设备：混合多端回合（包含不同发送设备，无法归属为单一“本机”），注意：禁止将当前 Worker 执行机（${ctx.worker_machine_id ?? '未知'}）或首条消息设备当作默认“本机”]`; // i18n-ignore
  }
  return null;
}
