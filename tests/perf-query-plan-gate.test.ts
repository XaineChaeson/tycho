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
import './guard.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { createStream } from '../service/http.ts';
import { createNodes } from '../service/nodes.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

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
