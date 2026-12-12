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

test('same global login tier update takes effect on the next input without a manual restart', async t => {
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
    .map(s => JSON.parse(s))
    .filter(x => x.argv);
  const argv = starts.at(-1).argv;
  assert.equal(JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8')).model, choice.model);
  assert.equal(
    service.ledger.routerTurnTrace(project, id, null).exchanges.filter(x => x.phase === 'request').length,
    1,
  );
});

test('scope selection is durable, independent of login inheritance, and filters subscription machines on every read', t => {
  const f = fixture(t, {}, false);
  const { ledger, projectId } = f;
  const identity = { quotaOwner: 'fixture-owner' };
  const reports = new Map<string, NodeExecutorReport>();
  const ids = ['here', 'near', 'far'].map(id => {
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
  const nodes = {
    connected: () => true,
    supportsLeadTurns: () => true,
    reportedExecutors: (id: string) => reports.get(id)!,
  };
  const ref = projectRouterCandidates(ledger, store, projectId).find(row => row.subscription)!.id;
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
  assert.equal(target().account_id, ids[2]);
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

test('console applies a model alone atomically, scoped to the next input, and can clear without a catalog', async t => {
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
  const running = s.say(service, '长回合');
  await until(
    () => ledger.listMessages({ projectId: project, limit: 10 }).some(row => row.text.includes('开始做')),
    '当前回合已经输出',
  );
  assert.equal((await put({ router_model: choice })).status, 200);
  assert.equal((await put({ router_model: { effort: 'low' } }, '/leads/' + lead.id)).status, 200);
  assert.equal(ledger.findLead(lead.id)?.router_account, null);
  const first = s.say(service, '新值');
  assert.equal(ledger.getMessage(first).state, 'received');
  writeFileSync(release, '');
  await until(() => ledger.getMessage(first).state === 'processed', '主负责人新值');
  assert.equal(ledger.currentContext(project)?.id, ctx.id);
  assert.equal(ledger.routerReceipts([running]).get(running)?.requested.model, 'fixture-base');
  assert.equal(s.turnsSeen().filter(text => text === '新值').length, 1);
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
    () => service.session.status().projects.some(row => row.remote_notice?.message.includes('刷新')),
    '等探测',
  );
  assert.equal(ledger.getMessage(waiting).state, 'received');
  assert.equal((await put({ router_model: null })).status, 200);
  await until(() => ledger.getMessage(waiting).state === 'processed', '恢复默认后回答');
  assert.equal(ledger.routerReceipts([waiting]).get(waiting)?.requested.model, 'fixture-base');
  assert.equal(ledger.currentContext(project)?.segment_id, ctx.segment_id);
  assert.notEqual(ledger.currentContext(project)?.id, ctx.id);
  assert.equal(s.turnsSeen().filter(text => text === '恢复').length, 1);
  assert.equal(ledger.getMachineLogin('here', 'claude')?.tiers.standard?.text, tiers.standard.text);
});

for (const when of ['before', 'after'] as const)
  test('recover a model edit after a crash ' + when + ' commit', async t => {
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

test('exhaustion keeps the pin or finds an authorized compatible backup without changing slot order', t => {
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
