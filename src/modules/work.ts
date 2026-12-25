import { CronExpressionParser } from 'cron-parser'
import type { Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Change, Hub } from '../host/hub.ts'
import type { Route } from '../host/server.ts'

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
}

export type Rule = {
  id: string
  project: string
  title: string
  text: string
  mode: 'independent' | 'conversation' | 'work'
  work?: string
  topic?: string
  binding: string
  next: number | null
  cron?: string
  tz: string
  missed: 'skip' | 'once'
  enabled: boolean
  error?: string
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

export type WorkChange = {
  id?: string
  name?: string
  topic?: string
  version?: number
  action: string
  text?: string
  ref?: string
  holder?: string
}

export function changeWork(hub: Hub, projectId: string, body: WorkChange, by: string): Work {
  const { store } = hub
  return store.write(() => {
    const project = store.needProject(projectId)
    ensure(!project.archived, '项目已归档')
    const now = Date.now()
    const work: Work = body.id
      ? store.needWork<Work>(body.id)
      : {
          id: uid(),
          name: required(body.name, '工作名称', 200),
          project: projectId,
          version: 0,
          notes: [],
          state: 'open',
          at: now,
        }
    ensure(work.project === projectId, '工作不属于此项目', 403)
    ensure(body.version === undefined || body.version === work.version, '记录有更新，请刷新后再试', 409)

    const addNote = (kind: Note['kind'], text: string, ref?: string) => {
      work.notes.push({ id: uid(), kind, text, ref, by, at: now })
    }
    const bindTopic = () => {
      if (body.topic) {
        const topic = store.needTopic(body.topic)
        ensure(topic.project === projectId && !topic.archived, '话题不属于此项目')
        work.topic = body.topic
      }
    }

    const action = required(body.action)
    ensure(Boolean(body.id) !== (action === 'create'), '工作编号错误')
    if (work.holder && by !== 'owner') {
      ensure(work.holder === by, '工作已由其他客户端接手', 409)
    }

    switch (action) {
      case 'create':
        bindTopic()
        addNote('request', required(body.text || body.name, '原始要求', 50_000))
        break
      case 'bind':
        bindTopic()
        break
      case 'claim':
        ensure(work.state === 'open' || work.holder === by, '当前无法接手', 409)
        work.holder = by
        work.state = 'active'
        addNote('handoff', '已接手')
        break
      case 'release':
        ensure(work.holder, '工作未被接手', 409)
        work.holder = undefined
        work.state = 'open'
        addNote('handoff', body.text || '已交还')
        break
      case 'pause':
      case 'resume':
      case 'complete':
      case 'cancel': {
        const nextState = ({ pause: 'paused', resume: 'open', complete: 'done', cancel: 'cancelled' } as const)[action]
        const defaultText = ({ pause: '已暂停', resume: '已恢复', complete: '已完成', cancel: '已取消' } as const)[action]
        work.state = nextState
        work.holder = undefined
        addNote('handoff', body.text || defaultText)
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
      case 'request':
      case 'report':
      case 'progress':
        addNote(action, required(body.text, '记录', 50_000))
        break
      default:
        throw new Fault('未知的工作操作')
    }

    work.at = now
    work.version++
    store.putWork(work)
    hub.changed()
    return work
  })
}

export function effective(work: Work): Note[] {
  const replaced = new Set(work.notes.map((n) => n.ref))
  return work.notes.filter((n) => ['request', 'revision'].includes(n.kind) && !replaced.has(n.id))
}

function nextTime(cron: string, tz: string, after: number): number {
  try {
    return CronExpressionParser.parse(cron, { tz, currentDate: new Date(after) }).next().getTime()
  } catch {
    throw new Fault('无法计算执行时间，请检查时区和 Cron 表达式')
  }
}

function resolveTarget(hub: Hub, rule: Pick<Rule, 'project' | 'work' | 'mode'>) {
  const { store } = hub
  const project = store.needProject(rule.project)
  ensure(!project.archived, '项目已归档')
  const work = rule.work ? store.needWork<Work>(rule.work) : undefined
  if (rule.mode !== 'independent') {
    ensure(work && work.project === project.id && !['done', 'paused', 'cancelled'].includes(work.state), '工作不可用')
  }
  const topic: Topic | undefined = work?.topic ? store.needTopic(work.topic) : undefined
  if (topic) {
    ensure(topic.project === project.id && !topic.archived, '关联的话题不可用')
  }
  if (rule.mode === 'conversation') {
    ensure(topic, '请先将工作绑定到原话题')
  }
  const { node, driver, cwd } = topic ?? project
  ensure(node && driver && cwd, '请先在项目设置中指定机器、工具和目录')
  return {
    project,
    topic,
    work,
    node,
    driver,
    cwd,
    binding: JSON.stringify([project.id, work?.id, topic?.id, node, driver, cwd]),
  }
}

export function saveRule(hub: Hub, body: Partial<Rule>): Rule {
  const { store } = hub
  const id = body.id ?? uid()
  const before = body.id ? store.needRule<Rule>(body.id) : undefined
  const project = required(before?.project ?? body.project)
  const mode = body.mode ?? before?.mode
  ensure(mode === 'independent' || mode === 'conversation' || mode === 'work', '请选择执行方式')
  const work = mode === 'independent' ? undefined : required(body.work ?? before?.work, '工作')
  const dest = resolveTarget(hub, { project, mode, work })
  const tz = required(body.tz ?? before?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const cron = body.cron?.trim() || undefined
  const next = cron ? nextTime(cron, tz, Date.now()) : Number(body.next)
  ensure(next && Number.isSafeInteger(next), '请设置时间')

  const rule: Rule = {
    id,
    project,
    work,
    mode,
    topic: dest.topic?.id,
    binding: dest.binding,
    next,
    cron,
    tz,
    enabled: body.enabled !== false,
    missed: body.missed === 'skip' ? 'skip' : 'once',
    text: required(body.text, '定时内容', 50_000),
    title: required(body.title, '定时名称', 140),
  }
  store.putRule(rule)
  hub.changed()
  return rule
}

export function fire(hub: Hub, id: string, manual = false, now = Date.now()): Fire | undefined {
  const { store } = hub
  return store.write(() => {
    const rule = store.needRule<Rule>(id)
    if (!manual && (!rule.enabled || !rule.next || rule.next > now)) return
    const key = `timer:${rule.id}:${manual ? uid() : rule.next}`
    const prior = store.getFire<Fire>(key)
    if (prior) return prior

    const run: Fire = { rule: rule.id, id: key, project: rule.project, at: now, status: 'pending' }
    const missed = !manual && rule.missed === 'skip' && now - rule.next! > 60_000
    if (missed) {
      run.status = 'skipped'
    } else {
      const dest = resolveTarget(hub, rule)
      ensure(dest.binding === rule.binding, '工作或运行位置已改变，请重新选择定时目标', 409)
      const { project, work, topic, node, driver, cwd } = dest
      const session =
        rule.mode === 'conversation'
          ? topic!
          : hub.topic({ project: project.id, node, driver, cwd, name: `定时 · ${rule.title}`, settings: {} })
      const text =
        rule.mode === 'work'
          ? [`关联工作：${work!.name}`, ...effective(work!).map((n) => n.text), `本次定时：${rule.text}`].join('\n')
          : rule.text
      run.topic = session.id
      hub.send({ id: key, topic: session.id, text, settings: {} })
    }

    if (!manual) {
      rule.next = rule.cron ? nextTime(rule.cron, rule.tz, now) : null
      if (!rule.next) rule.enabled = false
      store.putRule(rule)
    }
    store.putFire(run)
    hub.changed()
    return run
  })
}

export function tick(hub: Hub, now = Date.now()): void {
  if (hub.paused) return
  const { store } = hub
  for (const rule of store.listDueRules<Rule>(now)) {
    try {
      fire(hub, rule.id, false, now)
    } catch (err) {
      rule.enabled = false
      rule.error = err instanceof Fault ? err.message : '本次执行未确认，请检查原记录'
      store.putRule(rule)
      hub.changed()
    }
  }
}

export function attach(hub: Hub): () => void {
  const callback = (change: Change) => {
    if (change.type !== 'entry') return
    const entry = change.entry
    if (!entry.id || !['answer', 'end', 'ack', 'status', 'start'].includes(entry.type)) return
    const row = hub.store.getFire<Fire>(entry.id)
    if (!row || entry.topic !== row.topic) return
    if (entry.type === 'answer') row.result = entry.text
    else row.status = entry.state ?? entry.type
    hub.store.putFire(row)
    if (entry.type === 'end') hub.changed()
  }
  hub.listeners.add(callback)
  const timer = setInterval(() => tick(hub), 1000)
  timer.unref()
  return () => {
    clearInterval(timer)
    hub.listeners.delete(callback)
  }
}

export const route: Route = ({ store, hub, method, url, body }) => {
  const scope = url.searchParams.get('project') || undefined
  if (method === 'GET') {
    if (url.pathname === '/api/work') return store.listWork(scope)
    if (url.pathname === '/api/schedule') return { rules: store.listRules(scope), fires: store.listFires(scope) }
    return
  }
  if (url.pathname === '/api/work') return changeWork(hub, required(body.project), body, 'owner')
  if (url.pathname !== '/api/schedule') return
  return store.write(() => {
    if (!body.action || body.action === 'save') return saveRule(hub, body)
    if (body.action === 'run') return fire(hub, required(body.id), true)
    const rule = store.needRule<Rule>(required(body.id))
    if (body.action === 'delete') {
      store.removeRule(rule.id)
    } else {
      ensure(['pause', 'resume'].includes(body.action), '定时操作无效')
      rule.enabled = body.action === 'resume'
      if (rule.enabled) ensure(rule.next && !rule.error, '请先重新设置定时')
      store.putRule(rule)
    }
    hub.changed()
    return { ok: true }
  })
}
