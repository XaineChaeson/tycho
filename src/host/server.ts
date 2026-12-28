import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { AssetManifest, Entry, State, Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { NativeEvent } from '../contracts/native.ts'
import { MAX_UPLOAD, sizeLimit, TYCHO_PROTOCOL_VERSION, TYCHO_VERSION } from '../contracts/protocol.ts'
import { Store, type StoredFile } from '../store/store.ts'
import { inside } from '../util/path.ts'
import { AuthManager } from './auth.ts'
import { desktopBridgeRoute, verifyDesktopRequestHeaders } from './desktop-bridge.ts'
import { DriverUpdateManager } from './driver-updates.ts'
import { hasAuthoritativeCatalog, Hub, overlayDriverControls } from './hub.ts'
import { NodeLinkServer, type NodeVersionMeta } from './node-link.ts'
import { SseBroker } from './sse.ts'

export type Request = {
  url: URL
  method: string
  req: IncomingMessage
  res: ServerResponse
  body: any
  hub: Hub
  driverUpdates: DriverUpdateManager
  store: Store
  login: string
  data: string
  publicUrl?: string
}

export type Route = (req: Request) => unknown

export type Config = {
  data: string
  secret: string
  nodes: Record<string, string>
  host?: string
  port?: number
  publicUrl?: string
  trustProxy?: boolean
  reverseProxyPort?: number
  maxFailedAttempts?: number
  rateWindowMs?: number
  assets?: string
  routes?: Route[]
  publicRoute?: Route
}

type ResolvedAssetEntry = {
  absPath: string
  mime: string
  immutable: boolean
}

const STATIC_ASSETS: Record<string, { path: string; mime: string; immutable: boolean }> = {
  '/': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: false },
  '/index.html': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: false },
  '/app.js': { path: 'app.js', mime: 'text/javascript; charset=utf-8', immutable: false },
  '/app.css': { path: 'app.css', mime: 'text/css; charset=utf-8', immutable: false },
  '/favicon.svg': { path: 'favicon.svg', mime: 'image/svg+xml', immutable: false },
  '/manifest.webmanifest': { path: 'manifest.webmanifest', mime: 'application/manifest+json; charset=utf-8', immutable: false },
  '/sw.js': { path: 'sw.js', mime: 'text/javascript; charset=utf-8', immutable: false },
  '/icon-192.png': { path: 'icon-192.png', mime: 'image/png', immutable: false },
  '/icon-512.png': { path: 'icon-512.png', mime: 'image/png', immutable: false },
}

const ASSET_MANIFEST_FILE = 'asset-manifest.json'
const FORBIDDEN_RAW_PATH_RE = /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|\\|\0/i

function isSafeRelativeAssetPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false
  const lower = rel.toLowerCase()
  if (lower === ASSET_MANIFEST_FILE || lower.endsWith(`/${ASSET_MANIFEST_FILE}`) || lower.endsWith('.map')) return false
  const segments = rel.split('/')
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
}

function isSafeAssetUrlPath(urlPath: string): boolean {
  if (!urlPath.startsWith('/') || urlPath.includes('\\') || urlPath.includes('\0')) return false
  const lower = urlPath.toLowerCase()
  if (lower === `/${ASSET_MANIFEST_FILE}` || lower.endsWith('.map')) return false
  return !urlPath.split('/').includes('..')
}

function buildFallbackAllowlist(assetsRoot: string): Map<string, ResolvedAssetEntry> {
  const out = new Map<string, ResolvedAssetEntry>()
  for (const [urlPath, entry] of Object.entries(STATIC_ASSETS)) {
    out.set(urlPath, {
      absPath: resolve(assetsRoot, entry.path),
      mime: entry.mime,
      immutable: false,
    })
  }
  return out
}

function parseAssetManifest(assetsRoot: string, raw: string): Map<string, ResolvedAssetEntry> {
  const out = new Map<string, ResolvedAssetEntry>()
  let parsed: AssetManifest
  try {
    parsed = JSON.parse(raw) as AssetManifest
  } catch {
    return out
  }
  if (!parsed || parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return out
  }
  for (const [urlPath, entry] of Object.entries(parsed.files)) {
    if (!isSafeAssetUrlPath(urlPath) || !entry || typeof entry !== 'object') continue
    if (typeof entry.path !== 'string' || !isSafeRelativeAssetPath(entry.path)) continue
    if (typeof entry.mime !== 'string' || !entry.mime.trim() || /[\r\n]/.test(entry.mime)) continue
    const absPath = resolve(assetsRoot, ...entry.path.split('/'))
    if (absPath === assetsRoot || !inside(assetsRoot, absPath)) continue
    const immutable =
      entry.immutable === true &&
      entry.path.startsWith('assets/') &&
      urlPath !== '/' &&
      urlPath !== '/index.html' &&
      urlPath !== '/sw.js'
    out.set(urlPath, { absPath, mime: entry.mime.trim(), immutable })
  }
  return out
}

const DEFAULT_ASSETS_DIR = join(import.meta.dirname, '..', '..', 'dist')

const CSP_HEADER =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"

const SAFE_INLINE_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'])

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

export function readPagedEntries(store: Store, topicId: string, after: number, before?: number, limit?: number): Entry[] {
  const safeAfter = Number.isSafeInteger(after) && after > 0 ? after : 0
  const conditions = ['topic_id = ?', 'data_json IS NOT NULL', 'seq > ?']
  const params: Array<string | number> = [topicId, safeAfter]
  if (before !== undefined) {
    conditions.push('seq < ?')
    params.push(before)
  }
  // Forward catch-up when `after` is supplied so reconnects over >2,000 events never skip middle events.
  const forward = safeAfter > 0
  const sql = `SELECT seq, topic_id, time, data_json FROM events WHERE ${conditions.join(' AND ')} ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`
  params.push(limit ?? 200)
  const rows = store.stmt(sql).all(...params) as Array<{
    seq: number
    topic_id: string
    time: number
    data_json: string
  }>
  const ordered = forward ? rows : rows.reverse()
  return ordered.map((row) => ({
    ...(JSON.parse(row.data_json) as NativeEvent),
    seq: Number(row.seq),
    time: Number(row.time),
    topic: String(row.topic_id),
  }))
}

function parseMigratedPort(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined
}

function parseMigratedPublicUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined
  } catch {
    return undefined
  }
}

function resolveHostConfig(config: Config, store: Store): Config {
  const tunables = store.getMeta<Record<string, unknown>>('settings', 'tunables')
  const httpMeta = store.getMeta<Record<string, unknown>>('settings', 'http')
  const publicUrl =
    config.publicUrl !== undefined
      ? config.publicUrl
      : parseMigratedPublicUrl(tunables?.['http.publicUrl'] ?? httpMeta?.publicUrl)
  const reverseProxyPort =
    config.reverseProxyPort !== undefined
      ? config.reverseProxyPort
      : parseMigratedPort(tunables?.['http.reverseProxyPort'] ?? httpMeta?.reverseProxyPort)
  const trustProxy =
    config.trustProxy !== undefined
      ? config.trustProxy
      : reverseProxyPort !== undefined
        ? true
        : undefined
  return {
    ...config,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    ...(reverseProxyPort !== undefined ? { reverseProxyPort } : {}),
    ...(trustProxy !== undefined ? { trustProxy } : {}),
  }
}

export class Host {
  config: Config
  store: Store
  hub: Hub
  auth: AuthManager
  sse = new SseBroker()
  nodeLink: NodeLinkServer
  driverUpdates: DriverUpdateManager
  server = createServer((req, res) => void this.http(req, res))
  proxyServer?: Server
  proxyUrl?: string
  onClose: Array<() => void> = []
  private pulse: NodeJS.Timeout
  private assetCache?: { root: string; mtimeMs: number; size: number; allowlist: Map<string, ResolvedAssetEntry> }

  constructor(config: Config) {
    this.store = new Store(join(config.data, 'host.db'))
    try {
      this.config = resolveHostConfig(config, this.store)
      this.auth = new AuthManager(this.config.secret, this.config.nodes, {
        dataDir: this.config.data,
        publicUrl: this.config.publicUrl,
        trustProxy: this.config.trustProxy,
        maxFailedAttempts: this.config.maxFailedAttempts,
        rateWindowMs: this.config.rateWindowMs,
      })
    } catch (err) {
      this.store.close()
      throw err
    }
    this.hub = new Hub(this.store)
    this.nodeLink = new NodeLinkServer(this.auth, this.store, this.hub)
    this.hub.onTopicsDeleted = (topicIds) => this.nodeLink.evictGrants(topicIds)
    this.driverUpdates = new DriverUpdateManager(this.hub)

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
    const bindHost = this.config.host?.trim() || '127.0.0.1'
    this.server.listen(this.config.port ?? 0, bindHost)
    await once(this.server, 'listening')
    const addr = this.server.address()
    ensure(addr && typeof addr !== 'string', '本地监听失败')
    const displayHost = bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost
    const baseUrl = `http://${displayHost}:${addr.port}`

    if (this.config.reverseProxyPort !== undefined) {
      if (this.config.reverseProxyPort !== 0 && this.config.reverseProxyPort === addr.port) {
        await new Promise<void>((resolve) => this.server.close(() => resolve()))
        throw new Fault('反向代理入口端口不能与主监听端口相同', 400, 'INVALID_PROXY_PORT')
      }
      const proxy = createServer((req, res) => void this.http(req, res))
      proxy.on('upgrade', (req, socket, head) => {
        this.nodeLink.handleUpgrade(req, socket, head)
      })
      try {
        proxy.listen(this.config.reverseProxyPort, '127.0.0.1')
        await once(proxy, 'listening')
      } catch (err) {
        proxy.close(() => {})
        await new Promise<void>((resolve) => this.server.close(() => resolve()))
        throw err
      }
      const pAddr = proxy.address()
      if (pAddr && typeof pAddr !== 'string') this.proxyUrl = `http://127.0.0.1:${pAddr.port}`
      this.proxyServer = proxy
    }

    return baseUrl
  }

  async close(): Promise<void> {
    for (const fn of this.onClose.splice(0)) {
      fn()
    }
    clearInterval(this.pulse)
    this.driverUpdates.close()
    this.sse.closeAll()
    this.nodeLink.closeAll()
    if (this.proxyServer) {
      await new Promise<void>((resolve) => this.proxyServer!.close(() => resolve()))
      this.proxyServer = undefined
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
    this.store.close()
  }

  private async serveFile(fileId: string, res: ServerResponse, topic?: Topic, inline = false): Promise<void> {
    const file = this.store.needFile(fileId)
    ensure(!topic || topic.project === file.project, '附件不属于当前项目', 403)
    const filesRoot = resolve(this.config.data, 'files')
    const target = resolve(filesRoot, file.path)
    ensure(target !== filesRoot && inside(filesRoot, target), '文件路径无效', 400, 'INVALID_FILE_PATH')
    const bytes = await readFile(target)
    const verifiedMime = inline ? detectFileMime(bytes, undefined) : 'application/octet-stream'
    if (inline && SAFE_INLINE_MIMES.has(verifiedMime)) {
      const asciiName = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'file'
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      )
      res.setHeader('Content-Type', verifiedMime)
      res.setHeader(
        'Content-Security-Policy',
        verifiedMime === 'application/pdf'
          ? "script-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
          : "default-src 'none'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      )
    } else {
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      res.setHeader('Content-Type', 'application/octet-stream')
    }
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

  private async loadAssetAllowlist(): Promise<Map<string, ResolvedAssetEntry>> {
    const assetsRoot = resolve(this.config.assets ?? DEFAULT_ASSETS_DIR)
    const manifestPath = join(assetsRoot, ASSET_MANIFEST_FILE)
    const st = await lstat(manifestPath).catch(() => null)
    if (!st) {
      if (this.assetCache?.root === assetsRoot && this.assetCache.mtimeMs === -1) {
        return this.assetCache.allowlist
      }
      const fallback = buildFallbackAllowlist(assetsRoot)
      this.assetCache = { root: assetsRoot, mtimeMs: -1, size: -1, allowlist: fallback }
      return fallback
    }
    if (!st.isFile() || st.isSymbolicLink()) return new Map()
    if (this.assetCache?.root === assetsRoot && this.assetCache.mtimeMs === st.mtimeMs && this.assetCache.size === st.size) {
      return this.assetCache.allowlist
    }
    const raw = await readFile(manifestPath, 'utf8').catch(() => '')
    const allowlist = parseAssetManifest(assetsRoot, raw)
    this.assetCache = { root: assetsRoot, mtimeMs: st.mtimeMs, size: st.size, allowlist }
    return allowlist
  }

  private async tryServeStaticAsset(req: IncomingMessage, path: string, res: ServerResponse): Promise<boolean> {
    const rawTarget = (req.url ?? '/').split('?')[0] ?? '/'
    const lowerPath = path.toLowerCase()
    if (
      FORBIDDEN_RAW_PATH_RE.test(rawTarget) ||
      lowerPath === `/${ASSET_MANIFEST_FILE}` ||
      lowerPath.endsWith('.map')
    ) {
      throw new Fault('找不到此资源', 404, 'NOT_FOUND')
    }
    const allowlist = await this.loadAssetAllowlist()
    const entry = allowlist.get(path)
    if (!entry) {
      if (path === '/assets' || path.startsWith('/assets/')) {
        throw new Fault('找不到此资源', 404, 'NOT_FOUND')
      }
      return false
    }
    const assetsRoot = resolve(this.config.assets ?? DEFAULT_ASSETS_DIR)
    ensure(entry.absPath !== assetsRoot && inside(assetsRoot, entry.absPath), '找不到此资源', 404, 'NOT_FOUND')
    const st = await lstat(entry.absPath).catch(() => null)
    ensure(st?.isFile() && !st.isSymbolicLink(), '找不到此资源', 404, 'NOT_FOUND')
    const bytes = await readFile(entry.absPath).catch(() => {
      throw new Fault('找不到此资源', 404, 'NOT_FOUND')
    })
    res.setHeader('Content-Type', entry.mime)
    res.setHeader('Cache-Control', entry.immutable ? 'public, max-age=31536000, immutable' : 'no-store')
    res.end(bytes)
    return true
  }

  private enrichedState(): State {
    const state = this.hub.state()
    const inflightRows = this.store
      .stmt('SELECT DISTINCT topic_id FROM inflight ORDER BY topic_id ASC')
      .all() as Array<{ topic_id: string }>
    const pendingRows = this.store
      .stmt(
        'SELECT p.request_id, p.topic_id, t.project_id FROM pending_requests p JOIN topics t ON t.id = p.topic_id ORDER BY p.rowid ASC',
      )
      .all() as Array<{ request_id: string; topic_id: string; project_id: string }>
    return {
      ...state,
      nodes: state.nodes.map((node) => {
        const meta = this.store.getMeta<NodeVersionMeta>('node-version', node.id)
        return meta
          ? {
              ...node,
              version: meta.version,
              protocolVersion: meta.protocolVersion,
              versionMismatch: meta.versionMismatch,
            }
          : node
      }),
      activity: {
        inflightTopicIds: inflightRows.map((row) => String(row.topic_id)),
        pendingNativeRequests: pendingRows.map((row) => ({
          id: String(row.request_id),
          topic: String(row.topic_id),
          project: String(row.project_id),
        })),
      },
    }
  }

  private resolvePublicUrl(req: IncomingMessage): string | undefined {
    if (this.config.publicUrl) return this.config.publicUrl.replace(/\/+$/, '')
    const host = req.headers.host?.trim()
    if (!host) return undefined
    try {
      const proto = this.auth.isSecureRequest(req) ? 'https' : 'http'
      return new URL(`${proto}://${host}`).origin
    } catch {
      return undefined
    }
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

      // Allow auth/login, admissions, desktop bind, and maintenance during draining/paused so admins & desktop bridge are never locked out.
      const maintenanceBypass =
        path === '/api/maintenance' ||
        path === '/api/logout' ||
        path === '/api/login' ||
        path === '/api/admissions' ||
        path === '/api/admissions/claim' ||
        path === '/api/desktop/bind' ||
        path === '/link/send'
      if ((method === 'POST' || method === 'PUT') && !maintenanceBypass) {
        ensure(!hub.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
        writing = true
        hub.activeWrites++
      }

      const param = (key: string) => required(url.searchParams.get(key), key)
      if (method === 'GET' && (await this.tryServeStaticAsset(req, path, res))) {
        return
      }

      if (method === 'GET' && path === '/api/health') {
        return json(res, {
          ok: true,
          version: TYCHO_VERSION,
          protocolVersion: TYCHO_PROTOCOL_VERSION,
          maintenance: hub.maintenanceState,
          nodes: hub.live.size,
        })
      }

      // One-time login link redirect (GET /login?token=...) for `tycho open` / WeCom `登录`
      if (method === 'GET' && path === '/login') {
        const ip = this.auth.clientIp(req)
        this.auth.checkRateLimit(`login:${ip}`)
        try {
          const redeemed = this.auth.redeemLoginToken(store, url.searchParams.get('token'))
          this.auth.clearFailures(`login:${ip}`)
          const session = this.auth.createSession(store, req.headers['user-agent'], {
            remember: redeemed.remember,
            req,
            ip,
          })
          res.setHeader('Set-Cookie', session.cookie)
          res.writeHead(302, { Location: '/' }).end()
          return
        } catch (err) {
          this.auth.recordFailure(`login:${ip}`)
          throw err
        }
      }

      const login = this.auth.parseSessionHash(req)
      const request: Request = {
        url,
        req,
        res,
        method,
        body: undefined,
        driverUpdates: this.driverUpdates,
        hub,
        store,
        login,
        data: config.data,
        publicUrl: this.resolvePublicUrl(req),
      }

      if (config.publicRoute) {
        const result = await config.publicRoute(request)
        if (res.headersSent) return
        if (result !== undefined) return json(res, result)
      }

      if (path === '/link' && method === 'GET') {
        res.statusCode = 426
        res.setHeader('Upgrade', 'websocket')
        return json(res, { error: '需要 WebSocket 升级，或改用 /link/stream', code: 'UPGRADE_REQUIRED' })
      }
      if (path === '/link/stream' && method === 'GET') {
        this.nodeLink.handleHttpStream(req, res)
        return
      }
      if (path === '/link/send' && method === 'POST') {
        const bytes = await content(req, sizeLimit)
        this.nodeLink.handleHttpSend(req, res, bytes)
        return
      }

      if (path === '/node/file' && method === 'GET') {
        const topic = store.needTopic(param('topic'))
        ensure(this.auth.identifyNode(req, store) === topic.node, '没有该话题的附件访问权', 403)
        await this.serveFile(param('id'), res, topic)
        return
      }

      // Public 6-digit admission creation & claim (origin-checked, rate-limited; usable by browser & CLI)
      if (method === 'POST' && (path === '/api/admissions' || path === '/api/admissions/claim')) {
        this.auth.verifyOrigin(req)
        const ip = this.auth.clientIp(req)
        this.auth.checkRateLimit(`admit:${ip}`)
        const body = await this.parseJsonBody(req)
        if (path === '/api/admissions') {
          this.auth.recordFailure(`admit:${ip}`)
          const created = this.auth.createAdmission(store, {
            kind: body.kind,
            device: body.device ?? req.headers['user-agent'],
            ip,
            nodeId: body.nodeId,
            nodeName: body.nodeName,
            remember: body.remember,
          })
          hub.changed()
          return json(res, { id: created.id, code: created.code, kind: created.kind, expiresAt: created.expiresAt })
        }
        try {
          const claimed = this.auth.claimAdmission(store, { id: body.id, code: body.code, req })
          if (claimed.state === 'claimed' && claimed.kind === 'browser') {
            this.auth.clearFailures(`admit:${ip}`)
            res.setHeader('Set-Cookie', claimed.cookie)
            return json(res, { ok: true, state: 'claimed', kind: 'browser', expiresAt: claimed.expiresAt, remember: claimed.remember })
          }
          if (claimed.state === 'claimed') this.auth.clearFailures(`admit:${ip}`)
          return json(res, claimed)
        } catch (err) {
          this.auth.recordFailure(`admit:${ip}`)
          throw err
        }
      }

      ensure(
        method === 'GET' || ((method === 'POST' || method === 'PUT') && req.headers['x-tycho'] === '1'),
        '请求来源无效',
        403,
      )
      this.auth.verifyOrigin(req)

      const isPost = method === 'POST'
      const isPut = method === 'PUT'
      if (isPost && path === '/api/login') {
        const ip = this.auth.clientIp(req)
        this.auth.checkRateLimit(`login:${ip}`)
        const body = await this.parseJsonBody(req)
        try {
          let remember = Boolean(body.remember)
          if (typeof body.token === 'string' && body.token) {
            const redeemed = this.auth.redeemLoginToken(store, body.token)
            remember = body.remember !== undefined ? Boolean(body.remember) : redeemed.remember
          } else if (typeof body.passphrase === 'string' && body.passphrase) {
            ensure(await this.auth.verifyPassphrase(body.passphrase), '口令不正确', 401, 'INVALID_CREDENTIALS')
          } else {
            this.auth.verifyConsoleSecret(body.secret)
          }
          this.auth.clearFailures(`login:${ip}`)
          const session = this.auth.createSession(store, req.headers['user-agent'], { remember, req, ip })
          res.setHeader('Set-Cookie', session.cookie)
          return json(res, { ok: true, expiresAt: session.expiresAt, remember: session.remember })
        } catch (err) {
          this.auth.recordFailure(`login:${ip}`)
          throw err
        }
      }

      ensure(this.auth.isSignedIn(store, login), '请连接控制台', 401, 'UNAUTHENTICATED')

      if (isPost && path === '/api/logout') {
        const cookie = this.auth.destroySession(store, login, req)
        this.sse.disconnectSession(login)
        res.setHeader('Set-Cookie', cookie)
        return json(res, { ok: true })
      }

      if (isPost && path === '/api/revoke') {
        const body = await this.parseJsonBody(req)
        const id = required(body.id, '会话编号')
        const cookie = this.auth.destroySession(store, id, req)
        this.sse.disconnectSession(id)
        if (id === login) res.setHeader('Set-Cookie', cookie)
        return json(res, { ok: true })
      }

      if (isPost && path === '/api/login/token') {
        const body = await this.parseJsonBody(req)
        const minted = this.auth.createLoginToken(store, {
          ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
          remember: Boolean(body.remember),
          label: typeof body.label === 'string' ? body.label : undefined,
        })
        const base = this.resolvePublicUrl(req) || 'http://127.0.0.1'
        return json(res, { ...minted, url: `${base}/login?token=${minted.token}` })
      }

      if (path === '/api/auth/passphrase') {
        if (!isPost) return json(res, this.auth.getPassphraseStatus())
        const body = await this.parseJsonBody(req)
        if (body.clear === true) return json(res, await this.auth.clearPassphrase())
        return json(res, await this.auth.setPassphrase(body.passphrase))
      }

      if (path === '/api/auth/sessions' && !isPost) {
        return json(res, { sessions: this.auth.listSessions(store, login) })
      }

      if (path === '/api/admissions' && !isPost) {
        return json(res, { items: this.auth.listAdmissions(store) })
      }

      if (isPost && path === '/api/admissions/decide') {
        const body = await this.parseJsonBody(req)
        const decided = this.auth.decideAdmission(store, {
          id: body.id,
          code: body.code,
          decision: body.decision,
          remember: body.remember,
          nodeId: body.nodeId,
        })
        hub.changed()
        return json(res, decided)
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
        const inlineParam = url.searchParams.get('inline')
        const inline = inlineParam === '1' || inlineParam === 'true'
        await this.serveFile(param('id'), res, undefined, inline)
        return
      }

      if (isPost && path === '/api/file/delete') {
        const body = await this.parseJsonBody(req)
        const projectId = store.needProject(required(body.project, '项目')).id
        const fileId = required(body.path ?? body.id, '文件标识', 256)
        const filesRoot = resolve(config.data, 'files')
        const removed = store.write(() => {
          const existing = store.needFile(fileId)
          ensure(existing.project === projectId, '文件不属于当前项目', 403, 'FILE_PROJECT_MISMATCH')
          const candidate = resolve(filesRoot, existing.path)
          ensure(candidate !== filesRoot && inside(filesRoot, candidate), '文件路径无效', 400, 'INVALID_FILE_PATH')
          store.removeFile(existing.path)
          hub.changed()
          return { path: existing.path, candidate }
        })
        const info = await lstat(removed.candidate).catch(() => null)
        if (info && !info.isDirectory()) {
          await rm(removed.candidate, { force: true })
        }
        return json(res, { ok: true, path: removed.path })
      }

      const after = Number(req.headers['last-event-id'] || url.searchParams.get('after') || 0)
      if (!isPost && path === '/api/stream') {
        this.sse.stream(res, login, after, hub)
        return
      }
      if (!isPost && !isPut && path === '/api/state') {
        return json(res, this.enrichedState())
      }
      if (!isPost && !isPut && path === '/api/project/delete-impact') {
        return json(res, hub.getProjectDeleteImpact(param('id')))
      }
      if (!isPost && !isPut && path === '/api/drivers/updates') {
        return json(res, await this.driverUpdates.getSnapshot())
      }
      if (!isPost && !isPut && path === '/api/driver/commands') {
        const force = url.searchParams.get('forceReload')
        return json(res, await hub.driverCommands({
          node: url.searchParams.get('node') ?? '',
          driver: url.searchParams.get('driver') ?? '',
          cwd: url.searchParams.get('cwd') || undefined,
          forceReload: force === '1' || force === 'true',
        }))
      }
      if (!isPost && !isPut && path === '/api/entries') {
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

      if (isPut && path === '/api/drivers/updates/policy') {
        const body = (request.body = await this.parseJsonBody(req))
        return json(res, { policy: this.driverUpdates.setPolicy(body) })
      }

      if (isPost) {
        const body = (request.body = await this.parseJsonBody(req))
        if (path === '/api/project') return json(res, store.write(() => hub.project(body)))
        if (path === '/api/project/delete') {
          return json(
            res,
            hub.deleteProject({
              id: required(body.id, '项目'),
              confirmName: typeof body.confirmName === 'string' ? body.confirmName : undefined,
              includeSubprojects: Boolean(body.includeSubprojects),
              cascadeIm: Boolean(body.cascadeIm),
              dataDir: config.data,
            }),
          )
        }
        if (path === '/api/topic') return json(res, store.write(() => hub.topic(body)))
        if (path === '/api/topic/delete') {
          return json(
            res,
            hub.deleteTopic({
              id: required(body.id, '话题'),
              cascadeIm: Boolean(body.cascadeIm),
              dataDir: config.data,
            }),
          )
        }
        if (path === '/api/driver/controls') {
          const nodeId = required(body.node, '机器')
          const driverId = required(body.driver, '工具')
          const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined
          const machine = store.needMachine(nodeId)
          const driverObj = machine.drivers.find((d) => d.id === driverId)
          ensure(driverObj, '机器没有该工具', 404)
          if (hub.live.has(nodeId) && !hub.paused) {
            try {
              const live = await hub.query(nodeId, 'probe_controls', JSON.stringify({ driver: driverId, cwd }))
              if (Array.isArray(live)) {
                if (hasAuthoritativeCatalog(live)) {
                  store.removeMeta('driver-controls', `${nodeId}:${driverId}`)
                }
                return json(res, { controls: overlayDriverControls(store, nodeId, driverId, live) })
              }
            } catch {
              // fallback cleanly to cached controls if node goes offline or probe fails
            }
          }
          return json(res, { controls: overlayDriverControls(store, nodeId, driverId, driverObj.controls) })
        }
        if (path === '/api/driver/commands') {
          return json(res, await hub.driverCommands({
            node: body.node,
            driver: body.driver,
            cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            forceReload: Boolean(body.forceReload),
          }))
        }
        if (path === '/api/drivers/updates/check') {
          return json(res, await this.driverUpdates.checkUpdates({ reprobe: body.reprobe !== false }))
        }
        if (path === '/api/drivers/updates/run') {
          const targets = Array.isArray(body.targets) ? body.targets : []
          return json(res, { jobs: await this.driverUpdates.runUpdates(targets) })
        }
        if (path === '/api/drivers/updates/policy') {
          return json(res, { policy: this.driverUpdates.setPolicy(body) })
        }
        if (path === '/api/observe') return json(res, { observing: hub.observe(required(body.topic)) })
        if (path === '/api/send') {
          const desktopOrigin = verifyDesktopRequestHeaders(store, req, path)
          const sent = hub.send(body)
          return json(
            res,
            desktopOrigin
              ? {
                  ...sent,
                  desktopOrigin: {
                    installId: desktopOrigin.installId,
                    name: desktopOrigin.name,
                    machineUid: desktopOrigin.machineUid,
                    thisMachine: true,
                  },
                }
              : sent,
          )
        }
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

      const desktopReply = await desktopBridgeRoute(request)
      if (res.headersSent) return
      if (desktopReply !== undefined) return json(res, desktopReply)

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
      const detail = err instanceof Fault && 'detail' in err ? (err as { detail?: unknown }).detail : undefined
      json(res, {
        error: err instanceof Fault ? err.message : '请求处理失败',
        ...(err instanceof Fault && err.code ? { code: err.code } : {}),
        ...(detail !== undefined ? { detail } : {}),
      })
    } finally {
      if (writing) hub.activeWrites--
    }
  }
}
