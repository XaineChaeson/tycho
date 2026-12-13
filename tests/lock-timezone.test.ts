// Unzoned ps output can change for a single live PID. It must never prove
// replacement, and pinning the lock clock must not change Worker evidence.
import './guard.ts';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireLock, claimLock, heldBy, holderAlive, processStart, processStartLater, readHolder } from '../service/lock.ts';

test('macOS 旧锁本地时刻不能跨时区证明换主，新锁只用明确的 UTC 时刻', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-zone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'lock');
  const pid = process.pid;
  const utc = 'Sat Jan  1 00:00:00 2000';
  const east = 'Sat Jan  1 08:00:00 2000';
  const west = 'Fri Dec 31 16:00:00 1999';
  let observed: string | undefined = utc;
  const exec = childProcess.execFileSync;
  t.mock.property(process, 'platform', 'darwin');
  t.mock.property(process, 'env', { ...process.env, TZ: 'PST8' });
  t.mock.method(childProcess, 'execFileSync', (cmd: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (cmd !== 'ps') throw Error('no machine probe');
    assert.deepEqual(args, ['-o', 'lstart=', '-p', String(pid)]);
    assert.equal(options.env.LC_ALL, 'C');
    if (options.env.TZ !== 'UTC0') return options.env.TZ === 'PST8' ? west : east;
    if (!observed) throw Error('ps unavailable');
    return observed;
  });
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFileSync = exec;
    syncBuiltinESMExports();
  });
  const body = JSON.stringify({ pid, process_start: east });
  writeFileSync(file, body);
  const legacy = readHolder(file)!;
  const retained = holderAlive(legacy);
  const authorized = heldBy(legacy, pid, () => east);
  const entered = claimLock(file, () => {}) === null;
  const unchanged = readFileSync(file, 'utf8') === body;
  t.diagnostic(JSON.stringify({ east, west, retained, authorized, entered, unchanged }));
  assert.deepEqual({ retained, authorized, entered, unchanged },
    { retained: true, authorized: false, entered: false, unchanged: true });
  assert.equal(processStart(pid), west);
  assert.equal(await processStartLater(pid), west);
  rmSync(file);
  const release = acquireLock(file, () => {});
  const holder = readHolder(file)!;
  assert.equal(holder.start, 'UTC:' + utc);
  process.env.TZ = 'CST-8';
  assert.equal(heldBy(holder, pid), true);
  assert.equal(heldBy(holder, pid, () => utc), false);
  assert.equal(claimLock(file, () => {})?.pid, pid);
  observed = undefined;
  assert.equal(heldBy(holder, pid), false);
  assert.equal(claimLock(file, () => {})?.pid, pid);
  observed = utc;
  release();
  writeFileSync(file, JSON.stringify({ pid, process_start: 'UTC:Fri Dec 31 23:59:59 1999' }));
  assert.equal(claimLock(file, () => {}), null);
});
