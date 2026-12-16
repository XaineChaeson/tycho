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
import { buildMachineSkillsManifest } from '../service/skill-bundles.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { contextPreview, vaultTreePreview } from '../service/context-preview.ts';
import type { ContextPreview } from '../shared/collaboration.ts';
import { createNodes } from '../service/nodes.ts';
import { routerPromptForLocale } from '../service/router-prompt.ts';
import { redactRecoveryText } from '../service/router-call-text.ts';
import { routerKnowledgeReaders, routerMaterial } from '../service/router-material.ts';
import { consoleApp, LOGIN_TOKEN } from './console-helpers.ts';
import { fixture, holdMachine, NODES_TUNED, testMachine, USER, writeSkill } from './helpers.ts';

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
    reportedCapabilities: id => ({ ...hub.reportedCapabilities(id), worker_skill_delivery: 1 }),
    reportedSkills: (id: string) => (id === 'lab-1' ? { digest: buildMachineSkillsManifest({ skillsDir: ledger.skillsDirPath(), registry: ledger.skillRegistry(), machineId: id }).digest, synced: ['publish'], native: { codex: { linked: ['publish'], local: ['site'] } }, local_skills: [{ slug: 'site', name: '现场技能', description: '机器自有' }] } : null),
  } });
  // A vault of its own with one resident page and one on-demand page.
  const repo = join(app.f.dir, 'context-wiki');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  put(repo, 'global/rules.md', `---\nid: global/rules\ntitle: 值班规则\nloading: resident\n---\n${RESIDENT_BODY}\n`);
  put(repo, 'global/oncall.md', '---\nid: global/oncall\ntitle: 值班手册\n---\n按需读的值班手册。\n');
  put(repo, 'projects/unrelated/private.md', '---\ntitle: 他人的私有材料\nloading: resident\n---\n私人正文');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const { vault } = await ledger.wiki.createVault({ name: '上下文库', repo_path: repo, default_access: 'granted_only', autoSync: true }, USER);
  await ledger.wiki.grantProject(vault.id, { project_id: projectId, path_prefixes: ['global/'] }, USER);
  // A directory skill bound to this project, on demand.
  put(app.f.dir, 'skills/deploy/SKILL.md', `---\nname: 部署\ndescription: 发布前\ndeploy\n---\n${SKILL_BODY}\n`);
  ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: [projectId], machine_ids: null }, USER);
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
  assert.deepEqual([router.role, router.lead_id, router.machine_id], ['router', null, null]);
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
  assert.equal((await preview(app, 'executor=made-up')).status, 400);
  assert.equal((await preview(app, 'role=router&machine_id=lab-1')).status, 400);
  assert.equal((await preview(app, 'role=lead')).status, 200);
  assert.equal((await preview(app, 'role=router&lead_id=' + app.lead.id)).status, 400);
  assert.equal((await preview(app, 'role=lead&lead_id=nope')).status, 404);
  assert.equal((await preview(app, `role=lead&lead_id=${app.foreignLead.id}`)).status, 404, '别的项目的分管不给看');
  assert.equal((await preview(app, `role=lead&lead_id=${app.lead.id}&machine_id=lab-1`)).status, 200);
  assert.equal((await preview(app, 'role=worker')).status, 200);
  const denied = await preview(app, 'role=worker&lead_id=' + app.foreignLead.id);
  assert.equal(denied.status, 404);
  assert.equal((await preview(app, 'role=worker&machine_id=nope')).status, 404);
  // A machine this project may not dispatch to is not a machine its round runs on.
  holdMachine(app.f.ledger, testMachine('lab-2'));
  assert.equal((await preview(app, 'role=worker&machine_id=lab-2')).status, 404);
});

test('the worker preview fits the Wiki and the skills the way a round does, and reports what each became', async (t) => {
  const app = await setup(t);
  const response = await preview(app, `role=worker&machine_id=lab-1&lead_id=${app.lead.id}&executor=claude`);
  assert.equal(response.status, 200);
  const view = await response.json() as ContextPreview;
  assert.deepEqual([view.role, view.machine_id, view.lead_id], ['worker', 'lab-1', app.lead.id]);
  assert.equal(view.limit_label, 'wiki.briefLimitKb');
  assert.equal(view.limit_bytes, app.settings.get('wiki.briefLimitKb') * 1024);
  assert.equal(view.total.bytes, Buffer.byteLength(view.text, 'utf8'), '预览正文就是它自己量过的字节');
  assert.ok(view.blocks.reduce((sum, block) => sum + block.bytes, 0) > 0);
  assert.ok(view.text.includes(RESIDENT_BODY));
  assert.match(view.text, /host:deploy/);
  assert.match(view.text, /read_skill/);
  assert.equal(view.text.includes(SKILL_BODY), false, '正文不随快照重复送');

  // Two fitting reports, one per surface: the Wiki's pages and the skills'.
  assert.equal(view.diagnostics.length, 2);
  const [wiki, skills] = view.diagnostics;
  assert.ok(wiki!.entries.some((entry) => entry.id === 'global/rules' && entry.effective_mode === 'resident'), JSON.stringify(wiki!.entries));
  assert.ok(wiki!.entries.some((entry) => entry.id === 'global/oncall' && entry.effective_mode === 'catalog'), JSON.stringify(wiki!.entries));
  assert.equal(wiki!.brief_limit_bytes, app.settings.get('wiki.briefLimitKb') * 1024);
  assert.ok(wiki!.entries.every((entry) => entry.fitted_bytes <= entry.raw_bytes || entry.raw_bytes === 0));
  assert.deepEqual(skills!.entries.map((entry) => [entry.id, entry.effective_mode]), [['dir-deploy', 'catalog']]);
  assert.ok(skills!.entries[0]!.raw_bytes > 0);
  assert.ok(skills!.brief_limit_bytes <= wiki!.brief_limit_bytes, '技能拟合的是说明预算剩下的那一份');

  // How the chosen machine's own report stands for the skills in scope.
  assert.deepEqual(view.native_sync, [{ machine_id: 'lab-1', host: 'lab-1', state: 'round', reason: null }]);

});

test('the inspector projects a real fresh prompt, scoped pages and the evidenced skill delivery', async t => {
  const app = await setup(t);
  const secret = 'ghp_012345678901234567890123456789';
  const sourceRepo = join(app.f.dir, 'publish-source');
  mkdirSync(sourceRepo);
  git(sourceRepo, 'init', '-b', 'main');
  put(sourceRepo, 'skills/publish/SKILL.md', `---\nname: Publish\ndescription: publish changes\n---\nToken: ${secret}`);
  git(sourceRepo, 'add', '.');
  git(sourceRepo, 'commit', '-qm', 'publish skill');
  const { source } = await app.f.ledger.skillSources.createSource({ name: '发布技能库', remote_url: sourceRepo, branch: 'main' }, USER);
  assert.equal(source.sync_error, null);
  assert.deepEqual(source.synced_slugs, ['publish']);
  app.f.ledger.putSkillBinding('publish', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);
  for (const query of ['', 'role=lead&lead_id=' + app.lead.id, 'role=worker&executor=codex', 'role=worker&executor=dsh']) {
    const response = await preview(app, query);
    assert.equal(response.status, 200);
    const body = await response.json() as Awaited<ReturnType<typeof contextPreview>>;
    const worker = query.includes('worker');
    const layer = (kind: string) => body.layers.find((item: {kind: string}) => item.kind === kind)!;
    assert.equal(body.project.id, app.projectId);
    assert.equal(body.perspective.role, worker ? 'worker' : 'lead');
    assert.ok(body.assembled_prompt_preview.includes(RESIDENT_BODY));
    assert.ok(!JSON.stringify(body).includes(secret));
    assert.ok(!JSON.stringify(body).includes('私人正文'));
    assert.equal(String(layer('resident_wiki').items.find(item => item.path === 'global/rules.md')?.body).trim(), RESIDENT_BODY);
    assert.ok(layer('wiki_catalog').items.some(item => item.path === 'global/oncall.md' && item.mode === 'catalog_index'));
    assert.equal(body.budget.total_chars, Array.from(body.assembled_prompt_preview).length);
    if (worker) {
      assert.equal(body.perspective.machine_id, 'lab-1');
      const native = query.endsWith('codex');
      const skills = layer('skills').items as {slug: string, exposure: string, source: string}[];
      assert.equal(skills.find(item => item.slug === 'publish')?.source, 'managed_git', JSON.stringify({ query, skills }));
      assert.equal(skills.find(item => item.slug === 'publish')?.exposure, native ? 'native_discovery' : 'round_snapshot');
      assert.equal(skills.some(item => item.slug === 'site' && item.source === 'machine_local'), native);
      assert.match(layer('charter').preview_text, /brief\.md/);
    } else {
      assert.equal(body.project.lead_id, query ? app.lead.id : null);
      const readers = routerKnowledgeReaders(app.f.ledger, () => app.settings.get('wiki.catalogTriggerMaxChars'));
      const knowledge = readers.knowledge(app.projectId, body.project.lead_id);
      assert.deepEqual(knowledge.resident, readers.residentCitations(app.projectId, body.project.lead_id));
      const material = routerMaterial(app.f.ledger, app.projectId, body.limit_bytes, { leadId: body.project.lead_id, knowledge });
      assert.equal(body.assembled_prompt_preview, routerPromptForLocale(body.project.lead_id, 'readonly', undefined, body.layers.find(layer => layer.kind === 'tools_and_runtime')!.items.map(item => String(item.name))) + redactRecoveryText(material.text));
    }
  }
  assert.equal(existsSync(join(app.f.dir, 'wiki-pinned')), false);
});

test('empty project inspection leaves the Wiki and session ledger empty', async t => {
  const app = await consoleApp(t);
  const vaults = app.f.ledger.wiki.listVaults();
  for (const query of ['', 'role=worker']) {
    const response = await preview(app, query);
    assert.equal(response.status, 200);
    assert.ok((await response.json() as { layers: unknown[] }).layers.length >= 5);
  }
  assert.deepEqual(app.f.ledger.wiki.listVaults(), vaults);
  assert.equal(app.f.ledger.currentSegment(app.f.projectId), undefined);
});

test('vault tree is session protected and omits other projects’ page details', async t => {
  const app = await setup(t);
  const path = '/api/wiki/vaults/' + app.vault.id + '/tree';
  assert.equal((await fetch(app.url + path)).status, 401);
  const response = await app.get(path);
  assert.equal(response.status, 200);
  const tree = await response.json() as ReturnType<typeof vaultTreePreview>;
  assert.equal(tree.vault_id, app.vault.id);
  assert.equal(tree.head_commit, app.vault.published_commit);
  assert.equal(tree.private_rooms_summary.total_pages, 1);
  assert.equal(tree.shared_tree.find((n: {prefix: string}) => n.prefix === 'global/')!.active_count, 2);
  assert.ok(!JSON.stringify(tree).includes('他人的私有材料'));
  const empty = await app.f.ledger.wiki.createVault({ name: '待同步库', repo_path: app.vault.repo_path, autoSync: false }, USER);
  const emptyResponse = await app.get('/api/wiki/vaults/' + empty.vault.id + '/tree');
  assert.equal(emptyResponse.status, 200);
  assert.deepEqual((await emptyResponse.json() as ReturnType<typeof vaultTreePreview>).shared_tree, []);
  assert.equal((await app.get('/api/wiki/vaults/missing/tree')).status, 404);
});

test('pasted credentials in resident text, skill summaries and legacy fields are masked throughout the answer', async t => {
  const app = await setup(t);
  const secret = 'ghp_sensitiveexample01234567890123';
  const repo = app.vault.repo_path;
  put(repo, 'global/sensitive.md', `---\nid: sensitive\ntitle: ${secret}\nloading: resident\n---\n说明 ${LOGIN_TOKEN}\nAuthorization: Bearer ${secret}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'test redaction');
  await app.f.ledger.wiki.syncVault(app.vault.id, USER);
  for (const query of ['role=lead', 'role=worker&executor=codex']) {
    const response = await preview(app, query);
    assert.equal(response.status, 200);
    const json = await response.text();
    assert.ok(json.includes('已隐去'));
    assert.ok(!json.includes(secret));
    assert.ok(!json.includes(LOGIN_TOKEN));
    const view = JSON.parse(json) as Awaited<ReturnType<typeof contextPreview>>;
    assert.equal(view.budget.total_chars, Array.from(view.assembled_prompt_preview).length);
    assert.equal(view.budget.total_bytes, view.layers.reduce((n, layer) => n + layer.bytes, 0));
  }
});

test('remote lead inspection follows the placement decision without requesting launch credentials', async t => {
  const f = fixture(t);
  holdMachine(f.ledger, testMachine('remote'));
  const machine = f.ledger.getMachine('remote')!;
  const lead = f.ledger.createLead(f.projectId, { name: '远程分管', charter: '排查', placement_mode: 'machine',
    placement_machines: [machine.uid] }, USER);
  writeSkill(f, 'alpha', { body: 'alpha 正文' });
  f.ledger.putSkillBinding('alpha', { enabled: true, loading: 'on_demand', project_ids: [f.projectId], machine_ids: ['remote'] }, USER);
  let queued = false;
  const app = await consoleApp(t, { f, remoteLeadTurns: {
    shouldHandle: () => queued ? { mode: 'queue', reason: '离线' } : { mode: 'machine', machineId: machine.id, machineUid: machine.uid, localAccess: 'readonly' },
    credentialForTurn: () => { throw new Error('预览调用了启动凭据入口'); },
  } });
  for (const mode of ['machine', 'queue']) {
    const response = await preview(app, 'role=lead&lead_id=' + lead.id);
    assert.equal(response.status, 200);
    const { perspective, assembled_prompt_preview, layers } = await response.json() as Awaited<ReturnType<typeof contextPreview>>;
    if (!queued) {
      assert.match(assembled_prompt_preview, /host:alpha/);
      assert.doesNotMatch(assembled_prompt_preview, /alpha 正文/);
      assert.match(JSON.stringify(layers), /read_skill/);
    }
    assert.equal(perspective.placement, mode);
    assert.equal(perspective.machine_id, queued ? null : machine.id);
    queued = true;
  }
});
