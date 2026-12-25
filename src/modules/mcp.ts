import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { mintProjectScope, revokeProjectScopes, verifyBearerScope } from '../host/scope.ts'
import { content, type Request, type Route } from '../host/server.ts'
import * as operations from './operations/index.ts'
import * as proposals from './proposals.ts'
import * as wiki from './wiki/index.ts'
import { changeWork, effective, type Work } from './work.ts'

const changes: Record<string, string> = {
  create_work: 'create',
  claim_work: 'claim',
  release_work: 'release',
  record_progress: 'progress',
  report_work: 'report',
  append_request: 'request',
  correct_request: 'revision',
  withdraw_request: 'withdraw',
}

const descriptors: Record<string, string> = {
  project_context: '查看项目近况、工作记录与关联话题。',
  workspace_status: '查看本项目已登记的执行范围。',
  list_work: '列出项目工作。',
  get_work: '核对有效要求、补充、更正、进度和报告。',
  create_work: '用户明确另开工作时创建，提供 name、text。不会启动模型。',
  claim_work: '接手工作。',
  release_work: '交还工作。',
  record_progress: '记录当前进度。',
  report_work: '保留报告和依据。',
  append_request: '记录用户明确补充的要求。',
  correct_request: '更正指定原始消息。',
  withdraw_request: '按用户指令撤回指定原文。',
  list_contacts: '列出允许联系的项目。',
  send_mail: '向授权的协作项目寄送工作信息，不会自动执行。',
  list_mail: '列出收到的协作信息。',
}

const tools = [
  ...Object.entries(descriptors).map(([name, description]) => {
    const fields = changes[name]
      ? [
          ...(name === 'create_work' ? ['name'] : ['work_id']),
          ...(['revision', 'withdraw'].includes(changes[name]) ? ['ref'] : []),
          ...(['claim', 'release', 'withdraw'].includes(changes[name]) ? [] : ['text']),
        ]
      : name === 'send_mail'
        ? ['target', 'text']
        : name === 'get_work'
          ? ['work_id']
          : []
    return {
      name,
      description,
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(fields.map((k) => [k, { type: 'string' }])),
        required: fields,
        additionalProperties: false,
      },
    }
  }),
  ...wiki.tools,
  ...operations.tools,
  ...proposals.tools,
]

function resolveScope(req: Request) {
  const token = verifyBearerScope(req.store, req.req.headers.authorization)
  ensure(token, '未登记的项目连接', 401)
  const topic = token.topicId ? req.store.needTopic(token.topicId) : undefined
  const project = req.store.needProject(required(topic?.project ?? token.projectId))
  const parent = project.parent ? req.store.needProject(project.parent) : undefined
  ensure(
    project.mcp &&
      !project.archived &&
      !parent?.archived &&
      (!topic || (!topic.archived && topic.node === token.nodeId)),
    '项目已停止共享',
    403,
  )
  if (token.nodeId) {
    // Pausing project chat must NEVER block MCP/Core access.
    req.hub.allowed(project, token.nodeId, { requireChat: false })
  }
  return {
    project,
    topic,
    key: token.tokenHash,
    actor: token.actor ?? `topic:${topic?.id}`,
  }
}

async function callTool(req: Request, name: string, args: any) {
  const { store, hub } = req
  const { project, topic, actor, key } = resolveScope(req)

  if (proposals.tools.some((t) => t.name === name)) {
    return proposals.tool(hub, project, actor, key, name, args)
  }
  if (operations.tools.some((t) => t.name === name)) {
    return operations.tool(hub, project.id, name, args, { actor, node: topic?.node, topic: topic?.id })
  }
  if (wiki.tools.some((t) => t.name === name)) {
    return wiki.tool(hub, project.id, name, args)
  }

  const works = () => store.listWork<Work>(project.id).reverse()
  const summary = (w: Work) => ({
    id: w.id,
    name: w.name,
    state: w.state,
    at: w.at,
    holder: w.holder,
    version: w.version,
  })

  if (name === 'project_context') {
    return {
      project: { id: project.id, name: project.name, note: project.note },
      topic: topic?.id,
      work: works().slice(0, 12).map(summary),
    }
  }
  if (name === 'workspace_status') {
    return {
      project: project.name,
      folder: topic?.cwd ?? project.cwd,
      machine: topic?.node ?? project.node,
      driver: topic?.driver ?? project.driver,
    }
  }
  if (name === 'list_work') return works().map(summary)
  if (name === 'get_work') {
    const work = store.needWork<Work>(required(args.work_id))
    ensure(work.project === project.id, '工作不在本项目内', 403)
    return { ...work, effective: effective(work) }
  }
  if (Object.hasOwn(changes, name)) {
    return changeWork(
      hub,
      project.id,
      {
        action: changes[name],
        id: name === 'create_work' ? undefined : required(args.work_id),
        name: args.name,
        topic: topic?.id,
        ref: args.ref,
        text: args.text,
      },
      actor,
    )
  }
  if (name === 'list_contacts') {
    return store
      .listProjects()
      .filter((x) => !x.archived && project.contacts?.includes(x.id))
      .map(({ id, name: projectName }) => ({ id, name: projectName }))
  }
  if (name === 'list_mail') return store.listMail(project.id)
  if (name === 'send_mail') {
    const target = store.needProject(required(args.target))
    ensure(!target.archived && project.contacts?.includes(target.id), '没有此联系对象', 403)
    const id = uid()
    store.putMail({ id, from: project.id, to: target.id, text: required(args.text, '内容', 8192), at: Date.now() })
    hub.changed()
    return { id }
  }
  throw new Fault('未知工具', 404)
}

export const publicRoute: Route = async (req) => {
  if (req.url.pathname !== '/mcp') return
  ensure(req.method === 'POST', '请使用 MCP 请求', 405)
  resolveScope(req)
  const message = JSON.parse((await content(req.req, 1024 * 1024)).toString())
  const { id, method, params } = message
  const reply = (result: unknown) => ({ id, jsonrpc: '2.0', result })

  if (method === 'initialize') {
    return reply({
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'tycho', version: '3.0.0-dev' },
    })
  }
  if (method === 'ping') return reply({})
  if (String(method).startsWith('notifications/')) {
    req.res.writeHead(202).end()
    return
  }
  if (method === 'tools/list') return reply({ tools })
  if (method !== 'tools/call') {
    return { id, jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' } }
  }
  try {
    const result = await callTool(req, required(params?.name), params.arguments ?? {})
    return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] })
  } catch (err) {
    return reply({
      isError: true,
      content: [{ type: 'text', text: err instanceof Fault ? err.message : '工具请求未完成' }],
    })
  }
}

export const route: Route = ({ store, method, url, body }) => {
  if (url.pathname !== '/api/mcp' || method !== 'POST') return
  const project = store.needProject(required(body.project))
  if (body.revoke) {
    revokeProjectScopes(store, project.id)
    return { ok: true }
  }
  ensure(project.mcp && !project.archived, '请先启用此项目的 MCP')
  const secret = mintProjectScope(store, project.id, `mcp:${uid()}`)
  return { secret }
}
