// The offline canary must retain each dispatch even while a different revision waits.
import './guard.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { fixture } from './helpers.ts';
import { seedCanary } from '../scripts/demo-history.ts';

for (const lang of ['zh', 'en'] as const) test(`canary history separates missing records, files and the next wake (${lang})`, async t => {
  const f = fixture(t);
  const app = await consoleApp(t, { f });
  const { get } = app;
  const parent = f.newTask();
  const id = seedCanary(f.ledger, f.projectId, parent.id, f.login.login, lang);
  const response = await get('/api/tasks/' + id);
  assert.equal(response.status, 200);
  const { task, runs } = await response.json() as {
    task: { state: string; reason: string; wake_at: string; revision: number; goal: string };
    runs: { id: string; task_revision: number; prefer_executor?: string | null; executor: string;
      placed_by: string | null; instruction: import('../shared/round-instruction.ts').RoundInstruction }[];
  };
  assert.equal(task.state, 'waiting_timer');
  assert.ok(task.reason && task.wake_at);
  assert.equal(runs.length, 2);
  const [first, second] = runs;
  assert.equal(first.prefer_executor, 'codex');
  assert.equal(first.executor, 'claude');
  assert.equal(first.placed_by, 'order');
  assert.deepEqual(first.instruction.files, ['retry-baseline.csv']);
  assert.ok(first.instruction.goal && first.instruction.acceptance);
  assert.notEqual(first.instruction.goal, task.goal);
  assert.equal(second.placed_by, null);
  assert.equal(second.prefer_executor, null);
  assert.deepEqual(second.instruction, { goal: null, acceptance: null, inputs: [], files: [] });
  assert.doesNotMatch(JSON.stringify(runs), /project-files|minute,retries|candidates/);
  assert.ok(first.task_revision < second.task_revision && second.task_revision < task.revision);
  for (const run of runs) {
    const path = '/api/runs/' + run.id + '/snapshot';
    const { snapshot } = await (await get(path)).json() as { snapshot: { brief?: string } };
    if (run === first) assert.match(snapshot.brief!, /retry-baseline\.csv/);
    else assert.equal(snapshot.brief, undefined);
    assert.equal((await fetch(app.url + path)).status, 401);
  }
});
