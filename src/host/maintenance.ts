import { ensure } from '../contracts/errors.ts'
import type { Hub } from './hub.ts'
import type { Route } from './server.ts'

export function busy(hub: Hub) {
  const { store } = hub
  return {
    operations: store.countRunningOperations(),
    outbox: store.countOutbox(),
    active: store.countInflight(),
    transfers: store.countUnconfirmedTransfers(),
    queries: hub.probe.size,
    writers: hub.activeWrites,
  }
}

export function drain(hub: Hub) {
  return hub.store.write(() => {
    const counts = busy(hub)
    ensure(
      Object.values(counts).every((value) => value === 0),
      '仍有 Tycho 发起的工作未完成，请稍后重试',
      409,
      'MAINTENANCE_BUSY',
    )
    hub.paused = true
    return { paused: true, ...counts }
  })
}

export const route: Route = ({ url, method, body, hub }) => {
  if (url.pathname !== '/api/maintenance') return
  if (method === 'GET') return { paused: hub.paused, ...busy(hub) }
  if (body.action === 'drain') return drain(hub)
  ensure(body.action === 'resume', '操作不支持')
  hub.paused = false
  return { paused: false }
}
