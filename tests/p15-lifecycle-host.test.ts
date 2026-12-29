import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import type { Command, ToHost, ToNode } from '../src/contracts/protocol.ts'
import type { Connection } from '../src/host/hub.ts'
import { Host } from '../src/host/server.ts'
import {
  decryptWireAuth,
  deriveWireKey,
  generateWireKeyPair,
  wireAuthAad,
} from '../src/modules/identity/wire-crypto.ts'
import { sendFromIm } from '../src/modules/im/core.ts'
import { route as imRoute, attach as attachIm, publicRoute as imPublicRoute } from '../src/modules/im/index.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { route as proposalsRoute, tool as proposalTool } from '../src/modules/proposals.ts'
import { route as sideQuestionRoute } from '../src/modules/side-question.ts'

async function login(base: string, secret: string): Promise<string> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(res.status, 200)
  await res.text()
  return res.headers.get('set-cookie')!.split(';')[0]!
}

async function reqJson(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> =
    method === 'GET'
      ? { cookie }
      : { cookie, 'content-type': 'application/json', 'x-tycho': '1' }
  const res = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}

async function waitFor<T>(probe: () => T | Promise<T>, timeoutMs = 4_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value as NonNullable<T>
    await delay(10)
  }
  assert.fail('timed out waiting for condition')
}

test('P15 Option B: X25519 ToNode.auth encryption (0 plaintext in host.db), /api/accounts/managed CRUD+test, /api/sign-out & SideQuestion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p15-optb-'))
  const workDir = join(dir, 'ws')
  await mkdir(workDir, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const legacySecret = randomBytes(24).toString('hex')

  // Local mock OpenAI-compatible gateway for /api/accounts/managed/test
  const gwApiKey = 'sk-tycho-live-secret-998877665544332211'
  let gwMode: 'ok' | 'echo-error' = 'ok'
  const gwServer = createServer((req, res) => {
    if (gwMode === 'echo-error') {
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { message: `Invalid key ${gwApiKey} provided` } }))
      return
    }
    if (req.url === '/v1/models' && req.headers.authorization === `Bearer ${gwApiKey}`) {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'gpt-5-custom' }, { id: 'o3-pro' }] }))
      return
    }
    res.statusCode = 401
    res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
  })
  gwServer.listen(0, '127.0.0.1')
  await once(gwServer, 'listening')
  const gwPort = (gwServer.address() as { port: number }).port

  const host = new Host({
    data: join(dir, 'host'),
    secret,
    nodes: { 'node-e2e': nodeSecret, 'node-legacy': legacySecret },
    routes: [sideQuestionRoute],
  })
  const base = await host.listen()
  t.after(async () => {
    gwServer.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  const cookie = await login(base, secret)

  // Connect a real WS node with X25519 pubKey in hello -> welcome handshake
  const nodeKeyPair = generateWireKeyPair()
  let nodeWireKey: Buffer | undefined
  const receivedPackets: ToNode[] = []
  const wsUrl = base.replace(/^http/, 'ws') + '/link'
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${nodeSecret}` } })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  ws.on('message', (raw) => {
    const packet = JSON.parse(raw.toString()) as ToNode
    receivedPackets.push(packet)
    if (packet.type === 'welcome' && packet.pubKey) {
      nodeWireKey = deriveWireKey(nodeKeyPair.privateKey, packet.pubKey, 'node-e2e')
    }
    if (packet.type === 'inspect' && packet.op === 'sign_out') {
      const reply: ToHost = {
        type: 'result',
        id: packet.id,
        value: {
          ok: true,
          driver: { id: packet.arg, login: false, account: undefined, identity: undefined, canSignIn: true, canSignOut: true },
        },
      }
      ws.send(JSON.stringify(reply))
    }
    if (packet.type === 'inspect' && packet.op === 'side_question') {
      assert.ok(packet.auth, 'side_question inspect packet must carry encrypted auth')
      assert.ok(nodeWireKey)
      const decrypted = decryptWireAuth(nodeWireKey, packet.auth, wireAuthAad('node-e2e', packet.id))
      assert.equal(decrypted.secret, gwApiKey)
      const reply: ToHost = {
        type: 'result',
        id: packet.id,
        value: { ok: true, answer: 'SIDEQ_MANAGED_OK', mode: 'ephemeral-excerpt', driver: 'codex', durationMs: 12 },
      }
      ws.send(JSON.stringify(reply))
    }
  })

  const hello: ToHost = {
    type: 'hello',
    version: '3.0.0',
    protocolVersion: 1,
    pubKey: nodeKeyPair.pubKey,
    machine: {
      id: 'node-e2e',
      name: 'E2E Box',
      online: true,
      platform: 'linux',
      folders: [workDir],
      drivers: [
        { id: 'codex', adapter: 'codex', label: 'Codex', login: true, account: 'u@example.com', canSignIn: true, canSignOut: true },
        { id: 'claude', adapter: 'claude', label: 'Claude', login: true, canSignOut: true },
      ],
    },
  }
  ws.send(JSON.stringify(hello))
  await waitFor(() => Boolean(nodeWireKey) && host.hub.live.has('node-e2e'))

  // Connect a legacy node WITHOUT X25519 pubKey
  const legacyWs = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${legacySecret}` } })
  t.after(() => legacyWs.terminate())
  await once(legacyWs, 'open')
  legacyWs.send(JSON.stringify({
    type: 'hello',
    version: '3.0.0',
    protocolVersion: 1,
    machine: {
      id: 'node-legacy',
      name: 'Legacy Box',
      online: true,
      platform: 'linux',
      folders: [workDir],
      drivers: [{ id: 'codex', adapter: 'codex', label: 'Codex' }],
    },
  } satisfies ToHost))
  await waitFor(() => host.hub.live.has('node-legacy'))

  // 1. SSRF guard + live connectivity test on /api/accounts/managed/test
  const ssrf = await reqJson('POST', `${base}/api/accounts/managed/test`, cookie, {
    adapter: 'codex',
    providerUrl: 'https://169.254.169.254/latest/meta-data',
    apiKey: gwApiKey,
  })
  assert.equal(ssrf.status, 400)
  assert.equal(ssrf.data.code, 'SSRF_BLOCKED')

  const testOk = await reqJson('POST', `${base}/api/accounts/managed/test`, cookie, {
    adapter: 'codex',
    providerUrl: `http://127.0.0.1:${gwPort}/v1`,
    apiKey: gwApiKey,
    allowLan: true,
  })
  assert.equal(testOk.status, 200)
  assert.equal(testOk.data.ok, true)
  assert.deepEqual(testOk.data.models, ['gpt-5-custom', 'o3-pro'])
  assert.equal(JSON.stringify(testOk.data).includes(gwApiKey), false)

  gwMode = 'echo-error'
  const testErr = await reqJson('POST', `${base}/api/accounts/managed/test`, cookie, {
    adapter: 'codex',
    providerUrl: `http://127.0.0.1:${gwPort}/v1`,
    apiKey: gwApiKey,
    allowLan: true,
  })
  assert.equal(testErr.status, 200)
  assert.equal(testErr.data.ok, false)
  assert.equal(JSON.stringify(testErr.data).includes(gwApiKey), false, 'secret must be scrubbed from test error')
  gwMode = 'ok'

  // 2. Managed account CRUD: create, list, update (preserving secret), rotate
  const created = await reqJson('POST', `${base}/api/accounts/managed`, cookie, {
    name: 'Corp Codex Gateway',
    adapter: 'codex',
    api: 'openai-responses',
    providerUrl: `http://127.0.0.1:${gwPort}/v1`,
    apiKey: gwApiKey,
    models: ['gpt-5-custom'],
    nodes: ['node-e2e', 'node-legacy'],
    allowLan: true,
  })
  assert.equal(created.status, 200)
  const acctId: string = created.data.id
  assert.ok(acctId.startsWith('ma_'))
  assert.equal(created.data.hasSecret, true)
  assert.equal(JSON.stringify(created.data).includes(gwApiKey), false)

  const listed = await reqJson('GET', `${base}/api/accounts/managed`, cookie)
  assert.equal(listed.status, 200)
  assert.equal(listed.data.items.length, 1)
  assert.equal(listed.data.items[0].id, acctId)

  // Update metadata without passing apiKey -> secret preserved
  const updated = await reqJson('POST', `${base}/api/accounts/managed`, cookie, {
    id: acctId,
    name: 'Corp Codex GW v2',
    models: ['gpt-5-custom', 'o3-pro'],
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.data.name, 'Corp Codex GW v2')
  assert.equal(updated.data.hasSecret, true)

  // 3. Bind managed account on Project & Topic + verify adapter/node guards
  const projRes = await reqJson('POST', `${base}/api/project`, cookie, {
    name: 'ManagedProj',
    node: 'node-e2e',
    driver: 'codex',
    cwd: workDir,
    managedAccountId: acctId,
  })
  assert.equal(projRes.status, 200)
  assert.equal(projRes.data.managedAccountId, acctId)

  // Adapter mismatch rejected cleanly on Topic bind
  const badAdapter = await reqJson('POST', `${base}/api/topic`, cookie, {
    project: projRes.data.id,
    node: 'node-e2e',
    driver: 'claude',
    cwd: workDir,
    managedAccountId: acctId,
  })
  assert.equal(badAdapter.status, 409)
  assert.equal(badAdapter.data.code, 'MANAGED_ACCOUNT_ADAPTER_MISMATCH')

  const topicRes = await reqJson('POST', `${base}/api/topic`, cookie, {
    project: projRes.data.id,
    node: 'node-e2e',
    driver: 'codex',
    cwd: workDir,
    managedAccountId: acctId,
  })
  assert.equal(topicRes.status, 200)
  assert.equal(topicRes.data.managedAccountId, acctId)

  // 4. Send message -> encrypted ToNode.auth arrives on node, decryptable with X25519 wireKey, 0 plaintext in host.db!
  const sendRes = await reqJson('POST', `${base}/api/send`, cookie, {
    topic: topicRes.data.id,
    id: 'm-optb-1',
    text: 'hello managed gateway',
  })
  assert.equal(sendRes.status, 200)

  const jobPacket = await waitFor(() =>
    receivedPackets.find((p): p is Extract<ToNode, { type: 'job' }> => p.type === 'job' && p.job.id === 'send:m-optb-1'),
  )
  assert.ok(jobPacket.auth, 'ToNode job packet must include encrypted auth envelope')
  assert.equal(jobPacket.auth.v, 1)
  assert.equal(JSON.stringify(jobPacket.job).includes(gwApiKey), false, 'Job itself must never contain secret')
  const decrypted = decryptWireAuth(nodeWireKey!, jobPacket.auth, wireAuthAad('node-e2e', jobPacket.job.id))
  assert.equal(decrypted.id, acctId)
  assert.equal(decrypted.adapter, 'codex')
  assert.equal(decrypted.secret, gwApiKey)
  assert.deepEqual(decrypted.models, ['gpt-5-custom', 'o3-pro'])

  // Scan ALL relevant host.db tables for plaintext secret leakage -> strictly 0!
  for (const [table, col] of [
    ['outbox', 'job_json'],
    ['topics', 'settings_json'],
    ['projects', 'settings_json'],
    ['events', 'data_json'],
    ['receipts', 'digest'],
    ['accounts', 'data_json'],
    ['meta_kv', 'value_json'],
  ] as const) {
    const rows = host.store.stmt(`SELECT ${col} AS v FROM ${table}`).all() as Array<{ v: string | null }>
    for (const row of rows) {
      assert.equal(String(row.v ?? '').includes(gwApiKey), false, `plaintext secret leaked in ${table}.${col}`)
    }
  }

  // 5. Fail-closed 409 NODE_AUTH_ENCRYPTION_UNSUPPORTED for legacy node without X25519 pubKey
  const legacyTopic = await reqJson('POST', `${base}/api/topic`, cookie, {
    project: projRes.data.id,
    node: 'node-legacy',
    driver: 'codex',
    cwd: workDir,
    managedAccountId: acctId,
  })
  assert.equal(legacyTopic.status, 200)
  const legacySend = await reqJson('POST', `${base}/api/send`, cookie, {
    topic: legacyTopic.data.id,
    id: 'm-legacy-1',
    text: 'must fail closed',
  })
  assert.equal(legacySend.status, 409)
  assert.equal(legacySend.data.code, 'NODE_AUTH_ENCRYPTION_UNSUPPORTED')
  assert.equal(host.store.getReceipt('m-legacy-1'), undefined)

  // 6. Read-only SideQuestion also receives encrypted ToNode.auth without DB writes
  const eventsBeforeSq = host.store.maxEventSeq()
  const sqRes = await reqJson('POST', `${base}/api/side-question`, cookie, {
    projectId: projRes.data.id,
    topicId: topicRes.data.id,
    question: 'Explain managed auth',
  })
  assert.equal(sqRes.status, 200)
  assert.equal(sqRes.data.answer, 'SIDEQ_MANAGED_OK')
  assert.equal(host.store.maxEventSeq(), eventsBeforeSq)

  // 7. POST /api/sign-out dispatches sign_out to node and updates state
  const signOutRes = await reqJson('POST', `${base}/api/sign-out`, cookie, { node: 'node-e2e', driver: 'codex' })
  assert.equal(signOutRes.status, 200)
  assert.equal(signOutRes.data.ok, true)
  const stAfterLogout = await reqJson('GET', `${base}/api/state`, cookie)
  const e2eNode = stAfterLogout.data.nodes.find((n: any) => n.id === 'node-e2e')
  const codexDriver = e2eNode.drivers.find((d: any) => d.id === 'codex')
  assert.equal(codexDriver.login, false)
  assert.equal(codexDriver.account, undefined)

  // 8. Delete managed account cleanly clears project & topic bindings + secret file
  const delRes = await reqJson('DELETE', `${base}/api/accounts/managed?id=${encodeURIComponent(acctId)}`, cookie)
  assert.equal(delRes.status, 200)
  assert.equal(delRes.data.ok, true)
  assert.equal(delRes.data.impact.projects.length, 1)
  assert.equal(delRes.data.impact.topics, 2)
  assert.equal(host.store.needProject(projRes.data.id).managedAccountId, undefined)
  assert.equal(host.store.needTopic(topicRes.data.id).managedAccountId, undefined)
})

test('P15 Session-Persistent Interactive Topic Turbo + Strict Safety Wall (project, webhooks, IM, schedules, offline 409)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p15-turbo-'))
  const workDir = join(dir, 'ws')
  const workDir2 = join(dir, 'ws2')
  await mkdir(workDir, { recursive: true })
  await mkdir(workDir2, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host'),
    secret,
    nodes: {},
    routes: [imRoute, proposalsRoute],
    publicRoute: imPublicRoute,
  })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  const delivered: Command[] = []
  const link: Connection = {
    deliver(packet) {
      if (packet.type === 'job') delivered.push(packet.job.command)
    },
    close() {},
  }
  host.hub.connect(
    {
      id: 'n1',
      name: 'AGY Box',
      online: true,
      platform: 'win32',
      folders: [workDir, workDir2],
      drivers: [{ id: 'agy', adapter: 'agy', label: 'Antigravity' }],
    },
    link,
  )
  const cookie = await login(base, secret)

  // 1. Project defaults MUST strictly strip turbo / turboSession / confirmTurbo
  const projRes = await reqJson('POST', `${base}/api/project`, cookie, {
    name: 'TurboProj',
    node: 'n1',
    driver: 'agy',
    cwd: workDir,
    settings: { mode: 'turbo', turboSession: 'true', confirmTurbo: 'true', model: 'gemini-pro' },
  })
  assert.equal(projRes.status, 200)
  assert.deepEqual(projRes.data.settings, { model: 'gemini-pro' })

  // 2. Unconfirmed Topic creation strips spoofed mode=turbo + turboSession=true
  const unconfirmedTopic = await reqJson('POST', `${base}/api/topic`, cookie, {
    project: projRes.data.id,
    name: 'Spoofed',
    settings: { mode: 'turbo', turboSession: 'true', model: 'gemini-pro' },
  })
  assert.equal(unconfirmedTopic.status, 200)
  assert.deepEqual(unconfirmedTopic.data.settings, { model: 'gemini-pro' })

  // 3. User-confirmed #t=new creation with confirmTurbo: true persists mode=turbo + turboSession=true
  const newTurboTopic = await reqJson('POST', `${base}/api/topic`, cookie, {
    project: projRes.data.id,
    name: 'NewTurbo',
    settings: { mode: 'turbo', model: 'gemini-pro' },
    confirmTurbo: true,
  })
  assert.equal(newTurboTopic.status, 200)
  assert.deepEqual(newTurboTopic.data.settings, { mode: 'turbo', turboSession: 'true', model: 'gemini-pro' })

  // 4. GET /api/state exposes confirmed Session Turbo on that interactive topic
  const state1 = await reqJson('GET', `${base}/api/state`, cookie)
  const tInState = state1.data.topics.find((x: any) => x.id === newTurboTopic.data.id)
  assert.deepEqual(tInState.settings, { mode: 'turbo', turboSession: 'true', model: 'gemini-pro' })

  // 5. Multi-turn persistence across sends without re-passing confirmTurbo
  assert.equal((await reqJson('POST', `${base}/api/send`, cookie, { topic: newTurboTopic.data.id, id: 'turn-1', text: 'first' })).status, 200)
  assert.equal((await reqJson('POST', `${base}/api/send`, cookie, { topic: newTurboTopic.data.id, id: 'turn-2', text: 'second' })).status, 200)
  const cmd1 = delivered.find((c) => c.op === 'send' && c.input.id === 'turn-1')
  const cmd2 = delivered.find((c) => c.op === 'send' && c.input.id === 'turn-2')
  assert.deepEqual(cmd1?.op === 'send' ? cmd1.input.settings : null, { mode: 'turbo', turboSession: 'true', model: 'gemini-pro' })
  assert.deepEqual(cmd2?.op === 'send' ? cmd2.input.settings : null, { mode: 'turbo', turboSession: 'true', model: 'gemini-pro' })
  assert.deepEqual(host.store.needTopic(newTurboTopic.data.id).settings, { mode: 'turbo', turboSession: 'true', model: 'gemini-pro' })

  // 6. Safety Wall: Schedule (settings: {}), IM (sendFromIm), and Webhook (mode: session) MUST strip turbo + turboSession
  assert.equal((await reqJson('POST', `${base}/api/send`, cookie, { topic: newTurboTopic.data.id, id: 'sched-1', text: 'cron', settings: {} })).status, 200)
  const schedCmd = delivered.find((c) => c.op === 'send' && c.input.id === 'sched-1')
  assert.deepEqual(schedCmd?.op === 'send' ? schedCmd.input.settings : null, { model: 'gemini-pro' })

  sendFromIm(host.hub, { topic: newTurboTopic.data.id, id: 'im-1', text: 'from wecom' })
  const imCmd = delivered.find((c) => c.op === 'send' && c.input.id === 'im-1')
  assert.deepEqual(imCmd?.op === 'send' ? imCmd.input.settings : null, { model: 'gemini-pro' })

  const srcRes = await reqJson('POST', `${base}/api/im/source`, cookie, {
    name: 'TurboHook',
    project: projRes.data.id,
    topic: newTurboTopic.data.id,
    mode: 'session',
    authMode: 'bearer',
    instruction: 'check',
  })
  assert.equal(srcRes.status, 200)
  const hookRes = await fetch(`${base}${srcRes.data.path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srcRes.data.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'ping' }),
  })
  assert.equal(hookRes.status, 200)
  const hookCmd = delivered.find((c) => c.op === 'send' && c.input.id.startsWith('inbound-'))
  assert.deepEqual(hookCmd?.op === 'send' ? hookCmd.input.settings : null, { model: 'gemini-pro' })

  // Clear inflight for later rebind/offline tests
  for (const id of ['turn-1', 'turn-2', 'sched-1', 'im-1']) host.store.removeInflight(id)
  if (hookCmd?.op === 'send') host.store.removeInflight(hookCmd.input.id)

  // 7. Offline guard: Session Turbo topic MUST block with 409 TURBO_OFFLINE_BLOCKED and never queue to outbox
  host.hub.disconnect('n1', link)
  const outboxBefore = host.store.countOutbox()
  const offSend = await reqJson('POST', `${base}/api/send`, cookie, {
    topic: newTurboTopic.data.id,
    id: 'turbo-offline-blocked',
    text: 'cannot queue',
  })
  assert.equal(offSend.status, 409)
  assert.equal(offSend.data.code, 'TURBO_OFFLINE_BLOCKED')
  assert.equal(host.store.countOutbox(), outboxBefore)
  assert.equal(host.store.getReceipt('turbo-offline-blocked'), undefined)

  // 8. Switching mode to default or "" or omitting mode IMMEDIATELY strips turboSession!
  const toDefault = await reqJson('POST', `${base}/api/topic`, cookie, {
    id: newTurboTopic.data.id,
    settings: { mode: 'default', turboSession: 'true', model: 'gemini-pro' },
  })
  assert.equal(toDefault.status, 200)
  assert.deepEqual(toDefault.data.settings, { mode: 'default', model: 'gemini-pro' })

  // Enable on existing topic with confirmTurbo: true, then reset via mode: ""
  const reEnabled = await reqJson('POST', `${base}/api/topic`, cookie, {
    id: newTurboTopic.data.id,
    settings: { mode: 'turbo', model: 'gemini-pro' },
    confirmTurbo: true,
  })
  assert.equal(reEnabled.data.settings.turboSession, 'true')

  const clearedByEmpty = await reqJson('POST', `${base}/api/topic`, cookie, {
    id: newTurboTopic.data.id,
    settings: { mode: '', model: 'gemini-pro' },
  })
  assert.equal(clearedByEmpty.data.settings.mode, '')
  assert.equal(clearedByEmpty.data.settings.turboSession, undefined)

  // 9. P1-4: Proposal revert MUST sanitize Turbo on topic.settings.set AND enforce inflight + clear Turbo on topic.rebind!
  host.hub.connect(
    {
      id: 'n1',
      name: 'AGY Box',
      online: true,
      platform: 'win32',
      folders: [workDir, workDir2],
      drivers: [{ id: 'agy', adapter: 'agy', label: 'Antigravity' }],
    },
    link,
  )
  // Put topic into confirmed Session Turbo first
  await reqJson('POST', `${base}/api/topic`, cookie, {
    id: newTurboTopic.data.id,
    settings: { mode: 'turbo', model: 'gemini-pro' },
    confirmTurbo: true,
  })
  assert.deepEqual(host.store.needTopic(newTurboTopic.data.id).settings, {
    mode: 'turbo',
    turboSession: 'true',
    model: 'gemini-pro',
  })

  // Apply topic.settings.set proposal (changes model to gemini-flash), then revert -> MUST NOT restore Turbo!
  const setProp = proposalTool(host.hub, host.store.needProject(projRes.data.id), 'owner', 'owner', 'propose_config_change', {
    action_id: 'topic.settings.set',
    reason: 'switch model',
    params: { id: newTurboTopic.data.id, settings: { model: 'gemini-flash' } },
  }) as { id: string }
  assert.equal((await reqJson('POST', `${base}/api/proposals`, cookie, { id: setProp.id, decision: 'apply' })).status, 200)
  assert.deepEqual(host.store.needTopic(newTurboTopic.data.id).settings, { model: 'gemini-flash' })
  const setRev = await reqJson('POST', `${base}/api/proposal/revert`, cookie, { id: setProp.id })
  assert.equal(setRev.status, 200)
  assert.deepEqual(
    host.store.needTopic(newTurboTopic.data.id).settings,
    { model: 'gemini-pro' },
    'reverting topic.settings.set must strip mode:turbo and turboSession',
  )

  // Apply topic.rebind (workDir -> workDir2), re-arm Turbo on rebound topic, verify revert checks inflight AND clears Turbo!
  const rebindProp = proposalTool(host.hub, host.store.needProject(projRes.data.id), 'owner', 'owner', 'propose_config_change', {
    action_id: 'topic.rebind',
    reason: 'move to ws2',
    params: { id: newTurboTopic.data.id, cwd: workDir2 },
  }) as { id: string }
  assert.equal((await reqJson('POST', `${base}/api/proposals`, cookie, { id: rebindProp.id, decision: 'apply' })).status, 200)
  assert.equal(host.store.needTopic(newTurboTopic.data.id).cwd, workDir2)
  await reqJson('POST', `${base}/api/topic`, cookie, {
    id: newTurboTopic.data.id,
    settings: { mode: 'turbo', model: 'gemini-pro' },
    confirmTurbo: true,
  })
  assert.equal(host.store.needTopic(newTurboTopic.data.id).settings.turboSession, 'true')

  // Inflight blocks topic.rebind revert with 409 TOPIC_INFLIGHT!
  host.store.putInflight('inf-rebind-revert', newTurboTopic.data.id, 'n1')
  const blockedRevert = await reqJson('POST', `${base}/api/proposal/revert`, cookie, { id: rebindProp.id })
  assert.equal(blockedRevert.status, 409)
  assert.equal(blockedRevert.data.code, 'TOPIC_INFLIGHT')
  host.store.removeInflight('inf-rebind-revert')

  // Once idle, topic.rebind revert succeeds AND clears Session Turbo!
  const okRebindRevert = await reqJson('POST', `${base}/api/proposal/revert`, cookie, { id: rebindProp.id })
  assert.equal(okRebindRevert.status, 200)
  const afterRebindRevert = host.store.needTopic(newTurboTopic.data.id)
  assert.equal(afterRebindRevert.cwd, workDir)
  assert.equal(afterRebindRevert.settings.mode, undefined)
  assert.equal(afterRebindRevert.settings.turboSession, undefined)

  // 10. P2-5: Outbox Turbo Replay Guard — queued Turbo jobs MUST fail on reconnect flush and NEVER replay!
  host.hub.disconnect('n1', link)
  const deliveredBeforeFlush = delivered.length
  const turboJobId = 'send:stale-turbo-1'
  host.store.putReceipt({ id: 'stale-turbo-1', topic: newTurboTopic.data.id, state: 'pending', at: Date.now() })
  host.store.putInflight('stale-turbo-1', newTurboTopic.data.id, 'n1')
  host.store.putOutbox({
    id: turboJobId,
    topic: host.store.needTopic(newTurboTopic.data.id),
    command: {
      op: 'send',
      input: { id: 'stale-turbo-1', text: 'do not replay', settings: { mode: 'turbo', turboSession: 'true' } },
    },
  })
  host.hub.connect(
    {
      id: 'n1',
      name: 'AGY Box',
      online: true,
      platform: 'win32',
      folders: [workDir, workDir2],
      drivers: [{ id: 'agy', adapter: 'agy', label: 'Antigravity' }],
    },
    link,
  )
  const replayedOnFlush = delivered.slice(deliveredBeforeFlush)
  assert.equal(
    replayedOnFlush.some((c) => c.op === 'send' && (c.input.id === 'stale-turbo-1' || c.input.settings?.mode === 'turbo')),
    false,
    'flushOutbox must NEVER replay Turbo jobs',
  )
  assert.equal(host.store.getOutbox(turboJobId), undefined, 'Turbo job must be dropped from outbox')
  assert.equal(host.store.needReceipt('stale-turbo-1').state, 'failed')
  assert.equal(
    (host.store.stmt('SELECT COUNT(*) AS n FROM inflight WHERE id = ?').get('stale-turbo-1') as { n: number }).n,
    0,
  )
  const failedEvents = host.hub
    .read(0, newTurboTopic.data.id)
    .flatMap((c) => (c.type === 'entry' && c.entry.id === 'stale-turbo-1' ? [c.entry] : []))
  assert.ok(failedEvents.some((e) => e.state === 'failed' && (e.detail as any)?.code === 'TURBO_OFFLINE_BLOCKED'))
})

test('P15 Complete Node Lifecycle: join-info, live folders CRUD + project ref guard, and safe offline remove + revokePairedNode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p15-nodes-'))
  const ws1 = join(dir, 'ws1')
  const ws2 = join(dir, 'ws2')
  await mkdir(ws1, { recursive: true })
  await mkdir(ws2, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host'),
    secret,
    publicUrl: 'https://tycho.example.test',
    nodes: {},
  })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })
  const cookie = await login(base, secret)

  // 1. GET /api/machines/join-info filters strictly to kind='node' admissions + resolves publicUrl & OS commands
  const browserAdmit = await fetch(`${base}/api/admissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'browser', device: 'Chrome' }),
  })
  assert.equal(browserAdmit.status, 200)
  const nodeAdmitRes = await fetch(`${base}/api/admissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'node', nodeId: 'paired-box', nodeName: 'Paired Box' }),
  })
  assert.equal(nodeAdmitRes.status, 200)
  const nodeAdmit = await nodeAdmitRes.json()
  assert.equal(nodeAdmit.publicUrl, 'https://tycho.example.test')

  const joinInfo = await reqJson('GET', `${base}/api/machines/join-info`, cookie)
  assert.equal(joinInfo.status, 200)
  assert.equal(joinInfo.data.publicUrl, 'https://tycho.example.test')
  assert.ok(joinInfo.data.commands.powershell.includes('tycho node join "https://tycho.example.test"'))
  assert.ok(joinInfo.data.commands.unix.includes("tycho node join 'https://tycho.example.test'"))
  assert.equal(joinInfo.data.activeAdmissions.length, 1)
  assert.equal(joinInfo.data.activeAdmissions[0].id, nodeAdmit.id)
  assert.equal(joinInfo.data.activeAdmissions[0].kind, 'node')

  // Approve and claim the paired node -> obtains paired nodeSecret
  const decided = await reqJson('POST', `${base}/api/admissions/decide`, cookie, {
    id: nodeAdmit.id,
    decision: 'approve',
    nodeId: 'paired-box',
  })
  assert.equal(decided.status, 200)
  const claimedRes = await fetch(`${base}/api/admissions/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: nodeAdmit.id, code: nodeAdmit.code }),
  })
  assert.equal(claimedRes.status, 200)
  const claimed = await claimedRes.json()
  assert.equal(claimed.nodeId, 'paired-box')
  const pairedSecret: string = claimed.secret

  // Connect paired-box over real WS so AuthManager caches its secretHash in authorizedNodes!
  let nodeFolders = [ws1]
  const wsUrl = base.replace(/^http/, 'ws') + '/link'
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${pairedSecret}` } })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  ws.on('message', (raw) => {
    const packet = JSON.parse(raw.toString()) as ToNode
    if (packet.type === 'inspect' && packet.op === 'manage_folders') {
      const req = JSON.parse(packet.arg) as { action: 'add' | 'remove'; path: string }
      if (req.action === 'add') {
        if (!nodeFolders.includes(req.path)) nodeFolders = [...nodeFolders, req.path]
      } else {
        nodeFolders = nodeFolders.filter((f) => f !== req.path)
      }
      ws.send(JSON.stringify({
        type: 'result',
        id: packet.id,
        value: { folders: nodeFolders, path: req.path, changed: true },
      } satisfies ToHost))
    }
  })
  ws.send(JSON.stringify({
    type: 'hello',
    version: '3.0.0',
    protocolVersion: 1,
    machine: {
      id: 'paired-box',
      name: 'Paired Box',
      online: true,
      platform: process.platform,
      folders: nodeFolders,
      drivers: [{ id: 'codex', label: 'Codex' }],
    },
  } satisfies ToHost))
  await waitFor(() => host.hub.live.has('paired-box'))

  // Also register a second machine for shared skill_grants / accounts verification
  host.store.putMachine({ id: 'keep-box', name: 'Keep Box', online: false, platform: 'linux', folders: [ws1], drivers: [{ id: 'codex', label: 'Codex' }] })

  // 2. POST /api/machines/folders: add -> create project -> remove guarded by 409 -> remove with force: true
  const addFolder = await reqJson('POST', `${base}/api/machines/folders`, cookie, {
    node: 'paired-box',
    action: 'add',
    path: ws2,
  })
  assert.equal(addFolder.status, 200)
  assert.deepEqual(addFolder.data.folders, [ws1, ws2])
  assert.deepEqual(host.store.needMachine('paired-box').folders, [ws1, ws2])

  const proj = host.hub.project({ name: 'FolderRefProj', node: 'paired-box', driver: 'codex', cwd: ws2, machines: ['paired-box', 'keep-box'] })
  const topic = host.hub.topic({ project: proj.id, name: 'ActiveChat' })

  const rmGuarded = await reqJson('POST', `${base}/api/machines/folders`, cookie, {
    node: 'paired-box',
    action: 'remove',
    path: ws2,
  })
  assert.equal(rmGuarded.status, 409)
  assert.equal(rmGuarded.data.code, 'FOLDER_REFERENCED_BY_PROJECTS')
  assert.deepEqual(rmGuarded.data.detail.projectNames, ['FolderRefProj'])

  // Inflight blocks even with force: true
  host.store.putInflight('inf-folder', topic.id, 'paired-box')
  const rmInflight = await reqJson('POST', `${base}/api/machines/folders`, cookie, {
    node: 'paired-box',
    action: 'remove',
    path: ws2,
    force: true,
  })
  assert.equal(rmInflight.status, 409)
  assert.equal(rmInflight.data.code, 'FOLDER_INFLIGHT')
  host.store.removeInflight('inf-folder')

  const rmForced = await reqJson('POST', `${base}/api/machines/folders`, cookie, {
    node: 'paired-box',
    action: 'remove',
    path: ws2,
    force: true,
  })
  assert.equal(rmForced.status, 200)
  assert.deepEqual(rmForced.data.folders, [ws1])

  // 3. POST /api/machines/remove guards: online -> inflight -> running op -> unconfirmed transfer -> active bindings -> forceUnbind!
  const rmOnline = await reqJson('POST', `${base}/api/machines/remove`, cookie, { id: 'paired-box' })
  assert.equal(rmOnline.status, 409)
  assert.equal(rmOnline.data.code, 'NODE_ONLINE')

  // Disconnect paired-box cleanly
  ws.close()
  await waitFor(() => !host.hub.live.has('paired-box'))

  // Guard: inflight
  host.store.putInflight('inf-rm', topic.id, 'paired-box')
  assert.equal((await reqJson('POST', `${base}/api/machines/remove`, cookie, { id: 'paired-box' })).data.code, 'NODE_INFLIGHT')
  host.store.removeInflight('inf-rm')

  // Guard: running operation
  host.store.putOperation({
    id: 'op-run',
    project: proj.id,
    origin: { actor: 'owner' },
    request_id: 'r1',
    action: { kind: 'sync', machine_id: 'paired-box' },
    state: 'running',
    at: Date.now(),
  })
  assert.equal((await reqJson('POST', `${base}/api/machines/remove`, cookie, { id: 'paired-box' })).data.code, 'NODE_OPERATION_RUNNING')
  host.store.putOperation({
    id: 'op-run',
    project: proj.id,
    origin: { actor: 'owner' },
    request_id: 'r1',
    action: { kind: 'sync', machine_id: 'paired-box' },
    state: 'completed',
    at: Date.now(),
  })

  // Guard: unconfirmed transfer
  host.store.putTransfer({ id: 'tr-1', project: proj.id, topic: topic.id, snapshotId: 'snap-1', node: 'paired-box', cwd: ws1, state: 'unconfirmed' })
  assert.equal((await reqJson('POST', `${base}/api/machines/remove`, cookie, { id: 'paired-box' })).data.code, 'NODE_TRANSFER_UNCONFIRMED')
  host.store.putTransfer({ id: 'tr-1', project: proj.id, topic: topic.id, snapshotId: 'snap-1', node: 'paired-box', cwd: ws1, state: 'confirmed' })

  // Seed outbox + pending_request + scopes + login_attempts + skill_grants + accounts + meta_kv + historical usage/events/receipts
  host.store.putReceipt({ id: 'queued-msg', topic: topic.id, state: 'pending', at: Date.now() })
  host.store.putReceipt({ id: 'done-msg', topic: topic.id, state: 'completed', at: Date.now() })
  host.store.putOutbox({ id: 'send:queued-msg', topic, command: { op: 'send', input: { id: 'queued-msg', text: 'queued' } } })
  host.store.putPendingRequest({ topic: topic.id, request: 'perm-1', choices: ['allow'] })
  host.store.putScope({ tokenHash: 'tok-hash-1', projectId: proj.id, topicId: topic.id, nodeId: 'paired-box' })
  host.store.putLoginAttempt('la-1', 'paired-box', 'b1')
  host.store.putSkillGrant('sg-solo', { source: 's1', slug: 'solo-skill', revision: '1', machines: ['paired-box'] })
  host.store.putSkillGrant('sg-shared', { source: 's1', slug: 'shared-skill', revision: '1', machines: ['paired-box', 'keep-box'] })
  host.store.putAccountRegistration('["codex","id1"]', { adapter: 'codex', identity: 'id1', name: 'Reg1', nodes: ['paired-box', 'keep-box'], updated: Date.now() })
  host.store.putMeta('quota-snapshot', 'paired-box', { updatedAt: Date.now() })
  host.store.putMeta('driver-controls', 'paired-box:codex', [{ id: 'model', label: 'M', options: [{ id: 'a', label: 'A' }] }], 'paired-box')
  host.store.putMeta('driver-commands', 'paired-box:codex', [{ id: 'c1', name: 'plan', trigger: '/', kind: 'command' }], 'paired-box')
  host.store.putMeta('project-logins', proj.id, { projectId: proj.id, pinned: { node: 'paired-box', driver: 'codex' }, allowlist: ['paired-box:codex', 'keep-box:codex'], updatedAt: Date.now() }, proj.id)
  host.store.putAccountUsage('u-hist', { node: 'paired-box', driver: 'codex', project: proj.id, turns: 5, billed: 5, input: 1000, output: 500, cached: 0, written: 0, cost: 0.05, priced: 5, duration: 1200, durations: 5, failed: 0 })
  host.hub.record(topic.id, { type: 'answer', text: 'historical transcript preserved' })

  // Guard: active bindings without forceUnbind -> 409 NODE_HAS_BINDINGS
  const impact = await reqJson('GET', `${base}/api/machines/remove-impact?id=paired-box`, cookie)
  assert.equal(impact.status, 200)
  assert.equal(impact.data.activeTopics, 1)
  assert.equal(impact.data.queuedOutbox, 1)
  const rmBlocked = await reqJson('POST', `${base}/api/machines/remove`, cookie, { id: 'paired-box' })
  assert.equal(rmBlocked.status, 409)
  assert.equal(rmBlocked.data.code, 'NODE_HAS_BINDINGS')
  assert.equal(rmBlocked.data.detail.activeTopics, 1)

  // Execute forceUnbind: true
  const rmOk = await reqJson('POST', `${base}/api/machines/remove`, cookie, { id: 'paired-box', forceUnbind: true })
  assert.equal(rmOk.status, 200)
  assert.equal(rmOk.data.ok, true)
  assert.equal(rmOk.data.unboundTopics, 1)
  assert.deepEqual(rmOk.data.unboundProjects, [proj.id])
  assert.equal(rmOk.data.clearedOutbox, 1)

  // Verify atomic cleanup
  assert.equal(host.store.getMachine('paired-box'), undefined)
  const updatedProj = host.store.needProject(proj.id)
  assert.equal(updatedProj.node, undefined)
  assert.deepEqual(updatedProj.machines, ['keep-box'])
  const updatedTopic = host.store.needTopic(topic.id)
  assert.equal(updatedTopic.node, '')
  assert.equal(updatedTopic.driver, '')
  assert.equal(updatedTopic.thread, undefined)
  assert.equal(host.store.listPendingRequests(topic.id).length, 0)
  assert.equal(host.store.listOutbox('paired-box').length, 0)
  assert.equal(host.store.needReceipt('queued-msg').state, 'failed')
  assert.equal(host.store.getScope('tok-hash-1'), undefined)
  assert.equal(host.store.listSkillGrants().length, 1)
  assert.deepEqual(host.store.listSkillGrants<any>()[0].machines, ['keep-box'])
  assert.deepEqual(host.store.getAccountRegistration<any>('["codex","id1"]')?.nodes, ['keep-box'])
  assert.equal(host.store.getMeta('paired-node-auth', 'paired-box'), undefined)
  assert.equal(host.store.getMeta('quota-snapshot', 'paired-box'), undefined)
  assert.equal(host.store.getMeta('driver-controls', 'paired-box:codex'), undefined)
  assert.equal(host.store.getMeta('driver-commands', 'paired-box:codex'), undefined)
  const scrubbedScope = host.store.getMeta<any>('project-logins', proj.id)
  assert.equal(scrubbedScope.pinned, undefined)
  assert.deepEqual(scrubbedScope.allowlist, ['keep-box:codex'])

  // Verify historical ledger preserved untouched
  assert.equal(host.store.getAccountUsage<any>('u-hist')?.turns, 5)
  assert.equal(host.store.needReceipt('done-msg').state, 'completed')
  assert.ok(host.store.searchEvents('historical transcript preserved').length >= 1)

  // Verify auth.revokePairedNode purged in-memory auth: reconnect with old pairedSecret MUST be rejected!
  assert.equal(
    host.auth.identifyNode({ headers: { authorization: `Bearer ${pairedSecret}` } } as any, host.store),
    undefined,
  )
  const reconnectWs = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${pairedSecret}` } })
  const errEv = await new Promise<Error | null>((resolve) => {
    reconnectWs.once('error', (err) => resolve(err))
    reconnectWs.once('open', () => { reconnectWs.terminate(); resolve(null) })
  })
  assert.ok(errEv, 'removed paired node must NOT be able to reconnect')
})

test('P15 Channels Test Fire (POST /api/im/test): bypasses DND/notify, 0 im_notices/timeline pollution, 503 offline & 502 rejected', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p15-imtest-'))
  const secret = randomBytes(24).toString('hex')
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(gateway, 'listening')
  const wsPort = (gateway.address() as { port: number }).port

  let wecomRejectNext = false
  const frames: Frame[] = []
  gateway.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame
      frames.push(f)
      const errcode = f.cmd === 'aibot_send_msg' && wecomRejectNext ? 40001 : 0
      ws.send(JSON.stringify({ headers: f.headers, errcode, body: { msgid: `m-${f.headers.req_id}` } }))
    })
  })

  const host = new Host({
    data: join(dir, 'host'),
    secret,
    nodes: {},
    routes: [imRoute, proposalsRoute],
    publicRoute: imPublicRoute,
  })
  const base = await host.listen()
  const stopIm = attachIm(host.hub)
  t.after(async () => {
    stopIm()
    for (const c of gateway.clients) c.terminate()
    gateway.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  host.hub.connect(
    { id: 'n1', name: 'N1', online: true, platform: 'linux', folders: [dir], drivers: [{ id: 'codex', label: 'Codex' }] },
    { deliver() {}, close() {} },
  )
  const proj = host.hub.project({ name: 'ImTestProj', node: 'n1', driver: 'codex', cwd: dir })
  const topic = host.hub.topic({ project: proj.id, name: 'ImTestTopic' })
  const cookie = await login(base, secret)

  await reqJson('POST', `${base}/api/im/config`, cookie, { id: 'bot1', secret: 'bot-sec', url: `ws://127.0.0.1:${wsPort}` })
  await waitFor(async () => (await reqJson('GET', `${base}/api/im/status`, cookie)).data.connection === 'ready')
  const bindRes = await reqJson('POST', `${base}/api/im/bind`, cookie, { project: proj.id, topic: topic.id, actor: 'u1', group: false })
  assert.equal(bindRes.status, 200)
  const bindingId: string = bindRes.data.id

  // Enable full-day DND AND turn off notify toggle -> test fire MUST still bypass DND & deliver!
  await reqJson('POST', `${base}/api/im/dnd`, cookie, { project: proj.id, enabled: true, start: '00:00', end: '23:59', utcOffsetMinutes: 0 })
  await reqJson('POST', `${base}/api/im/toggles`, cookie, { channel: 'wecom', notify: false })

  const eventsBefore = (host.store.stmt('SELECT COUNT(*) AS n FROM events WHERE topic_id = ?').get(topic.id) as { n: number }).n
  const noticesBefore = (host.store.stmt('SELECT COUNT(*) AS n FROM im_notices').get() as { n: number }).n
  const outboxBefore = (host.store.stmt('SELECT COUNT(*) AS n FROM im_outbox').get() as { n: number }).n

  const okRes = await reqJson('POST', `${base}/api/im/test`, cookie, { binding: bindingId, message: '自检消息 123' })
  assert.equal(okRes.status, 200)
  assert.equal(okRes.data.ok, true)
  assert.equal(okRes.data.channel, 'wecom')
  assert.equal(okRes.data.binding, bindingId)
  assert.equal(okRes.data.state, 'sent')
  assert.equal(okRes.data.notifyDisabled, true)
  assert.ok(frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content === '自检消息 123'))

  // Zero im_notices, zero im_outbox, zero topic timeline pollution!
  assert.equal((host.store.stmt('SELECT COUNT(*) AS n FROM events WHERE topic_id = ?').get(topic.id) as { n: number }).n, eventsBefore)
  assert.equal((host.store.stmt('SELECT COUNT(*) AS n FROM im_notices').get() as { n: number }).n, noticesBefore)
  assert.equal((host.store.stmt('SELECT COUNT(*) AS n FROM im_outbox').get() as { n: number }).n, outboxBefore)

  // Channel rejection -> 502 IM_DELIVERY_REJECTED
  wecomRejectNext = true
  const rejRes = await reqJson('POST', `${base}/api/im/test`, cookie, { binding: bindingId })
  assert.equal(rejRes.status, 502)
  assert.equal(rejRes.data.code, 'IM_DELIVERY_REJECTED')
  wecomRejectNext = false

  // Offline Weixin channel -> 503 IM_CHANNEL_NOT_READY
  const wxOff = await reqJson('POST', `${base}/api/im/test`, cookie, { channel: 'weixin' })
  assert.equal(wxOff.status, 503)
  assert.equal(wxOff.data.code, 'IM_CHANNEL_NOT_READY')

  // Disconnect WeCom gateway -> 503 IM_CHANNEL_NOT_READY
  for (const c of gateway.clients) c.terminate()
  gateway.close()
  await waitFor(async () => {
    const st = await reqJson('GET', `${base}/api/im/status`, cookie)
    return st.data.connection !== 'ready'
  })
  const offRes = await reqJson('POST', `${base}/api/im/test`, cookie, { binding: bindingId })
  assert.equal(offRes.status, 503)
  assert.equal(offRes.data.code, 'IM_CHANNEL_NOT_READY')

  // Weixin personal test fire without binding (after QR login + initial message context activation)
  const wxSent: string[] = []
  const wxBatches: string[] = [
    JSON.stringify({
      msgs: [{
        message_id: 9001,
        from_user_id: 'wx-user',
        to_user_id: 'wx-bot',
        message_type: 1,
        message_state: 2,
        context_token: 'ctx-1',
        item_list: [{ type: 1, text_item: { text: '状态' } }],
      }],
      get_updates_buf: 'c1',
    }),
  ]
  const wxOrigin = 'https://ilinkai.weixin.qq.com'
  const wxHost = new Host({ data: join(dir, 'wx-host'), secret, nodes: {}, routes: [imRoute] })
  const wxBase = await wxHost.listen()
  const stopWx = attachIm(wxHost.hub, (async (url, opts) => {
    const u = new URL(String(url))
    const body = opts?.body ? JSON.parse(String(opts.body)) : {}
    if (u.pathname.endsWith('/get_bot_qrcode')) return Response.json({ qrcode: 'q1', qrcode_img_content: 'qr-img' })
    if (u.pathname.endsWith('/get_qrcode_status')) {
      return Response.json({ status: 'confirmed', baseurl: wxOrigin, ilink_user_id: 'wx-user', ilink_bot_id: 'wx-bot', bot_token: 'tok' })
    }
    if (u.pathname.endsWith('/getupdates')) {
      while (!wxBatches.length) await delay(15, undefined, { signal: opts?.signal ?? undefined })
      return new Response(wxBatches.shift())
    }
    wxSent.push(body.msg.item_list[0].text_item.text)
    return Response.json({})
  }) as typeof fetch)
  try {
    const wxCookie = await login(wxBase, secret)
    await reqJson('POST', `${wxBase}/api/im/weixin/start`, wxCookie, {})
    await reqJson('POST', `${wxBase}/api/im/weixin/poll`, wxCookie, {})
    await waitFor(async () => (await reqJson('GET', `${wxBase}/api/im/status`, wxCookie)).data.personal.status === 'ready')

    const wxOk = await reqJson('POST', `${wxBase}/api/im/test`, wxCookie, { channel: 'weixin', message: '微信直连测试' })
    assert.equal(wxOk.status, 200)
    assert.equal(wxOk.data.ok, true)
    assert.equal(wxOk.data.channel, 'weixin')
    assert.equal(wxOk.data.state, 'sent')
    assert.ok(wxSent.includes('微信直连测试'))
    assert.equal((wxHost.store.stmt('SELECT COUNT(*) AS n FROM im_notices').get() as { n: number }).n, 0)
  } finally {
    stopWx()
    await wxHost.close()
  }
})
