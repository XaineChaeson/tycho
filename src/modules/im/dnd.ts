import { Fault, ensure, required, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Store } from '../../store/store.ts'
import { alert, available, destination, getChannelToggles, projectAvailable, type Binding, type ImChannel } from './core.ts'
import { wx } from './ilink.ts'

export type DndConfig = {
  enabled: boolean; start: string; end: string
  utcOffsetMinutes?: number; tz?: string; digestWindowMs?: number; allowUrgent?: boolean
}
export type DigestItem = { id: string; text: string; at: number }
export type DigestBucket = { key: string; project: string; topic: string; binding: string; firstAt: number; flushAt: number; items: DigestItem[] }
export type SendAlertOptions = { id?: string; topic?: string; binding?: string; urgent?: boolean; now?: number; digest?: boolean }
export type SendAlertResult = { id: string; delivered: boolean; deferred?: boolean; urgent?: boolean; suppressed?: boolean; reason?: string; code?: string; duplicate?: boolean; queuedCount?: number }

const DEFAULT_DND: DndConfig = { enabled: false, start: '22:00', end: '08:00', utcOffsetMinutes: 0, digestWindowMs: 0, allowUrgent: true }
const MAX_DIGEST_ITEMS = 50
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const OFFSET_RE = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i

export function parseClock(clock: string): number {
  const m = CLOCK_RE.exec(required(clock, '免打扰时间', 16).trim())
  ensure(m, '时间格式需为 HH:MM', 400, 'INVALID_TIME')
  return Number(m[1]) * 60 + Number(m[2])
}

export function parseUtcOffsetMinutes(tz?: string, utcOffsetMinutes?: number): number | undefined {
  if (utcOffsetMinutes !== undefined) {
    ensure(typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes) && utcOffsetMinutes >= -720 && utcOffsetMinutes <= 840, 'UTC 偏移量需在 -720 到 840 分钟之间', 400, 'INVALID_UTC_OFFSET')
    return Math.trunc(utcOffsetMinutes)
  }
  if (!tz) return 0
  const trimmed = tz.trim()
  if (trimmed === 'UTC' || trimmed === 'Z' || trimmed === 'GMT') return 0
  const m = OFFSET_RE.exec(trimmed)
  if (m) {
    const total = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? '0'))
    ensure(Number(m[2]) <= 14 && Number(m[3] ?? '0') < 60 && total >= -720 && total <= 840, 'UTC 偏移量无效', 400, 'INVALID_UTC_OFFSET')
    return total
  }
  try { new Intl.DateTimeFormat('en-GB', { timeZone: trimmed }); return undefined }
  catch { throw new Fault('时区或 UTC 偏移量无效', 400, 'INVALID_TIMEZONE') }
}

function localMinutesOfDay(nowMs: number, cfg: DndConfig): number {
  const offset = parseUtcOffsetMinutes(cfg.tz, cfg.utcOffsetMinutes)
  if (offset !== undefined) {
    const shifted = new Date(nowMs + offset * 60_000)
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  }
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(nowMs))
  return (Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24) * 60 + Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
}

export function isQuietTime(cfg: DndConfig, nowMs = Date.now()): boolean {
  if (!cfg.enabled) return false
  const start = parseClock(cfg.start), end = parseClock(cfg.end)
  if (start === end) return false
  const cur = localMinutesOfDay(nowMs, cfg)
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

export function getDndConfig(store: Store, projectId?: string): DndConfig {
  const project = projectId ? store.getProject(projectId) : undefined
  const parent = project?.parent ? store.getProject(project.parent) : undefined
  const saved =
    (projectId ? store.getMeta<Partial<DndConfig>>('im-dnd', projectId) : undefined) ??
    (parent && !parent.archived ? store.getMeta<Partial<DndConfig>>('im-dnd', parent.id) : undefined) ??
    store.getMeta<Partial<DndConfig>>('im-dnd', 'global')
  return { ...DEFAULT_DND, ...(saved ?? {}), start: saved?.start ?? DEFAULT_DND.start, end: saved?.end ?? DEFAULT_DND.end, allowUrgent: saved?.allowUrgent ?? true, digestWindowMs: saved?.digestWindowMs ?? 0 }
}

export function setDndConfig(store: Store, target: string, patch: Partial<DndConfig>): DndConfig {
  const key = target === 'global' ? 'global' : store.needProject(required(target, '项目编号')).id
  const cur = getDndConfig(store, key === 'global' ? undefined : key)
  const next: DndConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    start: patch.start !== undefined ? (parseClock(patch.start), patch.start.trim()) : cur.start,
    end: patch.end !== undefined ? (parseClock(patch.end), patch.end.trim()) : cur.end,
    allowUrgent: patch.allowUrgent !== undefined ? Boolean(patch.allowUrgent) : cur.allowUrgent,
  }
  if (patch.utcOffsetMinutes !== undefined) next.utcOffsetMinutes = parseUtcOffsetMinutes(undefined, patch.utcOffsetMinutes)
  else if (patch.tz !== undefined) { next.tz = required(patch.tz, '时区', 128).trim(); parseUtcOffsetMinutes(next.tz, undefined) }
  else { if (cur.utcOffsetMinutes !== undefined) next.utcOffsetMinutes = cur.utcOffsetMinutes; if (cur.tz !== undefined) next.tz = cur.tz }
  if (patch.digestWindowMs !== undefined) {
    ensure(typeof patch.digestWindowMs === 'number' && Number.isFinite(patch.digestWindowMs) && patch.digestWindowMs >= 0 && patch.digestWindowMs <= 86_400_000, '摘要聚合窗口无效')
    next.digestWindowMs = Math.trunc(patch.digestWindowMs)
  } else next.digestWindowMs = cur.digestWindowMs ?? 0
  store.putMeta('im-dnd', key, next, key === 'global' ? '' : key)
  return next
}

export function listDigestBuckets(store: Store, projectId?: string): DigestBucket[] {
  const rows = (projectId
    ? store.stmt("SELECT value_json FROM meta_kv WHERE namespace = 'im-digest' AND scope = ? ORDER BY rowid").all(projectId)
    : store.stmt("SELECT value_json FROM meta_kv WHERE namespace = 'im-digest' ORDER BY rowid").all()) as Array<{ value_json: string }>
  return rows.map((r) => JSON.parse(r.value_json) as DigestBucket)
}

function resolveAlertBinding(hub: Hub, projectId: string, opts?: SendAlertOptions): Binding {
  if (opts?.topic || opts?.binding) return destination(hub, opts?.topic ?? '', projectId, opts?.binding)
  const bot = hub.store.getImChannel<{ id: string }>('bot')
  const matches = hub.store.listImBindings<Binding>().filter(
    (b) => b.project === projectId && b.bot === (b.channel === 'weixin' ? wx(hub)?.id : bot?.id) && available(hub, b),
  )
  ensure(matches.length === 1, '请选择一个有效的消息目标', 409)
  return matches[0]!
}

export function sendAlert(hub: Hub, projectId: string, text: string, opts: SendAlertOptions = {}): SendAlertResult {
  ensure(!hub.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
  const { store } = hub
  const project = store.needProject(required(projectId, '项目编号')).id
  const body = required(text, '报警正文', 100_000)
  const id = opts.id ? required(opts.id, '报警编号', 256) : uid()
  const now = opts.now ?? Date.now(), urgent = opts.urgent === true
  const binding = resolveAlertBinding(hub, project, opts)
  const alertTopic = (opts.topic !== undefined ? opts.topic : binding.project === project ? binding.topic : '') ?? ''
  const channel: ImChannel = binding.channel ?? 'wecom'
  if (!getChannelToggles(store, channel).notify) return { id, delivered: false, suppressed: true, reason: 'notify_disabled' }

  const dnd = getDndConfig(store, project)
  const quiet = isQuietTime(dnd, now), bypass = urgent && dnd.allowUrgent !== false, windowMs = dnd.digestWindowMs ?? 0
  const deferQuiet = quiet && !bypass
  const deferDigest = !deferQuiet && !bypass && (opts.digest === true || (opts.digest !== false && windowMs > 0))
  if (deferQuiet || deferDigest) {
    const key = `${project}:${binding.id}`
    const queuedCount = store.write(() => {
      const cur = store.getMeta<DigestBucket>('im-digest', key)
      const items = cur ? [...cur.items] : []
      if (!items.some((item) => item.id === id)) {
        items.push({ id, text: body, at: now })
        if (items.length > MAX_DIGEST_ITEMS) items.splice(0, items.length - MAX_DIGEST_ITEMS)
      }
      const firstAt = cur?.firstAt ?? now
      store.putMeta('im-digest', key, { key, project, topic: alertTopic, binding: binding.id, firstAt, flushAt: deferDigest ? firstAt + Math.max(windowMs, 1) : firstAt, items }, project)
      return items.length
    })
    return { id, delivered: false, deferred: true, reason: deferQuiet ? 'quiet_hours' : 'digest_window', queuedCount }
  }
  const res = alert(hub, { id, project, topic: alertTopic, binding: binding.id, text: body })
  if ('suppressed' in res && res.suppressed) return { id, delivered: false, suppressed: true, reason: res.reason }
  return { id, delivered: true, urgent: urgent || undefined, code: res.code, duplicate: res.duplicate }
}

export function flushDigests(hub: Hub, now = Date.now(), projectId?: string, force = false): number {
  if (hub.paused) return 0
  const { store } = hub
  let flushed = 0
  for (const bucket of listDigestBuckets(store, projectId)) {
    if (!bucket.items.length) { store.removeMeta('im-digest', bucket.key); continue }
    const dnd = getDndConfig(store, bucket.project)
    if (!force && (isQuietTime(dnd, now) || now < bucket.flushAt)) continue
    const summary = bucket.items.length === 1
      ? bucket.items[0]!.text
      : `【消息摘要 · ${bucket.items.length} 条】\n` + bucket.items.map((item, i) => `${i + 1}. ${item.text}`).join('\n')
    try {
      store.write(() => {
        if (hub.paused) return
        const binding = store.getImBinding<Binding>(bucket.binding)
        if (!binding || !available(hub, binding) || !projectAvailable(hub, bucket.project)) { store.removeMeta('im-digest', bucket.key); return }
        alert(hub, { id: `digest:${bucket.key}:${bucket.firstAt}:${bucket.items.length}`, project: bucket.project, topic: bucket.topic || binding.topic || '', binding: binding.id, text: summary })
        store.removeMeta('im-digest', bucket.key)
        flushed++
      })
    } catch { /* keep bucket if binding is temporarily unavailable */ }
  }
  return flushed
}
