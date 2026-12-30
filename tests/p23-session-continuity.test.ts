import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Control, Entry } from '../src/contracts/api.ts'
import type { NativeEvent, Open } from '../src/contracts/native.ts'
import { isBeforeDispatchError, markBeforeDispatch, openACP } from '../src/drivers/acp.ts'
import { agy } from '../src/drivers/agy.ts'
import { extractTurnFiles } from '../src/web/components/chat/remote-file-helpers.ts'
import { reduceTimeline, type NormalizedStep } from '../src/web/components/chat/timeline-model.ts'
import { translator } from '../src/web/i18n.ts'
import { foldLiveControls, mergeLiveControls } from '../src/web/lib/capabilities.ts'
import { rig, until } from './rig.ts'

function writeMock(dir: string, name: string, source: string): string {
  const file = join(dir, name)
  writeFileSync(file, source, 'utf8')
  return file
}

function cleanDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
}

test('1a. ACP connect() waits briefly for delayed config_option_update on session/load and resolves immediately', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p23-delayed-'))
  let session: Awaited<ReturnType<typeof openACP>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    cleanDir(dir)
  })

  const mock = writeMock(
    dir,
    'delayed-cfg.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const modeOnly = [{ id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }];
const full = [
  ...modeOnly,
  { id: 'model', name: 'Model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'M1' }, { value: 'm-2', name: 'M2' }] },
  { id: 'thought_level', name: 'Effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
  } else if (method === 'session/load') {
    send({ id, result: { sessionId: p.sessionId, configOptions: modeOnly } });
    setTimeout(() => {
      send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: full } } });
    }, 50);
  } else if (method === 'session/set_config_option') {
    const f = full.find((x) => x.id === p.configId);
    if (f) f.currentValue = p.value;
    send({ id, result: { configOptions: full } });
  } else if (method === 'session/prompt') {
    const text = 'delayed:' + full[1].currentValue + ':' + full[2].currentValue;
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  let spawns = 0
  const startedAt = Date.now()
  session = await openACP(
    {
      command: process.execPath,
      cwd: dir,
      thread: 'existing-delayed',
      settings: { model: 'm-2', effort: 'high' },
      signal: AbortSignal.timeout(8000),
    },
    (e) => events.push(e),
    [],
    () => {
      spawns++
      return { args: [mock] }
    },
  )

  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 750, `Expected immediate resolution after config_option_update, took ${elapsed}ms`)
  assert.equal(spawns, 1)

  const controls = events.find((e) => e.type === 'controls')?.controls ?? []
  assert.ok(controls.some((c) => c.id === 'model'))
  assert.ok(controls.some((c) => c.id === 'effort'))

  await session.send({ id: 'u-delayed', text: 'hello', settings: { model: 'm-2', effort: 'high' } })
  assert.equal(spawns, 1, 'Should not need reconnect when delayed update already populated model & effort')
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'u-delayed')?.text, 'delayed:m-2:high')
})

test('1b. ACP cold-load returning [mode] only self-heals transparently on reconnect with zero user error', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p23-heal-'))
  let session: Awaited<ReturnType<typeof openACP>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    cleanDir(dir)
  })
  const counterFile = join(dir, 'loads.txt')

  const mock = writeMock(
    dir,
    'self-heal.cjs',
    `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const counterFile = ${JSON.stringify(counterFile)};
const modeOnly = [{ id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }];
const full = [
  ...modeOnly,
  { id: 'model', name: 'Model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'M1' }, { value: 'gemini-neon', name: 'Gemini Neon' }] },
  { id: 'thought_level', name: 'Effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'xhigh' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
  } else if (method === 'session/load') {
    const prev = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0;
    const next = prev + 1;
    fs.writeFileSync(counterFile, String(next), 'utf8');
    send({ id, result: { sessionId: p.sessionId, configOptions: next === 1 ? modeOnly : full } });
  } else if (method === 'session/set_config_option') {
    const f = full.find((x) => x.id === p.configId);
    if (f) f.currentValue = p.value;
    send({ id, result: { configOptions: full } });
  } else if (method === 'session/prompt') {
    const text = 'healed:' + full[1].currentValue + ':' + full[2].currentValue;
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  let spawns = 0
  session = await openACP(
    {
      command: process.execPath,
      cwd: dir,
      thread: 'cold-thread-1',
      signal: AbortSignal.timeout(10_000),
    },
    (e) => events.push(e),
    [],
    () => {
      spawns++
      return { args: [mock] }
    },
  )

  assert.equal(spawns, 1)
  // First send triggers ONE transparent reconnect, applies model + effort, and succeeds with ZERO error!
  await session.send({ id: 'u-heal-1', text: 'continue', settings: { model: 'gemini-neon', effort: 'xhigh' } })

  assert.equal(spawns, 2)
  assert.equal(Number(readFileSync(counterFile, 'utf8')), 2)
  assert.equal(events.some((e) => e.type === 'error'), false)
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'u-heal-1')?.text, 'healed:gemini-neon:xhigh')
  assert.equal(events.find((e) => e.type === 'end' && e.id === 'u-heal-1')?.state, 'completed')
})

test('2. ACP resumed session still omitting model after reconnect proceeds gracefully without blocking conversation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p23-omit-'))
  let session: Awaited<ReturnType<typeof openACP>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    cleanDir(dir)
  })

  const mock = writeMock(
    dir,
    'always-mode-only.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const modeOnly = [{ id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
  } else if (method === 'session/load') {
    send({ id, result: { sessionId: p.sessionId, configOptions: modeOnly } });
  } else if (method === 'session/prompt') {
    const promptText = p.prompt?.[0]?.text || '';
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued:' + promptText } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  let spawns = 0
  session = await openACP(
    {
      command: process.execPath,
      cwd: dir,
      thread: 'legacy-thread-9',
      signal: AbortSignal.timeout(10_000),
    },
    (e) => events.push(e),
    [],
    () => {
      spawns++
      return { args: [mock] }
    },
  )

  // Turn 1: tries ONE reconnect, still sees no model/effort, gracefully sends session/prompt anyway!
  await session.send({ id: 'u-omit-1', text: 'turn1', settings: { model: 'gemini-neon', effort: 'xhigh' } })
  assert.equal(spawns, 2)
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'u-omit-1')?.text, 'continued:turn1')
  assert.equal(events.find((e) => e.type === 'end' && e.id === 'u-omit-1')?.state, 'completed')

  // Turn 2: does NOT repeatedly kill/respawn the healthy process on every subsequent turn!
  await session.send({ id: 'u-omit-2', text: 'turn2', settings: { model: 'gemini-neon', effort: 'xhigh' } })
  assert.equal(spawns, 2)
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'u-omit-2')?.text, 'continued:turn2')
})

test('3. Invalid model option throws beforeDispatch=true -> node.ts emits state=failed (not unconfirmed) and evicts handle', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p23-invalid-'))
  const closers: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const fn of closers) await fn().catch(() => {})
    cleanDir(dir)
  })

  const mock = writeMock(
    dir,
    'explicit-models.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  { id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
  { id: 'model', name: 'Model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'M1' }, { value: 'm-2', name: 'M2' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
  } else if (method === 'session/new' || method === 'session/load') {
    send({ id, result: { sessionId: p.sessionId || 'explicit-thread-1', configOptions } });
  } else if (method === 'session/set_config_option') {
    const f = configOptions.find((x) => x.id === p.configId);
    if (f) f.currentValue = p.value;
    send({ id, result: { configOptions } });
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + configOptions[1].currentValue } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  // Direct driver assertion: beforeDispatch flag is strictly set
  const directEvents: NativeEvent[] = []
  const direct = await openACP(
    { command: process.execPath, cwd: dir, thread: 'explicit-thread-1', signal: AbortSignal.timeout(8000) },
    (e) => directEvents.push(e),
    [],
    () => ({ args: [mock] }),
  )
  closers.push(() => direct.close())
  await assert.rejects(
    () => direct.send({ id: 'bad-direct', text: 'hi', settings: { model: 'nonexistent-model' } }),
    (err: unknown) => {
      assert.equal(isBeforeDispatchError(err), true)
      assert.match((err as Error).message, /当前原生会话不支持 model = nonexistent-model/)
      return true
    },
  )

  // Also verify agy unsupported Turbo marks beforeDispatch: true
  const noTurboMock = writeMock(
    dir,
    'no-turbo-agy.cjs',
    `
const args = process.argv.slice(2);
if (args.includes('acp') && args.includes('--help')) { console.log('Usage: agy acp --stdio'); process.exit(0); }
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { agentCapabilities: {} } });
  else if (method === 'session/new') send({ id, result: { sessionId: 'nt-1', configOptions: [] } });
});
`,
  )
  const agySess = await agy({ command: process.execPath, args: [noTurboMock], cwd: dir, signal: AbortSignal.timeout(8000) }, () => {})
  closers.push(() => agySess.close())
  await assert.rejects(
    () => agySess.send({ id: 'nt-bad', text: 'hi', settings: { mode: 'turbo' } }),
    (err: unknown) => isBeforeDispatchError(err) && /不支持 Turbo/.test((err as Error).message),
  )

  // Full Host <-> Node stratification check: failed (NOT unconfirmed) + dead handle evicted + next valid send rebuilds cleanly
  let openCount = 0
  let closedCount = 0
  const openDriver: Open = async (cfg, emit) => {
    openCount++
    const sess = await openACP(cfg, emit, [], () => ({ args: [mock] }))
    return {
      ...sess,
      async close() {
        closedCount++
        await sess.close()
      },
    }
  }

  const r = await rig([{ id: 'acp-check', command: process.execPath, label: 'ACP Check', open: openDriver }], undefined, { assets: dir })
  closers.push(() => r.close())

  const topic = await r.create('invalid-model-stratification')
  const bad = await r.send(topic, 'first bad send', 'req-bad-1', { model: 'nonexistent-model' })

  const failedEntry = await until(async () => {
    const rows = await r.entries(topic)
    return rows.find((e) => e.type === 'status' && e.id === bad.id)
  })
  assert.equal(failedEntry.state, 'failed', 'Pre-dispatch error must emit state=failed, never unconfirmed')
  assert.match(failedEntry.text || '', /当前原生会话不支持 model = nonexistent-model/)

  // Verify the broken/degraded native handle was marked dead and evicted immediately in finally
  await until(() => closedCount >= 1)
  const nodeSession = r.node.sessions.get(topic.id)
  assert.equal(nodeSession?.native, undefined, 'Pre-dispatch error must evict activeSession.native so next turn rebuilds cleanly')
  assert.equal(openCount, 1)

  // Next send with valid model cleanly opens a brand-new handle (openCount === 2) and succeeds!
  const good = await r.send(topic, 'valid retry', 'req-good-2', { model: 'm-2' })
  const rows = await until(async () => {
    const list = await r.entries(topic)
    return list.some((e) => e.type === 'end' && e.id === good.id && e.state === 'completed') ? list : null
  })
  assert.equal(openCount, 2)
  assert.equal(rows.find((e) => e.type === 'answer' && e.id === good.id)?.text, 'ok:m-2')
})

test('4. Mid-session/prompt crash is NOT beforeDispatch -> node.ts emits state=unconfirmed with no blind replay', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p23-midcrash-'))
  let r: Awaited<ReturnType<typeof rig>> | undefined
  t.after(async () => {
    await r?.close().catch(() => {})
    cleanDir(dir)
  })
  const promptCountFile = join(dir, 'prompts.txt')

  const mock = writeMock(
    dir,
    'mid-crash.cjs',
    `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const countFile = ${JSON.stringify(promptCountFile)};
const configOptions = [
  { id: 'model', name: 'Model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'M1' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
  } else if (method === 'session/new' || method === 'session/load') {
    send({ id, result: { sessionId: p.sessionId || 'crash-thread-1', configOptions } });
  } else if (method === 'session/prompt') {
    const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
    fs.writeFileSync(countFile, String(n), 'utf8');
    // Crash mid-turn AFTER session/prompt has been dispatched!
    process.stderr.write('simulated mid-turn segfault\\n');
    process.exit(1);
  }
});
`,
  )

  const openDriver: Open = (cfg, emit) => openACP(cfg, emit, [], () => ({ args: [mock] }))
  r = await rig([{ id: 'acp-crash', command: process.execPath, label: 'ACP Crash', open: openDriver }], undefined, { assets: dir })

  const topic = await r.create('mid-prompt-crash')
  const sent = await r.send(topic, 'trigger mid-turn crash', 'req-crash-1', { model: 'm-1' })

  const statusEntry = await until(async () => {
    const rows = await r.entries(topic)
    return rows.find((e) => e.type === 'status' && e.id === sent.id)
  })
  assert.equal(statusEntry.state, 'unconfirmed', 'Mid-prompt crash MUST stay honest unconfirmed')
  assert.match(statusEntry.text || '', /原生程序已退出/)
  assert.equal(Number(readFileSync(promptCountFile, 'utf8')), 1, 'Must never blind-replay after session/prompt dispatch')
  assert.equal(isBeforeDispatchError(markBeforeDispatch(Error('x'))), true)
  assert.equal(isBeforeDispatchError(Error('y')), false)
})

test('5. extractTurnFiles disambiguates duplicate basenames by shortest unique parent path segment', () => {
  const mkRead = (key: string, path: string): NormalizedStep => ({
    key,
    kind: 'read',
    status: 'completed',
    verb: '读取',
    rawText: path,
    detail: { Path: path },
    startedAt: 1,
  })

  // Case A: 4x SKILL.md under distinct skill folders + 1 unique sibling
  const skills = extractTurnFiles(
    [
      mkRead('s1', 'C:\\Users\\alice\\.agents\\skills\\ego-browser\\SKILL.md'),
      mkRead('s2', 'C:\\Users\\alice\\.agents\\skills\\impeccable\\SKILL.md'),
      mkRead('s3', 'C:\\Users\\alice\\.agents\\skills\\ui-visual-gate\\SKILL.md'),
      mkRead('s4', 'C:\\Users\\alice\\.agents\\skills\\docs-architect\\SKILL.md'),
      mkRead('s5', 'C:\\Users\\alice\\repo\\README.md'),
    ],
    '',
  )
  assert.deepEqual(
    skills.map((f) => f.name),
    [
      'ego-browser/SKILL.md',
      'impeccable/SKILL.md',
      'ui-visual-gate/SKILL.md',
      'docs-architect/SKILL.md',
      'README.md',
    ],
  )

  // Case B: 2x read_wiki.json sharing immediate parent directory + 1 with distinct immediate parent
  const nested = extractTurnFiles(
    [],
    [
      'See [a](D:/work/alpha/config/read_wiki.json)',
      'and [b](D:/work/beta/config/read_wiki.json)',
      'and [c](D:/work/gamma/fixtures/read_wiki.json)',
    ].join(' '),
  )
  assert.deepEqual(
    nested.map((f) => f.name),
    [
      'alpha/config/read_wiki.json',
      'beta/config/read_wiki.json',
      'fixtures/read_wiki.json',
    ],
  )

  // Case C: Case-insensitive basename collision (Readme.md vs README.md)
  const mixedCase = extractTurnFiles(
    [],
    'Compare [one](packages/core/Readme.md) and [two](packages/cli/README.md).',
  )
  assert.deepEqual(
    mixedCase.map((f) => f.name),
    ['core/Readme.md', 'cli/README.md'],
  )

  // Case D: No duplicates -> bare basenames preserved untouched
  const unique = extractTurnFiles(
    [],
    'Edited [a](src/web/ChatView.tsx) and [b](src/web/Timeline.tsx).',
  )
  assert.deepEqual(
    unique.map((f) => f.name),
    ['ChatView.tsx', 'Timeline.tsx'],
  )
})

test('6. mergeLiveControls / foldLiveControls honor explicit empty controls: [] reset on driver switch while keeping same-driver partial merges', () => {
  const agyModel: Control = {
    id: 'model', label: '模型', category: 'model', current: 'gemini-neon',
    options: [{ id: 'gemini-neon', label: 'Gemini Neon' }],
  }
  const agyEffort: Control = {
    id: 'effort', label: '推理强度', category: 'effort', current: 'high',
    options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
  }
  const agyMode: Control = {
    id: 'mode', label: '模式', category: 'mode', current: 'default',
    options: [{ id: 'default', label: 'Default' }],
  }
  const codexModel: Control = {
    id: 'model', label: '模型', category: 'model', current: 'gpt-4o',
    options: [{ id: 'gpt-4o', label: 'GPT-4o', meta: { efforts: [] } }],
  }
  const codexApproval: Control = {
    id: 'approvalPolicy', label: '审批', category: 'permission', current: 'on-request',
    options: [{ id: 'on-request', label: 'On Request' }],
  }
  const agyFull = [agyModel, agyEffort, agyMode]
  const codexNoEffort = [codexModel, codexApproval]

  // Explicit empty array is a hard reset marker — never resurrects stale fallbacks
  assert.deepEqual(mergeLiveControls([], agyFull), [])

  // Partial same-driver update (e.g. cold ACP session/load emitting [mode] only) preserves model & effort
  const partialMerged = mergeLiveControls([agyMode], agyFull)
  assert.deepEqual(partialMerged.map((c) => c.id), ['mode', 'model', 'effort'])
  assert.equal(partialMerged.find((c) => c.id === 'model')?.current, 'gemini-neon')
  assert.equal(partialMerged.find((c) => c.id === 'effort')?.current, 'high')

  // History fold across topic.rebind (agy -> controls: [] -> codex without effort) never leaks agy controls
  const afterRebindHistory = foldLiveControls(
    [
      { type: 'controls', controls: agyFull },
      { type: 'controls', controls: [] },
      { type: 'controls', controls: codexNoEffort },
    ],
    agyFull,
  )
  assert.deepEqual(afterRebindHistory?.map((c) => c.id), ['model', 'approvalPolicy'])
  assert.equal(afterRebindHistory?.find((c) => c.id === 'model')?.current, 'gpt-4o')

  // Reconnect/delta batch containing only the reset marker clears stale liveControls
  assert.deepEqual(foldLiveControls([{ type: 'controls', controls: [] }], agyFull), [])

  // Reconnect/delta batch with partial [mode] and NO reset marker keeps same-driver prev model & effort
  const afterPartialDelta = foldLiveControls([{ type: 'controls', controls: [agyMode] }], agyFull)
  assert.deepEqual(afterPartialDelta?.map((c) => c.id), ['mode', 'model', 'effort'])
})

test('7. reduceTimeline avoids duplicate callout for user-bound pre-dispatch failed status while preserving orphan failure callouts', () => {
  const tr = translator('zh-CN')
  const base = (seq: number, patch: Partial<Entry>): Entry => ({
    seq, time: 1000 + seq * 10, topic: 't1', type: 'status', ...patch,
  })

  // User-bound pre-dispatch failed status: receipt lives on UserMessageItem, NO duplicate callout banner
  const bound = reduceTimeline(
    [
      base(1, { type: 'user', id: 'u-fail-1', text: '测试失败消息' }),
      base(2, { type: 'status', id: 'u-fail-1', state: 'failed', text: '当前原生会话不支持 model = invalid-x' }),
    ],
    null,
    tr,
  )
  assert.equal(bound.items.length, 1)
  assert.equal(bound.items[0]?.kind, 'user')
  assert.deepEqual(bound.items[0]?.receipt, {
    state: 'failed',
    text: '当前原生会话不支持 model = invalid-x',
  })
  assert.equal(bound.items.some((i) => i.kind === 'callout'), false)

  // Orphan / turn-less failed statuses (no id or unknown id) still emit a standalone CalloutBanner
  const orphan = reduceTimeline(
    [
      base(1, { type: 'status', state: 'failed', text: '无归属失败' }),
      base(2, { type: 'status', id: 'unknown-msg', state: 'failed', text: '孤儿消息失败' }),
      base(3, { type: 'user', id: 'u-block-1', text: '需要审批' }),
      base(4, { type: 'status', id: 'u-block-1', state: 'approval_blocked', text: '等待审批放行' }),
    ],
    null,
    tr,
  )
  const callouts = orphan.items.filter((i) => i.kind === 'callout')
  assert.equal(callouts.length, 3)
  assert.deepEqual(
    callouts.map((c) => ({ tone: c.tone, title: c.title })),
    [
      { tone: 'danger', title: '无归属失败' },
      { tone: 'danger', title: '孤儿消息失败' },
      { tone: 'warning', title: '等待审批放行' },
    ],
  )
})

test('8. ACP configure() does not trigger a redundant back-to-back second connect() when launch mode switch just connected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p23-nb1-'))
  let session: Awaited<ReturnType<typeof openACP>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    cleanDir(dir)
  })

  const mock = writeMock(
    dir,
    'no-effort-mode-switch.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  { id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'turbo', name: 'Turbo' }] },
  { id: 'model', name: 'Model', category: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'M1' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
  } else if (method === 'session/load') {
    send({ id, result: { sessionId: p.sessionId, configOptions } });
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode-switched-ok' } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  let spawns = 0
  session = await openACP(
    {
      command: process.execPath,
      cwd: dir,
      thread: 'resumed-no-effort',
      signal: AbortSignal.timeout(10_000),
    },
    (e) => events.push(e),
    [{ id: 'turbo', label: 'Turbo' }],
    (launchMode) => {
      spawns++
      return { args: [mock, ...(launchMode ? [`--${launchMode}`] : [])] }
    },
  )

  assert.equal(spawns, 1)
  // Switching mode to 'turbo' reconnects via (!child || mode !== processMode); even though effort is omitted,
  // configure() MUST NOT immediately run a second back-to-back connect() in the same turn!
  await session.send({ id: 'u-nb1', text: 'run turbo', settings: { mode: 'turbo', model: 'm-1', effort: 'high' } })
  assert.equal(spawns, 2, 'Expected exactly 1 reconnect for mode switch, not 2 back-to-back connects')
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'u-nb1')?.text, 'mode-switched-ok')
})
