// Protects the project's effective-access view against cross-project disclosure, stale Wiki indexes and raw Git errors.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createNodes } from '../service/nodes.ts';
import type { ProjectKnowledgeAccess } from '../shared/collaboration.ts';
import { wikiCitation } from '../shared/wiki.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, holdMachine, NODES_TUNED, testMachine, USER } from './helpers.ts';

function put(dir: string, path: string, content: string) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Wiki test', '-c', 'user.email=test@example.org', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

test('project collaboration counts authorized pages at the grant commit and lists only applicable skills, machines and leads', async t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const other = ledger.createProject({ name: 'Other' }, USER);
  for (const id of ['own-machine', 'other-machine']) holdMachine(ledger, testMachine(id));
  ledger.setProjectMachines(projectId, [ledger.getMachine('own-machine')!.uid], USER);
  const hub = createNodes({ ...NODES_TUNED, ledger, log: () => {} });
  const app = await consoleApp(t, { f, nodes: {
    ...hub, connected: id => id === 'own-machine',
    reportedSkills: id => ({ digest: id, synced: ['allowed'],
      skipped: [{ slug: 'global-skill', reason: '本地同名目录已保留' }],
      local_skills: [{ slug: id, name: id + ' skill', description: 'local' }] }),
  } });
  const vault = await ledger.wiki.ensureDefaultVault();
  const repo = vault.repo_path;
  const ownRoom = 'projects/' + projectId + '/';
  const otherRoom = 'projects/' + other + '/';
  const resident = '---\nid: resident\ntitle: Old resident\nsummary: Project instructions\nloading: resident\n---\nBody only';
  put(repo, ownRoom + 'old.md', resident);
  put(repo, otherRoom + 'private.md', resident.replace('resident\ntitle: Old resident', 'private\ntitle: Hidden other room'));
  put(repo, 'global/restricted.md', '---\ntitle: Hidden audience\nprojects: ["' + other + '"]\nloading: resident\n---\nPrivate');
  put(repo, 'global/retired.md', '---\nstatus: deprecated\nloading: resident\n---\nRetired doc');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'old');
  const pin = git(repo, 'rev-parse', 'HEAD');
  renameSync(join(repo, ownRoom, 'old.md'), join(repo, ownRoom, 'new.md'));
  put(repo, ownRoom + 'new.md', resident.replace('Old resident', 'Newer resident'));
  put(repo, 'global/new.md', '# New since pin');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'new');
  await ledger.wiki.syncVault(vault.id, USER);
  await ledger.wiki.grantProject(vault.id, { project_id: projectId, pinned_commit: pin, path_prefixes: [], write_path_prefixes: [] }, USER);
  f.force('UPDATE wiki_vault SET sync_error = ?, push_error = ? WHERE id = ?', 'private-git-error', 'private-push-error', vault.id);
  ledger.createLead(projectId, { name: 'Active', charter: 'Work', wiki_prefixes: ['global/'] }, USER);
  const dormant = ledger.createLead(projectId, { name: 'Dormant', charter: 'Wait', wiki_prefixes: [ownRoom] }, USER);
  f.force("UPDATE project_lead SET state = 'dormant' WHERE id = ?", dormant.id);
  ledger.createLead(other, { name: 'Hidden lead', charter: 'Other', wiki_prefixes: [otherRoom] }, USER);
  for (const slug of ['global-skill', 'allowed', 'wrong-project', 'wrong-machine', 'disabled']) {
    put(f.dir, 'skills/' + slug + '/SKILL.md', '---\nname: ' + slug + '\ndescription: skill summary\n---\nPrivate skill body');
  }
  for (const [slug, project_ids, machine_ids, enabled] of [
    ['allowed', [projectId, other], ['own-machine', 'other-machine'], true],
    ['wrong-project', [other], null, true], ['wrong-machine', null, ['other-machine'], true], ['disabled', null, null, false],
  ] as const) {
    ledger.putSkillBinding(slug, { enabled, project_ids, machine_ids, loading: 'resident' }, USER);
  }
  // The view reads the last completed source sync. The transport is exercised in skill-sources.test.
  put(f.dir, 'skills/from-git/SKILL.md', '---\nname: From Git\ndescription: Publication\n---\nSteps');
  const { source } = await ledger.skillSources.createSource({ name: 'Source', remote_url: repo, auto_sync: false }, USER);
  f.force('UPDATE skill_source SET synced_slugs_json = ? WHERE id = ?', '["from-git"]', source.id);
  const response = await app.get('/api/projects/' + projectId + '/collaboration');
  assert.equal(response.status, 200);
  const body = await response.json() as ProjectKnowledgeAccess;
  const [view] = body.wiki_vaults;
  assert.ok(view);
  assert.deepEqual([view.effective_commit, view.grant.pinned_commit, view.page_count, view.on_demand], [pin, pin, 3, 2]);
  assert.deepEqual(view.resident, [{ page_id: 'resident', path: ownRoom + 'old.md', title: 'Old resident',
    summary: 'Project instructions', cite: wikiCitation(vault.id, 'resident', pin),
    // A resident page carries the same facts an on-demand one does, plus the byte count the brief's
    // budget is spent on. `Body only` is the page's whole body at the pinned commit.
    loading: 'resident', status: 'active', review_after: null, bytes: 9, machines: null }]);
  // Every on-demand page the project may read is listed, with where it sits and which machines its
  // frontmatter names; none of it is another project's room.
  assert.deepEqual(view.deprecated_pages.map(page => page.path), ['global/retired.md']);
  assert.equal(view.on_demand_pages.length, view.on_demand);
  assert.deepEqual(view.on_demand_pages.map(page => page.path).sort(), ['SCHEMA.md', 'index.md']);
  for (const page of view.on_demand_pages) {
    assert.equal(page.cite, wikiCitation(vault.id, page.page_id, pin));
    assert.equal(page.machines, null);
  }
  assert.deepEqual(view.effective_path_prefixes, []);
  assert.equal(view.all_shared_paths, true);
  // The grant is a read grant (`write_path_prefixes: []`); the project's own room is still the one
  // place it may commit to, and that write right never widens what it may read.
  assert.deepEqual([view.grant.write_path_prefixes, view.own_room_writable], [[], true]);
  assert.ok(view.write_path_prefixes.includes(ownRoom), '自有房间始终可写');
  assert.equal(view.sync_error, true);
  assert.equal(view.push_error, true);
  assert.deepEqual(body.lead_wiki_prefixes.map(l => [l.name, l.state, l.wiki_prefixes]),
    [['Active', 'active', ['global/']], ['Dormant', 'dormant', [ownRoom]]]);
  // A prefix that names a directory, not one page, resolves to nothing: the raw string stays.
  assert.deepEqual(body.lead_wiki_prefixes.map(l => l.pages), [
    [{ prefix: 'global/', path: 'global/', page_id: null, title: null, cite: null }],
    [{ prefix: ownRoom, path: ownRoom, page_id: null, title: null, cite: null }],
  ]);
  assert.deepEqual(body.machines, [{ id: 'own-machine', host: 'own-machine' }]);
  assert.deepEqual(body.skills.map(s => [s.slug, s.scope, s.loading, s.source, s.machine_ids]), [
    ['from-git', 'global', 'on_demand', 'managed', null],
    ['global-skill', 'global', 'on_demand', 'directory', null],
    ['allowed', 'project', 'resident', 'directory', ['own-machine']],
  ]);
  const allowed = body.skills.find(skill => skill.slug === 'allowed')!;
  assert.equal(allowed.rel_path, 'skills/allowed/SKILL.md');
  assert.ok(allowed.bytes > 0);
  // The machine reports the mirror slug as synced for one skill and as skipped for another: both
  // are said, and neither carries the machine's source text or a host path.
  assert.deepEqual(allowed.native_sync,
    [{ machine_id: 'own-machine', host: 'own-machine', state: 'round', reason: null }]);
  assert.deepEqual(body.skills.find(skill => skill.slug === 'global-skill')!.native_sync,
    [{ machine_id: 'own-machine', host: 'own-machine', state: 'unknown', reason: '本地同名目录已保留' }]);
  assert.deepEqual(body.skills.find(skill => skill.slug === 'from-git')!.native_sync,
    [{ machine_id: 'own-machine', host: 'own-machine', state: 'unknown', reason: null }]);
  assert.deepEqual(body.local_skills, [{ machine_id: 'own-machine', host: 'own-machine', connected: true, skills: [
    { slug: 'own-machine', name: 'own-machine skill', description: 'local', conflicts_managed: false },
  ] }]);
  const serialized = JSON.stringify(body);
  for (const excluded of [other, 'Hidden other room', 'Hidden audience', 'Hidden lead', 'wrong-project', 'wrong-machine',
    'disabled', 'other-machine', 'private-git-error', 'private-push-error', 'Private skill body', 'Newer resident', 'Body only']) {
    assert.equal(serialized.includes(excluded), false, excluded);
  }
});

test('a foreign-only prefix, unavailable pin or revoked grant never widens the project view', async t => {
  const app = await consoleApp(t);
  const { ledger, projectId } = app.f;
  const { wiki } = ledger;
  const vault = await wiki.ensureDefaultVault();
  await wiki.updateVault(vault.id, { default_access: 'granted_only' }, USER);
  const other = ledger.createProject({ name: 'Private project' }, USER);
  const foreign = 'projects/' + other + '/private.md';
  const grant = (prefixes: string[]) => wiki.grantProject(vault.id, { project_id: projectId, path_prefixes: prefixes, write_path_prefixes: prefixes }, USER);
  const get = async () => {
    const res = await app.get('/api/projects/' + projectId + '/collaboration');
    assert.equal(res.status, 200);
    return (await res.json() as ProjectKnowledgeAccess).wiki_vaults;
  };
  await grant([foreign]);
  const [empty] = await get();
  assert.ok(empty);
  // The foreign prefix buys nothing: the only path left is the project's own room, which it owns
  // outright (schema v66 retired the write rules that used to have to name it).
  assert.deepEqual([empty.all_shared_paths, empty.effective_path_prefixes, empty.page_count],
    [false, ['projects/' + projectId + '/'], 0]);
  assert.equal(JSON.stringify(empty).includes(foreign), false);
  await grant(['global/team/', foreign]);
  const [restricted] = await get();
  assert.deepEqual(restricted?.effective_path_prefixes, ['global/team/', 'projects/' + projectId + '/']);
  assert.ok(restricted?.write_path_prefixes.includes('global/team/'), '授权前缀是可写前缀');
  assert.equal(JSON.stringify(restricted).includes(foreign), false, '跨项目房间既不进读范围也不进写权限');
  app.f.force('UPDATE wiki_grant SET pinned_commit = ? WHERE vault_id = ?', 'a'.repeat(40), vault.id);
  const [missing] = await get();
  assert.deepEqual([missing?.page_count, missing?.resident, missing?.on_demand, missing?.on_demand_pages], [null, [], null, []]);
  const reading = wiki.projectVaultAccess(projectId);
  await wiki.revokeProject(vault.id, projectId, USER);
  assert.deepEqual(await reading, []);
});

test('a pin containing duplicate page IDs yields no ambiguous citations, from Git or its persisted index', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const repo = vault.repo_path;
  for (const file of ['first.md', 'second.md']) {
    put(repo, 'global/' + file, '---\nid: duplicate\nloading: resident\n---\n# ' + file);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'two pages accidentally share an id');
  const pin = git(repo, 'rev-parse', 'HEAD');
  await wiki.grantProject(vault.id, { project_id: f.projectId, pinned_commit: pin }, USER);
  const error = /页面编号重复/;
  await assert.rejects(wiki.pagesAtCommit(vault.id, repo, pin), error);
  // An index saved before the ambiguity was detected must follow the same rule.
  const parent = git(repo, 'rev-parse', 'HEAD^');
  await wiki.pagesAtCommit(vault.id, repo, parent);
  const file = join(f.dir, 'wiki-pinned', vault.id + '-' + parent + '.json');
  const index = JSON.parse(readFileSync(file, 'utf8'));
  index.pages.push({ ...index.pages[0], path: 'another.md' });
  writeFileSync(file, JSON.stringify(index));
  await assert.rejects(f.open().wiki.pagesAtCommit(vault.id, repo, parent), error);
  const [view] = await wiki.projectVaultAccess(f.projectId);
  assert.deepEqual([view?.page_count, view?.on_demand, view?.resident], [null, null, []]);
});
