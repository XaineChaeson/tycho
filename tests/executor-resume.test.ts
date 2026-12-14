// Prevents lost manual upgrades, double installs after a lost response, and cross-prefix stalls.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedPayloadOf } from '../service/change-domains.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createClient } from '../node/client.ts';
import type { NodeExecutorReport, NodeUpdateExecutorResult, NodeCommand } from '../shared/node-protocol.ts';
import { createNodes } from '../service/nodes.ts';
import { NODES_TUNED, USER, fixture } from './helpers.ts';

async function rig(t: TestContext, shared = false, missing = false) {
  const f = fixture(t);
  const machine = f.ledger.listMachines()[0]!;
  const versions: Record<string, string> = { codex: '1.0.0', claude: '1.0.0' };
  const installs: string[][] = [];
  const sent: NodeCommand[] = [];
  let online = true, drop = false, timeout = false;
  const paths: Record<string, string> = {};
  for (const executor of Object.keys(versions)) {
    const dir = join(f.dir, shared ? 'both' : executor, 'lib', 'node_modules', executor);
    mkdirSync(dir, { recursive: true });
    paths[executor] = join(dir, executor);
    writeFileSync(paths[executor]!, 'stub');
  }
  if (missing) {
    versions.codex = '';
    const dir = join(f.dir, '.tycho', 'cli', ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'codex');
    mkdirSync(dir, { recursive: true });
    paths.codex = join(dir, 'codex');
  }
  const entered = Promise.withResolvers<void>();
  let pause: Promise<void> | undefined;
  const client = () => createClient({
    dataDir: f.dir, origin: 'http://127.0.0.1:1', token: 'test',
    facts: { name: 'dev', node_id: machine.nodeId, platform: 'test', hostname: 'dev' },
    procs: { alive: () => true, startOf: async () => 'start', descendants: async () => [], tagged: async () => [4141],
      endTree: async () => assert.fail('must not stop'), endGroup: async () => assert.fail('must not stop') },
    lookupEnv: async () => ({ env: { HOME: f.dir, USERPROFILE: f.dir } }),
    executors: {
      questions: Object.keys(versions).map(executor => ({ executor, command: executor, version: ['--version'] })),
      run: async argv => {
        const name = argv[0]!;
        if (name === 'codex' && !versions.codex)
          return { code: null, stdout: '', stderr: '', failure: 'missing', commandMissing: true };
        if (name !== 'npm') return { code: 0, stdout: versions[name]!, stderr: '', path: paths[name]! };
        installs.push(argv);
        entered.resolve();
        await pause;
        const executor = argv.some(arg => arg.includes('codex@')) ? 'codex' : 'claude';
        versions[executor] = '2.0.0';
        return { code: timeout ? null : 0, stdout: 'install log', stderr: '', ...(timeout && { failure: 'timeout' }) };
      },
    },
  });
  let node = client();
  let report = await node.execute({ kind: 'probe', id: 'probe' }) as NodeExecutorReport;
  const manager = (ledger = f.ledger, onChanged?: () => void) => {
    const m = createExecutorUpdates({
      ledger, onChanged, machines: { list: () => [machine] },
      nodes: {
        connected: () => online, reportedExecutors: () => report, reportedRuns: () => [],
        noteExecutors: (_, raw) => report = raw as NodeExecutorReport,
        send: async (_, command) => {
          const cmd = { ...command, id: 'cmd' } as NodeCommand;
          sent.push(cmd);
          const result = await node.execute(cmd);
          if (drop) throw new Error('disconnected');
          return result;
        },
      },
      fetch: async () => Response.json({ version: '2.0.0' }),
    });
    t.after(() => m.stop());
    return m;
  };
  const request = { executor: 'codex', machineIds: [machine.id], outdatedOnly: true };
  return { f, machine, manager, entered, installs, sent, versions, request, paths, get report() { return report; },
    node: () => node, restart: () => { node = client(); },
    pause: (wait: Promise<void>) => { pause = wait; },
    online: (v: boolean) => { online = v; }, drop: (v: boolean) => { drop = v; }, timeout: () => { timeout = true; } };
}

test('job progress refreshes machine views once per commit and new reports still refresh the project', async t => {
  const r = await rig(t);
  const reports: string[] = [];
  const m = r.manager(r.f.ledger, () => reports.push(r.report.at));
  await m.refreshUpstream();
  reports.length = 0;
  const changes: (string[] | undefined)[] = [];
  t.after(r.f.ledger.onChange(news => changes.push(changedPayloadOf(news).domains)));
  m.triggerUpdate(r.request);
  await m.pumpWaitingJobs();
  assert.equal(m.status().jobs[0]?.state, 'succeeded');
  assert.ok(changes.length >= 2);
  assert.deepEqual(changes, changes.map(() => ['machines', 'accounts', 'quota']));
  assert.deepEqual(reports, [r.report.at]);
});

test('approved queue survives a ledger reopen and waits for its original registration', async t => {
  const r = await rig(t);
  const run = r.f.runningRun().run;
  r.f.setRunSnapshot(run.id, { executor: 'codex' });
  const first = r.manager();
  await first.refreshUpstream();
  const [job] = first.triggerUpdate(r.request);
  assert.ok(job);
  first.stop();
  r.online(false);
  const next = r.manager(r.f.open({}));
  await next.pumpWaitingJobs();
  assert.equal(next.status().jobs[0]?.id, job.id);
  assert.equal(r.sent.length, 0);
  r.online(true);
  await next.pumpWaitingJobs();
  assert.equal(r.sent.length, 0);
  r.f.setRunSnapshot(run.id, { executor: 'claude' });
  await next.pumpWaitingJobs();
  assert.equal(r.installs.length, 1);
  assert.ok(r.installs[0]!.includes('@openai/codex@2.0.0'));
  assert.equal(next.status().jobs[0]?.state, 'succeeded');
});

test('lost receipt after timeout and install survives both restarts, duplicate and late delivery', async t => {
  const r = await rig(t);
  const first = r.manager();
  await first.refreshUpstream();
  r.drop(true);
  r.timeout();
  const [job] = first.triggerUpdate(r.request);
  assert.equal(first.triggerUpdate(r.request)[0]?.id, job?.id);
  await first.pumpWaitingJobs();
  assert.equal(first.status().jobs[0]?.state, 'reconciling');
  first.stop();
  r.restart();
  r.drop(false);
  const next = r.manager(r.f.open({}));
  await next.pumpWaitingJobs();
  assert.equal(next.status().jobs[0]?.state, 'succeeded');
  assert.equal(next.status().jobs[0]?.after_version, '2.0.0');
  assert.equal(next.status().jobs[0]?.output, 'install log');
  assert.equal((await r.node().execute(r.sent[0]!) as NodeUpdateExecutorResult).ok, true);
  assert.equal(r.installs.length, 1);
});

test('active Worker waits only on shared installation, including a second npm package', async t => {
  for (const shared of [false, true]) {
    const r = await rig(t, shared);
    const run = r.f.runningRun().run;
    r.f.setRunSnapshot(run.id, { executor: 'claude' });
    const m = r.manager();
    await m.refreshUpstream();
    m.triggerUpdate(r.request);
    await m.pumpWaitingJobs();
    assert.equal(r.installs.length, shared ? 0 : 1);
    assert.equal(m.status().jobs[0]?.state, shared ? 'waiting_idle' : 'succeeded');
  }
});

test('the poll channel never redelivers a legacy installer when cursor acknowledgement is lost', async t => {
  const f = fixture(t);
  const machine = f.ledger.listMachines()[0]!;
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, log: () => {} });
  const ac = new AbortController();
  const facts = { node_id: machine.nodeId, name: machine.id, platform: 'test', hostname: 'dev' };
  const poll = nodes.poll(machine.id, { runs: [], facts }, ac.signal);
  const sending = nodes.send(machine.id, { kind: 'update_executor', executor: 'codex' }, 100);
  assert.equal((await poll)?.kind, 'update_executor');
  ac.abort();
  const back = new AbortController();
  const next = nodes.poll(machine.id, { runs: [], facts, cursor: null }, back.signal);
  back.abort();
  await assert.rejects(sending, /不自动重发/);
  assert.equal(await next, null);
});

test('node reserves the prefix before survey, and allows only independent starts during install', async t => {
  for (const shared of [true, false]) {
    const r = await rig(t, shared);
    const resume = Promise.withResolvers<void>();
    r.pause(resume.promise);
    const m = r.manager();
    await m.refreshUpstream();
    m.triggerUpdate(r.request);
    await r.entered.promise;
    try {
      const worker = await r.node().execute({
        id: 'start', kind: 'start', task_id: 't', run_id: 'r', run_dir: 'tasks/t/runs/r',
        round: 1, argv: ['claude'], env: {}, credential: null,
      }) as { not_started_phase: string };
      assert.equal(worker.not_started_phase, shared ? 'executor' : 'workspace');
      const apply = r.sent[0]!;
      assert.ok(apply.kind === 'apply_executor_update');
      const other = await r.node().execute({ ...apply, executor: 'claude', attempt_id: 'second-install-12345',
        plan_key: r.report.executors.find(e => e.executor === 'claude')!.update_plan!.key,
        ...(shared ? {} : { before_version: '0.1.0' }) }) as NodeUpdateExecutorResult;
      assert.equal(Boolean(other.busy), shared);
      assert.equal(r.installs.length, 1);
      await assert.rejects(r.node().execute({ kind: 'sign_in', id: 'login', executor: 'codex',
        sign_in_id: 'local', timeout_ms: 100 }), /更新/);
    } finally { resume.resolve(); }
    await m.pumpWaitingJobs();
  }
});

test('a missing receipt fences late apply and a changed registration or plan cannot inherit approval', async t => {
  const r = await rig(t);
  const query = {
    kind: 'executor_update_status' as const, executor: 'codex', node_id: r.machine.nodeId, id: 'query',
    attempt_id: 'never-applied-12345', plan_key: r.report.executors[0]!.update_plan!.key,
    before_version: '1.0.0', target_version: '2.0.0',
  };
  assert.equal((await r.node().execute(query) as NodeUpdateExecutorResult).method, 'not-started');
  r.restart();
  const apply = { ...query, kind: 'apply_executor_update' as const };
  assert.equal((await r.node().execute(apply) as NodeUpdateExecutorResult).method, 'not-started');
  await assert.rejects(r.node().execute({ ...apply, target_version: '3.0.0' }), /授权/);
  await assert.rejects(r.node().execute({ ...apply, node_id: 'replacement' }), /身份/);
  const moved = await r.node().execute({ ...apply, attempt_id: 'moved-target-12345', plan_key: 'a'.repeat(64) }) as NodeUpdateExecutorResult;
  assert.equal(moved.ok, false);
  assert.equal(r.installs.length, 0);
});

test('a restored queue keeps recovery and restore holds and rejects a replacement machine', async t => {
  const r = await rig(t);
  const manager = r.manager();
  await manager.refreshUpstream();
  r.f.setRunSnapshot(r.f.runningRun().run.id, { executor: 'codex' });
  manager.triggerUpdate(r.request);
  manager.stop();
  let recovering = true;
  const ledger = r.f.open({ recovery: { recovering: () => recovering } });
  const next = r.manager(ledger);
  await next.pumpWaitingJobs();
  recovering = false;
  ledger.sealRestore('isolated');
  await next.pumpWaitingJobs();
  assert.equal(r.sent.length, 0);
  assert.equal(next.status().admission.host_block, 'restore_pending');
  r.machine.uid = 'replacement';
  ledger.confirmRestore(USER);
  await next.pumpWaitingJobs();
  assert.equal(next.status().jobs[0]?.state, 'failed');
  assert.equal(r.sent.length, 0);
});

test('live worker keeps its original installation claim across a probe change and restart', async t => {
  const r = await rig(t);
  const { boxOf, writeWorkerEvidence } = await import('../node/runbox.ts');
  const box = boxOf(r.f.dir, 'tasks/t/runs/r');
  mkdirSync(join(box.runDir, 'started'), { recursive: true });
  writeWorkerEvidence(box, 4141, 'start');
  const original = r.report.executors.find(e => e.executor === 'codex')!.update_plan!;
  writeFileSync(join(box.procDir, 'executor-install.json'), JSON.stringify({ executor: 'claude', plan: original }));
  r.restart();
  const m = r.manager();
  await m.refreshUpstream();
  m.triggerUpdate(r.request);
  await m.pumpWaitingJobs();
  assert.equal(r.installs.length, 0);
  assert.equal(m.status().jobs[0]?.blocker, 'claude');
});

test('a failed ledger commit cannot launch an installer', async t => {
  const r = await rig(t);
  const m = r.manager();
  await m.refreshUpstream();
  t.mock.method(r.f.ledger, 'saveExecutorUpdateJobs', () => { throw new Error('disk full'); });
  assert.throws(() => m.triggerUpdate(r.request), /disk full/);
  assert.equal(r.sent.length, 0);
  assert.equal(m.status().jobs.length, 0);
});

test('a successful exit from the wrong prefix cannot settle an approved target', async t => {
  const r = await rig(t);
  const m = r.manager();
  await m.refreshUpstream();
  const resume = Promise.withResolvers<void>();
  r.pause(resume.promise);
  m.triggerUpdate(r.request);
  await r.entered.promise;
  r.paths.codex = r.paths.claude!;
  resume.resolve();
  await m.pumpWaitingJobs();
  const [job] = m.status().jobs;
  assert.equal(job?.state, 'failed');
  assert.equal(job?.after_version, '2.0.0');
  assert.equal(job?.updated, false);
  assert.equal(job?.output, 'install log');
  assert.equal(r.installs.length, 1);
});

test('confirmation cannot follow a changed comparator or local installer', async t => {
  const r = await rig(t);
  const m = r.manager();
  await m.refreshUpstream();
  assert.deepEqual(m.triggerUpdate({ ...r.request, expectedVersion: '3.0.0' }), []);
  assert.deepEqual(m.triggerUpdate({ ...r.request, approvals: [[r.machine.uid, '1.0.0', 'stale']] }), []);
  assert.equal(r.sent.length, 0);
});

test('a node with no launch receipt and no plan capability is never sent a second legacy update', async t => {
  const r = await rig(t);
  delete r.report.executors[0]!.update_plan;
  r.drop(true);
  const m = r.manager();
  await m.refreshUpstream();
  m.triggerUpdate(r.request);
  await m.pumpWaitingJobs();
  m.stop();
  const next = r.manager(r.f.open({}));
  await next.refreshUpstream();
  next.triggerUpdate(r.request);
  await next.pumpWaitingJobs();
  assert.equal(next.status().jobs[0]?.wait_reason, 'legacy');
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0]?.kind, 'update_executor');
});

test('restoring a pre-send ledger cannot mint another attempt for an already finished approval', async t => {
  const r = await rig(t);
  const manager = r.manager();
  const run = r.f.runningRun().run;
  r.f.setRunSnapshot(run.id, { executor: 'codex' });
  await manager.refreshUpstream();
  manager.triggerUpdate(r.request);
  const snapshot = r.f.ledger.executorUpdateJobs();
  r.f.ledger.settleRun(run.id, 0, null);
  await manager.pumpWaitingJobs();
  assert.equal(r.installs.length, 1);
  manager.stop();
  r.f.ledger.saveExecutorUpdateJobs(snapshot);
  r.versions.codex = '1.0.0';
  r.restart();
  Object.assign(r.report, await r.node().look());
  const next = r.manager(r.f.open({}));
  await next.pumpWaitingJobs();
  assert.equal(r.installs.length, 1);
  assert.equal(next.status().jobs[0]?.state, 'failed');
});

test('first install requires explicit project and plan approval, reuses the receipt and verifies the destination', async t => {
  const r = await rig(t, false, true);
  const m = r.manager();
  const item = r.report.executors.find(e => e.executor === 'codex')!;
  assert.ok(item.update_supported && item.update_plan);
  const request = { executor: item.executor, machineIds: [r.machine.id] };
  const approval = [r.machine.uid, null, item.update_plan.key];
  assert.deepEqual(m.triggerUpdate(request), []);
  assert.deepEqual(m.triggerUpdate({...request, approvals: [approval]}), []);
  assert.deepEqual(m.triggerUpdate({...request, approvals: [[...approval, 'install', 'unrelated']]}), []);
  const input = {...request, approvals: [[...approval, 'install', r.f.projectId]]};
  assert.deepEqual(m.triggerUpdate({...input, trigger:'auto'}), []);
  r.drop(true);
  const [queued] = m.triggerUpdate(input);
  assert.ok(queued);
  assert.equal(m.triggerUpdate(input)[0]?.id, queued.id);
  await m.pumpWaitingJobs();
  assert.equal(m.status().jobs[0]?.state, 'reconciling');
  m.stop();
  r.restart();
  r.drop(false);
  const resumed = r.manager(r.f.open({}));
  await resumed.pumpWaitingJobs();
  assert.equal(resumed.status().jobs[0]?.state, 'succeeded');
  assert.equal(resumed.status().jobs[0]?.after_version, '2.0.0');
  assert.equal(r.installs.length, 1);
  assert.ok(r.installs[0]?.includes(join(r.f.dir, '.tycho', 'cli')));
  assert.deepEqual(resumed.triggerUpdate(input), []);
});

test('a missing CLI never runs from a legacy update or a different destination', async t => {
  const r = await rig(t, false, true);
  const item = r.report.executors.find(e => e.executor === 'codex')!;
  const legacy = await r.node().execute({id:'old',kind:'update_executor',executor:'codex'}) as NodeUpdateExecutorResult;
  assert.equal(legacy.ok,false);
  assert.equal(r.installs.length,0);
  r.paths.codex = r.paths.claude!;
  const m = r.manager();
  m.triggerUpdate({ executor:'codex', machineIds:[r.machine.id],
    approvals:[[r.machine.uid,null,item.update_plan!.key,'install',r.f.projectId]] });
  await m.pumpWaitingJobs();
  assert.equal(m.status().jobs[0]?.state,'failed');
  assert.equal(r.installs.length,1);
});
