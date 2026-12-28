import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import type { Entry, ScheduleProjection, Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { canonicalDigest, type Change, type Hub } from '../host/hub.ts'
import type { Route } from '../host/server.ts'
import type { MailRecord, Store } from '../store/store.ts'

export type Note = {
  id: string
  kind: 'request' | 'revision' | 'withdraw' | 'progress' | 'report' | 'handoff'
  text: string
  at: number
  ref?: string
  by: string
}

export type Work = {
  id: string
  name: string
  project: string
  topic?: string
  notes: Note[]
  state: 'open' | 'active' | 'paused' | 'done' | 'cancelled'
  version: number
  at: number
  holder?: string
  claimId?: string
  clientInstance?: string
  scope?: string
  acceptance?: string
  verdict?: string
}

export type RuleKind = 'cron' | 'interval' | 'once'
export type RuleSource = 'owner' | 'ai'

export type Rule = {
  id: string
  project: string
  title: string
  text: string
  mode: 'independent' | 'conversation' | 'work'
  work?: string
  topic?: string
  binding: string
  kind?: RuleKind
  next: number | null
  nextRunAt?: number | null
  cron?: string
  everyMs?: number
  runAt?: number
  expiresAt?: number
  tz: string
  zone?: string
  missed: 'skip' | 'once'
  broadcastGroups?: string[]
  enabled: boolean
  error?: string
  lastError?: string
  errorCount?: number
  source?: RuleSource
}

export type Fire = { id: string; rule: string; project: string; at: number; topic?: string; status: string; result?: string }

export type WorkChange = {
  id?: string
  name?: string
  topic?: string | null
  version?: number
  action: string
  text?: string
  ref?: string
  holder?: string
  claimId?: string
  clientInstance?: string
  scope?: string
  acceptance?: string
  verdict?: string
  requestId?: string
}

export type IncomingHandoff = {
  id: string
  project: string
  topic?: string
  title: string
  summary: string
  scope?: string
  acceptance?: string
  from: string
  state: 'pending' | 'attached' | 'dismissed'
  workId?: string
  dismissReason?: string
  createdAt: number
  updatedAt: number
}

export type MailMessage = MailRecord & { deliveryId: string; seal: string; replyTo?: string; mailOnly?: boolean }

type WorkMeta = Pick<Work, 'claimId' | 'clientInstance' | 'scope' | 'acceptance' | 'verdict'>
type RuleMeta = Pick<Rule, 'kind' | 'everyMs' | 'runAt' | 'expiresAt' | 'broadcastGroups' | 'lastError' | 'errorCount' | 'source'>
type MailMeta = { deliveryId: string; seal: string; replyTo?: string; mailOnly?: boolean; from: string; to: string }
type WorkReqReceipt = { workId: string; digest: string }

const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = 366 * 24 * 60 * 60 * 1_000
export const MAX_PROJECTION_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000
export const MAX_PROJECTIONS_PER_RULE = 48
export const MAX_PROJECTIONS_TOTAL = 480
const FORBIDDEN_SCHEDULE_KEYS = new Set([
  'mode', 'permissions', 'permission', 'approvalPolicy', 'confirmTurbo', 'turboConfirm', 'turbo_confirm', 'confirm',
])
const TRANSIENT_CODES = new Set(['MAINTENANCE_PAUSED', 'NODE_OFFLINE', 'NODE_TIMEOUT', 'SQLITE_BUSY', 'DATABASE_BUSY'])

const resolveStore = (hubOrStore: Hub | Store): Store => ('store' in hubOrStore ? hubOrStore.store : hubOrStore)

function compact<T extends Record<string, unknown>>(obj: T): T {
  for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k]
  return obj
}

function optionalText(value: unknown, name: string, limit = 10_000): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : required(value, name, limit)
}

function hydrateWork(store: Store, raw: Work): Work {
  const meta = store.getMeta<WorkMeta>('work-meta', raw.id)
  return meta ? compact({ ...raw, ...meta }) : raw
}

function saveWorkMeta(store: Store, w: Work): void {
  const meta: WorkMeta = compact({
    claimId: w.claimId, clientInstance: w.clientInstance, scope: w.scope, acceptance: w.acceptance, verdict: w.verdict,
  })
  if (Object.keys(meta).length) store.putMeta('work-meta', w.id, meta, w.project)
  else store.removeMeta('work-meta', w.id)
}

export function getWork(hubOrStore: Hub | Store, id: string): Work | undefined {
  const store = resolveStore(hubOrStore)
  const row = store.getWork<Work>(id)
  return row ? hydrateWork(store, row) : undefined
}

export function listWork(hubOrStore: Hub | Store, projectId?: string): Work[] {
  const store = resolveStore(hubOrStore)
  return store.listWork<Work>(projectId).map((row) => hydrateWork(store, row))
}

function applyWorkFields(work: Work, body: WorkChange): void {
  const scope = optionalText(body.scope, '工作范围')
  const acceptance = optionalText(body.acceptance, '验收标准')
  const verdict = optionalText(body.verdict, '验收结论', 2_000)
  if (scope !== undefined) work.scope = scope
  if (acceptance !== undefined) work.acceptance = acceptance
  if (verdict !== undefined) work.verdict = verdict
}

function verifyWorkFence(work: Work, body: WorkChange, by: string, action: string): void {
  if (action === 'forceRecover') return
  const claimId = optionalText(body.claimId, '接手编号', 160)
  const instance = optionalText(body.clientInstance, '客户端实例', 160)

  if (by === 'owner') {
    if (claimId !== undefined) {
      ensure(work.holder && work.claimId === claimId, '接手租约已变化，请刷新后再试', 409, 'CLAIM_FENCE_MISMATCH')
    }
    return
  }
  if (action === 'claim') {
    if (work.holder) {
      ensure(work.holder === by, '工作已由其他客户端接手', 409, 'CLAIM_FENCE_MISMATCH')
      if (work.clientInstance) ensure(instance === work.clientInstance, '工作已由其他客户端实例接手', 409, 'CLAIM_FENCE_MISMATCH')
      if (claimId && work.claimId) ensure(claimId === work.claimId, '接手租约已变化，请重新接手', 409, 'CLAIM_FENCE_MISMATCH')
    }
    return
  }
  if (work.holder) {
    ensure(work.holder === by, '工作已由其他客户端接手', 409, 'CLAIM_FENCE_MISMATCH')
    if (work.clientInstance) ensure(instance === work.clientInstance, '客户端实例不匹配，禁止覆盖活跃接手', 409, 'CLAIM_FENCE_MISMATCH')
    if (claimId !== undefined) ensure(work.claimId === claimId, '接手租约已失效，请重新接手', 409, 'CLAIM_FENCE_MISMATCH')
    else if (action === 'saveProgress' && work.claimId) throw new Fault('保存进度需要匹配的接手编号', 409, 'CLAIM_FENCE_MISMATCH')
  } else if (claimId !== undefined || action === 'saveProgress') {
    throw new Fault('工作未被接手或租约已释放', 409, 'CLAIM_FENCE_MISMATCH')
  }
}

export function changeWork(hub: Hub, projectId: string, body: WorkChange, by: string): Work {
  const { store } = hub
  return store.write(() => {
    ensure(!store.needProject(projectId).archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    const action = required(body.action, '工作操作')
    const requestId = optionalText(body.requestId, '请求编号', 160)
    const reqKey = requestId ? `${projectId}:${requestId}` : undefined
    const reqDigest = requestId
      ? canonicalDigest([
          action, body.id ?? '', body.name ?? '', body.topic ?? '', body.text ?? '', body.ref ?? '',
          body.claimId ?? '', body.clientInstance ?? '', body.scope ?? '', body.acceptance ?? '', body.verdict ?? '',
        ])
      : undefined

    if (reqKey && reqDigest) {
      const prior = store.getMeta<WorkReqReceipt>('work-req', reqKey)
      if (prior) {
        ensure(prior.digest === reqDigest, '同一请求编号的内容不一致', 409, 'IDEMPOTENCY_CONFLICT')
        const existing = getWork(store, prior.workId)
        ensure(existing, '原工作记录不存在', 404, 'NOT_FOUND')
        return existing
      }
    }

    const now = Date.now()
    const work: Work = body.id
      ? hydrateWork(store, store.needWork<Work>(body.id))
      : { id: uid(), name: required(body.name, '工作名称', 200), project: projectId, version: 0, notes: [], state: 'open', at: now }
    ensure(work.project === projectId, '工作不属于此项目', 403)
    ensure(body.version === undefined || body.version === work.version, '记录有更新，请刷新后再试', 409)
    ensure(Boolean(body.id) !== (action === 'create'), '工作编号错误')
    verifyWorkFence(work, body, by, action)

    const addNote = (kind: Note['kind'], text: string, ref?: string) => {
      work.notes.push({ id: uid(), kind, text, ref, by, at: now })
    }
    const bindTopic = (topicId: string) => {
      const topic = store.needTopic(topicId)
      ensure(topic.project === projectId && !topic.archived, '话题不属于此项目')
      work.topic = topicId
    }

    switch (action) {
      case 'create':
        if (body.topic) bindTopic(required(body.topic, '话题'))
        applyWorkFields(work, body)
        addNote('request', required(body.text || body.name, '原始要求', 50_000))
        break
      case 'bind':
        if (body.topic === null || body.topic === '') {
          work.topic = undefined
        } else {
          bindTopic(required(body.topic, '话题'))
        }
        break
      case 'unbind':
        work.topic = undefined
        break
      case 'claim':
        ensure(work.state === 'open' || work.holder === by, '当前无法接手', 409)
        work.holder = by
        work.state = 'active'
        work.claimId = optionalText(body.claimId, '接手编号', 160) ?? work.claimId ?? uid()
        work.clientInstance = optionalText(body.clientInstance, '客户端实例', 160) ?? work.clientInstance
        applyWorkFields(work, body)
        addNote('handoff', body.text || '已接手')
        break
      case 'release':
        ensure(work.holder, '工作未被接手', 409)
        applyWorkFields(work, body)
        work.holder = work.claimId = work.clientInstance = undefined
        work.state = 'open'
        addNote('handoff', body.text || '已交还')
        break
      case 'forceRecover':
        ensure(by === 'owner', '强制回收仅限控制台本人操作', 403, 'OWNER_ONLY')
        work.holder = work.claimId = work.clientInstance = undefined
        if (work.state === 'active') work.state = 'open'
        addNote('handoff', body.text || '已强制回收接手权')
        break
      case 'pause':
      case 'resume':
      case 'complete':
      case 'cancel': {
        const nextState = ({ pause: 'paused', resume: 'open', complete: 'done', cancel: 'cancelled' } as const)[action]
        const label = ({ pause: '已暂停', resume: '已恢复', complete: '已完成', cancel: '已取消' } as const)[action]
        applyWorkFields(work, body)
        work.state = nextState
        work.holder = work.claimId = work.clientInstance = undefined
        addNote('handoff', body.text || label)
        break
      }
      case 'rename':
        work.name = required(body.name, '工作名称', 200)
        break
      case 'revision':
      case 'withdraw':
        ensure(
          work.notes.some((n) => n.id === body.ref && ['request', 'revision'].includes(n.kind)) &&
            !work.notes.some((n) => n.ref === body.ref),
          '只能更正或撤回仍然有效的要求',
          409,
        )
        addNote(action, action === 'revision' ? required(body.text, '要求', 50_000) : '已撤回', body.ref)
        break
      case 'saveProgress':
      case 'request':
      case 'report':
      case 'progress':
        applyWorkFields(work, body)
        addNote(action === 'saveProgress' ? 'progress' : action, required(body.text, '记录', 50_000))
        break
      default:
        throw new Fault('未知的工作操作')
    }

    work.at = now
    work.version++
    store.putWork(work)
    saveWorkMeta(store, work)
    if (reqKey && reqDigest) store.putMeta<WorkReqReceipt>('work-req', reqKey, { workId: work.id, digest: reqDigest }, projectId)
    hub.changed()
    return work
  })
}

export const claimWork = (hub: Hub, projectId: string, input: Omit<WorkChange, 'action'> & { id: string }, by: string): Work =>
  changeWork(hub, projectId, { ...input, action: 'claim' }, by)
export const saveProgress = (hub: Hub, projectId: string, input: Omit<WorkChange, 'action'> & { id: string; text: string }, by: string): Work =>
  changeWork(hub, projectId, { ...input, action: 'saveProgress' }, by)
export const releaseWork = (hub: Hub, projectId: string, input: Omit<WorkChange, 'action'> & { id: string }, by: string): Work =>
  changeWork(hub, projectId, { ...input, action: 'release' }, by)
export const forceRecover = (hub: Hub, projectId: string, input: Omit<WorkChange, 'action'> & { id: string }, by = 'owner'): Work =>
  changeWork(hub, projectId, { ...input, action: 'forceRecover' }, by)

export function effective(work: Work): Note[] {
  const replaced = new Set(work.notes.map((n) => n.ref))
  return work.notes.filter((n) => ['request', 'revision'].includes(n.kind) && !replaced.has(n.id))
}

// --- Incoming handoff_to_tycho inbox queue ---

export function handoffToTycho(
  hub: Hub,
  projectId: string,
  input: { title?: string; summary?: string; text?: string; topic?: string; scope?: string; acceptance?: string; from?: string },
  by = 'external',
): IncomingHandoff {
  const { store } = hub
  return store.write(() => {
    ensure(!store.needProject(projectId).archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    if (input.topic) {
      const topic = store.needTopic(input.topic)
      ensure(topic.project === projectId && !topic.archived, '话题不属于此项目', 403)
    }
    const summary = required(input.summary ?? input.text, '交接摘要', 50_000)
    const title = required(input.title?.trim() || summary.trim().split('\n')[0]!.slice(0, 80), '交接标题', 200)
    const now = Date.now()
    const item: IncomingHandoff = compact({
      id: uid(),
      project: projectId,
      topic: input.topic || undefined,
      title,
      summary,
      scope: optionalText(input.scope, '工作范围'),
      acceptance: optionalText(input.acceptance, '验收标准'),
      from: optionalText(input.from, '交接来源', 200) ?? by,
      state: 'pending',
      createdAt: now,
      updatedAt: now,
    })
    store.putMeta('handoff-inbox', item.id, item, projectId)
    hub.changed()
    return item
  })
}

export function listIncomingHandoffs(hubOrStore: Hub | Store, projectId?: string, opts: { includeResolved?: boolean } = {}): IncomingHandoff[] {
  const store = resolveStore(hubOrStore)
  const rows = (
    projectId === undefined
      ? store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? ORDER BY rowid DESC').all('handoff-inbox')
      : store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ? ORDER BY rowid DESC').all('handoff-inbox', projectId)
  ) as Array<{ value_json: string }>
  const items = rows.map((row) => JSON.parse(row.value_json) as IncomingHandoff)
  return opts.includeResolved ? items : items.filter((item) => item.state === 'pending')
}

export function attachHandoff(
  hub: Hub,
  handoffId: string,
  target: { workId?: string; name?: string; topic?: string } = {},
  by = 'owner',
): { handoff: IncomingHandoff; work: Work } {
  const { store } = hub
  return store.write(() => {
    const item = store.getMeta<IncomingHandoff>('handoff-inbox', required(handoffId, '交接编号'))
    ensure(item, '交接记录不存在', 404, 'NOT_FOUND')
    ensure(item.state === 'pending', '该交接记录已处理', 409, 'HANDOFF_ALREADY_RESOLVED')

    const work = target.workId
      ? changeWork(hub, item.project, { action: 'request', id: target.workId, text: `[交接 · ${item.title}] ${item.summary}`, scope: item.scope, acceptance: item.acceptance }, by)
      : changeWork(hub, item.project, { action: 'create', name: target.name?.trim() || item.title, text: item.summary, topic: target.topic ?? item.topic, scope: item.scope, acceptance: item.acceptance }, by)

    const updated: IncomingHandoff = { ...item, state: 'attached', workId: work.id, updatedAt: Date.now() }
    store.putMeta('handoff-inbox', updated.id, updated, updated.project)
    hub.changed()
    return { handoff: updated, work }
  })
}

export function dismissHandoff(hub: Hub, handoffId: string, reason?: string): IncomingHandoff {
  const { store } = hub
  return store.write(() => {
    const item = store.getMeta<IncomingHandoff>('handoff-inbox', required(handoffId, '交接编号'))
    ensure(item, '交接记录不存在', 404, 'NOT_FOUND')
    ensure(item.state === 'pending', '该交接记录已处理', 409, 'HANDOFF_ALREADY_RESOLVED')
    const updated: IncomingHandoff = compact({
      ...item, state: 'dismissed', dismissReason: optionalText(reason, '忽略原因', 1_000), updatedAt: Date.now(),
    })
    store.putMeta('handoff-inbox', updated.id, updated, updated.project)
    hub.changed()
    return updated
  })
}

// --- Collaboration mail with deliveryId & cryptographic seal correlation ---

function mailSecret(store: Store): string {
  return store.getMeta<string>('work', 'mail-secret') ?? store.putMeta('work', 'mail-secret', randomBytes(32).toString('hex'))
}

export function computeMailSeal(store: Store, deliveryId: string, fromProject: string, toProject: string): string {
  return createHmac('sha256', mailSecret(store)).update(`${deliveryId}\0${fromProject}\0${toProject}`).digest('hex')
}

function verifySeal(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function persistMail(hub: Hub, from: string, to: string, text: string, opts: { replyTo?: string; mailOnly?: boolean }): MailMessage {
  const { store } = hub
  const id = uid()
  const at = Date.now()
  const seal = computeMailSeal(store, id, from, to)
  const mailOnly = opts.mailOnly ? true : undefined
  store.putMail({ id, from, to, text, at })
  store.putMeta<MailMeta>('mail-meta', id, compact({ deliveryId: id, seal, replyTo: opts.replyTo, mailOnly, from, to }), to)
  hub.changed()
  return compact({ id, deliveryId: id, from, to, text, at, seal, replyTo: opts.replyTo, mailOnly })
}

export function listMail(hubOrStore: Hub | Store, toProjectId?: string): MailMessage[] {
  const store = resolveStore(hubOrStore)
  return store.listMail(toProjectId).map((row) => {
    const meta = store.getMeta<MailMeta>('mail-meta', row.id)
    return compact({
      ...row,
      deliveryId: meta?.deliveryId ?? row.id,
      seal: meta?.seal ?? computeMailSeal(store, row.id, row.from, row.to),
      replyTo: meta?.replyTo,
      mailOnly: meta?.mailOnly,
    })
  })
}

export function sendMail(hub: Hub, fromProjectId: string, toProjectId: string, text: string, opts: { mailOnly?: boolean; replyTo?: string } = {}): MailMessage {
  return hub.store.write(() => {
    const from = hub.store.needProject(required(fromProjectId, '发件项目'))
    const to = hub.store.needProject(required(toProjectId, '收件项目'))
    ensure(!from.archived && !to.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    ensure(from.contacts?.includes(to.id), '没有此联系对象', 403, 'CONTACT_DENIED')
    return persistMail(hub, from.id, to.id, required(text, '内容', 8_192), opts)
  })
}

export function replyMail(hub: Hub, deliveryId: string, body: string, seal: string, opts: { fromProject?: string; mailOnly?: boolean } = {}): MailMessage {
  const { store } = hub
  return store.write(() => {
    const origId = required(deliveryId, '投递编号', 160)
    const text = required(body, '回信内容', 8_192)
    const providedSeal = required(seal, '投递印章', 256)
    const orig = store.stmt('SELECT from_project_id, to_project_id FROM mail_messages WHERE id = ?').get(origId) as
      | { from_project_id: string; to_project_id: string }
      | undefined
    ensure(orig, '原协作投递不存在', 404, 'DELIVERY_NOT_FOUND')

    const origFrom = String(orig.from_project_id)
    const origTo = String(orig.to_project_id)
    const origMeta = store.getMeta<MailMeta>('mail-meta', origId)
    const expectedSeal = origMeta?.seal ?? computeMailSeal(store, origId, origFrom, origTo)
    ensure(verifySeal(expectedSeal, providedSeal), '投递印章无效，无法回信', 403, 'INVALID_MAIL_SEAL')
    if (opts.fromProject) ensure(opts.fromProject === origTo, '只能由原收件项目回复此协作信', 403, 'MAIL_PROJECT_MISMATCH')

    const replier = store.needProject(origTo)
    const sender = store.needProject(origFrom)
    ensure(!replier.archived && !sender.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    const mailOnly = Boolean(opts.mailOnly || origMeta?.mailOnly)
    ensure(
      mailOnly || sender.contacts?.includes(replier.id) || replier.contacts?.includes(sender.id),
      '项目联系授权已撤销',
      403,
      'CONTACT_REVOKED',
    )
    return persistMail(hub, replier.id, sender.id, text, { replyTo: origId, mailOnly })
  })
}

// --- Schedules: cron / interval / once + nextRuns + transient fault tolerance ---

function inferRuleKind(rule: Partial<Rule>): RuleKind {
  if (rule.kind === 'cron' || rule.kind === 'interval' || rule.kind === 'once') return rule.kind
  if (rule.cron?.trim()) return 'cron'
  return rule.everyMs !== undefined ? 'interval' : 'once'
}

function hydrateRule(store: Store, raw: Rule): Rule {
  const meta = store.getMeta<RuleMeta>('rule-meta', raw.id)
  const kind = inferRuleKind({ ...raw, ...meta })
  return compact({
    ...raw,
    kind,
    nextRunAt: raw.next,
    everyMs: meta?.everyMs,
    runAt: meta?.runAt ?? (kind === 'once' ? (raw.next ?? undefined) : undefined),
    expiresAt: meta?.expiresAt,
    broadcastGroups: meta?.broadcastGroups,
    lastError: meta?.lastError ?? raw.error,
    errorCount: meta?.errorCount,
    source: meta?.source,
  })
}

function saveRuleRecord(store: Store, rule: Rule): Rule {
  rule.nextRunAt = rule.next
  store.putRule(rule)
  const meta: RuleMeta = compact({
    kind: rule.kind, everyMs: rule.everyMs, runAt: rule.runAt, expiresAt: rule.expiresAt,
    broadcastGroups: rule.broadcastGroups, lastError: rule.lastError, errorCount: rule.errorCount, source: rule.source,
  })
  store.putMeta('rule-meta', rule.id, meta, rule.project)
  return rule
}

function validateZone(tz: string): string {
  const cleaned = required(tz, '时区', 100).trim()
  try {
    Intl.DateTimeFormat(undefined, { timeZone: cleaned })
  } catch {
    throw new Fault('时区无效，请使用 IANA 时区名称', 400, 'INVALID_TIMEZONE')
  }
  return cleaned
}

function nextCronTime(cron: string, tz: string, after: number): number {
  try {
    return CronExpressionParser.parse(cron, { tz, currentDate: new Date(after) }).next().getTime()
  } catch {
    throw new Fault('无法计算执行时间，请检查时区和 Cron 表达式')
  }
}

function nextIntervalTime(everyMs: number, anchor: number | null | undefined, after: number): number {
  ensure(
    typeof everyMs === 'number' && Number.isSafeInteger(everyMs) && everyMs >= MIN_INTERVAL_MS && everyMs <= MAX_INTERVAL_MS,
    '定时间隔无效，需至少 1 秒',
    400,
    'INVALID_INTERVAL',
  )
  if (typeof anchor === 'number' && Number.isSafeInteger(anchor) && anchor > 0) {
    return anchor > after ? anchor : anchor + (Math.floor((after - anchor) / everyMs) + 1) * everyMs
  }
  return after + everyMs
}

export function nextRuns(rule: Partial<Rule>, count = 3, after = Date.now()): number[] {
  const limit = Math.max(0, Math.min(Math.floor(Number(count) || 0), 50))
  if (limit === 0) return []
  const kind = inferRuleKind(rule)
  const rawExpires = rule.expiresAt as unknown
  const expiresAt = rawExpires !== undefined && rawExpires !== null && rawExpires !== '' ? Number(rawExpires) : undefined
  if (expiresAt !== undefined) ensure(Number.isSafeInteger(expiresAt) && expiresAt > 0, '过期时间无效')

  const runs: number[] = []
  if (kind === 'cron') {
    const tz = validateZone(rule.tz ?? rule.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
    const cron = required(rule.cron?.trim(), 'Cron 表达式', 200)
    let iter: ReturnType<typeof CronExpressionParser.parse>
    try {
      iter = CronExpressionParser.parse(cron, { tz, currentDate: new Date(after) })
    } catch {
      throw new Fault('无法计算执行时间，请检查时区和 Cron 表达式')
    }
    for (let i = 0; i < limit; i++) {
      const ts = iter.next().getTime()
      if (expiresAt !== undefined && ts > expiresAt) break
      runs.push(ts)
    }
    return runs
  }
  if (kind === 'interval') {
    const everyMs = Number(rule.everyMs)
    let cursor = nextIntervalTime(everyMs, rule.next ?? rule.nextRunAt ?? rule.runAt, after)
    for (let i = 0; i < limit; i++) {
      if (expiresAt !== undefined && cursor > expiresAt) break
      runs.push(cursor)
      cursor += everyMs
    }
    return runs
  }
  const target = rule.runAt ?? rule.nextRunAt ?? rule.next
  if (typeof target === 'number' && Number.isSafeInteger(target) && target > after && (expiresAt === undefined || target <= expiresAt)) {
    runs.push(target)
  }
  return runs
}

export function projectUpcoming(
  rules: Rule[],
  untilMs: number,
  now = Date.now(),
): { projections: ScheduleProjection[]; truncatedRules: string[] } {
  const clampedUntil = Math.max(now, Math.min(Math.floor(untilMs), now + MAX_PROJECTION_WINDOW_MS))
  const truncated = new Set<string>()
  const all: ScheduleProjection[] = []
  for (const rule of rules) {
    if (!rule.enabled || rule.next === null || rule.next === undefined || rule.next > clampedUntil) continue
    const times: number[] = []
    if (rule.next >= now && (rule.expiresAt === undefined || rule.next <= rule.expiresAt)) times.push(rule.next)
    try {
      const more = nextRuns(
        rule,
        rule.next >= now ? MAX_PROJECTIONS_PER_RULE : MAX_PROJECTIONS_PER_RULE + 1,
        rule.next >= now ? rule.next : now - 1,
      )
      for (const ts of more) {
        if (ts >= now && ts <= clampedUntil && ts !== rule.next) times.push(ts)
      }
    } catch {
      // Keep already-persisted next timestamp if legacy cron/tz metadata fails
    }
    if (times.length > MAX_PROJECTIONS_PER_RULE) {
      truncated.add(rule.id)
      times.length = MAX_PROJECTIONS_PER_RULE
    }
    for (const at of times) all.push({ ruleId: rule.id, projectId: rule.project, title: rule.title, at })
  }
  all.sort((a, b) => a.at - b.at || a.ruleId.localeCompare(b.ruleId))
  if (all.length > MAX_PROJECTIONS_TOTAL) {
    for (let i = MAX_PROJECTIONS_TOTAL; i < all.length; i++) truncated.add(all[i]!.ruleId)
    all.length = MAX_PROJECTIONS_TOTAL
  }
  return { projections: all, truncatedRules: [...truncated] }
}

function computeNextAfter(rule: Rule, after: number): number | null {
  const kind = inferRuleKind(rule)
  const next =
    kind === 'cron'
      ? nextCronTime(required(rule.cron, 'Cron 表达式'), rule.tz, after)
      : kind === 'interval'
        ? nextIntervalTime(rule.everyMs!, rule.next, after)
        : null
  return next !== null && rule.expiresAt !== undefined && next > rule.expiresAt ? null : next
}

function safeScheduledSettings(base: Record<string, string> | undefined, readOnly: boolean): Record<string, string> {
  const filtered: Record<string, string> = {}
  if (base) {
    for (const [k, v] of Object.entries(base)) if (!FORBIDDEN_SCHEDULE_KEYS.has(k)) filtered[k] = v
  }
  filtered.schedule = 'true'
  if (readOnly) filtered.readOnly = 'true'
  else delete filtered.readOnly
  return filtered
}

function resolveTarget(hub: Hub, rule: Pick<Rule, 'project' | 'work' | 'mode'>) {
  const { store } = hub
  const project = store.needProject(rule.project)
  ensure(!project.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
  const work = rule.work ? hydrateWork(store, store.needWork<Work>(rule.work)) : undefined
  if (rule.mode !== 'independent') {
    ensure(work && work.project === project.id && !['done', 'paused', 'cancelled'].includes(work.state), '工作不可用')
  }
  const topic: Topic | undefined = work?.topic ? store.needTopic(work.topic) : undefined
  if (topic) ensure(topic.project === project.id && !topic.archived, '关联的话题不可用')
  if (rule.mode === 'conversation') ensure(topic, '请先将工作绑定到原话题')
  const { node, driver, cwd } = topic ?? project
  ensure(node && driver && cwd, '请先在项目设置中指定机器、工具和目录')
  return { project, topic, work, node, driver, cwd, binding: JSON.stringify([project.id, work?.id, topic?.id, node, driver, cwd]) }
}

function normalizeBroadcastGroups(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  ensure(Array.isArray(value) && value.length <= 50, '广播分组无效')
  const items = [...new Set(value.map((item) => required(item, '广播分组', 128).trim()))]
  return items.length ? items : undefined
}

export function saveRule(hub: Hub, body: Partial<Rule>, opts?: { source?: RuleSource }): Rule {
  const { store } = hub
  const id = body.id ?? uid()
  const before = body.id ? hydrateRule(store, store.needRule<Rule>(body.id)) : undefined
  const project = required(before?.project ?? body.project)
  const mode = body.mode ?? before?.mode
  ensure(mode === 'independent' || mode === 'conversation' || mode === 'work', '请选择执行方式')

  const source: RuleSource = (opts?.source ?? body.source ?? before?.source ?? 'owner') === 'owner' ? 'owner' : 'ai'
  if (mode === 'conversation') {
    ensure(source === 'owner', '接续原线程定时仅允许在控制台由本人创建', 403, 'CONVERSATION_SCHEDULE_OWNER_ONLY')
  }

  const work = mode === 'independent' ? undefined : required(body.work ?? before?.work, '工作')
  const dest = resolveTarget(hub, { project, mode, work })
  const tz = validateZone(body.tz ?? body.zone ?? before?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  let kind: RuleKind
  if (body.kind !== undefined) {
    ensure(body.kind === 'cron' || body.kind === 'interval' || body.kind === 'once', '定时频率类型无效')
    kind = body.kind
  } else {
    const hasScheduleInput =
      body.cron !== undefined ||
      body.everyMs !== undefined ||
      body.runAt !== undefined ||
      body.nextRunAt !== undefined ||
      (body.next !== undefined && body.next !== before?.next)
    kind = inferRuleKind(
      hasScheduleInput
        ? { cron: body.cron ?? undefined, everyMs: body.everyMs ?? undefined }
        : { kind: before?.kind, cron: before?.cron, everyMs: before?.everyMs },
    )
  }

  const rawExpires = body.expiresAt as unknown
  const expiresAt =
    rawExpires !== undefined
      ? rawExpires === null || rawExpires === ''
        ? undefined
        : Number(rawExpires)
      : before?.expiresAt
  if (expiresAt !== undefined) ensure(Number.isSafeInteger(expiresAt) && expiresAt > 0, '过期时间无效')

  const now = Date.now()
  let cron: string | undefined
  let everyMs: number | undefined
  let runAt: number | undefined
  let next: number | null = null

  if (kind === 'cron') {
    const rawCron = body.cron !== undefined ? (body.cron ?? '') : before?.cron
    cron = required(rawCron?.trim(), 'Cron 表达式', 200)
    next = nextCronTime(cron, tz, now)
  } else if (kind === 'interval') {
    everyMs = Number(body.everyMs !== undefined && body.everyMs !== null ? body.everyMs : before?.everyMs)
    next = nextIntervalTime(everyMs, body.runAt ?? body.nextRunAt ?? body.next, now)
  } else {
    const requested = Number(body.runAt ?? body.nextRunAt ?? body.next ?? before?.runAt ?? before?.next)
    ensure(requested && Number.isSafeInteger(requested) && requested > 0, '请设置时间')
    runAt = next = requested
  }
  if (expiresAt !== undefined && next !== null) ensure(next <= expiresAt, '执行时间已超过过期时间', 400, 'RULE_EXPIRED')

  const rule: Rule = compact({
    id, project, work, mode, kind, topic: dest.topic?.id, binding: dest.binding, next, nextRunAt: next,
    cron, everyMs, runAt, expiresAt, tz, enabled: body.enabled !== false, missed: body.missed === 'skip' ? 'skip' : 'once',
    broadcastGroups: body.broadcastGroups !== undefined ? normalizeBroadcastGroups(body.broadcastGroups) : before?.broadcastGroups,
    text: required(body.text ?? before?.text, '定时内容', 50_000),
    title: required(body.title ?? before?.title, '定时名称', 140),
    source,
  })
  saveRuleRecord(store, rule)
  hub.changed()
  return rule
}

export function getRule(hubOrStore: Hub | Store, id: string): Rule | undefined {
  const store = resolveStore(hubOrStore)
  const raw = store.getRule<Rule>(id)
  return raw ? hydrateRule(store, raw) : undefined
}

export function listRules(hubOrStore: Hub | Store, projectId?: string): Rule[] {
  const store = resolveStore(hubOrStore)
  return store.listRules<Rule>(projectId).map((raw) => hydrateRule(store, raw))
}

function isTransientFault(err: unknown): boolean {
  if (err instanceof Fault && (err.status === 503 || err.status === 504 || err.status === 429 || (err.code && TRANSIENT_CODES.has(err.code)))) {
    return true
  }
  if (err instanceof Error) {
    const tag = `${String((err as { code?: unknown }).code ?? '')} ${String((err as { errcode?: unknown }).errcode ?? '')} ${err.message}`
    return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(tag)
  }
  return false
}

export function fire(hub: Hub, id: string, manual = false, now = Date.now()): Fire | undefined {
  const { store } = hub
  return store.write(() => {
    const rule = hydrateRule(store, store.needRule<Rule>(id))
    if (!manual && (!rule.enabled || !rule.next || rule.next > now)) return
    if (!manual && rule.expiresAt !== undefined && now > rule.expiresAt) {
      rule.enabled = false
      rule.next = null
      saveRuleRecord(store, rule)
      hub.changed()
      return
    }

    const key = `timer:${rule.id}:${manual ? uid() : rule.next}`
    const prior = store.getFire<Fire>(key)
    if (prior) return prior

    const run: Fire = { rule: rule.id, id: key, project: rule.project, at: now, status: 'pending' }
    if (!manual && rule.missed === 'skip' && now - rule.next! > 60_000) {
      run.status = 'skipped'
    } else {
      ensure(!hub.paused, '系统正在维护，暂缓执行定时任务', 503, 'MAINTENANCE_PAUSED')
      const dest = resolveTarget(hub, rule)
      ensure(dest.binding === rule.binding, '工作或运行位置已改变，请重新选择定时目标', 409, 'BINDING_CHANGED')
      ensure(hub.live.has(dest.node), '目标机器离线', 409, 'NODE_OFFLINE')

      const { project, work, topic, node, driver, cwd } = dest
      const independent = rule.mode === 'independent'
      const safeSettings = safeScheduledSettings(project.settings, independent)
      const session =
        rule.mode === 'conversation'
          ? topic!
          : hub.topic({ project: project.id, node, driver, cwd, name: `定时 · ${rule.title}`, settings: safeSettings })
      const trimmedRuleText = rule.text.trimStart()
      const text =
        rule.mode === 'work'
          ? trimmedRuleText.startsWith('/')
            ? [trimmedRuleText, '', `关联工作：${work!.name}`, ...effective(work!).map((n) => n.text)].join('\n')
            : [`关联工作：${work!.name}`, ...effective(work!).map((n) => n.text), `本次定时：${rule.text}`].join('\n')
          : trimmedRuleText.startsWith('/')
            ? trimmedRuleText
            : rule.text
      run.topic = session.id
      hub.send({ id: key, topic: session.id, text, settings: independent ? safeSettings : {} })
    }

    rule.error = rule.lastError = undefined
    rule.errorCount = 0
    if (!manual) {
      rule.next = computeNextAfter(rule, now)
      if (!rule.next) rule.enabled = false
      saveRuleRecord(store, rule)
    }
    store.putFire(run)
    hub.changed()
    return run
  })
}

export function tick(hub: Hub, now = Date.now()): void {
  const { store } = hub
  let dueRules: Rule[]
  try {
    dueRules = store.listDueRules<Rule>(now).map((raw) => hydrateRule(store, raw))
  } catch (err) {
    if (isTransientFault(err)) return
    throw err
  }
  for (const rule of dueRules) {
    try {
      fire(hub, rule.id, false, now)
    } catch (err) {
      const message = err instanceof Fault ? err.message : err instanceof Error ? err.message : '本次执行未确认，请检查原记录'
      const transient = isTransientFault(err)
      try {
        store.write(() => {
          const cur = getRule(store, rule.id)
          if (!cur) return
          const errors = (cur.errorCount ?? 0) + 1
          cur.lastError = message
          cur.errorCount = errors
          if (transient) {
            const kind = inferRuleKind(cur)
            if (kind !== 'once' && cur.missed === 'skip') {
              cur.next = computeNextAfter(cur, now)
              if (!cur.next) cur.enabled = false
            } else {
              const backoffMs = Math.min(300_000, 15_000 * 2 ** Math.min(errors - 1, 4))
              const nextRegular = kind !== 'once' ? computeNextAfter(cur, now) : null
              const retryAt = nextRegular !== null ? Math.min(now + backoffMs, nextRegular) : now + backoffMs
              if (cur.expiresAt !== undefined && retryAt > cur.expiresAt) {
                cur.next = null
                cur.enabled = false
              } else {
                cur.next = retryAt
              }
            }
          } else {
            cur.enabled = false
            cur.error = message
          }
          saveRuleRecord(store, cur)
          hub.changed()
        })
      } catch (persistErr) {
        if (!isTransientFault(persistErr)) throw persistErr
      }
    }
  }
}

// --- Fire event seq cursor replay & indexed next-due scheduling ---

function applyFireEvent(store: Store, entry: Entry): boolean {
  if (!entry.id || !['answer', 'end', 'ack', 'status', 'start'].includes(entry.type)) return false
  const row = store.getFire<Fire>(entry.id)
  if (!row || entry.topic !== row.topic) return false
  if (entry.type === 'answer') row.result = entry.text
  else row.status = entry.state ?? entry.type
  store.putFire(row)
  return entry.type === 'end'
}

export function replayWorkEvents(hub: Hub): number {
  const { store } = hub
  return store.write(() => {
    const lastSeq = store.getMeta<number>('work', 'seq') ?? 0
    const rows = store
      .stmt(
        `SELECT seq, topic_id, time, data_json FROM events
         WHERE seq > ? AND event_id LIKE 'timer:%' AND event_type IN ('answer', 'end', 'ack', 'status', 'start')
         ORDER BY seq ASC`,
      )
      .all(lastSeq) as Array<{ seq: number; topic_id: string; time: number; data_json: string }>

    let ended = false
    for (const row of rows) {
      const entry: Entry = { ...JSON.parse(row.data_json), seq: Number(row.seq), time: Number(row.time), topic: String(row.topic_id) }
      if (applyFireEvent(store, entry)) ended = true
    }
    if (ended) hub.changed()
    const head = hub.seq
    if (head > lastSeq) store.putMeta('work', 'seq', head)
    return rows.length
  })
}

function nextDueTimestamp(store: Store): number | null {
  const row = store
    .stmt('SELECT MIN(next_at) AS next_at FROM schedule_rules WHERE enabled = 1 AND next_at IS NOT NULL')
    .get() as { next_at?: number | null } | undefined
  return row?.next_at === null || row?.next_at === undefined ? null : Number(row.next_at)
}

export function attach(hub: Hub): () => void {
  replayWorkEvents(hub)
  let cachedNextDue: number | null | undefined

  const callback = (change: Change) => {
    if (change.type === 'state') {
      cachedNextDue = undefined
      return
    }
    const entry = change.entry
    if (!entry.id?.startsWith('timer:') || !['answer', 'end', 'ack', 'status', 'start'].includes(entry.type)) return
    const ended = hub.store.write(() => {
      const isEnd = applyFireEvent(hub.store, entry)
      const prev = hub.store.getMeta<number>('work', 'seq') ?? 0
      if (entry.seq > prev) hub.store.putMeta('work', 'seq', entry.seq)
      return isEnd
    })
    if (ended) hub.changed()
  }

  hub.listeners.add(callback)
  const timer = setInterval(() => {
    const now = Date.now()
    if (cachedNextDue === undefined) {
      try {
        cachedNextDue = nextDueTimestamp(hub.store)
      } catch {
        return
      }
    }
    if (cachedNextDue === null || now < cachedNextDue) return
    cachedNextDue = undefined
    tick(hub, now)
  }, 1000)
  timer.unref()
  return () => {
    clearInterval(timer)
    hub.listeners.delete(callback)
  }
}

export const route: Route = ({ store, hub, method, url, body }) => {
  const scope = url.searchParams.get('project') || undefined
  if (method === 'GET') {
    if (url.pathname === '/api/work') return listWork(store, scope)
    if (url.pathname === '/api/schedule') {
      const rules = listRules(store, scope)
      const fires = store.listFires(scope)
      const untilRaw = url.searchParams.get('until')
      if (untilRaw === null || untilRaw === '') return { rules, fires }
      const untilMs = Number(untilRaw)
      ensure(Number.isFinite(untilMs), 'until 参数无效', 400)
      return { rules, fires, ...projectUpcoming(rules, untilMs) }
    }
    if (url.pathname === '/api/handoffs') {
      return listIncomingHandoffs(store, scope, { includeResolved: url.searchParams.get('all') === '1' })
    }
    if (url.pathname === '/api/mail') return listMail(store, scope)
    return
  }

  if (url.pathname === '/api/work') return changeWork(hub, required(body.project), body, 'owner')
  if (url.pathname === '/api/handoffs') return handoffToTycho(hub, required(body.project), body, body.from || 'owner')
  if (url.pathname === '/api/handoff/attach') {
    return attachHandoff(hub, required(body.id), { workId: body.workId, name: body.name, topic: body.topic }, 'owner')
  }
  if (url.pathname === '/api/handoff/dismiss') return dismissHandoff(hub, required(body.id), body.reason)
  if (url.pathname === '/api/mail') {
    return sendMail(hub, required(body.from), required(body.to), required(body.text, '内容', 8_192), { mailOnly: body.mailOnly === true })
  }
  if (url.pathname === '/api/mail/reply') {
    return replyMail(hub, required(body.deliveryId), required(body.text ?? body.body, '回信内容', 8_192), required(body.seal), {
      fromProject: body.project,
      mailOnly: body.mailOnly === true,
    })
  }
  if (url.pathname === '/api/schedule/preview') {
    return { runs: nextRuns(body ?? {}, body?.count ?? 3, body?.after ?? Date.now()) }
  }
  if (url.pathname !== '/api/schedule') return

  return store.write(() => {
    if (!body.action || body.action === 'save') return saveRule(hub, body)
    if (body.action === 'run') return fire(hub, required(body.id), true)
    const rule = hydrateRule(store, store.needRule<Rule>(required(body.id)))
    if (body.action === 'delete') {
      store.removeRule(rule.id)
      store.removeMeta('rule-meta', rule.id)
    } else {
      ensure(['pause', 'resume'].includes(body.action), '定时操作无效')
      rule.enabled = body.action === 'resume'
      if (rule.enabled) ensure(rule.next && !rule.error, '请先重新设置定时')
      saveRuleRecord(store, rule)
    }
    hub.changed()
    return { ok: true }
  })
}
