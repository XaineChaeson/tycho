import type { Project } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { canonicalDigest, type Hub } from '../host/hub.ts'
import type { Store } from '../store/store.ts'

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
  claimId?: string
  clientInstance?: string
  scope?: string
  acceptance?: string
  verdict?: string
}

export type WorkChange = {
  id?: string
  name?: string
  topic?: string | null
  version?: number
  action: string
  text?: string
  ref?: string
  holder?: string
  claimId?: string
  clientInstance?: string
  scope?: string
  acceptance?: string
  verdict?: string
  requestId?: string
}

export type IncomingHandoff = {
  id: string
  project: string
  topic?: string
  title: string
  summary: string
  scope?: string
  acceptance?: string
  from: string
  state: 'pending' | 'attached' | 'dismissed'
  workId?: string
  dismissReason?: string
  createdAt: number
  updatedAt: number
}

type WorkMeta = Pick<Work, 'claimId' | 'clientInstance' | 'scope' | 'acceptance' | 'verdict'>
type WorkReqReceipt = { workId: string; digest: string }

export const resolveStore = (hubOrStore: Hub | Store): Store => ('store' in hubOrStore ? hubOrStore.store : hubOrStore)

export function assertProjectActive(store: Store, projectId: string): Project {
  const project = store.needProject(projectId)
  const parent = project.parent ? store.getProject(project.parent) : undefined
  ensure(!project.archived && (!project.parent || (parent && !parent.archived)), '项目已归档', 409, 'PROJECT_ARCHIVED')
  return project
}

export function compact<T extends Record<string, unknown>>(obj: T): T {
  for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k]
  return obj
}

export function optionalText(value: unknown, name: string, limit = 10_000): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : required(value, name, limit)
}

export function hydrateWork(store: Store, raw: Work): Work {
  const meta = store.getMeta<WorkMeta>('work-meta', raw.id)
  return meta ? compact({ ...raw, ...meta }) : raw
}

function saveWorkMeta(store: Store, w: Work): void {
  const meta: WorkMeta = compact({
    claimId: w.claimId,
    clientInstance: w.clientInstance,
    scope: w.scope,
    acceptance: w.acceptance,
    verdict: w.verdict,
  })
  if (Object.keys(meta).length) store.putMeta('work-meta', w.id, meta, w.project)
  else store.removeMeta('work-meta', w.id)
}

export function getWork(hubOrStore: Hub | Store, id: string): Work | undefined {
  const store = resolveStore(hubOrStore)
  const row = store.getWork<Work>(id)
  return row ? hydrateWork(store, row) : undefined
}

export function listWork(hubOrStore: Hub | Store, projectId?: string): Work[] {
  const store = resolveStore(hubOrStore)
  return store.listWork<Work>(projectId).map((row) => hydrateWork(store, row))
}

function applyWorkFields(work: Work, body: WorkChange): void {
  const scope = optionalText(body.scope, '工作范围')
  const acceptance = optionalText(body.acceptance, '验收标准')
  const verdict = optionalText(body.verdict, '验收结论', 2_000)
  if (scope !== undefined) work.scope = scope
  if (acceptance !== undefined) work.acceptance = acceptance
  if (verdict !== undefined) work.verdict = verdict
}

function verifyWorkFence(work: Work, body: WorkChange, by: string, action: string): void {
  if (action === 'forceRecover') return
  const claimId = optionalText(body.claimId, '接手编号', 160)
  const instance = optionalText(body.clientInstance, '客户端实例', 160)

  if (by === 'owner') {
    if (claimId !== undefined) {
      ensure(work.holder && work.claimId === claimId, '接手租约已变化，请刷新后再试', 409, 'CLAIM_FENCE_MISMATCH')
    }
    return
  }
  if (action === 'claim') {
    if (work.holder) {
      ensure(work.holder === by, '工作已由其他客户端接手', 409, 'CLAIM_FENCE_MISMATCH')
      if (work.clientInstance) ensure(instance === work.clientInstance, '工作已由其他客户端实例接手', 409, 'CLAIM_FENCE_MISMATCH')
      if (claimId && work.claimId) ensure(claimId === work.claimId, '接手租约已变化，请重新接手', 409, 'CLAIM_FENCE_MISMATCH')
    }
    return
  }
  if (work.holder) {
    ensure(work.holder === by, '工作已由其他客户端接手', 409, 'CLAIM_FENCE_MISMATCH')
    if (work.clientInstance) ensure(instance === work.clientInstance, '客户端实例不匹配，禁止覆盖活跃接手', 409, 'CLAIM_FENCE_MISMATCH')
    if (claimId !== undefined) ensure(work.claimId === claimId, '接手租约已失效，请重新接手', 409, 'CLAIM_FENCE_MISMATCH')
    else if (action === 'saveProgress' && work.claimId) throw new Fault('保存进度需要匹配的接手编号', 409, 'CLAIM_FENCE_MISMATCH')
  } else if (claimId !== undefined || action === 'saveProgress') {
    throw new Fault('工作未被接手或租约已释放', 409, 'CLAIM_FENCE_MISMATCH')
  }
}

export function changeWork(hub: Hub, projectId: string, body: WorkChange, by: string): Work {
  const { store } = hub
  return store.write(() => {
    assertProjectActive(store, projectId)
    const action = required(body.action, '工作操作')
    const requestId = optionalText(body.requestId, '请求编号', 160)
    const reqKey = requestId ? `${projectId}:${requestId}` : undefined
    const reqDigest = requestId
      ? canonicalDigest([
          action, body.id ?? '', body.name ?? '', body.topic ?? '', body.text ?? '', body.ref ?? '',
          body.claimId ?? '', body.clientInstance ?? '', body.scope ?? '', body.acceptance ?? '', body.verdict ?? '',
        ])
      : undefined

    if (reqKey && reqDigest) {
      const prior = store.getMeta<WorkReqReceipt>('work-req', reqKey)
      if (prior) {
        ensure(prior.digest === reqDigest, '同一请求编号的内容不一致', 409, 'IDEMPOTENCY_CONFLICT')
        const existing = getWork(store, prior.workId)
        ensure(existing, '原工作记录不存在', 404, 'NOT_FOUND')
        return existing
      }
    }

    const now = Date.now()
    const work: Work = body.id
      ? hydrateWork(store, store.needWork<Work>(body.id))
      : { id: uid(), name: required(body.name, '工作名称', 200), project: projectId, version: 0, notes: [], state: 'open', at: now }
    ensure(work.project === projectId, '工作不属于此项目', 403)
    ensure(body.version === undefined || body.version === work.version, '记录有更新，请刷新后再试', 409)
    ensure(Boolean(body.id) !== (action === 'create'), '工作编号错误')
    verifyWorkFence(work, body, by, action)

    const addNote = (kind: Note['kind'], text: string, ref?: string) => {
      work.notes.push({ id: uid(), kind, text, ref, by, at: now })
    }
    const bindTopic = (topicId: string) => {
      const topic = store.needTopic(topicId)
      ensure(topic.project === projectId && !topic.archived, '话题不属于此项目')
      work.topic = topicId
    }

    switch (action) {
      case 'create':
        if (body.topic) bindTopic(required(body.topic, '话题'))
        applyWorkFields(work, body)
        addNote('request', required(body.text || body.name, '原始要求', 50_000))
        break
      case 'bind':
        if (body.topic === null || body.topic === '') {
          work.topic = undefined
        } else {
          bindTopic(required(body.topic, '话题'))
        }
        break
      case 'unbind':
        work.topic = undefined
        break
      case 'claim':
        ensure(work.state === 'open' || work.holder === by, '当前无法接手', 409)
        work.holder = by
        work.state = 'active'
        work.claimId = optionalText(body.claimId, '接手编号', 160) ?? work.claimId ?? uid()
        work.clientInstance = optionalText(body.clientInstance, '客户端实例', 160) ?? work.clientInstance
        applyWorkFields(work, body)
        addNote('handoff', body.text || '已接手')
        break
      case 'release':
        ensure(work.holder, '工作未被接手', 409)
        applyWorkFields(work, body)
        work.holder = work.claimId = work.clientInstance = undefined
        work.state = 'open'
        addNote('handoff', body.text || '已交还')
        break
      case 'forceRecover':
        ensure(by === 'owner', '强制回收仅限控制台本人操作', 403, 'OWNER_ONLY')
        work.holder = work.claimId = work.clientInstance = undefined
        if (work.state === 'active') work.state = 'open'
        addNote('handoff', body.text || '已强制回收接手权')
        break
      case 'pause':
      case 'resume':
      case 'complete':
      case 'cancel': {
        const nextState = ({ pause: 'paused', resume: 'open', complete: 'done', cancel: 'cancelled' } as const)[action]
        const label = ({ pause: '已暂停', resume: '已恢复', complete: '已完成', cancel: '已取消' } as const)[action]
        applyWorkFields(work, body)
        work.state = nextState
        work.holder = work.claimId = work.clientInstance = undefined
        addNote('handoff', body.text || label)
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
      case 'saveProgress':
      case 'request':
      case 'report':
      case 'progress':
        applyWorkFields(work, body)
        addNote(action === 'saveProgress' ? 'progress' : action, required(body.text, '记录', 50_000))
        break
      default:
        throw new Fault('未知的工作操作')
    }

    work.at = now
    work.version++
    store.putWork(work)
    saveWorkMeta(store, work)
    if (reqKey && reqDigest) {
      store.putMeta<WorkReqReceipt>('work-req', reqKey, { workId: work.id, digest: reqDigest }, projectId)
    }
    hub.changed()
    return work
  })
}

export const claimWork = (
  hub: Hub,
  projectId: string,
  input: Omit<WorkChange, 'action'> & { id: string },
  by: string,
): Work => changeWork(hub, projectId, { ...input, action: 'claim' }, by)

export const saveProgress = (
  hub: Hub,
  projectId: string,
  input: Omit<WorkChange, 'action'> & { id: string; text: string },
  by: string,
): Work => changeWork(hub, projectId, { ...input, action: 'saveProgress' }, by)

export const releaseWork = (
  hub: Hub,
  projectId: string,
  input: Omit<WorkChange, 'action'> & { id: string },
  by: string,
): Work => changeWork(hub, projectId, { ...input, action: 'release' }, by)

export const forceRecover = (
  hub: Hub,
  projectId: string,
  input: Omit<WorkChange, 'action'> & { id: string },
  by = 'owner',
): Work => changeWork(hub, projectId, { ...input, action: 'forceRecover' }, by)

export function effective(work: Work): Note[] {
  const replaced = new Set(work.notes.map((n) => n.ref))
  return work.notes.filter((n) => ['request', 'revision'].includes(n.kind) && !replaced.has(n.id))
}

// --- Incoming handoff_to_tycho inbox queue ---

export function handoffToTycho(
  hub: Hub,
  projectId: string,
  input: { title?: string; summary?: string; text?: string; topic?: string; scope?: string; acceptance?: string; from?: string },
  by = 'external',
): IncomingHandoff {
  const { store } = hub
  return store.write(() => {
    assertProjectActive(store, projectId)
    if (input.topic) {
      const topic = store.needTopic(input.topic)
      ensure(topic.project === projectId && !topic.archived, '话题不属于此项目', 403)
    }
    const summary = required(input.summary ?? input.text, '交接摘要', 50_000)
    const title = required(input.title?.trim() || summary.trim().split('\n')[0]!.slice(0, 80), '交接标题', 200)
    const now = Date.now()
    const item: IncomingHandoff = compact({
      id: uid(),
      project: projectId,
      topic: input.topic || undefined,
      title,
      summary,
      scope: optionalText(input.scope, '工作范围'),
      acceptance: optionalText(input.acceptance, '验收标准'),
      from: optionalText(input.from, '交接来源', 200) ?? by,
      state: 'pending',
      createdAt: now,
      updatedAt: now,
    })
    store.putMeta('handoff-inbox', item.id, item, projectId)
    hub.changed()
    return item
  })
}

export function listIncomingHandoffs(
  hubOrStore: Hub | Store,
  projectId?: string,
  opts: { includeResolved?: boolean } = {},
): IncomingHandoff[] {
  const store = resolveStore(hubOrStore)
  const rows = (
    projectId === undefined
      ? store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? ORDER BY rowid DESC').all('handoff-inbox')
      : store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ? ORDER BY rowid DESC').all('handoff-inbox', projectId)
  ) as Array<{ value_json: string }>
  const items = rows.map((row) => JSON.parse(row.value_json) as IncomingHandoff)
  return opts.includeResolved ? items : items.filter((item) => item.state === 'pending')
}

export function attachHandoff(
  hub: Hub,
  handoffId: string,
  target: { workId?: string; name?: string; topic?: string } = {},
  by = 'owner',
): { handoff: IncomingHandoff; work: Work } {
  const { store } = hub
  return store.write(() => {
    const item = store.getMeta<IncomingHandoff>('handoff-inbox', required(handoffId, '交接编号'))
    ensure(item, '交接记录不存在', 404, 'NOT_FOUND')
    ensure(item.state === 'pending', '该交接记录已处理', 409, 'HANDOFF_ALREADY_RESOLVED')

    const work = target.workId
      ? changeWork(
          hub,
          item.project,
          { action: 'request', id: target.workId, text: `[交接 · ${item.title}] ${item.summary}`, scope: item.scope, acceptance: item.acceptance },
          by,
        )
      : changeWork(
          hub,
          item.project,
          {
            action: 'create',
            name: target.name?.trim() || item.title,
            text: item.summary,
            topic: target.topic ?? item.topic,
            scope: item.scope,
            acceptance: item.acceptance,
          },
          by,
        )

    const updated: IncomingHandoff = { ...item, state: 'attached', workId: work.id, updatedAt: Date.now() }
    store.putMeta('handoff-inbox', updated.id, updated, updated.project)
    hub.changed()
    return { handoff: updated, work }
  })
}

export function dismissHandoff(hub: Hub, handoffId: string, reason?: string): IncomingHandoff {
  const { store } = hub
  return store.write(() => {
    const item = store.getMeta<IncomingHandoff>('handoff-inbox', required(handoffId, '交接编号'))
    ensure(item, '交接记录不存在', 404, 'NOT_FOUND')
    ensure(item.state === 'pending', '该交接记录已处理', 409, 'HANDOFF_ALREADY_RESOLVED')
    const updated: IncomingHandoff = compact({
      ...item,
      state: 'dismissed',
      dismissReason: optionalText(reason, '忽略原因', 1_000),
      updatedAt: Date.now(),
    })
    store.putMeta('handoff-inbox', updated.id, updated, updated.project)
    hub.changed()
    return updated
  })
}
