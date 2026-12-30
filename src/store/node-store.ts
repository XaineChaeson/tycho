import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Packet } from '../contracts/protocol.ts'
import {
  parseJson,
  placeholders,
  type NodeWorkRecord,
  type OpsReceiptRecord,
  type SqlRow,
} from './mappers.ts'
import { initNodeSchema, initOpsSchema } from './schema.ts'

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
    if (!cached) {
      cached = this.db.prepare(sql)
      this.#stmts.set(sql, cached)
    }
    return cached
  }

  protected upsert(table: string, cols: readonly string[], values: any[], conflict = 'id'): void {
    const keys = new Set(conflict.split(',').map((c) => c.trim()))
    const updates = cols
      .filter((c) => !keys.has(c))
      .map((c) => `${c} = excluded.${c}`)
      .join(', ')
    const sql =
      `INSERT INTO ${table} (${cols.join(', ')}) ` +
      `VALUES (${placeholders(cols.length)}) ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`
    this.stmt(sql).run(...values)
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
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT sp_${depth}`)
    this.#depth++
    let result: T
    try {
      result = fn()
      if (result instanceof Promise) throw new Error('Asynchronous transaction')
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT sp_${depth}`)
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

export class NodeStore extends SqliteBase {
  constructor(file: string) {
    super(file, initNodeSchema)
  }

  putOutEvent(packet: Packet): void {
    this.upsert('out_events', ['id', 'topic_id', 'event_json'], [packet.id, packet.topic, JSON.stringify(packet)])
  }

  listOutEvents(): Packet[] {
    const rows = this.stmt('SELECT event_json FROM out_events ORDER BY rowid').all() as SqlRow[]
    return rows.map((r) => parseJson<Packet>(r.event_json))
  }

  removeOutEvent(id: string): void {
    this.stmt('DELETE FROM out_events WHERE id = ?').run(id)
  }

  hasSeenJob(id: string): boolean {
    return this.stmt('SELECT 1 FROM seen_jobs WHERE id = ?').get(id) !== undefined
  }

  putSeenJob(id: string, seenAt = Date.now()): void {
    this.upsert('seen_jobs', ['id', 'seen_at'], [id, seenAt])
  }

  removeSeenJob(id: string): void {
    this.stmt('DELETE FROM seen_jobs WHERE id = ?').run(id)
  }

  getActiveWork(id: string): NodeWorkRecord | undefined {
    const r = this.stmt('SELECT job_json FROM active_work WHERE id = ?').get(id) as SqlRow | undefined
    return r ? parseJson<NodeWorkRecord>(r.job_json) : undefined
  }

  putActiveWork(work: NodeWorkRecord): void {
    this.upsert(
      'active_work',
      ['id', 'topic_id', 'phase', 'job_json'],
      [work.id, work.topic.id, work.phase, JSON.stringify(work)],
    )
  }

  listActiveWork(topicId?: string): NodeWorkRecord[] {
    const rows = (
      topicId === undefined
        ? this.stmt('SELECT job_json FROM active_work ORDER BY rowid').all()
        : this.stmt('SELECT job_json FROM active_work WHERE topic_id = ? ORDER BY rowid').all(topicId)
    ) as SqlRow[]
    return rows.map((r) => parseJson<NodeWorkRecord>(r.job_json))
  }

  removeActiveWork(id: string): void {
    this.stmt('DELETE FROM active_work WHERE id = ?').run(id)
  }

  putPreparedFolder(path: string, parentPath: string): void {
    this.upsert('prepared_folders', ['path', 'parent_path'], [path, parentPath], 'path')
  }

  listPreparedFolders(): Array<{ parent: string; path: string }> {
    const rows = this.stmt('SELECT path, parent_path FROM prepared_folders ORDER BY rowid').all() as SqlRow[]
    return rows.map((r) => ({ parent: String(r.parent_path), path: String(r.path) }))
  }

  getTopicThread(topicId: string): string | undefined {
    const r = this.stmt('SELECT thread_id FROM topic_threads WHERE topic_id = ?').get(topicId) as SqlRow | undefined
    return r ? String(r.thread_id) : undefined
  }

  putTopicThread(topicId: string, threadId: string): void {
    this.upsert('topic_threads', ['topic_id', 'thread_id'], [topicId, threadId], 'topic_id')
  }
}

export class OpsStore extends SqliteBase {
  constructor(file: string) {
    super(file, initOpsSchema)
  }

  getReceipt<T>(id: string): OpsReceiptRecord<T> | undefined {
    const r = this.stmt('SELECT * FROM op_receipts WHERE id = ?').get(id) as SqlRow | undefined
    return r
      ? { id: String(r.id), digest: String(r.digest), result: parseJson<T>(r.result_json), at: Number(r.at) }
      : undefined
  }

  putReceipt<T extends { state: string }>(receipt: OpsReceiptRecord<T>): OpsReceiptRecord<T> {
    this.upsert(
      'op_receipts',
      ['id', 'digest', 'state', 'result_json', 'at'],
      [receipt.id, receipt.digest, receipt.result.state, JSON.stringify(receipt.result), receipt.at],
    )
    return receipt
  }
}

export const openNodeStore = (file: string): NodeStore => new NodeStore(file)
export const openOpsStore = (file: string): OpsStore => new OpsStore(file)
