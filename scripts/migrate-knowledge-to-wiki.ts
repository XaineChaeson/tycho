// Offline v60 export. The source connection is read-only; a temporary local Git index lets
// dry-run and publication lint exactly the same tree, without checking out unverified files.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Db, openStoppedLedger } from '../service/db.ts';
import { isUnsafeSlug, MAX_SKILL_FILE_BYTES, parseSkillMarkdown, slugForLedgerEntry } from '../service/skill-catalog.ts';
import { assertNoWikiSecrets, createWiki } from '../service/wiki.ts';
import { ENTRY_MACHINES_SETTING_KEY, type SkillRegistryMap } from '../shared/skill-catalog.ts';
import {
  extractHumanLockedSections, findViolatedHumanLockedSection, normalizeWikiPathPrefixes, parseWikiCitation, parseWikiMarkdown,
} from '../shared/wiki.ts';
import type { Loading } from '../shared/knowledge.ts';

const DEFAULT_BRANCH = 'migrate/v61-wiki-unification';
const PATCH_PATH = '.tycho-wiki-migration.json';
type Entry = {
  id: string; kind: string; revision: number; title: string; when_to_use: string; body: string;
  projects: string[] | null; machines: string[] | null; roles: string[]; phrases: string[];
  loading: Loading; published_by: string;
};
type EntryRow = Omit<Entry, 'projects' | 'machines' | 'roles' | 'phrases'> & {
  projects_json: string | null; roles_json: string; search_phrases_json: string;
};
type Lead = { id: string; project_id: string; knowledge_prefixes_json: string };
type Page = { path: string; raw: string; parsed: ReturnType<typeof parseWikiMarkdown> };
type SkillChange = { file: string; before: string | null; after: string };

function strings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim())) throw new Error(field + ' 的列表不合法');
  return value;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('映射必须是 JSON 对象');
  return value as Record<string, unknown>;
}
function loadSnapshot(path: string) {
  const db = openStoppedLedger(path);
  try {
    db.exec('BEGIN');
    const setting = (key: string) => {
      const row = db.prepare('SELECT value_json FROM setting WHERE key = ?').get(key);
      return row ? JSON.parse(String(row.value_json)) : undefined;
    };
    if (setting('schema_version') !== 60) throw new Error('此脚本只读取 v60 账本');
    const machines = record(setting(ENTRY_MACHINES_SETTING_KEY) ?? {});
    const total = Number(db.prepare("SELECT count(*) AS n FROM knowledge WHERE state = 'active'").get()!.n);
    const rows = db.prepare(`SELECT k.id, k.kind, r.* FROM knowledge k JOIN knowledge_revision r
      ON r.knowledge_id = k.id AND r.revision = k.revision WHERE k.state = 'active' ORDER BY k.id`).all() as unknown as EntryRow[];
    if (rows.length !== total) throw new Error('完整性校验失败：活跃条目缺少当前修订');
    const entries: Entry[] = rows.map(row => {
      if (!['knowledge', 'skill'].includes(row.kind) || !['resident', 'on_demand'].includes(row.loading)) {
        throw new Error('账本条目类型或加载方式不合法：' + row.id);
      }
      if (isUnsafeSlug(row.id)) throw new Error('条目编号不合法');
      const projects = row.projects_json === null ? null : strings(JSON.parse(row.projects_json), 'projects');
      if (projects?.some(id => isUnsafeSlug(id) || id === '*')) throw new Error('项目编号不能用作目录：' + row.id);
      const allowance = Object.hasOwn(machines, row.id) ? machines[row.id] : null;
      return { ...row, projects, machines: allowance === null ? null : strings(allowance, 'machines'),
        roles: strings(JSON.parse(row.roles_json), 'roles'), phrases: strings(JSON.parse(row.search_phrases_json), 'search_phrases') };
    });
    const leads = db.prepare('SELECT id, project_id, knowledge_prefixes_json FROM project_lead ORDER BY id').all() as unknown as Lead[];
    const vaults = db.prepare('SELECT id, repo_path, published_commit FROM wiki_vault').all() as unknown as
      { id: string; repo_path: string; published_commit: string | null }[];
    return { total, entries, leads, vaults };
  } finally {
    db.close();
  }
}

// Git blob bytes, including the body's original CRLFs, never pass through checkout filters.
function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', ['-C', cwd, '--literal-pathspecs', '-c', 'commit.gpgSign=false', ...args],
    { encoding: 'utf8', input, windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}
function treeFiles(repo: string, base: string) {
  const pages: Page[] = [];
  let previousSlugs: Record<string, unknown> = {};
  let generated = new Set<string>();
  for (const line of git(repo, ['ls-tree', '-rz', base]).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const path = line.slice(tab + 1);
    if ((!path.toLowerCase().endsWith('.md') || path.startsWith('raw/')) && path !== PATCH_PATH) continue;
    const [mode, , oid] = line.slice(0, tab).split(' ');
    if (mode !== '100644' && mode !== '100755') throw new Error('迁移目标必须是普通文件：' + path);
    const raw = git(repo, ['cat-file', 'blob', oid!]);
    if (path === PATCH_PATH) {
      const patch = record(JSON.parse(raw));
      if (patch.format !== 1) throw new Error('无法识别已有迁移清单格式');
      previousSlugs = record(patch.skill_slugs);
      generated = new Set(strings(patch.generated_pages, 'generated_pages'));
    } else {
      pages.push({ path, raw, parsed: parseWikiMarkdown(path, raw) });
    }
  }
  return { pages, previousSlugs, generated };
}

type Fields = Record<string, string | string[] | null>;
function yamlLines(fields: Fields): string[] {
  const lines: string[] = [];
  for (const [key, val] of Object.entries(fields)) {
    if (val === null) continue;
    if (Array.isArray(val)) {
      lines.push(key + (val.length ? ':' : ': []'), ...val.map(item => '  - ' + JSON.stringify(item)));
    } else lines.push(key + ': ' + JSON.stringify(val.replace(/[\r\n]+/g, ' ')));
  }
  return lines;
}

// Preserve every byte outside the four owned metadata fields, including unknown YAML and
// human-authored blocks. The Wiki parser owns interpretation of the resulting document.
function mergeFields(raw: string, fields: Fields): string {
  const match = /^---[ \t]*(\r?\n)([\s\S]*?)^---[ \t]*(?=\r?$)/m.exec(raw);
  if (!match || match.index !== 0) {
    if (raw.startsWith('---')) throw new Error('既有页面的 Frontmatter 没有结束边界');
    return ['---', ...yamlLines(fields), '---', raw].join('\n');
  }
  const eol = match[1]!;
  const untouched = match[2]!.replace(/^([\w-]+)[ \t]*:.*(?:\r?\n(?:[ \t]+|-[ \t]+)[^\r\n]*)*\r?\n/gm,
    (block, key: string) => Object.hasOwn(fields, key.toLowerCase()) ? '' : block);
  return '---' + eol + untouched + yamlLines(fields).join(eol) + eol + '---' + raw.slice(match[0].length);
}
function wikiPath(entry: Entry) {
  const dir = entry.projects === null ? 'global' :
    entry.projects.length === 1 ? 'projects/' + entry.projects[0] : 'global/shared';
  return dir + '/' + entry.id + '.md';
}
function bodyWithoutNotes(body: string): string {
  let text = body.replace(/\r\n?/g, '\n');
  for (const block of extractHumanLockedSections(text)) text = text.replace(block, '');
  return text.trim();
}
function scopeContains(current: string[] | undefined, desired: string[] | null): boolean {
  return current === undefined || (desired !== null && desired.every(id => current.includes(id)));
}
function wikiPlan(entries: Entry[], pages: Page[], mapping: Record<string, unknown>, targetVaults: Set<string>, generated: Set<string>) {
  const byPath = new Map(pages.map(page => [page.path, page]));
  const byId = new Map(pages.map(page => [page.parsed.page_id, page]));
  const imported = pages.filter(page => page.parsed.migrated_from);
  const bySource = new Map(imported.map(page => [page.parsed.migrated_from!.split('@')[0], page]));
  if (byId.size !== pages.length || bySource.size !== imported.length) throw new Error('知识库的页面编号或 migrated_from 重复');
  const paths = new Map<string, string>();
  const used = new Set<string>();
  const changes = new Map<string, string>();
  const active = new Set(entries.map(entry => entry.id));
  for (const id of Object.keys(mapping)) if (!active.has(id)) throw new Error('--map 包含未知或非活跃知识编号：' + id);
  for (const entry of entries) {
    const key = entry.id + '@' + entry.revision;
    let page = bySource.get(entry.id);
    if (page && page.parsed.migrated_from !== key) throw new Error('页面已迁入另一修订，请人工核对：' + page.path);
    const explicit = Object.hasOwn(mapping, entry.id) ? mapping[entry.id] : undefined;
    if (explicit !== undefined) {
      if (typeof explicit !== 'string' || !byPath.has(explicit)) throw new Error('--map 目标页面不存在：' + entry.id);
      if (page && page.path !== explicit) throw new Error('--map 与已记录迁移目标冲突：' + entry.id);
      page = byPath.get(explicit);
    } else if (!page) {
      const refs = (entry.body + ' ' + entry.when_to_use).match(/wiki:[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.\/@-]+/gu) ?? [];
      for (const ref of refs) {
        const cited = parseWikiCitation(ref.replace(/\.+$/, ''))!;
        const target = byId.get(cited.pageId) ?? byPath.get(cited.pageId);
        if (!targetVaults.has(cited.vaultId) || !target) throw new Error('无法核对 Wiki 引用，请用 --map 指明目标页面：' + entry.id);
        if (page && page.path !== target.path) throw new Error('条目有多个 Wiki 引用，请用 --map 指明：' + entry.id);
        page = target;
      }
    }
    const path = page?.path ?? wikiPath(entry);
    if (!page && byId.has(path.slice(0, -3))) throw new Error('新页的页面编号已被占用：' + path);
    if (used.has(path) || (!page && byPath.has(path)) || (page?.parsed.migrated_from && page.parsed.migrated_from !== key)) {
      throw new Error('多条来源或已有页面占用迁移目标：' + path);
    }
    used.add(path);
    paths.set(entry.id, path);
    const fields = { loading: entry.loading, projects: entry.projects ?? ['*'], machines: entry.machines, migrated_from: key };
    if (page) {
      const p = page.parsed;
      if ((!p.projects?.includes('*') && !scopeContains(p.projects, entry.projects)) || !scopeContains(p.machines, entry.machines)) {
        throw new Error('合并将扩大既有页面的项目或机器范围，请先核对：' + path);
      }
      if (p.migrated_from === key) {
        if (p.loading !== entry.loading || JSON.stringify(p.projects) !== JSON.stringify(fields.projects) ||
            JSON.stringify(p.machines ?? null) !== JSON.stringify(fields.machines)) throw new Error('已迁页面的范围与来源不一致：' + path);
        if (generated.has(entry.id) && bodyWithoutNotes(p.body) !== bodyWithoutNotes(entry.body)) {
          throw new Error('已迁页面的正文与账本修订不一致，请先核对：' + path);
        }
        continue;
      }
    } else generated.add(entry.id);
    const raw = page ? mergeFields(page.raw, fields) : [
      '---', ...yamlLines({ id: path.slice(0, -3), title: entry.title, summary: entry.when_to_use, owner: entry.published_by,
        scope: entry.projects?.join(', ') ?? 'global', status: 'active', search_phrases: entry.phrases, ...fields }),
      '---', '', entry.body, '', ...(parseWikiMarkdown(path, entry.body).locked_sections.some(section => /^##\s+My Notes/im.test(section)) ? [] : ['## My Notes', '']),
    ].join('\n');
    if (page && findViolatedHumanLockedSection(page.raw, raw) !== null) throw new Error('合并元数据会改动人类锁定区块：' + path);
    changes.set(path, raw);
    assertNoWikiSecrets(raw, path);
  }
  for (const page of pages) assertNoWikiSecrets(page.raw, page.path);
  return { paths, changes };
}

function skillPlan(root: string, entries: Entry[], previous: Record<string, unknown>) {
  const byMarker = new Map<string, string>();
  const files = new Map<string, string>();
  if (existsSync(root)) for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || isUnsafeSlug(dir.name)) continue;
    const file = join(root, dir.name, 'SKILL.md');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_SKILL_FILE_BYTES) continue;
    const raw = readFileSync(file, 'utf8');
    files.set(dir.name, raw);
    const id = parseSkillMarkdown(raw, dir.name).managedLedgerId;
    if (!id) continue;
    if (byMarker.has(id)) throw new Error('多份技能声明同一账本编号：' + id);
    byMarker.set(id, dir.name);
  }
  const slugs: Record<string, string> = Object.create(null);
  const registry: SkillRegistryMap = Object.create(null);
  const changes: SkillChange[] = [];
  const reserved = new Set([...byMarker.values(), ...Object.values(previous)]);
  for (const entry of entries) {
    const base = slugForLedgerEntry(entry.title, entry.id);
    let slug = byMarker.get(entry.id) ?? previous[entry.id];
    if (slug === undefined) {
      const occupied = (name: string) => reserved.has(name) || Object.hasOwn(registry, name);
      let candidate = base;
      for (let n = 1; occupied(candidate); n++) candidate = base + '-' + entry.id.slice(-6).toLowerCase() + (n > 1 ? '-' + n : '');
      slug = candidate;
    }
    if (typeof slug !== 'string' || isUnsafeSlug(slug) || Object.hasOwn(registry, slug)) throw new Error('技能目录无效或重名：' + entry.id);
    const dir = join(root, slug);
    const file = join(dir, 'SKILL.md');
    const before = files.get(slug) ?? null;
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || (before === null && lstatSync(file, { throwIfNoEntry: false })))) {
      throw new Error('技能目标是链接、过大或无法读取：' + slug);
    }
    if (before !== null && parseSkillMarkdown(before, slug).body.replace(/\r\n/g, '\n') !== entry.body.trim().replace(/\r\n/g, '\n')) {
      throw new Error('技能正文与账本不一致，请先核对：' + slug);
    }
    const raw = before ?? ['---', 'name: ' + JSON.stringify(entry.title), 'description: ' + JSON.stringify(entry.when_to_use), '---', '', entry.body, ''].join('\n');
    const after = raw.replace(/<!--\s*tycho-ledger:\s*([^\s@>]+)@(\d+)\s*-->[ \t]*(?:\r?\n)?/g, (_line, id: string, rev: string) => {
      if (id !== entry.id || Number(rev) !== entry.revision) throw new Error('技能标记与当前修订不符：' + slug);
      return '';
    });
    assertNoWikiSecrets(after, slug);
    if (after !== before) changes.push({ file, before, after });
    slugs[entry.id] = slug;
    registry[slug] = { enabled: true, loading: entry.loading, project_ids: entry.projects, roles: entry.roles, machine_ids: entry.machines };
  }
  return { slugs, registry, changes };
}

function stageBlob(repo: string, path: string, raw: string) {
  const oid = git(repo, ['hash-object', '-w', '--stdin'], raw).trim();
  const existing = git(repo, ['ls-files', '--stage', '--', path]);
  const mode = existing.startsWith('100755 ') ? '100755' : '100644';
  git(repo, ['update-index', '--add', '--cacheinfo', mode, oid, path]);
}
function applySkills(changes: SkillChange[]) {
  for (const { file, before, after } of changes) {
    mkdirSync(dirname(file), { recursive: true });
    if (!lstatSync(dirname(file)).isDirectory()) throw new Error('技能目录已变化：' + file);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if ((stat && !stat.isFile()) || (stat ? readFileSync(file, 'utf8') : null) !== before) throw new Error('技能在迁移期间已变化：' + file);
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, after, { flag: 'wx', mode: stat?.mode ?? 0o600 });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

function migrate() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, 'wiki-repo': { type: 'string' }, 'skills-dir': { type: 'string' },
    branch: { type: 'string', default: DEFAULT_BRANCH }, 'dry-run': { type: 'boolean' }, map: { type: 'string' },
  } });
  if (!values.db || !values['wiki-repo'] || !values['skills-dir']) throw new Error('需要 --db、--wiki-repo 和 --skills-dir');
  const snapshot = loadSnapshot(resolve(values.db));
  const repo = resolve(values['wiki-repo']);
  const skills = resolve(values['skills-dir']);
  const branch = values.branch!;
  if (['main', 'master', 'HEAD'].includes(branch) || branch.startsWith('-')) throw new Error('请选择单独的迁移分支');
  git(repo, ['check-ref-format', 'refs/heads/' + branch]);
  if (git(repo, ['status', '--porcelain'])) throw new Error('Wiki 工作区有未提交文件，请使用干净副本');
  const exists = git(repo, ['branch', '--list', branch]).trim() !== '';
  const base = git(repo, ['rev-parse', '--verify', exists ? 'refs/heads/' + branch : 'HEAD']).trim();
  const targetVaults = new Set(snapshot.vaults.filter(vault => {
    if (resolve(vault.repo_path) === repo) return true;
    if (!vault.published_commit) return false;
    try { git(repo, ['merge-base', '--is-ancestor', vault.published_commit, base]); return true; } catch { return false; }
  }).map(vault => vault.id));
  const { pages, previousSlugs, generated } = treeFiles(repo, base);
  const mapping = values.map ? record(JSON.parse(readFileSync(values.map, 'utf8'))) : {};
  const knowledge = snapshot.entries.filter(entry => entry.kind === 'knowledge');
  const wiki = wikiPlan(knowledge, pages, mapping, targetVaults, generated);
  const skill = skillPlan(skills, snapshot.entries.filter(entry => entry.kind === 'skill'), previousSlugs);
  if (wiki.paths.size + Object.keys(skill.slugs).length !== snapshot.total) throw new Error('完整性校验失败：迁移数量与活跃条目数不符');
  const leads = snapshot.leads.map(lead => {
    const old = strings(JSON.parse(lead.knowledge_prefixes_json), 'knowledge_prefixes');
    const source = { id: lead.id, project_id: lead.project_id, knowledge_prefixes_json: old };
    if (!old.length) return { ...source, wiki_prefixes_json: [] };
    const selected = knowledge.filter(entry => entry.projects === null || (entry.projects.includes(lead.project_id) &&
      old.some(prefix => entry.title.startsWith(prefix) || entry.id.startsWith(prefix))));
    const paths = selected.map(entry => wiki.paths.get(entry.id)!).sort();
    if (!paths.length) return { ...source, requires_review: '没有匹配页，请先指定可读页面' };
    try {
      return { ...source, wiki_prefixes_json: normalizeWikiPathPrefixes(paths) };
    } catch {
      return { ...source, candidate_paths: paths, requires_review: '逐页映射超出有效前缀范围，请核对目录授权' };
    }
  });
  const patch = { format: 1, generated_pages: [...generated].sort(), skill_slugs: skill.slugs, skill_registry: skill.registry, project_lead: leads };
  const patchText = JSON.stringify(patch, null, 2) + '\n';
  assertNoWikiSecrets(patchText, '迁移清单');
  const temp = mkdtempSync(join(tmpdir(), 'tycho-wiki-migration-'));
  try {
    git(temp, ['init', '-q', '-b', 'migration']);
    // The sandbox borrows immutable source objects; no upload-pack process, source refs,
    // working tree, or object store needs to change during preview.
    const objects = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trimEnd();
    if (/[\r\n]/.test(objects)) throw new Error('Git 对象目录路径包含换行，无法创建离线预览');
    writeFileSync(join(temp, '.git', 'objects', 'info', 'alternates'), objects + '\n');
    git(temp, ['read-tree', base]);
    for (const [path, raw] of wiki.changes) stageBlob(temp, path, raw);
    stageBlob(temp, PATCH_PATH, patchText);
    const tree = git(temp, ['write-tree']).trim();
    const changed = git(temp, ['diff', '--cached', '--name-only', '-z', base]).split('\0').filter(Boolean).length;
    const candidate = !changed ? base : git(temp, ['-c', 'user.name=Tycho Migration', '-c', 'user.email=migration@tycho.invalid',
      'commit-tree', tree, '-p', base, '-m', 'Migrate active v60 knowledge and skill bindings']).trim();
    git(temp, ['update-ref', 'refs/heads/migration', candidate]);
    const db = new Db(join(temp, 'lint.db'), false);
    let warnings: number;
    try {
      const validation = createWiki(db, fn => db.transaction(fn));
      const { vault } = validation.createVault({ name: '迁移校验', repo_path: temp, branch: 'migration', autoSync: false }, { actor: 'migration' });
      const lint = validation.syncVault(vault.id, { actor: 'migration' }, candidate).lint;
      const errors = lint.issues.filter(issue => issue.severity === 'error');
      if (errors.length) throw new Error('Wiki lint 失败：' + errors.map(issue => issue.code + ' ' + issue.path).join('、'));
      warnings = lint.issues.length;
    } finally {
      db.close();
    }
    if (!values['dry-run']) {
      if (git(repo, ['status', '--porcelain']) || git(repo, ['rev-parse', exists ? 'refs/heads/' + branch : 'HEAD']).trim() !== base) {
        throw new Error('Wiki 仓库在校验期间变化，请重试');
      }
      if (candidate !== base) {
        const bundle = join(temp, 'migration.bundle');
        git(temp, ['bundle', 'create', bundle, 'refs/heads/migration', '^' + base]);
        git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', bundle, 'refs/heads/migration']);
      }
      if (exists) {
        git(repo, ['switch', '--no-overwrite-ignore', branch]);
        if (candidate !== base) git(repo, ['merge', '--no-overwrite-ignore', '--ff-only', candidate]);
      } else git(repo, ['switch', '--no-overwrite-ignore', '-c', branch, candidate]);
      applySkills(skill.changes);
    }
    return { dry_run: Boolean(values['dry-run']), branch, sqlite_active_total: snapshot.total,
      exported_or_merged_wiki_count: wiki.paths.size, promoted_skill_count: Object.keys(skill.slugs).length,
      changed_files: changed + skill.changes.length, lint_errors: 0, lint_warnings: warnings, ...patch };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { console.log(JSON.stringify(migrate(), null, 2)); }
  catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; }
}
