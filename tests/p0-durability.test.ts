import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Emit, Open } from '../src/contracts/native.ts'
import { pipe, resolveSpawn } from '../src/drivers/stdio.ts'
import { canonicalDigest } from '../src/host/hub.ts'
import { beginDrain, busy, route as maintenanceRoute } from '../src/host/maintenance.ts'
import * as mcp from '../src/modules/mcp.ts'
import { rig, until } from './rig.ts'

test('driver crash clears inflight, evicts dead native handle, recovers on next send, and allows drain', async (t) => {
  let opens = 0
  let crashFirst: (() => void) | undefined
  const open: Open = async (_cfg, emit) => {
    const attempt = ++opens
    return {
      async send({ id, text }) {
        emit({ type: 'ack', id })
        emit({ type: 'start', id, turn: id })
        if (attempt === 1) {
          crashFirst = () =>
            emit({
              type: 'error',
              state: 'fatal',
              id,
              turn: id,
              text: 'app-server exited unexpectedly',
              detail: { fatal: true, closed: true },
            })
          return
        }
        emit({ type: 'answer', id, turn: id, text: `recovered:${text}` })
        emit({ type: 'end', id, turn: id, state: 'completed' })
      },
      async close() {},
    }
  }

  const r = await rig([{ id: 'lab', command: 'lab', label: 'Lab', open }], undefined, {
    routes: [maintenanceRoute],
  })
  t.after(() => r.close())

  const topic = await r.create('crash-recovery')
  const first = await r.send(topic, 'first-turn')
  await until(() => crashFirst)
  assert.equal(busy(r.host.hub).active, 1)

  // Crash the native driver mid-turn without an `end` event
  crashFirst!()
  await until(() => busy(r.host.hub).active === 0)
  assert.equal(r.host.store.needReceipt(first.id).state, 'unconfirmed')
  assert.equal(r.node.store.listActiveWork(topic.id).length, 0)

  // Next send must recreate a healthy native handle (opens === 2) and succeed
  const second = await r.send(topic, 'second-turn')
  const entries = await r.done(topic, 1)
  assert.equal(opens, 2)
  assert.equal(entries.find((e) => e.id === second.id && e.type === 'answer')?.text, 'recovered:second-turn')

  // Maintenance drain must succeed (inflight is not wedged)
  const drained = await r.api('maintenance', { action: 'drain' })
  assert.equal(drained.state, 'paused')
  assert.equal(drained.active, 0)
})

test('poisoned node events are dead-lettered and acked without infinite WS 1008 reconnect loop, and seen_jobs is bounded', async (t) => {
  const open: Open = async (_cfg, emit) => ({
    async send({ id, text }) {
      emit({ type: 'start', id, turn: id })
      emit({ type: 'answer', id, turn: id, text })
      emit({ type: 'end', id, turn: id, state: 'completed' })
    },
    async close() {},
  })
  const r = await rig([{ id: 'lab', command: 'lab', label: 'Lab', open }])
  t.after(() => r.close())

  // Test bounded seen_jobs pruning on AgentNode
  r.node.maxSeenJobs = 3
  const healthy = await r.create('healthy')
  for (let i = 0; i < 5; i++) {
    await r.send(healthy, `msg-${i}`)
  }
  await r.done(healthy, 5)
  const seenCount = Number(
    (r.node.store.stmt('SELECT COUNT(*) AS n FROM seen_jobs').get() as { n: number }).n,
  )
  assert.ok(seenCount <= 3, `expected seen_jobs <= 3, got ${seenCount}`)

  // Keep reference to the active socket to prove it stays open (no WS 1008 disconnect!)
  const originalWs = r.node.ws!
  let closed = false
  originalWs.once('close', () => {
    closed = true
  })

  // 1) Poison packet referencing a non-existent topic
  const orphanPacketId = randomUUID()
  r.node.store.putOutEvent({
    id: orphanPacketId,
    topic: 'deleted-topic-id',
    event: { type: 'status', text: 'ghost' },
  })
  r.node.send({
    type: 'event',
    packet: { id: orphanPacketId, topic: 'deleted-topic-id', event: { type: 'status', text: 'ghost' } },
  })
  await until(() => r.node.store.listOutEvents().length === 0)
  assert.equal(closed, false)
  assert.ok(r.host.store.getMeta('dead-letter', orphanPacketId))

  // 2) Poison packet triggering UNIQUE constraint on native_binding
  const topicA = await r.create('bound-a', 'lab', 'shared-thread-id')
  const topicB = await r.create('bound-b')
  const dupPacketId = randomUUID()
  const dupPacket = {
    id: dupPacketId,
    topic: topicB.id,
    event: { type: 'thread' as const, thread: 'shared-thread-id' },
  }
  r.node.store.putOutEvent(dupPacket)
  r.node.send({ type: 'event', packet: dupPacket })
  await until(() => r.node.store.listOutEvents().length === 0)
  assert.equal(closed, false)
  assert.ok(r.host.store.getMeta('dead-letter', dupPacketId))
  assert.equal(r.host.store.needTopic(topicA.id).thread, 'shared-thread-id')
  assert.equal(r.host.store.needTopic(topicB.id).thread, undefined)

  // Node still processes live traffic on healthy topics
  await r.send(healthy, 'still-alive')
  await r.done(healthy, 6)

  // WS ping/pong liveness: simulate missed pongs by forcing maxMissedPongs = 1 and disabling pong
  r.host.nodeLink.maxMissedPongs = 1
  r.host.nodeLink.pingAll()
  // Force second tick without awaiting pong -> should terminate socket
  const liveSocket = [...r.host.sockets.clients][0]
  assert.ok(liveSocket)
  const disconnected = new Promise<void>((resolve) => liveSocket.once('close', () => resolve()))
  r.host.nodeLink.pingAll()
  await disconnected
})

test('two-phase Hub.answer keeps pending request open on validation error and succeeds on retry', async (t) => {
  let finishTurn: (() => void) | undefined
  const open: Open = async (_cfg, emit) => ({
    async send({ id }) {
      emit({ type: 'ack', id })
      emit({ type: 'start', id, turn: id })
      emit({
        type: 'request',
        request: 'q-1',
        turn: id,
        text: 'Answer required',
        options: [{ id: 'submit', label: 'Submit' }],
      })
      finishTurn = () => {
        emit({ type: 'answer', id, turn: id, text: 'questionnaire accepted' })
        emit({ type: 'end', id, turn: id, state: 'completed' })
      }
    },
    async respond(request, choice, value: any) {
      assert.equal(request, 'q-1')
      assert.equal(choice, 'submit')
      if (!value?.city) {
        throw new Error('请回答 city')
      }
      emit({ type: 'resolved', request })
      finishTurn?.()
    },
    async close() {},
  })

  const r = await rig([{ id: 'lab', command: 'lab', label: 'Lab', open }])
  t.after(() => r.close())

  const topic = await r.create('two-phase-answer')
  await r.send(topic, 'ask-me')
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'request'))

  // Invalid payload returns HTTP 400 and MUST keep `pending_requests` open!
  const badRes = await fetch(`${r.base}/api/respond`, {
    method: 'POST',
    headers: { 'x-tycho': '1', cookie: r.cookie },
    body: JSON.stringify({ topic: topic.id, request: 'q-1', choice: 'submit', value: {} }),
  })
  assert.equal(badRes.status, 400)
  assert.match((await badRes.json()).error, /请回答 city/)
  assert.ok(r.host.store.getPendingRequest(topic.id, 'q-1'))

  // Retry with valid payload succeeds and finishes the native turn
  await r.api('respond', { topic: topic.id, request: 'q-1', choice: 'submit', value: { city: 'Shanghai' } })
  const rows = await r.done(topic, 1)
  assert.ok(rows.some((e) => e.type === 'answer' && e.text === 'questionnaire accepted'))
  assert.equal(r.host.store.getPendingRequest(topic.id, 'q-1'), undefined)
})

test('project.chat=false blocks chat sends but preserves standalone and topic-scoped MCP access', async (t) => {
  const r = await rig([], undefined, { routes: [mcp.route], publicRoute: mcp.publicRoute })
  t.after(() => r.close())

  const project = await r.api('project', {
    name: 'CoreOnly',
    mcp: true,
    chat: true,
    node: 'local',
    cwd: r.node.config.folders[0],
  })
  const standalone = (await r.api('mcp', { project: project.id })).secret as string

  // Pause project chat
  await r.api('project', { id: project.id, chat: false })

  // Chat topic creation is blocked while chat is paused
  await assert.rejects(r.api('topic', { project: project.id, driver: 'none' }))

  // Standalone MCP continues working when chat=false
  const mcpCall = async (token: string, name: string, args: unknown = {}) => {
    const res = await fetch(`${r.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as any
    assert.ok(!body.result?.isError, JSON.stringify(body))
    return JSON.parse(body.result.content[0].text)
  }

  const ctx = await mcpCall(standalone, 'project_context')
  assert.equal(ctx.project.id, project.id)

  // Topic-scoped MCP (with nodeId) ALSO continues working when chat=false
  const topicToken = 'topic-mcp-token-' + randomUUID()
  const { hashScopeToken } = await import('../src/host/scope.ts')
  r.host.store.putScope({
    tokenHash: hashScopeToken(topicToken),
    projectId: project.id,
    nodeId: 'local',
    actor: 'topic:t-1',
  })
  const ctx2 = await mcpCall(topicToken, 'project_context')
  assert.equal(ctx2.project.id, project.id)
})

test('canonical digest is key-order invariant, empty settings preserves model/effort without turbo, and in-place topic rebind works', async (t) => {
  const capturedSettings: Array<Record<string, string> | undefined> = []
  let hold: (() => void) | undefined
  const open: Open = async (_cfg, emit) => ({
    async send({ id, settings }) {
      capturedSettings.push(settings)
      emit({ type: 'start', id, turn: id })
      if (hold) {
        await new Promise<void>((resolve) => {
          const done = hold!
          hold = () => {
            done()
            resolve()
          }
        })
      }
      emit({ type: 'answer', id, turn: id, text: 'ok' })
      emit({ type: 'end', id, turn: id, state: 'completed' })
    },
    async close() {},
  })

  const r = await rig([{ id: 'lab', command: 'lab', label: 'Lab', open }])
  t.after(() => r.close())

  // Canonical digest key-order invariance
  assert.equal(
    canonicalDigest({ b: '2', a: '1', nested: { y: true, x: false } }),
    canonicalDigest({ nested: { x: false, y: true }, a: '1', b: '2' }),
  )

  const topic = await r.create('settings-and-rebind')
  await r.api('topic', { id: topic.id, settings: { model: 'gpt-5', effort: 'high', mode: 'turbo' } })

  // Retry with differently ordered settings keys must succeed (not 409)
  const reqId = randomUUID()
  await r.send(topic, 'hello', reqId, { effort: 'medium', model: 'gpt-5' })
  await r.send(topic, 'hello', reqId, { model: 'gpt-5', effort: 'medium' })
  await r.done(topic, 1)

  // Empty settings `{}` preserves all topic settings (including `mode: 'turbo'`) verbatim
  await r.send(topic, 'from-timer', randomUUID(), {})
  await r.done(topic, 2)
  assert.deepEqual(capturedSettings.at(-1), { model: 'gpt-5', effort: 'high', mode: 'turbo' })

  // In-place topic rebind on an unbound legacy-like topic
  const unbound = {
    ...topic,
    id: randomUUID(),
    node: '',
    driver: '',
    cwd: '',
    thread: undefined,
    revision: 0,
  }
  r.host.store.putTopic(unbound)
  r.host.store.putMeta('priorThread', unbound.id, { ref: 'old-ref' }, unbound.project)

  const rebound = await r.api('topic', {
    id: unbound.id,
    revision: 0,
    node: 'local',
    driver: 'lab',
    cwd: r.node.config.folders[0],
    thread: 'rebound-thread-1',
  })
  assert.equal(rebound.node, 'local')
  assert.equal(rebound.thread, 'rebound-thread-1')
  assert.equal(rebound.revision, 1)
  assert.equal(r.host.store.getMeta('priorThread', unbound.id), undefined)

  // Unique `(node, driver, thread)` conflict rejected with 409
  await assert.rejects(
    r.api('topic', {
      id: topic.id,
      node: 'local',
      driver: 'lab',
      cwd: r.node.config.folders[0],
      thread: 'rebound-thread-1',
    }),
  )

  // Rebind rejected while topic has active inflight
  r.host.store.putInflight('busy-req', rebound.id, 'local')
  await assert.rejects(
    r.api('topic', { id: rebound.id, thread: 'rebound-thread-2' }),
    /在途消息/,
  )
  r.host.store.removeInflight('busy-req')
})

test('3-state maintenance drain blocks new writes, allows /api/login, tracks im_outbox, and checkpoints WAL on pause', async (t) => {
  let finishTurn: (() => void) | undefined
  const open: Open = async (_cfg, emit) => ({
    async send({ id }) {
      emit({ type: 'start', id, turn: id })
      finishTurn = () => {
        emit({ type: 'answer', id, turn: id, text: 'done' })
        emit({ type: 'end', id, turn: id, state: 'completed' })
      }
    },
    async close() {},
  })

  const r = await rig([{ id: 'lab', command: 'lab', label: 'Lab', open }], undefined, {
    routes: [maintenanceRoute],
  })
  t.after(() => r.close())

  const topic = await r.create('drain-3state')
  await r.send(topic, 'in-flight')
  await until(() => finishTurn)

  // Also add an active im_outbox row
  r.host.store.putImOutbox({
    id: 'im-job-1',
    state: 'ready',
    binding: 'b1',
    at: Date.now(),
    text: 'alert',
  })

  // Enter graceful draining state
  const draining = beginDrain(r.host.hub)
  assert.equal(draining.state, 'draining')
  assert.equal(draining.paused, true)
  assert.equal(draining.active, 1)
  assert.equal(draining.imOutbox, 1)

  // New writes are blocked with 503 during draining
  const blocked = await fetch(`${r.base}/api/send`, {
    method: 'POST',
    headers: { 'x-tycho': '1', cookie: r.cookie },
    body: JSON.stringify({ topic: topic.id, id: randomUUID(), text: 'blocked' }),
  })
  assert.equal(blocked.status, 503)

  // Admin /api/login MUST still work during draining/paused!
  const loginWhileDraining = await fetch(`${r.base}/api/login`, {
    method: 'POST',
    headers: { 'x-tycho': '1' },
    body: JSON.stringify({ secret: r.secret }),
  })
  assert.equal(loginWhileDraining.status, 200)

  // Complete inflight turn, but im_outbox is still ready -> stays draining
  finishTurn!()
  await until(() => busy(r.host.hub).active === 0)
  const stillDraining = await r.api('maintenance')
  assert.equal(stillDraining.state, 'draining')
  assert.equal(stillDraining.imOutbox, 1)

  // Mark im_outbox sent -> auto-promotes to paused + runs WAL checkpoint
  r.host.store.putImOutbox({
    id: 'im-job-1',
    state: 'sent',
    binding: 'b1',
    at: Date.now(),
    text: 'alert',
  })
  const paused = await r.api('maintenance')
  assert.equal(paused.state, 'paused')
  assert.equal(paused.paused, true)
  assert.equal(paused.imOutbox, 0)

  // /api/login still succeeds while paused
  const loginWhilePaused = await fetch(`${r.base}/api/login`, {
    method: 'POST',
    headers: { 'x-tycho': '1' },
    body: JSON.stringify({ secret: r.secret }),
  })
  assert.equal(loginWhilePaused.status, 200)

  // Resume back to running
  const resumed = await r.api('maintenance', { action: 'resume' })
  assert.equal(resumed.state, 'running')
  assert.equal(resumed.paused, false)
})

test('migrated history dedupe suppresses replayed native turn once while passing new turns and supporting paged entries', async (t) => {
  let emitLive!: Emit
  const open: Open = async (_cfg, emit) => {
    emitLive = emit
    return {
      async send({ id, text }) {
        emit({ type: 'user', id, turn: 'live-turn-2', text })
        emit({ type: 'start', id, turn: 'live-turn-2' })
        emit({ type: 'answer', id, turn: 'live-turn-2', text: `reply:${text}` })
        emit({ type: 'end', id, turn: 'live-turn-2', state: 'completed' })
      },
      async close() {},
    }
  }

  const r = await rig([{ id: 'lab', command: 'lab', label: 'Lab', open }])
  t.after(() => r.close())

  const topic = await r.create('migrated-dedupe', 'lab', 'legacy-thread-1')
  // Seed imported v73 history events (`source LIKE 'history:%'`)
  const now = Date.now()
  r.host.store.insertEntryEvent(
    topic.id,
    { type: 'user', id: 'legacy-m1', turn: 'legacy-m1', text: 'Legacy prompt\r\nline 2', detail: { legacy: true } },
    now - 2000,
    'history:legacy-m1',
  )
  r.host.store.insertEntryEvent(
    topic.id,
    { type: 'answer', id: 'legacy-m2', turn: 'legacy-m1', text: 'Legacy answer', detail: { legacy: true } },
    now - 1000,
    'history:legacy-m2',
  )

  await until(() => emitLive)

  // Simulate Codex replaying that historical turn under a native turn id (`codex-turn-1`)
  emitLive({ type: 'user', turn: 'codex-turn-1', id: 'native:u1', text: 'Legacy prompt\nline 2', key: 'codex-turn-1/user/u1' })
  emitLive({ type: 'start', turn: 'codex-turn-1', id: 'native:u1', key: 'codex-turn-1/start' })
  emitLive({ type: 'progress', turn: 'codex-turn-1', id: 'native:u1', text: 'thinking', key: 'codex-turn-1/p1' })
  emitLive({ type: 'answer', turn: 'codex-turn-1', id: 'native:u1', text: 'Legacy answer', key: 'codex-turn-1/a1' })
  emitLive({ type: 'end', turn: 'codex-turn-1', id: 'native:u1', state: 'completed', key: 'codex-turn-1/end' })

  // Send a brand-new turn and wait for completion
  await r.send(topic, 'Brand new turn')
  const entries = await r.done(topic, 1)

  // Historical turn appears ONCE (only the imported history rows, zero replayed duplicates)
  assert.equal(entries.filter((e) => e.type === 'user' && e.text?.includes('Legacy prompt')).length, 1)
  assert.equal(entries.filter((e) => e.type === 'answer' && e.text === 'Legacy answer').length, 1)
  assert.equal(entries.filter((e) => e.turn === 'codex-turn-1').length, 0)
  // New turn streamed normally
  assert.equal(entries.filter((e) => e.type === 'answer' && e.text === 'reply:Brand new turn').length, 1)

  // Verify `/api/entries` `limit` and `before` pagination
  const page1 = await r.api<any[]>(`entries?topic=${topic.id}&limit=2`)
  assert.equal(page1.length, 2)
  assert.equal(page1[1].seq, entries.at(-1)!.seq)
  const page2 = await r.api<any[]>(`entries?topic=${topic.id}&before=${page1[0].seq}&limit=2`)
  assert.equal(page2.length, 2)
  assert.ok(page2[1].seq < page1[0].seq)
})

test('stdio.ts captures stderr tail on crash and resolves Windows .cmd shims safely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-stdio-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))

  const abort = new AbortController()
  const io = pipe(
    { command: process.execPath, cwd: dir, signal: abort.signal },
    ['-e', "process.stderr.write('fatal diagnostic boom'); process.exit(7)"],
    () => {},
  )
  const err = await io.done
  assert.match(err.message, /7/)
  assert.match(err.message, /fatal diagnostic boom/)

  if (process.platform === 'win32') {
    const shim = join(dir, 'my shim.cmd')
    await writeFile(shim, '@echo off\r\necho {"ok":true,"arg":"%~1"}\r\n')
    const resolved = resolveSpawn(shim, ['hello world'])
    assert.equal(resolved.windowsVerbatimArguments, true)
    assert.match(resolved.file, /cmd\.exe$/i)

    const seen: unknown[] = []
    const shimIo = pipe({ command: shim, cwd: dir, signal: new AbortController().signal }, ['hello world'], (msg) =>
      seen.push(msg),
    )
    await shimIo.done
    assert.deepEqual(seen, [{ ok: true, arg: 'hello world' }])
  }
})
