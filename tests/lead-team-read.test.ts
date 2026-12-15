// Guards against computing live loads for routing or grants, reusing revoked grants,
// and leaking storage columns into the team's public response.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Db } from '../service/db.ts';
import { routerScopeChoice, routerTargetReader } from '../service/router-target-reader.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, memoryLogins, USER } from './helpers.ts';

test('one load per visible lead and root, even when resolving remote routing and tool access', async t => {
  const { f, get } = await consoleApp(t);
  const { projectId, ledger } = f;
  const route = '/api/projects/' + projectId + '/leads';
  for (const name of ['前端', '值班', '归档']) {
    const lead = ledger.createLead(projectId, {
      name, placement_mode: 'machine', placement_machines: [f.login.machine.id],
    }, USER);
    if (name === '归档') ledger.retireLead(lead.id, {}, USER);
    if (name === '值班') f.force("UPDATE project_lead SET state = 'dormant' WHERE id = ?", lead.id);
  }
  f.force("ALTER TABLE project_lead ADD COLUMN private_note TEXT DEFAULT 'private-value'");
  const all = t.mock.method(Db.prototype, 'all');
  const one = t.mock.method(Db.prototype, 'get');
  for (const count of [2, 3]) {
    all.mock.resetCalls();
    one.mock.resetCalls();
    const response = await get(route + (count === 3 ? '?include_retired=1' : ''));
    assert.equal(response.status, 200);
    const body = await response.json() as { leads: { state: string }[] };
    assert.deepEqual(body.leads.map(l => l.state), ['active', 'dormant', 'retired'].slice(0, count));
    assert.doesNotMatch(JSON.stringify(body), /private_note|private-value|grants_override_json|placement_machines_json|wiki_prefixes_json/);
    const queries = [...all.mock.calls, ...one.mock.calls].map(call => call.arguments[0]);
    for (const query of [/SELECT state, COUNT\(\*\) AS n FROM task/, /SELECT title FROM task/,
      /SELECT COUNT\(\*\) AS n FROM approval a LEFT JOIN task t ON t.id = a.task_id/, /SELECT COUNT\(\*\) AS n FROM message WHERE project_id/]) {
      assert.equal(queries.filter(sql => query.test(sql.replace(/\s+/g, ' '))).length, count + 1, query.source);
    }
  }
});

test('tool visibility and the final response read grants independently across a concurrent revocation', async t => {
  const { f, get, tools } = await consoleApp(t);
  const { ledger, projectId } = f;
  const lead = ledger.createLead(projectId, { name: '接手', grants_override: ['accept'] }, USER);
  const other = ledger.createProject({ name: '其他项目' }, USER);
  ledger.setProjectGrants(other, ['integrate'], USER);
  assert.deepEqual(ledger.effectiveProjectGrants(other, lead.id), ['integrate']);
  assert.deepEqual(ledger.effectiveProjectGrants(other, 'missing'), ['integrate']);
  const names = tools.namesFor;
  t.mock.method(tools, 'namesFor', (...args: Parameters<typeof names>) => {
    const visible = names(...args);
    f.force("UPDATE project_lead SET grants_override_json = '[]' WHERE id = ?", lead.id);
    return visible;
  });
  const response = await get('/api/projects/' + projectId + '/leads');
  assert.equal(response.status, 200);
  const { leads } = await response.json() as { leads: { grants_override: string[]; effective_grants: string[] }[] };
  assert.deepEqual(leads[0]!.grants_override, ['accept']);
  assert.deepEqual(leads[0]!.effective_grants, []);
  f.force("UPDATE project_lead SET grants_override_json = 'broken' WHERE id = ?", lead.id);
  assert.deepEqual(ledger.effectiveProjectGrants(projectId, lead.id), []);
  f.force('UPDATE project_lead SET grants_override_json = NULL WHERE id = ?', lead.id);
  ledger.setProjectGrants(projectId, ['accept'], USER);
  assert.deepEqual(ledger.effectiveProjectGrants(projectId, lead.id), ['accept']);
  ledger.setProjectGrants(projectId, [], USER);
  assert.deepEqual(ledger.effectiveProjectGrants(projectId, lead.id), []);
});

test('projectless lead decisions and legacy task attribution stay separate from the project root', t => {
  const f = fixture(t);
  const { projectId, ledger } = f;
  const { id } = ledger.createLead(projectId, { name: '值班' }, USER);
  const task = f.newTask();
  f.force('UPDATE task SET lead_id = ? WHERE id = ?', id, task.id);
  f.force(`INSERT INTO approval (id, created_at, questions_json, state, project_id, lead_id, task_id)
    VALUES ('direct', ?, '[]', 'open', NULL, ?, NULL),
           ('legacy', ?, '[]', 'open', NULL, NULL, ?),
           ('root', ?, '[]', 'open', ?, NULL, NULL)`,
    task.created_at, id, task.created_at, task.id, task.created_at, projectId);
  assert.equal(ledger.getLead(id).open_decisions, 2);
  assert.equal(ledger.rootLoadSummary(projectId).open_decisions, 1);
});

test('remote routing reads the latest source after choosing a machine and keeps explicit empty bindings', t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const machine = ledger.getMachine(f.login.machine.id)!;
  const lead = ledger.createLead(projectId, {
    name: '值班', placement_mode: 'machine', placement_machines: [machine.id], default_source_id: 'first',
  }, USER);
  f.force("UPDATE project SET router_account = 'inherited' WHERE id = ?", projectId);
  assert.equal(routerScopeChoice(ledger, projectId, lead.id).source, 'project');
  f.force("UPDATE project_lead SET router_account = '' WHERE id = ?", lead.id);
  const choice = routerScopeChoice(ledger, projectId, lead.id);
  assert.deepEqual(choice, { account: '', tier: '', source: 'lead' });
  t.mock.method(ledger, 'projectSources', () => {
    f.force("UPDATE project_lead SET default_source_id = 'second' WHERE id = ?", lead.id);
    return ['first', 'second'].map(id => ({ id, kind: 'folder' as const, machine_uid: machine.uid, path: '/' + id }));
  });
  const target = routerTargetReader(ledger, memoryLogins({}), {
    connected: () => true,
    supportsLeadTurns: () => true,
  });
  assert.equal(target(projectId, lead.id, choice).cwd.path, '/second');
});

test('saving project grants notifies team readers of inherited revocation only after commit', async t => {
  const { f, get, send, stream } = await consoleApp(t);
  const { projectId, ledger } = f;
  ledger.setProjectGrants(projectId, ['accept'], USER);
  ledger.createLead(projectId, { name: '继承' }, USER);
  ledger.createLead(projectId, { name: '独立', grants_override: ['release'] }, USER);
  const path = '/api/projects/' + projectId;
  const read = async () => {
    const { leads } = await (await get(path + '/leads')).json() as { leads: { name: string; effective_grants: string[] }[] };
    return Object.fromEntries(leads.map(lead => [lead.name, lead.effective_grants]));
  };
  assert.deepEqual(await read(), { 继承: ['accept'], 独立: ['release'] });
  const publish = t.mock.method(stream, 'publish');
  assert.equal((await send('PUT', path, { grants: ['missing'] })).ok, false);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal((await send('PUT', path, { grants: [] })).status, 200);
  assert.deepEqual(publish.mock.calls.map(call => call.arguments), [['changed', {
    domains: ['projects', 'tasks', 'state', 'leads'], domain: 'projects,tasks,state,leads',
  }]]);
  assert.deepEqual(await read(), { 继承: [], 独立: ['release'] });
});

test('v1.7.0 project login grant revocation stays live on /leads without caching findLeadRouting or routing target', async t => {
  const { f, get } = await consoleApp(t);
  const { ledger, projectId } = f;
  ledger.setProjectLogins(projectId, [f.login.login.id], USER);
  const lead = ledger.createLead(projectId, {
    name: '分管授权',
    placement_mode: 'machine',
    placement_machines: [f.login.machine.id],
    router_account: f.login.login.id,
    router_tier: 'standard',
  }, USER);
  const before = await get(`/api/projects/${projectId}/leads`);
  assert.equal(before.status, 200);
  const beforeBody = await before.json() as { leads: { id: string; model_view?: { problem?: string | null } }[] };
  assert.notEqual(beforeBody.leads.find(l => l.id === lead.id)?.model_view?.problem, '该项目不允许使用此账号');

  // Revoke the project's login grant; the very next /leads read must observe the denial immediately.
  ledger.setProjectLogins(projectId, [], USER);
  const after = await get(`/api/projects/${projectId}/leads`);
  assert.equal(after.status, 200);
  const afterBody = await after.json() as { leads: { id: string; model_view?: { problem?: string | null } }[] };
  assert.ok(
    afterBody.leads.find(l => l.id === lead.id)?.model_view?.problem,
    'revoking project login grant must surface immediately on /leads',
  );
  assert.notEqual(
    afterBody.leads.find(l => l.id === lead.id)?.model_view?.problem,
    beforeBody.leads.find(l => l.id === lead.id)?.model_view?.problem,
  );
});
