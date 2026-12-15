// Prevent losing low-space warnings in poll, or turning a diagnostic into an admission gate.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outputReport } from '../service/node-output.ts';
import { captureController, DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { cost } from '../node/output-files.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { tempDir } from './cli-helpers.ts';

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

import { spaceProblems } from '../service/node-space.ts';
import { volumeNumbers, volumeFault } from '../service/volume-space.ts';
import { workspaceProblem } from '../node/workspace-problem.ts';
import { backupSpace } from '../service/backup-space.ts';
import { linkSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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
