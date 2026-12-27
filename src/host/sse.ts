import type { ServerResponse } from 'node:http'
import type { NativeEvent } from '../contracts/native.ts'
import type { Change, Hub } from './hub.ts'

const MAX_BUFFER_BYTES = 2 ** 22
export const MAX_INITIAL_SSE_EVENTS = 500
export const MAX_REPLAY_SSE_EVENTS = 2000

type RawEventRow = {
  seq: number
  topic_id: string | null
  time: number
  data_json: string | null
}

function mapRawChange(row: RawEventRow): Change {
  if (row.data_json && row.topic_id) {
    const event = JSON.parse(row.data_json) as NativeEvent
    return {
      type: 'entry',
      entry: {
        ...event,
        seq: Number(row.seq),
        time: Number(row.time),
        topic: String(row.topic_id),
      },
    }
  }
  return { type: 'state', seq: Number(row.seq) }
}

function readBoundedReplay(hub: Hub, afterSeq: number): Change[] {
  const { store } = hub
  if (afterSeq <= 0) {
    const rows = store
      .stmt('SELECT seq, topic_id, time, data_json FROM events ORDER BY seq DESC LIMIT ?')
      .all(MAX_INITIAL_SSE_EVENTS + 1) as RawEventRow[]
    const truncated = rows.length > MAX_INITIAL_SSE_EVENTS
    const bounded = (truncated ? rows.slice(0, MAX_INITIAL_SSE_EVENTS) : rows).reverse()
    const items = bounded.map(mapRawChange)
    if (truncated) {
      const latestSeq = bounded.at(-1)?.seq ?? hub.seq
      return [{ type: 'state', seq: Number(latestSeq) }, ...items]
    }
    return items
  }

  const rows = store
    .stmt('SELECT seq, topic_id, time, data_json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?')
    .all(afterSeq, MAX_REPLAY_SSE_EVENTS + 1) as RawEventRow[]
  if (rows.length > MAX_REPLAY_SSE_EVENTS) {
    // Too many missed events for inline replay: instruct client to refresh state/entries cleanly.
    return [{ type: 'state', seq: hub.seq }]
  }
  return rows.map(mapRawChange)
}

export class SseBroker {
  readonly clients = new Map<ServerResponse, string>()
  private readonly cleanups = new Map<ServerResponse, () => void>()

  stream(res: ServerResponse, sessionHash: string, afterSeq: number, hub: Hub): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'X-Accel-Buffering': 'no',
    })
    res.write(': connected\n\n')

    const write = (item: Change): void => {
      if (res.writableEnded || res.destroyed) return
      const eventId = item.type === 'entry' ? item.entry.seq : item.seq
      if (res.writableLength > MAX_BUFFER_BYTES) {
        res.destroy()
        return
      }
      res.write(`id: ${eventId}\ndata: ${JSON.stringify(item)}\n\n`)
    }

    const cleanup = () => {
      hub.listeners.delete(write)
      this.clients.delete(res)
      this.cleanups.delete(res)
    }

    this.clients.set(res, sessionHash)
    this.cleanups.set(res, cleanup)
    res.on('close', cleanup)

    for (const item of readBoundedReplay(hub, afterSeq)) {
      write(item)
    }
    if (!res.writableEnded && !res.destroyed) {
      hub.listeners.add(write)
    }
  }

  disconnectSession(sessionHash: string): void {
    for (const [res, ownerHash] of [...this.clients]) {
      if (ownerHash === sessionHash) {
        this.cleanups.get(res)?.()
        res.end()
      }
    }
  }

  heartbeat(isSignedIn: (sessionHash: string) => boolean): void {
    for (const [res, sessionHash] of [...this.clients]) {
      if (isSignedIn(sessionHash)) {
        res.write(': ping\n\n')
      } else {
        this.cleanups.get(res)?.()
        res.end()
      }
    }
  }

  closeAll(): void {
    for (const res of [...this.clients.keys()]) {
      this.cleanups.get(res)?.()
      res.end()
    }
  }
}
