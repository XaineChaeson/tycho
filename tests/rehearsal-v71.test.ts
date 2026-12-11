// Guards the v71 rehearsal script (docs/guide/operations.md): it is the gate an operator runs on
// an offline copy before an upgrade, so a broken gate is worse than none. The failures this file
// stands in the way of:
//   - a rehearsal that upgrades the copy it was handed, or writes anywhere but its own workdir;
//   - a "GO" on a ledger outside the versions it claims to cover (v66/v67 belong to the historical
//     v67 script), or on an upgrade whose backup copy is missing or is not a ledger;
//   - the upgraded ledger not matching a fresh one, or losing rows the old ledger had;
//   - a report that says GO while one check failed.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '../service/db.ts';
import { RehearsalSafetyError } from '../scripts/rehearse-ledger-v67.ts';
import { rehearseLedgerV71, type RehearsalV71Report } from '../scripts/rehearse-ledger-v71.ts';

const V68_FIXTURE = new URL('./fixtures/ledger/schema-v68.sql', import.meta.url);
const V67_FIXTURE = new URL('./fixtures/ledger/schema-v67.sql', import.meta.url);

// A copy of one version's schema in its own directory, outside the rehearsal's workdir.
function copyOf(t: { after(fn: () => void): void }, fixture: URL): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-rehearsal-v71-copy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec(readFileSync(fixture, 'utf8'));
  } finally {
    conn.close();
  }
  return path;
}

function workdir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-rehearsal-v71-work-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test('a v68 copy upgrades to the current ledger and the rehearsal says GO with its rollback copy', async (t) => {
  const source = copyOf(t, V68_FIXTURE);
  const before = { bytes: statSync(source).size, body: readFileSync(source) };
  const { report, reportJsonPath } = await rehearseLedgerV71({ source, workdir: workdir(t), label: 'fixture-v68' });
  assert.equal(report.verdict, 'GO', JSON.stringify(report.checks.filter((check) => check.status === 'fail')));
  assert.equal(report.target_schema_version, SCHEMA_VERSION);
  assert.equal(report.source.schema_version, 68);
  assert.equal(report.source.untouched, true);
  assert.equal(report.rollback_copy, 'ledger.before-v69.db');
  assert.equal(report.failed_count, 0);
  const checks = Object.fromEntries(report.checks.map((check) => [check.key, check.status]));
  for (const key of ['input_version', 'rollback_copy', 'upgraded_version', 'integrity', 'foreign_keys', 'row_preservation',
    'required_tables', 'schema_isomorphism', 'idempotent_reopen', 'future_version_refused', 'source_untouched']) {
    assert.equal(checks[key], 'pass', key);
  }
  // The copy handed in is not the file that was upgraded.
  assert.equal(statSync(source).size, before.bytes);
  assert.deepEqual(readFileSync(source), before.body);
  const written = JSON.parse(readFileSync(reportJsonPath, 'utf8')) as RehearsalV71Report;
  assert.equal(written.verdict, 'GO');
});

test('a ledger outside the covered versions is not a GO, whatever the upgrade does', async (t) => {
  const source = copyOf(t, V67_FIXTURE);
  const { report } = await rehearseLedgerV71({ source, workdir: workdir(t), label: 'fixture-v67' });
  assert.equal(report.verdict, 'NO-GO');
  assert.deepEqual(report.checks.filter((check) => check.status === 'fail').map((check) => check.key), ['input_version']);
});

test('a workdir overlapping the copy is refused before anything is written', async (t) => {
  const source = copyOf(t, V68_FIXTURE);
  const inside = join(source, '..', 'work');
  await assert.rejects(
    () => rehearseLedgerV71({ source, workdir: inside, label: 'overlap' }),
    RehearsalSafetyError,
  );
  assert.equal(statSync(source).isFile(), true);
});

test('a custom report path is honoured, so the operator finds the report where they asked', async (t) => {
  const dir = workdir(t);
  const source = copyOf(t, V68_FIXTURE);
  const reportJson = join(dir, 'report', 'custom.json');
  const { report } = await rehearseLedgerV71({ source, workdir: dir, reportJson, label: 'custom-report' });
  assert.equal(report.verdict, 'GO');
  assert.equal((JSON.parse(readFileSync(reportJson, 'utf8')) as RehearsalV71Report).label, 'custom-report');
});
