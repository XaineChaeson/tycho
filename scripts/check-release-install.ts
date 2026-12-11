// Runs against the actual archives in disposable installations on the POSIX release runner.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkRelease } from '../cli/release.ts';
import { serviceState } from '../cli/service-client.ts';
import { compareVersions } from '../shared/version.ts';

const [previous, candidate, version] = process.argv.slice(2);
assert(previous && candidate && version, 'expected previous archive, candidate archive, version');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-install-gate-')));
const home = join(root, 'home');
mkdirSync(home);
try {
  for (const upgrade of [false, true]) {
    const prefix = join(root, upgrade ? 'upgrade' : 'fresh');
    const dataDir = prefix + '-data';
    mkdirSync(dataDir);
    const env = { HOME: home, PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin'].join(':'),
      TYCHO_DATA: dataDir, TYCHO_PREFIX: prefix, TYCHO_NO_MODIFY_PATH: '1', TYCHO_DISABLE_UPDATE_CHECK: '1', TYCHO_PORT: '0' };
    const current = () => readFileSync(join(prefix, 'current'), 'utf8').trim();
    const app = () => join(prefix, 'versions', current());
    const install = (file: string) => execFileSync('bash', [resolve(import.meta.dirname, '../install/install.sh'), '--from', resolve(file)], { env, stdio: 'inherit' });
    let project: string | undefined;
    if (upgrade) {
      install(previous);
      assert(compareVersions(current(), version) < 0, 'baseline must precede candidate');
      project = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { openLedger } from './service/ledger.ts';
        const db = openLedger(process.env.TYCHO_DATA + '/ledger.db');
        try { console.log(db.createProject({name: 'release gate', loginMode: 'all'}, {actor:'service'})); }
        finally { db.close(); }
      `], { env, cwd: app(), encoding: 'utf8' }).trim();
      execFileSync(join(prefix, 'bin/tycho'), ['update', '--from', resolve(candidate), '--expect-version', version, '--allow-ledger-migration'], { env, stdio: 'inherit' });
    } else install(candidate);
    assert.equal(current(), version);
    const child = spawn(process.execPath, [join(app(), 'service/main.ts')], { env, stdio: 'inherit' });
    const exited = once(child, 'exit');
    try {
      const deadline = Date.now() + 60_000;
      while ((await serviceState(dataDir)).state !== 'running') {
        assert(child.exitCode === null && child.signalCode === null && Date.now() < deadline, 'installed Host did not start');
        await sleep(100);
      }
      const check = await checkRelease({ pollMs: 500, startWaitMs: 60_000, stopWaitMs: 30_000 }, { dataDir, programDir: app(), version });
      assert(check.ok, check.lines.join('\n'));
      if (project) {
        const db = new DatabaseSync(join(dataDir, 'ledger.db'), { readOnly: true });
        try { assert.equal(db.prepare('SELECT name FROM project WHERE id=?').get(project)?.name, 'release gate'); }
        finally { db.close(); }
      }
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
