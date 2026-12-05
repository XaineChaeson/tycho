// Guards frozen wiki inputs against grant leakage, drifting revisions and UTF-8 budget overruns.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { callLibrary, createLibrary } from '../service/library.ts';
import { fitWikiForRound, routerWiki } from '../service/wiki-brief.ts';
import { routerWikiCitations, routerWikiMaterial } from '../service/router-material.ts';
import { wikiCitation } from '../shared/wiki.ts';
import { fixture, USER } from './helpers.ts';

const limits = { entryBytes: 4096, briefBytes: 32768, snapshotBytes: 16384 };

function setup(t: TestContext) {
  const { dir, projectId, ledger } = fixture(t);
  const { wiki } = ledger;
  const repo = join(dir, 'research');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'test@example.test');
  function page(path: string, body: string, fields: string[] = []) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), ['---', 'title: ' + path, 'summary: 运行时查阅', 'status: active', ...fields, '---', body, ''].join('\n'));
  }
  function commit() {
    git('add', '.');
    git('commit', '-m', 'fixtures');
    return git('rev-parse', 'HEAD');
  }
  async function publish(prefixes: string[] = []) {
    const sha = commit();
    const { vault } = await wiki.createVault({ name: '研究知识', repo_path: repo }, USER);
    await wiki.grantProject(vault.id, { project_id: projectId, pinned_commit: sha, path_prefixes: prefixes }, USER);
    return { vault, sha };
  }
  const scope = { projectId, machineId: 'office', today: '2026-01-10' };
  return { ledger, wiki, projectId, page, commit, publish, scope };
}

test('router uses frozen pages, intersects both prefix grants and filters projects, machine and review day', async (t) => {
  const { wiki, projectId, page, commit, publish, scope } = setup(t);
  page('global/z.md', 'GLOBAL_BODY', ['loading: resident', 'projects: ["*"]']);
  page('domains/a.md', 'PROJECT_BODY', ['loading: resident', 'projects: [' + projectId + ']']);
  page('domains/late.md', 'LATE_BODY', ['review_after: 2026-01-09', 'machines: [office]']);
  page('domains/today.md', 'TODAY_BODY', ['review_after: 2026-01-10']);
  page('domains/retired.md', 'RETIRED', ['status: deprecated']);
  page('domains/other.md', 'OTHER_PROJECT', ['projects: [another]']);
  page('domains/node.md', 'OTHER_MACHINE', ['machines: [laptop]']);
  page('excluded-by-vault/file.md', 'DENIED_VAULT');
  page('excluded-by-lead/file.md', 'LEAD_PAGE');
  const { vault, sha } = await publish(['global/', 'domains/', 'excluded-by-lead/']);
  page('domains/a.md', 'NEW_HEAD', ['loading: resident']);
  page('domains/new.md', 'NEW_PAGE');
  commit();
  await wiki.syncVault(vault.id, USER);
  const got = await routerWiki(wiki, { ...scope, pathPrefixes: ['global/', 'domains/', 'excluded-by-vault/'] }, limits);
  assert.deepEqual(got.pins, [{ vault_id: vault.id, effective_commit: sha }]);
  assert.ok(got.sections.includes('GLOBAL_BODY') && got.sections.indexOf('GLOBAL_BODY') < got.sections.indexOf('PROJECT_BODY'));
  assert.match(got.sections, /late\.md[^\n]*待复核/);
  assert.doesNotMatch(got.sections, /today\.md[^\n]*待复核/);
  // The vault's grant decides what may be read: a page outside it never appears.
  assert.doesNotMatch(got.sections, /DENIED_VAULT|RETIRED|domains\/(retired|other|node|new)\.|NEW_HEAD|LATE_BODY|TODAY_BODY/);
  // A lead's own prefixes order the reading, they do not decide it (P0-2): the page outside
  // the lead's list is still shown, and the ones it named come first.
  assert.match(got.sections, /excluded-by-lead\/file\.md/);
  assert.ok(got.sections.indexOf('domains/today.md') < got.sections.indexOf('excluded-by-lead/file.md'));
  assert.match(got.sections, new RegExp(sha));
  assert.deepEqual(got.files, []);
});

test('a host round keeps machine-scoped pages and says which machine each is for (P0-4)', async (t) => {
  const { wiki, projectId, page, publish, scope } = setup(t);
  page('domains/host.md', 'HOST_BODY', ['machines: [' + 'gpu-01' + ']']);
  page('domains/office.md', 'OFFICE_BODY', ['machines: [office]']);
  page('domains/any.md', 'ANY_BODY');
  await publish(['domains/']);

  // The host's own Router and Leads have no machine: they see every page, annotated.
  const host = await routerWiki(wiki, { projectId, today: scope.today }, limits);
  assert.match(host.sections, /gpu-01/);
  assert.match(host.sections, /\[仅限机器: gpu-01\]/);
  assert.match(host.sections, /domains\/any\.md/);
  assert.ok(!/\[仅限机器[^\]]*\]\s*\n[^\n]*domains\/any/.test(host.sections), '没有机器约束的页面不加标注');

  // A round on one machine sees only what that machine may run, with no annotation.
  const onOffice = await routerWiki(wiki, scope, limits);
  assert.match(onOffice.sections, /domains\/office\.md/);
  assert.doesNotMatch(onOffice.sections, /domains\/host\.md|gpu-01|HOST_BODY/);
  assert.doesNotMatch(onOffice.sections, /\[仅限机器/);
});

test('fallback materializes only project-specific on-demand pages and observes entry and snapshot byte limits', async (t) => {
  const { wiki, projectId, page, publish, scope } = setup(t);
  page('global/ref.md', 'SHARED_BODY', ['projects: ["*"]']);
  page('scope/multi.md', 'MULTI_BODY', ['projects: [' + projectId + ', another]']);
  page('projects/' + projectId + '/a.md', '专'.repeat(600));
  page('scope/only.md', '项'.repeat(600), ['projects: [' + projectId + ']']);
  await publish();
  const budget = { ...limits, entryBytes: 120, snapshotBytes: 211 };
  const got = await fitWikiForRound(wiki, scope, budget, false);
  assert.equal(got.files.length, 2);
  assert.ok(got.files.every((file) => Buffer.byteLength(file.text) <= budget.entryBytes && file.text.includes('截断') && !file.text.includes('\uFFFD')));
  assert.ok(got.files.reduce((total, file) => total + Buffer.byteLength(file.text), 0) <= budget.snapshotBytes);
  assert.match(got.sections, /^> .*预算/);
  assert.doesNotMatch(JSON.stringify(got.files), /SHARED_BODY|MULTI_BODY/);
  for (const file of got.files) assert.ok(got.sections.includes(file.path));
  const none = await fitWikiForRound(wiki, scope, { ...budget, snapshotBytes: 0 }, false);
  assert.deepEqual(none.files, []);
  const mcp = await fitWikiForRound(wiki, scope, budget, true);
  assert.deepEqual(mcp.files, []);
  assert.doesNotMatch(mcp.sections, /专专|项项/);
});

test('per-page byte truncation precedes largest-resident demotion; directory overflow folds without leaking hidden pages', async (t) => {
  const { wiki, page, publish, scope } = setup(t);
  page('a/small.md', 'SMALL_BODY', ['loading: resident']);
  page('b/large.md', 'BIG_BODY' + '長'.repeat(800), ['loading: resident']);
  page('b/ref.md', 'ON_DEMAND');
  await publish();
  const truncated = await routerWiki(wiki, scope, { ...limits, entryBytes: 500 });
  assert.match(truncated.sections, /^> .*预算/);
  assert.match(truncated.sections, /BIG_BODY/);
  assert.match(truncated.sections, /截断/);
  assert.doesNotMatch(truncated.sections, /\uFFFD/);
  const demoted = await routerWiki(wiki, scope, { ...limits, entryBytes: 500, briefBytes: 490 });
  assert.match(demoted.sections, /^> .*预算/);
  assert.match(demoted.sections, /SMALL_BODY/);
  assert.match(demoted.sections, /b\/large/);
  assert.doesNotMatch(demoted.sections, /BIG_BODY/);
  assert.ok(Buffer.byteLength(demoted.sections) <= 490);
  assert.equal((await routerWiki(wiki, scope, { ...limits, briefBytes: 0 })).sections, '');
});

test('a large on-demand catalog folds by vault and first directory, retaining overdue page counts', async (t) => {
  const { wiki, page, publish, scope } = setup(t);
  for (let i = 0; i < 30; i++) page('recipes/topic-' + i + '.md', 'BODY', ['review_after: 2025-01-01']);
  page('private/hidden.md', 'HIDDEN', ['machines: [other]']);
  await publish();
  const result = await routerWiki(wiki, scope, { ...limits, briefBytes: 450 });
  assert.match(result.sections, /研究知识.*recipes\/.*30 页.*30 页待复核/);
  assert.doesNotMatch(result.sections, /topic-\d|private|HIDDEN/);
  assert.ok(Buffer.byteLength(result.sections) <= 450);
});

test('a full snapshot stops reading fallback blobs and a revoked grant cannot appear in the result', async (t) => {
  const { wiki, page, projectId, publish, scope } = setup(t);
  for (const name of ['a', 'b', 'c']) page('projects/' + projectId + '/' + name + '.md', 'DATA'.repeat(500));
  const { vault } = await publish();
  let reads = 0;
  const observed = {
    ...wiki,
    async readPageForSession(...args: Parameters<typeof wiki.readPageForSession>) {
      reads++;
      return wiki.readPageForSession(...args);
    },
  };
  const result = await fitWikiForRound(observed, scope, { ...limits, snapshotBytes: 200 }, false);
  assert.equal(reads, 1);
  assert.equal(result.files.length, 1);
  const revoked = await routerWiki({
    ...wiki,
    async pagesAtCommit(...args: Parameters<typeof wiki.pagesAtCommit>) {
      const refs = await wiki.pagesAtCommit(...args);
      await wiki.revokeProject(vault.id, projectId, USER);
      return refs;
    },
  }, scope, limits);
  assert.deepEqual(revoked, { sections: '', files: [], pins: [] });
});

// The rotation check runs before every message (session-host §3): "does the context still hold
// the pages it was handed?" used to be answered by reading the whole Wiki's text on every wake-up.
// This guards the two halves of the fix: the cheap question is answered from the page index alone,
// and it agrees exactly with the material a real turn is handed — a cheap answer that disagreed
// would rotate contexts for no reason.
test('the resident citation set is answered from the page index alone and agrees with the full material', async (t) => {
  const { wiki, projectId, page, publish } = setup(t);
  page('global/r.md', 'RESIDENT_BODY', ['loading: resident', 'projects: ["*"]']);
  page('domains/d.md', 'ON_DEMAND_BODY');
  // A shared path, but the page names another project: this project's readers leave it out —
  // the cheap citation set and the full material alike (a context handed it would be a context
  // keeping another project's page).
  page('domains/theirs.md', 'OTHER_PROJECT_BODY', ['loading: resident', 'projects: [another]']);
  await publish();

  const citations = routerWikiCitations(wiki, projectId, {});
  const material = routerWikiMaterial(wiki, projectId, {});
  assert.equal(citations.length, 1);
  assert.deepEqual(citations, material.resident);
  assert.match(material.residentText, /RESIDENT_BODY/);
  assert.doesNotMatch(material.residentText, /ON_DEMAND_BODY/);
  assert.doesNotMatch(material.residentText, /OTHER_PROJECT_BODY/);
  assert.match(material.catalog, /domains\/d\.md/);
  assert.doesNotMatch(material.catalog, /domains\/theirs\.md/);
  assert.doesNotMatch(material.catalog, /RESIDENT_BODY/);

  // Both a whole-vault page list and a page-body read are what the cheap question must not touch:
  // an index that cannot answer either still answers it, identically.
  const forbidden = () => { throw new Error('the rotation check read the Wiki instead of its page index'); };
  const indexOnly = {
    projectVaultGrants: (id: string) => wiki.projectVaultGrants(id),
    listPageRefs: (id: string, options?: Parameters<typeof wiki.listPageRefs>[1]) => wiki.listPageRefs(id, options),
    listResidentBodies: forbidden,
    listPages: forbidden,
  };
  assert.deepEqual(routerWikiCitations(indexOnly, projectId, {}), citations);

  // The full material reads bodies for the vaults that hold resident pages — once each, and never
  // for a vault that has none to hand over.
  const asked: string[] = [];
  const counting = {
    projectVaultGrants: (id: string) => wiki.projectVaultGrants(id),
    listPageRefs: (id: string, options?: Parameters<typeof wiki.listPageRefs>[1]) => wiki.listPageRefs(id, options),
    listResidentBodies: (id: string) => { asked.push(id); return wiki.listResidentBodies(id); },
    listPages: forbidden,
  };
  assert.deepEqual(routerWikiMaterial(counting, projectId, {}), material);
  assert.deepEqual(asked, [wiki.projectVaultGrants(projectId)[0]!.id]);
});

test('catalog citations use Git commit_sha (readable by read_wiki) while routerWikiCitations tracks content_sha256', async (t) => {
  const { ledger, wiki, projectId, page, commit, publish } = setup(t);
  page('global/resident.md', 'RESIDENT_V1', ['loading: resident', 'projects: ["*"]']);
  page('domains/guide.md', 'GUIDE_EXACT_BODY');
  const { vault } = await publish();

  const before = routerWikiCitations(wiki, projectId, {});
  const material = routerWikiMaterial(wiki, projectId, {});
  const ref = wiki.listPageRefs(vault.id).find((item) => item.path === 'domains/guide.md')!;
  assert.notEqual(ref.commit_sha.slice(0, 8), ref.content_sha256.slice(0, 8), 'commit and content digest prefixes must differ');

  // 1. Feed the exact citation printed inside `[tycho Wiki] 目录` straight into `read_wiki`.
  const catalogCiteMatch = material.catalog.match(/（(wiki:[^）]+)）/);
  assert.ok(catalogCiteMatch, 'catalog line must contain a wiki citation');
  const catalogCite = catalogCiteMatch[1]!;
  assert.equal(catalogCite, wikiCitation(vault.id, ref.page_id, ref.commit_sha));

  const tools = createLibrary(ledger);
  const caller = { ctx: USER, projectId, source: 'router', proposedBy: 'router', readScope: 'vault' as const };
  const readRes = await callLibrary(tools, 'read_wiki', { cite: catalogCite }, caller, ['read']);
  assert.equal(readRes.isError, undefined, `read_wiki must resolve catalog cite ${catalogCite}: ${readRes.content[0]?.text}`);
  const parsed = JSON.parse(readRes.content[0]!.text) as { body: string; commit: string };
  assert.match(parsed.body, /GUIDE_EXACT_BODY/);
  assert.equal(parsed.commit, ref.commit_sha);

  // Resident header label also uses the real commit_sha citation.
  const residentRef = wiki.listPageRefs(vault.id).find((item) => item.path === 'global/resident.md')!;
  const residentCite = wikiCitation(vault.id, residentRef.page_id, residentRef.commit_sha);
  assert.ok(material.residentText.includes(residentCite));

  // Passing content_sha256 as the @commit suffix would fail read_wiki (guards against regression).
  const bogusCite = wikiCitation(vault.id, ref.page_id, ref.content_sha256);
  const bogusRes = await callLibrary(tools, 'read_wiki', { cite: bogusCite }, caller, ['read']);
  assert.equal(bogusRes.isError, true);

  // 2. Changing only `commit_sha` (same `content_sha256`) does not rotate routerWikiCitations.
  const commitOnlyChanged = {
    projectVaultGrants: (id: string) => wiki.projectVaultGrants(id),
    listPageRefs: (id: string, options?: Parameters<typeof wiki.listPageRefs>[1]) =>
      wiki.listPageRefs(id, options).map((item) => ({ ...item, commit_sha: 'deadbeef'.repeat(5) })),
    listResidentBodies: (id: string) => wiki.listResidentBodies(id),
  };
  assert.deepEqual(routerWikiCitations(commitOnlyChanged, projectId, {}), before);

  // 3. Updating resident page content updates `content_sha256` and rotates `routerWikiCitations`.
  page('global/resident.md', 'RESIDENT_V2_UPDATED', ['loading: resident', 'projects: ["*"]']);
  commit();
  await wiki.syncVault(vault.id, USER);
  const after = routerWikiCitations(wiki, projectId, {});
  const afterMaterial = routerWikiMaterial(wiki, projectId, {});
  assert.notDeepEqual(after, before, 'routerWikiCitations must detect resident content_sha256 changes');
  assert.deepEqual(after, afterMaterial.resident);
});

