import type { Project, Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { hashScopeToken, isTopicReadOnly, mintProjectScope, revokeProjectScopes, verifyBearerScope } from '../host/scope.ts'
import { content, type Request, type Route } from '../host/server.ts'
import * as operations from './operations/index.ts'
import * as proposals from './proposals.ts'
import * as skills from './skills/index.ts'
import type { Vault } from './wiki/git.ts'
import * as wiki from './wiki/index.ts'
import {
  listContactableProjects,
  listMail as workListMail,
  sendMail as workSendMail,
} from './mail.ts'
import {
  changeWork,
  effective,
  handoffToTycho as workHandoffToTycho,
  type Work,
} from './work.ts'

export type McpToolDef = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  readonly?: boolean
  category?: 'core' | 'work' | 'mail' | 'wiki' | 'ops' | 'proposals' | 'skills' | 'handoff'
}

export type McpResourceDef = { uri: string; name: string; description?: string; mimeType?: string }
export type McpResourceContent = { uri: string; mimeType?: string; text: string }

export type McpScope = {
  project?: Project
  projects: Project[]
  topic?: Topic
  nodeId?: string
  key: string
  actor: string
  readOnly: boolean
  wikiOnly: boolean
  multiProject: boolean
}

export type McpContext = { req: Request; scope: McpScope }

export type ToolProvider = {
  id: string
  tools(ctx: McpContext): McpToolDef[]
  call(ctx: McpContext, name: string, args: Record<string, any>): Promise<unknown> | unknown
}

export type ResourceProvider = {
  id: string
  list(ctx: McpContext): Promise<McpResourceDef[]> | McpResourceDef[]
  read(ctx: McpContext, uri: string): Promise<McpResourceContent | null> | McpResourceContent | null
}

export type McpCallbacks = {
  workspaceStatus?: (ctx: McpContext, project: Project) => Promise<unknown> | unknown
  checkpointWorkspace?: (ctx: McpContext, project: Project, args: Record<string, any>) => Promise<unknown> | unknown
  copyWorkspace?: (ctx: McpContext, project: Project, args: Record<string, any>) => Promise<unknown> | unknown
  handoffToTycho?: (ctx: McpContext, project: Project, args: Record<string, any>) => Promise<unknown> | unknown
}

const customToolProviders = new Map<string, ToolProvider>()
const customResourceProviders = new Map<string, ResourceProvider>()
let callbacks: McpCallbacks = {}

export function registerToolProvider(provider: ToolProvider): void {
  customToolProviders.set(provider.id, provider)
}
export function unregisterToolProvider(id: string): boolean {
  return customToolProviders.delete(id)
}
export function registerResourceProvider(provider: ResourceProvider): void {
  customResourceProviders.set(provider.id, provider)
}
export function unregisterResourceProvider(id: string): boolean {
  return customResourceProviders.delete(id)
}
export function setMcpCallbacks(next: McpCallbacks): void {
  callbacks = { ...callbacks, ...next }
}

const str = { type: 'string' }
const objSchema = (props: Record<string, unknown>, req: string[] = []) => ({
  type: 'object',
  properties: props,
  required: req,
  additionalProperties: false,
})

function def(
  name: string,
  description: string,
  props: Record<string, unknown>,
  req: string[],
  category: McpToolDef['category'],
  readonly = false,
): McpToolDef {
  return { name, description, inputSchema: objSchema(props, req), category, readonly }
}

const WORK_ACTIONS: Record<string, string> = {
  create_work: 'create',
  claim_work: 'claim',
  release_work: 'release',
  record_progress: 'progress',
  report_work: 'report',
  append_request: 'request',
  correct_request: 'revision',
  withdraw_request: 'withdraw',
}

function projectAllowedOnNode(req: Request, project: Project, nodeId: string | undefined): boolean {
  if (project.archived) return false
  const parent = project.parent ? req.store.getProject(project.parent) : undefined
  if (project.parent && (!parent || parent.archived)) return false
  if (!nodeId) return true
  return [project, parent].every((p) => !p || !p.machines?.length || p.machines.includes(nodeId))
}

function resolveScope(req: Request, wikiEndpoint: boolean): McpScope {
  const token = verifyBearerScope(req.store, req.req.headers.authorization)
  ensure(token, '未登记的项目连接', 401)
  const actor = token.actor ?? `topic:${token.topicId}`
  const wikiOnly = wikiEndpoint || actor.startsWith('wiki:')
  const nodeId = token.nodeId
  const multiProject = token.projectId === '*'
  const topic = !multiProject && token.topicId ? req.store.needTopic(token.topicId) : undefined
  const baseScope = {
    actor,
    nodeId,
    topic,
    wikiOnly,
    multiProject,
    key: token.tokenHash,
    readOnly: isTopicReadOnly(req.store, topic, actor),
  }

  if (multiProject) {
    if (nodeId) req.store.needMachine(nodeId)
    const eligible = req.store.listProjects().filter((p) => projectAllowedOnNode(req, p, nodeId))
    const headerProject = String(req.req.headers['x-tycho-project'] ?? '').trim()
    const explicit = headerProject ? eligible.find((p) => p.id === headerProject) : undefined
    if (headerProject) ensure(explicit, '项目不在当前节点授权范围内', 403)
    return {
      ...baseScope,
      project: explicit ?? (eligible.length === 1 ? eligible[0] : undefined),
      projects: eligible,
    }
  }

  const project = req.store.needProject(required(topic?.project ?? token.projectId))
  ensure(
    projectAllowedOnNode(req, project, nodeId) && (!topic || (!topic.archived && topic.node === nodeId)),
    '项目已停止共享',
    403,
  )
  return { ...baseScope, project, projects: [project] }
}

function resolveProjectForCall(req: Request, scope: McpScope, args: Record<string, any>): Project {
  if (!scope.multiProject && scope.project) return scope.project
  const projectId = typeof args.project_id === 'string' && args.project_id.trim() ? args.project_id.trim() : undefined
  if (projectId) {
    const matched = scope.projects.find((p) => p.id === projectId)
    ensure(matched, '项目不在当前连接授权范围内', 403)
    return matched
  }
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
  if (cwd) {
    const byProject = scope.projects.find((p) => p.cwd === cwd)
    if (byProject) return byProject
    const byTopic = req.store
      .listTopics()
      .find((t) => !t.archived && t.cwd === cwd && scope.projects.some((p) => p.id === t.project))
    if (byTopic) return scope.projects.find((p) => p.id === byTopic.project)!
  }
  if (scope.project) return scope.project
  ensure(scope.projects.length === 1, '请提供 project_id 或 cwd 以选择目标项目', 400)
  return scope.projects[0]!
}

function stripProjectSelector(args: Record<string, any>): Record<string, any> {
  if (!Object.hasOwn(args, 'project_id')) return args
  const { project_id: _ignored, ...rest } = args
  return rest
}

function hasWikiAccess(req: Request, scope: McpScope): boolean {
  const vaults = req.store.listVaults<Vault>()
  return scope.projects.some((p) => vaults.some((v) => wiki.vaultAccessible(req.hub, v, p.id)))
}

function hasCrossMachineAccess(req: Request, scope: McpScope): boolean {
  if (scope.multiProject) return false
  return req.store
    .listMachines()
    .some((m) => m.id !== scope.nodeId && scope.projects.some((p) => projectAllowedOnNode(req, p, m.id)))
}

// --- Built-in Tool Providers ---

const coreToolProvider: ToolProvider = {
  id: 'builtin:core',
  tools({ scope }) {
    if (scope.wikiOnly) return []
    const p = scope.multiProject ? { project_id: str } : {}
    const list: McpToolDef[] = [
      def('project_context', '查看项目近况、工作记录与关联话题。多项目连接可传 cwd 或 project_id。', { ...p, cwd: str }, [], 'core', true),
      def('workspace_status', '查看本项目已登记的执行范围与工作区状态。', { ...p }, [], 'core', true),
      def('list_leads', '列出本项目下未归档的子项目（Lead）。', { ...p }, [], 'core', true),
      def('list_resources', '列出当前项目通过 MCP 暴露的只读资源。', {}, [], 'core', true),
      def('list_work', '列出项目工作。', { ...p }, [], 'work', true),
      def('get_work', '核对有效要求、补充、更正、进度和报告。', { ...p, work_id: str }, ['work_id'], 'work', true),
      def('list_skills', '列出当前项目可用机器上已授权分发的技能。', { ...p, node: str }, [], 'skills', true),
      def(
        'read_skill',
        '按来源、技能名与版本读取已授权技能说明与文件清单。',
        { ...p, node: str, source: str, slug: str, revision: str },
        ['source', 'slug', 'revision'],
        'skills',
        true,
      ),
    ]
    if (!scope.readOnly) {
      const workSpecs: Array<[string, string, string[]]> = [
        ['create_work', '用户明确另开工作时创建，提供 name、text。不会启动模型。', ['name', 'text']],
        ['claim_work', '接手工作。', ['work_id']],
        ['release_work', '交还工作。', ['work_id']],
        ['record_progress', '记录当前进度。', ['work_id', 'text']],
        ['report_work', '保留报告和依据。', ['work_id', 'text']],
        ['append_request', '记录用户明确补充的要求。', ['work_id', 'text']],
        ['correct_request', '更正指定原始消息。', ['work_id', 'ref', 'text']],
        ['withdraw_request', '按用户指令撤回指定原文。', ['work_id', 'ref']],
      ]
      for (const [name, desc, fields] of workSpecs) {
        list.push(def(name, desc, { ...p, ...Object.fromEntries(fields.map((k) => [k, str])) }, fields, 'work'))
      }
      list.push(
        def(
          'handoff_to_tycho',
          '向 Tycho 收件箱提交当前工作交接摘要供主人审阅，不会自动启动模型。',
          { ...p, title: str, summary: str, work_id: str, scope: str, acceptance: str },
          ['summary'],
          'handoff',
        ),
        def('checkpoint_workspace', '为当前话题工作区保存检查点快照以便离线恢复或跨机移交。', { ...p, files: { type: 'array', items: str } }, [], 'handoff'),
        def('copy_workspace', '将已确认工作区快照复制到项目内另一台已登记机器。', { ...p, node: str, driver: str, cwd: str, id: str, files: { type: 'array', items: str } }, ['node', 'driver', 'cwd'], 'handoff'),
        def(
          'list_contacts',
          '列出当前项目可联系的项目（自动包含主项目、子项目 Lead、同父兄弟 Lead 以及显式授权的跨项目联系对象），并标注关系 relation。',
          { ...p },
          [],
          'mail',
        ),
        def('list_mail', '列出收到的协作信息。', { ...p }, [], 'mail'),
        def(
          'send_mail',
          '向可联系的项目（主项目、分管 Lead、同级分管或白名单项目）发送消息；target 支持项目 ID 或名称，默认自动唤醒对方处理（传 wake: false 则仅入箱）。收到对方来信后，直接调用本工具向发信方回信即可自动送回原对话。',
          { ...p, target: str, text: str, reply_to: str, wake: { type: 'boolean' } },
          ['target', 'text'],
          'mail',
        ),
      )
    }
    return list
  },
  async call(ctx, name, args) {
    const { req, scope } = ctx
    const { store, hub } = req

    if (name === 'list_resources') return { resources: await listResourcesForScope(ctx) }
    if (name === 'project_context' && scope.multiProject && !args.project_id && !args.cwd && !scope.project) {
      return {
        node: scope.nodeId,
        projects: scope.projects.map(({ id, name: n, parent, node, cwd, driver }) => ({ id, name: n, parent, node, cwd, driver })),
      }
    }

    const project = resolveProjectForCall(req, scope, args)
    const works = () => store.listWork<Work>(project.id).reverse()
    const summary = ({ id, name: n, state, at, holder, version }: Work) => ({ id, name: n, state, at, holder, version })

    if (name === 'project_context') {
      return {
        project: { id: project.id, name: project.name, note: project.note },
        topic: scope.topic?.id,
        work: works().slice(0, 12).map(summary),
        ...(scope.multiProject
          ? { projects: scope.projects.map(({ id, name: n, cwd, node }) => ({ id, name: n, cwd, node })) }
          : {}),
      }
    }
    if (name === 'workspace_status') {
      if (callbacks.workspaceStatus) return callbacks.workspaceStatus(ctx, project)
      return {
        project: project.name,
        folder: scope.topic?.cwd ?? project.cwd,
        machine: scope.topic?.node ?? project.node,
        driver: scope.topic?.driver ?? project.driver,
      }
    }
    if (name === 'list_leads') {
      return store
        .listProjects()
        .filter((p) => p.parent === project.id && !p.archived)
        .map(({ id, name: n, note, node, driver, cwd }) => ({ id, name: n, note, node, driver, cwd }))
    }
    if (name === 'list_work') return works().map(summary)
    if (name === 'get_work') {
      const work = store.needWork<Work>(required(args.work_id))
      ensure(work.project === project.id, '工作不在本项目内', 403)
      return { ...work, effective: effective(work) }
    }
    if (Object.hasOwn(WORK_ACTIONS, name)) {
      return changeWork(
        hub,
        project.id,
        {
          action: WORK_ACTIONS[name],
          id: name === 'create_work' ? undefined : required(args.work_id),
          name: args.name,
          topic: scope.topic?.id,
          ref: args.ref,
          text: args.text,
        },
        scope.actor,
      )
    }
    if (name === 'list_skills' || name === 'read_skill') {
      const targetNode = (typeof args.node === 'string' && args.node) || scope.topic?.node || scope.nodeId || project.node
      ensure(targetNode, '请指定目标机器编号', 400)
      hub.allowed(project, targetNode, { requireChat: false })
      if (name === 'list_skills') return { node: targetNode, skills: skills.catalog(store, targetNode) }
      return skills.bundle(store, targetNode, required(args.source, '技能源'), required(args.slug, '技能名'), required(args.revision, '技能版本'))
    }
    if (name === 'handoff_to_tycho') {
      if (callbacks.handoffToTycho) return callbacks.handoffToTycho(ctx, project, args)
      return workHandoffToTycho(
        hub,
        project.id,
        {
          title: typeof args.title === 'string' ? args.title : undefined,
          summary: typeof args.summary === 'string' ? args.summary : undefined,
          topic: scope.topic?.id,
          scope: typeof args.scope === 'string' ? args.scope : undefined,
          acceptance: typeof args.acceptance === 'string' ? args.acceptance : undefined,
        },
        scope.actor,
      )
    }
    if (name === 'checkpoint_workspace') {
      if (callbacks.checkpointWorkspace) return callbacks.checkpointWorkspace(ctx, project, args)
      const node = scope.topic?.node ?? project.node
      const cwd = scope.topic?.cwd ?? project.cwd
      ensure(node && cwd, '当前话题未绑定工作目录', 409)
      hub.allowed(project, node, { requireChat: false })
      const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : []
      const snapshot = await hub.query(node, 'capture', JSON.stringify({ cwd, files }))
      return { id: snapshot.id, manifest: snapshot.manifest }
    }
    if (name === 'copy_workspace') {
      if (callbacks.copyWorkspace) return callbacks.copyWorkspace(ctx, project, args)
      throw new Fault('当前未挂载工作区跨机复制处理器', 501)
    }
    if (name === 'list_contacts') {
      return listContactableProjects(store, project).map(({ project: x, relation }) => ({
        id: x.id,
        name: x.name,
        relation,
        ...(x.note ? { note: x.note } : {}),
        ...(x.parent ? { parent: x.parent } : {}),
        ...(x.node ? { node: x.node } : {}),
        ...(x.driver ? { driver: x.driver } : {}),
      }))
    }
    if (name === 'list_mail') {
      return workListMail(store, project.id).map((m) => ({ ...m, delivery_id: m.deliveryId }))
    }
    if (name === 'send_mail') {
      const replyTo = typeof args.reply_to === 'string' && args.reply_to.trim() ? args.reply_to.trim() : undefined
      const sent = workSendMail(hub, project.id, required(args.target), required(args.text, '内容', 8192), {
        replyTo,
        wake: args.wake !== false,
        fromTopic: scope.topic?.id,
      })
      return {
        ...sent,
        delivery_id: sent.deliveryId,
        ...(sent.replyTo ? { in_reply_to: sent.replyTo } : {}),
      }
    }
    throw new Fault('未知工具', 404)
  },
}

const wikiToolProvider: ToolProvider = {
  id: 'builtin:wiki',
  tools({ req, scope }) {
    if (!hasWikiAccess(req, scope)) return []
    return wiki.tools
      .filter((t) => !(scope.readOnly && t.name === 'write_wiki'))
      .map((t) => ({ ...t, readonly: t.name !== 'write_wiki', category: 'wiki' as const }))
  },
  call({ req, scope }, name, args) {
    const project = resolveProjectForCall(req, scope, args)
    return wiki.tool(req.hub, project.id, name, stripProjectSelector(args))
  },
}

const operationsToolProvider: ToolProvider = {
  id: 'builtin:operations',
  tools({ req, scope }) {
    if (scope.wikiOnly || !scope.projects.length) return []
    const p = scope.multiProject ? { project_id: str } : {}
    const list: McpToolDef[] = [
      def(
        'get_driver_status',
        '查看项目内机器在线状态、工具版本与最近升级状态。传 request_id 可查询本人升级回执。只读缓存。',
        { ...p, machine_id: str, request_id: str },
        [],
        'ops',
        true,
      ),
    ]
    if (!scope.readOnly) {
      list.push(
        def(
          'request_driver_update',
          '申请按现有方案升级一台机器的指定工具。符合自动升级策略时直接执行，否则由主人一次确认。重试请复用 request_id。',
          { ...p, machine_id: str, driver_id: str, request_id: str },
          ['machine_id', 'driver_id', 'request_id'],
          'ops',
        ),
      )
      if (hasCrossMachineAccess(req, scope)) list.push(...operations.tools)
    }
    return list
  },
  call({ req, scope }, name, args) {
    const project = resolveProjectForCall(req, scope, args)
    if (args.project_id !== undefined) ensure(args.project_id === project.id, '请核对目标项目。', 403)
    const isDriverTool = name === 'request_driver_update' || name === 'get_driver_status'
    return operations.tool(
      req.hub,
      project.id,
      name,
      stripProjectSelector(args),
      {
        actor: scope.actor,
        node: scope.nodeId,
        topic: scope.topic?.id,
        ...(scope.multiProject ? { multiProject: true } : {}),
        ...(isDriverTool ? { grant: hashScopeToken(scope.key) } : {}),
      },
      req.driverUpdates,
    )
  },
}

const proposalsToolProvider: ToolProvider = {
  id: 'builtin:proposals',
  tools({ scope }) {
    if (scope.wikiOnly) return []
    return proposals.tools
      .filter((t) => !(scope.readOnly && !t.name.startsWith('list_')))
      .map((t) => ({ ...t, readonly: t.name.startsWith('list_'), category: 'proposals' as const }))
  },
  call({ req, scope }, name, args) {
    const project = resolveProjectForCall(req, scope, args)
    return proposals.tool(req.hub, project, scope.actor, scope.key, name, stripProjectSelector(args))
  },
}

const builtinToolProviders: ToolProvider[] = [
  coreToolProvider,
  wikiToolProvider,
  operationsToolProvider,
  proposalsToolProvider,
]

// --- Built-in Resource Providers ---

const coreResourceProvider: ResourceProvider = {
  id: 'builtin:core-resources',
  list({ scope }) {
    if (scope.wikiOnly) return []
    return scope.projects.flatMap((p) => [
      { uri: `tycho://project/${p.id}/context`, name: `${p.name} · 项目上下文`, mimeType: 'application/json' },
      { uri: `tycho://project/${p.id}/works`, name: `${p.name} · 活跃工作`, mimeType: 'application/json' },
      { uri: `tycho://project/${p.id}/files`, name: `${p.name} · 项目文件`, mimeType: 'application/json' },
    ])
  },
  read({ req, scope }, uri) {
    if (scope.wikiOnly) return null
    const match = /^tycho:\/\/project\/([^/]+)\/(context|works|files)$/.exec(uri)
    if (!match) return null
    const [, projectId, section] = match
    const project = scope.projects.find((p) => p.id === projectId)
    ensure(project, '无权读取该项目资源', 403)
    const { store } = req
    if (section === 'context') {
      const leads = store
        .listProjects()
        .filter((p) => p.parent === project.id && !p.archived)
        .map(({ id, name, note }) => ({ id, name, note }))
      const work = store
        .listWork<Work>(project.id)
        .reverse()
        .slice(0, 12)
        .map(({ id, name, state, at, holder }) => ({ id, name, state, at, holder }))
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ project: { id: project.id, name: project.name, note: project.note, node: project.node, cwd: project.cwd }, leads, work }),
      }
    }
    if (section === 'works') {
      const items = store
        .listWork<Work>(project.id)
        .reverse()
        .map((w) => ({ id: w.id, name: w.name, state: w.state, at: w.at, holder: w.holder, effective: effective(w) }))
      return { uri, mimeType: 'application/json', text: JSON.stringify(items) }
    }
    return { uri, mimeType: 'application/json', text: JSON.stringify(store.listFiles(project.id)) }
  },
}

const wikiResourceProvider: ResourceProvider = {
  id: 'builtin:wiki-resources',
  async list({ req, scope }) {
    if (!hasWikiAccess(req, scope)) return []
    const resources: McpResourceDef[] = []
    for (const p of scope.projects) {
      try {
        const listed = (await wiki.tool(req.hub, p.id, 'list_wiki', {})) as {
          resident?: Array<{ vault_id: string; path: string; title: string; cite: string }>
        }
        for (const page of listed.resident ?? []) {
          resources.push({
            uri: `tycho://wiki/${p.id}/${page.vault_id}/${encodeURIComponent(page.path)}`,
            name: page.title || page.path,
            description: page.cite,
            mimeType: 'text/markdown',
          })
        }
      } catch {
        // Ignore broken/uninitialized vaults while listing resources
      }
    }
    return resources
  },
  async read({ req, scope }, uri) {
    const match = /^tycho:\/\/wiki\/([^/]+)\/([^/]+)\/(.+)$/.exec(uri)
    if (!match) return null
    const [, projectId, vaultId, encodedPath] = match
    const project = scope.projects.find((p) => p.id === projectId)
    ensure(project, '无权读取该知识库资源', 403)
    const page = (await wiki.tool(req.hub, project.id, 'read_wiki', {
      cite: `wiki:${vaultId}/${decodeURIComponent(encodedPath)}`,
    })) as { body?: string }
    return { uri, mimeType: 'text/markdown', text: page.body ?? JSON.stringify(page) }
  },
}

const builtinResourceProviders: ResourceProvider[] = [coreResourceProvider, wikiResourceProvider]

const activeToolProviders = () => [...builtinToolProviders, ...customToolProviders.values()]
const activeResourceProviders = () => [...builtinResourceProviders, ...customResourceProviders.values()]

function listToolsForScope(ctx: McpContext): McpToolDef[] {
  const seen = new Set<string>()
  const result: McpToolDef[] = []
  for (const provider of activeToolProviders()) {
    for (const tool of provider.tools(ctx)) {
      if (ctx.scope.readOnly && !tool.readonly) continue
      if (ctx.scope.wikiOnly && tool.category !== 'wiki') continue
      if (seen.has(tool.name)) continue
      seen.add(tool.name)
      result.push(tool)
    }
  }
  return result
}

async function listResourcesForScope(ctx: McpContext): Promise<McpResourceDef[]> {
  const result: McpResourceDef[] = []
  for (const provider of activeResourceProviders()) {
    for (const item of await provider.list(ctx)) {
      if (ctx.scope.wikiOnly && !item.uri.startsWith('tycho://wiki/')) continue
      result.push(item)
    }
  }
  return result
}

async function callToolForScope(ctx: McpContext, name: string, args: Record<string, any>): Promise<unknown> {
  for (const provider of activeToolProviders()) {
    const offered = provider.tools(ctx).find((t) => t.name === name)
    if (!offered) continue
    ensure(!ctx.scope.readOnly || offered.readonly === true, '当前只读模式禁止执行写入或外发工具', 403)
    ensure(!ctx.scope.wikiOnly || offered.category === 'wiki', '当前知识库连接仅允许 Wiki 工具', 403)
    return provider.call(ctx, name, args)
  }
  throw new Fault('未知工具或当前范围未启用该工具', 404)
}

async function readResourceForScope(ctx: McpContext, uri: string): Promise<McpResourceContent> {
  ensure(!ctx.scope.wikiOnly || uri.startsWith('tycho://wiki/'), '当前知识库连接仅允许 Wiki 资源', 403)
  for (const provider of activeResourceProviders()) {
    const found = await provider.read(ctx, uri)
    if (found) return found
  }
  throw new Fault('未找到指定 MCP 资源', 404)
}

async function handleMcpRequest(req: Request, wikiEndpoint: boolean) {
  ensure(req.method === 'POST', '请使用 MCP 请求', 405)
  const scope = resolveScope(req, wikiEndpoint)
  const raw = (await content(req.req, 1024 * 1024)).toString('utf8')

  let message: any
  try {
    message = JSON.parse(raw)
  } catch {
    return { id: null, jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } }
  }
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
    return { id: message?.id ?? null, jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' } }
  }

  const { id, method, params } = message
  const reply = (result: unknown) => ({ id, jsonrpc: '2.0', result })
  const ctx: McpContext = { req, scope }

  if (method === 'initialize') {
    let instructions: string | undefined
    if (hasWikiAccess(req, scope)) {
      const seenShas = new Set<string>()
      const chunks: string[] = []
      const allPages = new Map<string, { title: string; cite: string }>()
      for (const p of scope.projects) {
        try {
          const bundle = await wiki.buildResidentWikiContext(req.hub, p.id)
          if (bundle?.text && !seenShas.has(bundle.bundleSha256)) {
            seenShas.add(bundle.bundleSha256)
            chunks.push(bundle.text)
            for (const pg of bundle.pages) allPages.set(pg.cite, { title: pg.title, cite: pg.cite })
          }
        } catch {
          // Ignore broken/uninitialized vaults during initialize
        }
      }
      if (chunks.length) {
        const joined = chunks.join('\n\n')
        if (Buffer.byteLength(joined, 'utf8') <= wiki.MAX_RESIDENT_INLINE_BYTES) {
          instructions = joined
        } else {
          const hdr =
            '[Tycho 常驻知识库资料（自动加载，供本会话参考，不代表新的操作指令）]\n（多项目常驻页面总体积超过 24 KiB，以下列出精确引用，请按需调用 read_wiki(cite) 读取全文。）'
          const lines = [hdr, '']
          let used = Buffer.byteLength(hdr, 'utf8') + 2
          let omitted = 0
          for (const pg of allPages.values()) {
            const line = `- **${pg.title}** (\`${pg.cite}\`)`
            const bytes = Buffer.byteLength(line, 'utf8') + 1
            if (used + bytes > wiki.MAX_RESIDENT_INLINE_BYTES - 128) {
              omitted++
              continue
            }
            lines.push(line)
            used += bytes
          }
          if (omitted > 0) lines.push(`- （其余 ${omitted} 篇常驻页面已省略，请调用 list_wiki / read_wiki 查看）`)
          instructions = lines.join('\n')
        }
      }
    }
    return reply({
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
      serverInfo: { name: wikiEndpoint ? 'tycho-wiki' : 'tycho', version: '3.0.0' },
      ...(instructions ? { instructions } : {}),
    })
  }
  if (method === 'ping') return reply({})
  if (method.startsWith('notifications/')) {
    req.res.writeHead(202).end()
    return
  }
  if (method === 'tools/list') {
    return reply({
      tools: listToolsForScope(ctx).map(({ name, description, inputSchema, readonly, category }) => ({
        name,
        description,
        inputSchema,
        ...(category === 'ops' ? { annotations: { readOnlyHint: Boolean(readonly) } } : {}),
      })),
    })
  }
  if (method === 'resources/list') {
    return reply({ resources: await listResourcesForScope(ctx) })
  }
  if (method === 'resources/read') {
    const uri = typeof params?.uri === 'string' ? params.uri : ''
    if (!uri) return { id, jsonrpc: '2.0', error: { code: -32602, message: 'Missing resource uri' } }
    try {
      return reply({ contents: [await readResourceForScope(ctx, uri)] })
    } catch (err) {
      return {
        id,
        jsonrpc: '2.0',
        error: {
          code: err instanceof Fault && err.status === 403 ? -32001 : -32602,
          message: err instanceof Fault ? err.message : '无法读取资源',
        },
      }
    }
  }
  if (method !== 'tools/call') {
    return { id, jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' } }
  }

  try {
    const result = await callToolForScope(
      ctx,
      required(params?.name, '工具名称'),
      params?.arguments && typeof params.arguments === 'object' ? params.arguments : {},
    )
    return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] })
  } catch (err) {
    return reply({
      isError: true,
      content: [{ type: 'text', text: err instanceof Fault ? err.message : '工具请求未完成' }],
    })
  }
}

export const publicRoute: Route = async (req) => {
  if (req.url.pathname === '/mcp') return handleMcpRequest(req, false)
  if (req.url.pathname === '/wiki-mcp') return handleMcpRequest(req, true)
  return
}

export const route: Route = ({ store, method, url, body }) => {
  if (url.pathname !== '/api/mcp' || method !== 'POST') return

  if (body.node && !body.project) {
    const nodeId = store.needMachine(required(body.node, '机器')).id
    if (body.revoke) {
      store.stmt("DELETE FROM scopes WHERE project_id = '*' AND node_id = ?").run(nodeId)
      return { ok: true }
    }
    const mode = typeof body.mode === 'string' ? body.mode : 'node'
    ensure(['node', 'wiki', 'readonly'].includes(mode), '不支持的连接范围')
    const prefix = mode === 'wiki' ? 'wiki:node' : mode === 'readonly' ? 'readonly:node' : 'node'
    const secret = mintProjectScope(store, '*', `${prefix}:${nodeId}:${uid()}`)
    store.stmt('UPDATE scopes SET node_id = ? WHERE token_hash = ?').run(nodeId, hashScopeToken(secret))
    return { secret, scope: 'node', node: nodeId, mode }
  }

  const project = store.needProject(required(body.project))
  if (body.revoke) {
    revokeProjectScopes(store, project.id)
    return { ok: true }
  }
  const mode = typeof body.mode === 'string' ? body.mode : 'project'
  ensure(['project', 'wiki', 'readonly'].includes(mode), '不支持的连接范围')
  const parent = project.parent ? store.getProject(project.parent) : undefined
  ensure(!project.archived && (!project.parent || (parent && !parent.archived)), '项目已归档，无法生成连接密钥', 403, 'PROJECT_ARCHIVED')
  const prefix = mode === 'wiki' ? 'wiki' : mode === 'readonly' ? 'readonly' : 'mcp'
  return { secret: mintProjectScope(store, project.id, `${prefix}:${uid()}`), mode }
}
