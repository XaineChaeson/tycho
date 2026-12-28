import { createHash } from 'node:crypto'
import { lstatSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { CommandInvocation, Control, Entry, FileRef, Machine, NativeCommand, NativeEvent, Project, SendRequest, SkillRef, State, Topic, TopicMutation } from '../contracts/api.ts'
import { Fault, ensure, options, required, uid } from '../contracts/errors.ts'
import type { Command, InspectOp, Job, Packet, ToNode } from '../contracts/protocol.ts'
import type { ChangeEvent, ProjectDeleteImpact, Store } from '../store/store.ts'
import { inside } from '../util/path.ts'
import { revokeProjectScopes } from './scope.ts'

export type Change = ChangeEvent
export type MaintenanceState = 'running' | 'draining' | 'paused'

export type Connection = {
  deliver: (packet: ToNode) => void
  close: () => void
}

type ProbeCall = {
  node: string
  resolve: (value: any) => void
  reject: (err: Error) => void
}

const PERMISSION_SETTING_KEYS = new Set(['mode', 'permissions', 'permission', 'approvalPolicy'])
const EPHEMERAL_TURBO_KEYS = new Set(['confirmTurbo', 'turboConfirm', 'turbo_confirm', 'confirm'])
const TERMINAL_RECEIPT_STATES = new Set(['completed', 'end', 'failed', 'cancelled', 'unconfirmed'])
const DRIVER_CONTROLS_NS = 'driver-controls'
const DRIVER_COMMANDS_NS = 'driver-commands'
const TOPIC_CREATE_NS = 'topic-create'

type TopicCreateRecord = {
  topicId: string
  digest: string
  at: number
}

const isDynamicControl = (c: Control): boolean =>
  c.id === 'model' || c.id === 'effort' || c.category === 'model' || c.category === 'effort'

export function hasAuthoritativeCatalog(controls: Control[] | undefined): boolean {
  return Boolean(
    controls?.some(
      (c) => (c.id === 'model' || c.category === 'model') && c.source === 'catalog' && Array.isArray(c.options) && c.options.length > 0,
    ),
  )
}

export function stripControlSessionState(controls: Control[] | undefined, defaultSource?: Control['source']): Control[] {
  if (!controls?.length) return []
  return controls
    .filter((c) => Array.isArray(c.options) && c.options.length > 0)
    .map(({ current: _c, actual: _a, ...rest }) => (defaultSource ? { ...rest, source: rest.source ?? defaultSource } : rest))
}

export function mergeDriverControlCatalogs(
  live: Control[] | undefined,
  cached: Control[] | undefined,
): Control[] | undefined {
  const liveClean = live ? stripControlSessionState(live) : []
  const cachedClean = cached ? stripControlSessionState(cached) : []
  if (!liveClean.length && !cachedClean.length) return live
  // Authoritative fresh discovery catalog replaces stale session-observed entries cleanly (including removals).
  if (hasAuthoritativeCatalog(liveClean)) return liveClean
  const byId = new Map<string, Control>()
  for (const c of liveClean) byId.set(c.id, c)
  for (const c of cachedClean) {
    const existing = byId.get(c.id)
    if (!existing) {
      if (!liveClean.length || isDynamicControl(c)) byId.set(c.id, c)
      continue
    }
    // Live probed controls take priority for static CLI options and full catalogs;
    // cached session controls enrich non-catalog dynamic model/effort controls when discovery had none.
    if (isDynamicControl(c) && existing.source !== 'catalog' && existing.source !== 'session' && c.options.length > existing.options.length) {
      byId.set(c.id, c)
    }
  }
  return [...byId.values()]
}

export function overlayDriverControls(
  store: Store,
  nodeId: string,
  driverId: string,
  liveControls: Control[] | undefined,
): Control[] {
  const cached = store.getMeta<Control[]>(DRIVER_CONTROLS_NS, `${nodeId}:${driverId}`)
  return mergeDriverControlCatalogs(liveControls, cached) ?? []
}

function normalizeCommandCwd(cwd?: string): string {
  if (!cwd) return ''
  const trimmed = cwd.trim()
  if (!trimmed) return ''
  return trimmed.replace(/[\\/]+$/, '') || trimmed
}

export function driverCommandKey(nodeId: string, driverId: string, cwd?: string): string {
  const norm = normalizeCommandCwd(cwd)
  return norm ? `${nodeId}:${driverId}:${norm}` : `${nodeId}:${driverId}`
}

export function sanitizeNativeCommands(raw: unknown): NativeCommand[] {
  if (!Array.isArray(raw)) return []
  const out: NativeCommand[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    const trigger = row.trigger === '/' || row.trigger === '$' ? row.trigger : undefined
    const kind = row.kind === 'command' || row.kind === 'skill' ? row.kind : undefined
    if (!id || !name || !trigger || !kind) continue
    out.push({
      id,
      name,
      trigger,
      kind,
      ...(typeof row.description === 'string' && row.description.trim() ? { description: row.description.trim() } : {}),
      ...(typeof row.argumentHint === 'string' && row.argumentHint.trim() ? { argumentHint: row.argumentHint.trim() } : {}),
      ...(typeof row.source === 'string' && row.source.trim() ? { source: row.source.trim() } : {}),
      ...(typeof row.scope === 'string' && row.scope.trim() ? { scope: row.scope.trim() } : {}),
      ...(typeof row.acceptsArgs === 'boolean' ? { acceptsArgs: row.acceptsArgs } : {}),
      ...(typeof row.multiSelect === 'boolean' ? { multiSelect: row.multiSelect } : {}),
      ...(row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta)
        ? { meta: row.meta as Record<string, unknown> }
        : {}),
    })
  }
  return out
}

export function isAuthoritativeCommands(commands: NativeCommand[] | undefined): boolean {
  return Boolean(commands?.length && commands.some((c) => c.source && c.source !== 'filesystem'))
}

function commandDedupeKey(c: NativeCommand): string {
  const path = typeof c.meta?.path === 'string' && c.meta.path ? `\0${c.meta.path}` : ''
  return `${c.trigger}\0${c.name.toLowerCase()}${path}`
}

export function mergeDriverCommands(
  live: NativeCommand[] | undefined,
  cached: NativeCommand[] | undefined,
  opts?: { forceReload?: boolean },
): NativeCommand[] {
  const liveClean = sanitizeNativeCommands(live)
  const cachedClean = sanitizeNativeCommands(cached)
  if (!liveClean.length) return cachedClean
  if (!cachedClean.length) return liveClean
  // Authoritative live protocol results (e.g. Codex RPC, Claude initialize, ACP live session) replace stale cache.
  if (isAuthoritativeCommands(liveClean)) return liveClean

  // Filesystem-only probe (e.g. AGY/DSH pre-chat skill scan): preserve live session built-in commands (`kind === 'command'`).
  const liveSessionBuiltins = cachedClean.filter((c) => c.kind === 'command' && c.source !== 'filesystem')
  if (opts?.forceReload) {
    const out: NativeCommand[] = []
    const seen = new Set<string>()
    for (const item of [...liveSessionBuiltins, ...liveClean]) {
      const key = commandDedupeKey(item)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out
  }

  const out: NativeCommand[] = []
  const seenToken = new Set<string>()
  const seenFull = new Set<string>()
  for (const item of cachedClean) {
    if (item.source === 'filesystem') continue
    const full = commandDedupeKey(item)
    if (seenFull.has(full)) continue
    seenFull.add(full)
    seenToken.add(`${item.trigger}\0${item.name.toLowerCase()}`)
    out.push(item)
  }
  for (const item of liveClean) {
    const full = commandDedupeKey(item)
    const tok = `${item.trigger}\0${item.name.toLowerCase()}`
    if (seenFull.has(full) || seenToken.has(tok)) continue
    seenFull.add(full)
    seenToken.add(tok)
    out.push(item)
  }
  return out
}

function normalizeCommandInvocation(value: unknown): CommandInvocation | undefined {
  if (value === undefined) return undefined
  ensure(value && typeof value === 'object' && !Array.isArray(value), '命令参数格式错误', 400, 'INVALID_COMMAND')
  const row = value as Record<string, unknown>
  const name = required(row.name, '命令名称', 160).trim()
  const out: CommandInvocation = { name }
  if (row.id !== undefined) out.id = required(row.id, '命令编号', 256).trim()
  if (row.args !== undefined) {
    ensure(typeof row.args === 'string' && row.args.length <= 100_000, '命令参数无效', 400, 'INVALID_COMMAND')
    out.args = row.args
  }
  if (row.meta !== undefined) {
    ensure(row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta), '命令元数据无效', 400, 'INVALID_COMMAND')
    ensure(JSON.stringify(row.meta).length <= 8192, '命令元数据过大', 400, 'INVALID_COMMAND')
    out.meta = row.meta as Record<string, unknown>
  }
  return out
}

function normalizeSkillRefs(value: unknown): SkillRef[] | undefined {
  if (value === undefined) return undefined
  ensure(Array.isArray(value) && value.length <= 32, '技能引用数量无效', 400, 'INVALID_SKILLS')
  const out: SkillRef[] = []
  for (const item of value) {
    ensure(item && typeof item === 'object' && !Array.isArray(item), '技能引用格式错误', 400, 'INVALID_SKILLS')
    const row = item as Record<string, unknown>
    const name = required(row.name, '技能名称', 160).trim()
    const ref: SkillRef = { name }
    if (row.id !== undefined) ref.id = required(row.id, '技能编号', 512).trim()
    if (row.path !== undefined) ref.path = required(row.path, '技能路径', 4000).trim()
    out.push(ref)
  }
  return out.length ? out : undefined
}

function safeUnlinkInside(allowedRoot: string, rawPath: string): boolean {
  const root = resolve(allowedRoot)
  const target = resolve(root, rawPath)
  if (target === root || !inside(root, target)) return false
  try {
    const st = lstatSync(target)
    if (st.isDirectory()) return false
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
      try { rmdirSync(parentDir) } catch { /* ignore non-empty */ }
    }
  }
  return count
}

function normalizeSettings(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  ensure(value && typeof value === 'object' && !Array.isArray(value), '选项格式错误', 400, 'INVALID_OPTIONS')
  const defined: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val === undefined) continue // undefined = inherit (omit key); "" = explicit reset (preserve!)
    defined[key] = val
  }
  return options(defined)
}

function isTurboSend(settings: Record<string, string> | undefined, confirmTurbo?: boolean): boolean {
  if (confirmTurbo === true) return true
  if (!settings) return false
  if (settings.mode === 'turbo') return true
  for (const key of EPHEMERAL_TURBO_KEYS) {
    const val = settings[key]
    if (val !== undefined && val !== '' && val !== 'false' && val !== '0') return true
  }
  return false
}

function stripEphemeralTurbo(settings: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(settings)) {
    if (EPHEMERAL_TURBO_KEYS.has(key)) continue
    if (key === 'mode' && value === 'turbo') continue
    out[key] = value
  }
  return out
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`
}

export function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function normalizePromptText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim()
}

export class Hub {
  store: Store
  maintenanceState: MaintenanceState = 'running'
  activeWrites = 0
  live = new Map<string, Connection>()
  observed = new Map<string, Set<string>>()
  probe = new Map<string, ProbeCall>()
  listeners = new Set<(change: Change) => void>()
  onTopicsDeleted?: (topicIds: string[]) => void
  private answering = new Set<string>()

  constructor(store: Store) {
    this.store = store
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

  async query(node: string, op: InspectOp, arg: string): Promise<any> {
    ensure(!this.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
    const connection = this.live.get(node)
    ensure(connection, '目标机器离线', 409, 'NODE_OFFLINE')
    const id = uid()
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
      connection.deliver({ type: 'inspect', op, arg, id })
      return await promise
    } finally {
      clearTimeout(timer)
      this.probe.delete(id)
    }
  }

  state(): State {
    const pinnedRows = this.store
      .stmt("SELECT key FROM meta_kv WHERE namespace = 'project-pinned' AND value_json = 'true'")
      .all() as Array<{ key: string }>
    const pinnedIds = new Set(pinnedRows.map((row) => String(row.key)))
    const controlRows = this.store
      .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'driver-controls'")
      .all() as Array<{ key: string; value_json: string }>
    const cachedControls = new Map<string, Control[]>()
    for (const row of controlRows) {
      try {
        const parsed = JSON.parse(String(row.value_json)) as Control[]
        if (Array.isArray(parsed) && parsed.length) cachedControls.set(String(row.key), parsed)
      } catch {
        // ignore malformed cache
      }
    }
    const commandRows = this.store
      .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'driver-commands'")
      .all() as Array<{ key: string; value_json: string }>
    const cachedCommands = new Map<string, NativeCommand[]>()
    for (const row of commandRows) {
      try {
        const parsed = sanitizeNativeCommands(JSON.parse(String(row.value_json)))
        if (parsed.length) cachedCommands.set(String(row.key), parsed)
      } catch {
        // ignore malformed cache
      }
    }
    return {
      projects: this.store.listProjects().map((project) =>
        pinnedIds.has(project.id) ? { ...project, pinned: true } : project,
      ),
      topics: this.store.listTopics().map((topic) =>
        topic.settings?.mode === 'turbo' ||
        Object.keys(topic.settings ?? {}).some((key) => EPHEMERAL_TURBO_KEYS.has(key))
          ? { ...topic, settings: stripEphemeralTurbo(topic.settings) }
          : topic,
      ),
      nodes: this.store.listMachines().map((machine) => ({
        ...machine,
        online: this.live.has(machine.id),
        drivers: machine.drivers.map((driver) => {
          const cached = cachedControls.get(`${machine.id}:${driver.id}`)
          const merged = mergeDriverControlCatalogs(driver.controls, cached)
          const defaultFolder = machine.folders[0]
          const cachedCmds =
            cachedCommands.get(driverCommandKey(machine.id, driver.id)) ??
            (defaultFolder ? cachedCommands.get(driverCommandKey(machine.id, driver.id, defaultFolder)) : undefined)
          const mergedCmds = mergeDriverCommands(cachedCmds, driver.commands)
          return {
            ...driver,
            ...(merged !== undefined ? { controls: merged } : {}),
            ...(mergedCmds.length || driver.commands !== undefined ? { commands: mergedCmds } : {}),
          }
        }),
      })),
      seq: this.seq,
    }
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
    const exactCached = cwd ? sanitizeNativeCommands(this.store.getMeta<NativeCommand[]>(DRIVER_COMMANDS_NS, exactKey)) : []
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
          // For cross-cwd filesystem probe with no exact workspace cache, inherit only live session commands (`kind === 'command'`)
          // so another workspace's skills never bleed into the new workspace.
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
      next.settings = stripEphemeralTurbo(normalizeSettings(patch.settings ?? existing?.settings))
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
    const existingPinned = existing ? Boolean(this.store.getMeta<boolean>('project-pinned', existing.id)) : false
    const pinned = patch.pinned === undefined ? existingPinned : Boolean(patch.pinned)
    if (pinned) next.pinned = true
    else if (patch.pinned === false) next.pinned = false
    if (existing?.mcp && !next.mcp) {
      revokeProjectScopes(this.store, next.id)
    }
    this.store.write(() => {
      this.store.putProject(next)
      if (pinned) this.store.putMeta('project-pinned', next.id, true)
      else if (patch.pinned === false) this.store.removeMeta('project-pinned', next.id)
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

  topic(patch: TopicMutation): Topic {
    if (patch.id) {
      const existing = this.store.needTopic(required(patch.id))
      if (patch.name) existing.name = required(patch.name, '话题', 300)
      if (patch.revision !== undefined) {
        ensure(patch.revision === (existing.revision ?? 0), '运行设置已变化，请刷新后核对', 409, 'REVISION_CONFLICT')
      }

      const rebinding =
        patch.node !== undefined ||
        patch.driver !== undefined ||
        patch.cwd !== undefined ||
        patch.thread !== undefined

      if (rebinding) {
        const inflightRow = this.store
          .stmt('SELECT COUNT(*) AS n FROM inflight WHERE topic_id = ?')
          .get(existing.id) as { n: number }
        ensure(Number(inflightRow.n) === 0, '当前话题有未完成的在途消息，无法切换绑定', 409, 'TOPIC_INFLIGHT')

        const project = this.store.needProject(existing.project)
        ensure(!project.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')

        const nextNode = patch.node !== undefined ? required(patch.node, '机器') : existing.node
        const nextDriver = patch.driver !== undefined ? required(patch.driver, '工具') : existing.driver
        const nextCwd = patch.cwd !== undefined ? required(patch.cwd, '目录', 4000) : existing.cwd
        const envChanged = existing.node !== nextNode || existing.driver !== nextDriver || existing.cwd !== nextCwd
        const nextThread =
          patch.thread !== undefined
            ? patch.thread
              ? required(patch.thread, '原生会话')
              : undefined
            : envChanged
              ? undefined
              : existing.thread

        const machine = this.store.needMachine(nextNode)
        this.allowed(project, machine.id)
        ensure(machine.folders.includes(nextCwd), '请选择已登记的目录')
        ensure(machine.drivers.some((d) => d.id === nextDriver), '机器没有该工具')

        if (nextThread) {
          const conflict = this.store.findTopicByThread(nextNode, nextDriver, nextThread)
          ensure(!conflict || conflict.id === existing.id, '原线程已绑定到另一位置', 409, 'THREAD_ALREADY_BOUND')
        }

        const oldTopic = { ...existing }
        const bindingChanged = envChanged || existing.thread !== nextThread
        const driverChanged = existing.driver !== nextDriver

        if (bindingChanged && existing.node) {
          this.observed.get(existing.node)?.delete(existing.id)
          if (!this.paused) {
            this.command(oldTopic, { op: 'unobserve' })
          }
        }

        existing.node = nextNode
        existing.driver = nextDriver
        existing.cwd = nextCwd
        existing.thread = nextThread
        existing.updated = Date.now()
        if (driverChanged && !patch.settings) {
          existing.settings = {}
        }
        this.store.removeMeta('priorThread', existing.id)
        if (bindingChanged) {
          this.record(existing.id, { type: 'controls', controls: [] })
        }
      }

      if (patch.settings !== undefined) existing.settings = stripEphemeralTurbo(normalizeSettings(patch.settings))
      else existing.settings = stripEphemeralTurbo(existing.settings)
      if (patch.settings !== undefined || patch.archived !== undefined || rebinding) {
        existing.revision = (existing.revision ?? 0) + 1
      }
      if (patch.archived !== undefined) existing.archived = Boolean(patch.archived)
      this.store.putTopic(existing)
      if (rebinding && existing.thread && !existing.archived) {
        this.observe(existing.id)
      }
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

    const createdName = required(patch.name || '新对话', '话题', 300)
    const createdSettings = stripEphemeralTurbo(normalizeSettings(patch.settings ?? project.settings))
    const clientCreateId =
      patch.clientCreateId !== undefined ? required(patch.clientCreateId, '创建请求编号', 160).trim() : undefined
    const createDigest = clientCreateId
      ? canonicalDigest({
          project: project.id,
          node: machine.id,
          cwd,
          driver,
          name: createdName,
          settings: createdSettings,
          from: patch.from ?? null,
          thread: patch.thread ?? null,
        })
      : undefined

    if (clientCreateId && createDigest) {
      const prior = this.store.getMeta<TopicCreateRecord>(TOPIC_CREATE_NS, clientCreateId)
      if (prior) {
        ensure(prior.digest === createDigest, '同一创建请求编号的参数不一致', 409, 'IDEMPOTENCY_CONFLICT')
        const existing = this.store.getTopic(prior.topicId)
        if (existing) {
          if (existing.thread && !existing.archived) this.observe(existing.id)
          return existing
        }
      }
    }

    const created: Topic = {
      id: uid(),
      project: project.id,
      node: machine.id,
      cwd,
      driver,
      name: createdName,
      settings: createdSettings,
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
        if (clientCreateId && createDigest) {
          this.store.putMeta<TopicCreateRecord>(TOPIC_CREATE_NS, clientCreateId, { topicId: bound.id, digest: createDigest, at: Date.now() }, project.id)
        }
        if (!bound.archived) this.observe(bound.id)
        return bound
      }
    }

    this.store.putTopic(created)
    if (clientCreateId && createDigest) {
      this.store.putMeta<TopicCreateRecord>(TOPIC_CREATE_NS, clientCreateId, { topicId: created.id, digest: createDigest, at: Date.now() }, project.id)
    }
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

  getProjectDeleteImpact(projectId: string): ProjectDeleteImpact {
    return this.store.getProjectDeleteImpact(projectId)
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

  private resolveSendSettings(
    topicSettings: Record<string, string>,
    provided: Record<string, string> | undefined,
  ): Record<string, string> {
    const cleanTopic = stripEphemeralTurbo(topicSettings)
    if (provided === undefined) {
      return cleanTopic
    }
    if (Object.keys(provided).length === 0) {
      // Passing empty `{}` (e.g. timers/IM) never inherits dangerous permission bypasses,
      // while preserving saved non-permission settings like model/effort.
      return Object.fromEntries(
        Object.entries(cleanTopic).filter(([key]) => !PERMISSION_SETTING_KEYS.has(key)),
      )
    }
    return provided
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

      const baseEffective = this.resolveSendSettings(topic.settings, settings)
      const effectiveSettings =
        input.confirmTurbo === true && baseEffective.mode === 'turbo' && !baseEffective.confirmTurbo
          ? { ...baseEffective, confirmTurbo: 'true' }
          : baseEffective
      if (isTurboSend(effectiveSettings, input.confirmTurbo)) {
        ensure(this.live.has(topic.node), '目标机器离线，禁止将 Turbo 模式消息排入离线队列', 409, 'TURBO_OFFLINE_BLOCKED')
      }

      this.store.putReceipt({ id, digest: hash, topic: topic.id, state: 'pending', at: Date.now() })
      this.record(topic.id, {
        type: 'user',
        text,
        id,
        state: 'pending',
        detail: { files, ...(command ? { command } : {}), ...(skills ? { skills } : {}) },
      })
      topic.settings = stripEphemeralTurbo(topic.settings)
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

  private matchLegacyTurn(topicId: string, event: NativeEvent): boolean {
    if (!event.turn) return false
    const turnKey = `${topicId}:${event.turn}`
    if (this.store.getMeta<string>('legacy-turn', turnKey)) {
      return true
    }
    if (event.type !== 'user') return false

    const legacyUsers = this.store
      .stmt(
        `SELECT seq, source, event_id, text_body FROM events
         WHERE topic_id = ? AND event_type = 'user' AND source LIKE 'history:%'
         ORDER BY seq ASC`,
      )
      .all(topicId) as Array<{ seq: number; source: string; event_id: string | null; text_body: string | null }>
    if (!legacyUsers.length) return false

    const boundRows = this.store
      .stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ?')
      .all('legacy-turn', topicId) as Array<{ value_json: string }>
    const boundSources = new Set(boundRows.map((row) => String(JSON.parse(row.value_json))))

    if (event.id) {
      const byId = legacyUsers.find((row) => row.event_id === event.id && !boundSources.has(row.source))
      if (byId) {
        this.store.putMeta('legacy-turn', turnKey, byId.source, topicId)
        return true
      }
      // If event.id matches a live (non-legacy) receipt on this topic, never suppress.
      const liveReceipt = this.store.getReceipt(event.id)
      if (liveReceipt && liveReceipt.topic === topicId) return false
    }

    const incomingText = typeof event.text === 'string' ? normalizePromptText(event.text) : ''
    if (!incomingText) return false

    const byText = legacyUsers.find(
      (row) => !boundSources.has(row.source) && typeof row.text_body === 'string' && normalizePromptText(row.text_body) === incomingText,
    )
    if (byText) {
      this.store.putMeta('legacy-turn', turnKey, byText.source, topicId)
      return true
    }
    return false
  }

  private clearTopicInflight(topicId: string): void {
    const rows = this.store.stmt('SELECT id FROM inflight WHERE topic_id = ?').all(topicId) as Array<{ id: string }>
    for (const row of rows) {
      this.store.removeInflight(row.id)
      const receipt = this.store.getReceipt(row.id)
      if (receipt && !TERMINAL_RECEIPT_STATES.has(receipt.state)) {
        receipt.state = 'unconfirmed'
        this.store.putReceipt(receipt)
      }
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
        this.matchLegacyTurn(topicId, event)
      ) {
        return
      }

      const dedupeSource = JSON.stringify([topicId, event.key ? 'native' : 'wire', event.key ?? packetId])
      const receipt = event.id ? this.store.getReceipt(event.id) : undefined
      if (event.type === 'user' && receipt && receipt.topic === topicId) return
      if (!this.record(topicId, event, dedupeSource)) return

      if (event.type === 'controls' && Array.isArray(event.controls) && event.controls.length > 0 && topic.node && topic.driver) {
        const incoming = stripControlSessionState(event.controls).map((c) => ({ ...c, source: 'session' as const }))
        if (incoming.length > 0) {
          this.store.putMeta(DRIVER_CONTROLS_NS, `${topic.node}:${topic.driver}`, incoming, topic.node)
        }
      }

      if (event.type === 'commands' && Array.isArray(event.commands) && topic.node && topic.driver) {
        const incoming = sanitizeNativeCommands(event.commands)
        if (incoming.length > 0) {
          this.store.putMeta(DRIVER_COMMANDS_NS, driverCommandKey(topic.node, topic.driver, topic.cwd), incoming, topic.node)
          const nonRepo = incoming.filter((c) => c.scope !== 'repo')
          if (nonRepo.length > 0) {
            this.store.putMeta(DRIVER_COMMANDS_NS, driverCommandKey(topic.node, topic.driver), nonRepo, topic.node)
          }
        }
      }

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
        this.clearTopicInflight(topicId)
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
