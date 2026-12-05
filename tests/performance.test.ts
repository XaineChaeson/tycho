// Guards end-exclusive cohorts, state coverage, real reuse, nearest-rank latencies and redaction.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, USER } from './helpers.ts';
import { createReportReader, performanceQuery } from '../service/performance.ts';

const { readPerformance } = createReportReader();

const iso = (time: string) => `2026-01-02T00:${time}Z`;
const from = iso('00:00.000');
const to = iso('05:00.000');
const before = '2026-01-01T23:59:00.000Z';
const query = (project: string | null = null) => ({ from, to, asOf: to, project });

test('validates UTC, the 90-day maximum and the effective upper bound', () => {
  const parse = (f: string, e: string) => performanceQuery(new URLSearchParams({ from: f, to: e }), Date.parse(to));
  assert.deepEqual(parse('2026-01-02T00:00:00Z', '2026-01-02T00:07:00Z'), query());
  for (const pair of [[from, from], [to, iso('07:00.000')], [from, '2026-04-03T00:00:00Z'],
    ['2026-02-30T00:00:00Z', '2026-03-03T00:00:00Z'], ['2026-01-02', to], ['2026-01-02T08:00:00+08:00', to]]) {
    assert.throws(() => parse(pair[0]!, pair[1]!));
  }
  assert.equal(parse(from, '2026-04-02T00:00:00Z').to, to);
});

test('counts only authorized, validated cohorts and exposes only anonymous aggregates', async (t) => {
  const f = fixture(t);
  const project = f.projectId;
  const another = f.ledger.createProject({ name: 'other project secret' }, USER);
  const db = f.db();
  const task = (id: string, at: string, parent: string | null, p = project, review: string | null = null) =>
    db.run(`INSERT INTO task (id,created_at,project_id,parent_id,title,goal,created_by,state,review_of_json)
      VALUES (?,?,?,?,'private title','private business goal','test','queued',?)`, id, at, p, parent, review);
  const run = (id: string, taskId: string, created: string, start: string | null, end: string | null, snap = '{}', ref: string | null = null, error: string | null = null) =>
    db.run(`INSERT INTO run (id,created_at,task_id,task_revision,host,marker,state,started_at,ended_at,snapshot_json,session_ref,error_json)
      VALUES (?,?,?,1,'private host','test',?,?,?,?,?,?)`, id, created, taskId, end ? 'ended' : 'running', start, end, snap, ref, error);
  const change = (id: string, at: string, action: string, target: string, rid: string | null, detail: object, message: string | null = null) =>
    db.run('INSERT INTO change (id,created_at,at,actor,action,task_id,run_id,detail_json,message_id) VALUES (?,?,?,?,?,?,?,?,?)',
      id, at, at, 'test', action, target, rid, JSON.stringify(detail), message);

  task('older', before, null);
  task('root', from, null);
  task('child', iso('00:02.000'), 'root');
  task('second', from, null);
  task('foreign', from, 'root', another);
  task('boundary', to, null);
  task('held', before, null);
  task('rewound', before, null);
  task('review', from, 'root', project, '{"task_id":"root","revision":1,"run_id":"warm"}');
  task('parallel-review', from, 'root', project, '{"task_id":"root","revision":1,"run_id":"warm"}');
  db.run('DELETE FROM perf_task_state');
  db.run("UPDATE setting SET value_json=? WHERE key='perf_state_since'", JSON.stringify(from));
  for (const [id, at, state] of [
    ['root', from, 'queued'], ['root', iso('00:08.000'), 'ready'], ['root', iso('00:25.000'), 'done'],
    ['held', from, 'held'], ['rewound', from, 'queued'], ['rewound', iso('00:20.000'), 'held'],
    ['rewound', iso('00:10.000'), 'ready'], ['rewound', iso('00:30.000'), 'done'],
  ] as const) db.run('INSERT INTO perf_task_state (task_id,at,state,revision) VALUES (?,?,?,1)', id, at, state);

  for (const id of ['owner-message', 'zero-message']) db.run(`INSERT INTO message
    (id,created_at,channel,external_id,direction,text,at,project_id) VALUES (?,?,'console',?,'in','secret payload',?,?)`, id, from, id, from, project);
  change('create-root', from, 'task.create', 'root', null, {}, 'owner-message');
  change('create-second', from, 'task.create', 'second', null, {}, 'owner-message');

  run('prior', 'root', before, before, from, '{"executor":"codex"}');
  const warm = '{"executor":"codex","session_ref":"secret-ref","placement_pool_id":"private-pool","token":"secret-token","cwd":"private-path"}';
  run('warm', 'root', from, iso('00:03.000'), iso('00:05.000'), warm, 'secret-ref');
  run('cold', 'root', iso('00:26.000'), iso('00:27.000'), iso('00:30.000'), '{"executor":"claude","placement_pool_id":null}', 'new ref');
  run('resume-failure', 'older', before, before, iso('00:02.000'), '{}');
  run('failed-again', 'older', iso('00:30.000'), iso('00:31.000'), iso('00:34.000'), warm, 'secret-ref', '{"resume_failed":true,"error":"secret error"}');
  run('bad', 'child', iso('00:20.000'), iso('00:22.000'), iso('00:25.000'), '{secret invalid');
  run('no-start', 'second', from, null, iso('00:01.000'));
  run('rev-run', 'review', from, iso('00:10.000'), iso('00:20.000'));
  run('rev-parallel', 'parallel-review', from, iso('00:12.000'), iso('00:21.000'));
  run('held-run', 'held', before, before, to);
  change('reject', iso('00:20.000'), 'review.verdict', 'review', 'rev-run', { current: true, result: 'reject', feedback: 'secret review' });
  change('duplicate', iso('00:21.000'), 'review.verdict', 'review', 'rev-run', { current: true, result: 'pass' });
  change('stale', iso('00:21.000'), 'review.verdict', 'parallel-review', 'rev-parallel', { current: false, result: 'cannot' });
  change('rework', iso('00:23.000'), 'task.rework', 'root', null, { review_run_id: 'rev-run', product_run_id: 'warm' });
  change('legacy-rework', iso('00:24.000'), 'task.rework', 'older', null, {});
  f.ledger.recordLeadPoll(project, Date.parse(iso('01:00.000')), 'failed', 40);
  f.ledger.recordLeadPoll(project, Date.parse(iso('02:00.000')), 'missing', 20);
  f.ledger.recordLeadPoll(project, Date.parse(iso('03:00.000')), 'timeout', 10);
  f.ledger.recordLeadPoll(project, Date.parse(iso('04:00.000')), 'preflight_disconnected', 0);
  f.ledger.recordLeadPoll(another, Date.parse(iso('04:00.000')), 'running', 10);
  db.run("UPDATE setting SET value_json=? WHERE key='perf_lead_poll_since'", JSON.stringify(iso('00:10.000')));
  const snapshot = f.dump();
  const report = await readPerformance(f.path, query(project));
  assert.deepEqual(report.fragmentation, {
    roots: 2, tasks: 3, tasks_per_root: 1.5, runs: 5, runs_per_root: 2.5, split_rate: 0.5,
    messages: 2, direct_tasks: 2, direct_per_message: 1,
  });
  assert.deepEqual(report.reuse, { opportunities: 3, attempted: 2, confirmed: 1, failed: 1, unconfirmed: 0,
    unknown: 0, hit_rate: 1 / 3, confirmation_rate: 0.5 });
  assert.equal(report.phases.find((p) => p.phase === 'review')?.task_ms, 11000);
  assert.equal(report.phases.reduce((total, phase) => total + phase.task_ms, 0), 335000);
  assert.deepEqual(report.coverage.gaps, [
    { from, to: iso('00:10.000'), metric: 'lead_poll' },
    { from: iso('00:10.000'), to: iso('00:30.000'), metric: 'state' },
  ]);
  assert.deepEqual(report.held, { held_ms: 300000, idle_ms: 0, open: 1 });
  assert.equal(report.coverage.invalid_rows, 2);
  assert.equal(report.coverage.excluded_unstarted, 1);
  assert.equal(report.coverage.open_runs, 1);
  assert.deepEqual(report.reviews, { pass: 0, reject: 1, cannot: 0, stale: 1, invalid: 0, pass_rate: 0, reject_rate: 1,
    rejected_products: 1, confirmed_reworked: 1, unattributed_rework: 1, confirmed_rework_rate: 1 });
  assert.deepEqual(report.latencies.find((l) => l.group === 'pool:1'), { dimension: 'pool', group: 'pool:1', n: 2, p50_ms: 2000, p90_ms: 3000 });
  assert.deepEqual(report.lead_status, { attempts: 3, replies: 2, transport_errors: 1, timeouts: 1, away: 0, refused: 0, invalid_response: 0, other: 0, preflight_disconnected: 1,
    remote_failed: 1, remote_missing: 1, success_rate: 2 / 3, mean_rtt_ms: 30 });
  assert.doesNotMatch(JSON.stringify(report), /private|secret|warm|foreign|root-message/);
  assert.deepEqual(f.dump(), snapshot);

  const short = await readPerformance(f.path, { ...query(), to: iso('00:50.000') });
  assert.equal(short.coverage.poll_from, null);
  assert.equal(short.coverage.poll_to, null);
  assert.equal(short.lead_status.success_rate, null);
});

test('nearest ranks use the fifth and ninth values for ten samples', async (t) => {
  const f = fixture(t);
  const task = f.newTask();
  for (let i = 1; i <= 10; i++) {
    f.db().run(`INSERT INTO run (id,created_at,task_id,task_revision,host,marker,state,started_at,ended_at,snapshot_json)
      VALUES (?,?,?,1,'host','mark','ended',?,?,'{"executor":"claude","placement_pool_id":null}')`,
    'rank-' + i, before, task.id, from, iso(`00:${String(i).padStart(2, '0')}.000`));
  }
  const r = await readPerformance(f.path, query());
  assert.deepEqual(r.latencies, [
    { dimension: 'executor', group: 'claude', n: 10, p50_ms: 5000, p90_ms: 9000 },
    { dimension: 'pool', group: 'unpooled', n: 10, p50_ms: 5000, p90_ms: 9000 },
  ]);
  assert.equal(r.reuse.opportunities, 9);
});

test('an abandoned subscriber cancels its own wait without disturbing a shared read', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  const first = readPerformance(f.path, query(), abort.signal);
  const second = readPerformance(f.path, query());
  abort.abort();
  await assert.rejects(first, /cancelled/);
  assert.equal((await second).version, 1);
  await assert.rejects(readPerformance(f.path, query(), abort.signal), { name: 'AbortError' });
});

test('stored interruptions clip state and minute samples only in their own project', async (t) => {
  const f = fixture(t);
  const other = f.ledger.createProject({ name: 'Separate project' }, USER);
  const first = f.newTask();
  const second = f.ledger.createTask({ projectId: other, title: 'other task', goal: 'test' }, USER);
  const db = f.db();
  db.run('UPDATE task SET created_at=? WHERE id IN (?,?)', before, first.id, second.id);
  db.run('DELETE FROM perf_task_state');
  db.run(`INSERT INTO perf_task_state (task_id,at,state,revision) VALUES (?,?,'held',1),(?,?,'held',1)`,
    first.id, from, second.id, from);
  db.run("UPDATE setting SET value_json=? WHERE key='perf_state_since'", JSON.stringify(from));
  f.ledger.recordLeadPoll(f.projectId, Date.parse(iso('02:00.000')), 'timeout', 15);
  f.ledger.recordLeadPoll(other, Date.parse(iso('02:00.000')), 'running', 10);
  db.run("UPDATE setting SET value_json=? WHERE key='perf_lead_poll_since'", JSON.stringify(from));
  db.run("INSERT INTO setting VALUES ('gap',?,'perf_coverage_gaps',?)", from,
    JSON.stringify(['state', 'lead_poll'].map((metric) => ({
      from: iso('02:10.000'), to: iso('02:20.000'), metric, project_id: f.projectId, hidden: 'secret metadata',
    }))));
  const global = await readPerformance(f.path, query());
  assert.deepEqual(global.held, { held_ms: 590000, idle_ms: 590000, open: 2 });
  assert.equal(global.lead_status.attempts, 1);
  assert.equal(global.lead_status.success_rate, 1);
  assert.equal(global.coverage.gaps.length, 2);
  assert.doesNotMatch(JSON.stringify(global), /secret metadata|project_id/);
  assert.equal(JSON.stringify(global).includes(f.projectId), false);
  assert.deepEqual((await readPerformance(f.path, query(other))).coverage.gaps, []);
});
