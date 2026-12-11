// Guards usable capacity in Finder-browsed roots and preserves ownership failures without leaking disk contents.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { serializeTaskStorage } from '../node/task-storage-commands.ts';
import { captureController } from '../node/capture.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { machineScope, listRuns } from '../node/runbox.ts';
import { tempDir } from './cli-helpers.ts';

test('OS metadata before and after pool initialization does not block surveys or admission', async t => {
  const data = tempDir(t);
  const output = join(machineScope(data), 'output');
  const runs = join(data, 'tasks', 'T', 'runs');
  const logs: string[] = [];
  for (const dir of [output, join(data, 'nodes'), join(data, 'tasks'), runs]) {
    mkdirSync(dir, { recursive: true });
    for (const name of ['.DS_Store', '._finder', 'Thumbs.db', 'desktop.ini']) writeFileSync(join(dir, name), 'metadata');
  }
  writeFileSync(join(output, '.index'), '');
  const controller = captureController(data, 'node', selectProcesses(), line => logs.push(line));
  await controller.refresh();
  assert.ok(controller.report().capacity.available_runs > 0);
  assert.deepEqual(listRuns(data), []);
  const source = 'a'.repeat(64);
  assert.equal((await controller.prepare('tasks/T/runs/R', { version: 1, raw_bytes: 8192, result_bytes: 8192, source })).state, 'ready');
  writeFileSync(join(output, source, '.DS_Store'), 'metadata');
  await controller.refresh(true);
  assert.equal(controller.report().capacity.issue, undefined);
  assert.ok(controller.report().capacity.available_runs > 0);
  assert.ok(logs.every(line => line.includes('published=true')));
  writeFileSync(join(output, source, 'lease.json'), 'mock-secret-never-log-this');
  await controller.refresh(true);
  const issue = controller.report().capacity.issue!;
  assert.equal(controller.report().capacity.available_runs, 0);
  assert.match(issue, /JSON.*lease\.json|lease\.json.*JSON/);
  assert.ok(logs.at(-1)?.includes(issue));
  assert.doesNotMatch(logs.join(' '), /mock-secret|never-log|\/Users\//);
});

test('a failed legacy walk reports the filesystem code and stage, then clears on recovery', async t => {
  const data = tempDir(t);
  writeFileSync(join(data, 'tasks'), 'secret content');
  const logs: string[] = [];
  const controller = captureController(data, 'node', selectProcesses(), line => logs.push(line));
  await controller.refresh();
  const issue = controller.report().capacity.issue!;
  assert.match(issue, /ENOTDIR/);
  assert.match(issue, /tasks/);
  assert.ok(logs.at(-1)?.includes(issue));
  assert.ok(!issue.includes(data) && issue.length < 200);
  rmSync(join(data, 'tasks'));
  await controller.refresh(true);
  assert.equal(controller.report().capacity.issue, undefined);
});

test('a hidden directory and a source without its lease are not desktop files', async t => {
  const data = tempDir(t);
  const output = join(machineScope(data), 'output');
  const controller = captureController(data, 'node', selectProcesses(), () => {});
  await controller.refresh();
  for (const name of ['.foreign', 'b'.repeat(64)]) {
    const dir = join(output, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'result.bin'), 'pending');
    await controller.refresh(true);
    assert.equal(controller.report().capacity.available_runs, 0);
    assert.ok(controller.report().capacity.issue);
    assert.equal(readFileSync(join(dir, 'result.bin'), 'utf8'), 'pending');
    rmSync(dir, { recursive: true });
  }
});

test('a queued prepare for the same task starts after cleanup, including when cleanup refuses', async t => {
  const pause = Promise.withResolvers<void>();
  const seen: string[] = [];
  const execute = serializeTaskStorage(tempDir(t), async command => {
    seen.push(command.id);
    if (command.kind === 'prune_task_cache') {
      await pause.promise;
      throw new Error('refused');
    }
  });
  const cleanup = execute({ id: 'cleanup', kind: 'prune_task_cache', task_dir: 'tasks/T' });
  const prepare = execute({ id: 'next', kind: 'prepare', run_dir: 'tasks/T/runs/R' });
  await execute({ id: 'independent', kind: 'prepare', run_dir: 'tasks/U/runs/S' });
  assert.deepEqual(seen, ['cleanup', 'independent']);
  pause.resolve();
  await assert.rejects(cleanup, /refused/);
  await prepare;
  assert.deepEqual(seen, ['cleanup', 'independent', 'next']);
});
