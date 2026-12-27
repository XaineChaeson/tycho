import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Open } from '../src/contracts/native.ts'
import { TYCHO_PROTOCOL_VERSION, TYCHO_VERSION } from '../src/contracts/protocol.ts'
import { Host } from '../src/host/server.ts'
import { AgentNode } from '../src/node/node.ts'
import { until } from './rig.ts'

/**
 * Exact replica of `gcp-vm` `/etc/nginx/conf.d/tycho.conf`:
 * HTTP/1.1 proxy with `proxy_set_header Connection ""` and NO WebSocket `Upgrade` forwarding,
 * streaming unbuffered responses (SSE) cleanly to the upstream `reverseProxyPort`.
 */
async function startWsStrippingProxy(upstreamPort: number): Promise<{
  url: string
  server: Server
  wsStrippedCount: () => number
  dropStreams: () => void
  close: () => Promise<void>
}> {
  let wsStripped = 0
  const activeDownstreams = new Set<import('node:http').ServerResponse>()
  const server = createServer((clientReq, clientRes) => {
    const hadUpgrade = Boolean(clientReq.headers.upgrade)
    if (hadUpgrade) wsStripped++
    const headers: Record<string, string | string[] | undefined> = { ...clientReq.headers }
    delete headers.upgrade
    delete headers.connection
    delete headers['sec-websocket-key']
    delete headers['sec-websocket-version']
    delete headers['sec-websocket-extensions']
    headers['x-forwarded-for'] = '127.0.0.1'
    headers['x-forwarded-proto'] = 'http'

    const upstreamReq = httpRequest(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        method: clientReq.method,
        path: clientReq.url,
        headers,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        if ((upstreamRes.headers['content-type'] ?? '').includes('text/event-stream')) {
          activeDownstreams.add(clientRes)
          clientRes.on('close', () => activeDownstreams.delete(clientRes))
        }
        upstreamRes.pipe(clientRes)
      },
    )
    upstreamReq.on('error', () => {
      if (!clientRes.headersSent) clientRes.writeHead(502).end()
      else clientRes.end()
    })
    clientRes.on('close', () => {
      if (!clientRes.writableEnded) upstreamReq.destroy()
    })
    clientReq.pipe(upstreamReq)
  })
  // Mirror Nginx without `Upgrade`: treat upgrade requests as plain HTTP without 101 switching
  server.on('upgrade', (req, socket) => {
    wsStripped++
    const upstreamReq = httpRequest(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        method: 'GET',
        path: req.url,
        headers: {
          host: req.headers.host ?? `127.0.0.1:${upstreamPort}`,
          authorization: req.headers.authorization ?? '',
          'x-forwarded-for': '127.0.0.1',
        },
      },
      (upstreamRes) => {
        const chunks: Buffer[] = []
        upstreamRes.on('data', (c: Buffer) => chunks.push(c))
        upstreamRes.on('end', () => {
          const body = Buffer.concat(chunks)
          socket.end(
            `HTTP/1.1 ${upstreamRes.statusCode ?? 426} Upgrade Required\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n` +
              body.toString('utf8'),
          )
        })
      },
    )
    upstreamReq.on('error', () => socket.destroy())
    upstreamReq.end()
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('proxy bind failed')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    server,
    wsStrippedCount: () => wsStripped,
    dropStreams: () => {
      for (const res of [...activeDownstreams]) {
        res.destroy()
      }
    },
    close: async () => {
      for (const res of [...activeDownstreams]) res.destroy()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}

test('HTTP/1.1 SSE + POST fallback: auto-switches behind WS-stripping proxy, streams turns, runs inspect RPC & reconnects cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-http-link-'))
  const hostData = join(root, 'host')
  const nodeData = join(root, 'node')
  const workDir = join(root, 'work')
  const { mkdir } = await import('node:fs/promises')
  await Promise.all([mkdir(hostData, { recursive: true }), mkdir(nodeData, { recursive: true }), mkdir(workDir, { recursive: true })])

  const consoleSecret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const nodeId = 'node-behind-nginx'

  const host = new Host({
    data: hostData,
    secret: consoleSecret,
    nodes: {},
    port: 0,
    reverseProxyPort: 0,
    trustProxy: true,
  })
  host.auth.registerPairedNode(host.store, nodeId, nodeSecret)
  await host.listen()
  assert.ok(host.proxyUrl, 'reverseProxyPort should be bound')
  const proxyPort = Number(new URL(host.proxyUrl).port)
  const proxy = await startWsStrippingProxy(proxyPort)

  const open: Open = async (_cfg, emit) => ({
    async send({ id, text }) {
      emit({ type: 'ack', id })
      emit({ type: 'start', turn: id, id })
      emit({ type: 'delta', turn: id, id, text: 'part-1 ' })
      emit({ type: 'delta', turn: id, id, text: 'part-2' })
      emit({ type: 'answer', turn: id, id, text: `HTTP_ECHO:${text}` })
      emit({ type: 'end', turn: id, id, state: 'completed' })
    },
    async close() {},
  })

  const node = new AgentNode({
    id: nodeId,
    name: 'Behind-Nginx-Node',
    data: nodeData,
    url: proxy.url,
    secret: nodeSecret,
    folders: [workDir],
    drivers: [{ id: 'mock', label: 'Mock', adapter: 'mock', command: 'mock', open }],
  }).start()

  t.after(async () => {
    await node.close()
    await proxy.close()
    await host.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10 })
  })

  // 1. WS attempt hits 426 from WS-stripping proxy -> auto-falls back to HTTP/1.1 SSE + POST & exchanges hello/welcome
  await until(() => host.hub.live.has(nodeId) && node.hostWelcome !== undefined)
  assert.ok(proxy.wsStrippedCount() >= 1, 'must have attempted WS first and seen proxy strip Upgrade')
  assert.equal(node.activeTransport, 'http')
  assert.equal(node.hostWelcome?.version, TYCHO_VERSION)
  assert.equal(node.hostWelcome?.protocolVersion, TYCHO_PROTOCOL_VERSION)
  assert.equal(node.hostWelcome?.versionMismatch, false)

  // 2. Live turn streaming + stored event ack over SSE + POST
  const project = host.hub.project({ name: 'HTTP Link Project', node: nodeId, driver: 'mock', cwd: workDir })
  const topic = host.hub.topic({ project: project.id, name: 'Stream Topic' })
  const reqId = randomUUID()
  host.hub.send({ id: reqId, topic: topic.id, text: 'hello-over-http' })
  await until(() => host.store.readEvents(0, topic.id).some((c) => c.type === 'entry' && c.entry.type === 'end' && c.entry.id === reqId))
  const entries = host.store.readEvents(0, topic.id).flatMap((c) => (c.type === 'entry' ? [c.entry] : []))
  assert.equal(entries.find((e) => e.type === 'answer' && e.id === reqId)?.text, 'HTTP_ECHO:hello-over-http')
  await until(() => node.store.listOutEvents().length === 0)

  // 3. Inspect RPC works end-to-end over SSE + POST
  const inspectResult = (await host.hub.query(nodeId, 'directories', workDir)) as { folders?: unknown[]; files?: unknown[] }
  assert.ok(inspectResult && Array.isArray(inspectResult.folders) && Array.isArray(inspectResult.files))

  // 4. Heartbeat pingAll writes SSE keepalive cleanly, and stream drop triggers clean reconnect
  host.nodeLink.pingAll()
  proxy.dropStreams()
  await until(() => !host.hub.live.has(nodeId))
  await until(() => host.hub.live.has(nodeId))
  const reqId2 = randomUUID()
  host.hub.send({ id: reqId2, topic: topic.id, text: 'after-reconnect' })
  await until(() => host.store.readEvents(0, topic.id).some((c) => c.type === 'entry' && c.entry.type === 'end' && c.entry.id === reqId2))
  const entries2 = host.store.readEvents(0, topic.id).flatMap((c) => (c.type === 'entry' ? [c.entry] : []))
  assert.equal(entries2.find((e) => e.type === 'answer' && e.id === reqId2)?.text, 'HTTP_ECHO:after-reconnect')

  // 5. Security & error codes on /link, /link/stream, /link/send
  const plainLink = await fetch(`${proxy.url}/link`)
  assert.equal(plainLink.status, 426)

  const unauthStream = await fetch(`${proxy.url}/link/stream`, { headers: { 'x-tycho-session': 'sess-unauth-1' } })
  assert.equal(unauthStream.status, 401)

  const originRejected = await fetch(`${proxy.url}/link/stream`, {
    headers: { authorization: `Bearer ${nodeSecret}`, 'x-tycho-session': 'sess-origin-1', origin: 'https://evil.example' },
  })
  assert.equal(originRejected.status, 403)

  const mismatchNode = await fetch(`${proxy.url}/link/stream`, {
    headers: { authorization: `Bearer ${nodeSecret}`, 'x-tycho-node-id': 'wrong-node', 'x-tycho-session': 'sess-mismatch-1' },
  })
  assert.equal(mismatchNode.status, 403)

  const staleSend = await fetch(`${proxy.url}/link/send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeSecret}`, 'x-tycho-node-id': nodeId, 'x-tycho-session': 'nonexistent-session-id', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'accepted', id: 'x' }),
  })
  assert.equal(staleSend.status, 410)
})

test('HTTP/1.1 link transport: explicit transport="http" connects directly without WS attempt', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-http-direct-'))
  const hostData = join(root, 'host'), nodeData = join(root, 'node'), workDir = join(root, 'work')
  const { mkdir } = await import('node:fs/promises')
  await Promise.all([mkdir(hostData, { recursive: true }), mkdir(nodeData, { recursive: true }), mkdir(workDir, { recursive: true })])

  const consoleSecret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = new Host({ data: hostData, secret: consoleSecret, nodes: { 'http-only': nodeSecret }, port: 0 })
  const url = await host.listen()

  const node = new AgentNode({
    id: 'http-only',
    name: 'HTTP-Only',
    data: nodeData,
    url,
    secret: nodeSecret,
    transport: 'http',
    folders: [workDir],
    drivers: [],
  }).start()

  t.after(async () => {
    await node.close()
    await host.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10 })
  })

  await until(() => host.hub.live.has('http-only') && node.hostWelcome !== undefined)
  assert.equal(node.activeTransport, 'http')
  assert.equal(host.sockets.clients.size, 0)
})
