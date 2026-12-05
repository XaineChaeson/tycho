// What this file guards, for the two Wiki reads that used to answer less than they knew
// (`wiki_grant.read_all_rooms`, schema v64) and for the backlinks of a pinned read:
//   - a page read at the published commit — an eight-character or a full citation, through the
//     tools or the console's own route — answering `backlinks: []` although the live index knows
//     who links there, and a backlink naming a page the caller may not read;
//   - the on-demand `read_all_rooms` switch leaking into the default material: the resident
//     injection, the default catalog and the default search must be exactly what they were with
//     the switch off;
//   - a cross-room read the switch did not authorize: another project's room must stay unreadable
//     through `read_wiki`, `list_wiki`, `search_wiki` and the default catalog;
//   - `write_wiki` reading the switch at all: a cross-room write is refused whether it is on or off.
//   - the owner's unpinned Console read losing its indexed copy while the repository is offline.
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
function pageMarkdown(path: string, fields: { title: string; loading?: 'resident'; projects?: string[]; body: string }): string {
  return ['---', `id: ${path.replace(/\.md$/, '')}`, `title: ${fields.title}`,
    ...(fields.loading === undefined ? [] : [`loading: ${fields.loading}`]),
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
// another project's private room page: the shape a backlinks filter and a cross-room read are told
// apart by.
async function seedWiki(t: TestContext, ledger: Ledger, dir: string, projectId: string): Promise<Seeded> {
  const other = ledger.createProject({ name: '另一个项目' }, USER);
  const repo = join(dir, 'rooms-wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  put(repo, 'global/facts.md', pageMarkdown('global/facts.md', { title: '共用事实', loading: 'resident', body: '共同遵守的事实。' }));
  put(repo, 'env/shared.md', pageMarkdown('env/shared.md', { title: '共用方法', loading: 'resident', body: '共用的常驻方法。' }));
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

function toolsOf(ledger: Ledger, projectId: string) {
  const tools = createLibrary(ledger);
  const caller = { ctx: USER, projectId, source: 'router', proposedBy: 'router' };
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
  // private room page: only the first is the grantee's to see.
  assert.deepEqual(await backlinksOf(`global/facts@${published.slice(0, 8)}`), [`projects/${mine}/ours`], '8 位提交号也给反链');
  assert.deepEqual(await backlinksOf(`global/facts@${published}`), [`projects/${mine}/ours`], '40 位提交号同样');
  assert.deepEqual(await backlinksOf('global/facts'), [`projects/${mine}/ours`], '不带提交号走的是同一条路');
  assert.equal(JSON.stringify(await backlinksOf('global/facts')).includes(other), false, '别人房间的反链不泄给本项目');

  // `readPage`'s own commit comparison: an eight-character citation of the indexed commit is that
  // commit, not "some other commit" whose backlinks would be answered empty.
  const direct = await f.ledger.wiki.readPage(vaultId, 'global/facts', { projectId: mine, commit: published.slice(0, 8) });
  assert.deepEqual(direct.backlinks, [`projects/${mine}/ours`]);
  assert.equal(direct.commit_sha, published);
});

test('read_all_rooms never widens the default material, and a cross-room request is refused without it', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  const search = (args: Record<string, unknown>) => callLibrary(tools, 'search_wiki', args, caller, ['read']);

  // The switch is off: the room is out of the default material, the listing, the search and a
  // direct read; asking for it explicitly is refused rather than answered narrow.
  const material = JSON.stringify(routerWikiMaterial(f.ledger.wiki, mine));
  assert.equal(material.includes(`projects/${other}/`), false, '常驻与目录里没有别人的房间');
  assert.ok(routerWikiCitations(f.ledger.wiki, mine).length > 0);
  assert.equal(JSON.stringify(await fitWikiForRound(f.ledger.wiki, { projectId: mine }, DEFAULT_WIKI_LIMITS, true)).includes(`projects/${other}/`), false);

  assert.equal((await list({ vault_id: vaultId, path_prefix: `projects/${other}/` })).isError, true);
  assert.equal((await list({ vault_id: vaultId, path_prefix: 'projects/' })).isError, true, '整个 projects/ 也不越界');
  const plain = text(await search({ query: '别人的秘密' }));
  assert.equal(plain.includes(`projects/${other}/`), false, '默认检索不进别人的房间');
  assert.equal((await search({ query: '别人的秘密', include_other_rooms: true })).isError, true, '开关没开：显式跨房间检索被拒');
  assert.equal((await search({ query: '别人的秘密', path_prefix: `projects/${other}/` })).isError, true, '开关没开：点名房间的检索也被拒');
  assert.equal((await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }, caller, ['read'])).isError, true);
  const write = await callLibrary(tools, 'write_wiki', { path: `projects/${other}/x.md`, content: '# x\n', rationale: '改' }, caller, ['read', 'write']);
  assert.equal(write.isError, true);
  assert.deepEqual(f.ledger.wiki.listProposals({ vaultId }), [], '跨房间写连提议都没有生成');
});

test('read_all_rooms opens another project\u2019s room on demand only, and only for reading', async (t) => {
  const f = fixture(t);
  const seeded = await seedWiki(t, f.ledger, f.dir, f.projectId);
  const { other, vaultId, mine } = seeded;
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true, read_all_rooms: true,
  }, USER);
  const { tools, caller, text } = toolsOf(f.ledger, mine);
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  const search = (args: Record<string, unknown>) => callLibrary(tools, 'search_wiki', args, caller, ['read']);

  // The switch is a grant fact, said in the vault summary.
  const listed = JSON.parse(text(await list({ vault_id: vaultId }))) as { vaults: { read_all_rooms?: boolean }[] };
  assert.equal(listed.vaults[0]!.read_all_rooms, true);

  // The default material is still exactly what it was: the switch is only read when a caller names
  // the other room by hand.
  assert.equal(JSON.stringify(routerWikiMaterial(f.ledger.wiki, mine)).includes(`projects/${other}/`), false);
  assert.equal(JSON.stringify(await fitWikiForRound(f.ledger.wiki, { projectId: mine }, DEFAULT_WIKI_LIMITS, true)).includes(`projects/${other}/`), false);
  assert.equal(hitsOf(text(await search({ query: '别人的秘密' }))).total ?? 0, 0, '默认检索照旧不跨房间');

  // An explicit room prefix is answered with every matching page, on-demand ones included.
  const room = JSON.parse(text(await list({ vault_id: vaultId, path_prefix: `projects/${other}/` }))) as
    { pages?: { path: string }[]; resident: { path: string }[]; vaults: { page_count: number; read_all_rooms?: boolean }[] };
  assert.deepEqual(room.pages?.map((entry) => entry.path).sort(), [`projects/${other}/private.md`, `projects/${other}/secret.md`]);
  assert.deepEqual(room.resident, [], '别人房间的常驻页不冒充本项目的常驻页');
  assert.equal(room.vaults[0]!.read_all_rooms, true);
  assert.equal(room.vaults[0]!.page_count, 2);

  // Explicit search, by the flag or by naming the room, finds it. The other room's pages are what
  // the answer may hold; which of them the words match is the index's business.
  for (const args of [{ query: '别人的秘密', include_other_rooms: true }, { query: '别人的秘密', path_prefix: `projects/${other}/` }]) {
    const hits = hitsOf(text(await search(args)));
    assert.ok(hits.items?.some((hit) => hit.path === `projects/${other}/secret.md`), JSON.stringify(hits));
    assert.ok(hits.items!.every((hit) => hit.path.startsWith(`projects/${other}/`)));
  }

  // A direct citation reads the page, its own `projects` whitelist notwithstanding; the backlinks
  // are still the ones this project may read.
  const read = await callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }, caller, ['read']);
  assert.notEqual(read.isError, true, text(read));
  const body = JSON.parse(text(read)) as { body: string; title: string; path: string; backlinks: string[] };
  assert.equal(body.path, `projects/${other}/secret.md`);
  assert.equal(body.title, '别人的秘密');
  assert.match(body.body, /见 \[\[facts\]\]/);
  assert.deepEqual(body.backlinks, [`projects/${mine}/ours`], '反链仍只按本项目可达的集合过滤');

  // Writing is not reading: the switch must not open a cross-room write, and leaves no proposal.
  const write = await callLibrary(tools, 'write_wiki', { path: `projects/${other}/x.md`, content: '# x\n', rationale: '改' }, caller, ['read', 'write']);
  assert.equal(write.isError, true);
  assert.match(text(write), /目录授权未覆盖路径/);
  assert.deepEqual(f.ledger.wiki.listProposals({ vaultId }), [], '跨房间写连提议都没有生成');

  const reading = callLibrary(tools, 'read_wiki', { cite: `wiki:${vaultId}/projects/${other}/secret` }, caller, ['read']);
  await f.ledger.wiki.grantProject(vaultId, {
    project_id: mine, path_prefixes: ['global/', 'env/', `projects/${mine}/`], can_propose: true,
  }, USER);
  const revoked = await reading;
  assert.equal(revoked.isError, true, '读 Git 对象时收回跨房间授权，返回前须复核');
});

test('the console serves pinned backlinks and uses the index for the owner’s unpinned read', async (t) => {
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
