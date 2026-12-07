// What a v65 ledger must survive becoming a v66 one, across two stores at once: the Wiki propose/
// approval flow is retired, its pending proposals are carried into Git and pushed before the ledger
// is allowed to drop `wiki_proposal`, and every row the run will not publish survives in a protected
// journal so nothing is lost. The failures this file guards:
//   - a pending proposal that reached neither Git nor the journal before `DROP TABLE wiki_proposal`;
//   - a read-only grant widened into a writable one, or a cross-project room recorded as a write
//     prefix (the v65 whole-vault proposal right became a read grant, and the report must say so);
//   - a proposal committed though its page moved under it, or two stale bases on one page both
//     going through, or "the object is missing" being read as "the page did not exist";
//   - a committed proposal the remote does not hold, or an unreachable remote letting the ledger go
//     on to drop the table anyway;
//   - a human-locked section or a credential published; a redacted archive or a report carrying the
//     body it was meant to keep out;
//   - a rerun after a crash committing the same proposal twice, or losing the commit the first run
//     made;
//   - an empty ledger failing to upgrade silently, and a migrated ledger laying its tables out
//     differently from a fresh one;
//   - a journal or archive readable by anyone but the owner;
//   - a run that reports `done` while a vault's page index and `published_commit` still answer the
//     pre-migration tree (the default read has to see the migration's own commits without waiting
//     for a patrol), and a rerun that cannot finish a convergence the process died in — or that
//     writes anything when there is nothing left to converge;
//   - a claimed commit whose `wiki_commit.parent_sha` stayed null, so history cannot be placed;
//   - an `all_projects` vault refusing a project with no grant row its own room, which v65 allowed,
//     or widening that right into a shared directory or another project's room;
//   - a convergence that rolls a vault backwards: a vault which published normally after the
//     migration must keep its pointers, its index and its push receipt, and a run whose convergence
//     cannot be finished must not report success to the operator who scripts it;
//   - a push receipt carried to a remote the journal never verified it against;
//   - a proposal with no project authorized though v65's approval entrance refused every one the
//     console did not submit.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import {
  WIKI_COMMIT_DDL, formatV66MigrationReport, planV66Migration, runV66Migration, type V66MigrationReport,
} from '../service/migrate-v66.ts';
import { runCli } from '../cli/main.ts';
import { stage } from './cli-helpers.ts';

const AT = '2026-12-20T00:00:00.000Z';
const GIT_AUTHOR = ['-c', 'user.name=T', '-c', 'user.email=t@t'];
const SCHEMA_V65 = readFileSync(new URL('./fixtures/ledger/schema-v65.sql', import.meta.url), 'utf8');
const SECRET = 'sk-test-abcdefghijklmnopqrstuvwxyz012345';

interface World {
  dir: string;
  ledger: string;
  repo: string;
  remote: string;
  url: string;
  head: string;
}

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...GIT_AUTHOR, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

// The pages a v65 vault already held when the v66 program starts.
const PAGES: readonly { path: string; content: string }[] = [
  { path: 'env/a.md', content: '# A\n\n原始\n' },
  { path: 'env/c.md', content: '# C\n\n原始\n' },
  { path: 'env/locked.md', content: '# 锁定\n\n## My Notes\n\n这一段只属于人类\n' },
  { path: 'env/secret.md', content: '# 秘密\n\n原始\n' },
  { path: 'playbooks/b.md', content: '# B\n\n原始\n' },
  { path: 'projects/p/own.md', content: '# 自有房间\n\n原始\n' },
  { path: 'projects/q/other.md', content: '# 别人的房间\n\n原始\n' },
];

// A vault as the v65 program left it: a real repository with a stand-in bare remote, a v65 ledger
// holding the vault, four projects and their grants. `remote: false` leaves the vault local-only.
function makeWorld(t: TestContext, options: { remote?: boolean } = {}): World {
  const localOnly = options.remote === false;
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v66-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bare = join(dir, 'remote.git');
  git(dir, ['init', '--bare', '-q', bare]);
  const repo = join(dir, 'wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  for (const page of PAGES) {
    mkdirSync(dirname(join(repo, page.path)), { recursive: true });
    writeFileSync(join(repo, page.path), page.content);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const url = pathToFileURL(bare).href;
  const head = git(repo, ['rev-parse', 'HEAD']);
  if (!localOnly) {
    git(repo, ['remote', 'add', 'origin', url]);
    git(repo, ['push', '-q', 'origin', 'main']);
  }

  const ledger = join(dir, 'ledger.db');
  const db = new DatabaseSync(ledger);
  db.exec(SCHEMA_V65);
  db.prepare("INSERT INTO setting VALUES ('s', ?, 'schema_version', '65')").run(AT);
  const project = db.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)');
  for (const [id, name] of [['p', '项目'], ['q', '另一个项目'], ['r', '第三个项目'], ['s', '没有授权的项目']] as const) project.run(id, AT, name);
  db.prepare(`INSERT INTO wiki_vault(id,created_at,updated_at,name,repo_path,branch,published_commit,remote_url,is_default,default_access,default_path_prefixes_json,default_write_policy,write_rules_json)
    VALUES ('v', ?, ?, ?, ?, 'main', ?, ?, 1, 'all_projects', '["env/"]', 'auto_commit', '[{"prefix":"projects/{project_slug}/","policy":"auto_commit"}]')`)
    .run(AT, AT, '手册', repo, head, localOnly ? null : url);
  const grant = db.prepare('INSERT INTO wiki_grant(vault_id,project_id,created_at,pinned_commit,can_propose,granted_by,path_prefixes_json,read_all_rooms) VALUES (?,?,?,?,?,?,?,?)');
  // p holds the retired whole-vault proposal right; r names its own room beside another project's;
  // q is read-only with a shared prefix; s has no grant at all.
  grant.run('v', 'p', AT, null, 1, 'owner', '[]', 0);
  grant.run('v', 'r', AT, null, 1, 'owner', '["env/","projects/q/"]', 0);
  grant.run('v', 'q', AT, null, 0, 'owner', '["playbooks/"]', 1);
  // The index the v65 program built for those pages: the migration must carry it over untouched.
  const page = db.prepare(`INSERT INTO wiki_page
      (vault_id,page_id,path,title,summary,body,owner,scope,status,search_phrases_json,sources_json,links_json,locked_sections_json,content_sha256,commit_sha,mutation_version,dirty,updated_at,loading,projects_json,machines_json)
    VALUES ('v', ?, ?, ?, '', ?, 'owner', '', 'active', '[]', '[]', '[]', '[]', ?, ?, 1, 0, ?, 'on_demand', NULL, NULL)`);
  for (const each of PAGES) {
    page.run(each.path.replace(/\.md$/i, ''), each.path, /^#\s+(.+)$/m.exec(each.content)?.[1] ?? each.path, each.content,
      createHash('sha256').update(each.content, 'utf8').digest('hex'), head, AT);
  }
  db.close();
  return { dir, ledger, repo, remote: bare, url, head };
}

// A page commit the migration did not make, as another writer would leave one.
function foreignCommit(w: World, path: string, content: string): string {
  writeFileSync(join(w.repo, path), content);
  git(w.repo, ['add', '--', path]);
  git(w.repo, ['commit', '-q', '-m', 'foreign: ' + path]);
  git(w.repo, ['push', '-q', 'origin', 'main']);
  return git(w.repo, ['rev-parse', 'HEAD']);
}

interface ProposalSeed {
  id: string;
  path: string;
  project_id?: string | null;
  base_commit?: string;
  title?: string;
  content?: string;
  created_at?: string;
  status?: 'pending' | 'applied' | 'rejected' | 'stale';
  applied_commit?: string | null;
  proposed_by?: string;
  // Who submitted the proposal: v65 authorized a proposal with no project only when the console did.
  source?: string;
}

function addProposal(w: World, seed: ProposalSeed, options: { unguarded?: boolean } = {}): void {
  using db = new DatabaseSync(w.ledger);
  // The fixture's `wiki_proposal.project_id` is `ON DELETE SET NULL`, so a row naming a project that
  // does not exist can only have been written with enforcement off — which is one of the shapes the
  // migration has to answer for rather than assume away.
  if (options.unguarded === true) db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(`INSERT INTO wiki_proposal
      (id, created_at, vault_id, project_id, page_id, path, proposed_by, source, base_commit, base_mutation_version, branch_name, title, summary, new_content, rationale, status, applied_commit)
    VALUES (?, ?, 'v', ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, '', ?, ?)`)
    .run(
      seed.id, seed.created_at ?? AT, seed.project_id === undefined ? 'p' : seed.project_id,
      seed.path.replace(/\.md$/i, ''), seed.path, seed.proposed_by ?? 'worker', seed.source ?? 'worker',
      seed.base_commit ?? w.head,
      seed.title ?? '标题 ' + seed.path, '', seed.content ?? `# 新 ${seed.path}\n\n改过的正文\n`,
      seed.status ?? 'pending', seed.applied_commit ?? null,
    );
}

function read<T>(file: string, sql: string, ...params: string[]): T[] {
  using conn = new DatabaseSync(file, { readOnly: true });
  return (conn.prepare(sql).all(...params) as unknown as Record<string, unknown>[]).map((row) => ({ ...row }) as T);
}

const hasColumn = (file: string, table: string, name: string): boolean =>
  read<{ name: string }>(file, `SELECT name FROM pragma_table_info('${table}')`).some((column) => column.name === name);

const tableLayout = (file: string, table: string): string =>
  JSON.stringify(read(file, `SELECT name,type,"notnull",dflt_value,pk,cid FROM pragma_table_info('${table}')`));

const migrationRoot = (w: World): string => join(w.dir, 'wiki-migration-v66');

// The ledger as the bytes on disk, WAL and shared-memory file included when SQLite left one behind:
// what "this rerun wrote nothing" has to be true about, rather than one file of a half-written set.
function ledgerBytes(path: string): string {
  const hash = createHash('sha256');
  for (const suffix of ['', '-wal', '-shm'] as const) {
    if (existsSync(path + suffix)) hash.update(suffix).update(readFileSync(path + suffix));
  }
  return hash.digest('hex');
}

const fileMode = (path: string): number => statSync(path).mode & 0o777;

test('a v65 ledger that simply opens gets the v66 shape, the backfilled grants and the journal', (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'p-a', path: 'env/a.md', content: '# A\n\n离线迁移没跑过的正文\n' });
  addProposal(w, { id: 'p-b', path: 'playbooks/b.md', status: 'stale' });
  const before = read<{ page_id: string }>(w.ledger, 'SELECT page_id FROM wiki_page ORDER BY page_id');
  // No offline run: the in-process step still has to keep every row's content before the drop.
  new Db(w.ledger, false, {}, { log: () => {} }).close();

  assert.ok(SCHEMA_VERSION >= 66);
  assert.equal(verifySnapshot(w.ledger).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(existsSync(join(w.dir, 'ledger.before-v66.db')), true);
  for (const gone of ['can_propose', 'read_all_rooms']) assert.equal(hasColumn(w.ledger, 'wiki_grant', gone), false, `${gone} 应已删除`);
  for (const gone of ['auto_push', 'default_write_policy', 'write_rules_json']) assert.equal(hasColumn(w.ledger, 'wiki_vault', gone), false, `${gone} 应已删除`);
  assert.equal(hasColumn(w.ledger, 'wiki_commit', 'operation_key'), true);
  assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('wiki_proposal','wiki_commit')`)[0]!.n, 1);
  assert.deepEqual(read<{ vault_id: string; project_id: string; write_path_prefixes_json: string }>(w.ledger,
    'SELECT vault_id, project_id, write_path_prefixes_json FROM wiki_grant ORDER BY vault_id, project_id'), [
    { vault_id: 'v', project_id: 'p', write_path_prefixes_json: '[]' },
    { vault_id: 'v', project_id: 'q', write_path_prefixes_json: '[]' },
    { vault_id: 'v', project_id: 'r', write_path_prefixes_json: '["env/","projects/r/"]' },
  ]);
  // The pages are the index the service already held, not a copy the migration invented.
  assert.deepEqual(read<{ page_id: string }>(w.ledger, 'SELECT page_id FROM wiki_page ORDER BY page_id'), before);
  assert.deepEqual(read<{ integrity_check: string }>(w.ledger, 'PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
  assert.deepEqual(read(w.ledger, 'PRAGMA foreign_key_check'), []);

  // Every uncovered row is sealed with its content: RPO 0, whatever happens next.
  const journal = readdirSync(join(migrationRoot(w), 'journal'));
  assert.equal(journal.length, 2);
  const bodies = journal.map((file) => (JSON.parse(readFileSync(join(migrationRoot(w), 'journal', file), 'utf8')) as { body: string }).body);
  assert.equal(bodies.includes('# A\n\n离线迁移没跑过的正文\n'), true, '未覆盖提案的正文必须封存下来');
  const audit = read<{ action: string; detail_json: string }>(w.ledger, `SELECT action, detail_json FROM change WHERE actor = 'migration' ORDER BY rowid`);
  assert.deepEqual(audit.map(({ action }) => action), ['migration.wiki_v66', 'migration.wiki_v66_warning']);
  assert.deepEqual(JSON.parse(audit[0]!.detail_json), {
    original: 2, pushed: 0, handled: 2, redacted: 0, commits: 0, grants: 3, vaults: 1, sealed_without_publish: 2,
    // The directory's own name, not this machine's absolute path: the row is comparable across
    // ledgers and outlives the layout that wrote it.
    journal: 'wiki-migration-v66',
  });
});

test('an empty v65 ledger upgrades silently, with no journal directory left behind', (t) => {
  const w = makeWorld(t);
  new Db(w.ledger, false, {}, { log: () => {} }).close();
  assert.equal(verifySnapshot(w.ledger).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(existsSync(migrationRoot(w)), false, '没有提案就不该留下迁移目录');
  assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM change WHERE actor = 'migration'`)[0]!.n, 1);
});

test('a fresh v66 ledger and a migrated one have the same tables and indexes', (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'p-a', path: 'env/a.md' });
  addProposal(w, { id: 'p-b', path: 'playbooks/b.md' });
  new Db(w.ledger, false, {}, { log: () => {} }).close();
  const fresh = join(w.dir, 'fresh.db');
  new Db(fresh, false, {}, { log: () => {} }).close();
  for (const table of ['wiki_vault', 'wiki_grant', 'wiki_page', 'wiki_commit']) {
    assert.equal(tableLayout(w.ledger, table), tableLayout(fresh, table), `${table} 的列布局必须和新建库一致`);
  }
  // The one DDL text is spliced into the new-ledger schema, so the migrated table cannot drift from
  // the fresh one it has to be identical to.
  const committed = read<{ sql: string }>(w.ledger, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wiki_commit'`)[0]!.sql;
  const freshSql = read<{ sql: string }>(fresh, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wiki_commit'`)[0]!.sql;
  assert.equal(committed, freshSql);
  for (const column of ['vault_id', 'commit_sha', 'parent_sha', 'at', 'actor_ref', 'origin', 'operation_key', 'reverts_sha', 'summary', 'paths_json']) {
    assert.equal(committed.includes(column), true, column);
  }
  // `sqlite_master.sql` keeps the statement text without its trailing semicolon, so the fresh one
  // must be the CREATE TABLE statement of the one authoritative text.
  const declared = WIKI_COMMIT_DDL.slice(WIKI_COMMIT_DDL.indexOf('('), WIKI_COMMIT_DDL.indexOf(')') + 1).replace(/\s+/g, ' ');
  assert.deepEqual(freshSql.slice(freshSql.indexOf('('), freshSql.indexOf(')') + 1).replace(/\s+/g, ' '), declared);
  for (const index of ['wiki_commit_by_time', 'wiki_commit_by_operation']) {
    assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?`, index)[0]!.n, 1);
  }
});

test('--dry-run enumerates every proposal in the mandated order and touches neither store', async (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'p-1', path: 'playbooks/b.md', created_at: '2026-12-20T00:00:02.000Z' });
  addProposal(w, { id: 'p-2', path: 'env/a.md', created_at: '2026-12-20T00:00:01.000Z' });
  addProposal(w, { id: 'p-3', path: 'env/c.md', status: 'stale', created_at: '2026-12-20T00:00:03.000Z' });
  const report = await planV66Migration({ dbPath: w.ledger, log: () => {} });

  assert.equal(report.status, 'planned');
  assert.equal(report.dry_run, true);
  assert.equal(report.accounting.original, 3);
  // (vault_id, path, created_at, id).
  assert.deepEqual(report.listing.map((row) => [row.path, row.outcome]), [
    ['env/a.md', 'commit'], ['env/c.md', 'disposition'], ['playbooks/b.md', 'commit'],
  ]);
  const refs = report.listing.map((row) => row.ref);
  assert.equal(refs.every((ref) => ref.startsWith('v65-proposal:') && ref.length === 'v65-proposal:'.length + 20), true);
  assert.equal(new Set(refs).size, 3);
  assert.equal(JSON.stringify(report).includes('p-1'), false, '报告只给匿名引用，不给提案 id');
  assert.equal(report.blocked, null);
  // Neither store moved: no journal, same ledger version, same Git state.
  assert.deepEqual(read<{ id: string }>(w.ledger, 'SELECT id FROM wiki_proposal ORDER BY vault_id, path, created_at, id').map((row) => row.id).sort(), ['p-1', 'p-2', 'p-3']);
  assert.equal(verifySnapshot(w.ledger).get('schema_version'), '65');
  assert.equal(existsSync(migrationRoot(w)), false);
  assert.equal(git(w.repo, ['rev-parse', 'HEAD']), w.head);
  assert.equal(git(w.repo, ['status', '--porcelain', '--untracked-files=all']), '');
  // A plan describes the ledger that is still there: the version it reports is v65, not the one it
  // would install, and it converged nothing.
  assert.equal(report.schema_version, '65');
  assert.equal(report.from_schema_version, '65');
  assert.deepEqual(report.convergence, []);
});

test('the run carries authorized pending proposals into Git, refuses the rest, and the accounting closes', async (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'a-1', path: 'env/a.md', created_at: '2026-12-20T00:00:01.000Z', content: '# A\n\n第一次改\n' });
  addProposal(w, { id: 'a-2', path: 'env/a.md', created_at: '2026-12-20T00:00:02.000Z', content: '# A\n\n第二次也改\n' });
  addProposal(w, { id: 'b-1', path: 'playbooks/b.md', created_at: '2026-12-20T00:00:03.000Z', content: '# B\n\n跨页改\n' });
  addProposal(w, { id: 'c-1', path: 'env/c.md', created_at: '2026-12-20T00:00:04.000Z', content: '# C\n\n我会过期\n' });
  addProposal(w, { id: 'lock-1', path: 'env/locked.md', created_at: '2026-12-20T00:00:05.000Z', content: '# 锁定\n\n## My Notes\n\n这一段被改了\n' });
  addProposal(w, { id: 'secret-1', path: 'env/secret.md', created_at: '2026-12-20T00:00:06.000Z', content: `# 秘密\n\n${SECRET}\n` });
  addProposal(w, { id: 'ghost-1', path: 'env/ghost.md', created_at: '2026-12-20T00:00:07.000Z', base_commit: 'f'.repeat(40) });
  addProposal(w, { id: 'file-1', path: 'env/notmarkdown.txt', created_at: '2026-12-20T00:00:08.000Z' });
  addProposal(w, { id: 'auth-1', path: 'env/a.md', project_id: 's', created_at: '2026-12-20T00:00:09.000Z' });
  addProposal(w, { id: 'cross-1', path: 'projects/q/other.md', project_id: 'p', created_at: '2026-12-20T00:00:10.000Z' });
  addProposal(w, { id: 'applied-1', path: 'env/done.md', status: 'applied', applied_commit: w.head, created_at: '2026-12-20T00:00:11.000Z' });
  addProposal(w, { id: 'applied-2', path: 'env/miss.md', status: 'applied', applied_commit: 'e'.repeat(40), created_at: '2026-12-20T00:00:12.000Z' });
  addProposal(w, { id: 'stale-1', path: 'env/stale.md', status: 'stale', created_at: '2026-12-20T00:00:13.000Z' });
  addProposal(w, { id: 'rejected-1', path: 'env/rej.md', status: 'rejected', created_at: '2026-12-20T00:00:14.000Z' });
  // Another writer moved env/c.md after c-1 was proposed: the base it froze is no longer the page.
  foreignCommit(w, 'env/c.md', '# C\n\n别人改过了\n');

  const report = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(report.status, 'done');
  assert.equal(report.accounting.original, 14);
  assert.equal(report.accounting.pushed, 2, '跨页的两条 pending 提案应已推送');
  assert.equal(report.accounting.handled, 4, '四条原状态处置');
  assert.equal(report.accounting.redacted, 8, '冲突、护栏、对象缺失、路径非法、授权不明、跨项目房间');
  assert.equal(report.accounting.pushed + report.accounting.handled + report.accounting.redacted, report.accounting.original);

  const byKey = new Map(report.listing.map((row) => [`${row.path}:${row.created_at}`, row]));
  const row = (key: string) => byKey.get(key)!;
  assert.equal(row('env/a.md:2026-12-20T00:00:01.000Z').outcome, 'commit');
  assert.equal(row('env/a.md:2026-12-20T00:00:01.000Z').pushed, true);
  assert.equal(row('playbooks/b.md:2026-12-20T00:00:03.000Z').outcome, 'commit');
  assert.equal(row('env/a.md:2026-12-20T00:00:02.000Z').outcome, 'conflict', '同一页第二条旧基准必须判冲突');
  assert.match(row('env/a.md:2026-12-20T00:00:02.000Z').detail!, /已被改动|同一路径/);
  assert.equal(row('env/c.md:2026-12-20T00:00:04.000Z').outcome, 'conflict', '页面被改过必须判冲突');
  assert.match(row('env/c.md:2026-12-20T00:00:04.000Z').detail!, /已被改动/);
  assert.equal(row('env/locked.md:2026-12-20T00:00:05.000Z').outcome, 'guardrail_human_lock');
  assert.equal(row('env/secret.md:2026-12-20T00:00:06.000Z').outcome, 'guardrail_credential');
  assert.equal(row('env/ghost.md:2026-12-20T00:00:07.000Z').outcome, 'missing_object');
  assert.equal(row('env/notmarkdown.txt:2026-12-20T00:00:08.000Z').outcome, 'illegal_path');
  assert.equal(row('env/a.md:2026-12-20T00:00:09.000Z').outcome, 'unknown_authorization', '没有授权就不得提交');
  assert.equal(row('projects/q/other.md:2026-12-20T00:00:10.000Z').outcome, 'unknown_authorization', '跨项目房间永远不可写');
  assert.match(row('projects/q/other.md:2026-12-20T00:00:10.000Z').detail!, /跨项目房间/);
  assert.equal(row('env/done.md:2026-12-20T00:00:11.000Z').outcome, 'disposition');
  assert.equal(row('env/done.md:2026-12-20T00:00:11.000Z').applied_commit_reachable, true);
  assert.equal(row('env/miss.md:2026-12-20T00:00:12.000Z').applied_commit_reachable, false, 'applied 的可达性要顺查');
  assert.equal(row('env/stale.md:2026-12-20T00:00:13.000Z').disposition, 'stale');
  assert.equal(row('env/rej.md:2026-12-20T00:00:14.000Z').disposition, 'rejected');

  // Only pending rows committed; the remote really holds the tip; the earlier commit is on top of
  // the foreign one.
  const localHead = git(w.repo, ['rev-parse', 'HEAD']);
  assert.equal(git(w.remote, ['rev-parse', 'main']), localHead);
  assert.equal(git(w.repo, ['rev-list', '--count', 'HEAD']), '4');
  const commits = read<{ commit_sha: string; operation_key: string; summary: string; paths_json: string }>(w.ledger,
    'SELECT commit_sha, operation_key, summary, paths_json FROM wiki_commit ORDER BY commit_sha');
  assert.equal(commits.length, 2);
  assert.deepEqual(commits.map((each) => JSON.parse(each.paths_json)[0]).sort(), ['env/a.md', 'playbooks/b.md']);
  assert.deepEqual(commits.map((each) => each.summary).sort(), ['标题 env/a.md', '标题 playbooks/b.md']);
  for (const commit of commits) assert.equal(commit.operation_key.startsWith('v65-proposal:'), true);
  // The vault's own page index is untouched: the migration does not rewrite it.
  assert.equal(read(w.ledger, 'SELECT page_id FROM wiki_page').length, PAGES.length);

  // No credential, no body and no redacted content is printed anywhere the operator reads.
  const reportText = JSON.stringify(report);
  assert.equal(reportText.includes(SECRET), false, '报告绝不能出现凭据');
  assert.equal(reportText.includes('## My Notes'), false);
  assert.equal(reportText.includes('别人改过了'), false);
  const archive = readdirSync(join(migrationRoot(w), 'archive'));
  assert.equal(archive.length, 8);
  for (const file of archive) {
    const text = readFileSync(join(migrationRoot(w), 'archive', file), 'utf8');
    assert.equal(text.includes(SECRET), false, '脱敏档案绝不能出现凭据');
    const entry = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'blob_digest', 'body_sha256', 'detail', 'kind', 'ref', 'snapshot']);
    assert.equal(String(entry.ref).startsWith('v65-proposal:'), true);
    assert.equal(String(entry.snapshot).startsWith('journal/'), true);
    assert.equal(String(entry.ref).includes('env/'), false, '档案只有匿名引用，没有路径');
  }
  assert.equal(readdirSync(join(migrationRoot(w), 'journal')).length, 14);

  // Owner-only modes, as the brief requires for the archive and its parent directories.
  if (process.platform !== 'win32') {
    assert.equal(fileMode(migrationRoot(w)), 0o700);
    assert.equal(fileMode(join(migrationRoot(w), 'journal')), 0o700);
    assert.equal(fileMode(join(migrationRoot(w), 'archive')), 0o700);
    for (const file of readdirSync(join(migrationRoot(w), 'journal'))) assert.equal(fileMode(join(migrationRoot(w), 'journal', file)), 0o600, file);
    for (const file of archive) assert.equal(fileMode(join(migrationRoot(w), 'archive', file)), 0o600, file);
  }

  // The report states per grant what happened to the retired whole-vault right.
  const grantOf = (project: string) => report.grants.find((grant) => grant.project_id === project)!;
  assert.deepEqual(grantOf('p').write_path_prefixes, []);
  assert.equal(grantOf('p').outcome, 'whole_vault_right_retired');
  assert.deepEqual(grantOf('q').write_path_prefixes, []);
  assert.equal(grantOf('q').outcome, 'read_only');
  assert.deepEqual(grantOf('r').write_path_prefixes, ['env/', 'projects/r/']);
  assert.deepEqual(grantOf('r').corrections, ['跨项目房间前缀已丢弃：projects/q/']);

  // The human-readable form carries the anonymous references and never a body.
  const lines = formatV66MigrationReport(report);
  assert.equal(lines.some((line) => line.includes(SECRET)), false);
  assert.equal(lines.some((line) => line.includes('## My Notes')), false);
  assert.equal(lines.some((line) => line.includes('对账：已推送 2')), true);
  assert.equal(lines.some((line) => line.includes('v65-proposal:')), true, '人读的清单也只给匿名引用');
  assert.equal(verifySnapshot(w.ledger).get('schema_version'), String(SCHEMA_VERSION));
});

test('a local-only vault keeps its pending row, or commits locally only with the explicit flag', async (t) => {
  const kept = makeWorld(t, { remote: false });
  addProposal(kept, { id: 'local-1', path: 'env/a.md', content: '# A\n\n仅本地的正文\n' });
  const report = await runV66Migration({ dbPath: kept.ledger, log: () => {} });
  assert.equal(report.status, 'done');
  assert.equal(report.accounting.pushed, 0);
  assert.equal(report.accounting.handled, 1);
  assert.equal(report.listing[0]!.outcome, 'pending_disposition');
  assert.equal(report.listing[0]!.commit, null);
  assert.equal(git(kept.repo, ['rev-parse', 'HEAD']), kept.head, '没有显式标志就不许本地提交');
  const sealed = readdirSync(join(migrationRoot(kept), 'journal'));
  assert.equal((JSON.parse(readFileSync(join(migrationRoot(kept), 'journal', sealed[0]!), 'utf8')) as { body: string }).body, '# A\n\n仅本地的正文\n');

  const allowed = makeWorld(t, { remote: false });
  addProposal(allowed, { id: 'local-2', path: 'env/a.md', content: '# A\n\n显式允许的本地提交\n' });
  const local = await runV66Migration({ dbPath: allowed.ledger, log: () => {}, localOnly: true });
  assert.equal(local.status, 'done');
  assert.equal(local.accounting.local, 1);
  assert.equal(local.accounting.pushed, 0);
  assert.equal(local.listing[0]!.outcome, 'local_commit');
  assert.equal(local.listing[0]!.commit !== null, true);
  assert.equal(local.listing[0]!.remote_ref, null);
  assert.notEqual(git(allowed.repo, ['rev-parse', 'HEAD']), allowed.head);
  assert.equal(git(allowed.repo, ['show', 'HEAD:env/a.md']), '# A\n\n显式允许的本地提交');
});

test('an unreachable remote aborts at the v65 ledger with the journal kept and wiki_proposal intact', async (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'gone-1', path: 'env/a.md' });
  addProposal(w, { id: 'gone-2', path: 'env/c.md', status: 'stale' });
  using conn = new DatabaseSync(w.ledger);
  conn.prepare('UPDATE wiki_vault SET remote_url = ? WHERE id = ?').run(pathToFileURL(join(w.dir, 'gone.git')).href, 'v');

  const aborted = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(aborted.status, 'aborted');
  assert.match(aborted.blocked!.reason, /远端不可达/);
  assert.equal(aborted.accounting.pushed, 0);
  assert.equal(aborted.accounting.handled, 2);
  // The table is intact, no commit was made, and the marker is on disk.
  assert.equal(verifySnapshot(w.ledger).get('schema_version'), '65');
  assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM wiki_proposal`)[0]!.n, 2);
  assert.equal(existsSync(join(migrationRoot(w), 'blocked.json')), true);
  assert.equal(git(w.repo, ['rev-parse', 'HEAD']), w.head);
  assert.equal(readdirSync(join(migrationRoot(w), 'journal')).length, 2, '中止也要把正文封存下来');
  // A later service start must refuse the step, never drop the table behind the operator's back.
  assert.throws(() => new Db(w.ledger, false, {}, { log: () => {} }), /中止|migrate-v66/);
  assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM wiki_proposal`)[0]!.n, 2);

  // Fixing the remote and rerunning finishes the job.
  conn.prepare('UPDATE wiki_vault SET remote_url = ? WHERE id = ?').run(w.url, 'v');
  const done = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(done.status, 'done');
  assert.equal(done.accounting.pushed, 1);
  assert.equal(done.blocked, null);
  assert.equal(existsSync(join(migrationRoot(w), 'blocked.json')), false);
  assert.equal(done.listing.find((each) => each.status === 'pending')!.pushed, true);
});

test('a refused push aborts, and a crash before the ledger commit is claimed by a rerun', async (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'push-1', path: 'env/a.md' });
  // A destination that answers reads but refuses the update: its branch is checked out.
  const nonBare = join(w.dir, 'nonbare');
  git(w.dir, ['clone', '-q', w.remote, nonBare]);
  git(nonBare, ['checkout', '-q', 'main']);
  using conn = new DatabaseSync(w.ledger);
  conn.prepare('UPDATE wiki_vault SET remote_url = ? WHERE id = ?').run(pathToFileURL(nonBare).href, 'v');
  const refused = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(refused.status, 'aborted');
  assert.match(refused.blocked!.reason, /推送失败/);
  assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM wiki_proposal`)[0]!.n, 1);
  const localCommit = git(w.repo, ['rev-parse', 'HEAD']);
  assert.notEqual(localCommit, w.head, '推送失败时本地提交仍保留，重跑可以认领');

  // With a reachable destination the crash point is the ledger step's own commit: the Git work is
  // done and pushed, and the process dies before the transaction installs v66.
  conn.prepare('UPDATE wiki_vault SET remote_url = ? WHERE id = ?').run(w.url, 'v');
  class Crash extends Error {}
  await assert.rejects(
    () => runV66Migration({ dbPath: w.ledger, log: () => {}, hooks: { beforeMigrationCommit(from) { if (from === 65) throw new Crash('injected'); } } }),
    Crash,
  );
  assert.equal(verifySnapshot(w.ledger).get('schema_version'), '65');
  assert.equal(read<{ n: number }>(w.ledger, `SELECT count(*) AS n FROM wiki_proposal`)[0]!.n, 1);
  const headAfterCrash = git(w.repo, ['rev-parse', 'HEAD']);
  assert.equal(git(w.remote, ['rev-parse', 'main']), headAfterCrash, '崩溃前推送与远端核验已经完成');
  assert.deepEqual(read(w.ledger, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wiki_commit'`), [], '账本还没安装 v66');

  const rerun = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(rerun.status, 'done');
  assert.equal(rerun.accounting.pushed, 1);
  assert.equal(rerun.listing[0]!.commit, headAfterCrash, '重跑必须认领已有提交，绝不重复提交');
  assert.equal(git(w.repo, ['rev-parse', 'HEAD']), headAfterCrash);
  assert.equal(git(w.repo, ['rev-list', '--count', 'HEAD']), '2', '只有一笔迁移提交，没有第二笔');
  const rows = read<{ commit_sha: string; operation_key: string; parent_sha: string }>(w.ledger, 'SELECT commit_sha, operation_key, parent_sha FROM wiki_commit');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.commit_sha, headAfterCrash);
  assert.equal(rows[0]!.operation_key.startsWith('v65-proposal:'), true);
  // A claimed commit still has to say which commit it extends: the audit row is how a commit is
  // placed in history, and this run read the parent back from the object rather than from the
  // journal write the crash lost.
  const realParent = git(w.repo, ['rev-parse', '--verify', '--quiet', `${headAfterCrash}^1`]);
  assert.match(realParent, /^[0-9a-f]{40}$/, '这个提交不是根提交');
  assert.equal(rows[0]!.parent_sha, realParent, '认领已有提交也要记下它真实的父提交');
});

test('a crash on the ledger transaction leaves a ledger the next open finishes, and a v64 fixture reaches v66', (t) => {
  // The chain of steps does not stop at the one this file owns: a v64 fixture must land on v66 and
  // keep the v65 run columns the earlier step added.
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v66-chain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'ledger.db');
  {
    using db = new DatabaseSync(path);
    db.exec(readFileSync(new URL('./fixtures/ledger/schema-v64.sql', import.meta.url), 'utf8'));
    db.prepare("INSERT INTO setting VALUES ('s', ?, 'schema_version', '64')").run(AT);
  }
  class Crash extends Error {}
  assert.throws(
    () => new Db(path, false, { beforeMigrationCommit(from) { if (from === 65) throw new Crash('injected'); } }, { log: () => {} }),
    Crash,
  );
  assert.equal(verifySnapshot(path).get('schema_version'), '65');
  assert.equal(hasColumn(path, 'wiki_commit', 'commit_sha'), false);
  new Db(path, false, {}, { log: () => {} }).close();
  assert.equal(verifySnapshot(path).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(hasColumn(path, 'wiki_grant', 'write_path_prefixes_json'), true);
  assert.equal(hasColumn(path, 'wiki_vault', 'auto_push'), false);
  assert.equal(hasColumn(path, 'run', 'role_id'), true);
});

test('the run converges the page index and the published pointers before it reports done', async (t) => {
  // The failure this guards: the ledger step drops `wiki_proposal` and the migration's own commits
  // land in Git, but a vault's page index and its `published_commit` are the service's own state
  // (`service/wiki.ts`), so a run that returned `done` without converging would leave the default
  // read — and search, which is built from the same index — answering the pre-migration tree until
  // a patrol happened to run, six hours by default (`service/settings.ts`).
  const w = makeWorld(t);
  addProposal(w, { id: 'conv-1', path: 'env/a.md', content: '# A\n\n收敛后的正文\n' });
  const report = await runV66Migration({ dbPath: w.ledger, log: () => {} });

  assert.equal(report.status, 'done');
  // A success reports the version that is on disk, and says which one it started from.
  assert.equal(report.schema_version, String(SCHEMA_VERSION));
  assert.equal(report.from_schema_version, '65');
  assert.equal(report.schema_version, verifySnapshot(w.ledger).get('schema_version'), '回执的版本必须就是账本里的版本');
  const head = git(w.repo, ['rev-parse', 'HEAD']);
  assert.notEqual(head, w.head, '提案已经提交');
  assert.deepEqual(report.convergence, [{
    vault_id: 'v', repo_path: w.repo, commit: head, index_pages: PAGES.length,
    published_before: w.head, push_recorded: true, action: 'converged', detail: null,
  }]);
  const vault = read<{ published_commit: string; last_pushed_commit: string; sync_error: string | null }>(w.ledger,
    'SELECT published_commit, last_pushed_commit, sync_error FROM wiki_vault WHERE id = ?', 'v')[0]!;
  assert.equal(vault.published_commit, head, '发布指针收敛到这次核验过的提交');
  assert.equal(vault.last_pushed_commit, head, '有远端且推送核验过，推送回执也写下来');
  assert.equal(vault.sync_error, null);

  // No `syncVault`, no patrol: the default read path a project actually uses has to answer the new
  // tree, and the search the tools run has to find its text.
  const { openLedger } = await import('../service/ledger.ts');
  const ledger = openLedger(w.ledger, { log: () => {} });
  try {
    const page = await ledger.wiki.readPage('v', 'env/a');
    assert.match(page.body, /收敛后的正文/);
    assert.equal(page.commit_sha, head);
    assert.equal(ledger.wiki.getVault('v').published_commit, head);
    assert.equal(ledger.wiki.searchPages({ query: '收敛后的正文' }).length > 0, true, '索引收敛了，检索才找得到');
  } finally {
    ledger.close();
  }
});

test('an interrupted convergence is finished by a rerun, and a settled rerun writes nothing', async (t) => {
  const w = makeWorld(t);
  addProposal(w, { id: 'tail-1', path: 'env/a.md', content: '# A\n\n收尾\n' });
  await runV66Migration({ dbPath: w.ledger, log: () => {} });
  const head = git(w.repo, ['rev-parse', 'HEAD']);

  // The window the rerun has to cover: the ledger is at v66, the commit is made and pushed, and the
  // process died before the index and the pointers caught up — which is exactly the state the ledger
  // step alone leaves behind.
  {
    using conn = new DatabaseSync(w.ledger);
    conn.prepare("UPDATE wiki_vault SET published_commit = ?, last_pushed_commit = NULL WHERE id = 'v'").run(w.head);
    const original = PAGES.find((page) => page.path === 'env/a.md')!;
    conn.prepare("UPDATE wiki_page SET body = ?, content_sha256 = ?, commit_sha = ? WHERE vault_id = 'v' AND path = 'env/a.md'")
      .run(original.content, createHash('sha256').update(original.content, 'utf8').digest('hex'), w.head);
  }
  const interrupted = ledgerBytes(w.ledger);
  const rerun = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(rerun.status, 'done', '收尾没做完的重跑要补齐，而不是报 already_migrated');
  assert.equal(rerun.schema_version, String(SCHEMA_VERSION));
  assert.deepEqual(rerun.convergence.map((entry) => entry.action), ['converged']);
  const tail = read<{ published_commit: string; last_pushed_commit: string }>(w.ledger,
    'SELECT published_commit, last_pushed_commit FROM wiki_vault WHERE id = ?', 'v')[0]!;
  assert.deepEqual([tail.published_commit, tail.last_pushed_commit], [head, head]);
  assert.equal(read<{ commit_sha: string }>(w.ledger, "SELECT commit_sha FROM wiki_page WHERE path = 'env/a.md'")[0]!.commit_sha, head, '页面索引也补到新提交');
  assert.equal(git(w.repo, ['rev-list', '--count', 'HEAD']), '2', '补齐收尾不再产生提交');
  assert.notEqual(ledgerBytes(w.ledger), interrupted, '补齐收尾确实写了该写的');

  // Everything agrees now: a rerun writes nothing at all and says so.
  const settled = ledgerBytes(w.ledger);
  const again = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(again.status, 'already_migrated');
  assert.equal(again.schema_version, String(SCHEMA_VERSION));
  assert.deepEqual(again.convergence.map((entry) => entry.action), ['already_converged']);
  assert.equal(ledgerBytes(w.ledger), settled, '已收敛时的重跑零写入：账本一个字节都不动');
});

test('a vault mounted on every project lets a project without a grant write its own room, and nothing else', async (t) => {
  // The failure this guards: the migration takes a project's identity only from a `wiki_grant` row
  // and refuses without one, while v65 let an `all_projects` vault's own-room rule authorize that
  // project's own room without a grant. Widening it the other way is the failure too: a shared
  // directory, another project's room and a project that no longer exists all stay refused.
  const w = makeWorld(t);
  addProposal(w, { id: 'own-1', path: 'projects/s/own.md', project_id: 's', content: '# 自有房间\n\n新的正文\n' });
  addProposal(w, { id: 'shared-1', path: 'env/a.md', project_id: 's', content: '# A\n\n无授权改共享\n' });
  addProposal(w, { id: 'cross-1', path: 'projects/q/other.md', project_id: 's', content: '# Q\n\n别人的房间\n' });
  addProposal(w, { id: 'ghost-1', path: 'projects/ghost/place.md', project_id: 'ghost' }, { unguarded: true });
  const report = await runV66Migration({ dbPath: w.ledger, log: () => {} });

  assert.equal(report.status, 'done');
  const byPath = new Map(report.listing.map((row) => [row.path, row]));
  const own = byPath.get('projects/s/own.md')!;
  assert.equal(own.outcome, 'commit', '默认挂载下自有房间不需要显式 grant');
  assert.equal(own.pushed, true);
  assert.equal(own.authorized, true);
  assert.equal(git(w.repo, ['show', 'HEAD:projects/s/own.md']), '# 自有房间\n\n新的正文');
  const shared = byPath.get('env/a.md')!;
  assert.equal(shared.outcome, 'unknown_authorization', '共享目录仍要显式授权');
  assert.equal(shared.authorized, false);
  const cross = byPath.get('projects/q/other.md')!;
  assert.equal(cross.outcome, 'unknown_authorization', '别人的房间永远不可写');
  assert.match(cross.detail!, /跨项目房间/);
  const ghost = byPath.get('projects/ghost/place.md')!;
  assert.equal(ghost.outcome, 'unknown_authorization', '项目不存在就不能写');
  assert.match(ghost.detail!, /项目已不存在/);
  // Every refusal is sealed as redacted evidence, and the one that passed is not.
  assert.deepEqual([report.accounting.pushed, report.accounting.handled, report.accounting.redacted], [1, 0, 3]);
  assert.equal(readdirSync(join(migrationRoot(w), 'archive')).length, 3);
  assert.equal(git(w.repo, ['rev-list', '--count', 'HEAD']), '2', '只有一条授权通过的提交');
});

test('a proposal with no project is authorized only when the console submitted it', async (t) => {
  // The failure this guards: v65's approval entrance refused a proposal with no project unless the
  // console had submitted it ("该提议没有可核实的项目写权限"), because a row with no project has no
  // write right to check it against — and the migration authorized every one of them. The
  // `ON DELETE SET NULL` foreign key is how such a row appears: deleting a project blanked its
  // pending proposals' `project_id` and left `source` alone.
  const w = makeWorld(t);
  addProposal(w, { id: 'no-project-1', path: 'env/a.md', project_id: null, source: 'worker', content: '# A\n\n没有项目\n' });
  addProposal(w, { id: 'console-1', path: 'playbooks/b.md', project_id: null, source: 'console', content: '# B\n\n控制台写的\n' });
  const report = await runV66Migration({ dbPath: w.ledger, log: () => {} });

  assert.equal(report.status, 'done');
  const byPath = new Map(report.listing.map((row) => [row.path, row]));
  const refused = byPath.get('env/a.md')!;
  assert.equal(refused.outcome, 'unknown_authorization', '没有项目的非控制台提案不给写');
  assert.equal(refused.authorized, false);
  assert.match(refused.detail!, /没有可核实的写权限/);
  const allowed = byPath.get('playbooks/b.md')!;
  assert.equal(allowed.outcome, 'commit', '控制台提的没有项目的提案按 v65 规则通过');
  assert.equal(allowed.pushed, true);
  assert.equal(git(w.repo, ['show', 'HEAD:playbooks/b.md']), '# B\n\n控制台写的');
  assert.equal(readdirSync(join(migrationRoot(w), 'archive')).length, 1, '只有被拒的那条脱敏留证');
});

test('a rerun never rolls back a vault that has published past the migration', async (t) => {
  // The failure this guards: the convergence took its target from the migration's own record and read
  // "the pointer is not my commit" as "the pointer is behind", so a vault that had published normally
  // after the migration had its `published_commit`, its push receipt and its page index rolled back to
  // the migration's commit — and the pages published since left the default read and the search.
  const w = makeWorld(t);
  addProposal(w, { id: 'roll-1', path: 'env/a.md', content: '# A\n\n迁移时的正文\n' });
  const migrated = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(migrated.status, 'done');
  const target = migrated.convergence[0]!.commit;
  assert.equal(git(w.repo, ['rev-parse', 'HEAD']), target);

  // The ordinary life of a vault afterwards: the owner writes another page through the service, and
  // it is pushed.
  const published = await (async (): Promise<string> => {
    const { openLedger } = await import('../service/ledger.ts');
    const ledger = openLedger(w.ledger, { log: () => {} });
    try {
      const written = await ledger.wiki.submitUpdate({
        vault_id: 'v', path: 'projects/p/later.md', project_id: 'p',
        new_content: '# 后来的页面\n\n迁移之后写的\n', proposed_by: 'owner', source: 'console',
      }, { actor: 'owner' });
      await ledger.wiki.pushVault('v', { actor: 'owner' });
      return written.commit;
    } finally {
      ledger.close();
    }
  })();
  assert.notEqual(published, target);
  assert.equal(git(w.repo, ['rev-parse', 'HEAD']), published, '两步都落在新提交上');
  const pointers = () => read<{ published_commit: string; last_pushed_commit: string | null }>(w.ledger,
    'SELECT published_commit, last_pushed_commit FROM wiki_vault WHERE id = ?', 'v')[0]!;
  assert.deepEqual([pointers().published_commit, pointers().last_pushed_commit], [published, published]);

  // A rerun has nothing left to do: this vault is past the migration's commit, not behind it. The
  // ledger is compared before anything else opens it: a read-only connection to a WAL database
  // creates its `-shm`, which is the reader's own side effect and not the run's.
  const settled = ledgerBytes(w.ledger);
  const again = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(ledgerBytes(w.ledger), settled, '没有欠账的重跑一个字节都不写');
  assert.equal(again.status, 'already_migrated');
  assert.deepEqual(again.convergence.map((entry) => entry.action), ['already_converged']);
  assert.equal(again.convergence[0]!.index_pages, PAGES.length + 1, '已收敛的报告也要给真实页数');
  assert.deepEqual([pointers().published_commit, pointers().last_pushed_commit], [published, published], '绝不回拨');

  // And the default read and the search still answer the later page.
  const { openLedger } = await import('../service/ledger.ts');
  const reading = openLedger(w.ledger, { log: () => {} });
  try {
    const page = await reading.wiki.readPage('v', 'projects/p/later');
    assert.match(page.body, /迁移之后写的/);
    assert.equal(page.commit_sha, published);
    assert.equal(reading.wiki.searchPages({ query: '迁移之后写的' }).length > 0, true);
  } finally {
    reading.close();
  }

  // A receipt rolled back on its own — the receipt behind while the publication is ahead — is not an
  // excuse to move anything else either.
  {
    using conn = new DatabaseSync(w.ledger);
    conn.prepare('UPDATE wiki_vault SET last_pushed_commit = ? WHERE id = ?').run(target, 'v');
  }
  const receiptBehind = ledgerBytes(w.ledger);
  const afterReceipt = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(ledgerBytes(w.ledger), receiptBehind, '不欠账就一个字节都不写');
  assert.equal(afterReceipt.status, 'already_migrated');
  assert.deepEqual(afterReceipt.convergence.map((entry) => entry.action), ['already_converged']);
  assert.equal(pointers().published_commit, published, '发布指针不因为回执落后而倒退');
  assert.equal(read<{ commit_sha: string }>(w.ledger, "SELECT commit_sha FROM wiki_page WHERE path = 'projects/p/later.md'")[0]!.commit_sha,
    published, '页面索引也不倒退');
});

test('a push receipt is only restored for the destination the journal verified', async (t) => {
  // The failure this guards: the journal said "pushed", and the convergence carried that receipt to
  // whatever remote the vault names today — so a vault rebound to another remote would claim a push
  // nobody verified against it.
  const w = makeWorld(t);
  addProposal(w, { id: 'scope-1', path: 'env/a.md', content: '# A\n\n作用域\n' });
  const migrated = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  const target = migrated.convergence[0]!.commit;
  const vault = () => read<{ last_pushed_commit: string | null }>(w.ledger,
    'SELECT last_pushed_commit FROM wiki_vault WHERE id = ?', 'v')[0]!;

  // The control: the vault still names the destination the push was verified against, so the receipt
  // the ledger lost is restored from the journal's proof.
  {
    using conn = new DatabaseSync(w.ledger);
    conn.prepare("UPDATE wiki_vault SET last_pushed_commit = NULL WHERE id = 'v'").run();
  }
  const restored = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(restored.status, 'done');
  assert.deepEqual(restored.convergence.map((entry) => [entry.action, entry.push_recorded]), [['converged', true]]);
  assert.equal(vault().last_pushed_commit, target);

  // The same state after a rebind: the old proof says nothing about the new destination, so no
  // receipt is invented for it.
  const elsewhere = join(w.dir, 'elsewhere.git');
  git(w.dir, ['init', '--bare', '-q', elsewhere]);
  {
    using conn = new DatabaseSync(w.ledger);
    conn.prepare("UPDATE wiki_vault SET last_pushed_commit = NULL, remote_url = ? WHERE id = 'v'").run(pathToFileURL(elsewhere).href);
  }
  const rebound = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(rebound.status, 'already_migrated', '换远端不改索引，也没有回执可写');
  assert.deepEqual(rebound.convergence.map((entry) => [entry.action, entry.push_recorded]), [['already_converged', false]]);
  assert.equal(vault().last_pushed_commit, null, '换了远端就不认旧 journal 的回执');
});

test('an unfinished convergence is not a success, and the CLI exits non-zero for it', async (t) => {
  // The failure this guards: a v66 ledger whose vault cannot be converged — its working copy is gone,
  // or its pointers cannot be resolved — was reported as `already_migrated` with exit code 0, so an
  // operator scripting the upgrade read success while a project's default read still answered the
  // pre-migration tree.
  const w = makeWorld(t);
  addProposal(w, { id: 'late-1', path: 'env/a.md', content: '# A\n\n还没收尾\n' });
  const migrated = await runV66Migration({ dbPath: w.ledger, log: () => {} });
  assert.equal(migrated.status, 'done');
  const target = migrated.convergence[0]!.commit;
  // An owed convergence: the pointers are back at the commit the migration started from.
  {
    using conn = new DatabaseSync(w.ledger);
    conn.prepare("UPDATE wiki_vault SET published_commit = ?, last_pushed_commit = NULL WHERE id = 'v'").run(w.head);
  }

  // The real CLI an operator runs, against a copy of this ledger: the same report, and its exit code.
  // Everything below reads and writes that copy — the CLI converges the ledger in the data directory
  // it was pointed at, which is the whole point of the command.
  const s = stage(t);
  mkdirSync(s.dataDir, { recursive: true });
  const live = join(s.dataDir, 'ledger.db');
  copyFileSync(w.ledger, live);
  const run = async (): Promise<{ code: number; report: V66MigrationReport }> => {
    const from = s.out.length;
    const code = await runCli(['wiki', 'migrate-v66', '--json'], s.cli);
    return { code, report: JSON.parse(s.out.slice(from).join('\n')) as V66MigrationReport };
  };
  const pointer = (): string | null => read<{ published_commit: string }>(live, 'SELECT published_commit FROM wiki_vault WHERE id = ?', 'v')[0]!.published_commit;

  const moved = w.repo + '.away';
  renameSync(w.repo, moved);
  try {
    const frozen = await run();
    assert.equal(frozen.code, 1, '收尾没做完就不是成功，退出码不能是 0');
    assert.equal(frozen.report.status, 'needs_convergence');
    assert.equal(frozen.report.schema_version, String(SCHEMA_VERSION), '账本版本仍如实报');
    assert.equal(frozen.report.from_schema_version, String(SCHEMA_VERSION));
    assert.deepEqual(frozen.report.convergence.map((entry) => entry.action), ['unavailable']);
    assert.match(frozen.report.warnings.join('\n'), /没能收敛/);
  } finally {
    renameSync(moved, w.repo);
  }

  // The working copy back: the owed convergence is finished and the command is a success again.
  const finished = await run();
  assert.equal(finished.code, 0, finished.report.warnings.join('\n'));
  assert.equal(finished.report.status, 'done');
  assert.deepEqual(finished.report.convergence.map((entry) => entry.action), ['converged']);
  assert.equal(pointer(), target);

  // A pointer that is *ahead* still needs Git to prove it, so a missing working copy is still owed
  // work rather than a silent success — and the ledger alone settles only the exact state.
  const published = await (async (): Promise<string> => {
    const { openLedger } = await import('../service/ledger.ts');
    const ledger = openLedger(live, { log: () => {} });
    try {
      return (await ledger.wiki.submitUpdate({
        vault_id: 'v', path: 'projects/p/later.md', project_id: 'p',
        new_content: '# 后来的页面\n\n再写一段\n', proposed_by: 'owner', source: 'console',
      }, { actor: 'owner' })).commit;
    } finally {
      ledger.close();
    }
  })();
  renameSync(w.repo, moved);
  try {
    const ahead = await run();
    assert.equal(ahead.code, 1, '指针领先也要 Git 验祖先，工作副本不在就仍是欠账');
    assert.equal(ahead.report.status, 'needs_convergence');
    assert.deepEqual(ahead.report.convergence.map((entry) => entry.action), ['unavailable']);
  } finally {
    renameSync(moved, w.repo);
  }
  const settled = await run();
  assert.equal(settled.code, 0);
  assert.equal(settled.report.status, 'already_migrated', '追认已经领先的发布，不回拨');
  assert.deepEqual(settled.report.convergence.map((entry) => entry.action), ['already_converged']);
  assert.equal(pointer(), published);
});
