import { ensure } from '../contracts/errors.ts'
import type { Change, Hub, MaintenanceState } from './hub.ts'
import type { Route } from './server.ts'

export type BusyCounts = {
  operations: number
  outbox: number
  active: number
  transfers: number
  imOutbox: number
  queries: number
  writers: number
}

export type MaintenanceStatus = BusyCounts & {
  state: MaintenanceState
  paused: boolean
}

const drainWatchers = new WeakMap<Hub, () => void>()

export function busy(hub: Hub): BusyCounts {
  const { store } = hub
  const imRow = store
    .stmt("SELECT COUNT(*) AS n FROM im_outbox WHERE state IN ('ready', 'unconfirmed')")
    .get() as { n: number }
  return {
    operations: store.countRunningOperations(),
    outbox: store.countOutbox(),
    active: store.countInflight(),
    transfers: store.countUnconfirmedTransfers(),
    imOutbox: Number(imRow.n),
    queries: hub.probe.size,
    writers: hub.activeWrites,
  }
}

function isIdle(counts: BusyCounts): boolean {
  return Object.values(counts).every((value) => value === 0)
}

function stopWatcher(hub: Hub): void {
  drainWatchers.get(hub)?.()
  drainWatchers.delete(hub)
}

function promoteToPaused(hub: Hub, counts: BusyCounts): MaintenanceStatus {
  stopWatcher(hub)
  hub.maintenanceState = 'paused'
  hub.changed()
  hub.store.checkpoint()
  return { state: 'paused', paused: true, ...counts }
}

export function checkDrainComplete(hub: Hub): MaintenanceStatus {
  if (hub.maintenanceState === 'draining') {
    const promoted = hub.store.write(() => {
      const counts = busy(hub)
      if (hub.maintenanceState === 'draining' && isIdle(counts)) {
        return { done: true as const, counts }
      }
      return { done: false as const, counts }
    })
    if (promoted.done) {
      return promoteToPaused(hub, promoted.counts)
    }
    return { state: hub.maintenanceState, paused: hub.paused, ...promoted.counts }
  }
  return { state: hub.maintenanceState, paused: hub.paused, ...busy(hub) }
}

function ensureDrainWatcher(hub: Hub): void {
  if (drainWatchers.has(hub)) return
  const check = () => {
    try {
      if (hub.maintenanceState !== 'draining') {
        stopWatcher(hub)
        return
      }
      const counts = busy(hub)
      if (isIdle(counts)) {
        promoteToPaused(hub, counts)
      }
    } catch {
      stopWatcher(hub)
    }
  }
  const onChange = (_change: Change) => {
    if (hub.maintenanceState === 'draining') {
      queueMicrotask(check)
    }
  }
  hub.listeners.add(onChange)
  const timer = setInterval(check, 250)
  timer.unref()
  drainWatchers.set(hub, () => {
    clearInterval(timer)
    hub.listeners.delete(onChange)
  })
}

/** Graceful 3-state drain: enters `draining` (blocking new writes) and auto-promotes to `paused` + WAL checkpoint at idle. */
export function beginDrain(hub: Hub): MaintenanceStatus {
  const result = hub.store.write(() => {
    const counts = busy(hub)
    if (isIdle(counts)) {
      hub.maintenanceState = 'paused'
      return { idle: true as const, counts }
    }
    hub.maintenanceState = 'draining'
    return { idle: false as const, counts }
  })
  if (result.idle) {
    return promoteToPaused(hub, result.counts)
  }
  hub.changed()
  ensureDrainWatcher(hub)
  return { state: 'draining', paused: true, ...result.counts }
}

/** Strict immediate drain: transitions to `paused` + WAL checkpoint when idle, otherwise rejects with 409. */
export function drain(hub: Hub): MaintenanceStatus {
  const counts = hub.store.write(() => {
    const current = busy(hub)
    ensure(isIdle(current), '仍有 Tycho 发起的工作未完成，请稍后重试', 409, 'MAINTENANCE_BUSY')
    hub.maintenanceState = 'paused'
    return current
  })
  return promoteToPaused(hub, counts)
}

export function resume(hub: Hub): { state: MaintenanceState; paused: boolean } {
  stopWatcher(hub)
  hub.maintenanceState = 'running'
  hub.changed()
  return { state: 'running', paused: false }
}

export const route: Route = ({ url, method, body, hub }) => {
  if (url.pathname !== '/api/maintenance') return
  if (method === 'GET') return checkDrainComplete(hub)
  if (body.action === 'draining' || body.action === 'begin' || (body.action === 'drain' && body.graceful === true)) {
    return beginDrain(hub)
  }
  if (body.action === 'drain') return drain(hub)
  ensure(body.action === 'resume', '操作不支持')
  return resume(hub)
}
