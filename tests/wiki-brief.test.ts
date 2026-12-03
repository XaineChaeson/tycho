// Guards frozen wiki inputs against grant leakage, drifting revisions and UTF-8 budget overruns.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fitWikiForRound, routerWiki } from '../service/wiki-brief.ts';
import { fixture, USER } from './helpers.ts';

const limits = { entryBytes: 4096, briefBytes: 32768, snapshotBytes: 16384 };

function setup(t: TestContext) {
  const { dir, projectId, ledger: { wiki } } = fixture(t);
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
  function publish(prefixes: string[] = []) {
    const sha = commit();
    const { vault } = wiki.createVault({ name: '研究知识', repo_path: repo }, USER);
    wiki.grantProject(vault.id, { project_id: projectId, pinned_commit: sha, path_prefixes: prefixes }, USER);
    return { vault, sha };
  }
  const scope = { projectId, machineId: 'office', today: '2026-01-10' };
  return { wiki, projectId, page, commit, publish, scope };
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
  page('excluded-by-lead/file.md', 'DENIED_LEAD');
  const { vault, sha } = publish(['global/', 'domains/', 'excluded-by-lead/']);
  page('domains/a.md', 'NEW_HEAD', ['loading: resident']);
  page('domains/new.md', 'NEW_PAGE');
  commit();
  wiki.syncVault(vault.id, USER);
  const got = await routerWiki(wiki, { ...scope, pathPrefixes: ['global/', 'domains/', 'excluded-by-vault/'] }, limits);
  assert.deepEqual(got.pins, [{ vault_id: vault.id, effective_commit: sha }]);
  assert.ok(got.sections.includes('GLOBAL_BODY') && got.sections.indexOf('GLOBAL_BODY') < got.sections.indexOf('PROJECT_BODY'));
  assert.match(got.sections, /late\.md[^\n]*待复核/);
  assert.doesNotMatch(got.sections, /today\.md[^\n]*待复核/);
  assert.doesNotMatch(got.sections, /excluded-by|RETIRED|domains\/(retired|other|node|new)\.|NEW_HEAD|LATE_BODY|TODAY_BODY/);
  assert.match(got.sections, new RegExp(sha));
  assert.deepEqual(got.files, []);
});

test('fallback materializes only project-specific on-demand pages and observes entry and snapshot byte limits', async (t) => {
  const { wiki, projectId, page, publish, scope } = setup(t);
  page('global/ref.md', 'SHARED_BODY', ['projects: ["*"]']);
  page('scope/multi.md', 'MULTI_BODY', ['projects: [' + projectId + ', another]']);
  page('projects/' + projectId + '/a.md', '专'.repeat(600));
  page('scope/only.md', '项'.repeat(600), ['projects: [' + projectId + ']']);
  publish();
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
  publish();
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
  publish();
  const result = await routerWiki(wiki, scope, { ...limits, briefBytes: 450 });
  assert.match(result.sections, /研究知识.*recipes\/.*30 页.*30 页待复核/);
  assert.doesNotMatch(result.sections, /topic-\d|private|HIDDEN/);
  assert.ok(Buffer.byteLength(result.sections) <= 450);
});

test('a full snapshot stops reading fallback blobs and a revoked grant cannot appear in the result', async (t) => {
  const { wiki, page, projectId, publish, scope } = setup(t);
  for (const name of ['a', 'b', 'c']) page('projects/' + projectId + '/' + name + '.md', 'DATA'.repeat(500));
  const { vault } = publish();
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
      wiki.revokeProject(vault.id, projectId, USER);
      return refs;
    },
  }, scope, limits);
  assert.deepEqual(revoked, { sections: '', files: [], pins: [] });
});

