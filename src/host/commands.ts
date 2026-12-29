import { createHash } from 'node:crypto'
import type {
  CommandInvocation,
  Control,
  NativeCommand,
  NativeEvent,
  Project,
  SkillRef,
  State,
  Topic,
  TopicMutation,
} from '../contracts/api.ts'
import { ensure, options, required, uid } from '../contracts/errors.ts'
import type { Command } from '../contracts/protocol.ts'
import type { ProjectLoginScope } from '../modules/identity/groups.ts'
import type { Store } from '../store/store.ts'
import { resolveHostBuildInfo } from '../util/build-id.ts'
import { formatManualNodeUpdateCommand } from './node-bundle.ts'
import { applyManagedAccountSetting, resolveAdapterForDriver, type NodeVersionMeta } from './node-link.ts'

export const PERMISSION_SETTING_KEYS = new Set(['mode', 'permissions', 'permission', 'approvalPolicy'])
export const EPHEMERAL_TURBO_KEYS = new Set(['confirmTurbo', 'turboConfirm', 'turbo_confirm', 'confirm'])
export const TERMINAL_RECEIPT_STATES = new Set(['completed', 'end', 'failed', 'cancelled', 'unconfirmed'])
export const DRIVER_CONTROLS_NS = 'driver-controls'
export const DRIVER_COMMANDS_NS = 'driver-commands'
export const TOPIC_CREATE_NS = 'topic-create'

export type TopicCreateRecord = {
  topicId: string
  digest: string
  at: number
}

const isDynamicControl = (c: Control): boolean =>
  c.id === 'model' || c.id === 'effort' || c.category === 'model' || c.category === 'effort'

export function hasAuthoritativeCatalog(controls: Control[] | undefined): boolean {
  return Boolean(
    controls?.some(
      (c) =>
        (c.id === 'model' || c.category === 'model') &&
        c.source === 'catalog' &&
        Array.isArray(c.options) &&
        c.options.length > 0,
    ),
  )
}

export function stripControlSessionState(
  controls: Control[] | undefined,
  defaultSource?: Control['source'],
): Control[] {
  if (!controls?.length) return []
  return controls
    .filter((c) => Array.isArray(c.options) && c.options.length > 0)
    .map(({ current: _c, actual: _a, ...rest }) =>
      defaultSource ? { ...rest, source: rest.source ?? defaultSource } : rest,
    )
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
    if (
      isDynamicControl(c) &&
      existing.source !== 'catalog' &&
      existing.source !== 'session' &&
      c.options.length > existing.options.length
    ) {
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
      ...(typeof row.description === 'string' && row.description.trim()
        ? { description: row.description.trim() }
        : {}),
      ...(typeof row.argumentHint === 'string' && row.argumentHint.trim()
        ? { argumentHint: row.argumentHint.trim() }
        : {}),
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

export function normalizeCommandInvocation(value: unknown): CommandInvocation | undefined {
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

export function normalizeSkillRefs(value: unknown): SkillRef[] | undefined {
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

export function normalizeSettings(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  ensure(value && typeof value === 'object' && !Array.isArray(value), '选项格式错误', 400, 'INVALID_OPTIONS')
  const defined: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val === undefined) continue // undefined = inherit (omit key); "" = explicit reset (preserve!)
    defined[key] = val
  }
  return options(defined)
}

export function isTurboSend(settings: Record<string, string> | undefined, confirmTurbo?: boolean): boolean {
  if (confirmTurbo === true) return true
  if (!settings) return false
  if (settings.mode === 'turbo' || settings.turboSession === 'true') return true
  for (const key of EPHEMERAL_TURBO_KEYS) {
    const val = settings[key]
    if (val !== undefined && val !== '' && val !== 'false' && val !== '0') return true
  }
  return false
}

export function stripEphemeralTurbo(settings: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(settings)) {
    if (EPHEMERAL_TURBO_KEYS.has(key) || key === 'turboSession' || key === 'turbo_session') continue
    if (key === 'mode' && value === 'turbo') continue
    out[key] = value
  }
  return out
}

export function hasConfirmedSessionTurbo(settings: Record<string, string> | undefined): boolean {
  return Boolean(settings && settings.mode === 'turbo' && settings.turboSession === 'true')
}

export function sanitizeTopicSettings(
  settings: Record<string, string>,
  opts: { confirmTurbo?: boolean; preserveExistingTurbo?: boolean } = {},
): Record<string, string> {
  const cleaned = stripEphemeralTurbo(settings)
  if (settings.mode === 'turbo' && (opts.confirmTurbo === true || opts.preserveExistingTurbo === true)) {
    return { ...cleaned, mode: 'turbo', turboSession: 'true' }
  }
  return cleaned
}

export function resolveSendSettings(
  topicSettings: Record<string, string>,
  provided: Record<string, string> | undefined,
): Record<string, string> {
  const sessionTurbo = hasConfirmedSessionTurbo(topicSettings)
  const cleanTopic = stripEphemeralTurbo(topicSettings)
  if (provided === undefined) {
    return sessionTurbo ? { ...cleanTopic, mode: 'turbo', turboSession: 'true' } : cleanTopic
  }
  if (Object.keys(provided).length === 0) {
    // Passing empty `{}` (e.g. timers/IM) never inherits dangerous permission bypasses or Turbo,
    // while preserving saved non-permission settings like model/effort.
    return Object.fromEntries(
      Object.entries(cleanTopic).filter(([key]) => !PERMISSION_SETTING_KEYS.has(key)),
    )
  }
  if (sessionTurbo && provided.mode === 'turbo' && provided.turboSession !== 'true') {
    return { ...provided, turboSession: 'true' }
  }
  if (!sessionTurbo && provided.turboSession !== undefined) {
    const { turboSession: _strip, ...rest } = provided
    return rest
  }
  return provided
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

export function normalizePromptText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim()
}

function readMetaMap<T>(store: Store, namespace: string, transform?: (raw: unknown) => T | undefined): Map<string, T> {
  const rows = store
    .stmt('SELECT key, value_json FROM meta_kv WHERE namespace = ?')
    .all(namespace) as Array<{ key: string; value_json: string }>
  const out = new Map<string, T>()
  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.value_json))
      const val = transform ? transform(parsed) : (parsed as T)
      if (val !== undefined) out.set(String(row.key), val)
    } catch {
      // ignore malformed metadata
    }
  }
  return out
}

export function buildHubState(
  store: Store,
  live: ReadonlyMap<string, unknown>,
  seq: number,
  opts?: { appRoot?: string; assetsDir?: string },
): State {
  const hostBuild = resolveHostBuildInfo(opts?.appRoot, opts?.assetsDir)
  const pinnedRows = store
    .stmt("SELECT key FROM meta_kv WHERE namespace = 'project-pinned' AND value_json = 'true'")
    .all() as Array<{ key: string }>
  const pinnedIds = new Set(pinnedRows.map((row) => String(row.key)))
  const cachedControls = readMetaMap<Control[]>(store, 'driver-controls', (raw) =>
    Array.isArray(raw) && raw.length ? (raw as Control[]) : undefined,
  )
  const cachedCommands = readMetaMap<NativeCommand[]>(store, 'driver-commands', (raw) => {
    const clean = sanitizeNativeCommands(raw)
    return clean.length ? clean : undefined
  })
  const scopeManaged = readMetaMap<string>(store, 'project-logins', (raw) => (raw as ProjectLoginScope)?.managedAccountId)
  const nodeVersions = readMetaMap<NodeVersionMeta>(store, 'node-version')
  return {
    hostBuild,
    projects: store.listProjects().map((project) => {
      const managedAccountId = project.managedAccountId ?? scopeManaged.get(project.id)
      return {
        ...project,
        ...(pinnedIds.has(project.id) ? { pinned: true } : {}),
        ...(managedAccountId ? { managedAccountId } : {}),
      }
    }),
    topics: store.listTopics().map((topic) => {
      const s = topic.settings ?? {}
      const keepTurbo = hasConfirmedSessionTurbo(s)
      const needsSanitize =
        (!keepTurbo && (s.mode === 'turbo' || s.turboSession !== undefined)) ||
        Object.keys(s).some((key) => EPHEMERAL_TURBO_KEYS.has(key))
      return needsSanitize
        ? { ...topic, settings: sanitizeTopicSettings(s, { preserveExistingTurbo: keepTurbo }) }
        : topic
    }),
    nodes: store.listMachines().map((machine) => {
      const online = live.has(machine.id)
      const meta = nodeVersions.get(machine.id)
      const buildId = meta?.buildId
      const buildOutdated = online && buildId !== hostBuild.buildId
      const canSelfUpdate = Boolean(meta?.canSelfUpdate)
      return {
        ...machine,
        online,
        ...(meta?.version !== undefined ? { version: meta.version } : {}),
        ...(meta?.protocolVersion !== undefined ? { protocolVersion: meta.protocolVersion } : {}),
        ...(meta?.versionMismatch !== undefined ? { versionMismatch: meta.versionMismatch } : {}),
        ...(buildId ? { buildId } : {}),
        buildOutdated,
        canSelfUpdate,
        ...(buildOutdated && !canSelfUpdate
          ? { manualUpdateCommand: formatManualNodeUpdateCommand(machine.platform, hostBuild.version) }
          : {}),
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
      }
    }),
    seq,
  }
}

export type TopicMutationContext = {
  store: Store
  dataDir?: string
  paused: boolean
  observed: Map<string, Set<string>>
  allowed: (project: Project, node: string, opts?: { requireChat?: boolean }) => void
  command: (topic: Topic, command: Command, id?: string) => string
  record: (topic: string, event: NativeEvent, source?: string) => boolean
  observe: (topicId: string) => boolean
  changed: () => void
}

export function mutateTopic(
  ctx: TopicMutationContext,
  patch: TopicMutation & { account?: string | null; managedAccount?: string | null },
): Topic {
  const rawAccount =
    patch.managedAccountId !== undefined
      ? patch.managedAccountId
      : patch.managedAccount !== undefined
        ? patch.managedAccount
        : patch.account
  if (patch.id) {
    const existing = ctx.store.needTopic(required(patch.id))
    if (patch.name) existing.name = required(patch.name, '话题', 300)
    if (patch.revision !== undefined) {
      ensure(patch.revision === (existing.revision ?? 0), '运行设置已变化，请刷新后核对', 409, 'REVISION_CONFLICT')
    }
    const rebinding =
      patch.node !== undefined ||
      patch.driver !== undefined ||
      patch.cwd !== undefined ||
      patch.thread !== undefined
    let envChanged = false

    if (rebinding) {
      const inflightRow = ctx.store
        .stmt('SELECT COUNT(*) AS n FROM inflight WHERE topic_id = ?')
        .get(existing.id) as { n: number }
      ensure(Number(inflightRow.n) === 0, '当前话题有未完成的在途消息，无法切换绑定', 409, 'TOPIC_INFLIGHT')
      const project = ctx.store.needProject(existing.project)
      ensure(!project.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
      const nextNode = patch.node !== undefined ? required(patch.node, '机器') : existing.node
      const nextDriver = patch.driver !== undefined ? required(patch.driver, '工具') : existing.driver
      const nextCwd = patch.cwd !== undefined ? required(patch.cwd, '目录', 4000) : existing.cwd
      envChanged = existing.node !== nextNode || existing.driver !== nextDriver || existing.cwd !== nextCwd
      const nextThread =
        patch.thread !== undefined
          ? patch.thread
            ? required(patch.thread, '原生会话')
            : undefined
          : envChanged
            ? undefined
            : existing.thread

      const machine = ctx.store.needMachine(nextNode)
      ctx.allowed(project, machine.id)
      ensure(machine.folders.includes(nextCwd), '请选择已登记的目录')
      ensure(machine.drivers.some((d) => d.id === nextDriver), '机器没有该工具')
      if (nextThread) {
        const conflict = ctx.store.findTopicByThread(nextNode, nextDriver, nextThread)
        ensure(!conflict || conflict.id === existing.id, '原线程已绑定到另一位置', 409, 'THREAD_ALREADY_BOUND')
      }

      const oldTopic = { ...existing }
      const bindingChanged = envChanged || existing.thread !== nextThread
      const driverChanged = existing.driver !== nextDriver
      if (bindingChanged && existing.node) {
        ctx.observed.get(existing.node)?.delete(existing.id)
        if (!ctx.paused) ctx.command(oldTopic, { op: 'unobserve' })
      }
      existing.node = nextNode
      existing.driver = nextDriver
      existing.cwd = nextCwd
      existing.thread = nextThread
      existing.updated = Date.now()
      if (driverChanged && !patch.settings) existing.settings = {}
      ctx.store.removeMeta('priorThread', existing.id)
      if (bindingChanged) ctx.record(existing.id, { type: 'controls', controls: [] })
    }

    const preserveExistingTurbo = hasConfirmedSessionTurbo(existing.settings) && !envChanged
    const rawSettings = patch.settings !== undefined ? normalizeSettings(patch.settings) : existing.settings
    const turboSanitized = sanitizeTopicSettings(rawSettings, {
      confirmTurbo: patch.confirmTurbo === true,
      preserveExistingTurbo,
    })
    const bound = applyManagedAccountSetting(ctx.store, ctx.dataDir, turboSanitized, rawAccount, {
      adapter: resolveAdapterForDriver(ctx.store, existing.node, existing.driver),
      nodeId: existing.node,
    })
    existing.settings = bound.settings
    if (bound.managedAccountId) existing.managedAccountId = bound.managedAccountId
    else delete existing.managedAccountId
    if (patch.settings !== undefined || patch.archived !== undefined || rebinding || rawAccount !== undefined) {
      existing.revision = (existing.revision ?? 0) + 1
    }
    if (patch.archived !== undefined) existing.archived = Boolean(patch.archived)
    ctx.store.putTopic(existing)
    if (rebinding && existing.thread && !existing.archived) ctx.observe(existing.id)
    ctx.changed()
    return existing
  }

  const project = ctx.store.needProject(required(patch.project, '项目'))
  ensure(!project.archived, '项目已归档')
  const machine = ctx.store.needMachine(required(patch.node ?? project.node, '机器'))
  ctx.allowed(project, machine.id)
  const cwd = required(patch.cwd ?? project.cwd, '目录', 4000)
  const driver = required(patch.driver ?? project.driver, '工具')
  ensure(machine.folders.includes(cwd), '请选择已登记的目录')
  ensure(machine.drivers.some((d) => d.id === driver), '机器没有该工具')

  const createdName = required(patch.name || '新对话', '话题', 300)
  const baseCreated = sanitizeTopicSettings(normalizeSettings(patch.settings ?? project.settings), {
    confirmTurbo: patch.confirmTurbo === true,
  })
  const bound = applyManagedAccountSetting(ctx.store, ctx.dataDir, baseCreated, rawAccount, {
    adapter: resolveAdapterForDriver(ctx.store, machine.id, driver),
    nodeId: machine.id,
  })
  const createdSettings = bound.settings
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
    const prior = ctx.store.getMeta<TopicCreateRecord>(TOPIC_CREATE_NS, clientCreateId)
    if (prior) {
      ensure(prior.digest === createDigest, '同一创建请求编号的参数不一致', 409, 'IDEMPOTENCY_CONFLICT')
      const existing = ctx.store.getTopic(prior.topicId)
      if (existing) {
        if (existing.thread && !existing.archived) ctx.observe(existing.id)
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
    ...(bound.managedAccountId ? { managedAccountId: bound.managedAccountId } : {}),
    settings: createdSettings,
    updated: Date.now(),
  }
  if (patch.from) {
    const previous = ctx.store.needTopic(required(patch.from))
    ensure(previous.project === project.id, '不能跨项目关联会话', 403)
    created.from = previous.id
  }
  if (patch.thread) {
    created.thread = required(patch.thread, '原生会话')
    const boundTopic = ctx.store.findTopicByThread(created.node, created.driver, created.thread)
    if (boundTopic) {
      ensure(boundTopic.project === created.project && boundTopic.cwd === created.cwd, '原线程已绑定到另一位置', 409)
      if (clientCreateId && createDigest) {
        ctx.store.putMeta<TopicCreateRecord>(
          TOPIC_CREATE_NS,
          clientCreateId,
          { topicId: boundTopic.id, digest: createDigest, at: Date.now() },
          project.id,
        )
      }
      if (!boundTopic.archived) ctx.observe(boundTopic.id)
      return boundTopic
    }
  }

  ctx.store.putTopic(created)
  if (clientCreateId && createDigest) {
    ctx.store.putMeta<TopicCreateRecord>(
      TOPIC_CREATE_NS,
      clientCreateId,
      { topicId: created.id, digest: createDigest, at: Date.now() },
      project.id,
    )
  }
  if (created.from) {
    const previous = ctx.store.needTopic(created.from)
    ctx.record(created.id, {
      type: 'status',
      state: 'linked',
      text: `已关联「${previous.name}」。原线程仍保留，可从工作记录查看。`,
    })
  }
  if (created.thread) ctx.observe(created.id)
  ctx.changed()
  return created
}

export function buildProjectMutation(
  store: Store,
  patch: Partial<Project> & { account?: string | null; managedAccount?: string | null },
  dataDir?: string,
): { existing?: Project; next: Project; pinned: boolean; clearScopeManaged: boolean } {
  const existing = patch.id ? store.needProject(required(patch.id)) : undefined
  const parent = existing?.parent ?? (existing ? undefined : patch.parent)
  if (parent) {
    ensure(!store.needProject(required(parent)).parent, '子项目只能属于主项目')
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
  const rawAccount =
    patch.managedAccountId !== undefined
      ? patch.managedAccountId
      : patch.managedAccount !== undefined
        ? patch.managedAccount
        : patch.account
  const baseSettings = stripEphemeralTurbo(normalizeSettings(patch.settings ?? existing?.settings))
  const adapter = next.driver ? resolveAdapterForDriver(store, next.node, next.driver) : undefined
  const bound = applyManagedAccountSetting(store, dataDir, baseSettings, rawAccount, {
    adapter,
    nodeId: next.node,
  })
  if (Object.keys(bound.settings).length || patch.settings || existing?.settings) {
    next.settings = bound.settings
  }
  if (bound.managedAccountId) next.managedAccountId = bound.managedAccountId
  next.mcp = patch.mcp === undefined ? existing?.mcp : patch.mcp === true
  next.chat = patch.chat === undefined ? existing?.chat : patch.chat !== false
  if (patch.machines) {
    ensure(
      Array.isArray(patch.machines) &&
        patch.machines.every((id) => typeof id === 'string' && store.getMachine(id)),
      '机器无效',
    )
    next.machines = [...new Set(patch.machines)]
  } else {
    next.machines = existing?.machines
  }
  if (patch.contacts) {
    ensure(
      Array.isArray(patch.contacts) &&
        patch.contacts.every((id) => typeof id === 'string' && store.getProject(id)),
      '协作项目无效',
    )
    next.contacts = [...new Set(patch.contacts)]
  } else {
    next.contacts = existing?.contacts
  }
  next.order = Number.isFinite(patch.order) ? patch.order : existing?.order
  next.archived = patch.archived === undefined ? existing?.archived : Boolean(patch.archived)
  const existingPinned = existing ? Boolean(store.getMeta<boolean>('project-pinned', existing.id)) : false
  const pinned = patch.pinned === undefined ? existingPinned : Boolean(patch.pinned)
  if (pinned) next.pinned = true
  else if (patch.pinned === false) next.pinned = false
  return { existing, next, pinned, clearScopeManaged: bound.cleared }
}

export function matchLegacyTurn(store: Store, topicId: string, event: NativeEvent): boolean {
  if (!event.turn) return false
  const turnKey = `${topicId}:${event.turn}`
  if (store.getMeta<string>('legacy-turn', turnKey)) {
    return true
  }
  if (event.type !== 'user') return false

  const legacyUsers = store
    .stmt(
      `SELECT seq, source, event_id, text_body FROM events
       WHERE topic_id = ? AND event_type = 'user' AND source LIKE 'history:%'
       ORDER BY seq ASC`,
    )
    .all(topicId) as Array<{ seq: number; source: string; event_id: string | null; text_body: string | null }>
  if (!legacyUsers.length) return false

  const boundRows = store
    .stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ?')
    .all('legacy-turn', topicId) as Array<{ value_json: string }>
  const boundSources = new Set(boundRows.map((row) => String(JSON.parse(row.value_json))))

  if (event.id) {
    const byId = legacyUsers.find((row) => row.event_id === event.id && !boundSources.has(row.source))
    if (byId) {
      store.putMeta('legacy-turn', turnKey, byId.source, topicId)
      return true
    }
    // If event.id matches a live (non-legacy) receipt on this topic, never suppress.
    const liveReceipt = store.getReceipt(event.id)
    if (liveReceipt && liveReceipt.topic === topicId) return false
  }

  const incomingText = typeof event.text === 'string' ? normalizePromptText(event.text) : ''
  if (!incomingText) return false

  const byText = legacyUsers.find(
    (row) =>
      !boundSources.has(row.source) &&
      typeof row.text_body === 'string' &&
      normalizePromptText(row.text_body) === incomingText,
  )
  if (byText) {
    store.putMeta('legacy-turn', turnKey, byText.source, topicId)
    return true
  }
  return false
}

export function clearTopicInflight(store: Store, topicId: string): void {
  const rows = store.stmt('SELECT id FROM inflight WHERE topic_id = ?').all(topicId) as Array<{ id: string }>
  for (const row of rows) {
    store.removeInflight(row.id)
    const receipt = store.getReceipt(row.id)
    if (receipt && !TERMINAL_RECEIPT_STATES.has(receipt.state)) {
      receipt.state = 'unconfirmed'
      store.putReceipt(receipt)
    }
  }
}

export function recordDriverEventCatalog(store: Store, topic: Topic, event: NativeEvent): void {
  if (
    event.type === 'controls' &&
    Array.isArray(event.controls) &&
    event.controls.length > 0 &&
    topic.node &&
    topic.driver
  ) {
    const incoming = stripControlSessionState(event.controls).map((c) => ({ ...c, source: 'session' as const }))
    if (incoming.length > 0) {
      store.putMeta(DRIVER_CONTROLS_NS, `${topic.node}:${topic.driver}`, incoming, topic.node)
    }
  }

  if (event.type === 'commands' && Array.isArray(event.commands) && topic.node && topic.driver) {
    const incoming = sanitizeNativeCommands(event.commands)
    if (incoming.length > 0) {
      store.putMeta(DRIVER_COMMANDS_NS, driverCommandKey(topic.node, topic.driver, topic.cwd), incoming, topic.node)
      const nonRepo = incoming.filter((c) => c.scope !== 'repo')
      if (nonRepo.length > 0) {
        store.putMeta(DRIVER_COMMANDS_NS, driverCommandKey(topic.node, topic.driver), nonRepo, topic.node)
      }
    }
  }
}
