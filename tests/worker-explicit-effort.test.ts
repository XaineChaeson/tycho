// A model with an unusable inherited effort must be discoverable before the first
// save. Each advertised choice must survive a whole grant, never a splice of two.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createRunner } from '../runner/runner.ts';
import { chatChoiceHttp } from '../service/chat-choice-http.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { createTaskViews } from '../service/http-task-views.ts';
import { restingUntil } from '../service/ledger.ts';
import { inForce } from '../service/settings.ts';
import { fakeRemote } from './fake-remote.ts';
import { DISPATCH_TUNED, fixture, RUNNER_TUNED, tuned, USER } from './helpers.ts';

const model = 'sample';
const executor = 'codex';
const pick = { executor, model };
const high = { ...pick, effort: 'high' };
const form = ADAPTERS[executor]!.tierForm!;
const required = [{ executor, models: [{ id: model, efforts: ['high'], requiresEffort: true }] }];

function scenario(t: TestContext, second?: 'low' | 'medium', reverse = false) {
  const status = {
    executor, installed: true, logged_in: true, version: '9.9.9', asked_at: new Date().toISOString(),
    credential: { adopted: true }, models: { list: [{ id: model, efforts: ['medium', 'high'] }] },
  };
  const reported = () => status;
  const { ledger, projectId } = fixture(t, { workerReport: reported });
  const accounts = second ? ['one', 'two'] : ['one'];
  for (const id of accounts) {
    const text = form.render({ model, provider: '', effort: 'low' }, '');
    ledger.putAccount({ id, name: id, executor, tiers: { standard: { kind: 'content', text } } }, USER, 'ref-' + id);
    ledger.noteModels(id, [{ id: model, efforts: ['low', id === 'one' ? 'high' : 'medium'] }], status.asked_at);
  }
  ledger.setTierDispatchSlots('standard', { p1: accounts, p2: [], off: [] });
  const route = [{ account: 'one', model, effort: 'low' }, { account: 'one', model }];
  if (second) route.push({ account: 'two', model, effort: second });
  if (reverse) route.reverse();
  const { id } = ledger.createTask({ projectId, title: '任务', goal: '验证', route }, USER);
  ledger.queueTask(id, USER);
  const logins = { get: ledger.getAccount, list: ledger.listAccounts };
  const nodes = { connected: () => true, reportedExecutors: () => ({ at: status.asked_at, executors: [status] }) };
  const api = chatChoiceHttp({ ledger, logins, nodes, session: { kick() {} } }, USER.actor, () => {});
  const read = () => api.task(id);
  const save = (selection: unknown) => api.task(id, { selection });
  const remote = fakeRemote();
  const machines = { get: ledger.getMachine, list: ledger.listMachines };
  const logs: string[] = [];
  const log = (s: string) => { logs.push(s); };
  const runner = createRunner({
    ...RUNNER_TUNED, ledger, logins, machines, adapters: ADAPTERS, connect: remote.connect, log,
    credential: key => ({ ref: 'ref-' + key, value: 'fixture-token' }),
  });
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED, ledger, logins, machines, executors: ADAPTERS, reported, log,
    runTimeoutMs: tuned('run.timeoutMs'), runner: { ...runner, watch: async () => {} },
  });
  t.after(() => dispatcher.stop());
  return { ledger, id, logins, machines, read, save, remote, dispatcher, status, logs, projectId };
}

test('from empty selection an explicit effort saves atomically and reaches Runner and the task receipt', async t => {
  const w = scenario(t);
  assert.equal(w.read().selection, null);
  assert.deepEqual(w.read().groups, required);
  assert.throws(() => w.save(pick), /不可用/);
  assert.equal(w.read().selection, null);
  assert.equal(w.save(high).problem, null);
  assert.deepEqual(w.read().selection, high);
  assert.deepEqual(w.read().groups, required);
  assert.throws(() => w.save(pick), /不可用/);
  assert.deepEqual(w.read().selection, high);
  w.ledger.addInput(w.id, '执行一次', USER);
  assert.equal(w.save(null).selection, null);
  await w.dispatcher.tick();
  const [run] = w.ledger.listRuns(w.id);
  assert.equal(run?.state, 'running', w.logs.join('\n'));
  assert.equal(w.remote.called('start.sh'), 1);
  const snapshot = JSON.parse(run.snapshot_json);
  assert.equal(snapshot.worker_route_index, 1);
  assert.deepEqual(snapshot.worker_model, high);
  assert.equal(form.parse(snapshot.tier_value.text)?.effort, 'high');
  assert.equal(form.parse(snapshot.tier_value.text)?.model, model);
  const views = createTaskViews({
    ledger: w.ledger, logins: w.logins, machines: w.machines, session: { status: () => ({}) },
    settings: { get: key => inForce({}, key) }, restingUntil, lostGraceMs: tuned('run.lostGraceMs'), releaseView: () => null,
  });
  const page = views.taskPage(w.id) as { runs: { worker_receipt: unknown }[] };
  assert.deepEqual(page.runs[0]?.worker_receipt, { executor, requested: { model, effort: 'high' }, confirmed: {} });
});

test('a different login with only a low grant cannot lend medium, and loss of the last path never starts', async t => {
  const w = scenario(t, 'low');
  assert.deepEqual(w.read().groups, required);
  assert.throws(() => w.save({ ...pick, effort: 'medium' }), /不可用/);
  w.save(high);
  w.ledger.addInput(w.id, '保持原强度', USER);
  w.ledger.setProjectLogins(w.projectId, ['two'], USER);
  assert.deepEqual(w.read().groups, []);
  assert.deepEqual(w.read().selection, high);
  assert.ok(w.read().problem);
  assert.throws(() => w.save(high), /不可用/);
  await w.dispatcher.tick();
  assert.equal(w.remote.called('start.sh'), 0);
});

test('rendering the picker parses the original login tier once per request', t => {
  const w = scenario(t);
  const parse = t.mock.method(form, 'parse');
  const render = t.mock.method(form, 'render');
  w.read();
  // Every rendered candidate is parsed back, even if it equals the original text.
  const original = w.ledger.getAccount('one')!.tiers.standard!.text;
  const candidates = render.mock.calls.filter(c => c.arguments[1] === original);
  assert.equal(parse.mock.callCount(), candidates.length + 1);
});

for (const reverse of [false, true]) {
  test('an independent grant can supply the default without hiding explicit alternatives, reverse=' + reverse, async t => {
    const w = scenario(t, 'medium', reverse);
    const options = w.read().groups![0]!.models;
    assert.equal(options.length, 1);
    assert.equal(options[0]?.requiresEffort, undefined);
    assert.deepEqual(options[0]?.efforts?.slice().sort(), ['high', 'medium']);
    assert.equal(w.save(pick).problem, null);
    assert.equal(w.save(high).problem, null);
    w.ledger.addInput(w.id, '用高强度', USER);
    await w.dispatcher.tick();
    const [run] = w.ledger.listRuns(w.id);
    assert.equal(run?.login_id, 'one');
    assert.equal(w.remote.called('start.sh'), 1);
  });
}
