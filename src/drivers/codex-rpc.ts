import type { NativeConfig } from '../contracts/native.ts'
import { buildCodexManagedLaunch } from './codex-adapter.ts'
import { pipe, scrubSecrets, type Row } from './stdio.ts'

export class Rejected extends Error {
  code: number
  data?: unknown

  constructor(e: Row) {
    super(e.message || 'Codex 拒绝了请求')
    this.code = typeof e.code === 'number' ? e.code : -32000
    this.data = e.data
  }
}

export function isActiveWriterError(err: unknown, threadId?: string): boolean {
  if (!(err instanceof Rejected)) return false
  const data = err.data as Record<string, unknown> | undefined
  if (data && typeof data === 'object') {
    for (const field of [data.code, data.reason, data.kind, data.error]) {
      if (typeof field === 'string' && /active[_-]?writer/i.test(field)) return true
    }
  }
  if (![-32600, -32000].includes(err.code)) return false
  if (!/already has an active writer|active writer/i.test(err.message)) return false
  if (threadId && /thread\s+([^\s]+)\s+already/i.test(err.message)) {
    const match = /thread\s+([^\s]+)\s+already/i.exec(err.message)
    if (match && match[1] !== threadId) return false
  }
  return true
}

// Losing a pipe is not a refusal. Recover with the original client message id.
export async function connect(
  cfg: NativeConfig,
  receive: (method: string, params: Row, id?: number | string) => void,
  onExit: (reason: Error) => void,
) {
  const pending = new Map<number, (packet: Row) => void>()
  let next = 1
  let closing = false
  const launch = buildCodexManagedLaunch(cfg)

  const io = pipe(
    { ...cfg, env: launch.env, redactSecrets: launch.redactSecrets },
    ['app-server', ...launch.args],
    (packet) => {
      if (packet.method) receive(packet.method, packet.params ?? {}, packet.id)
      else pending.get(packet.id)?.(packet)
    },
  )

  void io.done.then((reason) => {
    for (const finish of pending.values()) finish({ reason })
    if (!closing && !cfg.signal.aborted) onExit(reason)
  })

  function call(method: string, params: Row = {}, timeoutMs = 30_000): Promise<Row> {
    return new Promise<Row>((resolve, reject) => {
      const id = next++
      const timer = setTimeout(() => finish({ reason: new Error(`Codex ${method} 尚无回执`) }), timeoutMs)
      function finish({ reason, error, result }: Row) {
        pending.delete(id)
        clearTimeout(timer)
        if (reason || error) {
          if (reason) reject(reason)
          else reject(new Rejected({ ...error, message: scrubSecrets(String(error.message || ''), launch.redactSecrets) }))
        } else {
          resolve(result ?? {})
        }
      }
      pending.set(id, finish)
      try {
        io.write({ method, id, params })
      } catch (reason) {
        finish({ reason })
      }
    })
  }

  function close(): Promise<void> {
    closing = true
    return io.close()
  }

  try {
    await call('initialize', { clientInfo: { name: 'tycho', version: '3' }, capabilities: { experimentalApi: true } })
    io.write({ method: 'initialized' })
    return { call, write: io.write, close }
  } catch (err) {
    await close()
    throw err
  }
}

export type Client = Awaited<ReturnType<typeof connect>>
