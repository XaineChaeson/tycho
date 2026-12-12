// An old watch can outlive two updates. Never reclaim a pinned runtime or infer support from version alone.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { layoutOf } from '../cli/paths.ts';
import { processStart, machineId } from '../service/lock.ts';
import { compatibleWatchRuntime, pinnedVersions } from '../node/watch-runtime.ts';
import { realApp, releaseRoot, tempDir } from './cli-helpers.ts';

test('版本号相邻也要核实两份程序与清单，兼容范围可撤回', t => {
  const layout = layoutOf(tempDir(t)), source = releaseRoot(t);
  const a = realApp(join(layout.versions, '1.1.1'), '1.1.1', { source });
  const b = realApp(join(layout.versions, '1.1.2'), '1.1.2', { source });
  assert.equal(compatibleWatchRuntime(a, b), true);
  writeFileSync(join(b, 'node/capture.ts'), 'broken');
  assert.equal(compatibleWatchRuntime(a, b), false);
});

test('存活的旧进程保护版本目录，陌生或残缺记录阻止清理', t => {
  const prefix = tempDir(t);
  const dir = join(prefix, 'watch-pins');
  mkdirSync(dir);
  const file = join(dir, 'one');
  const holder = { pid: process.pid, start: processStart(process.pid), machine: machineId() };
  const node = join(prefix, 'versions', '1.0.0', 'node');
  writeFileSync(file, JSON.stringify({ version: '1.2.3', watch: holder, worker: holder, node }));
  assert.ok(pinnedVersions(prefix).has('1.2.3'));
  assert.ok(pinnedVersions(prefix).has('1.0.0'));
  writeFileSync(file, '{}');
  assert.throws(() => pinnedVersions(prefix));
});
