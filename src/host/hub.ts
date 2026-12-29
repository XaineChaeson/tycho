import { lstatSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Entry, Machine, NativeCommand, NativeEvent, Project, SendRequest, State, Topic, TopicMutation } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { ResolvedManagedAuth } from '../contracts/native.ts'
import type { Command, EncryptedWireAuth, InspectOp, Job, Packet, ToNode } from '../contracts/protocol.ts'
import type {
  ChangeEvent,
  MachineRemoveCascadeResult,
  MachineRemoveImpact,
  ProjectDeleteImpact,
  Store,
} from '../store/store.ts'
import { inside } from '../util/path.ts'
import {
  buildHubState,
  buildProjectMutation,
  canonicalDigest,
  canonicalJson,
  clearTopicInflight,
  DRIVER_COMMANDS_NS,
  DRIVER_CONTROLS_NS,
  driverCommandKey,
  hasAuthoritativeCatalog,
  hasConfirmedSessionTurbo,
  isAuthoritativeCommands,
  isTurboSend,
  matchLegacyTurn,
  mergeDriverCommands,
  mergeDriverControlCatalogs,
  mutateTopic,
  normalizeCommandInvocation,
  normalizeSettings,
  normalizeSkillRefs,
  overlayDriverControls,
  recordDriverEventCatalog,
  resolveSendSettings,
  sanitizeNativeCommands,
  sanitizeTopicSettings,
  stripControlSessionState,
} from './commands.ts'
import { encryptPacketAuth, resolveHostDataDir, resolveTopicManagedAuth } from './node-link.ts'
import { revokeProjectScopes } from './scope.ts'

function safeUnlinkInside(allowedRoot: string, rawPath: string): boolean {
  const root = resolve(allowedRoot)
  const target = resolve(root, rawPath)
  if (target === root || !inside(root, target)) return false
  try {
    if (lstatSync(target).isDirectory()) return false
    rmSync(target, { force: true })
    return true
  } catch {
    return false
  }
}

function unlinkDeletedArtifacts(
  dataDir: string | undefined,
  files: { files?: string[]; imSecrets: string[]; captures: string[]; checkpoints: string[] },
): number {
  if (!dataDir) return 0
  let count = 0
  for (const [sub, paths] of [
    ['files', files.files ?? []],
    ['im-secrets', files.imSecrets],
    ['captures', files.captures],
  ] as const) {
    const root = resolve(dataDir, sub)
    for (const p of paths) if (safeUnlinkInside(root, p)) count++
  }
  const checkpointsRoot = resolve(dataDir, 'checkpoints')
  for (const p of files.checkpoints) {
    if (!safeUnlinkInside(checkpointsRoot, p)) continue
    count++
    const parentDir = dirname(resolve(checkpointsRoot, p))
    if (parentDir !== checkpointsRoot && inside(checkpointsRoot, parentDir)) {
      try {
        rmdirSync(parentDir)
      } catch {
        // ignore non-empty
      }
    }
  }
  return count
}

export {
  canonicalDigest,
  canonicalJson,
  driverCommandKey,
  hasAuthoritativeCatalog,
  isAuthoritativeCommands,
  mergeDriverCommands,
  mergeDriverControlCatalogs,
  overlayDriverControls,
  sanitizeNativeCommands,
  stripControlSessionState,
}

export type Change = ChangeEvent
export type MaintenanceState = 'running' | 'draining' | 'paused'

export type Connection = {
  deliver: (packet: ToNode) => void
  close: () => void
  wirePubKey?: string
  wireKey?: Buffer
}

type ProbeCall = {
  node: string
  resolve: (value: any) => void
  reject: (err: Error) => void
}

export class Hub {
  store: Store
  dataDir?: string
  maintenanceState: MaintenanceState = 'running'
  activeWrites = 0
  live = new Map<string, Connection>()
  observed = new Map<string, Set<string>>()
  probe = new Map<string, ProbeCall>()
  listeners = new Set<(change: Change) => void>()
  onTopicsDeleted?: (topicIds: string[]) => void
  onNodeRemoved?: (nodeId: string, evictedGrantTopics: string[]) => void
  private answering = new Set<string>()

  constructor(store: Store, opts?: { dataDir?: string }) {
    this.store = store
    this.dataDir = resolveHostDataDir(store, opts?.dataDir)
  }

  get paused(): boolean {
    return this.maintenanceState !== 'running'
  }

  set paused(value: boolean) {
    this.maintenanceState = value ? 'paused' : 'running'
  }

  get seq(): number {
    return this.store.maxEventSeq()
  }

  async query(
    node: string,
    op: InspectOp,
    arg: string,
    opts?: { managedAuth?: ResolvedManagedAuth },
  ): Promise<any> {
    ensure(!this.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
    const connection = this.live.get(node)
    ensure(connection, '目标机器离线', 409, 'NODE_OFFLINE')
    const id = uid()
    const auth = opts?.managedAuth
      ? encryptPacketAuth(connection.wireKey, node, id, opts.managedAuth)
      : undefined
    const { promise, resolve, reject } = Promise.withResolvers<any>()
    this.probe.set(id, { node, resolve, reject })
    const timeoutMs =
      op === 'prepare' || op === 'capture' || op === 'side_question'
        ? 120_000
        : op === 'operation'
          ? 45_000
          : op === 'reprobe_drivers' || op === 'probe_controls' || op === 'probe_commands' || op === 'driver_update_run'
            ? 30_000
            : 15_000
    const timer = setTimeout(
      () => reject(new Fault('机器未响应，操作状态未知', 504, 'NODE_TIMEOUT')),
      timeoutMs,
    )
    try {
      connection.deliver({ type: 'inspect', op, arg, id, ...(auth ? { auth } : {}) })
      return await promise
    } finally {
      clearTimeout(timer)
      this.probe.delete(id)
    }
  }

  state(): State {
    return buildHubState(this.store, this.live, this.seq)
  }

  async driverCommands(params: {
    node: string
    driver: string
    cwd?: string
    forceReload?: boolean
  }): Promise<{ commands: NativeCommand[]; cached: boolean }> {
    const nodeId = required(params.node, '机器')
    const driverId = required(params.driver, '工具')
    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : undefined
    const forceReload = Boolean(params.forceReload)
    const machine = this.store.needMachine(nodeId)
    const driverObj = machine.drivers.find((d) => d.id === driverId)
    ensure(driverObj, '机器没有该工具', 404)

    const exactKey = driverCommandKey(nodeId, driverId, cwd)
    const driverKey = driverCommandKey(nodeId, driverId)
    const exactCached = cwd
      ? sanitizeNativeCommands(this.store.getMeta<NativeCommand[]>(DRIVER_COMMANDS_NS, exactKey))
      : []
    const driverCached = sanitizeNativeCommands(this.store.getMeta<NativeCommand[]>(DRIVER_COMMANDS_NS, driverKey))
    const fallbackCached = exactCached.length
      ? exactCached
      : cwd
        ? driverCached.filter((c) => c.kind === 'command' || c.scope !== 'repo')
        : driverCached.length
          ? driverCached
          : sanitizeNativeCommands(driverObj.commands)

    if (this.live.has(nodeId) && !this.paused) {
      try {
        const live = await this.query(nodeId, 'probe_commands', JSON.stringify({ driver: driverId, cwd, forceReload }))
        if (Array.isArray(live)) {
          const liveClean = sanitizeNativeCommands(live)
          const mergeBase =
            exactCached.length > 0
              ? exactCached
              : cwd && !isAuthoritativeCommands(liveClean)
                ? driverCached.filter((c) => c.kind === 'command' && c.source !== 'filesystem')
                : driverCached
          const merged = mergeDriverCommands(liveClean, mergeBase, { forceReload })
          if (merged.length > 0 || isAuthoritativeCommands(liveClean)) {
            this.store.putMeta(DRIVER_COMMANDS_NS, exactKey, merged, nodeId)
            const nonRepo = merged.filter((c) => c.scope !== 'repo')
            if (!cwd || (nonRepo.length > 0 && driverCached.length === 0)) {
              this.store.putMeta(DRIVER_COMMANDS_NS, driverKey, nonRepo, nodeId)
            }
          }
          return { commands: merged, cached: false }
        }
      } catch {
        // fallback cleanly to cached commands if node goes offline or probe fails
      }
    }
    return { commands: fallbackCached, cached: true }
  }

  read(after: number, topic?: string): Change[] {
    return this.store.readEvents(after, topic)
  }

  private notify(change: Change): void {
    this.store.after(() => {
      for (const listener of this.listeners) {
        listener(change)
      }
    })
  }

  changed(): void {
    const seq = this.store.insertStateEvent(Date.now())
    this.notify({ type: 'state', seq })
  }

  record(topic: string, event: NativeEvent, source?: string): boolean {
    const time = Date.now()
    const seq = this.store.insertEntryEvent(topic, event, time, source)
    if (seq === null) return false
    const entry: Entry = { ...event, time, seq, topic }
    this.notify({ type: 'entry', entry })
    return true
  }

  project(patch: Partial<Project> & { account?: string | null; managedAccount?: string | null }): Project {
    const { existing, next, pinned, clearScopeManaged } = buildProjectMutation(this.store, patch, this.dataDir)
    if (existing?.mcp && !next.mcp) {
      revokeProjectScopes(this.store, next.id)
    }
    this.store.write(() => {
      this.store.putProject(next)
      if (pinned) this.store.putMeta('project-pinned', next.id, true)
      else if (patch.pinned === false) this.store.removeMeta('project-pinned', next.id)
      if (clearScopeManaged) {
        const scope = this.store.getMeta<Record<string, unknown>>('project-logins', next.id)
        if (scope && 'managedAccountId' in scope) {
          const { managedAccountId: _drop, ...rest } = scope
          this.store.putMeta('project-logins', next.id, { ...rest, updatedAt: Date.now() }, next.id)
        }
      }
    })
    this.changed()
    return next
  }

  allowed(project: Project, node: string, opts: { requireChat?: boolean } = {}): void {
    const requireChat = opts.requireChat ?? true
    const chain = project.parent ? [project, this.store.needProject(project.parent)] : [project]
    for (const current of chain) {
      ensure(!current.archived, '该项目已暂停对话', 409, 'PROJECT_ARCHIVED')
      if (requireChat) {
        ensure(current.chat !== false, '该项目已暂停对话', 409, 'CHAT_PAUSED')
      }
      ensure(
        !current.machines?.length || current.machines.includes(node),
        '当前机器不在项目范围内',
        403,
        'NODE_OUT_OF_SCOPE',
      )
    }
  }

  topic(patch: TopicMutation & { account?: string | null; managedAccount?: string | null }): Topic {
    return mutateTopic(this, patch)
  }

  observe(topicId: string): boolean {
    const topic = this.store.needTopic(topicId)
    const active = this.observed.get(topic.node)
    if (!topic.thread || !active || topic.archived || this.paused) return false
    this.allowed(this.store.needProject(topic.project), topic.node)
    if (!active.has(topicId)) {
      this.command(topic, { op: 'observe' })
    }
    return true
  }

  getProjectDeleteImpact(projectId: string): ProjectDeleteImpact {
    return this.store.getProjectDeleteImpact(projectId)
  }

  getMachineRemoveImpact(nodeId: string): MachineRemoveImpact {
    return this.store.getMachineRemoveImpact(nodeId, { online: this.live.has(nodeId) })
  }

  removeMachine(opts: { id: string; forceUnbind?: boolean }): MachineRemoveCascadeResult {
    return this.store.write(() => {
      const removed = this.store.removeMachineCascade({
        id: opts.id,
        forceUnbind: opts.forceUnbind,
        isOnline: this.live.has(opts.id),
      })
      this.changed()
      this.store.after(() => {
        this.onNodeRemoved?.(removed.id, removed.evictedGrantTopics)
      })
      return removed
    })
  }

  private dispatchDeletedUnobserve(topics: Topic[]): void {
    const ids = topics.map((t) => t.id)
    for (const t of topics) {
      if (t.node) this.observed.get(t.node)?.delete(t.id)
    }
    this.onTopicsDeleted?.(ids)
    for (const t of topics) {
      if (!t.node) continue
      const link = this.live.get(t.node)
      if (!link) continue
      try {
        link.deliver({ type: 'job', job: { id: uid(), topic: t, command: { op: 'unobserve' } } })
      } catch (err) {
        console.error('[tycho:hub] direct unobserve failed for deleted topic:', t.id, err)
      }
    }
  }

  deleteProject(opts: {
    id: string
    confirmName?: string
    includeSubprojects?: boolean
    cascadeIm?: boolean
    dataDir?: string
  }): { ok: true; deletedProjects: number; deletedTopics: number; detachedWikis: number; unlinkedFiles: number } {
    let unlinkedFiles = 0
    const res = this.store.write(() => {
      const deleted = this.store.deleteProjectCascade(opts)
      this.changed()
      this.store.after(() => {
        this.dispatchDeletedUnobserve(deleted.deletedTopicSnapshots)
        unlinkedFiles = unlinkDeletedArtifacts(opts.dataDir, deleted.filesToUnlink)
      })
      return deleted
    })
    return {
      ok: true,
      deletedProjects: res.deletedProjects,
      deletedTopics: res.deletedTopics,
      detachedWikis: res.detachedWikis,
      unlinkedFiles,
    }
  }

  deleteTopic(opts: { id: string; cascadeIm?: boolean; dataDir?: string }): {
    ok: true
    id: string
    unboundWorkItems: number
    disabledRules: number
  } {
    const res = this.store.write(() => {
      const deleted = this.store.deleteTopicCascade(opts)
      this.changed()
      this.store.after(() => {
        this.dispatchDeletedUnobserve([deleted.topicSnapshot])
        unlinkDeletedArtifacts(opts.dataDir, deleted.filesToUnlink)
      })
      return deleted
    })
    return {
      ok: true,
      id: res.topicSnapshot.id,
      unboundWorkItems: res.unboundWorkItems,
      disabledRules: res.disabledRules,
    }
  }

  private deliver(link: Connection, job: Job): void {
    const { topic, command } = job
    if (command.op === 'unobserve') {
      link.deliver({ type: 'job', job })
      return
    }
    const current = this.store.getTopic(topic.id)
    if (!current) {
      this.store.removeOutbox(job.id)
      return
    }
    let auth: EncryptedWireAuth | undefined
    if (command.op === 'send' || command.op === 'observe') {
      try {
        const project = this.store.needProject(current.project)
        this.allowed(project, current.node)
        ensure(
          !current.archived &&
            current.node === topic.node &&
            current.driver === topic.driver &&
            current.cwd === topic.cwd,
          '原投递位置已改变',
        )
        const resolvedAuth = resolveTopicManagedAuth(
          this.store,
          this.dataDir,
          current,
          project,
          command.op === 'send' ? command.input.settings : undefined,
        )
        if (resolvedAuth) {
          auth = encryptPacketAuth(link.wireKey, current.node, job.id, resolvedAuth)
        }
      } catch (err) {
        this.store.write(() => {
          this.store.removeOutbox(job.id)
          if (command.op === 'send') {
            this.receive(topic.node, {
              topic: topic.id,
              id: uid(),
              event: {
                type: 'status',
                state: 'failed',
                id: command.input.id,
                text: err instanceof Error ? err.message : '原投递位置不可用',
              },
            })
          }
        })
        return
      }
      this.observed.get(topic.node)?.add(topic.id)
      if (!topic.thread && current.thread) {
        topic.thread = current.thread
      }
    }
    link.deliver({ type: 'job', job, ...(auth ? { auth } : {}) })
  }

  command(topic: Topic, command: Command, id: string = uid()): string {
    ensure(!this.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
    if (command.op === 'send' && isTurboSend(command.input.settings)) {
      ensure(this.live.has(topic.node), '目标机器离线，禁止将 Turbo 模式消息排入离线队列', 409, 'TURBO_OFFLINE_BLOCKED')
    }
    const job: Job = { id, topic, command }
    this.store.putOutbox(job)
    if (command.op === 'send') {
      this.store.putInflight(command.input.id, topic.id, topic.node)
    }
    this.store.after(() => {
      const link = this.live.get(topic.node)
      if (link) this.deliver(link, job)
    })
    return id
  }

  send(input: SendRequest): { id: string } {
    return this.store.write(() => {
      const id = required(input.id, '请求编号', 160)
      const topic = this.store.needTopic(required(input.topic, '话题'))
      const command = normalizeCommandInvocation(input.command)
      const skills = normalizeSkillRefs(input.skills)
      const text = input.text || (command ? `/${command.name}${command.args ? ` ${command.args}` : ''}` : '')
      ensure(
        typeof text === 'string' && text.length <= 500_000 && (text.trim() || input.files?.length || command),
        '消息正文无效',
      )
      ensure(!input.files || (Array.isArray(input.files) && input.files.length <= 12), '附件数量无效')
      const files = input.files?.map((ref) => {
        const file = this.store.needFile(required(ref.path, '附件'))
        ensure(file.project === topic.project, '附件不属于当前项目')
        return { path: file.path, mime: file.mime, name: file.name }
      })
      const settings = input.settings !== undefined ? normalizeSettings(input.settings) : undefined
      const digestSettings =
        input.confirmTurbo === true && settings && !settings.confirmTurbo
          ? { ...settings, confirmTurbo: 'true' }
          : settings
      const hash =
        command !== undefined || skills !== undefined
          ? canonicalDigest([topic.id, text, files, digestSettings, command ?? null, skills ?? null])
          : canonicalDigest([topic.id, text, files, digestSettings])
      const prior = this.store.getReceipt(id)
      if (prior) {
        ensure(prior.digest === hash, '同一请求编号的内容不一致', 409, 'IDEMPOTENCY_CONFLICT')
        return { id }
      }
      if (input.revision !== undefined) {
        ensure(
          input.revision === (topic.revision ?? 0),
          '其他窗口已更改运行设置，请确认后发送',
          409,
          'REVISION_CONFLICT',
        )
      }
      ensure(topic.node && topic.driver && topic.cwd, '请先选择原会话的机器、工具和工作目录', 409)
      const project = this.store.needProject(topic.project)
      this.allowed(project, topic.node)
      ensure(!topic.archived && !project.archived, '已归档，无法发送')

      const baseEffective = resolveSendSettings(topic.settings, settings)
      const effectiveSettings =
        input.confirmTurbo === true && baseEffective.mode === 'turbo' && !baseEffective.confirmTurbo
          ? { ...baseEffective, confirmTurbo: 'true' }
          : baseEffective
      if (isTurboSend(effectiveSettings, input.confirmTurbo)) {
        ensure(
          this.live.has(topic.node),
          '目标机器离线，禁止将 Turbo 模式消息排入离线队列',
          409,
          'TURBO_OFFLINE_BLOCKED',
        )
      }
      const resolvedAuth = resolveTopicManagedAuth(this.store, this.dataDir, topic, project, effectiveSettings)
      if (resolvedAuth) {
        const liveConn = this.live.get(topic.node)
        if (liveConn) {
          ensure(
            liveConn.wireKey,
            '目标节点不支持端到端加密凭据传输，请升级节点后再使用托管账号',
            409,
            'NODE_AUTH_ENCRYPTION_UNSUPPORTED',
          )
        }
      }

      this.store.putReceipt({ id, digest: hash, topic: topic.id, state: 'pending', at: Date.now() })
      this.record(topic.id, {
        type: 'user',
        text,
        id,
        state: 'pending',
        detail: { files, ...(command ? { command } : {}), ...(skills ? { skills } : {}) },
      })
      topic.settings = sanitizeTopicSettings(topic.settings, {
        preserveExistingTurbo: hasConfirmedSessionTurbo(topic.settings),
      })
      topic.updated = Date.now()
      if (topic.name === '新对话') {
        topic.name = text.trim().slice(0, 42) || files?.[0].name || topic.name
      }
      this.store.putTopic(topic)
      this.command(
        topic,
        {
          op: 'send',
          input: {
            id,
            text,
            files,
            settings: effectiveSettings,
            ...(command ? { command } : {}),
            ...(skills ? { skills } : {}),
          },
        },
        `send:${id}`,
      )
      this.changed()
      return { id }
    })
  }

  /**
   * Two-phase native prompt response:
   * Keep `pending_requests` open until the node validates and delivers the response.
   * If validation fails on the node (e.g. incomplete questionnaire), return 400 and keep `pending_requests` open for retry.
   */
  async answer(topicId: string, requestId: string, choice: string, value?: unknown): Promise<void> {
    const validatedChoice = required(choice, '选项')
    const answerKey = `${topicId}:${requestId}`
    ensure(!this.answering.has(answerKey), '该请求正在提交中', 409, 'ANSWER_IN_PROGRESS')

    const topic = this.store.needTopic(topicId)
    const pending = this.store.getPendingRequest(topicId, requestId)
    ensure(pending, '该请求已处理或过期', 409, 'REQUEST_EXPIRED')
    ensure(!pending.choices?.length || pending.choices.includes(validatedChoice), '请选择原生端提供的选项', 409)
    ensure(this.live.has(topic.node), '节点已离线', 409, 'NODE_OFFLINE')

    const jobId = `respond:${uid()}`
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    this.answering.add(answerKey)
    this.probe.set(jobId, { node: topic.node, resolve, reject })
    const timer = setTimeout(
      () => reject(new Fault('机器未响应，原生确认状态未知', 504, 'NODE_TIMEOUT')),
      30_000,
    )

    try {
      this.store.write(() => {
        this.command(topic, { op: 'respond', request: requestId, choice: validatedChoice, value }, jobId)
      })
      await promise
      this.store.write(() => {
        this.store.removePendingRequest(topicId, requestId)
        this.changed()
      })
    } catch (err) {
      this.store.removeOutbox(jobId)
      throw err
    } finally {
      clearTimeout(timer)
      this.probe.delete(jobId)
      this.answering.delete(answerKey)
    }
  }

  connect(machine: Machine, link: Connection, opts: { deferOutbox?: boolean } = {}): void {
    const id = required(machine.id, '机器')
    const previous = this.live.get(id)
    this.live.set(id, link)
    this.observed.set(id, new Set())
    previous?.close()
    this.store.putMachine(machine)
    for (const driver of machine.drivers ?? []) {
      if (hasAuthoritativeCatalog(driver.controls)) {
        this.store.removeMeta(DRIVER_CONTROLS_NS, `${id}:${driver.id}`)
      }
    }
    this.changed()
    if (!opts.deferOutbox) {
      this.flushOutbox(id, link)
    }
  }

  flushOutbox(nodeId: string, link: Connection): void {
    if (this.live.get(nodeId) !== link) return
    for (const job of this.store.listOutbox(nodeId)) {
      if (this.live.get(nodeId) !== link) return
      if (job.command.op === 'send' && isTurboSend(job.command.input.settings)) {
        const inputId = job.command.input.id
        this.store.write(() => {
          this.store.removeOutbox(job.id)
          this.store.removeInflight(inputId)
          const current = this.store.getTopic(job.topic.id)
          if (current && current.node === nodeId) {
            this.receive(nodeId, {
              topic: job.topic.id,
              id: uid(),
              event: {
                type: 'status',
                state: 'failed',
                id: inputId,
                text: '节点重连后禁止自动重放 Turbo 模式消息，请重新确认后发送',
                detail: { code: 'TURBO_OFFLINE_BLOCKED' },
              },
            })
          } else {
            const receipt = this.store.getReceipt(inputId)
            if (receipt) this.store.putReceipt({ ...receipt, state: 'failed' })
          }
        })
        continue
      }
      this.deliver(link, job)
    }
  }

  disconnect(nodeId: string, link: Connection): void {
    if (this.live.get(nodeId) !== link) return
    this.live.delete(nodeId)
    this.observed.delete(nodeId)
    for (const call of this.probe.values()) {
      if (call.node === nodeId) {
        call.reject(new Fault('机器已断开，操作状态未知', 503))
      }
    }
    this.changed()
  }

  accepted(nodeId: string, jobId: string): void {
    const job = this.store.getOutbox(jobId)
    if (job?.topic.node === nodeId) {
      this.store.removeOutbox(jobId)
    }
  }

  receive(nodeId: string, packet: Packet): void {
    const { topic: topicId, id: packetId, event } = packet
    this.store.write(() => {
      const topic = this.store.needTopic(topicId)
      ensure(topic.node === nodeId, '节点与话题不匹配', 403)

      if (
        event.turn &&
        ['user', 'start', 'progress', 'delta', 'answer', 'end'].includes(event.type) &&
        matchLegacyTurn(this.store, topicId, event)
      ) {
        return
      }

      const dedupeSource = JSON.stringify([topicId, event.key ? 'native' : 'wire', event.key ?? packetId])
      const receipt = event.id ? this.store.getReceipt(event.id) : undefined
      if (event.type === 'user' && receipt && receipt.topic === topicId) return
      if (!this.record(topicId, event, dedupeSource)) return

      recordDriverEventCatalog(this.store, topic, event)

      if ((event.type === 'status' && event.state === 'failed') || (event.type === 'error' && event.state === 'fatal')) {
        this.observed.get(nodeId)?.delete(topicId)
      }

      if (event.thread && topic.thread !== event.thread) {
        topic.thread = required(event.thread, '原生会话编号')
        this.store.putTopic(topic)
        this.changed()
      }

      if (receipt && receipt.topic === topicId && ['ack', 'start', 'status', 'end', 'error'].includes(event.type)) {
        if (
          event.type === 'end' ||
          event.type === 'error' ||
          (event.type === 'status' && ['unconfirmed', 'failed'].includes(event.state ?? ''))
        ) {
          this.store.removeInflight(receipt.id)
        }
        receipt.state =
          event.type === 'error'
            ? event.state === 'failed'
              ? 'failed'
              : 'unconfirmed'
            : (event.state ?? event.type)
        this.store.putReceipt(receipt)
      }

      if (event.type === 'error' && (!event.id || event.state === 'fatal')) {
        clearTopicInflight(this.store, topicId)
      }

      if (event.request) {
        if (event.type === 'request') {
          this.store.putPendingRequest({
            topic: topicId,
            request: event.request,
            turn: event.turn,
            choices: event.options?.map((opt) => opt.id),
          })
        }
        if (event.type === 'resolved') {
          this.store.removePendingRequest(topicId, event.request)
        }
      }

      if (event.type === 'end') {
        for (const pending of this.store.listPendingRequests(topicId)) {
          if (!pending.turn || pending.turn === event.turn) {
            this.store.removePendingRequest(topicId, pending.request)
          }
        }
      }
    })
  }
}
