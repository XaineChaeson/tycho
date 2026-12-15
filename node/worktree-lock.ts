// Worktree repository metadata lock (`tycho-worktrees.lock`) and execution lease (`.leases/<key>.json`)
// coordination built on top of `node/exclusive-file.ts`.
//
// Preserves mutual exclusion, legacy lock format compatibility, bounded transient-write waiting
// for older nodes still using `wx` writes, guarded stale-lock reclaim (`.reclaim`), and strict
// protection of empty, corrupt, unreadable, non-regular, or unknown-holder lock files.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkspaceError, type RepoLayout } from './workspace-continuation.ts';
import {
  classifyWriteFailure,
  cleanupDeadLeaseTemps,
  cleanupDeadTempFiles,
  createExclusiveFile,
  defaultExclusiveFileFs,
  defaultProcessProbe,
  entryTypeLabel,
  inspectLockFile,
  inspectLockFileForRelease,
  lockTargetLabel,
  REMOVE_RETRY_DELAYS_MS,
  removeClaimIfUnchanged,
  removeFileQuietly,
  resolveFs,
  resolveProbe,
  TRANSIENT_REMOVE_CODES,
  type ExclusiveFileFs,
  type LockKind,
  type NonRegularEntryType,
  type ProcessProbe,
} from './exclusive-file.ts';

export {
  cleanupDeadLeaseTemps,
  cleanupDeadTempFiles,
  createExclusiveFile,
  defaultExclusiveFileFs,
  defaultProcessProbe,
  inspectLockFile,
  REMOVE_RETRY_DELAYS_MS,
  removeClaimIfUnchanged,
  removeFileQuietly,
  TRANSIENT_REMOVE_CODES,
  type ExclusiveFileFs,
  type ExclusiveWriteCategory,
  type ExclusiveWriteResult,
  type ExclusiveWriteStage,
  type FileReadObservation,
  type LockKind,
  type NonRegularEntryType,
  type ProcessProbe,
} from './exclusive-file.ts';

export const LEASES_DIR_NAME = '.leases';
export const RECORD_SUFFIX = '.json';

// Legacy lock records had only a PID and a 12-command timeout (12 * 120s + 60s). New holders
// include process birth evidence so a long verification cannot be preempted by age.
export const LOCK_WAIT_MS = 5 * 60_000;
export const LOCK_STALE_MS = 12 * 120_000 + 60_000;
export const LOCK_POLL_MS = 25;
// Bounded wait for a legacy `wx` creator between `open` and `write` (or transient AV handle on Windows).
export const TRANSIENT_LOCK_WAIT_MS = 1_000;
export const LEASE_CLAIM_ATTEMPTS = 3;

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

export interface WorktreeLockOptions {
  fs?: Partial<ExclusiveFileFs>;
  probe?: Partial<ProcessProbe>;
  now?: () => number;
  waitMs?: number;
  transientWaitMs?: number;
  pollMs?: number;
  staleMs?: number;
  maxClaimAttempts?: number;
}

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
  | { kind: 'stale'; reason: 'dead-process' | 'reused-pid' | 'legacy-timeout' }
  | { kind: 'active' }
  | { kind: 'unknown_holder'; reason: LockIdentityReason };

export type LeaseEvaluation =
  | { kind: 'stale'; reason: 'expired' | 'dead-process' | 'reused-pid' }
  | { kind: 'active' }
  | { kind: 'unknown_holder'; reason: LockIdentityReason };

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
  if (typeof held.token !== 'string' || held.token === '') return null;
  if (typeof held.pid !== 'number' || !Number.isSafeInteger(held.pid) || held.pid < 1) return null;
  if (typeof held.at !== 'number' || !Number.isFinite(held.at)) return null;
  if (held.start !== undefined && held.start !== null && typeof held.start !== 'string') return null;
  return { token: held.token, pid: held.pid, at: held.at, start: held.start };
}

export function evaluateLockRecord(
  held: LockRecord,
  now: number,
  probe: ProcessProbe = defaultProcessProbe,
  staleMs: number = LOCK_STALE_MS,
): LockEvaluation {
  const alive = probe.pidAlive(held.pid);
  if (alive === false) return { kind: 'stale', reason: 'dead-process' };
  if (alive === undefined) return { kind: 'unknown_holder', reason: 'pid_probe_unavailable' };
  if (held.start === undefined) {
    return now - held.at >= staleMs ? { kind: 'stale', reason: 'legacy-timeout' } : { kind: 'active' };
  }
  if (held.start === null || held.start === '') {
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
  if (typeof key !== 'string' || key === '' || typeof leaseId !== 'string' || leaseId === '') return null;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (typeof expires !== 'number' || !Number.isFinite(expires) || typeof acquired !== 'number' || !Number.isFinite(acquired)) return null;
  return {
    workspace_key: key,
    managed: held.managed === true,
    lease_id: leaseId,
    owner: typeof held.owner === 'string' ? held.owner : null,
    pid,
    pid_start: typeof held.pid_start === 'string' ? held.pid_start : null,
    generation: Number.isSafeInteger(held.generation) ? (held.generation as number) : 0,
    acquired_at: acquired,
    expires_at: expires,
  };
}

export function readLeaseFile(path: string, fsOps: ExclusiveFileFs = defaultExclusiveFileFs): LeaseRecord | null {
  const obs = inspectLockFile(path, fsOps);
  return obs.kind === 'text' ? parseLease(obs.text) : null;
}

export function evaluateLeaseRecord(
  record: LeaseRecord,
  now: number,
  probe: ProcessProbe = defaultProcessProbe,
): LeaseEvaluation {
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

function repoLockBlockedError(
  waitMs: number,
  category: LockBlockCategory,
  extra: { pid?: number; identityReason?: LockIdentityReason; entryType?: NonRegularEntryType; bytes?: number; errno?: string | null },
): WorkspaceError {
  const seconds = Math.max(0, Math.round(waitMs / 1000));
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

function leaseBlockedError(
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
      message = `工作区 ${key} 已经有一个还在生效的执行租约（分类 active_holder，租约 ${held.lease_id}，pid ${held.pid}，到期 ${new Date(held.expires_at).toISOString()}）：同一个工作区不会同时开两份`;
      break;
    }
    case 'unknown_holder': {
      const held = extra.held!;
      message = `工作区 ${key} 的执行租约无法核实持有者身份（分类 unknown_holder，租约 ${held.lease_id}，pid ${held.pid}，原因：${identityReasonLabel(extra.identityReason!)}）：不能确认原进程已退出或 PID 已重用，保留现场，未自动删除租约`;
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
    ...(extra.held !== undefined ? { pid: extra.held.pid, leaseId: extra.held.lease_id } : {}),
    ...(extra.identityReason !== undefined ? { identityReason: extra.identityReason } : {}),
    ...(extra.entryType !== undefined ? { entryType: extra.entryType } : {}),
    ...(extra.bytes !== undefined ? { bytes: extra.bytes } : {}),
    ...(extra.errno !== undefined ? { errno: extra.errno } : {}),
  });
}

type ReclaimResult =
  | { kind: 'claimed' }
  | { kind: 'retry' }
  | {
    kind: 'contended';
    category: 'active_holder' | 'unknown_holder' | 'empty_lock' | 'corrupt_lock' | 'non_regular_lock' | 'read_error';
    pid?: number;
    identityReason?: LockIdentityReason;
    entryType?: NonRegularEntryType;
    bytes?: number;
    errno?: string | null;
  };

// Serializes stale-lock takeover through `<target>.reclaim` so one contender cannot unlink another
// contender's newly published lock.
async function reclaimStaleAndClaim(input: {
  targetPath: string;
  staleText: string;
  replacementBody: string;
  lockKind: LockKind;
  key?: string;
  fsOps: ExclusiveFileFs;
  probe: ProcessProbe;
  now: () => number;
  staleMs: number;
}): Promise<ReclaimResult> {
  const { targetPath, staleText, replacementBody, lockKind, key, fsOps, probe, now, staleMs } = input;
  const reclaimPath = `${targetPath}.reclaim`;
  cleanupDeadTempFiles(reclaimPath, probe, fsOps);
  const reclaimToken = `${process.pid}:${now()}:${randomUUID()}`;
  const reclaimStart = probe.processStart(process.pid) ?? null;
  const reclaimBody = `${JSON.stringify({ token: reclaimToken, pid: process.pid, start: reclaimStart, at: now() })}\n`;

  const guard = await createExclusiveFile(reclaimPath, reclaimBody, { lockKind, key, fs: fsOps });
  if (!guard.created) {
    const existing = inspectLockFile(reclaimPath, fsOps);
    if (existing.kind === 'missing') return { kind: 'retry' };
    if (existing.kind === 'non_regular') return { kind: 'contended', category: 'non_regular_lock', entryType: existing.entryType };
    if (existing.kind === 'oversized') return { kind: 'contended', category: 'corrupt_lock', bytes: existing.size };
    if (existing.kind === 'empty') return { kind: 'contended', category: 'empty_lock', bytes: 0 };
    if (existing.kind === 'read_error') return { kind: 'contended', category: 'read_error', errno: existing.errno };
    const held = parseLock(existing.text);
    if (!held) return { kind: 'contended', category: 'corrupt_lock', bytes: existing.size };
    const status = evaluateLockRecord(held, now(), probe, staleMs);
    if (status.kind === 'stale') {
      await removeClaimIfUnchanged(reclaimPath, existing.text, fsOps);
      return { kind: 'retry' };
    }
    return status.kind === 'active'
      ? { kind: 'contended', category: 'active_holder', pid: held.pid }
      : { kind: 'contended', category: 'unknown_holder', pid: held.pid, identityReason: status.reason };
  }

  try {
    const current = inspectLockFile(targetPath, fsOps);
    if (current.kind === 'text' && current.text === staleText) {
      if (!(await removeFileQuietly(targetPath, fsOps))) return { kind: 'retry' };
    } else if (current.kind !== 'missing') {
      return { kind: 'retry' };
    }
    const published = await createExclusiveFile(targetPath, replacementBody, { lockKind, key, fs: fsOps });
    return published.created ? { kind: 'claimed' } : { kind: 'retry' };
  } finally {
    const held = await inspectLockFileForRelease(reclaimPath, fsOps);
    if (held.kind === 'text' && parseLock(held.text)?.token === reclaimToken) {
      await removeFileQuietly(reclaimPath, fsOps);
    }
  }
}

export async function withRepoLock<T>(
  layout: RepoLayout,
  work: () => Promise<T>,
  options: WorktreeLockOptions = {},
): Promise<T> {
  const fsOps = resolveFs(options.fs);
  const probe = resolveProbe(options.probe);
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const transientWaitMs = options.transientWaitMs ?? TRANSIENT_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;

  const lockPath = layout.lockPath;
  const token = `${process.pid}:${now()}:${randomUUID()}`;
  const started = now();
  const start = probe.processStart(process.pid) ?? null;
  let transientStartedAt: number | null = null;
  let reclaimTransientStartedAt: number | null = null;
  let acquired = false;

  cleanupDeadTempFiles(lockPath, probe, fsOps);

  for (;;) {
    const body = `${JSON.stringify({ token, pid: process.pid, start, at: now() })}\n`;
    const attempt = await createExclusiveFile(lockPath, body, { lockKind: 'repo_metadata', fs: fsOps });
    if (attempt.created) {
      const readBack = inspectLockFile(lockPath, fsOps);
      if (readBack.kind === 'text' && parseLock(readBack.text)?.token === token) {
        acquired = true;
        break;
      }
      await sleep(pollMs);
      continue;
    }

    const currentNow = now();
    const obs = inspectLockFile(lockPath, fsOps);
    if (obs.kind === 'missing') {
      transientStartedAt = null;
      reclaimTransientStartedAt = null;
      continue;
    }
    if (obs.kind === 'non_regular') {
      throw repoLockBlockedError(currentNow - started, 'non_regular_lock', { entryType: obs.entryType });
    }
    if (obs.kind === 'oversized') {
      throw repoLockBlockedError(currentNow - started, 'corrupt_lock', { bytes: obs.size });
    }

    const parsed = obs.kind === 'text' ? parseLock(obs.text) : null;
    if (obs.kind === 'empty' || obs.kind === 'read_error' || (obs.kind === 'text' && parsed === null)) {
      reclaimTransientStartedAt = null;
      if (transientStartedAt === null) transientStartedAt = currentNow;
      const totalElapsed = currentNow - started;
      if (currentNow - transientStartedAt >= transientWaitMs || totalElapsed >= waitMs) {
        if (obs.kind === 'empty') throw repoLockBlockedError(totalElapsed, 'empty_lock', { bytes: 0 });
        if (obs.kind === 'read_error') throw repoLockBlockedError(totalElapsed, 'read_error', { errno: obs.errno });
        throw repoLockBlockedError(totalElapsed, 'corrupt_lock', { bytes: obs.size });
      }
      await sleep(pollMs);
      continue;
    }

    transientStartedAt = null;
    const held = parsed!;
    const evaluated = evaluateLockRecord(held, currentNow, probe, staleMs);
    if (evaluated.kind === 'stale') {
      const freshBody = `${JSON.stringify({ token, pid: process.pid, start, at: now() })}\n`;
      const reclaimed = await reclaimStaleAndClaim({
        targetPath: lockPath,
        staleText: (obs as { kind: 'text'; text: string }).text,
        replacementBody: freshBody,
        lockKind: 'repo_metadata',
        fsOps,
        probe,
        now,
        staleMs,
      });
      if (reclaimed.kind === 'claimed') {
        const readBack = inspectLockFile(lockPath, fsOps);
        if (readBack.kind === 'text' && parseLock(readBack.text)?.token === token) {
          acquired = true;
          break;
        }
      }
      if (reclaimed.kind === 'contended') {
        if (reclaimed.category === 'non_regular_lock') {
          throw repoLockBlockedError(now() - started, 'non_regular_lock', { entryType: reclaimed.entryType });
        }
        const elapsed = now() - started;
        if (reclaimed.category === 'empty_lock' || reclaimed.category === 'corrupt_lock' || reclaimed.category === 'read_error') {
          if (reclaimTransientStartedAt === null) reclaimTransientStartedAt = currentNow;
          if (now() - reclaimTransientStartedAt >= transientWaitMs || elapsed >= waitMs) {
            throw repoLockBlockedError(elapsed, reclaimed.category, { bytes: reclaimed.bytes, errno: reclaimed.errno });
          }
        } else {
          reclaimTransientStartedAt = null;
          if (elapsed >= waitMs) {
            throw repoLockBlockedError(elapsed, reclaimed.category, { pid: reclaimed.pid, identityReason: reclaimed.identityReason });
          }
        }
        await sleep(pollMs);
      } else {
        reclaimTransientStartedAt = null;
      }
      continue;
    }

    reclaimTransientStartedAt = null;

    if (currentNow - started >= waitMs) {
      throw repoLockBlockedError(
        currentNow - started,
        evaluated.kind === 'active' ? 'active_holder' : 'unknown_holder',
        evaluated.kind === 'active' ? { pid: held.pid } : { pid: held.pid, identityReason: evaluated.reason },
      );
    }
    await sleep(pollMs);
  }

  try {
    return await work();
  } finally {
    if (acquired) {
      const held = await inspectLockFileForRelease(lockPath, fsOps);
      if (held.kind === 'text' && parseLock(held.text)?.token === token) {
        await removeFileQuietly(lockPath, fsOps);
      }
    }
  }
}

export const leasePathOf = (worktreesRoot: string, key: string): string =>
  join(worktreesRoot, LEASES_DIR_NAME, `${key}${RECORD_SUFFIX}`);

export async function writeLeaseFile(
  path: string,
  record: LeaseRecord,
  options: { key?: string; fs?: Partial<ExclusiveFileFs> } = {},
): Promise<boolean> {
  const result = await createExclusiveFile(path, `${JSON.stringify(record, null, 2)}\n`, {
    lockKind: 'workspace_lease',
    key: options.key ?? record.workspace_key,
    fs: options.fs,
  });
  return result.created;
}

export function holdsLeaseRecord(
  path: string,
  key: string,
  leaseId: string,
  fsOps: ExclusiveFileFs = defaultExclusiveFileFs,
): boolean {
  const record = readLeaseFile(path, fsOps);
  return record?.workspace_key === key && record.lease_id === leaseId;
}

export async function claimLease(
  layout: RepoLayout,
  key: string,
  record: LeaseRecord,
  options: WorktreeLockOptions = {},
): Promise<void> {
  const fsOps = resolveFs(options.fs);
  const probe = resolveProbe(options.probe);
  const now = options.now ?? Date.now;
  const transientWaitMs = options.transientWaitMs ?? TRANSIENT_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const maxAttempts = options.maxClaimAttempts ?? LEASE_CLAIM_ATTEMPTS;

  const path = leasePathOf(layout.worktreesRoot, key);
  try {
    mkdirSync(join(layout.worktreesRoot, LEASES_DIR_NAME), { recursive: true });
  } catch (error) {
    throw classifyWriteFailure(error, 'open', 'workspace_lease', true, key);
  }
  cleanupDeadTempFiles(path, probe, fsOps);

  const payload = `${JSON.stringify(record, null, 2)}\n`;
  let attempts = 0;
  let transientStartedAt: number | null = null;
  let reclaimContendStartedAt: number | null = null;

  while (attempts < maxAttempts) {
    const created = await writeLeaseFile(path, record, { key, fs: fsOps });
    if (created) {
      if (holdsLeaseRecord(path, key, record.lease_id, fsOps)) return;
      attempts += 1;
      continue;
    }

    const currentNow = now();
    const obs = inspectLockFile(path, fsOps);
    if (obs.kind === 'missing') {
      transientStartedAt = null;
      reclaimContendStartedAt = null;
      attempts += 1;
      continue;
    }
    if (obs.kind === 'non_regular') {
      throw leaseBlockedError(layout, key, 'non_regular_lock', { entryType: obs.entryType });
    }
    if (obs.kind === 'oversized') {
      throw leaseBlockedError(layout, key, 'corrupt_lock', { bytes: obs.size });
    }

    const held = obs.kind === 'text' ? parseLease(obs.text) : null;
    if (obs.kind === 'empty' || obs.kind === 'read_error' || (obs.kind === 'text' && held === null)) {
      if (transientStartedAt === null) transientStartedAt = currentNow;
      if (currentNow - transientStartedAt >= transientWaitMs) {
        if (obs.kind === 'empty') throw leaseBlockedError(layout, key, 'empty_lock', { bytes: 0 });
        if (obs.kind === 'read_error') throw leaseBlockedError(layout, key, 'read_error', { errno: obs.errno });
        throw leaseBlockedError(layout, key, 'corrupt_lock', { bytes: obs.size });
      }
      await sleep(pollMs);
      continue;
    }

    transientStartedAt = null;
    const valid = held!;
    if (valid.workspace_key !== key) {
      throw leaseBlockedError(layout, key, 'key_mismatch', { bytes: (obs as { kind: 'text'; size: number }).size });
    }

    const evaluated = evaluateLeaseRecord(valid, currentNow, probe);
    if (evaluated.kind === 'stale') {
      const reclaimed = await reclaimStaleAndClaim({
        targetPath: path,
        staleText: (obs as { kind: 'text'; text: string }).text,
        replacementBody: payload,
        lockKind: 'workspace_lease',
        key,
        fsOps,
        probe,
        now,
        staleMs,
      });
      if (reclaimed.kind === 'claimed') {
        if (holdsLeaseRecord(path, key, record.lease_id, fsOps)) return;
        attempts += 1;
        continue;
      }
      if (reclaimed.kind === 'contended') {
        if (reclaimed.category === 'non_regular_lock') {
          throw leaseBlockedError(layout, key, 'non_regular_lock', { entryType: reclaimed.entryType });
        }
        if (reclaimContendStartedAt === null) reclaimContendStartedAt = currentNow;
        if (currentNow - reclaimContendStartedAt >= transientWaitMs) {
          if (reclaimed.category === 'empty_lock' || reclaimed.category === 'corrupt_lock' || reclaimed.category === 'read_error') {
            throw leaseBlockedError(layout, key, reclaimed.category, { bytes: reclaimed.bytes, errno: reclaimed.errno });
          }
          attempts += 1;
          reclaimContendStartedAt = null;
        }
        await sleep(pollMs);
        continue;
      }
      reclaimContendStartedAt = null;
      attempts += 1;
      continue;
    }

    throw leaseBlockedError(
      layout,
      key,
      evaluated.kind === 'active' ? 'active_holder' : 'unknown_holder',
      evaluated.kind === 'active' ? { held: valid } : { held: valid, identityReason: evaluated.reason },
    );
  }

  throw new WorkspaceError(
    'WORKSPACE_BUSY',
    `工作区 ${key} 的执行租约一直被别人占着，没能取到：同一个工作区不会同时开两份`,
    { key, dir: join(layout.worktreesRoot, key), lockKind: 'workspace_lease' },
  );
}
