// Guards `node/exclusive-file.ts`, `node/worktree-lock.ts`, and `node/thread-worktree.ts` against:
//   - leaving 0-byte or truncated canonical lock/lease files on write failure (ENOSPC, EDQUOT,
//     EFBIG, EIO, short write, fsync failure) or mid-write interruption;
//   - falling back to overwriting `rename` when hard links are unsupported;
//   - deleting pre-existing empty, corrupt, unreadable, non-regular, or unknown-holder locks
//     by age or guesswork, or misdiagnosing I/O, disk-space, or unknown-process failures as
//     permission errors;
//   - breaking legacy lock coexistence (transient `wx` write window and legacy lock format);
//   - double entry under concurrent/multi-process contention or stale-lock takeover races;
//   - releasing a lock or lease after another holder or non-regular entry replaced it;
//   - leaking temporary `.tmp` files across failures, retries, or dead creators.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { processStart } from '../service/lock.ts';
import {
  claimLease,
  cleanupDeadTempFiles,
  createExclusiveFile,
  defaultExclusiveFileFs,
  evaluateLockRecord,
  inspectLockFile,
  leasePathOf,
  parseLock,
  withRepoLock,
  writeLeaseFile,
  type ExclusiveFileFs,
  type LeaseRecord,
} from '../node/worktree-lock.ts';
import {
  acquireWorkspace,
  inspectWorkspace,
  pruneStaleLeases,
  releaseWorkspace,
  WorkspaceError,
  type WorkspaceErrorCode,
} from '../node/thread-worktree.ts';
import type { RepoLayout } from '../node/workspace-continuation.ts';
import { hasGit, scratchRepo } from './git-repo.ts';

const noGit = hasGit() ? false : '这台机器上没有可用的 git';
const isWindows = process.platform === 'win32';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function errno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function scratchLayout(t: TestContext, prefix: string): RepoLayout {
  const dir = mkdtempSync(join(tmpdir(), `tycho-wt-lock-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commonDir = join(dir, '.git');
  const worktreesRoot = join(commonDir, 'tycho-worktrees');
  mkdirSync(join(worktreesRoot, '.leases'), { recursive: true });
  return { repoRoot: dir, commonDir, worktreesRoot, lockPath: join(commonDir, 'tycho-worktrees.lock') };
}

function makeLease(key: string, overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  const now = Date.now();
  return {
    managed: true,
    workspace_key: key,
    lease_id: `lease-${key}-${Math.random().toString(16).slice(2, 10)}`,
    owner: `owner-${key}`,
    pid: process.pid,
    pid_start: processStart(process.pid) ?? 'synthetic-start',
    generation: 0,
    acquired_at: now,
    expires_at: now + 60_000,
    ...overrides,
  };
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  return child.pid ?? 999_999_991;
}

function assertWorkspaceError(
  error: unknown,
  code: WorkspaceErrorCode,
  expectedCategory?: string,
): WorkspaceError {
  assert.ok(error instanceof WorkspaceError, `expected WorkspaceError(${code}), got ${String(error)}`);
  assert.equal(error.code, code);
  if (expectedCategory !== undefined) {
    assert.equal(error.detail.category, expectedCategory, `unexpected detail: ${JSON.stringify(error.detail)}`);
  }
  return error;
}

function removeLinkSafe(path: string): void {
  try { rmdirSync(path); return; } catch { /* not a dir link */ }
  try { unlinkSync(path); } catch { /* already gone */ }
}

test('createExclusiveFile：部分分块写入完整落盘；ENOSPC/EDQUOT/短写/fsync失败均清理临时文件、不留空正式锁且可重试', async (t) => {
  const layout = scratchLayout(t, 'enospc-partial');
  const target = layout.lockPath;

  // 1. Non-failing partial write (7 bytes per writeSync call) must loop until complete.
  let writeCalls = 0;
  const chunkedFs: Partial<ExclusiveFileFs> = {
    writeSync(fd, buf, offset, length) {
      writeCalls += 1;
      return defaultExclusiveFileFs.writeSync(fd, buf, offset, Math.min(7, length));
    },
  };
  const payload = `${JSON.stringify({ token: 'tok-chunked', pid: process.pid, start: 's1', at: Date.now() })}\n`;
  const created = await createExclusiveFile(target, payload, { lockKind: 'repo_metadata', fs: chunkedFs });
  assert.equal(created.created, true);
  assert.ok(writeCalls > 3, `expected chunked writes, got ${writeCalls}`);
  assert.equal(readFileSync(target, 'utf8'), payload);
  assert.deepEqual(readdirSync(layout.commonDir).filter((n) => n.endsWith('.tmp')), []);
  unlinkSync(target);

  // 2. ENOSPC on openSync, ENOSPC after partial writeSync, EDQUOT on writeSync, EIO 0-byte short write, ENOSPC on fsyncSync.
  const faultCases: Array<{
    name: string;
    fs: Partial<ExclusiveFileFs>;
    expectedCategory: string;
    expectedStage: string;
    expectedErrno: string;
  }> = [
    {
      name: 'open ENOSPC',
      fs: { openSync: () => { throw errno('ENOSPC'); } },
      expectedCategory: 'no_space',
      expectedStage: 'open',
      expectedErrno: 'ENOSPC',
    },
    {
      name: 'partial write then ENOSPC',
      fs: {
        writeSync: (() => {
          let calls = 0;
          return (fd, buf, offset, length) => {
            calls += 1;
            if (calls === 1) return defaultExclusiveFileFs.writeSync(fd, buf, offset, Math.min(12, length));
            throw errno('ENOSPC');
          };
        })(),
      },
      expectedCategory: 'no_space',
      expectedStage: 'write',
      expectedErrno: 'ENOSPC',
    },
    {
      name: 'write EDQUOT',
      fs: { writeSync: () => { throw errno('EDQUOT'); } },
      expectedCategory: 'no_space',
      expectedStage: 'write',
      expectedErrno: 'EDQUOT',
    },
    {
      name: 'stalled 0-byte short write',
      fs: { writeSync: () => 0 },
      expectedCategory: 'io_error',
      expectedStage: 'write',
      expectedErrno: 'EIO',
    },
    {
      name: 'delayed-allocation fsync ENOSPC',
      fs: { fsyncSync: () => { throw errno('ENOSPC'); } },
      expectedCategory: 'no_space',
      expectedStage: 'fsync',
      expectedErrno: 'ENOSPC',
    },
  ];

  for (const tc of faultCases) {
    let caught: unknown;
    try {
      await createExclusiveFile(target, payload, { lockKind: 'repo_metadata', fs: tc.fs });
    } catch (error) {
      caught = error;
    }
    const err = assertWorkspaceError(caught, 'WORKSPACE_LOCK_FAILED', tc.expectedCategory);
    assert.equal(err.detail.stage, tc.expectedStage, tc.name);
    assert.equal(err.detail.errno, tc.expectedErrno, tc.name);
    assert.equal(err.detail.tempCleaned, true, tc.name);
    assert.doesNotMatch(err.message, /缺少.*权限|检查.*权限/, `${tc.name} 不得把空间/IO 误诊为权限问题`);
    assert.equal(existsSync(target), false, `${tc.name} 绝不留下正式锁文件`);
    assert.deepEqual(readdirSync(layout.commonDir).filter((n) => n.endsWith('.tmp')), [], `${tc.name} 必须清理临时文件`);
  }

  // Same fault protection applies identically to `writeLeaseFile` / `claimLease`.
  const leaseKey = 'enospc-lease';
  const leasePath = leasePathOf(layout.worktreesRoot, leaseKey);
  let leaseCaught: unknown;
  try {
    await claimLease(layout, leaseKey, makeLease(leaseKey), {
      fs: {
        writeSync: (() => {
          let calls = 0;
          return (fd, buf, offset, length) => {
            calls += 1;
            if (calls === 1) return defaultExclusiveFileFs.writeSync(fd, buf, offset, Math.min(8, length));
            throw errno('ENOSPC');
          };
        })(),
      },
    });
  } catch (error) {
    leaseCaught = error;
  }
  assertWorkspaceError(leaseCaught, 'WORKSPACE_LOCK_FAILED', 'no_space');
  assert.equal(existsSync(leasePath), false, 'writeLeaseFile 失败绝不留下空/半截正式租约');
  assert.deepEqual(readdirSync(join(layout.worktreesRoot, '.leases')).filter((n) => n.endsWith('.tmp')), []);

  // Retry succeeds cleanly once fault clears (scheduler retry contract).
  await claimLease(layout, leaseKey, makeLease(leaseKey));
  assert.equal(existsSync(leasePath), true);
  let ran = false;
  await withRepoLock(layout, async () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(target), false);
});

test('平台或文件系统不支持硬链接时安全失败并给指引，绝不退回 rename 覆盖竞争者', async (t) => {
  const layout = scratchLayout(t, 'hardlink-unsupported');
  const payload = `${JSON.stringify({ token: 'tok-hl', pid: process.pid, start: 's', at: Date.now() })}\n`;

  for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EINVAL', 'EPERM'] as const) {
    let caught: unknown;
    try {
      await createExclusiveFile(layout.lockPath, payload, {
        lockKind: 'repo_metadata',
        fs: { linkSync: () => { throw errno(code); } },
      });
    } catch (error) {
      caught = error;
    }
    const err = assertWorkspaceError(caught, 'WORKSPACE_LOCK_FAILED', 'hardlink_unsupported');
    assert.equal(err.detail.stage, 'link');
    assert.equal(err.detail.errno, code);
    assert.equal(err.detail.tempCleaned, true);
    assert.match(err.message, /不支持原子硬链接建锁.*拒绝回退/);
    assert.match(err.message, /ext4\/xfs|APFS|NTFS/);
    assert.equal(existsSync(layout.lockPath), false);
    assert.deepEqual(readdirSync(layout.commonDir).filter((n) => n.endsWith('.tmp')), []);
  }

  // If a contender already exists and linkSync throws EPERM/EACCES/EISDIR, treat as contention (never overwrite!).
  const existingBody = `${JSON.stringify({ token: 'existing-winner', pid: process.pid, start: 's', at: Date.now() })}\n`;
  writeFileSync(layout.lockPath, existingBody);
  const res = await createExclusiveFile(layout.lockPath, payload, {
    lockKind: 'repo_metadata',
    fs: { linkSync: () => { throw errno('EPERM'); } },
  });
  assert.equal(res.created, false);
  assert.equal(readFileSync(layout.lockPath, 'utf8'), existingBody, '绝不覆盖已有竞争者');
  assert.deepEqual(readdirSync(layout.commonDir).filter((n) => n.endsWith('.tmp')), []);
});

test('写入前后中断：link 前中断不留正式锁且清死进程临时文件；link 后中断留下完整可解析元数据并可接管', async (t) => {
  const layout = scratchLayout(t, 'interrupt-before-after');
  const gone = deadPid();
  const payload = `${JSON.stringify({ token: 'tok-int', pid: gone, start: 'dead-start', at: Date.now() })}\n`;

  // 1. Interruption right BEFORE linkSync (simulating SIGKILL after write+fsync, before link):
  //    canonical target does NOT exist; orphaned dead-PID `.tmp` is swept on next lock acquisition.
  const orphanBeforeLink = `${layout.lockPath}.${gone}.11111111-1111-4111-8111-111111111111.tmp`;
  writeFileSync(orphanBeforeLink, '{"partial":');
  const liveTmp = `${layout.lockPath}.${process.pid}.22222222-2222-4222-8222-222222222222.tmp`;
  writeFileSync(liveTmp, '{"in_flight":true}');
  assert.equal(existsSync(layout.lockPath), false);

  let entered = false;
  await withRepoLock(layout, async () => { entered = true; });
  assert.equal(entered, true);
  assert.equal(existsSync(orphanBeforeLink), false, '已退出进程的孤立临时文件已被清理');
  assert.equal(existsSync(liveTmp), true, '活跃进程的临时文件绝不误删');
  unlinkSync(liveTmp);

  // 2. Interruption right AFTER linkSync BEFORE unlinkSync(tmp):
  //    canonical target already holds 100% complete valid JSON, so next caller proves dead PID & reclaims.
  let leakedTemp = '';
  const crashAfterLinkFs: Partial<ExclusiveFileFs> = {
    linkSync(from, to) {
      defaultExclusiveFileFs.linkSync(from, to);
      leakedTemp = from;
      throw new Error('SIMULATED_CRASH_AFTER_LINK');
    },
    unlinkSync() {
      // Simulate process dying before temp cleanup runs.
      throw errno('EIO');
    },
  };
  await assert.rejects(() => createExclusiveFile(layout.lockPath, payload, { lockKind: 'repo_metadata', fs: crashAfterLinkFs }));
  assert.ok(leakedTemp && existsSync(leakedTemp));
  assert.equal(existsSync(layout.lockPath), true);
  assert.equal(parseLock(readFileSync(layout.lockPath, 'utf8'))?.token, 'tok-int', 'link 后的正式锁已是完整 JSON');

  // Reclaim dead lock and sweep orphaned temp if PID is dead.
  const deadLinkTmp = `${layout.lockPath}.${gone}.33333333-3333-4333-8333-333333333333.tmp`;
  writeFileSync(deadLinkTmp, payload);
  let reclaimedRan = false;
  await withRepoLock(layout, async () => { reclaimedRan = true; });
  assert.equal(reclaimedRan, true);
  assert.equal(existsSync(layout.lockPath), false);
  assert.equal(existsSync(deadLinkTmp), false);
  assert.equal(cleanupDeadTempFiles(layout.lockPath), 0);
  unlinkSync(leakedTemp);

  // 3. Transient Windows unlink retry on temp cleanup (EBUSY twice then succeeds).
  let unlinkTries = 0;
  const retryTmpRes = await createExclusiveFile(layout.lockPath, payload, {
    lockKind: 'repo_metadata',
    fs: {
      unlinkSync(path) {
        unlinkTries += 1;
        if (unlinkTries <= 2) throw errno('EBUSY');
        defaultExclusiveFileFs.unlinkSync(path);
      },
    },
  });
  assert.equal(retryTmpRes.created, true);
  assert.equal(unlinkTries, 3);
  assert.equal(existsSync(retryTmpRes.tempPath), false);
  unlinkSync(layout.lockPath);
});

test('POSIX 真实内核中断（ulimit -f 0）：withRepoLock 与 writeLeaseFile 均不留下空正式锁，重试立即成功', { skip: isWindows || noGit }, async (t) => {
  const repo = scratchRepo(t, 'posix-rlimit-fsize');
  const modUrl = pathToFileURL(join(import.meta.dirname, '..', 'node', 'thread-worktree.ts')).href;

  // 1. writeLeaseFile path under ulimit -f 0
  const leaseScript = `
    const { acquireWorkspace } = await import(${JSON.stringify(modUrl)});
    try {
      await acquireWorkspace({ repoRoot: ${JSON.stringify(repo.dir)}, key: "rlimit-lease" }, { owner: "r1" });
      process.exit(1);
    } catch (err) {
      if (err?.code === "WORKSPACE_LOCK_FAILED" && err?.detail?.category === "file_size_limit") process.exit(42);
      console.error(err);
      process.exit(2);
    }
  `;
  const r1 = spawnSync('sh', ['-c', `ulimit -f 0; exec "${process.execPath}" --input-type=module -e "$1"`, '--', leaseScript], { encoding: 'utf8' });
  assert.equal(r1.status, 42, `expected classified WORKSPACE_LOCK_FAILED: ${r1.stderr}`);
  const leasesDir = join(repo.dir, '.git', 'tycho-worktrees', '.leases');
  assert.equal(existsSync(join(leasesDir, 'rlimit-lease.json')), false, '不留下 0 字节正式租约');
  assert.deepEqual(existsSync(leasesDir) ? readdirSync(leasesDir).filter((n) => n.endsWith('.tmp')) : [], []);

  // Retry succeeds cleanly.
  const space = await acquireWorkspace({ repoRoot: repo.dir, key: 'rlimit-lease' }, { owner: 'retry' });
  assert.equal(space.created, true);

  // 2. withRepoLock path under ulimit -f 0 (triggered via releaseWorkspace)
  const lockScript = `
    const { releaseWorkspace } = await import(${JSON.stringify(modUrl)});
    try {
      await releaseWorkspace(${JSON.stringify({ repoRoot: space.repoRoot, key: space.key, leaseId: space.leaseId })}, { mode: "keep" });
      process.exit(1);
    } catch (err) {
      if (err?.code === "WORKSPACE_LOCK_FAILED" && err?.detail?.category === "file_size_limit") process.exit(43);
      console.error(err);
      process.exit(2);
    }
  `;
  const r2 = spawnSync('sh', ['-c', `ulimit -f 0; exec "${process.execPath}" --input-type=module -e "$1"`, '--', lockScript], { encoding: 'utf8' });
  assert.equal(r2.status, 43, `expected classified WORKSPACE_LOCK_FAILED: ${r2.stderr}`);
  const lockPath = join(repo.dir, '.git', 'tycho-worktrees.lock');
  assert.equal(existsSync(lockPath), false, '不留下 0 字节正式元数据锁');
  assert.deepEqual(readdirSync(join(repo.dir, '.git')).filter((n) => n.startsWith('tycho-worktrees.lock')), []);

  // Retry succeeds cleanly.
  const rel = await releaseWorkspace(space, { mode: 'keep' });
  assert.equal(rel.released, true);
});

test('已存在的空、损坏、超限、不可读、非普通与身份未知锁绝不凭年龄删除，且给出脱敏可操作分类', async (t) => {
  const layout = scratchLayout(t, 'existing-unverifiable');
  const ancient = new Date(Date.now() - 24 * 60 * 60_000);
  const fastOpts = { waitMs: 120, transientWaitMs: 80, pollMs: 10 };

  // 1. Empty 0-byte repo lock with 24h-old mtime -> NEVER deleted, classified `empty_lock`.
  writeFileSync(layout.lockPath, '');
  utimesSync(layout.lockPath, ancient, ancient);
  let err: unknown;
  try { await withRepoLock(layout, async () => {}, fastOpts); } catch (e) { err = e; }
  const emptyErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'empty_lock');
  assert.equal(emptyErr.detail.bytes, 0);
  assert.doesNotMatch(emptyErr.message, /权限/);
  assert.equal(existsSync(layout.lockPath) && statSync(layout.lockPath).size === 0, true, '空锁必须原样保留');
  unlinkSync(layout.lockPath);

  // 2. Corrupt lock containing raw secret-like text -> NEVER deleted, raw content NOT leaked!
  const secretGarbage = '{"token":"TOP_SECRET_SHOULD_NOT_ECHO","pid":"bad"';
  writeFileSync(layout.lockPath, secretGarbage);
  utimesSync(layout.lockPath, ancient, ancient);
  try { await withRepoLock(layout, async () => {}, fastOpts); } catch (e) { err = e; }
  const corruptErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'corrupt_lock');
  assert.doesNotMatch(corruptErr.message, /TOP_SECRET_SHOULD_NOT_ECHO/, '错误信息必须脱敏不回显损坏原文');
  assert.doesNotMatch(corruptErr.message, /权限/);
  assert.equal(readFileSync(layout.lockPath, 'utf8'), secretGarbage, '损坏锁原样保留');
  unlinkSync(layout.lockPath);

  // 3. Oversized lock -> NEVER deleted, classified `corrupt_lock`.
  writeFileSync(layout.lockPath, 'x'.repeat(20_000));
  try { await withRepoLock(layout, async () => {}, fastOpts); } catch (e) { err = e; }
  assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'corrupt_lock');
  assert.equal(statSync(layout.lockPath).size, 20_000);
  unlinkSync(layout.lockPath);

  // 4. Non-regular lock: directory AND symlink/junction -> NEVER followed, NEVER deleted!
  mkdirSync(layout.lockPath);
  try { await withRepoLock(layout, async () => {}, fastOpts); } catch (e) { err = e; }
  const dirErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'non_regular_lock');
  assert.equal(dirErr.detail.entryType, 'directory');
  assert.equal(lstatSync(layout.lockPath).isDirectory(), true);
  rmdirSync(layout.lockPath);

  const outsideTarget = join(layout.repoRoot, 'outside-target');
  if (isWindows) {
    mkdirSync(outsideTarget);
    symlinkSync(outsideTarget, layout.lockPath, 'junction');
  } else {
    writeFileSync(outsideTarget, 'precious-target');
    symlinkSync(outsideTarget, layout.lockPath);
  }
  try { await withRepoLock(layout, async () => {}, fastOpts); } catch (e) { err = e; }
  const linkErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'non_regular_lock');
  assert.equal(linkErr.detail.entryType, 'symlink');
  assert.equal(lstatSync(layout.lockPath).isSymbolicLink(), true, '符号链接绝不被删除');
  removeLinkSafe(layout.lockPath);
  rmSync(outsideTarget, { recursive: true, force: true });

  // 5. Read error: EIO (never guessed as permission error!) and EACCES (explicit permission error).
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 't', pid: process.pid, start: 's', at: Date.now() })}\n`);
  try {
    await withRepoLock(layout, async () => {}, {
      ...fastOpts,
      fs: {
        openSync(p, flags, mode) {
          if (p === layout.lockPath) throw errno('EIO');
          return defaultExclusiveFileFs.openSync(p, flags, mode);
        },
      },
    });
  } catch (e) { err = e; }
  const eioErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'read_error');
  assert.equal(eioErr.detail.errno, 'EIO');
  assert.match(eioErr.message, /不能推断为权限问题/);
  assert.equal(existsSync(layout.lockPath), true);

  if (!isWindows && !isRoot) {
    chmodSync(layout.lockPath, 0o000);
    t.after(() => { try { chmodSync(layout.lockPath, 0o600); } catch { /* ignore */ } });
    try { await withRepoLock(layout, async () => {}, fastOpts); } catch (e) { err = e; }
    const eaccesErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'read_error');
    assert.equal(eaccesErr.detail.errno, 'EACCES');
    assert.equal(existsSync(layout.lockPath), true);
    chmodSync(layout.lockPath, 0o600);
  }
  unlinkSync(layout.lockPath);

  // 6. Unknown holder identity (even with ancient timestamp):
  //    (a) pidAlive returns undefined (EPERM), (b) start === null, (c) processStart returns undefined.
  const unknownCases: Array<{
    record: Record<string, unknown>;
    probe: { pidAlive: (pid: number) => boolean | undefined; processStart: (pid: number) => string | undefined };
    reason: string;
  }> = [
    {
      record: { token: 'u1', pid: 42424, at: Date.now() - 86_400_000 },
      probe: { pidAlive: () => undefined, processStart: () => undefined },
      reason: 'pid_probe_unavailable',
    },
    {
      record: { token: 'u2', pid: process.pid, start: null, at: Date.now() - 86_400_000 },
      probe: { pidAlive: () => true, processStart: () => 'live-start' },
      reason: 'missing_start_identity',
    },
    {
      record: { token: 'u3', pid: process.pid, start: 'recorded-start', at: Date.now() - 86_400_000 },
      probe: { pidAlive: () => true, processStart: () => undefined },
      reason: 'process_start_unavailable',
    },
  ];
  for (const uc of unknownCases) {
    writeFileSync(layout.lockPath, `${JSON.stringify(uc.record)}\n`);
    try {
      await withRepoLock(layout, async () => {}, { ...fastOpts, probe: uc.probe });
    } catch (e) { err = e; }
    const uErr = assertWorkspaceError(err, 'WORKSPACE_LOCK_TIMEOUT', 'unknown_holder');
    assert.equal(uErr.detail.identityReason, uc.reason);
    assert.doesNotMatch(uErr.message, /权限/);
    assert.equal(existsSync(layout.lockPath), true, `${uc.reason} 锁绝不能按年龄删除`);
    unlinkSync(layout.lockPath);
  }

  // 7. Same protection for execution leases (`.leases/<key>.json`): empty, corrupt, key_mismatch, non_regular, EIO, unknown_holder.
  const key = 'lease-guard';
  const leasePath = leasePathOf(layout.worktreesRoot, key);

  writeFileSync(leasePath, '');
  try { await claimLease(layout, key, makeLease(key), fastOpts); } catch (e) { err = e; }
  assertWorkspaceError(err, 'WORKSPACE_BUSY', 'empty_lock');
  assert.equal(statSync(leasePath).size, 0);
  unlinkSync(leasePath);

  writeFileSync(leasePath, '{broken');
  try { await claimLease(layout, key, makeLease(key), fastOpts); } catch (e) { err = e; }
  assertWorkspaceError(err, 'WORKSPACE_BUSY', 'corrupt_lock');
  assert.equal(readFileSync(leasePath, 'utf8'), '{broken');
  unlinkSync(leasePath);

  writeFileSync(leasePath, JSON.stringify(makeLease('other-key')));
  try { await claimLease(layout, key, makeLease(key), fastOpts); } catch (e) { err = e; }
  assertWorkspaceError(err, 'WORKSPACE_BUSY', 'key_mismatch');
  unlinkSync(leasePath);

  mkdirSync(leasePath);
  try { await claimLease(layout, key, makeLease(key), fastOpts); } catch (e) { err = e; }
  assertWorkspaceError(err, 'WORKSPACE_BUSY', 'non_regular_lock');
  rmdirSync(leasePath);

  writeFileSync(leasePath, JSON.stringify(makeLease(key, { managed: true, pid_start: 'known-start' })));
  try {
    await claimLease(layout, key, makeLease(key), {
      ...fastOpts,
      probe: { pidAlive: () => true, processStart: () => undefined },
    });
  } catch (e) { err = e; }
  assertWorkspaceError(err, 'WORKSPACE_BUSY', 'unknown_holder');
  assert.equal(existsSync(leasePath), true);
  unlinkSync(leasePath);
});

test('新旧格式判定与短暂写入兼容：旧节点 wx 正在写入 0 字节时有界等待并平滑过渡，活跃/失效/重用 PID 准确区分', async (t) => {
  const layout = scratchLayout(t, 'formats-transient');

  // 1. Pure unit checks of new & legacy lock evaluation.
  const now = 10_000_000;
  const liveProbe = { pidAlive: () => true, processStart: () => 'start-A' };
  const deadProbe = { pidAlive: () => false, processStart: () => undefined };
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, at: now - 1000 }, now, liveProbe, 5000), { kind: 'active' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, at: now - 6000 }, now, liveProbe, 5000), { kind: 'stale', reason: 'legacy-timeout' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, start: 'start-A', at: now - 999_999 }, now, liveProbe, 5000), { kind: 'active' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, start: 'start-OLD', at: now - 10 }, now, liveProbe, 5000), { kind: 'stale', reason: 'reused-pid' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, start: 'start-A', at: now - 10 }, now, deadProbe, 5000), { kind: 'stale', reason: 'dead-process' });

  // 2. Legacy `wx` writer creates 0-byte lock, completes write 80ms later, then releases 60ms later.
  writeFileSync(layout.lockPath, '');
  const legacyWriter = (async () => {
    await sleep(80);
    writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'legacy-writer', pid: process.pid, at: Date.now() })}\n`);
    await sleep(60);
    unlinkSync(layout.lockPath);
  })();
  let acquiredAfterTransient = false;
  await withRepoLock(layout, async () => { acquiredAfterTransient = true; }, { transientWaitMs: 2_000, waitMs: 5_000, pollMs: 15 });
  await legacyWriter;
  assert.equal(acquiredAfterTransient, true, '短暂写入窗口内等待旧节点写完并释放后成功拿锁');

  // 3. Reused-PID lock is reclaimed immediately.
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'reused-holder', pid: process.pid, start: 'previous-boot-start', at: Date.now() })}\n`);
  let reclaimedReused = false;
  await withRepoLock(layout, async () => { reclaimedReused = true; }, {
    probe: { pidAlive: () => true, processStart: () => 'current-boot-start' },
  });
  assert.equal(reclaimedReused, true);
  assert.equal(existsSync(layout.lockPath), false);

  // 4. Lease transient write compatibility: 0-byte lease becomes active lease within transient window -> active_holder!
  const key = 'transient-lease';
  const leasePath = leasePathOf(layout.worktreesRoot, key);
  writeFileSync(leasePath, '');
  const activeLease = makeLease(key, { lease_id: 'active-writer-lease' });
  const leaseWriter = (async () => {
    await sleep(70);
    writeFileSync(leasePath, `${JSON.stringify(activeLease, null, 2)}\n`);
  })();
  let leaseErr: unknown;
  try {
    await claimLease(layout, key, makeLease(key), { transientWaitMs: 2_000, pollMs: 15 });
  } catch (e) { leaseErr = e; }
  await leaseWriter;
  const activeErr = assertWorkspaceError(leaseErr, 'WORKSPACE_BUSY', 'active_holder');
  assert.equal(activeErr.detail.leaseId, 'active-writer-lease');
  assert.match(activeErr.message, /还在生效的执行租约/);
});

test('替换后不误释放：锁或租约在持有期间被他人或非普通文件替换，退出时绝不删除替换者', async (t) => {
  const layout = scratchLayout(t, 'no-wrong-release');

  // 1. Repo lock replaced by another holder's valid lock.
  const otherLock = `${JSON.stringify({ token: 'successor-token', pid: process.pid, start: 'other', at: Date.now() })}\n`;
  await withRepoLock(layout, async () => {
    unlinkSync(layout.lockPath);
    writeFileSync(layout.lockPath, otherLock);
  });
  assert.equal(readFileSync(layout.lockPath, 'utf8'), otherLock, '替换后的后继锁未被原持有者误删');
  unlinkSync(layout.lockPath);

  // 2. Repo lock replaced by a symlink -> never followed, never deleted!
  const sentinel = join(layout.repoRoot, 'sentinel');
  if (isWindows) {
    mkdirSync(sentinel);
  } else {
    writeFileSync(sentinel, 'keep');
  }
  await withRepoLock(layout, async () => {
    unlinkSync(layout.lockPath);
    symlinkSync(sentinel, layout.lockPath, isWindows ? 'junction' : 'file');
  });
  assert.equal(lstatSync(layout.lockPath).isSymbolicLink(), true, '替换为符号链接时不被误删');
  assert.equal(existsSync(sentinel), true);
  removeLinkSafe(layout.lockPath);
  rmSync(sentinel, { recursive: true, force: true });

  // 3. Release workspace does not remove a lease replaced concurrently (tested end-to-end if git exists).
  if (!noGit) {
    const repo = scratchRepo(t, 'replace-lease-release');
    const ws = await acquireWorkspace({ repoRoot: repo.dir, key: 'rep-1' }, { owner: 'first' });
    const leasePath = leasePathOf(ws.worktreesRoot, ws.key);
    const replacement = makeLease(ws.key, { lease_id: 'replacement-lease', owner: 'second' });
    // Release with original leaseId after replacement must fail LEASE_MISMATCH and leave replacement untouched.
    unlinkSync(leasePath);
    await writeLeaseFile(leasePath, replacement);
    await assert.rejects(() => releaseWorkspace(ws, { mode: 'keep' }), (e) => e instanceof WorkspaceError && e.code === 'LEASE_MISMATCH');
    assert.equal((await inspectWorkspace({ repoRoot: repo.dir, key: ws.key })).lease?.leaseId, 'replacement-lease');
    unlinkSync(leasePath);
  }
});

test('并发竞争与跨进程互斥：同机多调用方和多进程竞争无双重进入，失效锁并发接管仅一胜者', async (t) => {
  const layout = scratchLayout(t, 'concurrency');

  // 1. In-process 12-way contention on fresh lock -> strict mutual exclusion (maxActive === 1).
  let active = 0;
  let maxActive = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: 12 }, (_, idx) =>
    withRepoLock(layout, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(idx % 3 === 0 ? 12 : 5);
      completed += 1;
      active -= 1;
    }, { pollMs: 5 }),
  ));
  assert.equal(maxActive, 1, '绝不允许双重进入');
  assert.equal(completed, 12);
  assert.equal(existsSync(layout.lockPath), false);
  assert.equal(existsSync(`${layout.lockPath}.reclaim`), false);

  // 2. Concurrent stale-lease takeover (8 contenders on 1 dead lease): EXACTLY 1 wins, 7 get WORKSPACE_BUSY!
  const staleKey = 'stale-race';
  const staleLeasePath = leasePathOf(layout.worktreesRoot, staleKey);
  writeFileSync(staleLeasePath, JSON.stringify(makeLease(staleKey, { pid: deadPid(), lease_id: 'dead-lease' })));
  const leaseRaces = await Promise.allSettled(
    Array.from({ length: 8 }, (_, idx) =>
      claimLease(layout, staleKey, makeLease(staleKey, { lease_id: `winner-${idx}`, owner: `c-${idx}` }), { pollMs: 5 }),
    ),
  );
  const won = leaseRaces.filter((r) => r.status === 'fulfilled');
  const rejected = leaseRaces.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1, `stale lease 并发接管必须恰好 1 个胜出，实际 ${won.length}`);
  assert.equal(rejected.length, 7);
  for (const r of rejected) {
    assertWorkspaceError((r as PromiseRejectedResult).reason, 'WORKSPACE_BUSY');
  }
  assert.equal(existsSync(`${staleLeasePath}.reclaim`), false);

  // 3. Real multi-process contention starting from a DEAD lock (6 independent child processes!).
  //    Each child acquires `withRepoLock`, creates a sentinel file inside the critical section with `wx`
  //    (which immediately fails if two processes EVER overlap!), holds 25ms, removes sentinel, appends log.
  const gone = deadPid();
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'dead-initial', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
  const modUrl = pathToFileURL(join(import.meta.dirname, '..', 'node', 'worktree-lock.ts')).href;
  const activeMarker = join(layout.repoRoot, 'inside-critical-section');
  const transcript = join(layout.repoRoot, 'transcript.log');
  const childScript = `
    import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { withRepoLock } = await import(${JSON.stringify(modUrl)});
    const layout = ${JSON.stringify(layout)};
    await withRepoLock(layout, async () => {
      writeFileSync(${JSON.stringify(activeMarker)}, String(process.pid), { flag: 'wx' });
      appendFileSync(${JSON.stringify(transcript)}, 'ENTER:' + process.pid + '\\n');
      await sleep(25);
      appendFileSync(${JSON.stringify(transcript)}, 'EXIT:' + process.pid + '\\n');
      unlinkSync(${JSON.stringify(activeMarker)});
    }, { pollMs: 10 });
  `;

  const children = Array.from({ length: 6 }, () => new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (code) => resolve({ code, stderr }));
  }));
  const results = await Promise.all(children);
  for (const r of results) {
    assert.equal(r.code, 0, `跨进程竞争子进程失败（若出现 EEXIST 说明发生双重进入）：${r.stderr}`);
  }
  const lines = readFileSync(transcript, 'utf8').trim().split('\n');
  assert.equal(lines.length, 12, '6 个进程各有一对 ENTER/EXIT');
  for (let i = 0; i < lines.length; i += 2) {
    const enterPid = lines[i]!.replace(/^ENTER:/, '');
    const exitPid = lines[i + 1]!.replace(/^EXIT:/, '');
    assert.equal(enterPid, exitPid, `第 ${i / 2} 段临界区未成对闭合：${lines[i]} / ${lines[i + 1]}`);
  }
  assert.equal(existsSync(layout.lockPath), false);
  assert.equal(existsSync(`${layout.lockPath}.reclaim`), false);
  assert.deepEqual(readdirSync(layout.commonDir).filter((n) => n.endsWith('.tmp')), []);
});

test('pruneStaleLeases：保留空/非普通/不可读租约并如实计入 unreadable，同时清理死进程孤立 .tmp', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'prune-unreadable-and-tmp');
  const ws = await acquireWorkspace({ repoRoot: repo.dir, key: 'alive-1' }, { owner: 'live' });
  const leasesDir = join(ws.worktreesRoot, '.leases');

  writeFileSync(join(leasesDir, 'empty-key.json'), '');
  mkdirSync(join(leasesDir, 'dir-key.json'));
  const deadTmp = join(leasesDir, `stale-key.json.${deadPid()}.44444444-4444-4444-8444-444444444444.tmp`);
  writeFileSync(deadTmp, '{"abandoned":true');
  const liveTmp = join(leasesDir, `alive-1.json.${process.pid}.55555555-5555-4555-8555-555555555555.tmp`);
  writeFileSync(liveTmp, '{"inflight":true');

  const pruned = await pruneStaleLeases(repo.dir);
  assert.ok(pruned.unreadable.includes('empty-key'), `expected empty-key in unreadable: ${JSON.stringify(pruned)}`);
  assert.ok(pruned.unreadable.includes('dir-key'), `expected dir-key in unreadable: ${JSON.stringify(pruned)}`);
  assert.equal(existsSync(join(leasesDir, 'empty-key.json')), true, '空租约原样保留');
  assert.equal(lstatSync(join(leasesDir, 'dir-key.json')).isDirectory(), true, '目录租约原样保留');
  assert.equal(existsSync(deadTmp), false, '已退出进程的孤立 .tmp 已被清理');
  assert.equal(existsSync(liveTmp), true, '活跃进程的 .tmp 原样保留');
  assert.equal(inspectLockFile(join(leasesDir, 'empty-key.json')).kind, 'empty');

  unlinkSync(liveTmp);
  rmdirSync(join(leasesDir, 'dir-key.json'));
  unlinkSync(join(leasesDir, 'empty-key.json'));
  await releaseWorkspace(ws, { mode: 'keep' });
});

test('端到端阻塞与恢复：预存 0 字节元数据锁在有界窗口内报错、保留空锁、回滚刚拿的租约；人工清锁后重试成功', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'e2e-empty-lock');
  const lockPath = join(repo.dir, '.git', 'tycho-worktrees.lock');
  writeFileSync(lockPath, '');

  const startedAt = Date.now();
  let caught: unknown;
  try {
    await acquireWorkspace({ repoRoot: repo.dir, key: 'blocked-by-empty' }, { owner: 'round-1' });
  } catch (error) {
    caught = error;
  }
  const elapsedMs = Date.now() - startedAt;
  const err = assertWorkspaceError(caught, 'WORKSPACE_LOCK_TIMEOUT', 'empty_lock');
  assert.equal(err.detail.bytes, 0);
  assert.ok(elapsedMs < 15_000, `预存空锁应在短暂窗口内返回而非卡满 300s（实测 ${elapsedMs}ms）`);
  assert.equal(existsSync(lockPath) && statSync(lockPath).size === 0, true, '绝不自动删除预存空锁');
  assert.equal((await inspectWorkspace({ repoRoot: repo.dir, key: 'blocked-by-empty' })).lease, null, '失败回滚已释放刚拿的工作区租约');

  // After operator verifies no active process and removes the 0-byte lock, next retry succeeds cleanly.
  unlinkSync(lockPath);
  const recovered = await acquireWorkspace({ repoRoot: repo.dir, key: 'blocked-by-empty' }, { owner: 'round-2' });
  assert.equal(recovered.created, true);
  assert.equal(existsSync(lockPath), false);
  await releaseWorkspace(recovered, { mode: 'keep' });
});

test('接管守卫 .reclaim：死进程遗留的 .reclaim 可安全清理，损坏或非普通 .reclaim 绝不自动删除', async (t) => {
  const layout = scratchLayout(t, 'reclaim-guard');
  const gone = deadPid();
  const staleLock = `${JSON.stringify({ token: 'stale-main', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`;
  const reclaimPath = `${layout.lockPath}.reclaim`;

  // 1. Dead-PID `.reclaim` does not wedge takeover.
  writeFileSync(layout.lockPath, staleLock);
  writeFileSync(reclaimPath, `${JSON.stringify({ token: 'dead-reclaim', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
  let ran = false;
  await withRepoLock(layout, async () => { ran = true; }, { pollMs: 10 });
  assert.equal(ran, true);
  assert.equal(existsSync(layout.lockPath), false);
  assert.equal(existsSync(reclaimPath), false);

  // 2. Empty `.reclaim` is never auto-deleted and times out cleanly within transientWaitMs (not full waitMs).
  writeFileSync(layout.lockPath, staleLock);
  writeFileSync(reclaimPath, '');
  let caught: unknown;
  try {
    await withRepoLock(layout, async () => {}, { waitMs: 5_000, transientWaitMs: 80, pollMs: 10 });
  } catch (error) {
    caught = error;
  }
  assertWorkspaceError(caught, 'WORKSPACE_LOCK_TIMEOUT', 'empty_lock');
  assert.equal(existsSync(reclaimPath) && statSync(reclaimPath).size === 0, true);
  assert.equal(existsSync(layout.lockPath), true);
  unlinkSync(reclaimPath);
  unlinkSync(layout.lockPath);
});

