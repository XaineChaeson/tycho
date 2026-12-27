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

type SqlRow = Record<string, any>

function boolToInt(value: boolean | undefined): number | null {
  return value === undefined ? null : value ? 1 : 0
}

function intToBool(value: unknown): boolean | undefined {
  return value === null || value === undefined ? undefined : Boolean(value)
}

function parseJson<T>(raw: unknown): T {
  return JSON.parse(String(raw)) as T
}

function parseOptionalJson<T>(raw: unknown): T | undefined {
  return raw === null || raw === undefined ? undefined : (JSON.parse(String(raw)) as T)
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) delete obj[key]
  }
  return obj
}

export class SqliteBase {
  db: DatabaseSync
  #depth = 0
  #after: Array<() => void> = []
  #stmts = new Map<string, StatementSync>()

  constructor(file: string, init: (db: DatabaseSync) => void) {
    if (file !== ':memory:') {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(file)
    init(this.db)
  }

  stmt(sql: string): StatementSync {
    let cached = this.#stmts.get(sql)
    if (!cached) {
      cached = this.db.prepare(sql)
      this.#stmts.set(sql, cached)
    }
    return cached
  }

  after(fn: () => void): void {
    if (this.#depth > 0) {
      this.#after.push(fn)
      return
    }
    try {
      fn()
    } catch (err) {
      console.error('[tycho:store] post-commit hook failed:', err)
    }
  }

  write<T>(fn: () => T): T {
    const depth = this.#depth
    const afterMark = this.#after.length
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
    } else {
      this.db.exec(`SAVEPOINT sp_${depth}`)
    }
    this.#depth++
    let result: T
    try {
      result = fn()
      if (result instanceof Promise) {
        throw new Error('Asynchronous transaction')
      }
      if (depth === 0) {
        this.db.exec('COMMIT')
      } else {
        this.db.exec(`RELEASE SAVEPOINT sp_${depth}`)
      }
    } catch (err) {
      this.#after.length = afterMark
      if (depth === 0) {
        this.db.exec('ROLLBACK')
      } else {
        this.db.exec(`ROLLBACK TO SAVEPOINT sp_${depth}`)
        this.db.exec(`RELEASE SAVEPOINT sp_${depth}`)
      }
      throw err
    } finally {
      this.#depth--
    }
    if (depth === 0) {
      for (const notify of this.#after.splice(0)) {
        try {
          notify()
        } catch (err) {
          console.error('[tycho:store] post-commit hook failed:', err)
        }
      }
    }
    return result
  }

  checkpoint(): void {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  close(): void {
    this.#stmts.clear()
    this.db.close()
  }
}

function mapProject(row: SqlRow): Project {
  return stripUndefined<Project>({
    id: String(row.id),
    parent: row.parent_id ?? undefined,
    name: String(row.name),
    order: row.sort_order ?? undefined,
    icon: row.icon ?? undefined,
    group: row.group_name ?? undefined,
    note: row.note ?? undefined,
    node: row.node ?? undefined,
    driver: row.driver ?? undefined,
    cwd: row.cwd ?? undefined,
    archived: intToBool(row.archived),
    mcp: intToBool(row.mcp),
    chat: intToBool(row.chat),
    machines: parseOptionalJson<string[]>(row.machines_json),
    contacts: parseOptionalJson<string[]>(row.contacts_json),
    settings: parseOptionalJson<Record<string, string>>(row.settings_json),
  })
}

function mapMachine(row: SqlRow): Machine {
  return stripUndefined<Machine>({
    id: String(row.id),
    user: row.user_name ?? undefined,
    name: String(row.name),
    online: Boolean(row.online),
    drivers: parseJson<Driver[]>(row.drivers_json),
    folders: parseJson<string[]>(row.folders_json),
    platform: String(row.platform ?? ''),
  })
}

function mapTopic(row: SqlRow): Topic {
  return stripUndefined<Topic>({
    id: String(row.id),
    project: String(row.project_id),
    from: row.from_topic_id ?? undefined,
    revision: row.revision ?? undefined,
    name: String(row.name),
    node: String(row.node ?? ''),
    driver: String(row.driver ?? ''),
    cwd: String(row.cwd ?? ''),
    thread: row.thread ?? undefined,
    settings: parseJson<Record<string, string>>(row.settings_json),
    updated: Number(row.updated),
    archived: intToBool(row.archived),
  })
}

function mapEventEntry(row: SqlRow): Entry {
  return {
    ...parseJson<NativeEvent>(row.data_json),
    seq: Number(row.seq),
    time: Number(row.time),
    topic: String(row.topic_id),
  }
}

function mapReceipt(row: SqlRow): ReceiptRecord {
  return stripUndefined<ReceiptRecord>({
    id: String(row.id),
    topic: String(row.topic_id),
    digest: row.digest ?? undefined,
    state: String(row.state),
    at: Number(row.at),
  })
}

function mapWorkItem<T>(row: SqlRow): T {
  return stripUndefined({
    id: String(row.id),
    project: String(row.project_id),
    topic: row.topic_id ?? undefined,
    name: String(row.name),
    state: String(row.state),
    version: Number(row.version),
    at: Number(row.at),
    holder: row.holder ?? undefined,
    notes: parseJson(row.notes_json),
  }) as T
}

function mapRule<T>(row: SqlRow): T {
  return stripUndefined({
    id: String(row.id),
    project: String(row.project_id),
    work: row.work_id ?? undefined,
    topic: row.topic_id ?? undefined,
    title: String(row.title),
    text: String(row.text),
    mode: row.mode ?? undefined,
    binding: String(row.binding),
    next: row.next_at === null || row.next_at === undefined ? null : Number(row.next_at),
    cron: row.cron ?? undefined,
    tz: String(row.tz),
    missed: String(row.missed),
    enabled: Boolean(row.enabled),
    error: row.error ?? undefined,
  }) as T
}

function mapFire<T>(row: SqlRow): T {
  return stripUndefined({
    id: String(row.id),
    rule: String(row.rule_id),
    project: String(row.project_id),
    topic: row.topic_id ?? undefined,
    at: Number(row.at),
    status: String(row.status),
    result: row.result ?? undefined,
  }) as T
}

function mapProposal<T>(row: SqlRow): T {
  return stripUndefined({
    id: String(row.id),
    project: String(row.project_id),
    actor: String(row.actor),
    origin: String(row.origin),
    at: Number(row.at),
    state: String(row.state),
    action: String(row.action),
    reason: String(row.reason),
    key: row.idempotency_key ?? undefined,
    params: parseJson(row.params_json),
    base: String(row.base_snapshot),
  }) as T
}

function mapUsage<T>(row: SqlRow): T {
  return {
    node: String(row.node_id),
    driver: String(row.driver_id),
    project: String(row.project_id),
    turns: Number(row.turns),
    billed: Number(row.billed),
    input: Number(row.input_tokens),
    output: Number(row.output_tokens),
    cached: Number(row.cached_tokens),
    written: Number(row.written_tokens),
    cost: Number(row.cost),
    priced: Number(row.priced),
    duration: Number(row.duration_ms),
    durations: Number(row.durations),
    failed: Number(row.failed),
  } as T
}

function mapOperation<T>(row: SqlRow): T {
  return stripUndefined({
    id: String(row.id),
    project: String(row.project_id),
    origin: parseJson(row.origin_json),
    request_id: String(row.request_id),
    action: parseJson(row.action_json),
    state: String(row.state),
    at: Number(row.at),
    decided: row.decided ?? undefined,
    result: parseOptionalJson(row.result_json),
  }) as T
}

function mapVault<T>(row: SqlRow): T {
  return stripUndefined({
    id: String(row.id),
    name: String(row.name),
    branch: String(row.branch),
    remote: row.remote ?? undefined,
    projects: parseJson<string[]>(row.projects_json),
    writePrefixes: parseOptionalJson<string[]>(row.write_prefixes_json),
  }) as T
}

function mapSkillSource<T>(row: SqlRow): T {
  return {
    id: String(row.id),
    name: String(row.name),
    remote: String(row.remote),
    branch: String(row.branch),
    subpath: String(row.subpath),
    commit: String(row.commit_sha),
    updated: Number(row.updated),
    skills: parseJson(row.skills_json),
  } as T
}

function mapSkillGrant<T>(row: SqlRow): T {
  return {
    source: String(row.source_id),
    slug: String(row.slug),
    revision: String(row.revision),
    machines: parseJson<string[]>(row.machines_json),
  } as T
}

export class Store extends SqliteBase {
  constructor(file: string) {
    super(file, initHostSchema)
  }

  private needRow<T>(value: T | undefined): T {
    ensure(value !== undefined, '记录不存在', 404, 'NOT_FOUND')
    return value
  }

  // --- Projects ---

  getProject(id: string): Project | undefined {
    const row = this.stmt('SELECT * FROM projects WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapProject(row) : undefined
  }

  needProject(id: string): Project {
    return this.needRow(this.getProject(id))
  }

  putProject(p: Project): Project {
    this.stmt(`
      INSERT INTO projects (
        id, parent_id, name, sort_order, icon, group_name, note,
        node, driver, cwd, archived, mcp, chat,
        machines_json, contacts_json, settings_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        parent_id = excluded.parent_id,
        name = excluded.name,
        sort_order = excluded.sort_order,
        icon = excluded.icon,
        group_name = excluded.group_name,
        note = excluded.note,
        node = excluded.node,
        driver = excluded.driver,
        cwd = excluded.cwd,
        archived = excluded.archived,
        mcp = excluded.mcp,
        chat = excluded.chat,
        machines_json = excluded.machines_json,
        contacts_json = excluded.contacts_json,
        settings_json = excluded.settings_json
    `).run(
      p.id,
      p.parent ?? null,
      p.name,
      p.order ?? null,
      p.icon ?? null,
      p.group ?? null,
      p.note ?? null,
      p.node ?? null,
      p.driver ?? null,
      p.cwd ?? null,
      boolToInt(p.archived),
      boolToInt(p.mcp),
      boolToInt(p.chat),
      p.machines !== undefined ? JSON.stringify(p.machines) : null,
      p.contacts !== undefined ? JSON.stringify(p.contacts) : null,
      p.settings !== undefined ? JSON.stringify(p.settings) : null,
    )
    return p
  }

  listProjects(): Project[] {
    return (this.stmt('SELECT * FROM projects ORDER BY rowid').all() as SqlRow[]).map(mapProject)
  }

  // --- Machines ---

  getMachine(id: string): Machine | undefined {
    const row = this.stmt('SELECT * FROM machines WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapMachine(row) : undefined
  }

  needMachine(id: string): Machine {
    return this.needRow(this.getMachine(id))
  }

  putMachine(m: Pick<Machine, 'id' | 'name'> & Partial<Machine>): Machine {
    const normalized: Machine = stripUndefined<Machine>({
      id: m.id,
      name: m.name,
      user: m.user,
      online: Boolean(m.online),
      platform: m.platform ?? '',
      drivers: m.drivers ?? [],
      folders: m.folders ?? [],
    })
    this.stmt(`
      INSERT INTO machines (id, name, user_name, online, platform, drivers_json, folders_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        user_name = excluded.user_name,
        online = excluded.online,
        platform = excluded.platform,
        drivers_json = excluded.drivers_json,
        folders_json = excluded.folders_json
    `).run(
      normalized.id,
      normalized.name,
      normalized.user ?? null,
      normalized.online ? 1 : 0,
      normalized.platform,
      JSON.stringify(normalized.drivers),
      JSON.stringify(normalized.folders),
    )
    return normalized
  }

  listMachines(): Machine[] {
    return (this.stmt('SELECT * FROM machines ORDER BY rowid').all() as SqlRow[]).map(mapMachine)
  }

  // --- Topics ---

  getTopic(id: string): Topic | undefined {
    const row = this.stmt('SELECT * FROM topics WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapTopic(row) : undefined
  }

  needTopic(id: string): Topic {
    return this.needRow(this.getTopic(id))
  }

  findTopicByThread(node: string, driver: string, thread: string): Topic | undefined {
    const row = this.stmt(
      'SELECT * FROM topics WHERE node = ? AND driver = ? AND thread = ?',
    ).get(node, driver, thread) as SqlRow | undefined
    return row ? mapTopic(row) : undefined
  }

  putTopic(t: Topic): Topic {
    this.stmt(`
      INSERT INTO topics (
        id, project_id, from_topic_id, revision, name,
        node, driver, cwd, thread, settings_json, updated, archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        from_topic_id = excluded.from_topic_id,
        revision = excluded.revision,
        name = excluded.name,
        node = excluded.node,
        driver = excluded.driver,
        cwd = excluded.cwd,
        thread = excluded.thread,
        settings_json = excluded.settings_json,
        updated = excluded.updated,
        archived = excluded.archived
    `).run(
      t.id,
      t.project,
      t.from ?? null,
      t.revision ?? null,
      t.name,
      t.node,
      t.driver,
      t.cwd,
      t.thread ?? null,
      JSON.stringify(t.settings ?? {}),
      t.updated,
      boolToInt(t.archived),
    )
    return t
  }

  listTopics(projectId?: string): Topic[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM topics ORDER BY rowid').all()
        : this.stmt('SELECT * FROM topics WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map(mapTopic)
  }

  // --- Events & FTS5 Search ---

  maxEventSeq(): number {
    const row = this.stmt('SELECT COALESCE(MAX(seq), 0) AS n FROM events').get() as SqlRow
    return Number(row.n)
  }

  insertStateEvent(time: number): number {
    const res = this.stmt('INSERT INTO events (time) VALUES (?)').run(time)
    return Number(res.lastInsertRowid)
  }

  insertEntryEvent(topicId: string, event: NativeEvent, time: number, source?: string): number | null {
    const res = this.stmt(`
      INSERT OR IGNORE INTO events (
        topic_id, time, event_type, event_id, turn_id, request_id, state, text_body, data_json, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      topicId,
      time,
      event.type,
      event.id ?? null,
      event.turn ?? null,
      event.request ?? null,
      event.state ?? null,
      event.text ?? null,
      JSON.stringify(event),
      source ?? null,
    )
    return res.changes ? Number(res.lastInsertRowid) : null
  }

  readEvents(afterSeq: number, topicId?: string): ChangeEvent[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? ORDER BY seq').all(afterSeq)
        : this.stmt('SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? AND topic_id = ? ORDER BY seq').all(
            afterSeq,
            topicId,
          )
    ) as SqlRow[]
    return rows.map((row) =>
      row.data_json
        ? { type: 'entry', entry: mapEventEntry(row) }
        : { type: 'state', seq: Number(row.seq) },
    )
  }

  findTopicRequestEvent(topicId: string, requestId: string): Entry | undefined {
    const row = this.stmt(`
      SELECT seq, topic_id, time, data_json FROM events
      WHERE topic_id = ? AND event_type = 'request' AND request_id = ?
      ORDER BY seq DESC LIMIT 1
    `).get(topicId, requestId) as SqlRow | undefined
    return row ? mapEventEntry(row) : undefined
  }

  listRecentTopicMessages(topicId: string, limit: number): Entry[] {
    const rows = this.stmt(`
      SELECT seq, topic_id, time, data_json FROM events
      WHERE topic_id = ? AND event_type IN ('user', 'answer')
      ORDER BY seq DESC LIMIT ?
    `).all(topicId, limit) as SqlRow[]
    return rows.reverse().map(mapEventEntry)
  }

  listEndEventsAfter(afterSeq: number): Entry[] {
    const rows = this.stmt(`
      SELECT seq, topic_id, time, data_json FROM events
      WHERE seq > ? AND event_type = 'end'
      ORDER BY seq
    `).all(afterSeq) as SqlRow[]
    return rows.map(mapEventEntry)
  }

  listImEventsAfter(afterSeq: number): Entry[] {
    const rows = this.stmt(`
      SELECT seq, topic_id, time, data_json FROM events
      WHERE seq > ? AND event_id LIKE 'we%-%'
      ORDER BY seq
    `).all(afterSeq) as SqlRow[]
    return rows.map(mapEventEntry)
  }

  findTopicAnswerById(topicId: string, eventId: string): Entry | undefined {
    const row = this.stmt(`
      SELECT seq, topic_id, time, data_json FROM events
      WHERE topic_id = ? AND event_type = 'answer' AND event_id = ?
      ORDER BY seq DESC LIMIT 1
    `).get(topicId, eventId) as SqlRow | undefined
    return row ? mapEventEntry(row) : undefined
  }

  searchEvents(term: string, limit = 100): Entry[] {
    const query = term.trim()
    if (!query) return []
    const tokens = [...new Set(query.split(/\s+/).filter(Boolean))].slice(0, 16)
    if (!tokens.length) return []
    const ftsTokens = tokens.filter((t) => [...t].length >= 3)
    const shortTokens = tokens.filter((t) => [...t].length < 3)
    let rows: SqlRow[]
    if (ftsTokens.length) {
      const matchExpr = ftsTokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ')
      const extraWhere = shortTokens.map(() => ' AND instr(lower(e.text_body), lower(?)) > 0').join('')
      rows = this.stmt(`
        SELECT e.seq, e.topic_id, e.time, e.data_json
        FROM events_fts f
        JOIN events e ON e.seq = f.rowid
        WHERE events_fts MATCH ?${extraWhere}
        ORDER BY e.seq DESC LIMIT ?
      `).all(matchExpr, ...shortTokens, limit) as SqlRow[]
    } else {
      const filters = shortTokens.map(() => 'instr(lower(text_body), lower(?)) > 0').join(' AND ')
      rows = this.stmt(`
        SELECT seq, topic_id, time, data_json FROM events
        WHERE event_type IN ('user', 'answer') AND text_body IS NOT NULL AND ${filters}
        ORDER BY seq DESC LIMIT ?
      `).all(...shortTokens, limit) as SqlRow[]
    }
    return rows.map(mapEventEntry)
  }

  // --- Receipts, Outbox, Inflight, Pending Requests ---

  getReceipt(id: string): ReceiptRecord | undefined {
    const row = this.stmt('SELECT * FROM receipts WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapReceipt(row) : undefined
  }

  needReceipt(id: string): ReceiptRecord {
    return this.needRow(this.getReceipt(id))
  }

  putReceipt(r: ReceiptRecord): ReceiptRecord {
    this.stmt(`
      INSERT INTO receipts (id, topic_id, digest, state, at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        topic_id = excluded.topic_id,
        digest = excluded.digest,
        state = excluded.state,
        at = excluded.at
    `).run(r.id, r.topic, r.digest ?? null, r.state, r.at)
    return r
  }

  listReceipts(topicId?: string): ReceiptRecord[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT * FROM receipts ORDER BY rowid').all()
        : this.stmt('SELECT * FROM receipts WHERE topic_id = ? ORDER BY rowid').all(topicId)
    ) as SqlRow[]
    return rows.map(mapReceipt)
  }

  listRecentReceipts(limit = 200): ReceiptRecord[] {
    return (this.stmt('SELECT * FROM receipts ORDER BY rowid DESC LIMIT ?').all(limit) as SqlRow[]).map(mapReceipt)
  }

  getOutbox(id: string): Job | undefined {
    const row = this.stmt('SELECT job_json FROM outbox WHERE id = ?').get(id) as SqlRow | undefined
    return row ? parseJson<Job>(row.job_json) : undefined
  }

  putOutbox(job: Job): Job {
    this.stmt(`
      INSERT INTO outbox (id, node_id, topic_id, op, job_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        node_id = excluded.node_id,
        topic_id = excluded.topic_id,
        op = excluded.op,
        job_json = excluded.job_json
    `).run(job.id, job.topic.node, job.topic.id, job.command.op, JSON.stringify(job))
    return job
  }

  listOutbox(nodeId?: string): Job[] {
    const rows = (
      nodeId === undefined
        ? this.stmt('SELECT job_json FROM outbox ORDER BY rowid').all()
        : this.stmt('SELECT job_json FROM outbox WHERE node_id = ? ORDER BY rowid').all(nodeId)
    ) as SqlRow[]
    return rows.map((row) => parseJson<Job>(row.job_json))
  }

  removeOutbox(id: string): void {
    this.stmt('DELETE FROM outbox WHERE id = ?').run(id)
  }

  countOutbox(): number {
    return Number((this.stmt('SELECT COUNT(*) AS n FROM outbox').get() as SqlRow).n)
  }

  putInflight(id: string, topicId: string, nodeId: string): void {
    this.stmt(`
      INSERT INTO inflight (id, topic_id, node_id) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET topic_id = excluded.topic_id, node_id = excluded.node_id
    `).run(id, topicId, nodeId)
  }

  removeInflight(id: string): void {
    this.stmt('DELETE FROM inflight WHERE id = ?').run(id)
  }

  countInflight(): number {
    return Number((this.stmt('SELECT COUNT(*) AS n FROM inflight').get() as SqlRow).n)
  }

  getPendingRequest(topicId: string, requestId: string): PendingRequestRecord | undefined {
    const row = this.stmt('SELECT * FROM pending_requests WHERE topic_id = ? AND request_id = ?').get(
      topicId,
      requestId,
    ) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined<PendingRequestRecord>({
      topic: String(row.topic_id),
      request: String(row.request_id),
      turn: row.turn_id ?? undefined,
      choices: parseOptionalJson<string[]>(row.choices_json),
    })
  }

  putPendingRequest(p: PendingRequestRecord): void {
    this.stmt(`
      INSERT INTO pending_requests (topic_id, request_id, turn_id, choices_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(topic_id, request_id) DO UPDATE SET
        turn_id = excluded.turn_id,
        choices_json = excluded.choices_json
    `).run(p.topic, p.request, p.turn ?? null, p.choices ? JSON.stringify(p.choices) : null)
  }

  listPendingRequests(topicId?: string): PendingRequestRecord[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT * FROM pending_requests ORDER BY rowid').all()
        : this.stmt('SELECT * FROM pending_requests WHERE topic_id = ? ORDER BY rowid').all(topicId)
    ) as SqlRow[]
    return rows.map((row) =>
      stripUndefined<PendingRequestRecord>({
        topic: String(row.topic_id),
        request: String(row.request_id),
        turn: row.turn_id ?? undefined,
        choices: parseOptionalJson<string[]>(row.choices_json),
      }),
    )
  }

  removePendingRequest(topicId: string, requestId: string): void {
    this.stmt('DELETE FROM pending_requests WHERE topic_id = ? AND request_id = ?').run(topicId, requestId)
  }

  // --- Files, Browser Sessions, Scopes, Login Attempts ---

  getFile(path: string): StoredFile | undefined {
    const row = this.stmt('SELECT * FROM files WHERE path = ?').get(path) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined<StoredFile>({
      path: String(row.path),
      project: String(row.project_id),
      name: String(row.name),
      size: Number(row.size),
      mime: row.mime ?? undefined,
    })
  }

  needFile(path: string): StoredFile {
    return this.needRow(this.getFile(path))
  }

  putFile(file: StoredFile): StoredFile {
    this.stmt(`
      INSERT INTO files (path, project_id, name, size, mime) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        project_id = excluded.project_id,
        name = excluded.name,
        size = excluded.size,
        mime = excluded.mime
    `).run(file.path, file.project, file.name, file.size, file.mime ?? null)
    return file
  }

  removeFile(path: string): boolean {
    const res = this.stmt('DELETE FROM files WHERE path = ?').run(path)
    return Number(res.changes) > 0
  }

  listFiles(projectId?: string): StoredFile[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM files ORDER BY rowid').all()
        : this.stmt('SELECT * FROM files WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map((row) =>
      stripUndefined<StoredFile>({
        path: String(row.path),
        project: String(row.project_id),
        name: String(row.name),
        size: Number(row.size),
        mime: row.mime ?? undefined,
      }),
    )
  }

  getSession(id: string): BrowserSessionRecord | undefined {
    const row = this.stmt('SELECT * FROM browser_sessions WHERE id = ?').get(id) as SqlRow | undefined
    return row ? { id: String(row.id), expires: Number(row.expires), device: String(row.device) } : undefined
  }

  putSession(id: string, expires: number, device: string): void {
    this.stmt(`
      INSERT INTO browser_sessions (id, expires, device) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET expires = excluded.expires, device = excluded.device
    `).run(id, expires, device)
  }

  removeSession(id: string): void {
    this.stmt('DELETE FROM browser_sessions WHERE id = ?').run(id)
  }

  listActiveSessions(now: number): BrowserSessionRecord[] {
    return (this.stmt('SELECT * FROM browser_sessions WHERE expires > ? ORDER BY rowid').all(now) as SqlRow[]).map(
      (row) => ({ id: String(row.id), expires: Number(row.expires), device: String(row.device) }),
    )
  }

  getScope(tokenHash: string): ScopeRecord | undefined {
    const row = this.stmt('SELECT * FROM scopes WHERE token_hash = ?').get(tokenHash) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined<ScopeRecord>({
      tokenHash: String(row.token_hash),
      projectId: String(row.project_id),
      topicId: row.topic_id ?? undefined,
      nodeId: row.node_id ?? undefined,
      actor: row.actor ?? undefined,
    })
  }

  putScope(row: ScopeRecord): void {
    this.stmt(`
      INSERT INTO scopes (token_hash, project_id, topic_id, node_id, actor)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(token_hash) DO UPDATE SET
        project_id = excluded.project_id,
        topic_id = excluded.topic_id,
        node_id = excluded.node_id,
        actor = excluded.actor
    `).run(row.tokenHash, row.projectId, row.topicId ?? null, row.nodeId ?? null, row.actor ?? null)
  }

  listScopesByProject(projectId: string): ScopeRecord[] {
    return (this.stmt('SELECT * FROM scopes WHERE project_id = ? ORDER BY rowid').all(projectId) as SqlRow[]).map(
      (row) =>
        stripUndefined<ScopeRecord>({
          tokenHash: String(row.token_hash),
          projectId: String(row.project_id),
          topicId: row.topic_id ?? undefined,
          nodeId: row.node_id ?? undefined,
          actor: row.actor ?? undefined,
        }),
    )
  }

  deleteScopesByProject(projectId: string): void {
    this.stmt('DELETE FROM scopes WHERE project_id = ?').run(projectId)
  }

  putLoginAttempt(id: string, node: string, browser: string): void {
    this.stmt(`
      INSERT INTO login_attempts (id, node_id, browser_id) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET node_id = excluded.node_id, browser_id = excluded.browser_id
    `).run(id, node, browser)
  }

  needLoginAttempt(id: string): LoginAttemptRecord {
    const row = this.stmt('SELECT * FROM login_attempts WHERE id = ?').get(id) as SqlRow | undefined
    const found = this.needRow(row)
    return { id: String(found.id), node: String(found.node_id), browser: String(found.browser_id) }
  }

  // --- Work Items, Schedule Rules & Fires ---

  getWork<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM work_items WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapWorkItem<T>(row) : undefined
  }

  needWork<T>(id: string): T {
    return this.needRow(this.getWork<T>(id))
  }

  putWork<T extends { id: string; project: string; topic?: string; name: string; state: string; version: number; at: number; holder?: string; notes: unknown[] }>(
    w: T,
  ): T {
    this.stmt(`
      INSERT INTO work_items (id, project_id, topic_id, name, state, version, at, holder, notes_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        topic_id = excluded.topic_id,
        name = excluded.name,
        state = excluded.state,
        version = excluded.version,
        at = excluded.at,
        holder = excluded.holder,
        notes_json = excluded.notes_json
    `).run(
      w.id,
      w.project,
      w.topic ?? null,
      w.name,
      w.state,
      w.version,
      w.at,
      w.holder ?? null,
      JSON.stringify(w.notes),
    )
    return w
  }

  listWork<T>(projectId?: string): T[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM work_items ORDER BY rowid').all()
        : this.stmt('SELECT * FROM work_items WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map((row) => mapWorkItem<T>(row))
  }

  getRule<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM schedule_rules WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapRule<T>(row) : undefined
  }

  needRule<T>(id: string): T {
    return this.needRow(this.getRule<T>(id))
  }

  putRule<T extends { id: string; project: string; work?: string; topic?: string; title: string; text: string; mode?: string; binding: string; next: number | null; cron?: string; tz: string; missed: string; enabled: boolean; error?: string }>(
    r: T,
  ): T {
    this.stmt(`
      INSERT INTO schedule_rules (
        id, project_id, work_id, topic_id, title, text, mode, binding,
        next_at, cron, tz, missed, enabled, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        work_id = excluded.work_id,
        topic_id = excluded.topic_id,
        title = excluded.title,
        text = excluded.text,
        mode = excluded.mode,
        binding = excluded.binding,
        next_at = excluded.next_at,
        cron = excluded.cron,
        tz = excluded.tz,
        missed = excluded.missed,
        enabled = excluded.enabled,
        error = excluded.error
    `).run(
      r.id,
      r.project,
      r.work ?? null,
      r.topic ?? null,
      r.title,
      r.text,
      r.mode ?? null,
      r.binding,
      r.next,
      r.cron ?? null,
      r.tz,
      r.missed,
      r.enabled ? 1 : 0,
      r.error ?? null,
    )
    return r
  }

  listRules<T>(projectId?: string): T[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM schedule_rules ORDER BY rowid').all()
        : this.stmt('SELECT * FROM schedule_rules WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map((row) => mapRule<T>(row))
  }

  listDueRules<T>(now: number): T[] {
    const rows = this.stmt(
      'SELECT * FROM schedule_rules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY rowid',
    ).all(now) as SqlRow[]
    return rows.map((row) => mapRule<T>(row))
  }

  removeRule(id: string): void {
    this.stmt('DELETE FROM schedule_rules WHERE id = ?').run(id)
  }

  getFire<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM schedule_fires WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapFire<T>(row) : undefined
  }

  putFire<T extends { id: string; rule: string; project: string; topic?: string; at: number; status: string; result?: string }>(
    f: T,
  ): T {
    this.stmt(`
      INSERT INTO schedule_fires (id, rule_id, project_id, topic_id, at, status, result)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        rule_id = excluded.rule_id,
        project_id = excluded.project_id,
        topic_id = excluded.topic_id,
        at = excluded.at,
        status = excluded.status,
        result = excluded.result
    `).run(f.id, f.rule, f.project, f.topic ?? null, f.at, f.status, f.result ?? null)
    return f
  }

  listFires<T>(projectId?: string): T[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM schedule_fires ORDER BY rowid').all()
        : this.stmt('SELECT * FROM schedule_fires WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map((row) => mapFire<T>(row))
  }

  // --- Proposals & Mail ---

  needProposal<T>(id: string): T {
    const row = this.stmt('SELECT * FROM proposals WHERE id = ?').get(id) as SqlRow | undefined
    return mapProposal<T>(this.needRow(row))
  }

  putProposal<T extends { id: string; project: string; actor: string; origin: string; at: number; state: string; action: string; reason: string; key?: string; params: Record<string, any>; base: string }>(
    p: T,
  ): T {
    this.stmt(`
      INSERT INTO proposals (
        id, project_id, actor, origin, at, state, action, reason, idempotency_key, params_json, base_snapshot
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        actor = excluded.actor,
        origin = excluded.origin,
        at = excluded.at,
        state = excluded.state,
        action = excluded.action,
        reason = excluded.reason,
        idempotency_key = excluded.idempotency_key,
        params_json = excluded.params_json,
        base_snapshot = excluded.base_snapshot
    `).run(
      p.id,
      p.project,
      p.actor,
      p.origin,
      p.at,
      p.state,
      p.action,
      p.reason,
      p.key ?? null,
      JSON.stringify(p.params),
      p.base,
    )
    return p
  }

  listProposals<T>(projectId?: string): T[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM proposals ORDER BY rowid').all()
        : this.stmt('SELECT * FROM proposals WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map((row) => mapProposal<T>(row))
  }

  listPendingProposals<T>(): T[] {
    return (this.stmt("SELECT * FROM proposals WHERE state = 'pending' ORDER BY rowid DESC").all() as SqlRow[]).map(
      (row) => mapProposal<T>(row),
    )
  }

  putMail(m: MailRecord): MailRecord {
    this.stmt(`
      INSERT INTO mail_messages (id, from_project_id, to_project_id, text, at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        from_project_id = excluded.from_project_id,
        to_project_id = excluded.to_project_id,
        text = excluded.text,
        at = excluded.at
    `).run(m.id, m.from, m.to, m.text, m.at)
    return m
  }

  listMail(toProjectId?: string): MailRecord[] {
    const rows = (
      toProjectId === undefined
        ? this.stmt('SELECT * FROM mail_messages ORDER BY rowid').all()
        : this.stmt('SELECT * FROM mail_messages WHERE to_project_id = ? ORDER BY rowid').all(toProjectId)
    ) as SqlRow[]
    return rows.map((row) => ({
      id: String(row.id),
      from: String(row.from_project_id),
      to: String(row.to_project_id),
      text: String(row.text),
      at: Number(row.at),
    }))
  }

  listRecentMail(limit = 100): MailRecord[] {
    return (this.stmt('SELECT * FROM mail_messages ORDER BY rowid DESC LIMIT ?').all(limit) as SqlRow[]).map(
      (row) => ({
        id: String(row.id),
        from: String(row.from_project_id),
        to: String(row.to_project_id),
        text: String(row.text),
        at: Number(row.at),
      }),
    )
  }

  // --- Accounts & Usage ---

  getAccountRegistration<T>(key: string): T | undefined {
    const row = this.stmt("SELECT data_json FROM accounts WHERE id = ? AND kind = 'registration'").get(key) as
      | SqlRow
      | undefined
    return row ? parseJson<T>(row.data_json) : undefined
  }

  putAccountRegistration<T extends { adapter: string; identity: string; name: string; nodes: string[]; updated: number }>(
    key: string,
    reg: T,
  ): T {
    this.stmt(`
      INSERT INTO accounts (id, kind, adapter, identity, name, nodes_json, updated, data_json)
      VALUES (?, 'registration', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        adapter = excluded.adapter,
        identity = excluded.identity,
        name = excluded.name,
        nodes_json = excluded.nodes_json,
        updated = excluded.updated,
        data_json = excluded.data_json
    `).run(
      key,
      reg.adapter,
      reg.identity,
      reg.name,
      JSON.stringify(reg.nodes),
      String(reg.updated),
      JSON.stringify(reg),
    )
    return reg
  }

  removeAccountRegistration(key: string): void {
    this.stmt("DELETE FROM accounts WHERE id = ? AND kind = 'registration'").run(key)
  }

  listAccountRegistrations<T>(): T[] {
    return (
      this.stmt("SELECT data_json FROM accounts WHERE kind = 'registration' ORDER BY rowid").all() as SqlRow[]
    ).map((row) => parseJson<T>(row.data_json))
  }

  putImportedAccount<T extends { id: string; adapter: string; name: string; updated: string }>(acc: T): T {
    this.stmt(`
      INSERT INTO accounts (id, kind, adapter, identity, name, nodes_json, updated, data_json)
      VALUES (?, 'imported', ?, NULL, ?, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        adapter = excluded.adapter,
        name = excluded.name,
        updated = excluded.updated,
        data_json = excluded.data_json
    `).run(acc.id, acc.adapter, acc.name, acc.updated, JSON.stringify(acc))
    return acc
  }

  listImportedAccounts<T>(): T[] {
    return (
      this.stmt("SELECT data_json FROM accounts WHERE kind = 'imported' ORDER BY rowid").all() as SqlRow[]
    ).map((row) => parseJson<T>(row.data_json))
  }

  getAccountUsage<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM account_usage WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapUsage<T>(row) : undefined
  }

  putAccountUsage<T extends { node: string; driver: string; project: string; turns: number; billed: number; input: number; output: number; cached: number; written: number; cost: number; priced: number; duration: number; durations: number; failed: number }>(
    id: string,
    u: T,
  ): T {
    this.stmt(`
      INSERT INTO account_usage (
        id, project_id, node_id, driver_id, turns, billed,
        input_tokens, output_tokens, cached_tokens, written_tokens,
        cost, priced, duration_ms, durations, failed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        node_id = excluded.node_id,
        driver_id = excluded.driver_id,
        turns = excluded.turns,
        billed = excluded.billed,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cached_tokens = excluded.cached_tokens,
        written_tokens = excluded.written_tokens,
        cost = excluded.cost,
        priced = excluded.priced,
        duration_ms = excluded.duration_ms,
        durations = excluded.durations,
        failed = excluded.failed
    `).run(
      id,
      u.project,
      u.node,
      u.driver,
      u.turns,
      u.billed,
      u.input,
      u.output,
      u.cached,
      u.written,
      u.cost,
      u.priced,
      u.duration,
      u.durations,
      u.failed,
    )
    return u
  }

  listAccountUsage<T>(): T[] {
    return (this.stmt('SELECT * FROM account_usage ORDER BY rowid').all() as SqlRow[]).map((row) => mapUsage<T>(row))
  }

  // --- Operations ---

  needOperation<T>(id: string): T {
    const row = this.stmt('SELECT * FROM operations WHERE id = ?').get(id) as SqlRow | undefined
    return mapOperation<T>(this.needRow(row))
  }

  putOperation<T extends { id: string; project: string; origin: { actor: string }; request_id: string; action: unknown; state: string; at: number; decided?: number; result?: unknown }>(
    op: T,
  ): T {
    this.stmt(`
      INSERT INTO operations (
        id, project_id, request_id, actor, origin_json, action_json, state, at, decided, result_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        request_id = excluded.request_id,
        actor = excluded.actor,
        origin_json = excluded.origin_json,
        action_json = excluded.action_json,
        state = excluded.state,
        at = excluded.at,
        decided = excluded.decided,
        result_json = excluded.result_json
    `).run(
      op.id,
      op.project,
      op.request_id,
      op.origin.actor,
      JSON.stringify(op.origin),
      JSON.stringify(op.action),
      op.state,
      op.at,
      op.decided ?? null,
      op.result !== undefined ? JSON.stringify(op.result) : null,
    )
    return op
  }

  listOperations<T>(projectId?: string): T[] {
    const rows = (
      projectId === undefined
        ? this.stmt('SELECT * FROM operations ORDER BY rowid').all()
        : this.stmt('SELECT * FROM operations WHERE project_id = ? ORDER BY rowid').all(projectId)
    ) as SqlRow[]
    return rows.map((row) => mapOperation<T>(row))
  }

  listRecentOperations<T>(limit = 100): T[] {
    const rows = this.stmt(
      "SELECT * FROM operations ORDER BY (state = 'pending') DESC, rowid DESC LIMIT ?",
    ).all(limit) as SqlRow[]
    return rows.map((row) => mapOperation<T>(row))
  }

  countRunningOperations(): number {
    return Number((this.stmt("SELECT COUNT(*) AS n FROM operations WHERE state = 'running'").get() as SqlRow).n)
  }

  // --- Captures & Transfers ---

  needCapture<T>(id: string): T {
    const row = this.stmt('SELECT * FROM captures WHERE id = ?').get(id) as SqlRow | undefined
    const found = this.needRow(row)
    return {
      snapshot: parseJson(found.snapshot_json),
      scope: String(found.scope_stamp),
      owner: String(found.owner),
      expires: Number(found.expires),
    } as T
  }

  putCapture(id: string, topicId: string, snapshotId: string, data: { snapshot: unknown; scope: string; owner: string; expires: number }): void {
    this.stmt(`
      INSERT INTO captures (id, topic_id, snapshot_id, scope_stamp, owner, expires, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        topic_id = excluded.topic_id,
        snapshot_id = excluded.snapshot_id,
        scope_stamp = excluded.scope_stamp,
        owner = excluded.owner,
        expires = excluded.expires,
        snapshot_json = excluded.snapshot_json
    `).run(id, topicId, snapshotId, data.scope, data.owner, data.expires, JSON.stringify(data.snapshot))
  }

  removeCapture(id: string): void {
    this.stmt('DELETE FROM captures WHERE id = ?').run(id)
  }

  putTransfer(row: {
    id: string
    project: string
    topic: string
    snapshotId: string
    node: string
    cwd: string
    state: string
    target?: string
  }): void {
    this.stmt(`
      INSERT INTO transfers (id, project_id, topic_id, snapshot_id, node_id, cwd, state, target_topic_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        topic_id = excluded.topic_id,
        snapshot_id = excluded.snapshot_id,
        node_id = excluded.node_id,
        cwd = excluded.cwd,
        state = excluded.state,
        target_topic_id = excluded.target_topic_id
    `).run(row.id, row.project, row.topic, row.snapshotId, row.node, row.cwd, row.state, row.target ?? null)
  }

  countUnconfirmedTransfers(): number {
    return Number((this.stmt("SELECT COUNT(*) AS n FROM transfers WHERE state = 'unconfirmed'").get() as SqlRow).n)
  }

  // --- Wiki Vaults ---

  putVault<T extends { id: string; name: string; branch: string; remote?: string; projects: string[]; writePrefixes?: string[] }>(
    v: T,
  ): T {
    this.stmt(`
      INSERT INTO wiki_vaults (id, name, branch, remote, projects_json, write_prefixes_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        branch = excluded.branch,
        remote = excluded.remote,
        projects_json = excluded.projects_json,
        write_prefixes_json = excluded.write_prefixes_json
    `).run(
      v.id,
      v.name,
      v.branch,
      v.remote ?? null,
      JSON.stringify(v.projects),
      v.writePrefixes !== undefined ? JSON.stringify(v.writePrefixes) : null,
    )
    return v
  }

  listVaults<T>(): T[] {
    return (this.stmt('SELECT * FROM wiki_vaults ORDER BY rowid').all() as SqlRow[]).map((row) => mapVault<T>(row))
  }

  // --- Skills ---

  getSkillSource<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM skill_sources WHERE id = ?').get(id) as SqlRow | undefined
    return row ? mapSkillSource<T>(row) : undefined
  }

  needSkillSource<T>(id: string): T {
    return this.needRow(this.getSkillSource<T>(id))
  }

  putSkillSource<T extends { id: string; name: string; remote: string; branch: string; subpath: string; commit: string; updated: number; skills: unknown[] }>(
    s: T,
  ): T {
    this.stmt(`
      INSERT INTO skill_sources (id, name, remote, branch, subpath, commit_sha, updated, skills_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        remote = excluded.remote,
        branch = excluded.branch,
        subpath = excluded.subpath,
        commit_sha = excluded.commit_sha,
        updated = excluded.updated,
        skills_json = excluded.skills_json
    `).run(s.id, s.name, s.remote, s.branch, s.subpath, s.commit, s.updated, JSON.stringify(s.skills))
    return s
  }

  listSkillSources<T>(): T[] {
    return (this.stmt('SELECT * FROM skill_sources ORDER BY rowid').all() as SqlRow[]).map((row) =>
      mapSkillSource<T>(row),
    )
  }

  removeSkillSource(id: string): void {
    this.stmt('DELETE FROM skill_sources WHERE id = ?').run(id)
  }

  putSkillGrant<T extends { source: string; slug: string; revision: string; machines: string[] }>(id: string, g: T): T {
    this.stmt(`
      INSERT INTO skill_grants (id, source_id, slug, revision, machines_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source_id = excluded.source_id,
        slug = excluded.slug,
        revision = excluded.revision,
        machines_json = excluded.machines_json
    `).run(id, g.source, g.slug, g.revision, JSON.stringify(g.machines))
    return g
  }

  listSkillGrants<T>(sourceId?: string): T[] {
    const rows = (
      sourceId === undefined
        ? this.stmt('SELECT * FROM skill_grants ORDER BY rowid').all()
        : this.stmt('SELECT * FROM skill_grants WHERE source_id = ? ORDER BY rowid').all(sourceId)
    ) as SqlRow[]
    return rows.map((row) => mapSkillGrant<T>(row))
  }

  removeSkillGrant(id: string): void {
    this.stmt('DELETE FROM skill_grants WHERE id = ?').run(id)
  }

  // --- IM Tables ---

  getImChannel<T>(id: string): T | undefined {
    const row = this.stmt('SELECT data_json FROM im_channels WHERE id = ?').get(id) as SqlRow | undefined
    return row ? parseJson<T>(row.data_json) : undefined
  }

  needImChannel<T>(id: string): T {
    return this.needRow(this.getImChannel<T>(id))
  }

  putImChannel<T>(id: string, data: T): T {
    this.stmt(`
      INSERT INTO im_channels (id, data_json) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json
    `).run(id, JSON.stringify(data))
    return data
  }

  removeImChannel(id: string): void {
    this.stmt('DELETE FROM im_channels WHERE id = ?').run(id)
  }

  getImBinding<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM im_bindings WHERE id = ?').get(id) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined({
      id: String(row.id),
      topic: String(row.topic_id),
      project: String(row.project_id),
      bot: String(row.bot),
      chat: String(row.chat),
      actor: String(row.actor),
      group: Boolean(row.is_group),
      channel: row.channel ?? undefined,
    }) as T
  }

  needImBinding<T>(id: string): T {
    return this.needRow(this.getImBinding<T>(id))
  }

  putImBinding<T extends { id: string; topic: string; project: string; bot: string; chat: string; actor: string; group: boolean; channel?: string }>(
    b: T,
  ): T {
    this.stmt(`
      INSERT INTO im_bindings (id, topic_id, project_id, bot, chat, actor, is_group, channel)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        topic_id = excluded.topic_id,
        project_id = excluded.project_id,
        bot = excluded.bot,
        chat = excluded.chat,
        actor = excluded.actor,
        is_group = excluded.is_group,
        channel = excluded.channel
    `).run(b.id, b.topic, b.project, b.bot, b.chat, b.actor, b.group ? 1 : 0, b.channel ?? null)
    return b
  }

  listImBindings<T>(topicId?: string): T[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT * FROM im_bindings ORDER BY rowid').all()
        : this.stmt('SELECT * FROM im_bindings WHERE topic_id = ? ORDER BY rowid').all(topicId)
    ) as SqlRow[]
    return rows.map(
      (row) =>
        stripUndefined({
          id: String(row.id),
          topic: String(row.topic_id),
          project: String(row.project_id),
          bot: String(row.bot),
          chat: String(row.chat),
          actor: String(row.actor),
          group: Boolean(row.is_group),
          channel: row.channel ?? undefined,
        }) as T,
    )
  }

  removeImBinding(id: string): void {
    this.stmt('DELETE FROM im_bindings WHERE id = ?').run(id)
  }

  getImSource<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM im_sources WHERE id = ?').get(id) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined({
      id: String(row.id),
      project: String(row.project_id),
      topic: String(row.topic_id),
      binding: row.binding_id ?? undefined,
      name: String(row.name),
      kind: String(row.kind),
      mode: String(row.mode),
      file: String(row.file_path),
      repo: row.repo ?? undefined,
      instruction: row.instruction ?? undefined,
      reply: intToBool(row.reply),
    }) as T
  }

  needImSource<T>(id: string): T {
    return this.needRow(this.getImSource<T>(id))
  }

  putImSource<T extends { id: string; project: string; topic: string; binding?: string; name: string; kind: string; mode: string; file: string; repo?: string; instruction?: string; reply?: boolean }>(
    src: T,
  ): T {
    this.stmt(`
      INSERT INTO im_sources (
        id, project_id, topic_id, binding_id, name, kind, mode, file_path, repo, instruction, reply
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        topic_id = excluded.topic_id,
        binding_id = excluded.binding_id,
        name = excluded.name,
        kind = excluded.kind,
        mode = excluded.mode,
        file_path = excluded.file_path,
        repo = excluded.repo,
        instruction = excluded.instruction,
        reply = excluded.reply
    `).run(
      src.id,
      src.project,
      src.topic,
      src.binding ?? null,
      src.name,
      src.kind,
      src.mode,
      src.file,
      src.repo ?? null,
      src.instruction ?? null,
      boolToInt(src.reply),
    )
    return src
  }

  listImSources<T>(): T[] {
    return (this.stmt('SELECT * FROM im_sources ORDER BY rowid').all() as SqlRow[]).map(
      (row) =>
        stripUndefined({
          id: String(row.id),
          project: String(row.project_id),
          topic: String(row.topic_id),
          binding: row.binding_id ?? undefined,
          name: String(row.name),
          kind: String(row.kind),
          mode: String(row.mode),
          file: String(row.file_path),
          repo: row.repo ?? undefined,
          instruction: row.instruction ?? undefined,
          reply: intToBool(row.reply),
        }) as T,
    )
  }

  removeImSource(id: string): void {
    this.stmt('DELETE FROM im_sources WHERE id = ?').run(id)
  }

  getImFire<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM im_fires WHERE id = ?').get(id) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined({
      id: String(row.id),
      source: String(row.source_id),
      project: String(row.project_id),
      topic: String(row.topic_id),
      code: row.code ?? undefined,
      event: String(row.event_id),
      digest: String(row.digest),
      at: Number(row.at),
      run: row.run_id ?? undefined,
    }) as T
  }

  needImFire<T>(id: string): T {
    return this.needRow(this.getImFire<T>(id))
  }

  putImFire<T extends { id: string; source: string; project: string; topic: string; code?: string; event: string; digest: string; at: number; run?: string }>(
    f: T,
  ): T {
    this.stmt(`
      INSERT INTO im_fires (id, source_id, project_id, topic_id, code, event_id, digest, at, run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source_id = excluded.source_id,
        project_id = excluded.project_id,
        topic_id = excluded.topic_id,
        code = excluded.code,
        event_id = excluded.event_id,
        digest = excluded.digest,
        at = excluded.at,
        run_id = excluded.run_id
    `).run(f.id, f.source, f.project, f.topic, f.code ?? null, f.event, f.digest, f.at, f.run ?? null)
    return f
  }

  listRecentImFires<T>(limit = 30): T[] {
    return (this.stmt('SELECT * FROM im_fires ORDER BY rowid DESC LIMIT ?').all(limit) as SqlRow[]).map(
      (row) =>
        stripUndefined({
          id: String(row.id),
          source: String(row.source_id),
          project: String(row.project_id),
          topic: String(row.topic_id),
          code: row.code ?? undefined,
          event: String(row.event_id),
          digest: String(row.digest),
          at: Number(row.at),
          run: row.run_id ?? undefined,
        }) as T,
    )
  }

  putImOutbox<T extends { id: string; state: string; binding: string; at: number; text: string; reply?: string; code?: string; menu?: string }>(
    job: T,
  ): T {
    this.stmt(`
      INSERT INTO im_outbox (id, state, binding_id, at, text, reply_id, code, menu_owner)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        state = excluded.state,
        binding_id = excluded.binding_id,
        at = excluded.at,
        text = excluded.text,
        reply_id = excluded.reply_id,
        code = excluded.code,
        menu_owner = excluded.menu_owner
    `).run(
      job.id,
      job.state,
      job.binding,
      job.at,
      job.text,
      job.reply ?? null,
      job.code ?? null,
      job.menu ?? null,
    )
    return job
  }

  listImOutbox<T>(state?: string): T[] {
    const rows = (
      state === undefined
        ? this.stmt('SELECT * FROM im_outbox ORDER BY rowid').all()
        : this.stmt('SELECT * FROM im_outbox WHERE state = ? ORDER BY rowid').all(state)
    ) as SqlRow[]
    return rows.map(
      (row) =>
        stripUndefined({
          id: String(row.id),
          state: String(row.state),
          binding: String(row.binding_id),
          at: Number(row.at),
          text: String(row.text),
          reply: row.reply_id ?? undefined,
          code: row.code ?? undefined,
          menu: row.menu_owner ?? undefined,
        }) as T,
    )
  }

  findImOutboxStateByCode(code: string): string | undefined {
    const row = this.stmt('SELECT state FROM im_outbox WHERE code = ?').get(code) as SqlRow | undefined
    return row ? String(row.state) : undefined
  }

  getImNotice<T>(code: string): T | undefined {
    const row = this.stmt('SELECT * FROM im_notices WHERE code = ?').get(code) as SqlRow | undefined
    if (!row) return undefined
    return {
      code: String(row.code),
      topic: String(row.topic_id),
      project: String(row.project_id),
      binding: String(row.binding_id),
      id: String(row.alert_id),
      at: Number(row.at),
      text: String(row.text),
    } as T
  }

  needImNotice<T>(code: string): T {
    return this.needRow(this.getImNotice<T>(code))
  }

  putImNotice<T extends { code: string; topic: string; project: string; binding: string; id: string; at: number; text: string }>(
    n: T,
  ): T {
    this.stmt(`
      INSERT INTO im_notices (code, topic_id, project_id, binding_id, alert_id, at, text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET
        topic_id = excluded.topic_id,
        project_id = excluded.project_id,
        binding_id = excluded.binding_id,
        alert_id = excluded.alert_id,
        at = excluded.at,
        text = excluded.text
    `).run(n.code, n.topic, n.project, n.binding, n.id, n.at, n.text)
    return n
  }

  getImAlertCode(alertId: string): string | undefined {
    const row = this.stmt('SELECT notice_code FROM im_ids WHERE alert_id = ?').get(alertId) as SqlRow | undefined
    return row ? String(row.notice_code) : undefined
  }

  putImAlertCode(alertId: string, noticeCode: string): void {
    this.stmt(`
      INSERT INTO im_ids (alert_id, notice_code) VALUES (?, ?)
      ON CONFLICT(alert_id) DO UPDATE SET notice_code = excluded.notice_code
    `).run(alertId, noticeCode)
  }

  getImReply<T>(id: string): T | undefined {
    const row = this.stmt('SELECT * FROM im_replies WHERE id = ?').get(id) as SqlRow | undefined
    if (!row) return undefined
    return stripUndefined({
      id: String(row.id),
      topic: String(row.topic_id),
      binding: String(row.binding_id),
      req: String(row.req_id),
      channel: String(row.channel),
      actor: String(row.actor),
      external: String(row.external_id),
      at: Number(row.at),
      alert: row.alert_id ?? undefined,
      answer: row.answer ?? undefined,
      complete: intToBool(row.complete),
    }) as T
  }

  putImReply<T extends { id: string; topic: string; binding: string; req: string; channel: string; actor: string; external: string; at: number; alert?: string; answer?: string; complete?: boolean }>(
    r: T,
  ): T {
    this.stmt(`
      INSERT INTO im_replies (
        id, topic_id, binding_id, req_id, channel, actor, external_id, at, alert_id, answer, complete
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        topic_id = excluded.topic_id,
        binding_id = excluded.binding_id,
        req_id = excluded.req_id,
        channel = excluded.channel,
        actor = excluded.actor,
        external_id = excluded.external_id,
        at = excluded.at,
        alert_id = excluded.alert_id,
        answer = excluded.answer,
        complete = excluded.complete
    `).run(
      r.id,
      r.topic,
      r.binding,
      r.req,
      r.channel,
      r.actor,
      r.external,
      r.at,
      r.alert ?? null,
      r.answer ?? null,
      boolToInt(r.complete),
    )
    return r
  }

  listImReplies<T>(topicId?: string): T[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT * FROM im_replies ORDER BY rowid').all()
        : this.stmt('SELECT * FROM im_replies WHERE topic_id = ? ORDER BY rowid').all(topicId)
    ) as SqlRow[]
    return rows.map(
      (row) =>
        stripUndefined({
          id: String(row.id),
          topic: String(row.topic_id),
          binding: String(row.binding_id),
          req: String(row.req_id),
          channel: String(row.channel),
          actor: String(row.actor),
          external: String(row.external_id),
          at: Number(row.at),
          alert: row.alert_id ?? undefined,
          answer: row.answer ?? undefined,
          complete: intToBool(row.complete),
        }) as T,
    )
  }

  getImQuote(key: string): string | undefined {
    const row = this.stmt('SELECT notice_code FROM im_quotes WHERE key = ?').get(key) as SqlRow | undefined
    return row ? String(row.notice_code) : undefined
  }

  putImQuote(key: string, noticeCode: string): void {
    this.stmt(`
      INSERT INTO im_quotes (key, notice_code) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET notice_code = excluded.notice_code
    `).run(key, noticeCode)
  }

  hasImSeen(id: string): boolean {
    return this.stmt('SELECT 1 FROM im_seen WHERE id = ?').get(id) !== undefined
  }

  putImSeen(id: string, at = Date.now()): void {
    this.stmt(`
      INSERT INTO im_seen (id, seen_at) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET seen_at = excluded.seen_at
    `).run(id, at)
  }

  getImDesk<T>(owner: string): T | undefined {
    const row = this.stmt('SELECT data_json FROM im_desks WHERE owner = ?').get(owner) as SqlRow | undefined
    return row ? parseJson<T>(row.data_json) : undefined
  }

  putImDesk<T>(owner: string, desk: T): T {
    this.stmt(`
      INSERT INTO im_desks (owner, data_json) VALUES (?, ?)
      ON CONFLICT(owner) DO UPDATE SET data_json = excluded.data_json
    `).run(owner, JSON.stringify(desk))
    return desk
  }

  // --- Small Scalar Metadata & Watermarks ---

  getMeta<T>(namespace: string, key: string): T | undefined {
    const row = this.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND key = ?').get(
      namespace,
      key,
    ) as SqlRow | undefined
    return row ? parseJson<T>(row.value_json) : undefined
  }

  putMeta<T>(namespace: string, key: string, value: T, scope = ''): T {
    this.stmt(`
      INSERT INTO meta_kv (namespace, key, scope, value_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace, key) DO UPDATE SET scope = excluded.scope, value_json = excluded.value_json
    `).run(namespace, key, scope, JSON.stringify(value))
    return value
  }

  removeMeta(namespace: string, key: string): void {
    this.stmt('DELETE FROM meta_kv WHERE namespace = ? AND key = ?').run(namespace, key)
  }
}

export class NodeStore extends SqliteBase {
  constructor(file: string) {
    super(file, initNodeSchema)
  }

  putOutEvent(packet: Packet): void {
    this.stmt(`
      INSERT INTO out_events (id, topic_id, event_json) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET topic_id = excluded.topic_id, event_json = excluded.event_json
    `).run(packet.id, packet.topic, JSON.stringify(packet))
  }

  listOutEvents(): Packet[] {
    return (this.stmt('SELECT event_json FROM out_events ORDER BY rowid').all() as SqlRow[]).map((row) =>
      parseJson<Packet>(row.event_json),
    )
  }

  removeOutEvent(id: string): void {
    this.stmt('DELETE FROM out_events WHERE id = ?').run(id)
  }

  hasSeenJob(id: string): boolean {
    return this.stmt('SELECT 1 FROM seen_jobs WHERE id = ?').get(id) !== undefined
  }

  putSeenJob(id: string, seenAt = Date.now()): void {
    this.stmt(`
      INSERT INTO seen_jobs (id, seen_at) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET seen_at = excluded.seen_at
    `).run(id, seenAt)
  }

  removeSeenJob(id: string): void {
    this.stmt('DELETE FROM seen_jobs WHERE id = ?').run(id)
  }

  getActiveWork(id: string): NodeWorkRecord | undefined {
    const row = this.stmt('SELECT job_json FROM active_work WHERE id = ?').get(id) as SqlRow | undefined
    return row ? parseJson<NodeWorkRecord>(row.job_json) : undefined
  }

  putActiveWork(work: NodeWorkRecord): void {
    this.stmt(`
      INSERT INTO active_work (id, topic_id, phase, job_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        topic_id = excluded.topic_id,
        phase = excluded.phase,
        job_json = excluded.job_json
    `).run(work.id, work.topic.id, work.phase, JSON.stringify(work))
  }

  listActiveWork(topicId?: string): NodeWorkRecord[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT job_json FROM active_work ORDER BY rowid').all()
        : this.stmt('SELECT job_json FROM active_work WHERE topic_id = ? ORDER BY rowid').all(topicId)
    ) as SqlRow[]
    return rows.map((row) => parseJson<NodeWorkRecord>(row.job_json))
  }

  removeActiveWork(id: string): void {
    this.stmt('DELETE FROM active_work WHERE id = ?').run(id)
  }

  putPreparedFolder(path: string, parentPath: string): void {
    this.stmt(`
      INSERT INTO prepared_folders (path, parent_path) VALUES (?, ?)
      ON CONFLICT(path) DO UPDATE SET parent_path = excluded.parent_path
    `).run(path, parentPath)
  }

  listPreparedFolders(): Array<{ parent: string; path: string }> {
    return (this.stmt('SELECT path, parent_path FROM prepared_folders ORDER BY rowid').all() as SqlRow[]).map(
      (row) => ({ parent: String(row.parent_path), path: String(row.path) }),
    )
  }

  getTopicThread(topicId: string): string | undefined {
    const row = this.stmt('SELECT thread_id FROM topic_threads WHERE topic_id = ?').get(topicId) as SqlRow | undefined
    return row ? String(row.thread_id) : undefined
  }

  putTopicThread(topicId: string, threadId: string): void {
    this.stmt(`
      INSERT INTO topic_threads (topic_id, thread_id) VALUES (?, ?)
      ON CONFLICT(topic_id) DO UPDATE SET thread_id = excluded.thread_id
    `).run(topicId, threadId)
  }
}

export class OpsStore extends SqliteBase {
  constructor(file: string) {
    super(file, initOpsSchema)
  }

  getReceipt<T>(id: string): OpsReceiptRecord<T> | undefined {
    const row = this.stmt('SELECT * FROM op_receipts WHERE id = ?').get(id) as SqlRow | undefined
    if (!row) return undefined
    return {
      id: String(row.id),
      digest: String(row.digest),
      result: parseJson<T>(row.result_json),
      at: Number(row.at),
    }
  }

  putReceipt<T extends { state: string }>(receipt: OpsReceiptRecord<T>): OpsReceiptRecord<T> {
    this.stmt(`
      INSERT INTO op_receipts (id, digest, state, result_json, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        digest = excluded.digest,
        state = excluded.state,
        result_json = excluded.result_json,
        at = excluded.at
    `).run(receipt.id, receipt.digest, receipt.result.state, JSON.stringify(receipt.result), receipt.at)
    return receipt
  }
}

export function openNodeStore(file: string): NodeStore {
  return new NodeStore(file)
}

export function openOpsStore(file: string): OpsStore {
  return new OpsStore(file)
}
