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
import { proposeVault } from './wiki-seed.ts';
import { callLibrary, createLibrary } from '../service/library.ts';
import { type WikiVault, type WikiPage, type WikiProposal, parseWikiMarkdown, withWikiFrontmatter, wikiPathRoom, wikiProjectReachesPath } from '../shared/wiki.ts';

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

test('sync upgrades a legacy v60 trimmed digest without expiring a pending page edit', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await proposeVault(f);
  const current = await wiki.readPage(v.id, 'index');
  const oldDigest = createHash('sha256').update(readFileSync(join(v.repo_path, 'index.md'), 'utf8').trimEnd()).digest('hex');
  f.force('UPDATE wiki_page SET content_sha256 = ? WHERE vault_id = ? AND path = ?', oldDigest, v.id, 'index.md');
  const pending = await wiki.proposeUpdate({ vault_id: v.id, path: 'index.md', new_content: '# New index', proposed_by: 'owner',
    source: 'console', base_content_sha256: oldDigest }, USER);
  await wiki.syncVault(v.id, USER);
  assert.equal((await wiki.readPage(v.id, 'index')).mutation_version, current.mutation_version);
  assert.equal((await wiki.decideProposal(pending.id, { action: 'approve' }, USER)).proposal.status, 'applied');
});

test('approving one path leaves an independent pending edit open, and supersedes a competing creation by path', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await proposeVault(f);
  const index = await wiki.readPage(vault.id, 'index');
  const submit = (path: string, content: string, base?: typeof index) => wiki.submitUpdate({
    vault_id: vault.id, path, new_content: content, source: 'console', proposed_by: 'owner',
    base_commit: vault.published_commit!,
    ...(base ? { base_content_sha256: base.content_sha256, base_mutation_version: base.mutation_version } : {}),
  }, USER);
  const a = await submit('new.md', '---\nid: first-new\n---\n# First');
  const a2 = await submit('new.md', '---\nid: second-new\n---\n# Second');
  const b = await submit('index.md', '# Independent index', index);
  const b2 = await submit('index.md', '# Competing index edit', index);
  await wiki.reviewProposal(a.id, { action: 'approve' }, USER);
  const proposals = wiki.listProposals();
  assert.equal(proposals.find(p => p.id === b.id)?.status, 'pending');
  const conflict = proposals.find(p => p.id === a2.id);
  assert.equal(conflict?.status, 'stale');
  assert.match(conflict?.status_reason ?? '', /目标页面.*new[.]md/);
  await assert.rejects(wiki.reviewProposal(a2.id, { action: 'approve' }, USER), /stale/);
  assert.equal((await wiki.reviewProposal(b.id, { action: 'approve' }, USER)).proposal.status, 'applied');
  assert.equal(wiki.listProposals().find(p => p.id === b2.id)?.status, 'stale');
  await assert.rejects(wiki.reviewProposal(b2.id, { action: 'approve' }, USER), /stale/);
  assert.equal((await wiki.readPage(vault.id, 'index')).title, 'Independent index');
  assert.equal((await wiki.readPage(vault.id, 'first-new')).title, 'First');
});

test('approval uses the saved blob when an external edit was reverted before approval', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await proposeVault(f);
  const saved = await wiki.readPage(vault.id, 'index');
  const original = readFileSync(join(vault.repo_path, 'index.md'), 'utf8');
  // Git has restored the original blob while the index still describes the interim edit.
  writeFileSync(join(vault.repo_path, 'index.md'), '# External change\n');
  git(vault.repo_path, 'commit', '-am', 'change index');
  await wiki.syncVault(vault.id, USER);
  writeFileSync(join(vault.repo_path, 'index.md'), original);
  git(vault.repo_path, 'commit', '-am', 'restore index');
  const pending = await wiki.submitUpdate({
    vault_id: vault.id, path: 'index.md', new_content: '# Approved', source: 'console',
    proposed_by: 'owner', base_commit: saved.commit_sha, base_content_sha256: saved.content_sha256,
  }, USER);
  await wiki.syncVault(vault.id, USER);
  assert.equal(wiki.listProposals().find(p => p.id === pending.id)?.status, 'pending');
  assert.equal((await wiki.reviewProposal(pending.id, { action: 'approve' }, USER)).proposal.status, 'applied');
});

test('queued commits compare only the target page and enforce locks before CAS', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  await wiki.updateVault(vault.id, { defaultWritePolicy: 'auto_commit', writeRules: [{ prefix: 'global/', policy: 'propose' }, { prefix: 'global/open/', policy: 'auto_commit' }] }, USER);
  const submit = (path: string, new_content: string, base_commit = vault.published_commit!, base_mutation_version = 0) =>
    wiki.submitUpdate({ vault_id: vault.id, path, new_content, base_commit, base_mutation_version, proposed_by: 'test-actor', source: 'console' }, USER);
  const [a,b] = await Promise.all([submit('a.md', '# A\n\n## My Notes\nnever alter'), submit('b.md', '# B')]);
  const blind = await wiki.submitUpdate({ vault_id: vault.id, path: 'b.md', new_content: '# blind overwrite', proposed_by: 'legacy', source: 'console' }, USER);
  assert.equal(blind.status, 'pending');
  assert.equal((await wiki.readPage(vault.id, 'b')).title, 'B');
  assert.equal(a.status, 'applied');
  assert.equal(b.status, 'applied');
  assert.match(git(vault.repo_path, 'log', '-1', '--format=%B'), /Tycho-Actor: test-actor[\s\S]*Tycho-Project: [^\n]+[\s\S]*Tycho-Policy: auto_commit/);
  const results = await Promise.allSettled([submit('c.md', '# C1'), submit('c.md', '# C2')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(String((results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason), /stale_snapshot/);
  await assert.rejects(submit('a.md', '# bad'), /人类锁定区块.*My Notes/s);
  await assert.rejects(submit('a.md', '# -----BEGIN PRIVATE KEY-----'), /私钥/);
  const locked = '---\nloading: resident\n---\n# shared';
  assert.equal((await submit('global/open/resident.md', locked)).status, 'pending');
  const global = await submit('global/open/global.md', '---\nloading: resident\nprojects: ["*"]\n---\n# shared');
  assert.equal(global.status, 'pending');
  const plain = await submit('global/open/ok.md', '# ok');
  assert.equal(plain.status, 'applied');
  assert.ok(wiki.searchPages({ query: 'ok', vaultId: vault.id }).length);
  await wiki.revertCommit(vault.id, plain.applied_commit!);
  assert.equal(existsSync(join(vault.repo_path, 'global/open/ok.md')), false);
  assert.equal(wiki.searchPages({ query: 'ok', vaultId: vault.id }).length, 0);
});

test('pending independent approvals survive intervening commits and a revoked directory grant', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await proposeVault(f);
  const prefix = 'domains/';
  const own = 'projects/' + f.projectId + '/';
  await wiki.grantProject(v.id, { project_id: f.projectId, path_prefixes: [prefix], can_propose: true }, USER);
  const submit = (name: string) => wiki.submitUpdate({ vault_id: v.id, project_id: f.projectId, path: prefix + name + '.md',
    proposed_by: 'test', source: 'worker', new_content: '# ' + name, base_commit: v.published_commit, base_mutation_version: 0 }, USER);
  const [a,b,c] = await Promise.all(['a','b','c'].map(submit));
  for (const p of [a!,b!]) assert.equal((await wiki.reviewProposal(p.id, { action: 'approve' }, USER)).proposal.status, 'applied');
  await wiki.revokeProject(v.id, f.projectId, USER);
  await assert.rejects(wiki.reviewProposal(c!.id, { action: 'approve' }, USER), /权限/);
  // The own room is a right of the project, not something the revoked grant carried: it stays
  // open, and writing there still follows the vault's own policy (v61's own-room rule).
  const kept = await wiki.submitUpdate({ vault_id: v.id, project_id: f.projectId, path: own + 'kept.md',
    proposed_by: 'test', source: 'worker', new_content: '# kept' }, USER);
  assert.equal((await wiki.reviewProposal(kept.id, { action: 'approve' }, USER)).proposal.status, 'applied');
});

test('Console enforces owner login for reverting a commit, and checks page digests across restarts', async t => {
  const app = await consoleApp(t);
  const { vaults: [vault] } = await (await app.get('/api/wiki')).json() as { vaults: [WikiVault] };
  const policy = await app.send('PATCH', '/api/wiki/vaults/' + vault.id, { defaultWritePolicy: 'auto_commit' });
  assert.equal(policy.status, 200);
  assert.equal(app.f.open().wiki.getVault(vault.id).defaultWritePolicy, 'auto_commit');
  const body = { vault_id: vault.id, path: 'global/facts.md', new_content: '# Facts' };
  const { proposal: first } = await (await app.post('/api/wiki/proposals', body)).json() as { proposal: WikiProposal };
  assert.equal(first.status, 'applied');
  assert.deepEqual(first.warnings?.map(w => w.missing_fields), [['owner', 'scope']]);
  const page = await (await app.get('/api/wiki/vaults/' + vault.id + '/page?page_id=global%2Ffacts')).json() as WikiPage;
  assert.match(page.content_sha256, /^[0-9a-f]{64}$/);
  const stale = await app.post('/api/wiki/proposals', { ...body, new_content: '# Drift', base_content_sha256: 'wrong' });
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /stale_snapshot/);
  const roomPath = `projects/${app.f.projectId}/facts.md`;
  const room = await app.post('/api/wiki/proposals', { ...body, path: roomPath, proposed_by: 'untrusted' });
  assert.equal(room.status, 201);
  const { proposal: privatePage } = await room.json() as { proposal: WikiProposal };
  assert.deepEqual([parseWikiMarkdown(roomPath, privatePage.new_content).owner, parseWikiMarkdown(roomPath, privatePage.new_content).scope],
    ['console', app.f.projectId]);
  const url = '/api/wiki/vaults/' + vault.id + '/revert';
  assert.equal((await app.post(url, { commit: first.applied_commit }, {})).status, 401);
  assert.equal((await app.post(url, { commit: first.applied_commit })).status, 200);
  assert.equal(existsSync(join(vault.repo_path, 'global/facts.md')), false);
});

test('failed background push preserves an applied proposal and records push_error', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = await wiki.ensureDefaultVault();
  const remote = join(f.dir, 'empty.git');
  mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  await wiki.updateVault(v.id, { remote_url: pathToFileURL(remote).href, auto_push: true, defaultWritePolicy: 'auto_commit' }, USER);
  git(remote, 'config', 'receive.denyNonFastForwards', 'true');
  // Delete the remote branch's update permission with its native receive configuration.
  git(remote, 'config', 'receive.hideRefs', 'refs/heads/main');
  const applied = await wiki.submitUpdate({ vault_id: v.id, path: 'p.md', new_content: '# data', proposed_by: 'owner', source: 'console' }, USER);
  assert.equal(applied.status, 'applied');
  await until('等待远端拒绝推送后记账', () => wiki.getVault(v.id).push_error !== null);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), v.published_commit);
  assert.equal(wiki.getVault(v.id).published_commit, applied.applied_commit);
});

test('startup resumes interrupted writes, skips synchronized and disabled vaults, and preserves a fork', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const local = await proposeVault(f);
  const clone = async (name: string, auto_push = true) => {
    const remote = join(f.dir, name + '.git');
    git(f.dir, 'clone', '--bare', local.repo_path, remote);
    return (await wiki.createVault({ name, remote_url: pathToFileURL(remote).href, auto_push, defaultWritePolicy: 'propose' }, USER)).vault;
  };
  const fresh = await clone('fresh');
  const synced = await clone('synced');
  const disabled = await clone('disabled', false);
  const pending = await clone('pending', false);
  const fork = await clone('fork', false);
  const offline = await clone('offline', false);
  assert.equal(fresh.last_pushed_commit, null);
  await wiki.pushVault(synced.id, USER);
  await wiki.pushVault(pending.id, USER);
  const peer = join(f.dir, 'peer');
  git(f.dir, 'clone', join(f.dir, 'fork.git'), peer);
  git(peer, 'commit', '--allow-empty', '-m', 'independent');
  git(peer, 'push');
  const peerHead = git(peer, 'rev-parse', 'HEAD');
  const commit = async (id: string, file: string) => {
    const proposal = await wiki.proposeUpdate({ vault_id: id, path: file, new_content: '# ' + file, proposed_by: 'owner', source: 'console' }, USER);
    return (await wiki.decideProposal(proposal.id, { action: 'approve' }, USER)).proposal.applied_commit!;
  };
  const expected = await commit(pending.id, 'pending.md');
  await commit(fork.id, 'fork.md');
  await commit(offline.id, 'offline.md');
  renameSync(join(f.dir, 'offline.git'), join(f.dir, 'disconnected.git'));
  await commit(disabled.id, 'disabled.md');
  await commit(local.id, 'local.md');
  // Reconstruct the durable crash state without racing a live automatic push.
  for (const vault of [pending, fork, offline]) await wiki.updateVault(vault.id, { auto_push: true }, USER);
  wiki.closeSearchIndex();
  git(pending.repo_path, 'commit', '--allow-empty', '-m', 'not published in the Wiki');

  const resumed = f.open().wiki;
  resumed.resumeAutoPushes();
  await until('积压提交推送完成，分叉已记账', () => resumed.getVault(pending.id).last_pushed_commit === expected && !!resumed.getVault(fork.id).push_error);
  assert.equal(git(join(f.dir, 'pending.git'), 'rev-parse', 'main'), expected);
  assert.equal(git(join(f.dir, 'fork.git'), 'rev-parse', 'main'), peerHead);
  assert.equal(resumed.getVault(fork.id).last_pushed_commit, null);
  await until('不可用的远端已记账', () => !!resumed.getVault(offline.id).push_error);
  assert.equal(resumed.getVault(offline.id).last_pushed_commit, null);
  assert.equal(resumed.getVault(local.id).push_error, null);
  // Manual pushes drain the same lock as a startup push. Each skipped vault gains just this audit.
  for (const vault of [fresh, synced, disabled]) await resumed.pushVault(vault.id, USER);
  const ids = f.peek<{ id: string }>("SELECT json_extract(detail_json,'$.vault_id') AS id FROM change WHERE action='wiki.push' ORDER BY seq").map(row => row.id);
  assert.deepEqual(ids, [synced.id, pending.id, pending.id, fresh.id, synced.id, disabled.id]);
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
  await wiki.updateVault(v.id, { remote_url, auto_push: false }, USER);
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
    defaultWritePolicy: 'auto_commit', default_path_prefixes: ['global/', 'projects/{project_slug}/'], autoSync: true }, USER);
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
  const { vault } = await wiki.createVault({ name: '整库授权', repo_path: repo, default_access: 'granted_only',
    defaultWritePolicy: 'propose', autoSync: true }, USER);
  await wiki.grantProject(vault.id, { project_id: f.projectId, can_propose: true, path_prefixes: [] }, USER);
  const access = wiki.projectVaultGrants(f.projectId)[0]!;
  assert.deepEqual(access.effective_path_prefixes, [], '整库授权：空前缀表就是每条路径');

  const tools = createLibrary(f.ledger);
  const caller = { ctx: USER, projectId: f.projectId, source: 'router', proposedBy: 'router', readScope: 'vault' as const };
  const text = (result: Awaited<ReturnType<typeof callLibrary>>) => String((result.content[0] as { text: string }).text);
  const read = (cite: string) => callLibrary(tools, 'read_wiki', { cite: `wiki:${vault.id}/${cite}` }, caller, ['read']);
  const write = (path: string, content = '# 页面\n') =>
    callLibrary(tools, 'write_wiki', { path, content, rationale: '改一改' }, caller, ['read', 'write']);

  // Shared paths and its own room stay reachable, read and proposed into.
  assert.notEqual((await read('env/oncall')).isError, true, text(await read('env/oncall')));
  assert.notEqual((await read('playbooks/release')).isError, true);
  assert.notEqual((await read(`projects/${f.projectId}/note`)).isError, true);
  const shared = JSON.parse(text(await write('env/oncall.md', '# 页面\n\n新的。\n'))) as { mode: string };
  const own = JSON.parse(text(await write(`projects/${f.projectId}/note.md`, '# 页面\n\n新的。\n'))) as { mode: string };
  assert.deepEqual([shared.mode, own.mode], ['proposed', 'proposed'], '共用路径与自己房间照旧可提议');

  // Another project's room stays unwritable, and nothing is left waiting for review — while a
  // trusted turn reads it on demand, because it named the page itself.
  const onDemandRead = await read(`projects/${other}/secret`);
  assert.notEqual(onDemandRead.isError, true, text(onDemandRead));
  assert.match(text(onDemandRead), /别人的房间/);
  const refusedWrite = await write(`projects/${other}/x.md`);
  assert.equal(refusedWrite.isError, true);
  assert.match(text(refusedWrite), /目录授权未覆盖路径/);
  assert.deepEqual(wiki.listProposals({ vaultId: vault.id }).map((p) => p.path).sort(),
    ['env/oncall.md', `projects/${f.projectId}/note.md`], '跨项目写提议连提议都没有生成');

  // Nor does the room show up in a listing or a search — while the project's own room does. This is
  // the context narrowing that the read/context decoupling leaves exactly where it was.
  const list = (args: Record<string, unknown>) => callLibrary(tools, 'list_wiki', args, caller, ['read']);
  const unfilteredText = text(await list({ vault_id: vault.id }));
  const unfiltered = JSON.parse(unfilteredText) as { vaults: { page_count: number }[]; resident: { path: string }[] };
  assert.doesNotMatch(unfilteredText, new RegExp(`projects/${other}/`));
  assert.doesNotMatch(unfilteredText, /env\/theirs\.md/, '共用路径上点名别人的常驻页也不列给本项目');
  assert.ok(unfiltered.resident.some(({ path }) => path === `projects/${f.projectId}/note.md`));
  assert.ok(unfiltered.resident.some(({ path }) => path === 'env/shared.md'), '共用路径上本项目该看的常驻页照列');

  // `path_prefix` is asked for and answered like a read: naming a directory is the explicit ask, so
  // the answer is every page it matches — the default listing's own narrowing is what a `resident`
  // subset and the vault's count stay at, while another project's room is refused to an external
  // inbound turn and answered to a trusted one.
  const onDemandPrefix = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: `projects/${other}/` }))) as
    { pages?: { path: string }[]; resident: { path: string }[] };
  assert.deepEqual(onDemandPrefix.pages?.map(({ path }) => path), [`projects/${other}/secret.md`], '按需列出别人房间');
  assert.deepEqual(onDemandPrefix.resident.map(({ path }) => path), [`projects/${other}/secret.md`],
    '常驻子集按所问目录算，不等于本项目的常驻索引');
  const external = { ...caller, readScope: 'project' as const };
  const refusedPrefix = await callLibrary(tools, 'list_wiki', { vault_id: vault.id, path_prefix: `projects/${other}/` }, external, ['read']);
  assert.equal(refusedPrefix.isError, true);
  assert.match(text(refusedPrefix), /外部入站/);
  // A shared directory inside the project's own grant is answered with every page under it, the
  // on-demand one and the page whose frontmatter names only the other project included — exactly
  // the pages `read_wiki` opens by name on the same turn — while `resident` holds only the pages
  // still in force, and the count is the pages this ask matched.
  const scopedList = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: 'env/' }))) as
    { pages?: { path: string }[]; vaults: { page_count: number }[]; resident: { path: string }[] };
  assert.deepEqual(scopedList.pages?.map(({ path }) => path), ['env/oncall.md', 'env/shared.md', 'env/theirs.md'],
    '显式问 env/ 就返回它匹配到的全部页面');
  assert.deepEqual(scopedList.resident.map(({ path }) => path), ['env/shared.md', 'env/theirs.md'], '常驻子集只按 loading 算，页面自己的 projects 白名单在显式提问下不管读');
  assert.ok(scopedList.vaults[0]!.page_count < unfiltered.vaults[0]!.page_count, '页数也按前缀收窄');
  assert.equal(scopedList.vaults[0]!.page_count, 3, 'env/ 下的页面：oncall、shared 与被点名的 theirs');
  // The external turn is answered the same prefix, filtered by the page's own `projects` scope: it
  // may read its own directories by name, and only those.
  const externalEnv = JSON.parse(text(await callLibrary(tools, 'list_wiki', { vault_id: vault.id, path_prefix: 'env/' }, external, ['read']))) as
    { pages?: { path: string }[] };
  assert.deepEqual(externalEnv.pages?.map(({ path }) => path), ['env/oncall.md', 'env/shared.md'],
    '外部入站回合的显式前缀仍按页面自己的 projects 收窄');
  const noMatch = JSON.parse(text(await list({ vault_id: vault.id, path_prefix: 'global/' }))) as
    { pages?: unknown[]; vaults: { page_count: number }[]; resident: unknown[] };
  assert.deepEqual([noMatch.pages, noMatch.resident, noMatch.vaults[0]!.page_count], [[], [], 0], '没有对应页就是空列表与 0');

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
  // Every phrase the frontmatter holds is parsed, however many there are: this is the metadata
  // every read and every index is built from, not a display, so nothing is cut here. A silent
  // three-item cap lost the rest of a page's own search words (read_wiki echoed three of four).
  assert.deepEqual(
    parseWikiMarkdown('page.md', '---\nsearch_phrases: [alerts, incidents, oncall, rollback, release]\n---\n# Page').search_phrases,
    ['alerts', 'incidents', 'oncall', 'rollback', 'release'],
  );
  assert.deepEqual(
    parseWikiMarkdown('page.md', '---\nsearch_phrases:\n  - one\n  - two\n  - three\n  - four\n  - five\n  - six\n---\n# Page').search_phrases,
    ['one', 'two', 'three', 'four', 'five', 'six'],
  );
});

test('MCP writes and legacy approvals share the frontmatter rules without relaxing write gates', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await proposeVault(f);
  await wiki.grantProject(vault.id, { project_id: f.projectId, path_prefixes: ['global/'], can_propose: true }, USER);
  const tools = createLibrary(f.ledger);
  const caller = { projectId: f.projectId, proposedBy: 'router', source: 'router', ctx: USER, readScope: 'vault' as const };
  const call = (path: string, content: string, base_content_sha256?: string) => callLibrary(tools, 'write_wiki', {
    path, content, rationale: 'Update page', ...(base_content_sha256 ? { base_content_sha256 } : {}),
  }, caller, ['read', 'write']);
  async function submit(path: string, content: string, digest?: string) {
    const result = await call(path, content, digest);
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return JSON.parse(result.content[0]!.text) as { proposal_id: string; mode: string; warnings?: WikiProposal['warnings'] };
  }
  const approve = (id: string) => wiki.reviewProposal(id, { action: 'approve' }, USER);
  const room = `projects/${f.projectId}/guide.md`;
  const existing = await submit(room, '# Private');
  await approve(existing.proposal_id);
  const privatePage = await wiki.readPage(vault.id, room.replace(/\.md$/, ''));
  assert.deepEqual([privatePage.owner, privatePage.scope], ['router', f.projectId]);
  const edited = await submit(room, '---\nowner: ~\nscope: ""\n---\n# Updated', privatePage.content_sha256);
  assert.deepEqual([parseWikiMarkdown(room, wiki.listProposals().find(p => p.id === edited.proposal_id)!.new_content).owner,
    (await approve(edited.proposal_id)).proposal.status], ['router', 'applied']);

  const shared = 'global/guide.md';
  const sharedId = 'global/guide';
  const notes = '\n\n## My Notes\nKeep the notes\n';
  await approve((await submit(shared, '---\nowner: team\nscope: shared\n---\n# Shared' + notes)).proposal_id);
  const digest = (await wiki.readPage(vault.id, sharedId)).content_sha256;
  for (const blank of ['', '""', "''", 'null', '~', '# todo', '|-']) {
    const refused = await call(shared, `---\nowner: ${blank}\n---\n# Edited` + notes, digest);
    assert.equal(refused.isError, true, blank);
    assert.match(refused.content[0]!.text, /owner.*清空|清空.*owner/);
  }
  assert.match((await call(shared, '# Removed notes', digest)).content[0]!.text, /人类锁定区块/);
  assert.match((await call(shared, '# -----BEGIN PRIVATE KEY-----' + notes, digest)).content[0]!.text, /私钥/);
  assert.match((await call(shared, '# Stale' + notes, 'invalid')).content[0]!.text, /stale_snapshot/);

  const legacy = await submit(shared, '# Revised' + notes, digest);
  const stored = wiki.listProposals().find(p => p.id === legacy.proposal_id)!;
  assert.deepEqual([parseWikiMarkdown(shared, stored.new_content).owner, parseWikiMarkdown(shared, stored.new_content).scope], ['team', 'shared']);
  f.force('UPDATE wiki_proposal SET new_content = ? WHERE id = ?', '# Older proposal' + notes, legacy.proposal_id);
  const applied = await approve(legacy.proposal_id);
  assert.deepEqual([parseWikiMarkdown(shared, applied.proposal.new_content).owner, parseWikiMarkdown(shared, applied.proposal.new_content).scope], ['team', 'shared']);

  const newDigest = (await wiki.readPage(vault.id, sharedId)).content_sha256;
  const legacyClear = await submit(shared, '# Revised again' + notes, newDigest);
  f.force('UPDATE wiki_proposal SET new_content = ? WHERE id = ?', '---\nscope: null\n---\n# Clear' + notes, legacyClear.proposal_id);
  await assert.rejects(approve(legacyClear.proposal_id), /scope.*清空|清空.*scope/);
  assert.equal((await wiki.readPage(vault.id, sharedId)).scope, 'shared');

  const inferred = await submit('global/scoped.md', `---\nprojects: [${f.projectId}, "*"]\n---\n# Shared scope`);
  assert.deepEqual(inferred.warnings?.map(w => w.missing_fields), [['owner']]);
  const approved = await approve(inferred.proposal_id);
  assert.deepEqual(approved.proposal.warnings?.map(w => w.missing_fields), [['owner']]);
  assert.equal((await wiki.readPage(vault.id, 'global/scoped')).scope, f.projectId + ', *');
  await wiki.updateVault(vault.id, { defaultWritePolicy: 'auto_commit' }, USER);
  const committed = await submit('global/missing.md', '# Missing both');
  assert.equal(committed.mode, 'committed');
  assert.deepEqual(committed.warnings?.map(w => w.missing_fields), [['owner', 'scope']]);
});

test('Wiki MCP reads and preserves Git frontmatter through partial upserts and deprecation', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  await wiki.grantProject(vault.id, { project_id: f.projectId, path_prefixes: ['global/'], can_propose: true }, USER);
  await wiki.updateVault(vault.id, { defaultWritePolicy: 'auto_commit' }, USER);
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
    'search_phrases: [alerts, incidents, oncall, rollback]', 'review_after: 2031-06-30',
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
    id: 'guide-v2', projects: [f.projectId], machines: ['host-a'], search_phrases: ['alerts', 'incidents', 'oncall', 'rollback'],
    review_after: '2031-06-30', superseded_by: 'next-guide', migrated_from: 'old-guide@2',
    sources: ['handbook'], raw_frontmatter: header,
  });
  // The phrases reach the index, not only the answer: a search for the fourth one finds the page.
  const found = await result('search_wiki', { query: 'rollback' });
  assert.equal((found.items as { page_id: string }[])[0]?.page_id, 'guide-v2', '第四个检索短语也进了索引');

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
  assert.equal(wiki.lintVault(vault.id, ['global/shared']).mode, 'incremental');
  assert.equal(wiki.lintVault(vault.id, []).mode, 'full');
});
