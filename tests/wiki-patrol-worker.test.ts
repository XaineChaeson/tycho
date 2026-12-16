// Protects the Wiki patrol's four promises, each of which a plausible change would silently break:
//   - the rule scan inside the read-only worker reports exactly what `lintVault` reports — same
//     issues, same order, same text, same severities, same counters, in both locales;
//   - the worker reads the ledger read-only and leaves it byte-identical;
//   - a cancelled, timed-out or died worker fails its own call, rebuilds on the next one, and
//     never answers for another index generation;
//   - the main thread no longer carries the read or the walk: a patrol of a large vault costs it
//     a fraction of what `lintVault` costs.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once as onceEvent } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { getActiveLocale, setActiveLocale } from '../shared/i18n.ts';
import type { WikiLintIssue, WikiPageStatus } from '../shared/wiki.ts';
import {
  createWikiPatrolRunner,
  openWikiIndexReadonly,
  WikiPatrolStaleError,
  type WikiPatrolReadonlyDbRequest,
  type WikiPatrolSnapshot,
} from '../service/wiki-patrol-worker.ts';
import { analyseWiki } from '../service/wiki-patrol-scan.ts';
import { fixture, type Fixture } from './helpers.ts';

const AT = '2026-01-02T03:04:05.000Z';
const COMMIT = 'a'.repeat(40);
const GENERATION = 'generation-1';

interface SeedPage {
  readonly pageId: string;
  readonly path: string;
  readonly owner?: string;
  readonly scope?: string;
  readonly status?: WikiPageStatus;
  readonly reviewAfter?: string;
  readonly supersededBy?: string;
  readonly links?: readonly string[];
}

// One page of the parity vault. Between them these carry every rule, every way a link resolves,
// and every way it does not: a shared page with and without its owner/scope boundary, a project's
// own room, `raw/`, the generated top-level names, a page whose id is not its path, two pages
// sharing a basename, and a CJK path.
const PAGES: readonly SeedPage[] = [
  { pageId: 'alpha', path: 'global/alpha.md', owner: 'steward', scope: 'shared',
    links: ['global/beta', 'beta', 'beta.md', 'global/beta.md', '\\beta', '/beta', 'global/beta#section', 'missing-page', 'missing-page'] },
  { pageId: 'beta', path: 'global/beta.md' },
  { pageId: 'gamma', path: 'global/gamma.md', owner: 'steward', scope: 'shared', status: 'disputed' },
  { pageId: 'delta', path: 'global/delta.md', owner: 'steward', scope: 'shared', status: 'deprecated', reviewAfter: '2020-01-01' },
  { pageId: 'epsilon', path: 'global/epsilon.md', owner: 'steward', scope: 'shared', status: 'deprecated', supersededBy: 'global/delta.md' },
  { pageId: 'zeta', path: 'global/zeta.md', owner: 'steward', scope: 'shared', reviewAfter: '2020-01-01' },
  { pageId: 'eta', path: 'global/eta.md', owner: 'steward', scope: 'shared', reviewAfter: '2099-01-01' },
  { pageId: 'theta', path: 'global/theta.md', owner: 'steward', scope: 'shared', status: 'draft' },
  { pageId: 'notes-shared', path: 'global/notes.md', owner: 'steward', scope: 'shared', links: ['notes', 'global/notes'] },
  { pageId: 'notes-other', path: 'other/notes.md', owner: 'steward', scope: 'shared', links: ['global/notes.md', 'other/notes'] },
  { pageId: 'custom-id', path: 'global/custom.md', owner: 'steward', scope: 'shared', links: ['custom-id', 'global/custom'] },
  { pageId: 'room-notes', path: 'projects/room-x/notes.md' },
  { pageId: 'raw-scratch', path: 'raw/scratch.md' },
  { pageId: 'schema', path: 'SCHEMA.md' },
  { pageId: 'index', path: 'index.md' },
  { pageId: 'deep-readme', path: 'deep/readme.md' },
  { pageId: '结论-1', path: 'global/证据/结论.md', links: ['结论', 'global/证据/结论.md', '证据/结论'] },
];

// SQLite orders TEXT by its UTF-8 bytes, and `lintVault`'s page order is that `ORDER BY path`.
// A snapshot that hoped a JavaScript `<` comparison agreed would disagree on exactly the paths
// worth testing.
function byPathBytes(a: SeedPage, b: SeedPage): number {
  return Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'));
}

function seedVault(f: Fixture, vaultId: string, pages: readonly SeedPage[], commit: string | null = COMMIT): void {
  f.force(`INSERT INTO wiki_vault (id, created_at, updated_at, name, repo_path, branch, published_commit)
    VALUES (?, ?, ?, ?, 'C:/no-such-repo', 'main', NULLIF(?, ''))`,
  vaultId, AT, AT, `巡检库 ${vaultId}`, commit ?? '');
  for (const page of pages) {
    f.force(`INSERT INTO wiki_page (vault_id, page_id, path, title, summary, body, owner, scope, status,
        links_json, content_sha256, commit_sha, updated_at, review_after, superseded_by)
      VALUES (?, ?, ?, ?, '', '', ?, ?, ?, ?, 'sha', ?, ?, NULLIF(?, ''), NULLIF(?, ''))`,
    vaultId, page.pageId, page.path, page.path, page.owner ?? '', page.scope ?? '', page.status ?? 'active',
    JSON.stringify(page.links ?? []), COMMIT, AT, page.reviewAfter ?? '', page.supersededBy ?? '');
  }
}

const pageInput = (page: SeedPage) => ({
  pageId: page.pageId,
  path: page.path,
  owner: page.owner ?? '',
  scope: page.scope ?? '',
  status: page.status ?? 'active',
  reviewAfter: page.reviewAfter ?? null,
  supersededBy: page.supersededBy ?? null,
  links: page.links ?? [],
});

function snapshotOf(vaultId: string, pages: readonly SeedPage[], locale: string, changedPageIds?: readonly string[]): WikiPatrolSnapshot {
  return {
    vaultId, commit: COMMIT, indexGeneration: GENERATION, nowIso: AT, locale,
    ...(changedPageIds ? { changedPageIds } : {}),
    pages: [...pages].sort(byPathBytes).map(pageInput),
  };
}

function requestOf(f: Fixture, vaultId: string, locale: string, changedPageIds?: readonly string[]): WikiPatrolReadonlyDbRequest {
  return {
    dbPath: f.path, vaultId, commit: COMMIT, indexGeneration: GENERATION, nowIso: AT, locale,
    ...(changedPageIds ? { changedPageIds } : {}),
  };
}

const codes = (issues: readonly WikiLintIssue[]): string[] => issues.map((issue) => issue.code);

// The old main-thread patrol, kept here as the performance baseline the worker is measured
// against: `SELECT *` drags every page's body out of the ledger and `analyseWiki` walks them on
// this thread. The worker's whole point is that the service no longer does either.
interface LedgerPageRow {
  page_id: string;
  path: string;
  owner: string;
  scope: string;
  status: WikiPageStatus;
  review_after: string | null;
  superseded_by: string | null;
  links_json: string;
  body: string;
}

function mainThreadLint(f: Fixture, vaultId: string, locale: string): number {
  const rows = f.peek<LedgerPageRow>('SELECT * FROM wiki_page WHERE vault_id = ? ORDER BY path', vaultId);
  return analyseWiki({
    vaultId, commit: COMMIT, indexGeneration: GENERATION, nowIso: AT, locale,
    pages: rows.map((row) => ({
      pageId: row.page_id, path: row.path, owner: row.owner, scope: row.scope, status: row.status,
      reviewAfter: row.review_after, supersededBy: row.superseded_by,
      links: JSON.parse(row.links_json) as string[],
    })),
  }).stats.checked_pages;
}

test('the read-only worker reports every rule exactly as the rule walk does, in both locales', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-parity';
  seedVault(f, vaultId, PAGES);
  const emptyVault = 'vault-empty';
  seedVault(f, emptyVault, []);
  const runner = createWikiPatrolRunner();
  t.after(() => runner.dispose());
  const previousLocale = getActiveLocale();
  t.after(() => setActiveLocale(previousLocale));

  for (const locale of ['zh-CN', 'en']) {
    setActiveLocale(locale);
    for (const changedPageIds of [undefined, ['beta'], ['alpha'], ['notes-other'], ['结论-1']] as const) {
      const expected = analyseWiki(snapshotOf(vaultId, PAGES, locale, changedPageIds));
      const viaIndex = await runner.runFromReadonlyDb(requestOf(f, vaultId, locale, changedPageIds));
      assert.deepStrictEqual(viaIndex.issues, expected.issues, `worker issues differ (${locale}, ${changedPageIds?.join(',') ?? 'full'})`);
      assert.equal(viaIndex.stats.checked_pages, expected.stats.checked_pages);
      assert.equal(viaIndex.mode, expected.mode);
      assert.equal(viaIndex.commit, COMMIT);

      // The same walk, over page records the caller already holds, must answer identically.
      const viaSnapshot = await runner.run(snapshotOf(vaultId, PAGES, locale, changedPageIds));
      assert.deepStrictEqual(viaSnapshot.issues, expected.issues, `snapshot issues differ (${locale}, ${changedPageIds?.join(',') ?? 'full'})`);
    }

    // An index with no pages is not an error and not a partial report.
    assert.deepStrictEqual((await runner.runFromReadonlyDb(requestOf(f, emptyVault, locale))).issues, []);
    assert.deepStrictEqual(analyseWiki(snapshotOf(emptyVault, [], locale)).issues, []);
  }

  setActiveLocale('zh-CN');
  const chinese = await runner.runFromReadonlyDb(requestOf(f, vaultId, 'zh-CN'));
  setActiveLocale('en');
  const english = await runner.runFromReadonlyDb(requestOf(f, vaultId, 'en'));
  const message = (issues: readonly WikiLintIssue[]): string => issues.find((issue) => issue.code === 'missing_frontmatter')!.message;
  assert.match(message(chinese.issues), /共享页面缺少/);
  assert.match(message(english.issues), /Shared page is missing/);

  // What each rule found, so a rule that silently stopped firing fails here and not only by
  // agreeing with a walk that stopped firing with it.
  setActiveLocale('zh-CN');
  const full = analyseWiki(snapshotOf(vaultId, PAGES, 'zh-CN'));
  assert.equal(full.stats.checked_pages, PAGES.length);
  assert.deepEqual([...new Set(codes(full.issues))].sort(),
    ['broken_link', 'deprecated_without_replacement', 'disputed_page', 'missing_frontmatter', 'stale_page']);
  // Three from `global/alpha.md` (an anchor, and the same unresolvable name twice: the walk does
  // not dedupe) and one from the CJK page, whose relative link the rule cannot resolve.
  assert.equal(full.issues.filter((issue) => issue.code === 'broken_link').length, 4);
  assert.deepEqual(full.issues.find((issue) => issue.code === 'missing_frontmatter')?.missing_fields, ['owner', 'scope']);
  assert.deepEqual(full.issues.find((issue) => issue.code === 'stale_page')?.target, '2020-01-01');
  assert.ok(full.issues.some((issue) => issue.code === 'missing_frontmatter' && issue.path === 'global/证据/结论.md'));
  assert.ok(!full.issues.some((issue) => issue.path.startsWith('projects/') || issue.path.startsWith('raw/')
    || /^(?:SCHEMA|index|README)\.md$/.test(issue.path) || issue.path === 'deep/readme.md'));
});

test('the worker opens the index read-only: a write fails and the ledger is left byte-identical', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-readonly';
  seedVault(f, vaultId, PAGES);
  const before = ledgerImage(f);
  const runner = createWikiPatrolRunner();
  t.after(() => runner.dispose());

  const connection = openWikiIndexReadonly(f.path);
  try {
    assert.throws(() => connection.exec("DELETE FROM wiki_page WHERE vault_id = 'vault-readonly'"), /readonly|read-only/i);
    assert.throws(() => connection.exec("UPDATE wiki_vault SET name = 'other'"), /readonly|read-only/i);
    assert.throws(() => connection.exec('CREATE TABLE scratch (id TEXT)'), /readonly|read-only/i);
  } finally {
    connection.close();
  }

  const result = await runner.runFromReadonlyDb(requestOf(f, vaultId, getActiveLocale()));
  assert.equal(result.stats.scanned_pages, PAGES.length);
  assert.deepStrictEqual(ledgerImage(f), before);
  assert.equal(f.peek<{ n: number }>('SELECT COUNT(*) AS n FROM wiki_page WHERE vault_id = ?', vaultId)[0]?.n, PAGES.length);
});

// Every file the ledger's own directory holds, with the digest of the database and the size of
// anything that grew: a read-only patrol may not add, remove or change one byte of page data.
// SQLite's `-shm` shared-memory index carries read marks rather than page data, so it is left out.
function ledgerImage(f: Fixture): Record<string, string> {
  const image: Record<string, string> = {};
  for (const name of readdirSync(f.dir).sort()) {
    if (name.endsWith('-shm')) continue;
    const bytes = readFileSync(join(f.dir, name));
    image[name] = name === 'ledger.db' ? createHash('sha256').update(bytes).digest('hex') : String(bytes.length);
  }
  return image;
}

test('a cancelled or timed-out patrol fails its own call, is terminated, and leaves the runner usable', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-cancel';
  seedVault(f, vaultId, PAGES);
  const request = requestOf(f, vaultId, getActiveLocale());
  const runner = createWikiPatrolRunner();
  t.after(() => runner.dispose());

  // A signal that is already aborted never starts a worker.
  const preAborted = new AbortController();
  preAborted.abort(new Error('stopped before it began'));
  await assert.rejects(runner.runFromReadonlyDb(request, { signal: preAborted.signal }), /stopped before it began/);

  // Nothing this call can be refused for throws at the caller: a promise-returning path always
  // answers with a rejection.
  await assert.rejects(runner.runFromReadonlyDb(request, { timeoutMs: 0 }), /positive whole number/);
  await assert.rejects(runner.runFromReadonlyDb({ ...request, dbPath: '' }), /database path/);
  const unclonable = { ...snapshotOf(vaultId, PAGES, getActiveLocale()), pages: [() => undefined] } as unknown as WikiPatrolSnapshot;
  await assert.rejects(runner.run(unclonable), (error: unknown) => error instanceof Error);

  // Aborting in the same turn as the call: the worker cannot have answered yet, so the runner is
  // what rejects, and what it rejects with is the caller's own reason.
  const controller = new AbortController();
  const cancelled = assert.rejects(
    runner.runFromReadonlyDb(request, { signal: controller.signal }), /changed its mind/);
  controller.abort(new Error('the caller changed its mind'));
  await cancelled;

  // The budget is the runner's, not the worker's: the timer fires while the worker is still
  // starting, and the promise settles without waiting for it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timedOut = assert.rejects(runner.runFromReadonlyDb(request), /timed out/);
  t.mock.timers.tick(10_000);
  await timedOut;
  t.mock.timers.reset();

  // Neither path leaves the runner wedged: the next call gets a worker of its own.
  const after = await runner.runFromReadonlyDb(request);
  assert.equal(after.stats.scanned_pages, PAGES.length);
});

test('an abnormally exiting worker fails only its own call, and the next call builds a fresh one', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-crash';
  seedVault(f, vaultId, PAGES);
  const request = requestOf(f, vaultId, getActiveLocale());
  const runner = createWikiPatrolRunner();
  // A synthetic exit drops the worker from the runner's active set while it can still open SQLite.
  const spawned: Worker[] = [];
  const once = Worker.prototype.once;
  t.mock.method(Worker.prototype, 'once', function (this: Worker, event: string, listener: (...args: unknown[]) => void) {
    if (event === 'message') spawned.push(this);
    return once.call(this, event, listener);
  });
  try {
    const failed = assert.rejects(runner.runFromReadonlyDb(request), /wiki patrol scan failed/);
    const first = spawned[0]!;
    await onceEvent(first, 'online');
    assert.equal(await first.terminate(), 1);
    await failed;
    assert.equal(first.threadId, -1, 'failed call must not leave a live worker behind');

    const next = await runner.runFromReadonlyDb(request);
    assert.equal(spawned.length, 2);
    assert.notEqual(spawned[1], first);
    assert.equal(spawned[1]!.threadId, -1);
    assert.equal(next.stats.scanned_pages, PAGES.length);
    assert.deepStrictEqual(next.issues, analyseWiki(snapshotOf(vaultId, PAGES, getActiveLocale())).issues);
  } finally {
    await runner.dispose();
  }
});

test('a patrol answers only for the index it was asked about', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-stale';
  seedVault(f, vaultId, PAGES);
  const runner = createWikiPatrolRunner();
  t.after(() => runner.dispose());

  const current = await runner.runFromReadonlyDb(requestOf(f, vaultId, getActiveLocale()));
  assert.equal(current.commit, COMMIT);
  assert.equal(current.indexGeneration, GENERATION);
  assert.equal(runner.isStale(current, { commit: COMMIT, indexGeneration: GENERATION }), false);
  assert.equal(runner.isStale(current, { commit: 'b'.repeat(40), indexGeneration: GENERATION }), true);
  assert.equal(runner.isStale(current, { commit: COMMIT, indexGeneration: 'generation-2' }), true);

  // The vault has moved on since the caller decided to patrol: the answer is a stale index, not a
  // patrol of the wrong pages.
  f.force('UPDATE wiki_vault SET published_commit = ? WHERE id = ?', 'b'.repeat(40), vaultId);
  await assert.rejects(runner.runFromReadonlyDb(requestOf(f, vaultId, getActiveLocale())),
    (error: unknown) => error instanceof WikiPatrolStaleError);

  // A vault that is not in the index at all is a failure, not a stale report.
  await assert.rejects(runner.runFromReadonlyDb({ ...requestOf(f, vaultId, getActiveLocale()), vaultId: 'no-such-vault' }),
    /wiki patrol scan failed/);
});

test('a patrol of a large vault leaves the main thread far less blocked than the old main-thread walk does', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-large';
  const pageCount = 1200;
  const bodyBytes = 64 * 1024;
  seedVault(f, vaultId, []);
  f.db().run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < ?)
    INSERT INTO wiki_page (vault_id, page_id, path, title, summary, body, owner, scope, links_json,
      content_sha256, commit_sha, updated_at)
    SELECT ?, 'p' || n, 'global/p' || n || '.md', 'P' || n, '', ?, 'steward', 'shared', '[]', 'sha', ?, ?
    FROM rows`, pageCount, vaultId, 'x'.repeat(bodyBytes), COMMIT, AT);
  const runner = createWikiPatrolRunner();
  t.after(() => runner.dispose());
  const request = requestOf(f, vaultId, getActiveLocale());
  assert.equal((await runner.runFromReadonlyDb(request)).stats.scanned_pages, pageCount);

  // A batch gives fast disks a measurable synchronous baseline. Both paths
  // scan the same four vault snapshots, with no idle turn between legacy scans.
  const onMainThread = await blockedWhile(() => {
    for (let i = 0; i < 4; i++) mainThreadLint(f, vaultId, getActiveLocale());
  });
  const inWorker = await blockedWhile(async () => {
    for (let i = 0; i < 4; i++) await runner.runFromReadonlyDb(request);
  });
  const report = `${pageCount} pages x ${bodyBytes} B bodies; main thread max ${onMainThread.max.toFixed(1)}ms `
    + `p95 ${onMainThread.p95.toFixed(1)}ms; worker max ${inWorker.max.toFixed(1)}ms p95 ${inWorker.p95.toFixed(1)}ms`;
  t.diagnostic(report);

  // The comparison is only meaningful if the main-thread path really blocked the loop, and the
  // claim is that the worker path costs the main thread less — never an absolute budget for the
  // worker, which would measure the machine rather than the change.
  assert.ok(onMainThread.max >= 30, `the main-thread walk did not block the loop as expected: ${report}`);
  assert.ok(inWorker.max < onMainThread.max, `the worker path blocked the loop at least as long: ${report}`);
});

const TICK_MS = 10;

interface Delays { readonly max: number; readonly p95: number }

// How late a 10ms timer fired while `run` held the loop: the extra latency the work added to
// everything else the main thread had to do. One tick is awaited after the work, because a block
// shorter than the period would otherwise end before any callback ran and be measured as zero.
async function blockedWhile(run: () => Promise<unknown> | unknown): Promise<Delays> {
  const samples: number[] = [];
  let expected = performance.now() + TICK_MS;
  const timer = setInterval(() => {
    const now = performance.now();
    samples.push(Math.max(0, now - expected));
    expected = now + TICK_MS;
  }, TICK_MS);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, TICK_MS * 1.5));
  } finally {
    clearInterval(timer);
  }
  const sorted = samples.sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  return { max: sorted.at(-1) ?? 0, p95: at(0.95) };
}

test('a runner that was disposed refuses new work and leaves no thread running', async (t) => {
  const f = fixture(t);
  const vaultId = 'vault-dispose';
  seedVault(f, vaultId, PAGES);
  const runner = createWikiPatrolRunner();
  const request = requestOf(f, vaultId, getActiveLocale());

  // Every worker registers one `message` listener and one `exit` listener; counting the pairs is
  // what says `dispose()` left no thread behind, rather than hoping the test file ends.
  const once = Worker.prototype.once;
  let spawned = 0;
  let exited = 0;
  t.mock.method(Worker.prototype, 'once', function (this: Worker, event: string, listener: (...args: unknown[]) => void) {
    if (event === 'message') spawned += 1;
    const watched = event === 'exit' ? (...args: unknown[]) => { exited += 1; listener(...args); } : listener;
    return once.call(this, event, watched);
  });

  assert.equal((await runner.runFromReadonlyDb(request)).stats.scanned_pages, PAGES.length);
  await runner.dispose();
  await runner.dispose();
  assert.equal(spawned, 1);
  assert.equal(exited, spawned);
  await assert.rejects(runner.runFromReadonlyDb(request), /disposed/);
  await assert.rejects(runner.run(snapshotOf(vaultId, PAGES, getActiveLocale())), /disposed/);
});
