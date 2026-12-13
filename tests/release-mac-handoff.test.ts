// Older macOS hosts wrote local time. Their authenticated instance must span
// the exact approval and stop checks, even when the installer uses another zone.
// An older reconciler must never mistake the UTC marker for PID reuse.
import './guard.ts';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { layoutOf } from '../cli/paths.ts';
import { serviceState } from '../cli/service-client.ts';
import { acquireLock, heldBy, holderAlive, machineId, readHolder } from '../service/lock.ts';
import { claimRelease, handoffStatus } from '../service/release-handoff.ts';
import { readReleaseIntent, writeReleaseIntent } from '../service/releases.ts';
import { tempDir } from './cli-helpers.ts';

const local = 'Sat Jan  1 08:00:00 2000';
const utc = 'Sat Jan  1 00:00:00 2000';

function mac(t: TestContext) {
  t.mock.property(process, 'platform', 'darwin');
  const original = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (cmd: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (cmd !== 'ps') throw Error('no machine probe');
    return options.env.TZ === 'UTC0' ? utc : 'Fri Dec 31 16:00:00 1999';
  });
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFileSync = original; syncBuiltinESMExports(); });
}

test('旧版读新安装锁仍看到活 PID，不能把 UTC 标记当成本地启动时间', t => {
  mac(t);
  const lock = layoutOf(tempDir(t)).lock;
  const release = acquireLock(lock, () => {});
  const raw = JSON.parse(readFileSync(lock, 'utf8'));
  assert.equal(raw.process_start, undefined);
  assert.equal(readHolder(lock)?.start, 'UTC:' + utc);
  assert.equal(heldBy(readHolder(lock)!, process.pid), true);
  release();
  writeFileSync(lock, JSON.stringify({ ...raw, process_start: local }));
  assert.equal(heldBy(readHolder(lock)!, process.pid), false);
  assert.throws(() => acquireLock(lock, () => {}), /身份信息/);
});

test('旧 macOS 授权须有同一服务的独立答复，停服前还要复核', async t => {
  const prefix = tempDir(t), data = join(prefix, 'data'), layout = layoutOf(prefix);
  mkdirSync(data);
  const pid = process.pid, from = '1.6.2', version = '1.6.3', file = join(data, 'app.tar.gz');
  const started = '2000-01-01T00:00:02.000Z', at = '2000-01-01T00:01:00.000Z';
  const instance = { pid, data_dir: data, program_dir: join(layout.versions, from), version: from, started_at: started };
  let answer = { ...instance };
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/instance');
    assert.equal(req.headers.authorization, 'Bearer synthetic');
    res.end(JSON.stringify(answer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  mac(t);
  const record = { ...instance, port: (server.address() as AddressInfo).port, token: 'synthetic' };
  const service = join(data, 'service.json'), lock = join(data, 'lock');
  writeFileSync(service, JSON.stringify(record));
  writeFileSync(layout.current, from);
  const machine = machineId()!;
  const original = { pid, machine, process_start: local, started_at: '2000-01-01T00:00:01.000Z' };
  writeFileSync(lock, JSON.stringify(original));
  writeFileSync(file, 'package');
  const attempt = { run_id: 'run', attempt_id: 'first' };
  const intent = { ...attempt, at, name: 'app.tar.gz', file, bytes: 7, version,
    sha256: createHash('sha256').update('package').digest('hex'),
    handoff: { host: { pid, machine, start: local }, prefix, data_dir: data, from, phase: 'approved' as const,
      allow_migration: false, backup: null, changed_at: at } };
  writeReleaseIntent(data, intent);
  const release = acquireLock(layout.lock, () => {});
  const live = await serviceState(data);
  assert.ok(live.state === 'running');
  const claim = () => claimRelease(data, prefix, attempt, version, false, live);
  assert.equal(holderAlive(readHolder(lock)!), true);
  assert.equal(heldBy(readHolder(lock)!, pid), false);
  assert.throws(() => claimRelease(data, prefix, attempt, version, false));
  assert.throws(() => claimRelease(data, prefix, { ...attempt, attempt_id: 'stale' }, version, false, live));
  for (const bad of [{ machine: 'other' }, { machine: '' }, { process_start: 'broken' }, { claim_id: 'new' },
    { started_at: at }, { started_at: undefined }]) {
    writeFileSync(lock, JSON.stringify({ ...original, ...bad }));
    assert.throws(claim);
  }
  writeFileSync(lock, JSON.stringify(original));
  writeFileSync(service, JSON.stringify({ ...record, started_at: at }));
  assert.throws(claim);
  writeFileSync(service, JSON.stringify(record));
  for (const bad of [
    { at: original.started_at }, { at: at.slice(0, -1) }, { at: '2000-01-01T00:01:00+00:00' },
    { handoff: { ...intent.handoff, changed_at: '2000-02-31T00:01:00.000Z' } },
    { handoff: { ...intent.handoff, changed_at: original.started_at } },
    { handoff: { ...intent.handoff, installer: intent.handoff.host } },
  ]) {
    writeReleaseIntent(data, { ...intent, ...bad });
    assert.throws(claim);
  }
  writeReleaseIntent(data, intent);
  assert.equal(handoffStatus(data, prefix)?.state, 'unclaimed');
  const handoff = claim();
  assert.equal(handoffStatus(data, prefix)?.state, 'installing');
  handoff.advance('switching');
  await handoff.verifyHost(live);
  for (const changed of [{ started_at: at }, { version }, { data_dir: prefix }, { pid: pid + 1 }]) {
    answer = { ...instance, ...changed };
    await assert.rejects(handoff.verifyHost(live));
  }
  answer = instance;
  writeFileSync(lock, JSON.stringify({ ...original, started_at: '2000-01-01T00:00:01.500Z' }));
  await assert.rejects(handoff.verifyHost(live));
  writeFileSync(lock, JSON.stringify(original));
  writeFileSync(file, 'changed');
  await assert.rejects(handoff.verifyHost(live));
  assert.equal(readReleaseIntent(data)?.handoff?.phase, 'switching');
  release();
});
