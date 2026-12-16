// A task override must neither impersonate a changed login nor authorize a stale start.
// Duplicate grants must be narrowed by the selected entry before deduplication.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createRunner } from '../runner/runner.ts';
import { loginConfig } from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { createTaskViews } from '../service/http-task-views.ts';
import { inForce } from '../service/settings.ts';
import { restingUntil } from '../service/ledger.ts';
import { workerLogins } from '../service/worker-model.ts';
import { workerView } from '../service/worker-model-view.ts';
import { fakeRemote } from './fake-remote.ts';
import { claudeTier, DISPATCH_TUNED, DONE, fixture, holdMachine, RUNNER_TUNED, testMachine, tuned, USER } from './helpers.ts';

const choice = { model: 'fixture-next', effort: 'high' };
const selection = { executor: 'claude', ...choice };
const models = [{ id: 'fixture-base', efforts: ['low'] }, { id: choice.model, efforts: ['low', 'high'] }];

function world(t: TestContext, override = true, executor = selection.executor) {
  const status = { executor, installed: true, logged_in: true, version: '9.9.9', asked_at: new Date().toISOString() };
  const catalog = models.slice();
  const reported = () => status;
  const { ledger, projectId } = fixture(t, { workerReport: reported, localRouteModels: () => catalog }, false);
  holdMachine(ledger, testMachine('here'));
  const local = { machine: 'here', executor };
  const text = ADAPTERS[executor]!.tierForm!.render({ model: models[0]!.id, provider: 'local', effort: 'low' }, '');
  ledger.putMachineLogin({ ...local, tiers: override ? { standard: { kind: 'content', text } } : {} }, USER);
  const logins = { list: ledger.listMachineLogins, get: ledger.getMachineLoginById };
  const login = logins.list()[0]!;
  const machines = { list: ledger.listMachines, get: ledger.getMachine };
  const remote = fakeRemote();
  const logs: string[] = [];
  const log = (line: string) => { logs.push(line); };
  const hooks = { uploaded: () => {} };
  const runner = createRunner({
    ...RUNNER_TUNED, ledger, adapters: ADAPTERS, logins, machines, log,
    connect(machine) {
      const host = remote.connect(machine);
      return { ...host, async place(...args) {
        const written = await host.place(...args);
        hooks.uploaded();
        return written;
      } };
    },
  });
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED, ledger, executors: ADAPTERS, logins, machines, log, reported,
    runTimeoutMs: tuned('run.timeoutMs'), runner: { ...runner, watch: async () => {} },
  });
  t.after(() => dispatcher.stop());
  function queue(mode: 'default' | 'route' | 'explicit', machineId?: string) {
    const route = mode === 'route' ? [{ account: login.id, ...choice }] : undefined;
    const { id } = ledger.createTask({ projectId, title: '任务', goal: '验证', route, machineId }, USER);
    ledger.queueTask(id, USER);
    if (mode === 'explicit') {
      ledger.setWorkerModel(id, selection, USER);
      ledger.addInput(id, '用选定模型', USER);
      ledger.setWorkerModel(id, null, USER);
    }
    return ledger.getTask(id);
  }
  return { hooks, ledger, projectId, logins, local, login, dispatcher, runner, remote, reported, status, catalog, logs, queue };
}

for (const override of [true, false]) {
  for (const mode of ['default', 'route', 'explicit'] as const) {
    test(`dispatch ${mode} with ${override ? 'override' : 'inherited'} tier through actual Runner`, async t => {
      const w = world(t, override);
      const task = w.queue(mode);
      await w.dispatcher.tick();
      const runs = w.ledger.listRuns(task.id);
      assert.equal(runs.length, 1, w.logs.join('\n'));
      const run = runs[0]!;
      assert.equal(w.remote.called('upload'), 1);
      assert.equal(w.remote.called('start.sh'), 1, run.error_json ?? w.logs.join('\n'));
      assert.equal(run.state, 'running');
      const frozen = JSON.parse(run.snapshot_json);
      assert.deepEqual(frozen.login, loginConfig(w.login));
      assert.deepEqual(frozen.worker_model, mode === 'explicit' ? selection : undefined);
      if (mode === 'default') assert.deepEqual(frozen.tier_value, w.login.tiers.standard);
      else {
        const parsed = ADAPTERS.claude!.tierForm!.parse(frozen.tier_value.text);
        assert.equal(parsed?.model, choice.model);
        assert.equal(parsed.effort, choice.effort);
      }
      w.remote.finish(run.id, DONE);
      await w.runner.settle(run);
      await w.runner.verify(run);
      assert.equal(w.ledger.getRun(run.id).exit_kind, 'completed');
      if (mode === 'explicit') {
        w.ledger.putMachineLogin({ ...w.local, tiers: { standard: claudeTier('changed') } }, USER);
        const views = createTaskViews({
          ledger: w.ledger, logins: w.logins, machines: { get: w.ledger.getMachine },
          session: { status: () => ({}) }, settings: { get: key => inForce({}, key) },
          restingUntil, lostGraceMs: tuned('run.lostGraceMs'), releaseView: () => null,
        });
        const page = views.taskPage(task.id) as { runs: { worker_receipt: unknown }[] };
        assert.deepEqual(page.runs[0]?.worker_receipt, { executor: 'claude', requested: choice, confirmed: {} });
      }
      assert.equal(w.ledger.getRun(run.id).snapshot_json, run.snapshot_json);
    });
  }
}

for (const [executor, adapter] of Object.entries(ADAPTERS)) {
  test(executor + ' launches the later model on its own machine', async t => {
    const w = world(t, true, executor);
    const route = [{ account: w.login.id, model: models[0]!.id }, { account: w.login.id, ...choice }];
    const task = w.ledger.createTask({ projectId: w.projectId, title: '任务', goal: '验证', route }, USER);
    w.ledger.queueTask(task.id, USER);
    w.catalog.shift();
    w.ledger.setWorkerModel(task.id, { executor, ...choice }, USER);
    const view = workerView(w.ledger, w.logins, task, w.reported, () => true);
    assert.equal(view.problem, null);
    assert.deepEqual(view.groups, [{ executor, models: [{ id: choice.model, efforts: [choice.effort] }] }]);
    w.ledger.addInput(task.id, '按所选条目执行', USER);
    await w.dispatcher.tick();
    const [run] = w.ledger.listRuns(task.id);
    assert.equal(run?.state, 'running', w.logs.join('\n'));
    assert.equal(w.remote.called('start.sh'), 1);
    const snapshot = JSON.parse(run.snapshot_json);
    assert.equal(snapshot.worker_route_index, 1);
    assert.equal(adapter.tierForm!.parse(snapshot.tier_value.text)?.effort, choice.effort);
    assert.equal(adapter.tierForm!.parse(snapshot.tier_value.text)?.model, choice.model);
    assert.deepEqual(snapshot.login, loginConfig(w.login));
  });

  test(executor + ' checks every matching route entry in order, including repeated grants', t => {
    const { ledger, projectId } = fixture(t);
    const form = adapter.tierForm!;
    const text = form.render({ provider: 'local', model: models[0]!.id, effort: 'low' }, '');
    const login = { id: executor, name: executor, executor, tiers: { standard: { kind: 'content' as const, text } } };
    const route = [{ account: executor, model: models[0]!.id }, { account: executor, ...choice }];
    const task = { ...ledger.createTask({ projectId, title: '任务', goal: '验证' }, USER),
      prefer_json: JSON.stringify({ login_ids: [], reason: '', route }) };
    for (const list of [models.slice(1), models]) {
      const picks = workerLogins(task, [login], ADAPTERS, () => list, { executor, ...choice });
      assert.equal(picks.length, 1);
      const actual = form.parse(picks[0]!.tiers.standard!.text)!;
      assert.equal(actual.model, choice.model);
      assert.equal(actual.effort, choice.effort);
      assert.deepEqual(workerLogins(task, [login], ADAPTERS, () => list, { executor, ...choice, effort: 'low' }), []);
    }
    assert.equal(login.tiers.standard.text, text);
  });
}

test('a login on another machine cannot be offered for a fixed target', async t => {
  const w = world(t);
  holdMachine(w.ledger, testMachine('there'));
  const task = w.queue('default', 'there');
  assert.deepEqual(workerView(w.ledger, w.logins, task, w.reported, () => true).groups, []);
  await w.dispatcher.tick();
  assert.equal(w.remote.called('start.sh'), 0);
});

test('worker catalog reads are bounded per request and do not cache a revoked probe', t => {
  const w = world(t);
  const task = w.queue('default');
  const catalog = t.mock.method(w.ledger, 'routeCatalog');
  const settings = t.mock.method(w.ledger, 'getTunables');
  const report = t.mock.fn(w.reported);
  const view = () => workerView(w.ledger, w.logins, task, report, () => true);
  w.catalog.splice(0, w.catalog.length, ...Array.from({ length: 100 }, (_, i) => ({ id: 'fixture-' + i, efforts: ['low', 'medium', 'high'] })));
  assert.equal(view().groups?.[0]?.models.length, 100);
  assert.equal(catalog.mock.callCount(), 1);
  assert.equal(settings.mock.callCount(), 1);
  assert.equal(report.mock.callCount(), 1);
  w.status.logged_in = false;
  const unavailable = view();
  assert.deepEqual(unavailable.groups, []);
  assert.equal(unavailable.issue, 'chat.issue.signedOut');
});

for (const mode of ['route', 'explicit'] as const) {
  for (const revoke of ['grant', 'config', 'catalog', 'probe', 'visibility', 'logout', 'effort', 'identity', 'slot'] as const) {
    test(mode + ' does not start after upload on revoked ' + revoke, async t => {
      const w = world(t, false);
      const task = w.queue(mode);
      w.hooks.uploaded = () => {
        if (revoke === 'grant') w.ledger.setProjectLogins(w.projectId, [], USER);
        if (revoke === 'config') w.ledger.putMachineLogin({ ...w.local, tiers: { standard: claudeTier('changed') } }, USER);
        if (revoke === 'catalog') w.catalog.pop();
        if (revoke === 'probe') w.status.asked_at = '2000-01-01T00:00:00Z';
        if (revoke === 'visibility') w.catalog[1] = Object.assign({}, w.catalog[1]!, { hidden: true });
        if (revoke === 'logout') w.status.logged_in = false;
        if (revoke === 'identity') w.ledger.noteMachineIdentity(w.login.id, { quotaOwner: 'another' });
        if (revoke === 'slot') w.ledger.setTierDispatchSlots('standard', { p1: [], p2: [], off: [w.login.id] });
        if (revoke === 'effort') w.catalog[1] = { id: choice.model, efforts: ['low'] };
      };
      await w.dispatcher.tick();
      assert.equal(w.remote.called('upload'), 1);
      assert.equal(w.remote.called('start.sh'), 0);
      assert.equal(w.ledger.listRuns(task.id)[0]?.state, 'ended');
    });
  }
}

test('lost launch reply verifies only the original run without a second start', async t => {
  const w = world(t);
  const task = w.queue('explicit');
  w.remote.startReplyLost = true;
  await w.dispatcher.tick();
  const [run] = w.ledger.listRuns(task.id);
  assert.equal(run?.state, 'launching');
  w.remote.reachable = false;
  await w.runner.recover();
  await w.dispatcher.tick();
  assert.equal(w.ledger.listRuns(task.id).length, 1);
  w.remote.reachable = true;
  await w.runner.recover();
  assert.equal(w.ledger.getRun(run.id).state, 'running');
  assert.equal(w.remote.called('start.sh'), 1);
});
