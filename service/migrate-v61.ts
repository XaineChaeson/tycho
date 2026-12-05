// The last reader of the v60 SQLite knowledge library, and the one step that leaves the Git
// Wiki as the only store of knowledge. This code runs inside one ledger migration
// transaction, with the pre-upgrade backup kept by Db. Never rewrite Run snapshots.
//
// Two answers here are fail-closed on purpose:
//   - a page whose frontmatter cannot be read is scoped to no project rather than to all of
//     them, so a missing Git object can narrow access but never widen it;
//   - active entries the offline Wiki export never took are exported here, and any failure of
//     that write throws, which rolls the step back and leaves the tables alone.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SKILL_REGISTRY_SETTING_KEY, type SkillRegistryBinding } from '../shared/skill-catalog.ts';
import { normalizeWikiPathPrefixes, parseWikiMarkdown, type WikiLoading } from '../shared/wiki.ts';
import { ulid } from './ids.ts';
import { isUnsafeSlug, MAX_SKILL_FILE_BYTES, parseSkillMarkdown, slugForLedgerEntry } from './skill-catalog.ts';

// What the migration needs from beside the ledger. `null` for a ledger opened from memory or a
// URL, where nothing can be written to disk.
export interface CutoverEnv {
  dataDir: string | null;
  skillsDir: string | null;
}

// The setting keys whose only readers are gone with the SQLite knowledge library.
const DROPPED_SETTING_KEYS = ['knowledge_entry_machines', 'legacy_decisions'];
// v60 tunables that describe the retired pipeline.
const RETIRED_TUNABLES = [
  'knowledge.externalEntry',
  'knowledge.globalEntryLimitKb',
  'knowledge.globalEntryCheckMs',
  'knowledge.curateAtPercent',
  'knowledge.logins',
  'knowledge.evidenceLimitKb',
  'knowledge.workaroundStaleDays',
];
// The four budgets that outlive the cutover, in the vocabulary of the one store that is left.
const RENAMED_TUNABLES: readonly (readonly [string, string])[] = [
  ['knowledge.briefLimitKb', 'wiki.briefLimitKb'],
  ['knowledge.snapshotLimitKb', 'wiki.snapshotLimitKb'],
  ['knowledge.entryLimitKb', 'wiki.entryLimitKb'],
  ['knowledge.catalogTriggerMaxChars', 'wiki.catalogTriggerMaxChars'],
];
const RETIRED_TABLES = ['knowledge_evidence', 'knowledge_revision', 'knowledge_proposal', 'knowledge_client', 'knowledge', 'cross_project_ref'];
const RETIRED_TASK_REASON = '知识库已改用 Git Wiki，这个系统任务随 v61 退役';
const DEFAULT_VAULT_NAME = 'Tycho Domain Wiki';

interface Entry {
  id: string;
  kind: string;
  revision: number;
  title: string;
  when_to_use: string;
  body: string;
  projects_json: string | null;
  loading: string;
  roles_json: string;
  search_phrases_json: string;
  published_by: string;
}

interface Vault {
  id: string;
  repo_path: string;
  branch: string;
  published_commit: string | null;
  is_default: number;
}

interface Lead {
  id: string;
  knowledge_prefixes_json: string;
  state: string;
}

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  SSH_ASKPASS_REQUIRE: 'never',
});

const repoPath = (path: string): string => path.replace(/\\/g, '/').replace(/^\/+/, '');

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, '--literal-pathspecs', ...args], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: gitEnv(),
  });
}

// One `git cat-file --batch` answers a whole vault: the frontmatter v61 makes queryable lives
// only in the Git blob. Bytes, not text — the protocol states each answer's size in bytes,
// which a JavaScript string's length does not give for anything but ASCII. No `encoding` is asked
// for: the answer is wanted as bytes, and Node encodes a string `input` by the same option — with
// `encoding: 'buffer'` it refuses the request outright (`ERR_UNKNOWN_ENCODING`) instead of handing
// the batch over, which is how a v60 ledger failed to reach v61 at all.
function eachBlob(repo: string, specs: readonly string[], visit: (spec: string, raw: string | null) => void): void {
  if (specs.length === 0) return;
  const out = execFileSync('git', ['-C', repo, '--literal-pathspecs', 'cat-file', '--batch'], {
    input: Buffer.from(specs.map((spec) => spec + '\n').join(''), 'utf8'),
    maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: gitEnv(),
  });
  let at = 0;
  for (const spec of specs) {
    const newline = out.indexOf(0x0a, at);
    if (newline < 0) throw new Error(`读 Wiki 页面时 git 的回答不完整：少了 ${spec}`);
    const header = out.toString('utf8', at, newline);
    if (header.endsWith(' missing')) {
      visit(spec, null);
      at = newline + 1;
      continue;
    }
    const size = Number(header.split(' ')[2]);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`读 Wiki 页面时 git 的回答认不出来：${header}`);
    const start = newline + 1;
    visit(spec, out.toString('utf8', start, start + size));
    at = start + size + 1;
  }
}

function hasColumn(conn: DatabaseSync, table: string, name: string): boolean {
  return (conn.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((col) => col.name === name);
}

function stringList(raw: string | null, what: string): string[] {
  if (raw === null) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) throw new Error(`${what}的列表不合法`);
  return parsed as string[];
}

function setting<T>(conn: DatabaseSync, key: string): T | undefined {
  const row = conn.prepare('SELECT value_json FROM setting WHERE key = ?').get(key);
  return row ? JSON.parse(String(row.value_json)) as T : undefined;
}

function audit(conn: DatabaseSync, action: string, detail: unknown): void {
  const at = new Date().toISOString();
  conn.prepare(`INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES (?, ?, ?, 'migration', ?, ?)`)
    .run(ulid(), at, at, action, JSON.stringify(detail));
}

// The columns v61 makes the vault's own, instead of a transitional setting beside it.
function widenVault(conn: DatabaseSync): void {
  if (!hasColumn(conn, 'wiki_vault', 'is_default')) {
    conn.exec(`ALTER TABLE wiki_vault ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))`);
  }
  if (!hasColumn(conn, 'wiki_vault', 'default_write_policy')) {
    conn.exec(`ALTER TABLE wiki_vault ADD COLUMN default_write_policy TEXT NOT NULL DEFAULT 'propose'
      CHECK (default_write_policy IN ('propose', 'auto_commit'))`);
  }
  if (!hasColumn(conn, 'wiki_vault', 'write_rules_json')) {
    conn.exec(`ALTER TABLE wiki_vault ADD COLUMN write_rules_json TEXT NOT NULL DEFAULT '[]'`);
  }
  // v60 answered "the default vault" with the oldest one; v61 writes the answer down.
  conn.exec(`UPDATE wiki_vault SET is_default = 1 WHERE id = (SELECT id FROM wiki_vault ORDER BY created_at, rowid LIMIT 1)`);
}

function widenPage(conn: DatabaseSync): void {
  if (!hasColumn(conn, 'wiki_page', 'loading')) {
    conn.exec(`ALTER TABLE wiki_page ADD COLUMN loading TEXT NOT NULL DEFAULT 'on_demand'
      CHECK (loading IN ('on_demand', 'resident'))`);
  }
  if (!hasColumn(conn, 'wiki_page', 'projects_json')) conn.exec('ALTER TABLE wiki_page ADD COLUMN projects_json TEXT');
  if (!hasColumn(conn, 'wiki_page', 'machines_json')) conn.exec('ALTER TABLE wiki_page ADD COLUMN machines_json TEXT');
}

// The frontmatter of every indexed page, made columns: `loading` decides what a round carries
// resident, `projects_json` decides who may see the page at all, `machines_json` who may run it.
// Returns every `migrated_from` marker found — how the offline export proves coverage, and the
// entry-to-path map a pre-exported vault's leads are scoped by — and the vaults that carry one:
// those are the vaults v61 must open a project's own room in.
function backfillPageScope(conn: DatabaseSync): { covered: Set<string>; migratedVaults: Set<string>; migratedPaths: Map<string, string[]> } {
  const covered = new Set<string>();
  const migratedVaults = new Set<string>();
  const migratedPaths = new Map<string, string[]>();
  const unreadable: string[] = [];
  const vaults = conn.prepare('SELECT id, repo_path, branch, published_commit, is_default FROM wiki_vault').all() as unknown as Vault[];
  const update = conn.prepare('UPDATE wiki_page SET loading = ?, projects_json = ?, machines_json = ? WHERE vault_id = ? AND page_id = ?');
  for (const vault of vaults) {
    const rows = conn.prepare('SELECT page_id, path, commit_sha FROM wiki_page WHERE vault_id = ? ORDER BY path').all(vault.id) as unknown as
      { page_id: string; path: string; commit_sha: string }[];
    if (rows.length === 0) continue;
    const bySpec = new Map<string, { page_id: string; path: string; commit_sha: string }>();
    const specs = rows.map((row) => {
      const spec = `${row.commit_sha}:${repoPath(row.path)}`;
      if (bySpec.has(spec)) throw new Error(`Wiki 页面索引里有两个页面指向同一份内容：${spec}`);
      bySpec.set(spec, row);
      return spec;
    });
    const unverified = (row: { page_id: string }): void => {
      unreadable.push(`${vault.id}/${row.page_id}`);
      update.run('on_demand', '[]', null, vault.id, row.page_id);
    };
    if (!existsSync(vault.repo_path)) {
      for (const row of rows) unverified(row);
      continue;
    }
    // A blob that used to be there answers `missing`; a repository that is gone is the same
    // answer, and both get the same fail-closed scope.
    eachBlob(vault.repo_path, specs, (spec, raw) => {
      const row = bySpec.get(spec)!;
      if (raw === null) {
        unverified(row);
        return;
      }
      const parsed = parseWikiMarkdown(row.path, raw);
      update.run(
        parsed.loading === 'resident' ? 'resident' : 'on_demand',
        parsed.projects === undefined ? null : JSON.stringify(parsed.projects),
        parsed.machines === undefined ? null : JSON.stringify(parsed.machines),
        vault.id, row.page_id,
      );
      if (parsed.migrated_from) {
        covered.add(parsed.migrated_from);
        migratedVaults.add(vault.id);
        // `<entry_id>@<revision>`, the marker the offline export writes; the entry id is what a
        // lead's old scope names (the same first-`@` split `scripts/migrate-knowledge-to-wiki.ts`
        // reads it back with).
        const at = parsed.migrated_from.indexOf('@');
        if (at > 0) {
          const entryId = parsed.migrated_from.slice(0, at);
          migratedPaths.set(entryId, [...(migratedPaths.get(entryId) ?? []), row.path]);
        }
      }
    });
  }
  if (unreadable.length > 0) {
    audit(conn, 'migration.wiki_page_scope_unverified', { pages: unreadable.slice(0, 200), total: unreadable.length });
  }
  return { covered, migratedVaults, migratedPaths };
}

function parseJsonList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

interface WriteRule { prefix: string; policy: string }

function parseJsonRules(raw: string | null | undefined): WriteRule[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((rule) => {
      const each = rule as { prefix?: unknown; policy?: unknown };
      return typeof each?.prefix === 'string' && each.prefix
        ? [{ prefix: each.prefix, policy: each.policy === 'auto_commit' ? 'auto_commit' : 'propose' }]
        : [];
    });
  } catch {
    return [];
  }
}

// P0-1: a project's own room inside a shared vault. A vault every project may read, or one that
// already carries migrated pages, opens `projects/<project_slug>/` to the project it names — read
// through the default access, written under the vault's own rule. Another project's room is never
// named by the expansion, so it stays shut.
//
// The path prefix is only added to a *non-empty* list: an empty list already means every path, and
// naming a room there would narrow the vault instead of opening it.
function openOwnRooms(conn: DatabaseSync, migratedVaults: ReadonlySet<string>): void {
  const ownRoom = 'projects/{project_slug}/';
  const vaults = conn.prepare(`SELECT id, default_access, default_path_prefixes_json, write_rules_json FROM wiki_vault`).all() as unknown as
    { id: string; default_access: string | null; default_path_prefixes_json: string | null; write_rules_json: string | null }[];
  const update = conn.prepare('UPDATE wiki_vault SET default_path_prefixes_json = ?, write_rules_json = ? WHERE id = ?');
  const touched: string[] = [];
  for (const vault of vaults) {
    if (vault.default_access !== 'all_projects' && !migratedVaults.has(vault.id)) continue;
    const prefixes = parseJsonList(vault.default_path_prefixes_json);
    const rules = parseJsonRules(vault.write_rules_json);
    const nextPrefixes = prefixes.length === 0 || prefixes.includes(ownRoom) ? prefixes : [...prefixes, ownRoom].sort();
    const nextRules = rules.some((rule) => rule.prefix === ownRoom)
      ? rules : [...rules, { prefix: ownRoom, policy: 'auto_commit' }];
    if (JSON.stringify(nextPrefixes) === JSON.stringify(prefixes) && JSON.stringify(nextRules) === JSON.stringify(rules)) continue;
    update.run(JSON.stringify(nextPrefixes), JSON.stringify(nextRules), vault.id);
    touched.push(vault.id);
  }
  if (touched.length > 0) audit(conn, 'migration.wiki_own_room_opened', { vaults: touched });
}

// v60 kept the write policy in `setting`, one key per vault. v61 gives the vault the column.
function moveGovernance(conn: DatabaseSync): void {
  const rows = conn.prepare(`SELECT key, value_json FROM setting WHERE key LIKE 'wiki.writePolicy.%'`).all() as unknown as
    { key: string; value_json: string }[];
  for (const row of rows) {
    const vaultId = row.key.slice('wiki.writePolicy.'.length);
    const stored = JSON.parse(row.value_json) as { defaultWritePolicy?: unknown; writeRules?: unknown };
    const rules: { prefix: string; policy: string }[] = [];
    if (Array.isArray(stored.writeRules)) {
      for (const rule of stored.writeRules as { prefix?: unknown; policy?: unknown }[]) {
        if (typeof rule?.prefix !== 'string' || !rule.prefix.trim()) continue;
        rules.push({ prefix: rule.prefix.trim(), policy: rule.policy === 'auto_commit' ? 'auto_commit' : 'propose' });
      }
    }
    conn.prepare('UPDATE wiki_vault SET default_write_policy = ?, write_rules_json = ? WHERE id = ?')
      .run(stored.defaultWritePolicy === 'auto_commit' ? 'auto_commit' : 'propose', JSON.stringify(rules), vaultId);
  }
  conn.exec(`DELETE FROM setting WHERE key LIKE 'wiki.writePolicy.%'`);
}

function activeEntries(conn: DatabaseSync): Entry[] {
  return conn.prepare(`SELECT k.id, k.kind, k.revision, r.title, r.when_to_use, r.body,
      r.projects_json, r.loading, r.roles_json, r.search_phrases_json, r.published_by
    FROM knowledge k JOIN knowledge_revision r ON r.knowledge_id = k.id AND r.revision = k.revision
    WHERE k.state = 'active' ORDER BY k.id`).all() as unknown as Entry[];
}

// The default vault, made when v60 never had one. `dataDir` is where v60 would have put it.
function defaultVault(conn: DatabaseSync, env: CutoverEnv): Vault {
  const existing = conn.prepare(`SELECT id, repo_path, branch, published_commit, is_default FROM wiki_vault
    WHERE is_default = 1 ORDER BY created_at, rowid LIMIT 1`).get() as unknown as Vault | undefined;
  const vault = existing ?? (() => {
    const first = conn.prepare('SELECT id, repo_path, branch, published_commit, is_default FROM wiki_vault ORDER BY created_at, rowid LIMIT 1')
      .get() as unknown as Vault | undefined;
    if (!first) return undefined;
    conn.prepare('UPDATE wiki_vault SET is_default = 1 WHERE id = ?').run(first.id);
    return { ...first, is_default: 1 };
  })();
  if (vault) {
    initializeRepo(vault.repo_path);
    return vault;
  }
  if (env.dataDir === null) {
    throw new Error('账本里还有没导出到 Wiki 的知识，但这次打开没有数据目录，无法落盘：请在服务的数据目录里打开再升级');
  }
  const path = join(env.dataDir, 'wiki');
  initializeRepo(path);
  const at = new Date().toISOString();
  const id = ulid();
  conn.prepare(`INSERT INTO wiki_vault (id, created_at, updated_at, name, description, repo_path, branch,
      published_commit, last_synced_at, sync_error, remote_url, auto_push, last_pushed_commit, push_error,
      default_access, default_path_prefixes_json, last_patrol_at, last_patrol_issues, last_patrol_summary,
      is_default, default_write_policy, write_rules_json)
    VALUES (?, ?, ?, ?, '', ?, 'main', ?, ?, NULL, NULL, 0, NULL, NULL, 'granted_only', '[]', NULL, 0, NULL, 1, 'propose', '[]')`)
    .run(id, at, at, DEFAULT_VAULT_NAME, path, git(path, ['rev-parse', 'HEAD']).trim(), at);
  return { id, repo_path: path, branch: 'main', published_commit: null, is_default: 1 };
}

function initializeRepo(path: string): void {
  if (gitRepository(path)) return;
  mkdirSync(join(path, 'global'), { recursive: true });
  mkdirSync(join(path, 'projects'), { recursive: true });
  writeFileSync(join(path, 'SCHEMA.md'), '# Wiki 页面格式\n\n用 Markdown 编写页面。可在文首设置 title、summary、projects 和 loading。\n');
  writeFileSync(join(path, 'index.md'), '# 知识目录\n');
  writeFileSync(join(path, 'global', '.gitkeep'), '');
  writeFileSync(join(path, 'projects', '.gitkeep'), '');
  git(path, ['init', '-q', '-b', 'main']);
  git(path, ['add', '-A']);
  git(path, ['-c', 'user.name=Tycho Wiki', '-c', 'user.email=tycho@local', 'commit', '-q', '-m', 'wiki: 初始化知识库']);
}

function gitRepository(path: string): boolean {
  try {
    git(path, ['rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

// `projects/<project>/<id>.md` for an entry exactly one project owns, `global/<id>.md` for one that
// is global or names several. Never a shared `migrated/` folder: an imported page belongs where the
// project it came from reads, and an entry keeps its full text as its own page (P0-3). The offline
// script places pages the same way, so a second run finds them where the first left them.
function exportPath(entry: Entry): string {
  if (isUnsafeSlug(entry.id)) throw new Error(`知识编号不能用作文件名，无法导出：${entry.id}`);
  const named = entry.projects_json === null
    ? []
    : stringList(entry.projects_json, '项目').filter((id) => id !== '*' && !isUnsafeSlug(id));
  return named.length === 1 ? `projects/${named[0]!}/${entry.id}.md` : `global/${entry.id}.md`;
}

function yamlLines(fields: Record<string, string | string[] | null>): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) continue;
    if (Array.isArray(value)) lines.push(`${key}${value.length ? ':' : ': []'}`, ...value.map((item) => `  - ${JSON.stringify(item)}`));
    else lines.push(`${key}: ${JSON.stringify(value.replace(/[\r\n]+/g, ' '))}`);
  }
  return lines;
}

function pageMarkdown(entry: Entry, projects: string[] | null, machineIds: string[] | null): string {
  const path = exportPath(entry);
  const body = entry.body.replace(/\r\n/g, '\n');
  return ['---', ...yamlLines({
    id: path.replace(/\.md$/, ''),
    title: entry.title,
    summary: entry.when_to_use,
    owner: entry.published_by.trim() ? entry.published_by : 'router',
    scope: projects?.length ? projects.join(', ') : 'global',
    status: 'active',
    search_phrases: stringList(entry.search_phrases_json, '检索短语'),
    loading: entry.loading === 'resident' ? 'resident' : 'on_demand',
    projects: projects ?? ['*'],
    machines: machineIds,
    migrated_from: `${entry.id}@${entry.revision}`,
  }), '---', '', body, ...(/^##\s+My Notes/im.test(body) ? [] : ['', '## My Notes', ''])].join('\n');
}

function uniqueSlug(entry: Entry, taken: ReadonlySet<string>): string {
  const base = slugForLedgerEntry(entry.title, entry.id);
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base}-${n}`;
  return candidate;
}

// Preserve the registry bytes written by the v61 cutover.
type SkillRegistryMap = Record<string, SkillRegistryBinding & { roles?: string[] }>;

interface ExportPlan {
  pages: Map<string, string>;
  skills: Map<string, string>;
  registry: SkillRegistryMap;
}

// The active entries the offline export never took: a knowledge page proves its entry through
// `migrated_from`; a skill is proven when a bound skills directory already holds its body.
function planExport(conn: DatabaseSync, covered: ReadonlySet<string>, env: CutoverEnv): ExportPlan {
  const entries = activeEntries(conn);
  const machines = setting<Record<string, string[] | null>>(conn, 'knowledge_entry_machines') ?? {};
  const registry = setting<SkillRegistryMap>(conn, SKILL_REGISTRY_SETTING_KEY) ?? {};
  const pages = new Map<string, string>();
  const skills = new Map<string, string>();
  const nextRegistry: SkillRegistryMap = { ...registry };
  const bodies = new Map<string, string>();
  if (env.skillsDir !== null) {
    for (const slug of Object.keys(registry)) {
      if (isUnsafeSlug(slug)) continue;
      const file = join(env.skillsDir, slug, 'SKILL.md');
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > MAX_SKILL_FILE_BYTES) continue;
      bodies.set(slug, parseSkillMarkdown(readFileSync(file, 'utf8'), slug).body.replace(/\r\n/g, '\n').trim());
    }
  }
  for (const entry of entries) {
    if (entry.kind === 'knowledge') {
      if (!covered.has(`${entry.id}@${entry.revision}`)) pages.set(entry.id, exportPath(entry));
      continue;
    }
    const wanted = entry.body.replace(/\r\n/g, '\n').trim();
    if ([...bodies.values()].includes(wanted)) continue;
    const slug = uniqueSlug(entry, new Set([...Object.keys(nextRegistry), ...skills.values()]));
    skills.set(entry.id, slug);
    nextRegistry[slug] = {
      enabled: true,
      loading: (entry.loading === 'resident' ? 'resident' : 'on_demand') as WikiLoading,
      project_ids: entry.projects_json === null ? null : stringList(entry.projects_json, '项目'),
      roles: stringList(entry.roles_json, '岗位'),
      machine_ids: Object.hasOwn(machines, entry.id) ? machines[entry.id] ?? null : null,
    };
  }
  return { pages, skills, registry: nextRegistry };
}

// Writes what the offline export left behind, commits it and indexes it, all before the tables
// go. A failure anywhere in here throws, and the transaction takes the tables back with it.
function exportUndelivered(conn: DatabaseSync, env: CutoverEnv, covered: ReadonlySet<string>): void {
  const plan = planExport(conn, covered, env);
  if (plan.pages.size === 0 && plan.skills.size === 0) return;
  const vault = defaultVault(conn, env);
  const entries = new Map(activeEntries(conn).map((entry) => [entry.id, entry]));
  const machines = setting<Record<string, string[] | null>>(conn, 'knowledge_entry_machines') ?? {};
  const written: string[] = [];
  const markdown = new Map<string, string>();
  for (const [entryId, path] of plan.pages) {
    const entry = entries.get(entryId)!;
    const text = pageMarkdown(entry, entry.projects_json === null ? null : stringList(entry.projects_json, '项目'),
      Object.hasOwn(machines, entryId) ? machines[entryId] ?? null : null);
    markdown.set(path, text);
    const target = join(vault.repo_path, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    written.push(path);
  }
  for (const [entryId, slug] of plan.skills) {
    if (env.skillsDir === null) throw new Error('账本里还有没导出的技能，但这次打开没有技能目录，无法落盘');
    const entry = entries.get(entryId)!;
    const target = join(env.skillsDir, slug, 'SKILL.md');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, ['---', `name: ${JSON.stringify(entry.title)}`, `description: ${JSON.stringify(entry.when_to_use)}`,
      '---', '', entry.body, ''].join('\n'));
  }
  if (plan.pages.size > 0) {
    git(vault.repo_path, ['add', '--', ...[...plan.pages.values()].map(repoPath)]);
    // A retry after a crash between the write and the commit finds the pages already committed
    // and the index clean; committing then would fail on an empty change.
    let staged = false;
    try {
      git(vault.repo_path, ['diff', '--cached', '--quiet']);
    } catch {
      staged = true;
    }
    if (staged) {
      git(vault.repo_path, ['-c', 'user.name=Tycho Wiki', '-c', 'user.email=tycho@local', 'commit', '-q',
        '-m', `wiki: 承接 v60 账本里未导出的 ${plan.pages.size} 条知识`]);
    }
  }
  const commit = git(vault.repo_path, ['rev-parse', 'HEAD']).trim();
  const at = new Date().toISOString();
  const insert = conn.prepare(`INSERT INTO wiki_page (vault_id, page_id, path, title, summary, body, owner, scope, status,      review_after, superseded_by, search_phrases_json, sources_json, links_json, locked_sections_json,
      content_sha256, commit_sha, mutation_version, dirty, updated_at, loading, projects_json, machines_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`);
  for (const [path, text] of markdown) {
    const parsed = parseWikiMarkdown(path, text);
    if (conn.prepare('SELECT 1 FROM wiki_page WHERE vault_id = ? AND page_id = ?').get(vault.id, parsed.page_id)) continue;
    insert.run(vault.id, parsed.page_id, path, parsed.title, parsed.summary, parsed.body, parsed.owner, parsed.scope,
      parsed.status, parsed.review_after, parsed.superseded_by, JSON.stringify(parsed.search_phrases),
      JSON.stringify(parsed.sources), JSON.stringify(parsed.links), JSON.stringify(parsed.locked_sections),
      createHash('sha256').update(text, 'utf8').digest('hex'), commit, at,
      parsed.loading === 'resident' ? 'resident' : 'on_demand',
      parsed.projects === undefined ? null : JSON.stringify(parsed.projects),
      parsed.machines === undefined ? null : JSON.stringify(parsed.machines));
  }
  if (plan.pages.size > 0 || plan.skills.size > 0) {
    conn.prepare('UPDATE wiki_vault SET published_commit = ?, last_synced_at = ?, updated_at = ? WHERE id = ?')
      .run(commit, at, at, vault.id);
  }
  conn.prepare('INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json')
    .run(ulid(), at, SKILL_REGISTRY_SETTING_KEY, JSON.stringify(mergeRegistry(conn, plan.registry)));
  audit(conn, 'migration.wiki_export', { vault_id: vault.id, pages: Object.fromEntries(plan.pages), skills: Object.fromEntries(plan.skills), commit });
}

// P1: the registry is merged by slug, key by key. A binding the owner set by hand before the
// upgrade is never dropped because the migration happened to know the same slug.
function mergeRegistry(conn: DatabaseSync, promoted: SkillRegistryMap): SkillRegistryMap {
  return { ...(setting<SkillRegistryMap>(conn, SKILL_REGISTRY_SETTING_KEY) ?? {}), ...promoted };
}

// A domain lead's read scope was a list of knowledge titles or ids; v61 records the page paths
// those entries became. The mapping has two sources, because a page says where it came from:
// the `migrated_from` frontmatter of every page the vault already holds (what an offline export
// before the upgrade left, and what an earlier attempt of this migration wrote) and the audit of
// the fallback export this run wrote. Reading only the audit leaves a pre-exported vault's leads
// scoped by titles no path matches — the same ledger would then read differently depending on
// which of the two upgrade paths the operator took. A prefix nothing maps to is kept as it is: it
// then matches no path, which narrows the lead's reading rather than widening it. A lead that is
// no longer active reads without a scope of its own, so its list is emptied rather than mapped.
function mapLeadPrefixes(conn: DatabaseSync, migratedPaths: ReadonlyMap<string, readonly string[]>): void {
  const leads = conn.prepare('SELECT id, knowledge_prefixes_json, state FROM project_lead').all() as unknown as Lead[];
  const pageOfEntry = new Map<string, string[]>();
  for (const [entryId, paths] of migratedPaths) pageOfEntry.set(entryId, [...paths]);
  for (const row of conn.prepare(`SELECT detail_json FROM change WHERE action = 'migration.wiki_export' ORDER BY seq`).all() as unknown as { detail_json: string }[]) {
    const detail = JSON.parse(row.detail_json) as { pages?: Record<string, string> };
    for (const [entryId, path] of Object.entries(detail.pages ?? {})) pageOfEntry.set(entryId, [...(pageOfEntry.get(entryId) ?? []), path]);
  }
  const entries = conn.prepare(`SELECT k.id, r.title FROM knowledge k JOIN knowledge_revision r
    ON r.knowledge_id = k.id AND r.revision = k.revision WHERE k.state = 'active'`).all() as unknown as { id: string; title: string }[];
  conn.exec('ALTER TABLE project_lead RENAME COLUMN knowledge_prefixes_json TO wiki_prefixes_json');
  if (leads.length === 0) return;
  // Prepared after the rename: SQLite resolves the column when the statement is compiled.
  const update = conn.prepare('UPDATE project_lead SET wiki_prefixes_json = ? WHERE id = ?');
  for (const lead of leads) {
    if (lead.state !== 'active') {
      update.run('[]', lead.id);
      continue;
    }
    const old = stringList(lead.knowledge_prefixes_json, '分管知识前缀');
    if (old.length === 0) {
      update.run('[]', lead.id);
      continue;
    }
    const paths = new Set<string>();
    for (const entry of entries) {
      if (!old.some((prefix) => entry.id.startsWith(prefix) || entry.title.startsWith(prefix))) continue;
      for (const path of pageOfEntry.get(entry.id) ?? []) paths.add(path);
    }
    const sorted = [...paths].sort();
    try {
      update.run(JSON.stringify(sorted.length === 0 ? old : normalizeWikiPathPrefixes(sorted)), lead.id);
    } catch {
      update.run(JSON.stringify(old), lead.id);
    }
  }
}

// A system Task the retired pipeline owns has no pipeline to finish it. One with a round still
// running is held for the owner rather than ended under it; the rest close where they stand.
function retireKnowledgeTasks(conn: DatabaseSync): void {
  const open = conn.prepare(`SELECT id FROM task WHERE knowledge_json IS NOT NULL AND state NOT IN ('done', 'abandoned')`).all() as unknown as { id: string }[];
  const running = conn.prepare(`SELECT 1 FROM run WHERE task_id = ? AND state <> 'ended'`);
  const abandon = conn.prepare(`UPDATE task SET state = 'abandoned', reason = ?, closed_at = ? WHERE id = ?`);
  const hold = conn.prepare(`UPDATE task SET state = 'held', reason = ? WHERE id = ?`);
  const at = new Date().toISOString();
  for (const { id } of open) {
    if (running.get(id)) hold.run(`${RETIRED_TASK_REASON}；它还有一个没结束的轮次，等它结束后由你处置`, id);
    else abandon.run(RETIRED_TASK_REASON, at, id);
  }
}

// A finished knowledge Task still looks like an ordinary resumable thread once the pipeline it
// belonged to is gone. Archive it here, before the column that identifies it is dropped, so it
// leaves the recent-thread rail instead of mixing into it.
function archiveFinishedKnowledgeTasks(conn: DatabaseSync): void {
  conn.prepare(`UPDATE task SET thread_archived_at = COALESCE(thread_archived_at, ?)
    WHERE knowledge_json IS NOT NULL AND state = 'done'`).run(new Date().toISOString());
}

function dropKnowledge(conn: DatabaseSync): void {
  const present = new Set((conn.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((row) => row.name));
  for (const table of RETIRED_TABLES) {
    if (present.has(table)) conn.exec(`DROP TABLE ${table}`);
  }
}

// The two queues the one store that is left has no place for: the old long-term rulings
// (`legacy_decisions`, each of which the retired pipeline handed to the knowledge gate as a
// proposal) and the proposals that were still waiting for the owner. A Wiki page is written and
// live, or proposed by whoever writes it next; there is no queue of half-decided knowledge to move
// them into. They are therefore written down here, with their own words, so that the cutover can be
// audited afterwards — dropping them without a trace is the failure this guards.
function recordUncarried(conn: DatabaseSync): void {
  const setting = conn.prepare(`SELECT value_json FROM setting WHERE key = 'legacy_decisions'`).get() as { value_json: string } | undefined;
  const rulings = ((): { id: string; text: string; project_id: string | null }[] => {
    if (!setting) return [];
    try {
      const parsed = JSON.parse(String(setting.value_json)) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.flatMap((raw) => {
        const item = raw as { id?: unknown; text?: unknown; project_id?: unknown };
        return typeof item?.id === 'string'
          ? [{
            id: item.id,
            text: typeof item.text === 'string' ? item.text.slice(0, 500) : '',
            project_id: typeof item.project_id === 'string' ? item.project_id : null,
          }]
          : [];
      });
    } catch {
      return [];
    }
  })();
  if (rulings.length > 0) {
    audit(conn, 'migration.legacy_decisions_uncarried', { total: rulings.length, items: rulings.slice(0, 200) });
  }

  if (!conn.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_proposal'`).get()) return;
  // `gating`, `awaiting_owner` and `stale` are the states a proposal never landed in: a
  // `published` one became an active entry, which `exportUndelivered` carries into the Wiki.
  const waiting = conn.prepare(`SELECT id, kind, state, request_id, change_json FROM knowledge_proposal
    WHERE state IN ('gating', 'awaiting_owner', 'stale') ORDER BY created_at`).all() as unknown as
    { id: string; kind: string; state: string; request_id: string | null; change_json: string }[];
  if (waiting.length === 0) return;
  audit(conn, 'migration.knowledge_proposals_uncarried', {
    total: waiting.length,
    items: waiting.slice(0, 200).map((row) => ({
      id: row.id, kind: row.kind, state: row.state, request_id: row.request_id, title: firstOutputTitle(row.change_json),
    })),
  });
}

// The title of a proposal's first output, as the owner would have read it.
function firstOutputTitle(changeJson: string): string {
  try {
    const change = JSON.parse(changeJson) as { outputs?: { title?: unknown }[] };
    const title = change.outputs?.[0]?.title;
    return typeof title === 'string' ? title.slice(0, 200) : '';
  } catch {
    return '';
  }
}

function dropTaskKnowledge(conn: DatabaseSync): void {
  if (!hasColumn(conn, 'task', 'knowledge_json')) return;
  for (const row of conn.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '%knowledge_json%'`).all() as unknown as { name: string }[]) {
    conn.exec(`DROP INDEX "${row.name.replace(/"/g, '""')}"`);
  }
  conn.exec('ALTER TABLE task DROP COLUMN knowledge_json');
}

function cleanSettings(conn: DatabaseSync): void {
  for (const key of DROPPED_SETTING_KEYS) conn.prepare('DELETE FROM setting WHERE key = ?').run(key);
  const row = conn.prepare(`SELECT value_json FROM setting WHERE key = 'tunables'`).get();
  if (!row) return;
  const tunables = JSON.parse(String(row.value_json)) as Record<string, unknown>;
  const dropped: string[] = [];
  // The budgets that outlive the cutover take the Wiki vocabulary first; only then is anything
  // still saying `knowledge.` the retired pipeline's, including the seven named here.
  for (const [from, to] of RENAMED_TUNABLES) {
    if (!(from in tunables)) continue;
    if (!(to in tunables)) tunables[to] = tunables[from];
    delete tunables[from];
  }
  for (const key of RETIRED_TUNABLES) if (key in tunables) { delete tunables[key]; dropped.push(key); }
  for (const key of Object.keys(tunables)) {
    if (!key.startsWith('knowledge.')) continue;
    delete tunables[key];
    dropped.push(key);
  }
  conn.prepare(`UPDATE setting SET value_json = ? WHERE key = 'tunables'`).run(JSON.stringify(tunables));
  if (dropped.length > 0) audit(conn, 'migration.tunables_retired', { keys: dropped.sort() });
}

function assertHealthy(conn: DatabaseSync): void {
  if (conn.prepare('PRAGMA foreign_key_check').get()) throw new Error('v61 迁移后外键引用不完整');
  if (conn.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('v61 迁移后账本完整性检查失败');
}

export function migrateTo61(conn: DatabaseSync, env: CutoverEnv = { dataDir: null, skillsDir: null }): void {
  widenVault(conn);
  widenPage(conn);
  const { covered, migratedVaults, migratedPaths } = backfillPageScope(conn);
  moveGovernance(conn);
  exportUndelivered(conn, env, covered);
  openOwnRooms(conn, migratedVaults);
  mapLeadPrefixes(conn, migratedPaths);
  retireKnowledgeTasks(conn);
  archiveFinishedKnowledgeTasks(conn);
  recordUncarried(conn);
  dropKnowledge(conn);
  dropTaskKnowledge(conn);
  cleanSettings(conn);
  assertHealthy(conn);
}
