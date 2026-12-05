// Git-backed LLM Wiki subsystem (end-state architecture):
// - Registers Git Markdown Wiki vaults with pinned `published_commit` snapshots (reads directly
//   from Git objects via `git ls-tree` / `git show <commit>:<path>`, never dirty working trees).
// - Explicit per-project authorization (`wiki_grant`) with optional pinned commit & propose right.
// - Native SQLite FTS5 search index with CJK/Latin hybrid tokenization, `search_phrases`, and
//   coverage floor (`service/search-index.ts`).
// - Incremental lint over changed pages + 1-hop backlinks + Guardrail authority reconciliation.
// - Safe Worker/Router proposals (`wiki_proposal`) enforcing CAS (`base_commit` + `base_mutation_version`)
//   and hard preservation of human-locked sections (`## My Notes` / `<!-- tycho:human-locked -->`).
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { runGitProcess } from './git-process.ts';
import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import { t } from '../shared/i18n.ts';
import { FtsIndex, defaultMinCoverage, rrfFuse, tokenizeQueryTerms } from './search-index.ts';
import {
  findViolatedHumanLockedSection,
  inheritWikiFrontmatter,
  isGitHubHttpsUrl,
  isGlobalWikiPage,
  wikiProjectMatches,
  wikiPageReadableByProject,
  wikiPageVisibleToProject,
  wikiCitation,
  WIKI_BOUNDARY_FIELDS,
  WIKI_FORK_CONFLICT_MARK,
  type WikiFrontmatter,
  type WikiWriteGovernance,
  type WikiWritePolicy,
  normalizeWikiDefaultAccess,
  normalizeWikiPathPrefixes,
  normalizeWikiRemoteUrl,
  parseWikiMarkdown,
  wikiPathMatchesPrefixes,
  wikiPathRoom,
  wikiProjectReachesPath,
  withWikiFrontmatter,
  type ParsedWikiMarkdown,
  type WikiApprovalResult,
  type WikiBoundaryField,
  type WikiLoading,
  type WikiWriteWarning,
  type WikiDefaultAccess,
  type WikiGrant,
  type WikiLintIssue,
  type WikiLintReport,
  type WikiPage,
  type WikiPageStatus,
  type WikiPatrolReport,
  type WikiPatrolVaultResult,
  type WikiProposal,
  type WikiProposalStatus,
  type WikiVault,
} from '../shared/wiki.ts';

const MAX_NAME_CHARS = 120;
const MAX_DESC_CHARS = 600;
const MAX_CONTENT_BYTES = 256 * 1024;
const COMMIT_HEX = /^[0-9a-f]{7,40}$/i;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,120}$/;
// How many `(repo_path, commit)` answers the Markdown-path memory keeps. A commit is immutable,
// so an answer can never go stale; the bound is only about how many vaults and commits one
// process is asked about over its life.
const REMEMBERED_COMMIT_PATHS = 32;
// How many `(vault, commit)` pinned page-metadata indexes one process keeps. A commit is
// immutable, so a remembered answer can never go stale either; least recently used goes first.
// Earlier cache files could have been built from an untyped tree object, or without a page's
// byte count.
const PINNED_INDEX_VERSION = 5;
const REMEMBERED_PINNED_INDEXES = 32;
// How many page paths one `git cat-file --batch` call may ask for. Each answer carries a whole
// blob and a Wiki page may be up to `MAX_CONTENT_BYTES`, so a cold batch is chunked rather than
// trusting that every page is small; `PINNED_BATCH_BUFFER_BYTES` is what one chunk may hold.
const PINNED_BATCH_PATHS = 128;
const PINNED_BATCH_BUFFER_BYTES = 64 * 1024 * 1024;

const SECRET_PATTERNS: { pattern: RegExp; what: string }[] = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: '私钥' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/, what: 'Bearer 令牌' },
  { pattern: /\b(?:sk|ghp|gho|glpat)[-_][A-Za-z0-9_-]{20,}/, what: '访问令牌' },
  { pattern: /\bTYCHO_[A-Z0-9_]*(?:TOKEN|SECRET|KEY|MATERIALS)\b\s*[=:]/, what: '环境变量里的 tycho 令牌' },
];

export function assertNoWikiSecrets(text: string, where: string): void {
  for (const { pattern, what } of SECRET_PATTERNS) {
    if (pattern.test(text)) throw new InputError(`${where}里像是有${what}：凭据不能写入 Wiki，删掉后再提交`);
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// `git` names a path with `/` separators; the index says the same path with `\` when it was
// written on Windows. One normalization, used by the SQL prefix predicate (`sqlPathPrefixClause`
// spells the same two steps), by the pinned-commit page index and by the completion menu, so the
// three agree on which path is which (`shared/wiki.ts` `wikiPathMatchesPrefixes` does the same).
export const normalizeRepoPath = (path: string): string => path.replace(/\\/g, '/').replace(/^\/+/, '');

function redactToken(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}

async function withWikiGitEnv<T>(
  remoteUrl: string | null | undefined,
  githubToken: string | null | undefined,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    SSH_ASKPASS_REQUIRE: 'never',
  };
  if (!githubToken || !isGitHubHttpsUrl(remoteUrl)) {
    return fn(baseEnv);
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'tycho-wiki-git-'));
  const isWin = process.platform === 'win32';
  const askpassPath = join(scratchDir, isWin ? 'git-askpass.cmd' : 'git-askpass.sh');
  const script = isWin
    ? '@echo off\r\necho %~1 | findstr /I "github.com" >nul\r\nif not %errorlevel%==0 exit /b 0\r\necho %~1 | findstr /I "username" >nul\r\nif %errorlevel%==0 (\r\n  echo x-access-token\r\n) else (\r\n  echo %TYCHO_GITHUB_TOKEN%\r\n)\r\n'
    : '#!/bin/sh\ncase "$1" in\n  *[Gg][Ii][Tt][Hh][Uu][Bb].[Cc][Oo][Mm]*)\n    case "$1" in\n      *[Uu]sername*) printf \'%s\\n\' \'x-access-token\' ;;\n      *) printf \'%s\\n\' "$TYCHO_GITHUB_TOKEN" ;;\n    esac\n    ;;\n  *) exit 0 ;;\nesac\n';
  const cleanup = () => rmSync(scratchDir, { recursive: true, force: true });
  try {
    writeFileSync(askpassPath, script, { mode: 0o700 });
    if (!isWin) chmodSync(askpassPath, 0o700);
    return await fn({
      ...baseEnv,
      TYCHO_GITHUB_TOKEN: githubToken,
      GIT_ASKPASS: askpassPath,
    });
  } finally {
    cleanup();
  }
}

async function runGit(repoPath: string | null, args: readonly string[], env?: NodeJS.ProcessEnv, secret?: string | null, raw = false, signal?: AbortSignal): Promise<string> {
  try {
    const fullArgs = repoPath ? ['-C', repoPath, '--literal-pathspecs', ...args] : [...args];
    const { stdout: output } = await runGitProcess(fullArgs, {
      signal,
      maxBuffer: 16 * 1024 * 1024,
      ...(env ? { env } : {
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          SSH_ASKPASS_REQUIRE: 'never',
        },
      }),
    });
    return raw ? output : output.trimEnd();
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr?.toString('utf8') ?? '';
    const detail = (stderr || e.message || String(err)).trim();
    throw new InputError(redactToken(`Git 操作失败（git ${args.slice(0, 3).join(' ')}）：${detail}`, secret));
  }
}

// One `git cat-file --batch` process answers a whole batch of `<commit>:<path>` blobs. `runGit`
// above cannot feed stdin, so this is the one place a git call is written to. It reads bytes, not
// text: the protocol states each answer's size in bytes, which a JS string's `length` does not
// give for anything but ASCII.
function snapshotGit(repo: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', repo, ...args], {
      encoding: 'buffer', maxBuffer: PINNED_BATCH_BUFFER_BYTES, windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(new InputError('无法读取 Wiki 固定提交，请检查知识库是否可用'));
      else resolve(stdout);
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

// One answer per spec, in the order they were asked: a hit is `<sha> <type> <size>\n<blob>\n`
// and a miss is `<spec> missing\n`. A hit does not echo the spec, so position is what pairs an
// answer with its request; parsing by position is also what keeps a path with spaces in it
// working.
function parseBatchAnswers(out: Buffer, specs: readonly string[]): (string | null)[] {
  const answers: (string | null)[] = [];
  let at = 0;
  for (let index = 0; index < specs.length; index += 1) {
    const newline = out.indexOf(0x0a, at);
    if (newline < 0) throw new InputError('git cat-file --batch 的回答不完整：少了第 ' + String(index + 1) + ' 条');
    const header = out.toString('utf8', at, newline);
    if (header.endsWith(' missing')) {
      answers.push(null);
      at = newline + 1;
      continue;
    }
    const [, , sizeText] = header.split(' ');
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) throw new InputError(`git cat-file --batch 的回答认不出来：${header}`);
    const start = newline + 1;
    const end = start + size;
    if (end > out.length) throw new InputError('git cat-file --batch 的回答不完整：内容被截断');
    answers.push(out.toString('utf8', start, end));
    at = end + 1;
  }
  return answers;
}

function normalizeBranch(raw: unknown, fallback = 'main'): string {
  const b = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : fallback;
  if (!BRANCH_NAME_RE.test(b) || b.includes('..') || b.startsWith('-') || b.startsWith('/') || b.endsWith('/')) {
    throw new InputError(`分支名不合法：${b}`);
  }
  return b;
}

function safeWikiRelativePath(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || !cleaned.toLowerCase().endsWith('.md')) {
    throw new InputError(`Wiki 页面路径必须是仓库内合法的 .md 相对路径：${raw}`);
  }
  const norm = normalize(cleaned).replace(/\\/g, '/');
  if (norm.startsWith('..') || isAbsolute(norm) || norm.startsWith('raw/') ||
      /[\u0000-\u001f\u007f:]/.test(norm) || norm.split('/').some(segment => /^\.git$/i.test(segment) || /[. ]$/.test(segment))) {
    throw new InputError(`Wiki 页面路径越界：${raw}`);
  }
  return norm;
}

// The SQL spelling of `wikiPathMatchesPrefixes` (`shared/wiki.ts`): one place writes this
// predicate, so a list of pages and a count of pages can never disagree about which paths a
// grant covers. Returns null when no prefix is given, which is `wikiPathMatchesPrefixes`'s
// "every path"; otherwise the caller adds it to its own `WHERE`. The prefix is a bound
// parameter, so no path character is a wildcard.
//
// The page's path is normalized first — backslashes to slashes, then leading slashes away —
// exactly as `wikiPathMatchesPrefixes` does; SQLite spells the same two steps
// `replace(path, '\', '/')` (the literal backslash needs no escape in SQL, only in this
// template) and `ltrim(..., '/')`. `instr(norm, prefix) = 1` is exactly `startsWith(prefix)`
// and `norm = prefix` is exactly equality; unlike `substr(norm, 1, length(prefix))` neither
// depends on JS and SQLite agreeing on what the length of the prefix is.
function sqlPathPrefixClause(prefixes: readonly string[], params: (string | number)[]): string | null {
  const normPath = `ltrim(replace(path, '\\', '/'), '/')`;
  const clauses: string[] = [];
  for (const prefix of prefixes) {
    if (prefix.endsWith('/')) clauses.push(`instr(${normPath}, ?) = 1`);
    else clauses.push(`${normPath} = ?`);
    params.push(prefix);
  }
  return clauses.length === 0 ? null : `(${clauses.join(' OR ')})`;
}

// The SQL spelling of the room half of `wikiProjectReachesPath` (`shared/wiki.ts`), beside the
// prefix clause because a page listed and a page read must be decided by the same rule: a path
// under `projects/<room>/` is that room's project's own, and no grant reaches past it. The three
// conditions are `wikiPathRoom`'s — the path is normalized, a path that does not start with
// `projects/` has no room, and one whose room segment is not followed by a `/` is a file beside
// the rooms, not inside one — and `instr` keeps a `%` or `_` in a project id from being a wildcard.
const PROJECTS_PREFIX = 'projects/';

function sqlProjectRoomClause(projectId: string, params: (string | number)[]): string {
  const normPath = `ltrim(replace(path, '\\', '/'), '/')`;
  params.push(`${PROJECTS_PREFIX}${projectId}/`);
  return `(instr(${normPath}, '${PROJECTS_PREFIX}') != 1`
    + ` OR instr(substr(${normPath}, ${PROJECTS_PREFIX.length + 1}), '/') = 0`
    + ` OR instr(${normPath}, ?) = 1)`;
}

interface VaultRow {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  description: string;
  repo_path: string;
  remote_url: string | null;
  branch: string;
  auto_push: number;
  default_access: string | null;
  default_path_prefixes_json: string | null;
  published_commit: string | null;
  last_synced_at: string | null;
  sync_error: string | null;
  last_pushed_commit: string | null;
  push_error: string | null;
  last_patrol_at: string | null;
  last_patrol_issues: number | null;
  last_patrol_summary: string | null;
  is_default: number;
  default_write_policy: string;
  write_rules_json: string;
}

interface GrantRow {
  vault_id: string;
  project_id: string;
  created_at: string;
  pinned_commit: string | null;
  can_propose: number;
  path_prefixes_json: string | null;
  read_all_rooms: number;
  granted_by: string;
}

interface PageRow {
  vault_id: string;
  page_id: string;
  path: string;
  title: string;
  summary: string;
  body: string;
  owner: string;
  scope: string;
  status: WikiPageStatus;
  review_after: string | null;
  superseded_by: string | null;
  search_phrases_json: string;
  sources_json: string;
  links_json: string;
  locked_sections_json: string;
  content_sha256: string;
  commit_sha: string;
  mutation_version: number;
  dirty: number;
  updated_at: string;
  loading: WikiLoading;
  projects_json: string | null;
  machines_json: string | null;
}

type PageIdentity = Pick<PageRow, 'vault_id' | 'page_id' | 'path' | 'content_sha256' | 'commit_sha' | 'loading' | 'projects_json' | 'machines_json'>;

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
  status: WikiProposalStatus;
  status_reason: string | null;
  decided_at: string | null;
  decided_by: string | null;
  applied_commit: string | null;
}

function parsePrefixJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

const baseVault = (row: VaultRow): WikiVault => ({
  id: row.id,
  created_at: row.created_at,
  updated_at: row.updated_at,
  name: row.name,
  description: row.description,
  repo_path: row.repo_path,
  remote_url: row.remote_url ?? null,
  branch: row.branch,
  auto_push: row.auto_push === 1,
  default_access: row.default_access === 'all_projects' ? 'all_projects' : 'granted_only',
  default_path_prefixes: parsePrefixJson(row.default_path_prefixes_json),
  published_commit: row.published_commit,
  last_synced_at: row.last_synced_at,
  sync_error: row.sync_error,
  last_pushed_commit: row.last_pushed_commit ?? null,
  push_error: row.push_error ?? null,
  last_patrol_at: row.last_patrol_at ?? null,
  last_patrol_issues: row.last_patrol_issues ?? 0,
  last_patrol_summary: row.last_patrol_summary ?? null,
  is_default: row.is_default === 1,
});

// The ordered directory rules a vault's writes follow, as its column holds them.
function parseWriteRules(raw: string | null): { prefix: string; policy: WikiWritePolicy }[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { prefix?: unknown; policy?: unknown }[];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((rule) => typeof rule?.prefix === 'string' && rule.prefix
      ? [{ prefix: rule.prefix, policy: rule.policy === 'auto_commit' ? 'auto_commit' as const : 'propose' as const }]
      : []);
  } catch {
    return [];
  }
}

const grantOf = (row: GrantRow): WikiGrant => ({
  vault_id: row.vault_id,
  project_id: row.project_id,
  created_at: row.created_at,
  pinned_commit: row.pinned_commit,
  can_propose: row.can_propose === 1,
  path_prefixes: parsePrefixJson(row.path_prefixes_json),
  read_all_rooms: row.read_all_rooms === 1,
  granted_by: row.granted_by,
});

const basePage = (row: PageRow): WikiPage => ({
  vault_id: row.vault_id,
  page_id: row.page_id,
  path: row.path,
  title: row.title,
  summary: row.summary,
  body: row.body,
  owner: row.owner,
  scope: row.scope,
  status: row.status,
  review_after: row.review_after ?? null,
  superseded_by: row.superseded_by ?? null,
  search_phrases: JSON.parse(row.search_phrases_json) as string[],
  sources: JSON.parse(row.sources_json) as string[],
  links: JSON.parse(row.links_json) as string[],
  locked_sections: JSON.parse(row.locked_sections_json) as string[],
  content_sha256: row.content_sha256,
  commit_sha: row.commit_sha,
  mutation_version: row.mutation_version,
  dirty: row.dirty === 1,
  updated_at: row.updated_at,
});

const proposalOf = (row: ProposalRow): WikiProposal => ({ ...row });

export interface WikiSearchHit {
  vault_id: string;
  vault_name: string;
  page_id: string;
  path: string;
  title: string;
  summary: string;
  owner: string;
  scope: string;
  status: WikiPageStatus;
  commit_sha: string;
  score: number;
  coverage: number;
}

// One page as a completion menu needs it: what names it and where it is read, never the body.
// `listPages` reads every page's full text; a menu that only lists pages must not.
export interface WikiPageRef extends WikiFrontmatter {
  review_after?: string | null;
  page_id: string;
  path: string;
  title: string;
  summary: string;
  status: WikiPageStatus;
  commit_sha: string;
  // How much text the page carries, in bytes of its body: the same number the brief's budget is
  // spent on, and the same one a reader shows. Counted inside SQLite for the index readers, so a
  // menu that only lists pages still never parses a body.
  bytes: number;
}

// A page reference out of the live page index, which also holds the content digest of the bytes
// it was indexed from: a caller that only fingerprints a page — a context asking whether the
// resident set it holds still holds — never reads a body either.
export interface WikiPageDigestRef extends WikiPageRef {
  content_sha256: string;
}

export interface WikiOptions {
  dataDir?: string;
  githubToken?: () => string | null;
}

interface PolicyInput { defaultWritePolicy?: unknown; writeRules?: unknown }

type CreateVaultInput = PolicyInput & { name: unknown; repo_path?: unknown; remote_url?: unknown; branch?: unknown; description?: unknown; auto_push?: unknown; default_access?: unknown; default_path_prefixes?: unknown; is_default?: unknown; autoSync?: boolean };

function parsePolicy(input: PolicyInput, current: WikiWriteGovernance): WikiWriteGovernance {
  const policyOf = (value: unknown): WikiWritePolicy => {
    if (value !== 'propose' && value !== 'auto_commit') throw new InputError('Wiki 写策略只能选 propose 或 auto_commit');
    return value;
  };
  const defaultWritePolicy = input.defaultWritePolicy === undefined ? current.defaultWritePolicy : policyOf(input.defaultWritePolicy);
  if (input.writeRules === undefined) return { defaultWritePolicy, writeRules: current.writeRules };
  if (!Array.isArray(input.writeRules)) throw new InputError('Wiki 写规则需要目录前缀与策略列表');
  const writeRules = input.writeRules.map(rule => {
    if (!rule || typeof rule.prefix !== 'string') throw new InputError('Wiki 写规则缺少目录前缀');
    const prefixes = normalizeWikiPathPrefixes([rule.prefix]);
    if (prefixes.length !== 1) throw new InputError('Wiki 写规则需要具体前缀，全库请设置默认策略');
    return { prefix: prefixes[0]!, policy: policyOf(rule.policy) };
  });
  return { defaultWritePolicy, writeRules };
}

function requiresWikiBoundary(path: string): boolean {
  return wikiPathRoom(path) === null && !path.startsWith('raw/') && !/(?:^|\/)(schema|index|log|readme)\.md$/i.test(path);
}

function missingWikiFrontmatter(path: string, page: Pick<WikiPage, WikiBoundaryField>): WikiWriteWarning | undefined {
  if (!requiresWikiBoundary(path)) return;
  const missing_fields = WIKI_BOUNDARY_FIELDS.filter(key => !page[key].trim());
  if (missing_fields.length > 0) {
    return { code: 'missing_frontmatter', missing_fields,
      message: t('know.wiki.lintMissingFrontmatter', { fields: missing_fields.join(t('know.listSep')) }) };
  }
}

function normalizeWikiBoundary(path: string, parsed: ParsedWikiMarkdown, old: ParsedWikiMarkdown | null, actor: string) {
  const room = wikiPathRoom(path);
  const fields: Partial<Record<WikiBoundaryField, string>> = {};
  const clears: WikiBoundaryField[] = [];
  if (room !== null) {
    if (!parsed.owner) fields.owner = old?.owner || actor || 'router';
    if (!parsed.scope) fields.scope = room;
  } else if (requiresWikiBoundary(path)) {
    for (const key of WIKI_BOUNDARY_FIELDS) {
      if (parsed[key] || !old?.[key]) continue;
      if (parsed.boundary_fields.includes(key)) clears.push(key);
      else fields[key] = old[key];
    }
    if (!parsed.scope && !fields.scope && parsed.projects?.length) fields.scope = parsed.projects.join(', ');
  }
  return { fields, clears };
}

type UpdateInput = {
  vault_id: unknown; project_id?: string | null; path: unknown; new_content: unknown; rationale?: unknown;
  base_commit?: unknown; base_mutation_version?: unknown; base_content_sha256?: unknown; proposed_by: string; source: string;
};
type ProposalDecision = { action: 'approve' | 'reject'; reason?: string };
const wikiAuthor = ['-c', 'user.name=Tycho Wiki', '-c', 'user.email=tycho@local'];

export function createWiki(db: Db, write: <T>(fn: () => T) => T, options: WikiOptions = {}) {
  let ftsIndex: FtsIndex | null = null;
  let ftsWatermark = '';
  let ftsPages = new Map<string, PageRow>();

  const commitQueues = new Map<string, Promise<void>>();
  const pushTurns = new Map<string, NodeJS.Immediate>();
  const pushesInFlight = new Map<string, Promise<unknown>>();
  const background = new AbortController();

  function queued<T>(key: string, execute: () => T | Promise<T>): Promise<T> {
    const current = (commitQueues.get(key) ?? Promise.resolve()).then(() => {
      background.signal.throwIfAborted();
      return execute();
    });
    const tail = current.then(() => {}, () => {});
    commitQueues.set(key, tail);
    void tail.then(() => { if (commitQueues.get(key) === tail) commitQueues.delete(key); });
    return current;
  }

  // Multiple vault registrations can point at the same checkout or a symlink to it.
  async function serialized<T>(vaultId: string, execute: () => T | Promise<T>): Promise<T> {
    background.signal.throwIfAborted();
    const path = requireVault(vaultId).repo_path;
    let key = normalize(path);
    try { key = realpathSync.native(path); } catch { /* Keep missing vaults manageable. */ }
    return queued(process.platform === 'win32' ? key.toLowerCase() : key, execute);
  }

  // What a page's frontmatter says, as the page row carries it: `projects_json` NULL means the
  // frontmatter said nothing about projects, which is not the same as naming none.
  function metadata(row: PageIdentity): WikiFrontmatter {
    const list = (raw: string | null): string[] | undefined => raw === null ? undefined : JSON.parse(raw) as string[];
    const loading = row.loading === 'resident' ? 'resident' as const : 'on_demand' as const;
    const projects = list(row.projects_json);
    const machines = list(row.machines_json);
    return { loading, ...(projects === undefined ? {} : { projects }), ...(machines === undefined ? {} : { machines }) };
  }

  function pageOf(row: PageRow): WikiPage {
    return { ...basePage(row), ...metadata(row) };
  }

  function governance(row: VaultRow): WikiWriteGovernance {
    return { defaultWritePolicy: row.default_write_policy === 'auto_commit' ? 'auto_commit' : 'propose',
      writeRules: parseWriteRules(row.write_rules_json) };
  }

  function vaultOf(row: VaultRow): WikiVault & WikiWriteGovernance {
    return { ...baseVault(row), ...governance(row) };
  }

  function storePolicy(id: string, policy: WikiWriteGovernance) {
    db.run('UPDATE wiki_vault SET default_write_policy = ?, write_rules_json = ?, updated_at = ? WHERE id = ?',
      policy.defaultWritePolicy, JSON.stringify(policy.writeRules), nowIso(), id);
  }

  function docKey(vaultId: string, pageId: string): string {
    return `${vaultId}\0${pageId}`;
  }

  function indexMark() {
    const stats = db.get<{ cnt: number; ver_sum: number; max_upd: string | null }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(mutation_version), 0) AS ver_sum, MAX(updated_at) AS max_upd FROM wiki_page`,
    );
    return `${stats?.cnt ?? 0}:${stats?.ver_sum ?? 0}:${stats?.max_upd ?? ''}`;
  }

  function searchDoc(row: PageRow) {
    return { id: docKey(row.vault_id, row.page_id), title: row.title, subtitle: `${row.summary} ${row.scope} ${row.owner}`, body: row.body, phrases: JSON.parse(row.search_phrases_json) as string[] };
  }

  function syncFts(): { index: FtsIndex; pages: Map<string, PageRow> } {
    const mark = indexMark();
    if (ftsIndex !== null && ftsWatermark === mark) {
      return { index: ftsIndex, pages: ftsPages };
    }
    const rows = db.all<PageRow>('SELECT * FROM wiki_page ORDER BY vault_id, path');
    if (ftsIndex === null) ftsIndex = new FtsIndex();
    ftsIndex.rebuild(rows.map(searchDoc));
    ftsPages = new Map(rows.map((row) => [docKey(row.vault_id, row.page_id), row]));
    ftsWatermark = mark;
    return { index: ftsIndex, pages: ftsPages };
  }

  function requireVault(id: string): VaultRow {
    const row = db.get<VaultRow>('SELECT * FROM wiki_vault WHERE id = ?', id);
    if (!row) throw new InputError(`Wiki 知识库不存在：${id}`);
    return row;
  }

  function requireProject(projectId: string): void {
    if (!db.get('SELECT 1 FROM project WHERE id = ?', projectId)) {
      throw new InputError(`项目不存在：${projectId}`);
    }
  }

  async function resolveCommit(repoPath: string, ref: string): Promise<string> {
    const sha = (await runGit(repoPath, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
    if (!COMMIT_HEX.test(sha)) throw new InputError(`无法解析提交号：${ref}`);
    return sha;
  }

  // The raw `git ls-tree` answer: every Markdown path at one commit, in the repository's own
  // order. Never called directly by a reader — `listMarkdownPathsAtCommit` remembers it.
  async function readMarkdownPathsAtCommit(repoPath: string, commit: string): Promise<readonly string[]> {
    const out = await runGit(repoPath, ['ls-tree', '-rz', '--name-only', commit], undefined, undefined, true);
    if (!out) return [];
    return out
      .split('\0')
      .filter((line) => line !== '' && line.toLowerCase().endsWith('.md') && !line.startsWith('raw/'));
  }

  // What Markdown paths exist at one commit, remembered per `(repo_path, commit)`. A commit is
  // an immutable object: once `git ls-tree` has answered for it that answer can never go stale,
  // so this memory carries no time-to-live and no invalidation — only a bound, and least
  // recently used goes first. A `Map` iterates in insertion order, so deleting and re-inserting
  // on a hit is the whole LRU. A failed read is not remembered: a repository that is missing
  // now may be there next time, and callers treat the failure as "cannot verify this page"
  // rather than as an answer.
  const commitPathsMemory = new Map<string, readonly string[]>();
  async function listMarkdownPathsAtCommit(repoPath: string, commit: string): Promise<readonly string[]> {
    const key = `${repoPath}\u0000${commit}`;
    const remembered = commitPathsMemory.get(key);
    if (remembered !== undefined) {
      commitPathsMemory.delete(key);
      commitPathsMemory.set(key, remembered);
      return remembered;
    }
    const paths = await readMarkdownPathsAtCommit(repoPath, commit);
    commitPathsMemory.set(key, paths);
    while (commitPathsMemory.size > REMEMBERED_COMMIT_PATHS) {
      const oldest = commitPathsMemory.keys().next().value;
      if (oldest === undefined) break;
      commitPathsMemory.delete(oldest);
    }
    return paths;
  }

  async function pageEntry(repo: string, commit: string, path: string): Promise<string | null | undefined> {
    const entry = await runGit(repo, ['ls-tree', '-z', commit, '--', path], undefined, undefined, true);
    return entry ? /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1] : null;
  }

  async function pageBlob(repo: string, commit: string, path: string): Promise<string | null> {
    const blob = await pageEntry(repo, commit, path);
    if (blob === undefined) throw new InputError('Wiki 页面必须是仓库中的普通文件：' + path);
    return blob;
  }

  const pageConflict = (path: string): string => 'stale_snapshot：目标页面已改变，请重读后再提交：' + path;

  async function readBlobAtCommit(repoPath: string, commit: string, path: string): Promise<string> {
    return await runGit(repoPath, ['cat-file', 'blob', `${commit}:${path}`], undefined, undefined, true);
  }

  // A complete immutable tree, including pages which have disappeared from the live SQL index.
  const cachedTrees = new Map<string, WikiPageRef[]>();
  const pendingTrees = new Map<string, Promise<WikiPageRef[]>>();

  async function loadTree(vaultId: string, repo: string, commit: string): Promise<WikiPageRef[]> {
    const file = options.dataDir && join(options.dataDir, 'wiki-pinned', vaultId + '-' + commit + '.json');
    if (file) {
      try {
        const cached = JSON.parse(await readFile(file, 'utf8'));
        if (cached.version === PINNED_INDEX_VERSION && cached.commit === commit && Array.isArray(cached.pages)
            && cached.pages.every((p: WikiPageRef) => p?.commit_sha === commit && typeof p.path === 'string'
              && typeof p.page_id === 'string' && typeof p.title === 'string' && typeof p.summary === 'string'
              && typeof p.status === 'string')) return cached.pages;
      } catch { /* Missing, old or incomplete cache: rebuild from immutable Git objects. */ }
    }

    const tree = await snapshotGit(repo, ['ls-tree', '-rz', commit + '^{commit}']);
    const entries = tree.toString('utf8').split('\0').flatMap((line) => {
      const match = /^\d+ blob ([a-f0-9]+)\t([\s\S]+)$/.exec(line);
      if (!match || !match[2]!.toLowerCase().endsWith('.md') || match[2]!.startsWith('raw/')) return [];
      return [{ oid: match[1]!, path: match[2]! }];
    });
    const pages: WikiPageRef[] = [];
    for (let i = 0; i < entries.length; i += PINNED_BATCH_PATHS) {
      const batch = entries.slice(i, i + PINNED_BATCH_PATHS);
      const ids = batch.map((item) => item.oid);
      const blobs = parseBatchAnswers(await snapshotGit(repo, ['cat-file', '--batch'], ids.join('\n') + '\n'), ids);
      for (const [index, entry] of batch.entries()) {
        const raw = blobs[index];
        if (raw == null) throw new InputError('Wiki 固定提交缺少页面内容');
        const parsed = parseWikiMarkdown(entry.path, raw);
        const { page_id, title, summary, status, review_after, loading, projects, machines } = parsed;
        pages.push({ page_id, title, summary, status, review_after, loading, projects, machines, path: entry.path, commit_sha: commit, bytes: Buffer.byteLength(parsed.body, 'utf8') });
      }
    }
    if (file) {
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(temporary, JSON.stringify({ version: PINNED_INDEX_VERSION, commit, pages }), { flag: 'wx' });
        await rename(temporary, file);
      } catch {
        await rm(temporary, { force: true }).catch(() => {});
      }
    }
    return pages;
  }

  function pagesAtCommit(vaultId: string, repo: string, commit: string): Promise<WikiPageRef[]> {
    if (!/^[a-f0-9]{40}$/i.test(commit)) throw new InputError('Wiki 提交号不合法');
    const key = vaultId + ':' + commit;
    const cached = cachedTrees.get(key);
    if (cached) {
      cachedTrees.delete(key);
      cachedTrees.set(key, cached);
      return Promise.resolve(cached);
    }
    const pending = pendingTrees.get(key);
    if (pending) return pending;
    const loading = loadTree(vaultId, repo, commit).then((pages) => {
      // An ID citation must resolve to one path, including in indexes saved by an older host.
      const ids = new Set(pages.map(page => page.page_id));
      if (ids.size !== pages.length) throw new InputError('Wiki 提交中的页面编号重复，无法唯一确定引用');
      cachedTrees.set(key, pages);
      if (cachedTrees.size > REMEMBERED_PINNED_INDEXES) cachedTrees.delete(cachedTrees.keys().next().value!);
      return pages;
    }).finally(() => pendingTrees.delete(key));
    pendingTrees.set(key, loading);
    return loading;
  }

  async function isWorkingTreeRepo(repoPath: string): Promise<boolean> {
    try {
      const bare = (await runGit(repoPath, ['rev-parse', '--is-bare-repository'])).trim();
      return bare === 'false';
    } catch {
      return false;
    }
  }

  // Pulls fast-forward updates from `origin/<branch>` when the vault tracks a remote GitHub/Git repo.
  async function pullRemoteIfConfigured(vault: VaultRow, signal?: AbortSignal): Promise<void> {
    if (!vault.remote_url || !await isWorkingTreeRepo(vault.repo_path)) return;
    const token = isGitHubHttpsUrl(vault.remote_url) ? options.githubToken?.() : null;
    await withWikiGitEnv(vault.remote_url, token, async (env) => {
      await runGit(vault.repo_path, ['fetch', '--prune', 'origin'], env, token, false, signal);
      // Verify whether origin/<branch> exists yet (brand-new empty remote repos may not have refs yet).
      let hasRemoteRef = false;
      try {
        await runGit(vault.repo_path, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${vault.branch}`], env, token, false, signal);
        hasRemoteRef = true;
      } catch {
        hasRemoteRef = false;
      }
      if (!hasRemoteRef) return;
      let hasLocalBranch = false;
      try {
        await runGit(vault.repo_path, ['rev-parse', '--verify', '--quiet', `refs/heads/${vault.branch}`], env, token, false, signal);
        hasLocalBranch = true;
      } catch {
        hasLocalBranch = false;
      }
      if (!hasLocalBranch) {
        await runGit(vault.repo_path, ['checkout', '-B', vault.branch, `origin/${vault.branch}`], env, token, false, signal);
        return;
      }
      const headBranch = await (async () => {
        try { return (await runGit(vault.repo_path, ['symbolic-ref', '--short', '--quiet', 'HEAD'], env, token, false, signal)).trim(); } catch { return ''; }
      })();
      if (headBranch !== vault.branch) {
        await runGit(vault.repo_path, ['checkout', vault.branch], env, token, false, signal);
      }
      try {
        await runGit(vault.repo_path, ['merge', '--ff-only', `origin/${vault.branch}`], env, token, false, signal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new InputError(`远端分支 origin/${vault.branch} 与主机本地提交${WIKI_FORK_CONFLICT_MARK}，无法 fast-forward 同步：${msg}`);
      }
    });
  }

  async function bindRemote(vault: VaultRow, url: string, branch: string): Promise<void> {
    const repo = vault.repo_path;
    const local = await resolveCommit(repo, branch);
    if (await runGit(repo, ['symbolic-ref', '--short', 'HEAD']) !== branch) throw new InputError('绑定远端前请先切换到 Wiki 发布分支');
    const token = isGitHubHttpsUrl(url) ? options.githubToken?.() : null;
    await withWikiGitEnv(url, token, async env => {
      const git = (...args: string[]) => runGit(repo, args, env, token, false, background.signal);
      const heads = await git('ls-remote', '--heads', url);
      const ref = 'refs/heads/' + branch;
      if (heads) {
        if (!heads.split(/\r?\n/).some(line => line.endsWith('\t' + ref))) throw new InputError('远端已有其他分支，请先选择对应的发布分支或使用空仓库');
        await git('fetch', '--no-tags', url, ref);
        const remote = await resolveCommit(repo, 'FETCH_HEAD');
        try {
          await git('merge-base', '--is-ancestor', remote, local);
        } catch {
          try { await git('merge-base', '--is-ancestor', local, remote); }
          catch { throw new InputError(`Wiki 本地与远端历史${WIKI_FORK_CONFLICT_MARK}。请手动合并并同步，或改绑空仓库。`); }
          await git('merge', '--ff-only', remote);
        }
      } else {
        // Publish only to initialize an empty remote. Local commits ahead of an existing
        // upstream follow the owner's push policy after binding.
        await git('push', url, ref + ':' + ref);
      }
      if ((await git('remote')).split(/\r?\n/).includes('origin')) await git('remote', 'set-url', 'origin', url);
      else await git('remote', 'add', 'origin', url);
      await git('fetch', '--no-tags', 'origin', ref + ':refs/remotes/origin/' + branch);
      await git('branch', '--set-upstream-to=origin/' + branch, branch);
    });
  }

  // Synchronizes indexed pages of `vaultId` from `commit` (or HEAD of `vault.branch`).
  // Tracks `mutation_version` per page (incrementing only when content changes) and
  // computes changed paths for incremental lint.
  async function syncVault(vaultId: string, ctx: Ctx, targetCommit?: string, syncOpts: { skipFetch?: boolean; incremental?: boolean; signal?: AbortSignal; onPublished?: () => void } = {}): Promise<{
    vault: WikiVault;
    commit: string;
    indexed: number;
    added: string[];
    updated: string[];
    removed: string[];
    lint: WikiLintReport;
  }> {
    const vault = requireVault(vaultId);
    if (!existsSync(vault.repo_path)) {
      const errMsg = `Wiki 仓库路径不存在：${vault.repo_path}`;
      write(() => {
        db.run('UPDATE wiki_vault SET sync_error = ?, updated_at = ? WHERE id = ?', errMsg, nowIso(), vault.id);
        db.noteNews();
      });
      throw new InputError(errMsg);
    }

    let commit: string;
    let paths: readonly string[];
    let changedPaths: string[] | undefined;
    const fileContents = new Map<string, string>();
    try {
      if (!targetCommit && !syncOpts.skipFetch) {
        await pullRemoteIfConfigured(vault, syncOpts.signal ?? background.signal);
      }
      commit = await resolveCommit(vault.repo_path, targetCommit || vault.branch || 'HEAD');
      if (syncOpts.incremental && vault.published_commit) {
        changedPaths = (await runGit(vault.repo_path, ['diff', '--name-only', '--no-renames', '-z', vault.published_commit, commit], undefined, undefined, true))
          .split('\0').filter(p => p.toLowerCase().endsWith('.md') && !p.startsWith('raw/'));
        const present: string[] = [];
        for (const path of changedPaths) {
          if (await pageBlob(vault.repo_path, commit, path) !== null) present.push(path);
        }
        paths = present;
      } else {
        paths = await listMarkdownPathsAtCommit(vault.repo_path, commit);
      }
      for (const relPath of paths) {
        syncOpts.signal?.throwIfAborted();
        fileContents.set(relPath, await readBlobAtCommit(vault.repo_path, commit, relPath));
      }
    } catch (err) {
      syncOpts.signal?.throwIfAborted();
      const msg = err instanceof Error ? err.message : String(err);
      write(() => {
        db.run('UPDATE wiki_vault SET sync_error = ?, updated_at = ? WHERE id = ?', msg, nowIso(), vault.id);
        db.noteNews();
      });
      throw err;
    }

    const at = nowIso();
    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];
    const seenIds = new Set<string>();

    const existingRows = changedPaths ? db.all<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND path IN (SELECT value FROM json_each(?))', vault.id, JSON.stringify(changedPaths))
      : db.all<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ?', vault.id);
    const existingById = new Map(existingRows.map((row) => [row.page_id, row]));
    // Compare legacy content outside SQLite's synchronous write transaction.
    const pages: { path: string; parsed: ReturnType<typeof parseWikiMarkdown>; digest: string; prev?: PageRow; unchangedLegacyBlob?: boolean }[] = [];
    for (const [path, raw] of fileContents) {
      const parsed = parseWikiMarkdown(path, raw);
      const digest = sha256(raw);
      const prev = existingById.get(parsed.page_id);
      const unchangedLegacyBlob = prev && prev.content_sha256 !== digest && prev.content_sha256 === sha256(raw.trimEnd())
        && await pageBlob(vault.repo_path, prev.commit_sha, prev.path) === await pageBlob(vault.repo_path, commit, path);
      pages.push({ path, parsed, digest, prev, unchangedLegacyBlob });
    }
    syncOpts.signal?.throwIfAborted();
    // A proposal's immutable base commit supplies its original blob, even when the index has
    // moved through other versions or the competing edit introduced a different page ID.
    const touchedPaths = changedPaths && new Set(changedPaths);
    const pending = db.all<Pick<ProposalRow, 'id' | 'path' | 'base_commit'>>(
      "SELECT id, path, base_commit FROM wiki_proposal WHERE vault_id = ? AND status = 'pending'", vault.id,
    );
    const conflicts: typeof pending = [];
    for (const prop of pending) {
      if (touchedPaths && !touchedPaths.has(prop.path)) continue;
      const base = await pageBlob(vault.repo_path, prop.base_commit, prop.path);
      if (base !== await pageEntry(vault.repo_path, commit, prop.path)) conflicts.push(prop);
    }
    syncOpts.signal?.throwIfAborted();
    const previousMark = ftsIndex ? indexMark() : '';
    write(() => {
      syncOpts.onPublished?.();
      for (const { path: relPath, parsed, digest, prev, unchangedLegacyBlob } of pages) {
        seenIds.add(parsed.page_id);
        const frontmatter = [parsed.loading === 'resident' ? 'resident' : 'on_demand',
          parsed.projects === undefined ? null : JSON.stringify(parsed.projects),
          parsed.machines === undefined ? null : JSON.stringify(parsed.machines)] as const;
        if (!prev) {
          db.run(
            `INSERT INTO wiki_page (
               vault_id, page_id, path, title, summary, body, owner, scope, status, review_after, superseded_by,
               search_phrases_json, sources_json, links_json, locked_sections_json,
               content_sha256, commit_sha, mutation_version, dirty, updated_at, loading, projects_json, machines_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`,
            vault.id, parsed.page_id, relPath, parsed.title, parsed.summary, parsed.body,
            parsed.owner, parsed.scope, parsed.status, parsed.review_after, parsed.superseded_by,
            JSON.stringify(parsed.search_phrases), JSON.stringify(parsed.sources),
            JSON.stringify(parsed.links), JSON.stringify(parsed.locked_sections),
            digest, commit, at, ...frontmatter,
          );
          added.push(parsed.page_id);
        } else if (prev.content_sha256 !== digest || prev.path !== relPath || prev.commit_sha !== commit
          || prev.owner !== parsed.owner || prev.scope !== parsed.scope) {
          // Earlier v60 indexes hashed Git output after trimEnd(). Upgrade their digest without
          // invalidating open proposals when the immutable Git blob is still identical.
          const contentChanged = prev.content_sha256 !== digest && !unchangedLegacyBlob;
          const nextVersion = prev.mutation_version + Number(contentChanged);
          db.run(
            `UPDATE wiki_page SET
               path = ?, title = ?, summary = ?, body = ?, owner = ?, scope = ?, status = ?, review_after = ?, superseded_by = ?,
               search_phrases_json = ?, sources_json = ?, links_json = ?, locked_sections_json = ?,
               content_sha256 = ?, commit_sha = ?, mutation_version = ?, dirty = 0, updated_at = ?,
               loading = ?, projects_json = ?, machines_json = ?
             WHERE vault_id = ? AND page_id = ?`,
            relPath, parsed.title, parsed.summary, parsed.body, parsed.owner, parsed.scope, parsed.status,
            parsed.review_after, parsed.superseded_by,
            JSON.stringify(parsed.search_phrases), JSON.stringify(parsed.sources),
            JSON.stringify(parsed.links), JSON.stringify(parsed.locked_sections),
            digest, commit, nextVersion, at, ...frontmatter, vault.id, parsed.page_id,
          );
          if (contentChanged) updated.push(parsed.page_id);
        }
      }

      for (const prev of existingRows) {
        if (!seenIds.has(prev.page_id)) {
          db.run('DELETE FROM wiki_page WHERE vault_id = ? AND page_id = ?', vault.id, prev.page_id);
          removed.push(prev.page_id);
        }
      }

      for (const prop of conflicts) {
        db.run("UPDATE wiki_proposal SET status = 'stale', status_reason = ? WHERE id = ? AND status = 'pending'",
          pageConflict(prop.path), prop.id);
      }

      db.run(
        'UPDATE wiki_vault SET published_commit = ?, last_synced_at = ?, sync_error = NULL, updated_at = ? WHERE id = ?',
        commit, at, at, vault.id,
      );
      writeChange(db, 'wiki.sync', ctx, {}, {
        vault_id: vault.id, commit, indexed: seenIds.size,
        added: added.length, updated: updated.length, removed: removed.length,
      });
    });

    if (changedPaths && ftsIndex && ftsWatermark === previousMark) {
      for (const id of removed) { const key = docKey(vault.id, id); ftsPages.delete(key); ftsIndex.remove(key); }
      for (const id of [...added, ...updated]) {
        const row = db.get<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND page_id = ?', vault.id, id)!;
        ftsPages.set(docKey(vault.id, id), row);
        ftsIndex.upsert(searchDoc(row));
      }
      ftsWatermark = indexMark();
    }
    const changed = [...added, ...updated];
    const lint = lintVault(vault.id, changed.length > 0 ? changed : undefined);
    return {
      vault: vaultOf(requireVault(vault.id)),
      commit,
      indexed: seenIds.size,
      added,
      updated,
      removed,
      lint,
    };
  }

  // Pushes local `vault.branch` commits to configured `remote_url` using Tycho's ephemeral GitHub auth.
  async function pushVault(vaultId: string, ctx: Ctx, automatic = false): Promise<{ vault: WikiVault; commit: string; pushed: boolean }> {
    while (pushesInFlight.has(vaultId)) await pushesInFlight.get(vaultId)!.catch(() => {});
    if (background.signal.aborted) throw new InputError('Wiki 服务已关闭');
    const job = pushCurrent(vaultId, ctx, automatic);
    pushesInFlight.set(vaultId, job);
    try { return await job; } finally { pushesInFlight.delete(vaultId); }
  }

  async function pushCurrent(vaultId: string, ctx: Ctx, automatic: boolean) {
    const vault = requireVault(vaultId);
    if (!vault.remote_url) throw new InputError(`Wiki 知识库 ${vault.name} 未配置远端仓库地址，无法推送`);
    if (!existsSync(vault.repo_path)) throw new InputError(`Wiki 仓库路径不存在：${vault.repo_path}`);
    const headCommit = (automatic && vault.published_commit) || await resolveCommit(vault.repo_path, vault.branch || 'HEAD');
    if (automatic && (!vault.auto_push || !await hasUnpushedPublication(vault))) {
      return { vault: vaultOf(vault), commit: headCommit, pushed: false };
    }
    const token = isGitHubHttpsUrl(vault.remote_url) ? options.githubToken?.() : null;
    const at = nowIso();
    try {
      await withWikiGitEnv(vault.remote_url, token, async env => {
        try {
          await runGitProcess(['-C', vault.repo_path, 'push', vault.remote_url!, headCommit + ':refs/heads/' + vault.branch],
            { env, signal: background.signal });
        } catch (error) {
          const e = error as Error & { stderr?: string };
          throw new InputError('Wiki 推送失败：' + redactToken(e.stderr || e.message, token));
        }
      });
      // A rebind and a tracking-ref update for the old destination must never interleave.
      return await serialized(vaultId, async () => {
        if (background.signal.aborted) throw new InputError('Wiki 服务已关闭');
        write(() => {
          db.run(
            'UPDATE wiki_vault SET last_pushed_commit = ?, push_error = NULL, updated_at = ? WHERE id = ? AND remote_url = ? AND branch = ?',
            headCommit, at, vault.id, vault.remote_url, vault.branch,
          );
          writeChange(db, 'wiki.push', ctx, {}, { vault_id: vault.id, branch: vault.branch, commit: headCommit });
        });
        const current = requireVault(vault.id);
        if (current.remote_url === vault.remote_url && current.branch === vault.branch) {
          await advanceOriginTrackingRef(vault, headCommit);
        }
        return { vault: vaultOf(current), commit: headCommit, pushed: true };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!background.signal.aborted) write(() => {
        db.run('UPDATE wiki_vault SET push_error = ?, updated_at = ? WHERE id = ? AND remote_url = ? AND branch = ?', msg, at, vault.id, vault.remote_url, vault.branch);
        db.noteNews();
      });
      throw err instanceof InputError ? err : new InputError(msg);
    }
  }

  // Incremental lint: checks changed pages + their 1-hop backlinks (or full vault when `changedPageIds` omitted).
  // Also performs ADR-042 style authority reconciliation against active SQLite Guardrail entries.
  function lintVault(vaultId: string, changedPageIds?: readonly string[]): WikiLintReport {
    const vault = requireVault(vaultId);
    const allPages = db.all<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? ORDER BY path', vault.id).map(basePage);
    const byId = new Map(allPages.map((p) => [p.page_id, p]));
    const byPathStem = new Map(allPages.map((p) => [p.path.replace(/\.md$/i, ''), p]));
    const byBasename = new Map<string, WikiPage>();
    for (const p of allPages) {
      const base = p.path.split('/').pop()?.replace(/\.md$/i, '') ?? p.page_id;
      if (!byBasename.has(base)) byBasename.set(base, p);
    }

    const resolveLink = (target: string): WikiPage | undefined => {
      const norm = target.replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+/, '');
      return byId.get(norm) ?? byPathStem.get(norm) ?? byBasename.get(norm);
    };

    // Expand scope: changed pages + 1-hop backlinks (pages that link to a changed page)
    let scope: WikiPage[];
    const incremental = changedPageIds !== undefined && changedPageIds.length > 0;
    if (incremental) {
      const targetSet = new Set(changedPageIds);
      const selected = new Set<string>(changedPageIds);
      for (const p of allPages) {
        if (p.links.some((lnk) => {
          const resolved = resolveLink(lnk);
          return resolved !== undefined && targetSet.has(resolved.page_id);
        })) {
          selected.add(p.page_id);
        }
      }
      scope = allPages.filter((p) => selected.has(p.page_id));
    } else {
      scope = allPages;
    }

    const today = nowIso().slice(0, 10);
    const issues: WikiLintIssue[] = [];
    for (const page of scope) {
      const warning = missingWikiFrontmatter(page.path, page);
      if (warning) issues.push({ ...warning, severity: 'warn', page_id: page.page_id, path: page.path });
      if (page.status === 'disputed') {
        issues.push({
          severity: 'warn',
          code: 'disputed_page',
          page_id: page.page_id,
          path: page.path,
          message: `页面处于争议待裁决状态（status: disputed），引用时需核对口径`,
        });
      }
      if (page.status !== 'deprecated' && page.review_after && page.review_after < today) {
        issues.push({
          severity: 'warn',
          code: 'stale_page',
          page_id: page.page_id,
          path: page.path,
          target: page.review_after,
          message: `页面已超过复核期限（review_after: ${page.review_after}），建议核查是否仍有效或标记 deprecated`,
        });
      }
      if (page.status === 'deprecated' && !page.superseded_by) {
        issues.push({
          severity: 'warn',
          code: 'deprecated_without_replacement',
          page_id: page.page_id,
          path: page.path,
          message: `已废弃页面未填写 superseded_by 指向替代页面或说明`,
        });
      }
      for (const link of page.links) {
        if (!resolveLink(link)) {
          issues.push({
            severity: 'error',
            code: 'broken_link',
            page_id: page.page_id,
            path: page.path,
            target: link,
            message: `悬空双向链接 [[${link}]] 未命中任何页面`,
          });
        }
      }
    }

    // ADR-042 Guardrail reconciliation lived beside the SQLite rules; there is one store now,
    // so a page that its own links still point at is what the patrol reports.
    return {
      vault_id: vault.id,
      commit_sha: vault.published_commit,
      mode: incremental ? 'incremental' : 'full',
      checked_pages: scope.length,
      issues,
    };
  }

  interface EffectiveAccess {
    source: 'grant' | 'default_all';
    grant: WikiGrant;
    pinned_commit: string | null;
    can_propose: boolean;
    path_prefixes: string[];
    // The owner's on-demand widening for this grant (schema v64). It is read only where a caller
    // explicitly names another project's room; the resident injection, the default catalog and the
    // default search never ask with it on.
    read_all_rooms: boolean;
    // A project's own room inside an all_projects vault: `projects/<its id>/`. The vault's write
    // rules name that prefix, which is what makes the room the project's own without a hand-made
    // grant (v61 adds the rule to the vaults that carry migrated pages). Writing there is a right
    // of its own, so it is never folded into `can_propose`: a whole-vault read grant has an empty
    // prefix list, and folding would turn it into a whole-vault write grant.
    own_room_prefix: string | null;
  }

  function effectiveProjectAccess(vault: VaultRow, projectId: string): EffectiveAccess | null {
    if (!db.get('SELECT 1 FROM project WHERE id = ?', projectId)) return null;
    const defaultAccess: WikiDefaultAccess = vault.default_access === 'all_projects' ? 'all_projects' : 'granted_only';
    const expand = (prefixes: string[]) => prefixes.map(prefix => prefix.replaceAll('{project_slug}', projectId));
    const defaultPrefixes = expand(parsePrefixJson(vault.default_path_prefixes_json));
    const ownRoom = defaultAccess === 'all_projects' && governance(vault).writeRules.some((rule) => rule.prefix === `projects/{project_slug}/`)
      ? `projects/${projectId}/`
      : null;
    // An empty prefix list means every path (`wikiPathMatchesPrefixes`), so naming a room there
    // would narrow the grant instead of widening it.
    const withOwnRoom = (prefixes: string[]): string[] =>
      ownRoom === null || prefixes.length === 0 || prefixes.includes(ownRoom) ? prefixes : [...prefixes, ownRoom].sort();
    const grantRow = db.get<GrantRow>('SELECT * FROM wiki_grant WHERE vault_id = ? AND project_id = ?', vault.id, projectId);
    if (grantRow) {
      const grant = grantOf(grantRow);
      grant.path_prefixes = expand(grant.path_prefixes);
      let effectivePrefixes: string[];
      if (grant.path_prefixes.length === 0) {
        effectivePrefixes = [];
      } else if (defaultAccess === 'all_projects') {
        effectivePrefixes = defaultPrefixes.length === 0
          ? []
          : [...new Set([...defaultPrefixes, ...grant.path_prefixes])].sort();
      } else {
        effectivePrefixes = grant.path_prefixes;
      }
      return {
        source: 'grant',
        grant,
        pinned_commit: grant.pinned_commit,
        can_propose: grant.can_propose,
        path_prefixes: withOwnRoom(effectivePrefixes),
        read_all_rooms: grant.read_all_rooms,
        own_room_prefix: ownRoom,
      };
    }
    if (defaultAccess === 'all_projects') {
      const prefixes = withOwnRoom(defaultPrefixes);
      return {
        source: 'default_all',
        grant: {
          vault_id: vault.id,
          project_id: projectId,
          created_at: vault.created_at,
          pinned_commit: null,
          can_propose: false,
          path_prefixes: prefixes,
          // A synthesized default is never widened: another project's room needs the owner's
          // explicit `read_all_rooms` on a real grant.
          read_all_rooms: false,
          granted_by: 'default_all',
        },
        pinned_commit: null,
        can_propose: false,
        path_prefixes: prefixes,
        read_all_rooms: false,
        own_room_prefix: ownRoom,
      };
    }
    return null;
  }

  // Who links to one page, read from the live index under the caller's own reach: the same
  // predicate the page itself was opened with, so a backlink can never name a page the caller may
  // not read (P0-1). One helper, because `readPage` and a pinned-commit session read must answer
  // the same way.
  function computeBacklinks(
    vaultId: string,
    target: { page_id: string; path: string },
    access: Pick<EffectiveAccess, 'path_prefixes' | 'read_all_rooms'> | null,
    projectId: string | null,
  ): string[] {
    const opensOtherRooms = access?.read_all_rooms === true;
    const stem = target.path.replace(/\.md$/i, '');
    const base = stem.split('/').pop() ?? target.page_id;
    return db
      .all<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND page_id != ?', vaultId, target.page_id)
      .filter((other) => {
        if (projectId !== null && access !== null) {
          if (!wikiProjectReachesPath(other.path, projectId, access.path_prefixes, { allowOtherRooms: opensOtherRooms })) return false;
          const room = wikiPathRoom(other.path);
          const widened = opensOtherRooms && room !== null && room !== projectId;
          if (!widened && !wikiProjectMatches(metadata(other).projects, projectId)) return false;
        }
        const links = JSON.parse(other.links_json) as string[];
        return links.some((l) => l === target.page_id || l === stem || l === base);
      })
      .map((other) => other.page_id);
  }

  async function patrolVault(vaultId: string, ctx: Ctx, opts: { syncRemote?: boolean; signal?: AbortSignal } = {}): Promise<WikiPatrolVaultResult> {
    const initial = requireVault(vaultId);
    let synced = false;
    let syncError: string | null = null;
    if (opts.syncRemote !== false && existsSync(initial.repo_path)) {
      try {
        await syncVault(initial.id, ctx, undefined, { skipFetch: !initial.remote_url, signal: opts.signal });
        synced = true;
      } catch (err) {
        syncError = err instanceof Error ? err.message : String(err);
      }
    }
    opts.signal?.throwIfAborted();
    const fresh = requireVault(initial.id);
    const lint = lintVault(fresh.id);
    const patrolledAt = nowIso();
    const effectiveSyncError = syncError ?? fresh.sync_error;
    const issueCount = lint.issues.length + (effectiveSyncError ? 1 : 0) + (fresh.push_error ? 1 : 0);
    const summary = issueCount ? t('know.wiki.healthIssues', { count: issueCount }) : t('know.wiki.healthClean');
    write(() => {
      db.run(
        'UPDATE wiki_vault SET last_patrol_at = ?, last_patrol_issues = ?, last_patrol_summary = ? WHERE id = ?',
        patrolledAt, issueCount, summary, fresh.id,
      );
      writeChange(db, 'wiki.patrol', ctx, {}, {
        vault_id: fresh.id, synced, checked_pages: lint.checked_pages, issues: issueCount,
      });
    });
    return {
      vault_id: fresh.id,
      vault_name: fresh.name,
      synced,
      commit: fresh.published_commit,
      checked_pages: lint.checked_pages,
      issues: lint.issues,
      mode: lint.mode,
      sync_error: effectiveSyncError,
      push_error: fresh.push_error,
      patrolled_at: patrolledAt,
    };
  }

  async function patrolAll(ctx: Ctx, opts: { syncRemote?: boolean; signal?: AbortSignal } = {}): Promise<WikiPatrolReport> {
    const rows = db.all<VaultRow>('SELECT * FROM wiki_vault ORDER BY created_at DESC');
    const results: WikiPatrolVaultResult[] = [];
    for (const row of rows) {
      background.signal.throwIfAborted();
      results.push(await serialized(row.id, () => patrolVault(row.id, ctx, { ...opts, signal: background.signal })));
    }
    const patrolledAt = nowIso();
    const totalIssues = results.reduce(
      (sum, item) => sum + item.issues.length + (item.sync_error ? 1 : 0) + (item.push_error ? 1 : 0),
      0,
    );
    return { patrolled_at: patrolledAt, total_issues: totalIssues, vaults: results };
  }

  function writablePrefixes(access: EffectiveAccess): string[] | null {
    if (access.can_propose) return access.path_prefixes;
    return access.own_room_prefix === null ? null : [access.own_room_prefix];
  }

  function projectVaultGrants(projectId: string) {
    return db.all<VaultRow>('SELECT * FROM wiki_vault ORDER BY created_at DESC').flatMap((vault) => {
      const access = effectiveProjectAccess(vault, projectId);
      return access ? [{
        ...vaultOf(vault), grant: access.grant, access_source: access.source,
        effective_path_prefixes: access.path_prefixes, effective_commit: access.pinned_commit ?? vault.published_commit,
        own_room_writable: access.own_room_prefix !== null,
        write_path_prefixes: writablePrefixes(access),
      }] : [];
    });
  }

  function projectWriteRules(vault: ReturnType<typeof projectVaultGrants>[number], projectId: string) {
    const writable = vault.write_path_prefixes;
    if (writable === null) return [];
    const rules = resolvedWriteRules(vault.writeRules, projectId);
    const prefixes = new Set<string>();
    for (const { prefix } of rules) {
      if (wikiProjectReachesPath(prefix, projectId, writable)) prefixes.add(prefix);
      else for (const scope of writable) {
        if (wikiProjectReachesPath(scope, projectId, [prefix])) prefixes.add(scope);
      }
    }
    return [...prefixes].map(prefix => ({ prefix, policy: policyAt(prefix, rules, vault.defaultWritePolicy) }));
  }

  function requireProposal(id: string): ProposalRow {
    const row = db.get<ProposalRow>('SELECT * FROM wiki_proposal WHERE id = ?', id);
    if (!row) throw new InputError('Wiki 提议不存在：' + id);
    return row;
  }

  async function requireCleanBranch(vault: VaultRow, path?: string) {
    if (!await isWorkingTreeRepo(vault.repo_path) || await runGit(vault.repo_path, ['symbolic-ref', '--short', 'HEAD']) !== vault.branch) {
      throw new InputError('请在 Wiki 工作副本切换到发布分支 ' + vault.branch);
    }
    if (await runGit(vault.repo_path, ['status', '--porcelain', '--untracked-files=all', ...(path ? ['--', path] : [])])) {
      throw new InputError('Wiki 工作副本有未提交修改，请先处理：' + (path ?? vault.repo_path));
    }
  }

  function writeAccess(vault: VaultRow, project: string | null | undefined, path: string) {
    if (!project) return;
    const access = effectiveProjectAccess(vault, project);
    if (!access) throw new InputError('项目没有向 Wiki 知识库提交修订提议的权限');
    const prefixes = writablePrefixes(access);
    if (prefixes === null || !wikiProjectReachesPath(path, project, prefixes)) {
      if (access.can_propose) throw new InputError('项目的目录授权未覆盖路径：' + path);
      throw new InputError('项目没有向 Wiki 知识库提交修订提议的权限');
    }
  }

  function resolvedWriteRules(rules: WikiWriteGovernance['writeRules'], project: string | null | undefined) {
    return project ? rules.map(({ prefix, policy }) => ({ prefix: prefix.replaceAll('{project_slug}', project), policy })) : rules;
  }

  function policyAt(path: string, rules: WikiWriteGovernance['writeRules'], fallback: WikiWritePolicy): WikiWritePolicy {
    let longest = -1;
    let policy = fallback;
    for (const rule of rules) {
      const prefix = rule.prefix;
      if (prefix.length > longest && wikiPathMatchesPrefixes(path, [prefix])) {
        longest = prefix.length;
        policy = rule.policy;
      }
    }
    return policy;
  }

  function pathPolicy(vault: VaultRow, path: string, project: string | null | undefined): WikiWritePolicy {
    const policy = governance(vault);
    return policyAt(path, resolvedWriteRules(policy.writeRules, project), policy.defaultWritePolicy);
  }

  async function checkUpdate(vault: VaultRow, fields: UpdateInput, path: string, submitted: string, rationale: string) {
    writeAccess(vault, fields.project_id, path);
    if (!submitted.trim() || Buffer.byteLength(submitted, 'utf8') > MAX_CONTENT_BYTES) throw new InputError('Wiki 页面需要非空正文且不得超过 256 KiB');
    assertNoWikiSecrets(submitted, 'Wiki 修订正文');
    assertNoWikiSecrets(rationale, 'Wiki 修订说明');
    const repo = vault.repo_path;
    const head = await resolveCommit(repo, vault.branch);
    const blob = await pageBlob(repo, head, path);
    const raw = blob === null ? null : await readBlobAtCommit(repo, head, path);
    const old = raw === null ? null : parseWikiMarkdown(path, raw);
    if (old && fields.project_id && !wikiProjectMatches(old.projects, fields.project_id)) throw new InputError('项目授权未覆盖该 Wiki 页面');
    const inherited = old ? inheritWikiFrontmatter(submitted, old.raw_frontmatter) : submitted;
    const parsed = parseWikiMarkdown(path, inherited);
    const { fields: boundary, clears } = normalizeWikiBoundary(path, parsed, old, fields.proposed_by.trim());
    const content = withWikiFrontmatter(inherited, boundary);
    if (content !== submitted) {
      if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) throw new InputError('Wiki 页面不得超过 256 KiB');
      assertNoWikiSecrets(content, 'Wiki 修订正文');
    }
    if (raw !== null) {
      const violation = findViolatedHumanLockedSection(raw, content);
      if (violation) throw new InputError('修改了人类锁定区块：' + violation);
    }
    const page = db.get<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND path = ?', vault.id, path);
    const version = page?.mutation_version ?? 0;
    const ref = fields.base_commit ?? vault.published_commit;
    if (typeof ref !== 'string' || !COMMIT_HEX.test(ref)) throw new InputError('Wiki 基准提交号不合法');
    const base = await resolveCommit(repo, ref);
    const currentHash = raw === null ? null : sha256(raw);
    if (await pageBlob(repo, base, path) !== blob ||
        (fields.base_mutation_version !== undefined && fields.base_mutation_version !== version) ||
        (fields.base_content_sha256 !== undefined && fields.base_content_sha256 !== currentHash &&
          !(page && fields.base_content_sha256 === page.content_sha256 && await pageBlob(repo, page.commit_sha, path) === blob))) {
      throw new InputError(pageConflict(path));
    }
    if (clears.length) throw new InputError(t('know.wiki.cannotClearFrontmatter', { fields: clears.join(t('know.listSep')) }));
    if (old && old.page_id !== parsed.page_id) throw new InputError('Wiki 修订须保留页面编号：' + old.page_id);
    const other = db.get<{ path: string }>('SELECT path FROM wiki_page WHERE vault_id = ? AND page_id = ? AND path != ?', vault.id, parsed.page_id, path);
    if (other) throw new InputError('Wiki 页面编号已属于另一路径：' + other.path);
    const view = baseVault(vault);
    const guarded = [old, parsed].some(p => p?.loading === 'resident' && isGlobalWikiPage(path, p, view));
    const blindOverwrite = old !== null && fields.base_commit == null && fields.base_content_sha256 == null && fields.base_mutation_version == null;
    const policy = guarded || blindOverwrite ? 'propose' : pathPolicy(vault, path, fields.project_id);
    const warning = missingWikiFrontmatter(path, { ...parsed, ...boundary });
    return { content, parsed, version, base, policy, ...(warning ? { warnings: [warning] } : {}) };
  }

  async function originTrackingRef(vault: VaultRow): Promise<string | null> {
    // Let Git expand insteadOf for the fetch URL and pushInsteadOf for the bound URL.
    // The temporary remote is scoped to this lookup and has no separate pushurl.
    const name = 'tycho-' + randomUUID();
    const remotes = await runGit(vault.repo_path, ['-c', `remote.${name}.url=${vault.remote_url}`, 'remote', '-v']);
    const origin = /^origin\t(.+) \(fetch\)(?: \[.*\])?$/m.exec(remotes)?.[1];
    const destination = new RegExp('^' + name + '\\t(.+) \\(push\\)$', 'm').exec(remotes)?.[1];
    if (!origin || !destination) return null;
    const same = origin === destination || (/^https?:\/\//i.test(origin) && /^https?:\/\//i.test(destination)
      && normalizeWikiRemoteUrl(origin) === normalizeWikiRemoteUrl(destination));
    return same ? 'refs/remotes/origin/' + vault.branch : null;
  }

  async function advanceOriginTrackingRef(vault: VaultRow, commit: string): Promise<void> {
    try {
      const ref = await originTrackingRef(vault);
      if (!ref) return;
      const previous = await runGit(vault.repo_path, ['for-each-ref', '--format=%(objectname)%(symref)', ref]);
      if (previous === commit) return;
      if (previous) {
        if (!COMMIT_HEX.test(previous)) return; // Leave symbolic refs to fetch.
        await runGit(vault.repo_path, ['merge-base', '--is-ancestor', previous, commit]);
      }
      await runGit(vault.repo_path, ['update-ref', '--no-deref', ref, commit, previous]);
    } catch { /* Fetch can refresh the cache; a concurrent ref update or a lock cannot undo the push receipt. */ }
  }

  async function hasUnpushedPublication(vault: VaultRow): Promise<boolean> {
    if (!vault.published_commit || vault.published_commit === vault.last_pushed_commit) return false;
    // Cloning and fast-forward sync index commits without writing a push receipt. Only a
    // tracking ref for this destination can prove that it already contains the publication.
    try {
      const ref = await originTrackingRef(vault);
      if (!ref) return true;
      await runGit(vault.repo_path, ['merge-base', '--is-ancestor', vault.published_commit, ref]);
      return false;
    } catch {
      return true;
    }
  }

  function cancelBackground() {
    background.abort();
    for (const turn of pushTurns.values()) clearImmediate(turn);
    pushTurns.clear();
  }

  function schedulePush(vault: VaultRow, ctx: Ctx) {
    if (background.signal.aborted || !vault.auto_push || !vault.remote_url || pushTurns.has(vault.id)) return;
    pushTurns.set(vault.id, setImmediate(() => {
      pushTurns.delete(vault.id);
      void pushVault(vault.id, ctx, true).catch(() => {}); // Failure is recorded; deletion or shutdown cancels delivery.
    }));
  }

  async function applyChange(vault: VaultRow, row: ProposalRow, policy: WikiWritePolicy, ctx: Ctx) {
    const repo = vault.repo_path;
    await requireCleanBranch(vault, row.path);
    let target = repo;
    for (const segment of row.path.split('/')) {
      target = join(target, segment);
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new InputError('Wiki 页面路径不能经过符号链接：' + row.path);
    }
    if (await runGit(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '--', row.path])) throw new InputError('Wiki 页面路径已有未跟踪的文件：' + row.path);
    const existed = existsSync(target);
    if (existed && await pageBlob(repo, 'HEAD', row.path) === null) throw new InputError('stale_snapshot：新页面路径已存在：' + row.path);
    const temporary = target + '.' + randomUUID() + '.tmp';
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileSync(temporary, row.new_content, { flag: 'wx' });
      renameSync(temporary, target);
    } finally { rmSync(temporary, { force: true }); }
    const trailer = (s: string) => s.replace(/[\r\n]+/g, ' ');
    const message = 'wiki(' + trailer(row.page_id) + '): ' + trailer(row.title) + '\n\n' +
      [row.rationale, 'Proposal: ' + row.id + '\nTycho-Actor: ' + trailer(row.proposed_by) +
      '\nTycho-Project: ' + trailer(row.project_id ?? 'owner') + '\nTycho-Policy: ' + policy].filter(Boolean).join('\n\n');
    try {
      await runGit(repo, ['add', '--', row.path]);
      await runGit(repo, [...wikiAuthor, 'commit', '-m', message, '--', row.path]);
    } catch (error) {
      if (existed) await runGit(repo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', row.path]);
      else { await runGit(repo, ['rm', '--cached', '--ignore-unmatch', '--', row.path]); rmSync(target, { force: true }); }
      throw error;
    }
    const commit = await resolveCommit(repo, 'HEAD');
    const sync = await syncVault(vault.id, ctx, commit, { skipFetch: true, incremental: true, onPublished: () => {
      db.run("UPDATE wiki_proposal SET status = 'applied', status_reason = NULL, decided_at = ?, decided_by = ?, applied_commit = ?, new_content = ? WHERE id = ?",
        nowIso(), ctx.actor, commit, row.new_content, row.id);
      writeChange(db, 'wiki.proposal_apply', ctx, {}, { proposal_id: row.id, vault_id: vault.id, applied_commit: commit, policy });
    } });
    schedulePush(vault, ctx);
    return { proposal: proposalOf(requireProposal(row.id)), sync, pushed: false };
  }

  async function proposeUpdate(fields: UpdateInput, ctx: Ctx): Promise<WikiProposal> {
    const vault = requireVault(String(fields.vault_id).trim());
    const path = safeWikiRelativePath(typeof fields.path === 'string' ? fields.path : '');
    const submitted = typeof fields.new_content === 'string' ? fields.new_content : '';
    const rationale = typeof fields.rationale === 'string' ? fields.rationale.trim().slice(0, 2000) : '';
    const { content, parsed, version, base, policy, warnings } = await checkUpdate(vault, fields, path, submitted, rationale);
    const id = ulid();
    write(() => {
      db.run(`INSERT INTO wiki_proposal (id, created_at, vault_id, project_id, page_id, path, proposed_by, source, base_commit,
        base_mutation_version, branch_name, title, summary, new_content, rationale, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        id, nowIso(), vault.id, fields.project_id ?? null, parsed.page_id, path, fields.proposed_by, fields.source, base,
        version, 'tycho/wiki-' + id.toLowerCase().slice(-10), parsed.title, parsed.summary, content, rationale);
      writeChange(db, 'wiki.propose', ctx, {}, { proposal_id: id, vault_id: vault.id, page_id: parsed.page_id, path, base_commit: base, base_mutation_version: version });
    });
    const row = requireProposal(id);
    const proposal = policy === 'auto_commit' ? (await applyChange(vault, row, policy, ctx)).proposal : proposalOf(row);
    return warnings ? { ...proposal, warnings } : proposal;
  }

  async function decideProposal(id: string, decision: ProposalDecision, ctx: Ctx): Promise<{ proposal: WikiProposal; sync?: Awaited<ReturnType<typeof syncVault>>; pushed?: boolean; push_error?: string }> {
    const row = requireProposal(id);
    if (row.status !== 'pending') throw new InputError('该 Wiki 提议状态为 ' + row.status + '，无法再处理');
    if (decision.action === 'reject') {
      const reason = decision.reason?.trim() || '主人驳回';
      write(() => {
        db.run("UPDATE wiki_proposal SET status = 'rejected', status_reason = ?, decided_at = ?, decided_by = ? WHERE id = ?", reason, nowIso(), ctx.actor, row.id);
        writeChange(db, 'wiki.proposal_reject', ctx, {}, { proposal_id: id, vault_id: row.vault_id, reason });
      });
      return { proposal: proposalOf(requireProposal(id)) };
    }
    const vault = requireVault(row.vault_id);
    if (!row.project_id && row.source !== 'console') {
      throw new InputError('该提议没有可核实的项目写权限，请由主人重新提交');
    }
    let checked: Awaited<ReturnType<typeof checkUpdate>>;
    try { checked = await checkUpdate(vault, { ...row, base_mutation_version: undefined }, row.path, row.new_content, row.rationale); }
    catch (error) {
      if (error instanceof InputError && error.message.startsWith('stale_snapshot')) write(() => {
        db.run("UPDATE wiki_proposal SET status = 'stale', status_reason = ?, decided_at = ?, decided_by = ? WHERE id = ?", error.message, nowIso(), ctx.actor, id);
      });
      throw error;
    }
    const applied = await applyChange(vault, { ...row, new_content: checked.content }, 'propose', ctx);
    if (checked.warnings) applied.proposal.warnings = checked.warnings;
    return applied;
  }

  // Approving a queue rather than a decision: each proposal takes the same path a single approval
  // takes, under the same page-level CAS, and one that cannot land only speaks for itself — the
  // others still go through. `stale` is the page having moved under the proposal; `failed` is
  // anything else, with the reason kept so the owner sees what was left behind and why.
  async function approveProposals(vaultId: string, ids: readonly string[], ctx: Ctx): Promise<{ results: WikiApprovalResult[] }> {
    requireVault(vaultId);
    const results: WikiApprovalResult[] = [];
    for (const id of ids) {
      const row = db.get<ProposalRow>('SELECT * FROM wiki_proposal WHERE id = ?', id);
      if (!row || row.vault_id !== vaultId) {
        results.push({ id, page_id: '', path: '', title: id, outcome: 'failed', reason: '提议不存在或不属于这个知识库' });
        continue;
      }
      const identity = { id, page_id: row.page_id, path: row.path, title: row.title };
      if (row.status !== 'pending') {
        // Already decided, or already left behind by a page that moved: told as itself, with the
        // reason the ledger recorded, rather than lumped in with a genuine failure.
        results.push({ ...identity, outcome: row.status === 'stale' ? 'stale' : 'failed',
          reason: row.status_reason ?? '该提议状态为 ' + row.status + '，无法再处理' });
        continue;
      }
      try {
        const answer = await serialized(row.vault_id, () => decideProposal(id, { action: 'approve' }, ctx));
        results.push({ ...identity, outcome: 'approved', commit: answer.proposal.applied_commit ?? null,
          ...(answer.pushed === undefined ? {} : { pushed: answer.pushed }),
          ...(answer.push_error === undefined ? {} : { push_error: answer.push_error }) });
      } catch (error) {
        const status = db.get<{ status: string }>('SELECT status FROM wiki_proposal WHERE id = ?', id)?.status;
        results.push({ ...identity, outcome: status === 'stale' ? 'stale' : 'failed',
          reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { results };
  }

  async function createVault(fields: CreateVaultInput, ctx: Ctx): Promise<{ vault: WikiVault; sync?: Awaited<ReturnType<typeof syncVault>> }> {
    // A new vault commits straight away unless the caller says otherwise: the owner asked for
    // writes to land without a review queue, and every one of them stays a Git commit with a
    // one-click revert (`revertCommit`). The hard guards are elsewhere and unchanged: a global
    // resident page still resolves to `propose` (`checkUpdate`'s `guarded`), the human-locked
    // blocks and credential scan still run on every write, and a project may still only write
    // where its grant says. The ledger column's own DEFAULT stays 'propose' so that databases
    // migrated from the old setting-based policy keep the vaults they already had.
    const policy = parsePolicy(fields, { defaultWritePolicy: 'auto_commit', writeRules: [] });
    const name = typeof fields.name === 'string' ? fields.name.trim() : '';
    if (!name || name.length > MAX_NAME_CHARS) throw new InputError(`Wiki 名称不能为空且最多 ${MAX_NAME_CHARS} 字`);
    if (db.get('SELECT 1 FROM wiki_vault WHERE name = ?', name)) {
      throw new InputError(`已存在同名 Wiki 知识库：${name}`);
    }
    // A vault every project may read also opens each project's own room to write: without the
    // rule, a project could read `projects/<its id>/` and never add to it, which is the friction
    // v61 removes from the vaults it carries over (P0-1). The room follows the vault's own
    // default policy, and an explicit rule from the caller wins.
    const defaultWriteRules = fields.default_access === 'all_projects'
      && !policy.writeRules.some((rule) => rule.prefix === 'projects/{project_slug}/')
      ? [...policy.writeRules, { prefix: 'projects/{project_slug}/', policy: policy.defaultWritePolicy }]
      : policy.writeRules;
    policy.writeRules = defaultWriteRules;

    const rawRemote = typeof fields.remote_url === 'string' ? fields.remote_url.trim() : '';
    let remoteUrl: string | null = null;
    if (rawRemote !== '') {
      try {
        remoteUrl = normalizeWikiRemoteUrl(rawRemote);
      } catch (err) {
        throw new InputError((err as Error).message);
      }
    }

    const explicitBranch = typeof fields.branch === 'string' && fields.branch.trim() !== '';
    let branch = normalizeBranch(fields.branch, 'main');
    const description = typeof fields.description === 'string' ? fields.description.trim().slice(0, MAX_DESC_CHARS) : '';
    const id = ulid();

    let repoPath = typeof fields.repo_path === 'string' ? fields.repo_path.trim() : '';
    if (!repoPath) {
      if (!remoteUrl) throw new InputError('请填写 GitHub 远端仓库（如 owner/repo）或主机本地 Git 仓库绝对路径');
      if (!options.dataDir) throw new InputError('服务未配置数据目录，无法自动克隆远端 Wiki 仓库');
      const wikisRoot = join(options.dataDir, 'wikis');
      mkdirSync(wikisRoot, { recursive: true });
      repoPath = join(wikisRoot, id);
    } else if (!isAbsolute(repoPath)) {
      throw new InputError('Wiki 仓库路径必须是主机上的绝对路径');
    }

    let clonedNow = false;
    if (remoteUrl && !existsSync(repoPath)) {
      const token = isGitHubHttpsUrl(remoteUrl) ? options.githubToken?.() : null;
      mkdirSync(dirname(repoPath), { recursive: true });
      try {
        await withWikiGitEnv(remoteUrl, token, async (env) => {
          try {
            await runGit(null, ['clone', '--branch', branch, remoteUrl!, repoPath], env, token, false, background.signal);
          } catch (branchErr) {
            if (existsSync(repoPath)) rmSync(repoPath, { recursive: true, force: true });
            if (explicitBranch || background.signal.aborted) throw branchErr;
            // Retry default branch clone (e.g., master or fresh repo) when caller left branch default.
            await runGit(null, ['clone', remoteUrl!, repoPath], env, token, false, background.signal);
            try {
              const detected = (await runGit(repoPath, ['symbolic-ref', '--short', '--quiet', 'HEAD'], env, token)).trim();
              if (detected && BRANCH_NAME_RE.test(detected)) branch = detected;
            } catch {
              // Keep default branch name for unborn HEAD.
            }
          }
        });
        clonedNow = true;
      } catch (err) {
        if (existsSync(repoPath)) rmSync(repoPath, { recursive: true, force: true });
        throw err;
      }
    } else {
      if (!existsSync(repoPath)) throw new InputError(`Wiki 仓库路径不存在：${repoPath}`);
      await runGit(repoPath, ['rev-parse', '--git-dir']);
      if (!remoteUrl) {
        try {
          const origin = (await runGit(repoPath, ['remote', 'get-url', 'origin'])).trim();
          if (origin) remoteUrl = normalizeWikiRemoteUrl(origin);
        } catch {
          // Pure local repo without safe origin remote.
        }
      }
    }

    const autoPush = typeof fields.auto_push === 'boolean'
      ? (fields.auto_push && remoteUrl !== null ? 1 : 0)
      : (rawRemote !== '' && remoteUrl !== null ? 1 : 0);
    let defaultAccess: WikiDefaultAccess;
    let defaultPathPrefixes: string[];
    try {
      defaultAccess = normalizeWikiDefaultAccess(fields.default_access, 'granted_only');
      defaultPathPrefixes = normalizeWikiPathPrefixes(fields.default_path_prefixes);
    } catch (err) {
      throw new InputError((err as Error).message);
    }

    const at = nowIso();
    const isDefault = fields.is_default === true || db.get('SELECT 1 FROM wiki_vault LIMIT 1') === undefined;
    write(() => {
      if (db.get('SELECT 1 FROM wiki_vault WHERE name = ?', name)) {
        throw new InputError(`已存在同名 Wiki 知识库：${name}`);
      }
      if (isDefault) db.run('UPDATE wiki_vault SET is_default = 0 WHERE is_default = 1');
      db.run(
        `INSERT INTO wiki_vault (id, created_at, updated_at, name, description, repo_path, remote_url, branch, auto_push,
           default_access, default_path_prefixes_json, default_write_policy, write_rules_json, is_default)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, at, at, name, description, repoPath, remoteUrl, branch, autoPush, defaultAccess, JSON.stringify(defaultPathPrefixes),
        policy.defaultWritePolicy, JSON.stringify(policy.writeRules), isDefault ? 1 : 0,
      );
      writeChange(db, 'wiki.vault_create', ctx, {}, {
        vault_id: id, name, branch, remote_url: remoteUrl, auto_push: autoPush === 1,
        default_access: defaultAccess, default_path_prefixes: defaultPathPrefixes, is_default: isDefault,
      });
    });

    const vault = vaultOf(requireVault(id));
    if (fields.autoSync !== false) {
      try {
        const sync = await serialized(id, () => syncVault(id, ctx, undefined, { skipFetch: clonedNow }));
        return { vault: sync.vault, sync };
      } catch {
        return { vault: vaultOf(requireVault(id)) };
      }
    }
    return { vault };
  }

  return {
    async ensureDefaultVault(): Promise<WikiVault> {
      const firstVault = () => db.get<VaultRow>('SELECT * FROM wiki_vault ORDER BY is_default DESC, created_at, rowid LIMIT 1');
      const current = firstVault();
      if (current?.is_default === 1) return vaultOf(current);
      return queued('register', async () => {
        const existing = firstVault();
        if (existing) {
          if (existing.is_default === 1) return vaultOf(existing);
          write(() => db.run('UPDATE wiki_vault SET is_default = 1 WHERE id = ?', existing.id));
          return vaultOf({ ...existing, is_default: 1 });
        }
        if (!options.dataDir) throw new InputError('默认 Wiki 需要服务数据目录');
        const repo = join(options.dataDir, 'wiki');
        if (!existsSync(join(repo, '.git'))) {
          if (existsSync(repo) && readdirSync(repo).length) throw new InputError('默认 Wiki 目录已有文件，请登记已有仓库或移开这些文件');
          mkdirSync(repo, { recursive: true });
          await runGit(repo, ['init', '-b', 'main']);
        }
        const ctx = { actor: 'system' };
        const skeleton: Record<string, string> = { 'SCHEMA.md': '# Wiki 页面格式\n\n用 Markdown 编写页面。可在文首设置 title、summary、projects 和 loading。\n', 'index.md': '# 知识目录\n', 'global/.gitkeep': '', 'projects/.gitkeep': '' };
        if (!await runGit(repo, ['for-each-ref', '--count=1', 'refs/heads'])) {
          for (const [path, content] of Object.entries(skeleton)) {
            const target = join(repo, path);
            mkdirSync(dirname(target), { recursive: true });
            if (!existsSync(target)) writeFileSync(target, content, { flag: 'wx' });
          }
          await runGit(repo, ['add', '--', ...Object.keys(skeleton)]);
          await runGit(repo, [...wikiAuthor, 'commit', '-m', '初始化 Wiki', '--', ...Object.keys(skeleton)]);
        }
        return (await createVault({ name: '本地 Wiki', repo_path: repo, branch: 'main', default_access: 'all_projects',
          default_path_prefixes: ['global/', 'projects/{project_slug}/', 'index.md', 'SCHEMA.md'] }, ctx)).vault;
      });
    },

    createVault(fields: CreateVaultInput, ctx: Ctx) {
      return queued('register', () => createVault(fields, ctx));
    },

    updateVault(vaultId: string, fields: PolicyInput & { auto_push?: unknown; branch?: unknown; description?: unknown; remote_url?: unknown; default_access?: unknown; default_path_prefixes?: unknown; is_default?: unknown }, ctx: Ctx) {
      return serialized(vaultId, async () => {
        const vault = requireVault(vaultId);
        const policy = parsePolicy(fields, governance(vault));
        let nextRemote = vault.remote_url;
        if (fields.remote_url !== undefined) {
          if (fields.remote_url === null || (typeof fields.remote_url === 'string' && fields.remote_url.trim() === '')) {
            nextRemote = null;
          } else if (typeof fields.remote_url === 'string') {
            try {
              nextRemote = normalizeWikiRemoteUrl(fields.remote_url);
            } catch (err) {
              throw new InputError((err as Error).message);
            }
          } else {
            throw new InputError('远端地址必须是字符串或 null');
          }
        }
        const nextBranch = fields.branch !== undefined ? normalizeBranch(fields.branch, vault.branch) : vault.branch;
        const nextDesc = typeof fields.description === 'string' ? fields.description.trim().slice(0, MAX_DESC_CHARS) : vault.description;
        const nextAutoPush = typeof fields.auto_push === 'boolean'
          ? (fields.auto_push && nextRemote !== null ? 1 : 0)
          : (nextRemote === null ? 0 : vault.auto_push);
        const currentDefaultAccess: WikiDefaultAccess = vault.default_access === 'all_projects' ? 'all_projects' : 'granted_only';
        let nextDefaultAccess = currentDefaultAccess;
        let nextDefaultPrefixes = parsePrefixJson(vault.default_path_prefixes_json);
        try {
          if (fields.default_access !== undefined) {
            nextDefaultAccess = normalizeWikiDefaultAccess(fields.default_access, currentDefaultAccess);
          }
          if (fields.default_path_prefixes !== undefined) {
            nextDefaultPrefixes = normalizeWikiPathPrefixes(fields.default_path_prefixes);
          }
        } catch (err) {
          throw new InputError((err as Error).message);
        }
        const binding = fields.remote_url !== undefined && nextRemote !== null;
        if (binding) await bindRemote(vault, nextRemote!, nextBranch);
        const at = nowIso();
        write(() => {
          if (fields.is_default === true) db.run('UPDATE wiki_vault SET is_default = 0 WHERE is_default = 1');
          db.run(
            `UPDATE wiki_vault
             SET remote_url = ?, branch = ?, description = ?, auto_push = ?, default_access = ?, default_path_prefixes_json = ?,
               default_write_policy = ?, write_rules_json = ?, is_default = COALESCE(?, is_default), updated_at = ?
             WHERE id = ?`,
            nextRemote, nextBranch, nextDesc, nextAutoPush, nextDefaultAccess, JSON.stringify(nextDefaultPrefixes),
            policy.defaultWritePolicy, JSON.stringify(policy.writeRules),
            fields.is_default === true ? 1 : null, at, vault.id,
          );
          writeChange(db, 'wiki.vault_update', ctx, {}, {
            vault_id: vault.id, remote_url: nextRemote, branch: nextBranch, auto_push: nextAutoPush === 1,
            default_access: nextDefaultAccess, default_path_prefixes: nextDefaultPrefixes,
            default_write_policy: policy.defaultWritePolicy, write_rules: policy.writeRules,
          });
        });
        if (binding) return (await syncVault(vault.id, ctx, undefined, { skipFetch: true })).vault;
        return vaultOf(requireVault(vault.id));
      });
    },

    deleteVault(vaultId: string, ctx: Ctx) {
      return serialized(vaultId, () => {
        write(() => {
          const vault = requireVault(vaultId);
          db.run('DELETE FROM wiki_vault WHERE id = ?', vault.id);
          // A ledger with vaults left is never without a default one.
          if (vault.is_default === 1) {
            db.run('UPDATE wiki_vault SET is_default = 1 WHERE id = (SELECT id FROM wiki_vault ORDER BY created_at, rowid LIMIT 1)');
          }
          writeChange(db, 'wiki.vault_delete', ctx, {}, { vault_id: vault.id, name: vault.name });
        });
      });
    },

    listVaults(): (WikiVault & { page_count: number; pending_proposals: number; grants: WikiGrant[] })[] {
      const vaults = db.all<VaultRow>('SELECT * FROM wiki_vault ORDER BY created_at DESC');
      return vaults.map((vault) => {
        const pageCount = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM wiki_page WHERE vault_id = ?', vault.id)?.c ?? 0;
        const pendingProposals = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM wiki_proposal WHERE vault_id = ? AND status = 'pending'`, vault.id)?.c ?? 0;
        const grants = db.all<GrantRow>('SELECT * FROM wiki_grant WHERE vault_id = ? ORDER BY created_at', vault.id).map(grantOf);
        return { ...vaultOf(vault), page_count: pageCount, pending_proposals: pendingProposals, grants };
      });
    },

    getVault(vaultId: string): WikiVault {
      return vaultOf(requireVault(vaultId));
    },

    resumeAutoPushes(): void {
      for (const vault of db.all<VaultRow>('SELECT * FROM wiki_vault WHERE published_commit IS NOT NULL AND published_commit IS NOT last_pushed_commit')) {
        schedulePush(vault, { actor: 'system' });
      }
    },
    syncVault(vaultId: string, ctx: Ctx, targetCommit?: string) {
      return serialized(vaultId, () => syncVault(vaultId, ctx, targetCommit));
    },
    pushVault,
    lintVault,
    patrolVault(vaultId: string, ctx: Ctx, opts: { syncRemote?: boolean } = {}) {
      return serialized(vaultId, () => patrolVault(vaultId, ctx, { ...opts, signal: background.signal }));
    },
    patrolAll,

    grantProject(vaultId: string, fields: { project_id: unknown; pinned_commit?: unknown; can_propose?: unknown; path_prefixes?: unknown; read_all_rooms?: unknown }, ctx: Ctx) {
      return serialized(vaultId, async () => {
        const vault = requireVault(vaultId);
        const projectId = typeof fields.project_id === 'string' ? fields.project_id.trim() : '';
        if (!projectId) throw new InputError('要写项目编号');
        requireProject(projectId);
        let pinnedCommit: string | null = null;
        if (typeof fields.pinned_commit === 'string' && fields.pinned_commit.trim() !== '') {
          pinnedCommit = await resolveCommit(vault.repo_path, fields.pinned_commit.trim());
        }
        let pathPrefixes: string[];
        try {
          pathPrefixes = normalizeWikiPathPrefixes(fields.path_prefixes);
        } catch (err) {
          throw new InputError((err as Error).message);
        }
        const canPropose = fields.can_propose === true ? 1 : 0;
        const readAllRooms = fields.read_all_rooms === true ? 1 : 0;
        const at = nowIso();
        write(() => {
          db.run(
            `INSERT INTO wiki_grant (vault_id, project_id, created_at, pinned_commit, can_propose, path_prefixes_json, read_all_rooms, granted_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (vault_id, project_id) DO UPDATE SET
               pinned_commit = excluded.pinned_commit,
               can_propose = excluded.can_propose,
               path_prefixes_json = excluded.path_prefixes_json,
               read_all_rooms = excluded.read_all_rooms,
               granted_by = excluded.granted_by`,
            vault.id, projectId, at, pinnedCommit, canPropose, JSON.stringify(pathPrefixes), readAllRooms, ctx.actor,
          );
          writeChange(db, 'wiki.grant_set', ctx, {}, {
            vault_id: vault.id, project_id: projectId, pinned_commit: pinnedCommit,
            can_propose: canPropose === 1, path_prefixes: pathPrefixes, read_all_rooms: readAllRooms === 1,
          });
        });
        return grantOf(db.get<GrantRow>('SELECT * FROM wiki_grant WHERE vault_id = ? AND project_id = ?', vault.id, projectId)!);
      });
    },

    revokeProject(vaultId: string, projectId: string, ctx: Ctx) {
      return serialized(vaultId, () => {
        write(() => {
          requireVault(vaultId);
          db.run('DELETE FROM wiki_grant WHERE vault_id = ? AND project_id = ?', vaultId, projectId);
          writeChange(db, 'wiki.grant_revoke', ctx, {}, { vault_id: vaultId, project_id: projectId });
        });
      });
    },

    projectVaultGrants,
    async projectVaultAccess(projectId: string) {
      // Like the Worker, resolve page identities in the immutable tree of the effective commit.
      const trees = new Map<string, WikiPageRef[]>();
      await Promise.all(projectVaultGrants(projectId).map(async vault => {
        const commit = vault.effective_commit;
        if (!commit) return;
        try { trees.set(vault.id + ':' + commit, await pagesAtCommit(vault.id, vault.repo_path, commit)); }
        catch { /* Keep the count unknown; Git's error can contain private paths or credentials. */ }
      }));
      // Grants and pins can change while Git is reading. Filter only under the current grant.
      return projectVaultGrants(projectId).map(vault => {
        const { id, name, is_default, grant, effective_commit, effective_path_prefixes } = vault;
        const refs = trees.get(id + ':' + effective_commit);
        const pages = refs?.filter(page => wikiPageVisibleToProject(page, projectId, effective_path_prefixes));
        // One page shape for both lists: resident and on-demand differ in how they reach a round,
        // not in what the owner can read about them. `machines` is the page's own frontmatter, null
        // when it names none (the same fact the brief's machine note carries).
        const contextPage = ({ page_id, path, title, summary, loading, status, review_after, machines, bytes }: WikiPageRef) =>
          ({ page_id, path, title, summary, cite: wikiCitation(id, page_id, effective_commit),
            loading: loading ?? 'on_demand', status, review_after: review_after ?? null, bytes, machines: machines ?? null });
        const resident = (pages ?? []).filter(page => page.loading === 'resident').map(contextPage);
        const onDemandPages = (pages ?? []).filter(page => page.loading !== 'resident').map(contextPage);
        return {
          id, name, is_default, access_source: vault.access_source, effective_commit,
          all_shared_paths: effective_path_prefixes.length === 0,
          effective_path_prefixes: effective_path_prefixes.filter(prefix => wikiProjectReachesPath(prefix, projectId, [])),
          grant: { can_propose: grant.can_propose, read_all_rooms: grant.read_all_rooms },
          own_room_writable: vault.own_room_writable,
          write_policy: vault.defaultWritePolicy, write_rules: projectWriteRules(vault, projectId),
          page_count: pages?.length ?? null, resident, on_demand_pages: onDemandPages,
          on_demand: pages ? onDemandPages.length : null,
          sync_error: vault.sync_error !== null, push_error: vault.push_error !== null,
        };
      });
    },
    listProjectVaults(projectId: string) {
      return projectVaultGrants(projectId).map((vault) => {
        const params: (string | number)[] = [];
        const prefix = sqlPathPrefixClause(vault.effective_path_prefixes, params);
        const rows = db.all<PageIdentity>(
          `SELECT vault_id, page_id, path, commit_sha, content_sha256, loading, projects_json, machines_json
           FROM wiki_page WHERE vault_id = ?${prefix === null ? '' : ` AND ${prefix}`}`,
          vault.id, ...params);
        const page_count = rows.filter(row => wikiProjectReachesPath(row.path, projectId, vault.effective_path_prefixes)
          && wikiProjectMatches(metadata(row).projects, projectId)).length;
        return { ...vault, page_count };
      });
    },

    listPages(vaultId: string): WikiPage[] {
      requireVault(vaultId);
      const rows = db.all<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? ORDER BY path', vaultId);
      return rows.map(pageOf);
    },

    // Page metadata for a completion menu: only the columns that name a page and say where it is
    // read (service/composer-refs.ts). The prefix predicate, the ordering and the cap all happen
    // in SQL, before the `LIMIT`, so a vault of thousands of pages costs one index scan instead
    // of reading every body. No `query` here: the search word is matched afterwards with
    // `composerReferenceMatches` (substring or subsequence), which SQL cannot spell, and against
    // the title the pinned commit holds rather than the index's newer one.
    listPageRefs(
      vaultId: string,
      options: { pathPrefixes?: readonly string[]; projectId?: string; limit?: number; loading?: WikiLoading; includeDeprecated?: boolean; includeOtherRooms?: boolean } = {},
    ): WikiPageDigestRef[] {
      requireVault(vaultId);
      const where = ['vault_id = ?'];
      const params: (string | number)[] = [vaultId];
      if (options.includeDeprecated !== true) where.push("status != 'deprecated'");
      if (options.loading !== undefined) { where.push('loading = ?'); params.push(options.loading); }

      // The prefix predicate and its normalization live in one place (`sqlPathPrefixClause`);
      // `listProjectVaults`'s `page_count` builds the same clause, so a count and a list can
      // never disagree. An empty list is unmatched there and the predicate is left out, which is
      // `wikiPathMatchesPrefixes`'s "every path".
      const prefixClause = sqlPathPrefixClause(options.pathPrefixes ?? [], params);
      if (prefixClause !== null) where.push(prefixClause);
      // A reader that is one project also carries the room invariant (`wikiProjectReachesPath`),
      // in SQL so that a `limit` counts pages it may actually see. `includeOtherRooms` is only ever
      // passed by a caller that has already checked the grant's own `read_all_rooms` and that named
      // the room it wants by hand.
      if (options.projectId !== undefined && options.includeOtherRooms !== true) {
        where.push(sqlProjectRoomClause(options.projectId, params));
      }

      let sql = `SELECT vault_id, page_id, path, title, summary, status, review_after, content_sha256, commit_sha,
        loading, projects_json, machines_json, length(CAST(body AS BLOB)) AS bytes FROM wiki_page WHERE ${where.join(' AND ')} ORDER BY path`;
      if (options.limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(options.limit);
      }
      const rows = db.all<WikiPageDigestRef & PageIdentity>(sql, ...params);
      // The two JSON columns travel as the parsed frontmatter `metadata` gives; the raw strings
      // and the vault id (which the caller named) are not part of a page reference.
      return rows.map(row => {
        const { vault_id: _, projects_json: _rawProjects, machines_json: _rawMachines, ...ref } = row;
        return { ...ref, ...metadata(row) };
      });
    },

    // The bodies of this vault's resident pages, and only those: a material hands those pages over
    // in full, and reads everything else as one catalog line. One query, so a vault of thousands
    // of on-demand pages costs its index rows rather than its text.
    listResidentBodies(vaultId: string): { page_id: string; body: string }[] {
      requireVault(vaultId);
      return db.all<{ page_id: string; body: string }>(
        "SELECT page_id, body FROM wiki_page WHERE vault_id = ? AND loading = 'resident'", vaultId);
    },

    // One page's metadata by identity, for checking a posted reference without listing a vault
    // (service/composer-refs.ts). Naming a page works the two ways `readPage` accepts: its id
    // first, its path second. A deprecated page is still returned — the caller decides, and the
    // menu already filters those out in SQL. Null means no such page in this vault.
    pageRef(vaultId: string, pageId: string): WikiPageDigestRef | null {
      requireVault(vaultId);
      const row = db.get<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND page_id = ?', vaultId, pageId)
        ?? db.get<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND path = ?', vaultId, pageId);
      return row === undefined ? null : {
        ...metadata(row), review_after: row.review_after,
        page_id: row.page_id,
        path: row.path,
        title: row.title,
        summary: row.summary,
        status: row.status,
        commit_sha: row.commit_sha,
        content_sha256: row.content_sha256,
        bytes: Buffer.byteLength(row.body, 'utf8'),
      };
    },

    listMarkdownPathsAtCommit,

    pagesAtCommit,

    async verifySnapshotBlob(repo: string, commit: string, path: string) {
      if (!COMMIT_HEX.test(commit)) throw new InputError('Wiki 提交号不合法');
      await snapshotGit(repo, ['cat-file', '-e', commit + '^{commit}:' + path]);
    },

    async readPageForSession(vaultId: string, pageId: string, options?: { projectId?: string; commit?: string }) {
      const vault = requireVault(vaultId);
      const projectId = options?.projectId;
      const checkGrant = () => {
        if (!projectId) return null;
        const grant = effectiveProjectAccess(requireVault(vaultId), projectId);
        if (!grant) throw new InputError('项目未获授权读取该 Wiki 知识库');
        return grant;
      };
      const grant = checkGrant();
      const ref = options?.commit ?? grant?.pinned_commit;
      if (!projectId && ref == null) return { ...await this.readPage(vaultId, pageId, options), raw_frontmatter: undefined };
      if (ref != null && !COMMIT_HEX.test(ref)) throw new InputError('Wiki 提交号不合法');
      const denied = () => new InputError('项目授权未覆盖该 Wiki 页面或提交');
      if (ref != null && grant?.pinned_commit && !grant.pinned_commit.startsWith(ref.toLowerCase())) throw denied();
      const commit = ref == null ? vault.published_commit
        : (await snapshotGit(vault.repo_path, ['rev-parse', '--verify', ref + '^{commit}'])).toString().trim();
      if (commit === null) throw new InputError('Wiki 知识库还没有发布提交');
      const grantForCommit = () => {
        const current = checkGrant();
        if (current?.pinned_commit && current.pinned_commit !== commit) throw denied();
        return current;
      };
      grantForCommit();
      const pages = ref == null
        ? db.all<Pick<WikiPageRef, 'page_id' | 'path'>>('SELECT page_id, path FROM wiki_page WHERE vault_id = ? AND (page_id = ? OR path = ?)', vault.id, pageId, pageId)
        : await pagesAtCommit(vault.id, vault.repo_path, commit);
      const current = grantForCommit();
      const meta = pages.find((page) => page.page_id === pageId) ?? pages.find((page) => page.path === pageId);
      if (!meta) throw new InputError('Wiki 固定提交中不存在该页面');
      if (current && !wikiProjectReachesPath(meta.path, projectId!, current.path_prefixes, { allowOtherRooms: current.read_all_rooms })) {
        if (ref == null) throw new InputError(`项目 ${projectId} 在 Wiki 知识库 ${vault.name} 中的目录授权未覆盖路径：${meta.path}`);
        throw denied();
      }
      const raw = (await snapshotGit(vault.repo_path, ['cat-file', 'blob', commit + '^{commit}:' + meta.path])).toString('utf8');
      const finalGrant = grantForCommit();
      const { has_frontmatter: _, boundary_fields: _boundary, raw_frontmatter, ...parsed } = parseWikiMarkdown(meta.path, raw);
      if (finalGrant && !wikiPageReadableByProject({ path: meta.path, projects: parsed.projects }, projectId!, finalGrant.path_prefixes,
        { allowOtherRooms: finalGrant.read_all_rooms })) throw denied();
      // A historical blob has no live edit version. Preserve current metadata only when
      // the indexed row names precisely this commit, page and path.
      const indexed = db.get<{ dirty: number; mutation_version: number; updated_at: string }>(
        'SELECT dirty, mutation_version, updated_at FROM wiki_page WHERE vault_id = ? AND page_id = ? AND path = ? AND (commit_sha = ? OR (? = ? AND content_sha256 = ?))',
        vault.id, meta.page_id, meta.path, commit, commit, requireVault(vaultId).published_commit, sha256(raw));
      // Backlinks are the live index's answer, and only when this commit is the published head:
      // an older revision's link graph is not the index's to speak for.
      const backlinks = commit === requireVault(vaultId).published_commit
        ? computeBacklinks(vault.id, meta, finalGrant, projectId ?? null)
        : [];
      return { ...parsed, raw_frontmatter: projectId ? raw_frontmatter : undefined,
        path: meta.path, vault_id: vault.id, vault_name: vault.name, commit_sha: commit,
        content_sha256: sha256(raw), dirty: indexed?.dirty === 1, mutation_version: indexed?.mutation_version ?? null,
        updated_at: indexed?.updated_at ?? null, backlinks };
    },

    async readPage(vaultId: string, pageId: string, options?: { projectId?: string; commit?: string }): Promise<WikiPage & { backlinks: string[]; vault_name: string }> {
      const vault = requireVault(vaultId);
      let requestedCommit = options?.commit ?? null;
      let access: EffectiveAccess | null = null;
      if (options?.projectId) {
        access = effectiveProjectAccess(vault, options.projectId);
        if (!access) throw new InputError(`项目 ${options.projectId} 未获授权读取 Wiki 知识库 ${vault.name}`);
        if (access.pinned_commit) {
          if (options.commit && (!COMMIT_HEX.test(options.commit) || !access.pinned_commit.startsWith(options.commit.toLowerCase()))) throw new InputError('项目授权未覆盖该 Wiki 提交');
          requestedCommit = access.pinned_commit;
        }
      }
      const effectiveCommit = requestedCommit ?? vault.published_commit;
      const row = db.get<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND page_id = ?', vault.id, pageId)
        ?? db.get<PageRow>('SELECT * FROM wiki_page WHERE vault_id = ? AND path = ?', vault.id, pageId);
      if (!row) throw new InputError(`Wiki 知识库 ${vault.name} 中不存在页面：${pageId}`);
      const rowRoom = wikiPathRoom(row.path);
      const widened = access?.read_all_rooms === true && rowRoom !== null && rowRoom !== options?.projectId;
      if (access && !wikiProjectReachesPath(row.path, options!.projectId!, access.path_prefixes, { allowOtherRooms: widened })) {
        throw new InputError(`项目 ${options!.projectId} 在 Wiki 知识库 ${vault.name} 中的目录授权未覆盖路径：${row.path}`);
      }

      // An eight-character citation of the commit the row was indexed from is that commit: comparing
      // it whole would send the read down the "another commit" path, which answers no backlinks.
      const sameAsIndexed = !effectiveCommit || effectiveCommit === row.commit_sha
        || (effectiveCommit.length >= 6 && row.commit_sha.startsWith(effectiveCommit));
      const page = sameAsIndexed ? pageOf(row) : basePage(row);
      // If a commit other than the one this row was indexed from is what is read, read directly
      // from the Git blob — that commit's content is the answer, whatever the index has moved on
      // to. When a commit was asked for (in the URL, or this project's pin) and the repository is
      // not on this host, say so: answering with the index's newer content would be a different
      // commit than the one requested.
      if (!sameAsIndexed) {
        if (!existsSync(vault.repo_path)) {
          if (requestedCommit !== null || options?.projectId) throw new InputError(`Wiki 仓库不在主机上，读不到提交 ${effectiveCommit} 的内容：${vault.repo_path}`);
        } else {
          const resolved = await resolveCommit(vault.repo_path, effectiveCommit!);
          const raw = await readBlobAtCommit(vault.repo_path, resolved, row.path);
          const { raw_frontmatter: _rawFrontmatter, ...parsed } = parseWikiMarkdown(row.path, raw);
          if (options?.projectId) {
            const current = effectiveProjectAccess(requireVault(vaultId), options.projectId);
            const currentWidened = current?.read_all_rooms === true && rowRoom !== null && rowRoom !== options.projectId;
            if (!current || (current.pinned_commit && current.pinned_commit !== resolved)
              || !wikiProjectReachesPath(row.path, options.projectId, current.path_prefixes, { allowOtherRooms: currentWidened })
              || (!currentWidened && !wikiProjectMatches(parsed.projects, options.projectId))) throw new InputError('项目授权未覆盖该 Wiki 页面或提交');
          }
          return {
            ...page, ...parsed,
            title: parsed.title,
            summary: parsed.summary,
            body: parsed.body,
            owner: parsed.owner,
            scope: parsed.scope,
            status: parsed.status,
            review_after: parsed.review_after,
            superseded_by: parsed.superseded_by,
            search_phrases: parsed.search_phrases,
            sources: parsed.sources,
            links: parsed.links,
            locked_sections: parsed.locked_sections,
            content_sha256: sha256(raw),
            commit_sha: resolved,
            backlinks: resolved === requireVault(vaultId).published_commit
              ? computeBacklinks(vault.id, { page_id: row.page_id, path: row.path }, access, options?.projectId ?? null)
              : [],
            vault_name: vault.name,
          };
        }
      }

      // Reading one page by its id is authorized the same two ways listing is: the directory the
      // grant opens, and the projects the page names. A project that knows another project's page
      // id still may not read it (P0-1: another project's room is strictly unreadable, whether or
      // not the page names a project at all) — unless the owner turned on this grant's on-demand
      // `read_all_rooms`, which is the one explicit widening of that invariant.
      if (options?.projectId) {
        if (!wikiProjectReachesPath(page.path, options.projectId, access!.path_prefixes, { allowOtherRooms: widened })) throw new InputError('项目授权未覆盖该 Wiki 页面');
        if (!widened && !wikiProjectMatches(page.projects, options.projectId)) throw new InputError('项目授权未覆盖该 Wiki 页面');
      }
      const backlinks = computeBacklinks(vault.id, page, access, options?.projectId ?? null);

      return { ...page, backlinks, vault_name: vault.name };
    },

    // Authorized FTS5 search over Wiki vaults (either for a specific project's granted vaults or all vaults for owner console).
    searchPages(fields: { query: string; projectId?: string; vaultId?: string; pathPrefixes?: readonly string[]; loading?: WikiLoading; limit?: number; minCoverage?: number; includeDeprecated?: boolean; includeOtherRooms?: boolean }): WikiSearchHit[] {
      const query = fields.query.trim();
      if (!query) return [];
      const limit = Math.min(Math.max(fields.limit ?? 12, 1), 50);
      // Only a caller that has already checked this grant's own `read_all_rooms` passes this, and
      // only for an explicit on-demand search. The vault's default search never does.
      const widened = fields.includeOtherRooms === true;

      const allVaults = db.all<VaultRow>('SELECT * FROM wiki_vault');
      const vaultMap = new Map(allVaults.map((v) => [v.id, v]));
      const allowedVaultPrefixes = new Map<string, string[]>();
      if (fields.projectId) {
        for (const vault of allVaults) {
          if (fields.vaultId && vault.id !== fields.vaultId) continue;
          const access = effectiveProjectAccess(vault, fields.projectId);
          if (access) allowedVaultPrefixes.set(vault.id, access.path_prefixes);
        }
      } else if (fields.vaultId) {
        if (vaultMap.has(fields.vaultId)) allowedVaultPrefixes.set(fields.vaultId, []);
      } else {
        for (const vault of allVaults) allowedVaultPrefixes.set(vault.id, []);
      }
      if (allowedVaultPrefixes.size === 0) return [];

      const { index, pages } = syncFts();
      const allowedIds = new Set<string>();
      for (const [key, row] of pages.entries()) {
        const prefixes = allowedVaultPrefixes.get(row.vault_id);
        if (prefixes === undefined) continue;
        if (!fields.includeDeprecated && row.status === 'deprecated') continue;
        if (fields.loading !== undefined && row.loading !== fields.loading) continue;
        if (fields.projectId) {
          if (!wikiProjectReachesPath(row.path, fields.projectId, prefixes, { allowOtherRooms: widened })) continue;
        } else if (!wikiPathMatchesPrefixes(row.path, prefixes)) continue;
        if (fields.pathPrefixes && !wikiPathMatchesPrefixes(row.path, fields.pathPrefixes)) continue;
        if (fields.projectId) {
          const room = wikiPathRoom(row.path);
          const inOtherRoom = widened && room !== null && room !== fields.projectId;
          if (!inOtherRoom && !wikiProjectMatches(metadata(row).projects, fields.projectId)) continue;
        }
        allowedIds.add(key);
      }
      if (allowedIds.size === 0) return [];

      const minCov = fields.minCoverage ?? defaultMinCoverage(tokenizeQueryTerms(query));
      const ftsHits = index.search(query, { limit: limit * 2, allowedIds, minCoverage: minCov });
      if (ftsHits.length === 0) return [];

      // RRF boost when query directly names a page_id or path stem
      const lower = query.toLowerCase();
      const directMatches: string[] = [];
      for (const key of allowedIds) {
        const row = pages.get(key)!;
        if (row.page_id.toLowerCase().includes(lower) || row.title.toLowerCase().includes(lower)) {
          directMatches.push(key);
        }
      }
      const fused = rrfFuse([ftsHits.map((h) => h.id), directMatches]);
      const hitById = new Map(ftsHits.map((h) => [h.id, h]));

      const ordered = [...fused.entries()]
        .filter(([key]) => hitById.has(key))
        .sort((a, b) => b[1] - a[1] || (hitById.get(b[0])!.score - hitById.get(a[0])!.score))
        .slice(0, limit);

      return ordered.map(([key]) => {
        const row = pages.get(key)!;
        const hit = hitById.get(key)!;
        const vault = vaultMap.get(row.vault_id);
        return {
          vault_id: row.vault_id,
          vault_name: vault?.name ?? row.vault_id,
          page_id: row.page_id,
          path: row.path,
          title: row.title,
          summary: row.summary,
          owner: row.owner,
          scope: row.scope,
          status: row.status,
          commit_sha: row.commit_sha,
          score: hit.score,
          coverage: hit.coverage,
        };
      });
    },

    // The vault a write that names none goes to: the default one when this project may write it,
    // otherwise the only one it may. Two writable vaults and no default is the caller's to settle.
    writableVaultFor(projectId: string): WikiVault {
      const writable = projectVaultGrants(projectId).filter((vault) => vault.grant.can_propose || vault.own_room_writable);
      const chosen = writable.find((vault) => vault.is_default) ?? (writable.length === 1 ? writable[0] : undefined);
      if (!chosen) {
        throw new InputError(writable.length === 0
          ? '这个项目还没有可写的 Wiki 知识库，请先在控制台授权'
          : '有多份可写的 Wiki 知识库，请指明 vault_id');
      }
      return vaultOf(requireVault(chosen.id));
    },

    // What a write to this path would follow, for a caller that wants to know before it writes.
    effectiveWritePolicy(vaultId: string, path: string, projectId: string | null | undefined): WikiWritePolicy {
      return pathPolicy(requireVault(vaultId), safeWikiRelativePath(path), projectId);
    },

    // Retire a page in place: `status: deprecated` (and the replacement, when one is named) is
    // merged into the existing frontmatter and the rest of the document is left alone, so an
    // upsert's four gates apply unchanged.
    async deprecatePage(fields: Omit<UpdateInput, 'new_content'> & { superseded_by?: unknown }, ctx: Ctx) {
      return serialized(String(fields.vault_id), async () => {
        const vault = requireVault(String(fields.vault_id).trim());
        const path = safeWikiRelativePath(typeof fields.path === 'string' ? fields.path : '');
        const head = await resolveCommit(vault.repo_path, vault.branch);
        const superseded = typeof fields.superseded_by === 'string' && fields.superseded_by.trim() !== ''
          ? fields.superseded_by.trim() : null;
        const raw = await readBlobAtCommit(vault.repo_path, head, path);
        return proposeUpdate({
          vault_id: vault.id, project_id: fields.project_id, path,
          new_content: withWikiFrontmatter(raw,
            { status: 'deprecated', ...(superseded === null ? {} : { superseded_by: superseded }) }),
          rationale: fields.rationale, base_content_sha256: fields.base_content_sha256,
          base_mutation_version: fields.base_mutation_version, proposed_by: fields.proposed_by, source: fields.source,
        }, ctx);
      });
    },

    proposeUpdate(fields: UpdateInput, ctx: Ctx) { return this.submitUpdate(fields, ctx); },
    decideProposal(id: string, decision: ProposalDecision, ctx: Ctx) { return this.reviewProposal(id, decision, ctx); },
    submitUpdate(fields: UpdateInput, ctx: Ctx) {
      return serialized(String(fields.vault_id), () => proposeUpdate(fields, ctx));
    },
    reviewProposal(proposalId: string, decision: ProposalDecision, ctx: Ctx) {
      const row = requireProposal(proposalId);
      return serialized(row.vault_id, () => decideProposal(proposalId, decision, ctx));
    },
    approveProposals(vaultId: string, ids: readonly string[], ctx: Ctx) { return approveProposals(vaultId, ids, ctx); },
    listProposals(filter: { vaultId?: string; status?: WikiProposalStatus } = {}): WikiProposal[] {
      const clauses: string[] = [];
      const params: string[] = [];
      if (filter.vaultId) { clauses.push('vault_id = ?'); params.push(filter.vaultId); }
      if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
      const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
      return db.all<ProposalRow>('SELECT * FROM wiki_proposal' + where + ' ORDER BY created_at DESC', ...params).map(proposalOf);
    },
    revertCommit(vaultId: string, commitSha: string, ctx: Ctx = { actor: 'owner' }) {
      return serialized(vaultId, async () => {
        const vault = requireVault(vaultId);
        if (!COMMIT_HEX.test(commitSha)) throw new InputError('Wiki 提交号不合法');
        await requireCleanBranch(vault);
        const sha = await resolveCommit(vault.repo_path, commitSha);
        await runGit(vault.repo_path, ['merge-base', '--is-ancestor', sha, 'HEAD']);
        try { await runGit(vault.repo_path, [...wikiAuthor, 'revert', '--no-edit', sha]); }
        catch (error) {
          if (await runGit(vault.repo_path, ['status', '--porcelain'])) await runGit(vault.repo_path, ['revert', '--abort']);
          throw error;
        }
        const sync = await syncVault(vault.id, ctx, undefined, { skipFetch: true, incremental: true });
        schedulePush(vault, ctx);
        return sync;
      });
    },

    async stopBackground(): Promise<void> {
      cancelBackground();
      await Promise.allSettled([...commitQueues.values(), ...pushesInFlight.values()]);
    },
    closeSearchIndex(): void {
      cancelBackground();
      ftsIndex?.close();
      ftsIndex = null;
      ftsWatermark = '';
    },
  };
}

export type WikiService = ReturnType<typeof createWiki>;
