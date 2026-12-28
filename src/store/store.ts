import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Fault, ensure, options, required, uid } from '../contracts/errors.ts'
import type { Driver, Entry, FileRef, Machine, NativeEvent, Project, Topic } from '../contracts/api.ts'
import type { Job, Packet } from '../contracts/protocol.ts'
import { initHostSchema, initNodeSchema, initOpsSchema } from './schema.ts'

export { Fault, ensure, options, required, uid }

export type StoredFile = FileRef & { project: string; size: number }
export type ReceiptRecord = { id: string; topic: string; digest?: string; state: string; at: number }
export type PendingRequestRecord = { topic: string; request: string; turn?: string; choices?: string[] }
export type BrowserSessionRecord = { id: string; expires: number; device: string }
export type ScopeRecord = { tokenHash: string; projectId: string; topicId?: string; nodeId?: string; actor?: string }
export type LoginAttemptRecord = { id: string; node: string; browser: string }
export type MailRecord = { id: string; from: string; to: string; text: string; at: number }
export type ChangeEvent = { type: 'entry'; entry: Entry } | { type: 'state'; seq: number }
export type NodeWorkRecord = Job & { phase: 'ready' | 'started' }
export type OpsReceiptRecord<T = unknown> = { id: string; digest: string; result: T; at: number }

export type DeleteImpactCounts = {
  topics: number; files: number; imBindings: number; imSources: number; wikis: number
  detachedWikis: Array<{ id: string; name: string }>
  inflight: number; runningOperations: number; unconfirmedTransfers: number
  blockers: { inflight: number; runningOperations: number; unconfirmedTransfers: number }
}

export type ProjectDeleteImpact = DeleteImpactCounts & {
  id: string; name: string; subprojects: Array<{ id: string; name: string }>
  direct: DeleteImpactCounts; withSubprojects: DeleteImpactCounts
}

export type ProjectDeleteCascadeResult = {
  deletedProjects: number; deletedTopics: number; detachedWikis: number; deletedTopicSnapshots: Topic[]
  filesToUnlink: { files: string[]; imSecrets: string[]; captures: string[]; checkpoints: string[] }
}

export type TopicDeleteCascadeResult = {
  topicSnapshot: Topic; unboundWorkItems: number; disabledRules: number
  filesToUnlink: { imSecrets: string[]; captures: string[]; checkpoints: string[] }
}

export function faultWithDetail(message: string, status: number, code: string, detail: unknown): Fault {
  return Object.assign(new Fault(message, status, code), { detail })
}

const PROJECT_META_NAMESPACES = [
  'project-pinned', 'project-meta', 'lead-meta', 'project-logins', 'projectNativeMachines',
  'projectIdentity', 'router-model', 'legacy-entry-grant', 'legacy-node-grant', 'im-dnd',
  'im-digest', 'im-external-queue', 'work-meta', 'work-req', 'handoff-inbox', 'rule-meta',
  'schedule-cursor', 'proposal-meta', 'action-card', 'review-queue', 'mail-meta', 'transfer-meta',
  'checkpoint', 'handoff-copy', 'legacy-usage', 'legacy-front-desk', 'legacy-unassigned-message',
  'legacy-run', 'legacy-approval', 'taskSource', 'nativeWorkspace', 'nativeWork',
  'topic-permission', 'topic-permission-report', 'priorThread', 'inbound-state',
] as const

const TOPIC_META_KEY_NAMESPACES = [
  'priorThread', 'checkpoint', 'nativeWorkspace', 'nativeWork', 'topic-permission', 'topic-permission-report',
] as const

const TOPIC_META_SCOPE_NAMESPACES = ['legacy-turn', 'dead-letter'] as const

type SqlRow = Record<string, any>

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ')
const boolToInt = (value: boolean | undefined): number | null => (value === undefined ? null : value ? 1 : 0)
const intToBool = (value: unknown): boolean | undefined => (value === null || value === undefined ? undefined : Boolean(value))
const parseJson = <T>(raw: unknown): T => JSON.parse(String(raw)) as T
const parseOptionalJson = <T>(raw: unknown): T | undefined => (raw === null || raw === undefined ? undefined : (JSON.parse(String(raw)) as T))

function chunksOf<T>(items: readonly T[], size = 400): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function extractFilePathFromJson(raw: unknown): string | undefined {
  try {
    const parsed = JSON.parse(String(raw)) as { filePath?: unknown } | null
    return typeof parsed?.filePath === 'string' && parsed.filePath ? parsed.filePath : undefined
  } catch { return undefined }
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  for (const key of Object.keys(obj)) if (obj[key] === undefined) delete obj[key]
  return obj
}

export class SqliteBase {
  db: DatabaseSync
  #depth = 0
  #after: Array<() => void> = []
  #stmts = new Map<string, StatementSync>()

  constructor(file: string, init: (db: DatabaseSync) => void) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(file)
    init(this.db)
  }

  stmt(sql: string): StatementSync {
    let cached = this.#stmts.get(sql)
    if (!cached) { cached = this.db.prepare(sql); this.#stmts.set(sql, cached) }
    return cached
  }

  protected upsert(table: string, cols: readonly string[], values: any[], conflict = 'id'): void {
    const keys = new Set(conflict.split(',').map((c) => c.trim()))
    const updates = cols.filter((c) => !keys.has(c)).map((c) => `${c} = excluded.${c}`).join(', ')
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders(cols.length)}) ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`
    this.stmt(sql).run(...values)
  }

  after(fn: () => void): void {
    if (this.#depth > 0) { this.#after.push(fn); return }
    try { fn() } catch (err) { console.error('[tycho:store] post-commit hook failed:', err) }
  }

  write<T>(fn: () => T): T {
    const depth = this.#depth
    const afterMark = this.#after.length
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT sp_${depth}`)
    this.#depth++
    let result: T
    try {
      result = fn()
      if (result instanceof Promise) throw new Error('Asynchronous transaction')
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT sp_${depth}`)
    } catch (err) {
      this.#after.length = afterMark
      if (depth === 0) this.db.exec('ROLLBACK')
      else { this.db.exec(`ROLLBACK TO SAVEPOINT sp_${depth}`); this.db.exec(`RELEASE SAVEPOINT sp_${depth}`) }
      throw err
    } finally {
      this.#depth--
    }
    if (depth === 0) {
      for (const notify of this.#after.splice(0)) {
        try { notify() } catch (err) { console.error('[tycho:store] post-commit hook failed:', err) }
      }
    }
    return result
  }

  checkpoint(): void { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') }
  close(): void { this.#stmts.clear(); this.db.close() }
}

const mapProject = (r: SqlRow): Project => stripUndefined<Project>({
  id: String(r.id), parent: r.parent_id ?? undefined, name: String(r.name), order: r.sort_order ?? undefined,
  icon: r.icon ?? undefined, group: r.group_name ?? undefined, note: r.note ?? undefined,
  node: r.node ?? undefined, driver: r.driver ?? undefined, cwd: r.cwd ?? undefined,
  archived: intToBool(r.archived), mcp: intToBool(r.mcp), chat: intToBool(r.chat),
  machines: parseOptionalJson<string[]>(r.machines_json), contacts: parseOptionalJson<string[]>(r.contacts_json),
  settings: parseOptionalJson<Record<string, string>>(r.settings_json),
})

const mapMachine = (r: SqlRow): Machine => stripUndefined<Machine>({
  id: String(r.id), user: r.user_name ?? undefined, name: String(r.name), online: Boolean(r.online),
  drivers: parseJson<Driver[]>(r.drivers_json), folders: parseJson<string[]>(r.folders_json), platform: String(r.platform ?? ''),
})

const mapTopic = (r: SqlRow): Topic => stripUndefined<Topic>({
  id: String(r.id), project: String(r.project_id), from: r.from_topic_id ?? undefined, revision: r.revision ?? undefined,
  name: String(r.name), node: String(r.node ?? ''), driver: String(r.driver ?? ''), cwd: String(r.cwd ?? ''),
  thread: r.thread ?? undefined, settings: parseJson<Record<string, string>>(r.settings_json),
  updated: Number(r.updated), archived: intToBool(r.archived),
})

const mapEventEntry = (r: SqlRow): Entry => ({ ...parseJson<NativeEvent>(r.data_json), seq: Number(r.seq), time: Number(r.time), topic: String(r.topic_id) })
const mapReceipt = (r: SqlRow): ReceiptRecord => stripUndefined<ReceiptRecord>({ id: String(r.id), topic: String(r.topic_id), digest: r.digest ?? undefined, state: String(r.state), at: Number(r.at) })
const mapPendingRequest = (r: SqlRow): PendingRequestRecord => stripUndefined<PendingRequestRecord>({ topic: String(r.topic_id), request: String(r.request_id), turn: r.turn_id ?? undefined, choices: parseOptionalJson<string[]>(r.choices_json) })
const mapFile = (r: SqlRow): StoredFile => stripUndefined<StoredFile>({ path: String(r.path), project: String(r.project_id), name: String(r.name), size: Number(r.size), mime: r.mime ?? undefined })
const mapSession = (r: SqlRow): BrowserSessionRecord => ({ id: String(r.id), expires: Number(r.expires), device: String(r.device) })
const mapScope = (r: SqlRow): ScopeRecord => stripUndefined<ScopeRecord>({ tokenHash: String(r.token_hash), projectId: String(r.project_id), topicId: r.topic_id ?? undefined, nodeId: r.node_id ?? undefined, actor: r.actor ?? undefined })
const mapMail = (r: SqlRow): MailRecord => ({ id: String(r.id), from: String(r.from_project_id), to: String(r.to_project_id), text: String(r.text), at: Number(r.at) })

const mapWorkItem = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), project: String(r.project_id), topic: r.topic_id ?? undefined, name: String(r.name),
  state: String(r.state), version: Number(r.version), at: Number(r.at), holder: r.holder ?? undefined, notes: parseJson(r.notes_json),
}) as T

const mapRule = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), project: String(r.project_id), work: r.work_id ?? undefined, topic: r.topic_id ?? undefined,
  title: String(r.title), text: String(r.text), mode: r.mode ?? undefined, binding: String(r.binding),
  next: r.next_at === null || r.next_at === undefined ? null : Number(r.next_at), cron: r.cron ?? undefined,
  tz: String(r.tz), missed: String(r.missed), enabled: Boolean(r.enabled), error: r.error ?? undefined,
}) as T

const mapFire = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), rule: String(r.rule_id), project: String(r.project_id), topic: r.topic_id ?? undefined,
  at: Number(r.at), status: String(r.status), result: r.result ?? undefined,
}) as T

const mapProposal = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), project: String(r.project_id), actor: String(r.actor), origin: String(r.origin), at: Number(r.at),
  state: String(r.state), action: String(r.action), reason: String(r.reason), key: r.idempotency_key ?? undefined,
  params: parseJson(r.params_json), base: String(r.base_snapshot),
}) as T

const mapUsage = <T>(r: SqlRow): T => ({
  node: String(r.node_id), driver: String(r.driver_id), project: String(r.project_id), turns: Number(r.turns),
  billed: Number(r.billed), input: Number(r.input_tokens), output: Number(r.output_tokens), cached: Number(r.cached_tokens),
  written: Number(r.written_tokens), cost: Number(r.cost), priced: Number(r.priced), duration: Number(r.duration_ms),
  durations: Number(r.durations), failed: Number(r.failed),
}) as T

const mapOperation = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), project: String(r.project_id), origin: parseJson(r.origin_json), request_id: String(r.request_id),
  action: parseJson(r.action_json), state: String(r.state), at: Number(r.at), decided: r.decided ?? undefined,
  result: parseOptionalJson(r.result_json),
}) as T

const mapVault = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), name: String(r.name), branch: String(r.branch), remote: r.remote ?? undefined,
  projects: parseJson<string[]>(r.projects_json), writePrefixes: parseOptionalJson<string[]>(r.write_prefixes_json),
}) as T

const mapSkillSource = <T>(r: SqlRow): T => ({
  id: String(r.id), name: String(r.name), remote: String(r.remote), branch: String(r.branch),
  subpath: String(r.subpath), commit: String(r.commit_sha), updated: Number(r.updated), skills: parseJson(r.skills_json),
}) as T

const mapSkillGrant = <T>(r: SqlRow): T => ({
  source: String(r.source_id), slug: String(r.slug), revision: String(r.revision), machines: parseJson<string[]>(r.machines_json),
}) as T

const mapImBinding = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), topic: String(r.topic_id), project: String(r.project_id), bot: String(r.bot),
  chat: String(r.chat), actor: String(r.actor), group: Boolean(r.is_group), channel: r.channel ?? undefined,
}) as T

const mapImSource = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), project: String(r.project_id), topic: String(r.topic_id), binding: r.binding_id ?? undefined,
  name: String(r.name), kind: String(r.kind), mode: String(r.mode), file: String(r.file_path),
  repo: r.repo ?? undefined, instruction: r.instruction ?? undefined, reply: intToBool(r.reply),
}) as T

const mapImFire = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), source: String(r.source_id), project: String(r.project_id), topic: String(r.topic_id),
  code: r.code ?? undefined, event: String(r.event_id), digest: String(r.digest), at: Number(r.at), run: r.run_id ?? undefined,
}) as T

const mapImOutbox = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), state: String(r.state), binding: String(r.binding_id), at: Number(r.at),
  text: String(r.text), reply: r.reply_id ?? undefined, code: r.code ?? undefined, menu: r.menu_owner ?? undefined,
}) as T

const mapImReply = <T>(r: SqlRow): T => stripUndefined({
  id: String(r.id), topic: String(r.topic_id), binding: String(r.binding_id), req: String(r.req_id),
  channel: String(r.channel), actor: String(r.actor), external: String(r.external_id), at: Number(r.at),
  alert: r.alert_id ?? undefined, answer: r.answer ?? undefined, complete: intToBool(r.complete),
}) as T

export class Store extends SqliteBase {
  constructor(file: string) { super(file, initHostSchema) }

  private needRow<T>(value: T | undefined): T {
    ensure(value !== undefined, '记录不存在', 404, 'NOT_FOUND')
    return value
  }

  private selectOne<T>(table: string, col: string, value: any, map: (row: SqlRow) => T): T | undefined {
    const row = this.stmt(`SELECT * FROM ${table} WHERE ${col} = ?`).get(value) as SqlRow | undefined
    return row ? map(row) : undefined
  }

  private selectList<T>(table: string, map: (row: SqlRow) => T, filterCol?: string, filterVal?: any): T[] {
    const rows = (
      filterCol && filterVal !== undefined
        ? this.stmt(`SELECT * FROM ${table} WHERE ${filterCol} = ? ORDER BY rowid`).all(filterVal)
        : this.stmt(`SELECT * FROM ${table} ORDER BY rowid`).all()
    ) as SqlRow[]
    return rows.map(map)
  }

  // --- Projects, Machines, Topics ---

  getProject(id: string): Project | undefined { return this.selectOne('projects', 'id', id, mapProject) }
  needProject(id: string): Project { return this.needRow(this.getProject(id)) }
  listProjects(): Project[] { return this.selectList('projects', mapProject) }
  putProject(p: Project): Project {
    this.upsert(
      'projects',
      ['id', 'parent_id', 'name', 'sort_order', 'icon', 'group_name', 'note', 'node', 'driver', 'cwd', 'archived', 'mcp', 'chat', 'machines_json', 'contacts_json', 'settings_json'],
      [p.id, p.parent ?? null, p.name, p.order ?? null, p.icon ?? null, p.group ?? null, p.note ?? null, p.node ?? null, p.driver ?? null, p.cwd ?? null, boolToInt(p.archived), boolToInt(p.mcp), boolToInt(p.chat), p.machines !== undefined ? JSON.stringify(p.machines) : null, p.contacts !== undefined ? JSON.stringify(p.contacts) : null, p.settings !== undefined ? JSON.stringify(p.settings) : null],
    )
    return p
  }

  getMachine(id: string): Machine | undefined { return this.selectOne('machines', 'id', id, mapMachine) }
  needMachine(id: string): Machine { return this.needRow(this.getMachine(id)) }
  listMachines(): Machine[] { return this.selectList('machines', mapMachine) }
  putMachine(m: Pick<Machine, 'id' | 'name'> & Partial<Machine>): Machine {
    const normalized: Machine = stripUndefined<Machine>({ id: m.id, name: m.name, user: m.user, online: Boolean(m.online), platform: m.platform ?? '', drivers: m.drivers ?? [], folders: m.folders ?? [] })
    this.upsert('machines', ['id', 'name', 'user_name', 'online', 'platform', 'drivers_json', 'folders_json'], [normalized.id, normalized.name, normalized.user ?? null, normalized.online ? 1 : 0, normalized.platform, JSON.stringify(normalized.drivers), JSON.stringify(normalized.folders)])
    return normalized
  }

  getTopic(id: string): Topic | undefined { return this.selectOne('topics', 'id', id, mapTopic) }
  needTopic(id: string): Topic { return this.needRow(this.getTopic(id)) }
  listTopics(projectId?: string): Topic[] { return this.selectList('topics', mapTopic, 'project_id', projectId) }
  findTopicByThread(node: string, driver: string, thread: string): Topic | undefined {
    const row = this.stmt('SELECT * FROM topics WHERE node = ? AND driver = ? AND thread = ?').get(node, driver, thread) as SqlRow | undefined
    return row ? mapTopic(row) : undefined
  }
  putTopic(t: Topic): Topic {
    this.upsert(
      'topics',
      ['id', 'project_id', 'from_topic_id', 'revision', 'name', 'node', 'driver', 'cwd', 'thread', 'settings_json', 'updated', 'archived'],
      [t.id, t.project, t.from ?? null, t.revision ?? null, t.name, t.node, t.driver, t.cwd, t.thread ?? null, JSON.stringify(t.settings ?? {}), t.updated, boolToInt(t.archived)],
    )
    return t
  }

  // --- Events & FTS5 Search ---

  maxEventSeq(): number { return Number((this.stmt('SELECT COALESCE(MAX(seq), 0) AS n FROM events').get() as SqlRow).n) }
  insertStateEvent(time: number): number { return Number(this.stmt('INSERT INTO events (time) VALUES (?)').run(time).lastInsertRowid) }
  insertEntryEvent(topicId: string, event: NativeEvent, time: number, source?: string): number | null {
    const res = this.stmt('INSERT OR IGNORE INTO events (topic_id, time, event_type, event_id, turn_id, request_id, state, text_body, data_json, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      topicId, time, event.type, event.id ?? null, event.turn ?? null, event.request ?? null, event.state ?? null, event.text ?? null, JSON.stringify(event), source ?? null,
    )
    return res.changes ? Number(res.lastInsertRowid) : null
  }
  readEvents(afterSeq: number, topicId?: string): ChangeEvent[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? ORDER BY seq').all(afterSeq)
        : this.stmt('SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? AND topic_id = ? ORDER BY seq').all(afterSeq, topicId)
    ) as SqlRow[]
    return rows.map((row) => (row.data_json ? { type: 'entry', entry: mapEventEntry(row) } : { type: 'state', seq: Number(row.seq) }))
  }
  findTopicRequestEvent(topicId: string, requestId: string): Entry | undefined {
    const row = this.stmt("SELECT seq, topic_id, time, data_json FROM events WHERE topic_id = ? AND event_type = 'request' AND request_id = ? ORDER BY seq DESC LIMIT 1").get(topicId, requestId) as SqlRow | undefined
    return row ? mapEventEntry(row) : undefined
  }
  listRecentTopicMessages(topicId: string, limit: number): Entry[] {
    return (this.stmt("SELECT seq, topic_id, time, data_json FROM events WHERE topic_id = ? AND event_type IN ('user', 'answer') ORDER BY seq DESC LIMIT ?").all(topicId, limit) as SqlRow[]).reverse().map(mapEventEntry)
  }
  listEndEventsAfter(afterSeq: number): Entry[] {
    return (this.stmt("SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? AND event_type = 'end' ORDER BY seq").all(afterSeq) as SqlRow[]).map(mapEventEntry)
  }
  listImEventsAfter(afterSeq: number): Entry[] {
    return (this.stmt("SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? AND event_id LIKE 'we%-%' ORDER BY seq").all(afterSeq) as SqlRow[]).map(mapEventEntry)
  }
  findTopicAnswerById(topicId: string, eventId: string): Entry | undefined {
    const row = this.stmt("SELECT seq, topic_id, time, data_json FROM events WHERE topic_id = ? AND event_type = 'answer' AND event_id = ? ORDER BY seq DESC LIMIT 1").get(topicId, eventId) as SqlRow | undefined
    return row ? mapEventEntry(row) : undefined
  }
  searchEvents(term: string, limit = 100): Entry[] {
    const tokens = [...new Set(term.trim().split(/\s+/).filter(Boolean))].slice(0, 16)
    if (!tokens.length) return []
    const ftsTokens = tokens.filter((t) => [...t].length >= 3)
    const shortTokens = tokens.filter((t) => [...t].length < 3)
    let rows: SqlRow[]
    if (ftsTokens.length) {
      const matchExpr = ftsTokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ')
      const extraWhere = shortTokens.map(() => ' AND instr(lower(e.text_body), lower(?)) > 0').join('')
      rows = this.stmt(`SELECT e.seq, e.topic_id, e.time, e.data_json FROM events_fts f JOIN events e ON e.seq = f.rowid WHERE events_fts MATCH ?${extraWhere} ORDER BY e.seq DESC LIMIT ?`).all(matchExpr, ...shortTokens, limit) as SqlRow[]
    } else {
      const filters = shortTokens.map(() => 'instr(lower(text_body), lower(?)) > 0').join(' AND ')
      rows = this.stmt(`SELECT seq, topic_id, time, data_json FROM events WHERE event_type IN ('user', 'answer') AND text_body IS NOT NULL AND ${filters} ORDER BY seq DESC LIMIT ?`).all(...shortTokens, limit) as SqlRow[]
    }
    return rows.map(mapEventEntry)
  }

  // --- Receipts, Outbox, Inflight, Pending Requests ---

  getReceipt(id: string): ReceiptRecord | undefined { return this.selectOne('receipts', 'id', id, mapReceipt) }
  needReceipt(id: string): ReceiptRecord { return this.needRow(this.getReceipt(id)) }
  putReceipt(r: ReceiptRecord): ReceiptRecord { this.upsert('receipts', ['id', 'topic_id', 'digest', 'state', 'at'], [r.id, r.topic, r.digest ?? null, r.state, r.at]); return r }
  listReceipts(topicId?: string): ReceiptRecord[] { return this.selectList('receipts', mapReceipt, 'topic_id', topicId) }
  listRecentReceipts(limit = 200): ReceiptRecord[] { return (this.stmt('SELECT * FROM receipts ORDER BY rowid DESC LIMIT ?').all(limit) as SqlRow[]).map(mapReceipt) }

  getOutbox(id: string): Job | undefined { const r = this.stmt('SELECT job_json FROM outbox WHERE id = ?').get(id) as SqlRow | undefined; return r ? parseJson<Job>(r.job_json) : undefined }
  putOutbox(job: Job): Job { this.upsert('outbox', ['id', 'node_id', 'topic_id', 'op', 'job_json'], [job.id, job.topic.node, job.topic.id, job.command.op, JSON.stringify(job)]); return job }
  listOutbox(nodeId?: string): Job[] {
    const rows = (nodeId === undefined ? this.stmt('SELECT job_json FROM outbox ORDER BY rowid').all() : this.stmt('SELECT job_json FROM outbox WHERE node_id = ? ORDER BY rowid').all(nodeId)) as SqlRow[]
    return rows.map((row) => parseJson<Job>(row.job_json))
  }
  removeOutbox(id: string): void { this.stmt('DELETE FROM outbox WHERE id = ?').run(id) }
  countOutbox(): number { return Number((this.stmt('SELECT COUNT(*) AS n FROM outbox').get() as SqlRow).n) }

  putInflight(id: string, topicId: string, nodeId: string): void { this.upsert('inflight', ['id', 'topic_id', 'node_id'], [id, topicId, nodeId]) }
  removeInflight(id: string): void { this.stmt('DELETE FROM inflight WHERE id = ?').run(id) }
  countInflight(): number { return Number((this.stmt('SELECT COUNT(*) AS n FROM inflight').get() as SqlRow).n) }

  getPendingRequest(topicId: string, requestId: string): PendingRequestRecord | undefined {
    const row = this.stmt('SELECT * FROM pending_requests WHERE topic_id = ? AND request_id = ?').get(topicId, requestId) as SqlRow | undefined
    return row ? mapPendingRequest(row) : undefined
  }
  putPendingRequest(p: PendingRequestRecord): void {
    this.upsert('pending_requests', ['topic_id', 'request_id', 'turn_id', 'choices_json'], [p.topic, p.request, p.turn ?? null, p.choices ? JSON.stringify(p.choices) : null], 'topic_id, request_id')
  }
  listPendingRequests(topicId?: string): PendingRequestRecord[] { return this.selectList('pending_requests', mapPendingRequest, 'topic_id', topicId) }
  removePendingRequest(topicId: string, requestId: string): void { this.stmt('DELETE FROM pending_requests WHERE topic_id = ? AND request_id = ?').run(topicId, requestId) }

  // --- Files, Sessions, Scopes, Login Attempts ---

  getFile(path: string): StoredFile | undefined { return this.selectOne('files', 'path', path, mapFile) }
  needFile(path: string): StoredFile { return this.needRow(this.getFile(path)) }
  putFile(f: StoredFile): StoredFile { this.upsert('files', ['path', 'project_id', 'name', 'size', 'mime'], [f.path, f.project, f.name, f.size, f.mime ?? null], 'path'); return f }
  removeFile(path: string): boolean { return Number(this.stmt('DELETE FROM files WHERE path = ?').run(path).changes) > 0 }
  listFiles(projectId?: string): StoredFile[] { return this.selectList('files', mapFile, 'project_id', projectId) }

  getSession(id: string): BrowserSessionRecord | undefined { return this.selectOne('browser_sessions', 'id', id, mapSession) }
  putSession(id: string, expires: number, device: string): void { this.upsert('browser_sessions', ['id', 'expires', 'device'], [id, expires, device]) }
  removeSession(id: string): void { this.stmt('DELETE FROM browser_sessions WHERE id = ?').run(id) }
  listActiveSessions(now: number): BrowserSessionRecord[] { return (this.stmt('SELECT * FROM browser_sessions WHERE expires > ? ORDER BY rowid').all(now) as SqlRow[]).map(mapSession) }

  getScope(tokenHash: string): ScopeRecord | undefined { return this.selectOne('scopes', 'token_hash', tokenHash, mapScope) }
  putScope(r: ScopeRecord): void { this.upsert('scopes', ['token_hash', 'project_id', 'topic_id', 'node_id', 'actor'], [r.tokenHash, r.projectId, r.topicId ?? null, r.nodeId ?? null, r.actor ?? null], 'token_hash') }
  listScopesByProject(projectId: string): ScopeRecord[] { return this.selectList('scopes', mapScope, 'project_id', projectId) }
  deleteScopesByProject(projectId: string): void { this.stmt('DELETE FROM scopes WHERE project_id = ?').run(projectId) }

  putLoginAttempt(id: string, node: string, browser: string): void { this.upsert('login_attempts', ['id', 'node_id', 'browser_id'], [id, node, browser]) }
  needLoginAttempt(id: string): LoginAttemptRecord {
    const f = this.needRow(this.stmt('SELECT * FROM login_attempts WHERE id = ?').get(id) as SqlRow | undefined)
    return { id: String(f.id), node: String(f.node_id), browser: String(f.browser_id) }
  }

  // --- Work Items, Schedule Rules & Fires ---

  getWork<T>(id: string): T | undefined { return this.selectOne('work_items', 'id', id, (r) => mapWorkItem<T>(r)) }
  needWork<T>(id: string): T { return this.needRow(this.getWork<T>(id)) }
  listWork<T>(projectId?: string): T[] { return this.selectList('work_items', (r) => mapWorkItem<T>(r), 'project_id', projectId) }
  putWork<T extends { id: string; project: string; topic?: string; name: string; state: string; version: number; at: number; holder?: string; notes: unknown[] }>(w: T): T {
    this.upsert('work_items', ['id', 'project_id', 'topic_id', 'name', 'state', 'version', 'at', 'holder', 'notes_json'], [w.id, w.project, w.topic ?? null, w.name, w.state, w.version, w.at, w.holder ?? null, JSON.stringify(w.notes)])
    return w
  }

  getRule<T>(id: string): T | undefined { return this.selectOne('schedule_rules', 'id', id, (r) => mapRule<T>(r)) }
  needRule<T>(id: string): T { return this.needRow(this.getRule<T>(id)) }
  listRules<T>(projectId?: string): T[] { return this.selectList('schedule_rules', (r) => mapRule<T>(r), 'project_id', projectId) }
  listDueRules<T>(now: number): T[] { return (this.stmt('SELECT * FROM schedule_rules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY rowid').all(now) as SqlRow[]).map((r) => mapRule<T>(r)) }
  removeRule(id: string): void { this.stmt('DELETE FROM schedule_rules WHERE id = ?').run(id) }
  putRule<T extends { id: string; project: string; work?: string; topic?: string; title: string; text: string; mode?: string; binding: string; next: number | null; cron?: string; tz: string; missed: string; enabled: boolean; error?: string }>(r: T): T {
    this.upsert('schedule_rules', ['id', 'project_id', 'work_id', 'topic_id', 'title', 'text', 'mode', 'binding', 'next_at', 'cron', 'tz', 'missed', 'enabled', 'error'], [r.id, r.project, r.work ?? null, r.topic ?? null, r.title, r.text, r.mode ?? null, r.binding, r.next, r.cron ?? null, r.tz, r.missed, r.enabled ? 1 : 0, r.error ?? null])
    return r
  }

  getFire<T>(id: string): T | undefined { return this.selectOne('schedule_fires', 'id', id, (r) => mapFire<T>(r)) }
  listFires<T>(projectId?: string): T[] { return this.selectList('schedule_fires', (r) => mapFire<T>(r), 'project_id', projectId) }
  putFire<T extends { id: string; rule: string; project: string; topic?: string; at: number; status: string; result?: string }>(f: T): T {
    this.upsert('schedule_fires', ['id', 'rule_id', 'project_id', 'topic_id', 'at', 'status', 'result'], [f.id, f.rule, f.project, f.topic ?? null, f.at, f.status, f.result ?? null])
    return f
  }

  // --- Proposals, Mail, Accounts, Usage, Operations ---

  needProposal<T>(id: string): T { return this.needRow(this.selectOne('proposals', 'id', id, (r) => mapProposal<T>(r))) }
  listProposals<T>(projectId?: string): T[] { return this.selectList('proposals', (r) => mapProposal<T>(r), 'project_id', projectId) }
  listPendingProposals<T>(): T[] { return (this.stmt("SELECT * FROM proposals WHERE state = 'pending' ORDER BY rowid DESC").all() as SqlRow[]).map((r) => mapProposal<T>(r)) }
  putProposal<T extends { id: string; project: string; actor: string; origin: string; at: number; state: string; action: string; reason: string; key?: string; params: Record<string, any>; base: string }>(p: T): T {
    this.upsert('proposals', ['id', 'project_id', 'actor', 'origin', 'at', 'state', 'action', 'reason', 'idempotency_key', 'params_json', 'base_snapshot'], [p.id, p.project, p.actor, p.origin, p.at, p.state, p.action, p.reason, p.key ?? null, JSON.stringify(p.params), p.base])
    return p
  }

  putMail(m: MailRecord): MailRecord { this.upsert('mail_messages', ['id', 'from_project_id', 'to_project_id', 'text', 'at'], [m.id, m.from, m.to, m.text, m.at]); return m }
  listMail(toProjectId?: string): MailRecord[] { return this.selectList('mail_messages', mapMail, 'to_project_id', toProjectId) }
  listRecentMail(limit = 100): MailRecord[] { return (this.stmt('SELECT * FROM mail_messages ORDER BY rowid DESC LIMIT ?').all(limit) as SqlRow[]).map(mapMail) }

  getAccountRegistration<T>(key: string): T | undefined { const r = this.stmt("SELECT data_json FROM accounts WHERE id = ? AND kind = 'registration'").get(key) as SqlRow | undefined; return r ? parseJson<T>(r.data_json) : undefined }
  removeAccountRegistration(key: string): void { this.stmt("DELETE FROM accounts WHERE id = ? AND kind = 'registration'").run(key) }
  listAccountRegistrations<T>(): T[] { return (this.stmt("SELECT data_json FROM accounts WHERE kind = 'registration' ORDER BY rowid").all() as SqlRow[]).map((r) => parseJson<T>(r.data_json)) }
  putAccountRegistration<T extends { adapter: string; identity: string; name: string; nodes: string[]; updated: number }>(key: string, reg: T): T {
    this.upsert('accounts', ['id', 'kind', 'adapter', 'identity', 'name', 'nodes_json', 'updated', 'data_json'], [key, 'registration', reg.adapter, reg.identity, reg.name, JSON.stringify(reg.nodes), String(reg.updated), JSON.stringify(reg)])
    return reg
  }
  listImportedAccounts<T>(): T[] { return (this.stmt("SELECT data_json FROM accounts WHERE kind = 'imported' ORDER BY rowid").all() as SqlRow[]).map((r) => parseJson<T>(r.data_json)) }
  putImportedAccount<T extends { id: string; adapter: string; name: string; updated: string }>(acc: T): T {
    this.upsert('accounts', ['id', 'kind', 'adapter', 'identity', 'name', 'nodes_json', 'updated', 'data_json'], [acc.id, 'imported', acc.adapter, null, acc.name, null, acc.updated, JSON.stringify(acc)])
    return acc
  }

  getAccountUsage<T>(id: string): T | undefined { return this.selectOne('account_usage', 'id', id, (r) => mapUsage<T>(r)) }
  listAccountUsage<T>(): T[] { return this.selectList('account_usage', (r) => mapUsage<T>(r)) }
  putAccountUsage<T extends { node: string; driver: string; project: string; turns: number; billed: number; input: number; output: number; cached: number; written: number; cost: number; priced: number; duration: number; durations: number; failed: number }>(id: string, u: T): T {
    this.upsert('account_usage', ['id', 'project_id', 'node_id', 'driver_id', 'turns', 'billed', 'input_tokens', 'output_tokens', 'cached_tokens', 'written_tokens', 'cost', 'priced', 'duration_ms', 'durations', 'failed'], [id, u.project, u.node, u.driver, u.turns, u.billed, u.input, u.output, u.cached, u.written, u.cost, u.priced, u.duration, u.durations, u.failed])
    return u
  }

  getOperation<T>(id: string): T | undefined { return this.selectOne('operations', 'id', id, (r) => mapOperation<T>(r)) }
  needOperation<T>(id: string): T { return this.needRow(this.getOperation<T>(id)) }
  listOperations<T>(projectId?: string): T[] { return this.selectList('operations', (r) => mapOperation<T>(r), 'project_id', projectId) }
  listRecentOperations<T>(limit = 100): T[] { return (this.stmt("SELECT * FROM operations ORDER BY (state = 'pending') DESC, rowid DESC LIMIT ?").all(limit) as SqlRow[]).map((r) => mapOperation<T>(r)) }
  countRunningOperations(): number { return Number((this.stmt("SELECT COUNT(*) AS n FROM operations WHERE state = 'running'").get() as SqlRow).n) }
  putOperation<T extends { id: string; project: string; origin: { actor: string }; request_id: string; action: unknown; state: string; at: number; decided?: number; result?: unknown }>(op: T): T {
    this.upsert('operations', ['id', 'project_id', 'request_id', 'actor', 'origin_json', 'action_json', 'state', 'at', 'decided', 'result_json'], [op.id, op.project, op.request_id, op.origin.actor, JSON.stringify(op.origin), JSON.stringify(op.action), op.state, op.at, op.decided ?? null, op.result !== undefined ? JSON.stringify(op.result) : null])
    return op
  }

  // --- Captures, Transfers, Wiki, Skills ---

  needCapture<T>(id: string): T {
    const f = this.needRow(this.stmt('SELECT * FROM captures WHERE id = ?').get(id) as SqlRow | undefined)
    return { snapshot: parseJson(f.snapshot_json), scope: String(f.scope_stamp), owner: String(f.owner), expires: Number(f.expires) } as T
  }
  putCapture(id: string, topicId: string, snapshotId: string, d: { snapshot: unknown; scope: string; owner: string; expires: number }): void {
    this.upsert('captures', ['id', 'topic_id', 'snapshot_id', 'scope_stamp', 'owner', 'expires', 'snapshot_json'], [id, topicId, snapshotId, d.scope, d.owner, d.expires, JSON.stringify(d.snapshot)])
  }
  removeCapture(id: string): void { this.stmt('DELETE FROM captures WHERE id = ?').run(id) }
  putTransfer(row: { id: string; project: string; topic: string; snapshotId: string; node: string; cwd: string; state: string; target?: string }): void {
    this.upsert('transfers', ['id', 'project_id', 'topic_id', 'snapshot_id', 'node_id', 'cwd', 'state', 'target_topic_id'], [row.id, row.project, row.topic, row.snapshotId, row.node, row.cwd, row.state, row.target ?? null])
  }
  countUnconfirmedTransfers(): number { return Number((this.stmt("SELECT COUNT(*) AS n FROM transfers WHERE state = 'unconfirmed'").get() as SqlRow).n) }

  listVaults<T>(): T[] { return this.selectList('wiki_vaults', (r) => mapVault<T>(r)) }
  putVault<T extends { id: string; name: string; branch: string; remote?: string; projects: string[]; writePrefixes?: string[] }>(v: T): T {
    this.upsert('wiki_vaults', ['id', 'name', 'branch', 'remote', 'projects_json', 'write_prefixes_json'], [v.id, v.name, v.branch, v.remote ?? null, JSON.stringify(v.projects), v.writePrefixes !== undefined ? JSON.stringify(v.writePrefixes) : null])
    return v
  }

  getSkillSource<T>(id: string): T | undefined { return this.selectOne('skill_sources', 'id', id, (r) => mapSkillSource<T>(r)) }
  needSkillSource<T>(id: string): T { return this.needRow(this.getSkillSource<T>(id)) }
  listSkillSources<T>(): T[] { return this.selectList('skill_sources', (r) => mapSkillSource<T>(r)) }
  removeSkillSource(id: string): void { this.stmt('DELETE FROM skill_sources WHERE id = ?').run(id) }
  putSkillSource<T extends { id: string; name: string; remote: string; branch: string; subpath: string; commit: string; updated: number; skills: unknown[] }>(s: T): T {
    this.upsert('skill_sources', ['id', 'name', 'remote', 'branch', 'subpath', 'commit_sha', 'updated', 'skills_json'], [s.id, s.name, s.remote, s.branch, s.subpath, s.commit, s.updated, JSON.stringify(s.skills)])
    return s
  }
  listSkillGrants<T>(sourceId?: string): T[] { return this.selectList('skill_grants', (r) => mapSkillGrant<T>(r), 'source_id', sourceId) }
  removeSkillGrant(id: string): void { this.stmt('DELETE FROM skill_grants WHERE id = ?').run(id) }
  putSkillGrant<T extends { source: string; slug: string; revision: string; machines: string[] }>(id: string, g: T): T {
    this.upsert('skill_grants', ['id', 'source_id', 'slug', 'revision', 'machines_json'], [id, g.source, g.slug, g.revision, JSON.stringify(g.machines)])
    return g
  }

  // --- IM Tables & Metadata ---

  getImChannel<T>(id: string): T | undefined { const r = this.stmt('SELECT data_json FROM im_channels WHERE id = ?').get(id) as SqlRow | undefined; return r ? parseJson<T>(r.data_json) : undefined }
  needImChannel<T>(id: string): T { return this.needRow(this.getImChannel<T>(id)) }
  putImChannel<T>(id: string, data: T): T { this.upsert('im_channels', ['id', 'data_json'], [id, JSON.stringify(data)]); return data }
  removeImChannel(id: string): void { this.stmt('DELETE FROM im_channels WHERE id = ?').run(id) }

  getImBinding<T>(id: string): T | undefined { return this.selectOne('im_bindings', 'id', id, (r) => mapImBinding<T>(r)) }
  needImBinding<T>(id: string): T { return this.needRow(this.getImBinding<T>(id)) }
  listImBindings<T>(topicId?: string): T[] { return this.selectList('im_bindings', (r) => mapImBinding<T>(r), 'topic_id', topicId) }
  removeImBinding(id: string): void { this.stmt('DELETE FROM im_bindings WHERE id = ?').run(id) }
  putImBinding<T extends { id: string; topic: string; project: string; bot: string; chat: string; actor: string; group: boolean; channel?: string }>(b: T): T {
    this.upsert('im_bindings', ['id', 'topic_id', 'project_id', 'bot', 'chat', 'actor', 'is_group', 'channel'], [b.id, b.topic, b.project, b.bot, b.chat, b.actor, b.group ? 1 : 0, b.channel ?? null])
    return b
  }

  getImSource<T>(id: string): T | undefined { return this.selectOne('im_sources', 'id', id, (r) => mapImSource<T>(r)) }
  needImSource<T>(id: string): T { return this.needRow(this.getImSource<T>(id)) }
  listImSources<T>(): T[] { return this.selectList('im_sources', (r) => mapImSource<T>(r)) }
  removeImSource(id: string): void { this.stmt('DELETE FROM im_sources WHERE id = ?').run(id) }
  putImSource<T extends { id: string; project: string; topic: string; binding?: string; name: string; kind: string; mode: string; file: string; repo?: string; instruction?: string; reply?: boolean }>(s: T): T {
    this.upsert('im_sources', ['id', 'project_id', 'topic_id', 'binding_id', 'name', 'kind', 'mode', 'file_path', 'repo', 'instruction', 'reply'], [s.id, s.project, s.topic, s.binding ?? null, s.name, s.kind, s.mode, s.file, s.repo ?? null, s.instruction ?? null, boolToInt(s.reply)])
    return s
  }

  getImFire<T>(id: string): T | undefined { return this.selectOne('im_fires', 'id', id, (r) => mapImFire<T>(r)) }
  needImFire<T>(id: string): T { return this.needRow(this.getImFire<T>(id)) }
  listRecentImFires<T>(limit = 30): T[] { return (this.stmt('SELECT * FROM im_fires ORDER BY rowid DESC LIMIT ?').all(limit) as SqlRow[]).map((r) => mapImFire<T>(r)) }
  putImFire<T extends { id: string; source: string; project: string; topic: string; code?: string; event: string; digest: string; at: number; run?: string }>(f: T): T {
    this.upsert('im_fires', ['id', 'source_id', 'project_id', 'topic_id', 'code', 'event_id', 'digest', 'at', 'run_id'], [f.id, f.source, f.project, f.topic, f.code ?? null, f.event, f.digest, f.at, f.run ?? null])
    return f
  }

  listImOutbox<T>(state?: string): T[] { return this.selectList('im_outbox', (r) => mapImOutbox<T>(r), 'state', state) }
  findImOutboxStateByCode(code: string): string | undefined { const r = this.stmt('SELECT state FROM im_outbox WHERE code = ?').get(code) as SqlRow | undefined; return r ? String(r.state) : undefined }
  putImOutbox<T extends { id: string; state: string; binding: string; at: number; text: string; reply?: string; code?: string; menu?: string }>(j: T): T {
    this.upsert('im_outbox', ['id', 'state', 'binding_id', 'at', 'text', 'reply_id', 'code', 'menu_owner'], [j.id, j.state, j.binding, j.at, j.text, j.reply ?? null, j.code ?? null, j.menu ?? null])
    return j
  }

  getImNotice<T>(code: string): T | undefined {
    const r = this.stmt('SELECT * FROM im_notices WHERE code = ?').get(code) as SqlRow | undefined
    return r ? ({ code: String(r.code), topic: String(r.topic_id), project: String(r.project_id), binding: String(r.binding_id), id: String(r.alert_id), at: Number(r.at), text: String(r.text) } as T) : undefined
  }
  needImNotice<T>(code: string): T { return this.needRow(this.getImNotice<T>(code)) }
  putImNotice<T extends { code: string; topic: string; project: string; binding: string; id: string; at: number; text: string }>(n: T): T {
    this.upsert('im_notices', ['code', 'topic_id', 'project_id', 'binding_id', 'alert_id', 'at', 'text'], [n.code, n.topic, n.project, n.binding, n.id, n.at, n.text], 'code')
    return n
  }

  getImAlertCode(alertId: string): string | undefined { const r = this.stmt('SELECT notice_code FROM im_ids WHERE alert_id = ?').get(alertId) as SqlRow | undefined; return r ? String(r.notice_code) : undefined }
  putImAlertCode(alertId: string, noticeCode: string): void { this.upsert('im_ids', ['alert_id', 'notice_code'], [alertId, noticeCode], 'alert_id') }

  getImReply<T>(id: string): T | undefined { return this.selectOne('im_replies', 'id', id, (r) => mapImReply<T>(r)) }
  listImReplies<T>(topicId?: string): T[] { return this.selectList('im_replies', (r) => mapImReply<T>(r), 'topic_id', topicId) }
  putImReply<T extends { id: string; topic: string; binding: string; req: string; channel: string; actor: string; external: string; at: number; alert?: string; answer?: string; complete?: boolean }>(r: T): T {
    this.upsert('im_replies', ['id', 'topic_id', 'binding_id', 'req_id', 'channel', 'actor', 'external_id', 'at', 'alert_id', 'answer', 'complete'], [r.id, r.topic, r.binding, r.req, r.channel, r.actor, r.external, r.at, r.alert ?? null, r.answer ?? null, boolToInt(r.complete)])
    return r
  }

  getImQuote(key: string): string | undefined { const r = this.stmt('SELECT notice_code FROM im_quotes WHERE key = ?').get(key) as SqlRow | undefined; return r ? String(r.notice_code) : undefined }
  putImQuote(key: string, noticeCode: string): void { this.upsert('im_quotes', ['key', 'notice_code'], [key, noticeCode], 'key') }
  hasImSeen(id: string): boolean { return this.stmt('SELECT 1 FROM im_seen WHERE id = ?').get(id) !== undefined }
  putImSeen(id: string, at = Date.now()): void { this.upsert('im_seen', ['id', 'seen_at'], [id, at]) }
  getImDesk<T>(owner: string): T | undefined { const r = this.stmt('SELECT data_json FROM im_desks WHERE owner = ?').get(owner) as SqlRow | undefined; return r ? parseJson<T>(r.data_json) : undefined }
  putImDesk<T>(owner: string, desk: T): T { this.upsert('im_desks', ['owner', 'data_json'], [owner, JSON.stringify(desk)], 'owner'); return desk }

  getMeta<T>(namespace: string, key: string): T | undefined {
    const r = this.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND key = ?').get(namespace, key) as SqlRow | undefined
    return r ? parseJson<T>(r.value_json) : undefined
  }
  putMeta<T>(namespace: string, key: string, value: T, scope = ''): T {
    this.upsert('meta_kv', ['namespace', 'key', 'scope', 'value_json'], [namespace, key, scope, JSON.stringify(value)], 'namespace, key')
    return value
  }
  removeMeta(namespace: string, key: string): void { this.stmt('DELETE FROM meta_kv WHERE namespace = ? AND key = ?').run(namespace, key) }

  // --- Permanent Project & Topic Delete Cascade ---

  private collectDescendantProjects(rootId: string): Project[] {
    const all = this.listProjects()
    const out: Project[] = []
    const queue = [rootId]
    const seen = new Set<string>([rootId])
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const p of all) {
        if (p.parent === cur && !seen.has(p.id)) { seen.add(p.id); out.push(p); queue.push(p.id) }
      }
    }
    return out
  }

  private queryAllByIds<T = SqlRow>(sqlPrefix: string, ids: readonly string[], sqlSuffix = ''): T[] {
    if (!ids.length) return []
    const out: T[] = []
    for (const chunk of chunksOf(ids)) out.push(...(this.db.prepare(`${sqlPrefix} (${placeholders(chunk.length)})${sqlSuffix}`).all(...chunk) as T[]))
    return out
  }

  private countByIds(sqlPrefix: string, ids: readonly string[], sqlSuffix = ''): number {
    return this.queryAllByIds<{ n: number }>(sqlPrefix, ids, sqlSuffix).reduce((acc, r) => acc + Number(r.n), 0)
  }

  private execByIds(sqlPrefix: string, ids: readonly string[], sqlSuffix = ''): number {
    if (!ids.length) return 0
    let total = 0
    for (const chunk of chunksOf(ids)) total += Number(this.db.prepare(`${sqlPrefix} (${placeholders(chunk.length)})${sqlSuffix}`).run(...chunk).changes)
    return total
  }

  private collectImRefs(projectIds: readonly string[], topicIds: readonly string[]) {
    const bindings = [...new Set<string>([
      ...this.queryAllByIds<{ id: string }>('SELECT id FROM im_bindings WHERE project_id IN', projectIds).map((r) => String(r.id)),
      ...this.queryAllByIds<{ id: string }>('SELECT id FROM im_bindings WHERE topic_id IN', topicIds).map((r) => String(r.id)),
    ])]
    const sourceMap = new Map<string, string>()
    for (const [col, ids] of [['project_id', projectIds], ['topic_id', topicIds], ['binding_id', bindings]] as const) {
      for (const row of this.queryAllByIds<{ id: string; file_path: string }>(`SELECT id, file_path FROM im_sources WHERE ${col} IN`, ids)) {
        sourceMap.set(String(row.id), String(row.file_path ?? ''))
      }
    }
    return { bindings, sources: [...sourceMap.keys()], sourceFiles: sourceMap }
  }

  private countUnconfirmedTransfersFor(projectIds: readonly string[], topicIds: readonly string[]): number {
    const ids = new Set<string>()
    for (const [col, list] of [['project_id', projectIds], ['topic_id', topicIds], ['target_topic_id', topicIds]] as const) {
      for (const r of this.queryAllByIds<{ id: string }>(`SELECT id FROM transfers WHERE ${col} IN`, list, " AND state = 'unconfirmed'")) ids.add(String(r.id))
    }
    return ids.size
  }

  private computeImpactForProjects(projectIds: readonly string[]): DeleteImpactCounts {
    const pSet = new Set(projectIds)
    const topicIds = this.queryAllByIds<{ id: string }>('SELECT id FROM topics WHERE project_id IN', projectIds).map((r) => String(r.id))
    const files = this.countByIds('SELECT COUNT(*) AS n FROM files WHERE project_id IN', projectIds)
    const inflight = this.countByIds('SELECT COUNT(*) AS n FROM inflight WHERE topic_id IN', topicIds)
    const runningOperations = this.countByIds('SELECT COUNT(*) AS n FROM operations WHERE project_id IN', projectIds, " AND state = 'running'")
    const unconfirmedTransfers = this.countUnconfirmedTransfersFor(projectIds, topicIds)
    const { bindings, sources } = this.collectImRefs(projectIds, topicIds)
    const detachedWikis = this.listVaults<{ id: string; name: string; projects: string[] }>()
      .filter((v) => v.projects.some((pid) => pSet.has(pid)))
      .map((v) => ({ id: v.id, name: v.name }))
    const blockers = { inflight, runningOperations, unconfirmedTransfers }
    return { topics: topicIds.length, files, imBindings: bindings.length, imSources: sources.length, wikis: detachedWikis.length, detachedWikis, ...blockers, blockers }
  }

  getProjectDeleteImpact(projectId: string): ProjectDeleteImpact {
    const project = this.needProject(required(projectId, '项目'))
    const descendants = this.collectDescendantProjects(project.id)
    const direct = this.computeImpactForProjects([project.id])
    const withSubprojects = descendants.length ? this.computeImpactForProjects([project.id, ...descendants.map((d) => d.id)]) : direct
    return { id: project.id, name: project.name, subprojects: descendants.map((d) => ({ id: d.id, name: d.name })), ...withSubprojects, direct, withSubprojects }
  }

  private scrubImDesks(projectSet: Set<string>, topicSet: Set<string>, bindingSet: Set<string>): void {
    for (const row of this.stmt('SELECT owner, data_json FROM im_desks').all() as Array<{ owner: string; data_json: string }>) {
      let desk: Record<string, any>
      try { desk = JSON.parse(String(row.data_json)) as Record<string, any> } catch { continue }
      let dirty = false
      if (typeof desk.current === 'string' && bindingSet.has(desk.current)) { delete desk.current; delete desk.fixed; dirty = true }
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
        if (filtered.length !== desk.menu.items.length) { desk.menu.items = filtered; dirty = true }
      }
      if (dirty) this.putImDesk(String(row.owner), desk)
    }
  }

  private scrubSurvivingImSourceMeta(deletedSources: Set<string>, projectSet: Set<string>, topicSet: Set<string>, bindingSet: Set<string>): void {
    const rows = this.stmt("SELECT key, scope, value_json FROM meta_kv WHERE namespace = 'im-source-meta'").all() as Array<{ key: string; scope: string; value_json: string }>
    for (const row of rows) {
      const key = String(row.key)
      if (deletedSources.has(key)) { this.removeMeta('im-source-meta', key); continue }
      let meta: Record<string, any>
      try { meta = JSON.parse(String(row.value_json)) as Record<string, any> } catch { continue }
      let dirty = false
      if (Array.isArray(meta.projects)) {
        const next = meta.projects.filter((pid: unknown) => typeof pid !== 'string' || !projectSet.has(pid))
        if (next.length !== meta.projects.length) { if (next.length) meta.projects = next; else delete meta.projects; dirty = true }
      }
      if (meta.leadRoutes && typeof meta.leadRoutes === 'object' && !Array.isArray(meta.leadRoutes)) {
        const nextRoutes: Record<string, any> = {}
        let routeChanged = false
        for (const [k, v] of Object.entries(meta.leadRoutes as Record<string, any>)) {
          if (v && typeof v === 'object') {
            if (typeof v.project === 'string' && projectSet.has(v.project)) { routeChanged = true; continue }
            const copy = { ...v }
            if (typeof copy.topic === 'string' && topicSet.has(copy.topic)) { delete copy.topic; routeChanged = true }
            if (typeof copy.binding === 'string' && bindingSet.has(copy.binding)) { delete copy.binding; routeChanged = true }
            nextRoutes[k] = copy
          } else nextRoutes[k] = v
        }
        if (routeChanged) { if (Object.keys(nextRoutes).length) meta.leadRoutes = nextRoutes; else delete meta.leadRoutes; dirty = true }
      }
      if (dirty) {
        if (Object.keys(meta).length) this.putMeta('im-source-meta', key, meta, String(row.scope ?? ''))
        else this.removeMeta('im-source-meta', key)
      }
    }
  }

  private scrubTopicScopedMeta(topicSet: Set<string>, bindingSet: Set<string>, sourceSet: Set<string>): void {
    if (topicSet.size > 0) {
      for (const row of this.stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'handoff-copy'").all() as Array<{ key: string; value_json: string }>) {
        const key = String(row.key)
        const suffix = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : ''
        let matches = topicSet.has(suffix)
        if (!matches) {
          try {
            const val = JSON.parse(String(row.value_json)) as { topicId?: string; copyTopicId?: string }
            if ((val.topicId && topicSet.has(val.topicId)) || (val.copyTopicId && topicSet.has(val.copyTopicId))) matches = true
          } catch { /* ignore */ }
        }
        if (matches) this.removeMeta('handoff-copy', key)
      }
    }
    for (const row of this.stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'im-digest'").all() as Array<{ key: string; value_json: string }>) {
      try {
        const b = JSON.parse(String(row.value_json)) as { topic?: string; binding?: string }
        if ((b.topic && topicSet.has(b.topic)) || (b.binding && bindingSet.has(b.binding))) this.removeMeta('im-digest', String(row.key))
      } catch { /* ignore */ }
    }
    for (const row of this.stmt("SELECT key, scope, value_json FROM meta_kv WHERE namespace = 'im-external-queue'").all() as Array<{ key: string; scope: string; value_json: string }>) {
      try {
        const item = JSON.parse(String(row.value_json)) as { source?: string; topic?: string }
        if (item.source && sourceSet.has(item.source)) this.removeMeta('im-external-queue', String(row.key))
        else if (item.topic && topicSet.has(item.topic)) {
          const { topic: _drop, ...rest } = item
          this.putMeta('im-external-queue', String(row.key), rest, String(row.scope ?? ''))
        }
      } catch { /* ignore */ }
    }
  }

  private deleteImGraph(projectIds: readonly string[], topicIds: readonly string[], bindings: readonly string[], sources: readonly string[], sourceFiles: Map<string, string>): string[] {
    const secretPaths: string[] = []
    for (const [sourceId, filePath] of sourceFiles) {
      if (filePath) secretPaths.push(filePath)
      const meta = this.getMeta<{ retiring?: { file?: string } }>('im-source-meta', sourceId)
      if (meta?.retiring?.file) secretPaths.push(meta.retiring.file)
    }
    const codes = [...new Set<string>([
      ...this.queryAllByIds<{ code: string }>('SELECT code FROM im_notices WHERE project_id IN', projectIds).map((r) => String(r.code)),
      ...this.queryAllByIds<{ code: string }>('SELECT code FROM im_notices WHERE topic_id IN', topicIds).map((r) => String(r.code)),
      ...this.queryAllByIds<{ code: string }>('SELECT code FROM im_notices WHERE binding_id IN', bindings).map((r) => String(r.code)),
    ])]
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
    ] as const) this.execByIds(sql, ids)
    return secretPaths
  }

  deleteProjectCascade(opts: { id: string; confirmName?: string; includeSubprojects?: boolean; cascadeIm?: boolean }): ProjectDeleteCascadeResult {
    const project = this.needProject(required(opts.id, '项目'))
    ensure(typeof opts.confirmName === 'string' && opts.confirmName === project.name, '请输入准确的项目名称以确认永久删除', 400, 'CONFIRM_MISMATCH')

    const descendants = this.collectDescendantProjects(project.id)
    if (descendants.length > 0 && !opts.includeSubprojects) {
      throw faultWithDetail('该项目存在子项目，请确认是否一并删除', 409, 'HAS_SUBPROJECTS', { subprojects: descendants.map((d) => ({ id: d.id, name: d.name })) })
    }

    const projectIds = [project.id, ...descendants.map((d) => d.id)]
    const projectSet = new Set(projectIds)
    const topicSnapshots = this.queryAllByIds<SqlRow>('SELECT * FROM topics WHERE project_id IN', projectIds).map(mapTopic)
    const topicIds = topicSnapshots.map((t) => t.id)
    const topicSet = new Set(topicIds)

    ensure(this.countByIds('SELECT COUNT(*) AS n FROM inflight WHERE topic_id IN', topicIds) === 0, '项目下仍有正在执行的对话，请先停止后再删除', 409, 'PROJECT_INFLIGHT')
    ensure(this.countByIds('SELECT COUNT(*) AS n FROM operations WHERE project_id IN', projectIds, " AND state = 'running'") === 0, '项目下仍有正在执行的操作，请等待完成后再删除', 409, 'OPERATION_RUNNING')
    ensure(this.countUnconfirmedTransfersFor(projectIds, topicIds) === 0, '项目下仍有未确认的工作区移交，请先完成对账后再删除', 409, 'TRANSFER_UNCONFIRMED')

    const { bindings, sources, sourceFiles } = this.collectImRefs(projectIds, topicIds)
    if ((bindings.length > 0 || sources.length > 0) && !opts.cascadeIm) {
      throw faultWithDetail('项目关联了外部聊天绑定或事件来源，请确认一并解除', 409, 'IM_BINDING_ACTIVE', { bindings: bindings.length, sources: sources.length })
    }

    const filePaths = this.queryAllByIds<{ path: string }>('SELECT path FROM files WHERE project_id IN', projectIds).map((r) => String(r.path))
    const capturePaths = this.queryAllByIds<{ snapshot_json: string }>('SELECT snapshot_json FROM captures WHERE topic_id IN', topicIds).map((r) => extractFilePathFromJson(r.snapshot_json)).filter((p): p is string => Boolean(p))
    const checkpointPathSet = new Set<string>([
      ...this.queryAllByIds<{ value_json: string }>("SELECT value_json FROM meta_kv WHERE namespace = 'checkpoint' AND key IN", topicIds),
      ...this.queryAllByIds<{ value_json: string }>("SELECT value_json FROM meta_kv WHERE namespace = 'checkpoint' AND scope IN", projectIds),
    ].map((r) => extractFilePathFromJson(r.value_json)).filter((p): p is string => Boolean(p)))

    for (const sql of [
      'DELETE FROM events WHERE topic_id IN', 'DELETE FROM receipts WHERE topic_id IN', 'DELETE FROM outbox WHERE topic_id IN',
      'DELETE FROM pending_requests WHERE topic_id IN', 'DELETE FROM scopes WHERE topic_id IN', 'DELETE FROM captures WHERE topic_id IN',
      'UPDATE transfers SET target_topic_id = NULL WHERE target_topic_id IN', 'DELETE FROM transfers WHERE topic_id IN',
      'UPDATE topics SET from_topic_id = NULL WHERE from_topic_id IN', 'DELETE FROM topics WHERE id IN',
    ]) this.execByIds(sql, topicIds)
    for (const sql of [
      'DELETE FROM files WHERE project_id IN', 'DELETE FROM scopes WHERE project_id IN', 'DELETE FROM work_items WHERE project_id IN',
      'DELETE FROM schedule_rules WHERE project_id IN', 'DELETE FROM schedule_fires WHERE project_id IN', 'DELETE FROM proposals WHERE project_id IN',
      'DELETE FROM mail_messages WHERE from_project_id IN', 'DELETE FROM mail_messages WHERE to_project_id IN', 'DELETE FROM account_usage WHERE project_id IN',
      'DELETE FROM operations WHERE project_id IN', 'DELETE FROM transfers WHERE project_id IN', 'DELETE FROM projects WHERE id IN',
    ]) this.execByIds(sql, projectIds)

    for (const survivor of this.listProjects()) {
      if (survivor.contacts?.some((cid) => projectSet.has(cid))) {
        this.putProject({ ...survivor, contacts: survivor.contacts.filter((cid) => !projectSet.has(cid)) })
      }
    }

    // DETACH ONLY from wiki_vaults (NEVER delete vault row or Git repo!)
    let detachedWikis = 0
    for (const vault of this.listVaults<{ id: string; name: string; branch: string; remote?: string; projects: string[]; writePrefixes?: string[] }>()) {
      if (vault.projects.some((pid) => projectSet.has(pid))) {
        this.putVault({ ...vault, projects: vault.projects.filter((pid) => !projectSet.has(pid)) })
        detachedWikis++
      }
    }

    const imSecrets = this.deleteImGraph(projectIds, topicIds, bindings, sources, sourceFiles)
    const [bindingSet, sourceSet] = [new Set(bindings), new Set(sources)]
    this.scrubImDesks(projectSet, topicSet, bindingSet)
    this.scrubSurvivingImSourceMeta(sourceSet, projectSet, topicSet, bindingSet)

    const nsClause = placeholders(PROJECT_META_NAMESPACES.length)
    for (const chunk of chunksOf(projectIds)) {
      const pClause = placeholders(chunk.length)
      this.db.prepare(`DELETE FROM meta_kv WHERE namespace IN (${nsClause}) AND (key IN (${pClause}) OR scope IN (${pClause}))`).run(...PROJECT_META_NAMESPACES, ...chunk, ...chunk)
    }
    if (topicIds.length) {
      const tKeyNs = placeholders(TOPIC_META_KEY_NAMESPACES.length)
      const tScopeNs = placeholders(TOPIC_META_SCOPE_NAMESPACES.length)
      for (const chunk of chunksOf(topicIds)) {
        const tClause = placeholders(chunk.length)
        this.db.prepare(`DELETE FROM meta_kv WHERE namespace IN (${tKeyNs}) AND key IN (${tClause})`).run(...TOPIC_META_KEY_NAMESPACES, ...chunk)
        this.db.prepare(`DELETE FROM meta_kv WHERE namespace IN (${tScopeNs}) AND scope IN (${tClause})`).run(...TOPIC_META_SCOPE_NAMESPACES, ...chunk)
      }
    }
    for (const [ns, pick] of [
      ['wiki-grant', (k: string) => (k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : '')],
      ['wiki-pinned', (k: string) => (k.includes(':') ? k.slice(0, k.indexOf(':')) : '')],
    ] as const) {
      for (const row of this.stmt(`SELECT key, scope FROM meta_kv WHERE namespace = '${ns}'`).all() as Array<{ key: string; scope: string }>) {
        if (projectSet.has(pick(String(row.key))) || projectSet.has(String(row.scope))) this.removeMeta(ns, String(row.key))
      }
    }
    this.scrubTopicScopedMeta(topicSet, bindingSet, sourceSet)

    return {
      deletedProjects: projectIds.length, deletedTopics: topicIds.length, detachedWikis, deletedTopicSnapshots: topicSnapshots,
      filesToUnlink: { files: filePaths, imSecrets, captures: capturePaths, checkpoints: [...checkpointPathSet] },
    }
  }

  deleteTopicCascade(opts: { id: string; cascadeIm?: boolean }): TopicDeleteCascadeResult {
    const topic = this.needTopic(required(opts.id, '话题'))
    const tid = topic.id

    ensure(Number((this.stmt('SELECT COUNT(*) AS n FROM inflight WHERE topic_id = ?').get(tid) as { n: number }).n) === 0, '当前对话正在执行中，请先停止后再删除', 409, 'TOPIC_INFLIGHT')
    const hasRunningOp = (this.stmt("SELECT origin_json FROM operations WHERE state = 'running'").all() as Array<{ origin_json: string }>).some((r) => {
      try { return (JSON.parse(String(r.origin_json)) as { topic?: unknown })?.topic === tid } catch { return false }
    })
    ensure(!hasRunningOp, '当前对话关联的操作仍在运行中，请等待完成后再删除', 409, 'OPERATION_RUNNING')
    ensure(
      Number((this.stmt("SELECT COUNT(*) AS n FROM transfers WHERE (topic_id = ? OR target_topic_id = ?) AND state = 'unconfirmed'").get(tid, tid) as { n: number }).n) === 0,
      '当前对话存在未确认的工作区移交，请先完成对账后再删除', 409, 'TRANSFER_UNCONFIRMED',
    )

    const { bindings, sources, sourceFiles } = this.collectImRefs([], [tid])
    if ((bindings.length > 0 || sources.length > 0) && !opts.cascadeIm) {
      throw faultWithDetail('当前对话关联了外部聊天绑定或事件来源，请确认一并解除', 409, 'IM_BINDING_ACTIVE', { bindings: bindings.length, sources: sources.length })
    }

    const capturePaths = (this.stmt('SELECT snapshot_json FROM captures WHERE topic_id = ?').all(tid) as Array<{ snapshot_json: string }>).map((r) => extractFilePathFromJson(r.snapshot_json)).filter((p): p is string => Boolean(p))
    const checkpointMeta = this.getMeta<{ filePath?: string }>('checkpoint', tid)
    const checkpoints = checkpointMeta?.filePath ? [checkpointMeta.filePath] : []

    const unboundWorkItems = Number(this.stmt('UPDATE work_items SET topic_id = NULL, version = version + 1 WHERE topic_id = ?').run(tid).changes)
    const disabledRules = Number(this.stmt("UPDATE schedule_rules SET topic_id = NULL, enabled = 0, next_at = NULL, error = '关联话题已删除' WHERE topic_id = ?").run(tid).changes)
    this.stmt('UPDATE schedule_fires SET topic_id = NULL WHERE topic_id = ?').run(tid)

    const transferIds = (this.stmt('SELECT id FROM transfers WHERE topic_id = ?').all(tid) as Array<{ id: string }>).map((r) => String(r.id))
    this.stmt('UPDATE transfers SET target_topic_id = NULL WHERE target_topic_id = ?').run(tid)
    this.stmt('DELETE FROM transfers WHERE topic_id = ?').run(tid)
    for (const trId of transferIds) this.removeMeta('transfer-meta', trId)

    for (const sql of [
      'UPDATE topics SET from_topic_id = NULL WHERE from_topic_id = ?', 'DELETE FROM events WHERE topic_id = ?',
      'DELETE FROM receipts WHERE topic_id = ?', 'DELETE FROM outbox WHERE topic_id = ?',
      'DELETE FROM pending_requests WHERE topic_id = ?', 'DELETE FROM scopes WHERE topic_id = ?',
      'DELETE FROM captures WHERE topic_id = ?', 'DELETE FROM topics WHERE id = ?',
    ]) this.stmt(sql).run(tid)

    const imSecrets = this.deleteImGraph([], [tid], bindings, sources, sourceFiles)
    const [emptyProjects, topicSet, bindingSet, sourceSet] = [new Set<string>(), new Set([tid]), new Set(bindings), new Set(sources)]
    this.scrubImDesks(emptyProjects, topicSet, bindingSet)
    this.scrubSurvivingImSourceMeta(sourceSet, emptyProjects, topicSet, bindingSet)

    for (const ns of TOPIC_META_KEY_NAMESPACES) this.removeMeta(ns, tid)
    for (const ns of TOPIC_META_SCOPE_NAMESPACES) this.stmt('DELETE FROM meta_kv WHERE namespace = ? AND scope = ?').run(ns, tid)
    this.scrubTopicScopedMeta(topicSet, bindingSet, sourceSet)

    return { topicSnapshot: topic, unboundWorkItems, disabledRules, filesToUnlink: { imSecrets, captures: capturePaths, checkpoints } }
  }
}

export class NodeStore extends SqliteBase {
  constructor(file: string) { super(file, initNodeSchema) }
  putOutEvent(packet: Packet): void { this.upsert('out_events', ['id', 'topic_id', 'event_json'], [packet.id, packet.topic, JSON.stringify(packet)]) }
  listOutEvents(): Packet[] { return (this.stmt('SELECT event_json FROM out_events ORDER BY rowid').all() as SqlRow[]).map((r) => parseJson<Packet>(r.event_json)) }
  removeOutEvent(id: string): void { this.stmt('DELETE FROM out_events WHERE id = ?').run(id) }
  hasSeenJob(id: string): boolean { return this.stmt('SELECT 1 FROM seen_jobs WHERE id = ?').get(id) !== undefined }
  putSeenJob(id: string, seenAt = Date.now()): void { this.upsert('seen_jobs', ['id', 'seen_at'], [id, seenAt]) }
  removeSeenJob(id: string): void { this.stmt('DELETE FROM seen_jobs WHERE id = ?').run(id) }
  getActiveWork(id: string): NodeWorkRecord | undefined { const r = this.stmt('SELECT job_json FROM active_work WHERE id = ?').get(id) as SqlRow | undefined; return r ? parseJson<NodeWorkRecord>(r.job_json) : undefined }
  putActiveWork(work: NodeWorkRecord): void { this.upsert('active_work', ['id', 'topic_id', 'phase', 'job_json'], [work.id, work.topic.id, work.phase, JSON.stringify(work)]) }
  listActiveWork(topicId?: string): NodeWorkRecord[] {
    const rows = (topicId === undefined ? this.stmt('SELECT job_json FROM active_work ORDER BY rowid').all() : this.stmt('SELECT job_json FROM active_work WHERE topic_id = ? ORDER BY rowid').all(topicId)) as SqlRow[]
    return rows.map((r) => parseJson<NodeWorkRecord>(r.job_json))
  }
  removeActiveWork(id: string): void { this.stmt('DELETE FROM active_work WHERE id = ?').run(id) }
  putPreparedFolder(path: string, parentPath: string): void { this.upsert('prepared_folders', ['path', 'parent_path'], [path, parentPath], 'path') }
  listPreparedFolders(): Array<{ parent: string; path: string }> { return (this.stmt('SELECT path, parent_path FROM prepared_folders ORDER BY rowid').all() as SqlRow[]).map((r) => ({ parent: String(r.parent_path), path: String(r.path) })) }
  getTopicThread(topicId: string): string | undefined { const r = this.stmt('SELECT thread_id FROM topic_threads WHERE topic_id = ?').get(topicId) as SqlRow | undefined; return r ? String(r.thread_id) : undefined }
  putTopicThread(topicId: string, threadId: string): void { this.upsert('topic_threads', ['topic_id', 'thread_id'], [topicId, threadId], 'topic_id') }
}

export class OpsStore extends SqliteBase {
  constructor(file: string) { super(file, initOpsSchema) }
  getReceipt<T>(id: string): OpsReceiptRecord<T> | undefined {
    const r = this.stmt('SELECT * FROM op_receipts WHERE id = ?').get(id) as SqlRow | undefined
    return r ? { id: String(r.id), digest: String(r.digest), result: parseJson<T>(r.result_json), at: Number(r.at) } : undefined
  }
  putReceipt<T extends { state: string }>(receipt: OpsReceiptRecord<T>): OpsReceiptRecord<T> {
    this.upsert('op_receipts', ['id', 'digest', 'state', 'result_json', 'at'], [receipt.id, receipt.digest, receipt.result.state, JSON.stringify(receipt.result), receipt.at])
    return receipt
  }
}

export const openNodeStore = (file: string): NodeStore => new NodeStore(file)
export const openOpsStore = (file: string): OpsStore => new OpsStore(file)
