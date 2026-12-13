// The intent is the attempt journal. Every transition is serialized by this installation's
// existing lock. An elapsed launch timeout never transfers authority to another installer.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isVersion, layoutOf, readCurrent, releaseVersion } from '../cli/paths.ts';
import { readRecord } from '../cli/record.ts';
import { checkRelease } from '../cli/release.ts';
import { instanceAt, recordedInstance, serviceState, type Running } from '../cli/service-client.ts';
import { lockFile } from './config.ts';
import { verifySnapshot } from './db.ts';
import { tryLock, heldBy, holderAlive, legacyMacProcessStart, readHolder, type Holder } from './lock.ts';
import { handoffReceipt, matchesAttempt, readReleaseIntent, writeReleaseIntent, writeReleaseResult,
  type ReleaseHandoff, type ReleaseIntent, type ReleaseResult, type TaskReleaseAttempt } from './releases.ts';

type Attempt = ReleaseIntent & TaskReleaseAttempt & { handoff: ReleaseHandoff };
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const stamp = () => new Date().toISOString();
const matchesHolder = (a: Holder | undefined, b: Holder): a is Holder =>
  !!a && !!b && a.pid === b.pid && !!a.start && a.start === b.start && a.machine === b.machine;
const same = (a: Holder | undefined, b: Holder) => matchesHolder(a, b) && heldBy(a, b.pid);

function identified(holder?: Holder) {
  return !!holder && Number.isSafeInteger(holder.pid) && holder.pid > 0 && typeof holder.start === 'string' && !!holder.start && !!holder.machine;
}

function owner(file: string) {
  const holder = readHolder(file);
  if (!holder?.start || !identified(holder) || !heldBy(holder, holder.pid)) throw new Error('无法核实持锁进程和启动时间');
  return { pid: holder.pid, start: holder.start, machine: holder.machine };
}

function journal(data: string, prefix: string): Attempt | null {
  const intent = readReleaseIntent(data);
  if (!intent && existsSync(join(data, 'release-intent.json'))) throw new Error('上线记录损坏，请先核实');
  if (!intent || intent.handoff === undefined) return null;
  const h = intent.handoff;
  if (!h || !intent.attempt_id || !identified(h.host) || (h.installer && !identified(h.installer))
      || (!h.installer && h.phase !== 'approved' && h.phase !== 'finished') || !isVersion(h.from) || !isVersion(intent.version)
      || h.prefix !== realpathSync.native(prefix) || h.data_dir !== realpathSync.native(data)
      || typeof h.allow_migration !== 'boolean' || !/^[0-9a-f]{64}$/.test(intent.sha256)) {
    throw new Error('发布授权和当前安装不符，请先核实');
  }
  return intent as Attempt;
}

export function handoffStatus(data: string, prefix: string) {
  try {
    const intent = journal(data, prefix);
    if (!intent) return null;
    const h = intent.handoff;
    const current = readCurrent(prefix);
    const state = (): 'unclaimed' | 'installing' | 'unknown' | 'finished' => {
      if (h.phase === 'finished') {
        return handoffReceipt(intent) ? 'finished' : 'unknown';
      }
      if (h.phase === 'approved' && current === h.from && !h.installer) return 'unclaimed';
      return h.installer && same(readHolder(layoutOf(prefix).lock), h.installer) ? 'installing' : 'unknown';
    };
    return { state: state(), phase: h.phase, current, attempt_id: intent.attempt_id };
  } catch { return { state: 'unknown' as const }; }
}

export function unresolvedRelease(data: string, prefix: string): boolean {
  const status = handoffStatus(data, prefix);
  return status !== null && status.state !== 'finished';
}

function validateFiles(intent: Attempt) {
  const { backup, allow_migration } = intent.handoff;
  if (statSync(intent.file).size !== intent.bytes || digest(intent.file) !== intent.sha256) throw new Error('授权包的大小或摘要已变');
  if (backup) {
    if (digest(backup.file) !== backup.sha256) throw new Error('升级前的备份已变');
    verifySnapshot(backup.file);
  } else if (allow_migration || intent.run_id === 'host-update') throw new Error('缺少升级前的备份');
}

export function approveRelease(data: string, prefix: string, from: string, intent: ReleaseIntent & TaskReleaseAttempt,
    allowMigration: boolean, backup: string | null) {
  const unlock = tryLock(layoutOf(prefix).lock, () => {});
  if (typeof unlock !== 'function') throw new Error('另一个安装正在进行');
  try {
    if (unresolvedRelease(data, prefix) || readCurrent(prefix) !== from) throw new Error('上次上线仍待核实，或当前版本已变');
    const handoff: ReleaseHandoff = {
      prefix: realpathSync.native(prefix), data_dir: realpathSync.native(data), from, allow_migration: allowMigration,
      host: owner(lockFile(data)), backup: backup ? { file: backup, sha256: digest(backup) } : null,
      phase: 'approved', changed_at: stamp(),
    };
    const attempt = { ...intent, handoff };
    validateFiles(attempt);
    writeReleaseIntent(data, attempt);
  } finally { unlock(); }
}

function finish(intent: Attempt, result: ReleaseResult) {
  const h = intent.handoff;
  const done: Attempt = { ...intent, handoff: { ...h, phase: 'finished', changed_at: stamp(), result } };
  if (!handoffReceipt(done) || result.in_use !== readCurrent(h.prefix)) throw new Error('上线结果和尝试不符');
  writeReleaseIntent(h.data_dir, done);
  writeReleaseResult(h.data_dir, result);
}

function failed(intent: Attempt, line: string) {
  finish(intent, { at: stamp(), from: intent.handoff.from, to: intent.version, in_use: intent.handoff.from,
    verified: false, ok: false, rolled_back: false, lines: [line],
    task_release: { run_id: intent.run_id, attempt_id: intent.attempt_id } });
}

// Failure of the starter is conclusive only if no installer has claimed the attempt.
export function launchFailed(data: string, prefix: string, attempt: TaskReleaseAttempt, reason: string) {
  const unlock = tryLock(layoutOf(prefix).lock, () => {});
  if (typeof unlock !== 'function') return;
  try {
    const intent = journal(data, prefix);
    if (intent && matchesAttempt(intent, attempt) && intent.handoff.phase === 'approved') failed(intent, reason);
  } finally { unlock(); }
}

// All four timestamps came from toISOString. Date.parse alone accepts
// zone-less input and normalizes invalid calendar dates.
function instant(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

// A pre-UTC macOS approval names an unzoned lock. Bind it to the authenticated
// host that was already serving this installation when the approval was written.
function legacyHost(intent: Attempt, lock: Holder | undefined, live?: Running) {
  const h = intent.handoff;
  if (!live || !matchesHolder(lock, h.host) || !lock.legacyClaimedAt || live.pid !== lock.pid ||
      live.version !== h.from || live.programDir !== join(h.prefix, 'versions', h.from) ||
      realpathSync.native(live.dataDir) !== h.data_dir || !recordedInstance(h.data_dir, live)) return;
  const processAt = legacyMacProcessStart(lock);
  const locked = instant(lock.legacyClaimedAt), started = instant(live.startedAt), requested = instant(intent.at);
  if (processAt !== undefined && processAt <= locked && locked <= started && started <= requested && requested <= instant(h.changed_at)) {
    return { processAt, locked };
  }
}

export function claimRelease(data: string, prefix: string, attempt: TaskReleaseAttempt, version: string, migrate: boolean, live?: Running) {
  const lock = layoutOf(prefix).lock;
  const installer = owner(lock);
  const intent = journal(data, prefix);
  if (installer.pid !== process.pid || !intent || !matchesAttempt(intent, attempt) || intent.version !== version ||
      intent.handoff.phase !== 'approved' || intent.handoff.installer || intent.handoff.allow_migration !== migrate ||
      intent.handoff.from !== readCurrent(prefix)) {
    throw new Error('上线尝试、原服务或迁移授权已变，拒绝接手');
  }
  const host = readHolder(lockFile(data));
  const legacy = legacyHost(intent, host, live);
  if (!legacy && !same(host, intent.handoff.host)) throw new Error('原服务身份无法核实，拒绝接手');
  const approved = intent;
  validateFiles(approved);
  function guarded() {
    const current = journal(data, prefix);
    if (!current || !matchesAttempt(current, attempt) || !same(readHolder(lock), installer) ||
        JSON.stringify(current) !== JSON.stringify(approved)) throw new Error('安装器已经失去这次上线的归属');
  }
  function advance(phase: ReleaseHandoff['phase'], manifest?: string) {
    guarded();
    const before = approved.handoff.phase;
    if (!(before === 'approved' && phase === 'claimed' || before === 'claimed' && phase === 'switching' ||
        before === 'switching' && phase === 'switched' || before === 'switched' && phase === 'checking' && manifest ||
        (before === 'checking' || before === 'switched') && phase === 'rollback')) throw new Error('上线阶段不符');
    approved.handoff = { ...approved.handoff, phase, changed_at: stamp(), installer, ...(manifest && { manifest }) };
    writeReleaseIntent(data, approved);
  }
  advance('claimed');
  return {
    advance,
    async verifyHost(service: Running) {
      const changed = new Error('原服务已更换，不能停止');
      if (service.pid !== approved.handoff.host.pid) throw changed;
      if (legacy) {
        if (!live || service.port !== live.port || service.token !== live.token || service.startedAt !== live.startedAt) throw changed;
        validateFiles(approved);
        const fresh = await instanceAt(live.port, live.token);
        const again = legacyHost(approved, readHolder(lockFile(data)), fresh ?? undefined);
        if (!fresh || fresh.startedAt !== live.startedAt || !again || again.processAt !== legacy.processAt ||
            again.locked !== legacy.locked || readCurrent(prefix) !== approved.handoff.from) throw changed;
      } else if (!same(readHolder(lockFile(data)), approved.handoff.host)) throw changed;
      guarded();
    },
    finish(result: ReleaseResult) { guarded(); finish(intent, result); },
  };
}

// No replay of stop, switch or rollback. Only a fenced, pre-mutation failure, or a
// candidate already running under its own record, can be reconciled automatically.
export async function recoverHandoff(data: string, prefix: string) {
  const pending = handoffStatus(data, prefix);
  if (!pending || pending.state === 'finished' || pending.state === 'installing') return;
  if (!pending.phase || !['approved', 'claimed', 'checking'].includes(pending.phase)) return;
  const first = journal(data, prefix);
  if (!first || (first.handoff.phase === 'approved' && holderAlive(first.handoff.host))) return;
  const unlock = tryLock(layoutOf(prefix).lock, () => {});
  if (typeof unlock !== 'function') return;
  try {
    const intent = journal(data, prefix);
    if (!intent || !matchesAttempt(intent, first)) return;
    const h = intent.handoff;
    if (h.installer && holderAlive(h.installer)) return;
    const current = readCurrent(prefix);
    if (current === h.from && (h.phase === 'claimed' || (h.phase === 'approved' && !holderAlive(h.host)))) {
      const host = owner(lockFile(data));
      if (host.pid === process.pid) failed(intent, '安装在切换前中断，已封存这次尝试，未重新启动安装器');
      return;
    }
    if (h.phase !== 'checking' || current !== intent.version || !h.manifest) return;
    validateFiles(intent);
    const programDir = join(h.prefix, 'versions', current);
    const host = owner(lockFile(data));
    const live = await serviceState(data);
    if (live.state !== 'running' || live.pid !== process.pid || live.version !== current ||
        host.pid !== live.pid || host.machine !== h.host.machine ||
        live.programDir !== programDir || releaseVersion(programDir) !== current || digest(join(programDir, 'release.json')) !== h.manifest ||
        !readRecord(prefix)?.files.includes('versions/' + current)) return;
    const check = await checkRelease({ pollMs: 500, startWaitMs: 60000, stopWaitMs: 60000 }, { version: current, programDir, dataDir: data });
    if (!check.ok || check.pending?.length || readCurrent(prefix) !== current ||
        !same(readHolder(lockFile(data)), host) || !heldBy(owner(layoutOf(prefix).lock), process.pid)) return;
    finish(intent, { at: stamp(), from: h.from, to: current, in_use: current, verified: true, ok: true, rolled_back: false,
      lines: ['重启后重新核对了已切换的版本', ...check.lines], task_release: { run_id: intent.run_id, attempt_id: intent.attempt_id } });
  } finally { unlock(); }
}
