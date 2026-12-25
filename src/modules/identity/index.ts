import type { Entry } from '../../contracts/api.ts'
import { ensure, required } from '../../contracts/errors.ts'
import type { Change, Hub } from '../../host/hub.ts'
import type { Route } from '../../host/server.ts'
import { groups, keyOf, type Catalog, type LedgerAccount, type Registration, type Usage } from './groups.ts'

export { discover, signInArgs } from './discover.ts'
export { configureGateway } from './gateway.ts'

export function preferred(hub: Hub, node?: string, driver?: string) {
  const key = hub.store.getMeta<string>('accounts', 'default')
  const profile = key ? hub.store.getAccountRegistration<Registration>(key) : undefined
  if (!profile) return
  const match = groups(hub.state().nodes).find((g) => g.key === key)
  if (!match) return
  for (const id of profile.nodes) {
    if (node && id !== node) continue
    const member = match.members.find((m) => m.node.online && m.node.id === id && (!driver || m.driver.id === driver))
    if (member) return { node: id, driver: member.driver.id }
  }
}

export const route: Route = ({ method, url, body, store, hub }) => {
  if (url.pathname !== '/api/accounts') return
  if (method === 'GET') {
    const catalog: Catalog = {
      registrations: store.listAccountRegistrations<Registration>(),
      preferred: store.getMeta<string>('accounts', 'default'),
      imported: store.listImportedAccounts<LedgerAccount>(),
      usage: store.listAccountUsage<Usage>().map((row) => ({
        ...row,
        written: row.written ?? 0,
        priced: row.priced ?? 0,
      })),
    }
    return { ...catalog, choice: preferred(hub) }
  }
  if (method !== 'POST') return
  return store.write(() => {
    const adapter = required(body.adapter)
    const identity = required(body.identity)
    const key = keyOf(adapter, identity)
    const current = store.getMeta<string>('accounts', 'default')
    if (body.remove) {
      store.removeAccountRegistration(key)
      if (current === key) store.removeMeta('accounts', 'default')
    } else {
      const found = groups(store.listMachines()).find((g) => g.key === key)
      const nodes = body.nodes
      ensure(
        found && Array.isArray(nodes) && nodes.length && nodes.every((id) => found.members.some((m) => m.node.id === id)),
        '请选择仍报告此账号的机器',
        409,
      )
      const name = required(body.name, '账号名称', 120).trim()
      store.putAccountRegistration<Registration>(key, {
        adapter,
        identity,
        name,
        nodes: [...new Set<string>(nodes)],
        updated: Date.now(),
      })
      if (body.preferred === true) store.putMeta('accounts', 'default', key)
      else if (body.preferred === false && current === key) store.removeMeta('accounts', 'default')
    }
    hub.changed()
    return { ok: true }
  })
}

const nonNegNumber = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0)

// Retain the route used for the turn. An old turn must never be attributed
// to the person who happens to be signed in on that machine today.
function collect(hub: Hub, entry: Entry): void {
  const { store } = hub
  const topic = store.getTopic(entry.topic)
  if (!topic) return
  const { node, driver, project } = topic
  const id = JSON.stringify([node, driver, project])
  const row = store.getAccountUsage<Usage>(id) ?? {
    node,
    driver,
    project,
    turns: 0,
    billed: 0,
    input: 0,
    output: 0,
    cached: 0,
    written: 0,
    cost: 0,
    priced: 0,
    duration: 0,
    durations: 0,
    failed: 0,
  }
  const detail = entry.detail as Record<string, any> | undefined
  const usage = detail?.usage?.last ?? detail?.usage
  const input = usage?.inputTokens ?? usage?.input_tokens ?? usage?.promptTokenCount
  const output = usage?.outputTokens ?? usage?.output_tokens ?? usage?.candidatesTokenCount
  row.turns++
  if (entry.state === 'failed') row.failed++
  if (typeof input === 'number' || typeof output === 'number') {
    row.billed++
    row.input += nonNegNumber(input)
    row.output += nonNegNumber(output)
    row.cached += nonNegNumber(usage.cachedInputTokens ?? usage.cache_read_input_tokens)
  }
  if (typeof detail?.durationMs === 'number') {
    row.durations++
    row.duration += nonNegNumber(detail.durationMs)
  }
  row.written = (row.written ?? 0) + nonNegNumber(usage?.cache_creation_input_tokens)
  const cost = detail?.cost
  row.priced = (row.priced ?? 0) + Number(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0)
  row.cost += nonNegNumber(cost)
  store.putAccountUsage(id, row)
}

export function attach(hub: Hub): () => void {
  const { store } = hub
  let last = store.getMeta<number>('accounts', 'seq') ?? 0
  const watch = (change: Change) => {
    if (change.type !== 'entry' || change.entry.type !== 'end' || change.entry.seq <= last) return
    const { entry } = change
    store.write(() => {
      collect(hub, entry)
      store.putMeta('accounts', 'seq', entry.seq)
    })
    last = entry.seq
  }
  // Only replay terminal receipts when recovering from an unclean exit.
  for (const entry of store.listEndEventsAfter(last)) {
    watch({ type: 'entry', entry })
  }
  store.putMeta('accounts', 'seq', hub.seq)
  hub.listeners.add(watch)
  return () => {
    hub.listeners.delete(watch)
  }
}
