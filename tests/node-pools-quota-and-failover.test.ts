// Guards NodePool first-class virtual logins (`pool:<id>:<executor>`), member identity & quota
// aggregation, cross-login quotaOwner headroom failover, pool sign-in isolation, static-config
// rejection guards across HTTP/Ledger/Leads, deletePool deep cleanup, and ExecutorUpdates filtering.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createAccounts } from '../service/accounts.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { createSignIns } from '../service/sign-ins.ts';
import { poolLoginId } from '../shared/node-pools.ts';
import { NODE_PROTOCOL, type NodeExecutorReport } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { DISPATCH_TUNED, fixture, NODES_TUNED, USER } from './helpers.ts';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const ownerOf = (label: string): string => `v1:${hashOf(label)}`;

function joinPoolNode(
  f: ReturnType<typeof fixture>,
  opts: { poolId: string; token: string; machineId: string; ephemeral?: boolean },
) {
  return f.ledger.redeemPoolJoin({
    poolId: opts.poolId,
    poolToken: opts.token,
    claimHash: hashOf(`claim-${opts.machineId}`),
    facts: {
      node_id: hashOf(`node-${opts.machineId}`).slice(0, 32),
      name: opts.machineId,
      hostname: `${opts.machineId}.local`,
      platform: 'linux x64',
    },
    machineId: opts.machineId,
    tokenHash: hashOf(`tok-${opts.machineId}`),
    ephemeral: opts.ephemeral ?? true,
    transport: 'direct',
  }, USER);
}

async function reportFromNode(
  nodes: ReturnType<typeof createNodes>,
  machineId: string,
  executors: NodeExecutorReport,
  signal: AbortSignal,
): Promise<Promise<unknown>> {
  const pollPromise = nodes.poll(machineId, {
    runs: [],
    facts: {
      node_id: hashOf(`node-${machineId}`).slice(0, 32),
      name: machineId,
      hostname: `${machineId}.local`,
      platform: 'linux x64',
    },
    executors,
  }, signal);
  // Allow synchronous poll ingestion to commit before returning.
  await new Promise((r) => setImmediate(r));
  return pollPromise;
}

test('Nodes poll aggregates pool member identity & quota into pool:<id>:<exec> without quotaGeneration churn or machine_login sprawl', async (t) => {
  const f = fixture(t);
  const { token } = f.ledger.nodePools.createPool({
    id: 'cluster',
    name: '研究集群算力池',
    max_nodes: null,
    trust_local_executors: ['codex', 'gemini'],
  }, USER);

  // Even a non-ephemeral (`ephemeral: false`) pool node MUST NOT create per-machine `machine_login` rows!
  const beforeMl = f.ledger.listMachineLogins().length;
  joinPoolNode(f, { poolId: 'cluster', token, machineId: 'cluster-dev', ephemeral: false });
  joinPoolNode(f, { poolId: 'cluster', token, machineId: 'cluster-res', ephemeral: true });

  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, pollHoldMs: () => 50 });
  const abort = new AbortController();
  t.after(() => abort.abort());

  const nowIso = new Date().toISOString();
  const future5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 5 * 86_400_000).toISOString();

  // Member 1 reports signed-in codex + gemini with identity + quota.
  const p1 = await reportFromNode(nodes, 'cluster-dev', {
    at: nowIso,
    executors: [
      {
        executor: 'codex',
        installed: true,
        version: '0.162.0',
        logged_in: true,
        identity: { accountLabel: 'alice@g***.com', planLabel: 'Pro', quotaOwner: ownerOf('alice') },
        quota: {
          at: nowIso,
          windows: [
            { window: 'five_hour', used: 0.4, resets_at: future5h },
            { window: 'seven_day', used: 0.25, resets_at: future7d },
          ],
        },
      },
      {
        executor: 'gemini',
        installed: true,
        version: '0.5.0',
        logged_in: true,
        identity: { accountLabel: 'alice@g***.com', planLabel: 'Ultra', quotaOwner: ownerOf('alice') },
        quota: {
          at: nowIso,
          windows: [{ window: 'five_hour', used: 0.15, resets_at: future5h }],
        },
      },
    ],
  }, abort.signal);

  // Zero machine_login rows created even though cluster-dev joined with ephemeral: false!
  assert.equal(f.ledger.listMachineLogins().length, beforeMl);

  const codexPoolId = poolLoginId('cluster', 'codex');
  const codexState1 = f.ledger.loginState(codexPoolId);
  assert.equal(codexState1.identity.accountLabel, 'alice@g***.com');
  assert.equal(codexState1.identity.quotaOwner, ownerOf('alice'));
  assert.equal(codexState1.usage.find((u) => u.window === 'five_hour')?.used, 0.4);
  const gen1 = f.ledger.quotaGeneration(codexPoolId);

  // Member 2 reports SAME subscription identity with fresher quota -> generation stays stable (no churn!).
  const fresherIso = new Date(Date.now() + 5_000).toISOString();
  const p2 = await reportFromNode(nodes, 'cluster-res', {
    at: fresherIso,
    executors: [
      {
        executor: 'codex',
        installed: true,
        version: '0.162.0',
        logged_in: true,
        identity: { accountLabel: 'alice@g***.com', planLabel: 'Pro', quotaOwner: ownerOf('alice') },
        quota: {
          at: fresherIso,
          windows: [
            { window: 'five_hour', used: 0.45, resets_at: future5h },
            { window: 'seven_day', used: 0.28, resets_at: future7d },
          ],
        },
      },
      // Member 2 signed into a DIFFERENT gemini account -> heterogeneous pool picks best headroom & clears single accountLabel.
      {
        executor: 'gemini',
        installed: true,
        version: '0.5.0',
        logged_in: true,
        identity: { accountLabel: 'bob@g***.com', planLabel: 'Ultra', quotaOwner: ownerOf('bob') },
        quota: {
          at: fresherIso,
          windows: [{ window: 'five_hour', used: 0.05, resets_at: future5h }],
        },
      },
    ],
  }, abort.signal);

  const codexState2 = f.ledger.loginState(codexPoolId);
  assert.equal(codexState2.usage.find((u) => u.window === 'five_hour')?.used, 0.45);
  assert.equal(f.ledger.quotaGeneration(codexPoolId), gen1, 'same-identity pool updates must not churn quotaGeneration');

  const geminiPoolId = poolLoginId('cluster', 'gemini');
  const geminiState = f.ledger.loginState(geminiPoolId);
  // Heterogeneous members pick best-headroom (used: 0.05 < 0.15) and clear single accountLabel.
  assert.equal(geminiState.usage.find((u) => u.window === 'five_hour')?.used, 0.05);
  assert.equal(geminiState.identity.accountLabel, undefined);

  // Pool auth refusal (via settleRun auth failure) and recovery (`signedInAgain`).
  const tAuth = f.ledger.createTask({ projectId: f.projectId, title: 'Auth refusal test', goal: 'g', roleId: 'implement', poolId: 'cluster' }, USER);
  f.ledger.queueTask(tAuth.id, USER);
  const poolCodexLogin = f.ledger.listPoolLocalLogins().find((l) => l.id === codexPoolId)!;
  const clusterDevMachine = f.ledger.getMachine('cluster-dev')!;
  const authRun = f.ledger.createRun(
    tAuth.id,
    {
      login: poolCodexLogin,
      machine: clusterDevMachine,
      snapshot: { executor: 'codex', timeout_ms: 60_000, quota_generation: f.ledger.quotaGeneration(codexPoolId) },
      expectedRevision: 1,
    },
    USER,
  );
  f.ledger.settleRun(authRun.id, 1, null, { kind: 'auth' });
  assert.ok(f.ledger.loginState(codexPoolId).auth_failed_at, 'auth-failed pool run must record auth_failed_at on pool:<id>:<exec>');
  const p3 = await reportFromNode(nodes, 'cluster-dev', {
    at: new Date(Date.now() + 10_000).toISOString(),
    executors: [{ executor: 'codex', installed: true, version: '0.162.0', logged_in: true }],
  }, abort.signal);
  assert.equal(f.ledger.loginState(codexPoolId).auth_failed_at, null, 're-signed-in pool member clears pool auth refusal');

  abort.abort();
  await Promise.allSettled([p1, p2, p3]);
});

test('Dispatcher cross-login quotaOwner headroom propagation triggers P1->P2 failover on pool:cluster:codex when centralized codex is exhausted', async (t) => {
  const f = fixture(t);
  const accounts = createAccounts({ ledger: f.ledger, dataDir: f.dir, executors: ADAPTERS });
  const machines = createMachines({ ledger: f.ledger });
  const logins = createLogins({ accounts, ledger: f.ledger, executors: ADAPTERS });

  // Create centralized codex account (with OAuth credential ref) sharing the SAME quotaOwner as pool:cluster:codex, at 99% usage.
  const codexAccId = 'acc-codex-shared';
  f.ledger.putAccount({
    id: codexAccId,
    name: 'codex 账号',
    executor: 'codex',
    tiers: { execute: { kind: 'content', text: 'model = "gpt-5"\n' } },
  }, USER, 'oauth-codex-shared');
  const future5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const sharedOwner = ownerOf('shared-codex-owner');
  f.ledger.noteIdentity(codexAccId, { accountLabel: 'xaine@g***.com', quotaOwner: sharedOwner });
  f.ledger.noteUsage(codexAccId, [{ window: 'five_hour', used: 0.99, resetsAt: future5h }], 'oauth-codex-shared');

  // Create compute pool with trusted codex + gemini, join 1 online node.
  const { token } = f.ledger.nodePools.createPool({
    id: 'cluster',
    name: '研究集群算力池',
    max_nodes: null,
    trust_local_executors: ['codex', 'gemini'],
  }, USER);
  joinPoolNode(f, { poolId: 'cluster', token, machineId: 'cluster-dev', ephemeral: true });

  const poolCodexId = poolLoginId('cluster', 'codex');
  const poolGeminiId = poolLoginId('cluster', 'gemini');
  // pool:cluster:codex has the SAME quotaOwner (even if its own cached usage hasn't refreshed yet!).
  f.ledger.noteIdentity(poolCodexId, { accountLabel: 'xaine@g***.com', quotaOwner: sharedOwner });
  f.ledger.noteUsage(poolCodexId, [{ window: 'five_hour', used: 0.1, resetsAt: future5h }], null);
  f.ledger.noteUsage(poolGeminiId, [{ window: 'five_hour', used: 0.1, resetsAt: future5h }], null);

  // Put pool:cluster:codex in P1 and pool:cluster:gemini in P2.
  f.ledger.setTierDispatchSlots('execute', { p1: [poolCodexId], p2: [poolGeminiId], off: [] });

  const startedLogins: string[] = [];
  const dispatcher = createDispatcher({
    ledger: f.ledger,
    dataDir: f.dir,
    logins,
    machines,
    executors: ADAPTERS,
    runTimeoutMs: () => 60_000,
    ...DISPATCH_TUNED,
    usageWarnAt: () => 0.85,
    connected: () => true,
    outputReady: () => true,
    reported: (_machineId: string, exec: string) => ({
      executor: exec,
      installed: true,
      version: '1.0.0',
      logged_in: true,
    }),
    runner: {
      findMachine: async (_login: unknown, offered: readonly unknown[]) => offered[0],
      launch: async (run: { id: string; login_id?: string | null }) => {
        startedLogins.push(run.login_id ?? f.ledger.getRun(run.id).login_id ?? '');
      },
      watch: async () => new Promise(() => {}),
      inspect: async () => ({ state: 'running' }),
      stop: async () => {},
      clear: async () => {},
      events: () => [],
      interrupt: async () => 'ended',
      abandon: async () => {},
      sweep: async () => {},
      lostCandidates: () => [],
      continueLost: async () => {},
    } as never,
  });

  // Create a task pinned to pool `cluster` and run one dispatch pass.
  const task = f.ledger.createTask({
    projectId: f.projectId,
    title: '验证共享额度故障转移',
    goal: '应避开已耗尽的 codex 并自动切到 P2 gemini',
    roleId: 'implement',
    poolId: 'cluster',
  }, USER);
  f.ledger.queueTask(task.id, USER);
  assert.ok(task.id);
  await dispatcher.tick();
  assert.deepEqual(startedLogins, [poolGeminiId], 'cross-login quotaOwner exhaustion must force P1 codex -> P2 gemini failover');
});

test('HTTP & Ledger contracts: pool_logins in /api/accounts & /api/quota, static-config 400 rejections, deletePool deep cleanup, and ExecutorUpdates filtering', async (t) => {
  const f = fixture(t);
  const { token } = f.ledger.nodePools.createPool({
    id: 'gpu',
    name: 'GPU 池',
    max_nodes: null,
    trust_local_executors: ['codex', 'gemini'],
  }, USER);
  f.ledger.joinMachine({
    id: 'perm-1',
    host: 'perm-1.local',
    nodeId: hashOf('perm-1').slice(0, 32),
    platform: 'linux x64',
    tokenHash: hashOf('tok-perm-1'),
    source: null,
    ephemeral: false,
  }, USER);
  const perm = f.ledger.getMachine('perm-1')!;
  const poolNode = joinPoolNode(f, { poolId: 'gpu', token, machineId: 'gpu-pod-1', ephemeral: true });

  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, pollHoldMs: () => 50 });
  const abort = new AbortController();
  t.after(() => abort.abort());

  // Keep gpu-pod-1 online with reported gemini identity + quota.
  const pPool = await reportFromNode(nodes, 'gpu-pod-1', {
    at: new Date().toISOString(),
    executors: [
      {
        executor: 'gemini',
        installed: true,
        version: '0.5.0',
        logged_in: true,
        identity: { accountLabel: 'pool@g***.com', planLabel: 'Ultra', quotaOwner: ownerOf('pool-gem') },
        quota: { at: new Date().toISOString(), windows: [{ window: 'five_hour', used: 0.2, resets_at: new Date(Date.now() + 3_600_000).toISOString() }] },
      },
    ],
  }, abort.signal);

  const app = await consoleApp(t, { f, nodes });

  // 1. GET /api/accounts returns first-class `pool_logins` with aggregated identity, readiness, and quota.
  const acctRes = await app.send('GET', '/api/accounts');
  assert.equal(acctRes.status, 200);
  const acctBody = await acctRes.json() as { pool_logins: { id: string; pool_id: string; account_label: string | null; status: { usage: { window: string; used: number }[] } }[] };
  const poolGem = acctBody.pool_logins.find((p) => p.id === poolLoginId('gpu', 'gemini'));
  assert.ok(poolGem, 'GET /api/accounts must expose pool_logins');
  assert.equal(poolGem.account_label, 'pool@g***.com');
  assert.equal(poolGem.status.usage[0]?.used, 0.2);

  // 2. GET /api/quota includes pool logins & POST /api/logins/pool:gpu:gemini/retry works.
  const quotaRes = await app.send('GET', '/api/quota');
  assert.equal(quotaRes.status, 200);
  const quotaBody = await quotaRes.json() as { logins: { login_id: string }[] };
  assert.ok(quotaBody.logins.some((l) => l.login_id === poolLoginId('gpu', 'gemini')));

  f.ledger.restRouterLogin(poolLoginId('gpu', 'gemini'), { message: '429' }, null, null);
  const retryRes = await app.send('POST', `/api/logins/${encodeURIComponent(poolLoginId('gpu', 'gemini'))}/retry`, {});
  assert.equal(retryRes.status, 200);
  assert.equal(f.ledger.loginState(poolLoginId('gpu', 'gemini')).rest_until, null);

  // 3. Static-config rejection guards (all MUST fail with 400 — never silently accept pool/ephemeral nodes or empty project_ids!).
  const emptyProjPool = await app.send('POST', '/api/pools', { id: 'bad-pool', name: 'Bad', project_ids: [] });
  assert.equal(emptyProjPool.status, 400, 'project_ids: [] must return 400 (never silently elevate to all projects)');

  const poolNodeInProj = await app.send('PUT', `/api/projects/${f.projectId}`, { machines: [poolNode.uid] });
  assert.equal(poolNodeInProj.status, 400, 'adding a pool node to project allowed machines must return 400');

  const poolNodeInFolder = await app.send('PUT', `/api/projects/${f.projectId}`, {
    sources: [{ kind: 'folder', machine_uid: poolNode.uid, path: '/tmp/repo' }],
  });
  assert.equal(poolNodeInFolder.status, 400, 'binding a folder code source to a pool node must return 400');

  const poolNodeLoginPut = await app.send('PUT', `/api/machines/${poolNode.uid}/logins/gemini`, {
    tiers: { execute: { kind: 'content', text: '' } },
  });
  assert.equal(poolNodeLoginPut.status, 400, 'PUT /api/machines/:uid/logins/:executor on a pool node must return 400');

  const poolNodeInLead = await app.send('POST', `/api/projects/${f.projectId}/leads`, {
    name: '非法分管',
    charter: '测试拒绝池节点托管',
    placement_mode: 'machine',
    placement_machines: [poolNode.id],
  });
  assert.equal(poolNodeInLead.status, 400, 'Domain Lead placement_machines must reject pool nodes with 400');

  const badDefaultPool = await app.send('POST', `/api/projects/${f.projectId}/leads`, {
    name: '非法默认池分管',
    charter: '测试拒绝不存在的默认池',
    default_pool_id: 'no-such-pool',
  });
  assert.equal(badDefaultPool.status, 400, 'Domain Lead default_pool_id must validate pool existence');

  // 4. GET /api/knowledge omits pool nodes from machine scopes.
  const knowRes = await app.send('GET', '/api/knowledge');
  assert.equal(knowRes.status, 200);
  const knowBody = await knowRes.json() as { machines?: { id: string }[] };
  if (knowBody.machines) {
    assert.ok(knowBody.machines.some((m) => m.id === perm.id));
    assert.equal(knowBody.machines.some((m) => m.id === poolNode.id), false, 'GET /api/knowledge must exclude pool nodes');
  }

  // 5. ExecutorUpdates bulk trigger skips pool & ephemeral nodes.
  const machinesSvc = createMachines({ ledger: f.ledger });
  const updates = createExecutorUpdates({
    ledger: f.ledger,
    machines: machinesSvc,
    nodes,
    now: () => Date.now(),
  });
  const updateJobs = updates.triggerUpdate({ executor: 'gemini' });
  assert.equal(updateJobs.some((j) => j.machine_id === poolNode.id), false, 'ExecutorUpdates bulk update must skip pool nodes');

  // 6. SignIns refuses starting sign-in on a pool node that has an active run under pool:<id>:<exec>.
  const tRun = f.ledger.createTask({ projectId: f.projectId, title: 'Pool active run', goal: 'g', roleId: 'implement', poolId: 'gpu' }, USER);
  f.ledger.queueTask(tRun.id, USER);
  const poolGemLogin = f.ledger.listPoolLocalLogins().find((l) => l.id === poolLoginId('gpu', 'gemini'))!;
  f.ledger.createRun(
    tRun.id,
    { login: poolGemLogin, machine: poolNode, snapshot: { executor: 'gemini', timeout_ms: 60_000 }, expectedRevision: 1 },
    USER,
  );
  const signIns = createSignIns({
    ledger: f.ledger,
    nodes,
    executors: ADAPTERS,
    limitMs: () => 60_000,
    graceMs: () => 10_000,
    log: () => {},
  });
  assert.throws(
    () => signIns.start(poolNode.id, 'gemini', poolNode.uid),
    /在跑|正在跑|执行/,
    'SignIns must block while pool:<id>:<exec> has an active run on that pool node',
  );

  // 7. deletePool scrubs login_state, dispatch_slots_v1, project.logins_json, and marks remaining rows left.
  f.ledger.setTierDispatchSlots('execute', { p1: [poolLoginId('gpu', 'gemini')], p2: [], off: [] });
  const putProjRes = await app.send('PUT', `/api/projects/${f.projectId}`, { logins: [poolLoginId('gpu', 'gemini')], login_mode: 'selected' });
  assert.equal(putProjRes.status, 200);
  const activeRun = f.ledger.listActiveRuns()[0]!;
  f.ledger.settleRun(activeRun.id, 0, { status: 'done', summary: 'ok' });
  f.ledger.retirePoolNode(poolNode.id, { force: true }, USER);
  f.ledger.nodePools.deletePool('gpu', USER);

  assert.equal(f.ledger.dispatchSlots()?.execute?.p1.includes(poolLoginId('gpu', 'gemini')), false, 'deletePool must scrub dispatch_slots_v1');
  assert.equal(f.ledger.getProject(f.projectId).logins_json.includes(poolLoginId('gpu', 'gemini')), false, 'deletePool must scrub project.logins_json');
  assert.equal(f.ledger.listPoolLocalLogins().some((l) => l.poolId === 'gpu'), false);
  const residual = f.ledger.listMachines().find((m) => m.uid === poolNode.uid);
  assert.ok(!residual || (residual.ephemeral && residual.leftAt !== null), 'deleted pool members must never leak into permanent machines');

  abort.abort();
  await Promise.allSettled([pPool]);
  assert.ok(NODE_PROTOCOL);
});
