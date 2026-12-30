import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { WebSocket } from 'ws'
import type { Driver, FileRef, Machine } from '../contracts/api.ts'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import type { ManagedAuthRuntime, NativeEvent, Open } from '../contracts/native.ts'
import { TYCHO_PROTOCOL_VERSION, TYCHO_VERSION, type Job, type Packet, type ToHost, type ToNode } from '../contracts/protocol.ts'
import { isBeforeDispatchError } from '../drivers/acp.ts'
import { scrubSecrets } from '../drivers/stdio.ts'
import { openNodeStore, type NodeStore } from '../store/store.ts'
import { canSelfUpdateRoot, computeCodeBuildId, DEFAULT_APP_ROOT } from '../util/build-id.ts'
import { createIdleReprobeTimer } from './driver-paths.ts'
import { Inspector } from './inspector.ts'
import {
  buildMachineDescriptor, clearTopicThread, createNodeSession, detachNativeSession, downloadNodeFile,
  getTopicBinding, isSessionBusy, NodeLinkClient, NodeWireAuthSession, putTopicBinding, sameFolderPath,
  type ActiveLink, type NodeSession,
} from './link.ts'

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
  saveFolders?: (nextFolders: string[]) => Promise<void>
  url: string
  secret: string
  transport?: 'auto' | 'ws' | 'http'
  maxIdleSessions?: number
  reprobeIntervalMs?: number
  version?: string
  protocolVersion?: number
  appRoot?: string
  buildId?: string
  onSelfUpdateRestart?: () => void | Promise<void>
}

const MCP_CLIENT_PATH = join(import.meta.dirname, '..', 'modules', 'mcp-client.ts')

function runtimeEnv(overrides: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  return overrides ? { ...process.env, ...overrides } : undefined
}

export class AgentNode {
  config: NodeConfig
  appRoot: string
  buildId: string
  canSelfUpdate: boolean
  store: NodeStore
  sessions = new Map<string, NodeSession>()
  hostWelcome?: {
    version: string
    protocolVersion: number
    versionMismatch: boolean
    buildId?: string
    buildMismatch?: boolean
  }
  updatingDrivers = new Set<string>()
  inspector: Inspector
  grants = new Map<string, string>()
  private managedAuth = new Map<string, ManagedAuthRuntime>()
  private wireAuth = new NodeWireAuthSession()
  maxSeenJobs = 5000
  maxIdleSessions: number
  stopped = false
  selfUpdating = false
  private closing?: Promise<void>
  private selfUpdateTimer?: NodeJS.Timeout
  private reprobeTimer?: NodeJS.Timeout
  private transportLink: NodeLinkClient

  constructor(config: NodeConfig) {
    this.config = config
    this.appRoot = resolve(config.appRoot ?? DEFAULT_APP_ROOT)
    this.buildId = config.buildId ?? computeCodeBuildId(this.appRoot).buildId
    this.canSelfUpdate = Boolean(config.onSelfUpdateRestart && canSelfUpdateRoot(this.appRoot))
    this.maxIdleSessions = config.maxIdleSessions ?? 4
    this.store = openNodeStore(join(config.data, 'node.db'))
    this.transportLink = new NodeLinkClient(
      () => this.config,
      {
        isStopped: () => this.stopped,
        onOpen: (link) => this.sendHelloAndCatchup(link),
        onMessage: (raw, link) => this.handleHostMessage(raw, link),
        onDisconnected: () => this.clearReadyWorkOnDisconnect(),
      },
    )
    this.inspector = new Inspector(() => this.send({ type: 'profile', machine: this.descriptor() }), {
      appRoot: this.appRoot,
      isNodeBusy: () => this.isAnyWorkBusy(),
      canSelfUpdate: () => this.canSelfUpdate,
      onSelfUpdateStart: () => {
        this.selfUpdating = true
      },
      onSelfUpdateEnd: (restarting) => {
        this.selfUpdating = restarting && Boolean(this.config.onSelfUpdateRestart)
      },
      isDriverBusy: (driverId) => this.isDriverBusy(driverId),
      isFolderBusy: (folderPath) => this.isFolderBusy(folderPath),
      onFolderRemoved: (folderPath) => {
        this.store.stmt('DELETE FROM prepared_folders WHERE path = ?').run(folderPath)
      },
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

  get ws(): WebSocket | undefined { return this.transportLink.ws }
  get link(): ActiveLink | undefined { return this.transportLink.link }
  get activeTransport(): 'ws' | 'http' | undefined { return this.transportLink.activeTransport }
  get reconnect(): NodeJS.Timeout | undefined { return this.transportLink.reconnect }
  descriptor(): Machine { return buildMachineDescriptor(this.config) }
  send(packet: ToHost): void { this.transportLink.send(packet) }

  private pruneSeenJobs(): void {
    this.store
      .stmt(
        `DELETE FROM seen_jobs WHERE rowid IN (
           SELECT rowid FROM seen_jobs ORDER BY rowid DESC LIMIT -1 OFFSET ?
         )`,
      )
      .run(this.maxSeenJobs)
  }

  private removeSendWork(topicId: string, predicate: (work: ReturnType<NodeStore['listActiveWork']>[number]) => boolean): void {
    for (const work of this.store.listActiveWork(topicId)) {
      if (work.command.op === 'send' && predicate(work)) {
        this.store.removeActiveWork(work.id)
      }
    }
  }

  private removeWorkForInput(topicId: string, inputId: string): void {
    this.removeSendWork(topicId, (w) => w.command.op === 'send' && w.command.input.id === inputId)
  }

  private removeStartedSendWork(topicId: string): void {
    this.removeSendWork(topicId, (w) => w.phase === 'started')
  }

  private isSessionIdle(topicId: string, session: NodeSession): boolean {
    return Boolean(session.native) && !isSessionBusy(session, this.store.listActiveWork(topicId).length)
  }

  private closeSession(topicId: string, session: NodeSession): Promise<void> {
    if (this.sessions.get(topicId) === session) this.sessions.delete(topicId)
    return detachNativeSession(session, false)
  }

  private resetNativeHandle(session: NodeSession): Promise<void> {
    return detachNativeSession(session, true)
  }

  private evictDeadNative(session: NodeSession): void {
    if (!session.dead || session.starting || !session.native) return
    void this.resetNativeHandle(session)
  }

  isAnyWorkBusy(): boolean {
    if (this.updatingDrivers.size > 0 || this.store.listActiveWork().length > 0) return true
    for (const [topicId, session] of this.sessions) {
      if (isSessionBusy(session, this.store.listActiveWork(topicId).length)) return true
    }
    return false
  }

  isDriverBusy(driverId: string): boolean {
    if (this.updatingDrivers.has(driverId)) return true
    for (const [topicId, session] of this.sessions) {
      if (session.driver === driverId && isSessionBusy(session, this.store.listActiveWork(topicId).length)) {
        return true
      }
    }
    return this.store
      .listActiveWork()
      .some((work) => work.topic.driver === driverId && (work.phase === 'started' || work.command.op === 'send'))
  }

  isFolderBusy(folderPath: string): boolean {
    for (const [topicId, session] of this.sessions) {
      if (sameFolderPath(session.cwd, folderPath) && isSessionBusy(session, this.store.listActiveWork(topicId).length)) {
        return true
      }
    }
    return this.store
      .listActiveWork()
      .some((work) => sameFolderPath(work.topic.cwd, folderPath) && (work.phase === 'started' || work.command.op === 'send'))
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
    const idle: Array<[string, NodeSession]> = []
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

  private sendHelloAndCatchup(link: ActiveLink): void {
    const pubKey = this.wireAuth.reset()
    link.send({
      type: 'hello',
      machine: this.descriptor(),
      version: this.config.version ?? TYCHO_VERSION,
      protocolVersion: this.config.protocolVersion ?? TYCHO_PROTOCOL_VERSION,
      buildId: this.buildId,
      canSelfUpdate: this.canSelfUpdate,
      pubKey,
    })
    for (const packet of this.store.listOutEvents()) {
      link.send({ type: 'event', packet })
    }
  }

  private clearReadyWorkOnDisconnect(): void {
    this.wireAuth.clear()
    this.managedAuth.clear()
    this.store.write(() => {
      for (const job of this.store.listActiveWork()) {
        if (job.phase === 'ready') {
          this.store.removeActiveWork(job.id)
          this.store.removeSeenJob(job.id)
        }
      }
    })
  }

  private handleHostMessage(raw: string, link: ActiveLink): void {
    if (this.stopped || link !== this.link) return
    try {
      const msg = JSON.parse(raw) as ToNode
      if (msg.type === 'welcome') {
        this.transportLink.resetBackoff()
        this.wireAuth.complete(msg.pubKey, this.config.id)
        this.hostWelcome = {
          version: msg.version,
          protocolVersion: msg.protocolVersion,
          versionMismatch: msg.versionMismatch,
          ...(msg.buildId ? { buildId: msg.buildId } : {}),
          ...(msg.buildMismatch !== undefined ? { buildMismatch: msg.buildMismatch } : {}),
        }
        return
      }
      if (msg.type === 'stored') {
        this.store.removeOutEvent(msg.id)
      }
      if (msg.type === 'inspect') {
        let inspectAuth: ManagedAuthRuntime | undefined
        if (msg.auth) {
          try {
            inspectAuth = this.wireAuth.decrypt(msg.auth, this.config.id, msg.id)
          } catch (error) {
            this.send({
              id: msg.id,
              type: 'result',
              error: error instanceof Error ? error.message : '加密凭据解密失败',
            })
            return
          }
        }
        void this.inspector.run(this.config, msg.op, msg.arg, inspectAuth).then(
          (value) => {
            if (msg.op === 'prepare' && !this.stopped && value && 'path' in value) {
              this.store.putPreparedFolder(String(value.path), JSON.parse(msg.arg).cwd)
            }
            this.send({ id: msg.id, type: 'result', value })
            if (
              msg.op === 'self_update' &&
              value?.ok === true &&
              value?.restarting &&
              this.config.onSelfUpdateRestart
            ) {
              const restart = this.config.onSelfUpdateRestart
              clearTimeout(this.selfUpdateTimer)
              this.selfUpdateTimer = setTimeout(() => {
                this.selfUpdateTimer = undefined
                void restart()
              }, 350)
            }
          },
          (error) => {
            const scrubbed = scrubSecrets(error instanceof Error ? error.message : '操作失败', inspectAuth ? [inspectAuth.secret] : undefined)
            const fault = error instanceof Fault ? { status: error.status, ...(error.code ? { code: error.code } : {}) } : {}
            this.send({ id: msg.id, type: 'result', error: scrubbed, ...fault })
          },
        )
      }
      if (msg.type === 'job') {
        if (msg.job.command.op !== 'unobserve') {
          const topicId = msg.job.topic.id
          const prevGrant = this.grants.get(topicId)
          if (msg.grant) this.grants.set(topicId, msg.grant)
          else this.grants.delete(topicId)

          const prevAuthFp = this.managedAuth.get(topicId)?.fingerprint
          if (msg.auth) {
            const decrypted = this.wireAuth.decrypt(msg.auth, this.config.id, msg.job.id)
            this.managedAuth.set(topicId, decrypted)
          } else if (msg.job.command.op === 'send' || msg.job.command.op === 'observe') {
            this.managedAuth.delete(topicId)
          }
          const nextAuthFp = this.managedAuth.get(topicId)?.fingerprint

          const existing = this.sessions.get(topicId)
          if (existing?.native) {
            if (prevGrant !== msg.grant) existing.mcpRefreshNeeded = true
            if (prevAuthFp !== nextAuthFp || existing.authFingerprint !== nextAuthFp) {
              existing.authRefreshNeeded = true
            }
            if ((existing.mcpRefreshNeeded || existing.authRefreshNeeded) && this.isSessionIdle(topicId, existing)) {
              void this.resetNativeHandle(existing)
            }
          }
        }
        this.accept(msg.job)
      }
    } catch {
      link.close()
    }
  }

  start(): this {
    this.transportLink.start()
    clearInterval(this.reprobeTimer)
    this.reprobeTimer = createIdleReprobeTimer(
      this.config.reprobeIntervalMs,
      () => !this.stopped && !this.selfUpdating && Boolean(this.link?.open) && !this.isAnyWorkBusy(),
      () => this.inspector.reprobeDrivers(this.config, '', { quietIfUnchanged: true }),
    )
    return this
  }

  accept(job: Job): void {
    const { id, topic } = job
    ensure(topic.node === this.config.id, '机器不一致')
    if (this.selfUpdating && (job.command.op === 'send' || job.command.op === 'observe')) {
      if (job.command.op === 'send' && !this.store.hasSeenJob(id)) {
        this.store.write(() => {
          this.store.putSeenJob(id, Date.now())
          this.pruneSeenJobs()
        })
        this.event(topic.id, {
          type: 'status',
          id: job.command.input.id,
          state: 'failed',
          text: '节点正在更新重启，请稍后重新发送',
          detail: { code: 'NODE_BUSY' },
        })
      }
      this.send({ type: 'accepted', id })
      return
    }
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
        this.managedAuth.delete(topic.id)
        const storedBinding = getTopicBinding(this.store, topic.id)
        const cachedThread = this.store.getTopicThread(topic.id)
        const matchesBinding =
          (!storedBinding || (storedBinding.driver === topic.driver && storedBinding.cwd === topic.cwd)) &&
          (!topic.thread || !cachedThread || cachedThread === topic.thread)
        if (matchesBinding) clearTopicThread(this.store, topic.id)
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
          this.managedAuth.delete(topicId)
          void this.closeSession(topicId, session)
          return
        }
        if (session.mcpRefreshNeeded || session.authRefreshNeeded) {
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
    return downloadNodeFile(this.config, topicId, file)
  }

  async pump(topicId: string): Promise<void> {
    if (this.stopped || this.selfUpdating || !this.link?.open) return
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
      session = createNodeSession()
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

      const storedBinding = getTopicBinding(this.store, topicId)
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
        clearTopicThread(this.store, topicId)
        activeSession.thread = undefined
      }

      const activeAuth = this.managedAuth.get(topicId)
      const nextAuthFp = activeAuth?.fingerprint
      if (activeSession.dead && activeSession.native) {
        await this.resetNativeHandle(activeSession)
      } else if (
        (activeSession.mcpRefreshNeeded || activeSession.authRefreshNeeded || activeSession.authFingerprint !== nextAuthFp) &&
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
        putTopicBinding(this.store, topicId, topic.driver, topic.cwd)
        activeSession.driver = topic.driver
        activeSession.cwd = topic.cwd
        activeSession.thread = effectiveThread
        activeSession.authFingerprint = nextAuthFp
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
            ...(activeAuth ? { auth: activeAuth, redactSecrets: [activeAuth.secret] } : {}),
            signal: activeSession.abort.signal,
          },
          handleEmit,
        )
        activeSession.mcpRefreshNeeded = false
        activeSession.authRefreshNeeded = false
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
      const outboundText = !job.residentContext
        ? input.text
        : !input.text ? job.residentContext
          : /^\s*\//.test(input.text) ? `${input.text}\n\n${job.residentContext}` : `${job.residentContext}\n\n${input.text}`
      await activeSession.native.send({ ...input, text: outboundText, files })
    } catch (err) {
      if (!this.stopped && (attempted || (this.link === link && link.open))) {
        const beforeDispatch = isBeforeDispatchError(err)
        const state = !attempted || beforeDispatch ? 'failed' : 'unconfirmed'
        const activeAuth = this.managedAuth.get(topicId)
        const safeText = scrubSecrets(err instanceof Error ? err.message : String(err), activeAuth ? [activeAuth.secret] : undefined)
        this.store.write(() => {
          this.store.removeActiveWork(job.id)
          emit({
            type: 'status',
            id: command.op === 'send' ? command.input.id : undefined,
            state,
            text: safeText,
          })
        })
        this.send({ type: 'accepted', id: job.id })
        if (command.op === 'send') {
          activeSession.owned.delete(command.input.id)
          activeSession.queued.delete(command.input.id)
        }
        if (activeSession.owned.size === 0) activeSession.busy = false
        if (state === 'failed' && activeSession.native && activeSession.owned.size === 0) {
          activeSession.dead = true
        }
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

  close(): Promise<void> {
    return (this.closing ??= this.doClose())
  }

  private async doClose(): Promise<void> {
    this.stopped = true
    clearTimeout(this.selfUpdateTimer)
    clearInterval(this.reprobeTimer)
    this.selfUpdateTimer = this.reprobeTimer = undefined
    this.wireAuth.clear()
    this.managedAuth.clear()
    await this.transportLink.close()
    await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        session.abort.abort()
        await session.native?.close()
      }),
    )
    this.store.close()
  }
}
