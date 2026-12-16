// Guards `node/exclusive-file.ts`, `node/worktree-lock.ts`, and `node/thread-worktree.ts` against:
//   - leaving 0-byte or truncated canonical lock/lease files on write failure (ENOSPC, EDQUOT,
//     EFBIG, EIO, short write, fsync failure) or mid-write interruption;
//   - falling back to overwriting `rename` when hard links are unsupported;
//   - deleting pre-existing empty, corrupt, unreadable, non-regular, or unknown-holder locks
//     by age or guesswork, or misdiagnosing I/O, disk-space, or unknown-process failures as
//     permission errors;
//   - mistaking a deadline before takeover for a busy guard or losing the last lock observation;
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
import { pidAlive, processStart } from '../service/lock.ts';
import {
  claimLease,
  cleanupDeadTempFiles,
  createExclusiveFile,
  defaultExclusiveFileFs,
  evaluateLeaseRecord,
  evaluateLockRecord,
  formatSafeTimestamp,
  inspectLockFile,
  leasePathOf,
  parseLease,
  parseLock,
  pruneStaleLeaseFile,
  releaseLeaseFile,
  releaseLockFile,
  removeClaimIfUnchanged,
  sanitizeDiagnosticLabel,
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
  const lockEntries = readdirSync(join(repo.dir, '.git')).filter((n) => n.startsWith('tycho-worktrees.lock'));
  assert.deepEqual(
    lockEntries.filter((n) => n !== 'tycho-worktrees.lock.guard'),
    [],
    `除稳定 inode 的 0 字节 .guard 外不得留下正式锁或 .tmp：${JSON.stringify(lockEntries)}`,
  );
  if (lockEntries.includes('tycho-worktrees.lock.guard')) {
    assert.equal(statSync(join(repo.dir, '.git', 'tycho-worktrees.lock.guard')).size, 0);
  }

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

  // Slow fsync + poll sleep crossing waitMs before transientWaitMs elapses must still preserve
  // `corrupt_lock` / `empty_lock` / `read_error` instead of falling through to uncategorized BUSY.
  for (const tc of [
    { name: 'corrupt across waitMs', body: '{broken', category: 'corrupt_lock', injectEio: false },
    { name: 'empty across waitMs', body: '', category: 'empty_lock', injectEio: false },
    { name: 'read_error across waitMs', body: '{broken', category: 'read_error', injectEio: true },
  ] as const) {
    writeFileSync(leasePath, tc.body);
    let syntheticClock = 1_000_000;
    let nowCalls = 0;
    let boundaryErr: unknown;
    try {
      await claimLease(layout, key, makeLease(key), {
        waitMs: 120,
        transientWaitMs: 80,
        pollMs: 10,
        now() {
          nowCalls += 1;
          // 1: started=0, 2: while check=0, 3: currentNow=110 (<120, transient=0<80), 4: next while check=125 (>=120!)
          if (nowCalls >= 4) syntheticClock = 1_000_125;
          else if (nowCalls === 3) syntheticClock = 1_000_110;
          return syntheticClock;
        },
        fs: tc.injectEio
          ? {
            openSync(p, flags, mode) {
              if (p === leasePath) throw errno('EIO');
              return defaultExclusiveFileFs.openSync(p, flags, mode);
            },
          }
          : undefined,
      });
    } catch (e) { boundaryErr = e; }
    const bErr = assertWorkspaceError(boundaryErr, 'WORKSPACE_BUSY', tc.category);
    if (tc.injectEio) assert.equal(bErr.detail.errno, 'EIO', tc.name);
  }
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

  // 1. Pure unit checks of new & legacy lock evaluation:
  //    legacy metadata locks without `start` are NEVER evicted by age while PID is alive;
  //    they are reclaimed ONLY when the recorded PID is confirmed dead.
  const now = 10_000_000;
  const liveProbe = { pidAlive: () => true, processStart: () => 'start-A' };
  const deadProbe = { pidAlive: () => false, processStart: () => undefined };
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, at: now - 1000 }, liveProbe), { kind: 'unknown_holder', reason: 'missing_start_identity' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, at: now - 86_400_000 }, liveProbe), { kind: 'unknown_holder', reason: 'missing_start_identity' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, at: now - 1000 }, deadProbe), { kind: 'stale', reason: 'dead-process' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, start: 'start-A', at: now - 999_999 }, liveProbe), { kind: 'active' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, start: 'start-OLD', at: now - 10 }, liveProbe), { kind: 'stale', reason: 'reused-pid' });
  assert.deepEqual(evaluateLockRecord({ token: 't', pid: 100, start: 'start-A', at: now - 10 }, deadProbe), { kind: 'stale', reason: 'dead-process' });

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

test('每次删除重试前重校验身份且共用 .guard 互斥：prune/release/rollback/reclaim 退避替换绝不误删新锁，无双重活跃持有者', async (t) => {
  const layout = scratchLayout(t, 'retry-verify-guard');
  const gone = deadPid();

  // 1. prune sees stale lease -> first unlinkSync throws EBUSY while another holder takes over and
  //    publishes a fresh live lease -> waking prune MUST re-verify and MUST NOT delete the new lease.
  const pruneKey = 'prune-ebusy-race';
  const prunePath = leasePathOf(layout.worktreesRoot, pruneKey);
  const staleLease = makeLease(pruneKey, { pid: gone, lease_id: 'stale-before-ebusy', owner: 'dead' });
  const freshLease = makeLease(pruneKey, { pid: process.pid, lease_id: 'replacement-live-lease', owner: 'new-holder' });
  writeFileSync(prunePath, `${JSON.stringify(staleLease, null, 2)}\n`);
  let pruneUnlinkCalls = 0;
  const pruneResult = await pruneStaleLeaseFile(prunePath, pruneKey, Date.now(), {
    removeDelaysMs: [10, 20],
    fs: {
      unlinkSync(p) {
        pruneUnlinkCalls += 1;
        if (p === prunePath && pruneUnlinkCalls === 1) {
          defaultExclusiveFileFs.unlinkSync(p);
          writeFileSync(p, `${JSON.stringify(freshLease, null, 2)}\n`);
          throw errno('EBUSY');
        }
        defaultExclusiveFileFs.unlinkSync(p);
      },
    },
  });
  assert.equal(pruneResult.outcome, 'kept', '被新租约替换后 prune 不得报告已清理');
  assert.equal(pruneUnlinkCalls, 1, '二次重试前重读已发现身份变化，绝不发起第二次 unlink');
  assert.equal(parseLease(readFileSync(prunePath, 'utf8'))?.lease_id, 'replacement-live-lease', '新租约完整保留');
  unlinkSync(prunePath);

  // 2. removeClaimIfUnchanged / releaseLeaseFile (release + rollback) / releaseLockFile:
  //    EBUSY on first unlink + replacement during backoff -> NEVER delete successor.
  const rawPath = join(layout.commonDir, 'raw-claim.lock');
  writeFileSync(rawPath, '{"v":"old"}\n');
  let rawUnlinks = 0;
  const rawRemoved = await removeClaimIfUnchanged(rawPath, '{"v":"old"}\n', {
    ...defaultExclusiveFileFs,
    unlinkSync(p) {
      rawUnlinks += 1;
      if (rawUnlinks === 1) {
        defaultExclusiveFileFs.unlinkSync(p);
        writeFileSync(p, '{"v":"successor"}\n');
        throw errno('EBUSY');
      }
      defaultExclusiveFileFs.unlinkSync(p);
    },
  });
  assert.equal(rawRemoved, false);
  assert.equal(rawUnlinks, 1);
  assert.equal(readFileSync(rawPath, 'utf8'), '{"v":"successor"}\n');
  unlinkSync(rawPath);

  const relLeaseKey = 'release-ebusy-race';
  const relLeasePath = leasePathOf(layout.worktreesRoot, relLeaseKey);
  const origLease = makeLease(relLeaseKey, { lease_id: 'orig-lease' });
  const succLease = makeLease(relLeaseKey, { lease_id: 'succ-lease' });
  writeFileSync(relLeasePath, `${JSON.stringify(origLease, null, 2)}\n`);
  let relLeaseUnlinks = 0;
  const relLeaseRes = await releaseLeaseFile(relLeasePath, relLeaseKey, 'orig-lease', {
    removeDelaysMs: [10, 20],
    fs: {
      unlinkSync(p) {
        relLeaseUnlinks += 1;
        if (relLeaseUnlinks === 1) {
          defaultExclusiveFileFs.unlinkSync(p);
          writeFileSync(p, `${JSON.stringify(succLease, null, 2)}\n`);
          throw errno('EBUSY');
        }
        defaultExclusiveFileFs.unlinkSync(p);
      },
    },
  });
  assert.equal(relLeaseRes.outcome, 'changed');
  assert.equal(relLeaseUnlinks, 1);
  assert.equal(parseLease(readFileSync(relLeasePath, 'utf8'))?.lease_id, 'succ-lease');
  unlinkSync(relLeasePath);

  const origLock = `${JSON.stringify({ token: 'orig-tok', pid: process.pid, start: 's', at: Date.now() })}\n`;
  const succLock = `${JSON.stringify({ token: 'succ-tok', pid: process.pid, start: 's', at: Date.now() })}\n`;
  writeFileSync(layout.lockPath, origLock);
  let relLockUnlinks = 0;
  const relLockRes = await releaseLockFile(layout.lockPath, 'orig-tok', {
    removeDelaysMs: [10, 20],
    fs: {
      unlinkSync(p) {
        relLockUnlinks += 1;
        if (relLockUnlinks === 1) {
          defaultExclusiveFileFs.unlinkSync(p);
          writeFileSync(p, succLock);
          throw errno('EBUSY');
        }
        defaultExclusiveFileFs.unlinkSync(p);
      },
    },
  });
  assert.equal(relLockRes.outcome, 'changed');
  assert.equal(relLockUnlinks, 1);
  assert.equal(readFileSync(layout.lockPath, 'utf8'), succLock);
  unlinkSync(layout.lockPath);

  // 3. Two+ independent processes concurrently cleaning the SAME dead `.reclaim` + dead lock.
  const reclaimPath = `${layout.lockPath}.reclaim`;
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'dead-lock-r', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
  writeFileSync(reclaimPath, `${JSON.stringify({ token: 'dead-reclaim-r', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
  const modUrl = pathToFileURL(join(import.meta.dirname, '..', 'node', 'worktree-lock.ts')).href;
  const activeMarker = join(layout.repoRoot, 'reclaim-critical-marker');
  const reclaimLog = join(layout.repoRoot, 'reclaim-transcript.log');
  const reclaimChild = `
    import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { withRepoLock } = await import(${JSON.stringify(modUrl)});
    await withRepoLock(${JSON.stringify(layout)}, async () => {
      writeFileSync(${JSON.stringify(activeMarker)}, String(process.pid), { flag: 'wx' });
      appendFileSync(${JSON.stringify(reclaimLog)}, 'ENTER:' + process.pid + '\\n');
      await sleep(20);
      appendFileSync(${JSON.stringify(reclaimLog)}, 'EXIT:' + process.pid + '\\n');
      unlinkSync(${JSON.stringify(activeMarker)});
    }, { pollMs: 10 });
  `;
  const reclaimKids = await Promise.all(Array.from({ length: 4 }, () => new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', reclaimChild], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('close', (code) => resolve({ code, stderr }));
  })));
  for (const r of reclaimKids) {
    assert.equal(r.code, 0, `并发清理同一死 .reclaim 不得失败或双进入：${r.stderr}`);
  }
  const rLines = readFileSync(reclaimLog, 'utf8').trim().split('\n');
  assert.equal(rLines.length, 8);
  for (let i = 0; i < rLines.length; i += 2) {
    assert.equal(rLines[i]!.replace(/^ENTER:/, ''), rLines[i + 1]!.replace(/^EXIT:/, ''));
  }
  assert.equal(existsSync(reclaimPath), false);
  assert.equal(existsSync(layout.lockPath), false);

  // 4. Multi-process interleaved `pruneStaleLeaseFile` + `claimLease` on the SAME stale lease,
  //    coordinated by a parent-controlled deterministic barrier (zero fixed-sleep assumptions):
  //    (a) All 6 children synchronize at READY -> GO, and the winner stays genuinely alive until
  //        parent verifies single-holder exclusivity, live PID, intact lease, and live prune = kept;
  //    (b) After explicit release -> clean sequential claim by a new live process;
  //    (c) After real owner exit without release (dead PID) -> legal sequential takeover strictly
  //        after owner death, distinguishing sequential recovery from concurrent double-holding.
  const interleaveKey = 'prune-claim-interleave';
  const interleavePath = leasePathOf(layout.worktreesRoot, interleaveKey);
  writeFileSync(interleavePath, `${JSON.stringify(makeLease(interleaveKey, { pid: gone, lease_id: 'stale-interleave' }), null, 2)}\n`);
  const lockModUrl = pathToFileURL(join(import.meta.dirname, '..', 'service', 'lock.ts')).href;
  const claimScript = `
    const { processStart } = await import(${JSON.stringify(lockModUrl)});
    const { claimLease, releaseLeaseFile } = await import(${JSON.stringify(modUrl)});
    const id = 'winner-' + process.pid + '-' + process.env.IDX;
    const myStart = processStart(process.pid) ?? null;
    const linesQueue = [];
    let pending = '';
    let ended = false;
    let notify = null;
    process.stdin.on('data', (chunk) => {
      pending += String(chunk);
      const parts = pending.split(/\\r?\\n/);
      pending = parts.pop() ?? '';
      for (const p of parts) linesQueue.push(p);
      if (notify) { const fn = notify; notify = null; fn(); }
    });
    process.stdin.on('end', () => {
      if (pending) { linesQueue.push(pending); pending = ''; }
      ended = true;
      if (notify) { const fn = notify; notify = null; fn(); }
    });
    const waitCmd = async (expected) => {
      for (;;) {
        while (linesQueue.length > 0) {
          const line = linesQueue.shift();
          if (expected.includes(line)) return line;
        }
        if (ended) return 'EOF';
        await new Promise((r) => { notify = r; });
      }
    };
    process.stdout.write('READY\\n');
    if (await waitCmd(['GO']) !== 'GO') process.exit(3);
    try {
      await claimLease(${JSON.stringify(layout)}, ${JSON.stringify(interleaveKey)}, {
        managed: true,
        workspace_key: ${JSON.stringify(interleaveKey)},
        lease_id: id,
        owner: 'claim-' + process.env.IDX,
        pid: process.pid,
        pid_start: myStart,
        generation: 0,
        acquired_at: Date.now(),
        expires_at: Date.now() + 60_000,
      }, { pollMs: 10 });
      process.stdout.write('OUTCOME:' + JSON.stringify({ kind: 'WON', id, pid: process.pid, at: Date.now() }) + '\\n');
      const cmd = await waitCmd(['RELEASE_AND_EXIT', 'EXIT_NO_RELEASE']);
      if (cmd === 'RELEASE_AND_EXIT') {
        await releaseLeaseFile(${JSON.stringify(interleavePath)}, ${JSON.stringify(interleaveKey)}, id, { pollMs: 10 });
      }
      process.exit(0);
    } catch (e) {
      if (e?.code === 'WORKSPACE_BUSY') {
        process.stdout.write('OUTCOME:' + JSON.stringify({ kind: 'BUSY', holderPid: e?.detail?.pid ?? null, at: Date.now() }) + '\\n');
        process.exit(0);
      }
      console.error(e);
      process.exit(2);
    }
  `;
  const pruneScript = `
    const { pruneStaleLeaseFile } = await import(${JSON.stringify(modUrl)});
    let buf = '';
    const goReady = new Promise((resolve) => {
      process.stdin.on('data', (c) => { buf += String(c); if (buf.includes('GO')) resolve(); });
      process.stdin.on('end', resolve);
    });
    process.stdout.write('READY\\n');
    await goReady;
    const res = await pruneStaleLeaseFile(${JSON.stringify(interleavePath)}, ${JSON.stringify(interleaveKey)}, Date.now(), { pollMs: 10 });
    process.stdout.write('OUTCOME:' + JSON.stringify({
      kind: 'PRUNE',
      outcome: res.outcome,
      prunedLeaseId: res.outcome === 'pruned' ? res.record.lease_id : null,
      reason: res.outcome === 'pruned' ? res.reason : null,
      at: Date.now(),
    }) + '\\n');
    process.exit(0);
  `;
  type BarrierOutcome =
    | { kind: 'WON'; id: string; pid: number; at: number }
    | { kind: 'BUSY'; holderPid: number | null; at: number }
    | { kind: 'PRUNE'; outcome: string; prunedLeaseId: string | null; reason: string | null; at: number };
  const liveBarrierKids: Array<ReturnType<typeof spawn>> = [];
  t.after(() => {
    for (const child of liveBarrierKids) {
      if (child.exitCode === null && !child.killed) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  });
  const spawnBarrierChild = (script: string, extraEnv: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
    });
    liveBarrierKids.push(child);
    let resolveReady!: () => void;
    let resolveOutcome!: (o: BarrierOutcome | null) => void;
    const ready = new Promise<void>((r) => { resolveReady = r; });
    const outcomeReady = new Promise<BarrierOutcome | null>((r) => { resolveOutcome = r; });
    let buf = '';
    let stderr = '';
    let parsedOutcome: BarrierOutcome | null = null;
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === 'READY') resolveReady();
        else if (line.startsWith('OUTCOME:')) {
          parsedOutcome = JSON.parse(line.slice('OUTCOME:'.length)) as BarrierOutcome;
          resolveOutcome(parsedOutcome);
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const closed = new Promise<{ code: number | null; stderr: string; closedAt: number; outcome: BarrierOutcome | null }>((resolve) => {
      child.on('close', (code) => {
        resolveReady();
        resolveOutcome(parsedOutcome);
        resolve({ code, stderr, closedAt: Date.now(), outcome: parsedOutcome });
      });
    });
    return { child, ready, outcomeReady, closed, getStderr: () => stderr };
  };

  // Phase 4a: 4 claimants + 2 pruners released simultaneously at READY -> GO while winner stays alive.
  const claimants = [0, 1, 2, 3].map((i) => spawnBarrierChild(claimScript, { IDX: String(i) }));
  const pruners = [0, 1].map((i) => spawnBarrierChild(pruneScript, { IDX: String(i) }));
  const phaseA = [...claimants, ...pruners];
  await Promise.all(phaseA.map((p) => p.ready));
  for (const p of phaseA) p.child.stdin.write('GO\n');
  const outcomes = await Promise.all(phaseA.map((p) => p.outcomeReady));
  const claimOutcomes = outcomes.slice(0, 4);
  const pruneOutcomes = outcomes.slice(4);

  const winnerPairs = claimants
    .map((proc, i) => ({ proc, outcome: claimOutcomes[i] }))
    .filter((entry): entry is { proc: (typeof claimants)[number]; outcome: Extract<BarrierOutcome, { kind: 'WON' }> } =>
      entry.outcome?.kind === 'WON');
  assert.equal(
    winnerPairs.length,
    1,
    `活跃持有者在世时 prune 与 claimLease 交错竞争只能有 1 个胜出：${JSON.stringify(outcomes)} stderr=${phaseA.map((p) => p.getStderr()).join('|')}`,
  );
  const busyOutcomes = claimOutcomes.filter((o) => o?.kind === 'BUSY');
  assert.equal(busyOutcomes.length, 3, `其余 3 个并发申请必须收到 WORKSPACE_BUSY：${JSON.stringify(claimOutcomes)}`);

  const firstWinner = winnerPairs[0]!;
  assert.equal(pidAlive(firstWinner.outcome.pid), true, '胜出进程在核验期间必须真实存活');
  const liveSurvivor = parseLease(readFileSync(interleavePath, 'utf8'));
  assert.equal(liveSurvivor?.lease_id, firstWinner.outcome.id, '活跃胜出者租约必须完好留在盘上');
  assert.equal(liveSurvivor?.pid, firstWinner.outcome.pid);
  for (const po of pruneOutcomes) {
    assert.equal(po?.kind, 'PRUNE', `prune 子进程异常：${JSON.stringify(po)}`);
    if (po.outcome === 'pruned') {
      assert.equal(po.prunedLeaseId, 'stale-interleave', 'prune 只能清理初始死租约，绝不能误删在世胜出者的新租约');
    }
  }
  const extraLivePrune = await pruneStaleLeaseFile(interleavePath, interleaveKey, Date.now(), { pollMs: 10 });
  assert.equal(extraLivePrune.outcome, 'kept', '胜出进程存活期间再次 prune 必须保留其租约');
  assert.equal(parseLease(readFileSync(interleavePath, 'utf8'))?.lease_id, firstWinner.outcome.id);

  // Wait for non-winners + pruners to exit cleanly while winner still holds lease.
  const nonWinnersClosed = await Promise.all([
    ...claimants.filter((p) => p !== firstWinner.proc).map((p) => p.closed),
    ...pruners.map((p) => p.closed),
  ]);
  for (const r of nonWinnersClosed) {
    assert.equal(r.code, 0, `非胜出或 prune 子进程异常退出：${r.stderr}`);
  }

  // Phase 4b: Winner performs legal release and exits -> next live claimant cleanly acquires.
  firstWinner.proc.child.stdin.end('RELEASE_AND_EXIT\n');
  const firstClosed = await firstWinner.proc.closed;
  assert.equal(firstClosed.code, 0, `首任胜出者合法释放失败：${firstClosed.stderr}`);
  assert.equal(existsSync(interleavePath), false, '首任胜出者合法释放后租约已清理');

  const secondClaimant = spawnBarrierChild(claimScript, { IDX: 'after-release' });
  await secondClaimant.ready;
  secondClaimant.child.stdin.write('GO\n');
  const secondOutcome = await secondClaimant.outcomeReady;
  assert.equal(secondOutcome?.kind, 'WON', `合法释放后继任者应成功拿租约：${JSON.stringify(secondOutcome)}`);
  if (secondOutcome?.kind !== 'WON') throw new Error('unreachable');
  assert.equal(pidAlive(secondOutcome.pid), true);
  assert.equal((await pruneStaleLeaseFile(interleavePath, interleaveKey, Date.now(), { pollMs: 10 })).outcome, 'kept');

  // Phase 4c: Second live owner exits WITHOUT releasing (simulated crash / real process death) ->
  //           strictly AFTER owner death is confirmed, a third claimant legally takes over.
  secondClaimant.child.stdin.end('EXIT_NO_RELEASE\n');
  const secondClosed = await secondClaimant.closed;
  assert.equal(secondClosed.code, 0, `模拟持有者未释放退出失败：${secondClosed.stderr}`);
  assert.equal(pidAlive(secondOutcome.pid), false, '第二任持有者必须已真实退出');
  assert.equal(parseLease(readFileSync(interleavePath, 'utf8'))?.lease_id, secondOutcome.id, '崩溃未释放时遗留租约仍在盘上');

  const thirdClaimant = spawnBarrierChild(claimScript, { IDX: 'after-death' });
  await thirdClaimant.ready;
  thirdClaimant.child.stdin.write('GO\n');
  const thirdOutcome = await thirdClaimant.outcomeReady;
  assert.equal(thirdOutcome?.kind, 'WON', `持有者真实死亡后继任者应合法接管：${JSON.stringify(thirdOutcome)}`);
  if (thirdOutcome?.kind !== 'WON') throw new Error('unreachable');
  assert.ok(thirdOutcome.at >= secondClosed.closedAt - 5, '合法接管仅发生在前任真实退出之后，绝非并发双持');
  assert.equal(parseLease(readFileSync(interleavePath, 'utf8'))?.lease_id, thirdOutcome.id);
  thirdClaimant.child.stdin.end('RELEASE_AND_EXIT\n');
  const thirdClosed = await thirdClaimant.closed;
  assert.equal(thirdClosed.code, 0, `第三任释放失败：${thirdClosed.stderr}`);
  assert.equal(existsSync(interleavePath), false);

  // 5. Corrupt or non-regular `.guard` file is never overwritten or deleted.
  const corruptGuardLayout = scratchLayout(t, 'corrupt-guard');
  writeFileSync(corruptGuardLayout.lockPath, `${JSON.stringify({ token: 'dead-g', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
  const guardFile = `${corruptGuardLayout.lockPath}.guard`;
  writeFileSync(guardFile, 'not-a-sqlite-guard');
  let guardErr: unknown;
  try {
    await withRepoLock(corruptGuardLayout, async () => {}, { waitMs: 200, transientWaitMs: 80, pollMs: 10 });
  } catch (e) { guardErr = e; }
  assertWorkspaceError(guardErr, 'WORKSPACE_LOCK_TIMEOUT', 'corrupt_lock');
  assert.equal(readFileSync(guardFile, 'utf8'), 'not-a-sqlite-guard', '损坏 .guard 原样保留不覆写');
  unlinkSync(guardFile);
  mkdirSync(guardFile);
  try {
    await withRepoLock(corruptGuardLayout, async () => {}, { waitMs: 200, transientWaitMs: 80, pollMs: 10 });
  } catch (e) { guardErr = e; }
  assertWorkspaceError(guardErr, 'WORKSPACE_LOCK_TIMEOUT', 'non_regular_lock');
  assert.equal(lstatSync(guardFile).isDirectory(), true, '非普通 .guard 目录原样保留不删除');
  rmdirSync(guardFile);
  unlinkSync(corruptGuardLayout.lockPath);
});

test('发布后回读短暂 EACCES/EBUSY 有限重试恢复，不自锁不孤立锁；持久失败不误入不误删', async (t) => {
  const layout = scratchLayout(t, 'post-publish-transient');
  const gone = deadPid();

  for (const transientCode of ['EACCES', 'EBUSY'] as const) {
    // 1. withRepoLock normal publish + single transient readback error -> recovers cleanly.
    let readFaults = 0;
    let entered = false;
    await withRepoLock(layout, async () => { entered = true; }, {
      waitMs: 500,
      transientWaitMs: 300,
      pollMs: 10,
      fs: {
        openSync(p, flags, mode) {
          if (p === layout.lockPath && (flags & 3) === 0 && readFaults === 0) {
            readFaults += 1;
            throw errno(transientCode);
          }
          return defaultExclusiveFileFs.openSync(p, flags, mode);
        },
      },
    });
    assert.equal(entered, true, `normal withRepoLock ${transientCode} 应正常进入`);
    assert.equal(readFaults, 1);
    assert.equal(existsSync(layout.lockPath), false, `normal withRepoLock ${transientCode} 退出后不得留孤立锁`);

    // 2. withRepoLock reclaim publish (dead lock takeover) + single transient readback error -> recovers cleanly.
    writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'dead-rec', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
    let linked = false;
    let reclaimReadFaults = 0;
    let reclaimEntered = false;
    await withRepoLock(layout, async () => { reclaimEntered = true; }, {
      waitMs: 500,
      transientWaitMs: 300,
      pollMs: 10,
      fs: {
        linkSync(from, to) {
          defaultExclusiveFileFs.linkSync(from, to);
          if (to === layout.lockPath) linked = true;
        },
        openSync(p, flags, mode) {
          if (linked && p === layout.lockPath && (flags & 3) === 0 && reclaimReadFaults === 0) {
            reclaimReadFaults += 1;
            throw errno(transientCode);
          }
          return defaultExclusiveFileFs.openSync(p, flags, mode);
        },
      },
    });
    assert.equal(reclaimEntered, true, `reclaim withRepoLock ${transientCode} 应正常进入`);
    assert.equal(reclaimReadFaults, 1);
    assert.equal(existsSync(layout.lockPath), false);

    // 3. claimLease normal publish + single transient readback error -> succeeds cleanly.
    const key = `pub-norm-${transientCode.toLowerCase()}`;
    const leasePath = leasePathOf(layout.worktreesRoot, key);
    let leaseFaults = 0;
    const lease = makeLease(key, { lease_id: `norm-${transientCode}` });
    await claimLease(layout, key, lease, {
      transientWaitMs: 300,
      pollMs: 10,
      fs: {
        openSync(p, flags, mode) {
          if (p === leasePath && (flags & 3) === 0 && leaseFaults === 0) {
            leaseFaults += 1;
            throw errno(transientCode);
          }
          return defaultExclusiveFileFs.openSync(p, flags, mode);
        },
      },
    });
    assert.equal(leaseFaults, 1);
    assert.equal(parseLease(readFileSync(leasePath, 'utf8'))?.lease_id, `norm-${transientCode}`);
    unlinkSync(leasePath);

    // 4. claimLease reclaim publish + single transient readback error -> succeeds cleanly.
    const recKey = `pub-rec-${transientCode.toLowerCase()}`;
    const recLeasePath = leasePathOf(layout.worktreesRoot, recKey);
    writeFileSync(recLeasePath, `${JSON.stringify(makeLease(recKey, { pid: gone, lease_id: 'dead-rec-lease' }), null, 2)}\n`);
    let leaseLinked = false;
    let leaseRecFaults = 0;
    await claimLease(layout, recKey, makeLease(recKey, { lease_id: `reclaimed-${transientCode}` }), {
      transientWaitMs: 300,
      pollMs: 10,
      fs: {
        linkSync(from, to) {
          defaultExclusiveFileFs.linkSync(from, to);
          if (to === recLeasePath) leaseLinked = true;
        },
        openSync(p, flags, mode) {
          if (leaseLinked && p === recLeasePath && (flags & 3) === 0 && leaseRecFaults === 0) {
            leaseRecFaults += 1;
            throw errno(transientCode);
          }
          return defaultExclusiveFileFs.openSync(p, flags, mode);
        },
      },
    });
    assert.equal(leaseRecFaults, 1);
    assert.equal(parseLease(readFileSync(recLeasePath, 'utf8'))?.lease_id, `reclaimed-${transientCode}`);
    unlinkSync(recLeasePath);
  }

  // 5. Persistent post-publish EACCES never enters critical section and never blindly deletes unverified lock.
  let enteredOnPersistent = false;
  let persistentErr: unknown;
  try {
    await withRepoLock(layout, async () => { enteredOnPersistent = true; }, {
      waitMs: 500,
      transientWaitMs: 80,
      pollMs: 10,
      fs: {
        openSync(p, flags, mode) {
          if (p === layout.lockPath && (flags & 3) === 0) throw errno('EACCES');
          return defaultExclusiveFileFs.openSync(p, flags, mode);
        },
      },
    });
  } catch (e) { persistentErr = e; }
  assert.equal(enteredOnPersistent, false, '无法确认归属时绝不得误入临界区');
  const perr = assertWorkspaceError(persistentErr, 'WORKSPACE_LOCK_TIMEOUT', 'read_error');
  assert.equal(perr.detail.errno, 'EACCES');
  assert.equal(existsSync(layout.lockPath), true, '未核实的锁不得被盲删');
  unlinkSync(layout.lockPath);
});

test('死锁删除持久失败（EROFS/EACCES/EIO/EBUSY）均有限退避收敛并保留真实原因，故障恢复后可重试成功', async (t) => {
  const layout = scratchLayout(t, 'bounded-unlink-failures');
  const gone = deadPid();

  const cases: Array<{
    code: 'EROFS' | 'EACCES' | 'EIO' | 'EBUSY';
    expectedCategory: string;
    unlinkAttempts: number;
    forbidPermissionGuess: boolean;
  }> = [
    { code: 'EROFS', expectedCategory: 'read_only_fs', unlinkAttempts: 1, forbidPermissionGuess: true },
    { code: 'EIO', expectedCategory: 'io_error', unlinkAttempts: 1, forbidPermissionGuess: true },
    { code: 'EBUSY', expectedCategory: 'io_error', unlinkAttempts: 4, forbidPermissionGuess: true },
    { code: 'EACCES', expectedCategory: 'permission_denied', unlinkAttempts: 4, forbidPermissionGuess: false },
  ];

  // Keep the outer wall-clock ceiling real. Only fixture events spend the injected
  // deadline, so a slow identity query or disk flush cannot preempt the unlink fault.
  const probe = { pidAlive: (pid: number) => pid !== gone, processStart: () => 'fixture-start' };
  function failureAt(target: string, code: string) {
    const counts = { flush: 0, guard: 0, verify: 0, unlink: 0 };
    let clock = 0;
    const fs: Partial<ExclusiveFileFs> = {
      fsyncSync(fd) {
        counts.flush++;
        defaultExclusiveFileFs.fsyncSync(fd);
      },
      lstatSync(path) {
        clock += 10;
        if (path === target + '.guard') counts.guard++;
        if (path === target && counts.guard) counts.verify++;
        return defaultExclusiveFileFs.lstatSync(path);
      },
      unlinkSync(path) {
        if (path !== target) return defaultExclusiveFileFs.unlinkSync(path);
        counts.unlink++;
        throw errno(code);
      },
    };
    return {
      counts,
      options: { probe, now: () => clock, fs, waitMs: 500, transientWaitMs: 150, pollMs: 10, removeDelaysMs: [10, 20, 30] },
    };
  }

  function checkFailure(error: unknown, fault: ReturnType<typeof failureAt>, tc: typeof cases[number], elapsed: number) {
    const { counts } = fault;
    const trace = JSON.stringify({ injected: tc.code, counts, elapsed,
      stage: error instanceof WorkspaceError ? error.detail.stage : undefined });
    assert.ok(error instanceof WorkspaceError, trace);
    assert.equal(error.code, 'WORKSPACE_LOCK_FAILED', trace);
    assert.equal(error.detail.category, tc.expectedCategory, trace);
    assert.equal(error.detail.stage, 'unlink', trace);
    assert.equal(error.detail.errno, tc.code, trace);
    assert.equal(counts.unlink, tc.unlinkAttempts, trace);
    assert.equal(counts.flush, 1, trace);
    assert.equal(counts.guard, 1, trace);
    assert.equal(counts.verify, counts.unlink + 1, trace);
    assert.ok(elapsed < 2_000, trace);
    if (tc.forbidPermissionGuess) assert.doesNotMatch(error.message, /缺少.*权限|检查.*目录权限/);
  }

  for (const tc of cases) {
    // A. withRepoLock against dead lock with persistent unlink failure.
    writeFileSync(layout.lockPath, `${JSON.stringify({ token: `dead-${tc.code}`, pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
    const lockFault = failureAt(layout.lockPath, tc.code);
    const t0 = Date.now();
    let lockErr: unknown;
    let entered = false;
    try {
      await withRepoLock(layout, async () => { entered = true; }, lockFault.options);
    } catch (e) { lockErr = e; }
    checkFailure(lockErr, lockFault, tc, Date.now() - t0);
    assert.equal(entered, false);

    // Once fault clears, follow-up retry succeeds cleanly.
    let recoveredLock = false;
    await withRepoLock(layout, async () => { recoveredLock = true; }, { pollMs: 10, probe });
    assert.equal(recoveredLock, true, `withRepoLock ${tc.code} 恢复后应可重试成功`);
    assert.equal(existsSync(layout.lockPath), false);

    // B. claimLease against dead lease with persistent unlink failure.
    const key = `unlink-fail-${tc.code.toLowerCase()}`;
    const leasePath = leasePathOf(layout.worktreesRoot, key);
    writeFileSync(leasePath, `${JSON.stringify(makeLease(key, { pid: gone, lease_id: `dead-${tc.code}` }), null, 2)}\n`);
    const leaseFault = failureAt(leasePath, tc.code);
    const nextLease = makeLease(key, { lease_id: `new-${tc.code}` });
    const t1 = Date.now();
    let leaseErr: unknown;
    try {
      await claimLease(layout, key, nextLease, leaseFault.options);
    } catch (e) { leaseErr = e; }
    checkFailure(leaseErr, leaseFault, tc, Date.now() - t1);

    // Once fault clears, follow-up claim succeeds cleanly.
    await claimLease(layout, key, makeLease(key, { lease_id: `recovered-${tc.code}` }), { pollMs: 10, probe });
    assert.equal(parseLease(readFileSync(leasePath, 'utf8'))?.lease_id, `recovered-${tc.code}`);
    unlinkSync(leasePath);
  }

  // C. Isolated child process with default options + external hard timeout proves zero infinite spin on EROFS.
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'dead-child-erofs', pid: gone, start: 'dead', at: Date.now() - 10_000 })}\n`);
  const modUrl = pathToFileURL(join(import.meta.dirname, '..', 'node', 'worktree-lock.ts')).href;
  const erofsScript = `
    const { withRepoLock, defaultExclusiveFileFs } = await import(${JSON.stringify(modUrl)});
    const layout = ${JSON.stringify(layout)};
    let calls = 0;
    try {
      await withRepoLock(layout, async () => {}, {
        waitMs: 5_000,
        fs: {
          unlinkSync(p) {
            if (p === layout.lockPath) {
              calls += 1;
              const e = new Error('EROFS'); e.code = 'EROFS'; throw e;
            }
            defaultExclusiveFileFs.unlinkSync(p);
          },
        },
      });
      process.exit(1);
    } catch (e) {
      if (e?.code === 'WORKSPACE_LOCK_FAILED' && e?.detail?.category === 'read_only_fs' && e?.detail?.stage === 'unlink' && e?.detail?.errno === 'EROFS' && calls === 1) {
        process.exit(44);
      }
      console.error({ code: e?.code, stage: e?.detail?.stage, category: e?.detail?.category, errno: e?.detail?.errno, calls });
      process.exit(2);
    }
  `;
  const childRes = spawnSync(process.execPath, ['--input-type=module', '-e', erofsScript], {
    encoding: 'utf8',
    timeout: 5_000,
    killSignal: 'SIGKILL',
  });
  assert.equal(childRes.error, undefined, `子进程不得超时自旋：${String(childRes.error)}`);
  assert.equal(childRes.status, 44, `默认配置 EROFS 应立即收敛退出 44：${childRes.stderr}`);
  unlinkSync(layout.lockPath);
});

test('旧格式无 start 元数据锁绝不凭年龄接管、非布尔 managed 判损坏、越界时间戳无 RangeError 且诊断脱敏', async (t) => {
  const layout = scratchLayout(t, 'legacy-managed-ts-sanitize');
  const gone = deadPid();
  const ancientAt = Date.now() - 24 * 60 * 60_000;

  // 1. Legacy metadata lock `{ token, pid, at }` without `start`:
  //    - alive PID with 24h-old timestamp -> NEVER reclaimed by age!
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'legacy-alive', pid: process.pid, at: ancientAt })}\n`);
  let liveLegacyErr: unknown;
  try {
    await withRepoLock(layout, async () => {}, { waitMs: 120, transientWaitMs: 60, pollMs: 10 });
  } catch (e) { liveLegacyErr = e; }
  const legacyBlock = assertWorkspaceError(liveLegacyErr, 'WORKSPACE_LOCK_TIMEOUT', 'unknown_holder');
  assert.equal(legacyBlock.detail.identityReason, 'missing_start_identity');
  assert.equal(existsSync(layout.lockPath), true, '活 PID 的旧格式元数据锁绝不能仅凭时间差删除');
  unlinkSync(layout.lockPath);

  //    - confirmed dead PID without `start` -> cleanly reclaimed!
  writeFileSync(layout.lockPath, `${JSON.stringify({ token: 'legacy-dead', pid: gone, at: Date.now() })}\n`);
  let deadLegacyRan = false;
  await withRepoLock(layout, async () => { deadLegacyRan = true; }, { pollMs: 10 });
  assert.equal(deadLegacyRan, true, '已确认死亡的旧格式无 start 元数据锁可安全回收');
  assert.equal(existsSync(layout.lockPath), false);

  // 2. Distinguish legitimate non-managed time-limited lease (explicit TTL `expires_at`) vs malformed `managed`:
  //    - historical lease omitting `managed` parses validly and still expires by `expires_at`.
  const historicalRaw = JSON.stringify({
    workspace_key: 'hist-unmanaged',
    lease_id: 'hist-1',
    pid: process.pid,
    acquired_at: Date.now() - 10_000,
    expires_at: Date.now() - 1_000,
  });
  const historicalParsed = parseLease(historicalRaw);
  assert.ok(historicalParsed !== null);
  assert.equal(historicalParsed.managed, false);
  assert.equal(historicalParsed.generation, 0);
  assert.equal(historicalParsed.owner, null);
  assert.deepEqual(evaluateLeaseRecord(historicalParsed, Date.now()), { kind: 'stale', reason: 'expired' });
  const histPath = leasePathOf(layout.worktreesRoot, 'hist-unmanaged');
  writeFileSync(histPath, historicalRaw);
  const histPruned = await pruneStaleLeaseFile(histPath, 'hist-unmanaged', Date.now());
  assert.equal(histPruned.outcome, 'pruned');
  if (histPruned.outcome === 'pruned') assert.equal(histPruned.reason, 'expired');
  assert.equal(existsSync(histPath), false, '合法省略 managed 的过期非托管限时租约仍按显式 expires_at 清理');

  //    - non-boolean `managed` ("true", "false", 1, 0, null, {}) MUST be rejected as corrupt_lock
  //      and NEVER downgraded to `managed: false` or auto-pruned as expired.
  for (const badManaged of ['true', 'false', 1, 0, null, {}, []] as const) {
    const key = `bad-managed-${String(badManaged).replace(/[^a-z0-9]/gi, 'x')}`;
    const leasePath = leasePathOf(layout.worktreesRoot, key);
    const badText = JSON.stringify({
      managed: badManaged,
      workspace_key: key,
      lease_id: 'bad-managed-lease',
      owner: 'owner',
      pid: process.pid,
      pid_start: processStart(process.pid) ?? 's',
      generation: 0,
      acquired_at: Date.now() - 100_000,
      expires_at: Date.now() - 50_000,
    });
    assert.equal(parseLease(badText), null, `managed=${JSON.stringify(badManaged)} 必须判为损坏`);
    writeFileSync(leasePath, badText);
    const pruned = await pruneStaleLeaseFile(leasePath, key, Date.now());
    assert.equal(pruned.outcome, 'unreadable', `managed=${JSON.stringify(badManaged)} 绝不能被 prune 当过期自动清理`);
    assert.equal(existsSync(leasePath), true);
    let claimErr: unknown;
    try {
      await claimLease(layout, key, makeLease(key), { transientWaitMs: 60, waitMs: 120, pollMs: 10 });
    } catch (e) { claimErr = e; }
    assertWorkspaceError(claimErr, 'WORKSPACE_BUSY', 'corrupt_lock');
    assert.equal(existsSync(leasePath), true);
    unlinkSync(leasePath);
  }

  // 3. Abnormal / out-of-range timestamps never throw RangeError in parsing or diagnostics.
  assert.equal(formatSafeTimestamp(1e20), '时间无效');
  assert.equal(formatSafeTimestamp(-1e20), '时间无效');
  assert.equal(formatSafeTimestamp(Number.NaN), '时间无效');
  assert.equal(formatSafeTimestamp(Number.POSITIVE_INFINITY), '时间无效');
  assert.equal(parseLock(JSON.stringify({ token: 't', pid: process.pid, at: 1e20 })), null);
  assert.equal(parseLock(JSON.stringify({ token: 't', pid: process.pid, at: -1e20 })), null);

  const extremeKey = 'extreme-ts';
  const extremePath = leasePathOf(layout.worktreesRoot, extremeKey);
  writeFileSync(extremePath, JSON.stringify({
    managed: true,
    workspace_key: extremeKey,
    lease_id: 'extreme-ts-lease',
    owner: 'owner',
    pid: process.pid,
    pid_start: processStart(process.pid) ?? 's',
    generation: 0,
    acquired_at: Date.now(),
    expires_at: 1e20,
  }));
  let extremeErr: unknown;
  try {
    await claimLease(layout, extremeKey, makeLease(extremeKey), { transientWaitMs: 60, waitMs: 120, pollMs: 10 });
  } catch (e) { extremeErr = e; }
  assertWorkspaceError(extremeErr, 'WORKSPACE_BUSY', 'corrupt_lock');
  assert.equal(existsSync(extremePath), true);
  unlinkSync(extremePath);

  // 4. Diagnostic sanitization: credentials, tokens, URLs with userinfo, control chars, and long labels.
  assert.doesNotMatch(sanitizeDiagnosticLabel('ghp_1234567890abcdefSECRET'), /1234567890abcdefSECRET/);
  assert.doesNotMatch(sanitizeDiagnosticLabel('Bearer mySuperSecretToken999'), /mySuperSecretToken999/);
  assert.doesNotMatch(sanitizeDiagnosticLabel('https://alice:topSecretPass@git.example.com/repo'), /topSecretPass/);
  assert.doesNotMatch(sanitizeDiagnosticLabel('line1\r\n\x1b[31mred'), /[\x00-\x1f]/);
  assert.ok(sanitizeDiagnosticLabel('a'.repeat(120)).length <= 65);

  const secretKey = 'secret-lease-id';
  const secretPath = leasePathOf(layout.worktreesRoot, secretKey);
  writeFileSync(secretPath, JSON.stringify(makeLease(secretKey, {
    lease_id: 'ghp_1234567890abcdefSECRET',
  })));
  let secretErr: unknown;
  try {
    await claimLease(layout, secretKey, makeLease(secretKey), { transientWaitMs: 60, waitMs: 120, pollMs: 10 });
  } catch (e) { secretErr = e; }
  const sErr = assertWorkspaceError(secretErr, 'WORKSPACE_BUSY', 'active_holder');
  assert.doesNotMatch(sErr.message, /1234567890abcdefSECRET/, '错误消息必须脱敏凭据');
  assert.doesNotMatch(String(sErr.detail.leaseId ?? ''), /1234567890abcdefSECRET/, 'detail.leaseId 必须脱敏凭据');
  unlinkSync(secretPath);
});

test('元数据锁到期区分接管前、发布变化、重试和 SQLite 竞争，保留复读结果', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  for (const step of ['499', '500', 'busy', 'publish', 'republish', 'retry', 'EIO', 'empty', 'broken', 'directory', 'active', 'unknown'] as const) {
    const layout = scratchLayout(t, 'deadline');
    const path = layout.lockPath;
    const stale = JSON.stringify({ token: 'private-token', pid: 101, start: 'old', at: 1 });
    const replacement = JSON.stringify({ token: 'other-token', pid: 102, start: 'new', at: 2 });
    if (step !== 'publish') writeFileSync(path, stale);
    const db = step === 'busy' ? new DatabaseSync(path + '.guard') : undefined;
    let clock = 0;
    let guards = 0;
    let unlinks = 0;
    let probes = 0;
    let entered = false;
    let failure: unknown;
    try {
      db?.exec('BEGIN IMMEDIATE');
      await withRepoLock(layout, async () => { entered = true; }, {
        waitMs: 500, transientWaitMs: 150, pollMs: 10,
        now: () => clock,
        probe: {
          processStart: () => 'new',
          pidAlive(pid) {
            probes++;
            if (pid === 102) return step === 'unknown' ? undefined : step === 'active';
            if (probes === 1) {
              if (step === 'active' || step === 'unknown') writeFileSync(path, replacement);
              if (step === 'empty' || step === 'broken') writeFileSync(path, step === 'empty' ? '' : '{');
              if (step === 'directory') { unlinkSync(path); mkdirSync(path); }
            }
            return false;
          },
        },
        fs: {
          fsyncSync(fd) {
            defaultExclusiveFileFs.fsyncSync(fd);
            if (step !== 'busy' && step !== 'retry' && step !== 'republish') clock = step === '499' ? 499 : 500;
          },
          linkSync(from, to) {
            defaultExclusiveFileFs.linkSync(from, to);
            if (step === 'publish' || step === 'republish') writeFileSync(to, replacement);
          },
          lstatSync(p) {
            if (p === path + '.guard') {
              guards++;
              clock = 500;
              if (step === 'retry') writeFileSync(path, replacement);
            }
            return defaultExclusiveFileFs.lstatSync(p);
          },
          openSync(p, flags, mode) {
            if (p === path && probes && step === 'EIO') throw errno('EIO');
            return defaultExclusiveFileFs.openSync(p, flags, mode);
          },
          unlinkSync(p) {
            if (p === path) {
              unlinks++;
              if (step !== 'republish') throw errno('EROFS');
            }
            defaultExclusiveFileFs.unlinkSync(p);
          },
        },
      });
    } catch (error) { failure = error; } finally { db?.close(); }
    const trace = JSON.stringify({ step, clock, guards, unlinks, probes, entered,
      stage: failure instanceof WorkspaceError ? failure.detail.stage : undefined });
    assert.ok(failure instanceof WorkspaceError, trace);
    const { category, stage, errno: code } = failure.detail;
    assert.equal(entered, false, trace);
    assert.equal(unlinks, step === '499' || step === 'republish' ? 1 : 0, trace);
    assert.equal(guards, ['499', 'busy', 'republish', 'retry'].includes(step) ? 1 : 0, trace);
    assert.equal(failure.code, ['active', 'unknown'].includes(step) ? 'WORKSPACE_LOCK_TIMEOUT' : 'WORKSPACE_LOCK_FAILED', trace);
    assert.equal(category, {
      '499': 'read_only_fs', '500': 'deadline', busy: 'guard_busy', publish: 'deadline', republish: 'deadline', retry: 'deadline',
      EIO: 'read_error', empty: 'empty_lock', broken: 'corrupt_lock', directory: 'non_regular_lock',
      active: 'active_holder', unknown: 'unknown_holder',
    }[step], trace);
    assert.equal(code, step === '499' ? 'EROFS' : step === 'EIO' ? 'EIO' : undefined, trace);
    if (step === '499') assert.equal(stage, 'unlink', trace);
    if (step === '500') assert.equal(stage, 'before_reclaim', trace);
    if (step === 'busy') assert.equal(stage, 'guard', trace);
    if (step === 'publish' || step === 'republish') assert.equal(stage, 'publish_changed', trace);
    if (step === 'retry') assert.equal(stage, 'retry', trace);
    assert.ok(!failure.message.includes(layout.repoRoot) && !failure.message.includes('-token'), trace);
    if (step === 'directory') assert.ok(lstatSync(path).isDirectory(), trace);
    else {
      const expected = ['active', 'unknown', 'publish', 'republish', 'retry'].includes(step) ? replacement
        : step === 'empty' ? '' : step === 'broken' ? '{' : stale;
      assert.ok(readFileSync(path, 'utf8') === expected, trace);
    }
  }
});
