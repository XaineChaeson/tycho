import type { Machine } from '../../contracts/api.ts'
import { ensure, required, uid } from '../../contracts/errors.ts'
import type { DriverUpdateJob, DriverUpdateManager } from '../../host/driver-updates.ts'
import type { Change, Hub } from '../../host/hub.ts'
import { hasMatchingOriginScope, isTopicReadOnly } from '../../host/scope.ts'
import type { Route } from '../../host/server.ts'
import type { Store } from '../../store/store.ts'
import { inside } from '../../util/path.ts'
import { provider } from '../identity/groups.ts'
import { getWork } from '../work.ts'
import { digest, MAX_OP_TIMEOUT_MS, validate, type Action, type Result } from './execute.ts'

export type Origin = {
  actor: string
  node?: string
  topic?: string
  grant?: string
  multiProject?: boolean
}
export type NodeAccessMode = 'default_paired' | 'restricted' | 'none'

export type PairedNodeUser = {
  nodeId: string
  user: string
  platform: string
  uid?: number
  shell?: string
  accessMode: NodeAccessMode
  verifiedAt: number
}

type UpdateAction = Pick<Action, 'machine_id' | 'name' | 'user' | 'platform'> & {
  update: {
    driver: string
    adapter: string
    method: string
    key: string
    before: string
    target?: string
  }
  automatic: boolean
}

export type Operation = {
  id: string
  project: string
  origin: Origin
  request_id: string
  action: Action | UpdateAction
  state: 'pending' | 'rejected' | Result['state']
  at: number
  decided?: number
  result?: Result & {
    update_state?: DriverUpdateJob['state']
    after_version?: string
    error?: string
  }
}

const str = { type: 'string' }
const num = { type: 'integer' }
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled'])
const BUILTIN_UPDATE_METHODS = new Set([
  'npm',
  'npm-dsh',
  'brew',
  'pnpm',
  'bun',
  'claude-builtin',
  'agy-builtin',
])

function schema(properties: Record<string, unknown>, req: string[] = []) {
  return { type: 'object', properties, required: req, additionalProperties: false }
}

const EXEC_FIELDS = {
  machine_id: str,
  cwd: str,
  request_id: str,
  command: str,
  argv: { type: 'array', items: str },
  stdin: str,
  timeout_ms: num,
  work_id: str,
  claim_id: str,
}

export const tools = [
  {
    name: 'list_machines',
    readonly: true,
    category: 'ops' as const,
    description: '查看本项目允许的机器、系统用户和工作目录。仅查在线状态与版本请用 get_driver_status。',
    inputSchema: schema({}),
  },
  {
    name: 'exec_node',
    readonly: false,
    category: 'ops' as const,
    description:
      '向收件箱提交跨机操作，待主人逐条确认。用 list_machines 的 machine_id 和登记目录（或其子目录）cwd。command 或 argv 二选一，勿传凭据。同一操作始终用原 request_id。',
    inputSchema: schema(EXEC_FIELDS, ['machine_id', 'cwd', 'request_id']),
  },
  {
    name: 'get_node_operation',
    readonly: true,
    category: 'ops' as const,
    description:
      '按原 operation_id 查询跨机操作。省略编号则列出本人近期申请。completed 只表示进程退出，请核对退出码。unknown 禁止重做。',
    inputSchema: schema({ operation_id: str }),
  },
  {
    name: 'control_node',
    readonly: false,
    category: 'ops' as const,
    description: '取消或向正在运行的跨机操作发送进程信号。',
    inputSchema: schema(
      { operation_id: str, action: { enum: ['cancel', 'signal'] }, signal: str },
      ['operation_id'],
    ),
  },
]

export function normalizePlatform(platform: string | undefined): string {
  return (platform ?? '').trim().toLowerCase().split(/\s+/)[0] ?? ''
}

function splitWindowsDomain(user: string): { domain: string; name: string } {
  const trimmed = user.trim()
  const idx = trimmed.lastIndexOf('\\')
  return idx >= 0
    ? { domain: trimmed.slice(0, idx).toLowerCase(), name: trimmed.slice(idx + 1).toLowerCase() }
    : { domain: '', name: trimmed.toLowerCase() }
}

export function isPairedNodeUserMatch(
  paired: Pick<PairedNodeUser, 'user' | 'platform'>,
  current: Pick<Machine, 'user' | 'platform'>,
): boolean {
  if (!paired.user || !current.user) return false
  const pairedPlat = normalizePlatform(paired.platform)
  const currentPlat = normalizePlatform(current.platform)
  if (!pairedPlat || pairedPlat !== currentPlat) return false
  if (paired.user === current.user) return true
  if (currentPlat === 'win32') {
    const a = splitWindowsDomain(paired.user)
    const b = splitWindowsDomain(current.user)
    return Boolean(a.name) && a.name === b.name && (!a.domain || !b.domain || a.domain === b.domain)
  }
  return false
}

export function recordPairedNodeUser(store: Store, machine: Machine): PairedNodeUser | undefined {
  if (!machine.user) return undefined
  const existing = store.getMeta<PairedNodeUser>('paired-node-user', machine.id)
  if (existing) return existing
  const record: PairedNodeUser = {
    nodeId: machine.id,
    user: machine.user,
    platform: normalizePlatform(machine.platform),
    accessMode: 'default_paired',
    verifiedAt: Date.now(),
  }
  store.putMeta('paired-node-user', machine.id, record)
  return record
}

export function verifyPairedNodeUser(
  store: Store,
  nodeId: string,
  opts: { accessMode?: NodeAccessMode; uid?: number; shell?: string } = {},
): PairedNodeUser {
  const machine = store.needMachine(required(nodeId, '机器'))
  const existing = store.getMeta<PairedNodeUser>('paired-node-user', machine.id)
  const accessMode = opts.accessMode ?? existing?.accessMode ?? 'default_paired'
  ensure(['default_paired', 'restricted', 'none'].includes(accessMode), '不支持的机器访问策略')
  const record: PairedNodeUser = {
    nodeId: machine.id,
    user: required(machine.user, '目标机器尚未报告系统用户'),
    platform: normalizePlatform(machine.platform),
    ...(opts.uid !== undefined ? { uid: opts.uid } : {}),
    ...(opts.shell !== undefined ? { shell: opts.shell } : {}),
    accessMode,
    verifiedAt: Date.now(),
  }
  store.putMeta('paired-node-user', machine.id, record)
  return record
}

export function attach(hub: Hub): () => void {
  const syncAll = () => {
    for (const machine of hub.store.listMachines()) {
      if (machine.user) recordPairedNodeUser(hub.store, machine)
    }
  }
  syncAll()
  const onChange = (change: Change) => {
    if (change.type === 'state') syncAll()
  }
  hub.listeners.add(onChange)
  return () => {
    hub.listeners.delete(onChange)
  }
}

function cwdWithinFolders(folders: string[], cwd: string): boolean {
  return folders.some((root) => inside(root, cwd))
}

function assertWorkFence(store: Store, projectId: string, workId?: string, claimId?: string): void {
  if (!workId && !claimId) return
  ensure(workId, '校验接手凭据时必须指定工作编号。', 400)
  const work = getWork(store, workId)
  ensure(work, '工作记录不存在。', 404)
  ensure(work.project === projectId, '工作不在本项目内。', 403)
  if (claimId !== undefined) {
    ensure(work.claimId === claimId, '工作接手凭据已失效或被他人接手。', 409, 'CLAIM_FENCE_MISMATCH')
  }
}

function projectScope(hub: Hub, projectId: string, origin: Origin) {
  const { store } = hub
  const project = store.needProject(projectId)
  ensure(!project.archived, '项目已归档。', 403)
  const parent = project.parent ? store.needProject(project.parent) : undefined
  ensure(!parent || !parent.archived, '父项目已归档。', 403)
  const allowed = (node: string) =>
    [project, parent].every((scope) => !scope || (!scope.archived && (!scope.machines?.length || scope.machines.includes(node))))
  const valid = hasMatchingOriginScope(store, projectId, origin)
  ensure(valid && origin.actor, '原项目连接已撤销。', 403)
  if (origin.multiProject) store.needMachine(required(origin.node))
  if (origin.node) ensure(allowed(origin.node), '来源不在当前项目范围。', 403)
  const topic = origin.topic ? store.needTopic(origin.topic) : undefined
  if (topic) {
    ensure(!topic.archived && topic.node === origin.node && topic.project === projectId, '来源话题已改变。', 403)
  }
  const explicit = (id: string) => Boolean(project.machines?.includes(id) || parent?.machines?.includes(id))
  const visible = (machine: Machine): boolean => {
    const paired = store.getMeta<PairedNodeUser>('paired-node-user', machine.id)
    if (!allowed(machine.id) || !paired || !isPairedNodeUserMatch(paired, machine)) return false
    return paired.accessMode === 'default_paired' || (paired.accessMode === 'restricted' && explicit(machine.id))
  }
  return { allowed, visible, explicit, topic }
}

function resolveTarget(hub: Hub, projectId: string, origin: Origin, nodeId: string, update = false) {
  const { allowed, explicit, topic } = projectScope(hub, projectId, origin)
  ensure(allowed(nodeId) && (update || nodeId !== origin.node), '目标机器不在允许范围。', 403)
  ensure((!update || origin.grant) && !isTopicReadOnly(hub.store, topic, origin.actor), '连接已改为只读。', 403)
  const machine = hub.store.needMachine(nodeId)
  ensure(machine.user && hub.live.has(nodeId), '目标不在线或未报告执行用户。', 409)

  const paired = update
    ? hub.store.getMeta<PairedNodeUser>('paired-node-user', nodeId)
    : recordPairedNodeUser(hub.store, machine)
  ensure(paired, '请先核验目标机器的系统用户。', 403)
  ensure(paired.accessMode !== 'none', '目标机器已禁用跨机操作。', 403, 'NODE_ACCESS_DISABLED')
  ensure(
    isPairedNodeUserMatch(paired, machine),
    '目标机器系统用户指纹已变化，请主人重新核验后再执行。',
    403,
    'NODE_USER_MISMATCH',
  )
  ensure(
    paired.accessMode === 'default_paired' || (paired.accessMode === 'restricted' && explicit(nodeId)),
    '该受限机器需在项目范围中显式授权。',
    403,
    'NODE_ACCESS_RESTRICTED',
  )
  return {
    machine_id: machine.id,
    user: machine.user,
    name: machine.name,
    platform: machine.platform,
    folders: machine.folders,
  }
}

function extractSemver(raw?: string): string | undefined {
  return typeof raw === 'string' ? raw.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] : undefined
}

// Only the Host can choose an updater. Never accept a command, a plan or a policy flag from MCP.
function updateAction(
  hub: Hub,
  manager: DriverUpdateManager,
  project: string,
  origin: Origin,
  node: string,
  driver: string,
) {
  const { folders: _folders, ...machine } = resolveTarget(hub, project, origin, node, true)
  const drv = hub.store.needMachine(node).drivers.find((d) => d.id === driver)
  const plan = drv?.updatePlan
  ensure(
    drv?.version &&
      extractSemver(drv.version) &&
      drv.available !== false &&
      plan?.supported &&
      plan.key &&
      BUILTIN_UPDATE_METHODS.has(plan.method),
    '请在机器设置中检查安装方式，MCP 不运行自定义升级脚本。',
    409,
  )
  const adapter = provider(drv)
  const target = manager.cachedVersion(adapter)
  return {
    ...machine,
    update: {
      driver,
      adapter,
      method: plan.method,
      key: plan.key,
      before: drv.version,
      target,
    },
  }
}

export function checkUpdate(hub: Hub, manager: DriverUpdateManager, op: Operation): UpdateAction {
  const { action, origin, project } = op
  ensure('update' in action && !hub.paused && op.at > Date.now() - 900_000, '升级申请已失效或系统正在维护。', 409)
  const { automatic, ...expected } = action
  const current = updateAction(hub, manager, project, origin, action.machine_id, action.update.driver)
  ensure(digest(expected) === digest(current), '机器、版本或升级方案已变化，请重新申请。', 409)
  if (automatic) {
    const scope = projectScope(hub, project, origin)
    ensure(
      scope.explicit(action.machine_id) && manager.canAutoUpdate(action.machine_id, action.update),
      '自动升级授权已失效。',
      403,
    )
  }
  return action
}

async function approveUpdate(hub: Hub, manager: DriverUpdateManager, op: Operation): Promise<Operation> {
  const claimed = hub.store.write(() => {
    const latest = hub.store.needOperation<Operation>(op.id)
    ensure(latest.state === 'pending', '申请已处理。', 409)
    const { machine_id: node, update } = checkUpdate(hub, manager, latest)
    const active = manager.latestJobFor(node, update.driver)?.state
    ensure(active !== 'waiting_idle' && active !== 'updating', '该工具已经有升级任务。', 409)
    const next: Operation = {
      ...latest,
      state: 'running',
      decided: latest.decided ?? Date.now(),
      result: {
        state: 'running',
        update_state: 'waiting_idle',
      },
    }
    hub.store.putOperation(next)
    hub.changed()
    return { op: next, node, driver: update.driver }
  })

  try {
    await manager.runUpdates([{ node: claimed.node, driver: claimed.driver }], claimed.op.id)
  } catch (err) {
    try {
      hub.store.write(() => {
        const current = hub.store.getOperation<Operation>(claimed.op.id)
        const registered = manager.listJobs().some((j) => j.operationId === claimed.op.id)
        if (current && current.state === 'running' && !registered) {
          hub.store.putOperation({ ...current, state: 'pending', decided: undefined, result: undefined })
          hub.changed()
        }
      })
    } catch {
      /* store closing */
    }
    throw err
  }
  return hub.store.needOperation<Operation>(claimed.op.id)
}

function save(hub: Hub, op: Operation): Operation {
  hub.store.putOperation(op)
  hub.changed()
  return op
}

function formatStatus(op: Operation) {
  const base = {
    operation_id: op.id,
    request_id: op.request_id,
    machine_id: op.action.machine_id,
    at: op.at,
  }
  if (!('update' in op.action)) {
    return { ...base, ...op.result, state: op.state }
  }
  const { update, automatic } = op.action
  const state = op.state === 'pending' && op.at <= Date.now() - 900_000 ? 'expired' : op.state
  return {
    ...base,
    state,
    driver_id: update.driver,
    method: update.method,
    automatic,
    target_version: extractSemver(update.target),
    after_version: extractSemver(op.result?.after_version),
    update_state: op.result?.update_state,
  }
}

function projectOperationView(op: Operation, includeOutput: boolean): Operation {
  if (includeOutput || !op.result) return op
  const { stdout: _stdout, stderr: _stderr, ...safeResult } = op.result
  return { ...op, result: safeResult }
}

async function dispatch(hub: Hub, opId: string, readOnly: boolean): Promise<Operation> {
  const { store } = hub
  let op: Operation

  if (!readOnly) {
    op = store.write(() => {
      const latest = store.needOperation<Operation>(opId)
      ensure(latest.state === 'pending' && latest.at > Date.now() - 900_000, '操作已处理或已过期。', 409)
      ensure(!('update' in latest.action), '升级不能作为命令执行。', 409)
      assertWorkFence(store, latest.project, latest.action.work_id, latest.action.claim_id)
      const current = resolveTarget(hub, latest.project, latest.origin, latest.action.machine_id)
      ensure(
        cwdWithinFolders(current.folders, latest.action.cwd) &&
          latest.action.name === current.name &&
          latest.action.platform === current.platform &&
          latest.action.user === current.user,
        '执行环境已变化。',
        409,
      )
      latest.decided = Date.now()
      latest.state = 'running'
      store.putOperation(latest)
      hub.changed()
      return latest
    })
  } else {
    op = store.needOperation<Operation>(opId)
    ensure(!('update' in op.action), '升级回执由主机自动查询。', 409)
  }

  const { action, id } = op
  const hash = digest(action)
  try {
    const value = await hub.query(
      action.machine_id,
      'operation',
      JSON.stringify({ id, hash, read: readOnly, action: readOnly ? undefined : action }),
    )
    if (
      value?.id === id &&
      value.digest === hash &&
      ['failed', 'unknown', 'completed', 'cancelled', 'running'].includes(value.result?.state)
    ) {
      op.state = value.result.state
      op.result = value.result
    }
  } catch {
    // A transport failure does not prove the operation failed.
  }

  return store.write(() => {
    const current = store.needOperation<Operation>(id)
    if (TERMINAL_STATES.has(current.state)) return current
    if (!readOnly && op.state === 'running') op.state = 'unknown'
    if (readOnly && op.state === 'unknown') return current
    store.putOperation(op)
    hub.changed()
    return op
  })
}

export async function controlOperation(
  hub: Hub,
  opId: string,
  action: 'cancel' | 'signal' = 'cancel',
  signal?: string,
): Promise<{ operation_id: string; controlled: boolean; state: string; signal?: string }> {
  const op = hub.store.needOperation<Operation>(required(opId, '操作编号'))
  ensure(!('update' in op.action), '升级不接受进程控制。', 409)
  ensure(op.state === 'running' || op.state === 'unknown', '当前操作未在运行中。', 409)
  const reply = (await hub.query(
    op.action.machine_id,
    'control_op',
    JSON.stringify({ id: op.id, action, signal }),
  )) as { controlled: boolean; state: string; signal?: string }
  return { operation_id: op.id, ...reply }
}

export async function tool(
  hub: Hub,
  projectId: string,
  name: string,
  args: any,
  origin: Origin,
  manager?: DriverUpdateManager,
) {
  const { allowed, visible, explicit } = projectScope(hub, projectId, origin)
  if (name === 'list_machines') {
    return hub.store
      .listMachines()
      .filter((m) => allowed(m.id))
      .map((m) => {
        const paired = hub.store.getMeta<PairedNodeUser>('paired-node-user', m.id)
        return {
          machine_id: m.id,
          name: m.name,
          current: m.id === origin.node,
          online: hub.live.has(m.id),
          platform: m.platform,
          user: m.user,
          access_mode: paired?.accessMode ?? 'default_paired',
          user_verified: !paired || isPairedNodeUserMatch(paired, m),
          folders: m.folders,
          native_commands: m.drivers.map((d) => d.id),
        }
      })
  }
  const mine = () =>
    hub.store.listOperations<Operation>(projectId).filter((o) => {
      if (o.origin.actor !== origin.actor || !allowed(o.action.machine_id)) return false
      if (!('update' in o.action)) return true
      const machine = hub.store.getMachine(o.action.machine_id)
      return Boolean(machine && visible(machine))
    })

  if (name === 'get_driver_status') {
    ensure(
      manager &&
        !Array.isArray(args) &&
        Object.keys(args).every((k) => k === 'machine_id' || k === 'request_id'),
      '查询参数无效。',
    )
    const node = args.machine_id === undefined ? undefined : required(args.machine_id)
    if (node) {
      ensure(allowed(node) && visible(hub.store.needMachine(node)), '目标机器不在项目范围。', 403)
    }
    if (args.request_id !== undefined) {
      const op = mine().find(
        (o) => o.request_id === args.request_id && (!node || o.action.machine_id === node),
      )
      ensure(op && 'update' in op.action, '没有找到原升级申请。', 404)
      return formatStatus(op)
    }
    return hub.store
      .listMachines()
      .filter((m) => (!node || m.id === node) && visible(m))
      .map((m) => ({
        machine_id: m.id,
        name: m.name,
        online: hub.live.has(m.id),
        drivers: m.drivers.map((d) => ({
          driver_id: d.id,
          version: extractSemver(d.version),
          target_version: extractSemver(manager.cachedVersion(provider(d))),
          update_state: manager.latestJobFor(m.id, d.id)?.state,
        })),
      }))
  }

  if (name === 'get_node_operation') {
    if (!args.operation_id) {
      return mine()
        .slice(-20)
        .reverse()
        .map((o) => formatStatus({ ...o, result: undefined }))
    }
    const op = mine().find((o) => o.id === args.operation_id)
    ensure(op, '没有找到原操作。', 404)
    if ('update' in op.action) return formatStatus(op)
    if (op.state === 'unknown' || (op.state === 'running' && Date.now() - (op.decided ?? 0) > 45_000)) {
      const checked = await dispatch(hub, op.id, true)
      ensure(projectScope(hub, projectId, origin).allowed(op.action.machine_id), '项目范围已变化。', 403)
      return formatStatus(checked)
    }
    return formatStatus(op)
  }

  if (name === 'control_node') {
    const op = mine().find((o) => o.id === required(args.operation_id, '操作编号'))
    ensure(op, '没有找到原操作。', 404)
    return controlOperation(hub, op.id, args.action ?? 'cancel', args.signal)
  }

  const { request_id, command, argv, stdin, timeout_ms, work_id, claim_id } = args
  ensure(
    typeof request_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(request_id),
    '请提供本次操作的稳定编号。',
  )
  const existing = hub.store
    .listOperations<Operation>(projectId)
    .find((o) => o.origin.actor === origin.actor && o.request_id === request_id)

  if (name === 'request_driver_update') {
    ensure(
      manager &&
        Object.keys(args).every((k) => k === 'machine_id' || k === 'driver_id' || k === 'request_id'),
      '升级参数无效。',
    )
    const node = required(args.machine_id)
    const driver = required(args.driver_id)
    ensure(allowed(node), '目标机器不在项目范围。', 403)
    if (existing) {
      ensure(visible(hub.store.needMachine(node)), '机器访问授权已变化。', 403)
      ensure(
        'update' in existing.action &&
          existing.action.machine_id === node &&
          existing.action.update.driver === driver,
        '原编号已用于不同操作。',
        409,
      )
      return formatStatus(existing)
    }
    const action = updateAction(hub, manager, projectId, origin, node, driver)
    const active = manager.latestJobFor(node, driver)?.state
    ensure(!hub.paused && active !== 'waiting_idle' && active !== 'updating', '系统维护中或该工具已有升级任务。', 409)
    const automatic = Boolean(explicit(node) && manager.canAutoUpdate(node, action.update))
    const op = save(hub, {
      id: `op_${uid()}`,
      project: projectId,
      origin,
      request_id,
      action: { ...action, automatic },
      state: 'pending',
      at: Date.now(),
    })
    return formatStatus(automatic ? await approveUpdate(hub, manager, op) : op)
  }

  ensure(name === 'exec_node' && Object.keys(args).every((k) => Object.hasOwn(EXEC_FIELDS, k)), '申请参数无效。')
  if (timeout_ms !== undefined) {
    ensure(
      typeof timeout_ms === 'number' &&
        Number.isInteger(timeout_ms) &&
        timeout_ms >= 1_000 &&
        timeout_ms <= MAX_OP_TIMEOUT_MS,
      '超时参数无效。',
    )
  }
  assertWorkFence(hub.store, projectId, work_id, claim_id)

  const { folders, ...machine } = resolveTarget(hub, projectId, origin, required(args.machine_id))
  ensure(cwdWithinFolders(folders, args.cwd), '请选择登记目录或其子目录。', 403)
  const action: Action = {
    ...machine,
    cwd: args.cwd,
    ...(command !== undefined ? { command } : {}),
    ...(argv !== undefined ? { argv } : {}),
    ...(stdin !== undefined ? { stdin } : {}),
    ...(timeout_ms !== undefined ? { timeout_ms } : {}),
    ...(work_id !== undefined ? { work_id } : {}),
    ...(claim_id !== undefined ? { claim_id } : {}),
  }
  validate(action)
  if (existing) {
    ensure(digest(existing.action) === digest(action), '原编号已用于不同操作。', 409)
    return formatStatus(existing)
  }
  return formatStatus(
    save(hub, {
      id: `op_${uid()}`,
      project: projectId,
      origin,
      request_id,
      action,
      state: 'pending',
      at: Date.now(),
    }),
  )
}

export const route: Route = async ({ url, method, body, store, hub, driverUpdates }) => {
  if (url.pathname === '/api/operation/control') {
    ensure(method === 'POST', '请核对本次操作。', 405)
    return controlOperation(hub, required(body.id ?? body.operation_id, '操作编号'), body.action ?? 'cancel', body.signal)
  }

  if (url.pathname === '/api/operations/node-access') {
    if (method === 'GET') {
      const nodeId = url.searchParams.get('node')
      if (nodeId) return store.getMeta<PairedNodeUser>('paired-node-user', nodeId) ?? null
      return store
        .listMachines()
        .map((m) => {
          const paired = store.getMeta<PairedNodeUser>('paired-node-user', m.id) ?? null
          return {
            nodeId: m.id,
            currentUser: m.user,
            currentPlatform: m.platform,
            paired,
            matched: !paired || isPairedNodeUserMatch(paired, m),
          }
        })
    }
    ensure(method === 'POST', '请核对本次操作。', 405)
    const updated = verifyPairedNodeUser(store, required(body.node, '机器'), {
      accessMode: body.accessMode,
      uid: body.uid,
      shell: body.shell,
    })
    hub.changed()
    return updated
  }

  if (url.pathname !== '/api/operations') return
  if (method === 'GET') {
    const id = url.searchParams.get('id')
    if (id) {
      const includeOutput = url.searchParams.get('includeOutput') !== 'false'
      return projectOperationView(store.needOperation<Operation>(id), includeOutput)
    }
    const project = url.searchParams.get('project') || undefined
    const rawLimit = Number(url.searchParams.get('limit') ?? 50)
    const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50
    const includeOutput = url.searchParams.get('includeOutput') === 'true'
    const rows = project
      ? store.listOperations<Operation>(project).reverse().slice(0, limit)
      : store.listRecentOperations<Operation>(limit)
    return rows.map((op) => projectOperationView(op, includeOutput))
  }

  ensure(method === 'POST', '请核对本次操作。', 405)
  const op = store.needOperation<Operation>(required(body.id))
  if (body.decision === 'refresh') {
    ensure(
      op.state === 'unknown' || (op.state === 'running' && Date.now() - (op.decided ?? 0) > 45_000),
      '请等待原操作回执。',
      409,
    )
    return dispatch(hub, op.id, true)
  }
  if (body.decision === 'cancel') {
    return controlOperation(hub, op.id, 'cancel')
  }
  ensure(op.state === 'pending', '该申请已处理。', 409)
  if (body.decision === 'reject') {
    return store.write(() => {
      const latest = store.needOperation<Operation>(op.id)
      ensure(latest.state === 'pending', '该申请已处理。', 409)
      return save(hub, { ...latest, state: 'rejected', decided: Date.now() })
    })
  }
  ensure(body.decision === 'approve', '请选择是否执行。')
  return 'update' in op.action ? approveUpdate(hub, driverUpdates, op) : dispatch(hub, op.id, false)
}
