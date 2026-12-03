// What this file guards: the HTTP and ledger surface a directory skill is bound and shipped
// through (docs/design/knowledge-and-skills.md §4.1). A registry binding accepted with a project
// or machine the ledger does not hold, or with a role scope the model no longer has; a PUT that
// edits the skill file itself; the console's effective-context preview ignoring project or machine
// scope, or reporting bytes it did not measure; a node skill package handed to a machine the
// binding excludes; a binding that widens to every machine when the one it named is deleted; and a
// Task's own timeout override being lost between creation and read.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applicableDirectorySkills, skillSections } from '../service/skill-catalog.ts';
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
  const binding = { enabled: true, loading: 'resident', project_ids: [f.projectId], roles: [], machine_ids: null };
  const path = `${REGISTRY}/alpha-skill`;
  const response = await send('PUT', path, binding);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { slug: 'alpha-skill', binding });

  for (const [badPath, input, error] of [
    [path, { ...binding, project_ids: ['missing-project'] }, /项目不存在/],
    [path, { ...binding, roles: ['missing-role'] }, /仅按项目与机器/],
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

test('the effective-context preview applies project scope and measures UTF-8 brief and snapshot bytes', async (t) => {
  const { f, put } = await setup(t);
  const otherProject = f.ledger.createProject({ name: '另一项目' }, USER);
  const project = f.ledger.getProject(f.projectId);
  const applicable = (projectId: string) =>
    applicableDirectorySkills(f.ledger.skillsDirPath()!, f.ledger.skillRegistry(), projectId);
  const update = async (loading: 'on_demand' | 'resident') => {
    const response = await put('alpha-skill', { enabled: true, loading, project_ids: [project.id], roles: [], machine_ids: null });
    assert.equal(response.status, 200);
  };

  await update('on_demand');
  const demand = f.ledger.effectiveContext(project.id);
  assert.deepEqual(demand.on_demand.map(({ id }) => id), [ALPHA_ID]);
  assert.deepEqual(demand.resident, []);
  assert.equal(demand.budget.brief_bytes, Buffer.byteLength(skillSections(applicable(project.id), project.name), 'utf8'));
  assert.equal(demand.budget.brief_limit_bytes, DEFAULT_WIKI_LIMITS.briefBytes);
  assert.ok(demand.budget.snapshot_bytes > 0, '按需技能的正文计入快照');
  assert.equal(demand.budget.over_limit, null);

  await update('resident');
  const resident = f.ledger.effectiveContext(project.id);
  assert.equal(resident.project_id, project.id);
  assert.deepEqual(resident.resident.map(({ id, origin, bytes }) => ({ id, origin, bytes })),
    [{ id: ALPHA_ID, origin: 'directory', bytes: Buffer.byteLength(ALPHA_BODY, 'utf8') }]);
  assert.deepEqual(resident.on_demand, []);
  assert.equal(resident.budget.brief_bytes, Buffer.byteLength(skillSections(applicable(project.id), project.name), 'utf8'));
  assert.equal(resident.budget.snapshot_bytes, 0);

  // A project the binding does not name gets nothing.
  const excluded = f.ledger.effectiveContext(otherProject);
  assert.deepEqual(excluded.resident, []);
  assert.deepEqual(excluded.on_demand, []);
  assert.equal(excluded.budget.brief_bytes, 0);
  assert.equal(excluded.budget.snapshot_bytes, 0);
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
  const putSkill = await put('alpha-skill', { enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: ['work-pc'] });
  assert.equal(putSkill.status, 200);

  const workPkg = await get('/api/node/skills/alpha-skill', { Authorization: `Bearer ${workToken}` });
  assert.equal(workPkg.status, 200);
  assert.equal(workPkg.headers.get('content-type'), 'application/gzip');
  assert.ok((await workPkg.arrayBuffer()).byteLength > 20);

  const homePkg = await get('/api/node/skills/alpha-skill', { Authorization: `Bearer ${homeToken}` });
  assert.equal(homePkg.status, 404, '没授权的机器拿不到技能包');

  // Deleting work-pc fail-closes the skill instead of widening it to all machines.
  ledger.deleteMachine('work-pc', USER);
  assert.deepEqual(ledger.skillRegistry()['alpha-skill'], {
    enabled: false, loading: 'on_demand', project_ids: null, roles: [], machine_ids: null,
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
