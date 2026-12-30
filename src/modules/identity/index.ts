import type { Entry } from '../../contracts/api.ts'
import { Fault, ensure, required } from '../../contracts/errors.ts'
import type { Usage as TurnUsage } from '../../contracts/native.ts'
import { getAdapter } from '../../drivers/registry.ts'
import type { Change, Hub } from '../../host/hub.ts'
import type { Route } from '../../host/server.ts'
import type { Store } from '../../store/store.ts'
import {
  groups,
  keyOf,
  loginStatusOf,
  provider,
  type Catalog,
  type LedgerAccount,
  type ProjectLoginScope,
  type QuotaEntry,
  type Registration,
  type Usage,
} from './groups.ts'
import {
  getManagedAccount,
  isNativeOverride,
  listManagedAccounts,
  MANAGED_PREFERRED_PREFIX,
  stripManagedPrefix,
} from './managed.ts'

import { encryptLegacyAccountSecrets } from './secrets.ts'

export { discover, signInArgs, signOutArgs } from './discover.ts'
export { configureGateway, endpoint, sanitizeGatewayUrl } from './gateway.ts'
export {
  deleteAccountSecret,
  encryptLegacyAccountSecrets,
  hasAccountSecret,
  isEncryptedSecretEnvelope,
  maskSecretPreview,
  readAccountSecret,
  readAccountSecretSync,
  writeAccountSecret,
  writeAccountSecretSync,
} from './secrets.ts'
export { loginStatusOf } from './groups.ts'
export {
  assertSafeProbeUrl,
  defaultManagedApi,
  deleteManagedAccountRefs,
  getManagedAccount,
  getManagedAccountDeleteImpact,
  isManagedAccountId,
  isNativeOverride,
  listManagedAccounts,
  MANAGED_PREFERRED_PREFIX,
  normalizeManagedApi,
  normalizeManagedAuthMode,
  putManagedAccount,
  resolveManagedAuth,
  sanitizeManagedProviderUrl,
  stripManagedPrefix,
  testManagedAccount,
  validateManagedAccountBinding,
  type ResolveManagedAuthInput,
} from './managed.ts'
export {
  decryptWireAuth,
  deriveWireKey,
  encryptWireAuth,
  generateWireKeyPair,
  wireAuthAad,
  type WireKeyPair,
} from './wire-crypto.ts'

function memberAllowedByList(allowlist: string[] | undefined, groupKey: string, nodeId: string, driverId: string): boolean {
  if (!allowlist?.length) return true
  return (
    allowlist.includes(groupKey) ||
    allowlist.includes(`${nodeId}:${driverId}`) ||
    allowlist.includes(driverId)
  )
}

export function getProjectLoginScope(store: Store, projectId: string): ProjectLoginScope | undefined {
  return store.getMeta<ProjectLoginScope>('project-logins', projectId)
}

export function setProjectLoginScope(
  store: Store,
  projectId: string,
  input: {
    allowlist?: string[]
    pinned?: { node: string; driver: string } | null
    managedAccountId?: string | null
  },
): ProjectLoginScope {
  store.needProject(required(projectId, '项目'))
  const existing = getProjectLoginScope(store, projectId)
  let allowlist = existing?.allowlist
  if (input.allowlist !== undefined) {
    ensure(Array.isArray(input.allowlist) && input.allowlist.every((x) => typeof x === 'string' && x.trim()), '登录白名单无效')
    allowlist = [...new Set(input.allowlist.map((x) => x.trim()))]
  }
  let pinned = existing?.pinned
  if (input.pinned === null) {
    pinned = undefined
  } else if (input.pinned !== undefined) {
    const node = required(input.pinned.node, '机器')
    const driver = required(input.pinned.driver, '工具')
    const machine = store.needMachine(node)
    ensure(machine.drivers.some((d) => d.id === driver), '目标机器没有该工具', 404)
    pinned = { node, driver }
  }
  let managedAccountId = existing?.managedAccountId
  if (input.managedAccountId === null || input.managedAccountId === '') {
    managedAccountId = undefined
  } else if (input.managedAccountId !== undefined) {
    const raw = required(input.managedAccountId, '托管账号编号').trim()
    if (isNativeOverride(raw)) {
      managedAccountId = 'native'
    } else {
      const cleanId = stripManagedPrefix(raw)
      const acc = getManagedAccount(store, cleanId)
      ensure(acc, '托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')
      managedAccountId = acc.id
    }
  }
  const next: ProjectLoginScope = {
    projectId,
    ...(managedAccountId ? { managedAccountId } : {}),
    ...(allowlist?.length ? { allowlist } : {}),
    ...(pinned ? { pinned } : {}),
    updatedAt: Date.now(),
  }
  store.putMeta('project-logins', projectId, next, projectId)
  if (input.managedAccountId !== undefined) {
    const project = store.needProject(projectId)
    const nextSettings = { ...(project.settings ?? {}) }
    delete nextSettings.accountId
    if (managedAccountId) nextSettings.managedAccountId = managedAccountId
    else delete nextSettings.managedAccountId
    const { managedAccountId: _prev, ...projectRest } = project
    store.putProject({
      ...projectRest,
      ...(managedAccountId ? { managedAccountId } : {}),
      ...(Object.keys(nextSettings).length || project.settings ? { settings: nextSettings } : {}),
    })
  }
  return next
}

function findNodeForManaged(
  nodes: ReturnType<Hub['state']>['nodes'],
  managed: { id: string; adapter: string; nodes?: string[] },
  nodeFilter?: string,
  driverFilter?: string,
) {
  for (const m of nodes) {
    if (!m.online) continue
    if (nodeFilter && m.id !== nodeFilter) continue
    if (managed.nodes?.length && !managed.nodes.includes(m.id)) continue
    const d = m.drivers.find(
      (x) =>
        x.available !== false &&
        provider(x).toLowerCase() === managed.adapter.toLowerCase() &&
        (!driverFilter || x.id === driverFilter),
    )
    if (d) return { node: m.id, driver: d.id, managedAccountId: managed.id }
  }
  return undefined
}

export function preferred(hub: Hub, node?: string, driver?: string, projectId?: string) {
  const nodes = hub.state().nodes
  const allGroups = groups(nodes)
  const ownScope = projectId ? getProjectLoginScope(hub.store, projectId) : undefined
  const projObj = projectId ? hub.store.getProject(projectId) : undefined
  const parentObj = projObj?.parent ? hub.store.getProject(projObj.parent) : undefined
  const parentScope = parentObj && !parentObj.archived ? getProjectLoginScope(hub.store, parentObj.id) : undefined
  const ownManaged = ownScope?.managedAccountId ?? projObj?.managedAccountId
  const parentManaged = parentObj && !parentObj.archived ? (parentScope?.managedAccountId ?? parentObj.managedAccountId) : undefined
  const scope: ProjectLoginScope | undefined =
    ownScope || parentScope || ownManaged || parentManaged
      ? {
          projectId: projectId!,
          managedAccountId: ownManaged ?? parentManaged,
          pinned: ownScope?.pinned ?? parentScope?.pinned,
          allowlist: ownScope?.allowlist?.length ? ownScope.allowlist : parentScope?.allowlist,
          updatedAt: ownScope?.updatedAt ?? parentScope?.updatedAt ?? 0,
        }
      : undefined

  // 1. Explicit per-project managed account or pinned machine+driver takes priority.
  if (scope?.managedAccountId && !isNativeOverride(scope.managedAccountId)) {
    const managed = getManagedAccount(hub.store, scope.managedAccountId)
    if (managed) {
      const hit = findNodeForManaged(nodes, managed, node ?? scope.pinned?.node, driver ?? scope.pinned?.driver)
      if (hit) return hit
    }
  }

  if (scope?.pinned) {
    const { node: pinNode, driver: pinDriver } = scope.pinned
    if ((!node || node === pinNode) && (!driver || driver === pinDriver)) {
      const m = nodes.find((x) => x.online && x.id === pinNode)
      const d = m?.drivers.find((x) => x.id === pinDriver)
      if (m && d) {
        const grp = allGroups.find((g) => g.members.some((mem) => mem.node.id === pinNode && mem.driver.id === pinDriver))
        if (!scope.allowlist?.length || (grp && memberAllowedByList(scope.allowlist, grp.key, pinNode, pinDriver))) {
          return { node: pinNode, driver: pinDriver }
        }
      }
    }
  }

  // 2. Central preferred registration or global managed default (respecting project allowlist when set).
  const key = hub.store.getMeta<string>('accounts', 'default')
  if (key?.startsWith(MANAGED_PREFERRED_PREFIX) && !isNativeOverride(scope?.managedAccountId)) {
    const managed = getManagedAccount(hub.store, key)
    if (managed) {
      const hit = findNodeForManaged(nodes, managed, node, driver)
      if (hit) return hit
    }
  }
  const profile = key ? hub.store.getAccountRegistration<Registration>(key) : undefined
  if (profile) {
    const match = allGroups.find((g) => g.key === key)
    if (match) {
      for (const id of profile.nodes) {
        if (node && id !== node) continue
        const member = match.members.find(
          (m) =>
            m.node.online &&
            m.node.id === id &&
            (!driver || m.driver.id === driver) &&
            memberAllowedByList(scope?.allowlist, match.key, m.node.id, m.driver.id),
        )
        if (member) return { node: id, driver: member.driver.id }
      }
    }
  }

  // 3. If a project allowlist is set and global preferred did not match, pick first online allowed member.
  if (scope?.allowlist?.length) {
    for (const grp of allGroups) {
      for (const m of grp.members) {
        if (!m.node.online) continue
        if (node && m.node.id !== node) continue
        if (driver && m.driver.id !== driver) continue
        if (memberAllowedByList(scope.allowlist, grp.key, m.node.id, m.driver.id)) {
          return { node: m.node.id, driver: m.driver.id }
        }
      }
    }
  }
  return undefined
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

function extractUsage(store: Store, node: string, driver: string, detail: Record<string, any> | undefined) {
  const machine = store.getMachine(node)
  const driverMeta = machine?.drivers.find((d) => d.id === driver)
  const adapter = driverMeta ? getAdapter(provider(driverMeta)) : undefined
  const normalized = adapter?.normalizeUsage?.(detail?.usage ?? detail) ?? fallbackNormalizeUsage(detail)
  const rawUsage = detail?.usage?.last ?? detail?.usage
  const hasTokens = Boolean(
    normalized &&
      ((rawUsage &&
        (typeof rawUsage.input === 'number' ||
          typeof rawUsage.output === 'number' ||
          typeof rawUsage.inputTokens === 'number' ||
          typeof rawUsage.outputTokens === 'number' ||
          typeof rawUsage.input_tokens === 'number' ||
          typeof rawUsage.output_tokens === 'number' ||
          typeof rawUsage.promptTokenCount === 'number' ||
          typeof rawUsage.candidatesTokenCount === 'number')) ||
        normalized.input > 0 ||
        normalized.output > 0),
  )
  return { normalized, hasTokens, driverMeta }
}

function emptyUsage(node: string, driver: string, project: string): Usage {
  return {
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
}

function accumulateUsage(row: Usage, state: string | undefined, detail: Record<string, any> | undefined, normalized: TurnUsage | undefined, hasTokens: boolean) {
  row.turns++
  if (state === 'failed') row.failed++
  if (!normalized) return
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

function formatDayInTz(ms: number, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}`
}

function parseTimestamp(raw: string | null): number | undefined {
  if (!raw) return undefined
  const num = Number(raw)
  if (Number.isFinite(num) && num > 0) return Math.floor(num)
  const parsed = Date.parse(raw)
  ensure(Number.isFinite(parsed), '时间范围参数无效')
  return parsed
}

export function queryUsage(
  store: Store,
  opts: { from?: number; to?: number; tz?: string; project?: string; account?: string; node?: string; driver?: string } = {},
) {
  const tz = opts.tz?.trim() || 'UTC'
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz })
  } catch {
    throw new Fault('时区参数无效，请使用 IANA 时区名称', 400, 'INVALID_TIMEZONE')
  }

  const clauses = ["e.event_type = 'end'"]
  const params: Array<string | number> = []
  if (opts.from !== undefined) {
    clauses.push('e.time >= ?')
    params.push(opts.from)
  }
  if (opts.to !== undefined) {
    clauses.push('e.time <= ?')
    params.push(opts.to)
  }
  if (opts.project) {
    clauses.push('t.project_id = ?')
    params.push(opts.project)
  }
  if (opts.node) {
    clauses.push('t.node = ?')
    params.push(opts.node)
  }
  if (opts.driver) {
    clauses.push('t.driver = ?')
    params.push(opts.driver)
  }

  const rows = store
    .stmt(
      `SELECT e.time, e.data_json, t.project_id, t.node, t.driver
       FROM events e
       JOIN topics t ON t.id = e.topic_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY e.seq ASC`,
    )
    .all(...params) as Array<{ time: number; data_json: string; project_id: string; node: string; driver: string }>

  const summary = emptyUsage(opts.node ?? '*', opts.driver ?? '*', opts.project ?? '*')
  const byRoute = new Map<string, Usage>()
  const byDay = new Map<string, Omit<Usage, 'node' | 'driver' | 'project'> & { day: string }>()

  for (const row of rows) {
    const entry = JSON.parse(row.data_json) as Entry
    const detail = entry.detail as Record<string, any> | undefined
    const { normalized, hasTokens, driverMeta } = extractUsage(store, row.node, row.driver, detail)

    if (opts.account) {
      const adapterName = driverMeta ? provider(driverMeta) : row.driver
      const acctKey = driverMeta?.identity ? keyOf(adapterName, driverMeta.identity) : ''
      const matches =
        row.driver === opts.account ||
        `${row.node}:${row.driver}` === opts.account ||
        adapterName === opts.account ||
        driverMeta?.identity === opts.account ||
        acctKey === opts.account
      if (!matches) continue
    }

    accumulateUsage(summary, entry.state, detail, normalized, hasTokens)

    const routeKey = JSON.stringify([row.node, row.driver, row.project_id])
    let routeRow = byRoute.get(routeKey)
    if (!routeRow) {
      routeRow = emptyUsage(row.node, row.driver, row.project_id)
      byRoute.set(routeKey, routeRow)
    }
    accumulateUsage(routeRow, entry.state, detail, normalized, hasTokens)

    const day = formatDayInTz(Number(row.time), tz)
    let dayRow = byDay.get(day)
    if (!dayRow) {
      const base = emptyUsage('*', '*', '*')
      dayRow = {
        day,
        turns: base.turns,
        billed: base.billed,
        input: base.input,
        output: base.output,
        cached: base.cached,
        written: base.written,
        cost: base.cost,
        priced: base.priced,
        duration: base.duration,
        durations: base.durations,
        failed: base.failed,
      }
      byDay.set(day, dayRow)
    }
    accumulateUsage(dayRow as unknown as Usage, entry.state, detail, normalized, hasTokens)
  }

  return {
    from: opts.from ?? null,
    to: opts.to ?? null,
    tz,
    summary,
    byRoute: [...byRoute.values()],
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
  }
}

export function buildQuotaView(hub: Hub, nodeFilter?: string): QuotaEntry[] {
  const result: QuotaEntry[] = []
  for (const machine of hub.state().nodes) {
    if (nodeFilter && machine.id !== nodeFilter) continue
    const snap = hub.store.getMeta<{ updatedAt: number }>('quota-snapshot', machine.id)
    for (const driver of machine.drivers) {
      result.push({
        node: machine.id,
        nodeName: machine.name,
        online: Boolean(machine.online),
        driver: driver.id,
        adapter: provider(driver),
        label: driver.label,
        status: loginStatusOf(driver),
        account: driver.account,
        identity: driver.identity,
        plan: driver.plan,
        usage: driver.usage,
        updatedAt: snap?.updatedAt,
      })
    }
  }
  return result
}

async function handleQuotaRefresh(hub: Hub, store: Store, body: any) {
  const targetNode = typeof body?.node === 'string' && body.node.trim() ? body.node.trim() : undefined
  const targetDriver = typeof body?.driver === 'string' ? body.driver.trim() : ''
  const nodeIds = targetNode ? [store.needMachine(targetNode).id] : [...hub.live.keys()]
  const refreshed: string[] = []
  const failed: Array<{ node: string; error: string }> = []
  await Promise.all(
    nodeIds.map(async (nodeId) => {
      if (!hub.live.has(nodeId)) {
        failed.push({ node: nodeId, error: '目标机器离线' })
        return
      }
      try {
        await hub.query(nodeId, 'reprobe_drivers', targetDriver)
        store.putMeta('quota-snapshot', nodeId, { updatedAt: Date.now() })
        refreshed.push(nodeId)
      } catch (err) {
        failed.push({ node: nodeId, error: err instanceof Error ? err.message : '探测失败' })
      }
    }),
  )
  hub.changed()
  return { refreshed, failed, items: buildQuotaView(hub, targetNode) }
}

export const route: Route = ({ method, url, body, store, hub, data }) => {
  const path = url.pathname

  if (path === '/api/usage' && method === 'GET') {
    const q = url.searchParams
    return queryUsage(store, {
      from: parseTimestamp(q.get('from')),
      to: parseTimestamp(q.get('to')),
      tz: q.get('tz') || undefined,
      project: q.get('project') || undefined,
      account: q.get('account') || undefined,
      node: q.get('node') || undefined,
      driver: q.get('driver') || undefined,
    })
  }

  if (path === '/api/quota' && method === 'GET') {
    return { items: buildQuotaView(hub, url.searchParams.get('node') || undefined) }
  }

  if (path === '/api/quota/refresh' && method === 'POST') {
    return handleQuotaRefresh(hub, store, body)
  }

  if (path === '/api/accounts/project-scope') {
    if (method === 'GET') {
      const projectId = required(url.searchParams.get('project'), '项目')
      store.needProject(projectId)
      return getProjectLoginScope(store, projectId) ?? { projectId }
    }
    ensure(method === 'POST', '请求方法不支持', 405)
    const updated = store.write(() =>
      setProjectLoginScope(store, required(body.project, '项目'), {
        allowlist: body.allowlist,
        pinned: body.pinned,
        managedAccountId: body.managedAccountId,
      }),
    )
    hub.changed()
    return updated
  }

  if (path !== '/api/accounts') return
  if (method === 'GET') {
    const project = url.searchParams.get('project') || undefined
    const catalog: Catalog = {
      registrations: store.listAccountRegistrations<Registration>(),
      preferred: store.getMeta<string>('accounts', 'default'),
      imported: store.listImportedAccounts<LedgerAccount>(),
      managed: listManagedAccounts(store, data),
      usage: store.listAccountUsage<Usage>().map((row) => ({
        ...row,
        written: row.written ?? 0,
        priced: row.priced ?? 0,
      })),
    }
    return { ...catalog, choice: preferred(hub, undefined, undefined, project) }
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

// Retain the route used for the turn. An old turn must never be attributed
// to the person who happens to be signed in on that machine today.
function collect(hub: Hub, entry: Entry): void {
  const { store } = hub
  const topic = store.getTopic(entry.topic)
  if (!topic) return
  const { node, driver, project } = topic
  const id = JSON.stringify([node, driver, project])
  const row = store.getAccountUsage<Usage>(id) ?? emptyUsage(node, driver, project)
  const detail = entry.detail as Record<string, any> | undefined
  const { normalized, hasTokens } = extractUsage(store, node, driver, detail)
  accumulateUsage(row, entry.state, detail, normalized, hasTokens)
  store.putAccountUsage(id, row)
}

export function attach(hub: Hub): () => void {
  if (hub.dataDir) encryptLegacyAccountSecrets(hub.dataDir)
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
