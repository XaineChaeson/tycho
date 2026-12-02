// Guards Remote Domain Lead parity with Host Router, Codex/Gemini single-call context_tokens
// accounting, durable managedHome across multi-turn resume, quota-aware fallback executor
// selection, and remote quota failover / requeue / poison-context recovery.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { pickRemoteFallbackExecutor } from '../service/remote-lead-turns.ts';
import { createSessionHost, type RemoteLeadTurnRunner, type RouterLaunch } from '../service/session-host.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const GEMINI_BRIDGE = fileURLToPath(new URL('../service/router-gemini.ts', import.meta.url));

async function waitUntil(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error('等待条件超时');
}

test('router-codex emits single-call last usage (not cumulative total) on fresh AND resumed turns', async () => {
  const fakeCodex = `
const rl = require('node:readline').createInterface({input:process.stdin});
const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
let turnCount = 0;
rl.on('line', line => {
  const m = JSON.parse(line);
  if (!m.id) return;
  let result = {};
  if (m.method === 'config/read') result = { config: { mcp_servers: {} } };
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    result = { thread: { id: 'thr-usage-1' }, approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' }, model: 'test' };
  }
  if (m.method === 'mcpServerStatus/list') {
    result = { data: [{ name: 'tycho', runtimeStatus: 'connected', tools: { hello: {} }, toolsError: null }], nextCursor: null };
  }
  if (m.method === 'turn/start') {
    turnCount += 1;
    const tid = 'turn-' + turnCount;
    send({ id: m.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: 'thr-usage-1', turn: { id: tid } } });
    // Emit cumulative total = 1.85M vs single-call last = 206k (fresh) / 212k (resumed)
    const lastInput = turnCount === 1 ? 156000 : 162000;
    const lastCached = 50000;
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr-usage-1',
        turnId: tid,
        tokenUsage: {
          total: { inputTokens: 1_848_588, cachedInputTokens: 1_200_000, outputTokens: 12_000 },
          last: { inputTokens: lastInput, cachedInputTokens: lastCached, outputTokens: 3_000 },
        },
      },
    });
    send({ method: 'item/completed', params: { threadId: 'thr-usage-1', turnId: tid, item: { type: 'agentMessage', text: 'reply-' + turnCount } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-usage-1', turn: { id: tid, status: 'completed' } } });
    return;
  }
  send({ id: m.id, result });
});
`;
  for (const resumed of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'codex-ctx-usage-'));
    try {
      const server = join(dir, 'server.cjs');
      const config = join(dir, 'config.json');
      writeFileSync(server, fakeCodex);
      writeFileSync(config, JSON.stringify({
        argv: [process.execPath, server],
        prompt: 'instructions',
        ...(resumed ? { resume: 'thr-usage-1' } : {}),
        tools: ['hello'],
        mcp: { command: 'proxy', args: [], env: {} },
      }));
      const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], {
        env: { ...process.env, CODEX_HOME: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const events: Record<string, unknown>[] = [];
      const rl = createInterface({ input: child.stdout });
      const done = new Promise<void>((resolve) => {
        rl.on('line', (line) => {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          events.push(parsed);
          if (parsed.type === 'result') resolve();
        });
      });
      child.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } }) + '\n');
      await done;
      child.stdin.end();
      await once(child, 'close');

      const assistantEvent = events.find((e) => e.type === 'assistant') as {
        message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number } };
      } | undefined;
      assert.ok(assistantEvent?.message?.usage, `expected assistant usage event (resumed=${resumed})`);
      const fresh = assistantEvent.message.usage.input_tokens ?? 0;
      const cached = assistantEvent.message.usage.cache_read_input_tokens ?? 0;
      // Single-call occupancy is 156k (NOT cumulative 1.85M!).
      assert.equal(fresh + cached, 156_000, 'context occupancy must reflect last single-call tokens, not cumulative total');
      assert.ok(fresh + cached < 500_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('router-gemini translates ACP usage_update into assistant usage event before result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ctx-usage-'));
  try {
    const mockAcp = join(dir, 'mock-agy.mjs');
    writeFileSync(mockAcp, `
import { createInterface } from 'node:readline';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new') {
    write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'gem-u-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-u-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-u-1', update: { sessionUpdate: 'usage_update', used: 142000, size: 1000000 } } });
    write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`);
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({
      argv: [process.execPath, mockAcp],
      prompt: 'sys',
      tools: [],
      mcp: { command: process.execPath, args: ['-e', ''], env: {} },
    }));
    const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', 'm-gem', '--config', config], {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const events: Record<string, unknown>[] = [];
    const rl = createInterface({ input: child.stdout });
    const done = new Promise<void>((resolve) => {
      rl.on('line', (line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        events.push(parsed);
        if (parsed.type === 'result') resolve();
      });
    });
    child.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    await done;
    child.stdin.end();
    await once(child, 'close');

    const usageIdx = events.findIndex((e) => e.type === 'assistant');
    const resultIdx = events.findIndex((e) => e.type === 'result');
    assert.ok(usageIdx >= 0 && usageIdx < resultIdx, 'assistant usage event must precede result');
    const usage = (events[usageIdx] as { message?: { usage?: { input_tokens?: number } } }).message?.usage;
    assert.equal(usage?.input_tokens, 142_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node/lead-turn persists managedCodexHome by durable marker across Turn 1 -> Turn 2 resume', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-turn-home-'));
  t.after(async () => {
    for (let i = 0; i < 6; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
        return;
      } catch {
        await sleep(100);
      }
    }
  });

  // Create a fake `codex` binary in a temp bin directory so launchOf(['codex']) finds it cleanly.
  const binDir = join(dir, 'bin');
  const scriptPath = join(binDir, 'fake-codex.cjs');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(scriptPath, `
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
const home = process.env.CODEX_HOME || '';
const markerFile = home ? path.join(home, 'persisted-thread.txt') : '';
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.id) return;
  let result = {};
  if (m.method === 'config/read') result = { config: { mcp_servers: {} } };
  if (m.method === 'account/login/start') {
    if (markerFile) fs.writeFileSync(markerFile, 'saved-in-turn-1');
  }
  if (m.method === 'thread/start') {
    result = { thread: { id: 'thr-persist' }, approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' }, model: 'test' };
  }
  if (m.method === 'thread/resume') {
    if (!markerFile || !fs.existsSync(markerFile)) {
      send({ id: m.id, error: { code: -32000, message: 'managedHome was wiped between turns!' } });
      return;
    }
    result = { thread: { id: 'thr-persist' }, approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' }, model: 'test' };
  }
  if (m.method === 'mcpServerStatus/list') {
    result = { data: [{ name: 'tycho', runtimeStatus: 'connected', tools: { list_tasks: {} }, toolsError: null }], nextCursor: null };
  }
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 't1' } } });
    send({ method: 'turn/started', params: { threadId: 'thr-persist', turn: { id: 't1' } } });
    send({ method: 'item/completed', params: { threadId: 'thr-persist', turnId: 't1', item: { type: 'agentMessage', text: 'ok-' + m.params.input[0].text } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-persist', turn: { id: 't1', status: 'completed' } } });
    return;
  }
  send({ id: m.id, result });
});
`);
  if (process.platform === 'win32') {
    // Match exact npm cmd-shim signature recognized by node/launch.ts (`SHIM_LOCAL` + `SHIM_PATH` + `SHIM_RUN`).
    writeFileSync(
      join(binDir, 'codex.cmd'),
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
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-codex.cjs" %*',
        '',
      ].join('\r\n'),
    );
  } else {
    const sh = join(binDir, 'codex');
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  }

  const dataDir = join(dir, 'node-data');
  const nodeDir = join(process.execPath, '..');
  const nextPath = `${binDir}${process.platform === 'win32' ? ';' : ':'}${nodeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? process.env.Path ?? ''}`;
  const mgr = createLeadTurnManager({
    dataDir,
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({
      ...process.env,
      PATH: nextPath,
      ...(process.platform === 'win32' ? { Path: nextPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}),
    }),
  });
  const secrets = {
    tools_token: 'ephemeral-tools-token',
    credential_value: 'sk-managed-test-secret',
  };

  const marker = 'durable-ctx-marker-1';
  const start1 = await mgr.start({
    id: 'cmd-1',
    kind: 'lead_turn_start',
    turn_id: 'turn-1',
    project_id: 'p1',
    lead_id: 'l1',
    marker,
    executor: 'codex',
    local_access: 'readonly',
    cwd: undefined,
    system_prompt: 'sys',
    input_text: 'first',
    tools_names: ['list_tasks'],
    timeout_ms: 15_000,
  }, secrets);
  assert.equal(start1.started, true);
  await waitUntil(() => mgr.status('turn-1').state !== 'running', 10_000);
  const st1 = mgr.status('turn-1');
  assert.equal(st1.state, 'completed', `Turn 1 failed: ${st1.error}`);
  assert.equal(st1.session_ref, 'thr-persist');

  // Durable managed home keyed by marker MUST survive Turn 1 cleanup!
  const expectedHome = join(dataDir, 'lead-turns', `codex-home-${marker}`);
  assert.equal(existsSync(expectedHome), true, 'managedCodexHome must persist across turns');
  assert.equal(existsSync(join(expectedHome, 'persisted-thread.txt')), true);

  // Turn 2 resumes using the exact same durable managedHome (fake-codex fails if persisted-thread.txt is gone).
  const start2 = await mgr.start({
    id: 'cmd-2',
    kind: 'lead_turn_start',
    turn_id: 'turn-2',
    project_id: 'p1',
    lead_id: 'l1',
    marker,
    executor: 'codex',
    session_ref: 'thr-persist',
    local_access: 'readonly',
    cwd: undefined,
    system_prompt: 'sys',
    input_text: 'second',
    tools_names: ['list_tasks'],
    timeout_ms: 15_000,
  }, secrets);
  assert.equal(start2.started, true);
  await waitUntil(() => mgr.status('turn-2').state !== 'running', 10_000);
  const st2 = mgr.status('turn-2');
  assert.equal(st2.state, 'completed', `Turn 2 resume failed: ${st2.error}`);
  assert.equal(st2.resumed, true);
});

test('pickRemoteFallbackExecutor prefers healthy > inherited executor > configured login > P1 slot', () => {
  // 1. Exhausted codex (0% quota) vs healthy gemini -> MUST pick gemini even with default order!
  assert.equal(
    pickRemoteFallbackExecutor([
      { executor: 'codex', installed: true, usable: true, loggedIn: true, configured: false, exhausted: true, slotRank: 1 },
      { executor: 'gemini', installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 0 },
    ], null),
    'gemini',
  );

  // 2. Both codex & gemini healthy, project router is kr/gemini -> MUST preserve inherited gemini!
  assert.equal(
    pickRemoteFallbackExecutor([
      { executor: 'codex', installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 0 },
      { executor: 'gemini', installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 1 },
    ], 'gemini'),
    'gemini',
  );

  // 3. Inherited gemini is exhausted, codex is healthy -> healthy ALWAYS beats exhausted!
  assert.equal(
    pickRemoteFallbackExecutor([
      { executor: 'codex', installed: true, usable: true, loggedIn: true, configured: false, exhausted: false, slotRank: 1 },
      { executor: 'gemini', installed: true, usable: true, loggedIn: true, configured: true, exhausted: true, slotRank: 0 },
    ], 'gemini'),
    'codex',
  );

  // 4. Configured machine_login beats bare unconfigured CLI when both healthy & no inherited preference.
  assert.equal(
    pickRemoteFallbackExecutor([
      { executor: 'codex', installed: true, usable: true, loggedIn: true, configured: false, exhausted: false, slotRank: 1 },
      { executor: 'gemini', installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 1 },
    ], null),
    'gemini',
  );

  // 5. P1 dispatch slot beats P2 when both healthy & configured.
  assert.equal(
    pickRemoteFallbackExecutor([
      { executor: 'codex', installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 1 },
      { executor: 'gemini', installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 0 },
    ], null),
    'gemini',
  );
});

test('SessionHost remote lead parity: tooLong rotation, resumeRefused retry once, poison-context close + scope-local error, and quota failover on internal messages', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: '线上数据服务与任务',
    charter: '负责集群线上数据任务',
    placement_mode: 'machine',
    placement_machines: ['dp-box'],
  }, USER);

  let mode: 'ok' | 'resume_refused_once' | 'poison_fail' | 'quota_failover' = 'ok';
  let launchExec: 'codex' | 'gemini' = 'codex';
  const calls: { contextId: string; sessionRef: string | null; executor: string; input: string }[] = [];
  const published: { event: string; data: unknown }[] = [];
  const unverifiedNotices: string[] = [];
  const logs: string[] = [];
  let attempt = 0;

  const remoteRunner: RemoteLeadTurnRunner = {
    shouldHandle: () => ({ mode: 'machine', machineId: 'dp-box', machineUid: 'uid-dp', localAccess: 'readonly' }),
    resolveLaunch: async (): Promise<RouterLaunch> => ({
      claude: [launchExec],
      executor: launchExec,
      account: launchExec === 'codex' ? 'acc-codex' : 'ml-gemini',
      accountName: launchExec === 'codex' ? 'dp-box/codex' : 'dp-box/gemini',
    }),
    runTurn: async (args) => {
      attempt += 1;
      calls.push({
        contextId: args.context.id,
        sessionRef: args.context.session_ref ?? null,
        executor: args.spec.executor ?? 'claude',
        input: args.inputText,
      });
      if (mode === 'ok') {
        args.onDraft?.(`streaming-${attempt}`);
      }
      if (mode === 'resume_refused_once' && attempt === 1) {
        return { ok: false, replied: false, error: 'thread/resume rejected', initSeen: false, resumed: true, toolsAdmitted: 0 };
      }
      if (mode === 'poison_fail') {
        return { ok: false, replied: false, error: 'fatal model error', initSeen: true, resumed: false, toolsAdmitted: 0 };
      }
      if (mode === 'quota_failover' && args.spec.executor === 'codex') {
        // Simulate resolveLaunch switching to healthy gemini once codex rests.
        launchExec = 'gemini';
        return { ok: false, replied: false, error: '429 usage limit reached', initSeen: true, resumed: false, toolsAdmitted: 0 };
      }
      return {
        ok: true,
        replied: true,
        sessionRef: `sess-${attempt}`,
        finalText: `done-${args.spec.executor}-${attempt}`,
        contextTokens: 50_000,
        initSeen: true,
        resumed: Boolean(args.context.session_ref),
        toolsAdmitted: 0,
      };
    },
    steerTurn: async () => ({ steered: false, reason: 'unsupported' }),
  };

  const session = createSessionHost({
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: ['claude'], executor: 'claude' }),
    remoteLeadTurn: remoteRunner,
    toolNames: [],
    turnTimeoutMs: () => 15_000,
    initTimeoutMs: () => 15_000,
    interruptGraceMs: () => 5_000,
    pollMs: 25,
    contextTokens: () => 200_000,
    notify: {
      finalReply: () => {},
      unverified: (msg) => { unverifiedNotices.push(msg.id); },
    },
    publish: (event, data) => { published.push({ event, data }); },
    log: (line) => logs.push(line),
  });
  await session.start(8799);

  // --- Scenario 1: internal ready-task wakeup replies on 'console' (NEVER 'internal') & tooLong rotates ---
  const m1 = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'run:ready-1',
    actor: 'runner',
    text: '任务已结算，转为 待验收',
    projectId: f.projectId,
    leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(m1.id).state === 'processed');
  const deltaEvt = published.find((e) => e.event === 'delta')?.data as Record<string, unknown> | undefined;
  assert.ok(deltaEvt, 'remote lead draft must emit SSE delta event');
  assert.equal(typeof deltaEvt.message_id, 'string', 'remote lead delta must carry canonical message_id');
  assert.equal(deltaEvt.reply_to, m1.id, 'remote lead delta must carry reply_to');
  assert.equal(deltaEvt.project_id, f.projectId);
  assert.equal(deltaEvt.lead_id, lead.id, 'remote lead delta must carry lead_id');
  assert.equal(deltaEvt.text, 'streaming-1');
  const out1 = f.ledger.listMessages({ projectId: f.projectId, leadId: lead.id, limit: 20 }).find((m) => m.direction === 'out');
  assert.ok(out1);
  assert.equal(out1.channel, 'console', 'internal wakeup reply must route to console');
  const ctx1 = f.ledger.currentContext(f.projectId, lead.id)!;
  assert.equal(ctx1.session_ref, 'sess-1');

  // Artificially exceed contextTokens limit (200k) -> next turn MUST rotate context!
  f.ledger.touchContext(ctx1.id, 300_000);
  const m2 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'msg-rotate-2',
    actor: 'console',
    text: '下一轮应自动轮换上下文',
    projectId: f.projectId,
    leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(m2.id).state === 'processed', 3_000).catch((e) => {
    throw new Error(`${e.message} | m2=${JSON.stringify(f.ledger.getMessage(m2.id))} | logs=${JSON.stringify(logs)} | status=${JSON.stringify(session.status())}`);
  });
  const ctx2 = f.ledger.currentContext(f.projectId, lead.id)!;
  assert.notEqual(ctx2.id, ctx1.id, 'tooLong remote context must rotate before next turn');

  // --- Scenario 2: resumeRefused (initSeen=false, toolsAdmitted=0) auto-closes, requeues, and retries once ---
  attempt = 0;
  mode = 'resume_refused_once';
  const m3 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'msg-resume-refused-3',
    actor: 'console',
    text: '测试续接被拒自动重建',
    projectId: f.projectId,
    leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(m3.id).state === 'processed');
  assert.equal(attempt, 2, 'resumeRefused must retry exactly once on a fresh context');
  const ctx3 = f.ledger.currentContext(f.projectId, lead.id)!;
  assert.notEqual(ctx3.id, ctx2.id);

  // --- Scenario 3: Poison-context close + scope-local error + router_exchange + unverified notification ---
  mode = 'poison_fail';
  const m4 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'msg-poison-4',
    actor: 'console',
    text: '触发错误',
    projectId: f.projectId,
    leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(m4.id).state === 'unverified');
  assert.equal(f.ledger.currentContext(f.projectId, lead.id), undefined, 'failed remote turn must close broken context');
  assert.ok(unverifiedNotices.includes(m4.id), 'failed remote turn must trigger notify.unverified');
  assert.match(session.status().projects.find((p) => p.lead_id === lead.id)?.error ?? '', /fatal model error/);
  assert.equal(session.status().error, null, 'remote lead error must NOT poison root/global error');
  assert.ok(logs.some((line) => line.includes('fatal model error')), 'remote lead failure must be logged');

  // --- Scenario 4: Remote quota exhaustion on internal message requeues & immediately fails over to healthy gemini ---
  mode = 'quota_failover';
  launchExec = 'codex';
  const m5 = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'run:ready-quota-failover',
    actor: 'runner',
    text: '任务已结算，转为 待验收（额度故障转移测试）',
    projectId: f.projectId,
    leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(m5.id).state === 'processed');
  const lastCall = calls.at(-1)!;
  assert.equal(lastCall.executor, 'gemini', 'quota-exhausted codex must immediately fail over to healthy gemini');
  assert.equal(session.status().projects.find((p) => p.lead_id === lead.id)?.error, null, 'error clears after successful failover');
  await session.stop();
});

test('GET /api/projects/:id/leads: fallback_host lead is NOT marked offline when host machine disconnects, while queue lead IS', async (t) => {
  const f = fixture(t);
  f.ledger.joinMachine({
    id: 'remote-box',
    host: 'remote-box.local',
    nodeId: '0123456789abcdef0123456789abcdef',
    platform: 'linux x64',
    tokenHash: 'tok-remote-box',
    source: null,
    ephemeral: false,
  }, USER);
  const fallbackLead = f.ledger.createLead(f.projectId, {
    name: '自动回退分管',
    charter: '托管机离线时自动切回云端 Host',
    placement_mode: 'machine',
    placement_machines: ['remote-box'],
    offline_policy: 'fallback_host',
  }, USER);
  const queueLead = f.ledger.createLead(f.projectId, {
    name: '离线排队分管',
    charter: '托管机离线时排队等待',
    placement_mode: 'machine',
    placement_machines: ['remote-box'],
    offline_policy: 'queue',
  }, USER);

  const app = await consoleApp(t, { f });
  const res = await app.send('GET', `/api/projects/${f.projectId}/leads`);
  assert.equal(res.status, 200);
  const body = await res.json() as {
    leads: { id: string; offline_reason: string | null }[];
    root: { error: string | null };
  };
  const fb = body.leads.find((l) => l.id === fallbackLead.id)!;
  const qu = body.leads.find((l) => l.id === queueLead.id)!;
  assert.equal(fb.offline_reason, null, 'fallback_host lead must not be stamped offline when candidate machine disconnects');
  assert.match(qu.offline_reason ?? '', /离线/, 'queue lead should still report offline reason');
  assert.equal(body.root.error, null, 'root payload must explicitly include nullable error field');
});
