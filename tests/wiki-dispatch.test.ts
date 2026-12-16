// Guards what one dispatch round is handed of the Wiki (docs/design/knowledge-and-skills.md
// §4.1): pages of another project's vault, or one narrowed to another project, must not appear in
// its brief; the round is pinned to the commits its grants name and to no later one; a publication
// or a deprecation while a round is running must not rewrite that round's snapshot, while the next
// round carries the new state and keeps the warm session; the brief that does not fit must fold,
// shorten or say so, never be cut silently or point at a page file that does not exist. Of the
// directory skills it also guards that the same round is handed the right ones: what the target
// machine already mirrors into its own executor skill directories is one line and no second copy,
// the rest is the text, a skill scoped to one project reaches no other project's rounds, and the
// Wiki and the skills share one brief budget and say so when they are shortened.
import './guard.ts';
import { buildMachineSkillsManifest } from '../service/skill-bundles.ts';
import { snapshotFiles } from '../runner/snapshot.ts';
import { readFileSync } from 'node:fs';
import { writeSnapshot } from '../runner/snapshot.ts';
import { workerMaterial } from '../service/worker-material.ts';
import { DEFAULT_WIKI_LIMITS } from '../service/wiki-limits.ts';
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
import { claudeTier, DISPATCH_TUNED, DONE, fixture, memoryLogins, readOnlyEverywhere, tuned, USER, writeSkill, type Fixture } from './helpers.ts';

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
async function grantVault(f: Fixture, repo: string, options: { projectId?: string; sha?: string; prefixes?: string[]; name?: string } = {}) {
  const { vault } = await f.ledger.wiki.createVault({ name: options.name ?? '试跑知识库', repo_path: repo }, USER);
  await f.ledger.wiki.grantProject(vault.id, {
    project_id: options.projectId ?? f.projectId,
    ...(options.sha === undefined ? {} : { pinned_commit: options.sha }),
    ...(options.prefixes === undefined ? {} : { path_prefixes: options.prefixes }),
  }, USER);
  return vault;
}

function setup(t: TestContext, limits?: () => WikiLimits, mirror?: { synced: readonly string[]; confirmed?: boolean; reader?: boolean }) {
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
    // What a machine's client reports of its own skill mirror: the slugs it holds natively.
    supportsSkillDelivery: () => mirror?.reader !== false,
    ...(mirror === undefined ? {} : { reportedSkills: () => ({ digest: buildMachineSkillsManifest({ skillsDir: f.ledger.skillsDirPath(), registry: f.ledger.skillRegistry(), machineId: 'h1' }).digest, synced: [...mirror.synced], ...(mirror.confirmed ? { native: { claude: { linked: [...mirror.synced], local: [] } } } : {}) }) }),
    intervalMs: 10,
    watchIntervalMs: 7,
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const queued = (fields: { projectId?: string } = {}) => {
    const task = f.ledger.createTask({
      projectId: fields.projectId ?? f.projectId, title: '任务', goal: '目标', acceptance: '测试通过', loginId: 't1',
    }, USER);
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
  const vault = await grantVault(f, repo.dir, { sha: repo.sha, prefixes: ['global/', 'domains/'] });
  // A vault this project was never granted: its page is not in the round at all.
  const otherRepo = writeRepo(t, [{ path: 'global/o.md', title: '别的页', body: 'OTHER_BODY' }]);
  const otherVault = await grantVault(f, otherRepo.dir, { projectId: other, sha: otherRepo.sha, name: '别的库' });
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
  // The project's own room is part of its default scope without a grant naming it (schema v66).
  assert.deepEqual(listed, { vault_id: vault.id, name: '试跑知识库', commit: repo.sha,
    path_prefixes: ['domains/', 'global/', `projects/${f.projectId}/`] });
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
  await grantVault(f, writeRepo(t, pages).dir, { prefixes: ['domains/'] });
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

test('without MCP a real frozen project page can be opened from the indicated file', async t => {
  const f = fixture(t);
  const room = 'projects/' + f.projectId + '/';
  const repo = writeRepo(t, [{path:room + 'page.md', title:'按需', body:'PAGE_ON_DISK', fields:['loading: on_demand']}]);
  await grantVault(f, repo.dir, { prefixes: [room] });
  const { wiki } = await workerMaterial(f.ledger, { projectId:f.projectId, projectName:'试跑', machineId:'machine',
    executor:'dsh', pathPrefixes:[], managed:true }, DEFAULT_WIKI_LIMITS, () => null);
  assert.equal(wiki!.mcp, false);
  const path = wiki!.files[0]!.path;
  assert.ok(wiki!.sections.includes(path));
  const dir = join(f.dir, 'frozen');
  writeSnapshot({ brief:wiki!.sections, wiki, history:[], tier:'standard', tier_value:{kind:'content',text:''}, timeout_ms:1 }, dir);
  assert.equal(readFileSync(join(dir, path), 'utf8').trim(), 'PAGE_ON_DISK');
});

test('a publication while a round runs leaves that snapshot frozen, and the next round reads the new commit on the same session', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf, finish } = setup(t);
  const repo = writeRepo(t, [{ path: 'global/z.md', title: '规则页', body: 'FIRST_RULE', fields: ['loading: resident', 'projects: ["*"]'] }]);
  const vault = await grantVault(f, repo.dir, { prefixes: ['global/'] });
  queued();
  await dispatcher.tick();
  const old = launched[0]!;
  const before = f.run(old.id).snapshot_json;
  assert.match(snapshotOf(old).wiki!.sections, /FIRST_RULE/);

  // A new commit lands and is indexed while the round runs: the round keeps what it was given.
  const next = publishPage(repo.dir, 'global/z.md', '规则页', 'SECOND_RULE', ['loading: resident', 'projects: ["*"]']);
  await f.ledger.wiki.syncVault(vault.id, USER);
  assert.equal(f.run(old.id).snapshot_json, before, '跑过的那一轮快照不改');
  assert.match(snapshotOf(old).wiki!.sections, /FIRST_RULE/);

  finish(old, 'session-v1');
  await dispatcher.tick();
  const nextSnapshot = snapshotOf(launched[1]!);
  assert.deepEqual(nextSnapshot.wiki!.pins.find(({ vault_id }) => vault_id === vault.id), { vault_id: vault.id, effective_commit: next });
  assert.match(nextSnapshot.knowledge_update!, /Wiki 已变化/);
  assert.match(nextSnapshot.wiki!.sections, /SECOND_RULE/);
  assert.doesNotMatch(nextSnapshot.wiki!.sections, /FIRST_RULE/);
  assert.equal(nextSnapshot.session_ref, 'session-v1', '同一任务继续用热会话');
});

test('a deprecated page leaves the rounds that used it as they were, and later rounds go without it', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf, finish } = setup(t);
  const repo = writeRepo(t, [{ path: 'global/z.md', title: '要退役的', body: 'OLD_RULE', fields: ['loading: resident', 'projects: ["*"]'] }]);
  const vault = await grantVault(f, repo.dir, { prefixes: ['global/'] });
  queued();
  await dispatcher.tick();
  const old = launched[0]!;
  const before = f.run(old.id).snapshot_json;
  finish(old, 's1');

  publishPage(repo.dir, 'global/z.md', '要退役的', 'OLD_RULE', ['loading: resident', 'projects: ["*"]'], 'deprecated');
  await f.ledger.wiki.syncVault(vault.id, USER);
  assert.equal(f.run(old.id).snapshot_json, before, '用过它的那一轮快照不改');
  assert.match(snapshotOf(old).wiki!.sections, /OLD_RULE/);

  await dispatcher.tick();
  const after = snapshotOf(launched[1]!);
  assert.doesNotMatch(after.brief, /OLD_RULE/);
});

test('Worker resume requires the same authorized skill version including citations', async t => {
  const { f, dispatcher, queued, launched, snapshotOf, finish } = setup(t);
  writeSkill(f, 'alpha', { body: '见 [卡](references/check.md)' });
  const path = join(f.dir, 'skills/alpha/references');
  mkdirSync(path);
  writeFileSync(join(path, 'check.md'), '甲');
  const binding = { enabled: true, loading: 'on_demand', project_ids: [f.projectId], machine_ids: null };
  f.ledger.putSkillBinding('alpha', binding, USER);
  queued();
  await dispatcher.tick();
  const old = snapshotOf(launched[0]!);
  assert.match(old.brief, /host:alpha/);
  finish(launched[0]!, 'v1');
  await dispatcher.tick();
  assert.equal(snapshotOf(launched[1]!).session_ref, 'v1');
  writeFileSync(join(path, 'check.md'), '乙');
  finish(launched[1]!, 'v2');
  await dispatcher.tick();
  const next = snapshotOf(launched[2]!);
  assert.equal(next.session_ref, undefined);
  assert.notDeepEqual(next.round_skills!.citations, old.round_skills!.citations);
  f.ledger.putSkillBinding('alpha', { ...binding, enabled: false }, USER);
  finish(launched[2]!, 'v3');
  await dispatcher.tick();
  assert.equal(snapshotOf(launched[3]!).session_ref, undefined);
  assert.doesNotMatch(snapshotOf(launched[3]!).brief, /host:alpha/);
  assert.deepEqual(snapshotOf(launched[0]!), old);
});

test('confirmed native skills do not enter the brief or snapshot', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf } = setup(t, undefined, { synced: ['deploy'], confirmed: true });
  writeSkill(f, 'deploy', { name: '部署', body: 'DEPLOY_STEPS' });
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);
  queued();
  await dispatcher.tick();
  const snapshot = snapshotOf(launched[0]!);
  assert.doesNotMatch(snapshot.brief, /DEPLOY_STEPS|dir-deploy|host:deploy/);
  assert.deepEqual(snapshot.round_skills?.files, []);
});

test('receipt of a mirror alone retains the per-round fallback', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf } = setup(t, undefined, { synced: ['deploy'] });
  writeSkill(f, 'deploy', { name: '部署', body: 'DEPLOY_STEPS' });
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);
  queued();
  await dispatcher.tick();
  const snapshot = snapshotOf(launched[0]!);
  assert.match(snapshot.brief, /host:deploy/);
  assert.doesNotMatch(snapshot.brief, /DEPLOY_STEPS/);
  assert.deepEqual(snapshot.round_skills!.files, []);
  assert.equal(snapshot.round_skills!.reader, true);
});

test('a skill scoped to one project reaches no other project\u2019s rounds', async (t) => {
  const { f, dispatcher, launched, queued, snapshotOf } = setup(t);
  const other = f.ledger.createProject({ name: '别的项目', loginMode: 'all' }, USER);
  const health = writeSkill(f, 'health-assistant', { name: '养生助手', body: 'HEALTH_STEPS' });
  f.ledger.putSkillBinding('health-assistant', {
    enabled: true, loading: 'resident', project_ids: [f.projectId], machine_ids: null,
  }, USER);
  writeSkill(f, 'webhook-triage', { name: '工单分诊', body: 'TRIAGE_STEPS' });
  f.ledger.putSkillBinding('webhook-triage', {
    enabled: true, loading: 'on_demand', project_ids: [f.projectId], machine_ids: null,
  }, USER);

  queued();
  await dispatcher.tick();
  assert.equal(launched.length, 1);
  const mine = snapshotOf(launched[0]!);
  assert.match(mine.brief, /## 项目技能（试跑）/);
  assert.match(mine.brief, /HEALTH_STEPS/);
  assert.match(mine.brief, new RegExp(health + '@\\d+'));
  assert.match(mine.round_skills!.sections, /host:webhook-triage/);
  assert.equal(mine.brief.split('HEALTH_STEPS').length, 2);
  assert.doesNotMatch(mine.brief, /TRIAGE_STEPS/);
  assert.deepEqual(mine.round_skills!.files, []);

  queued({ projectId: other });
  await dispatcher.tick();
  assert.equal(launched.length, 2);
  const theirs = snapshotOf(launched[1]!);
  assert.deepEqual(theirs.round_skills?.files, [], '别的项目这一轮没有可用技能');
  assert.doesNotMatch(theirs.brief, /HEALTH_STEPS/);
  assert.doesNotMatch(theirs.brief, /TRIAGE_STEPS|webhook-triage/);
});

test('the Wiki and the skills are held to one brief budget, and each says when it was shortened', async (t) => {
  const limits: WikiLimits = { briefBytes: 900, snapshotBytes: 4096, entryBytes: 4096 };
  const { f, dispatcher, launched, queued, snapshotOf } = setup(t, () => limits);
  const repo = writeRepo(t, [{ path: 'global/z.md', title: '规则页', body: 'RULE_BODY'.repeat(40), fields: ['loading: resident', 'projects: ["*"]'] }]);
  await grantVault(f, repo.dir, { prefixes: ['global/'] });
  // A resident skill far larger than what the Wiki's page left of the budget.
  writeSkill(f, 'long-skill', { name: '长技能', description: '每次都要看', body: `# 长技能\n\n${'LONG_STEPS'.repeat(200)}\n` });
  f.ledger.putSkillBinding('long-skill', { enabled: true, loading: 'resident', project_ids: [f.projectId], machine_ids: null }, USER);
  queued();
  await dispatcher.tick();
  assert.equal(launched.length, 1, '说明放不下也不许不派发');
  const snapshot = snapshotOf(launched[0]!);

  // One budget governs both stretches: what the Wiki took, the skills were fitted into the rest.
  const brief = (snapshot.wiki?.sections ?? '') + (snapshot.round_skills?.sections ?? '');
  assert.ok(Buffer.byteLength(brief, 'utf8') <= limits.briefBytes, `Wiki 段 + 技能段超出一个预算：${Buffer.byteLength(brief, 'utf8')}`);
  // The resident skill no longer fits as a body: it is folded to a catalog line, said so, and its
  // text is still readable where the line points.
  assert.match(snapshot.round_skills!.sections, /> 注意：常驻技能超出说明上限，已将 .* 转为按需目录/);
  assert.match(snapshot.round_skills!.sections, /LONG_STEPS|长技能/);
  assert.equal(snapshot.round_skills!.reader, true);
  assert.match(snapshot.round_skills!.sections, /"skill_id":"host:long-skill","version":"[0-9a-f]{64}"/);
  assert.deepEqual(snapshot.round_skills!.files, []);
  assert.doesNotMatch(snapshot.brief, /LONG_STEPS/);
});

test('without a Wiki, loss of a native entry, reader or last skill reopens the session with the new files', async t => {
  const mirror = { synced: ['alpha'], confirmed: true, reader: true };
  const { f, dispatcher, queued, launched, snapshotOf, finish } = setup(t, undefined, mirror);
  writeSkill(f, 'alpha', { body: '现场手册 [卡](references/check.md)' });
  const dir = join(f.dir, 'skills/alpha');
  mkdirSync(join(dir, 'references'));
  writeFileSync(join(dir, 'references/check.md'), '现场卡');
  f.ledger.putSkillBinding('alpha', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);
  queued();
  const rounds: Snapshot[] = [];
  async function next() {
    if (launched.length) finish(launched.at(-1)!, 'old');
    await dispatcher.tick();
    assert.equal(launched.length, rounds.length + 1);
    const current = snapshotOf(launched.at(-1)!);
    rounds.push(current);
    const files = snapshotFiles(current).filter(file => file.path.startsWith('skills/'));
    t.diagnostic(JSON.stringify({ round: rounds.length, session: current.session_ref ?? null,
      reader: !!current.round_skills?.reader, files: files.map(file => file.path), sections: current.round_skills?.sections }));
    return { current, files };
  }
  assert.equal((await next()).current.round_skills?.sections, '');
  assert.equal((await next()).current.session_ref, 'old');
  mirror.confirmed = false;
  const indexed = await next();
  assert.match(indexed.current.brief, /host:alpha/);
  assert.equal(indexed.current.session_ref, undefined);
  assert.equal(indexed.current.round_skills?.reader, true);
  mirror.reader = false;
  const sent = await next();
  assert.equal(sent.current.session_ref, undefined);
  assert.equal(sent.files.length, 2);
  assert.match(sent.files[0]!.text, /现场手册/);
  assert.equal(sent.files[1]!.text, '现场卡');
  assert.doesNotMatch(sent.current.brief, /read_skill/);
  rmSync(dir, { recursive: true });
  const empty = await next();
  assert.equal(empty.current.session_ref, undefined);
  assert.equal(empty.current.round_skills?.sections, '');
  assert.deepEqual(empty.files, []);
  assert.deepEqual(launched.map(snapshotOf), rounds);
});
