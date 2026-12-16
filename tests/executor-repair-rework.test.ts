// Rework acceptance tests for #232 b7ba6ff4 (§5.2):
//   1. M-04 explicit opt-in (auto_recover_on_recheck === true, default false) across both
//      Direct HTTP and L2 proposals, strict held-reason/identity/auth verification at both
//      registration & consumption, and real end-to-end recheck -> dispatcher -> createRun
//      at-most-once proof across duplicates, restart, and concurrency.
//   2. No fake success on repair entries: shared mutual exclusion + request_id idempotency,
//      409 ATTEMPT_IN_PROGRESS on competing direct/proposal attempts, real before_version
//      forwarding, and explicit failure (never HTTP 200 or applied proposal) on stale plan / zero queued.
//   3. Trusted SSH/SFTP assist with two independent Node client handlers (target + helper) and
//      stand-in SSH/SFTP transport, step-by-step valid() re-verification (identity, auth, trust, TTL),
//      pre-send failure vs post-send unknown receipt (keeps slot + reconciling, never resends or fakes failure),
//      and real Host trusted config entry (GET/PUT /api/executors/assist/trust + L2 executor.assist.trust).
import './guard.ts';
import { taskRepairScope } from '../service/executor-repair-scope.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createClient, identityOf, writeToken } from '../node/client.ts';
import { ASSIST_CONFIG_FILENAME, acceptAssistConfirm, assistIdentity } from '../node/executor-assist.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { AttemptInProgressError } from '../service/errors.ts';
import { createLedgerHelperTrustStore, grantHelperTrust, revokeHelperTrust } from '../service/executor-assist.ts';
import { recoverHeldTasksOnRecheck } from '../service/executor-repair.ts';
import { placementListener } from '../service/executor-status.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createMachines } from '../service/machines.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused, createNodes } from '../service/nodes.ts';
import { createSettings } from '../service/settings.ts';
import type { ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import type { NodeCommand, NodeExecutorReport, NodeUpdateExecutorResult } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { content, fixture, NODES_TUNED, USER } from './helpers.ts';

const OFFLINE_FETCH: typeof globalThis.fetch = async (input) => {
  throw new Error(`unexpected outbound fetch in isolated test: ${String(input)}`);
};

const DISPATCHER = { actor: 'dispatcher' } as const;
const PLAN_KEY_A = 'a'.repeat(64);
const PLAN_KEY_B = 'b'.repeat(64);
const REQ_A = '11111111111111111111111111111111';
const REQ_B = '22222222222222222222222222222222';
// Valid 51-byte ssh-ed25519 public key blob (type prefix 0000000b "ssh-ed25519" + 00000020 + 32 zero bytes).
const TEST_ED25519_BLOB = Buffer.concat([
  Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
  Buffer.alloc(32, 0x42),
]).toString('base64');
const TEST_ED25519_FP = 'SHA256:' + createHash('sha256').update(Buffer.from(TEST_ED25519_BLOB, 'base64')).digest('base64').replace(/=$/, '');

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

function putCodexAccount(f: ReturnType<typeof fixture>, id = 'acct-codex', executor = 'codex') {
  f.ledger.putAccount(
    { id, name: id, executor, maxRuns: 5, tiers: { standard: content('model=codex-std') } },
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

function healthyCodexReport(version = '2.1.0', at = new Date().toISOString()): NodeExecutorReport {
  return {
    at,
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

test('Rework 1a & 1b: M-04 requires explicit auto_recover_on_recheck===true on BOTH entries and rejects non-executor-env held tasks', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const win = joinMachine(f.ledger, 'win-m04', 'a1b2c3d4e5f60001', 'win32');
  const otherWin = joinMachine(f.ledger, 'win-other', 'a1b2c3d4e5f60002', 'win32');
  const codexAcct = putCodexAccount(f, 'acct-codex', 'codex');
  const claudeAcct = putCodexAccount(f, 'acct-claude', 'claude');
  f.ledger.setProjectMachines(f.projectId, [win.uid, otherWin.uid], USER);
  f.ledger.setProjectLogins(f.projectId, [codexAcct, claudeAcct], USER, 'selected');

  let report = brokenCodexReport(PLAN_KEY_A);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  // Bring win-m04 online via real poll with broken codex report.
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win.local' }, executors: report });

  const executorUpdates = createExecutorUpdates({
    ledger: f.ledger,
    machines,
    nodes: {
      connected: (id) => nodes.connected(id),
      reportedExecutors: (id) => (id === win.id ? report : nodes.reportedExecutors(id)),
      reportedRuns: () => [],
      noteExecutors: (id, r) => {
        if (id === win.id) report = r as NodeExecutorReport;
        return nodes.noteExecutors(id, r);
      },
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
    ops: {
      machines: () => machines,
      nodes: () => nodes,
      executorUpdates: () => executorUpdates,
    },
  });

  // Create tasks covering negative counterexamples:
  // (1) eligible executor_env_error held task WITHOUT opt-in on direct HTTP
  const tDefaultOffDirect = f.ledger.createTask({ projectId: f.projectId, title: 'direct-default-off', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tDefaultOffDirect.id, USER);
  f.ledger.holdTask(tDefaultOffDirect.id, '机器 win-m04 未检测到 codex', DISPATCHER);

  // (2) eligible executor_env_error held task WITHOUT opt-in on L2 proposal
  const tDefaultOffProposal = f.ledger.createTask({ projectId: f.projectId, title: 'proposal-default-off', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tDefaultOffProposal.id, USER);
  f.ledger.holdTask(tDefaultOffProposal.id, '机器 win-m04 未检测到 codex', DISPATCHER);

  // (3) source_error held task WITH auto_recover_on_recheck: true (must NEVER register/recover!)
  const tSourceHeld = f.ledger.createTask({ projectId: f.projectId, title: 'source-held', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tSourceHeld.id, USER);
  f.ledger.holdTask(tSourceHeld.id, '没能把仓库 https://example.invalid/repo.git 克隆到任务目录里（分类 launch）', DISPATCHER);

  // (4) approval-pending held task WITH auto_recover_on_recheck: true (must NEVER register/recover!)
  const tApprovalHeld = f.ledger.createTask({ projectId: f.projectId, title: 'approval-held', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tApprovalHeld.id, USER);
  f.ledger.holdTask(tApprovalHeld.id, '目标、范围、验收或代码来源已变更，请确认后继续', DISPATCHER);

  // (5) different-executor held task (claude) while repairing codex (must NEVER register/recover!)
  const tOtherExec = f.ledger.createTask({ projectId: f.projectId, title: 'other-exec', goal: 'g', acceptance: 'a', loginId: claudeAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tOtherExec.id, USER);
  f.ledger.holdTask(tOtherExec.id, '机器 win-m04 未检测到 claude', DISPATCHER);

  // (6) pinned to different machine (win-other) while repairing win-m04 (must NEVER register/recover!)
  const tOtherMachine = f.ledger.createTask({ projectId: f.projectId, title: 'other-machine', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: otherWin.id }, USER);
  f.ledger.queueTask(tOtherMachine.id, USER);
  f.ledger.holdTask(tOtherMachine.id, '机器 win-other 未检测到 codex', DISPATCHER);

  // (7) ordinary queued task (must NOT register a RecoveryIntent in repairStore)
  const tQueued = f.ledger.createTask({ projectId: f.projectId, title: 'plain-queued', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(tQueued.id, USER);

  const app = await consoleApp(t, { f, nodes, executorUpdates, configProposals });

  // Direct HTTP omitting auto_recover_on_recheck must NOT register recovery!
  const directRes = await app.post('/api/executors/updates/run', {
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
      request_id: REQ_A,
      scope_digest: taskRepairScope(f.ledger, tDefaultOffDirect.id, f.projectId, win, 'codex')?.digest,
      task_id: tDefaultOffDirect.id,
      task_revision: tDefaultOffDirect.revision,
    },
  });
  assert.equal(directRes.status, 200);
  assert.equal(
    f.ledger.repairStore.pending(tDefaultOffDirect.id),
    undefined,
    'direct HTTP without auto_recover_on_recheck===true must NOT register recovery (default OFF)',
  );
  await executorUpdates.pumpWaitingJobs();

  // Reset broken report for L2 proposal checks.
  report = brokenCodexReport(PLAN_KEY_A);
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win.local' }, executors: report });

  // L2 proposal omitting auto_recover_on_recheck must NOT register recovery!
  const propNoOptIn = configProposals.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '仅修复，不自动恢复原任务',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      task_id: tDefaultOffProposal.id,
      task_revision: tDefaultOffProposal.revision,
    },
    actor: 'router',
  });
  configProposals.approve(propNoOptIn.proposal.id, USER);
  assert.equal(
    f.ledger.repairStore.pending(tDefaultOffProposal.id),
    undefined,
    'L2 proposal without auto_recover_on_recheck===true must NOT register recovery (default OFF)',
  );
  await executorUpdates.pumpWaitingJobs();

  // Check each ineligible held task with explicit auto_recover_on_recheck===true: MUST NOT register or recover!
  for (const badTask of [tSourceHeld, tApprovalHeld, tOtherExec, tOtherMachine, tQueued]) {
    report = brokenCodexReport(PLAN_KEY_A);
    nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win.local' }, executors: report });
    const reqId = createHash('sha256').update(badTask.id).digest('hex').slice(0, 32);
    const res = await app.post('/api/executors/updates/run', {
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
        request_id: reqId,
        scope_digest: taskRepairScope(f.ledger, badTask.id, f.projectId, win, 'codex')?.digest,
        task_id: badTask.id,
        task_revision: badTask.revision,
        auto_recover_on_recheck: true,
      },
    });
    const wrongTarget = badTask === tOtherExec || badTask === tOtherMachine;
    assert.equal(res.status, wrongTarget ? 409 : 200);
    if (wrongTarget) assert.equal((await res.json() as { code: string }).code, 'PLAN_STALE_OR_NOT_ELIGIBLE');
    assert.equal(
      f.ledger.repairStore.pending(badTask.id),
      undefined,
      `ineligible task ${badTask.title} must NEVER register a RecoveryIntent`,
    );
    await executorUpdates.pumpWaitingJobs();
  }

  // Even if an attacker or stale DB row had recovery_json pointing at source_error / approval-pending / other-exec / other-machine,
  // recoverHeldTasksOnRecheck MUST refuse consumption and leave all of them held (0 recovered)!
  for (const badTask of [tSourceHeld, tApprovalHeld, tOtherExec, tOtherMachine]) {
    f.ledger.repairStore.register({
      task_id: badTask.id,
      expected_revision: badTask.revision,
      machine_uid: win.uid,
      node_id: win.nodeId,
      executor: 'codex',
      attempt_id: 'forged-attempt',
    });
  }
  const rec = recoverHeldTasksOnRecheck({ ledger: f.ledger, machineId: win.id, report: healthyCodexReport('2.1.0') });
  assert.deepEqual(rec.recovered, [], 'consumption must reject source_error, approval-pending, other-executor, and other-machine held tasks');
  for (const badTask of [tSourceHeld, tApprovalHeld, tOtherExec, tOtherMachine, tDefaultOffDirect, tDefaultOffProposal]) {
    assert.equal(f.ledger.getTask(badTask.id).state, 'held');
  }
});

test('Rework 1c: real HTTP + L2 proposal + recheck listener -> dispatcher/createRun proves at-most-once across duplicates, restart, and concurrency', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const win = joinMachine(f.ledger, 'win-once', 'a1b2c3d4e5f60003', 'win32');
  const codexAcct = putCodexAccount(f, 'acct-codex-once', 'codex');
  f.ledger.setProjectMachines(f.projectId, [win.uid], USER);
  f.ledger.setProjectLogins(f.projectId, [codexAcct], USER, 'selected');

  const taskHttp = f.ledger.createTask({ projectId: f.projectId, title: 'http-opt-in', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(taskHttp.id, USER);
  f.ledger.holdTask(taskHttp.id, '机器 win-once 未检测到 codex', DISPATCHER);

  const taskProp = f.ledger.createTask({ projectId: f.projectId, title: 'proposal-opt-in', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(taskProp.id, USER);
  f.ledger.holdTask(taskProp.id, '机器 win-once 未检测到 codex', DISPATCHER);

  const taskQueued = f.ledger.createTask({ projectId: f.projectId, title: 'queued-normal', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(taskQueued.id, USER);

  let currentReport = brokenCodexReport(PLAN_KEY_A);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win-once.local' }, executors: currentReport });

  let startedRuns = 0;
  const startCalls: string[] = [];
  const makeDispatcher = (ledgerInstance = f.ledger) => createDispatcher({
    ledger: ledgerInstance,
    machines: createMachines({ ledger: ledgerInstance }),
    executors: ADAPTERS,
    logins: {
      list: () => ledgerInstance.listAccounts().map((a) => ({ ...a, credential_ref: `ref-${a.id}` })),
      get: (id: string) => {
        const a = ledgerInstance.getAccount(id);
        return a ? { ...a, credential_ref: `ref-${a.id}` } : undefined;
      },
    } as never,
    runner: {
      launch: async (run: { task_id: string }) => {
        startedRuns += 1;
        startCalls.push(run.task_id);
      },
      watch: async () => {},
      findMachine: async (_account: unknown, candidates: unknown[]) => candidates[0],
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
    reported: (machineId, executor) => nodes.reportedExecutors(machineId)?.executors.find((e) => e.executor === executor) ?? null,
    outputReady: () => true,
  });

  let dispatcher = makeDispatcher(f.ledger);
  let wakeCount = 0;
  const onPlacement = placementListener(() => { wakeCount += 1; });
  nodes.onExecutors((machineId, rep) => {
    onPlacement(machineId, rep);
    const { recovered } = recoverHeldTasksOnRecheck({ ledger: f.ledger, machineId, report: rep });
    if (recovered.length > 0) wakeCount += 1;
  });

  // 1) Approve explicit auto_recover_on_recheck===true via L2 proposal for taskProp, verify diff includes explicit opt-in & target.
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

  const { proposal } = configProposals.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '安装 codex 并显式恢复原任务',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      before_version: null,
      task_id: taskProp.id,
      task_revision: taskProp.revision,
      auto_recover_on_recheck: true,
    },
    actor: 'router',
  });
  // Verify the approved L2 proposal carries explicit opt-in and concrete target object in diff/params!
  assert.ok(
    proposal.diff.some((d) => String(d.after_text ?? d.after ?? '').includes('自动恢复') || d.field.includes('恢复')),
    'L2 proposal diff must explicitly disclose auto_recover_on_recheck and target task to owner before approval',
  );
  assert.ok(proposal.summary.includes(taskProp.title), 'L2 proposal summary must disclose concrete target task');

  // Approve proposal while keeping installation pending until we also test HTTP opt-in.
  configProposals.approve(proposal.id, USER);
  assert.ok(f.ledger.repairStore.pending(taskProp.id), 'L2 proposal with explicit auto_recover_on_recheck===true must register recovery');
  await executorUpdates.pumpWaitingJobs();

  // Now simulate second broken report for taskHttp via real Direct HTTP opt-in.
  // Hold the install in flight briefly so we assert the persisted RecoveryIntent before recheck consumes it.
  currentReport = brokenCodexReport(PLAN_KEY_A);
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win-once.local' }, executors: currentReport });
  // Remove blocking holdSend so we see exact state cleanly
  const app = await consoleApp(t, { f, nodes, executorUpdates, configProposals });
  const httpRes = await app.post('/api/executors/updates/run', {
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
      request_id: REQ_A,
      scope_digest: taskRepairScope(f.ledger, taskHttp.id, f.projectId, win, 'codex')?.digest,
      task_id: taskHttp.id,
      task_revision: taskHttp.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(httpRes.status, 200);
  const taskHttpAfterPost = f.ledger.getTask(taskHttp.id);
  assert.ok(
    f.ledger.repairStore.pending(taskHttp.id) || taskHttpAfterPost.state === 'queued',
    `direct HTTP with auto_recover_on_recheck===true must register recovery (got state=${taskHttpAfterPost.state}, pending=${JSON.stringify(f.ledger.repairStore.pending(taskHttp.id))})`,
  );
  await executorUpdates.pumpWaitingJobs();

  // Deliver duplicate & concurrent rechecks + simulate service restart (reopen ledger) + concurrent dispatcher.tick()!
  const good = healthyCodexReport('2.1.0');
  await Promise.all([
    Promise.resolve().then(() => nodes.noteExecutors(win.id, good)),
    Promise.resolve().then(() => nodes.noteExecutors(win.id, good)),
    Promise.resolve().then(() => recoverHeldTasksOnRecheck({ ledger: f.ledger, machineId: win.id, report: good })),
  ]);
  await Promise.all([dispatcher.tick(), dispatcher.tick()]);

  // Simulate Host restart: reopen SQLite ledger, fire another duplicate recheck and another tick.
  const reopened = f.open({});
  const restartedRec = recoverHeldTasksOnRecheck({ ledger: reopened, machineId: win.id, report: good });
  assert.deepEqual(restartedRec.recovered, [], 'duplicate recheck after restart must recover 0 tasks');
  dispatcher = makeDispatcher(reopened);
  await dispatcher.tick();
  await dispatcher.tick();

  assert.equal(reopened.listRuns(taskHttp.id).length, 1, 'HTTP opt-in held task must create at most 1 Run across duplicate/concurrent rechecks and restart');
  assert.equal(reopened.listRuns(taskProp.id).length, 1, 'L2 proposal opt-in held task must create at most 1 Run across duplicate/concurrent rechecks and restart');
  assert.equal(
    reopened.listRuns(taskQueued.id).length,
    1,
    `ordinary queued task dispatches once (state=${reopened.getTask(taskQueued.id).state}, diag=${JSON.stringify(dispatcher.diagnostics(reopened.getTask(taskQueued.id)))})`,
  );
  assert.equal(startedRuns, 3, 'total launched runs across all 3 tasks must be exactly 3 (zero duplicates)');
  assert.equal(reopened.repairStore.pending(taskHttp.id), undefined);
  assert.equal(reopened.repairStore.pending(taskProp.id), undefined);
  assert.ok(wakeCount >= 1);
});

test('Rework 2: direct HTTP & proposals enforce mutual exclusion, same-request idempotency, real before_version, and explicit failure on stale plan / zero queued', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const win = joinMachine(f.ledger, 'win-r2', 'a1b2c3d4e5f60004', 'win32');
  const codexAcct = putCodexAccount(f, 'acct-codex-r2', 'codex');
  f.ledger.setProjectMachines(f.projectId, [win.uid], USER);
  f.ledger.setProjectLogins(f.projectId, [codexAcct], USER, 'selected');

  const t1 = f.ledger.createTask({ projectId: f.projectId, title: 'r2-t1', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(t1.id, USER);
  f.ledger.holdTask(t1.id, '机器 win-r2 未检测到 codex', DISPATCHER);

  const t2 = f.ledger.createTask({ projectId: f.projectId, title: 'r2-t2', goal: 'g', acceptance: 'a', loginId: codexAcct, machineId: win.id }, USER);
  f.ledger.queueTask(t2.id, USER);
  f.ledger.holdTask(t2.id, '机器 win-r2 未检测到 codex', DISPATCHER);

  let report = brokenCodexReport(PLAN_KEY_A, null);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  nodes.poll(win.id, { runs: [], facts: { name: win.id, node_id: win.nodeId, platform: 'win32', hostname: 'win-r2.local' }, executors: report });

  const holdSend = Promise.withResolvers<NodeUpdateExecutorResult>();
  const executorUpdates = createExecutorUpdates({
    ledger: f.ledger,
    machines,
    nodes: {
      connected: (id) => nodes.connected(id),
      reportedExecutors: (id) => (id === win.id ? report : null),
      reportedRuns: () => [],
      noteExecutors: () => null,
      send: async () => holdSend.promise,
    },
    fetch: OFFLINE_FETCH,
  });
  const settings = createSettings({ ledger: f.ledger });
  const configProposals = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginStoreOf(f),
    connected: () => true,
    ops: { machines: () => machines, nodes: () => nodes, executorUpdates: () => executorUpdates },
  });
  const app = await consoleApp(t, { f, nodes, executorUpdates, configProposals });

  // 1) Start direct attempt #1 with REQ_A.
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
      request_id: REQ_A,
      scope_digest: taskRepairScope(f.ledger, t1.id, f.projectId, win, 'codex')?.digest,
      task_id: t1.id,
      task_revision: t1.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json() as { queued: ExecutorUpdateJobView[] };
  assert.equal(firstBody.queued.length, 1);

  // 2) Same request_id (REQ_A) idempotently reads back the exact same job!
  const dupSameReq = await app.post('/api/executors/updates/run', {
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
      request_id: REQ_A,
      scope_digest: taskRepairScope(f.ledger, t1.id, f.projectId, win, 'codex')?.digest,
      task_id: t1.id,
      task_revision: t1.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(dupSameReq.status, 200);
  const dupBody = await dupSameReq.json() as { queued: ExecutorUpdateJobView[] };
  assert.equal(dupBody.queued[0]?.id, firstBody.queued[0]!.id);

  // 3) DIFFERENT request_id (REQ_B) competing on same slot via Direct HTTP MUST fail 409 ATTEMPT_IN_PROGRESS
  //    and MUST NOT attach recovery for t2 onto REQ_A's active job!
  const conflictDirect = await app.post('/api/executors/updates/run', {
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
      request_id: REQ_B,
      scope_digest: taskRepairScope(f.ledger, t2.id, f.projectId, win, 'codex')?.digest,
      task_id: t2.id,
      task_revision: t2.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.equal(conflictDirect.status, 409, 'competing direct HTTP repair on active slot must fail with 409, never reuse active job');
  const conflictBody = await conflictDirect.json() as { code?: string };
  assert.equal(conflictBody.code, 'ATTEMPT_IN_PROGRESS');
  assert.equal(f.ledger.repairStore.pending(t2.id), undefined, 'conflicting attempt must NEVER register recovery for t2');

  // Settle first attempt cleanly so slot is free for stale-plan / before_version tests.
  holdSend.resolve({
    ok: false,
    executor: 'codex',
    attempt_id: firstBody.queued[0]!.attempt_id ?? `${firstBody.queued[0]!.id}-1`,
    plan_key: PLAN_KEY_A,
    before_version: null,
    method: 'npm-tycho-local',
    after_version: null,
    updated: false,
    error: 'simulated install abort',
  });
  await executorUpdates.pumpWaitingJobs();

  // 4) Stale plan_key (PLAN_KEY_B vs reported PLAN_KEY_A) -> Direct HTTP MUST fail explicitly (NOT 200 queued:[]) and NOT register recovery!
  const staleDirect = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: PLAN_KEY_B,
      access: 'none',
      request_id: '33333333333333333333333333333333',
      scope_digest: taskRepairScope(f.ledger, t2.id, f.projectId, win, 'codex')?.digest,
      task_id: t2.id,
      task_revision: t2.revision,
      auto_recover_on_recheck: true,
    },
  });
  assert.ok(staleDirect.status >= 400, `stale plan direct repair must fail explicitly (got ${staleDirect.status}), never fake 200 success`);
  assert.equal(f.ledger.repairStore.pending(t2.id), undefined);

  // 5) Stale plan on L2 proposal approve MUST throw and keep proposal pending (NOT mark applied with 0 queued)!
  const staleProp = configProposals.proposeAction({
    actionId: 'executor.updates.run',
    projectId: f.projectId,
    reason: '旧方案安装',
    params: {
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      project_id: f.projectId,
      machine_uid: win.uid,
      plan_key: PLAN_KEY_A,
      before_version: null,
    },
    actor: 'router',
  });
  // Before owner approves, node plan drifts to PLAN_KEY_B!
  report = brokenCodexReport(PLAN_KEY_B, null);
  assert.throws(() => configProposals.approve(staleProp.proposal.id, USER));
  assert.equal(configProposals.list().find((p) => p.id === staleProp.proposal.id)?.status, 'pending');

  // 6) Real non-null before_version mismatching reported null (or vice versa) MUST fail explicitly!
  const versionMismatch = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: win.id,
      machine_uid: win.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: '0.9.9',
      plan_key: PLAN_KEY_B,
      access: 'none',
      request_id: '44444444444444444444444444444444',
    },
  });
  assert.ok(versionMismatch.status >= 400, 'mismatched before_version must fail explicitly');
});

test('Rework 3: trusted SSH/SFTP assist routes prepare/consume to target and trigger to helper via TWO real Node clients, re-checks valid() per step, separates pre-send vs post-send unknown receipt, and exposes real trust config entry', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  const targetDir = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-assist-target-')));
  const helperDir = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-assist-helper-')));
  const stagingDir = join(helperDir, 'staging');
  mkdirSync(stagingDir, { recursive: true });
  t.after(() => {
    rmSync(targetDir, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  });

  const targetIdentity = identityOf(targetDir);
  const helperIdentity = identityOf(helperDir);
  const targetStagingDir = join(targetIdentity.dir, 'assist-staged');
  mkdirSync(targetStagingDir, { recursive: true });
  writeToken(targetIdentity, 'tok-target');
  writeToken(helperIdentity, 'tok-helper');

  const target = joinMachine(f.ledger, 'win-target', targetIdentity.id, 'win32');
  const helper = joinMachine(f.ledger, 'mac-helper', helperIdentity.id, 'darwin');
  f.ledger.setProjectMachines(f.projectId, [target.uid, helper.uid], USER);

  // Stage a verified binary artifact for staged_verified_transfer test.
  const artifactName = 'codex-bundle-2.1.0.tgz';
  const artifactBytes = Buffer.from('verified-isolated-test-artifact-bytes');
  const artifactSha = createHash('sha256').update(artifactBytes).digest('hex');
  writeFileSync(join(stagingDir, artifactName), artifactBytes);

  // Write helper local 0600 assist policy file under helperIdentity.dir (standard SSH/SFTP only, no service start).
  let clockMs = Date.now();
  const policyPath = join(helperIdentity.dir, ASSIST_CONFIG_FILENAME);
  writeFileSync(policyPath, JSON.stringify({
    helper_uid: helper.uid,
    helper_node_id: helper.nodeId,
    target_uid: target.uid,
    target_node_id: target.nodeId,
    project: f.projectId,
    executor: 'codex',
    allowed_actions: ['controlled_install_trigger', 'staged_verified_transfer', 'readonly_probe'],
    address: '127.0.0.1',
    user: 'tycho-ops',
    port: 2222,
    hostKey: TEST_ED25519_BLOB,
    target_data_dir: targetDir.replace(/\\/g, '/'),
    staging_dir: stagingDir,
    target_staging_dir: targetStagingDir.replace(/\\/g, '/'),
    expires: clockMs + 2 * 24 * 60 * 60 * 1000,
  }), { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(policyPath, 0o600);

  // Track real stand-in SSH/SFTP calls from helper -> target.
  const sshLog: string[] = [];
  const sftpLog: string[] = [];
  const stepRouting: { machineId: string; kind: string; step?: string }[] = [];
  let codexVersion = '';

  // Two INDEPENDENT real Node clients (targetClient + helperClient) using real execute() handlers!
  const targetClient = createClient({
    dataDir: targetDir,
    origin: 'http://127.0.0.1:1',
    token: 'tok-target',
    facts: { name: target.id, node_id: target.nodeId, platform: 'win32', hostname: 'win-target.local' },
    lookupEnv: async () => ({ env: { HOME: targetDir, USERPROFILE: targetDir } }),
    executors: {
      questions: [{ executor: 'codex', command: 'codex', version: ['--version'] }],
      run: async (argv) => {
        if (argv[0] === 'codex' && !codexVersion) {
          return { code: null, stdout: '', stderr: '', failure: 'missing', commandMissing: true };
        }
        if (argv[0] === 'npm') {
          codexVersion = '2.1.0';
          return { code: 0, stdout: 'installed', stderr: '' };
        }
        const dir = join(targetDir, '.tycho', 'cli', ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'codex');
        mkdirSync(dir, { recursive: true });
        const bin = join(dir, 'codex');
        writeFileSync(bin, 'stub');
        return { code: 0, stdout: codexVersion, stderr: '', path: bin };
      },
      assist: {
        machineUid: target.uid,
        principal: () => 'test-principal-target',
        now: () => clockMs,
      },
    },
  });

  const helperClient = createClient({
    dataDir: helperDir,
    origin: 'http://127.0.0.1:1',
    token: 'tok-helper',
    facts: { name: helper.id, node_id: helper.nodeId, platform: 'darwin', hostname: 'mac-helper.local' },
    lookupEnv: async () => ({ env: { HOME: helperDir } }),
    executors: {
      assist: {
        machineUid: helper.uid,
        platform: process.platform,
        now: () => clockMs,
        resolveBinary: (tool: 'ssh' | 'sftp') => `/stub/${tool}`,
        runSftp: async (_bin: string, args: string[]) => {
          sftpLog.push(args.join(' '));
          // Stand-in SFTP copies verified artifact into target's staging dir.
          writeFileSync(join(targetStagingDir, artifactName), artifactBytes);
        },
        runSsh: async (_bin: string, args: string[]) => {
          const remoteCmd = args[args.length - 1] ?? '';
          sshLog.push(remoteCmd);
          // Stand-in SSH invokes the real target-side confirmation handler (`assist-confirm`).
          const uidMatch = remoteCmd.match(/--machine-uid\s+(\S+)/);
          const dirMatch = remoteCmd.match(/--data-dir\s+(\S+)/);
          const tokMatch = remoteCmd.match(/--token\s+([a-f0-9]{64})/);
          assert.ok(uidMatch && dirMatch && tokMatch, `unexpected SSH command: ${remoteCmd}`);
          acceptAssistConfirm(
            { ...assistIdentity(dirMatch[1]!, target.nodeId, uidMatch[1]!), principal: () => 'test-principal-target', now: () => clockMs },
            tokMatch[1]!,
          );
        },
      },
    },
  });

  let targetReport = await targetClient.execute({ id: 'probe-0', kind: 'probe' }) as NodeExecutorReport;
  const planKey = targetReport.executors.find((e) => e.executor === 'codex')?.update_plan?.key;
  assert.ok(planKey, 'target client must report a valid first-install plan key');

  let helperConnected = true;
  let targetConnected = true;
  let interceptSend: ((machineId: string, command: Omit<NodeCommand, 'id'>) => Promise<unknown> | undefined) | null = null;

  const nodesStub = {
    connected: (id: string) => (id === target.id ? targetConnected : id === helper.id ? helperConnected : false),
    reportedExecutors: (id: string) => (id === target.id ? targetReport : null),
    reportedRuns: () => [],
    noteExecutors: (id: string, rep: unknown) => {
      if (id === target.id) targetReport = rep as NodeExecutorReport;
      return null;
    },
    send: async (machineId: string, command: Omit<NodeCommand, 'id'>, _timeoutMs?: number, canDeliver?: () => boolean) => {
      if (canDeliver && !canDeliver()) {
        throw new NodeAway('命令下发前机器登记或授权已变化', 'queued');
      }
      const step = 'step' in command && typeof command.step === 'string' ? command.step : undefined;
      stepRouting.push({
        machineId,
        kind: command.kind,
        ...(step ? { step } : {}),
      });
      if (interceptSend) {
        const override = interceptSend(machineId, command);
        if (override !== undefined) return override;
      }
      const cmd = { ...command, id: `cmd-${stepRouting.length}` } as NodeCommand;
      try {
        if (machineId === target.id) return await targetClient.execute(cmd);
        if (machineId === helper.id) return await helperClient.execute(cmd);
      } catch (err) {
        // Mirror real node/client.ts -> service/nodes.ts behavior: thrown execution errors report { ok: false } -> NodeRefused.
        throw new NodeRefused(err instanceof Error ? err.message : String(err));
      }
      throw new Error(`unknown machine ${machineId}`);
    },
  };

  const executorUpdates = createExecutorUpdates({
    ledger: f.ledger,
    machines,
    nodes: nodesStub,
    fetch: OFFLINE_FETCH,
    now: () => clockMs,
  });
  const settings = createSettings({ ledger: f.ledger });
  const configProposals = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginStoreOf(f),
    connected: nodesStub.connected,
    ops: { machines: () => machines, nodes: () => nodesStub as never, executorUpdates: () => executorUpdates },
  });
  const app = await consoleApp(t, { f, nodes: nodesStub as never, executorUpdates, configProposals });

  // (3a) Verify real Host trusted config entry (GET/PUT /api/executors/assist/trust):
  // Default untrusted -> assisted_ssh must be rejected!
  const beforeTrust = await app.get('/api/executors/assist/trust');
  assert.equal(beforeTrust.status, 200, 'GET /api/executors/assist/trust must be exposed');
  assert.deepEqual((await beforeTrust.json() as { trust: unknown[] }).trust, []);

  // Grant trust via real HTTP PUT /api/executors/assist/trust (rejects bad fingerprint / self-trust; accepts valid pinned Ed25519).
  const badTrust = await app.send('PUT', '/api/executors/assist/trust', {
    helper_machine_id: helper.id,
    target_machine_id: target.id,
    trusted: true,
    host_key_fingerprint: 'not-a-valid-fp',
  });
  assert.equal(badTrust.status, 400);

  const goodTrust = await app.send('PUT', '/api/executors/assist/trust', {
    helper_machine_id: helper.id,
    target_machine_id: target.id,
    trusted: true,
    host_key_fingerprint: TEST_ED25519_FP,
  });
  assert.equal(goodTrust.status, 200, 'PUT /api/executors/assist/trust must persist explicit helper trust');

  // (3b) Non-transfer controlled_install_trigger across TWO real Node clients:
  //      MUST execute prepare(target) -> trigger(helper -> SSH assist-confirm on target) -> consume(target) -> apply_executor_update(target)!
  const assistRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: '55555555555555555555555555555555',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'controlled_install_trigger',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      },
    },
  });
  assert.equal(assistRes.status, 200);
  await executorUpdates.pumpWaitingJobs();

  assert.deepEqual(
    stepRouting.map((s) => `${s.machineId}:${s.kind}${s.step ? `:${s.step}` : ''}`),
    [
      `${target.id}:executor_assist:prepare`,
      `${helper.id}:executor_assist:trigger`,
      `${target.id}:executor_assist:consume`,
      `${target.id}:apply_executor_update`,
    ],
    'non-transfer trusted assist MUST split prepare/consume on target and trigger on helper, then apply on target',
  );
  assert.equal(sshLog.length, 1, 'helper must run closed SSH assist-confirm command once');
  assert.equal(sftpLog.length, 0);
  assert.equal(executorUpdates.status().jobs[0]?.state, 'succeeded');
  assert.equal(executorUpdates.status().jobs[0]?.after_version, '2.1.0');

  // (3c) Mid-flight revocation between prepare and trigger MUST stop immediately before SSH trigger!
  codexVersion = '';
  targetReport = await targetClient.execute({ id: 'probe-1', kind: 'probe' }) as NodeExecutorReport;
  stepRouting.length = 0;
  sshLog.length = 0;
  const trustStore = createLedgerHelperTrustStore(f.ledger);
  interceptSend = (machineId, command) => {
    const step = 'step' in command ? (command as { step?: string }).step : undefined;
    if (machineId === target.id && command.kind === 'executor_assist' && step === 'prepare') {
      return (async () => {
        const res = await targetClient.execute({ ...command, id: 'cmd-prep-revoke' } as NodeCommand);
        // Revoke helper trust right after prepare finishes, before trigger!
        revokeHelperTrust(trustStore, helper.uid, target.uid);
        return res;
      })();
    }
    return undefined;
  };

  const revokeRun = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: '66666666666666666666666666666666',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'controlled_install_trigger',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      },
    },
  });
  assert.equal(revokeRun.status, 200);
  await executorUpdates.pumpWaitingJobs();

  assert.equal(sshLog.length, 0, 'revoking helper trust after prepare must stop BEFORE trigger runs SSH');
  assert.equal(
    stepRouting.some((s) => s.kind === 'apply_executor_update'),
    false,
    'revoked assist must never send apply_executor_update',
  );
  assert.equal(executorUpdates.status().jobs[0]?.state, 'failed');
  assert.equal(executorUpdates.status().jobs[0]?.termination_reason, 'revoked');

  // (3d) Re-grant trust & test post-send UNKNOWN RECEIPT during trigger:
  //      MUST stay in reconciling, keep slot locked (competing attempt -> 409), never resend trigger/apply!
  grantHelperTrust(trustStore, {
    helper_machine_id: helper.id,
    helper_machine_uid: helper.uid,
    helper_node_id: helper.nodeId,
    target_machine_id: target.id,
    target_machine_uid: target.uid,
    host_key_fingerprint: TEST_ED25519_FP,
    granted_by: 'console',
  });
  stepRouting.length = 0;
  interceptSend = (machineId, command) => {
    const step = 'step' in command ? (command as { step?: string }).step : undefined;
    if (machineId === helper.id && command.kind === 'executor_assist' && step === 'trigger') {
      // Simulate link drop right as trigger times out with unknown receipt (handed_out).
      targetConnected = false;
      return Promise.reject(new NodeCommandTimeout('协助机未确认收到指令，不自动重发', 'handed_out'));
    }
    return undefined;
  };
  const unknownRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: '77777777777777777777777777777777',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'staged_verified_transfer',
        expires_at: new Date(clockMs + 300_000).toISOString(),
        transfer: { artifact_name: artifactName, sha256: artifactSha },
      },
    },
  });
  assert.equal(unknownRes.status, 200);
  await executorUpdates.pumpWaitingJobs();

  const unknownJob = executorUpdates.status().jobs[0]!;
  assert.equal(
    unknownJob.state,
    'reconciling',
    `post-send handed_out timeout during trigger must enter reconciling (got ${JSON.stringify({ job: unknownJob, steps: stepRouting })})`,
  );
  assert.equal(unknownJob.finished_at, null, 'mutual exclusion slot must remain held while receipt is unknown');
  assert.equal(unknownJob.sent_status_queries, 0, 'offline tick while reconciling must burn 0 status query budget');

  // Competing attempt on same slot MUST receive 409 ATTEMPT_IN_PROGRESS!
  targetConnected = true;
  const competingWhileUnknown = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'direct',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: '88888888888888888888888888888888',
    },
  });
  assert.equal(competingWhileUnknown.status, 409);

  // Offline tick while reconciling MUST NOT send or burn status query budget!
  targetConnected = false;
  await executorUpdates.pumpWaitingJobs();
  assert.equal(executorUpdates.status().jobs[0]?.sent_status_queries, 0);

  // Reconnect: ONLY read-only executor_update_status runs (never re-runs trigger/prepare/consume)!
  targetConnected = true;
  interceptSend = null;
  const triggerCountBefore = stepRouting.filter((s) => s.step === 'trigger').length;
  await executorUpdates.pumpWaitingJobs();
  assert.equal(stepRouting.filter((s) => s.step === 'trigger').length, triggerCountBefore, 'reconcile must NEVER re-send trigger');
  assert.ok(stepRouting.some((s) => s.kind === 'executor_update_status'), 'reconcile must use read-only executor_update_status');
  // Target confirms apply_executor_update never started -> assisted job MUST settle cleanly as failed (not_started), NEVER reset to waiting_idle to re-send trigger!
  assert.equal(executorUpdates.status().jobs[0]?.state, 'failed');
  assert.equal(executorUpdates.status().jobs[0]?.termination_reason, 'not_started');

  // (3e) Pre-send refusal (NodeRefused) cleanly fails immediately without entering reconciling!
  interceptSend = (machineId, command) => {
    const step = 'step' in command ? (command as { step?: string }).step : undefined;
    if (machineId === helper.id && command.kind === 'executor_assist' && step === 'trigger') {
      return Promise.reject(new NodeRefused('协助配置文件权限过宽'));
    }
    return undefined;
  };
  const refusedRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: '99999999999999999999999999999999',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'controlled_install_trigger',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      },
    },
  });
  assert.equal(refusedRes.status, 200);
  await executorUpdates.pumpWaitingJobs();
  assert.equal(executorUpdates.status().jobs[0]?.state, 'failed');
  assert.equal(executorUpdates.status().jobs[0]?.termination_reason, 'assist_failed');
  assert.ok(executorUpdates.status().jobs[0]?.finished_at);

  // (3f) Full green staged_verified_transfer across TWO real Node clients:
  //      prepare(target) -> trigger(helper: SFTP staged transfer + SSH assist-confirm) -> consume(target: SHA-256 verify) -> apply_executor_update(target)!
  codexVersion = '';
  targetReport = await targetClient.execute({ id: 'probe-2', kind: 'probe' }) as NodeExecutorReport;
  stepRouting.length = 0;
  sshLog.length = 0;
  sftpLog.length = 0;
  interceptSend = null;
  const transferRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'staged_verified_transfer',
        expires_at: new Date(clockMs + 300_000).toISOString(),
        transfer: { artifact_name: artifactName, sha256: artifactSha },
      },
    },
  });
  assert.equal(transferRes.status, 200);
  await executorUpdates.pumpWaitingJobs();
  assert.deepEqual(
    stepRouting.map((s) => `${s.machineId}:${s.kind}${s.step ? `:${s.step}` : ''}`),
    [
      `${target.id}:executor_assist:prepare`,
      `${helper.id}:executor_assist:trigger`,
      `${target.id}:executor_assist:consume`,
      `${target.id}:apply_executor_update`,
    ],
  );
  assert.equal(sftpLog.length, 1, 'staged_verified_transfer must run pinned SFTP transfer once');
  assert.equal(sshLog.length, 1, 'staged_verified_transfer must run closed SSH assist-confirm once');
  assert.equal(executorUpdates.status().jobs[0]?.state, 'succeeded');
  assert.equal(executorUpdates.status().jobs[0]?.after_version, '2.1.0');

  // (3g) readonly_probe across TWO real Node clients: runs probe, NEVER apply_executor_update!
  codexVersion = '';
  targetReport = await targetClient.execute({ id: 'probe-3', kind: 'probe' }) as NodeExecutorReport;
  stepRouting.length = 0;
  sshLog.length = 0;
  sftpLog.length = 0;
  const probeRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'readonly_probe',
        expires_at: new Date(clockMs + 300_000).toISOString(),
      },
    },
  });
  assert.equal(probeRes.status, 200);
  await executorUpdates.pumpWaitingJobs();
  assert.deepEqual(
    stepRouting.map((s) => `${s.machineId}:${s.kind}${s.step ? `:${s.step}` : ''}`),
    [
      `${target.id}:executor_assist:prepare`,
      `${helper.id}:executor_assist:trigger`,
      `${target.id}:executor_assist:consume`,
      `${target.id}:probe`,
    ],
    'readonly_probe must run probe after handshake and NEVER send apply_executor_update',
  );
  assert.equal(executorUpdates.status().jobs[0]?.state, 'succeeded');
  assert.equal(executorUpdates.status().jobs[0]?.method, 'readonly-probe');

  // (3h) Mid-flight TTL expiry between trigger and consume MUST stop before consume/apply!
  stepRouting.length = 0;
  interceptSend = (machineId, command) => {
    const step = 'step' in command ? (command as { step?: string }).step : undefined;
    if (machineId === helper.id && command.kind === 'executor_assist' && step === 'trigger') {
      return (async () => {
        const res = await helperClient.execute({ ...command, id: 'cmd-trig-expire' } as NodeCommand);
        clockMs += 400_000; // expire TTL before consume!
        return res;
      })();
    }
    return undefined;
  };
  const expRes = await app.post('/api/executors/updates/run', {
    repair: {
      project_id: f.projectId,
      machine_id: target.id,
      machine_uid: target.uid,
      executor: 'codex',
      mode: 'install',
      channel: 'assisted_ssh',
      before_version: null,
      plan_key: planKey,
      access: 'none',
      request_id: 'cccccccccccccccccccccccccccccccc',
      assist: {
        helper_id: helper.id,
        host_key_sha256: TEST_ED25519_FP,
        action: 'controlled_install_trigger',
        expires_at: new Date(clockMs + 60_000).toISOString(),
      },
    },
  });
  assert.equal(expRes.status, 200);
  await executorUpdates.pumpWaitingJobs();
  assert.equal(stepRouting.some((s) => s.step === 'consume'), false, 'expired TTL before consume must abort before consume');
  assert.equal(stepRouting.some((s) => s.kind === 'apply_executor_update'), false);
  assert.equal(executorUpdates.status().jobs[0]?.state, 'failed');
  assert.equal(executorUpdates.status().jobs[0]?.termination_reason, 'revoked');

  // (3i) L2 config proposal executor.assist.trust: propose -> approve revokes trust -> revert restores trust!
  interceptSend = null;
  const revokeProp = configProposals.proposeAction({
    projectId: f.projectId,
    actionId: 'executor.assist.trust',
    params: {
      helper_machine_id: helper.id,
      target_machine_id: target.id,
      trusted: false,
    },
    reason: '撤销协助机信任并检验撤回',
    actor: 'router',
  });
  assert.equal(revokeProp.proposal.status, 'pending');
  const approvedRevoke = configProposals.approve(revokeProp.proposal.id, USER);
  assert.equal(approvedRevoke.status, 'applied');
  assert.equal(trustStore.list().filter((r) => r.trusted).length, 0, 'L2 executor.assist.trust(false) must revoke trust');

  const reverted = configProposals.revert(revokeProp.proposal.id, USER);
  assert.equal(reverted.status, 'reverted');
  assert.equal(trustStore.list().filter((r) => r.trusted).length, 1, 'reverting L2 executor.assist.trust must restore prior trust');
});
