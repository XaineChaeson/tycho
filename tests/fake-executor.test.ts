// 防止 Worker 尚未写完 PID 就让等候启动的测试看到空文件或丢掉旧标记。
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The Buffer path goes through fs.writeSync, so we can observe the real open before
// the first byte, without racing a scheduler or changing the executor's target.
const observe = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const { writeFileSync, writeSync } = fs;
  fs.writeFileSync = (file, data, options) => writeFileSync(file, Buffer.from(data), options);
  fs.writeSync = (fd, ...args) => {
    const path = process.env.TYCHO_FAKE_TOUCH;
    const before = fs.existsSync(path) ? fs.readFileSync(path).toString('hex') : null;
    writeSync(2, JSON.stringify({ before }) + '\\n');
    if (process.env.FAIL_WRITE) throw new Error('injected write failure');
    return writeSync(fd, ...args);
  };
  syncBuiltinESMExports();
  await import(${JSON.stringify(new URL('./fake-executor.mjs', import.meta.url).href)});
`;

test('启动标记在写入完成前不可见，重复发布保留旧值直到替换', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-marker-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const marker = join(cwd, 'started');
  for (const prior of [null, '123456789\n']) {
    if (prior !== null) writeFileSync(marker, prior);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', observe], {
      cwd, env: { TYCHO_FAKE_TOUCH: 'started' }, encoding: 'utf8', windowsHide: true,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const bytes = readFileSync(marker);
    const { before } = JSON.parse(child.stderr.split('\n')[0]!);
    t.diagnostic(JSON.stringify({ pid: child.pid, before, after: bytes.toString('hex') }));
    assert.equal(before, prior === null ? null : Buffer.from(prior).toString('hex'));
    assert.deepEqual(bytes, Buffer.from(`${child.pid}\n`));
    assert.deepEqual(readdirSync(cwd), ['started']);
  }
});

test('标记写入或发布失败须报错，保留旧目标并清理临时文件', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-marker-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const marker = join(cwd, 'started');
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', observe], {
    cwd, env: { TYCHO_FAKE_TOUCH: marker, FAIL_WRITE: '1' }, encoding: 'utf8', windowsHide: true,
  });
  for (const prior of [null, '123\n']) {
    if (prior !== null) writeFileSync(marker, prior);
    const child = run();
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Error: injected write failure/);
    assert.equal(existsSync(marker) ? readFileSync(marker, 'utf8') : null, prior);
    assert.deepEqual(readdirSync(cwd), prior === null ? [] : ['started']);
  }
  const blocked = join(cwd, 'directory');
  mkdirSync(blocked);
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'fake-executor.mjs')], {
    cwd, env: { TYCHO_FAKE_TOUCH: blocked }, encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /rename/);
  assert.deepEqual(readdirSync(cwd).sort(), ['directory', 'started']);
});

test('并发替换同一路径只留下一个完整的 Worker PID', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-marker-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const marker = join(cwd, 'started');
  writeFileSync(marker, '123456789\n');
  const writers = Array.from({ length: 4 }, () => {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'fake-executor.mjs')], {
      cwd, env: { TYCHO_FAKE_TOUCH: marker }, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    });
    return { pid: child.pid, closed: once(child, 'close') };
  });
  const results = await Promise.allSettled(writers.map(w => w.closed));
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    assert.deepEqual(result.value, [0, null]);
  }
  const bytes = readFileSync(marker);
  t.diagnostic(JSON.stringify({ writers: writers.map(w => w.pid), markerHex: bytes.toString('hex') }));
  assert.ok(writers.some(w => bytes.equals(Buffer.from(`${w.pid}\n`))));
  assert.deepEqual(readdirSync(cwd), ['started']);
});
