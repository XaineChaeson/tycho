// Guards what one dispatch round is handed of the Wiki (docs/design/knowledge-and-skills.md
// §4.1): pages of another project's vault, or one narrowed to another project, must not appear in
// its brief; the round is pinned to the commits its grants name and to no later one; a publication
// or a deprecation while a round is running must not rewrite that round's snapshot, while the next
// round carries the new state and keeps the warm session; the brief that does not fit must fold,
// shorten or say so, never be cut silently or point at a page file that does not exist; and a
// round's open task contracts must travel with it so a consumer is told what it waits on.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import type { Account, Snapshot } from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { RunRow } from '../service/ledger.ts';
import type { WikiLimits } from '../service/wiki-limits.ts';
import { claudeTier, DISPATCH_TUNED, DONE, fixture, memoryLogins, readOnlyEverywhere, tuned, USER, type Fixture } from './helpers.ts';

const ACCOUNT: Account = { id: 't1', name: 't1', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

interface ModelPage { path: string; title: string; body: string; fields?: readonly string[]; status?: string }

function pageFile(dir: string, path: string, title: string, body: string, fields: readonly string[], status = 'active'): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), ['---', `title: ${title}`, `status: ${status}`, ...fields, '---', '', body, ''].join('\n'), 'utf8');
}

// A real repository the vault is indexed out of: there is no second way to make one.
function writeRepo(t: TestContext, pages: readonly ModelPage[]): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-wiki-dispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'test@example.test');
  for (const page of pages) pageFile(dir, page.path, page.title, page.body, page.fields ?? [], page.status);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'fixture');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}

function publishPage(dir: string, path: string, title: string, body: string, fields: readonly string[], status = 'active'): string {
  pageFile(dir, path, title, body, fields, status);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'edit');
  return git(dir, 'rev-parse', 'HEAD');
}

// A vault the project is granted, optionally pinned to the commit it reads at.
function grantVault(f: Fixture, repo: string, options: { projectId?: string; sha?: string; prefixes?: string[]; name?: string } = {}) {
  const { vault } = f.ledger.wiki.createVault({ name: options.name ?? '试跑知识库', repo_path: repo }, USER);
  f.ledger.wiki.grantProject(vault.id, {
    project_id: options.projectId ?? f.projectId,
    ...(options.sha === undefined ? {} : { pinned_commit: options.sha }),
    ...(options.prefixes === undefined ? {} : { path_prefixes: options.prefixes }),
  }, USER);
  return vault;
}

function setup(t: TestContext, limits?: () => WikiLimits) {
  const f = fixture(t);
  const launched: RunRow[] = [];
  const dispatcher = createDispatcher({ ...DISPATCH_TUNED,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    runner: {
      findMachine: async (_login, machines) => machines[0],
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
      launch: async (run) => {
        launched.push(run);
      },
      watch: async (_run, watching = {}) => {
        await new Promise<void>((resolve) => {
          if (watching.signal?.aborted) resolve();
          watching.signal?.addEventListener('abort', () => resolve());
        });
      },
    },
    logins: memoryLogins({ t1: ACCOUNT }, f.ledger),
    ...readOnlyEverywhere({ get: (id) => f.ledger.getMachine(id), list: () => f.ledger.listMachines() }),
    executors: { claude: claudeAdapter },
    ...(limits ? { wikiLimits: limits } : {}),
    intervalMs: 10,
    watchIntervalMs: 7,
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const queued = () => {
    const task = f.ledger.createTask({ projectId: f.projectId, title: '任务', goal: '目标', acceptance: '测试通过', loginId: 't1' }, USER);
    f.ledger.queueTask(task.id, USER);
    return f.task(task.id);
  };
  const snapshotOf = (run: RunRow) => JSON.parse(f.run(run.id).snapshot_json) as Snapshot;
  const finish = (run: RunRow, sessionRef: string) => {
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(run.id, 0, DONE, { sessionRef });
    f.ledger.reworkTask(run.task_id, '接着做', f.task(run.task_id).revision, USER);
  };
  return { f, dispatcher, launched, queued, snapshotOf, finish };
}

test('a round is handed its project\u2019s Wiki at the granted commits, and no other project\u2019s', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf } = setup(t);
  const other = f.ledger.createProject({ name: '别的项目', loginMode: 'all' }, USER);
  const repo = writeRepo(t, [
    { path: 'global/z.md', title: '全局页', body: 'GLOBAL_BODY', fields: ['loading: resident', 'projects: ["*"]'] },
    { path: 'domains/on.md', title: '按需页', body: 'ONDEMAND_BODY', fields: ['summary: 查表时'] },
  ]);
  const vault = grantVault(f, repo.dir, { sha: repo.sha, prefixes: ['global/', 'domains/'] });
  // A vault this project was never granted: its page is not in the round at all.
  const otherRepo = writeRepo(t, [{ path: 'global/o.md', title: '别的页', body: 'OTHER_BODY' }]);
  const otherVault = grantVault(f, otherRepo.dir, { projectId: other, sha: otherRepo.sha, name: '别的库' });
  queued();
  await dispatcher.tick();
  assert.equal(launched.length, 1);
  const snapshot = snapshotOf(launched[0]!);

  // The resident page's body is in the brief; the on-demand page is a catalog line only.
  assert.match(snapshot.wiki!.sections, /GLOBAL_BODY/);
  assert.match(snapshot.wiki!.sections, /按需页/);
  assert.doesNotMatch(snapshot.wiki!.sections, /ONDEMAND_BODY/, '按需正文不进 brief');
  assert.doesNotMatch(snapshot.wiki!.sections, /OTHER_BODY/, '别的项目的库不该出现在这一轮');
  assert.doesNotMatch(snapshot.brief, /OTHER_BODY/);

  // The round is pinned to exactly the commits its grants name.
  assert.deepEqual(snapshot.wiki!.pins.find(({ vault_id }) => vault_id === vault.id), { vault_id: vault.id, effective_commit: repo.sha });
  assert.equal(snapshot.wiki!.pins.some(({ vault_id }) => vault_id === otherVault.id), false);
  const listed = snapshot.wiki_vaults!.find(({ vault_id }) => vault_id === vault.id)!;
  assert.deepEqual(listed, { vault_id: vault.id, name: '试跑知识库', commit: repo.sha, path_prefixes: ['domains/', 'global/'] });
  assert.equal(snapshot.wiki_vaults!.some(({ vault_id }) => vault_id === otherVault.id), false);
  assert.match(snapshot.brief, /## Wiki/);
});

test('a brief that does not fit folds and says so instead of being cut or pointing at a missing page file', async (t) => {
  const limits: WikiLimits = { briefBytes: 220, snapshotBytes: 16 * 1024, entryBytes: 4096 };
  const { f, dispatcher, launched, queued, snapshotOf } = setup(t, () => limits);
  const pages: ModelPage[] = Array.from({ length: 20 }, (_unused, index) => ({
    path: `domains/topic-${index}.md`,
    title: `第 ${index} 个很长的页面标题`,
    body: '正文',
    fields: [`summary: 第 ${index} 条说明也写得挺长的，压一压目录`],
  }));
  grantVault(f, writeRepo(t, pages).dir, { prefixes: ['domains/'] });
  queued();
  await dispatcher.tick();
  const snapshot = snapshotOf(launched[0]!);
  assert.match(snapshot.wiki!.sections, /超出预算/, '目录放不下时明说被缩短');
  assert.ok(Buffer.byteLength(snapshot.wiki!.sections, 'utf8') <= limits.briefBytes, 'brief 不超过预算');
  // No dead pointer: nothing in the brief names a snapshot page file, because each round mounts
  // the Wiki MCP and reads its pages there.
  assert.equal(snapshot.wiki!.files.length, 0);
  assert.doesNotMatch(snapshot.brief, /wiki\/[0-9a-f]{64}\.md/);
});

test('a publication while a round runs leaves that snapshot frozen, and the next round reads the new commit on the same session', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf, finish } = setup(t);
  const repo = writeRepo(t, [{ path: 'global/z.md', title: '规则页', body: 'FIRST_RULE', fields: ['loading: resident', 'projects: ["*"]'] }]);
  const vault = grantVault(f, repo.dir, { prefixes: ['global/'] });
  queued();
  await dispatcher.tick();
  const old = launched[0]!;
  const before = f.run(old.id).snapshot_json;
  assert.match(snapshotOf(old).wiki!.sections, /FIRST_RULE/);

  // A new commit lands and is indexed while the round runs: the round keeps what it was given.
  const next = publishPage(repo.dir, 'global/z.md', '规则页', 'SECOND_RULE', ['loading: resident', 'projects: ["*"]']);
  f.ledger.wiki.syncVault(vault.id, USER);
  assert.equal(f.run(old.id).snapshot_json, before, '跑过的那一轮快照不改');
  assert.match(snapshotOf(old).wiki!.sections, /FIRST_RULE/);

  finish(old, 'session-v1');
  await dispatcher.tick();
  const nextSnapshot = snapshotOf(launched[1]!);
  assert.deepEqual(nextSnapshot.wiki!.pins.find(({ vault_id }) => vault_id === vault.id), { vault_id: vault.id, effective_commit: next });
  assert.match(nextSnapshot.wiki!.sections, /SECOND_RULE/);
  assert.doesNotMatch(nextSnapshot.wiki!.sections, /FIRST_RULE/);
  assert.equal(nextSnapshot.session_ref, 'session-v1', '同一任务继续用热会话');
});

test('a deprecated page leaves the rounds that used it as they were, and later rounds go without it', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf, finish } = setup(t);
  const repo = writeRepo(t, [{ path: 'global/z.md', title: '要退役的', body: 'OLD_RULE', fields: ['loading: resident', 'projects: ["*"]'] }]);
  const vault = grantVault(f, repo.dir, { prefixes: ['global/'] });
  queued();
  await dispatcher.tick();
  const old = launched[0]!;
  const before = f.run(old.id).snapshot_json;
  finish(old, 's1');

  publishPage(repo.dir, 'global/z.md', '要退役的', 'OLD_RULE', ['loading: resident', 'projects: ["*"]'], 'deprecated');
  f.ledger.wiki.syncVault(vault.id, USER);
  assert.equal(f.run(old.id).snapshot_json, before, '用过它的那一轮快照不改');
  assert.match(snapshotOf(old).wiki!.sections, /OLD_RULE/);

  await dispatcher.tick();
  const after = snapshotOf(launched[1]!);
  assert.doesNotMatch(after.brief, /OLD_RULE/);
});

test('a round carries its task\u2019s contracts so a consumer is told what it waits on', async (t) => {
  const { f, dispatcher, launched, snapshotOf } = setup(t);
  const prod = f.ledger.createTask({ projectId: f.projectId, title: '生产', goal: '出接口', acceptance: 'a' }, USER);
  const cons = f.ledger.createTask({ projectId: f.projectId, title: '消费', goal: '对接', acceptance: 'a' }, USER);
  const contract = f.ledger.collaboration.createTaskContract({
    project_id: f.projectId, producer_task_id: prod.id, consumer_task_id: cons.id, contract_name: 'openapi-v2', artifact_path: 'docs/openapi.json',
  }, USER);
  f.ledger.collaboration.deliverTaskContract(contract.id, { delivery_summary: '交付 OpenAPI v1' }, USER);
  f.ledger.queueTask(cons.id, USER);
  await dispatcher.tick();
  const run = launched.find(({ task_id }) => task_id === cons.id)!;
  assert.ok(run, '消费方任务应当被派发');
  const snapshot = snapshotOf(run);
  assert.deepEqual(
    snapshot.contracts?.map(({ contract_name, registered_version, status, delivery_summary }) => [contract_name, registered_version, status, delivery_summary]),
    [['openapi-v2', 1, 'delivered', '交付 OpenAPI v1']],
  );
  // The brief tells the round what the contract is, so it does not have to ask.
  assert.match(snapshot.brief, /openapi-v2/);
  assert.match(snapshot.brief, /交付 OpenAPI v1/);
});
