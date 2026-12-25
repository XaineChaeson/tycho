import type { Entry } from '../../contracts/api.ts'
import { ensure, required } from '../../contracts/errors.ts'
import type { Usage as TurnUsage } from '../../contracts/native.ts'
import { getAdapter } from '../../drivers/registry.ts'
import type { Change, Hub } from '../../host/hub.ts'
import type { Route } from '../../host/server.ts'
import { groups, keyOf, provider, type Catalog, type LedgerAccount, type Registration, type Usage } from './groups.ts'

export { discover, hashIdentity, isValidEmail, maskEmail, parseStatus, profileFromEmail, signInArgs } from './discover.ts'
export { configureGateway, endpoint, normalizeGateway, sanitizeGatewayUrl } from './gateway.ts'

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

const nonNeg = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0)

function fallbackNormalizeUsage(detail: Record<string, any> | undefined): TurnUsage | undefined {
  if (!detail || typeof detail !== 'object') return undefined
  const raw = detail.usage?.last ?? detail.usage ?? detail
  if (!raw || typeof raw !== 'object') return undefined
  const input = raw.input ?? raw.inputTokens ?? raw.input_tokens ?? raw.promptTokenCount
  const output = raw.output ?? raw.outputTokens ?? raw.output_tokens ?? raw.candidatesTokenCount
  const durationMs = detail.durationMs ?? raw.durationMs
  const cost = detail.cost ?? raw.cost
  const hasTokens = typeof input === 'number' || typeof output === 'number'
  if (!hasTokens && typeof durationMs !== 'number' && typeof cost !== 'number') return undefined
  return {
    input: nonNeg(input),
    output: nonNeg(output),
    cached: nonNeg(raw.cached ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens),
    written: nonNeg(raw.written ?? raw.cache_creation_input_tokens),
    cost: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined,
  }
}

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
  const machine = store.getMachine(node)
  const driverMeta = machine?.drivers.find((d) => d.id === driver)
  const adapter = driverMeta ? getAdapter(provider(driverMeta)) : undefined
  const normalized = adapter?.normalizeUsage?.(detail?.usage ?? detail) ?? fallbackNormalizeUsage(detail)

  row.turns++
  if (entry.state === 'failed') row.failed++
  if (normalized) {
    const rawUsage = detail?.usage?.last ?? detail?.usage
    const hasTokens =
      (rawUsage &&
        (typeof rawUsage.input === 'number' ||
          typeof rawUsage.output === 'number' ||
          typeof rawUsage.inputTokens === 'number' ||
          typeof rawUsage.outputTokens === 'number' ||
          typeof rawUsage.input_tokens === 'number' ||
          typeof rawUsage.output_tokens === 'number' ||
          typeof rawUsage.promptTokenCount === 'number' ||
          typeof rawUsage.candidatesTokenCount === 'number')) ||
      normalized.input > 0 ||
      normalized.output > 0
    if (hasTokens) {
      row.billed++
      row.input += nonNeg(normalized.input)
      row.output += nonNeg(normalized.output)
      row.cached += nonNeg(normalized.cached)
    }
    row.written = (row.written ?? 0) + nonNeg(normalized.written)
    const duration = normalized.durationMs ?? detail?.durationMs
    if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      row.durations++
      row.duration += duration
    }
    const cost = normalized.cost ?? detail?.cost
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      row.priced = (row.priced ?? 0) + 1
      row.cost += cost
    }
  }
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
