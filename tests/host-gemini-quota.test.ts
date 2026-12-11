// An existing Gemini conversation must keep its ledger history across quota recovery or a subscription member change.
import './guard.ts';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { geminiAdapter } from '../adapters/gemini.ts';
import { content } from './helpers.ts';
import { signIn, stage, until } from './stage.ts';

async function hostConversation(t: TestContext) {
  const { start, project, dataDir } = stage(t, {});
  const bin = join(dataDir, 'bin');
  mkdirSync(bin);
  const script = join(bin, process.platform === 'win32' ? 'agy.mjs' : 'agy');
  copyFileSync(new URL('./fake-quota-agy.mjs', import.meta.url), script);
  chmodSync(script, 0o755);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'agy.cmd'), [
      '@IF EXIST "%~dp0\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\agy.mjs" %*',
    ].join('\r\n'));
  }
  process.env.PATH = bin + delimiter + process.env.PATH;
  const login = (id: string) => ({ id, name: id, executor: 'gemini' as const, tiers: { standard: content('{}') } });
  const service = await start({ adapters: { gemini: { ...geminiAdapter, listModels: undefined } } }, {
    settings: { 'router.account': 'primary', 'router.tier': 'standard' },
    logins: { primary: login('primary'), backup: login('backup') },
    credentials: { primary: 'fixture-gemini-a', backup: 'fixture-gemini-b' },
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
  return {ui, service, pid, send};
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
