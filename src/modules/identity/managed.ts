import { createHash } from 'node:crypto'
import type {
  ManagedAccount,
  ManagedAccountTestRequest,
  ManagedAccountTestResult,
} from '../../contracts/browser.ts'
import { Fault, ensure, required, uid } from '../../contracts/errors.ts'
import type { ManagedAuthRuntime, ResolvedManagedAuth } from '../../contracts/native.ts'
import type { Hub } from '../../host/hub.ts'
import type { Store } from '../../store/store.ts'
import type { ProjectLoginScope } from './groups.ts'
import {
  assertSafeProbeUrl,
  classifyIpAddress,
  defaultManagedApi,
  effectiveManagedAuthMode,
  normalizeManagedApi,
  normalizeManagedAuthMode,
  runManagedAccountProbe,
  SAFE_MANAGED_MODEL_RE,
  sanitizeManagedProviderUrl,
  type ProbeLookupFn,
} from './managed-probe.ts'
import {
  deleteAccountSecret,
  hasAccountSecret,
  maskSecretPreview,
  readAccountSecretSync,
  writeAccountSecret,
} from './secrets.ts'

export {
  assertSafeProbeUrl,
  classifyIpAddress,
  defaultManagedApi,
  normalizeManagedApi,
  normalizeManagedAuthMode,
  sanitizeManagedProviderUrl,
  type ProbeLookupFn,
}

export const MANAGED_PREFERRED_PREFIX = 'managed:'

export function isManagedAccountId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.startsWith('ma_') || trimmed.startsWith(`${MANAGED_PREFERRED_PREFIX}ma_`)
}

export function stripManagedPrefix(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith(MANAGED_PREFERRED_PREFIX) ? trimmed.slice(MANAGED_PREFERRED_PREFIX.length) : trimmed
}

export function listManagedAccounts(store: Store, hostDataDir?: string): ManagedAccount[] {
  const rows = store
    .stmt("SELECT data_json FROM accounts WHERE kind = 'managed' ORDER BY rowid")
    .all() as Array<{ data_json: string }>
  return rows.map((row) => {
    const item = JSON.parse(row.data_json) as ManagedAccount
    return {
      ...item,
      hasSecret: hostDataDir ? hasAccountSecret(hostDataDir, item.secretRef) : item.hasSecret,
    }
  })
}

export function getManagedAccount(store: Store, id: string): ManagedAccount | undefined {
  const cleanId = stripManagedPrefix(id)
  const row = store
    .stmt("SELECT data_json FROM accounts WHERE id = ? AND kind = 'managed'")
    .get(cleanId) as { data_json: string } | undefined
  return row ? (JSON.parse(row.data_json) as ManagedAccount) : undefined
}

export function putManagedAccount(store: Store, acc: ManagedAccount): ManagedAccount {
  store
    .stmt(
      `INSERT INTO accounts (id, kind, adapter, identity, name, nodes_json, updated, data_json)
       VALUES (?, 'managed', ?, NULL, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         adapter = excluded.adapter,
         name = excluded.name,
         nodes_json = excluded.nodes_json,
         updated = excluded.updated,
         data_json = excluded.data_json`,
    )
    .run(
      acc.id,
      acc.adapter,
      acc.name,
      acc.nodes?.length ? JSON.stringify(acc.nodes) : null,
      String(acc.updatedAt),
      JSON.stringify(acc),
    )
  return acc
}

export function getManagedAccountDeleteImpact(store: Store, id: string): {
  projects: Array<{ id: string; name: string }>
  topics: number
  isDefault: boolean
} {
  const cleanId = stripManagedPrefix(id)
  const pref = store.getMeta<string>('accounts', 'default')
  const isDefault = pref === `${MANAGED_PREFERRED_PREFIX}${cleanId}` || pref === cleanId
  const boundProjectIds = new Set<string>()
  for (const project of store.listProjects()) {
    const scope = store.getMeta<ProjectLoginScope>('project-logins', project.id)
    if (
      scope?.managedAccountId === cleanId ||
      project.managedAccountId === cleanId ||
      project.settings?.managedAccountId === cleanId ||
      project.settings?.accountId === cleanId
    ) {
      boundProjectIds.add(project.id)
    }
  }
  const projects = store
    .listProjects()
    .filter((p) => boundProjectIds.has(p.id))
    .map((p) => ({ id: p.id, name: p.name }))
  let topics = 0
  for (const topic of store.listTopics()) {
    if (
      topic.managedAccountId === cleanId ||
      topic.settings?.managedAccountId === cleanId ||
      topic.settings?.accountId === cleanId
    ) {
      topics++
    }
  }
  return { projects, topics, isDefault }
}

export function deleteManagedAccountRefs(store: Store, id: string): void {
  const cleanId = stripManagedPrefix(id)
  const prefKey = `${MANAGED_PREFERRED_PREFIX}${cleanId}`
  store.stmt("DELETE FROM accounts WHERE id = ? AND kind = 'managed'").run(cleanId)

  const currentDefault = store.getMeta<string>('accounts', 'default')
  if (currentDefault === prefKey || currentDefault === cleanId) {
    store.removeMeta('accounts', 'default')
  }

  for (const project of store.listProjects()) {
    const scope = store.getMeta<ProjectLoginScope>('project-logins', project.id)
    if (scope) {
      const nextAllowlist = scope.allowlist?.filter((x) => x !== cleanId && x !== prefKey)
      const changed =
        scope.managedAccountId === cleanId ||
        (nextAllowlist?.length ?? 0) !== (scope.allowlist?.length ?? 0)
      if (changed) {
        const nextScope: ProjectLoginScope = {
          projectId: project.id,
          ...(nextAllowlist?.length ? { allowlist: nextAllowlist } : {}),
          ...(scope.pinned ? { pinned: scope.pinned } : {}),
          updatedAt: Date.now(),
        }
        store.putMeta('project-logins', project.id, nextScope, project.id)
      }
    }
    const pSettings = project.settings
    if (
      project.managedAccountId === cleanId ||
      pSettings?.managedAccountId === cleanId ||
      pSettings?.accountId === cleanId
    ) {
      const nextSettings = pSettings ? { ...pSettings } : undefined
      if (nextSettings?.managedAccountId === cleanId) delete nextSettings.managedAccountId
      if (nextSettings?.accountId === cleanId) delete nextSettings.accountId
      const { managedAccountId: _ignored, ...rest } = project
      store.putProject({
        ...rest,
        ...(project.managedAccountId && project.managedAccountId !== cleanId
          ? { managedAccountId: project.managedAccountId }
          : {}),
        ...(nextSettings ? { settings: nextSettings } : {}),
      })
    }
  }

  for (const topic of store.listTopics()) {
    if (
      topic.managedAccountId === cleanId ||
      topic.settings?.managedAccountId === cleanId ||
      topic.settings?.accountId === cleanId
    ) {
      const nextSettings = { ...(topic.settings ?? {}) }
      if (nextSettings.managedAccountId === cleanId) delete nextSettings.managedAccountId
      if (nextSettings.accountId === cleanId) delete nextSettings.accountId
      const { managedAccountId: _ignored, ...rest } = topic
      store.putTopic({
        ...rest,
        ...(topic.managedAccountId && topic.managedAccountId !== cleanId
          ? { managedAccountId: topic.managedAccountId }
          : {}),
        settings: nextSettings,
      })
    }
  }
}

export function validateManagedAccountBinding(
  store: Store,
  hostDataDir: string,
  input: { accountKey: string; adapter: string; nodeId?: string },
): ManagedAccount {
  const id = stripManagedPrefix(input.accountKey)
  const acc = getManagedAccount(store, id)
  ensure(acc, '指定的托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')
  ensure(
    acc.adapter.toLowerCase() === input.adapter.toLowerCase(),
    `托管账号「${acc.name}」仅适用于 ${acc.adapter}，与当前工具 ${input.adapter} 不匹配`,
    409,
    'MANAGED_ACCOUNT_ADAPTER_MISMATCH',
  )
  if (input.nodeId && acc.nodes?.length) {
    ensure(
      acc.nodes.includes(input.nodeId),
      `托管账号「${acc.name}」未授权在当前机器使用`,
      403,
      'MANAGED_ACCOUNT_NODE_FORBIDDEN',
    )
  }
  ensure(
    hasAccountSecret(hostDataDir, acc.secretRef),
    `托管账号「${acc.name}」缺少已保存的密钥`,
    409,
    'MANAGED_ACCOUNT_SECRET_MISSING',
  )
  return acc
}

export type ResolveManagedAuthInput = {
  accountKey?: string | null
  adapter: string
  nodeId: string
  projectId?: string
  topicSettings?: Record<string, string>
  projectSettings?: Record<string, string>
}

export const isNativeOverride = (value: unknown): boolean => value === 'native' || value === '__native__'

export function resolveManagedAuth(
  store: Store,
  hostDataDir: string,
  input: ResolveManagedAuthInput,
): ResolvedManagedAuth | undefined {
  const explicitRaw =
    input.accountKey ??
    input.topicSettings?.managedAccountId ??
    input.topicSettings?.accountId
  if (isNativeOverride(explicitRaw)) return undefined

  let candidateId: string | undefined
  let explicit = false

  if (isManagedAccountId(explicitRaw)) {
    candidateId = stripManagedPrefix(explicitRaw)
    explicit = true
  } else {
    const proj = input.projectId ? store.getProject(input.projectId) : undefined
    const ownProjectRaw =
      input.projectSettings?.managedAccountId ??
      input.projectSettings?.accountId ??
      (input.projectId ? store.getMeta<ProjectLoginScope>('project-logins', input.projectId)?.managedAccountId : undefined) ??
      proj?.managedAccountId ??
      proj?.settings?.managedAccountId ??
      proj?.settings?.accountId
    if (isNativeOverride(ownProjectRaw)) return undefined

    let projectRaw = ownProjectRaw
    if (!projectRaw && proj?.parent) {
      const parent = store.getProject(proj.parent)
      if (parent && !parent.archived) {
        projectRaw =
          parent.managedAccountId ??
          parent.settings?.managedAccountId ??
          parent.settings?.accountId ??
          store.getMeta<ProjectLoginScope>('project-logins', parent.id)?.managedAccountId
      }
    }
    if (isNativeOverride(projectRaw)) return undefined
    if (isManagedAccountId(projectRaw)) {
      candidateId = stripManagedPrefix(projectRaw)
      explicit = true
    } else {
      const globalDefault = store.getMeta<string>('accounts', 'default')
      if (globalDefault?.startsWith(MANAGED_PREFERRED_PREFIX)) {
        candidateId = stripManagedPrefix(globalDefault)
        explicit = false
      }
    }
  }

  if (!candidateId) return undefined
  const acc = getManagedAccount(store, candidateId)
  if (!acc) {
    if (explicit) throw new Fault('指定的托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')
    return undefined
  }
  if (acc.adapter.toLowerCase() !== input.adapter.toLowerCase()) {
    if (explicit) {
      throw new Fault(
        `托管账号「${acc.name}」仅适用于 ${acc.adapter}，与当前工具 ${input.adapter} 不匹配`,
        409,
        'MANAGED_ACCOUNT_ADAPTER_MISMATCH',
      )
    }
    return undefined
  }
  if (acc.nodes?.length && !acc.nodes.includes(input.nodeId)) {
    if (explicit) {
      throw new Fault(`托管账号「${acc.name}」未授权在当前机器使用`, 403, 'MANAGED_ACCOUNT_NODE_FORBIDDEN')
    }
    return undefined
  }

  const secret = readAccountSecretSync(hostDataDir, acc.secretRef)
  if (!secret) {
    if (explicit) throw new Fault(`托管账号「${acc.name}」缺少有效密钥`, 409, 'MANAGED_ACCOUNT_SECRET_MISSING')
    return undefined
  }

  const api = acc.api ?? defaultManagedApi(acc.adapter, acc.providerUrl)
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([acc.id, acc.adapter, api, acc.authMode ?? '', acc.providerUrl ?? '', acc.models ?? [], secret]))
    .digest('hex')
    .slice(0, 16)

  const runtime: ManagedAuthRuntime = {
    id: acc.id,
    accountId: acc.id,
    adapter: acc.adapter,
    api,
    ...(acc.authMode ? { authMode: acc.authMode } : {}),
    ...(acc.providerUrl ? { providerUrl: acc.providerUrl } : {}),
    ...(acc.models?.length ? { models: acc.models } : {}),
    secret,
    fingerprint,
  }
  return runtime
}

export async function testManagedAccount(
  spec: ManagedAccountTestRequest,
  deps: { store?: Store; hostDataDir?: string; fetchImpl?: typeof fetch; lookupImpl?: ProbeLookupFn } = {},
): Promise<ManagedAccountTestResult> {
  const existing = spec.id && deps.store ? getManagedAccount(deps.store, spec.id) : undefined
  if (spec.id && deps.store) ensure(existing, '托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')
  return runManagedAccountProbe(spec, {
    ...deps,
    existing,
    saveStatus: deps.store ? (updated) => deps.store!.write(() => putManagedAccount(deps.store!, updated)) : undefined,
  })
}

export async function handleManagedAccountsRoute(
  hub: Hub,
  store: Store,
  dataDir: string,
  method: string,
  url: URL,
  body: any,
) {
  if (url.pathname === '/api/accounts/managed/test') {
    ensure(method === 'POST', '请求方法不支持', 405)
    return testManagedAccount((body ?? {}) as ManagedAccountTestRequest, { store, hostDataDir: dataDir })
  }
  if (method === 'GET') return { items: listManagedAccounts(store, dataDir) }
  if (method === 'DELETE' || (method === 'POST' && body?.remove === true)) {
    const id = required(url.searchParams.get('id') ?? body?.id, '托管账号编号')
    const existing = getManagedAccount(store, id)
    ensure(existing, '托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')
    const impact = getManagedAccountDeleteImpact(store, existing.id)
    await deleteAccountSecret(dataDir, existing.secretRef)
    store.write(() => deleteManagedAccountRefs(store, existing.id))
    hub.changed()
    return { ok: true, id: existing.id, impact }
  }

  ensure(method === 'POST', '请求方法不支持', 405)
  const existing = body.id ? getManagedAccount(store, required(body.id)) : undefined
  if (body.id) ensure(existing, '托管账号不存在', 404, 'MANAGED_ACCOUNT_NOT_FOUND')

  const id = existing?.id ?? `ma_${uid()}`
  const secretRef = existing?.secretRef ?? `acct_${uid()}`
  const adapter = required(body.adapter ?? existing?.adapter, '适配器', 64).trim()
  const name = required(body.name ?? existing?.name, '账号名称', 120).trim()
  const allowLan = Boolean(body.allowLan)
  const providerUrl =
    body.providerUrl !== undefined
      ? body.providerUrl
        ? existing &&
          typeof body.providerUrl === 'string' &&
          body.providerUrl.trim().replace(/\/+$/, '') === (existing.providerUrl ?? '')
          ? existing.providerUrl
          : sanitizeManagedProviderUrl(required(body.providerUrl, '接口地址', 2048), allowLan)
        : undefined
      : existing?.providerUrl
  const api = body.api !== undefined || !existing ? normalizeManagedApi(adapter, body.api, providerUrl) : existing.api
  const authMode = body.authMode !== undefined ? normalizeManagedAuthMode(body.authMode) : existing?.authMode
  const models =
    body.models !== undefined
      ? (() => {
          ensure(Array.isArray(body.models) && body.models.every((m: unknown) => typeof m === 'string'), '模型列表无效')
          const cleaned = [...new Set<string>(body.models.map((m: string) => m.trim()).filter(Boolean))]
          for (const m of cleaned) {
            ensure(SAFE_MANAGED_MODEL_RE.test(m), `模型名称格式无效：${m}`, 400, 'INVALID_MODEL_ID')
          }
          return cleaned
        })()
      : existing?.models
  const nodes =
    body.nodes !== undefined
      ? (ensure(Array.isArray(body.nodes) && body.nodes.every((n: unknown) => typeof n === 'string'), '授权机器列表无效'),
        [...new Set<string>(body.nodes.map((n: string) => n.trim()).filter(Boolean))])
      : existing?.nodes

  const rawSecret =
    typeof body.apiKey === 'string' ? body.apiKey : typeof body.secret === 'string' ? body.secret : undefined
  const freshSecret = rawSecret && rawSecret.trim() ? rawSecret.trim() : undefined
  ensure(existing || freshSecret, '请提供 API Key')
  if (existing && !freshSecret) {
    const existingAdapter = existing.adapter.trim().toLowerCase()
    const existingApi = existing.api ?? defaultManagedApi(existingAdapter, existing.providerUrl)
    const existingAuthMode = effectiveManagedAuthMode(existingAdapter, existing.authMode)
    const nextAuthMode = effectiveManagedAuthMode(adapter, authMode)
    const endpointChanged =
      adapter.toLowerCase() !== existingAdapter ||
      (providerUrl ?? '') !== (existing.providerUrl ?? '') ||
      api !== existingApi ||
      nextAuthMode !== existingAuthMode
    ensure(!endpointChanged, '修改接口地址、协议或鉴权方式时必须重新提供 API Key', 400, 'API_KEY_REQUIRED')
  }

  let preview = existing?.preview
  let wroteNew = false
  if (freshSecret) {
    await writeAccountSecret(dataDir, secretRef, freshSecret)
    preview = maskSecretPreview(freshSecret)
    wroteNew = !existing
  }

  const now = Date.now()
  const record: ManagedAccount = {
    id,
    name,
    adapter,
    ...(api ? { api } : {}),
    ...(authMode ? { authMode } : {}),
    ...(providerUrl ? { providerUrl } : {}),
    ...(models?.length ? { models } : {}),
    ...(nodes?.length ? { nodes } : {}),
    secretRef,
    hasSecret: hasAccountSecret(dataDir, secretRef),
    ...(preview ? { preview } : {}),
    ...(existing?.lastTestedAt ? { lastTestedAt: existing.lastTestedAt } : {}),
    ...(existing?.lastTestOk !== undefined ? { lastTestOk: existing.lastTestOk } : {}),
    ...(existing?.lastTestError ? { lastTestError: existing.lastTestError } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  try {
    store.write(() => {
      putManagedAccount(store, record)
      const prefKey = `${MANAGED_PREFERRED_PREFIX}${record.id}`
      const current = store.getMeta<string>('accounts', 'default')
      if (body.preferred === true) store.putMeta('accounts', 'default', prefKey)
      else if (body.preferred === false && current === prefKey) store.removeMeta('accounts', 'default')
    })
  } catch (err) {
    if (wroteNew) await deleteAccountSecret(dataDir, secretRef).catch(() => {})
    throw err
  }
  hub.changed()
  return record
}
