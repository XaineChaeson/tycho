import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ensure, required } from '../contracts/errors.ts'
import type { Driver, Entry, FileRef, Machine, NativeEvent, Project, Topic } from '../contracts/api.ts'
import type { Job, Packet } from '../contracts/protocol.ts'
import {
  countSql,
  deleteProjectCascade,
  deleteTopicCascade,
  faultWithDetail,
  getProjectDeleteImpact,
  removeMachineCascade,
  type DeleteImpactCounts,
  type MachineRemoveCascadeResult,
  type MachineRemoveImpact,
  type ProjectDeleteCascadeResult,
  type ProjectDeleteImpact,
  type TopicDeleteCascadeResult,
} from './cascade.ts'
import { initHostSchema, initNodeSchema, initOpsSchema } from './schema.ts'

export {
  faultWithDetail,
  type DeleteImpactCounts,
  type MachineRemoveCascadeResult,
  type MachineRemoveImpact,
  type ProjectDeleteCascadeResult,
  type ProjectDeleteImpact,
  type TopicDeleteCascadeResult,
}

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

type SqlRow = Record<string, any>

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ')
const boolToInt = (value: boolean | undefined): number | null => (value === undefined ? null : value ? 1 : 0)
const intToBool = (value: unknown): boolean | undefined => (value === null || value === undefined ? undefined : Boolean(value))
const parseJson = <T>(raw: unknown): T => JSON.parse(String(raw)) as T
const parseOptionalJson = <T>(raw: unknown): T | undefined => (raw === null || raw === undefined ? undefined : (JSON.parse(String(raw)) as T))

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

const extractManagedId = (settings: Record<string, string> | undefined): string | undefined => {
  const raw = settings?.managedAccountId ?? settings?.accountId
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed === 'native' || trimmed === '__native__') return 'native'
  if (trimmed.startsWith('managed:ma_')) return trimmed.slice('managed:'.length)
  return trimmed.startsWith('ma_') ? trimmed : undefined
}

const mapProject = (r: SqlRow): Project => {
  const settings = parseOptionalJson<Record<string, string>>(r.settings_json)
  return stripUndefined<Project>({
    id: String(r.id), parent: r.parent_id ?? undefined, name: String(r.name), order: r.sort_order ?? undefined,
    icon: r.icon ?? undefined, group: r.group_name ?? undefined, note: r.note ?? undefined,
    node: r.node ?? undefined, driver: r.driver ?? undefined, cwd: r.cwd ?? undefined,
    archived: intToBool(r.archived), mcp: intToBool(r.mcp), chat: intToBool(r.chat),
    machines: parseOptionalJson<string[]>(r.machines_json), contacts: parseOptionalJson<string[]>(r.contacts_json),
    managedAccountId: extractManagedId(settings),
    settings,
  })
}

const mapMachine = (r: SqlRow): Machine => stripUndefined<Machine>({
  id: String(r.id), user: r.user_name ?? undefined, name: String(r.name), online: Boolean(r.online),
  drivers: parseJson<Driver[]>(r.drivers_json), folders: parseJson<string[]>(r.folders_json), platform: String(r.platform ?? ''),
})

const mapTopic = (r: SqlRow): Topic => {
  const settings = parseJson<Record<string, string>>(r.settings_json)
  return stripUndefined<Topic>({
    id: String(r.id), project: String(r.project_id), from: r.from_topic_id ?? undefined, revision: r.revision ?? undefined,
    name: String(r.name), node: String(r.node ?? ''), driver: String(r.driver ?? ''), cwd: String(r.cwd ?? ''),
    thread: r.thread ?? undefined, managedAccountId: extractManagedId(settings), settings,
    updated: Number(r.updated), archived: intToBool(r.archived),
  })
}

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

  getProjectDeleteImpact(projectId: string): ProjectDeleteImpact {
    return getProjectDeleteImpact(this, projectId)
  }

  deleteProjectCascade(opts: {
    id: string
    confirmName?: string
    includeSubprojects?: boolean
    cascadeIm?: boolean
  }): ProjectDeleteCascadeResult {
    return deleteProjectCascade(this, opts)
  }

  deleteTopicCascade(opts: { id: string; cascadeIm?: boolean }): TopicDeleteCascadeResult {
    return deleteTopicCascade(this, opts)
  }

  getMachineRemoveImpact(nodeId: string, opts: { online?: boolean } = {}): MachineRemoveImpact {
    const machine = this.needMachine(required(nodeId, '机器'))
    const online = Boolean(opts.online)
    const inflight = countSql(this, 'SELECT COUNT(*) AS n FROM inflight WHERE node_id = ?', machine.id)
    const opRows = this
      .stmt("SELECT action_json FROM operations WHERE state = 'running'")
      .all() as Array<{ action_json: string }>
    const runningOperations = opRows.filter((row) => {
      try {
        const act = JSON.parse(String(row.action_json)) as Record<string, unknown>
        return act?.machine_id === machine.id || act?.node === machine.id || act?.nodeId === machine.id
      } catch {
        return false
      }
    }).length
    const unconfirmedTransfers = countSql(
      this,
      "SELECT COUNT(*) AS n FROM transfers WHERE node_id = ? AND state = 'unconfirmed'",
      machine.id,
    )
    const activeTopics = countSql(
      this,
      'SELECT COUNT(*) AS n FROM topics WHERE node = ? AND COALESCE(archived, 0) = 0',
      machine.id,
    )
    const archivedTopics = countSql(
      this,
      'SELECT COUNT(*) AS n FROM topics WHERE node = ? AND COALESCE(archived, 0) != 0',
      machine.id,
    )
    const queuedOutbox = countSql(this, 'SELECT COUNT(*) AS n FROM outbox WHERE node_id = ?', machine.id)
    const projects = this
      .listProjects()
      .filter((p) => p.node === machine.id || p.machines?.includes(machine.id))
      .map((p) => ({ id: p.id, name: p.name }))
    return {
      id: machine.id,
      name: machine.name,
      online,
      inflight,
      runningOperations,
      unconfirmedTransfers,
      activeTopics,
      archivedTopics,
      queuedOutbox,
      projects,
      blockers: { online, inflight, runningOperations, unconfirmedTransfers },
    }
  }

  removeMachineCascade(opts: {
    id: string
    forceUnbind?: boolean
    isOnline?: boolean
  }): MachineRemoveCascadeResult {
    const impact = this.getMachineRemoveImpact(opts.id, { online: opts.isOnline })
    return removeMachineCascade(this, impact, { forceUnbind: opts.forceUnbind })
  }

  scrubNodeSecondaryRefs(
    nid: string,
    keyNamespaces: readonly string[],
    prefixNamespaces: readonly string[],
  ): void {
    const parseSafe = <T>(raw: unknown): T | undefined => {
      try { return JSON.parse(String(raw)) as T } catch { return undefined }
    }
    for (const g of this.stmt('SELECT id, source_id, slug, revision, machines_json FROM skill_grants').all() as SqlRow[]) {
      const machines = parseSafe<string[]>(g.machines_json)
      if (!Array.isArray(machines) || !machines.includes(nid)) continue
      const next = machines.filter((m) => m !== nid)
      if (!next.length) this.removeSkillGrant(String(g.id))
      else this.putSkillGrant(String(g.id), { source: String(g.source_id), slug: String(g.slug), revision: String(g.revision), machines: next })
    }
    for (const row of this.stmt("SELECT id, kind, data_json FROM accounts WHERE kind IN ('registration', 'managed')").all() as SqlRow[]) {
      const data = parseSafe<Record<string, any>>(row.data_json)
      if (!data || !Array.isArray(data.nodes) || !data.nodes.includes(nid)) continue
      const nextNodes = data.nodes.filter((m: unknown) => m !== nid)
      const nodesJson = row.kind === 'registration' ? JSON.stringify(nextNodes) : nextNodes.length ? JSON.stringify(nextNodes) : null
      if (row.kind === 'registration') data.nodes = nextNodes
      else if (nextNodes.length) data.nodes = nextNodes
      else delete data.nodes
      this.stmt('UPDATE accounts SET nodes_json = ?, data_json = ? WHERE id = ?').run(nodesJson, JSON.stringify(data), String(row.id))
    }
    const prefix = `${nid}:`
    this.db
      .prepare(`DELETE FROM meta_kv WHERE namespace IN (${placeholders(keyNamespaces.length)}) AND key = ?`)
      .run(...keyNamespaces, nid)
    this.db
      .prepare(`DELETE FROM meta_kv WHERE namespace IN (${placeholders(prefixNamespaces.length)}) AND (scope = ? OR substr(key, 1, ?) = ?)`)
      .run(...prefixNamespaces, nid, prefix.length, prefix)
    for (const row of this.stmt("SELECT key, scope, value_json FROM meta_kv WHERE namespace = 'project-logins'").all() as SqlRow[]) {
      const scopeRec = parseSafe<Record<string, any>>(row.value_json)
      if (!scopeRec) continue
      let dirty = false
      if (scopeRec.pinned && typeof scopeRec.pinned === 'object' && scopeRec.pinned.node === nid) {
        delete scopeRec.pinned
        dirty = true
      }
      if (Array.isArray(scopeRec.allowlist)) {
        const nextAllow = scopeRec.allowlist.filter((e: unknown) => typeof e !== 'string' || !e.startsWith(prefix))
        if (nextAllow.length !== scopeRec.allowlist.length) {
          if (nextAllow.length) scopeRec.allowlist = nextAllow
          else delete scopeRec.allowlist
          dirty = true
        }
      }
      if (dirty) this.putMeta('project-logins', String(row.key), scopeRec, String(row.scope ?? ''))
    }
    for (const row of this.stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'admission'").all() as SqlRow[]) {
      if (parseSafe<{ issuedNodeId?: string }>(row.value_json)?.issuedNodeId === nid) {
        this.removeMeta('admission', String(row.key))
      }
    }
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
