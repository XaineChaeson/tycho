import type { ServerResponse } from 'node:http'
import type { Change, Hub } from './hub.ts'

const MAX_BUFFER_BYTES = 2 ** 22

export class SseBroker {
  readonly clients = new Map<ServerResponse, string>()

  stream(res: ServerResponse, sessionHash: string, afterSeq: number, hub: Hub): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'X-Accel-Buffering': 'no',
    })
    res.write(': connected\n\n')

    const write = (item: Change): void => {
      const eventId = item.type === 'entry' ? item.entry.seq : item.seq
      if (res.writableLength > MAX_BUFFER_BYTES) {
        res.destroy()
        return
      }
      res.write(`id: ${eventId}\ndata: ${JSON.stringify(item)}\n\n`)
    }

    this.clients.set(res, sessionHash)
    res.on('close', () => {
      hub.listeners.delete(write)
      this.clients.delete(res)
    })

    for (const item of hub.read(afterSeq)) {
      write(item)
    }
    hub.listeners.add(write)
  }

  disconnectSession(sessionHash: string): void {
    for (const [res, ownerHash] of this.clients) {
      if (ownerHash === sessionHash) {
        res.end()
      }
    }
  }

  heartbeat(isSignedIn: (sessionHash: string) => boolean): void {
    for (const [res, sessionHash] of this.clients) {
      if (isSignedIn(sessionHash)) {
        res.write(': ping\n\n')
      } else {
        res.end()
      }
    }
  }

  closeAll(): void {
    for (const res of this.clients.keys()) {
      res.end()
    }
  }
}
