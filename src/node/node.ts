import { existsSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { WebSocket } from 'ws'
import type { Driver, FileRef, Machine } from '../contracts/api.ts'
import { ensure, uid } from '../contracts/errors.ts'
import type { Native, NativeEvent, Open } from '../contracts/native.ts'
import {
  MAX_UPLOAD,
  sizeLimit,
  TYCHO_PROTOCOL_VERSION,
  TYCHO_VERSION,
  type Job,
  type Packet,
  type ToHost,
  type ToNode,
} from '../contracts/protocol.ts'
import { openNodeStore, type NodeStore } from '../store/store.ts'
import { Inspector } from './inspector.ts'

export type Installed = Driver & {
  open: Open
  command: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  loginArgs?: string[]
}

export type NodeConfig = {
  id: string
  name: string
  data: string
  folders: string[]
  drivers: Installed[]
  saveDriverCommand?: (id: string, previous: string, command: string) => Promise<void>
  url: string
  secret: string
  transport?: 'auto' | 'ws' | 'http'
  maxIdleSessions?: number
  version?: string
  protocolVersion?: number
}

type ActiveLink = {
  readonly open: boolean
  readonly transport: 'ws' | 'http'
  send: (packet: ToHost) => void
  close: () => void
}

type Session = {
  native?: Native
  driver?: string
  cwd?: string
  thread?: string
  epoch: number
  abort: AbortController
  busy: boolean
  queue: boolean
  starting: boolean
  dead: boolean
  mcpRefreshNeeded: boolean
  unobserveAfterTurn: boolean
  lastUsed: number
  owned: Set<string>
  queued: Set<string>
  pendingRequests: Set<string>
}

const MCP_CLIENT_PATH = join(import.meta.dirname, '..', 'modules', 'mcp-client.ts')
const HTTP_LINK_WATCHDOG_MS = 45_000
const MAX_RECONNECT_MS = 10_000

function runtimeEnv(overrides: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  return overrides ? { ...process.env, ...overrides } : undefined
}

export class AgentNode {
  config: NodeConfig
  store: NodeStore
  sessions = new Map<string, Session>()
  ws?: WebSocket
  link?: ActiveLink
  activeTransport?: 'ws' | 'http'
  hostWelcome?: { version: string; protocolVersion: number; versionMismatch: boolean }
  updatingDrivers = new Set<string>()
  inspector: Inspector
  grants = new Map<string, string>()
  maxSeenJobs = 5000
  maxIdleSessions: number
  stopped = false
  reconnect?: NodeJS.Timeout
  private useHttpFallback = false
  private reconnectDelayMs = 1000

  constructor(config: NodeConfig) {
    this.config = config
    this.maxIdleSessions = config.maxIdleSessions ?? 4
    this.store = openNodeStore(join(config.data, 'node.db'))
    this.inspector = new Inspector(() => this.send({ type: 'profile', machine: this.descriptor() }), {
      isDriverBusy: (driverId) => this.isDriverBusy(driverId),
      retireIdleDriverSessions: (driverId) => this.retireIdleDriverSessions(driverId),
      onDriverUpdateStart: (driverId) => {
        this.updatingDrivers.add(driverId)
      },
      onDriverUpdateEnd: (driverId) => {
        this.updatingDrivers.delete(driverId)
        this.resumeDriverWork(driverId)
      },
    })

    for (const item of this.store.listPreparedFolders()) {
      if (
        config.folders.includes(item.parent) &&
        existsSync(item.path) &&
        realpathSync(item.path) === item.path &&
        !config.folders.includes(item.path)
      ) {
        config.folders.push(item.path)
      }
    }

    for (const job of this.store.listActiveWork()) {
      if (job.phase === 'ready') {
        // Ready jobs are offered by the Host again after scope checks.
        this.store.removeSeenJob(job.id)
        this.store.removeActiveWork(job.id)
        continue
      }
      this.store.write(() => {
        this.event(job.topic.id, {
          type: 'status',
          id: job.command.op === 'send' ? job.command.input.id : undefined,
          state: 'unconfirmed',
          text: '节点重启，尚未收到原生回执。未重发本次请求。',
        })
        this.store.removeActiveWork(job.id)
      })
    }
  }

  descriptor(): Machine {
    const { id, name, folders, drivers } = this.config
    return {
      id,
      name,
      folders,
      user: userInfo().username,
      online: true,
      platform: process.platform,
      version: this.config.version ?? TYCHO_VERSION,
      protocolVersion: this.config.protocolVersion ?? TYCHO_PROTOCOL_VERSION,
      drivers: drivers.map(
        ({ id, label, adapter, usage, account, identity, login, version, gateway, plan, note, available, controls, commands, canSignIn, updatePlan, probeStatus, probeError }) => ({
          id, label, adapter, usage, account, identity, login, version,
          gateway: gateway ? { id: gateway.id ?? gateway.origin, origin: gateway.origin, api: gateway.api, model: gateway.model } : undefined,
          plan, note, available, controls, commands, canSignIn, updatePlan, probeStatus, probeError,
        }),
      ),
    }
  }

  send(packet: ToHost): void {
    this.link?.send(packet)
  }

  private pruneSeenJobs(): void {
    this.store
      .stmt(
        `DELETE FROM seen_jobs WHERE rowid IN (
           SELECT rowid FROM seen_jobs ORDER BY rowid DESC LIMIT -1 OFFSET ?
         )`,
      )
      .run(this.maxSeenJobs)
  }

  private removeWorkForInput(topicId: string, inputId: string): void {
    for (const work of this.store.listActiveWork(topicId)) {
      if (work.command.op === 'send' && work.command.input.id === inputId) {
        this.store.removeActiveWork(work.id)
      }
    }
  }

  private removeStartedSendWork(topicId: string): void {
    for (const work of this.store.listActiveWork(topicId)) {
      if (work.command.op === 'send' && work.phase === 'started') {
        this.store.removeActiveWork(work.id)
      }
    }
  }

  private isSessionIdle(topicId: string, session: Session): boolean {
    return (
      Boolean(session.native) &&
      !session.starting &&
      !session.busy &&
      session.owned.size === 0 &&
      session.queued.size === 0 &&
      session.pendingRequests.size === 0 &&
      this.store.listActiveWork(topicId).length === 0
    )
  }

  private getTopicBinding(topicId: string): { driver: string; cwd: string } | undefined {
    const raw = this.store.getTopicThread(`${topicId}\0binding`)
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

  private putTopicBinding(topicId: string, driver: string, cwd: string): void {
    this.store.putTopicThread(`${topicId}\0binding`, JSON.stringify({ driver, cwd }))
  }

  private clearTopicThread(topicId: string): void {
    this.store.stmt('DELETE FROM topic_threads WHERE topic_id IN (?, ?)').run(topicId, `${topicId}\0binding`)
  }

  private closeSession(topicId: string, session: Session): Promise<void> {
    if (this.sessions.get(topicId) === session) {
      this.sessions.delete(topicId)
    }
    const handle = session.native
    session.native = undefined
    session.epoch++
    session.dead = false
    session.mcpRefreshNeeded = false
    session.unobserveAfterTurn = false
    session.abort.abort()
    return handle ? handle.close().catch(() => {}) : Promise.resolve()
  }

  private resetNativeHandle(session: Session): Promise<void> {
    const handle = session.native
    session.native = undefined
    session.epoch++
    session.dead = false
    session.mcpRefreshNeeded = false
    session.abort = new AbortController()
    return handle ? handle.close().catch(() => {}) : Promise.resolve()
  }

  private evictDeadNative(session: Session): void {
    if (!session.dead || session.starting || !session.native) return
    void this.resetNativeHandle(session)
  }

  isDriverBusy(driverId: string): boolean {
    if (this.updatingDrivers.has(driverId)) return true
    for (const [topicId, session] of this.sessions) {
      if (session.driver !== driverId) continue
      if (
        session.starting ||
        session.busy ||
        session.owned.size > 0 ||
        session.queued.size > 0 ||
        session.pendingRequests.size > 0 ||
        this.store.listActiveWork(topicId).length > 0
      ) {
        return true
      }
    }
    return this.store
      .listActiveWork()
      .some((work) => work.topic.driver === driverId && (work.phase === 'started' || work.command.op === 'send'))
  }

  async retireIdleDriverSessions(driverId: string): Promise<void> {
    const closing: Promise<void>[] = []
    for (const [topicId, session] of [...this.sessions.entries()]) {
      if (session.driver !== driverId) continue
      if (this.isSessionIdle(topicId, session)) {
        closing.push(this.closeSession(topicId, session))
      }
    }
    if (closing.length) await Promise.allSettled(closing)
  }

  private resumeDriverWork(driverId: string): void {
    if (this.stopped) return
    const topics = new Set<string>()
    for (const work of this.store.listActiveWork()) {
      if (work.phase === 'ready' && work.topic.driver === driverId) {
        topics.add(work.topic.id)
      }
    }
    for (const topicId of topics) {
      queueMicrotask(() => void this.pump(topicId))
    }
  }

  /** Evict oldest idle sessions when above `maxIdleSessions`. Never evicts busy/pending/queued sessions. */
  evictIdleSessions(excludeTopicId?: string, reserveSlot = false): void {
    const maxAllowed = Math.max(0, this.maxIdleSessions - (reserveSlot ? 1 : 0))
    const idle: Array<[string, Session]> = []
    for (const [topicId, session] of this.sessions) {
      if (topicId === excludeTopicId) continue
      if (this.isSessionIdle(topicId, session)) {
        idle.push([topicId, session])
      }
    }
    if (idle.length <= maxAllowed) return
    idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    const toEvict = idle.length - maxAllowed
    for (let i = 0; i < toEvict; i++) {
      const [topicId, session] = idle[i]!
      void this.closeSession(topicId, session)
    }
  }

  private validateBaseUrl(): URL {
    const url = new URL('/link', this.config.url)
    ensure(
      url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)),
      '远程节点需要 HTTPS',
    )
    return url
  }

  private sendHelloAndCatchup(link: ActiveLink): void {
    link.send({
      type: 'hello',
      machine: this.descriptor(),
      version: this.config.version ?? TYCHO_VERSION,
      protocolVersion: this.config.protocolVersion ?? TYCHO_PROTOCOL_VERSION,
    })
    for (const packet of this.store.listOutEvents()) {
      link.send({ type: 'event', packet })
    }
  }

  private handleHostMessage(raw: string, link: ActiveLink): void {
    if (this.stopped || link !== this.link) return
    try {
      const msg = JSON.parse(raw) as ToNode
      if (msg.type === 'welcome') {
        this.reconnectDelayMs = 1000
        this.hostWelcome = {
          version: msg.version,
          protocolVersion: msg.protocolVersion,
          versionMismatch: msg.versionMismatch,
        }
        return
      }
      if (msg.type === 'stored') {
        this.store.removeOutEvent(msg.id)
      }
      if (msg.type === 'inspect') {
        void this.inspector.run(this.config, msg.op, msg.arg).then(
          (value) => {
            if (msg.op === 'prepare' && !this.stopped && value && 'path' in value) {
              this.store.putPreparedFolder(String(value.path), JSON.parse(msg.arg).cwd)
            }
            this.send({ id: msg.id, type: 'result', value })
          },
          (error) =>
            this.send({
              id: msg.id,
              type: 'result',
              error: error instanceof Error ? error.message : '操作失败',
            }),
        )
      }
      if (msg.type === 'job') {
        if (msg.job.command.op !== 'unobserve') {
          const topicId = msg.job.topic.id
          const prevGrant = this.grants.get(topicId)
          if (msg.grant) this.grants.set(topicId, msg.grant)
          else this.grants.delete(topicId)
          if (prevGrant !== msg.grant) {
            const existing = this.sessions.get(topicId)
            if (existing?.native) {
              existing.mcpRefreshNeeded = true
              if (this.isSessionIdle(topicId, existing)) {
                void this.resetNativeHandle(existing)
              }
            }
          }
        }
        this.accept(msg.job)
      }
    } catch {
      link.close()
    }
  }

  private handleLinkClosed(link: ActiveLink, immediate = false): void {
    if (this.stopped || link !== this.link) return
    this.link = undefined
    if (link.transport === 'ws') this.ws = undefined
    this.store.write(() => {
      for (const job of this.store.listActiveWork()) {
        if (job.phase === 'ready') {
          this.store.removeActiveWork(job.id)
          this.store.removeSeenJob(job.id)
        }
      }
    })
    clearTimeout(this.reconnect)
    if (immediate) {
      this.start()
      return
    }
    const delay = this.reconnectDelayMs
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_MS, Math.round(this.reconnectDelayMs * 1.5))
    this.reconnect = setTimeout(() => this.start(), delay)
  }

  private startHttp(): this {
    const base = this.validateBaseUrl()
    const streamUrl = new URL('/link/stream', base).toString()
    const sendUrl = new URL('/link/send', base).toString()
    const sessionId = uid()
    const abort = new AbortController()
    const headers = {
      authorization: `Bearer ${this.config.secret}`,
      'x-tycho-node-id': this.config.id,
      'x-tycho-session': sessionId,
    }

    let isOpen = false
    let closed = false
    let sendChain = Promise.resolve()
    let watchdog: NodeJS.Timeout | undefined

    const resetWatchdog = () => {
      clearTimeout(watchdog)
      if (closed || this.stopped) return
      watchdog = setTimeout(() => {
        httpLink.close()
      }, HTTP_LINK_WATCHDOG_MS)
      watchdog.unref()
    }

    const httpLink: ActiveLink = {
      transport: 'http',
      get open() {
        return isOpen && !closed
      },
      send: (packet: ToHost) => {
        if (!isOpen || closed) return
        const payload = JSON.stringify(packet)
        sendChain = sendChain.then(async () => {
          if (!isOpen || closed) return
          try {
            const res = await fetch(sendUrl, {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: payload,
              signal: abort.signal,
            })
            if (res.status === 410 || res.status === 401 || res.status === 403 || !res.ok) {
              httpLink.close()
            }
          } catch {
            httpLink.close()
          }
        })
      },
      close: () => {
        if (closed) return
        closed = true
        isOpen = false
        clearTimeout(watchdog)
        abort.abort()
        this.handleLinkClosed(httpLink)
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
          httpLink.close()
          return
        }
        isOpen = true
        resetWatchdog()
        this.sendHelloAndCatchup(httpLink)

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!closed && !this.stopped) {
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
              if (data) this.handleHostMessage(data, httpLink)
            }
          }
        }
      } catch {
        // Handled by finally -> httpLink.close()
      } finally {
        httpLink.close()
      }
    })()

    return this
  }

  start(): this {
    const url = this.validateBaseUrl()
    if (this.config.transport === 'http' || (this.config.transport !== 'ws' && this.useHttpFallback)) {
      return this.startHttp()
    }
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

    const ws = (this.ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.config.secret}` },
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
      if (this.stopped || this.link !== wsLink) return
      this.sendHelloAndCatchup(wsLink)
    })

    ws.on('message', (raw) => {
      this.handleHostMessage(raw.toString(), wsLink)
    })

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0
      res.resume()
      if (
        !this.stopped &&
        this.link === wsLink &&
        this.config.transport !== 'ws' &&
        (status === 426 || status === 400 || status === 200 || status === 404)
      ) {
        this.useHttpFallback = true
        this.handleLinkClosed(wsLink, true)
        ws.terminate()
        return
      }
      ws.terminate()
    })

    ws.on('error', () => ws.terminate())
    ws.on('close', () => this.handleLinkClosed(wsLink))
    return this
  }

  accept(job: Job): void {
    const { id, topic } = job
    ensure(topic.node === this.config.id, '机器不一致')
    if (!this.store.hasSeenJob(id)) {
      this.store.write(() => {
        this.store.putSeenJob(id, Date.now())
        this.pruneSeenJobs()
        this.store.putActiveWork({ ...job, phase: 'ready' })
      })
    }
    if (this.store.getActiveWork(id)?.phase !== 'ready') {
      this.send({ type: 'accepted', id })
      return
    }
    if (job.command.op === 'respond' || job.command.op === 'cancel' || job.command.op === 'unobserve') {
      void this.control(job)
    } else {
      void this.pump(topic.id)
    }
  }

  async control(job: Job): Promise<void> {
    const { command, topic } = job
    if (this.store.getActiveWork(job.id)?.phase !== 'ready') return
    this.store.putActiveWork({ ...job, phase: 'started' })
    this.send({ type: 'accepted', id: job.id })
    const session = this.sessions.get(topic.id)
    const native = session?.native
    try {
      if (command.op === 'unobserve') {
        this.store.removeActiveWork(job.id)
        const storedBinding = this.getTopicBinding(topic.id)
        const cachedThread = this.store.getTopicThread(topic.id)
        const matchesBinding =
          (!storedBinding || (storedBinding.driver === topic.driver && storedBinding.cwd === topic.cwd)) &&
          (!topic.thread || !cachedThread || cachedThread === topic.thread)
        if (matchesBinding) this.clearTopicThread(topic.id)
        if (session) {
          const matchesSession =
            (!session.driver || session.driver === topic.driver) &&
            (!session.cwd || session.cwd === topic.cwd) &&
            (!topic.thread || !session.thread || session.thread === topic.thread)
          if (matchesSession) {
            if (this.isSessionIdle(topic.id, session)) {
              await this.closeSession(topic.id, session)
            } else {
              session.unobserveAfterTurn = true
            }
          }
        }
        return
      }
      if (command.op === 'respond') {
        ensure(native?.respond, '原生请求已失效')
        await native.respond(command.request, command.choice, command.value)
        this.send({ type: 'result', id: job.id, value: { ok: true } })
      } else if (command.op === 'cancel') {
        ensure(native?.cancel, '没有可取消的原生回合')
        await native.cancel()
      }
    } catch (err) {
      if (command.op === 'respond') {
        this.send({ type: 'result', id: job.id, error: err instanceof Error ? err.message : String(err) })
      } else {
        this.event(topic.id, { type: 'error', text: String(err) })
      }
    } finally {
      if (!this.stopped) this.store.removeActiveWork(job.id)
    }
  }

  event(topicId: string, event: NativeEvent): void {
    if (this.stopped) return
    const packet: Packet = { id: uid(), topic: topicId, event }
    const isTerminalStatus = event.type === 'status' && ['unconfirmed', 'failed'].includes(event.state ?? '')
    const isError = event.type === 'error'
    const isFatalError =
      isError &&
      (event.state === 'fatal' ||
        Boolean((event.detail as { fatal?: boolean; closed?: boolean } | undefined)?.fatal) ||
        Boolean((event.detail as { closed?: boolean } | undefined)?.closed) ||
        !event.id)

    this.store.write(() => {
      if (event.thread) this.store.putTopicThread(topicId, event.thread)
      if (event.id && (event.type === 'end' || isTerminalStatus || isError)) {
        this.removeWorkForInput(topicId, event.id)
      }
      if (isFatalError) {
        this.removeStartedSendWork(topicId)
      }
      this.store.putOutEvent(packet)
      this.store.after(() => this.send({ type: 'event', packet }))
    })

    const session = this.sessions.get(topicId)
    if (!session) return
    if (event.thread) session.thread = event.thread
    session.lastUsed = Date.now()

    if (event.type === 'request' && event.request) session.pendingRequests.add(event.request)
    if (event.type === 'resolved' && event.request) session.pendingRequests.delete(event.request)
    if (event.type === 'ack' && event.state === 'queued' && event.id) session.queued.add(event.id)
    if (event.type === 'start') {
      session.busy = true
      if (event.id) session.queued.delete(event.id)
    }
    if (event.type === 'end' || (event.type === 'status' && event.state === 'idle')) {
      session.busy = false
      if (event.type === 'end') session.pendingRequests.clear()
      if (event.id) {
        session.owned.delete(event.id)
        session.queued.delete(event.id)
      }
      if (this.isSessionIdle(topicId, session)) {
        if (session.unobserveAfterTurn) {
          void this.closeSession(topicId, session)
          return
        }
        if (session.mcpRefreshNeeded) {
          void this.resetNativeHandle(session)
        }
        this.evictIdleSessions()
      }
    }
    if (isTerminalStatus && event.id) {
      session.owned.delete(event.id)
      session.queued.delete(event.id)
      if (session.owned.size === 0) session.busy = false
    }
    if (isError) {
      if (event.id) {
        session.owned.delete(event.id)
        session.queued.delete(event.id)
      }
      if (isFatalError) {
        session.owned.clear()
        session.queued.clear()
        session.pendingRequests.clear()
      }
      if (session.owned.size === 0) session.busy = false
      session.queue = false
      session.dead = true
      queueMicrotask(() => {
        this.evictDeadNative(session)
        if (!this.stopped && !session.starting && (!session.busy || session.queue)) {
          void this.pump(topicId)
        }
      })
      return
    }
    if (event.type === 'status' && event.state === 'queue') session.queue = true
    if (event.type === 'status' && event.state === 'wait') {
      session.queue = false
      session.busy = true
    }
    if (!session.starting && (!session.busy || session.queue)) {
      queueMicrotask(() => void this.pump(topicId))
    }
  }

  async file(topicId: string, file: FileRef): Promise<FileRef> {
    const url = new URL('/node/file', this.config.url)
    url.search = new URLSearchParams({ id: file.path, topic: topicId }).toString()
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${this.config.secret}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
    ensure(res.ok, '无法读取附件')
    const bytes = new Uint8Array(await res.arrayBuffer())
    ensure(bytes.byteLength <= MAX_UPLOAD, '附件太大')
    const folder = join(this.config.data, 'attachments', uid())
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const targetPath = join(folder, basename(file.name).replace(/[^\p{L}\d._ -]/gu, '_') || 'file')
    await writeFile(targetPath, bytes, { flag: 'wx', mode: 0o600 })
    return { ...file, path: targetPath }
  }

  async pump(topicId: string): Promise<void> {
    if (this.stopped || !this.link?.open) return
    let session = this.sessions.get(topicId)
    if (session?.starting) return
    const job = this.store.listActiveWork(topicId).find((item) => item.phase === 'ready')
    if (!job) return
    const { command, topic } = job
    if (command.op === 'cancel' || command.op === 'respond' || command.op === 'unobserve') {
      await this.control(job)
      return
    }
    if (this.updatingDrivers.has(topic.driver)) return
    if (session?.busy && !session.queue) return
    if (!session) {
      session = {
        epoch: 0,
        starting: false,
        busy: false,
        queue: false,
        dead: false,
        mcpRefreshNeeded: false,
        unobserveAfterTurn: false,
        lastUsed: Date.now(),
        abort: new AbortController(),
        owned: new Set(),
        queued: new Set(),
        pendingRequests: new Set(),
      }
      this.sessions.set(topicId, session)
    }
    session.starting = true
    session.lastUsed = Date.now()
    const activeSession = session
    const link = this.link
    const emit = (event: NativeEvent) => {
      if (this.sessions.get(topicId) === activeSession) {
        this.event(topicId, event)
      }
    }
    let attempted = false
    try {
      const driver = this.config.drivers.find((item) => item.id === topic.driver)
      ensure(driver && this.config.folders.includes(topic.cwd), '目标机器上的工具或目录已改变')

      const storedBinding = this.getTopicBinding(topicId)
      const cachedThread = this.store.getTopicThread(topicId)
      const driverOrCwdChanged =
        (activeSession.driver !== undefined && activeSession.driver !== topic.driver) ||
        (activeSession.cwd !== undefined && activeSession.cwd !== topic.cwd) ||
        (storedBinding !== undefined && (storedBinding.driver !== topic.driver || storedBinding.cwd !== topic.cwd))
      const threadChanged =
        topic.thread !== undefined &&
        ((activeSession.thread !== undefined && activeSession.thread !== topic.thread) ||
          (cachedThread !== undefined && cachedThread !== topic.thread))
      if (driverOrCwdChanged || threadChanged) {
        if (activeSession.native) await this.resetNativeHandle(activeSession)
        this.clearTopicThread(topicId)
        activeSession.thread = undefined
      }

      if (activeSession.dead && activeSession.native) {
        await this.resetNativeHandle(activeSession)
      } else if (
        activeSession.mcpRefreshNeeded &&
        activeSession.native &&
        !activeSession.busy &&
        activeSession.owned.size === 0 &&
        activeSession.queued.size === 0 &&
        activeSession.pendingRequests.size === 0
      ) {
        await this.resetNativeHandle(activeSession)
      }

      if (!activeSession.native) {
        this.evictIdleSessions(topicId, true)
        const grant = this.grants.get(topicId)
        const mcp = grant
          ? [
              {
                name: 'tycho',
                command: process.execPath,
                args: [MCP_CLIENT_PATH],
                env: { TYCHO_MCP_URL: this.config.url, TYCHO_MCP_GRANT: grant },
              },
            ]
          : undefined
        const effectiveThread = topic.thread ?? this.store.getTopicThread(topicId)
        if (topic.thread) this.store.putTopicThread(topicId, topic.thread)
        this.putTopicBinding(topicId, topic.driver, topic.cwd)
        activeSession.driver = topic.driver
        activeSession.cwd = topic.cwd
        activeSession.thread = effectiveThread
        const handleEpoch = ++activeSession.epoch
        const handleEmit = (event: NativeEvent) => {
          if (this.sessions.get(topicId) === activeSession && activeSession.epoch === handleEpoch) {
            this.event(topicId, event)
          }
        }
        activeSession.native = await driver.open(
          {
            mcp,
            command: driver.command,
            args: driver.args,
            env: runtimeEnv(driver.env),
            cwd: topic.cwd,
            thread: effectiveThread,
            settings: topic.settings,
            signal: activeSession.abort.signal,
          },
          handleEmit,
        )
        activeSession.mcpRefreshNeeded = false
      }
      if (command.op === 'observe') {
        if (this.stopped || this.link !== link || !link.open) return
        this.store.removeActiveWork(job.id)
        this.send({ type: 'accepted', id: job.id })
        activeSession.lastUsed = Date.now()
        return
      }
      if (activeSession.busy && !activeSession.queue) return
      const input = command.input
      if (activeSession.native.prepare && !(await activeSession.native.prepare(input))) return
      const files = input.files ? await Promise.all(input.files.map((f) => this.file(topicId, f))) : undefined
      if (this.stopped || this.link !== link || !link.open) return
      this.store.putActiveWork({ ...job, phase: 'started' })
      this.send({ type: 'accepted', id: job.id })
      attempted = true
      activeSession.busy = true
      activeSession.owned.add(input.id)
      await activeSession.native.send({ ...input, files })
    } catch (err) {
      if (!this.stopped && (attempted || (this.link === link && link.open))) {
        this.store.write(() => {
          this.store.removeActiveWork(job.id)
          emit({
            type: 'status',
            id: command.op === 'send' ? command.input.id : undefined,
            state: attempted ? 'unconfirmed' : 'failed',
            text: err instanceof Error ? err.message : String(err),
          })
        })
        this.send({ type: 'accepted', id: job.id })
        if (command.op === 'send') {
          activeSession.owned.delete(command.input.id)
          activeSession.queued.delete(command.input.id)
        }
        if (activeSession.owned.size === 0) activeSession.busy = false
      }
    } finally {
      activeSession.starting = false
      activeSession.lastUsed = Date.now()
      if (activeSession.dead) {
        this.evictDeadNative(activeSession)
      } else if (this.isSessionIdle(topicId, activeSession)) {
        if (activeSession.unobserveAfterTurn) {
          void this.closeSession(topicId, activeSession)
        } else {
          this.evictIdleSessions()
        }
      }
      if (!this.stopped && (!activeSession.busy || activeSession.queue)) {
        queueMicrotask(() => void this.pump(topicId))
      }
    }
  }

  async close(): Promise<void> {
    this.stopped = true
    clearTimeout(this.reconnect)
    this.link?.close()
    this.ws?.close()
    await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        session.abort.abort()
        await session.native?.close()
      }),
    )
    this.store.close()
  }
}
