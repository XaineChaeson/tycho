import { existsSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { WebSocket } from 'ws'
import type { Driver, FileRef, Machine } from '../contracts/api.ts'
import { ensure, uid } from '../contracts/errors.ts'
import type { Native, NativeEvent, Open } from '../contracts/native.ts'
import { MAX_UPLOAD, sizeLimit, type Job, type Packet, type ToHost, type ToNode } from '../contracts/protocol.ts'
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
  url: string
  secret: string
}

type Session = {
  native?: Native
  abort: AbortController
  busy: boolean
  queue: boolean
  starting: boolean
  dead: boolean
  owned: Set<string>
}

const MCP_CLIENT_PATH = join(import.meta.dirname, '..', 'modules', 'mcp-client.ts')

export class AgentNode {
  config: NodeConfig
  store: NodeStore
  sessions = new Map<string, Session>()
  ws?: WebSocket
  inspector = new Inspector(() => this.send({ type: 'profile', machine: this.descriptor() }))
  grants = new Map<string, string>()
  maxSeenJobs = 5000
  stopped = false
  reconnect?: NodeJS.Timeout

  constructor(config: NodeConfig) {
    this.config = config
    this.store = openNodeStore(join(config.data, 'node.db'))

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
      drivers: drivers.map(({ id, label, adapter, usage, account, identity, login, version, gateway }) => ({
        id,
        label,
        adapter,
        usage,
        account,
        identity,
        login,
        version,
        gateway,
      })),
    }
  }

  send(packet: ToHost): void {
    const ws = this.ws
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(packet))
    }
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

  private evictDeadNative(session: Session): void {
    if (!session.dead || session.starting || !session.native) return
    const dead = session.native
    session.native = undefined
    session.dead = false
    session.abort = new AbortController()
    void dead.close().catch(() => {})
  }

  start(): this {
    const url = new URL('/link', this.config.url)
    ensure(
      url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)),
      '远程节点需要 HTTPS',
    )
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

    const ws = (this.ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.config.secret}` },
      maxPayload: sizeLimit,
    }))

    ws.on('open', () => {
      this.send({ type: 'hello', machine: this.descriptor() })
      for (const packet of this.store.listOutEvents()) {
        this.send({ type: 'event', packet })
      }
      // The Host still owns any unstarted job. Wait for a fresh offer.
    })

    ws.on('message', (raw) => {
      if (this.stopped) return
      try {
        const msg = JSON.parse(raw.toString()) as ToNode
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
          if (msg.grant) this.grants.set(msg.job.topic.id, msg.grant)
          else this.grants.delete(msg.job.topic.id)
          this.accept(msg.job)
        }
      } catch {
        ws.close(1008)
      }
    })

    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      if (this.stopped || ws !== this.ws) return
      this.store.write(() => {
        for (const job of this.store.listActiveWork()) {
          if (job.phase === 'ready') {
            this.store.removeActiveWork(job.id)
            this.store.removeSeenJob(job.id)
          }
        }
      })
      this.reconnect = setTimeout(() => this.start(), 1000)
    })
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
    if (job.command.op === 'respond' || job.command.op === 'cancel') {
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
    const native = this.sessions.get(topic.id)?.native
    try {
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
        // Report validation/delivery error back to Host without crashing or evicting the healthy native session.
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
      isError && (event.state === 'fatal' || Boolean((event.detail as { fatal?: boolean; closed?: boolean } | undefined)?.fatal) || Boolean((event.detail as { closed?: boolean } | undefined)?.closed) || !event.id)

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
    if (event.type === 'start') session.busy = true
    if (event.type === 'end' || (event.type === 'status' && event.state === 'idle')) {
      session.busy = false
      if (event.id) session.owned.delete(event.id)
    }
    if (isError) {
      if (event.id) session.owned.delete(event.id)
      if (isFatalError) session.owned.clear()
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
    if (this.stopped || this.ws?.readyState !== WebSocket.OPEN) return
    let session = this.sessions.get(topicId)
    if (session?.starting) return
    const job = this.store.listActiveWork(topicId).find((item) => item.phase === 'ready')
    if (!job) return
    const { command, topic } = job
    if (command.op === 'cancel' || command.op === 'respond') {
      await this.control(job)
      return
    }
    if (session?.busy && !session.queue) return
    if (!session) {
      session = {
        starting: false,
        busy: false,
        queue: false,
        dead: false,
        abort: new AbortController(),
        owned: new Set(),
      }
      this.sessions.set(topicId, session)
    }
    session.starting = true
    const activeSession = session
    const link = this.ws
    const emit = (event: NativeEvent) => {
      if (this.sessions.get(topicId) === activeSession) {
        this.event(topicId, event)
      }
    }
    let attempted = false
    try {
      const driver = this.config.drivers.find((item) => item.id === topic.driver)
      ensure(driver && this.config.folders.includes(topic.cwd), '目标机器上的工具或目录已改变')
      if (activeSession.dead && activeSession.native) {
        const dead = activeSession.native
        activeSession.native = undefined
        activeSession.dead = false
        activeSession.abort = new AbortController()
        await dead.close().catch(() => {})
      }
      if (!activeSession.native) {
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
        activeSession.native = await driver.open(
          {
            mcp,
            command: driver.command,
            args: driver.args,
            env: driver.env,
            cwd: topic.cwd,
            thread: this.store.getTopicThread(topicId) ?? topic.thread,
            settings: topic.settings,
            signal: activeSession.abort.signal,
          },
          emit,
        )
      }
      if (command.op === 'observe') {
        if (this.stopped || this.ws !== link || this.ws.readyState !== WebSocket.OPEN) return
        this.store.removeActiveWork(job.id)
        this.send({ type: 'accepted', id: job.id })
        return
      }
      if (activeSession.busy && !activeSession.queue) return
      const input = command.input
      if (activeSession.native.prepare && !(await activeSession.native.prepare(input))) return
      const files = input.files ? await Promise.all(input.files.map((f) => this.file(topicId, f))) : undefined
      if (this.stopped || this.ws !== link || this.ws.readyState !== WebSocket.OPEN) return
      this.store.putActiveWork({ ...job, phase: 'started' })
      this.send({ type: 'accepted', id: job.id })
      attempted = true
      activeSession.busy = true
      activeSession.owned.add(input.id)
      await activeSession.native.send({ ...input, files })
      // Keep the started marker through the final native receipt, even after enqueue.
    } catch (err) {
      if (!this.stopped && (attempted || (this.ws === link && link.readyState === WebSocket.OPEN))) {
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
        if (command.op === 'send') activeSession.owned.delete(command.input.id)
        if (activeSession.owned.size === 0) activeSession.busy = false
      }
    } finally {
      activeSession.starting = false
      if (activeSession.dead) {
        this.evictDeadNative(activeSession)
      }
      if (!this.stopped && (!activeSession.busy || activeSession.queue)) {
        queueMicrotask(() => void this.pump(topicId))
      }
    }
  }

  async close(): Promise<void> {
    this.stopped = true
    clearTimeout(this.reconnect)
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
