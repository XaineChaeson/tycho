// v65 → v66 migration: the Wiki propose/approval flow is retired and every page write becomes one
// direct, audited commit (`wiki_commit`). Two stores move together — a SQLite ledger and one Git
// repository per vault — so the failure this file guards is a proposal whose content exists in
// neither store after the upgrade: the offline run carries every legitimate pending proposal into
// Git and pushes it, and everything it will not publish is sealed, before the ledger is allowed to
// drop `wiki_proposal`.
//
// The ledger half (`migrateTo66Ledger`) is shared with `service/db.ts`'s `MIGRATIONS[65]`, so a
// service that simply opens an old ledger performs the same accounting inside the one transaction
// that installs v66. The offline half (`planV66Migration` / `runV66Migration`) is what the CLI's
// `tycho wiki migrate-v66` calls while the service is stopped: it reads the ledger, works in Git,
// records a protected journal, and only then lets the ledger step run.
//
// Protected files, all under `<dataDir>/wiki-migration-v66/` (0700):
//   journal/<opaque id>.json   0600  the sealed snapshot of one proposal row (content included)
//   archive/<opaque id>.json   0600  the redacted evidence for a refused row
//   blocked.json               0600  an offline run was aborted; the ledger must stay v65
// The journal holds the full row and its fate, and is the out-of-band record that makes the two
// stores one accounting. The archive holds only an anonymous reference, the conflict kind, the blob
// digest, the body SHA-256 and the journal path it seals to. No credential-bearing text reaches the
// archive, the report, a log or the ledger.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectHome } from './project-home.ts';
import { ulid } from './ids.ts';
import { findViolatedHumanLockedSection, parseWikiMarkdown, wikiPathMatchesPrefixes, wikiPathRoom, wikiProjectMatches } from '../shared/wiki.ts';

// The one DDL text for the v66 addition: `service/db.ts` splices it into the new-ledger schema, so a
// fresh v66 ledger and a migrated one have exactly the same table and indexes.
export const WIKI_COMMIT_DDL = `CREATE TABLE IF NOT EXISTS wiki_commit (
  vault_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  parent_sha TEXT,
  at TEXT NOT NULL,
  actor_ref TEXT NOT NULL,
  origin TEXT NOT NULL,
  operation_key TEXT,
  reverts_sha TEXT,
  summary TEXT NOT NULL,
  paths_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (vault_id, commit_sha)
);
CREATE INDEX IF NOT EXISTS wiki_commit_by_time ON wiki_commit(vault_id, at, commit_sha);
CREATE UNIQUE INDEX IF NOT EXISTS wiki_commit_by_operation ON wiki_commit(vault_id, operation_key) WHERE operation_key IS NOT NULL;`;

const MIGRATION_DIR = 'wiki-migration-v66';
const JOURNAL_DIR = 'journal';
const ARCHIVE_DIR = 'archive';
const BLOCKED_FILE = 'blocked.json';

// The two versions this tool stands between. A report has to say which one it is describing — an
// input version read before the step and a result version installed by it are different facts — and
// `service/db.ts`'s own `SCHEMA_VERSION` is on the other side of a module cycle (it imports this
// file), so the step names its target the way it names v65's retired columns: in its own words.
const SOURCE_SCHEMA_VERSION = '65';
const TARGET_SCHEMA_VERSION = '66';
const TARGET_SCHEMA_VERSION_NUM = 66;

function parseSchemaVersion(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isPostV66Supported(version: string | null, maxSupported: number): boolean {
  const parsed = parseSchemaVersion(version);
  return parsed !== null && parsed >= TARGET_SCHEMA_VERSION_NUM && parsed <= maxSupported;
}
// The origin every commit this step makes carries in `wiki_commit`, and what the convergence below
// looks for when a run is picked up again.
const MIGRATION_ORIGIN = 'migrate-v66';

// The columns v66 retires, named here in the words of v65 (a step is written in the words of the
// version it leads to and never reads the running schema). `service/db.ts`'s new-ledger DDL removes
// exactly these definitions and appends `write_path_prefixes_json` last, which is what makes the
// rebuilt tables identical to a fresh v66 ledger.
const RETIRED_VAULT_COLUMNS = ['auto_push', 'default_write_policy', 'write_rules_json'];
const RETIRED_GRANT_COLUMNS = ['can_propose', 'read_all_rooms'];
const GRANT_ADDITIONS = ["write_path_prefixes_json TEXT NOT NULL DEFAULT '[]'"];

const MAX_BODY_BYTES = 256 * 1024;
const COMMIT_HEX = /^[0-9a-f]{7,64}$/i;
// The trailer the offline run writes into its commits, so a rerun after a crash finds the commit it
// already made instead of making a second one (the same idea as `service/wiki.ts`'s operation key).
const OPERATION_KEY_TRAILER = 'Tycho-Operation-Key:';
const OPERATION_KEY_DEPTH = 200;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const AUTHOR = ['-c', 'user.name=Tycho Wiki', '-c', 'user.email=tycho@local'];

type Bucket = 'pushed' | 'handled' | 'redacted';

interface ProposalRow {
  id: string;
  created_at: string;
  vault_id: string;
  project_id: string | null;
  page_id: string;
  path: string;
  proposed_by: string;
  source: string;
  base_commit: string;
  base_mutation_version: number;
  branch_name: string | null;
  title: string;
  summary: string;
  new_content: string;
  rationale: string;
  status: string;
  status_reason: string | null;
  decided_at: string | null;
  decided_by: string | null;
  applied_commit: string | null;
}

interface GrantRow {
  vault_id: string;
  project_id: string;
  created_at: string;
  pinned_commit: string | null;
  can_propose: number;
  granted_by: string;
  path_prefixes_json: string;
  read_all_rooms: number;
}

interface VaultRow {
  id: string;
  created_at: string;
  name: string;
  repo_path: string;
  branch: string;
  remote_url: string | null;
  published_commit: string | null;
  // The ledger's receipt for the last push it verified (v61 and later): read here so a run can tell
  // "the index is behind" from "the push receipt is missing" (`convergeVaults`).
  last_pushed_commit: string | null;
  default_access: string;
  default_path_prefixes_json: string;
  default_write_policy: string;
  write_rules_json: string;
}

// One sealed proposal. `body` is the only copy of a row the offline run refused to publish; it lives
// in this 0600 file and nowhere else, and never reaches a report, an archive entry, a log or the
// ledger. `summary` is the title when it scanned clean, and the anonymous marker otherwise.
interface JournalEntry {
  marker: string;
  operation_key: string;
  proposal_sha256: string;
  vault_id: string;
  project_id: string | null;
  path: string;
  page_id: string;
  summary: string;
  created_at: string;
  status: string;
  source: string;
  base_commit: string;
  base_blob: string | null;
  expected_digest: string;
  body_bytes: number;
  body: string;
  sealed_at: string;
  sealed_by: 'offline' | 'ledger';
  outcome: string;
  detail: string | null;
  bucket: Bucket;
  commit: string | null;
  parent_sha: string | null;
  pushed: boolean;
  // The destination the push was verified against: the vault's own `remote_url` and `branch` at the
  // time of the push. A receipt is only re-recordable while the vault still names the same one, so
  // the destination is part of the proof rather than something the convergence guesses later.
  remote_url?: string | null;
  branch?: string | null;
  remote_ref: string | null;
}

interface ArchiveEntry {
  ref: string;
  kind: string;
  detail: string;
  blob_digest: string | null;
  body_sha256: string;
  snapshot: string;
  at: string;
}

interface BlockedRecord {
  at: string;
  reason: string;
  vault_id: string | null;
  eligible_rows: number;
}

// The authorization backfill for one grant: what v65 granted, what v66 will record, and why.
interface GrantPlan {
  vault_id: string;
  project_id: string;
  created_at: string;
  granted_by: string;
  pinned_commit: string | null;
  can_propose: boolean;
  path_prefixes_json: string;
  read_prefixes: string[];
  write_path_prefixes: string[];
  outcome: string;
  corrections: string[];
}

export type V66Outcome =
  | 'commit' | 'local_commit' | 'pending_disposition' | 'vault_unavailable'
  | 'conflict' | 'unknown_authorization' | 'missing_object' | 'illegal_path'
  | 'guardrail_credential' | 'guardrail_human_lock' | 'guardrail_content'
  | 'disposition';

export interface V66ProposalPlan {
  ref: string;
  path: string;
  project_id: string | null;
  status: string;
  source: string;
  created_at: string;
  title: string | null;
  body_sha256: string;
  body_bytes: number;
  base_commit: string;
  base_blob: string | null;
  authorized: boolean;
  outcome: V66Outcome;
  disposition: string | null;
  applied_commit: string | null;
  applied_commit_reachable: boolean | null;
  detail: string | null;
  commit: string | null;
  pushed: boolean;
  remote_ref: string | null;
}

export interface V66VaultCheck {
  vault_id: string;
  repo_path: string;
  branch: string;
  remote_url: string | null;
  usable: boolean;
  head: string | null;
  published_commit: string | null;
  clean: boolean;
  branch_ok: boolean;
  remote_reachable: boolean | null;
  fast_forward: boolean | null;
  error: string | null;
}

// One vault's page index and published pointers, brought up to the commit this migration made and
// verified — the last step of an offline run, because the ledger's own transaction drops
// `wiki_proposal` but does not touch a vault's Git state (`service/wiki.ts` owns both).
export interface V66Convergence {
  vault_id: string;
  repo_path: string;
  // The `migrate-v66` commit this vault was converged to; the local branch HEAD by construction.
  commit: string;
  // Pages in the vault's index after the sync, and what the pointer held before it.
  index_pages: number;
  published_before: string | null;
  // Whether this run also recorded the push receipt (`last_pushed_commit`): only a vault with a
  // remote whose push was verified gets one, and a local-only vault never has a fake one.
  push_recorded: boolean;
  action: 'converged' | 'already_converged' | 'unavailable';
  detail: string | null;
}

export interface V66MigrationReport {
  tool: 'tycho wiki migrate-v66';
  version: { from: 65; to: 66 };
  db_path: string;
  journal_dir: string | null;
  status: 'planned' | 'done' | 'aborted' | 'already_migrated' | 'needs_convergence' | 'unsupported';
  dry_run: boolean;
  started_at: string;
  ended_at: string;
  // The version the ledger is at when the report is read: the input version for a plan or an abort
  // (65), and the installed one for a finished run (`done` / `already_migrated`, 66). An operator
  // reading a success must see the version that is on disk, not the one the run started from.
  schema_version: string | null;
  from_schema_version: string | null;
  ledger: { proposal_rows: number; vaults: number; grants: number; projects: number };
  listing: V66ProposalPlan[];
  grants: GrantPlan[];
  vaults: V66VaultCheck[];
  // What an executed run had to do after the ledger step, one row per vault that carries a
  // `migrate-v66` commit. Empty for a plan (`--dry-run`), which writes nothing.
  convergence: V66Convergence[];
  // `pushed` in a plan is the projection of what the execute run would publish.
  accounting: { original: number; pushed: number; handled: number; redacted: number; local: number };
  blocked: { reason: string; at: string } | null;
  warnings: string[];
}

export interface V66MigrationOptions {
  // The SQLite ledger to plan or upgrade. A relative path resolves against the caller's directory;
    // the journal is derived from its final path.
  dbPath: string;
  // Plan only: never writes the ledger or Git.
  dryRun?: boolean;
  // An explicit pre-flight decision to commit in a vault that has no remote at all. Without it those
  // rows stay in the pending disposition list (reported and sealed, never silently dropped).
  localOnly?: boolean;
  // Crash injection for the ledger step, exactly as `service/db.ts` takes it. A throw before the
  // commit is the "Git already pushed, ledger still v65" crash the rerun must recover from.
  hooks?: { beforeMigrationCommit?(from: number): void; afterMigrationCommit?(from: number): void };
  // The project-home authority, for a ledger that records one. The offline CLI has it; a ledger
  // without ownership settings needs none.
  projectHome?: ProjectHome;
  log?: (line: string) => void;
}

// ---- small shared helpers -------------------------------------------------

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// The anonymous reference: a row's own id never leaves the journal, so the archive (and any listing)
// can name a proposal without naming the vault, the project or the path it came from.
function opaqueProposalId(id: string): string {
  return sha256(id).slice(0, 20);
}

function proposalMarker(id: string): string {
  return 'v65-proposal:' + opaqueProposalId(id);
}

function opaqueFromMarker(marker: string): string {
  return marker.replace(/^v65-proposal:/, '');
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

// A remote URL with its userinfo and query stripped: a push error must never print a credential.
function redactRemote(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    return parsed.toString();
  } catch {
    return url.replace(/[^@/\s]+@/g, '').replace(/\?.*$/, '');
  }
}

function redactText(text: string): string {
  return text
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^@/\s]*@/g, '$1')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [REDACTED]')
    .replace(/\b(?:sk|ghp|gho|glpat)[-_][A-Za-z0-9_-]{12,}/g, '[REDACTED]');
}

function parsePrefixJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string' && value.length > 0) : [];
  } catch {
    return [];
  }
}

// The v65 write rules, read here in the shape v65 wrote them: the live program no longer knows them.
function parseWriteRules(raw: string | null | undefined): { prefix: string; policy: string }[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is { prefix: string; policy: string } =>
        typeof item === 'object' && item !== null && typeof (item as { prefix?: unknown }).prefix === 'string')
      .map((item) => ({ prefix: item.prefix, policy: typeof item.policy === 'string' ? item.policy : 'propose' }));
  } catch {
    return [];
  }
}

// ---- protected migration files --------------------------------------------

function migrationRootFor(dbPath: string): string {
  return join(dirname(resolve(dbPath)), MIGRATION_DIR);
}

function fileMode(path: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(path, mode);
  } catch {
    // A filesystem that refuses the exact bits (a mounted volume without POSIX modes) still keeps
    // the file out of a shared directory; the report names the mode it wanted.
  }
}

function ensureProtectedDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  fileMode(dir, 0o700);
}

// A journal or archive file: written whole, fsynced, then chmodded 0600. The order matters — a crash
// between this write and the transaction that drops `wiki_proposal` must leave the bytes on disk.
function writeProtectedJson(root: string, relative: string, value: unknown): void {
  const full = join(root, relative);
  ensureProtectedDir(dirname(full));
  writeFileSync(full, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fileMode(full, 0o600);
  const fd = openSync(full, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // A directory entry is the other half of durability; not every platform lets a directory be fsynced.
  if (process.platform !== 'win32') {
    try {
      const dirFd = openSync(dirname(full), 'r');
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {}
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function journalFile(root: string, opaque: string): string {
  return join(root, JOURNAL_DIR, opaque + '.json');
}

function readJournalEntry(root: string, opaque: string): JournalEntry | null {
  return readJson<JournalEntry>(journalFile(root, opaque));
}

function writeJournalEntry(root: string, entry: JournalEntry): void {
  writeProtectedJson(root, join(JOURNAL_DIR, opaqueFromMarker(entry.marker) + '.json'), entry);
}

function writeArchiveEntry(root: string, entry: ArchiveEntry): void {
  writeProtectedJson(root, join(ARCHIVE_DIR, opaqueFromMarker(entry.ref) + '.json'), entry);
}

function readBlocked(root: string): BlockedRecord | null {
  return readJson<BlockedRecord>(join(root, BLOCKED_FILE));
}

function writeBlocked(root: string, record: BlockedRecord): void {
  writeProtectedJson(root, BLOCKED_FILE, record);
}

function clearBlocked(root: string): void {
  rmSync(join(root, BLOCKED_FILE), { force: true });
}

// The sealed snapshot of one proposal row, written before anything is committed: a crash between
// this write and the Git work leaves the content recoverable and the accounting closable.
function sealProposal(root: string, row: ProposalRow, extra: Partial<JournalEntry> = {}): JournalEntry {
  const opaque = opaqueProposalId(String(row.id));
  const entry: JournalEntry = {
    marker: proposalMarker(String(row.id)),
    operation_key: proposalMarker(String(row.id)),
    proposal_sha256: sha256(String(row.id)),
    vault_id: String(row.vault_id),
    project_id: row.project_id === null ? null : String(row.project_id),
    path: String(row.path),
    page_id: String(row.page_id),
    summary: proposalMarker(String(row.id)),
    created_at: String(row.created_at),
    status: String(row.status),
    source: String(row.source),
    base_commit: String(row.base_commit),
    base_blob: null,
    expected_digest: sha256(String(row.new_content)),
    body_bytes: bytesOf(String(row.new_content)),
    body: String(row.new_content),
    sealed_at: new Date().toISOString(),
    sealed_by: 'offline',
    outcome: 'pending_disposition',
    detail: null,
    bucket: 'handled',
    commit: null,
    parent_sha: null,
    pushed: false,
    remote_ref: null,
    ...extra,
  };
  writeProtectedJson(root, join(JOURNAL_DIR, opaque + '.json'), entry);
  return entry;
}

// ---- the v65 authorization model ------------------------------------------
//
// The step leads to v66 and must judge a row the way the v65 program did, so the retired rules live
// here and here only.

interface V65Access {
  source: 'grant' | 'default_all';
  can_propose: boolean;
  path_prefixes: string[];
  own_room_prefix: string | null;
}

// Resolved exactly as `service/wiki.ts` resolved it before v66 (`effectiveProjectAccess`): the grant's
// own prefixes expanded over `{project_slug}`, an `all_projects` vault's default prefixes unioned in, the project's own room added when the vault's write rules name `projects/{project_slug}/`, and a grant
// with an empty prefix list meaning "the whole vault". An empty list is what the retired whole-vault
// proposal right looked like — and it is why the backfill below cannot copy it into the new
// `write_path_prefixes_json`, where empty means "no write grant at all".
//
// A vault mounted on every project (`all_projects`) answers for a project that has no grant row of
// its own as `default_all`: the shared directories it may read, and its own room — the one place v65
// let it write without a grant, because the room rule was the vault's and not the grant's. A write
// judge that stopped at "no grant row" would refuse a write v65 accepted, which is why this returns
// an access rather than null for that case. `null` is the honest "this project was never mounted".
function v65Access(vault: VaultRow, grant: GrantRow | undefined, projectId: string): V65Access | null {
  const defaultAccess = vault.default_access === 'all_projects' ? 'all_projects' : 'granted_only';
  const expand = (list: readonly string[]): string[] => list.map((prefix) => prefix.replaceAll('{project_slug}', projectId));
  const defaultPrefixes = expand(parsePrefixJson(vault.default_path_prefixes_json));
  const ownRoom = defaultAccess === 'all_projects'
      && parseWriteRules(vault.write_rules_json).some((rule) => rule.prefix === 'projects/{project_slug}/')
    ? `projects/${projectId}/`
    : null;
  // An empty prefix list means every path (`wikiPathMatchesPrefixes`), so naming a room there would
  // narrow the scope instead of widening it.
  const withOwnRoom = (prefixes: string[]): string[] =>
    ownRoom === null || prefixes.length === 0 || prefixes.includes(ownRoom) ? prefixes : [...prefixes, ownRoom].sort();
  if (grant) {
    const grantPrefixes = expand(parsePrefixJson(grant.path_prefixes_json));
    const effective = grantPrefixes.length === 0
      ? []
      : defaultAccess === 'all_projects'
        ? (defaultPrefixes.length === 0 ? [] : [...new Set([...defaultPrefixes, ...grantPrefixes])].sort())
        : grantPrefixes;
    return { source: 'grant', can_propose: grant.can_propose === 1, path_prefixes: withOwnRoom(effective), own_room_prefix: ownRoom };
  }
  if (defaultAccess === 'all_projects') {
    return { source: 'default_all', can_propose: false, path_prefixes: withOwnRoom(defaultPrefixes), own_room_prefix: ownRoom };
  }
  return null;
}

// The v65 `writeAccess`: a proposal with no project was an owner write, but only when the console
// submitted it — v65's approval entrance refused every other one ("该提议没有可核实的项目写权限，
// 请由主人重新提交"), because a row with no project has no write right to check it against. The
// `ON DELETE SET NULL` foreign key is how such a row appears: deleting a project turned its pending
// proposals' `project_id` into null without touching `source`.
//
// A proposal with a project needed the write right v65's own `writablePrefixes` granted it — the
// grant's prefixes when `can_propose` was set, and its own room otherwise — and no path ever reached
// another project's room. Every refusal that is not one of those keeps its own reason, so a report
// says which question was answered no.
function mayWriteV65(vault: VaultRow, grant: GrantRow | undefined, projectId: string | null, source: string, path: string, projectExists: boolean): { ok: boolean; reason: string } {
  if (projectId === null || projectId === '') {
    return source === 'console'
      ? { ok: true, reason: '' }
      : { ok: false, reason: '这条提案没有项目，也不是控制台提交的，没有可核实的写权限' };
  }
  if (!projectExists) return { ok: false, reason: '项目已不存在' };
  const access = v65Access(vault, grant, projectId);
  if (!access) return { ok: false, reason: '没有这个项目的授权' };
  const prefixes = access.can_propose ? access.path_prefixes : (access.own_room_prefix === null ? null : [access.own_room_prefix]);
  if (prefixes === null) return { ok: false, reason: '这个项目的授权不含写权' };
  const room = wikiPathRoom(path);
  if (room !== null && room !== projectId) return { ok: false, reason: '跨项目房间永远不可写' };
  return wikiPathMatchesPrefixes(path, prefixes) ? { ok: true, reason: '' } : { ok: false, reason: '授权前缀未覆盖这个路径' };
}

// The new value of `write_path_prefixes_json` for one grant. Two rules never bend: a read-only grant
// stays read-only (`[]`), and no value may name another project's room. A v65 whole-vault proposal
// right (`path_prefixes_json = []`) cannot be written down as "every shared path" — there is no such
// list — so it becomes `[]` and the report says so per grant; the pending proposals it authorized are
// published by the offline run before the right disappears.
function planGrant(vault: VaultRow | undefined, grant: GrantRow, projectExists: boolean): GrantPlan {
  const read = parsePrefixJson(grant.path_prefixes_json);
  const base: GrantPlan = {
    vault_id: String(grant.vault_id), project_id: String(grant.project_id), created_at: String(grant.created_at),
    granted_by: String(grant.granted_by), pinned_commit: grant.pinned_commit,
    can_propose: grant.can_propose === 1, path_prefixes_json: String(grant.path_prefixes_json),
    read_prefixes: read, write_path_prefixes: [], outcome: 'read_only', corrections: [],
  };
  if (!vault || !projectExists || grant.can_propose !== 1) return base;
  // A grant row always resolves an access (only "no grant and not mounted on every project" answers
  // null), so this is the shape's own guarantee rather than a case to report.
  const access = v65Access(vault, grant, String(grant.project_id));
  if (access === null) return { ...base, outcome: 'no_writable_prefix' };
  if (read.length === 0) return { ...base, outcome: 'whole_vault_right_retired' };
  const kept: string[] = [];
  for (const prefix of access.path_prefixes) {
    const room = wikiPathRoom(prefix);
    if (room !== null && room !== String(grant.project_id)) {
      base.corrections.push(`跨项目房间前缀已丢弃：${prefix}`);
      continue;
    }
    kept.push(prefix);
  }
  if (kept.length === 0) return { ...base, outcome: 'no_writable_prefix' };
  return { ...base, write_path_prefixes: kept.sort(), outcome: 'explicit_prefixes' };
}

// ---- the ledger half ------------------------------------------------------

function databaseFile(conn: DatabaseSync): string | null {
  const rows = conn.prepare('SELECT name, file FROM pragma_database_list').all() as unknown as { name: string; file: string }[];
  const main = rows.find((row) => row.name === 'main');
  return main && typeof main.file === 'string' && main.file.length > 0 ? main.file : null;
}

function hasTable(conn: DatabaseSync, name: string): boolean {
  return conn.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function tableSql(conn: DatabaseSync, name: string): string {
  const row = conn.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as unknown as { sql: string | null } | undefined;
  if (!row?.sql) throw new Error(`账本里没有 ${name} 表的定义，v66 迁移无法重建它`);
  return row.sql;
}

function tableColumns(conn: DatabaseSync, name: string): string[] {
  return (conn.prepare('SELECT name FROM pragma_table_info(?)').all(name) as unknown as { name: string }[]).map((row) => row.name);
}

// Column definitions inside one CREATE TABLE body, split at top-level commas with single-quoted
// strings, `--` line comments and `/* */` blocks skipped: the v65 DDL carries comments that contain
// parentheses and commas, and the retired column hides behind one of them.
function columnDefinitions(sql: string): { table: string; definitions: string[] } {
  const table = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i.exec(sql)?.[1];
  if (!table) throw new Error('建表语句里找不到表名');
  const open = sql.indexOf('(', sql.indexOf(table) + table.length);
  if (open < 0) throw new Error('建表语句里找不到列定义');
  const definitions: string[] = [];
  let depth = 0;
  let start = open + 1;
  let closed = false;
  for (let index = open + 1; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (char === "'") {
      index += 1;
      while (index < sql.length && sql[index] !== "'") index += 1;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      if (depth === 0) { definitions.push(sql.slice(start, index)); closed = true; break; }
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      definitions.push(sql.slice(start, index));
      start = index + 1;
    }
  }
  if (!closed) throw new Error('建表语句的列定义没有收尾');
  return { table, definitions };
}

// A table-level constraint (`PRIMARY KEY`, `UNIQUE`, `CHECK`, `FOREIGN KEY`, `CONSTRAINT`) closes the
// column list; an added column must go before it, where `service/db.ts` puts it.
const TABLE_CONSTRAINT = /^(?:PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i;

function definitionHead(definition: string): string {
  return definition.replace(/--[^\n]*/g, ' ').trim();
}

// The v66 DDL of a table the step has to change: the table's own CREATE TABLE text with its retired
// column definitions removed and the v66 additions inserted before its table constraints. Reading the
// table's own words keeps the layout — and so the physical page order — exactly what a fresh v66
// ledger has, because `service/db.ts` removed exactly these definitions and added the same columns.
function v66TableSql(sql: string, drop: readonly string[], add: readonly string[]): string {
  const { table, definitions } = columnDefinitions(sql);
  const kept = definitions.filter((definition) => !drop.includes(definitionHead(definition).split(/[\s(]/)[0] ?? ''));
  const firstConstraint = kept.findIndex((definition) => TABLE_CONSTRAINT.test(definitionHead(definition)));
  const ordered = firstConstraint < 0
    ? [...kept, ...add]
    : [...kept.slice(0, firstConstraint), ...add, ...kept.slice(firstConstraint)];
  return `CREATE TABLE ${table} (${ordered.join(',')})`;
}

interface CommitBackfill {
  vault_id: string;
  commit_sha: string;
  parent_sha: string | null;
  at: string;
  actor_ref: string;
  origin: string;
  operation_key: string;
  reverts_sha: string | null;
  summary: string;
  paths: string[];
}

// The tables this step retires: a violation inside one of them is the dropped table's own, and it is
// gone by the time the comparison is made. Everything else — the tables the step keeps or rebuilds —
// is what a rebuild could have broken.
const RETIRED_TABLES = ['wiki_proposal'];

// `PRAGMA foreign_key_check`'s violations, keyed so that a copied row hits the same key it hit before:
// the child table, the parent it cannot resolve and the constraint, with a count per key.
//
// The child's `rowid` is deliberately not part of the key. The rebuild drops and re-creates the Wiki
// tables and copies their rows in `rowid` order, so a copied row's rowid may legitimately change;
// comparing rowids would report a violation that never moved as new. Counting rows per key keeps the
// comparison honest both ways: a new kind of violation and one more of an existing kind are both an
// increase.
function foreignKeyViolations(conn: DatabaseSync): Map<string, number> {
  const rows = conn.prepare('PRAGMA foreign_key_check').all() as unknown as
    { table: string; parent: string; fkid: number }[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (RETIRED_TABLES.includes(String(row.table))) continue;
    const key = `${String(row.table)}\u0000${String(row.parent)}\u0000${String(row.fkid)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

// A retirement may remove violations, but a rebuild may not create one: every key's count after has to
// be no larger than it was before. A total count cannot say that — dropping `wiki_proposal` lowers it,
// which would hide a violation the rebuild introduced elsewhere.
function assertNoNewViolations(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): void {
  for (const [key, count] of after) {
    if (count > (before.get(key) ?? 0)) throw new Error('重建 Wiki 表后有引用对不上了，升级没有提交');
  }
}

// The one transaction that installs the v66 shape. It runs inside `service/db.ts`'s `MIGRATIONS[65]`
// and is also the last step of the offline run.
//
// Foreign keys are ON in that step (unlike db.ts's own rebuild steps, this one is shared with the CLI
// and must stand on its own), so a parent table cannot be dropped while a child references it. The
// three children are therefore dropped first — their rows are staged in the TEMP database, where a
// table declares no foreign keys — and the parent is rebuilt between the old children going away and
// the new ones arriving. `wiki_page` is unchanged in v66, but it references `wiki_vault`, so it takes
// the same detour: the price of keeping this step independent of the caller's pragma settings.
function installV66Shape(conn: DatabaseSync, grants: readonly GrantPlan[], commits: readonly CommitBackfill[]): void {
  const brokenBefore = foreignKeyViolations(conn);
  const vaultSql = v66TableSql(tableSql(conn, 'wiki_vault'), RETIRED_VAULT_COLUMNS, []);
  const grantSql = v66TableSql(tableSql(conn, 'wiki_grant'), RETIRED_GRANT_COLUMNS, GRANT_ADDITIONS);
  const pageSql = tableSql(conn, 'wiki_page');
  const pageColumns = tableColumns(conn, 'wiki_page');
  const vaultColumns = tableColumns(conn, 'wiki_vault').filter((name) => !RETIRED_VAULT_COLUMNS.includes(name));
  const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

  conn.exec('CREATE TEMP TABLE v66_page_stage AS SELECT * FROM wiki_page;\nCREATE TEMP TABLE v66_vault_stage AS SELECT * FROM wiki_vault;');
  conn.exec('DROP TABLE wiki_proposal;\nDROP INDEX IF EXISTS wiki_proposal_by_vault;\nDROP TABLE wiki_page;\nDROP TABLE wiki_grant;\nDROP TABLE wiki_vault;');

  conn.exec(vaultSql);
  conn.exec(`INSERT INTO wiki_vault (${quoted(vaultColumns)}) SELECT ${quoted(vaultColumns)} FROM v66_vault_stage ORDER BY rowid;`);
  conn.exec(grantSql);
  const insertGrant = conn.prepare(`INSERT INTO wiki_grant (vault_id, project_id, created_at, pinned_commit, granted_by, path_prefixes_json, write_path_prefixes_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const grant of grants) {
    insertGrant.run(grant.vault_id, grant.project_id, grant.created_at, grant.pinned_commit, grant.granted_by,
      JSON.stringify(grant.read_prefixes), JSON.stringify(grant.write_path_prefixes));
  }
  conn.exec(pageSql);
  conn.exec(`INSERT INTO wiki_page (${quoted(pageColumns)}) SELECT ${quoted(pageColumns)} FROM v66_page_stage ORDER BY rowid;`);
  conn.exec(`CREATE INDEX IF NOT EXISTS wiki_grant_by_project ON wiki_grant(project_id);
CREATE INDEX IF NOT EXISTS wiki_page_by_path ON wiki_page(vault_id, path);`);
  conn.exec(WIKI_COMMIT_DDL);
  const insertCommit = conn.prepare(`INSERT OR IGNORE INTO wiki_commit
    (vault_id, commit_sha, parent_sha, at, actor_ref, origin, operation_key, reverts_sha, summary, paths_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const commit of commits) {
    insertCommit.run(commit.vault_id, commit.commit_sha, commit.parent_sha, commit.at, commit.actor_ref, commit.origin,
      commit.operation_key, commit.reverts_sha, commit.summary, JSON.stringify(commit.paths));
  }
  conn.exec('DROP TABLE v66_page_stage;\nDROP TABLE v66_vault_stage;');
  // The invariant is "this rebuild broke nothing": a violation that was already there — a row whose
  // `project_id` names a project that is gone, written by a program with enforcement off — is not
  // this step's to fix, and dropping `wiki_proposal` can only remove one. So the comparison is
  // one-sided and keyed by what actually violates what, never by a total.
  assertNoNewViolations(brokenBefore, foreignKeyViolations(conn));
}

function journalToCommit(entry: JournalEntry): CommitBackfill {
  return {
    vault_id: entry.vault_id, commit_sha: String(entry.commit), parent_sha: entry.parent_sha, at: entry.sealed_at,
    actor_ref: entry.project_id ?? entry.marker, origin: MIGRATION_ORIGIN, operation_key: entry.operation_key,
    reverts_sha: null, summary: entry.summary, paths: [entry.path],
  };
}

// The ledger half: safe to call inside `service/db.ts`'s `MIGRATIONS[65]` transaction, and also the
// final step of the offline run. It never loses a `wiki_proposal` row: every row an offline run did
// not already cover is sealed into the protected journal before the table is dropped, and the
// accounting must close (`pushed + handled + redacted === the original row count`).
export function migrateTo66Ledger(conn: DatabaseSync): void {
  const at = new Date().toISOString();
  if (!hasTable(conn, 'wiki_proposal')) {
    // A ledger that never carried the propose flow still gets the v66 addition, so the step is
    // idempotent and leaves the same shape a fresh ledger has.
    conn.exec(WIKI_COMMIT_DDL);
    return;
  }
  const dbFile = databaseFile(conn);
  const root = dbFile === null ? null : migrationRootFor(dbFile);
  if (root !== null) {
    const blocked = readBlocked(root);
    if (blocked) {
      throw new Error(`v65 → v66 迁移上一次在离线执行时被中止（${blocked.reason}），账本保持 v65、wiki_proposal 一行没动：修好现场后重跑 tycho wiki migrate-v66；` +
        `确实要放弃这些待提交提案，就删掉 ${join(root, BLOCKED_FILE)} 再打开账本。`);
    }
  }
  const proposals = conn.prepare('SELECT * FROM wiki_proposal ORDER BY vault_id, path, created_at, id').all() as unknown as ProposalRow[];
  const grants = conn.prepare('SELECT * FROM wiki_grant ORDER BY vault_id, project_id').all() as unknown as GrantRow[];
  const vaults = conn.prepare('SELECT * FROM wiki_vault ORDER BY id').all() as unknown as VaultRow[];
  const projects = new Set((conn.prepare('SELECT id FROM project').all() as unknown as { id: string }[]).map((row) => String(row.id)));
  const vaultById = new Map(vaults.map((vault) => [String(vault.id), vault]));
  const grantPlans = grants.map((grant) => planGrant(vaultById.get(String(grant.vault_id)), grant, projects.has(String(grant.project_id))));
  const accounting = { pushed: 0, handled: 0, redacted: 0 };
  const commits: CommitBackfill[] = [];
  let uncovered = 0;
  for (const row of proposals) {
    const opaque = opaqueProposalId(String(row.id));
    const entry = root === null ? null : readJournalEntry(root, opaque);
    if (entry) {
      const bucket: Bucket = entry.bucket === 'pushed' || entry.bucket === 'redacted' ? entry.bucket : 'handled';
      accounting[bucket] += 1;
      if (entry.commit) commits.push(journalToCommit(entry));
      continue;
    }
    if (root === null) {
      throw new Error(`这个账本还有 ${proposals.length} 条 wiki_proposal 没有离线迁移，而账本旁边写不了迁移日志：先在 v65 上跑 tycho wiki migrate-v66，` +
        `把每条提案载入 Git 或封存留证，再打开账本。`);
    }
    // The offline run never covered this row (or never ran at all): the content is sealed now, which
    // is what keeps RPO 0 when a service opens the ledger directly.
    sealProposal(root, row, {
      sealed_by: 'ledger',
      outcome: 'pending_disposition',
      detail: '离线迁移未覆盖，正文已封存到迁移日志',
      bucket: 'handled',
    });
    accounting.handled += 1;
    uncovered += 1;
  }
  const original = proposals.length;
  if (accounting.pushed + accounting.handled + accounting.redacted !== original) {
    throw new Error(`v66 迁移对账不平：原 ${original} 条，已推送 ${accounting.pushed}、已处理 ${accounting.handled}、脱敏留证 ${accounting.redacted}。升级没有提交。`);
  }
  installV66Shape(conn, grantPlans, commits);
  conn.prepare(`INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES (?, ?, ?, 'migration', ?, ?)`)
    .run(ulid(), at, at, 'migration.wiki_v66', JSON.stringify({
      original, pushed: accounting.pushed, handled: accounting.handled, redacted: accounting.redacted,
      commits: commits.length, grants: grantPlans.length, vaults: vaults.length, sealed_without_publish: uncovered,
      // The journal directory's own name, not its absolute path: this row outlives the layout of the
      // machine that wrote it, and the directory sits beside the ledger wherever the ledger is.
      journal: root === null ? null : MIGRATION_DIR,
    }));
  if (accounting.redacted > 0 || uncovered > 0) {
    // The owner reads this on the migration diff: rows that were not published kept their content,
    // but the intent they carried is now only a sealed journal entry.
    conn.prepare(`INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES (?, ?, ?, 'migration', ?, ?)`)
      .run(ulid(), at, at, 'migration.wiki_v66_warning', JSON.stringify({ redacted: accounting.redacted, sealed_without_publish: uncovered }));
  }
}

// ---- the offline half: Git reads and writes ---------------------------------

interface GitResult {
  ok: boolean;
  out: string;
  error: string | null;
}

// Every Git call is read-only on optional locks (`--no-optional-locks`): the pre-flight must not even
// refresh the working tree's index. Errors carry no credential: the message is redacted.
function git(repo: string | null, args: readonly string[]): GitResult {
  try {
    const out = execFileSync('git', [
      ...(repo === null ? [] : ['-C', repo]), '--no-optional-locks', '--literal-pathspecs', ...args,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: GIT_MAX_BUFFER,
      timeout: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never' },
    });
    return { ok: true, out, error: null };
  } catch (err) {
    const value = err as { stderr?: string | Buffer; message?: string };
    const raw = typeof value.stderr === 'string' ? value.stderr : value.stderr?.toString('utf8') ?? value.message ?? String(err);
    return { ok: false, out: '', error: redactText(raw).trim().slice(0, 400) };
  }
}

function resolveCommit(repo: string, ref: string): string | null {
  if (!COMMIT_HEX.test(ref)) return null;
  const out = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = out.ok ? out.out.trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

// A ref — a branch name, `HEAD` — resolved to a commit: `resolveCommit` above deliberately answers
// only for a hex commit (it is used on `base_commit`), so a branch the ledger names needs its own
// step.
function resolveRef(repo: string, ref: string): string | null {
  const out = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = out.ok ? out.out.trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

type BlobEntry = { kind: 'blob'; sha: string } | { kind: 'absent' } | { kind: 'missing' };

// `absent` is "the path did not exist at that commit" — the honest beginning of a new page.
// `missing` is "the object the tree names is not in the repository", or the path is not a blob at
// all: a broken repository or an illegal path, which must never be read as "it did not exist".
function blobEntry(repo: string, commit: string, path: string): BlobEntry {
  const ls = git(repo, ['ls-tree', '-z', commit, '--', path]);
  if (!ls.ok) return { kind: 'missing' };
  const match = /^(\d+) (blob|tree|commit) ([0-9a-f]+)\t/m.exec(ls.out);
  if (!match) return ls.out.trim() === '' ? { kind: 'absent' } : { kind: 'missing' };
  if (match[2] !== 'blob') return { kind: 'missing' };
  if (!git(repo, ['cat-file', '-e', match[3]!]).ok) return { kind: 'missing' };
  return { kind: 'blob', sha: match[3]! };
}

function safeMigrationPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || !cleaned.toLowerCase().endsWith('.md')) return null;
  const norm = normalize(cleaned).replace(/\\/g, '/');
  if (norm.startsWith('..') || isAbsolute(norm) || norm.startsWith('raw/') ||
      /[\u0000-\u001f\u007f:]/.test(norm) || norm.split('/').some((segment) => /^\.git$/i.test(segment) || /[. ]$/.test(segment))) {
    return null;
  }
  return norm;
}

function checkVault(vault: VaultRow): V66VaultCheck {
  const check: V66VaultCheck = {
    vault_id: String(vault.id), repo_path: String(vault.repo_path), branch: String(vault.branch),
    remote_url: vault.remote_url === null ? null : redactRemote(String(vault.remote_url)),
    usable: false, head: null, published_commit: vault.published_commit ?? null,
    clean: false, branch_ok: false, remote_reachable: null, fast_forward: null, error: null,
  };
  const repo = String(vault.repo_path);
  if (!existsSync(repo)) { check.error = '仓库目录不存在'; return check; }
  const inside = git(repo, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out.trim() !== 'true') { check.error = '这个目录不是 Git 工作副本'; return check; }
  const branch = git(repo, ['symbolic-ref', '--short', 'HEAD']);
  check.branch_ok = branch.ok && branch.out.trim() === check.branch;
  if (!check.branch_ok) { check.error = `工作副本不在发布分支 ${check.branch}`; return check; }
  const status = git(repo, ['status', '--porcelain', '--untracked-files=all']);
  check.clean = status.ok && status.out.trim() === '';
  if (!check.clean) { check.error = '工作副本有未提交修改'; return check; }
  const head = git(repo, ['rev-parse', 'HEAD']);
  check.head = head.ok && /^[0-9a-f]{40,64}$/.test(head.out.trim()) ? head.out.trim() : null;
  if (check.head === null) { check.error = '读不到当前提交'; return check; }
  if (check.published_commit !== null && !git(repo, ['merge-base', '--is-ancestor', check.published_commit, check.head]).ok) {
    check.error = '账本记录的发布提交不在当前分支上（索引与工作副本分叉）';
    return check;
  }
  if (vault.remote_url !== null) {
    const url = String(vault.remote_url);
    const ls = git(repo, ['ls-remote', '--heads', url, `refs/heads/${check.branch}`]);
    if (!ls.ok) { check.remote_reachable = false; check.error = `远端不可达：${ls.error ?? ''}`; return check; }
    check.remote_reachable = true;
    const lines = ls.out.split(/\r?\n/).map((line) => line.split('\t')[0]?.trim() ?? '');
    const remoteSha = lines.find((sha) => /^[0-9a-f]{40,64}$/.test(sha)) ?? null;
    if (remoteSha === null) {
      // A branch that does not exist yet: nothing to fast-forward against.
      check.fast_forward = true;
    } else {
      check.fast_forward = git(repo, ['merge-base', '--is-ancestor', remoteSha, check.head]).ok;
      if (!check.fast_forward) { check.error = '远端分支与本地提交分叉，不能快进推送'; return check; }
    }
  }
  check.usable = true;
  return check;
}

interface Evaluation {
  outcome: V66Outcome;
  kind: string;
  detail: string;
  base_commit: string | null;
  base_blob: string | null;
  current_blob: string | null;
  authorized: boolean;
  disposition: string | null;
  applied_reachable: boolean | null;
  executable: boolean;
  needs_push: boolean;
}

interface EvaluateContext {
  vault: VaultRow;
  check: V66VaultCheck;
  grants: readonly GrantRow[];
  projects: ReadonlySet<string>;
  scan: (text: string, where: string) => void;
  localOnly: boolean;
  plannedPaths: Map<string, string>;
  // The commit a previous run of this migration already made for this row, if any. It is proof that
  // the row passed the guardrails and the CAS then, so it wins over a page that has moved since.
  claimed: string | null;
}

function verdict(outcome: V66Outcome, kind: string, detail: string, extra: Partial<Evaluation> = {}): Evaluation {
  return {
    outcome, kind, detail, base_commit: null, base_blob: null, current_blob: null,
    authorized: false, disposition: null, applied_reachable: null, executable: false, needs_push: false,
    ...extra,
  };
}

// One row, judged exactly as v65 would have judged it when it was proposed: authorization first (never
// widen a read grant, never a cross-project room), then the guardrails, then the page CAS against the
// tree the commit would extend. Anything that fails is evidence, not a write.
function evaluateRow(row: ProposalRow, ctx: EvaluateContext): Evaluation {
  const vault = ctx.vault;
  const projectId = row.project_id === null ? null : String(row.project_id);
  const vaultError = ctx.check.error ?? '仓库不可用';

  if (String(row.status) !== 'pending') {
    let reachable: boolean | null = null;
    if (String(row.status) === 'applied' && row.applied_commit) {
      if (!ctx.check.usable || ctx.check.head === null) {
        reachable = null;
      } else {
        const exists = git(vault.repo_path, ['cat-file', '-e', `${row.applied_commit}^{commit}`]);
        reachable = exists.ok
          && git(vault.repo_path, ['merge-base', '--is-ancestor', row.applied_commit, ctx.check.head]).ok;
      }
    }
    return verdict('disposition', 'disposition', `原状态 ${row.status}，不再提交`, {
      disposition: String(row.status), applied_reachable: reachable, authorized: true,
    });
  }

  const path = safeMigrationPath(String(row.path));
  if (path === null) return verdict('illegal_path', 'illegal_path', '路径不是库内合法的 .md 相对路径');

  // A commit an earlier run already made for this row is the strongest evidence there is: it passed
  // the guardrails and the CAS then, and a page that moved since must not turn a claim into a
  // conflict (that would drop a proposal whose content is already published).
  if (ctx.claimed !== null) {
    const remote = vault.remote_url !== null;
    return verdict(remote ? 'commit' : 'local_commit', 'none', `重跑认领已有提交 ${ctx.claimed.slice(0, 8)}，绝不重复提交`, {
      base_commit: String(row.base_commit), authorized: true, executable: true, needs_push: remote,
    });
  }

  const grant = ctx.grants.find((each) => String(each.vault_id) === String(vault.id) && String(each.project_id) === projectId);
  const auth = mayWriteV65(vault, grant, projectId, String(row.source), path, projectId === null ? true : ctx.projects.has(projectId));
  if (!auth.ok) return verdict('unknown_authorization', 'unknown_authorization', auth.reason);

  const content = String(row.new_content);
  if (content.trim() === '') return verdict('guardrail_content', 'guardrail_content', '正文为空', { authorized: true });
  if (bytesOf(content) > MAX_BODY_BYTES) return verdict('guardrail_content', 'guardrail_content', '正文超过 256 KiB', { authorized: true });
  try {
    ctx.scan(content, '迁移正文');
    ctx.scan(String(row.rationale), '迁移说明');
  } catch {
    return verdict('guardrail_credential', 'guardrail_credential', '正文命中凭据风险，拒绝发布并脱敏留证', { authorized: true });
  }

  if (!ctx.check.usable || ctx.check.head === null) {
    return verdict('vault_unavailable', 'vault_unavailable', vaultError, { base_commit: String(row.base_commit), authorized: true });
  }
  const repo = vault.repo_path;
  const head = ctx.check.head;
  const baseCommit = resolveCommit(repo, String(row.base_commit));
  if (baseCommit === null) {
    return verdict('missing_object', 'missing_object', '基准提交对象不在仓库里', { authorized: true });
  }
  const baseEntry = blobEntry(repo, baseCommit, path);
  if (baseEntry.kind === 'missing') {
    return verdict('missing_object', 'missing_object', '基准路径的对象缺失或不是页面', { base_commit: baseCommit, authorized: true });
  }
  const baseBlob = baseEntry.kind === 'blob' ? baseEntry.sha : null;
  if (baseBlob !== null) {
    const baseRaw = git(repo, ['show', `${baseCommit}:${path}`]).out;
    const violation = findViolatedHumanLockedSection(baseRaw, content);
    if (violation !== null) {
      return verdict('guardrail_human_lock', 'guardrail_human_lock', '人类锁定区块被改动', { base_commit: baseCommit, base_blob: baseBlob, authorized: true });
    }
    if (projectId !== null && !wikiProjectMatches(parseWikiMarkdown(path, baseRaw).projects, projectId)) {
      return verdict('unknown_authorization', 'unknown_authorization', '页面 frontmatter 的 projects 不含这个项目', { base_commit: baseCommit, base_blob: baseBlob });
    }
  }

  const currentEntry = blobEntry(repo, head, path);
  if (currentEntry.kind === 'missing') {
    return verdict('missing_object', 'missing_object', '当前发布树里这个路径的对象缺失', { base_commit: baseCommit, base_blob: baseBlob, authorized: true });
  }
  const currentBlob = currentEntry.kind === 'blob' ? currentEntry.sha : null;
  if (baseBlob !== currentBlob) {
    const detail = baseBlob === null
      ? '提案说页面当时不存在，现在已有人创建'
      : currentBlob === null ? '页面在提案后已被删除' : '页面在提案后已被改动';
    return verdict('conflict', 'conflict', detail, { base_commit: baseCommit, base_blob: baseBlob, current_blob: currentBlob, authorized: true });
  }

  const key = `${vault.id}\u0000${path}`;
  if (ctx.plannedPaths.has(key)) {
    return verdict('conflict', 'conflict', '同一路径已有更早的 pending 提案排在这条前面', {
      base_commit: baseCommit, base_blob: baseBlob, current_blob: currentBlob, authorized: true,
    });
  }

  const pass = { base_commit: baseCommit, base_blob: baseBlob, current_blob: currentBlob, authorized: true };
  if (vault.remote_url !== null) {
    return verdict('commit', 'none', '过四道护栏与页级 CAS，按 v65 授权自动提交并推送', { ...pass, executable: true, needs_push: true });
  }
  if (ctx.localOnly) {
    return verdict('local_commit', 'none', '预检显式允许仅本地提交，过护栏与 CAS 后本地提交', { ...pass, executable: true });
  }
  return verdict('pending_disposition', 'none', '这个库没有远端，未给出显式仅本地标志：留在待处置清单，正文已封存', pass);
}

// The commit a rerun already made, found by the operation key it carries: the run never commits the
// same proposal twice, whatever it crashed between. `knownCommit` is the journal's own record; the
// trailer search is what recovers a commit whose journal write was lost.
function claimCommit(repo: string, marker: string, knownCommit: string | null, head: string): string | null {
  if (knownCommit) {
    const isCommit = git(repo, ['rev-parse', '--verify', '--quiet', `${knownCommit}^{commit}`]);
    if (isCommit.ok && git(repo, ['merge-base', '--is-ancestor', knownCommit, head]).ok) return knownCommit;
  }
  const log = git(repo, ['log', '-n', String(OPERATION_KEY_DEPTH), '--format=%H%x00%B%x00', head]);
  if (!log.ok) return null;
  const parts = log.out.split('\u0000');
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const sha = parts[index]!.trim();
    const message = parts[index + 1] ?? '';
    const wanted = `${OPERATION_KEY_TRAILER} ${marker}`;
    if (message.split(/\r?\n/).some((line) => line.trim() === wanted)) return sha;
  }
  return null;
}

// The first parent of a commit already in the repository, or null when it is a root commit. A claim
// reads it from the object rather than from the journal, because the journal write is exactly the
// step the crash lost (`claimCommit` above finds the commit by its trailer for the same reason).
function commitParent(repo: string, commit: string): string | null {
  const out = git(repo, ['rev-parse', '--verify', '--quiet', `${commit}^1`]);
  const sha = out.ok ? out.out.trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

function writePageFile(repo: string, path: string, content: string): void {
  let target = repo;
  for (const segment of path.split('/')) {
    target = join(target, segment);
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('页面路径不能经过符号链接：' + path);
  }
  mkdirSync(dirname(target), { recursive: true });
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, content, { flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function commitMessage(row: ProposalRow, entry: JournalEntry): string {
  const trailer = (text: string): string => text.replace(/[\r\n]+/g, ' ').slice(0, 200);
  return [
    `wiki-v66(${trailer(String(row.page_id))}): ${trailer(entry.summary)}`,
    '',
    'Migrated from a pending v65 proposal before the propose/approval flow was retired.',
    `${OPERATION_KEY_TRAILER} ${entry.operation_key}`,
    `Tycho-V65-Proposal-Sha256: ${entry.proposal_sha256}`,
    `Tycho-Actor: ${trailer(String(row.proposed_by))}`,
  ].join('\n');
}

function commitPage(repo: string, row: ProposalRow, entry: JournalEntry): { sha: string; parent: string } {
  const path = entry.path;
  const existed = blobEntry(repo, 'HEAD', path).kind === 'blob';
  writePageFile(repo, path, entry.body);
  const add = git(repo, ['add', '--', path]);
  if (!add.ok) throw new Error('暂存页面失败：' + (add.error ?? ''));
  const parent = git(repo, ['rev-parse', 'HEAD']).out.trim();
  try {
    const commit = git(repo, [...AUTHOR, 'commit', '-m', commitMessage(row, entry), '--', path]);
    if (!commit.ok) throw new Error('提交页面失败：' + (commit.error ?? ''));
  } catch (err) {
    if (existed) git(repo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', path]);
    else {
      git(repo, ['rm', '--cached', '--ignore-unmatch', '--', path]);
      rmSync(join(repo, path), { force: true });
    }
    throw err;
  }
  const sha = git(repo, ['rev-parse', 'HEAD']).out.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error('提交后读不到新的提交号');
  return { sha, parent };
}

function pushAndVerify(repo: string, remoteUrl: string, branch: string, commit: string): { ok: boolean; remote_ref: string; error: string } {
  const ref = `refs/heads/${branch}`;
  const push = git(repo, ['push', remoteUrl, `${branch}:${ref}`]);
  if (!push.ok) return { ok: false, remote_ref: ref, error: `推送失败：${push.error ?? ''}` };
  const ls = git(repo, ['ls-remote', '--heads', remoteUrl, ref]);
  if (!ls.ok) return { ok: false, remote_ref: ref, error: `推送后读不到远端 ref：${ls.error ?? ''}` };
  const remoteSha = ls.out.split(/\r?\n/).map((line) => line.split('\t')[0]?.trim() ?? '').find((sha) => /^[0-9a-f]{40,64}$/.test(sha)) ?? null;
  if (remoteSha !== commit) {
    return { ok: false, remote_ref: ref, error: `远端 ref ${ref} 不是刚推上去的提交（读回 ${remoteSha ?? '空'}）` };
  }
  return { ok: true, remote_ref: ref, error: '' };
}

// ---- the offline pre-flight and execute ------------------------------------

// What an earlier run of this step already committed, so a run that finds the ledger at v66 can
// still finish the convergence it was interrupted in: read from `wiki_commit` (written when the
// table exists) rather than from the journal, which is the record a crash may have lost.
interface MigrationCommit {
  vault_id: string;
  commit_sha: string;
  at: string;
  operation_key: string | null;
}

interface ReadLedger {
  schemaVersion: string | null;
  supportedSchemaVersion: number;
  proposals: ProposalRow[];
  grants: GrantRow[];
  vaults: VaultRow[];
  projects: Set<string>;
  migrationCommits: MigrationCommit[];
  // Pages per vault, read from the same connection: an audit entry that writes nothing (an
  // `already_converged` vault) still has to say how many pages the vault holds.
  pageCounts: Map<string, number>;
}

async function readStoppedLedger(dbPath: string): Promise<ReadLedger> {
  const { openStoppedLedger, SCHEMA_VERSION } = await import('./db.ts');
  using conn = openStoppedLedger(dbPath);
  const has = (name: string): boolean => conn.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
  const version = has('setting')
    ? conn.prepare(`SELECT value_json FROM setting WHERE key = 'schema_version'`).get() as unknown as { value_json: string } | undefined
    : undefined;
  const plain = <T>(sql: string, ...params: readonly string[]): T[] =>
    (conn.prepare(sql).all(...params) as unknown as Record<string, unknown>[]).map((row) => ({ ...row }) as T);
  return {
    schemaVersion: version ? String(version.value_json) : null,
    supportedSchemaVersion: SCHEMA_VERSION,
    proposals: has('wiki_proposal') ? plain<ProposalRow>('SELECT * FROM wiki_proposal ORDER BY vault_id, path, created_at, id') : [],
    grants: has('wiki_grant') ? plain<GrantRow>('SELECT * FROM wiki_grant ORDER BY vault_id, project_id') : [],
    vaults: has('wiki_vault') ? plain<VaultRow>('SELECT * FROM wiki_vault ORDER BY id') : [],
    projects: new Set((has('project') ? plain<{ id: string }>('SELECT id FROM project') : []).map((row) => String(row.id))),
    migrationCommits: has('wiki_commit')
      ? plain<MigrationCommit>('SELECT vault_id, commit_sha, at, operation_key FROM wiki_commit WHERE origin = ? ORDER BY vault_id, at, commit_sha', MIGRATION_ORIGIN)
      : [],
    pageCounts: new Map((has('wiki_page')
      ? plain<{ vault_id: string; pages: number }>('SELECT vault_id, COUNT(*) AS pages FROM wiki_page GROUP BY vault_id')
      : []).map((row) => [String(row.vault_id), Number(row.pages)])),
  };
}

// Who the migration is, in the ledger's own words: the audit rows it writes name this actor.
const MIGRATION_CTX = { actor: 'migration' };

// The proof that a remote held a commit is the journal entry `pushAndVerify` wrote before the ledger
// step could run; a receipt is recorded only where that proof exists, and a vault with no remote
// never gets one (`service/wiki.ts` records `last_pushed_commit` only for a verified push).
//
// The proof also names the destination it was taken against. A vault rebound to another remote or
// branch since — or a journal written before the destination was recorded — says nothing about the
// remote this ledger has today, so a receipt is refused rather than carried over.
function journalVerifiedPush(root: string | null, operationKey: string | null, vault: VaultRow): boolean {
  if (root === null || operationKey === null || !operationKey.startsWith('v65-proposal:')) return false;
  const entry = readJournalEntry(root, opaqueFromMarker(operationKey));
  return entry?.pushed === true
    && vault.remote_url !== null
    && entry.remote_url === String(vault.remote_url)
    && entry.branch === String(vault.branch);
}

// Where one of a vault's pointers stands against the commit this migration made.
//
// The one thing the convergence must never do is move a pointer backwards. A vault keeps being
// written after the migration, so its pointers name later commits than the migration's own: those
// are *ahead*, and rolling them back to the migration's commit would take the pages published since
// out of the default read and out of the search. The question is therefore not "is this pointer
// equal to my commit" but "which of us is the ancestor of the other".
type PointerStanding = 'at' | 'behind' | 'ahead' | 'unreadable';

function pointerStanding(repo: string, current: string | null, target: string): PointerStanding {
  if (current === target) return 'at';
  if (current === null || current === '') return 'behind';
  // `--is-ancestor <target> <current>`: the vault has moved on past this migration.
  if (git(repo, ['merge-base', '--is-ancestor', target, current]).ok) return 'ahead';
  if (git(repo, ['merge-base', '--is-ancestor', current, target]).ok) return 'behind';
  // Neither is an ancestor of the other — two histories, or an object this repository does not hold.
  // Fail closed rather than guess which tree is "the" one.
  return 'unreadable';
}

// The last step of an executed run: the page index and the published pointers of every vault this
// migration committed to are brought up to the commit it made and verified — and only forward.
//
// Leaving them at the pre-migration snapshot would make the default read answer the old tree —
// `service/wiki.ts` reads a vault at `published_commit` through the `wiki_page` index — until a
// patrol happened to run, six hours by default (`service/settings.ts`), which is why the step has to
// finish the job it started rather than hand it to the next patrol.
//
// The sync is the service's own (`syncVault`, aimed at a commit, which skips the fetch it would do
// without one): no remote traffic, no push. A vault whose pointers already name this commit — or
// anything later than it — is not touched at all, so a rerun of a finished migration writes nothing.
//
// `pageCounts` is read from the ledger with the same read-only connection the caller already opened,
// so an entry that writes nothing still reports the pages the vault actually holds instead of zero.
async function convergeVaults(
  options: V66MigrationOptions,
  commits: readonly MigrationCommit[],
  vaults: readonly VaultRow[],
  pageCounts: ReadonlyMap<string, number>,
  root: string | null,
): Promise<{ entries: V66Convergence[]; openedLedger: boolean }> {
  if (commits.length === 0) return { entries: [], openedLedger: false };
  const byVault = new Map(vaults.map((vault) => [String(vault.id), vault]));
  // The newest commit this migration made in each vault: its own commits are consecutive, so the
  // last one is the tree its branch holds.
  const targets = new Map<string, MigrationCommit>();
  for (const commit of commits) {
    const held = targets.get(commit.vault_id);
    if (held === undefined || String(commit.at) >= String(held.at)) targets.set(commit.vault_id, commit);
  }
  const entries = new Map<string, V66Convergence>();
  const owed: (Omit<V66Convergence, 'action' | 'detail'> & { sync: boolean; receipt: boolean })[] = [];
  const failed = (vaultId: string, base: Omit<V66Convergence, 'action' | 'detail'>, detail: string): void => {
    entries.set(vaultId, { ...base, action: 'unavailable', detail });
  };
  for (const [vaultId, target] of targets) {
    const vault = byVault.get(vaultId);
    const repoPath = vault === undefined ? '' : String(vault.repo_path);
    const targetSha = String(target.commit_sha);
    const base = {
      vault_id: vaultId,
      repo_path: repoPath,
      commit: targetSha,
      index_pages: pageCounts.get(vaultId) ?? 0,
      published_before: vault === undefined ? null : vault.published_commit,
      push_recorded: false,
    };
    if (vault === undefined) {
      failed(vaultId, base, '账本里找不到这个知识库');
      continue;
    }
    // The ledger alone can settle it, without reading Git: both pointers name this commit, or the
    // vault has no remote so there is no receipt question to answer. Nothing is owed, and a vault
    // whose working copy is gone is still converged when its own ledger says so.
    const settled = (vault.published_commit ?? '') === targetSha
      && (vault.remote_url === null || (vault.last_pushed_commit ?? '') === targetSha);
    if (settled) {
      entries.set(vaultId, { ...base, action: 'already_converged', detail: null });
      continue;
    }
    if (!existsSync(repoPath)) {
      failed(vaultId, base, `知识库的工作副本不在主机上，指针是否落后无法核实：${repoPath}`);
      continue;
    }
    // The commit has to sit on the branch this vault publishes, or converging would index a tree
    // the vault's own branch does not hold.
    const head = resolveRef(repoPath, String(vault.branch) || 'HEAD');
    const onBranch = head !== null
      && (targetSha === head || git(repoPath, ['merge-base', '--is-ancestor', targetSha, head]).ok);
    if (!onBranch) {
      failed(vaultId, base, `这条迁移提交不在发布分支上（分支 HEAD ${head === null ? '读不到' : head.slice(0, 8)}）`);
      continue;
    }
    const published = pointerStanding(repoPath, vault.published_commit, targetSha);
    // The receipt is only this migration's to write where the journal proves a push against the
    // destination the vault names today; anywhere else the pointer is not ours to touch, whatever it
    // happens to hold.
    const receiptProof = journalVerifiedPush(root, target.operation_key, vault);
    const pushed = receiptProof ? pointerStanding(repoPath, vault.last_pushed_commit, targetSha) : 'at';
    if (published === 'unreadable' || pushed === 'unreadable') {
      failed(vaultId, base, '指针与这次迁移提交分叉或对象读不到，绝不猜测该往哪边收敛');
      continue;
    }
    const sync = published === 'behind';
    const receipt = receiptProof && pushed === 'behind';
    if (!sync && !receipt) {
      // At the migration's commit or past it, on both pointers this run owns: a later publication
      // stays exactly where it is.
      entries.set(vaultId, { ...base, action: 'already_converged', detail: null });
      continue;
    }
    owed.push({ ...base, sync, receipt });
  }
  if (owed.length === 0) return { entries: [...entries.values()], openedLedger: false };
  const { openLedger } = await import('./ledger.ts');
  const ledger = openLedger(options.dbPath, {
    ...(options.projectHome === undefined ? {} : { projectHome: options.projectHome }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  try {
    for (const item of owed) {
      // `push_recorded` starts false and is only set by the branch that actually recorded it: a
      // failure here wrote neither the pointer nor the receipt this entry would otherwise claim.
      const base: Omit<V66Convergence, 'action' | 'detail'> = {
        vault_id: item.vault_id, repo_path: item.repo_path, commit: item.commit,
        index_pages: item.index_pages, published_before: item.published_before, push_recorded: false,
      };
      try {
        // Only a pointer that is actually behind gets synced: the index is left alone when the vault
        // has already published past this migration.
        const indexPages = item.sync
          ? (await ledger.wiki.syncVault(item.vault_id, MIGRATION_CTX, item.commit)).indexed
          : item.index_pages;
        if (item.receipt) await ledger.wiki.recordVerifiedPush(item.vault_id, item.commit, MIGRATION_CTX);
        entries.set(item.vault_id, { ...base, index_pages: indexPages, push_recorded: item.receipt, action: 'converged', detail: null });
      } catch (error) {
        failed(item.vault_id, base, error instanceof Error ? error.message : String(error));
      }
    }
  } finally {
    ledger.close();
  }
  return { entries: [...entries.values()], openedLedger: true };
}

// A run converges once the ledger is at v66 or any newer schema this binary supports (such as v67/v68):
// the pointers it converges live in the post-v66 shape, and the commits it looks for are the ones
// this step wrote to `wiki_commit`. Read after the step, so an earlier run's commits are found too
// — which is what lets a rerun finish a convergence the process was interrupted in.
async function convergeAfterStep(
  options: V66MigrationOptions,
  root: string | null,
  after?: ReadLedger,
): Promise<{ entries: V66Convergence[]; schemaVersion: string | null }> {
  const latest = after ?? await readStoppedLedger(options.dbPath);
  if (!isPostV66Supported(latest.schemaVersion, latest.supportedSchemaVersion)) {
    return { entries: [], schemaVersion: latest.schemaVersion };
  }
  const { entries, openedLedger } = await convergeVaults(options, latest.migrationCommits, latest.vaults, latest.pageCounts, root);
  const schemaVersion = openedLedger
    ? (await readStoppedLedger(options.dbPath)).schemaVersion ?? latest.schemaVersion
    : latest.schemaVersion;
  return { entries, schemaVersion };
}

// The scan the four guardrails use, taken from the one place that owns it (`service/wiki.ts`).
// Imported lazily: that module reads the running schema at load, and this file is loaded by it in turn.
async function loadScan(): Promise<(text: string, where: string) => void> {
  const { assertNoWikiSecrets } = await import('./wiki.ts');
  return assertNoWikiSecrets;
}

function safeTitle(scan: (text: string, where: string) => void, title: string): string | null {
  try {
    scan(title, '提案标题');
    return title;
  } catch {
    return null;
  }
}

function archiveOf(row: ProposalRow, evaluation: Evaluation): ArchiveEntry {
  return {
    ref: proposalMarker(String(row.id)),
    kind: evaluation.kind,
    detail: evaluation.detail,
    blob_digest: evaluation.current_blob ?? evaluation.base_blob,
    body_sha256: sha256(String(row.new_content)),
    // The mapping to the sealed snapshot, spelled with forward slashes: it is a reference into the
    // journal directory, not a path to be resolved by whatever machine reads the archive.
    snapshot: `${JOURNAL_DIR}/${opaqueProposalId(String(row.id))}.json`,
    at: new Date().toISOString(),
  };
}

function planView(row: ProposalRow, ref: string, evaluation: Evaluation): V66ProposalPlan {
  return {
    ref,
    path: String(row.path),
    project_id: row.project_id === null ? null : String(row.project_id),
    status: String(row.status),
    source: String(row.source),
    created_at: String(row.created_at),
    title: null,
    body_sha256: sha256(String(row.new_content)),
    body_bytes: bytesOf(String(row.new_content)),
    base_commit: String(row.base_commit),
    base_blob: evaluation.base_blob,
    authorized: evaluation.authorized,
    outcome: evaluation.outcome,
    disposition: evaluation.disposition,
    applied_commit: row.applied_commit === null ? null : String(row.applied_commit),
    applied_commit_reachable: evaluation.applied_reachable,
    detail: evaluation.detail || null,
    commit: null,
    pushed: false,
    remote_ref: null,
  };
}

// The bucket a row lands in, by construction: evidence (redacted), published (pushed), or everything
// else that is sealed and accounted for (handled). `pushed + handled + redacted === original` has to
// hold before the ledger step may run.
function bucketOf(evaluation: Evaluation): Bucket {
  if (evaluation.outcome === 'conflict' || evaluation.outcome === 'unknown_authorization'
      || evaluation.outcome === 'missing_object' || evaluation.outcome === 'illegal_path'
      || evaluation.outcome.startsWith('guardrail_')) return 'redacted';
  // A commit to a vault without a remote is published locally and accounted as handled, not pushed.
  return evaluation.outcome === 'commit' ? 'pushed' : 'handled';
}

function count(report: V66MigrationReport, bucket: Bucket): void {
  if (bucket === 'pushed') report.accounting.pushed += 1;
  else if (bucket === 'redacted') report.accounting.redacted += 1;
  else report.accounting.handled += 1;
}

async function migrateV66(options: V66MigrationOptions, execute: boolean): Promise<V66MigrationReport> {
  const startedAt = new Date().toISOString();
  const dbPath = resolve(options.dbPath);
  const root = migrationRootFor(dbPath);
  const report: V66MigrationReport = {
    tool: 'tycho wiki migrate-v66',
    version: { from: 65, to: 66 },
    db_path: dbPath,
    journal_dir: root,
    status: execute ? 'done' : 'planned',
    dry_run: !execute,
    started_at: startedAt,
    ended_at: startedAt,
    schema_version: null,
    from_schema_version: null,
    ledger: { proposal_rows: 0, vaults: 0, grants: 0, projects: 0 },
    listing: [],
    grants: [],
    vaults: [],
    convergence: [],
    accounting: { original: 0, pushed: 0, handled: 0, redacted: 0, local: 0 },
    blocked: null,
    warnings: [],
  };
  const finish = (): V66MigrationReport => {
    report.ended_at = new Date().toISOString();
    return report;
  };
  if (!existsSync(dbPath)) {
    report.status = 'unsupported';
    report.warnings.push(`账本不存在：${dbPath}`);
    return finish();
  }
  const ledger = await readStoppedLedger(dbPath);
  const stale = readBlocked(root);
  if (stale) report.blocked = { reason: stale.reason, at: stale.at };
  report.schema_version = ledger.schemaVersion;
  report.from_schema_version = ledger.schemaVersion;
  report.ledger = {
    proposal_rows: ledger.proposals.length, vaults: ledger.vaults.length, grants: ledger.grants.length, projects: ledger.projects.size,
  };
  report.accounting.original = ledger.proposals.length;
  const parsedVersion = parseSchemaVersion(ledger.schemaVersion);
  if (isPostV66Supported(ledger.schemaVersion, ledger.supportedSchemaVersion)) {
    // Already at v66 or a newer supported schema (e.g. v67/v68): the only work left is a convergence an
    // earlier run was interrupted in. It writes nothing when everything agrees, and the ledger's
    // actual on-disk version is the fact the operator reads either way.
    const convergedResult = execute
      ? await convergeVaults(options, ledger.migrationCommits, ledger.vaults, ledger.pageCounts, root)
      : { entries: [] as V66Convergence[], openedLedger: false };
    const converged = convergedResult.entries;
    const currentVersion = convergedResult.openedLedger
      ? (await readStoppedLedger(dbPath)).schemaVersion ?? ledger.schemaVersion
      : ledger.schemaVersion;
    report.schema_version = currentVersion;
    const versionLabel = currentVersion === null ? `v${TARGET_SCHEMA_VERSION}` : `v${currentVersion}`;
    report.convergence = converged;
    const owed = converged.filter((entry) => entry.action === 'converged').length;
    const frozen = converged.filter((entry) => entry.action === 'unavailable');
    if (execute && frozen.length > 0) {
      // The ledger is at or past v66 and stays there; what is left undone is a vault's index and
      // pointers. Saying "done" here would tell the operator the upgrade finished when a project's
      // default read still answers the old tree — so the run names the work that is still owed and
      // exits non-zero (`cli/wiki.ts`), while still reporting the actual version that is on disk.
      report.status = 'needs_convergence';
      report.warnings.push(`账本已经是 ${versionLabel}，但有 ${frozen.length} 个知识库的索引与发布指针这次没能收敛：修好后重跑 tycho wiki migrate-v66`);
    } else if (execute && owed > 0) {
      report.status = 'done';
      report.warnings.push(`账本已经是 ${versionLabel}：这次只补齐了 ${owed} 个知识库的页面索引与发布指针（上一次收尾被打断过）`);
    } else {
      report.status = 'already_migrated';
      report.warnings.push(`账本已经是 ${versionLabel}，没有可迁移的提案流程`);
    }
    frozen.forEach((entry) => report.warnings.push(`知识库 ${entry.vault_id} 的索引没能收敛：${entry.detail ?? ''}`));
    return finish();
  }
  if (ledger.schemaVersion !== SOURCE_SCHEMA_VERSION) {
    report.status = 'unsupported';
    if (parsedVersion !== null && parsedVersion > ledger.supportedSchemaVersion) {
      report.warnings.push(`这个账本版本是 v${parsedVersion}，高于当前程序支持的 v${ledger.supportedSchemaVersion}：拒绝操作，请升级程序后再试`);
    } else {
      report.warnings.push(`这个账本版本是 ${ledger.schemaVersion ?? '未知'}：v66 迁移只接 v65，先让服务或升级流程把它带到 v65`);
    }
    return finish();
  }
  const vaultById = new Map(ledger.vaults.map((vault) => [String(vault.id), vault]));
  report.grants = ledger.grants.map((grant) => planGrant(vaultById.get(String(grant.vault_id)), grant, ledger.projects.has(String(grant.project_id))));
  report.vaults = ledger.vaults.map((vault) => checkVault(vault));
  const scan = await loadScan();

  // A vault that cannot carry a Git commit, with at least one pending proposal, stops the offline run.
  // `pending` is judged conservatively: without a repository the row cannot be shown to be
  // ineligible, and dropping `wiki_proposal` after a failed publish is exactly what must not happen.
  const failing = report.vaults.filter((check) => !check.usable
    && ledger.proposals.some((row) => String(row.vault_id) === check.vault_id && String(row.status) === 'pending'));
  if (execute && failing.length > 0) {
    ensureProtectedDir(root);
    const reason = failing.map((check) => `${check.vault_id}：${check.error}`).join('；');
    for (const row of ledger.proposals) {
      const check = report.vaults.find((each) => each.vault_id === String(row.vault_id));
      sealProposal(root, row, {
        sealed_by: 'offline',
        outcome: String(row.status) === 'pending' ? 'vault_unavailable' : 'disposition',
        detail: check?.error ?? null,
        bucket: 'handled',
      });
      report.accounting.handled += 1;
    }
    const at = new Date().toISOString();
    writeBlocked(root, {
      at, reason, vault_id: failing[0]!.vault_id,
      eligible_rows: ledger.proposals.filter((row) => String(row.status) === 'pending').length,
    });
    report.status = 'aborted';
    report.blocked = { reason, at };
    report.warnings.push('远端或工作副本不可用，账本保持 v65、wiki_proposal 一行没动，提案正文已封存到迁移日志');
    return finish();
  }

  const plannedPaths = new Map<string, string>();
  if (execute) ensureProtectedDir(root);
  for (const row of ledger.proposals) {
    const vault = vaultById.get(String(row.vault_id));
    const check = report.vaults.find((each) => each.vault_id === String(row.vault_id));
    const ref = proposalMarker(String(row.id));
    if (!vault || !check) {
      report.listing.push(planView(row, ref, verdict('missing_object', 'missing_object', '账本里找不到这条提案的知识库')));
      count(report, 'handled');
      continue;
    }
    const known = root === null ? null : readJournalEntry(root, opaqueProposalId(String(row.id)));
    const claimed = check.usable && check.head !== null && String(row.status) === 'pending'
      ? claimCommit(vault.repo_path, ref, known?.commit ?? null, check.head)
      : null;
    const context: EvaluateContext = {
      vault, check, grants: ledger.grants, projects: ledger.projects, scan,
      localOnly: options.localOnly === true, plannedPaths, claimed,
    };
    const evaluation = evaluateRow(row, context);
    const plan = planView(row, ref, evaluation);
    plan.title = safeTitle(scan, String(row.title));
    report.listing.push(plan);

    if (!execute) {
      if (evaluation.executable) plannedPaths.set(`${vault.id}\u0000${plan.path}`, ref);
      count(report, bucketOf(evaluation));
      continue;
    }

    const bucket = bucketOf(evaluation);
    const entry = sealProposal(root, row, {
      sealed_by: 'offline',
      summary: plan.title ?? ref,
      outcome: evaluation.outcome,
      detail: evaluation.detail || null,
      base_blob: evaluation.base_blob,
      bucket,
    });
    if (evaluation.executable) {
      if (claimed === null) {
        const made = commitPage(vault.repo_path, row, entry);
        entry.commit = made.sha;
        entry.parent_sha = made.parent;
        // The tree this row's successors are judged against has moved.
        check.head = made.sha;
      } else {
        // A rerun claims the commit an earlier run already made and verified. It still has to record
        // which commit that one extends: the audit row is what makes a commit readable in history, and
        // a claimed commit whose parent was lost with the journal would be a root nobody can place.
        // Read from Git — the object is the authority, not the journal whose write is what crashed.
        entry.commit = claimed;
        entry.parent_sha = commitParent(vault.repo_path, claimed);
      }
      writeJournalEntry(root, entry);
      plan.commit = entry.commit;
      if (evaluation.needs_push && vault.remote_url !== null) {
        const pushed = pushAndVerify(vault.repo_path, String(vault.remote_url), String(vault.branch), entry.commit!);
        if (!pushed.ok) {
          entry.pushed = false;
          entry.detail = pushed.error;
          entry.bucket = 'handled';
          writeJournalEntry(root, entry);
          const at = new Date().toISOString();
          writeBlocked(root, { at, reason: `${vault.id}：${pushed.error}`, vault_id: String(vault.id), eligible_rows: 1 });
          report.status = 'aborted';
          report.blocked = { reason: pushed.error, at };
          report.warnings.push('推送核验失败，账本保持 v65、wiki_proposal 一行没动，已提交的正文留在本地提交与迁移日志里');
          count(report, 'handled');
          return finish();
        }
        entry.pushed = true;
        entry.remote_ref = pushed.remote_ref;
        entry.remote_url = String(vault.remote_url);
        entry.branch = String(vault.branch);
        entry.bucket = 'pushed';
        writeJournalEntry(root, entry);
        plan.pushed = true;
        plan.remote_ref = pushed.remote_ref;
      } else {
        entry.bucket = 'handled';
        writeJournalEntry(root, entry);
        if (evaluation.outcome === 'local_commit') report.accounting.local += 1;
      }
      plannedPaths.set(`${vault.id}\u0000${plan.path}`, ref);
    } else if (bucket === 'redacted') {
      writeArchiveEntry(root, archiveOf(row, evaluation));
    }
    count(report, bucket);
  }

  // Close the accounting before the ledger step may run: every original row is exactly one bucket.
  if (report.accounting.pushed + report.accounting.handled + report.accounting.redacted !== report.accounting.original) {
    throw new Error(`v66 迁移对账不平：原 ${report.accounting.original} 条，已推送 ${report.accounting.pushed}、已处理 ${report.accounting.handled}、脱敏留证 ${report.accounting.redacted}`);
  }
  if (!execute) {
    if (report.accounting.pushed > 0) report.warnings.push(`${report.accounting.pushed} 条待提交提案会在执行时自动提交并推送`);
    if (report.accounting.redacted > 0) report.warnings.push(`${report.accounting.redacted} 条冲突/异常/护栏拒绝的行会脱敏留证，正文封存在迁移日志的 journal/ 下`);
    if (report.accounting.handled > 0) report.warnings.push(`${report.accounting.handled} 条留在待处置清单：原状态处置、无远端未给标志或仓库不可用，正文封存`);
    return finish();
  }

  report.warnings.push(`迁移日志：${root}`);
  if (report.accounting.redacted > 0) report.warnings.push(`${report.accounting.redacted} 条冲突/异常/护栏拒绝的行只有脱敏留证，正文封存在该目录的 journal/ 下`);
  if (report.accounting.handled > 0) report.warnings.push(`${report.accounting.handled} 条未发布（原状态处置、无远端待处置或离线未覆盖），正文封存`);
  clearBlocked(root);
  const { Db } = await import('./db.ts');
  const db = new Db(dbPath, false, { ...(options.hooks ?? {}) }, options.projectHome
    ? { projectHome: options.projectHome, log: options.log }
    : { log: options.log });
  db.close();
  // The schema switch is done and the commits are made and verified; re-read the actual ledger
  // version on disk (e.g. v68 when running on a v68 binary) and converge every vault's page index
  // and published pointers (`convergeVaults`).
  const after = await readStoppedLedger(dbPath);
  const convergedResult = await convergeAfterStep(options, root, after);
  report.schema_version = convergedResult.schemaVersion;
  report.convergence = convergedResult.entries;
  report.blocked = null;
  const landedLabel = report.schema_version === null ? `v${TARGET_SCHEMA_VERSION}` : `v${report.schema_version}`;
  report.warnings.push(
    report.schema_version === TARGET_SCHEMA_VERSION
      ? '账本已在一笔事务里安装 v66：wiki_proposal 与旧列已删除，wiki_commit 已回填'
      : `账本已升级至 ${landedLabel}（含 v66 单轨 Wiki 迁移：wiki_proposal 与旧列已删除，wiki_commit 已回填）`,
  );
  const converged = report.convergence.filter((entry) => entry.action === 'converged');
  const frozen = report.convergence.filter((entry) => entry.action === 'unavailable');
  // The schema switch succeeded — that is what the reported version says — but a run that could not
  // finish its own tail is not a finished upgrade: the default read would still answer the old tree.
  // It names the work that is still owed and exits non-zero rather than reporting success.
  report.status = frozen.length > 0 ? 'needs_convergence' : 'done';
  if (converged.length > 0) {
    report.warnings.push(`${converged.length} 个知识库的页面索引与发布指针已收敛到这次核验过的新提交；默认读路径无需先跑巡检`);
  }
  if (frozen.length > 0) {
    report.warnings.push(`有 ${frozen.length} 个知识库的索引与发布指针这次没能收敛，升级还没收尾：修好后重跑 tycho wiki migrate-v66`);
  }
  frozen.forEach((entry) => report.warnings.push(`知识库 ${entry.vault_id} 的索引没能收敛：${entry.detail ?? ''}`));
  (options.log ?? (() => {}))(`v65 → v66 迁移${report.status === 'done' ? '完成' : '已升级但收尾未完成'}：原 ${report.accounting.original} 条提案，推送 ${report.accounting.pushed}、已处理 ${report.accounting.handled}、脱敏留证 ${report.accounting.redacted}`);
  return finish();
}

// Pre-flight: enumerates every proposal row ordered `(vault_id, path, created_at, id)` and prints
// nothing but identities, digests and classifications. It touches neither the ledger nor Git
// (`git --no-optional-locks` for every read).
export async function planV66Migration(options: V66MigrationOptions): Promise<V66MigrationReport> {
  return migrateV66({ ...options, dryRun: true }, false);
}

// Execute: seals every row into the protected journal, carries every authorized pending row into Git
// (commit, fast-forward push, then reads the remote ref back), archives what it refuses, and only then
// lets the ledger's one transaction install v66. A remote failure aborts at the v65 ledger with the
// journal kept and a marker that keeps a later service start from dropping the table behind the
// operator's back.
export async function runV66Migration(options: V66MigrationOptions): Promise<V66MigrationReport> {
  if (options.dryRun === true) return migrateV66({ ...options, dryRun: true }, false);
  return migrateV66(options, true);
}

// A human-readable form of the report for the CLI without `--json`: Chinese, redacted, one line per
// row. It never prints a body: only the reference, the classification and a digest.
export function formatV66MigrationReport(report: V66MigrationReport): string[] {
  const from = report.from_schema_version ?? '未知';
  const at = report.schema_version ?? '未知';
  const atLabel = report.schema_version === null ? '未知版本' : `v${report.schema_version}`;
  const status: Record<V66MigrationReport['status'], string> = {
    planned: '预检完成（未改账本、未改 Git）',
    done: `执行完成，账本已是 ${atLabel}，收尾也已收好`,
    aborted: '已中止：账本保持 v65，wiki_proposal 未删',
    already_migrated: `账本已是 ${atLabel}，没有欠账`,
    needs_convergence: `账本已是 ${atLabel}，但收尾没做完：还有知识库的索引与发布指针没收敛`,
    unsupported: '这个账本不能这样迁移',
  };
  const versions = from === at ? `版本 ${at}` : `版本 ${from} → ${at}`;
  const lines: string[] = [
    `tycho wiki migrate-v66：${status[report.status]}`,
    `账本 ${report.db_path}（${versions}）；原 wiki_proposal ${report.accounting.original} 条，知识库 ${report.ledger.vaults} 个，授权 ${report.ledger.grants} 条`,
    `对账：已推送 ${report.accounting.pushed} + 已处理 ${report.accounting.handled} + 脱敏留证 ${report.accounting.redacted} = ${report.accounting.original}`,
    `迁移日志：${report.journal_dir ?? '（不可用）'}`,
  ];
  if (report.blocked) lines.push(`中止原因：${report.blocked.reason}`);
  for (const check of report.vaults) {
    lines.push(`知识库 ${check.vault_id}：${check.usable ? '工作副本干净、分支与远端都可快进' : `不可用——${check.error}`}（${check.repo_path}，远端 ${check.remote_url ?? '无'}）`);
  }
  for (const entry of report.convergence) {
    const what = entry.action === 'converged'
      ? `已收敛到 ${entry.commit.slice(0, 8)}（索引 ${entry.index_pages} 页${entry.push_recorded ? '，已记推送回执' : ''}${entry.published_before === null ? '' : `，原发布提交 ${entry.published_before.slice(0, 8)}`}）`
      : entry.action === 'already_converged' ? '索引与发布指针已经是这次的新提交，不用动' : `没能收敛：${entry.detail ?? ''}`;
    lines.push(`  ${entry.action} 知识库 ${entry.vault_id}${what}`);
  }
  for (const grant of report.grants) {
    lines.push(`授权 ${grant.vault_id}/${grant.project_id}：可写前缀 ${JSON.stringify(grant.write_path_prefixes)}（${grant.outcome}${grant.corrections.length ? '；' + grant.corrections.join('；') : ''}）`);
  }
  for (const row of report.listing) {
    const title = row.title === null ? '（标题已脱敏）' : row.title;
    const tail = row.commit ? ` → ${row.commit}${row.pushed ? '（已推送并核验）' : '（仅本地）'}` : '';
    lines.push(`  ${row.outcome} ${row.ref} ${row.path}「${title}」${row.detail ? '：' + row.detail : ''}${tail}`);
  }
  for (const warning of report.warnings) lines.push(`注意：${warning}`);
  return lines;
}
