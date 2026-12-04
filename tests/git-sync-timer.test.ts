// A slow Git pass must not pile up timer jobs, escape as an unhandled rejection,
// or outlive the ledger it uses during shutdown.
import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { startGitSyncTimer } from '../service/git-sync-timer.ts';

test('timer skips an overlapping tick, recovers after rejection and drains on stop', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const jobs: PromiseWithResolvers<void>[] = [];
  const lines: string[] = [];
  const stop = startGitSyncTimer('巡检', () => true, async () => {
    const job = Promise.withResolvers<void>();
    jobs.push(job);
    await job.promise;
  }, line => lines.push(line));

  t.mock.timers.tick(60_000);
  t.mock.timers.tick(60_000);
  assert.equal(jobs.length, 1);
  assert.match(lines.join('\n'), /跳过/);
  jobs[0]!.reject(new Error('unavailable'));
  await nextTurn();
  assert.match(lines.join('\n'), /unavailable/);

  t.mock.timers.tick(60_000);
  assert.equal(jobs.length, 2);
  let drained = false;
  const finished = stop().then(() => { drained = true; });
  t.mock.timers.tick(60_000);
  await nextTurn();
  assert.equal(drained, false);
  assert.equal(jobs.length, 2);
  jobs[1]!.resolve();
  await finished;
});
