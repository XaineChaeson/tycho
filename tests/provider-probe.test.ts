// Prevent a probe from forwarding candidate input or surviving revocation, ambiguity or a route change.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerResponse, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { probeFixture } from './provider-probe-fixture.ts';
import { createProviderProbe, probeEndpoint } from '../service/provider-probe.ts';
import { openProbeRelay } from '../node/provider-probe.ts';

const actor = { actor: 'test' };

test('一次登记只准两次初始化和四轮合成短词，工具、候选上下文和回包均不透传', async t => {
  const f = await probeFixture(t);
  const g = await f.grant();
  for (let step = 0; step < 6; ++step) {
    const result = await f.node.call(g.step(step));
    assert.deepEqual(result, { word: step % 3 ? g.words[Math.floor(step / 3)] : 'ping' });
  }
  await assert.rejects(f.node.call(g.step(6)));
  assert.equal(f.requests.length, 6);
  for (const [i, body] of f.requests.entries()) {
    assert.equal(body.model, 'fixture');
    assert.equal(body.reasoning_effort, i < 3 ? 'max' : 'high');
    assert.equal(body.messages.length, i % 3 === 2 ? 3 : 1);
    assert.equal(body.tools, undefined);
  }
});

test('机器不能发授权，异机、跨项目、伪造凭据、夹带目的地及重放均拒绝', async t => {
  const f = await probeFixture(t);
  await assert.rejects(f.post('', f.node.token, { action: 'approve', ...f.scope }));
  await assert.rejects(f.owner({ action: 'approve', ...f.scope, version: 'stale' }));
  const g = await f.grant();
  await assert.rejects(f.connect('other').call(g.step(0)));
  await assert.rejects(f.node.call({ ...g.step(0), project: 'other' }));
  await assert.rejects(f.node.call({ ...g.step(0), proof: 'fake' }));
  await assert.rejects(f.node.call({ ...g.step(0), url: 'http://127.0.0.1/other' }));
  assert.equal(f.requests.length, 0);
  await f.owner({ action: 'cancel', id: g.id }).catch(() => {});
  const next = await f.grant();
  await f.node.call(next.step(0));
  await assert.rejects(f.node.call(next.step(0)));
  await assert.rejects(f.node.call(next.step(1)));
  assert.equal(f.requests.length, 1);
});

test('撤销中止在途请求，断线、改线和重定向均不补发', async t => {
  const f = await probeFixture(t);
  f.flags.hold = true;
  const g = await f.grant();
  const pending = assert.rejects(f.node.call(g.step(0)));
  await f.sent.promise;
  await f.owner({ action: 'cancel', id: g.id });
  await pending;
  await assert.rejects(f.node.call(g.step(1)));
  f.flags.hold = false;
  f.flags.redirect = true;
  const b = await f.grant();
  await assert.rejects(f.node.call(b.step(0)));
  await assert.rejects(f.node.call(b.step(1)));
  const c = await f.grant();
  f.s.accounts.put({ id: f.scope.login, executor: 'dsh', provider: { ...f.provider, baseURL: 'http://127.0.0.1:1/v1' } }, actor);
  await assert.rejects(f.node.call(c.step(0)));
  const d = await f.grant();
  await assert.rejects(f.node.call(d.step(0)));
  await assert.rejects(f.node.call(d.step(1)));
  assert.equal(f.requests.length, 2);
});

test('仅允许精确的内网地址和固定路径', () => {
  for (const origin of ['https://example.org', 'http://127.1', 'http://127.0.0.1@8.8.8.8', 'http://169.254.169.254',
    'http://2130706433', 'http://[::1]', 'http://10.0.0.1/path/..', 'http://10.0.0.1?next=', 'file://127.0.0.1']) {
    assert.throws(() => probeEndpoint(origin + '/v1'));
  }
});

test('超时和进程更换后授权均失效，不能重新领取', async t => {
  const f = await probeFixture(t);
  let at = Date.now();
  const original = createProviderProbe(f.s, () => at);
  t.after(() => original.close());
  const view = original.owner({ action: 'inspect', ...f.scope });
  assert.ok('version' in view);
  const grant = original.owner({ action: 'approve', ...f.scope, version: view.version });
  assert.ok('id' in grant);
  const claim = { id: grant.id, project: f.scope.project, action: 'claim' };
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const fresh = createProviderProbe(f.s);
  await assert.rejects(fresh.node(claim, f.node.machine, response));
  at += 180_000;
  await assert.rejects(original.node(claim, f.node.machine, response));
  assert.equal(f.requests.length, 0);
});

test('回环只提交步骤，拒绝实际工具和越序调用，候选拿不到授权', async t => {
  const f = await probeFixture(t);
  const g = await f.grant();
  const relay = await openProbeRelay(g.words, async step => f.node.call(g.step(step)));
  t.after(() => relay.close());
  const post = async (message: string, tool = 'mcp__tycho__get_project') => fetch(relay.url + '/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'fixture-standard', stream: true,
      tools: [{ function: { name: tool } }], messages: [{ role: 'user', content: message }] }),
  });
  const result = await post('private-init');
  assert.equal(result.status, 200);
  const stream = await result.text();
  assert.ok(!stream.includes(f.key) && !stream.includes(g.proof) && stream.includes('ping'));
  assert.equal((await post(g.words[0], 'write')).ok, false);
  assert.ok(!JSON.stringify(f.requests).includes('private-init'));
  assert.equal(f.requests.length, 1);
});

test('临时撤销后重新加入项目也不能复活旧验收，更换登录凭据同样停止', async t => {
  const f = await probeFixture(t);
  const g = await f.grant();
  f.s.ledger.setProjectLogins(g.project, [], actor);
  await assert.rejects(f.owner({ action: 'inspect', ...f.scope }));
  f.s.ledger.setProjectLogins(g.project, [], actor, 'all');
  await assert.rejects(f.node.call(g.step(0)));
  const next = await f.grant();
  f.s.accounts.setCredential(f.scope.login, 'replaced-fixture', actor);
  await assert.rejects(f.node.call(next.step(0)));
  assert.equal(f.requests.length, 0);
});

test('受信任的本机命令从原服务读取线路，只准指定节点领取一次', async t => {
  const f = await probeFixture(t);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const cli = async (action: string, ...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['cli/provider-probe.ts', action, f.fixture.dataDir, ...args]);
    assert.ok(!stdout.includes(f.key) && !stdout.includes(f.node.token));
    return JSON.parse(stdout || '{}');
  };
  const scope = [f.scope.project, f.scope.login, f.scope.machine];
  const view = await cli('inspect', ...scope);
  assert.equal(view.endpoint, f.provider.baseURL + '/chat/completions');
  const { id } = await cli('approve', ...scope, view.version);
  const claim = { action: 'claim', project: f.scope.project, id };
  await assert.rejects(f.connect('another').call(claim));
  const { proof } = await f.node.call(claim);
  await assert.rejects(f.node.call(claim));
  await cli('cancel', id);
  await assert.rejects(f.node.call({ ...claim, action: 'step', proof, step: 0 }));
  assert.equal(f.requests.length, 0);
});

test('已登记节点的命令只给回环地址和短词，按顺序核实六步后退出', async t => {
  const f = await probeFixture(t);
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { join } = await import('node:path');
  const { identityOf, writeToken } = await import('../node/client-identity.ts');
  const { writeOrigin } = await import('../node/cli.ts');
  const dir = join(f.fixture.dataDir, 'trusted-node');
  const identity = identityOf(dir);
  const node = f.connect('relay', identity.id);
  writeToken(identity, node.token);
  writeOrigin(identity, 'http://127.0.0.1:' + f.port);
  const scope = { ...f.scope, machine: node.machine.uid };
  const { version } = await f.owner({ ...scope, action: 'inspect' });
  const { id } = await f.owner({ ...scope, action: 'approve', version });
  const child = spawn(process.execPath, ['cli/provider-probe.ts', 'relay', dir, scope.project, id], { stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exit = once(child, 'close');
  let output = '';
  for await (const bytes of child.stdout) {
    output += bytes.toString();
    if (output.includes('\n')) break;
  }
  assert.ok(!output.includes(node.token) && !output.includes(f.key));
  const { url, words } = JSON.parse(output);
  assert.deepEqual(Object.keys(JSON.parse(output)).sort(), ['url', 'words']);
  for (let step = 0; step < 6; step++) {
    const word = words[Math.floor(step / 3)];
    const messages = [{ role: 'user', content: step % 3 ? word : 'init' }];
    if (step % 3 === 2) messages.push({ role: 'assistant', content: word }, { role: 'user', content: 'repeat' });
    const response = await fetch(url + '/chat/completions', { method: 'POST', body: JSON.stringify({
      model: step < 3 ? 'fixture-standard' : 'fixture-light', stream: true,
      messages, tools: [{ function: { name: 'mcp__tycho__get_project' } }],
    }) });
    assert.ok(response.ok && (await response.text()).includes(step % 3 ? word : 'ping'));
  }
  assert.equal((await exit)[0], 0);
  assert.equal(f.requests.length, 6);
});

test('验收步骤和业务回合的令牌、载荷不能互换', async t => {
  const f = await probeFixture(t);
  const g = await f.grant();
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: () => true });
  assert.equal(auth.authenticate(g.proof), undefined);
  const response = await fetch('http://127.0.0.1:' + f.port + '/api/node/lead-turns/' + g.id + '/credential', {
    method: 'POST', headers: { authorization: 'Bearer ' + f.node.token }, body: JSON.stringify(g.step(0)),
  });
  assert.equal(response.status, 400);
  assert(!(await response.text()).includes(f.key));
  await assert.rejects(f.node.call({ ...g.step(0), input_text: 'business', tools_token: 'unrelated' }));
  assert.equal(f.requests.length, 0);
});
