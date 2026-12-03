// A migration must account for every active head, preserve human notes and distribution scopes,
// and leave the source database and checkout untouched when the preflight or Wiki lint fails.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseWikiMarkdown } from '../shared/wiki.ts';
import { fixture, USER } from './helpers.ts';
import { create, OWNER_SAYS, ownerEntry } from './knowledge-helpers.ts';

const script = fileURLToPath(new URL('../scripts/migrate-knowledge-to-wiki.ts', import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function setup(t: TestContext) {
  const f = fixture(t);
  const repo = join(f.dir, 'wiki-copy');
  const skills = join(f.dir, 'native-skills');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test Owner');
  git(repo, 'config', 'user.email', 'owner@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  const notes = '# Existing page\r\n\r\n<!-- tycho:human-locked -->\r\n  exact  \r\n<!-- /tycho:human-locked -->\r\n\r\n## My Notes\r\n主人原文，保留尾部空格。  \r\n';
  writeFileSync(join(repo, 'existing.md'), '---\r\nid: logical-page\r\nprojects:\r\n  - "*"\r\ncustom: yes\r\n---\r\n' + notes);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'seed');
  function run(...extra: string[]) {
    return spawnSync(process.execPath, [script, '--db', f.path, '--wiki-repo', repo, '--skills-dir', skills, ...extra],
      { encoding: 'utf8', windowsHide: true });
  }
  return { f, repo, skills, notes, run };
}

test('v60 migration dry-run, full export/merge and idempotent rerun use the current SQLite heads', t => {
  const { f, repo, skills, notes, run } = setup(t);
  const { vault } = f.ledger.wiki.createVault({ name: '目标', repo_path: repo }, USER);
  const merged = ownerEntry(f, { title: '规则 A', body: '双轨 wiki:' + vault.id + '/logical-page', project_ids: [f.projectId], loading: 'resident' });
  const ordinary = ownerEntry(f, { title: '规则 B', body: '独立正文', project_ids: [f.projectId] });
  const global = ownerEntry(f, { title: '全局规则', body: '适用所有项目' });
  const retired = ownerEntry(f, { title: '已撤销', body: '不得迁入' });
  f.force("UPDATE knowledge SET state = 'retired' WHERE id = ?", retired);
  const lead = f.ledger.createLead(f.projectId, { name: '规则维护', knowledge_prefixes: ['规则 A'] }, USER);
  f.ledger.propose(create({ title: 'Alpha Tool', body: '第一步\n第二步', project_ids: [f.projectId] }, { kind: 'skill' }), OWNER_SAYS, USER);
  f.ledger.propose(create({ title: 'Beta Tool', body: '全新技能' }, { kind: 'skill' }), OWNER_SAYS, USER);
  const alpha = f.ledger.listEntries().find(row => row.title === 'Alpha Tool')!;
  f.ledger.putEntryMachines(merged, [f.login.machine.id], USER);
  f.ledger.putEntryMachines(alpha.id, [f.login.machine.id], USER);
  const native = join(skills, 'renamed-alpha', 'SKILL.md');
  mkdirSync(dirname(native), { recursive: true });
  const source = '---\nname: Alpha Tool\ndescription: test\n---\n<!-- tycho-ledger: ' + alpha.id + '@1 -->\n\n第一步\n第二步\n';
  writeFileSync(native, source);

  const snapshot = f.dump();
  const main = git(repo, 'rev-parse', 'HEAD');
  function checked(...args: string[]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const dry = checked('--dry-run');
  assert.equal(dry.sqlite_active_total, 5);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.equal(git(repo, 'branch', '--list', 'migrate/*'), '');
  assert.equal(readFileSync(native, 'utf8'), source);
  assert.ok(!existsSync(join(skills, 'beta-tool')));
  const report = checked();
  assert.equal(report.exported_or_merged_wiki_count, 3);
  assert.equal(report.promoted_skill_count, 2);
  assert.equal(report.sqlite_active_total, 5);
  assert.equal(report.lint_errors, 0);
  assert.equal(report.skill_registry['renamed-alpha'].project_ids[0], f.projectId);
  assert.deepEqual(report.skill_registry['renamed-alpha'].machine_ids, [f.login.machine.id]);
  assert.equal(report.skill_registry['beta-tool'].project_ids, null);
  const remap = report.project_lead.find((row: { id: string }) => row.id === lead.id);
  assert.deepEqual(remap.wiki_prefixes_json, ['existing.md', 'global/' + global + '.md'].sort());
  assert.equal(git(repo, 'branch', '--show-current'), 'migrate/v61-wiki-unification');
  assert.equal(git(repo, 'rev-parse', 'main'), main);
  const raw = readFileSync(join(repo, 'existing.md'), 'utf8');
  assert.ok(raw.endsWith(notes));
  assert.match(raw, /custom: yes/);
  const existing = parseWikiMarkdown('existing.md', raw);
  assert.equal(existing.migrated_from, merged + '@1');
  assert.deepEqual(existing.machines, [f.login.machine.id]);
  assert.deepEqual(existing.projects, [f.projectId]);
  assert.equal(existing.loading, 'resident');
  const exported = readFileSync(join(repo, 'projects', f.projectId, ordinary + '.md'), 'utf8');
  assert.match(exported, /独立正文[\s\S]*## My Notes/);
  assert.doesNotMatch(readFileSync(native, 'utf8'), /tycho-ledger:/);
  assert.match(readFileSync(join(skills, 'beta-tool', 'SKILL.md'), 'utf8'), /全新技能/);
  const head = git(repo, 'rev-parse', 'HEAD');
  const repeated = checked();
  assert.equal(repeated.changed_files, 0);
  assert.deepEqual(repeated.skill_registry, report.skill_registry);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.deepEqual(f.dump(), snapshot);
  const outputPath = join(repo, 'projects', f.projectId, ordinary + '.md');
  writeFileSync(outputPath, exported + '\n人工添加的笔记\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'record human notes');
  assert.equal(checked().changed_files, 0);
  writeFileSync(outputPath, exported.replace('独立正文', '不一致的正文'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'change generated body');
  const drift = run();
  assert.notEqual(drift.status, 0);
  assert.match(drift.stderr, /正文/);
});

test('offline mapping updates only frontmatter and all validation precedes publishing files or a branch', t => {
  const { f, repo, skills, notes, run } = setup(t);
  const id = ownerEntry(f, { title: '指定合并', body: '旧正文' });
  const map = join(f.dir, 'map.json');
  writeFileSync(map, JSON.stringify({ [id]: 'existing.md' }));
  const bad = ownerEntry(f, { title: '损坏链接', body: '[[missing-page]]' });
  const invalid = run('--map', map);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /broken_link|悬空/);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.ok(!existsSync(skills));
  f.force('UPDATE knowledge_revision SET body = ? WHERE knowledge_id = ?', '-----BEGIN PRIVATE KEY-----', bad);
  const secret = run('--dry-run', '--map', map);
  assert.notEqual(secret.status, 0);
  assert.match(secret.stderr, /凭据|私钥/);
  assert.doesNotMatch(secret.stderr, /-----BEGIN/);
  f.force("UPDATE knowledge SET state = 'retired' WHERE id = ?", bad);
  const ok = run('--map', map, '--branch', 'migrate/check');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(git(repo, 'branch', '--show-current'), 'migrate/check');
  assert.ok(readFileSync(join(repo, 'existing.md'), 'utf8').endsWith(notes));
});

test('a missing current revision cannot silently reduce the active total', t => {
  const { f, repo, run } = setup(t);
  const id = ownerEntry(f);
  f.force('UPDATE knowledge SET revision = revision + 1 WHERE id = ?', id);
  const result = run('--dry-run');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /完整|修订/);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('merging cannot widen an existing project or machine restriction and an unmatched lead cannot become unrestricted', t => {
  const { f, repo, run } = setup(t);
  const id = ownerEntry(f, { project_ids: [f.projectId] });
  f.ledger.createLead(f.projectId, { name: '分管', knowledge_prefixes: ['不匹配'] }, USER);
  const map = join(f.dir, 'map.json');
  writeFileSync(map, JSON.stringify({ [id]: 'existing.md' }));
  const path = join(repo, 'existing.md');
  const original = readFileSync(path, 'utf8');
  for (const restricted of ['projects: [other]', 'machines: []']) {
    writeFileSync(path, original.replace(/projects:\r\n  - "\*"/, restricted));
    git(repo, 'add', 'existing.md');
    git(repo, 'commit', '-qm', 'narrow scope');
    const failed = run('--map', map);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /范围/);
    assert.equal(git(repo, 'branch', '--show-current'), 'main');
  }
  writeFileSync(path, original.replace('custom: yes', '# <!-- tycho:human-locked -->\r\nloading: resident\r\n# <!-- /tycho:human-locked -->\r\ncustom: yes'));
  git(repo, 'add', 'existing.md');
  git(repo, 'commit', '-qm', 'lock metadata');
  const locked = run('--map', map);
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /锁定区块/);
  writeFileSync(path, original);
  git(repo, 'add', 'existing.md');
  git(repo, 'commit', '-qm', 'restore broad scope');
  const done = run('--map', map);
  assert.equal(done.status, 0, done.stderr);
  const [lead] = JSON.parse(done.stdout).project_lead;
  assert.ok(lead.requires_review);
  assert.ok(!('wiki_prefixes_json' in lead));
});

test('equal skill titles keep two registry bindings and duplicate logical Wiki IDs cannot pass lint', t => {
  const { f, repo, skills, run } = setup(t);
  for (const body of ['first', 'second']) {
    f.ledger.propose(create({ title: 'Shared Title', body }, { kind: 'skill' }), OWNER_SAYS, USER);
  }
  const id = ownerEntry(f, { title: '发布清单' });
  const file = join(repo, 'alias.md');
  writeFileSync(file, '---\nid: global/' + id + '\n---\nAn unrelated page\n');
  git(repo, 'add', 'alias.md');
  git(repo, 'commit', '-qm', 'alias');
  const collision = run('--dry-run');
  assert.notEqual(collision.status, 0);
  assert.match(collision.stderr, /页面编号/);
  git(repo, 'rm', 'alias.md');
  git(repo, 'commit', '-qm', 'remove conflicting alias');
  const done = run();
  assert.equal(done.status, 0, done.stderr);
  const slugs: string[] = Object.values(JSON.parse(done.stdout).skill_slugs);
  assert.equal(new Set(slugs).size, 2);
  const contents = slugs.map(slug => readFileSync(join(skills, slug, 'SKILL.md'), 'utf8'));
  assert.ok(contents.some(raw => raw.includes('first')));
  assert.ok(contents.some(raw => raw.includes('second')));
  const again = run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).changed_files, 0);
});
