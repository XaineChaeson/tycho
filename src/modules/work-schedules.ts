import { CronExpressionParser } from 'cron-parser'
import type { ScheduleProjection, Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import type { Store } from '../store/store.ts'
import { validateScheduleBroadcastGroups } from './im/broadcast.ts'
import { assertProjectActive, compact, hydrateWork, resolveStore, type Work } from './work-items.ts'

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
  pushResult?: boolean
  readOnly?: boolean
  enabled: boolean
  error?: string
  lastError?: string
  errorCount?: number
  source?: RuleSource
}

export type Fire = {
  id: string
  rule: string
  project: string
  at: number
  topic?: string
  status: string
  result?: string
}

type RuleMeta = Pick<
  Rule,
  'kind' | 'everyMs' | 'runAt' | 'expiresAt' | 'broadcastGroups' | 'pushResult' | 'readOnly' | 'lastError' | 'errorCount' | 'source'
>

const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = 366 * 24 * 60 * 60 * 1_000
export const MAX_PROJECTION_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000
export const MAX_PROJECTIONS_PER_RULE = 48
export const MAX_PROJECTIONS_TOTAL = 480
const PARTIAL_RULE_BROADCAST_KEYS = new Set(['id', 'action', 'pushResult', 'broadcastGroups'])

export function inferRuleKind(rule: Partial<Rule>): RuleKind {
  if (rule.kind === 'cron' || rule.kind === 'interval' || rule.kind === 'once') return rule.kind
  if (rule.cron?.trim()) return 'cron'
  return rule.everyMs !== undefined ? 'interval' : 'once'
}

export function hydrateRule(store: Store, raw: Rule): Rule {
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
    pushResult: meta?.pushResult !== undefined ? meta.pushResult : meta?.broadcastGroups?.length ? true : undefined,
    readOnly: meta?.readOnly,
    lastError: meta?.lastError ?? raw.error,
    errorCount: meta?.errorCount,
    source: meta?.source,
  })
}

export function saveRuleRecord(store: Store, rule: Rule): Rule {
  rule.nextRunAt = rule.next
  store.putRule(rule)
  const meta: RuleMeta = compact({
    kind: rule.kind,
    everyMs: rule.everyMs,
    runAt: rule.runAt,
    expiresAt: rule.expiresAt,
    broadcastGroups: rule.broadcastGroups,
    pushResult: rule.pushResult,
    readOnly: rule.readOnly,
    lastError: rule.lastError,
    errorCount: rule.errorCount,
    source: rule.source,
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

export function computeNextAfter(rule: Rule, after: number): number | null {
  const kind = inferRuleKind(rule)
  const next =
    kind === 'cron'
      ? nextCronTime(required(rule.cron, 'Cron 表达式'), rule.tz, after)
      : kind === 'interval'
        ? nextIntervalTime(rule.everyMs!, rule.next, after)
        : null
  return next !== null && rule.expiresAt !== undefined && next > rule.expiresAt ? null : next
}

export function scheduledSettings(base: Record<string, string> | undefined, explicitReadOnly: boolean): Record<string, string> {
  const next: Record<string, string> = { ...(base ?? {}), schedule: 'true' }
  if (explicitReadOnly) next.readOnly = 'true'
  return next
}

export function resolveTarget(hub: Hub, rule: Pick<Rule, 'project' | 'work' | 'topic' | 'mode'>) {
  const { store } = hub
  const project = assertProjectActive(store, rule.project)
  const parent = project.parent ? store.getProject(project.parent) : undefined
  const work = rule.work ? hydrateWork(store, store.needWork<Work>(rule.work)) : undefined
  if (rule.mode === 'work' || (rule.mode === 'conversation' && rule.work)) {
    ensure(work && work.project === project.id && !['done', 'paused', 'cancelled'].includes(work.state), '工作不可用')
  }
  const topicId = rule.mode === 'conversation' ? (work?.topic ?? rule.topic) : work?.topic
  const topic: Topic | undefined = topicId ? store.needTopic(topicId) : undefined
  if (topic) ensure(topic.project === project.id && !topic.archived, '关联的话题不可用')
  if (rule.mode === 'conversation') ensure(topic, rule.work ? '请先将工作绑定到原话题' : '请选择目标话题')
  const node = topic?.node ?? project.node ?? parent?.node
  const driver = topic?.driver ?? project.driver ?? parent?.driver
  const cwd = topic?.cwd ?? project.cwd ?? parent?.cwd
  ensure(node && driver && cwd, '请先在项目设置中指定机器、工具和目录')
  return { project, topic, work, node, driver, cwd, binding: JSON.stringify([project.id, work?.id, topic?.id, node, driver, cwd]) }
}

function resolvePushResult(rawPush: boolean | undefined, groups: string[] | undefined, prevPush: boolean | undefined) {
  return rawPush !== undefined ? Boolean(rawPush) : groups?.length ? (prevPush ?? true) : undefined
}

export function saveRule(hub: Hub, body: Partial<Rule>, opts?: { source?: RuleSource }): Rule {
  const { store } = hub
  const id = body.id ?? uid()
  const before = body.id ? hydrateRule(store, store.needRule<Rule>(body.id)) : undefined
  if (before) {
    const keys = Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined)
    if (keys.some((k) => k === 'pushResult' || k === 'broadcastGroups') && keys.every((k) => PARTIAL_RULE_BROADCAST_KEYS.has(k))) {
      const broadcastGroups =
        body.broadcastGroups !== undefined
          ? validateScheduleBroadcastGroups(hub, before.project, body.broadcastGroups)
          : before.broadcastGroups
      const updated = compact({
        ...before,
        broadcastGroups,
        pushResult: resolvePushResult(body.pushResult, broadcastGroups, before.pushResult),
      })
      saveRuleRecord(store, updated)
      hub.changed()
      return updated
    }
  }
  const project = required(before?.project ?? body.project)
  const mode = body.mode ?? before?.mode
  ensure(mode === 'independent' || mode === 'conversation' || mode === 'work', '请选择执行方式')

  const source: RuleSource = (opts?.source ?? body.source ?? before?.source ?? 'owner') === 'owner' ? 'owner' : 'ai'
  if (mode === 'conversation') {
    ensure(source === 'owner', '接续原线程定时仅允许在控制台由本人创建', 403, 'CONVERSATION_SCHEDULE_OWNER_ONLY')
  }

  let work: string | undefined
  let directTopic: string | undefined
  if (mode === 'work') {
    work = required(body.work ?? before?.work, '工作')
  } else if (mode === 'conversation') {
    const expTopic = body.topic ? required(body.topic, '目标话题') : undefined
    const expWork = body.work ? required(body.work, '工作') : undefined
    work = body.work !== undefined ? expWork : expTopic && expTopic !== before?.topic ? undefined : before?.work
    directTopic = body.topic !== undefined ? expTopic : body.work !== undefined ? undefined : before?.topic
  }
  const dest = resolveTarget(hub, { project, mode, work, topic: directTopic })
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
    next = nextIntervalTime(everyMs, body.runAt ?? body.nextRunAt ?? body.next ?? before?.next, now)
  } else {
    const requested = Number(body.runAt ?? body.nextRunAt ?? body.next ?? before?.runAt ?? before?.next)
    ensure(requested && Number.isSafeInteger(requested) && requested > 0, '请设置时间')
    runAt = next = requested
  }
  if (expiresAt !== undefined && next !== null) ensure(next <= expiresAt, '执行时间已超过过期时间', 400, 'RULE_EXPIRED')

  const broadcastGroups =
    body.broadcastGroups !== undefined
      ? validateScheduleBroadcastGroups(hub, project, body.broadcastGroups)
      : before?.broadcastGroups
  const pushResult = resolvePushResult(body.pushResult, broadcastGroups, before?.pushResult)

  const rule: Rule = compact({
    id, project, work, mode, kind, topic: dest.topic?.id, binding: dest.binding, next, nextRunAt: next,
    cron, everyMs, runAt, expiresAt, tz, enabled: body.enabled !== false, missed: body.missed === 'skip' ? 'skip' : 'once',
    broadcastGroups, pushResult,
    readOnly: body.readOnly !== undefined ? (body.readOnly === true ? true : undefined) : before?.readOnly,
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
