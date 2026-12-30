import { dirname } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import type { Project, Topic } from '../contracts/api.ts'
import { Fault, ensure } from '../contracts/errors.ts'
import type { ResolvedManagedAuth } from '../contracts/native.ts'
import {
  sizeLimit,
  TYCHO_PROTOCOL_VERSION,
  TYCHO_VERSION,
  type EncryptedWireAuth,
  type ToHost,
  type ToNode,
} from '../contracts/protocol.ts'
import {
  getManagedAccount,
  isManagedAccountId,
  resolveManagedAuth,
  stripManagedPrefix,
  validateManagedAccountBinding,
} from '../modules/identity/managed.ts'
import { deriveWireKey, encryptWireAuth, generateWireKeyPair, wireAuthAad } from '../modules/identity/wire-crypto.ts'
import { buildResidentWikiContext, hasAccessibleVault } from '../modules/wiki/index.ts'
import type { Store } from '../store/store.ts'
import { DEFAULT_APP_ROOT, getCachedCodeBuildId } from '../util/build-id.ts'
import type { AuthManager } from './auth.ts'
import type { Connection, Hub } from './hub.ts'
import { ensureTopicGrant } from './scope.ts'

export function resolveHostDataDir(store: Store, explicit?: string): string | undefined {
  if (explicit) return explicit
  try {
    const main = (
      store.stmt('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>
    ).find((r) => r.name === 'main')
    if (main?.file) return dirname(main.file)
  } catch {
    // ignore
  }
  return undefined
}

export function resolveAdapterForDriver(
  store: Store,
  nodeId: string | undefined,
  driverId: string | undefined,
): string {
  if (!driverId) return ''
  if (!nodeId) return driverId
  const driverObj = store.getMachine(nodeId)?.drivers.find((d) => d.id === driverId)
  return driverObj?.adapter ?? driverObj?.id ?? driverId
}

export function applyManagedAccountSetting(
  store: Store,
  dataDir: string | undefined,
  settings: Record<string, string>,
  rawAccount: unknown,
  ctx: { adapter?: string; nodeId?: string },
): { settings: Record<string, string>; managedAccountId?: string; cleared: boolean } {
  const next = { ...settings }
  const candidate = rawAccount === undefined ? (next.managedAccountId ?? next.accountId) : rawAccount
  if (candidate === null || candidate === '') {
    delete next.managedAccountId
    delete next.accountId
    return { settings: next, managedAccountId: undefined, cleared: rawAccount !== undefined }
  }
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim()
    if (trimmed === 'native' || trimmed === '__native__') {
      delete next.accountId
      next.managedAccountId = 'native'
      return { settings: next, managedAccountId: 'native', cleared: false }
    }
    if (isManagedAccountId(trimmed)) {
      const cleanId = stripManagedPrefix(trimmed)
      if (ctx.adapter && dataDir) {
        validateManagedAccountBinding(store, dataDir, { accountKey: cleanId, adapter: ctx.adapter, nodeId: ctx.nodeId })
      } else {
        const acc = getManagedAccount(store, cleanId)
        ensure(acc, '指定的托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')
        if (ctx.adapter) {
          ensure(
            acc.adapter.toLowerCase() === ctx.adapter.toLowerCase(),
            `托管账号「${acc.name}」仅适用于 ${acc.adapter}，与当前工具 ${ctx.adapter} 不匹配`,
            409,
            'MANAGED_ACCOUNT_ADAPTER_MISMATCH',
          )
        }
        if (ctx.nodeId && acc.nodes?.length) {
          ensure(
            acc.nodes.includes(ctx.nodeId),
            `托管账号「${acc.name}」未授权在当前机器使用`,
            403,
            'MANAGED_ACCOUNT_NODE_FORBIDDEN',
          )
        }
      }
      delete next.accountId
      next.managedAccountId = cleanId
      return { settings: next, managedAccountId: cleanId, cleared: false }
    }
  }
  return {
    settings: next,
    managedAccountId: typeof next.managedAccountId === 'string' && next.managedAccountId ? next.managedAccountId : undefined,
    cleared: false,
  }
}

export function resolveTopicManagedAuth(
  store: Store,
  dataDir: string | undefined,
  topic: Topic,
  project: Project | undefined,
  overrideSettings?: Record<string, string>,
): ResolvedManagedAuth | undefined {
  if (!dataDir || !topic.node || !topic.driver) return undefined
  return resolveManagedAuth(store, dataDir, {
    accountKey:
      overrideSettings?.managedAccountId ??
      overrideSettings?.accountId ??
      topic.managedAccountId,
    adapter: resolveAdapterForDriver(store, topic.node, topic.driver),
    nodeId: topic.node,
    projectId: topic.project,
    topicSettings: topic.settings,
    projectSettings: project?.settings,
  })
}

export function encryptPacketAuth(
  wireKey: Buffer | undefined,
  nodeId: string,
  packetId: string,
  resolved: ResolvedManagedAuth,
): EncryptedWireAuth {
  ensure(
    wireKey,
    '目标节点不支持端到端加密凭据传输，请升级节点后再使用托管账号',
    409,
    'NODE_AUTH_ENCRYPTION_UNSUPPORTED',
  )
  return encryptWireAuth(wireKey, resolved, wireAuthAad(nodeId, packetId))
}

export type NodeVersionMeta = {
  version?: string
  buildId?: string
  hostBuildId?: string
  protocolVersion: number
  hostVersion: string
  versionMismatch: boolean
  buildMismatch: boolean
  canSelfUpdate: boolean
  updatedAt: number
}

function majorMinor(version: string | undefined): string | null {
  if (!version) return null
  const m = /^(\d+)\.(\d+)/.exec(version.trim())
  return m ? `${m[1]}.${m[2]}` : null
}

function computeVersionMismatch(nodeVersion: string | undefined, nodeProto: number): boolean {
  if (nodeProto !== TYCHO_PROTOCOL_VERSION) return true
  const nm = majorMinor(nodeVersion)
  const hm = majorMinor(TYCHO_VERSION)
  return Boolean(nm && hm && nm !== hm)
}

const CATCHUP_DEBOUNCE_MS = 15
const CATCHUP_MAX_WAIT_MS = 100
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/

type PeerChannel = {
  readonly open: boolean
  send: (raw: string) => void
  close: (code?: number) => void
}

type HttpLinkSession = {
  nodeId: string
  sessionId: string
  res: ServerResponse
  onMessage: (raw: string) => boolean
  onClose: () => void
  lastSeen: number
}

function isPermanentPacketError(err: unknown): boolean {
  if (err instanceof Fault) return true
  if (err instanceof Error && /UNIQUE constraint|SQLITE_CONSTRAINT/i.test(err.message)) return true
  return false
}

export class NodeLinkServer {
  readonly sockets = new WebSocketServer({ noServer: true, maxPayload: sizeLimit })
  maxMissedPongs = 2
  private readonly grants = new Map<string, string>()
  private readonly missedPongs = new WeakMap<WebSocket, number>()
  private readonly httpSessions = new Map<string, HttpLinkSession>()
  private readonly auth: AuthManager
  private readonly store: Store
  private readonly hub: Hub
  private readonly appRoot: string

  constructor(auth: AuthManager, store: Store, hub: Hub, opts?: { appRoot?: string }) {
    this.auth = auth
    this.store = store
    this.hub = hub
    this.appRoot = opts?.appRoot ?? DEFAULT_APP_ROOT
  }

  evictGrants(topicIds: Iterable<string>): void {
    for (const id of topicIds) {
      this.grants.delete(id)
    }
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const nodeId = this.auth.identifyNode(req, this.store)
    if (!nodeId || req.url !== '/link' || req.headers.origin) {
      socket.destroy()
      return
    }
    this.sockets.handleUpgrade(req, socket, head, (ws) => this.attach(nodeId, ws))
  }

  private deadLetter(nodeId: string, packet: { id: string; topic?: string; event?: unknown }, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[tycho:node-link] dead-lettering non-retryable node event:', {
      nodeId,
      packetId: packet.id,
      topic: packet.topic,
      error: message,
    })
    try {
      this.store.putMeta(
        'dead-letter',
        packet.id,
        { nodeId, topic: packet.topic, event: packet.event, error: message, at: Date.now() },
        packet.topic ?? '',
      )
    } catch {
      // Never allow dead-letter persistence failure to break the node link.
    }
  }

  private attachChannel(nodeId: string, channel: PeerChannel) {
    let sendChain: Promise<void> | undefined
    const enqueueSend = (task: () => Promise<void>) => {
      const prev = sendChain ?? Promise.resolve()
      const next = prev.then(task, task)
      sendChain = next
      void next.finally(() => {
        if (sendChain === next) sendChain = undefined
      })
    }

    const link: Connection = {
      deliver: (packet: ToNode) => {
        if (!channel.open) return
        let outgoing = packet
        let injectResidentTopic: { id: string; project: string } | undefined
        if (packet.type === 'job' && packet.job.command.op !== 'unobserve') {
          const topic = packet.job.topic
          const project = this.store.getProject(topic.project)
          const parent = project?.parent ? this.store.getProject(project.parent) : undefined
          const active = Boolean(project && !project.archived && (!project.parent || (parent && !parent.archived)))
          if (active) {
            const grant = ensureTopicGrant(this.store, this.grants, topic.id, topic.project, nodeId)
            outgoing = { ...packet, grant }
            if (packet.job.command.op === 'send') {
              if (hasAccessibleVault(this.store, topic.project)) {
                injectResidentTopic = { id: topic.id, project: topic.project }
              } else if (this.store.getMeta<string>('topic-wiki-resident', topic.id) !== undefined) {
                this.store.removeMeta('topic-wiki-resident', topic.id)
              }
            }
          }
        }
        if (!injectResidentTopic && !sendChain) {
          channel.send(JSON.stringify(outgoing))
          return
        }
        enqueueSend(async () => {
          if (!channel.open) return
          let finalPacket = outgoing
          if (injectResidentTopic && finalPacket.type === 'job') {
            try {
              const bundle = await buildResidentWikiContext(this.hub, injectResidentTopic.project)
              if (channel.open) {
                if (!bundle) {
                  if (this.store.getMeta<string>('topic-wiki-resident', injectResidentTopic.id) !== undefined) {
                    this.store.removeMeta('topic-wiki-resident', injectResidentTopic.id)
                  }
                } else {
                  const prevSha = this.store.getMeta<string>('topic-wiki-resident', injectResidentTopic.id)
                  if (prevSha !== bundle.bundleSha256) {
                    finalPacket = { ...finalPacket, job: { ...finalPacket.job, residentContext: bundle.text } }
                    this.store.putMeta(
                      'topic-wiki-resident',
                      injectResidentTopic.id,
                      bundle.bundleSha256,
                      injectResidentTopic.project,
                    )
                  }
                }
              }
            } catch {
              // Never fail chat delivery if a Wiki vault cannot be read
            }
          }
          if (channel.open) channel.send(JSON.stringify(finalPacket))
        })
      },
      close: () => channel.close(),
    }

    let ready = false
    let outboxFlushed = false
    let disconnected = false
    let flushTimer: NodeJS.Timeout | undefined
    let flushDeadline = 0

    const flushOutboxNow = () => {
      if (outboxFlushed || disconnected) return
      outboxFlushed = true
      clearTimeout(flushTimer)
      flushTimer = undefined
      this.hub.flushOutbox(nodeId, link)
    }

    const scheduleOutboxFlush = () => {
      if (outboxFlushed || disconnected) return
      const now = Date.now()
      if (!flushDeadline) flushDeadline = now + CATCHUP_MAX_WAIT_MS
      clearTimeout(flushTimer)
      const remaining = Math.max(0, flushDeadline - now)
      flushTimer = setTimeout(flushOutboxNow, Math.min(CATCHUP_DEBOUNCE_MS, remaining))
    }

    const onMessage = (raw: string): boolean => {
      try {
        const msg = JSON.parse(raw) as ToHost
        if (msg.type === 'hello' && !ready) {
          ensure(
            msg.machine.id === nodeId &&
              Array.isArray(msg.machine.drivers) &&
              Array.isArray(msg.machine.folders),
            '机器登记已变化',
          )
          const nodeVersion = msg.version ?? msg.machine.version
          const nodeProto = typeof msg.protocolVersion === 'number' ? msg.protocolVersion : 1
          const versionMismatch = computeVersionMismatch(nodeVersion, nodeProto)
          const hostBuildId = getCachedCodeBuildId(this.appRoot).buildId
          const nodeBuildId = typeof msg.buildId === 'string' && msg.buildId.trim() ? msg.buildId.trim() : undefined
          const buildMismatch = !nodeBuildId || nodeBuildId !== hostBuildId
          const canSelfUpdate = Boolean(nodeBuildId && msg.canSelfUpdate === true)
          this.store.putMeta<NodeVersionMeta>('node-version', nodeId, {
            version: nodeVersion,
            ...(nodeBuildId ? { buildId: nodeBuildId } : {}),
            hostBuildId,
            protocolVersion: nodeProto,
            hostVersion: TYCHO_VERSION,
            versionMismatch,
            buildMismatch,
            canSelfUpdate,
            updatedAt: Date.now(),
          })
          let hostPubKey: string | undefined
          if (typeof msg.pubKey === 'string' && msg.pubKey.trim()) {
            const pair = generateWireKeyPair()
            link.wireKey = deriveWireKey(pair.privateKey, msg.pubKey, nodeId)
            link.wirePubKey = msg.pubKey
            hostPubKey = pair.pubKey
          }
          // Defer outbox re-delivery briefly so immediate catch-up events sent right after `hello`
          // update Host state (topic.thread, receipts, inflight) before outbox jobs are re-offered.
          this.hub.connect(msg.machine, link, { deferOutbox: true })
          link.deliver({
            type: 'welcome',
            version: TYCHO_VERSION,
            protocolVersion: TYCHO_PROTOCOL_VERSION,
            versionMismatch,
            buildId: hostBuildId,
            buildMismatch,
            ...(hostPubKey ? { pubKey: hostPubKey } : {}),
          })
          ready = true
          scheduleOutboxFlush()
          return true
        }
        ensure(this.hub.live.get(nodeId) === link, '连接失效')
        if (msg.type === 'profile') {
          ensure(msg.machine.id === nodeId, '机器标识已更改')
          this.store.putMachine(msg.machine)
          this.hub.changed()
        }
        if (msg.type === 'result') {
          const call = this.hub.probe.get(msg.id)
          if (call?.node === nodeId) {
            if (msg.error) {
              const status = typeof msg.status === 'number' && msg.status >= 400 && msg.status < 600 ? msg.status : 400
              const code = typeof msg.code === 'string' && msg.code ? msg.code : undefined
              call.reject(new Fault(msg.error, status, code))
            } else {
              call.resolve(msg.value)
            }
          }
        }
        if (msg.type === 'accepted') {
          this.hub.accepted(nodeId, msg.id)
        }
        if (msg.type === 'event') {
          if (!outboxFlushed) scheduleOutboxFlush()
          const packet = msg.packet
          if (!packet || typeof packet.id !== 'string' || !packet.id) {
            throw new Fault('事件数据包缺少编号')
          }
          if (typeof packet.topic !== 'string' || !packet.event || typeof packet.event !== 'object') {
            this.deadLetter(nodeId, packet, new Fault('事件数据包格式无效'))
            link.deliver({ type: 'stored', id: packet.id })
            return true
          }
          try {
            this.hub.receive(nodeId, packet)
          } catch (err) {
            if (isPermanentPacketError(err)) {
              // Dead-letter permanently non-retryable packets and ack `stored` so the node
              // does not enter an infinite reconnect loop replaying the same poisoned packet.
              this.deadLetter(nodeId, packet, err)
              link.deliver({ type: 'stored', id: packet.id })
              return true
            }
            throw err
          }
          link.deliver({ type: 'stored', id: packet.id })
        }
        return true
      } catch (err) {
        console.error('[tycho:node-link] closing node connection on protocol/auth violation:', {
          nodeId,
          error: err instanceof Error ? err.message : String(err),
        })
        channel.close(1008)
        return false
      }
    }

    const onDisconnect = () => {
      if (disconnected) return
      disconnected = true
      clearTimeout(flushTimer)
      link.wireKey?.fill(0)
      link.wireKey = undefined
      link.wirePubKey = undefined
      this.hub.disconnect(nodeId, link)
    }

    return { onMessage, onDisconnect }
  }

  attach(nodeId: string, ws: WebSocket): void {
    this.missedPongs.set(ws, 0)
    ws.on('pong', () => {
      this.missedPongs.set(ws, 0)
    })

    const channel: PeerChannel = {
      get open() {
        return ws.readyState === WebSocket.OPEN
      },
      send: (raw) => ws.send(raw),
      close: (code) => ws.close(code),
    }
    const { onMessage, onDisconnect } = this.attachChannel(nodeId, channel)

    ws.on('message', (raw) => {
      this.missedPongs.set(ws, 0)
      onMessage(raw.toString())
    })
    ws.on('close', onDisconnect)
    ws.on('error', () => {
      onDisconnect()
      ws.terminate()
    })
  }

  private authenticateHttpLink(req: IncomingMessage): { nodeId: string; sessionId: string } {
    ensure(!req.headers.origin, '请求来源无效', 403)
    const nodeId = this.auth.identifyNode(req, this.store)
    ensure(nodeId, '节点认证失败', 401, 'NODE_UNAUTHORIZED')
    const claimedId = typeof req.headers['x-tycho-node-id'] === 'string' ? req.headers['x-tycho-node-id'].trim() : ''
    if (claimedId) ensure(claimedId === nodeId, '机器标识不匹配', 403, 'NODE_ID_MISMATCH')
    const sessionId = typeof req.headers['x-tycho-session'] === 'string' ? req.headers['x-tycho-session'].trim() : ''
    ensure(SESSION_ID_RE.test(sessionId), '缺少有效的节点会话编号', 400, 'INVALID_SESSION')
    return { nodeId, sessionId }
  }

  handleHttpStream(req: IncomingMessage, res: ServerResponse): void {
    const { nodeId, sessionId } = this.authenticateHttpLink(req)
    const key = `${nodeId}:${sessionId}`
    this.httpSessions.get(key)?.onClose()

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    })
    res.write(': ok\n\n')

    let closed = false
    let cleanup = () => {}
    const channel: PeerChannel = {
      get open() {
        return !closed && !res.destroyed && !res.writableEnded
      },
      send: (raw) => {
        if (channel.open) res.write(`data: ${raw}\n\n`)
      },
      close: () => {
        if (closed) return
        closed = true
        cleanup()
        if (!res.writableEnded && !res.destroyed) res.end()
      },
    }

    const { onMessage, onDisconnect } = this.attachChannel(nodeId, channel)
    const session: HttpLinkSession = {
      nodeId,
      sessionId,
      res,
      onMessage,
      onClose: () => cleanup(),
      lastSeen: Date.now(),
    }
    cleanup = () => {
      closed = true
      if (this.httpSessions.get(key) === session) this.httpSessions.delete(key)
      onDisconnect()
      if (!res.writableEnded && !res.destroyed) res.end()
    }

    this.httpSessions.set(key, session)
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  handleHttpSend(req: IncomingMessage, res: ServerResponse, bodyBytes: Buffer): void {
    const { nodeId, sessionId } = this.authenticateHttpLink(req)
    const session = this.httpSessions.get(`${nodeId}:${sessionId}`)
    ensure(session && !session.res.destroyed && !session.res.writableEnded, '节点会话已关闭', 410, 'SESSION_CLOSED')
    session.lastSeen = Date.now()
    const ok = session.onMessage(bodyBytes.toString('utf8'))
    if (!ok) {
      res.statusCode = 410
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: '节点会话已关闭', code: 'SESSION_CLOSED' }))
      return
    }
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: true }))
  }

  pingAll(): void {
    for (const ws of this.sockets.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue
      const missed = this.missedPongs.get(ws) ?? 0
      if (missed >= this.maxMissedPongs) {
        console.warn('[tycho:node-link] terminating unresponsive node socket after missed pongs')
        ws.terminate()
        continue
      }
      this.missedPongs.set(ws, missed + 1)
      ws.ping()
    }
    for (const session of [...this.httpSessions.values()]) {
      if (session.res.destroyed || session.res.writableEnded) {
        session.onClose()
        continue
      }
      try {
        session.res.write(': ping\n\n')
      } catch {
        session.onClose()
      }
    }
  }

  closeAll(): void {
    this.hub.live.clear()
    for (const ws of this.sockets.clients) {
      ws.terminate()
    }
    for (const session of [...this.httpSessions.values()]) {
      session.onClose()
    }
    this.httpSessions.clear()
    this.sockets.close()
  }
}
