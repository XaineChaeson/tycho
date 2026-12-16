// Guards Remote Domain Lead parity with Host Router, Codex/Gemini single-call context_tokens
// accounting, a machine-hosted turn's use reaching the usage page exactly once, durable managedHome across multi-turn resume, quota-aware fallback executor
// selection, scoped HTTP recovery, live machine availability, remote quota failover / requeue / poison-context recovery, and the one turn body a
// Local Lead and a Remote Lead are both handed (project files by id plus the owner's `/` and `@`
// references, images only where the bytes are).
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createRemoteLeadTurns, pickRemoteFallbackExecutor } from '../service/remote-lead-turns.ts';
import {
  REQUIRED_ISOLATION_SWITCHES,
  parseExecutionRequestSnapshot,
  parseIsolationCapabilities,
  parseNodeTrustRecord,
} from '../service/execution-isolation.ts';
import type { NodeCommand, NodeLeadTurnStart } from '../shared/node-protocol.ts';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { createSessionHost, type RemoteLeadTurnRunner, type RouterLaunch } from '../service/session-host.ts';
import type { ComposerReference } from '../shared/composer-references.ts';
import { routerMaterial, routerRecoveryScope } from '../service/router-material.ts';
import { createNodes } from '../service/nodes.ts';
import { bannerNotes, type RouterState } from '../shared/labels.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, fixture, NODES_TUNED, ROUTER_TUNED, USER, type Fixture } from './helpers.ts';

const GEMINI_BRIDGE = fileURLToPath(new URL('../service/router-gemini.ts', import.meta.url));

async function waitUntil(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error('等待条件超时');
}

// The message a Local Lead and a Remote Lead are both handed by the tests below: the same `/` and
// `@` references and the same project files, so the two bodies can be compared identifier by
// identifier. Kept beside the assertions, so a change to one is a change to what the other expects.
const PARITY_MESSAGE_TEXT = '请按引用处理附件';
const PARITY_REFS: ComposerReference[] = [
  { kind: 'skill', id: 'cref-skill-1', ref_id: 'cref-skill-1', slug: 'parity-skill', title: '灰度发布技能', detail: '按顺序发布', origin: 'ledger', revision: 3, machine_id: null },
  { kind: 'knowledge', id: 'cref-knowledge-1', revision: 7, title: '发布纪律', detail: '先灰度', scope: 'project', loading: 'resident' },
  { kind: 'wiki', vault_id: 'cref-vault-1', vault: '运维库', page_id: 'cref-page-1', path: 'notes/cref-runbook.md', title: '运行手册', detail: '演练步骤', loading: 'resident', commit: 'abc1234', indexed_commit: 'abc1234' },
  { kind: 'task', id: 'cref-task-1', title: '迁移任务', state: 'queued', detail: '迁到 v2' },
  { kind: 'machine', id: 'cref-machine-1', name: 'parity-box', pool_id: null, ephemeral: false, detail: '离线' },
  { kind: 'pool', id: 'cref-pool-1', name: '训练池', detail: 'A100' },
];
// Minimal valid 1x1 PNG bytes, the same ones tests/router-multimodal.test.ts uses.
const PARITY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

// One owner message's payload: a text doc (with a summary) and a raster image, the image being the
// one thing a Remote Lead cannot be given as bytes. Seeded on disk, because the host has to be able
// to read the image for a Local Lead to attach it.
function seedParityAttachments(f: Fixture): { docId: string; pngId: string } {
  const docId = 'file_parity_doc';
  const doc = writeProjectFileBytes(f.dir, f.projectId, docId, Buffer.from('# 对照说明\nhello', 'utf8'));
  f.ledger.createProjectFile({
    id: docId, projectId: f.projectId, name: 'parity.md', mime: 'text/markdown',
    size: doc.size, sha256: doc.sha256, kind: 'doc', origin: 'owner', summary: '对照说明',
  });
  const pngId = 'file_parity_png';
  const png = writeProjectFileBytes(f.dir, f.projectId, pngId, PARITY_PNG);
  f.ledger.createProjectFile({
    id: pngId, projectId: f.projectId, name: 'parity.png', mime: 'image/png',
    size: png.size, sha256: png.sha256, kind: 'upload', origin: 'owner',
  });
  return { docId, pngId };
}

function assertParityAttachmentSection(text: string): void {
  assert.match(text, /\[项目附件\]/);
  assert.match(text, /- parity\.md \(id=file_parity_doc, mime=text\/markdown, size=\d+ bytes, summary=对照说明\)/);
  assert.match(text, /- parity\.png \(id=file_parity_png, mime=image\/png, size=\d+ bytes\)/);
  assert.match(text, /文本类文件可用 read_project_file 读取，或通过 create_task 的 file_ids 传给执行者。/);
  assert.ok(text.indexOf(PARITY_MESSAGE_TEXT) < text.indexOf('[项目附件]'), '消息正文必须在 [项目附件] 段之前');
  assert.ok(text.indexOf('[项目附件]') < text.indexOf('[主人引用]'), '[项目附件] 段必须在 [主人引用] 段之前');
  assert.equal(text.indexOf('[项目附件]', text.indexOf('[项目附件]') + 1), -1, '[项目附件] 段只能出现一次');
}

function assertParityReferenceSection(text: string): void {
  assert.match(text, /\[主人引用\]/);
  assert.equal(text.indexOf('[主人引用]', text.indexOf('[主人引用]') + 1), -1, '[主人引用] 段只能出现一次');
  // The exact identifiers the tools take: the point of the section is that the Lead never has to
  // search for what the owner already named.
  for (const id of ['parity-skill', 'cref-knowledge-1', 'cref-vault-1', 'cref-task-1', 'cref-machine-1', 'cref-pool-1']) {
    assert.ok(text.includes(id), `[主人引用] 段缺少标识 ${id}`);
  }
  for (const name of ['灰度发布技能', '发布纪律', 'notes/cref-runbook.md', '迁移任务', 'parity-box', '训练池']) {
    assert.ok(text.includes(name), `[主人引用] 段缺少名称 ${name}`);
  }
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
    result = { thread: { id: 'thr-usage-1' }, approvalPolicy: 'never', sandbox: m.params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }, model: 'test' };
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
    send({ method: 'item/completed', params: { threadId: 'thr-usage-1', turnId: tid, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'reply-' + turnCount } } });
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
    result = { thread: { id: 'thr-persist' }, approvalPolicy: 'never', sandbox: m.params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }, model: 'test' };
  }
  if (m.method === 'thread/resume') {
    if (!markerFile || !fs.existsSync(markerFile)) {
      send({ id: m.id, error: { code: -32000, message: 'managedHome was wiped between turns!' } });
      return;
    }
    result = { thread: { id: 'thr-persist' }, approvalPolicy: 'never', sandbox: m.params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }, model: 'test' };
  }
  if (m.method === 'mcpServerStatus/list') {
    result = { data: [{ name: 'tycho', runtimeStatus: 'connected', tools: { list_tasks: {} }, toolsError: null }], nextCursor: null };
  }
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 't1' } } });
    send({ method: 'turn/started', params: { threadId: 'thr-persist', turn: { id: 't1' } } });
    send({ method: 'item/completed', params: { threadId: 'thr-persist', turnId: 't1', item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'ok-' + m.params.input[0].text } } });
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

test('SessionHost remote lead parity: tooLong rotation, resumeRefused retry once, poison-context close + scope-local error, and quota failover on an owner chat message', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: '线上数据服务与任务',
    charter: '负责集群线上数据任务',
    placement_mode: 'machine',
    placement_machines: ['dp-box'],
  }, USER);

  for (let i = 0; i < 10; i++) {
    const row = f.ledger.receiveMessage({ projectId: f.projectId, leadId: lead.id, channel: 'console', actor: 'console',
      externalId: 'prior-' + i, text: i === 1 ? '同意这五项，先不派单' : '前问' + i });
    f.ledger.takeNextTurn(f.projectId, undefined, lead.id);
    f.ledger.writeOutbound({ channel: 'console', replyTo: row.id, final: true, text: i === 0 ? '甲乙丙丁戊五项建议' : '前答' + i });
    f.ledger.finishMessage(row.id, 'processed');
  }

  let mode: 'ok' | 'resume_refused_once' | 'poison_fail' | 'quota_failover' = 'ok';
  let launchExec: 'codex' | 'gemini' = 'codex';
  const calls: { contextId: string; sessionRef: string | null; executor: string; input: string; material: string | undefined }[] = [];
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
        material: args.material?.text,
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
        return { ok: false, replied: false, error: '429 usage limit reached', errorKind: 'quota', toolActivity: false, initSeen: true, resumed: false, toolsAdmitted: 0 };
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
    quotaTarget: () => launchExec === 'gemini' ? { account_id: 'ml-gemini', problem: null } : undefined,
    remoteLeadTurn: remoteRunner,
    toolNames: [],
    material: (projectId, leadId, turn, hide) => routerMaterial(f.ledger, projectId, 64 * 1024, {
      leadId, ...routerRecoveryScope(f.ledger, turn, hide),
    }),
    turnTimeoutMs: () => 15_000,
    initTimeoutMs: () => 15_000,
    interruptGraceMs: () => 5_000,
    pollMs: 60_000,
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
  assert.doesNotMatch(calls[0]!.material!, /任务已结算，转为 待验收/);
  assert.match(calls[0]!.material!, /甲乙丙丁戊五项建议/);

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
  assert.equal(calls.at(-2)?.material, undefined);
  assert.match(calls.at(-1)!.material!, /下一轮应自动轮换上下文.*done-codex-2/);
  assert.doesNotMatch(calls.at(-1)!.material!, /测试续接被拒自动重建/);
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
  const app = await consoleApp(t, { f, session });
  const status = await (await app.get('/api/state')).json() as { router: RouterState };
  const scoped = status.router.projects!.find((p) => p.lead_id === lead.id)!;
  assert.equal(scoped.error, null);
  assert.equal(scoped.remote_notice?.kind, 'failed');
  assert.match(scoped.remote_notice.message, /fatal model error/);
  assert.equal(status.router.error, null);
  const apiStatus = await app.get('/api/status');
  assert.equal(apiStatus.status, 200);
  assert.deepEqual((await apiStatus.json() as { router: RouterState }).router, status.router);
  assert.deepEqual(bannerNotes({ router: status.router, dispatch: { degraded: false, recovering: false, paused: false } }), []);
  assert.equal(session.status().error, null, 'remote lead error must NOT poison root/global error');
  assert.ok(logs.some((line) => line.includes('fatal model error')), 'remote lead failure must be logged');

  // --- Scenario 4: Remote quota exhaustion on the owner’s chat message requeues & immediately fails over to healthy gemini ---
  mode = 'quota_failover';
  launchExec = 'codex';
  const m5 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'run:ready-quota-failover',
    actor: 'console',
    text: '任务已结算，转为 待验收（额度故障转移测试）',
    projectId: f.projectId,
    leadId: lead.id,
  });
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  const untouched = f.ledger.receiveMessage({
    projectId: other, channel: 'console', actor: 'console', externalId: 'not-retried', text: '等自己的唤醒',
  });
  assert.equal((await app.post(`/api/projects/${other}/leads/${lead.id}/retry`)).status, 404);
  assert.equal((await app.post(`/api/projects/${f.projectId}/leads/${lead.id}/retry`)).status, 200);
  await waitUntil(() => f.ledger.getMessage(m5.id).state === 'processed');
  assert.equal(f.ledger.getMessage(untouched.id).state, 'received', 'retry must only kick its own scope');
  assert.equal(f.ledger.getMessage(m4.id).state, 'unverified', 'a scoped retry must not replay an uncertain turn');
  assert.equal(session.status().projects.find((p) => p.lead_id === lead.id)?.remote_notice, null);
  const lastCall = calls.at(-1)!;
  assert.match(lastCall.material!, /甲乙丙丁戊五项建议/);
  assert.match(lastCall.material!, /同意这五项，先不派单/);
  assert.doesNotMatch(lastCall.input, /甲乙丙丁戊|同意这五项/);
  assert.equal(lastCall.executor, 'gemini', 'quota-exhausted codex must immediately fail over to healthy gemini');
  assert.equal(session.status().projects.find((p) => p.lead_id === lead.id)?.error, null, 'error clears after successful failover');
  await session.stop();
});

test('SessionHost remote lead: a refused request closes the poisoned session and is replayed once, never past a tool', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: '远程分管自愈',
    charter: '核对上游拒绝请求后的会话自愈',
    placement_mode: 'machine',
    placement_machines: ['dp-box'],
  }, USER);

  let mode: 'ok' | 'rejected_once' | 'rejected_with_tool' = 'ok';
  let attempt = 0;
  const seen: { contextId: string; sessionRef: string | null }[] = [];
  const spoken: { id: string; reason?: string }[] = [];

  const remoteRunner: RemoteLeadTurnRunner = {
    shouldHandle: () => ({ mode: 'machine', machineId: 'dp-box', machineUid: 'uid-dp', localAccess: 'readonly' }),
    resolveLaunch: async (): Promise<RouterLaunch> => ({ claude: ['gemini'], executor: 'gemini', account: 'ml-gemini', accountName: 'dp-box/gemini' }),
    runTurn: async (args) => {
      attempt += 1;
      seen.push({ contextId: args.context.id, sessionRef: args.context.session_ref ?? null });
      // The provider's own refusal, as the machine's executor reports it (`error_kind`). The
      // target machine's own reading of its executor's result line is what the Host decides on.
      if (mode === 'rejected_once' && attempt === 1) {
        return { ok: false, replied: false, error: 'Gemini request rejected', errorKind: 'request_rejected', initSeen: true, resumed: Boolean(args.context.session_ref), toolsAdmitted: 0 };
      }
      if (mode === 'rejected_with_tool') {
        return { ok: false, replied: false, error: 'Gemini request rejected', errorKind: 'request_rejected', initSeen: true, resumed: Boolean(args.context.session_ref), toolsAdmitted: 1 };
      }
      return {
        ok: true,
        replied: true,
        sessionRef: `sess-${attempt}`,
        finalText: `done-${attempt}`,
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
    pollMs: 20,
    contextTokens: () => 200_000,
    notify: {
      finalReply: () => {},
      unverified: (msg, opts) => { spoken.push({ id: msg.id, ...(opts?.reason ? { reason: opts.reason } : {}) }); },
    },
    log: () => {},
  });
  await session.start(1);

  // --- The provider refuses the request with nothing admitted: the session is destroyed and the
  // message is asked exactly once more, in a session that carries no `session_ref` ---
  mode = 'rejected_once';
  const first = f.ledger.receiveMessage({
    channel: 'console', externalId: 'remote-rejected-1', actor: 'console', text: '上游拒绝了这一条', projectId: f.projectId, leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(first.id).state === 'processed');
  assert.equal(attempt, 2, '被拒绝的一次 + 换新会话重放的一次');
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.sessionRef, null, '重放绝不续接被拒绝的 session_ref');
  assert.notEqual(seen[1]!.contextId, seen[0]!.contextId, '坏上下文作废，重放起的是新上下文');
  assert.equal(f.ledger.getContext(seen[0]!.contextId)!.state, 'closed', '有毒的会话作废，不看它此前是否被确认');

  // --- A tool call was already admitted: the poisoned session still goes, and the turn is settled
  // for the owner instead — a replayed call would run that operation a second time ---
  mode = 'rejected_with_tool';
  const before = attempt;
  const second = f.ledger.receiveMessage({
    channel: 'console', externalId: 'remote-rejected-2', actor: 'console', text: '上游拒绝但已经调过工具', projectId: f.projectId, leadId: lead.id,
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(second.id).state === 'unverified');
  assert.equal(attempt, before + 1, '有已收单工具调用的回合绝不重放');
  assert.equal(f.ledger.currentContext(f.projectId, lead.id), undefined, '坏上下文照样作废，下一条消息起新会话');
  assert.match(spoken.find((entry) => entry.id === second.id)?.reason ?? '', /已提交过操作，不再自动重放/);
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

  const facts = { node_id: '0123456789abcdef0123456789abcdef', name: 'remote-box', hostname: 'remote-box.local', platform: 'linux x64' };
  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger });
  const offline = '上一次离线';
  const app = await consoleApp(t, { f, nodes, session: {
    status: () => ({
      alive: false, pid: null, turn: null, turns: [], error: null, host_error: null, restarting: false, waiting: null, launched: null,
      projects: [{ project_id: f.projectId, lead_id: queueLead.id, alive: false, pid: null, turn: null,
        context_id: null, error: null, offline_reason: offline, remote_notice: { kind: 'offline', message: offline } }],
    }),
  } });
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
  const ac = new AbortController();
  const poll = nodes.poll('remote-box', { facts, runs: [], capabilities: { lead_turns: true } }, ac.signal);
  try {
    const restored = await (await app.get(`/api/projects/${f.projectId}/leads`)).json() as {
      leads: { id: string; offline_reason: string | null; remote_notice: unknown; pending_messages: number }[];
    };
    const online = restored.leads.find((row) => row.id === queueLead.id)!;
    assert.equal(online.pending_messages, 0);
    assert.equal(online.offline_reason, null, 'an empty queue can leave a stale Driver notice after the machine returns');
    assert.equal(online.remote_notice, null);
  } finally {
    ac.abort();
    await poll;
  }
});

test('a global restart only reports waiting for locally hosted turns', async (t) => {
  const running = { alive: true, context_id: null, error: null, remote_notice: null };
  const app = await consoleApp(t, { session: {
    status: () => ({
      alive: true, pid: 42, turn: 'remote-turn', turns: ['remote-turn', 'local-turn'], error: null,
      host_error: null, restarting: false, waiting: null, launched: null,
      projects: [
        { ...running, project_id: 'remote', lead_id: 'lead', pid: null, turn: 'remote-turn' },
        { ...running, project_id: 'local', lead_id: null, pid: 42, turn: 'local-turn' },
      ],
    }),
  } });
  const response = await app.post('/api/router/restart');
  assert.equal(response.status, 202);
  assert.equal((await response.json() as { waiting_for_turn: string | null }).waiting_for_turn, 'local-turn');
});

test('Remote Lead turn: input_text carries the owner’s [项目附件] and [主人引用] sections, and the audit input does too', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const { docId, pngId } = seedParityAttachments(f);
  const lead = f.ledger.createLead(f.projectId, {
    name: '远程输入对齐分管',
    charter: '核对远程负责人拿到的正文与本地一致',
    placement_mode: 'machine',
    placement_machines: ['dp-box'],
  }, USER);

  const inputs: string[] = [];
  const remoteRunner: RemoteLeadTurnRunner = {
    shouldHandle: () => ({ mode: 'machine', machineId: 'dp-box', machineUid: 'uid-dp', localAccess: 'readonly' }),
    resolveLaunch: async (): Promise<RouterLaunch> => ({ claude: ['claude'], executor: 'claude', account: 'ml-claude', accountName: 'dp-box/claude' }),
    runTurn: async (args) => {
      inputs.push(args.inputText);
      return {
        ok: true,
        replied: true,
        finalText: '已按引用处理',
        sessionRef: 'sess-parity-remote',
        initSeen: true,
        resumed: Boolean(args.context.session_ref),
        toolsAdmitted: 0,
      };
    },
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
    notify: { finalReply: () => {}, unverified: () => {} },
    log: () => {},
  });
  await session.start(1);
  try {
    const received = f.ledger.receiveMessage({
      channel: 'console',
      externalId: 'parity-remote-body',
      actor: 'console',
      text: PARITY_MESSAGE_TEXT,
      projectId: f.projectId,
      leadId: lead.id,
      attachmentIds: [docId, pngId],
      references: PARITY_REFS,
    });
    session.kick();
    await waitUntil(() => f.ledger.getMessage(received.id).state === 'processed');

    assert.equal(inputs.length, 1, '远程分管应当只收到一回合输入');
    const inputText = inputs[0]!;
    assert.equal(typeof inputText, 'string', '远程负责人的输入只能是文本');
    assert.ok(inputText.startsWith(PARITY_MESSAGE_TEXT), `远程正文应以主人消息开头：${inputText.slice(0, 120)}`);
    assertParityAttachmentSection(inputText);
    assertParityReferenceSection(inputText);
    // Image bytes live on the host, not on the machine running this Lead, so the remote body gets
    // no visual-input judgement at all — but the file is still named, id/mime/size included.
    assert.equal(/parity\.png[^\n]*未直接附带视觉输入|parity\.png[^\n]*磁盘文件/.test(inputText), false, '远程正文不应对图片做视觉输入判定');
    assert.match(inputText, /- parity\.png \(id=file_parity_png, mime=image\/png, size=\d+ bytes\)\n/, '远程的附件行以说明结尾，不带视觉输入附注');

    // The exchange record is the service's account of what a Lead was handed: it carries the same
    // two sections, so an audit of a remote turn shows what the machine's process was told.
    const exchanges = f.peek<{ input: string }>(
      'SELECT input FROM router_exchange WHERE message_id = ? AND phase = ?',
      received.id,
      'request',
    );
    assert.equal(exchanges.length, 1, '远程回合应当有一条 request 审计');
    assert.ok(exchanges[0]!.input.includes(inputText), '审计输入必须包含送给节点的正文');
    assertParityAttachmentSection(exchanges[0]!.input);
    assertParityReferenceSection(exchanges[0]!.input);
  } finally {
    await session.stop();
  }
});

test('a machine-hosted turn\'s use is written once, under the turn\'s project, login and executor, and the usage page sees it', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: '用量记账分管',
    charter: '核对托管回合的用量入账',
    placement_mode: 'machine',
    placement_machines: ['dp-box'],
  }, USER);

  const usage = [{ inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 5 }];
  let settles = 0;
  const remoteRunner: RemoteLeadTurnRunner = {
    shouldHandle: () => ({ mode: 'machine', machineId: 'dp-box', machineUid: 'uid-dp', localAccess: 'readonly' }),
    resolveLaunch: async (): Promise<RouterLaunch> => ({ claude: ['claude'], executor: 'gemini', account: 'ml-gemini', accountName: 'dp-box/gemini' }),
    runTurn: async () => {
      settles += 1;
      // The same machine turn, reported again: a settlement replayed or a status read again
      // after a reconnect. It is one turn, and its use may be written once.
      return {
        ok: true,
        replied: true,
        finalText: `done-${settles}`,
        turnId: 'node-turn-usage-1',
        usage,
        initSeen: true,
        resumed: false,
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
    notify: { finalReply: () => {}, unverified: () => {} },
    log: () => {},
  });
  await session.start(1);
  try {
    for (const nth of [1, 2]) {
      const received = f.ledger.receiveMessage({
        channel: 'console',
        externalId: `usage-remote-${nth}`,
        actor: 'console',
        text: `第 ${nth} 条`,
        projectId: f.projectId,
        leadId: lead.id,
      });
      session.kick();
      await waitUntil(() => f.ledger.getMessage(received.id).state === 'processed');
    }
    assert.equal(settles, 2, '两条消息各有一个托管回合');
    const report = f.ledger.usageReport({ from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z', tzOffsetMinutes: 0 });
    const router = report.usage.filter((row) => row.source === 'router');
    assert.equal(router.length, 1, '同一个 turn_id 只入账一次');
    assert.deepEqual(
      [router[0]!.input, router[0]!.output, router[0]!.cache_read, router[0]!.cache_write],
      [120, 30, 40, 5],
    );
    assert.equal(router[0]!.project_id, f.projectId);
    assert.equal(router[0]!.login_id, 'ml-gemini');
    assert.equal(router[0]!.executor, 'gemini');
    assert.equal(report.units.filter((cell) => cell.source === 'router').reduce((sum, cell) => sum + cell.units, 0), 1);
  } finally {
    await session.stop();
  }
});

test('Local Lead turn: the same message keeps both sections and still builds the image block', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const { docId, pngId } = seedParityAttachments(f);
  const lead = f.ledger.createLead(f.projectId, {
    name: '本地输入对齐分管',
    charter: '本地负责人的正文回归保护',
  }, USER);

  const captureFile = join(f.dir, 'parity-local-users.ndjson');
  const mockCli = join(f.dir, 'mock-parity-lead.mjs');
  writeFileSync(
    mockCli,
    `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const capture = process.env.CAPTURE_FILE;
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let initSent = false;
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  if (!initSent) {
    initSent = true;
    emit({ type: 'system', subtype: 'init', session_id: 'sess-parity-local', tools: ['Read', 'mcp__tycho__list_project_files'] });
  }
  appendFileSync(capture, JSON.stringify(msg) + '\\n');
  emit({ type: 'result', subtype: 'success', is_error: false, result: '收到' });
});
`,
  );

  const prevCapture = process.env.CAPTURE_FILE;
  process.env.CAPTURE_FILE = captureFile;
  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: [process.execPath, mockCli], tier: claudeTier('sonnet') }),
    toolNames: ['list_project_files'],
    log: () => {},
    pollMs: 20,
    turnTimeoutMs: () => 15_000,
  });
  try {
    await host.start(1);
    const received = f.ledger.receiveMessage({
      channel: 'console',
      externalId: 'parity-local-body',
      actor: 'console',
      text: PARITY_MESSAGE_TEXT,
      projectId: f.projectId,
      leadId: lead.id,
      attachmentIds: [docId, pngId],
      references: PARITY_REFS,
    });
    host.kick();
    await waitUntil(() => f.ledger.getMessage(received.id).state === 'processed', 15_000);
  } finally {
    try {
      await host.stop();
    } finally {
      if (prevCapture === undefined) delete process.env.CAPTURE_FILE;
      else process.env.CAPTURE_FILE = prevCapture;
    }
  }

  const captured = readFileSync(captureFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
    message: { content: Array<Record<string, unknown>> };
  });
  // The first user message is the recovery material; the last one is the request turn.
  const blocks = captured.at(-1)!.message.content;
  assert.equal(blocks[0]!.type, 'text');
  const text = blocks[0]!.text as string;
  assertParityAttachmentSection(text);
  assertParityReferenceSection(text);
  const images = blocks.filter((block) => block.type === 'image');
  assert.deepEqual(images, [{
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: PARITY_PNG.toString('base64') },
  }], '本地负责人仍应拿到图片视觉输入');
});

test('Remote Lead isolation routing: external host_typed_query_only strips repo cwd, suspend_unisolated/denied send zero commands, and isolated_native_readonly strips host credentials', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const repoDir = join(f.dir, 'remote-repo');
  const isoRoot = join(f.dir, 'remote-iso').replace(/\\/g, '/').replace(/\/+$/, '');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(isoRoot, { recursive: true });

  const machine = f.ledger.joinMachine({
    id: 'remote-iso-box',
    host: 'remote-iso.local',
    nodeId: 'node-remote-iso',
    tokenHash: 'hash-remote-iso',
    platform: 'linux',
    source: null,
    ephemeral: false,
  }, USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'folder', machine_uid: machine.uid, path: repoDir }], USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: '隔离分管',
    charter: '测试远程分管执行隔离分流',
    placement_mode: 'machine',
    placement_machines: [machine.id],
  }, USER);

  const sentStarts: NodeLeadTurnStart[] = [];
  const NOW_MS = Date.parse('2026-12-07T12:00:00.000Z');
  const passingIso = parseIsolationCapabilities({
    nodeId: machine.nodeId,
    supported: true,
    mechanisms: ['linux_namespace'],
    modelTransportEndpoint: 'https://model-transport.example.test/v1',
    isolatedTempDir: isoRoot,
    filteredReadonlyMounts: true,
    emptyHome: true,
    envAllowlist: true,
    isolatedNetwork: true,
    inheritToChildren: true,
    separateModelTransport: true,
    noSharedNativeSession: true,
    noPlugins: true,
    noHostCredentials: true,
    startupProbe: {
      bootId: 'boot-r1',
      probedAt: '2026-12-07T11:58:00.000Z',
      passed: true,
      mechanism: 'linux_namespace',
      checks: Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((k) => [k, true])),
    },
  });

  let currentReportedIso: ReturnType<typeof parseIsolationCapabilities> | null = null;
  let capturedCredentialOnIso: unknown = 'unset';
  let remoteTurnsRef!: ReturnType<typeof createRemoteLeadTurns>;
  const fakeNodes = {
    connected: (id: string) => id === machine.id,
    supportsLeadTurns: (id: string) => id === machine.id,
    reportedExecutors: () => null,
    reportedIsolation: (id: string) => (id === machine.id ? currentReportedIso : null),
    send: async (_machineId: string, command: NodeCommand) => {
      if (command.kind === 'lead_turn_start') {
        sentStarts.push(command);
        if (command.execution_decision === 'isolated_native_readonly') {
          capturedCredentialOnIso = remoteTurnsRef.credentialForTurn(command.turn_id, machine.id);
        }
        return { turn_id: command.turn_id, started: true, pid: 101 };
      }
      if (command.kind === 'lead_turn_status') {
        return { turn_id: command.turn_id, state: 'completed', final_text: 'ok', init_seen: true };
      }
      return { ok: true };
    },
  } as unknown as ReturnType<typeof createNodes>;

  const leadTurnAuth = createLeadTurnAuth();
  let adapterSupported = false;
  remoteTurnsRef = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes: fakeNodes,
    leadTurnAuth,
    toolNamesFor: () => ['list_tasks'],
    now: () => NOW_MS,
    pollIntervalMs: 50,
    adapterIsolationFor: () => (adapterSupported
      ? { supported: true, mechanisms: ['linux_namespace'], requirements: REQUIRED_ISOLATION_SWITCHES, notes: ['test fixture'] }
      : { supported: false, reason: 'unmeasured', requirements: REQUIRED_ISOLATION_SWITCHES }),
    log: () => {},
  });

  const segment = f.ledger.ensureSegment(f.projectId, lead.id);
  const ctx = f.ledger.openContext({
    projectId: f.projectId,
    segmentId: segment.id,
    marker: 'm-remote-iso',
    leadId: lead.id,
    hostMachineUid: machine.uid,
    loginId: null,
    loginName: 'remote-iso-box/claude',
    launch: { executor: 'claude' },
    knowledge: [],
  });
  f.ledger.setContextRef(ctx.id, 'existing-native-session-id');
  const openCtx = f.ledger.getContext(ctx.id)!;
  const receivedMsg = f.ledger.receiveMessage({
    channel: 'trigger',
    externalId: 'ext-remote-1',
    actor: 'inbound:src1',
    text: '外部查状态',
    projectId: f.projectId,
    leadId: lead.id,
  });
  const msg = f.ledger.getMessage(receivedMsg.id);

  const baseArgs = {
    projectId: f.projectId,
    leadId: lead.id,
    machineId: machine.id,
    machineUid: machine.uid,
    localAccess: 'readonly' as const,
    context: openCtx,
    message: msg,
    attached: [],
    prompt: 'sys',
    material: null,
    knowledgeCatalog: '',
    inputText: '外部查状态',
    spec: { claude: ['claude'], executor: 'claude' as const, token: 'sk-host-secret' },
    turnTimeoutMs: 10_000,
    onDraft: () => {},
  };

  // 1. External host_typed_query_only -> sends lead_turn_start with execution_decision='host_typed_query_only' and cwd omitted!
  const resTyped = await remoteTurnsRef.runner.runTurn({
    ...baseArgs,
    executionRequest: parseExecutionRequestSnapshot({
      origin: 'external',
      sessionOrigin: null,
      requestedCapabilities: ['read_query'],
      nativeReadonlyTools: false,
      hasTypedQueryFallback: true,
    }),
  });
  assert.equal(resTyped.ok, true);
  assert.equal(sentStarts.length, 1);
  assert.equal(sentStarts[0]!.execution_decision, 'host_typed_query_only');
  assert.equal(sentStarts[0]!.cwd, undefined, 'host_typed_query_only must strip project repo cwd');

  // 2. External write -> denied, ZERO lead_turn_start sent.
  const resDenied = await remoteTurnsRef.runner.runTurn({
    ...baseArgs,
    executionRequest: parseExecutionRequestSnapshot({
      origin: 'external',
      sessionOrigin: null,
      requestedCapabilities: ['filesystem_write'],
      nativeReadonlyTools: false,
      hasTypedQueryFallback: true,
    }),
  });
  assert.equal(resDenied.ok, false);
  assert.equal(resDenied.executionDenied, true);
  assert.equal(sentStarts.length, 1, 'denied external write must send zero node commands');

  // 3. External nativeReadonlyTools: true without fallback when untrusted/unsupported -> suspended, ZERO commands sent.
  const workPath = repoDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const isoReq = parseExecutionRequestSnapshot({
    origin: 'external',
    sessionOrigin: null,
    requestedCapabilities: ['read_query', 'filesystem_read'],
    nativeReadonlyTools: true,
    hasTypedQueryFallback: false,
    launchRequest: {
      workdir: workPath,
      mounts: [{ hostPath: workPath, sandboxPath: workPath }],
      command: 'node',
      args: ['-v'],
      env: { PATH: '/usr/bin' },
    },
  });
  currentReportedIso = passingIso;
  const resSuspended = await remoteTurnsRef.runner.runTurn({ ...baseArgs, executionRequest: isoReq });
  assert.equal(resSuspended.ok, false);
  assert.equal(resSuspended.executionSuspended, true);
  assert.equal(sentStarts.length, 1, 'untrusted node must suspend without sending lead_turn_start');

  // 4. Grant Host trust + supported adapter -> sends isolated_native_readonly + isolated_launch, omits cwd & session_ref, strips host credential!
  f.ledger.setMachineIsolationTrust(machine.id, parseNodeTrustRecord({
    nodeId: machine.nodeId,
    trustedForExternalIsolation: true,
    allowedMechanisms: ['linux_namespace'],
    expectedBootId: 'boot-r1',
    maxProbeAgeMs: 600_000,
  }), USER);
  adapterSupported = true;
  const unsupported = await remoteTurnsRef.runner.runTurn({ ...baseArgs, executionRequest: isoReq,
    spec:{...baseArgs.spec,modelSelection:{model:'fixture-model'}} });
  assert.equal(unsupported.executionSuspended,true);
  assert.equal(sentStarts.length,1);
  const resIsolated = await remoteTurnsRef.runner.runTurn({ ...baseArgs, executionRequest: isoReq });
  assert.equal(resIsolated.ok, true);
  assert.equal(sentStarts.length, 2);
  const isoCmd = sentStarts[1]!;
  assert.equal(isoCmd.execution_decision, 'isolated_native_readonly');
  assert.ok(isoCmd.isolated_launch !== undefined);
  assert.equal(isoCmd.cwd, undefined);
  assert.equal(isoCmd.session_ref, undefined, 'noSharedNativeSession: isolated turn must not send session_ref');
  assert.deepEqual(
    (capturedCredentialOnIso as { credential_value?: unknown; tools_token?: string }).credential_value,
    undefined,
    'noHostCredentials: isolated turn credential answer must strip host account token',
  );
  assert.ok(typeof (capturedCredentialOnIso as { tools_token?: string }).tools_token === 'string');
});
