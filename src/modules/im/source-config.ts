import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Fault, ensure, required, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Store } from '../../store/store.ts'
import {
  available,
  destination,
  projectAvailable,
  safeReadSecret,
  type Binding,
} from './core.ts'

export type SourceMode = 'notify' | 'record' | 'session' | 'external'
export type SourceKind = 'tycho-v1' | 'standard-webhooks' | 'github'
export type TopicMode = 'fixed' | 'new'
export type AuthMode = 'hmac' | 'bearer'

export type Source = {
  id: string
  name: string
  kind: SourceKind
  project: string
  topic: string
  mode: SourceMode
  binding?: string
  file: string
  repo?: string
  instruction?: string
  reply?: boolean
}

export type LeadRoute = { project: string; topic?: string; binding?: string }

export type SourceMeta = {
  retiring?: { file: string; retiresAt: number }
  topicMode?: TopicMode
  authMode?: AuthMode
  enabled?: boolean
  needsSecret?: boolean
  legacyEnabled?: boolean
  projects?: string[]
  leadRoutes?: Record<string, LeadRoute>
  broadcastGroups?: boolean
  broadcastGroupIds?: string[]
  pushFinal?: boolean
  queue?: string
  session?: string
  [key: string]: unknown
}

export type Fire = {
  id: string
  code?: string
  source: string
  project: string
  topic: string
  event: string
  digest: string
  at: number
  run?: string
}

export type InboundDeliveryLog = {
  fireId: string
  sourceId: string
  status: string
  httpStatus: number
  projectId?: string
  topicId?: string
  eventId?: string
  preview?: string
  error?: string
  at: number
}

export type ExternalDelivery = {
  id: string
  source: string
  project: string
  topic?: string
  queue?: string
  session?: string
  event: string
  text: string
  payload: unknown
  instruction?: string
  reply?: boolean
  state: 'queued' | 'claimed' | 'completed' | 'failed'
  answer?: string
  at: number
  updatedAt: number
}

export const DEFAULT_GRACE_MS = 24 * 60 * 60_000
export const MAX_GRACE_MS = 30 * 24 * 60 * 60_000

export function saveKey(dataDir: string, secret: string): string {
  const dir = join(dataDir, 'im-secrets')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const file = join(dir, uid())
  writeFileSync(file, secret, { flag: 'wx', mode: 0o600 })
  return file
}

export const makeSecret = (kind: SourceKind) =>
  kind === 'standard-webhooks' ? `whsec_${randomBytes(32).toString('base64')}` : randomBytes(32).toString('base64url')

export function normalizeLeadRoutes(raw: unknown): Record<string, LeadRoute> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, LeadRoute> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (!key) continue
    if (typeof v === 'string') {
      if (v.trim()) out[key] = { project: v.trim() }
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>
      const project = typeof o.project === 'string' ? o.project.trim() : ''
      if (project) {
        out[key] = {
          project,
          ...(typeof o.topic === 'string' && o.topic.trim() ? { topic: o.topic.trim() } : {}),
          ...(typeof o.binding === 'string' && o.binding.trim() ? { binding: o.binding.trim() } : {}),
        }
      }
    }
  }
  return Object.keys(out).length ? out : undefined
}

export const normalizeGroupIds = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined
  const ids = [...new Set(raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))]
  return ids.length ? ids : undefined
}

export function allowedGroupBindingProjects(store: Store, projectIds: Iterable<string>): Set<string> {
  const set = new Set<string>()
  for (const pid of projectIds) {
    if (!pid) continue
    set.add(pid)
    const parent = store.getProject(pid)?.parent
    if (parent) set.add(parent)
  }
  return set
}

export function getSourceMeta(store: Store, id: string): SourceMeta | undefined {
  const raw = store.getMeta<Record<string, unknown>>('im-source-meta', id)
  if (!raw || typeof raw !== 'object') return undefined
  const leadRoutes = normalizeLeadRoutes(raw.leadRoutes)
  const broadcastGroupIds = normalizeGroupIds(raw.broadcastGroupIds)
  return {
    ...(raw as SourceMeta),
    ...(leadRoutes ? { leadRoutes } : raw.leadRoutes !== undefined ? { leadRoutes: undefined } : {}),
    ...(broadcastGroupIds
      ? { broadcastGroupIds }
      : raw.broadcastGroupIds !== undefined
        ? { broadcastGroupIds: undefined }
        : {}),
  }
}

export function projectSource(store: Store, source: Source) {
  const { file, ...rest } = source
  const meta = getSourceMeta(store, rest.id)
  const needsSecret = Boolean(meta?.needsSecret || !file || !safeReadSecret(file))
  return {
    ...rest,
    topicMode: (meta?.topicMode === 'new' ? 'new' : 'fixed') as TopicMode,
    authMode: (meta?.authMode === 'bearer' ? 'bearer' : 'hmac') as AuthMode,
    enabled: meta?.enabled !== false,
    needsSecret,
    path: `/inbound/${rest.id}`,
    ...(meta?.retiring ? { retiresAt: meta.retiring.retiresAt } : {}),
    ...(meta?.projects ? { projects: meta.projects } : {}),
    ...(meta?.leadRoutes ? { leadRoutes: meta.leadRoutes } : {}),
    ...(meta?.broadcastGroups ? { broadcastGroups: true } : {}),
    ...(meta?.broadcastGroupIds ? { broadcastGroupIds: meta.broadcastGroupIds } : {}),
    pushFinal: meta?.pushFinal === true,
    ...(meta?.queue ? { queue: meta.queue } : {}),
    ...(meta?.session ? { session: meta.session } : {}),
  }
}

function parseProjects(hub: Hub, primary: string, raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  ensure(Array.isArray(raw) && raw.length <= 50, '项目列表无效')
  const list = [...new Set([primary, ...raw.map((id) => required(id, '项目编号'))])]
  for (const id of list) ensure(projectAvailable(hub, id), '目标项目已失效', 409)
  return list
}

function parseLeadRoutes(hub: Hub, raw: unknown): Record<string, LeadRoute> | undefined {
  if (raw === undefined) return undefined
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), '子项目路由配置无效')
  const out: Record<string, LeadRoute> = {}
  const entries = Object.entries(raw as Record<string, unknown>)
  ensure(entries.length <= 100, '子项目路由数量超出限制')
  for (const [key, val] of entries) {
    const routeKey = required(key, '路由键', 120).trim()
    if (typeof val === 'string') {
      const proj = required(val, '路由目标项目')
      ensure(projectAvailable(hub, proj), '路由目标项目已失效', 409)
      out[routeKey] = { project: proj }
    } else {
      ensure(val && typeof val === 'object' && !Array.isArray(val), '路由目标格式无效')
      const obj = val as Record<string, unknown>
      const proj = required(obj.project, '路由目标项目')
      ensure(projectAvailable(hub, proj), '路由目标项目已失效', 409)
      const topic = obj.topic ? required(obj.topic, '路由目标话题') : undefined
      const binding = obj.binding ? required(obj.binding, '路由目标绑定') : undefined
      if (topic) ensure(available(hub, { project: proj, topic }), '路由目标话题已失效', 409)
      out[routeKey] = { project: proj, ...(topic ? { topic } : {}), ...(binding ? { binding } : {}) }
    }
  }
  return Object.keys(out).length ? out : undefined
}

export function allowedProjects(source: Source, meta?: SourceMeta): Set<string> {
  const set = new Set<string>([source.project, ...(meta?.projects ?? [])])
  for (const r of Object.values(meta?.leadRoutes ?? {})) set.add(r.project)
  return set
}

export function buildSourceConfig(
  hub: Hub,
  store: Store,
  body: Record<string, any>,
  existing?: { source: Source; meta?: SourceMeta },
): { source: Omit<Source, 'id' | 'file'>; meta: SourceMeta } {
  const prev = existing?.source
  const prevMeta = existing?.meta
  if (prev && body.kind !== undefined && body.kind !== prev.kind) {
    throw new Fault('暂不支持修改签名协议，请保留原协议或新建事件来源')
  }
  const kind: SourceKind = prev ? prev.kind : (body.kind ?? 'tycho-v1')
  ensure(['tycho-v1', 'standard-webhooks', 'github'].includes(kind), '不支持此来源')

  if (body.broadcastGroupIds !== undefined) {
    ensure(body.broadcastGroupIds === null || Array.isArray(body.broadcastGroupIds), '广播群列表无效')
  }
  const broadcastGroupIds =
    body.broadcastGroupIds !== undefined
      ? body.broadcastGroupIds === null
        ? undefined
        : normalizeGroupIds(body.broadcastGroupIds)
      : prevMeta?.broadcastGroupIds
  const broadcastGroups = body.broadcastGroups !== undefined ? Boolean(body.broadcastGroups) : prevMeta?.broadcastGroups

  const mode: SourceMode =
    body.mode ?? prev?.mode ?? (body.binding || broadcastGroupIds?.length || broadcastGroups ? 'notify' : 'record')
  ensure(['notify', 'record', 'session', 'external'].includes(mode), '不支持的处理方式')

  const authMode: AuthMode = body.authMode !== undefined ? body.authMode : (prevMeta?.authMode ?? 'hmac')
  ensure(authMode === 'hmac' || authMode === 'bearer', '不支持的鉴权方式')

  const topicMode: TopicMode = body.topicMode !== undefined ? body.topicMode : (prevMeta?.topicMode ?? 'fixed')
  ensure(topicMode === 'fixed' || topicMode === 'new', '不支持的话题模式')

  const rawBinding =
    mode === 'notify'
      ? body.binding !== undefined
        ? body.binding === null || body.binding === ''
          ? undefined
          : required(body.binding)
        : prev?.binding
      : undefined
  const binding =
    mode === 'notify' && (rawBinding || (!broadcastGroupIds?.length && broadcastGroups !== true))
      ? store.needImBinding<Binding>(required(rawBinding, '消息目标'))
      : undefined
  if (binding) destination(hub, binding.topic, binding.project, binding.id)

  const project = required(
    body.project !== undefined
      ? body.project
      : (binding?.project ?? prev?.project ?? (Array.isArray(body.projects) ? body.projects[0] : undefined)),
    '项目编号',
  )
  ensure(projectAvailable(hub, project), '目标项目已失效', 409)
  const parentId = store.getProject(project)?.parent
  if (binding) {
    ensure(
      binding.project === project || Boolean(binding.group && parentId && binding.project === parentId),
      '消息目标不属于目标项目',
      409,
    )
  }

  let topic = ''
  if (topicMode === 'new') {
    topic = ''
  } else if (mode === 'external') {
    topic =
      body.topic !== undefined
        ? body.topic
          ? required(body.topic)
          : ''
        : prev && project === prev.project
          ? prev.topic
          : ''
    if (topic) ensure(available(hub, { project, topic }), '目标项目或话题已失效', 409)
  } else if (mode === 'notify') {
    const rawTopic =
      body.topic !== undefined
        ? body.topic === null || body.topic === ''
          ? ''
          : required(body.topic)
        : (binding && binding.project === project ? binding.topic : undefined) ??
          (prev && project === prev.project ? prev.topic : '')
    topic = rawTopic || ''
    if (topic) ensure(available(hub, { project, topic }), '目标项目或话题已失效', 409)
  } else {
    const rawTopic =
      body.topic !== undefined
        ? body.topic
        : (binding?.topic ?? (prev && project === prev.project ? prev.topic : undefined))
    topic = required(rawTopic, '目标话题')
    ensure(available(hub, { project, topic }), '目标项目或话题已失效', 409)
  }

  const name = body.name !== undefined ? required(body.name, '来源名称', 120) : required(prev?.name, '来源名称', 120)
  const repo =
    kind === 'github'
      ? required(body.repo !== undefined ? body.repo : prev?.repo, 'GitHub 仓库', 512).toLowerCase()
      : undefined
  if (repo) ensure(/^[\w.-]+\/[\w.-]+$/.test(repo), '请填写组织名/仓库名')

  const rawInstruction =
    body.instruction !== undefined ? (body.instruction === null ? '' : body.instruction) : (prev?.instruction ?? '')
  const instruction =
    mode === 'session'
      ? required(rawInstruction, '处理要求', 4000)
      : typeof rawInstruction === 'string' && rawInstruction.trim()
        ? required(rawInstruction, '处理要求', 4000)
        : undefined
  const rawReply = body.reply !== undefined ? body.reply : prev?.reply
  const reply = (mode === 'session' || mode === 'external') && kind === 'tycho-v1' && rawReply === true

  const projects =
    body.projects !== undefined
      ? body.projects === null || (Array.isArray(body.projects) && body.projects.length === 0)
        ? undefined
        : parseProjects(hub, project, body.projects)
      : prevMeta?.projects
        ? [...new Set([project, ...prevMeta.projects])]
        : undefined
  const leadRoutes =
    body.leadRoutes !== undefined
      ? body.leadRoutes === null ||
        (typeof body.leadRoutes === 'object' &&
          !Array.isArray(body.leadRoutes) &&
          Object.keys(body.leadRoutes).length === 0)
        ? undefined
        : parseLeadRoutes(hub, body.leadRoutes)
      : prevMeta?.leadRoutes
  if (broadcastGroupIds) {
    const allowed = allowedGroupBindingProjects(store, [
      project,
      ...(projects ?? []),
      ...Object.values(leadRoutes ?? {}).map((r) => r.project),
    ])
    for (const gid of broadcastGroupIds) {
      const gb = store.needImBinding<Binding>(gid)
      ensure(gb.group && allowed.has(gb.project) && available(hub, gb), '广播群绑定无效', 409)
    }
  }
  const pushFinal =
    mode === 'session'
      ? body.pushFinal !== undefined
        ? body.pushFinal === true
        : prevMeta?.pushFinal === true
      : false
  const queue =
    mode === 'external'
      ? body.queue !== undefined
        ? body.queue
          ? required(body.queue, '队列名称', 160)
          : undefined
        : prevMeta?.queue
      : undefined
  const session =
    mode === 'external'
      ? body.session !== undefined
        ? body.session
          ? required(body.session, '外部会话', 160)
          : undefined
        : prevMeta?.session
      : undefined
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : prevMeta?.enabled

  const meta: SourceMeta = { ...(prevMeta ?? {}) }
  const setOrDel = <K extends keyof SourceMeta>(k: K, v: SourceMeta[K] | undefined) => {
    if (v === undefined) delete meta[k]
    else meta[k] = v
  }
  setOrDel('topicMode', topicMode === 'new' ? 'new' : undefined)
  setOrDel('authMode', authMode === 'bearer' ? 'bearer' : undefined)
  setOrDel('enabled', enabled)
  setOrDel('projects', projects)
  setOrDel('leadRoutes', leadRoutes)
  setOrDel('broadcastGroups', broadcastGroups ? true : undefined)
  setOrDel('broadcastGroupIds', broadcastGroupIds)
  setOrDel('pushFinal', pushFinal ? true : undefined)
  setOrDel('queue', queue)
  setOrDel('session', session)

  return {
    source: { name, kind, binding: binding?.id, project, topic, mode, instruction, reply, repo },
    meta,
  }
}

const PARTIAL_META_KEYS = new Set(['id', 'pushFinal', 'broadcastGroupIds', 'broadcastGroups', 'enabled'])

export function isPartialSourceToggle(body: Record<string, any>): boolean {
  const keys = Object.keys(body).filter((k) => body[k] !== undefined)
  return keys.length > 1 && keys.every((k) => PARTIAL_META_KEYS.has(k))
}

export function patchSourceMeta(
  hub: Hub,
  store: Store,
  source: Source,
  prevMeta: SourceMeta | undefined,
  body: Record<string, any>,
): SourceMeta {
  const meta: SourceMeta = { ...(prevMeta ?? {}) }
  if (body.enabled !== undefined) meta.enabled = Boolean(body.enabled)
  if (body.broadcastGroups !== undefined) {
    if (body.broadcastGroups) meta.broadcastGroups = true
    else delete meta.broadcastGroups
  }
  if (body.broadcastGroupIds !== undefined) {
    ensure(body.broadcastGroupIds === null || Array.isArray(body.broadcastGroupIds), '广播群列表无效')
    const ids = body.broadcastGroupIds === null ? undefined : normalizeGroupIds(body.broadcastGroupIds)
    if (ids) {
      const allowed = allowedGroupBindingProjects(store, [
        source.project,
        ...(prevMeta?.projects ?? []),
        ...Object.values(prevMeta?.leadRoutes ?? {}).map((r) => r.project),
      ])
      for (const gid of ids) {
        const gb = store.needImBinding<Binding>(gid)
        ensure(gb.group && allowed.has(gb.project) && available(hub, gb), '广播群绑定无效', 409)
      }
      meta.broadcastGroupIds = ids
    } else {
      delete meta.broadcastGroupIds
    }
  }
  if (body.pushFinal !== undefined) {
    if (source.mode === 'session' && body.pushFinal === true) meta.pushFinal = true
    else delete meta.pushFinal
  }
  return meta
}
