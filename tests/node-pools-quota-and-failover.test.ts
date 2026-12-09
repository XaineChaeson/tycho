// Guards NodePool first-class virtual logins (`pool:<id>:<executor>`), member identity & quota
// aggregation, cross-login quotaOwner headroom failover, pool sign-in isolation, static-config
// rejection guards across HTTP/Ledger/Leads, deletePool deep cleanup, and ExecutorUpdates filtering.
import './guard.ts';
import { NEEDS_LOGIN_TEXT } from '../shared/labels.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createAccounts } from '../service/accounts.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { LedgerOptions, RunRow } from '../service/ledger.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { createSignIns } from '../service/sign-ins.ts';
import { poolLoginId } from '../shared/node-pools.ts';
import { NODE_PROTOCOL, type NodeExecutorReport } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { content, DISPATCH_TUNED, fixture, NODES_TUNED, RUN_LIMIT_MS, USER } from './helpers.ts';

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

test('a persisted early retry uses the physical pool even when another pool can run it', (t) => {
  const f = fixture(t);
  for (const id of ['pool-a', 'pool-b']) {
    const { token } = f.ledger.nodePools.createPool({ id, name: id, trust_local_executors: ['gemini'] }, USER);
    joinPoolNode(f, { poolId: id, token, machineId: id + '-node' });
  }
  f.ledger.putAccount({ id: 'managed', name: 'managed', executor: 'codex', tiers: { standard: content('model="m"') } }, USER, 'managed-ref');
  const a = poolLoginId('pool-a', 'gemini');
  const b = poolLoginId('pool-b', 'gemini');
  const login = (id: string) => f.ledger.listPoolLocalLogins().find((entry) => entry.id === id)!;
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'retry', goal: 'retry' }, USER);
  f.ledger.queueTask(task.id, USER);
  const first = f.ledger.createRun(task.id, { login: f.ledger.getAccount('managed')!, machine: f.ledger.getMachine('pool-a-node')!,
    snapshot: { timeout_ms: RUN_LIMIT_MS }, expectedRevision: task.revision }, USER);
  f.ledger.settleRun(first.id, 127, null, { workerNotStarted: 'spawn failed' });
  const restored = f.open();
  const queued = restored.getTask(task.id);
  assert.deepEqual(restored.earlyFailoverPlacement(queued), { runId: first.id, poolId: 'pool-a', loginIds: [a] });
  assert.throws(() => restored.createRun(task.id, { login: login(b), machine: f.ledger.getMachine('pool-b-node')!,
    snapshot: { timeout_ms: RUN_LIMIT_MS }, expectedRevision: task.revision, failoverOf: first.id }, USER), /算力池/);
  const next = restored.createRun(task.id, { login: login(a), machine: f.ledger.getMachine('pool-a-node')!,
    snapshot: { timeout_ms: RUN_LIMIT_MS }, expectedRevision: task.revision, failoverOf: first.id }, USER);
  assert.equal(JSON.parse(next.snapshot_json).early_failover_of, first.id);
  assert.equal(JSON.parse(next.snapshot_json).placement_pool_id, 'pool-a');
});

const legacyErrors = {
  'legacy source': '没能把仓库 git@github.com:example/repo.git 克隆到任务目录里：connection reset：这一轮没有开工',
  'bridge checkout': '远端签出这一轮的代码失败',
  'bridge folder': '远端文件夹不存在：/workspace',
  'unknown phase': 'remote operation failed',
};
for (const scenario of ['no capability', 'all offline', 'no executor report', 'skip old', 'no token', 'source', 'workspace', 'permissions',
  'offline backup', 'incapable backup', 'folder', 'lost upload', ...Object.keys(legacyErrors)]) {
  test(`pool dispatch with a preferred machine: ${scenario}`, async (t) => {
    let available: LedgerOptions['sourceFailoverAvailable'];
    const f = fixture(t, { sourceFailoverAvailable: (...args) => available!(...args) });
    const { token } = f.ledger.nodePools.createPool({ id: 'workers', name: 'Workers', trust_local_executors: ['codex', 'gemini'] }, USER);
    for (const id of ['preferred', 'backup']) joinPoolNode(f, { poolId: 'workers', token, machineId: id });
    const preferred = f.ledger.getMachine(scenario === 'folder' ? f.login.machine.id : 'preferred')!;
    f.ledger.setProjectSources(f.projectId, [scenario === 'folder'
      ? { kind: 'folder', machine_uid: preferred.uid, path: '/workspace' }
      : { kind: 'repo', url: 'git@github.com:example/repo.git' }], USER);
    const accounts = createAccounts({ ledger: f.ledger, dataDir: f.dir, executors: ADAPTERS });
    const launched: RunRow[] = [];
    const connected = (id: string) => scenario !== 'all offline' && (scenario !== 'offline backup' || id !== 'backup');
    const dispatcher = createDispatcher({
      ledger: f.ledger, machines: createMachines({ ledger: f.ledger }), executors: ADAPTERS,
      logins: createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS }),
      runTimeoutMs: () => RUN_LIMIT_MS, ...DISPATCH_TUNED,
      connected, reported: scenario === 'no executor report' ? () => null : DISPATCH_TUNED.reported,
      hasGitHubToken: () => scenario !== 'no token',
      supportsGitHubHttpsFetch: id => {
        if (['no capability', 'no token', 'all offline'].includes(scenario)) return false;
        if (scenario === 'skip old') return id === 'backup';
        return scenario !== 'incapable backup' || id !== 'backup';
      },
      runner: {
        findMachine: async (_login, offered) => offered.find(machine => connected(machine.id)),
        launch: async run => { launched.push(run); }, watch: async () => {}, lostCandidates: () => [],
        presume: async () => 'unknown', sweep: async () => {},
      },
    });
    available = dispatcher.sourceFailoverAvailable;
    const task = f.ledger.createTask({ projectId: f.projectId, title: 'work', goal: 'work',
      ...(scenario === 'folder' ? { loginId: f.login.login.id } : { poolId: 'workers', preferMachineId: preferred.id }),
      ...(scenario === 'source' ? { loginId: poolLoginId('workers', 'codex') } : {}) }, USER);
    f.ledger.queueTask(task.id, USER);
    await dispatcher.tick();
    if (scenario === 'all offline' || scenario === 'no executor report') {
      assert.deepEqual(launched, []);
      assert.equal(f.task(task.id).state, 'queued');
      return;
    }
    if (scenario === 'no capability') {
      assert.deepEqual(launched, []);
      assert.equal(f.task(task.id).state, 'held');
      assert.match(f.task(task.id).reason!, /0\.2\.61/);
      return;
    }
    const first = launched[0]!;
    assert.equal(first.machine_id, scenario === 'skip old' ? 'backup' : preferred.id);
    if (scenario === 'skip old' || scenario === 'no token') return;
    const legacy = Object.hasOwn(legacyErrors, scenario);
    const error = legacy ? legacyErrors[scenario as keyof typeof legacyErrors]
      : scenario === 'permissions' ? 'Permission denied (publickey)' : 'connection reset';
    f.ledger.settleRun(first.id, 2, null, { workerNotStarted: error,
      ...(legacy ? {} : { workerNotStartedPhase: scenario === 'workspace' ? 'workspace' : 'source' }) });
    if (['permissions', 'offline backup', 'incapable backup', 'folder', 'unknown phase', 'bridge checkout', 'bridge folder'].includes(scenario)) {
      assert.equal(f.task(task.id).state, 'held');
      assert.ok(f.task(task.id).reason!.includes(error));
      assert.equal(f.ledger.earlyFailoverPlacement(f.task(task.id)), undefined);
      return;
    }
    const restored = f.open();
    const placement = restored.earlyFailoverPlacement(restored.getTask(task.id))!;
    assert.deepEqual(placement.excludeMachineUids, [preferred.uid]);
    assert.deepEqual(placement.loginIds, [first.login_id]);
    await dispatcher.tick();
    assert.equal(launched.length, 2);
    const second = launched[1]!;
    assert.equal(second.login_id, first.login_id);
    assert.equal(second.machine_id, 'backup');
    assert.throws(() => restored.rehostRun(second.id, preferred), /排除/);
    if (scenario === 'lost upload') {
      restored.settleRun(second.id, null, null, { kind: 'lost', lost: { basis: 'not_started' } });
      assert.match(f.task(task.id).reason!, /跨机重试/);
      assert.equal(f.task(task.id).wake_at, null);
      assert.deepEqual(restored.fireDueWakes(new Date('2100-01-01')), []);
      await dispatcher.tick();
      assert.equal(launched.length, 2, 'the last cross-machine attempt takes precedence over upload backoff after restart');
    } else {
      f.ledger.settleRun(second.id, 2, null, { workerNotStarted: error, workerNotStartedPhase: 'source' });
    }
    assert.equal(f.task(task.id).state, 'held');
  });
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
  const tAuth = f.ledger.createTask({ projectId: f.projectId, title: 'Auth refusal test', goal: 'g', poolId: 'cluster' }, USER);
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
    tiers: { standard: { kind: 'content', text: 'model = "gpt-5"\n' } },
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
  f.ledger.setTierDispatchSlots('standard', { p1: [poolCodexId], p2: [poolGeminiId], off: [] });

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
    tiers: { standard: { kind: 'content', text: '' } },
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

  // The old GET /api/knowledge (which listed the machines a knowledge entry's scope could name)
  // retired with the SQLite knowledge library (schema v61; tests/migration-v61.test.ts). Pool
  // nodes still cannot enter any static machine scope: the project machine list, folder sources,
  // machine logins and Domain Lead placement above all answer 400 for them.

  // 4. ExecutorUpdates bulk trigger skips pool & ephemeral nodes.
  const machinesSvc = createMachines({ ledger: f.ledger });
  const updates = createExecutorUpdates({
    ledger: f.ledger,
    machines: machinesSvc,
    nodes,
    now: () => Date.now(),
  });
  const updateJobs = updates.triggerUpdate({ executor: 'gemini' });
  assert.equal(updateJobs.some((j) => j.machine_id === poolNode.id), false, 'ExecutorUpdates bulk update must skip pool nodes');

  // 5. SignIns refuses starting sign-in on a pool node that has an active run under pool:<id>:<exec>.
  const tRun = f.ledger.createTask({ projectId: f.projectId, title: 'Pool active run', goal: 'g', poolId: 'gpu' }, USER);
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

  // 6. deletePool scrubs login_state, dispatch_slots, project.logins_json, and marks remaining rows left.
  f.ledger.setTierDispatchSlots('standard', { p1: [poolLoginId('gpu', 'gemini')], p2: [], off: [] });
  const putProjRes = await app.send('PUT', `/api/projects/${f.projectId}`, { logins: [poolLoginId('gpu', 'gemini')], login_mode: 'selected' });
  assert.equal(putProjRes.status, 200);
  const activeRun = f.ledger.listActiveRuns()[0]!;
  f.ledger.settleRun(activeRun.id, 0, { status: 'done', summary: 'ok' });
  f.ledger.retirePoolNode(poolNode.id, { force: true }, USER);
  f.ledger.nodePools.deletePool('gpu', USER);

  assert.equal(f.ledger.dispatchSlots()?.standard?.p1.includes(poolLoginId('gpu', 'gemini')), false, 'deletePool must scrub dispatch_slots');
  assert.equal(f.ledger.getProject(f.projectId).logins_json.includes(poolLoginId('gpu', 'gemini')), false, 'deletePool must scrub project.logins_json');
  assert.equal(f.ledger.listPoolLocalLogins().some((l) => l.poolId === 'gpu'), false);
  const residual = f.ledger.listMachines().find((m) => m.uid === poolNode.uid);
  assert.ok(!residual || (residual.ephemeral && residual.leftAt !== null), 'deleted pool members must never leak into permanent machines');

  abort.abort();
  await Promise.allSettled([pPool]);
  assert.ok(NODE_PROTOCOL);
});

test('Backend Account ⊥ Machine/Pool decoupling: /api/quota deduplicates across pools & routes, unsigned pools stay hidden, and pure account-level dispatch_slots govern pool runs', async (t) => {
  const f = fixture(t);
  const accounts = createAccounts({ ledger: f.ledger, dataDir: f.dir, executors: ADAPTERS });
  const logins = createLogins({ accounts, ledger: f.ledger, executors: ADAPTERS });
  const machines = createMachines({ ledger: f.ledger });
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, pollHoldMs: () => 50 });
  const abort = new AbortController();
  t.after(() => abort.abort());

  // 1. Permanent surfaces: 1 centralized Codex + 1 permanent Gemini + 2 permanent DSH on distinct routes.
  const codexAccId = 'acc-codex-central';
  f.ledger.putAccount({
    id: codexAccId,
    name: 'codex-central',
    executor: 'codex',
    tiers: { light: { kind: 'content', text: 'model = "gpt-5.4"' }, standard: { kind: 'content', text: 'model = "gpt-5.4"' } },
  }, USER, 'oauth-codex-token');
  const codexOwner = ownerOf('shared-codex-sub');
  const gemOwner = ownerOf('shared-gemini-sub');
  const future7d = new Date(Date.now() + 5 * 86_400_000).toISOString();
  f.ledger.noteIdentity(codexAccId, { accountLabel: 'user@g***.com', planLabel: 'promax', quotaOwner: codexOwner });
  f.ledger.noteUsage(codexAccId, [{ window: 'seven_day', used: 0.3, resetsAt: future7d }], 'oauth-codex-token');

  const joinPerm = (id: string) => {
    f.ledger.joinMachine({
      id,
      host: `${id}.local`,
      nodeId: hashOf(id).slice(0, 32),
      platform: 'linux x64',
      tokenHash: hashOf(`tok-${id}`),
      source: null,
      ephemeral: false,
    }, USER);
    return f.ledger.getMachine(id)!;
  };
  const permA = joinPerm('perm-a');
  const permB = joinPerm('perm-b');
  f.ledger.putMachineLogin({ machine: permA.id, executor: 'gemini', tiers: { light: { kind: 'content', text: 'model = "gemini-3-pro"' }, standard: { kind: 'content', text: 'model = "gemini-3-pro"' } } }, USER);
  f.ledger.putMachineLogin({ machine: permA.id, executor: 'dsh', tiers: { light: { kind: 'content', text: 'provider = "lan-gw"' }, standard: { kind: 'content', text: 'provider = "lan-gw"' } } }, USER);
  f.ledger.putMachineLogin({ machine: permB.id, executor: 'dsh', tiers: { light: { kind: 'content', text: 'provider = "deepseek-official"' }, standard: { kind: 'content', text: 'provider = "deepseek-official"' } } }, USER);
  const mlGem = f.ledger.getMachineLogin(permA.id, 'gemini')!;
  const mlDshLan = f.ledger.getMachineLogin(permA.id, 'dsh')!;
  const mlDshOff = f.ledger.getMachineLogin(permB.id, 'dsh')!;
  f.ledger.noteIdentity(mlGem.id, { accountLabel: 'user@g***.com', planLabel: 'Google AI Ultra', quotaOwner: gemOwner });
  f.ledger.noteUsage(mlGem.id, [{ window: 'seven_day', used: 0.2, resetsAt: future7d }], null);
  // Mirror real production behavior: permanent machine's dsh reports quotaOwner + routeLabel,
  // while compute pool pods report routeLabel (`lan-gw`) without quotaOwner -> MUST still bridge into ONE group!
  f.ledger.noteIdentity(mlDshLan.id, { routeLabel: 'lan-gw', quotaOwner: ownerOf('lan-gw-key-1') });
  f.ledger.noteIdentity(mlDshOff.id, { routeLabel: 'deepseek-official', quotaOwner: ownerOf('official-key-1') });

  // 2. Two signed-in Compute Pools running the SAME Codex, Gemini, and DSH (lan-gw), PLUS one unsigned pool.
  const { token: tokCluster } = f.ledger.nodePools.createPool({ id: 'cluster', name: '研究集群算力池', max_nodes: null, trust_local_executors: ['codex', 'gemini', 'dsh'] }, USER);
  const { token: tokProd } = f.ledger.nodePools.createPool({ id: 'prod', name: '生产工作空间算力池', max_nodes: null, trust_local_executors: ['codex', 'gemini', 'dsh'] }, USER);
  const { token: tokEmpty } = f.ledger.nodePools.createPool({ id: 'empty', name: '未登录算力池', max_nodes: null, trust_local_executors: ['codex', 'gemini'] }, USER);

  const podCluster = joinPoolNode(f, { poolId: 'cluster', token: tokCluster, machineId: 'cluster-dev', ephemeral: true });
  const podProd = joinPoolNode(f, { poolId: 'prod', token: tokProd, machineId: 'prod-pod-1', ephemeral: true });
  const podEmpty = joinPoolNode(f, { poolId: 'empty', token: tokEmpty, machineId: 'empty-pod-1', ephemeral: true });

  // Mirror real production CLI probes: codex reports `logged_in: true`, while gemini (`agy`) and
  // dsh have no `loginStatus` subcommand and ALWAYS emit `logged_in: null` alongside identity/quota!
  const signedPoll = {
    at: new Date().toISOString(),
    executors: [
      { executor: 'codex', installed: true, version: '0.170.0', logged_in: true, identity: { accountLabel: 'user@g***.com', planLabel: 'promax', quotaOwner: codexOwner }, quota: { at: new Date().toISOString(), windows: [], error: '旧节点未确认退出' } },
      { executor: 'gemini', installed: true, version: '1.5.21', logged_in: null, identity: { accountLabel: 'user@g***.com', planLabel: 'Google AI Ultra', quotaOwner: gemOwner }, quota: { at: new Date().toISOString(), windows: [{ window: 'seven_day', used: 0.2, resets_at: future7d }] } },
      { executor: 'dsh', installed: true, version: '1.0.0', logged_in: null, identity: { routeLabel: 'lan-gw' } },
    ],
  };
  const unsignedPoll = {
    at: new Date().toISOString(),
    executors: [
      { executor: 'codex', installed: true, version: '0.170.0', logged_in: false },
      { executor: 'gemini', installed: true, version: '1.5.21', logged_in: null },
    ],
  };
  const p1 = await reportFromNode(nodes, podCluster.id, signedPoll, abort.signal);
  const p2 = await reportFromNode(nodes, podProd.id, signedPoll, abort.signal);
  const p3 = await reportFromNode(nodes, podEmpty.id, unsignedPoll, abort.signal);

  const reads: string[] = [];
  let hostNeedsLogin = false;
  const hostReadAt = new Date().toISOString();
  const app = await consoleApp(t, { f, nodes, quota: {
    refusal: account => account.id === codexAccId ? (hostNeedsLogin ? NEEDS_LOGIN_TEXT : undefined) : '没有读取端',
    read: async account => { reads.push(account.id); return { ok: true }; },
    readStale() {},
    state: () => ({ reading: false, tried_at: hostReadAt, failure: null, limited: null, retry_at: null }),
  } });

  // /api/accounts login_groups must collapse ALL 3 Codex, ALL 3 Gemini, and ALL 3 DSH lan-gw logins!
  const acctRes = await app.send('GET', '/api/accounts');
  assert.equal(acctRes.status, 200);
  const acctBody = await acctRes.json() as {
    login_groups: string[][];
    pool_logins: { id: string; pool_id: string; executor: string; signed_in_members: number; online_members: number }[];
  };
  const machRes = await app.send('GET', '/api/machines');
  assert.equal(machRes.status, 200);
  const machBody = await machRes.json() as {
    machines: { id: string; pool_id: string | null; node: { connected: boolean; executors: { executors: { executor: string; auth_state?: string }[] } | null } }[];
  };
  // Hard invariant: Pool header `signed_in_members` MUST equal the count of pool members whose
  // canonical `auth_state === 'signed_in'` (including `logged_in: null` gemini/dsh with identity/quota!).
  for (const pl of acctBody.pool_logins) {
    const members = machBody.machines.filter((m) => m.pool_id === pl.pool_id && m.node.connected);
    const memberSignedIn = members.filter((m) =>
      m.node.executors?.executors.find((e) => e.executor === pl.executor)?.auth_state === 'signed_in',
    ).length;
    assert.equal(
      pl.signed_in_members,
      memberSignedIn,
      `Pool ${pl.id} header signed_in_members (${pl.signed_in_members}) must match member auth_state count (${memberSignedIn})`,
    );
  }
  const clusterPod = machBody.machines.find((m) => m.id === podCluster.id)!;
  assert.equal(clusterPod.node.executors?.executors.find((e) => e.executor === 'gemini')?.auth_state, 'signed_in');
  assert.equal(clusterPod.node.executors?.executors.find((e) => e.executor === 'dsh')?.auth_state, 'signed_in');
  const emptyPod = machBody.machines.find((m) => m.id === podEmpty.id)!;
  assert.equal(emptyPod.node.executors?.executors.find((e) => e.executor === 'codex')?.auth_state, 'signed_out');
  assert.equal(emptyPod.node.executors?.executors.find((e) => e.executor === 'gemini')?.auth_state, 'unverified');
  const hasGroup = (ids: string[]) => acctBody.login_groups.some((g) => ids.every((id) => g.includes(id)));
  assert.equal(hasGroup([codexAccId, poolLoginId('cluster', 'codex'), poolLoginId('prod', 'codex')]), true, 'Codex central + 2 pools must group');
  assert.equal(hasGroup([mlGem.id, poolLoginId('cluster', 'gemini'), poolLoginId('prod', 'gemini')]), true, 'Gemini machine + 2 pools must group');
  assert.equal(hasGroup([mlDshLan.id, poolLoginId('cluster', 'dsh'), poolLoginId('prod', 'dsh')]), true, 'DSH lan-gw machine + 2 pools must group');
  assert.equal(acctBody.login_groups.some((g) => g.includes(mlDshOff.id)), false, 'DSH deepseek-official must stay separate');
  assert.equal(acctBody.login_groups.some((g) => g.includes(poolLoginId('empty', 'codex'))), false, 'Unsigned empty pool must not join account groups');

  // /api/quota MUST collapse all 6 signed-in pool logins into our 4 logical accounts (plus fixture's pre-seeded accounts)
  // with ZERO leaked `pool:*` duplicate rows and ZERO unsigned phantom rows!
  const fixturePreExistingCount = f.ledger.listAccounts().filter((a) => a.id !== codexAccId).length
    + f.ledger.listMachineLogins().filter((l) => ![mlGem.id, mlDshLan.id, mlDshOff.id].includes(l.id)).length;
  const quotaRes = await app.send('GET', '/api/quota');
  assert.equal(quotaRes.status, 200);
  const quotaBody = await quotaRes.json() as { logins: { login_id: string; read: { failure: string | null; tried_at: string } }[] };
  assert.equal(quotaBody.logins.find(row => row.login_id === codexAccId)?.read.failure, null);
  assert.equal(quotaBody.logins.find(row => row.login_id === codexAccId)?.read.tried_at, hostReadAt);
  assert.equal((await app.post('/api/quota/refresh', { login_id: poolLoginId('cluster', 'codex') })).status, 200);
  assert.equal((await app.post('/api/quota/refresh', { all: true })).status, 200);
  assert.deepEqual(reads, [codexAccId, codexAccId]);
  hostNeedsLogin = true;
  const blocked = await (await app.get('/api/quota')).json();
  const central = blocked.logins.find((row: { login_id: string }) => row.login_id === codexAccId);
  assert.deepEqual([central.read.available, central.read.why, central.read.failure], [false, NEEDS_LOGIN_TEXT, null]);
  assert.equal((await app.post('/api/quota/refresh', { login_id: poolLoginId('cluster', 'codex') })).status, 400);
  assert.equal(quotaBody.logins.some((l) => l.login_id.startsWith('pool:')), false, 'No shared or unsigned pool:* login should duplicate as a standalone /api/quota row');
  assert.equal(
    quotaBody.logins.length,
    fixturePreExistingCount + 4,
    `Expected ${fixturePreExistingCount + 4} deduplicated quota rows, got ${quotaBody.logins.length}: ${quotaBody.logins.map((l) => l.login_id).join(', ')}`,
  );

  // 3. Dispatcher with pure account-level dispatch_slots (ZERO pool:* keys!) governs pool runs cleanly!
  f.ledger.setTierDispatchSlots('standard', {
    p1: ['executor:gemini'],
    p2: [codexAccId, 'executor:dsh:lan-gw', 'executor:dsh:deepseek-official'],
    off: [],
  });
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
    reported: (_m: string, exec: string) => ({ executor: exec, installed: true, version: '1.0.0', logged_in: true }),
    runner: {
      findMachine: async (_l: unknown, offered: readonly unknown[]) => offered[0],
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

  const task = f.ledger.createTask({
    projectId: f.projectId,
    title: '纯账号级槽位调度算力池任务',
    goal: '仅配置 executor:gemini 为 P1，不写任何 pool:* 键',
    poolId: 'cluster',
  }, USER);
  f.ledger.queueTask(task.id, USER);
  await dispatcher.tick();
  assert.deepEqual(startedLogins, [poolLoginId('cluster', 'gemini')], 'Pool task must inherit P1 from canonical `executor:gemini` without needing any pool:* slot key');

  // 4. Two distinct Gemini accounts (alice=P1 via mlGem, bob=P2 via mlBob) route their respective pools independently!
  const bobOwner = ownerOf('bob-distinct-gemini');
  f.ledger.putMachineLogin({ machine: permB.id, executor: 'gemini', tiers: { light: { kind: 'content', text: 'model = "gemini-3-pro"' }, standard: { kind: 'content', text: 'model = "gemini-3-pro"' } } }, USER);
  const mlBob = f.ledger.getMachineLogin(permB.id, 'gemini')!;
  f.ledger.noteIdentity(mlBob.id, { accountLabel: 'bob@corp.com', quotaOwner: bobOwner });
  const { token: tokBob } = f.ledger.nodePools.createPool({ id: 'bob-pool', name: 'Bob 算力池', max_nodes: null, trust_local_executors: ['gemini'] }, USER);
  const podBob = joinPoolNode(f, { poolId: 'bob-pool', token: tokBob, machineId: 'bob-pod-1', ephemeral: true });
  const p4 = await reportFromNode(nodes, podBob.id, {
    at: new Date().toISOString(),
    executors: [{ executor: 'gemini', installed: true, version: '0.10.0', logged_in: true, identity: { accountLabel: 'bob@corp.com', quotaOwner: bobOwner } }],
  }, abort.signal);

  // Confirm /api/quota now sees +1 row (Bob's distinct Gemini account is NOT collapsed into Alice's!)
  const quotaRes2 = await app.send('GET', '/api/quota');
  const quotaBody2 = await quotaRes2.json() as { logins: { login_id: string }[] };
  assert.equal(quotaBody2.logins.length, fixturePreExistingCount + 5, 'Distinct Gemini account on bob-pool must add exactly 1 separate quota row');

  // Confirm equivalentSlotKeys routes pool:cluster:gemini to P1 (via mlGem) ahead of pool:cluster:codex (P2)
  // AND puts pool:bob-pool:gemini in P2 (via mlBob) with ZERO `pool:*` and ZERO broad `executor:gemini` keys!
  for (const run of f.ledger.listActiveRuns()) {
    f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok' });
  }
  f.ledger.setTierDispatchSlots('standard', {
    p1: [mlGem.id],
    p2: [codexAccId, mlBob.id],
    off: ['executor:dsh:lan-gw', 'executor:dsh:deepseek-official'],
  });
  const task2 = f.ledger.createTask({
    projectId: f.projectId,
    title: '双 Gemini 账号按身份继承槽位',
    goal: '仅配 mlGem=P1、codex/mlBob=P2，pool:cluster:gemini 仍按同身份赢得 P1',
    poolId: 'cluster',
  }, USER);
  f.ledger.queueTask(task2.id, USER);
  startedLogins.length = 0;
  await dispatcher.tick();
  assert.deepEqual(
    startedLogins,
    [poolLoginId('cluster', 'gemini')],
    'pool:cluster:gemini must inherit P1 from peer mlGem via shared quotaOwner without any pool:* or broad executor key',
  );

  abort.abort();
  await Promise.allSettled([p1, p2, p3, p4]);
});
