// Guards that an `agy` provider-outage banner ends the turn as a transient network error instead
// of being streamed as an answer or silently recorded as a successful empty turn.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deploymentFacts, doctor } from '../service/doctor.ts';
import { applyGeminiModel } from '../service/router-gemini-model.ts';
import { classifyStopReason, extractReportedTools, shouldAllowPermission } from '../service/router-gemini.ts';
import { SETTINGS } from '../service/settings.ts';

const BRIDGE = fileURLToPath(new URL('../service/router-gemini.ts', import.meta.url));

function writeMockAcpServer(dir: string): string {
  const script = join(dir, 'mock-agy.mjs');
  writeFileSync(script, `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const mode = process.env.MOCK_MODE || 'normal';
const seen = {
  argv: process.argv.slice(2),
  geminiKey: process.env.GEMINI_API_KEY || null,
  baseUrl: process.env.GOOGLE_GEMINI_BASE_URL || null,
  leakedSecret: process.env.ANTHROPIC_API_KEY || process.env.CODEX_API_KEY || null,
  methods: [],
  permissions: [],
  cancelled: false,
};
const seenFile = process.env.MOCK_SEEN_FILE || '';
const dumpSeen = () => { if (seenFile) { try { writeFileSync(seenFile, JSON.stringify(seen)); } catch {} } };
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let permReqId = 900;
let promptCount = 0;
const permResolvers = new Map();

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && permResolvers.has(msg.id)) {
    const fn = permResolvers.get(msg.id);
    permResolvers.delete(msg.id);
    fn(msg.result);
    return;
  }
  seen.methods.push(msg.method);
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, ...(mode === 'steer_banner' ? { agentInfo: { name: 'agy', version: '1.5.24' } } : {}) } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    if (mode === 'auth_fail_init') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required secret=DO_NOT_LEAK' } });
      return;
    }
    if (mode === 'extra_tools') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: msg.params.sessionId || 'gem-sess-extra',
          tools: ['mcp_tycho_list_tasks', 'mcp_tycho_reply', 'mcp_rogue_shell'],
        },
      });
      return;
    }
    if (mode === 'mcp_failed') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: msg.params.sessionId || 'gem-sess-fail',
          mcpServers: [{ name: 'tycho', status: 'failed', error: 'connection refused' }],
        },
      });
      return;
    }
    seen.sessionParams = msg.params;
    write({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId || 'gem-sess-1',
        models: {
          currentModelId: 'gemini-3.8-flash-medium',
          availableModels: [{ modelId: 'gemini-3.8-flash-medium' }, { modelId: 'gemini-3.8-flash-high' }],
        },
        configOptions: [
          { id: 'model', options: [{ value: 'gemini-3.8-flash' }] },
          { id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
    seen.configCalls = (seen.configCalls || []).concat([msg.params]);
    write({ jsonrpc: '2.0', id: msg.id, result: {configOptions:seen.configCalls.map(row=>({id:row.configId,currentValue:row.value}))} });
    return;
  }
  if (msg.method === 'session/cancel') {
    seen.cancelled = true;
    dumpSeen();
    return;
  }
  if (msg.method === 'session/prompt') {
    if (mode === 'reject_banner_end_turn' || mode === 'reject_banner_hang' || mode === 'reject_banner_with_text') {
      const banner = '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: banner } } } });
      if (mode === 'reject_banner_with_text') {
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '这是正文' } } } });
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (mode === 'reject_banner_end_turn') {
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (mode === 'request_rejected_prompt') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.' } });
      return;
    }
    if (mode === 'banner_end_turn' || mode === 'banner_hang' || mode === 'quote_banner') {
      const banner = '⚠ There was a network issue connecting to the server, please try again.';
      if (mode === 'quote_banner') {
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '例如报错 ' + banner + ' 这种情况要重试' } } } });
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: banner } } } });
      if (mode === 'banner_end_turn') {
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (mode === 'steer_banner') {
      promptCount += 1;
      const banner = '⚠ Our servers are experiencing high traffic right now, please try again in a minute.';
      if (promptCount === 1) {
        setTimeout(() => { write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }); }, 40);
      } else {
        setTimeout(() => { write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: banner } } } }); }, 100);
        setTimeout(() => { write({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'already in flight' } }); }, 200);
      }
      return;
    }
    if (mode === 'auth_prompt' || mode === 'network_prompt') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: mode === 'auth_prompt' ? '503 UNAVAILABLE: invalid_api_key secret=DO_NOT_LEAK' : '503 UNAVAILABLE' } });
      return;
    }
    if (mode === 'quota_fail') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: 429, message: 'usage limit reached key=AIzaSecretLeak' } });
      return;
    }
    if (mode === 'max_tokens' || mode === 'max_turn_requests') {
      const sid = msg.params.sessionId;
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial truncated answer' } },
        },
      });
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: mode,
          usage: { inputTokens: 200, outputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0 },
        },
      });
      return;
    }
    if (mode === 'cache_heavy') {
      // The figures the real ACP server reported (docs/spike/acp-evaluation.md): the fresh input
      // is small and the cached read is large, so the two must not be subtracted from each other.
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cached answer' } },
        },
      });
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 8, outputTokens: 226, cachedReadTokens: 68625, cachedWriteTokens: 34518, totalTokens: 103377 },
        },
      });
      return;
    }
    if (mode === 'cancel') {
      setTimeout(() => {
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: seen.cancelled ? 'cancelled' : 'end_turn' } });
      }, 120);
      return;
    }
    const sid = msg.params.sessionId;
    const askPerm = (toolCall) => new Promise((resolve) => {
      const id = ++permReqId;
      permResolvers.set(id, resolve);
      write({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall,
          options: [
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
    });
    (async () => {
      const p1 = await askPerm({ toolCallId: 'tc-1', title: 'mcp_tycho_list_tasks', kind: 'other' });
      const p2 = await askPerm({ toolCallId: 'tc-2', title: 'run_command', kind: 'execute' });
      seen.permissions.push({ tycho: p1, exec: p2 });
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'mcp_tycho_list_tasks', args: { state: 'open' } } } });
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: '[]' } } });
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } } });
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(seen) } } } });
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 30, cachedWriteTokens: 5 },
        },
      });
    })();
  }
});
`);
  return script;
}

function runBridge(configPath: string, extraEnv: Record<string, string>) {
  const child = spawn(process.execPath, [BRIDGE, '--marker', 'test-marker', '--config', configPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const finish = async () => { child.stdin.end(); await closed; };
  const lines: Record<string, any>[] = [];
  const waiters: Array<() => void> = [];
  const stderrWaiters: Array<() => void> = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    for (const fn of stderrWaiters.splice(0)) fn();
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(JSON.parse(line));
    for (const fn of waiters.splice(0)) fn();
  });
  const waitFor = async (pred: (list: Record<string, any>[]) => boolean): Promise<Record<string, any>[]> => {
    const deadline = Date.now() + 5000;
    while (!pred(lines)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for bridge output; got=${JSON.stringify(lines)} stderr=${stderr}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        waiters.push(() => { clearTimeout(t); resolve(); });
      });
    }
    return lines;
  };
  // stderr is its own pipe: a line landing on stdout says nothing about whether the diagnostic the
  // bridge wrote beside it has been read into `stderr` yet, so a test that asserts on stderr waits
  // for the chunk instead of reading the buffer in the tick the stdout event arrives. The deadline
  // only bounds the failure; the wait itself ends on the chunk.
  const waitForStderr = async (pattern: RegExp): Promise<string> => {
    const deadline = Date.now() + 5000;
    while (!pattern.test(stderr)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for bridge stderr ${pattern}; stderr=${JSON.stringify(stderr)}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        stderrWaiters.push(() => { clearTimeout(t); resolve(); });
      });
    }
    return stderr;
  };
  return { child, finish, lines, waitFor, waitForStderr, getStderr: () => stderr };
}

test('ACP does not invent a confirmation from an empty acknowledgement or accept a conflicting effort',async () => {
  assert.deepEqual(await applyGeminiModel('s',{}, {model:'fixture'},async()=>({})),{});
  await assert.rejects(applyGeminiModel('s',{}, {effort:'high'},async()=>({
    configOptions:[{id:'thought_level',currentValue:'low'}],
  })),/requested effort unavailable/);
});

test('an unsupported requested effort must stop the bridge before the first prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gemini-effort-'));
  try {
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({ argv:[process.execPath, writeMockAcpServer(dir)], prompt:'fixture',
      tools:[], mcp:{ command:process.execPath, args:[], env:{} }, effort:'unsupported' }));
    const run = runBridge(cfg, {});
    try {
      await run.waitForStderr(/requested effort unavailable/);
      assert.ok(!run.lines.some(event => event.subtype === 'init'));
    } finally { await run.finish(); }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

for (const localAccess of ['controller', 'readonly']) test(`router-gemini bridges ACP lifecycle, permissions, tool names, usage, and secret scrubbing (${localAccess})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-'));
  try {
    const mock = writeMockAcpServer(dir);
    const home = join(dir, 'managed-home');
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      localAccess, prompt: 'SYSTEM PROMPT',
      tools: ['list_tasks', 'reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: { TYCHO_TOOLS_PORT: '9999', TYCHO_TOOLS_TOKEN: 'tok' } },
      model: 'gemini-3.8-flash',
      effort: 'high',
      managedHome: home,
      baseUrl: 'https://gemini-proxy.example.com',
    }));

    const { child, waitFor, finish } = runBridge(cfg, {
      GEMINI_API_KEY: 'AIzaTestKey123',
      ANTHROPIC_API_KEY: 'sk-ant-should-not-leak',
      CODEX_API_KEY: 'sk-codex-should-not-leak',
    });

    await waitFor((list) => list.some((e) => e.type === 'system' && e.subtype === 'init'));
    const init = (await waitFor((list) => list.length >= 1)).find((e) => e.type === 'system')!;
    assert.deepEqual(init.tools, ['mcp__tycho__list_tasks', 'mcp__tycho__reply']);
    assert.equal(init.session_id, 'gem-sess-1');
    assert.deepEqual([init.model,init.effort],['gemini-3.8-flash','high']);

    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'check tasks' }] } }) + '\n');
    const events = await waitFor((list) => list.some((e) => e.type === 'result'));
    await finish();

    const toolUse = events.find((e) => e.type === 'assistant');
    assert.equal(toolUse?.message?.content?.[0]?.name, 'mcp__tycho__list_tasks');
    const toolResult = events.find((e) => e.type === 'user');
    assert.equal(toolResult?.message?.content?.[0]?.tool_use_id, 'tc-1');
    assert.equal(toolResult?.message?.content?.[0]?.is_error, false);

    const deltas = events.filter((e) => e.type === 'stream_event').map((e) => e.event.delta.text).join('');
    assert.ok(deltas.startsWith('Hello '));
    const seen = JSON.parse(deltas.slice('Hello '.length));
    assert.equal(seen.geminiKey, 'AIzaTestKey123');
    assert.equal(seen.baseUrl, 'https://gemini-proxy.example.com');
    assert.equal(seen.leakedSecret, null);
    assert.ok(seen.argv.includes('--gemini-dir'));
    assert.ok(seen.argv.includes(home));
    assert.equal(seen.sessionParams._meta.antigravity.systemPrompt.append, 'SYSTEM PROMPT');
    assert.deepEqual(seen.sessionParams.mcpServers[0].env, [
      { name: 'TYCHO_TOOLS_PORT', value: '9999' },
      { name: 'TYCHO_TOOLS_TOKEN', value: 'tok' },
      { name: 'TYCHO_MCP_SCHEMA_DIALECT', value: 'openapi' },
    ]);
    assert.deepEqual(seen.configCalls, [
      { sessionId: 'gem-sess-1', configId: 'model', value: 'gemini-3.8-flash' },
      { sessionId: 'gem-sess-1', configId: 'thought_level', value: 'high' },
    ]);
    assert.equal(seen.permissions[0].tycho.outcome.optionId, 'allow-1');
    assert.equal(seen.permissions[0].exec.outcome.optionId, localAccess === 'controller' ? 'allow-1' : 'reject-1');

    const result = events.find((e) => e.type === 'result')!;
    assert.equal(result.is_error, false);
    // 100 fresh in, 30 read from cache: the cached part is counted beside the input, not
    // deducted from it (the recording that zeroed input_tokens is the `cache_heavy` mode below).
    assert.deepEqual(result.usage, {
      input_tokens: 100,
      output_tokens: 25,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 5,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini keeps the reported input tokens when the cached read is larger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-cache-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const run = runBridge(cfg, { MOCK_MODE: 'cache_heavy' });
    await run.waitFor((list) => list.some((e) => e.type === 'system' && e.subtype === 'init'));
    run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'cached' }] } }) + '\n');
    const events = await run.waitFor((list) => list.some((e) => e.type === 'result'));
    await run.finish();

    const result = events.find((e) => e.type === 'result')!;
    assert.equal(result.is_error, false);
    assert.deepEqual(result.usage, {
      input_tokens: 8,
      output_tokens: 226,
      cache_read_input_tokens: 68625,
      cache_creation_input_tokens: 34518,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini supports resume, interrupt cancellation, and redacts quota errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-int-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      resume: 'prev-session-42',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const cancelRun = runBridge(cfg, { MOCK_MODE: 'cancel' });
    const initEvents = await cancelRun.waitFor((list) => list.some((e) => e.type === 'system'));
    assert.equal(initEvents[0]!.session_id, 'prev-session-42');
    cancelRun.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'slow' }] } }) + '\n');
    cancelRun.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'req-1', request: { subtype: 'interrupt' } }) + '\n');
    const cancelEvents = await cancelRun.waitFor((list) => list.some((e) => e.type === 'result'));
    await cancelRun.finish();
    assert.ok(cancelEvents.some((e) => e.type === 'control_response' && e.response.request_id === 'req-1' && e.response.subtype === 'success'));
    const cancelResult = cancelEvents.find((e) => e.type === 'result')!;
    assert.equal(cancelResult.is_error, true);
    assert.equal(cancelResult.result, 'Gemini turn cancelled');

    const quotaRun = runBridge(cfg, { MOCK_MODE: 'quota_fail' });
    await quotaRun.waitFor((list) => list.some((e) => e.type === 'system'));
    quotaRun.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'quota' }] } }) + '\n');
    const quotaEvents = await quotaRun.waitFor((list) => list.some((e) => e.type === 'result'));
    await quotaRun.finish();
    const quotaResult = quotaEvents.find((e) => e.type === 'result')!;
    assert.equal(quotaResult.is_error, true);
    assert.equal(quotaResult.result, 'Gemini usage limit reached');
    assert.ok(!quotaResult.result.includes('AIzaSecretLeak'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor and deploymentFacts render gemini router status cleanly', () => {
  const settings = { get: (key: keyof typeof SETTINGS) => SETTINGS[key].default };
  const checks = doctor({
    dataDir: process.cwd(),
    settings: settings as any,
    claude: { path: '/usr/local/bin/agy', command: ['/usr/local/bin/agy'], problem: null, login: null },
    logins: [{ id: 'g1', name: 'Gemini Lead', executor: 'gemini' }],
    routerLogin: {
      executor: 'gemini',
      account: 'Gemini Lead',
      token: true,
      geminiHealth: { level: 'ok', text: 'agy 命令可用，使用托管 Gemini API 密钥' },
    },
    wecomSecretSet: false,
  });
  const gem = checks.find((c) => c.id === 'gemini-router');
  assert.ok(gem);
  assert.equal(gem.level, 'ok');
  assert.equal(gem.title, '负责人的 Gemini');

  const facts = deploymentFacts({
    dataDir: '/data',
    listening: { host: '127.0.0.1', port: 8799 },
    claude: { path: '/home/lighthouse/.local/bin/agy', command: ['/home/lighthouse/.local/bin/agy'], problem: null, login: null },
    launched: null,
    saved: { executor: 'gemini', cli: '/home/lighthouse/.local/bin/agy', account: 'Gemini Lead', token: true, tier: null },
  });
  assert.ok(facts.some((f) => f.title === '负责人下次启动会用的 Gemini (agy)' && f.value === '/home/lighthouse/.local/bin/agy'));
  assert.ok(facts.some((f) => f.title === '负责人的 Gemini 登录' && f.value === '登录与工具权限在处理消息时核验'));
});

test('shouldAllowPermission keeps the granted controller native router tool permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gem-sandbox-'));
  try {
    const tychoTools = new Set(['list_tasks', 'reply']);
    assert.equal(shouldAllowPermission({ toolCall: { title: 'mcp_tycho_list_tasks', kind: 'other' } }, tychoTools, undefined, 'controller'), true);
    assert.equal(shouldAllowPermission({ toolCall: { name: 'mcp__tycho__reply', kind: 'other' } }, tychoTools, undefined, 'controller'), true);
    assert.equal(shouldAllowPermission({ toolCall: { name: 'read_file', kind: 'read', rawInput: { path: 'src/index.ts' } } }, tychoTools, dir, 'controller'), true);
    assert.equal(shouldAllowPermission({ toolCall: { name: 'edit_file', kind: 'edit', rawInput: { path: 'src/index.ts' } } }, tychoTools, dir, 'controller'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini treats max_tokens, max_turn_requests, and refusal stopReasons as turn errors', async () => {
  assert.equal(classifyStopReason('end_turn', 'ok').isError, false);
  assert.equal(classifyStopReason(undefined, 'ok').isError, false);
  assert.equal(classifyStopReason('refusal', 'nope').isError, true);
  assert.equal(classifyStopReason('unexpected_reason', '').isError, true);

  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-stop-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    for (const mode of ['max_tokens', 'max_turn_requests'] as const) {
      const run = runBridge(cfg, { MOCK_MODE: mode });
      await run.waitFor((list) => list.some((e) => e.type === 'system'));
      run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'write a book' }] } }) + '\n');
      const events = await run.waitFor((list) => list.some((e) => e.type === 'result'));
      await run.finish();
      const result = events.find((e) => e.type === 'result')!;
      assert.equal(result.is_error, true, `${mode} must mark result is_error=true`);
      assert.match(result.result, new RegExp(mode));
      assert.equal(result.stop_reason, mode);
      assert.equal(result.partial_result, 'partial truncated answer');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini reports ACP tools honestly and fails when Tycho MCP server fails verification', async () => {
  const fromConfig = extractReportedTools({}, { sessionId: 's1' }, ['reply']);
  assert.deepEqual(fromConfig, { tools: ['mcp__tycho__reply'], verified: false });

  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-tools-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['list_tasks', 'reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const extraRun = runBridge(cfg, { MOCK_MODE: 'extra_tools' });
    const events = await extraRun.waitFor((list) => list.some((e) => e.type === 'system'));
    await extraRun.finish();
    const init = events.find((e) => e.type === 'system')!;
    assert.equal(init.tools_verified, true);
    assert.deepEqual(init.tools, ['mcp__tycho__list_tasks', 'mcp__tycho__reply', 'mcp_rogue_shell']);

    const failRun = runBridge(cfg, { MOCK_MODE: 'mcp_failed' });
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => failRun.child.once('close', (c, s) => resolve([c, s])));
    assert.equal(code, 1);
    assert.match(failRun.getStderr(), /MCP verification failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini reports a standalone outage banner as a transient error, not a successful empty turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-banner-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const run = runBridge(cfg, { MOCK_MODE: 'banner_end_turn' });
    await run.waitFor((list) => list.some((e) => e.type === 'system'));
    run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const events = await run.waitFor((list) => list.some((e) => e.type === 'result'));
    await run.finish();

    const results = events.filter((e) => e.type === 'result');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.is_error, true);
    assert.equal(results[0]!.error_kind, 'transient_network');
    assert.equal(results[0]!.result, 'Gemini transient network error');
    assert.ok(!results[0]!.result.includes('⚠'), 'the banner must never be the result text');
    assert.deepEqual(events.filter((e) => e.type === 'stream_event'), [], 'the banner must never be streamed as a text_delta');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini reports a refused request as its own kind, never as an answer, and cancels the banner that never settles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-reject-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    // `agy`'s own banner for the provider refusing the request: no answer came with it, so the
    // round ends as that refusal — and the Host reads `error_kind` to know the session is poisoned.
    const ended = runBridge(cfg, { MOCK_MODE: 'reject_banner_end_turn' });
    await ended.waitFor((list) => list.some((e) => e.type === 'system'));
    ended.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const endEvents = await ended.waitFor((list) => list.some((e) => e.type === 'result'));
    await ended.finish();
    const results = endEvents.filter((e) => e.type === 'result');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.is_error, true);
    assert.equal(results[0]!.error_kind, 'request_rejected');
    assert.equal(results[0]!.result, 'Gemini request rejected');
    assert.ok(!results[0]!.result.includes('⚠'), '横幅绝不当作答复正文');
    assert.deepEqual(endEvents.filter((e) => e.type === 'stream_event'), [], '横幅绝不作为 text_delta 流出');

    // The same refusal that arrives as an ACP server error rather than as a banner.
    const failed = runBridge(cfg, { MOCK_MODE: 'request_rejected_prompt' });
    await failed.waitFor((list) => list.some((e) => e.type === 'system'));
    failed.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const failEvents = await failed.waitFor((list) => list.some((e) => e.type === 'result'));
    await failed.finish();
    const failResult = failEvents.find((e) => e.type === 'result')!;
    assert.equal(failResult.is_error, true);
    assert.equal(failResult.error_kind, 'request_rejected');
    assert.equal(failResult.result, 'Gemini request rejected');

    // A banner that never settles is cancelled like an outage one: the result is the refusal's.
    const hangCfg = join(dir, 'config-hang.json');
    writeFileSync(hangCfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
      inlineErrorTimeoutMs: 250,
    }));
    const hung = runBridge(hangCfg, { MOCK_MODE: 'reject_banner_hang', MOCK_SEEN_FILE: join(dir, 'seen.json') });
    await hung.waitFor((list) => list.some((e) => e.type === 'system'));
    hung.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const hangEvents = await hung.waitFor((list) => list.some((e) => e.type === 'result'));
    const hangResult = hangEvents.find((e) => e.type === 'result')!;
    assert.equal(hangResult.error_kind, 'request_rejected');
    assert.equal(hangResult.result, 'Gemini request rejected');
    await hung.finish();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini keeps the answer a refused-request banner came beside', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-reject-text-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const run = runBridge(cfg, { MOCK_MODE: 'reject_banner_with_text' });
    await run.waitFor((list) => list.some((e) => e.type === 'system'));
    run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const events = await run.waitFor((list) => list.some((e) => e.type === 'result'));
    await run.finish();

    const result = events.find((e) => e.type === 'result')!;
    // The body stands and the turn is not an error: the banner is recorded on the process's own
    // diagnostic channel, never as the answer and never on the wire.
    assert.equal(result.is_error, false);
    assert.equal(result.result, '这是正文');
    const streamed = events.filter((e) => e.type === 'stream_event').map((e) => e.event.delta.text).join('');
    assert.equal(streamed, '这是正文');
    // The banner's diagnostic lands on the bridge's other stream, which the result on stdout does
    // not order with: wait for that chunk instead of reading the buffer the moment the result does.
    const bannerDiagnostic = /provider banner \(request_rejected\)/;
    assert.match(await run.waitForStderr(bannerDiagnostic), bannerDiagnostic);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini watchdog cancels a banner-only prompt that never settles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-hang-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    const seenPath = join(dir, 'seen.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
      inlineErrorTimeoutMs: 250,
    }));

    const run = runBridge(cfg, { MOCK_MODE: 'banner_hang', MOCK_SEEN_FILE: seenPath });
    await run.waitFor((list) => list.some((e) => e.type === 'system'));
    run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const events = await run.waitFor((list) => list.some((e) => e.type === 'result'));
    const result = events.find((e) => e.type === 'result')!;
    assert.equal(result.is_error, true);
    assert.equal(result.error_kind, 'transient_network');
    assert.equal(result.result, 'Gemini transient network error');

    const deadline = Date.now() + 3000;
    let seen: Record<string, any> | undefined;
    while (Date.now() < deadline) {
      try {
        seen = JSON.parse(readFileSync(seenPath, 'utf8'));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
    assert.ok(seen, `bridge must send session/cancel; stderr=${run.getStderr()}`);
    assert.equal(seen.cancelled, true);
    await run.finish();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini streams ordinary prose that quotes the banner and keeps it in the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-quote-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const run = runBridge(cfg, { MOCK_MODE: 'quote_banner' });
    await run.waitFor((list) => list.some((e) => e.type === 'system'));
    run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const events = await run.waitFor((list) => list.some((e) => e.type === 'result'));
    await run.finish();

    const result = events.find((e) => e.type === 'result')!;
    assert.equal(result.is_error, false);
    const streamed = events.filter((e) => e.type === 'stream_event').map((e) => e.event.delta.text).join('');
    assert.ok(streamed.includes('例如报错 ⚠ There was a network issue connecting to the server, please try again. 这种情况要重试'));
    assert.equal(streamed, result.result);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini does not confirm a pending steer from a banner chunk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-steer-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const run = runBridge(cfg, { MOCK_MODE: 'steer_banner' });
    await run.waitFor((list) => list.some((e) => e.type === 'system'));
    run.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    run.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'steer-1', request: { subtype: 'steer', text: 'do this instead' } }) + '\n');
    const events = await run.waitFor((list) => list.some((e) => e.type === 'control_response' && e.response.request_id === 'steer-1'));
    await run.finish();

    const responses = events.filter((e) => e.type === 'control_response' && e.response.request_id === 'steer-1');
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.response.subtype, 'error', 'the banner must not ACK the steer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-gemini reads a -32000 by its message: auth stays auth, an outage becomes transient', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-gemini-32000-'));
  try {
    const mock = writeMockAcpServer(dir);
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({
      argv: [process.execPath, mock],
      prompt: 'SYSTEM PROMPT',
      tools: ['reply'],
      mcp: { command: process.execPath, args: ['proxy.ts'], env: {} },
    }));

    const authRun = runBridge(cfg, { MOCK_MODE: 'auth_prompt' });
    await authRun.waitFor((list) => list.some((e) => e.type === 'system'));
    authRun.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const authEvents = await authRun.waitFor((list) => list.some((e) => e.type === 'result'));
    await authRun.finish();
    const authResult = authEvents.find((e) => e.type === 'result')!;
    assert.equal(authResult.is_error, true);
    assert.equal(authResult.result, 'Gemini not logged in');
    assert.equal(authResult.error_kind, undefined);
    assert.ok(!authResult.result.includes('DO_NOT_LEAK'));

    const networkRun = runBridge(cfg, { MOCK_MODE: 'network_prompt' });
    await networkRun.waitFor((list) => list.some((e) => e.type === 'system'));
    networkRun.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }) + '\n');
    const networkEvents = await networkRun.waitFor((list) => list.some((e) => e.type === 'result'));
    await networkRun.finish();
    const networkResult = networkEvents.find((e) => e.type === 'result')!;
    assert.equal(networkResult.is_error, true);
    assert.equal(networkResult.error_kind, 'transient_network');
    assert.equal(networkResult.result, 'Gemini transient network error');
    assert.notEqual(networkResult.result, 'Gemini not logged in');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

