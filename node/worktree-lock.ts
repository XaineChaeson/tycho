// Worktree repository metadata lock (`tycho-worktrees.lock`) and execution lease (`.leases/<key>.json`)
// coordination built on top of `node/exclusive-file.ts` and `node/worktree-lock-records.ts`.
//
// Invariants:
//   - Formal lock/lease files are published atomically via temp + fsync + hard link (never rename).
//   - Cooperating stale takeovers, releases, rollbacks, prunes, and dead `.reclaim` cleanups
//     serialize through one stable-inode OS guard (`<target>.guard`) and re-verify target identity
//     before every deletion retry so a replacement lock/lease is never removed.
//   - Post-publish verification retries transient `EACCES`/`EBUSY` boundedly without self-deadlock,
//     ghost leases, mis-entry, or deleting unverified locks.
//   - Legacy metadata locks without `start` are recognized, reclaimed ONLY when the PID is confirmed
//     dead, and NEVER reclaimed by age while the PID is alive or unverifiable.
//   - Unmanaged time-limited leases retain explicit `expires_at` TTL expiry; malformed `managed`
//     fields or out-of-range timestamps are rejected as `corrupt_lock` (never coerced or throwing
//     `RangeError` in diagnostics).
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkspaceError, type RepoLayout } from './workspace-continuation.ts';
import {
  classifyRemoveFailure,
  classifyWriteFailure,
  cleanupDeadLeaseTemps,
  cleanupDeadTempFiles,
  createExclusiveFile,
  defaultExclusiveFileFs,
  defaultProcessProbe,
  inspectLockFile,
  lockTargetLabel,
  REMOVE_RETRY_DELAYS_MS,
  removeClaimIfUnchanged,
  removeFileQuietly,
  removeVerifiedClaim,
  resolveFs,
  resolveProbe,
  TRANSIENT_REMOVE_CODES,
  verifyPublishedIdentity,
  withTargetGuard,
  type ExclusiveFileFs,
  type FileReadObservation,
  type LockKind,
  type NonRegularEntryType,
  type ProcessProbe,
  type RemoveVerifiedResult,
} from './exclusive-file.ts';
import {
  evaluateLeaseRecord,
  evaluateLockRecord,
  guardFailureError,
  leaseBlockedError,
  leaseStaleReason,
  parseLease,
  parseLock,
  repoLockBlockedError,
  unverifiedObsError,
  type GuardFailureResult,
  type LeaseRecord,
  type LockIdentityReason,
} from './worktree-lock-records.ts';

export {
  classifyRemoveFailure,
  cleanupDeadLeaseTemps,
  cleanupDeadTempFiles,
  createExclusiveFile,
  defaultExclusiveFileFs,
  defaultProcessProbe,
  inspectLockFile,
  REMOVE_RETRY_DELAYS_MS,
  removeClaimIfUnchanged,
  removeFileQuietly,
  removeVerifiedClaim,
  TRANSIENT_REMOVE_CODES,
  verifyPublishedIdentity,
  withTargetGuard,
  type ExclusiveFileFs,
  type ExclusiveWriteCategory,
  type ExclusiveWriteResult,
  type ExclusiveWriteStage,
  type FileReadObservation,
  type LockKind,
  type NonRegularEntryType,
  type ProcessProbe,
  type RemoveVerifiedResult,
  type TargetGuardResult,
  type VerifyPublishedResult,
} from './exclusive-file.ts';

export {
  evaluateLeaseRecord,
  evaluateLockRecord,
  formatSafeTimestamp,
  leaseStaleReason,
  parseLease,
  parseLock,
  sanitizeDiagnosticLabel,
  type LeaseEvaluation,
  type LeaseRecord,
  type LockBlockCategory,
  type LockEvaluation,
  type LockIdentityReason,
  type LockRecord,
} from './worktree-lock-records.ts';

export const LEASES_DIR_NAME = '.leases';
export const RECORD_SUFFIX = '.json';

export const LOCK_WAIT_MS = 5 * 60_000;
export const LOCK_POLL_MS = 25;
// Bounded wait for a legacy `wx` creator between `open` and `write`, or transient Windows AV locks.
export const TRANSIENT_LOCK_WAIT_MS = 1_000;
export const LEASE_CLAIM_ATTEMPTS = 3;

export interface WorktreeLockOptions {
  fs?: Partial<ExclusiveFileFs>;
  probe?: Partial<ProcessProbe>;
  now?: () => number;
  waitMs?: number;
  transientWaitMs?: number;
  pollMs?: number;
  maxClaimAttempts?: number;
  removeDelaysMs?: readonly number[];
}

export type PruneLeaseFileResult =
  | { outcome: 'missing' }
  | { outcome: 'unreadable' }
  | { outcome: 'kept' }
  | { outcome: 'pruned'; record: LeaseRecord; reason: 'expired' | 'dead-process' | 'reused-pid' };

export function readLeaseFile(path: string, fsOps: ExclusiveFileFs = defaultExclusiveFileFs): LeaseRecord | null {
  const obs = inspectLockFile(path, fsOps);
  return obs.kind === 'text' ? parseLease(obs.text) : null;
}

type ReclaimResult =
  | { kind: 'claimed' }
  | { kind: 'retry' }
  | { kind: 'publish_changed' }
  | { kind: 'guard_busy' }
  | { kind: 'guard_failed'; guard: GuardFailureResult }
  | { kind: 'remove_failed'; errno: string | null }
  | { kind: 'publish_unverified'; obs: FileReadObservation }
  | {
    kind: 'contended';
    category: 'active_holder' | 'unknown_holder' | 'empty_lock' | 'corrupt_lock' | 'non_regular_lock' | 'read_error';
    pid?: number;
    identityReason?: LockIdentityReason;
    entryType?: NonRegularEntryType;
    bytes?: number;
    errno?: string | null;
  };

// Serializes stale-lock takeover (and any dead legacy `.reclaim` cleanup) under the shared
// stable-inode OS guard `<target>.guard`, re-verifying target identity before every deletion retry.
async function reclaimStaleAndClaim(input: {
  targetPath: string;
  staleText: string;
  replacementBody: string;
  matchesPublished: (text: string) => boolean;
  lockKind: LockKind;
  key?: string;
  fsOps: ExclusiveFileFs;
  probe: ProcessProbe;
  now: () => number;
  transientWaitMs: number;
  remainingMs: number;
  pollMs: number;
  removeDelaysMs?: readonly number[];
}): Promise<ReclaimResult> {
  const {
    targetPath, staleText, replacementBody, matchesPublished, lockKind, key,
    fsOps, probe, now, transientWaitMs, remainingMs, pollMs, removeDelaysMs,
  } = input;
  const reclaimPath = `${targetPath}.reclaim`;
  cleanupDeadTempFiles(reclaimPath, probe, fsOps);

  const guarded = await withTargetGuard(
    targetPath,
    async (): Promise<ReclaimResult> => {
      // Handle any legacy/leftover `.reclaim` file strictly inside the shared OS guard so two
      // processes cleaning the same dead `.reclaim` never race or remove a successor.
      const legacyReclaim = inspectLockFile(reclaimPath, fsOps);
      if (legacyReclaim.kind !== 'missing') {
        if (legacyReclaim.kind === 'non_regular') return { kind: 'contended', category: 'non_regular_lock', entryType: legacyReclaim.entryType };
        if (legacyReclaim.kind === 'oversized') return { kind: 'contended', category: 'corrupt_lock', bytes: legacyReclaim.size };
        if (legacyReclaim.kind === 'empty') return { kind: 'contended', category: 'empty_lock', bytes: 0 };
        if (legacyReclaim.kind === 'read_error') return { kind: 'contended', category: 'read_error', errno: legacyReclaim.errno };
        const heldGuard = parseLock(legacyReclaim.text);
        if (!heldGuard) return { kind: 'contended', category: 'corrupt_lock', bytes: legacyReclaim.size };
        const status = evaluateLockRecord(heldGuard, probe);
        if (status.kind !== 'stale') {
          return status.kind === 'active'
            ? { kind: 'contended', category: 'active_holder', pid: heldGuard.pid }
            : { kind: 'contended', category: 'unknown_holder', pid: heldGuard.pid, identityReason: status.reason };
        }
        const cleaned = await removeVerifiedClaim(
          reclaimPath,
          (obs) => obs.kind === 'text' && obs.text === legacyReclaim.text,
          { fsOps, delays: removeDelaysMs, maxMs: Math.max(1, remainingMs), now },
        );
        if (cleaned.outcome === 'failed') return { kind: 'remove_failed', errno: cleaned.errno };
        if (cleaned.outcome === 'changed') return { kind: 'retry' };
      }

      const current = inspectLockFile(targetPath, fsOps);
      if (current.kind === 'text' && current.text === staleText) {
        const removed = await removeVerifiedClaim(
          targetPath,
          (obs) => obs.kind === 'text' && obs.text === staleText,
          { fsOps, delays: removeDelaysMs, maxMs: Math.max(1, remainingMs), now },
        );
        if (removed.outcome === 'failed') return { kind: 'remove_failed', errno: removed.errno };
        if (removed.outcome === 'changed') return { kind: 'retry' };
      } else if (current.kind !== 'missing') {
        return { kind: 'retry' };
      }

      const published = await createExclusiveFile(targetPath, replacementBody, { lockKind, key, fs: fsOps });
      if (!published.created) return { kind: 'retry' };
      const verified = await verifyPublishedIdentity(targetPath, matchesPublished, {
        fsOps,
        transientWaitMs: Math.min(transientWaitMs, Math.max(1, remainingMs)),
        pollMs,
        now,
      });
      if (verified.kind === 'confirmed') return { kind: 'claimed' };
      if (verified.kind === 'unverified') return { kind: 'publish_unverified', obs: verified.obs };
      return { kind: 'publish_changed' };
    },
    { fsOps, guardWaitMs: Math.min(transientWaitMs, Math.max(1, remainingMs)), pollMs, now },
  );

  if (!guarded.acquired) {
    return guarded.category === 'guard_busy'
      ? { kind: 'guard_busy' }
      : { kind: 'guard_failed', guard: guarded };
  }
  return guarded.value;
}

// Guarded, per-retry-verified release of a repo metadata lock. Never removes a replacement lock.
export async function releaseLockFile(
  lockPath: string,
  token: string,
  options: { fs?: Partial<ExclusiveFileFs>; waitMs?: number; pollMs?: number; now?: () => number; removeDelaysMs?: readonly number[] } = {},
): Promise<RemoveVerifiedResult | { outcome: 'guard_unavailable' }> {
  const fsOps = resolveFs(options.fs);
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? 5_000;
  const guarded = await withTargetGuard(
    lockPath,
    () => removeVerifiedClaim(
      lockPath,
      (obs) => obs.kind === 'text' && parseLock(obs.text)?.token === token,
      { fsOps, delays: options.removeDelaysMs, maxMs: waitMs, now },
    ),
    { fsOps, guardWaitMs: waitMs, pollMs, now },
  );
  return guarded.acquired ? guarded.value : { outcome: 'guard_unavailable' };
}

// Guarded, per-retry-verified release of a workspace lease (shared by releaseWorkspace & rollback).
export async function releaseLeaseFile(
  leasePath: string,
  key: string,
  leaseId: string,
  options: { fs?: Partial<ExclusiveFileFs>; waitMs?: number; pollMs?: number; now?: () => number; removeDelaysMs?: readonly number[] } = {},
): Promise<RemoveVerifiedResult | { outcome: 'guard_unavailable' }> {
  const fsOps = resolveFs(options.fs);
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? 5_000;
  const guarded = await withTargetGuard(
    leasePath,
    () => removeVerifiedClaim(
      leasePath,
      (obs) => {
        if (obs.kind !== 'text') return false;
        const held = parseLease(obs.text);
        return held !== null && held.workspace_key === key && held.lease_id === leaseId;
      },
      { fsOps, delays: options.removeDelaysMs, maxMs: waitMs, now },
    ),
    { fsOps, guardWaitMs: waitMs, pollMs, now },
  );
  return guarded.acquired ? guarded.value : { outcome: 'guard_unavailable' };
}

// Guarded, per-retry-verified stale lease pruning sharing the exact same OS guard as `claimLease`.
export async function pruneStaleLeaseFile(
  leasePath: string,
  key: string,
  nowMs: number,
  options: WorktreeLockOptions = {},
): Promise<PruneLeaseFileResult> {
  const fsOps = resolveFs(options.fs);
  const probe = resolveProbe(options.probe);
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const guardWaitMs = options.transientWaitMs ?? TRANSIENT_LOCK_WAIT_MS;
  const guarded = await withTargetGuard(
    leasePath,
    async (): Promise<PruneLeaseFileResult> => {
      const obs = inspectLockFile(leasePath, fsOps);
      if (obs.kind === 'missing') return { outcome: 'missing' };
      if (obs.kind !== 'text') return { outcome: 'unreadable' };
      const record = parseLease(obs.text);
      if (record === null || record.workspace_key !== key) return { outcome: 'unreadable' };
      const reason = leaseStaleReason(record, nowMs, probe);
      if (reason === null) return { outcome: 'kept' };
      const removed = await removeVerifiedClaim(
        leasePath,
        (current) => current.kind === 'text' && current.text === obs.text,
        { fsOps, delays: options.removeDelaysMs, maxMs: options.waitMs, now },
      );
      return removed.outcome === 'removed'
        ? { outcome: 'pruned', record, reason }
        : { outcome: 'kept' };
    },
    { fsOps, guardWaitMs, pollMs, now },
  );
  return guarded.acquired ? guarded.value : { outcome: 'kept' };
}

function repoLockExhaustedError(
  cause: 'before_reclaim' | 'publish_changed' | 'retry' | 'guard_busy',
  elapsedMs: number,
  layout: RepoLayout,
  fsOps: ExclusiveFileFs,
  probe: ProcessProbe,
): WorkspaceError {
  const latest = inspectLockFile(layout.lockPath, fsOps);
  const parsed = latest.kind === 'text' ? parseLock(latest.text) : null;
  if (parsed !== null) {
    const ev = evaluateLockRecord(parsed, probe);
    if (ev.kind === 'active') return repoLockBlockedError(elapsedMs, 'active_holder', { pid: parsed.pid });
    if (ev.kind === 'unknown_holder') return repoLockBlockedError(elapsedMs, 'unknown_holder', { pid: parsed.pid, identityReason: ev.reason });
  } else if (latest.kind !== 'missing') {
    // Keep the original exhaustion code even when the final read explains the failure.
    const observed = unverifiedObsError('repo_metadata', latest, elapsedMs, layout);
    return new WorkspaceError('WORKSPACE_LOCK_FAILED', observed.message, observed.detail);
  }

  const reason = {
    before_reclaim: '本次尝试还没进入接管步骤，等待时间就已用完',
    publish_changed: '刚写入的锁已被替换或消失，等待时间已用完',
    retry: '接管需要重试，但等待时间已用完',
    guard_busy: '接管守卫忙，等待时间已用完',
  }[cause];
  const busy = cause === 'guard_busy';
  return new WorkspaceError('WORKSPACE_LOCK_FAILED',
    `${lockTargetLabel('repo_metadata')}${reason}。这一轮没有建工作区，请稍后重试`,
    { lockKind: 'repo_metadata', category: busy ? 'guard_busy' : 'deadline', stage: busy ? 'guard' : cause, waitMs: elapsedMs },
  );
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

  const lockPath = layout.lockPath;
  const token = `${process.pid}:${now()}:${randomUUID()}`;
  const started = now();
  const start = probe.processStart(process.pid) ?? null;
  let transientStartedAt: number | null = null;
  let reclaimTransientStartedAt: number | null = null;
  let acquired = false;
  const matchesOwn = (text: string): boolean => parseLock(text)?.token === token;

  cleanupDeadTempFiles(lockPath, probe, fsOps);

  for (;;) {
    const body = `${JSON.stringify({ token, pid: process.pid, start, at: now() })}\n`;
    const attempt = await createExclusiveFile(lockPath, body, { lockKind: 'repo_metadata', fs: fsOps });
    if (attempt.created) {
      const remainingMs = Math.max(1, waitMs - (now() - started));
      const verified = await verifyPublishedIdentity(lockPath, matchesOwn, {
        fsOps,
        transientWaitMs: Math.min(transientWaitMs, remainingMs),
        pollMs,
        now,
      });
      if (verified.kind === 'confirmed') {
        acquired = true;
        break;
      }
      if (verified.kind === 'unverified') {
        throw unverifiedObsError('repo_metadata', verified.obs, now() - started, layout);
      }
      if (now() - started >= waitMs) {
        throw repoLockExhaustedError('publish_changed', now() - started, layout, fsOps, probe);
      }
      await sleep(pollMs);
      continue;
    }

    const currentNow = now();
    const obs = inspectLockFile(lockPath, fsOps);
    if (obs.kind === 'missing') {
      transientStartedAt = null;
      reclaimTransientStartedAt = null;
      if (currentNow - started >= waitMs) {
        throw repoLockBlockedError(currentNow - started, 'read_error', { errno: 'ENOENT' });
      }
      await sleep(pollMs);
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
    const evaluated = evaluateLockRecord(held, probe);
    if (evaluated.kind === 'stale') {
      const remainingMs = Math.max(0, waitMs - (now() - started));
      if (remainingMs === 0) {
        throw repoLockExhaustedError('before_reclaim', now() - started, layout, fsOps, probe);
      }
      const freshBody = `${JSON.stringify({ token, pid: process.pid, start, at: now() })}\n`;
      const reclaimed = await reclaimStaleAndClaim({
        targetPath: lockPath,
        staleText: (obs as { kind: 'text'; text: string }).text,
        replacementBody: freshBody,
        matchesPublished: matchesOwn,
        lockKind: 'repo_metadata',
        fsOps,
        probe,
        now,
        transientWaitMs,
        remainingMs,
        pollMs,
        removeDelaysMs: options.removeDelaysMs,
      });
      if (reclaimed.kind === 'claimed') {
        acquired = true;
        break;
      }
      if (reclaimed.kind === 'publish_unverified') {
        throw unverifiedObsError('repo_metadata', reclaimed.obs, now() - started, layout);
      }
      if (reclaimed.kind === 'remove_failed') {
        throw classifyRemoveFailure(reclaimed.errno, 'repo_metadata', 'unlink');
      }
      if (reclaimed.kind === 'guard_failed') {
        throw guardFailureError(reclaimed.guard, 'repo_metadata', now() - started, layout);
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
        continue;
      }
      reclaimTransientStartedAt = null;
      if (now() - started >= waitMs) {
        throw repoLockExhaustedError(reclaimed.kind, now() - started, layout, fsOps, probe);
      }
      await sleep(pollMs);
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
      await releaseLockFile(lockPath, token, { fs: fsOps, pollMs, now, removeDelaysMs: options.removeDelaysMs });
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
  const maxAttempts = options.maxClaimAttempts ?? LEASE_CLAIM_ATTEMPTS;
  const overallWaitMs = options.waitMs ?? Math.max(transientWaitMs * 4, 5_000);

  const path = leasePathOf(layout.worktreesRoot, key);
  try {
    mkdirSync(join(layout.worktreesRoot, LEASES_DIR_NAME), { recursive: true });
  } catch (error) {
    throw classifyWriteFailure(error, 'open', 'workspace_lease', true, key);
  }
  cleanupDeadTempFiles(path, probe, fsOps);

  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const matchesOwn = (text: string): boolean => {
    const parsed = parseLease(text);
    return parsed !== null && parsed.workspace_key === key && parsed.lease_id === record.lease_id;
  };
  const started = now();
  let attempts = 0;
  let transientStartedAt: number | null = null;
  let reclaimContendStartedAt: number | null = null;
  let lastBlockedError: WorkspaceError | null = null;

  while (attempts < maxAttempts && now() - started < overallWaitMs) {
    if (transientStartedAt === null) {
      const created = await writeLeaseFile(path, record, { key, fs: fsOps });
      if (created) {
        const remainingMs = Math.max(1, overallWaitMs - (now() - started));
        const verified = await verifyPublishedIdentity(path, matchesOwn, {
          fsOps,
          transientWaitMs: Math.min(transientWaitMs, remainingMs),
          pollMs,
          now,
        });
        if (verified.kind === 'confirmed') return;
        if (verified.kind === 'unverified') {
          throw unverifiedObsError('workspace_lease', verified.obs, now() - started, layout, key);
        }
        attempts += 1;
        await sleep(pollMs);
        continue;
      }
    }

    const currentNow = now();
    const obs = inspectLockFile(path, fsOps);
    if (obs.kind === 'missing') {
      const wasTransient = transientStartedAt !== null;
      transientStartedAt = null;
      reclaimContendStartedAt = null;
      lastBlockedError = null;
      if (wasTransient) continue;
      attempts += 1;
      await sleep(pollMs);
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
      const blocked = obs.kind === 'empty'
        ? leaseBlockedError(layout, key, 'empty_lock', { bytes: 0 })
        : obs.kind === 'read_error'
          ? leaseBlockedError(layout, key, 'read_error', { errno: obs.errno })
          : leaseBlockedError(layout, key, 'corrupt_lock', { bytes: obs.size });
      lastBlockedError = blocked;
      if (transientStartedAt === null) transientStartedAt = currentNow;
      if (currentNow - transientStartedAt >= transientWaitMs || currentNow - started >= overallWaitMs) {
        throw blocked;
      }
      await sleep(pollMs);
      continue;
    }

    transientStartedAt = null;
    lastBlockedError = null;
    const valid = held!;
    if (valid.workspace_key !== key) {
      throw leaseBlockedError(layout, key, 'key_mismatch', { bytes: (obs as { kind: 'text'; size: number }).size });
    }

    const evaluated = evaluateLeaseRecord(valid, currentNow, probe);
    if (evaluated.kind === 'stale') {
      const remainingMs = Math.max(1, overallWaitMs - (now() - started));
      const reclaimed = await reclaimStaleAndClaim({
        targetPath: path,
        staleText: (obs as { kind: 'text'; text: string }).text,
        replacementBody: payload,
        matchesPublished: matchesOwn,
        lockKind: 'workspace_lease',
        key,
        fsOps,
        probe,
        now,
        transientWaitMs,
        remainingMs,
        pollMs,
        removeDelaysMs: options.removeDelaysMs,
      });
      if (reclaimed.kind === 'claimed') return;
      if (reclaimed.kind === 'publish_unverified') {
        throw unverifiedObsError('workspace_lease', reclaimed.obs, now() - started, layout, key);
      }
      if (reclaimed.kind === 'remove_failed') {
        throw classifyRemoveFailure(reclaimed.errno, 'workspace_lease', 'unlink', key);
      }
      if (reclaimed.kind === 'guard_failed') {
        throw guardFailureError(reclaimed.guard, 'workspace_lease', now() - started, layout, key);
      }
      if (reclaimed.kind === 'contended') {
        if (reclaimed.category === 'non_regular_lock') {
          throw leaseBlockedError(layout, key, 'non_regular_lock', { entryType: reclaimed.entryType });
        }
        if (reclaimed.category === 'empty_lock' || reclaimed.category === 'corrupt_lock' || reclaimed.category === 'read_error') {
          lastBlockedError = leaseBlockedError(layout, key, reclaimed.category, { bytes: reclaimed.bytes, errno: reclaimed.errno });
        }
        if (reclaimContendStartedAt === null) reclaimContendStartedAt = currentNow;
        if (currentNow - reclaimContendStartedAt >= transientWaitMs) {
          if (reclaimed.category === 'empty_lock' || reclaimed.category === 'corrupt_lock' || reclaimed.category === 'read_error') {
            throw lastBlockedError!;
          }
          attempts += 1;
          reclaimContendStartedAt = null;
        }
        await sleep(pollMs);
        continue;
      }
      if (reclaimed.kind === 'guard_busy') {
        if (reclaimContendStartedAt === null) reclaimContendStartedAt = currentNow;
        if (currentNow - reclaimContendStartedAt >= transientWaitMs) {
          attempts += 1;
          reclaimContendStartedAt = null;
        }
        await sleep(pollMs);
        continue;
      }
      reclaimContendStartedAt = null;
      attempts += 1;
      await sleep(pollMs);
      continue;
    }

    throw leaseBlockedError(
      layout,
      key,
      evaluated.kind === 'active' ? 'active_holder' : 'unknown_holder',
      evaluated.kind === 'active' ? { held: valid } : { held: valid, identityReason: evaluated.reason },
    );
  }

  if (lastBlockedError !== null) throw lastBlockedError;
  throw new WorkspaceError(
    'WORKSPACE_BUSY',
    `工作区 ${key} 的执行租约一直被别人占着，没能取到：同一个工作区不会同时开两份`,
    { key, dir: join(layout.worktreesRoot, key), lockKind: 'workspace_lease' },
  );
}
