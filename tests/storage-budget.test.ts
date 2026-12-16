// Prevent a space preview from leaking private paths, double counting copies or promising rollback.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { REPO, tempDir } from './cli-helpers.ts';
import { storageBudget } from '../service/storage-budget.ts';
import { localStorage } from '../cli/storage.ts';

const G = 2 ** 30;
const plan = { package: G, backup: 2 * G, daily: 0, unpack: G, migration: 0, writes: G, verify: G, restore: 3 * G };
const volume = { device: '1', roles: ['data', 'upgrade', 'versions'], total: 40 * G, reserved: G, available: 6 * G };
function run(t: TestContext, input?: unknown, data = tempDir(t), args: string[] = []) {
  return spawnSync(process.execPath, [join(REPO, 'cli/main.ts'), 'doctor', '--storage',
    ...(input === undefined ? [] : ['--stdin']), ...args], {
    env: { ...process.env, TYCHO_DATA: data, TYCHO_PREFIX: tempDir(t) },
    input: input === undefined ? '' : JSON.stringify(input), encoding: 'utf8',
  });
}

test('40 GiB, concurrent writes and rollback compete on the same disk', t => {
  const result = run(t, { plan, sample: { at: Date.now(), volumes: [volume], files: [] } });
  assert.equal(result.status, 0, result.stderr);
  const disk = JSON.parse(result.stdout).volumes[0];
  assert.equal(disk.used, 33 * G);
  assert.equal(disk.upgrade, 5 * G);
  assert.equal(disk.verification, 6 * G);
  assert.equal(disk.rollback, 8 * G);
  assert.equal(disk.shortfall, 2 * G);
  assert.equal(disk.reclaimable, null);
});

const digest = 'a'.repeat(64);
const copy = { kind: 'upgrade', device: '1', ino: '11', size: G, allocated: G / 2, sha256: digest, point: '2026-12-16' };
const at = Date.now();
const sample = { at, volumes: [volume], files: [copy] };

test('cross-version retries, hard links and archive members have distinct accounting', () => {
  const files = [
    { ...copy, version: '1.6.5', reasons: ['handoff'] },
    { ...copy, kind: 'migration' },
    { ...copy, ino: '12', version: '1.7.1', reasons: ['rollback'] },
    { ...copy, ino: '13', version: '1.7.1', kind: 'retry', sha256: 'b'.repeat(64) },
    { ...copy, ino: '14', kind: 'archive', sha256: undefined, members: [copy, copy] },
    { ...copy, ino: '15', kind: 'output', reasons: ['active', 'unuploaded'] },
  ];
  const disk = storageBudget({ ...sample, files }, plan, at).volumes[0]!;
  assert.equal(disk.allocated, 5 * G / 2);
  assert.equal(disk.unattributed, 33 * G - 5 * G / 2);
  assert.equal(disk.overlap, G);
  assert.equal(disk.points[0]!.coverage, 'same_disk');
  assert.ok(disk.points[0]!.reasons.includes('handoff'));
  assert.ok(disk.points[0]!.reasons.includes('linked'));
  assert.ok(disk.points.some(p => p.reasons.includes('rollback')));
  assert.ok(disk.points.some(p => p.reasons.includes('unuploaded') && p.reasons.includes('active')));
  assert.equal(disk.points.find(p => p.kind === 'retry')!.coverage, 'unproven');
  assert.equal(disk.reclaimable, null);
});

test('split volumes cannot lend space, identity, or rollback assurance', () => {
  const view = storageBudget({ ...sample, volumes: [
    { ...volume, roles: ['data', 'upgrade'] }, { ...volume, roles: ['versions'], device: '2', available: 0 },
  ], files: [copy, { ...copy, device: '2' }] }, plan, at);
  assert.deepEqual(view.volumes.map(d => d.shortfall), [G, G]);
  for (const disk of view.volumes) {
    assert.equal(disk.allocated, G / 2);
    assert.equal(disk.overlap, 0);
    assert.equal(disk.points[0]!.coverage, 'other_volume');
    assert.equal(disk.reclaimable, null);
  }
});

test('stale, denied, changing, unsafe and unmeasured facts stay unknown', () => {
  for (const s of [{ ...sample, at: at - 121000 }, { ...sample, at: at + 1 },
    { ...sample, volumes: [{ ...volume, fault: 'permission' }] },
    { ...sample, volumes: [{ ...volume, available: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...sample, incomplete: true }, { ...sample, files: [copy, { ...copy, size: 1 }] }]) {
    const disk = storageBudget(s, plan, at).volumes[0]!;
    assert.equal(disk.shortfall, null);
    assert.equal(disk.overlap, null);
    assert.equal(disk.reclaimable, null);
  }
  assert.equal(storageBudget(sample, { ...plan, verify: null }, at).volumes[0]!.shortfall, null);
  assert.equal(storageBudget(sample, { ...plan, unpack: Number.MAX_SAFE_INTEGER }, at).volumes[0]!.peak, null);
  assert.equal(storageBudget({ ...sample, files: [{ ...copy, allocated: null }] }, plan, at).volumes[0]!.allocated, null);
  assert.throws(() => storageBudget({ ...sample, volumes: [volume, volume] }, plan, at));
});

test('local metadata only, fixed scope, no repair or path disclosure', t => {
  const data = tempDir(t);
  const backups = join(data, 'host-updates', 'backups');
  mkdirSync(backups, { recursive: true });
  const file = join(backups, 'ledger-pre-upgrade-2026-12-15T12-10-11-100Z-v1.6.5.db');
  writeFileSync(file, 'synthetic data');
  linkSync(file, join(data, 'ledger.before-v72.db'));
  writeFileSync(join(data, 'ledger.db'), 'synthetic ledger');
  writeFileSync(join(data, 'login-token'), 'top secret');
  const before = readdirSync(data, { recursive: true });
  const result = run(t, undefined, data);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(JSON.stringify(data).slice(1, -1)));
  assert.doesNotMatch(result.stdout, /top secret|login-token|synthetic|ledger\.db/);
  const report = JSON.parse(result.stdout);
  assert.ok(report.volumes.flatMap((d: { points: unknown[] }) => d.points).some((p: { kind: string }) => p.kind === 'upgrade'));
  assert.equal(run(t, undefined, data, ['--fix']).status, 2);
  assert.deepEqual(readdirSync(data, { recursive: true }), before);
});

test('reject oversized input and never print raw fields on parse errors', t => {
  for (const input of [{ sample: { path: '/private', secret: digest } }, { sample, plan, secret: '/private'.repeat(70000) }]) {
    const result = run(t, input);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr + result.stdout, /private|aaaaaaa/);
  }
});


test('unmeasured recovery content, malformed IDs and inconsistent disk usage cannot prove savings', () => {
  const daily = { ...copy, kind: 'daily', reasons: ['policy', 'unique'], sha256: undefined };
  const d = storageBudget({ ...sample, files: [daily] }, plan, at).volumes[0]!;
  assert.equal(d.overlap, null);
  assert.ok(d.points[0]!.reasons.includes('unique'));
  assert.equal(d.points[0]!.coverage, 'unproven');
  const impossible = storageBudget({ ...sample, files: [{ ...copy, allocated: 39 * G }] }, plan, at).volumes[0]!;
  assert.equal(impossible.allocated, null);
  assert.equal(impossible.shortfall, null);
  const empty = storageBudget({ ...sample, files: [{ ...daily, ino: null }] }, plan, at).volumes[0]!;
  assert.equal(empty.allocated, null);
  assert.throws(() => storageBudget({ ...sample, files: Array(2049).fill(copy) }, plan, at));
  assert.throws(() => storageBudget({ ...sample, volumes: [volume, { ...volume, device: '2' }] }, plan, at));
  const hidden = storageBudget({ ...sample, files: [{ ...copy, point: '/secret', version: '/secret', path: '/secret' }] }, plan, at);
  assert.doesNotMatch(JSON.stringify(hidden), /secret|aaaaaa|"device"|"ino"/);
});

test('only archive member coverage, repeated members never inflate physical or logical totals', () => {
  const archive = { ...copy, ino: '15', kind: 'archive', members: [copy, copy], size: G / 4 };
  const d = storageBudget({ ...sample, files: [copy, archive] }, plan, at).volumes[0]!;
  assert.equal(d.points[0]!.coverage, 'same_disk');
  assert.equal(d.allocated, G);
  assert.equal(d.overlap, 0);
  assert.equal(d.reclaimable, null);
});

test('local scan stops at the entry cap, still reports the measured free space', t => {
  const data = tempDir(t);
  const tree = join(data, 'repo-worktrees');
  mkdirSync(tree);
  for (let n = 0; n < 1050; n++) writeFileSync(join(tree, String(n)), 'stub');
  const result = run(t, undefined, data);
  assert.equal(result.status, 0, result.stderr);
  const view = JSON.parse(result.stdout);
  assert.equal(view.truncated, true);
  assert.ok(view.volumes[0].points.length <= 1024);
  assert.equal(view.volumes[0].allocated, null);
  assert.ok(view.volumes[0].available > 0);
});

test('daily backup competes on its own volume, absent or ambiguous destinations stay unknown', () => {
  const next = { ...plan, daily: 4 * G };
  assert.equal(storageBudget(sample, next, at).status, 'unknown');
  const separate = { ...volume, device: '9', roles: ['daily'], available: 3 * G };
  const result = storageBudget({ ...sample, volumes: [volume, separate] }, next, at);
  assert.deepEqual(result.volumes.map(d => d.shortfall), [2 * G, G]);
});


test('explicit daily root only, day and version are hints, never certification', t => {
  const data = tempDir(t), daily = tempDir(t);
  const day = join(daily, '2026-12-02');
  mkdirSync(day);
  writeFileSync(join(day, 'ledger.db'), 'fake');
  writeFileSync(join(day, 'backup.json'), 'private');
  const result = run(t, { plan }, data, ['--daily-dir', daily]);
  assert.equal(result.status, 0, result.stderr);
  const disk = JSON.parse(result.stdout).volumes[0];
  assert.equal(disk.points.length, 1);
  assert.equal(disk.points[0].kind, 'daily');
  assert.equal(disk.points[0].point, '2026-12-02');
  assert.ok(disk.points[0].reasons.includes('unverified'));
  assert.equal(disk.reclaimable, null);
  assert.doesNotMatch(result.stdout, /private|backup\.json/);
});

test('a directory link cannot add the target to the inventory', async t => {
  const data = tempDir(t), other = tempDir(t);
  writeFileSync(join(other, 'private'), 'secret');
  symlinkSync(other, join(data, 'repo-worktrees'), process.platform === 'win32' ? 'junction' : 'dir');
  const snapshot = await localStorage(data);
  assert.equal(snapshot.incomplete, true);
  assert.deepEqual(snapshot.files, []);
});

test('directory permission is not disk pressure', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const data = tempDir(t);
  chmodSync(data, 0o500);
  try {
    const snapshot = await localStorage(data);
    const disk = storageBudget(snapshot, plan, Date.now()).volumes[0]!;
    assert.equal(disk.fault, 'permission');
    assert.equal(disk.available, null);
    assert.equal(disk.shortfall, null);
  } finally { chmodSync(data, 0o700); }
});

test('a package mount cannot borrow the ledger volume, even on a retry', () => {
  const packages = { ...volume, device: '8', roles: ['release'], available: 0 };
  const view = storageBudget({ ...sample, volumes: [volume, packages] }, plan, at);
  assert.deepEqual(view.volumes.map(d => d.shortfall), [G, G]);
  const replay = storageBudget({ ...sample, volumes: [volume, packages] }, { ...plan, package: 0 }, at);
  assert.deepEqual(replay.volumes.map(d => d.shortfall), [G, 0]);
});
