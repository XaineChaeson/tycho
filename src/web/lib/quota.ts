import type { Machine } from '../../contracts/api.ts'
import type { LoginStatus, QuotaEntry } from '../../modules/identity/groups.ts'
import { fmtDate, language, tr, type Language } from '../i18n.ts'

type Rec = Record<string, unknown>

export type QuotaMeterRow = {
  label: string
  pct: number
  remainingPct: number
  displayText: string
  resetText?: string
  resetExact?: string
}

export type QuotaFormatOptions = {
  now?: number
  lang?: Language
  compact?: boolean
  fmtDateFn?: (value: number | string) => string
}

export type QuotaTimeLabel = { text: string; exact?: string }

export type QuotaMemberMachine = {
  node: string
  nodeName: string
  online: boolean
  status: LoginStatus
  updatedAt?: number
}

export type DeduplicatedQuotaCard = {
  groupKey: string
  identified: boolean
  winner: QuotaEntry
  members: QuotaMemberMachine[]
  sharedNodes: QuotaMemberMachine[]
}

type NodeLookup = Pick<Machine, 'id' | 'name' | 'online'>

const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export function parseQuotaTimestamp(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v > 1e12 ? v : v > 1e9 ? v * 1000 : v
  }
  if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v.trim())
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatClock(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatMonthDay(d: Date, lang: Language): string {
  if (lang === 'en') {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d)
  }
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

function formatWeekday(d: Date, lang: Language): string {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'zh-CN', { weekday: 'short' }).format(d)
}

function formatTzSuffix(d: Date): string {
  const offsetMins = -d.getTimezoneOffset()
  const sign = offsetMins >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMins)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  return m ? `GMT${sign}${h}:${pad2(m)}` : `GMT${sign}${h}`
}

function calendarDayDiff(from: Date, to: Date): number {
  const a = new Date(from.getFullYear(), from.getMonth(), from.getDate()).getTime()
  const b = new Date(to.getFullYear(), to.getMonth(), to.getDate()).getTime()
  return Math.round((b - a) / DAY_MS)
}

export function formatQuotaReset(raw: unknown, opts: QuotaFormatOptions = {}): QuotaTimeLabel | undefined {
  const ms = parseQuotaTimestamp(raw)
  if (ms === null) {
    if (typeof raw === 'string' && raw.trim()) return { text: raw.trim() }
    return undefined
  }
  const lang = opts.lang ?? language
  const now = opts.now ?? Date.now()
  const compact = opts.compact ?? false
  const fmtDateFn = opts.fmtDateFn ?? ((v: number | string) => fmtDate(v, lang))
  const target = new Date(ms)
  const nowDate = new Date(now)
  const exact = `${fmtDateFn(ms)} (${formatTzSuffix(target)})`
  const diffMs = ms - now

  if (diffMs <= 0) {
    return { text: lang === 'en' ? 'Resets soon' : '即将重置', exact }
  }
  if (diffMs < MINUTE_MS) {
    return { text: lang === 'en' ? 'Resets in <1m' : '不到 1 分钟后重置', exact }
  }
  const hhmm = formatClock(target)
  const totalMins = Math.round(diffMs / MINUTE_MS)
  if (totalMins < 60) {
    const mins = Math.max(1, totalMins)
    const rel = lang === 'en' ? `Resets in ${mins}m` : `${mins} 分钟后重置`
    return { text: compact ? rel : `${rel} · ${hhmm}`, exact }
  }
  if (totalMins < 24 * 60) {
    const h = Math.floor(totalMins / 60)
    const m = totalMins % 60
    const rel =
      lang === 'en'
        ? (m > 0 ? `Resets in ${h}h ${m}m` : `Resets in ${h}h`)
        : (m > 0 ? `${h} 小时 ${m} 分后重置` : `${h} 小时后重置`)
    if (compact) return { text: rel, exact }
    const dayDelta = calendarDayDiff(nowDate, target)
    const dayLabel =
      dayDelta === 0
        ? (lang === 'en' ? `today ${hhmm}` : `今日 ${hhmm}`)
        : dayDelta === 1
          ? (lang === 'en' ? `tomorrow ${hhmm}` : `明日 ${hhmm}`)
          : `${formatMonthDay(target, lang)} ${hhmm}`
    return { text: `${rel} · ${dayLabel}`, exact }
  }
  const days = Math.max(1, Math.round(diffMs / DAY_MS))
  const monthDay = formatMonthDay(target, lang)
  const weekday = formatWeekday(target, lang)
  if (days <= 7) {
    if (lang === 'en') {
      const text = compact
        ? `Resets in ${days}d · ${weekday} ${hhmm}`
        : `Resets in ${days}d · ${monthDay} (${weekday}) ${hhmm}`
      return { text, exact }
    }
    const text = compact
      ? `${days} 天后重置 · ${weekday} ${hhmm}`
      : `${days} 天后重置 · ${monthDay} ${weekday} ${hhmm}`
    return { text, exact }
  }
  const sameYear = target.getFullYear() === nowDate.getFullYear()
  if (lang === 'en') {
    const datePart = sameYear ? monthDay : `${monthDay}, ${target.getFullYear()}`
    return { text: `Resets ${datePart}, ${hhmm}`, exact }
  }
  const datePart = sameYear ? monthDay : `${target.getFullYear()}年${monthDay}`
  return { text: `${datePart} ${hhmm} 重置`, exact }
}

export function formatQuotaUpdated(
  raw: unknown,
  opts: Omit<QuotaFormatOptions, 'compact'> = {},
): QuotaTimeLabel | undefined {
  const ms = parseQuotaTimestamp(raw)
  if (ms === null) return undefined
  const lang = opts.lang ?? language
  const now = opts.now ?? Date.now()
  const fmtDateFn = opts.fmtDateFn ?? ((v: number | string) => fmtDate(v, lang))
  const target = new Date(ms)
  const exact = `${fmtDateFn(ms)} (${formatTzSuffix(target)})`
  const diffMs = Math.max(0, now - ms)

  if (diffMs < MINUTE_MS) {
    return { text: lang === 'en' ? 'Updated just now' : '刚刚更新', exact }
  }
  if (diffMs < HOUR_MS) {
    const m = Math.max(1, Math.floor(diffMs / MINUTE_MS))
    return { text: lang === 'en' ? `Updated ${m}m ago` : `${m} 分钟前更新`, exact }
  }
  if (diffMs < DAY_MS) {
    const h = Math.max(1, Math.floor(diffMs / HOUR_MS))
    return { text: lang === 'en' ? `Updated ${h}h ago` : `${h} 小时前更新`, exact }
  }
  const days = Math.floor(diffMs / DAY_MS)
  if (days <= 7) {
    return { text: lang === 'en' ? `Updated ${days}d ago` : `${days} 天前更新`, exact }
  }
  const monthDay = formatMonthDay(target, lang)
  const hhmm = formatClock(target)
  return {
    text: lang === 'en' ? `Updated ${monthDay}, ${hhmm}` : `更新于 ${monthDay} ${hhmm}`,
    exact,
  }
}

const fmtDuration = (m: unknown) =>
  typeof m !== 'number' || !Number.isFinite(m) || m <= 0
    ? ''
    : m % 1440 === 0
      ? `${m / 1440}d`
      : m % 60 === 0
        ? `${m / 60}h`
        : `${Math.round(m)}m`

function fmtWindow(w: Rec, fallback?: string): string {
  const used = w.usedPercent ?? w.used_percent
  const rem = w.remainingPercent ?? w.remaining_percent
  const pct = typeof used === 'number' ? used : typeof rem === 'number' ? 100 - rem : undefined
  const dur = fmtDuration(w.windowDurationMins ?? w.window_duration_mins)
  const rst = formatQuotaReset(w.resetsAt ?? w.resets_at, { compact: true })
  return [
    dur || fallback || '',
    pct !== undefined ? tr('已用 {0}%', Math.round(pct)) : '',
    rst?.text ?? '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function fmtCredits(c: Rec): string {
  if (c.unlimited === true) return tr('无限额度')
  const bal = c.balance ?? c.remaining ?? c.credits
  if (bal !== undefined && bal !== null && bal !== '') return tr('余额 {0}', String(bal))
  return c.hasCredits === false || c.has_credits === false ? '' : fmtFlat(c, 1).join(' · ')
}

function fmtLimitObj(obj: Rec, prefix?: string): string[] {
  const name =
    typeof obj.limitName === 'string'
      ? obj.limitName
      : typeof obj.limit_name === 'string'
        ? obj.limit_name
        : prefix
  const head = name ? `${name}: ` : ''
  const out: string[] = []
  const plan = obj.planType ?? obj.plan_type ?? obj.plan
  if (typeof plan === 'string' && plan) out.push(head + tr('方案 {0}', plan))
  if (isObj(obj.primary)) {
    const s = fmtWindow(obj.primary, 'primary')
    if (s) out.push(head + s)
  }
  if (isObj(obj.secondary)) {
    const s = fmtWindow(obj.secondary, 'secondary')
    if (s) out.push(head + s)
  }
  if (isObj(obj.credits)) {
    const s = fmtCredits(obj.credits)
    if (s) out.push(head + s)
  }
  if (
    !out.length &&
    (obj.usedPercent !== undefined ||
      obj.used_percent !== undefined ||
      obj.remainingPercent !== undefined ||
      obj.remaining_percent !== undefined)
  ) {
    const s = fmtWindow(obj, name)
    if (s) out.push(s)
  }
  return out
}

function fmtFlat(val: unknown, depth = 0): string[] {
  if (val === null || val === undefined || depth > 4) return []
  if (typeof val === 'string') return val.trim() ? [val.trim()] : []
  if (typeof val === 'number' || typeof val === 'boolean') return [String(val)]
  if (Array.isArray(val)) return val.flatMap((x) => fmtFlat(x, depth + 1))
  if (!isObj(val)) return []
  const structured = fmtLimitObj(val)
  if (structured.length) return structured
  const out: string[] = []
  for (const [k, v] of Object.entries(val)) {
    if (v === null || v === undefined || v === '') continue
    if (typeof v === 'number' && /(?:percent|_pct)$/i.test(k)) {
      out.push(`${k}: ${Math.round(v)}%`)
      continue
    }
    if (/(?:resets?At|resets?_at|updatedAt|updated_at)$/i.test(k)) {
      const label = /updated/i.test(k)
        ? formatQuotaUpdated(v)
        : formatQuotaReset(v, { compact: true })
      if (label?.text) out.push(label.text)
      continue
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out.push(`${k}: ${v}`)
      continue
    }
    out.push(...fmtFlat(v, depth + 1).map((l) => (l.includes(':') ? l : `${k}: ${l}`)))
  }
  return out
}

export function formatQuotaDetails(usage: unknown): string[] {
  if (!isObj(usage)) return fmtFlat(usage)
  const lines: string[] = []
  const byId = isObj(usage.rateLimitsByLimitId) ? usage.rateLimitsByLimitId : undefined
  const primary = isObj(usage.rateLimits) ? usage.rateLimits : undefined
  const primaryId = primary && typeof primary.limitId === 'string' ? primary.limitId : undefined
  if (primary) lines.push(...fmtLimitObj(primary))
  if (byId) {
    for (const [id, val] of Object.entries(byId)) {
      if (id === primaryId && primary && isObj(val)) {
        for (const item of fmtLimitObj(val, id)) if (!lines.some((x) => x.startsWith(item))) lines.push(item)
      } else {
        lines.push(...(isObj(val) ? fmtLimitObj(val, id) : fmtFlat(val, 1)))
      }
    }
  }
  if (isObj(usage.rateLimitResetCredits)) {
    const c = fmtCredits(usage.rateLimitResetCredits)
    if (c) lines.push(c)
  }
  for (const [k, v] of Object.entries(usage)) {
    if (['rateLimits', 'rateLimitsByLimitId', 'rateLimitResetCredits'].includes(k) || v === null || v === undefined) {
      continue
    }
    if (k === 'credits' && isObj(v)) {
      const c = fmtCredits(v)
      if (c) lines.push(c)
    } else {
      lines.push(...fmtFlat({ [k]: v }, 1))
    }
  }
  return [...new Set(lines.filter(Boolean))]
}

export function extractQuotaMeters(
  usage: unknown,
  trFn: (k: any, ...a: Array<string | number>) => string = tr,
  fmtDateFn: (v: number | string) => string = fmtDate,
  opts?: Omit<QuotaFormatOptions, 'fmtDateFn'>,
): { meters: QuotaMeterRow[]; notes: string[] } {
  const meters: QuotaMeterRow[] = []
  const notes: string[] = []
  if (!isObj(usage)) return { meters, notes }

  const pushWin = (w: Rec, prefix: string, fb: string) => {
    const rRem =
      typeof w.remainingPercent === 'number'
        ? w.remainingPercent
        : typeof w.remaining_percent === 'number'
          ? w.remaining_percent
          : typeof w.remaining_fraction === 'number'
            ? w.remaining_fraction * 100
            : undefined
    const rUsed =
      typeof w.usedPercent === 'number'
        ? w.usedPercent
        : typeof w.used_percent === 'number'
          ? w.used_percent
          : undefined
    if (rRem === undefined && rUsed === undefined) return
    const rem = Math.max(0, Math.min(100, Math.round(rRem ?? 100 - rUsed!)))
    const rst = formatQuotaReset(w.resetsAt ?? w.resets_at, { ...opts, fmtDateFn })
    meters.push({
      label: [prefix, fmtDuration(w.windowDurationMins ?? w.window_duration_mins) || fb]
        .filter(Boolean)
        .join(' · '),
      pct: rem,
      remainingPct: rem,
      displayText: trFn('剩余 {0}%', rem),
      resetText: rst?.text,
      resetExact: rst?.exact,
    })
  }

  const visit = (o: Rec, fb = '') => {
    const name =
      typeof o.limitName === 'string'
        ? o.limitName
        : typeof o.limit_name === 'string'
          ? o.limit_name
          : fb
    const plan = o.planType ?? o.plan_type ?? o.plan
    if (typeof plan === 'string' && plan) notes.push([name, trFn('方案 {0}', plan)].filter(Boolean).join(': '))
    if (isObj(o.primary)) pushWin(o.primary, name, '5h')
    if (isObj(o.secondary)) pushWin(o.secondary, name, '7d')
    if (isObj(o.credits)) {
      if (o.credits.unlimited === true) notes.push(trFn('无限额度'))
      else if (o.credits.balance != null) notes.push(trFn('余额 {0}', String(o.credits.balance)))
    }
    if (!isObj(o.primary) && !isObj(o.secondary)) pushWin(o, name, '')
  }

  const primary = isObj(usage.rateLimits) ? usage.rateLimits : undefined
  const pid = primary && typeof primary.limitId === 'string' ? primary.limitId : undefined
  if (primary) visit(primary)
  if (isObj(usage.rateLimitsByLimitId)) {
    for (const [id, v] of Object.entries(usage.rateLimitsByLimitId)) {
      if (!(id === pid && primary) && isObj(v)) visit(v, id)
    }
  }
  return { meters, notes: [...new Set(notes)] }
}

function countQuotaMeters(usage: unknown): number {
  return extractQuotaMeters(usage).meters.length
}

export function normalizeIdentity(value?: string): string {
  return (value ?? '').trim().toLowerCase()
}

function statusRank(status?: LoginStatus): number {
  if (status === 'confirmed') return 2
  if (status === 'quota_only') return 1
  return 0
}

function compareWinner(a: QuotaEntry, b: QuotaEntry): number {
  const aMeters = countQuotaMeters(a.usage)
  const bMeters = countQuotaMeters(b.usage)
  const aHas = aMeters > 0 ? 1 : 0
  const bHas = bMeters > 0 ? 1 : 0
  if (aHas !== bHas) return bHas - aHas
  const aOnline = a.online ? 1 : 0
  const bOnline = b.online ? 1 : 0
  if (aOnline !== bOnline) return bOnline - aOnline
  const aRank = statusRank(a.status)
  const bRank = statusRank(b.status)
  if (aRank !== bRank) return bRank - aRank
  const aUpdated = a.updatedAt ?? 0
  const bUpdated = b.updatedAt ?? 0
  if (aUpdated !== bUpdated) return bUpdated - aUpdated
  if (aMeters !== bMeters) return bMeters - aMeters
  return a.nodeName.localeCompare(b.nodeName)
}

function isQuotaEligible(q: QuotaEntry): boolean {
  return Boolean(q.plan || (q.usage && Object.keys(q.usage).length > 0))
}

export function dedupeQuotaEntries(
  items: ReadonlyArray<QuotaEntry>,
  nodes?: ReadonlyArray<NodeLookup>,
): DeduplicatedQuotaCard[] {
  const nodeMap = nodes ? new Map(nodes.map((n) => [n.id, n])) : null
  const buckets = new Map<string, { identified: boolean; entries: QuotaEntry[] }>()

  for (const raw of items) {
    if (!isQuotaEligible(raw)) continue
    const liveNode = nodeMap?.get(raw.node)
    const entry: QuotaEntry = liveNode
      ? {
          ...raw,
          nodeName: raw.nodeName || liveNode.name,
          online: liveNode.online,
        }
      : raw
    const driverKey = (entry.adapter || entry.driver || '').trim().toLowerCase()
    const identityKey = normalizeIdentity(entry.identity || entry.account)
    const identified = Boolean(identityKey)
    const groupKey = identified
      ? `acct::${driverKey}::${identityKey}`
      : `node::${driverKey}::${entry.node}::${entry.driver}`
    const bucket = buckets.get(groupKey)
    if (bucket) bucket.entries.push(entry)
    else buckets.set(groupKey, { identified, entries: [entry] })
  }

  const cards: DeduplicatedQuotaCard[] = []
  for (const [groupKey, bucket] of buckets) {
    const sorted = [...bucket.entries].sort(compareWinner)
    const best = sorted[0]!
    const fallbackPlan = best.plan || sorted.find((e) => e.plan)?.plan
    const fallbackAccount = best.account || sorted.find((e) => e.account)?.account
    const winner: QuotaEntry = {
      ...best,
      ...(fallbackPlan ? { plan: fallbackPlan } : {}),
      ...(fallbackAccount ? { account: fallbackAccount } : {}),
    }

    const byNode = new Map<string, QuotaMemberMachine>()
    for (const e of sorted) {
      const prev = byNode.get(e.node)
      if (
        !prev ||
        (e.online && !prev.online) ||
        (e.updatedAt ?? 0) > (prev.updatedAt ?? 0)
      ) {
        byNode.set(e.node, {
          node: e.node,
          nodeName: e.nodeName,
          online: e.online,
          status: e.status,
          updatedAt: e.updatedAt,
        })
      }
    }

    const members = [...byNode.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      return a.nodeName.localeCompare(b.nodeName)
    })

    cards.push({
      groupKey,
      identified: bucket.identified,
      winner,
      members,
      sharedNodes: members,
    })
  }

  cards.sort((a, b) => {
    const aDriver = a.winner.label || a.winner.driver
    const bDriver = b.winner.label || b.winner.driver
    const byDriver = aDriver.localeCompare(bDriver)
    if (byDriver !== 0) return byDriver
    const aName = a.winner.account || a.winner.nodeName
    const bName = b.winner.account || b.winner.nodeName
    return aName.localeCompare(bName)
  })

  return cards
}
