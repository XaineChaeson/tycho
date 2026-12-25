import { createHash } from 'node:crypto'
import type { Entry, FileRef, Machine, NativeEvent, Project, State, Topic } from '../contracts/api.ts'
import type { Command, InspectOp, Job, Packet, ToNode } from '../contracts/protocol.ts'
import { Fault, ensure, options, required, uid } from '../contracts/errors.ts'
import type { ChangeEvent, Store } from '../store/store.ts'
import { revokeProjectScopes } from './scope.ts'

export type Change = ChangeEvent

export type Connection = {
  deliver: (packet: ToNode) => void
  close: () => void
}

type ProbeCall = {
  node: string
  resolve: (value: any) => void
  reject: (err: Error) => void
}

function digestPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export class Hub {
  store: Store
  paused = false
  activeWrites = 0
  live = new Map<string, Connection>()
  observed = new Map<string, Set<string>>()
  probe = new Map<string, ProbeCall>()
  listeners = new Set<(change: Change) => void>()

  constructor(store: Store) {
    this.store = store
  }

  get seq(): number {
    return this.store.maxEventSeq()
  }

  async query(node: string, op: InspectOp, arg: string): Promise<any> {
    ensure(!this.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
    const connection = this.live.get(node)
    ensure(connection, '目标机器离线', 409, 'NODE_OFFLINE')
    const id = uid()
    const { promise, resolve, reject } = Promise.withResolvers<any>()
    this.probe.set(id, { node, resolve, reject })
    const timeoutMs = op === 'prepare' || op === 'capture' ? 120_000 : op === 'operation' ? 45_000 : 15_000
    const timer = setTimeout(
      () => reject(new Fault('机器未响应，操作状态未知', 504, 'NODE_TIMEOUT')),
      timeoutMs,
    )
    try {
      connection.deliver({ type: 'inspect', op, arg, id })
      return await promise
    } finally {
      clearTimeout(timer)
      this.probe.delete(id)
    }
  }

  state(): State {
    return {
      projects: this.store.listProjects(),
      topics: this.store.listTopics(),
      nodes: this.store.listMachines().map((machine) => ({
        ...machine,
        online: this.live.has(machine.id),
      })),
      seq: this.seq,
    }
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

  project(patch: Partial<Project>): Project {
    const existing = patch.id ? this.store.needProject(required(patch.id)) : undefined
    const parent = existing?.parent ?? (existing ? undefined : patch.parent)
    if (parent) {
      ensure(!this.store.needProject(required(parent)).parent, '子项目只能属于主项目')
    }
    const next: Project = {
      id: existing?.id ?? uid(),
      parent,
      name: required(patch.name ?? existing?.name, '项目名', 120).trim(),
    }
    for (const key of ['icon', 'group', 'note', 'node', 'driver', 'cwd'] as const) {
      const value = patch[key] ?? existing?.[key]
      if (value) {
        next[key] = required(value, key, key === 'note' ? 50_000 : 2048)
      }
    }
    if (patch.settings || existing?.settings) {
      next.settings = options(patch.settings ?? existing?.settings)
    }
    next.mcp = patch.mcp === undefined ? existing?.mcp : patch.mcp === true
    next.chat = patch.chat === undefined ? existing?.chat : patch.chat !== false
    if (patch.machines) {
      ensure(
        Array.isArray(patch.machines) &&
          patch.machines.every((id) => typeof id === 'string' && this.store.getMachine(id)),
        '机器无效',
      )
      next.machines = [...new Set(patch.machines)]
    } else {
      next.machines = existing?.machines
    }
    if (patch.contacts) {
      ensure(
        Array.isArray(patch.contacts) &&
          patch.contacts.every((id) => typeof id === 'string' && this.store.getProject(id)),
        '协作项目无效',
      )
      next.contacts = [...new Set(patch.contacts)]
    } else {
      next.contacts = existing?.contacts
    }
    next.order = Number.isFinite(patch.order) ? patch.order : existing?.order
    next.archived = patch.archived === undefined ? existing?.archived : Boolean(patch.archived)
    if (existing?.mcp && !next.mcp) {
      revokeProjectScopes(this.store, next.id)
    }
    this.store.putProject(next)
    this.changed()
    return next
  }

  allowed(project: Project, node: string): void {
    const chain = project.parent ? [project, this.store.needProject(project.parent)] : [project]
    for (const current of chain) {
      ensure(!current.archived && current.chat !== false, '该项目已暂停对话', 409, 'CHAT_PAUSED')
      ensure(
        !current.machines?.length || current.machines.includes(node),
        '当前机器不在项目范围内',
        403,
        'NODE_OUT_OF_SCOPE',
      )
    }
  }

  topic(patch: Partial<Topic>): Topic {
    if (patch.id) {
      const existing = this.store.needTopic(required(patch.id))
      if (patch.name) existing.name = required(patch.name, '话题', 300)
      if (patch.revision !== undefined) {
        ensure(patch.revision === (existing.revision ?? 0), '运行设置已变化，请刷新后核对', 409, 'REVISION_CONFLICT')
      }
      if (patch.settings) existing.settings = options(patch.settings)
      if (patch.settings || patch.archived !== undefined) {
        existing.revision = (existing.revision ?? 0) + 1
      }
      if (patch.archived !== undefined) existing.archived = Boolean(patch.archived)
      this.store.putTopic(existing)
      this.changed()
      return existing
    }

    const project = this.store.needProject(required(patch.project, '项目'))
    ensure(!project.archived, '项目已归档')
    const machine = this.store.needMachine(required(patch.node ?? project.node, '机器'))
    this.allowed(project, machine.id)
    const cwd = required(patch.cwd ?? project.cwd, '目录', 4000)
    const driver = required(patch.driver ?? project.driver, '工具')
    ensure(machine.folders.includes(cwd), '请选择已登记的目录')
    ensure(machine.drivers.some((d) => d.id === driver), '机器没有该工具')

    const created: Topic = {
      id: uid(),
      project: project.id,
      node: machine.id,
      cwd,
      driver,
      name: required(patch.name || '新对话', '话题', 300),
      settings: options(patch.settings ?? project.settings),
      updated: Date.now(),
    }

    if (patch.from) {
      const previous = this.store.needTopic(required(patch.from))
      ensure(previous.project === project.id, '不能跨项目关联会话', 403)
      created.from = previous.id
    }

    if (patch.thread) {
      created.thread = required(patch.thread, '原生会话')
      const bound = this.store.findTopicByThread(created.node, created.driver, created.thread)
      if (bound) {
        ensure(bound.project === created.project && bound.cwd === created.cwd, '原线程已绑定到另一位置', 409)
        if (!bound.archived) this.observe(bound.id)
        return bound
      }
    }

    this.store.putTopic(created)
    if (created.from) {
      const previous = this.store.needTopic(created.from)
      this.record(created.id, {
        type: 'status',
        state: 'linked',
        text: `已关联「${previous.name}」。原线程仍保留，可从工作记录查看。`,
      })
    }
    if (created.thread) this.observe(created.id)
    this.changed()
    return created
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

  private deliver(link: Connection, job: Job): void {
    const { topic, command } = job
    const current = this.store.needTopic(topic.id)
    if (command.op === 'send' || command.op === 'observe') {
      try {
        this.allowed(this.store.needProject(current.project), current.node)
        ensure(
          !current.archived &&
            current.node === topic.node &&
            current.driver === topic.driver &&
            current.cwd === topic.cwd,
          '原投递位置已改变',
        )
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
    link.deliver({ type: 'job', job })
  }

  command(topic: Topic, command: Command, id: string = uid()): string {
    ensure(!this.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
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

  send(input: {
    topic: string
    id: string
    text: string
    revision?: number
    files?: FileRef[]
    settings?: Record<string, string>
  }): { id: string } {
    return this.store.write(() => {
      const id = required(input.id, '请求编号', 160)
      const topic = this.store.needTopic(required(input.topic, '话题'))
      const text = input.text || ''
      ensure(
        typeof text === 'string' && text.length <= 500_000 && (text.trim() || input.files?.length),
        '消息正文无效',
      )
      ensure(!input.files || (Array.isArray(input.files) && input.files.length <= 12), '附件数量无效')
      const files = input.files?.map((ref) => {
        const file = this.store.needFile(required(ref.path, '附件'))
        ensure(file.project === topic.project, '附件不属于当前项目')
        return { path: file.path, mime: file.mime, name: file.name }
      })
      const settings = input.settings ? options(input.settings) : undefined
      const hash = digestPayload([topic.id, text, files, settings])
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

      this.store.putReceipt({ id, digest: hash, topic: topic.id, state: 'pending', at: Date.now() })
      this.record(topic.id, { type: 'user', text, id, state: 'pending', detail: { files } })
      topic.updated = Date.now()
      if (topic.name === '新对话') {
        topic.name = text.trim().slice(0, 42) || files?.[0].name || topic.name
      }
      this.store.putTopic(topic)
      this.command(topic, { op: 'send', input: { id, text, files, settings: settings ?? topic.settings } }, `send:${id}`)
      this.changed()
      return { id }
    })
  }

  answer(topicId: string, requestId: string, choice: string, value?: unknown): void {
    const topic = this.store.needTopic(topicId)
    const pending = this.store.getPendingRequest(topicId, requestId)
    ensure(pending, '该请求已处理或过期', 409)
    ensure(!pending.choices?.length || pending.choices.includes(choice), '请选择原生端提供的选项', 409)
    ensure(this.live.has(topic.node), '节点已离线', 409)
    this.store.removePendingRequest(topicId, requestId)
    this.command(topic, { op: 'respond', request: requestId, choice: required(choice, '选项'), value })
  }

  connect(machine: Machine, link: Connection): void {
    const id = required(machine.id, '机器')
    const previous = this.live.get(id)
    this.live.set(id, link)
    this.observed.set(id, new Set())
    previous?.close()
    this.store.putMachine(machine)
    this.changed()
    for (const job of this.store.listOutbox(id)) {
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
      const dedupeSource = JSON.stringify([topicId, event.key ? 'native' : 'wire', event.key ?? packetId])
      const receipt = event.id ? this.store.getReceipt(event.id) : undefined
      if (event.type === 'user' && receipt && receipt.topic === topicId) return
      if (!this.record(topicId, event, dedupeSource)) return
      if (event.type === 'status' && event.state === 'failed') {
        this.observed.get(nodeId)?.delete(topicId)
      }
      if (event.thread && topic.thread !== event.thread) {
        topic.thread = required(event.thread, '原生会话编号')
        this.store.putTopic(topic)
        this.changed()
      }
      if (receipt && receipt.topic === topicId && ['ack', 'start', 'status', 'end', 'error'].includes(event.type)) {
        if (event.type === 'end' || (event.type === 'status' && ['unconfirmed', 'failed'].includes(event.state ?? ''))) {
          this.store.removeInflight(receipt.id)
        }
        receipt.state = event.state ?? event.type
        this.store.putReceipt(receipt)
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
