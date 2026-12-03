// Mechanical performance & query-plan regression gate (schema v60+).
// Enforces:
//   1. Every hot read path uses covering/narrow indexes (`EXPLAIN QUERY PLAN` forbids full table
//      scans on `run`, `change`, and `router_call`, preventing `run.snapshot_json` overflow I/O).
//   2. Hot HTTP endpoints (`/api/accounts`, `/api/machines`, `/api/overview`, `/api/tasks?top=1`)
//      stay decoupled and batched — zero N+1 `roundsOn`/`listRuns` calls even with multi-MB snapshots.
//   3. Server-side SSE `changed` coalescing collapses rapid bursts into one `event: changed\ndata: {}\n\n`
//      frame without delaying live events (`message`, `delta`, `task`).
//   4. Host Event-Loop Lag Guard in `service/nodes.ts` protects healthy nodes across transient stalls
//      while remaining strictly bounded.
//   5. Remaining hot paths (`routerMaterial`, `dispatcher.resumableAffinity`/`fixOf`, `outputRelease`,
//      `confirmLegacyOutput`) never read full `run.snapshot_json` (`SELECT * FROM run`).
//   6. Steady-state consecutive `POST /api/node/poll` requests do 0 `scanSkillDirectory` / disk-hash
//      work when skills are unchanged and accurately invalidate & rebuild on disk or ledger changes.
//   7. `node/client` steady-state consecutive polls call `withEntryMutex` 0 times when entry digest
//      and installed executors are unchanged, and execute accurately on change, discovery, or `repair_entry`.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { createClient } from '../node/client.ts';
import { questionsFrom } from '../node/executors.ts';
import { withEntryMutex } from '../node/global-entry-mutex.ts';
import type { Account } from '../runner/snapshot.ts';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { createStream } from '../service/http.ts';
import { createNodes } from '../service/nodes.ts';
import { routerMaterial } from '../service/router-material.ts';
import { collectSkillBundleFiles } from '../service/skill-bundles.ts';
import { scanSkillDirectory } from '../service/skill-catalog.ts';
import { NODE_PROTOCOL, type NodeEntryContent, type NodePollAnswer, type NodePollRequest } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, DISPATCH_TUNED, fixture, memoryLogins, memoryMachines, NODES_TUNED, testMachine, tuned, USER } from './helpers.ts';
import { create as createKnowledgeEntry, OWNER, OWNER_SAYS } from './knowledge-helpers.ts';

function explainDetails(peek: <T>(sql: string, ...params: string[]) => T[], sql: string, ...params: string[]): string[] {
  const rows = peek<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params);
  return rows.map((row) => row.detail);
}

test('hot SQL queries use covering/targeted indexes and never full-scan run, change, or router_call', (t) => {
  const f = fixture(t);
  const { peek, ledger, projectId } = f;
  const machine = f.login.machine;

  // Seed realistic multi-MB `snapshot_json` payloads so SQLite query planner has non-trivial stats.
  const bigPrompt = 'x'.repeat(120_000);
  const taskIds: string[] = [];
  const runIds: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const task = f.queuedTask();
    taskIds.push(task.id);
    const run = ledger.createRun(
      task.id,
      {
        ...f.login,
        expectedRevision: task.revision,
        snapshot: { ...f.login.snapshot, prompt: bigPrompt },
        placedBy: 'order',
      },
      { actor: 'dispatcher' },
    );
    ledger.markRunRunning(run.id);
    runIds.push(run.id);
    if (i < 10) {
      ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok', artifacts: [] }, { sessionRef: `sess-${i}` });
    }
  }
  const msg = ledger.receiveMessage({
    channel: 'console',
    externalId: 'gate-msg-1',
    actor: 'console',
    text: 'hello',
    projectId,
  });

  const coveringChecks: { name: string; sql: string; params: string[]; expectedIndex: string }[] = [
    {
      name: 'roundsOn',
      sql: `SELECT coalesce(sum(state != 'ended'), 0) AS active, coalesce(sum(state = 'ended' AND exit_kind = 'lost'), 0) AS unread FROM run WHERE machine_id = ?`,
      params: [machine.id],
      expectedIndex: 'run_by_machine_state',
    },
    {
      name: 'roundsByMachine',
      sql: `SELECT machine_id, coalesce(sum(state != 'ended'), 0) AS active, coalesce(sum(state = 'ended' AND exit_kind = 'lost'), 0) AS unread FROM run WHERE machine_id IS NOT NULL GROUP BY machine_id`,
      params: [],
      expectedIndex: 'run_by_machine_state',
    },
    {
      name: 'lastActivityOnMachine',
      sql: `SELECT MAX(COALESCE(ended_at, started_at, created_at)) AS at FROM run WHERE machine_id = ?`,
      params: [machine.id],
      expectedIndex: 'run_by_machine_activity',
    },
    {
      name: 'lastActivityByMachine',
      sql: `SELECT machine_id, MAX(COALESCE(ended_at, started_at, created_at)) AS at FROM run WHERE machine_id IS NOT NULL GROUP BY machine_id`,
      params: [],
      expectedIndex: 'run_by_machine_activity',
    },
    {
      name: 'isTaskResumable',
      sql: `SELECT session_ref, exit_kind FROM run WHERE task_id = ? AND state = 'ended' ORDER BY rowid DESC LIMIT 1`,
      params: [taskIds[0]!],
      expectedIndex: 'run_by_task_resumable',
    },
    {
      name: 'resumableTaskIds',
      sql: `SELECT task_id, session_ref, exit_kind, rowid AS rid FROM run WHERE task_id IN (?, ?, ?) AND state = 'ended'`,
      params: taskIds.slice(0, 3),
      expectedIndex: 'run_by_task_resumable',
    },
    {
      name: 'listRunSpans',
      sql: `SELECT id, task_id, created_at, started_at, ended_at, state, exit_kind, login_name, host FROM run WHERE task_id IN (?, ?, ?) ORDER BY rowid`,
      params: taskIds.slice(0, 3),
      expectedIndex: 'run_by_task_summary',
    },
    {
      name: 'latestRunAssignments',
      sql: `SELECT task_id, id, login_id, login_name, machine_id, host, rowid AS rid FROM run WHERE task_id IN (?, ?, ?)`,
      params: taskIds.slice(0, 3),
      expectedIndex: 'run_by_task_summary',
    },
    {
      name: 'activeRunsOnLogin',
      sql: `SELECT COUNT(*) AS n FROM run WHERE state != 'ended' AND login_id = ?`,
      params: [f.login.login.id],
      expectedIndex: 'run_active_by_login',
    },
    {
      name: 'activeRunsByLogin',
      sql: `SELECT login_id, COUNT(*) AS n FROM run WHERE state != 'ended' AND login_id IS NOT NULL GROUP BY login_id`,
      params: [],
      expectedIndex: 'run_active_by_login',
    },
  ];

  for (const check of coveringChecks) {
    const plan = explainDetails(peek, check.sql, ...check.params).join(' | ');
    assert.match(
      plan,
      new RegExp(`COVERING INDEX ${check.expectedIndex}`),
      `${check.name} must use COVERING INDEX ${check.expectedIndex}; got: ${plan}`,
    );
  }

  const targetedChecks: { name: string; sql: string; params: string[]; expectedIndex: string; forbiddenScan: RegExp }[] = [
    {
      name: 'listChanges(taskId)',
      sql: `SELECT * FROM change WHERE task_id = ? ORDER BY seq`,
      params: [taskIds[0]!],
      expectedIndex: 'change_by_task_seq',
      forbiddenScan: /\bSCAN change\b/,
    },
    {
      name: 'listChanges(messageId)',
      sql: `SELECT * FROM change WHERE message_id = ? ORDER BY seq`,
      params: [msg.id],
      expectedIndex: 'change_by_message_seq',
      forbiddenScan: /\bSCAN change\b/,
    },
    {
      name: 'placementOf(runId)',
      sql: `SELECT detail_json FROM change WHERE run_id = ? AND action = 'run.create' ORDER BY seq DESC LIMIT 1`,
      params: [runIds[0]!],
      expectedIndex: 'change_by_run_action_seq',
      forbiddenScan: /\bSCAN change\b/,
    },
    {
      name: 'placementsOf(runIds)',
      sql: `SELECT run_id, detail_json FROM change WHERE run_id IN (?, ?) AND action = 'run.create' ORDER BY seq ASC`,
      params: runIds.slice(0, 2),
      expectedIndex: 'change_by_run_action_seq',
      forbiddenScan: /\bSCAN change\b/,
    },
    {
      name: 'router_call by project',
      sql: `SELECT * FROM router_call WHERE project_id = ? ORDER BY id DESC LIMIT 10`,
      params: [projectId],
      expectedIndex: 'router_call_by_project',
      forbiddenScan: /\bSCAN router_call\b/,
    },
  ];

  for (const check of targetedChecks) {
    const plan = explainDetails(peek, check.sql, ...check.params).join(' | ');
    assert.doesNotMatch(plan, check.forbiddenScan, `${check.name} must not full-scan; got: ${plan}`);
    assert.match(plan, new RegExp(check.expectedIndex), `${check.name} must use ${check.expectedIndex}; got: ${plan}`);
  }
});

test('hot HTTP endpoints stay decoupled and batched with zero N+1 listRuns or roundsOn calls', async (t) => {
  const app = await consoleApp(t);
  const { f, get } = app;
  const { ledger, projectId } = f;
  const machine = f.login.machine;

  // Register 6 extra machines across a pool + 15 tasks with large 200KB snapshots (~3 MB total).
  ledger.nodePools.createPool({ id: 'gate-pool', name: 'Gate Pool', trust_local_executors: ['claude'] }, USER);
  for (let m = 0; m < 6; m += 1) {
    ledger.joinMachine(
      {
        id: `gate-node-${m}`,
        host: `gate-node-${m}`,
        nodeId: `0123456789abcdef0123456789abcde${m}`,
        tokenHash: `hash-gate-node-${m}`,
        platform: 'linux',
        source: null,
        ephemeral: false,
      },
      USER,
    );
  }

  const bigPrompt = 'p'.repeat(200_000);
  for (let i = 0; i < 15; i += 1) {
    const task = f.queuedTask();
    const run = ledger.createRun(
      task.id,
      {
        ...f.login,
        expectedRevision: task.revision,
        snapshot: { ...f.login.snapshot, prompt: bigPrompt },
        placedBy: 'order',
      },
      { actor: 'dispatcher' },
    );
    ledger.markRunRunning(run.id);
    if (i < 12) {
      ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok', artifacts: [] }, { sessionRef: `sess-http-${i}` });
    }
  }

  // Spy on per-entity N+1 methods to mechanically prove hot endpoints use batched covering queries.
  let listRunsCalls = 0;
  let roundsOnCalls = 0;
  let unfinishedPerMachineCalls = 0;
  let lastActivityPerMachineCalls = 0;
  const origListRuns = ledger.listRuns;
  const origRoundsOn = ledger.roundsOn;
  const origUnfinished = ledger.nodePools.unfinishedTasksOnMachine;
  const origLastActivity = ledger.nodePools.lastActivityOnMachine;
  ledger.listRuns = ((...args: Parameters<typeof origListRuns>) => {
    listRunsCalls += 1;
    return origListRuns(...args);
  }) as typeof origListRuns;
  ledger.roundsOn = ((...args: Parameters<typeof origRoundsOn>) => {
    roundsOnCalls += 1;
    return origRoundsOn(...args);
  }) as typeof origRoundsOn;
  ledger.nodePools.unfinishedTasksOnMachine = ((...args: Parameters<typeof origUnfinished>) => {
    unfinishedPerMachineCalls += 1;
    return origUnfinished(...args);
  }) as typeof origUnfinished;
  ledger.nodePools.lastActivityOnMachine = ((...args: Parameters<typeof origLastActivity>) => {
    lastActivityPerMachineCalls += 1;
    return origLastActivity(...args);
  }) as typeof origLastActivity;

  const resetCounters = () => {
    listRunsCalls = 0;
    roundsOnCalls = 0;
    unfinishedPerMachineCalls = 0;
    lastActivityPerMachineCalls = 0;
  };

  // 1. GET /api/accounts: completely decoupled from machineView() and run scans.
  resetCounters();
  const accountsRes = await get('/api/accounts');
  assert.equal(accountsRes.status, 200);
  const accountsBody = await accountsRes.json() as { logical_accounts: unknown[] };
  assert.ok(Array.isArray(accountsBody.logical_accounts));
  assert.equal(roundsOnCalls, 0, '/api/accounts must not call roundsOn');
  assert.equal(unfinishedPerMachineCalls, 0, '/api/accounts must not call unfinishedTasksOnMachine');
  assert.equal(lastActivityPerMachineCalls, 0, '/api/accounts must not call lastActivityOnMachine');
  assert.equal(listRunsCalls, 0, '/api/accounts must not call listRuns');

  // 2. GET /api/machines: O(1) batched fleet queries instead of O(N_machines) N+1 loops.
  resetCounters();
  const machinesRes = await get('/api/machines');
  assert.equal(machinesRes.status, 200);
  const machinesBody = await machinesRes.json() as { machines: unknown[]; fleet_counts: unknown };
  assert.ok(machinesBody.machines.length >= 7);
  assert.ok(machinesBody.fleet_counts);
  assert.equal(roundsOnCalls, 0, '/api/machines must use roundsByMachine instead of per-machine roundsOn');
  assert.equal(unfinishedPerMachineCalls, 0, '/api/machines must use unfinishedTasksByMachine');
  assert.equal(lastActivityPerMachineCalls, 0, '/api/machines must use lastActivityByMachine');

  // 3. GET /api/tasks?top=1: zero SELECT * FROM run (`listRuns`) calls.
  resetCounters();
  const tasksRes = await get('/api/tasks?top=1');
  assert.equal(tasksRes.status, 200);
  const tasksBody = await tasksRes.json() as { tasks: { assignment: { executor: string | null }; run_spans: unknown[] }[] };
  assert.ok(tasksBody.tasks.length >= 15);
  assert.ok(tasksBody.tasks.every((task) => task.assignment.executor === 'claude'));
  assert.ok(tasksBody.tasks.every((task) => task.run_spans.length === 1));
  assert.equal(listRunsCalls, 0, '/api/tasks?top=1 must not call listRuns (SELECT * FROM run)');

  // 4. GET /api/overview: zero SELECT * FROM run (`listRuns`) calls.
  resetCounters();
  const overviewRes = await get('/api/overview');
  assert.equal(overviewRes.status, 200);
  const overviewBody = await overviewRes.json() as { moving: { latest_run: { executor: string | null } | null }[] };
  assert.equal(overviewBody.moving.length, 15);
  assert.ok(overviewBody.moving.every((work) => work.latest_run?.executor === 'claude'));
  assert.equal(listRunsCalls, 0, '/api/overview must not call listRuns (SELECT * FROM run)');
});

test('createStream coalesces bursts of changed signals into one frame without delaying live events', async (t) => {
  const stream = createStream({ keepaliveMs: 60_000, changedCoalesceMs: 40 });
  t.after(() => stream.close());

  const chunks: string[] = [];
  const fakeResponse = Object.assign(new EventEmitter(), {
    writableLength: 0,
    writeHead: () => {},
    write: (chunk: string) => {
      chunks.push(chunk);
      return true;
    },
    end: () => {},
    destroy: () => {},
  }) as unknown as ServerResponse;

  stream.attach(fakeResponse, 'visitor-1');
  chunks.length = 0; // discard `: connected\n\n`

  for (let i = 0; i < 25; i += 1) {
    stream.publish('changed', {});
  }
  // Live event must flush immediately even while a changed coalescing timer is pending.
  stream.publish('delta', { message_id: 'm1', text: 'hi' } as never);
  assert.equal(chunks.filter((c) => c.startsWith('event: delta')).length, 1);
  assert.equal(chunks.filter((c) => c.startsWith('event: changed')).length, 0);

  await sleep(80);
  const changedFrames = chunks.filter((c) => c === 'event: changed\ndata: {}\n\n');
  assert.equal(changedFrames.length, 1, `expected 25 changed events to coalesce into 1 frame, got ${changedFrames.length}`);
});

test('nodes Event-Loop Lag Guard extends gapSlackMs during host stalls and remains strictly bounded', async (t) => {
  const f = fixture(t);
  let clock = 100_000;
  let injectedLagMs = 0;
  const nodes = createNodes({
    ledger: f.ledger,
    ...NODES_TUNED,
    gapSlackMs: () => 30_000,
    pollHoldMs: () => 100,
    now: () => clock,
    eventLoopLagMs: () => injectedLagMs,
  });

  // Register a real node token so poll() accepts it cleanly.
  const token = 'lag-guard-node-token';
  const { createHash } = await import('node:crypto');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const machine = f.ledger.joinMachine(
    {
      id: 'lag-guard-node',
      host: 'lag-guard-node',
      nodeId: 'abcdef0123456789abcdef0123456789',
      tokenHash,
      platform: 'linux',
      source: null,
      ephemeral: false,
    },
    USER,
  );
  const auth = nodes.authenticate(token);
  assert.ok(auth);

  // Run one short poll that completes cleanly so `endedAt = clock` is recorded.
  const controller = new AbortController();
  const pollPromise = nodes.poll(
    machine.id,
    {
      runs: [],
      facts: {
        node_id: machine.nodeId,
        name: machine.id,
        platform: 'linux',
        hostname: machine.host,
      },
      cursor: null,
    },
    controller.signal,
  );
  assert.equal(nodes.connected(machine.id), true);
  await pollPromise;

  // 29s after poll ended: connected with 0 lag.
  clock += 29_000;
  assert.equal(nodes.connected(machine.id), true);

  // 35s after poll ended (5s past 30s gapSlackMs): offline with 0 lag.
  clock += 6_000;
  assert.equal(nodes.connected(machine.id), false);

  // Under a 10s host event-loop stall: effective slack is 40s, so healthy node stays connected!
  injectedLagMs = 10_000;
  assert.equal(nodes.connected(machine.id), true);

  // Even under an extreme lag reading, compensation is capped at 60s (total 90s), so dead nodes still time out.
  injectedLagMs = 300_000;
  clock += 60_000; // total elapsed = 95s > 30s + 60s
  assert.equal(nodes.connected(machine.id), false);
});

test('opening an existing v60 ledger without hot-path indexes installs all 10 covering indexes idempotently', (t) => {
  const f = fixture(t);
  const dbPath = join(f.dir, 'ledger.db');
  f.ledger.close();

  const expectedIndexes = [
    'run_by_machine_state',
    'run_by_machine_activity',
    'run_by_task_machine',
    'run_by_task_resumable',
    'run_by_task_summary',
    'run_active_by_login',
    'change_by_task_seq',
    'change_by_message_seq',
    'change_by_run_action_seq',
    'router_call_by_project',
  ];

  // Simulate a pre-fix v60 database by dropping all 10 indexes.
  {
    using raw = new DatabaseSync(dbPath);
    for (const name of expectedIndexes) raw.exec(`DROP INDEX IF EXISTS ${name}`);
    const remaining = new Set(
      (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]).map((r) => r.name),
    );
    for (const name of expectedIndexes) assert.equal(remaining.has(name), false);
  }

  // Reopening read-write automatically installs all 10 indexes while keeping schema_version at 60.
  const reopened = new Db(dbPath, false);
  try {
    const present = new Set(
      reopened.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`).map((r) => r.name),
    );
    for (const name of expectedIndexes) {
      assert.equal(present.has(name), true, `expected index ${name} to be ensured on open`);
    }
    const ver = reopened.get<{ value_json: string }>(`SELECT value_json FROM setting WHERE key = 'schema_version'`)?.value_json;
    assert.equal(ver, String(SCHEMA_VERSION));
  } finally {
    reopened.close();
  }
});

test('routerMaterial, dispatcher.resumableAffinity, outputRelease, and confirmLegacyOutput never read full run.snapshot_json', async (t) => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const bigPrompt = 'z'.repeat(160_000);

  const accountA: Account = {
    id: 'gate-acc-a',
    name: 'gate-acc-a',
    executor: 'claude',
    tiers: { standard: claudeTier('/tiers/execute.json') },
  };
  const accountB: Account = {
    id: 'gate-acc-b',
    name: 'gate-acc-b',
    executor: 'claude',
    tiers: { standard: claudeTier('/tiers/execute.json') },
  };
  const machine1 = testMachine('gate-m1');
  const machine2 = testMachine('gate-m2');
  const machines = memoryMachines({ [machine1.id]: machine1, [machine2.id]: machine2 }, ledger);
  const logins = memoryLogins({ [accountA.id]: accountA, [accountB.id]: accountB }, ledger);
  const reg1 = ledger.getMachine(machine1.id)!;
  const reg2 = ledger.getMachine(machine2.id)!;

  // 1. Seed a resumable task whose previous round ran on (accountB, machine2) with a 160 KB snapshot.
  const resumeTask = f.queuedTask();
  const prevRun = ledger.createRun(
    resumeTask.id,
    {
      login: accountB,
      machine: reg2,
      expectedRevision: resumeTask.revision,
      snapshot: {
        brief: bigPrompt,
        executor: 'claude',
        machine_uid: reg2.uid,
        tier: 'standard',
        tier_value: accountB.tiers.standard,
        credential_ref: ledger.accountCredentialRef(accountB.id),
        timeout_ms: 60_000,
      },
      placedBy: 'order',
    },
    { actor: 'dispatcher' },
  );
  ledger.markRunRunning(prevRun.id);
  ledger.settleRun(prevRun.id, 0, { status: 'done', summary: 'round 1 ok', artifacts: [] }, { sessionRef: 'sess-affinity-1' });
  ledger.registerArtifacts(prevRun.id, [{ name: 'out.txt', sha256: 'a'.repeat(64), bytes: 12 }]);
  ledger.continueTask(resumeTask.id, 'continue on same session', undefined, USER);

  // 2. Seed a bounded-output capture run (unreleased -> released) and a legacy run (no output_capture).
  const captureTask = f.queuedTask();
  const captureRun = ledger.createRun(
    captureTask.id,
    {
      login: accountA,
      machine: reg1,
      expectedRevision: captureTask.revision,
      snapshot: {
        brief: bigPrompt,
        executor: 'claude',
        machine_uid: reg1.uid,
        tier: 'standard',
        tier_value: accountA.tiers.standard,
        timeout_ms: 60_000,
        output_capture: { version: 1, source: 'b'.repeat(64), raw_bytes: 1024, result_bytes: 1024 },
      },
      placedBy: 'order',
    },
    { actor: 'dispatcher' },
  );
  const captureSource = (JSON.parse(captureRun.snapshot_json) as { output_capture: { source: string } }).output_capture.source;
  ledger.markRunRunning(captureRun.id);

  const legacyTask = f.queuedTask();
  const legacyRun = ledger.createRun(
    legacyTask.id,
    {
      login: accountA,
      machine: reg1,
      expectedRevision: legacyTask.revision,
      snapshot: {
        brief: bigPrompt,
        executor: 'claude',
        machine_uid: reg1.uid,
        tier: 'standard',
        tier_value: accountA.tiers.standard,
        timeout_ms: 60_000,
      },
      placedBy: 'order',
    },
    { actor: 'dispatcher' },
  );
  ledger.markRunRunning(legacyRun.id);
  ledger.settleRun(legacyRun.id, 0, { status: 'done', summary: 'legacy ok', artifacts: [{ kind: 'file', ref: 'a.txt' }] });
  // Simulate a pre-bounded-output legacy Run (no `output_capture` field, no `capture_result_json`).
  {
    using raw = new DatabaseSync(join(f.dir, 'ledger.db'));
    raw.prepare(`UPDATE run SET snapshot_json = json_remove(snapshot_json, '$.output_capture'), capture_result_json = NULL WHERE id = ?`).run(legacyRun.id);
  }
  const legacyRunDir = `tasks/${legacyTask.id}/runs/${legacyRun.id}`;

  // Also seed a completed resumable task so routerMaterial exercises listRecentResumableTasks.
  const doneTask = f.queuedTask();
  const doneRun = ledger.createRun(
    doneTask.id,
    {
      login: accountA,
      machine: reg1,
      expectedRevision: doneTask.revision,
      snapshot: {
        brief: bigPrompt,
        executor: 'claude',
        machine_uid: reg1.uid,
        tier: 'standard',
        tier_value: accountA.tiers.standard,
        timeout_ms: 60_000,
      },
      placedBy: 'order',
    },
    { actor: 'dispatcher' },
  );
  ledger.markRunRunning(doneRun.id);
  ledger.settleRun(doneRun.id, 0, { status: 'done', summary: 'done resumable summary', artifacts: [] }, { sessionRef: 'sess-done-1' });
  ledger.acceptTask(doneTask.id, 'accepted', USER, { withoutReview: true });

  // Capture every SQLite query prepared during each hot path.
  const preparedSql: string[] = [];
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function patchedPrepare(this: DatabaseSync, sql: string, ...rest: unknown[]) {
    preparedSql.push(sql);
    return (origPrepare as (this: DatabaseSync, s: string, ...r: unknown[]) => ReturnType<DatabaseSync['prepare']>).call(this, sql, ...rest);
  };
  t.after(() => {
    DatabaseSync.prototype.prepare = origPrepare;
  });

  const assertNoFullRunSnapshotRead = (label: string, queries: readonly string[]): void => {
    for (const sql of queries) {
      assert.doesNotMatch(
        sql,
        /SELECT\s+\*\s+FROM\s+run\b/i,
        `${label} must not run SELECT * FROM run; saw: ${sql}`,
      );
      const selectList = /^SELECT\s+([\s\S]*?)\s+FROM\s+run\b/i.exec(sql)?.[1];
      if (selectList) {
        // Strip safe SQLite scalar JSON helpers (`json_extract(snapshot_json, ...)`,
        // `json_type(snapshot_json, ...)`, `json_valid(snapshot_json)`). Bare `snapshot_json`
        // must never appear in the projection list.
        const stripped = selectList
          .replace(/json_(?:extract|type)\(\s*snapshot_json\s*(?:,\s*'[^']*'\s*)?\)/gi, '')
          .replace(/json_valid\(\s*snapshot_json\s*\)/gi, '');
        assert.doesNotMatch(
          stripped,
          /\bsnapshot_json\b/i,
          `${label} must not select full snapshot_json column; saw: ${sql}`,
        );
      }
    }
  };

  let listRunsCalls = 0;
  let getRunCalls = 0;
  const origListRuns = ledger.listRuns;
  const origGetRun = ledger.getRun;
  ledger.listRuns = ((...args: Parameters<typeof origListRuns>) => {
    listRunsCalls += 1;
    return origListRuns(...args);
  }) as typeof origListRuns;
  ledger.getRun = ((...args: Parameters<typeof origGetRun>) => {
    getRunCalls += 1;
    return origGetRun(...args);
  }) as typeof origGetRun;

  // (a) routerMaterial: 0 listRuns, 0 getRun, 0 full snapshot_json reads, preserves registration, running state & recent resumable.
  preparedSql.length = 0;
  listRunsCalls = 0;
  getRunCalls = 0;
  const material = routerMaterial(ledger, projectId, 128_000);
  assert.equal(listRunsCalls, 0, 'routerMaterial must use listRunsMeta instead of listRuns');
  assert.equal(getRunCalls, 0, 'routerMaterial must not call getRun');
  assertNoFullRunSnapshotRead('routerMaterial', preparedSql);
  assert.ok(material.text.includes(resumeTask.id));
  assert.ok(material.text.includes('out.txt'), 'routerMaterial must preserve latest run artifact registration');
  assert.ok(material.text.includes(captureRun.id), 'routerMaterial must preserve running run summary');
  assert.ok(material.text.includes(doneTask.id), 'routerMaterial must preserve recent resumable done task');

  // (b) outputRelease on unreleased run: returns false with 0 snapshot_json access.
  preparedSql.length = 0;
  assert.equal(ledger.outputRelease(captureRun.id, captureSource, reg1.id, reg1.nodeId!), false);
  assertNoFullRunSnapshotRead('outputRelease(unreleased)', preparedSql);
  assert.equal(
    preparedSql.some((sql) => /\bsnapshot_json\b/i.test(sql)),
    false,
    'outputRelease on an unreleased run must not even extract snapshot_json',
  );

  // Settle captureRun with valid capture evidence, then verify outputRelease returns true without full snapshot read.
  ledger.settleRun(
    captureRun.id,
    0,
    { status: 'done', summary: 'captured', artifacts: [] },
    {
      captureResult: {
        source: captureSource,
        complete: true,
        ref: { version: 1, source: captureSource, state: 'ready', size: 12, sha256: 'c'.repeat(64) },
      },
    },
  );
  preparedSql.length = 0;
  assert.equal(ledger.outputRelease(captureRun.id, captureSource, reg1.id, reg1.nodeId!), true);
  assert.equal(ledger.outputRelease(captureRun.id, captureSource, reg2.id, reg2.nodeId!), false);
  assertNoFullRunSnapshotRead('outputRelease(settled)', preparedSql);

  // (c) confirmLegacyOutput + outputRelease(legacy): no full snapshot_json read, custody recorded accurately.
  preparedSql.length = 0;
  ledger.confirmLegacyOutput(legacyRunDir, reg1.id, reg1.nodeId!);
  assertNoFullRunSnapshotRead('confirmLegacyOutput', preparedSql);
  preparedSql.length = 0;
  assert.equal(ledger.outputRelease(legacyRun.id, undefined, reg1.id, reg1.nodeId!, legacyRunDir), true);
  assert.equal(ledger.outputRelease(legacyRun.id, undefined, reg1.id, reg1.nodeId!, `tasks/wrong/runs/${legacyRun.id}`), false);
  assertNoFullRunSnapshotRead('outputRelease(legacy)', preparedSql);

  // (d) dispatcher.resumableAffinity: probes (accountB, [machine2]) first via lightweight projection with 0 listRuns calls.
  preparedSql.length = 0;
  listRunsCalls = 0;
  const probedCalls: { loginId: string; machineIds: string[] }[] = [];
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger,
    logins,
    machines,
    executors: { claude: claudeAdapter },
    runner: {
      findMachine: async (login, offered) => {
        probedCalls.push({ loginId: login.id, machineIds: offered.map((m) => m.id) });
        // Return undefined so dispatch stops before entering prepare().
        return undefined;
      },
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
      launch: async () => { throw new Error('unexpected launch'); },
      watch: async () => {},
    },
    log: () => {},
  });
  await dispatcher.tick();
  assert.deepEqual(
    probedCalls[0],
    { loginId: accountB.id, machineIds: [machine2.id] },
    'resumableAffinity must prefer previous round (accountB, [machine2]) first',
  );
  assert.equal(listRunsCalls, 0, 'dispatcher placement (resumableAffinity / fixOf) must not call listRuns');
  assertNoFullRunSnapshotRead('dispatcher.resumableAffinity', preparedSql);
});

test('steady-state consecutive nodePoll performs 0 skill directory scans or hashes and invalidates accurately on change', { timeout: 20_000 }, async (t) => {
  let clock = 1_000_000;
  let scanCalls = 0;
  let hashCalls = 0;
  const f = fixture(t);
  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 10,
    now: () => clock,
  });
  const app = await consoleApp(t, {
    f,
    nodes,
    now: () => clock,
    skillsManifestOps: {
      scan: (...args) => {
        scanCalls += 1;
        return scanSkillDirectory(...args);
      },
      collect: (...args) => {
        hashCalls += 1;
        return collectSkillBundleFiles(...args);
      },
    },
  });

  // Register two machines with real tokens.
  const joinNode = (id: string, nodeId: string, token: string) => {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    f.ledger.joinMachine({ id, host: id, nodeId, tokenHash, platform: 'linux', source: null, ephemeral: false }, USER);
    return { id, nodeId, token };
  };
  const nodeA = joinNode('skill-node-a', '1111111111111111111111111111111a', 'skill-token-a');
  const nodeB = joinNode('skill-node-b', '2222222222222222222222222222222b', 'skill-token-b');

  // Create one enabled directory skill on disk.
  const skillsDir = f.ledger.skillsDirPath()!;
  mkdirSync(join(skillsDir, 'alpha', 'scripts'), { recursive: true });
  writeFileSync(join(skillsDir, 'alpha', 'SKILL.md'), '---\nname: Alpha\ndescription: Alpha skill\n---\nBody v1\n', 'utf8');
  writeFileSync(join(skillsDir, 'alpha', 'scripts', 'run.py'), 'print("v1")\n', 'utf8');
  f.ledger.putSkillBinding('alpha', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);

  const doPoll = async (node: { id: string; nodeId: string; token: string }, digest: string): Promise<NodePollAnswer> => {
    const res = await fetch(`${app.url}/api/node/poll`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${node.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol: NODE_PROTOCOL,
        cursor: null,
        runs: [],
        facts: { node_id: node.nodeId, name: node.id, platform: 'linux', hostname: node.id },
        skills: { digest, synced: [] },
      }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as NodePollAnswer;
  };

  // 1. Cold poll populates shared cache once.
  const first = await doPoll(nodeA, '');
  assert.ok(first.skills && first.skills.items.length === 1 && first.skills.items[0]!.slug === 'alpha');
  const digestV1 = first.skills.digest;
  assert.equal(scanCalls, 1);
  assert.equal(hashCalls, 1);

  // 2. Steady-state consecutive polls advancing well beyond old 5s TTL and 25s pollHoldMs: 0 scans & 0 hashes.
  for (const stepMs of [30_000, 30_000, 60_000, 60_000]) {
    clock += stepMs;
    const steady = await doPoll(nodeA, digestV1);
    assert.equal(steady.skills, undefined, 'unchanged digest should not resend skills manifest');
  }
  assert.equal(scanCalls, 1, 'steady-state consecutive polls must execute 0 scanSkillDirectory calls');
  assert.equal(hashCalls, 1, 'steady-state consecutive polls must execute 0 disk bundle hash calls');

  // 3. A second machine shares the same cached disk scan and bundle hash.
  clock += 10_000;
  const secondNode = await doPoll(nodeB, '');
  assert.equal(secondNode.skills?.digest, digestV1);
  assert.equal(scanCalls, 1, 'second machine must reuse shared disk snapshot');
  assert.equal(hashCalls, 1, 'second machine must reuse shared per-slug bundle hash');

  // 4. Ledger binding change (restrict alpha to nodeA only) updates nodeB authorization with 0 disk re-scans.
  f.ledger.putSkillBinding('alpha', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: [nodeA.id] }, USER);
  const revokedNodeB = await doPoll(nodeB, digestV1);
  assert.deepEqual(revokedNodeB.skills?.items, [], 'binding change must immediately revoke alpha from nodeB');
  assert.equal(scanCalls, 1, 'binding-only change must not rescan skills directory on disk');

  // 5. Direct filesystem edit inside skillsDir invalidates via fs.watch and rebuilds with new digest.
  writeFileSync(join(skillsDir, 'alpha', 'scripts', 'run.py'), 'print("v2")\n', 'utf8');
  let afterDiskEdit: NonNullable<NodePollAnswer['skills']> | undefined;
  const editDeadline = Date.now() + 5_000;
  while (Date.now() < editDeadline) {
    const ans = await doPoll(nodeA, digestV1);
    if (ans.skills && ans.skills.digest !== digestV1) {
      afterDiskEdit = ans.skills;
      break;
    }
    await sleep(25);
  }
  assert.ok(afterDiskEdit, 'filesystem change in skillsDir must invalidate cache and produce a new digest');
  const digestV2 = afterDiskEdit.digest;
  const scansAfterEdit = scanCalls;
  const hashesAfterEdit = hashCalls;
  assert.ok(scansAfterEdit >= 2);
  assert.ok(hashesAfterEdit >= 2);

  // Steady state resumes with 0 scans/hashes after rebuild.
  clock += 30_000;
  assert.equal((await doPoll(nodeA, digestV2)).skills, undefined);
  assert.equal(scanCalls, scansAfterEdit);
  assert.equal(hashCalls, hashesAfterEdit);

  // 6. Publishing a managed ledger skill bumps skillsDiskRevision and immediately invalidates without waiting.
  f.ledger.propose(createKnowledgeEntry({ title: 'Ledger Skill Beta', loading: 'on_demand' }, { kind: 'skill' }), OWNER_SAYS, OWNER);
  const afterLedgerSkill = await doPoll(nodeA, digestV2);
  assert.ok(afterLedgerSkill.skills && afterLedgerSkill.skills.digest !== digestV2);
  assert.equal(afterLedgerSkill.skills.items.length, 2);
});

test('node/client steady-state consecutive polls call withEntryMutex 0 times and execute on change, discovery, and repair_entry', { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-entry-gate-'));
  const codexHome = join(root, 'codex-home');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const env = { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome };
  const pub = 'e'.repeat(32);
  const makeEntry = (text: string): NodeEntryContent => ({
    publisher: { id: pub },
    digest: `${pub}:${text}`,
    revisions: ['k@1'],
    text,
  });

  let hostEntry = makeEntry('rules v1');
  let claudeInstalled = false;
  let mutexCalls = 0;
  let polls = 0;
  let repairDone: Promise<void> | undefined;
  let resolveRepair: (() => void) | undefined;
  const mutexCountsAtPoll: number[] = [];
  const stop = new AbortController();

  const client = createClient({
    dataDir: join(root, 'data'),
    origin: 'http://127.0.0.1:1',
    token: 'gate-token',
    facts: { node_id: 'gate-entry-node', name: 'gate-entry-node', platform: 'test', hostname: 'gate-host' },
    log: () => {},
    entry: {
      env,
      home: root,
      withMutex: (dir, work) => {
        mutexCalls += 1;
        return withEntryMutex(dir, work);
      },
    },
    executors: {
      questions: questionsFrom({ codex: codexAdapter, claude: claudeAdapter }),
      run: async (argv) => {
        if (argv.length === 2 && argv[1] === '--version') {
          if (argv[0] === 'codex') return { stdout: 'codex-cli 0.162.0\n', stderr: '', code: 0 };
          if (argv[0] === 'claude') {
            return claudeInstalled
              ? { stdout: '2.1.303 (Claude Code)\n', stderr: '', code: 0 }
              : { stdout: '', stderr: '', code: null, missing: true };
          }
        }
        return { stdout: '', stderr: '', code: 1 };
      },
    },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/node/report')) {
        resolveRepair?.();
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      if (!String(url).endsWith('/api/node/poll')) throw new Error(`unexpected url: ${String(url)}`);
      if (polls === 0) await client.look();
      if (repairDone) {
        await repairDone;
        repairDone = undefined;
      }
      const body = JSON.parse(String(init?.body)) as NodePollRequest;
      polls += 1;
      mutexCountsAtPoll.push(mutexCalls);

      let command: unknown = null;
      // Polls 2..6: 5 consecutive steady-state polls with unchanged digest & executors.
      if (polls === 7) {
        hostEntry = makeEntry('rules v2');
      }
      if (polls === 9) {
        // Externally remove AGENTS.md, then send explicit repair_entry with the SAME digest.
        unlinkSync(join(codexHome, 'AGENTS.md'));
        repairDone = new Promise<void>((resolve) => { resolveRepair = resolve; });
        command = { id: 'cmd-gate-repair', kind: 'repair_entry', executor: 'codex', action: 'resync', content: hostEntry };
      }
      if (polls === 11) {
        // Newly installed executor discovered by look() must trigger apply for claude.
        claudeInstalled = true;
        await client.look();
      }
      if (polls === 12) stop.abort();

      const entry = body.entry?.digest !== hostEntry.digest ? hostEntry : undefined;
      return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command, look_every_ms: 600_000, ...(entry ? { entry } : {}) }), { status: 200 });
    }) as typeof fetch,
  });

  await client.run(stop.signal);

  // Poll 1: initial empty report before receiving hostEntry -> 0 mutex calls.
  // After Poll 1 response -> takeEntry applies v1 -> mutexCalls becomes 1.
  // Polls 2..7 (5 steady-state poll loops after v1): mutexCalls MUST stay strictly constant (0 new calls).
  const afterV1 = mutexCountsAtPoll[1]!; // Poll 2
  assert.equal(afterV1, 1, 'initial entry apply should invoke withEntryMutex once for codex');
  for (let p = 2; p <= 6; p += 1) {
    assert.equal(mutexCountsAtPoll[p], afterV1, `steady-state poll ${p + 1} must call withEntryMutex 0 times`);
  }
  // Poll 8 (after Poll 7 delivered v2): mutexCalls increased by 1 and file has v2.
  const afterV2 = mutexCountsAtPoll[7]!;
  assert.equal(afterV2, afterV1 + 1, 'content digest change must invoke withEntryMutex once');
  // Poll 9 (steady state after v2): 0 new mutex calls.
  assert.equal(mutexCountsAtPoll[8], afterV2, 'steady-state poll after v2 must call withEntryMutex 0 times');
  // Poll 10 (after repair_entry resync on Poll 9): mutexCalls increased and AGENTS.md was restored!
  const afterRepair = mutexCountsAtPoll[9]!;
  assert.ok(afterRepair > afterV2, 'repair_entry must force recomputation through withEntryMutex');
  assert.ok(readFileSync(join(codexHome, 'AGENTS.md'), 'utf8').endsWith('rules v2'));
  // Poll 11 (steady state after repair): 0 new mutex calls.
  assert.equal(mutexCountsAtPoll[10], afterRepair, 'steady-state poll after repair_entry must call withEntryMutex 0 times');
  // Poll 12 (after look() discovered claude): mutexCalls increased and claude entry file written!
  const afterDiscovery = mutexCountsAtPoll[11]!;
  assert.ok(afterDiscovery > afterRepair, 'discovering a new executor via look() must invoke withEntryMutex');
  assert.ok(readFileSync(join(claudeHome, 'rules', 'tycho-knowledge.md'), 'utf8').endsWith('rules v2'));
});
