import { createHash } from 'node:crypto'
import { constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FileRef, Project, Topic } from '../contracts/api.ts'
import { ensure, uid } from '../contracts/errors.ts'
import { canonicalDigest } from '../host/hub.ts'
import type { Work } from '../modules/work.ts'
import { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'
import { renameWithRetry } from './delta.ts'
import { migrateIdentity } from './v73/identity.ts'
import { migrateSkillsAndIm } from './v73/skills-im.ts'
import { migrateWiki, type WikiHeadWatermark } from './v73/wiki.ts'
import { assertRestoreGuard, migrateWorkAndState } from './v73/work-state.ts'

export type Row = Record<string, any>
export interface Import44Options { filesRoot?: string; allowRestorePending?: boolean }
export interface V73Context {
  db: DatabaseSync; store: Store; stage: string; backupRoot: string; filesRoot: string; now: number
  sql: (statement: string) => Iterable<Row>; setting: <T = any>(key: string, fallback?: T) => T
  settingObject: (key: string) => Row | undefined; allSettings: () => Array<{ key: string; raw: string; value: unknown }>
  parseJson: <T = any>(raw: string | null | undefined, fallback: T) => T; parseTs: (s: string | null | undefined) => number
  recordGap: (type: string, id: string) => void; machineIdToUid: Map<string, string>
  resolveMachineUid: (id: string | null | undefined) => string | undefined; projectScope: (row: Row) => string
  topicForProject: (projectId: string | null | undefined) => string; validProjectIds: Set<string>
}

/** All 36 v73 user tables explicitly migrated or preserved (zero silent drops). */
export const MIGRATED_TABLES = new Set([
  'account', 'action_card', 'approval', 'config_proposal', 'desktop_client', 'front_desk', 'im_group_binding', 'im_group_context',
  'inbound_key', 'inbound_receipt_reply', 'inbound_source', 'input', 'login_state', 'machine', 'machine_login', 'machine_login_refusal',
  'message', 'outbox', 'project', 'project_file', 'project_lead', 'push', 'router_context', 'router_segment', 'run', 'setting',
  'skill_source', 'task', 'trigger_cursor', 'trigger_fire', 'trigger_rule', 'usage', 'wiki_commit', 'wiki_grant', 'wiki_page', 'wiki_vault',
])

/** All 20 v73 legacy-bloat tables explicitly classified as dropped (with active pre-cutover checks). */
export const DROPPED_LEGACY_TABLES = new Set([
  'accepted_event', 'breaker_scope', 'change', 'compute_instance', 'compute_operation', 'consolidation_attempt', 'consolidation_cursor',
  'machine_invite', 'machine_material', 'machine_replacement_plan', 'node_pool', 'notification_batch', 'perf_lead_poll', 'perf_task_state',
  'project_file_cleanup', 'project_files_cleanup', 'router_call', 'router_exchange', 'router_template', 'work_cleanup',
])

const COMPLETED_IN_STATES = new Set(['done', 'processed', 'completed'])
const COMPLETED_OUT_STATES = new Set(['done', 'processed', 'sent', 'completed'])
const TERMINAL_PLAN_STATES = new Set(['committed', 'cancelled', 'expired', 'aborted', 'failed', 'done', 'completed'])
const parseTimestamp = (s: string | null | undefined): number => (s ? Date.parse(s) || 0 : 0)
const projectScope = (r: Row): string => r.lead_id || r.project_id

export const normalizeLegacyDriver = (raw: unknown): string => {
  const s = typeof raw === 'string' ? raw.trim() : ''
  return s.toLowerCase() === 'gemini' ? 'agy' : s
}

export const normalizeLegacyPlatform = (raw: unknown): string =>
  String(raw ?? '').trim().toLowerCase().split(/\s+/)[0] ?? ''

export const normalizeLegacyUser = (raw: unknown, platform: string): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (platform === 'win32') {
    const idx = trimmed.lastIndexOf('\\')
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
  }
  return trimmed
}

export function normalizeExecutorFields(value: unknown): unknown {
  if (typeof value === 'string') return normalizeLegacyDriver(value)
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => (item && typeof item === 'object' ? normalizeExecutorFields(item) : item))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((k === 'executor' || k === 'driver' || k === 'adapter') && typeof v === 'string') out[k] = normalizeLegacyDriver(v)
    else if (v && typeof v === 'object') out[k] = normalizeExecutorFields(v)
    else out[k] = v
  }
  return out
}

function parseJson<T = any>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function validatePart(id: string): string {
  ensure(typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id), '不支持的旧文件编号')
  return id
}

async function digestFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

interface EvaluatedContext { row: Row; launch: Row; cwd: string; node: string; driver: string; ref: string; trusted: boolean }

function evaluateContext(row: Row, machineIdToUid: Map<string, string>): EvaluatedContext {
  const launch = parseJson<Row>(row.launch_json, {})
  const cwd = String(launch.router_cwd?.path ?? launch.code_dir ?? launch.cwd ?? '')
  const node = String(row.host_machine_uid ?? launch.native_machine_uid ?? '')
  const driver = normalizeLegacyDriver(launch.executor), ref = String(row.session_ref ?? '')
  const trusted = Boolean(
    ref && cwd && node && driver && launch.machine_id && machineIdToUid.get(String(launch.machine_id)) === node &&
    launch.privilege_domain === 'trusted' && launch.execution_origin === 'owner' && launch.native_profile &&
    launch.local_access === 'controller' && !row.credential_ref,
  )
  return { row, launch, cwd, node, driver, ref, trusted }
}

function selectBestContext(rows: Row[], machineIdToUid: Map<string, string>): EvaluatedContext | undefined {
  if (!rows.length) return undefined
  const evaluated = rows.map((row) => evaluateContext(row, machineIdToUid))
  const pickLast = (pred: (c: EvaluatedContext) => boolean) => {
    for (let i = evaluated.length - 1; i >= 0; i -= 1) if (pred(evaluated[i]!)) return evaluated[i]
  }
  return pickLast((c) => c.row.state === 'open' && c.trusted)
    ?? pickLast((c) => c.row.state === 'open' && !c.row.credential_ref)
    ?? pickLast((c) => c.trusted)
    ?? evaluated.at(-1)
}

function normalizeAttachments(raw: unknown, linkedFiles: Row[]): FileRef[] {
  const seen = new Set<string>(), out: FileRef[] = []
  const push = (path: string, name: string, mime?: string) => {
    if (!path || seen.has(path)) return
    seen.add(path); out.push({ path, name, ...(mime ? { mime } : {}) })
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>, path = String(o.path ?? o.id ?? '')
      push(path, String(o.name ?? path), typeof o.mime === 'string' && o.mime ? o.mime : undefined)
    }
  }
  for (const f of linkedFiles) push(String(f.id), String(f.name ?? f.id), typeof f.mime === 'string' && f.mime ? f.mime : undefined)
  return out
}

function auditLegacyDroppedTables(db: DatabaseSync, present: Set<string>, now: number, recordGap: (type: string, id: string) => void): void {
  const checks: Array<[string, string, string, string]> = [
    ['router_call', 'SELECT id FROM router_call WHERE finished_at IS NULL ORDER BY rowid', 'id', 'unfinishedRouterCalls'],
    ['compute_operation', "SELECT id FROM compute_operation WHERE state IN ('queued', 'pending', 'unknown') ORDER BY rowid", 'id', 'activeComputeOperations'],
    ['notification_batch', "SELECT batch_key FROM notification_batch WHERE status NOT IN ('sent', 'flushed', 'delivered', 'closed', 'done', 'completed', 'expired', 'cancelled') ORDER BY rowid", 'batch_key', 'openNotificationBatches'],
  ]
  for (const [table, query, col, gap] of checks) {
    if (!present.has(table)) continue
    for (const r of db.prepare(query).all() as Row[]) recordGap(gap, String(r[col]))
  }
  if (present.has('machine_replacement_plan')) {
    for (const r of db.prepare('SELECT plan_id, expires_at, decision_json FROM machine_replacement_plan WHERE committed_at IS NULL ORDER BY rowid').all() as Row[]) {
      const exp = parseTimestamp(r.expires_at)
      if (exp > 0 && exp <= now) continue
      const dec = parseJson<Row>(r.decision_json, {})
      const state = typeof dec.state === 'string' ? dec.state : typeof dec.status === 'string' ? dec.status : ''
      if (TERMINAL_PLAN_STATES.has(state)) continue
      recordGap('pendingReplacementPlans', String(r.plan_id))
    }
  }
}

// Input is a 2.9.44 backup (or stopped data directory). Never upgrade or open it as a live target.
// The entire target remains unpublished until all rows, bundles, and files pass reconciliation.
export async function import44(source: string, dest: string, options: Import44Options = {}) {
  const backupRoot = realpathSync(dirname(source)), filesRoot = realpathSync(options.filesRoot ?? dirname(source)), output = resolve(dest)
  ensure(!existsSync(output) && !inside(backupRoot, output) && !inside(filesRoot, output), '目标必须是备份目录外的新目录')

  const db = new DatabaseSync(source, { readOnly: true }), stage = `${output}.s-${uid().slice(0, 8)}`
  const stats: Record<string, number> = {}, gaps: Record<string, string[]> = {}
  const recordGap = (type: string, id: string) => { (gaps[type] ??= []).push(id) }
  let store: Store | undefined, published = false

  try {
    const now = Date.now()
    db.exec('PRAGMA query_only=on;PRAGMA trusted_schema=off;BEGIN')
    ensure(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok', '旧账本完整性检查失败')

    const settingStmt = db.prepare('SELECT value_json FROM setting WHERE key=? ORDER BY rowid DESC LIMIT 1')
    const setting = <T = any>(key: string, fallback?: T): T => {
      const row = settingStmt.get(key) as { value_json?: string } | undefined
      return row?.value_json === undefined ? (fallback as T) : parseJson<T>(row.value_json, fallback as T)
    }
    const settingObject = (key: string): Row | undefined => {
      const val = setting<unknown>(key, undefined)
      const parsed = typeof val === 'string' ? parseJson<unknown>(val, undefined) : val
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Row) : undefined
    }
    ensure(setting('schema_version') === 73, '只接受 2.9.44 的 v73 账本')

    const sql = (statement: string) => db.prepare(statement).iterate() as Iterable<Row>
    const presentTables = new Set<string>(), migratedTables: string[] = [], droppedLegacyTables: string[] = [], unaccountedTables: string[] = []
    for (const table of sql("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
      ensure(/^\w+$/.test(table.name), '未知的数据表名称')
      const count = Number(db.prepare(`SELECT count(*) AS n FROM "${table.name}"`).get()!.n)
      stats[table.name] = count; presentTables.add(table.name)
      if (MIGRATED_TABLES.has(table.name)) migratedTables.push(table.name)
      else if (DROPPED_LEGACY_TABLES.has(table.name)) droppedLegacyTables.push(table.name)
      else { unaccountedTables.push(table.name); if (count > 0) recordGap('unaccountedTables', `${table.name}:${count}`) }
    }
    auditLegacyDroppedTables(db, presentTables, now, recordGap)

    store = new Store(join(stage, 'host.db'))
    const s = store
    const allSettings = () => [...sql('SELECT key, value_json FROM setting ORDER BY rowid')].map((r) => ({ key: String(r.key), raw: String(r.value_json ?? ''), value: parseJson<unknown>(r.value_json, r.value_json) }))
    const allMachines = [...sql('SELECT * FROM machine ORDER BY rowid')], machineIdToUid = new Map<string, string>()
    for (const m of allMachines) if (m.id && m.uid) machineIdToUid.set(String(m.id), String(m.uid))
    const resolveMachineUid = (id: string | null | undefined) => (id ? (machineIdToUid.get(String(id)) ?? String(id)) : undefined)

    const firstTopicByProject = new Map<string, string>(), validProjectIds = new Set<string>()
    const ctx: V73Context = {
      db, store: s, stage, backupRoot, filesRoot, now, sql, setting, settingObject, allSettings, parseJson,
      parseTs: parseTimestamp, recordGap, machineIdToUid, resolveMachineUid, projectScope,
      topicForProject: (pid) => (pid ? (firstTopicByProject.get(String(pid)) ?? '') : ''), validProjectIds,
    }
    assertRestoreGuard(ctx, options.allowRestorePending)

    const identities = setting<Record<string, Row>>('project_identities_v1', {}) ?? {}
    const sidebarGroups = setting<Row | undefined>('project_sidebar_groups_v1', undefined)
    const projectContactsMap = settingObject('project_contacts')
    const foldersByUid = new Map<string, Set<string>>(), projects = [...sql('SELECT * FROM project ORDER BY rowid')]
    const sourcesByProject = new Map<string, Array<{ id?: string; machineUid: string; path: string }>>()
    for (const p of projects) {
      const list: Array<{ id?: string; machineUid: string; path: string }> = []
      for (const src of parseJson<Row[]>(p.sources_json, [])) {
        const machineUid = typeof src?.machine_uid === 'string' && src.machine_uid ? src.machine_uid : resolveMachineUid(src?.machine_id)
        if (src?.kind === 'folder' && machineUid && typeof src.path === 'string' && src.path) {
          (foldersByUid.get(machineUid) ?? (foldersByUid.set(machineUid, new Set()), foldersByUid.get(machineUid)!)).add(src.path)
          list.push({ id: typeof src.id === 'string' ? src.id : undefined, machineUid, path: src.path })
        }
      }
      if (list.length) sourcesByProject.set(p.id, list)
    }
    const contextsBySegment = new Map<string, Row[]>()
    for (const row of sql('SELECT * FROM router_context ORDER BY created_at, id')) {
      if (row.segment_id) (contextsBySegment.get(row.segment_id) ?? (contextsBySegment.set(row.segment_id, []), contextsBySegment.get(row.segment_id)!)).push(row)
    }
    const filesByMessage = new Map<string, Row[]>()
    for (const f of sql('SELECT * FROM project_file ORDER BY rowid')) {
      if (f.message_id) (filesByMessage.get(f.message_id) ?? (filesByMessage.set(f.message_id, []), filesByMessage.get(f.message_id)!)).push(f)
    }

    let importedMessages = 0, domainSummary: Record<string, unknown> = {}
    s.write(() => {
      if (sidebarGroups && typeof sidebarGroups === 'object') s.putMeta('sidebarGroups', 'default', sidebarGroups)

      for (const m of allMachines) {
        if (m.ephemeral || m.left_at || m.destroyed_at || m.pool_id) continue
        const uidVal = String(m.uid), paired = settingObject(`paired_node_user.${uidVal}`)
        const platform = normalizeLegacyPlatform(m.platform)
        const user = normalizeLegacyUser(paired?.user, platform)
        if (paired) {
          s.putMeta('pairedNodeUser', uidVal, { ...paired, ...(user ? { user } : {}), ...(platform ? { platform } : {}) }, uidVal)
        }
        s.putMachine({ id: uidVal, name: String(m.note || m.host || m.id), user, online: false, platform, drivers: [], folders: [...(foldersByUid.get(uidVal) ?? [])] })
        s.putMeta('legacyMachine', String(m.id), { id: String(m.id), uid: uidVal, host: String(m.host ?? ''), nodeId: String(m.node_id ?? '') }, uidVal)
      }

      const projectSchedulerMap = new Map<string, boolean>()
      const routerAccountByProject = new Map<string, string>()
      const rawContactsByProject = new Map<string, string[]>()
      const leadDefaultsById = new Map<string, { machineUid?: string; sourceId?: string }>()
      const collectContacts = (id: string, rowContacts?: unknown) => {
        const raw = [
          ...(Array.isArray(rowContacts) ? rowContacts : []),
          ...(Array.isArray(setting<unknown>(`project_contacts.${id}`, undefined)) ? (setting<unknown[]>(`project_contacts.${id}`, []) ?? []) : []),
          ...(Array.isArray(projectContactsMap?.[id]) ? (projectContactsMap[id] as unknown[]) : []),
        ].filter((v): v is string => typeof v === 'string' && Boolean(v))
        if (raw.length) rawContactsByProject.set(id, raw)
      }
      for (const p of projects) {
        const schedulerRaw = setting<unknown>(`project_scheduler.${p.id}`, undefined), schedulerEnabled = schedulerRaw === undefined ? true : schedulerRaw === true
        projectSchedulerMap.set(p.id, schedulerEnabled)
        const pnm = settingObject(`project_native_machines.${p.id}`)
        if (pnm) s.putMeta('projectNativeMachines', p.id, pnm, p.id)
        const resolvedMachines = pnm && !pnm.inherited && Array.isArray(pnm.machines)
          ? [...new Set(pnm.machines.map((e: Row) => (typeof e?.machine_uid === 'string' ? e.machine_uid : '')).filter(Boolean))]
          : [...new Set(parseJson<string[]>(p.machines_json, []).map((id) => machineIdToUid.get(id) ?? id).filter(Boolean))]
        if (identities[p.id]) s.putMeta('projectIdentity', p.id, identities[p.id], p.id)
        if (typeof p.router_account === 'string' && p.router_account) routerAccountByProject.set(p.id, p.router_account)
        collectContacts(p.id, parseJson<unknown>(p.contacts_json, undefined))
        s.putProject({ id: p.id, name: p.name, order: p.sort_order, icon: identities[p.id]?.value, machines: resolvedMachines, group: p.category ?? undefined, archived: Boolean(p.archived_at), mcp: true, chat: !p.paused_at && schedulerEnabled } satisfies Project)
        validProjectIds.add(p.id)
      }

      for (const c of sql('SELECT * FROM project_lead ORDER BY rowid')) {
        s.needProject(c.project_id)
        if (typeof c.router_account === 'string' && c.router_account) routerAccountByProject.set(c.id, c.router_account)
        const defaultMachineUid = resolveMachineUid(c.default_machine_id)
        const defaultSourceId = typeof c.default_source_id === 'string' && c.default_source_id ? c.default_source_id : undefined
        if (defaultMachineUid || defaultSourceId) leadDefaultsById.set(c.id, { machineUid: defaultMachineUid, sourceId: defaultSourceId })
        collectContacts(c.id, parseJson<unknown>(c.contacts_json, undefined))
        s.putProject({ id: c.id, parent: c.project_id, name: c.name, note: c.charter, mcp: true, chat: !c.paused_at && (projectSchedulerMap.get(c.project_id) ?? true), order: c.sort_order, archived: c.state === 'retired' })
        validProjectIds.add(c.id)
      }

      const explicitWorkTitles = new Set<string>()
      const primaryTopicByProject = new Map<string, { node: string; driver: string; cwd: string; bound: boolean }>()
      for (const row of sql('SELECT * FROM router_segment ORDER BY seq')) {
        const project = projectScope(row), selected = selectBestContext(contextsBySegment.get(row.id) ?? [], machineIdToUid)
        const workspace = settingObject(`native_workspace.${row.id}`)
        if (workspace) s.putMeta('nativeWorkspace', row.id, workspace, project)
        const explicitTitle = setting<unknown>(`work_title.${row.id}`, undefined)
        const title = typeof explicitTitle === 'string' && explicitTitle.trim() ? (explicitWorkTitles.add(row.id), explicitTitle.trim()) : `话题 ${row.seq}`
        const cwd = selected?.cwd || (typeof workspace?.path === 'string' ? workspace.path : ''), node = selected?.node ?? '', driver = selected?.driver ?? '', ref = selected?.ref ?? ''
        const topic: Topic = { id: row.id, project, node, driver, cwd, revision: Number(row.model_selection_version ?? 0), updated: parseTimestamp(row.created_at), settings: {}, name: title }
        const bound = Boolean(selected?.trusted && selected.row.state === 'open')
        if (bound) topic.thread = ref
        else { recordGap('unboundTopics', row.id); if (ref) s.putMeta('priorThread', row.id, { ref, node, cwd, driver }, project); topic.node = '' }
        const prevPrimary = primaryTopicByProject.get(project)
        if ((node || cwd || driver) && (!prevPrimary || bound || !prevPrimary.bound)) {
          primaryTopicByProject.set(project, { node, driver, cwd, bound })
        }
        s.putTopic(topic)
        if (!firstTopicByProject.has(project)) firstTopicByProject.set(project, row.id)
        s.putWork<Work>({ id: row.id, topic: row.id, name: topic.name, project, state: row.closed_at ? 'done' : 'open', notes: [], version: 0, at: topic.updated })
      }

      // Populate migrated project defaults (node/driver/cwd) & contact relationships (D-01, D-17).
      const permanentMachines = s.listMachines()
      const machineByUid = new Map(permanentMachines.map((m) => [m.id, m]))
      const accountExecutor = new Map<string, string>(), machineExecutor = new Map<string, string>()
      for (const a of sql('SELECT id, executor FROM account ORDER BY rowid')) {
        const drv = normalizeLegacyDriver(a.executor)
        if (drv) accountExecutor.set(String(a.id), drv)
      }
      for (const ml of sql('SELECT id, machine_uid, machine_id, executor FROM machine_login ORDER BY rowid')) {
        const drv = normalizeLegacyDriver(ml.executor), mUid = String(ml.machine_uid || resolveMachineUid(ml.machine_id) || '')
        if (drv) {
          accountExecutor.set(String(ml.id), drv)
          if (mUid && !machineExecutor.has(mUid)) machineExecutor.set(mUid, drv)
        }
      }
      const orderedProjects = [...s.listProjects()].sort((a, b) => Number(Boolean(a.parent)) - Number(Boolean(b.parent)))
      for (const proj of orderedProjects) {
        const parent = proj.parent ? s.getProject(proj.parent) : undefined
        const allowedMachines = permanentMachines.filter((m) =>
          [proj, parent].every((sc) => !sc?.machines?.length || sc.machines.includes(m.id)),
        )
        const isAllowed = (id?: string) => Boolean(id && allowedMachines.some((m) => m.id === id))
        const ld = leadDefaultsById.get(proj.id), topicHint = primaryTopicByProject.get(proj.id)
        const ownSources = sourcesByProject.get(proj.id) ?? (parent ? sourcesByProject.get(parent.id) : undefined) ?? []
        const matchedSource = ld?.sourceId ? ownSources.find((src) => src.id === ld.sourceId) : undefined
        const allowedSource = ownSources.find((src) => isAllowed(src.machineUid))

        const resolvedNode =
          (isAllowed(ld?.machineUid) ? ld!.machineUid : undefined) ??
          (isAllowed(matchedSource?.machineUid) ? matchedSource!.machineUid : undefined) ??
          (isAllowed(topicHint?.node) ? topicHint!.node : undefined) ??
          allowedSource?.machineUid ??
          (isAllowed(parent?.node) ? parent!.node : undefined) ??
          allowedMachines.find((m) => m.folders.length > 0)?.id ??
          allowedMachines[0]?.id

        const machine = resolvedNode ? machineByUid.get(resolvedNode) : undefined
        const candidateCwds = [
          matchedSource?.machineUid === resolvedNode ? matchedSource?.path : undefined,
          topicHint?.node === resolvedNode ? topicHint?.cwd : undefined,
          ownSources.find((src) => src.machineUid === resolvedNode)?.path,
          parent?.node === resolvedNode ? parent?.cwd : undefined,
          machine?.folders[0],
        ].filter((v): v is string => Boolean(v))
        const resolvedCwd =
          candidateCwds.find((dir) => machine?.folders.includes(dir)) ??
          machine?.folders[0] ??
          candidateCwds[0]

        const routerModel = settingObject(`router.model:${proj.id}`)
        const routerModelDrv = normalizeLegacyDriver(routerModel?.root?.executor ?? routerModel?.executor)
        const resolvedDriver =
          topicHint?.driver ||
          routerModelDrv ||
          accountExecutor.get(routerAccountByProject.get(proj.id) ?? '') ||
          parent?.driver ||
          (resolvedNode ? machineExecutor.get(resolvedNode) : undefined) ||
          (resolvedNode && resolvedCwd ? 'codex' : undefined)

        const rawContacts = rawContactsByProject.get(proj.id)
        const contacts = rawContacts
          ? [...new Set(rawContacts.filter((cid) => cid !== proj.id && validProjectIds.has(cid)))]
          : undefined

        let dirty = false
        if (!proj.node && resolvedNode) { proj.node = resolvedNode; dirty = true }
        if (!proj.cwd && resolvedCwd) { proj.cwd = resolvedCwd; dirty = true }
        if (!proj.driver && resolvedDriver) { proj.driver = resolvedDriver; dirty = true }
        if (contacts?.length && !proj.contacts?.length) { proj.contacts = contacts; dirty = true }
        if (dirty) s.putProject(proj)
      }

      const notes = new Map<string, Work>()
      for (const row of sql('SELECT * FROM message ORDER BY at, id')) {
        const at = parseTimestamp(row.at), files = normalizeAttachments(parseJson<unknown>(row.attachments_json, []), filesByMessage.get(row.id) ?? [])
        if (!row.segment_id) {
          recordGap('messagesWithoutTopic', row.id)
          s.putMeta('legacy-unassigned-message', String(row.id), { id: String(row.id), projectId: row.project_id ? String(row.project_id) : null, leadId: row.lead_id ? String(row.lead_id) : null, channel: String(row.channel), externalId: String(row.external_id), direction: String(row.direction), actor: row.actor ? String(row.actor) : null, text: String(row.text ?? ''), state: row.state ? String(row.state) : null, at, files }, projectScope(row) || '')
          continue
        }
        const topic = s.needTopic(row.segment_id)
        ensure(topic.project === projectScope(row), '历史消息与话题项目不一致')
        importedMessages += 1
        if (row.direction === 'in') {
          const completed = COMPLETED_IN_STATES.has(String(row.state ?? '')), digest = canonicalDigest([topic.id, row.text, files.length ? files : undefined, undefined])
          if (completed) {
            s.insertEntryEvent(topic.id, { id: row.id, type: 'user', text: row.text, state: 'completed', turn: row.id, detail: { channel: row.channel, legacy: true, legacyId: row.id, completed: true, files } }, at, `history:${row.id}`)
            s.putReceipt({ id: row.id, topic: topic.id, digest, state: 'completed', at })
          } else {
            const originalState = String(row.state ?? 'unknown')
            s.insertEntryEvent(topic.id, { id: row.id, type: 'user', text: row.text, state: 'unconfirmed', turn: row.id, detail: { channel: row.channel, legacy: true, legacyId: row.id, unconfirmed: true, originalState, files } }, at, `history:${row.id}`)
            s.insertEntryEvent(topic.id, { id: row.id, type: 'status', text: '历史请求尚未确认，未自动重放。', state: 'unconfirmed', turn: row.id, detail: { legacy: true, legacyId: row.id, originalState } }, at, `history:${row.id}:status`)
            s.putReceipt({ id: row.id, topic: topic.id, digest, state: 'unconfirmed', at })
          }
          if (['console', 'wecom', 'weixin'].includes(row.channel)) {
            const w = notes.get(topic.id) ?? s.needWork<Work>(topic.id)
            if (!explicitWorkTitles.has(topic.id) && !w.notes.length && row.text) topic.name = w.name = row.text.slice(0, 60)
            w.notes.push({ id: row.id, kind: 'request', text: row.text, by: row.channel, at }); w.at = at; w.version++; notes.set(w.id, w)
          }
        } else {
          const isAnswer = Boolean(row.final) || row.state === 'done', completed = isAnswer || COMPLETED_OUT_STATES.has(String(row.state ?? ''))
          s.insertEntryEvent(topic.id, { id: row.id, type: isAnswer ? 'answer' : 'progress', text: row.text, state: completed ? 'completed' : (row.state ?? undefined), turn: row.id, detail: { channel: row.channel, legacy: true, legacyId: row.id, ...(completed ? { completed: true } : {}), files } }, at, `history:${row.id}`)
        }
        topic.updated = at; s.putTopic(topic)
      }
      for (const w of notes.values()) s.putWork(w)

      domainSummary = { identity: migrateIdentity(ctx), skillsIm: migrateSkillsAndIm(ctx), workState: migrateWorkAndState(ctx) }
    })

    const wikiRes = await migrateWiki(ctx)
    domainSummary.wiki = { vaults: wikiRes.vaults, restoredBundles: wikiRes.restoredBundles, grants: wikiRes.grants, commits: wikiRes.commits, verifiedPages: wikiRes.verifiedPages }

    mkdirSync(join(stage, 'files'), { mode: 0o700 })
    const baselineFilePaths: string[] = []
    for (const row of sql('SELECT * FROM project_file ORDER BY rowid')) {
      const filePath = join(filesRoot, 'projects', validatePart(row.project_id), 'files', validatePart(row.id))
      if (!existsSync(filePath)) { recordGap('missingFiles', row.id); continue }
      ensure(inside(filesRoot, realpathSync(filePath)) && lstatSync(filePath).isFile(), '附件路径无效')
      const target = join(stage, 'files', row.id)
      copyFileSync(filePath, target, constants.COPYFILE_EXCL)
      ensure(lstatSync(target).size === row.size && (await digestFile(target)) === row.sha256, '附件内容校验失败')
      s.putFile({ path: row.id, name: row.name, project: row.project_id, size: row.size, mime: row.mime })
      baselineFilePaths.push(String(row.id))
    }

    const baselineEventSeq = s.maxEventSeq()
    const tableAccounting = { migrated: migratedTables.sort(), droppedLegacy: droppedLegacyTables.sort(), unaccounted: unaccountedTables.sort() }
    const settingAccounting = (domainSummary.workState as Row | undefined)?.settingAccounting
    const result = {
      stats, gaps, topics: s.listTopics().length, projects: s.listProjects().length, work: s.listWork().length, entries: importedMessages,
      tableAccounting, settingAccounting, domains: domainSummary, wikiHeads: wikiRes.wikiHeads as Record<string, WikiHeadWatermark>, baselineEventSeq,
    }
    ensure(result.projects === stats.project + stats.project_lead && result.topics === stats.router_segment, '项目或话题数量不一致')
    ensure(result.entries + (gaps.messagesWithoutTopic?.length ?? 0) === stats.message, '消息数量不一致')
    ensure(!s.listOutbox().length && !s.countInflight() && !s.listImOutbox().length, '导入不能触发执行或自动发送')

    s.putMeta('migration', 'v73', {
      importedAt: now, importedAtIso: new Date(now).toISOString(), sourceSchema: 73, baselineEventSeq, baselineFilePaths,
      ...(Object.keys(wikiRes.wikiHeads).length ? { wikiHeads: wikiRes.wikiHeads } : {}),
      stats, gaps, tableAccounting, settingAccounting, domains: domainSummary, topics: result.topics, projects: result.projects, work: result.work, entries: result.entries,
    })
    s.checkpoint(); store.close(); store = undefined
    await renameWithRetry(stage, output); published = true
    return result
  } finally {
    store?.close(); db.close()
    if (!published && existsSync(stage)) rmSync(stage, { recursive: true, force: true, maxRetries: 4 })
  }
}
