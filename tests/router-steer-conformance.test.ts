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
import { ADAPTERS, routerSteerCapability, supportsRouterSteer } from '../adapters/access.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { checkOrchestrationExecutorBranches, checkSteerExecutorHardcoding } from '../scripts/check-architecture.ts';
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
    write({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: tid, itemId: 'answer', delta: text } });
    write({ method: 'item/completed', params: { threadId: 'thr-1', turnId: tid, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text } } });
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
    write({ id: m.id, result: { thread: { id: 'thr-1' }, sandbox: { type: 'readOnly', networkAccess: false }, model: 'codex-test' } });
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
      write({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' },
          agentCapabilities: { loadSession: true },
        },
      });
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
      // Lease.Superseded: older prompt resolves with stopReason: 'end_turn' and NO usage,
      // then the steered prompt begins execution (signalled by thought/content progress).
      write({ jsonrpc: '2.0', id: prevId, result: { stopReason: 'end_turn' } });
      if (cancelled) return;
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'gem-conf-1',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'executing steer' } },
        },
      });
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

const CONFORMANCE_HARNESSES: Record<string, { writeMock: (dir: string) => string; bridgePath: string }> = {
  codex: { writeMock: writeFakeCodexAppServer, bridgePath: CODEX_BRIDGE },
  gemini: { writeMock: writeFakeGeminiAcpServer, bridgePath: GEMINI_BRIDGE },
};

function launchConformanceBridge(
  executor: string,
  dir: string,
  mode: BridgeScenario,
): BridgeSession {
  const harness = CONFORMANCE_HARNESSES[executor];
  if (!harness) {
    throw new Error(`No conformance bridge harness registered for supported executor "${executor}"`);
  }
  const cfgPath = join(dir, `cfg-${executor}-${mode}.json`);
  const fakeScript = harness.writeMock(dir);
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, fakeScript],
    prompt: 'conformance-system-prompt',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));
  const child = spawn(process.execPath, [harness.bridgePath, '--marker', `conf-${executor}-${mode}`, '--config', cfgPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CONFORMANCE_MODE: mode },
  });
  return attachBridge(child);
}

test('ADAPTERS declares explicit strong-typed routerSteer capability for all 4 executors and enforces minVersion', () => {
  const ids = Object.keys(ADAPTERS).sort();
  assert.deepEqual(ids, ['claude', 'codex', 'dsh', 'gemini']);

  for (const [id, adapter] of Object.entries(ADAPTERS)) {
    assert.ok(adapter.routerSteer && typeof adapter.routerSteer === 'object', `${id} must declare routerSteer`);
    assert.equal(typeof adapter.routerSteer.supported, 'boolean', `${id}.routerSteer.supported must be boolean`);

    if (adapter.routerSteer.supported) {
      assert.equal(adapter.canRoute, true, `${id} declares routerSteer.supported=true so canRoute must be true`);
      assert.ok(adapter.routerSteer.protocol.trim().length > 0, `${id} must declare non-empty protocol`);
      assert.ok(
        Object.prototype.hasOwnProperty.call(CONFORMANCE_HARNESSES, id),
        `${id} declares routerSteer.supported=true; add it to CONFORMANCE_HARNESSES`,
      );
      if (adapter.routerSteer.minVersion) {
        // Without a known version or below minVersion, capability must safely resolve to unsupported.
        const unknownVer = routerSteerCapability(id);
        assert.equal(unknownVer.supported, false, `${id} requires minVersion ${adapter.routerSteer.minVersion} so unknown version must be unsupported`);
        assert.ok(unknownVer.reason.trim().length > 0);
        assert.equal(supportsRouterSteer(id), false);
        assert.equal(supportsRouterSteer(id, null), false);

        const tooOld = routerSteerCapability(id, '1.4.11');
        assert.equal(tooOld.supported, false);
        assert.ok(tooOld.reason.includes(adapter.routerSteer.minVersion));
        assert.equal(supportsRouterSteer(id, '1.4.11'), false);

        const atMin = routerSteerCapability(id, adapter.routerSteer.minVersion);
        assert.deepEqual(atMin, adapter.routerSteer);
        assert.equal(supportsRouterSteer(id, adapter.routerSteer.minVersion), true);

        const newer = routerSteerCapability(id, '1.5.22');
        assert.deepEqual(newer, adapter.routerSteer);
        assert.equal(supportsRouterSteer(id, '1.5.22'), true);
      } else {
        assert.deepEqual(routerSteerCapability(id), adapter.routerSteer);
        assert.equal(supportsRouterSteer(id), true);
      }
    } else {
      assert.ok(
        adapter.routerSteer.reason.trim().length >= 10,
        `${id} declares routerSteer.supported=false and must provide an explicit protocol reason`,
      );
      assert.deepEqual(routerSteerCapability(id), adapter.routerSteer);
      assert.deepEqual(routerSteerCapability(id, '99.0.0'), adapter.routerSteer);
      assert.equal(supportsRouterSteer(id), false);
      assert.equal(supportsRouterSteer(id, '99.0.0'), false);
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
    // Codex counts the cached input inside its own input; Gemini/ACP counts it beside.
    assert.deepEqual(res.usage, {
      input_tokens: executor === 'codex' ? 100 : 120,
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
    // Codex counts the cached input inside its own input; Gemini/ACP counts it beside.
    assert.deepEqual(res.usage, {
      input_tokens: executor === 'codex' ? 100 : 120,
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
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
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
      input_tokens: 140,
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
      input_tokens: 60,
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
  if (m.method === 'initialize') { write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } }); return; }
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
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-host-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'processing steered input' } } } });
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
  if (m.method === 'initialize') { write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } }); return; }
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
  if (m.method === 'initialize') { write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } }); return; }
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

test('all unsupported adapters report unsupported with explicit reason across capability entrypoint and remote/node orchestration', async (t) => {
  const unsupportedEntries = Object.entries(ADAPTERS).filter(([, adapter]) => !adapter.routerSteer.supported);
  assert.ok(unsupportedEntries.length >= 2, 'expected claude and dsh among unsupported adapters');
  for (const [id, adapter] of unsupportedEntries) {
    const capNoVer = routerSteerCapability(id);
    const capHighVer = routerSteerCapability(id, '99.0.0');
    assert.equal(capNoVer.supported, false, `${id} must be unsupported`);
    assert.equal(capHighVer.supported, false, `${id} must remain unsupported at any version`);
    assert.ok(capNoVer.reason.trim().length >= 10, `${id} must provide an explicit protocol reason`);
    assert.equal(supportsRouterSteer(id), false);
    assert.equal(supportsRouterSteer(id, '99.0.0'), false);
    if (!adapter.canRoute) {
      assert.equal(Boolean(adapter.canRoute), false);
    }
  }

  const routableUnsupported = unsupportedEntries.filter(([, adapter]) => adapter.canRoute);
  assert.ok(routableUnsupported.length >= 1, 'expected at least one routable unsupported adapter (claude)');

  for (const [execId] of routableUnsupported) {
    const f = fixture(t);
    const pid = f.projectId;
    const machine = f.ledger.getMachine('h1')!;
    const lead = f.ledger.createLead(pid, {
      name: `协议验证分管-${execId}`,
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
        return { ok: true, final_text: `${execId}-done` };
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
          return leadTurns.steer(command.turn_id, command.text, command.request_id);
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
      marker: `m-${execId}-1`,
      loginId: null,
      loginName: `h1/${execId}`,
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
      spec: { claude: [execId], executor: execId as 'claude' | 'codex' | 'gemini' },
      turnTimeoutMs: 30_000,
      onDraft: () => {},
    });

    await started;
    const remoteRes = await remote.steerTurn(pid, lead.id, 'follow up', ['msg-2']);
    assert.equal(remoteRes.steered, false);
    assert.equal(remoteRes.outcome, 'rejected');
    assert.equal(remoteRes.reason, 'unsupported');
    assert.equal(steerCommandCount, 0);

    const direct = await leadTurns.start({
      id: `cmd-direct-${execId}`,
      kind: 'lead_turn_start',
      turn_id: `turn-direct-${execId}`,
      project_id: pid,
      lead_id: lead.id,
      executor: execId as 'claude' | 'codex' | 'gemini',
      local_access: 'readonly',
      system_prompt: 'sys',
      input_text: 'hi',
      marker: `m-direct-${execId}`,
      tools_names: ['list_tasks'],
      timeout_ms: 30_000,
    }, { tools_token: 'tok' });
    assert.equal(direct.started, true);
    const directSteer = await leadTurns.steer(`turn-direct-${execId}`, 'should not steer');
    assert.equal(directSteer.steered, false);
    assert.equal(directSteer.outcome, 'rejected');
    assert.equal(directSteer.reason, 'unsupported');

    releaseTurn();
    const outcome = await turnPromise;
    assert.equal(outcome.ok, true);
    await leadTurns.stopAll();
  }
});

test('check:arch static gate catches hardcoded executor names and switch/set/map bypasses in core orchestration', () => {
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

  // Natural bypasses that avoid the word `steer`: switch/case helper, Set/array, and lookup maps.
  const badSwitchBypass = [
    'function acceptsLiveInput(executor: string): boolean {',
    '  switch (executor) {',
    "    case 'codex': return true;",
    "    case 'gemini': return true;",
    '    default: return false;',
    '  }',
    '}',
  ];
  assert.equal(checkOrchestrationExecutorBranches('service/session-host.ts', badSwitchBypass).length, 2);

  const badSetBypass = [
    "const LIVE_INPUT = new Set(['codex', 'gemini']);",
    "const ok = ['codex', 'gemini'].includes(executor);",
  ];
  assert.equal(checkOrchestrationExecutorBranches('node/lead-turn.ts', badSetBypass).length, 2);

  const badMapBypass = [
    'const LIVE_CAP = { codex: true, gemini: true, claude: false };',
    'const HANDLERS = { codex: () => true };',
  ];
  assert.equal(checkOrchestrationExecutorBranches('service/remote-lead-turns.ts', badMapBypass).length, 2);

  const cleanCode = [
    'async function trySteerActiveTurn(d: Driver) {',
    '  const localExecutor = d.proc?.launch.executor;',
    '  const isLocalSteerable = Boolean(d.proc && supportsRouterSteer(localExecutor, d.proc.executorVersion));',
    '  const cap = routerSteerCapability(localExecutor, d.proc?.executorVersion);',
    "  if (!cap.supported) return { steered: false, reason: 'unsupported' };",
    '}',
  ];
  assert.equal(checkSteerExecutorHardcoding('service/session-host.ts', cleanCode).length, 0);
  assert.equal(checkOrchestrationExecutorBranches('service/session-host.ts', cleanCode).length, 0);
});

test('P1-2: router-gemini ignores session-level notifications (available_commands_update / session_info_update / usage_update) when confirming steer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gem-p1-2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mock = join(dir, 'p1-2-acp.mjs');
  writeFileSync(mock, `
import { createInterface } from 'node:readline';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let p1 = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
    return;
  }
  if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-p1-2' } });
    return;
  }
  if (m.method === 'session/prompt') {
    if (p1 === null) {
      p1 = m.id;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-p1-2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'VALID_P1_ANSWER' } } } });
      return;
    }
    // 1) p1 finishes naturally WITH usage.
    write({ jsonrpc: '2.0', id: p1, result: { stopReason: 'end_turn', usage: { inputTokens: 70, outputTokens: 15, cachedReadTokens: 10, cachedWriteTokens: 0 } } });
    // 2) Unrelated session-level notifications arrive while p2 is still pending.
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-p1-2', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'help' }] } } });
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-p1-2', update: { sessionUpdate: 'session_info_update', title: 'renamed' } } });
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-p1-2', update: { sessionUpdate: 'usage_update', used: 70 } } });
    // 3) p2 is then explicitly rejected as already-in-flight.
    setTimeout(() => {
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'a prompt is already in flight for this session' } });
    }, 20);
  }
});
`);

  const cfgPath = join(dir, 'cfg.json');
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, mock],
    prompt: 'p1-2',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));
  const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', 'p1-2', '--config', cfgPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch { /* ignore */ } });
  const b = attachBridge(child);

  await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
  b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
  await sleep(30);
  b.send({ type: 'control_request', request_id: 's-notify', request: { subtype: 'steer', text: 'should-reject' } });

  const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's-notify');
  assert.equal(resp.response.subtype, 'error', 'session-level notifications must never confirm steer');
  assert.equal(resp.response.error, 'unsupported');

  const res = await b.waitFor((e) => e.type === 'result');
  await sleep(60);
  assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
  assert.equal(res.is_error, false, 'p1 valid answer must not be turned into an error');
  assert.equal(res.result, 'VALID_P1_ANSWER');
  assert.deepEqual(res.usage, {
    input_tokens: 70,
    output_tokens: 15,
    cache_read_input_tokens: 10,
    cache_creation_input_tokens: 0,
  });
});

test('P1-3: router-gemini preserves newest prompt terminal outcome on out-of-order max_tokens, interrupt (cancelled), and late older end_turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gem-p1-3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mock = join(dir, 'p1-3-acp.mjs');
  writeFileSync(mock, `
import { createInterface } from 'node:readline';
const mode = process.env.OOO_MODE;
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let p1 = null;
let p2 = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
    return;
  }
  if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-p1-3' } });
    return;
  }
  if (m.method === 'session/cancel') {
    if (p2 !== null) {
      // Newer prompt resolves FIRST with cancelled, older prompt resolves SECOND with end_turn.
      write({ jsonrpc: '2.0', id: p2, result: { stopReason: 'cancelled', usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      setTimeout(() => {
        const withUsage = mode === 'cancel_late_end_turn_with_usage';
        write({
          jsonrpc: '2.0',
          id: p1,
          result: {
            stopReason: 'end_turn',
            ...(withUsage ? { usage: { inputTokens: 40, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } : {}),
          },
        });
      }, 25);
    }
    return;
  }
  if (m.method === 'session/prompt') {
    if (p1 === null) {
      p1 = m.id;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-p1-3', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P1_TEXT' } } } });
      return;
    }
    p2 = m.id;
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-p1-3', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '+P2_PARTIAL' } } } });
    if (mode === 'max_tokens_late_end_turn_no_usage' || mode === 'max_tokens_late_end_turn_with_usage') {
      // Newer prompt resolves FIRST with max_tokens, older prompt resolves SECOND with end_turn.
      write({ jsonrpc: '2.0', id: p2, result: { stopReason: 'max_tokens', usage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 10, cachedWriteTokens: 0 } } });
      setTimeout(() => {
        const withUsage = mode === 'max_tokens_late_end_turn_with_usage';
        write({
          jsonrpc: '2.0',
          id: p1,
          result: {
            stopReason: 'end_turn',
            ...(withUsage ? { usage: { inputTokens: 60, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 } } : {}),
          },
        });
      }, 25);
    }
  }
});
`);

  const cfgPath = join(dir, 'cfg.json');
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, mock],
    prompt: 'p1-3',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));

  const spawnCase = (oooMode: string) => {
    const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', `p1-3-${oooMode}`, '--config', cfgPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, OOO_MODE: oooMode },
    });
    t.after(() => { try { child.kill(); } catch { /* ignore */ } });
    return attachBridge(child);
  };

  for (const [mode, expectedUsage] of [
    ['max_tokens_late_end_turn_no_usage', { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 }],
    ['max_tokens_late_end_turn_with_usage', { input_tokens: 160, output_tokens: 60, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 }],
  ] as const) {
    const b = spawnCase(mode);
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 's-ooo', request: { subtype: 'steer', text: 'second' } });
    const ack = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's-ooo');
    assert.equal(ack.response.subtype, 'success');
    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1, `${mode}: must emit exactly one result`);
    assert.equal(res.is_error, true, `${mode}: older late end_turn must not mask max_tokens`);
    assert.equal(res.stop_reason, 'max_tokens');
    assert.equal(res.partial_result, 'P1_TEXT+P2_PARTIAL');
    assert.deepEqual(res.usage, expectedUsage);
  }

  for (const [mode, expectedUsage] of [
    ['cancel_late_end_turn_no_usage', { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
    ['cancel_late_end_turn_with_usage', { input_tokens: 120, output_tokens: 25, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
  ] as const) {
    const b = spawnCase(mode);
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 's-int', request: { subtype: 'steer', text: 'second' } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 'int-ooo', request: { subtype: 'interrupt' } });
    const steerResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's-int');
    assert.equal(steerResp.response.subtype, 'error');
    const intResp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'int-ooo');
    assert.equal(intResp.response.subtype, 'success');
    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1, `${mode}: must emit exactly one result`);
    assert.equal(res.is_error, true, `${mode}: older late end_turn must not mask cancelled`);
    assert.equal(res.stop_reason, 'cancelled');
    assert.equal(res.partial_result, 'P1_TEXT+P2_PARTIAL');
    assert.deepEqual(res.usage, expectedUsage);
  }
});

test('P2-4: router-gemini and local session-host enforce minVersion 1.5.0 without sending concurrent prompt or defaulting unknown executor to Claude', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gem-p2-4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mock = join(dir, 'version-acp.mjs');
  writeFileSync(mock, `
import { createInterface } from 'node:readline';
const ver = process.env.AGENT_VER || '';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
let promptCount = 0;
let concurrentCount = 0;
let finishTimer = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    const result = ver === 'OMIT'
      ? { protocolVersion: 1 }
      : { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: ver } };
    write({ jsonrpc: '2.0', id: m.id, result });
    return;
  }
  if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-ver-1' } });
    return;
  }
  if (m.method === 'session/prompt') {
    promptCount += 1;
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    if (activeId !== null) {
      concurrentCount += 1;
      const prev = activeId;
      activeId = m.id;
      write({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
      if (finishTimer) clearTimeout(finishTimer);
      finishTimer = setTimeout(() => {
        const id = activeId;
        activeId = null;
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-ver-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|STEER:' + text + '|CONC=' + concurrentCount } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      }, 40);
      return;
    }
    activeId = m.id;
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-ver-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P' + promptCount + ':' + text.slice(-10) } } } });
    finishTimer = setTimeout(() => {
      const id = activeId;
      activeId = null;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-ver-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|CONC=' + concurrentCount + '|CNT=' + promptCount } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    }, 180);
  }
});
`);

  const cfgPath = join(dir, 'ver-cfg.json');
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, mock],
    prompt: 'ver',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));

  // Bridge refuses steer below 1.5.0 and on unknown version without sending concurrent session/prompt.
  for (const ver of ['1.4.11', 'OMIT']) {
    const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', `ver-${ver}`, '--config', cfgPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGENT_VER: ver },
    });
    t.after(() => { try { child.kill(); } catch { /* ignore */ } });
    const b = attachBridge(child);
    const initEv = await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    assert.equal(initEv.executor_version, ver === 'OMIT' ? undefined : ver);
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'TURN_ONE' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 's-ver', request: { subtype: 'steer', text: 'TOO_OLD' } });
    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's-ver');
    assert.equal(resp.response.subtype, 'error');
    assert.equal(resp.response.error, 'unsupported');
    const res = await b.waitFor((e) => e.type === 'result');
    assert.equal(res.is_error, false);
    assert.match(res.result, /\|CONC=0\|CNT=1/, `version ${ver} must never send concurrent session/prompt`);
  }

  // Bridge accepts steer at exact boundary 1.5.0.
  {
    const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', 'ver-150', '--config', cfgPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGENT_VER: '1.5.0' },
    });
    t.after(() => { try { child.kill(); } catch { /* ignore */ } });
    const b = attachBridge(child);
    const initEv = await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    assert.equal(initEv.executor_version, '1.5.0');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'TURN_ONE' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 's-150', request: { subtype: 'steer', text: 'EXACT_MIN' } });
    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's-150');
    assert.equal(resp.response.subtype, 'success');
    const res = await b.waitFor((e) => e.type === 'result');
    assert.equal(res.is_error, false);
    assert.match(res.result, /\|STEER:EXACT_MIN\|CONC=1/);
  }

  // Local session-host with Gemini 1.4.11 never attempts mid-turn steer and runs second message cleanly in Turn 2.
  {
    let hostStop: (() => Promise<void>) | undefined;
    t.after(async () => { await hostStop?.(); });
    const f = fixture(t);
    const pid = f.projectId;
    const oldMock = join(f.dir, 'old-agy-host.mjs');
    writeFileSync(oldMock, `
import { createInterface } from 'node:readline';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
let concurrentCount = 0;
let turn = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.4.11' } } });
    return;
  }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-old-host' } }); return; }
  if (m.method === 'session/prompt') {
    if (activeId !== null) concurrentCount += 1;
    turn += 1;
    const tNum = turn;
    activeId = m.id;
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    setTimeout(() => {
      activeId = null;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-old-host', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'T' + tNum + ':CONC=' + concurrentCount + ':' + text.slice(-10) } } } });
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    }, text.includes('FIRST_OLD') ? 220 : 30);
  }
});
`);
    const host = createSessionHost({
      ...ROUTER_TUNED,
      ledger: f.ledger,
      dataDir: f.dir,
      launchWith: async () => ({ claude: [process.execPath, oldMock], executor: 'gemini', executorVersion: '1.4.11' }),
      toolNames: ['list_tasks'],
      pollMs: 25,
      turnTimeoutMs: () => 30_000,
    });
    hostStop = () => host.stop();
    await host.start(1);

    const m1 = f.ledger.receiveMessage({ channel: 'console', externalId: 'old-m1', actor: USER.actor, text: 'FIRST_OLD', projectId: pid })!;
    host.kick(m1.id);
    const sDeadline = Date.now() + 5000;
    while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < sDeadline) await sleep(15);

    const m2 = f.ledger.receiveMessage({ channel: 'console', externalId: 'old-m2', actor: USER.actor, text: 'SECOND_OLD', projectId: pid })!;
    host.kick(m2.id);

    const doneDeadline = Date.now() + 6000;
    while (
      (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
      && Date.now() < doneDeadline
    ) {
      await sleep(20);
    }
    const replies = f.ledger.listMessages({ limit: 20, projectId: pid }).filter((row) => row.direction === 'out');
    assert.ok(replies.some((r) => /CONC=0:.*FIRST_OLD/.test(r.text)), `unexpected Turn 1 reply: ${JSON.stringify(replies.map((r) => r.text))}`);
    assert.ok(replies.some((r) => /CONC=0:.*SECOND_OLD/.test(r.text)), `unexpected Turn 2 reply: ${JSON.stringify(replies.map((r) => r.text))}`);
  }

  // Local session-host with omitted `executor` (undefined) does not steer mid-turn and does not silently treat it as steerable.
  {
    let hostStop: (() => Promise<void>) | undefined;
    t.after(async () => { await hostStop?.(); });
    const f = fixture(t);
    const pid = f.projectId;
    const fakeCli = join(f.dir, 'fake-undef-exec.mjs');
    writeFileSync(fakeCli, `
import { createInterface } from 'node:readline';
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let steerSeen = 0;
let turn = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'steer') {
    steerSeen += 1;
    write({ type: 'control_response', response: { request_id: m.request_id, subtype: 'error', error: 'unexpected_steer' } });
    return;
  }
  if (m.type === 'user') {
    if (turn === 0) {
      write({ type: 'system', subtype: 'init', session_id: 'undef-s1', tools: ['mcp__tycho__list_tasks'] });
    }
    turn += 1;
    const text = m.message?.content?.[0]?.text || '';
    setTimeout(() => {
      write({ type: 'result', is_error: false, result: 'U' + turn + ':STEERS=' + steerSeen + ':' + text.slice(-10) });
    }, text.includes('UNDEF_1') ? 180 : 25);
  }
});
`);
    const host = createSessionHost({
      ...ROUTER_TUNED,
      ledger: f.ledger,
      dataDir: f.dir,
      launchWith: async () => ({ claude: [process.execPath, fakeCli] }),
      toolNames: ['list_tasks'],
      pollMs: 25,
      turnTimeoutMs: () => 30_000,
    });
    hostStop = () => host.stop();
    await host.start(1);

    const m1 = f.ledger.receiveMessage({ channel: 'console', externalId: 'u-1', actor: USER.actor, text: 'UNDEF_1', projectId: pid })!;
    host.kick(m1.id);
    const sDeadline = Date.now() + 5000;
    while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < sDeadline) await sleep(15);

    const m2 = f.ledger.receiveMessage({ channel: 'console', externalId: 'u-2', actor: USER.actor, text: 'UNDEF_2', projectId: pid })!;
    host.kick(m2.id);

    const doneDeadline = Date.now() + 6000;
    while (
      (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
      && Date.now() < doneDeadline
    ) {
      await sleep(20);
    }
    const replies = f.ledger.listMessages({ limit: 20, projectId: pid }).filter((row) => row.direction === 'out');
    assert.ok(replies.some((r) => /STEERS=0:.*UNDEF_1/.test(r.text)), `unexpected Turn 1 reply: ${JSON.stringify(replies.map((r) => r.text))}`);
    assert.ok(replies.some((r) => /STEERS=0:.*UNDEF_2/.test(r.text)), `unexpected Turn 2 reply: ${JSON.stringify(replies.map((r) => r.text))}`);
  }
});

test('P1-1: local session-host never re-sends timed-out steer across late ACK, late rejection, and unresolved timeout', async (t) => {
  // Part A: Full local session-host -> router-gemini -> mock ACP cross-timeout late ACK (exact reviewer repro!).
  {
    let hostStop: (() => Promise<void>) | undefined;
    t.after(async () => { await hostStop?.(); });
    const f = fixture(t);
    const pid = f.projectId;
    const promptLog = join(f.dir, 'late-ack-prompts.log');
    const mockAgy = join(f.dir, 'late-ack-agy.mjs');
    writeFileSync(mockAgy, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logFile = ${JSON.stringify(promptLog)};
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
let finishTimer = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
    return;
  }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-late-ack' } }); return; }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    if (activeId === null && !text.includes('FIRST')) {
      // Complete initial context material exchange promptly.
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      return;
    }
    appendFileSync(logFile, JSON.stringify({ id: m.id, text }) + '\\n');
    if (activeId === null) {
      activeId = m.id;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-late-ack', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FIRST_STARTED' } } } });
      return;
    }
    const prev = activeId;
    activeId = m.id;
    // Delay Lease.Superseded ACK past host controlTimeoutMs (120ms) -> arrives at 260ms!
    setTimeout(() => {
      write({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
      finishTimer = setTimeout(() => {
        const id = activeId;
        activeId = null;
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-late-ack', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|LATE_STEER_DONE' } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      }, 80);
    }, 260);
  }
});
`);

    const host = createSessionHost({
      ...ROUTER_TUNED,
      ledger: f.ledger,
      dataDir: f.dir,
      launchWith: async () => ({ claude: [process.execPath, mockAgy], executor: 'gemini' }),
      toolNames: ['list_tasks'],
      controlTimeoutMs: 120,
      pollMs: 25,
      turnTimeoutMs: () => 30_000,
    });
    hostStop = () => host.stop();
    await host.start(1);

    const m1 = f.ledger.receiveMessage({ channel: 'console', externalId: 'la-m1', actor: USER.actor, text: 'FIRST', projectId: pid })!;
    host.kick(m1.id);
    const sDeadline = Date.now() + 5000;
    while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < sDeadline) await sleep(15);

    const m2 = f.ledger.receiveMessage({ channel: 'console', externalId: 'la-m2', actor: USER.actor, text: 'SECOND', projectId: pid })!;
    host.kick(m2.id);

    const doneDeadline = Date.now() + 6000;
    while (
      (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
      && Date.now() < doneDeadline
    ) {
      await sleep(20);
    }
    // Wait extra ticks to verify NO duplicate Turn 2 is ever kicked.
    await sleep(220);
    assert.equal(f.ledger.getMessage(m1.id).state, 'processed');
    assert.equal(f.ledger.getMessage(m2.id).state, 'processed');

    const { readFileSync } = await import('node:fs');
    const prompts = readFileSync(promptLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as { text: string });
    const secondCount = prompts.filter((p) => p.text.includes('SECOND')).length;
    assert.equal(secondCount, 1, `SECOND must be delivered to ACP exactly once, saw ${secondCount}: ${JSON.stringify(prompts)}`);
    assert.equal(prompts.length, 2, `expected exactly 2 session/prompt calls (FIRST + steered SECOND), saw ${prompts.length}`);
  }

  // Part B: Direct local session-host timeout matrix (late error -> Turn 2; unresolved timeout -> unverified, no duplicate send).
  for (const mode of ['late_error', 'unresolved'] as const) {
    let hostStop: (() => Promise<void>) | undefined;
    t.after(async () => { await hostStop?.(); });
    const f = fixture(t);
    const pid = f.projectId;
    const logFile = join(f.dir, `codex-timeout-${mode}.log`);
    const fakeCodex = join(f.dir, `fake-codex-timeout-${mode}.cjs`);
    writeFileSync(fakeCodex, `
const { appendFileSync } = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const logFile = ${JSON.stringify(logFile)};
const mode = ${JSON.stringify(mode)};
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeTurn = null;
let turnSeq = 0;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'initialize') { write({ id: m.id, result: {} }); return; }
  if (m.method === 'thread/start') { write({ id: m.id, result: { thread: { id: 'thr-t' }, sandbox: { type: 'readOnly', networkAccess: false }, model: 'codex-test' } }); return; }
  if (m.method === 'turn/start') {
    const text = m.params?.input?.[0]?.text || '';
    if (!text.includes('FIRST_T') && !text.includes('SECOND_T')) {
      // Complete initial context material exchange promptly.
      const mid = 'turn-mat';
      write({ id: m.id, result: { turn: { id: mid } } });
      write({ method: 'item/completed', params: { threadId: 'thr-t', turnId: mid, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'MAT_OK' } } });
      write({ method: 'turn/completed', params: { threadId: 'thr-t', turn: { id: mid, status: 'completed' } } });
      return;
    }
    turnSeq += 1;
    const tid = 'turn-' + turnSeq;
    activeTurn = tid;
    appendFileSync(logFile, JSON.stringify({ kind: 'turn_start', tid, text }) + '\\n');
    write({ id: m.id, result: { turn: { id: tid } } });
    if (text.includes('SECOND_T')) {
      setTimeout(() => {
        write({ method: 'item/completed', params: { threadId: 'thr-t', turnId: tid, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'TURN2_OK' } } });
        write({ method: 'turn/completed', params: { threadId: 'thr-t', turn: { id: tid, status: 'completed' } } });
        activeTurn = null;
      }, 30);
    }
    return;
  }
  if (m.method === 'turn/steer') {
    const text = m.params?.input?.[0]?.text || '';
    appendFileSync(logFile, JSON.stringify({ kind: 'turn_steer', text }) + '\\n');
    if (mode === 'late_error') {
      // Reply error AFTER host 120ms timeout -> at 220ms, then complete Turn 1 at 280ms.
      setTimeout(() => {
        write({ id: m.id, error: { code: -32000, message: 'late steer rejection' } });
        setTimeout(() => {
          const tid = activeTurn;
          activeTurn = null;
          write({ method: 'item/completed', params: { threadId: 'thr-t', turnId: tid, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'TURN1_OK' } } });
          write({ method: 'turn/completed', params: { threadId: 'thr-t', turn: { id: tid, status: 'completed' } } });
        }, 60);
      }, 220);
      return;
    }
    // mode === 'unresolved': never reply to turn/steer, complete Turn 1 at 240ms.
    setTimeout(() => {
      const tid = activeTurn;
      activeTurn = null;
      write({ method: 'item/completed', params: { threadId: 'thr-t', turnId: tid, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'TURN1_ONLY' } } });
      write({ method: 'turn/completed', params: { threadId: 'thr-t', turn: { id: tid, status: 'completed' } } });
    }, 240);
    return;
  }
  write({ id: m.id, result: {} });
});
`);

    const host = createSessionHost({
      ...ROUTER_TUNED,
      ledger: f.ledger,
      dataDir: f.dir,
      launchWith: async () => ({ claude: [process.execPath, fakeCodex], executor: 'codex' }),
      toolNames: ['list_tasks'],
      controlTimeoutMs: 120,
      pollMs: 25,
      turnTimeoutMs: () => 30_000,
    });
    hostStop = () => host.stop();
    await host.start(1);

    const m1 = f.ledger.receiveMessage({ channel: 'console', externalId: `to-${mode}-1`, actor: USER.actor, text: 'FIRST_T', projectId: pid })!;
    host.kick(m1.id);
    const sDeadline = Date.now() + 5000;
    while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < sDeadline) await sleep(15);

    const m2 = f.ledger.receiveMessage({ channel: 'console', externalId: `to-${mode}-2`, actor: USER.actor, text: 'SECOND_T', projectId: pid })!;
    host.kick(m2.id);

    const expectedM2State = mode === 'late_error' ? 'processed' : 'unverified';
    const doneDeadline = Date.now() + 6000;
    while (
      (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== expectedM2State)
      && Date.now() < doneDeadline
    ) {
      await sleep(20);
    }
    await sleep(180);
    assert.equal(f.ledger.getMessage(m1.id).state, 'processed');
    assert.equal(f.ledger.getMessage(m2.id).state, expectedM2State);

    const { readFileSync } = await import('node:fs');
    const calls = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as { kind: string; text: string });
    const steerCalls = calls.filter((c) => c.kind === 'turn_steer');
    const startCalls = calls.filter((c) => c.kind === 'turn_start');
    assert.equal(steerCalls.length, 1, `${mode}: timed-out steer must never be re-steered`);
    if (mode === 'late_error') {
      assert.equal(startCalls.length, 2, 'late explicit rejection must safely run SECOND_T in Turn 2');
      assert.ok(startCalls[1]!.text.includes('SECOND_T'));
    } else {
      assert.equal(startCalls.length, 1, 'unresolved timed-out steer must settle as unverified and NEVER resend as Turn 2');
    }
  }
});

test('P1-1: node lead-turn + remote-lead-turns + session-host reconcile cross-timeout late ACK without duplicate delivery', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });
  const f = fixture(t);
  const pid = f.projectId;
  const machine = f.ledger.getMachine('h1')!;
  const lead = f.ledger.createLead(pid, {
    name: '超时核销分管',
    charter: '验证节点跨超时迟到回执',
    placement_mode: 'machine',
    placement_machines: [machine.uid],
  }, USER);

  const binDir = join(f.dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const promptLog = join(f.dir, 'node-late-ack-prompts.log');
  const scriptPath = join(binDir, 'fake-agy-late.mjs');
  writeFileSync(scriptPath, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logFile = ${JSON.stringify(promptLog)};
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
    return;
  }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-node-late' } }); return; }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    appendFileSync(logFile, JSON.stringify({ id: m.id, text }) + '\\n');
    if (activeId === null) {
      activeId = m.id;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-node-late', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NODE_FIRST' } } } });
      return;
    }
    const prev = activeId;
    activeId = m.id;
    // Exceed node steerTimeoutMs (120ms): ACK arrives at 260ms, turn finishes at 360ms.
    setTimeout(() => {
      write({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        const id = activeId;
        activeId = null;
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-node-late', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|NODE_LATE_OK' } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 15, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      }, 100);
    }, 260);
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
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-agy-late.mjs" %*',
        '',
      ].join('\r\n'),
    );
  } else {
    writeFileSync(join(binDir, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  }

  const nodeDir = join(process.execPath, '..');
  const nextPath = `${binDir}${process.platform === 'win32' ? ';' : ':'}${nodeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? process.env.Path ?? ''}`;
  const leadTurns = createLeadTurnManager({
    dataDir: join(f.dir, 'node-data'),
    origin: 'http://127.0.0.1:8799',
    steerTimeoutMs: 120,
    lookupEnv: async () => ({
      ...process.env,
      PATH: nextPath,
      ...(process.platform === 'win32' ? { Path: nextPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}),
    }),
  });
  t.after(async () => { await leadTurns.stopAll(); });

  const steerResults: Array<{ steered: boolean; outcome?: string; reason?: string; request_id?: string }> = [];
  const seenStatusSteerOutcomes: Array<Array<{ request_id: string; status: string }>> = [];
  let steerCommandCount = 0;
  const leadTurnAuth = createLeadTurnAuth();
  const fakeNodes = {
    connected: (id: string) => id === machine.id,
    supportsLeadTurns: (id: string) => id === machine.id,
    reportedExecutors: (id: string) => (id === machine.id
      ? { at: new Date().toISOString(), executors: [{ executor: 'gemini', installed: true, version: '1.5.22' }] }
      : null),
    send: async (_machineId: string, command: any) => {
      if (command.kind === 'lead_turn_start') {
        const cred = remote.credentialForTurn(command.turn_id, machine.id)!;
        return leadTurns.start(command, cred);
      }
      if (command.kind === 'lead_turn_status') {
        const st = leadTurns.status(command.turn_id);
        if (st.steer_outcomes && st.steer_outcomes.length > 0) {
          seenStatusSteerOutcomes.push(st.steer_outcomes.map((o) => ({ request_id: o.request_id, status: o.status })));
        }
        return st;
      }
      if (command.kind === 'lead_turn_stop') return leadTurns.stop(command.turn_id);
      if (command.kind === 'lead_turn_steer') {
        steerCommandCount += 1;
        const res = await leadTurns.steer(command.turn_id, command.text, command.request_id);
        steerResults.push(res);
        return res;
      }
      throw new Error(`unexpected command: ${command.kind}`);
    },
  } as any;

  const remote = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes: fakeNodes,
    leadTurnAuth,
    toolNamesFor: () => ['list_tasks'],
    resolveLaunch: async () => ({ claude: ['agy'], executor: 'gemini', executorVersion: '1.5.22' }),
    pollIntervalMs: 35,
  });

  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: ['agy'], executor: 'gemini', executorVersion: '1.5.22' }),
    remoteLeadTurn: remote.runner,
    toolNames: ['list_tasks'],
    pollMs: 25,
    turnTimeoutMs: () => 30_000,
  });
  hostStop = () => host.stop();
  await host.start(1);

  const m1 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'node-la-1',
    actor: USER.actor,
    text: 'FIRST_REMOTE',
    projectId: pid,
    leadId: lead.id,
  })!;
  host.kick(m1.id);

  // Wait until node ACP has started Turn 1 and reported draft.
  const startDeadline = Date.now() + 5000;
  while (Date.now() < startDeadline) {
    const out = f.ledger.listMessages({ limit: 10, projectId: pid, leadId: lead.id }).filter((r) => r.direction === 'out');
    if (out.some((r) => r.text.includes('NODE_FIRST'))) break;
    await sleep(25);
  }

  const m2 = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'node-la-2',
    actor: USER.actor,
    text: 'SECOND_REMOTE',
    projectId: pid,
    leadId: lead.id,
  })!;
  host.kick(m2.id);

  const doneDeadline = Date.now() + 8000;
  while (
    (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
    && Date.now() < doneDeadline
  ) {
    await sleep(25);
  }
  await sleep(220);

  assert.equal(f.ledger.getMessage(m1.id).state, 'processed');
  assert.equal(f.ledger.getMessage(m2.id).state, 'processed');
  assert.equal(steerCommandCount, 1, 'host must send lead_turn_steer at most once when node times out');
  assert.equal(steerResults.length, 1);
  assert.equal(steerResults[0]!.steered, false);
  assert.equal(steerResults[0]!.outcome, 'unknown');
  assert.equal(steerResults[0]!.reason, 'timeout');
  assert.ok(
    seenStatusSteerOutcomes.some((list) => list.some((item) => item.request_id === steerResults[0]!.request_id && item.status === 'accepted')),
    `expected late accepted outcome via lead_turn_status, saw ${JSON.stringify(seenStatusSteerOutcomes)}`,
  );

  const { readFileSync } = await import('node:fs');
  const prompts = readFileSync(promptLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as { text: string });
  const secondCount = prompts.filter((p) => p.text.includes('SECOND_REMOTE')).length;
  assert.equal(secondCount, 1, `SECOND_REMOTE must be delivered to node ACP exactly once, saw ${secondCount}: ${JSON.stringify(prompts)}`);
  assert.equal(prompts.length, 2, `expected exactly 2 session/prompt calls on node ACP, saw ${prompts.length}`);
});

test('router-gemini does not falsely confirm steer after no-usage end_turn followed by -32602 rejection, and still confirms silent direct-success steer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gem-no-usage-rej-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mock = join(dir, 'no-usage-race-acp.mjs');
  writeFileSync(mock, `
import { createInterface } from 'node:readline';
const mode = process.env.RACE_MODE;
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let p1 = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
    return;
  }
  if (m.method === 'session/new') {
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-no-usage' } });
    return;
  }
  if (m.method === 'session/prompt') {
    if (p1 === null) {
      p1 = m.id;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-no-usage', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P1_NO_USAGE_ANSWER' } } } });
      return;
    }
    // Older prompt returns end_turn WITHOUT usage!
    write({ jsonrpc: '2.0', id: p1, result: { stopReason: 'end_turn' } });
    if (mode === 'reject_32602') {
      // Followed immediately by explicit -32602 rejection on the steer prompt.
      setTimeout(() => {
        write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'a prompt is already in flight for this session' } });
      }, 15);
      return;
    }
    if (mode === 'silent_direct_success') {
      // Steer executes without emitting any content/tool chunks and resolves directly with end_turn.
      setTimeout(() => {
        write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      }, 15);
      return;
    }
  }
});
`);

  const cfgPath = join(dir, 'cfg.json');
  writeFileSync(cfgPath, JSON.stringify({
    argv: [process.execPath, mock],
    prompt: 'no-usage-race',
    tools: ['list_tasks'],
    mcp: { command: process.execPath, args: ['-e', ''], env: {} },
  }));

  const spawnRace = (raceMode: string) => {
    const child = spawn(process.execPath, [GEMINI_BRIDGE, '--marker', `race-${raceMode}`, '--config', cfgPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, RACE_MODE: raceMode },
    });
    t.after(() => { try { child.kill(); } catch { /* ignore */ } });
    return attachBridge(child);
  };

  // Subcase A: p1 resolves with no-usage end_turn, then p2 rejects with -32602 -> error:'unsupported', p1 answer preserved!
  {
    const b = spawnRace('reject_32602');
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 'no-usage-rej', request: { subtype: 'steer', text: 'second' } });

    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'no-usage-rej');
    assert.equal(resp.response.subtype, 'error', 'no-usage end_turn alone must never confirm a -32602 rejected steer');
    assert.equal(resp.response.error, 'unsupported');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false, 'p1 valid answer must not become is_error: true');
    assert.equal(res.result, 'P1_NO_USAGE_ANSWER');
  }

  // Subcase B: p1 resolves with no-usage end_turn, then p2 resolves directly with end_turn and no chunks -> confirmed!
  {
    const b = spawnRace('silent_direct_success');
    await b.waitFor((e) => e.type === 'system' && e.subtype === 'init');
    b.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    await sleep(30);
    b.send({ type: 'control_request', request_id: 'silent-ok', request: { subtype: 'steer', text: 'second' } });

    const resp = await b.waitFor((e) => e.type === 'control_response' && e.response?.request_id === 'silent-ok');
    assert.equal(resp.response.subtype, 'success');

    const res = await b.waitFor((e) => e.type === 'result');
    await sleep(60);
    assert.equal(b.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(res.is_error, false);
    assert.equal(res.result, 'P1_NO_USAGE_ANSWER');
    assert.deepEqual(res.usage, {
      input_tokens: 50,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
  }
});

test('local session-host end-to-end: no-usage end_turn + -32602 steer rejection preserves Turn 1 answer and delivers queued message exactly once in Turn 2', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });
  const f = fixture(t);
  const pid = f.projectId;
  const promptLog = join(f.dir, 'e2e-no-usage-rej.log');
  const mockAgy = join(f.dir, 'e2e-no-usage-rej-agy.mjs');
  writeFileSync(mockAgy, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logFile = ${JSON.stringify(promptLog)};
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let activeId = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } });
    return;
  }
  if (m.method === 'session/new') { write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'gem-e2e-nurej' } }); return; }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => b.text || '').join('');
    if (activeId === null && !text.includes('FIRST_NU') && !text.includes('SECOND_NU')) {
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      return;
    }
    const concurrent = activeId !== null;
    appendFileSync(logFile, JSON.stringify({ id: m.id, concurrent, text }) + '\\n');
    if (concurrent) {
      // Exact reviewer repro: older prompt returns no-usage end_turn, then steer prompt rejects with -32602.
      const prev = activeId;
      activeId = null;
      write({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'a prompt is already in flight for this session' } });
      }, 15);
      return;
    }
    activeId = m.id;
    if (text.includes('FIRST_NU')) {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-e2e-nurej', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'VALID_T1_NO_USAGE' } } } });
      return;
    }
    setTimeout(() => {
      activeId = null;
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'gem-e2e-nurej', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN2_OK:' + text.slice(-9) } } } });
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 12, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    }, 30);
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

  const m1 = f.ledger.receiveMessage({ channel: 'console', externalId: 'nu-m1', actor: USER.actor, text: 'FIRST_NU', projectId: pid })!;
  host.kick(m1.id);
  const sDeadline = Date.now() + 5000;
  while (f.ledger.getMessage(m1.id).state !== 'processing' && Date.now() < sDeadline) await sleep(15);

  const m2 = f.ledger.receiveMessage({ channel: 'console', externalId: 'nu-m2', actor: USER.actor, text: 'SECOND_NU', projectId: pid })!;
  host.kick(m2.id);

  const doneDeadline = Date.now() + 6000;
  while (
    (f.ledger.getMessage(m1.id).state !== 'processed' || f.ledger.getMessage(m2.id).state !== 'processed')
    && Date.now() < doneDeadline
  ) {
    await sleep(20);
  }
  await sleep(200);

  assert.equal(f.ledger.getMessage(m1.id).state, 'processed', 'Turn 1 must settle processed with preserved answer');
  assert.equal(f.ledger.getMessage(m2.id).state, 'processed', 'Rejected steer must run cleanly in Turn 2');

  const replies = f.ledger.listMessages({ limit: 20, projectId: pid }).filter((row) => row.direction === 'out');
  assert.ok(replies.some((r) => r.external_id === `reply:${m1.id}` && r.text === 'VALID_T1_NO_USAGE'), `expected Turn 1 reply preserved: ${JSON.stringify(replies)}`);
  assert.ok(replies.some((r) => r.external_id === `reply:${m2.id}` && /TURN2_OK:.*SECOND_NU/.test(r.text)), `expected Turn 2 reply for SECOND_NU: ${JSON.stringify(replies)}`);

  const { readFileSync } = await import('node:fs');
  const calls = readFileSync(promptLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as { concurrent: boolean; text: string });
  const rejectedSteerCalls = calls.filter((c) => c.concurrent && c.text.includes('SECOND_NU'));
  const followUpTurnCalls = calls.filter((c) => !c.concurrent && c.text.includes('SECOND_NU'));
  assert.equal(rejectedSteerCalls.length, 1, `expected 1 rejected steer attempt: ${JSON.stringify(calls)}`);
  assert.equal(followUpTurnCalls.length, 1, `expected SECOND_NU to be re-delivered in Turn 2 exactly once: ${JSON.stringify(calls)}`);
});
