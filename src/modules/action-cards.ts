import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { canonicalJson, type Hub } from '../host/hub.ts'
import type { Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'

const DEFAULT_TTL = 30 * 60_000
const SHORT_TTL = 15 * 60_000
const MAX_TTL = 7 * 24 * 60 * 60_000
const CARD_NS = 'action-card'

const ACTIVE_CARD_DEFS = {
  oauth_login_codex: ['登录 Codex 账号', 'accounts', 'global', SHORT_TTL],
  oauth_login_claude: ['登录 Claude 账号', 'accounts', 'global', SHORT_TTL],
  oauth_login_agy: ['登录 AGY 账号', 'accounts', 'global', SHORT_TTL],
  oauth_login_dsh: ['登录 DSH 账号', 'accounts', 'global', SHORT_TTL],
  admit_device_or_machine: ['准入新设备或机器', 'machines', 'global', SHORT_TTL],
  passphrase_manage: ['管理控制台口令', 'security', 'global', SHORT_TTL],
  wecom_secret_set: ['配置企业微信密钥', 'connections', 'project', SHORT_TTL],
  weixin_auth: ['授权微信连接', 'connections', 'project', SHORT_TTL],
  github_auth: ['授权 GitHub 连接', 'connections', 'project', SHORT_TTL],
  inbound_secret_set: ['设置入站 Webhook 密钥', 'connections', 'project', SHORT_TTL],
  inbound_key_rotate: ['轮换入站 Webhook 密钥', 'connections', 'project', SHORT_TTL],
  wiki_remote_push: ['推送知识库到远端 Git', 'wiki', 'project', DEFAULT_TTL],
  destructive_delete: ['确认高危删除操作', 'settings', 'project', SHORT_TTL],
  machine_retire_remap: ['下线机器并重映射任务', 'machines', 'global', DEFAULT_TTL],
  maintenance_cutover: ['执行系统维护切换', 'maintenance', 'global', SHORT_TTL],
} as const

// G-01: Managed API account creation/rotation targets retired from active catalog;
// kept non-enumerable in ACTION_CARD_SPECS so v73 migration & existing card cleanup remain intact.
const LEGACY_CARD_DEFS = {
  account_create_api_key: ['创建账号 API 密钥', 'accounts', 'global', SHORT_TTL],
  account_rotate_api_key: ['轮换账号 API 密钥', 'accounts', 'global', SHORT_TTL],
} as const

export const DISABLED_ACTION_CARD_KINDS = new Set<string>(Object.keys(LEGACY_CARD_DEFS))

export type ActiveActionCardKind = keyof typeof ACTIVE_CARD_DEFS
export type ActionCardKind = ActiveActionCardKind | keyof typeof LEGACY_CARD_DEFS
export type ActionCardStatus = 'open' | 'in_progress' | 'completed' | 'cancelled' | 'expired'
export type ActionCardSpec = {
  kind: ActionCardKind
  title: string
  page: string
  scope: 'project' | 'global'
  ttlMs: number
  disabled?: boolean
}
export type ActionCard = {
  id: string; kind: ActionCardKind; title: string; page: string; scope: 'project' | 'global'
  project?: string; actor: string; origin: string; reason: string; params: Record<string, unknown>
  status: ActionCardStatus; key?: string; createdAt: number; expiresAt: number
  startedAt?: number; startedBy?: string; completedAt?: number; completedBy?: string
  cancelledAt?: number; cancelledBy?: string; receiptSummary?: string
}

export const ACTION_CARD_KINDS = Object.keys(ACTIVE_CARD_DEFS) as ActiveActionCardKind[]
const cardSpecs = Object.fromEntries(
  ACTION_CARD_KINDS.map((kind) => {
    const [title, page, scope, ttlMs] = ACTIVE_CARD_DEFS[kind]
    return [kind, { kind, title, page, scope, ttlMs }]
  }),
) as Record<ActionCardKind, ActionCardSpec>
for (const kind of Object.keys(LEGACY_CARD_DEFS) as Array<keyof typeof LEGACY_CARD_DEFS>) {
  const [title, page, scope, ttlMs] = LEGACY_CARD_DEFS[kind]
  Object.defineProperty(cardSpecs, kind, {
    value: { kind, title, page, scope, ttlMs, disabled: true } satisfies ActionCardSpec,
    enumerable: false,
    configurable: true,
  })
}
export const ACTION_CARD_SPECS: Record<ActionCardKind, ActionCardSpec> = cardSpecs

export const CARD_ACTION_ALIASES: Record<string, ActionCardKind> = {
  'login.retry': 'oauth_login_codex',
  'wiki.vault.sync': 'wiki_remote_push',
  'wiki.vault.push': 'wiki_remote_push',
  'im.wecom.reconnect': 'wecom_secret_set',
}

export const SECRET_KEY_RE =
  /(?:secret|token|password|passwd|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|auth[_-]?key|aes[_-]?key|authorization|cookie|credential|(?:^|[_-])pem(?:$|[_-]))/i

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]'],
  [/\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]'],
  [/\bwhsec_[A-Za-z0-9+/=_-]{12,}\b/g, '[REDACTED]'],
  [/\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[REDACTED]:[REDACTED]@'],
  [/(\b(?:secret|token|password|passwd|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|webhook[_-]?secret|bot[_-]?secret|auth[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]'],
]

export const isSecretKey = (key: string) => SECRET_KEY_RE.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))
export const containsSecretValue = (text: string) => SECRET_PATTERNS.some(([re]) => ((re.lastIndex = 0), re.test(text)))
export const scrubSecrets = (text: string) => SECRET_PATTERNS.reduce((out, [re, rep]) => ((re.lastIndex = 0), out.replace(re, rep)), text)

export function sanitizeCardParams(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {}
  ensure(typeof input === 'object' && !Array.isArray(input), '操作卡参数无效')
  const clean = (val: unknown, depth: number): unknown => {
    ensure(depth <= 4, '操作卡参数层级过深')
    if (typeof val === 'string') return scrubSecrets(val.slice(0, 2000))
    if (typeof val === 'number' || typeof val === 'boolean' || val === null) return val
    if (Array.isArray(val)) return val.slice(0, 100).map((item) => clean(item, depth + 1))
    if (typeof val === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) if (!isSecretKey(k)) out[k] = clean(v, depth + 1)
      return out
    }
  }
  return clean(input, 0) as Record<string, unknown>
}

export function scrubLegacyPayload(value: unknown, maxDepth = 16): unknown {
  const clean = (val: unknown, depth: number): unknown => {
    if (depth > maxDepth) return '[TRUNCATED]'
    if (val === null || val === undefined || typeof val === 'number' || typeof val === 'boolean') return val
    if (typeof val === 'string') return scrubSecrets(val)
    if (Array.isArray(val)) return val.map((item) => clean(item, depth + 1))
    if (typeof val === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) if (!isSecretKey(k)) out[k] = clean(v, depth + 1)
      return out
    }
    return undefined
  }
  return clean(value, 0)
}

export function assertNoSecrets(value: unknown): void {
  if (typeof value === 'string') {
    ensure(!containsSecretValue(value), '提案中禁止包含明文密钥或令牌，请改用安全操作卡（Action Card）', 400, 'SECRET_NOT_ALLOWED')
  } else if (Array.isArray(value)) {
    for (const item of value) assertNoSecrets(item)
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      ensure(!isSecretKey(k), `字段「${k}」涉及密钥，禁止通过配置提案提交，请改用安全操作卡（Action Card）`, 400, 'SECRET_NOT_ALLOWED')
      assertNoSecrets(v)
    }
  }
}

export function resolveCardKind(raw: unknown): ActionCardKind {
  const input = required(raw, '操作卡类型', 128).trim()
  const mapped = CARD_ACTION_ALIASES[input] ?? input
  ensure(!DISABLED_ACTION_CARD_KINDS.has(mapped), '托管 API 账号的创建与轮换已停用，仅保留现有记录清理', 400, 'ACTION_CARD_DISABLED')
  ensure(Object.hasOwn(ACTION_CARD_SPECS, mapped), '未知的安全操作卡类型', 400, 'UNKNOWN_ACTION_CARD')
  return mapped as ActionCardKind
}

const saveCard = (store: Store, card: ActionCard) => store.putMeta(CARD_NS, card.id, card, card.project ?? 'global')
const cardView = ({ origin: _origin, ...card }: ActionCard) => card
const maybeExpire = (store: Store, card: ActionCard, now: number) =>
  (card.status === 'open' || card.status === 'in_progress') && now >= card.expiresAt ? saveCard(store, { ...card, status: 'expired' }) : card

function readAllCards(store: Store, project?: string): ActionCard[] {
  const rows = (
    project
      ? store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ? ORDER BY rowid DESC').all(CARD_NS, project)
      : store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? ORDER BY rowid DESC').all(CARD_NS)
  ) as Array<{ value_json: string }>
  return rows.map((row) => JSON.parse(row.value_json) as ActionCard)
}

export function listActionCards(store: Store, filter: { project?: string; status?: string; kind?: string; now?: number } = {}) {
  const now = filter.now ?? Date.now()
  return readAllCards(store, filter.project)
    .map((card) => maybeExpire(store, card, now))
    .filter((card) => (!filter.status || card.status === filter.status) && (!filter.kind || card.kind === filter.kind))
    .map(cardView)
}

export function createActionCard(
  hub: Hub,
  input: { kind: unknown; reason: unknown; project?: string; actor: string; origin: string; params?: unknown; idempotency_key?: unknown; ttl_ms?: unknown; now?: number },
) {
  const { store } = hub
  const kind = resolveCardKind(input.kind)
  const meta = ACTION_CARD_SPECS[kind]
  const reason = scrubSecrets(required(input.reason, '原因', 1500).trim())
  const params = sanitizeCardParams(input.params)
  const key = input.idempotency_key ? required(input.idempotency_key, '请求编号', 128) : undefined
  let ttlMs = meta.ttlMs
  if (input.ttl_ms !== undefined) {
    ensure(typeof input.ttl_ms === 'number' && Number.isFinite(input.ttl_ms) && input.ttl_ms >= 1 && input.ttl_ms <= MAX_TTL, '有效期无效', 400, 'INVALID_TTL')
    ttlMs = Math.floor(input.ttl_ms)
  }
  return store.write(() => {
    const project = input.project ? store.needProject(required(input.project, '项目')).id : undefined
    const now = input.now ?? Date.now()
    if (key) {
      const existing = readAllCards(store, project).find((c) => c.actor === input.actor && c.key === key)
      if (existing) {
        ensure(existing.kind === kind && existing.reason === reason && canonicalJson(existing.params) === canonicalJson(params), '请求编号已使用', 409, 'IDEMPOTENCY_CONFLICT')
        return cardView(maybeExpire(store, existing, now))
      }
    }
    const card: ActionCard = {
      id: uid(), kind, title: meta.title, page: meta.page, scope: project ? meta.scope : 'global',
      project, actor: input.actor, origin: input.origin, reason, params, status: 'open', key, createdAt: now, expiresAt: now + ttlMs,
    }
    saveCard(store, card); hub.changed()
    return cardView(card)
  })
}

function transitionCard(hub: Hub, id: string, now: number, apply: (card: ActionCard) => ActionCard) {
  const { store } = hub
  const cardId = required(id, '操作卡编号')
  const raw = store.getMeta<ActionCard>(CARD_NS, cardId)
  ensure(raw, '操作卡不存在', 404, 'NOT_FOUND')
  if ((raw.status === 'open' || raw.status === 'in_progress') && now >= raw.expiresAt) {
    store.write(() => saveCard(store, { ...raw, status: 'expired' }))
    throw new Fault('操作卡已过期', 409, 'ACTION_CARD_EXPIRED')
  }
  if (raw.status === 'expired') throw new Fault('操作卡已过期', 409, 'ACTION_CARD_EXPIRED')
  if (raw.status === 'completed' || raw.status === 'cancelled') throw new Fault('操作卡已结束', 409, 'ACTION_CARD_TERMINAL')
  return store.write(() => {
    const next = apply(store.getMeta<ActionCard>(CARD_NS, cardId)!)
    saveCard(store, next); hub.changed()
    return cardView(next)
  })
}

export const startActionCard = (hub: Hub, id: string, actor = 'owner', now = Date.now()) =>
  transitionCard(hub, id, now, (card) => {
    ensure(card.status === 'open', '操作卡已开始处理', 409, 'ACTION_CARD_INVALID_STATE')
    return { ...card, status: 'in_progress', startedAt: now, startedBy: actor }
  })

export const completeActionCard = (hub: Hub, id: string, opts: { receipt?: unknown; summary?: unknown; note?: unknown; actor?: string; now?: number } = {}) => {
  const now = opts.now ?? Date.now()
  return transitionCard(hub, id, now, (card) => {
    ensure(card.status === 'in_progress', '请先开始处理操作卡', 409, 'ACTION_CARD_INVALID_STATE')
    const raw = opts.receipt ?? opts.summary ?? opts.note
    const receiptSummary = typeof raw === 'string' && raw.trim() ? scrubSecrets(raw.trim().slice(0, 1500)) : `${card.title}已完成`
    return { ...card, status: 'completed', completedAt: now, completedBy: opts.actor ?? 'owner', receiptSummary }
  })
}

export const cancelActionCard = (hub: Hub, id: string, opts: { reason?: unknown; note?: unknown; actor?: string; now?: number } = {}) => {
  const now = opts.now ?? Date.now()
  return transitionCard(hub, id, now, (card) => {
    const raw = opts.reason ?? opts.note
    const receiptSummary = typeof raw === 'string' && raw.trim() ? scrubSecrets(raw.trim().slice(0, 1500)) : '已取消'
    return { ...card, status: 'cancelled', cancelledAt: now, cancelledBy: opts.actor ?? 'owner', receiptSummary }
  })
}

export const actionCardRoute: Route = ({ hub, store, method, url, body }) => {
  const path = url.pathname
  if (path === '/api/action-cards' && method === 'GET') {
    const q = url.searchParams
    return {
      items: listActionCards(store, { project: q.get('project') || undefined, status: q.get('status') || undefined, kind: q.get('kind') || undefined }),
      kinds: Object.values(ACTION_CARD_SPECS),
    }
  }
  if (method !== 'POST') return
  if (path === '/api/action-card') {
    return createActionCard(hub, { kind: body.kind ?? body.action_id, reason: body.reason, project: body.project, actor: 'owner', origin: 'owner', params: body.params, idempotency_key: body.idempotency_key, ttl_ms: body.ttl_ms })
  }
  if (path === '/api/action-card/start') return startActionCard(hub, body.id)
  if (path === '/api/action-card/complete') return completeActionCard(hub, body.id, { receipt: body.receipt, summary: body.summary, note: body.note })
  if (path === '/api/action-card/cancel') return cancelActionCard(hub, body.id, { reason: body.reason, note: body.note })
}
