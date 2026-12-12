// Wave 3 Entity Projection Parity Suite (Backend):
// Verifies LogicalAccount SSOT, pool:* dispatch slots & max_runs, quotaPressureOf PAYG,
// Machine classification & lifecycle + fleet_counts, retired node exclusion in MCP tools,
// decision ai_unreviewed parity, and Domain Lead side-ask scoping.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quotaPressureOf } from '../shared/dispatch-slots.ts';
import { selectPrimaryQuotaWindow, quotaSeverityTone } from '../shared/logical-accounts.ts';
import { isPoolLoginId, poolLoginId } from '../shared/node-pools.ts';
import { classifyMachine, decisionAttribution, isUnreviewedAiDecision } from '../shared/task-semantics.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, holdMachine, NODES_TUNED, testMachine, USER } from './helpers.ts';
import { createNodes } from '../service/nodes.ts';

const json = async (response: Response): Promise<any> => response.json();

test('shared quota window selector pairs tightest % with its own resets_at and unifies severity thresholds', () => {
  const now = Date.parse('2026-12-02T10:00:00.000Z');
  const fiveHourReset = '2026-12-02T14:00:00.000Z';
  const sevenDayReset = '2026-12-07T10:00:00.000Z';
  const primary = selectPrimaryQuotaWindow([
    { window: 'five_hour', used: 0.25, resets_at: fiveHourReset, at: '2026-12-02T09:59:00.000Z' },
    { window: 'seven_day', used: 0.92, resets_at: sevenDayReset, at: '2026-12-02T09:59:00.000Z' },
  ], now);
  assert.ok(primary);
  assert.equal(primary.window, 'seven_day');
  assert.equal(primary.remaining_pct, 8);
  assert.equal(primary.resets_at, sevenDayReset, 'reset timestamp MUST match the tightest window (7d, never 5h)');
  assert.equal(quotaSeverityTone(8), 'failed');
  assert.equal(quotaSeverityTone(13), 'failed');
  assert.equal(quotaSeverityTone(16), 'failed');
  assert.equal(quotaSeverityTone(20), 'waiting');
  assert.equal(quotaSeverityTone(35), 'waiting');
  assert.equal(quotaSeverityTone(40), 'waiting');
  assert.equal(quotaSeverityTone(41), 'success');
  assert.equal(quotaSeverityTone(97), 'success');

  // PAYG recognition includes bonus_balance: and api_balance:.
  assert.equal(quotaPressureOf([{ window: 'bonus_balance:CNY:50.00', used: 0 }], now).kind, 'payg');
  assert.equal(quotaPressureOf([{ window: 'api_balance:USD:12.50', used: 0 }], now).kind, 'payg');
  assert.equal(quotaPressureOf([{ window: 'balance:CNY:39.84', used: 0 }], now).kind, 'payg');
});

test('isPoolLoginId, classifyMachine, and isUnreviewedAiDecision enforce canonical invariants', () => {
  assert.equal(isPoolLoginId('pool:cluster:codex'), true);
  assert.equal(isPoolLoginId('executor:codex'), false);
  assert.equal(isPoolLoginId('pool:'), false);

  assert.deepEqual(classifyMachine({ poolId: null, ephemeral: false, drainAt: null, leftAt: null }), { machine_class: 'permanent', lifecycle: 'active' });
  assert.deepEqual(classifyMachine({ poolId: 'cluster', ephemeral: false, drainAt: '2026-12-02T01:00:00Z', leftAt: null }), { machine_class: 'pool_member', lifecycle: 'draining' });
  assert.deepEqual(classifyMachine({ poolId: null, ephemeral: true, drainAt: null, leftAt: '2026-12-02T02:00:00Z' }), { machine_class: 'ephemeral', lifecycle: 'retired' });

  // Advisory and timeout decisions without reviewed_at count as unreviewed AI decisions;
  // empty prior_answers array does NOT misclassify as overridden.
  const advisoryCard = { state: 'answered', answered_by: 'router', answered_via: 'advisory', prior_answers: [], reviewed_at: null };
  assert.equal(decisionAttribution(advisoryCard), 'ai');
  assert.equal(isUnreviewedAiDecision(advisoryCard), true);
  const overriddenCard = { state: 'answered', answered_by: 'console', answered_via: 'console', prior_answers: ['old'], reviewed_at: null };
  assert.equal(decisionAttribution(overriddenCard), 'overridden');
  assert.equal(isUnreviewedAiDecision(overriddenCard), false);
});

test('GET /api/accounts emits logical_accounts, PUT /api/dispatch/slots & PUT /api/logins/pool:*/max-runs succeed for pool logins', async (t) => {
  const { f, url, cookie, get } = await consoleApp(t);
  const put = (path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'PUT',
      headers: { Cookie: cookie, Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const { pool } = f.ledger.nodePools.createPool({ id: 'compute-a', name: 'Compute Pool A', trust_local_executors: ['codex', 'gemini'] }, USER);
  const plId = poolLoginId(pool.id, 'codex');

  // PUT /api/dispatch/slots must accept pool:* and executor:* without crashing in knownLogins.
  const slotRes = await put('/api/dispatch/slots', { tier: 'light', p1: [plId], p2: ['executor:gemini'], off: [] });
  assert.equal(slotRes.status, 200, 'PUT /api/dispatch/slots accepts pool:* login without 400');

  // PUT /api/logins/:id/max-runs must accept pool:* logins cleanly.
  const maxRes = await put(`/api/logins/${encodeURIComponent(plId)}/max-runs`, { max_runs: 3 });
  assert.equal(maxRes.status, 200);
  const maxBody = await json(maxRes);
  assert.equal(maxBody.kind, 'pool');
  assert.equal(maxBody.max_runs, 3);

  const accounts = await json(await get('/api/accounts'));
  assert.ok(Array.isArray(accounts.logical_accounts), 'GET /api/accounts emits canonical logical_accounts array');
  const poolView = accounts.pool_logins.find((p: any) => p.id === plId);
  assert.ok(poolView);
  assert.equal(poolView.max_runs, 3, 'poolLoginView reflects persisted pool max_runs');
});

test('GET /api/machines emits canonical machine_class, lifecycle, and accurate fleet_counts excluding retired nodes', async (t) => {
  const { f, get } = await consoleApp(t);
  const perm = testMachine('workstation-1');
  holdMachine(f.ledger, perm, USER);
  const retired = testMachine('ephemeral-old');
  holdMachine(f.ledger, retired, USER);
  f.force(`UPDATE machine SET ephemeral = 1, left_at = '2026-12-01T00:00:00.000Z', left_reason = 'retired' WHERE id = ?`, retired.id);

  const body = await json(await get('/api/machines'));
  const permView = body.machines.find((m: any) => m.id === 'workstation-1');
  const retiredView = body.machines.find((m: any) => m.id === 'ephemeral-old');

  assert.equal(permView.machine_class, 'permanent');
  assert.equal(permView.lifecycle, 'active');
  assert.equal(retiredView.machine_class, 'ephemeral');
  assert.equal(retiredView.lifecycle, 'retired');
  assert.equal(body.fleet_counts.retired, 1);
  assert.ok(body.fleet_counts.permanent >= 1);
  assert.equal(body.fleet_counts.ephemeral_active, 0, 'retired ephemeral node excluded from active fleet_counts');
});

test('cross-executor pool header signed_in_members ALWAYS equals online member auth_state count for both codex (boolean) and gemini (logged_in: null)', async (t) => {
  const f = fixture(t);
  const reports = new Map<string, any>();
  const connectedIds = new Set<string>(['pool-n1', 'pool-n2']);
  const realNodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 50, commandTimeoutMs: () => 50, joinTtlMs: () => 1000, gapSlackMs: () => 50, log: () => {} });
  const stubNodes = {
    ...realNodes,
    connected: (id: string) => connectedIds.has(id),
    lastSeen: () => '2026-12-02T10:00:00.000Z',
    reportedExecutors: (id: string) => reports.get(id) ?? null,
  };

  const { get } = await consoleApp(t, { f, nodes: stubNodes });
  const { pool } = f.ledger.nodePools.createPool({
    id: 'mixed-pool',
    name: 'Mixed Executor Pool',
    trust_local_executors: ['codex', 'gemini'],
  }, USER);
  for (const id of ['pool-n1', 'pool-n2']) {
    const m = testMachine(id);
    holdMachine(f.ledger, m, USER);
    f.force('UPDATE machine SET pool_id = ? WHERE id = ?', pool.id, id);
    reports.set(id, {
      at: '2026-12-02T10:00:00.000Z',
      executors: [
        { executor: 'codex', installed: true, version: '0.170.0', logged_in: true, identity: { accountLabel: 'dev@example.test', quotaOwner: 'o1' } },
        // Gemini has NO loginStatus CLI probe (`logged_in: null`), proving auth via identity/models.
        { executor: 'gemini', installed: true, version: '1.5.22', logged_in: null, identity: { accountLabel: 'dev@example.test', planLabel: 'Ultra', quotaOwner: 'g1' } },
      ],
    });
  }

  const accounts = await json(await get('/api/accounts'));
  const machines = await json(await get('/api/machines'));
  const poolMachines = machines.machines.filter((m: any) => m.pool_id === pool.id && m.lifecycle !== 'retired' && m.node.connected);

  for (const exec of ['codex', 'gemini']) {
    const pl = accounts.pool_logins.find((p: any) => p.pool_id === pool.id && p.executor === exec);
    assert.ok(pl, `pool login for ${exec} must exist`);
    const memberSignedInCount = poolMachines.filter((m: any) => {
      const rep = m.node.executors?.executors.find((e: any) => e.executor === exec);
      return rep?.auth_state === 'signed_in';
    }).length;
    assert.equal(pl.signed_in_members, 2, `${exec} pool header signed_in_members must be 2`);
    assert.equal(memberSignedInCount, pl.signed_in_members, `${exec} per-member auth_state count MUST match pool header signed_in_members (zero contradiction!)`);
  }
});

test('pool and sidebar count the same two intervention rows across a mixed fleet', async t => {
  const f = fixture(t);
  const at = new Date().toISOString();
  const target = '0.2.62';
  const release = (state: 'failed' | 'waiting' | null) => ({ version: '0.2.61', at,
    upgrade: state ? { state, target, detail: state === 'failed' ? '校验失败' : '轮次进行中' } : null });
  const records = [
    ['gpu-proto', 'protocol_mismatch'], ['gpu-image', 'behind_compat'], ['gpu-failed', 'failed'], ['gpu-busy', 'waiting'], ['gpu-offline', 'inactive'],
    ['gpu-retiring', 'inactive'], ['gpu-quiet', 'unreported'], ['gpu-current', 'synced'], ['gpu-gone', null],
  ] as const;
  f.ledger.nodePools.createPool({ id: 'compute', name: '计算节点' }, USER);
  for (const [id] of records) {
    holdMachine(f.ledger, testMachine(id));
    f.force('UPDATE machine SET pool_id = ? WHERE id = ?', 'compute', id);
    if (id === 'gpu-retiring') f.force('UPDATE machine SET drain_at = ? WHERE id = ?', at, id);
    if (id === 'gpu-gone') f.force('UPDATE machine SET left_at = ? WHERE id = ?', at, id);
  }
  const nodes = {
    ...createNodes({ ...NODES_TUNED, ledger: f.ledger }),
    connected: (id: string) => id !== 'gpu-offline' && id !== 'gpu-proto',
    refusesProtocol: (id: string) => id === 'gpu-proto',
    reportedAutoUpdate: (id: string) => id !== 'gpu-image',
    reportedRelease: (id: string) => id === 'gpu-quiet' || id === 'gpu-proto' ? null : id === 'gpu-current' ? { version: target, at, upgrade: null }
      : release(id === 'gpu-busy' ? 'waiting' : id === 'gpu-failed' ? 'failed' : null),
  };
  const app = await consoleApp(t, { f, nodes, releases: { version: target, dataDir: f.dir, last: () => null,
    intent: () => null, attempting: () => false, launch: () => { throw Error('unused'); } } });
  const page = await json(await app.get('/api/machines'));
  const overview = await json(await app.get('/api/overview'));
  for (const [id, expected] of records) {
    assert.equal(page.machines.find((m: { id: string }) => m.id === id).pool_version, expected, id);
  }
  assert.deepEqual([page.pools[0].outdated_nodes, overview.counts.pool_outdated_nodes], [2, 2]);
  assert.deepEqual([page.pools[0].unreported_nodes, overview.counts.pool_unreported_nodes], [1, 1]);
});

test('a managed gateway shares its logical account and usage with the same physical identity while another key stays separate', async t => {
  const { f, accounts, get } = await consoleApp(t);
  const provider = { line: 'custom', baseURL: 'https://gateway.test/team/v1', api: 'openai-completions', models: [{ id: 'custom' }] };
  const put = (name: string, credential: string) => accounts.put({ name, executor: 'dsh', provider, credential }, USER).account;
  const first = put('Gateway one', 'fake-gateway-one');
  const second = put('Gateway two', 'fake-gateway-two');
  holdMachine(f.ledger, testMachine('worker-a'));
  f.ledger.putMachineLogin({ machine: 'worker-a', executor: 'dsh', tiers: {} }, USER);
  const machine = f.ledger.getMachineLogin('worker-a', 'dsh')!;
  const { gatewayIdentityKey } = await import('../adapters/gateway-identity.ts');
  const owner = gatewayIdentityKey('dsh', 'https://GATEWAY.test/team/v1/', 'fake-gateway-one')!;
  assert.equal(f.ledger.loginState(first.id).identity.quotaOwner, owner);
  f.ledger.noteMachineIdentity(machine.id, { quotaOwner: owner, routeLabel: 'local-alias' });
  f.ledger.noteQuota(machine.id, [{ window: 'five_hour', used: 0.25, resetsAt: null }], new Date().toISOString());
  const result = await json(await get('/api/accounts'));
  const logical = result.logical_accounts.find((x: {key: string}) => x.key === first.id);
  assert.deepEqual(new Set(logical.member_login_ids), new Set([first.id, machine.id]));
  assert.equal(logical.can_route, false);
  assert.equal(logical.usage.find((u: {window: string}) => u.window === 'five_hour').used, 0.25);
  assert.deepEqual(result.logical_accounts.find((x: {key: string}) => x.key === second.id).member_login_ids, [second.id]);
  assert.ok(!JSON.stringify(result).includes('fake-gateway-one'));
});

test('identical labels and tenant alone cannot conflate distinct account owners in the account list', async t => {
  const { f, get } = await consoleApp(t);
  const ids = ['first', 'second'].map((name,index) => {
    holdMachine(f.ledger, testMachine(name));
    f.ledger.putMachineLogin({machine:name,executor:'codex',tiers:{}},USER);
    const login = f.ledger.getMachineLogin(name,'codex')!;
    f.ledger.noteMachineIdentity(login.id, {accountLabel:'reader@e***.test',planLabel:'Team',
      organizationId:'9b8f8e25-91c5-43c4-ac78-b801b0d94d62',quotaOwner:'v1:' + String(index).repeat(64)});
    return login.id;
  });
  const page = await json(await get('/api/accounts'));
  assert.equal(page.logical_accounts.filter((a:{member_login_ids:string[]})=>a.member_login_ids.some(id=>ids.includes(id))).length,2);
});
