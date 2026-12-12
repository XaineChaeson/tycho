// A real supervisor exit 75 must leave the same watch, Worker and capture streams to its successor.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { appVersion } from '../cli/paths.ts';
import { writeRecord } from '../cli/record.ts';
import { outputMetadata } from '../node/capture.ts';
import { runningClient } from '../node/cli.ts';
import { boxOf, readWatchEvidence, readWorkerEvidence } from '../node/runbox.ts';
import { pinnedVersions } from '../node/watch-runtime.ts';
import { processStart } from '../service/lock.ts';
import { ARTIFACTS_PLACEHOLDER } from '../shared/node-protocol.ts';
import type { CaptureRange } from '../shared/node-output.ts';
import { realApp, releaseRoot, REPO, serviceEnv, tempDir } from './cli-helpers.ts';
import { signedInEverywhere } from './helpers.ts';
import { bench, FAKE, options, tableReadable, until, USER, workerAdapter } from './node-run-fixture.ts';

test('看守进程跨两个版本目录重起客户端，原 Worker 继续写两条流并只结算一次', options, async t => {
  if (process.platform !== 'darwin' || !await tableReadable()) return t.skip('仅放行已实测的 macOS 本地看守');
  const prefix = tempDir(t);
  const source = releaseRoot(t), version = appVersion(REPO);
  const old = realApp(join(prefix, 'versions', '1.4.999'), '1.4.999', { source });
  const next = realApp(join(prefix, 'versions', version), version, { source });
  const current = join(prefix, 'current');
  writeFileSync(current, '1.4.999');
  writeRecord(prefix, { files: [], paths: [], autostart: { host: { dataDir: join(prefix, 'host') } } });
  const finish = join(prefix, 'finish'), resume = join(prefix, 'resume'), pids = join(prefix, 'starts');
  const wrapper = join(prefix, 'worker.mjs');
  writeFileSync(wrapper, `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
    console.log('{"step":"before"}');
    console.error('before');
    while (!existsSync(${JSON.stringify(resume)})) await sleep(30);
    console.log('{"step":"after"}');
    console.error('after');
    writeFileSync(process.argv[2] + '/report.md', 'once');
    await import(${JSON.stringify(pathToFileURL(FAKE).href)});
  `);
  const adapter = workerAdapter({ waitFile: finish });
  const b = await bench(t, {}, { reportedExecutors: signedInEverywhere(['claude']),
    adapters: { claude: { ...adapter, launch: () => ({ argv: [process.execPath, wrapper, ARTIFACTS_PLACEHOLDER], env: { TYCHO_FAKE_WAIT_FILE: finish } }) } },
  }, { hold: true });
  await b.stopClients();
  const child = spawn(process.execPath, [join(old, 'cli/main.ts'), 'node', 'run', '--to', b.base, '--home-projection', 'none'], {
    env: serviceEnv(prefix, { TYCHO_DATA: b.nodeDir, TYCHO_PREFIX: prefix }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', bytes => { log += bytes; });
  child.stderr.on('data', bytes => { log += bytes; });
  try {
    const client = await until(() => runningClient(b.nodeDir), '看守启动');
    await until(() => b.host.nodes.reportedRelease(b.machine.id)?.version === '1.4.999', '旧版报到');
    b.host.ledger.queueTask(b.taskId, USER);
    const run = await until(() => b.host.ledger.listRuns(b.taskId).find(r => r.state === 'running'), 'Worker 开工');
    const box = boxOf(b.nodeDir, 'tasks/' + b.taskId + '/runs/' + run.id);
    await until(() => existsSync(pids), 'Worker 启动');
    const worker = await until(() => {
      const ev = readWorkerEvidence(box);
      return ev.at ? ev : undefined;
    }, 'Worker 进程身份');
    const watch = readWatchEvidence(box);
    const { capture } = outputMetadata(b.nodeDir, box.relative)!;
    const read = async (stream: 'stdout' | 'stderr', offset: number) => {
      const deadline = Date.now() + 40000;
      for (;;) {
        const range = await b.host.nodes.send(b.machine.id, { kind: 'read_capture', run_dir: box.relative,
          source: capture.source, stream, offset, bytes: 4096 }) as CaptureRange;
        assert.equal(range.state, 'range');
        assert.equal(range.start, offset);
        assert.equal(range.gap, undefined);
        const text = Buffer.from(range.base64, 'base64').toString();
        if (text.includes('\n')) return text;
        assert.ok(Date.now() < deadline, stream + ' 没有提交完整的一行');
      }
    };
    const stdout = await read('stdout', 0), stderr = await read('stderr', 0);
    assert.match(stdout, /before/);
    assert.match(stderr, /before/);
    writeFileSync(current, version);
    await until(() => b.host.nodes.reportedRelease(b.machine.id)?.version === version, '目标版本 poll');
    assert.ok(pinnedVersions(prefix).has('1.4.999'));
    assert.match(log, /重新启动客户端/);
    assert.equal(runningClient(b.nodeDir)?.programDir, next);
    assert.notEqual(runningClient(b.nodeDir)?.pid, client.pid);
    assert.deepEqual(readWatchEvidence(box), watch);
    assert.deepEqual(readWorkerEvidence(box), worker);
    for (const proc of [watch, worker]) {
      assert.ok(proc.pid && proc.at);
      assert.equal(processStart(proc.pid), proc.at);
    }
    writeFileSync(resume, 'go');
    await until(() => existsSync(join(box.runDir, 'artifacts/report.md')), '原进程写出产物');
    assert.match(await read('stdout', Buffer.byteLength(stdout)), /^\{"step":"after"\}/);
    assert.match(await read('stderr', Buffer.byteLength(stderr)), /^after/);
    assert.deepEqual(await b.host.nodes.send(b.machine.id, { kind: 'artifacts', run_dir: box.relative }), [
      { name: 'report.md', bytes: 4, sha256: createHash('sha256').update('once').digest('hex') },
    ]);
    writeFileSync(finish, 'go');
    const ended = await until(() => b.host.ledger.listRuns(b.taskId).find(r => r.state === 'ended'), '结算');
    assert.equal(ended.id, run.id);
    assert.equal(ended.exit_kind, 'completed');
    assert.equal(readFileSync(pids, 'utf8').trim(), String(worker.pid));
    assert.equal(readFileSync(join(box.runDir, 'artifacts/report.md'), 'utf8'), 'once');
    assert.equal(b.host.ledger.listRuns(b.taskId).length, 1);
    using db = new DatabaseSync(join(b.hostDataDir, 'ledger.db'), { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM change WHERE run_id=? AND action='run.settle'").get(run.id)?.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM usage WHERE context_id IS NOT NULL').get()?.n, 0);
    t.diagnostic(JSON.stringify({ watch, worker, offsets: [stdout.length, stderr.length], version }));
  } catch (error) {
    t.diagnostic(log);
    throw error;
  } finally {
    writeFileSync(resume, 'go');
    writeFileSync(finish, 'go');
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
  }
});
