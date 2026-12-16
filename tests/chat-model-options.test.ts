// A role must not silently drop an inherited effort or borrow another node's capabilities.
import './guard.ts';
import './loopback-net-guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registeredAdapter, ADAPTERS } from '../adapters/access.ts';
import type { RouterModelView } from '../shared/router-model.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, testCredentialRef, USER, writeTokenFile } from './helpers.ts';

test('one HTTP catalog and validation contract for a managed login on Host, remote lead and Worker', async t => {
  const executor = 'codex';
  const model = 'sample';
  const at = new Date().toISOString();
  const status = { executor, installed: true, logged_in: null, version: '9.9.9', credential: { adopted: true },
    models: { list: [{ id: model, efforts: ['high'] }] } };
  const f = fixture(t, { workerReport: () => ({ ...status, asked_at: at }) }, false);
  const { ledger, projectId } = f;
  for (const id of ['here', 'there']) ledger.joinMachine({
    id, nodeId: id, host: id, local: id === 'here', platform: 'linux', source: null, ephemeral: false, tokenHash: id,
  }, USER);
  const text = ADAPTERS[executor]!.tierForm!.render({ model, provider: '', effort: 'low' }, '');
  const id = 'shared';
  ledger.putAccount({ id, name: id, executor, tiers: { standard: { kind: 'content', text } } }, USER, testCredentialRef(id));
  writeTokenFile(f.dir, id, 'fixture');
  ledger.noteModels(id, [{ id: model, efforts: ['low', 'high'] }], at);
  ledger.setProjectLogins(projectId, [id], USER);
  ledger.setProjectRouter(projectId, id, 'standard', USER);
  const lead = ledger.createLead(projectId, { name: '资料', charter: '整理', placement_mode: 'machine',
    placement_machines: ['there'] }, USER);
  const task = ledger.createTask({ projectId, title: '任务', goal: '核对', machineId: 'there' }, USER);
  ledger.queueTask(task.id, USER);
  let reportedAt = at;
  const nodes = { connected: () => true, supportsLeadTurns: () => true, reportedExecutors: () => ({ at: reportedAt, executors: [status] }) } as unknown as NonNullable<Parameters<typeof consoleApp>[1]>['nodes'];
  const app = await consoleApp(t, { f, nodes, executors: ADAPTERS });
  const url = '/api/projects/' + projectId + '/chat-model';
  const paths = [url, url + '?lead=' + lead.id, '/api/tasks/' + task.id + '/chat-model'];
  const view = async (path: string) => (await (await app.get(path)).json()) as RouterModelView;
  for (const path of paths) {
    const initial = await view(path);
    assert.deepEqual(initial.groups, [{ executor, models: [{ id: model, efforts: ['high'], requiresEffort: true }] }], path);
    const save = (effort?: string) => app.send('PUT', path, {
      selection: { executor, model, effort }, topic: initial.topic, expected_model_version: 0,
    });
    assert.equal((await save()).status, 400);
    assert.equal((await save('low')).status, 400);
    assert.equal((await view(path)).model_selection_version, 0);
    assert.equal((await save('high')).status, 200);
    assert.equal((await view(path)).requested.effort, 'high');
  }
  reportedAt = '2000-01-01T00:00:00Z';
  for (const path of paths) assert.equal((await view(path)).issue, 'chat.issue.stale');
  reportedAt = at;
  status.models.list[0]!.efforts = ['low'];
  for (const path of paths) {
    const changed = await view(path);
    assert.ok(changed.problem);
    assert.equal(changed.selection?.effort, 'high');
    assert.deepEqual(changed.groups?.[0]?.models[0]?.efforts, ['low']);
  }
  ledger.setProjectLogins(projectId, [], USER);
  for (const path of paths) assert.deepEqual((await view(path)).groups, []);
});

test('standalone Host needs a real command and verified catalog per grant, never a remote report', async t => {
  const executor = 'codex';
  let installed = true;
  t.mock.method(registeredAdapter(executor)!.lead!, 'locateCommand', () => {
    return [installed ? process.execPath : process.execPath + '.missing-host-cli'];
  });
  const f = fixture(t, {}, false);
  const { ledger, projectId } = f;
  ledger.joinMachine({ id: 'peer', nodeId: 'peer', host: 'peer', platform: 'linux', tokenHash: 'peer',
    source: null, ephemeral: false }, USER);
  const model = 'shared-model';
  const at = new Date().toISOString();
  const text = ADAPTERS[executor]!.tierForm!.render({ model, provider: '', effort: '' }, '');
  for (const id of ['first', 'second']) {
    ledger.putAccount({ id, name: id, executor, tiers: { standard: { kind: 'content', text } } }, USER, testCredentialRef(id));
    writeTokenFile(f.dir, id, 'fixture');
    ledger.noteModels(id, [{ id: model, efforts: [id === 'first' ? 'low' : 'high'] }], at, id === 'first');
  }
  ledger.setProjectLogins(projectId, ['first', 'second'], USER);
  ledger.writeTunable('router.account', { from: '', to: 'first', override: true }, USER);
  ledger.writeTunable('router.tier', { from: '', to: 'standard', override: true }, USER);
  const nodes = { connected: () => false, reportedExecutors: () => assert.fail('must not borrow a peer report') } as unknown as NonNullable<Parameters<typeof consoleApp>[1]>['nodes'];
  const app = await consoleApp(t, { f, nodes, executors: ADAPTERS });
  const path = '/api/projects/' + projectId + '/chat-model';
  const get = async () => (await (await app.get(path)).json()) as RouterModelView;
  const save = (effort: string) => app.send('PUT', path, {
    topic: null, expected_model_version: 0, selection: { executor, model, effort },
  });
  assert.deepEqual((await get()).groups, [{ executor, models: [{ id: model, efforts: ['low'] }] }]);
  assert.equal((await save('high')).status, 400);
  ledger.noteModels('second', [{ id: model, efforts: ['high'] }], at);
  assert.deepEqual((await get()).groups?.[0]?.models[0]?.efforts?.sort(), ['high', 'low']);
  installed = false;
  assert.equal((await get()).issue, 'chat.issue.host');
  assert.deepEqual((await get()).groups, []);
  installed = true;
  ledger.setProjectMachines(projectId, [ledger.getMachine('peer')!.uid], USER);
  assert.equal((await get()).issue, 'chat.issue.scope');
  ledger.setProjectMachines(projectId, [], USER);
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ['peer'] }, USER);
  assert.equal((await get()).issue, 'chat.issue.offline');
  assert.equal((await save('high')).status, 400);
  ledger.setProjectPlacement(projectId, { placement_mode: 'host' }, USER);
  assert.equal((await save('high')).status, 200);
  assert.equal((await get()).version, undefined);
  assert.equal(ledger.getProject(projectId).router_account, null);
  ledger.putAccount({ ...ledger.getAccount('second')! }, USER, 'replacement');
  assert.ok((await get()).problem);
  assert.deepEqual((await get()).groups?.[0]?.models[0]?.efforts, ['low']);
});
