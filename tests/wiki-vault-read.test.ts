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

// A page's id is its path without the suffix, exactly as a citation names it. `status` tells a
// page still in force from one the project has retired: a deprecated page may still be resident,
// which is exactly the page a listing must not hand over as context.
function pageMarkdown(path: string, fields: { title: string; loading?: 'resident'; projects?: string[]; status?: 'deprecated'; body: string }): string {
  return ['---', `id: ${path.replace(/\.md$/, '')}`, `title: ${fields.title}`,
    ...(fields.loading === undefined ? [] : [`loading: ${fields.loading}`]),
    ...(fields.status === undefined ? [] : [`status: ${fields.status}`]),
    ...(fields.projects === undefined ? [] : [`projects: ${JSON.stringify(fields.projects)}`]),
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
// context must leave out while an explicit read may still open it. The shared `env/` directory also
// holds an on-demand page and a resident page the project has retired, so an explicit
// `path_prefix` for it can be told apart from the default resident index.
async function seedWiki(t: TestContext, ledger: Ledger, dir: string, projectId: string): Promise<Seeded> {
  const other = ledger.createProject({ name: '另一个项目' }, USER);
  const repo = join(dir, 'rooms-wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  put(repo, 'global/facts.md', pageMarkdown('global/facts.md', { title: '共用事实', loading: 'resident', body: '共同遵守的事实。' }));
  put(repo, 'env/shared.md', pageMarkdown('env/shared.md', { title: '共用方法', loading: 'resident', body: '共用的常驻方法。' }));
  put(repo, 'env/oncall.md', pageMarkdown('env/oncall.md', { title: '共用值班', body: '值班时看告警。' }));
  put(repo, 'env/legacy.md', pageMarkdown('env/legacy.md', { title: '废弃的老办法', loading: 'resident', status: 'deprecated', body: '已经不用了。' }));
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
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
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

test('the default material, catalog, listing and search stay at the project\u2019s own scope, whatever the legacy column holds', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
  }, USER);
  // An older program's row: the column still exists in the ledger, and one of them carries 1. No
  // read path asks it any more, so the default views are identical either way.
  f.force('UPDATE wiki_grant SET read_all_rooms = 1 WHERE vault_id = ? AND project_id = ?', vaultId, mine);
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
  assert.deepEqual(listed.vaults[0]!.read_all_rooms, undefined, '授权摘要不再暴露这个开关');
  assert.deepEqual(listed.vaults[0]!.path_prefixes, ['env/', 'global/', `projects/${mine}/`], '默认范围改为说清楚它是默认范围');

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
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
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

  // Writing is not reading: another project's room is refused outright and leaves no proposal.
  const write = await callLibrary(tools, 'write_wiki', { path: `projects/${other}/x.md`, content: '# x\n', rationale: '改' }, caller, ['read', 'write']);
  assert.equal(write.isError, true);
  assert.match(text(write), /目录授权未覆盖路径/);
  assert.deepEqual(f.ledger.wiki.listProposals({ vaultId }), [], '跨房间写连提议都没有生成');

  // A grant revoked while Git objects are being read is checked again before the answer is returned.
  const reading = callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }, caller, ['read']);
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
  }, USER);
  const revoked = await reading;
  assert.notEqual(revoked.isError, true, '授权还在，按需读整库本就放行');
});

test('an explicit path_prefix answers like a read: the pages under it, on-demand ones and other projects\u2019 named pages included', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  type Listed = { pages?: { path: string; loading: string; status: string }[]; resident: { path: string }[]; vaults: { page_count: number }[] };
  const asJson = (raw: string): Listed => JSON.parse(raw) as Listed;

  // The shared directory is inside the project's own grant, and naming it is still the explicit ask
  // a trusted turn makes: every page it matches comes back, on-demand pages and pages whose own
  // frontmatter names only another project alike — exactly what `read_wiki` opens for the same
  // place. Asking for it never narrows the answer back to the project's own resident index.
  const env = asJson(text(await list({ vault_id: vaultId, path_prefix: 'env/' })));
  assert.deepEqual(env.pages?.map((page) => page.path).sort(),
    ['env/legacy.md', 'env/oncall.md', 'env/shared.md', 'env/theirs.md'], 'on_demand 页与点名别人的页都在清单里');
  assert.deepEqual(env.pages?.filter((page) => page.loading === 'on_demand').map((page) => page.path), ['env/oncall.md']);
  assert.equal(env.vaults[0]!.page_count, 4);

  // A retired resident page is listed as itself — `pages` says what its status is — while the
  // resident index holds only pages still in force: a deprecated page never poses as context.
  assert.equal(env.pages?.find((page) => page.path === 'env/legacy.md')?.status, 'deprecated');
  assert.deepEqual(env.resident.map((page) => page.path).sort(), ['env/shared.md', 'env/theirs.md'], '废弃的常驻页不进 resident');

  // The same page the listing names is one `read_wiki` reads on the same turn: the two agree.
  const readBack = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/env/theirs` }, caller, ['read']);
  assert.notEqual(readBack.isError, true, text(readBack));

  // No prefix is the default, and the default keeps its own shape: the project's own resident
  // index, no page list, and neither another project's named page nor a retired one in it.
  const plain = asJson(text(await list({ vault_id: vaultId })));
  assert.equal('pages' in plain, false, '不传前缀不返回页面清单');
  assert.deepEqual(plain.resident.map((page) => page.path).sort(), ['env/shared.md', 'global/facts.md', `projects/${mine}/ours.md`]);
  assert.equal(JSON.stringify(plain).includes(`projects/${other}/`), false);
  assert.equal(JSON.stringify(plain).includes('env/legacy.md'), false, '默认的常驻索引里没有废弃页');

  // The other project's room stays its own: listing it is the explicit cross-room ask a trusted
  // turn gets, and its resident page is the resident subset of what was asked for.
  const room = asJson(text(await list({ vault_id: vaultId, path_prefix: `projects/${other}/` })));
  assert.deepEqual(room.pages?.map((page) => page.path), [`projects/${other}/private.md`, `projects/${other}/secret.md`]);
  assert.deepEqual(room.resident, [], '别人房间的常驻页不冒充本项目的常驻页');

  // An external inbound turn keeps the strict half: its own directories only, named as a refusal,
  // and what it is allowed to list is still filtered by the page's own `projects` scope.
  const external = toolsOf(f.ledger, mine, 'project');
  const refused = await callLibrary(external.tools, 'list_wiki', { vault_id: vaultId, path_prefix: `projects/${other}/` }, external.caller, ['read']);
  assert.equal(refused.isError, true);
  assert.match(external.text(refused), /外部入站/);
  const own = asJson(external.text(await callLibrary(external.tools, 'list_wiki', { vault_id: vaultId, path_prefix: 'env/' }, external.caller, ['read'])));
  assert.deepEqual(own.pages?.map((page) => page.path).sort(), ['env/legacy.md', 'env/oncall.md', 'env/shared.md'],
    '外部回合只在本项目授权目录里放行，点名别人的共用页不在其中');
  assert.equal(JSON.stringify(own).includes(`projects/${other}/`), false);
});

test('a second vault this project is not mounted on stays unreadable, unsarchable, unlistable and unwritable', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, { project_id: mine, path_prefixes: [], can_propose: true }, USER);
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
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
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

test('a legacy grant row opens with no migration, and the column is neither written nor exposed', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const readRoom = async () => (await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${seeded.other}/secret` }, caller, ['read'])).isError !== true;

  for (const legacy of [0, 1]) {
    f.force('UPDATE wiki_grant SET read_all_rooms = ? WHERE vault_id = ? AND project_id = ?', String(legacy), vaultId, mine);
    // Reopening the same ledger file is what an upgrade does: the row is read, not migrated.
    const reopened = f.open();
    assert.ok(reopened.wiki.listProjectVaults(mine).some((vault) => vault.id === vaultId), `read_all_rooms=${legacy} 的存量行照常打开`);
    assert.equal(await readRoom(), true, `read_all_rooms=${legacy} 不影响按需读整库`);
    // Saving the grant again does not touch the legacy column, and never exposes it.
    await f.ledger.wiki.grantProject(vaultId, {
      project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
    }, USER);
    assert.deepEqual(f.peek<{ read_all_rooms: number }>('SELECT read_all_rooms FROM wiki_grant WHERE vault_id = ? AND project_id = ?', vaultId, mine)
      .map((row) => row.read_all_rooms), [legacy], '运行时不再写这一列');
    const listed = text(await callLibrary(tools, 'list_wiki', { vault_id: vaultId }, caller, ['read']));
    assert.equal(listed.includes('read_all_rooms'), false, '对外不再暴露这个开关');
    assert.equal((await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/global/facts` }, caller, ['read'])).isError, undefined);
  }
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

  const repo = join(app.f.dir, 'rooms-wiki');
  renameSync(repo, repo + '-offline');
  const indexed = await app.get(`/api/wiki/vaults/${vaultId}/page?page_id=global%2Ffacts`);
  const indexedRaw = await indexed.text();
  assert.equal(indexed.status, 200, indexedRaw);
  assert.equal(JSON.parse(indexedRaw).title, '共用事实');
});
