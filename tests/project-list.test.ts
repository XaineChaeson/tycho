// Catch per-project inventory scans, grants leaking across rows or requests, and
// machine restrictions accidentally shrinking the configured dispatch pool.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { holdMachine, testMachine, USER } from './helpers.ts';

type Project = Record<string, unknown> & {
  id: string;
  pool: string[];
  router_candidates: { id: string; name: string; subscription?: boolean }[];
  router: { account_name: string | null };
  effective_runtime: { tool_count: number };
};
const list = async (response: Response) => {
  assert.equal(response.status, 200);
  return (await response.json() as { projects: Project[] }).projects;
};

test('a full project list reads the fleet once, a sidebar reads none', async t => {
  const { f: { ledger }, get } = await consoleApp(t);
  for (let i = 1; i < 100; i++) ledger.createProject({ name: '项目' + i }, USER);
  const machines = t.mock.method(ledger, 'listMachines');
  const states = t.mock.method(ledger, 'loginStates');
  const approvals = t.mock.method(ledger, 'listApprovalCards');
  const sidebar = await list(await get('/api/projects?view=sidebar'));
  assert.equal(machines.mock.callCount(), 0);
  assert.equal(states.mock.callCount(), 0);
  const full = await list(await get('/api/projects'));
  assert.equal(full.length, 100);
  assert.equal(machines.mock.callCount(), 1);
  assert.equal(states.mock.callCount(), 1);
  assert.equal(approvals.mock.callCount(), 2);
  for (const [index, row] of sidebar.entries()) {
    for (const [key, value] of Object.entries(row)) assert.deepEqual(full[index][key], value, key);
  }
});

test('subscription names, candidates and dispatch order follow each project on every read', async t => {
  const { f: { ledger, projectId: a }, get, tools, settings } = await consoleApp(t);
  holdMachine(ledger, testMachine('h2'));
  const login = ledger.getMachineLogin('h1', 'claude')!;
  const b = ledger.createProject({ name: '乙', logins: ['t1'] }, USER);
  const identity = { quotaOwner: 'verified', accountLabel: '测试订阅' };
  ledger.noteIdentity(login.id, identity);
  ledger.setProjectPlacement(a, { placement_mode: 'machine', placement_machines: ['h1'] }, USER);
  const read = async () => {
    const projects = await list(await get('/api/projects'));
    return [a, b].map(id => projects.find(p => p.id === id)!);
  };
  const groups = (p: Project) =>
    p.router_candidates.filter(c => c.subscription).map(c => c.id);
  const [first, other] = await read();
  const [ref] = groups(first);
  assert.ok(ref);
  assert.deepEqual(groups(other), []);
  settings.set('router.account', ref, USER);
  settings.set('router.tier', 'light', USER);
  const scans = t.mock.method(ledger, 'loginStates');
  const [allowed, blocked] = await read();
  const inherited = {account:ref, source:'global', tier:'light'};
  assert.deepEqual(allowed.router_inheritance, {router:inherited, lead:inherited});
  assert.deepEqual(blocked.router_inheritance, {router:null, lead:null});
  assert.equal(scans.mock.callCount(), 1);
  ledger.setProjectRouter(a, ref, 'standard', USER);
  assert.equal((await read())[0].router.account_name, first.router_candidates.find(c => c.id === ref)!.name);
  ledger.setProjectMachines(a, [ledger.getMachine('h2')!.uid], USER);
  const [limited] = await read();
  assert.deepEqual(groups(limited), []);
  assert.equal(limited.router.account_name, null);
  assert.ok(limited.pool.includes(login.id));
  assert.deepEqual(limited.effective_dispatch_order, ledger.effectiveProjectDispatchOrder(a));
  ledger.setProjectMachines(a, [], USER);
  ledger.setProjectLogins(a, ['t1'], USER);
  ledger.setProjectLogins(b, [login.id], USER);
  const [revoked, granted] = await read();
  assert.deepEqual(groups(revoked), []);
  assert.deepEqual(revoked.pool, ['t1']);
  assert.deepEqual(groups(granted), [ref]);
  ledger.noteIdentity(login.id, { quotaOwner: null, accountLabel: identity.accountLabel });
  assert.deepEqual(groups((await read())[1]), []);
  ledger.deleteMachine('h1', USER, { confirmed: true });
  const [after] = await read();
  assert.ok(!after.router_candidates.some(c => c.id === login.id));
  assert.equal(after.effective_runtime.tool_count, tools.namesFor({ projectId: a, leadId: null }).length);
});

test('organization replies read the updated list once, after committing the change', async t => {
  const { f: { ledger, projectId }, send, get } = await consoleApp(t);
  const other = ledger.createProject({ name: '乙' }, USER);
  const machines = t.mock.method(ledger, 'listMachines');
  for (const [method, path, body] of [
    ['PUT', 'sidebar-groups', { create: '研发' }],
    ['POST', 'reorder', { project_ids: [projectId, other], move: { id: projectId, category: '研发' } }],
    ['POST', 'categories/rename', { from: '研发', to: '工程' }],
  ] as const) {
    machines.mock.resetCalls();
    const projects = await list(await send(method, '/api/projects/' + path, body));
    assert.equal(machines.mock.callCount(), 1, path);
    assert.deepEqual(projects, await list(await get('/api/projects')));
  }
});
