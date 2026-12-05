// What this file guards: the console's read-only view of what one role would actually be handed of
// a project's Wiki and skills (`GET /api/projects/:id/context-preview`). The failures it guards:
//   - a preview that is a second, drifting copy of the injection instead of the very functions the
//     round calls (its byte counts must be the sections and files those functions returned);
//   - a role, lead or machine the caller made up being answered instead of refused: an unknown
//     role, a lead of another project, a machine this project may not dispatch to;
//   - the worker view hiding what the fitting did — which page or skill became a full section, a
//     catalog line, a snapshot file, a natively synced skill or a clipped one — or hiding how the
//     chosen machine's own report stands for a skill in scope.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { ContextPreview } from '../shared/collaboration.ts';
import { createNodes } from '../service/nodes.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, holdMachine, NODES_TUNED, testMachine, USER } from './helpers.ts';

const RESIDENT_BODY = '值班时先看告警面板。';
const SKILL_BODY = '## 步骤\n\n1. 核对发布记录。';

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=Wiki test', '-c', 'user.email=wiki@example.org', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();

function put(dir: string, path: string, content: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

async function setup(t: Parameters<typeof consoleApp>[0]) {
  const fixtureOnce = fixture(t);
  const { ledger, projectId } = fixtureOnce;
  // One authorized machine that reports the host skill as already mirrored.
  holdMachine(ledger, testMachine('lab-1'));
  ledger.setProjectMachines(projectId, [ledger.getMachine('lab-1')!.uid], USER);
  const hub = createNodes({ ...NODES_TUNED, ledger, log: () => {} });
  const app = await consoleApp(t, { f: fixtureOnce, nodes: {
    ...hub,
    reportedSkills: (id: string) => (id === 'lab-1' ? { digest: 'd', synced: ['deploy'], local_skills: [] } : null),
  } });
  // A vault of its own with one resident page and one on-demand page.
  const repo = join(app.f.dir, 'context-wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  put(repo, 'global/rules.md', `---\nid: global/rules\ntitle: 值班规则\nloading: resident\n---\n${RESIDENT_BODY}\n`);
  put(repo, 'global/oncall.md', '---\nid: global/oncall\ntitle: 值班手册\n---\n按需读的值班手册。\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const { vault } = await ledger.wiki.createVault({ name: '上下文库', repo_path: repo, default_access: 'granted_only', autoSync: true }, USER);
  await ledger.wiki.grantProject(vault.id, { project_id: projectId, path_prefixes: ['global/'] }, USER);
  // A directory skill bound to this project, on demand.
  put(app.f.dir, 'skills/deploy/SKILL.md', `---\nname: 部署\ndescription: 发布前\ndeploy\n---\n${SKILL_BODY}\n`);
  ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: [projectId], machine_ids: null, roles: [] }, USER);
  const lead = ledger.createLead(projectId, { name: '运维分管', charter: '值班', wiki_prefixes: ['global/'] }, USER);
  const other = ledger.createProject({ name: '另一个项目' }, USER);
  const foreignLead = ledger.createLead(other, { name: '别人的分管', charter: '别的事', wiki_prefixes: ['global/'] }, USER);
  return { ...app, projectId, vault, lead, other, foreignLead };
}

const preview = async (app: Awaited<ReturnType<typeof consoleApp>>, query: string): Promise<Response> =>
  app.get(`/api/projects/${app.f.projectId}/context-preview?${query}`);

test('the preview of a Router or a Lead is the material those roles are handed, measured block by block', async (t) => {
  const app = await setup(t);
  const settings = app.settings;
  const routerResponse = await preview(app, 'role=router');
  assert.equal(routerResponse.status, 200);
  const router = await routerResponse.json() as ContextPreview;
  assert.deepEqual([router.role, router.lead_id, router.machine_id, router.named_skills], ['router', null, null, []]);
  assert.equal(router.limit_label, 'router.materialKb');
  assert.equal(router.limit_bytes, settings.get('router.materialKb') * 1024);
  assert.ok(router.total.bytes > 0);
  assert.equal(router.total.bytes, Buffer.byteLength(router.text, 'utf8'), '总量就是那份注入文本的字节');
  assert.ok(router.blocks.every((block) => block.bytes > 0));
  assert.equal(router.total.tokens, Math.ceil(router.total.bytes / 3));
  assert.equal(router.total.over_limit, false);
  assert.ok(router.text.includes(RESIDENT_BODY), '常驻正文就是注入的那一份');
  assert.ok(router.text.includes('global/oncall'), '按需页的目录行也在');
  assert.ok(router.text.includes('部署'), '技能目录行随 Router 的材料给出');
  assert.deepEqual(router.diagnostics, [], '一个角色材料没有拟合报告可言');
  assert.deepEqual(router.native_sync, []);

  // A Lead is a Router with its own read prefixes: the same call, its own priority order.
  const leadResponse = await preview(app, `role=lead&lead_id=${app.lead.id}`);
  assert.equal(leadResponse.status, 200);
  const lead = await leadResponse.json() as ContextPreview;
  assert.deepEqual([lead.role, lead.lead_id], ['lead', app.lead.id]);
  assert.ok(lead.text.includes(RESIDENT_BODY));
});

test('the preview refuses a role, a lead or a machine that does not belong to the request', async (t) => {
  const app = await setup(t);
  assert.equal((await preview(app, 'role=chief')).status, 400);
  assert.equal((await preview(app, '')).status, 400);
  assert.equal((await preview(app, 'role=router&machine_id=lab-1')).status, 400);
  assert.equal((await preview(app, 'role=lead')).status, 400);
  assert.equal((await preview(app, 'role=router&lead_id=' + app.lead.id)).status, 400);
  assert.equal((await preview(app, 'role=lead&lead_id=nope')).status, 404);
  assert.equal((await preview(app, `role=lead&lead_id=${app.foreignLead.id}`)).status, 404, '别的项目的分管不给看');
  assert.equal((await preview(app, `role=lead&lead_id=${app.lead.id}&machine_id=lab-1`)).status, 400);
  assert.equal((await preview(app, 'role=worker')).status, 400);
  assert.equal((await preview(app, 'role=worker&machine_id=nope')).status, 404);
  // A machine this project may not dispatch to is not a machine its round runs on.
  holdMachine(app.f.ledger, testMachine('lab-2'));
  assert.equal((await preview(app, 'role=worker&machine_id=lab-2')).status, 404);
});

test('the worker preview fits the Wiki and the skills the way a round does, and reports what each became', async (t) => {
  const app = await setup(t);
  const response = await preview(app, `role=worker&machine_id=lab-1&lead_id=${app.lead.id}&named_skills=dir-deploy`);
  assert.equal(response.status, 200);
  const view = await response.json() as ContextPreview;
  assert.deepEqual([view.role, view.machine_id, view.lead_id, view.named_skills], ['worker', 'lab-1', app.lead.id, ['dir-deploy']]);
  assert.equal(view.limit_label, 'wiki.briefLimitKb');
  assert.equal(view.limit_bytes, app.settings.get('wiki.briefLimitKb') * 1024);
  assert.equal(view.total.bytes, Buffer.byteLength(view.text, 'utf8'), '预览正文就是它自己量过的字节');
  assert.ok(view.blocks.reduce((sum, block) => sum + block.bytes, 0) > 0);
  assert.ok(view.text.includes(RESIDENT_BODY));
  assert.ok(view.text.includes('本技能已同步至本机执行器技能目录'), '原生已同步的点名技能只给一行提示，不重复送正文');
  assert.equal(view.text.includes(SKILL_BODY), false, '正文不随快照重复送');
  assert.deepEqual(view.missing_skills, []);

  // Two fitting reports, one per surface: the Wiki's pages and the skills'.
  assert.equal(view.diagnostics.length, 2);
  const [wiki, skills] = view.diagnostics;
  assert.ok(wiki!.entries.some((entry) => entry.id === 'global/rules' && entry.effective_mode === 'resident'), JSON.stringify(wiki!.entries));
  assert.ok(wiki!.entries.some((entry) => entry.id === 'global/oncall' && entry.effective_mode === 'catalog'), JSON.stringify(wiki!.entries));
  assert.equal(wiki!.brief_limit_bytes, app.settings.get('wiki.briefLimitKb') * 1024);
  assert.ok(wiki!.entries.every((entry) => entry.fitted_bytes <= entry.raw_bytes || entry.raw_bytes === 0));
  assert.deepEqual(skills!.entries.map((entry) => [entry.id, entry.effective_mode]), [['dir-deploy', 'native_synced']]);
  assert.ok(skills!.entries[0]!.raw_bytes > 0);
  assert.ok(skills!.brief_limit_bytes <= wiki!.brief_limit_bytes, '技能拟合的是说明预算剩下的那一份');

  // How the chosen machine's own report stands for the skills in scope.
  assert.deepEqual(view.native_sync, [{ machine_id: 'lab-1', host: 'lab-1', state: 'synced', reason: null }]);

  // A Task-named skill the scope does not hold is named, never dropped silently.
  const missing = await preview(app, 'role=worker&machine_id=lab-1&named_skills=dir-retired');
  assert.equal(missing.status, 200);
  assert.deepEqual((await missing.json() as ContextPreview).missing_skills, ['dir-retired']);
});
