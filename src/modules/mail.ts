import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Project } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { PERMISSION_SETTING_KEYS } from '../host/commands.ts'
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

const FORBIDDEN_WAKE_KEYS = new Set([
  'turboSession',
  'turbo_session',
  'confirmTurbo',
  'turboConfirm',
  'turbo_confirm',
  'confirm',
])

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

export function listContactableProjects(hubOrStore: Hub | Store, from: Project): ContactEntry[] {
  const store = resolveStore(hubOrStore)
  if (from.archived) return []
  const items: ContactEntry[] = []
  for (const project of store.listProjects()) {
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

export function resolveMailTarget(hubOrStore: Hub | Store, from: Project, targetRaw: string): Project {
  const store = resolveStore(hubOrStore)
  ensure(!from.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
  const target = required(targetRaw, '收件项目', 256).trim()

  // Direct ID match preserves exact legacy errors (409 PROJECT_ARCHIVED / 403 CONTACT_DENIED).
  const byId = store.getProject(target)
  if (byId) {
    ensure(!byId.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    ensure(canContact(from, byId), '没有此联系对象', 403, 'CONTACT_DENIED')
    return byId
  }

  // Name lookup strictly searches contactable non-archived projects only (never leaks external names).
  const normTarget = normalizeLookup(target)
  const normQualified = normalizeQualifiedLookup(target)
  const matches = listContactableProjects(store, from).filter(({ project }) =>
    matchesContactName(store, project, normTarget, normQualified),
  )
  if (matches.length === 0) {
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

function persistMail(
  hub: Hub,
  from: string,
  to: string,
  text: string,
  opts: { replyTo?: string; mailOnly?: boolean },
): MailMessage {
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

// --- Controlled Active Wakeup with Loop & Non-Turbo Safety ---

export function safeWakeSettings(base: Record<string, string> | undefined): Record<string, string> {
  const filtered: Record<string, string> = {}
  if (!base) return filtered
  for (const [k, v] of Object.entries(base)) {
    if (FORBIDDEN_WAKE_KEYS.has(k) || PERMISSION_SETTING_KEYS.has(k)) continue
    filtered[k] = v
  }
  return filtered
}

function getRecentWakeTimes(store: Store, fromProjectId: string, now: number): number[] {
  const raw = store.getMeta<number[]>('mail-wake-rate', fromProjectId)
  if (!Array.isArray(raw)) return []
  const cutoff = now - MAIL_WAKE_WINDOW_MS
  return raw.filter((ts) => typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff)
}

function buildWakeEnvelope(from: Project, msg: MailMessage): string {
  return [
    `[协作来信 · 来自「${from.name}」]`,
    `from_project_id: ${from.id}`,
    `delivery_id: ${msg.deliveryId}`,
    `seal: ${msg.seal}`,
    ...(msg.replyTo ? [`in_reply_to: ${msg.replyTo}`] : []),
    '',
    msg.text,
    '',
    '如需向发信项目回信，请调用 MCP 工具 reply_message 并携带上述 delivery_id 和 seal。',
  ].join('\n')
}

function tryWakeRecipient(
  hub: Hub,
  from: Project,
  to: Project,
  msg: MailMessage,
  fromTopic?: string,
): MailMessage {
  const validFromTopic =
    fromTopic && hub.store.getTopic(fromTopic)?.project === from.id ? fromTopic : undefined
  const sourceDepth = validFromTopic
    ? (hub.store.getMeta<MailWakeMeta>('mail-wake', validFromTopic)?.depth ?? 0)
    : MAX_MAIL_WAKE_HOPS - 1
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
  if (to.chat === false) {
    return { ...msg, woken: false, wakeReason: 'chat_disabled' }
  }
  if (!to.node || !to.driver || !to.cwd) {
    return { ...msg, woken: false, wakeReason: 'target_unconfigured' }
  }
  if (!hub.live.has(to.node)) {
    return { ...msg, woken: false, wakeReason: 'node_offline' }
  }

  try {
    hub.allowed(to, to.node)
  } catch {
    return { ...msg, woken: false, wakeReason: 'node_not_allowed' }
  }

  const machine = hub.store.getMachine(to.node)
  if (!machine || !machine.folders.includes(to.cwd) || !machine.drivers.some((d) => d.id === to.driver)) {
    return { ...msg, woken: false, wakeReason: 'target_unconfigured' }
  }

  const safeSettings = safeWakeSettings(to.settings)
  const envelopeText = buildWakeEnvelope(from, msg)

  try {
    const wakeTopicId = hub.store.write(() => {
      const session = hub.topic({
        project: to.id,
        node: to.node,
        driver: to.driver,
        cwd: to.cwd,
        name: `协作 · 来自 ${from.name}`,
        settings: safeSettings,
      })
      hub.store.putMeta<MailWakeMeta>(
        'mail-wake',
        session.id,
        compact({
          depth: sourceDepth + 1,
          deliveryId: msg.deliveryId,
          fromProject: from.id,
          fromTopic: validFromTopic,
        }),
        to.id,
      )
      hub.send({
        id: `mail:${msg.deliveryId}`,
        topic: session.id,
        text: envelopeText,
        settings: safeSettings,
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

export function wakeMailMessage<T extends MailMessage>(
  hub: Hub,
  from: Project,
  msg: T,
  fromTopic?: string,
): T {
  const to = hub.store.getProject(msg.to)
  if (!to || to.archived) {
    return { ...msg, woken: false, wakeReason: 'target_unconfigured' }
  }
  if (!canContact(from, to) && !canContact(to, from)) {
    return { ...msg, woken: false, wakeReason: 'contact_revoked' }
  }
  const woken = tryWakeRecipient(hub, from, to, msg, fromTopic)
  return { ...msg, ...woken }
}

// --- Public Mail API ---

export function sendMail(
  hub: Hub,
  fromProjectId: string,
  toTarget: string,
  text: string,
  opts: SendMailOptions = {},
): MailMessage {
  const { msg, from, to } = hub.store.write(() => {
    const fromProject = hub.store.needProject(required(fromProjectId, '发件项目'))
    ensure(!fromProject.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    const toProject = resolveMailTarget(hub.store, fromProject, toTarget)
    const saved = persistMail(hub, fromProject.id, toProject.id, required(text, '内容', 8_192), opts)
    return { msg: saved, from: fromProject, to: toProject }
  })
  if (opts.wake === true) {
    return tryWakeRecipient(hub, from, to, msg, opts.fromTopic)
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
  const { msg, replier, sender } = store.write(() => {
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

    const replierProject = store.needProject(origTo)
    const senderProject = store.needProject(origFrom)
    ensure(!replierProject.archived && !senderProject.archived, '项目已归档', 409, 'PROJECT_ARCHIVED')
    const mailOnly = Boolean(opts.mailOnly || origMeta?.mailOnly)
    const contactActive = canContact(senderProject, replierProject) || canContact(replierProject, senderProject)
    ensure(mailOnly || contactActive, '项目联系授权已撤销', 403, 'CONTACT_REVOKED')
    if (opts.wake === true) {
      ensure(contactActive, '项目联系授权已撤销，无法唤醒对方', 403, 'CONTACT_REVOKED')
    }
    const saved = persistMail(hub, replierProject.id, senderProject.id, text, { replyTo: origId, mailOnly })
    return { msg: saved, replier: replierProject, sender: senderProject }
  })
  if (opts.wake === true) {
    return tryWakeRecipient(hub, replier, sender, msg, opts.fromTopic)
  }
  return msg
}

export const mailRoute: Route = ({ store, hub, method, url, body }) => {
  if (method === 'GET' && url.pathname === '/api/mail') {
    return listMail(store, url.searchParams.get('project') || undefined)
  }
  if (method !== 'POST') return
  const fromTopic = typeof body?.fromTopic === 'string' && body.fromTopic.trim() ? body.fromTopic.trim() : undefined
  if (url.pathname === '/api/mail') {
    return sendMail(hub, required(body.from), required(body.to), required(body.text, '内容', 8_192), {
      mailOnly: body.mailOnly === true,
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
