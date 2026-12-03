// Protects independent edits, governance, local initialization and non-destructive remote binding.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { until } from './cli-helpers.ts';
import { fixture, USER } from './helpers.ts';
import { callLibrary, createLibrary } from '../service/library.ts';
import { type WikiVault, type WikiPage, type WikiProposal, parseWikiMarkdown } from '../shared/wiki.ts';

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Wiki test', '-c', 'user.email=wiki@example.org', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();

test('default vault and portable page metadata preserve project isolation', (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = wiki.ensureDefaultVault();
  assert.equal(wiki.ensureDefaultVault().id, vault.id);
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

test('sync upgrades a legacy v60 trimmed digest without expiring a pending page edit', t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = wiki.ensureDefaultVault();
  const current = wiki.readPage(v.id, 'index');
  const oldDigest = createHash('sha256').update(readFileSync(join(v.repo_path, 'index.md'), 'utf8').trimEnd()).digest('hex');
  f.force('UPDATE wiki_page SET content_sha256 = ? WHERE vault_id = ? AND path = ?', oldDigest, v.id, 'index.md');
  const pending = wiki.proposeUpdate({ vault_id: v.id, path: 'index.md', new_content: '# New index', proposed_by: 'owner',
    source: 'console', base_content_sha256: oldDigest }, USER);
  wiki.syncVault(v.id, USER);
  assert.equal(wiki.readPage(v.id, 'index').mutation_version, current.mutation_version);
  assert.equal(wiki.decideProposal(pending.id, { action: 'approve' }, USER).proposal.status, 'applied');
});

test('queued commits compare only the target page and enforce locks before CAS', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = wiki.ensureDefaultVault();
  wiki.updateVault(vault.id, { defaultWritePolicy: 'auto_commit', writeRules: [{ prefix: 'global/', policy: 'propose' }, { prefix: 'global/open/', policy: 'auto_commit' }] }, USER);
  const submit = (path: string, new_content: string, base_commit = vault.published_commit!, base_mutation_version = 0) =>
    wiki.submitUpdate({ vault_id: vault.id, path, new_content, base_commit, base_mutation_version, proposed_by: 'test-actor', source: 'console' }, USER);
  const [a,b] = await Promise.all([submit('a.md', '# A\n\n## My Notes\nnever alter'), submit('b.md', '# B')]);
  const blind = await wiki.submitUpdate({ vault_id: vault.id, path: 'b.md', new_content: '# blind overwrite', proposed_by: 'legacy', source: 'console' }, USER);
  assert.equal(blind.status, 'pending');
  assert.equal(wiki.readPage(vault.id, 'b').title, 'B');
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
  const v = wiki.ensureDefaultVault();
  const prefix = 'domains/';
  const own = 'projects/' + f.projectId + '/';
  wiki.grantProject(v.id, { project_id: f.projectId, path_prefixes: [prefix], can_propose: true }, USER);
  const submit = (name: string) => wiki.submitUpdate({ vault_id: v.id, project_id: f.projectId, path: prefix + name + '.md',
    proposed_by: 'test', source: 'worker', new_content: '# ' + name, base_commit: v.published_commit, base_mutation_version: 0 }, USER);
  const [a,b,c] = await Promise.all(['a','b','c'].map(submit));
  for (const p of [a!,b!]) assert.equal((await wiki.reviewProposal(p.id, { action: 'approve' }, USER)).proposal.status, 'applied');
  wiki.revokeProject(v.id, f.projectId, USER);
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
  const page = await (await app.get('/api/wiki/vaults/' + vault.id + '/page?page_id=global%2Ffacts')).json() as WikiPage;
  assert.match(page.content_sha256, /^[0-9a-f]{64}$/);
  const stale = await app.post('/api/wiki/proposals', { ...body, new_content: '# Drift', base_content_sha256: 'wrong' });
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /stale_snapshot/);
  const url = '/api/wiki/vaults/' + vault.id + '/revert';
  assert.equal((await app.post(url, { commit: first.applied_commit }, {})).status, 401);
  assert.equal((await app.post(url, { commit: first.applied_commit })).status, 200);
  assert.equal(existsSync(join(vault.repo_path, 'global/facts.md')), false);
});

test('failed background push preserves an applied proposal and records push_error', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = wiki.ensureDefaultVault();
  const remote = join(f.dir, 'empty.git');
  mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  wiki.updateVault(v.id, { remote_url: pathToFileURL(remote).href, auto_push: true, defaultWritePolicy: 'auto_commit' }, USER);
  git(remote, 'config', 'receive.denyNonFastForwards', 'true');
  // Delete the remote branch's update permission with its native receive configuration.
  git(remote, 'config', 'receive.hideRefs', 'refs/heads/main');
  const applied = await wiki.submitUpdate({ vault_id: v.id, path: 'p.md', new_content: '# data', proposed_by: 'owner', source: 'console' }, USER);
  assert.equal(applied.status, 'applied');
  await until('等待远端拒绝推送后记账', () => wiki.getVault(v.id).push_error !== null);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), v.published_commit);
  assert.equal(wiki.getVault(v.id).published_commit, applied.applied_commit);
});

test('binding an empty remote pushes main, fast-forwards a descendant, and rejects divergent histories', (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const v = wiki.ensureDefaultVault();
  const remote = join(f.dir, 'bare.git');
  mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  const remote_url = pathToFileURL(remote).href;
  wiki.updateVault(v.id, { remote_url }, USER);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), v.published_commit);
  const peer = join(f.dir, 'peer');
  git(f.dir, 'clone', remote, peer);
  writeFileSync(join(peer, 'peer.md'), '# peer');
  git(peer, 'add', 'peer.md'); git(peer, 'commit', '-m', 'peer'); git(peer, 'push');
  wiki.updateVault(v.id, { remote_url }, USER);
  assert.equal(wiki.readPage(v.id, 'peer').title, 'peer');
  writeFileSync(join(v.repo_path, 'local.md'), '# local');
  git(v.repo_path, 'add', 'local.md'); git(v.repo_path, 'commit', '-m', 'local');
  const remoteBefore = git(remote, 'rev-parse', 'refs/heads/main');
  wiki.updateVault(v.id, { remote_url, auto_push: false }, USER);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), remoteBefore);
  writeFileSync(join(peer, 'peer.md'), '# changed');
  git(peer, 'commit', '-am', 'peer changed'); git(peer, 'push');
  const before = git(v.repo_path, 'rev-parse', 'HEAD');
  assert.throws(() => wiki.updateVault(v.id, { remote_url }, USER), /分叉/);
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
  const { vault } = wiki.createVault({ name: '共同知识', repo_path: repo, default_access: 'all_projects',
    defaultWritePolicy: 'auto_commit', default_path_prefixes: ['global/', 'projects/{project_slug}/'], autoSync: true }, USER);
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  const tools = createLibrary(f.ledger);
  const caller = { ctx: USER, projectId: f.projectId, source: 'router', proposedBy: 'router' };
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
  assert.equal(wiki.readPage(vault.id, `projects/${f.projectId}/note`, { projectId: f.projectId }).title, '便签');

  const read = await callLibrary(tools, 'read_wiki', { cite }, caller, ['read']);
  assert.match(text(read), /便签/);

  // Another project reads neither that room nor its page, and cannot write into it — while its
  // own room stays open to it.
  const stranger = { ...caller, projectId: other };
  assert.equal((await callLibrary(tools, 'read_wiki', { cite }, stranger, ['read'])).isError, true);
  assert.equal((await callLibrary(tools, 'write_wiki',
    { path: `projects/${f.projectId}/x.md`, content: '# x\n', rationale: 'r' }, stranger, ['read', 'write'])).isError, true);
  const own = await callLibrary(tools, 'write_wiki', {
    path: `projects/${other}/y.md`,
    content: `---\nid: projects/${other}/y\ntitle: Y\n---\n\n# Y\n`,
    rationale: 'r',
  }, stranger, ['read', 'write']);
  assert.notEqual(own.isError, true, text(own));
  // The index does not leak it either: a search is scoped by the same grant.
  const search = await callLibrary(tools, 'search_wiki', { query: '便签' }, stranger, ['read']);
  assert.doesNotMatch(text(search), new RegExp(`projects/${f.projectId}/note`));
});
