// What the narrow metadata of a Run (schema v65, service/run-meta.ts) bought, measured rather
// than argued: the same synthetic ledger, the same windows, the same `usageReport`, run once with
// the program that predates v65 and once with this one.
//
//   node scripts/measure-run-narrow-metadata.ts [--checkout <pre-v65 checkout>] [--runs 300] [--kb 256] [--samples 15]
//
// The ledger is built through the v64 schema (tests/fixtures/ledger/schema-v64.sql) with `runs`
// snapshots of `kb` kilobytes each, so every round carries a real brief, and it is upgraded by
// opening it — the migration's own cost is reported with the rest. The two reports are compared
// value for value before their latencies are printed: this is a measurement of the same answer,
// not of a different one.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Db } from '../service/db.ts';
import { usageReport } from '../service/usage.ts';
import type { UsageQuery } from '../service/usage.ts';

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1]!;
}

const checkout = option('checkout', resolve(import.meta.dirname, '..'));
const runs = Number(option('runs', '300'));
const kb = Number(option('kb', '256'));
const samples = Number(option('samples', '15'));
const AT = '2026-11-10T00:00:00.000Z';

const stub = (conn: DatabaseSync) => ({
  all: <T>(sql: string, ...params: unknown[]): T[] => conn.prepare(sql).all(...(params as never[])) as T[],
});

const dir = mkdtempSync(join(tmpdir(), 'tycho-narrow-measure-'));
let conn: DatabaseSync | undefined;
try {
  const path = join(dir, 'ledger.db');
  conn = new DatabaseSync(path);
  conn.exec(readFileSync(join(import.meta.dirname, '..', 'tests', 'fixtures', 'ledger', 'schema-v64.sql'), 'utf8'));
  conn.prepare("INSERT INTO setting (id, created_at, key, value_json) VALUES ('s', ?, 'schema_version', '64')").run(AT);
  conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p', AT, '试跑');
  conn.prepare('INSERT INTO task (id, created_at, project_id, title, goal, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('t', AT, 'p', '任务', '目标', 'done', 'owner');
  const insert = conn.prepare(`INSERT INTO run (id, created_at, task_id, task_revision, login_id, login_name, host, state, marker, snapshot_json, started_at, ended_at)
    VALUES (?, ?, 't', 1, 'acct', 'h1/claude', 'h1', 'ended', ?, ?, ?, ?)`);
  const filler = 'x'.repeat(kb * 1024);
  conn.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < runs; i += 1) {
    const started = new Date(Date.parse(AT) + i * 60_000).toISOString();
    insert.run(`r-${i}`, AT, `tycho-run:r-${i}`,
      JSON.stringify({ brief: filler, executor: i % 2 === 0 ? 'claude' : 'codex', login: { executor: 'claude' }, tier: 'standard' }),
      started, new Date(Date.parse(started) + 30_000).toISOString());
  }
  conn.exec('COMMIT');
  conn.close();
  conn = undefined;

  const upgrading = performance.now();
  new Db(path, false, {}, { log: () => {} }).close();
  const migrationMs = performance.now() - upgrading;

  const { usageReport: before } = await import(pathToFileURL(resolve(checkout, 'service/usage.ts')).href) as { usageReport: typeof usageReport };
  const windows: UsageQuery[] = [
    { from: '2026-11-10T00:00:00.000Z', to: '2026-11-12T00:00:00.000Z', tzOffsetMinutes: 0 },
    { from: '2026-11-10T00:00:00.000Z', to: '2026-11-12T00:00:00.000Z', tzOffsetMinutes: 480 },
  ];
  using read = new DatabaseSync(path, { readOnly: true });
  const db = stub(read);
  for (const window of windows) {
    assertSame(before(db, window), usageReport(db, window), window);
  }

  const time = (run: (db: ReturnType<typeof stub>, query: UsageQuery) => unknown, query: UsageQuery): number => {
    const started = performance.now();
    run(db, query);
    return performance.now() - started;
  };
  const query = windows[0]!;
  time(before, query); time(usageReport, query);
  const old: number[] = [];
  const next: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    old.push(time(before, query));
    next.push(time(usageReport, query));
  }
  const line = (label: string, samples: number[]): string => {
    const sorted = [...samples].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)]!;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
    return `${label.padEnd(28)} p50 ${p50.toFixed(2)} ms   p95 ${p95.toFixed(2)} ms`;
  };
  console.log(`${runs} rounds x ${kb} KB (${(runs * kb / 1024).toFixed(0)} MB of snapshots)`);
  console.log(`v64 -> v65 migration        ${migrationMs.toFixed(0)} ms`);
  console.log(line('usageReport, pre-v65', old));
  console.log(line('usageReport, narrow columns', next));
  console.log(`ratio (p50)                 ${(old[Math.floor(old.length / 2)]! / next[Math.floor(next.length / 2)]!).toFixed(1)}x`);
  console.log('the two answers are identical, window for window');
} finally {
  conn?.close();
  rmSync(dir, { recursive: true, force: true });
}

function assertSame(before: unknown, after: unknown, window: UsageQuery): void {
  const left = JSON.stringify(before);
  const right = JSON.stringify(after);
  if (left !== right) throw new Error(`${window.from}..${window.to}: the two reports differ`);
}
