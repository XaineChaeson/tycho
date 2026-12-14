// A stop acknowledgement cannot stand in for a native child closing.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createClient } from '../node/client.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import type { HostProcesses } from '../node/hostprocess.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { SETTINGS } from '../service/settings.ts';
import { NODE_LEAD_TOOLS_PREFIX, NODE_PROTOCOL, type NodeFacts } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

const IDLE_PROCS: HostProcesses = {
  alive: () => false,
  startOf: async () => undefined,
  descendants: async () => [],
  tagged: async () => [],
  endTree: async () => {},
  endGroup: async () => {},
};

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error('等待条件超时');
}

test('node/lead-turn reports the bridge’s own error_kind home, so the Host can drop the session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-node-lead-reject-'));
  t.after(async () => {
    // The bridge and its fake `agy` may still be closing their files on Windows.
    for (let i = 0; i < 6; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
        return;
      } catch {
        await sleep(100);
      }
    }
  });
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  // A fake `agy` speaking ACP: it answers the prompt with the provider's own banner for a refused
  // request, which `service/router-gemini.ts` reads as `error_kind: 'request_rejected'`. Nothing
  // here invents the field: the real bridge produces it and this asserts it reaches the status.
  writeFileSync(join(binDir, 'fake-agy.cjs'), `
const { createInterface } = require('node:readline');
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'agy', version: '1.5.24' } } });
    return;
  }
  if (m.method === 'session/new' || m.method === 'session/load') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId || 'fake-agy-sess-1' } });
    return;
  }
  if (m.method === 'session/cancel') {
    send({ jsonrpc: '2.0', id: global.pending, result: { stopReason: 'cancelled' } });
    return;
  }
  if (m.method === 'session/prompt') {
    if (JSON.stringify(m.params.prompt).includes('await cancellation')) {
      global.pending = m.id;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting' } } } });
      return;
    }
    const text = JSON.stringify(m.params.prompt);
    if (text.includes('native action')) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'write-1', title: 'write' } } });
    const banner = text.includes('quota') ? '⚠ RESOURCE_EXHAUSTED (code 429): usage limit reached'
      : '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: banner } } } });
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});
`);
  if (process.platform === 'win32') {
    writeFileSync(
      join(binDir, 'agy.cmd'),
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-agy.cjs" %*',
        '',
      ].join('\r\n'),
    );
  } else {
    writeFileSync(join(binDir, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${join(binDir, 'fake-agy.cjs')}" "$@"\n`, { mode: 0o755 });
  }

  const separator = process.platform === 'win32' ? ';' : ':';
  const nextPath = `${binDir}${separator}${dirname(process.execPath)}${separator}${process.env.PATH ?? process.env.Path ?? ''}`;
  const mgr = createLeadTurnManager({
    dataDir: join(dir, 'node-data'),
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({
      ...process.env,
      PATH: nextPath,
      ...(process.platform === 'win32' ? { Path: nextPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}),
    }),
  });

  const command = {
    id: 'cmd-reject-1',
    kind: 'lead_turn_start',
    turn_id: 'turn-reject-1',
    project_id: 'p1',
    lead_id: 'l1',
    marker: 'marker-reject-1',
    executor: 'gemini',
    local_access: 'readonly',
    cwd: undefined,
    system_prompt: 'sys',
    input_text: 'hello',
    tools_names: [] as string[],
    timeout_ms: 20_000,
  } as const;
  for (const value of ['dsh', 'unknown']) {
    const refused = await mgr.start({ ...command, executor: value as typeof command.executor }, { tools_token: 'ephemeral' });
    assert.equal(refused.started, false);
    assert.match(refused.error ?? '', /不支持的负责人执行器/);
  }
  const waiting = { ...command, turn_id: 'stop-me', input_text: 'await cancellation' };
  assert.equal((await mgr.start(waiting, { tools_token: 'ephemeral' })).started, true);
  await waitUntil(() => mgr.status('stop-me').draft === 'waiting', 20_000);
  assert.deepEqual(await mgr.stop('stop-me'), { stopped: false, state: 'running' });
  assert.equal(mgr.status('stop-me').exit_observed, undefined);
  await waitUntil(() => mgr.status('stop-me').state !== 'running', 20_000);
  assert.equal(mgr.status('stop-me').state, 'interrupted');
  assert.equal(mgr.status('stop-me').exit_observed, true);
  assert.deepEqual(await mgr.stop('stop-me'), { stopped: true, state: 'interrupted' });
  const start = await mgr.start(command, { tools_token: 'ephemeral-tools-token' });
  assert.equal(start.started, true, start.error ?? '机器应当接纳这一次启动');
  await waitUntil(() => mgr.status('turn-reject-1').state !== 'running', 20_000);
  const status = mgr.status('turn-reject-1');
  assert.equal(status.state, 'failed', status.error ?? '回合应当以失败收尾');
  assert.equal(status.error_kind, 'request_rejected', '桥接器自己的字段要原样随状态回主机');
  assert.equal(status.session_ref, 'fake-agy-sess-1');
  for (const acted of [false, true]) {
    const id = 'quota-' + acted;
    await mgr.start({ ...command, turn_id: id, input_text: acted ? 'native action then quota' : 'quota' }, { tools_token: 'ephemeral' });
    await waitUntil(() => mgr.status(id).state !== 'running');
    assert.equal(mgr.status(id).state, 'failed');
    assert.equal(mgr.status(id).quota_tool_activity, acted);
  }
});

test('createLeadTurnAuth enforces scope binding, writability, node connectivity, TTL, and instant revocation', () => {
  let writable = true;
  const connected = new Set(['win-1', 'win-2']);
  let clock = 1_000_000;

  const auth = createLeadTurnAuth({
    isWritable: () => writable,
    isMachineConnected: (id) => connected.has(id),
    now: () => clock,
    graceMs: () => 5_000,
  });

  const t1 = auth.issue({
    turnId: 'turn-1',
    projectId: 'p1',
    leadId: 'lead-a',
    machineId: 'win-1',
    machineUid: 'uid-1',
    messageId: 'm1',
    messageIds: ['m1'],
    contextId: 'ctx-1',
    ttlMs: 30_000,
  });

  const session = auth.authenticate(t1);
  assert.ok(session);
  assert.equal(session.projectId, 'p1');
  assert.equal(session.leadId, 'lead-a');
  assert.equal(session.machineId, 'win-1');
  assert.equal(auth.activeCount(), 1);

  // Degraded / read-only mode blocks immediately.
  writable = false;
  assert.equal(auth.authenticate(t1), undefined);
  writable = true;
  assert.ok(auth.authenticate(t1));

  // Machine disconnect suspends authentication. The same token works on reconnect.
  connected.delete('win-1');
  assert.equal(auth.authenticate(t1), undefined);
  assert.equal(auth.activeCount(), 1);

  // Scope replacement revokes older turn token on the same scope.
  connected.add('win-1');
  assert.equal(auth.authenticate(t1)?.turnId, 'turn-1');
  const t2 = auth.issue({
    turnId: 'turn-2',
    projectId: 'p1',
    leadId: 'lead-a',
    machineId: 'win-1',
    machineUid: 'uid-1',
    messageId: 'm2',
    messageIds: ['m2'],
    contextId: 'ctx-1',
    ttlMs: 30_000,
  });
  const t3 = auth.issue({
    turnId: 'turn-3',
    projectId: 'p1',
    leadId: 'lead-a',
    machineId: 'win-2',
    machineUid: 'uid-2',
    messageId: 'm3',
    messageIds: ['m3'],
    contextId: 'ctx-2',
    ttlMs: 30_000,
  });
  assert.equal(auth.authenticate(t2), undefined);
  assert.ok(auth.authenticate(t3));

  // revokeMachine clears all tokens on that node; expiry clears after TTL+grace.
  auth.revokeMachine('win-2');
  assert.equal(auth.authenticate(t3), undefined);

  const t4 = auth.issue({
    turnId: 'turn-4',
    projectId: 'p1',
    leadId: 'lead-b',
    machineId: 'win-1',
    machineUid: 'uid-1',
    messageId: 'm4',
    messageIds: ['m4'],
    contextId: 'ctx-3',
    ttlMs: 30_000,
  });
  assert.ok(auth.authenticate(t4));
  clock += 40_000;
  assert.equal(auth.authenticate(t4), undefined);
});

test('HTTP /api/node/lead-tools/{list,call} enforces ephemeral token auth, 2-level ceiling, and lead task scoping', async (t) => {
  const f = fixture(t);
  const lead = f.ledger.createLead(f.projectId, { name: '集群研究', charter: '通过公司节点跑研究任务' }, USER);
  const msg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'lead-turn-msg-1',
    actor: 'console',
    text: '创建研究任务',
    projectId: f.projectId,
    leadId: lead.id,
  });
  const seg = f.ledger.ensureSegment(f.projectId, lead.id);
  const ctxRow = f.ledger.openContext({
    segmentId: seg.id,
    projectId: f.projectId,
    leadId: lead.id,
    marker: 'marker-1',
    launch: {},
    knowledge: [],
  });

  const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true });
  const { url } = await consoleApp(t, { f, leadTurnAuth });

  // Unauthenticated request is rejected with 401.
  const noAuth = await fetch(`${url}${NODE_LEAD_TOOLS_PREFIX}/list`, { method: 'POST' });
  assert.equal(noAuth.status, 401);

  const token = leadTurnAuth.issue({
    turnId: 'turn-http-1',
    projectId: f.projectId,
    leadId: lead.id,
    machineId: 'win-box',
    machineUid: 'uid-win-box',
    messageId: msg.id,
    messageIds: [msg.id],
    contextId: ctxRow.id,
    ttlMs: 60_000,
  });

  // list returns Domain Lead scoped tools (no ensure_lead / route_to_lead; has report_to_project_router).
  const listRes = await fetch(`${url}${NODE_LEAD_TOOLS_PREFIX}/list`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(listRes.status, 200);
  const { tools } = await listRes.json() as { tools: { name: string }[] };
  const names = tools.map((item) => item.name);
  assert.equal(names.includes('ensure_lead'), false);
  assert.equal(names.includes('route_to_lead'), false);
  assert.ok(names.includes('create_task'));
  assert.ok(names.includes('report_to_project_router'));

  // Calling ensure_lead through the proxy is structurally refused.
  const refusedRes = await fetch(`${url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'route_to_lead', arguments: { lead_id: lead.id, instruction: '禁止互调' } }),
  });
  assert.equal(refusedRes.status, 200);
  const refusedBody = await refusedRes.json() as { isError?: boolean; content: { text: string }[] };
  assert.equal(refusedBody.isError, true);
  assert.match(refusedBody.content[0]!.text, /分管负责人不能调用/);

  // Calling create_task stamps lead_id = lead.id and records router_call in Host ledger.
  const createRes = await fetch(`${url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'create_task',
      arguments: { title: '跑因子回测', goal: '验证 IC' },
    }),
  });
  assert.equal(createRes.status, 200);
  const createBody = await createRes.json() as { isError?: boolean; content: { text: string }[] };
  assert.equal(createBody.isError, undefined);
  const createdTasks = f.ledger.listTasks({ projectId: f.projectId, leadId: lead.id });
  assert.equal(createdTasks.length, 1);
  assert.equal(createdTasks[0]!.title, '跑因子回测');
  assert.equal(createdTasks[0]!.lead_id, lead.id);

  // Instant revocation cuts off subsequent calls immediately.
  leadTurnAuth.revokeTurn('turn-http-1');
  const afterRevoke = await fetch(`${url}${NODE_LEAD_TOOLS_PREFIX}/list`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(afterRevoke.status, 401);
});

test('end-to-end node-hosted lead turn: capability negotiation, credential fetch, MCP proxy tool call, draft streaming, and token cleanup', async (t) => {
  const f = fixture(t);
  const nodeToken = 'a'.repeat(64);
  const legacyToken = 'b'.repeat(64);
  f.ledger.joinMachine({
    id: 'win-node-1',
    host: 'win-node-1.corp',
    nodeId: 'node-win-1',
    tokenHash: sha256(nodeToken),
    platform: 'win32',
    source: null,
    ephemeral: false,
  }, USER);
  f.ledger.joinMachine({
    id: 'legacy-node',
    host: 'legacy.corp',
    nodeId: 'node-legacy',
    tokenHash: sha256(legacyToken),
    platform: 'linux',
    source: null,
    ephemeral: false,
  }, USER);

  const winMachine = f.ledger.getMachine('win-node-1')!;
  const lead = f.ledger.createLead(f.projectId, {
    name: '集群分管',
    charter: '通过公司节点操控集群',
    placement_mode: 'machine',
    placement_machines: ['win-node-1'],
    offline_policy: 'queue',
    local_access: 'controller',
  }, USER);

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 250,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const leadTurnAuth = createLeadTurnAuth({
    isWritable: () => true,
    isMachineConnected: (id) => nodes.connected(id),
  });

  let capturedToken = '';
  let capturedLocalAccess = '';
  let baseOrigin = '';
  // Whether the runner reports use: off is what a client of 0.2.64 answers with (no `usage`
  // field at all), which the host must take as "nothing reported", not as an error.
  let reportUsage = true;
  // Whether the runner calls back into the Host's MCP proxy: off for the second turn, so the
  // task assertion below still counts the one the first turn made.
  let callTool = true;

  const remoteLeadTurns = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes,
    leadTurnAuth,
    toolNamesFor: () => ['create_task', 'list_tasks', 'report_to_project_router'],
    pollIntervalMs: 50,
    commandTimeoutMs: 5_000,
    log: () => {},
  });

  const app = await consoleApp(t, { f, nodes, leadTurnAuth, remoteLeadTurns });
  baseOrigin = app.url;
  const scope = { projectId: f.projectId, leadId: lead.id };
  f.ledger.setProjectSpawnMachines(f.projectId, true, USER);

  // Before node connects, placement queues cleanly.
  const offlinePlacement = remoteLeadTurns.shouldHandle(f.projectId, lead.id);
  assert.equal(offlinePlacement.mode, 'queue');

  // Legacy node polls WITHOUT capabilities -> connected, but supportsLeadTurns === false.
  const legacyPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${legacyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, cursor: null, runs: [] }),
  });
  assert.equal(legacyPoll.status, 200);
  assert.equal(nodes.connected('legacy-node'), true);
  assert.equal(nodes.supportsLeadTurns('legacy-node'), false);

  // Start real node client on win-node-1 with customRunner exercising credential fetch + live Host MCP proxy.
  const nodeDataDir = mkdtempSync(join(tmpdir(), 'tycho-node-lead-turn-'));
  t.after(() => rmSync(nodeDataDir, { recursive: true, force: true }));
  const facts: NodeFacts = { node_id: 'node-win-1', name: 'win-node-1', platform: 'win32', hostname: 'win-node-1.corp' };
  const client = createClient({
    dataDir: nodeDataDir,
    origin: app.url,
    token: nodeToken,
    facts,
    procs: IDLE_PROCS,
    log: () => {},
    leadTurn: {
      customRunner: async (command, secrets, _signal, hooks) => {
        capturedToken = secrets.tools_token;
        capturedLocalAccess = command.local_access ?? 'readonly';
        hooks.onDraft('正在检查公司集群队列…');
        await sleep(80);
        const headers = { Authorization: `Bearer ${secrets.tools_token}`, 'Content-Type': 'application/json' };
        if (callTool) f.ledger.setProjectSpawnMachines(f.projectId, false, USER);
        const listed = await fetch(`${baseOrigin}${NODE_LEAD_TOOLS_PREFIX}/list`, { method: 'POST', headers });
        const listedNames = ((await listed.json()) as { tools: { name: string }[] }).tools.map(tool => tool.name);
        assert.deepEqual(listedNames, command.tools_names);
        assert.equal(listedNames.includes('invite_machine'), callTool);
        if (callTool) {
          const denied = await fetch(`${baseOrigin}${NODE_LEAD_TOOLS_PREFIX}/call`, {
            method: 'POST', headers, body: JSON.stringify({ name: 'invite_machine', arguments: { task_id: 'absent' } }),
          });
          const refusal = await denied.json() as { isError?: boolean; content: { text: string }[] };
          assert.equal(refusal.isError, true);
          assert.match(refusal.content[0]!.text, /允许派生机器/);
        } else {
          assert.equal(command.session_ref, 'sess-win-node-01');
        }
        // Simulate node MCP proxy calling back to Host over ephemeral bearer token!
        if (callTool) {
          const toolCall = await fetch(`${baseOrigin}${NODE_LEAD_TOOLS_PREFIX}/call`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${secrets.tools_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              name: 'create_task',
              arguments: { title: '集群回测批次', goal: '在 gpu-01 跑基线' },
            }),
          });
          assert.equal(toolCall.status, 200);
          const toolJson = await toolCall.json() as { isError?: boolean };
          assert.equal(toolJson.isError, undefined);
        }
        hooks.onSessionRef('sess-win-node-01');
        hooks.onContextTokens(4321);
        if (reportUsage) {
          hooks.onUsage?.([{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 }]);
          hooks.onUsage?.([{ inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 1 }]);
        }
        return {
          ok: true,
          final_text: '已在集群派发基线回测任务。',
          session_ref: 'sess-win-node-01',
          context_tokens: 4321,
        };
      },
    },
  });

  const abort = new AbortController();
  const loop = client.run(abort.signal);
  t.after(async () => {
    abort.abort();
    await loop.catch(() => {});
  });

  await waitUntil(() => nodes.connected('win-node-1') && nodes.supportsLeadTurns('win-node-1'));

  const onlinePlacement = remoteLeadTurns.shouldHandle(f.projectId, lead.id);
  assert.equal(onlinePlacement.mode, 'machine');
  assert.equal(onlinePlacement.machineId, 'win-node-1');
  // Since v70 the owner's grant is what travels: this client declares `controller_turns`, so the
  // lead's own `controller` reaches the machine instead of being forced back to read-only.
  assert.equal(onlinePlacement.localAccess, 'controller');

  // Execute a full remote lead turn!
  const msg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'remote-e2e-1',
    actor: 'console',
    text: '帮我起一轮集群基线回测',
    projectId: f.projectId,
    leadId: lead.id,
  });
  const seg = f.ledger.ensureSegment(f.projectId, lead.id);
  const ctxRow = f.ledger.openContext({
    segmentId: seg.id,
    projectId: f.projectId,
    leadId: lead.id,
    hostMachineUid: winMachine.uid,
    marker: 'marker-remote-1',
    launch: {},
    knowledge: [],
  });

  const msgRow = f.ledger.getMessage(msg.id);
  const drafts: string[] = [];
  const result = await remoteLeadTurns.runner.runTurn({
    projectId: f.projectId,
    leadId: lead.id,
    machineId: winMachine.id,
    machineUid: winMachine.uid,
    localAccess: 'controller',
    context: ctxRow,
    mountedTools: app.tools.list(scope),
    spec: {
      claude: ['claude'],
      executor: 'claude',
      tier: { kind: 'content', text: '{"model":"claude-sonnet-4-6"}\n' },
      token: 'ephemeral-acct-secret',
    },
    prompt: '你是集群分管负责人',
    material: null,
    knowledgeCatalog: '',
    inputText: '帮我起一轮集群基线回测',
    message: msgRow,
    attached: [],
    turnTimeoutMs: 15_000,
    onDraft: (text) => drafts.push(text),
  });

  assert.equal(result.ok, true);
  assert.equal(result.replied, true);
  assert.equal(result.finalText, '已在集群派发基线回测任务。');
  assert.equal(result.sessionRef, 'sess-win-node-01');
  assert.equal(result.contextTokens, 4321);
  // The runner's two reports are added up by model and ride home with the terminal status.
  assert.deepEqual(result.usage, [{ inputTokens: 107, outputTokens: 23, cacheReadTokens: 5, cacheWriteTokens: 1 }]);
  assert.equal(capturedLocalAccess, 'controller');
  assert.ok(capturedToken.length >= 32);
  assert.ok(drafts.some((d) => d.includes('正在检查公司集群队列')));

  // The same path with a runner that reports nothing, as a 0.2.64 client answers: the turn
  // settles unchanged and the host records no figure rather than inventing one.
  reportUsage = false;
  callTool = false;
  const quiet = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'remote-e2e-2',
    actor: 'console',
    text: '再问一次',
    projectId: f.projectId,
    leadId: lead.id,
  });
  const silent = await remoteLeadTurns.runner.runTurn({
    projectId: f.projectId,
    leadId: lead.id,
    machineId: winMachine.id,
    machineUid: winMachine.uid,
    localAccess: 'controller',
    context: { ...ctxRow, session_ref: result.sessionRef! },
    mountedTools: app.tools.list(scope),
    spec: {
      claude: ['claude'],
      executor: 'claude',
      tier: { kind: 'content', text: '{"model":"claude-sonnet-4-6"}\n' },
    },
    prompt: '你是集群分管负责人',
    material: null,
    knowledgeCatalog: '',
    inputText: '再问一次',
    message: f.ledger.getMessage(quiet.id),
    attached: [],
    turnTimeoutMs: 15_000,
    onDraft: () => {},
  });
  assert.equal(silent.ok, true);
  assert.equal(silent.usage, undefined, '没有 usage 字段的老客户端不报错，也不被编造用量');

  // Verify task created via node MCP proxy landed cleanly in Host ledger under lead.id!
  const leadTasks = f.ledger.listTasks({ projectId: f.projectId, leadId: lead.id });
  assert.equal(leadTasks.length, 1);
  assert.equal(leadTasks[0]!.title, '集群回测批次');

  // Ephemeral token MUST already be revoked in `finally`!
  assert.equal(leadTurnAuth.activeCount(), 0);
  const staleCheck = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/list`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${capturedToken}` },
  });
  assert.equal(staleCheck.status, 401);
});

test('pool scheduling preserves Prompt Cache affinity, fails over on disconnect, and respects queue vs fallback_host', async (t) => {
  const f = fixture(t);
  const tokA = '1'.repeat(64);
  const tokB = '2'.repeat(64);
  f.ledger.joinMachine({ id: 'pool-a', host: 'a.local', nodeId: 'n-a', tokenHash: sha256(tokA), platform: 'linux', source: null, ephemeral: false }, USER);
  f.ledger.joinMachine({ id: 'pool-b', host: 'b.local', nodeId: 'n-b', tokenHash: sha256(tokB), platform: 'linux', source: null, ephemeral: false }, USER);
  const machA = f.ledger.getMachine('pool-a')!;
  const machB = f.ledger.getMachine('pool-b')!;

  const queueLead = f.ledger.createLead(f.projectId, {
    name: '高亲和研发线',
    charter: '双机池运行',
    placement_mode: 'machine',
    placement_machines: ['pool-a', 'pool-b'],
    offline_policy: 'queue',
  }, USER);
  const fallbackLead = f.ledger.createLead(f.projectId, {
    name: '可降级分析线',
    charter: '离线回退云端',
    placement_mode: 'machine',
    placement_machines: ['pool-a', 'pool-b'],
    offline_policy: 'fallback_host',
  }, USER);

  // Record open context pinned to `pool-b` (machB.uid) to verify Prompt Cache affinity overrides list order.
  const seg = f.ledger.ensureSegment(f.projectId, queueLead.id);
  f.ledger.openContext({
    segmentId: seg.id,
    projectId: f.projectId,
    leadId: queueLead.id,
    hostMachineUid: machB.uid,
    marker: 'marker-pool',
    launch: {},
    knowledge: [],
  });

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 100,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const leadTurnAuth = createLeadTurnAuth();
  const remoteLeadTurns = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes,
    leadTurnAuth,
    toolNamesFor: () => [],
  });

  // Both pool-a and pool-b connect with lead_turns capability.
  const pollAbort = new AbortController();
  t.after(() => pollAbort.abort());
  const pollA = nodes.poll(machA.id, { runs: [], facts: { node_id: 'n-a', name: 'pool-a', hostname: 'a.local', platform: 'linux' }, capabilities: { lead_turns: true } }, pollAbort.signal);
  const pollB = nodes.poll(machB.id, { runs: [], facts: { node_id: 'n-b', name: 'pool-b', hostname: 'b.local', platform: 'linux' }, capabilities: { lead_turns: true } }, pollAbort.signal);

  // Affinity picks pool-b even though pool-a is first in placement_machines!
  const stickyPick = remoteLeadTurns.shouldHandle(f.projectId, queueLead.id);
  assert.equal(stickyPick.mode, 'machine');
  assert.equal(stickyPick.machineId, 'pool-b');

  // pool-b leaves -> seamless failover to pool-a!
  nodes.leave(machB.id);
  const failoverPick = remoteLeadTurns.shouldHandle(f.projectId, queueLead.id);
  assert.equal(failoverPick.mode, 'machine');
  assert.equal(failoverPick.machineId, 'pool-a');

  // A held long poll still counts as connected until it settles.
  pollAbort.abort();
  await Promise.allSettled([pollA, pollB]);
  // pool-a also leaves -> queueLead queues, fallbackLead falls back to Host!
  nodes.leave(machA.id);
  assert.equal(nodes.connected(machA.id) || nodes.connected(machB.id), false);
  const queued = remoteLeadTurns.shouldHandle(f.projectId, queueLead.id);
  assert.equal(queued.mode, 'queue');

  const fellBack = remoteLeadTurns.shouldHandle(f.projectId, fallbackLead.id);
  assert.equal(fellBack.mode, 'host');
  assert.ok(fellBack.fallbackReason);
});
