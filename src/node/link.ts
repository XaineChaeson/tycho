import { mkdir, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { WebSocket } from 'ws'
import type { Driver, FileRef, Machine } from '../contracts/api.ts'
import { ensure, uid } from '../contracts/errors.ts'
import type { ManagedAuthRuntime, Native } from '../contracts/native.ts'
import {
  MAX_UPLOAD,
  sizeLimit,
  TYCHO_PROTOCOL_VERSION,
  TYCHO_VERSION,
  type EncryptedWireAuth,
  type ToHost,
} from '../contracts/protocol.ts'
import {
  decryptWireAuth,
  deriveWireKey,
  generateWireKeyPair,
  wireAuthAad,
  type WireKeyPair,
} from '../modules/identity/wire-crypto.ts'
import type { NodeStore } from '../store/store.ts'

export type NodeSession = {
  native?: Native
  driver?: string
  cwd?: string
  thread?: string
  authFingerprint?: string
  epoch: number
  abort: AbortController
  busy: boolean
  queue: boolean
  starting: boolean
  dead: boolean
  mcpRefreshNeeded: boolean
  authRefreshNeeded: boolean
  unobserveAfterTurn: boolean
  lastUsed: number
  owned: Set<string>
  queued: Set<string>
  pendingRequests: Set<string>
}

export function createNodeSession(): NodeSession {
  return {
    epoch: 0,
    starting: false,
    busy: false,
    queue: false,
    dead: false,
    mcpRefreshNeeded: false,
    authRefreshNeeded: false,
    unobserveAfterTurn: false,
    lastUsed: Date.now(),
    abort: new AbortController(),
    owned: new Set(),
    queued: new Set(),
    pendingRequests: new Set(),
  }
}

export function isSessionBusy(session: NodeSession, activeWorkCount: number): boolean {
  return (
    session.starting ||
    session.busy ||
    session.owned.size > 0 ||
    session.queued.size > 0 ||
    session.pendingRequests.size > 0 ||
    activeWorkCount > 0
  )
}

export function sameFolderPath(a: string | undefined, b: string): boolean {
  return Boolean(a && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b))
}

export function detachNativeSession(session: NodeSession, recreateAbort: boolean): Promise<void> {
  const handle = session.native
  session.native = undefined
  session.epoch++
  session.dead = false
  session.mcpRefreshNeeded = false
  session.authRefreshNeeded = false
  if (recreateAbort) {
    session.abort = new AbortController()
  } else {
    session.unobserveAfterTurn = false
    session.abort.abort()
  }
  return handle ? handle.close().catch(() => {}) : Promise.resolve()
}

export function getTopicBinding(store: NodeStore, topicId: string): { driver: string; cwd: string } | undefined {
  const raw = store.getTopicThread(`${topicId}\0binding`)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as { driver?: unknown; cwd?: unknown }
    if (typeof parsed.driver === 'string' && typeof parsed.cwd === 'string') {
      return { driver: parsed.driver, cwd: parsed.cwd }
    }
  } catch {
    // ignore malformed binding metadata
  }
  return undefined
}

export function putTopicBinding(store: NodeStore, topicId: string, driver: string, cwd: string): void {
  store.putTopicThread(`${topicId}\0binding`, JSON.stringify({ driver, cwd }))
}

export function clearTopicThread(store: NodeStore, topicId: string): void {
  store.stmt('DELETE FROM topic_threads WHERE topic_id IN (?, ?)').run(topicId, `${topicId}\0binding`)
}

export class NodeWireAuthSession {
  private keyPair?: WireKeyPair
  private wireKey?: Buffer

  get ready(): boolean {
    return Boolean(this.wireKey)
  }

  reset(): string {
    this.clear()
    this.keyPair = generateWireKeyPair()
    return this.keyPair.pubKey
  }

  complete(hostPubKey: string | undefined, nodeId: string): boolean {
    if (!hostPubKey || !this.keyPair) {
      this.clearKeyOnly()
      return false
    }
    this.clearKeyOnly()
    this.wireKey = deriveWireKey(this.keyPair.privateKey, hostPubKey, nodeId)
    return true
  }

  decrypt(envelope: EncryptedWireAuth, nodeId: string, packetId: string): ManagedAuthRuntime {
    ensure(this.wireKey, '节点会话未完成 X25519 密钥协商', 409, 'NODE_AUTH_ENCRYPTION_UNSUPPORTED')
    return decryptWireAuth(this.wireKey, envelope, wireAuthAad(nodeId, packetId))
  }

  private clearKeyOnly(): void {
    if (this.wireKey) {
      this.wireKey.fill(0)
      this.wireKey = undefined
    }
  }

  clear(): void {
    this.clearKeyOnly()
    this.keyPair = undefined
  }
}

export type ActiveLink = {
  readonly open: boolean
  readonly transport: 'ws' | 'http'
  send: (packet: ToHost) => void
  close: () => void | Promise<void>
}

export type LinkConfig = {
  id: string
  url: string
  secret: string
  transport?: 'auto' | 'ws' | 'http'
}

export type NodeLinkHooks = {
  isStopped: () => boolean
  onOpen: (link: ActiveLink) => void
  onMessage: (raw: string, link: ActiveLink) => void
  onDisconnected: (link: ActiveLink) => void
}

const HTTP_LINK_WATCHDOG_MS = 45_000
const HTTP_SEND_DRAIN_MS = 2_000
const MAX_RECONNECT_MS = 10_000

export function validateLinkBaseUrl(rawUrl: string): URL {
  const url = new URL('/link', rawUrl)
  ensure(
    url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)),
    '远程节点需要 HTTPS',
  )
  return url
}

export function buildMachineDescriptor(config: {
  id: string
  name: string
  folders: string[]
  drivers: Driver[]
  version?: string
  protocolVersion?: number
}): Machine {
  const { id, name, folders, drivers } = config
  return {
    id,
    name,
    folders,
    user: userInfo().username,
    online: true,
    platform: process.platform,
    version: config.version ?? TYCHO_VERSION,
    protocolVersion: config.protocolVersion ?? TYCHO_PROTOCOL_VERSION,
    drivers: drivers.map(
      ({
        id,
        label,
        adapter,
        usage,
        account,
        identity,
        login,
        version,
        gateway,
        plan,
        note,
        available,
        controls,
        commands,
        canSignIn,
        canSignOut,
        updatePlan,
        probeStatus,
        probeError,
      }) => ({
        id,
        label,
        adapter,
        usage,
        account,
        identity,
        login,
        version,
        gateway: gateway
          ? { id: gateway.id ?? gateway.origin, origin: gateway.origin, api: gateway.api, model: gateway.model }
          : undefined,
        plan,
        note,
        available,
        controls,
        commands,
        canSignIn,
        canSignOut,
        updatePlan,
        probeStatus,
        probeError,
      }),
    ),
  }
}

export async function downloadNodeFile(
  config: { url: string; secret: string; data: string },
  topicId: string,
  file: FileRef,
): Promise<FileRef> {
  const url = new URL('/node/file', config.url)
  url.search = new URLSearchParams({ id: file.path, topic: topicId }).toString()
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${config.secret}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  ensure(res.ok, '无法读取附件')
  const bytes = new Uint8Array(await res.arrayBuffer())
  ensure(bytes.byteLength <= MAX_UPLOAD, '附件太大')
  const folder = join(config.data, 'attachments', uid())
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const targetPath = join(folder, basename(file.name).replace(/[^\p{L}\d._ -]/gu, '_') || 'file')
  await writeFile(targetPath, bytes, { flag: 'wx', mode: 0o600 })
  return { ...file, path: targetPath }
}

export class NodeLinkClient {
  ws?: WebSocket
  link?: ActiveLink
  activeTransport?: 'ws' | 'http'
  reconnect?: NodeJS.Timeout
  private useHttpFallback = false
  private reconnectDelayMs = 1000
  private getConfig: () => LinkConfig
  private hooks: NodeLinkHooks

  constructor(getConfig: () => LinkConfig, hooks: NodeLinkHooks) {
    this.getConfig = getConfig
    this.hooks = hooks
  }

  send(packet: ToHost): void {
    this.link?.send(packet)
  }

  resetBackoff(): void {
    this.reconnectDelayMs = 1000
  }

  private handleClosed(link: ActiveLink, immediate = false): void {
    if (this.hooks.isStopped() || link !== this.link) return
    this.link = undefined
    if (link.transport === 'ws') this.ws = undefined
    this.hooks.onDisconnected(link)
    clearTimeout(this.reconnect)
    if (immediate) {
      this.start()
      return
    }
    const delay = this.reconnectDelayMs
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_MS, Math.round(this.reconnectDelayMs * 1.5))
    this.reconnect = setTimeout(() => this.start(), delay)
  }

  private startHttp(): void {
    const config = this.getConfig()
    const base = validateLinkBaseUrl(config.url)
    const streamUrl = new URL('/link/stream', base).toString()
    const sendUrl = new URL('/link/send', base).toString()
    const sessionId = uid()
    const abort = new AbortController()
    const headers = {
      authorization: `Bearer ${config.secret}`,
      'x-tycho-node-id': config.id,
      'x-tycho-session': sessionId,
    }

    let isOpen = false
    let closed = false
    let closing = false
    let closePromise: Promise<void> | undefined
    let sendChain = Promise.resolve()
    let watchdog: NodeJS.Timeout | undefined

    const finalize = () => {
      if (closed) return
      closed = true
      closing = true
      isOpen = false
      clearTimeout(watchdog)
      abort.abort()
      this.handleClosed(httpLink)
    }

    const resetWatchdog = () => {
      clearTimeout(watchdog)
      if (closed || closing || this.hooks.isStopped()) return
      watchdog = setTimeout(() => {
        finalize()
      }, HTTP_LINK_WATCHDOG_MS)
      watchdog.unref()
    }

    const httpLink: ActiveLink = {
      transport: 'http',
      get open() {
        return isOpen && !closed && !closing
      },
      send: (packet: ToHost) => {
        if (!isOpen || closed || closing) return
        const payload = JSON.stringify(packet)
        sendChain = sendChain.then(async () => {
          if (closed) return
          try {
            const res = await fetch(sendUrl, {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: payload,
              signal: abort.signal,
            })
            if (res.status === 410 || res.status === 401 || res.status === 403 || !res.ok) {
              finalize()
            }
          } catch {
            finalize()
          }
        })
      },
      close: () => {
        if (closePromise) return closePromise
        if (closed || !isOpen) {
          finalize()
          closePromise = Promise.resolve()
          return closePromise
        }
        closing = true
        clearTimeout(watchdog)
        closePromise = (async () => {
          let drainTimer: NodeJS.Timeout | undefined
          try {
            await Promise.race([
              sendChain.catch(() => {}),
              new Promise<void>((resolve) => {
                drainTimer = setTimeout(resolve, HTTP_SEND_DRAIN_MS)
                drainTimer.unref()
              }),
            ])
          } finally {
            clearTimeout(drainTimer)
            finalize()
          }
        })()
        return closePromise
      },
    }

    this.ws = undefined
    this.link = httpLink
    this.activeTransport = 'http'

    void (async () => {
      try {
        resetWatchdog()
        const res = await fetch(streamUrl, {
          method: 'GET',
          headers: { ...headers, accept: 'text/event-stream' },
          signal: abort.signal,
        })
        const ct = res.headers.get('content-type') ?? ''
        if (!res.ok || !ct.includes('text/event-stream') || !res.body) {
          finalize()
          return
        }
        isOpen = true
        resetWatchdog()
        this.hooks.onOpen(httpLink)

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!closed && !closing && !this.hooks.isStopped()) {
          const { value, done } = await reader.read()
          if (done) break
          resetWatchdog()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line || line.startsWith(':')) continue
            if (line.startsWith('data:')) {
              const data = line.slice(5).trimStart()
              if (data) this.hooks.onMessage(data, httpLink)
            }
          }
        }
      } catch {
        // Handled by finally -> finalize()
      } finally {
        if (!closing) finalize()
      }
    })()
  }

  start(): void {
    const config = this.getConfig()
    const url = validateLinkBaseUrl(config.url)
    if (config.transport === 'http' || (config.transport !== 'ws' && this.useHttpFallback)) {
      this.startHttp()
      return
    }
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

    const ws = (this.ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${config.secret}` },
      maxPayload: sizeLimit,
    }))
    const wsLink: ActiveLink = {
      transport: 'ws',
      get open() {
        return ws.readyState === WebSocket.OPEN
      },
      send: (packet: ToHost) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(packet))
      },
      close: () => ws.close(1008),
    }
    this.link = wsLink
    this.activeTransport = 'ws'

    ws.on('open', () => {
      if (this.hooks.isStopped() || this.link !== wsLink) return
      this.hooks.onOpen(wsLink)
    })

    ws.on('message', (raw) => {
      this.hooks.onMessage(raw.toString(), wsLink)
    })

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0
      res.resume()
      if (
        !this.hooks.isStopped() &&
        this.link === wsLink &&
        config.transport !== 'ws' &&
        (status === 426 || status === 400 || status === 200 || status === 404)
      ) {
        this.useHttpFallback = true
        this.handleClosed(wsLink, true)
        ws.terminate()
        return
      }
      ws.terminate()
    })

    ws.on('error', () => ws.terminate())
    ws.on('close', () => this.handleClosed(wsLink))
  }

  async close(): Promise<void> {
    clearTimeout(this.reconnect)
    this.reconnect = undefined
    await this.link?.close()
    this.ws?.close()
  }
}
