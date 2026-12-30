import { CronExpressionParser } from 'cron-parser'
import type { Project, Topic } from '../contracts/api.ts'
import { Fault, ensure, options, required } from '../contracts/errors.ts'
import { normalizeSettings } from '../host/commands.ts'
import { canonicalJson, type Hub } from '../host/hub.ts'
import type { Store } from '../store/store.ts'
import type { Grant as SkillGrant } from './skills/index.ts'
import type { Vault } from './wiki/git.ts'
import { vaultAccessible } from './wiki/index.ts'
import type { Rule, Work } from './work.ts'

export type BaseField = 'string' | 'boolean' | 'number' | 'string[]' | 'record'
export type FieldSpec = BaseField | `${BaseField}!`
export type Params = Record<string, any>

export type ImSource = {
  id: string
  project: string
  topic: string
  binding?: string
  name: string
  kind: 'tycho-v1' | 'standard-webhooks' | 'github'
  mode: 'notify' | 'session'
  file: string
  repo?: string
  instruction?: string
  reply?: boolean
}

export type DiffEntry = {
  path: string
  op: 'add' | 'remove' | 'replace'
  before?: unknown
  after?: unknown
}

export type Plan = {
  conflictSlice: unknown
  before: unknown
  after: unknown
  revertState?: unknown
}

export type ActionDef = {
  domain: string
  title: string
  fields: Record<string, FieldSpec>
  allowEmpty?: boolean
  plan: (hub: Hub, project: Project, params: Params, actor: string) => Plan
  prepareApply?: (hub: Hub, project: Project, params: Params, plan: Plan) => Promise<unknown>
  cleanupPrepared?: (hub: Hub, prepared: any) => void
  apply: (hub: Hub, project: Project, params: Params, plan: Plan, prepared?: any) => unknown
  revert: (hub: Hub, project: Project, params: Params, before: any, createdRef: any) => void
}

export type Proposal = {
  id: string
  project: string
  actor: string
  at: number
  origin: string
  base: string
  state: 'pending' | 'applied' | 'declined' | 'reviewed' | 'reverted'
  action: string
  reason: string
  params: Params
  key?: string
}

export type ProposalMeta = {
  domain: string
  conflictHash: string
  before: unknown
  after: unknown
  diff: DiffEntry[]
  reversible: boolean
  appliedAt?: number
  appliedBefore?: unknown
  createdRef?: unknown
  revertedAt?: number
  revertedBy?: string
}

export const META_NS = 'proposal-meta'
export const skillGrantKey = (source: string, slug: string) => JSON.stringify([source, slug])
export const isPlain = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v))

// --- Domain Validators ---

export function checkEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
  code = 'INVALID_ENUM',
): T {
  ensure(typeof value === 'string' && (allowed as readonly string[]).includes(value), `${label}无效`, 400, code)
  return value as T
}

export function checkTz(raw: unknown): string {
  const tz = required(raw, '时区', 128).trim()
  ensure(
    tz === 'UTC' || /^[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?$/.test(tz),
    '无效的 IANA 时区',
    400,
    'INVALID_TIMEZONE',
  )
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    throw new Fault('无效的 IANA 时区', 400, 'INVALID_TIMEZONE')
  }
  return tz
}

export function checkCron(cron: string, tz: string): number {
  const expr = required(cron, 'Cron 表达式', 128).trim()
  try {
    return CronExpressionParser.parse(expr, { tz, currentDate: new Date() }).next().getTime()
  } catch {
    throw new Fault('Cron 表达式无效', 400, 'INVALID_CRON')
  }
}

export function checkUrl(raw: unknown, label: string, allowSsh = false): string {
  const value = required(raw, label, 2048).trim()
  ensure(!/[\x00-\x1f\s]/.test(value), `${label}无效`, 400, 'INVALID_URL')
  if (allowSsh && /^git@[\w.-]+:[\w./-]+$/.test(value)) return value
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Fault(`${label}格式无效`, 400, 'INVALID_URL')
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)
  const validProto =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && loopback) ||
    (allowSsh && url.protocol === 'ssh:')
  ensure(validProto, `${label}仅支持 HTTPS 或本机回环地址`, 400, 'INVALID_URL')
  ensure(!url.password && (!url.username || (allowSsh && url.protocol === 'ssh:')), `${label}禁止内嵌凭据`, 400, 'SECRET_NOT_ALLOWED')
  ensure(!url.search && !url.hash, `${label}不支持查询参数或片段`, 400, 'INVALID_URL')
  return value
}

export const checkBranch = (raw: unknown) => {
  const b = required(raw, '分支', 150).trim()
  ensure(/^[\p{L}\d_][\p{L}\d._/-]*$/u.test(b) && !b.includes('..'), '分支名无效', 400, 'INVALID_BRANCH')
  return b
}

export const checkRelPath = (raw: unknown, label: string) => {
  const v = required(raw, label, 512).trim()
  ensure(
    !v.startsWith('/') && !v.includes('\\') && !v.split('/').some((s) => !s || s === '.' || s === '..'),
    `${label}必须为安全的相对路径`,
    400,
    'INVALID_PATH',
  )
  return v
}

export const checkList = (raw: unknown, label: string, max = 200) => {
  ensure(Array.isArray(raw) && raw.length <= max, `${label}列表无效`)
  return [...new Set(raw.map((item) => required(item, label, 2048).trim()))]
}

export const checkClock = (raw: unknown, label: string) => {
  const v = required(raw, label, 16).trim()
  ensure(/^([01]\d|2[0-3]):[0-5]\d$/.test(v), `${label}需为 HH:MM 格式`, 400, 'INVALID_TIME')
  return v
}

export function checkDefaults(hub: Hub, params: Params, current?: Pick<Project, 'node' | 'driver' | 'cwd'>): void {
  const node = params.node ?? current?.node
  if (params.node !== undefined) hub.store.needMachine(required(params.node, '机器'))
  if (node && (params.driver !== undefined || params.cwd !== undefined)) {
    const m = hub.store.needMachine(node)
    if (params.cwd !== undefined) ensure(m.folders.includes(params.cwd), '请选择机器已登记的工作目录')
    if (params.driver !== undefined) ensure(m.drivers.some((d) => d.id === params.driver), '机器没有该工具')
  }
  if (params.settings !== undefined) options(params.settings)
}

export function computeDiff(before: unknown, after: unknown, prefix = ''): DiffEntry[] {
  if (canonicalJson(before) === canonicalJson(after)) return []
  if (isPlain(before) && isPlain(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    return keys.flatMap((k) => computeDiff(before[k], after[k], prefix ? `${prefix}.${k}` : k))
  }
  const op: DiffEntry['op'] =
    before === undefined || before === null ? 'add' : after === undefined || after === null ? 'remove' : 'replace'
  return [{ path: prefix || '$', op, before, after }]
}

// --- Scoped Lookups & Declarative Action Combinators ---

export function restoreProject(hub: Hub, id: string, patch: Record<string, any>): void {
  const next: Project = { ...hub.store.needProject(id) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) delete (next as any)[k]
    else (next as any)[k] = v
  }
  hub.store.putProject(next)
  hub.changed()
}

export function removeProjectIfUnused(hub: Hub, id: string): void {
  if (hub.store.listTopics(id).length || hub.store.listProjects().some((p) => p.parent === id)) {
    restoreProject(hub, id, { archived: true })
  } else {
    hub.store.stmt('DELETE FROM projects WHERE id = ?').run(id)
    hub.changed()
  }
}

export const needTarget = (s: Store, scope: Project, id?: string) => {
  if (!id || id === scope.id) return scope
  const t = s.needProject(id)
  ensure(t.parent === scope.id, '目标项目不在当前项目范围内', 403)
  return t
}

export const needLead = (s: Store, scope: Project, id: string) => {
  const l = s.needProject(required(id, '子项目编号'))
  ensure(l.parent === scope.id, '子项目不属于当前项目', 403)
  return l
}

export const needTopic = (s: Store, scope: Project, id: string) => {
  const t = s.needTopic(required(id, '话题编号'))
  ensure(t.project === scope.id, '话题不属于当前项目', 403)
  return t
}

export const needRule = (s: Store, scope: Project, id: string) => {
  const r = s.needRule<Rule>(required(id, '定时编号'))
  ensure(r.project === scope.id, '定时不属于当前项目', 403)
  return r
}

export const needVault = (s: Store, scope: Project, id: string) => {
  const v = s.listVaults<Vault>().find((x) => x.id === required(id, '知识库编号'))
  ensure(v, '知识库不存在', 404, 'NOT_FOUND')
  ensure(vaultAccessible(s, v, scope.id), '知识库未关联当前项目', 403)
  return v
}

export const putOrRemoveMeta = (hub: Hub, ns: string, key: string, value: unknown, scope = '') => {
  if (value === undefined || value === null) hub.store.removeMeta(ns, key)
  else hub.store.putMeta(ns, key, value, scope)
  hub.changed()
}

export function checkSchedule(hub: Hub, project: Project, params: Params, actor: string, existing?: Rule) {
  const mode = params.mode ?? existing?.mode
  if (actor !== 'owner') {
    ensure(mode !== 'conversation', 'AI 提议不允许设置 conversation 模式，请在控制台亲自操作', 403, 'CONVERSATION_MODE_FORBIDDEN')
  }
  const allowedModes = actor === 'owner' ? (['independent', 'work', 'conversation'] as const) : (['independent', 'work'] as const)
  checkEnum(mode, allowedModes, '执行方式', 'INVALID_MODE')
  if (params.missed !== undefined) checkEnum(params.missed, ['skip', 'once'], '错过策略', 'INVALID_MISSED_POLICY')
  const tz = params.tz !== undefined ? checkTz(params.tz) : existing?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const cron = params.cron !== undefined ? params.cron.trim() || undefined : existing?.cron
  if (cron) {
    checkCron(cron, tz)
  } else {
    const nextVal = params.next ?? existing?.next
    ensure(typeof nextVal === 'number' && Number.isSafeInteger(nextVal) && nextVal > 0, '请设置有效的执行时间或 Cron', 400, 'INVALID_SCHEDULE_TIME')
  }
  const workId = mode === 'independent' ? undefined : required(params.work ?? existing?.work, '工作')
  const work = workId ? hub.store.needWork<Work>(workId) : undefined
  if (work) ensure(work.project === project.id && !['done', 'paused', 'cancelled'].includes(work.state), '关联工作不可用', 403)
  const topic = work?.topic ? hub.store.needTopic(work.topic) : undefined
  if (topic) ensure(topic.project === project.id && !topic.archived, '关联话题不可用', 403)
  const parent = project.parent ? hub.store.getProject(project.parent) : undefined
  const node = topic?.node ?? project.node ?? parent?.node
  const driver = topic?.driver ?? project.driver ?? parent?.driver
  const cwd = topic?.cwd ?? project.cwd ?? parent?.cwd
  ensure(node && driver && cwd, '请先在项目设置中指定机器、工具和目录')
  return { mode, tz, cron, work, topic }
}

export const metaAct = (
  domain: string,
  title: string,
  fields: Record<string, FieldSpec>,
  ns: string,
  keyOf: (p: Project, params: Params) => { key: string; scope?: string },
  build: (hub: Hub, p: Project, params: Params, cur: any) => unknown,
): ActionDef => ({
  domain,
  title,
  fields,
  plan(hub, p, params) {
    const { key } = keyOf(p, params)
    const cur = hub.store.getMeta<any>(ns, key) ?? null
    return { conflictSlice: { ns, key, cur }, before: cur, after: build(hub, p, params, cur) }
  },
  apply(hub, p, params, plan) {
    const { key, scope } = keyOf(p, params)
    putOrRemoveMeta(hub, ns, key, plan.after, scope ?? '')
  },
  revert(hub, p, params, before) {
    const { key, scope } = keyOf(p, params)
    putOrRemoveMeta(hub, ns, key, before, scope ?? '')
  },
})

type ProjectBuild = {
  before: Record<string, unknown>
  after: Record<string, unknown>
  patch: Partial<Project>
  revert: Record<string, unknown>
}

export const projectAct = (
  domain: string,
  title: string,
  fields: Record<string, FieldSpec>,
  resolve: (hub: Hub, scope: Project, params: Params) => Project,
  build: (hub: Hub, target: Project, params: Params) => ProjectBuild,
  allowEmpty = false,
): ActionDef => ({
  domain,
  title,
  fields,
  allowEmpty,
  plan(hub, scope, params) {
    const target = resolve(hub, scope, params)
    const { before, after, revert } = build(hub, target, params)
    return { conflictSlice: { id: target.id, ...before }, before, after, revertState: { id: target.id, patch: revert } }
  },
  apply(hub, scope, params) {
    const t = resolve(hub, scope, params)
    hub.project({ id: t.id, ...build(hub, t, params).patch })
  },
  revert(hub, _s, _p, before) {
    restoreProject(hub, before.id, before.patch)
  },
})

type TopicBuild = {
  slice: Record<string, unknown>
  before: Record<string, unknown>
  after: Record<string, unknown>
  patch: Partial<Topic>
  revert: Record<string, unknown>
}

export const topicAct = (
  title: string,
  fields: Record<string, FieldSpec>,
  build: (hub: Hub, project: Project, topic: Topic, params: Params) => TopicBuild,
): ActionDef => ({
  domain: 'topic',
  title,
  fields,
  plan(hub, p, params) {
    const t = needTopic(hub.store, p, params.id)
    const { slice, before, after, revert } = build(hub, p, t, params)
    return { conflictSlice: { id: t.id, ...slice }, before, after, revertState: revert }
  },
  apply(hub, p, params) {
    const t = needTopic(hub.store, p, params.id)
    hub.topic({ id: t.id, ...build(hub, p, t, params).patch })
  },
  revert(hub, _p, params, before) {
    if ('node' in before || 'driver' in before || 'cwd' in before) {
      hub.topic({
        id: params.id,
        ...(before.node !== undefined ? { node: before.node } : {}),
        ...(before.driver !== undefined ? { driver: before.driver } : {}),
        ...(before.cwd !== undefined ? { cwd: before.cwd } : {}),
      })
      return
    }
    const c: Topic = { ...hub.store.needTopic(params.id) }
    for (const [k, v] of Object.entries(before)) {
      if (k === 'settings') c.settings = normalizeSettings(v ?? {})
      else if (v === undefined || v === null) delete (c as any)[k]
      else (c as any)[k] = v
    }
    c.revision = (c.revision ?? 0) + 1
    hub.store.putTopic(c)
    hub.changed()
  },
})

export const ruleAct = (
  title: string,
  fields: Record<string, FieldSpec>,
  build: (hub: Hub, project: Project, rule: Rule, params: Params, actor: string) => { before: unknown; after: unknown; apply: () => void },
): ActionDef => ({
  domain: 'schedule',
  title,
  fields,
  plan(hub, p, params, actor) {
    const rule = needRule(hub.store, p, params.id)
    const { before, after } = build(hub, p, rule, params, actor)
    return { conflictSlice: { rule }, before, after, revertState: rule }
  },
  apply(hub, p, params) {
    build(hub, p, needRule(hub.store, p, params.id), params, 'owner').apply()
  },
  revert(hub, _p, _params, before) {
    hub.store.putRule(before)
    hub.changed()
  },
})

export const vaultAct = (
  title: string,
  fields: Record<string, FieldSpec>,
  build: (hub: Hub, project: Project, vault: Vault, params: Params) => { slice: unknown; before: unknown; after: unknown; next: Vault },
): ActionDef => ({
  domain: 'wiki',
  title,
  fields,
  plan(hub, p, params) {
    const v = needVault(hub.store, p, params.vault_id)
    const { slice, before, after } = build(hub, p, v, params)
    return { conflictSlice: { id: v.id, slice }, before, after, revertState: v }
  },
  apply(hub, p, params) {
    const v = needVault(hub.store, p, params.vault_id)
    hub.store.putVault(build(hub, p, v, params).next)
    hub.changed()
  },
  revert(hub, _p, _params, before) {
    hub.store.putVault(before)
    hub.changed()
  },
})

export const scheduleFields: Record<string, FieldSpec> = {
  title: 'string',
  text: 'string',
  mode: 'string',
  work: 'string',
  enabled: 'boolean',
  next: 'number',
  tz: 'string',
  cron: 'string',
  missed: 'string',
}

export const defaultsPatch = (hub: Hub, target: Project, params: Params) => {
  ensure(
    params.node !== undefined || params.driver !== undefined || params.cwd !== undefined || params.settings !== undefined,
    '缺少默认执行参数',
  )
  checkDefaults(hub, params, target)
  const cleanSettings = params.settings ? normalizeSettings(params.settings) : undefined
  const before = {
    node: target.node ?? null,
    driver: target.driver ?? null,
    cwd: target.cwd ?? null,
    settings: target.settings ?? {},
  }
  const after = {
    node: params.node ?? target.node ?? null,
    driver: params.driver ?? target.driver ?? null,
    cwd: params.cwd ?? target.cwd ?? null,
    settings: cleanSettings ?? target.settings ?? {},
  }
  const { id: _id, ...patch } = params
  if (cleanSettings !== undefined) patch.settings = cleanSettings
  const revert = {
    node: target.node ?? null,
    driver: target.driver ?? null,
    cwd: target.cwd ?? null,
    settings: target.settings ?? null,
  }
  return { before, after, patch, revert }
}

export const strField = <K extends 'name' | 'icon' | 'group'>(k: K, label: string) => (
  _h: Hub,
  p: Project,
  params: Params,
) => {
  const val = required(params[k], label, 128).trim()
  return { before: { [k]: p[k] ?? null }, after: { [k]: val }, patch: { [k]: val }, revert: { [k]: p[k] ?? null } }
}

export const putGrant = (hub: Hub, source: string, slug: string, grant: SkillGrant | null) => {
  const key = skillGrantKey(source, slug)
  if (grant?.machines.length) hub.store.putSkillGrant(key, grant)
  else hub.store.removeSkillGrant(key)
  hub.changed()
}
