import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { Fault, ensure } from '../contracts/errors.ts'
import { sizeLimit, type ToHost, type ToNode } from '../contracts/protocol.ts'
import type { Store } from '../store/store.ts'
import type { AuthManager } from './auth.ts'
import type { Connection, Hub } from './hub.ts'
import { ensureTopicGrant } from './scope.ts'

export class NodeLinkServer {
  readonly sockets = new WebSocketServer({ noServer: true, maxPayload: sizeLimit })
  private readonly grants = new Map<string, string>()
  private readonly auth: AuthManager
  private readonly store: Store
  private readonly hub: Hub

  constructor(auth: AuthManager, store: Store, hub: Hub) {
    this.auth = auth
    this.store = store
    this.hub = hub
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const nodeId = this.auth.identifyNode(req)
    if (!nodeId || req.url !== '/link' || req.headers.origin) {
      socket.destroy()
      return
    }
    this.sockets.handleUpgrade(req, socket, head, (ws) => this.attach(nodeId, ws))
  }

  attach(nodeId: string, ws: WebSocket): void {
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
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as ToHost
        if (msg.type === 'hello' && !ready) {
          ensure(
            msg.machine.id === nodeId &&
              Array.isArray(msg.machine.drivers) &&
              Array.isArray(msg.machine.folders),
            '机器登记已变化',
          )
          this.hub.connect(msg.machine, link)
          ready = true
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
          this.hub.receive(nodeId, msg.packet)
          link.deliver({ type: 'stored', id: msg.packet.id })
        }
      } catch {
        ws.close(1008)
      }
    })
    ws.on('close', () => this.hub.disconnect(nodeId, link))
    ws.on('error', () => ws.terminate())
  }

  pingAll(): void {
    for (const ws of this.sockets.clients) {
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
