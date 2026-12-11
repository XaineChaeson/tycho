// Guards the persistent watermarks the Host's Wiki clocks read (v1.4.1). The failures this file
// stands in the way of:
//   - a patrol or a nightly consolidation that only remembers when it last ran in this process, so
//     a host restarted more often than the interval never runs either job again;
//   - a failing vault being retried on every one-minute tick because its success timestamp never
//     moves;
//   - `GET /api/wiki` keeping the frame but not the two facts a page needs to show "last ran";
//   - the page and the timer disagreeing about when the patrol last ran.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NIGHTLY_CONSOLIDATION_WATERMARK_KEY,
  PATROL_WATERMARK_KEY,
  lastPatrolRunAt,
  newestWatermark,
  watermarkDue,
  watermarkIso,
  watermarkMs,
} from '../service/host-job-watermarks.ts';
import { consoleApp } from './console-helpers.ts';

const HOUR = 3_600_000;
const now = Date.parse('2026-06-01T12:00:00.000Z');

test('a watermark is due once its interval has passed, and not before', () => {
  assert.equal(watermarkDue(null, 6 * HOUR, now), true, 'never ran: due now');
  assert.equal(watermarkDue(now - 5 * HOUR, 6 * HOUR, now), false);
  assert.equal(watermarkDue(now - 6 * HOUR, 6 * HOUR, now), true);
  assert.equal(watermarkDue(now - 30 * HOUR, 6 * HOUR, now), true, 'what was missed while down runs now');
  assert.equal(watermarkDue(now - 30 * HOUR, 0, now), false, 'zero disables the job');
  assert.equal(watermarkDue(now + HOUR, 6 * HOUR, now), false, 'a clock that moved back is not a backlog');
  assert.equal(newestWatermark(['not a date', '2026-06-01T10:00:00.000Z', null]), Date.parse('2026-06-01T10:00:00.000Z'));
  assert.equal(newestWatermark([]), null);
  assert.equal(watermarkIso(now), '2026-06-01T12:00:00.000Z');
  assert.equal(watermarkIso(null), null);
  assert.equal(watermarkMs('nope'), null);
});

test('the patrol watermark is the newest completed patrol or the last attempt, whichever is later', () => {
  const done = '2026-06-01T06:00:00.000Z';
  const attempted = '2026-06-01T11:00:00.000Z';
  assert.equal(lastPatrolRunAt([{ last_patrol_at: done }], null), Date.parse(done), 'a finished patrol is what a ledger upgraded from before the attempt row has');
  assert.equal(lastPatrolRunAt([{ last_patrol_at: done }], attempted), Date.parse(attempted), 'an attempt that has not finished yet still counts as this host having tried');
  assert.equal(lastPatrolRunAt([], null), null);
});

test('the two watermarks survive a restart, so a quick restart does not reset the cadence', async (t) => {
  const started = '2026-06-01T09:00:00.000Z';
  const { f } = await consoleApp(t);
  await f.ledger.wiki.ensureDefaultVault();
  f.ledger.noteJobWatermark(PATROL_WATERMARK_KEY, started);
  f.ledger.noteJobWatermark(NIGHTLY_CONSOLIDATION_WATERMARK_KEY, started);
  // The vault's own completed-patrol stamp is the other half the patrol clock reads.
  f.force('UPDATE wiki_vault SET last_patrol_at = ?', '2026-06-01T08:00:00.000Z');

  // What a restart reads: a second ledger on the same file, closed before the fixture's own.
  const again = f.open();
  try {
    assert.equal(watermarkMs(again.jobWatermark(PATROL_WATERMARK_KEY)), Date.parse(started));
    assert.equal(watermarkMs(again.jobWatermark(NIGHTLY_CONSOLIDATION_WATERMARK_KEY)), Date.parse(started));
    const due = lastPatrolRunAt(again.wiki.listVaults(), again.jobWatermark(PATROL_WATERMARK_KEY))!;
    assert.equal(watermarkDue(due, 6 * HOUR, Date.parse(started) + HOUR), false, 'restarted an hour later: not due yet');
    assert.equal(watermarkDue(due, 6 * HOUR, Date.parse(started) + 7 * HOUR), true, 'restarted after the interval: due now');
  } finally {
    again.close();
  }
});

test('GET /api/wiki projects when the patrol and the nightly consolidation last ran', async (t) => {
  const { f, get } = await consoleApp(t);
  const before = await (await get('/api/wiki')).json() as {
    patrol: { interval_ms: number; sync_remote: boolean; last_run_at: string | null };
    consolidation: { enabled: boolean; interval_ms: number; batch_limit: number; last_run_at: string | null };
  };
  assert.equal(before.patrol.last_run_at, null, 'nothing has patrolled yet');
  assert.equal(before.consolidation.enabled, false);
  assert.equal(before.consolidation.last_run_at, null);
  assert.equal(typeof before.consolidation.interval_ms, 'number');
  assert.equal(typeof before.consolidation.batch_limit, 'number');

  // A finished patrol is on the vault row, an attempt that has not finished on the watermark: the
  // page reports the newest, as the timer waits on the same one.
  f.force('UPDATE wiki_vault SET last_patrol_at = ?', '2026-06-01T08:00:00.000Z');
  f.ledger.noteJobWatermark(PATROL_WATERMARK_KEY, '2026-06-01T09:00:00.000Z');
  f.ledger.noteJobWatermark(NIGHTLY_CONSOLIDATION_WATERMARK_KEY, '2026-06-01T07:00:00.000Z');
  const after = await (await get('/api/wiki')).json() as {
    patrol: { last_run_at: string | null };
    consolidation: { last_run_at: string | null };
  };
  assert.equal(after.patrol.last_run_at, '2026-06-01T09:00:00.000Z');
  assert.equal(after.consolidation.last_run_at, '2026-06-01T07:00:00.000Z');
});
