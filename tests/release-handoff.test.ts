// A dead or delayed installer must not lose an approval, claim another attempt or publish its result.
import './guard.ts';
import { earlierStart } from './lock-start.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { layoutOf } from '../cli/paths.ts';
import { claimLock } from '../service/lock.ts';
import { approveRelease, claimRelease, handoffStatus, recoverHandoff } from '../service/release-handoff.ts';
import { readReleaseIntent, readReleaseResult, writeReleaseResult } from '../service/releases.ts';
import { serviceEnv, tempDir } from './cli-helpers.ts';

function stage(t: TestContext) {
  const prefix = tempDir(t), data = join(prefix, 'data'), layout = layoutOf(prefix);
  mkdirSync(data);
  writeFileSync(layout.current, '1.0.0');
  assert.equal(claimLock(join(data, 'lock'), () => {}), null);
  const file = join(data, 'package.tar.gz');
  writeFileSync(file, 'package');
  const intent = { at: new Date().toISOString(), name: 'package.tar.gz', file, bytes: 7, version: '1.0.1',
    sha256: createHash('sha256').update('package').digest('hex'), run_id: 'run', attempt_id: 'first' };
  const approve = (id = 'first') => approveRelease(data, prefix, '1.0.0', { ...intent, attempt_id: id }, false, null);
  return { prefix, data, layout, intent, approve };
}

for (const phase of ['before', 'claimed', 'switching', 'switched'] as const) {
  test('真实安装锁与进程中断 ' + phase, async t => {
    const { data, prefix, layout, intent, approve } = stage(t);
    approve();
    const module = new URL('../service/release-handoff.ts', import.meta.url);
    const lock = new URL('../service/lock.ts', import.meta.url);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { claimRelease } from '${module.href}';
      import { acquireLock } from '${lock.href}';
      import { writeFileSync } from 'node:fs';
      const [data, prefix, phase] = process.argv.slice(1);
      acquireLock(prefix + '/install.lock', () => {});
      if (phase !== 'before') {
        const receipt = claimRelease(data, prefix, ${JSON.stringify(intent)}, '1.0.1', false);
        if (phase !== 'claimed') receipt.advance('switching');
        if (phase === 'switched') { writeFileSync(prefix + '/current', '1.0.1'); receipt.advance('switched'); }
      }
      process.send('ready');
      setInterval(() => {}, 60000);
    `, data, prefix, phase], { env: serviceEnv(prefix, { TYCHO_DATA: data, TYCHO_PREFIX: prefix }), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('安装器提前结束'); })]);
    assert.equal(handoffStatus(data, prefix)?.state, phase === 'before' ? 'unclaimed' : 'installing');
    assert.throws(() => approve('second'));
    child.kill('SIGKILL');
    await once(child, 'exit');
    assert.equal(handoffStatus(data, prefix)?.state, phase === 'before' ? 'unclaimed' : 'unknown');
    assert.ok(existsSync(layout.lock));
    for (let i = 0; i < 2; i++) await recoverHandoff(data, prefix);
    assert.equal(readReleaseIntent(data)?.attempt_id, 'first');
    if (phase !== 'claimed') {
      assert.equal(readReleaseResult(data), null);
      assert.throws(() => approve('second'));
      return;
    }
    assert.equal(readReleaseResult(data)?.ok, false);
    approve('second');
    assert.equal(claimLock(layout.lock, () => {}), null);
    assert.throws(() => claimRelease(data, prefix, intent, intent.version, false));
    assert.throws(() => writeReleaseResult(data, { at: intent.at, from: '1.0.0', to: intent.version, in_use: intent.version,
      verified: true, ok: true, rolled_back: false, lines: [], task_release: intent }));
    rmSync(layout.lock);
    assert.equal(handoffStatus(data, prefix)?.state, 'unclaimed');
    assert.equal(readReleaseResult(data), null);
  });
}

test('接手复核包、版本、授权和安装目标，失败不动 current', t => {
  const { data, prefix, layout, intent, approve } = stage(t);
  approve();
  assert.equal(claimLock(layout.lock, () => {}), null);
  assert.throws(() => claimRelease(data, prefix, intent, intent.version, true));
  assert.throws(() => claimRelease(data, prefix, intent, '1.0.2', false));
  assert.throws(() => claimRelease(data, data, intent, intent.version, false));
  writeFileSync(intent.file, 'changed');
  assert.throws(() => claimRelease(data, prefix, intent, intent.version, false));
  assert.equal(handoffStatus(data, prefix)?.state, 'unclaimed');
});

test('破损或自相矛盾的内嵌回执不解除交接保护', t => {
  const { data, prefix, intent, approve } = stage(t);
  approve();
  const original = readReleaseIntent(data)!;
  const result = { at: intent.at, from: '1.0.0', to: intent.version, in_use: intent.version, task_release: intent,
    verified: true, ok: true, rolled_back: false, lines: [] };
  for (const change of [{ ok: 'yes' }, { verified: false }, { rolled_back: true }, { in_use: '1.0.5', ok: false }]) {
    writeFileSync(join(data, 'release-intent.json'), JSON.stringify({ ...original,
      handoff: { ...original.handoff, phase: 'finished', result: { ...result, ...change } } }));
    assert.equal(readReleaseResult(data), null);
    assert.equal(handoffStatus(data, prefix)?.state, 'unknown');
    assert.throws(() => approve('second'));
  }
});

test('原服务在批准后退出，新服务封存未接手的尝试，迟到的安装器不能再接手', async t => {
  const { data, prefix, layout, intent, approve } = stage(t);
  approve();
  const original = readReleaseIntent(data)!;
  const h = original.handoff!;
  writeFileSync(join(data, 'release-intent.json'), JSON.stringify({ ...original,
    handoff: { ...h, host: { ...h.host, start: earlierStart } } }));
  await recoverHandoff(data, prefix);
  const result = readReleaseResult(data);
  assert.equal(result?.ok, false);
  assert.equal(result?.task_release?.attempt_id, intent.attempt_id);
  await recoverHandoff(data, prefix);
  assert.deepEqual(readReleaseResult(data), result);
  assert.equal(claimLock(layout.lock, () => {}), null);
  assert.throws(() => claimRelease(data, prefix, intent, intent.version, false));
});
