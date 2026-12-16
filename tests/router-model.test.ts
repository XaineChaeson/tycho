// An owner choice must not mutate a shared login, leak to another driver, or follow a stale
// probe across machines. A committed edit must replace a warm driver at the next turn.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, USER, claudeTier } from './helpers.ts';
import { stage, until, signIn } from './stage.ts';
import { projectRouterCandidates } from '../service/router-accounts.ts';
import { routerScopeChoice, routerTargetReader } from '../service/router-target-reader.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';

const choice = { model: 'fixture-next', effort: 'high' };
const models = [
  { id: 'fixture-base', efforts: ['low'] },
  { id: choice.model, efforts: [choice.effort] },
];
const tiers = { standard: claudeTier('fixture-base') };

test('same global login tier update takes effect on the next input without a manual restart', async (t) => {
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) =>
    String(url).startsWith('https:') ? Response.json({ data: [] }) : localFetch(url, init),
  );
  const s = stage(t, {});
  const service = await s.start(
    {},
    {
      logins: { shared: { id: 'shared', name: 'shared', executor: 'claude', tiers } },
      credentials: { shared: 'fixture-token' },
      settings: { 'router.account': 'shared', 'router.tier': 'standard' },
    },
  );
  await s.greet(service);
  const project = s.project(service);
  const segment = service.ledger.currentSegment(project)!.id;
  const signed = await signIn(service);
  const updated = await fetch(signed.base + '/api/accounts/shared', {
    method: 'PUT',
    headers: { Cookie: signed.cookie, Origin: signed.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ executor: 'claude', tiers: { standard: claudeTier(choice.model) } }),
  });
  assert.equal(updated.status, 200);
  const id = s.say(service, '接着说');
  await until(() => service.ledger.getMessage(id).state === 'processed', '下一轮已回答');
  assert.equal(s.routerStarts(), 2);
  assert.equal(service.ledger.currentSegment(project)!.id, segment);
  const starts = readFileSync(join(s.dataDir, 'fake.log'), 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
    .filter((x) => x.argv);
  const argv = starts.at(-1).argv;
  assert.equal(JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8')).model, choice.model);
  assert.equal(
    service.ledger.routerTurnTrace(project, id, null).exchanges.filter((x) => x.phase === 'request').length,
    1,
  );
});

test('scope selection is durable, independent of login inheritance, and filters subscription machines on every read', (t) => {
  const f = fixture(t, {}, false);
  const { ledger, projectId } = f;
  const identity = { quotaOwner: 'fixture-owner' };
  const reports = new Map<string, NodeExecutorReport>();
  const ids = ['here', 'near', 'far'].map((id) => {
    ledger.joinMachine(
      {
        id,
        nodeId: id,
        host: id,
        local: id === 'here',
        platform: 'linux',
        tokenHash: 'fixture-' + id,
        ephemeral: false,
        source: null,
      },
      USER,
    );
    ledger.putMachineLogin({ machine: id, executor: 'claude', tiers }, USER);
    const login = ledger.getMachineLogin(id, 'claude')!;
    ledger.noteIdentity(login.id, identity);
    reports.set(id, {
      at: new Date().toISOString(),
      executors: [
        {
          executor: 'claude',
          version: '2.1.309',
          installed: true,
          logged_in: true,
          identity,
          models: { list: id === 'near' ? models.slice(0, 1) : models },
        },
      ],
    });
    return login.id;
  });
  const store = { list: () => ledger.listMachineLogins(), get: (id: string) => ledger.getMachineLoginById(id) };
  const probes: string[] = [];
  const nodes = {
    connected: () => true,
    supportsLeadTurns: () => true,
    reportedExecutors: (id: string) => {
      probes.push(id);
      return reports.get(id)!;
    },
  };
  const ref = projectRouterCandidates(ledger, store, projectId).find((row) => row.subscription)!.id;
  ledger.setProjectRouter(projectId, ref, 'standard', USER);
  const lead = ledger.createLead(projectId, { name: '资料', charter: '整理' }, USER);
  const read = routerTargetReader(ledger, store, nodes);
  const target = (id: string | null = null) => read(projectId, id, routerScopeChoice(ledger, projectId, id));
  ledger.setRouterModel(projectId, null, choice, USER);
  ledger.setRouterModel(projectId, lead.id, { effort: 'low' }, USER);
  assert.deepEqual(f.open().routerModel(projectId, null), choice);
  assert.equal(routerScopeChoice(ledger, projectId, lead.id).source, 'project');
  assert.deepEqual(target().requested, choice);
  assert.deepEqual(target(lead.id).requested, { model: 'fixture-base', effort: 'low' });
  assert.equal(store.get(ids[0]!)!.tiers.standard!.text, tiers.standard.text);
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ['near', 'far'] }, USER);
  probes.length = 0;
  assert.equal(target().account_id, ids[2]);
  assert.deepEqual(probes, ['near', 'far'], 'one live report per machine within one synchronous decision');
  reports.get('far')!.at = '2000-01-01T00:00:00Z';
  assert.match(target().problem ?? '', /模型|目录/);
  reports.get('far')!.at = new Date().toISOString();
  ledger.setProjectLogins(projectId, ids.slice(0, 2), USER);
  assert.ok(target().problem);
  ledger.setProjectLogins(projectId, ids, USER);
  ledger.setProjectRouter(projectId, ids[1]!, 'standard', USER);
  assert.ok(target().problem);
  ledger.setRouterModel(projectId, null, null, USER);
  assert.equal(target().account_id, ids[1]);
  assert.equal(target().problem, null);
});

test('console applies a model alone atomically, scoped to the next input, and can clear without a catalog', async (t) => {
  const s = stage(t, {});
  const release = join(s.dataDir, 'release');
  process.env.FAKE_CLAUDE_RELEASE_TURN = release;
  const report: NodeExecutorReport = {
    at: new Date().toISOString(),
    executors: [{ executor: 'claude', installed: true, version: '2.1.309', logged_in: true, models: { list: models } }],
  };
  const service = await s.start({ reportedExecutors: () => report });
  const { ledger } = service;
  const project = s.project(service);
  ledger.joinMachine(
    {
      id: 'here',
      nodeId: 'here',
      host: 'here',
      platform: 'linux',
      tokenHash: 'fixture-here',
      ephemeral: false,
      local: true,
      source: null,
    },
    USER,
  );
  ledger.putMachineLogin({ machine: 'here', executor: 'claude', tiers }, USER);
  const login = ledger.getMachineLogin('here', 'claude')!;
  ledger.setProjectRouter(project, login.id, 'standard', USER);
  const lead = ledger.createLead(project, { name: '资料', charter: '整理' }, USER);
  const signed = await signIn(service);
  const put = (patch: unknown, path = '') =>
    fetch(signed.base + '/api/projects/' + project + path, {
      method: 'PUT',
      headers: { Cookie: signed.cookie, Origin: signed.base, 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  await s.greet(service);
  const ctx = ledger.currentContext(project)!;
  const stale = await fetch(signed.base + '/api/messages', {
    method: 'POST',
    headers: { Cookie: signed.cookie, Origin: signed.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ project_id: project, topic: 'stale', text: '不要送到新话题' }),
  });
  assert.equal(stale.status, 409);
  const running = s.say(service, '长回合');
  await until(
    () => ledger.listMessages({ projectId: project, limit: 10 }).some((row) => row.text.includes('开始做')),
    '当前回合已经输出',
  );
  assert.equal((await put({ router_model: { model: 'not-listed' } })).status, 400);
  const updated = await put({ topic: ctx.segment_id, selection: choice }, '/chat-model');
  assert.equal(updated.status, 200);
  assert.deepEqual(((await updated.json()) as { selection: unknown }).selection, choice);
  assert.equal((await put({ router_model: { effort: 'low' } }, '/leads/' + lead.id)).status, 200);
  assert.equal(ledger.findLead(lead.id)?.router_account, null);
  const first = s.say(service, '新值');
  assert.equal(ledger.getMessage(first).state, 'received');
  writeFileSync(release, '');
  await until(() => ledger.getMessage(first).state === 'processed', '主负责人新值');
  assert.equal(ledger.currentContext(project)?.id, ctx.id);
  assert.equal(ledger.routerReceipts([running]).get(running)?.requested.model, 'fixture-base');
  assert.equal(s.turnsSeen().filter((text) => text === '新值').length, 1);
  assert.deepEqual(ledger.routerReceipts([first]).get(first)?.requested, choice);
  assert.deepEqual(ledger.routerReceipts([first]).get(first)?.confirmed, {});
  const second = ledger.receiveMessage({
    channel: 'console',
    actor: 'console',
    externalId: 'lead',
    text: '整理',
    projectId: project,
    leadId: lead.id,
  });
  service.session.kick();
  await until(() => ledger.getMessage(second.id).state === 'processed', '分管按独立强度回答');
  assert.deepEqual(ledger.routerReceipts([second.id]).get(second.id)?.requested, {
    model: 'fixture-base',
    effort: 'low',
  });
  assert.equal((await put({ name: '不应生效', router_model: { model: 'not-listed' } })).status, 400);
  assert.notEqual(ledger.getProject(project).name, '不应生效');
  assert.deepEqual(ledger.routerModel(project, null), choice);
  report.at = '2000-01-01T00:00:00Z';
  const waiting = s.say(service, '恢复');
  await until(
    () => service.session.status().projects.some((row) => row.remote_notice?.message.includes('刷新')),
    '等探测',
  );
  assert.equal(ledger.getMessage(waiting).state, 'received');
  assert.equal((await put({ router_model: null })).status, 200);
  assert.equal(ledger.getMessage(waiting).state, 'received');
  report.at = new Date().toISOString();
  const following = s.say(service, '恢复后新输入');
  await until(() => ledger.getMessage(following).state === 'processed', '恢复默认后新输入回答');
  assert.deepEqual(ledger.routerReceipts([waiting]).get(waiting)?.requested, choice);
  assert.equal(ledger.routerReceipts([following]).get(following)?.requested.model, 'fixture-base');
  assert.equal(ledger.currentContext(project)?.segment_id, ctx.segment_id);
  assert.notEqual(ledger.currentContext(project)?.id, ctx.id);
  assert.equal(s.turnsSeen().filter((text) => text === '恢复').length, 1);
  assert.equal(ledger.getMachineLogin('here', 'claude')?.tiers.standard?.text, tiers.standard.text);
});

for (const when of ['before', 'after'] as const)
  test('recover a model edit after a crash ' + when + ' commit', async (t) => {
    const s = stage(t, {});
    const live = await s.start();
    const project = s.project(live);
    const fired = s.crashAt('project.update', when);
    assert.throws(() => live.ledger.setRouterModel(project, null, choice, USER));
    await fired;
    await s.wreck(live);
    const next = await s.start();
    assert.deepEqual(next.ledger.routerModel(project, null), when === 'before' ? null : choice);
    next.ledger.setRouterModel(project, null, null, USER);
    assert.equal(next.ledger.routerModel(project, null), null);
  });

test('exhaustion keeps the pin or finds an authorized compatible backup without changing slot order', (t) => {
  const { ledger, projectId } = fixture(t, {}, false);
  ledger.joinMachine(
    {
      id: 'here',
      nodeId: 'here',
      host: 'here',
      platform: 'linux',
      tokenHash: 'fixture-here',
      ephemeral: false,
      local: true,
      source: null,
    },
    USER,
  );
  const ids = ['primary', 'incompatible', 'fallback', 'disabled'];
  for (const id of ids) {
    ledger.putAccount({ id, name: id, executor: 'claude', tiers }, USER, 'ref-' + id);
    ledger.noteModels(id, id === 'incompatible' ? models.slice(0, 1) : models, new Date().toISOString());
  }
  ledger.setProjectLogins(projectId, ids, USER);
  ledger.setTierDispatchSlots('standard', { p1: ['incompatible'], p2: ['fallback'], off: ['disabled'] });
  ledger.setRouterModel(projectId, null, choice, USER);
  const report = {
    at: new Date().toISOString(),
    executors: [{ executor: 'claude', installed: true, version: '2.1.309', logged_in: true }],
  };
  const store = { list: () => ledger.listAccounts(), get: (id: string) => ledger.getAccount(id) };
  const read = routerTargetReader(ledger, store, { reportedExecutors: () => report });
  const target = (source: 'global' | 'project' = 'global') =>
    read(projectId, null, { account: 'primary', tier: 'standard', source });
  assert.equal(target().problem, null);
  report.executors[0]!.version = 'unknown';
  assert.ok(target().problem);
  report.executors[0]!.version = '2.1.309';
  ledger.restRouterLogin('primary', { message: 'usage limit reached' });
  assert.equal(target().account_id, 'fallback');
  assert.deepEqual(target().requested, choice);
  assert.match(target('project').problem ?? '', /固定/);
  ledger.noteModels('fallback', models, '2000-01-01T00:00:00Z');
  assert.match(target().problem ?? '', /候补/);
  ledger.setRouterModel(projectId, null, null, USER);
  assert.equal(target().account_id, 'incompatible');
});

test('a later selection cannot retarget accepted inputs or merge two distinct requests', (t) => {
  const { ledger, projectId: p } = fixture(t, {}, false);
  ledger.setWhitelist({ console: ['console'] }, USER);
  const send = (text: string) =>
    ledger.receiveMessage({ projectId: p, channel: 'console', actor: 'console', externalId: text, text }).id;
  const first = send('默认');
  ledger.setRouterModel(p, null, { executor: 'claude', ...choice }, USER);
  const second = send('换模型');
  ledger.setRouterModel(p, null, null, USER);
  assert.equal(ledger.turnModel(p, null), null);
  ledger.takeNextTurn(p);
  assert.equal(ledger.turnModel(p, null), null);
  assert.equal(ledger.peekSteerableMessages(p, null).length, 0);
  ledger.finishMessage(first, 'processed');
  assert.deepEqual(ledger.turnModel(p, null), { executor: 'claude', ...choice });
  assert.equal(ledger.takeNextTurn(p)?.message.id, second);
});

test('joining old topics is scoped, paged, reversible and never moves the original messages', (t) => {
  const { ledger, projectId: p } = fixture(t, {}, false);
  ledger.setWhitelist({ console: ['console'] }, USER);
  const first = ledger.ensureSegment(p).id;
  const send = (text: string) => {
    const id = ledger.receiveMessage({ projectId: p, channel: 'console', actor: 'console', externalId: text, text }).id;
    ledger.takeNextTurn(p);
    ledger.finishMessage(id, 'processed');
    return id;
  };
  const before = send('更正，先等确认');
  ledger.setRouterModel(p, null, choice, USER);
  const current = ledger.newTopic(p, USER).id;
  assert.equal(ledger.routerModel(p, null), null);
  const after = send('继续');
  const other = ledger.ensureSegment(ledger.createProject({ name: '另一项目' }, USER)).id;
  assert.throws(() => ledger.linkTopic(p, null, current, other, true, USER));
  assert.equal(ledger.countMessages({ segmentId: current }), 1);
  ledger.linkTopic(p, null, current, first, true, USER);
  assert.equal(ledger.countMessages({ segmentId: current }), 2);
  assert.equal(ledger.findTopicMessages(p, null, '先等确认')[0]?.id, before);
  assert.deepEqual(ledger.findTopicMessages(p, 'another', '先等确认'), []);
  assert.deepEqual(
    ledger.listMessages({ segmentId: current, limit: 1, before: after }).map((m) => m.id),
    [before],
  );
  assert.equal(ledger.getMessage(before).segment_id, first);
  assert.equal(ledger.recoveryChatRows(p, current, null, 10, 4096).length, 2);
  assert.equal(ledger.evidenceText({ projectId: p, leadId: null, segmentId: current }, before), '更正，先等确认');
  ledger.linkTopic(p, null, current, first, false, USER);
  assert.equal(ledger.countMessages({ segmentId: current }), 1);
  assert.equal(ledger.evidenceText({ projectId: p, leadId: null, segmentId: current }, before), undefined);
});

test('worker inputs keep the choice at acceptance and split consecutive batches without changing login defaults', (t) => {
  const { ledger, projectId } = fixture(t, {}, false);
  const { id } = ledger.createTask({ projectId, title: '验证', goal: '验证', acceptance: '完成' }, USER);
  const first = ledger.addInput(id, '旧输入', USER);
  const selection = { ...choice, executor: 'claude' };
  ledger.setWorkerModel(id, selection, USER);
  const next = ledger.addInput(id, '新输入', USER);
  ledger.setWorkerModel(id, null, USER);
  ledger.addInput(id, '默认', USER);
  assert.deepEqual(
    ledger.workerBatch(id).inputs.map((x) => x.id),
    [first],
  );
  ledger.voidInput(first, USER);
  assert.deepEqual(
    ledger.workerBatch(id).inputs.map((x) => x.id),
    [next],
  );
  assert.deepEqual(ledger.workerBatch(id).selection, selection);
  ledger.voidInput(next, USER);
  assert.equal(ledger.workerBatch(id).selection, null);
});

test('only an inherited default can cross executors and the accepted selection never pins a login', (t) => {
  const { ledger, projectId } = fixture(t, {}, false);
  ledger.joinMachine(
    {
      id: 'here',
      nodeId: 'here',
      host: 'here',
      local: true,
      platform: 'linux',
      tokenHash: 'fixture',
      ephemeral: false,
      source: null,
    },
    USER,
  );
  ledger.putMachineLogin({ machine: 'here', executor: 'claude', tiers }, USER);
  ledger.putMachineLogin(
    {
      machine: 'here',
      executor: 'gemini',
      tiers: { standard: { kind: 'content', text: JSON.stringify({ model: 'fixture-base' }) } },
    },
    USER,
  );
  const list = ['claude', 'gemini'].map((e) => ledger.getMachineLogin('here', e)!);
  const store = { list: () => list, get: (id: string) => list.find((l) => l.id === id) };
  const read = routerTargetReader(ledger, store, {
    reportedExecutors: () => ({
      at: new Date().toISOString(),
      executors: list.map((l) => ({
        executor: l.executor,
        installed: true,
        logged_in: true,
        version: '9.9.9',
        models: { list: models },
      })),
    }),
  });
  const binding = { account: list[0]!.id, tier: 'standard', source: 'global' as const };
  ledger.setRouterModel(projectId, null, { executor: 'gemini', model: 'fixture-base' }, USER);
  assert.equal(read(projectId, null, binding).executor, 'gemini');
  assert.ok(read(projectId, null, { ...binding, source: 'project' }).problem);
  assert.equal(ledger.getProject(projectId).router_account, null);
});

test('Worker Run freezes only the matching input, renders the selected tier and rechecks the probe', (t) => {
  const report = {
    executor: 'claude',
    installed: true,
    logged_in: true,
    asked_at: new Date().toISOString(),
    version: '2.1.309',
  };
  const f = fixture(t, { localRouteModels: () => models, workerReport: () => report });
  const { ledger } = f;
  const task = f.queuedTask();
  const selection = { executor: 'claude', ...choice };
  ledger.setWorkerModel(task.id, selection, USER);
  const first = ledger.addInput(task.id, '先做这条', USER);
  ledger.setWorkerModel(task.id, null, USER);
  const next = ledger.addInput(task.id, '换回默认', USER);
  const login = ledger.routeLogins(task, [f.login.login])[0]!;
  assert.ok(login);
  const snapshot = { ...f.login.snapshot, tier_origin_key: 'standard', tier_value: login.tiers.standard };
  const launch = () => ledger.createRun(task.id, { ...f.login, login, snapshot }, USER);
  report.asked_at = '2001-01-01T00:00:00Z';
  assert.throws(launch, /路由/);
  report.asked_at = new Date().toISOString();
  const run = JSON.parse(launch().snapshot_json);
  assert.deepEqual(run.worker_model, selection);
  assert.equal(JSON.parse(run.tier_value.text).model, choice.model);
  assert.deepEqual(run.inputs, [{ id: first, text: '先做这条' }]);
  assert.deepEqual(ledger.workerBatch(task.id).inputs, [{ id: next, text: '换回默认' }]);
});

test('managed Host uses its own command and account with no node and after retirement', async t => {
  const s = stage(t, {});
  const service = await s.start({ reportedExecutors: () => null }, {
    logins: { shared: { id: 'shared', name: 'shared', executor: 'claude', tiers } },
    credentials: { shared: 'fixture-token' },
    settings: { 'router.account': 'shared', 'router.tier': 'standard', 'router.cli': process.execPath },
  });
  const { ledger } = service;
  const project = s.project(service);
  const lead = ledger.createLead(project, { name: '资料', charter: '整理' }, USER);
  const signed = await signIn(service);
  const url = signed.base + '/api/projects/' + project + '/chat-model';
  const headers = { Cookie: signed.cookie, Origin: signed.base, 'Content-Type': 'application/json' };
  const get = async (path = '') => (await (await fetch(url + path, { headers })).json()) as import('../shared/router-model.ts').RouterModelView;
  await s.greet(service);
  assert.equal(ledger.hostMachine(), undefined);
  for (const scope of [null, lead.id]) {
    const path = scope ? '?lead=' + scope : '';
    ledger.noteModels('shared', models, new Date().toISOString());
    const view = await get(path);
    assert.equal(view.problem, null);
    assert.deepEqual(view.groups?.[0]?.models, models);
    const selection = { executor: 'claude', ...choice };
    const put = () => fetch(url + path, { headers, method: 'PUT',
      body: JSON.stringify({ topic: view.topic, expected_model_version: 0, selection }) });
    assert.equal((await put()).status, 200);
    assert.equal((await put()).status, 409);
    const message = ledger.receiveMessage({ channel: 'console', actor: 'console', externalId: 'host-' + scope,
      text: '核对', projectId: project, leadId: scope });
    service.session.kick();
    await until(() => ledger.getMessage(message.id).state === 'processed', '主机使用托管登录');
    const receipt = ledger.routerReceipts([message.id]).get(message.id)!;
    assert.deepEqual(receipt.requested, choice);
    assert.deepEqual(receipt.confirmed, {});
    assert.equal(receipt.version, undefined);
    const argv = readFileSync(join(s.dataDir, 'fake.log'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(x => x.argv).at(-1).argv;
    const settings = JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8'));
    assert.equal(settings.model, choice.model);
    assert.equal(settings.effortLevel, choice.effort);
    if (!scope) {
      ledger.joinMachine({ id: 'old', nodeId: 'old', host: 'old', platform: 'linux', tokenHash: 'test',
        ephemeral: false, source: null, local: true }, USER);
      ledger.leaveMachine('old', 'leave', USER);
      assert.equal(ledger.hostMachine(), undefined);
      assert.equal(ledger.hostMachineUid(), null);
    }
  }
  ledger.setProjectLogins(project, [], USER);
  assert.equal((await get()).issue, 'chat.issue.grant');
  assert.deepEqual((await get()).groups, []);
});
