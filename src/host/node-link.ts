import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { Fault, ensure } from '../contracts/errors.ts'
import { sizeLimit, TYCHO_PROTOCOL_VERSION, TYCHO_VERSION, type ToHost, type ToNode } from '../contracts/protocol.ts'

export type NodeVersionMeta = {
  version?: string
  protocolVersion: number
  hostVersion: string
  versionMismatch: boolean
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
import type { Store } from '../store/store.ts'
import type { AuthManager } from './auth.ts'
import type { Connection, Hub } from './hub.ts'
import { ensureTopicGrant } from './scope.ts'

const CATCHUP_DEBOUNCE_MS = 15
const CATCHUP_MAX_WAIT_MS = 100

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
  private readonly auth: AuthManager
  private readonly store: Store
  private readonly hub: Hub

  constructor(auth: AuthManager, store: Store, hub: Hub) {
    this.auth = auth
    this.store = store
    this.hub = hub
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

  attach(nodeId: string, ws: WebSocket): void {
    this.missedPongs.set(ws, 0)
    ws.on('pong', () => {
      this.missedPongs.set(ws, 0)
    })

    const link: Connection = {
      deliver: (packet: ToNode) => {
        if (ws.readyState !== WebSocket.OPEN) return
        let outgoing = packet
        if (packet.type === 'job') {
          const topic = packet.job.topic
          const project = this.store.needProject(topic.project)
          if (project.mcp) {
            const grant = ensureTopicGrant(this.store, this.grants, topic.id, topic.project, nodeId)
            outgoing = { ...packet, grant }
          }
        }
        ws.send(JSON.stringify(outgoing))
      },
      close: () => ws.close(),
    }

    let ready = false
    let outboxFlushed = false
    let flushTimer: NodeJS.Timeout | undefined
    let flushDeadline = 0

    const flushOutboxNow = () => {
      if (outboxFlushed) return
      outboxFlushed = true
      clearTimeout(flushTimer)
      flushTimer = undefined
      this.hub.flushOutbox(nodeId, link)
    }

    const scheduleOutboxFlush = () => {
      if (outboxFlushed) return
      const now = Date.now()
      if (!flushDeadline) flushDeadline = now + CATCHUP_MAX_WAIT_MS
      clearTimeout(flushTimer)
      const remaining = Math.max(0, flushDeadline - now)
      flushTimer = setTimeout(flushOutboxNow, Math.min(CATCHUP_DEBOUNCE_MS, remaining))
    }

    ws.on('message', (raw) => {
      this.missedPongs.set(ws, 0)
      try {
        const msg = JSON.parse(raw.toString()) as ToHost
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
          this.store.putMeta<NodeVersionMeta>('node-version', nodeId, {
            version: nodeVersion,
            protocolVersion: nodeProto,
            hostVersion: TYCHO_VERSION,
            versionMismatch,
            updatedAt: Date.now(),
          })
          // Defer outbox re-delivery briefly so immediate catch-up events sent right after `hello`
          // update Host state (topic.thread, receipts, inflight) before outbox jobs are re-offered.
          this.hub.connect(msg.machine, link, { deferOutbox: true })
          link.deliver({
            type: 'welcome',
            version: TYCHO_VERSION,
            protocolVersion: TYCHO_PROTOCOL_VERSION,
            versionMismatch,
          })
          ready = true
          scheduleOutboxFlush()
          return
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
            if (msg.error) call.reject(new Fault(msg.error))
            else call.resolve(msg.value)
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
            return
          }
          try {
            this.hub.receive(nodeId, packet)
          } catch (err) {
            if (isPermanentPacketError(err)) {
              // Dead-letter permanently non-retryable packets and ack `stored` so the node
              // does not enter an infinite WS 1008 reconnect loop replaying the same poisoned packet.
              this.deadLetter(nodeId, packet, err)
              link.deliver({ type: 'stored', id: packet.id })
              return
            }
            throw err
          }
          link.deliver({ type: 'stored', id: packet.id })
        }
      } catch (err) {
        console.error('[tycho:node-link] closing node connection on protocol/auth violation:', {
          nodeId,
          error: err instanceof Error ? err.message : String(err),
        })
        ws.close(1008)
      }
    })
    ws.on('close', () => {
      clearTimeout(flushTimer)
      this.hub.disconnect(nodeId, link)
    })
    ws.on('error', () => {
      clearTimeout(flushTimer)
      ws.terminate()
    })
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
  }

  closeAll(): void {
    this.hub.live.clear()
    for (const ws of this.sockets.clients) {
      ws.terminate()
    }
    this.sockets.close()
  }
}
