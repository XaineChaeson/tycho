import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import type { InstalledDriver, NativeEvent } from '../src/contracts/native.ts'
import { acpAdapter, normalizeAcpUsage, openACP, probeCli } from '../src/drivers/acp.ts'
import { AGY_TURBO_FLAG, agy, agyAdapter, parseAgyConversations } from '../src/drivers/agy.ts'
import { buildDshMcpPatch, headless } from '../src/drivers/dsh-headless.ts'
import { dsh, dshAdapter, dshCommand, readPersistedDshPermission } from '../src/drivers/dsh.ts'
import { prepareNodeDrivers } from '../src/cli/main.ts'
import { getAdapter } from '../src/drivers/registry.ts'

function writeMockScript(dir: string, name: string, source: string): string {
  const file = join(dir, name)
  writeFileSync(file, source, 'utf8')
  return file
}

function cleanDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

test('ACP projects session/load history replay and passive observe updates without dropping them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-acp-replay-'))

  const mock = writeMockScript(
    dir,
    'acp-replay.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const upd = (sid, update) => send({ method: 'session/update', params: { sessionId: sid, update } });
const configOptions = [
  { id: 'model', name: 'Model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'M1' }, { value: 'm-2', name: 'M2' }] },
  { id: 'thought_level', name: 'Effort', currentValue: 'high', options: [{ value: 'high' }, { value: 'low' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {}, list: {} } } } });
  } else if (method === 'session/list') {
    send({ id, result: { sessions: [{ sessionId: 'hist-1', cwd: p.cwd || process.cwd(), title: 'Replayed Thread', updatedAt: 1735000000 }] } });
  } else if (method === 'session/load') {
    // Stream 2 historical turns BEFORE responding to session/load.
    upd(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First ' } });
    upd(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'question' } });
    upd(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read README', status: 'in_progress' });
    upd(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' });
    upd(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First answer.' } });
    upd(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second question' } });
    upd(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second answer.' } });
    send({ id, result: { sessionId: p.sessionId, configOptions } });
    // After load completes, simulate passive external activity while Tycho is observing (!actor.active).
    setTimeout(() => {
      upd(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'External peer prompt' } });
      upd(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'External peer reply' } });
      upd(p.sessionId, { sessionUpdate: 'turn_complete' });
    }, 30);
  }
});
`,
  )

  const events: NativeEvent[] = []
  let passiveDone = Promise.withResolvers<void>()
  const session = await openACP(
    {
      command: process.execPath,
      cwd: dir,
      thread: 'hist-1',
      signal: AbortSignal.timeout(8000),
    },
    (e) => {
      events.push(e)
      if (e.type === 'answer' && e.text === 'External peer reply') passiveDone.resolve()
    },
    [],
    () => ({ args: [mock] }),
  )
  t.after(async () => {
    await session.close()
    cleanDir(dir)
  })

  // Wait for passive observe event to arrive.
  await passiveDone.promise

  const users = events.filter((e) => e.type === 'user').map((e) => e.text)
  const answers = events.filter((e) => e.type === 'answer').map((e) => e.text)
  const ends = events.filter((e) => e.type === 'end')
  const progress = events.filter((e) => e.type === 'progress')

  assert.deepEqual(users, ['First question', 'Second question', 'External peer prompt'])
  assert.deepEqual(answers, ['First answer.', 'Second answer.', 'External peer reply'])
  assert.equal(ends.length, 3)
  assert.ok(progress.some((p) => p.text === 'Read README'))

  const controls = events.find((e) => e.type === 'controls')?.controls ?? []
  const modelCtrl = controls.find((c) => c.id === 'model')
  const effortCtrl = controls.find((c) => c.id === 'effort')
  assert.equal(modelCtrl?.category, 'model')
  assert.equal(modelCtrl?.actual, 'm-1')
  assert.equal(modelCtrl?.source, 'session')
  assert.equal(effortCtrl?.category, 'effort')
  assert.deepEqual(effortCtrl?.options.map((o) => o.id), ['low', 'high'])

  // Also verify acpAdapter listThreads & previewThread
  const installed: InstalledDriver = { id: 'acp', label: 'ACP', command: process.execPath, args: [mock, 'acp'] }
  const listed = await acpAdapter.listThreads!(installed, dir, 10)
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.id, 'hist-1')
  assert.equal(listed[0]?.title, 'Replayed Thread')

  const preview = await acpAdapter.previewThread!(installed, 'hist-1', dir, 10)
  assert.ok(preview)
  assert.equal(preview.id, 'hist-1')
  assert.equal(preview.turns.length, 4)
  assert.equal(preview.turns[0]?.text, 'First question')
  assert.equal(preview.turns[3]?.text, 'Second answer.')
  assert.equal(preview.controls?.find((c) => c.id === 'model')?.actual, 'm-1')
})

test('ACP handles async notification-based set_config_option, silent ack, and emits durationMs + normalized usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-acp-async-cfg-'))

  const mock = writeMockScript(
    dir,
    'acp-async.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  { id: 'model', name: 'Model', currentValue: 'a', options: [{ value: 'a' }, { value: 'b' }, { value: 'silent' }, { value: 'reject' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: {} } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's-async', configOptions } });
  } else if (method === 'session/set_config_option') {
    // Always respond with empty {} first, then emit async notification (except 'silent').
    send({ id, result: {} });
    if (p.value === 'b') {
      setTimeout(() => {
        configOptions[0].currentValue = 'b';
        send({ method: 'session/update', params: { sessionId: 's-async', update: { sessionUpdate: 'config_option_update', configOptions } } });
      }, 25);
    } else if (p.value === 'reject') {
      setTimeout(() => {
        // Explicitly report unchanged value asynchronously.
        send({ method: 'session/update', params: { sessionId: 's-async', update: { sessionUpdate: 'config_option_update', configOptions } } });
      }, 20);
    }
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 's-async', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + configOptions[0].currentValue } } } });
    send({ id, result: { stopReason: 'end_turn', usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45, cachedContentTokenCount: 30 } } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  const session = await openACP(
    { command: process.execPath, cwd: dir, signal: AbortSignal.timeout(8000) },
    (e) => events.push(e),
    [],
    () => ({ args: [mock] }),
  )
  t.after(async () => {
    await session.close()
    cleanDir(dir)
  })

  // 1. Async notification update succeeds cleanly without throwing.
  await session.send({ id: 't1', text: 'hello', settings: { model: 'b' } })
  const end1 = events.find((e) => e.type === 'end' && e.id === 't1')
  assert.equal(end1?.state, 'completed')
  const detail1 = end1?.detail as Record<string, any>
  assert.equal(typeof detail1.durationMs, 'number')
  assert.ok(detail1.durationMs >= 0)
  assert.equal(detail1.usage?.input, 120)
  assert.equal(detail1.usage?.output, 45)
  assert.equal(detail1.usage?.cached, 30)
  assert.equal(typeof detail1.usage?.durationMs, 'number')

  // 2. Async rejection (notification reports old value) throws cleanly.
  await assert.rejects(() => session.configure({ model: 'reject' }), /原生会话未切换 model/)

  // 3. Silent RPC ack `{}` with no notification succeeds cleanly.
  await session.configure({ model: 'silent' })
  const lastControls = [...events].reverse().find((e) => e.type === 'controls')?.controls
  const modelCtrl = lastControls?.find((c) => c.id === 'model')
  assert.equal(modelCtrl?.current, 'silent')
  assert.equal(modelCtrl?.actual, 'b')
})

test('agyAdapter enforces Turbo confirmation, strict non-inheritance, reset, discovery, and sparse gateway env', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-agy-m1-'))
  const closers: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const close of closers) await close().catch(() => {})
    cleanDir(dir)
  })

  assert.equal(getAdapter('agy'), agyAdapter)
  assert.equal(getAdapter('acp'), acpAdapter)
  assert.equal(getAdapter('dsh'), dshAdapter)

  const makeMockAgy = (supportsTurbo: boolean, version = '1.6.4') =>
    writeMockScript(
      dir,
      `mock-agy-${supportsTurbo ? 'turbo' : 'noturbo'}-${version}.cjs`,
      `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('${version}');
  process.exit(0);
}
if (args[0] === 'login' && args.includes('--status')) {
  console.error('diag: checking oauth');
  console.log('Signed in as Owner.Test@Example.ORG (Google OAuth).');
  process.exit(0);
}
if (args.includes('acp') && args.includes('--help')) {
  console.log('Usage: agy acp [flags]\\n  --stdio\\n${supportsTurbo ? '  --dangerously-skip-permissions  Auto-approve' : ''}');
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'list') {
  console.log('Saved conversations: 1 (total 1.0 MB)\\n\\nID  SIZE  MODIFIED  STATUS  TITLE\\nconv-12345678  1.0 MB  2026-12-25 12:00  idle  Test Conv');
  process.exit(0);
}
const hasTurbo = args.includes('--dangerously-skip-permissions');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  { id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    send({ id, result: { sessionId: p.sessionId || 'agy-t1', configOptions } });
  } else if (method === 'session/set_config_option') {
    configOptions[0].currentValue = p.value;
    send({ id, result: { configOptions } });
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turbo=' + hasTurbo + ';mode=' + configOptions[0].currentValue } } } });
    send({ id, result: { stopReason: 'end_turn', _meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 5 } } } } });
  }
});
`,
    )

  // 1. Static --dangerously-skip-permissions flag in args is forbidden.
  const turboBin = makeMockAgy(true)
  await assert.rejects(
    () =>
      agy(
        { command: process.execPath, args: [turboBin, 'acp', AGY_TURBO_FLAG], cwd: dir, signal: AbortSignal.timeout(5000) },
        () => {},
      ),
    /Turbo/,
  )

  // 2. CLI WITHOUT --dangerously-skip-permissions must NOT advertise turbo or allow it.
  const noTurboBin = makeMockAgy(false)
  const noTurboEvents: NativeEvent[] = []
  const noTurboSession = await agy(
    { command: process.execPath, args: [noTurboBin], cwd: dir, signal: AbortSignal.timeout(8000) },
    (e) => noTurboEvents.push(e),
  )
  closers.push(() => noTurboSession.close())
  const noTurboMode = noTurboEvents.find((e) => e.type === 'controls')?.controls?.find((c) => c.id === 'mode')
  assert.ok(noTurboMode)
  assert.equal(noTurboMode.options.some((o) => o.id === 'turbo'), false)
  assert.equal(noTurboMode.requiresConfirm, undefined)
  await assert.rejects(
    () => noTurboSession.send({ id: 'nt-1', text: 'x', settings: { mode: 'turbo', confirmTurbo: 'true' } }),
    /不支持 Turbo/,
  )

  // 3. CLI WITH --dangerously-skip-permissions: advertise risky/requiresConfirm/warning + strict non-inheritance + reset!
  const turboEvents: NativeEvent[] = []
  const turboSession = await agy(
    {
      command: process.execPath,
      args: [turboBin],
      cwd: dir,
      // Even if topic/session defaults contain mode: 'turbo', startup MUST NOT use Turbo!
      settings: { mode: 'turbo' },
      signal: AbortSignal.timeout(10_000),
    },
    (e) => turboEvents.push(e),
  )
  closers.push(() => turboSession.close())

  const modeCtrl = turboEvents.find((e) => e.type === 'controls')?.controls?.find((c) => c.id === 'mode')
  assert.ok(modeCtrl)
  assert.equal(modeCtrl.requiresConfirm, true)
  assert.ok(modeCtrl.warning?.includes('Turbo'))
  assert.equal(modeCtrl.options.find((o) => o.id === 'turbo')?.risky, true)
  assert.notEqual(modeCtrl.current, 'turbo')

  // Inherited from cfg.settings (no input.settings) -> MUST run with turbo=false.
  await turboSession.send({ id: 'inherit-1', text: 'hi' })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'inherit-1')?.text, 'turbo=false;mode=default')

  // Inherited copy from topic.settings without confirmTurbo -> MUST run with turbo=false.
  await turboSession.send({ id: 'inherit-2', text: 'hi', settings: { mode: 'turbo' } })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'inherit-2')?.text, 'turbo=false;mode=default')

  // Schedule turn even WITH confirmTurbo -> MUST run with turbo=false!
  await turboSession.send({ id: 'timer:rule1:1234', text: 'hi', settings: { mode: 'turbo', confirmTurbo: 'true' } })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'timer:rule1:1234')?.text, 'turbo=false;mode=default')

  // Neutral independent readOnly schedule -> maps cleanly to 'plan' and NEVER activates Turbo!
  await turboSession.send({ id: 'ind-ro-1', text: 'hi', settings: { readOnly: 'true', schedule: 'true', mode: 'turbo', confirmTurbo: 'true' } })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'ind-ro-1')?.text, 'turbo=false;mode=plan')

  // Defensive raw mode: 'read-only' -> maps cleanly to 'plan' instead of throwing unsupported mode!
  await turboSession.send({ id: 'ind-ro-2', text: 'hi', settings: { mode: 'read-only' } })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'ind-ro-2')?.text, 'turbo=false;mode=plan')

  // Explicit per-turn owner opt-in -> runs with turbo=true!
  await turboSession.send({ id: 'owner-turbo', text: 'hi', settings: { mode: 'turbo', confirmTurbo: 'true' } })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'owner-turbo')?.text, 'turbo=true;mode=default')

  // Immediately reset after Turbo turn -> next normal turn runs with turbo=false!
  await turboSession.send({ id: 'after-turbo', text: 'hi', settings: {} })
  assert.equal(turboEvents.find((e) => e.type === 'answer' && e.id === 'after-turbo')?.text, 'turbo=false;mode=default')

  // Retrying the same turn id even with confirmTurbo -> MUST run with turbo=false!
  await turboSession.send({ id: 'owner-turbo', text: 'hi', settings: { mode: 'turbo', confirmTurbo: 'true' } })
  const retryAnswers = turboEvents.filter((e) => e.type === 'answer' && e.id === 'owner-turbo').map((e) => e.text)
  assert.deepEqual(retryAnswers, ['turbo=true;mode=default', 'turbo=false;mode=default'])

  // Direct unconfirmed Turbo opt-in when base did not set turbo -> throws confirmation error!
  const strictSession = await agy(
    { command: process.execPath, args: [turboBin], cwd: dir, settings: {}, signal: AbortSignal.timeout(8000) },
    () => {},
  )
  closers.push(() => strictSession.close())
  await assert.rejects(
    () => strictSession.send({ id: 'unconfirmed', text: 'hi', settings: { mode: 'turbo' } }),
    /confirmTurbo/,
  )

  // 4. configureGateway sets GOOGLE_GEMINI_BASE_URL sparsely without snapshotting process.env.
  const gwBase: InstalledDriver = { id: 'agy-1', label: 'AGY', command: 'agy', env: { CUSTOM_KEEP: '1' } }
  const gwOut = agyAdapter.configureGateway!(gwBase, { id: 'corp-gem', origin: 'https://gem.example.com/v1/', api: 'gemini' })
  assert.equal(gwOut.account, 'corp-gem')
  assert.deepEqual(Object.keys(gwOut.env ?? {}).sort(), ['CUSTOM_KEEP', 'GOOGLE_GEMINI_BASE_URL'])
  assert.equal(gwOut.env?.GOOGLE_GEMINI_BASE_URL, 'https://gem.example.com/v1')
  assert.throws(() => agyAdapter.configureGateway!(gwBase, { id: 'bad', origin: 'https://gem.example.com', api: 'openai-responses' }))

  // 5. signInArgs, parseStatus, discover (>= 1.6.4 vs < 1.6.4), parseAgyConversations.
  assert.deepEqual(agyAdapter.signInArgs!(gwBase), ['login'])
  assert.equal(agyAdapter.signInArgs!(gwOut), undefined)

  const oldBin = makeMockAgy(true, '1.6.3')
  const discOld = await agyAdapter.discover({ id: 'agy', label: 'AGY', command: process.execPath, args: [oldBin] })
  assert.equal(discOld.available, true)
  assert.equal(discOld.version, '1.6.3')
  assert.equal(discOld.login, undefined)

  const discNew = await agyAdapter.discover({ id: 'agy', label: 'AGY', command: process.execPath, args: [turboBin] })
  assert.equal(discNew.available, true)
  assert.equal(discNew.version, '1.6.4')
  // Note: custom script args trigger profile-isolation guard unless args are empty; verify parseStatus directly:
  const parsed = agyAdapter.parseStatus!('diag\nSigned in as Owner.Test@Example.ORG (Google OAuth).\n', 0)
  assert.equal(parsed.login, true)
  assert.equal(parsed.account, 'Owner.Test@E***.ORG')
  assert.ok(parsed.identity)

  const convs = parseAgyConversations(
    'Saved conversations: 1\nID SIZE MODIFIED STATUS TITLE\ne1337f35-9af5-46d0-8f95-b2698951e048  1.9 MB  2026-12-25 17:53  idle  Process GR22\n',
    5,
  )
  assert.equal(convs.length, 1)
  assert.equal(convs[0]?.id, 'e1337f35-9af5-46d0-8f95-b2698951e048')
  assert.equal(convs[0]?.active, false)
  assert.equal(convs[0]?.title, 'Process GR22')
})

test('dshAdapter sticky permission metadata, safe mode reset, headless approval error, zero-secret MCP patch & discovery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-dsh-m1-'))
  const dshHome = join(dir, 'dsh-home')
  mkdirSync(dshHome, { recursive: true })
  const recordFile = join(dir, 'headless-calls.jsonl')

  const mockDsh = writeMockScript(
    dir,
    'mock-dsh.cjs',
    `
const fs = require('node:fs');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('0.2.2-rc.5');
  process.exit(0);
}
if (args.includes('--dump-default-config')) {
  console.log([
    '- id: sandbox-policy',
    '  config:',
    '    mode: !!js process.env.DSH_PERMISSION_MODE',
    '- id: permission',
    '  name: "@deepseek-ai/dsh-permission-presets"',
    '  config:',
    '    presets:',
    '      read-only:',
    '      workspace-write:',
    '      danger-full-access:',
  ].join('\\n'));
  process.exit(0);
}
if (args.includes('headless')) {
  const modeIdx = args.indexOf('--permission-mode');
  const mode = modeIdx >= 0 ? args[modeIdx + 1] : undefined;
  const apIdx = args.indexOf('--approval-policy');
  const approvalPolicy = apIdx >= 0 ? args[apIdx + 1] : undefined;
  const sidIdx = args.indexOf('--session-id');
  const sessionId = sidIdx >= 0 ? args[sidIdx + 1] : 'dsh-s1';
  const patchIdx = args.indexOf('--patch');
  const patchPath = patchIdx >= 0 ? args[patchIdx + 1] : undefined;
  const patchContent = patchPath ? fs.readFileSync(patchPath, 'utf8') : null;
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => input += c);
  process.stdin.on('end', () => {
    fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
      mode, approvalPolicy, sessionId, patchPath, patchContent,
      hasEnvSecret: Object.values(process.env).includes('SUPER_SECRET_GRANT_999'),
    }) + '\\n');
    // Persist sticky permission event to session.v4.jsonl.zstd just like real DSH.
    const sdir = path.join(process.env.DSH_HOME, 'sessions', sessionId);
    fs.mkdirSync(sdir, { recursive: true });
    const rows = [
      { type: 'permission/preset', data: { preset: mode } },
      { type: 'user/message', data: { role: 'user', text: input.trim() } },
      { type: 'assistant/message', data: { role: 'assistant', text: 'done:' + mode } },
    ];
    fs.writeFileSync(path.join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(rows.map((r) => JSON.stringify(r)).join('\\n'))));
    console.log(JSON.stringify({ type: 'session', sessionId }));
    console.log(JSON.stringify({ type: 'status', phase: 'turn_start' }));
    if (input.includes('NEED_APPROVAL')) {
      console.log(JSON.stringify({ type: 'approval_request', tool: 'bash', command: 'rm -rf /' }));
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'final', sessionId, reason: { kind: 'approval_required' } }));
        process.exit(0);
      }, 60);
      return;
    }
    console.log(JSON.stringify({ type: 'text', text: 'done:' + mode }));
    console.log(JSON.stringify({ type: 'final', sessionId, text: 'done:' + mode, reason: { kind: 'completed' }, usage: { inputTokens: 33, outputTokens: 12 } }));
  });
  return;
}
// ACP mode
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [{ id: 'model', name: 'Model', currentValue: 'ds-1', options: [{ value: 'ds-1', name: 'DS1' }] }];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, list: {} } } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    send({ id, result: { sessionId: p.sessionId || 'dsh-s1', configOptions } });
  } else if (method === 'session/close') {
    send({ id, result: {} });
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-ok' } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  // 1. Verify buildDshMcpPatch NEVER puts plaintext secret into YAML.
  const built = buildDshMcpPatch([
    { name: 'tycho', command: process.execPath, args: ['mcp.ts'], env: { TYCHO_MCP_GRANT: 'SUPER_SECRET_GRANT_999' } },
  ])
  assert.equal(built.yaml.includes('SUPER_SECRET_GRANT_999'), false)
  assert.ok(built.yaml.includes('!!js process.env["TYCHO_DSH_MCP_0_0"]'))
  assert.equal(built.secretEnv.TYCHO_DSH_MCP_0_0, 'SUPER_SECRET_GRANT_999')

  // 2. Open DSH session and verify sticky permission metadata.
  const events: NativeEvent[] = []
  const approvalSeen = Promise.withResolvers<void>()
  const session = await dsh(
    {
      command: process.execPath,
      args: [mockDsh],
      cwd: dir,
      env: { ...process.env, DSH_HOME: dshHome },
      mcp: [{ name: 'tycho', command: process.execPath, args: ['bridge.ts'], env: { TYCHO_MCP_GRANT: 'SUPER_SECRET_GRANT_999' } }],
      signal: AbortSignal.timeout(10_000),
    },
    (e) => {
      events.push(e)
      if (e.type === 'status' && e.state === 'approval_blocked') approvalSeen.resolve()
    },
  )
  t.after(async () => {
    await session.close()
    cleanDir(dir)
  })

  const initialMode = events.find((e) => e.type === 'controls')?.controls?.find((c) => c.id === 'mode')
  assert.ok(initialMode)
  assert.equal(initialMode.category, 'permission')
  assert.equal(initialMode.sticky, true)
  assert.equal(initialMode.requiresConfirm, true)
  assert.ok(initialMode.warning?.includes('session.v4.jsonl.zstd'))
  assert.equal(initialMode.options.find((o) => o.id === 'danger-full-access')?.risky, true)

  // 3. Turn 1: switch to danger-full-access -> persists sticky mode & passes MCP secret ONLY via env (zero plaintext in %TEMP%).
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-mcp-')))
  await session.send({ id: 'd1', text: 'bypass turn', settings: { mode: 'danger-full-access' } })
  const afterTmp = readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-mcp-') && !beforeTmp.has(n))
  assert.deepEqual(afterTmp, [], 'dsh-mcp-* temp dir must be cleaned up immediately')

  const calls = existsSync(recordFile)
    ? (await import('node:fs/promises'))
        .readFile(recordFile, 'utf8')
        .then((s) => s.trim().split('\n').map((l) => JSON.parse(l)))
    : Promise.resolve([])
  const firstCall = (await calls)[0]
  assert.equal(firstCall.mode, 'danger-full-access')
  assert.equal(firstCall.approvalPolicy, undefined)
  assert.equal(firstCall.hasEnvSecret, true)
  assert.equal(firstCall.patchContent.includes('SUPER_SECRET_GRANT_999'), false, 'MCP patch file MUST NOT contain plaintext grant')
  assert.equal(existsSync(firstCall.patchPath), false, 'MCP patch file must be removed after exit')

  // Verify end event carries durationMs and normalized usage.
  const end1 = events.find((e) => e.type === 'end' && e.id === 'd1')
  assert.equal(end1?.state, 'completed')
  assert.equal((end1?.detail as any)?.usage?.input, 33)
  assert.equal((end1?.detail as any)?.usage?.output, 12)
  assert.equal(typeof (end1?.detail as any)?.durationMs, 'number')

  // 4. Turn 2: inherit (no mode) -> ACP mode state stays synced to persisted 'danger-full-access'!
  await session.send({ id: 'd2', text: 'inherit turn', settings: {} })
  const afterInheritControls = [...events].reverse().find((e) => e.type === 'controls')?.controls
  const syncedMode = afterInheritControls?.find((c) => c.id === 'mode')
  assert.equal(syncedMode?.current, 'danger-full-access')
  assert.equal(syncedMode?.actual, 'danger-full-access')

  // 5. Turn 3: explicit safe mode reset ('reset') -> passes workspace-write + --approval-policy ask!
  await session.send({ id: 'd3', text: 'reset turn', settings: { mode: 'reset' } })
  const allCalls = (await (await import('node:fs/promises')).readFile(recordFile, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  const resetCall = allCalls[1]
  assert.equal(resetCall.mode, 'workspace-write')
  assert.equal(resetCall.approvalPolicy, 'ask')
  assert.equal(readPersistedDshPermission(dshHome, 'dsh-s1'), 'workspace-write')

  const afterResetControls = [...events].reverse().find((e) => e.type === 'controls')?.controls
  assert.equal(afterResetControls?.find((c) => c.id === 'mode')?.actual, 'workspace-write')

  // 5b. Neutral independent readOnly schedule on DSH maps directly to 'read-only' even if mode='danger-full-access'
  await session.send({ id: 'd3-ro', text: 'readonly schedule', settings: { readOnly: 'true', schedule: 'true', mode: 'danger-full-access' } })
  const roCalls = (await (await import('node:fs/promises')).readFile(recordFile, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  assert.equal(roCalls.at(-1).mode, 'read-only')
  assert.equal(roCalls.at(-1).approvalPolicy, 'ask')

  // 6. Headless approval request emits structured warning + respond() during headless throws structured error (not '申请已失效').
  let respondErr: any
  const approvalTurn = session.send({ id: 'd4', text: 'NEED_APPROVAL', settings: { mode: 'read-only' } })
  await approvalSeen.promise
  try {
    await session.respond!('req-1', 'allow')
  } catch (err) {
    respondErr = err
  }
  await approvalTurn
  assert.ok(respondErr)
  assert.equal(respondErr.code, 'DSH_HEADLESS_NO_INTERACTIVE_APPROVAL')
  assert.notEqual(respondErr.message, '申请已失效')
  assert.ok(events.some((e) => e.type === 'status' && e.state === 'approval_blocked' && (e.detail as any)?.code === 'DSH_HEADLESS_APPROVAL_REQUIRED'))
  assert.equal(events.find((e) => e.type === 'end' && e.id === 'd4')?.state, 'failed')

  // 7. Secret cleanup even when headless spawn fails immediately (e.g. non-existent binary).
  const beforeFailTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-mcp-')))
  await assert.rejects(() =>
    headless(
      {
        command: join(dir, 'does-not-exist-binary'),
        cwd: dir,
        mcp: [{ name: 'tycho', command: 'node', args: [], env: { TYCHO_MCP_GRANT: 'SECRET_ON_FAIL' } }],
        signal: AbortSignal.timeout(3000),
      },
      () => {},
      'dsh-s1',
      { id: 'fail-1', text: 'hi' },
      'read-only',
      new AbortController().signal,
    ),
  )
  const afterFailTmp = readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-mcp-') && !beforeFailTmp.has(n))
  assert.deepEqual(afterFailTmp, [], 'temp dir must be cleaned up even on spawn error')

  // 8. dshAdapter.discover fixes permanent login: undefined!
  const emptyHome = join(dir, 'empty-dsh')
  mkdirSync(emptyHome, { recursive: true })
  const discUnauth = await dshAdapter.discover({
    id: 'dsh',
    label: 'DSH',
    command: process.execPath,
    args: [mockDsh],
    env: { DSH_HOME: emptyHome },
  })
  assert.equal(discUnauth.available, true)
  assert.equal(discUnauth.version, '0.2.2-rc.5')
  assert.equal(discUnauth.login, false)

  writeFileSync(
    join(emptyHome, '.credentials.yaml'),
    'version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: token\n    payload:\n      token: fake-tok\n',
  )
  const discAuth = await dshAdapter.discover({
    id: 'dsh',
    label: 'DSH',
    command: process.execPath,
    args: [mockDsh],
    env: { DSH_HOME: emptyHome },
  })
  assert.equal(discAuth.login, true)

  const discApiKey = await dshAdapter.discover({
    id: 'dsh',
    label: 'DSH',
    command: process.execPath,
    args: [mockDsh],
    env: { DSH_HOME: join(dir, 'nonexistent'), DEEPSEEK_API_KEY: 'sk-test' },
  })
  assert.equal(discApiKey.login, true)

  // 9. dshAdapter.configureGateway (sparse env, never snapshots process.env).
  const gwBase: InstalledDriver = { id: 'dsh-1', label: 'DSH', command: 'dsh' }
  const gwOai = dshAdapter.configureGateway!(gwBase, {
    id: 'ds-gw',
    origin: 'https://api.example.com/v1/',
    api: 'openai-completions',
  })
  assert.deepEqual(Object.keys(gwOai.env ?? {}).sort(), ['DEEPSEEK_BASE_URL', 'OPENAI_BASE_URL'])
  assert.equal(gwOai.env?.OPENAI_BASE_URL, 'https://api.example.com/v1')
  assert.equal(gwOai.account, 'ds-gw')

  const gwAnth = dshAdapter.configureGateway!(gwBase, {
    id: 'anth-gw',
    origin: 'https://anth.example.com',
    api: 'anthropic-messages',
    model: 'claude-compat',
  })
  assert.deepEqual(Object.keys(gwAnth.env ?? {}).sort(), ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'])

  // 10. Local session.v4.jsonl.zstd previewThread works read-only.
  const preview = await dshAdapter.previewThread!(
    { id: 'dsh', label: 'DSH', command: process.execPath, args: [mockDsh], env: { DSH_HOME: dshHome } },
    'dsh-s1',
    dir,
    10,
  )
  assert.ok(preview)
  assert.equal(preview.id, 'dsh-s1')
  assert.equal(preview.controls?.[0]?.sticky, true)
  assert.ok(preview.turns.length >= 2)
})

test('Safe read-only CLI discovery & zero-secret patch checks against local agy / dsh if installed', async (t) => {
  const isoDir = mkdtempSync(join(tmpdir(), 'tycho-readonly-cli-'))
  t.after(() => cleanDir(isoDir))

  // Read-only agy check (if installed)
  const agyVer = await probeCli('agy', ['--version'], undefined, AbortSignal.timeout(5000), isoDir)
  if (agyVer.exit === 0) {
    const info = await agyAdapter.discover({
      id: 'agy',
      label: 'AGY',
      command: 'agy',
      env: { ...process.env, HOME: isoDir, USERPROFILE: isoDir, AGY_DISABLE_AUTO_UPDATE: 'true', AGY_DISABLE_TELEMETRY: 'true' },
    })
    assert.equal(info.available, true)
    assert.ok(info.version, 'agy --version should return semver')
    assert.equal(typeof info.login, 'boolean')
  }

  // Read-only dsh check (strictly isolated DSH_HOME so real ~/.dsh is never touched)
  const dshCfg = dshCommand({ command: 'dsh', cwd: isoDir, signal: AbortSignal.timeout(5000) })
  const dshVer = await probeCli(dshCfg.command, [...(dshCfg.args ?? []), '--version'], dshCfg.env, AbortSignal.timeout(5000), isoDir)
  if (dshVer.exit === 0) {
    const isolatedInfo = await dshAdapter.discover({
      id: 'dsh',
      label: 'DSH',
      command: 'dsh',
      env: { DSH_HOME: isoDir },
    })
    assert.equal(isolatedInfo.available, true)
    assert.ok(isolatedInfo.version, 'dsh --version should return semver')
    assert.equal(isolatedInfo.login, false, 'empty isolated DSH_HOME should report login: false')

    // Verify real DSH parses our zero-secret YAML MCP patch via read-only `--dump-config`!
    const { yaml } = buildDshMcpPatch([
      { name: 'tycho', command: process.execPath, args: ['mcp.ts'], env: { TYCHO_MCP_GRANT: 'DO_NOT_WRITE_TO_DISK' } },
    ])
    const patchFile = join(isoDir, 'mcp.yml')
    writeFileSync(patchFile, yaml, 'utf8')
    const dump = await probeCli(
      dshCfg.command,
      [...(dshCfg.args ?? []), 'headless', '--patch', patchFile, '--dump-config'],
      { ...dshCfg.env, DSH_HOME: isoDir },
      AbortSignal.timeout(8000),
      isoDir,
    )
    assert.equal(dump.exit, 0, `dsh --dump-config failed: ${dump.err}`)
    assert.ok(dump.out.includes('TYCHO_DSH_MCP_0_0'))
    assert.equal(dump.out.includes('DO_NOT_WRITE_TO_DISK'), false)
  }

  // Quick check of normalizeAcpUsage edge cases
  assert.equal(normalizeAcpUsage(null), undefined)
  assert.deepEqual(normalizeAcpUsage({ input_tokens: 5, output_tokens: 8, cache_read_input_tokens: 2 }), {
    input: 5,
    output: 8,
    cached: 2,
  })
})

test('Stage 11B pre-chat probeControls, canSignIn, and prepareNodeDrivers for agy & dsh', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p11-drivers-'))
  t.after(() => cleanDir(dir))

  const mockAgy = writeMockScript(
    dir,
    'mock-agy-p11.cjs',
    `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.5'); process.exit(0); }
if (args.includes('acp') && args.includes('--help')) {
  console.log('Usage: agy acp\\n  --dangerously-skip-permissions  Auto-approve');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('Usage: agy\\n  --mode  Execution mode (accept-edits, auto, plan)');
  process.exit(0);
}
process.exit(0);
`,
  )
  const mockDsh = writeMockScript(
    dir,
    'mock-dsh-p11.cjs',
    `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.2.3'); process.exit(0); }
if (args.includes('--dump-default-config')) {
  console.log([
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
    '- id: sandbox-policy',
    '  config:',
    '    mode: !!js process.env.DSH_PERMISSION_MODE',
    '- id: permission',
    '  name: "@deepseek-ai/dsh-permission-presets"',
    '  config:',
    '    presets:',
    '      read-only:',
    '      workspace-write:',
    '      danger-full-access:',
    '- id: acp',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-v4-flash',
  ].join('\\n'));
  process.exit(0);
}
process.exit(0);
`,
  )

  const agyDisc = await agyAdapter.discover({ id: 'agy', label: 'AGY', adapter: 'agy', command: process.execPath, args: [mockAgy] })
  assert.equal(agyDisc.canSignIn, true)
  const agyMode = agyDisc.controls?.find((c) => c.id === 'mode')
  assert.ok(agyMode)
  assert.equal(agyMode.source, 'catalog')
  assert.equal(agyMode.actual, undefined)
  assert.equal(agyMode.requiresConfirm, true)
  assert.deepEqual(agyMode.options.map((o) => o.id), ['accept-edits', 'auto', 'plan', 'turbo'])
  assert.equal(agyMode.options.find((o) => o.id === 'turbo')?.risky, true)
  assert.deepEqual(await agyAdapter.probeControls!({ id: 'agy', label: 'AGY', command: process.execPath, args: [mockAgy] }), agyDisc.controls)
  const agyGw = await agyAdapter.discover({ id: 'agy-gw', label: 'AGY GW', command: process.execPath, args: [mockAgy], gateway: { id: 'g', origin: 'https://g.example', api: 'gemini' } })
  assert.equal(agyGw.canSignIn, false)

  const dshDisc = await dshAdapter.discover({ id: 'dsh', label: 'DSH', adapter: 'dsh', command: process.execPath, args: [mockDsh], env: { DSH_HOME: dir } })
  assert.equal(dshDisc.canSignIn, false)
  const dshModels = dshDisc.controls?.find((c) => c.id === 'model')
  const dshMode = dshDisc.controls?.find((c) => c.id === 'mode')
  assert.deepEqual(dshModels?.options.map((o) => o.id), ['deepseek-v4-flash', 'deepseek-flash'])
  assert.equal(dshModels?.source, 'catalog')
  assert.equal(dshMode?.sticky, true)
  assert.equal(dshMode?.source, 'catalog')
  assert.equal(dshMode?.options.find((o) => o.id === 'danger-full-access')?.risky, true)
  assert.ok(dshMode?.warning?.includes('session.v4.jsonl.zstd'))

  const prepared = await prepareNodeDrivers([
    { id: 'agy-1', label: 'AGY', adapter: 'agy', command: process.execPath, args: [mockAgy] },
    { id: 'dsh-1', label: 'DSH', adapter: 'dsh', command: process.execPath, args: [mockDsh], env: { DSH_HOME: dir } },
  ], dir)
  assert.equal(prepared[0]?.canSignIn, true)
  assert.ok(prepared[0]?.controls?.some((c) => c.id === 'mode'))
  assert.equal(typeof prepared[0]?.updatePlan?.supported, 'boolean')
  assert.equal(prepared[1]?.canSignIn, false)
  assert.ok(prepared[1]?.controls?.some((c) => c.id === 'model'))
  assert.ok(prepared[1]?.controls?.some((c) => c.id === 'mode'))
  assert.equal(typeof prepared[1]?.updatePlan?.supported, 'boolean')
})
