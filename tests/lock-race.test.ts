// Two reclaimers must never enter together, even if one stops just before unlink.
// Killing it there must not strand recovery. Incomplete boot evidence must
// neither evict a live owner nor authorize the observer to trust its identity.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readHolder } from '../service/lock.ts';

const moduleUrl = new URL('../service/lock.ts', import.meta.url).href;
const worker = `
  import { claimLock, heldBy, processStart, readHolder } from ${JSON.stringify(moduleUrl)};
  import fs, { existsSync, writeFileSync } from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const [file, role] = process.argv.slice(1);
  function pause() {
    writeFileSync(file + '.paused', '');
    const deadline = Date.now() + 30000;
    while (!existsSync(file + '.resume')) {
      if (Date.now() > deadline) throw Error('barrier timeout');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  if (role.endsWith('-blind')) {
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (path === '/proc/sys/kernel/random/boot_id') throw Object.assign(Error('denied'), {code:'EACCES'});
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  }
  const prior = role.startsWith('probe-') && readHolder(file);
  const current = prior && processStart(prior.pid);
  const evidence = prior && {
    authorized: heldBy(prior, prior.pid),
    sameTicks: prior.start.split(':')[1] === current.split(':')[1],
    recordedBoot: !prior.start.startsWith(':'),
    observedBoot: !current.startsWith(':'),
  };
  if (role === 'gap') {
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      unlink(path);
      if (path === file) pause();
    };
    syncBuiltinESMExports();
  }
  let result;
  try {
    const other = claimLock(file, role === 'first' ? pause : () => {});
    if (other) result = 'held ' + other.pid;
    else {
      result = 'entered';
      try { writeFileSync(file + '.inside', String(process.pid), {flag:'wx'}); }
      catch (e) { if (e.code !== 'EEXIST') throw e; result = 'overlap'; }
    }
  } catch (err) { result = err.message; }
  console.log(prior ? JSON.stringify({ ...evidence, result }) : result);
  setInterval(() => {}, 1000);
`;

function lockPath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'lock');
}

function stale(t: TestContext) {
  const file = lockPath(t);
  const old = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { acquireLock } from ${JSON.stringify(moduleUrl)}; acquireLock(process.argv[1], () => {});`, file]);
  assert.equal(old.status, 0, old.stderr.toString());
  assert.equal(readHolder(file)?.pid, old.pid);
  return file;
}

function contender(t: TestContext, file: string, role: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, file, role],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const result = Promise.race([
    once(child.stdout, 'data').then(([line]) => String(line).trim()),
    exit.then(() => 'exited'),
  ]);
  t.after(async () => { child.kill(); await exit; });
  return { child, result, exit };
}

async function paused(t: TestContext, file: string, role = 'first') {
  const first = contender(t, file, role);
  const deadline = Date.now() + 20000;
  while (!existsSync(file + '.paused')) {
    if (Date.now() > deadline || first.child.exitCode !== null) throw Error('未到达回收前的同步点');
    await delay(5);
  }
  return first;
}

test('旧持有者退出，两名回收者只有一个进临界区', { timeout: 60000 }, async t => {
  const file = stale(t);
  const first = await paused(t, file);
  const second = contender(t, file, 'second');
  const b = await second.result;
  writeFileSync(file + '.resume', '');
  const a = await first.result;
  const inside = Number(readFileSync(file + '.inside', 'utf8'));
  const current = readHolder(file)?.pid;
  t.diagnostic(JSON.stringify({ first: first.child.pid, a, second: second.child.pid, b, inside, current }));
  assert.equal(a, 'entered');
  assert.match(b, /正在接管/);
  assert.equal(inside, first.child.pid);
  assert.equal(current, inside);
});

test('回收者在删除前被杀，下一进程仍可接管', { timeout: 60000 }, async t => {
  const file = stale(t);
  const before = readFileSync(file);
  const first = await paused(t, file);
  first.child.kill('SIGKILL');
  await first.exit;
  assert.deepEqual(readFileSync(file), before);
  const next = contender(t, file, 'second');
  assert.equal(await next.result, 'entered');
  assert.equal(readHolder(file)?.pid, next.child.pid);
  next.child.kill('SIGKILL');
  await next.exit;
  rmSync(file + '.inside');
  const again = contender(t, file, 'third');
  assert.equal(await again.result, 'entered');
  assert.equal(readHolder(file)?.pid, again.child.pid);
});

test('旧锁已删，新进程先拿到锁，回收者不能覆盖它', { timeout: 60000 }, async t => {
  const file = stale(t);
  const first = await paused(t, file, 'gap');
  assert.equal(existsSync(file), false);
  const fresh = contender(t, file, 'fresh');
  assert.equal(await fresh.result, 'entered');
  writeFileSync(file + '.resume', '');
  assert.match(await first.result, /EEXIST/);
  assert.equal(readHolder(file)?.pid, fresh.child.pid);
});

for (const [writer, reader] of [['blind', 'full'], ['full', 'blind'], ['blind', 'blind'], ['full', 'full']]) {
  test(`活进程 boot_id 可见性 ${writer} → ${reader}，保留原锁且仅完整证据可授权`, {
    skip: process.platform !== 'linux', timeout: 60000,
  }, async t => {
    const file = lockPath(t);
    const owner = contender(t, file, 'owner-' + writer);
    assert.equal(await owner.result, 'entered');
    const before = readFileSync(file);
    const probe = contender(t, file, 'probe-' + reader);
    const answer = JSON.parse(await probe.result);
    const unchanged = before.equals(readFileSync(file));
    t.diagnostic(JSON.stringify({ writer, reader, owner: owner.child.pid, probe: probe.child.pid, ...answer, unchanged }));
    assert.equal(owner.child.exitCode, null);
    assert.equal(owner.child.signalCode, null);
    assert.equal(readFileSync(file + '.inside', 'utf8'), String(owner.child.pid));
    assert.equal(answer.sameTicks, true);
    assert.equal(answer.recordedBoot, writer === 'full');
    assert.equal(answer.observedBoot, reader === 'full');
    assert.equal(answer.result, 'held ' + owner.child.pid);
    assert.equal(unchanged, true);
    assert.equal(answer.authorized, writer === 'full' && reader === 'full');
  });
}
