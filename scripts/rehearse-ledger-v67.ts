#!/usr/bin/env node
// Isolated-copy v66 → current ledger rehearsal (including the v67 transition) & GO/NO-GO verifier (Wave 2E-10).
//
// Strictly operates ONLY on an explicitly provided independent copy (`--source` / `--copy`) inside
// an explicitly provided empty/new isolated working directory (`--workdir`). Explicitly refuses:
//   - default production Tycho directories (`~/.tycho`, `~/.tycho/host`, `~/.tycho/app`, `~/.tycho/node`);
//   - live `TYCHO_DATA` / `TYCHO_PREFIX` paths or directories containing active `lock` / `service.json`;
//   - in-place mutation of the input copy or overlapping `--source` / `--workdir` paths;
//   - any external IM channel, gateway, or external model provider connection.
//
// Usage:
//   node scripts/rehearse-ledger-v67.ts --source <v66-copy.db> --workdir <empty-isolated-dir> \
//     [--report-json <path>] [--report-md <path>] [--samples 15] [--label <fixture|production-copy>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { ADAPTERS, executorIsolationCapability } from '../adapters/access.ts';
import { prepareSnapshot, type Account } from '../runner/snapshot.ts';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { isEntry } from '../service/entry.ts';
import {
  REQUIRED_ISOLATION_SWITCHES,
  authorizeExecution,
  parseExecutionRequestSnapshot,
  parseIsolationCapabilities,
  parseNodeTrustRecord,
} from '../service/execution-isolation.ts';
import { breakerScopeKey, PolicyError, type EventOrigin } from '../service/execution-policy.ts';
import {
  createLedgerBreakerStore,
  createLedgerCircuitBreaker,
  createLedgerEventStore,
} from '../service/ledger-policy-store.ts';
import { createLedgerNotificationStore } from '../service/ledger-notification-store.ts';
import { openLedger } from '../service/ledger.ts';
import { planV66Migration, runV66Migration } from '../service/migrate-v66.ts';
import {
  RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE,
  V66_SCHEMA_VERSION,
  V67_NEW_TABLES,
  V67_SCHEMA_VERSION,
  applyV67Migration,
} from '../service/migrate-v67.ts';
import { createOutboxRouter } from '../service/notification-routing.ts';
import { PROJECT_HOME_KEY_PREFIX } from '../service/project-home.ts';
import { restoreBackup } from '../service/restore.ts';
import { usageReport, type UsageQuery } from '../service/usage.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';

const PROBE_AT = '2026-12-08T03:00:00.000Z';
const PROBE_AT_MS = Date.parse(PROBE_AT);
const SIDE_FILES = ['-wal', '-shm'] as const;
const FORBIDDEN_V67_TABLES = ['episode', 'episode_fts', 'agent', 'thread', 'thread_session'] as const;
const PRESERVED_CORE_TABLES = ['project', 'project_lead', 'task', 'run'] as const;
const GIT_PROBE_AUTHOR = ['-c', 'user.name=Tycho Rehearsal', '-c', 'user.email=rehearsal@tycho.local'];
const REHEARSAL_ACTOR = { actor: 'rehearsal' };

export type RehearsalVerdict = 'GO' | 'NO-GO';
export type CheckStatus = 'pass' | 'fail';

export interface RehearsalCheckResult {
  readonly id: number;
  readonly key: string;
  readonly title: string;
  readonly status: CheckStatus;
  readonly summary: string;
  readonly metrics: Record<string, unknown>;
  readonly errors: readonly string[];
}

export interface RehearsalReport {
  readonly report_version: 1;
  readonly generated_at: string;
  readonly label: string;
  readonly verdict: RehearsalVerdict;
  readonly target_schema_version: number;
  readonly node_protocol: number;
  readonly source: {
    readonly file_name: string;
    readonly sha256_before: string;
    readonly sha256_after: string;
    readonly untouched: boolean;
    readonly bytes: number;
    readonly side_files_present: readonly string[];
  };
  readonly scale: {
    readonly v66_tables: number;
    readonly v67_tables: number;
    readonly total_rows_before: number;
    readonly total_rows_after: number;
    readonly retired_approvals_closed: number;
    readonly row_counts_before: Record<string, number>;
    readonly row_counts_after: Record<string, number>;
  };
  readonly timings_and_disk: {
    readonly source_bytes: number;
    readonly backup_copy_bytes: number;
    readonly upgraded_bytes: number;
    readonly checkpointed_upgraded_bytes: number;
    readonly peak_disk_bytes: number;
    readonly peak_disk_multiplier: number;
    readonly total_upgrade_ms: number;
    readonly migration_tx_lock_ms: number;
    readonly narrow_read_samples: number;
    readonly usage_report_v66_p50_ms: number;
    readonly usage_report_v66_p95_ms: number;
    readonly usage_report_v67_p50_ms: number;
    readonly usage_report_v67_p95_ms: number;
    readonly run_narrow_scan_v66_p50_ms: number;
    readonly run_narrow_scan_v67_p50_ms: number;
  };
  readonly checks: readonly RehearsalCheckResult[];
  readonly passed_count: number;
  readonly failed_count: number;
  readonly scope_note: string;
}

export interface RehearsalOptions {
  readonly source: string;
  readonly workdir: string;
  readonly reportJson?: string;
  readonly reportMd?: string;
  readonly samples?: number;
  readonly label?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export class RehearsalSafetyError extends Error {
  override name = 'RehearsalSafetyError';
}

// ---------------------------------------------------------------------------
// Path canonicalization & strict production-data / in-place safety guard
// ---------------------------------------------------------------------------

function finalPath(path: string, depth = 0): string {
  const rest: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      const real = join(realpathSync.native(at), ...rest.reverse());
      return process.platform === 'win32' ? real.toLowerCase() : real;
    } catch {
      if (depth < 40) {
        try {
          if (lstatSync(at).isSymbolicLink()) {
            const target = resolve(dirname(at), readlinkSync(at));
            return finalPath(join(target, ...rest.reverse()), depth + 1);
          }
        } catch {
          // Walk up to nearest existing ancestor.
        }
      }
      const parent = dirname(at);
      if (parent === at) return process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
      rest.push(basename(at));
      at = parent;
    }
  }
}

function isWithinOrEqual(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  return isWithinOrEqual(a, b) || isWithinOrEqual(b, a);
}

export function validateRehearsalPaths(options: {
  source?: string;
  workdir?: string;
  reportJson?: string;
  reportMd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): {
  sourceAbs: string;
  workdirAbs: string;
  reportJsonAbs: string;
  reportMdAbs: string;
} {
  if (!options.source || !options.source.trim()) {
    throw new RehearsalSafetyError('必须显式传入独立副本路径：--source <path>（或 --copy <path>）');
  }
  if (!options.workdir || !options.workdir.trim()) {
    throw new RehearsalSafetyError('必须显式传入独立隔离演练目录：--workdir <isolated-dir>（禁止原地改写输入副本）');
  }

  const env = options.env ?? process.env;
  const home = resolve(options.homeDir ?? homedir());
  const sourceAbs = resolve(options.source);
  const workdirAbs = resolve(options.workdir);
  const reportJsonAbs = resolve(options.reportJson ?? join(workdirAbs, 'report', 'rehearsal-v67.json'));
  const reportMdAbs = resolve(options.reportMd ?? join(workdirAbs, 'report', 'rehearsal-v67.md'));

  const sourceCanon = finalPath(sourceAbs);
  const workdirCanon = finalPath(workdirAbs);
  const sourceDirCanon = finalPath(dirname(sourceAbs));
  const reportJsonCanon = finalPath(reportJsonAbs);
  const reportMdCanon = finalPath(reportMdAbs);

  // Forbidden production / host roots: default `~/.tycho`, `TYCHO_DATA`, and `TYCHO_PREFIX`.
  const forbiddenRoots: { label: string; canon: string }[] = [
    { label: '默认生产根目录 (~/.tycho)', canon: finalPath(join(home, '.tycho')) },
  ];
  if (env.TYCHO_DATA?.trim()) {
    forbiddenRoots.push({ label: 'TYCHO_DATA 数据目录', canon: finalPath(resolve(env.TYCHO_DATA)) });
  }
  if (env.TYCHO_PREFIX?.trim()) {
    forbiddenRoots.push({ label: 'TYCHO_PREFIX 程序目录', canon: finalPath(resolve(env.TYCHO_PREFIX)) });
  }

  const checkedTargets: { label: string; canon: string }[] = [
    { label: '--source/--copy', canon: sourceCanon },
    { label: '--workdir', canon: workdirCanon },
    { label: '--report-json', canon: reportJsonCanon },
    { label: '--report-md', canon: reportMdCanon },
  ];

  for (const target of checkedTargets) {
    for (const root of forbiddenRoots) {
      if (isWithinOrEqual(target.canon, root.canon)) {
        throw new RehearsalSafetyError(
          `拒绝操作生产或默认目录：${target.label} 落在 ${root.label} 之内。请先制作离线副本到独立隔离目录再演练`,
        );
      }
    }
  }

  // Verify source is an existing regular file (not a directory, not a live dataDir).
  const st = statSync(sourceAbs, { throwIfNoEntry: false });
  if (!st) {
    throw new RehearsalSafetyError(`找不到指定的账本副本文件：${basename(sourceAbs)}`);
  }
  if (!st.isFile()) {
    throw new RehearsalSafetyError('参数 --source/--copy 必须指向具体的独立 .db 副本文件，不能传目录');
  }
  for (const liveMarker of ['lock', 'service.json'] as const) {
    if (existsSync(join(dirname(sourceAbs), liveMarker))) {
      throw new RehearsalSafetyError(
        `拒绝直接读取疑似在线数据目录（发现 ${liveMarker}）：请先经离线备份或 SQLite 快照复制到独立位置`,
      );
    }
  }

  // Strictly forbid in-place operation or any path overlap between source and workdir.
  if (pathsOverlap(sourceDirCanon, workdirCanon) || isWithinOrEqual(sourceCanon, workdirCanon)) {
    throw new RehearsalSafetyError(
      '拒绝原地或重叠目录演练：--workdir 不能与 --source 所在目录相同或互为父子目录',
    );
  }
  if (reportJsonCanon === sourceCanon || reportMdCanon === sourceCanon) {
    throw new RehearsalSafetyError('拒绝将报告输出覆盖到输入副本文件');
  }

  // Workdir must either not exist yet or be completely empty so no existing ledger can be clobbered.
  if (existsSync(workdirAbs)) {
    const wdStat = statSync(workdirAbs);
    if (!wdStat.isDirectory()) {
      throw new RehearsalSafetyError('--workdir 已存在且不是目录');
    }
    const entries = readdirSync(workdirAbs);
    if (entries.length > 0) {
      throw new RehearsalSafetyError('--workdir 必须是不存在的目录或空目录，拒绝覆盖已有内容');
    }
  }

  return { sourceAbs, workdirAbs, reportJsonAbs, reportMdAbs };
}

// ---------------------------------------------------------------------------
// SQLite inspection & deterministic hashing helpers
// ---------------------------------------------------------------------------

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

interface ForeignKeyInfo {
  readonly table: string;
  readonly from: string;
  readonly to: string | null;
  readonly on_update: string;
  readonly on_delete: string;
  readonly match: string;
}

interface IndexInfo {
  readonly unique: number;
  readonly partial: number;
  readonly columns: readonly string[];
  readonly sql: string | null;
}

interface TriggerInfo {
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function ledgerBundleBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ['', ...SIDE_FILES] as const) {
    const st = statSync(dbPath + suffix, { throwIfNoEntry: false });
    if (st?.isFile()) total += st.size;
  }
  return total;
}

function directoryDiskBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    total += st.isDirectory() ? directoryDiskBytes(full) : st.size;
  }
  return total;
}

function copyDbWithSides(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  for (const suffix of ['', ...SIDE_FILES] as const) rmSync(dst + suffix, { force: true });
  copyFileSync(src, dst);
  for (const suffix of SIDE_FILES) {
    if (existsSync(src + suffix)) copyFileSync(src + suffix, dst + suffix);
  }
}

function checkpointStandalone(dbPath: string): void {
  const conn = new DatabaseSync(dbPath);
  try {
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    conn.close();
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function listTables(conn: DatabaseSync): string[] {
  return (conn.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as { name: string }[]).map((row) => row.name);
}

function listColumns(conn: DatabaseSync, table: string): ColumnInfo[] {
  return (conn.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all() as unknown as ColumnInfo[])
    .map((row) => ({
      name: row.name,
      type: row.type,
      notnull: row.notnull,
      dflt_value: row.dflt_value,
      pk: row.pk,
    }));
}

function listForeignKeys(conn: DatabaseSync, table: string): ForeignKeyInfo[] {
  return (conn.prepare(`SELECT "table", "from", "to", on_update, on_delete, "match" FROM pragma_foreign_key_list('${table}')`).all() as unknown as ForeignKeyInfo[])
    .map((row) => ({
      table: row.table,
      from: row.from,
      to: row.to,
      on_update: row.on_update,
      on_delete: row.on_delete,
      match: row.match,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function listIndexes(conn: DatabaseSync, table: string): IndexInfo[] {
  const entries = conn.prepare(`SELECT name, "unique", partial FROM pragma_index_list('${table}')`).all() as {
    name: string;
    unique: number;
    partial: number;
  }[];
  return entries
    .map((entry) => {
      const cols = (conn.prepare(`SELECT name FROM pragma_index_info('${entry.name}') ORDER BY seqno`).all() as { name: string | null }[])
        .map((c) => c.name ?? '');
      const row = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(entry.name) as { sql: string | null } | undefined;
      return {
        unique: entry.unique,
        partial: entry.partial,
        columns: cols,
        sql: row?.sql ? normalizeSql(row.sql) : null,
      };
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function listTriggers(conn: DatabaseSync): TriggerInfo[] {
  return (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as {
    name: string;
    tbl_name: string;
    sql: string;
  }[]).map((row) => ({
    name: row.name,
    tbl_name: row.tbl_name,
    sql: normalizeSql(row.sql),
  }));
}

function encodeSqliteValue(value: unknown): string {
  if (value === null || value === undefined) return 'N';
  if (typeof value === 'number') return `D:${Object.is(value, -0) ? '0' : String(value)}`;
  if (typeof value === 'bigint') return `I:${value.toString()}`;
  if (typeof value === 'string') return `S:${value.length}:${value}`;
  if (value instanceof Uint8Array) return `B:${value.byteLength}:${Buffer.from(value).toString('base64')}`;
  return `O:${JSON.stringify(value)}`;
}

function orderByClause(conn: DatabaseSync, table: string): string {
  const cols = listColumns(conn, table);
  const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => `"${c.name}"`);
  if (pkCols.length > 0) return pkCols.join(', ');
  return 'rowid';
}

function hashQueryRows(conn: DatabaseSync, sql: string, columns: readonly string[], params: readonly unknown[] = []): { count: number; sha256: string } {
  const hash = createHash('sha256');
  const rows = conn.prepare(sql).all(...(params as never[])) as Record<string, unknown>[];
  for (const row of rows) {
    for (const col of columns) {
      hash.update(col).update('=').update(encodeSqliteValue(row[col])).update('\0');
    }
    hash.update('\n');
  }
  return { count: rows.length, sha256: hash.digest('hex') };
}

function hashTableColumns(conn: DatabaseSync, table: string, columns: readonly string[], whereClause = '', params: readonly unknown[] = []): { count: number; sha256: string } {
  const quoted = columns.map((c) => `"${c}"`).join(', ');
  const order = orderByClause(conn, table);
  const where = whereClause ? ` WHERE ${whereClause}` : '';
  return hashQueryRows(conn, `SELECT ${quoted} FROM "${table}"${where} ORDER BY ${order}`, columns, params);
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Number(sorted[idx]!.toFixed(3));
}

function stubDb(conn: DatabaseSync) {
  return {
    all: <T>(sql: string, ...params: unknown[]): T[] => conn.prepare(sql).all(...(params as never[])) as T[],
  };
}

function measureUsageAndNarrowRead(conn: DatabaseSync, query: UsageQuery, samples: number): {
  usageJson: string;
  usageP50: number;
  usageP95: number;
  narrowP50: number;
} {
  const db = stubDb(conn);
  // Warm up once before timing.
  const firstReport = usageReport(db, query);
  const usageJson = JSON.stringify(firstReport);
  conn.prepare('SELECT id, task_id, state, role_id, role_name, tier, executor, started_at, ended_at FROM run ORDER BY created_at DESC LIMIT 500').all();

  const usageTimes: number[] = [];
  const narrowTimes: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    const t0 = performance.now();
    usageReport(db, query);
    usageTimes.push(performance.now() - t0);

    const t1 = performance.now();
    conn.prepare('SELECT id, task_id, state, role_id, role_name, tier, executor, started_at, ended_at FROM run ORDER BY created_at DESC LIMIT 500').all();
    narrowTimes.push(performance.now() - t1);
  }
  return {
    usageJson,
    usageP50: percentile(usageTimes, 0.5),
    usageP95: percentile(usageTimes, 0.95),
    narrowP50: percentile(narrowTimes, 0.5),
  };
}

interface StartupSummary {
  readonly projects: number;
  readonly leads: number;
  readonly tasksByState: Record<string, number>;
  readonly activeRuns: number;
  readonly totalRuns: number;
  readonly openApprovals: number;
  readonly machines: number;
  readonly accounts: number;
  readonly machineLogins: number;
  readonly openMessages: number;
  readonly pendingOutbox: number;
  readonly openLegacyPushes: number;
  readonly wikiVaults: number;
  readonly wikiPages: number;
  readonly wikiCommits: number;
}

function collectStartupSummary(conn: DatabaseSync): StartupSummary {
  const count = (sql: string): number => (conn.prepare(sql).get() as { n: number }).n;
  const tasksByState: Record<string, number> = {};
  for (const row of conn.prepare('SELECT state, count(*) AS n FROM task GROUP BY state ORDER BY state').all() as { state: string; n: number }[]) {
    tasksByState[row.state] = row.n;
  }
  const pushHasRouteStatus = listColumns(conn, 'push').some((c) => c.name === 'route_status');
  const openLegacyPushes = pushHasRouteStatus
    ? count("SELECT count(*) AS n FROM push WHERE state != 'closed' AND route_status IS NULL")
    : count("SELECT count(*) AS n FROM push WHERE state != 'closed'");
  return {
    projects: count('SELECT count(*) AS n FROM project'),
    leads: count('SELECT count(*) AS n FROM project_lead'),
    tasksByState,
    activeRuns: count("SELECT count(*) AS n FROM run WHERE state != 'ended'"),
    totalRuns: count('SELECT count(*) AS n FROM run'),
    openApprovals: count("SELECT count(*) AS n FROM approval WHERE state = 'open'"),
    machines: count('SELECT count(*) AS n FROM machine'),
    accounts: count('SELECT count(*) AS n FROM account'),
    machineLogins: count('SELECT count(*) AS n FROM machine_login'),
    openMessages: count("SELECT count(*) AS n FROM message WHERE state IN ('received', 'processing')"),
    pendingOutbox: count("SELECT count(*) AS n FROM outbox WHERE state = 'pending'"),
    openLegacyPushes,
    wikiVaults: count('SELECT count(*) AS n FROM wiki_vault'),
    wikiPages: count('SELECT count(*) AS n FROM wiki_page'),
    wikiCommits: count('SELECT count(*) AS n FROM wiki_commit'),
  };
}

function gitRun(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...GIT_PROBE_AUTHOR, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

// ---------------------------------------------------------------------------
// Core 14-point rehearsal runner
// ---------------------------------------------------------------------------

export async function rehearseLedgerV67(options: RehearsalOptions): Promise<{
  report: RehearsalReport;
  reportJsonPath: string;
  reportMdPath: string;
}> {
  const { sourceAbs, workdirAbs, reportJsonAbs, reportMdAbs } = validateRehearsalPaths(options);
  const samples = Math.max(3, Math.min(200, Math.trunc(options.samples ?? 15)));
  const label = options.label?.trim() || 'unspecified';

  const sideFilesPresent = SIDE_FILES.filter((suffix) => existsSync(sourceAbs + suffix));
  const sourceShaBefore = sha256File(sourceAbs);
  const sourceBytes = ledgerBundleBytes(sourceAbs);

  mkdirSync(workdirAbs, { recursive: true });
  const upgradeDir = join(workdirAbs, 'upgrade');
  const probesDir = join(workdirAbs, 'probes');
  const freshDir = join(workdirAbs, 'fresh-v67');
  mkdirSync(upgradeDir, { recursive: true });
  mkdirSync(probesDir, { recursive: true });
  mkdirSync(freshDir, { recursive: true });

  // Prepare a clean standalone v66 working copy inside `<workdir>/upgrade/ledger.db` (and a clean
  // immutable baseline copy `<workdir>/probes/baseline-v66.db` for independent probes).
  const upgradedPath = join(upgradeDir, 'ledger.db');
  const baselineV66Path = join(probesDir, 'baseline-v66.db');
  copyDbWithSides(sourceAbs, baselineV66Path);
  checkpointStandalone(baselineV66Path);

  const preSettings = verifySnapshot(baselineV66Path);
  const preSchemaVersion = Number(preSettings.get('schema_version') ?? 'NaN');
  if (preSchemaVersion !== V66_SCHEMA_VERSION) {
    throw new RehearsalSafetyError(
      `输入副本 schema_version 为 ${String(preSettings.get('schema_version'))}，本演练脚本仅接受 v66 账本副本`,
    );
  }
  const hasProjectHomeKeys = [...preSettings.keys()].some((k) => k.startsWith(PROJECT_HOME_KEY_PREFIX));
  const stagingDbOpts = hasProjectHomeKeys ? { sealRestore: true as const } : {};

  copyFileSync(baselineV66Path, upgradedPath);

  // ---- Baseline v66 capture (read-only on baselineV66Path) ----
  const usageWindow: UsageQuery = {
    from: '1970-01-01T00:00:00.000Z',
    to: '2100-01-01T00:00:00.000Z',
    tzOffsetMinutes: 0,
  };

  const v66RowCounts: Record<string, number> = {};
  const v66ColumnMap = new Map<string, string[]>();
  const v66TableHashes = new Map<string, { count: number; sha256: string }>();
  let v66SettingNonVersionHash = { count: 0, sha256: '' };
  let v66ApprovalNonRetiredHash = { count: 0, sha256: '' };
  let v66ApprovalRetiredStaticHash = { count: 0, sha256: '' };
  let expectedRetiredApprovalIds: string[] = [];
  let maxPreChangeSeq = 0;
  let preIntegrityOk = false;
  let preFkCount = -1;
  let preSnapshotsHash = { count: 0, sha256: '' };
  let preReceiptsHash = { count: 0, sha256: '' };
  let preArtifactsHash = { count: 0, sha256: '' };
  let preReportsHash = { count: 0, sha256: '' };
  let preFilesHash = { count: 0, sha256: '' };
  let preSkillsHash = { count: 0, sha256: '' };
  let preProjectAskHash = { count: 0, sha256: '' };
  let preActiveRunsHash = { count: 0, sha256: '' };
  let preUsageMetrics = { usageJson: '', usageP50: 0, usageP95: 0, narrowP50: 0 };
  let preStartup!: StartupSummary;
  let v66Tables: string[] = [];

  {
    using preConn = new DatabaseSync(baselineV66Path, { readOnly: true });
    v66Tables = listTables(preConn);
    preIntegrityOk = (preConn.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[])
      .every((r) => r.integrity_check === 'ok');
    preFkCount = preConn.prepare('PRAGMA foreign_key_check').all().length;

    for (const table of v66Tables) {
      const cols = listColumns(preConn, table).map((c) => c.name);
      v66ColumnMap.set(table, cols);
      v66RowCounts[table] = (preConn.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
      v66TableHashes.set(table, hashTableColumns(preConn, table, cols));
    }

    const settingCols = v66ColumnMap.get('setting')!;
    v66SettingNonVersionHash = hashTableColumns(preConn, 'setting', settingCols, "key != 'schema_version'");

    const approvalCols = v66ColumnMap.get('approval')!;
    const approvalStaticCols = approvalCols.filter((c) => c !== 'state' && c !== 'decided_at');
    expectedRetiredApprovalIds = (preConn.prepare(
      `SELECT id FROM approval WHERE ${RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE} ORDER BY id`,
    ).all() as { id: string }[]).map((r) => r.id);
    v66ApprovalNonRetiredHash = hashTableColumns(
      preConn,
      'approval',
      approvalCols,
      `NOT (${RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE})`,
    );
    v66ApprovalRetiredStaticHash = hashTableColumns(
      preConn,
      'approval',
      approvalStaticCols,
      RETIRED_PROJECT_MESSAGE_APPROVAL_WHERE,
    );
    maxPreChangeSeq = (preConn.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM change').get() as { m: number }).m;

    preSnapshotsHash = hashTableColumns(preConn, 'run', ['id', 'role_id', 'role_name', 'tier', 'executor', 'snapshot_json']);
    preReceiptsHash = hashTableColumns(preConn, 'run', ['id', 'receipt_json']);
    preArtifactsHash = hashTableColumns(preConn, 'run', ['id', 'artifacts_json']);
    preReportsHash = hashTableColumns(preConn, 'change', ['seq', 'id', 'run_id', 'detail_json'], "action = 'run.report'");
    preFilesHash = hashTableColumns(preConn, 'project_file', v66ColumnMap.get('project_file')!);
    preSkillsHash = hashTableColumns(preConn, 'task', ['id', 'skills_json'], 'skills_json IS NOT NULL');
    preProjectAskHash = hashTableColumns(preConn, 'message', v66ColumnMap.get('message')!, "channel = 'project_ask'");
    preActiveRunsHash = hashTableColumns(preConn, 'run', ['id', 'task_id', 'task_revision', 'marker', 'state'], "state != 'ended'");
    preUsageMetrics = measureUsageAndNarrowRead(preConn, usageWindow, samples);
    preStartup = collectStartupSummary(preConn);
  }

  // ---- Execute the real v66 → current upgrade in `<workdir>/upgrade/ledger.db` ----
  const tUpgradeStart = performance.now();
  const upgradedDb = new Db(upgradedPath, false, {}, { log: () => {}, ...stagingDbOpts });
  const totalUpgradeMs = Number((performance.now() - tUpgradeStart).toFixed(3));
  const peakDiskBytes = directoryDiskBytes(upgradeDir);
  const upgradedLiveBytes = ledgerBundleBytes(upgradedPath);
  upgradedDb.close();
  checkpointStandalone(upgradedPath);

  const beforeV67CopyPath = join(upgradeDir, 'ledger.before-v67.db');
  const backupCopyBytes = statSync(beforeV67CopyPath, { throwIfNoEntry: false })?.size ?? 0;
  const checkpointedUpgradedBytes = ledgerBundleBytes(upgradedPath);
  const peakDiskMultiplier = sourceBytes > 0 ? Number((peakDiskBytes / sourceBytes).toFixed(2)) : 0;

  // Measure pure SQLite `BEGIN IMMEDIATE` migration lock duration on a separate clean clone.
  const lockClonePath = join(probesDir, 'lock-timing.db');
  copyFileSync(baselineV66Path, lockClonePath);
  let migrationTxLockMs = 0;
  {
    const lockConn = new DatabaseSync(lockClonePath);
    try {
      lockConn.exec('PRAGMA journal_mode = WAL');
      lockConn.exec('PRAGMA synchronous = FULL');
      const tLock0 = performance.now();
      applyV67Migration(lockConn, PROBE_AT);
      migrationTxLockMs = Number((performance.now() - tLock0).toFixed(3));
    } finally {
      lockConn.close();
    }
  }

  // Build a fresh current ledger for 100% isomorphism comparison.
  const freshV67Path = join(freshDir, 'ledger.db');
  {
    const freshDb = new Db(freshV67Path, false, {}, { log: () => {} });
    freshDb.close();
  }

  const checks: RehearsalCheckResult[] = [];
  const v67RowCounts: Record<string, number> = {};
  let v67Tables: string[] = [];
  let postUsageMetrics = { usageJson: '', usageP50: 0, usageP95: 0, narrowP50: 0 };

  using upConn = new DatabaseSync(upgradedPath, { readOnly: true });
  using freshConn = new DatabaseSync(freshV67Path, { readOnly: true });

  // ---- Check 1: Scale inventory ----
  {
    const errors: string[] = [];
    v67Tables = listTables(upConn);
    for (const table of v67Tables) {
      v67RowCounts[table] = (upConn.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
    }
    for (const table of v66Tables) {
      const before = v66RowCounts[table] ?? 0;
      const after = v67RowCounts[table] ?? 0;
      const expectedDelta = table === 'change' ? expectedRetiredApprovalIds.length : 0;
      if (after - before !== expectedDelta) {
        errors.push(`表 ${table} 行数变化异常：before=${before}, after=${after}, expectedDelta=${expectedDelta}`);
      }
    }
    for (const newTable of V67_NEW_TABLES) {
      const count = v67RowCounts[newTable] ?? -1;
      if (count !== 0) errors.push(`新增表 ${newTable} 初始行数应为 0，实际 ${count}`);
    }
    const totalBefore = Object.values(v66RowCounts).reduce((a, b) => a + b, 0);
    const totalAfter = Object.values(v67RowCounts).reduce((a, b) => a + b, 0);
    checks.push({
      id: 1,
      key: 'scale_inventory',
      title: '规模对账',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `v66 ${v66Tables.length} 表（${totalBefore} 行）→ v${SCHEMA_VERSION} ${v67Tables.length} 表（${totalAfter} 行），关闭旧确认卡 ${expectedRetiredApprovalIds.length} 张`
        : errors.join('；'),
      metrics: {
        v66_tables: v66Tables.length,
        v67_tables: v67Tables.length,
        total_rows_before: totalBefore,
        total_rows_after: totalAfter,
        retired_approvals_closed: expectedRetiredApprovalIds.length,
      },
      errors,
    });
  }

  // ---- Check 2: 100% Schema isomorphism with fresh v67 ----
  {
    const errors: string[] = [];
    const schemaVer = (upConn.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string } | undefined)?.value_json;
    const userVer = (upConn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (schemaVer !== String(SCHEMA_VERSION)) errors.push(`setting.schema_version=${String(schemaVer)} != ${SCHEMA_VERSION}`);
    if (userVer !== 0) errors.push(`PRAGMA user_version=${userVer} != 0`);

    const freshTables = listTables(freshConn);
    if (JSON.stringify(v67Tables) !== JSON.stringify(freshTables)) {
      errors.push(`升级后表清单与全新 v${SCHEMA_VERSION} 账本不一致`);
    }
    for (const kept of PRESERVED_CORE_TABLES) {
      if (!v67Tables.includes(kept)) errors.push(`缺少保留核心表 ${kept}`);
    }
    for (const forbidden of FORBIDDEN_V67_TABLES) {
      if (v67Tables.includes(forbidden)) errors.push(`出现了禁止表 ${forbidden}`);
    }

    let comparedColumns = 0;
    let comparedIndexes = 0;
    let comparedFks = 0;
    for (const table of freshTables) {
      const upCols = listColumns(upConn, table);
      const frCols = listColumns(freshConn, table);
      comparedColumns += frCols.length;
      if (JSON.stringify(upCols) !== JSON.stringify(frCols)) {
        errors.push(`表 ${table} 列定义/默认值/顺序与全新 v${SCHEMA_VERSION} 不一致`);
      }
      if (upCols.some((c) => c.name === 'execution_mode')) {
        errors.push(`表 ${table} 出现禁止列 execution_mode`);
      }
      const upFks = listForeignKeys(upConn, table);
      const frFks = listForeignKeys(freshConn, table);
      comparedFks += frFks.length;
      if (JSON.stringify(upFks) !== JSON.stringify(frFks)) {
        errors.push(`表 ${table} 外键约束与全新 v${SCHEMA_VERSION} 不一致`);
      }
      const upIdx = listIndexes(upConn, table);
      const frIdx = listIndexes(freshConn, table);
      comparedIndexes += frIdx.length;
      if (JSON.stringify(upIdx) !== JSON.stringify(frIdx)) {
        errors.push(`表 ${table} 索引/部分唯一索引与全新 v${SCHEMA_VERSION} 不一致`);
      }
    }
    const upTriggers = listTriggers(upConn);
    const frTriggers = listTriggers(freshConn);
    if (JSON.stringify(upTriggers) !== JSON.stringify(frTriggers)) {
      errors.push(`触发器定义与全新 v${SCHEMA_VERSION} 不一致`);
    }

    const runCols = listColumns(upConn, 'run');
    if (runCols.at(-1)?.name !== 'snapshot_json') {
      errors.push(`run 最后一列应为 snapshot_json，实际为 ${runCols.at(-1)?.name ?? 'none'}`);
    }
    if (!listColumns(upConn, 'task').some((c) => c.name === 'skills_json')) {
      errors.push('task.skills_json 缺失');
    }
    const runIdx = listIndexes(upConn, 'run');
    if (!runIdx.some((i) => i.unique === 1 && i.partial === 1 && i.sql?.includes('run_one_active'))) {
      errors.push('缺少 run_one_active 部分唯一索引');
    }
    const pushIdx = listIndexes(upConn, 'push');
    if (!pushIdx.some((i) => i.unique === 1 && i.partial === 1 && i.sql?.includes('idx_push_breaker_interrupt_once'))) {
      errors.push('缺少 idx_push_breaker_interrupt_once 部分唯一索引');
    }

    checks.push({
      id: 2,
      key: 'schema_isomorphism',
      title: `与新建 v${SCHEMA_VERSION} 同形（schema_version=${SCHEMA_VERSION}, user_version=0）`,
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `全部 ${freshTables.length} 张表、${comparedColumns} 列、${comparedFks} 外键、${comparedIndexes} 索引及 ${frTriggers.length} 触发器 100% 同形`
        : errors.join('；'),
      metrics: {
        schema_version: schemaVer,
        user_version: userVer,
        tables_compared: freshTables.length,
        columns_compared: comparedColumns,
        foreign_keys_compared: comparedFks,
        indexes_compared: comparedIndexes,
        triggers_compared: frTriggers.length,
      },
      errors,
    });
  }

  // ---- Check 3: Ordered PK SHA-256 fidelity + integrity_check + foreign_key_check ----
  {
    const errors: string[] = [];
    const postIntegrity = (upConn.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check);
    const postFk = upConn.prepare('PRAGMA foreign_key_check').all();
    if (!preIntegrityOk) errors.push('升级前 v66 副本 integrity_check 异常');
    if (preFkCount !== 0) errors.push(`升级前 v66 副本存在 ${preFkCount} 条外键异常`);
    if (postIntegrity.length !== 1 || postIntegrity[0] !== 'ok') errors.push(`升级后 integrity_check 异常：${postIntegrity.join(', ')}`);
    if (postFk.length !== 0) errors.push(`升级后存在 ${postFk.length} 条外键异常`);

    let verbatimTables = 0;
    for (const table of v66Tables) {
      const cols = v66ColumnMap.get(table)!;
      if (table === 'setting') {
        const postNonVer = hashTableColumns(upConn, 'setting', cols, "key != 'schema_version'");
        if (postNonVer.sha256 !== v66SettingNonVersionHash.sha256 || postNonVer.count !== v66SettingNonVersionHash.count) {
          errors.push('setting 表除 schema_version 外的存量行发生意外变更');
        }
        continue;
      }
      if (table === 'approval') {
        const retiredIdSet = new Set(expectedRetiredApprovalIds);
        const placeholders = expectedRetiredApprovalIds.map(() => '?').join(', ');
        const nonRetiredWhere = expectedRetiredApprovalIds.length > 0 ? `id NOT IN (${placeholders})` : '1 = 1';
        const postNonRetired = hashTableColumns(upConn, 'approval', cols, nonRetiredWhere, expectedRetiredApprovalIds);
        if (postNonRetired.sha256 !== v66ApprovalNonRetiredHash.sha256 || postNonRetired.count !== v66ApprovalNonRetiredHash.count) {
          errors.push('approval 表非退役存量行 SHA-256 不一致');
        }
        if (expectedRetiredApprovalIds.length > 0) {
          const staticCols = cols.filter((c) => c !== 'state' && c !== 'decided_at');
          const postRetiredStatic = hashTableColumns(upConn, 'approval', staticCols, `id IN (${placeholders})`, expectedRetiredApprovalIds);
          if (postRetiredStatic.sha256 !== v66ApprovalRetiredStaticHash.sha256) {
            errors.push('approval 退役卡片的非状态列发生意外修改');
          }
          const closedStates = upConn.prepare(`SELECT id, state, decided_at FROM approval WHERE id IN (${placeholders})`).all(...expectedRetiredApprovalIds) as {
            id: string;
            state: string;
            decided_at: string | null;
          }[];
          for (const row of closedStates) {
            if (!retiredIdSet.has(row.id) || row.state !== 'closed' || !row.decided_at) {
              errors.push(`退役确认卡 ${row.id} 关闭状态异常`);
            }
          }
        }
        continue;
      }
      if (table === 'change') {
        const postPreChange = hashTableColumns(upConn, 'change', cols, 'seq <= ?', [maxPreChangeSeq]);
        const preAllChange = v66TableHashes.get('change')!;
        if (postPreChange.sha256 !== preAllChange.sha256 || postPreChange.count !== preAllChange.count) {
          errors.push('change 表既有历史审计行 SHA-256 不一致');
        }
        const addedChanges = upConn.prepare('SELECT actor, action, detail_json FROM change WHERE seq > ? ORDER BY seq').all(maxPreChangeSeq) as {
          actor: string;
          action: string;
          detail_json: string | null;
        }[];
        if (addedChanges.length !== expectedRetiredApprovalIds.length) {
          errors.push(`change 新增审计行数 ${addedChanges.length} != 退役确认卡数 ${expectedRetiredApprovalIds.length}`);
        }
        for (const row of addedChanges) {
          const detail = row.detail_json ? JSON.parse(row.detail_json) as { reason?: string; approval_id?: string } : {};
          if (row.actor !== 'service' || row.action !== 'approval.close' || detail.reason !== 'retired_project_message') {
            errors.push(`迁移新增 change 行不符合 approval.close 规范：${row.action}`);
          }
        }
        continue;
      }

      const postHash = hashTableColumns(upConn, table, cols);
      const preHash = v66TableHashes.get(table)!;
      if (postHash.sha256 !== preHash.sha256 || postHash.count !== preHash.count) {
        errors.push(`表 ${table} 存量列按主键有序 SHA-256 不一致`);
      } else {
        verbatimTables += 1;
      }
    }

    checks.push({
      id: 3,
      key: 'column_hash_fidelity',
      title: '旧列按主键有序 SHA-256 保真 + integrity_check + foreign_key_check',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `${verbatimTables} 张表存量列 SHA-256 100% 逐字节一致，setting/approval/change 仅含预期迁移增量，integrity_check=ok，foreign_key_check=0`
        : errors.join('；'),
      metrics: {
        verbatim_tables_matched: verbatimTables,
        expected_delta_tables: ['setting', 'approval', 'change'],
        integrity_check: postIntegrity[0] ?? 'unknown',
        foreign_key_check_errors: postFk.length,
      },
      errors,
    });
  }

  // ---- Check 4: Existing snapshots, receipts, reports & files fidelity ----
  {
    const errors: string[] = [];
    const postSnapshots = hashTableColumns(upConn, 'run', ['id', 'role_id', 'role_name', 'tier', 'executor', 'snapshot_json']);
    const postReceipts = hashTableColumns(upConn, 'run', ['id', 'receipt_json']);
    const postArtifacts = hashTableColumns(upConn, 'run', ['id', 'artifacts_json']);
    const postReports = hashTableColumns(upConn, 'change', ['seq', 'id', 'run_id', 'detail_json'], "action = 'run.report'");
    const postFiles = hashTableColumns(upConn, 'project_file', v66ColumnMap.get('project_file')!);

    if (postSnapshots.sha256 !== preSnapshotsHash.sha256) errors.push('run.snapshot_json / 窄列哈希漂移');
    if (postReceipts.sha256 !== preReceiptsHash.sha256) errors.push('run.receipt_json 哈希漂移');
    if (postArtifacts.sha256 !== preArtifactsHash.sha256) errors.push('run.artifacts_json 哈希漂移');
    if (postReports.sha256 !== preReportsHash.sha256) errors.push('run.report 审计报告哈希漂移');
    if (postFiles.sha256 !== preFilesHash.sha256) errors.push('project_file 元数据哈希漂移');

    checks.push({
      id: 4,
      key: 'snapshots_receipts_reports_files',
      title: '存量快照 / 回执 / 报告 / 文件一致',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `runs=${postSnapshots.count}、reports=${postReports.count}、project_files=${postFiles.count} 全部 SHA-256 精确一致`
        : errors.join('；'),
      metrics: {
        runs_verified: postSnapshots.count,
        reports_verified: postReports.count,
        project_files_verified: postFiles.count,
        snapshots_sha256_prefix: postSnapshots.sha256.slice(0, 16),
      },
      errors,
    });
  }

  // ---- Check 5: Historical compatibility ----
  {
    const errors: string[] = [];
    const postSkills = hashTableColumns(upConn, 'task', ['id', 'skills_json'], 'skills_json IS NOT NULL');
    const postProjectAsk = hashTableColumns(upConn, 'message', v66ColumnMap.get('message')!, "channel = 'project_ask'");
    postUsageMetrics = measureUsageAndNarrowRead(upConn, usageWindow, samples);

    if (postSkills.sha256 !== preSkillsHash.sha256) errors.push('task.skills_json 存量原文发生改变');
    if (postProjectAsk.sha256 !== preProjectAskHash.sha256) errors.push('历史问询回放消息发生改变');
    if (postUsageMetrics.usageJson !== preUsageMetrics.usageJson) errors.push('usageReport 口径与 v66 存在差异');

    // Legacy pushes keep `route_status IS NULL` and stay invisible to routed notification store.
    const routedPushCount = (upConn.prepare('SELECT count(*) AS n FROM push WHERE route_status IS NOT NULL').get() as { n: number }).n;
    if (routedPushCount !== 0) errors.push(`迁移后不应有自动写出的 route_status 非空 push 行（实际 ${routedPushCount}）`);
    const outboxDelta = (v67RowCounts.outbox ?? 0) - (v66RowCounts.outbox ?? 0);
    const pushDelta = (v67RowCounts.push ?? 0) - (v66RowCounts.push ?? 0);
    const msgDelta = (v67RowCounts.message ?? 0) - (v66RowCounts.message ?? 0);
    if (outboxDelta !== 0 || pushDelta !== 0 || msgDelta !== 0) {
      errors.push(`迁移产生了意外外投行：outbox=${outboxDelta}, push=${pushDelta}, message=${msgDelta}`);
    }

    // Reopen on a scratch clone to prove startup sweep is retired (zero extra `approval.close` rows).
    const rescanClone = join(probesDir, 'rescan-check.db');
    copyFileSync(upgradedPath, rescanClone);
    {
      const beforeCloseCount = (upConn.prepare("SELECT count(*) AS n FROM change WHERE action = 'approval.close'").get() as { n: number }).n;
      const reopened = openLedger(rescanClone, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
      reopened.close();
      using checkConn = new DatabaseSync(rescanClone, { readOnly: true });
      const afterCloseCount = (checkConn.prepare("SELECT count(*) AS n FROM change WHERE action = 'approval.close'").get() as { n: number }).n;
      if (afterCloseCount !== beforeCloseCount) {
        errors.push(`二次打开 v${SCHEMA_VERSION} 账本触发了重复旧卡关闭：before=${beforeCloseCount}, after=${afterCloseCount}`);
      }
      const ntfStore = createLedgerNotificationStore(checkConn);
      if (ntfStore.listNotifications().length !== 0) {
        errors.push('存量 v66 push 误入 v67 逻辑通知列表');
      }
    }

    checks.push({
      id: 5,
      key: 'historical_compatibility',
      title: '历史兼容（技能原文 / 角色报表 / 问询回放 / 旧卡仅关闭一次零外投）',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `skills_json=${postSkills.count}、历史回放=${postProjectAsk.count}、usageReport 100% 一致、旧卡一次关闭零外投且重启不再扫描`
        : errors.join('；'),
      metrics: {
        non_null_skills_rows: postSkills.count,
        historical_playback_messages: postProjectAsk.count,
        usage_report_exact_match: postUsageMetrics.usageJson === preUsageMetrics.usageJson,
        retired_cards_closed: expectedRetiredApprovalIds.length,
        outbound_delta: { outbox: outboxDelta, push: pushDelta, message: msgDelta },
      },
      errors,
    });
  }

  // ---- Check 6: Startup diff vs v66 ----
  {
    const errors: string[] = [];
    const postStartup = collectStartupSummary(upConn);
    const diffs: Record<string, { before: unknown; after: unknown }> = {};

    const keys: (keyof StartupSummary)[] = [
      'projects', 'leads', 'activeRuns', 'totalRuns', 'openApprovals',
      'machines', 'accounts', 'machineLogins', 'openMessages', 'pendingOutbox',
      'openLegacyPushes', 'wikiVaults', 'wikiPages', 'wikiCommits',
    ];
    for (const key of keys) {
      const beforeVal = preStartup[key];
      const afterVal = postStartup[key];
      if (key === 'openApprovals') {
        if ((beforeVal as number) - (afterVal as number) !== expectedRetiredApprovalIds.length) {
          errors.push(`openApprovals 差值异常：before=${beforeVal}, after=${afterVal}, retired=${expectedRetiredApprovalIds.length}`);
        }
        if (beforeVal !== afterVal) diffs[key] = { before: beforeVal, after: afterVal };
      } else if (beforeVal !== afterVal) {
        errors.push(`启动摘要指标 ${key} 发生漂移：before=${beforeVal}, after=${afterVal}`);
        diffs[key] = { before: beforeVal, after: afterVal };
      }
    }
    if (JSON.stringify(preStartup.tasksByState) !== JSON.stringify(postStartup.tasksByState)) {
      errors.push('tasksByState 分布与 v66 不一致');
      diffs.tasksByState = { before: preStartup.tasksByState, after: postStartup.tasksByState };
    }

    checks.push({
      id: 6,
      key: 'startup_diff_vs_v66',
      title: '启动差分对齐 v66',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `启动期核心计数与 v66 完全对齐（仅 openApprovals 按退役卡片减少 ${expectedRetiredApprovalIds.length}）`
        : errors.join('；'),
      metrics: {
        before: preStartup,
        after: postStartup,
        expected_diffs: diffs,
      },
      errors,
    });
  }

  // ---- Check 7: Active run continuity & `run_one_active` enforcement ----
  {
    const errors: string[] = [];
    const postActiveRuns = hashTableColumns(upConn, 'run', ['id', 'task_id', 'task_revision', 'marker', 'state'], "state != 'ended'");
    if (postActiveRuns.sha256 !== preActiveRunsHash.sha256 || postActiveRuns.count !== preActiveRunsHash.count) {
      errors.push('升级前后活跃 Run 的 id/task_id/revision/marker/state 发生改变');
    }

    const contClone = join(probesDir, 'continuity-probe.db');
    copyFileSync(upgradedPath, contClone);
    let oneActiveBlocked = false;
    {
      const conn = new DatabaseSync(contClone);
      try {
        conn.exec('PRAGMA foreign_keys = ON');
        conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('rehearse-p-cont', PROBE_AT, 'RehearseCont');
        conn.prepare(
          `INSERT INTO task (id, created_at, project_id, title, goal, state, created_by)
           VALUES ('rehearse-t-cont', ?, 'rehearse-p-cont', 'Cont', 'Goal', 'running', 'rehearsal')`,
        ).run(PROBE_AT);
        conn.prepare(
          `INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, snapshot_json)
           VALUES ('rehearse-r-1', ?, 'rehearse-t-cont', 1, 'h-rehearse', 'running', 'tycho-run:1', '{}')`,
        ).run(PROBE_AT);
        try {
          conn.prepare(
            `INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, snapshot_json)
             VALUES ('rehearse-r-2', ?, 'rehearse-t-cont', 1, 'h-rehearse', 'launching', 'tycho-run:2', '{}')`,
          ).run(PROBE_AT);
        } catch (err) {
          if (/UNIQUE constraint failed: run\.task_id/i.test((err as Error).message)) {
            oneActiveBlocked = true;
          }
        }
      } finally {
        conn.close();
      }
    }
    if (!oneActiveBlocked) errors.push('run_one_active 部分唯一索引未能阻断同一任务的第二个活跃 Run');

    checks.push({
      id: 7,
      key: 'active_run_continuity_guard',
      title: '热升级运行中旧包长任务连续性与 run_one_active 核验',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? `副本活跃 Run（${postActiveRuns.count} 条）身份与修订原样保真，run_one_active 实测拦截并发活跃轮次（真实跨重启进程连续性另由 tests/upgrade-live-worker.test.ts 覆盖）`
        : errors.join('；'),
      metrics: {
        active_runs_in_copy: postActiveRuns.count,
        run_one_active_enforced: oneActiveBlocked,
        live_process_suite: 'tests/upgrade-live-worker.test.ts',
      },
      errors,
    });
  }

  // ---- Check 8: Mixed v7 bidirectional compatibility ----
  {
    const errors: string[] = [];
    if (NODE_PROTOCOL !== 7) errors.push(`NODE_PROTOCOL 应为 7，实际 ${NODE_PROTOCOL}`);
    const nonNullTrust = (upConn.prepare('SELECT count(*) AS n FROM machine WHERE external_isolation_trust_json IS NOT NULL').get() as { n: number }).n;
    if (nonNullTrust !== 0) errors.push(`升级后存量机器 external_isolation_trust_json 应全为 NULL，实际非空 ${nonNullTrust}`);

    for (const exec of ['claude', 'codex', 'gemini', 'dsh'] as const) {
      if (executorIsolationCapability(exec)?.supported !== false) {
        errors.push(`内置执行器 ${exec} 应诚实声明 isolation.supported = false`);
      }
    }

    const legacyCaps = parseIsolationCapabilities({
      nodeId: 'rehearse-node-v7',
      supported: false,
      mechanisms: [],
      startupProbe: {
        bootId: 'boot-1',
        probedAt: PROBE_AT,
        passed: false,
        mechanism: 'none',
        checks: Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((k) => [k, false])),
      },
    });
    const untrusted = parseNodeTrustRecord({
      nodeId: 'rehearse-node-v7',
      trustedForExternalIsolation: false,
      allowedMechanisms: [],
      expectedBootId: 'boot-1',
      maxProbeAgeMs: 600_000,
    });
    const typedDecision = authorizeExecution(
      parseExecutionRequestSnapshot({
        origin: 'external',
        sessionOrigin: null,
        requestedCapabilities: ['read_query'],
        nativeReadonlyTools: false,
        hasTypedQueryFallback: true,
      }),
      legacyCaps,
      untrusted,
      () => PROBE_AT_MS,
    );
    if (typedDecision.decision !== 'host_typed_query_only') {
      errors.push(`外部普通只读分流异常：${typedDecision.decision}`);
    }
    const suspendDecision = authorizeExecution(
      parseExecutionRequestSnapshot({
        origin: 'external',
        sessionOrigin: null,
        requestedCapabilities: ['read_query', 'filesystem_read'],
        nativeReadonlyTools: true,
        hasTypedQueryFallback: false,
      }),
      legacyCaps,
      untrusted,
      () => PROBE_AT_MS,
    );
    if (suspendDecision.decision !== 'suspend_unisolated') {
      errors.push(`无隔离外部原生工具请求未挂起：${suspendDecision.decision}`);
    }

    const goodCaps = parseIsolationCapabilities({
      nodeId: 'rehearse-node-v7',
      supported: true,
      mechanisms: ['linux_namespace'],
      modelTransportEndpoint: 'https://model-transport.example.test/v1',
      isolatedTempDir: '/tmp/tycho-iso',
      filteredReadonlyMounts: true,
      emptyHome: true,
      envAllowlist: true,
      isolatedNetwork: true,
      inheritToChildren: true,
      separateModelTransport: true,
      noSharedNativeSession: true,
      noPlugins: true,
      noHostCredentials: true,
      startupProbe: {
        bootId: 'boot-2',
        probedAt: PROBE_AT,
        passed: true,
        mechanism: 'linux_namespace',
        checks: Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((k) => [k, true])),
      },
    });
    const strictTrust = parseNodeTrustRecord({
      nodeId: 'rehearse-node-v7',
      trustedForExternalIsolation: true,
      allowedMechanisms: ['linux_namespace'],
      expectedBootId: 'boot-1',
      maxProbeAgeMs: 300_000,
    });
    const nativeReq = parseExecutionRequestSnapshot({
      origin: 'external',
      sessionOrigin: null,
      requestedCapabilities: ['read_query', 'filesystem_read'],
      nativeReadonlyTools: true,
      hasTypedQueryFallback: false,
      launchRequest: {
        workdir: '/tmp/tycho-ro',
        mounts: [{ hostPath: '/tmp/tycho-ro', sandboxPath: '/tmp/tycho-ro' }],
        command: 'node',
        args: ['-v'],
        env: { PATH: '/usr/bin' },
      },
    });
    const bootMismatch = authorizeExecution(nativeReq, goodCaps, strictTrust, () => PROBE_AT_MS + 10_000);
    if (bootMismatch.decision !== 'suspend_unisolated' || !bootMismatch.reasons.includes('PROBE_BOOT_ID_MISMATCH')) {
      errors.push('换 boot 探测失配未被识别拒绝');
    }
    const staleProbe = authorizeExecution(
      nativeReq,
      { ...goodCaps, startupProbe: { ...goodCaps.startupProbe, bootId: 'boot-1' } },
      strictTrust,
      () => PROBE_AT_MS + 600_000,
    );
    if (staleProbe.decision !== 'suspend_unisolated' || !staleProbe.reasons.includes('PROBE_STALE')) {
      errors.push('过期隔离探测未被识别拒绝');
    }

    checks.push({
      id: 8,
      key: 'mixed_v7_compatibility',
      title: '混合 v7 双向兼容与换 boot/过期探测识别',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? 'NODE_PROTOCOL=7，存量机器 trust 为 NULL，未隔离外部请求走 typed/suspend_unisolated，换 boot 与过期探测均精确拒绝'
        : errors.join('；'),
      metrics: {
        node_protocol: NODE_PROTOCOL,
        existing_machines_with_trust: nonNullTrust,
        typed_fallback_decision: typedDecision.decision,
        unisolated_native_decision: suspendDecision.decision,
        boot_mismatch_rejected: bootMismatch.reasons.includes('PROBE_BOOT_ID_MISMATCH'),
        stale_probe_rejected: staleProbe.reasons.includes('PROBE_STALE'),
      },
      errors,
    });
  }

  // ---- Check 9: Disconnect / stale revision / late result guard ----
  {
    const errors: string[] = [];
    const lateClone = join(probesDir, 'late-result-probe.db');
    copyFileSync(upgradedPath, lateClone);
    const ledger = openLedger(lateClone, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
    try {
      const pId = ledger.createProject({ name: 'LateProbe', loginMode: 'all' }, REHEARSAL_ACTOR);
      const acct: Account = { id: 'rehearse-a1', name: 'rehearse-a1', executor: 'claude', tiers: { standard: { kind: 'content', text: '{}' } } };
      ledger.putAccount(acct, REHEARSAL_ACTOR, 'ref-rehearse-a1');
      ledger.joinMachine({
        id: 'rehearse-m1', host: 'rehearse-h1', nodeId: 'rehearse-n1', tokenHash: 'rehearse-th1',
        platform: 'linux', source: null, ephemeral: false,
      }, REHEARSAL_ACTOR);
      const mac = ledger.getMachine('rehearse-m1')!;
      const task = ledger.createTask({ projectId: pId, title: 'LateCheck', goal: 'v1' }, REHEARSAL_ACTOR);
      ledger.queueTask(task.id, REHEARSAL_ACTOR);
      const run = ledger.createRun(task.id, {
        login: acct,
        machine: mac,
        snapshot: prepareSnapshot(task, acct, ADAPTERS, { timeoutMs: 60_000 }),
        expectedRevision: 1,
      }, REHEARSAL_ACTOR);
      ledger.markRunRunning(run.id);
      ledger.settleRun(run.id, null, null, { kind: 'lost', reason: 'probe lost' });
      ledger.updateTask(task.id, { goal: 'v2' }, REHEARSAL_ACTOR);
      const late = ledger.settleRun(run.id, 0, { status: 'done', summary: 'stale', artifacts: [] });
      if (!late.late) errors.push('旧修订/已丢失轮次的迟到结算未被识别为 late');
      if (ledger.getTask(task.id).revision !== 2 || ledger.getTask(task.id).state === 'ready' || ledger.getTask(task.id).state === 'done') {
        errors.push('迟到结果污染了修订 2 的任务状态');
      }
    } finally {
      ledger.close();
    }

    checks.push({
      id: 9,
      key: 'disconnect_late_result_guard',
      title: '失联与迟到结果不误采纳',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? '在升级后的 v67 副本上验证：已丢失/旧修订 Run 迟到结算返回 late=true，不覆盖新修订状态'
        : errors.join('；'),
      metrics: { stale_late_rejected: errors.length === 0 },
      errors,
    });
  }

  // ---- Check 10: Causal acceptance & approval revision / override ----
  {
    const errors: string[] = [];
    const causalClone = join(probesDir, 'causal-approval-probe.db');
    copyFileSync(upgradedPath, causalClone);
    const db = new Db(causalClone, false, {}, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
    try {
      const evStore = createLedgerEventStore(db.sqlite, { clock: () => PROBE_AT_MS });
      const pId = 'rehearse-p-causal';
      const apId = 'rehearse-ap-causal';
      db.run('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)', pId, PROBE_AT, 'CausalProbe');
      db.run(
        `INSERT INTO approval (id, created_at, task_id, project_id, title, task_revision, questions_json, state)
         VALUES (?, ?, NULL, ?, 'ProbeCard', 1, '[{"question":"go?"}]', 'open')`,
        apId, PROBE_AT, pId,
      );
      const first = evStore.acceptEvent({
        eventId: 'rehearse-ev-1',
        recipientAgentId: `project:${pId}`,
        threadId: 'thread:probe',
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console:direct',
        externalId: 'rehearse-ext-1',
        payload: { ok: 1 },
        pauseEpochSnapshot: '0',
      }, () => PROBE_AT_MS);
      if (first.status !== 'accepted' || first.event.acceptedSeq !== 1) errors.push('首次受理序号不为 1');
      const dup = evStore.acceptEvent({
        eventId: 'rehearse-ev-1-dup',
        recipientAgentId: `project:${pId}`,
        threadId: 'thread:probe',
        kind: 'owner_message',
        origin: 'owner',
        sourceBinding: 'console:direct',
        externalId: 'rehearse-ext-1',
        payload: { ok: 1 },
        pauseEpochSnapshot: '0',
      }, () => PROBE_AT_MS);
      if (dup.status !== 'duplicate') errors.push('相同载荷重放未返回 duplicate');

      let conflictCaught = false;
      try {
        evStore.acceptEvent({
          eventId: 'rehearse-ev-1-conflict',
          recipientAgentId: `project:${pId}`,
          threadId: 'thread:probe',
          kind: 'owner_message',
          origin: 'owner',
          sourceBinding: 'console:direct',
          externalId: 'rehearse-ext-1',
          payload: { ok: 2 },
          pauseEpochSnapshot: '0',
        }, () => PROBE_AT_MS);
      } catch (err) {
        if (err instanceof PolicyError && err.code === 'EVENT_ID_CONFLICT') conflictCaught = true;
      }
      if (!conflictCaught) errors.push('同键异载荷未触发 EVENT_ID_CONFLICT');

      evStore.registerQuestion({ questionId: apId, revision: 1, threadOrigin: 'owner' }, { originEventId: first.event.eventId });
      const r1 = evStore.consumeQuestionAnswer(
        { questionId: apId, expectedRevision: 1, answerOrigin: 'owner' },
        () => PROBE_AT_MS,
        { answers: ['批准'], answeredBy: 'owner', answeredVia: 'console' },
      );
      evStore.registerQuestion({ questionId: apId, revision: 2, threadOrigin: 'owner' });
      const r2 = evStore.consumeQuestionAnswer(
        { questionId: apId, expectedRevision: 2, answerOrigin: 'owner' },
        () => PROBE_AT_MS + 1000,
        { answers: ['灰度'], answeredBy: 'owner', answeredVia: 'console' },
      );
      const proj = evStore.readQuestionProjection(apId);
      if (r1.revision !== 1 || r2.revision !== 2 || proj?.answerRevision !== 2 || proj.priorAnswersJson !== '["批准"]') {
        errors.push('答卷修订推进或历史答案保留异常');
      }
    } finally {
      db.close();
    }

    checks.push({
      id: 10,
      key: 'causal_and_approval_revision',
      title: '因果受理与答卷序号 / 纠正',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? 'accepted_event 单调序号、同载荷幂等重放、异载荷冲突拒绝及 approval 修订 1→2 纠正全部通过'
        : errors.join('；'),
      metrics: { verified_on_upgraded_copy: errors.length === 0 },
      errors,
    });
  }

  // ---- Check 11: Crash & disk fault recovery (copy failure, pre-commit, post-commit) ----
  {
    const errors: string[] = [];
    const faultsDir = join(probesDir, 'faults');
    mkdirSync(faultsDir, { recursive: true });

    // 11a. Copy failure fails closed without mutating v66 bytes.
    const copyFailDir = join(faultsDir, 'copy-fail');
    mkdirSync(copyFailDir, { recursive: true });
    const copyFailDb = join(copyFailDir, 'ledger.db');
    copyFileSync(baselineV66Path, copyFailDb);
    const blockingTarget = join(copyFailDir, 'ledger.before-v67.db');
    mkdirSync(blockingTarget, { recursive: true });
    writeFileSync(join(blockingTarget, 'keep'), 'block');
    const hashBeforeCopyFail = sha256File(copyFailDb);
    let copyFailRejected = false;
    try {
      new Db(copyFailDb, false, {}, { log: () => {}, ...stagingDbOpts }).close();
    } catch {
      copyFailRejected = true;
    }
    if (!copyFailRejected || sha256File(copyFailDb) !== hashBeforeCopyFail || existsSync(`${blockingTarget}.partial`)) {
      errors.push('副本创建失败未 fail-closed 或污染了原 v66 文件');
    }

    // 11b. Pre-commit crash (`beforeMigrationCommit`) rolls back cleanly and recovers on next open.
    const preCommitDir = join(faultsDir, 'pre-commit');
    mkdirSync(preCommitDir, { recursive: true });
    const preCommitDb = join(preCommitDir, 'ledger.db');
    copyFileSync(baselineV66Path, preCommitDb);
    let preCommitThrew = false;
    try {
      new Db(preCommitDb, false, {
        beforeMigrationCommit(from) {
          if (from === 66) throw new Error('rehearsal injected pre-commit crash');
        },
      }, { log: () => {}, ...stagingDbOpts }).close();
    } catch {
      preCommitThrew = true;
    }
    if (!preCommitThrew || verifySnapshot(preCommitDb).get('schema_version') !== '66') {
      errors.push('提交前崩溃未回滚至 v66');
    } else {
      const recovered = new Db(preCommitDb, false, {}, { log: () => {}, ...stagingDbOpts });
      recovered.close();
      if (verifySnapshot(preCommitDb).get('schema_version') !== String(SCHEMA_VERSION)) errors.push(`提交前崩溃后重启未能恢复升级至 v${SCHEMA_VERSION}`);
    }

    // 11c. Post-commit crash (`afterMigrationCommit`) stays committed at v67 and reopens idempotently.
    const postCommitDir = join(faultsDir, 'post-commit');
    mkdirSync(postCommitDir, { recursive: true });
    const postCommitDb = join(postCommitDir, 'ledger.db');
    copyFileSync(baselineV66Path, postCommitDb);
    let postCommitThrew = false;
    try {
      new Db(postCommitDb, false, {
        afterMigrationCommit(from) {
          if (from === 66) throw new Error('rehearsal injected post-commit crash');
        },
      }, { log: () => {}, ...stagingDbOpts }).close();
    } catch {
      postCommitThrew = true;
    }
    const postBackup = join(postCommitDir, 'ledger.before-v67.db');
    const postBackupHash = existsSync(postBackup) ? sha256File(postBackup) : '';
    if (!postCommitThrew || verifySnapshot(postCommitDb).get('schema_version') !== String(V67_SCHEMA_VERSION)) {
      errors.push('提交后进程退出未能保持 v67 已提交状态');
    } else {
      const idemp = new Db(postCommitDb, false, {}, { log: () => {}, ...stagingDbOpts });
      idemp.close();
      if (sha256File(postBackup) !== postBackupHash) errors.push('提交后重启意外改写了 ledger.before-v67.db');
    }

    checks.push({
      id: 11,
      key: 'crash_and_disk_faults',
      title: '崩溃与磁盘故障（副本失败 / 提交前崩溃 / 提交后退出）',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? '三类迁移故障注入（副本创建失败、提交前崩溃回滚、提交后退出幂等重启）在真实副本克隆上全部通过'
        : errors.join('；'),
      metrics: {
        copy_failure_fail_closed: copyFailRejected,
        pre_commit_rollback_recovered: preCommitThrew,
        post_commit_idempotent_reopen: postCommitThrew,
      },
      errors,
    });
  }

  // ---- Check 12: Pause epochs & circuit breaker persistence across restart ----
  {
    const errors: string[] = [];
    const pbClone = join(probesDir, 'pause-breaker-probe.db');
    copyFileSync(upgradedPath, pbClone);
    let scopeKey = '';
    let pId = '';
    {
      const ledger = openLedger(pbClone, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
      try {
        pId = ledger.createProject({ name: 'PauseBreakerProbe', loginMode: 'all' }, REHEARSAL_ACTOR);
        ledger.setPause(true, REHEARSAL_ACTOR);
        ledger.setProjectPaused(pId, true, REHEARSAL_ACTOR);
      } finally {
        ledger.close();
      }
      const db = new Db(pbClone, false, {}, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
      try {
        const breaker = createLedgerCircuitBreaker(db.sqlite, { failureLimit: 2 }, () => PROBE_AT_MS);
        const scope = { agentId: `project:${pId}`, origin: 'external' as EventOrigin, budgetKey: `project:${pId}` };
        scopeKey = breakerScopeKey(scope);
        breaker.settleEffect({ ...scope, runId: 'pb-r1', end: { kind: 'technical_failure', reason: 'transport_error' } });
        breaker.settleEffect({ ...scope, runId: 'pb-r2', end: { kind: 'technical_failure', reason: 'transport_error' } });
        const router = createOutboxRouter(createLedgerNotificationStore(db.sqlite), () => PROBE_AT_MS);
        const q1 = router.enqueueNotification({
          recipientKey: 'owner',
          event: { type: 'breaker_opened', scopeKey, breakerEpoch: 1 },
          payload: { project_id: pId },
          dedupeKey: `rehearse:br:${scopeKey}:1:first`,
        });
        if (q1.status !== 'queued') errors.push('首次熔断中断通知未入队');
      } finally {
        db.close();
      }
    }

    // Reopen and verify persistence & duplicate-interrupt suppression.
    {
      const reopened = openLedger(pbClone, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
      try {
        if (!reopened.policy.globalPauseState().paused || reopened.policy.globalPauseState().pauseEpoch < 1) {
          errors.push('全局暂停状态或代次未跨重启保留');
        }
        if (reopened.getProject(pId).pause_epoch < 1 || reopened.getProject(pId).paused_at === null) {
          errors.push('项目暂停状态或代次未跨重启保留');
        }
      } finally {
        reopened.close();
      }
      const db = new Db(pbClone, false, {}, { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
      try {
        const br = createLedgerBreakerStore(db.sqlite).read(scopeKey);
        if (br?.state !== 'open' || br.generation !== 1) errors.push('熔断开路状态未跨重启保留');
        const router = createOutboxRouter(createLedgerNotificationStore(db.sqlite), () => PROBE_AT_MS + 1000);
        const q2 = router.enqueueNotification({
          recipientKey: 'owner',
          event: { type: 'breaker_opened', scopeKey, breakerEpoch: 1 },
          payload: { project_id: pId },
          dedupeKey: `rehearse:br:${scopeKey}:1:second`,
        });
        if (q2.status !== 'suppressed_duplicate_epoch') errors.push('重启后同代次熔断通知未被唯一索引压制');
      } finally {
        db.close();
      }
    }

    checks.push({
      id: 12,
      key: 'pause_and_breaker_restart',
      title: '暂停代次与熔断跨重启',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? '全局/项目暂停代次、熔断开路代次与单次中断唯一索引在重启重开后均保持生效'
        : errors.join('；'),
      metrics: { restart_verified: errors.length === 0 },
      errors,
    });
  }

  // ---- Check 13: `ledger.before-v67.db` rollback/restore + Wiki migrate-v66 idempotency & future-schema refusal ----
  {
    const errors: string[] = [];
    if (!existsSync(beforeV67CopyPath)) {
      errors.push('升级未生成 ledger.before-v67.db');
    } else {
      const preCopySettings = verifySnapshot(beforeV67CopyPath);
      if (preCopySettings.get('schema_version') !== '66') {
        errors.push(`ledger.before-v67.db schema_version=${String(preCopySettings.get('schema_version'))} != 66`);
      }
      using preCopyConn = new DatabaseSync(beforeV67CopyPath, { readOnly: true });
      const copyTables = listTables(preCopyConn);
      for (const v67Only of V67_NEW_TABLES) {
        if (copyTables.includes(v67Only)) errors.push(`ledger.before-v67.db 意外包含 v67 新表 ${v67Only}`);
      }
      if (preCopyConn.prepare('PRAGMA foreign_key_check').all().length !== 0) {
        errors.push('ledger.before-v67.db 存在外键异常');
      }
      // Verify rollback copy can be restored cleanly via `restoreBackup` into a fresh isolated directory.
      const restoreTargetDir = join(probesDir, 'restore-from-before-v67');
      mkdirSync(restoreTargetDir, { recursive: true });
      restoreBackup(restoreTargetDir, beforeV67CopyPath);
      const restoredLedger = openLedger(join(restoreTargetDir, 'ledger.db'), { copyBeforeUpgrade: false, log: () => {}, ...stagingDbOpts });
      try {
        if (!restoredLedger.dispatchConditions().paused || restoredLedger.getRestore() === null) {
          errors.push('从 ledger.before-v67.db 恢复后未正确封存暂停或缺少 setting.restore');
        }
      } finally {
        restoredLedger.close();
      }
    }

    // Wiki migrate-v66 convergence & idempotency + future-schema refusal on isolated scratch copy.
    const wikiDir = join(probesDir, 'wiki-idempotency');
    const wikiRepo = join(wikiDir, 'repo');
    const wikiDbPath = join(wikiDir, 'ledger.db');
    mkdirSync(wikiRepo, { recursive: true });
    gitRun(wikiRepo, ['init', '-q', '-b', 'main']);
    mkdirSync(join(wikiRepo, 'env'), { recursive: true });
    writeFileSync(join(wikiRepo, 'env/check.md'), '# Check\n\nv1\n');
    gitRun(wikiRepo, ['add', '-A']);
    gitRun(wikiRepo, ['commit', '-q', '-m', 'init']);
    const sha1 = gitRun(wikiRepo, ['rev-parse', 'HEAD']);
    writeFileSync(join(wikiRepo, 'env/check.md'), '# Check\n\nv2\n');
    gitRun(wikiRepo, ['add', '-A']);
    gitRun(wikiRepo, ['commit', '-q', '-m', 'v66 converge']);
    const sha2 = gitRun(wikiRepo, ['rev-parse', 'HEAD']);

    // Run on a clean fresh current DB inside `wiki-idempotency/` so any host-specific paths inside the
    // input copy's `wiki_vault` are never touched!
    const wDb = new Db(wikiDbPath, false, {}, { log: () => {} });
    wDb.run(
      `INSERT INTO wiki_vault (id, created_at, updated_at, name, repo_path, branch, published_commit, is_default)
       VALUES ('v-rehearse', ?, ?, 'RehearseWiki', ?, 'main', ?, 1)`,
      PROBE_AT, PROBE_AT, wikiRepo, sha1,
    );
    wDb.run(
      `INSERT INTO wiki_commit (vault_id, commit_sha, parent_sha, at, actor_ref, origin, operation_key, summary, paths_json)
       VALUES ('v-rehearse', ?, ?, ?, 'migration', 'migrate-v66', 'v65-proposal:rehearse', '收敛演练', '["env/check.md"]')`,
      sha2, sha1, PROBE_AT,
    );
    wDb.close();

    const currentSchemaVer = String(SCHEMA_VERSION);
    const futureSchemaVer = String(SCHEMA_VERSION + 1);
    const away = `${wikiRepo}.away`;
    renameSync(wikiRepo, away);
    try {
      const miss = await runV66Migration({ dbPath: wikiDbPath, log: () => {} });
      if (miss.status !== 'needs_convergence' || miss.schema_version !== currentSchemaVer) {
        errors.push(`缺失仓库时 migrate-v66 状态异常：${miss.status}/${miss.schema_version}`);
      }
    } finally {
      renameSync(away, wikiRepo);
    }

    const conv = await runV66Migration({ dbPath: wikiDbPath, log: () => {} });
    if (conv.status !== 'done' || conv.schema_version !== currentSchemaVer) {
      errors.push(`Wiki 收敛失败：${conv.status}/${conv.schema_version}`);
    }
    const settledBytesHash = sha256File(wikiDbPath);
    const rerun = await runV66Migration({ dbPath: wikiDbPath, log: () => {} });
    if (rerun.status !== 'already_migrated' || rerun.schema_version !== currentSchemaVer || sha256File(wikiDbPath) !== settledBytesHash) {
      errors.push(`Wiki 重跑非幂等或改写了字节：${rerun.status}`);
    }

    const futureDbPath = join(wikiDir, `future-v${futureSchemaVer}.db`);
    copyFileSync(wikiDbPath, futureDbPath);
    {
      using bump = new DatabaseSync(futureDbPath);
      bump.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(futureSchemaVer);
    }
    const futureHash = sha256File(futureDbPath);
    const futurePlan = await planV66Migration({ dbPath: futureDbPath, log: () => {} });
    const futureRun = await runV66Migration({ dbPath: futureDbPath, log: () => {} });
    if (futurePlan.status !== 'unsupported' || futureRun.status !== 'unsupported' || sha256File(futureDbPath) !== futureHash) {
      errors.push(`migrate-v66 未能零写入拒绝 v${futureSchemaVer}+ 未来版本`);
    }

    checks.push({
      id: 13,
      key: 'rollback_before_v67_and_wiki_idempotency',
      title: '旧包恢复 ledger.before-v67.db 与 Wiki 重跑幂等',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: errors.length === 0
        ? 'ledger.before-v67.db 校验为独立 v66 且 restoreBackup 封存恢复正常；Wiki migrate-v66 收敛、重跑零写入幂等与未来版本拒绝全部通过'
        : errors.join('；'),
      metrics: {
        before_v67_exists: existsSync(beforeV67CopyPath),
        before_v67_bytes: backupCopyBytes,
        wiki_converge_status: conv.status,
        wiki_rerun_status: rerun.status,
        wiki_future_status: futureRun.status,
      },
      errors,
    });
  }

  // ---- Check 14: Maintenance window disk, lock & latency measurements ----
  {
    const errors: string[] = [];
    if (!(totalUpgradeMs >= 0) || !(migrationTxLockMs >= 0)) errors.push('迁移计时异常');
    if (peakDiskBytes < backupCopyBytes) errors.push('峰值磁盘统计异常');

    checks.push({
      id: 14,
      key: 'maintenance_window_measurements',
      title: '维护窗峰值磁盘 / 迁移持锁 / 耗时 / 窄读延迟实测',
      status: errors.length === 0 ? 'pass' : 'fail',
      summary: `总升级耗时 ${totalUpgradeMs.toFixed(1)} ms（事务写锁 ${migrationTxLockMs.toFixed(1)} ms），峰值磁盘 ${(peakDiskBytes / 1024).toFixed(1)} KiB（${peakDiskMultiplier}× 源副本），usageReport P50 v66=${preUsageMetrics.usageP50} ms → v${SCHEMA_VERSION}=${postUsageMetrics.usageP50} ms`,
      metrics: {
        source_bytes: sourceBytes,
        backup_copy_bytes: backupCopyBytes,
        upgraded_bytes: upgradedLiveBytes,
        checkpointed_upgraded_bytes: checkpointedUpgradedBytes,
        peak_disk_bytes: peakDiskBytes,
        peak_disk_multiplier: peakDiskMultiplier,
        total_upgrade_ms: totalUpgradeMs,
        migration_tx_lock_ms: migrationTxLockMs,
        narrow_read_samples: samples,
        usage_report_v66_p50_ms: preUsageMetrics.usageP50,
        usage_report_v66_p95_ms: preUsageMetrics.usageP95,
        usage_report_v67_p50_ms: postUsageMetrics.usageP50,
        usage_report_v67_p95_ms: postUsageMetrics.usageP95,
        run_narrow_scan_v66_p50_ms: preUsageMetrics.narrowP50,
        run_narrow_scan_v67_p50_ms: postUsageMetrics.narrowP50,
      },
      errors,
    });
  }

  // Prove the explicit input copy was NEVER modified.
  const sourceShaAfter = sha256File(sourceAbs);
  const untouched = sourceShaAfter === sourceShaBefore;
  if (!untouched) {
    throw new RehearsalSafetyError('严重安全异常：演练结束后输入副本 SHA-256 发生变化');
  }

  const passedCount = checks.filter((c) => c.status === 'pass').length;
  const failedCount = checks.length - passedCount;
  const verdict: RehearsalVerdict = failedCount === 0 && untouched ? 'GO' : 'NO-GO';

  const report: RehearsalReport = {
    report_version: 1,
    generated_at: new Date().toISOString(),
    label,
    verdict,
    target_schema_version: SCHEMA_VERSION,
    node_protocol: NODE_PROTOCOL,
    source: {
      file_name: basename(sourceAbs),
      sha256_before: sourceShaBefore,
      sha256_after: sourceShaAfter,
      untouched,
      bytes: sourceBytes,
      side_files_present: sideFilesPresent,
    },
    scale: {
      v66_tables: v66Tables.length,
      v67_tables: v67Tables.length,
      total_rows_before: Object.values(v66RowCounts).reduce((a, b) => a + b, 0),
      total_rows_after: Object.values(v67RowCounts).reduce((a, b) => a + b, 0),
      retired_approvals_closed: expectedRetiredApprovalIds.length,
      row_counts_before: v66RowCounts,
      row_counts_after: v67RowCounts,
    },
    timings_and_disk: {
      source_bytes: sourceBytes,
      backup_copy_bytes: backupCopyBytes,
      upgraded_bytes: upgradedLiveBytes,
      checkpointed_upgraded_bytes: checkpointedUpgradedBytes,
      peak_disk_bytes: peakDiskBytes,
      peak_disk_multiplier: peakDiskMultiplier,
      total_upgrade_ms: totalUpgradeMs,
      migration_tx_lock_ms: migrationTxLockMs,
      narrow_read_samples: samples,
      usage_report_v66_p50_ms: preUsageMetrics.usageP50,
      usage_report_v66_p95_ms: preUsageMetrics.usageP95,
      usage_report_v67_p50_ms: postUsageMetrics.usageP50,
      usage_report_v67_p95_ms: postUsageMetrics.usageP95,
      run_narrow_scan_v66_p50_ms: preUsageMetrics.narrowP50,
      run_narrow_scan_v67_p50_ms: postUsageMetrics.narrowP50,
    },
    checks,
    passed_count: passedCount,
    failed_count: failedCount,
    scope_note: label === 'production-copy'
      ? '本报告针对独立脱机生产副本在隔离目录内实测生成，未连接外部渠道或外部模型提供商，输入副本零字节改写。'
      : '本报告仅代表当前指定副本（非默认生产数据目录）的隔离演练结果；生产上线前仍须对真实生产账本的独立脱机副本单独运行本脚本并取得 GO 判据。',
  };

  mkdirSync(dirname(reportJsonAbs), { recursive: true });
  mkdirSync(dirname(reportMdAbs), { recursive: true });
  writeFileSync(reportJsonAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(reportMdAbs, formatRehearsalMarkdown(report), 'utf8');

  return { report, reportJsonPath: reportJsonAbs, reportMdPath: reportMdAbs };
}

export function formatRehearsalMarkdown(report: RehearsalReport): string {
  const lines: string[] = [
    `# Ledger v66 → v${report.target_schema_version} 隔离副本演练报告（${report.verdict}）`,
    '',
    `- **结论**：\`${report.verdict}\`（通过 ${report.passed_count}/${report.checks.length}，失败 ${report.failed_count}）`,
    `- **演练标签**：\`${report.label}\``,
    `- **生成时间**：\`${report.generated_at}\``,
    `- **目标契约**：\`schema_version=${report.target_schema_version}\` · \`NODE_PROTOCOL=${report.node_protocol}\``,
    `- **输入副本（脱敏）**：\`${report.source.file_name}\`（${report.source.bytes} bytes，SHA-256 \`${report.source.sha256_before.slice(0, 16)}…\`，演练前后字节一致：\`${report.source.untouched}\`）`,
    `- **范围声明**：${report.scope_note}`,
    '',
    '## 14 项 GO / NO-GO 判据汇总',
    '',
    '| # | 检查项 | 状态 | 摘要 |',
    '| --- | --- | --- | --- |',
  ];

  for (const check of report.checks) {
    const icon = check.status === 'pass' ? 'PASS' : 'FAIL';
    lines.push(`| ${check.id} | ${check.title} | \`${icon}\` | ${check.summary.replaceAll('|', '\\|')} |`);
  }

  const t = report.timings_and_disk;
  lines.push(
    '',
    '## 维护窗磁盘与耗时实测',
    '',
    '| 指标 | 实测值 |',
    '| --- | --- |',
    `| 源副本大小 | ${t.source_bytes} bytes (${(t.source_bytes / 1024).toFixed(1)} KiB) |`,
    `| 升级前留存副本 (\`ledger.before-v67.db\`) | ${t.backup_copy_bytes} bytes (${(t.backup_copy_bytes / 1024).toFixed(1)} KiB) |`,
    `| 升级后账本（checkpoint 后） | ${t.checkpointed_upgraded_bytes} bytes (${(t.checkpointed_upgraded_bytes / 1024).toFixed(1)} KiB) |`,
    `| 升级目录峰值磁盘 | ${t.peak_disk_bytes} bytes (${(t.peak_disk_bytes / 1024).toFixed(1)} KiB，${t.peak_disk_multiplier}× 源副本) |`,
    `| 完整升级打开耗时（含 \`VACUUM INTO\` 留存副本） | ${t.total_upgrade_ms.toFixed(2)} ms |`,
    `| 纯 SQLite 迁移事务写锁耗时 (\`applyV67Migration\`) | ${t.migration_tx_lock_ms.toFixed(2)} ms |`,
    `| \`usageReport\` 窄读延迟 P50 / P95（v66 → v${report.target_schema_version}，${t.narrow_read_samples} 次采样） | ${t.usage_report_v66_p50_ms} / ${t.usage_report_v66_p95_ms} ms → ${t.usage_report_v67_p50_ms} / ${t.usage_report_v67_p95_ms} ms |`,
    `| \`run\` 窄列扫描 P50（v66 → v${report.target_schema_version}） | ${t.run_narrow_scan_v66_p50_ms} ms → ${t.run_narrow_scan_v67_p50_ms} ms |`,
    '',
  );

  const failed = report.checks.filter((c) => c.status === 'fail');
  if (failed.length > 0) {
    lines.push('## 失败项明细', '');
    for (const item of failed) {
      lines.push(`### #${item.id} ${item.title}`, '');
      for (const err of item.errors) lines.push(`- ${err}`);
      lines.push('');
    }
  }

  return `${lines.join('\n')}`;
}

function usageText(): string {
  return [
    '用法：node scripts/rehearse-ledger-v67.ts --source <独立v66副本.db> --workdir <空隔离目录>',
    '选项：',
    '  --source, --copy <path>     必填：独立离线 v66 账本副本路径（拒绝 ~/.tycho 及 TYCHO_DATA）',
    '  --workdir <dir>             必填：不存在或为空的隔离演练目录（拒绝与源副本目录重叠）',
    '  --report-json <path>        可选：脱敏 JSON 报告输出路径（默认 <workdir>/report/rehearsal-v67.json）',
    '  --report-md <path>          可选：脱敏 Markdown 报告输出路径（默认 <workdir>/report/rehearsal-v67.md）',
    '  --samples <n>               可选：窄读延迟采样次数（默认 15）',
    '  --label <name>              可选：报告来源标签（例如 fixture 或 production-copy）',
    '  --help                      显示此帮助',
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
      samples: { type: 'string' },
      label: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });

  if (parsed.values.help) {
    console.log(usageText());
    return;
  }

  const source = parsed.values.source ?? parsed.values.copy;
  if (parsed.values.source && parsed.values.copy && parsed.values.source !== parsed.values.copy) {
    throw new RehearsalSafetyError('--source 与 --copy 不能同时指向不同路径');
  }
  const samples = parsed.values.samples === undefined ? 15 : Number(parsed.values.samples);
  if (!Number.isInteger(samples) || samples < 3 || samples > 200) {
    throw new RehearsalSafetyError('--samples 必须是 3 到 200 之间的整数');
  }

  const { report, reportJsonPath, reportMdPath } = await rehearseLedgerV67({
    source: source ?? '',
    workdir: parsed.values.workdir ?? '',
    ...(parsed.values['report-json'] ? { reportJson: parsed.values['report-json'] } : {}),
    ...(parsed.values['report-md'] ? { reportMd: parsed.values['report-md'] } : {}),
    samples,
    ...(parsed.values.label ? { label: parsed.values.label } : {}),
  });

  console.log(
    JSON.stringify(
      {
        verdict: report.verdict,
        passed: report.passed_count,
        failed: report.failed_count,
        label: report.label,
        total_upgrade_ms: report.timings_and_disk.total_upgrade_ms,
        migration_tx_lock_ms: report.timings_and_disk.migration_tx_lock_ms,
        peak_disk_bytes: report.timings_and_disk.peak_disk_bytes,
        peak_disk_multiplier: report.timings_and_disk.peak_disk_multiplier,
        report_json: basename(reportJsonPath),
        report_md: basename(reportMdPath),
      },
      null,
      2,
    ),
  );
  if (report.verdict !== 'GO') process.exitCode = 1;
}

if (isEntry(import.meta.filename)) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
