// Prevent losing low-space warnings in poll, or turning a diagnostic into an admission gate.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outputReport } from '../service/node-output.ts';
import { captureController, DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { inventoryIssue } from '../node/output-inventory.ts';
import { readFence, cost } from '../node/output-files.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { tempDir } from './cli-helpers.ts';
import { machineOutputView, spaceProblems } from '../service/node-space.ts';
import { volumeNumbers, volumeFault, volumesOf } from '../service/volume-space.ts';
import { workspaceProblem } from '../node/workspace-problem.ts';
import { backupSpace } from '../service/backup-space.ts';
import { chmodSync, linkSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const capacity = { limit_bytes: 1024, used_bytes: 10, reserved_bytes: 124, external_bytes: 0, free_bytes: 900, available_runs: 9 };
const space = { at: Date.now(), per_run: 100, volumes: [
  { roles: ['data', 'output'], available: 80, inodes: 5, reserved: 32 },
] };
function poll(sample: unknown) {
  return outputReport({ capacity: { ...capacity, space: sample }, references: { items: [] }, legacy: { items: [] } })!.capacity;
}
test('low physical space survives poll without reducing logical slots or leaking private fields', () => {
  const result = poll({ ...space, path: '/private', volumes: [{ ...space.volumes[0], dev: 888, label: 'secret' }] });
  assert.deepEqual(result.space, space);
  assert.equal(result.available_runs, 9);
  assert.equal(result.issue, undefined);
});

test('capture samples once per survey and uses the real reservation including overhead', async t => {
  const controller = captureController(tempDir(t), 'node', selectProcesses(), () => {});
  await controller.refresh();
  const result = controller.report().capacity.space;
  assert.equal(result?.per_run, cost(DEFAULT_OUTPUT_POLICY.raw_bytes, DEFAULT_OUTPUT_POLICY.result_bytes));
  assert.deepEqual(result!.volumes.flatMap(v => v.roles).sort(), ['data', 'output']);
  assert.ok(result!.volumes[0]!.available! > 0);
});

test('bavail excludes reserved blocks, unknown inode counts and overflow never mean zero', () => {
  const facts = { bsize: 8n, blocks: 32n, bfree: 14n, bavail: 10n, files: 5n, ffree: 0n };
  assert.deepEqual(volumeNumbers(facts), { available: 80, reserved: 32, inodes: 0 });
  assert.equal(volumeNumbers({ ...facts, files: 0n }).inodes, null);
  assert.equal(volumeNumbers({ ...facts, bsize: 2n ** 60n }).available, null);
  assert.equal(volumeNumbers({ ...facts, bavail: -1n }).available, null);
  assert.equal(volumeFault({ code: 'EACCES' }), 'permission');
  assert.equal(volumeFault({ code: 'EROFS' }), 'readonly');
});

test('distinguish same-volume pressure, missing reports, budget, permissions, lock and recovery', () => {
  const fresh = poll({ ...space, volumes: [{ ...space.volumes[0], available: 500 }] });
  const check = (c: typeof fresh) => spaceProblems(true, c, space.at);
  assert.deepEqual(check(poll(space)), ['low']);
  assert.deepEqual(check({ ...fresh, available_runs: 0, free_bytes: 1 }), ['budget']);
  assert.deepEqual(check({ ...fresh, issue: 'EACCES /private' }), ['permission']);
  assert.deepEqual(check({ ...fresh, issue: '输出启动fence归属不符或格式未知' }), ['lock']);
  assert.deepEqual(check(poll({ ...space, volumes: [...space.volumes, ...space.volumes] })), ['legacy']);
  assert.deepEqual(check(poll({ ...space, volumes: [{ ...space.volumes[0], inodes: 0 }] })), ['inode', 'low']);
  assert.deepEqual(check(poll({ ...space, volumes: [{ ...space.volumes[0], available: null }] })), ['unknown']);
  assert.deepEqual(spaceProblems(true, fresh, space.at + 121000), ['stale']);
  assert.deepEqual(spaceProblems(false, fresh, space.at), ['offline']);
  assert.deepEqual(check(fresh), []);
});

test('workspace errors keep actionable causes but hide paths and do not guess a lock owner', () => {
  for (const [code, match] of [['WORKSPACE_LOCK_TIMEOUT', /保留.*锁/], ['EACCES', /权限/], ['ENOSPC', /磁盘/], ['EDQUOT', /配额/]] as const) {
    const result = workspaceProblem(Object.assign(new Error('/private/token'), { code, detail: { holder: null } }));
    assert.match(result, match);
    assert.doesNotMatch(result, /private/);
  }
});

test('backup preview treats handoff, migration and only copies as protected, counts links once', async t => {
  const data = tempDir(t), dir = join(data, 'daily'), day = join(dir, '2026-10-01');
  const upgrades = join(data, 'host-updates', 'backups');
  for (const path of [upgrades, day]) mkdirSync(path, { recursive: true });
  const current = join(upgrades, 'ledger-pre-upgrade-2026-11-01T12-10-11-100Z-v1.7.0.db');
  const earlier = join(upgrades, 'ledger-pre-upgrade-2026-10-01T12-10-11-100Z-v1.6.2.db');
  writeFileSync(current, 'sole copy');
  writeFileSync(earlier, 'older');
  writeFileSync(join(day, 'ledger.db'), 'daily');
  writeFileSync(join(day, 'backup.json'), JSON.stringify({ at: '2026-10-01T12:00:00Z', ledger_bytes: 5 }));
  const initial = await backupSpace(data, dir, current);
  linkSync(current, join(data, 'ledger.before-v72.db'));
  const view = await backupSpace(data, dir, current);
  assert.deepEqual(view.counts, { daily: 1, rollback: 1, upgrade: 1, migration: 1 });
  assert.equal(view.volumes.length, 1);
  assert.equal(view.shared, 1);
  assert.equal(view.incomplete, false);
  assert.equal(view.allocated, initial.allocated);
  assert.equal(view.reclaimable, null);
  assert.equal(view.rollback, 'located');
  assert.equal(readFileSync(current, 'utf8'), 'sole copy');
  assert.ok(!JSON.stringify(view).includes(data));
  assert.equal((await backupSpace(data, dir, join(data, 'absent'))).rollback, 'unknown');
  writeFileSync(join(day, 'backup.json'), 'bad');
  const broken = await backupSpace(data, dir);
  assert.equal(broken.incomplete, true);
  assert.equal(broken.counts.daily, 0);
});

test('a real corrupt output lock stays untouched and its contents stay local', async t => {
  const root = tempDir(t), source = 'f'.repeat(64);
  const lock = join(root, source, 'writer.lock');
  mkdirSync(join(root, source));
  writeFileSync(lock, 'private content');
  const lease = { root, source, nodeId: 'lab', run_dir: 'tasks/t/runs/r', raw_bytes: 1, result_bytes: 1, reserved_bytes: 1 };
  await assert.rejects(readFence(lease), error => {
    const issue = inventoryIssue(error, 'inventory');
    assert.doesNotMatch(issue, /private content/);
    assert.deepEqual(spaceProblems(true, { ...capacity, issue }, Date.now()), ['lock']);
    return true;
  });
  assert.equal(readFileSync(lock,'utf8'), 'private content');
});

test('read-only directory is distinguished from a full disk and recovers after fixture permissions return',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
    const root = tempDir(t);
    const read = async () => (await volumesOf([['data', root]]))[0]!;
    chmodSync(root, 0o500);
    try {
      assert.equal((await read()).fault, 'permission');
    } finally { chmodSync(root, 0o700); }
    assert.equal((await read()).fault, undefined);
  });

test('a separate output mount uses its own available space and unfilled reservations', () => {
  const disk = space.volumes[0]!;
  const result = poll({ ...space, volumes: [{ ...disk, roles: ['data'], available: 10000 }, { ...disk, roles: ['output'], available: 100 }] });
  assert.deepEqual(spaceProblems(true, result, space.at), ['committed']);
  assert.deepEqual(spaceProblems(true, { ...result, reserved_bytes: 10 }, space.at), []);
  assert.deepEqual(spaceProblems(true, { ...result, reserved_bytes: 10, available_runs: 1 }, space.at), ['last']);
});

test('inventory JSON diagnostics keep only known program labels for old and new reports', () => {
  const issue = '输出存储无法核实（output 预留回收 · JSON 格式损坏 · output/aaaaaaaaaa…/lease.json）';
  const classify = (issue: string) => spaceProblems(true, { ...capacity, issue }, Date.now());
  assert.deepEqual(classify(issue), ['json']);
  const view = machineOutputView({ runOutputCaptureMeta: () => { throw new Error(); } }, { id: 'm', nodeId: 'n' },
    outputReport({ capacity: { ...capacity, issue }, references: { items: [] }, legacy: { items: [] } })!, true);
  assert.equal(view?.invalidFile, 'lease.json');
  assert.doesNotMatch(JSON.stringify(view), /aaaaaaaaaa|output\//);
  assert.deepEqual(classify(issue.replace('lease.json', 'secret.json')), ['inventory']);
  assert.deepEqual(classify(issue.replace('aaaaaaaaaa…', 'private')), ['inventory']);
  assert.deepEqual(classify(issue.replace('lease.json', 'writer.lock')), ['lock']);
});
