import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Entry, Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { NativeEvent } from '../contracts/native.ts'
import { MAX_UPLOAD } from '../contracts/protocol.ts'
import { Store, type StoredFile } from '../store/store.ts'
import { AuthManager } from './auth.ts'
import { Hub } from './hub.ts'
import { NodeLinkServer } from './node-link.ts'
import { SseBroker } from './sse.ts'

export type Request = {
  url: URL
  method: string
  req: IncomingMessage
  res: ServerResponse
  body: any
  hub: Hub
  store: Store
  login: string
  data: string
}

export type Route = (req: Request) => unknown

export type Config = {
  data: string
  secret: string
  nodes: Record<string, string>
  port?: number
  assets?: string
  routes?: Route[]
  publicRoute?: Route
}

const STATIC_ASSETS: Record<string, string> = {
  'index.html': 'text/html',
  'app.js': 'text/javascript',
  'style.css': 'text/css',
  'app.css': 'text/css',
  'favicon.svg': 'image/svg+xml',
  'manifest.webmanifest': 'application/manifest+json',
  'sw.js': 'text/javascript',
  'icon-192.png': 'image/png',
  'icon-512.png': 'image/png',
}

const DEFAULT_ASSETS_DIR = join(import.meta.dirname, '..', '..', 'dist')

const CSP_HEADER =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"

function detectFileMime(bytes: Buffer, declaredMime: string | undefined): string {
  const prefix = bytes.subarray(0, 16).toString('hex')
  if (prefix.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (prefix.startsWith('ffd8ff')) return 'image/jpeg'
  if (/^474946383[79]61/.test(prefix)) return 'image/gif'
  if (/^52494646.{8}57454250/.test(prefix)) return 'image/webp'
  if (prefix.startsWith('255044462d')) return 'application/pdf'
  if (declaredMime && ['application/json', 'text/csv', 'text/markdown', 'text/plain'].includes(declaredMime)) {
    return declaredMime
  }
  return 'application/octet-stream'
}

export async function content(req: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    ensure(length <= limit, '内容超出大小限制', 413, 'PAYLOAD_TOO_LARGE')
    parts.push(chunk)
  }
  return Buffer.concat(parts)
}

export function json(res: ServerResponse, body: unknown): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

function readPagedEntries(store: Store, topicId: string, after: number, before?: number, limit?: number): Entry[] {
  const conditions = ['topic_id = ?', 'data_json IS NOT NULL', 'seq > ?']
  const params: Array<string | number> = [topicId, after]
  if (before !== undefined) {
    conditions.push('seq < ?')
    params.push(before)
  }
  const sql = `SELECT seq, topic_id, time, data_json FROM events WHERE ${conditions.join(' AND ')} ORDER BY seq DESC LIMIT ?`
  params.push(limit ?? 200)
  const rows = store.stmt(sql).all(...params) as Array<{
    seq: number
    topic_id: string
    time: number
    data_json: string
  }>
  return rows.reverse().map((row) => ({
    ...(JSON.parse(row.data_json) as NativeEvent),
    seq: Number(row.seq),
    time: Number(row.time),
    topic: String(row.topic_id),
  }))
}

export class Host {
  config: Config
  store: Store
  hub: Hub
  auth: AuthManager
  sse = new SseBroker()
  nodeLink: NodeLinkServer
  server = createServer((req, res) => void this.http(req, res))
  onClose: Array<() => void> = []
  private pulse: NodeJS.Timeout

  constructor(config: Config) {
    this.config = config
    this.auth = new AuthManager(config.secret, config.nodes)
    this.store = new Store(join(config.data, 'host.db'))
    this.hub = new Hub(this.store)
    this.nodeLink = new NodeLinkServer(this.auth, this.store, this.hub)

    this.server.on('upgrade', (req, socket, head) => {
      this.nodeLink.handleUpgrade(req, socket, head)
    })

    this.pulse = setInterval(() => {
      this.sse.heartbeat((sessionHash) => this.auth.isSignedIn(this.store, sessionHash))
      this.nodeLink.pingAll()
    }, 15_000)
    this.pulse.unref()
  }

  get sockets() {
    return this.nodeLink.sockets
  }

  get clients() {
    return this.sse.clients
  }

  async listen(): Promise<string> {
    this.server.listen(this.config.port ?? 0, '127.0.0.1')
    await once(this.server, 'listening')
    const addr = this.server.address()
    ensure(addr && typeof addr !== 'string', '本地监听失败')
    return `http://127.0.0.1:${addr.port}`
  }

  async close(): Promise<void> {
    for (const fn of this.onClose.splice(0)) {
      fn()
    }
    clearInterval(this.pulse)
    this.sse.closeAll()
    this.nodeLink.closeAll()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
    this.store.close()
  }

  private async serveFile(fileId: string, res: ServerResponse, topic?: Topic): Promise<void> {
    const file = this.store.needFile(fileId)
    ensure(!topic || topic.project === file.project, '附件不属于当前项目', 403)
    const bytes = await readFile(join(this.config.data, 'files', file.path))
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    res.setHeader('Content-Type', 'application/octet-stream')
    res.end(bytes)
  }

  private async parseJsonBody(req: IncomingMessage): Promise<any> {
    const bytes = await content(req, 2 * 1024 * 1024)
    try {
      const value = JSON.parse(bytes.toString() || '{}')
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value
      }
    } catch {
      // handled below
    }
    throw new Fault('请求格式不正确', 400, 'INVALID_JSON')
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { config, hub, store } = this
    let writing = false
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', CSP_HEADER)

    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname
      const method = req.method || 'GET'

      // Allow /api/login, /api/logout, and /api/maintenance during draining/paused so admins are never locked out.
      if (method === 'POST' && !['/api/maintenance', '/api/logout', '/api/login'].includes(path)) {
        ensure(!hub.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
        writing = true
        hub.activeWrites++
      }

      const param = (key: string) => required(url.searchParams.get(key), key)
      const assetName = path === '/' ? 'index.html' : path.slice(1)
      if (method === 'GET' && Object.hasOwn(STATIC_ASSETS, assetName)) {
        const bytes = await readFile(join(config.assets ?? DEFAULT_ASSETS_DIR, assetName))
        res.setHeader('Content-Type', `${STATIC_ASSETS[assetName]}; charset=utf-8`)
        res.end(bytes)
        return
      }

      const login = this.auth.parseSessionHash(req)
      const request: Request = {
        url,
        req,
        res,
        method,
        body: undefined,
        hub,
        store,
        login,
        data: config.data,
      }

      if (config.publicRoute) {
        const result = await config.publicRoute(request)
        if (res.headersSent) return
        if (result !== undefined) return json(res, result)
      }

      if (path === '/node/file' && method === 'GET') {
        const topic = store.needTopic(param('topic'))
        ensure(this.auth.identifyNode(req) === topic.node, '没有该话题的附件访问权', 403)
        await this.serveFile(param('id'), res, topic)
        return
      }

      ensure(method === 'GET' || (method === 'POST' && req.headers['x-tycho'] === '1'), '请求来源无效', 403)
      this.auth.verifyOrigin(req)

      const isPost = method === 'POST'
      if (isPost && path === '/api/login') {
        const body = await this.parseJsonBody(req)
        this.auth.verifyConsoleSecret(body.secret)
        const { cookie } = this.auth.createSession(store, req.headers['user-agent'])
        res.setHeader('Set-Cookie', cookie)
        return json(res, { ok: true })
      }

      ensure(this.auth.isSignedIn(store, login), '请连接控制台', 401, 'UNAUTHENTICATED')

      if (isPost && path === '/api/logout') {
        const cookie = this.auth.destroySession(store, login)
        this.sse.disconnectSession(login)
        res.setHeader('Set-Cookie', cookie)
        return json(res, { ok: true })
      }

      if (isPost && path === '/api/upload') {
        const projectId = store.needProject(param('project')).id
        const bytes = await content(req, MAX_UPLOAD)
        const folder = join(config.data, 'files')
        await mkdir(folder, { recursive: true, mode: 0o700 })
        const file: StoredFile = {
          path: uid(),
          project: projectId,
          name: basename(param('name')).slice(0, 210),
          size: bytes.length,
          mime: detectFileMime(bytes, req.headers['content-type']),
        }
        await writeFile(join(folder, file.path), bytes, { mode: 0o600, flag: 'wx' })
        return json(res, store.putFile(file))
      }

      if (!isPost && path === '/api/file') {
        await this.serveFile(param('id'), res)
        return
      }

      const after = Number(req.headers['last-event-id'] || url.searchParams.get('after') || 0)
      if (!isPost && path === '/api/stream') {
        this.sse.stream(res, login, after, hub)
        return
      }
      if (!isPost && path === '/api/state') {
        return json(res, hub.state())
      }
      if (!isPost && path === '/api/entries') {
        const topicId = param('topic')
        const beforeRaw = url.searchParams.get('before')
        const limitRaw = url.searchParams.get('limit')
        if (beforeRaw !== null || limitRaw !== null) {
          const before = beforeRaw !== null ? Number(beforeRaw) : undefined
          const limit = limitRaw !== null ? Number(limitRaw) : undefined
          if (before !== undefined) ensure(Number.isSafeInteger(before) && before > 0, 'before 参数无效')
          if (limit !== undefined) ensure(Number.isSafeInteger(limit) && limit > 0, 'limit 参数无效')
          const clamped = limit !== undefined ? Math.min(limit, 1000) : 200
          return json(res, readPagedEntries(store, topicId, after, before, clamped))
        }
        return json(
          res,
          hub.read(after, topicId).flatMap((item) => (item.type === 'entry' ? [item.entry] : [])),
        )
      }

      if (isPost) {
        const body = (request.body = await this.parseJsonBody(req))
        if (path === '/api/project') return json(res, store.write(() => hub.project(body)))
        if (path === '/api/topic') return json(res, store.write(() => hub.topic(body)))
        if (path === '/api/observe') return json(res, { observing: hub.observe(required(body.topic)) })
        if (path === '/api/send') return json(res, hub.send(body))
        if (path === '/api/respond') {
          await hub.answer(required(body.topic), required(body.request), body.choice, body.value)
          return json(res, { ok: true })
        }
        if (path === '/api/cancel') {
          store.write(() => {
            const topic = store.needTopic(required(body.topic))
            ensure(hub.live.has(topic.node), '执行节点离线，无法取消', 409)
            hub.command(topic, { op: 'cancel' })
          })
          return json(res, { ok: true })
        }
      }

      for (const route of config.routes ?? []) {
        const reply = await route(request)
        if (res.headersSent) return
        if (reply !== undefined) return json(res, reply)
      }

      throw new Fault('找不到此功能', 404, 'NOT_FOUND')
    } catch (err) {
      if (res.headersSent) {
        res.end()
        return
      }
      res.statusCode = err instanceof Fault ? err.status : 500
      json(res, { error: err instanceof Fault ? err.message : '请求处理失败' })
    } finally {
      if (writing) hub.activeWrites--
    }
  }
}
