import type { Driver, Machine, ManagedAccount } from '../../contracts/api.ts'

export type { ManagedAccount }

export type LoginStatus = 'confirmed' | 'quota_only' | 'signed_out' | 'unknown'
export type Member = { node: Machine; driver: Driver }
export type Group = { key: string; adapter: string; account?: string; identity?: string; members: Member[] }
export type Registration = { adapter: string; identity: string; name: string; nodes: string[]; updated: number }

export type ProjectLoginScope = {
  projectId: string
  managedAccountId?: string
  allowlist?: string[]
  pinned?: { node: string; driver: string }
  updatedAt: number
}

export type QuotaEntry = {
  node: string
  nodeName: string
  online: boolean
  driver: string
  adapter: string
  label: string
  status: LoginStatus
  account?: string
  identity?: string
  plan?: string
  usage?: Driver['usage']
  updatedAt?: number
}

export type Usage = {
  node: string
  driver: string
  project: string
  turns: number
  billed: number
  input: number
  output: number
  cached: number
  written: number
  cost: number
  priced: number
  duration: number
  durations: number
  failed: number
}

export type LedgerAccount = {
  id: string
  name: string
  adapter: string
  node?: string
  updated: string
  line?: string
  origin?: string
  api?: string
  models: string[]
  tiers: { name: string; model: string; effort?: string }[]
}

export type Catalog = {
  registrations: Registration[]
  preferred?: string
  usage: Usage[]
  imported: LedgerAccount[]
  managed?: ManagedAccount[]
}

const normAdapter = (adapter: string) => adapter.trim().toLowerCase()
const normIdentity = (identity: string) =>
  identity.startsWith('gateway:') ? identity : identity.trim().toLowerCase()

export const provider = (driver: Driver & { adapter?: string }) => driver.adapter ?? driver.id
export const keyOf = (adapter: string, identity: string) =>
  JSON.stringify([normAdapter(adapter), normIdentity(identity)])

export function loginStatusOf(driver: Driver): LoginStatus {
  if (driver.login === true && (driver.identity || driver.gateway)) return 'confirmed'
  if (driver.login === false) return 'signed_out'
  if (driver.usage && Object.keys(driver.usage).length > 0) return 'quota_only'
  return 'unknown'
}

export function groups(nodes: Machine[]): Group[] {
  const index = new Map<string, Group>()
  for (const node of nodes) {
    for (const driver of node.drivers) {
      const adapter = normAdapter(provider(driver))
      const gateway = driver.gateway
      // A shared, operator-declared gateway is a selectable route, not an
      // assertion that the machine's local OAuth session belongs to its user.
      const rawIdentity = driver.login === true && typeof driver.identity === 'string' ? driver.identity.trim() : ''
      const identity = gateway
        ? `gateway:${JSON.stringify([gateway.id, gateway.origin, gateway.api])}`
        : rawIdentity
          ? normIdentity(rawIdentity)
          : undefined
      const key = identity ? keyOf(adapter, identity) : JSON.stringify([adapter, null, node.id, driver.id])
      let group = index.get(key)
      if (!group) {
        group = { key, adapter, identity, account: driver.account, members: [] }
        index.set(key, group)
      } else if (!group.account && driver.account) {
        group.account = driver.account
      }
      group.members.push({ node, driver })
    }
  }
  return [...index.values()]
}
