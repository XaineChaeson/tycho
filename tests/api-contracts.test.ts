// Wave 4 Runtime API Contract Suite:
// Exercises the real HTTP surface (`consoleApp`) and verifies that every core endpoint
// returns the exact canonical wire contract fields consumed by `console/src/lib/types.ts`.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATTENTION_OWNERS, MACHINE_CLASSES, MACHINE_LIFECYCLES, TASK_STATES } from '../shared/task-semantics.ts';
import { consoleApp } from './console-helpers.ts';
import { holdMachine, testMachine, USER } from './helpers.ts';

const json = async (response: Response): Promise<any> => response.json();

function assertHasFields(obj: Record<string, unknown>, fields: readonly string[], label: string): void {
  for (const field of fields) {
    assert.ok(field in obj, `${label} missing contract field "${field}"`);
  }
}

test('GET /api/state, /api/overview, /api/tasks?top=1, /api/projects, /api/approvals satisfy canonical wire contracts', async (t) => {
  const { f, get } = await consoleApp(t);
  const projectId = f.ledger.createProject({ name: 'Contract Proj' }, USER);
  const task = f.ledger.createTask({ projectId, title: 'Contract Task', goal: 'verify wire shape', roleId: 'implement' }, USER);
  f.ledger.queueTask(task.id, USER);
  f.ledger.openApproval(task.id, [{ question: 'Proceed?', options: ['Yes', 'No'] }], USER);

  const stateRes = await get('/api/state');
  assert.equal(stateRes.status, 200);
  const stateBody = await json(stateRes);
  assertHasFields(stateBody, ['dispatch', 'router', 'version', 'locale'], '/api/state');

  const overviewRes = await get('/api/overview');
  assert.equal(overviewRes.status, 200);
  const overviewBody = await json(overviewRes);
  assertHasFields(overviewBody, ['counts', 'approvals', 'moving', 'scheduled', 'recent', 'state'], '/api/overview');
  assertHasFields(overviewBody.counts, ['waiting', 'moving', 'ready', 'scheduled', 'ai_unreviewed'], '/api/overview counts');

  const tasksRes = await get('/api/tasks?top=1');
  assert.equal(tasksRes.status, 200);
  const tasksBody = await json(tasksRes);
  assert.ok(Array.isArray(tasksBody.tasks));
  const row = tasksBody.tasks.find((item: any) => item.id === task.id);
  assert.ok(row, '/api/tasks?top=1 must include created task');
  assertHasFields(row, ['id', 'title', 'state', 'project_id', 'attention_owner', 'summary'], '/api/tasks item');
  assert.ok((TASK_STATES as readonly string[]).includes(row.state), `unexpected task state "${row.state}"`);
  assert.ok((ATTENTION_OWNERS as readonly string[]).includes(row.attention_owner), `unexpected attention_owner "${row.attention_owner}"`);

  const projectsRes = await get('/api/projects');
  assert.equal(projectsRes.status, 200);
  const projectsBody = await json(projectsRes);
  const projRow = projectsBody.projects.find((p: any) => p.id === projectId);
  assert.ok(projRow);
  assertHasFields(projRow, ['id', 'name', 'moving', 'waiting'], '/api/projects item');

  const leadsRes = await get(`/api/projects/${encodeURIComponent(projectId)}/leads`);
  assert.equal(leadsRes.status, 200);
  const leadsBody = await json(leadsRes);
  assert.ok(Array.isArray(leadsBody.leads), '/api/projects/:id/leads emits leads[]');

  const triggersRes = await get(`/api/projects/${encodeURIComponent(projectId)}/triggers`);
  assert.equal(triggersRes.status, 200);
  const triggersBody = await json(triggersRes);
  assertHasFields(triggersBody, ['triggers', 'scheduled_tasks'], '/api/projects/:id/triggers');

  const approvalsRes = await get('/api/approvals');
  assert.equal(approvalsRes.status, 200);
  const approvalsBody = await json(approvalsRes);
  assert.ok(Array.isArray(approvalsBody.approvals));
  assert.ok(approvalsBody.approvals.length >= 1);
  assertHasFields(approvalsBody.approvals[0], ['id', 'state', 'project_id', 'questions'], '/api/approvals item');
});

test('GET /api/accounts, /api/machines, /api/quota, /api/usage/competence, and /api/pools CRUD share exact wire contracts', async (t) => {
  const { f, get, post, send } = await consoleApp(t);
  const machine = testMachine('contract-node');
  holdMachine(f.ledger, machine, USER);

  // POST /api/pools, PUT /api/pools/:id, and GET /api/pools must all emit identical NodePool fields.
  const createPoolRes = await post('/api/pools', {
    id: 'contract-pool',
    name: 'Contract Pool',
    trust_local_executors: ['codex'],
  });
  assert.equal(createPoolRes.status, 201);
  const createdPoolBody = await json(createPoolRes);
  const expectedPoolFields = [
    'id', 'name', 'description', 'project_ids', 'max_nodes', 'trust_local_executors',
    'tier_defaults', 'token_prefix', 'token_expires_at', 'has_token', 'created_at', 'updated_at',
    'total_nodes', 'online_nodes', 'idle_nodes', 'busy_nodes', 'queued_tasks',
  ] as const;
  assertHasFields(createdPoolBody.pool, expectedPoolFields, 'POST /api/pools pool');

  const updatePoolRes = await send('PUT', '/api/pools/contract-pool', { name: 'Contract Pool Renamed' });
  assert.equal(updatePoolRes.status, 200);
  const updatedPoolBody = await json(updatePoolRes);
  assertHasFields(updatedPoolBody.pool, expectedPoolFields, 'PUT /api/pools/:id pool');
  assert.equal(updatedPoolBody.pool.name, 'Contract Pool Renamed');

  const listPoolsRes = await get('/api/pools');
  assert.equal(listPoolsRes.status, 200);
  const listPoolsBody = await json(listPoolsRes);
  const listedPool = listPoolsBody.pools.find((p: any) => p.id === 'contract-pool');
  assert.ok(listedPool);
  assertHasFields(listedPool, expectedPoolFields, 'GET /api/pools item');

  const accountsRes = await get('/api/accounts');
  assert.equal(accountsRes.status, 200);
  const accountsBody = await json(accountsRes);
  assertHasFields(accountsBody, ['accounts', 'pool_logins', 'logical_accounts', 'dispatch_slots', 'dispatch_order'], '/api/accounts');
  assert.ok(Array.isArray(accountsBody.logical_accounts));

  const machinesRes = await get('/api/machines');
  assert.equal(machinesRes.status, 200);
  const machinesBody = await json(machinesRes);
  assertHasFields(machinesBody, ['machines', 'fleet_counts', 'pools', 'invites', 'host_machine'], '/api/machines');
  assertHasFields(machinesBody.fleet_counts, ['permanent', 'permanent_online', 'pool_members', 'pool_members_online', 'ephemeral_active', 'retired', 'total_active', 'total_online'], 'fleet_counts');
  const mRow = machinesBody.machines.find((m: any) => m.id === 'contract-node');
  assert.ok(mRow);
  assert.ok((MACHINE_CLASSES as readonly string[]).includes(mRow.machine_class));
  assert.ok((MACHINE_LIFECYCLES as readonly string[]).includes(mRow.lifecycle));
  if (Array.isArray(mRow.logins) && mRow.logins.length > 0) {
    assert.equal(mRow.logins[0].kind, 'machine', 'machineLoginView must emit kind: "machine"');
    assert.equal(mRow.logins[0].machine, 'contract-node', 'machineLoginView must emit machine id');
  }

  const quotaRes = await get('/api/quota');
  assert.equal(quotaRes.status, 200);
  const quotaBody = await json(quotaRes);
  assertHasFields(quotaBody, ['logins'], '/api/quota');

  const compRes = await get('/api/usage/competence?from=2026-11-01T00:00:00Z&to=2026-12-03T00:00:00Z');
  assert.equal(compRes.status, 200);
  const compBody = await json(compRes);
  assertHasFields(compBody, ['from', 'to', 'min_sample_size', 'rows', 'summary'], '/api/usage/competence');
  assert.ok(Array.isArray(compBody.rows));
});
