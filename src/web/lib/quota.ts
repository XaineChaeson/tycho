import { fmtDate, tr } from '../i18n.ts'

type Rec = Record<string, unknown>
const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const fmtReset = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? fmtDate(v > 1e12 ? v : v > 1e9 ? v * 1000 : v)
  : typeof v === 'string' && v.trim() ? (Number.isFinite(Date.parse(v)) ? fmtDate(v) : v.trim()) : ''
const fmtDuration = (m: unknown) =>
  typeof m !== 'number' || !Number.isFinite(m) || m <= 0 ? '' : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${Math.round(m)}m`

function fmtWindow(w: Rec, fallback?: string): string {
  const used = w.usedPercent ?? w.used_percent, rem = w.remainingPercent ?? w.remaining_percent
  const pct = typeof used === 'number' ? used : typeof rem === 'number' ? 100 - rem : undefined
  const dur = fmtDuration(w.windowDurationMins ?? w.window_duration_mins), rst = fmtReset(w.resetsAt ?? w.resets_at)
  return [dur || fallback || '', pct !== undefined ? tr('已用 {0}%', Math.round(pct)) : '', rst ? tr('重置于 {0}', rst) : ''].filter(Boolean).join(' · ')
}

function fmtCredits(c: Rec): string {
  if (c.unlimited === true) return tr('无限额度')
  const bal = c.balance ?? c.remaining ?? c.credits
  if (bal !== undefined && bal !== null && bal !== '') return tr('余额 {0}', String(bal))
  return c.hasCredits === false || c.has_credits === false ? '' : fmtFlat(c, 1).join(' · ')
}

function fmtLimitObj(obj: Rec, prefix?: string): string[] {
  const name = typeof obj.limitName === 'string' ? obj.limitName : typeof obj.limit_name === 'string' ? obj.limit_name : prefix
  const head = name ? `${name}: ` : '', out: string[] = [], plan = obj.planType ?? obj.plan_type ?? obj.plan
  if (typeof plan === 'string' && plan) out.push(head + tr('方案 {0}', plan))
  if (isObj(obj.primary)) { const s = fmtWindow(obj.primary, 'primary'); if (s) out.push(head + s) }
  if (isObj(obj.secondary)) { const s = fmtWindow(obj.secondary, 'secondary'); if (s) out.push(head + s) }
  if (isObj(obj.credits)) { const s = fmtCredits(obj.credits); if (s) out.push(head + s) }
  if (!out.length && (obj.usedPercent !== undefined || obj.used_percent !== undefined || obj.remainingPercent !== undefined || obj.remaining_percent !== undefined)) {
    const s = fmtWindow(obj, name); if (s) out.push(s)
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
    if (typeof v === 'number' && /(?:percent|_pct)$/i.test(k)) { out.push(`${k}: ${Math.round(v)}%`); continue }
    if (/(?:resets?At|resets?_at|updatedAt|updated_at)$/i.test(k)) { const d = fmtReset(v); if (d) out.push(tr('重置于 {0}', d)); continue }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') { out.push(`${k}: ${v}`); continue }
    out.push(...fmtFlat(v, depth + 1).map((l) => (l.includes(':') ? l : `${k}: ${l}`)))
  }
  return out
}

export function formatQuotaDetails(usage: unknown): string[] {
  if (!isObj(usage)) return fmtFlat(usage)
  const lines: string[] = [], byId = isObj(usage.rateLimitsByLimitId) ? usage.rateLimitsByLimitId : undefined
  const primary = isObj(usage.rateLimits) ? usage.rateLimits : undefined
  const primaryId = primary && typeof primary.limitId === 'string' ? primary.limitId : undefined
  if (primary) lines.push(...fmtLimitObj(primary))
  if (byId) {
    for (const [id, val] of Object.entries(byId)) {
      if (id === primaryId && primary && isObj(val)) {
        for (const item of fmtLimitObj(val, id)) if (!lines.some((x) => x.startsWith(item))) lines.push(item)
      } else lines.push(...(isObj(val) ? fmtLimitObj(val, id) : fmtFlat(val, 1)))
    }
  }
  if (isObj(usage.rateLimitResetCredits)) { const c = fmtCredits(usage.rateLimitResetCredits); if (c) lines.push(c) }
  for (const [k, v] of Object.entries(usage)) {
    if (['rateLimits', 'rateLimitsByLimitId', 'rateLimitResetCredits'].includes(k) || v === null || v === undefined) continue
    if (k === 'credits' && isObj(v)) { const c = fmtCredits(v); if (c) lines.push(c) }
    else lines.push(...fmtFlat({ [k]: v }, 1))
  }
  return [...new Set(lines.filter(Boolean))]
}
