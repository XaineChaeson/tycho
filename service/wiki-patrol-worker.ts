// Wave 1B: the read-only worker that runs the Wiki patrol's scan off the service's main thread.
//
// One patrol of a large vault costs two things on the main thread: `lintVault` reads every
// `wiki_page` row through the service's own connection (`SELECT *` follows each page's body into
// the overflow chain), and the rule walk over the resulting pages is CPU-bound. Either half
// blocks the event loop for hundreds of milliseconds. This module moves both halves into a
// `worker_threads` worker whose only capability is a read-only SQLite connection:
//
//   - `run(snapshot, opts)` runs `analyseWiki` (service/wiki-patrol-scan.ts) over narrow page
//     records the caller already holds, in-process or not.
//   - `runFromReadonlyDb(request, opts)` reads the vault's narrow page columns inside the worker
//     over `file:<path>?mode=ro` (SQLITE_OPEN_READONLY + `PRAGMA query_only=ON`) and runs the
//     same `analyseWiki` over them.
//
// The worker has no network, no write handle, no Wiki write token and writes no file of its own:
// the only thing it opens is the read-only connection in `openWikiIndexReadonly`, which is also
// the only place that connection is opened.
//
// The thread boundary is the `timeoutMs` budget and the `cancelled` SharedArrayBuffer: a
// synchronous SQLite call cannot be interrupted from outside, so the worker polls the buffer
// (through `wiki_patrol_check`, once per row) and the runner calls `terminate()` when the budget
// or the caller's signal runs out. Every call gets its own worker, so a crashed worker cannot
// leave a dead pool behind: nothing is reused and the next call builds a fresh one.
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { analyseWiki, type WikiPatrolPageInput, type WikiPatrolResult, type WikiPatrolSnapshot } from './wiki-patrol-scan.ts';

export type { WikiPatrolPageInput, WikiPatrolResult, WikiPatrolSnapshot, WikiPatrolStats } from './wiki-patrol-scan.ts';
export { analyseWiki } from './wiki-patrol-scan.ts';

// One patrol's worth of narrow reads: which vault, which index identity it is answered under,
// the clock and language the messages use, and the optional incremental scope. Field for field,
// the same inputs `analyseWiki` takes, except that `pages` is what this request reads instead of
// what it is handed.
export interface WikiPatrolReadonlyDbRequest {
  readonly dbPath: string;
  readonly vaultId: string;
  // The vault's published commit that the caller took the index identity from. The worker checks
  // the live row still carries it and answers `stale` otherwise, so a patrol can never report an
  // index the caller did not ask about.
  readonly commit: string | null;
  readonly indexGeneration: string;
  readonly nowIso: string;
  readonly locale: string;
  readonly changedPageIds?: readonly string[];
}

export interface WikiPatrolRunOptions {
  // Overrides the runner's default budget for this call.
  readonly timeoutMs?: number;
  // Cancels the call: the worker is terminated and the returned promise rejects with the
  // signal's reason (or a plain cancellation error when it has none).
  readonly signal?: AbortSignal;
}

export interface WikiPatrolRunnerOptions {
  // The per-call budget when `WikiPatrolRunOptions.timeoutMs` is not given. A patrol of a
  // 6,000-page vault reads and scans in well under a second; the budget is what stops a wedged
  // worker, not what paces ordinary patrols.
  readonly timeoutMs?: number;
}

// The index the caller asked about is gone: a sync published another commit between the caller
// deciding to patrol and the worker reading. It is not a failure of the scan, it is a reason to
// ask again against the current index.
export class WikiPatrolStaleError extends Error {
  override readonly name = 'WikiPatrolStaleError';
}

export interface WikiPatrolRunner {
  // The same entry the design calls `run` and `runSnapshot`: one function, so there is no second
  // way to ask the same question.
  run(snapshot: WikiPatrolSnapshot, opts?: WikiPatrolRunOptions): Promise<WikiPatrolResult>;
  runSnapshot(snapshot: WikiPatrolSnapshot, opts?: WikiPatrolRunOptions): Promise<WikiPatrolResult>;
  runFromReadonlyDb(request: WikiPatrolReadonlyDbRequest, opts?: WikiPatrolRunOptions): Promise<WikiPatrolResult>;
  // Whether an answer no longer describes what the caller holds: it was taken under another
  // commit or another index generation. The caller owns this judgement because the caller is who
  // knows the index it currently has.
  isStale(result: Pick<WikiPatrolResult, 'commit' | 'indexGeneration'>,
    expected: { commit: string | null; indexGeneration: string }): boolean;
  // Terminates every worker still running and waits for the threads to be gone. After it, every
  // call rejects; a scan that was in flight rejects too.
  dispose(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const WORKER_ENTRY = new URL('./wiki-patrol-worker.ts', import.meta.url);

// The narrow columns the rules read (`WikiPatrolPageInput`): no `body`, so a page's full text
// never leaves the database for a patrol. `ORDER BY path` is the order `lintVault` reads and the
// order issues come back in.
const PAGE_COLUMNS = 'page_id, path, owner, scope, status, review_after, superseded_by, links_json';
const PAGES_SQL = `SELECT ${PAGE_COLUMNS} FROM wiki_page WHERE vault_id = ? AND wiki_patrol_check() ORDER BY path`;

interface PageIndexRow {
  page_id: string;
  path: string;
  owner: string;
  scope: string;
  status: string;
  review_after: string | null;
  superseded_by: string | null;
  links_json: string;
}

// The one read-only connection a patrol opens. `readOnly` is SQLITE_OPEN_READONLY and
// `query_only` stops the connection at the SQL layer, so a scan cannot write a byte even if a
// future rule tried to: the guard belongs to the connection, not to each statement.
export function openWikiIndexReadonly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
  try {
    db.exec('PRAGMA query_only=ON');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

// The vault's whole narrow index, read and closed inside the worker. Cancellation is polled from
// SQLite itself: `wiki_patrol_check()` throws from inside the row loop, which is the only way to
// leave a synchronous query early.
function readWikiPatrolSnapshot(request: WikiPatrolReadonlyDbRequest, signal: AbortSignal): WikiPatrolSnapshot {
  const db = openWikiIndexReadonly(request.dbPath);
  try {
    db.function('wiki_patrol_check', () => { signal.throwIfAborted(); return 1; });
    db.exec('BEGIN');
    const vault = db.prepare('SELECT published_commit FROM wiki_vault WHERE id = ?').get(request.vaultId) as
      { published_commit: string | null } | undefined;
    if (!vault) throw new Error('wiki patrol vault not found');
    if ((vault.published_commit ?? null) !== request.commit) throw new WikiPatrolStaleError();
    const rows = db.prepare(PAGES_SQL).all(request.vaultId) as unknown as PageIndexRow[];
    db.exec('COMMIT');
    const snapshot: WikiPatrolSnapshot = {
      vaultId: request.vaultId,
      commit: request.commit,
      indexGeneration: request.indexGeneration,
      nowIso: request.nowIso,
      locale: request.locale,
      ...(request.changedPageIds ? { changedPageIds: request.changedPageIds } : {}),
      pages: rows.map((row): WikiPatrolPageInput => ({
        pageId: row.page_id,
        path: row.path,
        owner: row.owner,
        scope: row.scope,
        status: row.status as WikiPatrolPageInput['status'],
        reviewAfter: row.review_after ?? null,
        supersededBy: row.superseded_by ?? null,
        links: JSON.parse(row.links_json) as string[],
      })),
    };
    return snapshot;
  } finally {
    db.close();
  }
}

// ---- worker entry ----

type WikiPatrolWorkerJob =
  | { readonly kind: 'snapshot'; readonly snapshot: WikiPatrolSnapshot }
  | { readonly kind: 'readonly-db'; readonly request: WikiPatrolReadonlyDbRequest };

interface WikiPatrolWorkerData {
  readonly job: WikiPatrolWorkerJob;
  readonly cancelled: Int32Array;
  readonly timeoutMs: number;
}

type WikiPatrolWorkerReply =
  | { readonly ok: true; readonly result: WikiPatrolResult }
  | { readonly ok: false; readonly reason: 'stale' | 'cancelled' | 'failed' };

const WORKER_CANCELLED = 'wiki patrol scan cancelled';

function runWorkerEntry(): void {
  const data = workerData as unknown as WikiPatrolWorkerData;
  const limit = performance.now() + data.timeoutMs;
  const cancelled = (): boolean => Atomics.load(data.cancelled, 0) === 1 || performance.now() >= limit;
  // `analyseWiki` and the row-level SQLite check only ever read `aborted` and call
  // `throwIfAborted`, so the poll is all this signal has to be. It is not an AbortSignal the
  // worker could hand to anything else.
  const signal = {
    get aborted(): boolean { return cancelled(); },
    throwIfAborted(): void { if (cancelled()) throw new Error(WORKER_CANCELLED); },
  } as AbortSignal;
  let reply: WikiPatrolWorkerReply;
  try {
    const snapshot = data.job.kind === 'snapshot'
      ? data.job.snapshot
      : readWikiPatrolSnapshot(data.job.request, signal);
    reply = { ok: true, result: analyseWiki(snapshot, signal) };
  } catch (error) {
    // Raw exceptions can carry SQL, paths or malformed stored data; the main thread gets a
    // reason, never the text.
    reply = { ok: false, reason: error instanceof WikiPatrolStaleError ? 'stale' : cancelled() ? 'cancelled' : 'failed' };
  }
  parentPort!.postMessage(reply);
}

// ---- main-thread runner ----

function timeoutOf(value: number | undefined, fallback: number): number {
  const ms = value ?? fallback;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('wiki patrol timeout must be a positive whole number of milliseconds');
  return ms;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(WORKER_CANCELLED);
}

export function createWikiPatrolRunner(options: WikiPatrolRunnerOptions = {}): WikiPatrolRunner {
  const defaultTimeoutMs = timeoutOf(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const active = new Map<Worker, Promise<void>>();
  let disposed = false;

  function dispatch(job: WikiPatrolWorkerJob, opts: WikiPatrolRunOptions): Promise<WikiPatrolResult> {
    if (disposed) return Promise.reject(new Error('wiki patrol runner disposed'));
    if (opts.signal?.aborted) return Promise.reject(abortReason(opts.signal));
    // Every way this call can be refused, including a budget that is not a budget and a snapshot
    // that cannot be cloned across the thread boundary, settles the returned promise; nothing
    // here throws at the caller.
    let worker: Worker;
    let cancelled: Int32Array;
    let timeoutMs: number;
    try {
      timeoutMs = timeoutOf(opts.timeoutMs, defaultTimeoutMs);
      cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      worker = new Worker(WORKER_ENTRY, {
        workerData: { job, cancelled, timeoutMs } satisfies WikiPatrolWorkerData,
        env: {},
        execArgv: [],
      });
    } catch (error) {
      return Promise.reject(error);
    }

    const exited = Promise.withResolvers<void>();
    active.set(worker, exited.promise);

    const { promise, resolve, reject } = Promise.withResolvers<WikiPatrolResult>();
    let settled = false;
    let answer: WikiPatrolResult | null = null;
    let reason: WikiPatrolWorkerReply & { ok: false } | null = null;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const stop = (fn: () => void): void => {
      Atomics.store(cancelled, 0, 1);
      finish(fn);
      void worker.terminate().catch(() => {});
    };
    const timer = setTimeout(() => stop(() => reject(new Error('wiki patrol scan timed out'))), timeoutMs);
    const onAbort = (): void => stop(() => reject(abortReason(opts.signal!)));
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (reply: WikiPatrolWorkerReply) => {
      if (reply.ok) answer = reply.result;
      else reason = reply;
    });
    worker.once('error', () => finish(() => reject(new Error('wiki patrol scan failed'))));
    worker.once('exit', (code) => {
      active.delete(worker);
      exited.resolve();
      if (!settled) {
        if (reason) {
          const failed = reason.reason;
          finish(() => reject(failed === 'stale' ? new WikiPatrolStaleError()
            : failed === 'cancelled' ? new Error(WORKER_CANCELLED)
              : new Error('wiki patrol scan failed')));
        } else if (code === 0 && answer !== null) {
          finish(() => resolve(answer!));
        } else {
          finish(() => reject(new Error(disposed ? 'wiki patrol runner disposed' : 'wiki patrol scan failed')));
        }
      }
    });
    return promise;
  }

  function run(snapshot: WikiPatrolSnapshot, opts: WikiPatrolRunOptions = {}): Promise<WikiPatrolResult> {
    return dispatch({ kind: 'snapshot', snapshot }, opts);
  }

  return {
    run,
    runSnapshot: run,
    runFromReadonlyDb(request: WikiPatrolReadonlyDbRequest, opts: WikiPatrolRunOptions = {}): Promise<WikiPatrolResult> {
      if (typeof request.dbPath !== 'string' || request.dbPath === '') {
        return Promise.reject(new Error('wiki patrol needs a database path'));
      }
      return dispatch({ kind: 'readonly-db', request }, opts);
    },
    isStale(result, expected) {
      return result.commit !== expected.commit || result.indexGeneration !== expected.indexGeneration;
    },
    async dispose() {
      disposed = true;
      const pending = [...active.values()];
      await Promise.all([...active.keys()].map((worker) => worker.terminate().catch(() => undefined)));
      await Promise.all(pending);
    },
  };
}

if (!isMainThread) runWorkerEntry();
