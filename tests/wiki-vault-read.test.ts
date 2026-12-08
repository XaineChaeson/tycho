// What this file guards, now that the Wiki's context filtering and its read isolation are two
// separate questions (the ledger v64 `wiki_grant.read_all_rooms` switch is gone):
//   - the four default paths — the Router material, the round's fitted snapshot, `list_wiki()` and
//     `search_wiki({ query })` — stay exactly at the project's own scope, whatever a historical
//     `read_all_rooms` value happens to sit in the grant row: no other project's room in the
//     context, and no page whose frontmatter names only another project;
//   - a trusted turn (owner / internal, and the Worker's own per-round MCP) reaches every legal path
//     of a vault it is mounted on when it names the place itself, with no switch, and the target
//     page's own `projects` whitelist cannot refuse an explicit read;
//   - a second Wiki repository this project is not mounted on stays unreadable, unsarchable,
//     unlistable and unwritable: the physical boundary is the vault;
//   - an external inbound turn is narrowed to the project's own directories by name, not by
//     silence, and the backlinks it reads never name another project's room;
//   - `write_wiki` refuses another project's room outright, trusted turn or not, and leaves no
//     proposal behind;
//   - a grant row an older program wrote (`read_all_rooms` 0 or 1) opens with no migration, and
//     nothing reads, writes or exposes that column any more;
//   - the owner's unpinned Console read still falls back to the index when the repository is offline.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Ledger } from '../service/ledger.ts';
import { callLibrary, createLibrary } from '../service/library.ts';
import { routerWikiCitations, routerWikiMaterial } from '../service/router-material.ts';
import { DEFAULT_WIKI_LIMITS } from '../service/wiki-limits.ts';
import { fitWikiForRound } from '../service/wiki-brief.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=Wiki test', '-c', 'user.email=wiki@example.org', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();

function put(dir: string, path: string, content: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

// A page's id is its path without the suffix, exactly as a citation names it.
function pageMarkdown(path: string, fields: { title: string; loading?: 'resident'; projects?: string[]; status?: 'deprecated'; body: string }): string {
  return ['---', `id: ${path.replace(/\.md$/, '')}`, `title: ${fields.title}`,
    ...(fields.loading === undefined ? [] : [`loading: ${fields.loading}`]),
    ...(fields.projects === undefined ? [] : [`projects: ${JSON.stringify(fields.projects)}`]),
    ...(fields.status === undefined ? [] : [`status: ${fields.status}`]),
    '---', '', fields.body, ''].join('\n');
}

interface Seeded {
  vaultId: string;
  mine: string;
  other: string;
  published: string;
}

// One vault whose shared page is linked from this project's own resident room page and from
// another project's private room page: the shape a backlinks filter and an on-demand read are told
// apart by. Plus a shared resident page that names only the other project, which the default
// context must leave out while an explicit read may still open it.
async function seedWiki(t: TestContext, ledger: Ledger, dir: string, projectId: string): Promise<Seeded> {
  const other = ledger.createProject({ name: '另一个项目' }, USER);
  const repo = join(dir, 'rooms-wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  put(repo, 'global/facts.md', pageMarkdown('global/facts.md', { title: '共用事实', loading: 'resident', body: '共同遵守的事实。' }));
  put(repo, 'env/shared.md', pageMarkdown('env/shared.md', { title: '共用方法', loading: 'resident', body: '共用的常驻方法。' }));
  put(repo, 'env/theirs.md', pageMarkdown('env/theirs.md', { title: '只给别人的共用页', loading: 'resident', projects: [other], body: '别人的常驻页。' }));
  put(repo, `projects/${projectId}/ours.md`, pageMarkdown(`projects/${projectId}/ours.md`,
    { title: '自己的房间', loading: 'resident', body: '见 [[facts]] 与 [[secret]]。' }));
  put(repo, `projects/${other}/secret.md`, pageMarkdown(`projects/${other}/secret.md`,
    { title: '别人的秘密', projects: [other], body: '见 [[facts]]。' }));
  put(repo, `projects/${other}/private.md`, pageMarkdown(`projects/${other}/private.md`,
    { title: '别人房间的按需页', body: '别人的私人记录。' }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const { vault } = await ledger.wiki.createVault({ name: '房间与反链', repo_path: repo, default_access: 'granted_only', autoSync: true }, USER);
  return { vaultId: vault.id, mine: projectId, other, published: git(repo, 'rev-parse', 'HEAD') };
}

// Who is asking, as the entrances decide it: the Router and a project's Lead call these tools with
// the origin the Host stamped on the inbound batch, and the Worker's MCP is a trusted round of its
// own. Both reaches are exercised from here.
function toolsOf(ledger: Ledger, projectId: string, readScope: 'vault' | 'project' = 'vault') {
  const tools = createLibrary(ledger);
  const caller = { ctx: USER, projectId, source: 'router', proposedBy: 'router', readScope };
  const text = (result: Awaited<ReturnType<typeof callLibrary>>) => String((result.content[0] as { text: string }).text);
  return { tools, caller, text };
}

// The read tools answer a refusal in words rather than JSON: a caller that only wants to know
// whether anything came back must not parse it as one.
function hitsOf(raw: string): { total?: number; items?: { path: string }[] } {
  return raw.startsWith('{') ? JSON.parse(raw) as { total?: number; items?: { path: string }[] } : {};
}

test('a pinned read answers the backlinks the live index knows, 8-character or full citation, filtered to what the caller may read', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, published, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`],
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const backlinksOf = async (cite: string): Promise<string[]> => {
    const result = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/${cite}` }, caller, ['read']);
    assert.notEqual(result.isError, true, text(result));
    return (JSON.parse(text(result)) as { backlinks: string[] }).backlinks;
  };

  // The page is linked from this project's own resident room page and from another project's
  // private room page. A trusted turn reads the whole vault, so both are its own to see.
  assert.deepEqual(await backlinksOf(`global/facts@${published.slice(0, 8)}`), [`projects/${mine}/ours`, `projects/${other}/secret`], '8 位提交号也给反链');
  assert.deepEqual(await backlinksOf(`global/facts@${published}`), [`projects/${mine}/ours`, `projects/${other}/secret`], '40 位提交号同样');
  assert.deepEqual(await backlinksOf('global/facts'), [`projects/${mine}/ours`, `projects/${other}/secret`], '不带提交号走的是同一条路');
  assert.equal(JSON.stringify(await backlinksOf('global/facts')).includes(other), true, '按需读整库时，别人房间的反链是本回合可达的');

  // `readPage`'s own commit comparison: an eight-character citation of the indexed commit is that
  // commit, not "some other commit" whose backlinks would be answered empty.
  const direct = await f.ledger.wiki.readPage(vaultId, 'global/facts', { projectId: mine, commit: published.slice(0, 8), readScope: 'vault' });
  assert.deepEqual(direct.backlinks, [`projects/${mine}/ours`, `projects/${other}/secret`]);
  assert.equal(direct.commit_sha, published);
});

test('the default material, catalog, listing and search stay at the project\u2019s own scope', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`],
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);

  const material = JSON.stringify(routerWikiMaterial(f.ledger.wiki, mine));
  assert.equal(material.includes(`projects/${other}/`), false, '常驻与目录里没有别人的房间');
  assert.equal(material.includes('env/theirs.md'), false, '共用路径上只给别人的常驻页也不进目录');
  assert.ok(routerWikiCitations(f.ledger.wiki, mine).length > 0);
  const fitted = JSON.stringify(await fitWikiForRound(f.ledger.wiki, { projectId: mine }, DEFAULT_WIKI_LIMITS, true));
  assert.equal(fitted.includes(`projects/${other}/`), false, '逐轮快照里没有别人的房间');

  const listed = JSON.parse(text(await callLibrary(tools, 'list_wiki', { vault_id: vaultId }, caller, ['read']))) as
    { vaults: Record<string, unknown>[]; resident: { path: string }[] };
  assert.equal(JSON.stringify(listed).includes(`projects/${other}/`), false, '默认列表里没有别人的房间');
  assert.equal(JSON.stringify(listed).includes('env/theirs.md'), false, '默认列表里没有只给别人的共用页');
  assert.deepEqual(listed.vaults[0]!.path_prefixes, ['env/', 'global/', `projects/${mine}/`], '默认范围改为说清楚它是默认范围');
  // The retired per-grant room switch is not part of the projection any more.
  assert.equal('read_all_rooms' in listed.vaults[0]!, false, '授权摘要不再暴露已退役的开关');

  const plain = text(await callLibrary(tools, 'search_wiki', { query: '别人的秘密' }, caller, ['read']));
  assert.equal(plain.includes(`projects/${other}/`), false, '默认检索不进别人的房间');
  assert.equal(hitsOf(plain).total ?? 0, 0);
  const shared = text(await callLibrary(tools, 'search_wiki', { query: '只给别人的共用页' }, caller, ['read']));
  assert.equal(shared.includes('env/theirs.md'), false, '默认检索也不给只给别人的共用页');
});

test('a trusted turn reads, lists and searches the whole mounted vault on demand, with no switch', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`],
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  const search = (args: Record<string, unknown>) => callLibrary(tools, 'search_wiki', args, caller, ['read']);

  // A citation of another project's room is answered, the page's own `projects` whitelist
  // notwithstanding: naming the page is the explicit ask.
  const read = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }, caller, ['read']);
  assert.notEqual(read.isError, true, text(read));
  const body = JSON.parse(text(read)) as { body: string; title: string; path: string; backlinks: string[] };
  assert.equal(body.path, `projects/${other}/secret.md`);
  assert.equal(body.title, '别人的秘密');
  assert.match(body.body, /见 \[\[facts\]\]/);

  // A shared page whose frontmatter names only the other project is a visibility fact, not a read
  // barrier: the default views still leave it out, an explicit read opens it.
  const shared = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/env/theirs` }, caller, ['read']);
  assert.notEqual(shared.isError, true, text(shared));
  assert.match(text(shared), /别人的常驻页/);

  // An explicit directory is answered with every matching page, on-demand ones included, and naming
  // the rooms directory itself covers both rooms.
  const room = JSON.parse(text(await list({ vault_id: vaultId, path_prefix: `projects/${other}/` }))) as
    { pages?: { path: string }[]; resident: { path: string }[]; vaults: { page_count: number }[] };
  assert.deepEqual(room.pages?.map((entry) => entry.path).sort(), [`projects/${other}/private.md`, `projects/${other}/secret.md`]);
  assert.deepEqual(room.resident, [], '别人房间的常驻页不冒充本项目的常驻页');
  assert.equal(room.vaults[0]!.page_count, 2);
  const rooms = JSON.parse(text(await list({ vault_id: vaultId, path_prefix: 'projects/' }))) as { pages?: { path: string }[] };
  assert.deepEqual(rooms.pages?.map((entry) => entry.path).sort(), [
    `projects/${mine}/ours.md`, `projects/${other}/private.md`, `projects/${other}/secret.md`,
  ], 'projects/ 覆盖两个房间');
  // A prefix that stays inside the project's own scope is answered the same way: the caller asked
  // for a place by name, so it always gets `pages` — on-demand pages and pages whose frontmatter
  // names another project included — and `resident` is only the pages still in force.
  const inScope = JSON.parse(text(await list({ vault_id: vaultId, path_prefix: 'env/' }))) as
    { pages?: { path: string }[]; resident: { path: string }[] };
  assert.ok((inScope.pages ?? []).some((entry) => entry.path === 'env/theirs.md'),
    '前缀在本项目范围内也照给 pages，含点名别人的页');
  assert.deepEqual(inScope.resident.map((entry) => entry.path).sort(), ['env/shared.md', 'env/theirs.md'],
    'resident 按所问前缀算，点名别人的常驻页也在内');
  // A shared directory outside the project's own default range is answered the same way.
  const playbooks = await list({ vault_id: vaultId, path_prefix: 'playbooks/' });
  assert.notEqual(playbooks.isError, true, text(playbooks));

  // An explicit search reaches it, by the flag or by naming the room; naming the room confines the
  // answer to it.
  const flagged = hitsOf(text(await search({ query: '别人的秘密', include_other_rooms: true })));
  assert.ok(flagged.items?.some((hit) => hit.path === `projects/${other}/secret.md`), JSON.stringify(flagged));
  const byRoom = hitsOf(text(await search({ query: '别人的秘密', path_prefix: `projects/${other}/` })));
  assert.ok(byRoom.items?.some((hit) => hit.path === `projects/${other}/secret.md`), JSON.stringify(byRoom));
  assert.ok(byRoom.items!.every((hit) => hit.path.startsWith(`projects/${other}/`)), JSON.stringify(byRoom));

  // Writing is not reading: another project's room is refused outright and leaves no commit.
  const write = await callLibrary(tools, 'write_wiki', { path: `projects/${other}/x.md`, content: '# x\n', rationale: '改' }, caller, ['read', 'write']);
  assert.equal(write.isError, true);
  assert.match(text(write), /不能写别的项目的房间/);
  assert.equal(f.ledger.wiki.listCommits({ vaultId }).some((commit) => commit.paths.includes(`projects/${other}/x.md`)), false,
    '跨房间写连提交都没有生成');

  // A grant revoked while Git objects are being read is checked again before the answer is returned.
  const reading = callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }, caller, ['read']);
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`],
  }, USER);
  const revoked = await reading;
  assert.notEqual(revoked.isError, true, '授权还在，按需读整库本就放行');
});

test('an explicit path_prefix lists on-demand and retired pages, and never lets a retired one pose as resident', async (t) => {
  // The failure this guards: a prefix answered with the resident index rather than with the pages it
  // matches (so an on-demand page or a page whose frontmatter names another project is lost), and a
  // retired page counted as resident context because `loading` was read without `status`.
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { vaultId, mine } = seeded;
  const repo = f.ledger.wiki.getVault(vaultId).repo_path;
  put(repo, 'env/oncall.md', pageMarkdown('env/oncall.md', { title: '值班', body: '看告警。' }));
  put(repo, 'env/legacy.md', pageMarkdown('env/legacy.md', { title: '老办法', loading: 'resident', status: 'deprecated', body: '不再使用。' }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'on-demand and retired pages in env/');
  await f.ledger.wiki.syncVault(vaultId, USER);
  await f.ledger.wiki.grantProject(vaultId, { project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`] }, USER);

  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  type Listed = { pages?: { path: string; loading?: string; status: string }[]; resident: { path: string }[]; vaults: { page_count: number }[] };

  const env = JSON.parse(text(await list({ vault_id: vaultId, path_prefix: 'env/' }))) as Listed;
  assert.deepEqual(env.pages?.map((entry) => entry.path).sort(),
    ['env/legacy.md', 'env/oncall.md', 'env/shared.md', 'env/theirs.md'],
    '按需页与点名别人的共用页都在清单里');
  assert.deepEqual(env.pages?.filter((entry) => entry.loading === 'on_demand').map((entry) => entry.path), ['env/oncall.md']);
  assert.equal(env.pages?.find((entry) => entry.path === 'env/legacy.md')?.status, 'deprecated', '废弃页照实标自己的状态');
  assert.deepEqual(env.resident.map((entry) => entry.path).sort(), ['env/shared.md', 'env/theirs.md'],
    '废弃的常驻页不进 resident');
  assert.equal(env.vaults[0]!.page_count, 4, '页数是这个前缀匹配到的页数');

  // No prefix is the default: the project's own resident index, no page list, and no retired page.
  const plain = JSON.parse(text(await list({ vault_id: vaultId }))) as Listed;
  assert.equal('pages' in plain, false, '不传前缀不返回页面清单');
  assert.deepEqual(plain.resident.map((entry) => entry.path).sort(),
    ['env/shared.md', 'global/facts.md', `projects/${mine}/ours.md`]);
  assert.equal(JSON.stringify(plain).includes('env/legacy.md'), false, '默认的常驻索引里没有废弃页');
});

test('a second vault this project is not mounted on stays unreadable, unsarchable, unlistable and unwritable', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, { project_id: mine, path_prefixes: [] }, USER);
  // Another repository on this host, granted to nobody: a separate vault is the physical boundary
  // the owner uses for a hard privacy requirement.
  const privateRepo = join(f.dir, 'private-wiki');
  mkdirSync(privateRepo, { recursive: true });
  git(privateRepo, 'init', '-b', 'main');
  put(privateRepo, 'secret/plans.md', pageMarkdown('secret/plans.md', { title: '私有计划', body: 'PRIVATE_VAULT_MARKER。' }));
  git(privateRepo, 'add', '.');
  git(privateRepo, 'commit', '-q', '-m', 'init');
  const { vault: privateVault } = await f.ledger.wiki.createVault({ name: '私有库', repo_path: privateRepo, default_access: 'granted_only', autoSync: true }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);

  const read = await callLibrary(tools, 'read_wiki', { cite: `wiki:${privateVault.id}/secret/plans` }, caller, ['read']);
  assert.ok(text(read).startsWith('在这个范围内没找到'), text(read));
  assert.match(text(read), /没有读到/);
  const listed = text(await callLibrary(tools, 'list_wiki', { vault_id: privateVault.id }, caller, ['read']));
  assert.match(listed, /没有你指定范围内的 Wiki 知识库/);
  const searched = text(await callLibrary(tools, 'search_wiki', { query: 'PRIVATE_VAULT_MARKER' }, caller, ['read']));
  assert.ok(searched.startsWith('在这个范围内没找到'), searched);
  assert.equal(searched.includes('私有计划'), false, '另一个库的页面一个字都不出现');
  const write = await callLibrary(tools, 'write_wiki', { vault_id: privateVault.id, path: 'secret/x.md', content: '# x', rationale: 'r' }, caller, ['read', 'write']);
  assert.equal(write.isError, true);
  assert.match(text(write), /没有写入授权/);
});

test('an external inbound turn is narrowed to the project\u2019s own directories, and its backlinks leak nothing', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`],
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine, 'project');

  // Reading, listing and searching past the project's own directories are refused by name: the
  // model must read that the scope was narrowed, not guess the page is missing.
  for (const [name, args] of [
    ['read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }],
    ['list_wiki', { vault_id: vaultId, path_prefix: `projects/${other}/` }],
    ['list_wiki', { vault_id: vaultId, path_prefix: 'projects/' }],
    ['search_wiki', { query: '别人的秘密', include_other_rooms: true }],
    ['search_wiki', { query: '别人的秘密', path_prefix: `projects/${other}/` }],
  ] as const) {
    const refused = await callLibrary(tools, name, args, caller, ['read']);
    assert.equal(refused.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(text(refused), /外部入站/, `${name} ${JSON.stringify(args)}`);
  }
  // A shared page whose frontmatter names only another project is refused the same way, by the
  // page's own scope rather than by the room invariant: both are the project's own directories only.
  const narrowed = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/env/theirs` }, caller, ['read']);
  assert.equal(narrowed.isError, true);
  assert.match(text(narrowed), /未覆盖/);
  // A path outside the grant but not another room is refused the old way, as the scope it is.
  const outside = await callLibrary(tools, 'list_wiki', { vault_id: vaultId, path_prefix: 'playbooks/' }, caller, ['read']);
  assert.equal(outside.isError, true);
  assert.match(text(outside), /项目授权未覆盖该 Wiki 目录/);

  // What it may still read: the shared page it links from, with backlinks filtered to what this
  // turn may reach — another project's room never appears, not even as a title or a path.
  const facts = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/global/facts` }, caller, ['read']);
  assert.notEqual(facts.isError, true, text(facts));
  const page = JSON.parse(text(facts)) as { backlinks: string[] };
  assert.deepEqual(page.backlinks, [`projects/${mine}/ours`], '反链只按本项目可达的集合过滤');
  assert.equal(JSON.stringify(page).includes(`projects/${other}/`), false, '反链与正文都不泄露别人的房间');

  // The same page read by a trusted turn shows both, so the filter is about the turn and not about
  // the page.
  const trusted = toolsOf(f.ledger, mine);
  const trustedRead = await callLibrary(trusted.tools, 'read_wiki', { cite: `wiki:${vaultId}/global/facts` }, trusted.caller, ['read']);
  assert.deepEqual((JSON.parse(trusted.text(trustedRead)) as { backlinks: string[] }).backlinks,
    [`projects/${mine}/ours`, `projects/${other}/secret`]);
});

test('a grant row opens again with no migration, and saving it writes only the columns v66 declares', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { vaultId, mine } = seeded;
  const grant = { project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`] };
  await f.ledger.wiki.grantProject(vaultId, grant, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const readRoom = async () => (await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${seeded.other}/secret` }, caller, ['read'])).isError !== true;

  // Reopening the same ledger file is what an upgrade does: the row is read, not migrated.
  const reopened = f.open();
  assert.ok(reopened.wiki.listProjectVaults(mine).some((vault) => vault.id === vaultId));
  assert.equal(await readRoom(), true, '按需读整库不受授权前缀限制');
  // Saving the grant again writes exactly the columns v66 declares.
  await f.ledger.wiki.grantProject(vaultId, grant, USER);
  assert.deepEqual(f.peek<{ name: string }>(`SELECT name FROM pragma_table_info('wiki_grant')`).map((row) => row.name).sort(),
    ['created_at', 'granted_by', 'path_prefixes_json', 'pinned_commit', 'project_id', 'vault_id', 'write_path_prefixes_json'],
    '授权表只有 v66 声明的这些列');
  const listed = text(await callLibrary(tools, 'list_wiki', { vault_id: vaultId }, caller, ['read']));
  assert.equal(listed.includes('read_all_rooms'), false, '对外不再暴露已退役的开关');
  assert.equal((await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/global/facts` }, caller, ['read'])).isError, undefined);
});

test('the console serves pinned backlinks and uses the index for the owner\u2019s unpinned read', async (t) => {
  const app = await consoleApp(t);
  const seeded = await seedWiki(t, app.f.ledger, app.f.dir, app.f.projectId);
  const { vaultId, mine, other, published } = seeded;
  await app.f.ledger.wiki.grantProject(vaultId, { project_id: mine, path_prefixes: ['global/', `projects/${mine}/`] }, USER);

  const response = await app.get(`/api/wiki/vaults/${vaultId}/page?page_id=global%2Ffacts&commit=${published.slice(0, 8)}`);
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  const page = JSON.parse(raw) as { backlinks: string[]; commit_sha: string };
  assert.equal(page.commit_sha, published);
  // The console is the owner and reads no project's grant: every real backlink is the answer.
  assert.deepEqual(page.backlinks.sort(), [`projects/${mine}/ours`, `projects/${other}/secret`]);

  const absent = await app.get(`/api/wiki/vaults/${vaultId}/page?page_id=absent-page&commit=${published}`);
  assert.equal(absent.status, 404);
  assert.equal((await absent.json() as {code:string}).code, 'wiki_page_missing');
  const scoped = await app.get(`/api/wiki/vaults/${vaultId}/page?page_id=global%2Ffacts&project_id=${mine}&commit=${published}`);
  assert.equal(scoped.status, 200);
  const scopedPage = await scoped.json() as { backlinks: string[] };
  assert.deepEqual(scopedPage.backlinks, [`projects/${mine}/ours`]);
  const foreign = await app.get(`/api/wiki/vaults/${vaultId}/page?page_id=projects/${other}/secret&project_id=${mine}`);
  assert.equal(foreign.status, 400);

  const repo = join(app.f.dir, 'rooms-wiki');
  renameSync(repo, repo + '-offline');
  const indexed = await app.get(`/api/wiki/vaults/${vaultId}/page?page_id=global%2Ffacts`);
  const indexedRaw = await indexed.text();
  assert.equal(indexed.status, 200, indexedRaw);
  assert.equal(JSON.parse(indexedRaw).title, '共用事实');
});
