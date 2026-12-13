// Guards the two ends of an automatic release, on a real service of a real release of this
// repository: everything here starts this repository's own service/main.ts from a release
// unpacked into the prefix, and reaches it the way a browser and an upgrade command do (a
// real login, the real console page and its assets, the real core interfaces).
// - a candidate that comes up and answers is installed, checked, and kept: the service that
//   reads `current` is stopped before `current` changes, so nothing can start the new
//   version while the release is still reading the ledger it is about to hand over;
// - a candidate that crashes on its way up goes back to the version before it, and that
//   version comes up again. The candidate is known by the lock it left behind, not by its
//   start wait running out, so the failed release is reported at once and not waited out.
//
// The service manager is the one thing stood in for (see cli-release-live-fixture.ts).
import './guard.ts';
import { earlierStart } from './lock-start.ts';
import { approveRelease, handoffStatus } from '../service/release-handoff.ts';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '../service/db.ts';
import { until } from './cli-helpers.ts';
import { openLedger } from '../service/ledger.ts';
import { serviceSettings } from '../service/service-settings.ts';
import { writeReleaseIntent, readReleaseIntent, readReleaseResult, TASK_RELEASE_ENV } from '../service/releases.ts';
import { OLD, NEW, breakEntry, currentOf, installVersion, ledgerVersion, liveStage, manager, oldUp, ownUnit } from './cli-release-live-fixture.ts';

function authorize(live: ReturnType<typeof liveStage>) {
  const { s, prefix } = live;
  const attempt = { run_id: 'release-run', attempt_id: 'attempt-1' };
  const file = join(s.dataDir, 'package.tar.gz');
  writeFileSync(file, 'approved');
  const sha256 = createHash('sha256').update('approved').digest('hex');
  approveRelease(s.dataDir, prefix, OLD, { ...attempt, version: NEW, sha256, file, name: 'package.tar.gz',
    bytes: 8, at: new Date().toISOString() }, false, null);
  s.cli.system.env[TASK_RELEASE_ENV] = JSON.stringify(attempt);
  s.cli.system.env.TYCHO_VERIFIED_RELEASE_SHA256 = sha256;
  return attempt;
}

test('正常候选：服务先停下、current 才换，新版起来并通过健康检查', async (t) => {
  const live = liveStage(t, { healthWindowMs: 300 });
  const { s, prefix } = live;
  assert.equal(await installVersion(live, OLD, { automatic: false }), 0, s.text());
  ownUnit(s, prefix);
  // The running service watches `current` at the moment it exits. What it saw is the
  // order of the two steps, and that order is the whole of "nothing can start the
  // candidate while the release is still reading the ledger it is about to hand over".
  const ledger = openLedger(join(s.dataDir, 'ledger.db'));
  try {
    serviceSettings({ ledger, dataDir: s.dataDir, log: () => {} }).set('service.pushTickMs', 5000, { actor: 'test' });
  } finally { ledger.close(); }
  const witness = join(prefix, 'current-at-exit');
  const entry = join(prefix, 'versions', OLD, 'service', 'main.ts');
  writeFileSync(entry, [
    readFileSync(entry, 'utf8'),
    // Its own fs, not whatever main.ts happens to import: the file is the release's, and
    // what it imports is free to change.
    `process.on('exit', () => { const fs = process.getBuiltinModule('node:fs'); try { fs.writeFileSync(${JSON.stringify(witness)}, fs.readFileSync(${JSON.stringify(join(prefix, 'current'))}, 'utf8')); } catch {} });`,
    '',
  ].join('\n'));
  await oldUp(t, prefix, s.dataDir);

  const m = manager(t, live);
  const attempt = authorize(live);
  const upgrading = installVersion(live, NEW);
  assert.notEqual(await m.serve('请服务管理器启动新版'), null, `新版服务要起得来。${m.said()}`);
  assert.equal(await upgrading, 0, s.text());
  assert.equal(currentOf(prefix), NEW);
  assert.equal(readFileSync(witness, 'utf8').trim(), OLD, '服务停了以后才换 current');
  assert.equal(m.starts(), 1, '只有这一次启动请求');
  assert.equal(ledgerVersion(s.dataDir), SCHEMA_VERSION);
  assert.equal(handoffStatus(s.dataDir, prefix)?.state, 'finished');
  assert.ok(readReleaseIntent(s.dataDir)?.handoff?.installer?.start);
  const result = readReleaseResult(s.dataDir)!;
  assert.deepEqual(result.task_release, attempt);
  assert.deepEqual(
    { from: result.from, to: result.to, ok: result.ok, rolled_back: result.rolled_back, in_use: result.in_use },
    { from: OLD, to: NEW, ok: true, rolled_back: false, in_use: NEW },
  );
  assert.match(s.out.join('\n'), /新版 1\.1\.0 通过健康检查/);
  const intent = readReleaseIntent(s.dataDir)!;
  rmSync(join(s.dataDir, 'release.json'));
  assert.deepEqual(readReleaseResult(s.dataDir), result, '结果已提交，旧版投影没有写完');
  // Restore the exact pre-verdict checkpoint, with a reused installer PID.
  const handoff = intent.handoff!;
  writeReleaseIntent(s.dataDir, { ...intent, handoff: { ...handoff, phase: 'checking', result: undefined,
    installer: { ...handoff.installer!, start: earlierStart } } });
  await until('候选自己在新健康窗口补回执', () => readReleaseResult(s.dataDir)?.ok === true, 30000);
  const recovered = readReleaseResult(s.dataDir)!;
  assert.deepEqual(recovered.task_release, attempt);
  assert.match(recovered.lines[0]!, /重新核对/);
  assert.equal(m.starts(), 1);
  await m.stopAll();
});

test('启动即崩的候选：退回上一版，旧版服务重新起来', async (t) => {
  // The start wait is the product's own: a candidate that died is known by the lock it left,
  // not by the wait running out, and the old version coming back gets the full wait too.
  const live = liveStage(t);
  const { s, prefix } = live;
  assert.equal(await installVersion(live, OLD, { automatic: false }), 0, s.text());
  ownUnit(s, prefix);
  await oldUp(t, prefix, s.dataDir);
  const m = manager(t, live);

  authorize(live);
  const upgrading = installVersion(live, NEW, { mutate: breakEntry });
  assert.equal(await m.serve('请服务管理器启动起不来的新版'), null, '这一版起不来');
  assert.notEqual(await m.serve('请服务管理器把旧版启动回来'), null, `回退后旧版要起来。${m.said()}`);
  assert.equal(await upgrading, 1, s.text());
  assert.equal(currentOf(prefix), OLD);
  assert.match(s.err.join('\n'), /已让服务用 1\.1\.0 启动，它起来过又退出了（进程 \d+）/);
  assert.doesNotMatch(s.err.join('\n'), /秒它还没起来/, '候选死了就不该等到时限');
  assert.match(s.err.join('\n'), /新版 1\.1\.0 没有通过健康检查：服务没有在运行/);
  assert.match(s.err.join('\n'), /已经退回 1\.0\.0，账本没有动/);
  assert.equal(handoffStatus(s.dataDir, prefix)?.state, 'finished');
  assert.ok(readReleaseIntent(s.dataDir)?.handoff?.installer?.start);
  const result = readReleaseResult(s.dataDir)!;
  assert.deepEqual({ ok: result.ok, rolled_back: result.rolled_back, in_use: result.in_use }, { ok: false, rolled_back: true, in_use: OLD });
  await m.stopAll();
});
