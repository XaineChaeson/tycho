// What this file guards: the HTTP and ledger surface a directory skill is bound and shipped
// through (docs/design/knowledge-and-skills.md §4.1). A registry binding accepted with a project
// or machine the ledger does not hold, or with a role scope the model no longer has; a PUT that
// edits the skill file itself; the console's preview ignoring project or machine scope, or
// reporting bytes it did not measure; a node skill package handed to a machine the
// binding excludes; a binding that widens to every machine when the one it named is deleted; and a
// Task's own timeout override being lost between creation and read.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applicableDirectorySkills, fitSkillsForRound } from '../service/skill-catalog.ts';
import { DEFAULT_WIKI_LIMITS } from '../service/wiki-limits.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const ALPHA_ID = 'dir-alpha-skill';
const ALPHA_BODY = '## 步骤\n\n先核对发布记录。';
const ALPHA_FILE = `---\nname: Alpha Skill\ndescription: 发布前核对\n---\n\n${ALPHA_BODY}\n`;
const REGISTRY = '/api/skills/registry';

async function setup(t: TestContext) {
  const app = await consoleApp(t);
  const alpha = join(app.f.dir, 'skills', 'alpha-skill', 'SKILL.md');
  mkdirSync(dirname(alpha), { recursive: true });
  writeFileSync(alpha, ALPHA_FILE);
  // There is no catalog route any more: the console reads the ledger's own scan.
  const catalog = () => app.f.ledger.scanSkills();
  const put = (slug: string, binding: unknown) => app.send('PUT', `${REGISTRY}/${slug}`, binding);
  return { ...app, alpha, catalog, put };
}

test('PUT /api/skills/registry/:slug validates a binding and leaves the skill file intact', async (t) => {
  const { f, send, catalog, alpha } = await setup(t);
  const binding = { enabled: true, loading: 'resident', project_ids: [f.projectId], machine_ids: null };
  const path = `${REGISTRY}/alpha-skill`;
  const response = await send('PUT', path, binding);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { slug: 'alpha-skill', binding });

  for (const [badPath, input, error] of [
    [path, { ...binding, project_ids: ['missing-project'] }, /项目不存在/],
    [path, { ...binding, enabled: 'yes' }, /enabled/],
    // An encoded separator keeps the traversal segment intact until the route decodes the slug.
    [`${REGISTRY}/${encodeURIComponent('../alpha-skill')}`, binding, /技能目录名不合法/],
  ] as const) {
    const refused = await send('PUT', badPath, input);
    assert.equal(refused.status, 400);
    const problem = await refused.json() as { error: string };
    assert.match(problem.error, error);
  }

  assert.deepEqual(catalog().skills.find(({ id }) => id === ALPHA_ID)?.binding, binding);
  assert.deepEqual(readFileSync(alpha), Buffer.from(ALPHA_FILE));
});

test('a skill scope reports project scope and measures UTF-8 brief and snapshot bytes', async (t) => {
  const { f, put } = await setup(t);
  const otherProject = f.ledger.createProject({ name: '另一项目' }, USER);
  const project = f.ledger.getProject(f.projectId);
  const applicable = (projectId: string) =>
    applicableDirectorySkills(f.ledger.skillsDirPath()!, f.ledger.skillRegistry(), projectId);
  const fitted = (projectId: string) => fitSkillsForRound({
    entries: applicable(projectId), projectName: project.name, limits: DEFAULT_WIKI_LIMITS, diagnostics: true,
  });
  const update = async (loading: 'on_demand' | 'resident') => {
    const response = await put('alpha-skill', { enabled: true, loading, project_ids: [project.id], machine_ids: null });
    assert.equal(response.status, 200);
  };

  await update('on_demand');
  const demand = fitted(project.id);
  assert.deepEqual(demand.diagnostics!.entries.map(({ id, effective_mode }) => [id, effective_mode]), [[ALPHA_ID, 'snapshot_file']]);
  assert.equal(demand.diagnostics!.brief_bytes, Buffer.byteLength(demand.sections, 'utf8'));
  assert.equal(demand.diagnostics!.brief_limit_bytes, DEFAULT_WIKI_LIMITS.briefBytes);
  assert.ok(demand.diagnostics!.snapshot_bytes > 0, '按需技能的正文计入快照');
  assert.equal(demand.files.length, 1);

  await update('resident');
  const resident = fitted(project.id);
  assert.deepEqual(resident.diagnostics!.entries.map(({ id, effective_mode, raw_bytes }) => ({ id, effective_mode, raw_bytes })),
    [{ id: ALPHA_ID, effective_mode: 'resident', raw_bytes: Buffer.byteLength(ALPHA_BODY, 'utf8') }]);
  assert.equal(resident.diagnostics!.brief_bytes, Buffer.byteLength(resident.sections, 'utf8'));
  assert.equal(resident.diagnostics!.snapshot_bytes, 0);

  // A project the binding does not name gets nothing, and the preview can say that.
  const excluded = fitted(otherProject);
  assert.deepEqual(excluded.diagnostics!.entries, []);
  assert.equal(excluded.sections, '');
  assert.equal(excluded.diagnostics!.brief_bytes, 0);
  assert.equal(excluded.diagnostics!.snapshot_bytes, 0);
});

test('machine scope filters the node skill package, and deleting the bound machine fails closed', async (t) => {
  const { f, get, put } = await setup(t);
  const { ledger } = f;
  const workToken = 'a'.repeat(64);
  const homeToken = 'b'.repeat(64);
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  for (const [id, host, nodeId, token] of [
    ['work-pc', 'work.local', 'node-work', workToken],
    ['home-linux', 'home.local', 'node-home', homeToken],
  ] as const) {
    ledger.joinMachine({ id, host, nodeId, tokenHash: sha(token), platform: 'win32', source: null, ephemeral: false }, USER);
  }

  // The skill is for the company workstation alone.
  const putSkill = await put('alpha-skill', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: ['work-pc'] });
  assert.equal(putSkill.status, 200);

  const workPkg = await get('/api/node/skills/alpha-skill', { Authorization: `Bearer ${workToken}` });
  assert.equal(workPkg.status, 200);
  assert.equal(workPkg.headers.get('content-type'), 'application/gzip');
  assert.ok((await workPkg.arrayBuffer()).byteLength > 20);

  const homePkg = await get('/api/node/skills/alpha-skill', { Authorization: `Bearer ${homeToken}` });
  assert.equal(homePkg.status, 404, '没授权的机器拿不到技能包');

  assert.equal((await put('alpha-skill', {
    enabled: true, loading: 'on_demand', project_ids: [f.projectId], machine_ids: ['work-pc'],
  })).status, 200);
  assert.equal((await get('/api/node/skills/alpha-skill', { Authorization: `Bearer ${workToken}` })).status, 404);

  // Deleting work-pc fail-closes the skill instead of widening it to all machines.
  ledger.deleteMachine('work-pc', USER);
  assert.deepEqual(ledger.skillRegistry()['alpha-skill'], {
    enabled: false, loading: 'on_demand', project_ids: [f.projectId], machine_ids: null,
  });
});

test('a Task timeout override survives creation and clearing', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({
    projectId: f.projectId, title: '长程训练', goal: '跑 24 小时训练', acceptance: '完成', timeoutMs: 86_400_000,
  }, USER);
  assert.equal(f.ledger.taskTimeoutMs(task.id), 86_400_000);
  f.ledger.updateTask(task.id, { timeoutMs: null }, USER);
  assert.equal(f.ledger.taskTimeoutMs(task.id), null);
});
