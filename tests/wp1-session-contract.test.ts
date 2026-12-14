// Prevent regressions of WP1 unified session, worker model freezing/CAS, and Lead process isolation
// contracts (S-01 through S-07, D-08, D-09): single-writer frozen inputs, approval/override anchoring,
// wake non-interference, empty-input reversion, CAS/batch conflict 409s, pre-dispatch drift verification,
// v72 column readiness, attempt_seq isolation, 600-chunk text_delta non-eviction, terminal publish order,
// and honest post-restart process unavailability.
import './loopback-net-guard.ts';
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../service/db.ts';
import { createLeadProcessStore } from '../service/lead-process-store.ts';
import { openLedger } from '../service/ledger.ts';
import { insertQueuedInputWithModel, workerModelStore } from '../service/worker-model.ts';
import type { LeadProcessSnapshot } from '../shared/lead-process.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, codexTier, fixture, testCredentialRef, USER } from './helpers.ts';

const CLAUDE_M1 = { executor: 'claude', model: 'sonnet-next', effort: 'medium' } as const;
const CODEX_M2 = { executor: 'codex', model: 'tier-standard-custom', effort: 'high' } as const;

function setupMultiExecutorFixture(t: TestContext) {
  const f = fixture(t);
  f.ledger.putAccount(
    { id: 'acc-claude', name: 'Claude WP1', executor: 'claude', tiers: { standard: claudeTier('default-claude') } },
    USER,
    testCredentialRef('acc-claude'),
  );
  f.ledger.putAccount(
    { id: 'acc-codex', name: 'Codex WP1', executor: 'codex', tiers: { standard: codexTier('default-codex') } },
    USER,
    testCredentialRef('acc-codex'),
  );
  const now = new Date().toISOString();
  f.ledger.noteModels('acc-claude', [
    { id: 'default-claude', efforts: ['medium', 'high'] },
    { id: 'sonnet-next', efforts: ['medium', 'high'] },
  ], now);
  f.ledger.noteModels('acc-codex', [
    { id: 'default-codex', efforts: ['medium', 'high'] },
    { id: 'tier-standard-custom', efforts: ['medium', 'high'] },
  ], now);
  f.ledger.setWhitelist({ console: ['console', 'user'], user: ['user'] }, USER);
  return f;
}

function startRun(f: ReturnType<typeof fixture>, taskId: string) {
  const run = f.ledger.createRun(taskId, f.login, USER);
  f.ledger.markRunRunning(run.id);
  return run;
}

test('S-01: approval.override writes frozen worker_model on its queued input and resolves batch cleanly', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.queuedTask();
  const run = startRun(f, task.id);
  f.ledger.settleRun(run.id, 0, { status: 'waiting', summary: 'need choice', ask: [{ question: 'Scope?', options: ['A', 'B'] }] });
  const [approval] = f.ledger.listApprovals(task.id);
  assert.ok(approval);

  // Answer initially under default model, run and hold, switch model to CODEX_M2, then override.
  f.ledger.answerApproval(approval.id, ['A'], 'console', 'console');
  const nextRun = startRun(f, task.id);
  f.ledger.settleRun(nextRun.id, 1, { status: 'failed', summary: 'hold for override' });
  assert.equal(f.ledger.getTask(task.id).state, 'held');

  f.ledger.setWorkerModel(task.id, CODEX_M2, USER);
  const app = await consoleApp(t, { f });
  const versionBefore = (f.ledger as unknown as { workerModelVersion?: (id: string) => number }).workerModelVersion?.(task.id);
  assert.equal(typeof versionBefore, 'number', 'workerModelVersion must be exposed on ledger');

  const overrideRes = await app.post(`/api/approvals/${approval.id}/override`, {
    answers: ['B'],
    expected_model_version: versionBefore,
  });
  assert.equal(overrideRes.status, 200);

  const batch = f.ledger.workerBatch(task.id);
  assert.equal(batch.inputs.length, 1, 'override must create one frozen queued input');
  assert.deepEqual(batch.selection, CODEX_M2, 'S-01: override input must freeze current explicit selection');

  const taskRes = await app.get(`/api/tasks/${task.id}`);
  assert.equal(taskRes.status, 200);
  const page = (await taskRes.json()) as { inputs: Array<{ id: string; state: string; worker_model?: unknown; kind?: string }> };
  const queued = page.inputs.filter((i) => i.state === 'queued');
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0]!.worker_model, CODEX_M2);
  assert.equal(queued[0]!.kind, 'override');
});

test('S-02: task.wake moves waiting_timer to queued without overwriting frozen selection or injecting empty round', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.newTask();
  f.ledger.setWorkerModel(task.id, CLAUDE_M1, USER);
  f.ledger.queueTask(task.id, USER);
  const inp = f.ledger.addInput(task.id, 'follow up with frozen claude model', USER);
  const past = new Date(Date.now() - 5_000).toISOString();
  f.ledger.scheduleWake(task.id, past, USER, 'scheduled retry');
  assert.equal(f.ledger.getTask(task.id).state, 'waiting_timer');

  // Switch picker to default while waiting; task.wake must NOT turn into retry or overwrite frozen input.
  f.ledger.setWorkerModel(task.id, null, USER);
  const woken = f.ledger.fireDueWakes(new Date());
  assert.ok(woken.includes(task.id));
  assert.equal(f.ledger.getTask(task.id).state, 'queued');

  const batch = f.ledger.workerBatch(task.id);
  assert.deepEqual(batch.inputs.map((i) => i.id), [inp], 'S-02: task.wake must not inject an empty round ahead of queued input');
  assert.deepEqual(batch.selection, CLAUDE_M1, 'S-02: frozen selection must survive task.wake');
  const pendingRound = (f.ledger as unknown as {
    workerPendingRound?: (id: string) => { source: string; locked: boolean; selection: unknown; input_count: number };
  }).workerPendingRound?.(task.id);
  assert.ok(pendingRound, 'workerPendingRound must be exposed on ledger');
  assert.equal(pendingRound.source, 'input');
  assert.equal(pendingRound.locked, true);
  assert.equal(pendingRound.input_count, 1);
});

test('S-03: approval.answer atomically leads the unblocking round ahead of pre-existing different-model followup', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.queuedTask();
  const run = startRun(f, task.id);
  f.ledger.settleRun(run.id, 0, { status: 'waiting', summary: 'need approval', ask: [{ question: 'Proceed?', options: ['A', 'B'] }] });
  assert.equal(f.ledger.getTask(task.id).state, 'waiting_person');

  // Pre-existing followup frozen under CLAUDE_M1 while waiting_person.
  f.ledger.setWorkerModel(task.id, CLAUDE_M1, USER);
  const preInputId = f.ledger.addInput(task.id, 'extra note under claude', USER);

  // Switch model to CODEX_M2 and submit approval.answer.
  f.ledger.setWorkerModel(task.id, CODEX_M2, USER);
  const [approval] = f.ledger.listApprovals(task.id);
  assert.ok(approval);
  const ans = f.ledger.answerApproval(approval.id, ['B'], 'console', 'console');
  assert.equal(ans.status, 'accepted');
  assert.ok(ans.input_id);
  assert.equal(f.ledger.getTask(task.id).state, 'queued');

  const batch = f.ledger.workerBatch(task.id);
  assert.deepEqual(batch.inputs.map((i) => i.id), [ans.input_id], 'S-03: approval answer must lead the first unblocking round');
  assert.deepEqual(batch.selection, CODEX_M2);
  const pendingRound = (f.ledger as unknown as { workerPendingRound?: (id: string) => { source: string; locked: boolean } }).workerPendingRound?.(task.id);
  assert.equal(pendingRound?.source, 'approval');
  assert.equal(pendingRound?.locked, true);

  const queuedAfter = f.ledger.listInputs(task.id).filter((i) => i.state === 'queued');
  assert.equal(queuedAfter.length, 2);
  assert.ok(queuedAfter.some((i) => i.id === preInputId));
});

test('S-04: deleting or voiding last rework/continue input reverts task state instead of empty default run', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.queuedTask();
  const run = startRun(f, task.id);
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'ready for review' });
  assert.equal(f.ledger.getTask(task.id).state, 'ready');

  // Rework under explicit CODEX_M2, then delete that sole rework input.
  f.ledger.setWorkerModel(task.id, CODEX_M2, USER);
  const rwInputId = f.ledger.reworkTask(task.id, 'fix edge case', task.revision, USER);
  assert.equal(f.ledger.getTask(task.id).state, 'queued');
  f.ledger.deleteInput(task.id, rwInputId, USER);
  assert.equal(f.ledger.getTask(task.id).state, 'ready', 'S-04: deleting sole rework input must revert task to ready');

  // Also test voidInput on a continueTask from held -> queued -> voidInput -> held.
  const task2 = f.queuedTask();
  f.ledger.holdTask(task2.id, 'paused manually', USER);
  assert.equal(f.ledger.getTask(task2.id).state, 'held');
  f.ledger.setWorkerModel(task2.id, CLAUDE_M1, USER);
  const cont = f.ledger.continueTask(task2.id, 'resume with note', task2.revision, USER);
  assert.equal(f.ledger.getTask(task2.id).state, 'queued');
  f.ledger.voidInput(cont.id, USER);
  assert.equal(f.ledger.getTask(task2.id).state, 'held', 'S-04: voiding sole continue input from held must revert task to held');
});

test('S-05: concurrent model PUT vs write action returns 409 MODEL_SELECTION_STALE and legacy omitting version sets header', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.queuedTask();
  const app = await consoleApp(t, { f });

  const v0 = (await (await app.get(`/api/tasks/${task.id}/chat-model`)).json()) as { model_selection_version?: number };
  assert.equal(typeof v0.model_selection_version, 'number');

  f.ledger.setWorkerModel(task.id, CODEX_M2, USER);
  const v1 = (await (await app.get(`/api/tasks/${task.id}/chat-model`)).json()) as { model_selection_version?: number };
  assert.equal(v1.model_selection_version, (v0.model_selection_version ?? 0) + 1);

  const staleRes = await app.post(`/api/tasks/${task.id}/continue`, {
    note: 'Please also update docs',
    expected_model_version: v0.model_selection_version,
  });
  assert.equal(staleRes.status, 409);
  const staleBody = (await staleRes.json()) as { code?: string };
  assert.equal(staleBody.code, 'MODEL_SELECTION_STALE');
  assert.equal(f.ledger.listInputs(task.id).length, 0, 'rejected stale continue must not insert input');

  const staleInputRes = await app.post(`/api/tasks/${task.id}/inputs`, {
    text: 'stale interject',
    expected_model_version: v0.model_selection_version,
  });
  assert.equal(staleInputRes.status, 409);
  assert.equal(((await staleInputRes.json()) as { code?: string }).code, 'MODEL_SELECTION_STALE');

  const freshRes = await app.post(`/api/tasks/${task.id}/continue`, {
    note: 'Fresh continue with matching version',
    expected_model_version: v1.model_selection_version,
  });
  assert.equal(freshRes.status, 201);
  assert.deepEqual(f.ledger.workerBatch(task.id).selection, CODEX_M2);

  const legacyRes = await app.post(`/api/tasks/${task.id}/inputs`, {
    text: 'legacy client input',
  });
  assert.equal(legacyRes.status, 201);
  assert.equal(legacyRes.headers.get('x-tycho-model-cas'), 'legacy_unverified');
});

test('S-06: resume with explicit model conflicting with pre-existing queued input returns 409 MODEL_BATCH_CONFLICT unless override_queued_inputs', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.queuedTask();
  f.ledger.holdTask(task.id, 'hold with frozen input', USER);

  f.ledger.setWorkerModel(task.id, CLAUDE_M1, USER);
  const oldInputId = f.ledger.addInput(task.id, 'earlier frozen input under claude', USER);
  assert.equal(f.ledger.getTask(task.id).state, 'held');

  const app = await consoleApp(t, { f });
  const conflictRes = await app.post(`/api/tasks/${task.id}/resume`, {
    model_selection: CODEX_M2,
    override_queued_inputs: false,
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = (await conflictRes.json()) as { code?: string };
  assert.equal(conflictBody.code, 'MODEL_BATCH_CONFLICT');
  assert.equal(f.ledger.getTask(task.id).state, 'held', 'task must remain held on MODEL_BATCH_CONFLICT');
  assert.deepEqual(f.ledger.workerBatch(task.id).selection, CLAUDE_M1, 'pre-existing frozen input must not be mutated');

  const okRes = await app.post(`/api/tasks/${task.id}/resume`, {
    model_selection: CODEX_M2,
    override_queued_inputs: true,
  });
  assert.equal(okRes.status, 200);
  assert.equal(f.ledger.getTask(task.id).state, 'queued');
  const batch = f.ledger.workerBatch(task.id);
  assert.deepEqual(batch.inputs.map((i) => i.id), [oldInputId]);
  assert.deepEqual(batch.selection, CODEX_M2);
});

test('Pre-dispatch drift guard (Counterexample F): createRun rejects drifted input batch or selection fingerprint', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const task = f.queuedTask();
  const fpFn = (f.ledger as unknown as {
    workerBatchFingerprint?: (id: string) => { inputIdsHash: string; selectionHash: string };
  }).workerBatchFingerprint;
  assert.equal(typeof fpFn, 'function', 'ledger must expose workerBatchFingerprint');
  const before = fpFn!.call(f.ledger, task.id);

  // A new input arrives between prepare() and createRun().
  f.ledger.addInput(task.id, 'late input before createRun', USER);
  assert.throws(
    () => f.ledger.createRun(task.id, {
      ...f.login,
      expectedInputIdsHash: before.inputIdsHash,
      expectedSelectionHash: before.selectionHash,
    } as Parameters<typeof f.ledger.createRun>[1], USER),
    /输入|模型|变更/,
    'createRun must abort when prepared batch inputs or selection drifted',
  );
  assert.equal(f.ledger.listRuns(task.id).length, 0);
});

test('WP0 v72 native columns readiness: workerModelStore uses first-class v72 columns with zero change-table scans and survives reopen', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-wp1-v72-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'ledger.db');

  const l1 = openLedger(dbPath);
  const projectId = l1.createProject({ name: 'v72 proof', loginMode: 'all' }, USER);
  const task = l1.createTask({ projectId, title: 'v72 native cols', goal: 'verify v72 columns' }, USER);
  l1.close();

  const db = new Db(dbPath, false);
  const store = workerModelStore(db, (fn) => db.transaction(fn));
  assert.equal(store.storageMode, 'v72_columns');
  store.setWorkerModel(task.id, CODEX_M2, USER);
  const taskRow = db.get<{ model_selection_json: string | null; model_selection_version: number }>(
    'SELECT model_selection_json, model_selection_version FROM task WHERE id = ?',
    task.id,
  )!;
  assert.deepEqual(JSON.parse(taskRow.model_selection_json!), CODEX_M2);
  assert.equal(taskRow.model_selection_version, 1);

  const insertRes = (store as unknown as {
    insertQueuedInput?: (args: {
      taskId: string;
      text: string;
      actor: string;
      messageId?: string | null;
      kind: 'followup' | 'rework' | 'approval' | 'override' | 'auto_proceed';
      selection?: typeof CODEX_M2 | null;
    }) => { id: string; selection: typeof CODEX_M2 | null };
  }).insertQueuedInput?.({
    taskId: task.id,
    text: 'override via v72 column',
    actor: 'console',
    kind: 'override',
  });
  assert.ok(insertRes, 'workerModelStore must expose single insertQueuedInput writer');
  db.run('DELETE FROM change');
  db.close();

  const db2 = new Db(dbPath, false);
  t.after(() => db2.close());
  const store2 = workerModelStore(db2, (fn) => db2.transaction(fn));
  assert.deepEqual(store2.workerModel(task.id), CODEX_M2);
  assert.equal((store2 as unknown as { workerModelVersion: (id: string) => number }).workerModelVersion(task.id), 1);
  const batch = store2.workerBatch(task.id);
  assert.deepEqual(batch.inputs.map((i) => i.id), [insertRes.id]);
  assert.deepEqual(batch.selection, CODEX_M2);
});

test('S-07: LeadProcessStore isolates attempt_seq, prevents 600 text_delta chunks from evicting tools, orders markEnded before terminal message, and reports unavailable after restart', async (t) => {
  const f = fixture(t);
  let remoteReadCalls = 0;
  const store = createLeadProcessStore({
    remoteOutputReader: async () => {
      remoteReadCalls += 1;
      return null;
    },
  });
  const app = await consoleApp(t, { f, leadProcess: store });
  const msg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 's07-turn',
    actor: 'console',
    text: 'Inspect tasks',
    projectId: f.projectId,
  });
  const scope = { messageId: msg.id, projectId: f.projectId, leadId: null };

  store.beginTurn(scope, { attemptSeq: 1, remoteTurnId: 'rt_1', machineId: 'remote-a' } as Parameters<typeof store.beginTurn>[1]);
  store.recordNativeEvent(scope, {
    event: { kind: 'tool.start', id: 't1', category: 'read', name: 'Read', title: 'read_file' },
    source: 'native',
  });
  store.recordNativeEvent(scope, {
    event: { kind: 'tool.end', id: 't1', isError: false, output: { text: 'attempt-1 output' } },
    source: 'native',
  });

  // Attempt 2 on host: must reset ring/results and clear stale remoteTurnId/remoteMachineId.
  store.beginTurn(scope, { attemptSeq: 2, remoteTurnId: null, machineId: null });
  store.recordNativeEvent(scope, {
    event: { kind: 'tool.start', id: 't2', category: 'other', name: 'list_tasks', title: 'list_tasks' },
    source: 'native',
  });
  store.recordNativeEvent(scope, {
    event: { kind: 'tool.end', id: 't2', isError: false, output: { text: 'attempt-2 output' } },
    source: 'native',
  });
  for (let i = 0; i < 600; i += 1) {
    store.recordNativeEvent(scope, {
      event: { kind: 'text', text: `chunk-${i} ` },
      source: 'native',
      channel: 'final_draft',
    } as Parameters<typeof store.recordNativeEvent>[1]);
  }

  const seam = (store as unknown as {
    settleTurnAndPublish?: (
      turnId: string,
      opts: { attemptSeq?: number; finalReplyPresent: boolean; finalReplyText?: string },
      publishTerminal: () => void,
    ) => void;
  }).settleTurnAndPublish;
  assert.equal(typeof seam, 'function', 'WP2 seam settleTurnAndPublish must exist on LeadProcessStore');

  const order: string[] = [];
  seam!.call(store, msg.id, { attemptSeq: 2, finalReplyPresent: true, finalReplyText: 'All tasks inspected.' }, () => {
    const snapDuringPublish = store.snapshot(scope);
    assert.equal(snapDuringPublish.ended, true, 'markEnded must complete BEFORE terminal message publishes');
    order.push('process.markEnded');
    order.push('message.terminal');
  });
  assert.deepEqual(order, ['process.markEnded', 'message.terminal']);

  const httpRes = await app.get(`/api/messages/${msg.id}/process?after=0&attempt=1`);
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.headers.get('cache-control'), 'no-store');
  const snap = (await httpRes.json()) as LeadProcessSnapshot & { attempt_seq?: number };
  assert.equal(snap.available, true);
  assert.equal(snap.attempt_seq, 2);
  assert.equal(snap.dropped, 0, '600 final_draft chunks must not cause any process ring drops');
  assert.equal(snap.events.length, 2, 'only attempt 2 process events (t2 start/end) should be in process ring');
  const toolIds = [...new Set(snap.events.filter((e) => e.event.kind.startsWith('tool.')).map((e) => (e.event as { id: string }).id))];
  assert.deepEqual(toolIds, ['t2'], 'attempt 1 t1 must be excluded and attempt 2 t2 preserved');

  // Stale remoteTurnId cleared -> must not call remoteOutputReader for rt_1.
  const missingRead = await store.readResult(scope, 'nonexistent_call');
  assert.equal(missingRead.available, false);
  assert.equal(missingRead.reason, 'no_output');
  assert.equal(remoteReadCalls, 0, 'stale remoteTurnId must be cleared on attempt 2 host switch');

  // 600 stream_event text_delta lines via ingestLocalLine ALSO never evict preceding tools.
  const msgLocal = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 's07-local-600',
    actor: 'console',
    text: 'Local 600 chunks',
    projectId: f.projectId,
  });
  const localScope = { messageId: msgLocal.id, projectId: f.projectId, leadId: null };
  store.beginTurn(localScope, { attemptSeq: 1, sourceKey: 'ctx-local' } as Parameters<typeof store.beginTurn>[1]);
  store.ingestLocalLine(localScope, 'ctx-local', JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tu_keep', name: 'Read', input: { file_path: 'README.md' } }] },
  }));
  store.ingestLocalLine(localScope, 'ctx-local', JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu_keep', content: 'ok', is_error: false }] },
  }));
  for (let i = 0; i < 600; i += 1) {
    store.ingestLocalLine(localScope, 'ctx-local', JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `tok-${i} ` } },
    }));
  }
  const localSnap = store.snapshot(localScope);
  assert.equal(localSnap.dropped, 0, '600 coalesced local text_delta chunks must not drop any events');
  assert.ok(localSnap.events.some((e) => e.event.kind === 'tool.start' && e.event.id === 'tu_keep'), 'tu_keep must stay in ring');
  assert.ok(localSnap.events.some((e) => e.event.kind === 'tool.end' && e.event.id === 'tu_keep'), 'tu_keep end must stay in ring');

  // Simulate Host restart: fresh in-memory store honestly reports unavailable.
  const restartedStore = createLeadProcessStore();
  const appAfterRestart = await consoleApp(t, { f, leadProcess: restartedStore });
  const afterRestartRes = await appAfterRestart.get(`/api/messages/${msg.id}/process`);
  assert.equal(afterRestartRes.status, 200);
  const afterRestartSnap = (await afterRestartRes.json()) as LeadProcessSnapshot;
  assert.equal(afterRestartSnap.available, false);
  assert.equal(afterRestartSnap.persisted, false);
  assert.equal(afterRestartSnap.reason, 'history_missing');
});

test('WP0-v72: fresh ledger runs workerModelStore in native v72_columns mode, preserves #224 queued inputs, and strips raw JSON columns', async (t) => {
  const f = setupMultiExecutorFixture(t);
  assert.equal(f.ledger.workerModelStore.storageMode, 'v72_columns', 'WP0 v72 ledger must use native v72_columns mode');

  const task = f.newTask();
  f.ledger.workerModelStore.setWorkerModel(task.id, CLAUDE_M1, USER);
  assert.deepEqual(f.ledger.workerModelStore.workerModel(task.id), CLAUDE_M1);

  f.ledger.queueTask(task.id, USER);
  const firstInputId = f.ledger.addInput(task.id, 'frozen under claude', USER);

  // Switch task picker to CODEX_M2; already queued input must NEVER be overwritten (#224).
  f.ledger.setWorkerModel(task.id, CODEX_M2, USER);
  const continueRes = f.ledger.continueTask(task.id, 'active continue under codex', undefined, USER);
  assert.equal(continueRes.active, true);

  // Inspect raw SQLite v72 columns directly — zero v71 setting bridge rows.
  const rawDb = new DatabaseSync(join(f.dir, 'ledger.db'), { readOnly: true });
  try {
    const bridgeRows = rawDb.prepare("SELECT key FROM setting WHERE key LIKE 'worker_model_state.%'").all();
    assert.equal(bridgeRows.length, 0, 'v72 must not write v71 setting bridge rows');

    const taskRow = rawDb.prepare('SELECT model_selection_json, model_selection_version, pending_round_json FROM task WHERE id = ?').get(task.id) as {
      model_selection_json: string | null;
      model_selection_version: number;
      pending_round_json: string | null;
    };
    assert.deepEqual(JSON.parse(taskRow.model_selection_json!), CODEX_M2);
    assert.equal(taskRow.model_selection_version, 2);
    assert.ok(taskRow.pending_round_json !== null, 'pending_round_json must be populated on task');

    const inputRows = rawDb.prepare('SELECT id, kind, worker_model_json FROM input WHERE task_id = ? ORDER BY rowid').all(task.id) as Array<{
      id: string;
      kind: string;
      worker_model_json: string | null;
    }>;
    assert.equal(inputRows.length, 2);
    assert.equal(inputRows[0]!.id, firstInputId);
    assert.equal(inputRows[0]!.kind, 'followup');
    assert.deepEqual(JSON.parse(inputRows[0]!.worker_model_json!), CLAUDE_M1, '#224 queued input must never be overwritten');
    assert.equal(inputRows[1]!.id, continueRes.id);
    assert.equal(inputRows[1]!.kind, 'continue');
    assert.deepEqual(JSON.parse(inputRows[1]!.worker_model_json!), CODEX_M2);
  } finally {
    rawDb.close();
  }

  // HTTP task detail strips raw worker_model_json/origin_json while surfacing parsed worker_model & kind.
  const app = await consoleApp(t, { f });
  const taskRes = await app.get(`/api/tasks/${task.id}`);
  assert.equal(taskRes.status, 200);
  const detail = (await taskRes.json()) as {
    inputs: Array<Record<string, unknown>>;
    worker_model_version: number;
  };
  assert.equal(detail.worker_model_version, 2);
  assert.equal(detail.inputs.length, 2);
  assert.equal('worker_model_json' in detail.inputs[0]!, false, 'raw worker_model_json must not leak in HTTP view');
  assert.equal('origin_json' in detail.inputs[0]!, false, 'raw origin_json must not leak in HTTP view');
  assert.deepEqual(detail.inputs[0]!.worker_model, CLAUDE_M1);
  assert.equal(detail.inputs[0]!.kind, 'followup');
  assert.deepEqual(detail.inputs[1]!.worker_model, CODEX_M2);
  assert.equal(detail.inputs[1]!.kind, 'continue');
});

test('WP0-v72: topic CAS via router_segment.model_selection_version, message.router_model_json freeze, and X-Tycho-Model-Cas headers', async (t) => {
  const reportAt = new Date().toISOString();
  const report = {
    at: reportAt,
    executors: [
      { executor: 'claude', installed: true, logged_in: true, asked_at: reportAt, version: '2.1.309', credential: { adopted: true }, models: { list: [{ id: 'default-claude', efforts: ['medium', 'high'] }, { id: 'sonnet-next', efforts: ['medium', 'high'] }] } },
      { executor: 'codex', installed: true, logged_in: true, asked_at: reportAt, version: '0.162.0', credential: { adopted: true }, models: { list: [{ id: 'default-codex', efforts: ['medium', 'high'] }, { id: 'tier-standard-custom', efforts: ['medium', 'high'] }] } },
    ],
  };
  let hostId = 'local-host';
  const f = fixture(t, {
    localRouteModels: (login) => (login.executor === 'claude' ? report.executors[0]!.models.list : report.executors[1]!.models.list),
  });
  f.ledger.setWhitelist({ console: ['console', 'user'], user: ['user'] }, USER);
  hostId = f.ledger.hostMachine() ?? 'local-host';
  if (!f.ledger.hostMachine()) {
    f.ledger.joinMachine({
      id: hostId, nodeId: hostId, host: '127.0.0.1', platform: 'linux',
      tokenHash: 'fake', ephemeral: false, source: null, local: true,
    }, USER);
  }
  f.ledger.putMachineLogin({ machine: hostId, executor: 'claude', tiers: { standard: claudeTier('default-claude') } }, USER);
  f.ledger.putMachineLogin({ machine: hostId, executor: 'codex', tiers: { standard: codexTier('default-codex') } }, USER);
  const mlClaude = f.ledger.getMachineLogin(hostId, 'claude')!.id;
  const mlCodex = f.ledger.getMachineLogin(hostId, 'codex')!.id;
  f.ledger.setProjectMachines(f.projectId, [f.ledger.getMachine(hostId)!.uid], USER);
  f.ledger.setProjectLogins(f.projectId, [mlClaude, mlCodex], USER);
  f.ledger.setTierDispatchSlots('standard', { p1: [mlClaude, mlCodex], p2: [], off: [] });
  f.ledger.setProjectRouter(f.projectId, mlClaude, 'standard', USER);
  const seg = f.ledger.ensureSegment(f.projectId, null);
  const stubNodes = {
    connected: (id: string) => id === hostId,
    reportedExecutors: (id: string) => (id === hostId ? report : null),
    supportsLeadTurns: () => true,
    supportsIndependentReview: () => true,
    reportedCapabilities: () => ({}),
    lastSeen: () => reportAt,
    online: () => [hostId],
  } as unknown as NonNullable<Parameters<typeof consoleApp>[1]>['nodes'];
  const app = await consoleApp(t, { f, nodes: stubNodes });

  // GET /api/projects/:id/chat-model returns model_selection_version: 0 on fresh segment.
  const getRes = await app.get(`/api/projects/${f.projectId}/chat-model`);
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { topic: string | null; model_selection_version?: number };
  assert.equal(getBody.topic, seg.id);
  assert.equal(getBody.model_selection_version, 0);

  // PUT with expected_model_version: 0 -> 200 verified + increments router_segment.model_selection_version to 1.
  const putOk = await app.send('PUT', `/api/projects/${f.projectId}/chat-model`, {
    topic: seg.id,
    selection: CLAUDE_M1,
    expected_model_version: 0,
  });
  const putOkText = await putOk.text();
  assert.equal(putOk.status, 200, `putOk failed: ${putOkText}`);
  assert.equal(putOk.headers.get('x-tycho-model-cas'), 'verified');
  const putOkBody = JSON.parse(putOkText) as { model_selection_version?: number; model_cas?: string };
  assert.equal(putOkBody.model_selection_version, 1);
  assert.equal(putOkBody.model_cas, 'verified');

  // PUT with stale expected_model_version: 0 -> 409 MODEL_SELECTION_STALE.
  const CLAUDE_ALT = { executor: 'claude', model: 'default-claude', effort: 'high' } as const;
  const putStale = await app.send('PUT', `/api/projects/${f.projectId}/chat-model`, {
    topic: seg.id,
    selection: CLAUDE_ALT,
    expected_model_version: 0,
  });
  assert.equal(putStale.status, 409);
  const putStaleBody = (await putStale.json()) as { code?: string };
  assert.equal(putStaleBody.code, 'MODEL_SELECTION_STALE');

  // Legacy PUT omitting expected_model_version -> 200 legacy_unverified + increments to 2.
  const putLegacy = await app.send('PUT', `/api/projects/${f.projectId}/chat-model`, {
    topic: seg.id,
    selection: CLAUDE_ALT,
  });
  assert.equal(putLegacy.status, 200);
  assert.equal(putLegacy.headers.get('x-tycho-model-cas'), 'legacy_unverified');
  const putLegacyBody = (await putLegacy.json()) as { model_selection_version?: number; model_cas?: string };
  assert.equal(putLegacyBody.model_selection_version, 2);
  assert.equal(putLegacyBody.model_cas, 'legacy_unverified');

  // POST /api/messages with stale expected_model_version -> 409 MODEL_SELECTION_STALE.
  const staleMsg = await app.post('/api/messages', {
    project_id: f.projectId,
    text: 'stale send should fail',
    topic: seg.id,
    expected_model_version: 1,
  });
  assert.equal(staleMsg.status, 409);
  assert.equal(((await staleMsg.json()) as { code?: string }).code, 'MODEL_SELECTION_STALE');

  // POST /api/messages with current expected_model_version: 2 -> 201 verified & freezes message.router_model_json.
  const okMsg = await app.post('/api/messages', {
    project_id: f.projectId,
    text: 'verified send freezes claude alt',
    topic: seg.id,
    expected_model_version: 2,
  });
  assert.equal(okMsg.status, 201);
  assert.equal(okMsg.headers.get('x-tycho-model-cas'), 'verified');
  const okMsgBody = (await okMsg.json()) as { id: string };

  // Legacy POST /api/messages omitting expected_model_version -> 201 legacy_unverified.
  const legacyMsg = await app.post('/api/messages', {
    project_id: f.projectId,
    text: 'legacy send accepted under current model',
    topic: seg.id,
  });
  assert.equal(legacyMsg.status, 201);
  assert.equal(legacyMsg.headers.get('x-tycho-model-cas'), 'legacy_unverified');

  // Changing topic model later must NOT overwrite frozen message.router_model_json.
  await app.send('PUT', `/api/projects/${f.projectId}/chat-model`, {
    topic: seg.id,
    selection: null,
    expected_model_version: 2,
  });
  const rawDb = new DatabaseSync(join(f.dir, 'ledger.db'), { readOnly: true });
  try {
    const segRow = rawDb.prepare('SELECT model_selection_version FROM router_segment WHERE id = ?').get(seg.id) as { model_selection_version: number };
    assert.equal(segRow.model_selection_version, 3);
    const msgRow = rawDb.prepare('SELECT router_model_json FROM message WHERE id = ?').get(okMsgBody.id) as { router_model_json: string | null };
    assert.deepEqual(JSON.parse(msgRow.router_model_json!), CLAUDE_ALT);
  } finally {
    rawDb.close();
  }

  // Task PUT /api/tasks/:id/chat-model also emits X-Tycho-Model-Cas and model_cas.
  const task = f.newTask();
  const taskPutVerified = await app.send('PUT', `/api/tasks/${task.id}/chat-model`, {
    selection: CLAUDE_M1,
    expected_model_version: 0,
  });
  const taskPutVerifiedText = await taskPutVerified.text();
  assert.equal(taskPutVerified.status, 200, `taskPutVerified failed: ${taskPutVerifiedText}`);
  assert.equal(taskPutVerified.headers.get('x-tycho-model-cas'), 'verified');
  assert.equal((JSON.parse(taskPutVerifiedText) as { model_cas?: string }).model_cas, 'verified');

  const taskPutLegacy = await app.send('PUT', `/api/tasks/${task.id}/chat-model`, {
    selection: null,
  });
  assert.equal(taskPutLegacy.status, 200);
  assert.equal(taskPutLegacy.headers.get('x-tycho-model-cas'), 'legacy_unverified');
  assert.equal(((await taskPutLegacy.json()) as { model_cas?: string }).model_cas, 'legacy_unverified');
});

test('WP0-v72: message.attempt_seq starts at 0 (unattempted), increments atomically on takeNextTurn/beginMessageAttempt, and reports honestly after restart', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const store = createLeadProcessStore();
  const app = await consoleApp(t, { f, leadProcess: store });

  const received = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'wp0-attempt-seq-1',
    actor: 'console',
    text: 'Check attempt_seq persistence',
    projectId: f.projectId,
  });

  // Unattempted message must have attempt_seq === 0 (0 never proves an attempt).
  assert.equal(f.ledger.getMessage(received.id).attempt_seq, 0);
  const beforeRes = await app.get(`/api/messages/${received.id}/process`);
  assert.equal(beforeRes.status, 200);
  const beforeSnap = (await beforeRes.json()) as LeadProcessSnapshot;
  assert.equal(beforeSnap.available, false);
  assert.equal(beforeSnap.attempt_seq, 0, 'unattempted message must report attempt_seq 0');

  // Taking the turn increments attempt_seq atomically from 0 -> 1.
  const taken = f.ledger.takeNextTurn(f.projectId);
  assert.ok(taken);
  assert.equal(taken.message.id, received.id);
  assert.equal(taken.message.attempt_seq, 1);
  assert.equal(f.ledger.getMessage(received.id).attempt_seq, 1);

  // Explicit retry attempt increments atomically 1 -> 2.
  const nextAttempt = (f.ledger as unknown as { beginMessageAttempt?: (id: string) => number }).beginMessageAttempt?.(received.id);
  assert.equal(nextAttempt, 2, 'beginMessageAttempt must atomically advance attempt_seq to 2');
  assert.equal(f.ledger.getMessage(received.id).attempt_seq, 2);

  // After Host restart (empty in-memory store), /process honestly preserves persisted attempt_seq === 2 without fabricating events.
  const afterRestartRes = await app.get(`/api/messages/${received.id}/process`);
  assert.equal(afterRestartRes.status, 200);
  const afterRestartSnap = (await afterRestartRes.json()) as LeadProcessSnapshot;
  assert.equal(afterRestartSnap.available, false);
  assert.equal(afterRestartSnap.reason, 'history_missing');
  assert.equal(afterRestartSnap.attempt_seq, 2);
  assert.deepEqual(afterRestartSnap.events, []);
});

test('WP0-v72: revocation clears LeadProcessStore project cache with zero leaked headlines or events', async (t) => {
  const f = setupMultiExecutorFixture(t);
  const store = createLeadProcessStore();
  const app = await consoleApp(t, { f, leadProcess: store });

  const msg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'wp0-revoke-clear-1',
    actor: 'console',
    text: 'Run private check',
    projectId: f.projectId,
  });
  const scope = { messageId: msg.id, projectId: f.projectId, leadId: null };
  store.beginTurn(scope, { attemptSeq: 1 });
  store.recordNativeEvent(scope, {
    event: { kind: 'tool.start', id: 'priv_1', category: 'read', name: 'Read', title: 'SECRET_HEADLINE_MUST_CLEAR' },
    source: 'native',
  });
  assert.equal(store.snapshot(scope).events.length, 1);

  // Revoke/clear project process cache: zero leaked headlines or events on read.
  store.clearProject(f.projectId);
  const res = await app.get(`/api/messages/${msg.id}/process`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body.includes('SECRET_HEADLINE_MUST_CLEAR'), false, 'revoked/cleared process must not leak headlines');
  const snap = JSON.parse(body) as LeadProcessSnapshot;
  assert.equal(snap.available, false);
  assert.deepEqual(snap.events, []);
});

test('WP0-v72: v71->v72 migration transitions cleanly to native v72_columns and insertQueuedInputWithModel interops with workerBatch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-wp1-mig-v72-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'ledger.db');
  const raw = new DatabaseSync(dbPath);
  raw.exec(readFileSync(new URL('./fixtures/ledger/schema-v71.sql', import.meta.url), 'utf8'));
  raw.exec("INSERT INTO setting VALUES ('s','now','schema_version','71');");
  raw.close();

  const ledger = openLedger(dbPath);
  t.after(() => ledger.close());
  assert.equal(ledger.workerModelStore.storageMode, 'v72_columns');
  const projectId = ledger.createProject({ name: 'migrated-v72', loginMode: 'all' }, USER);
  const task = ledger.createTask({ projectId, title: 'migrated task', goal: 'verify v72 interop' }, USER);
  ledger.workerModelStore.setWorkerModel(task.id, CLAUDE_M1, USER);
  ledger.close();

  const db = new Db(dbPath, false);
  t.after(() => db.close());
  insertQueuedInputWithModel(db, 'continue', 'inp-interop-1', new Date().toISOString(), task.id, 'from WP0 helper', 'console', null);
  const store = workerModelStore(db, (fn) => db.transaction(fn));
  assert.equal(store.storageMode, 'v72_columns');
  const batch = store.workerBatch(task.id);
  assert.deepEqual(batch.inputs.map((i) => i.id), ['inp-interop-1']);
  assert.deepEqual(batch.selection, CLAUDE_M1);
});

test('Loopback network isolation guard rejects non-loopback fetch before DNS or socket I/O', async () => {
  await assert.rejects(
    () => fetch('https://example.invalid/v1/models'),
    /\[loopback-net-guard\] Blocked non-loopback outbound request/,
  );
});
