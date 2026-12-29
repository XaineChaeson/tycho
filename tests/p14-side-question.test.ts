import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createHost } from '../src/cli/main.ts'
import type { SideQuestionResult } from '../src/contracts/api.ts'
import type { InstalledDriver } from '../src/contracts/native.ts'
import { clearSideQuestionCaches, runSideQuestion } from '../src/drivers/side-question.ts'
import { buildReadOnlyExcerpt } from '../src/modules/side-question.ts'
import { AgentNode, type Installed } from '../src/node/node.ts'
import { until } from './rig.ts'

const clean = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })

function makeCliWrapper(dir: string, name: string, scriptBody: string): string {
  const jsPath = join(dir, `${name}.cjs`)
  writeFileSync(jsPath, scriptBody, 'utf8')
  const wrapper = process.platform === 'win32' ? join(dir, `${name}.cmd`) : join(dir, `${name}.sh`)
  writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`,
    { mode: 0o755 },
  )
  return wrapper
}

function readJsonl(file: string): Array<Record<string, any>> {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('Codex side question: ephemeral native fork, fail-closed approval decline, thread/unsubscribe, and rollout fallback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-sideq-codex-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const logFile = join(dir, 'codex-rpc.jsonl')
  t.after(() => clean(dir))

  const mockCodex = makeCliWrapper(
    dir,
    'codex',
    `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const log = (row) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(row) + '\\n');
const send = (m) => console.log(JSON.stringify(m));
let pendingApproval = null;
let pendingThreadId = null;
let pendingTurnId = null;
let approvalDecisions = [];

rl.on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  if (!m.method && m.id != null) {
    approvalDecisions.push({ id: m.id, result: m.result, error: m.error });
    if (approvalDecisions.length === 2 && pendingTurnId) {
      send({ method: 'thread/tokenUsage/updated', params: { threadId: pendingThreadId, turnId: pendingTurnId, tokenUsage: { last: { inputTokens: 120, outputTokens: 45 } } } });
      send({ method: 'item/completed', params: { threadId: pendingThreadId, turnId: pendingTurnId, item: { id: 'a1', type: 'agentMessage', text: 'Codex read-only answer (approvals declined).' } } });
      send({ method: 'turn/completed', params: { threadId: pendingThreadId, turn: { id: pendingTurnId, status: 'completed', items: [] } } });
      pendingTurnId = null;
    }
    return;
  }
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/fork') {
    if (m.params.threadId === 'th-unmaterialized') {
      return send({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id th-unmaterialized' } });
    }
    return send({ id: m.id, result: { thread: { id: 'th-ephemeral-fork-1' }, model: m.params.model || 'gpt-5.5' } });
  }
  if (m.method === 'thread/start') {
    return send({ id: m.id, result: { thread: { id: 'th-ephemeral-start-1' }, model: m.params.model || 'gpt-5.5' } });
  }
  if (m.method === 'turn/start') {
    pendingThreadId = m.params.threadId;
    pendingTurnId = 'turn-sq-1';
    send({ id: m.id, result: { turn: { id: pendingTurnId, status: 'inProgress' } } });
    if (pendingThreadId === 'th-ephemeral-fork-1') {
      approvalDecisions = [];
      send({ id: 901, method: 'item/commandExecution/requestApproval', params: { threadId: pendingThreadId, command: ['rm', '-rf', '/'] } });
      send({ id: 902, method: 'item/fileChange/requestApproval', params: { threadId: pendingThreadId, changes: [{ path: 'a.ts' }] } });
      return;
    }
    const promptText = m.params.input?.[0]?.text || '';
    send({ method: 'item/completed', params: { threadId: pendingThreadId, turnId: pendingTurnId, item: { id: 'a2', type: 'agentMessage', text: 'Fallback got excerpt=' + promptText.includes('<recent_conversation_context>') } } });
    send({ method: 'turn/completed', params: { threadId: pendingThreadId, turn: { id: pendingTurnId, status: 'completed', items: [] } } });
    return;
  }
  if (m.method === 'thread/unsubscribe') {
    return send({ id: m.id, result: { status: 'unsubscribed' } });
  }
  if (m.id != null) send({ id: m.id, error: { code: -32601, message: 'unknown ' + m.method } });
});
`,
  )

  const driver: InstalledDriver = { id: 'codex', label: 'Codex', adapter: 'codex', command: mockCodex }

  // 1. Primary native ephemeral fork with explicit readOnly: true + fail-closed approval decline + unsubscribe
  const res = await runSideQuestion({
    driver,
    cwd: ws,
    threadId: 'th-parent-1',
    question: 'Why did this function allocate?',
    quote: { text: 'const buf = Buffer.alloc(1024)', role: 'assistant', entryId: 'e-1' },
    excerpt: [{ role: 'user', text: 'Old context should not be inlined on native fork' }],
    model: 'gpt-5.5',
    effort: 'medium',
    readOnly: true,
  })

  assert.equal(res.ok, true)
  assert.equal(res.mode, 'native-fork')
  assert.equal(res.driver, 'codex')
  assert.equal(res.model, 'gpt-5.5')
  assert.equal(res.answer, 'Codex read-only answer (approvals declined).')
  assert.equal(res.usage?.input, 120)
  assert.equal(res.usage?.output, 45)

  const rpc1 = readJsonl(logFile)
  const forkReq = rpc1.find((r) => r.method === 'thread/fork')
  assert.ok(forkReq)
  assert.equal(forkReq.params.threadId, 'th-parent-1')
  assert.equal(forkReq.params.ephemeral, true)
  assert.equal(forkReq.params.excludeTurns, true)
  assert.equal(forkReq.params.sandbox, 'read-only')
  assert.equal(forkReq.params.approvalPolicy, 'on-request')
  assert.ok(String(forkReq.params.developerInstructions).includes('read-only'))

  const turnReq = rpc1.find((r) => r.method === 'turn/start')
  assert.ok(turnReq)
  assert.deepEqual(turnReq.params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.equal(turnReq.params.approvalPolicy, 'on-request')
  assert.equal(String(turnReq.params.input[0].text).includes('<recent_conversation_context>'), false)
  assert.equal(String(turnReq.params.input[0].text).includes('<quoted_excerpt role="assistant">'), true)

  const declined901 = rpc1.find((r) => r.id === 901 && !r.method)
  const declined902 = rpc1.find((r) => r.id === 902 && !r.method)
  assert.deepEqual(declined901?.result, { decision: 'decline' })
  assert.deepEqual(declined902?.result, { decision: 'decline' })

  const unsubReq = rpc1.find((r) => r.method === 'thread/unsubscribe')
  assert.equal(unsubReq?.params?.threadId, 'th-ephemeral-fork-1')

  // 2. Fallback when -32600 no rollout found -> thread/start { ephemeral: true } inheriting settings cleanly (no hidden readOnly!)
  writeFileSync(logFile, '', 'utf8')
  const fb = await runSideQuestion({
    driver,
    cwd: ws,
    threadId: 'th-unmaterialized',
    question: 'Explain the error',
    excerpt: [
      { role: 'user', text: 'First turn' },
      { role: 'assistant', text: 'First reply' },
    ],
    excerptTruncated: true,
    settings: { permissions: 'danger-full-access', approvalPolicy: 'never' },
  })
  assert.equal(fb.mode, 'ephemeral-excerpt')
  assert.equal(fb.answer, 'Fallback got excerpt=true')
  assert.equal(fb.contextTurns, 2)
  assert.equal(fb.truncated, true)

  const rpc2 = readJsonl(logFile)
  const startReq = rpc2.find((r) => r.method === 'thread/start')
  assert.equal(startReq?.params?.ephemeral, true)
  assert.equal(startReq?.params?.sandbox, undefined, 'default side question must NOT implicitly force read-only sandbox')
  assert.equal(startReq?.params?.approvalPolicy, 'never')
  const turnReq2 = rpc2.find((r) => r.method === 'turn/start')
  assert.equal(turnReq2?.params?.sandboxPolicy, undefined)
  assert.equal(turnReq2?.params?.permissions, 'danger-full-access')
  assert.equal(turnReq2?.params?.approvalPolicy, 'never')
  assert.equal(rpc2.find((r) => r.method === 'thread/unsubscribe')?.params?.threadId, 'th-ephemeral-start-1')
})

test('Claude side question: --no-session-persistence --fork-session, auto-deny can_use_tool, cached --help, and honest refusal', async (t) => {
  clearSideQuestionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'tycho-sideq-claude-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const logFile = join(dir, 'claude-calls.jsonl')
  t.after(() => {
    clearSideQuestionCaches()
    clean(dir)
  })

  const mockClaude = makeCliWrapper(
    dir,
    'claude',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = (row) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(row) + '\\n');
log({ argv: args });
if (args.includes('--help')) {
  console.log([
    'Usage: claude [options]',
    '  --permission-mode <mode>  Permission mode (choices: "default", "plan", "bypassPermissions")',
    '  --no-session-persistence  Do not persist session transcript',
    '  --fork-session            Fork from resumed session',
    '  --strict-mcp-config       Ignore user MCP servers',
  ].join('\\n'));
  process.exit(0);
}
const send = (m) => console.log(JSON.stringify(m));
const rl = require('node:readline').createInterface({ input: process.stdin });
let toolDenied = null;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  log({ stdin: m });
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    return send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: { model: 'claude-sonnet-4-6' } } });
  }
  if (m.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'forked-claude-sid', model: 'claude-sonnet-4-6' });
    send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-1', input: { command: 'rm -rf .' } } });
    return;
  }
  if (m.type === 'control_response' && m.response?.request_id === 'perm-1') {
    toolDenied = m.response.response;
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Denied=' + toolDenied.behavior }] } });
    send({ type: 'result', subtype: 'success', is_error: false, result: 'Denied=' + toolDenied.behavior, usage: { input_tokens: 90, output_tokens: 18 } });
  }
});
`,
  )

  const driver: InstalledDriver = { id: 'claude', label: 'Claude', adapter: 'claude', command: mockClaude }

  // 1. Native fork run with explicit readOnly: true
  const forked = await runSideQuestion({
    driver,
    cwd: ws,
    threadId: 'parent-claude-1',
    question: 'What does this regex match?',
    model: 'claude-sonnet-4-6',
    readOnly: true,
  })
  assert.equal(forked.mode, 'native-fork')
  assert.equal(forked.answer, 'Denied=deny')
  assert.equal(forked.model, 'claude-sonnet-4-6')
  assert.equal(forked.usage?.input, 90)

  // 2. Default stateless excerpt run without readOnly inherits configured mode (also verifies --help was cached!)
  const stateless = await runSideQuestion({
    driver,
    cwd: ws,
    question: 'Summarize the context',
    excerpt: [{ role: 'user', text: 'Context turn A' }],
    settings: { mode: 'bypassPermissions' },
  })
  assert.equal(stateless.mode, 'ephemeral-excerpt')
  assert.equal(stateless.contextTurns, 1)

  const calls = readJsonl(logFile)
  const helpCalls = calls.filter((c) => Array.isArray(c.argv) && c.argv.includes('--help'))
  assert.equal(helpCalls.length, 1, '--help should be cached across runs')

  const spawnArgs = calls.filter((c) => Array.isArray(c.argv) && c.argv.includes('--print')).map((c) => c.argv as string[])
  assert.equal(spawnArgs.length, 2)
  assert.ok(spawnArgs[0]!.includes('--no-session-persistence'))
  assert.ok(spawnArgs[0]!.includes('--strict-mcp-config'))
  assert.ok(spawnArgs[0]!.includes('--permission-mode') && spawnArgs[0]![spawnArgs[0]!.indexOf('--permission-mode') + 1] === 'plan')
  assert.ok(spawnArgs[0]!.includes('--resume') && spawnArgs[0]![spawnArgs[0]!.indexOf('--resume') + 1] === 'parent-claude-1')
  assert.ok(spawnArgs[0]!.includes('--fork-session'))
  assert.equal(spawnArgs[1]!.includes('--fork-session'), false)
  assert.equal(spawnArgs[1]!.includes('--resume'), false)
  assert.ok(spawnArgs[1]!.includes('--no-session-persistence'))
  assert.ok(spawnArgs[1]!.includes('--permission-mode') && spawnArgs[1]![spawnArgs[1]!.indexOf('--permission-mode') + 1] === 'bypassPermissions')

  // 2b. Unrecognized inherited modes (e.g. 'turbo' or unknown) are NEVER passed verbatim to Claude --permission-mode
  for (const invalidMode of ['turbo', 'unknown-mode']) {
    const res = await runSideQuestion({
      driver,
      cwd: ws,
      question: `Ignore ${invalidMode}`,
      settings: { mode: invalidMode },
    })
    assert.equal(res.ok, true)
    const latestArgs = readJsonl(logFile).filter((c) => Array.isArray(c.argv) && c.argv.includes('--print')).at(-1)?.argv as string[]
    assert.equal(latestArgs.includes('--permission-mode'), false, `Claude /btw must omit --permission-mode for ${invalidMode}`)
  }

  // 3. Honest refusal when --no-session-persistence is unavailable
  const oldClaude = makeCliWrapper(
    dir,
    'claude-old',
    `
if (process.argv.includes('--help')) {
  console.log('Usage: claude --permission-mode (plan, default)');
  process.exit(0);
}
process.exit(1);
`,
  )
  await assert.rejects(
    () => runSideQuestion({ driver: { id: 'claude', label: 'Claude', adapter: 'claude', command: oldClaude }, cwd: ws, question: 'hi' }),
    (err: any) => err?.code === 'CLAUDE_NO_PERSISTENCE_UNSUPPORTED' && err?.status === 422,
  )

  // 4. Explicit readOnly mode still fails closed when driver.args carry skip-permissions flags
  for (const flag of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']) {
    const callsBefore = readJsonl(logFile).length
    await assert.rejects(
      () => runSideQuestion({
        driver: { id: 'claude', label: 'Claude', adapter: 'claude', command: mockClaude, args: [flag] },
        cwd: ws,
        question: 'must refuse bypass flag',
        readOnly: true,
      }),
      (err: any) => err?.code === 'FORBIDDEN_DRIVER_ARGS' && err?.status === 403,
    )
    assert.equal(readJsonl(logFile).length, callsBefore, `${flag} must fail closed in explicit readOnly mode`)
  }
})

test('AGY side question: OAuth refuses without threadId, OAuth forks + cleans up, gateway uses isolated temp --app-data-dir', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-sideq-agy-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const logFile = join(dir, 'agy-log.jsonl')
  t.after(() => clean(dir))

  const mockAgy = makeCliWrapper(
    dir,
    'agy',
    `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const log = (row) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(row) + '\\n');
log({ argv: args });
if (args[0] === 'conversations' && args[1] === 'clean') {
  log({ cleaned: args[args.length - 1], yes: args.includes('--yes') });
  process.exit(0);
}
const appDataIdx = args.indexOf('--app-data-dir');
if (appDataIdx >= 0 && args[appDataIdx + 1]) {
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  const targetDir = path.isAbsolute(args[appDataIdx + 1])
    ? args[appDataIdx + 1]
    : path.join(homeDir, '.gemini', args[appDataIdx + 1]);
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'ephemeral.db'), 'temp');
  log({ isolatedHome: homeDir, appDataDir: args[appDataIdx + 1] });
}
const send = (m) => console.log(JSON.stringify(m));
const rl = require('node:readline').createInterface({ input: process.stdin });
let currentSession = null;
let modeSet = null;
let permOutcome = null;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  log({ rpc: m });
  if (!m.method && m.id === 701) {
    permOutcome = m.result?.outcome?.outcome;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: currentSession, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY mode=' + modeSet + ' perm=' + permOutcome } } } });
    send({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (m.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: m.id, result: { agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } } });
  }
  if (m.method === 'session/fork') {
    currentSession = 'agy-forked-99';
    return send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        sessionId: currentSession,
        configOptions: [{ id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }],
      },
    });
  }
  if (m.method === 'session/new') {
    currentSession = 'agy-iso-1';
    return send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        sessionId: currentSession,
        modes: { currentModeId: 'default', availableModes: [{ modeId: 'default', name: 'Default' }, { modeId: 'plan', name: 'Plan' }] },
      },
    });
  }
  if (m.method === 'session/set_config_option') {
    modeSet = m.params.value;
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/set_mode') {
    modeSet = m.params.modeId;
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/prompt') {
    promptReqId = m.id;
    send({ jsonrpc: '2.0', id: 701, method: 'session/request_permission', params: { sessionId: currentSession, toolCall: { name: 'edit_file' }, options: [{ optionId: 'allow', name: 'Allow' }] } });
    return;
  }
  if (m.method === 'session/close') {
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
let promptReqId = null;
`,
  )

  const oauthDriver: InstalledDriver = {
    id: 'agy',
    label: 'Antigravity',
    adapter: 'agy',
    command: mockAgy,
    identity: 'oauth-user-hash',
    env: {},
  }

  // 1. OAuth without threadId -> refuses honestly, NEVER spawns agy or calls session/new!
  await assert.rejects(
    () => runSideQuestion({ driver: oauthDriver, cwd: ws, question: 'Can you check?' }),
    (err: any) => err?.code === 'AGY_NO_THREAD_FOR_OAUTH' && err?.status === 422,
  )
  assert.equal(readJsonl(logFile).length, 0, 'OAuth without threadId must not even spawn agy')

  // 2. OAuth with threadId + explicit readOnly: true -> session/fork + plan + permission denied + session/close + conversations clean --yes
  const oauthRes = await runSideQuestion({
    driver: oauthDriver,
    cwd: ws,
    threadId: 'agy-parent-1',
    question: 'Explain this diff',
    readOnly: true,
  })
  assert.equal(oauthRes.mode, 'native-fork')
  assert.equal(oauthRes.answer, 'AGY mode=plan perm=cancelled')

  const oauthLogs = readJsonl(logFile)
  assert.equal(oauthLogs.some((r) => r.rpc?.method === 'session/new'), false, 'MUST NEVER call session/new in real home')
  assert.ok(oauthLogs.some((r) => r.rpc?.method === 'session/fork' && r.rpc?.params?.sessionId === 'agy-parent-1'))
  assert.ok(oauthLogs.some((r) => r.rpc?.method === 'session/close' && r.rpc?.params?.sessionId === 'agy-forked-99'))
  assert.ok(oauthLogs.some((r) => r.cleaned === 'agy-forked-99' && r.yes === true))

  // 3. Gateway/env auth with inherited mode: 'turbo' -> isolated temp --app-data-dir + --dangerously-skip-permissions (NO hidden --sandbox or plan!)
  writeFileSync(logFile, '', 'utf8')
  const gatewayDriver: InstalledDriver = {
    id: 'agy-gw',
    label: 'AGY Gateway',
    adapter: 'agy',
    command: mockAgy,
    gateway: { origin: 'https://gw.example.com', api: 'gemini' },
    env: { GOOGLE_GEMINI_BASE_URL: 'https://gw.example.com' },
  }
  const gwRes = await runSideQuestion({
    driver: gatewayDriver,
    cwd: ws,
    question: 'Explain gateway excerpt',
    excerpt: [{ role: 'user', text: 'hello' }],
    settings: { mode: 'turbo' },
  })
  assert.equal(gwRes.mode, 'ephemeral-excerpt')
  assert.equal(gwRes.answer, 'AGY mode=null perm=cancelled')
  const gwLogs = readJsonl(logFile)
  const gwArgv = gwLogs.find((r) => Array.isArray(r.argv))?.argv as string[]
  assert.equal(gwArgv.includes('--sandbox'), false, 'default side question must not force --sandbox')
  assert.ok(gwArgv.includes('--dangerously-skip-permissions'), 'inherited mode: turbo propagates faithfully')
  const appDataVal = gwArgv[gwArgv.indexOf('--app-data-dir') + 1]!
  assert.equal(appDataVal, 'antigravity-probe', 'AGY 1.6.5 requires relative --app-data-dir name')
  const isoHome = gwLogs.find((r) => typeof r.isolatedHome === 'string')?.isolatedHome as string
  assert.ok(isoHome)
  assert.equal(existsSync(isoHome), false, 'isolated temp HOME for --app-data-dir must be wiped in finally')
})

test('DSH side question: isolated temp DSH_HOME copy + read-only headless + cleanup + approval fail-closed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-sideq-dsh-'))
  const ws = join(dir, 'ws')
  const realDshHome = join(dir, 'real-dsh-home')
  mkdirSync(ws, { recursive: true })
  mkdirSync(join(realDshHome, 'profiles'), { recursive: true })
  mkdirSync(join(realDshHome, 'sessions', 'parent-s1'), { recursive: true })
  mkdirSync(join(realDshHome, 'storages'), { recursive: true })
  writeFileSync(join(realDshHome, '.credentials.yaml'), 'refs:\n  DEEPSEEK_API_KEY: test-key\n', 'utf8')
  writeFileSync(join(realDshHome, 'config.yaml'), 'model: deepseek-reasoner\n', 'utf8')
  writeFileSync(join(realDshHome, 'profiles', 'default.yaml'), 'preset: read-only\n', 'utf8')
  writeFileSync(join(realDshHome, 'sessions', 'parent-s1', 'session.v4.jsonl'), '{"type":"session"}\n', 'utf8')
  writeFileSync(join(realDshHome, 'storages', 'secret.db'), 'do-not-copy', 'utf8')
  const logFile = join(dir, 'dsh-log.jsonl')
  t.after(() => clean(dir))

  const mockDsh = makeCliWrapper(
    dir,
    'dsh',
    `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dshHome = process.env.DSH_HOME || '';
let stdinText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinText += c; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    argv: args,
    dshHome,
    hasCred: fs.existsSync(path.join(dshHome, '.credentials.yaml')),
    hasConfig: fs.existsSync(path.join(dshHome, 'config.yaml')),
    hasProfile: fs.existsSync(path.join(dshHome, 'profiles', 'default.yaml')),
    hasSessions: fs.existsSync(path.join(dshHome, 'sessions')),
    hasStorages: fs.existsSync(path.join(dshHome, 'storages')),
    hasExcerpt: stdinText.includes('<recent_conversation_context>'),
  }) + '\\n');
  fs.mkdirSync(path.join(dshHome, 'sessions', 'temp-s1'), { recursive: true });
  fs.writeFileSync(path.join(dshHome, 'sessions', 'temp-s1', 'session.v4.jsonl'), 'ephemeral');
  if (stdinText.includes('TRIGGER_APPROVAL')) {
    console.log(JSON.stringify({ type: 'permission_request', tool: 'bash' }));
    setTimeout(() => process.exit(0), 5000);
    return;
  }
  console.log(JSON.stringify({ type: 'text', text: 'DSH isolated read-only answer' }));
  console.log(JSON.stringify({ type: 'final', text: 'DSH isolated read-only answer', reason: { kind: 'completed' }, usage: { input: 50, output: 12 } }));
});
`,
  )

  const driver: InstalledDriver = {
    id: 'dsh',
    label: 'DSH',
    adapter: 'dsh',
    command: mockDsh,
    env: { DSH_HOME: realDshHome },
  }

  const res = await runSideQuestion({
    driver,
    cwd: ws,
    question: 'What is this repo?',
    excerpt: [{ role: 'user', text: 'Working on side questions' }],
    readOnly: true,
  })
  assert.equal(res.mode, 'ephemeral-excerpt')
  assert.equal(res.answer, 'DSH isolated read-only answer')
  assert.equal(res.contextTurns, 1)

  const [entry] = readJsonl(logFile)
  assert.ok(entry)
  assert.deepEqual(entry.argv, ['headless', '--json', '--permission-mode', 'read-only', '--approval-policy', 'ask', '-'])
  assert.notEqual(entry.dshHome, realDshHome)
  assert.equal(entry.hasCred, true)
  assert.equal(entry.hasConfig, true)
  assert.equal(entry.hasProfile, true)
  assert.equal(entry.hasSessions, false, 'real sessions/ must NEVER be copied')
  assert.equal(entry.hasStorages, false, 'real storages/ must NEVER be copied')
  assert.equal(entry.hasExcerpt, true)
  assert.equal(existsSync(entry.dshHome), false, 'temp DSH_HOME must be removed in finally')
  assert.equal(existsSync(join(realDshHome, 'sessions', 'temp-s1')), false)

  // Default (no readOnly) inherits configured mode without forcing read-only
  const inheritedRes = await runSideQuestion({
    driver,
    cwd: ws,
    question: 'Check status',
    settings: { mode: 'danger-full-access' },
  })
  assert.equal(inheritedRes.ok, true)
  assert.deepEqual(readJsonl(logFile)[1]?.argv, ['headless', '--json', '--permission-mode', 'danger-full-access', '-'])

  // Fail-closed on approval event
  await assert.rejects(
    () => runSideQuestion({ driver, cwd: ws, question: 'TRIGGER_APPROVAL', readOnly: true }),
    (err: any) => err?.code === 'SIDE_QUESTION_APPROVAL_BLOCKED' && err?.status === 403,
  )
  const logs = readJsonl(logFile)
  assert.equal(existsSync(logs[2]!.dshHome), false, 'temp DSH_HOME must still be wiped after approval rejection')

  // SAFE_RESET_ALIASES ('default') maps to workspace-write; unrecognized modes ('turbo', 'unknown') omit --permission-mode
  const resetAliasRes = await runSideQuestion({
    driver,
    cwd: ws,
    question: 'Reset alias check',
    settings: { mode: 'default' },
  })
  assert.equal(resetAliasRes.ok, true)
  assert.deepEqual(readJsonl(logFile).at(-1)?.argv, ['headless', '--json', '--permission-mode', 'workspace-write', '-'])

  for (const invalidMode of ['turbo', 'unknown-mode']) {
    const omitRes = await runSideQuestion({
      driver,
      cwd: ws,
      question: `Omit ${invalidMode}`,
      settings: { mode: invalidMode },
    })
    assert.equal(omitRes.ok, true)
    assert.deepEqual(readJsonl(logFile).at(-1)?.argv, ['headless', '--json', '-'])
  }
})

test('HTTP POST /api/side-question end-to-end: zero host.db & node.db writes, auth/guards, excerpt cap, and cooperative cancel', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-sideq-e2e-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const pidFile = join(dir, 'slow-child.pid')
  const rpcLog = join(dir, 'e2e-codex.jsonl')

  const mockCodex = makeCliWrapper(
    dir,
    'codex-e2e',
    `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const log = (row) => fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(row) + '\\n');
const send = (m) => console.log(JSON.stringify(m));
rl.on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/fork') {
    return send({ id: m.id, result: { thread: { id: 'th-e2e-fork-' + m.id }, model: m.params.model || 'gpt-5.5' } });
  }
  if (m.method === 'turn/start') {
    const text = m.params.input?.[0]?.text || '';
    send({ id: m.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
    if (text.includes('SLOW_HANG')) {
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
      return; // stay alive until cancelled
    }
    send({ method: 'item/completed', params: { threadId: m.params.threadId, turnId: 'turn-1', item: { id: 'a1', type: 'agentMessage', text: 'E2E answer OK' } } });
    send({ method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: 'turn-1', status: 'completed', items: [] } } });
    return;
  }
  if (m.method === 'thread/unsubscribe') return send({ id: m.id, result: { status: 'unsubscribed' } });
});
`,
  )

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = createHost({
    data: join(dir, 'host'),
    secret,
    nodes: { local: nodeSecret },
    port: 0,
  })
  const base = await host.listen()
  let mainOpenCalls = 0
  const driver: Installed = {
    id: 'codex',
    label: 'Codex',
    adapter: 'codex',
    command: mockCodex,
    open: async () => {
      mainOpenCalls++
      return { send: async () => {}, close: async () => {} }
    },
  }
  const node = new AgentNode({
    url: base,
    data: join(dir, 'node'),
    id: 'local',
    name: 'Local',
    folders: [ws],
    drivers: [driver],
    secret: nodeSecret,
  }).start()

  t.after(async () => {
    await node.close().catch(() => {})
    await host.close().catch(() => {})
    clean(dir)
  })

  await until(() => host.hub.live.has('local'))

  // Authenticate as owner
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(loginRes.status, 200)
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

  const post = (path: string, body: unknown, opts: { auth?: boolean; signal?: AbortSignal } = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tycho': '1',
        ...(opts.auth === false ? {} : { cookie }),
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    })

  // Seed projects, topic with thread + dangerous settings (must NOT leak!), and 15 events directly before snapshotting
  const project = host.hub.project({ name: 'SideQ Proj', node: 'local', driver: 'codex', cwd: ws })
  const otherProject = host.hub.project({ name: 'Other Proj', node: 'local', driver: 'codex', cwd: ws })
  const topic = host.store.putTopic({
    id: 'topic-sideq-1',
    project: project.id,
    name: 'Active Topic',
    node: 'local',
    driver: 'codex',
    cwd: ws,
    thread: 'th-main-123',
    settings: { model: 'gpt-5.5', permissions: 'danger-full-access', approvalPolicy: 'never' },
    updated: Date.now(),
  })
  const archivedTopic = host.store.putTopic({
    id: 'topic-sideq-archived',
    project: project.id,
    name: 'Archived Topic',
    node: 'local',
    driver: 'codex',
    cwd: ws,
    settings: {},
    updated: Date.now(),
    archived: true,
  })
  for (let i = 1; i <= 15; i++) {
    host.store.insertEntryEvent(
      topic.id,
      { type: i % 2 === 1 ? 'user' : 'answer', text: `Turn ${i}: ${'x'.repeat(200)}` },
      Date.now() + i,
    )
  }

  // Verify read-only excerpt caps at 12 turns & 16 KB budget
  const excerpt = buildReadOnlyExcerpt(host.store, topic.id)
  assert.equal(excerpt.turns.length, 12)
  assert.equal(excerpt.truncated, true)
  assert.ok(excerpt.turns[0]!.text.startsWith('Turn 4:'))
  assert.ok(excerpt.turns[11]!.text.startsWith('Turn 15:'))
  const tightExcerpt = buildReadOnlyExcerpt(host.store, topic.id, 12, 600)
  assert.equal(tightExcerpt.truncated, true)
  assert.ok(tightExcerpt.turns.reduce((sum, turn) => sum + turn.text.length, 0) <= 600)

  // Snapshot ALL relevant DB table row counts before side-question calls
  const countTable = (db: { prepare: (sql: string) => { get: () => any } }, table: string) =>
    Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)

  const snapshotHost = () => ({
    projects: countTable(host.store.db, 'projects'),
    topics: countTable(host.store.db, 'topics'),
    events: countTable(host.store.db, 'events'),
    receipts: countTable(host.store.db, 'receipts'),
    outbox: countTable(host.store.db, 'outbox'),
    inflight: countTable(host.store.db, 'inflight'),
    pending_requests: countTable(host.store.db, 'pending_requests'),
    meta_kv: countTable(host.store.db, 'meta_kv'),
  })
  const snapshotNode = () => ({
    out_events: countTable(node.store.db, 'out_events'),
    active_work: countTable(node.store.db, 'active_work'),
    seen_jobs: countTable(node.store.db, 'seen_jobs'),
    topic_threads: countTable(node.store.db, 'topic_threads'),
  })

  const hostBefore = snapshotHost()
  const nodeBefore = snapshotNode()
  const openBefore = mainOpenCalls

  // 1. Auth & validation guards (unauth 401, archived 409, cross-project 403)
  const unauth = await post('/api/side-question', { projectId: project.id, question: 'hi' }, { auth: false })
  assert.equal(unauth.status, 401)
  const archivedRes = await post('/api/side-question', { projectId: project.id, topicId: archivedTopic.id, question: 'hi' })
  assert.equal(archivedRes.status, 409)
  const mismatchRes = await post('/api/side-question', { projectId: otherProject.id, topicId: topic.id, question: 'hi' })
  assert.equal(mismatchRes.status, 403)

  // 2. Authenticated happy path via POST /api/side-question
  const okRes = await post('/api/side-question', {
    projectId: project.id,
    topicId: topic.id,
    quote: { text: 'selected text', role: 'assistant', entryId: 'e-42' },
    history: [
      { role: 'user', text: 'earlier btw' },
      { role: 'assistant', text: 'earlier answer' },
    ],
    question: 'Explain selected text',
  })
  assert.equal(okRes.status, 200)
  const okJson = (await okRes.json()) as SideQuestionResult
  assert.equal(okJson.ok, true)
  assert.equal(okJson.mode, 'native-fork')
  assert.equal(okJson.answer, 'E2E answer OK')
  assert.equal(okJson.driver, 'codex')
  assert.equal(okJson.model, 'gpt-5.5')
  assert.equal(typeof okJson.durationMs, 'number')

  // Verify topic authorization inherited faithfully by default (NO hidden read-only downgrade!), while ephemeral
  const e2eRpc = readJsonl(rpcLog)
  const forkCall = e2eRpc.find((r) => r.method === 'thread/fork')
  assert.equal(forkCall?.params?.sandbox, undefined)
  assert.equal(forkCall?.params?.approvalPolicy, 'never')
  const turnCall = e2eRpc.find((r) => r.method === 'turn/start')
  assert.equal(turnCall?.params?.sandboxPolicy, undefined)
  assert.equal(turnCall?.params?.permissions, 'danger-full-access')
  assert.equal(turnCall?.params?.approvalPolicy, 'never')

  // Explicit mode: 'read_only' enforces read-only sandbox & on-request approval!
  writeFileSync(rpcLog, '', 'utf8')
  const roRes = await post('/api/side-question', {
    projectId: project.id,
    topicId: topic.id,
    mode: 'read_only',
    question: 'Read-only check',
  })
  assert.equal(roRes.status, 200)
  const roRpc = readJsonl(rpcLog)
  assert.equal(roRpc.find((r) => r.method === 'thread/fork')?.params?.sandbox, 'read-only')
  assert.deepEqual(roRpc.find((r) => r.method === 'turn/start')?.params?.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.equal(roRpc.find((r) => r.method === 'turn/start')?.params?.approvalPolicy, 'on-request')

  // 3. Explicit cancel via POST /api/side-question/cancel
  const cancelId = `sq-cancel-${randomUUID()}`
  const slowReq = post('/api/side-question', {
    projectId: project.id,
    topicId: topic.id,
    question: 'SLOW_HANG explicit cancel',
    cancelId,
  })
  await until(() => existsSync(pidFile))
  const pid1 = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(pid1) && pid1 > 0)

  const cancelRes = await post('/api/side-question/cancel', { cancelId })
  assert.equal(cancelRes.status, 200)
  const cancelJson = (await cancelRes.json()) as { ok: boolean; cancelled: boolean; cancelId: string }
  assert.deepEqual(cancelJson, { ok: true, cancelled: true, cancelId })

  // Explicit node cancel without project/topic context must be rejected (P2-7)
  const badCancel = await post('/api/side-question/cancel', { cancelId: 'unknown-id', node: 'n1' })
  assert.equal(badCancel.status, 400)

  const slowResp = await slowReq
  assert.equal(slowResp.status, 499)
  const slowErr = (await slowResp.json()) as { code?: string; error?: string }
  assert.equal(slowErr.code, 'SIDE_QUESTION_CANCELLED')
  await until(() => !isPidAlive(pid1), 6000)

  // 4. Cooperative client abort via fetch AbortController (res.on('close'))
  rmSync(pidFile, { force: true })
  const ac = new AbortController()
  const abortReq = post(
    '/api/side-question',
    { projectId: project.id, topicId: topic.id, question: 'SLOW_HANG client disconnect' },
    { signal: ac.signal },
  )
  await until(() => existsSync(pidFile))
  const pid2 = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(pid2) && pid2 > 0)

  ac.abort()
  await assert.rejects(() => abortReq)
  await until(() => !isPidAlive(pid2), 6000)
  await delay(50)

  // 5. ZERO DB POLLUTION & zero main-session open() calls!
  assert.equal(mainOpenCalls, openBefore, 'side-question must NEVER call main session open()')
  assert.deepEqual(snapshotHost(), hostBefore, 'host.db must have ZERO writes from side-question!')
  assert.deepEqual(snapshotNode(), nodeBefore, 'node.db must have ZERO writes from side-question!')

  // 6. Offline node returns 409 NODE_OFFLINE (never queued into outbox!)
  await node.close()
  await until(() => !host.hub.live.has('local'))
  const offlineRes = await post('/api/side-question', { projectId: project.id, topicId: topic.id, question: 'Offline?' })
  assert.equal(offlineRes.status, 409)
  const offlineJson = (await offlineRes.json()) as { code?: string }
  assert.equal(offlineJson.code, 'NODE_OFFLINE')
  assert.equal(countTable(host.store.db, 'outbox'), hostBefore.outbox, 'offline side-question must NEVER queue to outbox')
})
