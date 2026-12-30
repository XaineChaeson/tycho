import type { Project, Topic } from '../contracts/api.ts'
import { Fault, ensure, required } from '../contracts/errors.ts'
import type { Store } from './store.ts'

export type DeleteImpactCounts = {
  topics: number
  files: number
  imBindings: number
  imSources: number
  wikis: number
  detachedWikis: Array<{ id: string; name: string }>
  inflight: number
  runningOperations: number
  unconfirmedTransfers: number
  blockers: {
    inflight: number
    runningOperations: number
    unconfirmedTransfers: number
  }
}

export type ProjectDeleteImpact = DeleteImpactCounts & {
  id: string
  name: string
  subprojects: Array<{ id: string; name: string }>
  direct: DeleteImpactCounts
  withSubprojects: DeleteImpactCounts
}

export type ProjectDeleteCascadeResult = {
  deletedProjects: number
  deletedTopics: number
  detachedWikis: number
  deletedTopicSnapshots: Topic[]
  filesToUnlink: {
    files: string[]
    imSecrets: string[]
    captures: string[]
    checkpoints: string[]
  }
}

export type TopicDeleteCascadeResult = {
  topicSnapshot: Topic
  unboundWorkItems: number
  disabledRules: number
  filesToUnlink: {
    imSecrets: string[]
    captures: string[]
    checkpoints: string[]
  }
}

export type MachineRemoveImpact = {
  id: string; name: string; online: boolean
  inflight: number; runningOperations: number; unconfirmedTransfers: number
  activeTopics: number; archivedTopics: number; queuedOutbox: number
  projects: Array<{ id: string; name: string }>
  blockers: { online: boolean; inflight: number; runningOperations: number; unconfirmedTransfers: number }
}

export type MachineRemoveCascadeResult = {
  id: string; name: string; unboundTopics: number
  unboundProjects: string[]; unboundProjectNames: string[]
  clearedOutbox: number; evictedGrantTopics: string[]
}

const NODE_META_KEY_NAMESPACES = [
  'paired-node-auth', 'paired-node-user', 'node-version', 'skill-sync-state',
  'quota-snapshot', 'machine-meta', 'identity-login-policy', 'legacyMachine',
] as const

const NODE_META_PREFIX_NAMESPACES = [
  'driver-controls', 'driver-commands', 'identity-login-policy',
  'machine-meta', 'legacyMachine', 'quota-snapshot',
] as const

const TERMINAL_OUTBOX_RECEIPT_STATES = new Set(['completed', 'end', 'failed', 'cancelled', 'unconfirmed'])

export function faultWithDetail(message: string, status: number, code: string, detail: unknown): Fault {
  return Object.assign(new Fault(message, status, code), { detail })
}

const PROJECT_META_NAMESPACES = [
  'project-pinned', 'project-meta', 'lead-meta', 'project-logins', 'projectNativeMachines',
  'projectIdentity', 'router-model', 'legacy-entry-grant', 'legacy-node-grant', 'im-dnd',
  'im-digest', 'im-external-queue', 'work-meta', 'work-req', 'handoff-inbox', 'rule-meta',
  'schedule-cursor', 'proposal-meta', 'action-card', 'review-queue', 'mail-meta', 'mail-wake',
  'mail-wake-rate', 'transfer-meta', 'checkpoint', 'handoff-copy', 'legacy-usage', 'legacy-front-desk',
  'legacy-unassigned-message', 'legacy-run', 'legacy-approval', 'taskSource', 'nativeWorkspace', 'nativeWork',
  'topic-permission', 'topic-permission-report', 'priorThread', 'inbound-state', 'topic-create', 'topic-wiki-resident',
] as const

const TOPIC_META_KEY_NAMESPACES = [
  'priorThread', 'checkpoint', 'nativeWorkspace', 'nativeWork',
  'topic-permission', 'topic-permission-report',
  'mail-wake',
  'topic-wiki-resident',
] as const

const TOPIC_META_SCOPE_NAMESPACES = ['legacy-turn', 'dead-letter'] as const

type SqlRow = Record<string, any>

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ')

function chunksOf<T>(items: readonly T[], size = 400): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function parseJsonSafe<T>(raw: unknown): T | undefined {
  try {
    return JSON.parse(String(raw)) as T
  } catch {
    return undefined
  }
}

function extractFilePathFromJson(raw: unknown): string | undefined {
  const parsed = parseJsonSafe<{ filePath?: unknown }>(raw)
  return typeof parsed?.filePath === 'string' && parsed.filePath ? parsed.filePath : undefined
}

function collectDescendantProjects(store: Store, rootId: string): Project[] {
  const all = store.listProjects()
  const out: Project[] = []
  const queue = [rootId]
  const seen = new Set<string>([rootId])
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const p of all) {
      if (p.parent === cur && !seen.has(p.id)) {
        seen.add(p.id)
        out.push(p)
        queue.push(p.id)
      }
    }
  }
  return out
}

function queryAllByIds<T = SqlRow>(store: Store, sqlPrefix: string, ids: readonly string[], sqlSuffix = ''): T[] {
  if (!ids.length) return []
  const out: T[] = []
  for (const chunk of chunksOf(ids)) {
    out.push(...(store.db.prepare(`${sqlPrefix} (${placeholders(chunk.length)})${sqlSuffix}`).all(...chunk) as T[]))
  }
  return out
}

function countByIds(store: Store, sqlPrefix: string, ids: readonly string[], sqlSuffix = ''): number {
  return queryAllByIds<{ n: number }>(store, sqlPrefix, ids, sqlSuffix).reduce((acc, r) => acc + Number(r.n), 0)
}

function execByIds(store: Store, sqlPrefix: string, ids: readonly string[], sqlSuffix = ''): number {
  if (!ids.length) return 0
  let total = 0
  for (const chunk of chunksOf(ids)) {
    total += Number(store.db.prepare(`${sqlPrefix} (${placeholders(chunk.length)})${sqlSuffix}`).run(...chunk).changes)
  }
  return total
}

function collectImRefs(store: Store, projectIds: readonly string[], topicIds: readonly string[]) {
  const bindings = [
    ...new Set<string>([
      ...queryAllByIds<{ id: string }>(store, 'SELECT id FROM im_bindings WHERE project_id IN', projectIds).map((r) =>
        String(r.id),
      ),
      ...queryAllByIds<{ id: string }>(store, 'SELECT id FROM im_bindings WHERE topic_id IN', topicIds).map((r) =>
        String(r.id),
      ),
    ]),
  ]
  const sourceMap = new Map<string, string>()
  for (const [col, ids] of [
    ['project_id', projectIds],
    ['topic_id', topicIds],
    ['binding_id', bindings],
  ] as const) {
    const rows = queryAllByIds<{ id: string; file_path: string }>(
      store,
      `SELECT id, file_path FROM im_sources WHERE ${col} IN`,
      ids,
    )
    for (const row of rows) {
      sourceMap.set(String(row.id), String(row.file_path ?? ''))
    }
  }
  return { bindings, sources: [...sourceMap.keys()], sourceFiles: sourceMap }
}

function countUnconfirmedTransfersFor(store: Store, projectIds: readonly string[], topicIds: readonly string[]): number {
  const ids = new Set<string>()
  for (const [col, list] of [
    ['project_id', projectIds],
    ['topic_id', topicIds],
    ['target_topic_id', topicIds],
  ] as const) {
    const rows = queryAllByIds<{ id: string }>(
      store,
      `SELECT id FROM transfers WHERE ${col} IN`,
      list,
      " AND state = 'unconfirmed'",
    )
    for (const r of rows) ids.add(String(r.id))
  }
  return ids.size
}

function computeImpactForProjects(store: Store, projectIds: readonly string[]): DeleteImpactCounts {
  const pSet = new Set(projectIds)
  const topicIds = queryAllByIds<{ id: string }>(store, 'SELECT id FROM topics WHERE project_id IN', projectIds).map(
    (r) => String(r.id),
  )
  const files = countByIds(store, 'SELECT COUNT(*) AS n FROM files WHERE project_id IN', projectIds)
  const inflight = countByIds(store, 'SELECT COUNT(*) AS n FROM inflight WHERE topic_id IN', topicIds)
  const runningOperations = countByIds(
    store,
    'SELECT COUNT(*) AS n FROM operations WHERE project_id IN',
    projectIds,
    " AND state = 'running'",
  )
  const unconfirmedTransfers = countUnconfirmedTransfersFor(store, projectIds, topicIds)
  const { bindings, sources } = collectImRefs(store, projectIds, topicIds)
  const detachedWikis = store
    .listVaults<{ id: string; name: string; projects: string[] }>()
    .filter((v) => v.projects.some((pid) => pSet.has(pid)))
    .map((v) => ({ id: v.id, name: v.name }))
  const blockers = { inflight, runningOperations, unconfirmedTransfers }
  return {
    topics: topicIds.length,
    files,
    imBindings: bindings.length,
    imSources: sources.length,
    wikis: detachedWikis.length,
    detachedWikis,
    ...blockers,
    blockers,
  }
}

export function getProjectDeleteImpact(store: Store, projectId: string): ProjectDeleteImpact {
  const project = store.needProject(required(projectId, '项目'))
  const descendants = collectDescendantProjects(store, project.id)
  const direct = computeImpactForProjects(store, [project.id])
  const withSubprojects = descendants.length
    ? computeImpactForProjects(store, [project.id, ...descendants.map((d) => d.id)])
    : direct
  return {
    id: project.id,
    name: project.name,
    subprojects: descendants.map((d) => ({ id: d.id, name: d.name })),
    ...withSubprojects,
    direct,
    withSubprojects,
  }
}

function scrubImDesks(store: Store, projectSet: Set<string>, topicSet: Set<string>, bindingSet: Set<string>): void {
  const rows = store.stmt('SELECT owner, data_json FROM im_desks').all() as Array<{ owner: string; data_json: string }>
  for (const row of rows) {
    const desk = parseJsonSafe<Record<string, any>>(row.data_json)
    if (!desk) continue
    let dirty = false
    if (typeof desk.current === 'string' && bindingSet.has(desk.current)) {
      delete desk.current
      delete desk.fixed
      dirty = true
    }
    if (desk.menu && Array.isArray(desk.menu.items)) {
      const filtered = desk.menu.items.filter((item: unknown) => {
        if (typeof item === 'string') return !topicSet.has(item)
        if (item && typeof item === 'object') {
          const rec = item as { topic?: unknown; project?: unknown }
          if (typeof rec.topic === 'string' && topicSet.has(rec.topic)) return false
          if (typeof rec.project === 'string' && projectSet.has(rec.project)) return false
        }
        return true
      })
      if (filtered.length !== desk.menu.items.length) {
        desk.menu.items = filtered
        dirty = true
      }
    }
    if (dirty) store.putImDesk(String(row.owner), desk)
  }
}

function scrubSurvivingImSourceMeta(
  store: Store,
  deletedSources: Set<string>,
  projectSet: Set<string>,
  topicSet: Set<string>,
  bindingSet: Set<string>,
): void {
  const rows = store
    .stmt("SELECT key, scope, value_json FROM meta_kv WHERE namespace = 'im-source-meta'")
    .all() as Array<{ key: string; scope: string; value_json: string }>
  for (const row of rows) {
    const key = String(row.key)
    if (deletedSources.has(key)) {
      store.removeMeta('im-source-meta', key)
      continue
    }
    const meta = parseJsonSafe<Record<string, any>>(row.value_json)
    if (!meta) continue
    let dirty = false
    if (Array.isArray(meta.projects)) {
      const next = meta.projects.filter((pid: unknown) => typeof pid !== 'string' || !projectSet.has(pid))
      if (next.length !== meta.projects.length) {
        if (next.length) meta.projects = next
        else delete meta.projects
        dirty = true
      }
    }
    if (meta.leadRoutes && typeof meta.leadRoutes === 'object' && !Array.isArray(meta.leadRoutes)) {
      const nextRoutes: Record<string, any> = {}
      let routeChanged = false
      for (const [k, v] of Object.entries(meta.leadRoutes as Record<string, any>)) {
        if (v && typeof v === 'object') {
          if (typeof v.project === 'string' && projectSet.has(v.project)) {
            routeChanged = true
            continue
          }
          const copy = { ...v }
          if (typeof copy.topic === 'string' && topicSet.has(copy.topic)) {
            delete copy.topic
            routeChanged = true
          }
          if (typeof copy.binding === 'string' && bindingSet.has(copy.binding)) {
            delete copy.binding
            routeChanged = true
          }
          nextRoutes[k] = copy
        } else {
          nextRoutes[k] = v
        }
      }
      if (routeChanged) {
        if (Object.keys(nextRoutes).length) meta.leadRoutes = nextRoutes
        else delete meta.leadRoutes
        dirty = true
      }
    }
    if (dirty) {
      if (Object.keys(meta).length) store.putMeta('im-source-meta', key, meta, String(row.scope ?? ''))
      else store.removeMeta('im-source-meta', key)
    }
  }
}

function scrubTopicScopedMeta(
  store: Store,
  topicSet: Set<string>,
  bindingSet: Set<string>,
  sourceSet: Set<string>,
): void {
  if (topicSet.size > 0) {
    const copyRows = store
      .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'handoff-copy'")
      .all() as Array<{ key: string; value_json: string }>
    for (const row of copyRows) {
      const key = String(row.key)
      const suffix = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : ''
      const val = parseJsonSafe<{ topicId?: string; copyTopicId?: string }>(row.value_json)
      if (
        topicSet.has(suffix) ||
        (val?.topicId && topicSet.has(val.topicId)) ||
        (val?.copyTopicId && topicSet.has(val.copyTopicId))
      ) {
        store.removeMeta('handoff-copy', key)
      }
    }
    const createRows = store
      .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'topic-create'")
      .all() as Array<{ key: string; value_json: string }>
    for (const row of createRows) {
      if (topicSet.has(parseJsonSafe<{ topicId?: string }>(row.value_json)?.topicId ?? '')) {
        store.removeMeta('topic-create', String(row.key))
      }
    }
  }
  const digestRows = store
    .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'im-digest'")
    .all() as Array<{ key: string; value_json: string }>
  for (const row of digestRows) {
    const b = parseJsonSafe<{ topic?: string; binding?: string }>(row.value_json)
    if ((b?.topic && topicSet.has(b.topic)) || (b?.binding && bindingSet.has(b.binding))) {
      store.removeMeta('im-digest', String(row.key))
    }
  }
  const extRows = store
    .stmt("SELECT key, scope, value_json FROM meta_kv WHERE namespace = 'im-external-queue'")
    .all() as Array<{ key: string; scope: string; value_json: string }>
  for (const row of extRows) {
    const item = parseJsonSafe<{ source?: string; topic?: string }>(row.value_json)
    if (!item) continue
    if (item.source && sourceSet.has(item.source)) {
      store.removeMeta('im-external-queue', String(row.key))
    } else if (item.topic && topicSet.has(item.topic)) {
      const { topic: _drop, ...rest } = item
      store.putMeta('im-external-queue', String(row.key), rest, String(row.scope ?? ''))
    }
  }
}

function deleteImGraph(
  store: Store,
  projectIds: readonly string[],
  topicIds: readonly string[],
  bindings: readonly string[],
  sources: readonly string[],
  sourceFiles: Map<string, string>,
): string[] {
  const secretPaths: string[] = []
  for (const [sourceId, filePath] of sourceFiles) {
    if (filePath) secretPaths.push(filePath)
    const meta = store.getMeta<{ retiring?: { file?: string } }>('im-source-meta', sourceId)
    if (meta?.retiring?.file) secretPaths.push(meta.retiring.file)
  }
  const codes = [
    ...new Set<string>([
      ...queryAllByIds<{ code: string }>(store, 'SELECT code FROM im_notices WHERE project_id IN', projectIds).map((r) =>
        String(r.code),
      ),
      ...queryAllByIds<{ code: string }>(store, 'SELECT code FROM im_notices WHERE topic_id IN', topicIds).map((r) =>
        String(r.code),
      ),
      ...queryAllByIds<{ code: string }>(store, 'SELECT code FROM im_notices WHERE binding_id IN', bindings).map((r) =>
        String(r.code),
      ),
    ]),
  ]
  for (const [sql, ids] of [
    ['DELETE FROM im_ids WHERE notice_code IN', codes],
    ['DELETE FROM im_quotes WHERE notice_code IN', codes],
    ['DELETE FROM im_notices WHERE code IN', codes],
    ['DELETE FROM im_replies WHERE topic_id IN', topicIds],
    ['DELETE FROM im_replies WHERE binding_id IN', bindings],
    ['DELETE FROM im_outbox WHERE binding_id IN', bindings],
    ['DELETE FROM im_fires WHERE project_id IN', projectIds],
    ['DELETE FROM im_fires WHERE topic_id IN', topicIds],
    ['DELETE FROM im_fires WHERE source_id IN', sources],
    ['DELETE FROM im_sources WHERE id IN', sources],
    ['DELETE FROM im_bindings WHERE id IN', bindings],
  ] as const) {
    execByIds(store, sql, ids)
  }
  return secretPaths
}

export function deleteProjectCascade(
  store: Store,
  opts: { id: string; confirmName?: string; includeSubprojects?: boolean; cascadeIm?: boolean },
): ProjectDeleteCascadeResult {
  const project = store.needProject(required(opts.id, '项目'))
  ensure(
    typeof opts.confirmName === 'string' && opts.confirmName === project.name,
    '请输入准确的项目名称以确认永久删除',
    400,
    'CONFIRM_MISMATCH',
  )

  const descendants = collectDescendantProjects(store, project.id)
  if (descendants.length > 0 && !opts.includeSubprojects) {
    throw faultWithDetail('该项目存在子项目，请确认是否一并删除', 409, 'HAS_SUBPROJECTS', {
      subprojects: descendants.map((d) => ({ id: d.id, name: d.name })),
    })
  }

  const projectIds = [project.id, ...descendants.map((d) => d.id)]
  const projectSet = new Set(projectIds)
  const topicSnapshots = projectIds.flatMap((pid) => store.listTopics(pid))
  const topicIds = topicSnapshots.map((t) => t.id)
  const topicSet = new Set(topicIds)

  ensure(
    countByIds(store, 'SELECT COUNT(*) AS n FROM inflight WHERE topic_id IN', topicIds) === 0,
    '项目下仍有正在执行的对话，请先停止后再删除',
    409,
    'PROJECT_INFLIGHT',
  )
  ensure(
    countByIds(store, 'SELECT COUNT(*) AS n FROM operations WHERE project_id IN', projectIds, " AND state = 'running'") === 0,
    '项目下仍有正在执行的操作，请等待完成后再删除',
    409,
    'OPERATION_RUNNING',
  )
  ensure(
    countUnconfirmedTransfersFor(store, projectIds, topicIds) === 0,
    '项目下仍有未确认的工作区移交，请先完成对账后再删除',
    409,
    'TRANSFER_UNCONFIRMED',
  )

  const { bindings, sources, sourceFiles } = collectImRefs(store, projectIds, topicIds)
  if ((bindings.length > 0 || sources.length > 0) && !opts.cascadeIm) {
    throw faultWithDetail('项目关联了外部聊天绑定或事件来源，请确认一并解除', 409, 'IM_BINDING_ACTIVE', {
      bindings: bindings.length,
      sources: sources.length,
    })
  }

  const filePaths = queryAllByIds<{ path: string }>(store, 'SELECT path FROM files WHERE project_id IN', projectIds).map(
    (r) => String(r.path),
  )
  const capturePaths = queryAllByIds<{ snapshot_json: string }>(
    store,
    'SELECT snapshot_json FROM captures WHERE topic_id IN',
    topicIds,
  )
    .map((r) => extractFilePathFromJson(r.snapshot_json))
    .filter((p): p is string => Boolean(p))
  const checkpointPathSet = new Set<string>(
    [
      ...queryAllByIds<{ value_json: string }>(
        store,
        "SELECT value_json FROM meta_kv WHERE namespace = 'checkpoint' AND key IN",
        topicIds,
      ),
      ...queryAllByIds<{ value_json: string }>(
        store,
        "SELECT value_json FROM meta_kv WHERE namespace = 'checkpoint' AND scope IN",
        projectIds,
      ),
    ]
      .map((r) => extractFilePathFromJson(r.value_json))
      .filter((p): p is string => Boolean(p)),
  )

  for (const sql of [
    'DELETE FROM events WHERE topic_id IN',
    'DELETE FROM receipts WHERE topic_id IN',
    'DELETE FROM outbox WHERE topic_id IN',
    'DELETE FROM pending_requests WHERE topic_id IN',
    'DELETE FROM scopes WHERE topic_id IN',
    'DELETE FROM captures WHERE topic_id IN',
    'UPDATE transfers SET target_topic_id = NULL WHERE target_topic_id IN',
    'DELETE FROM transfers WHERE topic_id IN',
    'UPDATE topics SET from_topic_id = NULL WHERE from_topic_id IN',
    'DELETE FROM topics WHERE id IN',
  ]) {
    execByIds(store, sql, topicIds)
  }

  for (const sql of [
    'DELETE FROM files WHERE project_id IN',
    'DELETE FROM scopes WHERE project_id IN',
    'DELETE FROM work_items WHERE project_id IN',
    'DELETE FROM schedule_rules WHERE project_id IN',
    'DELETE FROM schedule_fires WHERE project_id IN',
    'DELETE FROM proposals WHERE project_id IN',
    'DELETE FROM mail_messages WHERE from_project_id IN',
    'DELETE FROM mail_messages WHERE to_project_id IN',
    'DELETE FROM account_usage WHERE project_id IN',
    'DELETE FROM operations WHERE project_id IN',
    'DELETE FROM transfers WHERE project_id IN',
    'DELETE FROM projects WHERE id IN',
  ]) {
    execByIds(store, sql, projectIds)
  }

  for (const survivor of store.listProjects()) {
    if (survivor.contacts?.some((cid) => projectSet.has(cid))) {
      store.putProject({ ...survivor, contacts: survivor.contacts.filter((cid) => !projectSet.has(cid)) })
    }
  }

  // DETACH ONLY from wiki_vaults (NEVER delete vault row or Git repo!)
  let detachedWikis = 0
  const vaults = store.listVaults<{
    id: string
    name: string
    branch: string
    remote?: string
    projects: string[]
    writePrefixes?: string[]
  }>()
  for (const vault of vaults) {
    if (vault.projects.some((pid) => projectSet.has(pid))) {
      store.putVault({ ...vault, projects: vault.projects.filter((pid) => !projectSet.has(pid)) })
      detachedWikis++
    }
  }

  const imSecrets = deleteImGraph(store, projectIds, topicIds, bindings, sources, sourceFiles)
  const bindingSet = new Set(bindings)
  const sourceSet = new Set(sources)
  scrubImDesks(store, projectSet, topicSet, bindingSet)
  scrubSurvivingImSourceMeta(store, sourceSet, projectSet, topicSet, bindingSet)

  const nsClause = placeholders(PROJECT_META_NAMESPACES.length)
  for (const chunk of chunksOf(projectIds)) {
    const pClause = placeholders(chunk.length)
    store.db
      .prepare(`DELETE FROM meta_kv WHERE namespace IN (${nsClause}) AND (key IN (${pClause}) OR scope IN (${pClause}))`)
      .run(...PROJECT_META_NAMESPACES, ...chunk, ...chunk)
  }
  if (topicIds.length) {
    const tKeyNs = placeholders(TOPIC_META_KEY_NAMESPACES.length)
    const tScopeNs = placeholders(TOPIC_META_SCOPE_NAMESPACES.length)
    for (const chunk of chunksOf(topicIds)) {
      const tClause = placeholders(chunk.length)
      store.db
        .prepare(`DELETE FROM meta_kv WHERE namespace IN (${tKeyNs}) AND key IN (${tClause})`)
        .run(...TOPIC_META_KEY_NAMESPACES, ...chunk)
      store.db
        .prepare(`DELETE FROM meta_kv WHERE namespace IN (${tScopeNs}) AND scope IN (${tClause})`)
        .run(...TOPIC_META_SCOPE_NAMESPACES, ...chunk)
    }
  }

  for (const [ns, pick] of [
    ['wiki-grant', (k: string) => (k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : '')],
    ['wiki-pinned', (k: string) => (k.includes(':') ? k.slice(0, k.indexOf(':')) : '')],
  ] as const) {
    const rows = store
      .stmt(`SELECT key, scope FROM meta_kv WHERE namespace = '${ns}'`)
      .all() as Array<{ key: string; scope: string }>
    for (const row of rows) {
      if (projectSet.has(pick(String(row.key))) || projectSet.has(String(row.scope))) {
        store.removeMeta(ns, String(row.key))
      }
    }
  }
  scrubTopicScopedMeta(store, topicSet, bindingSet, sourceSet)

  return {
    deletedProjects: projectIds.length,
    deletedTopics: topicIds.length,
    detachedWikis,
    deletedTopicSnapshots: topicSnapshots,
    filesToUnlink: {
      files: filePaths,
      imSecrets,
      captures: capturePaths,
      checkpoints: [...checkpointPathSet],
    },
  }
}

export function deleteTopicCascade(
  store: Store,
  opts: { id: string; cascadeIm?: boolean },
): TopicDeleteCascadeResult {
  const topic = store.needTopic(required(opts.id, '话题'))
  const tid = topic.id

  const inflightRow = store.stmt('SELECT COUNT(*) AS n FROM inflight WHERE topic_id = ?').get(tid) as { n: number }
  ensure(Number(inflightRow.n) === 0, '当前对话正在执行中，请先停止后再删除', 409, 'TOPIC_INFLIGHT')

  const runningOpRows = store
    .stmt("SELECT origin_json FROM operations WHERE state = 'running'")
    .all() as Array<{ origin_json: string }>
  const hasRunningOp = runningOpRows.some((r) => {
    try {
      return (JSON.parse(String(r.origin_json)) as { topic?: unknown })?.topic === tid
    } catch {
      return false
    }
  })
  ensure(!hasRunningOp, '当前对话关联的操作仍在运行中，请等待完成后再删除', 409, 'OPERATION_RUNNING')

  const unconfirmedRow = store
    .stmt("SELECT COUNT(*) AS n FROM transfers WHERE (topic_id = ? OR target_topic_id = ?) AND state = 'unconfirmed'")
    .get(tid, tid) as { n: number }
  ensure(Number(unconfirmedRow.n) === 0, '当前对话存在未确认的工作区移交，请先完成对账后再删除', 409, 'TRANSFER_UNCONFIRMED')

  const { bindings, sources, sourceFiles } = collectImRefs(store, [], [tid])
  if ((bindings.length > 0 || sources.length > 0) && !opts.cascadeIm) {
    throw faultWithDetail('当前对话关联了外部聊天绑定或事件来源，请确认一并解除', 409, 'IM_BINDING_ACTIVE', {
      bindings: bindings.length,
      sources: sources.length,
    })
  }

  const capturePaths = (
    store.stmt('SELECT snapshot_json FROM captures WHERE topic_id = ?').all(tid) as Array<{ snapshot_json: string }>
  )
    .map((r) => extractFilePathFromJson(r.snapshot_json))
    .filter((p): p is string => Boolean(p))
  const checkpointMeta = store.getMeta<{ filePath?: string }>('checkpoint', tid)
  const checkpoints = checkpointMeta?.filePath ? [checkpointMeta.filePath] : []

  const unboundWorkItems = Number(
    store.stmt('UPDATE work_items SET topic_id = NULL, version = version + 1 WHERE topic_id = ?').run(tid).changes,
  )
  const disabledRules = Number(
    store
      .stmt("UPDATE schedule_rules SET topic_id = NULL, enabled = 0, next_at = NULL, error = '关联话题已删除' WHERE topic_id = ?")
      .run(tid).changes,
  )
  store.stmt('UPDATE schedule_fires SET topic_id = NULL WHERE topic_id = ?').run(tid)

  const transferIds = (
    store.stmt('SELECT id FROM transfers WHERE topic_id = ?').all(tid) as Array<{ id: string }>
  ).map((r) => String(r.id))
  store.stmt('UPDATE transfers SET target_topic_id = NULL WHERE target_topic_id = ?').run(tid)
  store.stmt('DELETE FROM transfers WHERE topic_id = ?').run(tid)
  for (const trId of transferIds) store.removeMeta('transfer-meta', trId)

  for (const sql of [
    'UPDATE topics SET from_topic_id = NULL WHERE from_topic_id = ?',
    'DELETE FROM events WHERE topic_id = ?',
    'DELETE FROM receipts WHERE topic_id = ?',
    'DELETE FROM outbox WHERE topic_id = ?',
    'DELETE FROM pending_requests WHERE topic_id = ?',
    'DELETE FROM scopes WHERE topic_id = ?',
    'DELETE FROM captures WHERE topic_id = ?',
    'DELETE FROM topics WHERE id = ?',
  ]) {
    store.stmt(sql).run(tid)
  }

  const imSecrets = deleteImGraph(store, [], [tid], bindings, sources, sourceFiles)
  const emptyProjects = new Set<string>()
  const topicSet = new Set([tid])
  const bindingSet = new Set(bindings)
  const sourceSet = new Set(sources)
  scrubImDesks(store, emptyProjects, topicSet, bindingSet)
  scrubSurvivingImSourceMeta(store, sourceSet, emptyProjects, topicSet, bindingSet)

  for (const ns of TOPIC_META_KEY_NAMESPACES) store.removeMeta(ns, tid)
  for (const ns of TOPIC_META_SCOPE_NAMESPACES) {
    store.stmt('DELETE FROM meta_kv WHERE namespace = ? AND scope = ?').run(ns, tid)
  }
  scrubTopicScopedMeta(store, topicSet, bindingSet, sourceSet)

  return {
    topicSnapshot: topic,
    unboundWorkItems,
    disabledRules,
    filesToUnlink: { imSecrets, captures: capturePaths, checkpoints },
  }
}

function countSql(store: Store, sql: string, ...args: any[]): number {
  return Number((store.stmt(sql).get(...args) as { n: number }).n)
}

export function removeMachineCascade(
  store: Store,
  impact: MachineRemoveImpact,
  opts: { forceUnbind?: boolean },
): MachineRemoveCascadeResult {
  const nid = impact.id
  if (impact.online) throw faultWithDetail('机器当前在线，请先停止节点后再移除', 409, 'NODE_ONLINE', { id: nid })
  if (impact.inflight > 0) throw faultWithDetail('该机器仍有在途执行任务，无法移除', 409, 'NODE_INFLIGHT', { inflight: impact.inflight })
  if (impact.runningOperations > 0) {
    throw faultWithDetail('该机器仍有正在运行的操作，请等待完成后再移除', 409, 'NODE_OPERATION_RUNNING', { runningOperations: impact.runningOperations })
  }
  if (impact.unconfirmedTransfers > 0) {
    throw faultWithDetail('该机器仍有未确认的工作区移交，请先完成对账后再移除', 409, 'NODE_TRANSFER_UNCONFIRMED', { unconfirmedTransfers: impact.unconfirmedTransfers })
  }
  if ((impact.activeTopics > 0 || impact.queuedOutbox > 0) && !opts.forceUnbind) {
    throw faultWithDetail('该机器仍绑定了活跃对话或待发送队列，请确认强制解绑后移除', 409, 'NODE_HAS_BINDINGS', {
      activeTopics: impact.activeTopics, archivedTopics: impact.archivedTopics,
      projects: impact.projects.length, projectNames: impact.projects.map((p) => p.name), queuedOutbox: impact.queuedOutbox,
    })
  }
  const topicIds = (store.stmt('SELECT id FROM topics WHERE node = ?').all(nid) as Array<{ id: string }>).map((r) => String(r.id))
  execByIds(store, 'DELETE FROM pending_requests WHERE topic_id IN', topicIds)
  store.stmt("UPDATE topics SET node = '', driver = '', cwd = '', thread = NULL, revision = COALESCE(revision, 0) + 1 WHERE node = ?").run(nid)
  for (const row of store.stmt('SELECT job_json FROM outbox WHERE node_id = ?').all(nid) as Array<{ job_json: string }>) {
    const job = parseJsonSafe<{ command?: { op?: string; input?: { id?: string } } }>(row.job_json)
    if (job?.command?.op === 'send' && typeof job.command.input?.id === 'string') {
      const receipt = store.getReceipt(job.command.input.id)
      if (receipt && !TERMINAL_OUTBOX_RECEIPT_STATES.has(receipt.state)) store.putReceipt({ ...receipt, state: 'failed' })
    }
  }
  const clearedOutbox = Number(store.stmt('DELETE FROM outbox WHERE node_id = ?').run(nid).changes)
  const unboundProjects: string[] = [], unboundProjectNames: string[] = []
  for (const project of store.listProjects()) {
    const hasDefault = project.node === nid, hasAllow = Boolean(project.machines?.includes(nid))
    if (!hasDefault && !hasAllow) continue
    const nextMachines = project.machines ? project.machines.filter((m) => m !== nid) : undefined
    store.putProject({
      ...project,
      ...(hasDefault ? { node: undefined, driver: undefined, cwd: undefined } : {}),
      machines: nextMachines?.length ? nextMachines : undefined,
    })
    unboundProjects.push(project.id)
    unboundProjectNames.push(project.name)
  }
  const evictedGrantTopics = (
    store.stmt('SELECT DISTINCT topic_id FROM scopes WHERE node_id = ? AND topic_id IS NOT NULL').all(nid) as Array<{ topic_id: string }>
  ).map((r) => String(r.topic_id))
  store.stmt('DELETE FROM scopes WHERE node_id = ?').run(nid)
  store.stmt('DELETE FROM login_attempts WHERE node_id = ?').run(nid)
  store.scrubNodeSecondaryRefs(nid, NODE_META_KEY_NAMESPACES, NODE_META_PREFIX_NAMESPACES)
  store.stmt('DELETE FROM machines WHERE id = ?').run(nid)
  return { id: nid, name: impact.name, unboundTopics: topicIds.length, unboundProjects, unboundProjectNames, clearedOutbox, evictedGrantTopics }
}

export { countSql }
