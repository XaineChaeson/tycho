import type { Ledger } from './ledger.ts';
import type { Settings } from './settings.ts';

// When the Host's own background jobs last ran, as the ledger remembers it (service/main.ts's Wiki
// clocks).
//
// The jobs themselves are in memory — a `setInterval` each — but "when did this last run" cannot
// be: a process that restarts every few minutes would never reach its interval, and a job that is
// expensive (a nightly consolidation) would silently never run. So each job writes the moment of
// its attempt into the ledger's `setting` row (zero schema change) and reads it back after a
// restart. A run that fails still counts as an attempt: the alternative is retrying a broken job
// every minute.
//
// The patrol's successful runs are also on `wiki_vault.last_patrol_at`, one row per vault. Both
// are read: the newest vault row is the honest "a patrol really finished" (and is what a ledger
// upgraded from before this watermark has), and the attempt row is what keeps a failing vault from
// being patrolled every minute.

export const PATROL_WATERMARK_KEY = 'wiki.patrol_last_attempt_at';
export const NIGHTLY_CONSOLIDATION_WATERMARK_KEY = 'consolidation.last_nightly_at';

// The moment a stored watermark names, or null when it names none (or is unreadable).
export function watermarkMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// The newest moment among stored watermarks, or null when none of them names one.
export function newestWatermark(values: Iterable<unknown>): number | null {
  let newest: number | null = null;
  for (const value of values) {
    const ms = watermarkMs(value);
    if (ms !== null && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

// When a patrol last ran: the newest completed patrol in any vault, or the moment of an attempt
// this host already started. One reader, so the timer and the page cannot disagree.
export function lastPatrolRunAt(
  vaults: readonly { last_patrol_at: string | null }[],
  attempt: unknown,
): number | null {
  return newestWatermark([...vaults.map((vault) => vault.last_patrol_at), attempt]);
}

// A watermark as a page reads it: the instant in UTC, or null when there is none.
export function watermarkIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

// Whether a job with this watermark is due. A watermark in the future (a clock that moved back)
// counts as recent, never as an infinite backlog.
export function watermarkDue(lastMs: number | null, intervalMs: number, nowMs: number): boolean {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return false;
  if (lastMs === null) return true;
  return nowMs - lastMs >= intervalMs;
}

export function wikiJobStatus(vaults: readonly { last_patrol_at: string | null }[], ledger: Pick<Ledger, 'jobWatermark'>, settings: Pick<Settings, 'get'>) {
  const patrolLastRunAt = lastPatrolRunAt(vaults, ledger.jobWatermark(PATROL_WATERMARK_KEY));
  return {
    patrol: {
      interval_ms: settings.get('wiki.patrolIntervalMs'),
      sync_remote: settings.get('wiki.patrolSyncRemote'),
      last_run_at: watermarkIso(patrolLastRunAt),
    },
    consolidation: {
      enabled: settings.get('wiki.consolidationEnabled'),
      interval_ms: settings.get('wiki.consolidationIntervalMs'),
      batch_limit: settings.get('wiki.consolidationBatchLimit'),
      last_run_at: watermarkIso(watermarkMs(ledger.jobWatermark(NIGHTLY_CONSOLIDATION_WATERMARK_KEY))),
    },
  };
}
