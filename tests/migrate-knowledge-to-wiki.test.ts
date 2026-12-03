// A migration must account for every active head, preserve human notes and distribution scopes,
// export a body that cites another page onto its own lossless page, write an entry's body into an
// existing page only when `--merge` says so, and leave the source ledger and checkout untouched
// when the preflight or Wiki lint fails.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseWikiMarkdown } from '../shared/wiki.ts';

const script = fileURLToPath(new URL('../scripts/migrate-knowledge-to-wiki.ts', import.meta.url));
const AT = '2026-10-01T00:00:00.000Z';
const PROJECT = 'p1';
const VAULT = 'v1';
const MACHINE = 'm1';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// One entry of the v60 ledger, as the program that wrote it left it. The SQLite knowledge stack
// that made these rows is deleted, so the test writes the v60 tables with raw SQL.
interface EntrySeed {
  id: string;
  title: string;
  body: string;
  whenToUse?: string;
  projects?: string[] | null;
  loading?: 'resident' | 'on_demand';
  kind?: 'knowledge' | 'skill';
  state?: 'active' | 'retired';
  machines?: string[];
  phrases?: string[];
}
interface Seed {
  entries: EntrySeed[];
  leads?: { id: string; name: string; prefixes: string[] }[];
  // A vault of this ledger pointing at the repository under test, so that a body citing
  // `wiki:<vault>/<page>` names a page that really exists.
  vault?: boolean;
}

// The v60 tables the export reads: `setting`, `project`, `knowledge`, `knowledge_revision` and
// `project_lead`. Their own foreign keys are satisfied, so the rows are as a v60 ledger had them.
function seedLedger(path: string, repo: string, seed: Seed): void {
  const db = new DatabaseSync(path);
  try {
    // The dump carries `sqlite_sequence`, a system table SQLite refuses to create again.
    db.exec(readFileSync(new URL('./fixtures/ledger/schema-v60.sql', import.meta.url), 'utf8')
      .replace(/^CREATE TABLE sqlite_sequence\(name,seq\);\r?\n/m, ''));
    db.prepare("INSERT INTO setting VALUES ('schema', ?, 'schema_version', '60')").run(AT);
    db.prepare("INSERT INTO project(id,created_at,name,login_mode) VALUES (?,?,'试跑','all')").run(PROJECT, AT);
    const proposal = db.prepare(`INSERT INTO knowledge_proposal(id,created_at,kind,change_json,why_json,source,
        proposed_by,client_id,digest,content_digest,state)
      VALUES (?,?,'knowledge','{}','{}','console','owner','console','digest','digest','applied')`);
    const entry = db.prepare('INSERT INTO knowledge(id,created_at,kind,revision,state) VALUES (?,?,?,1,?)');
    const revision = db.prepare(`INSERT INTO knowledge_revision(knowledge_id,revision,created_at,title,when_to_use,body,
        projects_json,loading,roles_json,proposal_id,published_by,search_phrases_json)
      VALUES (?,1,?,?,?,?,?,?,'[]',?,?,?)`);
    const allowances: Record<string, string[]> = {};
    for (const each of seed.entries) {
      proposal.run('prop-' + each.id, AT);
      entry.run(each.id, AT, each.kind ?? 'knowledge', each.state ?? 'active');
      revision.run(each.id, AT, each.title, each.whenToUse ?? '要用时', each.body,
        each.projects === undefined || each.projects === null ? null : JSON.stringify(each.projects),
        each.loading ?? 'on_demand', 'prop-' + each.id, 'owner', JSON.stringify(each.phrases ?? []));
      if (each.machines) allowances[each.id] = each.machines;
    }
    if (Object.keys(allowances).length) {
      db.prepare("INSERT INTO setting VALUES ('machines', ?, 'knowledge_entry_machines', ?)").run(AT, JSON.stringify(allowances));
    }
    for (const lead of seed.leads ?? []) {
      db.prepare(`INSERT INTO project_lead(id,created_at,updated_at,project_id,name,state,knowledge_prefixes_json,last_active_at)
        VALUES (?,?,?,?,?,'active',?,?)`).run(lead.id, AT, AT, PROJECT, lead.name, JSON.stringify(lead.prefixes), AT);
    }
    if (seed.vault) {
      db.prepare('INSERT INTO wiki_vault(id,created_at,updated_at,name,repo_path) VALUES (?,?,?,?,?)')
        .run(VAULT, AT, AT, '目标', repo);
    }
  } finally {
    db.close();
  }
}

function setup(t: TestContext, seed: Seed) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-wiki-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const repo = join(dir, 'wiki-copy');
  const skills = join(dir, 'native-skills');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test Owner');
  git(repo, 'config', 'user.email', 'owner@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  const notes = '# Existing page\r\n\r\n<!-- tycho:human-locked -->\r\n  exact  \r\n<!-- /tycho:human-locked -->\r\n\r\n## My Notes\r\n主人原文，保留尾部空格。  \r\n';
  writeFileSync(join(repo, 'existing.md'), '---\r\nid: logical-page\r\nprojects:\r\n  - "*"\r\ncustom: yes\r\n---\r\n' + notes);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'seed');
  seedLedger(path, repo, seed);
  function run(...extra: string[]) {
    return spawnSync(process.execPath, [script, '--db', path, '--wiki-repo', repo, '--skills-dir', skills, ...extra],
      { encoding: 'utf8', windowsHide: true });
  }
  // The source ledger is opened read-only by the script: a forced state and a full dump both go
  // through the test's own connection, the way a restart would.
  function force(sql: string, ...params: string[]): void {
    const conn = new DatabaseSync(path);
    try { conn.prepare(sql).run(...params); } finally { conn.close(); }
  }
  function dump(): Record<string, unknown[]> {
    const conn = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as unknown as { name: string }[];
      return Object.fromEntries(tables.map(({ name }) => [name, conn.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()]));
    } finally { conn.close(); }
  }
  return { dir, path, repo, skills, notes, projectId: PROJECT, run, force, dump };
}

test('v60 migration dry-run, full independent export and idempotent rerun use the current SQLite heads', t => {
  const f = setup(t, {
    vault: true,
    leads: [{ id: 'l1', name: '规则维护', prefixes: ['规则 A'] }],
    entries: [
      { id: 'E1', title: '规则 A', body: '双轨 wiki:' + VAULT + '/logical-page', projects: [PROJECT], loading: 'resident', machines: [MACHINE] },
      { id: 'E2', title: '规则 B', body: '独立正文', projects: [PROJECT] },
      { id: 'E3', title: '全局规则', body: '适用所有项目', projects: null },
      { id: 'E4', title: '已撤销', body: '不得迁入', state: 'retired' },
      { id: 'S1', title: 'Alpha Tool', body: '第一步\n第二步', projects: [PROJECT], kind: 'skill', machines: [MACHINE] },
      { id: 'S2', title: 'Beta Tool', body: '全新技能', projects: null, kind: 'skill' },
    ],
  });
  const { repo, skills, run } = f;
  const native = join(skills, 'renamed-alpha', 'SKILL.md');
  mkdirSync(dirname(native), { recursive: true });
  const source = '---\nname: Alpha Tool\ndescription: test\n---\n<!-- tycho-ledger: S1@1 -->\n\n第一步\n第二步\n';
  writeFileSync(native, source);

  const seeded = readFileSync(join(repo, 'existing.md'), 'utf8');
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
  assert.deepEqual(report.skill_registry['renamed-alpha'].machine_ids, [MACHINE]);
  assert.equal(report.skill_registry['beta-tool'].project_ids, null);
  const remap = report.project_lead.find((row: { id: string }) => row.id === 'l1');
  assert.deepEqual(remap.wiki_prefixes_json, ['projects/' + f.projectId + '/E1.md', 'global/E3.md'].sort());
  assert.equal(git(repo, 'branch', '--show-current'), 'migrate/v61-wiki-unification');
  assert.equal(git(repo, 'rev-parse', 'main'), main);
  // The cited page is never a merge target: the entry that cites it gets its own page.
  assert.equal(readFileSync(join(repo, 'existing.md'), 'utf8'), seeded);
  const exported = readFileSync(join(repo, 'projects', f.projectId, 'E2.md'), 'utf8');
  assert.match(exported, /独立正文[\s\S]*## My Notes/);
  const own = readFileSync(join(repo, 'projects', f.projectId, 'E1.md'), 'utf8');
  const ownPage = parseWikiMarkdown('projects/' + f.projectId + '/E1.md', own);
  assert.equal(ownPage.loading, 'resident');
  assert.deepEqual(ownPage.machines, [MACHINE]);
  assert.deepEqual(ownPage.projects, [f.projectId]);
  assert.equal(ownPage.migrated_from, 'E1@1');
  assert.ok(own.includes('双轨 wiki:' + VAULT + '/logical-page'));
  assert.match(readFileSync(join(repo, 'global', 'E3.md'), 'utf8'), /适用所有项目/);
  assert.ok(!existsSync(join(repo, 'global', 'shared')));
  assert.doesNotMatch(readFileSync(native, 'utf8'), /tycho-ledger:/);
  assert.match(readFileSync(join(skills, 'beta-tool', 'SKILL.md'), 'utf8'), /全新技能/);
  const head = git(repo, 'rev-parse', 'HEAD');
  const repeated = checked();
  assert.equal(repeated.changed_files, 0);
  assert.deepEqual(repeated.skill_registry, report.skill_registry);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.deepEqual(f.dump(), snapshot);
  const outputPath = join(repo, 'projects', f.projectId, 'E2.md');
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
  const { dir, repo, skills, notes, run, force } = setup(t, {
    entries: [
      { id: 'E1', title: '指定合并', body: '旧正文' },
      { id: 'E2', title: '损坏链接', body: '[[missing-page]]' },
    ],
  });
  const map = join(dir, 'map.json');
  writeFileSync(map, JSON.stringify({ E1: 'existing.md' }));
  const invalid = run('--map', map);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /broken_link|悬空/);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.ok(!existsSync(skills));
  force('UPDATE knowledge_revision SET body = ? WHERE knowledge_id = ?', '-----BEGIN PRIVATE KEY-----', 'E2');
  const secret = run('--dry-run', '--map', map);
  assert.notEqual(secret.status, 0);
  assert.match(secret.stderr, /凭据|私钥/);
  assert.doesNotMatch(secret.stderr, /-----BEGIN/);
  force("UPDATE knowledge SET state = 'retired' WHERE id = ?", 'E2');
  const ok = run('--map', map, '--branch', 'migrate/check');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(git(repo, 'branch', '--show-current'), 'migrate/check');
  assert.ok(readFileSync(join(repo, 'existing.md'), 'utf8').endsWith(notes));
});

test('a missing current revision cannot silently reduce the active total', t => {
  const { repo, run, force } = setup(t, { entries: [{ id: 'E1', title: '只有一条', body: '正文' }] });
  force('UPDATE knowledge SET revision = revision + 1 WHERE id = ?', 'E1');
  const result = run('--dry-run');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /完整|修订/);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('merging cannot widen an existing project or machine restriction and an unmatched lead cannot become unrestricted', t => {
  const { dir, repo, run } = setup(t, {
    entries: [{ id: 'E1', title: '收窄范围', body: '正文', projects: [PROJECT] }],
    leads: [{ id: 'l1', name: '分管', prefixes: ['不匹配'] }],
  });
  const map = join(dir, 'map.json');
  writeFileSync(map, JSON.stringify({ E1: 'existing.md' }));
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
  const { repo, skills, run } = setup(t, {
    entries: [
      { id: 'S1', title: 'Shared Title', body: 'first', kind: 'skill' },
      { id: 'S2', title: 'Shared Title', body: 'second', kind: 'skill' },
      { id: 'E1', title: '发布清单', body: '清单', projects: null },
    ],
  });
  const file = join(repo, 'alias.md');
  writeFileSync(file, '---\nid: global/E1\n---\nAn unrelated page\n');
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

test('a body citing a Wiki page is exported as its own lossless page, never into the cited page', t => {
  const manual = '临时实例手册正文。'.repeat(300);
  const { repo, run } = setup(t, {
    vault: true,
    entries: [{ id: 'E1', title: '临时实例手册', loading: 'on_demand', projects: [PROJECT],
      body: manual + '\n\n参考 wiki:' + VAULT + '/logical-page' }],
  });
  const cited = readFileSync(join(repo, 'existing.md'), 'utf8');
  const done = run();
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(done.stdout).exported_or_merged_wiki_count, 1);
  const raw = readFileSync(join(repo, 'projects', PROJECT, 'E1.md'), 'utf8');
  const page = parseWikiMarkdown('projects/' + PROJECT + '/E1.md', raw);
  assert.equal(page.loading, 'on_demand');
  assert.equal(page.migrated_from, 'E1@1');
  assert.ok(raw.includes(manual));
  assert.equal(readFileSync(join(repo, 'existing.md'), 'utf8'), cited);
});

test('only an explicit --merge writes an entry body into an existing page; --map leaves the body alone', t => {
  const { dir, repo, run } = setup(t, {
    entries: [
      { id: 'E1', title: '映射条目', body: '映射正文' },
      { id: 'E2', title: '合并条目', body: '合并正文' },
    ],
  });
  for (const name of ['map-page', 'merge-page']) {
    writeFileSync(join(repo, name + '.md'), '---\r\nid: ' + name + '\r\nprojects:\r\n  - "*"\r\n---\r\n旧正文' + name + '\r\n');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'two plain pages');
  const map = join(dir, 'map.json');
  writeFileSync(map, JSON.stringify({ E1: 'map-page.md' }));
  const rejected = run('--dry-run', '--merge', 'E2=nowhere.md');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /--merge 目标页面不存在/);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');

  const done = run('--map', map, '--merge', 'E2=merge-page.md');
  assert.equal(done.status, 0, done.stderr);
  const mapped = readFileSync(join(repo, 'map-page.md'), 'utf8');
  assert.match(mapped, /旧正文map-page/);
  assert.equal(parseWikiMarkdown('map-page.md', mapped).migrated_from, 'E1@1');
  const merged = readFileSync(join(repo, 'merge-page.md'), 'utf8');
  assert.doesNotMatch(merged, /旧正文merge-page/);
  assert.match(merged, /合并正文/);
  const mergedPage = parseWikiMarkdown('merge-page.md', merged);
  assert.equal(mergedPage.migrated_from, 'E2@1');
  assert.deepEqual(mergedPage.projects, ['*']);

  const again = run('--map', map, '--merge', 'E2=merge-page.md');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).changed_files, 0);
});

test('--help and a missing required option print the usage of every flag and exit 0', () => {
  const usage = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(usage.status, 0, usage.stderr);
  for (const option of ['--db', '--wiki-repo', '--skills-dir', '--branch', '--dry-run', '--map', '--merge']) {
    assert.ok(usage.stdout.includes(option), '用法缺少 ' + option);
  }
  const missing = spawnSync(process.execPath, [script, '--dry-run'], { encoding: 'utf8', windowsHide: true });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, usage.stdout);
});
