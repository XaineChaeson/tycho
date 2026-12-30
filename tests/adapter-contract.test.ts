import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { prepareNodeDrivers } from '../src/cli/main.ts'
import type { HarnessAdapter, NativeEvent } from '../src/contracts/native.ts'
import { getAdapter, listAdapters, registerAdapter, unregisterAdapter } from '../src/drivers/registry.ts'
import { Hub } from '../src/host/hub.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import * as identity from '../src/modules/identity/index.ts'
import { Store } from '../src/store/store.ts'
import { rig, until } from './rig.ts'

test('HarnessAdapter registry exports all built-in adapters and identity/* has zero hardcoded provider coupling', async () => {
  const ids = listAdapters().map((a) => a.id)
  for (const expected of ['codex', 'agy', 'acp', 'claude', 'dsh']) {
    assert.ok(ids.includes(expected), `missing adapter ${expected}`)
    assert.ok(getAdapter(expected))
  }

  // Static architectural guard: identity/discover.ts & identity/gateway.ts must NOT import specific drivers or switch on provider names
  const discoverSrc = await readFile(join(import.meta.dirname, '../src/modules/identity/discover.ts'), 'utf8')
  const gatewaySrc = await readFile(join(import.meta.dirname, '../src/modules/identity/gateway.ts'), 'utf8')
  for (const src of [discoverSrc, gatewaySrc]) {
    const codeOnly = src.replace(/\/\/.*$/gm, '')
    assert.doesNotMatch(codeOnly, /drivers\/(codex|dsh|acp|agy|claude)/)
    assert.doesNotMatch(codeOnly, /['"](codex|agy|dsh|claude)['"]/)
    assert.doesNotMatch(codeOnly, /GOOGLE_GEMINI_BASE_URL|ANTHROPIC_BASE_URL/)
    assert.doesNotMatch(codeOnly, /process\.env/)
  }
})

test('prepareNodeDrivers wires configureGateway with sparse env (never snapshotting process.env) and custom adapter usage normalization', async (t) => {
  const customId = `test-gw-${randomUUID().slice(0, 8)}`
  let seenDiscoverEnv: NodeJS.ProcessEnv | undefined
  const adapter: HarnessAdapter = {
    id: customId,
    label: 'Custom GW',
    open: async () => ({ async send() {}, async close() {} }),
    async discover(installed) {
      seenDiscoverEnv = installed.env
      return { available: true, version: '9.9.9', plan: 'pro', note: 'custom-ok' }
    },
    configureGateway(installed, gateway) {
      return {
        ...installed,
        env: { ...(installed.env ?? {}), CUSTOM_GATEWAY_URL: gateway.origin, CUSTOM_MODEL: gateway.model ?? '' },
      }
    },
    normalizeUsage(raw: any) {
      if (!raw || typeof raw.customIn !== 'number') return undefined
      return { input: raw.customIn, output: raw.customOut, cached: 5, written: 2, cost: 0.42, durationMs: 321 }
    },
  }
  registerAdapter(adapter)
  t.after(() => unregisterAdapter(customId))

  const drivers = await prepareNodeDrivers([
    {
      id: 'd1',
      adapter: customId,
      label: 'Custom',
      command: process.execPath,
      gateway: { id: 'corp-gw', origin: 'https://gw.example.com/v1/', api: 'custom', model: 'm-1' },
    },
  ])

  assert.equal(drivers.length, 1)
  const d = drivers[0]!
  assert.equal(d.account, 'corp-gw')
  assert.equal(d.gateway?.origin, 'https://gw.example.com/v1')
  assert.equal(d.version, '9.9.9')
  assert.equal(d.plan, 'pro')
  assert.equal(d.available, true)
  // Sparse env only — must NOT snapshot unrelated process.env keys like PATH/SystemRoot
  assert.deepEqual(d.env, { CUSTOM_GATEWAY_URL: 'https://gw.example.com/v1', CUSTOM_MODEL: 'm-1' })
  assert.equal('PATH' in (d.env ?? {}), false)
  // Spawn-time discovery receives merged process.env + sparse override
  assert.equal(seenDiscoverEnv?.CUSTOM_GATEWAY_URL, 'https://gw.example.com/v1')
  assert.ok(seenDiscoverEnv?.PATH || seenDiscoverEnv?.Path)

  // Verify identity/index.ts usage ingestion delegates to adapter.normalizeUsage
  const store = new Store(':memory:')
  t.after(() => store.close())
  const hub = new Hub(store)
  hub.connect(
    { id: 'n1', name: 'N1', online: true, platform: 'test', folders: ['/work'], drivers: [{ id: 'd1', adapter: customId, label: 'Custom' }] },
    { deliver() {}, close() {} },
  )
  const proj = hub.project({ name: 'P', node: 'n1', driver: 'd1', cwd: '/work' })
  const topic = hub.topic({ project: proj.id })
  const stop = identity.attach(hub)
  t.after(stop)
  hub.record(topic.id, { type: 'end', state: 'completed', detail: { usage: { customIn: 100, customOut: 40 } } }, 'u1')
  const rows = store.listAccountUsage<any>()
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].turns, rows[0].billed, rows[0].input, rows[0].output, rows[0].cached, rows[0].written, rows[0].duration], [1, 1, 100, 40, 5, 2, 321])
})

test('Node LRU idle session pool evicts oldest idle session, spares busy/pending/queued, handles unobserve and MCP grant refresh', async (t) => {
  const closed: string[] = []
  const openedMcpGrants: Array<string | undefined> = []
  const finishers = new Map<string, () => void>()
  const emitters = new Map<string, (e: NativeEvent) => void>()

  const r = await rig([
    {
      id: 'pool-driver',
      command: 'fake',
      label: 'Pool',
      open: async (cfg, emit) => {
        const tag = cfg.thread ?? `t-${openedMcpGrants.length + 1}`
        openedMcpGrants.push(cfg.mcp?.[0]?.env?.TYCHO_MCP_GRANT)
        emitters.set(tag, emit)
        emit({ type: 'thread', thread: tag })
        return {
          async send({ id, text }) {
            emit({ type: 'ack', id })
            emit({ type: 'start', id, turn: id })
            if (text === 'hold') {
              finishers.set(tag, () => {
                emit({ type: 'answer', id, turn: id, text: 'held-done' })
                emit({ type: 'end', id, turn: id, state: 'completed' })
              })
              return
            }
            if (text === 'ask') {
              emit({ type: 'request', request: 'req-1', turn: id, text: 'confirm?', options: [{ id: 'ok', label: 'OK' }] })
              finishers.set(tag, () => {
                emit({ type: 'resolved', request: 'req-1' })
                emit({ type: 'answer', id, turn: id, text: 'asked-done' })
                emit({ type: 'end', id, turn: id, state: 'completed' })
              })
              return
            }
            emit({ type: 'answer', id, turn: id, text: `ok:${text}` })
            emit({ type: 'end', id, turn: id, state: 'completed' })
          },
          async close() {
            closed.push(tag)
          },
        }
      },
    },
  ])
  t.after(() => r.close())

  r.node.maxIdleSessions = 2

  const t1 = await r.create('p1', 'pool-driver')
  const t2 = await r.create('p2', 'pool-driver')
  const t3 = await r.create('p3', 'pool-driver')
  const tBusy = await r.create('p-busy', 'pool-driver')

  // Make tBusy stay busy so it must NOT be evicted
  await r.send(tBusy, 'hold')
  await until(() => finishers.size === 1)
  const busyTag = [...finishers.keys()][0]!

  // Run t1, t2, t3 sequentially -> t1 is oldest idle and must be evicted once t3 finishes (maxIdleSessions = 2)
  await r.send(t1, 'one')
  await r.done(t1, 1)
  const t1Tag = r.host.store.needTopic(t1.id).thread!
  await new Promise((res) => setTimeout(res, 15))
  await r.send(t2, 'two')
  await r.done(t2, 1)
  const t2Tag = r.host.store.needTopic(t2.id).thread!
  await new Promise((res) => setTimeout(res, 15))
  await r.send(t3, 'three')
  await r.done(t3, 1)

  await until(() => closed.includes(t1Tag))
  assert.equal(closed.includes(busyTag), false)
  assert.equal(r.node.sessions.has(t1.id), false)
  assert.equal(r.node.sessions.has(tBusy.id), true)

  // Explicit `unobserve` closes idle t2 immediately
  r.host.hub.command(t2, { op: 'unobserve' })
  await until(() => closed.includes(t2Tag))
  assert.equal(r.node.sessions.has(t2.id), false)

  // Explicit `unobserve` on busy tBusy defers until turn finishes
  r.host.hub.command(tBusy, { op: 'unobserve' })
  await new Promise((res) => setTimeout(res, 30))
  assert.equal(r.node.sessions.has(tBusy.id), true)
  finishers.get(busyTag)!()
  await until(() => closed.includes(busyTag))
  assert.equal(r.node.sessions.has(tBusy.id), false)

  // Built-in chat MCP grant is auto-mounted on non-archived projects; rotating/revoking it on idle t3 recycles handle cleanly
  const firstGrant = openedMcpGrants.at(-1)
  assert.ok(firstGrant, 'expected built-in chat session to auto-mount MCP grant without project.mcp')
  const beforeOpens = openedMcpGrants.length
  r.host.store.deleteScopesByProject(t3.project)
  await r.send(t3, 'with-rotated-mcp')
  await r.done(t3, 2)
  assert.equal(openedMcpGrants.length, beforeOpens + 1)
  assert.ok(openedMcpGrants.at(-1) && openedMcpGrants.at(-1) !== firstGrant, 'expected refreshed session to receive rotated MCP grant')
})

test('Host/Node inspector routes: list_threads, preview_thread, reprobe_drivers, topic/prior, and sign-in/cancel in tmpdir', async (t) => {
  const customId = `insp-${randomUUID().slice(0, 8)}`
  const cwdMarker = join(tmpdir(), `tycho-signin-cwd-${randomUUID()}.txt`)
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(cwdMarker, { force: true })))
  let reprobeCount = 0
  const adapter: HarnessAdapter = {
    id: customId,
    label: 'InspectTest',
    open: async () => ({ async send() {}, async close() {} }),
    async discover() {
      reprobeCount++
      return { available: true, version: `1.0.${reprobeCount}`, login: true, account: 'u@e***.org', plan: 'team' }
    },
    signInArgs() {
      return [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(cwdMarker)}, process.cwd()); console.log("https://login.example.com/auth ABCD-1234"); setInterval(() => {}, 10000)`,
      ]
    },
    async listThreads(_installed, cwd, limit) {
      return [{ id: 'th-alpha', cwd, title: `limit=${limit ?? 'def'}`, updatedAt: 1000 }]
    },
    async previewThread(_installed, threadId, cwd, limit) {
      return {
        id: threadId,
        cwd,
        title: 'Alpha Thread',
        turns: [{ id: 'turn-1', role: 'user', text: `preview:${limit ?? 'def'}` }],
        totalTurns: 1,
      }
    },
  }
  registerAdapter(adapter)
  t.after(() => unregisterAdapter(customId))

  const r = await rig(
    [{ id: 'd-insp', adapter: customId, command: process.execPath, label: 'InspectTest', open: adapter.open }],
    undefined,
    { routes: [inspectRoute] },
  )
  t.after(() => r.close())

  const cwd = r.node.config.folders[0]!

  // 1. POST /api/threads & POST /api/thread/preview
  const listRes = await r.api('threads', { node: 'local', driver: 'd-insp', cwd, limit: 15 })
  assert.equal(listRes.threads.length, 1)
  assert.equal(listRes.threads[0].id, 'th-alpha')
  assert.equal(listRes.threads[0].title, 'limit=15')

  // Reject unregistered cwd
  await assert.rejects(r.api('threads', { node: 'local', driver: 'd-insp', cwd: join(cwd, '..') }))

  const previewRes = await r.api('thread/preview', { node: 'local', driver: 'd-insp', threadId: 'th-alpha', cwd, limit: 5 })
  assert.equal(previewRes.preview.id, 'th-alpha')
  assert.equal(previewRes.preview.turns[0].text, 'preview:5')

  // 2. POST /api/machines/reprobe updates machine profile on Host
  const reprobed = await r.api('machines/reprobe', { node: 'local', driver: 'd-insp' })
  assert.equal(reprobed.node, 'local')
  assert.equal(reprobed.drivers[0].version, '1.0.1')
  assert.equal(reprobed.drivers[0].plan, 'team')
  await until(async () => (await r.api('state')).nodes[0].drivers[0].version === '1.0.1')

  // 3. GET /api/topic/prior
  const topic = await r.create('prior-proj', 'd-insp')
  assert.deepEqual(await r.api(`topic/prior?topic=${topic.id}`), { topic: topic.id, prior: null })
  r.host.store.putMeta('priorThread', topic.id, { ref: 'old-thread-9', driver: 'd-insp' }, topic.project)
  const prior = await r.api(`topic/prior?topic=${topic.id}`)
  assert.deepEqual(prior, { topic: topic.id, prior: { ref: 'old-thread-9', driver: 'd-insp' } })

  // 4. POST /api/sign-in spawns in tmpdir + POST /api/sign-in/cancel kills child
  const started = await r.api('sign-in', { node: 'local', driver: 'd-insp' })
  assert.ok(started.id)
  const status = await until(async () => {
    const s = await r.api(`sign-in?id=${started.id}`)
    return s.url ? s : null
  })
  assert.equal(status.url, 'https://login.example.com/auth')
  assert.match(status.text, /ABCD-1234/)

  // Verify sign-in child actually ran in os.tmpdir(), NOT workspace folder
  const recordedCwd = await realpath((await readFile(cwdMarker, 'utf8')).trim())
  assert.equal(recordedCwd, await realpath(tmpdir()))

  const cancelled = await r.api('sign-in/cancel', { id: started.id })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.state, 'cancelled')
  const afterCancel = await r.api(`sign-in?id=${started.id}`)
  assert.equal(afterCancel.state, 'cancelled')
})
