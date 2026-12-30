import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { lstat, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseDocument } from 'yaml'
import { ensure, required, uid } from '../../contracts/errors.ts'
import type { Route } from '../../host/server.ts'
import type { SkillBundleItem } from '../../node/skills-sync.ts'
import type { Store } from '../../store/store.ts'
import { allowedCloneRoots, command, endpoint, exclusive, isBareRepo } from '../wiki/git.ts'

export type Skill = { slug: string; name: string; description: string; bytes: number; files: number; revision: string }
export type Source = { id: string; name: string; remote: string; branch: string; subpath: string; commit: string; updated: number; skills: Skill[] }
export type SkillDiffSummary = { added: string[]; removed: string[]; modified: string[]; bytesDelta: number }
export type PendingSkillUpdate = {
  source: string; slug: string; currentRevision: string; pendingRevision?: string; removedUpstream?: boolean
  currentCommit: string; pendingCommit: string; diff: SkillDiffSummary; detectedAt: number
}
export type Grant = {
  source: string; slug: string; revision: string; machines: string[]
  pendingRevision?: string; removedUpstream?: boolean; pendingDiff?: SkillDiffSummary; previousRevision?: string
}
export type LegacySkill = {
  slug: string; source: string; machines: string[]; projects: string[]; enabled: boolean
  quarantined?: boolean; loading?: string; revision: string
}
export type NodeSkillSyncState = { syncedAt: number; revisions: Record<string, string> }
export type Registry = {
  sources: Source[]
  grants: Grant[]
  legacySkills: LegacySkill[]
  nodeSync: Record<string, NodeSkillSyncState>
}
export type SkillDetail = {
  source: string; slug: string; commit: string; revision: string
  frontmatter: { name: string; description: string; [key: string]: unknown }
  content: string; body: string; truncated?: boolean
  files: Array<{ path: string; size: number; executable?: boolean }>
}
export type SkillFileResult = {
  source: string
  slug: string
  path: string
  commit: string
  size: number
  executable: boolean
  binary: boolean
  truncated: boolean
  content: string
}
export type SkillDiffFile = { path: string; status: 'added' | 'removed' | 'modified'; before: string; after: string; binary?: boolean; truncated?: boolean }
export type SkillDiffResult = { source: string; slug: string; baseCommit: string; headCommit: string; files: SkillDiffFile[] }
type Member = { name: string; size: number; hash: string; executable: boolean }
type SkillHistory = { previousRevision: string; previousCommit: string; currentCommit: string }

const MAX_SKILL_TEXT_BYTES = 256 * 1024

const PENDING_NS = 'skill-pending', HISTORY_NS = 'skill-history', COMMIT_NS = 'skill-rev-commit'
const SKILL_SYNC_NS = 'skill-sync-state'
const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const skillKey = (source: string, slug: string) => JSON.stringify([source, slug])
const safePart = (part: string) =>
  part.length > 0 && part.length <= 180 && !/[\x00-\x1f\\/:*?"<>|\uFFFD]|[ .]$/.test(part) &&
  !/^(?:\.{1,2}|\.git|(?:con|prn|aux|nul|lpt\d|com\d)(?:\..*)?)$/i.test(part)
const safePath = (path: string) => path.split('/').every(safePart)
const git = async (dir: string, ...args: string[]) => (await command(dir, args)).toString().trimEnd()

const SOURCE_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26})$/i

function cacheDir(store: Store, id: string): string {
  ensure(SOURCE_ID_RE.test(id), '技能源编号无效')
  const file = store.db.location()
  ensure(file, '需要持久化存储')
  return join(dirname(file), 'skill-index', id)
}

async function readObjects(dir: string, files: Member[]): Promise<Buffer[]> {
  if (!files.length) return []
  const data = await command(dir, ['cat-file', '--batch'], files.map((f) => `${f.hash}\n`).join(''))
  let offset = 0
  return files.map((f) => {
    const header = Buffer.from(`${f.hash} blob ${f.size}\n`)
    ensure(data.subarray(offset, offset + header.length).equals(header), '技能对象已变化')
    offset += header.length
    const bytes = data.subarray(offset, offset + f.size)
    offset += f.size
    ensure(bytes.length === f.size && data[offset++] === 10, '技能文件不完整')
    return bytes
  })
}

async function scan(dir: string, source: Source) {
  const { subpath, commit } = source, prefix = subpath ? `${subpath}/` : ''
  const raw = await command(dir, ['ls-tree', '-rlz', commit, '--', ...(subpath ? [subpath] : [])])
  const entries = raw.toString().split('\0').filter(Boolean).map((row) => {
    const tab = row.indexOf('\t'), [mode, kind, hash, size] = row.slice(0, tab).split(/\s+/), path = row.slice(tab + 1)
    ensure(tab > 0 && path.startsWith(prefix), '技能目录无效')
    return { path: path.slice(prefix.length), hash, kind, mode, size: Number(size) }
  })
  const single = entries.some((e) => e.path === 'SKILL.md'), sets = new Map<string, Member[]>()
  for (const e of entries) {
    const slash = e.path.indexOf('/')
    if (!single && slash === -1) continue
    const slug = single ? '' : e.path.slice(0, slash), name = single ? e.path : e.path.slice(slash + 1)
    if (!sets.has(slug)) sets.set(slug, [])
    sets.get(slug)!.push({ name, size: e.size, hash: e.hash, executable: e.mode === '100755' })
    if (name === 'SKILL.md') ensure(['100644', '100755'].includes(e.mode), 'SKILL.md 必须为普通文件')
  }
  const roots = [...sets].filter(([, files]) => files.some((f) => f.name === 'SKILL.md'))
  ensure(roots.length <= 512, '请缩小技能源目录')
  const docs = roots.map(([, files]) => files.find((f) => f.name === 'SKILL.md')!)
  ensure(docs.every((d) => d.size <= 512 * 1024) && docs.reduce((n, f) => n + f.size, 0) < 16 * 1024 * 1024, '技能说明过大')
  const contents = await readObjects(dir, docs), modes = new Map(entries.map((e) => [e.path, e.mode]))

  return roots.map(([folder, files], i) => {
    const paths = new Set<string>()
    let bytes = 0
    for (const f of files) {
      const path = folder ? `${folder}/${f.name}` : f.name, key = f.name.normalize('NFC').toLowerCase()
      ensure(safePath(path) && !paths.has(key) && ['100644', '100755'].includes(modes.get(path)!), '技能目录包含不兼容的路径、链接、子模块或重名文件。请选用独立的普通文件目录。')
      paths.add(key); bytes += f.size
    }
    ensure(files.length <= 1000 && bytes <= 16 * 1024 * 1024, '单项技能超过 1000 个文件或 16 MB')
    const text = contents[i]!.toString().replace(/^\uFEFF/, '')
    const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
    const doc = front ? parseDocument(front[1], { schema: 'core' }) : undefined
    ensure(!doc?.errors.length, '技能说明的 YAML 格式无效')
    const read = (key: string) => { const v = doc?.get(key); return typeof v === 'string' ? v.trim().slice(0, 1000) : '' }
    const name = read('name')
    const slug = folder || name || subpath.split('/').pop() || source.remote.split(/[/:]/).pop()!.replace(/\.git$/, '')
    ensure(safePart(slug), '技能名无效，请指定克隆目录')
    const revision = createHash('sha256').update(JSON.stringify(files)).digest('hex')
    return { skill: { slug, name: name || slug, description: read('description'), revision, bytes, files: files.length } satisfies Skill, files }
  })
}

function diffMembers(oldFiles: Member[], newFiles: Member[]): SkillDiffSummary {
  const oldMap = new Map(oldFiles.map((f) => [f.name, f])), newMap = new Map(newFiles.map((f) => [f.name, f]))
  const added: string[] = [], removed: string[] = [], modified: string[] = []
  let oldBytes = 0, newBytes = 0
  for (const [name, f] of oldMap) {
    oldBytes += f.size
    const cur = newMap.get(name)
    if (!cur) removed.push(name)
    else if (cur.hash !== f.hash || cur.executable !== f.executable) modified.push(name)
  }
  for (const [name, f] of newMap) { newBytes += f.size; if (!oldMap.has(name)) added.push(name) }
  return { added, removed, modified, bytesDelta: newBytes - oldBytes }
}

function enrichGrant(store: Store, grant: Grant): Grant {
  const key = skillKey(grant.source, grant.slug)
  const pending = store.getMeta<PendingSkillUpdate>(PENDING_NS, key)
  const hist = store.getMeta<SkillHistory>(HISTORY_NS, key)
  return {
    ...grant,
    ...(pending ? { pendingRevision: pending.pendingRevision, removedUpstream: pending.removedUpstream, pendingDiff: pending.diff } : {}),
    ...(hist ? { previousRevision: hist.previousRevision } : {}),
  }
}

export const listGrants = (store: Store, sourceId?: string): Grant[] =>
  store.listSkillGrants<Grant>(sourceId).map((g) => enrichGrant(store, g))

export function recordNodeSync(
  store: Store,
  nodeId: string,
  bundles: ReadonlyArray<{ slug: string; revision: string }>,
): NodeSkillSyncState {
  const id = required(nodeId, '机器')
  const revisions: Record<string, string> = {}
  for (const item of bundles) {
    if (item && typeof item.slug === 'string' && item.slug && typeof item.revision === 'string') {
      revisions[item.slug] = item.revision
    }
  }
  const state: NodeSkillSyncState = { syncedAt: Date.now(), revisions }
  return store.putMeta(SKILL_SYNC_NS, id, state, id)
}

export function recordNodeSkillRevision(
  store: Store,
  nodeId: string,
  slug: string,
  revision: string,
): NodeSkillSyncState {
  const id = required(nodeId, '机器')
  const cleanSlug = required(slug, '技能标识')
  const cleanRev = required(revision, '技能版本')
  const prior = store.getMeta<NodeSkillSyncState>(SKILL_SYNC_NS, id)
  const revisions: Record<string, string> = {
    ...(prior?.revisions && typeof prior.revisions === 'object' ? prior.revisions : {}),
    [cleanSlug]: cleanRev,
  }
  const state: NodeSkillSyncState = { syncedAt: Date.now(), revisions }
  return store.putMeta(SKILL_SYNC_NS, id, state, id)
}

export function listNodeSync(store: Store): Record<string, NodeSkillSyncState> {
  const rows = store
    .stmt('SELECT key, value_json FROM meta_kv WHERE namespace = ? ORDER BY rowid')
    .all(SKILL_SYNC_NS) as Array<{ key: string; value_json: string }>
  const out: Record<string, NodeSkillSyncState> = {}
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value_json) as Partial<NodeSkillSyncState>
      if (typeof parsed?.syncedAt === 'number' && parsed.revisions && typeof parsed.revisions === 'object') {
        out[String(row.key)] = {
          syncedAt: parsed.syncedAt,
          revisions: Object.fromEntries(
            Object.entries(parsed.revisions).filter(([, v]) => typeof v === 'string'),
          ) as Record<string, string>,
        }
      }
    } catch {
      // ignore malformed meta row
    }
  }
  return out
}

export function listLegacySkills(store: Store): LegacySkill[] {
  const sourceIds = new Set(store.listSkillSources<Source>().map((s) => s.id))
  const grants = store.listSkillGrants<Grant>()
  const grantByKey = new Map(grants.map((g) => [skillKey(g.source, g.slug), g]))
  const out = new Map<string, LegacySkill>()
  const rows = store
    .stmt('SELECT key, value_json FROM meta_kv WHERE namespace = ? ORDER BY rowid')
    .all('legacy-skill-registry') as Array<{ key: string; value_json: string }>
  for (const row of rows) {
    const entry = JSON.parse(row.value_json) as Record<string, any>
    const slug = typeof entry.slug === 'string' && entry.slug ? entry.slug : String(row.key)
    const source = typeof entry.source === 'string' && entry.source ? entry.source : 'legacy-local'
    if (sourceIds.has(source)) continue
    const key = skillKey(source, slug)
    const grant = grantByKey.get(key)
    const machines = grant?.machines ?? (Array.isArray(entry.machines) ? entry.machines.map(String) : [])
    const rawProjects = Array.isArray(entry.projectIds) ? entry.projectIds : Array.isArray(entry.projects) ? entry.projects : []
    const quarantined = Boolean(entry.quarantined)
    out.set(key, {
      slug,
      source,
      machines,
      projects: rawProjects.map(String),
      enabled: entry.enabled !== false && !quarantined,
      ...(quarantined ? { quarantined: true } : {}),
      ...(typeof entry.loading === 'string' && entry.loading ? { loading: entry.loading } : {}),
      revision: grant?.revision ?? (typeof entry.revision === 'string' && entry.revision ? entry.revision : 'legacy'),
    })
  }
  for (const grant of grants) {
    if (sourceIds.has(grant.source)) continue
    const key = skillKey(grant.source, grant.slug)
    if (out.has(key)) continue
    out.set(key, {
      slug: grant.slug,
      source: grant.source,
      machines: grant.machines,
      projects: [],
      enabled: true,
      revision: grant.revision,
    })
  }
  return [...out.values()]
}

// Only an explicit registration or refresh can advance the published Git revision.
export async function update(store: Store, body: Partial<Source> & { action: string }) {
  const creating = body.action === 'register', id = creating ? uid() : required(body.id), dir = cacheDir(store, id)
  return exclusive(dir, async () => {
    const owner = dirname(dir)
    mkdirSync(owner, { recursive: true, mode: 0o700 })
    ensure(!(await lstat(owner)).isSymbolicLink(), '技能缓存目录无效')
    const previous = creating ? null : store.needSkillSource<Source>(id)
    const existingStat = await lstat(dir).catch((e: any) => (e?.code === 'ENOENT' ? null : Promise.reject(e)))
    if (existingStat) ensure(!existingStat.isSymbolicLink() && existingStat.isDirectory(), '技能缓存无效')
    if (previous) {
      ensure(previous.commit === body.commit, '技能源已更新，请刷新', 409)
      if (body.action === 'remove') {
        store.write(() => {
          for (const row of store.listSkillGrants<Grant>(id)) store.removeSkillGrant(skillKey(id, row.slug))
          store.stmt('DELETE FROM meta_kv WHERE namespace IN (?, ?, ?) AND scope = ?').run(PENDING_NS, HISTORY_NS, COMMIT_NS, id)
          store.removeSkillSource(id)
        })
        await rm(dir, { recursive: true, force: true })
        return { ok: true }
      }
    }
    ensure(creating || body.action === 'refresh', '未知操作')
    const source: Source = previous ? { ...previous } : {
      id, name: required(body.name, '名称', 120).trim(), remote: required(body.remote, '仓库', 2048).trim(),
      branch: required(body.branch || 'main', '分支', 150), subpath: body.subpath ? required(body.subpath, '子目录').trim() : '',
      commit: '', updated: 0, skills: [],
    }
    endpoint(source.remote, allowedCloneRoots(store))
    ensure(!source.subpath || safePath(source.subpath), '子目录必须是仓库内的相对路径')
    ensure(/^[\p{L}\d_][\p{L}\d._/-]*$/u.test(source.branch), '分支名无效')
    const createdDir = !existingStat
    if (createdDir) mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      if (createdDir || !isBareRepo(dir)) await git(dir, 'init', '--bare', '--template=')
      const prevScanned = previous && !createdDir && previous.commit ? await scan(dir, previous).catch(() => []) : []
      if (previous?.commit && (await command(dir, ['rev-parse', '--verify', '--quiet', `${previous.commit}^{commit}`], undefined, undefined, true)).length) {
        await git(dir, 'update-ref', `refs/tycho/commits/${previous.commit}`, previous.commit)
      }
      const ref = `refs/heads/${source.branch}`
      await git(dir, 'check-ref-format', ref)
      await git(dir, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', source.remote, ref)
      source.commit = await git(dir, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}')
      const nextScanned = await scan(dir, source)
      source.skills = nextScanned.map((x) => x.skill)
      ensure(new Set(source.skills.map((s) => s.slug.normalize('NFC').toLowerCase())).size === source.skills.length, '发现重名技能')
      await git(dir, 'update-ref', 'refs/heads/published', source.commit)
      await git(dir, 'update-ref', `refs/tycho/commits/${source.commit}`, source.commit)
      source.updated = Date.now()

      const prevBySlug = new Map(prevScanned.map((x) => [x.skill.slug, x]))
      const nextBySlug = new Map(nextScanned.map((x) => [x.skill.slug, x]))
      const extraOldFiles = new Map<string, Member[]>()
      for (const item of store.listSkillGrants<Grant>(id)) {
        if (prevBySlug.get(item.slug)?.skill.revision === item.revision) continue
        const grantCommit = store.getMeta<string>(COMMIT_NS, skillKey(id, item.revision))
        if (grantCommit && grantCommit !== previous?.commit) {
          const m = (await scan(dir, { ...source, commit: grantCommit }).catch(() => [])).find((x) => x.skill.slug === item.slug)
          if (m) extraOldFiles.set(item.slug, m.files)
        }
      }

      return store.write(() => {
        for (const s of source.skills) store.putMeta(COMMIT_NS, skillKey(id, s.revision), source.commit, id)
        // Retain all grants on refresh; record pendingRevision + diff until operator adopts or rolls back.
        for (const item of store.listSkillGrants<Grant>(id)) {
          const key = skillKey(id, item.slug), nextEntry = nextBySlug.get(item.slug)
          if (nextEntry && nextEntry.skill.revision === item.revision) { store.removeMeta(PENDING_NS, key); continue }
          const oldFiles = extraOldFiles.get(item.slug) ?? prevBySlug.get(item.slug)?.files ?? []
          const currentCommit = store.getMeta<string>(COMMIT_NS, skillKey(id, item.revision)) ?? previous?.commit ?? ''
          store.putMeta<PendingSkillUpdate>(PENDING_NS, key, {
            source: id, slug: item.slug, currentRevision: item.revision,
            pendingRevision: nextEntry?.skill.revision, removedUpstream: !nextEntry || undefined,
            currentCommit, pendingCommit: source.commit, diff: diffMembers(oldFiles, nextEntry?.files ?? []), detectedAt: source.updated,
          }, id)
        }
        return store.putSkillSource(source)
      })
    } catch (error) {
      if (createdDir) await rm(dir, { recursive: true, force: true })
      throw error
    }
  })
}

export function selectSkills(store: Store, body: Grant): Grant {
  const source = store.needSkillSource<Source>(required(body.source))
  const skill = source.skills.find((x) => x.slug === body.slug)
  ensure(skill && skill.revision === body.revision, '技能内容已更新，请重新选择', 409)
  ensure(Array.isArray(body.machines), '请选择机器')
  const machines = [...new Set(body.machines)]
  for (const id of machines) store.needMachine(required(id))
  const key = skillKey(source.id, skill.slug)
  const prior = store.listSkillGrants<Grant>(source.id).find((g) => g.slug === skill.slug)
  for (const item of store.listSkillGrants<Grant>()) {
    if (skillKey(item.source, item.slug) !== key && item.slug.normalize('NFC').toLowerCase() === skill.slug.normalize('NFC').toLowerCase()) {
      ensure(!machines.some((m) => item.machines.includes(m)), '其他技能源已在此机器使用同名技能', 409)
    }
  }
  const grant: Grant = { source: source.id, slug: skill.slug, revision: skill.revision, machines }
  if (machines.length) {
    if (prior && prior.revision !== skill.revision) {
      store.putMeta<SkillHistory>(HISTORY_NS, key, {
        previousRevision: prior.revision,
        previousCommit: store.getMeta<string>(COMMIT_NS, skillKey(source.id, prior.revision)) ?? '',
        currentCommit: source.commit,
      }, source.id)
    }
    store.putMeta(COMMIT_NS, skillKey(source.id, skill.revision), source.commit, source.id)
    store.removeMeta(PENDING_NS, key)
    store.putSkillGrant(key, grant)
  } else {
    store.removeMeta(PENDING_NS, key); store.removeMeta(HISTORY_NS, key); store.removeSkillGrant(key)
  }
  return enrichGrant(store, grant)
}

export function adoptPendingSkill(store: Store, sourceId: string, slug: string): Grant {
  const source = store.needSkillSource<Source>(required(sourceId, '技能源'))
  const existing = store.listSkillGrants<Grant>(source.id).find((g) => g.slug === required(slug, '技能标识'))
  ensure(existing, '技能授权不存在', 404)
  const pending = store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(source.id, slug))
  ensure(pending?.pendingRevision, '没有待采纳的技能更新', 409)
  return selectSkills(store, { source: source.id, slug, revision: pending.pendingRevision, machines: existing.machines })
}

export function rollbackSkillGrant(store: Store, sourceId: string, slug: string): Grant {
  const source = store.needSkillSource<Source>(required(sourceId, '技能源'))
  const key = skillKey(source.id, required(slug, '技能标识'))
  const existing = store.listSkillGrants<Grant>(source.id).find((g) => g.slug === slug)
  ensure(existing, '技能授权不存在', 404)
  const hist = store.getMeta<SkillHistory>(HISTORY_NS, key)
  if (hist) {
    const restored: Grant = { ...existing, revision: hist.previousRevision }
    store.putSkillGrant(key, restored)
    store.removeMeta(HISTORY_NS, key)
    const latest = source.skills.find((s) => s.slug === slug)
    if (latest && latest.revision !== restored.revision) {
      store.putMeta<PendingSkillUpdate>(PENDING_NS, key, {
        source: source.id, slug, currentRevision: restored.revision, pendingRevision: latest.revision,
        currentCommit: hist.previousCommit, pendingCommit: source.commit, diff: { added: [], removed: [], modified: [], bytesDelta: 0 }, detectedAt: Date.now(),
      }, source.id)
    }
    return enrichGrant(store, restored)
  }
  ensure(store.getMeta<PendingSkillUpdate>(PENDING_NS, key), '没有可回退的技能更新', 409)
  store.removeMeta(PENDING_NS, key)
  return enrichGrant(store, existing)
}

export function catalog(store: Store, node: string) {
  store.needMachine(required(node))
  return store.listSkillGrants<Grant>().flatMap((item) => {
    if (!item.machines.includes(node)) return []
    const src = store.getSkillSource<Source>(item.source)
    if (!src) {
      const legacy = store.getMeta<Record<string, any>>('legacy-skill-registry', item.slug)
      const rawProjects = Array.isArray(legacy?.projectIds) ? legacy.projectIds : Array.isArray(legacy?.projects) ? legacy.projects : []
      return [{
        slug: item.slug, name: item.slug, description: '',
        bytes: 0, files: 0, revision: item.revision,
        source: item.source, legacy: true as const,
        enabled: legacy ? legacy.enabled !== false && !legacy.quarantined : true,
        projects: rawProjects.map(String),
      }]
    }
    const exact = src.skills.find((s) => s.slug === item.slug && s.revision === item.revision)
    if (exact) return [{ ...exact, source: item.source }]
    const pending = store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(item.source, item.slug))
    if (!pending) return []
    const latest = src.skills.find((s) => s.slug === item.slug)
    return [{
      slug: item.slug, name: latest?.name ?? item.slug, description: latest?.description ?? '',
      bytes: latest?.bytes ?? 0, files: latest?.files ?? 0, revision: item.revision,
      source: item.source, pendingRevision: pending.pendingRevision, pendingDiff: pending.diff,
    }]
  })
}

export async function bundle(store: Store, node: string): Promise<SkillBundleItem[]>
export async function bundle(store: Store, node: string, source: string, slug: string, revision: string): Promise<{ source: string; slug: string; revision: string; files: Array<{ name: string; executable: boolean; data: string }> }>
export async function bundle(store: Store, node: string, source?: string, slug?: string, revision?: string) {
  if (source === undefined) {
    store.needMachine(required(node))
    const items: SkillBundleItem[] = [], decoder = new TextDecoder('utf-8', { fatal: true })
    for (const grant of store.listSkillGrants<Grant>().filter((g) => g.machines.includes(node))) {
      const src = store.getSkillSource<Source>(grant.source)
      if (!src) continue
      const commit = src.skills.some((s) => s.slug === grant.slug && s.revision === grant.revision)
        ? src.commit
        : store.getMeta<string>(COMMIT_NS, skillKey(grant.source, grant.revision)) ?? store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(grant.source, grant.slug))?.currentCommit
      if (!commit) continue
      const dir = cacheDir(store, src.id)
      if (!existsSync(dir)) continue
      const built = await exclusive(dir, async () => {
        const found = (await scan(dir, { ...src, commit })).find((f) => f.skill.slug === grant.slug && f.skill.revision === grant.revision)
        if (!found) return null
        const buffers = await readObjects(dir, found.files), files: Record<string, string> = {}
        for (let i = 0; i < found.files.length; i++) {
          try { files[found.files[i]!.name] = decoder.decode(buffers[i]!) } catch { /* skip binary */ }
        }
        return { slug: grant.slug, revision: grant.revision, files } satisfies SkillBundleItem
      })
      if (built) items.push(built)
    }
    return items
  }
  const targetSlug = required(slug, '技能标识'), targetRev = required(revision, '技能版本'), dir = cacheDir(store, source)
  const authorized = () => ensure(catalog(store, node).some((s) => s.source === source && s.slug === targetSlug && s.revision === targetRev), '请重新选择此版本及机器', 403)
  return exclusive(dir, async () => {
    authorized()
    ensure(existsSync(dir), '技能缓存未就绪，请先刷新技能源', 409)
    const src = store.needSkillSource<Source>(source)
    const commit = src.skills.some((s) => s.slug === targetSlug && s.revision === targetRev)
      ? src.commit
      : store.getMeta<string>(COMMIT_NS, skillKey(source, targetRev)) ??
        store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(source, targetSlug))?.currentCommit ??
        src.commit
    const found = (await scan(dir, { ...src, commit })).find((f) => f.skill.slug === targetSlug && f.skill.revision === targetRev)
    ensure(found, '技能快照已变化', 409)
    const files = await readObjects(dir, found.files)
    authorized()
    return { source, slug: targetSlug, revision: targetRev, files: found.files.map(({ name, executable }, i) => ({ name, executable, data: files[i]!.toString('base64') })) }
  })
}

function decodeTextBlob(buf?: Buffer): { text: string; binary?: boolean; truncated?: boolean } {
  if (!buf) return { text: '' }
  if (buf.includes(0)) return { text: '', binary: true }
  const truncated = buf.length > MAX_SKILL_TEXT_BYTES
  let end = truncated ? MAX_SKILL_TEXT_BYTES : buf.length
  if (truncated && end < buf.length && (buf[end]! & 0xc0) === 0x80) {
    let steps = 0
    while (end > 0 && steps < 4 && (buf[end - 1]! & 0xc0) === 0x80) { end--; steps++ }
    if (end > 0 && steps < 4) end--
  }
  const slice = truncated ? buf.subarray(0, end) : buf
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(slice).replace(/^\uFEFF/, ''), ...(truncated ? { truncated: true } : {}) }
  } catch {
    return { text: '', binary: true }
  }
}

function parseSkillMarkdown(raw: string, fallbackName: string, fallbackDesc: string) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  const body = m ? raw.slice(m[0].length) : raw
  const frontmatter: { name: string; description: string; [key: string]: unknown } = { name: fallbackName, description: fallbackDesc }
  if (m) {
    const doc = parseDocument(m[1], { schema: 'core' })
    const js = !doc.errors.length ? doc.toJS({ maxAliasCount: 16 }) : undefined
    if (js && typeof js === 'object' && !Array.isArray(js)) {
      for (const [k, v] of Object.entries(js as Record<string, unknown>)) {
        if (k === 'name' || k === 'description') continue
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || (Array.isArray(v) && v.length <= 20)) frontmatter[k] = v
      }
    }
  }
  return { frontmatter, body }
}

const sortSkillPaths = (a: string, b: string) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a.localeCompare(b))

export async function skillDetail(store: Store, sourceId: string, rawSlug: string, ref?: string): Promise<SkillDetail> {
  const id = required(sourceId, '技能源编号'), slug = required(rawSlug, '技能标识', 180)
  ensure(safePart(slug), '技能标识无效')
  const dir = cacheDir(store, id)
  return exclusive(dir, async () => {
    const src = store.needSkillSource<Source>(id)
    ensure(existsSync(dir) && !(await lstat(dir)).isSymbolicLink(), '技能缓存未就绪，请先刷新技能源', 409)
    const grant = ref === 'latest' ? undefined : store.listSkillGrants<Grant>(id).find((g) => g.slug === slug)
    const grantCommit = grant
      ? store.getMeta<string>(COMMIT_NS, skillKey(id, grant.revision)) ?? store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(id, slug))?.currentCommit
      : undefined
    let commit = grantCommit || src.commit
    let found = (await scan(dir, { ...src, commit }).catch(() => [])).find((x) => x.skill.slug === slug)
    if (!found && commit !== src.commit) {
      commit = src.commit
      found = (await scan(dir, src)).find((x) => x.skill.slug === slug)
    }
    ensure(found, '未找到该技能', 404, 'NOT_FOUND')
    const docFile = found.files.find((f) => f.name === 'SKILL.md')!
    const [buf] = await readObjects(dir, [docFile])
    const decoded = decodeTextBlob(buf)
    const { frontmatter, body } = parseSkillMarkdown(decoded.text, found.skill.name, found.skill.description)
    const files = [...found.files]
      .sort((a, b) => sortSkillPaths(a.name, b.name))
      .map((f) => ({ path: f.name, size: f.size, ...(f.executable ? { executable: true } : {}) }))
    return {
      source: id, slug: found.skill.slug, commit, revision: found.skill.revision,
      frontmatter, content: decoded.text, body, ...(decoded.truncated ? { truncated: true } : {}), files,
    }
  })
}

export async function skillFile(
  store: Store,
  sourceId: string,
  rawSlug: string,
  rawPath: string,
  ref?: string,
): Promise<SkillFileResult> {
  const id = required(sourceId, '技能源编号')
  const slug = required(rawSlug, '技能标识', 180)
  ensure(safePart(slug), '技能标识无效')
  const relPath = required(rawPath, '文件路径', 500)
  ensure(safePath(relPath), '文件路径无效')
  const trimmedRef = ref?.trim() || undefined
  const explicitSha = trimmedRef && trimmedRef !== 'latest' ? trimmedRef : undefined
  if (explicitSha) ensure(SHA_RE.test(explicitSha), '提交号无效')
  const dir = cacheDir(store, id)
  return exclusive(dir, async () => {
    const src = store.needSkillSource<Source>(id)
    ensure(existsSync(dir) && !(await lstat(dir)).isSymbolicLink(), '技能缓存未就绪，请先刷新技能源', 409)
    let commit: string
    if (explicitSha) {
      const verified = await command(dir, ['rev-parse', '--verify', '--quiet', `${explicitSha}^{commit}`], undefined, undefined, true)
      ensure(verified.length > 0, '未找到该提交', 404, 'NOT_FOUND')
      commit = verified.toString().trim()
    } else {
      const grant = trimmedRef === 'latest' ? undefined : store.listSkillGrants<Grant>(id).find((g) => g.slug === slug)
      const grantCommit = grant
        ? store.getMeta<string>(COMMIT_NS, skillKey(id, grant.revision))
          ?? store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(id, slug))?.currentCommit
        : undefined
      commit = grantCommit || src.commit
    }
    let found = (await scan(dir, { ...src, commit }).catch(() => [])).find((x) => x.skill.slug === slug)
    if (!found && !explicitSha && commit !== src.commit) {
      commit = src.commit
      found = (await scan(dir, src)).find((x) => x.skill.slug === slug)
    }
    ensure(found, '未找到该技能', 404, 'NOT_FOUND')
    const file = found.files.find((f) => f.name === relPath)
    ensure(file, '未找到该技能文件', 404, 'NOT_FOUND')
    const [buf] = await readObjects(dir, [file])
    const decoded = decodeTextBlob(buf)
    return {
      source: id,
      slug: found.skill.slug,
      path: file.name,
      commit,
      size: file.size,
      executable: file.executable,
      binary: Boolean(decoded.binary),
      truncated: Boolean(decoded.truncated),
      content: decoded.binary ? '' : decoded.text,
    }
  })
}

export async function skillDiff(store: Store, sourceId: string, rawSlug: string): Promise<SkillDiffResult> {
  const id = required(sourceId, '技能源编号'), slug = required(rawSlug, '技能标识', 180)
  ensure(safePart(slug), '技能标识无效')
  const dir = cacheDir(store, id)
  return exclusive(dir, async () => {
    const src = store.needSkillSource<Source>(id)
    ensure(existsSync(dir) && !(await lstat(dir)).isSymbolicLink(), '技能缓存未就绪，请先刷新技能源', 409)
    const pending = store.getMeta<PendingSkillUpdate>(PENDING_NS, skillKey(id, slug))
    const grant = store.listSkillGrants<Grant>(id).find((g) => g.slug === slug)
    const baseCommit = pending?.currentCommit || (grant ? store.getMeta<string>(COMMIT_NS, skillKey(id, grant.revision)) : undefined) || src.commit
    const headCommit = pending?.pendingCommit || src.commit
    if (!baseCommit || !headCommit || baseCommit === headCommit) {
      const exists = src.skills.some((s) => s.slug === slug) || Boolean(grant) || Boolean(pending)
      ensure(exists, '未找到该技能', 404, 'NOT_FOUND')
      return { source: id, slug, baseCommit: baseCommit || src.commit, headCommit: headCommit || src.commit, files: [] }
    }
    const oldFound = (await scan(dir, { ...src, commit: baseCommit }).catch(() => [])).find((x) => x.skill.slug === slug)
    const newFound = (await scan(dir, { ...src, commit: headCommit }).catch(() => [])).find((x) => x.skill.slug === slug)
    ensure(oldFound || newFound, '未找到该技能', 404, 'NOT_FOUND')
    const oldMap = new Map((oldFound?.files ?? []).map((f) => [f.name, f]))
    const newMap = new Map((newFound?.files ?? []).map((f) => [f.name, f]))
    const changed: Array<{ path: string; status: SkillDiffFile['status']; old?: Member; cur?: Member }> = []
    for (const [name, old] of oldMap) {
      const cur = newMap.get(name)
      if (!cur) changed.push({ path: name, status: 'removed', old })
      else if (cur.hash !== old.hash || cur.executable !== old.executable) changed.push({ path: name, status: 'modified', old, cur })
    }
    for (const [name, cur] of newMap) if (!oldMap.has(name)) changed.push({ path: name, status: 'added', cur })
    changed.sort((a, b) => sortSkillPaths(a.path, b.path))
    const toRead: Member[] = []
    for (const c of changed) { if (c.old) toRead.push(c.old); if (c.cur) toRead.push(c.cur) }
    const buffers = await readObjects(dir, toRead)
    let cursor = 0
    const files: SkillDiffFile[] = changed.map((c) => {
      const before = decodeTextBlob(c.old ? buffers[cursor++] : undefined)
      const after = decodeTextBlob(c.cur ? buffers[cursor++] : undefined)
      const binary = Boolean(before.binary || after.binary)
      const truncated = Boolean(before.truncated || after.truncated)
      return {
        path: c.path, status: c.status,
        before: binary ? '' : before.text, after: binary ? '' : after.text,
        ...(binary ? { binary: true } : {}), ...(truncated ? { truncated: true } : {}),
      }
    })
    return { source: id, slug, baseCommit, headCommit, files }
  })
}

export const route: Route = ({ method, url, body, store }) => {
  const path = url.pathname
  if (path === '/api/skill-sources') {
    if (method === 'POST') return update(store, body)
    return {
      sources: store.listSkillSources<Source>(),
      grants: listGrants(store),
      legacySkills: listLegacySkills(store),
      nodeSync: listNodeSync(store),
    } satisfies Registry
  }
  if (path === '/api/skills') {
    if (method === 'POST') {
      if (body.action === 'adopt') return store.write(() => adoptPendingSkill(store, body.source, body.slug))
      if (body.action === 'rollback') return store.write(() => rollbackSkillGrant(store, body.source, body.slug))
      if (Array.isArray(body.skills)) {
        return store.write(() =>
          body.skills.map((item: Partial<Grant>) =>
            selectSkills(store, {
              source: (body.source ?? item.source) as string,
              slug: item.slug as string,
              revision: item.revision as string,
              machines: item.machines as string[],
            }),
          ),
        )
      }
      return store.write(() => selectSkills(store, body))
    }
    return catalog(store, required(url.searchParams.get('node')))
  }
  if (path === '/api/skills/detail' && method === 'GET') {
    return skillDetail(
      store,
      required(url.searchParams.get('source'), '技能源编号'),
      required(url.searchParams.get('skill') ?? url.searchParams.get('slug'), '技能标识'),
      url.searchParams.get('ref') || undefined,
    )
  }
  if (path === '/api/skills/file' && method === 'GET') {
    return skillFile(
      store,
      required(url.searchParams.get('source'), '技能源编号'),
      required(url.searchParams.get('skill') ?? url.searchParams.get('slug'), '技能标识'),
      required(url.searchParams.get('path'), '文件路径', 500),
      url.searchParams.get('ref') || undefined,
    )
  }
  if (path === '/api/skills/diff' && method === 'GET') {
    return skillDiff(
      store,
      required(url.searchParams.get('source'), '技能源编号'),
      required(url.searchParams.get('skill') ?? url.searchParams.get('slug'), '技能标识'),
    )
  }
  if (path === '/api/skills/bundle' && method === 'GET') {
    const node = required(url.searchParams.get('node'))
    return bundle(store, node).then((bundles) => ({ node, bundles }))
  }
  if (path === '/api/skills/adopt' && method === 'POST') return store.write(() => adoptPendingSkill(store, body.source, body.slug))
}
