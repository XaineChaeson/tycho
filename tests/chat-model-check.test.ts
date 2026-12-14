// A stale catalog must never turn a recheck into a selection, a send or a probe of another target.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chatChoiceHttp } from '../service/chat-choice-http.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { fixture, USER, claudeTier } from './helpers.ts';

const selection = { executor: 'claude', model: 'sample', effort: 'high' };
const list = [{ id: 'sample', efforts: ['high'] }];
const old = '2000-01-01T00:00:00Z';
const now = () => new Date().toISOString();

function scenario(t: TestContext, remote = false, managed = false) {
  const { ledger, projectId: p } = fixture(t, {}, false);
  const machine = remote ? 'remote-private' : 'local-private';
  const tiers = { standard: claudeTier('private-default') };
  ledger.joinMachine({ id: machine, nodeId: machine, host: machine, platform: 'linux', tokenHash: 'fake',
    ephemeral: false, source: null, local: !remote }, USER);
  ledger.putMachineLogin({ machine, executor: 'claude', tiers }, USER);
  if (managed) ledger.putAccount({ id: 'stored', name: 'stored', executor: 'claude', tiers }, USER, 'ref');
  const id = managed ? 'stored' : ledger.getMachineLogin(machine, 'claude')!.id;
  ledger.setProjectLogins(p, [id], USER);
  ledger.setProjectRouter(p, id, 'standard', USER);
  const lead = remote ? ledger.createLead(p, { name: '测试', charter: '整理', placement_mode: 'machine',
    placement_machines: [machine] }, USER).id : null;
  const topic = ledger.ensureSegment(p, lead).id;
  ledger.setRouterModel(p, lead, selection, USER);
  const url = new URL('http://localhost/' + (lead ? '?lead=' + lead : ''));
  const facts = { online: true, report: null as NodeExecutorReport | null, beforeReply: (): void | Promise<void> => {} };
  const fresh = (): NodeExecutorReport => ({ at: now(), executors: [
    { executor: 'claude', installed: true, logged_in: true, version: '9.9.9', models: { list } },
  ] });
  const probes: string[] = [];
  const api = chatChoiceHttp({
    ledger, session: { kick() { assert.fail('unexpected kick'); } },
    logins: { get: key => ledger.getAccount(key) ?? ledger.getMachineLoginById(key),
      list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins()] },
    nodes: { connected: () => facts.online, supportsLeadTurns: () => true,
      reportedExecutors: key => key === machine ? facts.report : null },
    runner: { async checkMachine(m) {
      probes.push(m.id);
      facts.report = fresh();
      await facts.beforeReply();
      return { machine_id: m.id, host: m.host, reachable: true };
    } },
    models: { async refresh(login) {
      probes.push(login.id);
      ledger.noteModels(login.id, list, now());
      return { ok: true, models: list, added: [], gone: [] };
    } },
  }, USER.actor, () => {});
  const read = () => api.project(p, url);
  const check = (key?: string, current = topic) => api.check(p, url, { topic: current, key });
  return { ledger, p, lead, machine, id, read, check, facts, fresh, probes };
}

for (const remote of [false, true]) test('checks only the authorized ' + (remote ? 'lead node' : 'host'), async t => {
  const { ledger, p, lead, machine, read, check, facts, fresh, probes } = scenario(t, remote);
  assert.match(read().problem!, /尚未收到/);
  facts.report = { ...fresh(), at: old };
  const before = read();
  assert.match(before.problem!, /过期/);
  assert.deepEqual(before.groups, []);
  assert.equal(before.check?.kind, 'machine');
  assert.deepEqual(probes, []);
  const after = await check(before.check?.key);
  assert.deepEqual(probes, [machine]);
  assert.deepEqual(after.groups?.[0]?.models, list);
  assert.deepEqual(ledger.routerModel(p, lead), selection);
  assert.equal(after.check, undefined);
  facts.online = false;
  assert.match(read().problem!, /离线/);
  assert.equal(read().check, undefined);
  assert.deepEqual(read().groups, []);
  facts.online = true;
  assert.deepEqual(read().groups?.[0]?.models, list);
});

test('grant changes before or during a check cannot expose a login or its stale catalog', async t => {
  const { ledger, p, id, read, check, facts, probes } = scenario(t);
  const key = read().check?.key;
  ledger.setProjectLogins(p, [], USER);
  await assert.rejects(check(key));
  assert.deepEqual(probes, []);
  ledger.setProjectLogins(p, [id], USER);
  facts.beforeReply = () => ledger.setProjectLogins(p, [], USER);
  const result = await check(read().check?.key);
  assert.equal(result.check, undefined);
  assert.match(result.problem!, /授权/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(result.groups, []);
});

test('a managed catalog refresh never tests another machine or changes the topic', async t => {
  const { ledger, p, id, read, check, facts, fresh, probes } = scenario(t, false, true);
  facts.report = fresh();
  ledger.noteModels(id, list, old);
  assert.equal(read().check?.kind, 'catalog');
  assert.deepEqual((await check(read().check?.key)).groups?.[0]?.models, list);
  assert.deepEqual(probes, [id]);
  ledger.noteModels(id, list, old);
  const key = read().check?.key;
  ledger.newTopic(p, USER);
  await assert.rejects(check(key));
  assert.deepEqual(probes, [id]);
});

test('absent, negative and unreadable executor evidence are distinct and scoped', t => {
  const { read, facts, fresh, ledger, p } = scenario(t);
  facts.report = { at: now(), executors: [] };
  assert.match(read().problem!, /未报告/);
  facts.report = fresh();
  const status = facts.report.executors[0]!;
  status.installed = false;
  assert.match(read().problem!, /未检测到/);
  assert.equal(read().check, undefined);
  status.installed = true;
  status.version = null;
  assert.match(read().problem!, /版本/);
  status.version = '9.9.9';
  status.logged_in = null;
  assert.match(read().problem!, /登录状态/);
  status.logged_in = false;
  assert.match(read().problem!, /未登录/);
  ledger.setProjectMachines(p, [], USER);
  assert.equal(read().check, undefined);
});

test('checking does not touch queued inputs, linked history, defaults or the next frozen choice', async t => {
  const { ledger, p, read, check, facts, fresh, machine, probes } = scenario(t);
  ledger.setWhitelist({ console: ['console'] }, USER);
  const send = (text: string) => ledger.receiveMessage({ projectId: p, channel: 'console', actor: 'console', text, externalId: text });
  const first = ledger.currentSegment(p)!.id;
  const previous = send('历史');
  ledger.takeNextTurn(p);
  ledger.finishMessage(previous.id, 'processed');
  const current = ledger.newTopic(p, USER).id;
  ledger.linkTopic(p, null, current, first, true, USER);
  const queued = send('默认输入');
  ledger.setRouterModel(p, null, selection, USER);
  facts.report = { ...fresh(), at: old };
  const before = ledger.getMessage(queued.id);
  assert.equal(ledger.turnModel(p, null), null);
  const view = read();
  const result = await check(view.check!.key, current);
  assert.deepEqual(result.selection, selection);
  assert.deepEqual(probes, [machine]);
  assert.deepEqual(ledger.getMessage(queued.id), before);
  assert.deepEqual(ledger.topicSources(current), [current, first]);
  assert.equal(ledger.countMessages({ segmentId: current }), 2);
  assert.equal(ledger.takeNextTurn(p)?.message.id, queued.id);
  assert.equal(ledger.turnModel(p, null), null);
  ledger.finishMessage(queued.id, 'processed');
  const next = send('手选输入');
  assert.equal(ledger.takeNextTurn(p)?.message.id, next.id);
  assert.deepEqual(ledger.turnModel(p, null), selection);
  assert.equal(ledger.countMessages({ segmentId: current }), 3);
});

test('no target, executor version, failed probes and restricted machines do not invent options', async t => {
  const { read, check, facts, fresh, ledger, p, probes } = scenario(t, false, true);
  facts.report = fresh();
  facts.report.executors[0]!.unusable = 'private path';
  assert.equal(read().issue, 'chat.issue.upgrade');
  assert.equal(read().check, undefined);
  facts.report = null;
  facts.beforeReply = () => { facts.report = { ...fresh(), at: old }; };
  const stillOld = await check(read().check!.key);
  assert.equal(stillOld.issue, 'chat.issue.stale');
  assert.deepEqual(stillOld.groups, []);
  ledger.joinMachine({ id: 'other', host: 'other', nodeId: 'other', platform: 'linux', source: null, ephemeral: false, tokenHash: 'second' }, USER);
  ledger.setProjectMachines(p, [ledger.getMachine('other')!.uid], USER);
  assert.equal(read().issue, 'chat.issue.scope');
  assert.equal(read().check, undefined);
  ledger.setProjectPlacement(p, { placement_mode: 'machine', placement_machines: ['removed'] }, USER);
  assert.equal(read().issue, 'chat.issue.target');
  assert.equal(probes.length, 1);
});

test('a default stays unset when two readers share a probe or the node refuses', async t => {
  const { read, check, facts, ledger, p, probes, machine, fresh } = scenario(t);
  ledger.setRouterModel(p, null, null, USER);
  const key = read().check!.key;
  const gate = Promise.withResolvers<void>();
  facts.beforeReply = async () => {
    facts.report = null;
    await gate.promise;
    facts.report = fresh();
  };
  const both = [check(key), check(key)];
  assert.deepEqual(probes, [machine]);
  gate.resolve();
  for (const result of await Promise.all(both)) {
    assert.equal(result.selection, null);
    assert.deepEqual(result.groups?.[0]?.models, list);
  }
  facts.report = null;
  facts.beforeReply = () => { throw new Error('private detail'); };
  await assert.rejects(check(key), /未能取得/);
  assert.equal(ledger.routerModel(p, null), null);
  assert.deepEqual(probes, [machine, machine]);
});
