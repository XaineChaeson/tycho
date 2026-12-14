// Isolated-copy rehearsal for the ledger the current release ships: v68 → v72 (the production
// upgrade path since v1.4.0) and the refusal/rollback/idempotency around it (docs/guide/
// operations.md, "v68 升到 v71").
//
// The v66 rehearsal (`scripts/rehearse-ledger-v67.ts`) still covers the oldest path that program
// accepts; this one is about the step the owner is actually taking today. It opens a copy, never
// the ledger itself, and checks the same things a person would before switching:
//
//   1. the copy was an offline v68–v72 ledger and it is byte-for-byte untouched afterwards;
//   2. the one rollback copy `<ledger>.before-v<n+1>.db` was written and verifies at the old version;
//   3. the upgraded ledger is at SCHEMA_VERSION, `PRAGMA user_version = 0`, integrity ok, no
//      foreign-key violations;
//   4. its tables, columns, defaults and indexes are the ones a freshly created ledger has;
//   5. no pre-existing row was lost (the v69 backfill's one deleted `setting` row is named);
//   6. reopening it changes nothing, and a future version is refused before anything is written.
//
// Usage:
//   node scripts/rehearse-ledger-v71.ts --source <offline-copy.db> --workdir <empty-isolated-dir> \
//     [--label production-copy] [--report-json <path>] [--report-md <path>]
//
// A "GO" verdict is a statement about this copy, not a promise: take the copy while the service is
// stopped (or from a verified backup) and keep the whole workdir if anything says NO-GO.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { isEntry } from '../service/entry.ts';
import { RehearsalSafetyError, validateRehearsalPaths } from './rehearse-ledger-v67.ts';

const FIRST_VERSION = 68;
const SIDE_FILES = ['-wal', '-shm'] as const;
export type CheckStatus = 'pass' | 'fail' | 'skip';
export type RehearsalVerdict = 'GO' | 'NO-GO';

export interface RehearsalCheck {
  readonly id: number;
  readonly key: string;
  readonly title: string;
  readonly status: CheckStatus;
  readonly summary: string;
  readonly errors: readonly string[];
}

export interface RehearsalV71Report {
  readonly report_version: 1;
  readonly generated_at: string;
  readonly label: string;
  readonly verdict: RehearsalVerdict;
  readonly target_schema_version: number;
  readonly source: {
    readonly file_name: string;
    readonly schema_version: number | null;
    readonly bytes: number;
    readonly sha256_before: string;
    readonly sha256_after: string;
    readonly untouched: boolean;
  };
  readonly checks: readonly RehearsalCheck[];
  readonly passed_count: number;
  readonly failed_count: number;
  readonly rollback_copy: string | null;
}

export interface RehearsalV71Options {
  readonly source: string;
  readonly workdir: string;
  readonly reportJson?: string;
  readonly reportMd?: string;
  readonly label?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

interface TableShape {
  readonly tables: readonly string[];
  readonly columns: Readonly<Record<string, string>>;
  readonly indexes: readonly string[];
}

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

function copyDbWithSides(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  for (const suffix of ['', ...SIDE_FILES] as const) rmSync(destination + suffix, { force: true });
  copyFileSync(source, destination);
  for (const suffix of SIDE_FILES) {
    if (existsSync(source + suffix)) copyFileSync(source + suffix, destination + suffix);
  }
}

// Copy first, then fold the WAL into the file so the copy is one standalone database.
function standaloneCopy(source: string, destination: string): void {
  copyDbWithSides(source, destination);
  const conn = new DatabaseSync(destination);
  try {
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    conn.close();
  }
}

function listTables(conn: DatabaseSync): string[] {
  return (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
}

function shapeOf(conn: DatabaseSync): TableShape {
  const tables = listTables(conn);
  const columns: Record<string, string> = {};
  for (const table of tables) {
    columns[table] = (conn
      .prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`)
      .all() as unknown as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[])
      .map((row) => `${row.name}:${row.type}:${row.notnull}:${row.dflt_value ?? ''}:${row.pk}`)
      .join('|');
  }
  const indexes = (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as { name: string; tbl_name: string; sql: string }[])
    .map((row) => `${row.name}@${row.tbl_name}: ${row.sql.replace(/\s+/g, ' ').trim()}`);
  return { tables, columns, indexes };
}

function rowCounts(conn: DatabaseSync): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of listTables(conn)) {
    counts[table] = (conn.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
  }
  return counts;
}


// The version a `setting.value_json` holds. Real ledgers store a JSON string ("68"); an old or
// hand-made fixture may hold the bare number, as `ledgerVersion` in service/db.ts accepts.
function versionOf(valueJson: string | undefined | null): number | null {
  if (valueJson == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueJson);
  } catch {
    return null;
  }
  const text = typeof parsed === 'number' ? String(parsed) : parsed;
  return typeof text === 'string' && /^\d+$/.test(text) ? Number(text) : null;
}

function readVersion(conn: DatabaseSync): number | null {
  const row = conn.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string } | undefined;
  return versionOf(row?.value_json);
}

// What the checks found, in the order the module documents them.
class Findings {
  readonly checks: RehearsalCheck[] = [];
  check(key: string, title: string, summary: string, errors: readonly string[], status?: CheckStatus): void {
    this.checks.push({
      id: this.checks.length + 1,
      key,
      title,
      status: status ?? (errors.length === 0 ? 'pass' : 'fail'),
      summary,
      errors,
    });
  }
}

export async function rehearseLedgerV71(options: RehearsalV71Options): Promise<{
  report: RehearsalV71Report;
  reportJsonPath: string;
  reportMdPath: string;
}> {
  const paths = validateRehearsalPaths({
    source: options.source,
    workdir: options.workdir,
    reportJson: options.reportJson ?? join(resolve(options.workdir), 'report', 'rehearsal-v71.json'),
    reportMd: options.reportMd ?? join(resolve(options.workdir), 'report', 'rehearsal-v71.md'),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
  });
  const { sourceAbs, workdirAbs } = paths;
  if (!existsSync(sourceAbs)) throw new RehearsalSafetyError(`输入副本不存在：${sourceAbs}`);
  mkdirSync(workdirAbs, { recursive: true });

  const sourceShaBefore = sha256(sourceAbs);
  const sourceBytes = statSync(sourceAbs).size;
  const upgradePath = join(workdirAbs, 'upgrade', 'ledger.db');
  const freshPath = join(workdirAbs, 'fresh', 'ledger.db');
  const findings = new Findings();
  let inputVersion: number | null = null;
  let rollbackCopy: string | null = null;

  standaloneCopy(sourceAbs, upgradePath);
  const finish = (): { report: RehearsalV71Report; reportJsonPath: string; reportMdPath: string } => {
    const failed = findings.checks.filter((check) => check.status === 'fail');
    const sourceShaAfter = sha256(sourceAbs);
    const report: RehearsalV71Report = {
      report_version: 1,
      generated_at: new Date().toISOString(),
      label: options.label ?? 'unnamed-copy',
      verdict: failed.length === 0 ? 'GO' : 'NO-GO',
      target_schema_version: SCHEMA_VERSION,
      source: {
        file_name: basename(sourceAbs),
        schema_version: inputVersion,
        bytes: sourceBytes,
        sha256_before: sourceShaBefore,
        sha256_after: sourceShaAfter,
        untouched: sourceShaAfter === sourceShaBefore,
      },
      checks: findings.checks,
      passed_count: findings.checks.filter((check) => check.status === 'pass').length,
      failed_count: failed.length,
      rollback_copy: rollbackCopy === null ? null : basename(rollbackCopy),
    };
    mkdirSync(dirname(paths.reportJsonAbs), { recursive: true });
    writeFileSync(paths.reportJsonAbs, `${JSON.stringify(report, null, 2)}\n`);
    mkdirSync(dirname(paths.reportMdAbs), { recursive: true });
    writeFileSync(paths.reportMdAbs, markdown(report));
    return { report, reportJsonPath: paths.reportJsonAbs, reportMdPath: paths.reportMdAbs };
  };
  try {
    const pre = new DatabaseSync(upgradePath, { readOnly: true });
    try {
      inputVersion = readVersion(pre);
      findings.check(
        'input_version',
        '输入是 v68–v72 的离线副本',
        `副本版本 v${String(inputVersion)}`,
        inputVersion === SCHEMA_VERSION || (inputVersion !== null && inputVersion >= FIRST_VERSION && inputVersion <= SCHEMA_VERSION)
          ? []
          : [`输入版本 ${String(inputVersion)} 不在本演练覆盖的 v${FIRST_VERSION}–v${SCHEMA_VERSION} 内（v66/v67 用 scripts/rehearse-ledger-v67.ts）`],
      );
    } finally {
      pre.close();
    }
    const before = new DatabaseSync(upgradePath, { readOnly: true });
    const beforeRows = (() => {
      try { return rowCounts(before); } finally { before.close(); }
    })();
    const backupPath = upgradePath.replace(/\.db$/, `.before-v${(inputVersion ?? 0) + 1}.db`);
    if (inputVersion === SCHEMA_VERSION) {
      findings.check('rollback_copy', '已经是当前版本，没有升级步骤', '无需回退副本', [], 'skip');
    }

    // ---- The real open: every migration step from the copy's version to SCHEMA_VERSION. ----
    try {
      const db = new Db(upgradePath, false, {}, { log: () => {} });
      db.close();
    } catch (err) {
      findings.check('upgrade_open', '按真实启动路径打开并升级', '升级没有走完', [(err as Error).message]);
      // The copy is left in the workdir exactly as the failed open left it: that is the evidence.
      return finish();
    }

    if (inputVersion !== SCHEMA_VERSION) {
      rollbackCopy = existsSync(backupPath) ? backupPath : null;
      const errors: string[] = [];
      if (rollbackCopy === null) errors.push(`没有找到 ${basename(backupPath)}`);
      else {
        try {
          const stored = verifySnapshot(rollbackCopy);
          if (versionOf(stored.get('schema_version')) !== inputVersion) {
            errors.push(`回退副本版本 ${String(stored.get('schema_version'))}，应为 ${String(inputVersion)}`);
          }
        } catch (err) {
          errors.push(`回退副本不是一份完整账本：${(err as Error).message}`);
        }
      }
      findings.check('rollback_copy', '升级前留存了可用的回退副本', rollbackCopy === null ? '缺少回退副本' : basename(rollbackCopy), errors);
    }

    const up = new DatabaseSync(upgradePath, { readOnly: true });
    try {
      const version = readVersion(up);
      const userVersion = up.prepare('PRAGMA user_version').get() as { user_version: number };
      findings.check('upgraded_version', '版本是当前程序声明的账本版本', `schema_version=${String(version)}, user_version=${userVersion.user_version}`,
        version === SCHEMA_VERSION && userVersion.user_version === 0 ? [] : [`应为 ${SCHEMA_VERSION} 且 user_version=0`]);

      const integrity = (up.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((row) => row.integrity_check);
      findings.check('integrity', '升级后 integrity_check 通过', integrity.join('、'), integrity.length === 1 && integrity[0] === 'ok' ? [] : ['integrity_check 不是单一的 ok']);

      const foreignKeys = up.prepare('PRAGMA foreign_key_check').all();
      findings.check('foreign_keys', '升级后没有外键失配', `${foreignKeys.length} 条`, foreignKeys.length === 0 ? [] : [`${foreignKeys.length} 条 foreign_key_check 记录`]);

      const afterRows = rowCounts(up);
      // Every table that existed survives with at least its rows. v69 alone deletes one `setting`
      // row (`config_proposals_v1`, after its content was written to the new tables), so that one
      // is named rather than tolerated silently.
      const lost: string[] = [];
      for (const [table, count] of Object.entries(beforeRows)) {
        const now = afterRows[table] ?? -1;
        if (now < count && !(table === 'setting' && now === count - 1)) lost.push(`${table}: ${count} → ${now}`);
      }
      for (const table of ['run', 'task', 'change', 'usage', 'machine', 'project']) {
        if ((afterRows[table] ?? 0) < (beforeRows[table] ?? 0)) lost.push(`${table} 少了行`);
      }
      findings.check('row_preservation', '存量表的行没有丢失', `${Object.keys(beforeRows).length} 张存量表`, lost);

      const required = ['config_proposal', 'action_card', 'compute_instance', 'compute_operation', 'desktop_client', 'machine_replacement_plan'];
      const missing = required.filter((table) => !listTables(up).includes(table));
      findings.check('required_tables', 'v69–v72 的新表都在', required.join('、'), missing.map((table) => `缺少 ${table}`));
    } finally {
      up.close();
    }

    // ---- A freshly created ledger of this program: the shape an upgraded one must match. ----
    mkdirSync(dirname(freshPath), { recursive: true });
    new Db(freshPath, false, {}, { log: () => {} }).close();
    const upgradedShape = (() => {
      const conn = new DatabaseSync(upgradePath, { readOnly: true });
      try { return shapeOf(conn); } finally { conn.close(); }
    })();
    const freshShape = (() => {
      const conn = new DatabaseSync(freshPath, { readOnly: true });
      try { return shapeOf(conn); } finally { conn.close(); }
    })();
    const shapeErrors: string[] = [];
    if (upgradedShape.tables.join() !== freshShape.tables.join()) shapeErrors.push('表清单不同');
    for (const table of freshShape.tables) {
      if (upgradedShape.columns[table] !== freshShape.columns[table]) shapeErrors.push(`${table} 的列不同`);
    }
    if (upgradedShape.indexes.join('\n') !== freshShape.indexes.join('\n')) shapeErrors.push('索引不同');
    findings.check('schema_isomorphism', '升级后的结构与新建账本同形', `${upgradedShape.tables.length} 表、${upgradedShape.indexes.length} 索引`, shapeErrors);

    // ---- Reopening an already-current ledger changes nothing. ----
    const reopenedErrors: string[] = [];
    {
      const before = sha256(upgradePath);
      const db = new Db(upgradePath, false, {}, { log: () => {} });
      db.close();
      if (sha256(upgradePath) !== before) reopenedErrors.push('重开一次账本文件变了');
      const conn = new DatabaseSync(upgradePath, { readOnly: true });
      try {
        if (readVersion(conn) !== SCHEMA_VERSION) reopenedErrors.push('重开后版本变了');
      } finally { conn.close(); }
    }
    findings.check('idempotent_reopen', '重开当前版本账本不写入', '重开后版本与字节不变', reopenedErrors);

    // ---- A ledger from a newer program is refused before anything is written. ----
    const futurePath = join(workdirAbs, 'future', 'ledger.db');
    mkdirSync(dirname(futurePath), { recursive: true });
    copyDbWithSides(upgradePath, futurePath);
    {
      const conn = new DatabaseSync(futurePath);
      try {
        conn.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(JSON.stringify(String(SCHEMA_VERSION + 1)));
      } finally { conn.close(); }
    }
    const futureErrors: string[] = [];
    try {
      new Db(futurePath, false, {}, { log: () => {} }).close();
      futureErrors.push('更新的账本被打开了，应当拒绝');
    } catch (err) {
      if (!/比程序新|不一致/.test((err as Error).message)) futureErrors.push(`拒绝时的说法不对：${(err as Error).message}`);
    }
    findings.check('future_version_refused', '更高版本的账本被拒绝打开', `v${SCHEMA_VERSION + 1} 副本`, futureErrors);

    // ---- The input copy itself was never written. ----
    const sourceShaAfter = sha256(sourceAbs);
    findings.check('source_untouched', '输入副本一个字节都没动', sourceShaAfter === sourceShaBefore ? 'SHA-256 一致' : 'SHA-256 变了',
      sourceShaAfter === sourceShaBefore ? [] : ['输入副本被改写了']);
  } finally {
    // The upgraded ledger and its rollback copy stay in the workdir: they are what a NO-GO is
    // read against, and the report says where they are.
  }
  return finish();
}

export function markdown(report: RehearsalV71Report): string {
  const lines = [
    `# Ledger rehearsal ${report.verdict} — ${report.label}`,
    '',
    `- Target: v${report.target_schema_version}`,
    `- Source: \`${report.source.file_name}\` (v${String(report.source.schema_version)}, ${report.source.bytes} bytes)`,
    `- Input untouched: ${report.source.untouched ? 'yes' : 'NO'}`,
    `- Rollback copy: ${report.rollback_copy ?? 'not needed'}`,
    '',
    '| # | Check | Result | Detail |',
    '| --- | --- | --- | --- |',
    ...report.checks.map((check) => `| ${check.id} | ${check.title} | ${check.status.toUpperCase()} | ${check.summary}${check.errors.length > 0 ? ` — ${check.errors.join('; ')}` : ''} |`),
    '',
    report.verdict === 'GO'
      ? 'All checks passed on this copy. Keep the rollback copy next to the ledger until the new version has served for a while.'
      : 'Do not upgrade this ledger until every FAIL above is understood.',
    '',
  ];
  return lines.join('\n');
}

function usage(): string {
  return [
    'Usage: node scripts/rehearse-ledger-v71.ts --source <offline-copy.db> --workdir <empty-isolated-dir>',
    '  --report-json <path>   optional report path (default <workdir>/report/rehearsal-v71.json)',
    '  --report-md <path>     optional report path (default <workdir>/report/rehearsal-v71.md)',
    '  --label <name>         where this copy came from (fixture, production-copy, …)',
  ].join('\n');
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    options: {
      source: { type: 'string' },
      copy: { type: 'string' },
      workdir: { type: 'string' },
      'report-json': { type: 'string' },
      'report-md': { type: 'string' },
      label: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (parsed.values.help) {
    console.log(usage());
    return;
  }
  const source = parsed.values.source ?? parsed.values.copy;
  if (parsed.values.source && parsed.values.copy && parsed.values.source !== parsed.values.copy) {
    throw new RehearsalSafetyError('--source 与 --copy 不能同时指向不同路径');
  }
  const { report, reportJsonPath, reportMdPath } = await rehearseLedgerV71({
    source: source ?? '',
    workdir: parsed.values.workdir ?? '',
    ...(parsed.values['report-json'] ? { reportJson: parsed.values['report-json'] } : {}),
    ...(parsed.values['report-md'] ? { reportMd: parsed.values['report-md'] } : {}),
    ...(parsed.values.label ? { label: parsed.values.label } : {}),
  });
  console.log(JSON.stringify({ verdict: report.verdict, passed: report.passed_count, failed: report.failed_count,
    label: report.label, report_json: basename(reportJsonPath), report_md: basename(reportMdPath) }, null, 2));
  if (report.verdict !== 'GO') process.exitCode = 1;
}

if (isEntry(import.meta.filename)) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}

