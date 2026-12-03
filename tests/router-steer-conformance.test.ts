// Shared router mid-turn steer capability conformance suite & architecture-gate regression tests.
// Automatically traverses every adapter in `ADAPTERS`:
//   - Supported adapters (`routerSteer.supported === true`) must pass the full bridge steer protocol
//     contract (pre-turn rejection, single steer, consecutive multi-steer, startup-buffered steer,
//     rejection fallback without losing turns/messages, steer + interrupt race, and single `result`).
//   - Unsupported adapters (`routerSteer.supported === false`) must declare a non-empty protocol
//     reason and return `unsupported` cleanly across orchestration layers.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, routerSteerCapability, supportsRouterSteer } from '../adapters/all.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { checkSteerExecutorHardcoding } from '../scripts/check-architecture.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import { createTools } from '../service/tools.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { fixture, ROUTER_TUNED, USER } from './helpers.ts';

const CODEX_BRIDGE = fileURLToPath(new URL('../service/router-codex.ts', import.meta.url));
const GEMINI_BRIDGE = fileURLToPath(new URL('../service/router-gemini.ts', import.meta.url));

type BridgeScenario =
  | 'single'
  | 'multi_queued'
  | 'startup_buffered'
  | 'reject_steer'
  | 'interrupt_with_queued'
  | 'interrupt_after_steer';

interface BridgeSession {
  child: ChildProcessWithoutNullStreams;
  events: Record<string, any>[];
  waitFor(pred: (ev: Record<string, any>) => boolean, timeoutMs?: number): Promise<Record<string, any>>;
  send(msg: Record<string, unknown>): void;
  getStderr(): string;
}

function attachBridge(child: ChildProcessWithoutNullStreams): BridgeSession {
  const events: Record<string, any>[] = [];
  const waiters: Array<() => void> = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      events.push(JSON.parse(line) as Record<string, any>);
      for (const fn of waiters.splice(0)) fn();
    } catch { /* ignore non-JSON */ }
  });
  const waitFor = async (pred: (ev: Record<string, any>) => boolean, timeoutMs = 5000): Promise<Record<string, any>> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) {
        throw new Error(`timeout waiting for bridge event; events=${JSON.stringify(events)} stderr=${stderr}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 40);
        waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  };
  return {
    child,
    events,
    waitFor,
    send: (msg) => { child.stdin.write(`${JSON.stringify(msg)}\n`); },
    getStderr: () => stderr,
  };
}

function writeFakeCodexAppServer(dir: string): string {
  const script = join(dir, 'fake-codex-conformance.cjs');
  writeFileSync(script, `
const rl = require('node:readline').createInterface({ input: process.stdin });
const mode = process.env.CONFORMANCE_MODE || 'single';
let activeTurn = null;
let startedInput = '';
const steered = [];
let turnFinished = false;
let finishTimer = null;

const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');

function completeTurn(status, text) {
  if (!activeTurn || turnFinished) return;
  turnFinished = true;
  if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
  const tid = activeTurn;
  if (status === 'completed') {
    write({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: tid, delta: text } });
    write({ method: 'item/completed', params: { threadId: 'thr-1', turnId: tid, item: { type: 'agentMessage', text } } });
    write({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr-1',
        turnId: tid,
        tokenUsage: {
          total: { inputTokens: 120, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 45 },
          last: { inputTokens: 120, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 45 },
        },
      },
    });
  }
  write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status } } });
  activeTurn = null;
}

rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'initialize') {
    const delay = mode === 'startup_buffered' ? 80 : 0;
    setTimeout(() => write({ id: m.id, result: {} }), delay);
    return;
  }
  if (m.method === 'thread/start') {
    write({ id: m.id, result: { thread: { id: 'thr-1' }, model: 'codex-test' } });
    return;
  }
  if (m.method === 'turn/start') {
    startedInput = m.params?.input?.[0]?.text || '';
    const startDelay = mode === 'startup_buffered' || mode === 'interrupt_with_queued' ? 120 : 0;
    setTimeout(() => {
      activeTurn = 'turn-1';
      turnFinished = false;
      write({ id: m.id, result: { turn: { id: activeTurn } } });
      if (mode === 'reject_steer') {
        finishTimer = setTimeout(() => completeTurn('completed', 'BASE:' + startedInput), 200);
      }
    }, startDelay);
    return;
  }
  if (m.method === 'turn/interrupt') {
    write({ id: m.id, result: {} });
    setTimeout(() => completeTurn('interrupted', ''), 20);
    return;
  }
  if (m.method === 'turn/steer') {
    if (mode === 'reject_steer') {
      write({ id: m.id, error: { code: -32000, message: 'steer rejected by server' } });
      return;
    }
    if (m.params.expectedTurnId !== activeTurn) {
      write({ id: m.id, error: { code: -32000, message: 'turn mismatch' } });
      return;
    }
    steered.push(m.params.input[0].text);
    const ackDelay = mode === 'multi_queued' ? 40 : 10;
    setTimeout(() => {
      write({ id: m.id, result: { turnId: activeTurn } });
      if (mode === 'single' || mode === 'startup_buffered') {
        completeTurn('completed', startedInput + '|STEER:' + steered.join('+'));
      } else if (mode === 'multi_queued' && steered.length >= 2) {
        completeTurn('completed', startedInput + '|STEER:' + steered.join('+'));
      }
    }, ackDelay);
    return;
  }
  write({ id: m.id, result: {} });
});
`);
  return script;
}

function writeFakeGeminiAcpServer(dir: string): string {
  const script = join(dir, 'fake-gemini-conformance.mjs');
  writeFileSync(script, `
import { createInterface } from 'node:readline';
const mode = process.env.CONFORMANCE_MODE || 'single';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activePromptId = null;
let startedInput = '';
const steered = [];
let cancelled = false;
let finishTimer = null;

function emitChunk(text) {
  write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'gem-conf-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
}

function completeActive(stopReason, withUsage = true) {
  if (activePromptId === null) return;
  const pid = activePromptId;
  activePromptId = null;
  if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
  if (stopReason === 'end_turn') {
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'gem-conf-1', update: { sessionUpdate: 'usage_update', used: 120 } },
    });
  }
  write({
    jsonrpc: '2.0',
    id: pid,
    result: {
      stopReason,
      ...(withUsage ? { usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 20, cachedWriteTokens: 0 } } : {}),
    },
  });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    const delay = mode === 'startup_buffered' ? 80 : 0;
    setTimeout(() => {
      write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    }, delay);
    return;
  }
  if (m.method === 'session/new' || m.method === 'session/load') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId || 'gem-conf-1' } });
    return;
  }
  if (m.method === 'session/cancel') {
    cancelled = true;
    setTimeout(() => completeActive('cancelled', true), 25);
    return;
  }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    if (activePromptId === null) {
      startedInput = text;
      activePromptId = m.id;
      emitChunk(startedInput);
      if (mode === 'reject_steer') {
        finishTimer = setTimeout(() => {
          emitChunk('|BASE_OK');
          completeActive('end_turn', true);
        }, 200);
      }
      return;
    }
    // Concurrent session/prompt -> steer!
    if (mode === 'reject_steer') {
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'steer rejected by server' } });
      return;
    }
    if (mode === 'interrupt_with_queued') {
      // Delay superseding ack long enough for a second steer to queue in pendingSteers and interrupt to hit.
      const prevId = activePromptId;
      activePromptId = m.id;
      setTimeout(() => {
        if (cancelled) {
          write({ jsonrpc: '2.0', id: prevId, result: { stopReason: 'cancelled' } });
          completeActive('cancelled', true);
        }
      }, 150);
      return;
    }
    const prevId = activePromptId;
    activePromptId = m.id;
    steered.push(text);
    const ackDelay = mode === 'multi_queued' ? 45 : 10;
    setTimeout(() => {
      // Lease.Superseded: older prompt resolves with stopReason: 'end_turn' and NO usage.
      write({ jsonrpc: '2.0', id: prevId, result: { stopReason: 'end_turn' } });
      if (cancelled) return;
      if (mode === 'single' || mode === 'startup_buffered') {
        emitChunk('|STEER:' + steered.join('+'));
        completeActive('end_turn', true);
      } else if (mode === 'multi_queued' && steered.length >= 2) {
        emitChunk('|STEER:' + steered.join('+'));
        completeActive('end_turn', true);
      }
    }, ackDelay);
  }
});
`);
  return script;
}

function launchConformanceBridge(
  executor: string,
  dir: string,
  mode: BridgeScenario,
): BridgeSession {
  const cfgPath = join(dir, `cfg-${executor}-${mode}.json`);
  const fakeScript = executor === 'codex' ? writeFakeCodexAppServer(dir) : writeFakeGeminiAcpServer(dir);
  const bridgePath = executor === 'codex' ? CODEX_BRIDGE : GEMINI_BRIDGE;
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, fakeScript],
    prompt: 'conformance-system-prompt',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));
  const child = spawn(process.execPath, [bridgePath, '--marker', `conf-${executor}-${mode}`, '--config', cfgPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CONFORMANCE_MODE: mode },
  });
  return attachBridge(child);
}

const CONFORMANCE_EXECUTORS = new Set(['codex', 'gemini']);

test('ADAPTERS declares explicit strong-typed routerSteer capability for all 4 executors without silent omissions', () => {
  const ids = Object.keys(ADAPTERS).sort();
  assert.deepEqual(ids, ['claude', 'codex', 'dsh', 'gemini']);

  for (const [id, adapter] of Object.entries(ADAPTERS)) {
    assert.ok(adapter.routerSteer && typeof adapter.routerSteer === 'object', `${id} must declare routerSteer`);
    assert.equal(typeof adapter.routerSteer.supported, 'boolean', `${id}.routerSteer.supported must be boolean`);
    assert.deepEqual(routerSteerCapability(id), adapter.routerSteer);
    assert.equal(supportsRouterSteer(id), adapter.routerSteer.supported);

    if (adapter.routerSteer.supported) {
      assert.equal(adapter.canRoute, true, `${id} declares routerSteer.supported=true so canRoute must be true`);
      assert.ok(adapter.routerSteer.protocol.trim().length > 0, `${id} must declare non-empty protocol`);
      assert.ok(
        CONFORMANCE_EXECUTORS.has(id),
        `${id} declares routerSteer.supported=true; add it to the shared steer conformance harness`,
      );
    } else {
      assert.ok(
        adapter.routerSteer.reason.trim().length >= 10,
        `${id} declares routerSteer.supported=false and must provide an explicit protocol reason`,
      );
    }
  }

  // Unknown / missing executor resolves safely to unsupported with explicit reason.
  const emptyCap = routerSteerCapability(undefined);
  assert.equal(emptyCap.supported, false);
  assert.ok(emptyCap.reason.trim().length > 0);
  const unknownCap = routerSteerCapability('unknown-cli');
  assert.equal(unknownCap.supported, false);
  assert.ok(unknownCap.reason.trim().length > 0);
  assert.equal(supportsRouterSteer(undefined), false);
  assert.equal(supportsRouterSteer('unknown-cli'), false);
});

for (const [executor, adapter] of Object.entries(ADAPTERS)) {
  if (!adapter.routerSteer.supported) continue;

  test(`[steer conformance: ${executor}] single steer, pre-turn/empty rejection, accurate usage, and single result`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `tycho-steer-conf-${executor}-1-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const b = launchConformanceBridge(executor, dir, 'single');
    t.after(() => { try { b.child.kill(); } catch { /* ignore */ } });

    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');

    // Pre-turn steer must fail cleanly without emitting result.
    b.send({ type: 'control_request', request_id: 'pre-1', request: { subtype: 'steer', text: 'too early' } });
    const preResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'pre-1');
    assert.equal(preResp.response.subtype, 'error');

    // Start turn.
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'TASK1' }] } });
    await sleep(40);

    // Empty steer mid-turn must fail cleanly.
    b.send({ type: 'control_request', request_id: 'empty-1', request: { subtype: 'steer', text: '' } });
    const emptyResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'empty-1');
    assert.equal(emptyResp.response.subtype, 'error');

    // Valid mid-turn steer.
    b.send({ type: 'control_request', request_id: 'steer-1', request: { subtype: 'steer', text: 'ADD1' } });
    const ack = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'steer-1');
    assert.equal(ack.response.subtype, 'success');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    const results = b.events.filter((e) => e.type === 'result');
    assert.equal(results.length, 1, 'must emit exactly one result');
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'TASK1|STEER:ADD1');
    assert.deepEqual(res.usage, {
      input_tokens: 100,
      output_tokens: 45,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 0,
    });
  });

  test(`[steer conformance: ${executor}] consecutive rapid multi-steer queues safely and emits exactly one result`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `tycho-steer-conf-${executor}-multi-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const b = launchConformanceBridge(executor, dir, 'multi_queued');
    t.after(() => { try { b.child.kill(); } catch { /* ignore */ } });

    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'BASE' }] } });
    await sleep(30);

    // Send two steers back-to-back before the first ack returns.
    b.send({ type: 'control_request', request_id: 'm1', request: { subtype: 'steer', text: 'S1' } });
    b.send({ type: 'control_request', request_id: 'm2', request: { subtype: 'steer', text: 'S2' } });

    const ack1 = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'm1');
    const ack2 = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'm2');
    assert.equal(ack1.response.subtype, 'success');
    assert.equal(ack2.response.subtype, 'success');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'BASE|STEER:S1+S2');
    assert.deepEqual(res.usage, {
      input_tokens: 100,
      output_tokens: 45,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 0,
    });
  });

  test(`[steer conformance: ${executor}] startup-buffered steer is flushed after init/start and settles once`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `tycho-steer-conf-${executor}-boot-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const b = launchConformanceBridge(executor, dir, 'startup_buffered');
    t.after(() => { try { b.child.kill(); } catch { /* ignore */ } });

    // Write both user turn and steer immediately before `system:init` arrives.
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'BOOT' }] } });
    b.send({ type: 'control_request', request_id: 'boot-s1', request: { subtype: 'steer', text: 'EARLY_STEER' } });

    const ack = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'boot-s1');
    assert.equal(ack.response.subtype, 'success');
    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'BOOT|STEER:EARLY_STEER');
  });

  test(`[steer conformance: ${executor}] steer rejection returns error without aborting active turn`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `tycho-steer-conf-${executor}-rej-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const b = launchConformanceBridge(executor, dir, 'reject_steer');
    t.after(() => { try { b.child.kill(); } catch { /* ignore */ } });

    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'PRIMARY' }] } });
    await sleep(40);
    b.send({ type: 'control_request', request_id: 'rej-1', request: { subtype: 'steer', text: 'EXTRA' } });

    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'rej-1');
    assert.equal(resp.response.subtype, 'error');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.match(res.result, /PRIMARY/);
  });

  test(`[steer conformance: ${executor}] interrupt cancels queued/unconfirmed steers cleanly and emits one error result`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `tycho-steer-conf-${executor}-intq-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const b = launchConformanceBridge(executor, dir, 'interrupt_with_queued');
    t.after(() => { try { b.child.kill(); } catch { /* ignore */ } });

    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'SLOW' }] } });
    await sleep(20);
    b.send({ type: 'control_request', request_id: 'q1', request: { subtype: 'steer', text: 'Q1' } });
    b.send({ type: 'control_request', request_id: 'q2', request: { subtype: 'steer', text: 'Q2' } });
    b.send({ type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } });
    b.send({ type: 'control_request', request_id: 'post-int', request: { subtype: 'steer', text: 'LATE' } });

    const q1 = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'q1');
    const q2 = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'q2');
    const intResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'int-1');
    const lateResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'post-int');
    assert.equal(q1.response.subtype, 'error');
    assert.equal(q2.response.subtype, 'error');
    assert.equal(intResp.response.subtype, 'success');
    assert.equal(lateResp.response.subtype, 'error');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, true);
  });

  test(`[steer conformance: ${executor}] interrupt after confirmed steer emits one error result`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `tycho-steer-conf-${executor}-inta-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const b = launchConformanceBridge(executor, dir, 'interrupt_after_steer');
    t.after(() => { try { b.child.kill(); } catch { /* ignore */ } });

    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'RUN' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 'ok-s', request: { subtype: 'steer', text: 'STEERED_WORK' } });
    const ack = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'ok-s');
    assert.equal(ack.response.subtype, 'success');

    b.send({ type: 'control_request', request_id: 'int-after', request: { subtype: 'interrupt' } });
    const intResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'int-after');
    assert.equal(intResp.response.subtype, 'success');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, true);
  });
}

test('router-gemini handles natural completion vs steer race, reverse-order ACK, unsupported error, and init failure safely', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gem-steer-edge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const edgeMock = join(dir, 'edge-acp.mjs');
  writeFileSync(edgeMock, `
import { createInterface } from 'node:readline';
const mode = process.env.EDGE_MODE;
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let p1 = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    if (mode === 'init_fail') {
      setTimeout(() => write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'auth required' } }), 40);
      return;
    }
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    return;
  }
  if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-edge' } });
    return;
  }
  if (m.method === 'session/prompt') {
    if (p1 === null) {
      p1 = m.id;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-edge', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PART1' } } } });
      return;
    }
    if (mode === 'natural_then_steer_ok') {
      // p1 finishes naturally WITH usage just before steer runs and emits its own update + usage.
      write({ jsonrpc: '2.0', id: p1, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 10, cachedReadTokens: 10, cachedWriteTokens: 0 } } });
      setTimeout(() => {
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-edge', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '+PART2' } } } });
        write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 5 } } });
      }, 20);
      return;
    }
    if (mode === 'natural_then_steer_unsupported') {
      // p1 finishes naturally WITH usage, while steer is rejected as already-in-flight / unsupported.
      write({ jsonrpc: '2.0', id: p1, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 10, cachedReadTokens: 10, cachedWriteTokens: 0 } } });
      setTimeout(() => {
        write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'a prompt is already in flight for this session' } });
      }, 15);
      return;
    }
    if (mode === 'reverse_ack') {
      // Alternate ordering: steer prompt resolves first as ACK, original p1 finishes the turn later.
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-edge', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '+REV' } } } });
        write({ jsonrpc: '2.0', id: p1, result: { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 15, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      }, 25);
      return;
    }
  }
});
`);

  const cfgPath = join(dir, 'edge-cfg.json');
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, edgeMock],
    prompt: 'edge',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));

  const spawnEdge = (edgeMode: string) => {
    const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', `edge-${edgeMode}`, '--config', cfgPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, EDGE_MODE: edgeMode },
    });
    t.after(() => { try { child.kill(); } catch { /* ignore */ } });
    return attachBridge(child);
  };

  // Subcase A: natural completion + steer runs -> usage summed, single result, steer ACKed.
  {
    const b = spawnEdge('natural_then_steer_ok');
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(25);
    b.send({ type: 'control_request', request_id: 'nat-ok', request: { subtype: 'steer', text: 'second' } });
    const ack = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'nat-ok');
    assert.equal(ack.response.subtype, 'success');
    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(50);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'PART1+PART2');
    assert.deepEqual(res.usage, {
      input_tokens: 100,
      output_tokens: 30,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 5,
    });
  }

  // Subcase B: natural completion + steer rejected unsupported -> error: 'unsupported', p1 result preserved.
  {
    const b = spawnEdge('natural_then_steer_unsupported');
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(25);
    b.send({ type: 'control_request', request_id: 'nat-err', request: { subtype: 'steer', text: 'second' } });
    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'nat-err');
    assert.equal(resp.response.subtype, 'error');
    assert.equal(resp.response.error, 'unsupported');
    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(50);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'PART1');
    assert.deepEqual(res.usage, {
      input_tokens: 50,
      output_tokens: 10,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 0,
    });
  }

  // Subcase C: reverse-order ACK -> steer ACKed, single result emitted only when p1 completes.
  {
    const b = spawnEdge('reverse_ack');
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(25);
    b.send({ type: 'control_request', request_id: 'rev-1', request: { subtype: 'steer', text: 'second' } });
    const ack = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'rev-1');
    assert.equal(ack.response.subtype, 'success');
    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(50);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'PART1+REV');
  }

  // Subcase D: init failure rejects pre-init buffered steer cleanly before exit.
  {
    const b = spawnEdge('init_fail');
    b.send({ type: 'control_request', request_id: 'init-s', request: { subtype: 'steer', text: 'queued' } });
    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'init-s');
    assert.equal(resp.response.subtype, 'error');
  }
});

test('local session-host eagerly steers active Gemini turn via ADAPTERS capability and falls back cleanly on steer rejection', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });
  const f = fixture(t);
  const pid = f.projectId;
  const mockAgy = join(f.dir, 'host-mock-agy.mjs');
  writeFileSync(mockAgy, `
import { createInterface } from 'node:readline';
const rejectOnSecondTurn = process.env.REJECT_STEER === '1';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
let turnCount = 0;
let parts = [];
let timer = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-host-1' } }); return; }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    if (activeId === null) {
      turnCount += 1;
      activeId = m.id;
      parts = [text];
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-host-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'T' + turnCount + ':START' } } } });
      timer = setTimeout(() => {
        const id = activeId;
        activeId = null;
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-host-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|COUNT=' + parts.length } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      }, 260);
      return;
    }
    if (rejectOnSecondTurn) {
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'busy' } });
      return;
    }
    const prev = activeId;
    activeId = m.id;
    parts.push(text);
    write({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const id = activeId;
      activeId = null;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-host-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|STEERED=' + parts.length } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 30, cachedReadTokens: 10, cachedWriteTokens: 0 } } });
    }, 80);
  }
});
`);

  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: [process.execPath, mockAgy], executor: 'gemini' }),
    toolNames: ['list_tasks'],
    pollMs: 25,
    turnTimeoutMs: () => 30_000,
  });
  hostStop = () => host.stop();
  await host.start(1);

  const m1 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'gem-m1',
    actor: USER.actor,
    text: '第一条任务',
    projectId: pid,
  })!;
  host.kick(m1.id);

  // Wait until turn 1 is actively running.
  const startDeadline = Date.now() + 5000;
  while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < startDeadline) await sleep(20);
  assert.equal(f.ledger.getMessage(m1.id).state, 'processing');

  // Send second message while Gemini turn 1 is active -> must be steered mid-turn!
  const m2 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'gem-m2',
    actor: USER.actor,
    text: '第二条实时插入消息',
    projectId: pid,
  })!;
  host.kick(m2.id);

  const steerDeadline = Date.now() + 5000;
  while (f.ledger.getMessage(m2.id).state !== 'processing' && Date.now() < steerDeadline) await sleep(15);
  assert.equal(f.ledger.getMessage(m2.id).state, 'processing');

  // Once m2 is steered into processing, tools.call must NOT report a false [收件箱排队] backlog.
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => {}, abandon: async () => {} } as any,
    logins: createLogins({ ledger: f.ledger, accounts: { get: f.ledger.getAccount, list: f.ledger.listAccounts }, executors: ADAPTERS }),
    machines: createMachines({ ledger: f.ledger }),
    accept: {} as any,
  });
  const toolRes = await tools.call('list_tasks', {}, { actor: 'router', messageId: m1.id, messageIds: [m1.id, m2.id] }, { projectId: pid, leadId: null });
  assert.equal(toolRes.content.length, 1);

  // Both messages settle cleanly as processed when the single Gemini turn completes.
  const doneDeadline = Date.now() + 5000;
  while (
    (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
    && Date.now() < doneDeadline
  ) {
    await sleep(20);
  }
  assert.equal(f.ledger.getMessage(m1.id).state, 'processed');
  assert.equal(f.ledger.getMessage(m2.id).state, 'processed');

  const replies = f.ledger.listMessages({ limit: 20, projectId: pid }).filter((row) => row.direction === 'out');
  assert.ok(replies.some((row) => /STEERED=2/.test(row.text)), `expected steered Gemini reply: ${JSON.stringify(replies.map((r) => r.text))}`);
});

test('local session-host keeps queued message safe and runs it next turn when Gemini steer is rejected', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });
  const f = fixture(t);
  const pid = f.projectId;
  const mockAgy = join(f.dir, 'host-mock-agy-reject.mjs');
  writeFileSync(mockAgy, `
import { createInterface } from 'node:readline';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
let turnCount = 0;
let rejectedSteers = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-rej-1' } }); return; }
  if (m.method === 'session/prompt') {
    if (activeId !== null) {
      rejectedSteers += 1;
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'a prompt is already in flight' } });
      return;
    }
    turnCount += 1;
    const myTurn = turnCount;
    activeId = m.id;
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    const delay = text.includes('FIRST_MSG') ? 260 : 30;
    setTimeout(() => {
      activeId = null;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-rej-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN' + myTurn + ':REJ=' + rejectedSteers + ':' + text.slice(-16) } } } });
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    }, delay);
  }
});
`);

  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: [process.execPath, mockAgy], executor: 'gemini' }),
    toolNames: ['list_tasks'],
    pollMs: 25,
    turnTimeoutMs: () => 30_000,
  });
  hostStop = () => host.stop();
  await host.start(1);

  const m1 = f.ledger.receiveMessage({ channel: 'console', externalId: 'rej-m1', actor: USER.actor, text: 'FIRST_MSG', projectId: pid })!;
  host.kick(m1.id);
  const sDeadline = Date.now() + 5000;
  while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < sDeadline) await sleep(15);

  const m2 = f.ledger.receiveMessage({ channel: 'console', externalId: 'rej-m2', actor: USER.actor, text: 'SECOND_MSG', projectId: pid })!;
  host.kick(m2.id);

  // Even though steer is rejected (`unsupported`), m2 must NOT be dropped and must settle in the next turn.
  const doneDeadline = Date.now() + 6000;
  while (
    (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
    && Date.now() < doneDeadline
  ) {
    await sleep(20);
  }
  assert.equal(f.ledger.getMessage(m1.id).state, 'processed');
  assert.equal(f.ledger.getMessage(m2.id).state, 'processed');
  const replies = f.ledger.listMessages({ limit: 20, projectId: pid }).filter((row) => row.direction === 'out');
  assert.ok(replies.some((r) => /REJ=1:.*FIRST_MSG/.test(r.text)), `expected rejected-steer FIRST_MSG reply: ${JSON.stringify(replies.map((r) => r.text))}`);
  assert.ok(replies.some((r) => /REJ=1:.*SECOND_MSG/.test(r.text)), `expected follow-up SECOND_MSG reply: ${JSON.stringify(replies.map((r) => r.text))}`);
});

test('node/lead-turn steers a live Gemini bridge turn via ADAPTERS capability (non-customRunner path)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-lead-gem-steer-'));
  t.after(async () => {
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); return; } catch { await sleep(100); }
    }
  });

  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, 'fake-agy.mjs');
  writeFileSync(scriptPath, `
import { createInterface } from 'node:readline';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
let chunks = '';
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-node-1' } }); return; }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    if (activeId === null) {
      activeId = m.id;
      chunks = 'INIT';
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-node-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunks } } } });
      return;
    }
    const prev = activeId;
    activeId = m.id;
    write({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-node-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|NODE_STEER:' + text } } } });
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 12, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    activeId = null;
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
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-agy.mjs" %*',
        '',
      ].join('\r\n'),
    );
  } else {
    writeFileSync(join(binDir, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  }

  const nodeDir = join(process.execPath, '..');
  const nextPath = `${binDir}${process.platform === 'win32' ? ';' : ':'}${nodeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? process.env.Path ?? ''}`;
  const mgr = createLeadTurnManager({
    dataDir: join(dir, 'node-data'),
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({
      ...process.env,
      PATH: nextPath,
      ...(process.platform === 'win32' ? { Path: nextPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}),
    }),
  });
  t.after(async () => { await mgr.stopAll(); });

  const started = await mgr.start({
    id: 'cmd-gem-steer',
    kind: 'lead_turn_start',
    turn_id: 'turn-gem-steer-1',
    project_id: 'proj-1',
    lead_id: 'lead-1',
    executor: 'gemini',
    local_access: 'readonly',
    system_prompt: 'sys',
    input_text: 'start work',
    marker: 'marker-gem-steer',
    tools_names: ['list_tasks'],
    timeout_ms: 30_000,
  }, { tools_token: 'tok-1' });
  assert.equal(started.started, true);

  // Wait until bridge initializes and initial chunk arrives.
  const initDeadline = Date.now() + 5000;
  while (mgr.status('turn-gem-steer-1').draft !== 'INIT' && Date.now() < initDeadline) await sleep(20);
  assert.equal(mgr.status('turn-gem-steer-1').draft, 'INIT');

  const steered = await mgr.steer('turn-gem-steer-1', 'APPEND_NOW');
  assert.equal(steered.steered, true);

  const endDeadline = Date.now() + 5000;
  while (mgr.status('turn-gem-steer-1').state === 'running' && Date.now() < endDeadline) await sleep(20);
  const finalStatus = mgr.status('turn-gem-steer-1');
  assert.equal(finalStatus.state, 'completed');
  assert.equal(finalStatus.final_text, 'INIT|NODE_STEER:APPEND_NOW');
});

test('node lead-turn and remote-lead-turns honor ADAPTERS.routerSteer for unsupported executors without hardcoding', async (t) => {
  const f = fixture(t);
  const pid = f.projectId;
  const machine = f.ledger.getMachine('h1')!;
  const lead = f.ledger.createLead(pid, {
    name: '协议验证分管',
    charter: '测试',
    placement_mode: 'machine',
    placement_machines: [machine.uid],
  }, USER);

  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  let steerCommandCount = 0;

  const leadTurns = createLeadTurnManager({
    dataDir: f.dir,
    origin: 'http://127.0.0.1:8799',
    lookupEnv: async () => process.env,
    customRunner: async () => {
      startedResolve();
      await turnGate;
      return { ok: true, final_text: 'claude-done' };
    },
  });

  const leadTurnAuth = createLeadTurnAuth();
  const fakeNodes = {
    connected: (id: string) => id === machine.id,
    supportsLeadTurns: (id: string) => id === machine.id,
    send: async (_machineId: string, command: any) => {
      if (command.kind === 'lead_turn_start') {
        const cred = remote.credentialForTurn(command.turn_id, machine.id)!;
        return leadTurns.start(command, cred);
      }
      if (command.kind === 'lead_turn_status') return leadTurns.status(command.turn_id);
      if (command.kind === 'lead_turn_stop') return leadTurns.stop(command.turn_id);
      if (command.kind === 'lead_turn_steer') {
        steerCommandCount += 1;
        return leadTurns.steer(command.turn_id, command.text);
      }
      throw new Error(`unexpected command: ${command.kind}`);
    },
  } as any;

  const remote = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes: fakeNodes,
    leadTurnAuth,
    toolNamesFor: () => ['list_tasks'],
    pollIntervalMs: 30,
  });

  const msg = f.ledger.routeToLead(pid, lead.id, '任务一', {}, { actor: 'router' });
  const msgRow = f.ledger.getMessage(msg.message_id);
  const seg = f.ledger.ensureSegment(pid, lead.id);
  const ctx = f.ledger.openContext({
    segmentId: seg.id,
    projectId: pid,
    leadId: lead.id,
    marker: 'm-claude-1',
    loginId: null,
    loginName: 'h1/claude',
    launch: {},
    knowledge: [],
  });

  const turnPromise = remote.runner.runTurn({
    projectId: pid,
    leadId: lead.id,
    machineId: machine.id,
    machineUid: machine.uid,
    localAccess: 'readonly',
    context: ctx,
    message: msgRow,
    attached: [],
    prompt: 'sys',
    material: null,
    knowledgeCatalog: '',
    inputText: 'hello',
    spec: { claude: ['claude'], executor: 'claude' },
    turnTimeoutMs: 30_000,
    onDraft: () => {},
  });

  await started;
  // Remote runner short-circuits unsupported executor via ADAPTERS without sending a node RPC.
  const remoteRes = await remote.steerTurn(pid, lead.id, 'follow up', ['msg-2']);
  assert.equal(remoteRes.steered, false);
  assert.equal(remoteRes.reason, 'unsupported');
  assert.equal(steerCommandCount, 0);

  // Node manager itself also returns `unsupported` when called directly on a non-steerable executor.
  const turnId = f.ledger.findLead(lead.id) ? (await leadTurns.steer('missing-id', 'x')).turn_id : '';
  assert.equal(turnId, 'missing-id');
  // Test direct steer against active Claude turn on leadTurns by finding the started turn via direct call.
  const direct = await leadTurns.start({
    id: 'cmd-direct-claude',
    kind: 'lead_turn_start',
    turn_id: 'turn-direct-claude',
    project_id: pid,
    lead_id: lead.id,
    executor: 'claude',
    local_access: 'readonly',
    system_prompt: 'sys',
    input_text: 'hi',
    marker: 'm-direct-claude',
    tools_names: ['list_tasks'],
    timeout_ms: 30_000,
  }, { tools_token: 'tok' });
  assert.equal(direct.started, true);
  const directSteer = await leadTurns.steer('turn-direct-claude', 'should not steer');
  assert.equal(directSteer.steered, false);
  assert.equal(directSteer.reason, 'unsupported');

  releaseTurn();
  const outcome = await turnPromise;
  assert.equal(outcome.ok, true);
  await leadTurns.stopAll();
});

test('check:arch static gate catches hardcoded executor names in steer paths and allows capability-driven checks', () => {
  const badSingleLine = [
    'async function steer(turnId: string, text: string) {',
    "  if (turn.executor !== 'codex') return { steered: false, reason: 'unsupported' };",
    '}',
  ];
  assert.equal(checkSteerExecutorHardcoding('node/lead-turn.ts', badSingleLine).length, 1);

  const badMultiLine = [
    'async function trySteerActiveTurn(d: Driver) {',
    '  const ok = Boolean(',
    '    d.proc',
    "    && d.proc.launch.executor === 'codex',",
    '  );',
    '}',
  ];
  assert.equal(checkSteerExecutorHardcoding('service/session-host.ts', badMultiLine).length, 1);

  const badHelperName = [
    'function steerLocalCodex(proc: Proc, text: string) {',
    '  return Promise.resolve({ steered: false });',
    '}',
  ];
  assert.equal(checkSteerExecutorHardcoding('service/session-host.ts', badHelperName).length, 1);

  const badInlineLine = [
    "const canSteer = executor === 'gemini' || executor === 'codex';",
  ];
  assert.equal(checkSteerExecutorHardcoding('service/remote-lead-turns.ts', badInlineLine).length, 1);

  const cleanCode = [
    'async function trySteerActiveTurn(d: Driver) {',
    '  const localExecutor = d.proc ? routerExecutorOf(d.proc.launch.executor) : undefined;',
    '  const isLocalSteerable = Boolean(d.proc && supportsRouterSteer(localExecutor));',
    '  const cap = routerSteerCapability(localExecutor);',
    "  if (!cap.supported) return { steered: false, reason: 'unsupported' };",
    '}',
  ];
  assert.equal(checkSteerExecutorHardcoding('service/session-host.ts', cleanCode).length, 0);
});
