// Minimal atomic exclusive file publication, OS-enforced mutation guard, verified-retry removal,
// and safe lock-file inspection primitive.
//
// Shared by `withRepoLock` (`<commonDir>/tycho-worktrees.lock`), `writeLeaseFile` / `claimLease`
// (`<worktreesRoot>/.leases/<key>.json`), `releaseWorkspace`, rollback, and `pruneStaleLeases`.
//
// Contract:
//   1. Write complete UTF-8 bytes to a unique same-directory `.tmp` file (`O_CREAT|O_EXCL`, 0600),
//      handling partial `writeSync` returns in a loop, `fsyncSync`, then `closeSync`.
//   2. Publish atomically and strictly exclusively via `linkSync(tempPath, targetPath)`.
//      Never fall back to `renameSync`, which overwrites contenders.
//   3. Cooperating mutations (stale takeover, release, rollback, prune, dead `.reclaim` cleanup)
//      serialize through one stable-inode OS guard (`<target>.guard` via SQLite `BEGIN IMMEDIATE`
//      + in-process exclusion, never unlinked, auto-released by the OS kernel on process death).
//   4. Every deletion retry (`removeVerifiedClaim`) re-verifies file type and expected identity
//      BEFORE every `unlinkSync` attempt so a replacement published during backoff is never deleted.
//   5. Post-publish verification (`verifyPublishedIdentity`) retries transient `EACCES`/`EBUSY`
//      boundedly without self-contending, mis-entering, or deleting an unverified lock.
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive, processStart } from '../service/lock.ts';
import { WorkspaceError } from './workspace-continuation.ts';

export const MAX_LOCK_BYTES = 16 * 1024;
export const REMOVE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800] as const;
const TEMP_UNLINK_RETRY_DELAYS_MS = [10, 25, 50, 100] as const;

export const TRANSIENT_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE']);
export const TRANSIENT_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const HARDLINK_UNSUPPORTED_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EINVAL', 'EPERM']);

export type LockKind = 'repo_metadata' | 'workspace_lease';
export type ExclusiveWriteStage = 'open' | 'write' | 'fsync' | 'link' | 'unlink' | 'guard';
export type ExclusiveWriteCategory =
  | 'hardlink_unsupported'
  | 'no_space'
  | 'file_size_limit'
  | 'read_only_fs'
  | 'permission_denied'
  | 'io_error';
export type NonRegularEntryType = 'symlink' | 'directory' | 'fifo' | 'socket' | 'device' | 'other';

export interface ExclusiveFileFs {
  openSync(path: string, flags: number, mode?: number): number;
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  fstatSync(fd: number): Stats;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  linkSync(existingPath: string, newPath: string): void;
  unlinkSync(path: string): void;
  lstatSync(path: string): Stats;
  readdirSync(path: string): string[];
}

export const defaultExclusiveFileFs: ExclusiveFileFs = {
  openSync: (path, flags, mode) => (mode === undefined ? openSync(path, flags) : openSync(path, flags, mode)),
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  readSync: (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position),
  fstatSync,
  fsyncSync,
  closeSync,
  linkSync,
  unlinkSync,
  lstatSync,
  readdirSync: (path) => readdirSync(path),
};

export interface ProcessProbe {
  pidAlive(pid: number): boolean | undefined;
  processStart(pid: number): string | undefined;
}

export const defaultProcessProbe: ProcessProbe = { pidAlive, processStart };

export type FileReadObservation =
  | { kind: 'missing' }
  | { kind: 'non_regular'; entryType: NonRegularEntryType }
  | { kind: 'read_error'; errno: string | null }
  | { kind: 'oversized'; size: number; maxBytes: number }
  | { kind: 'empty'; size: 0; mtimeMs: number }
  | { kind: 'text'; text: string; size: number; mtimeMs: number };

export interface ExclusiveWriteResult {
  created: boolean;
  tempPath: string;
}

export type RemoveVerifiedResult =
  | { outcome: 'removed' }
  | { outcome: 'gone' }
  | { outcome: 'changed'; obs: FileReadObservation }
  | { outcome: 'failed'; errno: string | null };

export type VerifyPublishedResult =
  | { kind: 'confirmed' }
  | { kind: 'replaced'; obs: FileReadObservation }
  | { kind: 'unverified'; obs: FileReadObservation };

export type TargetGuardResult<T> =
  | { acquired: true; value: T }
  | { acquired: false; category: 'guard_busy' }
  | { acquired: false; category: 'missing_parent' }
  | { acquired: false; category: 'non_regular_lock'; entryType: NonRegularEntryType }
  | { acquired: false; category: 'corrupt_lock' | 'read_error' | 'read_only_fs' | 'no_space' | 'permission_denied' | 'io_error'; errno: string | null };

export const resolveFs = (partial?: Partial<ExclusiveFileFs>): ExclusiveFileFs =>
  partial ? { ...defaultExclusiveFileFs, ...partial } : defaultExclusiveFileFs;

export const resolveProbe = (partial?: Partial<ProcessProbe>): ProcessProbe =>
  partial ? { ...defaultProcessProbe, ...partial } : defaultProcessProbe;

export function safeErrno(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code) ? code : null;
}

function classifyEntryType(stat: Stats): NonRegularEntryType {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'directory';
  if (stat.isFIFO()) return 'fifo';
  if (stat.isSocket()) return 'socket';
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return 'device';
  return 'other';
}

export function entryTypeLabel(entryType: NonRegularEntryType): string {
  switch (entryType) {
    case 'symlink': return '符号链接';
    case 'directory': return '目录';
    case 'fifo': return '命名管道（FIFO）';
    case 'socket': return '套接字';
    case 'device': return '设备节点';
    case 'other': return '特殊文件';
  }
}

export function lockTargetLabel(lockKind: LockKind, key?: string): string {
  return lockKind === 'repo_metadata'
    ? 'worktree 元数据锁（tycho-worktrees.lock）'
    : `工作区 ${key ?? ''} 的执行租约`;
}

function lstatSafe(path: string, fsOps: ExclusiveFileFs): { stat?: Stats; errno: string | null } {
  try {
    return { stat: fsOps.lstatSync(path), errno: null };
  } catch (error) {
    return { errno: safeErrno(error) };
  }
}

async function unlinkWithDelays(path: string, delays: readonly number[], fsOps: ExclusiveFileFs): Promise<boolean> {
  for (const delay of [0, ...delays]) {
    if (delay > 0) await sleep(delay);
    try {
      fsOps.unlinkSync(path);
      return true;
    } catch (error) {
      const code = safeErrno(error);
      if (code === 'ENOENT') return true;
      if (!TRANSIENT_REMOVE_CODES.has(code ?? '')) return false;
    }
  }
  return false;
}

// Plain file removal for non-claim paths (e.g. metadata or private staging files).
export const removeFileQuietly = (path: string, fsOps: ExclusiveFileFs = defaultExclusiveFileFs): Promise<boolean> =>
  unlinkWithDelays(path, REMOVE_RETRY_DELAYS_MS, fsOps);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function sweepDeadTempEntries(dir: string, pattern: RegExp, probe: ProcessProbe, fsOps: ExclusiveFileFs): number {
  let entries: string[];
  try {
    entries = fsOps.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    const match = pattern.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid < 1 || probe.pidAlive(pid) !== false) continue;
    const full = join(dir, name);
    const seen = lstatSafe(full, fsOps);
    if (!seen.stat || seen.stat.isSymbolicLink() || !seen.stat.isFile()) continue;
    try {
      fsOps.unlinkSync(full);
      removed += 1;
    } catch {
      // Best-effort cleanup of abandoned staging files.
    }
  }
  return removed;
}

export function cleanupDeadTempFiles(
  targetPath: string,
  probe: ProcessProbe = defaultProcessProbe,
  fsOps: ExclusiveFileFs = defaultExclusiveFileFs,
): number {
  const pattern = new RegExp(`^${escapeRegExp(basename(targetPath))}\\.(\\d+)\\.[0-9a-f-]{36}\\.tmp$`);
  return sweepDeadTempEntries(dirname(targetPath), pattern, probe, fsOps);
}

export function cleanupDeadLeaseTemps(
  leasesDir: string,
  probe: ProcessProbe = defaultProcessProbe,
  fsOps: ExclusiveFileFs = defaultExclusiveFileFs,
): number {
  return sweepDeadTempEntries(leasesDir, /^.+\.json\.(\d+)\.[0-9a-f-]{36}\.tmp$/, probe, fsOps);
}

export function classifyWriteFailure(
  error: unknown,
  stage: ExclusiveWriteStage,
  lockKind: LockKind,
  tempCleaned: boolean,
  key?: string,
): WorkspaceError {
  const errno = safeErrno(error);
  const label = lockTargetLabel(lockKind, key);
  let category: ExclusiveWriteCategory;
  let explanation: string;
  if (errno === 'ENOSPC' || errno === 'EDQUOT') {
    category = 'no_space';
    explanation = `磁盘空间或配额不足，未能写入完整元数据，${tempCleaned ? '已清理临时文件且' : ''}未留下空锁；请释放磁盘空间后重试`;
  } else if (errno === 'EFBIG') {
    category = 'file_size_limit';
    explanation = `进程文件大小限制（RLIMIT_FSIZE）阻止写入完整元数据，${tempCleaned ? '已清理临时文件且' : ''}未留下空锁；请检查运行环境 ulimit/rlimit 配置后重试`;
  } else if (errno === 'EROFS') {
    category = 'read_only_fs';
    explanation = '目标文件系统处于只读状态，未留下空锁；请检查挂载状态后重试';
  } else if (stage === 'link' && errno !== null && HARDLINK_UNSUPPORTED_CODES.has(errno)) {
    category = 'hardlink_unsupported';
    explanation = `当前文件系统或平台不支持原子硬链接建锁，为避免普通重命名覆盖竞争者已拒绝回退${tempCleaned ? '并清理临时文件' : ''}；请将受管仓库与工作树放到支持硬链接的本地文件系统（如 Linux ext4/xfs、macOS APFS、Windows NTFS）后重试`;
  } else if (errno === 'EACCES') {
    category = 'permission_denied';
    explanation = `运行用户缺少目录或文件写入权限，${tempCleaned ? '已清理临时文件且' : ''}未留下空锁；请检查受管仓库目录权限后重试`;
  } else {
    category = 'io_error';
    explanation = `写入或落盘未能完成（不能推断为权限问题），${tempCleaned ? '已清理临时文件且' : ''}未留下空锁；请按系统错误码核查磁盘或文件系统状态后重试`;
  }
  const meta = [`分类 ${category}`, `阶段 ${stage}`, ...(errno ? [`错误码 ${errno}`] : [])].join('，');
  return new WorkspaceError(
    'WORKSPACE_LOCK_FAILED',
    `创建${label}失败（${meta}）：${explanation}`,
    { lockKind, category, stage, errno, tempCleaned, ...(key !== undefined ? { key } : {}) },
    { cause: error },
  );
}

export function classifyRemoveFailure(
  errno: string | null,
  lockKind: LockKind,
  stage: 'unlink' | 'guard' = 'unlink',
  key?: string,
): WorkspaceError {
  const label = lockTargetLabel(lockKind, key);
  let category: ExclusiveWriteCategory;
  let explanation: string;
  if (errno === 'EROFS') {
    category = 'read_only_fs';
    explanation = '目标文件系统处于只读状态，无法清理已失效锁或使用接管守卫；请检查挂载状态后重试';
  } else if (errno === 'ENOSPC' || errno === 'EDQUOT') {
    category = 'no_space';
    explanation = '磁盘空间或配额不足，无法完成失效锁接管；请释放磁盘空间后重试';
  } else if (errno === 'EACCES') {
    category = 'permission_denied';
    explanation = '运行用户缺少删除已失效锁或访问守卫文件的权限；请检查受管仓库目录权限后重试';
  } else {
    category = 'io_error';
    explanation = '清理已失效锁或获取守卫未能完成（不能推断为权限问题），未破坏未知现场；请按系统错误码核查本机磁盘、挂载或文件占用后重试';
  }
  const meta = [`分类 ${category}`, `阶段 ${stage}`, ...(errno ? [`错误码 ${errno}`] : [])].join('，');
  return new WorkspaceError(
    'WORKSPACE_LOCK_FAILED',
    `清理已失效${label}失败（${meta}）：${explanation}`,
    { lockKind, category, stage, errno, ...(key !== undefined ? { key } : {}) },
  );
}

export async function createExclusiveFile(
  targetPath: string,
  content: string,
  options: { lockKind: LockKind; key?: string; fs?: Partial<ExclusiveFileFs> },
): Promise<ExclusiveWriteResult> {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.byteLength === 0) throw new RangeError('独占元数据文件内容不能为空');
  const fsOps = resolveFs(options.fs);
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  let fd: number | undefined;
  let tempCreated = false;
  let stage: ExclusiveWriteStage = 'open';
  try {
    fd = fsOps.openSync(tempPath, openFlags, 0o600);
    tempCreated = true;
    stage = 'write';
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = fsOps.writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (!Number.isFinite(written) || written <= 0) {
        const err = new Error(`短写：仅写入 ${offset}/${bytes.byteLength} 字节`) as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      offset += written;
    }
    stage = 'fsync';
    fsOps.fsyncSync(fd);
    fsOps.closeSync(fd);
    fd = undefined;
    stage = 'link';
    try {
      fsOps.linkSync(tempPath, targetPath);
    } catch (error) {
      const code = safeErrno(error);
      if (code === 'EEXIST') {
        await unlinkWithDelays(tempPath, TEMP_UNLINK_RETRY_DELAYS_MS, fsOps);
        tempCreated = false;
        return { created: false, tempPath };
      }
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EISDIR') && lstatSafe(targetPath, fsOps).stat !== undefined) {
        await unlinkWithDelays(tempPath, TEMP_UNLINK_RETRY_DELAYS_MS, fsOps);
        tempCreated = false;
        return { created: false, tempPath };
      }
      throw error;
    }
    await unlinkWithDelays(tempPath, TEMP_UNLINK_RETRY_DELAYS_MS, fsOps);
    tempCreated = false;
    return { created: true, tempPath };
  } catch (error) {
    if (fd !== undefined) {
      try { fsOps.closeSync(fd); } catch { /* ignore */ }
      fd = undefined;
    }
    const tempCleaned = tempCreated ? await unlinkWithDelays(tempPath, TEMP_UNLINK_RETRY_DELAYS_MS, fsOps) : true;
    tempCreated = false;
    if (error instanceof WorkspaceError) throw error;
    throw classifyWriteFailure(error, stage, options.lockKind, tempCleaned, options.key);
  } finally {
    if (fd !== undefined) {
      try { fsOps.closeSync(fd); } catch { /* ignore */ }
    }
    if (tempCreated) await unlinkWithDelays(tempPath, TEMP_UNLINK_RETRY_DELAYS_MS, fsOps);
  }
}

export function inspectLockFile(path: string, fsOps: ExclusiveFileFs = defaultExclusiveFileFs): FileReadObservation {
  const probed = lstatSafe(path, fsOps);
  if (probed.stat === undefined) {
    return probed.errno === 'ENOENT' ? { kind: 'missing' } : { kind: 'read_error', errno: probed.errno };
  }
  const stat = probed.stat;
  if (stat.isSymbolicLink() || !stat.isFile()) return { kind: 'non_regular', entryType: classifyEntryType(stat) };
  if (stat.size === 0) return { kind: 'empty', size: 0, mtimeMs: stat.mtimeMs };
  if (stat.size > MAX_LOCK_BYTES) return { kind: 'oversized', size: stat.size, maxBytes: MAX_LOCK_BYTES };

  let fd: number | undefined;
  try {
    fd = fsOps.openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fsOps.fstatSync(fd);
    if (!opened.isFile()) return { kind: 'non_regular', entryType: classifyEntryType(opened) };
    if (opened.size === 0) return { kind: 'empty', size: 0, mtimeMs: opened.mtimeMs };
    if (opened.size > MAX_LOCK_BYTES) return { kind: 'oversized', size: opened.size, maxBytes: MAX_LOCK_BYTES };

    const buf = Buffer.allocUnsafe(MAX_LOCK_BYTES + 1);
    let total = 0;
    while (total < buf.byteLength) {
      const n = fsOps.readSync(fd, buf, total, buf.byteLength - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total === 0) return { kind: 'empty', size: 0, mtimeMs: opened.mtimeMs };
    if (total > MAX_LOCK_BYTES) return { kind: 'oversized', size: total, maxBytes: MAX_LOCK_BYTES };
    return { kind: 'text', text: buf.subarray(0, total).toString('utf8'), size: total, mtimeMs: opened.mtimeMs };
  } catch (error) {
    const errno = safeErrno(error);
    if (errno === 'ENOENT') return { kind: 'missing' };
    if (errno === 'ELOOP') return { kind: 'non_regular', entryType: 'symlink' };
    if (errno === 'EISDIR') return { kind: 'non_regular', entryType: 'directory' };
    return { kind: 'read_error', errno };
  } finally {
    if (fd !== undefined) {
      try { fsOps.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// Re-verifies file type and expected identity BEFORE every single unlink attempt (including retries
// after transient EBUSY/EPERM/EACCES), so a replacement written during backoff is never deleted.
export async function removeVerifiedClaim(
  path: string,
  matches: (obs: FileReadObservation) => boolean,
  options: { fsOps?: ExclusiveFileFs; delays?: readonly number[]; maxMs?: number; now?: () => number } = {},
): Promise<RemoveVerifiedResult> {
  const fsOps = options.fsOps ?? defaultExclusiveFileFs;
  const delays = options.delays ?? REMOVE_RETRY_DELAYS_MS;
  const now = options.now ?? Date.now;
  const started = now();
  let lastErrno: string | null = null;
  for (let i = 0; i <= delays.length; i += 1) {
    if (i > 0) {
      const elapsed = now() - started;
      if (options.maxMs !== undefined && elapsed >= options.maxMs) break;
      const wait = delays[i - 1]!;
      await sleep(options.maxMs === undefined ? wait : Math.min(wait, Math.max(1, options.maxMs - elapsed)));
    }
    const obs = inspectLockFile(path, fsOps);
    if (obs.kind === 'missing') return { outcome: 'gone' };
    if (obs.kind === 'read_error' && TRANSIENT_READ_CODES.has(obs.errno ?? '')) {
      lastErrno = obs.errno;
      continue;
    }
    if (!matches(obs)) return { outcome: 'changed', obs };
    try {
      fsOps.unlinkSync(path);
      return { outcome: 'removed' };
    } catch (error) {
      const code = safeErrno(error);
      if (code === 'ENOENT') return { outcome: 'gone' };
      lastErrno = code;
      if (!TRANSIENT_REMOVE_CODES.has(code ?? '')) return { outcome: 'failed', errno: code };
    }
  }
  return { outcome: 'failed', errno: lastErrno };
}

export async function removeClaimIfUnchanged(
  path: string,
  expectedText: string,
  fsOps: ExclusiveFileFs = defaultExclusiveFileFs,
): Promise<boolean> {
  const result = await removeVerifiedClaim(
    path,
    (obs) => obs.kind === 'text' && obs.text === expectedText,
    { fsOps },
  );
  return result.outcome === 'removed';
}

// Bounded readback verification after publishing our own lock/lease. Retries transient EACCES/EBUSY
// so the publisher confirms its own identity instead of re-contending against itself, while never
// confirming entry or deleting an unknown file if verification never succeeds.
export async function verifyPublishedIdentity(
  path: string,
  matches: (text: string) => boolean,
  options: { fsOps?: ExclusiveFileFs; transientWaitMs?: number; pollMs?: number; now?: () => number } = {},
): Promise<VerifyPublishedResult> {
  const fsOps = options.fsOps ?? defaultExclusiveFileFs;
  const transientWaitMs = options.transientWaitMs ?? 1_000;
  const pollMs = options.pollMs ?? 25;
  const now = options.now ?? Date.now;
  const started = now();
  for (;;) {
    const obs = inspectLockFile(path, fsOps);
    if (obs.kind === 'text') {
      return matches(obs.text) ? { kind: 'confirmed' } : { kind: 'replaced', obs };
    }
    if (obs.kind === 'missing') return { kind: 'replaced', obs };
    if (obs.kind === 'read_error' && TRANSIENT_READ_CODES.has(obs.errno ?? '')) {
      if (now() - started >= transientWaitMs) return { kind: 'unverified', obs };
      await sleep(pollMs);
      continue;
    }
    return { kind: 'unverified', obs };
  }
}

const inProcessGuards = new Set<string>();

function guardKeyOf(path: string): string {
  const abs = resolve(path);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function classifySqliteGuardError(error: unknown): Exclude<TargetGuardResult<never>, { acquired: true } | { acquired: false; category: 'guard_busy' } | { acquired: false; category: 'missing_parent' } | { acquired: false; category: 'non_regular_lock' }> {
  const errcode = (error as { errcode?: number } | null)?.errcode;
  const primary = typeof errcode === 'number' ? (errcode & 0xff) : undefined;
  const rawCode = safeErrno(error);
  const errno = rawCode === 'ERR_SQLITE_ERROR' ? null : rawCode;
  if (primary === 26 || primary === 11) return { acquired: false, category: 'corrupt_lock', errno: 'SQLITE_CORRUPT' };
  if (primary === 8) return { acquired: false, category: 'read_only_fs', errno: 'EROFS' };
  if (primary === 13) return { acquired: false, category: 'no_space', errno: 'ENOSPC' };
  if (primary === 3) return { acquired: false, category: 'permission_denied', errno: 'EACCES' };
  return { acquired: false, category: 'io_error', errno: errno ?? (typeof errcode === 'number' ? `SQLITE_${errcode}` : null) };
}

// Stable-inode OS guard (`<target>.guard` via SQLite `BEGIN IMMEDIATE`) combined with in-process
// mutual exclusion. Never unlinks the guard inode, writes zero bytes, and the OS kernel drops the
// lock automatically on process crash/death.
export async function withTargetGuard<T>(
  targetPath: string,
  work: () => Promise<T>,
  options: { fsOps?: ExclusiveFileFs; guardWaitMs?: number; pollMs?: number; now?: () => number } = {},
): Promise<TargetGuardResult<T>> {
  const fsOps = options.fsOps ?? defaultExclusiveFileFs;
  const guardWaitMs = options.guardWaitMs ?? 1_000;
  const pollMs = options.pollMs ?? 25;
  const now = options.now ?? Date.now;
  const guardPath = `${targetPath}.guard`;
  const guardKey = guardKeyOf(guardPath);

  const parent = lstatSafe(dirname(guardPath), fsOps);
  if (parent.stat === undefined) {
    return parent.errno === 'ENOENT'
      ? { acquired: false, category: 'missing_parent' }
      : { acquired: false, category: 'read_error', errno: parent.errno };
  }
  if (parent.stat.isSymbolicLink() || !parent.stat.isDirectory()) {
    return { acquired: false, category: 'non_regular_lock', entryType: classifyEntryType(parent.stat) };
  }

  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const started = now();
  for (;;) {
    const existing = lstatSafe(guardPath, fsOps);
    if (existing.stat !== undefined && (existing.stat.isSymbolicLink() || !existing.stat.isFile())) {
      return { acquired: false, category: 'non_regular_lock', entryType: classifyEntryType(existing.stat) };
    }
    if (existing.stat === undefined && existing.errno !== 'ENOENT') {
      return { acquired: false, category: 'read_error', errno: existing.errno };
    }

    if (inProcessGuards.has(guardKey)) {
      if (now() - started >= guardWaitMs) return { acquired: false, category: 'guard_busy' };
      await sleep(pollMs);
      continue;
    }

    inProcessGuards.add(guardKey);
    let db: InstanceType<typeof DatabaseSync> | undefined;
    try {
      db = new DatabaseSync(guardPath);
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      try { db?.close(); } catch { /* ignore */ }
      inProcessGuards.delete(guardKey);
      const errcode = (error as { errcode?: number } | null)?.errcode;
      const primary = typeof errcode === 'number' ? (errcode & 0xff) : undefined;
      if (primary === 5 || primary === 6) {
        if (now() - started >= guardWaitMs) return { acquired: false, category: 'guard_busy' };
        await sleep(pollMs);
        continue;
      }
      return classifySqliteGuardError(error);
    }

    try {
      return { acquired: true, value: await work() };
    } finally {
      try { db.close(); } catch { /* ignore */ }
      inProcessGuards.delete(guardKey);
    }
  }
}
