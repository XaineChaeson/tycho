import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Project } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import type { Route } from '../host/server.ts'
import type { MailRecord, Store } from '../store/store.ts'

export type ContactRelation = 'lead' | 'parent' | 'sibling' | 'contact'

export type ContactEntry = {
  project: Project
  relation: ContactRelation
}

export type MailMessage = MailRecord & {
  deliveryId: string
  seal: string
  replyTo?: string
  mailOnly?: boolean
  woken?: boolean
  wakeTopicId?: string
  wakeReason?: string
}

export type SendMailOptions = {
  mailOnly?: boolean
  replyTo?: string
  wake?: boolean
  fromTopic?: string
}

export type ReplyMailOptions = {
  fromProject?: string
  mailOnly?: boolean
  wake?: boolean
  fromTopic?: string
}

export type MailWakeMeta = {
  depth: number
  deliveryId: string
  fromProject: string
  fromTopic?: string
}

type MailMeta = {
  deliveryId: string
  seal: string
  replyTo?: string
  mailOnly?: boolean
  from: string
  to: string
  fromTopic?: string
  wakeDepth?: number
}

export const MAX_MAIL_WAKE_HOPS = 2
export const MAIL_WAKE_RATE_LIMIT = 10
export const MAIL_WAKE_WINDOW_MS = 60_000

const RELATION_PRIORITY: Record<ContactRelation, number> = {
  lead: 0,
  parent: 1,
  sibling: 2,
  contact: 3,
}

const resolveStore = (hubOrStore: Hub | Store): Store => ('store' in hubOrStore ? hubOrStore.store : hubOrStore)

function compact<T extends Record<string, unknown>>(obj: T): T {
  for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k]
  return obj
}

function normalizeLookup(value: string): string {
  return value.trim().toLowerCase()
}

function normalizeQualifiedLookup(value: string): string {
  return normalizeLookup(value).replace(/\s*([/·])\s*/g, ' $1 ')
}

// --- Natural Project-Family Contact Graph ---

export function contactRelation(from: Project, to: Project): ContactRelation | null {
  if (from.id === to.id || from.archived || to.archived) return null
  if (to.parent === from.id) return 'lead'
  if (from.parent === to.id) return 'parent'
  if (Boolean(from.parent && from.parent === to.parent)) return 'sibling'
  if (from.contacts?.includes(to.id)) return 'contact'
  return null
}

export function canContact(from: Project, to: Project): boolean {
  return contactRelation(from, to) !== null
}

function isProjectArchived(store: Store, project: Project): boolean {
  if (project.archived) return true
  if (!project.parent) return false
  const parent = store.getProject(project.parent)
  return !parent || Boolean(parent.archived)
}

export function listContactableProjects(hubOrStore: Hub | Store, from: Project): ContactEntry[] {
  const store = resolveStore(hubOrStore)
  if (isProjectArchived(store, from)) return []
  const items: ContactEntry[] = []
  for (const project of store.listProjects()) {
    if (isProjectArchived(store, project)) continue
    const relation = contactRelation(from, project)
    if (relation) items.push({ project, relation })
  }
  items.sort(
    (a, b) =>
      RELATION_PRIORITY[a.relation] - RELATION_PRIORITY[b.relation] ||
      a.project.name.localeCompare(b.project.name) ||
      a.project.id.localeCompare(b.project.id),
  )
  return items
}

// --- Ergonomic & Non-Leaking Target Resolution ---

function matchesContactName(store: Store, project: Project, normTarget: string, normQualified: string): boolean {
  if (normalizeLookup(project.name) === normTarget) return true
  if (!project.parent) return false
  const parent = store.getProject(project.parent)
  if (!parent) return false
  const parentNorm = normalizeQualifiedLookup(parent.name)
  const childNorm = normalizeQualifiedLookup(project.name)
  return normQualified === `${parentNorm} / ${childNorm}` || normQualified === `${parentNorm} · ${childNorm}`
}

export type ResolveMailTargetOptions = {
  replySenderId?: string
  explicitReply?: boolean
  allowMailOnlyReply?: boolean
}

function authorizeReplySender(store: Store, from: Project, sender: Project, allowMailOnlyReply?: boolean): Project {
  ensure(!isProjectArchived(store, sender), '项目已归档', 409, 'PROJECT_ARCHIVED')
  ensure(
    canContact(from, sender) || canContact(sender, from) || Boolean(allowMailOnlyReply),
    '项目联系授权已撤销',
    403,
    'CONTACT_REVOKED',
  )
  return sender
}

export function resolveMailTarget(
  hubOrStore: Hub | Store,
  from: Project,
  targetRaw: string,
  opts?: ResolveMailTargetOptions,
): Project {
  const store = resolveStore(hubOrStore)
  ensure(!isProjectArchived(store, from), '项目已归档', 409, 'PROJECT_ARCHIVED')
  const target = required(targetRaw, '收件项目', 256).trim()
  const normTarget = normalizeLookup(target)
  const normQualified = normalizeQualifiedLookup(target)
  const replySender = opts?.replySenderId ? store.getProject(opts.replySenderId) : undefined

  if (
    opts?.explicitReply &&
    replySender &&
    (replySender.id === target || matchesContactName(store, replySender, normTarget, normQualified))
  ) {
    return authorizeReplySender(store, from, replySender, opts.allowMailOnlyReply)
  }

  // Direct ID match preserves exact legacy errors (409 PROJECT_ARCHIVED / 403 CONTACT_DENIED).
  const byId = store.getProject(target)
  if (byId) {
    ensure(!isProjectArchived(store, byId), '项目已归档', 409, 'PROJECT_ARCHIVED')
    if (canContact(from, byId)) return byId
    if (replySender && byId.id === replySender.id) {
      return authorizeReplySender(store, from, byId, opts?.allowMailOnlyReply)
    }
    throw new Fault('没有此联系对象', 403, 'CONTACT_DENIED')
  }

  // Name lookup strictly searches contactable non-archived projects only (never leaks external names).
  const matches = listContactableProjects(store, from).filter(({ project }) =>
    matchesContactName(store, project, normTarget, normQualified),
  )
  if (matches.length === 0) {
    if (replySender && matchesContactName(store, replySender, normTarget, normQualified)) {
      return authorizeReplySender(store, from, replySender, opts?.allowMailOnlyReply)
    }
    throw new Fault('未找到可联系的目标项目', 404, 'NOT_FOUND')
  }

  const topPriority = RELATION_PRIORITY[matches[0]!.relation]
  const topTier = matches.filter((entry) => RELATION_PRIORITY[entry.relation] === topPriority)
  if (topTier.length > 1) {
    const candidates = topTier.map(({ project }) => `${project.name} (${project.id})`).join('、')
    throw new Fault(
      `存在多个同名可联系项目，请改用项目 ID 或「主项目 / 子项目」指定：${candidates}`,
      409,
      'AMBIGUOUS_CONTACT',
    )
  }
  return topTier[0]!.project
}

// --- Collaboration Mail Persistence & Cryptographic Seal ---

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

function getMailRow(store: Store, deliveryId: string): { from: string; to: string } | undefined {
  const row = store
    .stmt('SELECT from_project_id, to_project_id FROM mail_messages WHERE id = ?')
    .get(deliveryId) as { from_project_id: string; to_project_id: string } | undefined
  return row ? { from: String(row.from_project_id), to: String(row.to_project_id) } : undefined
}

function validTopicForProject(store: Store, topicId: string | undefined, projectId: string): string | undefined {
  if (!topicId) return undefined
  const topic = store.getTopic(topicId)
  return topic && topic.project === projectId ? topic.id : undefined
}

function persistMail(
  hub: Hub,
  from: string,
  to: string,
  text: string,
  opts: { replyTo?: string; mailOnly?: boolean; fromTopic?: string },
): MailMessage {
  const { store } = hub
  const id = uid()
  const at = Date.now()
  const seal = computeMailSeal(store, id, from, to)
  const mailOnly = opts.mailOnly ? true : undefined
  const fromTopic = validTopicForProject(store, opts.fromTopic, from)
  store.putMail({ id, from, to, text, at })
  store.putMeta<MailMeta>(
    'mail-meta',
    id,
    compact({ deliveryId: id, seal, replyTo: opts.replyTo, mailOnly, from, to, fromTopic }),
    to,
  )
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

// --- Controlled Active Wakeup with Loop Safety ---

function getRecentWakeTimes(store: Store, fromProjectId: string, now: number): number[] {
  const raw = store.getMeta<number[]>('mail-wake-rate', fromProjectId)
  if (!Array.isArray(raw)) return []
  const cutoff = now - MAIL_WAKE_WINDOW_MS
  return raw.filter((ts) => typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff)
}

function mailTurnDepth(store: Store, requestId: string): number {
  if (!requestId.startsWith('mail:')) return 0
  const deliveryId = requestId.slice('mail:'.length)
  const meta = store.getMeta<MailMeta>('mail-meta', deliveryId)
  if (typeof meta?.wakeDepth === 'number') return meta.wakeDepth
  return meta && !meta.replyTo ? 1 : MAX_MAIL_WAKE_HOPS
}

function resolveSourceDepth(store: Store, fromTopic: string | undefined): number {
  if (!fromTopic) return MAX_MAIL_WAKE_HOPS - 1
  const metaDepth = store.getMeta<MailWakeMeta>('mail-wake', fromTopic)?.depth ?? 0
  const activeInflight = store
    .stmt('SELECT id FROM inflight WHERE topic_id = ? ORDER BY rowid ASC LIMIT 1')
    .get(fromTopic) as { id: string } | undefined
  if (activeInflight) {
    return Math.max(metaDepth, mailTurnDepth(store, String(activeInflight.id)))
  }
  const lastReceipt = store
    .stmt('SELECT id FROM receipts WHERE topic_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(fromTopic) as { id: string } | undefined
  if (lastReceipt) {
    return Math.max(metaDepth, mailTurnDepth(store, String(lastReceipt.id)))
  }
  return metaDepth
}

function checkTargetBinding(
  hub: Hub,
  to: Project,
  binding: { node?: string; driver?: string; cwd?: string },
): string | null {
  if (!binding.node || !binding.driver || !binding.cwd) return 'target_unconfigured'
  if (!hub.live.has(binding.node)) return 'node_offline'
  try {
    hub.allowed(to, binding.node)
  } catch {
    return 'node_not_allowed'
  }
  const machine = hub.store.getMachine(binding.node)
  if (!machine || !machine.folders.includes(binding.cwd) || !machine.drivers.some((d) => d.id === binding.driver)) {
    return 'target_unconfigured'
  }
  return null
}

function recordMailWakeDepth(store: Store, deliveryId: string, wakeDepth: number, toProjectId: string): void {
  const meta = store.getMeta<MailMeta>('mail-meta', deliveryId)
  if (meta) store.putMeta<MailMeta>('mail-meta', deliveryId, { ...meta, wakeDepth }, toProjectId)
}

function buildWakeEnvelope(from: Project, msg: MailMessage): string {
  if (msg.replyTo) {
    return [
      `[来自「${from.name}」的回复]`,
      `from: ${from.name} (${from.id})`,
      '',
      msg.text,
      '',
      '这是对方发回的回复，请直接整理汇报给用户或继续推进，无需为确认收到而再次发信。',
    ].join('\n')
  }
  return [
    `[来自「${from.name}」的协作消息]`,
    `from: ${from.name} (${from.id})`,
    '',
    msg.text,
    '',
    `如需回复，直接调用 send_mail（target 填「${from.name}」或 ${from.id}），回复会自动送回对方当前对话。`,
  ].join('\n')
}

function tryWakeRecipient(
  hub: Hub,
  from: Project,
  to: Project,
  msg: MailMessage,
  opts: { fromTopic?: string; replyTargetTopic?: string } = {},
): MailMessage {
  const validFromTopic = validTopicForProject(hub.store, opts.fromTopic, from.id)
  const sourceDepth = resolveSourceDepth(hub.store, validFromTopic)
  if (sourceDepth >= MAX_MAIL_WAKE_HOPS) {
    return { ...msg, woken: false, wakeReason: 'hop_limit_reached' }
  }

  const now = Date.now()
  const recentWakes = getRecentWakeTimes(hub.store, from.id, now)
  if (recentWakes.length >= MAIL_WAKE_RATE_LIMIT) {
    return { ...msg, woken: false, wakeReason: 'rate_limited' }
  }

  if (hub.paused) {
    return { ...msg, woken: false, wakeReason: 'maintenance_paused' }
  }
  const toParent = to.parent ? hub.store.getProject(to.parent) : undefined
  if (to.chat === false || toParent?.chat === false) {
    return { ...msg, woken: false, wakeReason: 'chat_disabled' }
  }

  const envelopeText = buildWakeEnvelope(from, msg)
  const deliveryDepth = sourceDepth + 1
  let directErr: string | null = null

  if (msg.replyTo) {
    const candidateId = opts.replyTargetTopic ?? hub.store.getMeta<MailMeta>('mail-meta', msg.replyTo)?.fromTopic
    const targetTopic = candidateId ? hub.store.getTopic(candidateId) : undefined
    if (targetTopic && targetTopic.project === to.id && !targetTopic.archived) {
      directErr = checkTargetBinding(hub, to, targetTopic)
      if (!directErr) {
        try {
          const wakeTopicId = hub.store.write(() => {
            recordMailWakeDepth(hub.store, msg.deliveryId, deliveryDepth, to.id)
            hub.send({
              id: `mail:${msg.deliveryId}`,
              topic: targetTopic.id,
              text: envelopeText,
              origin: { kind: 'mail', label: from.name, sourceId: from.id },
            })
            hub.store.putMeta('mail-wake-rate', from.id, [...recentWakes, now], from.id)
            return targetTopic.id
          })
          return { ...msg, woken: true, wakeTopicId }
        } catch (err) {
          const wakeReason = err instanceof Fault && err.code ? err.code.toLowerCase() : 'wake_failed'
          return { ...msg, woken: false, wakeReason }
        }
      }
    }
  }

  const resolvedBinding = {
    node: to.node ?? toParent?.node,
    driver: to.driver ?? toParent?.driver,
    cwd: to.cwd ?? toParent?.cwd,
  }
  const fallbackErr = checkTargetBinding(hub, to, resolvedBinding)
  if (fallbackErr) {
    const wakeReason =
      directErr && directErr !== 'target_unconfigured' && fallbackErr === 'target_unconfigured'
        ? directErr
        : fallbackErr
    return { ...msg, woken: false, wakeReason }
  }

  const wakeSettings = { ...(to.settings ?? {}) }
  const topicName = msg.replyTo ? `协作回信 · 来自 ${from.name}` : `协作 · 来自 ${from.name}`

  try {
    const wakeTopicId = hub.store.write(() => {
      const session = hub.topic({
        project: to.id,
        node: resolvedBinding.node,
        driver: resolvedBinding.driver,
        cwd: resolvedBinding.cwd,
        name: topicName,
        settings: wakeSettings,
      })
      hub.store.putMeta<MailWakeMeta>(
        'mail-wake',
        session.id,
        compact({
          depth: deliveryDepth,
          deliveryId: msg.deliveryId,
          fromProject: from.id,
          fromTopic: validFromTopic,
        }),
        to.id,
      )
      recordMailWakeDepth(hub.store, msg.deliveryId, deliveryDepth, to.id)
      hub.send({
        id: `mail:${msg.deliveryId}`,
        topic: session.id,
        text: envelopeText,
        origin: { kind: 'mail', label: from.name, sourceId: from.id },
      })
      hub.store.putMeta('mail-wake-rate', from.id, [...recentWakes, now], from.id)
      return session.id
    })
    return { ...msg, woken: true, wakeTopicId }
  } catch (err) {
    const wakeReason = err instanceof Fault && err.code ? err.code.toLowerCase() : 'wake_failed'
    return { ...msg, woken: false, wakeReason }
  }
}

// --- Public Mail API ---

export function sendMail(
  hub: Hub,
  fromProjectId: string,
  toTarget: string,
  text: string,
  opts: SendMailOptions = {},
): MailMessage {
  const { store } = hub
  const { msg, from, to, replyTargetTopic } = store.write(() => {
    const fromProject = store.needProject(required(fromProjectId, '发件项目'))
    ensure(!isProjectArchived(store, fromProject), '项目已归档', 409, 'PROJECT_ARCHIVED')
    const bodyText = required(text, '内容', 8_192)
    const validFromTopic = validTopicForProject(store, opts.fromTopic, fromProject.id)
    const wakeCtx = validFromTopic ? store.getMeta<MailWakeMeta>('mail-wake', validFromTopic) : undefined

    const explicitReplyId = opts.replyTo !== undefined ? required(opts.replyTo, '原投递编号', 160).trim() : undefined
    const explicitOrig = explicitReplyId ? getMailRow(store, explicitReplyId) : undefined
    if (explicitReplyId) {
      ensure(explicitOrig, '原协作投递不存在', 404, 'DELIVERY_NOT_FOUND')
      ensure(explicitOrig.to === fromProject.id, '只能由原收件项目回复此协作信', 403, 'MAIL_PROJECT_MISMATCH')
    }

    const origRefId = explicitReplyId ?? wakeCtx?.deliveryId
    const origRefMeta = origRefId ? store.getMeta<MailMeta>('mail-meta', origRefId) : undefined
    const toProject = resolveMailTarget(store, fromProject, toTarget, {
      replySenderId: explicitOrig?.from ?? wakeCtx?.fromProject,
      explicitReply: Boolean(explicitOrig),
      allowMailOnlyReply: opts.wake !== true && Boolean(opts.mailOnly || origRefMeta?.mailOnly),
    })
    if (explicitOrig) {
      ensure(toProject.id === explicitOrig.from, '回信目标与原发信项目不一致', 403, 'MAIL_PROJECT_MISMATCH')
    }

    const effectiveReplyTo =
      explicitReplyId ?? (wakeCtx && wakeCtx.fromProject === toProject.id ? wakeCtx.deliveryId : undefined)
    const origMeta = effectiveReplyTo ? origRefMeta : undefined
    const targetTopic = effectiveReplyTo
      ? origMeta?.fromTopic ?? (wakeCtx?.deliveryId === effectiveReplyTo ? wakeCtx.fromTopic : undefined)
      : undefined
    const mailOnly = Boolean(opts.mailOnly || origMeta?.mailOnly) || undefined

    const saved = persistMail(hub, fromProject.id, toProject.id, bodyText, {
      replyTo: effectiveReplyTo,
      mailOnly,
      fromTopic: validFromTopic,
    })
    return { msg: saved, from: fromProject, to: toProject, replyTargetTopic: targetTopic }
  })
  if (opts.wake === true) {
    return tryWakeRecipient(hub, from, to, msg, { fromTopic: opts.fromTopic, replyTargetTopic })
  }
  return msg
}

export function replyMail(
  hub: Hub,
  deliveryId: string,
  body: string,
  seal: string,
  opts: ReplyMailOptions = {},
): MailMessage {
  const { store } = hub
  const origId = required(deliveryId, '投递编号', 160)
  const text = required(body, '回信内容', 8_192)
  const providedSeal = required(seal, '投递印章', 256)
  const orig = getMailRow(store, origId)
  ensure(orig, '原协作投递不存在', 404, 'DELIVERY_NOT_FOUND')
  const expectedSeal =
    store.getMeta<MailMeta>('mail-meta', origId)?.seal ?? computeMailSeal(store, origId, orig.from, orig.to)
  ensure(verifySeal(expectedSeal, providedSeal), '投递印章无效，无法回信', 403, 'INVALID_MAIL_SEAL')
  if (opts.fromProject) ensure(opts.fromProject === orig.to, '只能由原收件项目回复此协作信', 403, 'MAIL_PROJECT_MISMATCH')
  return sendMail(hub, orig.to, orig.from, text, {
    replyTo: origId,
    mailOnly: opts.mailOnly,
    wake: opts.wake,
    fromTopic: opts.fromTopic,
  })
}

export const mailRoute: Route = ({ store, hub, method, url, body }) => {
  if (method === 'GET' && url.pathname === '/api/mail') {
    return listMail(store, url.searchParams.get('project') || undefined)
  }
  if (method !== 'POST') return
  const fromTopic = typeof body?.fromTopic === 'string' && body.fromTopic.trim() ? body.fromTopic.trim() : undefined
  if (url.pathname === '/api/mail') {
    const replyTo = typeof body?.replyTo === 'string' && body.replyTo.trim() ? body.replyTo.trim() : undefined
    return sendMail(hub, required(body.from), required(body.to), required(body.text, '内容', 8_192), {
      mailOnly: body.mailOnly === true,
      replyTo,
      wake: body.wake === true,
      fromTopic,
    })
  }
  if (url.pathname === '/api/mail/reply') {
    return replyMail(
      hub,
      required(body.deliveryId),
      required(body.text ?? body.body, '回信内容', 8_192),
      required(body.seal),
      {
        fromProject: body.project,
        mailOnly: body.mailOnly === true,
        wake: body.wake === true,
        fromTopic,
      },
    )
  }
  return
}
