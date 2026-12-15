import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { autostartManages } from '../cli/install.ts';
import { checkRelease } from '../cli/release.ts';
import { launcherPath } from '../cli/launcher.ts';
import { prefixOf, readCurrent, releaseVersion } from '../cli/paths.ts';
import { consoleSession, releaseFacts, serviceSettings, serviceState, type Running } from '../cli/service-client.ts';
import { realSystem } from '../cli/system.ts';
import { upgradeRunning, upgradeStarter } from '../cli/upgrade.ts';
import { localUrl } from '../service/config.ts';
import { verifySnapshot } from '../service/db.ts';
import { createPreUpgradeLedgerBackup, inspectTarballPackage } from '../service/host-update.ts';
import { approveRelease, launchFailed } from '../service/release-handoff.ts';
import { readReleaseResult } from '../service/releases.ts';
import { hashFile, writeRecord } from './release-state.ts';
import { compareVersions } from '../shared/version.ts';
import type { Authorization } from './promote-release.ts';

async function localApi(state: Running, path: string, method = 'GET') {
  const session = await consoleSession(state.dataDir, state);
  assert('cookie' in session, 'Host session refused');
  const origin = new URL(localUrl(state.port, '/')).origin;
  const res = await fetch(new URL(path, origin), { method, redirect: 'error',
    headers: { cookie: session.cookie, origin }, signal: AbortSignal.timeout(300_000) });
  assert(res.ok, 'Host ' + path + ' returned ' + res.status);
  return res.json();
}

interface Attempt { auth: Authorization; digest: string; prefix: string; backup: string; before: string; id: string; launch?: string }

// After staging and backup, leave room for the unpacked tar and a second ledger copy.
// Free space can change after this check. It never justifies removing the old installation.
async function checkRollbackSpace(attempt: Attempt, archive: string) {
  const data = attempt.auth.target;
  const versions = join(attempt.prefix, 'versions');
  assert.equal(releaseVersion(join(versions, attempt.before)), attempt.before, '缺少回退程序');
  let unpack = 0n;
  await pipeline(createReadStream(archive), createGunzip(), async chunks => {
    for await (const chunk of chunks) unpack += BigInt(chunk.length);
  });
  const ledger = statSync(attempt.backup, { bigint: true }).size;
  const same = statSync(data).dev === statSync(versions).dev;
  for (const [path, need] of [[data, ledger], [versions, unpack]] as const) {
    const { bavail, bsize } = statfsSync(path, { bigint: true });
    const required = same ? ledger + unpack : need;
    assert(bavail * bsize >= required, `回退空间不足，${path} 需要 ${required} 字节，可用 ${bavail * bsize} 字节`);
  }
}

function oldData(dataDir: string, backup: string) {
  const db = new DatabaseSync(join(dataDir, 'ledger.db'), { readOnly: true });
  try {
    assert(existsSync(backup), 'pre-upgrade backup missing');
    db.prepare('ATTACH DATABASE ? AS old').run(backup);
    db.exec('PRAGMA query_only=ON; BEGIN');
    assert.equal(db.prepare('PRAGMA main.quick_check').get()?.quick_check, 'ok');
    assert(!db.prepare('PRAGMA main.foreign_key_check').get(), 'broken ledger references');
    const counts: Record<string, number> = {};
    for (const table of ['project', 'task', 'message', 'run']) {
      const query = 'SELECT id FROM old.' + table + ' EXCEPT SELECT id FROM main.' + table;
      assert(!db.prepare(query + ' LIMIT 1').get(), 'missing historical ' + table);
      counts[table] = Number(db.prepare('SELECT count(*) AS n FROM old.' + table).get()?.n);
    }
    assert(!db.prepare('SELECT 1 FROM old.run o JOIN main.run r USING(id) WHERE o.receipt_json IS NOT NULL AND o.receipt_json IS NOT r.receipt_json LIMIT 1').get(), 'historical receipt changed');
    return counts;
  } finally { db.close(); }
}

export async function observeHost(auth: Authorization) {
  const state = await serviceState(auth.target);
  assert(state.state === 'running' && state.version === auth.version && realpathSync(state.dataDir) === auth.target, 'live Host identity differs from authorization');
  const facts = await releaseFacts(state);
  assert(!facts.degraded && !facts.recovering && facts.ledger === 'ok', 'Host health requires review');
  const fleet = await localApi(state, '/api/machines') as { machines: { id: string; lifecycle: string; node?: {
    connected: boolean; release?: { version: string; upgrade?: { state: string } }; auto_update?: boolean } }[] };
  const nodes = { synced: [] as string[], pending: [] as string[], offline: [] as string[], manual: [] as string[], failed: [] as string[] };
  for (const { id, node, lifecycle } of fleet.machines) {
    if (lifecycle === 'retired') continue;
    if (!node?.connected) nodes.offline.push(id);
    else if (node.release?.version === auth.version) nodes.synced.push(id);
    else if (node.release?.upgrade?.state === 'failed') nodes.failed.push(id);
    else if (!node.auto_update) nodes.manual.push(id);
    else nodes.pending.push(id);
  }
  return { version: state.version, nodes };
}

export async function deployHost(dir: string, auth: Authorization, archive: string, digest: string, system = realSystem()) {
  const file = join(dir, auth.version + '.attempt.json');
  const active = join(dir, 'active.json');
  if (existsSync(active)) {
    const previous = JSON.parse(readFileSync(active, 'utf8')) as Attempt;
    if (previous.auth.version !== auth.version) {
      const last = readReleaseResult(auth.target);
      const completed = join(dir, previous.auth.version + '.json');
      assert(existsSync(completed) || (last?.task_release?.attempt_id === previous.id && last.rolled_back &&
        last.in_use === readCurrent(previous.prefix) && !upgradeRunning(previous.prefix)), 'another Host attempt is unresolved');
    }
  }
  let attempt: Attempt;
  if (existsSync(file)) {
    attempt = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(attempt.auth, auth);
    assert.equal(attempt.digest, digest);
  } else {
    const state = await serviceState(auth.target);
    assert(state.state === 'running' && realpathSync(state.dataDir) === auth.target, 'expected running authorized Host');
    const prefix = prefixOf(state.programDir);
    assert(prefix && readCurrent(prefix) === state.version && compareVersions(auth.version, state.version) > 0, 'unexpected installed version');
    assert(!upgradeRunning(prefix), 'another installer is active');
    const facts = await releaseFacts(state);
    assert(!facts.degraded && !facts.recovering && facts.ledger === 'ok', 'Host is not ready');
    const manager = autostartManages(system, state.programDir, auth.target);
    assert(manager.managed, manager.why);
    const settings = await serviceSettings(state);
    const configured = settings.find(s => s.key === 'backup.dir');
    assert(configured, 'Host did not report backup configuration');
    if (configured.value) assert((await localApi(state, '/api/backup', 'POST') as { ok: boolean }).ok, 'configured backup failed');
    const backup = await createPreUpgradeLedgerBackup(auth.target, state.version);
    const before = Number(verifySnapshot(backup).get('schema_version'));
    const manifest = inspectTarballPackage(archive);
    assert(before > 0 && manifest.version === auth.version && manifest.basis && manifest.ledger !== null, 'missing schema declaration');
    assert(manifest.ledger === before || (manifest.ledger > before && auth.migrate), 'ledger migration outside authorization');
    attempt = { auth, prefix, before: state.version, backup, digest, id: randomUUID() };
  }
  const taskRelease = { run_id: 'host-update', attempt_id: attempt.id };
  if (!attempt.launch) {
    assert.equal(readCurrent(attempt.prefix), attempt.before);
    assert(!upgradeRunning(attempt.prefix), 'another installer is active');
    const live = await serviceState(auth.target);
    assert(live.state === 'running' && live.version === attempt.before && prefixOf(live.programDir) === attempt.prefix && realpathSync(live.dataDir) === auth.target);
    verifySnapshot(attempt.backup);
    const packageFile = join(auth.target, 'host-updates', auth.version, 'tycho-' + auth.version + '.tar.gz');
    mkdirSync(dirname(packageFile), { recursive: true, mode: 0o700 });
    if (!existsSync(packageFile)) {
      const temp = packageFile + '.' + attempt.id + '.tmp';
      copyFileSync(archive, temp);
      assert.equal(hashFile(temp), digest);
      renameSync(temp, packageFile);
    }
    assert.equal(hashFile(packageFile), digest, 'Host already has different bytes for this version');
    await checkRollbackSpace(attempt, packageFile);
    writeRecord(file, attempt);
    approveRelease(auth.target, attempt.prefix, attempt.before, { at: new Date().toISOString(), ...taskRelease, version: auth.version,
      name: 'tycho-' + auth.version + '.tar.gz', sha256: digest, bytes: statSync(packageFile).size, file: packageFile }, auth.migrate, attempt.backup);
    // From this point an interrupted launch is ambiguous. Never issue another install or rollback on replay.
    attempt.launch = new Date().toISOString();
    writeRecord(active, attempt);
    writeRecord(file, attempt);
    // Prior launchers already check --expect-sha256 but don't pass the digest to install-self.
    const approved = { ...taskRelease, sha256: digest };
    const error = upgradeStarter(system, console.error)({ launcher: launcherPath(attempt.prefix, system.platform), dataDir: auth.target,
      packageFile, version: auth.version, sha256: digest, taskRelease: approved, allowLedgerMigration: auth.migrate });
    if (error) launchFailed(auth.target, attempt.prefix, taskRelease, error);
    assert.equal(error, null, 'upgrade launch failed: ' + error);
  }
  const deadline = Date.now() + 45 * 60_000;
  for (;;) {
    const result = readReleaseResult(auth.target);
    if (result?.task_release?.attempt_id === attempt.id && result.task_release.run_id === taskRelease.run_id) {
      assert(result.to === auth.version && result.from === attempt.before && !result.rolled_back &&
        result.in_use === auth.version && readCurrent(attempt.prefix) === auth.version, 'installer verdict: ' + result.lines.join('\n'));
      if (!result.verified && result.pending?.length) {
        const check = await checkRelease({ pollMs: 500, startWaitMs: 60_000, stopWaitMs: 60_000 },
          { dataDir: auth.target, version: auth.version, programDir: join(attempt.prefix, 'versions', auth.version) });
        assert(check.ok, check.lines.join('\n'));
      } else assert(result.verified && result.ok, 'installer verdict: ' + result.lines.join('\n'));
      return { healthy: true, attempt: attempt.id, backup: attempt.backup, oldRows: oldData(auth.target, attempt.backup) };
    }
    assert(Date.now() < deadline && (upgradeRunning(attempt.prefix) || Date.now() - Date.parse(attempt.launch) < 120_000),
      'no matching installer verdict; inspect Host state and attempt before recovery');
    await sleep(1000);
  }
}
