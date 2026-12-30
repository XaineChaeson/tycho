import type { Entry } from '../../contracts/api.ts'
import { ensure, required } from '../../contracts/errors.ts'
import type { Change, Hub } from '../../host/hub.ts'
import type { Store } from '../../store/store.ts'
import { available, type Binding, type BotConfig, type GroupPolicy } from './core.ts'
import { sendAlert } from './dnd.ts'
import { wx } from './ilink.ts'
import { allowedGroupBindingProjects, allowedProjects, getSourceMeta, type Source } from './source-config.ts'

export const TURN_BROADCAST_NS = 'im-turn-broadcast'
const BROADCAST_CURSOR_NS = 'im-broadcast'
const MAX_ALERT_CHARS = 99_000

export type TurnBroadcastRecord = {
  kind: 'webhook' | 'schedule'
  runId: string
  fireId?: string
  sourceId?: string
  ruleId?: string
  projectId: string
  topicId: string
  title: string
  bindingIds: string[]
  urgent?: boolean
  answer?: string
  at: number
}

export function registerTurnBroadcast(store: Store, record: TurnBroadcastRecord): void {
  if (!record.bindingIds.length) return
  store.putMeta<TurnBroadcastRecord>(TURN_BROADCAST_NS, record.runId, record, record.projectId)
}

export function validateScheduleBroadcastGroups(hub: Hub, projectId: string, value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  ensure(Array.isArray(value) && value.length <= 50, '广播分组无效')
  const items = [...new Set(value.map((item) => required(item, '广播分组', 128).trim()))]
  if (!items.length) return undefined
  const { store } = hub
  const allowed = allowedGroupBindingProjects(store, [store.needProject(projectId).id])
  for (const gid of items) {
    const gb = store.getImBinding<Binding>(gid)
    ensure(gb && gb.group && allowed.has(gb.project) && available(hub, gb), '广播群绑定无效', 409)
  }
  return items
}

export type RetentionOptions = {
  now?: number
  seenTtlMs?: number
  fireTtlMs?: number
  outboxTtlMs?: number
  maxSeen?: number
  maxFires?: number
  maxOutbox?: number
}

export function pruneImRetention(hub: Hub, opts: RetentionOptions = {}) {
  if (hub.paused) return { seen: 0, fires: 0, outbox: 0, tokens: 0 }
  const { store } = hub
  const now = opts.now ?? Date.now()
  return store.write(() => {
    const prune = (table: string, col: string, cutoff: number, max: number, extra = '') => {
      const cond = extra ? `${extra} AND ${col} < ?` : `${col} < ?`
      const sub = extra
        ? `SELECT rowid FROM ${table} WHERE ${extra} ORDER BY rowid DESC LIMIT -1 OFFSET ?`
        : `SELECT rowid FROM ${table} ORDER BY rowid DESC LIMIT -1 OFFSET ?`
      return (
        Number(store.stmt(`DELETE FROM ${table} WHERE ${cond}`).run(cutoff).changes) +
        Number(store.stmt(`DELETE FROM ${table} WHERE rowid IN (${sub})`).run(max).changes)
      )
    }
    const seen = prune('im_seen', 'seen_at', now - (opts.seenTtlMs ?? 7 * 86_400_000), opts.maxSeen ?? 5_000)
    const fires = prune('im_fires', 'at', now - (opts.fireTtlMs ?? 30 * 86_400_000), opts.maxFires ?? 1_000)
    const outbox = prune(
      'im_outbox',
      'at',
      now - (opts.outboxTtlMs ?? 7 * 86_400_000),
      opts.maxOutbox ?? 500,
      "state IN ('sent', 'rejected', 'withdrawn')",
    )
    let tokens = 0
    const tokenRows = store
      .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'im-login-token'")
      .all() as Array<{ key: string; value_json: string }>
    for (const row of tokenRows) {
      let expired = true
      try {
        const rec = JSON.parse(row.value_json) as { used?: boolean; expires: number }
        expired = Boolean(rec.used) || now > rec.expires
      } catch {
        // corrupt token record
      }
      if (expired) {
        store.removeMeta('im-login-token', row.key)
        tokens++
      }
    }
    pruneTurnBroadcasts(store, now - (opts.fireTtlMs ?? 30 * 86_400_000))
    return { seen, fires, outbox, tokens }
  })
}

export function pruneTurnBroadcasts(store: Store, cutoffMs: number): number {
  let pruned = 0
  const rows = store
    .stmt('SELECT key, value_json FROM meta_kv WHERE namespace = ?')
    .all(TURN_BROADCAST_NS) as Array<{ key: string; value_json: string }>
  for (const row of rows) {
    let expired = true
    try {
      const rec = JSON.parse(row.value_json) as TurnBroadcastRecord
      expired = !Number.isFinite(rec.at) || rec.at < cutoffMs
    } catch {
      // remove corrupt records
    }
    if (expired) {
      store.removeMeta(TURN_BROADCAST_NS, row.key)
      pruned++
    }
  }
  return pruned
}

function isWatchedRunId(id: string | undefined): id is string {
  return Boolean(id && (id.startsWith('inbound-') || id.startsWith('timer:')))
}

function isTopicFatalError(entry: Pick<Entry, 'type' | 'id' | 'state'>): boolean {
  return entry.type === 'error' && (!entry.id || entry.state === 'fatal')
}

function isRelevantBroadcastEntry(entry: Pick<Entry, 'type' | 'id' | 'state'>): boolean {
  if (isTopicFatalError(entry)) return true
  return isWatchedRunId(entry.id) && ['answer', 'end', 'error', 'status'].includes(entry.type)
}

function clearTopicTurnBroadcasts(store: Store, topicId: string): void {
  const rows = store
    .stmt('SELECT key, value_json FROM meta_kv WHERE namespace = ?')
    .all(TURN_BROADCAST_NS) as Array<{ key: string; value_json: string }>
  for (const row of rows) {
    try {
      const rec = JSON.parse(row.value_json) as TurnBroadcastRecord
      if (rec.topicId === topicId) store.removeMeta(TURN_BROADCAST_NS, row.key)
    } catch {
      // ignore corrupt records; retention prunes them
    }
  }
}

function extractCleanAnswer(rec: TurnBroadcastRecord, raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (rec.kind === 'webhook' && rec.fireId && trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { tycho_receipt?: unknown; reply?: unknown }
      if (parsed?.tycho_receipt === rec.fireId && typeof parsed.reply === 'string' && parsed.reply.trim()) {
        return parsed.reply.trim()
      }
    } catch {
      // regular markdown/text answer
    }
  }
  return trimmed
}

function resolveLiveBindings(hub: Hub, rec: TurnBroadcastRecord): Binding[] {
  const { store } = hub
  const botId = store.getImChannel<BotConfig>('bot')?.id
  const wxId = wx(hub)?.id
  let liveGroupIds: string[] | undefined
  let allowedScope: Set<string>

  if (rec.kind === 'webhook') {
    const source = rec.sourceId ? store.getImSource<Source>(rec.sourceId) : undefined
    if (!source || source.mode !== 'session') return []
    const meta = getSourceMeta(store, source.id)
    if (meta?.enabled === false || meta?.pushFinal !== true || !meta.broadcastGroupIds?.length) return []
    liveGroupIds = meta.broadcastGroupIds
    allowedScope = allowedGroupBindingProjects(store, [rec.projectId, ...allowedProjects(source, meta)])
  } else {
    const rule = rec.ruleId ? store.getRule<{ id: string; project: string }>(rec.ruleId) : undefined
    if (!rule) return []
    const meta = store.getMeta<{ broadcastGroups?: string[]; pushResult?: boolean }>('rule-meta', rule.id)
    if (meta?.pushResult === false || !Array.isArray(meta?.broadcastGroups) || !meta.broadcastGroups.length) return []
    liveGroupIds = meta.broadcastGroups
    allowedScope = allowedGroupBindingProjects(store, [rec.projectId])
  }

  const liveSet = new Set(liveGroupIds)
  const out: Binding[] = []
  const seen = new Set<string>()
  for (const bid of rec.bindingIds) {
    if (seen.has(bid) || !liveSet.has(bid)) continue
    const b = store.getImBinding<Binding>(bid)
    if (!b || !b.group || !allowedScope.has(b.project)) continue
    if (b.bot !== (b.channel === 'weixin' ? wxId : botId) || !available(hub, b)) continue
    if (store.getMeta<GroupPolicy>('im-group-policy', b.id)?.enabled === false) continue
    out.push(b)
    seen.add(b.id)
  }
  return out
}

function processBroadcastEntry(hub: Hub, entry: Entry): void {
  const { store } = hub
  if (isTopicFatalError(entry)) {
    clearTopicTurnBroadcasts(store, entry.topic)
    return
  }
  if (!isWatchedRunId(entry.id) || !['answer', 'end', 'error', 'status'].includes(entry.type)) return
  const rec = store.getMeta<TurnBroadcastRecord>(TURN_BROADCAST_NS, entry.id)
  if (!rec || rec.topicId !== entry.topic) return

  if (entry.type === 'answer') {
    if (typeof entry.text === 'string' && entry.text.trim()) {
      store.putMeta<TurnBroadcastRecord>(TURN_BROADCAST_NS, rec.runId, { ...rec, answer: entry.text }, rec.projectId)
    }
    return
  }

  const isAbortStatus =
    entry.type === 'status' && ['failed', 'cancelled', 'unconfirmed'].includes(entry.state ?? '')
  const isTerminalAbort =
    entry.type === 'error' || isAbortStatus || (entry.type === 'end' && entry.state !== 'completed')
  if (isTerminalAbort) {
    store.removeMeta(TURN_BROADCAST_NS, rec.runId)
    return
  }

  if (entry.type !== 'end' || entry.state !== 'completed') return

  // Remove before sending so outbound delivery is strictly at-most-once.
  store.removeMeta(TURN_BROADCAST_NS, rec.runId)

  const rawAnswer =
    rec.answer ||
    store.findTopicAnswerById(rec.topicId, rec.runId)?.text ||
    (typeof entry.text === 'string' ? entry.text : '')
  const finalAnswer = extractCleanAnswer(rec, rawAnswer)
  if (!finalAnswer) return

  const bindings = resolveLiveBindings(hub, rec)
  if (!bindings.length) return

  const tag = rec.kind === 'webhook' ? 'Webhook 处理结果' : '定时任务结果'
  const prefix = `【${tag} · ${rec.title}】\n`
  const maxBody = MAX_ALERT_CHARS - prefix.length
  const body =
    finalAnswer.length > maxBody
      ? `${finalAnswer.slice(0, Math.max(0, maxBody))}\n…（内容过长已截断）`
      : finalAnswer
  const formatted = `${prefix}${body}`
  const targetParent = store.getProject(rec.projectId)?.parent

  for (const b of bindings) {
    const canUseSourceProject =
      b.project === rec.projectId || (b.group && Boolean(targetParent && b.project === targetParent))
    const alertProject = canUseSourceProject ? rec.projectId : b.project
    const alertTopic = canUseSourceProject ? rec.topicId : b.topic
    try {
      sendAlert(hub, alertProject, formatted, {
        id: `bcast:${rec.runId}:${b.id}`,
        topic: alertTopic,
        binding: b.id,
        urgent: rec.urgent === true,
      })
    } catch {
      // Keep remaining group deliveries isolated if one binding fails.
    }
  }
}

function hasPendingTurnBroadcasts(store: Store): boolean {
  return store.stmt('SELECT 1 FROM meta_kv WHERE namespace = ? LIMIT 1').get(TURN_BROADCAST_NS) !== undefined
}

export function replayTurnBroadcastEvents(hub: Hub): number {
  if (hub.paused) return 0
  const { store } = hub
  return store.write(() => {
    if (hub.paused) return 0
    const saved = store.getMeta<number>(BROADCAST_CURSOR_NS, 'seq')
    if (saved === undefined && !hasPendingTurnBroadcasts(store)) {
      store.putMeta(BROADCAST_CURSOR_NS, 'seq', hub.seq)
      return 0
    }
    const lastSeq = saved ?? 0
    const rows = store
      .stmt(
        `SELECT seq, topic_id, time, data_json FROM events
         WHERE seq > ?
           AND (
             ((event_id LIKE 'inbound-%' OR event_id LIKE 'timer:%') AND event_type IN ('answer', 'end', 'error', 'status'))
             OR (event_type = 'error' AND (event_id IS NULL OR event_id = '' OR state = 'fatal'))
           )
         ORDER BY seq ASC`,
      )
      .all(lastSeq) as Array<{ seq: number; topic_id: string; time: number; data_json: string }>
    for (const row of rows) {
      const entry: Entry = {
        ...JSON.parse(row.data_json),
        seq: Number(row.seq),
        time: Number(row.time),
        topic: String(row.topic_id),
      }
      processBroadcastEntry(hub, entry)
    }
    const head = hub.seq
    if (saved === undefined || head > lastSeq) {
      store.putMeta(BROADCAST_CURSOR_NS, 'seq', head)
    }
    return rows.length
  })
}

export function attachTurnBroadcast(hub: Hub): () => void {
  const { store } = hub
  replayTurnBroadcastEvents(hub)
  const onChange = (change: Change) => {
    if (hub.paused || change.type !== 'entry') return
    const entry = change.entry
    if (!isRelevantBroadcastEntry(entry)) return
    store.write(() => {
      if (hub.paused) return
      processBroadcastEntry(hub, entry)
      const prev = store.getMeta<number>(BROADCAST_CURSOR_NS, 'seq') ?? 0
      if (entry.seq > prev) store.putMeta(BROADCAST_CURSOR_NS, 'seq', entry.seq)
    })
  }
  hub.listeners.add(onChange)
  return () => {
    hub.listeners.delete(onChange)
  }
}
