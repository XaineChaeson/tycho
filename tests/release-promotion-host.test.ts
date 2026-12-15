// Insufficient rollback headroom must leave no intent. A delayed installer keeps the only launch.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../cli/main.ts';
import { pack, releaseVersionOf } from '../scripts/pack.ts';
import { deployHost, observeHost } from '../scripts/release-deploy.ts';
import { promote } from '../scripts/promote-release.ts';
import { hashFile } from '../scripts/release-state.ts';
import { readReleaseIntent, TASK_RELEASE_ENV } from '../service/releases.ts';
import { openLedger } from '../service/ledger.ts';
import { LOGIN, USER } from './helpers.ts';
import { ownProcess } from './cli-helpers.ts';
import { OLD, currentOf, installVersion, liveStage, manager, oldUp, ownUnit, seedProject } from './cli-release-live-fixture.ts';

test('real Host backup, insufficient space, ambiguous launch and late completion on the same attempt', async t => {
  const live = liveStage(t, { healthWindowMs: 300 });
  const { s, prefix, source } = live;
  assert.equal(await installVersion(live, OLD, { automatic: false }), 0, s.text());
  ownUnit(s, prefix);
  const ledger = openLedger(join(s.dataDir, 'ledger.db'));
  try {
    const projectId = seedProject(ledger, '历史回执');
    const task = ledger.createTask({ projectId, title: '任务', goal: '目标', acceptance: '通过' }, USER);
    ledger.queueTask(task.id, USER);
    const run = ledger.createRun(task.id, { ...LOGIN, machine: ledger.getMachine('h1')!, login: ledger.getMachineLogin('h1', 'claude')! }, USER);
    ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' });
  } finally { ledger.close(); }
  await oldUp(t, prefix, s.dataDir);
  const version = releaseVersionOf(source, 2);
  const auth = { version, commit: 'b'.repeat(40), scope: 'publish-deploy', target: s.dataDir, migrate: false };
  const dir = join(s.dataDir, 'host-updates', 'promotion');
  const state = join(s.dir, 'promotion');
  const official = join(s.dir, 'official.tar.gz');
  const start = performance.now();
  let packed = start, builds = 0, publications = 0, launches = 0;
  let archive: string, digest: string;
  const system = { ...s.cli.system, exec(file: string, args: string[], opts?: { env?: Record<string, string> }) {
    if (file !== 'systemd-run') return s.cli.system.exec(file, args, opts);
    launches++;
    assert(args.includes(digest) && args.includes(version) && args.includes('--automatic'));
    s.cli.system.env[TASK_RELEASE_ENV] = opts!.env![TASK_RELEASE_ENV];
    throw Error('installer response lost');
  } };
  const resume = () => promote(state, auth, {
    async candidate() {
      builds++;
      archive = pack(source, s.dir, version);
      packed = performance.now();
      digest = hashFile(archive);
      return { id: 23, hashes: { 'tycho.tar.gz': digest } };
    },
    async publish() {
      if (existsSync(official)) return;
      publications++;
      copyFileSync(archive, official);
      throw Error('interrupted after publication');
    },
    async download(work) {
      const download = join(work, 'official.tar.gz');
      copyFileSync(official, download);
      return download;
    },
    deploy: (work, approval, download, hash) => deployHost(work, approval, download, hash, system),
    observe: observeHost,
  });
  await assert.rejects(resume(), /interrupted after publication/);
  const full = t.mock.method(fs, 'statfsSync', () => ({ bavail: 0n, bsize: 4096n }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(resume(), /回退空间/);
    assert.equal(readReleaseIntent(s.dataDir), null);
    assert.equal(currentOf(prefix), OLD);
    assert.equal(launches, 0);
  } finally { full.mock.restore(); syncBuiltinESMExports(); }
  await assert.rejects(resume(), /installer response lost/);
  const intent = readReleaseIntent(s.dataDir)!;
  assert.equal(intent.handoff?.phase, 'approved');
  const file = join(dir, version + '.attempt.json');
  const attempt = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(attempt.id, intent.attempt_id);
  writeFileSync(file, JSON.stringify({ ...attempt, launch: new Date(0).toISOString() }));
  await assert.rejects(resume(), /no matching installer verdict/);
  assert.equal(launches, 1);
  const launched = performance.now();
  // The command whose response was lost now takes the original approval.
  const m = manager(t, live);
  s.cli.appRoot = join(prefix, 'versions', '.staging-' + process.pid + '-' + version);
  mkdirSync(s.cli.appRoot);
  execFileSync('tar', ['-xzf', intent.file, '-C', s.cli.appRoot]);
  live.finished = false;
  const installing = runCli(['install-self', '--prefix', prefix, '--node', process.execPath, '--automatic'], s.cli)
    .finally(() => { live.finished = true; });
  ownProcess(t, async () => { await installing.catch(() => {}); });
  assert.ok(await m.serve(), m.said());
  assert.equal(await installing, 0, s.text());
  const installed = performance.now();
  const result = await resume();
  const host = result.host as Awaited<ReturnType<typeof deployHost>>;
  assert.equal(host.attempt, attempt.id);
  assert.equal(host.oldRows.run, 1);
  assert.equal((result.observed as Awaited<ReturnType<typeof observeHost>>).version, version);
  assert.deepEqual((await resume()).host, host);
  assert.deepEqual([builds, publications, launches], [1, 1, 1]);
  t.diagnostic(JSON.stringify({ digest: result.sha256, builds, publications, launches, packMs: packed - start,
    preflightAndFaultsMs: launched - packed, installMs: installed - launched, reconcileAndReplayMs: performance.now() - installed,
    oldRows: host.oldRows, stages: result.stages }));
  await m.stopAll();
});
