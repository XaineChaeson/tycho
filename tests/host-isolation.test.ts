// Guards against one delayed machine, driver or pool blocking a different project's work,
// counting a pending start as free, and admitting an upload retry onto an occupied machine.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDispatchQueue } from '../service/dispatch-loop.ts';
import { createPoolReconciler } from '../service/pool-reconcile.ts';
import { hostProcesses } from '../service/processes.ts';
import { DONE, fixture, holdMachine, machineLogin, testMachine, tune, USER } from './helpers.ts';
import { LOGIN, stage, signIn, until, type Service } from './stage.ts';

function barrier(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let started = 0;
  let expired = false;
  let timeout: NodeJS.Timeout | undefined;
  t.after(() => { clearTimeout(timeout); release.resolve(); });
  return {
    async wait() {
      if (!started) {
        started = performance.now();
        timeout = setTimeout(() => { expired = true; release.resolve(); }, 5000);
      }
      entered.resolve();
      await release.promise;
    },
    entered: entered.promise,
    open() { clearTimeout(timeout); release.resolve(); },
    check() {
      t.diagnostic(`B finished after ${Math.round(performance.now() - started)} ms, A still held = ${!expired}`);
      assert.equal(expired, false, 'B waited for A');
    },
  };
}

function pair(t: TestContext) {
  const b = machineLogin('h2', 'claude', { tiers: LOGIN.tiers });
  const scene = stage(t, { a: { ...LOGIN }, b });
  async function completeB(service: Service) {
    const client = await signIn(service);
    assert.equal((await client.get('/api/state')).status, 200);
    const projectId = service.ledger.createProject({ name: 'B', loginMode: 'all' }, USER);
    const task = service.ledger.createTask({ projectId, title: 'B', goal: 'B', loginId: b.id }, USER);
    service.ledger.queueTask(task.id, USER);
    const run = await scene.launched(service, task);
    assert.equal(run.machine_id, 'h2');
    scene.remote.finish(run.id, DONE);
    await until(() => service.ledger.getTask(task.id).state === 'ready', 'B 结算');
    assert.equal(scene.remote.called('start.sh', run.id), 1);
    assert.equal(scene.runsOf(service, task).length, 1);
    return projectId;
  }
  return { ...scene, completeB };
}

for (const phase of ['probe', 'ack', 'restart'] as const) {
  test(`independent dispatch and settlement during slow ${phase}`, async t => {
    const scene = pair(t);
    const gate = barrier(t);
    const connect = (machine: Parameters<typeof scene.remote.connect>[0]) => {
      const host = scene.remote.connect(machine);
      if (machine?.id !== 'h1') return host;
      return {
        ...host,
        async start(...args: Parameters<typeof host.start>) {
          const result = await host.start(...args);
          if (phase === 'ack') await gate.wait();
          return result;
        },
        async state(dir: string) {
          if (phase === 'restart') await gate.wait();
          return host.state(dir);
        },
      };
    };
    let service = await scene.start(phase === 'restart' ? {} : { connect });
    tune(service.ledger, 'dispatch.maxRunsPerMachine', 1);
    if (phase === 'probe') {
      const find = service.runner.findMachine;
      t.mock.method(service.runner, 'findMachine', async (...args: Parameters<typeof find>) => {
        if (args[0].machine === 'h1') await gate.wait();
        return find(...args);
      });
    }
    const a = scene.queued(service);
    if (phase === 'restart') {
      await scene.launched(service, a);
      await scene.stop(service);
      service = await scene.start({ connect });
    }
    await gate.entered;
    try {
      const waiting = phase === 'probe' ? undefined : scene.queued(service);
      await scene.completeB(service);
      gate.check();
      if (waiting) assert.equal(scene.runsOf(service, waiting).length, 0);
      if (phase === 'probe') service.ledger.setProjectLogins(a.project_id!, [], USER, 'selected');
    } finally {
      gate.open();
    }
    if (phase === 'probe') {
      await until(() => service.ledger.getTask(a.id).state === 'held', 'A 撤权');
      assert.equal(scene.runsOf(service, a).length, 0);
    } else {
      const run = await scene.launched(service, a);
      scene.remote.finish(run.id, DONE);
      await until(() => service.ledger.getTask(a.id).state === 'ready', 'A 结算');
      assert.equal(scene.remote.called('start.sh', run.id), 1);
      assert.equal(scene.runsOf(service, a).length, 1);
    }
  });
}

test('a slow marker holds its owner across kicks, while the other driver can reply', async t => {
  const scene = pair(t);
  const first = await scene.start();
  await scene.greet(first);
  const projectId = scene.project(first);
  const marker = first.ledger.currentContext(projectId)!.marker;
  await scene.stop(first);
  const gate = barrier(t);
  const service = await scene.start({ processes: {
    async find(id) {
      if (id === marker) await gate.wait();
      return hostProcesses.find(id);
    },
    kill: hostProcesses.kill,
  } });
  await gate.entered;
  try {
    const a = scene.say(service, '等待核实');
    const other = await scene.completeB(service);
    const b = service.ledger.receiveMessage({ projectId: other, channel: 'console', actor: 'console', externalId: 'B', text: '另一项目' });
    service.session.kick(b.id);
    await until(() => service.ledger.getMessage(b.id).state === 'processed', 'B 回复');
    gate.check();
    assert.equal(service.ledger.getMessage(a).state, 'received');
    assert.ok(!scene.turnsSeen().includes('等待核实'));
  } finally { gate.open(); }
  await until(() => scene.turnsSeen().includes('等待核实'), 'A 解除');
  assert.equal(scene.turnsSeen().filter(s => s === '等待核实').length, 1);
});

test('pool maintenance continues past a pending provider and coalesces repeated scans', async t => {
  const f = fixture(t);
  const gate = barrier(t);
  let clock = 1000;
  const calls: string[] = [];
  for (const id of ['one', 'two']) f.ledger.nodePools.createPool({ id, name: id }, USER);
  const reconciler = createPoolReconciler({
    ledger: { nodePools: f.ledger.nodePools, computePool: {
      ...f.ledger.computePool,
      providerConfigured: () => true,
      async reconcilePool(id) {
        calls.push(id);
        if (calls.length === 1) await gate.wait();
        return [];
      },
    } },
    intervalMs: () => 1000, now: () => clock,
    blocked: () => false, log: assert.fail,
  });
  const pass = reconciler.runOnce();
  await gate.entered;
  try {
    const same = reconciler.runOnce();
    await until(() => calls.length === 2, 'B 巡检');
    assert.equal(new Set(calls).size, 2);
    clock += 1000;
    const next = reconciler.runOnce();
    await until(() => calls.length >= 3, 'B 再次巡检');
    gate.check();
    assert.deepEqual(calls, [calls[0], calls[1], calls[1]]);
    gate.open();
    await Promise.all([same, next]);
  } finally { gate.open(); await pass; }
});

test('a slot occupied since probing also rejects rehost before issuing a second upload', t => {
  const f = fixture(t);
  tune(f.ledger, 'dispatch.maxRunsPerMachine', 1);
  holdMachine(f.ledger, testMachine('h2'), USER);
  const login = { id: 'shared', name: 'shared', executor: 'claude', tiers: LOGIN.tiers };
  f.ledger.putAccount(login, USER, 'ref');
  const run = f.ledger.createRun(f.queuedTask().id, { ...f.login, login, machine: f.ledger.getMachine('h2')! }, USER);
  const occupant = f.runningRun();
  f.ledger.markRunUnknown(occupant.run.id);
  assert.throws(() => f.ledger.rehostRun(run.id, f.login.machine), /满载/);
  assert.equal(f.run(run.id).machine_id, 'h2');
});

test('revoking the login during snapshot upload prevents start even after B settles', async t => {
  const scene = pair(t);
  const gate = barrier(t);
  const service = await scene.start({ connect(machine) {
    const host = scene.remote.connect(machine);
    return { ...host, async place(...args) {
      const files = await host.place(...args);
      if (machine.id === 'h1') await gate.wait();
      return files;
    } };
  } });
  const a = scene.queued(service);
  await gate.entered;
  try {
    await scene.completeB(service);
    gate.check();
    service.ledger.setProjectLogins(a.project_id!, [], USER, 'selected');
  } finally { gate.open(); }
  const run = scene.runsOf(service, a)[0]!;
  await until(() => service.ledger.getRun(run.id).state !== 'launching', '处理撤权');
  assert.equal(scene.remote.called('start.sh', run.id), 0);
  assert.equal(service.ledger.getRun(run.id).state, 'ended');
});

test('repaired writes allow an independent machine during the old machine inventory', async t => {
  const scene = pair(t);
  const gate = barrier(t);
  let failing = false;
  let recovering = false;
  const service = await scene.start({
    ledgerHooks: {
      beforeCommit() {
        if (failing) throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
      },
    },
    connect(machine) {
      const host = scene.remote.connect(machine);
      return { ...host, async state(dir) {
        if (machine.id === 'h1' && recovering) await gate.wait();
        return host.state(dir);
      } };
    },
  });
  const a = await scene.launched(service, scene.queued(service));
  failing = true;
  assert.throws(() => service.ledger.outbox.enqueue('console', 'markdown', {}));
  assert.equal(service.ledger.dispatchConditions().canDispatch, false);
  recovering = true;
  failing = false;
  await gate.entered;
  try {
    await until(() => service.ledger.dispatchConditions().canDispatch, '恢复可写');
    await scene.completeB(service);
    gate.check();
    assert.equal(scene.remote.called('start.sh', a.id), 1);
  } finally { gate.open(); }
});

test('one surviving marker blocks only that scope and is rechecked before restart', async t => {
  const scene = pair(t);
  const first = await scene.start();
  await scene.greet(first);
  const projectId = scene.project(first);
  const marker = first.ledger.currentContext(projectId)!.marker;
  await scene.stop(first);
  let stuck = true;
  const service = await scene.start({ processes: {
    find: id => stuck && id === marker ? Promise.resolve([4242]) : hostProcesses.find(id),
    kill: (pid, id) => stuck && id === marker ? Promise.resolve() : hostProcesses.kill(pid, id),
  } });
  const a = scene.say(service, '核实后再处理');
  try {
    await until(() => service.session.status().projects.some(d => d.project_id === projectId && d.error?.includes('清不掉')), 'A 残留');
    assert.equal(service.session.status().host_error, null);
    const other = service.ledger.createProject({ name: '另一个负责人', loginMode: 'all' }, USER);
    const b = service.ledger.receiveMessage({ projectId: other, channel: 'console', actor: 'console', externalId: 'b', text: '先处理' });
    service.session.kick(b.id);
    await until(() => service.ledger.getMessage(b.id).state === 'processed', 'B 继续');
    assert.equal(service.ledger.getMessage(a).state, 'received');
    assert.equal(service.ledger.currentContext(projectId)!.marker, marker);
    assert.ok(!scene.turnsSeen().includes('核实后再处理'));
  } finally { stuck = false; }
  await service.session.restart();
  await until(() => service.ledger.getMessage(a).state === 'processed', 'A 复核后恢复');
  assert.equal(scene.turnsSeen().filter(s => s === '核实后再处理').length, 1);
});

test('a blocked pinned task gives the next task a turn without waking itself repeatedly', async t => {
  const f = fixture(t);
  const tasks = [f.queuedTask(), f.queuedTask()];
  const release = Promise.withResolvers<void>();
  const attempts: string[] = [];
  let wakes = 0;
  const queue = createDispatchQueue({
    sending: () => true,
    pinnedMachine: () => 'h1',
    async dispatchOne(task) {
      attempts.push(task.id);
      if (task === tasks[0]) await release.promise;
      return 'blocked';
    },
    wake() { wakes++; },
    onError: assert.fail,
  });
  await queue.scan(tasks);
  release.resolve();
  await queue.idle();
  assert.equal(wakes, 1);
  await queue.scan(tasks, true);
  await queue.idle();
  assert.deepEqual(attempts, tasks.map(task => task.id));
  assert.equal(wakes, 1);
});

test('an unreadable process table holds every driver until a successful recheck', async t => {
  const scene = pair(t);
  const first = await scene.start();
  await scene.greet(first);
  await scene.stop(first);
  let blind = true;
  const service = await scene.start({ processes: {
    find: id => blind ? Promise.reject(new Error('无法读取进程表')) : hostProcesses.find(id),
    kill: hostProcesses.kill,
  } });
  try {
    await until(() => service.session.status().host_error?.includes('无法读取进程表'), '全局停摆');
    const other = service.ledger.createProject({ name: 'B', loginMode: 'all' }, USER);
    const b = service.ledger.receiveMessage({ projectId: other, channel: 'console', actor: 'console', externalId: 'b', text: '重新核实' });
    service.session.kick(b.id);
    await service.session.restart();
    assert.match(service.session.status().host_error!, /无法读取进程表/);
    assert.equal(service.ledger.getMessage(b.id).state, 'received');
    blind = false;
    await service.session.restart();
    await until(() => service.ledger.getMessage(b.id).state === 'processed', '恢复后回复');
    assert.equal(scene.turnsSeen().filter(text => text === '重新核实').length, 1);
  } finally { blind = false; }
});

test('a write failure during startup inventory does not put the slow machine back on the global path', async t => {
  const scene = pair(t);
  const first = await scene.start();
  const run = await scene.launched(first, scene.queued(first));
  await scene.stop(first);
  let failing = false;
  const gate = barrier(t);
  const service = await scene.start({
    ledgerHooks: {
      beforeCommit() {
        if (failing) throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
      },
    },
    connect(machine) {
      const host = scene.remote.connect(machine);
      return { ...host, async state(dir) {
        if (machine.id === 'h1') await gate.wait();
        return host.state(dir);
      } };
    },
  });
  await gate.entered;
  try {
    failing = true;
    assert.throws(() => service.ledger.outbox.enqueue('console', 'markdown', {}));
    assert.equal(service.ledger.dispatchConditions().canDispatch, false);
    failing = false;
    await until(() => service.ledger.dispatchConditions().canDispatch, '恢复可写');
    await scene.completeB(service);
    gate.check();
    assert.equal(scene.remote.called('start.sh', run.id), 1);
  } finally { gate.open(); }
});
