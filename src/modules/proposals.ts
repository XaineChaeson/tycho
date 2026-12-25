import type { Project } from '../contracts/api.ts'
import { ensure, required, uid } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import { hasScopeHash } from '../host/scope.ts'
import type { Route } from '../host/server.ts'
import { saveRule, type Rule, type Work } from './work.ts'

type Field = 'string' | 'boolean' | 'number'
type Spec = { title: string; fields: Record<string, Field>; required: string[]; page?: string }

const actionSpec = (title: string, fields: Spec['fields'], ...req: string[]): Spec => ({
  title,
  fields,
  required: req,
})
const cardSpec = (title: string, page: string): Spec => ({ ...actionSpec(title, {}), page })

const scheduleFields = {
  title: 'string',
  text: 'string',
  mode: 'string',
  work: 'string',
  enabled: 'boolean',
  next: 'number',
  tz: 'string',
  cron: 'string',
  missed: 'string',
} as const

const actions: Record<string, Spec> = {
  'project.meta.update': actionSpec('修改项目资料', { name: 'string', icon: 'string', group: 'string', note: 'string' }),
  'project.pause.set': actionSpec('暂停或恢复项目对话和定时', { paused: 'boolean' }, 'paused'),
  'lead.create': actionSpec('新建子项目', { name: 'string', note: 'string' }, 'name'),
  'trigger.create': actionSpec('新增定时', scheduleFields, 'title', 'text', 'mode'),
  'trigger.update': actionSpec('调整定时', { ...scheduleFields, id: 'string' }, 'id'),
  'trigger.delete': actionSpec('删除定时', { id: 'string' }, 'id'),
  'trigger.set_enabled': actionSpec('启停定时', { id: 'string', enabled: 'boolean' }, 'id', 'enabled'),
  'project.machines.update': cardSpec('调整项目机器范围', 'settings'),
  'project.grants.set': cardSpec('修改项目协作权限', 'settings'),
  'project.router.set': cardSpec('修改默认执行位置', 'settings'),
  'login.retry': cardSpec('在目标机器重新登录', 'machines'),
  'wiki.vault.sync': cardSpec('检查 Git 知识库同步', 'wiki'),
  'skill_source.sync': cardSpec('检查技能来源', 'knowledge'),
  'im.wecom.reconnect': cardSpec('检查企微连接', 'connections'),
}

const buildSchema = (spec: Spec) => ({
  type: 'object',
  properties: Object.fromEntries(Object.entries(spec.fields).map(([k, type]) => [k, { type }])),
  required: spec.required,
  additionalProperties: false,
})

type Proposal = {
  id: string
  project: string
  actor: string
  at: number
  state: 'pending' | 'applied' | 'declined' | 'reviewed'
  action: string
  reason: string
  params: Record<string, any>
  key?: string
  base: string
  origin: string
}

const mechanism = (name: string, description: string, fields: string[], req: string[] = []) => ({
  name,
  description,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(fields.map((k) => [k, { type: k === 'params' ? 'object' : 'string' }])),
    required: req,
    additionalProperties: false,
  },
})

export const tools = [
  mechanism('list_config_actions', '获取当前项目支持的操作和字段。', ['action_id']),
  mechanism('list_config_proposals', '查看本项目已提出的变更及其处理结果。', []),
  mechanism(
    'propose_config_change',
    '提交项目变更供用户确认。不要传入密钥。',
    ['action_id', 'params', 'reason', 'idempotency_key'],
    ['action_id', 'params', 'reason'],
  ),
  mechanism(
    'request_action_card',
    '提示用户打开相关设置。不会执行操作或读取密钥。',
    ['action_id', 'reason', 'idempotency_key'],
    ['action_id', 'reason'],
  ),
]

const toView = ({ base: _base, origin: _origin, ...proposal }: Proposal) => ({
  ...proposal,
  title: actions[proposal.action].title,
  page: actions[proposal.action].page,
})

function snapshot(hub: Hub, project: Project, action: string, params: Record<string, any>): string {
  const { store } = hub
  const items: unknown[] = [project]
  if (action === 'lead.create') ensure(!project.parent, '子项目不能再创建子项目')
  if (action.startsWith('trigger.')) {
    const rule = params.id ? store.needRule<Rule>(params.id) : undefined
    ensure(!rule || rule.project === project.id, '定时不属于当前项目', 403)
    const workId = params.work ?? rule?.work
    const work = workId ? store.needWork<Work>(workId) : undefined
    ensure(!work || work.project === project.id, '工作不属于当前项目', 403)
    const topic = work?.topic ? store.needTopic(work.topic) : undefined
    items.push(rule, work?.topic, topic?.driver, topic?.node, topic?.cwd, topic?.revision)
  }
  return JSON.stringify(items)
}

export function tool(hub: Hub, project: Project, actor: string, origin: string, name: string, args: any) {
  const { store } = hub
  const list = () => store.listProposals<Proposal>(project.id).reverse()

  if (name === 'list_config_proposals') return list().slice(0, 100).map(toView)
  if (name === 'list_config_actions') {
    return Object.entries(actions)
      .filter(([key]) => !args.action_id || key === args.action_id)
      .map(([action_id, spec]) => ({
        action_id,
        title: spec.title,
        delivery: spec.page ? 'action_card' : 'proposal',
        input_schema: buildSchema(spec),
      }))
  }

  const action = required(args.action_id)
  ensure(Object.hasOwn(actions, action), '未知操作')
  const spec = actions[action]
  ensure(Boolean(spec.page) === (name === 'request_action_card'), '请按操作目录中的 delivery 提交')

  const params = spec.page ? {} : args.params
  ensure(
    params &&
      typeof params === 'object' &&
      !Array.isArray(params) &&
      Object.keys(params).every(
        (k) =>
          Object.hasOwn(spec.fields, k) &&
          typeof params[k] === spec.fields[k] &&
          (typeof params[k] !== 'string' || params[k].length <= 50_000),
      ),
    '变更字段无效',
  )
  ensure(spec.page || (Object.keys(params).length && spec.required.every((k) => Object.hasOwn(params, k))), '缺少必要参数')

  const reason = required(args.reason, '原因', 1500)
  const key = args.idempotency_key && required(args.idempotency_key, '请求编号', 128)
  const existing = key && list().find((x) => x.actor === actor && x.key === key)
  if (existing) {
    ensure(
      existing.action === action && existing.reason === reason && JSON.stringify(existing.params) === JSON.stringify(params),
      '请求编号已使用',
      409,
    )
    return toView(existing)
  }

  const row: Proposal = {
    id: uid(),
    project: project.id,
    actor,
    origin,
    at: Date.now(),
    state: 'pending',
    action,
    reason,
    key,
    params,
    base: snapshot(hub, project, action, params),
  }
  store.putProposal(row)
  hub.changed()
  return toView(row)
}

export const route: Route = ({ hub, store, method, url, body }) => {
  if (url.pathname !== '/api/proposals') return
  if (method === 'GET') {
    return {
      items: store.listPendingProposals<Proposal>().map(toView),
      mail: store.listRecentMail(100),
    }
  }
  return store.write(() => {
    const proposal = store.needProposal<Proposal>(required(body.id))
    ensure(proposal.state === 'pending', '该请求已处理', 409)
    if (body.decision === 'reject') {
      proposal.state = 'declined'
    } else {
      const project = store.needProject(proposal.project)
      const { action, params } = proposal
      ensure(project.mcp && !project.archived && hasScopeHash(store, proposal.origin), '来源已失效', 409)
      ensure(snapshot(hub, project, action, params) === proposal.base, '配置已经变化，请重新提议', 409)
      if (actions[action].page) {
        ensure(body.decision === 'review', '请在设置页中亲自操作')
        proposal.state = 'reviewed'
      } else {
        ensure(body.decision === 'apply', '请确认变更')
        if (action === 'lead.create') hub.project({ ...params, parent: project.id })
        else if (action === 'project.meta.update') hub.project({ ...params, id: project.id })
        else if (action === 'project.pause.set') hub.project({ id: project.id, chat: !params.paused })
        else if (action === 'trigger.delete') store.removeRule(params.id)
        else if (action === 'trigger.set_enabled') {
          const old = store.needRule<Rule>(params.id)
          ensure(!params.enabled || (old.next && !old.error), '请先调整时间和执行位置')
          store.putRule({ ...old, enabled: params.enabled })
        } else {
          saveRule(hub, { ...(params.id ? store.needRule<Rule>(params.id) : {}), ...params, project: project.id })
        }
        proposal.state = 'applied'
      }
    }
    store.putProposal(proposal)
    hub.changed()
    return toView(proposal)
  })
}
