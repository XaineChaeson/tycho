// Guards byte-for-byte usage reports, isolation from the HTTP loop, and reader cancellation.
import './guard.ts';
import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createReportReader } from '../service/performance.ts';
import { usageReport } from '../service/usage.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture } from './helpers.ts';

const query = { from: '2026-01-01T00:00:00.000Z', to: '2026-01-04T00:00:00.000Z', tzOffsetMinutes: 480 };
const pathFor = (from = query.from, to = query.to) =>
  '/api/usage?' + new URLSearchParams({ from, to, tz: String(query.tzOffsetMinutes) });

test('file-backed usage returns the same JSON for empty windows, daily groups, and legacy snapshots', async (t) => {
  const f = fixture(t);
  const { get } = await consoleApp(t, { f, dataDir: f.dir });
  const empty = f.ledger.usageReport(query);
  assert.deepEqual(empty.units, []);
  assert.equal(await (await get(pathFor())).text(), JSON.stringify(empty));

  const results = ['2026-01-01T17:30:00.000Z', '2026-01-02T18:00:00.000Z', '2026-01-04T00:00:00.000Z'];
  for (const end of results) {
    const { run } = f.runningRun();
    f.ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' }, {
      usage: [{ model: 'test', inputTokens: 13, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 }],
    });
    f.force('UPDATE run SET started_at = ?, ended_at = ?, snapshot_json = ? WHERE id = ?',
      query.from, end, '{"login":{"executor":"claude"}}', run.id);
    f.force('UPDATE usage SET at = ? WHERE run_id = ?', end, run.id);
  }
  const from = '2025-12-31T19:00:00-05:00';
  const expected = f.ledger.usageReport(query);
  assert.deepEqual(expected.units.map(({ day, executor }) => [day, executor]), [
    ['2026-01-02', 'claude'], ['2026-01-03', 'claude'],
  ]);
  assert.ok(expected.usage.length > 0);
  const response = await get(pathFor(from));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), JSON.stringify(expected));

  const scoped = await get(pathFor(from) + '&project=' + encodeURIComponent(f.projectId) + '&login=another-login');
  assert.deepEqual(await scoped.json(), JSON.parse(JSON.stringify(f.ledger.usageReport({ ...query, projectId: f.projectId, loginIds: ['another-login'] }))));

  const bad = await get(pathFor('bad'));
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'from 应为一个时刻' });

  f.db().run('ALTER TABLE usage RENAME TO private_usage');
  const failure = await get(pathFor());
  assert.equal(failure.status, 500);
  assert.match(await failure.text(), /^{"error":"服务内部错误，请查看服务端日志","request_id":"[0-9a-f]+"}$/);
});

test('an in-memory ledger supplies usage through the same HTTP route', async (t) => {
  const f = fixture(t);
  // Host ledgers require WAL. Only the read side of this fixture lives in memory.
  const memory = new DatabaseSync(':memory:');
  t.after(() => memory.close());
  const tables = f.db().all<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE name IN
    ('usage', 'run', 'task', 'router_context', 'project', 'account', 'machine_login')`);
  for (const { sql } of tables) memory.exec(sql);
  memory.exec("INSERT INTO project(id, created_at, name) VALUES ('in-memory', '2026-01-01', '内存项目')");
  const db = { all<T>(sql: string, ...params: SQLInputValue[]): T[] { return memory.prepare(sql).all(...params) as T[]; } };
  t.mock.method(f.ledger, 'usageReport', (query: Parameters<typeof usageReport>[1]) => usageReport(db, query));
  const { get } = await consoleApp(t, { f });
  const response = await get(pathFor());
  assert.equal(response.status, 200);
  const payload = await response.text();
  assert.match(payload, /内存项目/);
  assert.equal(payload, JSON.stringify(usageReport(db, query)));
});

test('reports share the two-reader budget and identical usage requests share a reader', async (t) => {
  const f = fixture(t);
  const reader = createReportReader();
  t.after(() => reader.close());
  const abort = new AbortController();
  const first = reader.readUsage(f.path, query, abort.signal);
  const same = reader.readUsage(f.path, { ...query });
  const performance = reader.readPerformance(f.path, { from: query.from, to: query.to, asOf: query.to, project: null });
  const overflow = reader.readUsage(f.path, { ...query, projectId: 'another-agent' });
  const otherLogin = reader.readUsage(f.path, { ...query, loginIds: ['another-login'] });
  abort.abort();
  await assert.rejects(first, /cancelled/);
  await Promise.all([assert.rejects(overflow, /busy/), assert.rejects(otherLogin, /busy/)]);
  assert.deepEqual(await same, JSON.parse(JSON.stringify(f.ledger.usageReport(query))));
  assert.equal((await performance).version, 1);
});

test('a timed-out report rejects all subscribers and close waits for Worker exit', async (t) => {
  const f = fixture(t);
  const reader = createReportReader();
  t.after(() => reader.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = reader.readUsage(f.path, query);
  const same = reader.readUsage(f.path, query);
  const rejected = Promise.all([assert.rejects(first, /cancelled/), assert.rejects(same, /cancelled/)]);
  t.mock.timers.tick(10_000);
  await rejected;
  await reader.close();
  await assert.rejects(reader.readUsage(f.path, query), /closed/);
});

test('HTTP stays responsive during a large usage read and shutdown drains an abandoned read', async (t) => {
  const f = fixture(t);
  const db = f.db();
  db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n < 200000)
    INSERT INTO usage (id, at, login_id, input_tokens)
    SELECT 'usage-' || n, ?, 'test-login', n FROM rows`, query.from);

  const started = Promise.withResolvers<void>();
  let exited = false;
  const once = Worker.prototype.once;
  t.mock.method(Worker.prototype, 'once', function (this: Worker, event: string, listener: (...args: unknown[]) => void) {
    if (event === 'message') started.resolve();
    if (event === 'exit') {
      return once.call(this, event, (...args: unknown[]) => {
        listener(...args);
        exited = true;
      });
    }
    return once.call(this, event, listener);
  });
  const { get, http, browser, url } = await consoleApp(t, { f, dataDir: f.dir });
  const abort = new AbortController();
  let finished = false;
  const reading = fetch(url + pathFor(), { headers: browser, signal: abort.signal })
    .finally(() => { finished = true; });
  const disconnected = assert.rejects(reading, { name: 'AbortError' });
  await started.promise;
  const state = await get('/api/state');
  assert.equal(state.status, 200);
  assert.equal(finished, false);
  abort.abort();
  await disconnected;
  await http.close();
  assert.equal(exited, true);
});
