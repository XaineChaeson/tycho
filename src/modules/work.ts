import type { Entry } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Change, Hub } from '../host/hub.ts'
import type { Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { registerTurnBroadcast } from './im/broadcast.ts'
import { mailRoute } from './mail.ts'
import {
  attachHandoff,
  changeWork,
  claimWork,
  dismissHandoff,
  effective,
  forceRecover,
  getWork,
  handoffToTycho,
  listIncomingHandoffs,
  listWork,
  releaseWork,
  saveProgress,
  type IncomingHandoff,
  type Note,
  type Work,
  type WorkChange,
} from './work-items.ts'
import {
  MAX_PROJECTIONS_PER_RULE,
  MAX_PROJECTIONS_TOTAL,
  MAX_PROJECTION_WINDOW_MS,
  computeNextAfter,
  getRule,
  hydrateRule,
  inferRuleKind,
  listRules,
  nextRuns,
  projectUpcoming,
  resolveTarget,
  saveRule,
  saveRuleRecord,
  scheduledSettings,
  type Fire,
  type Rule,
  type RuleKind,
  type RuleSource,
} from './work-schedules.ts'

export * from './mail.ts'
export {
  MAX_PROJECTIONS_PER_RULE,
  MAX_PROJECTIONS_TOTAL,
  MAX_PROJECTION_WINDOW_MS,
  attachHandoff,
  changeWork,
  claimWork,
  dismissHandoff,
  effective,
  forceRecover,
  getRule,
  getWork,
  handoffToTycho,
  listIncomingHandoffs,
  listRules,
  listWork,
  nextRuns,
  projectUpcoming,
  releaseWork,
  saveProgress,
  saveRule,
  type Fire,
  type IncomingHandoff,
  type Note,
  type Rule,
  type RuleKind,
  type RuleSource,
  type Work,
  type WorkChange,
}

const TRANSIENT_CODES = new Set(['MAINTENANCE_PAUSED', 'NODE_OFFLINE', 'NODE_TIMEOUT', 'SQLITE_BUSY', 'DATABASE_BUSY'])

function isTransientFault(err: unknown): boolean {
  if (
    err instanceof Fault &&
    (err.status === 503 || err.status === 504 || err.status === 429 || (err.code && TRANSIENT_CODES.has(err.code)))
  ) {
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
      const explicitReadOnly = rule.readOnly === true
      const inheritedSettings = scheduledSettings(
        rule.mode === 'conversation' ? topic!.settings : project.settings,
        explicitReadOnly,
      )
      const session =
        rule.mode === 'conversation'
          ? topic!
          : hub.topic({ project: project.id, node, driver, cwd, name: `定时 · ${rule.title}`, settings: inheritedSettings })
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
      const turnOverrides: Record<string, string> = { schedule: 'true', ...(explicitReadOnly ? { readOnly: 'true' } : {}) }
      hub.send({
        id: key,
        topic: session.id,
        text,
        settings: turnOverrides,
        origin: { kind: 'schedule', label: rule.title, sourceId: rule.id },
      })
      if (rule.pushResult !== false && rule.broadcastGroups?.length) {
        registerTurnBroadcast(store, {
          kind: 'schedule',
          runId: key,
          ruleId: rule.id,
          projectId: rule.project,
          topicId: session.id,
          title: rule.title,
          bindingIds: rule.broadcastGroups,
          at: now,
        })
      }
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

export const route: Route = (req) => {
  const mailRes = mailRoute(req)
  if (mailRes !== undefined) return mailRes
  const { store, hub, method, url, body } = req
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
    return
  }

  if (url.pathname === '/api/work') return changeWork(hub, required(body.project), body, 'owner')
  if (url.pathname === '/api/handoffs') return handoffToTycho(hub, required(body.project), body, body.from || 'owner')
  if (url.pathname === '/api/handoff/attach') {
    return attachHandoff(hub, required(body.id), { workId: body.workId, name: body.name, topic: body.topic }, 'owner')
  }
  if (url.pathname === '/api/handoff/dismiss') return dismissHandoff(hub, required(body.id), body.reason)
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
