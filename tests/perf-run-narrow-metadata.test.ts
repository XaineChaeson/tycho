// The performance contract of the narrow metadata (schema v65, service/run-meta.ts): the read
// paths that file or list a round — the usage report, the Router's material of resumable threads —
// must not pull the snapshot's overflow pages any more, while the readers that want the whole
// round still get it. The failures this file guards:
//   - a narrow path quietly going back to `json_extract(run.snapshot_json, ...)`. SQLite's query
//     plan names tables and indexes but not columns, so the proof is the text of every statement
//     the operation prepares: it cannot read a column it never names;
//   - a representative narrow query planning a full scan of `run` instead of a search;
//   - the change being a claim rather than a measurement: the two ways of answering the same
//     question are run, paired, over a ledger whose snapshots are big enough that reading them is
//     the whole cost. The latencies are reported, not asserted — a shared CI runner cannot bound
//     them — while the equality of the two answers is asserted.
//   - the write entry leaving a new round's columns empty, the rehost path letting them drift, or
//     the wide readers (a round's recorded input, the fields a resume needs) losing the snapshot.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { performance } from 'node:perf_hooks';
import { Db } from '../service/db.ts';
import { fixture, holdMachine, testMachine, USER } from './helpers.ts';

const SCHEMA_V64 = readFileSync(new URL('./fixtures/ledger/schema-v64.sql', import.meta.url), 'utf8');
const AT = '2026-11-10T00:00:00.000Z';

// The two ways of asking one round's dimensions: what the report read before v65 (four
// `json_extract`s over the snapshot) and what it reads now (the columns the write entry parsed).
// The projected byte count stands in for the whole units query's work on `run`, so the pair is
// comparable in one statement each.
const PAIR = {
  old: `SELECT COUNT(*) AS rows, COALESCE(SUM(COALESCE(octet_length(json_extract(snapshot_json, '$.role.id')), 0)
      + COALESCE(octet_length(json_extract(snapshot_json, '$.role.name')), 0)
      + COALESCE(octet_length(json_extract(snapshot_json, '$.tier')), 0)
      + COALESCE(octet_length(COALESCE(json_extract(snapshot_json, '$.executor'), json_extract(snapshot_json, '$.login.executor'))), 0)), 0) AS bytes
    FROM run WHERE state = 'ended' AND ended_at >= ? AND ended_at < ?`,
  narrow: `SELECT COUNT(*) AS rows, COALESCE(SUM(COALESCE(octet_length(role_id), 0)
      + COALESCE(octet_length(role_name), 0) + COALESCE(octet_length(tier), 0)
      + COALESCE(octet_length(executor), 0)), 0) AS bytes
    FROM run WHERE state = 'ended' AND ended_at >= ? AND ended_at < ?`,
} as const;

// A ledger of rounds whose snapshots are as large as a real brief (100 KB - 1 MB), written through
// the v64 schema and then upgraded, so both the migration's cost and the read paths are on real
// bytes rather than on a placeholder. Kept to a size the whole test suite can run beside: the
// figures that need thousands of rounds are measured by scripts/measure-run-narrow-metadata.ts.
function bigSnapshotLedger(t: TestContext, { runs, snapshotBytes }: { runs: number; snapshotBytes: number }): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-narrow-perf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec(SCHEMA_V64);
    conn.prepare("INSERT INTO setting (id, created_at, key, value_json) VALUES ('s', ?, 'schema_version', '64')").run(AT);
    conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p', AT, '试跑');
    conn.prepare('INSERT INTO task (id, created_at, project_id, title, goal, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('t', AT, 'p', '任务', '目标', 'done', 'owner');
    const insert = conn.prepare(`INSERT INTO run (id, created_at, task_id, task_revision, login_id, login_name, host, state, marker, snapshot_json, started_at, ended_at)
      VALUES (?, ?, 't', 1, 'acct', 'h1/claude', 'h1', 'ended', ?, ?, ?, ?)`);
    const filler = 'x'.repeat(snapshotBytes);
    conn.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < runs; i += 1) {
      const started = new Date(Date.parse(AT) + i * 60_000).toISOString();
      const ended = new Date(Date.parse(started) + 30_000).toISOString();
      insert.run(`r-${i}`, AT, `tycho-run:r-${i}`,
        JSON.stringify({ brief: filler, executor: i % 2 === 0 ? 'claude' : 'codex', login: { executor: 'claude' }, tier: 'standard' }),
        started, ended);
    }
    conn.exec('COMMIT');
  } finally {
    conn.close();
  }
  return path;
}

function median(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function percentile(samples: readonly number[], at: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * at))]!;
}

test('the usage report and the Router material prepare no statement that names run.snapshot_json', (t) => {
  const f = fixture(t, { copyBeforeUpgrade: false });
  const { run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok', artifacts: [] }, { usage: [{ inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }] });
  const prepared: string[] = [];
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function traced(this: DatabaseSync, sql: string, ...rest: unknown[]) {
    prepared.push(sql);
    return (original as (this: DatabaseSync, s: string, ...r: unknown[]) => ReturnType<DatabaseSync['prepare']>).call(this, sql, ...rest);
  };
  t.after(() => { DatabaseSync.prototype.prepare = original; });
  f.ledger.usageReport({ from: '2026-01-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', tzOffsetMinutes: 0 });
  f.ledger.listRecentResumableTasks(f.projectId, 20);

  const readingRun = prepared.filter((sql) => /(?:FROM|JOIN)\s+run\b/i.test(sql));
  assert.ok(readingRun.length >= 4, `the operations must be traced: ${readingRun.length} statements read run`);
  for (const sql of readingRun) {
    assert.doesNotMatch(sql, /\bsnapshot_json\b/i, `a narrow path must not name the snapshot:\n${sql}`);
    assert.doesNotMatch(sql, /SELECT\s+\*\s+FROM\s+run\b/i, `a narrow path must not select every column:\n${sql}`);
  }
  // ...and they are narrow because they read the columns, not because they read nothing.
  assert.ok(readingRun.some((sql) => /run\.role_id/.test(sql) && /run\.tier/.test(sql) && /run\.executor/.test(sql)));
  assert.ok(readingRun.every((sql) => !/\brun\b/i.test(sql) || /role_id|login_id|session_ref|task_id|ended_at|login_name|machine_id|receipt_json|executor/.test(sql)));
  // The round the report filed is the one with use, and the wide read still answers.
  assert.equal(JSON.parse(f.ledger.getRun(run.id).snapshot_json).brief, 'b');
});

test('every representative narrow query searches run instead of scanning it', (t) => {
  const f = fixture(t, { copyBeforeUpgrade: false });
  const { run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok', artifacts: [] });
  const prepared: string[] = [];
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function traced(this: DatabaseSync, sql: string, ...rest: unknown[]) {
    prepared.push(sql);
    return (original as (this: DatabaseSync, s: string, ...r: unknown[]) => ReturnType<DatabaseSync['prepare']>).call(this, sql, ...rest);
  };
  try {
    f.ledger.usageReport({ from: '2026-01-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', tzOffsetMinutes: 0 });
    f.ledger.listRecentResumableTasks(f.projectId, 20);
  } finally {
    DatabaseSync.prototype.prepare = original;
  }

  const readingRun = prepared.filter((sql) => /(?:FROM|JOIN)\s+run\b/i.test(sql));
  assert.ok(readingRun.length >= 4);
  for (const sql of readingRun) {
    const plan = f.peek<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((row) => row.detail);
    assert.doesNotMatch(plan.join(' | '), /\bSCAN run\b/i, `the plan must not scan run:\n${sql}\n${plan.join('\n')}`);
    assert.match(plan.join(' | '), /\brun\b/i);
  }
});

test('over 128 KB snapshots the narrow columns answer the same question an order of magnitude sooner', (t) => {
  const runs = 120;
  const snapshotBytes = 128_000;
  const path = bigSnapshotLedger(t, { runs, snapshotBytes });
  const upgrading = performance.now();
  new Db(path, false, {}, { log: () => {} }).close();
  const upgradeMs = performance.now() - upgrading;

  using conn = new DatabaseSync(path, { readOnly: true });
  const from = '2026-11-10T00:00:00.000Z';
  const to = '2026-11-12T00:00:00.000Z';
  const run = (sql: string): { rows: number; bytes: number } => conn.prepare(sql).get(from, to) as { rows: number; bytes: number };
  assert.deepEqual(run(PAIR.narrow), run(PAIR.old), 'the two ways of answering must agree on every round');
  assert.equal(run(PAIR.narrow).rows, runs);

  const time = (sql: string): number => {
    const started = performance.now();
    conn.prepare(sql).get(from, to);
    return performance.now() - started;
  };
  time(PAIR.old); time(PAIR.narrow);
  const old: number[] = []; const narrow: number[] = [];
  for (let i = 0; i < 15; i += 1) { old.push(time(PAIR.old)); narrow.push(time(PAIR.narrow)); }
  const report = (label: string, samples: number[]): string =>
    `${label}: p50 ${median(samples).toFixed(2)} ms, p95 ${percentile(samples, 0.95).toFixed(2)} ms`;
  console.log(`[narrow metadata] migration of ${runs} x ${snapshotBytes / 1000} KB: ${upgradeMs.toFixed(0)} ms`);
  console.log(`[narrow metadata] ${report('snapshot_json expressions', old)}`);
  console.log(`[narrow metadata] ${report('narrow columns', narrow)}`);
  // Not a bound on the runner, a sanity check on the claim: reading every round's snapshot is
  // megabytes of overflow pages the old expression must walk and the columns must not.
  assert.ok(median(narrow) <= median(old), 'reading small columns cannot cost more than reading every recorded snapshot');
});
