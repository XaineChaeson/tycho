// What a v60 ledger must survive becoming a v61 one: the SQLite knowledge library is exported
// where it was not already, and only then deleted. The failures this file防:
//   - a table dropped before every active entry had a page or a SKILL.md to live in;
//   - a swallowed write or Git failure that would have deleted the tables anyway;
//   - a rewritten run.snapshot_json (history must stay byte-identical);
//   - a project locked out of its own `projects/<id>/` room, or let into another's;
//   - a hand-made skill binding overwritten by the migration's own registry patch;
//   - a finished knowledge task left looking resumable after its column is dropped.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { openLedger } from '../service/ledger.ts';
import { restoreBackup } from '../service/restore.ts';
import { SKILL_REGISTRY_SETTING_KEY } from '../shared/skill-catalog.ts';

const AT = '2026-10-01T00:00:00.000Z';
// A run snapshot whose bytes are quoted back at the end: the migration must not touch them.
const SNAPSHOT = '{"tier":"standard","model":{"id":"m"},"knowledge":[{"cite":"E1@1"}]}';

interface Fixture {
  path: string;
  dir: string;
  repo: string;
}

// A v60 ledger as the program that wrote it left it: the knowledge library, its gate Tasks, the
// transitional Wiki write policy in `setting`, and one shared vault that predates the cutover.
function oldLedger(t: TestContext, options: { blockRepo?: boolean; withWikiPages?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v61-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const repo = join(dir, 'wiki');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('./fixtures/ledger/schema-v60.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO setting VALUES ('schema', ?, 'schema_version', '60')").run(AT);
  const project = db.prepare("INSERT INTO project(id,created_at,name,login_mode) VALUES (?,?,'P','all')");
  project.run('p', AT);
  project.run('q', AT);
  const task = db.prepare(`INSERT INTO task(id,created_at,project_id,title,goal,state,created_by,knowledge_json,closed_at)
    VALUES (?,?,'p','T','G',?,'console',?,NULL)`);
  task.run('gate', AT, 'queued', '{"kind":"curation"}');
  task.run('running', AT, 'running', '{"kind":"curation"}');
  task.run('plain', AT, 'queued', null);
  db.prepare(`INSERT INTO run(id,created_at,task_id,task_revision,host,state,marker,session_ref,snapshot_json)
    VALUES ('run',?,'running',1,'host','running','marker','author-session',?)`).run(AT, SNAPSHOT);
  // One published proposal carries every revision: the migration reads the current revision and
  // never the proposal, but the v60 schema makes the reference explicit.
  db.prepare(`INSERT INTO knowledge_proposal(id,created_at,kind,change_json,why_json,source,proposed_by,
      client_id,digest,content_digest,state)
    VALUES ('prop',?,'knowledge','{}','{}','console','owner','console','d','c','published')`).run(AT);
  const entry = db.prepare(`INSERT INTO knowledge(id,created_at,kind,revision,state) VALUES (?,?,'knowledge',1,'active')`);
  const revision = db.prepare(`INSERT INTO knowledge_revision(knowledge_id,revision,created_at,title,when_to_use,body,
      projects_json,loading,roles_json,proposal_id,published_by,search_phrases_json)
    VALUES (?,1,?,?,?,?,?,?,'[]','prop','owner','[]')`);
  entry.run('E1', AT);
  revision.run('E1', AT, '全局红线', '任何时候', '# 全局红线\n\n不得绕过审批。', null, 'resident');
  entry.run('E2', AT);
  revision.run('E2', AT, '项目手册', '改这个项目时', '# 项目手册\n\n先读 README。', '["p"]', 'on_demand');
  const skill = db.prepare(`INSERT INTO knowledge(id,created_at,kind,revision,state) VALUES (?,?,'skill',1,'active')`);
  skill.run('S1', AT);
  db.prepare(`INSERT INTO knowledge_revision(knowledge_id,revision,created_at,title,when_to_use,body,
      projects_json,loading,roles_json,proposal_id,published_by,search_phrases_json)
    VALUES ('S1',1,?,'发版','要发版时','## 步骤\n1. 打包','["p"]','on_demand','[]','prop','owner','[]')`).run(AT);
  db.prepare(`INSERT INTO knowledge(id,created_at,kind,revision,state) VALUES ('E3',?,'knowledge',1,'retired')`).run(AT);
  db.prepare(`INSERT INTO knowledge_revision(knowledge_id,revision,created_at,title,when_to_use,body,
      projects_json,loading,roles_json,proposal_id,published_by,search_phrases_json)
    VALUES ('E3',1,?,'旧条目','不用了','# 旧\n','[]','on_demand','[]','prop','owner','[]')`).run(AT);
  db.prepare(`INSERT INTO wiki_vault(id,created_at,updated_at,name,description,repo_path,branch,published_commit,
      last_synced_at,sync_error,remote_url,auto_push,last_pushed_commit,push_error,default_access,default_path_prefixes_json,
      last_patrol_at,last_patrol_issues,last_patrol_summary)
    VALUES ('v',?,?,'Domain','',?,'main',NULL,NULL,NULL,NULL,0,NULL,NULL,'all_projects','["env/","playbooks/"]',NULL,0,NULL)`)
    .run(AT, AT, repo);
  db.prepare("INSERT INTO setting VALUES ('w', ?, 'wiki.writePolicy.v', ?)").run(AT,
    JSON.stringify({ defaultWritePolicy: 'auto_commit', writeRules: [{ prefix: 'playbooks/', policy: 'propose' }] }));
  db.prepare("INSERT INTO setting VALUES ('t', ?, 'tunables', ?)").run(AT, JSON.stringify({
    'knowledge.briefLimitKb': 30, 'knowledge.snapshotLimitKb': 700, 'knowledge.entryLimitKb': 40,
    'knowledge.catalogTriggerMaxChars': 200, 'knowledge.externalEntry': true, 'knowledge.logins': ['x'],
    'knowledge.workaroundStaleDays': 3, 'knowledge.evidenceLimitKb': 64, 'knowledge.curateAtPercent': 80,
    'knowledge.globalEntryLimitKb': 5, 'knowledge.globalEntryCheckMs': 1000, 'wiki.patrolSyncRemote': false,
  }));
  db.prepare("INSERT INTO setting VALUES ('m', ?, 'knowledge_entry_machines', '{\"E1\":[\"m1\"]}')").run(AT);
  db.prepare("INSERT INTO setting VALUES ('d', ?, 'legacy_decisions', '[{\"id\":\"old\"}]')").run(AT);
  db.prepare("INSERT INTO setting VALUES ('r', ?, 'skill_registry', ?)").run(AT,
    JSON.stringify({ 'hand-made': { enabled: false, loading: 'on_demand', project_ids: ['q'], roles: [], machine_ids: null } }));
  const insertLead = db.prepare(`INSERT INTO project_lead(id,created_at,updated_at,project_id,name,charter,state,
      last_active_at,knowledge_prefixes_json)
    VALUES (?,?,?,'p',?,'',?,?,'[]')`);
  insertLead.run('la', AT, AT, '活跃分管', 'active', AT);
  insertLead.run('lr', AT, AT, '退役分管', 'retired', AT);
  db.prepare("UPDATE project_lead SET knowledge_prefixes_json = '[\"全局红线\"]' WHERE id = 'la'").run();
  db.prepare("UPDATE project_lead SET knowledge_prefixes_json = '[\"旧条目\"]' WHERE id = 'lr'").run();
  if (options.withWikiPages) {
    db.prepare(`INSERT INTO wiki_page(vault_id,page_id,path,title,summary,body,owner,scope,status,
        search_phrases_json,sources_json,links_json,locked_sections_json,content_sha256,commit_sha,mutation_version,dirty,updated_at)
      VALUES ('v','env/x','env/x.md','环境','','# 环境\n','a','','active','[]','[]','[]','[]','sha','deadbeef',1,0,?)`).run(AT);
  }
  db.close();
  if (options.blockRepo) {
    // A file where the vault's repository must be: every write into it fails, so the export must.
    writeFileSync(repo, 'not a directory');
  } else {
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { windowsHide: true });
    writeFileSync(join(repo, 'index.md'), '# 目录\n');
    execFileSync('git', ['-C', repo, 'add', '-A'], { windowsHide: true });
    execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { windowsHide: true });
  }
  return { path, dir, repo };
}

function gitOut(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
}

const tableNames = (path: string): string[] => {
  using conn = new DatabaseSync(path, { readOnly: true });
  return conn.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => String(row.name));
};

test('v60 becomes v61: the library is exported, the columns arrive, and the tables only then go', (t) => {
  const f = oldLedger(t);
  new Db(f.path, false).close();

  assert.equal(SCHEMA_VERSION, 61);
  const tables = tableNames(f.path);
  for (const gone of ['knowledge', 'knowledge_revision', 'knowledge_proposal', 'knowledge_evidence', 'knowledge_client', 'cross_project_ref']) {
    assert.equal(tables.includes(gone), false, `${gone} 应当已删除`);
  }
  assert.equal(tables.includes('task_contract'), true, '任务契约必须留下');
  assert.equal(tables.includes('wiki_page'), true);

  using conn = new DatabaseSync(f.path, { readOnly: true });
  const columns = (table: string) => conn.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name));
  assert.equal(columns('task').includes('knowledge_json'), false);
  assert.deepEqual(columns('wiki_page').filter((name) => ['loading', 'projects_json', 'machines_json'].includes(name)),
    ['loading', 'projects_json', 'machines_json']);
  assert.equal(columns('wiki_vault').includes('is_default'), true);
  assert.equal(columns('wiki_vault').includes('default_write_policy'), true);
  assert.equal(columns('project_lead').includes('wiki_prefixes_json'), true);
  assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(conn.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
  // History is not rewritten: byte for byte, as the v60 program wrote it.
  assert.equal(conn.prepare("SELECT snapshot_json FROM run WHERE id = 'run'").get()!.snapshot_json, SNAPSHOT);

  // The transitional write policy moved into the vault's own column.
  const vault = conn.prepare("SELECT is_default, default_write_policy, write_rules_json, default_path_prefixes_json FROM wiki_vault WHERE id = 'v'").get()!;
  assert.equal(vault.is_default, 1);
  assert.equal(vault.default_write_policy, 'auto_commit');
  assert.deepEqual(JSON.parse(String(vault.write_rules_json)), [
    { prefix: 'playbooks/', policy: 'propose' }, { prefix: 'projects/{project_slug}/', policy: 'auto_commit' },
  ]);
  assert.deepEqual(JSON.parse(String(vault.default_path_prefixes_json)), ['env/', 'playbooks/', 'projects/{project_slug}/']);
  assert.equal(conn.prepare("SELECT count(*) AS n FROM setting WHERE key LIKE 'wiki.writePolicy.%'").get()!.n, 0);

  // The retired tunables are gone, the four budgets wear the Wiki vocabulary, and nothing else moved.
  const tunables = JSON.parse(String(conn.prepare("SELECT value_json FROM setting WHERE key = 'tunables'").get()!.value_json)) as Record<string, unknown>;
  assert.deepEqual(tunables, {
    'wiki.briefLimitKb': 30, 'wiki.snapshotLimitKb': 700, 'wiki.entryLimitKb': 40,
    'wiki.catalogTriggerMaxChars': 200, 'wiki.patrolSyncRemote': false,
  });
  assert.equal(conn.prepare("SELECT count(*) AS n FROM setting WHERE key IN ('knowledge_entry_machines','legacy_decisions')").get()!.n, 0);

  // Two system Tasks lost their pipeline; the one with a live round is held, the other closes.
  const tasks = conn.prepare('SELECT id, state FROM task ORDER BY id').all();
  assert.deepEqual(tasks.map((row) => [row.id, row.state]), [['gate', 'abandoned'], ['plain', 'queued'], ['running', 'held']]);

  // The active lead's prefixes became page paths; the retired lead reads unscoped.
  const leads = conn.prepare('SELECT id, wiki_prefixes_json FROM project_lead ORDER BY id').all();
  assert.deepEqual(JSON.parse(String(leads[0]!.wiki_prefixes_json)), ['global/E1.md'], '活跃分管的前缀换成了它读到的页面路径');
  assert.deepEqual(JSON.parse(String(leads[1]!.wiki_prefixes_json)), []);
});

test('a done task that carried knowledge_json is archived before its column is dropped', (t) => {
  const f = oldLedger(t);
  const seed = new DatabaseSync(f.path);
  seed.prepare(`INSERT INTO task(id,created_at,project_id,title,goal,state,created_by,knowledge_json,closed_at)
    VALUES ('done-knowledge',?,'p','T','G','done','console','{"kind":"curation"}',?)`).run(AT, AT);
  seed.close();
  new Db(f.path, false).close();

  using conn = new DatabaseSync(f.path, { readOnly: true });
  assert.notEqual(conn.prepare("SELECT thread_archived_at FROM task WHERE id = 'done-knowledge'").get()!.thread_archived_at, null);
});

test('entries the offline export never took are written before the tables go, and Git holds them', (t) => {
  const f = oldLedger(t);
  new Db(f.path, false).close();

  // One page per active entry, in the project's own room or the global one, and no page for a retired one.
  assert.equal(existsSync(join(f.repo, 'global', 'E1.md')), true);
  assert.equal(existsSync(join(f.repo, 'projects', 'p', 'E2.md')), true);
  assert.equal(existsSync(join(f.repo, 'global', 'E3.md')), false);
  const page = readFileSync(join(f.repo, 'projects', 'p', 'E2.md'), 'utf8');
  assert.match(page, /^---\n/);
  assert.match(page, /migrated_from: "E2@1"/);
  assert.match(page, /loading: "on_demand"/);
  assert.match(page, /projects:\n {2}- "p"/);
  assert.match(page, /# 项目手册/);
  assert.match(readFileSync(join(f.repo, 'global', 'E1.md'), 'utf8'), /loading: "resident"/);
  assert.equal(gitOut(f.repo, ['status', '--porcelain']), '', 'the export is committed, not left in the tree');
  assert.notEqual(gitOut(f.repo, ['log', '-1', '--format=%s']).trim(), 'init');

  // The skill went to the skills directory and into the registry, keeping a hand-made binding.
  using conn = new DatabaseSync(f.path, { readOnly: true });
  const registry = JSON.parse(String(conn.prepare("SELECT value_json FROM setting WHERE key = ?").get(SKILL_REGISTRY_SETTING_KEY)!.value_json)) as Record<string, { enabled: boolean; project_ids: string[] | null }>;
  assert.equal(registry['hand-made']!.enabled, false, '按 slug 浅合并，绝不能覆盖已有手工绑定');
  assert.deepEqual(registry['hand-made']!.project_ids, ['q']);
  assert.equal(Object.keys(registry).length, 2);
  const promoted = Object.keys(registry).find((slug) => slug !== 'hand-made')!;
  assert.match(readFileSync(join(f.dir, 'skills', promoted, 'SKILL.md'), 'utf8'), /## 步骤/);
  assert.equal(conn.prepare('SELECT count(*) AS n FROM wiki_page').get()!.n, 2, '两条知识各一页，技能不落页面');
});

test('a write or Git failure rolls the whole step back and the tables stay', (t) => {
  const f = oldLedger(t, { blockRepo: true });
  assert.throws(() => new Db(f.path, false), /EEXIST|ENOTDIR|not a directory|mkdir|not permitted|权限|失败/i);
  // Nothing was committed: the ledger is still v60, library and all.
  assert.equal(verifySnapshot(f.path).get('schema_version'), '60');
  const tables = tableNames(f.path);
  for (const kept of ['knowledge', 'knowledge_revision', 'knowledge_evidence', 'knowledge_proposal', 'knowledge_client', 'cross_project_ref']) {
    assert.equal(tables.includes(kept), true, `${kept} 绝不能在没有导出成功时被删`);
  }
  assert.equal(verifySnapshot(f.path).get('skill_registry') !== undefined, true);
});

for (const stage of ['beforeMigrationCommit', 'afterMigrationCommit'] as const) {
  test(`crashing at ${stage} of the v61 step leaves a ledger the next open can finish`, (t) => {
    const f = oldLedger(t);
    assert.throws(() => new Db(f.path, false, { [stage](from: number) { if (from === 60) throw Error('injected crash'); } }), /injected crash/);
    assert.equal(verifySnapshot(f.path).get('schema_version'), String(stage === 'beforeMigrationCommit' ? 60 : 61));
    new Db(f.path, false).close();
    assert.equal(verifySnapshot(f.path).get('schema_version'), '61');
  });
}

test('the copy kept before the upgrade restores a working v60 ledger', (t) => {
  const f = oldLedger(t);
  new Db(f.path, false).close();
  const copy = join(f.dir, 'ledger.before-v61.db');
  assert.equal(verifySnapshot(copy).get('schema_version'), '60');
  assert.equal(tableNames(copy).includes('knowledge'), true);

  // The kept copy is the way back: it still holds the library the upgrade deleted, so a program
  // of the old version can read it. A restore takes its own working copy forward again, which is
  // why the ledger the service then opens is at 61 — the bytes that were saved are what matters.
  restoreBackup(f.dir, copy);
  assert.equal(verifySnapshot(join(f.dir, 'ledger.db')).get('schema_version'), '61');
  assert.equal(tableNames(join(f.dir, 'ledger.db')).includes('knowledge'), false);
  new Db(join(f.dir, 'ledger.db'), false).close();
  assert.equal(verifySnapshot(join(f.dir, 'ledger.db')).get('schema_version'), '61');
});

test('a project reads and writes its own room in a shared vault, and no other', async (t) => {
  const f = oldLedger(t);
  new Db(f.path, false).close();
  const ledger = openLedger(f.path);
  try {
    const access = ledger.wiki.projectVaultGrants('p')[0]!;
    assert.deepEqual(access.effective_path_prefixes, ['env/', 'playbooks/', 'projects/p/']);
    assert.equal(access.own_room_writable, true);
    // Its own room follows the vault's rule; another project's room is not in the grant at all.
    assert.equal(ledger.wiki.effectiveWritePolicy('v', 'projects/p/E2.md', 'p'), 'auto_commit');
    assert.equal(ledger.wiki.projectVaultGrants('q')[0]!.own_room_writable, true);
    assert.equal(ledger.wiki.projectVaultGrants('q')[0]!.effective_path_prefixes.includes('projects/p/'), false);

    const page = ledger.wiki.readPage('v', 'projects/p/E2', { projectId: 'p' });
    assert.match(page.body, /项目手册/);
    assert.throws(() => ledger.wiki.readPage('v', 'projects/p/E2', { projectId: 'q' }), /授权|未覆盖/);
    // The write refusal happens before anything reaches Git.
    await assert.rejects(ledger.wiki.submitUpdate({ vault_id: 'v', project_id: 'q', path: 'projects/p/x.md',
      new_content: '# x\n', rationale: '', proposed_by: 'test', source: 'console' }, { actor: 'test' }), /权限|授权/);
  } finally { ledger.close(); }
});
