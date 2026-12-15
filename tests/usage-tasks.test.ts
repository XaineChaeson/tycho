// Guards against dropping tasks beyond ten, drifting pages and treating missing usage as zero.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { DONE, fixture, USER } from './helpers.ts';
import type { UsageTaskPage, UsageReport } from '../shared/usage.ts';

test('55 tasks, 56 rounds: owner can reconcile rank 52 and resume after a ranking change', async t => {
  const f = fixture(t);
  const app = await consoleApp(t, { f, dataDir: f.dir });
  const ids: string[] = [];
  for (let i = 1; i <= 55; i++) {
    const { task, run } = f.runningRun();
    const failed = i === 55;
    const inputTokens = i < 52 ? 100 : i === 52 ? 5 : i === 53 ? 1 : 0;
    const figure = { inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    f.ledger.settleRun(run.id, failed ? 1 : 0, failed ? { status: 'failed', summary: '未完成' } : DONE, {
      usage: failed ? [] : i === 52 ? [{ ...figure, listCostUsd: 0 }, { ...figure, cacheReadTokens: 2 }] : [figure],
    });
    ids.push(task.id);
    f.force('UPDATE task SET title = ? WHERE id = ?', '交付复盘 · 第 ' + i + ' 期', task.id);
  }
  const id = ids[51]!;
  f.ledger.reworkTask(id, '补核', f.task(id).revision, USER);
  const extra = f.ledger.createRun(id, { ...f.login, expectedRevision: f.task(id).revision }, USER);
  f.ledger.markRunRunning(extra.id);
  f.ledger.settleRun(extra.id, 1, { status: 'failed', summary: '未完成' });
  const range = new URLSearchParams({ from: new Date(Date.now() - 86400000).toISOString(),
    to: new Date(Date.now() + 86400000).toISOString(), project: f.projectId, login: f.login.login.id });
  const report = await (await app.get('/api/usage?' + range)).json() as UsageReport;
  assert.equal(report.top_tasks.length, 10);
  assert.equal(report.units[0]!.units, 56);
  assert.ok(!JSON.stringify(report).includes(ids[51]!));
  const path = '/api/usage/tasks?' + range;
  const read = async (suffix = ''): Promise<UsageTaskPage> => {
    const res = await app.get(path + suffix);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return await res.json() as UsageTaskPage;
  };
  const first = await read();
  assert.equal((await app.get(path, {})).status, 401);
  assert.equal(first.total, 55);
  assert.equal(first.tasks.length, 20);
  assert.deepEqual(first.tasks.slice(0, 10).map(row => row.task_id), report.top_tasks.map(row => row.task_id));
  const next = '&version=' + first.version;
  const second = await read('&page=2' + next);
  const third = await read('&page=3' + next);
  const rows = [...first.tasks, ...second.tasks, ...third.tasks];
  assert.equal(new Set(rows.map(row => row.task_id)).size, 55);
  assert.deepEqual(rows.slice(0, 51).map(row => row.task_id), ids.slice(0, 51).sort());
  const target = rows[51]!;
  assert.equal(target.task_id, ids[51]);
  assert.deepEqual([target.input, target.cache_read, target.rounds, target.without_usage, target.priced, target.unpriced], [10, 2, 2, 1, 1, 1]);
  assert.equal(rows.find(row => row.task_id === ids[53])?.without_usage, 0);
  assert.equal(rows.find(row => row.task_id === ids[54])?.without_usage, 1);
  for (const bad of ['&page=0', '&page=2&page=3', '&version=bad', '&project=x', '&login=', '&page=1e7']) {
    assert.equal((await app.get(path + bad)).status, 400);
  }
  assert.equal((await app.get(path.replace(f.projectId, 'absent'))).status, 400);
  const other = await app.get(path.replace(f.login.login.id, 'another'));
  assert.equal((await other.json() as UsageTaskPage).total, 0);
  f.force('UPDATE usage SET input_tokens = 500 WHERE run_id IN (SELECT id FROM run WHERE task_id = ?)', target.task_id);
  const changed = await read('&page=2' + next);
  assert.notEqual(changed.version, first.version);
  assert.equal(changed.page, 1);
  assert.equal(changed.tasks[0]?.task_id, target.task_id);
  const moved = rows[50]!.task_id;
  const located = await read('&page=1&anchor=' + moved);
  assert.equal(located.page, 3);
  assert.ok(located.tasks.some(task => task.task_id === moved));
  const excluded = new URLSearchParams(range);
  excluded.set('from', excluded.get('to')!);
  const empty = await app.get('/api/usage/tasks?' + excluded + '&anchor=' + id);
  assert.equal((await empty.json() as UsageTaskPage).total, 0);

  // Revoke after the route's initial authentication but before its Worker can deliver a page.
  const authenticate = app.auth.authenticate.bind(app.auth);
  const sid = authenticate(app.cookie)!.id;
  t.mock.method(app.auth, 'authenticate', (...args: Parameters<typeof authenticate>) => {
    const visitor = authenticate(...args);
    queueMicrotask(() => app.auth.logout(sid));
    return visitor;
  }, { times: 1 });
  const stale = await app.get(path);
  assert.equal(stale.status, 401);
  assert.ok(!(await stale.text()).includes(target.title));
  assert.equal((await app.get(path)).status, 401);
});
