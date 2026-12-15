// Mechanical performance & query-plan regression gate (schema v61).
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
//      work when skills are unchanged and accurately invalidate & rebuild on disk changes and on
//      the ledger's skill bindings.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import type { Account } from '../runner/snapshot.ts';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { hostOperationTimer } from '../service/host-timing.ts';
import { createStreamState } from '../service/stream-state.ts';
import { createStream } from '../service/http.ts';
import { ulid } from '../service/ids.ts';
import { createMessages } from '../service/messages.ts';
import { createNodes } from '../service/nodes.ts';
import { createRouterCalls } from '../service/router-calls.ts';
import { routerMaterial } from '../service/router-material.ts';
import { collectSkillBundleFiles } from '../service/skill-bundles.ts';
import { scanSkillDirectory } from '../service/skill-catalog.ts';
import { NODE_PROTOCOL, type NodePollAnswer } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, DISPATCH_TUNED, fixture, memoryLogins, memoryMachines, NODES_TUNED, testMachine, tuned, USER } from './helpers.ts';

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
      name: 'reportsOfRuns(runIds)',
      sql: `SELECT * FROM change WHERE action = ? AND run_id IN (?, ?) ORDER BY seq`,
      params: ['run.report', ...runIds.slice(0, 2)],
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
    {
      name: 'compute_instance by pool',
      sql: `SELECT * FROM compute_instance WHERE pool_id = ?`,
      params: ['gate-pool'],
      expectedIndex: 'idx_compute_instance_pool',
      forbiddenScan: /\bSCAN compute_instance\b/,
    },
    {
      name: 'compute_operation open by resource',
      sql: `SELECT id FROM compute_operation WHERE resource_uid = ? AND state IN ('queued', 'pending', 'unknown')`,
      params: ['res-1'],
      expectedIndex: 'idx_compute_operation_open_resource',
      forbiddenScan: /\bSCAN compute_operation\b/,
    },
    {
      name: 'compute_operation by pool',
      sql: `SELECT * FROM compute_operation WHERE pool_id = ? ORDER BY created_at, id`,
      params: ['gate-pool'],
      expectedIndex: 'idx_compute_operation_pool_created',
      forbiddenScan: /\bSCAN compute_operation\b/,
    },
  ];

  for (const check of targetedChecks) {
    const plan = explainDetails(peek, check.sql, ...check.params).join(' | ');
    assert.doesNotMatch(plan, check.forbiddenScan, `${check.name} must not full-scan; got: ${plan}`);
    assert.match(plan, new RegExp(check.expectedIndex), `${check.name} must use ${check.expectedIndex}; got: ${plan}`);
  }
});

// The statement a read path really runs, captured from the connection it prepares on: a query that
// changes shape in `service/messages.ts` changes what this gate measures, which a copied SQL string
// would not. `listMessages`/`countMessages` bracket the page in one statement each, so a plan that
// falls back to a scan of `message` shows up here immediately.
function captureSql<T>(db: Db, run: () => T): { statements: { sql: string; params: unknown[] }[]; result: T } {
  const statements: { sql: string; params: unknown[] }[] = [];
  const original = { all: db.all, get: db.get };
  const record = (inner: (...args: never[]) => unknown) =>
    function (this: Db, sql: string, ...params: unknown[]) {
      statements.push({ sql, params });
      return (inner as unknown as (this: Db, sql: string, ...rest: unknown[]) => unknown).call(this, sql, ...params);
    };
  db.all = record(original.all as (...args: never[]) => unknown) as typeof db.all;
  db.get = record(original.get as (...args: never[]) => unknown) as typeof db.get;
  try {
    return { statements, result: run() };
  } finally {
    db.all = original.all;
    db.get = original.get;
  }
}

test('slow operation diagnostics contain only category and elapsed time and can be disabled', () => {
  let clock = 100;
  let enabled = true;
  const logs: string[] = [];
  const measure = hostOperationTimer(() => enabled, line => logs.push(line), () => clock);
  measure('overview', () => { clock += 5; });
  assert.throws(() => measure('node_poll', () => { clock += 900; throw Error('sensitive payload'); }));
  enabled = false;
  measure('sse', () => { clock += 1500; });
  assert.deepEqual(logs, ['host_slow_operation=node_poll duration_ms=900']);
});

test('idle stream ticks read zero SQL at fixed subscriptions as history grows and forget deleted tasks', (t) => {
  const f = fixture(t);
  const { task, run } = f.runningRun();
  const subs = new Map([[run.id, { stop() {}, count: 1 }]]);
  const events: string[] = [];
  const state = createStreamState(f.ledger, subs, row => events.push(row.id));
  const off = f.ledger.onChange(news => state.changed(news));
  t.after(off);
  state.tick(0);
  for (const count of [1, 64]) {
    const project = f.ledger.createProject({ name: 'history' + count }, USER);
    for (let i = 0; i < count; i++) f.ledger.createTask({ projectId: project, title: 'work', goal: 'g' }, USER);
    state.tick(1);
    assert.equal(state.size, count + 1);
    const sql: string[] = [];
    const real = DatabaseSync.prototype.prepare;
    const spy = t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, query: string) {
      sql.push(query);
      return real.call(this, query);
    });
    state.tick(1000);
    assert.deepEqual(sql, []);
    if (count === 64) f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'finished' });
    sql.length = 0;
    state.tick(1001);
    assert.ok(sql.every(q => !/snapshot_json|SELECT \* FROM run/i.test(q)));
    spy.mock.restore();
    f.ledger.setProjectArchived(project, true, USER);
    f.ledger.deleteProject(project, 'history' + count, USER);
    state.tick(1002);
    assert.equal(state.size, 1);
  }
  assert.ok(events.includes(task.id));
  assert.equal(subs.size, 0);
});

test('a force stop retires a subscribed run on the next tick even if project deletion does not follow', (t) => {
  const f = fixture(t);
  const { run, task } = f.runningRun();
  const queued = f.queuedTask();
  const subs = new Map([[run.id, { stop() {} }]]);
  const events: { id: string; state: string }[] = [];
  const state = createStreamState(f.ledger, subs, row => events.push(row));
  t.after(f.ledger.onChange(news => state.changed(news)));
  state.tick(0);
  f.ledger.forceEndProjectRuns(f.projectId, 'stop', USER);
  state.tick(1000);
  assert.deepEqual(events.map(row => row.id).sort(), [task.id, queued.id].sort());
  assert.ok(events.every(row => row.state === 'abandoned'));
  assert.equal(subs.size, 0);
});

test('the orphan card and review preserve their different historical executor values', (t) => {
  const f = fixture(t);
  const binding = JSON.stringify({ task_id: 'product', run_id: 'product-round' });
  const cases = [
    { snapshot: { login: { executor: 'nested' } }, card: null, review: 'nested' },
    { snapshot: { executor: '', login: { executor: 'nested' } }, card: null, review: '' },
    { snapshot: { executor: 17, login: { executor: 'fallback' } }, card: null, review: 'fallback' },
    { snapshot: { executor: { old: 1 } }, card: '{"old":1}', review: undefined },
    { snapshot: { executor: 'top', login: { executor: 'nested' } }, card: 'top', review: 'top' },
  ];
  const ids: string[] = [];
  for (const row of cases) {
    const { task, run } = f.runningRun();
    f.force('UPDATE task SET review_of_json = ? WHERE id = ?', binding, task.id);
    f.force('UPDATE run SET login_id = NULL, snapshot_json = ? WHERE id = ?', JSON.stringify(row.snapshot), run.id);
    ids.push(run.id);
  }
  const cards = f.ledger.runExecutorsOf(ids);
  assert.deepEqual(ids.map(id => cards.get(id)), cases.map(row => row.card));
  assert.deepEqual(f.ledger.spreadExecutorsOf({ id: 'new-review', review_of_json: binding }),
    cases.flatMap(row => row.review === undefined ? [] : [row.review]));
});

test('review dispatch looks up bound runs by task and never reads their snapshots', (t) => {
  const f = fixture(t);
  const binding = JSON.stringify({ task_id: 'product', run_id: 'product-round' });
  const unrelated = f.newTask();
  f.force('UPDATE task SET review_of_json = ? WHERE id = ?', '{broken', unrelated.id);
  const sql: string[] = [];
  const orig = Db.prototype.all;
  t.mock.method(Db.prototype, 'all', function (this: Db, query: string, ...params: string[]) {
    sql.push(query);
    return orig.call(this, query, ...params);
  });
  f.ledger.spreadExecutorsOf({ id: 'review', review_of_json: binding });
  assert.ok(sql.length);
  for (const query of sql) {
    // The projection is satisfied from the materialized index expression.
    assert.ok(query.includes('run_by_task_executor_views'));
    const plan = explainDetails(f.peek, query, ...Array<string>(query.split('?').length - 1).fill('x'));
    assert.match(plan.join(' '), /SEARCH review USING INDEX task_review_binding/);
    assert.match(plan.join(' '), /SEARCH run USING COVERING INDEX run_by_task_executor_views/);
  }
});

test('conversation and Router-call reads use their incremental indexes and never full-scan', (t) => {
  const f = fixture(t);
  const { peek, projectId } = f;
  const segment = f.ledger.ensureSegment(projectId, null);
  const lead = f.ledger.createLead(projectId, { name: '门禁分管', charter: '验证查询计划' }, USER);
  const leadSegment = f.ledger.ensureSegment(projectId, lead.id);
  f.ledger.receiveMessage({ channel: 'console', externalId: 'gate-pending', actor: 'console', text: '排队中', projectId });
  f.ledger.receiveMessage({ channel: 'console', externalId: 'gate-lead-pending', actor: 'console', text: '分管排队', projectId, leadId: lead.id });
  const taken = f.ledger.receiveMessage({ channel: 'console', externalId: 'gate-taken', actor: 'console', text: '已入段', projectId });
  const callId = ulid();
  f.ledger.startRouterCall({ id: callId, projectId, messageId: taken.id, messageIds: [taken.id], contextId: null, name: 'list_tasks', request: '{}' });
  f.ledger.finishRouterCall(callId, 'returned', '{}');

  const db = f.db();
  t.after(() => db.close());
  const messages = createMessages(db, (fn) => fn());
  const calls = createRouterCalls(db, (fn) => fn());

  const captured = captureSql(db, () => {
    messages.listMessages({ segmentId: segment.id, limit: 50 });
    messages.listMessages({ segmentId: leadSegment.id, limit: 50 });
    messages.countMessages({ segmentId: segment.id });
    messages.countMessages({ projectId, leadId: null });
    messages.listChangesForMessages([taken.id]);
    calls.routerCallSummaries([taken.id]);
    calls.routerTurnSpans([taken.id]);
    calls.routerStepRow(callId);
    calls.routerTurnTrace(projectId, taken.id, null);
  });

  const planOf = (match: (sql: string) => boolean, name: string): string => {
    const found = captured.statements.filter((statement) => match(statement.sql));
    assert.ok(found.length > 0, `${name} prepared no statement this gate recognises`);
    return found
      .map((statement) => explainDetails(peek, statement.sql, ...(statement.params as string[])).join(' | '))
      .join(' || ');
  };

  // A segment's page and its total are one mutual-exclusion UNION ALL each, and every branch is
  // served by its own index: the filed rows by `idx_message_segment_id`, what waits for the scope
  // by `idx_message_pending_scope`. Neither may fall back to reading `message` row by row.
  const pagePlan = planOf((sql) => sql.includes('FROM message') && sql.includes('UNION ALL'), 'listMessages(segment)');
  assert.match(pagePlan, /idx_message_segment_id/, `segment branch must use idx_message_segment_id; got: ${pagePlan}`);
  assert.match(pagePlan, /idx_message_pending_scope/, `pending branch must use idx_message_pending_scope; got: ${pagePlan}`);
  assert.doesNotMatch(pagePlan, /\bSCAN message\b/, `listMessages must not scan message; got: ${pagePlan}`);

  const countPlan = planOf((sql) => sql.includes('COUNT(*)') && sql.includes('FROM message'), 'countMessages(segment)');
  assert.match(countPlan, /idx_message_segment_id/, `count segment branch must use idx_message_segment_id; got: ${countPlan}`);
  assert.match(countPlan, /idx_message_pending_scope/, `count pending branch must use idx_message_pending_scope; got: ${countPlan}`);
  assert.doesNotMatch(countPlan, /\bSCAN message\b/, `countMessages must not scan message; got: ${countPlan}`);

  // A page of turns reads `change` once per chunk, on the index that already orders it.
  const changesPlan = planOf((sql) => sql.includes('FROM change') && sql.includes('message_id IN'), 'listChangesForMessages');
  assert.match(changesPlan, /change_by_message_seq/, `listChangesForMessages must use change_by_message_seq; got: ${changesPlan}`);
  assert.doesNotMatch(changesPlan, /\bSCAN change\b/, `listChangesForMessages must not scan change; got: ${changesPlan}`);

  // The step stream's two readers hit `router_call_message`; the single-call row is a primary-key
  // read; and a turn's exchanges hit `router_exchange_message`. None may read its whole table (the
  // snapshots and the results behind it are what that would cost).
  for (const [name, sql, index] of [
    ['routerCallSummaries', 'COUNT(*) AS count', /router_call_message/],
    ['routerTurnSpans', 'ORDER BY message_id, id', /router_call_message/],
    ['routerStepRow', 'WHERE c.id = ?', /sqlite_autoindex_router_call_1|router_call_message/],
  ] as const) {
    const plan = planOf((text) => text.includes('router_call') && text.includes(sql), name);
    assert.match(plan, index, `${name} must use ${index}; got: ${plan}`);
    assert.doesNotMatch(plan, /\bSCAN router_call\b/, `${name} must not scan router_call; got: ${plan}`);
  }
  const exchangePlan = planOf((sql) => sql.includes('FROM router_exchange'), 'routerTurnTrace');
  assert.match(exchangePlan, /router_exchange_message/, `routerTurnTrace must use router_exchange_message; got: ${exchangePlan}`);
  assert.doesNotMatch(exchangePlan, /\bSCAN router_exchange\b/, `routerTurnTrace must not scan router_exchange; got: ${exchangePlan}`);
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
  let runExecutorPerRoundCalls = 0;
  const origListRuns = ledger.listRuns;
  const origRoundsOn = ledger.roundsOn;
  const origRunExecutorOf = ledger.runExecutorOf;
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
  ledger.runExecutorOf = ((...args: Parameters<typeof origRunExecutorOf>) => {
    runExecutorPerRoundCalls += 1;
    return origRunExecutorOf(...args);
  }) as typeof origRunExecutorOf;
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
    runExecutorPerRoundCalls = 0;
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

  // 3. GET /api/tasks?top=1: zero SELECT * FROM run (`listRuns`) calls, and a Task whose latest
  // round still has its login answers its executor from the login — never one snapshot read each.
  resetCounters();
  const tasksRes = await get('/api/tasks?top=1');
  assert.equal(tasksRes.status, 200);
  const tasksBody = await tasksRes.json() as { tasks: { assignment: { executor: string | null }; run_spans: unknown[] }[] };
  assert.ok(tasksBody.tasks.length >= 15);
  assert.ok(tasksBody.tasks.every((task) => task.assignment.executor === 'claude'));
  assert.ok(tasksBody.tasks.every((task) => task.run_spans.length === 1));
  assert.equal(listRunsCalls, 0, '/api/tasks?top=1 must not call listRuns (SELECT * FROM run)');
  assert.equal(runExecutorPerRoundCalls, 0, '/api/tasks?top=1 must not read a round snapshot per Task for its executor');

  // 4. GET /api/overview: zero SELECT * FROM run (`listRuns`) calls.
  resetCounters();
  const overviewRes = await get('/api/overview');
  assert.equal(overviewRes.status, 200);
  const overviewBody = await overviewRes.json() as { moving: { id: string; latest_run: { executor: string | null } | null }[] };
  assert.equal(overviewBody.moving.length, 15);
  assert.ok(overviewBody.moving.every((work) => work.latest_run?.executor === 'claude'));
  assert.equal(listRunsCalls, 0, '/api/overview must not call listRuns (SELECT * FROM run)');

  // 5. GET /api/tasks/:id: zero per-run placementOf or runReport calls (batched via placementsOf/reportsOfRuns).
  let placementOfCalls = 0;
  let runReportCalls = 0;
  const origPlacementOf = ledger.placementOf;
  const origRunReport = ledger.runReport;
  ledger.placementOf = ((...args: Parameters<typeof origPlacementOf>) => {
    placementOfCalls += 1;
    return origPlacementOf(...args);
  }) as typeof origPlacementOf;
  ledger.runReport = ((...args: Parameters<typeof origRunReport>) => {
    runReportCalls += 1;
    return origRunReport(...args);
  }) as typeof origRunReport;
  const taskPageRes = await get(`/api/tasks/${overviewBody.moving[0]!.id}`);
  assert.equal(taskPageRes.status, 200);
  assert.equal(placementOfCalls, 0, '/api/tasks/:id must batch placements via placementsOf');
  assert.equal(runReportCalls, 0, '/api/tasks/:id must batch reports via reportsOfRuns');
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

test('opening an existing ledger without hot-path indexes installs every index its read paths need, idempotently', (t) => {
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
    // The two a conversation's page and total are served by (Wave 1): added in place, no schema
    // version change, so an existing ledger picks them up on the next open and a new one has
    // them from its own `message` DDL.
    'idx_message_segment_id',
    'idx_message_pending_scope',
  ];

  // Simulate a database from before the fix by dropping every one of them.
  {
    using raw = new DatabaseSync(dbPath);
    for (const name of expectedIndexes) raw.exec(`DROP INDEX IF EXISTS ${name}`);
    const remaining = new Set(
      (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]).map((r) => r.name),
    );
    for (const name of expectedIndexes) assert.equal(remaining.has(name), false);
  }

  // Reopening read-write automatically installs them all while keeping the current schema version.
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
          .replace(/json_(?:extract|type)\(\s*(?:run\.)?snapshot_json\s*(?:,\s*'[^']*'\s*)?\)/gi, '')
          .replace(/json_valid\(\s*(?:run\.)?snapshot_json\s*\)/gi, '');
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
});


