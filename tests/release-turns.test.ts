// Prevent a busy project from delaying a release, or a restart from replaying accepted input.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drain, serviceState } from '../cli/service-client.ts';
import { stage, until } from './stage.ts';

test('默认升级交接不等长回合，原话题保留已提交操作和待核实输入', async t => {
  const s = stage(t);
  const old = await s.start();
  await s.greet(old);
  const id = s.say(old, '长回合');
  await until(() => s.turnsSeen().includes('长回合'), '负责人已接收');
  const input = old.ledger.getMessage(id);
  const projectId = s.project(old);
  const task = old.ledger.createTask({ projectId, title: '切换时已写入', goal: '保留' }, { actor: 'router', messageId: id });
  const state = await serviceState(s.dataDir);
  assert.equal(state.state, 'running');
  assert.equal(old.settings.get('release.drainTimeoutMs'), 0);
  assert.deepEqual(await drain(state), { drained: false, waitedMs: 0 });
  assert.equal(old.ledger.getMessage(id).state, 'processing');
  await s.stop(old);
  const next = await s.start();
  assert.equal(next.ledger.getMessage(id).state, 'unverified');
  assert.ok(input.segment_id);
  assert.equal(next.ledger.currentSegment(projectId)?.id, input.segment_id);
  assert.equal(next.ledger.getTask(task.id).title, task.title);
  const follow = s.say(next, '接着核对');
  await until(() => next.ledger.getMessage(follow).state === 'processed', '原话题继续');
  assert.equal(next.ledger.getMessage(follow).segment_id, input.segment_id);
  assert.equal(s.turnsSeen().filter(text => text === '长回合').length, 1);
});

test('显式收尾预算只等请求时的本机回合，不扩展到下一条消息', async t => {
  const s = stage(t);
  const host = await s.start({}, { settings: { 'release.drainTimeoutMs': 30_000 } });
  await s.greet(host);
  const original = s.project(host);
  const id = s.say(host, '长回合');
  await until(() => s.turnsSeen().includes('长回合'), '回合已开始');
  const state = await serviceState(s.dataDir);
  assert.equal(state.state, 'running');
  const snapshot = host.session.localTurnEnds;
  const captured = Promise.withResolvers<number>();
  t.mock.method(host.session, 'localTurnEnds', () => {
    const turns = snapshot();
    captured.resolve(turns.length);
    return turns;
  });
  const request = drain(state);
  assert.equal(await captured.promise, 1);
  const projectId = host.ledger.createProject({ name: '新消息', loginMode: 'all' }, { actor: 'test' });
  const later = host.ledger.receiveMessage({ projectId, text: '后来的长回合', externalId: 'later', actor: 'console', channel: 'console' });
  host.session.kick();
  await until(() => host.session.status().turns.includes(later.id), '另一项目正在处理');
  host.session.interrupt(original);
  assert.equal((await request).drained, true);
  assert.equal(host.ledger.getMessage(id).state, 'unverified');
  assert.equal(host.settings.get('release.drainTimeoutMs'), 30_000);
  assert.equal(host.ledger.getMessage(later.id).state, 'processing');
});
