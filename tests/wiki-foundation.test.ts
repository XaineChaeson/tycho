// Protects independent edits, governance, local initialization and non-destructive remote binding.
// Guards frontmatter against silent loss in MCP round trips, false nonempty values, and mismatched patrol reports.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { until } from './cli-helpers.ts';
import { fixture, USER } from './helpers.ts';
import { callLibrary, createLibrary } from '../service/library.ts';
import { type WikiVault, type WikiPage, parseWikiMarkdown, withWikiFrontmatter, wikiPathRoom, wikiProjectReachesPath } from '../shared/wiki.ts';

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Wiki test', '-c', 'user.email=wiki@example.org', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();

test('default vault and portable page metadata preserve project isolation', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  assert.equal((await wiki.ensureDefaultVault()).id, vault.id);
  for (const p of ['SCHEMA.md', 'index.md', 'global/.gitkeep', 'projects/.gitkeep']) assert.ok(existsSync(join(f.dir, 'wiki', p)));
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  for (const id of [f.projectId, other]) {
    const [grant] = wiki.projectVaultGrants(id);
    assert.ok(grant!.effective_path_prefixes.includes('projects/' + id + '/'));
    assert.ok(!grant!.effective_path_prefixes.includes('projects/' + (id === other ? f.projectId : other) + '/'));
    assert.equal(grant!.own_room_writable, true, '共用仓里自己的房间开给自己的项目写');
  }
  const raw = '---\nwhen_to_use: 检索摘要\nprojects: ["*"]\nmachines: [node1]\nmigrated_from: old@2\n---\n正文';
  const parsed = parseWikiMarkdown('a.md', raw);
  assert.deepEqual([parsed.summary, parsed.loading, parsed.projects, parsed.machines, parsed.migrated_from],
    ['检索摘要', 'on_demand', ['*'], ['node1'], 'old@2']);
});

test('sync upgrades a legacy v60 trimmed digest without inventing a content change', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await wiki.ensureDefaultVault();
  const current = await wiki.readPage(v.id, 'index');
  const oldDigest = createHash('sha256').update(readFileSync(join(v.repo_path, 'index.md'), 'utf8').trimEnd()).digest('hex');
  f.force('UPDATE wiki_page SET content_sha256 = ? WHERE vault_id = ? AND path = ?', oldDigest, v.id, 'index.md');
  await wiki.syncVault(v.id, USER);
  assert.equal((await wiki.readPage(v.id, 'index')).mutation_version, current.mutation_version);
  // And a direct write still lands against the digest the index now holds.
  const written = await wiki.submitUpdate({ vault_id: v.id, path: 'index.md', new_content: '# New index',
    proposed_by: 'owner', source: 'console', base_content_sha256: current.content_sha256 }, USER);
  assert.equal(written.status, 'applied');
});

test('a write to one page leaves an edit to another page alone, and a competing write to the same page is refused', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const index = await wiki.readPage(vault.id, 'index');
  const submit = (path: string, content: string, base?: typeof index) => wiki.submitUpdate({
    vault_id: vault.id, path, new_content: content, source: 'console', proposed_by: 'owner',
    base_commit: vault.published_commit!,
    ...(base ? { base_content_sha256: base.content_sha256, base_mutation_version: base.mutation_version } : {}),
  }, USER);
  const a = await submit('new.md', '---\nid: first-new\n---\n# First');
  assert.equal(a.status, 'applied');
  const b = await submit('index.md', '# Independent index', index);
  assert.equal(b.status, 'applied');
  // The second write to `new.md` still names the commit the first one moved: it is stale, not a
  // silent overwrite.
  await assert.rejects(submit('new.md', '---\nid: second-new\n---\n# Second'), /stale_snapshot/);
  assert.equal((await wiki.readPage(vault.id, 'index')).title, 'Independent index');
  assert.equal((await wiki.readPage(vault.id, 'first-new')).title, 'First');
});

test('the CAS accepts a write based on the commit whose blob is the page again after an external edit was reverted', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const saved = await wiki.readPage(vault.id, 'index');
  const original = readFileSync(join(vault.repo_path, 'index.md'), 'utf8');
  // The index moves to the interim external edit, and Git then restores the original blob.
  writeFileSync(join(vault.repo_path, 'index.md'), '# External change\n');
  git(vault.repo_path, 'commit', '-am', 'change index');
  await wiki.syncVault(vault.id, USER);
  writeFileSync(join(vault.repo_path, 'index.md'), original);
  git(vault.repo_path, 'commit', '-am', 'restore index');
  // The write names the commit and digest it read before the detour: that commit's blob is exactly
  // what the page is again, so the CAS lets it through.
  const written = await wiki.submitUpdate({
    vault_id: vault.id, path: 'index.md', new_content: '# Approved', source: 'console',
    proposed_by: 'owner', base_commit: saved.commit_sha, base_content_sha256: saved.content_sha256,
  }, USER);
  assert.equal(written.status, 'applied');
});

test('concurrent writes compare only the target page, and the hard gates come before the CAS', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const submit = (path: string, new_content: string, base_commit = vault.published_commit!, base_mutation_version = 0) =>
    wiki.submitUpdate({ vault_id: vault.id, path, new_content, base_commit, base_mutation_version, proposed_by: 'test-actor', source: 'console' }, USER);
  const [a,b] = await Promise.all([submit('a.md', '# A\n\n## My Notes\nnever alter'), submit('b.md', '# B')]);
  assert.equal(a.status, 'applied');
  assert.equal(b.status, 'applied');
  assert.match(git(vault.repo_path, 'log', '--format=%B', '-2'), /Tycho-Actor: test-actor/);
  assert.match(git(vault.repo_path, 'log', '-1', '--format=%B'), /Tycho-Project: [^\n]+/);
  // Two writes to the same page from the same base: the queue lets exactly one land and refuses the
  // other with the page-level CAS, so a page is never silently overwritten.
  const raced = await Promise.allSettled([submit('c.md', '# C1'), submit('c.md', '# C2')]);
  assert.equal(raced.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(String((raced.find(r => r.status === 'rejected') as PromiseRejectedResult).reason), /stale_snapshot/);
  await assert.rejects(submit('a.md', '# bad'), /人类锁定区块.*My Notes/s);
  await assert.rejects(submit('a.md', '# -----BEGIN PRIVATE KEY-----'), /私钥/);
  const plain = await submit('global/open/ok.md', '# ok');
  assert.equal(plain.status, 'applied');
  assert.ok(wiki.searchPages({ query: 'ok', vaultId: vault.id }).length);
  await wiki.revertCommit(vault.id, plain.commit);
  assert.equal(existsSync(join(vault.repo_path, 'global/open/ok.md')), false);
  assert.equal(wiki.searchPages({ query: 'ok', vaultId: vault.id }).length, 0);
});

test('a directory write grant covers the paths it names, and revoking it stops new writes there', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await wiki.ensureDefaultVault();
  const prefix = 'domains/';
  const own = 'projects/' + f.projectId + '/';
  await wiki.grantProject(v.id, { project_id: f.projectId, path_prefixes: [prefix], write_path_prefixes: [prefix] }, USER);
  const submit = (path: string) => wiki.submitUpdate({ vault_id: v.id, project_id: f.projectId, path,
    proposed_by: 'test', source: 'worker', new_content: '# ' + path, base_commit: v.published_commit, base_mutation_version: 0 }, USER);
  const [a, b] = await Promise.all([submit(prefix + 'a.md'), submit(prefix + 'b.md')]);
  assert.deepEqual([a.status, b.status], ['applied', 'applied']);
  assert.equal(existsSync(join(v.repo_path, prefix + 'a.md')), true);
  await wiki.revokeProject(v.id, f.projectId, USER);
  await assert.rejects(submit(prefix + 'c.md'), /写入的权限|写入授权未覆盖路径/);
  // The own room is a right of the project, not something the revoked grant carried: it stays open.
  const kept = await submit(own + 'kept.md');
  assert.equal(kept.status, 'applied');
  assert.equal(existsSync(join(v.repo_path, own + 'kept.md')), true);
});

test('Console checks page digests, records the Audit Feed, and enforces owner login for reverting', async t => {
  const app = await consoleApp(t);
  const { vaults: [vault] } = await (await app.get('/api/wiki')).json() as { vaults: [WikiVault] };
  const body = { path: 'global/facts.md', new_content: '# Facts' };
  const first = await (await app.post(`/api/wiki/vaults/${vault.id}/pages`, body)).json() as
    { commit: string; path: string; warnings?: { missing_fields: string[] }[] };
  assert.equal(first.commit.length, 40);
  assert.deepEqual(first.warnings?.map(w => w.missing_fields), [['owner', 'scope']]);
  const page = await (await app.get('/api/wiki/vaults/' + vault.id + '/page?page_id=global%2Ffacts')).json() as WikiPage;
  assert.match(page.content_sha256, /^[0-9a-f]{64}$/);
  const stale = await app.post(`/api/wiki/vaults/${vault.id}/pages`, { ...body, new_content: '# Drift', base_content_sha256: 'wrong' });
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /stale_snapshot/);
  // The Audit Feed is where the commit shows up, page filter and all.
  const feed = await (await app.get(`/api/wiki/vaults/${vault.id}/commits?path=global%2Ffacts.md`)).json() as
    { commits: { commit_sha: string; paths: string[] }[] };
  assert.deepEqual(feed.commits.map(c => c.commit_sha), [first.commit]);
  assert.deepEqual(feed.commits[0]!.paths, ['global/facts.md']);

  // A project's own room is written by the console too, with the room's owner and scope filled in.
  const roomPath = `projects/${app.f.projectId}/facts.md`;
  const room = await app.post(`/api/wiki/vaults/${vault.id}/pages`, { ...body, path: roomPath });
  assert.equal(room.status, 200);
  const privatePage = await app.f.ledger.wiki.readPage(vault.id, roomPath);
  assert.deepEqual([privatePage.owner, privatePage.scope], ['console', app.f.projectId]);

  const url = '/api/wiki/vaults/' + vault.id + '/revert';
  assert.equal((await app.post(url, { commit: first.commit }, {})).status, 401);
  assert.equal((await app.post(url, { commit: first.commit })).status, 200);
  assert.equal(existsSync(join(vault.repo_path, 'global/facts.md')), false);
});

test('a failed automatic push keeps the local commit and records push_error', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await wiki.ensureDefaultVault();
  const remote = join(f.dir, 'empty.git');
  mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  await wiki.updateVault(v.id, { remote_url: pathToFileURL(remote).href }, USER);
  git(remote, 'config', 'receive.denyNonFastForwards', 'true');
  // Delete the remote branch's update permission with its native receive configuration.
  git(remote, 'config', 'receive.hideRefs', 'refs/heads/main');
  const applied = await wiki.submitUpdate({ vault_id: v.id, path: 'p.md', new_content: '# data', proposed_by: 'owner', source: 'console' }, USER);
  assert.equal(applied.status, 'applied');
  await until('等待远端拒绝推送后记账', () => wiki.getVault(v.id).push_error !== null);
  // The remote still holds what it held before, and the local commit is what the vault published.
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), v.published_commit);
  assert.equal(wiki.getVault(v.id).published_commit, applied.commit);
});

test('startup resumes the pushes a failed write left behind, and keeps a fork and a dead remote as errors', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const local = await wiki.ensureDefaultVault();
  const clone = async (name: string) => {
    const remote = join(f.dir, name + '.git');
    git(f.dir, 'clone', '--bare', local.repo_path, remote);
    const { vault } = await wiki.createVault({ name, remote_url: pathToFileURL(remote).href }, USER);
    return vault;
  };
  // A local-only vault has nothing to push and is not an error.
  const localPush = await wiki.pushVault(local.id, USER);
  assert.deepEqual([localPush.status, localPush.pushed, localPush.verified], ['no_remote', false, false]);
  assert.equal(wiki.getVault(local.id).push_error, null);

  // A commit whose remote is gone keeps its local commit and records the failure. Putting the
  // remote back and restarting the service is what `resumeAutoPushes` drains.
  const pending = await clone('pending');
  renameSync(join(f.dir, 'pending.git'), join(f.dir, 'pending-away.git'));
  const pendingCommit = (await wiki.submitUpdate({ vault_id: pending.id, path: 'pending.md', new_content: '# pending',
    proposed_by: 'owner', source: 'console' }, USER)).commit;
  await until('不可用的远端已记账', () => !!wiki.getVault(pending.id).push_error);
  assert.equal(wiki.getVault(pending.id).last_pushed_commit, null);
  renameSync(join(f.dir, 'pending-away.git'), join(f.dir, 'pending.git'));
  const resumed = f.open().wiki;
  resumed.resumeAutoPushes();
  await until('积压提交推送完成', () => resumed.getVault(pending.id).last_pushed_commit === pendingCommit);
  assert.equal(git(join(f.dir, 'pending.git'), 'rev-parse', 'main'), pendingCommit);

  // A remote that moved on independently is a fork: the push stops and the local commit stays.
  const fork = await clone('fork');
  const peer = join(f.dir, 'peer');
  git(f.dir, 'clone', join(f.dir, 'fork.git'), peer);
  git(peer, 'commit', '--allow-empty', '-m', 'independent');
  git(peer, 'push');
  const peerHead = git(peer, 'rev-parse', 'HEAD');
  await wiki.submitUpdate({ vault_id: fork.id, path: 'fork.md', new_content: '# fork', proposed_by: 'owner', source: 'console' }, USER);
  await assert.rejects(() => wiki.pushVault(fork.id, USER), /分叉|non-fast-forward|推送失败/);
  assert.equal(git(join(f.dir, 'fork.git'), 'rev-parse', 'main'), peerHead);
  assert.equal(wiki.getVault(fork.id).last_pushed_commit, null);
  await until('分叉已记账', () => !!wiki.getVault(fork.id).push_error);
  assert.equal(resumed.getVault(local.id).push_error, null);
});

test('binding an empty remote pushes main, fast-forwards a descendant, and rejects divergent histories', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await wiki.ensureDefaultVault();
  const remote = join(f.dir, 'bare.git');
  mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  const remote_url = pathToFileURL(remote).href;
  await wiki.updateVault(v.id, { remote_url }, USER);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), v.published_commit);
  const peer = join(f.dir, 'peer');
  git(f.dir, 'clone', remote, peer);
  writeFileSync(join(peer, 'peer.md'), '# peer');
  git(peer, 'add', 'peer.md'); git(peer, 'commit', '-m', 'peer'); git(peer, 'push');
  await wiki.updateVault(v.id, { remote_url }, USER);
  assert.equal((await wiki.readPage(v.id, 'peer')).title, 'peer');
  writeFileSync(join(v.repo_path, 'local.md'), '# local');
  git(v.repo_path, 'add', 'local.md'); git(v.repo_path, 'commit', '-m', 'local');
  const remoteBefore = git(remote, 'rev-parse', 'refs/heads/main');
  await wiki.updateVault(v.id, { remote_url }, USER);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), remoteBefore);
  writeFileSync(join(peer, 'peer.md'), '# changed');
  git(peer, 'commit', '-am', 'peer changed'); git(peer, 'push');
  const before = git(v.repo_path, 'rev-parse', 'HEAD');
  await assert.rejects(() => wiki.updateVault(v.id, { remote_url }, USER), /分叉/);
  assert.equal(git(v.repo_path, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(v.repo_path, 'local.md'), 'utf8'), '# local');
});

// The four unified tools are one implementation for the Router, a project's Lead and the Worker's
// MCP: what one may do, all may do, and the project boundary comes from the caller alone. The
// failures this guards: a read-only round writing, a project reading another's room, and a
// project unable to write its own room without a hand-made grant.
test('the four tools read and write by project authorization, and a review round cannot write', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const repo = join(f.dir, 'shared-wiki');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, 'index.md'), '# 目录\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'init');
  const { vault } = await wiki.createVault({ name: '共同知识', repo_path: repo, default_access: 'all_projects',
    default_path_prefixes: ['global/', 'projects/{project_slug}/'], autoSync: true }, USER);
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  const tools = createLibrary(f.ledger);
  const caller = { ctx: USER, projectId: f.projectId, source: 'router', proposedBy: 'router', readScope: 'vault' as const };
  const text = (result: Awaited<ReturnType<typeof callLibrary>>) => String((result.content[0] as { text: string }).text);
  const cite = `wiki:${vault.id}/projects/${f.projectId}/note`;

  const listed = await callLibrary(tools, 'list_wiki', {}, caller, ['read']);
  assert.notEqual(listed.isError, true, text(listed));

  // A review round holds `read` alone: looking is allowed, writing is not.
  const refused = await callLibrary(tools, 'write_wiki',
    { path: `projects/${f.projectId}/note.md`, content: '# 便签\n', rationale: '记一条' }, caller, ['read']);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /没有写入的授权/);

  // A write round commits its own room and reads it back.
  const wrote = await callLibrary(tools, 'write_wiki', {
    path: `projects/${f.projectId}/note.md`,
    content: `---\nid: projects/${f.projectId}/note\ntitle: 便签\n---\n\n# 便签\n`,
    rationale: '记一条',
  }, caller, ['read', 'write']);
  assert.notEqual(wrote.isError, true, text(wrote));
  const committed = JSON.parse(text(wrote)) as { mode: string; revertable: boolean; commit: string };
  assert.equal(committed.mode, 'committed');
  assert.equal(committed.revertable, true);
  assert.equal((await wiki.readPage(vault.id, `projects/${f.projectId}/note`, { projectId: f.projectId })).title, '便签');

  const read = await callLibrary(tools, 'read_wiki', { cite }, caller, ['read']);
  assert.match(text(read), /便签/);

  // Another project's room is not writable by that project and stays out of its default context —
  // while a trusted turn reads the page on demand when it names the page itself, which is the whole
  // point of separating context filtering from read isolation.
  const stranger = { ...caller, projectId: other };
  const onDemand = await callLibrary(tools, 'read_wiki', { cite }, stranger, ['read']);
  assert.notEqual(onDemand.isError, true, text(onDemand));
  assert.match(text(onDemand), /便签/);
  assert.equal((await callLibrary(tools, 'write_wiki',
    { path: `projects/${f.projectId}/x.md`, content: '# x\n', rationale: 'r' }, stranger, ['read', 'write'])).isError, true);
  const own = await callLibrary(tools, 'write_wiki', {
    path: `projects/${other}/y.md`,
    content: `---\nid: projects/${other}/y\ntitle: Y\n---\n\n# Y\n`,
    rationale: 'r',
  }, stranger, ['read', 'write']);
  assert.notEqual(own.isError, true, text(own));
  // The index does not leak it either: the default search is scoped by the same grant.
  const search = await callLibrary(tools, 'search_wiki', { query: '便签' }, stranger, ['read']);
  assert.doesNotMatch(text(search), new RegExp(`projects/${f.projectId}/note`));
  // An external inbound turn is the one caller held to that scope — said as a refusal, not as
  // silence: `env/` is not in this vault's default prefixes for that project either.
  const external = { ...stranger, readScope: 'project' as const };
  const refusedRead = await callLibrary(tools, 'read_wiki', { cite }, external, ['read']);
  assert.equal(refusedRead.isError, true);
  assert.match(text(refusedRead), /外部入站/);
  const refusedPrefix = await callLibrary(tools, 'list_wiki', { path_prefix: 'env/' }, external, ['read']);
  assert.equal(refusedPrefix.isError, true);
  assert.match(text(refusedPrefix), /项目授权未覆盖该 Wiki 目录：env\//);
  assert.notEqual((await callLibrary(tools, 'list_wiki', { path_prefix: `projects/${other}/` }, stranger, ['read'])).isError, true,
    '自己房间的前缀照旧给');
});

// The failures this guards: a path read as a room when it only sits beside the rooms, and a default
// scope read as reaching a room it does not own. `wikiProjectReachesPath` is the one question every
// project-scoped read, list, search and write asks; `readScope: 'vault'` is the one thing that
// widens it, and only an explicit on-demand read a trusted turn asked for passes it.
test('a path\u2019s room is the project directory it sits in, and only an explicit whole-vault read reaches another room', () => {
  assert.deepEqual(
    ['projects/p/a.md', 'projects/p/x/y.md', 'projects/.gitkeep', 'projects', 'global/p/a.md', 'env/p/a.md', '/projects/p/a.md', 'projects\\p\\a.md']
      .map((path) => [path, wikiPathRoom(path)]),
    [['projects/p/a.md', 'p'], ['projects/p/x/y.md', 'p'], ['projects/.gitkeep', null], ['projects', null],
      ['global/p/a.md', null], ['env/p/a.md', null], ['/projects/p/a.md', 'p'], ['projects\\p\\a.md', 'p']],
  );
  assert.equal(wikiProjectReachesPath('projects/other/x.md', 'p', []), false, '默认范围不进别人的房间');
  assert.equal(wikiProjectReachesPath('projects/p/x.md', 'p', []), true);
  assert.equal(wikiProjectReachesPath('env/x.md', 'p', []), true);
  assert.equal(wikiProjectReachesPath('env/x.md', 'p', ['playbooks/']), false, '默认范围里前缀照旧是收窄的');
  assert.equal(wikiProjectReachesPath('playbooks/x.md', 'p', ['playbooks/']), true);
  assert.equal(wikiProjectReachesPath('projects/other/x.md', 'p', [], { readScope: 'vault' }), true, '按需读整库时别人的房间可达');
  assert.equal(wikiProjectReachesPath('env/x.md', 'p', ['playbooks/'], { readScope: 'vault' }), true, '按需读整库不受默认前缀限制');
  assert.equal(wikiPathRoom('projects/'), null, 'rooms 目录本身不是任何项目自己的房间');
});

// The failure this guards: a whole-vault write grant — `path_prefixes: []`, which means every
// path — reaching into another project's `projects/<room>/`. Reading, listing, searching and
// proposing there must all be refused, while `env/`, `playbooks/` and the grantee's own room stay
// open: an empty prefix list widens a grant over what is shared, never over someone else's room.
test('a whole-vault grant reaches every shared path and no other project\u2019s room', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const repo = join(f.dir, 'whole-vault-wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, 'index.md'), '# 目录\n');
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  const mine = `projects/${f.projectId}/note.md`;
  const theirs = `projects/${other}/secret.md`;
  const pages: { path: string; body: string; loading?: 'resident'; projects?: string[] }[] = [
    { path: 'env/oncall.md', body: '值班时看告警。' },
    { path: 'env/shared.md', body: '共用的常驻页。', loading: 'resident' },
    { path: 'playbooks/release.md', body: '发版前先打包。' },
    // Both rooms' pages are resident: a listing that asked only for resident pages must hand over
    // the grantee's own room and not the other project's, which is what the SQL room clause is for.
    { path: mine, body: '自己的房间。', loading: 'resident' },
    { path: theirs, body: '别人的房间。', loading: 'resident' },
    // A shared path, but the page names the other project: resident as well, so the listing has to
    // leave it out by the page's own scope and not only by the room it sits in.
    { path: 'env/theirs.md', body: '只给别人的共用页。', loading: 'resident', projects: [other] },
  ];
  for (const page of pages) {
    mkdirSync(dirname(join(repo, page.path)), { recursive: true });
    writeFileSync(join(repo, page.path), ['---', `id: ${page.path.replace(/\.md$/, '')}`, 'title: 页面',
      ...(page.loading === undefined ? [] : [`loading: ${page.loading}`]),
      ...(page.projects === undefined ? [] : [`projects: ${JSON.stringify(page.projects)}`]),
      '---', '', '# 页面', '', page.body, ''].join('\n'));
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const { vault } = await wiki.createVault({ name: '整库授权', repo_path: repo, default_access: 'granted_only', autoSync: true }, USER);
  await wiki.grantProject(vault.id, { project_id: f.projectId, path_prefixes: [], write_path_prefixes: ['env/', 'playbooks/'] }, USER);
  const access = wiki.projectVaultGrants(f.projectId)[0]!;
  assert.deepEqual(access.effective_path_prefixes, [], '整库读取：空前缀表就是每条路径');
  assert.deepEqual(access.write_path_prefixes, [`projects/${f.projectId}/`, 'env/', 'playbooks/'],
    '可写前缀：自己房间加显式授权的共享目录');

  const tools = createLibrary(f.ledger);
  const caller = { ctx: USER, projectId: f.projectId, source: 'router', proposedBy: 'router', readScope: 'vault' as const };
  const text = (result: Awaited<ReturnType<typeof callLibrary>>) => String((result.content[0] as { text: string }).text);
  const read = (cite: string) => callLibrary(tools, 'read_wiki', { cite: `wiki:${vault.id}/${cite}` }, caller, ['read']);
  const write = (path: string, content = '# 页面\n') =>
    callLibrary(tools, 'write_wiki', { path, content, rationale: '改一改' }, caller, ['read', 'write']);

  // Shared paths the grant names and its own room are writable, and each write commits at once.
  assert.notEqual((await read('env/oncall')).isError, true, text(await read('env/oncall')));
  assert.notEqual((await read('playbooks/release')).isError, true);
  assert.notEqual((await read(`projects/${f.projectId}/note`)).isError, true);
  const shared = JSON.parse(text(await write('env/oncall.md', '---\nid: env/oncall\ntitle: 页面\n---\n\n# 页面\n\n新的。\n'))) as { mode: string };
  const own = JSON.parse(text(await write(`projects/${f.projectId}/note.md`, '---\nid: projects/' + f.projectId + '/note\ntitle: 页面\n---\n\n# 页面\n\n新的。\n'))) as { mode: string };
  assert.deepEqual([shared.mode, own.mode], ['committed', 'committed'], '共用路径与自己房间照旧可写');

  // Another project's room stays unwritable, and nothing is left waiting for review — while a
  // trusted turn reads it on demand, because it named the page itself.
  const onDemandRead = await read(`projects/${other}/secret`);
  assert.notEqual(onDemandRead.isError, true, text(onDemandRead));
  assert.match(text(onDemandRead), /别人的房间/);
  const refusedWrite = await write(`projects/${other}/x.md`);
  assert.equal(refusedWrite.isError, true);
  assert.match(text(refusedWrite), /不能写别的项目的房间/);
  const feed = wiki.listCommits({ vaultId: vault.id });
  assert.deepEqual(feed.flatMap((commit) => commit.paths).sort(),
    ['env/oncall.md', `projects/${f.projectId}/note.md`], '跨项目写连提交都没有生成');

  // Nor does the room show up in a listing or a search — while the project's own room does. This is
  // the context narrowing that the read/context decoupling leaves exactly where it was.
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  const unfilteredText = text(await list({ vault_id: vault.id }));
  const unfiltered = JSON.parse(unfilteredText) as { vaults: { page_count: number }[]; resident: { path: string }[] };
  assert.doesNotMatch(unfilteredText, new RegExp(`projects/${other}/`));
  assert.doesNotMatch(unfilteredText, /env\/theirs\.md/, '共用路径上点名别人的常驻页也不列给本项目');
  assert.ok(unfiltered.resident.some(({ path }) => path === `projects/${f.projectId}/note.md`));
  assert.ok(unfiltered.resident.some(({ path }) => path === 'env/shared.md'), '共用路径上本项目该看的常驻页照列');

  // `path_prefix` is asked for and answered: inside the project's own directories it narrows the
  // resident index and the count; another project's room is answered on demand for a trusted turn
  // and refused for an external inbound one.
  const onDemandPrefix = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: `projects/${other}/` }))) as
    { pages?: { path: string }[]; resident: { path: string }[] };
  assert.deepEqual(onDemandPrefix.pages?.map(({ path }) => path), [`projects/${other}/secret.md`], '按需列出别人房间');
  assert.deepEqual(onDemandPrefix.resident.map(({ path }) => path), [`projects/${other}/secret.md`],
    '常驻子集按所问目录算，不等于本项目的常驻索引');
  const external = { ...caller, readScope: 'project' as const };
  const refusedPrefix = await callLibrary(tools, 'list_wiki', { vault_id: vault.id, path_prefix: `projects/${other}/` }, external, ['read']);
  assert.equal(refusedPrefix.isError, true);
  assert.match(text(refusedPrefix), /外部入站/);
  const scopedList = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: 'playbooks/' }))) as
    { vaults: { page_count: number }[]; resident: { path: string }[] };
  assert.deepEqual(scopedList.resident, [], 'playbooks/ 下没有常驻页');
  assert.equal(scopedList.vaults[0]!.page_count, 1, '前缀把回答收到它匹配的页面');
  // A trusted turn's explicit prefix is an on-demand read of that place: the page's own `projects`
  // whitelist no longer filters it, so a page that names only another project is in `resident` too.
  const envList = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: 'env/' }))) as { resident: { path: string }[] };
  assert.deepEqual(envList.resident.map(({ path }) => path).sort(), ['env/shared.md', 'env/theirs.md'],
    '常驻子集按所问前缀算，点上名别人的常驻页也在内');
  const noMatch = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: 'global/' }))) as
    { vaults: { page_count: number }[]; resident: unknown[] };
  assert.deepEqual([noMatch.resident, noMatch.vaults[0]!.page_count], [[], 0], '没有对应页就是空列表与 0');

  const searched = text(await callLibrary(tools, 'search_wiki', { query: '别人的房间' }, caller, ['read']));
  assert.doesNotMatch(searched, new RegExp(`projects/${other}/`));
  const sharedSearch = text(await callLibrary(tools, 'search_wiki', { query: '只给别人的共用页' }, caller, ['read']));
  assert.doesNotMatch(sharedSearch, /env\/theirs\.md/);

  // An explicit on-demand search reaches it; an external inbound turn is refused it.
  const widenedSearch = text(await callLibrary(tools, 'search_wiki', { query: '别人的房间', include_other_rooms: true }, caller, ['read']));
  assert.match(widenedSearch, new RegExp(`projects/${other}/secret\\.md`));
  const refusedSearch = await callLibrary(tools, 'search_wiki', { query: '别人的房间', include_other_rooms: true }, external, ['read']);
  assert.equal(refusedSearch.isError, true);
  assert.match(text(refusedSearch), /外部入站/);
});

test('frontmatter distinguishes YAML blanks from quoted text and edits metadata without touching the body', () => {
  for (const blank of ['', 'null', 'Null', 'NULL', '~', '# todo', '|', '>', '|-', '>-', '[]']) {
    assert.equal(parseWikiMarkdown('page.md', `---\nowner: ${blank}\n---\n# Page`).owner, '', blank);
  }
  const header = '---\r\nOwner: |- # todo\r\n  \r\nunknown:\r\n  nested: true\r\nscope: team # note\r\n---\r\n';
  const body = '# Page\r\n\r\n## My Notes\r\n  Author text  \r\n\r\n<!-- tycho:human-locked -->\r\nKeep me\r\n<!-- /tycho:human-locked -->\r\n';
  const updated = withWikiFrontmatter(header + body, { owner: 'null' });
  assert.ok(updated.endsWith('---\r\n' + body));
  assert.match(updated, /unknown:\r\n  nested: true\r\n/);
  assert.match(updated, /scope: team # note/);
  const parsed = parseWikiMarkdown('page.md', updated);
  assert.equal(parsed.owner, 'null');
  assert.equal(parsed.scope, 'team');
  assert.equal(parsed.body, body.replaceAll('\r\n', '\n'));
  assert.equal(parseWikiMarkdown('page.md', "---\nowner: '~' # literal\nscope: \"null\"\n---\n# Page").owner, '~');
  assert.equal(parseWikiMarkdown('page.md', '---\nowner: |-\n  actual owner\n---\n# Page').owner, 'actual owner');
  assert.equal(parseWikiMarkdown('page.md', '---\nowner: "Team #1" # note\n---\n# Page').owner, 'Team #1');
  assert.deepEqual(parseWikiMarkdown('page.md', '---\nprojects: # note\n - p1\n - p2 # note\n---\n# Page').projects, ['p1', 'p2']);
  assert.equal(parseWikiMarkdown('page.md', '---\n---\n# Page').body, '# Page');
});

test('the write gates answer the same for every entrance and never relax for one', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  await wiki.grantProject(vault.id, { project_id: f.projectId, path_prefixes: ['global/'], write_path_prefixes: ['global/'] }, USER);
  const tools = createLibrary(f.ledger);
  const caller = { projectId: f.projectId, proposedBy: 'router', source: 'router', ctx: USER, readScope: 'vault' as const };
  const call = (path: string, content: string, base_content_sha256?: string) => callLibrary(tools, 'write_wiki', {
    path, content, rationale: 'Update page', ...(base_content_sha256 ? { base_content_sha256 } : {}),
  }, caller, ['read', 'write']);
  async function write(path: string, content: string, digest?: string) {
    const result = await call(path, content, digest);
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return JSON.parse(result.content[0]!.text) as { commit: string; mode: string; warnings?: { missing_fields: string[] }[] };
  }

  // A room page always keeps an owner and the room as its scope, whichever entrance wrote it.
  const room = `projects/${f.projectId}/guide.md`;
  const created = await write(room, '# Private');
  assert.equal(created.mode, 'committed');
  const privatePage = await wiki.readPage(vault.id, room.replace(/\.md$/, ''));
  assert.deepEqual([privatePage.owner, privatePage.scope], ['router', f.projectId]);
  // Its boundary is normalized again rather than cleared, so a blank owner/scope still commits.
  await write(room, '---\nowner: ~\nscope: ""\n---\n# Updated', privatePage.content_sha256);
  assert.equal((await wiki.readPage(vault.id, room.replace(/\.md$/, ''))).owner, 'router');

  // A shared page's owner/scope are never cleared by an explicit blank.
  const shared = 'global/guide.md';
  const notes = '\n\n## My Notes\nKeep the notes\n';
  await write(shared, '---\nowner: team\nscope: shared\n---\n# Shared' + notes);
  const digest = (await wiki.readPage(vault.id, 'global/guide')).content_sha256;
  for (const blank of ['', '""', "''", 'null', '~', '# todo', '|-']) {
    const refused = await call(shared, `---\nowner: ${blank}\n---\n# Edited` + notes, digest);
    assert.equal(refused.isError, true, blank);
    assert.match(refused.content[0]!.text, /清空/);
  }
  assert.match((await call(shared, '# Removed notes', digest)).content[0]!.text, /人类锁定区块/);
  assert.match((await call(shared, '# -----BEGIN PRIVATE KEY-----' + notes, digest)).content[0]!.text, /私钥/);
  assert.match((await call(shared, '# Stale' + notes, 'invalid')).content[0]!.text, /stale_snapshot/);

  // The metadata a write does not spell out is inherited, and a missing shared boundary is a
  // warning on that write, not a refusal.
  const inferred = await write('global/scoped.md', `---\nprojects: [${f.projectId}, "*"]\n---\n# Shared scope`);
  assert.deepEqual(inferred.warnings?.map(w => w.missing_fields), [['owner']]);
  assert.equal((await wiki.readPage(vault.id, 'global/scoped')).scope, f.projectId + ', *');
  const missing = await write('global/missing.md', '# Missing both');
  assert.deepEqual(missing.warnings?.map(w => w.missing_fields), [['owner', 'scope']]);
});

test('Wiki MCP reads and preserves Git frontmatter through partial upserts and deprecation', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  await wiki.grantProject(vault.id, { project_id: f.projectId, path_prefixes: ['global/'], write_path_prefixes: ['global/'] }, USER);
  const tools = createLibrary(f.ledger);
  const caller = { projectId: f.projectId, proposedBy: 'router', source: 'router', ctx: USER, readScope: 'vault' as const };
  const path = 'global/mcp-guide.md';
  const cite = `wiki:${vault.id}/guide-v2`;
  const call = (name: string, args: Record<string, unknown>) => callLibrary(tools, name, args, caller, ['read', 'write']);
  async function result(name: string, args: Record<string, unknown>) {
    const response = await call(name, args);
    assert.equal(response.isError, undefined, response.content[0]!.text);
    return JSON.parse(response.content[0]!.text);
  }
  const fields = [
    'id: guide-v2', 'title: Guide', 'owner: team # maintainers', 'scope: operations',
    `projects: [${f.projectId}]`, 'machines:', '- host-a',
    'search_phrases: [alerts, incidents, paging, 中文短语, 第五个短语]', 'review_after: 2031-06-30',
    'superseded_by: next-guide', 'migrated_from: old-guide@2', 'sources: [handbook]',
    '"extension.details":', '  enabled: true', '  notes: |-', '    keep these bytes',
  ];
  const header = fields.join('\n') + '\n';
  const notes = '\n\n## My Notes\nKeep the notes\n';
  const write = (fields: Record<string, unknown>) => result('write_wiki', { path, rationale: 'Update guide', ...fields });
  const stored = (commit: string) => git(vault.repo_path, 'show', `${commit}:${path}`);
  const created = await write({ content: `---\n${header}---\n# Original${notes}` });
  assert.equal(created.mode, 'committed');
  const initial = await result('read_wiki', { cite });
  assert.deepEqual({
    id: initial.id, projects: initial.projects, machines: initial.machines, search_phrases: initial.search_phrases,
    review_after: initial.review_after, superseded_by: initial.superseded_by, migrated_from: initial.migrated_from,
    sources: initial.sources, raw_frontmatter: initial.raw_frontmatter,
  }, {
    id: 'guide-v2', projects: [f.projectId], machines: ['host-a'],
    search_phrases: ['alerts', 'incidents', 'paging', '中文短语', '第五个短语'],
    review_after: '2031-06-30', superseded_by: 'next-guide', migrated_from: 'old-guide@2',
    sources: ['handbook'], raw_frontmatter: header,
  });
  // Every phrase the page carries survives the round trip and reaches FTS: the old three-item cap
  // would have dropped the fourth and fifth, and with them the search that names them.
  assert.equal(initial.search_phrases.length, 5);
  const byFourth = await call('search_wiki', { query: '中文短语' });
  assert.equal(byFourth.isError, undefined, byFourth.content[0]!.text);
  const phraseHits = JSON.parse(byFourth.content[0]!.text) as { items: { path: string }[] };
  assert.ok(phraseHits.items.some((hit) => hit.path === path), byFourth.content[0]!.text);

  const bodyOnly = await write({ content: '# New body' + notes, base_content_sha256: initial.content_sha256 });
  assert.equal(bodyOnly.mode, 'committed');
  assert.equal(stored(bodyOnly.commit), `---\n${header}---\n# New body${notes.trimEnd()}`);
  const edited = await write({
    content: '---\nreview_after: 2032-01-01\n---\n# New body' + notes,
    base_content_sha256: (await result('read_wiki', { cite })).content_sha256,
  });
  assert.equal(edited.mode, 'committed');
  const current = await result('read_wiki', { cite });
  assert.equal(current.review_after, '2032-01-01');
  assert.equal((await result('read_wiki', { cite: initial.cite })).raw_frontmatter, header);
  const editedLines = stored(edited.commit).split('\n');
  for (const line of fields.filter(line => !line.startsWith('review_after:'))) assert.ok(editedLines.includes(line), line);

  const cleared = await write({
    content: '---\nsearch_phrases: []\nreview_after: null\n"extension.details": null\n---\n# New body' + notes,
    base_content_sha256: current.content_sha256,
  });
  const clearedPage = await result('read_wiki', { cite });
  assert.deepEqual([clearedPage.search_phrases, clearedPage.review_after], [[], null]);
  assert.match(stored(cleared.commit), /^"extension\.details": null$/m);
  assert.doesNotMatch(stored(cleared.commit), /keep these bytes/);
  for (const key of ['owner', 'scope']) {
    const refused = await call('write_wiki', {
      path, content: `---\n${key}: null\n---\n# New body${notes}`, rationale: 'Attempt to clear',
      base_content_sha256: clearedPage.content_sha256,
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]!.text, new RegExp(`清空.*${key}|${key}.*清空`));
  }
  const retired = await write({ action: 'deprecate', base_content_sha256: clearedPage.content_sha256 });
  const after = await result('read_wiki', { cite });
  assert.deepEqual([after.status, after.id, after.migrated_from], ['deprecated', 'guide-v2', 'old-guide@2']);
  assert.match(stored(retired.commit), /^"extension\.details": null$/m);
});

test('the four Wiki tool schemas name no retired approval vocabulary', (t) => {
  const f = fixture(t);
  // `JSON.stringify` drops the functions, so this is exactly the declared surface a model sees.
  const declared = JSON.stringify(createLibrary(f.ledger));
  for (const term of ['wiki_proposal', 'can_propose', 'read_all_rooms', 'default_write_policy', 'write_rules_json',
    'auto_push', 'propose', 'approve', '审批', '提议', 'proposed_by', 'effective_write_policy']) {
    assert.equal(declared.includes(term), false, term);
  }
});

test('full patrol exempts private rooms and metadata documents while incremental lint reports its scope', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const files = {
    [`projects/${f.projectId}/note.md`]: '# Private\n\n[[missing]]',
    'global/shared.md': '---\nowner: null # assign later\nscope: shared\n---\n# Shared',
    'global/README.md': '# Read me',
    'raw/source.md': '# Source',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(vault.repo_path, path)), { recursive: true });
    writeFileSync(join(vault.repo_path, path), content);
  }
  git(vault.repo_path, 'add', '.');
  git(vault.repo_path, 'commit', '-m', 'external docs');
  const head = git(vault.repo_path, 'rev-parse', 'HEAD');
  assert.equal((await wiki.syncVault(vault.id, USER)).lint.mode, 'incremental');
  assert.equal(git(vault.repo_path, 'rev-parse', 'HEAD'), head);
  const indexed = await wiki.readPage(vault.id, 'global/shared');
  f.force("UPDATE wiki_page SET owner = 'null # assign later' WHERE vault_id = ? AND page_id = 'global/shared'", vault.id);
  assert.equal((await wiki.syncVault(vault.id, USER)).lint.mode, 'full');
  assert.equal((await wiki.readPage(vault.id, 'global/shared')).mutation_version, indexed.mutation_version);
  assert.equal(git(vault.repo_path, 'rev-parse', 'HEAD'), head);
  const report = await wiki.patrolVault(vault.id, USER, { syncRemote: false });
  assert.equal(report.mode, 'full');
  assert.deepEqual(report.issues.filter(i => i.code === 'missing_frontmatter').map(i => [i.path, i.missing_fields]),
    [['global/shared.md', ['owner']]]);
  assert.equal(report.issues.filter(i => i.code === 'broken_link').length, 1);
  // A new commit to one page is walked incrementally, over the changed page and its 1-hop
  // backlinks — the scope `syncVault` reports and the worker runs.
  writeFileSync(join(vault.repo_path, 'global/shared.md'), '---\nowner: team\nscope: shared\n---\n# Shared');
  git(vault.repo_path, 'commit', '-am', 'fix the shared page');
  const incremental = (await wiki.syncVault(vault.id, USER)).lint;
  assert.equal(incremental.mode, 'incremental');
  assert.ok(incremental.checked_pages >= 1, JSON.stringify(incremental));
});
