import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { InstalledDriver, NativeEvent } from '../src/contracts/native.ts'
import { claude, claudeAdapter, open } from '../src/drivers/claude.ts'

const MOCK_HELP_AND_SESSION = String.raw`
const fs = require('node:fs')
const readline = require('node:readline')
const argv = process.argv.slice(1)
const send = (v) => console.log(JSON.stringify(v))
const flag = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

if (argv.includes('--help')) {
  console.log([
    'Usage: claude [options]',
    '  --permission-mode <mode>  Permission mode (choices: "default", "plan", "acceptEdits", "bypassPermissions")',
    '  --effort <level>          Effort level (choices: "high", "low", "medium")',
  ].join('\n'))
  process.exit(0)
}

let currentMode = flag('--permission-mode') || 'default'
let currentModel = flag('--model') || 'claude-sonnet-4-5'
const currentEffort = flag('--effort') || ''
const resumeId = flag('--resume') || ''
const mcpConfigPath = flag('--mcp-config') || ''
const sessionId = resumeId || 'claude-sess-' + process.pid
const controlLog = []
let lastPermissionReply = null
let activeCancelMode = ''

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request') {
    const req = m.request || {}
    controlLog.push(req)
    if (req.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          request_id: m.request_id,
          subtype: 'success',
          response: {
            models: [
              { value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5', description: 'Fast', supportedEffortLevels: ['high', 'low', 'medium'] },
              { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'Deep', supportedEffortLevels: ['low', 'medium', 'high'] },
            ],
          },
        },
      })
      return
    }
    if (req.subtype === 'set_permission_mode') {
      if (process.env.MOCK_REJECT_DYNAMIC === '1') {
        send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'error', error: 'unsupported' } })
        return
      }
      currentMode = req.mode
      send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: { permissionMode: currentMode } } })
      return
    }
    if (req.subtype === 'set_model') {
      if (process.env.MOCK_REJECT_DYNAMIC === '1') {
        send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'error', error: 'unsupported' } })
        return
      }
      currentModel = req.model
      send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: { model: currentModel } } })
      return
    }
    if (req.subtype === 'interrupt') {
      if (activeCancelMode === 'exit-0') process.exit(0)
      if (activeCancelMode === 'exit-1') process.exit(1)
      send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } })
      send({ type: 'result', session_id: sessionId, subtype: 'error_during_execution', is_error: true, result: '' })
      return
    }
    return
  }

  if (m.type === 'control_response') {
    lastPermissionReply = m.response.response
    send({
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      result: JSON.stringify(lastPermissionReply),
    })
    return
  }

  if (m.type === 'user') {
    const text = (m.message && m.message.content && m.message.content[0] && m.message.content[0].text) || ''
    send({ type: 'system', subtype: 'init', session_id: sessionId, permissionMode: currentMode, model: currentModel, effortLevel: currentEffort || undefined })

    if (text === 'ask-permissions') {
      send({
        type: 'control_request',
        request_id: 'perm-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_use_id: 'tu-bash-1',
          decision_reason: 'Run test command',
          input: { command: 'npm test' },
          permission_suggestions: [
            { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'session' },
            { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
          ],
        },
      })
      return
    }

    if (text === 'multi-block') {
      send({
        type: 'assistant',
        session_id: sessionId,
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            { type: 'text', text: 'First analysis block.' },
            { type: 'tool_use', id: 'tu-read', name: 'Read', input: { file_path: 'a.ts' } },
          ],
        },
      })
      send({ type: 'user', session_id: sessionId, tool_use_result: { stdout: 'file-contents' } })
      send({
        type: 'assistant',
        session_id: sessionId,
        message: {
          id: 'msg-2',
          role: 'assistant',
          content: [
            { type: 'text', text: 'Second section.' },
            { type: 'text', text: 'Third final summary.' },
          ],
        },
      })
      send({
        type: 'result',
        session_id: sessionId,
        subtype: 'success',
        result: 'Third final summary.',
        duration_ms: 420,
        total_cost_usd: 0.012,
        usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 30, cache_creation_input_tokens: 15 },
      })
      return
    }

    if (text === 'stream-multi') {
      send({ type: 'stream_event', session_id: sessionId, event: { delta: { type: 'text_delta', text: 'Alpha ' } } })
      send({ type: 'stream_event', session_id: sessionId, event: { delta: { type: 'text_delta', text: 'block.' } } })
      send({ type: 'assistant', session_id: sessionId, message: { id: 'sm-1', role: 'assistant', content: [{ type: 'text', text: 'Alpha block.' }] } })
      send({ type: 'assistant', session_id: sessionId, message: { id: 'sm-1', role: 'assistant', content: [{ type: 'text', text: 'Alpha block.' }] } })
      send({ type: 'stream_event', session_id: sessionId, event: { delta: { type: 'text_delta', text: 'Beta block.' } } })
      send({ type: 'assistant', session_id: sessionId, message: { id: 'sm-2', role: 'assistant', content: [{ type: 'text', text: 'Beta block.' }] } })
      send({ type: 'result', session_id: sessionId, subtype: 'success', result: 'Beta block.' })
      return
    }

    if (text.startsWith('cancel-')) {
      activeCancelMode = text.slice('cancel-'.length)
      send({ type: 'stream_event', session_id: sessionId, event: { delta: { type: 'text_delta', text: 'Working...' } } })
      return
    }

    if (text === 'inspect-mcp') {
      const fileContent = mcpConfigPath ? fs.readFileSync(mcpConfigPath, 'utf8') : ''
      send({
        type: 'result',
        session_id: sessionId,
        subtype: 'success',
        result: JSON.stringify({
          mcpConfigPath,
          fileContent,
          envGrant: process.env.TYCHO_MCP_GRANT || null,
          envOtherSecret: process.env.CUSTOM_API_TOKEN || null,
        }),
      })
      return
    }

    send({
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      result: JSON.stringify({
        pid: process.pid,
        mode: currentMode,
        model: currentModel,
        effort: currentEffort,
        resume: resumeId,
        controls: controlLog.map((c) => c.subtype),
      }),
    })
  }
})
`

test('exports preserve claude and claudeAdapter contract', () => {
  assert.equal(claude, open)
  assert.equal(claudeAdapter.id, 'claude')
  assert.equal(claudeAdapter.open, open)
  assert.deepEqual(claudeAdapter.signInArgs?.({ id: 'claude', label: 'Claude', command: 'claude' }), ['auth', 'login'])
  assert.equal(
    claudeAdapter.signInArgs?.({
      id: 'claude',
      label: 'Claude',
      command: 'claude',
      gateway: { id: 'gw', origin: 'https://gw.example' },
    }),
    undefined,
  )
  assert.deepEqual(
    claudeAdapter.signInArgs?.({ id: 'claude', label: 'Claude', command: 'claude', loginArgs: ['auth', 'login', '--sso'] }),
    ['auth', 'login', '--sso'],
  )
})

test('preserves native permission_suggestions and replies with updatedPermissions', async (t) => {
  const events: NativeEvent[] = []
  let reqWait = Promise.withResolvers<NativeEvent>()
  const session = await open(
    { command: process.execPath, args: ['-e', MOCK_HELP_AND_SESSION, '--'], cwd: process.cwd(), signal: AbortSignal.timeout(10000) },
    (e) => {
      events.push(e)
      if (e.type === 'request') reqWait.resolve(e)
    },
  )
  t.after(() => session.close())

  // 1. Choose addRules suggestion -> sends updatedPermissions
  const turn1 = session.send({ id: 'p1', text: 'ask-permissions' })
  const req1 = await reqWait.promise
  assert.equal(req1.options?.length, 4)
  assert.deepEqual(
    req1.options?.map((o) => o.id),
    ['allow', 'allow_suggestion_0', 'allow_suggestion_1', 'deny'],
  )
  assert.match(req1.options![1].label, /Bash\(npm test:\*\)/)
  assert.match(req1.options![2].label, /acceptEdits/)
  assert.equal((req1.detail as any).permission_suggestions.length, 2)

  await session.respond!(req1.request!, 'allow_suggestion_0')
  await turn1
  const ans1 = JSON.parse(events.filter((e) => e.type === 'answer').at(-1)!.text!)
  assert.equal(ans1.behavior, 'allow')
  assert.equal(ans1.toolUseID, 'tu-bash-1')
  assert.deepEqual(ans1.updatedPermissions, [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'session' },
  ])

  // 2. Choose setMode suggestion -> sends updatedPermissions and updates live mode control
  reqWait = Promise.withResolvers<NativeEvent>()
  const turn2 = session.send({ id: 'p2', text: 'ask-permissions' })
  const req2 = await reqWait.promise
  await session.respond!(req2.request!, 'allow_suggestion_1')
  await turn2
  const ans2 = JSON.parse(events.filter((e) => e.type === 'answer').at(-1)!.text!)
  assert.deepEqual(ans2.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
  const latestControls = events.filter((e) => e.type === 'controls').at(-1)!.controls!
  const modeCtrl = latestControls.find((c) => c.id === 'mode')!
  assert.equal(modeCtrl.current, 'acceptEdits')
  assert.equal(modeCtrl.actual, 'acceptEdits')

  // 3. Choose allow once -> no updatedPermissions
  reqWait = Promise.withResolvers<NativeEvent>()
  const turn3 = session.send({ id: 'p3', text: 'ask-permissions' })
  const req3 = await reqWait.promise
  await session.respond!(req3.request!, 'allow')
  await turn3
  const ans3 = JSON.parse(events.filter((e) => e.type === 'answer').at(-1)!.text!)
  assert.equal(ans3.behavior, 'allow')
  assert.equal(ans3.updatedPermissions, undefined)
})

test('preserves multi-block assistant answers and avoids truncation or duplication', async (t) => {
  const events: NativeEvent[] = []
  const session = await open(
    { command: process.execPath, args: ['-e', MOCK_HELP_AND_SESSION, '--'], cwd: process.cwd(), signal: AbortSignal.timeout(10000) },
    (e) => events.push(e),
  )
  t.after(() => session.close())

  await session.send({ id: 'mb-1', text: 'multi-block' })
  const turn1Answer = events.find((e) => e.id === 'mb-1' && e.type === 'answer')
  assert.equal(turn1Answer?.text, 'First analysis block.\n\nSecond section.\n\nThird final summary.')
  const turn1End = events.find((e) => e.id === 'mb-1' && e.type === 'end')
  assert.equal(turn1End?.state, 'completed')
  assert.equal((turn1End?.detail as any)?.durationMs, 420)
  assert.equal((turn1End?.detail as any)?.cost, 0.012)

  await session.send({ id: 'mb-2', text: 'stream-multi' })
  const turn2Answer = events.find((e) => e.id === 'mb-2' && e.type === 'answer')
  assert.equal(turn2Answer?.text, 'Alpha block.\n\nBeta block.')
})

test('updates mode and model dynamically without respawn, respawns for effort, and populates control metadata', async (t) => {
  const events: NativeEvent[] = []
  const session = await open(
    {
      command: process.execPath,
      args: ['-e', MOCK_HELP_AND_SESSION, '--'],
      cwd: process.cwd(),
      settings: { mode: 'plan', model: 'claude-sonnet-4-5' },
      signal: AbortSignal.timeout(10000),
    },
    (e) => events.push(e),
  )
  t.after(() => session.close())

  // Turn 1: initial settings
  await session.send({ id: 'dyn-1', text: 'info', settings: { mode: 'plan', model: 'claude-sonnet-4-5' } })
  const r1 = JSON.parse(events.find((e) => e.id === 'dyn-1' && e.type === 'answer')!.text!)
  assert.equal(r1.mode, 'plan')
  assert.equal(r1.model, 'claude-sonnet-4-5')

  const ctrls1 = events.filter((e) => e.type === 'controls').at(-1)!.controls!
  const modeC = ctrls1.find((c) => c.id === 'mode')!
  const modelC = ctrls1.find((c) => c.id === 'model')!
  const effortC = ctrls1.find((c) => c.id === 'effort')!
  assert.equal(modeC.category, 'permission')
  assert.equal(modeC.scope, 'session')
  assert.equal(modeC.actual, 'plan')
  assert.equal(modeC.source, 'session')
  assert.equal(modeC.options.find((o) => o.id === 'bypassPermissions')?.risky, true)
  assert.equal(modelC.category, 'model')
  assert.equal(modelC.scope, 'session')
  assert.equal(modelC.actual, 'claude-sonnet-4-5')
  assert.equal(modelC.source, 'session')
  assert.equal(effortC.category, 'effort')
  assert.equal(effortC.scope, 'launch')
  assert.deepEqual(
    effortC.options.map((o) => o.id),
    ['low', 'medium', 'high'],
  )

  // Turn 2: dynamic update of mode + model -> SAME PID, no respawn!
  await session.send({ id: 'dyn-2', text: 'info', settings: { mode: 'acceptEdits', model: 'claude-opus-4-6' } })
  const r2 = JSON.parse(events.find((e) => e.id === 'dyn-2' && e.type === 'answer')!.text!)
  assert.equal(r2.pid, r1.pid)
  assert.equal(r2.mode, 'acceptEdits')
  assert.equal(r2.model, 'claude-opus-4-6')
  assert.ok(r2.controls.includes('set_permission_mode'))
  assert.ok(r2.controls.includes('set_model'))

  // Turn 3: launch-only effort change -> clean respawn with --resume and --effort
  await session.send({
    id: 'dyn-3',
    text: 'info',
    settings: { mode: 'acceptEdits', model: 'claude-opus-4-6', effort: 'high' },
  })
  const r3 = JSON.parse(events.find((e) => e.id === 'dyn-3' && e.type === 'answer')!.text!)
  assert.notEqual(r3.pid, r1.pid)
  assert.equal(r3.effort, 'high')
  assert.equal(r3.mode, 'acceptEdits')
  assert.equal(r3.model, 'claude-opus-4-6')
  assert.equal(r3.resume, 'claude-sess-' + r1.pid)

  // Turn 4: neutral independent schedule { readOnly: 'true', schedule: 'true' } maps to 'plan' (blocks bypassPermissions)
  await session.send({
    id: 'dyn-4',
    text: 'info',
    settings: { readOnly: 'true', schedule: 'true', mode: 'bypassPermissions', model: 'claude-opus-4-6', effort: 'high' },
  })
  const r4 = JSON.parse(events.find((e) => e.id === 'dyn-4' && e.type === 'answer')!.text!)
  assert.equal(r4.mode, 'plan')

  // Turn 5: defensive raw mode: 'read-only' maps cleanly to 'plan'
  await session.send({
    id: 'dyn-5',
    text: 'info',
    settings: { mode: 'read-only', model: 'claude-opus-4-6', effort: 'high' },
  })
  const r5 = JSON.parse(events.find((e) => e.id === 'dyn-5' && e.type === 'answer')!.text!)
  assert.equal(r5.mode, 'plan')
})

test('falls back to clean respawn if live set_model/set_permission_mode is rejected', async (t) => {
  const events: NativeEvent[] = []
  const session = await open(
    {
      command: process.execPath,
      args: ['-e', MOCK_HELP_AND_SESSION, '--'],
      cwd: process.cwd(),
      env: { MOCK_REJECT_DYNAMIC: '1' },
      settings: { mode: 'plan', model: 'claude-sonnet-4-5' },
      signal: AbortSignal.timeout(10000),
    },
    (e) => events.push(e),
  )
  t.after(() => session.close())

  await session.send({ id: 'fb-1', text: 'info', settings: { mode: 'plan', model: 'claude-sonnet-4-5' } })
  const r1 = JSON.parse(events.find((e) => e.id === 'fb-1' && e.type === 'answer')!.text!)
  await session.send({ id: 'fb-2', text: 'info', settings: { mode: 'acceptEdits', model: 'claude-opus-4-6' } })
  const r2 = JSON.parse(events.find((e) => e.id === 'fb-2' && e.type === 'answer')!.text!)
  assert.notEqual(r2.pid, r1.pid)
  assert.equal(r2.mode, 'acceptEdits')
  assert.equal(r2.model, 'claude-opus-4-6')
})

test('cancel() resolves cleanly when child exits before control_response', async (t) => {
  for (const mode of ['exit-0', 'exit-1', 'normal'] as const) {
    const events: NativeEvent[] = []
    const started = Promise.withResolvers<void>()
    const session = await open(
      { command: process.execPath, args: ['-e', MOCK_HELP_AND_SESSION, '--'], cwd: process.cwd(), signal: AbortSignal.timeout(10000) },
      (e) => {
        events.push(e)
        if (e.type === 'delta') started.resolve()
      },
    )
    t.after(() => session.close())

    const sendPromise = session.send({ id: `c-${mode}`, text: `cancel-${mode}` })
    await started.promise
    await assert.doesNotReject(() => session.cancel!())
    await assert.doesNotReject(() => sendPromise)
    const end = events.find((e) => e.id === `c-${mode}` && e.type === 'end')
    assert.equal(end?.state, 'cancelled', `expected cancelled state for ${mode}`)
  }
})

test('eliminates plaintext MCP tokens from %TEMP% servers.json and cleans up temp dir on close', async () => {
  const uniqueGrant = 'tycho-secret-grant-9f8e7d6c5b4a'
  const uniqueOther = 'custom-secret-token-1a2b3c4d'
  const events: NativeEvent[] = []
  const session = await open(
    {
      command: process.execPath,
      args: ['-e', MOCK_HELP_AND_SESSION, '--'],
      cwd: process.cwd(),
      mcp: [
        {
          name: 'tycho',
          command: process.execPath,
          args: ['mcp-client.ts'],
          env: {
            TYCHO_MCP_URL: 'http://127.0.0.1:38167',
            TYCHO_MCP_GRANT: uniqueGrant,
            CUSTOM_API_TOKEN: uniqueOther,
          },
        },
      ],
      signal: AbortSignal.timeout(10000),
    },
    (e) => events.push(e),
  )

  let mcpConfigPath = ''
  try {
    await session.send({ id: 'mcp-1', text: 'inspect-mcp' })
    const info = JSON.parse(events.find((e) => e.id === 'mcp-1' && e.type === 'answer')!.text!)
    mcpConfigPath = info.mcpConfigPath
    assert.ok(mcpConfigPath)
    assert.equal(info.fileContent.includes(uniqueGrant), false, 'servers.json must not contain plaintext TYCHO_MCP_GRANT')
    assert.equal(info.fileContent.includes(uniqueOther), false, 'servers.json must not contain plaintext CUSTOM_API_TOKEN')
    const parsedConfig = JSON.parse(info.fileContent)
    assert.equal(parsedConfig.mcpServers.tycho.env.TYCHO_MCP_URL, 'http://127.0.0.1:38167')
    assert.equal(parsedConfig.mcpServers.tycho.env.TYCHO_MCP_GRANT, '${TYCHO_MCP_GRANT}')
    assert.equal(parsedConfig.mcpServers.tycho.env.CUSTOM_API_TOKEN, '${CUSTOM_API_TOKEN}')
    assert.equal(info.envGrant, uniqueGrant)
    assert.equal(info.envOtherSecret, uniqueOther)

    // Verify no tycho-mcp-* file in os.tmpdir() leaks the secret
    const tempDirs = (await readdir(tmpdir())).filter((name) => name.startsWith('tycho-mcp-'))
    for (const dir of tempDirs) {
      const candidate = join(tmpdir(), dir, 'servers.json')
      const content = await readFile(candidate, 'utf8').catch(() => '')
      assert.equal(content.includes(uniqueGrant), false)
    }
  } finally {
    await session.close()
  }

  assert.equal(existsSync(mcpConfigPath), false, 'servers.json must be cleaned up on close')

  // Also verify cleanup when open() fails during initialization
  const beforeTemp = new Set((await readdir(tmpdir())).filter((name) => name.startsWith('tycho-mcp-')))
  await assert.rejects(() =>
    open(
      {
        command: process.execPath,
        args: ['-e', 'process.exit(1)', '--'],
        cwd: process.cwd(),
        mcp: [{ name: 'tycho', command: process.execPath, args: ['mcp-client.ts'], env: { TYCHO_MCP_GRANT: uniqueGrant } }],
        signal: AbortSignal.timeout(5000),
      },
      () => {},
    ),
  )
  const afterTemp = (await readdir(tmpdir())).filter((name) => name.startsWith('tycho-mcp-') && !beforeTemp.has(name))
  assert.deepEqual(afterTemp, [], 'failed open() must remove temporary tycho-mcp-* directory')
})

test('listThreads and previewThread read isolated CLAUDE_CONFIG_DIR JSONL transcripts safely', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'claude-jsonl-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const configDir = join(root, 'claude-config')
  const cwdA = join(root, 'work-a')
  const cwdB = join(root, 'work-b')
  await mkdir(cwdA, { recursive: true })
  await mkdir(cwdB, { recursive: true })

  const projDirA = join(configDir, 'projects', cwdA.replace(/[^a-zA-Z0-9]/g, '-'))
  const projDirB = join(configDir, 'projects', cwdB.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(projDirA, { recursive: true })
  await mkdir(projDirB, { recursive: true })

  const sess1 = join(projDirA, 'sess-alpha.jsonl')
  await writeFile(
    sess1,
    [
      JSON.stringify({ type: 'summary', summary: 'Alpha feature design' }),
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        cwd: cwdA,
        timestamp: '2026-12-20T10:00:00.000Z',
        message: { role: 'user', content: 'Design the adapter' },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-meta',
        cwd: cwdA,
        isMeta: true,
        message: { role: 'user', content: 'hidden meta' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1a',
        cwd: cwdA,
        timestamp: '2026-12-20T10:00:02.000Z',
        message: { id: 'msg-a1', role: 'assistant', content: [{ type: 'text', text: 'Part 1' }], stop_reason: null },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1b',
        cwd: cwdA,
        timestamp: '2026-12-20T10:00:03.000Z',
        message: { id: 'msg-a1', role: 'assistant', content: [{ type: 'text', text: 'Part 2' }], stop_reason: 'end_turn' },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        cwd: cwdA,
        timestamp: '2026-12-20T10:01:00.000Z',
        message: { role: 'user', content: 'Add tests too' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        cwd: cwdA,
        timestamp: '2026-12-20T10:01:05.000Z',
        message: { id: 'msg-a2', role: 'assistant', content: [{ type: 'text', text: 'Tests added.' }], stop_reason: 'end_turn' },
      }),
    ].join('\n') + '\n',
  )

  const sess2 = join(projDirA, 'sess-active.jsonl')
  await writeFile(
    sess2,
    JSON.stringify({
      type: 'user',
      uuid: 'u-live',
      cwd: cwdA,
      timestamp: '2026-12-20T11:00:00.000Z',
      message: { role: 'user', content: 'Still running turn' },
    }) + '\n',
  )

  // Hash-collision file inside projDirA whose internal cwd actually belongs to cwdB
  const sessCollision = join(projDirA, 'sess-collision.jsonl')
  await writeFile(
    sessCollision,
    JSON.stringify({
      type: 'user',
      uuid: 'u-col',
      cwd: cwdB,
      timestamp: '2026-12-20T12:00:00.000Z',
      message: { role: 'user', content: 'Wrong workspace' },
    }) + '\n',
  )

  const sessB = join(projDirB, 'sess-beta.jsonl')
  await writeFile(
    sessB,
    JSON.stringify({
      type: 'user',
      uuid: 'u-b1',
      cwd: cwdB,
      timestamp: '2026-12-20T09:00:00.000Z',
      message: { role: 'user', content: 'Beta workspace task' },
    }) + '\n',
  )

  const oldDate = new Date('2026-12-20T10:05:00.000Z')
  const newDate = new Date('2026-12-20T11:05:00.000Z')
  await utimes(sess1, oldDate, oldDate)
  await utimes(sess2, newDate, newDate)

  const installed: InstalledDriver = {
    id: 'claude',
    label: 'Claude',
    command: 'claude',
    env: { CLAUDE_CONFIG_DIR: configDir },
  }

  const listA = await claudeAdapter.listThreads!(installed, cwdA, 10)
  assert.deepEqual(
    listA.map((s) => s.id),
    ['sess-active', 'sess-alpha'],
  )
  assert.equal(listA[0].active, true)
  assert.equal(listA[0].title, 'Still running turn')
  assert.equal(listA[0].source, 'claude-jsonl')
  assert.equal(listA[1].active, false)
  assert.equal(listA[1].title, 'Alpha feature design')
  assert.equal(listA[1].turnCount, 4)

  const listAll = await claudeAdapter.listThreads!(installed, undefined, 10)
  assert.ok(listAll.some((s) => s.id === 'sess-beta'))
  assert.ok(listAll.some((s) => s.id === 'sess-alpha'))

  const preview = await claudeAdapter.previewThread!(installed, 'sess-alpha', cwdA, 2)
  assert.ok(preview)
  assert.equal(preview.id, 'sess-alpha')
  assert.equal(preview.title, 'Alpha feature design')
  assert.equal(preview.active, false)
  assert.equal(preview.totalTurns, 4)
  assert.equal(preview.turns.length, 2)
  assert.deepEqual(
    preview.turns.map((turn) => [turn.role, turn.text]),
    [
      ['user', 'Add tests too'],
      ['assistant', 'Tests added.'],
    ],
  )

  const fullPreview = await claudeAdapter.previewThread!(installed, 'sess-alpha', cwdA, 10)
  assert.equal(fullPreview?.turns[1].text, 'Part 1\n\nPart 2')

  // Reject path traversal & wrong-cwd collision
  assert.equal(await claudeAdapter.previewThread!(installed, '../sess-alpha', cwdA), null)
  assert.equal(await claudeAdapter.previewThread!(installed, 'sess-collision', cwdA), null)
  assert.equal(await claudeAdapter.previewThread!(installed, 'nonexistent', cwdA), null)
})

test('discover probes version, auth status --json, plan, identity hash, and stderr note', async () => {
  const mockCli = String.raw`
    const args = process.argv.slice(1)
    if (args[0] === '--version') {
      console.log('2.1.346 (Claude Code)')
      process.exit(0)
    }
    if (args[0] === 'auth' && args[1] === 'status') {
      if (process.env.MOCK_AUTH === 'out') {
        console.error('Session token expired')
        console.log(JSON.stringify({ loggedIn: false, authMethod: 'none' }))
        process.exit(1)
      }
      if (process.env.MOCK_AUTH === 'fallback' && args.includes('--json')) {
        console.error('error: unknown option --json')
        process.exit(2)
      }
      console.log(JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        email: 'Alice.Dev@example.org',
        orgId: process.env.MOCK_ORG || 'org-1',
        subscriptionType: 'max',
      }))
      process.exit(0)
    }
    process.exit(1)
  `

  const base: InstalledDriver = {
    id: 'claude',
    label: 'Claude',
    command: process.execPath,
    args: ['-e', mockCli, '--'],
  }

  const okA = await claudeAdapter.discover({ ...base, env: { MOCK_ORG: 'org-a' } })
  const okB = await claudeAdapter.discover({ ...base, env: { MOCK_ORG: 'org-b' } })
  assert.equal(okA.available, true)
  assert.equal(okA.version, '2.1.346')
  assert.equal(okA.login, true)
  assert.equal(okA.account, 'Alice.Dev@e***.org')
  assert.equal(okA.plan, 'Max')
  assert.ok(okA.identity && okB.identity && okA.identity !== okB.identity)

  const loggedOut = await claudeAdapter.discover({ ...base, env: { MOCK_AUTH: 'out' } })
  assert.equal(loggedOut.available, true)
  assert.equal(loggedOut.login, false)
  assert.equal(loggedOut.note, 'Session token expired')

  const fallback = await claudeAdapter.discover({ ...base, env: { MOCK_AUTH: 'fallback', MOCK_ORG: 'org-a' } })
  assert.equal(fallback.login, true)
  assert.equal(fallback.identity, okA.identity)

  const missing = await claudeAdapter.discover({
    id: 'claude',
    label: 'Claude',
    command: process.execPath,
    args: ['-e', 'console.error("broken cli"); process.exit(1)', '--'],
  })
  assert.equal(missing.available, false)
  assert.equal(missing.note, 'broken cli')
})

test('configureGateway maps ANTHROPIC_BASE_URL/ANTHROPIC_MODEL without snapshotting process.env', () => {
  const installed: InstalledDriver = {
    id: 'claude-gw',
    label: 'Claude GW',
    command: 'claude',
    env: { CUSTOM_FLAG: '1' },
    identity: 'old-id',
    login: true,
  }
  const configured = claudeAdapter.configureGateway!(installed, {
    id: 'team-gw',
    origin: 'https://gateway.example.com/anthropic/',
    api: 'anthropic-messages',
    model: 'claude-sonnet-4-5',
  })
  assert.equal(configured.account, 'team-gw')
  assert.equal(configured.identity, undefined)
  assert.equal(configured.login, undefined)
  assert.equal(configured.gateway?.origin, 'https://gateway.example.com/anthropic')
  assert.deepEqual(configured.env, {
    CUSTOM_FLAG: '1',
    ANTHROPIC_BASE_URL: 'https://gateway.example.com/anthropic',
    ANTHROPIC_MODEL: 'claude-sonnet-4-5',
  })
  // Must NOT snapshot process.env (e.g., PATH/SystemRoot/HOME)
  assert.equal('PATH' in (configured.env ?? {}), false)
  assert.equal('Path' in (configured.env ?? {}), false)

  // Rejects mismatched protocol or conflicting pre-existing ANTHROPIC_BASE_URL
  assert.throws(() =>
    claudeAdapter.configureGateway!(installed, { origin: 'https://gw.example', api: 'openai-responses' }),
  )
  assert.throws(() =>
    claudeAdapter.configureGateway!(
      { ...installed, env: { ANTHROPIC_BASE_URL: 'https://other.example' } },
      { origin: 'https://gw.example', api: 'anthropic-messages' },
    ),
  )
})

test('normalizeUsage maps Claude token fields, cost, and duration cleanly', () => {
  assert.deepEqual(
    claudeAdapter.normalizeUsage!({
      input_tokens: 150,
      output_tokens: 75,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 25,
    }),
    { input: 150, output: 75, cached: 40, written: 25 },
  )
  assert.deepEqual(
    claudeAdapter.normalizeUsage!({
      usage: { input_tokens: 10, output_tokens: 5 },
      total_cost_usd: 0.005,
      duration_ms: 350,
    }),
    { input: 10, output: 5, cost: 0.005, durationMs: 350 },
  )
  assert.equal(claudeAdapter.normalizeUsage!(null), undefined)
  assert.equal(claudeAdapter.normalizeUsage!({}), undefined)
})

test('claude discover and probeControls expose pre-chat permission-mode & effort controls and canSignIn', async () => {
  const mockCli = String.raw`
    const args = process.argv.slice(1)
    if (args.includes('--version')) { console.log('2.1.400 (Claude Code)'); process.exit(0) }
    if (args.includes('--help')) {
      console.log([
        'Usage: claude [options]',
        '  --permission-mode <mode>  Permission mode (choices: "default", "acceptEdits", "plan", "dontAsk", "bypassPermissions")',
        '  --effort <level>          Effort level (choices: "low", "medium", "high", "max")',
      ].join('\n'))
      process.exit(0)
    }
    if (args[0] === 'auth' && args[1] === 'status') {
      console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.org', orgId: 'org-1' }))
      process.exit(0)
    }
    process.exit(1)
  `
  const base: InstalledDriver = { id: 'claude', label: 'Claude', adapter: 'claude', command: process.execPath, args: ['-e', mockCli, '--'] }
  const disc = await claudeAdapter.discover(base)
  assert.equal(disc.available, true)
  assert.equal(disc.canSignIn, true)
  const modeCtrl = disc.controls?.find((c) => c.id === 'mode')
  const effortCtrl = disc.controls?.find((c) => c.id === 'effort')
  assert.ok(modeCtrl && effortCtrl)
  assert.equal(modeCtrl.source, 'catalog')
  assert.equal(modeCtrl.actual, undefined)
  assert.equal(modeCtrl.current, undefined)
  assert.equal(modeCtrl.options.find((o) => o.id === 'bypassPermissions')?.risky, true)
  assert.equal(modeCtrl.options.find((o) => o.id === 'dontAsk')?.risky, true)
  assert.equal(modeCtrl.options.find((o) => o.id === 'plan')?.risky, undefined)
  assert.equal(effortCtrl.source, 'catalog')
  assert.deepEqual(effortCtrl.options.map((o) => o.id), ['low', 'medium', 'high', 'max'])

  const probed = await claudeAdapter.probeControls!(base)
  assert.deepEqual(probed, disc.controls)

  const gwDisc = await claudeAdapter.discover({ ...base, gateway: { id: 'gw', origin: 'https://gw.example', api: 'anthropic-messages' } })
  assert.equal(gwDisc.canSignIn, false)
  assert.equal(gwDisc.controls?.length, 2)
})
