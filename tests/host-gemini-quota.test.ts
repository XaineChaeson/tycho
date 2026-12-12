// An existing Gemini conversation must keep its ledger history across quota recovery, a subscription member change, or a switch to Codex.
import './guard.ts';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codexAdapter } from '../adapters/codex.ts';
import { geminiAdapter } from '../adapters/gemini.ts';
import { MESSAGE_REQUEST_HEADER } from '../shared/contracts/messages.ts';
import { content } from './helpers.ts';
import { signIn, stage, until } from './stage.ts';

async function hostConversation(t: TestContext) {
  const { start, project, dataDir } = stage(t, {});
  const bin = join(dataDir, 'bin');
  mkdirSync(bin);
  function installPeer(command: string, fixture: string) {
    const script = join(bin, process.platform === 'win32' ? command + '.mjs' : command);
    copyFileSync(new URL(fixture, import.meta.url), script);
    chmodSync(script, 0o755);
    if (process.platform === 'win32') {
      writeFileSync(join(bin, command + '.cmd'), [
        '@IF EXIST "%~dp0\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\' + command + '.mjs" %*',
      ].join('\r\n'));
    }
  }
  installPeer('agy', './fake-quota-agy.mjs');
  installPeer('codex', './fake-recovery-codex.mjs');
  const chatLog = join(dataDir, 'codex-input.jsonl');
  process.env.TYCHO_FIXTURE_CHAT_LOG = chatLog;
  process.env.PATH = bin + delimiter + process.env.PATH;
  const login = (id: string) => ({ id, name: id, executor: 'gemini' as const, tiers: { standard: content('{}') } });
  const service = await start({ adapters: { gemini: { ...geminiAdapter, listModels: undefined }, codex: { ...codexAdapter, listModels: undefined } } }, {
    settings: { 'router.account': 'primary', 'router.tier': 'standard' },
    logins: { primary: login('primary'), backup: login('backup'),
      'codex-fixture': { id: 'codex-fixture', name: 'Codex fixture', executor: 'codex',
        tiers: { standard: content('model = "fixture-standard"'), light: content('model = "fixture-light"') } } },
    credentials: { primary: 'fixture-gemini-a', backup: 'fixture-gemini-b', 'codex-fixture': 'fixture-codex-key' },
  });
  const ui = await signIn(service);
  const pid = project(service);
  async function send(text: string) {
    const response = await ui.post('/api/messages', { text, project_id: pid });
    assert.equal(response.ok, true);
    const { id } = await response.json() as { id: string };
    await until(() => ['processed', 'unverified'].includes(service.ledger.getMessage(id).state ?? ''), 'Gemini 结算 ' + text);
    return service.ledger.getMessage(id);
  }
  return {ui, service, pid, send, chatLog};
}

for (const input of ['RPC hard quota', 'banner hard quota', 'model reset notice', 'temporary throttle']) {
  test('existing Host Gemini lead chat and new topic after ' + input, { timeout: 45_000 }, async t => {
    const {ui, service, pid, send} = await hostConversation(t);
    assert.equal((await send('hello')).state, 'processed');
    const old = service.ledger.currentContext(pid)!;
    assert.match(old.session_ref ?? '', /^gemini-fixture-/);
    assert.equal(old.login_id, 'primary');
    const message = await send(input);
    const throttled = input === 'temporary throttle';
    assert.equal(message.state, throttled ? 'unverified' : 'processed');
    assert.equal(message.text, input);
    assert.equal(service.ledger.quotaRetryUsed(message.id), !throttled);
    const context = service.ledger.currentContext(pid)!;
    assert.equal(context.segment_id, old.segment_id);
    const expectedLogin = throttled ? 'primary' : 'backup';
    assert.equal(context.login_id, expectedLogin);
    if (!throttled) {
      assert.notEqual(context.id, old.id);
      assert.notEqual(context.session_ref, old.session_ref);
    }
    assert.equal(!!service.ledger.loginStates().get('primary')?.rest_until, !throttled);

    assert.equal((await ui.post('/api/projects/' + pid + '/new-topic')).ok, true);
    assert.equal((await send('hello again')).state, 'processed');
    const fresh = service.ledger.currentContext(pid)!;
    assert.notEqual(fresh.segment_id, old.segment_id);
    assert.equal(fresh.login_id, expectedLogin);
  });
}


test('an existing Host conversation follows the global subscription after its first physical login loses the project grant', async t => {
  const {ui, service, pid, send} = await hostConversation(t);
  await send('hello');
  const old = service.ledger.currentContext(pid)!;
  assert.equal(old.login_id, 'primary');
  for (const id of ['primary','backup']) service.ledger.noteIdentity(id, {quotaOwner:'fixture-owner'});
  const accounts = await (await ui.get('/api/accounts')).json() as {router_subscriptions: {id:string}[]};
  assert.equal(accounts.router_subscriptions.length, 1);
  const ref = accounts.router_subscriptions[0]!.id;
  const saved = await fetch(ui.base + '/api/settings/router.account', {
    method:'PUT', headers:{Cookie:ui.cookie, Origin:ui.base, 'Content-Type':'application/json'}, body:JSON.stringify({value:ref}),
  });
  assert.equal(saved.status, 200);
  const {settings} = await (await ui.get('/api/settings')).json() as {settings:{key:string;value:unknown}[]};
  assert.equal(settings.find(row => row.key === 'router.account')?.value, ref);
  service.ledger.setProjectLogins(pid, ['backup'], {actor:'console'});
  const {project} = await (await ui.get('/api/projects/' + pid)).json() as {project:{effective_runtime:{account_id:string|null; problem:string|null}}};
  assert.equal(project.effective_runtime.problem, null);
  assert.equal(project.effective_runtime.account_id, 'backup');
  assert.equal((await send('continue this topic')).state, 'processed');
  const next = service.ledger.currentContext(pid)!;
  assert.equal(next.login_id, 'backup');
  assert.equal(next.segment_id, old.segment_id);
  assert.notEqual(next.id, old.id);
});

test('saving Codex during Gemini chat preserves the segment and brings actual prior answers to the new native input', async t => {
  const {ui, service, pid, send, chatLog} = await hostConversation(t);
  const requested = await send('确认三项：蓝桥、琥珀、纸鸢，验收仍未完成');
  service.ledger.createTask({ projectId: pid, title: '三项验收', goal: '验收', acceptance: '分别记录结果' }, { actor: 'router', messageId: requested.id });
  for (let i = 0; i < 7; i++) await send(`中间一问 ${i}`);
  const active = send('最近一次用了什么代号');
  await until(() => existsSync(chatLog + '.gemini-started'), 'Gemini native turn started');
  const old = service.ledger.currentContext(pid)!;
  const put = (body: object) => fetch(ui.base + '/api/projects/' + pid, {
    method: 'PUT', headers: { Cookie: ui.cookie, Origin: ui.base, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const saved = await put({ router: { account: 'codex-fixture', tier: 'standard' } });
  assert.equal(saved.status, 200, await saved.text());
  const prompt = '哪些还要做？也请报上轮代号。';
  const post = () => fetch(ui.base + '/api/messages', {
    method: 'POST', headers: { Cookie: ui.cookie, Origin: ui.base, 'Content-Type': 'application/json',
      [MESSAGE_REQUEST_HEADER]: '4'.repeat(32) }, body: JSON.stringify({ project_id: pid, text: prompt }),
  });
  const sent = await post();
  assert.equal(sent.status, 201);
  const current = await sent.json() as { id: string };
  const repeated = await post();
  assert.equal(repeated.status, 200);
  const duplicate = await repeated.json() as { id: string; duplicate: boolean };
  assert.deepEqual([duplicate.id, duplicate.duplicate], [current.id, true]);
  assert.equal(service.ledger.currentContext(pid)?.id, old.id);
  assert.equal(service.ledger.getMessage(current.id).state, 'received');
  assert.equal(existsSync(chatLog), false);
  writeFileSync(chatLog + '.gemini-release', '');
  assert.equal((await active).state, 'processed');
  await until(() => service.ledger.getMessage(current.id).state === 'processed', 'Codex finishes the queued message');
  const next = service.ledger.currentContext(pid)!;
  assert.equal(next.segment_id, old.segment_id);
  assert.notEqual(next.session_ref, old.session_ref);
  assert.equal(next.login_id, 'codex-fixture');

  const frames = () => readFileSync(chatLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const [boot, material, original] = frames();
  assert.equal(frames().length, 3);
  assert.deepEqual(boot, { method: 'thread/start', session: next.session_ref, model: 'fixture-standard' });
  assert.match(material.input, /最近一次用了什么代号.*苍鹭-47/);
  assert.match(material.input, /owner_requests.*确认三项：蓝桥、琥珀、纸鸢，验收仍未完成/);
  assert.doesNotMatch(material.input, /哪些还要做/);
  assert.doesNotMatch(material.input.split('## 未结束任务')[0], /中间一问 0/);
  assert.equal(original.input, prompt);
  const chat = service.ledger.listMessages({ projectId: pid, segmentId: next.segment_id!, limit: 30 });
  assert.equal(chat.find(row => row.external_id === `reply:${current.id}`)?.text, '苍鹭-47。蓝桥、琥珀、纸鸢仍待验收。');

  const lighter = await put({ router: { account: 'codex-fixture', tier: 'light' } });
  assert.equal(lighter.status, 200, await lighter.text());
  assert.equal((await send('沿用这个话题')).state, 'processed');
  assert.deepEqual(frames().slice(3).map(frame => [frame.method, frame.model, frame.input]), [
    ['thread/resume', 'fixture-light', undefined],
    ['turn/start', undefined, '沿用这个话题'],
  ]);
  assert.equal(service.ledger.currentContext(pid)?.id, next.id);
});

for (const changed of ['继续', '更正，撤销松柏，其余先等我']) {
  test('two quota refusals preserve the five-item proposal without replay on ' + changed, async t => {
    const { ui, service, pid, send, chatLog } = await hostConversation(t);
    await send('列出五项建议' + '资料'.repeat(2300));
    const first = service.ledger.currentContext(pid)!;
    const yes = await send('同意这五项');
    assert.equal(yes.state, 'unverified');
    assert.equal(service.ledger.quotaRetryUsed(yes.id), true);
    assert.ok(service.ledger.loginStates().get('backup')?.rest_until);
    assert.ok(service.ledger.loginStates().get('primary')?.rest_until);
    const queued = await ui.post('/api/messages', { project_id: pid, text: changed });
    const id = (await queued.json() as { id: string }).id;
    const saved = await fetch(ui.base + '/api/projects/' + pid, {
      method: 'PUT', headers: { Cookie: ui.cookie, Origin: ui.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ router: { account: 'codex-fixture', tier: 'standard' } }),
    });
    assert.equal(saved.status, 200);
    await until(() => service.ledger.getMessage(id).state === 'processed', '当前消息进入新执行器');

    const next = service.ledger.currentContext(pid)!;
    assert.equal(next.segment_id, first.segment_id);
    const frames = readFileSync(chatLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(frames.length, 3);
    assert.equal(frames[1].input, JSON.parse(next.material_json!).text);
    assert.match(frames[1].input, /月桂.*冬青.*海棠.*松柏.*紫藤/);
    assert.match(frames[1].input, /同意这五项/);
    assert.doesNotMatch(frames[1].input, /更正，撤销/);
    assert.equal(frames[2].input, changed);
    assert.equal(frames.filter(frame => frame.input === changed).length, 1);
    assert.equal(frames.filter(frame => frame.input === yes.text).length, 0);
    assert.equal(service.ledger.getMessage(yes.id).state, 'unverified');
    assert.deepEqual(service.ledger.listTasks({ projectId: pid }), []);
  });
}
