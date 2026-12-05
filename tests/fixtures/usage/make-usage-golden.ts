// Produces tests/fixtures/usage/report-v64-golden.json: what the usage report answered before the
// narrow columns existed, over the corpus in seed-usage-corpus.ts. The golden is the reference the
// v65 report is compared against byte for byte (tests/usage-report-equivalence.test.ts).
//
// It has to run against a checkout of the program *before* schema v65 — the point is to freeze the
// old answer, not to re-derive it from the code under test:
//
//   git worktree add /tmp/tycho-v64 5ca129a
//   node tests/fixtures/usage/make-usage-golden.ts /tmp/tycho-v64
//
// The report function is imported from that checkout; the corpus, the schema fixture it is written
// into and the windows are this repository's, so the old program reads exactly the rows the test
// will read.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { seedUsageCorpus, USAGE_WINDOWS } from './seed-usage-corpus.ts';

const checkout = process.argv[2];
if (!checkout) throw new Error('usage: node tests/fixtures/usage/make-usage-golden.ts <pre-v65 checkout> [out.json]');
const out = resolve(process.argv[3] ?? join(import.meta.dirname, 'report-v64-golden.json'));

const { usageReport } = await import(pathToFileURL(resolve(checkout, 'service/usage.ts')).href) as {
  usageReport: (db: { all<T>(sql: string, ...params: unknown[]): T[] }, query: { from: string; to: string; tzOffsetMinutes: number }, cancellable?: boolean) => unknown;
};

const dir = mkdtempSync(join(tmpdir(), 'tycho-usage-golden-'));
try {
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec(readFileSync(join(import.meta.dirname, '..', 'ledger', 'schema-v64.sql'), 'utf8'));
    conn.prepare("INSERT INTO setting (id, created_at, key, value_json) VALUES ('s', ?, 'schema_version', '64')").run('2026-11-10T00:00:00.000Z');
    seedUsageCorpus(conn);
    // The report only ever reads through `all`; there is no other connection state to stand in for.
    const reports: Record<string, unknown> = {};
    for (const window of USAGE_WINDOWS) {
      reports[window.name] = usageReport(
        { all: <T>(sql: string, ...params: unknown[]): T[] => conn.prepare(sql).all(...(params as never[])) as T[] },
        window,
      );
    }
    writeFileSync(out, `${JSON.stringify({ produced_by: `service/usage.ts of ${checkout}`, reports }, null, 2)}\n`, 'utf8');
    console.log(`wrote ${out} (schema 64, ${USAGE_WINDOWS.length} windows)`);
  } finally {
    conn.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
