// Unknown external delivery, revocation and retries must never evict a recovery point.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs, { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createBackups, type BackupHooks } from '../service/backup.ts';
import { rotationBudget } from '../service/backup-rotation.ts';
import { verifySnapshot } from '../service/db.ts';
import { restoreBackup } from '../service/restore.ts';
import { writeReleaseIntent } from '../service/releases.ts';
import { createPreUpgradeLedgerBackup } from '../service/release-backup.ts';
import { DONE, fixture } from './helpers.ts';
import { confirmExternal } from './backup-external.ts';

test('daily rotation rechecks permission even when reconfiguration waits for publication', async t => {
  const f = fixture(t);
  const dir = join(f.dir, 'daily');
  mkdirSync(dir);
  let day = 1;
  let enabled = true;
  const backups = createBackups({
    dataDir: f.dir, ledger: f.ledger, recovering: () => false,
    config: () => ({ dir: enabled ? dir : '', keepDays: 1, at: '01:00' }),
    clock: { now: () => new Date(2026, 10, day, 12).getTime(), setTimer() {}, clearTimer() {} },
    hooks: { beforeInstall() { if (day === 3) enabled = false; } },
  });
  assert.ok((await backups.trigger()).ok);
  if (process.platform === 'linux') confirmExternal(f.dir, '2026-11-01');
  day = 3;
  assert.ok((await backups.trigger()).ok);
  assert.ok(existsSync(join(dir, '2026-11-01', 'ledger.db')), '撤权后必须保留旧日备');
});

test('retries cannot evict the only pre-upgrade snapshot of the previous version', async t => {
  const { dir } = fixture(t);
  const first = await createPreUpgradeLedgerBackup(dir, '1.7.0');
  for (let i = 0; i < 3; i++) await createPreUpgradeLedgerBackup(dir, '1.7.1');
  assert.ok(existsSync(first), '连续重试后原版回退点必须仍在');
});

const linux = { skip: process.platform !== 'linux' };
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
function audit(data: string) {
  return readFileSync(join(data, 'backup-rotation', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
function daily(t: TestContext) {
  const f = fixture(t);
  const dir = join(f.dir, 'daily');
  mkdirSync(dir);
  let day = 1;
  const config = { dir, keepDays: 14, at: '03:30' };
  const hooks: BackupHooks = {};
  const create = () => createBackups({
    dataDir: f.dir, config: () => config, ledger: f.ledger, recovering: () => false, hooks,
    clock: { now: () => new Date(2026, 10, day, 12).getTime(), setTimer() {}, clearTimer() {} },
  });
  const run = async (n: number) => {
    day = n;
    const backup = create();
    assert.ok((await backup.trigger()).ok);
  };
  const first = join(dir, '2026-11-01');
  return { f, dir, config, hooks, run, first, file: join(first, 'ledger.db') };
}

test('40 GiB model: capacity can expose a shortfall but never consume protected copies', () => {
  const g = 2 ** 30;
  const disk = 40 * g, reserve = g, used = 33 * g;
  const available = disk - reserve - used;
  const report = rotationBudget(5 * g, g, 3 * g);
  assert.equal(report.excess, g);
  assert.equal(report.retained, 4 * g);
  assert.equal(8 * g - available, 2 * g);
  assert.equal(rotationBudget(5 * g, 0, null).excess, null);
  assert.throws(() => rotationBudget(g, 2 * g, 0));
});

test('no hold and an empty outbox do not prove that a daily copy finished syncing', linux, async t => {
  const { f, run, file } = daily(t);
  await run(1);
  const before = sha(file);
  await run(16);
  assert.ok(existsSync(file), '外部同步未知，日备必须原位保留');
  assert.equal(sha(file), before);
  const events = audit(f.dir);
  assert.ok(events.some(e => e.action === 'preview' && e.digest && e.estimate === null));
  assert.equal(events.at(-1).externalUnknown, 1);
  assert.equal(events.at(-1).preview, true);
  assert.equal(events.at(-1).capacity.reclaimable, 0);
  assert.ok(!audit(f.dir).some(e => e.action === 'plan' || e.action === 'removed'));
});

test('a successful installer handoff does not settle external delivery of an upgrade copy', linux, async t => {
  const { dir } = fixture(t);
  const publish = () => createPreUpgradeLedgerBackup(dir, '1.7.0', () => true);
  const first = await publish();
  const before = sha(first);
  settled(dir, first, 0);
  const next = await publish();
  settled(dir, next, 1);
  await publish();
  await publish();
  assert.ok(existsSync(first), '外部交付未知，升级副本必须原位保留');
  assert.equal(sha(first), before);
  assert.ok(audit(dir).some(e => e.action === 'preview' && e.name === basename(first)));
  assert.ok(!audit(dir).some(e => e.action === 'plan' || e.action === 'removed'));
});

for (const scenario of ['sync', 'delivery', 'expired', 'digest', 'linked', 'withdrawn', 'replaced']) {
  test('external receipt cannot clear an expired copy on ' + scenario, linux, async t => {
    const { f, run, file, hooks, first } = daily(t);
    await run(1);
    const original = sha(file);
    const changes: Record<string, unknown> = {};
    if (scenario === 'expired') changes.validUntil = new Date(0).toISOString();
    if (scenario === 'sync') changes.sync = 'in_progress';
    if (scenario === 'delivery') changes.delivery = 'unknown';
    if (scenario === 'digest') changes.digest = '0'.repeat(64);
    const proof = confirmExternal(f.dir, first, changes);
    if (scenario === 'linked') linkSync(proof, join(f.dir, 'alias'));
    if (scenario === 'withdrawn') hooks.removeExpired = async () => fs.unlinkSync(proof);
    if (scenario === 'replaced') hooks.removeExpired = async () => {
      renameSync(proof, proof + '.previous');
      confirmExternal(f.dir, first);
    };
    await run(16);
    assert.equal(sha(file), original);
    const events = audit(f.dir);
    assert.equal(events.some(e => e.action === 'plan'), !!hooks.removeExpired);
    assert.ok(!events.some(e => e.action === 'commit' || e.action === 'removed'));
  });
}

test('the hold reports a byte estimate and the comparison command cannot apply it', linux, async t => {
  const { f, run, file } = daily(t);
  await run(1);
  confirmExternal(f.dir, '2026-11-01');
  writeFileSync(join(f.dir, 'backup-rotation.hold'), '');
  await run(16);
  const report = join(f.dir, 'backup-rotation', 'daily-latest.json');
  const result = JSON.parse(execFileSync(process.execPath, ['scripts/rotation-preview.ts', report, '1'], { encoding: 'utf8' }));
  assert.ok(result.preview && result.capacity.reclaimable > 0);
  assert.equal(result.capacity.excess, result.capacity.allocated - result.capacity.reclaimable - 1);
  assert.equal(result.capacity.reclaimable, audit(f.dir).find(e => e.action === 'preview').estimate);
  assert.ok(existsSync(file));
});

test('no audit space after planning leaves the original in place', linux, async t => {
  const { f, hooks, run, file } = daily(t);
  await run(1);
  confirmExternal(f.dir, '2026-11-01');
  const statfs = fs.statfsSync;
  hooks.removeExpired = async () => {
    fs.statfsSync = (() => ({ bsize: 4096n, bavail: 0n })) as unknown as typeof statfs;
    syncBuiltinESMExports();
  };
  try { await run(16); }
  finally { fs.statfsSync = statfs; syncBuiltinESMExports(); }
  assert.ok(existsSync(file));
  assert.ok(audit(f.dir).some(e => e.reason?.includes('审计空间')));
});

test('withdrawal after one unlink protects the remaining prefix until a fresh check', linux, async t => {
  const { f, run, first, dir } = daily(t);
  await run(1);
  const proof = confirmExternal(f.dir, first);
  const parked = first + '.retiring';
  const unlink = fs.unlinkSync;
  const removed: string[] = [];
  fs.unlinkSync = path => {
    unlink(path);
    if (String(path).startsWith(parked + '/')) {
      removed.push(String(path));
      if (removed.length === 1) unlink(proof);
    }
  };
  syncBuiltinESMExports();
  try {
    await run(16);
    assert.equal(removed.length, 1);
    const remaining = readdirSync(parked);
    assert.ok(remaining.length);
    await run(16);
    assert.deepEqual(readdirSync(parked), remaining);
    assert.ok(!audit(f.dir).some(e => e.action === 'removed'));
    const out = join(f.dir, 'while-paused');
    restoreBackup(out, join(dir, '2026-11-16'));
    assert.ok(verifySnapshot(join(out, 'ledger.db')).has('restore'));
    confirmExternal(f.dir, first);
    await run(16);
    assert.ok(!existsSync(parked));
    assert.equal(removed.length, new Set(removed).size);
    assert.equal(audit(f.dir).filter(e => e.action === 'removed').length, 1);
  } finally { fs.unlinkSync = unlink; syncBuiltinESMExports(); }
});

test('day 14 stays, day 15 resumes after interruption, restores frozen bytes and retries without a second unlink', linux, async t => {
  const { f, run, first, dir, hooks } = daily(t);
  const { run: r } = f.runningRun();
  const text = '隔离附件';
  const object = createHash('sha256').update(text).digest('hex');
  const project_files = [{ id: 'a', name: 'a.txt', path: 'project-files/a.txt', mime: 'text/plain', object_sha256: object }];
  mkdirSync(join(f.dir, 'snapshot-objects'), { recursive: true });
  writeFileSync(join(f.dir, 'snapshot-objects', object), text);
  f.setRunSnapshot(r.id, { ...JSON.parse(r.snapshot_json), project_files });
  f.ledger.settleRun(r.id, 0, DONE);
  f.force("UPDATE outbox SET state='sent'");
  mkdirSync(join(f.dir, 'runs'), { recursive: true });
  writeFileSync(join(f.dir, 'runs', 'trace'), '日志');
  await run(1);
  const proof = confirmExternal(f.dir, first);
  await run(15);
  assert.ok(existsSync(first));
  hooks.afterExpiryPark = () => fs.unlinkSync(proof);
  await run(16);
  assert.ok(existsSync(first + '.retiring'), JSON.stringify(audit(f.dir)));
  delete hooks.afterExpiryPark;
  const parked = join(first + '.retiring', 'ledger.db');
  const original = sha(parked);
  await run(16);
  assert.equal(sha(parked), original);
  assert.ok(!audit(f.dir).some(e => e.action === 'commit'));
  confirmExternal(f.dir, first);
  await run(16);
  await run(16);
  assert.ok(!existsSync(first) && !existsSync(first + '.retiring'));
  const events = audit(f.dir);
  const removed = events.filter(e => e.action === 'removed');
  assert.equal(removed.length, 1);
  const [event] = removed;
  t.diagnostic('F53 daily ' + JSON.stringify(event));
  assert.ok(event.estimate > 0 && event.rescan);
  assert.equal(event.estimate, event.unlinked);
  assert.equal(event.availableDelta - event.unlinked, event.difference);
  assert.ok(events.some(e => e.resume));
  for (const name of readdirSync(dir)) {
    const src = join(dir, name);
    assert.equal(readFileSync(join(src, 'runs', 'trace'), 'utf8'), '日志');
    const out = join(f.dir, 'restore-' + name);
    restoreBackup(out, src);
    const dbFile = join(out, 'ledger.db');
    assert.equal(verifySnapshot(dbFile).get('schema_version'), '72');
    const reopened = f.open({}, dbFile);
    assert.ok(reopened.getRestore());
    assert.equal(reopened.readRunSnapshot(reopened.getRun(r.id)).project_files?.[0]?.text, text);
  }
});

for (const scenario of ['same size', 'link', 'symlink', 'open', 'moved', 'manifest', 'revoke', 'permission', 'handoff', 'unconfirmed', 'in flight', 'pending output', 'missing output']) {
  test('protect on ' + scenario, linux, async t => {
    const { f, run, dir, hooks, file, first, config } = daily(t);
    if (scenario === 'unconfirmed') f.force("INSERT INTO outbox VALUES ('q','now','c','k','{}','given_up',0,'now','unknown',NULL)");
    if (scenario === 'in flight') f.runningRun();
    if (scenario.endsWith('output')) {
      const { run: r } = f.runningRun();
      f.ledger.settleRun(r.id, 0, DONE);
      f.force("UPDATE outbox SET state='sent'");
      if (scenario === 'missing output') {
        f.force("UPDATE run SET snapshot_json=json_set(snapshot_json,'$.output_capture',json('{}')), capture_result_json=NULL");
      } else f.force("UPDATE run SET capture_result_json = '{\"disposition\":\"held\"}'");
    }
    await run(1);
    confirmExternal(f.dir, first);
    const original = sha(file);
    if (scenario === 'same size') {
      const buf = readFileSync(file);
      buf[buf.length - 1] ^= 1;
      writeFileSync(file, buf);
      assert.notEqual(sha(file), original);
    }
    if (scenario === 'link') linkSync(file, join(f.dir, 'other'));
    if (scenario === 'symlink') symlinkSync(f.path, join(first, 'foreign'));
    if (scenario === 'open') {
      const fd = openSync(file, 'r');
      t.after(() => closeSync(fd));
    }
    if (scenario === 'moved') {
      renameSync(dir, dir + '-old');
      mkdirSync(dir);
      renameSync(join(dir + '-old', basename(first)), first);
    }
    if (scenario === 'manifest') hooks.removeExpired = async path => writeFileSync(join(path, 'owner'), '独有资料');
    if (scenario === 'revoke') hooks.removeExpired = async () => { config.keepDays = 90; };
    if (scenario === 'permission') hooks.removeExpired = async () => chmodSync(file, 0o644);
    if (scenario === 'handoff') writeFileSync(join(f.dir, 'release-intent.json'), '{}');
    const before = sha(file);
    await run(16);
    assert.equal(sha(file), before);
    assert.ok(!audit(f.dir).some(e => e.action === 'removed'));
    if (scenario === 'open') assert.ok(audit(f.dir).some(e => e.reason?.includes('正在使用')));
    if (scenario.endsWith('output')) assert.ok(audit(f.dir).some(e => e.reason?.includes('输出未确认')));
    if (scenario === 'manifest') assert.equal(readFileSync(join(first, 'owner'), 'utf8'), '独有资料');
  });
}

function settled(data: string, file: string, i: number, from = '1.7.0') {
  const at = new Date().toISOString();
  const task_release = { attempt_id: 'attempt-' + i, run_id: 'host-update' };
  const to = from === '1.7.0' ? '1.7.1' : '1.7.2';
  writeReleaseIntent(data, {
    at, ...task_release, version: to, name: 'archive.tar.gz', bytes: 7, file: join(data, 'archive.tar.gz'), sha256: '0'.repeat(64),
    handoff: { data_dir: data, prefix: data, from, phase: 'finished', changed_at: at, allow_migration: false,
      host: { pid: 123, start: 'start' }, backup: { file, sha256: sha(file) },
      result: { at, from, to, in_use: to, verified: true, rolled_back: false, ok: true, lines: [], task_release } },
  });
}

test('even with confirmed delivery and a new handoff, the only previous version stays restorable', linux, async t => {
  const { dir } = fixture(t);
  const first = await createPreUpgradeLedgerBackup(dir, '1.7.0', () => true);
  const before = sha(first);
  confirmExternal(dir, first);
  settled(dir, first, 0);
  const publish = () => createPreUpgradeLedgerBackup(dir, '1.7.1', () => true);
  const next = await publish();
  settled(dir, next, 1, '1.7.1');
  await publish();
  await publish();
  assert.equal(sha(first), before);
  assert.ok(audit(dir).some(e => e.name === basename(first) && e.reason?.includes('原版回退点')));
  const out = join(dir, 'previous');
  restoreBackup(out, first);
  assert.equal(verifySnapshot(join(out, 'ledger.db')).get('schema_version'), '72');
});

test('a live peer with unreadable descriptors protects an otherwise eligible upgrade copy', linux, async t => {
  const { dir } = fixture(t);
  const publish = () => createPreUpgradeLedgerBackup(dir, '1.7.0', () => true);
  const first = await publish();
  const before = sha(first);
  confirmExternal(dir, first);
  settled(dir, first, 0);
  const second = await publish();
  settled(dir, second, 1);
  const third = await publish();

  // PR_SET_DUMPABLE affects only this child. Its pipe keeps the denial in place through the scan.
  const peer = spawn('python3', ['-I', '-S', '-c', `
import ctypes, sys
if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:
    raise RuntimeError("PR_SET_DUMPABLE")
print("ready", flush=True)
sys.stdin.read()
`]);
  await once(peer, 'spawn');
  const closed = once(peer, 'close');
  try {
    await once(peer.stdout, 'readable');
    assert.equal(peer.stdout.read()?.toString(), 'ready\n');
    const fd = `/proc/${peer.pid}/fd`;
    assert.throws(() => readdirSync(fd), { code: 'EACCES' });
    const fourth = await publish();
    assert.equal(sha(first), before);
    assert.ok([second, third, fourth].every(file => existsSync(file)));
    const events = audit(dir);
    assert.ok(events.some(e => e.name === basename(first) && e.action === 'held' &&
      e.reason.includes('EACCES') && e.reason.includes(fd)), JSON.stringify(events));
    assert.ok(!events.some(e => e.action === 'removed'));
    t.diagnostic('F53 peer EACCES held, digest unchanged, latest three retained');
  } finally {
    peer.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
  const last = await publish();
  assert.ok(!existsSync(first) && existsSync(second) && existsSync(last));
  await publish();
  assert.ok(!existsSync(first) && existsSync(second) && existsSync(last));
  assert.deepEqual(audit(dir).filter(e => e.action === 'removed').map(e => e.name), [basename(first)]);
  t.diagnostic('F53 peer exited, only first removed, re-entry did not remove another copy');
});

test('serializes upgrade publication, keeps three and the pinned rollback, and checks the original restore program', linux, async t => {
  const { dir } = fixture(t);
  const publish = () => createPreUpgradeLedgerBackup(dir, '1.7.0', () => true);
  const pending = publish();
  await assert.rejects(publish(), /运行|锁/);
  const first = await pending;
  confirmExternal(dir, first);
  settled(dir, first, 0);
  const second = await publish();
  await publish();
  await publish();
  assert.ok(existsSync(first), 'still pinned');
  settled(dir, second, 1);
  const promotion = join(dir, 'host-updates', 'promotion');
  mkdirSync(promotion);
  const active = join(promotion, 'active.json');
  writeFileSync(active, JSON.stringify({ auth: { target: dir }, backup: first }));
  await publish();
  assert.ok(existsSync(first) && audit(dir).some(e => e.reason?.includes('发布尝试仍引用')));
  writeFileSync(active, JSON.stringify({ auth: { target: dir }, backup: second }));
  await createPreUpgradeLedgerBackup(dir, '1.7.0');
  assert.ok(existsSync(first), '外部回执不能补足缺失的授权回调');
  const last = await publish();
  assert.ok(!existsSync(first) && existsSync(second), JSON.stringify(audit(dir)));
  const removed = audit(dir).filter(e => e.action === 'removed');
  assert.equal(removed.length, 1);
  t.diagnostic('F53 upgrade ' + JSON.stringify(removed[0]));
  assert.equal(removed[0].unlinked, statSync(last).blocks * 512);
  restoreBackup(join(dir, 'today'), last);
  assert.equal(verifySnapshot(join(dir, 'today', 'ledger.db')).get('schema_version'), '72');
  // Missing history must fail the gate without fetching from inside the test.
  const revision = '6ce75d4143975aa814857c53923320fbb3eaefae';
  const original = join(dir, 'v1.7.0');
  mkdirSync(original);
  const archive = join(dir, 'original.tar');
  execFileSync('git', ['archive', '--output', archive, revision], { env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
  execFileSync('tar', ['-xf', archive, '-C', original]);
  const target = join(dir, 'rollback');
  execFileSync(process.execPath, [join(original, 'service/restore.ts'), '--from', second], {
    cwd: original, env: { ...process.env, TYCHO_DATA: target, TYCHO_PREFIX: join(dir, 'prefix') },
  });
  const path = join(target, 'ledger.db');
  assert.ok(verifySnapshot(path).has('restore'));
  using db = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  t.diagnostic('F53 rollback ' + revision + ' integrity_check ok foreign_key_check 0');
});
