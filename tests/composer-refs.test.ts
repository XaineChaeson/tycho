// The chat box's `/` and `@` backend (service/composer-refs.ts, service/http.ts), end to end
// over HTTP: what one project's catalogue may offer across the five groups it has left (skills,
// Wiki pages, tasks, machines, pools), that another project's objects are not in it, and what a
// posted message's references are stored and read back as. The knowledge group is gone with the
// SQLite library; a Wiki page is the one knowledge object a message can name.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hydrateMessageEvent } from '../service/http.ts';
import { createComposerRefs, renderComposerReferenceSection } from '../service/composer-refs.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { parseAttachmentIds } from '../service/project-files.ts';
import { createTools } from '../service/tools.ts';
import type { Ledger } from '../service/ledger.ts';
import { parseMessageReferences, type ComposerReference, type ComposerReferenceCatalogue, type ComposerWikiRef } from '../shared/composer-references.ts';
import type { WikiPage } from '../shared/wiki.ts';
import { consoleApp } from './console-helpers.ts';
import { accepting, fixture, holdMachine, memoryLogins, NODES_TUNED, testMachine, USER, type Fixture } from './helpers.ts';
import { OWNER, ownerPageIn } from './wiki-seed.ts';

type App = Awaited<ReturnType<typeof consoleApp>>;

function writeSkill(dir: string, slug: string, name: string, description: string): void {
  const file = join(dir, 'skills', slug, 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n## 步骤\n\n照做。\n`);
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeWikiRepo(t: TestContext, file: string, title: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-refs-wiki-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Owner');
  git(dir, 'config', 'user.email', 'owner@test.local');
  writeFileSync(join(dir, file), `---\nid: ${file.replace(/\.md$/, '')}\ntitle: ${title}\nowner: refs\nscope: refs\nstatus: active\n---\n# ${title}\n\n${body}\n`, 'utf8');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

const catalogueOf = async (app: App, projectId: string, params: { q?: string; offset?: number } = {}): Promise<ComposerReferenceCatalogue> => {
  const search = new URLSearchParams();
  if (params.q !== undefined) search.set('q', params.q);
  if (params.offset !== undefined) search.set('offset', String(params.offset));
  const suffix = search.size === 0 ? '' : `?${search}`;
  const response = await app.get(`/api/projects/${projectId}/composer-references${suffix}`);
  assert.equal(response.status, 200);
  return await response.json() as ComposerReferenceCatalogue;
};

// The service's own tools over a fixture's ledger, as a project's Router would hold them.
function toolsOver(f: Fixture) {
  return createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({}, f.ledger),
    machines: createMachines({ ledger: f.ledger }),
    accept: accepting(f.ledger),
  });
}

// Both projects fully furnished: every group has an object of its own in each, and A's answer
// must hold none of B's.
async function isolationSetup(t: TestContext) {
  const f = fixture(t);
  const a = f.ledger.createProject({ name: '引用隔离 A', loginMode: 'all' }, USER);
  const b = f.ledger.createProject({ name: '引用隔离 B', loginMode: 'all' }, USER);

  holdMachine(f.ledger, testMachine('refs-a'));
  holdMachine(f.ledger, testMachine('refs-b'));
  const machineA = f.ledger.getMachine('refs-a')!;
  const machineB = f.ledger.getMachine('refs-b')!;
  f.ledger.setProjectMachines(a, [machineA.uid], USER);
  f.ledger.setProjectMachines(b, [machineB.uid], USER);

  // Directory skills: one bound to each project, and one bound to A's machine only.
  writeSkill(f.dir, 'refs-a-skill', 'A 专属技能', '只在 A 项目里');
  writeSkill(f.dir, 'refs-b-skill', 'B 专属技能', '只在 B 项目里');
  writeSkill(f.dir, 'refs-machine-a', '绑给 A 机器的技能', '只在 A 的机器上');
  const binding = (projectIds: string[] | null, machineIds: string[] | null) =>
    ({ enabled: true, loading: 'on_demand' as const, project_ids: projectIds, roles: [], machine_ids: machineIds });
  f.ledger.putSkillBinding('refs-a-skill', binding([a], null), USER);
  f.ledger.putSkillBinding('refs-b-skill', binding([b], null), USER);
  f.ledger.putSkillBinding('refs-machine-a', binding(null, ['refs-a']), USER);

  const repoA = makeWikiRepo(t, 'a-doc.md', 'A 的部署说明', 'A_WIKI_ONLY');
  const repoB = makeWikiRepo(t, 'b-doc.md', 'B 的部署说明', 'B_WIKI_ONLY');
  const vaultA = (await f.ledger.wiki.createVault({ name: 'A 知识库', repo_path: repoA, branch: 'main' }, OWNER)).vault;
  const vaultB = (await f.ledger.wiki.createVault({ name: 'B 知识库', repo_path: repoB, branch: 'main' }, OWNER)).vault;
  await f.ledger.wiki.grantProject(vaultA.id, { project_id: a, can_propose: false }, OWNER);
  await f.ledger.wiki.grantProject(vaultB.id, { project_id: b, can_propose: false }, OWNER);

  f.ledger.createTask({ projectId: a, title: 'A 任务', goal: '做 A 的事', acceptance: '做完' }, USER);
  f.ledger.createTask({ projectId: b, title: 'B 任务', goal: '做 B 的事', acceptance: '做完' }, USER);

  f.ledger.nodePools.createPool({ id: 'refs-pool-a', name: 'A 池', description: 'A 专用池', max_nodes: null, project_ids: [a] }, USER);
  f.ledger.nodePools.createPool({ id: 'refs-pool-b', name: 'B 池', description: 'B 专用池', max_nodes: null, project_ids: [b] }, USER);

  // What each machine's client last reported about its own skills.
  const local: Record<string, { slug: string; name: string; description: string }[]> = {
    'refs-a': [{ slug: 'local-a', name: 'A 机器本机技能', description: '只报在 A 的机器上' }],
    'refs-b': [{ slug: 'local-b', name: 'B 机器本机技能', description: '只报在 B 的机器上' }],
  };
  const hub = createNodes({ ...NODES_TUNED, ledger: f.ledger, log: () => {} });
  const app = await consoleApp(t, {
    f,
    nodes: { ...hub, reportedSkills: (id: string) => ({ digest: `digest-${id}`, synced: [], local_skills: local[id] ?? [] }) },
  });
  return { f, app, a, b, machineA, machineB, vaultA, vaultB };
}

test('补全路由严格按项目隔离，且答案里没有凭据', async (t) => {
  const { app, a, b } = await isolationSetup(t);

  const catA = await catalogueOf(app, a);
  assert.equal(catA.project_id, a);
  assert.ok(!Number.isNaN(Date.parse(catA.generated_at)));

  // Skills: A's own, A's machine's, and A's machine's reported local skills — and no B.
  const skillsA = catA.skills.map(({ title }) => title);
  assert.ok(skillsA.includes('A 专属技能'), `A 的技能缺失：${skillsA.join('、')}`);
  assert.ok(skillsA.includes('绑给 A 机器的技能'), `A 机器绑定的技能缺失：${skillsA.join('、')}`);
  assert.ok(skillsA.includes('A 机器本机技能'), `A 机器上报的本机技能缺失：${skillsA.join('、')}`);
  assert.ok(!skillsA.includes('B 专属技能'), 'B 的项目级目录技能漏进了 A');
  assert.ok(!skillsA.includes('B 机器本机技能'), 'B 机器的本机技能漏进了 A');
  assert.deepEqual(
    catA.skills.find(({ title }) => title === 'A 机器本机技能'),
    { kind: 'skill', id: 'machine:refs-a:local-a', ref_id: null, slug: 'local-a', title: 'A 机器本机技能', detail: '只报在 A 的机器上', origin: 'machine', revision: null, machine_id: 'refs-a' },
  );
  const directorySkillA = catA.skills.find(({ title }) => title === 'A 专属技能')!;
  assert.deepEqual(
    { ...directorySkillA, revision: 0 },
    { kind: 'skill', id: 'host:refs-a-skill', ref_id: 'dir-refs-a-skill', slug: 'refs-a-skill', title: 'A 专属技能', detail: '只在 A 项目里', origin: 'directory', revision: 0, machine_id: null },
  );
  assert.equal(typeof directorySkillA.revision, 'number');

  // Wiki: only the vault A was granted. The pin and the index agree here, so the two commits
  // are one number.
  assert.deepEqual(catA.wiki_pages.map(({ title }) => title), ['A 的部署说明']);
  assert.equal(catA.wiki_pages[0]!.page_id, 'a-doc');
  assert.match(catA.wiki_pages[0]!.commit ?? '', /^[0-9a-f]{40}$/);
  assert.equal(catA.wiki_pages[0]!.indexed_commit, catA.wiki_pages[0]!.commit);

  // Tasks, machines and pools: A's own only. The knowledge group is empty by construction.
  assert.deepEqual(catA.tasks.map(({ title }) => title), ['A 任务']);
  assert.deepEqual(catA.machines.map(({ id }) => id), ['refs-a']);
  assert.deepEqual(catA.machines[0], { kind: 'machine', id: 'refs-a', name: 'refs-a', pool_id: null, ephemeral: false, detail: 'refs-a' });
  assert.deepEqual(catA.pools.map(({ id }) => id), ['refs-pool-a']);
  assert.deepEqual(catA.knowledge, []);
  // A project this small holds nothing back, and each group says so.
  assert.deepEqual(catA.has_more, { skills: false, knowledge: false, wiki_pages: false, tasks: false, machines: false, pools: false });

  // And the same the other way round.
  const catB = await catalogueOf(app, b);
  const skillsB = catB.skills.map(({ title }) => title);
  assert.ok(skillsB.includes('B 专属技能'));
  assert.ok(skillsB.includes('B 机器本机技能'));
  assert.ok(!skillsB.includes('A 专属技能'));
  assert.ok(!skillsB.includes('绑给 A 机器的技能'), '绑到 A 机器的技能漏进了 B');
  assert.ok(!skillsB.includes('A 机器本机技能'));
  assert.deepEqual(catB.knowledge, []);
  assert.deepEqual(catB.wiki_pages.map(({ title }) => title), ['B 的部署说明']);
  assert.deepEqual(catB.tasks.map(({ title }) => title), ['B 任务']);
  assert.deepEqual(catB.machines.map(({ id }) => id), ['refs-b']);
  assert.deepEqual(catB.pools.map(({ id }) => id), ['refs-pool-b']);

  // No credential of any kind rides along: neither a key nor a value.
  const raw = JSON.stringify(catA) + JSON.stringify(catB);
  assert.doesNotMatch(raw, /token|token_hash|secret|tokenPrefix|credential/i);
});

test('技能按来源各自成条：两台机器的同 slug 不合并，机器独有技能不伪造可派发的 ID', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '技能身份', loginMode: 'all' }, USER);
  holdMachine(f.ledger, testMachine('ids-x'));
  holdMachine(f.ledger, testMachine('ids-y'));
  f.ledger.setProjectMachines(project, [f.ledger.getMachine('ids-x')!.uid, f.ledger.getMachine('ids-y')!.uid], USER);

  // A host directory skill carrying the same slug as the machines' own.
  writeSkill(f.dir, 'deploy', '主机部署技能', '主机目录里的');
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: [project], roles: [], machine_ids: null }, USER);

  const local: Record<string, { slug: string; name: string; description: string }[]> = {
    'ids-x': [{ slug: 'deploy', name: 'X 的 deploy', description: 'X 机器上的部署技能' }],
    'ids-y': [{ slug: 'deploy', name: 'Y 的 deploy', description: 'Y 机器上的部署技能' }],
  };
  const hub = createNodes({ ...NODES_TUNED, ledger: f.ledger, log: () => {} });
  const app = await consoleApp(t, {
    f,
    nodes: { ...hub, reportedSkills: (id: string) => ({ digest: `digest-${id}`, synced: [], local_skills: local[id] ?? [] }) },
  });

  const cat = await catalogueOf(app, project);
  const ids = cat.skills.map(({ id }) => id);
  // Two origins, three entries: the same slug on two machines is two entries, and neither shadows
  // the host's own directory skill.
  for (const wanted of ['host:deploy', 'machine:ids-x:deploy', 'machine:ids-y:deploy']) {
    assert.deepEqual(ids.filter((id) => id === wanted), [wanted], `缺少 ${wanted}：${ids.join('、')}`);
  }
  assert.equal(ids.filter((id) => id.startsWith('machine:') && id.endsWith(':deploy')).length, 2, '两台机器的同 slug 技能被合并了');

  // What a Task's `skill_ids` takes for the host's own directory skill is `dir-<slug>`.
  const host = cat.skills.find(({ id }) => id === 'host:deploy')!;
  assert.equal(host.ref_id, 'dir-deploy');
  assert.equal(host.machine_id, null);
  assert.equal(host.origin, 'directory');
  assert.equal(host.slug, 'deploy');
  assert.equal(typeof host.revision, 'number');

  // A machine's own skill has no id the host can name, and says which machine it is on.
  for (const machineId of ['ids-x', 'ids-y']) {
    const entry = cat.skills.find(({ id }) => id === `machine:${machineId}:deploy`)!;
    assert.equal(entry.ref_id, null, '机器独有技能不该给出可派发的 ID');
    assert.equal(entry.slug, 'deploy');
    assert.equal(entry.origin, 'machine');
    assert.equal(entry.machine_id, machineId);
    assert.equal(entry.title, `${machineId === 'ids-x' ? 'X' : 'Y'} 的 deploy`);
  }
});

test('catalogue 里的 machines[].id 就是 create_task 的 machine_id 接受的标识', async (t) => {
  const { f, app, a, machineA } = await isolationSetup(t);
  const catA = await catalogueOf(app, a);
  const listed = catA.machines[0]!;
  assert.equal(listed.id, 'refs-a');

  const tools = toolsOver(f);
  const here = { projectId: a };
  const createTask = tools.list(here).find(({ name }) => name === 'create_task')!;
  const machineSchema = (createTask.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties.machine_id!;
  assert.deepEqual(machineSchema.enum, ['refs-a'], 'create_task 的 machine_id 枚举应当就是补全答案里那个 id');

  const created = await tools.call('create_task', { title: '机器解析', goal: '把这件事放到这台机器上做', machine_id: listed.id }, USER, here);
  assert.equal(created.isError, undefined, created.content[0]!.text);
  const task = f.ledger.listTasks({ projectId: a }).find(({ title }) => title === '机器解析')!;
  assert.equal(task.machine_id, listed.id);
  // The same registration behind it, by uid, and by the host the catalogue reported.
  assert.equal(f.ledger.getMachine(task.machine_id!)!.uid, machineA.uid);
  assert.equal(listed.detail, machineA.host);

  // The registration number is not what `machine_id` takes: the ledger refuses it.
  assert.throws(
    () => f.ledger.createTask({ projectId: a, title: '注册号', goal: 'g', acceptance: 'a', machineId: machineA.uid }, USER),
    /不在项目允许的机器范围内|机器不存在/,
  );
});

test('机器清单为空即不限制机器；只剩已删机器时一台都不列', async (t) => {
  const f = fixture(t);
  holdMachine(f.ledger, testMachine('free-a'));
  holdMachine(f.ledger, testMachine('free-b'));
  const open = f.ledger.createProject({ name: '不限制机器', loginMode: 'all' }, USER);
  // A project that names a machine and then loses it: `gone > 0` is not "any machine".
  const pinned = f.ledger.createProject({ name: '机器已删', loginMode: 'all' }, USER);
  f.ledger.setProjectMachines(pinned, [f.ledger.getMachine('free-b')!.uid], USER);
  const app = await consoleApp(t, { f });

  const free = await catalogueOf(app, open);
  assert.deepEqual(free.machines.map(({ id }) => id).sort(), ['free-a', 'free-b', 'h1']);

  f.ledger.deleteMachine('free-b', USER, { confirmed: true });
  const gone = await catalogueOf(app, pinned);
  assert.deepEqual(gone.machines, [], '允许的机器都已删除的项目不该列出任何机器');
  const afterDelete = await catalogueOf(app, open);
  assert.deepEqual(afterDelete.machines.map(({ id }) => id).sort(), ['free-a', 'h1'], '不限制机器的项目列出仍然活着的每一台');
});

test('空项目的六个分组都是空数组，project_id 原样回显', async (t) => {
  // No machine has ever joined: an unrestricted machine list has nothing to list.
  const f = fixture(t, {}, false);
  const app = await consoleApp(t, { f });
  const empty = f.ledger.createProject({ name: '空项目', loginMode: 'all' }, USER);
  const cat = await catalogueOf(app, empty);
  assert.equal(cat.project_id, empty);
  assert.deepEqual(cat.skills, []);
  assert.deepEqual(cat.knowledge, []);
  assert.deepEqual(cat.wiki_pages, []);
  assert.deepEqual(cat.tasks, []);
  assert.deepEqual(cat.machines, []);
  assert.deepEqual(cat.pools, []);
  assert.deepEqual(cat.has_more, { skills: false, knowledge: false, wiki_pages: false, tasks: false, machines: false, pools: false });
  assert.ok(!Number.isNaN(Date.parse(cat.generated_at)));
});

test('未登录的补全请求被拒，不存在的项目是 404', async (t) => {
  const f = fixture(t);
  const app = await consoleApp(t, { f });

  const anonymous = await fetch(`${app.url}/api/projects/${f.projectId}/composer-references`);
  assert.ok([401, 403].includes(anonymous.status), `未登录应当被拒，实际 ${anonymous.status}`);

  const missing = await app.get('/api/projects/no-such-project/composer-references');
  assert.equal(missing.status, 404);
});

// One project with a directory skill and a Wiki page of its own, another whose Wiki page must be
// refused here, and a real project file to prove files and references stay apart.
async function messageSetup(t: TestContext) {
  const f = fixture(t);
  const a = f.ledger.createProject({ name: '消息引用 A', loginMode: 'all' }, USER);
  const b = f.ledger.createProject({ name: '消息引用 B', loginMode: 'all' }, USER);
  writeSkill(f.dir, 'msg-skill', '消息技能', '用在消息里');
  f.ledger.putSkillBinding('msg-skill', { enabled: true, loading: 'on_demand', project_ids: [a], roles: [], machine_ids: null }, USER);
  const pageA = await ownerPageIn(f, { title: 'A 的知识', project_ids: [a] });
  const pageB = await ownerPageIn(f, { title: 'B 的知识', project_ids: [b] });
  const app = await consoleApp(t, { f });
  const upload = await fetch(`${app.url}/api/projects/${a}/files`, {
    method: 'POST',
    headers: { ...app.browser, 'Content-Type': 'text/plain', 'X-File-Name': 'note.txt' },
    body: Buffer.from('附件正文'),
  });
  assert.equal(upload.status, 201);
  const file = ((await upload.json()) as { file: { id: string } }).file;
  return { f, app, a, b, file, pageA, pageB };
}

const skillRef = (over: Record<string, unknown> = {}): ComposerReference =>
  ({ kind: 'skill', id: 'host:msg-skill', ref_id: 'dir-msg-skill', slug: 'msg-skill', title: '客户端伪造的技能名', detail: '客户端伪造', origin: 'directory', revision: null, machine_id: null, ...over } as ComposerReference);

// A Wiki reference as the console posts one: the page the owner picked, with labels the service
// must not trust.
function wikiRefOf(f: Fixture, page: WikiPage): ComposerWikiRef {
  return {
    kind: 'wiki', vault_id: page.vault_id, vault: '客户端伪造的库名', page_id: page.page_id, path: page.path,
    title: '客户端伪造的页名', detail: '客户端伪造', summary: '客户端伪造',
    loading: null,
    commit: f.ledger.wiki.getVault(page.vault_id).published_commit, indexed_commit: null,
  };
}

test('POST /api/messages 落库结构化引用，文件与引用互不混淆', async (t) => {
  const { f, app, a, file, pageA } = await messageSetup(t);
  const sent = await app.post('/api/messages', {
    text: '看这些',
    project_id: a,
    attachment_ids: [file.id],
    references: [skillRef(), wikiRefOf(f, pageA)],
  });
  assert.equal(sent.status, 201);
  const received = (await sent.json()) as { id: string };

  // The stored payload: the file id is still a bare string, the references are objects.
  const raw = f.ledger.getMessage(received.id).attachments_json!;
  assert.deepEqual(parseAttachmentIds(raw), [file.id]);

  // Conversation and list projections carry the grouped references.
  for (const path of [`/api/projects/${a}/conversation`, `/api/messages?project=${a}`]) {
    const body = (await (await app.get(path)).json()) as { messages: { id: string; attachments?: { id: string }[]; references?: { skills: { title: string }[]; wiki_pages: { title: string }[] } }[] };
    const message = body.messages.find(({ id }) => id === received.id)!;
    assert.deepEqual(message.attachments?.map(({ id }) => id), [file.id], `附件里只应有文件：${path}`);
    assert.deepEqual(message.references?.skills.map(({ title }) => title), ['消息技能']);
    assert.deepEqual(message.references?.wiki_pages.map(({ title }) => title), ['A 的知识']);
  }

  // The SSE projection hydrates both, and the references are the ledger's words.
  const event = hydrateMessageEvent(f.ledger, f.ledger.getMessage(received.id)) as {
    attachments?: { id: string }[];
    references?: {
      skills: { id: string; ref_id: string | null; slug: string | null; title: string; detail: string; origin: string; revision: number | null; machine_id: string | null }[];
      wiki_pages: { vault_id: string; vault: string; page_id: string; path: string; title: string; commit: string | null }[];
    };
  };
  assert.deepEqual(event.attachments?.map(({ id }) => id), [file.id]);
  const streamedSkill = event.references!.skills[0]!;
  assert.deepEqual(
    { id: streamedSkill.id, ref_id: streamedSkill.ref_id, slug: streamedSkill.slug, title: streamedSkill.title, detail: streamedSkill.detail, origin: streamedSkill.origin, machine_id: streamedSkill.machine_id },
    { id: 'host:msg-skill', ref_id: 'dir-msg-skill', slug: 'msg-skill', title: '消息技能', detail: '用在消息里', origin: 'directory', machine_id: null },
  );
  assert.equal(typeof streamedSkill.revision, 'number');
  // The Wiki chip's labels are the service's own, never the posted ones.
  const streamedWiki = event.references!.wiki_pages[0]!;
  assert.equal(streamedWiki.title, 'A 的知识');
  assert.equal(streamedWiki.page_id, pageA.page_id);
  assert.equal(streamedWiki.commit, f.ledger.wiki.getVault(pageA.vault_id).published_commit);

  // A message that names only a reference is not empty, and a message that names neither is.
  assert.equal((await app.post('/api/messages', { text: '  ', project_id: a, references: [skillRef()] })).status, 201);
  assert.equal((await app.post('/api/messages', { text: '  ', project_id: a })).status, 400);
});

test('POST /api/messages 拒绝跨项目引用、伪造形状与超量，且不写账本', async (t) => {
  const { f, app, a, b, pageB } = await messageSetup(t);
  const before = f.count('message');
  const refusals: [string, unknown][] = [
    ['别的项目的 Wiki 页面', [wikiRefOf(f, pageB)]],
    ['别的项目的任务', [{ kind: 'task', id: 'no-such-task', title: '不属于本项目', state: 'running', detail: '' }]],
    ['文件不是一个引用种类', [{ kind: 'file', id: 'f1', title: '装作文件' }]],
    ['形状不对', [{ kind: 'skill', title: '没有 id' }]],
    ['超过上限', Array.from({ length: 17 }, () => skillRef())],
  ];
  for (const [what, references] of refusals) {
    const response = await app.post('/api/messages', { text: `引用：${what}`, project_id: a, references });
    assert.equal(response.status, 400, `${what} 应当被拒`);
  }
  // The other project's own page is not refused for B, so the refusal above is about the project,
  // not about the page being unreadable at all.
  assert.equal((await app.post('/api/messages', { text: '引用自己的页', project_id: b, references: [wikiRefOf(f, pageB)] })).status, 201);
  // With no project named at all, a reference has nowhere to belong.
  assert.equal((await app.post('/api/messages', { text: '无项目', references: [skillRef()] })).status, 400);
  assert.equal(f.count('message'), before + 1, '被拒的消息一条都不写进账本；B 的那条写了');
});

test('客户端伪造的标题不会落库，服务端用账本派生的文案', async (t) => {
  const { f, app, a, pageA } = await messageSetup(t);
  const sent = await app.post('/api/messages', {
    text: '看这条引用',
    project_id: a,
    references: [skillRef({ title: '伪造文案不要落库', detail: '伪造文案不要落库' }), wikiRefOf(f, pageA)],
  });
  assert.equal(sent.status, 201);
  const received = (await sent.json()) as { id: string };
  const raw = f.ledger.getMessage(received.id).attachments_json!;
  assert.ok(!raw.includes('伪造文案不要落库'), `落库内容里不该有客户端文案：${raw}`);
  assert.ok(raw.includes('消息技能'), `落库内容应当带上账本里的标题：${raw}`);
  assert.ok(!raw.includes('客户端伪造的页名'), `落库内容里不该有客户端伪造的页名：${raw}`);
  assert.ok(raw.includes('A 的知识'), `落库内容应当带上账本里的页名：${raw}`);
});

test('[主人引用] 段落给出可以直接填进工具参数的准确标识', () => {
  assert.equal(renderComposerReferenceSection([]), null);
  const section = renderComposerReferenceSection([
    { kind: 'skill', id: 'host:frontend-verify', ref_id: 'dir-frontend-verify', slug: 'frontend-verify', title: '前端验证', detail: 'x', origin: 'directory', revision: 11, machine_id: null },
    { kind: 'skill', id: 'ledger:01ABC', ref_id: '01ABC', slug: null, title: '账本技能', detail: 'x', origin: 'ledger', revision: 3, machine_id: null },
    { kind: 'knowledge', id: '01ABC', revision: 7, title: '发布流程', detail: 'x', scope: 'project', loading: 'on_demand' },
    { kind: 'knowledge', id: '01GLOB', revision: 2, title: '全局规范', detail: 'x', scope: 'global', loading: 'resident' },
    { kind: 'wiki', vault_id: 'v1', vault: '核心库', page_id: 'docs/deploy', path: 'docs/deploy.md', title: '部署说明', detail: 'x', loading: 'on_demand', commit: '7333b698', indexed_commit: '7333b698' },
    { kind: 'wiki', vault_id: 'v2', vault: '旧库', page_id: 'docs/legacy', path: 'docs/legacy.md', title: '旧部署说明', detail: 'x', loading: 'resident', commit: 'aaaa1111', indexed_commit: 'bbbb2222' },
    { kind: 'task', id: '01XYZ', title: '修登录页的提示', state: 'running', detail: '01XYZ' },
    { kind: 'machine', id: 'gpu-01', name: 'gpu-01', pool_id: null, ephemeral: false, detail: 'host' },
    { kind: 'pool', id: 'kr', name: 'kr', detail: '' },
  ])!;
  assert.deepEqual(section.split('\n'), [
    '[主人引用] 以下为本条消息由主人在控制台显式引用的对象，请直接使用这些准确标识（不要另行搜索、不要改写）：',
    '- 技能 前端验证（skill_id=dir-frontend-verify, slug=frontend-verify, 来源=本机目录技能）',
    '- 技能 账本技能（skill_id=01ABC, 来源=账本技能）',
    '- 知识 发布流程（knowledge_id=01ABC@7, 范围=项目, 加载=按需）',
    '- 知识 全局规范（knowledge_id=01GLOB@2, 范围=全局, 加载=常驻）',
    // One commit when the pin and the index agree; both, told apart, when they do not.
    '- Wiki 页面 部署说明（wiki:v1/docs/deploy.md, 提交=7333b698）',
    '- Wiki 页面 旧部署说明（wiki:v2/docs/legacy.md, 读取提交=aaaa1111, 索引提交=bbbb2222）',
    '- 任务 修登录页的提示（task_id=01XYZ, 状态=running）',
    '- 机器 gpu-01（machine_id=gpu-01）',
    '- 算力池 kr（pool_id=kr）',
  ]);
  // A machine-local skill has no id `skill_ids` takes, and the line says so instead of offering one.
  assert.deepEqual(
    renderComposerReferenceSection([
      { kind: 'skill', id: 'machine:refs-a:local-a', ref_id: null, slug: 'local-a', title: '本机技能', detail: 'x', origin: 'machine', revision: null, machine_id: 'refs-a' },
    ])!.split('\n')[1],
    '- 机器本机技能 本机技能（不在主机技能目录里，不能填 skill_ids；只在机器 refs-a 上可用，本机 slug=local-a）',
  );
});

test('offset 分页：第 2 页与第 1 页不重叠，has_more 到最后一页为 false', async (t) => {
  const f = fixture(t);
  const project = f.ledger.createProject({ name: '分页', loginMode: 'all' }, USER);
  for (let index = 0; index < 100; index += 1) {
    f.ledger.createTask({ projectId: project, title: `分页任务 ${String(index).padStart(3, '0')}`, goal: 'g', acceptance: 'a' }, USER);
  }
  const app = await consoleApp(t, { f });

  // The first page is the browse cap; the rest is held back and the answer says so.
  const first = await catalogueOf(app, project);
  assert.equal(first.tasks.length, 80, '浏览上限是 80');
  assert.equal(first.has_more.tasks, true);
  assert.deepEqual(Object.keys(first.has_more).sort(), ['knowledge', 'machines', 'pools', 'skills', 'tasks', 'wiki_pages']);

  const second = await catalogueOf(app, project, { offset: 80 });
  assert.equal(second.tasks.length, 20);
  assert.equal(second.has_more.tasks, false, '取到最后一页就没有更多了');
  const firstIds = new Set(first.tasks.map(({ id }) => id));
  assert.deepEqual(second.tasks.filter(({ id }) => firstIds.has(id)), [], '第 2 页不该重复第 1 页');
  assert.equal(new Set([...first.tasks, ...second.tasks].map(({ id }) => id)).size, 100, '两页合起来正好是全部任务');

  // The offset walks the search's own order too, and is the same slice of the same group.
  const searched = await catalogueOf(app, project, { q: '分页任务', offset: 90 });
  assert.equal(searched.tasks.length, 10);
  assert.equal(searched.has_more.tasks, false);

  // Past the end: every group empty, and no group claims to hold anything back.
  const beyond = await catalogueOf(app, project, { offset: 1_000 });
  assert.deepEqual([beyond.skills, beyond.knowledge, beyond.wiki_pages, beyond.tasks, beyond.machines, beyond.pools], [[], [], [], [], [], []]);
  assert.deepEqual(beyond.has_more, { skills: false, knowledge: false, wiki_pages: false, tasks: false, machines: false, pools: false });

  // Blank is the first page, as if it were never sent.
  assert.equal((await app.get(`/api/projects/${project}/composer-references?offset=`)).status, 200);
  // Anything that is not a whole, non-negative number is refused rather than rounded.
  for (const bad of ['-1', 'abc', '1.5']) {
    const response = await app.get(`/api/projects/${project}/composer-references?offset=${bad}`);
    assert.equal(response.status, 400, `offset=${bad} 应当被拒`);
  }
});

// A machine is offered only if a round of this project could really land on it, by the one
// judgment createRun makes (`ledger.machineAllowedInRange`): a machine another project spawned,
// and one whose pool does not name this project, are not candidates — and resolve and the
// message route refuse them too, so the menu cannot offer what sending would then reject.
async function machineAccessFixture(t: TestContext) {
  const f = fixture(t);
  const a = f.ledger.createProject({ name: '可见 A', loginMode: 'all' }, USER);
  const b = f.ledger.createProject({ name: '可见 B', loginMode: 'all', spawnMachines: true }, USER);
  // B's own spawned machine: the invite it came in under names B, so only B may use it.
  const taskB = f.ledger.createTask({ projectId: b, title: 'B 的任务', goal: 'g', acceptance: 'a' }, USER);
  holdMachine(f.ledger, testMachine('scoped-b'));
  const invite = f.ledger.createInvite({ taskId: taskB.id, executors: null, ttlMs: 60_000, maxMachines: 1 }, USER);
  f.force('UPDATE machine SET invite_id = ? WHERE id = ?', invite.id, 'scoped-b');
  assert.equal(f.ledger.getMachine('scoped-b')!.scope?.project_id, b, '这台机器应当只属于 B');
  // Two pool machines: one in a pool only B may use, one in a pool A may use. Which project a
  // pool allows is the pool's own answer, not the project's machine list.
  f.ledger.nodePools.createPool({ id: 'pool-b-only', name: 'B 专属池', description: '只给 B', max_nodes: null, project_ids: [b] }, USER);
  f.ledger.nodePools.createPool({ id: 'pool-for-a', name: 'A 的池', description: '给了 A', max_nodes: null, project_ids: [a] }, USER);
  for (const [machine, pool] of [['pool-node-b', 'pool-b-only'], ['pool-node-a', 'pool-for-a']] as const) {
    holdMachine(f.ledger, testMachine(machine));
    f.force('UPDATE machine SET pool_id = ? WHERE id = ?', pool, machine);
  }

  for (const id of ['scoped-b', 'pool-node-b', 'pool-node-a']) {
    writeSkill(f.dir, id, id, 'Directory binding');
    f.ledger.putSkillBinding(id, { enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: [id] }, USER);
  }
  const local = ['scoped-b', 'pool-node-b', 'pool-node-a', 'h1'];
  const localSkills = (id: string) => (local.includes(id) ? [{ slug: 'local', name: `${id} 本机技能`, description: '只在这台上' }] : []);
  const hub = createNodes({ ...NODES_TUNED, ledger: f.ledger, log: () => {} });
  const app = await consoleApp(t, {
    f,
    nodes: { ...hub, reportedSkills: (id: string) => ({ digest: `digest-${id}`, synced: [], local_skills: localSkills(id) }) },
  });

  return { f, a, b, app, local };
}

test('机器与算力池按派发的同一条判定可见：别的项目的专属机器与别的池的机器都不出现', async (t) => {
  const { f, a, b, app, local } = await machineAccessFixture(t);
  const catA = await catalogueOf(app, a);
  assert.deepEqual(catA.machines.map(({ id }) => id).sort(), ['h1', 'pool-node-a'], '别的项目的专属机器与别的池的机器都不该出现');
  const skillsA = catA.skills.map(({ id }) => id);
  assert.ok(skillsA.includes('machine:pool-node-a:local'), '本项目可用的机器，本机技能要在');
  assert.ok(!skillsA.some((id) => id.startsWith('machine:scoped-b:')), 'B 专属机器的本机技能漏进了 A');
  assert.ok(!skillsA.some((id) => id.startsWith('machine:pool-node-b:')), '别的池的机器本机技能漏进了 A');

  for (const id of ['scoped-b', 'pool-node-b']) {
    assert.ok(!skillsA.includes('host:' + id));
    const allowed = (await catalogueOf(app, b)).skills.find((skill) => skill.id === 'host:' + id);
    assert.ok(allowed);
    assert.equal((await app.post('/api/messages', { text: id, project_id: a, references: [allowed] })).status, 400);
  }

  // B sees its own spawned machine and its own pool's machine, and not A's pool machine.
  assert.deepEqual((await catalogueOf(app, b)).machines.map(({ id }) => id).sort(), ['h1', 'pool-node-b', 'scoped-b']);

  // The same judgment on the way in: resolve refuses both of A's, and a machine-local skill of
  // one of them with it; the message route refuses them and writes nothing.
  const refs = createComposerRefs(f.ledger, { localSkills: (id) => (local.includes(id) ? [{ slug: 'local', name: `${id} 本机技能`, description: '' }] : null) });
  const machineRef = (id: string): ComposerReference => ({ kind: 'machine', id, name: id, pool_id: null, ephemeral: false, detail: '' });
  const machineSkillRef = (machineId: string): ComposerReference =>
    ({ kind: 'skill', id: `machine:${machineId}:local`, ref_id: null, slug: 'local', title: '客户端伪造', detail: '', origin: 'machine', revision: null, machine_id: machineId });
  for (const id of ['scoped-b', 'pool-node-b']) {
    await assert.rejects(() => refs.resolve(a, [machineRef(id)]), /不属于本项目/, `resolve 应当拒收 ${id}`);
    await assert.rejects(() => refs.resolve(a, [machineSkillRef(id)]), /不属于本项目/, `resolve 应当拒收 ${id} 的本机技能`);
  }
  const resolvedForB = (await refs.resolve(b, [machineRef('scoped-b')]))[0]!;
  assert.deepEqual(
    resolvedForB.kind === 'machine' ? { id: resolvedForB.id, name: resolvedForB.name, detail: resolvedForB.detail } : null,
    { id: 'scoped-b', name: 'scoped-b', detail: 'scoped-b' },
  );

  const before = f.count('message');
  for (const id of ['scoped-b', 'pool-node-b']) {
    const refused = await app.post('/api/messages', { text: `引用 ${id}`, project_id: a, references: [machineRef(id)] });
    assert.equal(refused.status, 400, `引用 ${id} 应当被拒`);
  }
  assert.equal((await app.post('/api/messages', { text: '引用 B 的机器', project_id: b, references: [machineRef('scoped-b')] })).status, 201);
  assert.equal(f.count('message'), before + 1, '被拒的消息一条都不写进账本；B 的那条写了');
});


test('a resident whitelist and project-authorized pools both contribute composer machines and skills', async (t) => {
  const { f, a, b, app } = await machineAccessFixture(t);
  f.ledger.setProjectMachines(a, [f.ledger.getMachine('h1')!.uid], USER);
  const allowed = await catalogueOf(app, a);
  assert.deepEqual(allowed.machines.map((ref) => ref.id).sort(), ['h1', 'pool-node-a']);
  const poolRefs = (catalogue: ComposerReferenceCatalogue, id: string) => [
    ...catalogue.machines.filter((ref) => ref.id === id),
    ...catalogue.skills.filter((ref) => ref.id === 'machine:' + id + ':local' || ref.id === 'host:' + id),
  ];
  const accepted = poolRefs(allowed, 'pool-node-a');
  assert.equal(accepted.length, 3);
  assert.equal((await app.post('/api/messages', { text: 'Picked', project_id: a, references: accepted })).status, 201);
  assert.deepEqual(poolRefs(allowed, 'pool-node-b'), []);
  const outside = poolRefs(await catalogueOf(app, b), 'pool-node-b');
  assert.equal(outside.length, 3);
  for (const ref of outside) {
    assert.equal((await app.post('/api/messages', { text: 'Picked', project_id: a, references: [ref] })).status, 400);
  }
});

// A directory skill bound to a machine is offered only where that machine is in the project's own
// range, on browse and on send alike; the machine list is re-read at send, so a machine deleted
// after the menu was built takes the skill with it. (The skill directory scan is cached for two
// seconds, so both bindings are in place before the first menu read.)
test('a machine-bound directory skill is offered only where that machine is usable', async (t) => {
  const { f, a, b, app } = await machineAccessFixture(t);
  holdMachine(f.ledger, testMachine('temporary'));
  writeSkill(f.dir, 'bound-to-b', '绑给 B 机器的技能', '只在 B 专属机器上');
  writeSkill(f.dir, 'bound-to-temp', '绑给临时机器的技能', '只在临时机器上');
  const bind = (slug: string, machineIds: string[]) =>
    f.ledger.putSkillBinding(slug, { enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: machineIds }, USER);
  bind('bound-to-b', ['scoped-b']);
  bind('bound-to-temp', ['temporary']);

  const catA = await catalogueOf(app, a);
  assert.equal(catA.skills.some(({ id }) => id === 'host:bound-to-b'), false, '别的项目专属机器上的技能不该出现在 A');
  const forA = catA.skills.find(({ id }) => id === 'host:bound-to-temp')!;
  assert.ok(forA, 'A 可用机器绑定的技能应当出现');
  const allowedForB = (await catalogueOf(app, b)).skills.find(({ id }) => id === 'host:bound-to-b')!;
  assert.ok(allowedForB);
  assert.equal((await app.post('/api/messages', { text: 'Picked', project_id: a, references: [allowedForB] })).status, 400);
  assert.equal((await app.post('/api/messages', { text: 'Picked', project_id: a, references: [forA] })).status, 201);

  // The machine is gone: the binding matches no live machine, so the skill is offered nowhere.
  const before = f.count('message');
  f.ledger.deleteMachine('temporary', USER, { confirmed: true });
  assert.equal((await catalogueOf(app, a)).skills.some(({ id }) => id === 'host:bound-to-temp'), false, '机器删掉后技能无处可用');
  assert.equal((await app.post('/api/messages', { text: 'Picked', project_id: a, references: [forA] })).status, 400);
  assert.equal(f.count('message'), before, '被拒的消息一条都不写进账本');
});
