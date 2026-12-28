import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { InstalledDriver, NativeEvent } from '../src/contracts/native.ts'
import { codex, codexAdapter, normalizeCodexUsage, open } from '../src/drivers/codex.ts'
import { catalog, probeCodexControls, requests, resolveReadOnlyProfile, turnOptions } from '../src/drivers/codex-controls.ts'
import { findRolloutTurnByClientId, listRolloutThreads, readRolloutPreview } from '../src/drivers/codex-rollout.ts'
import { Rejected, connect, isActiveWriterError } from '../src/drivers/codex-rpc.ts'
import { fixture } from './codex-provider.ts'

async function waitFor<T>(check: () => T | Promise<T>, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`Timed out: ${check.toString().slice(0, 200)}`)
}

test('codexAdapter contract: signInArgs, sparse configureGateway, normalizeUsage, isActiveWriterError and hasPending', async (t) => {
  assert.equal(codexAdapter.id, 'codex')
  assert.equal(codexAdapter.open, open)
  assert.equal(codex, open)

  const base: InstalledDriver = { id: 'codex-1', label: 'Codex', adapter: 'codex', command: 'codex' }
  assert.deepEqual(codexAdapter.signInArgs!(base), ['login', '--device-auth'])
  assert.deepEqual(codexAdapter.signInArgs!({ ...base, loginArgs: ['login', '--custom'] }), ['login', '--custom'])

  // configureGateway attaches ONLY sparse env overrides (never snapshots process.env)
  const configured = codexAdapter.configureGateway!(base, {
    id: 'corp-gw',
    origin: 'https://gw.example.com/openai/',
    api: 'openai-responses',
    model: 'gpt-5.5',
  })
  assert.equal(configured.account, 'corp-gw')
  assert.equal(configured.gateway?.origin, 'https://gw.example.com/openai')
  assert.equal(configured.env?.OPENAI_BASE_URL, 'https://gw.example.com/openai')
  assert.deepEqual(Object.keys(configured.env ?? {}), ['OPENAI_BASE_URL'])
  assert.equal(codexAdapter.signInArgs!(configured), undefined)

  // Rejects insecure remote HTTP, mismatched API, or conflicting OPENAI_BASE_URL
  assert.throws(() =>
    codexAdapter.configureGateway!(base, { origin: 'http://remote.example.com/v1', api: 'openai-responses' }),
  )
  assert.throws(() =>
    codexAdapter.configureGateway!(base, { origin: 'https://gw.example.com', api: 'anthropic-messages' }),
  )
  assert.throws(() =>
    codexAdapter.configureGateway!(
      { ...base, env: { OPENAI_BASE_URL: 'https://other.example.com' } },
      { origin: 'https://gw.example.com', api: 'openai-responses' },
    ),
  )

  // normalizeUsage handles nested and flat Codex shapes
  assert.deepEqual(
    normalizeCodexUsage({
      durationMs: 420,
      usage: { last: { inputTokens: 120, outputTokens: 35, cachedInputTokens: 50 } },
    }),
    { input: 120, output: 35, cached: 50, durationMs: 420 },
  )
  assert.deepEqual(normalizeCodexUsage({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 }), {
    input: 10,
    output: 4,
    cached: 2,
  })
  assert.equal(normalizeCodexUsage(null), undefined)

  // Resilient writer-lock error detection
  assert.equal(isActiveWriterError(new Rejected({ code: -32600, message: 'thread t1 already has an active writer' }), 't1'), true)
  assert.equal(isActiveWriterError(new Rejected({ code: -32000, message: 'Active writer exists' })), true)
  assert.equal(isActiveWriterError(new Rejected({ code: -32001, message: 'busy', data: { code: 'active_writer' } })), true)
  assert.equal(isActiveWriterError(new Rejected({ code: -32600, message: 'thread t2 already has an active writer' }), 't1'), false)
  assert.equal(isActiveWriterError(new Rejected({ code: -32602, message: 'Invalid params' })), false)

  // requests.hasPending tracks open native requests accurately
  const events: NativeEvent[] = []
  const replies: unknown[] = []
  const prompts = requests((e) => events.push(e), (r) => replies.push(r))
  assert.equal(prompts.hasPending(), false)
  prompts.request('item/commandExecution/requestApproval', { availableDecisions: ['accept', 'decline'] }, 99)
  assert.equal(prompts.hasPending(), true)
  await prompts.respond(events.at(-1)!.request!, 'accept')
  assert.equal(prompts.hasPending(), false)
  assert.equal(replies.length, 1)

  // turnOptions & resolveReadOnlyProfile map neutral readOnly: 'true' & raw 'read-only' to Codex's exact advertised profile
  assert.equal(resolveReadOnlyProfile([':workspace', ':read-only', ':danger-full-access']), ':read-only')
  assert.equal(resolveReadOnlyProfile(['read-only', 'workspace']), 'read-only')
  assert.equal(resolveReadOnlyProfile(['builtin:read_only']), 'builtin:read_only')
  assert.equal(resolveReadOnlyProfile([]), undefined)
  assert.deepEqual(
    turnOptions({ readOnly: 'true', schedule: 'true', model: 'gpt-5.5', permissions: ':danger-full-access', approvalPolicy: 'never' }, {
      profiles: [':read-only', ':workspace'],
      approvalPolicies: ['untrusted', 'on-request', 'never'],
    }),
    { model: 'gpt-5.5', effort: undefined, permissions: ':read-only', approvalPolicy: 'on-request' },
  )
  assert.deepEqual(
    turnOptions({ readOnly: 'true', schedule: 'true', model: 'gpt-5.5' }, { profiles: [], approvalPolicies: [] }),
    { model: 'gpt-5.5', effort: undefined, permissions: undefined, approvalPolicy: undefined },
  )
  assert.deepEqual(
    turnOptions({ permissions: 'read-only' }, { profiles: [':read-only', ':workspace'] }),
    { model: undefined, effort: undefined, permissions: ':read-only', approvalPolicy: undefined },
  )

  // Rollout JSONL reader parses synthetic rollout and reconciles clientId
  const root = await mkdtemp(join(tmpdir(), 'tycho-rollout-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const dayDir = join(root, 'sessions', '2026', '12', '25')
  await mkdir(dayDir, { recursive: true })
  const cwd = join(root, 'repo')
  const rolloutPath = join(dayDir, 'rollout-2026-12-25T10-00-00-thread-abc.jsonl')
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-25T10:00:00Z', payload: { id: 'thread-abc', cwd } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-25T10:00:01Z', payload: { type: 'task_started', turn_id: 'turn-1' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-25T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>hidden</environment_context>' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-25T10:00:02Z', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', client_id: 'req-42', content: [{ type: 'text', text: 'Inspect build' }] } } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-25T10:00:03Z', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'checking...' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-25T10:00:04Z', payload: { type: 'task_complete', turn_id: 'turn-1', duration_ms: 2100, last_agent_message: 'Build is green.' } }),
    ].join('\n'),
  )

  const listed = await listRolloutThreads(root, cwd)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, 'thread-abc')
  assert.equal(listed[0].title, 'Inspect build')

  const preview = await readRolloutPreview(root, 'thread-abc', cwd)
  assert.ok(preview)
  assert.deepEqual(
    preview.turns.map((turn) => [turn.role, turn.text]),
    [
      ['user', 'Inspect build'],
      ['assistant', 'Build is green.'],
    ],
  )

  const match = await findRolloutTurnByClientId(root, 'thread-abc', 'req-42')
  assert.ok(match)
  assert.equal(match.turnId, 'turn-1')
  assert.equal(match.status, 'completed')
  assert.equal(match.answer, 'Build is green.')
  assert.equal(match.durationMs, 2100)
})

test('codex pre-chat controls: model meta.efforts/defaultEffort, catalog probing without thread/start, and single-RPC discover', async (t) => {
  const seenMethods: string[] = []
  const fakeClient = {
    async call(method: string, params: Record<string, unknown> = {}) {
      seenMethods.push(method)
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-5.4',
              displayName: 'GPT-5.4',
              isDefault: true,
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
            },
            {
              model: 'gpt-5.4-mini',
              displayName: 'GPT-5.4 Mini',
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
            },
            { model: 'hidden-model', hidden: true },
          ],
        }
      }
      if (method === 'permissionProfile/list') {
        return {
          data: [
            { id: ':read-only', allowed: true, description: 'Read only' },
            { id: ':danger-full-access', allowed: true },
            { id: ':blocked', allowed: false },
          ],
          cwd: params.cwd,
        }
      }
      if (method === 'configRequirements/read') {
        return { requirements: { allowedApprovalPolicies: ['untrusted', 'on-request', 'never'] } }
      }
      throw new Error(`unexpected method ${method}`)
    },
  } as any

  const probed = await probeCodexControls(fakeClient, '/repo')
  assert.equal(seenMethods.includes('thread/start'), false)
  const modelCtrl = probed.find((c) => c.id === 'model')
  const effortCtrl = probed.find((c) => c.id === 'effort')
  const permCtrl = probed.find((c) => c.id === 'permissions')
  const approvalCtrl = probed.find((c) => c.id === 'approvalPolicy')
  assert.ok(modelCtrl && effortCtrl && permCtrl && approvalCtrl)
  for (const ctrl of probed) {
    assert.equal(ctrl.source, 'catalog')
    assert.equal(ctrl.current, undefined)
    assert.equal(ctrl.actual, undefined)
  }
  assert.deepEqual(modelCtrl.options.map((o) => o.id), ['gpt-5.4', 'gpt-5.4-mini'])
  assert.equal(modelCtrl.options[0].meta?.defaultEffort, 'medium')
  assert.deepEqual(modelCtrl.options[0].meta?.efforts?.map((e) => e.id), ['low', 'medium', 'high'])
  assert.equal(modelCtrl.options[1].meta?.defaultEffort, 'low')
  assert.deepEqual(modelCtrl.options[1].meta?.efforts?.map((e) => e.id), ['low', 'medium'])
  assert.deepEqual(effortCtrl.options.map((o) => o.id), ['low', 'medium', 'high'])
  assert.equal(permCtrl.options.find((o) => o.id === ':danger-full-access')?.risky, true)
  assert.equal(approvalCtrl.options.find((o) => o.id === 'never')?.risky, true)

  // Live session catalog() also attaches meta.efforts/defaultEffort on model options
  const emitted: NativeEvent[] = []
  const updater = await catalog(fakeClient, '/repo', (e) => emitted.push(e))
  updater({ model: 'gpt-5.4-mini', effort: 'low' })
  const liveModel = emitted.at(-1)?.controls?.find((c) => c.id === 'model')
  assert.equal(liveModel?.source, 'session')
  assert.deepEqual(liveModel?.options[1].meta?.efforts?.map((e) => e.id), ['low', 'medium'])

  // End-to-end mock Codex binary: verify discover() uses ONE app-server spawn (zero extra spawn, zero thread/start)
  const dir = await mkdtemp(join(tmpdir(), 'tycho-codex-probe-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const rpcLog = join(dir, 'rpc-log.jsonl')
  const scriptPath = join(dir, 'mock-codex.cjs')
  await writeFile(
    scriptPath,
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.179.0'); process.exit(0); }
if (args[0] === 'app-server') {
  fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ event: 'spawn', pid: process.pid }) + '\\n');
  const rl = require('node:readline').createInterface({ input: process.stdin });
  const send = (m) => console.log(JSON.stringify(m));
  rl.on('line', (line) => {
    const m = JSON.parse(line);
    if (m.id == null) return;
    fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: m.method, params: m.params }) + '\\n');
    if (m.method === 'initialize') return send({ id: m.id, result: {} });
    if (m.method === 'account/read') return send({ id: m.id, result: { account: { type: 'apiKey' } } });
    if (m.method === 'account/rateLimits/read') return send({ id: m.id, result: { window: '5h' } });
    if (m.method === 'model/list') return send({ id: m.id, result: { data: [{ model: 'gpt-5.5', displayName: 'GPT-5.5', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }] } });
    if (m.method === 'permissionProfile/list') return send({ id: m.id, result: { data: [{ id: ':read-only', allowed: true }, { id: ':workspace', allowed: true }] } });
    if (m.method === 'configRequirements/read') return send({ id: m.id, result: { requirements: { allowedApprovalPolicies: ['on-request', 'never'] } } });
    send({ id: m.id, error: { code: -32601, message: 'unexpected ' + m.method } });
  });
}
`,
  )
  const wrapper = process.platform === 'win32' ? join(dir, 'codex.cmd') : join(dir, 'codex.sh')
  await writeFile(
    wrapper,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    { mode: 0o755 },
  )
  const installed: InstalledDriver = { id: 'codex', label: 'Codex', adapter: 'codex', command: wrapper }
  const disc = await codexAdapter.discover(installed)
  assert.equal(disc.available, true)
  assert.equal(disc.version, '0.179.0')
  assert.equal(disc.login, true)
  assert.equal(disc.canSignIn, true)
  assert.equal(disc.controls?.find((c) => c.id === 'model')?.options[0]?.meta?.defaultEffort, 'high')
  assert.equal(disc.controls?.every((c) => c.source === 'catalog' && c.actual === undefined && c.current === undefined), true)

  const logEntries = (await (await import('node:fs/promises')).readFile(rpcLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(logEntries.filter((e) => e.event === 'spawn').length, 1, 'discover() must reuse the single withRpc session')
  assert.equal(logEntries.some((e) => e.method === 'thread/start'), false, 'discover() must never call thread/start')

  // Gateway-configured codex sets canSignIn: false
  const gwDisc = await codexAdapter.discover({ ...installed, gateway: { id: 'gw', origin: 'https://gw.example', api: 'openai-responses' } })
  assert.equal(gwDisc.canSignIn, false)
  assert.ok(gwDisc.controls?.length)

  // probeControls forwards cwd to permissionProfile/list
  const cwdControls = await codexAdapter.probeControls!(installed, dir)
  assert.equal(cwdControls.find((c) => c.id === 'permissions')?.options.length, 2)
  const allLogs = (await (await import('node:fs/promises')).readFile(rpcLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(allLogs.some((e) => e.method === 'permissionProfile/list' && e.params?.cwd === dir), true)
  assert.equal(allLogs.some((e) => e.method === 'thread/start'), false)
})

const command = process.env.TYCHO_CODEX_TEST_BIN || process.env.TYCHO_TEST_CODEX

test(
  'real codex: discover, listThreads/previewThread (RPC + rollout fallback), >8 turn pagination, matching-defaults direct() and 3-state Desktop timing',
  { skip: !command, timeout: 60_000 },
  async (t) => {
    const f = await fixture(command)
    t.after(() => f.close())

    const installed: InstalledDriver = {
      id: 'codex-test',
      label: 'Codex',
      adapter: 'codex',
      command: command!,
      env: f.config.env,
    }

    // 1. Discover against real isolated codex binary
    const discovered = await codexAdapter.discover(installed)
    assert.equal(discovered.available, true)
    assert.match(discovered.version ?? '', /^\d+\.\d+\.\d+/)
    assert.equal(discovered.login, false)

    // 2. Create a thread with 10 completed turns via Desktop client (>8 pagination test!)
    const desktop = await connect(f.config, () => {}, () => {})
    const liveHandles: Array<{ close: () => Promise<void> }> = [desktop]
    t.after(() => Promise.all(liveHandles.map((h) => h.close().catch(() => {}))))

    const started = await desktop.call('thread/start', { cwd: f.config.cwd })
    const threadId: string = started.thread.id
    for (let i = 1; i <= 10; i++) {
      await desktop.call('turn/start', {
        threadId,
        input: [{ type: 'text', text: `history-turn-${i}`, text_elements: [] }],
        effort: 'medium',
        approvalPolicy: 'on-request',
        permissions: ':read-only',
      })
      await waitFor(async () => {
        const { thread } = await desktop.call('thread/read', { threadId, includeTurns: true })
        return thread.turns?.filter((turn: any) => turn.status === 'completed').length >= i
      })
    }

    // 3. listThreads & previewThread via live RPC AND via rollout JSONL fallback
    const listedRpc = await codexAdapter.listThreads!(installed, f.config.cwd, 20)
    assert.ok(listedRpc.some((item) => item.id === threadId))
    const previewRpc = await codexAdapter.previewThread!(installed, threadId, f.config.cwd, 20)
    assert.ok(previewRpc)
    assert.equal(previewRpc.turns.filter((x) => x.role === 'user').length, 10)
    assert.equal(previewRpc.turns.filter((x) => x.role === 'assistant').length, 10)

    const fallbackDriver: InstalledDriver = { ...installed, command: 'nonexistent-codex-binary-for-fallback' }
    const listedFallback = await codexAdapter.listThreads!(fallbackDriver, f.config.cwd, 20)
    assert.ok(listedFallback.some((item) => item.id === threadId && item.source === 'rollout'))
    const previewFallback = await codexAdapter.previewThread!(fallbackDriver, threadId, f.config.cwd, 20)
    assert.ok(previewFallback)
    assert.equal(previewFallback.turns.filter((x) => x.role === 'user').length, 10)

    // 4. Open observer on the 10-turn thread (Desktop still holds writer):
    //    verify ALL 10 turns are fetched (fixing limit:8 truncation) & extended Control metadata populated!
    const events: NativeEvent[] = []
    const app = await open({ ...f.config, thread: threadId }, (e) => events.push(e))
    liveHandles.push(app)
    await waitFor(() => events.filter((e) => e.type === 'end').length >= 10)
    assert.equal(events.filter((e) => e.type === 'user').length, 10)
    assert.equal(events.filter((e) => e.type === 'answer').length, 10)

    const controls = events.filter((e) => e.type === 'controls').at(-1)?.controls ?? []
    const modelCtrl = controls.find((c) => c.id === 'model')
    const effortCtrl = controls.find((c) => c.id === 'effort')
    const permCtrl = controls.find((c) => c.id === 'permissions')
    assert.equal(modelCtrl?.category, 'model')
    assert.equal(modelCtrl?.actual, 'gpt-5.5')
    assert.equal(effortCtrl?.category, 'effort')
    assert.equal(effortCtrl?.actual, 'medium')
    assert.equal(effortCtrl?.source, 'session')
    assert.equal(permCtrl?.category, 'permission')

    // 5. direct() guard with matching observed defaults allows native queuing (`prepare` === true),
    //    whereas a differing setting (`effort: 'low'`) holds (`prepare` === false, `state: 'wait'`)!
    const matchingInput = {
      id: randomUUID(),
      text: 'queue-with-matching-defaults',
      settings: { model: 'gpt-5.5', effort: 'medium' },
    }
    assert.equal(await app.prepare!(matchingInput), true)

    // 6. Desktop 3-state timing separation:
    //    (a) State 1: Desktop RUNNING turn 11 -> Tycho enqueues -> runs only after Desktop turn finishes
    const releaseTurn11 = f.hold(11)
    await desktop.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'desktop-running-turn', text_elements: [] }],
    })
    await waitFor(() => f.calls.length === 11)
    await app.send(matchingInput)
    assert.equal(f.calls.length, 11, 'queued input must wait while Desktop turn 11 is running')
    releaseTurn11()
    await waitFor(() => events.some((e) => e.type === 'end' && e.id === matchingInput.id))
    assert.equal(f.calls.length, 12)

    //    (b) State 2: Desktop IDLE-HELD -> Tycho enqueues -> ack arrives while call count stays 12 until explicit start
    const idleInput = { id: randomUUID(), text: 'queued-while-desktop-idle' }
    await app.send(idleInput)
    const queuedAt = Date.now()
    const { data: qItems } = await desktop.call('thread/queue/list', { threadId })
    assert.equal(qItems.length, 1)
    assert.equal(qItems[0].clientUserMessageId, idleInput.id)
    await sleep(150)
    assert.equal(f.calls.length, 12, 'idle-held Desktop queue must NOT auto-execute before explicit start or release')
    const startedAt = Date.now()
    assert.ok(startedAt > queuedAt)
    await desktop.call('thread/queue/start', { threadId, queuedSubmissionId: qItems[0].id })
    await waitFor(() => events.some((e) => e.type === 'end' && e.id === idleInput.id))
    assert.equal(f.calls.length, 13)

    //    (c) State 3: Desktop RELEASED -> held override (`effort: 'low'`) acquires writer and executes with 'low'
    const overrideInput = { id: randomUUID(), text: 'after-release-override', settings: { effort: 'low' } }
    assert.equal(await app.prepare!(overrideInput), false)
    assert.equal(events.at(-1)?.state, 'wait')
    await desktop.close()
    await waitFor(() => events.at(-1)?.state === 'queue')
    assert.equal(await app.prepare!(overrideInput), true)
    await app.send(overrideInput)
    await waitFor(() => events.some((e) => e.type === 'end' && e.id === overrideInput.id))
    assert.equal(f.calls.length, 14)
    assert.equal(JSON.parse(f.calls[13]).reasoning.effort, 'low')
    const resumedControls = events.filter((e) => e.type === 'controls').at(-1)?.controls ?? []
    assert.equal(resumedControls.find((c) => c.id === 'permissions')?.actual, ':read-only')
    assert.equal(resumedControls.find((c) => c.id === 'approvalPolicy')?.actual, 'on-request')

    // 7. Failed turn/start cleans up stream.pending so the same id can be reused cleanly without false ack/conflict
    const failedId = randomUUID()
    await assert.rejects(
      app.send({ id: failedId, text: 'invalid-turn-start', settings: { approvalPolicy: 'invalid-policy' } }),
    )
    assert.equal(events.some((e) => e.type === 'ack' && e.id === failedId), false)
    await app.send({
      id: failedId,
      text: 'recovered-after-failed-turn-start',
      settings: { approvalPolicy: 'on-request', effort: 'medium' },
    })
    await waitFor(() => events.some((e) => e.type === 'end' && e.id === failedId))
    assert.equal(f.calls.length, 15)

    // 7b. Independent scheduled task neutral { readOnly: 'true', schedule: 'true' } & raw { permissions: 'read-only' }
    //     both map cleanly to Codex 0.179.0 built-in ':read-only' profile without config table errors!
    const roScheduleId = randomUUID()
    await app.send({ id: roScheduleId, text: 'independent-readonly-schedule', settings: { readOnly: 'true', schedule: 'true' } })
    await waitFor(() => events.some((e) => e.type === 'end' && e.id === roScheduleId))
    assert.equal(events.find((e) => e.type === 'end' && e.id === roScheduleId)?.state, 'completed')
    const roControls = events.filter((e) => e.type === 'controls').at(-1)?.controls ?? []
    assert.equal(roControls.find((c) => c.id === 'permissions')?.actual, ':read-only')

    const rawRoId = randomUUID()
    await app.send({ id: rawRoId, text: 'raw-readonly-compat', settings: { permissions: 'read-only' } })
    await waitFor(() => events.some((e) => e.type === 'end' && e.id === rawRoId))
    assert.equal(events.find((e) => e.type === 'end' && e.id === rawRoId)?.state, 'completed')
    assert.equal(f.calls.length, 17)

    // 8. Failed send after handle close throws cleanly without sticking pending state
    await app.close()
    await assert.rejects(app.send({ id: randomUUID(), text: 'after-close' }), /已退出/)
  },
)
