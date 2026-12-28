import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Fault, ensure } from '../contracts/errors.ts'
import { inside } from '../util/path.ts'

export type SkillBundleItem = { slug: string; revision: string; files: Record<string, string> }
export type SkillSyncResult = { installed: string[]; updated: string[]; removed: string[]; preservedPersonal: string[]; unchanged: string[] }
export type SkillSyncOptions = { targetDirs?: string[]; homeProjection?: 'manage' | 'none' }

type MirrorEntry = { current: string; revisions: string[]; active: boolean; updatedAt: number }
type MirrorState = { version: 1; skills: Record<string, MirrorEntry> }
type ManagedEntry = { revision: string; mirrorPath: string; updatedAt: number }
type ManagedManifest = { version: 1; managed: Record<string, ManagedEntry> }

const MIRROR_STATE = '.tycho-mirror-state.json'
const MANAGED_MANIFEST = '.tycho-managed-skills.json'
const MAX_REVS = 5
const SAFE_PART = /^(?!\.{1,2}$)(?!\.git$)(?!(?:con|prn|aux|nul|lpt\d|com\d)(?:\..*)?$)[^\x00-\x1f\\/:*?"<>|\uFFFD]+$/i
const LEGACY_MIRROR_RE = /(?:^|\/)\.tycho\/(?:[^/]+\/)*skills-mirror(?:\/|$)|(?:^|\/)host\/nodes\/[^/]+\/skills-mirror(?:\/|$)/i

export function defaultSkillTargetDirs(
  home?: string,
  env?: NodeJS.ProcessEnv,
  opts?: { includeGemini?: boolean },
): string[] {
  const useProcessEnv = home === undefined && env === undefined
  const resolvedHome = home ?? homedir()
  const resolvedEnv = env ?? (useProcessEnv ? process.env : {})
  const agentsRoot = resolvedEnv.AGENTS_HOME?.trim() || join(resolvedHome, '.agents')
  const dirs = [join(agentsRoot, 'skills')]
  const codexHome = resolvedEnv.CODEX_HOME?.trim() || join(resolvedHome, '.codex')
  if (existsSync(codexHome)) dirs.push(join(codexHome, 'skills'))
  const claudeHome = resolvedEnv.CLAUDE_CONFIG_DIR?.trim() || join(resolvedHome, '.claude')
  if (existsSync(claudeHome)) dirs.push(join(claudeHome, 'skills'))
  const geminiRoot = join(resolvedHome, '.gemini')
  if (existsSync(geminiRoot) || opts?.includeGemini) dirs.push(join(geminiRoot, 'config', 'skills'))
  const dshHome = resolvedEnv.DSH_HOME?.trim() || join(resolvedHome, '.dsh')
  if (existsSync(dshHome)) dirs.push(join(dshHome, 'skills'))
  return [...new Set(dirs.map((d) => resolve(d)))]
}

function assertPart(part: string, label: string): void {
  ensure(part.length > 0 && part.length <= 128 && !/[ .]$/.test(part) && SAFE_PART.test(part), `${label}无效`, 400, 'INVALID_SKILL_PATH')
}
function assertRev(rev: string): void {
  ensure(/^[A-Za-z0-9._-]{1,128}$/.test(rev) && rev !== '.' && rev !== '..', '技能版本号无效', 400, 'INVALID_SKILL_REVISION')
}
function assertRelPath(rel: string): void {
  ensure(typeof rel === 'string' && rel.length > 0 && rel.length <= 512 && !rel.startsWith('/'), '技能文件路径无效', 400, 'INVALID_SKILL_PATH')
  for (const seg of rel.split('/')) assertPart(seg, '技能文件路径')
}
function rawExists(p: string): boolean {
  try { lstatSync(p); return true } catch (e: any) { if (e?.code === 'ENOENT') return false; throw e }
}
function isLegacyMirrorLink(p: string, mirrorDir: string): boolean {
  try {
    if (!lstatSync(p).isSymbolicLink()) return false
    const target = resolve(dirname(p), readlinkSync(p).replace(/^\\\\\?\\/, ''))
    return inside(mirrorDir, target) || LEGACY_MIRROR_RE.test(target.replace(/\\/g, '/'))
  } catch { return false }
}
function isReplaceableLink(p: string, mirrorDir: string): boolean {
  try { if (!lstatSync(p).isSymbolicLink()) return false } catch { return false }
  try { statSync(p) } catch (e: any) { return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' || e?.code === 'ELOOP' }
  return isLegacyMirrorLink(p, mirrorDir)
}
function removeEntry(p: string): void {
  try { if (lstatSync(p).isSymbolicLink()) { try { unlinkSync(p) } catch { rmdirSync(p) }; return } } catch { return }
  rmSync(p, { recursive: true, force: true, maxRetries: 4 })
}
function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch (e: any) {
    if (e?.code === 'ENOENT') return fallback
    throw new Fault(`技能状态文件损坏: ${file}`, 500, 'SKILL_STATE_CORRUPT')
  }
}
function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}
const mirrorRoot = (nodeDataDir: string) => join(resolve(nodeDataDir), 'skills-mirror')
const loadMirror = (root: string): MirrorState => {
  const raw = readJson<Partial<MirrorState>>(join(root, MIRROR_STATE), {})
  return { version: 1, skills: raw.skills && typeof raw.skills === 'object' ? raw.skills : {} }
}
const loadManaged = (dir: string): ManagedManifest => {
  const raw = readJson<Partial<ManagedManifest>>(join(dir, MANAGED_MANIFEST), {})
  return { version: 1, managed: raw.managed && typeof raw.managed === 'object' ? raw.managed : {} }
}

function materialize(slugDir: string, rev: string, files: Record<string, string>): string {
  mkdirSync(slugDir, { recursive: true, mode: 0o700 })
  const dest = join(slugDir, rev)
  if (rawExists(dest)) return dest
  const stage = join(slugDir, `.stage-${rev}-${randomBytes(6).toString('hex')}`)
  mkdirSync(stage, { recursive: true, mode: 0o700 })
  try {
    const root = resolve(stage)
    for (const [rel, content] of Object.entries(files)) {
      assertRelPath(rel)
      ensure(typeof content === 'string', '技能文件内容必须为字符串', 400, 'INVALID_SKILL_CONTENT')
      const out = resolve(root, rel)
      ensure(inside(root, out), '技能文件路径越界', 400, 'INVALID_SKILL_PATH')
      mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
      writeFileSync(out, content, 'utf8')
    }
    renameSync(stage, dest)
    return dest
  } catch (err) {
    rmSync(stage, { recursive: true, force: true, maxRetries: 4 })
    throw err
  }
}

function swapDir(targetDir: string, slug: string, srcDir: string): void {
  const dest = join(targetDir, slug)
  const nonce = randomBytes(6).toString('hex')
  const stage = join(targetDir, `.tycho-stage-${slug}-${nonce}`)
  const backup = join(targetDir, `.tycho-prev-${slug}-${nonce}`)
  cpSync(srcDir, stage, { recursive: true, errorOnExist: true })
  let backed = false
  try {
    if (rawExists(dest)) { renameSync(dest, backup); backed = true }
    renameSync(stage, dest)
    if (backed) removeEntry(backup)
  } catch (err) {
    rmSync(stage, { recursive: true, force: true, maxRetries: 4 })
    if (backed && !rawExists(dest) && rawExists(backup)) renameSync(backup, dest)
    throw err
  }
}

export function syncSkillsOnNode(nodeDataDir: string, bundles: SkillBundleItem[], opts?: SkillSyncOptions): SkillSyncResult {
  ensure(typeof nodeDataDir === 'string' && nodeDataDir.trim(), '节点数据目录无效', 400, 'INVALID_ARGUMENT')
  ensure(Array.isArray(bundles), '技能包列表无效', 400, 'INVALID_ARGUMENT')
  const seen = new Set<string>()
  for (const item of bundles) {
    assertPart(item.slug, '技能标识')
    assertRev(item.revision)
    ensure(item.files && typeof item.files === 'object' && !Array.isArray(item.files), '技能文件集合无效')
    const key = item.slug.normalize('NFC').toLowerCase()
    ensure(!seen.has(key), `存在重复的技能标识: ${item.slug}`, 409, 'DUPLICATE_SKILL_SLUG')
    seen.add(key)
  }

  const root = mirrorRoot(nodeDataDir)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const state = loadMirror(root)
  const targetDirs = opts?.homeProjection === 'none' ? [] : [...new Set((opts?.targetDirs ?? defaultSkillTargetDirs()).map((d) => resolve(d)))]
  const now = Date.now()
  const incoming = new Map<string, { item: SkillBundleItem; mirrorPath: string; mirrorStatus: 'installed' | 'updated' | 'unchanged' }>()

  for (const item of bundles) {
    const slugDir = join(root, item.slug)
    const mirrorPath = materialize(slugDir, item.revision, item.files)
    const prev = state.skills[item.slug]
    const mirrorStatus = !prev || !prev.active ? 'installed' : prev.current !== item.revision ? 'updated' : 'unchanged'
    const history = [...(prev?.revisions ?? []).filter((r) => r !== item.revision), item.revision]
    while (history.length > MAX_REVS) {
      const evicted = history.shift()!
      if (evicted !== item.revision) rmSync(join(slugDir, evicted), { recursive: true, force: true, maxRetries: 4 })
    }
    state.skills[item.slug] = { current: item.revision, revisions: history, active: true, updatedAt: now }
    incoming.set(item.slug, { item, mirrorPath, mirrorStatus })
  }

  const mirrorRemoved: string[] = []
  for (const [slug, entry] of Object.entries(state.skills)) {
    if (entry.active && !incoming.has(slug)) { entry.active = false; entry.updatedAt = now; mirrorRemoved.push(slug) }
  }
  writeJsonAtomic(join(root, MIRROR_STATE), state)

  const result: SkillSyncResult = { installed: [], updated: [], removed: [], preservedPersonal: [], unchanged: [] }
  if (!targetDirs.length) {
    for (const [slug, info] of incoming) result[info.mirrorStatus].push(slug)
    result.removed.push(...mirrorRemoved)
    return result
  }

  const flags = new Map([...incoming.keys()].map((s) => [s, { installed: false, updated: false, unchanged: false, preserved: false }]))
  const removedManaged = new Set<string>()
  for (const targetDir of targetDirs) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 })
    const manifest = loadManaged(targetDir)
    for (const [slug, { item, mirrorPath }] of incoming) {
      const dest = join(targetDir, slug)
      const existsOnDisk = rawExists(dest)
      const managed = manifest.managed[slug]
      const replaceable = existsOnDisk && isReplaceableLink(dest, root)
      const f = flags.get(slug)!
      if (existsOnDisk && !managed && !replaceable) { f.preserved = true; continue } // 同名个人安装保留: never overwrite or delete
      if (managed && existsOnDisk && !replaceable && managed.revision === item.revision) { f.unchanged = true; continue }
      swapDir(targetDir, slug, mirrorPath)
      manifest.managed[slug] = { revision: item.revision, mirrorPath, updatedAt: now }
      if (managed && existsOnDisk && !replaceable) f.updated = true
      else f.installed = true
    }
    for (const slug of Object.keys(manifest.managed)) {
      if (incoming.has(slug)) continue
      const dest = join(targetDir, slug)
      if (rawExists(dest)) removeEntry(dest)
      delete manifest.managed[slug]
      removedManaged.add(slug)
    }
    for (const name of readdirSync(targetDir)) {
      if (name.startsWith('.') || incoming.has(name) || manifest.managed[name]) continue
      const dest = join(targetDir, name)
      if (isLegacyMirrorLink(dest, root)) { removeEntry(dest); removedManaged.add(name) }
    }
    writeJsonAtomic(join(targetDir, MANAGED_MANIFEST), manifest)
  }

  for (const [slug, f] of flags) {
    if (f.preserved) result.preservedPersonal.push(slug)
    if (f.updated) result.updated.push(slug)
    else if (f.installed) result.installed.push(slug)
    else if (f.unchanged && !f.preserved) result.unchanged.push(slug)
  }
  result.removed.push(...removedManaged)
  return result
}

export function rollbackSkillOnNode(nodeDataDir: string, slug: string, opts?: { targetDirs?: string[] }): { slug: string; restoredRevision: string } {
  ensure(typeof nodeDataDir === 'string' && nodeDataDir.trim(), '节点数据目录无效', 400, 'INVALID_ARGUMENT')
  assertPart(slug, '技能标识')
  const root = mirrorRoot(nodeDataDir)
  const state = loadMirror(root)
  const entry = state.skills[slug]
  ensure(entry && entry.revisions.length >= 2, `技能 ${slug} 没有可回退的上一版本`, 409, 'SKILL_NO_PREVIOUS_REVISION')

  const history = entry.revisions.slice(0, -1)
  const restoredRevision = history[history.length - 1]!
  const mirrorPath = join(root, slug, restoredRevision)
  ensure(existsSync(mirrorPath), `上一技能版本镜像已缺失: ${restoredRevision}`, 404, 'SKILL_MIRROR_MISSING')
  const now = Date.now()
  state.skills[slug] = { current: restoredRevision, revisions: history, active: true, updatedAt: now }
  writeJsonAtomic(join(root, MIRROR_STATE), state)

  const explicit = opts?.targetDirs?.map((d) => resolve(d))
  for (const targetDir of explicit ? [...new Set(explicit)] : defaultSkillTargetDirs()) {
    const manifestPath = join(targetDir, MANAGED_MANIFEST)
    if (!explicit && !existsSync(manifestPath)) continue
    const manifest = loadManaged(targetDir)
    const managed = manifest.managed[slug]
    const dest = join(targetDir, slug)
    if (rawExists(dest) && !managed && !isReplaceableLink(dest, root)) continue // Preserve personal install even during rollback
    if (!explicit && !managed) continue
    mkdirSync(targetDir, { recursive: true, mode: 0o700 })
    swapDir(targetDir, slug, mirrorPath)
    manifest.managed[slug] = { revision: restoredRevision, mirrorPath, updatedAt: now }
    writeJsonAtomic(manifestPath, manifest)
  }
  return { slug, restoredRevision }
}
