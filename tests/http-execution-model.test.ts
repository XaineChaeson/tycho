// Guards the model's provenance, per-round identity and absence across task surfaces.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, USER } from './helpers.ts';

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
