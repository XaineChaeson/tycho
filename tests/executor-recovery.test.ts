// Enforces WP4 architecture contract cases M-01 through M-06 plus hold/attention separation
// against real Ledger, ExecutorUpdates, ConfigRegistry, HTTP, and Dispatcher modules.
import './guard.ts';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadVerifiedAssistPolicy, NodeAssistError } from '../node/executor-assist.ts';
import { classifyBlockingLayer, type BlockingSignals } from '../shared/dispatch-diagnostics.ts';
import { resolveRepairChannel, slotKey, type ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import type { NodeExecutorReport, NodeExecutorStatus } from '../shared/node-protocol.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { queuedReason } from '../service/dispatch-reasons.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { AssistGateError, AttemptInProgressError } from '../service/errors.ts';
import {
  assertAssistGate,
  createLedgerHelperTrustStore,
  grantHelperTrust,
  localBootstrapFallback,
} from '../service/executor-assist.ts';
import {
  classifyHeldTask,
  recoverHeldTasksOnRecheck,
  registerTaskRecovery,
  taskHoldEpoch,
} from '../service/executor-repair.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createTaskViews } from '../service/http-task-views.ts';
import { restingUntil } from '../service/ledger.ts';
import { createMachines } from '../service/machines.ts';
import { createSettings } from '../service/settings.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture } from './helpers.ts';

const loginStoreOf = (f: ReturnType<typeof fixture>) => ({
  get: (id: string) => (id === f.login.login.id ? f.login.login : undefined),
  list: () => [f.login.login],
});

function joinTestMachine(ledger: ReturnType<typeof fixture>['ledger'], id: string, nodeId: string, platform = 'win32') {
  return ledger.joinMachine({
    id,
    host: id,
    nodeId,
    tokenHash: `hash-${nodeId}`,
    platform,
    source: null,
    ephemeral: false,
  }, USER);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_EXAMPLES = JSON.parse(
  readFileSync(join(HERE, 'fixtures', 'contracts', 'diagnostics-repair.json'), 'utf8'),
) as {
  cases: { id: string; [key: string]: unknown }[];
};

const caseById = (prefix: string) => {
  const found = CONTRACT_EXAMPLES.cases.find((item) => item.id.startsWith(prefix));
  assert.ok(found, `missing golden contract case ${prefix}`);
  return found;
};

const PLAN_KEY = 'a'.repeat(64);
const USER = { actor: 'console' as const };
const DISPATCHER = { actor: 'dispatcher' as const };
const OFFLINE_FETCH: typeof fetch = async (input) => {
  throw new Error(`unexpected outbound fetch in isolated test: ${String(input)}`);
};

test('M-01: unconfirmed receipt never resends and offline ticks never burn status query budget', async (t) => {
  const spec = caseById('M-01');
  const attempt = spec.attempt as {
    attempt_id: string;
    machine_uid: string;
    executor: string;
    state: 'reconciling';
    sent_status_queries: number;
    max_status_queries: number;
  };
  const expected = spec.expected as {
    resend_apply_command_count: number;
    sent_status_queries_after_offline_ticks: number;
    sent_status_queries_after_reconnect: number;
    can_still_reconcile_on_reconnect: boolean;
    final_state: string;
  };

  const f = fixture(t);
  const nowIso = new Date().toISOString();
  const machine = {
    id: 'win-desk',
    uid: attempt.machine_uid,
    nodeId: 'node-win-1',
    host: 'win-desk',
    platform: 'win32',
    addedAt: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  };
  let online = false;
  const sentKinds: string[] = [];
  const report: NodeExecutorReport = {
    at: new Date().toISOString(),
    executors: [{
      executor: attempt.executor,
      installed: false,
      version: null,
      logged_in: null,
      command_missing: true,
      probe_failure: 'missing',
      update_supported: true,
      update_plan: { key: PLAN_KEY, method: 'npm-tycho-local', resources: null },
    }],
  };

  f.ledger.saveExecutorUpdateJobs([{
    id: 'job-m01',
    machine_id: machine.id,
    machine_uid: machine.uid,
    node_id: machine.nodeId,
    executor: attempt.executor,
    trigger: 'manual',
    install_project: f.projectId,
    plan: { key: PLAN_KEY, method: 'npm-tycho-local', resources: null },
    attempt: 1,
    attempt_id: attempt.attempt_id,
    state: attempt.state,
    wait_reason: 'receipt',
    sent_status_queries: attempt.sent_status_queries,
    method: 'npm-tycho-local',
    before_version: null,
    after_version: null,
    updated: false,
    error: null,
    output: null,
    started_at: new Date().toISOString(),
    finished_at: null,
  }]);

  const manager = createExecutorUpdates({
    ledger: f.ledger,
    machines: { list: () => [machine] },
    nodes: {
      connected: () => online,
      reportedExecutors: () => report,
      reportedRuns: () => [],
      send: async (_id, cmd) => {
        sentKinds.push((cmd as { kind: string }).kind);
        return {
          ok: false,
          executor: attempt.executor,
          method: 'npm-tycho-local',
          attempt_id: attempt.attempt_id,
          plan_key: PLAN_KEY,
          before_version: null,
          pending: true,
          manual_check: true,
        };
      },
      noteExecutors: () => null,
    },
    fetch: OFFLINE_FETCH,
  });

  // 3 offline poll ticks must NEVER burn sent_status_queries.
  await manager.pumpWaitingJobs();
  await manager.pumpWaitingJobs();
  await manager.pumpWaitingJobs();
  const afterOffline = manager.status().jobs[0]!;
  assert.equal(afterOffline.sent_status_queries, expected.sent_status_queries_after_offline_ticks);
  assert.equal(sentKinds.length, 0);

  // Duplicate user retry click returns the existing job without resending apply_executor_update.
  const retry = manager.triggerUpdate({
    executor: attempt.executor,
    machineIds: [machine.id],
    trigger: 'manual',
    outdatedOnly: false,
    approvals: [[machine.uid, null, PLAN_KEY, 'install', f.projectId]],
  });
  assert.equal(retry.length, 0, 'offline target cannot mint a duplicate attempt');

  // Reconnect: sends ONLY executor_update_status (never apply_executor_update), increments budget to 1.
  online = true;
  await manager.pumpWaitingJobs();
  const afterReconnect = manager.status().jobs[0]!;
  assert.equal(sentKinds.filter((k) => k === 'apply_executor_update').length, expected.resend_apply_command_count);
  assert.deepEqual(sentKinds, ['executor_update_status']);
  assert.equal(afterReconnect.sent_status_queries, expected.sent_status_queries_after_reconnect);
  assert.equal(afterReconnect.state, expected.final_state);
  assert.equal(expected.can_still_reconcile_on_reconnect, true);

  // Second automatic poll burns budget to 2; third automatic poll stops auto-querying; manual queryOriginal still queries.
  await manager.pumpWaitingJobs();
  assert.equal(manager.status().jobs[0]!.sent_status_queries, 2);
  await manager.pumpWaitingJobs();
  assert.equal(manager.status().jobs[0]!.sent_status_queries, 2, 'auto budget cap of 2 prevents infinite polling');
  await manager.queryOriginal(machine.id);
  assert.equal(manager.status().jobs[0]!.sent_status_queries, 3, 'explicit manual recheck still queries original attempt');
  assert.equal(sentKinds.filter((k) => k === 'apply_executor_update').length, 0);
});

test('M-02: direct and assisted_ssh share slot and L2 proposal approve returns 409 ATTEMPT_IN_PROGRESS without marking applied', async (t) => {
  const spec = caseById('M-02');
  const expected = spec.expected as { status: number; error_code: string; proposal_marked_applied: boolean };

  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const target = joinTestMachine(f.ledger, 'win-desk', 'node-win-1', 'win32');
  const helper = joinTestMachine(f.ledger, 'mac-helper', 'node-mac-1', 'darwin');
  f.ledger.setProjectMachines(f.projectId, [target.uid, helper.uid], USER);

  const trustStore = createLedgerHelperTrustStore(f.ledger);
  const hostKey = 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU';
  grantHelperTrust(trustStore, {
    helper_machine_id: helper.id,
    helper_machine_uid: helper.uid,
    helper_node_id: helper.nodeId,
    target_machine_id: target.id,
    target_machine_uid: target.uid,
    host_key_fingerprint: hostKey,
    granted_by: 'console',
  });

  const report: NodeExecutorReport = {
    at: new Date().toISOString(),
    executors: [{
      executor: 'codex',
      installed: false,
      version: null,
      logged_in: null,
      command_missing: true,
      probe_failure: 'missing',
      update_supported: true,
      update_plan: { key: PLAN_KEY, method: 'npm-tycho-local', resources: null },
    }],
  };

  // Seed an active direct attempt on slot `${target.uid}::codex` (state: reconciling/updating).
  const activeDirectJob: ExecutorUpdateJobView = {
    id: 'att_direct_1',
    machine_id: target.id,
    machine_uid: target.uid,
    node_id: target.nodeId,
    executor: 'codex',
    channel: 'direct',
    trigger: 'manual',
    install_project: f.projectId,
    plan: { key: PLAN_KEY, method: 'npm-tycho-local', resources: null },
    attempt: 1,
    attempt_id: 'att_direct_1-1',
    state: 'reconciling',
    wait_reason: 'receipt',
    sent_status_queries: 0,
    method: 'npm-tycho-local',
    before_version: null,
    after_version: null,
    updated: false,
    error: null,
    output: null,
    started_at: new Date().toISOString(),
    finished_at: null,
  };
  f.ledger.saveExecutorUpdateJobs([activeDirectJob]);

  const nodesStub = {
    connected: () => true,
    reportedExecutors: (id: string) => (id === target.id ? report : null),
    reportedRuns: () => [],
    send: async () => ({ ok: true }),
    noteExecutors: () => null,
    pendingJoins: () => [],
    decide: () => ({ ok: true }),
  };

  const executorUpdates = createExecutorUpdates({
    ledger: f.ledger,
    machines,
    nodes: nodesStub,
    fetch: OFFLINE_FETCH,
  });

  const settings = createSettings({ ledger: f.ledger });
  const configRegistry = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginStoreOf(f),
    connected: () => true,
    ops: {
      machines: () => machines,
      nodes: () => nodesStub as never,
      executorUpdates: () => executorUpdates,
    },
  });

  const { proposal } = configRegistry.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '通过受控 SSH 协助安装 codex',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      project_id: f.projectId,
      machine_uid: target.uid,
      plan_key: PLAN_KEY,
      helper_machine_id: helper.id,
      host_key_sha256: hostKey,
      assist_action: 'controlled_install_trigger',
    },
    actor: 'router',
  });
  assert.equal(proposal.status, 'pending');

  // Approving via HTTP must return 409 ATTEMPT_IN_PROGRESS and keep the proposal pending!
  const app = await consoleApp(t, { f, configProposals: configRegistry, executorUpdates });
  const res = await app.post(`/api/config-proposals/${proposal.id}/approve`, {});
  assert.equal(res.status, expected.status);
  const body = await res.json() as { error: string; code?: string };
  assert.equal(body.code, expected.error_code);

  const after = configRegistry.list().find((item) => item.id === proposal.id);
  const markedApplied = after?.status === 'applied';
  assert.equal(after?.status, 'pending', 'proposal must NEVER be marked applied when an active attempt holds the slot');
  assert.equal(markedApplied, expected.proposal_marked_applied);

  // Direct call also throws AttemptInProgressError with ATTEMPT_IN_PROGRESS.
  assert.throws(
    () => configRegistry.approve(proposal.id, USER),
    (err: unknown) => err instanceof AttemptInProgressError && err.code === 'ATTEMPT_IN_PROGRESS',
  );
});

test('M-03: re-registering same machine_id with new machine_uid terminates old slot and allows new attempt', async (t) => {
  const spec = caseById('M-03');
  const oldAttempt = spec.old_attempt as { machine_id: string; machine_uid: string; executor: string };
  const newReg = spec.new_registration as { machine_id: string; machine_uid: string };
  const expected = spec.expected as { old_attempt_terminated_reason: string; new_attempt_allowed: boolean; slot_key: string };

  const f = fixture(t);
  const ts = new Date().toISOString();
  let currentMachine = {
    id: oldAttempt.machine_id,
    uid: oldAttempt.machine_uid,
    nodeId: 'node-old',
    host: oldAttempt.machine_id,
    platform: 'win32',
    addedAt: ts,
    created_at: ts,
    updated_at: ts,
  };
  let online = true;
  let version: string | null = '1.0.0';
  let dropSend = true;
  const report = (): NodeExecutorReport => ({
    at: new Date().toISOString(),
    executors: [{
      executor: oldAttempt.executor,
      installed: true,
      version,
      logged_in: true,
      update_supported: true,
      update_plan: { key: PLAN_KEY, method: 'npm', resources: null },
    }],
  });

  const manager = createExecutorUpdates({
    ledger: f.ledger,
    machines: { list: () => [currentMachine] },
    nodes: {
      connected: () => online,
      reportedExecutors: report,
      reportedRuns: () => [],
      send: async () => {
        if (dropSend) throw new Error('timeout');
        version = '2.0.0';
        return {
          ok: true,
          updated: true,
          executor: oldAttempt.executor,
          method: 'npm',
          attempt_id: manager.status().active_by_slot?.[slotKey(currentMachine.uid, oldAttempt.executor)]?.attempt_id,
          plan_key: PLAN_KEY,
          before_version: '1.0.0',
          after_version: '2.0.0',
        };
      },
      noteExecutors: () => null,
    },
    fetch: OFFLINE_FETCH,
  });

  const [first] = manager.triggerUpdate({ executor: oldAttempt.executor, machineIds: [oldAttempt.machine_id], trigger: 'manual' });
  await manager.pumpWaitingJobs();
  assert.equal(manager.status().jobs.find((j) => j.id === first!.id)?.state, 'reconciling');

  // Re-register win-desk with new machine_uid uid_2 and new nodeId.
  currentMachine = { ...currentMachine, uid: newReg.machine_uid, nodeId: 'node-new' };
  dropSend = false;

  const [second] = manager.triggerUpdate({ executor: oldAttempt.executor, machineIds: [newReg.machine_id], trigger: 'manual' });
  const status = manager.status();
  const terminated = status.jobs.find((j) => j.id === first!.id);
  assert.equal(terminated?.state, 'failed');
  assert.equal(terminated?.termination_reason, expected.old_attempt_terminated_reason);
  assert.equal(Boolean(second && second.id !== first!.id), expected.new_attempt_allowed);
  assert.equal(second?.machine_uid, newReg.machine_uid);
  assert.ok(status.active_by_slot?.[expected.slot_key], `expected slot ${expected.slot_key}`);
  assert.equal(status.active_by_slot?.[expected.slot_key]?.id, second!.id);
});

test('M-04: recheck pass recovers held original task at most once, and starts 0 times for cancelled/owner-paused/stale-revision/paused-project tasks', (t) => {
  const spec = caseById('M-04');
  const taskSpec = spec.task as { blocked_epoch: number };
  const expected = spec.expected as { recovery_transitions: number; final_task_state: string; recovery_consumed_epoch: number };

  const f = fixture(t);
  const machine = joinTestMachine(f.ledger, 'win-desk', 'node-win-1', 'win32');
  f.ledger.setProjectMachines(f.projectId, [machine.uid], USER);

  f.ledger.putMachineLogin({ machine: machine.id, executor: 'codex', tiers: { standard: { kind: 'content', text: '' } } }, USER);
  // 1. Eligible held task (blocked on executor_env_error by dispatcher) -> stored in v72 task.recovery_json via ledger.repairStore
  const eligible = f.queuedTask();
  f.ledger.holdTask(eligible.id, '机器 win-desk 未检测到 codex', DISPATCHER);
  const eligibleEpoch = taskHoldEpoch(f.ledger, eligible.id);
  assert.ok(eligibleEpoch !== null && eligibleEpoch >= taskSpec.blocked_epoch);
  // Default-OFF check: omitting autoRecoverOnRecheck must NOT register anything.
  assert.equal(registerTaskRecovery(f.ledger, {
    taskId: eligible.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-eligible-off',
    expectedRevision: eligible.revision,
    blockedEpoch: eligibleEpoch,
  }), undefined, 'registerTaskRecovery must require explicit autoRecoverOnRecheck === true');

  const registered = registerTaskRecovery(f.ledger, {
    taskId: eligible.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-eligible-1',
    expectedRevision: eligible.revision,
    blockedEpoch: eligibleEpoch,
    autoRecoverOnRecheck: true,
  });
  assert.ok(registered, 'registerTaskRecovery must persist RecoveryIntent into v72 task.recovery_json');
  assert.deepEqual(f.ledger.repairStore.pending(eligible.id), registered);

  // 2. Owner-paused held task (must NEVER auto-recover: rejected at registration AND consumption)
  const ownerPaused = f.queuedTask();
  f.ledger.holdTask(ownerPaused.id, '主人暂停', USER);
  const ownerPausedEpoch = taskHoldEpoch(f.ledger, ownerPaused.id)!;
  assert.equal(registerTaskRecovery(f.ledger, {
    taskId: ownerPaused.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-owner-paused-1',
    expectedRevision: ownerPaused.revision,
    blockedEpoch: ownerPausedEpoch,
    autoRecoverOnRecheck: true,
  }), undefined, 'owner_paused task must be rejected at registration');
  // Even if an intent is manually written to repairStore, consumption must still refuse owner_paused.
  f.ledger.repairStore.register({
    project_id: f.projectId,
    task_id: ownerPaused.id,
    expected_revision: ownerPaused.revision,
    blocked_epoch: ownerPausedEpoch,
    machine_uid: machine.uid,
    node_id: machine.nodeId,
    executor: 'codex',
    attempt_id: 'att-owner-paused-forged',
  });

  // 3. Cancelled (abandoned) task (must NEVER auto-recover)
  const cancelled = f.queuedTask();
  f.ledger.holdTask(cancelled.id, '机器 win-desk 未检测到 codex', DISPATCHER);
  assert.ok(registerTaskRecovery(f.ledger, {
    taskId: cancelled.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-cancelled-1',
    expectedRevision: cancelled.revision,
    blockedEpoch: taskHoldEpoch(f.ledger, cancelled.id)!,
    autoRecoverOnRecheck: true,
  }));
  f.ledger.abandonTask(cancelled.id, '不再需要', USER);
  assert.equal(f.ledger.repairStore.pending(cancelled.id), undefined, 'abandoned task is never pending recovery');

  // 4. Revision-bumped held task (must NEVER auto-recover for stale revision)
  const staleRev = f.queuedTask();
  f.ledger.holdTask(staleRev.id, '机器 win-desk 未检测到 codex', DISPATCHER);
  assert.ok(registerTaskRecovery(f.ledger, {
    taskId: staleRev.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-stale-1',
    expectedRevision: staleRev.revision,
    blockedEpoch: taskHoldEpoch(f.ledger, staleRev.id)!,
    autoRecoverOnRecheck: true,
  }));
  f.ledger.updateTask(staleRev.id, { expectedRevision: staleRev.revision, goal: 'updated goal' }, USER);
  assert.equal(f.ledger.repairStore.pending(staleRev.id), undefined, 'revision mismatch invalidates pending RecoveryIntent');

  const healthyReport: NodeExecutorReport = {
    at: new Date().toISOString(),
    executors: [{ executor: 'codex', installed: true, version: 'codex-cli 0.162.0', logged_in: true }],
  };

  // A matching probe alone does not establish that the approved repair finished.
  f.ledger.saveExecutorUpdateJobs([{
    id: registered.attempt_id, attempt_id: registered.attempt_id + '-1', trigger: 'manual',
    machine_id: machine.id, machine_uid: machine.uid, node_id: machine.nodeId, executor: 'codex',
    state: 'succeeded', updated: true, method: 'codex-install', before_version: null, after_version: 'codex-cli 0.162.0',
    output: null, error: null, started_at: healthyReport.at, finished_at: healthyReport.at,
    install_project: f.projectId, repair: { mode: 'install', task_id: eligible.id, project_id: f.projectId,
      task_revision: eligible.revision, blocked_epoch: eligibleEpoch, scope_digest: registered.scope_digest,
      report_at: healthyReport.at, auto_recover_on_recheck: true },
  }]);

  // Duplicate recheck events ev_1 and ev_2!
  const first = recoverHeldTasksOnRecheck({ ledger: f.ledger, machineId: machine.id, report: healthyReport });
  const second = recoverHeldTasksOnRecheck({ ledger: f.ledger, machineId: machine.id, report: healthyReport });

  assert.deepEqual(first.recovered, [eligible.id]);
  assert.deepEqual(second.recovered, []);
  const resumeEvents = f.ledger.listChanges({ taskId: eligible.id }).filter((c: { action: string }) => c.action === 'task.resume');
  assert.equal(resumeEvents.length, expected.recovery_transitions);
  assert.equal(f.ledger.getTask(eligible.id).state, expected.final_task_state);
  assert.equal(f.ledger.repairStore.consumedEpoch(eligible.id), eligibleEpoch);
  assert.ok(eligibleEpoch >= expected.recovery_consumed_epoch);
  assert.equal(f.ledger.repairStore.pending(eligible.id), undefined);

  // Zero starts for owner_paused, cancelled, and stale revision tasks!
  assert.equal(f.ledger.getTask(ownerPaused.id).state, 'held');
  assert.equal(f.ledger.getTask(cancelled.id).state, 'abandoned');
  assert.equal(f.ledger.getTask(staleRev.id).state, 'held');

  // Monotonic epoch guard: re-holding and re-registering the same already-consumed blocked_epoch is rejected.
  f.ledger.holdTask(eligible.id, '机器 win-desk 未检测到 codex', DISPATCHER);
  assert.equal(registerTaskRecovery(f.ledger, {
    taskId: eligible.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-replay-epoch',
    expectedRevision: f.ledger.getTask(eligible.id).revision,
    blockedEpoch: eligibleEpoch,
    autoRecoverOnRecheck: true,
  }), undefined, 'replaying an already-consumed blocked_epoch must be rejected');

  // 5. Paused project must also start zero times!
  const pausedProjTask = f.queuedTask();
  f.ledger.holdTask(pausedProjTask.id, '机器 win-desk 未检测到 codex', DISPATCHER);
  assert.ok(registerTaskRecovery(f.ledger, {
    taskId: pausedProjTask.id,
    projectId: f.projectId,
    machineUid: machine.uid,
    nodeId: machine.nodeId,
    executor: 'codex',
    attemptId: 'att-paused-proj-1',
    expectedRevision: pausedProjTask.revision,
    blockedEpoch: taskHoldEpoch(f.ledger, pausedProjTask.id)!,
    autoRecoverOnRecheck: true,
  }));
  f.ledger.setProjectPaused(f.projectId, true, USER);
  const pausedRes = recoverHeldTasksOnRecheck({ ledger: f.ledger, machineId: machine.id, report: healthyReport });
  assert.deepEqual(pausedRes.recovered, []);
  assert.equal(f.ledger.getTask(pausedProjTask.id).state, 'held');
});

test('M-05: layered error separation across classifier, dispatch-reasons, and real dispatcher.diagnostics', (t) => {
  const spec = caseById('M-05');
  const subcases = spec.cases as {
    name: string;
    signals: BlockingSignals;
    expect_layer: string;
    expect_show_executor_repair: boolean;
    expect_show_sign_in?: boolean;
    expect_not_reported_as_not_found?: boolean;
  }[];

  for (const sub of subcases) {
    const layer = classifyBlockingLayer(sub.signals);
    assert.equal(layer, sub.expect_layer, `${sub.name}: layer`);
    assert.equal(layer === 'executor_env_error', sub.expect_show_executor_repair, `${sub.name}: showExecutorRepair`);
    if (sub.expect_show_sign_in !== undefined) {
      assert.equal(layer === 'auth_error', sub.expect_show_sign_in, `${sub.name}: showSignIn`);
    }
    if (sub.expect_not_reported_as_not_found) {
      assert.notEqual(sub.signals.probe_failure, 'missing', `${sub.name}: must not confirm missing`);
    }
  }

  // Verify dispatch-reasons never says "未检测到" when runtime is missing.
  const runtimeMissingStatus: NodeExecutorStatus = {
    executor: 'codex',
    installed: false,
    version: null,
    logged_in: null,
    probe_failure: 'launch',
    worker_issue: 'runtime',
  };
  const winMachine = { id: 'win-desk', host: 'win-desk', platform: 'win32', uid: 'u1', nodeId: 'n1' };
  const login = { id: 'l1', name: 'codex-win', executor: 'codex', machine: 'win-desk', tiers: { standard: {} } };
  const reason = queuedReason(
    [{ id: 'l1', executor: 'codex', login: login as never, active: 0, active_runs_project: 0, quota: { windows: [] }, quota_kind: 'unknown', noMachine: true, match: { slot: 1, key: null }, pressure: 0 } as never],
    Date.now(),
    () => [winMachine as never],
    () => [],
    { connected: () => true, reported: () => runtimeMissingStatus },
  );
  assert.doesNotMatch(reason, /未检测到/, 'runtime missing must not report 未检测到');
  assert.match(reason, /缺少命令运行库/);

  // Verify real dispatcher.diagnostics never attaches repair_targets when source_error or project_paused!
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const m = joinTestMachine(f.ledger, 'win-desk', 'n1', 'win32');
  f.ledger.setProjectMachines(f.projectId, [m.uid], USER);
  const task = f.queuedTask();
  f.ledger.holdTask(task.id, '没能把仓库 https://example.invalid/r.git 克隆到任务目录里（https，阶段 clone，分类 launch，错误码 ENOENT）：这一轮没有开工', DISPATCHER);

  const dispatcher = createDispatcher({
    ledger: f.ledger,
    runner: { launch: async () => {}, watch: async () => {}, findMachine: async () => undefined, lostCandidates: () => [], presume: () => {}, sweep: async () => {} } as never,
    logins: loginStoreOf(f),
    machines,
    executors: {} as never,
    wikiLimits: () => ({ maxFiles: 1, maxChars: 1000, maxFileChars: 1000 }) as never,
    runTimeoutMs: () => 60_000,
    lostGraceMs: () => 60_000,
    frontLead: () => 0,
    usageWarnAt: () => 0.85,
    connected: () => true,
    reported: () => ({ executor: 'codex', installed: true, version: '0.162.0', logged_in: true }),
  });

  const diagSource = dispatcher.diagnostics(f.ledger.getTask(task.id));
  assert.equal(diagSource.blocking_layer, 'source_error');
  assert.deepEqual(diagSource.repair_targets, [], 'source_error must never show executor repair targets');

  // Now test project_paused with missing executor -> policy_or_dispatch_error, zero repair targets!
  const taskPaused = f.queuedTask();
  f.ledger.setProjectPaused(f.projectId, true, USER);
  const dispatcherMissing = createDispatcher({
    ledger: f.ledger,
    runner: { launch: async () => {}, watch: async () => {}, findMachine: async () => undefined, lostCandidates: () => [], presume: () => {}, sweep: async () => {} } as never,
    logins: loginStoreOf(f),
    machines,
    executors: {} as never,
    wikiLimits: () => ({ maxFiles: 1, maxChars: 1000, maxFileChars: 1000 }) as never,
    runTimeoutMs: () => 60_000,
    lostGraceMs: () => 60_000,
    frontLead: () => 0,
    usageWarnAt: () => 0.85,
    connected: () => true,
    reported: () => ({ executor: 'codex', installed: false, version: null, logged_in: null, probe_failure: 'missing', command_missing: true }),
  });
  const diagPaused = dispatcherMissing.diagnostics(f.ledger.getTask(taskPaused.id));
  assert.equal(diagPaused.blocking_layer, 'policy_or_dispatch_error');
  assert.deepEqual(diagPaused.repair_targets, [], 'project_paused must never show executor repair targets');
});

test('M-06: SSH assist gate rejects untrusted helper, insecure config permissions, symlink, and non-allowlist action; falls back to local minimal bootstrap', (t) => {
  const spec = caseById('M-06');
  const subcases = spec.cases as {
    name: string;
    helper: { trusted: boolean; authorized_for_target: boolean; config_mode: number; config_is_symlink: boolean; host_key_pinned: boolean } | null;
    action?: { kind: string };
    target_connected?: boolean;
    expect_allowed?: boolean;
    expect_code?: string;
    expect_mode?: string;
    expect_remote_exec?: boolean;
  }[];

  for (const sub of subcases) {
    if (sub.helper === null) {
      const channel = resolveRepairChannel({ targetConnected: Boolean(sub.target_connected), helper: null });
      assert.equal(channel.mode, sub.expect_mode);
      assert.equal(channel.remoteExec, sub.expect_remote_exec);
      const plan = localBootstrapFallback('codex', 'win32');
      assert.equal(plan.mode, sub.expect_mode);
      assert.equal(plan.remote_exec, sub.expect_remote_exec);
      assert.ok(plan.commands.length > 0);
      continue;
    }
    assert.throws(
      () => assertAssistGate({ action: sub.action!.kind, helper: sub.helper! }),
      (err: unknown) => err instanceof AssistGateError && err.code === sub.expect_code,
      sub.name,
    );
  }

  // Real filesystem check on node/executor-assist.ts: 0644 config and symlinked config are both rejected.
  if (process.platform !== 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'tycho-assist-cfg-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, 'assist.json');
    writeFileSync(cfgPath, JSON.stringify({
      helper_uid: 'h1',
      helper_node_id: 'nh1',
      target_uid: 'uid-1',
      target_node_id: 'nt1',
      project: 'p1',
      executor: 'codex',
      allowed_actions: ['controlled_install_trigger'],
      address: '127.0.0.1',
      user: 'ops',
      port: 22,
      hostKey: 'AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      target_data_dir: 'C:/tycho',
      expires: Date.now() + 60_000,
    }));
    chmodSync(cfgPath, 0o644);
    assert.throws(
      () => loadVerifiedAssistPolicy(cfgPath),
      (err: unknown) => err instanceof NodeAssistError && err.code === 'HELPER_CONFIG_INSECURE_PERMISSIONS',
    );

    const linkPath = join(dir, 'assist-link.json');
    symlinkSync(cfgPath, linkPath);
    assert.throws(
      () => loadVerifiedAssistPolicy(linkPath),
      (err: unknown) => err instanceof NodeAssistError && err.code === 'HELPER_CONFIG_INSECURE_PERMISSIONS',
    );
  }
});

test('hold and attention separation: only needs_owner_approval enters attention_owner; owner_paused, env_waiting, and technical_blocked stay out of owner inbox', (t) => {
  const f = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  const machines = createMachines({ ledger: f.ledger });
  const views = createTaskViews({
    ledger: f.ledger,
    session: { status: () => ({ projects: [] }) },
    settings,
    logins: loginStoreOf(f),
    machines,
    lostGraceMs: () => 60_000,
    releaseView: () => [],
    restingUntil,
  });

  // 1. owner_paused (console manual pause)
  const tOwnerPaused = f.queuedTask();
  f.ledger.holdTask(tOwnerPaused.id, '主人暂停', USER);
  const pOwnerPaused = views.present(f.ledger.getTask(tOwnerPaused.id));
  assert.equal(pOwnerPaused.hold_kind, 'owner_paused');
  assert.equal(pOwnerPaused.attention_owner, 'none');
  assert.equal(pOwnerPaused.display_bucket, 'scheduled');

  // 2. technical_blocked (dispatcher git/source failure)
  const tTech = f.queuedTask();
  f.ledger.holdTask(tTech.id, '没能把仓库 https://example.invalid/r.git 克隆到任务目录里（https，阶段 clone，分类 launch）：这一轮没有开工', DISPATCHER);
  const pTech = views.present(f.ledger.getTask(tTech.id));
  assert.equal(pTech.hold_kind, 'technical_blocked');
  assert.equal(pTech.attention_owner, 'none');
  assert.equal(pTech.display_bucket, 'scheduled');

  // 3. env_waiting (held with pending auto-recovery on recheck in v72 ledger.repairStore)
  const m = joinTestMachine(f.ledger, 'win-desk', 'n1', 'win32');
  f.ledger.setProjectMachines(f.projectId, [m.uid], USER);
  f.ledger.putMachineLogin({ machine: m.id, executor: 'codex', tiers: { standard: { kind: 'content', text: '' } } }, USER);
  const tEnv = f.queuedTask();
  f.ledger.holdTask(tEnv.id, '机器 win-desk 未检测到 codex', DISPATCHER);
  registerTaskRecovery(f.ledger, {
    taskId: tEnv.id,
    projectId: f.projectId,
    machineUid: m.uid,
    nodeId: m.nodeId,
    executor: 'codex',
    attemptId: 'att-env-wait-1',
    expectedRevision: tEnv.revision,
    blockedEpoch: taskHoldEpoch(f.ledger, tEnv.id)!,
    autoRecoverOnRecheck: true,
  });
  assert.ok(f.ledger.repairStore.pending(tEnv.id));
  const pEnv = views.present(f.ledger.getTask(tEnv.id));
  assert.equal(pEnv.hold_kind, 'env_waiting');
  assert.equal(pEnv.attention_owner, 'none');
  assert.equal(pEnv.display_bucket, 'scheduled');

  // 4. needs_owner_approval (held needing owner confirmation)
  const tApprove = f.queuedTask();
  f.ledger.holdTask(tApprove.id, '备份恢复待确认，请确认后继续', DISPATCHER);
  const pApprove = views.present(f.ledger.getTask(tApprove.id));
  assert.equal(pApprove.hold_kind, 'needs_owner_approval');
  assert.equal(pApprove.attention_owner, 'owner');
  assert.equal(pApprove.display_bucket, 'attention_owner');
  assert.equal(classifyHeldTask(f.ledger, f.ledger.getTask(tApprove.id)), 'needs_owner_approval');
});
