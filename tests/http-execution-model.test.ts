// Guards the model's provenance, per-round identity and absence across task surfaces.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, fixture, USER } from './helpers.ts';
import { Db } from '../service/db.ts';

test('same executor, distinct reported models, frozen tier before settlement, and a round with neither', async t => {
  const { f, get } = await consoleApp(t);
  const cases = new Map<string, { name: string; source: string } | null>();
  function begin(model?: string) {
    const task = f.queuedTask();
    const run = f.ledger.createRun(task.id, { ...f.login, snapshot: { executor: 'claude', brief: 'b',
      timeout_ms: 60_000, ...(model && { tier_value: claudeTier(model) }) } }, USER);
    f.ledger.markRunRunning(run.id);
    return { task, run };
  }
  for (const name of ['review-model-A', 'review-model-B']) {
    const { run, task } = begin('frozen-model');
    const counters = { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
    f.ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' }, { usage: [{ model: name, ...counters }, counters] });
    cases.set(task.id, { name, source: 'reported' });
  }
  const tierOnly = begin('settled-tier-model');
  f.ledger.settleRun(tierOnly.run.id, 0, { status: 'done', summary: '完成' }, { usage: [
    { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ] });
  cases.set(tierOnly.task.id, { name: 'settled-tier-model', source: 'configured' });
  const active = begin('review-model-alpha');
  const activeModel = { name: 'review-model-alpha', source: 'configured' };
  cases.set(active.task.id, activeModel);
  const activePage = await (await get('/api/tasks/' + active.task.id)).json() as { runs: { model: unknown }[] };
  assert.deepEqual(activePage.runs.at(-1)?.model, activeModel);
  const explicit = begin('tier-value-model');
  f.setRunSnapshot(explicit.run.id, { ...JSON.parse(explicit.run.snapshot_json), tier_model: 'explicit-model' });
  cases.set(explicit.task.id, { name: 'explicit-model', source: 'configured' });
  cases.set(begin().task.id, null);
  for (const path of ['/api/tasks', '/api/tasks?top=1']) {
    const { tasks } = await (await get(path)).json() as { tasks: { id: string; assignment: { model: unknown } }[] };
    for (const [id, model] of cases) {
      const row = tasks.find(each => each.id === id)!;
      assert.deepEqual(row.assignment.model, model, path + ' ' + id);
    }
  }
  for (const [id, model] of cases) {
    const detail = await (await get('/api/tasks/' + id)).json() as { runs: { model: unknown }[] };
    assert.deepEqual(detail.runs.at(-1)?.model, model);
  }
});

test('the configured model comes from a covering index; a read-only pre-index ledger still returns usage', t => {
  const f = fixture(t);
  const { run } = f.runningRun();
  f.setRunSnapshot(run.id, { brief: 'a'.repeat(300_000), executor: 'claude', tier_value: claudeTier('frozen') });
  const { run: reported } = f.runningRun();
  f.ledger.settleRun(reported.id, 0, { status: 'done', summary: '完成' }, { usage: [
    { model: 'actual', inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ] });
  const queries: string[] = [];
  const all = Db.prototype.all;
  const spy = t.mock.method(Db.prototype, 'all', function(this: Db, sql: string, ...args: string[]) {
    queries.push(sql);
    return all.call(this, sql, ...args);
  });
  assert.deepEqual(f.ledger.runModelsOf([run.id]).get(run.id), { name: 'frozen', source: 'configured' });
  spy.mock.restore();
  const configuredQuery = queries.find(sql => /FROM run\s/i.test(sql));
  assert.ok(configuredQuery);
  const plan = f.peek<{ detail: string }>('EXPLAIN QUERY PLAN ' + configuredQuery, run.id);
  assert.match(plan.map(row => row.detail).join(' '), /USING COVERING INDEX run_model_inputs/);
  f.ledger.close();
  f.force('DROP INDEX run_model_inputs');
  const reader = f.open({ readOnly: true });
  assert.deepEqual([...reader.runModelsOf([run.id, reported.id])], [[reported.id, { name: 'actual', source: 'reported' }]]);
  reader.close();
  assert.equal(f.peek("SELECT 1 FROM sqlite_schema WHERE name = 'run_model_inputs'").length, 0);
  for (let i = 0; i < 2; i++) {
    const writer = f.open({});
    assert.deepEqual(writer.runModelsOf([run.id]).get(run.id), { name: 'frozen', source: 'configured' });
    writer.close();
  }
});
