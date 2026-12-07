// Guards the owner-only read against disappearing at the gateway, accepting a tool token,
// inventing a placement, or writing a Run.
import './guard.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { signIn, stage, until } from './stage.ts';
import { freePort, USER } from './helpers.ts';

test('dispatch diagnostics uses Console auth and separates prediction from registered runs', async t => {
  const service = await stage(t).start();
  const client = await signIn(service);
  const projectId = service.ledger.createProject({ name: '测试', loginMode: 'all' }, USER);
  const task = service.ledger.createTask({ projectId, title: '测试', goal: '测试' }, USER);
  const path = '/api/tasks/' + task.id + '/dispatch-diagnostics';
  for (const headers of [{}, { Authorization: 'Bearer tool-token' }] as Record<string, string>[]) {
    assert.equal((await fetch(client.base + path, { headers })).status, 401);
  }
  assert.equal((await client.get('/api/tasks/missing/dispatch-diagnostics')).status, 404);
  const response = await client.get(path);
  assert.equal(response.status, 200);
  const view = await response.json() as ReturnType<ReturnType<typeof import('../service/dispatcher.ts').createDispatcher>['diagnostics']>;
  assert.ok(Number.isFinite(Date.parse(view.as_of)));
  assert.equal(view.revision, task.revision);
  assert.equal(view.tier, task.tier);
  assert.ok(Array.isArray(view.candidates));
  assert.deepEqual(view.registered_runs, []);
  assert.equal(view.prediction, null);
  assert.deepEqual(service.ledger.listRunsMeta(task.id), []);
  service.ledger.queueTask(task.id, USER);
  const run = await until(() => service.ledger.listRunsMeta(task.id)[0], '已登记轮次');
  const after = await (await client.get(path)).json() as typeof view;
  assert.equal(after.registered_runs[0]?.login_id, run.login_id);
  assert.equal(after.registered_runs[0]?.id, run.id);
  assert.equal(after.prediction, null);
});

test('dispatch diagnostics requires an outside session at the gateway and resolves the task there', async t => {
  const port = await freePort();
  const service = await stage(t).start(
    { ssh: [process.execPath, join(import.meta.dirname, 'fake-ssh.mjs')] },
    { settings: { 'gateway.ssh': 'deploy@door.example', 'gateway.localPort': port, 'http.publicUrl': 'https://tycho.example' } },
  );
  await until(() => service.gateway.status().state === 'connected', '门牌连上');

  const projectId = service.ledger.createProject({ name: '试跑', loginMode: 'all' }, USER);
  const task = service.ledger.createTask({ projectId, title: '测试', goal: '测试' }, USER);
  const cookie = service.auth.login(service.auth.createLink().credential, true)!.split(';')[0]!;
  const url = (id: string) => `http://127.0.0.1:${port}/api/tasks/${id}/dispatch-diagnostics`;
  assert.equal((await fetch(url(task.id))).status, 401);
  assert.equal((await fetch(url('missing'), { headers: { Cookie: cookie } })).status, 404);
  const found = await fetch(url(task.id), { headers: { Cookie: cookie } });
  assert.equal(found.status, 200);
  assert.equal((await found.json() as { revision: number }).revision, task.revision);
});
