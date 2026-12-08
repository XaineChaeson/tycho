import { historicalLedger } from './synthetic-migration.ts';
// Guards Node Pools (docs/design/node-pools.md):
//   - Vendor-neutral Pool CRUD with optional max_nodes ceiling (null = unlimited)
//   - Token-based pool enrollment with idempotent claim retry & zero 6-digit approval
//   - Zero machine_login explosion: ephemeral pool nodes never create machine_login rows;
//     pools with trust_local_executors synthesize 1 logical login `pool:<id>:<executor>`
//   - Label-aware & prefer_machine_id dispatch routing, and zero host-side auto-drain
//   - Safety-gated retire_pool_node (refuses active runs / unfinished tasks unless force: true)
//   - External retention requires a scoped, retired node and survives restart after a safe retirement request
//   - confirm_machine_destroyed + schema v57 -> v58 migration + zero-side-effect node client
import './guard.ts';
import { pendingUnfinishedTasks, poolMemberVersion, poolStatusTone, poolVersionNeedsAction, type PoolVersionFacts } from '../shared/node-pools.ts';
import { isUnmanagedOnlineService, serviceObservationText } from '../shared/service-manager.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createClient, factsOf, identityOf } from '../node/client.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { createAccounts } from '../service/accounts.ts';
import { createMachines } from '../service/machines.ts';
import { createLogins } from '../service/logins.ts';
import { createNodes } from '../service/nodes.ts';
import { createTools } from '../service/tools.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { openLedger } from '../service/ledger.ts';
import { poolLoginId, parsePoolLoginId } from '../shared/node-pools.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import { quotaPressureOf } from '../shared/dispatch-slots.ts';
import { pickLogin } from '../service/pick.ts';
import { consoleApp } from './console-helpers.ts';
import { DISPATCH_TUNED, fixture, noAccept, NODES_TUNED, USER, type Fixture } from './helpers.ts';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

test('pool aggregates an observed unlimited gateway ahead of paid routes with the same used ratio', async (t) => {
  const { ledger } = fixture(t);
  const nodes = createNodes({ ledger, ...NODES_TUNED, pollHoldMs: () => 1 });
  const { token } = ledger.nodePools.createPool({ id: 'compute', name: 'Compute', trust_local_executors: ['dsh'] }, USER);
  const now = Date.now();
  const poolId = poolLoginId('compute', 'dsh');
  const pressure = () => quotaPressureOf(ledger.loginState(poolId).usage, now);
  const member = (name: string, id: string) => {
    const facts = { node_id: id.repeat(32), name, hostname: name, platform: 'linux' };
    const joined = nodes.redeemPool(facts, { pool_id: 'compute', token, secret: id.repeat(64) }, USER);
    assert.equal(joined.state, 'approved');
    return (windows: { window: string; used: number; resets_at: null }[], readAt: number) =>
      nodes.poll(joined.machine_id, { facts, runs: [], executors: {
        at: new Date(now).toISOString(),
        executors: [{ executor: 'dsh', installed: true, logged_in: null, identity: { quotaOwner: 'v1:' + id.repeat(64) },
          quota: { at: new Date(readAt).toISOString(), windows } }],
      }});
  };
  const paid = member('paid', 'a');
  const free = member('free', 'b');
  assert.equal(pressure().pressure, 0.65);
  await paid([{ window: 'balance:CNY:42', used: 0, resets_at: null }], now);
  assert.equal(pressure().pressure, 0.75);
  await free([{ window: 'gateway_unlimited:gateway:$400', used: 0, resets_at: null }], now - 1000);
  assert.equal(pressure().pressure, 0.20);
  assert.deepEqual(pickLogin([
    { id: 'subscription', active: 0, pressure: 0.40 },
    { id: poolId, active: 0, pressure: pressure().pressure },
  ], { lead: 0, now, warnAt: 0.9 }), { pick: poolId });
  await free([{ window: 'balance:CNY:10', used: 0, resets_at: null }], now + 1000);
  assert.equal(pressure().pressure, 0.75);
});

function poolRetirement(f: Fixture) {
  const { ledger } = f;
  const { token } = ledger.nodePools.createPool({
    id: 'workers', name: '执行池', project_ids: [f.projectId], trust_local_executors: ['claude'],
  }, USER);
  const machine = ledger.redeemPoolJoin({
    poolId: 'workers', poolToken: token, claimHash: hashOf('a'.repeat(64)),
    facts: { node_id: 'b'.repeat(32), name: 'worker', hostname: 'worker', platform: 'linux' },
    machineId: 'worker', tokenHash: hashOf('c'.repeat(64)), ephemeral: false, externalId: 'instance-1',
  }, USER);
  const tools = createTools({
    ledger, machines: createMachines({ ledger }),
    logins: createLogins({ ledger, accounts: createAccounts({ ledger, dataDir: f.dir, executors: ADAPTERS }), executors: ADAPTERS }),
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} }, accept: noAccept,
  });
  const call = (name: string, args = {}, projectId = f.projectId) =>
    tools.call(name, { machine_id: machine.id, ...args }, { actor: 'router' }, { projectId });
  function startRun() {
    const task = ledger.createTask({ projectId: f.projectId, title: '执行任务', goal: '提交结果', poolId: 'workers' }, USER);
    ledger.queueTask(task.id, USER);
    return ledger.createRun(task.id, {
      login: ledger.listPoolLocalLogins()[0]!, machine,
      snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
      expectedRevision: task.revision,
    }, USER);
  }
  return { call, machine, startRun };
}

test('retention confirmation is idempotent, project-scoped and requires a retired, undestroyed instance', async t => {
  const f = fixture(t);
  const { call, machine } = poolRetirement(f);
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  assert.match((await call('confirm_machine_retained')).content[0]!.text, /尚未退役注销/);
  assert.match((await call('retire_pool_node', { keep_external: true }, other)).content[0]!.text, /不在本项目/);
  assert.equal(f.ledger.getMachine(machine.id)!.drainAt, undefined);
  f.ledger.leaveMachine(machine.id, 'leave', USER);
  assert.match((await call('confirm_machine_retained', {}, other)).content[0]!.text, /不在本项目/);
  assert.equal(f.ledger.machineRetained(machine.uid), null);
  const first = await call('confirm_machine_retained');
  assert.equal(first.isError, undefined);
  const body = JSON.parse(first.content[0]!.text);
  assert.equal(body.machine_id, machine.id);
  assert.equal(body.left_at, f.ledger.getMachine(machine.id)!.leftAt);
  assert.ok(body.retained_at);
  assert.deepEqual(await call('confirm_machine_retained'), first);
  assert.equal(f.peek("SELECT seq FROM change WHERE action = 'machine.external_retained'").length, 1);
  assert.equal(f.ledger.getMachine(machine.id)!.destroyedAt, undefined);
  await call('confirm_machine_destroyed');
  assert.match((await call('confirm_machine_retained')).content[0]!.text, /已确认销毁/);
});

test('keep_external records retention only on actual leave, even across host restart', async t => {
  const f = fixture(t);
  const { call, machine } = poolRetirement(f);
  const response = await call('retire_pool_node', { keep_external: true });
  assert.equal(response.isError, undefined);
  assert.equal(JSON.parse(response.content[0]!.text).retained_at, null);
  assert.ok(f.ledger.getMachine(machine.id)!.drainAt);
  assert.equal(f.ledger.machineRetained(machine.uid), null);
  const reopened = f.open({});
  reopened.leaveMachine(machine.id, 'leave', { actor: 'service' });
  const retained = reopened.machineRetained(machine.uid);
  assert.equal(retained?.by, 'router');
  assert.equal(reopened.getMachine(machine.id)!.destroyedAt, undefined);
  const retry = await call('retire_pool_node', { keep_external: true });
  assert.equal(retry.isError, undefined);
  assert.equal(JSON.parse(retry.content[0]!.text).retained_at, retained.at);
});

test('an unfinished task blocks keep_external and leaves no retention intent', async t => {
  const f = fixture(t);
  const { call, machine, startRun } = poolRetirement(f);
  const run = startRun();
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '待验收' });
  const blocked = await call('retire_pool_node', { keep_external: true });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0]!.text, /安全拦截.*未收口任务/);
  assert.equal(f.ledger.getMachine(machine.id)!.drainAt, undefined);
  f.ledger.leaveMachine(machine.id, 'leave', USER);
  assert.equal(f.ledger.machineRetained(machine.uid), null);
});

test('an already destroyed external instance cannot be kept by forcing an active node to retire', async t => {
  const f = fixture(t);
  const { call, machine, startRun } = poolRetirement(f);
  startRun();
  const destroyed = await call('confirm_machine_destroyed');
  assert.equal(destroyed.isError, undefined);
  assert.equal(f.ledger.getMachine(machine.id)!.leftAt, undefined);
  const keep = await call('retire_pool_node', { force: true, keep_external: true });
  assert.equal(keep.isError, true);
  assert.match(keep.content[0]!.text, /已确认销毁/);
  assert.equal(f.ledger.getMachine(machine.id)!.drainAt, undefined);
});

test('pool tier edits merge explicit settings and reset their single dictionary', async (t) => {
  const { f, get, post, send } = await consoleApp(t);
  const endpoint = '/api/pools/tier-pool';
  const standard = { kind: 'content', text: 'model="standard"' };
  const light = { kind: 'content', text: 'model="light"' };
  type Pool = { tier_defaults: Record<string, Record<string, unknown>> };
  const made = await post('/api/pools', { id: 'tier-pool', name: 'Tier pool', tier_defaults: { codex: { standard } } });
  assert.equal(made.status, 201);
  assert.deepEqual((await made.json() as { pool: Pool }).pool.tier_defaults, { codex: { standard } });
  assert.equal((await send('PUT', endpoint, { tier_defaults: { codex: { execute: light } } })).status, 400);
  assert.equal((await send('PUT', endpoint, { tier_defaults: { codex: { light } } })).status, 200);
  for (const path of ['/api/pools', '/api/machines']) {
    const current = await (await get(path)).json() as { pools: Pool[] };
    assert.deepEqual(current.pools[0]!.tier_defaults, { codex: { standard, light } });
  }
  assert.equal((await send('PUT', endpoint, { tier_defaults: null })).status, 200);
  assert.deepEqual(f.ledger.nodePools.getPool('tier-pool')!.tierDefaults, {});
});

test('pool CRUD supports unlimited max_nodes (null) and bounded ceilings, token rotate/revoke, and idempotent join', (t) => {
  const f = fixture(t);
  const initialMachineLogins = f.ledger.listMachineLogins().length;
  const created = f.ledger.nodePools.createPool({
    id: 'gpu-pool',
    name: 'GPU 算力池',
    description: '弹性计算池',
    max_nodes: null,
    trust_local_executors: ['claude', 'codex'],
  }, USER);

  assert.equal(created.pool.id, 'gpu-pool');
  assert.equal(created.pool.maxNodes, null);
  assert.equal(created.pool.hasToken, true);
  assert.ok(created.token.startsWith('typ_'));
  assert.deepEqual(created.pool.trustLocalExecutors, ['claude', 'codex']);

  // Synthesized logical pool logins: 1 per trusted executor, zero new machine_login rows
  const poolLogins = f.ledger.listPoolLocalLogins();
  assert.deepEqual(poolLogins.map((l) => l.id).toSorted(), [
    poolLoginId('gpu-pool', 'claude'),
    poolLoginId('gpu-pool', 'codex'),
  ]);
  assert.deepEqual(parsePoolLoginId(poolLoginId('gpu-pool', 'claude')), { poolId: 'gpu-pool', executor: 'claude' });
  assert.equal(f.ledger.listMachineLogins().length, initialMachineLogins);

  // Redeem pool join: idempotent with same claim secret, creates ephemeral pool node
  const secret1 = 'a'.repeat(64);
  const first = f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken: created.token,
    claimHash: hashOf(secret1),
    facts: { node_id: 'a'.repeat(32), name: 'gpu-worker-1', hostname: 'gpu-worker-1.local', platform: 'linux x64' },
    machineId: 'gpu-worker-1',
    tokenHash: hashOf('1'.repeat(64)),
    ephemeral: true,
    labels: ['GPU', 'a100', 'gpu'], // deduped & lowercased
    externalId: 'inst-1001',
    transport: 'direct',
  }, USER);
  assert.equal(first.poolId, 'gpu-pool');
  assert.deepEqual(first.labels, ['gpu', 'a100']);
  assert.equal(first.externalId, 'inst-1001');
  assert.equal(first.ephemeral, true);
  assert.equal(first.transport, 'direct');
  // Still ZERO new machine_login rows created for ephemeral pool node!
  assert.equal(f.ledger.listMachineLogins().length, initialMachineLogins);

  // Retry with same claim secret returns exact same registration (idempotent)
  const retry = f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken: created.token,
    claimHash: hashOf(secret1),
    facts: { node_id: 'a'.repeat(32), name: 'gpu-worker-1', hostname: 'gpu-worker-1.local', platform: 'linux x64' },
    machineId: 'gpu-worker-1',
    tokenHash: hashOf('2'.repeat(64)),
    ephemeral: true,
  }, USER);
  assert.equal(retry.id, first.id);

  // Bounded max_nodes ceiling rejects exceeding active members
  f.ledger.nodePools.updatePool('gpu-pool', { max_nodes: 1 }, USER);
  assert.throws(() => f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken: created.token,
    claimHash: hashOf('b'.repeat(64)),
    facts: { node_id: 'b'.repeat(32), name: 'gpu-worker-2', hostname: 'gpu-worker-2.local', platform: 'linux x64' },
    machineId: 'gpu-worker-2',
    tokenHash: hashOf('3'.repeat(64)),
    ephemeral: true,
  }, USER), /上限/);

  // Lifting ceiling back to null (unlimited) allows joining again
  f.ledger.nodePools.updatePool('gpu-pool', { max_nodes: null }, USER);
  const rotated = f.ledger.nodePools.rotatePoolToken('gpu-pool', {}, USER);
  assert.notEqual(rotated.token, created.token);
  // Old token fails
  assert.throws(() => f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken: created.token,
    claimHash: hashOf('b'.repeat(64)),
    facts: { node_id: 'b'.repeat(32), name: 'gpu-worker-2', hostname: 'gpu-worker-2.local', platform: 'linux x64' },
    machineId: 'gpu-worker-2',
    tokenHash: hashOf('3'.repeat(64)),
    ephemeral: true,
  }, USER), /凭据不对/);
  // Rotated token succeeds (including ssh_bridge transport)
  const second = f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken: rotated.token,
    claimHash: hashOf('b'.repeat(64)),
    facts: { node_id: 'b'.repeat(32), name: 'gpu-worker-2', hostname: 'gpu-worker-2.local', platform: 'linux x64' },
    machineId: 'gpu-worker-2',
    tokenHash: hashOf('3'.repeat(64)),
    ephemeral: true,
    labels: ['cpu'],
    transport: 'ssh_bridge',
    bridgeHost: 'jumpbox-01',
  }, USER);
  assert.equal(second.transport, 'ssh_bridge');
  assert.equal(second.bridgeHost, 'jumpbox-01');

  // Revoke token prevents further joins
  f.ledger.nodePools.revokePoolToken('gpu-pool', USER);
  assert.throws(() => f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken: rotated.token,
    claimHash: hashOf('c'.repeat(64)),
    facts: { node_id: 'c'.repeat(32), name: 'gpu-worker-3', hostname: 'gpu-worker-3.local', platform: 'linux x64' },
    machineId: 'gpu-worker-3',
    tokenHash: hashOf('4'.repeat(64)),
    ephemeral: true,
  }, USER), /停用/);
});

test('retirePoolNode safety gate blocks on unfinished tasks/active runs unless force: true, and confirmMachineDestroyed records fact', (t) => {
  const f = fixture(t);
  const { token } = f.ledger.nodePools.createPool({
    id: 'compute',
    name: 'Compute Pool',
    max_nodes: null,
    trust_local_executors: ['claude'],
  }, USER);

  const machine = f.ledger.redeemPoolJoin({
    poolId: 'compute',
    poolToken: token,
    claimHash: hashOf('1'.repeat(64)),
    facts: { node_id: '1'.repeat(32), name: 'pod-01', hostname: 'pod-01.local', platform: 'linux x64' },
    machineId: 'pod-01',
    tokenHash: hashOf('2'.repeat(64)),
    ephemeral: true,
    externalId: 'job-999',
  }, USER);

  // Create a task that runs on pod-01 using synthesized pool login `pool:compute:claude`
  const task = f.ledger.createTask({
    projectId: f.projectId,
    title: '阻塞等待反馈的训练任务',
    goal: '等待主人回复',
    poolId: 'compute',
  }, USER);
  f.ledger.queueTask(task.id, USER);
  const poolLogin = f.ledger.listPoolLocalLogins().find((l) => l.id === poolLoginId('compute', 'claude'))!;
  const run = f.ledger.createRun(task.id, {
    login: poolLogin,
    machine,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
    expectedRevision: task.revision,
  }, USER);

  // 1. Refused while run is active
  assert.throws(
    () => f.ledger.retirePoolNode(machine.id, { force: false }, USER),
    /安全拦截.*执行中的轮次/,
  );

  // 2. Settle run so task moves to ready (still unfinished / unaccepted!) -> STILL blocked by safety gate!
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '待验收', artifacts: [{ kind: 'commit', ref: 'abc123' }] });
  assert.equal(f.ledger.getTask(task.id)!.state, 'ready');
  assert.throws(
    () => f.ledger.retirePoolNode(machine.id, { force: false }, USER),
    /安全拦截.*未收口任务/,
  );

  // 3. With force: true -> succeeds and marks drain_at + returns externalId
  const retired = f.ledger.retirePoolNode(machine.id, { force: true, reason: '主人确认放弃进度' }, USER);
  assert.equal(retired.externalId, 'job-999');
  assert.ok(retired.machine.drainAt !== undefined);

  // 4. Confirm machine destroyed records destroyedAt
  const destroyed = f.ledger.confirmMachineDestroyed(machine.id, USER);
  assert.ok(destroyed.destroyedAt !== undefined);
});

test('pool nodes NEVER auto-drain in dispatcher even when idle, and tools expose list_pools / create_task(pool_id) / retire_pool_node / confirm_machine_destroyed', async (t) => {
  const f = fixture(t);
  const accounts = createAccounts({ ledger: f.ledger, dataDir: f.dir, executors: ADAPTERS });
  const machines = createMachines({ ledger: f.ledger });
  const logins = createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS });
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const { token } = f.ledger.nodePools.createPool({
    id: 'gpu-east',
    name: 'GPU East',
    max_nodes: null,
    trust_local_executors: ['claude'],
  }, USER);

  const joined = nodes.redeemPool(
    { node_id: 'a'.repeat(32), name: 'gpu-1', hostname: 'gpu-1.local', platform: 'linux' },
    { pool_id: 'gpu-east', token, secret: 'e'.repeat(64), ephemeral: true, labels: ['gpu', 'a100'], external_id: 'pod-77' },
    USER,
  );
  assert.equal(joined.state, 'approved');

  // Dispatcher sweep (ephemeral retirement check) must NOT auto-drain pool nodes
  const dispatcher = createDispatcher({
    ledger: f.ledger,
    logins,
    machines,
    executors: ADAPTERS,
    runTimeoutMs: () => 60_000,
    ...DISPATCH_TUNED,
    runner: {
      async interrupt() { return 'ended'; },
      events() { return []; },
      async abandon() {},
      async sweep() {},
      lostCandidates: () => [],
      async continueLost() {},
    } as never,
    connected: () => true,
    outputReady: () => true,
    retire: async () => true,
  });
  await dispatcher.tick();
  assert.equal(machines.list().find((m) => m.id === joined.machine_id)?.drainAt, undefined, 'idle pool node must NOT be auto-drained by host');

  const facts = { node_id: 'a'.repeat(32), name: 'gpu-1', hostname: 'gpu-1.local', platform: 'linux' };
  const poll = (tycho_version: string, capabilities?: { github_https_fetch: boolean }) =>
    nodes.poll(joined.machine_id, { facts: { ...facts, tycho_version, auto_update: false }, capabilities, runs: [], output_ready: true });
  await poll('0.2.60');
  assert.equal(nodes.supportsGitHubHttpsFetch(joined.machine_id), false);
  await poll('0.2.61', { github_https_fetch: false });
  assert.equal(nodes.supportsGitHubHttpsFetch(joined.machine_id), false, 'explicit capability wins');
  await poll('0.2.61');
  assert.equal(nodes.supportsGitHubHttpsFetch(joined.machine_id), true);
  nodes.noteRelease(joined.machine_id, { version: '0.2.61', upgrade: null });
  await nodes.poll(joined.machine_id, { facts, runs: [], output_ready: true });
  assert.equal(nodes.reportedRelease(joined.machine_id), null, 'a downgraded unversioned client cannot inherit the previous process version');
  assert.equal(nodes.supportsGitHubHttpsFetch(joined.machine_id), false);
  nodes.noteRelease(joined.machine_id, { version: '0.2.62', upgrade: null });
  await nodes.poll(joined.machine_id, { facts, runs: [], output_ready: true });
  assert.equal(nodes.supportsGitHubHttpsFetch(joined.machine_id), true, 'legacy followers can report only via /release');
  await poll('0.2.61');
  // Tools integration: list_pools, create_task with pool_id + target_labels, ensure_lead with default_pool_id, retire_pool_node, confirm_machine_destroyed
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins,
    machines,
    nodes,
    nodeRelease: { host: '0.2.62', reported: nodes.reportedRelease },
    accept: { async accept() { return { task: f.ledger.getTask('x')! }; } } as never,
  });
  const here = { projectId: f.projectId };

  const poolsRes = await tools.call('list_pools', {}, USER, here);
  assert.equal(poolsRes.isError, undefined);
  const poolsJson = JSON.parse(poolsRes.content[0]!.text) as { id: string; max_nodes: number | null; outdated_nodes: number; unreported_nodes: number; nodes: { id: string; labels: string[]; external_id: string; tycho: string; pool_version: string; capabilities: { github_https_fetch: boolean }; auto_update: boolean }[] }[];
  assert.equal(poolsJson.length, 1);
  assert.equal(poolsJson[0]!.id, 'gpu-east');
  assert.equal(poolsJson[0]!.max_nodes, null);
  // Protocol-compatible ephemeral/manual node behind host patch is low-noise `behind_compat`, not action-needed.
  assert.equal(poolsJson[0]!.outdated_nodes, 0);
  assert.equal(poolsJson[0]!.unreported_nodes, 0);
  assert.equal(poolsJson[0]!.nodes[0]!.pool_version, 'behind_compat');
  assert.match(poolsJson[0]!.nodes[0]!.tycho, /0\.2\.61.*0\.2\.62/);
  assert.equal(poolsJson[0]!.nodes[0]!.capabilities.github_https_fetch, true);
  assert.equal(poolsJson[0]!.nodes[0]!.auto_update, false);
  assert.deepEqual(poolsJson[0]!.nodes[0]!.labels, ['gpu', 'a100']);
  assert.equal(poolsJson[0]!.nodes[0]!.external_id, 'pod-77');

  // Create task targeting pool + labels
  const taskRes = await tools.call('create_task', {
    title: '池任务',
    goal: '在 GPU 池上执行',
    pool_id: 'gpu-east',
    target_labels: ['gpu'],
    prefer_machine_id: joined.machine_id,
  }, USER, here);
  assert.equal(taskRes.isError, undefined);
  assert.match(taskRes.content[0]!.text, /任务已创建并排队/);
  const stored = f.ledger.listTasks({ projectId: f.projectId }).find((t) => t.title === '池任务')!;
  assert.equal(stored.pool_id, 'gpu-east');
  assert.deepEqual(JSON.parse(stored.target_labels_json!), ['gpu']);
  assert.equal(stored.prefer_machine_id, joined.machine_id);

  // Domain lead supports default_pool_id
  const leadRes = await tools.call('ensure_lead', {
    name: '训练分管',
    charter: '负责模型训练与评测',
    default_pool_id: 'gpu-east',
  }, USER, here);
  assert.equal(leadRes.isError, undefined);
  const createdLead = f.ledger.listLeads(f.projectId).find((l) => l.name === '训练分管')!;
  assert.equal(createdLead.default_pool_id, 'gpu-east');

  nodes.leave(joined.machine_id);
  // Retire idle node (no runs on it yet) -> succeeds cleanly and returns external_id
  const retireRes = await tools.call('retire_pool_node', { machine_id: joined.machine_id, reason: '缩容' }, USER, here);
  assert.equal(retireRes.isError, undefined);
  const retireJson = JSON.parse(retireRes.content[0]!.text) as { draining: boolean; external_id: string };
  assert.equal(retireJson.draining, true);
  assert.equal(retireJson.external_id, 'pod-77');

  const destroyedRes = await tools.call('confirm_machine_destroyed', { machine_id: joined.machine_id }, USER, here);
  assert.equal(destroyedRes.isError, undefined);
  assert.ok(JSON.parse(destroyedRes.content[0]!.text).destroyed_at);
});

test('HTTP pool endpoints support CRUD, token rotate/revoke, pool_join, 409 safety-gated retire, and destroyed confirm', async (t) => {
  const app = await consoleApp(t);
  const createRes = await app.send('POST', '/api/pools', {
    id: 'ci-pool',
    name: 'CI 算力池',
    max_nodes: null,
    trust_local_executors: ['claude'],
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json() as { pool: { id: string; max_nodes: number | null }; token: string };
  assert.equal(created.pool.id, 'ci-pool');
  assert.equal(created.pool.max_nodes, null);
  assert.ok(created.token.startsWith('typ_'));

  // Join via /api/node/join with pool_join (no 6-digit admission!)
  const joinRes = await fetch(`${app.url}/api/node/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL,
      facts: { node_id: 'f'.repeat(32), name: 'ci-pod-1', hostname: 'ci-pod-1', platform: 'linux' },
      pool_join: { pool_id: 'ci-pool', token: created.token, secret: 'd'.repeat(64), ephemeral: false, labels: ['linux'], external_id: 'ci-1' },
    }),
  });
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json() as { state: string; machine_id: string; token: string };
  assert.equal(joined.state, 'approved');
  assert.equal(joined.machine_id, 'ci-pod-1');

  // GET /api/machines returns both pools and enriched machine fields
  const listRes = await app.get('/api/machines');
  assert.equal(listRes.status, 200);
  const listed = await listRes.json() as { pools: { id: string; total_nodes: number }[]; machines: { id: string; pool_id: string | null; external_id: string | null }[] };
  assert.equal(listed.pools.length, 1);
  assert.equal(listed.pools[0]!.total_nodes, 1);
  const pod = listed.machines.find((m) => m.id === 'ci-pod-1')!;
  assert.equal(pod.pool_id, 'ci-pool');
  assert.equal(pod.external_id, 'ci-1');

  const counts = async () => (await (await app.get('/api/overview')).json() as { counts: { pool_unreported_nodes: number; pool_outdated_nodes: number } }).counts;
  assert.equal((await counts()).pool_unreported_nodes, 0, 'not connected until first poll');
  const headers = { Authorization: `Bearer ${joined.token}`, 'Content-Type': 'application/json' };
  const poll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST', headers,
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [], facts: { tycho_version: '0.2.62', auto_update: true }, output_survey_pending: true }),
  });
  await poll.arrayBuffer();
  assert.equal(poll.status, 200);
  assert.equal((await counts()).pool_outdated_nodes, 0, 'auto updater needs no operator');
  const page = await (await app.get('/api/machines')).json() as {
    pools: { outdated_nodes: number; unreported_nodes: number }[];
    machines: { id: string; node: { capabilities: { github_https_fetch: boolean }; auto_update: boolean; release: { version: string } } }[];
  };
  assert.equal(page.pools[0]!.unreported_nodes, 0);
  assert.equal(page.pools[0]!.outdated_nodes, 0);
  const client = page.machines.find(m => m.id === joined.machine_id)!.node;
  assert.equal(client.release.version, '0.2.62');
  assert.equal(client.capabilities.github_https_fetch, true);
  assert.equal(client.auto_update, true);

  // Rotate & revoke token
  const rotRes = await app.send('POST', '/api/pools/ci-pool/token/rotate', {});
  assert.equal(rotRes.status, 200);
  const revRes = await app.send('DELETE', '/api/pools/ci-pool/token');
  assert.equal(revRes.status, 200);

  // Retire & confirm destroyed
  const nextPoll = fetch(`${app.url}/api/node/poll`, { method: 'POST', headers,
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [], facts: { tycho_version: '0.2.62' } }) });
  const retiring = app.send('POST', '/api/machines/ci-pod-1/retire', {});
  const { command } = await (await nextPoll).json() as { command: { id: string; kind: string } };
  assert.equal(command.kind, 'retire');
  await fetch(`${app.url}/api/node/report`, { method: 'POST', headers,
    body: JSON.stringify({ protocol: NODE_PROTOCOL, command_id: command.id, ok: true, result: {} }) });
  const retireRes = await retiring;
  assert.equal(retireRes.status, 200);
  const left = await fetch(`${app.url}/api/node/leave`, { method: 'POST', headers, body: JSON.stringify({ protocol: NODE_PROTOCOL }) });
  assert.equal(left.status, 200);
  assert.equal((await counts()).pool_outdated_nodes, 0, 'a retired resident releases the slot when it leaves');
  const destRes = await app.send('POST', '/api/machines/ci-pod-1/destroyed', {});
  assert.equal(destRes.status, 200);
});

test('schema migration 57 -> 58 adds node_pool table and columns while preserving existing data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-mig58-'));
  const dbPath = join(dir, 'ledger.sqlite');
  try {
    historicalLedger(dbPath, 57).close();

    const upgraded = openLedger(dbPath);
    try {
      const checkRaw = new DatabaseSync(dbPath);
      const ver = (checkRaw.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string } | undefined)?.value_json;
      checkRaw.close();
      assert.equal(Number(ver), SCHEMA_VERSION);
      const created = upgraded.nodePools.createPool({ id: 'post-mig', name: 'Post Mig', max_nodes: null }, USER);
      assert.equal(created.pool.id, 'post-mig');
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node client with homeProjection=none polls without entry or skills and never writes an executor home', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-home-proj-none-'));
  const fakeHome = join(dir, 'home');
  const dataDir = join(dir, 'data');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  // Every executor-mirror path derives from the home the process reports. Point it at the
  // isolated directory for this round, so a regression that projects after all writes here
  // instead of into the operator's real home, where the assertions could not see it.
  const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  try {
    const id = identityOf(dataDir);
    let pollCount = 0;
    const controller = new AbortController();
    const client = createClient({
      dataDir,
      origin: 'http://127.0.0.1:9',
      token: 'a'.repeat(64),
      facts: factsOf(id, 'ephemeral-node'),
      homeProjection: 'none',
      executors: {
        questions: [],
      },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/node/poll')) {
          pollCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { skills?: unknown; entry?: unknown };
          // The retired global entry is never sent, and neither is a skills manifest: this
          // machine has told the host it projects nothing into its executor homes.
          assert.equal(body.entry, undefined, 'entry must be omitted when homeProjection=none');
          assert.equal(body.skills, undefined, 'skills must be omitted when homeProjection=none');
          if (pollCount >= 2) controller.abort();
          return new Response(JSON.stringify({
            command: null,
            entry: { publisher: { id: 'host-1' }, digest: 'digest-1', revisions: ['r1'], text: '# Global rules' },
            skills: { digest: 'sk-1', items: [{ slug: 'test', digest: 'd1', bytes: 10 }] },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 200 });
      }) as typeof globalThis.fetch,
    });

    await client.run(controller.signal);
    assert.equal(existsSync(join(fakeHome, '.claude')), false, 'must NOT create ~/.claude when homeProjection=none');
    assert.equal(existsSync(join(fakeHome, '.codex')), false, 'must NOT create ~/.codex when homeProjection=none');
    assert.equal(existsSync(join(fakeHome, '.gemini')), false, 'must NOT create ~/.gemini when homeProjection=none');
  } finally {
    if (realHome.HOME === undefined) delete process.env.HOME; else process.env.HOME = realHome.HOME;
    if (realHome.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realHome.USERPROFILE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pool version classification is exclusive across lifecycle, update capability and progress', () => {
  const base = { connected: true, auto_update: true, release: { version: '1.0.0', upgrade: null } };
  const classify = (over: Partial<PoolVersionFacts>) => poolMemberVersion({ ...base, ...over }, '1.1.0');
  const upgrading = (state: 'waiting' | 'failed', target = '1.1.0') => ({ version: '1.0.0', upgrade: { target, state, detail: 'busy' } });
  assert.equal(classify({ left_at: 'now' }), null);
  for (const inactive of [{ connected: false }, { drain_at: 'now' }]) {
    assert.equal(classify({ ...inactive, release: upgrading('failed') }), 'inactive');
  }
  assert.equal(classify({ release: null }), 'unreported');
  assert.equal(classify({ release: { ...base.release, version: '1.1.0' } }), 'synced');
  assert.equal(classify({ release: upgrading('failed') }), 'failed');
  assert.equal(classify({ release: upgrading('waiting') }), 'waiting');
  assert.equal(classify({ release: upgrading('waiting', '1.0.1') }), 'pending');
  assert.equal(classify({}), 'pending');
  assert.equal(classify({ auto_update: false }), 'behind_compat');
  assert.equal(poolMemberVersion({ ...base, auto_update: false }, '1.1'), 'behind_compat', 'checkout version omits patch');
  assert.equal(poolMemberVersion({ ...base, auto_update: false }, '1.0'), 'check', 'same series without a patch is ambiguous');
  assert.equal(classify({ connected: false, release: null, protocol_mismatch: true }), 'protocol_mismatch', '426 refusal before poll marks protocol_mismatch');
  assert.equal(classify({ drain_at: 'now', protocol_mismatch: true }), 'inactive', 'draining takes precedence over protocol mismatch');
  assert.equal(classify({ left_at: 'now', protocol_mismatch: true }), null);
  assert.equal(poolVersionNeedsAction('failed'), true);
  assert.equal(poolVersionNeedsAction('protocol_mismatch'), true);
  assert.equal(poolVersionNeedsAction('behind_compat'), false);
  assert.equal(classify({ auto_update: null }), 'check');
  assert.equal(classify({ release: { ...base.release, version: '2.0.0' } }), 'check');
});

test('pendingUnfinishedTasks excludes running while retirePoolNode safety gate still blocks on running tasks', (t) => {
  const f = fixture(t);
  const { token } = f.ledger.nodePools.createPool({
    id: 'compute',
    name: 'Compute Pool',
    max_nodes: null,
    trust_local_executors: ['claude'],
  }, USER);
  const machine = f.ledger.redeemPoolJoin({
    poolId: 'compute',
    poolToken: token,
    claimHash: hashOf('9'.repeat(64)),
    facts: { node_id: '9'.repeat(32), name: 'pod-run', hostname: 'pod-run.local', platform: 'linux x64' },
    machineId: 'pod-run',
    tokenHash: hashOf('8'.repeat(64)),
    ephemeral: true,
  }, USER);
  const task = f.ledger.createTask({ projectId: f.projectId, title: '运行中的任务', goal: '跑着', poolId: 'compute' }, USER);
  f.ledger.queueTask(task.id, USER);
  const poolLogin = f.ledger.listPoolLocalLogins().find((l) => l.id === poolLoginId('compute', 'claude'))!;
  const run = f.ledger.createRun(task.id, {
    login: poolLogin,
    machine,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
    expectedRevision: task.revision,
  }, USER);
  f.ledger.markRunRunning(run.id);

  const raw = f.ledger.nodePools.unfinishedTasksOnMachine(machine.id);
  assert.equal(raw.length, 1);
  assert.equal(raw[0]!.state, 'running');
  assert.deepEqual(pendingUnfinishedTasks(raw), [], 'running task excluded from warning badge count');
  assert.deepEqual(
    pendingUnfinishedTasks([
      ...raw,
      { task_id: 't-ready', title: '待验收', state: 'ready', project_id: f.projectId },
      { task_id: 't-wait', title: '等人', state: 'waiting_person', project_id: f.projectId },
    ]).map((item) => item.task_id),
    ['t-ready', 't-wait'],
  );

  // Safety gate MUST still block on running tasks when force is omitted.
  assert.throws(
    () => f.ledger.retirePoolNode(machine.id, { force: false }, USER),
    /安全拦截.*未收口任务.*运行中的任务/,
  );
  assert.equal(poolStatusTone({ online_nodes: 1, queued_tasks: 0 }), 'success');
  assert.equal(poolStatusTone({ online_nodes: 0, queued_tasks: 2 }), 'waiting');
  assert.equal(poolStatusTone({ online_nodes: 0, queued_tasks: 0 }), 'ended');
});

test('serviceObservationText distinguishes online unmanaged process from offline stopped service', () => {
  const unit = { role: 'node' as const, manager: 'systemd' as const, entry: 'tycho-node', installed: true, enabled: true, running: false, main_pid: null };
  assert.equal(isUnmanagedOnlineService(unit, true), true);
  assert.equal(isUnmanagedOnlineService(unit, false), false);
  assert.match(serviceObservationText(unit, { connected: true }), /非 systemd 托管进程在线（开机自启未接管）/);
  assert.match(serviceObservationText(unit, { connected: false }), /已安装，未运行/);
  const broken = { ...unit, problem: { kind: 'permission_error' as const, message: '无权限' } };
  assert.equal(isUnmanagedOnlineService(broken, true), false);
  assert.match(serviceObservationText(broken, { connected: true }), /无权限/);
});

test('confirmMachineRetained records external retention in change table without schema bump or mutating destroyed_at', async (t) => {
  const app = await consoleApp(t);
  const createRes = await app.send('POST', '/api/pools', { id: 'shared', name: '共享常驻池', max_nodes: null });
  assert.equal(createRes.status, 201);
  const { token } = await createRes.json() as { token: string };
  const joinRes = await fetch(`${app.url}/api/node/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL,
      facts: { node_id: '7'.repeat(32), name: 'shared-box-1', hostname: 'shared-box-1', platform: 'linux' },
      pool_join: { pool_id: 'shared', token, secret: '6'.repeat(64), ephemeral: false, external_id: 'shared-persistent-1' },
    }),
  });
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json() as { token: string };

  // Cannot mark retained before the node has retired/left.
  const tooEarly = await app.send('POST', '/api/machines/shared-box-1/retained', {});
  assert.equal(tooEarly.status, 400);

  // Non-ephemeral pool node sets `drain_at` via retire before `/api/node/leave` ends registration.
  const retired = await app.send('POST', '/api/machines/shared-box-1/retire', { reason: '仅退池保留共享容器' });
  assert.equal(retired.status, 200);
  const left = await fetch(`${app.url}/api/node/leave`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${joined.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: NODE_PROTOCOL }),
  });
  assert.equal(left.status, 200);

  const first = await app.send('POST', '/api/machines/shared-box-1/retained', {});
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { ok: boolean; retained_at: string; retained_by: string };
  assert.equal(firstBody.ok, true);
  assert.ok(firstBody.retained_at);

  // Idempotent on repeat call (same timestamp, no duplicate row).
  const second = await app.send('POST', '/api/machines/shared-box-1/retained', {});
  assert.equal(second.status, 200);
  const secondBody = await second.json() as { retained_at: string };
  assert.equal(secondBody.retained_at, firstBody.retained_at);

  const page = await (await app.get('/api/machines')).json() as {
    machines: { id: string; node: { ends: { destroyed_at: string | null; retained_at: string | null; retained_by: string | null; left_reason: string | null } } }[];
  };
  const box = page.machines.find((m) => m.id === 'shared-box-1')!;
  assert.equal(box.node.ends.destroyed_at, null, 'retained instance must NOT falsify destroyed_at');
  assert.equal(box.node.ends.left_reason, 'leave', 'left_reason must stay intact');
  assert.equal(box.node.ends.retained_at, firstBody.retained_at);
  assert.equal(box.node.ends.retained_by, firstBody.retained_by);

  // If destroyed later, destroyed succeeds and subsequent retained is refused.
  const dest = await app.send('POST', '/api/machines/shared-box-1/destroyed', {});
  assert.equal(dest.status, 200);
  const afterDest = await app.send('POST', '/api/machines/shared-box-1/retained', {});
  assert.equal(afterDest.status, 400);
});

test('pool provider_binding persists cleanly, redacts secretRef in responses and audit, and validates malformed patches', async (t) => {
  const app = await consoleApp(t);
  const secret = 'vault://node-pool-secret-999';
  const made = await app.send('POST', '/api/pools', {
    id: 'bound-pool',
    name: 'Bound Pool',
    provider_binding: { kind: 'custom-vendor', config: { region: 'cn-hz' }, secret_ref: secret },
  });
  assert.equal(made.status, 201);
  const madeText = await made.text();
  assert.equal(madeText.includes(secret), false);
  const madeBody = JSON.parse(madeText) as {
    pool: { provider: { status: string; kind: string; has_secret: boolean; config_keys: string[] } };
  };
  assert.equal(madeBody.pool.provider.status, 'unsupported_kind');
  assert.equal(madeBody.pool.provider.kind, 'custom-vendor');
  assert.equal(madeBody.pool.provider.has_secret, true);
  assert.deepEqual(madeBody.pool.provider.config_keys, ['region']);

  // Clearing provider_binding via PUT returns `unconfigured`.
  const cleared = await app.send('PUT', '/api/pools/bound-pool', { provider_binding: null });
  assert.equal(cleared.status, 200);
  const clearedBody = await cleared.json() as { pool: { provider: { status: string; has_secret: boolean } } };
  assert.equal(clearedBody.pool.provider.status, 'unconfigured');
  assert.equal(clearedBody.pool.provider.has_secret, false);

  // Invalid kind rejected with 400 without echoing secret.
  const invalid = await app.send('PUT', '/api/pools/bound-pool', {
    provider_binding: { kind: 'INVALID KIND', secret_ref: secret },
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.text()).includes(secret), false);
});

test('deleting an empty pool rechecks tracked instances inside the delete request', async t => {
  const app = await consoleApp(t);
  await app.send('POST', '/api/pools', { id: 'managed', name: '受管池' });
  app.f.db().run(`INSERT INTO compute_instance(resource_uid,pool_id,state,revision,observed_at,needs_verification)
    VALUES ('vm-one','managed','parked',0,?,0)`, new Date().toISOString());
  assert.equal((await app.send('DELETE', '/api/pools/managed?empty=1')).status, 409);
  assert.ok(app.f.ledger.nodePools.getPool('managed'));
  app.f.db().run("UPDATE compute_instance SET state='destroyed' WHERE resource_uid='vm-one'");
  assert.equal((await app.send('DELETE', '/api/pools/managed?empty=1')).status, 200);
});
