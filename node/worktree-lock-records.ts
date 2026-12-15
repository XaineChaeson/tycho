// Pure lock/lease record parsing, liveness evaluation, timestamp/label sanitization,
// and structured diagnostic error builders for `node/worktree-lock.ts`.
import { join } from 'node:path';
import { WorkspaceError, type RepoLayout } from './workspace-continuation.ts';
import {
  classifyRemoveFailure,
  defaultProcessProbe,
  entryTypeLabel,
  lockTargetLabel,
  type FileReadObservation,
  type LockKind,
  type NonRegularEntryType,
  type ProcessProbe,
  type TargetGuardResult,
} from './exclusive-file.ts';

const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_ID_LENGTH = 128;
const MAX_TOKEN_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export type LockBlockCategory =
  | 'active_holder'
  | 'unknown_holder'
  | 'empty_lock'
  | 'corrupt_lock'
  | 'non_regular_lock'
  | 'read_error'
  | 'key_mismatch';

export type LockIdentityReason =
  | 'pid_probe_unavailable'
  | 'missing_start_identity'
  | 'process_start_unavailable';

export interface LockRecord {
  start?: string | null;
  token: string;
  pid: number;
  at: number;
}

export interface LeaseRecord {
  managed?: boolean;
  workspace_key: string;
  lease_id: string;
  owner: string | null;
  pid: number;
  pid_start: string | null;
  generation: number;
  acquired_at: number;
  expires_at: number;
}

export type LockEvaluation =
  | { kind: 'stale'; reason: 'dead-process' | 'reused-pid' }
  | { kind: 'active' }
  | { kind: 'unknown_holder'; reason: LockIdentityReason };

export type LeaseEvaluation =
  | { kind: 'stale'; reason: 'expired' | 'dead-process' | 'reused-pid' }
  | { kind: 'active' }
  | { kind: 'unknown_holder'; reason: LockIdentityReason };

export type GuardFailureResult = Exclude<
  TargetGuardResult<never>,
  { acquired: true } | { acquired: false; category: 'guard_busy' }
>;

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

function isSafeString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !CONTROL_CHAR_RE.test(value);
}

export function formatSafeTimestamp(ms: number): string {
  if (!isValidTimestamp(ms)) return '时间无效';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '时间无效' : date.toISOString();
}

export function sanitizeDiagnosticLabel(raw: string): string {
  const cleaned = raw
    .replace(/(authorization:\s*)[^\r\n]*/gi, '$1[已隐去]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._+/=-]{6,}/gi, '$1 [已隐去]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,})/g, '[已隐去]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return '未知';
  return cleaned.length > 64 ? `${cleaned.slice(0, 64)}…` : cleaned;
}

function identityReasonLabel(reason: LockIdentityReason): string {
  switch (reason) {
    case 'pid_probe_unavailable': return '无法确认该 PID 是否仍在运行（系统未返回明确存活状态）';
    case 'missing_start_identity': return '锁记录缺少进程启动时刻，无法区分原进程与重用 PID';
    case 'process_start_unavailable': return '当前无法读取该 PID 的启动时刻，无法核实是否与原进程一致';
  }
}

export function parseLock(text: string): LockRecord | null {
  let held: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    held = value as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!isSafeString(held.token, MAX_TOKEN_LENGTH)) return null;
  if (typeof held.pid !== 'number' || !Number.isSafeInteger(held.pid) || held.pid < 1) return null;
  if (!isValidTimestamp(held.at)) return null;
  if (held.start !== undefined && held.start !== null) {
    if (typeof held.start !== 'string' || held.start.length > MAX_TOKEN_LENGTH || CONTROL_CHAR_RE.test(held.start)) return null;
  }
  return { token: held.token, pid: held.pid, at: held.at, start: held.start };
}

// Legacy metadata locks without `start` are recognized as valid format, reclaimed ONLY when the
// recorded PID is confirmed dead, and NEVER reclaimed by age while the PID is alive or unverifiable.
export function evaluateLockRecord(
  held: LockRecord,
  probe: ProcessProbe = defaultProcessProbe,
): LockEvaluation {
  const alive = probe.pidAlive(held.pid);
  if (alive === false) return { kind: 'stale', reason: 'dead-process' };
  if (alive === undefined) return { kind: 'unknown_holder', reason: 'pid_probe_unavailable' };
  if (held.start === undefined || held.start === null || held.start === '') {
    return { kind: 'unknown_holder', reason: 'missing_start_identity' };
  }
  const currentStart = probe.processStart(held.pid);
  if (!currentStart) return { kind: 'unknown_holder', reason: 'process_start_unavailable' };
  return currentStart !== held.start ? { kind: 'stale', reason: 'reused-pid' } : { kind: 'active' };
}

export function parseLease(text: string): LeaseRecord | null {
  let held: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    held = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const { workspace_key: key, lease_id: leaseId, pid, expires_at: expires, acquired_at: acquired } = held;
  if (!isSafeString(key, MAX_ID_LENGTH) || !isSafeString(leaseId, MAX_ID_LENGTH)) return null;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!isValidTimestamp(expires) || !isValidTimestamp(acquired)) return null;
  // Valid historical leases omitted `managed` (`undefined`); any non-boolean value is corruption
  // and must never be silently downgraded to an unmanaged time-limited lease.
  if (held.managed !== undefined && typeof held.managed !== 'boolean') return null;
  if (held.owner !== undefined && held.owner !== null && typeof held.owner !== 'string') return null;
  if (held.pid_start !== undefined && held.pid_start !== null) {
    if (typeof held.pid_start !== 'string' || held.pid_start.length > MAX_TOKEN_LENGTH || CONTROL_CHAR_RE.test(held.pid_start)) return null;
  }
  if (held.generation !== undefined && (typeof held.generation !== 'number' || !Number.isSafeInteger(held.generation) || held.generation < 0)) {
    return null;
  }
  return {
    workspace_key: key,
    managed: held.managed === true,
    lease_id: leaseId,
    owner: typeof held.owner === 'string' ? held.owner : null,
    pid,
    pid_start: typeof held.pid_start === 'string' ? held.pid_start : null,
    generation: held.generation === undefined ? 0 : held.generation,
    acquired_at: acquired,
    expires_at: expires,
  };
}

export function evaluateLeaseRecord(
  record: LeaseRecord,
  now: number,
  probe: ProcessProbe = defaultProcessProbe,
): LeaseEvaluation {
  // Legitimate non-managed leases carry an explicit TTL contract (`expires_at`).
  if (!record.managed && record.expires_at <= now) return { kind: 'stale', reason: 'expired' };
  const alive = probe.pidAlive(record.pid);
  if (alive === false) return { kind: 'stale', reason: 'dead-process' };
  if (alive === undefined) return { kind: 'unknown_holder', reason: 'pid_probe_unavailable' };
  if (record.pid_start !== null && record.pid_start !== '') {
    const started = probe.processStart(record.pid);
    if (started !== undefined && started !== '') {
      return started !== record.pid_start ? { kind: 'stale', reason: 'reused-pid' } : { kind: 'active' };
    }
    return { kind: 'unknown_holder', reason: 'process_start_unavailable' };
  }
  return record.managed ? { kind: 'unknown_holder', reason: 'missing_start_identity' } : { kind: 'active' };
}

export function leaseStaleReason(
  record: LeaseRecord,
  now: number,
  probe: ProcessProbe = defaultProcessProbe,
): 'expired' | 'dead-process' | 'reused-pid' | null {
  const evaluated = evaluateLeaseRecord(record, now, probe);
  return evaluated.kind === 'stale' ? evaluated.reason : null;
}

export function repoLockBlockedError(
  waitMs: number,
  category: LockBlockCategory,
  extra: { pid?: number; identityReason?: LockIdentityReason; entryType?: NonRegularEntryType; bytes?: number; errno?: string | null },
): WorkspaceError {
  const seconds = Number.isFinite(waitMs) ? Math.max(0, Math.round(waitMs / 1000)) : 0;
  const label = lockTargetLabel('repo_metadata');
  let message: string;
  switch (category) {
    case 'active_holder':
      message = `${label}等了 ${seconds} 秒仍被活跃进程持有（分类 active_holder，持有者 pid ${extra.pid}）：已保留锁文件，请确认该进程状态后重试；这一轮的 workspace 没有建`;
      break;
    case 'unknown_holder':
      message = `${label}等了 ${seconds} 秒仍无法核实持有者身份（分类 unknown_holder，记录 pid ${extra.pid}，原因：${identityReasonLabel(extra.identityReason!)}）：不能确认该进程已退出或 PID 已重用，为防双重进入未删除锁文件；请在本机核实无活跃看管与 git worktree 进程后再人工处理，这一轮的 workspace 没有建`;
      break;
    case 'empty_lock':
      message = `${label}为空文件（0 字节，分类 empty_lock），等待短暂写入窗口后仍未出现完整元数据：无法核实持有者，按保护规则未自动删除；请先确认本机无活跃看管或 git worktree 进程，再人工核对并清理该空锁文件后重试，这一轮的 workspace 没有建`;
      break;
    case 'corrupt_lock':
      message = `${label}内容损坏或格式无法解析（${extra.bytes ?? 0} 字节，分类 corrupt_lock），等待短暂写入窗口后仍无法核实持有者：按保护规则未自动删除；请先确认本机无活跃看管或 git worktree 进程，再人工核对并处理该锁文件后重试，这一轮的 workspace 没有建`;
      break;
    case 'non_regular_lock':
      message = `${label}路径不是普通文件（实际为${entryTypeLabel(extra.entryType!)}，分类 non_regular_lock）：拒绝跟随或删除，请人工核查受管仓库 .git 目录后再重试；这一轮的 workspace 没有建`;
      break;
    case 'read_error': {
      const errnoText = extra.errno ? `，错误码 ${extra.errno}` : '';
      const guidance = extra.errno === 'EACCES'
        ? '请检查运行用户对该锁文件及 .git 目录的读取权限'
        : '不能推断为权限问题，请按系统错误码核查本机磁盘、挂载或目录状态';
      message = `${label}读取失败（分类 read_error${errnoText}）：无法核实持有者，未自动删除锁文件；${guidance}后重试，这一轮的 workspace 没有建`;
      break;
    }
    case 'key_mismatch':
      message = `${label}归属不匹配（分类 key_mismatch）：未自动删除锁文件，请人工核查后重试；这一轮的 workspace 没有建`;
      break;
  }
  return new WorkspaceError('WORKSPACE_LOCK_TIMEOUT', message, {
    lockKind: 'repo_metadata',
    category,
    waitMs,
    ...(extra.pid !== undefined ? { pid: extra.pid } : {}),
    ...(extra.identityReason !== undefined ? { identityReason: extra.identityReason } : {}),
    ...(extra.entryType !== undefined ? { entryType: extra.entryType } : {}),
    ...(extra.bytes !== undefined ? { bytes: extra.bytes } : {}),
    ...(extra.errno !== undefined ? { errno: extra.errno } : {}),
  });
}

export function leaseBlockedError(
  layout: RepoLayout,
  key: string,
  category: LockBlockCategory,
  extra: { held?: LeaseRecord; identityReason?: LockIdentityReason; entryType?: NonRegularEntryType; bytes?: number; errno?: string | null },
): WorkspaceError {
  const dir = join(layout.worktreesRoot, key);
  let message: string;
  switch (category) {
    case 'active_holder': {
      const held = extra.held!;
      message = `工作区 ${key} 已经有一个还在生效的执行租约（分类 active_holder，租约 ${sanitizeDiagnosticLabel(held.lease_id)}，pid ${held.pid}，到期 ${formatSafeTimestamp(held.expires_at)}）：同一个工作区不会同时开两份`;
      break;
    }
    case 'unknown_holder': {
      const held = extra.held!;
      message = `工作区 ${key} 的执行租约无法核实持有者身份（分类 unknown_holder，租约 ${sanitizeDiagnosticLabel(held.lease_id)}，pid ${held.pid}，原因：${identityReasonLabel(extra.identityReason!)}）：不能确认原进程已退出或 PID 已重用，保留现场，未自动删除租约`;
      break;
    }
    case 'empty_lock':
      message = `工作区 ${key} 的执行租约文件为空（0 字节，分类 empty_lock），等待短暂写入窗口后仍无完整元数据，无法核实持有者，保留现场；请确认无活跃看管进程后再人工核对处理`;
      break;
    case 'corrupt_lock':
      message = `工作区 ${key} 的执行租约内容损坏或格式无法解析（${extra.bytes ?? 0} 字节，分类 corrupt_lock），无法核实持有者，保留现场；请确认无活跃看管进程后再人工核对处理`;
      break;
    case 'key_mismatch':
      message = `工作区 ${key} 的执行租约归属键不匹配（分类 key_mismatch），无法核实持有者，保留现场；请人工核对 .leases 目录`;
      break;
    case 'non_regular_lock':
      message = `工作区 ${key} 的执行租约路径不是普通文件（实际为${entryTypeLabel(extra.entryType!)}，分类 non_regular_lock），拒绝跟随或删除，保留现场；请人工核查 .leases 目录`;
      break;
    case 'read_error': {
      const errnoText = extra.errno ? `，错误码 ${extra.errno}` : '';
      const guidance = extra.errno === 'EACCES'
        ? '请检查运行用户对该租约文件的读取权限'
        : '不能推断为权限问题，请按系统错误码核查本机磁盘或目录状态';
      message = `工作区 ${key} 的执行租约读取失败（分类 read_error${errnoText}），无法核实持有者，保留现场；${guidance}`;
      break;
    }
  }
  return new WorkspaceError('WORKSPACE_BUSY', message, {
    key,
    dir,
    lockKind: 'workspace_lease',
    category,
    ...(extra.held !== undefined ? { pid: extra.held.pid, leaseId: sanitizeDiagnosticLabel(extra.held.lease_id) } : {}),
    ...(extra.identityReason !== undefined ? { identityReason: extra.identityReason } : {}),
    ...(extra.entryType !== undefined ? { entryType: extra.entryType } : {}),
    ...(extra.bytes !== undefined ? { bytes: extra.bytes } : {}),
    ...(extra.errno !== undefined ? { errno: extra.errno } : {}),
  });
}

export function unverifiedObsError(
  lockKind: LockKind,
  obs: FileReadObservation,
  elapsedMs: number,
  layout: RepoLayout,
  key?: string,
): WorkspaceError {
  if (obs.kind === 'non_regular') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'non_regular_lock', { entryType: obs.entryType })
      : leaseBlockedError(layout, key!, 'non_regular_lock', { entryType: obs.entryType });
  }
  if (obs.kind === 'empty') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'empty_lock', { bytes: 0 })
      : leaseBlockedError(layout, key!, 'empty_lock', { bytes: 0 });
  }
  if (obs.kind === 'oversized') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'corrupt_lock', { bytes: obs.size })
      : leaseBlockedError(layout, key!, 'corrupt_lock', { bytes: obs.size });
  }
  if (obs.kind === 'read_error') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'read_error', { errno: obs.errno })
      : leaseBlockedError(layout, key!, 'read_error', { errno: obs.errno });
  }
  const bytes = obs.kind === 'text' ? obs.size : 0;
  return lockKind === 'repo_metadata'
    ? repoLockBlockedError(elapsedMs, 'corrupt_lock', { bytes })
    : leaseBlockedError(layout, key!, 'corrupt_lock', { bytes });
}

export function guardFailureError(
  guard: GuardFailureResult,
  lockKind: LockKind,
  elapsedMs: number,
  layout: RepoLayout,
  key?: string,
): WorkspaceError {
  if (guard.category === 'non_regular_lock') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'non_regular_lock', { entryType: guard.entryType })
      : leaseBlockedError(layout, key!, 'non_regular_lock', { entryType: guard.entryType });
  }
  if (guard.category === 'corrupt_lock') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'corrupt_lock', { bytes: 0, errno: guard.errno })
      : leaseBlockedError(layout, key!, 'corrupt_lock', { bytes: 0, errno: guard.errno });
  }
  if (guard.category === 'read_error') {
    return lockKind === 'repo_metadata'
      ? repoLockBlockedError(elapsedMs, 'read_error', { errno: guard.errno })
      : leaseBlockedError(layout, key!, 'read_error', { errno: guard.errno });
  }
  if (guard.category === 'missing_parent') {
    return classifyRemoveFailure('ENOENT', lockKind, 'guard', key);
  }
  return classifyRemoveFailure(guard.errno, lockKind, 'guard', key);
}
