import type { Entry } from '../contracts/api.ts'
import type { NativeEvent } from '../contracts/native.ts'
import type { Store } from '../store/store.ts'

type EventRow = {
  seq: number
  topic_id: string
  time: number
  data_json: string
}

export type TurnAlignedEntriesResult = {
  entries: Entry[]
  hasMore: boolean
  oldestSeq: number | null
}

const DEFAULT_TURNS = 25
const MAX_TURNS = 200
const DEFAULT_MAX_ROWS = 2000
const DEFAULT_MAX_EXTEND = 300

function mapRow(row: EventRow): Entry {
  return {
    ...(JSON.parse(row.data_json) as NativeEvent),
    seq: Number(row.seq),
    time: Number(row.time),
    topic: String(row.topic_id),
  }
}

export function readPagedEntries(
  store: Store,
  topicId: string,
  after: number,
  before?: number,
  limit?: number,
): Entry[] {
  const safeAfter = Number.isSafeInteger(after) && after > 0 ? after : 0
  const conditions = ['topic_id = ?', 'data_json IS NOT NULL', 'seq > ?']
  const params: Array<string | number> = [topicId, safeAfter]
  if (before !== undefined) {
    conditions.push('seq < ?')
    params.push(before)
  }
  // Forward catch-up when `after` is supplied so reconnects over >2,000 events never skip middle events.
  const forward = safeAfter > 0
  const sql = `SELECT seq, topic_id, time, data_json FROM events WHERE ${conditions.join(' AND ')} ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`
  params.push(limit ?? 200)
  const rows = store.stmt(sql).all(...params) as EventRow[]
  const ordered = forward ? rows : rows.reverse()
  return ordered.map(mapRow)
}

function isDifferentPriorTurn(
  entry: Entry,
  activeTurnId: string | undefined,
  activeEventId: string | undefined,
): boolean {
  if (entry.type === 'end') return true
  if (entry.type === 'answer' || entry.type === 'error' || entry.type === 'request') {
    if (entry.turn && activeTurnId && entry.turn !== activeTurnId) return true
    if (entry.id && activeEventId && entry.id !== activeEventId) return true
  }
  return false
}

export function readTurnAlignedEntries(
  store: Store,
  topicId: string,
  opts: { before?: number; turns?: number; maxRows?: number; maxExtend?: number } = {},
): TurnAlignedEntriesResult {
  const targetTurns = Math.max(1, Math.min(opts.turns ?? DEFAULT_TURNS, MAX_TURNS))
  const maxRows = Math.max(1, Math.min(opts.maxRows ?? DEFAULT_MAX_ROWS, 5000))
  const maxExtend = Math.max(0, Math.min(opts.maxExtend ?? DEFAULT_MAX_EXTEND, 1000))

  const conditions = ['topic_id = ?', 'data_json IS NOT NULL']
  const params: Array<string | number> = [topicId]
  if (opts.before !== undefined) {
    conditions.push('seq < ?')
    params.push(opts.before)
  }
  const fetchLimit = maxRows + maxExtend
  const rows = store
    .stmt(
      `SELECT seq, topic_id, time, data_json FROM events WHERE ${conditions.join(' AND ')} ORDER BY seq DESC LIMIT ?`,
    )
    .all(...params, fetchLimit) as EventRow[]

  if (rows.length === 0) {
    return { entries: [], hasMore: false, oldestSeq: null }
  }

  const collected: Entry[] = []
  let turnCount = 0
  let inTurn = false
  let sawStart = false
  let activeTurnId: string | undefined
  let activeEventId: string | undefined

  let i = 0
  // Phase 1: walk backward until `targetTurns` complete visible turns are collected or `maxRows` reached.
  for (; i < rows.length && i < maxRows; i++) {
    const entry = mapRow(rows[i]!)
    const t = entry.type

    // If we already hit targetTurns while sitting at a completed turn boundary, stop before entering an older turn.
    if (turnCount >= targetTurns && !inTurn) break

    // If we already saw `start` of the oldest target turn and encounter a different older turn, stop before including it.
    if (turnCount >= targetTurns && inTurn && sawStart && isDifferentPriorTurn(entry, activeTurnId, activeEventId)) {
      inTurn = false
      break
    }

    collected.push(entry)

    if (t === 'end') {
      turnCount++
      inTurn = true
      sawStart = false
      activeTurnId = entry.turn
      activeEventId = entry.id
    } else if (t === 'answer' || t === 'request' || t === 'error') {
      const sameTurn =
        inTurn &&
        ((entry.turn !== undefined && entry.turn === activeTurnId) ||
          (entry.id !== undefined && entry.id === activeEventId) ||
          (!entry.turn && !entry.id && !activeTurnId && !activeEventId))
      if (sameTurn) {
        activeTurnId ??= entry.turn
        activeEventId ??= entry.id
      } else {
        turnCount++
        inTurn = true
        sawStart = false
        activeTurnId = entry.turn
        activeEventId = entry.id
      }
    } else if (t === 'start') {
      if (inTurn) {
        sawStart = true
        activeTurnId ??= entry.turn
        activeEventId ??= entry.id
      } else {
        turnCount++
        inTurn = true
        sawStart = true
        activeTurnId = entry.turn
        activeEventId = entry.id
      }
    } else if (t === 'user') {
      if (inTurn && (!activeEventId || !entry.id || entry.id === activeEventId)) {
        inTurn = false
        sawStart = false
        activeTurnId = undefined
        activeEventId = undefined
      } else {
        turnCount++
        inTurn = false
        sawStart = false
        activeTurnId = undefined
        activeEventId = undefined
      }
    }

    if (turnCount >= targetTurns && !inTurn) {
      i++
      break
    }
  }

  // Phase 2: if still inside an open turn (e.g. hit `maxRows` mid-turn or waiting for `user`/`start`),
  // extend backward up to `maxExtend` extra rows so a turn is never split across pages.
  let extended = 0
  while (inTurn && i < rows.length && extended < maxExtend) {
    const entry = mapRow(rows[i]!)
    if (isDifferentPriorTurn(entry, activeTurnId, activeEventId)) {
      break
    }
    if (entry.type === 'user') {
      if (!activeEventId || !entry.id || entry.id === activeEventId) {
        collected.push(entry)
        i++
        extended++
      }
      inTurn = false
      break
    }
    collected.push(entry)
    i++
    extended++
    if (entry.type === 'start') {
      sawStart = true
      activeTurnId ??= entry.turn
      activeEventId ??= entry.id
    }
  }

  const entries = collected.reverse()
  const oldestSeq = entries.length > 0 ? entries[0]!.seq : null
  const hasMore =
    oldestSeq !== null &&
    Boolean(
      store
        .stmt('SELECT 1 FROM events WHERE topic_id = ? AND data_json IS NOT NULL AND seq < ? LIMIT 1')
        .get(topicId, oldestSeq),
    )

  return { entries, hasMore, oldestSeq }
}
