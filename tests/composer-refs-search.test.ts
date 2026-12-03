// The chat box's `/` and `@` backend, second half: the `?q=` search the route now takes, the
// caps that keep one answer a menu, and the Wiki page metadata a menu is allowed to read
// (service/composer-refs.ts, service/wiki.ts, service/http.ts).
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createNodes } from '../service/nodes.ts';
import { createComposerRefs, parseComposerScope, renderComposerReferenceSection } from '../service/composer-refs.ts';
import { wikiPathMatchesPrefixes } from '../shared/wiki.ts';
import { parseMessageReferences, type ComposerReference, type ComposerReferenceCatalogue, type ComposerSkillRef } from '../shared/composer-references.ts';
import type { Ledger } from '../service/ledger.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, holdMachine, NODES_TUNED, testMachine, USER, type Fixture } from './helpers.ts';
import { EVIDENCE, OWNER, OWNER_SAYS, ownerEntry, WHY } from './knowledge-helpers.ts';

type App = Awaited<ReturnType<typeof consoleApp>>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeSkill(dir: string, slug: string, name: string, description: string): void {
  const file = join(dir, 'skills', slug, 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n## 步骤\n\n照做。\n`);
}

interface RepoFile { path: string; title: string; body: string; projects?: string[] }

function writeRepoFiles(dir: string, files: readonly RepoFile[]): void {
  for (const file of files) {
    const full = join(dir, file.path);
    mkdirSync(dirname(full), { recursive: true });
    const projects = file.projects ? 'projects: ' + JSON.stringify(file.projects) + '\n' : '';
    writeFileSync(full, `---\nid: ${file.path.replace(/\.md$/, '')}\ntitle: ${file.title}\nowner: refs\nscope: refs\nstatus: active\n${projects}---\n# ${file.title}\n\n${file.body}\n`, 'utf8');
  }
}

function makeWikiRepo(t: TestContext, files: readonly RepoFile[]): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-refs-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Owner');
  git(dir, 'config', 'user.email', 'owner@test.local');
  writeRepoFiles(dir, files);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return { dir, commit: git(dir, 'rev-parse', 'HEAD') };
}

// More files in the same repository, committed: the commit a project's grant pins when the
// repository already holds everything the menu will offer.
function commitFiles(dir: string, files: readonly RepoFile[]): string {
  writeRepoFiles(dir, files);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'more pages');
  return git(dir, 'rev-parse', 'HEAD');
}

// A second commit in the same repository, so the index can be shown to have moved past a pin.
function addCommit(dir: string): string {
  writeFileSync(join(dir, 'docs', 'moved-on.md'), '---\nid: docs/moved-on\ntitle: 后来的一页\nstatus: active\n---\n# 后来的一页\n\n后来写的。\n', 'utf8');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'move on');
  return git(dir, 'rev-parse', 'HEAD');
}

// A page row as a sync would have written it, without going through a repository. `force` is the
// fixture's door to the states public operations cannot reach; a body is written but never read.
function insertPage(f: Fixture, vaultId: string, path: string, title: string, commitSha: string): void {
  f.force(
    `INSERT INTO wiki_page (vault_id, page_id, path, title, summary, body, owner, scope, status,
        search_phrases_json, sources_json, links_json, locked_sections_json, content_sha256, commit_sha,
        mutation_version, dirty, updated_at)
     VALUES (?, ?, ?, ?, '', '', '', '', 'active', '[]', '[]', '[]', '[]', ?, ?, '1', '0', ?)`,
    vaultId, path.replace(/\.md$/, ''), path, title, `sha-${path}`, commitSha, '2024-01-01T00:00:00.000Z',
  );
}

const catalogueOf = async (app: App, projectId: string, q?: string, offset?: number, scope?: string): Promise<ComposerReferenceCatalogue> => {
  const search = new URLSearchParams();
  if (q !== undefined) search.set('q', q);
  if (offset !== undefined) search.set('offset', String(offset));
  if (scope !== undefined) search.set('scope', scope);
  const suffix = search.size === 0 ? '' : `?${search}`;
  const response = await app.get(`/api/projects/${projectId}/composer-references${suffix}`);
  assert.equal(response.status, 200);
  return await response.json() as ComposerReferenceCatalogue;
};

// Two projects furnished with the same kinds of names, so a query on one can be shown to hold
// nothing of the other.
async function searchSetup(t: TestContext) {
  const f = fixture(t);
  const a = f.ledger.createProject({ name: '搜索 A', loginMode: 'all' }, USER);
  const b = f.ledger.createProject({ name: '搜索 B', loginMode: 'all' }, USER);
  holdMachine(f.ledger, testMachine('mach-a'));
  holdMachine(f.ledger, testMachine('mach-b'));
  f.ledger.setProjectMachines(a, [f.ledger.getMachine('mach-a')!.uid], USER);
  f.ledger.setProjectMachines(b, [f.ledger.getMachine('mach-b')!.uid], USER);

  writeSkill(f.dir, 'q-alpha', 'Alpha 季度技能', 'A 项目专用');
  writeSkill(f.dir, 'q-beta', 'Beta 季度技能', 'B 项目专用');
  const binding = { enabled: true, loading: 'on_demand' as const, project_ids: null as string[] | null, roles: [] as string[], machine_ids: null as string[] | null };
  f.ledger.putSkillBinding('q-alpha', { ...binding, project_ids: [a] }, USER);
  f.ledger.putSkillBinding('q-beta', { ...binding, project_ids: [b] }, USER);

  ownerEntry(f, { title: '季度复盘', when_to_use: 'A 的知识', project_ids: [a] });
  ownerEntry(f, { title: '季度复盘 B', when_to_use: 'B 的知识', project_ids: [b] });
  ownerEntry(f, { title: '通用规范', when_to_use: '全局的知识', project_ids: null });

  const repoA = makeWikiRepo(t, [{ path: 'docs/quarter-a.md', title: '季度部署 A', body: 'A_WIKI' }]);
  const repoB = makeWikiRepo(t, [{ path: 'docs/quarter-b.md', title: '季度回滚 B', body: 'B_WIKI' }]);
  const vaultA = f.ledger.wiki.createVault({ name: '搜索库 A', repo_path: repoA.dir, branch: 'main' }, OWNER).vault;
  const vaultB = f.ledger.wiki.createVault({ name: '搜索库 B', repo_path: repoB.dir, branch: 'main' }, OWNER).vault;
  f.ledger.wiki.grantProject(vaultA.id, { project_id: a, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
  f.ledger.wiki.grantProject(vaultB.id, { project_id: b, can_propose: false, path_prefixes: ['docs/'] }, OWNER);

  f.ledger.createTask({ projectId: a, title: '季度任务 A', goal: 'g', acceptance: 'a' }, USER);
  f.ledger.createTask({ projectId: b, title: '季度任务 B', goal: 'g', acceptance: 'a' }, USER);

  f.ledger.nodePools.createPool({ id: 'q-pool-a', name: '季度池 A', description: 'A 的池', max_nodes: null, project_ids: [a] }, USER);
  f.ledger.nodePools.createPool({ id: 'q-pool-b', name: '季度池 B', description: 'B 的池', max_nodes: null, project_ids: [b] }, USER);

  const local: Record<string, { slug: string; name: string; description: string }[]> = {
    'mach-a': [{ slug: 'local-q', name: 'A 机器本机技能', description: 'A 机器' }],
    'mach-b': [{ slug: 'local-q', name: 'B 机器本机技能', description: 'B 机器' }],
  };
  const hub = createNodes({ ...NODES_TUNED, ledger: f.ledger, log: () => {} });
  const app = await consoleApp(t, {
    f,
    nodes: { ...hub, reportedSkills: (id: string) => ({ digest: `digest-${id}`, synced: [], local_skills: local[id] ?? [] }) },
  });
  return { f, app, a, b };
}

test('q 在每个分组内过滤，不命中的组为空，也不泄露别的项目', async (t) => {
  const { app, a } = await searchSetup(t);

  const hit = await catalogueOf(app, a, '季度');
  assert.deepEqual(hit.skills.map(({ title }) => title), ['Alpha 季度技能']);
  assert.deepEqual(hit.knowledge.map(({ title }) => title), ['季度复盘']);
  assert.deepEqual(hit.wiki_pages.map(({ title }) => title), ['季度部署 A']);
  assert.deepEqual(hit.tasks.map(({ title }) => title), ['季度任务 A']);
  assert.deepEqual(hit.machines, [], '机器名里没有查询词');
  assert.deepEqual(hit.pools.map(({ name }) => name), ['季度池 A']);

  // A machine and a pool by their own name, a skill by its slug.
  assert.deepEqual((await catalogueOf(app, a, 'mach-a')).machines.map(({ id }) => id), ['mach-a']);
  assert.deepEqual((await catalogueOf(app, a, '季度池 A')).pools.map(({ id }) => id), ['q-pool-a']);
  assert.deepEqual((await catalogueOf(app, a, 'q-alpha')).skills.map(({ id }) => id), ['host:q-alpha']);

  // Every one of B's objects carries its own name: asking after each of them on A must hold
  // none. (Exact titles, not a bare `B`, because an entry's id is a ULID that may well contain
  // the letter.)
  const leaked: [string, (catalogue: ComposerReferenceCatalogue) => string[]][] = [
    ['Beta 季度技能', (catalogue) => catalogue.skills.map(({ title }) => title)],
    ['季度复盘 B', (catalogue) => catalogue.knowledge.map(({ title }) => title)],
    ['季度回滚 B', (catalogue) => catalogue.wiki_pages.map(({ title }) => title)],
    ['季度任务 B', (catalogue) => catalogue.tasks.map(({ title }) => title)],
    ['季度池 B', (catalogue) => catalogue.pools.map(({ name }) => name)],
    ['mach-b', (catalogue) => catalogue.machines.map(({ id }) => id)],
  ];
  for (const [query, pick] of leaked) {
    assert.deepEqual(pick(await catalogueOf(app, a, query)), [], `q=${query} 把别的项目的对象带出来了`);
  }

  // A query that matches nothing is every group empty, not an error.
  const none = await catalogueOf(app, a, '绝对没有这个词');
  assert.deepEqual([none.skills, none.knowledge, none.wiki_pages, none.tasks, none.machines, none.pools], [[], [], [], [], [], []]);

  // Blank is browse: the whole menu, as if the query were never sent.
  const browse = await catalogueOf(app, a);
  const blank = await catalogueOf(app, a, '   ');
  assert.deepEqual({ ...blank, generated_at: '' }, { ...browse, generated_at: '' });
  assert.deepEqual(browse.skills.map(({ id }) => id).sort(), ['host:q-alpha', 'machine:mach-a:local-q']);
});

test('任务超过浏览上限时 q 仍能命中，且浏览答案被上限约束', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '任务上限', loginMode: 'all' }, USER);
  for (let index = 0; index < 100; index += 1) {
    f.ledger.createTask({ projectId: project, title: `任务编号 ${String(index).padStart(3, '0')}`, goal: 'g', acceptance: 'a' }, USER);
  }
  const app = await consoleApp(t, { f });

  const browse = await catalogueOf(app, project);
  assert.equal(browse.tasks.length, 80, '浏览上限是 80');
  assert.ok(!browse.tasks.some(({ title }) => title === '任务编号 000'), '最旧的那件被浏览上限挡住了');

  // The blocked one is found by a search, because the filter happens in SQL before the cap.
  const found = await catalogueOf(app, project, '任务编号 000');
  assert.deepEqual(found.tasks.map(({ title }) => title), ['任务编号 000']);
  const all = await catalogueOf(app, project, '任务编号');
  assert.equal(all.tasks.length, 100, '检索的宽上限让整组一次看完');
});

test('Wiki 引用的浏览、搜索和发送以固定提交的项目范围与目录授权交集为准', async (t) => {
  const { ledger, projectId, force } = fixture(t);
  const other = ledger.createProject({ name: '另一个项目', loginMode: 'all' }, USER);
  const page = (path: string, projects: string[]) => ({ path, title: path, body: 'searchable', projects });
  const repo = makeWikiRepo(t, [
    page('docs/old.md', [projectId]), page('docs/other.md', [other]), page('outside/public.md', ['*']),
  ]);
  commitFiles(repo.dir, [page('docs/old.md', [other]), page('docs/other.md', [projectId])]);
  const { vault } = ledger.wiki.createVault({ name: '项目可见性', repo_path: repo.dir }, OWNER);
  ledger.wiki.grantProject(vault.id, { project_id: projectId, pinned_commit: repo.commit, path_prefixes: ['docs/'] }, OWNER);
  const refs = createComposerRefs(ledger, { localSkills: () => null });
  const scope = parseComposerScope('wiki')!;
  for (const query of ['', 'searchable']) {
    const { wiki_pages } = await refs.catalogue(projectId, query, 0, scope);
    assert.deepEqual(wiki_pages.map(({ path }) => path), ['docs/old.md']);
  }
  const pick = (id: string) => refs.resolve(projectId, [wikiRef(vault.id, id, id + '.md')]);
  assert.equal((await pick('docs/old')).length, 1);
  await assert.rejects(pick('docs/other'), /Wiki 页面已不可用/);
  await assert.rejects(pick('outside/public'), /Wiki 页面已不可用/);

  // Old indexes without a publication commit serve menu metadata from SQL.
  ledger.wiki.grantProject(vault.id, { project_id: projectId, path_prefixes: ['docs/'] }, OWNER);
  force('UPDATE wiki_vault SET published_commit = NULL WHERE id = ?', vault.id);
  const live = await refs.catalogue(projectId, '', 0, scope);
  assert.deepEqual(live.wiki_pages.map(({ path }) => path), ['docs/other.md']);
  await assert.rejects(pick('docs/old'), /Wiki 页面已不可用/);
});

test('Wiki 前缀、检索与固定提交：SQL 在截断前过滤，候选只取固定提交里真实存在的页', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: 'Wiki 检索', loginMode: 'all' }, USER);
  const repo = makeWikiRepo(t, [
    { path: 'docs/quarter.md', title: '季度部署', body: 'QUARTER_DOC' },
    { path: 'private/secret.md', title: '私有页', body: 'SECRET_DOC' },
  ]);
  const vault = f.ledger.wiki.createVault({ name: '检索库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  // Far more pages than a menu browses, all of them really in the repository at the commit the
  // grant will pin, plus one outside the granted prefix and one whose indexed path spells its
  // separators the Windows way.
  const many: RepoFile[] = [];
  for (let index = 0; index < 251; index += 1) {
    many.push({ path: `docs/p${String(index).padStart(3, '0')}.md`, title: `第 ${index} 页`, body: '压着' });
  }
  many.push({ path: 'private/p999.md', title: '前缀外的页', body: 'SECRET_DOC' });
  many.push({ path: 'docs/win/page.md', title: 'Windows 路径页', body: 'WIN_DOC' });
  const pinned = commitFiles(repo.dir, many);
  // The index moves on after the pin: the vault's rows now carry a newer commit, and the page
  // the pin does not hold is only in the index.
  const indexed = addCommit(repo.dir);
  f.ledger.wiki.grantProject(vault.id, { project_id: project, pinned_commit: pinned, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
  f.force('UPDATE wiki_vault SET published_commit = ? WHERE id = ?', indexed, vault.id);
  f.force('UPDATE wiki_page SET commit_sha = ? WHERE vault_id = ?', indexed, vault.id);
  // The rows an index would have written, without the sync that reads every body.
  for (let index = 0; index < 251; index += 1) {
    insertPage(f, vault.id, `docs/p${String(index).padStart(3, '0')}.md`, `第 ${index} 页`, indexed);
  }
  insertPage(f, vault.id, 'private/p999.md', '前缀外的页', indexed);
  // A path that spells its separators the Windows way, to hold the SQL normalization to
  // `wikiPathMatchesPrefixes`'s own `replace(/\\/g, '/').replace(/^\/+/, '')`; the repository's
  // own path uses `/`, so the pinned-commit check needs the same normalization to agree.
  insertPage(f, vault.id, 'docs\\win\\page.md', 'Windows 路径页', indexed);

  // The SQL prefix predicate is the same answer as `wikiPathMatchesPrefixes`, on every shape a
  // prefix can take: none at all, a directory, a file, an unnormalized directory, and one that
  // matches nothing by prefix or by equality.
  for (const prefixes of [[], ['docs/'], ['docs/quarter.md'], ['docs'], ['private/'], ['private/p999.md'], ['nowhere/'], ['docs\\win\\page.md'], ['docs\\win\\']] as const) {
    const inSql = f.ledger.wiki.listPageRefs(vault.id, { pathPrefixes: prefixes }).map(({ path }) => path);
    const inJs = f.ledger.wiki.listPages(vault.id)
      .filter((page) => page.status !== 'deprecated' && wikiPathMatchesPrefixes(page.path, prefixes))
      .map(({ path }) => path);
    assert.deepEqual(inSql, inJs, `前缀 ${JSON.stringify(prefixes)} 的 SQL 谓词与 wikiPathMatchesPrefixes 不一致`);
  }
  // The query predicate now lives in the completion layer, not in SQL: the reader hands back a
  // bounded window and `composerReferenceMatches` filters it (`?q=` below), so there is no
  // second SQL spelling of the search word to keep in agreement with the console's.
  // A grant's `page_count` is the same predicate as its list of pages: the number means the
  // pages inside the granted prefixes, deprecated ones included, exactly as it always did.
  const insideGrant = f.ledger.wiki.listPages(vault.id)
    .filter((page) => wikiPathMatchesPrefixes(page.path, ['docs/'])).length;
  assert.equal(f.ledger.wiki.listProjectVaults(project)[0]!.page_count, insideGrant);

  const app = await consoleApp(t, { f });

  const browse = await catalogueOf(app, project);
  assert.equal(browse.wiki_pages.length, 200, '每个库的浏览上限是 200');
  assert.equal(browse.has_more.wiki_pages, true, '库里的页比一页多，答案要说还有更多');
  assert.ok(!browse.wiki_pages.some(({ path }) => path === 'docs/quarter.md'), '季度那页排在浏览上限之后');
  assert.ok(!browse.wiki_pages.some(({ path }) => path.startsWith('private/')), '授权前缀之外的页不该出现');

  // `offset` walks the same order: the last page holds the rest and nothing of the first.
  const second = await catalogueOf(app, project, undefined, 200);
  assert.equal(second.wiki_pages.length, 53, '剩下的 51 页，加季度页与 Windows 路径页');
  assert.equal(second.has_more.wiki_pages, false, '取到最后一页就没有更多了');
  const firstIds = new Set(browse.wiki_pages.map(({ page_id }) => page_id));
  assert.deepEqual(second.wiki_pages.filter(({ page_id }) => firstIds.has(page_id)), [], '两页不该重叠');
  // The two extra pages are spelled the way the pinned commit spells them: the index row wrote
  // `docs\win\page.md` on Windows, and the pinned commit's own path is `docs/win/page.md`
  // (`normalizeRepoPath`), which is what the candidate carries.
  assert.deepEqual(second.wiki_pages.map(({ path }) => path).slice(51), ['docs/quarter.md', 'docs/win/page.md']);

  // Search reaches past the browse cap, and only inside the granted prefix.
  const searched = await catalogueOf(app, project, 'quarter');
  assert.deepEqual(searched.wiki_pages.map(({ path }) => path), ['docs/quarter.md']);
  assert.deepEqual((await catalogueOf(app, project, 'p249')).wiki_pages.map(({ path }) => path), ['docs/p249.md']);
  assert.deepEqual((await catalogueOf(app, project, 'secret')).wiki_pages, [], '前缀外的页搜不到');
  // The pinned commit's own path carries `/`, the index row was written with `\`: the two sides
  // meet after the same normalization `wikiPathMatchesPrefixes` does.
  assert.deepEqual((await catalogueOf(app, project, 'win')).wiki_pages.map(({ path }) => path), ['docs/win/page.md']);

  // The pin is what the project reads; the page's own row came from the newer commit.
  const page = searched.wiki_pages[0]!;
  assert.equal(page.commit, pinned);
  assert.equal(page.indexed_commit, pinned);
  assert.equal(
    renderComposerReferenceSection(searched.wiki_pages)!.split('\n')[1],
    `- Wiki 页面 季度部署（wiki:${vault.id}/docs/quarter.md, 提交=${pinned}）`,
  );

  // Without a pin the two are the same commit, and one number says the whole truth.
  f.ledger.wiki.grantProject(vault.id, { project_id: project, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
  const unpinned = (await catalogueOf(app, project, 'quarter')).wiki_pages[0]!;
  assert.equal(unpinned.commit, indexed);
  assert.equal(unpinned.indexed_commit, indexed);
  assert.equal(
    renderComposerReferenceSection([unpinned])!.split('\n')[1],
    `- Wiki 页面 季度部署（wiki:${vault.id}/docs/quarter.md, 提交=${indexed}）`,
  );
});

// A wiki reference as the console posts one: the identity the owner picked, with labels the
// service must not trust.
const wikiRef = (vaultId: string, pageId: string, path: string): ComposerReference =>
  ({ kind: 'wiki', vault_id: vaultId, vault: '客户端伪造的库名', page_id: pageId, path, title: '客户端伪造的页名', detail: '客户端伪造', commit: null, indexed_commit: null });

test('项目钉住的固定提交说了算：之后新增的页既不是候选，也不被 resolve 接受', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '固定提交', loginMode: 'all' }, USER);
  const repo = makeWikiRepo(t, [
    { path: 'docs/kept.md', title: '钉住时就有', body: 'KEPT' },
    { path: 'private/secret.md', title: '前缀外的页', body: 'SECRET' },
  ]);
  const pinned = repo.commit;
  const vault = f.ledger.wiki.createVault({ name: '钉住库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  // A page added after the pin: the index has it, the commit the project reads at does not.
  const later = commitFiles(repo.dir, [{ path: 'docs/p249.md', title: '固定提交之后加的页', body: 'LATER' }]);
  insertPage(f, vault.id, 'docs/p249.md', '固定提交之后加的页', later);
  f.ledger.wiki.grantProject(vault.id, { project_id: project, pinned_commit: pinned, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
  const app = await consoleApp(t, { f });

  // The candidate list is the pin's pages inside the granted prefix, nothing else.
  const browse = await catalogueOf(app, project);
  assert.deepEqual(browse.wiki_pages.map(({ path }) => path), ['docs/kept.md']);
  assert.deepEqual((await catalogueOf(app, project, 'p249')).wiki_pages, [], '固定提交之后新增的页不该是候选');

  // The same judgement on the way in: an index row is not enough.
  const before = f.count('message');
  const refuseLater = await app.post('/api/messages', {
    text: '引用后来加的页', project_id: project, references: [wikiRef(vault.id, 'docs/p249', 'docs/p249.md')],
  });
  assert.equal(refuseLater.status, 400, '固定提交里没有的页不该被 resolve 接受');
  const refusePrefix = await app.post('/api/messages', {
    text: '引用前缀外的页', project_id: project, references: [wikiRef(vault.id, 'private/secret', 'private/secret.md')],
  });
  assert.equal(refusePrefix.status, 400, '授权前缀之外的页不该被 resolve 接受');
  assert.equal(f.count('message'), before, '被拒的消息一条都不写进账本');

  // The page the pin does hold goes through, and what is stored is the service's own copy: the
  // read commit is the pin, the indexed commit the row's own.
  const accepted = await app.post('/api/messages', {
    text: '引用钉住的那页', project_id: project, references: [wikiRef(vault.id, 'docs/kept', 'docs/kept.md')],
  });
  assert.equal(accepted.status, 201);
  const received = (await accepted.json()) as { id: string };
  assert.deepEqual(parseMessageReferences(f.ledger.getMessage(received.id).attachments_json), [{
    kind: 'wiki', vault_id: vault.id, vault: '钉住库', page_id: 'docs/kept', path: 'docs/kept.md',
    title: '钉住时就有', summary: 'KEPT', detail: '钉住库 · docs/kept.md', commit: pinned, indexed_commit: pinned,
  }]);
});

// The identity path answers each kind with the smallest query that can settle it. This counted
// ledger is what proves it: resolving a skill reference reads no Wiki vault at all — the old
// path built the whole uncapped catalogue, which listed every granted vault's pages — and
// resolving a Wiki reference reads the grant and one page row instead of listing the vault.
// (A timing budget could pass for the wrong reason; a call that must not happen cannot.)
test('resolve 按身份定向校验：一条技能引用不读 Wiki，一条 Wiki 引用不列全库', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '定向校验', loginMode: 'all' }, USER);
  writeSkill(f.dir, 'probe-skill', '探针技能', '定向校验用');
  f.ledger.putSkillBinding('probe-skill', { enabled: true, loading: 'on_demand', project_ids: [project], roles: [], machine_ids: null }, USER);
  const repo = makeWikiRepo(t, [{ path: 'docs/probe.md', title: '探针页', body: 'PROBE' }]);
  const vault = f.ledger.wiki.createVault({ name: '探针库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  f.ledger.wiki.grantProject(vault.id, { project_id: project, can_propose: false }, OWNER);

  let vaultListings = 0;
  let pageListings = 0;
  const counted = {
    ...f.ledger,
    wiki: {
      ...f.ledger.wiki,
      projectVaultGrants: (projectId: string) => {
        vaultListings += 1;
        return f.ledger.wiki.projectVaultGrants(projectId);
      },
      listPageRefs: (vaultId: string, options?: Parameters<Ledger['wiki']['listPageRefs']>[1]) => {
        pageListings += 1;
        return f.ledger.wiki.listPageRefs(vaultId, options);
      },
    },
  } as unknown as Ledger;
  const refs = createComposerRefs(counted, { localSkills: () => null });

  const skills = await refs.resolve(project, [{
    kind: 'skill', id: 'host:probe-skill', ref_id: null, slug: null, title: '客户端伪造', detail: '客户端伪造',
    origin: 'ledger', revision: null, machine_id: null,
  }]);
  assert.equal(skills.length, 1);
  assert.equal(skills[0]!.kind === 'skill' ? skills[0]!.id : '', 'host:probe-skill');
  assert.equal(vaultListings, 0, '一条技能引用不该去读任何 Wiki 库');
  assert.equal(pageListings, 0, '一条技能引用不该列任何 Wiki 页');

  const wiki = await refs.resolve(project, [wikiRef(vault.id, 'docs/probe', 'docs/probe.md')]);
  assert.equal(vaultListings, 2, '异步读取后重新核对授权');
  assert.equal(pageListings, 0, '一条 Wiki 引用只按身份取那一页，不列全库');
  assert.deepEqual(wiki, [{
    kind: 'wiki', vault_id: vault.id, vault: '探针库', page_id: 'docs/probe', path: 'docs/probe.md',
    title: '探针页', summary: 'PROBE', detail: '探针库 · docs/probe.md', commit: repo.commit, indexed_commit: repo.commit,
  }]);
});

test('提交路径记忆：同一 (仓库, 提交) 只问 git 一次，读不到的不会被记成“没有这一页”', async (t) => {
  const f = fixture(t);
  const repo = makeWikiRepo(t, [{ path: 'docs/one.md', title: '一页', body: 'ONE' }]);
  const wiki = f.ledger.wiki;

  const first = wiki.listMarkdownPathsAtCommit(repo.dir, repo.commit);
  assert.deepEqual([...first], ['docs/one.md']);
  // The second call answers with the same array, not a fresh `git ls-tree`.
  assert.equal(wiki.listMarkdownPathsAtCommit(repo.dir, repo.commit), first);
  // It is a memory of the answer, not an alias for the repository: with the repository gone the
  // remembered commit still answers, while a commit never read cannot and throws — which the
  // completion menu turns into "cannot verify this page", never into "this page does not exist".
  rmSync(repo.dir, { recursive: true, force: true });
  assert.deepEqual([...wiki.listMarkdownPathsAtCommit(repo.dir, repo.commit)], ['docs/one.md']);
  assert.throws(() => wiki.listMarkdownPathsAtCommit(repo.dir, 'a'.repeat(40)), /Git 操作失败/);
});

test('技能目录扫描有 2 秒记忆：补全答案可以滞后，派发路径不', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '扫描记忆', loginMode: 'all' }, USER);
  writeSkill(f.dir, 'cache-one', '先写的技能', '写在前面的');
  f.ledger.putSkillBinding('cache-one', { enabled: true, loading: 'on_demand', project_ids: [project], roles: [], machine_ids: null }, USER);
  const app = await consoleApp(t, { f });

  const before = await catalogueOf(app, project, '先写的');
  assert.deepEqual(before.skills.map(({ id }) => id), ['host:cache-one']);

  // Written and bound now; the next call is inside the two-second memory.
  writeSkill(f.dir, 'cache-two', '后写的技能', '写在后面的');
  f.ledger.putSkillBinding('cache-two', { enabled: true, loading: 'on_demand', project_ids: [project], roles: [], machine_ids: null }, USER);
  // The completion menu reuses its two-second answer, which is what makes it cheap.
  assert.deepEqual((await catalogueOf(app, project, '后写的')).skills, []);
  // The ledger's own scan is untouched: dispatch sees the new file at once.
  assert.ok(
    f.ledger.scanSkills().skills.some(({ slug }) => slug === 'cache-two'),
    'ledger.scanSkills() 必须看到新技能，派发对新鲜度是正确性敏感的',
  );
});

test('大目录下补全答案仍然轻量且有界', async (t) => {
  // 300 skills in the host's directory: the cold scan reads and hashes every SKILL.md, which is
  // the expensive path this cap and its two-second memory exist for. 8 s is a deliberately loose
  // ceiling — measured well under a second locally — chosen only to catch a pathological
  // regression (something quadratic, or a scan that escaped its cache) without being flaky on a
  // busy CI disk.
  const BUDGET_MS = 8_000;
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '大目录', loginMode: 'all' }, USER);
  for (let index = 0; index < 300; index += 1) {
    writeSkill(f.dir, `perf-${String(index).padStart(3, '0')}`, `第 ${index} 个技能`, '压在目录里');
  }
  const app = await consoleApp(t, { f });

  const started = Date.now();
  const browse = await catalogueOf(app, project);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < BUDGET_MS, `一次补全答案用了 ${elapsed}ms，超过 ${BUDGET_MS}ms`);
  assert.equal(browse.skills.length, 200, '技能组的浏览上限是 200');
  assert.equal(browse.has_more.skills, true, '目录里还有 100 个，答案要说还有更多');
  assert.equal(browse.skills.at(-1)!.id, 'host:perf-199');
  // The last page is the rest, and holds nothing back.
  const skillRest = await catalogueOf(app, project, undefined, 200);
  assert.equal(skillRest.skills.length, 100);
  assert.equal(skillRest.has_more.skills, false);

  // The same works the other way for the ledger: 250 knowledge entries with bodies the menu
  // must not read, and the search still reaches every one of them. Batched by the change limit of
  // 20, so the fixture is not what is being timed.
  const bulk = Array.from({ length: 250 }, (_, index) => ({
    key: `bulk-${index}`,
    revises: null,
    title: `批量知识 ${String(index).padStart(3, '0')}`,
    when_to_use: '压着',
    body: '这一页的正文不该被补全读出来。',
    project_ids: [project],
    loading: 'on_demand' as const,
    roles: [],
  }));
  for (let at = 0; at < bulk.length; at += 20) {
    f.ledger.propose({ kind: 'knowledge', inputs: [], outputs: bulk.slice(at, at + 20), why: WHY, evidence: EVIDENCE }, OWNER_SAYS, OWNER);
  }
  const warm = Date.now();
  const knowledge = await catalogueOf(app, project, '批量知识 249');
  assert.ok(Date.now() - warm < BUDGET_MS, '一次检索也不该慢');
  assert.deepEqual(knowledge.knowledge.map(({ title }) => title), ['批量知识 249']);
  assert.equal((await catalogueOf(app, project)).knowledge.length, 200, '知识组的浏览上限是 200');
  assert.equal((await catalogueOf(app, project)).has_more.knowledge, true, '250 条知识，一页装不下');

  // A reload within the scan memory costs no second directory walk.
  const again = Date.now();
  const reloaded = await catalogueOf(app, project, '第 299 个技能');
  assert.ok(Date.now() - again < BUDGET_MS);
  const searched = reloaded.skills.filter((skill: ComposerSkillRef): boolean => skill.id === 'host:perf-299');
  assert.equal(searched.length, 1, '检索的上限让被浏览上限挡住的技能也能命中');
});

// The resolver on its own, without HTTP: it proves each reference by identity against the same
// ledger the route reads, so an object is not refused for having fallen outside a menu's caps.
test('createComposerRefs 的 resolve 按身份解析，不受浏览上限影响', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '身份解析', loginMode: 'all' }, USER);
  const refs = createComposerRefs(f.ledger, { localSkills: () => null });
  const task = f.ledger.createTask({ projectId: project, title: '要解析的任务', goal: 'g', acceptance: 'a' }, USER);
  const resolved = await refs.resolve(project, [{ kind: 'task', id: task.id, title: '客户端伪造', state: 'queued', detail: '' }]);
  assert.deepEqual(resolved, [{ kind: 'task', id: task.id, title: '要解析的任务', state: task.state, detail: task.id }]);
  await assert.rejects(
    () => refs.resolve(project, [{ kind: 'task', id: 'no-such-task', title: 'x', state: 'queued', detail: '' }]),
    /不属于本项目/,
  );
});

// A project that pins a commit reads the page as that commit holds it — title, summary and path
// — never the newer name the index has moved on to. Before this, the candidate list took the
// index's title and only checked whether the path existed at the pin, so a page renamed after the
// pin was offered under the new name with the old commit.
test('固定提交里的标题说了算：钉住之后改名的页仍用旧提交那一份', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '固定标题', loginMode: 'all' }, USER);
  const repo = makeWikiRepo(t, [{ path: 'docs/handbook.md', title: '旧名字', body: '旧正文' }]);
  const pinned = repo.commit;
  const vault = f.ledger.wiki.createVault({ name: '标题库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  // The page is renamed after the pin; the index moves on with it.
  const indexed = commitFiles(repo.dir, [{ path: 'docs/handbook.md', title: '新名字', body: '新正文' }]);
  f.ledger.wiki.syncVault(vault.id, OWNER);
  f.ledger.wiki.grantProject(vault.id, { project_id: project, pinned_commit: pinned, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
  const app = await consoleApp(t, { f });

  assert.equal(f.ledger.wiki.pageRef(vault.id, 'docs/handbook')!.title, '新名字', '索引已经走到新提交');
  const [candidate] = (await catalogueOf(app, project)).wiki_pages;
  assert.deepEqual(candidate, {
    kind: 'wiki', vault_id: vault.id, vault: '标题库', page_id: 'docs/handbook', path: 'docs/handbook.md',
    title: '旧名字', summary: '旧正文', detail: '标题库 · docs/handbook.md', commit: pinned, indexed_commit: pinned,
  }, '候选的标题/摘要/路径都应当来自钉住的那份提交');
  // The search word matches the pinned commit's title, and the newer one matches nothing: the
  // name the project reads is the only one it can be found by.
  assert.deepEqual((await catalogueOf(app, project, '旧名字')).wiki_pages.map(({ title }) => title), ['旧名字']);
  assert.deepEqual((await catalogueOf(app, project, '新名字')).wiki_pages, []);

  // The same pinned title on the way in, so a chip's badge and the [主人引用] line agree with
  // the menu about which commit, and which name, a reference names.
  const sent = await app.post('/api/messages', {
    text: '引用手册', project_id: project, references: [wikiRef(vault.id, 'docs/handbook', 'docs/handbook.md')],
  });
  assert.equal(sent.status, 201);
  const stored = parseMessageReferences(f.ledger.getMessage(((await sent.json()) as { id: string }).id).attachments_json);
  assert.deepEqual(
    stored.map((each) => (each.kind === 'wiki' ? { title: each.title, path: each.path, commit: each.commit, indexed_commit: each.indexed_commit } : null)),
    [{ title: '旧名字', path: 'docs/handbook.md', commit: pinned, indexed_commit: pinned }],
  );

  f.ledger.wiki.grantProject(vault.id, { project_id: project, pinned_commit: indexed }, OWNER);
  const before = f.count('message');
  const stale = await app.post('/api/messages', { text: '旧名字', project_id: project, references: [candidate] });
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /重新选择/);
  assert.equal(f.count('message'), before);

  // The badge's preview link is that same read: `/api/wiki/vaults/:id/page` with the message's
  // `commit` returns that commit's content, and without one it returns what is indexed now.
  const atPin = (await (await app.get(`/api/wiki/vaults/${vault.id}/page?page_id=docs/handbook&commit=${pinned}`)).json()) as { title: string; body: string; commit_sha: string };
  assert.equal(atPin.title, '旧名字');
  assert.match(atPin.body, /旧正文/);
  assert.equal(atPin.commit_sha, pinned);
  const atHead = (await (await app.get(`/api/wiki/vaults/${vault.id}/page?page_id=docs/handbook`)).json()) as { title: string };
  assert.equal(atHead.title, '新名字', '不带 commit 读的是索引当前那一版');
});

// The pinned-commit page index, in both of its memories. A commit is immutable, so what was read
// for it can never go stale; the only two questions are whether git is asked twice, and whether a
// later process reuses the answer. Removing the repository between reads answers both: no git
// process can run at all, so a candidate can only come from the memory or from the disk file.
test('固定提交索引的两级缓存：热缓存不再问 git，落盘文件被新实例复用', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '索引缓存', loginMode: 'all' }, USER);
  const repo = makeWikiRepo(t, [{ path: 'docs/one.md', title: '缓存页', body: 'CACHE' }]);
  const pinned = repo.commit;
  const vault = f.ledger.wiki.createVault({ name: '缓存库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  f.ledger.wiki.grantProject(vault.id, { project_id: project, pinned_commit: pinned, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
  const app = await consoleApp(t, { f });

  assert.deepEqual((await catalogueOf(app, project)).wiki_pages.map(({ title }) => title), ['缓存页']);
  const cacheFile = join(f.dir, 'wiki-pinned', `${vault.id}-${pinned}.json`);
  assert.ok(existsSync(cacheFile), '冷缓存应当把这一页的标题写进落盘索引');

  rmSync(repo.dir, { recursive: true, force: true });
  assert.deepEqual(
    (await catalogueOf(app, project)).wiki_pages.map(({ title }) => title),
    ['缓存页'],
    '热缓存不该再起 git：仓库已经不在，再问只会把候选丢掉',
  );

  const reopened = f.open();
  const refs = createComposerRefs(reopened, { localSkills: () => null });
  const cold = await refs.catalogue(project, '', 0, parseComposerScope('wiki')!);
  await assert.rejects(refs.resolve(project, cold.wiki_pages), /重新选择/);
  assert.deepEqual(cold.wiki_pages.map(({ title }) => title), ['缓存页'], '新实例应当复用落盘索引');
});

// `?scope=` is what the console uses to ask for only what a trigger needs. This counted ledger is
// what proves the other groups are not queried at all: a call that must not happen cannot pass
// for the wrong reason the way a timing budget could. The counters that must move are asserted
// too, so a fixture that simply had nothing to read cannot satisfy this test.
test('scope 只查询当前需要的类别：不在 scope 里的分组一次都不问', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: 'scope', loginMode: 'all' }, USER);
  holdMachine(f.ledger, testMachine('scope-m'));
  f.ledger.setProjectMachines(project, [f.ledger.getMachine('scope-m')!.uid], USER);
  writeSkill(f.dir, 'scope-skill', '范围技能', 'scope 用');
  f.ledger.putSkillBinding('scope-skill', { enabled: true, loading: 'on_demand', project_ids: [project], roles: [], machine_ids: null }, USER);
  ownerEntry(f, { title: '范围知识', project_ids: [project] });
  f.ledger.createTask({ projectId: project, title: '范围任务', goal: 'g', acceptance: 'a' }, USER);
  f.ledger.nodePools.createPool({ id: 'scope-pool', name: '范围池', description: '', max_nodes: null, project_ids: [project] }, USER);
  const repo = makeWikiRepo(t, [{ path: 'docs/scope.md', title: '范围页', body: 'SCOPE' }]);
  const vault = f.ledger.wiki.createVault({ name: '范围库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  f.ledger.wiki.grantProject(vault.id, { project_id: project, can_propose: false }, OWNER);

  const counts = { skills: 0, entries: 0, vaults: 0, pages: 0, meta: 0, tasks: 0, machines: 0, projectMachines: 0, pools: 0 };
  const counted = {
    ...f.ledger,
    scanSkills: () => { counts.skills += 1; return f.ledger.scanSkills(); },
    listEntryRefs: (filter?: Parameters<Ledger['listEntryRefs']>[0]) => { counts.entries += 1; return f.ledger.listEntryRefs(filter); },
    listTaskRefs: (projectId: string, limit?: number) => { counts.tasks += 1; return f.ledger.listTaskRefs(projectId, limit); },
    listMachines: () => { counts.machines += 1; return f.ledger.listMachines(); },
    composerMachines: (projectId: string) => { counts.projectMachines += 1; return f.ledger.composerMachines(projectId); },
    wiki: {
      ...f.ledger.wiki,
      projectVaultGrants: (projectId: string) => { counts.vaults += 1; return f.ledger.wiki.projectVaultGrants(projectId); },
      listPageRefs: (vaultId: string, options?: Parameters<Ledger['wiki']['listPageRefs']>[1]) => { counts.pages += 1; return f.ledger.wiki.listPageRefs(vaultId, options); },
      pagesAtCommit: (vaultId: string, repoPath: string, commit: string) => {
        counts.meta += 1;
        return f.ledger.wiki.pagesAtCommit(vaultId, repoPath, commit);
      },
    },
    nodePools: { ...f.ledger.nodePools!, listPools: () => { counts.pools += 1; return f.ledger.nodePools!.listPools(); } },
  } as unknown as Ledger;
  const refs = createComposerRefs(counted, { localSkills: () => [{ slug: 'local', name: '本机技能', description: '只在这台上' }] });

  const skillsOnly = await refs.catalogue(project, '', 0, parseComposerScope('skills')!);
  // The skills group has three origins and two of them are read from the project's machine range:
  // a host directory skill bound to machines, and a machine's own reported skills. So a
  // skills-only request reads that range — because the *skills* need it — and never knowledge,
  // Wiki pages, Tasks or pools.
  assert.deepEqual(skillsOnly.skills.map(({ id }) => id).sort(), ['host:scope-skill', 'machine:scope-m:local']);
  assert.deepEqual(
    [skillsOnly.knowledge, skillsOnly.wiki_pages, skillsOnly.tasks, skillsOnly.machines, skillsOnly.pools],
    [[], [], [], [], []],
    '不在 scope 里的分组是空数组',
  );
  assert.deepEqual(skillsOnly.has_more, { skills: false, knowledge: false, wiki_pages: false, tasks: false, machines: false, pools: false });
  assert.equal(counts.skills, 1, '技能组要看本机目录，扫描必须真的发生（否则这个测试证明不了什么）');
  assert.deepEqual(
    [counts.entries, counts.vaults, counts.pages, counts.meta, counts.tasks, counts.machines, counts.projectMachines, counts.pools],
    [1, 0, 0, 0, 0, 0, 1, 0],
    'scope=skills 只读技能条目和它自己需要的机器范围：知识、Wiki、任务、池一次都不该问',
  );

  // The `@` trigger's own word: everything except skills, and the skill directory is not scanned.
  const context = await refs.catalogue(project, '', 0, parseComposerScope('context')!);
  assert.deepEqual(context.skills, [], 'scope=context 不含技能分组');
  assert.ok(context.knowledge.length > 0 && context.wiki_pages.length > 0 && context.tasks.length > 0
    && context.machines.length > 0 && context.pools.length > 0, '其余五组都在');
  assert.equal(counts.skills, 1, 'scope=context 不该再扫技能目录');
  assert.ok(counts.tasks > 0 && counts.machines === 0 && counts.projectMachines > 0 && counts.pools > 0 && counts.meta > 0);

  // The machine group's own word: the fleet without the skills that hang off it.
  const machinesOnly = await refs.catalogue(project, '', 0, parseComposerScope('machine')!);
  assert.deepEqual(machinesOnly.skills, [], 'scope=machine 不含技能分组');
  assert.ok(machinesOnly.machines.length > 0, '机器分组在');
});

test('scope 走真实路由：context 不含技能，非法取值 400，空值仍是六组都查', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: 'scope 路由', loginMode: 'all' }, USER);
  writeSkill(f.dir, 'scope-route', '路由技能', 'scope 用');
  f.ledger.putSkillBinding('scope-route', { enabled: true, loading: 'on_demand', project_ids: [project], roles: [], machine_ids: null }, USER);
  ownerEntry(f, { title: '路由知识', project_ids: [project] });
  const app = await consoleApp(t, { f });

  const skills = await catalogueOf(app, project, undefined, undefined, 'skills');
  assert.deepEqual(skills.skills.map(({ id }) => id), ['host:scope-route']);
  assert.deepEqual([skills.knowledge, skills.wiki_pages, skills.tasks, skills.machines, skills.pools], [[], [], [], [], []]);

  const context = await catalogueOf(app, project, undefined, undefined, 'context');
  assert.deepEqual(context.skills, []);
  assert.deepEqual(context.knowledge.map(({ title }) => title), ['路由知识']);
  assert.deepEqual(context.has_more, { skills: false, knowledge: false, wiki_pages: false, tasks: false, machines: false, pools: false });

  for (const bad of ['nope', 'skills,nope', 'skill']) {
    const response = await app.get(`/api/projects/${project}/composer-references?scope=${bad}`);
    assert.equal(response.status, 400, `scope=${bad} 应当被拒`);
  }
  assert.equal((await app.get(`/api/projects/${project}/composer-references?scope=`)).status, 200, '空 scope 是六组都查');
});

// The service's search is the shared fuzzy rule (`composerReferenceMatches`): a substring, or the
// word's letters in order. `dpg` naming `deployment guide` is the case plain SQL `instr` could
// not answer, so both the knowledge reader and the Wiki candidates go through the one function.
test('服务端用同一套模糊规则：?q=dpg 命中 deployment guide 的知识与 Wiki 页', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '模糊', loginMode: 'all' }, USER);
  ownerEntry(f, { title: 'deployment guide', when_to_use: '上线前看', project_ids: [project] });
  const repo = makeWikiRepo(t, [{ path: 'docs/deploy.md', title: 'deployment guide', body: 'DPG' }]);
  const vault = f.ledger.wiki.createVault({ name: '模糊库', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  f.ledger.wiki.grantProject(vault.id, { project_id: project, can_propose: false }, OWNER);
  const app = await consoleApp(t, { f });

  // A browse holds both, so the filtered answer is a match and not "the group is empty anyway".
  const browse = await catalogueOf(app, project);
  assert.deepEqual(browse.knowledge.map(({ title }) => title), ['deployment guide']);
  assert.deepEqual(browse.wiki_pages.map(({ title }) => title), ['deployment guide']);
  assert.deepEqual(browse.machines.map(({ id }) => id), ['h1'], '浏览里有一台名字不含查询词的机器');

  const hit = await catalogueOf(app, project, 'dpg');
  assert.deepEqual(hit.knowledge.map(({ title }) => title), ['deployment guide']);
  assert.deepEqual(hit.wiki_pages.map(({ title }) => title), ['deployment guide']);
  assert.deepEqual([hit.skills, hit.tasks, hit.machines, hit.pools], [[], [], [], []], '名字不含 dpg 的对象不该回来');

  // A word nothing is named by: every group empty. A fresh project is what makes this exact —
  // an entry's own ULID is searchable too (pasting an id reaches one), and a ULID may happen to
  // spell `zzz` in order, so the project that must answer nothing holds nothing at all.
  const bare = f.ledger.createProject({ name: '模糊空', loginMode: 'all' }, USER);
  const none = await catalogueOf(app, bare, 'zzz');
  assert.deepEqual(
    [none.skills, none.knowledge, none.wiki_pages, none.tasks, none.machines, none.pools],
    [[], [], [], [], [], []],
  );
});


test('a pinned page survives removal and an earlier selection cannot follow a changed grant', async (t) => {
  const f = fixture(t);
  const project = f.projectId;
  const repo = makeWikiRepo(t, [{ path: 'docs/original.md', title: 'Original', body: 'Old text' }]);
  const vault = f.ledger.wiki.createVault({ name: 'History', repo_path: repo.dir, branch: 'main' }, OWNER).vault;
  const grant = (commit: string) => f.ledger.wiki.grantProject(vault.id, { project_id: project, pinned_commit: commit }, OWNER);
  grant(repo.commit);
  const app = await consoleApp(t, { f });
  git(repo.dir, 'rm', 'docs/original.md');
  const next = commitFiles(repo.dir, [{ path: 'docs/new.md', title: 'New', body: 'New text' }]);
  f.ledger.wiki.syncVault(vault.id, OWNER);
  const [picked] = (await catalogueOf(app, project, 'Original')).wiki_pages;
  assert.ok(picked);
  const send = () => app.post('/api/messages', { text: 'Picked', project_id: project, references: [picked] });
  assert.equal((await send()).status, 201);
  const preview = await app.get('/api/wiki/vaults/' + vault.id + '/page?page_id=docs/original&commit=' + repo.commit);
  assert.equal(preview.status, 200);
  assert.match((await preview.json() as { body: string }).body, /Old text/);
  const delivered = await f.ledger.wiki.readPageForSession(vault.id, picked.page_id, { projectId: project, commit: picked.commit! });
  assert.match(delivered.body, /Old text/);
  grant(next);
  const before = f.count('message');
  const stale = await send();
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /重新选择/);
  assert.equal(f.count('message'), before);
});

test('search and final browse page reach beyond 1000 rows in every ledger group', async (t) => {
  const f = fixture(t);
  const project = f.projectId;
  const titles = JSON.stringify(Array.from({ length: 1001 }, (_, i) => i === 1000 ? 'Last needle' : 'Ordinary ' + i));
  const seed = ownerEntry(f, { project_ids: [f.ledger.createProject({ name: 'Seed' }, USER)] });
  for (const kind of ['skill', 'knowledge']) {
    f.force(`INSERT INTO knowledge (id, created_at, kind, revision, state)
      SELECT ? || key, '2026-01-01', ?, 1, 'active' FROM json_each(?) ORDER BY key`, kind, kind, titles);
    f.force(`INSERT INTO knowledge_revision
      (knowledge_id, revision, created_at, title, when_to_use, body, projects_json, loading, roles_json, proposal_id, published_by)
      SELECT ? || key, 1, created_at, value, 'Test', 'Body', ?, loading, roles_json, proposal_id, published_by
      FROM json_each(?) CROSS JOIN knowledge_revision WHERE knowledge_id = ?`, kind, JSON.stringify([project]), titles, seed);
  }
  f.force(`INSERT INTO task (id, created_at, project_id, title, goal, state, created_by)
    SELECT 't' || key, printf('%04d', 1000 - key), ?, value, 'g', 'queued', 'owner' FROM json_each(?)`, project, titles);
  const app = await consoleApp(t, { f });
  const search = await catalogueOf(app, project, 'Last needle', 0, 'skills,knowledge,task');
  const tail = await catalogueOf(app, project, '', 1000, 'skills,knowledge,task');
  for (const group of ['skills', 'knowledge', 'tasks'] as const) {
    assert.deepEqual(search[group].map((row) => row.title), ['Last needle']);
    assert.deepEqual(tail[group].map((row) => row.title), ['Last needle']);
    assert.equal(tail.has_more[group], false);
    assert.equal(search.has_more[group], false);
  }

  holdMachine(f.ledger, testMachine('outside'));
  f.ledger.setProjectMachines(project, [f.ledger.getMachine('h1')!.uid], USER);
  for (const id of ['skill0', 'skill1', 'knowledge0', 'knowledge1']) {
    f.ledger.putEntryMachines(id, ['outside'], USER);
  }
  const browse = await catalogueOf(app, project, '', 0, 'skills,knowledge');
  const last = await catalogueOf(app, project, '', 998, 'skills,knowledge');
  for (const group of ['skills', 'knowledge'] as const) {
    assert.equal(browse[group].length, 200);
    assert.equal(browse[group][0]?.title, 'Ordinary 2');
    assert.equal(browse.has_more[group], true);
    assert.deepEqual(last[group].map((row) => row.title), ['Last needle']);
    assert.equal(last.has_more[group], false);
  }
});

test('concurrent cold Wiki reads share asynchronous Git processes while the event loop advances', async (t) => {
  const f = fixture(t);
  const repo = makeWikiRepo(t, [{ path: 'docs/test.md', title: 'Pinned', body: 'Body' }]);
  const vault = f.ledger.wiki.createVault({ name: 'Async', repo_path: repo.dir }, OWNER).vault;
  let processes = 0;
  let turns = 0;
  const hook = createHook({ init(_id, type) { if (type === 'PROCESSWRAP') processes++; } }).enable();
  const tick = () => { turns++; timer = setImmediate(tick); };
  let timer = setImmediate(tick);
  try {
    const first = f.ledger.wiki.pagesAtCommit(vault.id, repo.dir, repo.commit);
    const second = f.ledger.wiki.pagesAtCommit(vault.id, repo.dir, repo.commit);
    assert.equal(first, second);
    const [pages] = await Promise.all([first, second]);
    assert.equal(pages[0]?.title, 'Pinned');
    assert.equal(processes, 2, 'one tree listing and one batch blob read');
    assert.ok(turns > 0);
  } finally {
    clearImmediate(timer);
    hook.disable();
  }
});

test('Wiki snapshot readers accept commit objects and reject other Git object types', async (t) => {
  const f = fixture(t);
  const repo = makeWikiRepo(t, [{ path: 'manual.md', title: 'Manual', body: 'Example' }]);
  const vault = f.ledger.wiki.createVault({ name: 'Object types', repo_path: repo.dir }, OWNER).vault;
  const tree = git(repo.dir, 'rev-parse', 'HEAD^{tree}');
  assert.equal(tree.length, 40);
  await assert.rejects(f.ledger.wiki.readPageForSession(vault.id, 'manual', { commit: tree }));
  await assert.rejects(f.ledger.wiki.pagesAtCommit(vault.id, repo.dir, tree));
  await assert.rejects(f.ledger.wiki.verifySnapshotBlob(repo.dir, tree, 'manual.md'));
  assert.equal(existsSync(join(f.dir, 'wiki-pinned', vault.id + '-' + tree + '.json')), false);
  const actual = await f.ledger.wiki.readPageForSession(vault.id, 'manual', { commit: repo.commit });
  assert.equal(actual.commit_sha, repo.commit);
});

test('a mismatched Wiki pin rejects the request before Git or the metadata cache sees it', async (t) => {
  const f = fixture(t);
  const repo = makeWikiRepo(t, [{ path: 'manual.md', title: 'Manual', body: 'Example' }]);
  const vault = f.ledger.wiki.createVault({ name: 'Pins', repo_path: repo.dir }, OWNER).vault;
  const next = commitFiles(repo.dir, [{ path: 'added.md', title: 'Later', body: 'Example' }]);
  f.ledger.wiki.grantProject(vault.id, { project_id: f.projectId, pinned_commit: repo.commit }, OWNER);
  let children = 0;
  const hook = createHook({ init(_id, type) { if (type === 'PROCESSWRAP') children++; } }).enable();
  try {
    for (const page of ['manual', 'missing']) {
      await assert.rejects(f.ledger.wiki.readPageForSession(vault.id, page, { projectId: f.projectId, commit: next }),
        /授权未覆盖/);
    }
    assert.equal(children, 0);
    assert.equal(existsSync(join(f.dir, 'wiki-pinned')), false);
  } finally {
    hook.disable();
  }
  const accepted = await f.ledger.wiki.readPageForSession(vault.id, 'manual', {
    projectId: f.projectId, commit: repo.commit.slice(0, 12),
  });
  assert.equal(accepted.commit_sha, repo.commit);
});
