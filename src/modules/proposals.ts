import { rmSync } from 'node:fs'
import { CronExpressionParser } from 'cron-parser'
import type { Project, Topic } from '../contracts/api.ts'
import { Fault, ensure, options, required, uid } from '../contracts/errors.ts'
import { normalizeSettings } from '../host/commands.ts'
import { canonicalDigest, canonicalJson, type Hub } from '../host/hub.ts'
import { hasScopeHash } from '../host/scope.ts'
import type { Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { ACTION_CARD_SPECS, actionCardRoute, assertNoSecrets, createActionCard, listActionCards } from './action-cards.ts'
import { sanitizeGatewayUrl } from './identity/gateway.ts'
import type { Binding } from './im/core.ts'
import type { Grant as SkillGrant, Source as SkillSource } from './skills/index.ts'
import { allowedCloneRoots, initialize as initWikiVault, location as wikiLocation, type Vault } from './wiki/git.ts'
import { vaultAccessible } from './wiki/index.ts'
import { saveRule, type Rule, type Work } from './work.ts'

type BaseField = 'string' | 'boolean' | 'number' | 'string[]' | 'record'
type FieldSpec = BaseField | `${BaseField}!`
type Params = Record<string, any>
type ImSource = {
  id: string; project: string; topic: string; binding?: string; name: string
  kind: 'tycho-v1' | 'standard-webhooks' | 'github'; mode: 'notify' | 'record' | 'session'
  file: string; repo?: string; instruction?: string; reply?: boolean
}
export type DiffEntry = { path: string; op: 'add' | 'remove' | 'replace'; before?: unknown; after?: unknown }
type Plan = { conflictSlice: unknown; before: unknown; after: unknown; revertState?: unknown }
type ActionDef = {
  domain: string; title: string; fields: Record<string, FieldSpec>; allowEmpty?: boolean
  plan: (hub: Hub, project: Project, params: Params, actor: string) => Plan
  prepareApply?: (hub: Hub, project: Project, params: Params, plan: Plan) => Promise<unknown>
  cleanupPrepared?: (hub: Hub, prepared: any) => void
  apply: (hub: Hub, project: Project, params: Params, plan: Plan, prepared?: any) => unknown
  revert: (hub: Hub, project: Project, params: Params, before: any, createdRef: any) => void
}
type Proposal = {
  id: string; project: string; actor: string; at: number; origin: string; base: string
  state: 'pending' | 'applied' | 'declined' | 'reviewed' | 'reverted'
  action: string; reason: string; params: Params; key?: string
}
type ProposalMeta = {
  domain: string; conflictHash: string; before: unknown; after: unknown; diff: DiffEntry[]
  reversible: boolean; appliedAt?: number; appliedBefore?: unknown; createdRef?: unknown; revertedAt?: number; revertedBy?: string
}

const META_NS = 'proposal-meta'
const skillGrantKey = (source: string, slug: string) => JSON.stringify([source, slug])
const isPlain = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

// --- Domain Validators ---

function checkEnum<T extends string>(value: unknown, allowed: readonly T[], label: string, code = 'INVALID_ENUM'): T {
  ensure(typeof value === 'string' && (allowed as readonly string[]).includes(value), `${label}无效`, 400, code)
  return value as T
}

function checkTz(raw: unknown): string {
  const tz = required(raw, '时区', 128).trim()
  ensure(tz === 'UTC' || /^[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?$/.test(tz), '无效的 IANA 时区', 400, 'INVALID_TIMEZONE')
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }) } catch { throw new Fault('无效的 IANA 时区', 400, 'INVALID_TIMEZONE') }
  return tz
}

function checkCron(cron: string, tz: string): number {
  const expr = required(cron, 'Cron 表达式', 128).trim()
  try { return CronExpressionParser.parse(expr, { tz, currentDate: new Date() }).next().getTime() } catch { throw new Fault('Cron 表达式无效', 400, 'INVALID_CRON') }
}

function checkUrl(raw: unknown, label: string, allowSsh = false): string {
  const value = required(raw, label, 2048).trim()
  ensure(!/[\x00-\x1f\s]/.test(value), `${label}无效`, 400, 'INVALID_URL')
  if (allowSsh && /^git@[\w.-]+:[\w./-]+$/.test(value)) return value
  let url: URL
  try { url = new URL(value) } catch { throw new Fault(`${label}格式无效`, 400, 'INVALID_URL') }
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)
  ensure(url.protocol === 'https:' || (url.protocol === 'http:' && loopback) || (allowSsh && url.protocol === 'ssh:'), `${label}仅支持 HTTPS 或本机回环地址`, 400, 'INVALID_URL')
  ensure(!url.password && (!url.username || (allowSsh && url.protocol === 'ssh:')), `${label}禁止内嵌凭据`, 400, 'SECRET_NOT_ALLOWED')
  ensure(!url.search && !url.hash, `${label}不支持查询参数或片段`, 400, 'INVALID_URL')
  return value
}

const checkBranch = (raw: unknown) => {
  const b = required(raw, '分支', 150).trim()
  ensure(/^[\p{L}\d_][\p{L}\d._/-]*$/u.test(b) && !b.includes('..'), '分支名无效', 400, 'INVALID_BRANCH')
  return b
}
const checkRelPath = (raw: unknown, label: string) => {
  const v = required(raw, label, 512).trim()
  ensure(!v.startsWith('/') && !v.includes('\\') && !v.split('/').some((s) => !s || s === '.' || s === '..'), `${label}必须为安全的相对路径`, 400, 'INVALID_PATH')
  return v
}
const checkList = (raw: unknown, label: string, max = 200) => {
  ensure(Array.isArray(raw) && raw.length <= max, `${label}列表无效`)
  return [...new Set(raw.map((item) => required(item, label, 2048).trim()))]
}
const checkClock = (raw: unknown, label: string) => {
  const v = required(raw, label, 16).trim()
  ensure(/^([01]\d|2[0-3]):[0-5]\d$/.test(v), `${label}需为 HH:MM 格式`, 400, 'INVALID_TIME')
  return v
}

function checkDefaults(hub: Hub, params: Params, current?: Pick<Project, 'node' | 'driver' | 'cwd'>): void {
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
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap((k) => computeDiff(before[k], after[k], prefix ? `${prefix}.${k}` : k))
  }
  const op: DiffEntry['op'] = before === undefined || before === null ? 'add' : after === undefined || after === null ? 'remove' : 'replace'
  return [{ path: prefix || '$', op, before, after }]
}

// --- Scoped Lookups & Declarative Action Combinators ---

function restoreProject(hub: Hub, id: string, patch: Record<string, any>): void {
  const next: Project = { ...hub.store.needProject(id) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) delete (next as any)[k]
    else (next as any)[k] = v
  }
  hub.store.putProject(next); hub.changed()
}
function removeProjectIfUnused(hub: Hub, id: string): void {
  if (hub.store.listTopics(id).length || hub.store.listProjects().some((p) => p.parent === id)) restoreProject(hub, id, { archived: true })
  else { hub.store.stmt('DELETE FROM projects WHERE id = ?').run(id); hub.changed() }
}
const needTarget = (s: Store, scope: Project, id?: string) => {
  if (!id || id === scope.id) return scope
  const t = s.needProject(id); ensure(t.parent === scope.id, '目标项目不在当前项目范围内', 403); return t
}
const needLead = (s: Store, scope: Project, id: string) => {
  const l = s.needProject(required(id, '子项目编号')); ensure(l.parent === scope.id, '子项目不属于当前项目', 403); return l
}
const needTopic = (s: Store, scope: Project, id: string) => {
  const t = s.needTopic(required(id, '话题编号')); ensure(t.project === scope.id, '话题不属于当前项目', 403); return t
}
const needRule = (s: Store, scope: Project, id: string) => {
  const r = s.needRule<Rule>(required(id, '定时编号')); ensure(r.project === scope.id, '定时不属于当前项目', 403); return r
}
const needVault = (s: Store, scope: Project, id: string) => {
  const v = s.listVaults<Vault>().find((x) => x.id === required(id, '知识库编号'))
  ensure(v, '知识库不存在', 404, 'NOT_FOUND'); ensure(vaultAccessible(s, v, scope.id), '知识库未关联当前项目', 403); return v
}
const putOrRemoveMeta = (hub: Hub, ns: string, key: string, value: unknown, scope = '') => {
  if (value === undefined || value === null) hub.store.removeMeta(ns, key)
  else hub.store.putMeta(ns, key, value, scope)
  hub.changed()
}

function checkSchedule(hub: Hub, project: Project, params: Params, actor: string, existing?: Rule) {
  const mode = params.mode ?? existing?.mode
  if (actor !== 'owner') ensure(mode !== 'conversation', 'AI 提议不允许设置 conversation 模式，请在控制台亲自操作', 403, 'CONVERSATION_MODE_FORBIDDEN')
  checkEnum(mode, actor === 'owner' ? ['independent', 'work', 'conversation'] : ['independent', 'work'], '执行方式', 'INVALID_MODE')
  if (params.missed !== undefined) checkEnum(params.missed, ['skip', 'once'], '错过策略', 'INVALID_MISSED_POLICY')
  const tz = params.tz !== undefined ? checkTz(params.tz) : existing?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const cron = params.cron !== undefined ? params.cron.trim() || undefined : existing?.cron
  if (cron) checkCron(cron, tz)
  else ensure(typeof (params.next ?? existing?.next) === 'number' && Number.isSafeInteger(params.next ?? existing?.next) && (params.next ?? existing?.next) > 0, '请设置有效的执行时间或 Cron', 400, 'INVALID_SCHEDULE_TIME')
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

const metaAct = (
  domain: string, title: string, fields: Record<string, FieldSpec>, ns: string,
  keyOf: (p: Project, params: Params) => { key: string; scope?: string },
  build: (hub: Hub, p: Project, params: Params, cur: any) => unknown,
): ActionDef => ({
  domain, title, fields,
  plan(hub, p, params) {
    const { key } = keyOf(p, params); const cur = hub.store.getMeta<any>(ns, key) ?? null
    return { conflictSlice: { ns, key, cur }, before: cur, after: build(hub, p, params, cur) }
  },
  apply(hub, p, params, plan) { const { key, scope } = keyOf(p, params); putOrRemoveMeta(hub, ns, key, plan.after, scope ?? '') },
  revert(hub, p, params, before) { const { key, scope } = keyOf(p, params); putOrRemoveMeta(hub, ns, key, before, scope ?? '') },
})

const projectAct = (
  domain: string, title: string, fields: Record<string, FieldSpec>,
  resolve: (hub: Hub, scope: Project, params: Params) => Project,
  build: (hub: Hub, target: Project, params: Params) => { before: Record<string, unknown>; after: Record<string, unknown>; patch: Partial<Project>; revert: Record<string, unknown> },
  allowEmpty = false,
): ActionDef => ({
  domain, title, fields, allowEmpty,
  plan(hub, scope, params) {
    const target = resolve(hub, scope, params); const { before, after, revert } = build(hub, target, params)
    return { conflictSlice: { id: target.id, ...before }, before, after, revertState: { id: target.id, patch: revert } }
  },
  apply(hub, scope, params) { const t = resolve(hub, scope, params); hub.project({ id: t.id, ...build(hub, t, params).patch }) },
  revert(hub, _s, _p, before) { restoreProject(hub, before.id, before.patch) },
})

const topicAct = (
  title: string, fields: Record<string, FieldSpec>,
  build: (hub: Hub, project: Project, topic: Topic, params: Params) => { slice: Record<string, unknown>; before: Record<string, unknown>; after: Record<string, unknown>; patch: Partial<Topic>; revert: Record<string, unknown> },
): ActionDef => ({
  domain: 'topic', title, fields,
  plan(hub, p, params) {
    const t = needTopic(hub.store, p, params.id); const { slice, before, after, revert } = build(hub, p, t, params)
    return { conflictSlice: { id: t.id, ...slice }, before, after, revertState: revert }
  },
  apply(hub, p, params) { const t = needTopic(hub.store, p, params.id); hub.topic({ id: t.id, ...build(hub, p, t, params).patch }) },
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
    c.revision = (c.revision ?? 0) + 1; hub.store.putTopic(c); hub.changed()
  },
})

const ruleAct = (
  title: string, fields: Record<string, FieldSpec>,
  build: (hub: Hub, project: Project, rule: Rule, params: Params, actor: string) => { before: unknown; after: unknown; apply: () => void },
): ActionDef => ({
  domain: 'schedule', title, fields,
  plan(hub, p, params, actor) {
    const rule = needRule(hub.store, p, params.id); const { before, after } = build(hub, p, rule, params, actor)
    return { conflictSlice: { rule }, before, after, revertState: rule }
  },
  apply(hub, p, params) { build(hub, p, needRule(hub.store, p, params.id), params, 'owner').apply() },
  revert(hub, _p, _params, before) { hub.store.putRule(before); hub.changed() },
})

const vaultAct = (
  title: string, fields: Record<string, FieldSpec>,
  build: (hub: Hub, project: Project, vault: Vault, params: Params) => { slice: unknown; before: unknown; after: unknown; next: Vault },
): ActionDef => ({
  domain: 'wiki', title, fields,
  plan(hub, p, params) {
    const v = needVault(hub.store, p, params.vault_id); const { slice, before, after } = build(hub, p, v, params)
    return { conflictSlice: { id: v.id, slice }, before, after, revertState: v }
  },
  apply(hub, p, params) { const v = needVault(hub.store, p, params.vault_id); hub.store.putVault(build(hub, p, v, params).next); hub.changed() },
  revert(hub, _p, _params, before) { hub.store.putVault(before); hub.changed() },
})

const scheduleFields: Record<string, FieldSpec> = {
  title: 'string', text: 'string', mode: 'string', work: 'string', enabled: 'boolean', next: 'number', tz: 'string', cron: 'string', missed: 'string',
}
const defaultsPatch = (hub: Hub, target: Project, params: Params) => {
  ensure(params.node !== undefined || params.driver !== undefined || params.cwd !== undefined || params.settings !== undefined, '缺少默认执行参数')
  checkDefaults(hub, params, target)
  const cleanSettings = params.settings ? normalizeSettings(params.settings) : undefined
  const before = { node: target.node ?? null, driver: target.driver ?? null, cwd: target.cwd ?? null, settings: target.settings ?? {} }
  const after = { node: params.node ?? target.node ?? null, driver: params.driver ?? target.driver ?? null, cwd: params.cwd ?? target.cwd ?? null, settings: cleanSettings ?? target.settings ?? {} }
  const { id: _id, ...patch } = params
  if (cleanSettings !== undefined) patch.settings = cleanSettings
  return { before, after, patch, revert: { node: target.node ?? null, driver: target.driver ?? null, cwd: target.cwd ?? null, settings: target.settings ?? null } }
}
const strField = <K extends 'name' | 'icon' | 'group'>(k: K, label: string) => (_h: Hub, p: Project, params: Params) => {
  const val = required(params[k], label, 128).trim()
  return { before: { [k]: p[k] ?? null }, after: { [k]: val }, patch: { [k]: val }, revert: { [k]: p[k] ?? null } }
}
const putGrant = (hub: Hub, source: string, slug: string, grant: SkillGrant | null) => {
  const key = skillGrantKey(source, slug)
  if (grant?.machines.length) hub.store.putSkillGrant(key, grant); else hub.store.removeSkillGrant(key)
  hub.changed()
}

// --- 55 Declarative Core Config Actions across 10 Domains ---

export const CORE_ACTIONS: Record<string, ActionDef> = {
  // 1. project.* (13)
  'project.create': {
    domain: 'project', title: '创建项目',
    fields: { name: 'string!', icon: 'string', group: 'string', note: 'string', node: 'string', driver: 'string', cwd: 'string', mcp: 'boolean', chat: 'boolean', machines: 'string[]', contacts: 'string[]', settings: 'record' },
    plan(hub, _p, params) {
      const name = required(params.name, '项目名', 120).trim()
      if (params.machines) for (const id of checkList(params.machines, '机器')) hub.store.needMachine(id)
      if (params.contacts) for (const id of checkList(params.contacts, '协作项目')) hub.store.needProject(id)
      checkDefaults(hub, params)
      return { conflictSlice: { action: 'project.create', name, exists: hub.store.listProjects().some((p) => !p.parent && p.name === name) }, before: null, after: { ...params, name } }
    },
    apply: (hub, _p, params) => hub.project(params).id,
    revert: (hub, _p, _params, _b, id) => { if (id) removeProjectIfUnused(hub, String(id)) },
  },
  'project.rename': projectAct('project', '重命名项目', { name: 'string!' }, (_h, p) => p, strField('name', '项目名')),
  'project.archive': projectAct('project', '归档项目', { project_id: 'string' }, (h, p, params) => needTarget(h.store, p, params.project_id), (_h, p) => ({ before: { archived: Boolean(p.archived) }, after: { archived: true }, patch: { archived: true }, revert: { archived: p.archived ?? null } }), true),
  'project.unarchive': projectAct('project', '取消归档项目', { project_id: 'string' }, (h, p, params) => needTarget(h.store, p, params.project_id), (_h, p) => ({ before: { archived: Boolean(p.archived) }, after: { archived: false }, patch: { archived: false }, revert: { archived: p.archived ?? null } }), true),
  'project.pin': {
    domain: 'project', title: '置顶或取消置顶项目', fields: { pinned: 'boolean!', order: 'number' },
    plan(hub, p, params) {
      if (params.order !== undefined) ensure(Number.isFinite(params.order), '排序值无效')
      const wasPinned = Boolean(hub.store.getMeta<boolean>('project-pinned', p.id))
      const before = { pinned: wasPinned, order: p.order ?? null }
      return { conflictSlice: { id: p.id, ...before }, before, after: { pinned: params.pinned, order: params.order ?? p.order ?? null }, revertState: { pinned: wasPinned, order: p.order ?? null } }
    },
    apply(hub, p, params) {
      if (params.pinned) hub.store.putMeta('project-pinned', p.id, true)
      else hub.store.removeMeta('project-pinned', p.id)
      if (params.order !== undefined) hub.project({ id: p.id, order: params.order }); else hub.changed()
    },
    revert(hub, p, _params, before) {
      if (before.pinned) hub.store.putMeta('project-pinned', p.id, true)
      else hub.store.removeMeta('project-pinned', p.id)
      restoreProject(hub, p.id, { order: before.order })
    },
  },
  'project.icon': projectAct('project', '修改项目图标', { icon: 'string!' }, (_h, p) => p, strField('icon', '图标')),
  'project.group': projectAct('project', '修改项目分组', { group: 'string!' }, (_h, p) => p, strField('group', '分组')),
  'project.chat.set': projectAct('project', '启停项目对话', { enabled: 'boolean!' }, (_h, p) => p, (_h, p, params) => ({ before: { chat: p.chat !== false }, after: { chat: params.enabled }, patch: { chat: params.enabled }, revert: { chat: p.chat ?? null } })),
  'project.machines.set': projectAct('project', '设置项目允许的机器范围', { machines: 'string[]!' }, (_h, p) => p, (hub, p, params) => {
    const machines = checkList(params.machines, '机器'); for (const id of machines) hub.store.needMachine(id)
    return { before: { machines: p.machines ?? [] }, after: { machines }, patch: { machines }, revert: { machines: p.machines ?? null } }
  }),
  'project.contacts.set': projectAct('project', '设置项目跨项目联系白名单', { contacts: 'string[]!' }, (_h, p) => p, (hub, p, params) => {
    const contacts = checkList(params.contacts, '协作项目')
    for (const id of contacts) {
      ensure(id !== p.id, '不能将项目自身加入联系白名单', 400, 'INVALID_CONTACT')
      ensure(!hub.store.needProject(id).archived, '联系目标项目已归档', 409, 'PROJECT_ARCHIVED')
    }
    return { before: { contacts: p.contacts ?? [] }, after: { contacts }, patch: { contacts }, revert: { contacts: p.contacts ?? null } }
  }),
  'project.folders.set': metaAct('project', '设置项目工作目录范围', { folders: 'string[]!' }, 'project-config', (p) => ({ key: `${p.id}:folders`, scope: p.id }), (_h, _p, params) => checkList(params.folders, '目录')),
  'project.sources.set': metaAct('project', '设置项目资料来源', { sources: 'string[]!' }, 'project-config', (p) => ({ key: `${p.id}:sources`, scope: p.id }), (_h, _p, params) => checkList(params.sources, '来源')),
  'project.defaults.set': projectAct('project', '设置项目默认执行位置与参数', { node: 'string', driver: 'string', cwd: 'string', settings: 'record' }, (_h, p) => p, defaultsPatch),

  // 2. lead.* (6)
  'lead.create': {
    domain: 'lead', title: '新建子项目', fields: { name: 'string!', note: 'string', charter: 'string', wiki_prefixes: 'string[]' },
    plan(hub, p, params) {
      ensure(!p.parent, '子项目不能再创建子项目')
      const name = required(params.name, '子项目名', 120).trim()
      const prefixes = params.wiki_prefixes !== undefined ? checkList(params.wiki_prefixes, '前缀').map((s) => checkRelPath(s, '前缀')) : undefined
      return {
        conflictSlice: { parent: p.id, name, dup: hub.store.listProjects().some((x) => x.parent === p.id && x.name === name) },
        before: null,
        after: { name, charter: params.charter ?? params.note ?? null, state: 'active', ...(prefixes !== undefined ? { wiki_prefixes: prefixes } : {}) },
      }
    },
    apply(hub, p, params, plan) {
      const c = hub.project({ name: params.name.trim(), note: params.charter ?? params.note, parent: p.id })
      const meta: Record<string, unknown> = { state: 'active', charter: params.charter ?? params.note }
      if ((plan.after as any).wiki_prefixes !== undefined) meta.wiki_prefixes = (plan.after as any).wiki_prefixes
      hub.store.putMeta('lead-meta', c.id, meta, p.id)
      return c.id
    },
    revert(hub, _p, _params, _b, id) { if (id) { hub.store.removeMeta('lead-meta', String(id)); removeProjectIfUnused(hub, String(id)) } },
  },
  'lead.rename': projectAct('lead', '重命名子项目', { id: 'string!', name: 'string!' }, (h, p, params) => needLead(h.store, p, params.id), strField('name', '子项目名')),
  'lead.charter.set': {
    domain: 'lead', title: '更新子项目章程', fields: { id: 'string!', charter: 'string!' },
    plan(hub, p, params) {
      const lead = needLead(hub.store, p, params.id); const charter = required(params.charter, '章程', 50_000)
      const meta = hub.store.getMeta<Record<string, any>>('lead-meta', lead.id); const before = { charter: meta?.charter ?? lead.note ?? null }
      return { conflictSlice: { id: lead.id, ...before }, before, after: { charter }, revertState: { meta: meta ?? null, note: lead.note ?? null } }
    },
    apply(hub, p, params) {
      const lead = needLead(hub.store, p, params.id)
      hub.store.putMeta('lead-meta', lead.id, { ...(hub.store.getMeta<Record<string, any>>('lead-meta', lead.id) ?? { state: 'active' }), charter: params.charter }, p.id)
      hub.project({ id: lead.id, note: params.charter })
    },
    revert(hub, p, params, before) { putOrRemoveMeta(hub, 'lead-meta', params.id, before.meta, p.id); restoreProject(hub, params.id, { note: before.note }) },
  },
  'lead.state.set': {
    domain: 'lead', title: '切换子项目状态', fields: { id: 'string!', state: 'string!' },
    plan(hub, p, params) {
      const lead = needLead(hub.store, p, params.id); const state = checkEnum(params.state, ['active', 'dormant', 'retired'], '子项目状态', 'INVALID_LEAD_STATE')
      const meta = hub.store.getMeta<Record<string, any>>('lead-meta', lead.id)
      const before = { state: meta?.state ?? (lead.archived ? 'retired' : lead.chat === false ? 'dormant' : 'active'), archived: Boolean(lead.archived), chat: lead.chat !== false }
      return { conflictSlice: { id: lead.id, ...before }, before, after: { state, archived: state === 'retired', chat: state === 'active' }, revertState: { meta: meta ?? null, archived: lead.archived ?? null, chat: lead.chat ?? null } }
    },
    apply(hub, p, params) {
      const lead = needLead(hub.store, p, params.id)
      hub.store.putMeta('lead-meta', lead.id, { ...(hub.store.getMeta<Record<string, any>>('lead-meta', lead.id) ?? {}), state: params.state }, p.id)
      hub.project({ id: lead.id, archived: params.state === 'retired', chat: params.state === 'active' })
    },
    revert(hub, p, params, before) { putOrRemoveMeta(hub, 'lead-meta', params.id, before.meta, p.id); restoreProject(hub, params.id, { archived: before.archived, chat: before.chat }) },
  },
  'lead.wiki_prefixes.set': metaAct('lead', '设置子项目知识库写入前缀', { id: 'string!', prefixes: 'string[]!' }, 'lead-meta', (p, params) => ({ key: params.id, scope: p.id }), (hub, p, params, cur) => {
    needLead(hub.store, p, params.id)
    return { ...(cur ?? { state: 'active' }), wiki_prefixes: checkList(params.prefixes, '前缀').map((s) => checkRelPath(s, '前缀')) }
  }),
  'lead.defaults.set': projectAct('lead', '设置子项目默认执行位置与参数', { id: 'string!', node: 'string', driver: 'string', cwd: 'string', settings: 'record' }, (h, p, params) => needLead(h.store, p, params.id), defaultsPatch),

  // 3. topic.* (4)
  'topic.rename': topicAct('重命名话题', { id: 'string!', name: 'string!' }, (_h, _p, t, params) => {
    const name = required(params.name, '话题名称', 300).trim()
    return { slice: { name: t.name }, before: { name: t.name }, after: { name }, patch: { name }, revert: { name: t.name } }
  }),
  'topic.archive': topicAct('归档或恢复话题', { id: 'string!', archived: 'boolean' }, (_h, _p, t, params) => {
    const archived = params.archived ?? true
    return { slice: { archived: Boolean(t.archived) }, before: { archived: Boolean(t.archived) }, after: { archived }, patch: { archived }, revert: { archived: t.archived ?? null } }
  }),
  'topic.settings.set': topicAct('修改话题运行参数', { id: 'string!', settings: 'record!' }, (_h, _p, t, params) => {
    const settings = normalizeSettings(params.settings)
    return { slice: { settings: t.settings, rev: t.revision ?? 0 }, before: { settings: t.settings }, after: { settings }, patch: { settings }, revert: { settings: t.settings } }
  }),
  'topic.rebind': topicAct('重新绑定话题执行位置', { id: 'string!', node: 'string', driver: 'string', cwd: 'string' }, (hub, p, t, params) => {
    ensure(params.node !== undefined || params.driver !== undefined || params.cwd !== undefined, '请指定新的执行位置')
    const [node, driver, cwd] = [params.node ?? t.node, params.driver ?? t.driver, params.cwd ?? t.cwd]
    const m = hub.store.needMachine(required(node, '机器')); hub.allowed(p, m.id)
    ensure(m.folders.includes(cwd), '请选择已登记的目录'); ensure(m.drivers.some((d) => d.id === driver), '机器没有该工具')
    const before = { node: t.node, driver: t.driver, cwd: t.cwd }
    return { slice: { ...before, rev: t.revision ?? 0 }, before, after: { node, driver, cwd }, patch: { node: params.node, driver: params.driver, cwd: params.cwd }, revert: before }
  }),

  // 4. schedule.* (6)
  'schedule.create': {
    domain: 'schedule', title: '新增定时任务', fields: { ...scheduleFields, title: 'string!', text: 'string!', mode: 'string!' },
    plan(hub, p, params, actor) {
      const { mode, tz, cron, work, topic } = checkSchedule(hub, p, params, actor)
      return {
        conflictSlice: { project: p.id, archived: Boolean(p.archived), node: p.node ?? null, driver: p.driver ?? null, cwd: p.cwd ?? null, work: work ? { id: work.id, state: work.state, topic: work.topic ?? null } : null, topic: topic ? { id: topic.id, node: topic.node, driver: topic.driver, cwd: topic.cwd, rev: topic.revision ?? 0 } : null },
        before: null, after: { title: required(params.title, '定时名称', 140), text: required(params.text, '定时内容', 50_000), mode, work: work?.id ?? null, cron: cron ?? null, tz, next: params.next ?? null, missed: params.missed ?? 'once', enabled: params.enabled !== false },
      }
    },
    apply: (hub, p, params) => saveRule(hub, { ...params, project: p.id }).id,
    revert: (hub, _p, _params, _b, id) => { if (id) { hub.store.removeRule(String(id)); hub.changed() } },
  },
  'schedule.update': {
    domain: 'schedule', title: '更新定时任务', fields: { ...scheduleFields, id: 'string!' },
    plan(hub, p, params, actor) {
      const old = needRule(hub.store, p, params.id); ensure(Object.keys(params).length > 1, '缺少更新字段')
      const { mode, tz, cron, work, topic } = checkSchedule(hub, p, params, actor, old)
      const after = { ...old, ...params, mode, tz, cron, work: work?.id, missed: params.missed ?? old.missed, enabled: params.enabled ?? old.enabled }
      return { conflictSlice: { rule: old, topic: topic ? { id: topic.id, node: topic.node, driver: topic.driver, cwd: topic.cwd, rev: topic.revision ?? 0 } : null }, before: old, after }
    },
    apply: (hub, p, params) => { saveRule(hub, { ...needRule(hub.store, p, params.id), ...params, project: p.id }) },
    revert: (hub, _p, _params, before) => { hub.store.putRule(before); hub.changed() },
  },
  'schedule.enable': ruleAct('启用定时任务', { id: 'string!' }, (hub, _p, r) => { ensure(r.next && !r.error, '请先调整时间和执行位置'); return { before: { enabled: r.enabled }, after: { enabled: true }, apply: () => { hub.store.putRule({ ...r, enabled: true }); hub.changed() } } }),
  'schedule.disable': ruleAct('停用定时任务', { id: 'string!' }, (hub, _p, r) => ({ before: { enabled: r.enabled }, after: { enabled: false }, apply: () => { hub.store.putRule({ ...r, enabled: false }); hub.changed() } })),
  'schedule.delete': ruleAct('删除定时任务', { id: 'string!' }, (hub, _p, r) => ({ before: r, after: null, apply: () => { hub.store.removeRule(r.id); hub.changed() } })),
  'schedule.missed.set': ruleAct('设置定时错过策略', { id: 'string!', missed: 'string!' }, (hub, _p, r, params) => {
    const missed = checkEnum(params.missed, ['skip', 'once'], '错过策略', 'INVALID_MISSED_POLICY')
    return { before: { missed: r.missed }, after: { missed }, apply: () => { hub.store.putRule({ ...r, missed }); hub.changed() } }
  }),

  // 5. wiki.* (5)
  'wiki.vault.register': {
    domain: 'wiki', title: '登记知识库', fields: { name: 'string!', branch: 'string', remote: 'string', write_prefixes: 'string[]' },
    plan(hub, p, params) {
      const name = required(params.name, '知识库名称', 120).trim(); const branch = params.branch ? checkBranch(params.branch) : 'main'
      const remote = params.remote ? checkUrl(params.remote, 'Git 远端', true) : undefined
      const writePrefixes = params.write_prefixes ? checkList(params.write_prefixes, '写入前缀').map((s) => checkRelPath(s, '写入前缀')) : undefined
      return { conflictSlice: { action: 'wiki.vault.register', project: p.id, name, exists: hub.store.listVaults<Vault>().some((v) => v.name === name) }, before: null, after: { name, branch, remote: remote ?? null, projects: [p.id], writePrefixes: writePrefixes ?? [] } }
    },
    async prepareApply(hub, _p, _params, plan) {
      const a = plan.after as any, id = uid()
      const dir = wikiLocation(hub, id)
      const branch = await initWikiVault(dir, a.remote ?? undefined, a.branch, allowedCloneRoots(hub.store))
      return { id, branch, dir }
    },
    cleanupPrepared(_hub, prepared) {
      if (prepared?.dir) try { rmSync(prepared.dir, { recursive: true, force: true }) } catch { /* ignore */ }
    },
    apply(hub, p, params, plan, prepared) {
      const a = plan.after as any, id = prepared?.id ?? uid(), branch = prepared?.branch ?? a.branch
      hub.store.putVault<Vault>({ id, name: a.name, branch, remote: a.remote ?? undefined, projects: [p.id], writePrefixes: params.write_prefixes ? a.writePrefixes : undefined })
      hub.changed(); return id
    },
    revert(hub, _p, _params, _b, id) {
      if (!id) return
      hub.store.stmt('DELETE FROM wiki_vaults WHERE id = ?').run(String(id))
      try { rmSync(wikiLocation(hub, String(id)), { recursive: true, force: true }) } catch { /* ignore */ }
      hub.changed()
    },
  },
  'wiki.vault.detach': vaultAct('解除知识库关联', { vault_id: 'string!' }, (_h, p, v) => { const projects = v.projects.filter((id) => id !== p.id); return { slice: v.projects, before: { projects: v.projects }, after: { projects }, next: { ...v, projects } } }),
  'wiki.grant.set': vaultAct('设置知识库授权项目', { vault_id: 'string!', projects: 'string[]!' }, (hub, _p, v, params) => {
    const projects = checkList(params.projects, '项目'); ensure(projects.length > 0, '请至少选择一个项目')
    for (const id of projects) hub.store.needProject(id)
    return { slice: v.projects, before: { projects: v.projects }, after: { projects }, next: { ...v, projects } }
  }),
  'wiki.prefixes.set': vaultAct('设置知识库写入前缀', { vault_id: 'string!', prefixes: 'string[]!' }, (_h, _p, v, params) => {
    const writePrefixes = checkList(params.prefixes, '前缀').map((s) => checkRelPath(s, '前缀'))
    return { slice: v.writePrefixes ?? [], before: { writePrefixes: v.writePrefixes ?? [] }, after: { writePrefixes }, next: { ...v, writePrefixes } }
  }),
  'wiki.pinned.set': metaAct('wiki', '设置常驻知识库页面', { vault_id: 'string!', pages: 'string[]!' }, 'wiki-pinned', (p, params) => ({ key: `${p.id}:${params.vault_id}`, scope: p.id }), (hub, p, params) => {
    needVault(hub.store, p, params.vault_id)
    return checkList(params.pages, '页面').map((page) => { const c = checkRelPath(page, '页面路径'); ensure(c.endsWith('.md'), '页面路径必须以 .md 结尾'); return c })
  }),

  // 6. skills.* (4)
  'skills.source.add': {
    domain: 'skills', title: '新增技能来源', fields: { name: 'string!', remote: 'string!', branch: 'string', subpath: 'string' },
    plan(hub, _p, params) {
      const name = required(params.name, '名称', 120).trim(); const remote = checkUrl(params.remote, '技能仓库地址', true)
      const branch = params.branch ? checkBranch(params.branch) : 'main'; const subpath = params.subpath ? checkRelPath(params.subpath, '子目录') : ''
      return { conflictSlice: { remote, branch, subpath, dup: hub.store.listSkillSources<SkillSource>().some((s) => s.remote === remote && s.branch === branch && s.subpath === subpath) }, before: null, after: { name, remote, branch, subpath } }
    },
    apply(hub, _p, _params, plan) { const id = uid(); hub.store.putSkillSource<SkillSource>({ id, ...(plan.after as any), commit: '', updated: Date.now(), skills: [] }); hub.changed(); return id },
    revert: (hub, _p, _params, _b, id) => { if (id) { hub.store.removeSkillSource(String(id)); hub.changed() } },
  },
  'skills.source.remove': {
    domain: 'skills', title: '移除技能来源', fields: { id: 'string!' },
    plan(hub, _p, params) {
      const source = hub.store.needSkillSource<SkillSource>(required(params.id, '技能源编号')); const grants = hub.store.listSkillGrants<SkillGrant>(source.id)
      return { conflictSlice: { source, grants }, before: { source, grants }, after: null }
    },
    apply(hub, _p, params) { for (const g of hub.store.listSkillGrants<SkillGrant>(params.id)) hub.store.removeSkillGrant(skillGrantKey(g.source, g.slug)); hub.store.removeSkillSource(params.id); hub.changed() },
    revert(hub, _p, _params, before) { hub.store.putSkillSource(before.source); for (const g of before.grants as SkillGrant[]) hub.store.putSkillGrant(skillGrantKey(g.source, g.slug), g); hub.changed() },
  },
  'skills.grant.set': {
    domain: 'skills', title: '授予机器技能权限', fields: { source: 'string!', slug: 'string!', machines: 'string[]!', revision: 'string' },
    plan(hub, _p, params) {
      const src = hub.store.needSkillSource<SkillSource>(required(params.source, '技能源')); const slug = checkRelPath(params.slug, '技能标识')
      const machines = checkList(params.machines, '机器'); for (const id of machines) hub.store.needMachine(id)
      const current = hub.store.listSkillGrants<SkillGrant>(src.id).find((g) => g.slug === slug) ?? null
      const revision = params.revision ? required(params.revision, '版本', 128) : src.skills.find((s) => s.slug === slug)?.revision ?? 'latest'
      return { conflictSlice: { key: skillGrantKey(src.id, slug), current }, before: current, after: { source: src.id, slug, revision, machines } }
    },
    apply: (hub, _p, _params, plan) => putGrant(hub, (plan.after as SkillGrant).source, (plan.after as SkillGrant).slug, plan.after as SkillGrant),
    revert: (hub, _p, params, before) => putGrant(hub, params.source, params.slug, before),
  },
  'skills.grant.revoke': {
    domain: 'skills', title: '撤销机器技能权限', fields: { source: 'string!', slug: 'string!', machines: 'string[]' },
    plan(hub, _p, params) {
      const cur = hub.store.listSkillGrants<SkillGrant>(required(params.source, '技能源')).find((g) => g.slug === params.slug)
      ensure(cur, '技能授权不存在', 404, 'NOT_FOUND')
      const drop = params.machines ? new Set(checkList(params.machines, '机器')) : null
      const remaining = drop ? cur.machines.filter((m) => !drop.has(m)) : []
      return { conflictSlice: { key: skillGrantKey(cur.source, cur.slug), cur }, before: cur, after: remaining.length ? { ...cur, machines: remaining } : null }
    },
    apply: (hub, _p, params, plan) => putGrant(hub, params.source, params.slug, plan.after as SkillGrant | null),
    revert: (hub, _p, params, before) => putGrant(hub, params.source, params.slug, before),
  },

  // 7. identity.* (4)
  'identity.preferred.set': metaAct('identity', '设置默认首选账号', { key: 'string', adapter: 'string', identity: 'string', clear: 'boolean' }, 'accounts', () => ({ key: 'default' }), (hub, _p, params) => {
    if (params.clear) return null
    const key = params.key ? required(params.key, '账号键', 256) : JSON.stringify([required(params.adapter, '适配器', 64), required(params.identity, '账号标识', 256)])
    ensure(hub.store.getAccountRegistration(key), '指定账号尚未登记', 404, 'NOT_FOUND'); return key
  }),
  'identity.gateway.configure': metaAct('identity', '配置模型网关端点', { adapter: 'string!', origin: 'string!', id: 'string', api: 'string', model: 'string', key_env: 'string' }, 'identity-gateway', (_p, params) => ({ key: `${params.adapter}:${params.id ?? checkUrl(params.origin, '网关地址')}` }), (_h, _p, params) => {
    checkUrl(params.origin, '网关地址', false)
    let origin: string; try { origin = sanitizeGatewayUrl(params.origin) } catch (err) { throw new Fault(err instanceof Error ? err.message : '网关地址无效', 400, 'INVALID_URL') }
    if (params.key_env !== undefined) ensure(/^[A-Z_][A-Z0-9_]{1,63}$/.test(params.key_env), '环境变量名必须为大写标识符', 400, 'INVALID_ENV_NAME')
    return { adapter: required(params.adapter, '适配器', 64).trim(), id: params.id ? required(params.id, '网关编号', 128) : origin, origin, api: params.api ? required(params.api, '网关协议', 64) : undefined, model: params.model ? required(params.model, '模型', 160) : undefined, key_env: params.key_env }
  }),
  'identity.login.refuse': metaAct('identity', '拒绝机器账号自动登录', { node: 'string!', adapter: 'string!', reason: 'string' }, 'identity-login-policy', (_p, params) => ({ key: `${params.node}:${params.adapter}` }), (hub, _p, params) => { hub.store.needMachine(required(params.node, '机器')); return { allowed: false, reason: params.reason ? required(params.reason, '原因', 500) : undefined } }),
  'identity.login.allow': metaAct('identity', '允许机器账号登录', { node: 'string!', adapter: 'string!' }, 'identity-login-policy', (_p, params) => ({ key: `${params.node}:${params.adapter}` }), (hub, _p, params) => { hub.store.needMachine(required(params.node, '机器')); return { allowed: true } }),

  // 8. im.* / inbound.* (7)
  'im.binding.set': {
    domain: 'im', title: '设置 IM 话题绑定', fields: { topic: 'string!', bot: 'string!', actor: 'string!', chat: 'string', group: 'boolean', channel: 'string' },
    plan(hub, p, params) {
      const topic = needTopic(hub.store, p, params.topic); ensure(!topic.archived, '话题已归档', 409)
      const group = params.group === true; const actor = required(params.actor, '成员编号', 256); const bot = required(params.bot, '机器人编号', 256)
      const chat = group ? required(params.chat, '群编号', 256) : params.chat ? required(params.chat, '会话编号', 256) : actor
      const channel = params.channel ? checkEnum(params.channel, ['wecom', 'weixin'], 'IM 渠道') : undefined
      const prior = hub.store.listImBindings<Binding>(topic.id).find((b) => b.bot === bot && b.chat === chat && b.actor === actor && b.group === group) ?? null
      return { conflictSlice: { topic: topic.id, bot, chat, actor, group, prior }, before: prior, after: { topic: topic.id, project: p.id, bot, chat, actor, group, channel } }
    },
    apply(hub, _p, _params, plan) { const id = (plan.before as Binding | null)?.id ?? uid(); hub.store.putImBinding<Binding>({ id, ...(plan.after as Omit<Binding, 'id'>) }); hub.changed(); return id },
    revert(hub, _p, _params, before, id) { if (before) hub.store.putImBinding(before); else if (id) hub.store.removeImBinding(String(id)); hub.changed() },
  },
  'im.binding.remove': {
    domain: 'im', title: '移除 IM 话题绑定', fields: { id: 'string!' },
    plan(hub, p, params) { const b = hub.store.needImBinding<Binding>(required(params.id, '绑定编号')); ensure(b.project === p.id, '绑定不属于当前项目', 403); return { conflictSlice: { b }, before: b, after: null } },
    apply: (hub, _p, params) => { hub.store.removeImBinding(params.id); hub.changed() },
    revert: (hub, _p, _params, before) => { hub.store.putImBinding(before); hub.changed() },
  },
  'inbound.create': {
    domain: 'im', title: '创建入站触发源（不含密钥）', fields: { topic: 'string!', name: 'string!', kind: 'string!', mode: 'string', binding: 'string', repo: 'string', instruction: 'string', reply: 'boolean' },
    plan(hub, p, params) {
      const topic = needTopic(hub.store, p, params.topic); ensure(!topic.archived, '话题已归档', 409)
      const kind = checkEnum(params.kind, ['tycho-v1', 'standard-webhooks', 'github'], '入站类型')
      const mode = params.mode ? checkEnum(params.mode, ['notify', 'record', 'session'], '处理方式') : params.binding ? 'notify' : 'record'
      const name = required(params.name, '来源名称', 120).trim(); const repo = kind === 'github' ? required(params.repo, 'GitHub 仓库', 512).toLowerCase() : undefined
      if (repo) ensure(/^[\w.-]+\/[\w.-]+$/.test(repo), '请填写组织名/仓库名')
      const instruction = mode === 'session' ? required(params.instruction, '处理要求', 4000) : undefined
      if (params.binding) ensure(hub.store.needImBinding<Binding>(params.binding).project === p.id, '绑定不属于当前项目', 403)
      const dup = hub.store.listImSources<ImSource>().some((s) => s.project === p.id && s.name === name)
      return { conflictSlice: { project: p.id, topic: topic.id, name, dup }, before: null, after: { project: p.id, topic: topic.id, name, kind, mode, binding: params.binding, repo, instruction, reply: params.reply === true } }
    },
    apply(hub, p, _params, plan) { const id = uid(); hub.store.putImSource<ImSource>({ id, ...(plan.after as Omit<ImSource, 'id' | 'file'>), file: '' }); hub.store.putMeta('im-source-meta', id, { enabled: true, needsSecret: true }, p.id); hub.changed(); return id },
    revert: (hub, _p, _params, _b, id) => { if (id) { hub.store.removeImSource(String(id)); hub.store.removeMeta('im-source-meta', String(id)); hub.changed() } },
  },
  'inbound.update': {
    domain: 'im', title: '更新入站触发源配置', fields: { id: 'string!', name: 'string', mode: 'string', binding: 'string', repo: 'string', instruction: 'string', reply: 'boolean' },
    plan(hub, p, params) {
      const src = hub.store.needImSource<ImSource>(required(params.id, '来源编号')); ensure(src.project === p.id, '来源不属于当前项目', 403); ensure(Object.keys(params).length > 1, '缺少更新字段')
      const mode = params.mode ? checkEnum(params.mode, ['notify', 'record', 'session'], '处理方式') : src.mode
      const repo = params.repo !== undefined ? required(params.repo, 'GitHub 仓库', 512).toLowerCase() : src.repo
      if (src.kind === 'github' && repo) ensure(/^[\w.-]+\/[\w.-]+$/.test(repo), '请填写组织名/仓库名')
      const instruction = mode === 'session' ? required(params.instruction ?? src.instruction, '处理要求', 4000) : params.instruction ?? src.instruction
      const { file: _f, ...safeBefore } = src
      const safeAfter = { ...safeBefore, name: params.name ? required(params.name, '来源名称', 120).trim() : src.name, mode, binding: params.binding ?? src.binding, repo, instruction, reply: params.reply ?? src.reply }
      return { conflictSlice: { source: safeBefore }, before: safeBefore, after: safeAfter, revertState: src }
    },
    apply: (hub, _p, _params, plan) => { hub.store.putImSource<ImSource>({ ...(plan.after as Omit<ImSource, 'file'>), file: (plan.revertState as ImSource).file }); hub.changed() },
    revert: (hub, _p, _params, before) => { hub.store.putImSource(before); hub.changed() },
  },
  'inbound.toggle': metaAct('im', '启停入站触发源', { id: 'string!', enabled: 'boolean!' }, 'im-source-meta', (p, params) => ({ key: params.id, scope: p.id }), (hub, p, params, cur) => { ensure(hub.store.needImSource<ImSource>(required(params.id, '来源编号')).project === p.id, '来源不属于当前项目', 403); return { ...(cur ?? {}), enabled: params.enabled } }),
  'im.dnd.set': metaAct('im', '设置消息免打扰时段', { enabled: 'boolean!', start: 'string', end: 'string', tz: 'string' }, 'im-dnd', (p) => ({ key: p.id, scope: p.id }), (_h, _p, params, cur) => ({
    ...(cur ?? {}),
    enabled: params.enabled,
    start: params.start !== undefined ? checkClock(params.start, '开始时间') : (cur?.start ?? '22:00'),
    end: params.end !== undefined ? checkClock(params.end, '结束时间') : (cur?.end ?? '08:00'),
    ...(params.tz !== undefined ? { tz: checkTz(params.tz) } : cur?.tz ? { tz: cur.tz } : {}),
  })),
  'im.notify.set': {
    domain: 'im', title: '设置项目消息通知偏好', fields: { enabled: 'boolean', on_complete: 'boolean', on_error: 'boolean', on_request: 'boolean', channel: 'string' },
    plan(hub, _p, params) {
      const ch = params.channel !== undefined ? checkEnum(params.channel, ['wecom', 'weixin', 'all'], '通知渠道') : 'all'
      const channels: Array<'wecom' | 'weixin'> = ch === 'all' ? ['wecom', 'weixin'] : [ch]
      const before: Record<string, unknown> = {}, after: Record<string, unknown> = {}, revertState: Record<string, unknown> = {}
      for (const c of channels) {
        const raw = hub.store.getMeta<Record<string, unknown>>('im-toggles', c) ?? null
        revertState[c] = raw
        const cur = { chat: true, notify: true, approveLogin: false, ...(raw ?? {}) }
        before[c] = cur
        after[c] = {
          ...cur,
          ...(params.enabled !== undefined ? { notify: params.enabled } : {}),
          ...(params.on_complete !== undefined ? { on_complete: params.on_complete } : {}),
          ...(params.on_error !== undefined ? { on_error: params.on_error } : {}),
          ...(params.on_request !== undefined ? { on_request: params.on_request } : {}),
        }
      }
      return { conflictSlice: { channels, before }, before, after, revertState }
    },
    apply(hub, _p, _params, plan) {
      for (const [c, val] of Object.entries(plan.after as Record<string, unknown>)) hub.store.putMeta('im-toggles', c, val, c)
      hub.changed()
    },
    revert(hub, _p, _params, before) {
      for (const [c, val] of Object.entries(before as Record<string, unknown>)) putOrRemoveMeta(hub, 'im-toggles', c, val, c)
    },
  },

  // 9. machine.* (3)
  'machine.note.set': metaAct('machine', '更新机器备注', { id: 'string!', note: 'string!' }, 'machine-meta', (_p, params) => ({ key: params.id }), (hub, _p, params, cur) => { hub.store.needMachine(required(params.id, '机器编号')); return { ...(cur ?? {}), note: required(params.note, '备注', 2000) } }),
  'machine.folders.set': {
    domain: 'machine', title: '设置机器登记目录列表', fields: { id: 'string!', folders: 'string[]!' },
    plan(hub, _p, params) { const m = hub.store.needMachine(required(params.id, '机器编号')); return { conflictSlice: { id: m.id, folders: m.folders }, before: { folders: m.folders }, after: { folders: checkList(params.folders, '目录') } } },
    apply: (hub, _p, params, plan) => { hub.store.putMachine({ ...hub.store.needMachine(params.id), folders: (plan.after as any).folders }); hub.changed() },
    revert: (hub, _p, params, before) => { hub.store.putMachine({ ...hub.store.needMachine(params.id), folders: before.folders }); hub.changed() },
  },
  'machine.paired_policy.set': metaAct('machine', '设置机器配对授权策略', { id: 'string!', policy: 'string!' }, 'paired-node-user', (_p, params) => ({ key: params.id }), (hub, _p, params, cur) => {
    const m = hub.store.needMachine(required(params.id, '机器编号'))
    const modeMap: Record<string, 'default_paired' | 'restricted' | 'none'> = {
      default_paired: 'default_paired', restricted: 'restricted', none: 'none', allow: 'default_paired', ask: 'restricted', deny: 'none',
    }
    const mode = modeMap[checkEnum(params.policy, Object.keys(modeMap), '配对策略')]!
    return {
      ...(cur ?? { nodeId: m.id, user: m.user ?? '', platform: (m.platform ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '', verifiedAt: Date.now() }),
      accessMode: mode,
    }
  }),

  // 10. settings.* (3)
  'settings.locale.set': metaAct('settings', '设置控制台语言', { locale: 'string!' }, 'settings', () => ({ key: 'locale' }), (_h, _p, params) => {
    const locale = required(params.locale, '语言代码', 32).trim(); ensure(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale), '语言代码格式无效', 400, 'INVALID_LOCALE'); return locale
  }),
  'settings.backup.set': metaAct('settings', '设置自动备份计划', { enabled: 'boolean!', cron: 'string', tz: 'string', retention_days: 'number' }, 'settings', () => ({ key: 'backup' }), (_h, _p, params) => {
    const tz = params.tz ? checkTz(params.tz) : 'UTC'; if (params.cron) checkCron(params.cron, tz)
    if (params.retention_days !== undefined) ensure(Number.isInteger(params.retention_days) && params.retention_days >= 1 && params.retention_days <= 3650, '保留天数无效')
    return { enabled: params.enabled, cron: params.cron?.trim(), tz, retention_days: params.retention_days }
  }),
  'settings.maintenance.note': metaAct('settings', '设置维护说明', { note: 'string!' }, 'settings', () => ({ key: 'maintenance_note' }), (_h, _p, params) => required(params.note, '维护说明', 2000)),
}

const COMPAT_ACTIONS: Record<string, ActionDef> = {
  'project.meta.update': projectAct('project', '修改项目资料', { name: 'string', icon: 'string', group: 'string', note: 'string' }, (_h, p) => p, (_h, p, params) => {
    const before: Record<string, unknown> = {}; const after: Record<string, unknown> = {}; const revert: Record<string, unknown> = {}; const patch: Partial<Project> = {}
    for (const k of Object.keys(params) as Array<'name' | 'icon' | 'group' | 'note'>) { before[k] = p[k] ?? null; revert[k] = p[k] ?? null; after[k] = patch[k] = required(params[k], k, k === 'note' ? 50_000 : 2048).trim() }
    return { before, after, patch, revert }
  }),
  'project.pause.set': projectAct('project', '暂停或恢复项目对话和定时', { paused: 'boolean!' }, (_h, p) => p, (_h, p, params) => ({ before: { chat: p.chat !== false }, after: { chat: !params.paused }, patch: { chat: !params.paused }, revert: { chat: p.chat ?? null } })),
  'trigger.set_enabled': ruleAct('启停定时', { id: 'string!', enabled: 'boolean!' }, (hub, _p, r, params) => { ensure(!params.enabled || (r.next && !r.error), '请先调整时间和执行位置'); return { before: { enabled: r.enabled }, after: { enabled: params.enabled }, apply: () => { hub.store.putRule({ ...r, enabled: params.enabled }); hub.changed() } } }),
}

const ACTION_ALIASES: Record<string, string> = {
  'trigger.create': 'schedule.create', 'trigger.update': 'schedule.update', 'trigger.enable': 'schedule.enable', 'trigger.disable': 'schedule.disable', 'trigger.delete': 'schedule.delete', 'trigger.missed.set': 'schedule.missed.set',
  'account.preferred.set': 'identity.preferred.set', 'account.gateway.configure': 'identity.gateway.configure', 'account.login.refuse': 'identity.login.refuse', 'account.login.allow': 'identity.login.allow',
  'im.inbound.create': 'inbound.create', 'im.inbound.update': 'inbound.update', 'im.inbound.toggle': 'inbound.toggle',
}

function resolveAction(actionId: string): { id: string; def: ActionDef } | undefined {
  const id = ACTION_ALIASES[actionId] ?? actionId
  const def = CORE_ACTIONS[id] ?? COMPAT_ACTIONS[id]
  return def ? { id, def } : undefined
}

function buildSchema(def: ActionDef) {
  const properties: Record<string, unknown> = {}; const req: string[] = []
  for (const [k, raw] of Object.entries(def.fields)) {
    const isReq = raw.endsWith('!'); const kind = (isReq ? raw.slice(0, -1) : raw) as BaseField
    if (isReq) req.push(k)
    properties[k] = kind === 'string[]' ? { type: 'array', items: { type: 'string' } } : kind === 'record' ? { type: 'object', additionalProperties: { type: 'string' } } : { type: kind }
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
  for (const [k, spec] of Object.entries(def.fields)) if (spec.endsWith('!')) ensure(Object.hasOwn(params, k), `缺少必要参数：${k}`)
  return params
}

// --- MCP Tools & HTTP Route ---

const str = { type: 'string' }
const mechanism = (name: string, description: string, properties: Record<string, unknown>, req: string[] = []) => ({
  name, description, inputSchema: { type: 'object', properties, required: req, additionalProperties: false },
})

export const tools = [
  mechanism('list_config_actions', '获取当前项目支持的配置操作、安全操作卡和字段定义。', { action_id: str, domain: str, delivery: str }),
  mechanism('list_config_proposals', '查看本项目已提出的变更、结构化差异及其处理结果。', { state: str }),
  mechanism('propose_config_change', '提交项目配置变更供用户确认。禁止传入密钥。', { action_id: str, params: { type: 'object' }, reason: str, idempotency_key: str }, ['action_id', 'params', 'reason']),
  mechanism('request_action_card', '请求创建安全操作卡，提示用户在控制台亲自处理敏感操作。不会执行操作或读取密钥。', { kind: str, action_id: str, reason: str, params: { type: 'object' }, idempotency_key: str, ttl_ms: { type: 'number' } }, ['reason']),
  mechanism('list_action_cards', '查看本项目的安全操作卡及当前状态。', { status: str, kind: str }),
]

function toView(store: Store, { base, origin: _origin, ...proposal }: Proposal) {
  const resolved = resolveAction(proposal.action)
  const meta = store.getMeta<ProposalMeta>(META_NS, proposal.id)
  return {
    ...proposal, domain: meta?.domain ?? resolved?.def.domain ?? 'unknown', title: resolved?.def.title ?? proposal.action,
    conflictHash: meta?.conflictHash ?? base, before: meta?.before, after: meta?.after, diff: meta?.diff ?? [],
    reversible: meta?.reversible ?? true, appliedAt: meta?.appliedAt, revertedAt: meta?.revertedAt,
  }
}

export function tool(hub: Hub, project: Project, actor: string, origin: string, name: string, args: any) {
  const { store } = hub
  const list = () => store.listProposals<Proposal>(project.id).reverse()
  if (name === 'list_action_cards') return listActionCards(store, { project: project.id, status: args?.status, kind: args?.kind })
  if (name === 'list_config_proposals') return list().filter((p) => !args?.state || p.state === args.state).slice(0, 100).map((p) => toView(store, p))
  if (name === 'list_config_actions') {
    let all: Array<Record<string, unknown>> = [
      ...Object.entries(CORE_ACTIONS).map(([action_id, def]) => ({ action_id, domain: def.domain, title: def.title, delivery: 'proposal', reversible: true, input_schema: buildSchema(def) })),
      ...Object.values(ACTION_CARD_SPECS).map((s) => ({ action_id: s.kind, kind: s.kind, domain: 'security', title: s.title, page: s.page, scope: s.scope, delivery: 'action_card', reversible: false, input_schema: { type: 'object', properties: {}, required: [], additionalProperties: true } })),
    ]
    if (args?.action_id) {
      const direct = all.filter((item) => item.action_id === args.action_id)
      const resolved = direct.length ? null : resolveAction(args.action_id)
      all = direct.length ? direct : resolved ? [{ action_id: args.action_id, domain: resolved.def.domain, title: resolved.def.title, delivery: 'proposal', reversible: true, input_schema: buildSchema(resolved.def) }] : []
    }
    if (args?.domain) all = all.filter((item) => item.domain === args.domain)
    if (args?.delivery) all = all.filter((item) => item.delivery === args.delivery)
    return all
  }
  if (name === 'request_action_card') {
    return createActionCard(hub, { kind: args.kind ?? args.action_id, reason: args.reason, project: project.id, actor, origin, params: args.params, idempotency_key: args.idempotency_key, ttl_ms: args.ttl_ms })
  }

  ensure(name === 'propose_config_change', '未知操作')
  const action = required(args.action_id, '操作编号')
  if (Object.hasOwn(ACTION_CARD_SPECS, action)) throw new Fault('该操作属于安全操作卡，请使用 request_action_card 提交', 400, 'USE_ACTION_CARD')
  const resolved = resolveAction(action); ensure(resolved, '未知操作')
  const params = validateParams(resolved.def, args.params)
  const reason = required(args.reason, '原因', 1500); assertNoSecrets(reason)
  const key = args.idempotency_key ? required(args.idempotency_key, '请求编号', 128) : undefined

  return store.write(() => {
    const liveProject = store.needProject(project.id)
    const plan = resolved.def.plan(hub, liveProject, params, actor)
    const conflictHash = canonicalDigest(plan.conflictSlice); const diff = computeDiff(plan.before, plan.after); const existingList = list()
    if (key) {
      const byKey = existingList.find((x) => x.actor === actor && x.key === key)
      if (byKey) {
        ensure(byKey.action === action && byKey.reason === reason && canonicalJson(byKey.params) === canonicalJson(params), '请求编号已使用', 409, 'IDEMPOTENCY_CONFLICT')
        return toView(store, byKey)
      }
    }
    const paramsCanon = canonicalJson(params)
    const dupPending = existingList.find((x) => x.state === 'pending' && (resolveAction(x.action)?.id ?? x.action) === resolved.id && canonicalJson(x.params) === paramsCanon && x.base === conflictHash)
    if (dupPending) return toView(store, dupPending)

    const row: Proposal = { id: uid(), project: liveProject.id, actor, origin, at: Date.now(), state: 'pending', action, reason, key, params, base: conflictHash }
    store.putProposal(row)
    store.putMeta(META_NS, row.id, { domain: resolved.def.domain, conflictHash, before: plan.before, after: plan.after, diff, reversible: true } satisfies ProposalMeta, liveProject.id)
    hub.changed(); return toView(store, row)
  })
}

function revertProposal(hub: Hub, id: string) {
  const { store } = hub
  return store.write(() => {
    const proposal = store.needProposal<Proposal>(required(id, '提议编号'))
    ensure(proposal.state === 'applied', '仅已应用的提议可回滚', 409, 'PROPOSAL_NOT_APPLIED')
    const meta = store.getMeta<ProposalMeta>(META_NS, proposal.id); ensure(meta?.reversible, '该提议不支持回滚', 409, 'NOT_REVERSIBLE')
    const resolved = resolveAction(proposal.action); ensure(resolved, '未知操作')
    resolved.def.revert(hub, store.needProject(proposal.project), proposal.params, meta.appliedBefore, meta.createdRef)
    proposal.state = 'reverted'; store.putProposal(proposal)
    store.putMeta(META_NS, proposal.id, { ...meta, revertedAt: Date.now(), revertedBy: 'owner' }, proposal.project)
    hub.changed(); return toView(store, proposal)
  })
}

export const route: Route = async (req) => {
  const cardReply = actionCardRoute(req)
  if (cardReply !== undefined) return cardReply
  const { hub, store, method, url, body } = req
  if (url.pathname === '/api/proposal/revert' && method === 'POST') return revertProposal(hub, body.id)
  if (url.pathname !== '/api/proposals') return
  if (method === 'GET') {
    const q = url.searchParams; const state = q.get('state') || undefined; const projectId = q.get('project') || undefined
    const rows = q.get('all') === '1' || state || projectId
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
    const resolved = resolveAction(proposal.action); ensure(resolved, '未知操作')
    const currentPlan = resolved.def.plan(hub, project, proposal.params, proposal.actor)
    const currentHash = canonicalDigest(currentPlan.conflictSlice)
    ensure(currentHash === proposal.base, '配置已经变化，请重新提议', 409, 'CONFLICT')
    return { proposal, project, resolved, currentPlan, currentHash }
  }

  if (body.decision === 'reject') {
    return store.write(() => {
      const proposal = store.needProposal<Proposal>(required(body.id, '提议编号'))
      ensure(proposal.state === 'pending', '该请求已处理', 409, 'PROPOSAL_NOT_PENDING')
      proposal.state = 'declined'; store.putProposal(proposal); hub.changed(); return toView(store, proposal)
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
        domain: resolved.def.domain, conflictHash: currentHash, before: currentPlan.before, after: currentPlan.after,
        diff: computeDiff(currentPlan.before, currentPlan.after), reversible: true, appliedAt: Date.now(),
        appliedBefore: currentPlan.revertState !== undefined ? currentPlan.revertState : currentPlan.before, createdRef,
        revertedAt: prevMeta?.revertedAt, revertedBy: prevMeta?.revertedBy,
      }
      proposal.state = 'applied'; store.putProposal(proposal)
      store.putMeta(META_NS, proposal.id, nextMeta, proposal.project)
      hub.changed(); return toView(store, proposal)
    })
  } catch (err) {
    if (prepared !== undefined) pre.resolved.def.cleanupPrepared?.(hub, prepared)
    throw err
  }
}
