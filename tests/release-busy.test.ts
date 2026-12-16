// Prevent a busy node or another project's turn from holding up a managed upgrade.
// Two copies of the checkout use synthetic version numbers, a simulated manager and
// package download, fake executors and real Host, watch and Worker processes.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient, factsOf, identityOf, writeToken } from '../node/client.ts';
import { outputMetadata } from '../node/capture.ts';
import { boxOf, readWatchEvidence, readWorkerEvidence } from '../node/runbox.ts';
import { openLedger } from '../service/ledger.ts';
import { isAlive } from '../service/lock.ts';
import { createNodes } from '../service/nodes.ts';
import { createPreUpgradeLedgerBackup } from '../service/release-backup.ts';
import { approveRelease, handoffStatus } from '../service/release-handoff.ts';
import { TASK_RELEASE_ENV } from '../service/releases.ts';
import type { CaptureRange } from '../shared/node-output.ts';
import { ownProcess } from './cli-helpers.ts';
import { currentOf, installVersion, liveStage, manager, oldUp, ownUnit, sayToService } from './cli-release-live-fixture.ts';
import { claudeTier, NODES_TUNED, seed, testCredentialRef, uidsOf, USER, writeTokenFile } from './helpers.ts';
import { MACHINE_TABLE_MS, options, STAND_IN_EXECUTORS, tableReadable, until } from './node-run-fixture.ts';

test('同账本自动升级正常交接，忙节点断线后按原轮与日志游标继续，只采纳一次', options, async t => {
  if (!await tableReadable()) return t.skip('无法核实进程表');
  const live = liveStage(t, { healthWindowMs: 300 });
  const { s, prefix } = live;
  const from = '1.7.0', to = '1.7.1';
  const gate = join(s.dir, 'finish'), touch = join(s.dir, 'started');
  const log = join(s.dir, 'turns.log');
  const mutate = (root: string) => {
    const entry = join(root, 'service', 'main.ts');
    const original = readFileSync(entry, 'utf8');
    const plan = JSON.stringify({ argv: [process.execPath, join(import.meta.dirname, 'fake-executor.mjs')],
      env: { TYCHO_FAKE_WAIT_FILE: gate, TYCHO_FAKE_TOUCH: touch } });
    const git = process.env.PATH!.split(delimiter).find(dir => existsSync(join(dir, process.platform === 'win32' ? 'git.exe' : 'git')));
    assert.ok(git);
    const injected = original.replace('const service = await startService({ dataDir: dataDirFromEnv(),',
      `process.env.PATH += ${JSON.stringify(delimiter + git)};
      process.env.FAKE_CLAUDE_LOG = ${JSON.stringify(log)};
      const service = await startService({ dataDir: dataDirFromEnv(), claude: [process.execPath, ${JSON.stringify(join(import.meta.dirname,'fake-claude.mjs'))}], dispatchIntervalMs: 30, watchIntervalMs: 50,
        adapters: { claude: { ...ADAPTERS.claude, launch: () => (${plan}), resume: () => (${plan}),
          credentialCheck: undefined, listModels: undefined, quotaRead: undefined } },`);
    assert.notEqual(injected, original);
    writeFileSync(entry, injected.replace('if (!stopRequest.signal.aborted) log(',
      "process.env.FAKE_CLAUDE_TOOLS = JSON.stringify(service.tools.names.map(name => 'mcp__tycho__' + name)); if (!stopRequest.signal.aborted) log("));
  };
  assert.equal(await installVersion(live, from, { automatic: false, mutate }), 0, s.text());
  ownUnit(s, prefix);
  seed(s.dataDir, { settings: { 'node.pollHoldMs': 5000, 'node.commandTimeoutMs': 15000 } });
  const file = join(s.dataDir, 'ledger.db');
  const ledger = openLedger(file);
  const nodeDir = join(s.dir, 'machine');
  const identity = identityOf(nodeDir);
  const facts = factsOf(identity, 'busy');
  const hub = createNodes({ ledger, ...NODES_TUNED });
  const request = hub.register(facts);
  assert.ok(hub.approve(request.code, USER));
  const admitted = hub.claim(request.secret);
  assert.equal(admitted.state, 'approved');
  writeToken(identity, admitted.token);
  writeTokenFile(s.dataDir, 'work', 'token-test');
  ledger.putAccount({ id: 'work', name: 'work', executor: 'claude', tiers: { standard: claudeTier('stub') } }, USER, testCredentialRef('work'));
  const projectId = ledger.createProject({ name: '另一项目', logins: ['work'], machines: uidsOf(ledger, [admitted.machine_id]) }, USER);
  const chat = ledger.createProject({ name: '对话', loginMode: 'all' }, USER);
  const task = ledger.createTask({ projectId, title: '在途', goal: '只执行一次', loginId: 'work' }, USER);
  ledger.queueTask(task.id, USER);
  ledger.close();
  await oldUp(t, prefix, s.dataDir);
  using db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  const rows = () => db.prepare('SELECT id, marker, state, exit_kind, receipt_json FROM run WHERE task_id=?').all(task.id);
  const address = () => 'http://127.0.0.1:' + JSON.parse(readFileSync(join(s.dataDir, 'service.json'), 'utf8')).port;
  const origin = address();
  const requests = new Map<string, number>();
  let disconnected = false, newPoll = false;
  let reported: string | undefined;
  const controller = new AbortController();
  const connect = (version: string) => createClient({
    origin, dataDir: nodeDir, facts, token: admitted.token, executors: STAND_IN_EXECUTORS,
    release: { identityDir: identity.dir, appRoot: join(prefix, 'versions', version), supervised: true },
    fetch: async (input, init) => {
      const path = String(input).slice(origin.length);
      requests.set(path, (requests.get(path) ?? 0) + 1);
      const poll = path === '/api/node/poll';
      try {
        // Force a reconnect even if the entire restart fits between consecutive polls.
        const candidate = currentOf(prefix) === to;
        if (candidate && poll && !disconnected) throw new Error('切换时断线');
        const response = await fetch(address() + path, init);
        if (poll && response.ok && typeof init?.body === 'string') {
          reported = JSON.parse(init.body).facts.tycho_version;
          if (candidate) newPoll = true;
        }
        return response;
      } catch (error) {
        if (poll) disconnected = true;
        throw error;
      }
    },
  });
  const client = connect(from);
  const running = client.run(controller.signal);
  ownProcess(t, async () => {
    writeFileSync(gate, 'go');
    controller.abort();
    await running;
  });
  const run = await until(() => existsSync(touch) && rows().find(row => row.state === 'running'), '真实 Worker 启动');
  const box = boxOf(nodeDir, 'tasks/' + task.id + '/runs/' + run.id);
  const worker = await until(() => {
    const evidence = readWorkerEvidence(box);
    return evidence.pid && evidence.at ? evidence : undefined;
  }, '看管进程已记录 Worker 身份', MACHINE_TABLE_MS);
  const watch = readWatchEvidence(box);
  assert.ok(watch.pid && watch.at);
  const marker = readFileSync(touch);
  t.diagnostic(JSON.stringify({ workerPid: worker.pid, markerHex: marker.toString('hex') }));
  assert.equal(worker.pid, Number(marker.toString('utf8')));
  assert.deepEqual(marker, Buffer.from(`${worker.pid}\n`));
  const source = outputMetadata(nodeDir, box.relative)!.capture.source;
  const read = async (offset: number) => {
    const result = await client.execute({ id: 'check', kind: 'read_capture', run_dir: box.relative, source, stream: 'stdout', bytes: 65536, offset }) as CaptureRange;
    assert.equal(result.state, 'range');
    assert.equal(result.start, offset);
    assert.equal(result.gap, undefined);
    return Buffer.from(result.base64, 'base64');
  };
  const deadline = performance.now() + MACHINE_TABLE_MS;
  let head = await read(0);
  while (!head.toString().includes('在做')) {
    assert.ok(performance.now() < deadline, '未读到已提交的进度');
    await sleep(25);
    head = await read(0);
  }
  const message = (text: string) => db.prepare('SELECT state, segment_id FROM message WHERE project_id=? AND text=?').get(chat, text);
  assert.equal(await sayToService(s.dataDir, '开场', chat), 201);
  await until(() => message('开场')?.state === 'processed', '原话题已建立');
  assert.equal(await sayToService(s.dataDir, '长回合', chat), 201);
  const turns = () => readFileSync(log, 'utf8').split('\n').slice(0, -1)
    .filter(line => JSON.parse(line).user?.endsWith('长回合'));
  await until(() => turns().length, '另一项目负责人已接收');
  const topic = message('长回合')?.segment_id;
  assert.ok(topic);
  const started = performance.now();
  const backup = await createPreUpgradeLedgerBackup(s.dataDir, from);
  const attempt = { run_id: 'host-update', attempt_id: 'busy-attempt' };
  const archive = join(s.dataDir, 'approved.tar.gz');
  writeFileSync(archive, 'approved');
  const sha256 = createHash('sha256').update('approved').digest('hex');
  approveRelease(s.dataDir, prefix, from, { ...attempt, version: to, sha256, file: archive,
    name: 'approved.tar.gz', bytes: 8, at: new Date().toISOString() }, false, backup);
  s.cli.system.env[TASK_RELEASE_ENV] = JSON.stringify(attempt);
  s.cli.system.env.TYCHO_VERIFIED_RELEASE_SHA256 = sha256;
  const m = manager(t, live);
  const upgrading = installVersion(live, to, { mutate });
  assert.ok(await m.serve(), m.said());
  assert.equal(await upgrading, 0, s.text());
  assert.equal(m.starts(), 1);
  assert.equal(currentOf(prefix), to);
  assert.equal(handoffStatus(s.dataDir, prefix)?.state, 'finished');
  await until(() => newPoll && rows()[0]?.state === 'running', '新主机重新核实原轮次', MACHINE_TABLE_MS);
  assert.ok(disconnected);
  assert.deepEqual(rows(), [run]);
  assert.equal(message('长回合')?.state, 'unverified');
  assert.equal(await sayToService(s.dataDir, '交接完成了吗', chat), 201);
  await until(() => message('交接完成了吗')?.state === 'processed', '原话题续接');
  assert.equal(message('交接完成了吗')?.segment_id, topic);
  assert.equal(turns().length, 1);
  assert.deepEqual(readWatchEvidence(box), watch);
  assert.deepEqual(readWorkerEvidence(box), worker);
  assert.ok(isAlive(worker.pid!) && isAlive(watch.pid!));
  assert.deepEqual(await read(0), head);
  assert.equal((await read(head.length)).length, 0);
  t.diagnostic(JSON.stringify({ handoffMs: Math.round(performance.now() - started), cursor: head.length, requests: Object.fromEntries(requests) }));
  writeFileSync(gate, 'go');
  await until(() => client.swapRequested(), '该节点核清本机占用后交还看守', MACHINE_TABLE_MS);
  await running;
  const next = connect(currentOf(prefix));
  const resumed = next.run(controller.signal);
  ownProcess(t, async () => { controller.abort(); await resumed; });
  await until(() => reported === to, '看守按 current 重连');
  const ended = await until(() => rows().find(row => row.state === 'ended'), '新主机结算', MACHINE_TABLE_MS);
  assert.equal(ended.id, run.id);
  assert.equal(ended.marker, run.marker);
  assert.equal(ended.exit_kind, 'completed');
  assert.match(String(ended.receipt_json), /节点上这一轮跑完了/);
  assert.equal(rows().length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM change WHERE run_id=? AND action='run.settle'").get(run.id!)?.n, 1);
});
