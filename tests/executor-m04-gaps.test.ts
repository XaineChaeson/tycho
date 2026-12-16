// Targeted counterexample & acceptance tests for M-04 recovery intent gaps on PR #232:
//   Gap 1: Same request_id MUST bind to the exact full canonical repair intent across BOTH
//          Direct HTTP and L2 proposals (target, plan/mode, assist, task, revision, epoch,
//          auto_recover_on_recheck). Exact replays return read-only original results with ZERO
//          re-registration/re-consumption/re-dispatch (even when finished or after restart).
//          Any parameter mutation under the same request_id fails explicitly with 409 conflict
//          and ZERO side effects; unverifiable legacy jobs fail closed without expanding grants.
//   Gap 2: Authoritative server-side blocked_epoch derived from ledger change records (rejected
//          if stale, future, or unverifiable at BOTH registration & consumption; old intent
//          cannot fire after same-revision re-hold & restart), plus POSITIVE verification of
//          original machine, original executor, and THIS hold's executor_env_error fault origin
//          (unrelated technical holds like receipt parse failure, exit code, unknown reason,
//          missing target evidence, or wrong machine never auto-recover; normal queued tasks
//          still wake cleanly).
import './guard.ts';
import { taskRepairScope } from '../service/executor-repair-scope.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { machineReporter } from '../service/task-route.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { recoverHeldTasksOnRecheck, registerTaskRecovery, taskHoldEpoch } from '../service/executor-repair.ts';
import { placementListener } from '../service/executor-status.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes, NodeAway } from '../service/nodes.ts';
import { createSettings } from '../service/settings.ts';
import type { NodeExecutorReport, NodeUpdateExecutorResult } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { content, fixture, NODES_TUNED, USER } from './helpers.ts';

const OFFLINE_FETCH: typeof globalThis.fetch = async (input) => {
  throw new Error(`unexpected outbound fetch in isolated test: ${String(input)}`);
};

const DISPATCHER = { actor: 'dispatcher' } as const;
const PLAN_KEY_A = 'a'.repeat(64);
const PLAN_KEY_B = 'b'.repeat(64);
const REQ_1 = '11111111111111111111111111111111';
const REQ_2 = '22222222222222222222222222222222';
const REQ_3 = '33333333333333333333333333333333';
const REQ_LEGACY = '44444444444444444444444444444444';
const REQ_L2_FIRST = '55555555555555555555555555555555';

function joinMachine(ledger: ReturnType<typeof fixture>['ledger'], id: string, nodeId: string, platform = 'win32') {
  const nodes = createNodes({ ledger, ...NODES_TUNED });
  const req = nodes.register({ name: id, node_id: nodeId, platform, hostname: `${id}.local` });
  const approved = nodes.approve(req.code, USER);
  assert.ok(approved);
  const row = ledger.getMachine(approved.id);
  assert.ok(row);
  return row;
}

function loginStoreOf(f: ReturnType<typeof fixture>) {
  return {
    list: () => f.ledger.listAccounts(),
    accounts: () => f.ledger.listAccounts(),
    get: (id: string) => f.ledger.getAccount(id),
    credentialOf: (id: string) => ({ value: `cred-${id}`, ref: `ref-${id}` }),
    usable: (id: string) => Boolean(f.ledger.getAccount(id)),
    all: () => f.ledger.listAccounts(),
    machineLogins: () => f.ledger.listMachineLogins(),
  } as never;
}

function putCodexAccount(f: ReturnType<typeof fixture>, id = 'acct-codex-gap', executor = 'codex') {
  f.ledger.putAccount(
    { id, name: id, executor, maxRuns: 10, tiers: { standard: content(executor === 'gemini' ? '{}' : 'model=codex-std') } },
    USER,
    `ref-${id}`,
  );
  return id;
}

function brokenCodexReport(planKey = PLAN_KEY_A, version: string | null = null, method = 'npm-tycho-local'): NodeExecutorReport {
  return {
    at: new Date().toISOString(),
    executors: [{
      executor: 'codex',
      installed: false,
      version,
      logged_in: null,
      command_missing: version === null ? true : undefined,
      probe_failure: version === null ? 'missing' : 'version',
      ...(version !== null ? { worker_issue: 'exit' as const } : {}),
      update_supported: true,
      update_plan: { key: planKey, method, resources: null },
    }],
  };
}

function healthyCodexReport(version = '2.1.0'): NodeExecutorReport {
  return {
    at: new Date().toISOString(),
    executors: [{
      executor: 'codex',
      installed: true,
      version,
      logged_in: true,
      update_supported: true,
      update_plan: { key: PLAN_KEY_A, method: 'npm-tycho-local', resources: null },
    }],
  };
}

function makeDispatcherFor(
  ledgerInstance: ReturnType<typeof fixture>['ledger'],
  nodes: ReturnType<typeof createNodes>,
  onLaunch: (taskId: string) => void,
) {
  return createDispatcher({
    ledger: ledgerInstance,
    machines: createMachines({ ledger: ledgerInstance }),
    executors: ADAPTERS,
    logins: {
      list: () => ledgerInstance.listAccounts().map((a) => ({ ...a, credential_ref: `ref-${a.id}` })),
      get: (id: string) => {
        const a = ledgerInstance.getAccount(id);
        return a ? { ...a, credential_ref: `ref-${a.id}` } : ledgerInstance.listMachineLogins().find(row => row.id === id);
      },
    } as never,
    runner: {
      findMachine: async (_account: unknown, candidates: unknown[]) => candidates[0],
      launch: async (run: { task_id: string }) => { onLaunch(run.task_id); },
      watch: async () => {},
      lostCandidates: () => [],
      presume: () => {},
      sweep: async () => {},
    } as never,
    wikiLimits: () => ({ maxFiles: 1, maxChars: 1000, maxFileChars: 1000 }) as never,
    runTimeoutMs: () => 60_000,
    lostGraceMs: () => 60_000,
    frontLead: () => 0,
    usageWarnAt: () => 0.85,
    connected: (id) => nodes.connected(id),
    reported: machineReporter(nodes.reportedExecutors),
    outputReady: () => true,
  });
}

test('Gap 1: same request_id binds full canonical intent across Direct HTTP, L2 proposals, finished jobs, and restarts; mutations fail 409 with zero side effects', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const win = joinMachine(f.ledger, 'win-g1', 'a1b2c3d4e5f61001', 'win32');
  const codexAcct = putCodexAccount(f, 'acct-codex-g1', 'codex');
  f.ledger.setProjectMachines(f.projectId, [win.uid], USER);
  f.ledger.setProjectLogins(f.projectId, [codexAcct], USER, 'selected');

  const taskA = f.ledger.createTask({ projectId: f.projectId, title: 'task-a', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(taskA.id, USER);
  f.ledger.holdTask(taskA.id, '机器 win-g1 未检测到 codex', DISPATCHER);

  const taskB = f.ledger.createTask({ projectId: f.projectId, title: 'task-b', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(taskB.id, USER);
  f.ledger.holdTask(taskB.id, '机器 win-g1 未检测到 codex', DISPATCHER);

  let currentReport: NodeExecutorReport = brokenCodexReport(PLAN_KEY_A);
  let releaseInstall: (() => void) | undefined;
  let sendCount = 0;
  let holdInstall = true;

  const makeNodesStub = () => ({
    connected: (id: string) => id === win.id,
    reportedExecutors: (id: string) => (id === win.id ? currentReport : null),
    reportedRuns: () => [],
    noteExecutors: (_id: string, rep: unknown) => { currentReport = rep as NodeExecutorReport; return null; },
    send: async (_id: string, cmd: Record<string, unknown>) => {
      sendCount += 1;
      if (holdInstall) {
        await new Promise<void>((resolve) => { releaseInstall = resolve; });
      }
      const good = healthyCodexReport('2.1.0');
      currentReport = good;
      return {
        ok: true,
        executor: 'codex',
        attempt_id: cmd.attempt_id,
        plan_key: cmd.plan_key,
        before_version: cmd.before_version ?? null,
        method: 'npm-tycho-local',
        after_version: '2.1.0',
        updated: true,
        report: good,
      } as NodeUpdateExecutorResult;
    },
  });

  const nodesStub = makeNodesStub();
  let executorUpdates = createExecutorUpdates({
    ledger: f.ledger,
    machines,
    nodes: nodesStub,
    fetch: OFFLINE_FETCH,
  });
  t.after(() => { releaseInstall?.(); executorUpdates.stop(); });
  const settings = createSettings({ ledger: f.ledger });
  let configProposals = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginStoreOf(f),
    connected: (id) => nodesStub.connected(id),
    ops: { machines: () => machines, nodes: () => nodesStub as never, executorUpdates: () => executorUpdates },
  });
  let app = await consoleApp(t, { f, nodes: nodesStub as never, executorUpdates, configProposals });

  // 1a. Direct HTTP submits REQ_1 for taskA with auto_recover_on_recheck: false (active in-flight).
  const firstRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_1,
      scope_digest: taskRepairScope(f.ledger, taskA.id, f.projectId, win, 'codex')?.digest,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: false,
    },
  });
  assert.equal(firstRes.status, 200);
  const firstJob = ((await firstRes.json()) as { queued: { id: string }[] }).queued[0]!;
  assert.equal(f.ledger.repairStore.pending(taskA.id), undefined, 'auto_recover=false must not register taskA');

  // 1b. While active: exact replay of REQ_1 returns read-only original job with ZERO new send / ZERO registration!
  const exactReplayActive = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_1,
      scope_digest: taskRepairScope(f.ledger, taskA.id, f.projectId, win, 'codex')?.digest,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: false,
    },
  });
  assert.equal(exactReplayActive.status, 200);
  assert.equal(((await exactReplayActive.json()) as { queued: { id: string }[] }).queued[0]?.id, firstJob.id);
  assert.equal(sendCount, 1);

  // 1c. While active: SAME request_id REQ_1 flipping auto_recover_on_recheck to TRUE MUST fail 409 & NOT register taskA!
  const flipToggleRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_1,
      scope_digest: taskRepairScope(f.ledger, taskA.id, f.projectId, win, 'codex')?.digest,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(flipToggleRes.status, 409, 'same request_id flipping auto_recover_on_recheck MUST fail 409');
  assert.equal(((await flipToggleRes.json()) as { code?: string }).code, 'REQUEST_ID_CONFLICT');
  assert.equal(f.ledger.repairStore.pending(taskA.id), undefined, 'conflicting request_id must NOT register recovery on taskA');

  // 1c-2. While active: SAME request_id mutating mode / plan_key / before_version / task_revision / blocked_epoch MUST fail 409!
  for (const [label, patch] of [
    ['mode', { mode: 'repair' }],
    ['plan_key', { plan_key: PLAN_KEY_B }],
    ['before_version', { before_version: '1.0.0' }],
    ['task_revision', { task_revision: taskA.revision + 1 }],
    ['blocked_epoch', { blocked_epoch: (taskHoldEpoch(f.ledger, taskA.id) ?? 1) + 7 }],
  ] as const) {
    const mutatedRes = await app.post('/api/executors/updates/run', {
      repair: {
        project_id: f.projectId,
        machine_id: win.id,
        machine_uid: win.uid,
        executor: 'codex',
        mode: 'install',
        channel: 'direct',
        before_version: null,
        plan_key: PLAN_KEY_A,
        access: 'none',
        request_id: REQ_1,
        scope_digest: taskRepairScope(f.ledger, taskA.id, f.projectId, win, 'codex')?.digest,
        task_id: taskA.id,
        task_revision: taskA.revision,
        auto_recover_on_recheck: false,
        ...patch,
      },
    });
    assert.equal(mutatedRes.status, 409, `same request_id mutating ${label} MUST fail 409`);
    assert.equal(((await mutatedRes.json()) as { code?: string }).code, 'REQUEST_ID_CONFLICT');
  }

  // 1d. While active: SAME request_id REQ_1 swapping to taskB MUST fail 409 & NOT attach taskB!
  const swapTaskRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_1,
      scope_digest: taskRepairScope(f.ledger, taskB.id, f.projectId, win, 'codex')?.digest,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(swapTaskRes.status, 409, 'same request_id swapping to taskB MUST fail 409');
  assert.equal(f.ledger.repairStore.pending(taskB.id), undefined, 'conflicting request_id must NOT attach taskB onto active job');

  // 1e. While active: L2 proposal reusing REQ_1 with taskB + auto_recover_on_recheck: true MUST fail 409 & stay pending (never applied)!
  const crossEntryProp = configProposals.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '同号换任务测试',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      before_version: null,
      request_id: REQ_1,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: true,
    },
    actor: 'router',
  });
  assert.throws(
    () => configProposals.approve(crossEntryProp.proposal.id, USER),
    /冲突|进行中|request_id|不一致|复用/,
    'L2 proposal reusing active REQ_1 with mutated task/recovery MUST fail without marking applied',
  );
  assert.equal(configProposals.list().find((p) => p.id === crossEntryProp.proposal.id)?.status, 'pending');
  assert.equal(f.ledger.repairStore.pending(taskB.id), undefined);

  // 1e-2. While active: L2 proposal with EXACT SAME intent & REQ_1 replays read-only with ZERO new send / ZERO registration!
  const sendBeforeExactL2 = sendCount;
  const exactL2Prop = configProposals.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '同号同参数 L2 重放测试',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      before_version: null,
      request_id: REQ_1,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: false,
    },
    actor: 'router',
  });
  configProposals.approve(exactL2Prop.proposal.id, USER);
  assert.equal(sendCount, sendBeforeExactL2, 'exact L2 replay of REQ_1 must NOT send again');
  assert.equal(f.ledger.repairStore.pending(taskA.id), undefined, 'exact L2 replay of auto_recover=false must NOT register');

  // Let REQ_1 finish (codex is now installed v2.1.0!).
  holdInstall = false;
  if (releaseInstall) releaseInstall();
  await executorUpdates.pumpWaitingJobs();
  assert.equal(executorUpdates.status().jobs[0]?.state, 'succeeded');

  // 1f. Simulate Host restart (reopen SQLite ledger + fresh executorUpdates + fresh app):
  executorUpdates.stop();
  const reopened = f.open({});
  const machinesReopened = createMachines({ ledger: reopened });
  const updatesReopened = createExecutorUpdates({
    ledger: reopened,
    machines: machinesReopened,
    nodes: nodesStub,
    fetch: OFFLINE_FETCH,
  });
  t.after(() => updatesReopened.stop());
  const proposalsReopened = createConfigProposals({
    ledger: reopened,
    settings: createSettings({ ledger: reopened }),
    logins: {
      list: () => reopened.listAccounts(),
      accounts: () => reopened.listAccounts(),
      get: (id: string) => reopened.getAccount(id),
      credentialOf: (id: string) => ({ value: `cred-${id}`, ref: `ref-${id}` }),
      usable: (id: string) => Boolean(reopened.getAccount(id)),
      all: () => reopened.listAccounts(),
      machineLogins: () => reopened.listMachineLogins(),
    } as never,
    connected: (id) => nodesStub.connected(id),
    ops: { machines: () => machinesReopened, nodes: () => nodesStub as never, executorUpdates: () => updatesReopened },
  });
  const appReopened = await consoleApp(t, {
    f: { ...f, ledger: reopened } as never,
    nodes: nodesStub as never,
    executorUpdates: updatesReopened,
    configProposals: proposalsReopened,
  });

  // Exact replay of FINISHED REQ_1 after restart (even though codex is now installed!) -> read-only 200, ZERO new sends, ZERO registrations!
  const sendBeforeFinishedReplay = sendCount;
  const exactReplayAfterRestart = await appReopened.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_1,
      scope_digest: taskRepairScope(reopened, taskA.id, f.projectId, win, 'codex')?.digest,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: false,
    },
  });
  assert.equal(exactReplayAfterRestart.status, 200, 'exact replay of finished REQ_1 after restart MUST return read-only original job');
  assert.equal(((await exactReplayAfterRestart.json()) as { queued: { id: string }[] }).queued[0]?.id, firstJob.id);
  assert.equal(sendCount, sendBeforeFinishedReplay, 'exact replay must never re-send or re-launch');
  assert.equal(reopened.repairStore.pending(taskA.id), undefined);

  // Mutated replay of FINISHED REQ_1 after restart (flip auto_recover or swap to taskB) -> MUST fail 409 & ZERO registration!
  const mutatedAfterRestart = await appReopened.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_1,
      scope_digest: taskRepairScope(reopened, taskB.id, f.projectId, win, 'codex')?.digest,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(mutatedAfterRestart.status, 409, 'reusing finished REQ_1 with different task/recovery after restart MUST fail 409');
  assert.equal(reopened.repairStore.pending(taskB.id), undefined);

  // 1g. Exact replay of a job that DID opt in (REQ_2 for taskA, auto_recover: true) after taskA already recovered & resumed ->
  //     MUST NOT re-register or re-consume or re-dispatch!
  currentReport = brokenCodexReport(PLAN_KEY_A);
  const req2First = await appReopened.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_2,
      scope_digest: taskRepairScope(reopened, taskA.id, f.projectId, win, 'codex')?.digest,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(req2First.status, 200);
  await updatesReopened.pumpWaitingJobs();
  // Consume recovery once on healthy recheck:
  const rec1 = recoverHeldTasksOnRecheck({ ledger: reopened, machineId: win.id, report: healthyCodexReport('2.1.0') });
  assert.deepEqual(rec1.recovered, [taskA.id]);
  assert.equal(reopened.getTask(taskA.id).state, 'queued');

  // Now re-hold taskA at a new hold epoch (same revision!) and replay REQ_2 -> MUST NOT re-register taskA!
  reopened.holdTask(taskA.id, '机器 win-g1 未检测到 codex', DISPATCHER);
  const req2DelayedReplay = await appReopened.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_2,
      scope_digest: taskRepairScope(reopened, taskA.id, f.projectId, win, 'codex')?.digest,
      task_id: taskA.id,
      task_revision: taskA.revision,
      auto_recover_on_recheck: true,
    },
  });
  // Either 409 (new hold epoch conflicts with REQ_2's bound epoch) or read-only replay with ZERO registration —
  // in EVERY case taskA MUST have NO pending recovery registered!
  assert.equal(reopened.repairStore.pending(taskA.id), undefined, 'delayed replay of REQ_2 after taskA re-held MUST NOT re-register recovery');
  assert.equal(req2DelayedReplay.status, 409, 'reusing REQ_2 against a newer hold epoch must conflict 409');

  // 1h. Legacy unverifiable job in ledger (no intent_digest / legacy repair=undefined) with REQ_LEGACY -> fail closed 409, NEVER expand authorization!
  const existingJobs = reopened.executorUpdateJobs();
  reopened.saveExecutorUpdateJobs([
    {
      id: '01LEGACYJOB000000000000000',
      mode: 'install',
      install_project: f.projectId,
      install_request: REQ_LEGACY,
      channel: 'direct',
      machine_id: win.id,
      machine_uid: win.uid,
      node_id: win.nodeId,
      executor: 'codex',
      trigger: 'manual',
      state: 'succeeded',
      method: 'npm-tycho-local',
      plan: { key: PLAN_KEY_A, method: 'npm-tycho-local', resources: null },
      before_version: null,
      after_version: '2.1.0',
      updated: true,
      error: null,
      output: null,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    },
    ...existingJobs,
  ]);
  const updatesLegacy = createExecutorUpdates({
    ledger: reopened,
    machines: machinesReopened,
    nodes: nodesStub,
    fetch: OFFLINE_FETCH,
  });
  t.after(() => updatesLegacy.stop());
  const appLegacy = await consoleApp(t, {
    f: { ...f, ledger: reopened } as never,
    nodes: nodesStub as never,
    executorUpdates: updatesLegacy,
  });
  currentReport = brokenCodexReport(PLAN_KEY_A);
  const legacyReplay = await appLegacy.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_LEGACY,
      scope_digest: taskRepairScope(reopened, taskB.id, f.projectId, win, 'codex')?.digest,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(legacyReplay.status, 409, 'legacy unverifiable request_id record MUST fail closed 409');
  assert.equal(((await legacyReplay.json()) as { code?: string }).code, 'REQUEST_ID_CONFLICT');
  assert.equal(reopened.repairStore.pending(taskB.id), undefined, 'legacy request_id must NEVER attach taskB recovery');

  // 1i. L2 proposal submitted FIRST with REQ_L2_FIRST (auto_recover=false) -> Direct HTTP exact replay returns read-only
  //     (even after job succeeds & codex is installed!), while Direct HTTP flipping auto_recover=true fails 409 with zero registration!
  currentReport = brokenCodexReport(PLAN_KEY_A);
  const propL2First = proposalsReopened.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: 'L2 优先提交测试',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      before_version: null,
      request_id: REQ_L2_FIRST,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: false,
    },
    actor: 'router',
  });
  proposalsReopened.approve(propL2First.proposal.id, USER);
  await updatesReopened.pumpWaitingJobs();
  assert.equal(reopened.repairStore.pending(taskB.id), undefined);
  const sendBeforeL2Replay = sendCount;
  const httpExactOfL2 = await appReopened.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_L2_FIRST,
      scope_digest: taskRepairScope(reopened, taskB.id, f.projectId, win, 'codex')?.digest,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: false,
    },
  });
  assert.equal(httpExactOfL2.status, 200, 'Direct HTTP exact replay of L2-submitted request_id must succeed read-only');
  assert.equal(sendCount, sendBeforeL2Replay, 'Direct HTTP exact replay of L2 request must never re-send');
  const httpMutateOfL2 = await appReopened.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_L2_FIRST,
      scope_digest: taskRepairScope(reopened, taskB.id, f.projectId, win, 'codex')?.digest,
      task_id: taskB.id,
      task_revision: taskB.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(httpMutateOfL2.status, 409, 'Direct HTTP mutating auto_recover on L2-submitted request_id MUST fail 409');
  assert.equal(((await httpMutateOfL2.json()) as { code?: string }).code, 'REQUEST_ID_CONFLICT');
  assert.equal(reopened.repairStore.pending(taskB.id), undefined, 'mutated HTTP replay of L2 request must NOT register taskB');
});

test('Gap 2: authoritative hold epoch (exact match, rejects stale/future/unverifiable/same-revision re-hold after restart) + positive fault-origin & target proof across both entries -> dispatcher/createRun', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const win = joinMachine(f.ledger, 'win-g2', 'a1b2c3d4e5f61002', 'win32');
  const otherMachine = joinMachine(f.ledger, 'other-box', 'a1b2c3d4e5f61003', 'win32');
  const codexAcct = putCodexAccount(f, 'acct-codex-g2', 'codex');
  f.ledger.setProjectMachines(f.projectId, [win.uid, otherMachine.uid], USER);
  f.ledger.setProjectLogins(f.projectId, [codexAcct], USER, 'selected');

  const broken = brokenCodexReport(PLAN_KEY_A);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win-g2.local' }, executors: broken });

  const acctRow = f.ledger.getAccount(codexAcct)!;
  const runLogin = { ...acctRow, credential_ref: `ref-${codexAcct}` };
  const mkRun = (task: { id: string; revision: number }) => f.ledger.createRun(
    task.id,
    {
      login: runLogin as never,
      machine: win,
      expectedRevision: task.revision,
      snapshot: { executor: 'codex', machine_uid: win.uid, node_id: win.nodeId, timeout_ms: 60_000 },
    },
    DISPATCHER,
  );

  // --- Construct 5 UNRELATED held tasks while win-g2 currently lacks codex ---
  // 1) Receipt parse failure via real settleRun (NO worker_not_started)
  const tReceipt = f.ledger.createTask({ projectId: f.projectId, title: 'bad-receipt', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tReceipt.id, USER);
  const rReceipt = mkRun(f.ledger.getTask(tReceipt.id));
  f.ledger.settleRun(rReceipt.id, 0, { status: 'invalid' as never, summary: 'bad' });
  assert.equal(f.ledger.getTask(tReceipt.id).state, 'held');
  assert.equal(f.ledger.getTask(tReceipt.id).reason, '回执无法解析');

  // 2) Non-zero exit code via real settleRun (worker ran and exited 1)
  const tExitCode = f.ledger.createTask({ projectId: f.projectId, title: 'exit-code-1', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tExitCode.id, USER);
  const rExit = mkRun(f.ledger.getTask(tExitCode.id));
  f.ledger.settleRun(rExit.id, 1, null);
  assert.equal(f.ledger.getTask(tExitCode.id).state, 'held');

  // 3) Ambiguous/unknown technical hold reason (not in denylist, but NO positive executor_env_error proof)
  const tUnknownReason = f.ledger.createTask({ projectId: f.projectId, title: 'unknown-tech-hold', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tUnknownReason.id, USER);
  f.ledger.holdTask(tUnknownReason.id, '内部调度异常，请人工核实', DISPATCHER);

  // 4) Unpinned task with generic reason carrying NO machine or executor evidence ("无原目标依据")
  const tNoTargetEvidence = f.ledger.createTask({ projectId: f.projectId, title: 'no-target-evidence', goal: 'g', acceptance: 'a' }, USER);
  f.ledger.queueTask(tNoTargetEvidence.id, USER);
  f.ledger.holdTask(tNoTargetEvidence.id, '环境未就绪，暂不能运行', DISPATCHER);

  // 5) Hold reason explicitly names a DIFFERENT machine (other-box, NOT win-g2)
  const tWrongMachine = f.ledger.createTask({ projectId: f.projectId, title: 'wrong-machine-hold', goal: 'g', acceptance: 'a', loginId: codexAcct }, USER);
  f.ledger.queueTask(tWrongMachine.id, USER);
  f.ledger.holdTask(tWrongMachine.id, '机器 other-box 未检测到 codex', DISPATCHER);

  // 5b) Unverifiable hold (missing authoritative task.hold/run.settle(held) record in change table)
  const tUnverifiableEpoch = f.ledger.createTask({ projectId: f.projectId, title: 'unverifiable-epoch', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tUnverifiableEpoch.id, USER);
  f.ledger.holdTask(tUnverifiableEpoch.id, '机器 win-g2 未检测到 codex', DISPATCHER);
  f.db().run("DELETE FROM change WHERE task_id = ? AND action = 'task.hold'", tUnverifiableEpoch.id);
  assert.equal(taskHoldEpoch(f.ledger, tUnverifiableEpoch.id), null, 'missing hold audit row must yield null epoch');

  // 5c) Genuine hold with forged FUTURE blocked_epoch directly in v72 repairStore
  const tForgedFutureEpoch = f.ledger.createTask({ projectId: f.projectId, title: 'forged-future-epoch', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tForgedFutureEpoch.id, USER);
  f.ledger.holdTask(tForgedFutureEpoch.id, '机器 win-g2 未检测到 codex', DISPATCHER);
  const realFutureBaseEpoch = taskHoldEpoch(f.ledger, tForgedFutureEpoch.id);
  assert.ok(realFutureBaseEpoch !== null && realFutureBaseEpoch > 0);
  f.ledger.repairStore.register({
    task_id: tForgedFutureEpoch.id,
    project_id: f.projectId,
    expected_revision: tForgedFutureEpoch.revision,
    blocked_epoch: realFutureBaseEpoch + 50,
    machine_uid: win.uid,
    node_id: win.nodeId,
    executor: 'codex',
    attempt_id: 'att-forged-future',
  });

  // --- Construct 2 GENUINE executor_env_error held tasks + 1 same-revision re-held task + 1 ordinary queued task ---
  // 6) Genuine dispatcher hold naming win-g2 + codex + missing
  const tGenuineHold = f.ledger.createTask({ projectId: f.projectId, title: 'genuine-hold', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tGenuineHold.id, USER);
  f.ledger.holdTask(tGenuineHold.id, '机器 win-g2 未检测到 codex', DISPATCHER);

  // 7) Genuine workerNotStarted(phase='executor') settleRun hold on win-g2/codex
  const tGenuineNotStarted = f.ledger.createTask({ projectId: f.projectId, title: 'genuine-not-started', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tGenuineNotStarted.id, USER);
  const rNotStarted = mkRun(f.ledger.getTask(tGenuineNotStarted.id));
  f.ledger.settleRun(rNotStarted.id, 2, null, {
    workerNotStarted: '机器 win-g2 找不到 codex 命令',
    workerNotStartedPhase: 'executor',
  });
  assert.equal(f.ledger.getTask(tGenuineNotStarted.id).state, 'held');

  // 8) Same-revision re-hold test task: register valid intent on Hold #1, then resume & re-hold at SAME revision!
  const tSameRevRehold = f.ledger.createTask({ projectId: f.projectId, title: 'same-rev-rehold', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tSameRevRehold.id, USER);
  f.ledger.holdTask(tSameRevRehold.id, '机器 win-g2 未检测到 codex', DISPATCHER);
  const hold1Epoch = taskHoldEpoch(f.ledger, tSameRevRehold.id);
  assert.ok(hold1Epoch !== null && hold1Epoch > 0, 'authoritative hold epoch must be positive');

  // 9) Ordinary queued task (must still wake and dispatch normally once win-g2 becomes healthy)
  const tOrdinaryQueued = f.ledger.createTask({ projectId: f.projectId, title: 'ordinary-queued', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tOrdinaryQueued.id, USER);

  // --- Verify authoritative epoch checks at REGISTRATION (reject stale & future epochs!) ---
  assert.equal(
    registerTaskRecovery(f.ledger, {
      taskId: tSameRevRehold.id,
      projectId: f.projectId,
      machineUid: win.uid,
      nodeId: win.nodeId,
      executor: 'codex',
      attemptId: 'att-future',
      autoRecoverOnRecheck: true,
      expectedRevision: tSameRevRehold.revision,
      blockedEpoch: hold1Epoch + 99,
      currentBrokenStatus: broken.executors[0],
    }),
    undefined,
    'registration MUST reject future blocked_epoch',
  );
  if (hold1Epoch > 1) {
    assert.equal(
      registerTaskRecovery(f.ledger, {
        taskId: tSameRevRehold.id,
        projectId: f.projectId,
        machineUid: win.uid,
        nodeId: win.nodeId,
        executor: 'codex',
        attemptId: 'att-stale',
        autoRecoverOnRecheck: true,
        expectedRevision: tSameRevRehold.revision,
        blockedEpoch: hold1Epoch - 1,
        currentBrokenStatus: broken.executors[0],
      }),
      undefined,
      'registration MUST reject stale blocked_epoch',
    );
  }

  // Register valid intent for Hold #1, then manually resume and re-hold at the EXACT SAME revision!
  const regHold1 = registerTaskRecovery(f.ledger, {
    taskId: tSameRevRehold.id,
    projectId: f.projectId,
    machineUid: win.uid,
    nodeId: win.nodeId,
    executor: 'codex',
    attemptId: 'att-hold-1',
    autoRecoverOnRecheck: true,
    expectedRevision: tSameRevRehold.revision,
    blockedEpoch: hold1Epoch,
    currentBrokenStatus: broken.executors[0],
  });
  assert.ok(regHold1, 'exact authoritative hold1Epoch must register cleanly');
  const revBeforeRehold = f.ledger.getTask(tSameRevRehold.id).revision;
  f.ledger.resumeTask(tSameRevRehold.id, USER);
  f.ledger.holdTask(tSameRevRehold.id, '机器 win-g2 未检测到 codex', DISPATCHER);
  assert.equal(f.ledger.getTask(tSameRevRehold.id).revision, revBeforeRehold, 're-hold happens at the exact same revision');
  const hold2Epoch = taskHoldEpoch(f.ledger, tSameRevRehold.id);
  assert.ok(hold2Epoch !== null && hold2Epoch > hold1Epoch, 'second hold must have strictly higher authoritative epoch');

  // --- Verify ALL 5 unrelated held tasks are REJECTED at registration (both Direct & L2 proposal) AND at consumption! ---
  const executorUpdates = createExecutorUpdates({
    ledger: f.ledger,
    machines,
    nodes: {
      connected: (id) => nodes.connected(id),
      reportedExecutors: (id) => nodes.reportedExecutors(id),
      reportedRuns: () => [],
      noteExecutors: (id, r) => nodes.noteExecutors(id, r),
      send: async (_id, cmd) => ({
        ok: true,
        executor: 'codex',
        attempt_id: 'attempt_id' in cmd ? cmd.attempt_id : undefined,
        plan_key: 'plan_key' in cmd ? cmd.plan_key : undefined,
        before_version: 'before_version' in cmd ? cmd.before_version : null,
        method: 'npm-tycho-local',
        after_version: '2.1.0',
        updated: true,
        report: healthyCodexReport('2.1.0'),
      } as NodeUpdateExecutorResult),
    },
    fetch: OFFLINE_FETCH,
  });
  const settings = createSettings({ ledger: f.ledger });
  const configProposals = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginStoreOf(f),
    connected: (id) => nodes.connected(id),
    ops: { machines: () => machines, nodes: () => nodes, executorUpdates: () => executorUpdates },
  });

  const unrelatedTasks = [tReceipt, tExitCode, tUnknownReason, tNoTargetEvidence, tWrongMachine, tUnverifiableEpoch];
  for (const bad of unrelatedTasks) {
    assert.equal(
      registerTaskRecovery(f.ledger, {
        taskId: bad.id,
        projectId: f.projectId,
        machineUid: win.uid,
        nodeId: win.nodeId,
        executor: 'codex',
        attemptId: `att-bad-${bad.id}`,
        autoRecoverOnRecheck: true,
        expectedRevision: bad.revision,
        currentBrokenStatus: broken.executors[0],
      }),
      undefined,
      `unrelated held task "${bad.title}" MUST be rejected at registration`,
    );
    // L2 proposal with auto_recover_on_recheck: true MUST also reject during propose/normalize!
    assert.throws(
      () => configProposals.proposeAction({
        actionId: 'executor.updates.run',
        projectId: f.projectId,
        reason: `不应允许自动恢复 ${bad.title}`,
        params: {
          executor: 'codex',
          mode: 'install',
          channel: 'direct',
          project_id: f.projectId,
          machine_uid: win.uid,
          plan_key: PLAN_KEY_A,
          before_version: null,
          task_id: bad.id,
          task_revision: bad.revision,
          auto_recover_on_recheck: true,
        },
        actor: 'router',
      }),
      /不符合|拒绝/,
      `L2 proposal MUST reject auto_recover_on_recheck on unrelated held task "${bad.title}"`,
    );
    // Even if a forged intent is injected directly into v72 repairStore, consumption MUST refuse!
    const badEpoch = taskHoldEpoch(f.ledger, bad.id) ?? 1;
    f.ledger.repairStore.register({
      task_id: bad.id,
      project_id: f.projectId,
      expected_revision: bad.revision,
      blocked_epoch: badEpoch,
      machine_uid: win.uid,
      node_id: win.nodeId,
      executor: 'codex',
      attempt_id: `att-forged-${bad.id}`,
    });
  }

  // Also inject a forged future-epoch intent on tGenuineHold? No — register tGenuineHold cleanly via L2 proposal
  // and tGenuineNotStarted cleanly via Direct HTTP!
  const propGenuine = configProposals.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '修复 codex 并显式恢复 genuine-hold',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      before_version: null,
      task_id: tGenuineHold.id,
      task_revision: tGenuineHold.revision,
      auto_recover_on_recheck: true,
    },
    actor: 'router',
  });
  configProposals.approve(propGenuine.proposal.id, USER);
  assert.ok(f.ledger.repairStore.pending(tGenuineHold.id), 'genuine dispatcher hold must register via L2 proposal');
  await executorUpdates.pumpWaitingJobs();

  // Reset broken report (with strictly newer timestamp) to register tGenuineNotStarted via Direct HTTP:
  const broken2: NodeExecutorReport = { ...brokenCodexReport(PLAN_KEY_A), at: new Date(Date.now() + 5_000).toISOString() };
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win-g2.local' }, executors: broken2 });
  const app = await consoleApp(t, { f, nodes, executorUpdates, configProposals });
  const httpGenuine = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_A,
      access: 'none',
      request_id: REQ_3,
      scope_digest: taskRepairScope(f.ledger, tGenuineNotStarted.id, f.projectId, win, 'codex')?.digest,
      task_id: tGenuineNotStarted.id,
      task_revision: tGenuineNotStarted.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(httpGenuine.status, 200);
  assert.ok(f.ledger.repairStore.pending(tGenuineNotStarted.id), 'genuine workerNotStarted(phase=executor) hold must register via Direct HTTP');
  await executorUpdates.pumpWaitingJobs();

  // Simulate Host restart (reopen SQLite ledger) BEFORE healthy recheck + dispatch!
  const reopened = f.open({});
  const launchedTaskIds: string[] = [];
  let wakeCount = 0;
  const onPlacement = placementListener(() => { wakeCount += 1; });
  const nodesAfter = createNodes({ ledger: reopened, ...NODES_TUNED });
  nodesAfter.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win-g2.local' }, executors: broken });
  nodesAfter.onExecutors((machineId, rep) => {
    onPlacement(machineId, rep);
    const { recovered } = recoverHeldTasksOnRecheck({ ledger: reopened, machineId, report: rep });
    if (recovered.length > 0) wakeCount += 1;
  });

  // Fire duplicate & delayed healthy rechecks after restart:
  const good = healthyCodexReport('2.1.0');
  nodesAfter.noteExecutors(win.id, good);
  nodesAfter.noteExecutors(win.id, good);
  recoverHeldTasksOnRecheck({ ledger: reopened, machineId: win.id, report: good });

  const dispatcher = makeDispatcherFor(reopened, nodesAfter, (id) => launchedTaskIds.push(id));
  await dispatcher.tick();
  await dispatcher.tick();
  await dispatcher.tick();

  // --- Assertions: ZERO false starts, EXACTLY 1 recovery for genuine tasks, normal wake for queued task ---
  assert.equal(reopened.getTask(tSameRevRehold.id).state, 'held', 'old intent MUST NOT fire after same-revision re-hold + restart');
  assert.equal(reopened.listRuns(tSameRevRehold.id).length, 0);
  assert.equal(reopened.getTask(tForgedFutureEpoch.id).state, 'held', 'forged future-epoch intent MUST NOT fire on consumption');
  assert.equal(reopened.listRuns(tForgedFutureEpoch.id).length, 0);

  for (const bad of unrelatedTasks) {
    assert.equal(reopened.getTask(bad.id).state, 'held', `unrelated held task "${bad.title}" MUST stay held even with forged intent`);
  }
  assert.equal(reopened.listRuns(tReceipt.id).length, 1, 'tReceipt must have 0 new runs after initial failed-receipt run');
  assert.equal(reopened.listRuns(tExitCode.id).length, 1, 'tExitCode must have 0 new runs after initial exit-1 run');
  assert.equal(reopened.listRuns(tUnknownReason.id).length, 0);
  assert.equal(reopened.listRuns(tNoTargetEvidence.id).length, 0);
  assert.equal(reopened.listRuns(tWrongMachine.id).length, 0);

  assert.equal(reopened.listRuns(tGenuineHold.id).length, 1, 'genuine dispatcher hold recovers and launches once');
  assert.equal(reopened.listRuns(tGenuineNotStarted.id).length, 2, 'genuine workerNotStarted hold recovers and launches 1 new run (initial failed + 1 recovered)');
  assert.equal(reopened.listRuns(tOrdinaryQueued.id).length, 1, 'ordinary queued task wakes and launches once');
  assert.deepEqual(
    launchedTaskIds.sort(),
    [tGenuineHold.id, tGenuineNotStarted.id, tOrdinaryQueued.id].sort(),
    'only the 2 genuine opted-in tasks + 1 ordinary queued task may launch',
  );
  assert.ok(wakeCount >= 1);
});

test('retiring job history never turns a previous repair into another install after restart', async t => {
  const f = fixture(t);
  const win = joinMachine(f.ledger, 'repair-history', 'a1b2c3d4e5f61002', 'win32');
  f.ledger.setProjectMachines(f.projectId, [win.uid], USER);
  let sends = 0;
  const nodes = {
    connected: (id: string) => id === win.id,
    reportedExecutors: () => brokenCodexReport(PLAN_KEY_A),
    reportedRuns: () => [],
    noteExecutors: () => null,
    send: async (_id: string, cmd: Record<string, unknown>) => {
      sends++;
      return { ok: true, executor: 'codex', attempt_id: cmd.attempt_id, plan_key: cmd.plan_key,
        before_version: null, method: 'npm-tycho-local', after_version: '2.1.0', updated: true,
        report: healthyCodexReport('2.1.0') } as NodeUpdateExecutorResult;
    },
  };
  const start = async (ledger: typeof f.ledger) => {
    const executorUpdates = createExecutorUpdates({ ledger, machines: createMachines({ ledger }), nodes, fetch: OFFLINE_FETCH });
    t.after(() => executorUpdates.stop());
    const app = await consoleApp(t, { f: { ...f, ledger }, nodes: nodes as never, executorUpdates });
    return {
      request: (index: number, key = PLAN_KEY_A) => app.post('/api/executors/updates/run', { repair: {
        project_id: f.projectId, machine_id: win.id, machine_uid: win.uid, executor: 'codex',
        mode: 'install', channel: 'direct', before_version: null, plan_key: key, access: 'none',
        request_id: index.toString(16).padStart(32, '0'),
      } }),
      executorUpdates,
    };
  };
  const first = await start(f.ledger);
  for (let i = 1; i <= 201; i++) {
    const res = await first.request(i);
    assert.equal(res.status, 200, await res.text());
    await first.executorUpdates.pumpWaitingJobs();
  }
  assert.equal(sends, 201);
  assert.equal(first.executorUpdates.status().jobs.length, 30);
  first.executorUpdates.stop();
  const next = await start(f.open({}));
  const retained = await next.request(2);
  assert.equal(retained.status, 200);
  const oldest = await next.request(1);
  assert.equal(sends, 201, 'eviction must not authorize another installation');
  assert.equal(oldest.status, 409);
  assert.equal((await next.request(1, PLAN_KEY_B)).status, 409);
  assert.equal((await next.request(2, PLAN_KEY_B)).status, 409);
  assert.equal(((await retained.json()) as { queued: { state: string }[] }).queued[0]?.state, 'succeeded');
});

for (const executor of ['codex', 'gemini']) {
  for (const scenario of ['withdraw', 'replace', 'replace-after-send', 'success', 'timeout', 'stale-confirm', 'stale-proposal', 'rehold', 'missing-scope', 'withdraw-before', 'changed-config', 'old-report', 'changed-probe', 'lost-receipt']) {
    test('Windows task consent: ' + executor + ' ' + scenario, async t => {
      const f = fixture(t);
      const { ledger, projectId } = f;
      const win = joinMachine(ledger, 'win-task', 'a1b2c3d4e5f61003');
      const original = putCodexAccount(f, 'original', executor);
      const replacement = putCodexAccount(f, 'replacement', executor);
      ledger.setProjectMachines(projectId, [win.uid], USER);
      ledger.setProjectLogins(projectId, [original], USER, 'selected');
      const task = ledger.createTask({ projectId, title: '合成任务', goal: 'g', acceptance: 'a', machineId: win.id }, USER);
      ledger.queueTask(task.id, USER);
      ledger.holdTask(task.id, '机器 win-task 未检测到 ' + executor, DISPATCHER);
      const report = brokenCodexReport(PLAN_KEY_A, null, executor === 'codex' ? 'codex-install' : 'agy-install');
      const status = report.executors[0]!;
      status.executor = executor;
      status.desktop_present = true;
      const good = healthyCodexReport();
      Object.assign(good.executors[0]!, { executor, logged_in: false });
      const nodes = createNodes({ ledger, ...NODES_TUNED });
      nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'fixture' }, executors: report });
      const swap = () => ledger.setProjectLogins(projectId, scenario === 'withdraw' ? [] : [replacement], USER, 'selected');
      let sent = 0;
      const attempts: string[] = [];
      const updates = createExecutorUpdates({
        ledger, machines: createMachines({ ledger }), fetch: OFFLINE_FETCH,
        nodes: { ...nodes, reportedExecutors: () => report,
          send: async (_, cmd, _ms, valid) => {
            if (scenario === 'withdraw' || scenario === 'replace') swap();
            if (scenario === 'rehold') {
              ledger.resumeTask(task.id, USER);
              ledger.holdTask(task.id, '机器 win-task 未检测到 ' + executor, DISPATCHER);
            }
            if (scenario === 'changed-config') ledger.putAccount({ ...ledger.getAccount(original)!, maxRuns: 7 }, USER);
            if (scenario === 'changed-probe') Object.assign(status, { command_missing: undefined, probe_failure: 'timeout' });
            if (!valid?.()) throw new NodeAway('revoked', 'queued');
            if (cmd.kind === 'apply_executor_update') sent++;
            if (scenario === 'lost-receipt') {
              if ('attempt_id' in cmd) attempts.push(String(cmd.attempt_id));
              if (cmd.kind === 'apply_executor_update') throw new NodeAway('receipt missing', 'handed_out');
              assert.equal(cmd.kind, 'executor_update_status');
              return { ok: false, executor, pending: true, before_version: null, plan_key: PLAN_KEY_A,
                attempt_id: cmd.attempt_id, method: status.update_plan!.method, after_version: null, updated: false };
            }
            return { ok: true, executor, before_version: null, method: status.update_plan!.method, after_version: '2.1.0', updated: true, report: good,
              attempt_id: 'attempt_id' in cmd ? cmd.attempt_id : undefined, plan_key: PLAN_KEY_A };
          },
        },
      });
      t.after(() => updates.stop());
      const app = await consoleApp(t, { f, nodes, executorUpdates: updates });
      const diag = makeDispatcherFor(ledger, nodes, () => assert.fail()).diagnostics(ledger.getTask(task.id));
      const suggestion = diag.repair_targets.find(item => item.executor === executor && item.machine_uid === win.uid);
      if (scenario === 'stale-proposal') {
        const proposals = createConfigProposals({ ledger, settings: createSettings({ ledger }),
          logins: loginStoreOf(f), connected: () => true,
          ops: { machines: () => createMachines({ ledger }), nodes: () => nodes, executorUpdates: () => updates } });
        const { proposal } = proposals.proposeAction({
          actionId: 'executor.updates.run', projectId, reason: '原机重检', actor: 'router',
          params: { executor, mode: 'install', channel: 'direct', project_id: projectId, machine_uid: win.uid,
            plan_key: PLAN_KEY_A, before_version: null, request_id: REQ_1, task_id: task.id,
            task_revision: task.revision, auto_recover_on_recheck: true },
        });
        swap();
        assert.throws(() => proposals.approve(proposal.id, USER));
        assert.equal(sent, 0);
        assert.equal(ledger.repairStore.pending(task.id), undefined);
        return;
      }
      if (scenario === 'timeout') Object.assign(status, { command_missing: undefined, probe_failure: 'timeout' });
      if (scenario === 'stale-confirm') swap();
      if (scenario === 'old-report') report.at = new Date(0).toISOString();
      if (scenario === 'withdraw-before') ledger.setProjectLogins(projectId, [], USER, 'selected');
      if (scenario === 'missing-scope' && suggestion) delete suggestion.scope_digest;
      const res = await app.post('/api/executors/updates/run', { repair: {
        ...suggestion, project_id: projectId, machine_id: win.id, machine_uid: win.uid, executor,
        mode: 'install', plan_key: PLAN_KEY_A, request_id: REQ_1, task_id: task.id, task_revision: task.revision,
        auto_recover_on_recheck: true,
      } });
      if (['timeout', 'stale-confirm', 'missing-scope', 'withdraw-before', 'old-report'].includes(scenario)) {
        assert.equal(res.status, 409);
        assert.equal(ledger.repairStore.pending(task.id), undefined);
        assert.equal(sent, 0);
        return;
      }
      assert.equal(res.status, 200, await res.text());
      await updates.pumpWaitingJobs();
      assert.equal(sent, ['success', 'replace-after-send', 'lost-receipt'].includes(scenario) ? 1 : 0);
      if (scenario === 'lost-receipt') {
        await updates.pumpWaitingJobs();
        assert.ok(attempts.length >= 2);
        assert.equal(new Set(attempts).size, 1);
        assert.equal(sent, 1);
      }
      if (scenario === 'replace-after-send') swap();
      updates.stop();
      const reopened = f.open({});
      const recover = () => recoverHeldTasksOnRecheck({ ledger: reopened, machineId: win.id, report: good }).recovered;
      assert.deepEqual(recover(), scenario === 'success' ? [task.id] : []);
      if (scenario === 'replace-after-send') reopened.setProjectLogins(projectId, [original], USER, 'selected');
      assert.deepEqual(recover(), []);
      assert.equal(suggestion?.login_required_after_install, false);
      if (scenario !== 'success') return;
      const restarted = createNodes({ ledger: reopened, ...NODES_TUNED });
      restarted.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'fixture' }, executors: good });
      const launched: string[] = [];
      const dispatcher = makeDispatcherFor(reopened, restarted, id => launched.push(id));
      await dispatcher.tick();
      await dispatcher.tick();
      assert.deepEqual(launched, [task.id], reopened.getTask(task.id).reason ?? 'expected a single launch');
      assert.equal(reopened.listRuns(task.id)[0]?.login_id, original);
    });
  }
}

// Keep the original probe time through dispatcher diagnostics. Never make an old plan fresh.
test('Windows diagnostics preserves a version failure and its plan only for a current machine report', async t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const win = joinMachine(ledger, 'win-workstation', 'a1b2c3d4e5f60009', 'win32');
  ledger.setProjectMachines(projectId, [win.uid], USER);
  ledger.putMachineLogin({ machine: win.id, executor: 'codex', tiers: { standard: content('') } }, USER);
  ledger.setProjectLogins(projectId, [], USER, 'all');
  const task = ledger.createTask({ projectId, title: '版本核对', goal: 'g', acceptance: 'a' }, USER);
  ledger.queueTask(task.id, USER);
  ledger.holdTask(task.id, '机器 win-workstation 上的 codex 不可用（版本核对失败）', DISPATCHER);
  const report = brokenCodexReport(PLAN_KEY_A, null, 'codex-win-repair');
  Object.assign(report.executors[0]!, { command_missing: undefined, probe_failure: 'version', worker_issue: 'exit' });
  const nodes = createNodes({ ledger, ...NODES_TUNED });
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'fixture' }, executors: report });
  const dispatcher = makeDispatcherFor(ledger, { ...nodes, reportedExecutors: () => report }, () => assert.fail());
  const read = () => dispatcher.diagnostics(ledger.getTask(task.id)).repair_targets.find(item => item.machine_uid === win.uid)!;
  const fresh = read();
  assert.match(fresh.reason, /版本核对失败/);
  assert.equal(fresh.report_at, report.at);
  assert.equal(fresh.action, 'repair');
  assert.equal(fresh.plan_key, PLAN_KEY_A);
  assert.equal(fresh.can_auto_recover, true);
  for (const at of ['', new Date(0).toISOString()]) {
    report.at = at;
    const stale = read();
    assert.equal(stale.action, 'local_bootstrap');
    assert.equal(stale.plan_key, null);
    assert.equal(stale.report_at, null);
  }
  report.at = fresh.report_at!;
  const sibling = ledger.createTask({ projectId, title: '未勾选', goal: 'g', acceptance: 'a' }, USER);
  ledger.queueTask(sibling.id, USER);
  ledger.holdTask(sibling.id, '机器 win-workstation 上的 codex 不可用（版本核对失败）', DISPATCHER);
  const recovered: string[] = [];
  nodes.onExecutors((machineId, snapshot) => {
    recovered.push(...recoverHeldTasksOnRecheck({ ledger, machineId, report: snapshot }).recovered);
  });
  let sent = 0;
  const updates = createExecutorUpdates({
    ledger, machines: createMachines({ ledger }), fetch: OFFLINE_FETCH,
    nodes: { ...nodes, send: async (_, cmd, _ms, valid) => {
      assert.ok(valid?.());
      assert.equal(cmd.kind, 'apply_executor_update');
      assert.equal(cmd.repair, true);
      sent++;
      return { ok: true, executor: 'codex', before_version: null, method: 'codex-win-repair', after_version: '2.1.0',
        updated: true, report: healthyCodexReport(), attempt_id: cmd.attempt_id, plan_key: PLAN_KEY_A };
    } },
  });
  t.after(() => updates.stop());
  const app = await consoleApp(t, { f, nodes, executorUpdates: updates });
  const res = await app.post('/api/executors/updates/run', { repair: {
    ...fresh, mode: fresh.action, request_id: REQ_1, task_id: task.id,
    task_revision: ledger.getTask(task.id).revision, auto_recover_on_recheck: true,
  } });
  assert.equal(res.status, 200, await res.text());
  await updates.pumpWaitingJobs();
  nodes.noteExecutors(win.id, healthyCodexReport());
  assert.equal(sent, 1);
  assert.deepEqual(recovered, [task.id]);
  assert.equal(ledger.getTask(task.id).state, 'queued');
  assert.equal(ledger.getTask(sibling.id).state, 'held');
});

// Both times are recent. Two individually valid probes still cannot form one consent.
test('Windows diagnostics rejects mixed probe times on the same registration', t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const win = joinMachine(ledger, 'win-mixed', 'a1b2c3d4e5f60013');
  ledger.setProjectMachines(projectId, [win.uid], USER);
  for (const executor of ['codex', 'gemini']) {
    ledger.putMachineLogin({ machine: win.id, executor, tiers: { standard: content('') } }, USER);
  }
  ledger.setProjectLogins(projectId, [], USER, 'all');
  const task = ledger.createTask({ projectId, title: '混批探测', goal: 'g', acceptance: 'a' }, USER);
  ledger.queueTask(task.id, USER);
  ledger.holdTask(task.id, '机器 win-mixed 未检测到 codex', DISPATCHER);
  const nodes = createNodes({ ledger, ...NODES_TUNED });
  const report = brokenCodexReport(PLAN_KEY_A, null, 'codex-install');
  report.executors.push({ ...report.executors[0]!, executor: 'gemini',
    update_plan: { key: PLAN_KEY_B, method: 'agy-install', resources: null } });
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'fixture' }, executors: report });
  let mixed = false;
  let time = Date.parse(report.at);
  const dispatcher = makeDispatcherFor(ledger, {
    ...nodes,
    reportedExecutors: () => mixed ? { ...report, at: new Date(--time).toISOString() } : report,
  }, () => assert.fail());
  const read = () => dispatcher.diagnostics(ledger.getTask(task.id)).repair_targets;
  assert.deepEqual(read().map(row => row.plan_key).sort(), [PLAN_KEY_A, PLAN_KEY_B]);
  mixed = true;
  const refused = read();
  assert.equal(refused.length, 2);
  for (const row of refused) {
    assert.equal(row.action, 'local_bootstrap');
    assert.equal(row.plan_key, null);
    assert.equal(row.report_at, null);
  }
});
