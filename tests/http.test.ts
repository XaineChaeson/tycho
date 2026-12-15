// Guards against the local interface letting in what it should not (a wrong token, a
// foreign web page, tools outside a turn, a machine-local route reached from elsewhere,
// a write in degraded mode), a message acknowledged before it is durable, a tool call
// charged to whichever message runs when its body arrives, a banner the page cannot
// reach, a slow reader growing the process, and the stream leaking a shutdown.
import './guard.ts';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { changedPayloadOf } from '../service/change-domains.ts';
import { createStream } from '../service/http.ts';
import { DISPATCH_PRESETS_KEY } from '../service/settings.ts';
import { isCompressibleType } from '../service/static-compression.ts';
import { consoleApp, LOGIN_TOKEN, SHUTDOWN_TOKEN, TOOL_TOKEN } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';
import type { ToolResult } from '../service/tool-schema.ts';
import type { traceRun } from '../service/trace.ts';
import { snapshotSourceOf } from '../shared/sources.ts';

async function setup(t: TestContext) {
  const app = await consoleApp(t);
  return { ...app, bearer: { Authorization: `Bearer ${TOOL_TOKEN}` } };
}

async function openStream(url: string, cookie: string) {
  const abort = new AbortController();
  const response = await fetch(`${url}/api/stream`, { signal: abort.signal, headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  return {
    close: () => abort.abort(),
    async until(pattern: RegExp): Promise<string> {
      while (!pattern.test(text)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`流已结束：${text}`);
        text += decoder.decode(value, { stream: true });
      }
      return text;
    },
  };
}

test('the tool routes refuse a missing or wrong token', async (t) => {
  const { post } = await setup(t);
  for (const headers of [{}, { Authorization: 'Bearer wrong' }] as Record<string, string>[]) {
    assert.equal((await post('/tools/list', {}, headers)).status, 401);
    assert.equal((await post('/tools/call', { name: 'list_tasks' }, headers)).status, 401);
  }
});

test('tools/list answers with the schemas', async (t) => {
  const { post, bearer } = await setup(t);
  const { tools } = (await (await post('/tools/list', {}, bearer)).json()) as { tools: { name: string }[] };
  assert.ok(tools.some(({ name }) => name === 'create_task'));
});

test("a tool call acts on behalf of the Session Host's current message", async (t) => {
  const { f, post, bearer, state } = await setup(t);
  const { id } = f.ledger.receiveMessage({ channel: 'console', externalId: 'm', actor: 'console', text: '建项目' });
  state.current = id;
  const response = await post(
    '/tools/call',
    { name: 'create_task', arguments: { title: '新', goal: '目标', acceptance: '验收' } },
    bearer,
  );
  assert.equal(((await response.json()) as { isError?: boolean }).isError, undefined);
  const changes = f.ledger.listChanges({ messageId: id });
  assert.deepEqual([changes[0]?.action, changes[0]?.actor], ['task.create', 'router']);
});

test('a committed task has one tool cause and a repeated operation returns its original result across turns', async (t) => {
  const { f, post, get, bearer, state } = await setup(t);
  const first = f.ledger.receiveMessage({ channel: 'console', externalId: 'trace-a', actor: 'console', text: '验证缓存', projectId: f.projectId });
  state.current = first.id;
  const source = { kind: 'repo', url: 'https://example.test/ql.git' };
  f.ledger.setProjectSources(f.projectId, [source], USER);
  const [origin] = f.ledger.projectSources(f.projectId);
  const args = { title: '缓存验证', goal: '核对结果 Authorization: Bearer canary-do-not-store', acceptance: '交报告', tier: 'light', source: origin!.id, operation_key: 'ql-cache-check' };
  const created = await (await post('/tools/call', { name: 'create_task', arguments: args }, bearer)).json() as ToolResult;
  assert.equal(created.isError, undefined);
  const committed = f.ledger.listChanges({ messageId: first.id });
  assert.deepEqual(committed.map(({ action }) => action), ['task.create', 'task.queue']);
  const taskId = committed[0]!.task_id!;
  assert.ok(committed[0]!.tool_call_id);
  assert.equal(committed[0]!.tool_call_id, committed[1]!.tool_call_id);

  const next = f.ledger.receiveMessage({ channel: 'console', externalId: 'trace-b', actor: 'user', text: '检查上一条', projectId: f.projectId });
  state.current = next.id;
  const { operation_key, ...rest } = args;
  const retried = await (await post('/tools/call', { name: 'create_task', arguments: { operation_key, ...rest } }, bearer)).json() as ToolResult;
  assert.deepEqual(retried.content, created.content);
  const conflict = await (await post('/tools/call', { name: 'create_task', arguments: { ...args, title: '另一件事' } }, bearer)).json() as ToolResult;
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0]!.text, /操作编号.*不同/);
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, 1);

  const run = f.ledger.createRun(taskId, { ...f.login, snapshot: { ...f.login.snapshot, tier: 'light', source: snapshotSourceOf(origin!) } }, USER);
  const tracePath = '/api/runs/' + run.id + '/trace';
  const trace = await (await get(tracePath)).json() as ReturnType<typeof traceRun>;
  assert.ok(trace.trigger.tool_call);
  assert.equal(trace.trigger.tool_call.name, 'create_task');
  assert.equal(trace.trigger.tool_call.id, committed[0]!.tool_call_id);
  assert.deepEqual(trace.trigger.tool_call.committed.map(({ action }: { action: string }) => action), ['task.create', 'task.queue']);
  assert.equal(trace.trigger.tool_call.result_state, 'returned');
  assert.deepEqual(trace.trigger.tool_call.message_ids, [first.id]);
  assert.match(trace.trigger.tool_call.request ?? '', /已隐去/);
  assert.doesNotMatch(JSON.stringify(trace.trigger.tool_call), /canary-do-not-store/);
  assert.equal((await get(tracePath, bearer)).status, 401, 'router token cannot read the owner trace');
  const turnPath = '/api/messages/' + first.id + '/trajectory';
  assert.equal((await get(turnPath, bearer)).status, 401);
  const turn = await (await get(turnPath)).json() as { calls: { id: string }[] };
  assert.deepEqual(turn.calls.map(({ id }) => id), [committed[0]!.tool_call_id]);
  assert.equal((await get(turnPath + '?after=arbitrary')).status, 400);
  const reopened = f.open();
  assert.equal(reopened.routerCall(f.projectId, committed[0]!.tool_call_id!)?.id, committed[0]!.tool_call_id);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: 'https://example.test/other.git' }], USER);
  const afterEdit = await (await post('/tools/call', { name: 'create_task', arguments: args }, bearer)).json() as ToolResult;
  assert.deepEqual(afterEdit.content, created.content);
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, 1);
});

test('task creation is still traceable when the connection goes away after commit', async (t) => {
  let loseReply: (() => void) | undefined;
  const f = fixture(t, { testHooks: { afterCommit: (actions) => {
    if (actions.includes('task.create')) loseReply?.();
  } } });
  const app = await consoleApp(t, { f });
  const request = f.ledger.receiveMessage({ channel: 'console', externalId: 'trace-cut', actor: 'user', text: '开始', projectId: f.projectId });
  app.state.current = request.id;
  const controller = new AbortController();
  loseReply = () => controller.abort();
  const args = { title: '只建一次', goal: '核对', acceptance: '报告', tier: 'light', operation_key: 'ql-lost-reply' };
  const headers = { Authorization: 'Bearer ' + TOOL_TOKEN };
  await assert.rejects(fetch(app.url + '/tools/call', {
    method: 'POST', headers, signal: controller.signal,
    body: JSON.stringify({ name: 'create_task', arguments: args }),
  }), { name: 'AbortError' });
  const [task] = f.ledger.listTasks({ projectId: f.projectId });
  assert.ok(task);
  const change = f.ledger.listChanges({ taskId: task.id }).find(({ action }) => action === 'task.create')!;
  assert.ok(change.tool_call_id);
  const reopened = f.open();
  const call = reopened.routerCall(f.projectId, change.tool_call_id);
  assert.equal(call?.committed[0]?.task_id, task.id);
  assert.equal(call?.receipt_confirmed, false);
  assert.equal(reopened.routerCall('another-project', change.tool_call_id), undefined);
  loseReply = undefined;
  const retry = await (await app.post('/tools/call', { name: 'create_task', arguments: args }, headers)).json() as ToolResult;
  assert.match(retry.content[0]!.text, new RegExp(task.id));
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, 1);
});

test('a connection lost before commit leaves only a diagnostic and can retry the same operation', async (t) => {
  let cut: (() => void) | undefined;
  const f = fixture(t, { testHooks: { beforeCommit: (actions) => {
    if (!actions.includes('task.create') || cut === undefined) return;
    cut();
    throw new Error('injected failure before task transaction commit');
  } } });
  const app = await consoleApp(t, { f });
  const request = f.ledger.receiveMessage({ channel: 'console', externalId: 'trace-cut-before', actor: 'user', text: '开始', projectId: f.projectId });
  app.state.current = request.id;
  const controller = new AbortController();
  cut = () => controller.abort();
  const args = { title: '只建一次', goal: '核对', acceptance: '报告', tier: 'light', operation_key: 'ql-lost-before-commit' };
  const headers = { Authorization: 'Bearer ' + TOOL_TOKEN };
  await assert.rejects(fetch(app.url + '/tools/call', {
    method: 'POST', headers, signal: controller.signal,
    body: JSON.stringify({ name: 'create_task', arguments: args }),
  }), { name: 'AbortError' });
  const recovered = f.open();
  assert.equal(recovered.listTasks({ projectId: f.projectId }).length, 0);
  const original = recovered.routerTurnTrace(f.projectId, request.id, null).calls;
  assert.equal(original.length, 1);
  assert.deepEqual(original[0]!.committed, []);
  assert.equal(original[0]!.receipt_confirmed, false);
  cut = undefined;
  const retry = await (await app.post('/tools/call', { name: 'create_task', arguments: args }, headers)).json() as ToolResult;
  assert.equal(retry.isError, undefined);
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, 1);
});

test('a trajectory cursor can continue its own turn but cannot be used with another project', async (t) => {
  const { f, get } = await setup(t);
  const other = f.ledger.createProject({ name: '另一项目', loginMode: 'all' }, USER);
  const receive = (projectId: string, externalId: string) => f.ledger.receiveMessage({
    channel: 'console', externalId, actor: 'console', text: '查询状态', projectId,
  }).id;
  const first = receive(f.projectId, 'trajectory-page');
  const foreign = receive(other, 'different-project');
  for (let i = 0; i < 21; i++) {
    f.ledger.startRouterCall({ id: String(i + 1).padStart(26, '0'), projectId: f.projectId, messageId: first, messageIds: [first], contextId: null, name: 'list_tasks', request: '{}' });
  }
  const forMessage = (id: string) => '/api/messages/' + id + '/trajectory';
  const initial = await (await get(forMessage(first))).json() as ReturnType<typeof f.ledger.routerTurnTrace>;
  assert.equal(initial.calls.length, 20);
  assert.ok(initial.next_call);
  const next = '?after=' + initial.next_call;
  const second = await (await get(forMessage(first) + next)).json() as typeof initial;
  assert.equal(second.calls.length, 1);
  assert.equal(second.next_call, null);
  assert.equal((await get(forMessage(foreign) + next)).status, 400);
});

test('outside a turn a tool call does nothing', async (t) => {
  const { f, post, bearer } = await setup(t);
  const before = f.ledger.listTasks().length;
  const response = await post(
    '/tools/call',
    { name: 'create_task', arguments: { title: '新', goal: '目标', acceptance: '验收' } },
    bearer,
  );
  assert.equal(((await response.json()) as { isError?: boolean }).isError, true);
  assert.equal(f.ledger.listTasks().length, before);
});

test('a refusal from the Session Host reaches the proxy as its own words, with no effect', async (t) => {
  const { f, post, bearer, state } = await setup(t);
  state.refused = '回合已中断，工具不执行';
  const before = f.ledger.listTasks().length;
  const response = await post('/tools/call', { name: 'create_task', arguments: { title: '新', goal: '目标', acceptance: '验收' } }, bearer);
  const body = (await response.json()) as { isError?: boolean; content: { text: string }[] };
  assert.equal(body.isError, true);
  assert.equal(body.content[0]?.text, '回合已中断，工具不执行');
  assert.equal(f.ledger.listTasks().length, before);
});

test('a tool call belongs to the message current when it arrived, however late its body is', async (t) => {
  const { f, port, state } = await setup(t);
  const first = f.ledger.receiveMessage({ channel: 'console', externalId: 'a', actor: 'console', text: '一' }).id;
  const second = f.ledger.receiveMessage({ channel: 'console', externalId: 'b', actor: 'console', text: '二' }).id;
  state.current = first;
  const call = httpRequest({
    port,
    method: 'POST',
    path: '/tools/call',
    headers: { Authorization: `Bearer ${TOOL_TOKEN}`, 'Transfer-Encoding': 'chunked' },
  });
  call.flushHeaders();
  while (state.calls === 0) await sleep(5);
  state.current = second;
  call.end(JSON.stringify({ name: 'create_task', arguments: { title: '迟到', goal: '目标', acceptance: '验收' } }));
  const [response] = (await once(call, 'response')) as [NodeJS.ReadableStream];
  response.resume();
  await once(response, 'end');
  assert.deepEqual(f.ledger.listChanges({ messageId: first }).map(({ action }) => action), ['task.create', 'task.queue']);
  assert.deepEqual(f.ledger.listChanges({ messageId: second }), []);
  assert.equal(state.calls, 0);
});

// Review of step 1: the barrier is asked again once the body is in, right before the call acts.
// A call admitted while all was well does nothing once the service went degraded meanwhile.
test('a call admitted before the service went degraded does nothing once its body arrives', async (t) => {
  const { f, port, state } = await setup(t);
  state.current = f.ledger.receiveMessage({ channel: 'console', externalId: 'a', actor: 'console', text: '一', projectId: f.projectId }).id;
  const call = httpRequest({ port, method: 'POST', path: '/tools/call', headers: { Authorization: `Bearer ${TOOL_TOKEN}`, 'Transfer-Encoding': 'chunked' } });
  call.flushHeaders();
  while (state.calls === 0) await sleep(5);
  state.refusedLater = '账本写不进去，服务处于降级模式，工具不执行';
  const tasks = f.ledger.listTasks().length;
  call.end(JSON.stringify({ name: 'create_task', arguments: { title: '降级时', goal: '目标', acceptance: '验收' } }));
  const [response] = (await once(call, 'response')) as [NodeJS.ReadableStream & { setEncoding(e: string): void }];
  response.setEncoding('utf8');
  let body = '';
  response.on('data', (chunk: string) => { body += chunk; });
  await once(response, 'end');
  const answer = JSON.parse(body) as { isError?: boolean; content: { text: string }[] };
  assert.deepEqual([answer.isError, answer.content[0]?.text], [true, '账本写不进去，服务处于降级模式，工具不执行']);
  assert.equal(f.ledger.listTasks().length, tasks);
  assert.equal(state.calls, 0, '照样算收尾了');
});

test('an admitted call that fails on its body still counts as finished', async (t) => {
  const { f, post, bearer, state } = await setup(t);
  state.current = f.ledger.receiveMessage({ channel: 'console', externalId: 'a', actor: 'console', text: '一' }).id;
  assert.equal((await post('/tools/call', 'not an object', bearer)).status, 400);
  assert.equal(state.calls, 0);
});

test('with no process there is no valid tool token', async (t) => {
  const { url } = await consoleApp(t, { toolToken: undefined });
  const response = await fetch(`${url}/tools/list`, { method: 'POST', headers: { Authorization: 'Bearer undefined' }, body: '{}' });
  assert.equal(response.status, 401);
});

test('/api/shutdown takes only its own token and answers before it stops anything', async (t) => {
  const { post, state, bearer, browser } = await setup(t);
  assert.equal((await post('/api/shutdown', {}, {})).status, 401);
  assert.equal((await post('/api/shutdown', {}, bearer)).status, 401);
  assert.equal((await post('/api/shutdown', {}, browser)).status, 401);
  assert.equal(state.shutdowns, 0);
  assert.equal((await post('/api/shutdown', {}, { Authorization: `Bearer ${SHUTDOWN_TOKEN}` })).status, 202);
  assert.equal(state.shutdowns, 1);
});

test('machine-local routes refuse any peer that is not this machine, whatever token it has', async (t) => {
  const address = '127.0.0.1';
  const { port, get, newLink, state } = await consoleApp(t);
  // Keep both ends on loopback. Inject only the peer seen by the real HTTP server,
  // before the route authenticates this request, without touching the client socket.
  const incoming = channel('http.server.request.start');
  const peers: string[] = [];
  const foreignPeer = (message: unknown) => {
    const { request } = message as { request: IncomingMessage };
    if (request.socket.localPort !== port) return;
    peers.push(request.socket.remoteAddress ?? '');
    Object.defineProperty(request.socket, 'remoteAddress', { value: '192.0.2.1' });
  };
  const from = (path: string, token: string) => new Promise<{
    status: number | undefined; peerAddress: string | undefined; peerPort: number | undefined;
  }>((resolve, reject) => {
    const call = httpRequest({ hostname: address, port, path, method: 'POST', agent: false,
      headers: { Authorization: `Bearer ${token}` } }, (response) => {
      const result = { status: response.statusCode, peerAddress: response.socket.remoteAddress, peerPort: response.socket.remotePort };
      response.resume();
      resolve(result);
    });
    call.on('error', reject);
    call.end('{}');
  });
  incoming.subscribe(foreignPeer);
  try {
    for (const [path, token] of [
      ['/tools/list', TOOL_TOKEN], ['/tools/call', TOOL_TOKEN],
      ['/api/login-links', LOGIN_TOKEN], ['/api/shutdown', SHUTDOWN_TOKEN],
    ] as const) {
      const response = await from(path, token);
      assert.equal(response.peerAddress, address);
      assert.equal(response.peerPort, port, 'request must reach this fixture server');
      assert.equal(response.status, 403);
    }
  } finally {
    incoming.unsubscribe(foreignPeer);
  }
  assert.deepEqual(peers, [address, address, address, address]);
  assert.equal(state.shutdowns, 0);
  assert.match(await newLink(), /^\/login#/);
  assert.equal((await get('/api/state')).status, 200);
});

test('POST /api/messages stores the message as console and wakes the Session Host', async (t) => {
  const { f, post, state } = await setup(t);
  const response = await post('/api/messages', { text: '你好', project_id: f.projectId });
  assert.equal(response.status, 201);
  const { id, state: messageState } = (await response.json()) as { id: string; state: string };
  assert.equal(messageState, 'received');
  const row = f.ledger.getMessage(id);
  assert.deepEqual([row.channel, row.actor, row.text], ['console', 'console', '你好']);
  assert.equal(state.kicks, 1);
});

test('POST /api/messages refuses bad input and a foreign origin, and takes its own', async (t) => {
  const { f, post, browser } = await setup(t);
  const before = f.count('message');
  assert.equal((await post('/api/messages', { text: '  ' })).status, 400);
  assert.equal((await post('/api/messages', 'not an object')).status, 400);
  assert.equal((await post('/api/messages', { text: 'x' }, { ...browser, Origin: 'http://evil.example' })).status, 403);
  assert.equal(f.count('message'), before);
  assert.equal((await post('/api/messages', { text: 'x' })).status, 201);
});

test('a message that cannot be stored is not acknowledged', async (t) => {
  const { f, post, state } = await setup(t);
  f.ledger.close();
  const response = await post('/api/messages', { text: '你好' });
  assert.ok(response.status >= 500, `状态 ${response.status}`);
  assert.equal(state.kicks, 0);
  // The fixture closes it again on the way out.
});

test('GET /api/messages pages the snapshot', async (t) => {
  const { get, post } = await setup(t);
  const first = (await (await post('/api/messages', { text: '一' })).json()) as { id: string };
  await post('/api/messages', { text: '二' });
  const page = (await (await get(`/api/messages?after=${first.id}&limit=5`)).json()) as {
    messages: { text: string }[];
  };
  assert.deepEqual(page.messages.map(({ text }) => text), ['二']);
  assert.equal((await get('/api/messages?limit=abc')).status, 400);
});

test('GET /api/state reports dispatch, the Router and active Runs', async (t) => {
  const { f, get } = await setup(t);
  f.runningRun();
  const state = (await (await get('/api/state')).json()) as any;
  assert.deepEqual(state.dispatch, { paused: false, degraded: false, recovering: false, canDispatch: true });
  assert.equal(state.router.alive, true);
  assert.deepEqual(state.router.turns, []);
  assert.equal(state.active_runs, 1);
});

test('with the ledger connection retired, a signed-in page can still learn that and write nothing', async (t) => {
  let failRollback = false;
  const f = fixture(t, {
    testHooks: {
      beforeRollback() {
        if (failRollback) throw new Error('rollback boom');
      },
    },
  });
  const { get, post, cookie, url } = await consoleApp(t, { f });
  const task = f.newTask();
  failRollback = true;
  assert.throws(() => f.ledger.queueTask(task.id, { actor: 'user', messageId: 'no-such-message' }));
  failRollback = false;

  const response = await get('/api/state');
  assert.equal(response.status, 200);
  const state = (await response.json()) as any;
  assert.deepEqual(state.dispatch, { paused: null, degraded: true, recovering: false, canDispatch: false });
  assert.deepEqual(state.router.turns, []);
  assert.equal(state.active_runs, null);
  assert.equal((await get('/')).status, 200);

  assert.equal((await post('/api/messages', { text: '写不进去' })).status, 503);
  assert.equal((await post('/api/logout')).status, 503);
  assert.equal((await get('/api/messages')).status, 503);

  assert.equal((await fetch(`${url}/api/state`)).status, 401);
  assert.equal((await fetch(`${url}/api/state`, { headers: { Cookie: 'tycho=stranger' } })).status, 401);
  assert.equal((await get('/api/state', { Cookie: cookie })).status, 200);
});

test('a session signed out before the connection was retired stays signed out', async (t) => {
  let failRollback = false;
  const f = fixture(t, {
    testHooks: {
      beforeRollback() {
        if (failRollback) throw new Error('rollback boom');
      },
    },
  });
  const { get, post, browser, cookie } = await consoleApp(t, { f });
  await post('/api/logout');
  const task = f.newTask();
  failRollback = true;
  assert.throws(() => f.ledger.queueTask(task.id, { actor: 'user', messageId: 'no-such-message' }));
  failRollback = false;
  assert.equal((await get('/api/state', browser)).status, 401);
  assert.ok(cookie);
});

test('a reader that stops reading is cut off and the others keep getting events', async (t) => {
  const { url, cookie, stream, port } = await setup(t);
  const healthy = await openStream(url, cookie);
  t.after(healthy.close);
  while (stream.size === 0) await sleep(5);
  const slow = connect(port, '127.0.0.1');
  t.after(() => slow.destroy());
  slow.write(`GET /api/stream HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookie}\r\n\r\n`);
  while (stream.size < 2) await sleep(5);
  // From here on nothing reads this socket, so the kernel buffers fill and then Node's.
  slow.pause();
  const closed = once(slow, 'close');
  slow.on('error', () => {});
  const frame = 'x'.repeat(256 * 1024);
  let sent = 0;
  while (stream.size === 2) {
    assert.ok(sent < 2000, '慢连接没有被断开');
    stream.publish('delta', { message_id: `m${sent}`, text: frame });
    sent += 1;
    await healthy.until(new RegExp(`"m${sent - 1}"`));
  }
  assert.equal(stream.size, 1);
  stream.publish('delta', { message_id: 'after', text: '还在' });
  await healthy.until(/"after"/);
  slow.resume();
  await closed;
});

test('the stream carries delta and message events as they are published', async (t) => {
  const { url, cookie, stream, post } = await setup(t);
  const client = await openStream(url, cookie);
  t.after(client.close);
  while (stream.size === 0) await sleep(5);
  stream.publish('delta', { message_id: 'm1', text: '流式文本' });
  const text = await client.until(/流式文本/);
  assert.match(text, /event: delta\ndata: \{"message_id":"m1","text":"流式文本"\}\n\n/);
  await post('/api/messages', { text: '新消息' });
  assert.match(await client.until(/event: message/), /"text":"新消息"/);
});

test('the stream reports a task state change', async (t) => {
  const { f, url, cookie, stream } = await setup(t);
  const task = f.newTask();
  const client = await openStream(url, cookie);
  t.after(client.close);
  while (stream.size === 0) await sleep(5);
  await sleep(1100);
  f.ledger.queueTask(task.id, USER);
  assert.match(
    await client.until(/event: task/),
    new RegExp(`data: \\{"id":"${task.id}","state":"queued"\\}`),
  );
});

test('the very first Task on an empty ledger is not swallowed by the baseline', async (t) => {
  const { f, url, cookie, stream } = await setup(t);
  const client = await openStream(url, cookie);
  t.after(client.close);
  while (stream.size === 0) await sleep(5);
  await sleep(1100);
  const task = f.newTask();
  assert.match(await client.until(/event: task/), new RegExp(task.id));
});

test('an open stream does not hold up shutdown', async (t) => {
  const { url, cookie, http, stream } = await setup(t);
  const client = await openStream(url, cookie);
  t.after(client.close);
  while (stream.size === 0) await sleep(5);
  await http.close();
  assert.equal(stream.size, 0);
});

test('an unknown route is a 404', async (t) => {
  const { get } = await setup(t);
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await get('/api/nope')).status, 404);
});

// --- Wave 1: the narrow reads the rail, the conversation and the files page use. ---

test('the project rail reads a lightweight sidebar view, and the default view keeps every field', async (t) => {
  const { f, get } = await setup(t);
  const task = f.newTask();
  f.ledger.queueTask(task.id, USER);
  f.newTask();

  const full = (await (await get('/api/projects')).json()) as { projects: Record<string, unknown>[] };
  const sidebar = (await (await get('/api/projects?view=sidebar')).json()) as { projects: Record<string, unknown>[] };
  assert.equal(sidebar.projects.length, full.projects.length, '侧栏与完整视图是同一批项目');
  const fullOne = full.projects.find((project) => project.id === f.projectId)!;
  const light = sidebar.projects.find((project) => project.id === f.projectId)!;

  // Everything the rail draws keeps the value the full answer gives, not a second derivation.
  for (const key of ['id', 'name', 'category', 'pinned', 'sort_order', 'paused_at', 'archived_at', 'moving', 'waiting', 'unfinished']) {
    assert.deepEqual(light[key], fullOne[key], `${key} 与完整视图不一致`);
  }
  assert.ok(Number(fullOne.moving) >= 1, '有一条排在队里');
  assert.ok(Number(fullOne.unfinished) >= 1);
  assert.ok('deletable' in fullOne, '完整视图保留删除影响面统计');
  assert.equal('deletable' in light, false, '侧栏不读 11 张表的删除影响面');
  assert.equal('sources' in light, false);
  assert.equal('machines' in light, false);
});

test('a conversation read with meta_only answers the segment metadata without the message bodies', async (t) => {
  const { f, get, post } = await setup(t);
  await post('/api/messages', { text: '一', project_id: f.projectId });
  await post('/api/messages', { text: '二', project_id: f.projectId });
  const full = (await (await get(`/api/projects/${f.projectId}/conversation`)).json()) as Record<string, unknown> & { messages: unknown[]; messages_total: number };
  assert.equal(full.messages.length, 2);
  assert.equal(full.messages_total, 2);
  assert.equal(full.messages_truncated, false);

  const meta = (await (await get(`/api/projects/${f.projectId}/conversation?meta_only=1`)).json()) as Record<string, unknown> & { messages: unknown[]; messages_total: number };
  assert.deepEqual(meta.messages, [], '不拉正文');
  assert.equal(meta.messages_total, full.messages_total, '分段元数据与完整读口径一致');
  assert.equal(meta.messages_truncated, false);
  const withoutBodies = Object.entries(meta).filter(([key]) => key !== 'messages');
  for (const [key, value] of withoutBodies) assert.deepEqual(value, full[key], `${key} 与完整读不一致`);
  assert.deepEqual(Object.keys(meta), Object.keys(full), '字段名与顺序不变，只是 messages 空');
});

test('a file catalog answers ephemeral_count over the same rule as its own items', async (t) => {
  const { f, get } = await setup(t);
  for (const [name, kind, origin] of [['草稿.png', 'upload', 'owner'], ['固定.txt', 'upload', 'owner'], ['报告.md', 'doc', 'worker']] as const) {
    f.ledger.createProjectFile({
      projectId: f.projectId, name, mime: name.endsWith('.png') ? 'image/png' : name.endsWith('.md') ? 'text/markdown' : 'text/plain',
      size: 10, sha256: `${name}-sha`, kind, origin,
    });
  }
  const catalog = (await (await get(`/api/projects/${f.projectId}/file-catalog`)).json()) as { items: { is_ephemeral: boolean }[]; ephemeral_count: number };
  const listed = (await (await get(`/api/projects/${f.projectId}/files`)).json()) as { files: { is_ephemeral: boolean }[] };
  assert.equal(catalog.ephemeral_count, listed.files.filter((file) => file.is_ephemeral).length);
  assert.ok(catalog.ephemeral_count >= 1, '至少有一件是临时的，计数才有意义');
  // The same number a page would have counted for itself, over a page one item long.
  const page = (await (await get(`/api/projects/${f.projectId}/file-catalog?limit=1`)).json()) as { items: unknown[]; ephemeral_count: number };
  assert.equal(page.items.length, 1);
  assert.equal(page.ephemeral_count, catalog.ephemeral_count, '计数与页长无关');
});

test('a saved dispatch preset is returned only by the full settings list', async (t) => {
  const { settings, get } = await setup(t);
  settings.set(DISPATCH_PRESETS_KEY, { quick: { tier: 'light', prefer_executor: 'codex' } } as never, USER);
  const body = (await (await get('/api/settings')).json()) as { settings: { key: string; value: unknown; visibility: string }[] };
  assert.ok(!body.settings.some(({ key }) => key === DISPATCH_PRESETS_KEY));
  const full = await (await get('/api/settings?include_internal=1')).json() as typeof body;
  const entry = full.settings.find(({ key }) => key === DISPATCH_PRESETS_KEY);
  assert.ok(entry);
  assert.deepEqual(entry.value, { quick: { tier: 'light', prefer_executor: 'codex' } });
  assert.equal(entry.visibility, 'internal');
});

test('a changed frame the commit narrowed says its domains and scope; anything unknown says everything', async (t) => {
  // The commit's own words, before any stream: an action this table does not know is "everything",
  // and a window reaching several scopes names none of them rather than guessing one.
  assert.deepEqual(changedPayloadOf({ actions: [], scopes: [] }), {}, '没有变更就是通配');
  assert.deepEqual(changedPayloadOf({ actions: ['not.a.domain'], scopes: [] }), {}, '不认识的域退化成整刷');
  assert.deepEqual(changedPayloadOf({ actions: ['task.queue'], scopes: [] }), { domains: ['tasks', 'overview'], domain: 'tasks,overview' });
  assert.deepEqual(
    changedPayloadOf({ actions: ['task.queue'], scopes: [{ project_id: 'p1', lead_id: null }] }),
    { domains: ['tasks', 'overview'], domain: 'tasks,overview', project_id: 'p1', lead_id: null },
  );
  assert.deepEqual(
    changedPayloadOf({ actions: ['task.queue', 'project.update'], scopes: [] }),
    { domains: ['tasks', 'overview', 'projects', 'state', 'leads'], domain: 'tasks,overview,projects,state,leads' },
    '一个窗口里两个域取并集',
  );

  // The coalescing window unions what it heard, and one unknown signal makes the whole frame wild.
  const chunks: string[] = [];
  const stream = createStream({ keepaliveMs: 60_000, changedCoalesceMs: 30 });
  t.after(() => stream.close());
  stream.attach(Object.assign(new EventEmitter(), {
    writableLength: 0, writeHead: () => {}, write: (chunk: string) => { chunks.push(chunk); return true; }, end: () => {}, destroy: () => {},
  }) as unknown as ServerResponse, 'visitor-1');
  const frames = () => chunks.filter((chunk) => chunk.startsWith('event: changed')).map((chunk) => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)));
  chunks.length = 0;
  stream.publish('changed', { domains: ['tasks'], project_id: 'p1', lead_id: null });
  stream.publish('changed', { domains: ['projects'], project_id: 'p1', lead_id: null });
  await sleep(70);
  assert.deepEqual(frames(), [{ domains: ['tasks', 'projects'], domain: 'tasks,projects', project_id: 'p1', lead_id: null }]);

  chunks.length = 0;
  stream.publish('changed', { domains: ['tasks'], project_id: 'p1', lead_id: null });
  stream.publish('changed', {});
  await sleep(70);
  assert.deepEqual(frames(), [{}], '窗口里有一个说不清的就整刷，绝不漏推');

  chunks.length = 0;
  stream.publish('changed', { domains: ['tasks'], project_id: 'p1', lead_id: null });
  stream.publish('changed', { domains: ['tasks'], project_id: 'p2', lead_id: null });
  await sleep(70);
  assert.deepEqual(frames(), [{ domains: ['tasks'], domain: 'tasks' }], '跨项目时作用域收窄不了，域照旧');
});

test('a commit reaches the stream with the domains and scope it touched', async (t) => {
  const { f, url, cookie, stream } = await setup(t);
  const client = await openStream(url, cookie);
  t.after(client.close);
  while (stream.size === 0) await sleep(5);
  const task = f.newTask();
  f.ledger.queueTask(task.id, USER);
  const text = await client.until(/"domains":\["tasks","overview"\]/);
  // A changed frame opened by something else (a session write) must not answer for this commit.
  const frame = text.split('\n\n')
    .filter((part) => part.startsWith('event: changed'))
    .map((part) => JSON.parse(part.slice(part.indexOf('data: ') + 6)) as Record<string, unknown>)
    .find((payload) => (payload.domains as string[] | undefined)?.includes('overview'))!;
  assert.deepEqual(frame, { domains: ['tasks', 'overview'], domain: 'tasks,overview', project_id: f.projectId, lead_id: null });
});

// The bytes as they arrive, without a client that would undo the encoding for us: what the
// negotiation really put on the wire. `fetch` decompresses a brotli body on its own, which would
// hide whether the body was compressed at all.
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ port, path, method: 'GET', headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('a static text body goes out compressed in the form the request accepts, and unchanged otherwise', async (t) => {
  // A build with one body big enough to be worth compressing, and a font that is already packed.
  const dir = mkdtempSync(join(tmpdir(), 'tycho-console-'));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const script = `console.log(${JSON.stringify('派发'.repeat(4000))});\n`;
  writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  writeFileSync(join(dir, 'assets', 'index-deadbeef.js'), script);
  writeFileSync(join(dir, 'assets', 'font.woff2'), Buffer.alloc(4096, 7));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const app = await consoleApp(t, { consoleDir: dir });
  const auth = { Cookie: app.cookie };

  // Nothing the client accepts at all: the very bytes of the file, and the same headers.
  const plain = await rawGet(app.port, '/assets/index-deadbeef.js', { ...auth, 'Accept-Encoding': 'identity' });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body.toString('utf8'), script);
  assert.equal(plain.headers.vary, 'Accept-Encoding', '可压缩的类型在任何请求上都声明这一点');
  assert.equal(plain.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.match(String(plain.headers['cache-control']), /immutable/, '压缩不改缓存约定');

  const brotli = await rawGet(app.port, '/assets/index-deadbeef.js', { ...auth, 'Accept-Encoding': 'br' });
  assert.equal(brotli.headers['content-encoding'], 'br');
  assert.equal(brotli.headers.vary, 'Accept-Encoding');
  assert.equal(brotliDecompressSync(brotli.body).toString('utf8'), script);
  assert.ok(brotli.body.length < plain.body.length, '确实压小了');
  assert.equal(brotli.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(brotli.headers['content-security-policy'], plain.headers['content-security-policy']);

  const gzipped = await rawGet(app.port, '/assets/index-deadbeef.js', { ...auth, 'Accept-Encoding': 'gzip;q=0.5, br;q=0' });
  assert.equal(gzipped.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gzipped.body).toString('utf8'), script);

  // An already packed font is passed through byte for byte, whoever asks for what.
  const font = await rawGet(app.port, '/assets/font.woff2', { ...auth, 'Accept-Encoding': 'br, gzip' });
  assert.equal(font.headers['content-encoding'], undefined);
  assert.equal(font.headers.vary, undefined);
  assert.equal(font.body.byteLength, 4096);
  assert.equal(isCompressibleType('font/woff2'), false);
  assert.equal(isCompressibleType('text/javascript; charset=utf-8'), true, '脚本的类型按本质认，不看参数');
});

test('the default read answers keep every field the pages already read, and add only what is new', async (t) => {
  const { f, get, post, state } = await setup(t);
  f.ledger.queueTask(f.newTask().id, USER);
  const message = f.ledger.receiveMessage({ channel: 'console', externalId: 'compat', actor: 'console', text: '看看', projectId: f.projectId });
  state.current = message.id;
  await post('/tools/call', { name: 'list_tasks', arguments: {} }, { Authorization: `Bearer ${TOOL_TOKEN}` });

  // A turn's changes: the fields stay, `steps` and `process` come only from a turn with recorded activity.
  const changes = (await (await get(`/api/messages/${message.id}/changes`)).json()) as { changes: unknown[]; tasks: unknown[]; steps?: unknown; process?: { count: number } };
  assert.deepEqual(Object.keys(changes).sort(), ['changes', 'process', 'steps', 'tasks']);
  assert.ok((changes.process?.count ?? 0) > 0);
  const quiet = f.ledger.receiveMessage({ channel: 'console', externalId: 'compat-quiet', actor: 'console', text: '没有工具', projectId: f.projectId });
  const quietChanges = (await (await get(`/api/messages/${quiet.id}/changes`)).json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(quietChanges).sort(), ['changes', 'tasks'], '没有调用就不多一个键');

  // The page's own answer: a turn with steps but no change is in the map too.
  const page = (await (await get(`/api/messages?project=${f.projectId}&limit=50`)).json()) as {
    messages: unknown[]; changes: Record<string, { changes: unknown[]; tasks: unknown[]; steps?: { count: number } }>; total: number; has_more: boolean;
  };
  assert.deepEqual(Object.keys(page).sort(), ['changes', 'has_more', 'messages', 'total']);
  assert.deepEqual(page.changes[message.id]?.changes, []);
  assert.equal(page.changes[message.id]?.steps?.count, 1);
  assert.equal(page.changes[quiet.id], undefined);

  // The rail's default listing is still the full projection, not the capsule.
  const tasks = (await (await get('/api/tasks?top=1')).json()) as { tasks: Record<string, unknown>[]; children: unknown[]; ended_counts: unknown };
  assert.deepEqual(Object.keys(tasks).sort(), ['children', 'ended_counts', 'tasks']);
  assert.ok(tasks.tasks.length > 0);
  for (const key of ['assignment', 'summary', 'run_spans', 'source', 'source_state', 'source_label']) {
    assert.ok(key in tasks.tasks[0]!, `默认任务列表少了 ${key}`);
  }
  const capsule = (await (await get('/api/tasks?top=1&view=summary')).json()) as { tasks: Record<string, unknown>[] };
  assert.deepEqual(Object.keys(capsule.tasks[0]!).sort(), ['id', 'lead_id', 'project_id', 'run_spans', 'state', 'summary', 'title']);

  // The full project answer is untouched; the sidebar projection is the opt-in.
  const projects = (await (await get('/api/projects')).json()) as { projects: Record<string, unknown>[] };
  for (const key of ['deletable', 'sources', 'machines', 'grants', 'router', 'home', 'logins', 'pool']) {
    assert.ok(key in projects.projects[0]!, `默认项目视图少了 ${key}`);
  }
  const conversation = (await (await get(`/api/projects/${f.projectId}/conversation`)).json()) as Record<string, unknown>;
  for (const key of ['project', 'segments', 'segment', 'writable', 'home', 'messages', 'messages_total', 'messages_truncated', 'contexts', 'legacy', 'busy', 'router_error', 'remote_status_unknown']) {
    assert.ok(key in conversation, `默认对话视图少了 ${key}`);
  }
});

