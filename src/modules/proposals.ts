import type { Project } from '../contracts/api.ts'
import { Fault, ensure, options, required, uid } from '../contracts/errors.ts'
import { canonicalDigest, canonicalJson, type Hub } from '../host/hub.ts'
import { hasScopeHash } from '../host/scope.ts'
import type { Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { ACTION_CARD_SPECS, actionCardRoute, assertNoSecrets, createActionCard, listActionCards } from './action-cards.ts'
import { CORE_ACTIONS, resolveAction } from './proposal-actions.ts'
import {
  META_NS,
  computeDiff,
  type ActionDef,
  type BaseField,
  type DiffEntry,
  type Params,
  type Proposal,
  type ProposalMeta,
} from './proposal-helpers.ts'

export { CORE_ACTIONS, computeDiff, type DiffEntry }

function buildSchema(def: ActionDef) {
  const properties: Record<string, unknown> = {}
  const req: string[] = []
  for (const [k, raw] of Object.entries(def.fields)) {
    const isReq = raw.endsWith('!')
    const kind = (isReq ? raw.slice(0, -1) : raw) as BaseField
    if (isReq) req.push(k)
    properties[k] =
      kind === 'string[]'
        ? { type: 'array', items: { type: 'string' } }
        : kind === 'record'
          ? { type: 'object', additionalProperties: { type: 'string' } }
          : { type: kind }
  }
  return { type: 'object', properties, required: req, additionalProperties: false }
}

function validateParams(def: ActionDef, raw: unknown): Params {
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), '变更字段无效')
  const params = raw as Params
  assertNoSecrets(params)
  for (const [k, v] of Object.entries(params)) {
    ensure(Object.hasOwn(def.fields, k), `未知字段：${k}`)
    const kind = def.fields[k].replace(/!$/, '') as BaseField
    if (kind === 'string') ensure(typeof v === 'string' && v.length <= 50_000, `字段 ${k} 无效`)
    else if (kind === 'boolean') ensure(typeof v === 'boolean', `字段 ${k} 无效`)
    else if (kind === 'number') ensure(typeof v === 'number' && Number.isFinite(v), `字段 ${k} 无效`)
    else if (kind === 'string[]') ensure(Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length <= 2048), `字段 ${k} 无效`)
    else options(v)
  }
  ensure(def.allowEmpty || Object.keys(params).length > 0, '缺少必要参数')
  for (const [k, spec] of Object.entries(def.fields)) {
    if (spec.endsWith('!')) ensure(Object.hasOwn(params, k), `缺少必要参数：${k}`)
  }
  return params
}

// --- MCP Tools & HTTP Route ---

const str = { type: 'string' }
const mechanism = (name: string, description: string, properties: Record<string, unknown>, req: string[] = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required: req, additionalProperties: false },
})

export const tools = [
  mechanism('list_config_actions', '获取当前项目支持的配置操作、安全操作卡和字段定义。', {
    action_id: str,
    domain: str,
    delivery: str,
  }),
  mechanism('list_config_proposals', '查看本项目已提出的变更、结构化差异及其处理结果。', {
    state: str,
  }),
  mechanism(
    'propose_config_change',
    '提交项目配置变更供用户确认。禁止传入密钥。',
    { action_id: str, params: { type: 'object' }, reason: str, idempotency_key: str },
    ['action_id', 'params', 'reason'],
  ),
  mechanism(
    'request_action_card',
    '请求创建安全操作卡，提示用户在控制台亲自处理敏感操作。不会执行操作或读取密钥。',
    { kind: str, action_id: str, reason: str, params: { type: 'object' }, idempotency_key: str, ttl_ms: { type: 'number' } },
    ['reason'],
  ),
  mechanism('list_action_cards', '查看本项目的安全操作卡及当前状态。', {
    status: str,
    kind: str,
  }),
]

function toView(store: Store, { base, origin: _origin, ...proposal }: Proposal) {
  const resolved = resolveAction(proposal.action)
  const meta = store.getMeta<ProposalMeta>(META_NS, proposal.id)
  return {
    ...proposal,
    domain: meta?.domain ?? resolved?.def.domain ?? 'unknown',
    title: resolved?.def.title ?? proposal.action,
    conflictHash: meta?.conflictHash ?? base,
    before: meta?.before,
    after: meta?.after,
    diff: meta?.diff ?? [],
    reversible: meta?.reversible ?? true,
    appliedAt: meta?.appliedAt,
    revertedAt: meta?.revertedAt,
  }
}

export function tool(hub: Hub, project: Project, actor: string, origin: string, name: string, args: any) {
  const { store } = hub
  const list = () => store.listProposals<Proposal>(project.id).reverse()
  if (name === 'list_action_cards') {
    return listActionCards(store, { project: project.id, status: args?.status, kind: args?.kind })
  }
  if (name === 'list_config_proposals') {
    return list().filter((p) => !args?.state || p.state === args.state).slice(0, 100).map((p) => toView(store, p))
  }
  if (name === 'list_config_actions') {
    let all: Array<Record<string, unknown>> = [
      ...Object.entries(CORE_ACTIONS).map(([action_id, def]) => ({
        action_id,
        domain: def.domain,
        title: def.title,
        delivery: 'proposal',
        reversible: true,
        input_schema: buildSchema(def),
      })),
      ...Object.values(ACTION_CARD_SPECS).map((s) => ({
        action_id: s.kind,
        kind: s.kind,
        domain: 'security',
        title: s.title,
        page: s.page,
        scope: s.scope,
        delivery: 'action_card',
        reversible: false,
        input_schema: { type: 'object', properties: {}, required: [], additionalProperties: true },
      })),
    ]
    if (args?.action_id) {
      const direct = all.filter((item) => item.action_id === args.action_id)
      const resolved = direct.length ? null : resolveAction(args.action_id)
      all = direct.length
        ? direct
        : resolved
          ? [{
              action_id: args.action_id,
              domain: resolved.def.domain,
              title: resolved.def.title,
              delivery: 'proposal',
              reversible: true,
              input_schema: buildSchema(resolved.def),
            }]
          : []
    }
    if (args?.domain) all = all.filter((item) => item.domain === args.domain)
    if (args?.delivery) all = all.filter((item) => item.delivery === args.delivery)
    return all
  }
  if (name === 'request_action_card') {
    return createActionCard(hub, {
      kind: args.kind ?? args.action_id,
      reason: args.reason,
      project: project.id,
      actor,
      origin,
      params: args.params,
      idempotency_key: args.idempotency_key,
      ttl_ms: args.ttl_ms,
    })
  }

  ensure(name === 'propose_config_change', '未知操作')
  const action = required(args.action_id, '操作编号')
  if (Object.hasOwn(ACTION_CARD_SPECS, action)) {
    throw new Fault('该操作属于安全操作卡，请使用 request_action_card 提交', 400, 'USE_ACTION_CARD')
  }
  const resolved = resolveAction(action)
  ensure(resolved, '未知操作')
  const params = validateParams(resolved.def, args.params)
  const reason = required(args.reason, '原因', 1500)
  assertNoSecrets(reason)
  const key = args.idempotency_key ? required(args.idempotency_key, '请求编号', 128) : undefined

  return store.write(() => {
    const liveProject = store.needProject(project.id)
    const plan = resolved.def.plan(hub, liveProject, params, actor)
    const conflictHash = canonicalDigest(plan.conflictSlice)
    const diff = computeDiff(plan.before, plan.after)
    const existingList = list()
    if (key) {
      const byKey = existingList.find((x) => x.actor === actor && x.key === key)
      if (byKey) {
        ensure(
          byKey.action === action && byKey.reason === reason && canonicalJson(byKey.params) === canonicalJson(params),
          '请求编号已使用',
          409,
          'IDEMPOTENCY_CONFLICT',
        )
        return toView(store, byKey)
      }
    }
    const paramsCanon = canonicalJson(params)
    const dupPending = existingList.find(
      (x) =>
        x.state === 'pending' &&
        (resolveAction(x.action)?.id ?? x.action) === resolved.id &&
        canonicalJson(x.params) === paramsCanon &&
        x.base === conflictHash,
    )
    if (dupPending) return toView(store, dupPending)

    const row: Proposal = {
      id: uid(),
      project: liveProject.id,
      actor,
      origin,
      at: Date.now(),
      state: 'pending',
      action,
      reason,
      key,
      params,
      base: conflictHash,
    }
    store.putProposal(row)
    const meta: ProposalMeta = {
      domain: resolved.def.domain,
      conflictHash,
      before: plan.before,
      after: plan.after,
      diff,
      reversible: true,
    }
    store.putMeta(META_NS, row.id, meta, liveProject.id)
    hub.changed()
    return toView(store, row)
  })
}

function revertProposal(hub: Hub, id: string) {
  const { store } = hub
  return store.write(() => {
    const proposal = store.needProposal<Proposal>(required(id, '提议编号'))
    ensure(proposal.state === 'applied', '仅已应用的提议可回滚', 409, 'PROPOSAL_NOT_APPLIED')
    const meta = store.getMeta<ProposalMeta>(META_NS, proposal.id)
    ensure(meta?.reversible, '该提议不支持回滚', 409, 'NOT_REVERSIBLE')
    const resolved = resolveAction(proposal.action)
    ensure(resolved, '未知操作')
    resolved.def.revert(hub, store.needProject(proposal.project), proposal.params, meta.appliedBefore, meta.createdRef)
    proposal.state = 'reverted'
    store.putProposal(proposal)
    store.putMeta(META_NS, proposal.id, { ...meta, revertedAt: Date.now(), revertedBy: 'owner' }, proposal.project)
    hub.changed()
    return toView(store, proposal)
  })
}

export const route: Route = async (req) => {
  const cardReply = actionCardRoute(req)
  if (cardReply !== undefined) return cardReply
  const { hub, store, method, url, body } = req
  if (url.pathname === '/api/proposal/revert' && method === 'POST') return revertProposal(hub, body.id)
  if (url.pathname !== '/api/proposals') return
  if (method === 'GET') {
    const q = url.searchParams
    const state = q.get('state') || undefined
    const projectId = q.get('project') || undefined
    const rows =
      q.get('all') === '1' || state || projectId
        ? store.listProposals<Proposal>(projectId).reverse().filter((p) => !state || p.state === state)
        : store.listPendingProposals<Proposal>()
    return { items: rows.map((p) => toView(store, p)), mail: store.listRecentMail(100) }
  }
  if (method !== 'POST') return
  if (body.decision === 'revert') return revertProposal(hub, body.id)

  const checkPendingApply = () => {
    const proposal = store.needProposal<Proposal>(required(body.id, '提议编号'))
    ensure(proposal.state === 'pending', '该请求已处理', 409, 'PROPOSAL_NOT_PENDING')
    const project = store.needProject(proposal.project)
    const parent = project.parent ? store.getProject(project.parent) : undefined
    ensure(
      proposal.origin === 'owner' ||
        (!project.archived && (!project.parent || (parent && !parent.archived)) && hasScopeHash(store, proposal.origin)),
      '来源已失效',
      409,
      'SCOPE_INVALID',
    )
    const resolved = resolveAction(proposal.action)
    ensure(resolved, '未知操作')
    const currentPlan = resolved.def.plan(hub, project, proposal.params, proposal.actor)
    const currentHash = canonicalDigest(currentPlan.conflictSlice)
    ensure(currentHash === proposal.base, '配置已经变化，请重新提议', 409, 'CONFLICT')
    return { proposal, project, resolved, currentPlan, currentHash }
  }

  if (body.decision === 'reject') {
    return store.write(() => {
      const proposal = store.needProposal<Proposal>(required(body.id, '提议编号'))
      ensure(proposal.state === 'pending', '该请求已处理', 409, 'PROPOSAL_NOT_PENDING')
      proposal.state = 'declined'
      store.putProposal(proposal)
      hub.changed()
      return toView(store, proposal)
    })
  }
  ensure(body.decision === 'apply', '请确认变更')

  const pre = checkPendingApply()
  const prepared = pre.resolved.def.prepareApply
    ? await pre.resolved.def.prepareApply(hub, pre.project, pre.proposal.params, pre.currentPlan)
    : undefined

  try {
    return store.write(() => {
      const { proposal, project, resolved, currentPlan, currentHash } = checkPendingApply()
      const createdRef = resolved.def.apply(hub, project, proposal.params, currentPlan, prepared)
      const prevMeta = store.getMeta<ProposalMeta>(META_NS, proposal.id)
      const nextMeta: ProposalMeta = {
        domain: resolved.def.domain,
        conflictHash: currentHash,
        before: currentPlan.before,
        after: currentPlan.after,
        diff: computeDiff(currentPlan.before, currentPlan.after),
        reversible: true,
        appliedAt: Date.now(),
        appliedBefore: currentPlan.revertState !== undefined ? currentPlan.revertState : currentPlan.before,
        createdRef,
        revertedAt: prevMeta?.revertedAt,
        revertedBy: prevMeta?.revertedBy,
      }
      proposal.state = 'applied'
      store.putProposal(proposal)
      store.putMeta(META_NS, proposal.id, nextMeta, proposal.project)
      hub.changed()
      return toView(store, proposal)
    })
  } catch (err) {
    if (prepared !== undefined) pre.resolved.def.cleanupPrepared?.(hub, prepared)
    throw err
  }
}
