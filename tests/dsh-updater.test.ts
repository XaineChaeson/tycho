// A dsh-named launcher must not send npm to the wrong package or prefix, or
// report success when the node still sees a different binary or version.
import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveExecutorUpdaterPlan, runExecutorUpdate, verifyExecutorUpdate } from '../node/executor-updater.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';

const official = '@deepseek-ai/dsh';
const repository = { type: 'git', url: 'git+https://github.com/deepseek-ai/deepseek-harness.git', directory: 'apps/cli' };

function shim(target: string): string {
  return [
    '@ECHO off',
    'SET "_prog=%dp0%\\node.exe"',
    'SET "_prog=node"',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;\.JS;=;% & "%_prog%"  "%dp0%\\${target}" %*`,
    '',
  ].join('\r\n');
}

function install(t: TestContext, version: string) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'tycho-dsh-updater-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home };
  const windows = process.platform === 'win32';
  const prefix = join(home, 'npm prefix with spaces');
  const modules = windows ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules');
  const bin = windows ? join(prefix, 'dsh.cmd') : join(prefix, 'bin', 'dsh');
  const packageDir = join(modules, official);
  const entry = join(packageDir, 'lib', 'bin.js');
  const manifest = (fields: Record<string, unknown> = {}) => writeFileSync(join(packageDir, 'package.json'),
    JSON.stringify({ name: official, version, repository, bin: { dsh: 'lib/bin.js' }, ...fields }));
  mkdirSync(dirname(bin), { recursive: true });
  mkdirSync(dirname(entry), { recursive: true });
  manifest();
  writeFileSync(entry, '#!/usr/bin/env node\n', { mode: 0o755 });
  if (windows) writeFileSync(bin, shim('node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'));
  else symlinkSync(entry, bin);
  return { home, env, prefix, modules, bin, manifest };
}

for (const [from, to] of [['0.2.2-rc.4', '0.2.2-rc.5'], ['0.2.2', '0.2.3']] as const) {
  test(`dsh follows the official latest tag and reads back the selected CLI (${from} to ${to})`, async (t) => {
    const { env, prefix, bin, manifest } = install(t, from!);
    assert.equal(resolveExecutorUpdaterPlan('dsh', bin, env).kind, 'run');
    const outcome = await runExecutorUpdate({
      executor: 'dsh', installedPath: bin, env,
      run: async (argv) => {
        assert.deepEqual(argv.slice(0, 4), ['npm', 'install', '-g', `${official}@latest`]);
        assert.equal(argv[argv.indexOf('--prefix') + 1], prefix);
        const cache = argv[argv.indexOf('--cache') + 1]!;
        assert.ok(existsSync(cache));
        manifest({ version: to });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const before = { executor: 'dsh', path: bin, installed: true, version: from, logged_in: null };
    const report = (path: string, version: string): Promise<NodeExecutorReport> => Promise.resolve({
      at: new Date().toISOString(), executors: [{ ...before, path, version }],
    });
    const verified = await verifyExecutorUpdate('dsh', before, outcome, () => report(bin, to));
    assert.deepEqual([verified.ok, verified.updated, verified.before_version, verified.after_version], [true, true, from, to]);
    const current = await verifyExecutorUpdate('dsh', { ...before, version: to }, outcome, () => report(bin, to));
    assert.deepEqual([current.ok, current.updated], [true, false]);
    for (const [path, version] of [[bin, from], [join(prefix, 'different-dsh'), to]] as const) {
      const unverified = await verifyExecutorUpdate('dsh', before, outcome, () => report(path, version));
      assert.equal(unverified.ok, false);
      assert.equal(unverified.updated, false);
      assert.ok(unverified.report, 'the host still receives the fresh probe');
    }
  });
}

test('dsh updater leaves desktop, project-local, unrelated and unconfirmed launchers alone', async (t) => {
  const { home, env, modules, bin, manifest } = install(t, '0.2.2-rc.5');
  const windows = process.platform === 'win32';
  const basename = windows ? 'dsh.cmd' : 'dsh';
  const unrelated = join(modules, 'dsh', 'index.js');
  mkdirSync(dirname(unrelated), { recursive: true });
  writeFileSync(unrelated, '#!/usr/bin/env node\n', { mode: 0o755 });
  const desktop = join(home, 'DeepSeek Harness.app', 'resources', 'runtime', 'cli', 'bin', basename);
  const local = join(home, 'repo', 'node_modules', '.bin', basename);
  for (const path of [desktop, local]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'external launcher');
  }
  const assertSkipped = async (path?: string) => {
    const outcome = await runExecutorUpdate({
      executor: 'dsh', installedPath: path, env,
      run: async () => assert.fail('an unconfirmed install must not invoke npm'),
    });
    assert.equal(outcome.method, 'unsupported');
  };
  await assertSkipped();
  await assertSkipped(desktop);
  await assertSkipped(local);
  manifest({ name: 'dsh' });
  await assertSkipped(bin);
  manifest({ repository: { url: 'https://github.com/example/dsh.git' } });
  await assertSkipped(bin);
  manifest();
  rmSync(bin);
  if (windows) writeFileSync(bin, shim('node_modules\\dsh\\index.js'));
  else symlinkSync(unrelated, bin);
  await assertSkipped(bin);
});

test('dsh updater recognizes a Windows npm shim only when it launches the scoped package entry', () => {
  const bin = 'C:\\npm prefix\\dsh.cmd';
  const packageDir = 'C:\\npm prefix\\node_modules\\@deepseek-ai\\dsh';
  const original = 'node_modules\\@deepseek-ai\\dsh\\lib\\bin.js';
  let target = original;
  const fs = {
    realpathSync: (path: string) => path,
    readFileSync: (path: string) => {
      if (path === bin) return shim(target);
      assert.equal(path, `${packageDir}\\package.json`);
      return JSON.stringify({ name: official, version: '0.2.2-rc.5', repository, bin: { dsh: 'lib/bin.js' } });
    },
  };
  assert.equal(resolveExecutorUpdaterPlan('dsh', bin, { USERPROFILE: 'C:\\fixture' }, 'win32', fs).kind, 'run');
  target = 'node_modules\\dsh\\lib\\bin.js';
  assert.equal(resolveExecutorUpdaterPlan('dsh', bin, { USERPROFILE: 'C:\\fixture' }, 'win32', fs).kind, 'unsupported');
});

test('dsh keeps preview opt-in local and does not replace an unwritable verified installation', async (t) => {
  const { home, env, bin } = install(t, '0.3.0-alpha.1');
  let calls = 0;
  const failed = await runExecutorUpdate({
    executor: 'dsh', installedPath: bin, env,
    run: async () => {
      calls++;
      return { code: 243, stdout: '', stderr: 'EACCES' };
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(calls, 1);
  assert.ok(!existsSync(join(home, '.tycho', 'cli')));
  const argv = ['npm', 'install', '-g', `${official}@alpha`];
  mkdirSync(join(home, '.tycho'), { recursive: true });
  writeFileSync(join(home, '.tycho', 'executor-updaters.json'), JSON.stringify({ dsh: { argv } }));
  assert.deepEqual(resolveExecutorUpdaterPlan('dsh', bin, env), { kind: 'run', method: 'custom', argv });
});
