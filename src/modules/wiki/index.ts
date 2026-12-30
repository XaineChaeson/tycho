import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Project } from '../../contracts/api.ts'
import { Fault, ensure, required, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Route } from '../../host/server.ts'
import type { Store } from '../../store/store.ts'
import {
  computeEffectiveAccess,
  computePageAudience,
  extractVaultFolders,
  formatResidentWikiBundle,
  MAX_RESIDENT_INLINE_BYTES,
  type EffectiveVaultAccess,
  type PageAudienceProject,
  type ResidentWikiContext,
  type VaultFolderEntry,
} from './access.ts'
import {
  allowedCloneRoots, checkout, commitChangedFiles, dirty, exclusive, historyWithFiles,
  initialize, location, move, pageUpdatedTimes, push, remove, revertCommitFiles, save,
  snapshot, sync, verifyCommit, type Vault,
} from './git.ts'
import {
  allProjectsReadPrefixes, canReadPath, canWritePath, change, describe, lintPages, markdown, normalizePrefix,
  sha, summary, visible, type AccessPolicy, type LintIssue, type Page,
} from './pages.ts'

export {
  extractVaultFolders,
  MAX_RESIDENT_INLINE_BYTES,
  type EffectiveVaultAccess,
  type PageAudienceProject,
  type ResidentWikiContext,
  type VaultFolderEntry,
}

export const DEFAULT_VAULT_ID = 'default'
const GRANT_NS = 'wiki-grant'
const PINNED_NS = 'wiki-pinned'

export type WikiGrant = {
  vaultId: string; projectId: string; readPrefixes?: string[]; unrestrictedRead?: boolean
  writePrefixes?: string[]; pinnedCommit?: string
}
type VaultMeta = { defaultAccess?: string; defaultPathPrefixes?: string[] }
export type LintReport = { vault_id: string; commit: string; scanned: number; ok: boolean; issues: LintIssue[] }
export type ResidentPageReceipt = {
  vault_id: string; path: string; page_id: string; title: string; cite: string; commit: string; blob: string
  pinned: boolean; content: string; body: string; content_sha256: string
  receipt: { sha256: string; commit: string; blob: string; cite: string; read_at: number; bytes: number }
}

const str = { type: 'string' }, num = { type: 'integer' }, bool = { type: 'boolean' }
const filters = { vault_id: str, path_prefix: str, include_deprecated: bool }
const schema = (name: string, description: string, properties: object, req: string[] = []) => ({
  name, description, inputSchema: { type: 'object', properties, required: req, additionalProperties: false },
})

export const tools = [
  schema('list_wiki', '列出本项目可用的知识库和 Markdown 页面。返回带 Git 版本的引用。', filters),
  schema('search_wiki', '按标题、路径、摘要和正文检索本项目可见的页面。', { ...filters, query: str, limit: num, loading: str }, ['query']),
  schema('read_wiki', '读取引用 wiki:<库编号>/<路径或页面编号>[@提交号]，附更新所需版本和人工锁定段落。', { cite: str }, ['cite']),
  schema('write_wiki', '仅按本次用户请求保存项目资料。新建使用 write_path_prefixes。更新前先 read_wiki，传回 base_content_sha256。保留人工锁定段落。', {
    vault_id: str, path: str, content: str, rationale: str, action: { enum: ['upsert', 'deprecate'] },
    superseded_by: str, base_content_sha256: str, base_mutation_version: num, base_blob: str, base_commit: str,
  }, ['path', 'rationale']),
]

const grantKey = (vaultId: string, projectId: string) => `${vaultId}:${projectId}`
export const getGrant = (store: Store, vaultId: string, projectId: string) =>
  store.getMeta<WikiGrant>(GRANT_NS, grantKey(vaultId, projectId))

function parsePrefixes(value: unknown, label: string): string[] {
  ensure(Array.isArray(value) && value.length <= 200, `${label}列表无效`)
  return [...new Set(value.map((item) => normalizePrefix(String(item))))]
}

function projectNarrowPrefixes(store: Store, project: Project): string[] | undefined {
  const prop = (project as Record<string, unknown>).wikiPrefixes
  if (Array.isArray(prop)) return parsePrefixes(prop, '子项目前缀')
  const lead = store.getMeta<{ wiki_prefixes?: unknown }>('lead-meta', project.id)
  if (Array.isArray(lead?.wiki_prefixes)) return parsePrefixes(lead.wiki_prefixes, '子项目前缀')
  const raw = project.settings?.wikiPrefixes
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return []
  return parsePrefixes(trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split(',').map((s) => s.trim()).filter(Boolean), '子项目前缀')
}

const hasDirectAccess = (store: Store, vault: Vault, projectId: string) =>
  vault.projects.includes(projectId) || Boolean(getGrant(store, vault.id, projectId))

function resolvePolicy(hub: Hub, vault: Vault, projectId: string): AccessPolicy {
  const project = hub.store.needProject(projectId)
  const grant = getGrant(hub.store, vault.id, project.id)
  const narrowPrefixes = projectNarrowPrefixes(hub.store, project)
  const parent = project.parent ? hub.store.getProject(project.parent) : undefined
  if (parent && !parent.archived && hasDirectAccess(hub.store, vault, parent.id)) {
    const parentPolicy = resolvePolicy(hub, vault, parent.id)
    return {
      project: project.id, ownerProjects: [project.id, parent.id],
      readPrefixes: grant?.readPrefixes, writePrefixes: grant?.writePrefixes, narrowPrefixes,
      pinnedCommit: parentPolicy.pinnedCommit ?? grant?.pinnedCommit, parent: parentPolicy,
    }
  }
  const vaultMeta = hub.store.getMeta<VaultMeta>('wiki-vault-meta', vault.id)
  const readPrefixes =
    grant?.readPrefixes !== undefined
      ? grant.readPrefixes
      : !grant?.unrestrictedRead && vaultMeta?.defaultAccess === 'all_projects' && Array.isArray(vaultMeta.defaultPathPrefixes)
        ? allProjectsReadPrefixes(vaultMeta.defaultPathPrefixes, project.id)
        : undefined
  return {
    project: project.id, ownerProjects: [project.id],
    readPrefixes, writePrefixes: grant?.writePrefixes, narrowPrefixes,
    pinnedCommit: grant?.pinnedCommit,
  }
}

const resolveStore = (hubOrStore: Hub | Store): Store => ('store' in hubOrStore ? hubOrStore.store : hubOrStore)

export function vaultAccessible(hubOrStore: Hub | Store, vault: Vault, projectId: string): boolean {
  const store = resolveStore(hubOrStore)
  const project = store.getProject(projectId)
  if (!project) return false
  if (hasDirectAccess(store, vault, project.id)) return true
  const parent = project.parent ? store.getProject(project.parent) : undefined
  return Boolean(parent && !parent.archived && hasDirectAccess(store, vault, parent.id))
}

export function hasAccessibleVault(hubOrStore: Hub | Store, projectId: string): boolean {
  const store = resolveStore(hubOrStore)
  return store.listVaults<Vault>().some((v) => vaultAccessible(store, v, projectId))
}

function listVaults(hub: Hub, project?: string, vaultId?: string): Vault[] {
  if (project) hub.store.needProject(project)
  return hub.store.listVaults<Vault>().filter((v) => (!vaultId || v.id === vaultId) && (!project || vaultAccessible(hub, v, project)))
}

function oneVault(hub: Hub, project?: string, vaultId?: string): Vault {
  const matches = listVaults(hub, project, vaultId)
  ensure(matches.length, '请先在知识与技能中连接该项目的知识库。', 404)
  ensure(matches.length === 1, '请指定知识库编号。')
  return matches[0]
}

function verifyUnchanged(hub: Hub, vault: Vault, project: string, policy: AccessPolicy): void {
  const latest = oneVault(hub, project, vault.id)
  ensure(JSON.stringify(latest) === JSON.stringify(vault) && JSON.stringify(resolvePolicy(hub, latest, project)) === JSON.stringify(policy), '知识库绑定或授权已变化。', 409)
}

async function resolveBaseCommit(dir: string, vault: Vault, policy: AccessPolicy): Promise<string> {
  const headCommit = await checkout(dir, vault)
  return policy.pinnedCommit ? verifyCommit(dir, policy.pinnedCommit) : headCommit
}

function pageSet(vault: Vault, policy: AccessPolicy, snap: Awaited<ReturnType<typeof snapshot>>) {
  return snap.pages.flatMap((file) => {
    if (!canReadPath(vault, policy, file.path)) return []
    const page = describe(file, snap.commit, vault)
    return visible(page, vault, policy) ? [page] : []
  })
}

const formatPrefix = (p: string) => (/\.md$/i.test(p) ? p : `${p}/`)
const probePath = (p: string) => (/\.md$/i.test(p) ? p : `${p}/_probe.md`)

function effectiveWritePrefixes(vault: Vault, policy: AccessPolicy): string[] {
  if (policy.pinnedCommit) return []
  const base = policy.writePrefixes ?? policy.parent?.writePrefixes ?? (vault.writePrefixes ?? [])
  const candidates = policy.narrowPrefixes !== undefined ? policy.narrowPrefixes : base
  return [...new Set(candidates.filter((p) => canWritePath(vault, policy, probePath(p), false)).map(formatPrefix))]
}

function effectiveAccessForVault(hub: Hub, vault: Vault): Record<string, EffectiveVaultAccess> {
  const hasGrant = (store: Store, vaultId: string, projectId: string) => Boolean(getGrant(store, vaultId, projectId))
  return computeEffectiveAccess(hub, vault, { hasDirectAccess, hasGrant, resolvePolicy })
}

async function vaultFoldersSafe(hub: Hub, vault: Vault): Promise<VaultFolderEntry[]> {
  try { const dir = location(hub, vault.id); return extractVaultFolders((await snapshot(dir, await checkout(dir, vault))).pages) }
  catch { return [] }
}

function vaultGrantsMap(store: Store, vaultId: string): Record<string, WikiGrant> {
  const rows = store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ?').all(GRANT_NS, vaultId) as Array<{ value_json: string }>
  return Object.fromEntries(rows.map((r) => { const g = JSON.parse(r.value_json) as WikiGrant; return [g.projectId, g] }))
}

export async function ensureDefaultVault(hub: Hub, opts?: string | { id?: string; name?: string; projects?: string[] }): Promise<Vault> {
  const cfg = typeof opts === 'string' ? { projects: [opts] } : (opts ?? {})
  const id = cfg.id ?? DEFAULT_VAULT_ID, dir = location(hub, id)
  return exclusive(dir, async () => {
    const existing = hub.store.listVaults<Vault>().find((v) => v.id === id)
    const addProjects = cfg.projects ? cfg.projects.map((p) => hub.store.needProject(required(p)).id) : undefined
    if (!existsSync(join(dir, '.git'))) await initialize(dir, undefined, existing?.branch ?? 'main')
    if (existing) {
      return addProjects?.some((p) => !existing.projects.includes(p))
        ? hub.store.putVault({ ...existing, projects: [...new Set([...existing.projects, ...addProjects])] })
        : existing
    }
    const projects = addProjects ?? hub.store.listProjects().filter((p) => !p.archived).map((p) => p.id)
    return hub.store.putVault({ id, name: cfg.name?.trim() || '默认知识库', branch: 'main', projects })
  })
}

export async function resetGrant(
  hub: Hub,
  input: { vault_id: string; project: string },
): Promise<{ reset: true; vaultId: string; projectId: string; inherited: boolean }> {
  const vault = oneVault(hub, undefined, required(input.vault_id, '知识库编号'))
  const project = hub.store.needProject(required(input.project, '项目编号'))
  const dir = location(hub, vault.id)
  return exclusive(dir, async () => {
    const parent = project.parent ? hub.store.getProject(project.parent) : undefined
    const parentHas = Boolean(parent && !parent.archived && hasDirectAccess(hub.store, vault, parent.id))
    hub.store.write(() => {
      hub.store.removeMeta(GRANT_NS, grantKey(vault.id, project.id))
      if (parentHas && vault.projects.includes(project.id)) {
        hub.store.putVault({ ...vault, projects: vault.projects.filter((id) => id !== project.id) })
      }
      const leadMeta = hub.store.getMeta<Record<string, unknown>>('lead-meta', project.id)
      if (leadMeta && Object.hasOwn(leadMeta, 'wiki_prefixes')) {
        const { wiki_prefixes: _drop, ...rest } = leadMeta
        hub.store.putMeta('lead-meta', project.id, rest, project.parent ?? project.id)
      }
    })
    return { reset: true as const, vaultId: vault.id, projectId: project.id, inherited: parentHas }
  })
}

export async function setGrant(
  hub: Hub,
  input: { vault_id: string; project: string; readPrefixes?: string[] | null; writePrefixes?: string[] | null; pinnedCommit?: string | null },
): Promise<WikiGrant> {
  const vault = oneVault(hub, undefined, required(input.vault_id, '知识库编号'))
  const project = hub.store.needProject(required(input.project, '项目编号'))
  const dir = location(hub, vault.id)
  return exclusive(dir, async () => {
    const prev = getGrant(hub.store, vault.id, project.id)
    const next: WikiGrant = { ...prev, vaultId: vault.id, projectId: project.id }
    if (input.readPrefixes !== undefined) {
      if (input.readPrefixes === null) { delete next.readPrefixes; next.unrestrictedRead = true }
      else { next.readPrefixes = parsePrefixes(input.readPrefixes, '读取前缀'); delete next.unrestrictedRead }
    }
    if (input.writePrefixes !== undefined) {
      if (input.writePrefixes === null) delete next.writePrefixes
      else next.writePrefixes = parsePrefixes(input.writePrefixes, '写入前缀')
    }
    if (next.readPrefixes?.length && next.writePrefixes?.length) {
      next.readPrefixes = [...new Set([...next.readPrefixes, ...next.writePrefixes])]
    }
    if (input.pinnedCommit !== undefined) {
      if (input.pinnedCommit === null || (typeof input.pinnedCommit === 'string' && !input.pinnedCommit.trim())) {
        delete next.pinnedCommit
      } else {
        await checkout(dir, vault)
        next.pinnedCommit = await verifyCommit(dir, required(input.pinnedCommit, '固定提交号', 128).trim())
      }
    }
    const parentHas = Boolean(project.parent && !hub.store.getProject(project.parent)?.archived && hasDirectAccess(hub.store, vault, project.parent))
    hub.store.write(() => {
      if (!vault.projects.includes(project.id) && !parentHas) hub.store.putVault({ ...vault, projects: [...vault.projects, project.id] })
      hub.store.putMeta(GRANT_NS, grantKey(vault.id, project.id), next, vault.id)
    })
    return next
  })
}

function linksToPage(candidate: Page, target: Page): boolean {
  if (candidate.path === target.path) return false
  const stem = target.path.replace(/\.md$/i, '')
  return candidate.links.some((link) => {
    const norm = link.replace(/\.md$/i, '')
    return link === target.path || link === target.page_id || norm === stem || link === target.title
  })
}

function resolvePageTarget(q: URLSearchParams) {
  const rawCite = q.get('cite')
  if (rawCite) {
    const m = /^wiki:([^/]+)\/(.+?)(?:@([0-9a-f]{40}|[0-9a-f]{64}))?$/.exec(required(rawCite, '页面引用'))
    ensure(m, '请使用 wiki:库编号/页面路径 的引用。')
    const revision = m[3] || q.get('commit') || undefined
    return {
      vaultId: m[1]!,
      ref: m[2]!,
      revision,
      cite: revision ? `wiki:${m[1]}/${m[2]}@${revision}` : `wiki:${m[1]}/${m[2]}`,
    }
  }
  const vaultId = required(q.get('vault_id'), '知识库编号')
  const ref = required(q.get('path'), '页面路径', 500)
  const revision = q.get('commit') || undefined
  return {
    vaultId,
    ref,
    revision,
    cite: revision ? `wiki:${vaultId}/${ref}@${revision}` : `wiki:${vaultId}/${ref}`,
  }
}

function resolveCommitTitle(args: Record<string, unknown>, manual: boolean, fallback: () => string): string {
  if (!manual) return required(args.rationale, '提交说明', 512).replace(/[\r\n]+/g, ' ')
  if (args.rationale !== undefined && args.rationale !== null) {
    const raw = typeof args.rationale === 'string' ? args.rationale : required(args.rationale, '提交说明', 512)
    const trimmed = raw.trim()
    if (trimmed) return required(trimmed, '提交说明', 512).replace(/[\r\n]+/g, ' ')
  }
  return fallback().replace(/[\r\n]+/g, ' ').slice(0, 512)
}

function verifyOptionalOptimisticBase(body: Record<string, unknown>, before: Page, msg: string) {
  const checks = [
    ['base_content_sha256', before.content_sha256],
    ['base_blob', before.blob],
    ['base_mutation_version', before.mutation_version],
    ['base_commit', before.commit],
  ] as const
  const provided = checks.filter(([k]) => body[k] != null)
  ensure(provided.every(([k, expected]) => body[k] === expected), msg, 409)
}

function scorePageSearch(page: Page, terms: string[]): number {
  const titleText = [page.title, page.path, page.summary, ...(page.tags ?? []), page.search_phrases]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  const bodyText = page.body.toLowerCase()
  return terms.reduce((n, t) => n + (titleText.includes(t) ? 4 : bodyText.includes(t) ? 1 : 0), 0)
}

async function readPage(hub: Hub, project: string, cite: string, manual: boolean) {
  const match = /^wiki:([^/]+)\/(.+?)(?:@([0-9a-f]{40}|[0-9a-f]{64}))?$/.exec(required(cite, '页面引用'))
  ensure(match, '请使用 wiki:库编号/页面路径 的引用。')
  const [, vaultId, ref, revision] = match
  const vault = oneVault(hub, project, vaultId), policy = resolvePolicy(hub, vault, project), dir = location(hub, vault.id)
  const snap = await snapshot(dir, await resolveBaseCommit(dir, vault, policy), revision)
  const pages = pageSet(vault, policy, snap)
  const exact = pages.find((p) => p.path === ref)
  const matches = exact ? [exact] : pages.filter((p) => p.page_id === ref)
  ensure(matches.length === 1, '未找到页面，或页面编号重复。请使用完整路径。', 404)
  const page = matches[0], raw = snap.pages.find((f) => f.path === page.path)!
  const backlinks = pages.filter((p) => linksToPage(p, page)).map(summary)
  verifyUnchanged(hub, vault, project, policy)
  if (!manual) return { ...page, backlinks }
  const updatedAt = (await pageUpdatedTimes(dir, snap.commit)).get(page.path)
  const audienceProjects =
    page.always_load || page.loading === 'resident'
      ? computePageAudience(hub, vault, page, effectiveAccessForVault(hub, vault), resolvePolicy)
      : undefined
  return {
    ...page,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(audienceProjects ? { audienceProjects } : {}),
    backlinks,
    content: raw.content,
  }
}

async function readVaultPage(hub: Hub, vaultId: string, ref: string, revision?: string) {
  const vault = oneVault(hub, undefined, vaultId), dir = location(hub, vault.id)
  const headCommit = await checkout(dir, vault)
  const snap = await snapshot(dir, headCommit, revision)
  const pages = snap.pages.map((file) => describe(file, snap.commit, vault))
  const exact = pages.find((p) => p.path === ref)
  const matches = exact ? [exact] : pages.filter((p) => p.page_id === ref)
  ensure(matches.length === 1, '未找到页面，或页面编号重复。请使用完整路径。', 404)
  const page = matches[0], raw = snap.pages.find((f) => f.path === page.path)!
  const backlinks = pages.filter((p) => linksToPage(p, page)).map(summary)
  const updatedAt = (await pageUpdatedTimes(dir, snap.commit)).get(page.path)
  const audienceProjects =
    page.always_load || page.loading === 'resident'
      ? computePageAudience(hub, vault, page, effectiveAccessForVault(hub, vault), resolvePolicy)
      : undefined
  return {
    ...page,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(audienceProjects ? { audienceProjects } : {}),
    backlinks,
    content: raw.content,
  }
}

async function writePage(hub: Hub, project: string | undefined, args: any, manual: boolean) {
  if (!manual) required(project, '项目')
  const vault = oneVault(hub, project, project ? args.vault_id : required(args.vault_id, '知识库编号'))
  const policy = project ? resolvePolicy(hub, vault, project) : undefined
  if (policy) ensure(!policy.pinnedCommit, '知识库已锁定固定提交（VAULT_PINNED_READONLY），禁止写入。', 403, 'VAULT_PINNED_READONLY')
  const dir = location(hub, vault.id), path = markdown(args.path)
  if (!manual) required(args.rationale, '提交说明', 512)
  if (policy) ensure(canWritePath(vault, policy, path, manual), '请在本项目目录或已授权的写入目录中写入。', 403)
  return exclusive(dir, async () => {
    const snap = await snapshot(dir, await checkout(dir, vault))
    const old = snap.pages.find((f) => f.path === path)
    ensure(old || !snap.pages.some((f) => f.path.toLowerCase() === path.toLowerCase()), '已有大小写不同的同名页面。', 409)
    const before = old ? describe(old, snap.commit, vault) : undefined
    if (policy) ensure(!before || visible(before, vault, policy), '当前项目无此页面的访问权限。', 403)
    const content = change(project ?? '', old, before, args, manual)
    const nextPage = describe({ path, blob: '', content }, snap.commit, vault)
    if (policy && project) {
      ensure(visible(nextPage, vault, policy), '保存后本项目无法访问该页面。')
      verifyUnchanged(hub, vault, project, policy)
    }
    const title = resolveCommitTitle(
      args,
      manual,
      () => `${args.action === 'deprecate' ? '废弃' : old ? '更新' : '创建'} ${nextPage.title}`,
    )
    const saved = old?.content === content ? { commit: snap.commit, blob: old.blob } : await save(dir, snap.commit, path, content, title)
    return { mode: 'committed', ...summary(describe({ path, content, blob: saved.blob }, saved.commit, vault)), blob: saved.blob }
  })
}

async function deletePage(hub: Hub, body: any) {
  const project = typeof body.project === 'string' && body.project.trim() ? body.project.trim() : undefined
  const vault = oneVault(hub, project, required(body.vault_id, '知识库编号'))
  const policy = project ? resolvePolicy(hub, vault, project) : undefined
  if (policy) ensure(!policy.pinnedCommit, '知识库已锁定固定提交（VAULT_PINNED_READONLY），禁止写入。', 403, 'VAULT_PINNED_READONLY')
  const path = markdown(body.path)
  if (policy) ensure(canWritePath(vault, policy, path, true), '当前项目无权删除该页面。', 403)
  const dir = location(hub, vault.id)
  return exclusive(dir, async () => {
    const snap = await snapshot(dir, await checkout(dir, vault))
    const old = snap.pages.find((f) => f.path === path)
    ensure(old, '未找到要删除的页面。', 404, 'NOT_FOUND')
    const before = describe(old, snap.commit, vault)
    if (policy) ensure(visible(before, vault, policy), '当前项目无此页面的访问权限。', 403)
    verifyOptionalOptimisticBase(body, before, '原页面已发生变化，请刷新后再删除。')
    if (policy && project) verifyUnchanged(hub, vault, project, policy)
    const title = resolveCommitTitle(body, true, () => `删除 ${before.title}`)
    const removed = await remove(dir, snap.commit, path, title)
    return { mode: 'deleted', commit: removed.commit, path }
  })
}

async function movePage(hub: Hub, body: any) {
  const project = typeof body.project === 'string' && body.project.trim() ? body.project.trim() : undefined
  const vault = oneVault(hub, project, required(body.vault_id, '知识库编号'))
  const policy = project ? resolvePolicy(hub, vault, project) : undefined
  if (policy) ensure(!policy.pinnedCommit, '知识库已锁定固定提交（VAULT_PINNED_READONLY），禁止写入。', 403, 'VAULT_PINNED_READONLY')
  const fromPath = markdown(body.from_path), toPath = markdown(body.to_path)
  ensure(fromPath !== toPath, '源路径与目标路径相同。', 400)
  if (policy) {
    ensure(
      canWritePath(vault, policy, fromPath, true) && canWritePath(vault, policy, toPath, true),
      '当前项目无权移动该页面到目标路径。',
      403,
    )
  }
  const dir = location(hub, vault.id)
  return exclusive(dir, async () => {
    const snap = await snapshot(dir, await checkout(dir, vault))
    const old = snap.pages.find((f) => f.path === fromPath)
    ensure(old, '未找到要移动的页面。', 404, 'NOT_FOUND')
    const before = describe(old, snap.commit, vault)
    if (policy) ensure(visible(before, vault, policy), '当前项目无此页面的访问权限。', 403)
    ensure(
      !snap.pages.some((f) => f.path !== fromPath && f.path.toLowerCase() === toPath.toLowerCase()),
      '目标路径已存在同名页面（含大小写冲突）。',
      409,
    )
    verifyOptionalOptimisticBase(body, before, '原页面已发生变化，请刷新后再移动。')
    const nextContent = body.content !== undefined ? required(body.content, 'Markdown 正文', 1_900_000) : undefined
    const describedNext = describe({ path: toPath, blob: old.blob, content: nextContent ?? old.content }, snap.commit, vault)
    if (policy && project) {
      ensure(visible(describedNext, vault, policy), '移动后本项目无法访问该页面。')
      verifyUnchanged(hub, vault, project, policy)
    }
    const title = resolveCommitTitle(body, true, () => `移动 ${fromPath} -> ${toPath}`)
    const moved = await move(dir, snap.commit, fromPath, toPath, title, nextContent)
    return { mode: 'moved', commit: moved.commit, from_path: fromPath, to_path: toPath, blob: moved.blob }
  })
}

async function listVaultFirstPages(
  hub: Hub,
  params: { vault_id?: string; path_prefix?: string; query?: string; loading?: string; include_deprecated?: boolean; limit?: number },
) {
  const query = params.query?.trim() || ''
  const terms = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : []
  const vaults = []
  const entries: Array<{ page: Page; updated_at?: string }> = []
  for (const vault of listVaults(hub, undefined, params.vault_id)) {
    const dir = location(hub, vault.id)
    const snap = await snapshot(dir, await checkout(dir, vault))
    const updatedMap = await pageUpdatedTimes(dir, snap.commit)
    const found = snap.pages
      .map((file) => describe(file, snap.commit, vault))
      .filter((p) =>
        (!params.path_prefix || p.path.startsWith(params.path_prefix)) &&
        (!params.loading || p.loading === params.loading) &&
        (params.include_deprecated === true || p.status !== 'deprecated'))
    vaults.push({
      id: vault.id,
      name: vault.name,
      branch: vault.branch,
      ...(vault.remote ? { remote: vault.remote } : {}),
      commit: snap.commit,
      count: found.length,
      projects: vault.projects,
      grants: vaultGrantsMap(hub.store, vault.id),
      effectiveAccess: effectiveAccessForVault(hub, vault),
      folders: extractVaultFolders(snap.pages),
    })
    for (const page of found) entries.push({ page, updated_at: updatedMap.get(page.path) })
  }
  const toSummary = ({ page, updated_at }: { page: Page; updated_at?: string }) => ({
    ...summary(page),
    ...(updated_at ? { updated_at } : {}),
  })
  if (!terms.length) return { vaults, pages: entries.map(toSummary) }
  const matches = entries
    .map((entry) => ({ score: scorePageSearch(entry.page, terms), entry }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
  const limit = Number.isInteger(params.limit) ? Math.max(1, Math.min(100, params.limit!)) : 50
  return { total: matches.length, items: matches.slice(0, limit).map((r) => toSummary(r.entry)) }
}

export async function lint(hub: Hub, vaultId: string, opts?: { project?: string; now?: number }): Promise<LintReport> {
  const vault = oneVault(hub, opts?.project, required(vaultId, '知识库编号')), dir = location(hub, vault.id)
  const policy = opts?.project ? resolvePolicy(hub, vault, opts.project) : undefined
  const snap = await snapshot(dir, policy ? await resolveBaseCommit(dir, vault, policy) : await checkout(dir, vault))
  const rawByPath = new Map(snap.pages.map((f) => [f.path, f.content]))
  const allPages = snap.pages.map((f) => describe(f, snap.commit, vault))
  const targetPages = policy ? allPages.filter((p) => visible(p, vault, policy)) : allPages
  const issues = lintPages(targetPages, allPages, rawByPath, opts?.now)
  return { vault_id: vault.id, commit: snap.commit, scanned: targetPages.length, ok: issues.length === 0, issues }
}

export async function residentPages(hub: Hub, projectId: string, opts?: { vaultId?: string }) {
  const project = hub.store.needProject(required(projectId, '项目编号')), readAt = Date.now()
  const items: ResidentPageReceipt[] = []
  for (const vault of listVaults(hub, project.id, opts?.vaultId)) {
    const policy = resolvePolicy(hub, vault, project.id), dir = location(hub, vault.id)
    const snap = await snapshot(dir, await resolveBaseCommit(dir, vault, policy))
    const pinnedPaths = new Set([
      ...(hub.store.getMeta<string[]>(PINNED_NS, `${project.id}:${vault.id}`) ?? []),
      ...(project.parent ? (hub.store.getMeta<string[]>(PINNED_NS, `${project.parent}:${vault.id}`) ?? []) : []),
    ])
    const rawByPath = new Map(snap.pages.map((f) => [f.path, f.content]))
    for (const p of pageSet(vault, policy, snap)) {
      if (p.status === 'deprecated' || (p.loading !== 'resident' && !pinnedPaths.has(p.path))) continue
      const content = rawByPath.get(p.path) ?? p.body
      items.push({
        vault_id: vault.id, path: p.path, page_id: p.page_id, title: p.title, cite: p.cite, commit: p.commit,
        blob: p.blob, pinned: Boolean(policy.pinnedCommit), content, body: p.body, content_sha256: p.content_sha256,
        receipt: { sha256: p.content_sha256, commit: p.commit, blob: p.blob, cite: p.cite, read_at: readAt, bytes: Buffer.byteLength(content, 'utf8') },
      })
    }
    verifyUnchanged(hub, vault, project.id, policy)
  }
  return { project_id: project.id, read_at: readAt, bundle_sha256: sha(items.map((p) => `${p.cite}:${p.content_sha256}`).sort().join('\n')), pages: items }
}

export async function buildResidentWikiContext(hub: Hub, projectId: string): Promise<ResidentWikiContext | null> {
  const res = await residentPages(hub, projectId)
  return formatResidentWikiBundle(res.bundle_sha256, res.pages)
}

export async function tool(hub: Hub, project: string, name: string, args: any): Promise<unknown> {
  required(project, '项目')
  const params = args ?? {}
  if (name === 'read_wiki') return readPage(hub, project, params.cite, false)
  if (name === 'write_wiki') return writePage(hub, project, params, false)
  ensure(name === 'list_wiki' || name === 'search_wiki', '未知的知识库操作')
  const terms = name === 'search_wiki' ? required(params.query, '关键词', 300).toLowerCase().trim().split(/\s+/) : []
  const projectObj = hub.store.needProject(project)
  const pinnedByVault = new Map<string, Set<string>>()
  const vaults = [], pages: Page[] = []
  for (const vault of listVaults(hub, project, params.vault_id)) {
    const policy = resolvePolicy(hub, vault, project), dir = location(hub, vault.id)
    const snap = await snapshot(dir, await resolveBaseCommit(dir, vault, policy))
    const pinnedPaths = new Set([
      ...(hub.store.getMeta<string[]>(PINNED_NS, `${projectObj.id}:${vault.id}`) ?? []),
      ...(projectObj.parent ? (hub.store.getMeta<string[]>(PINNED_NS, `${projectObj.parent}:${vault.id}`) ?? []) : []),
    ])
    pinnedByVault.set(vault.id, pinnedPaths)
    const found = pageSet(vault, policy, snap).filter((p) =>
      (!params.path_prefix || p.path.startsWith(params.path_prefix)) &&
      (!params.loading || p.loading === params.loading) &&
      (params.include_deprecated === true || p.status !== 'deprecated'))
    verifyUnchanged(hub, vault, project, policy)
    vaults.push({ id: vault.id, name: vault.name, commit: snap.commit, count: found.length, pinned_commit: policy.pinnedCommit, write_path_prefixes: effectiveWritePrefixes(vault, policy) })
    pages.push(...found)
  }
  if (!terms.length) {
    return {
      project_id: project,
      vaults,
      pages: pages.map(summary),
      resident: pages
        .filter((p) => p.status !== 'deprecated' && (p.loading === 'resident' || pinnedByVault.get(p.vault_id)?.has(p.path)))
        .map((p) => ({ ...summary(p), content_sha256: p.content_sha256 })),
    }
  }
  const matches = pages
    .map((page) => ({ score: scorePageSearch(page, terms), page }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
  const count = Number.isInteger(params.limit) ? Math.max(1, Math.min(50, params.limit)) : 12
  return { total: matches.length, items: matches.slice(0, count).map((r) => summary(r.page)) }
}

function validateProjects(hub: Hub, value: unknown): string[] {
  ensure(Array.isArray(value), '项目列表无效。')
  return [...new Set(value.map((id) => hub.store.needProject(required(id)).id))]
}

async function revertAction(hub: Hub, body: any) {
  const project = typeof body.project === 'string' && body.project.trim() ? body.project.trim() : undefined
  const vault = oneVault(hub, project, required(body.vault_id, '知识库编号'))
  const policy = project ? resolvePolicy(hub, vault, project) : undefined
  if (policy) ensure(!policy.pinnedCommit, '知识库已锁定固定提交（VAULT_PINNED_READONLY），禁止写入。', 403, 'VAULT_PINNED_READONLY')
  const targetCommit = required(body.commit, '提交号', 128).trim(), dir = location(hub, vault.id)
  const title = resolveCommitTitle(body, true, () => `回退至 ${targetCommit.slice(0, 9)}`)
  return exclusive(dir, async () => {
    const headCommit = await checkout(dir, vault)
    if (body.path) {
      const path = markdown(body.path)
      if (policy) ensure(canWritePath(vault, policy, path, true), '当前项目无权回退该路径。', 403)
      const oldSnap = await snapshot(dir, headCommit, targetCommit), oldBlob = oldSnap.pages.find((f) => f.path === path)
      ensure(oldBlob, '目标提交中不存在该页面。', 404)
      if (policy && project) {
        ensure(visible(describe(oldBlob, oldSnap.commit, vault), vault, policy), '当前项目无此页面的访问权限。', 403)
        verifyUnchanged(hub, vault, project, policy)
      }
      const saved = await save(dir, headCommit, path, oldBlob.content, title)
      return { mode: 'reverted', commit: saved.commit, restoredFrom: oldSnap.commit, path, blob: saved.blob }
    }
    const { parent, files } = await commitChangedFiles(dir, targetCommit)
    ensure(files.length > 0, '该提交未修改任何文件，无法回退。', 400)
    if (policy && project) {
      for (const file of files) ensure(canWritePath(vault, policy, file, true), '当前项目无权回退该提交涉及的文件。', 403)
      verifyUnchanged(hub, vault, project, policy)
    }
    return { mode: 'reverted', commit: await revertCommitFiles(dir, headCommit, parent, files, title), revertedCommit: targetCommit, paths: files }
  })
}

export const route: Route = async ({ hub, store, url, method, body }) => {
  const path = url.pathname
  if (path !== '/api/wiki' && !path.startsWith('/api/wiki/')) return
  const q = url.searchParams
  if (method === 'GET' && path === '/api/wiki') {
    const project = q.get('project') || undefined
    const vaults = await Promise.all(
      listVaults(hub, project).map(async (v) => ({
        ...v,
        grants: vaultGrantsMap(store, v.id),
        effectiveAccess: effectiveAccessForVault(hub, v),
        folders: await vaultFoldersSafe(hub, v),
      })),
    )
    return { vaults }
  }
  if (method === 'GET' && path === '/api/wiki/folders') {
    const vault = oneVault(hub, undefined, required(q.get('vault_id'), '知识库编号'))
    const dir = location(hub, vault.id)
    const snap = await snapshot(dir, await checkout(dir, vault))
    return { vault_id: vault.id, commit: snap.commit, folders: extractVaultFolders(snap.pages) }
  }
  if (method === 'POST' && path === '/api/wiki/default') return ensureDefaultVault(hub, body)
  if (method === 'POST' && path === '/api/wiki/register') {
    const vault: Vault = {
      id: uid(),
      name: required(body.name, '知识库名称', 120),
      projects: body.projects === undefined ? [] : validateProjects(hub, body.projects),
      branch: 'main',
      ...(body.writePrefixes ? { writePrefixes: parsePrefixes(body.writePrefixes, '写入前缀') } : {}),
    }
    if (body.remote) vault.remote = required(body.remote, 'Git 远端', 2048).trim()
    vault.branch = await initialize(location(hub, vault.id), vault.remote, body.branch && required(body.branch, '分支', 128), allowedCloneRoots(store))
    return store.putVault(vault)
  }
  if (method === 'POST' && path === '/api/wiki/projects') {
    const vault = oneVault(hub, undefined, required(body.vault_id))
    return exclusive(location(hub, vault.id), async () => {
      const next = validateProjects(hub, body.projects), keep = new Set(next)
      return store.write(() => {
        for (const oldId of vault.projects) if (!keep.has(oldId)) store.removeMeta(GRANT_NS, grantKey(vault.id, oldId))
        return store.putVault({ ...vault, projects: next })
      })
    })
  }
  if (method === 'GET' && path === '/api/wiki/grants') {
    const vault = oneVault(hub, undefined, required(q.get('vault_id'), '知识库编号')), proj = q.get('project')
    return proj ? { grant: getGrant(store, vault.id, proj) ?? null } : { grants: Object.values(vaultGrantsMap(store, vault.id)) }
  }
  if (method === 'POST' && path === '/api/wiki/grants') {
    if (body.reset === true) {
      return resetGrant(hub, {
        vault_id: required(body.vault_id, '知识库编号'),
        project: required(body.project, '项目编号'),
      })
    }
    return setGrant(hub, {
      vault_id: required(body.vault_id, '知识库编号'),
      project: required(body.project, '项目编号'),
      readPrefixes: body.readPrefixes !== undefined ? body.readPrefixes : body.read_prefixes,
      writePrefixes: body.writePrefixes !== undefined ? body.writePrefixes : body.write_prefixes,
      pinnedCommit: body.pinnedCommit !== undefined ? body.pinnedCommit : body.pinned_commit,
    })
  }
  if (method === 'POST' && path === '/api/wiki/detach') {
    const vault = oneVault(hub, undefined, required(body.vault_id, '知识库编号'))
    return exclusive(location(hub, vault.id), async () => store.write(() => {
      if (typeof body.project === 'string' && body.project.trim()) {
        const pid = required(body.project, '项目编号').trim()
        store.removeMeta(GRANT_NS, grantKey(vault.id, pid))
        store.removeMeta(PINNED_NS, `${pid}:${vault.id}`)
        for (const lead of store.listProjects()) {
          if (lead.parent === pid && !vault.projects.includes(lead.id)) {
            store.removeMeta(GRANT_NS, grantKey(vault.id, lead.id))
            store.removeMeta(PINNED_NS, `${lead.id}:${vault.id}`)
          }
        }
        return { vault: store.putVault({ ...vault, projects: vault.projects.filter((id) => id !== pid) }), detached: pid }
      }
      store.stmt('DELETE FROM meta_kv WHERE namespace = ? AND scope = ?').run(GRANT_NS, vault.id)
      const suffix = `:${vault.id}`
      for (const row of store.stmt('SELECT key FROM meta_kv WHERE namespace = ?').all(PINNED_NS) as Array<{ key: string }>) {
        if (String(row.key).endsWith(suffix)) store.removeMeta(PINNED_NS, String(row.key))
      }
      store.removeMeta('wiki-vault-meta', vault.id)
      store.stmt('DELETE FROM wiki_vaults WHERE id = ?').run(vault.id)
      return { detached: vault.id }
    }))
  }
  if (method === 'POST' && (path === '/api/wiki/sync' || path === '/api/wiki/push')) {
    const vault = oneVault(hub, undefined, required(body.vault_id)), dir = location(hub, vault.id)
    return exclusive(dir, async () => { await checkout(dir, vault); return (path.endsWith('/push') ? push : sync)(dir, vault, allowedCloneRoots(store)) })
  }
  if (method === 'POST' && path === '/api/wiki/revert') return revertAction(hub, body)
  if (method === 'GET' && path === '/api/wiki/lint') return lint(hub, required(q.get('vault_id'), '知识库编号'), { project: q.get('project') || undefined })
  if (method === 'GET' && path === '/api/wiki/resident') return residentPages(hub, required(q.get('project'), '项目编号'), { vaultId: q.get('vault_id') || undefined })
  if (method === 'GET' && path === '/api/wiki/history') {
    const project = q.get('project') || undefined, vaultId = required(q.get('vault_id'), '知识库编号'), page = q.get('path') || undefined
    const vault = oneVault(hub, project, vaultId), dir = location(hub, vault.id)
    const policy = project ? resolvePolicy(hub, vault, project) : undefined
    const commit = policy ? await resolveBaseCommit(dir, vault, policy) : await checkout(dir, vault)
    if (project && page) await readPage(hub, project, `wiki:${vault.id}/${markdown(page)}`, false)
    const targetPath = page ? (project ? page : markdown(page)) : undefined
    const commits = (await historyWithFiles(dir, targetPath, commit))
      .filter((e) => e.files.length > 0 && (!policy || e.files.every((file) => canReadPath(vault, policy, file))))
      .map(({ commit: c, parent, time, title }) => ({ commit: c, ...(parent ? { parent } : {}), time, title }))
    return { commit, dirty: await dirty(dir), commits }
  }
  if (method === 'GET' && path === '/api/wiki/page') {
    const project = q.get('project') || undefined, target = resolvePageTarget(q)
    return project ? readPage(hub, project, target.cite, true) : readVaultPage(hub, target.vaultId, target.ref, target.revision)
  }
  if (method === 'POST' && path === '/api/wiki/page') {
    return writePage(hub, typeof body.project === 'string' && body.project.trim() ? body.project.trim() : undefined, body, true)
  }
  if (method === 'POST' && path === '/api/wiki/page/delete') return deletePage(hub, body)
  if (method === 'POST' && path === '/api/wiki/page/move') return movePage(hub, body)
  if (method === 'GET' && path === '/api/wiki/pages') {
    const project = q.get('project') || undefined, includeDeprecated = q.get('include_deprecated') === 'true'
    if (!project) {
      const limit = q.get('limit') ? Number(q.get('limit')) : 50
      return listVaultFirstPages(hub, {
        vault_id: q.get('vault_id') || undefined, path_prefix: q.get('path_prefix') || undefined,
        query: q.get('query') || undefined, loading: q.get('loading') || undefined,
        include_deprecated: includeDeprecated, limit: Number.isInteger(limit) ? limit : 50,
      })
    }
    const res = (await tool(hub, project, q.get('query') ? 'search_wiki' : 'list_wiki', {
      ...Object.fromEntries(q), include_deprecated: includeDeprecated, limit: 50,
    })) as Record<string, any>
    const list = Array.isArray(res.pages) ? res.pages : Array.isArray(res.items) ? res.items : undefined
    if (list?.length) {
      const timesByVault = new Map<string, Map<string, string>>()
      for (const item of list) {
        const key = `${item.vault_id}@${item.commit}`
        let map = timesByVault.get(key)
        if (!map) { map = await pageUpdatedTimes(location(hub, item.vault_id), item.commit); timesByVault.set(key, map) }
        const updatedAt = map.get(item.path)
        if (updatedAt) item.updated_at = updatedAt
      }
    }
    return res
  }
  throw new Fault('未知知识库操作。', 404)
}
