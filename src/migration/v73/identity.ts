import { isSecretKey, scrubSecrets } from '../../modules/action-cards.ts'
import type { LedgerAccount, Usage } from '../../modules/identity/groups.ts'
import type { Row, V73Context } from '../legacy.ts'

export type LegacyAccountRecord = LedgerAccount & {
  kind: 'ledger-account'; executor: string; credentialAt?: string; needsCredential: boolean
  provider?: Record<string, unknown>; permissionMode?: string; timeoutMs?: number; maxRuns?: number
}

export type LegacyUsageRow = {
  id: string; at: string; runId: string | null; contextId: string | null; loginId: string | null
  projectId: string | null; nodeId: string | null; driverId: string | null; model: string | null; modelBasis: string | null
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null
  listCostUsd: number | null; durationMs: number | null; droppedSource: string | null; droppedUnit: string | null
}

function scrubObject(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value
  if (typeof value === 'string') return scrubSecrets(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => scrubObject(item, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (!isSecretKey(k)) out[k] = scrubObject(v, depth + 1)
    return out
  }
}

function parseTiers(raw: unknown): { tiers: LedgerAccount['tiers']; models: string[] } {
  const tiers: LedgerAccount['tiers'] = [], models = new Set<string>()
  const add = (name: string, model: string, effort?: unknown) => {
    const m = model.trim()
    if (!m) return
    models.add(m)
    tiers.push({ name: name.trim() || 'default', model: m, ...(typeof effort === 'string' && effort ? { effort } : {}) })
  }
  if (Array.isArray(raw)) {
    for (const item of raw) if (item && typeof item === 'object') add(String((item as Row).name ?? (item as Row).tier ?? ''), String((item as Row).model ?? ''), (item as Row).effort)
  } else if (raw && typeof raw === 'object') {
    for (const [name, val] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof val === 'string') add(name, val)
      else if (val && typeof val === 'object') add(name, String((val as Row).model ?? ''), (val as Row).effort)
    }
  }
  return { tiers, models: [...models] }
}

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null)
const emptyUsage = (node: string, driver: string, project: string): Usage =>
  ({ node, driver, project, turns: 0, billed: 0, input: 0, output: 0, cached: 0, written: 0, cost: 0, priced: 0, duration: 0, durations: 0, failed: 0 })

export function migrateIdentity(ctx: V73Context) {
  const { store } = ctx
  let accounts = 0, machineLogins = 0, refusals = 0, loginStates = 0, usageRows = 0

  // 1. `account` -> `accounts` (via putImportedAccount + `kind: 'ledger-account'`, scrubbed provider; NEVER plaintext secrets)
  const accountDriverById = new Map<string, string>()
  for (const row of ctx.sql('SELECT * FROM account ORDER BY rowid')) {
    const id = String(row.id), executor = String(row.executor)
    accountDriverById.set(id, executor)
    const rawProv = ctx.parseJson<Row | null>(row.provider_json, null)
    const provider = rawProv && typeof rawProv === 'object' && !Array.isArray(rawProv) ? (scrubObject(rawProv) as Record<string, unknown>) : undefined
    const { tiers, models } = parseTiers(ctx.parseJson<unknown>(row.tiers_json, {}))
    const line = typeof provider?.id === 'string' ? provider.id : typeof provider?.line === 'string' ? provider.line : undefined
    const origin = [provider?.origin, provider?.base_url, provider?.baseUrl].find((v): v is string => typeof v === 'string')
    const api = typeof provider?.api === 'string' ? provider.api : undefined
    const record: LegacyAccountRecord = {
      id, kind: 'ledger-account', name: String(row.name), adapter: executor, executor,
      updated: String(row.updated_at ?? row.created_at ?? ''), needsCredential: true, models, tiers,
      ...(row.credential_at ? { credentialAt: String(row.credential_at) } : {}),
      ...(provider ? { provider } : {}), ...(line ? { line } : {}), ...(origin ? { origin } : {}), ...(api ? { api } : {}),
      ...(row.permission_mode ? { permissionMode: String(row.permission_mode) } : {}),
      ...(row.timeout_ms != null ? { timeoutMs: Number(row.timeout_ms) } : {}),
      ...(row.max_runs != null ? { maxRuns: Number(row.max_runs) } : {}),
    }
    store.putImportedAccount(record)
    if (typeof row.credential_ref === 'string' && row.credential_ref.trim()) ctx.recordGap('accountSecretsRequired', id)
    accounts++
  }

  // 2. `machine_login` & `machine_login_refusal`
  const machineLoginMap = new Map<string, { node: string; driver: string }>()
  for (const row of ctx.sql('SELECT * FROM machine_login ORDER BY rowid')) {
    const id = String(row.id), machineUid = String(row.machine_uid || ctx.resolveMachineUid(row.machine_id) || ''), executor = String(row.executor)
    machineLoginMap.set(id, { node: machineUid, driver: executor })
    const { tiers, models } = parseTiers(ctx.parseJson<unknown>(row.tiers_json, {}))
    store.putMeta('legacy-machine-login', id, {
      id, machineUid, machineId: String(row.machine_id ?? ''), executor, tiers, models,
      ...(row.permission_mode ? { permissionMode: String(row.permission_mode) } : {}),
      ...(row.timeout_ms != null ? { timeoutMs: Number(row.timeout_ms) } : {}),
      ...(row.max_runs != null ? { maxRuns: Number(row.max_runs) } : {}),
      createdAt: String(row.created_at ?? ''), updatedAt: String(row.updated_at ?? ''),
    }, machineUid)
    machineLogins++
  }
  for (const row of ctx.sql('SELECT * FROM machine_login_refusal ORDER BY rowid')) {
    const machineUid = String(row.machine_uid), executor = String(row.executor)
    store.putMeta('machine-login-refusal', `${machineUid}:${executor}`, { machineUid, executor, createdAt: String(row.created_at ?? '') }, machineUid)
    refusals++
  }

  // 3. `login_state` (keep identity_json + stale usage_json + models; DROP legacy rest_*)
  for (const row of ctx.sql('SELECT * FROM login_state ORDER BY rowid')) {
    const id = String(row.id)
    const models = ctx.parseJson<unknown[]>(row.models_json, [])
    store.putMeta('legacy-login-state', id, {
      id, stale: true, createdAt: String(row.created_at ?? ''),
      identity: scrubObject(ctx.parseJson<Row>(row.identity_json, {})) as Record<string, unknown>,
      usage: scrubObject(ctx.parseJson<Row>(row.usage_json, {})) as Record<string, unknown>,
      models: Array.isArray(models) ? models.map(String) : [],
      ...(row.models_at ? { modelsAt: String(row.models_at) } : {}),
      ...(row.auth_failed_at ? { authFailedAt: String(row.auth_failed_at) } : {}),
    }, machineLoginMap.get(id)?.node ?? '')
    loginStates++
  }

  // 4. `usage` -> exact `meta_kv('legacy-usage')` + aggregated `account_usage` (strict null vs 0 separation)
  const contextMeta = new Map<string, { node: string; driver: string; project: string }>()
  for (const c of ctx.sql('SELECT id, project_id, lead_id, host_machine_uid, launch_json FROM router_context')) {
    const l = ctx.parseJson<Row>(c.launch_json, {})
    contextMeta.set(String(c.id), {
      node: String(c.host_machine_uid ?? ctx.resolveMachineUid(l.machine_id) ?? l.native_machine_uid ?? 'legacy'),
      driver: String(l.executor ?? 'legacy'), project: ctx.projectScope(c) || 'legacy',
    })
  }
  const taskProject = new Map<string, string>()
  for (const t of ctx.sql('SELECT id, project_id, lead_id FROM task')) taskProject.set(String(t.id), ctx.projectScope(t) || 'legacy')
  const runMeta = new Map<string, { node: string; driver: string; project: string; failed: boolean }>()
  for (const r of ctx.sql('SELECT id, task_id, executor, machine_id, state, exit_code FROM run')) {
    runMeta.set(String(r.id), {
      node: String(ctx.resolveMachineUid(r.machine_id) ?? r.machine_id ?? 'legacy'),
      driver: String(r.executor ?? 'legacy'), project: taskProject.get(String(r.task_id)) ?? 'legacy',
      failed: r.state === 'failed' || (r.exit_code != null && Number(r.exit_code) !== 0),
    })
  }

  const buckets = new Map<string, Usage>()
  for (const row of ctx.sql('SELECT * FROM usage ORDER BY at, id')) {
    const id = String(row.id), runId = row.run_id ? String(row.run_id) : null
    const contextId = row.context_id ? String(row.context_id) : null, loginId = row.login_id ? String(row.login_id) : null
    let node = 'legacy', driver = 'legacy', project = 'legacy', failed = false
    if (contextId && contextMeta.has(contextId)) ({ node, driver, project } = contextMeta.get(contextId)!)
    else if (runId && runMeta.has(runId)) ({ node, driver, project, failed } = runMeta.get(runId)!)
    else if (loginId && machineLoginMap.has(loginId)) { node = machineLoginMap.get(loginId)!.node || 'legacy'; driver = machineLoginMap.get(loginId)!.driver || 'legacy' }
    else if (loginId && accountDriverById.has(loginId)) driver = accountDriverById.get(loginId)!
    else if (row.dropped_source) { node = 'dropped'; driver = String(row.dropped_source); project = String(row.dropped_unit ?? 'dropped') }

    const inputTokens = numOrNull(row.input_tokens), outputTokens = numOrNull(row.output_tokens)
    const cacheReadTokens = numOrNull(row.cache_read_tokens), cacheWriteTokens = numOrNull(row.cache_write_tokens)
    const listCostUsd = numOrNull(row.list_cost_usd), durationMs = numOrNull(row.duration_ms)
    const archive: LegacyUsageRow = {
      id, at: String(row.at ?? ''), runId, contextId, loginId,
      projectId: project === 'legacy' ? null : project, nodeId: node === 'legacy' ? null : node, driverId: driver === 'legacy' ? null : driver,
      model: row.model ? String(row.model) : null, modelBasis: row.model_basis ? String(row.model_basis) : null,
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, listCostUsd, durationMs,
      droppedSource: row.dropped_source ? String(row.dropped_source) : null, droppedUnit: row.dropped_unit ? String(row.dropped_unit) : null,
    }
    store.putMeta('legacy-usage', id, archive, project === 'legacy' ? '' : project)

    const key = JSON.stringify([node, driver, project])
    const agg = buckets.get(key) ?? (buckets.set(key, emptyUsage(node, driver, project)), buckets.get(key)!)
    agg.turns++
    if (failed) agg.failed++
    if (inputTokens !== null || outputTokens !== null) {
      agg.billed++; agg.input += Math.max(0, inputTokens ?? 0); agg.output += Math.max(0, outputTokens ?? 0)
      agg.cached += Math.max(0, cacheReadTokens ?? 0); agg.written += Math.max(0, cacheWriteTokens ?? 0)
    }
    if (listCostUsd !== null) { agg.priced++; agg.cost += Math.max(0, listCostUsd) }
    if (durationMs !== null) { agg.durations++; agg.duration += Math.max(0, durationMs) }
    usageRows++
  }
  for (const [key, agg] of buckets) store.putAccountUsage(key, agg)
  return { accounts, machineLogins, refusals, loginStates, usageRows }
}
