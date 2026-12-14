// Guards the console's way in to a sign-in made on a machine (service/http.ts, service/sign-ins.ts)
// against: the routes answering without the owner's sign-in, or missing on the outside listener
// (the owner signs a machine in from a phone too); an answer whose shape the console cannot rely
// on; an unknown sign-in answered as anything but 404; a refusal answered as a server error; and
// the one-time code reaching the service log or the change log.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import type { Machine } from '../runner/snapshot.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { subscriptionChoices } from '../service/router-accounts.ts';
import { createSignIns } from '../service/sign-ins.ts';
import { createNodes } from '../service/nodes.ts';
import { NODE_HOLD_HEADER, NODE_PROTOCOL } from '../shared/node-protocol.ts';
import type { SignInView } from '../shared/sign-in.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, holdMachine, memoryMachines, NODES_TUNED, testMachine, USER } from './helpers.ts';

const MACHINES: Record<string, Machine> = { m1: { id: 'm1', host: 'm1', nodeId: 'a1a1a1a1a1a1a1a1' } };
const URL = 'https://auth.openai.com/codex/device';
const CODE = 'WXYZ-98765';
const PUBLIC = 'https://tycho.example';

async function bench(t: TestContext, f = fixture(t), extra?: Pick<Parameters<typeof consoleApp>[1] & {}, 'nodes' | 'executorUpdates'>) {
  memoryMachines(MACHINES, f.ledger);
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  const signIns = createSignIns({
    ledger: f.ledger,
    nodes: {
      connected: (id) => id === 'm1',
      reportedExecutors: () => ({
        at: 'x',
        executors: [
          { executor: 'codex', installed: true, version: 'codex-cli 0.162.0', logged_in: false },
          { executor: 'gemini', installed: true, version: 'agy 1.5.10', logged_in: null },
        ],
      }),
      send: (async (_machine: string, command: { kind: string; sign_in_id: string; executor?: string }) => (
        command.kind === 'sign_in_code'
          ? { id: command.sign_in_id, executor: 'gemini', state: 'exchanging' }
          : { id: command.sign_in_id, executor: command.executor ?? 'codex', state: 'starting' }
      )) as never,
    },
    executors: ADAPTERS,
    limitMs: () => 60_000,
    graceMs: () => 10_000,
    log,
    sweepMs: 3_600_000,
  });
  t.after(() => signIns.close());
  const app = await consoleApp(t, { f, signIns, log, ...extra });
  return { f, app, signIns, lines };
}

test('三个接口：要主人登录；形状固定；不认识的编号 404；拒绝是 400', async (t) => {
  const { app, signIns } = await bench(t);
  // Without the owner's sign-in nothing answers.
  for (const [method, path] of [['POST', '/api/sign-ins'], ['GET', '/api/sign-ins/x'], ['POST', '/api/sign-ins/x/code'], ['POST', '/api/sign-ins/x/cancel']] as const) {
    const refused = await app.send(method, path, method === 'POST' ? {} : undefined, app.origin);
    assert.equal(refused.status, 401, `${method} ${path}`);
  }
  const started = await app.send('POST', '/api/sign-ins', { machine: 'm1', executor: 'codex' });
  assert.equal(started.status, 201);
  const view = ((await started.json()) as { sign_in: SignInView }).sign_in;
  assert.deepEqual(Object.keys(view).sort(), ['code', 'executor', 'id', 'machine', 'reason', 'signed_in', 'state', 'url']);
  assert.deepEqual({ ...view, id: 'x' }, { id: 'x', machine: 'm1', executor: 'codex', state: 'starting', url: null, code: null, reason: null, signed_in: false });

  signIns.reported('m1', [{ id: view.id, executor: 'codex', state: 'waiting', url: URL, code: CODE }]);
  const read = await app.get(`/api/sign-ins/${view.id}`);
  assert.equal(read.status, 200);
  assert.deepEqual(((await read.json()) as { sign_in: SignInView }).sign_in, { ...view, state: 'waiting', url: URL, code: CODE });

  const cancelled = await app.send('POST', `/api/sign-ins/${view.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(((await cancelled.json()) as { sign_in: SignInView }).sign_in.state, 'cancelled');

  assert.equal((await app.get('/api/sign-ins/nobody')).status, 404);
  assert.equal((await app.send('POST', '/api/sign-ins/nobody/code', { code: 'abc' })).status, 404);
  assert.equal((await app.send('POST', '/api/sign-ins/nobody/cancel')).status, 404);
  const refused = await app.send('POST', '/api/sign-ins', { machine: 'm1', executor: 'claude' });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /claude 不能从这里登录/);
  assert.equal((await app.send('POST', '/api/sign-ins', { machine: 'gone', executor: 'codex' })).status, 400);
});

test('接口在对外监听上也有：手机经门牌也能发起和查看', async (t) => {
  const { app } = await bench(t);
  app.settings.set('http.publicUrl', PUBLIC, USER);
  const port = await app.http.outside.listen(0);
  const credential = new globalThis.URL(await app.newLink(), app.url).hash.slice(1);
  assert.match(credential, /^[0-9a-f]{64}$/);
  const exchange = await fetch(`http://127.0.0.1:${port}/login`, {
    method: 'POST', headers: { Origin: PUBLIC, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ credential }), redirect: 'manual',
  });
  assert.equal(exchange.status, 303);
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
  const ask = (method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Cookie: cookie, Origin: PUBLIC, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const started = await ask('POST', '/api/sign-ins', { machine: 'm1', executor: 'codex' });
  assert.equal(started.status, 201);
  const id = ((await started.json()) as { sign_in: SignInView }).sign_in.id;
  assert.equal((await ask('GET', `/api/sign-ins/${id}`)).status, 200);
  assert.equal((await ask('POST', `/api/sign-ins/${id}/cancel`)).status, 200);
});

test('用户码不出现在服务日志和 change 里', async (t) => {
  const { f, app, signIns, lines } = await bench(t);
  const started = await app.send('POST', '/api/sign-ins', { machine: 'm1', executor: 'codex' });
  const id = ((await started.json()) as { sign_in: SignInView }).sign_in.id;
  signIns.reported('m1', [{ id, executor: 'codex', state: 'waiting', url: URL, code: CODE }]);
  assert.equal(((await (await app.get(`/api/sign-ins/${id}`)).json()) as { sign_in: SignInView }).sign_in.code, CODE);
  signIns.reported('m1', [{ id, executor: 'codex', state: 'done' }]);
  assert.ok(lines.length > 0, '日志记了发生了什么');
  assert.equal(lines.join('\n').includes(CODE), false, '服务日志里没有用户码');
  assert.equal(JSON.stringify(f.peek('SELECT * FROM change')).includes(CODE), false, 'change 里没有用户码');
});

// The poll carries a machine's sign-ins both ways, through the hub the service really has: what
// the machine says reaches the sign-ins, the answer names the ones the host still holds, and a
// machine with one under way is held for a moment only.
test('poll 两头都带着登录：上报推进状态、回答列出主机还记着的、登录进行中挂起时间变短', async (t) => {
  const f = fixture(t);
  const hub = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: (id) => (signIns.hurried(id) ? 50 : 2_000), commandTimeoutMs: () => 5_000, joinTtlMs: () => 60_000, gapSlackMs: () => 10_000, log: () => {} });
  const request = hub.register({ node_id: 'a1b2c3d4e5f60718', name: 'm1', platform: 'test', hostname: 'm1' });
  const machine = hub.approve(request.code, USER)!;
  const claimed = hub.claim(request.secret);
  const token = claimed.state === 'approved' ? claimed.token : '';
  const lines: string[] = [];
  const signIns = createSignIns({ ledger: f.ledger, nodes: hub, executors: ADAPTERS, limitMs: () => 60_000, graceMs: () => 10_000, log: (line) => lines.push(line), sweepMs: 3_600_000 });
  t.after(() => signIns.close());
  hub.onSignIns(signIns.reported);
  const app = await consoleApp(t, { f, nodes: hub, signIns });
  const poll = async (body: Record<string, unknown>) => {
    const response = await fetch(`${app.url}/api/node/poll`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: NODE_PROTOCOL, cursor: null, runs: [], facts: { node_id: 'a1b2c3d4e5f60718', name: 'm1', platform: 'test', hostname: 'm1' }, ...body }),
    });
    return { hold: response.headers.get(NODE_HOLD_HEADER), body: (await response.json()) as { command: { id: string; kind: string; sign_in_id?: string } | null; sign_ins: string[] } };
  };
  const executors = { at: '2026-11-11T00:00:00.000Z', executors: [{ executor: 'codex', installed: true, version: 'codex-cli 0.162.0', logged_in: false }] };
  // The machine is here and has said codex is installed.
  const observed = Promise.withResolvers<void>();
  hub.onExecutors(() => observed.resolve());
  const first = poll({ executors });
  await Promise.race([observed.promise, first.then(() => assert.fail('首轮 poll 未报告执行器'))]);
  const started = signIns.start(machine.id, 'codex');
  const handed = await first;
  assert.equal(handed.body.command?.kind, 'sign_in');
  assert.equal(handed.body.command?.sign_in_id, started.id);
  assert.deepEqual(handed.body.sign_ins, [started.id], '带着命令的那个回答里已经列着它');
  const second = await poll({ cursor: handed.body.command!.id, sign_ins: [{ id: started.id, executor: 'codex', state: 'waiting', url: URL, code: CODE }] });
  assert.equal(second.hold, '50', '登录进行中，挂起时间压短');
  assert.equal(signIns.get(started.id)?.code, CODE);
  const third = await poll({ sign_ins: [{ id: started.id, executor: 'codex', state: 'done' }] });
  assert.deepEqual(third.body.sign_ins, [], '主机见过终态，就不再列它');
  assert.equal(signIns.get(started.id)?.state, 'done');
  assert.equal(lines.join('\n').includes(CODE), false);
});

test('POST /api/sign-ins/:id/code 递交粘贴授权码并转入 exchanging，日志与审计不落密文', async (t) => {
  const { f, app, signIns, lines } = await bench(t);
  const started = await app.send('POST', '/api/sign-ins', { machine: 'm1', executor: 'gemini' });
  assert.equal(started.status, 201);
  const id = ((await started.json()) as { sign_in: SignInView }).sign_in.id;
  const googleUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=123';
  signIns.reported('m1', [{ id, executor: 'gemini', state: 'waiting', url: googleUrl, accepts_code: true }]);

  const waiting = ((await (await app.get(`/api/sign-ins/${id}`)).json()) as { sign_in: SignInView }).sign_in;
  assert.equal(waiting.accepts_code, true);
  assert.equal(waiting.url, googleUrl);

  const pasted = 'https://antigravity.google/oauth-callback?code=4%2F0AeanS0SecretCallback_777&state=xyz';
  const submitted = await app.send('POST', `/api/sign-ins/${id}/code`, { code: pasted });
  assert.equal(submitted.status, 200);
  const after = ((await submitted.json()) as { sign_in: SignInView }).sign_in;
  assert.equal(after.state, 'exchanging');
  assert.equal(after.accepts_code, undefined);
  assert.equal(lines.join('\n').includes('SecretCallback_777'), false);
  assert.equal(JSON.stringify(f.peek('SELECT * FROM change')).includes('SecretCallback_777'), false);
});

test('项目内授权要核对当下的机器登记、执行器和登录范围', async t => {
  const f = fixture(t);
  const {ledger} = f;
  const nodes = createNodes({...NODES_TUNED, ledger, log:()=>{}});
  const at = new Date().toISOString();
  nodes.connected = () => true;
  nodes.reportedExecutors = () => ({at,executors:[{executor:'codex',installed:true,logged_in:false,version:'1.2.3'}]});
  const {app} = await bench(t, f, {nodes});
  const project_id = ledger.createProject({ name: 'Restricted', loginMode: 'selected' }, USER);
  const machine_uid = ledger.getMachine('m1')!.uid;
  const start = (id: string) => app.send('POST', '/api/sign-ins', { machine: 'm1', machine_uid, executor: 'codex', project_id: id, report_at:at, replace:false });
  assert.equal((await start(project_id)).status, 400);
  assert.equal((await app.send('POST','/api/sign-ins',{machine:'m1',executor:'codex',account:'partial'})).status,400);
  const open = ledger.createProject({ name: 'Open', loginMode: 'all' }, USER);
  assert.equal((await start(open)).status, 201);
  assert.equal((await start(open)).status, 400);
});

async function installation(t: TestContext, executor: string, change = '') {
  const f = fixture(t);
  const {ledger,projectId} = f;
  memoryMachines(MACHINES,ledger);
  const machine = ledger.getMachine('m1')!;
  const plan = {key:'b'.repeat(64), method:'npm-tycho-local', resources:null};
  const now = change === 'expired' ? 0 : Date.now();
  const at = new Date(now - 1000).toISOString();
  let report: NodeExecutorReport = {at,executors:[{executor, installed:false, logged_in:null, version:null,
    update_plan:plan, update_supported:true}]};
  let connection = Symbol();
  let online = true;
  const nodes = {...createNodes({...NODES_TUNED, ledger, pollHoldMs:()=>500, commandTimeoutMs:()=>5000,
    joinTtlMs:()=>60_000, gapSlackMs:()=>10_000, log:()=>{}}), connected:()=>online, connection:()=>connection,
    reportedExecutors:()=>report, reportedRuns:()=>[], reportedCapabilities:()=>({lead_turns:true, controller_turns:false, task_cache_prune:false, github_https_fetch:false, independent_review:false, lead_route_v1:false}),
    noteExecutors:(_:string, value:unknown) => report = value as NodeExecutorReport,
  };
  const executorUpdates = createExecutorUpdates({ledger, machines:{list:()=>[machine]}, nodes:{...nodes,
    send:async (_,cmd) => {
      if (cmd.kind !== 'apply_executor_update' && cmd.kind !== 'executor_update_status') throw new Error('unexpected');
      assert.ok(!('install_request' in cmd));
      if (change === 'reconciled' && cmd.kind === 'apply_executor_update') throw new Error('lost');
      return {...cmd, ok:true,updated:true,method:plan.method,after_version:'1.2.3',
        report:{at:change === 'stale' ? at : new Date(now).toISOString(),executors:[{executor,installed:true,
          logged_in:change === 'wrong identity',version:'1.2.3',
          ...(change === 'wrong identity' && {identity:{quotaOwner:'other',planLabel:'Plus'}})}]}};
    },
  }});
  t.after(()=>executorUpdates.stop());
  const {app} = await bench(t,f,{nodes,executorUpdates});
  const install = {executor,install_request:'d'.repeat(32),machine_ids:['m1'], approvals:[[machine.uid,null,plan.key,'install',projectId]]};
  return {app, ledger, projectId, machine, executorUpdates, install, report:()=>report,
    reconnect:()=>{connection=Symbol();}, connect:(value:boolean)=>{online=value;}};
}

for (const route of ['router', 'project', 'global']) {
  test('standalone managed inheritance only permits one install on the approved registration: ' + route, async t => {
    const executor = 'claude';
    const {app, ledger, projectId, machine, executorUpdates, install, report} = await installation(t, executor);
    const {account} = app.accounts.put({name:'Cloud', executor, credential:'fixture-key',
      tiers:{standard:{kind:'content',text:'{}'}}}, USER);
    const lead_id = route === 'router' ? null : ledger.createLead(projectId, {name:'Lead', charter:'a'}, USER).id;
    const choice = {source:route === 'project' ? 'project' : 'global', account:account.id, tier:'standard'};
    const inherit = {...choice, own:null, lead_id};
    const preview = async () => {
      const {project} = await (await app.get('/api/projects/'+projectId)).json() as {
        project:{router_inheritance:{router:unknown;lead:unknown}}};
      return lead_id ? project.router_inheritance.lead : project.router_inheritance.router;
    };
    const run = (changes = {}) => app.send('POST','/api/executors/updates/run',{...install,inherit,...changes});
    const bind = (id:string) => route === 'project' ? ledger.setProjectRouter(projectId,id || null,id ? 'standard' : null,USER)
      : app.settings.set('router.account',id,USER);
    app.settings.set('router.tier','standard',USER);
    bind(account.id);
    assert.deepEqual(await preview(),choice);
    for (const changes of [{tier:'light'},{source:'lead'},{own:'changed'}])
      assert.equal((await run({inherit:{...inherit,...changes}})).status,400);
    assert.equal((await run({executor:'codex'})).status,400);
    assert.equal((await run({authorize:{account:account.id,mode:'machine',access:'readonly'}})).status,400);
    bind('');
    assert.equal(await preview(),null);
    assert.equal((await run()).status,400);
    bind(account.id);
    ledger.setProjectLogins(projectId,[],USER,'selected');
    assert.equal(await preview(),null);
    assert.equal((await run()).status,400);
    ledger.setProjectLogins(projectId,[account.id],USER,'selected');
    ledger.setTierDispatchSlots('standard',{p1:[],p2:[],off:[account.id]});
    assert.equal(await preview(),null);
    assert.equal((await run()).status,400);
    ledger.setTierDispatchSlots('standard',{p1:[account.id],p2:[],off:[]});
    const before = report().at;
    report().at = new Date(0).toISOString();
    assert.equal((await run()).status,400);
    report().at = before;
    await run({approvals:[['old-registration',...install.approvals[0]!.slice(1)]]});
    assert.equal(executorUpdates.status().jobs.length,0);
    assert.deepEqual(await preview(),choice);
    const response = await run();
    assert.equal(response.status,200);
    const body = await response.json() as {queued:unknown[];authorize_once?:string;authorize_job?:string};
    assert.equal(body.queued.length,1);
    assert.equal(body.authorize_once,undefined);
    assert.equal(body.authorize_job,undefined);
    await executorUpdates.pumpWaitingJobs();
    assert.equal(executorUpdates.status().jobs[0]?.state,'succeeded');
    assert.equal((await app.send('POST','/api/sign-ins',{executor,inherit,project_id:projectId,machine:'m1',
      machine_uid:machine.uid,report_at:report().at,replace:false})).status,400);
    assert.ok(!ledger.getMachineLogin('m1',executor));
    ledger.noteIdentity(account.id,{quotaOwner:'verified'});
    assert.equal(await preview(),null, 'a subscription member is no longer standalone');
    ledger.noteIdentity(account.id,{quotaOwner:null});
    assert.deepEqual(await preview(),choice);
    ledger.rejectCredential(account.id,ledger.accountCredentialRef(account.id)!);
    assert.equal(await preview(),null);
    assert.equal((await run()).status,400);
  });
}

for (const change of ['none', 'no proof', 'reconnected', 'wrong identity', 'revoked', 'disconnected', 'reconciled', 'stale', 'expired', 'inherited', 'global changed', 'project changed', 'member lost']) {
  test('only one fresh, uninterrupted and approved first install can open sign-in: ' + change, async t => {
    const executor = 'codex';
    const {app, ledger, projectId, machine, executorUpdates, install, report, reconnect, connect} = await installation(t, executor, change);
    ledger.putMachineLogin({machine:'m1', executor, tiers:{}}, USER);
    const account = ledger.getMachineLogin('m1',executor)!.id;
    let inherit;
    if (['inherited','global changed','project changed','member lost'].includes(change)) {
      ledger.noteIdentity(account, {quotaOwner:'fixture', planLabel:'Plus'});
      const ref = subscriptionChoices(ledger)[0]!.id;
      app.settings.set('router.account', ref, USER);
      const lead = change === 'project changed';
      if (lead) ledger.setProjectRouter(projectId, ref, null, USER);
      inherit = {account:ref, source:lead ? 'project' : 'global', tier:'', own:null, lead_id:lead ? true : null};
      const stale = {...inherit,tier:'light'};
      assert.equal((await app.send('POST','/api/executors/updates/run',{...install,inherit:stale})).status,400);
      assert.equal((await app.send('POST','/api/executors/updates/run',{...install,inherit,machine_ids:['m1','other']})).status,400);
      assert.equal(executorUpdates.status().jobs.length,0);
    }
    const response = await app.send('POST','/api/executors/updates/run',{...install, inherit,
      authorize:{account:inherit?.account ?? account, mode:'machine',access:'readonly'}});
    assert.equal(response.status,200);
    const body = await response.json() as {queued:{id:string}[]; authorize_job?: string; authorize_once?: string};
    assert.equal(body.authorize_job,body.queued[0]!.id);
    assert.ok(body.authorize_once);
    const recorded = ledger.executorUpdateJobs()[0]!;
    assert.equal(recorded.install_request, install.install_request);
    assert.equal(recorded.id, body.authorize_job);
    assert.ok(!JSON.stringify(executorUpdates.status()).includes(body.authorize_once));
    await executorUpdates.pumpWaitingJobs();
    assert.equal(executorUpdates.status().jobs[0]?.state,'succeeded');
    if (change === 'global changed') app.settings.set('router.tier', 'light', USER);
    if (change === 'project changed') ledger.setProjectRouter(projectId,null,null,USER);
    if (change === 'member lost') ledger.noteIdentity(account, {quotaOwner:null});
    if (change === 'revoked') ledger.setProjectLogins(projectId,[],USER,'selected');
    if (change === 'reconnected') reconnect();
    if (change === 'disconnected') connect(false);
    const start = () => app.send('POST','/api/sign-ins',{machine:'m1',machine_uid:machine.uid,executor,
      project_id:projectId,install_job:body.authorize_job,install_once:change === 'no proof'?undefined:body.authorize_once});
    assert.equal((await start()).status,change === 'none' || change === 'inherited'?201:400);
    connect(true);
    assert.equal((await start()).status,400);
    if (change === 'wrong identity') {
      ledger.noteIdentity(account, {quotaOwner:'original',planLabel:'Plus'});
      const selected = subscriptionChoices(ledger)[0]!.id;
      const manual = (report_at:string, replace:boolean, binding=true) => app.send('POST','/api/sign-ins',{
        machine:'m1',machine_uid:machine.uid,executor,project_id:projectId,report_at,replace,...(binding && {account:selected})});
      assert.equal((await manual(report().at,false)).status,400);
      assert.equal((await manual('before',true)).status,400);
      assert.equal((await manual(report().at,true,false)).status,400, 'no subscription specified');
      assert.equal((await manual(report().at,true)).status,201);
    }
  });
}

test('inherited manual sign-in rechecks the saved lead, grant and live identity', async t => {
  const f = fixture(t);
  const {ledger,projectId} = f;
  const nodes = createNodes({...NODES_TUNED, ledger, log:()=>{}});
  const executor = 'codex';
  const item = {executor,installed:true,logged_in:false,version:'1.2.3',subscription_id:'untrusted'};
  const at = new Date().toISOString();
  nodes.reportedExecutors = () => ({at,executors:[item]});
  nodes.connected = () => true;
  const {app} = await bench(t, f, {nodes});
  ledger.putMachineLogin({machine:'m1',executor,tiers:{}},USER);
  const login = ledger.getMachineLogin('m1',executor)!;
  const identity = {quotaOwner:'fixture', planLabel:'Plus'};
  ledger.noteIdentity(login.id, identity);
  const account = subscriptionChoices(ledger)[0]!.id;
  ledger.setProjectRouter(projectId,account,null,USER);
  const lead = ledger.createLead(projectId, {name:'资料',charter:'整理'}, USER);
  const inherit = {lead_id:lead.id, own:null, account, source:'project', tier:''};
  const start = (binding:unknown, replace=false) => app.send('POST','/api/sign-ins',{machine:'m1',
    machine_uid:ledger.getMachine('m1')!.uid, executor, project_id:projectId, report_at:at, replace, inherit:binding});
  for (const patch of [{lead_id:'missing'}, {own:account}, {source:'global'}, {tier:'light'}, {account:login.id}])
    assert.equal((await start({...inherit,...patch})).status,400);
  ledger.setProjectLogins(projectId,[],USER,'selected');
  assert.equal((await start(inherit)).status,400);
  ledger.setProjectLogins(projectId,[],USER,'all');
  ledger.noteIdentity(login.id, {quotaOwner:null});
  assert.equal((await start(inherit)).status,400);
  ledger.noteIdentity(login.id,identity);
  holdMachine(ledger,testMachine('peer'));
  ledger.putMachineLogin({machine:'peer',executor,tiers:{}},USER);
  ledger.noteIdentity(ledger.getMachineLogin('peer',executor)!.id,identity);
  ledger.setProjectRouter(projectId,account,'light',USER);
  const projected = async () => (await (await app.get('/api/projects/' + projectId)).json() as {
    project:{router_inheritance:{lead:unknown}}}).project.router_inheritance.lead;
  const selected = {account,source:'project',tier:'light'};
  assert.deepEqual(await projected(),selected);
  ledger.putMachineLogin({machine:'peer',executor,tiers:{
    light:{kind:'content',text:'provider=other'}, standard:{kind:'content',text:'provider=default'},
  }},USER);
  assert.equal(await projected(),null);
  assert.equal((await start({...inherit,...selected})).status,400,'one remaining member cannot authorize a split group');
  ledger.setProjectRouter(projectId,account,null,USER);
  const live = async () => {
    const {machines} = await (await app.get('/api/machines')).json() as {
      machines:{id:string;node:{executors:{executors:{subscription_id?:string}[]}}}[]};
    const status = machines.find(m => m.id === 'm1')!.node.executors.executors[0];
    assert.ok(!JSON.stringify(status).includes('quotaOwner'));
    return status.subscription_id;
  };
  item.logged_in = true;
  assert.equal(await live(),undefined);
  assert.equal((await start(inherit,true)).status,400);
  Object.assign(item,{identity});
  assert.equal(await live(),account);
  assert.equal((await start(inherit,true)).status,400);
  Object.assign(item,{identity:{...identity,quotaOwner:'wrong'}});
  assert.notEqual(await live(),account);
  assert.equal((await start(inherit,true)).status,201);
});

for (const inherited of [false, true]) {
  test(`only a fresh, verifiably different subscription can be replaced (inherit=${inherited})`, async t => {
    const f = fixture(t);
    const {ledger, projectId} = f;
    const nodes = createNodes({...NODES_TUNED, ledger, log:()=>{}});
    nodes.connected = () => true;
    const {app} = await bench(t, f, {nodes});
    const executor = 'codex';
    ledger.putMachineLogin({machine:'m1',executor,tiers:{}}, USER);
    const identity = {quotaOwner:'original',planLabel:'Plus'};
    ledger.noteIdentity(ledger.getMachineLogin('m1',executor)!.id, identity);
    const account = subscriptionChoices(ledger)[0]!.id;
    app.settings.set('router.account', account, USER);
    const item = {executor, installed:true, version:'1.2.3', logged_in:true};
    const other = {...identity, quotaOwner:'different'};
    const start = async (patch:Partial<NodeExecutorReport['executors'][number]>, at = new Date().toISOString()) => {
      nodes.reportedExecutors = () => ({at, executors:[{...item, ...patch}]});
      return (await app.send('POST', '/api/sign-ins', {
        machine:'m1',machine_uid:ledger.getMachine('m1')!.uid,executor,project_id:projectId,report_at:at,replace:true,
        ...(inherited ? {inherit:{lead_id:null,own:null,account,source:'global',tier:''}} : {account}),
      })).status;
    };
    assert.equal(await start({}), 400, 'a cached member cannot prove current identity');
    assert.equal(await start({identity}), 400, 'same subscription');
    assert.equal(await start({identity:other,error:'probe failed'}), 400);
    assert.equal(await start({identity:other}, new Date(0).toISOString()), 400);
    assert.equal(await start({identity:other}), 201);
  });
}
