import { ensure, required, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import { hasMatchingOriginScope } from '../../host/scope.ts'
import type { Route } from '../../host/server.ts'
import { digest, validate, type Action, type Result } from './execute.ts'

export type Origin = { actor: string; node?: string; topic?: string }

export type Operation = {
  id: string
  project: string
  origin: Origin
  request_id: string
  action: Action
  state: 'pending' | 'rejected' | Result['state']
  at: number
  decided?: number
  result?: Result
}

const str = { type: 'string' }

function schema(properties: Record<string, unknown>, req: string[] = []) {
  return { type: 'object', properties, required: req, additionalProperties: false }
}

export const tools = [
  {
    name: 'list_machines',
    description: '查看本项目允许的机器、系统用户和工作目录。本机使用原生工具。',
    inputSchema: schema({}),
  },
  {
    name: 'exec_node',
    description:
      '向收件箱提交跨机操作，待主人逐条确认。用 list_machines 的 machine_id 和 cwd。command 或 argv 二选一，勿传凭据。同一操作始终用原 request_id。用 get_node_operation 查收，不要重新提请。',
    inputSchema: schema(
      { machine_id: str, cwd: str, request_id: str, command: str, argv: { type: 'array', items: str }, stdin: str },
      ['machine_id', 'cwd', 'request_id'],
    ),
  },
  {
    name: 'get_node_operation',
    description:
      '按原 operation_id 查询跨机操作。省略编号则列出本人近期申请。completed 只表示进程退出，请核对退出码。unknown 禁止重做。',
    inputSchema: schema({ operation_id: str }),
  },
]

function projectScope(hub: Hub, projectId: string, origin: Origin) {
  const { store } = hub
  const project = store.needProject(projectId)
  ensure(project.mcp && !project.archived, '该项目的 MCP 已停用。', 403)
  const parent = project.parent ? store.needProject(project.parent) : undefined
  const allowed = (node: string) =>
    [project, parent].every((scope) => !scope || (!scope.archived && (!scope.machines?.length || scope.machines.includes(node))))
  const valid = hasMatchingOriginScope(store, projectId, origin)
  ensure(valid && origin.actor, '原项目连接已撤销。', 403)
  if (origin.node) ensure(allowed(origin.node), '来源不在当前项目范围。', 403)
  if (origin.topic) {
    const topic = store.needTopic(origin.topic)
    ensure(!topic.archived && topic.node === origin.node && topic.project === projectId, '来源话题已改变。', 403)
  }
  return allowed
}

function resolveTarget(hub: Hub, projectId: string, origin: Origin, nodeId: string) {
  const allowed = projectScope(hub, projectId, origin)
  ensure(allowed(nodeId) && nodeId !== origin.node, '仅允许向项目内的其他机器提出申请。', 403)
  const machine = hub.store.needMachine(nodeId)
  ensure(machine.user && hub.live.has(nodeId), '目标不在线或未报告执行用户。', 409)
  return {
    machine_id: machine.id,
    user: machine.user,
    name: machine.name,
    platform: machine.platform,
    folders: machine.folders,
  }
}

function save(hub: Hub, op: Operation): Operation {
  hub.store.putOperation(op)
  hub.changed()
  return op
}

function formatStatus(op: Operation) {
  return {
    operation_id: op.id,
    request_id: op.request_id,
    machine_id: op.action.machine_id,
    at: op.at,
    ...op.result,
    state: op.state,
  }
}

async function dispatch(hub: Hub, op: Operation, readOnly: boolean): Promise<Operation> {
  const { action, id } = op
  const hash = digest(action)
  if (!readOnly) {
    ensure(op.state === 'pending' && op.at > Date.now() - 900_000, '操作已处理或已过期。', 409)
    const current = resolveTarget(hub, op.project, op.origin, action.machine_id)
    ensure(
      current.folders.includes(action.cwd) &&
        action.name === current.name &&
        action.platform === current.platform &&
        action.user === current.user,
      '执行环境已变化。',
      409,
    )
    op.decided = Date.now()
    op.state = 'running'
    save(hub, op)
  }
  try {
    const value = await hub.query(
      action.machine_id,
      'operation',
      JSON.stringify({ id, hash, read: readOnly, action: readOnly ? undefined : action }),
    )
    if (value?.id === id && value.digest === hash && ['failed', 'unknown', 'completed'].includes(value.result?.state)) {
      op.state = value.result.state
      op.result = value.result
    }
  } catch {
    // A transport failure does not prove the operation failed.
  }
  const current = hub.store.needOperation<Operation>(id)
  if (current.state === 'completed' || current.state === 'failed') return current
  if (op.state === 'running') op.state = 'unknown'
  if (readOnly && op.state === 'unknown') return current
  return save(hub, op)
}

export async function tool(hub: Hub, projectId: string, name: string, args: any, origin: Origin) {
  const allowed = projectScope(hub, projectId, origin)
  if (name === 'list_machines') {
    return hub.store
      .listMachines()
      .filter((m) => allowed(m.id))
      .map((m) => ({
        machine_id: m.id,
        name: m.name,
        current: m.id === origin.node,
        online: hub.live.has(m.id),
        platform: m.platform,
        user: m.user,
        folders: m.folders,
        native_commands: m.drivers.map((d) => d.id),
      }))
  }
  const mine = () =>
    hub.store
      .listOperations<Operation>(projectId)
      .filter((o) => o.origin.actor === origin.actor && allowed(o.action.machine_id))

  if (name === 'get_node_operation') {
    if (!args.operation_id) {
      return mine()
        .slice(-20)
        .reverse()
        .map((o) => formatStatus({ ...o, result: undefined }))
    }
    const op = mine().find((o) => o.id === args.operation_id)
    ensure(op, '没有找到原操作。', 404)
    if (op.state === 'unknown' || (op.state === 'running' && Date.now() - (op.decided ?? 0) > 45_000)) {
      const checked = await dispatch(hub, op, true)
      ensure(projectScope(hub, projectId, origin)(op.action.machine_id), '项目范围已变化。', 403)
      return formatStatus(checked)
    }
    return formatStatus(op)
  }

  ensure(
    name === 'exec_node' &&
      Object.keys(args).every((k) => ['machine_id', 'cwd', 'request_id', 'argv', 'command', 'stdin'].includes(k)),
    '申请参数无效。',
  )
  const { request_id, command, argv, stdin } = args
  ensure(
    typeof request_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(request_id),
    '请提供本次操作的稳定编号。',
  )
  const { folders, ...machine } = resolveTarget(hub, projectId, origin, required(args.machine_id))
  ensure(folders.includes(args.cwd), '请选择登记的工作目录。', 403)
  const action: Action = { ...machine, cwd: args.cwd, command, argv, stdin }
  validate(action)

  const existing = mine().find((o) => o.request_id === request_id)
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

export const route: Route = async ({ url, method, body, store, hub }) => {
  if (url.pathname !== '/api/operations') return
  if (method === 'GET') {
    return store.listRecentOperations<Operation>(100)
  }
  ensure(method === 'POST', '请核对本次操作。', 405)
  const op = store.needOperation<Operation>(required(body.id))
  if (body.decision === 'refresh') {
    ensure(op.state === 'unknown' || (op.state === 'running' && Date.now() - (op.decided ?? 0) > 45_000), '请等待原操作回执。', 409)
    return dispatch(hub, op, true)
  }
  ensure(op.state === 'pending', '该申请已处理。', 409)
  if (body.decision === 'reject') {
    return save(hub, { ...op, state: 'rejected', decided: Date.now() })
  }
  ensure(body.decision === 'approve', '请选择是否执行。')
  return dispatch(hub, op, false)
}
