import { Document, isMap, parseDocument } from 'yaml'
import type { Project } from '../../../contracts/api.ts'
import type { Language } from '../../i18n.ts'

export const PINNED_WIKI_PATHS = ['index.md', 'README.md', 'SCHEMA.md'] as const

export type VaultGrant = {
  readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string; unrestrictedRead?: boolean
}
export type EffectiveVaultAccess = {
  mode: 'direct' | 'inherited' | 'override' | 'none'
  inheritedFrom?: string
  readPrefixes?: string[]
  writePrefixes?: string[]
  pinnedCommit?: string
  writable: boolean
}
export type VaultFolderEntry = { path: string; count: number }
export type AudienceProject = {
  id: string; name: string; parent?: string; mode: 'direct' | 'inherited' | 'override'
}
export type Vault = {
  id: string; name: string; projects: string[]; branch: string; remote?: string; commit?: string; count?: number
  readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string; grants?: Record<string, VaultGrant>
  effectiveAccess?: Record<string, EffectiveVaultAccess>
  folders?: VaultFolderEntry[]
}
export type PageSummary = {
  page_id: string; path: string; title: string; summary?: string; status?: string; loading?: string
  always_load?: boolean; tags?: string[]; review_after?: string | number; stale?: boolean
  commit?: string; links?: string[]; updated_at?: string; vault_id?: string
}
export type FullPage = PageSummary & {
  content: string; body: string; blob: string; commit: string; cite: string; content_sha256?: string
  raw_frontmatter?: string; owner?: unknown; scope?: unknown; superseded_by?: unknown
  locked_sections?: string[]; links?: string[]; backlinks: PageSummary[]
  audienceProjects?: AudienceProject[]
}
export type Revision = { time: string; commit: string; parent?: string; title: string }
export type LintIssueRow = {
  kind: 'broken_link' | 'overdue_review' | 'conflict_marker' | 'other'
  path: string; message: string; target?: string
}
export type WikiMode = 'home' | 'read' | 'edit' | 'graph'
export type TocItem = { id: string; text: string; level: 1 | 2 | 3 }
export type FrontmatterFields = {
  title: string; summary: string; tags: string[]; alwaysLoad: boolean; reviewAfter: string
}
export type ParsedFrontmatter = FrontmatterFields & {
  hasFrontmatter: boolean; body: string; rawMeta: Record<string, unknown>
}
export type WikiSpaceGroup = {
  key: string; label: string; folderPrefix: string; project?: Project; pages: PageSummary[]
}
export type BodySegment =
  | { kind: 'normal'; text: string }
  | { kind: 'locked'; lockId?: string; text: string }
export type FolderOption = { value: string; label: string }

const FRONT_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i
const OPAQUE_ID_RE = /^[0-9a-zA-Z_-]{20,}$/

/** Bilingual helper preferring official `i18n.ts` lookup via `trLabel` with inline English fallback. */
export function wt(
  trLabel: (key: string | undefined, fallback: string) => string,
  lang: Language,
  zh: string,
  en: string,
  ...values: Array<string | number>
): string {
  const looked = trLabel(undefined, zh)
  const raw = lang === 'en' && looked === zh ? en : looked
  return values.length ? raw.replace(/\{(\d+)\}/g, (p, i) => String(values[Number(i)] ?? p)) : raw
}

function decodePathSafe(raw: string): string {
  try { return decodeURIComponent(raw) } catch { return raw }
}

export function normalizePath(basePath: string, rel: string): string {
  const clean = rel.split(/[?#]/)[0]!.trim().replaceAll('\\', '/')
  if (!clean) return ''
  const decoded = decodePathSafe(clean).replaceAll('\\', '/')
  const parts = decoded.startsWith('/') ? [] : basePath.split('/').slice(0, -1)
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return ''
      parts.pop()
    } else parts.push(seg)
  }
  return parts.join('/')
}

export function resolveWikiTarget(
  pages: ReadonlyArray<PageSummary>, cur: string, raw: string, kind: 'link' | 'wikilink',
): string | null {
  const stripped = (kind === 'wikilink' ? raw.split('|')[0]! : raw).split('#')[0]!.split('?')[0]!.trim()
  if (!stripped) return null
  const target = decodePathSafe(stripped).replaceAll('\\', '/')
  const lo = target.toLowerCase()
  const isMd = lo.endsWith('.md')
  const md = isMd ? target : `${target}.md`
  const mdLo = md.toLowerCase()
  if (kind === 'link') {
    const norm = normalizePath(cur, stripped), nl = norm.toLowerCase()
    if (nl) {
      const nmd = nl.endsWith('.md') ? nl : `${nl}.md`
      const hit = pages.find((p) => p.path.toLowerCase() === nl || p.path.toLowerCase() === nmd)
      if (hit) return hit.path
    }
  }
  const direct = pages.find((p) => p.path.toLowerCase() === lo || p.path.toLowerCase() === mdLo || p.page_id.toLowerCase() === lo)
  if (direct) return direct.path
  const relNorm = normalizePath(cur, md).toLowerCase()
  if (relNorm) {
    const relHit = pages.find((p) => p.path.toLowerCase() === relNorm)
    if (relHit) return relHit.path
  }
  if (!target.includes('/') && !isMd) {
    const baseHit = pages.find((p) => {
      const base = p.path.split('/').pop()?.toLowerCase() ?? ''
      return base === lo || base === mdLo || p.title.toLowerCase() === lo
    })
    if (baseHit) return baseHit.path
  }
  return null
}

export function stripFrontmatter(raw: string): string {
  const m = FRONT_RE.exec(raw)
  return m && m.index === 0 ? raw.slice(m[0].length) : raw
}

export function normalizeTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))]
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean))]
  }
  return []
}

export function formatMetaValue(v: unknown): string {
  if (v == null) return ''
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean).join(', ')
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
}

export function formatReviewDate(v: unknown): string {
  if (v instanceof Date && Number.isFinite(v.getTime())) return v.toISOString().slice(0, 10)
  const raw = v == null ? '' : String(v).trim()
  if (!raw) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : raw
}

export function parsePageFrontmatter(rawContent: string, fallbackTitle = ''): ParsedFrontmatter {
  const m = FRONT_RE.exec(rawContent)
  if (!m || m.index !== 0) {
    const h1 = /^#[ \t]+(.+)$/m.exec(rawContent)?.[1]?.trim() ?? ''
    return {
      title: h1 || fallbackTitle, summary: '', tags: [], alwaysLoad: false,
      reviewAfter: '', hasFrontmatter: false, body: rawContent, rawMeta: {},
    }
  }
  const body = rawContent.slice(m[0].length).replace(/^\r?\n/, '')
  let rawMeta: Record<string, unknown> = {}
  try {
    const doc = parseDocument(m[1]!, { prettyErrors: false })
    if (!doc.errors.length && doc.contents && isMap(doc.contents)) {
      rawMeta = (doc.toJS({ maxAliasCount: 32 }) ?? {}) as Record<string, unknown>
    }
  } catch { rawMeta = {} }
  const h1 = /^#[ \t]+(.+)$/m.exec(body)?.[1]?.trim() ?? ''
  return {
    title: (typeof rawMeta.title === 'string' && rawMeta.title.trim()) || h1 || fallbackTitle,
    summary: typeof rawMeta.summary === 'string' ? rawMeta.summary.trim() : '',
    tags: normalizeTags(rawMeta.tags),
    alwaysLoad: rawMeta.always_load === true || rawMeta.loading === 'resident',
    reviewAfter: formatReviewDate(rawMeta.review_after),
    hasFrontmatter: true,
    body,
    rawMeta,
  }
}

export function serializePageFrontmatter(
  rawOriginal: string | undefined, fields: FrontmatterFields, body: string,
): string {
  const orig = rawOriginal ?? ''
  const eol = orig.includes('\r\n') ? '\r\n' : '\n'
  const bom = orig.startsWith('\uFEFF') ? '\uFEFF' : ''
  const m = FRONT_RE.exec(orig)
  const hasOrigFront = Boolean(m && m.index === 0)
  const cleanBody = body.replace(/^\r?\n+/, '')

  let doc = new Document({})
  if (hasOrigFront && m) {
    try {
      const parsed = parseDocument(m[1]!, { prettyErrors: false })
      if (!parsed.errors.length && (!parsed.contents || isMap(parsed.contents))) {
        doc = parsed.contents ? parsed : new Document({})
      }
    } catch { doc = new Document({}) }
  }

  const setOrDel = (k: string, v: unknown, keep: boolean) => { if (keep) doc.set(k, v); else doc.delete(k) }
  const tags = normalizeTags(fields.tags)
  const rawExistingTags = doc.has('tags') ? doc.get('tags') : undefined
  const existingTags = normalizeTags(
    rawExistingTags && typeof rawExistingTags === 'object' && 'toJSON' in rawExistingTags
      ? (rawExistingTags as { toJSON(): unknown }).toJSON()
      : rawExistingTags,
  )
  const tagsSame = existingTags.length === tags.length && existingTags.every((t, i) => t === tags[i])
  setOrDel('title', fields.title.trim(), Boolean(fields.title.trim()))
  setOrDel('summary', fields.summary.trim(), Boolean(fields.summary.trim()))
  if (!tagsSame || tags.length === 0) setOrDel('tags', tags, tags.length > 0)
  if (fields.alwaysLoad) {
    doc.set('always_load', true)
    if (doc.has('loading')) doc.set('loading', 'resident')
  } else {
    doc.delete('always_load')
    if (doc.get('loading') === 'resident') doc.delete('loading')
  }
  setOrDel('review_after', fields.reviewAfter.trim(), Boolean(fields.reviewAfter.trim()))

  const isEmpty = !doc.contents || (isMap(doc.contents) && doc.contents.items.length === 0)
  if (isEmpty && !hasOrigFront) return cleanBody
  const yamlText = doc.toString({ lineWidth: 0 }).trimEnd().replace(/\r?\n/g, eol)
  return yamlText ? `${bom}---${eol}${yamlText}${eol}---${eol}${eol}${cleanBody}` : cleanBody
}

/** Fence-aware splitter for `<!-- tycho:human-locked -->` blocks in Read mode. */
export function splitLockedSections(body: string): BodySegment[] {
  if (!body.includes('tycho:human-locked')) return [{ kind: 'normal', text: body }]
  const segments: BodySegment[] = []
  let buf: string[] = [], inLocked = false, lockId: string | undefined, fenceChar = '', fenceLen = 0
  const flush = () => {
    const text = buf.join('\n').trim()
    buf = []
    if (text) segments.push(inLocked ? { kind: 'locked', lockId, text } : { kind: 'normal', text })
  }
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    const fence = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fence) {
      const ch = fence[1]![0]!, len = fence[1]!.length
      if (!fenceChar) { fenceChar = ch; fenceLen = len }
      else if (ch === fenceChar && len >= fenceLen && trimmed === ch.repeat(len)) { fenceChar = ''; fenceLen = 0 }
      buf.push(line)
      continue
    }
    if (!fenceChar) {
      const openM = /^<!--\s*tycho:human-locked(?::([\w.-]+))?\s*-->$/.exec(trimmed)
      if (openM && !inLocked) { flush(); inLocked = true; lockId = openM[1] || undefined; continue }
      if (/^<!--\s*\/tycho:human-locked\s*-->$/.test(trimmed) && inLocked) { flush(); inLocked = false; lockId = undefined; continue }
    }
    buf.push(line)
  }
  flush()
  return segments.length ? segments : [{ kind: 'normal', text: body }]
}

export function fmtRelativeTime(iso: string | undefined, lang: Language): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.round((ts - Date.now()) / 1000), absSec = Math.abs(diffSec)
  const locale = lang === 'en' ? 'en-US' : 'zh-CN'
  if (absSec < 60) return lang === 'en' ? 'Just now' : '刚刚'
  if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
    if (absSec < 3600) return rtf.format(Math.round(diffSec / 60), 'minute')
    if (absSec < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour')
    if (absSec < 86400 * 7) return rtf.format(Math.round(diffSec / 86400), 'day')
  }
  return new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit' }).format(new Date(ts))
}

const isOpaqueSeg = (seg: string) => ULID_RE.test(seg) || (OPAQUE_ID_RE.test(seg) && /[0-9]/.test(seg) && !seg.includes(' '))

export function buildFolderLabels(
  projects: ReadonlyArray<Project>, lang: Language, pages?: ReadonlyArray<PageSummary>,
): Record<string, string> {
  const labels: Record<string, string> = lang === 'en'
    ? { general: 'General', domains: 'Domains', playbooks: 'Playbooks', env: 'Environments', projects: 'Projects', leads: 'Leads' }
    : { general: '通用规范', domains: '领域知识', playbooks: '操作手册', env: '环境定位', projects: '项目文档', leads: '分管' }
  const projectById = new Map(projects.map((p) => [p.id, p]))
  for (const p of projects) { labels[`projects/${p.id}`] = p.name; labels[p.id] = p.name }
  if (pages) {
    const archivedLabel = lang === 'en' ? 'Archived project' : '已归档项目'
    for (const page of pages) {
      const parts = page.path.replaceAll('\\', '/').split('/').filter(Boolean)
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i]!, fp = parts.slice(0, i + 1).join('/')
        if (!labels[fp] && !labels[seg] && i === 1 && parts[0] === 'projects' && !projectById.has(seg) && isOpaqueSeg(seg)) {
          labels[fp] = archivedLabel
          labels[seg] = archivedLabel
        }
      }
    }
  }
  return labels
}

export function humanizeBreadcrumbs(path: string, folderLabels: Readonly<Record<string, string>>) {
  const dirs = path.replaceAll('\\', '/').split('/').filter(Boolean).slice(0, -1)
  return dirs.map((segment, idx) => {
    const folderPath = dirs.slice(0, idx + 1).join('/')
    return { segment, folderPath, label: folderLabels[folderPath] ?? folderLabels[segment] ?? segment }
  })
}

export function humanizeFolderPath(folderPath: string, folderLabels: Readonly<Record<string, string>>, lang: Language): string {
  const clean = folderPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (!clean) return lang === 'en' ? 'General & Index' : '通用与索引'
  const parts = clean.split('/').filter(Boolean)
  if (parts.length === 2 && parts[0] === 'projects' && folderLabels[clean]) return folderLabels[clean]!
  return parts.map((seg, i) => folderLabels[parts.slice(0, i + 1).join('/')] ?? folderLabels[seg] ?? seg).join(' / ')
}

function matchProjectByFolder(seg: string, projects: ReadonlyArray<Project>): Project | undefined {
  const lo = seg.toLowerCase()
  return projects.find((p) => p.id === seg || p.name.toLowerCase() === lo || p.name.toLowerCase().replace(/\s+/g, '-') === lo)
}

export function groupPagesBySpace(
  pages: ReadonlyArray<PageSummary>, projects: ReadonlyArray<Project>,
  folderLabels: Readonly<Record<string, string>>, lang: Language,
): WikiSpaceGroup[] {
  const projectById = new Map(projects.map((p) => [p.id, p]))
  const map = new Map<string, WikiSpaceGroup>()
  const pinIdx = new Map(PINNED_WIKI_PATHS.map((p, i) => [p.toLowerCase(), i]))
  for (const page of pages) {
    if (page.status === 'deprecated') continue
    const parts = page.path.replaceAll('\\', '/').replace(/^\/+/, '').split('/').filter(Boolean)
    let key = '__root__', label = lang === 'en' ? 'General & Index' : '通用与索引', folderPrefix = ''
    let linkedProject: Project | undefined
    if (parts.length >= 3 && parts[0] === 'projects') {
      const pid = parts[1]!
      folderPrefix = `projects/${pid}`; linkedProject = projectById.get(pid)
      label = linkedProject?.name ?? folderLabels[folderPrefix] ?? (lang === 'en' ? 'Archived project' : '已归档项目')
      key = `__space__:${label.trim().toLowerCase()}`
    } else if (parts.length >= 2) {
      const top = parts[0]!
      folderPrefix = top; linkedProject = matchProjectByFolder(top, projects)
      label = folderLabels[top] ?? linkedProject?.name ?? top
      key = `__space__:${label.trim().toLowerCase()}`
    }
    let group = map.get(key)
    if (!group) {
      group = { key, label, folderPrefix, project: linkedProject, pages: [] }
      map.set(key, group)
    } else {
      if (group.folderPrefix.startsWith('projects/') && !folderPrefix.startsWith('projects/')) {
        group.folderPrefix = folderPrefix
      }
      if (!group.project && linkedProject) group.project = linkedProject
    }
    group.pages.push(page)
  }
  for (const group of map.values()) {
    group.pages.sort((a, b) => {
      const pa = pinIdx.get(a.path.toLowerCase()), pb = pinIdx.get(b.path.toLowerCase())
      if (pa !== undefined || pb !== undefined) return pa !== undefined && pb !== undefined ? pa - pb : pa !== undefined ? -1 : 1
      const ta = a.updated_at ? Date.parse(a.updated_at) : 0, tb = b.updated_at ? Date.parse(b.updated_at) : 0
      return ta !== tb ? tb - ta : a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })
    })
  }
  return [...map.values()].sort((a, b) => {
    if (a.key === '__root__') return -1
    if (b.key === '__root__') return 1
    return b.pages.length !== a.pages.length ? b.pages.length - a.pages.length : a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
  })
}

export function extractFolderOptions(
  pages: ReadonlyArray<PageSummary>, folderLabels: Readonly<Record<string, string>>,
  lang: Language, extraFolders?: ReadonlyArray<string>,
): FolderOption[] {
  const seen = new Set<string>([''])
  for (const f of extraFolders ?? []) {
    const clean = f.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
    if (clean) seen.add(clean)
  }
  for (const p of pages) {
    const parts = p.path.replaceAll('\\', '/').split('/').filter(Boolean)
    if (parts.length < 2) continue
    seen.add(parts.slice(0, -1).join('/'))
    if (parts.length > 2 && parts[0] !== 'projects') seen.add(parts[0]!)
  }
  return [...seen]
    .sort((a, b) => (!a ? -1 : !b ? 1 : humanizeFolderPath(a, folderLabels, lang).localeCompare(humanizeFolderPath(b, folderLabels, lang), undefined, { sensitivity: 'base' })))
    .map((value) => ({ value, label: humanizeFolderPath(value, folderLabels, lang) }))
}

export function extractTopLevelFolders(pages: ReadonlyArray<PageSummary>): string[] {
  const dirs = new Set<string>()
  for (const p of pages) {
    const parts = p.path.replaceAll('\\', '/').split('/').filter(Boolean)
    if (parts.length < 2) continue
    if (parts[0] === 'projects') {
      if (parts.length >= 3 && !isOpaqueSeg(parts[1]!)) dirs.add(`projects/${parts[1]}`)
    } else if (!isOpaqueSeg(parts[0]!)) {
      dirs.add(parts[0]!)
    }
  }
  return [...dirs].sort()
}

export function normalizeFolderPrefix(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').trim()
}

export function uniqueFolderPrefixes(list: ReadonlyArray<string>): string[] {
  return [...new Set(list.map(normalizeFolderPrefix).filter(Boolean))]
}

export function pathMatchesPrefix(pagePath: string, prefix: string): boolean {
  const normPath = pagePath.replaceAll('\\', '/').replace(/^\/+/, '')
  const normPrefix = normalizeFolderPrefix(prefix)
  if (!normPrefix) return true
  return normPath === normPrefix || normPath.startsWith(`${normPrefix}/`)
}

/** Merge writable prefixes into scoped readable prefixes so 403 contradictions cannot be saved. */
export function ensureWriteReadable(
  readPrefixes: ReadonlyArray<string>,
  writePrefixes: ReadonlyArray<string>,
): string[] {
  const reads = uniqueFolderPrefixes(readPrefixes)
  const writes = uniqueFolderPrefixes(writePrefixes)
  const out = [...reads]
  for (const w of writes) {
    if (!out.some((r) => pathMatchesPrefix(w, r))) out.push(w)
  }
  return out
}

export function resolveEffectiveAccess(
  vault: Vault | undefined,
  project: Project | undefined,
  allProjects: ReadonlyArray<Project>,
  visited: Set<string> = new Set(),
): EffectiveVaultAccess {
  if (!vault || !project || visited.has(project.id)) return { mode: 'none', writable: false }
  const fromBackend = vault.effectiveAccess?.[project.id]
  if (fromBackend) return fromBackend

  visited.add(project.id)
  const parent = project.parent
    ? allProjects.find((p) => p.id === project.parent && !p.archived)
    : undefined
  const parentAccess = parent
    ? resolveEffectiveAccess(vault, parent, allProjects, visited)
    : { mode: 'none' as const, writable: false }

  const ownGrant = vault.grants?.[project.id]
  const ownDirect = vault.projects.includes(project.id)

  if (parent && parentAccess.mode !== 'none') {
    if (ownGrant) {
      const readPrefixes = ownGrant.unrestrictedRead
        ? undefined
        : (ownGrant.readPrefixes !== undefined ? ownGrant.readPrefixes : parentAccess.readPrefixes)
      const writePrefixes = ownGrant.writePrefixes !== undefined ? ownGrant.writePrefixes : parentAccess.writePrefixes
      const pinnedCommit = parentAccess.pinnedCommit ?? ownGrant.pinnedCommit
      const writable = !pinnedCommit && (writePrefixes !== undefined ? writePrefixes.length > 0 : parentAccess.writable)
      return { mode: 'override', inheritedFrom: parent.id, readPrefixes, writePrefixes, pinnedCommit, writable }
    }
    return {
      mode: 'inherited',
      inheritedFrom: parent.id,
      readPrefixes: parentAccess.readPrefixes,
      writePrefixes: parentAccess.writePrefixes,
      pinnedCommit: parentAccess.pinnedCommit,
      writable: parentAccess.writable,
    }
  }

  if (ownGrant || ownDirect) {
    const readPrefixes = ownGrant
      ? (ownGrant.unrestrictedRead ? undefined : ownGrant.readPrefixes)
      : vault.readPrefixes
    const writePrefixes = ownGrant?.writePrefixes !== undefined ? ownGrant.writePrefixes : vault.writePrefixes
    const pinnedCommit = ownGrant?.pinnedCommit ?? vault.pinnedCommit
    const writable = !pinnedCommit && (writePrefixes !== undefined ? writePrefixes.length > 0 : true)
    return { mode: 'direct', readPrefixes, writePrefixes, pinnedCommit, writable }
  }
  return { mode: 'none', writable: false }
}

export function isProjectVaultReadOnly(
  vault: Vault | undefined,
  project: Project | undefined,
  allProjects: ReadonlyArray<Project>,
): boolean {
  if (!project || !vault) return false
  const access = resolveEffectiveAccess(vault, project, allProjects)
  if (access.mode === 'none') return true
  return !access.writable || Boolean(access.pinnedCommit)
}

export function getProjectDefaultFolder(
  vault: Vault | undefined,
  project: Project | undefined,
  allProjects: ReadonlyArray<Project>,
): string {
  if (!project || !vault) return ''
  const access = resolveEffectiveAccess(vault, project, allProjects)
  return normalizeFolderPrefix(access.writePrefixes?.[0] ?? '')
}

export function extractVaultFolders(
  vault: Vault | undefined,
  pages?: ReadonlyArray<PageSummary>,
  extraFolders?: ReadonlyArray<string>,
): VaultFolderEntry[] {
  const counts = new Map<string, number>()
  for (const entry of vault?.folders ?? []) {
    const clean = normalizeFolderPrefix(entry.path)
    if (clean) counts.set(clean, Math.max(counts.get(clean) ?? 0, entry.count))
  }
  if (pages?.length) {
    const pageCounts = new Map<string, number>()
    for (const p of pages) {
      if (p.status === 'deprecated') continue
      const parts = p.path.replaceAll('\\', '/').split('/').filter(Boolean)
      for (let i = 0; i < parts.length - 1; i++) {
        const fp = parts.slice(0, i + 1).join('/')
        pageCounts.set(fp, (pageCounts.get(fp) ?? 0) + 1)
      }
    }
    for (const [fp, cnt] of pageCounts) {
      if (!counts.has(fp)) counts.set(fp, cnt)
    }
  }
  for (const dir of extraFolders ?? []) {
    const clean = normalizeFolderPrefix(dir)
    if (clean && !counts.has(clean)) counts.set(clean, 0)
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(([path, count]) => ({ path, count }))
}

export function derivePageAudienceProjects(
  pagePath: string,
  vault: Vault | undefined,
  allProjects: ReadonlyArray<Project>,
  backendAudience?: ReadonlyArray<AudienceProject>,
): AudienceProject[] {
  if (Array.isArray(backendAudience)) return [...backendAudience]
  if (!vault || !pagePath) return []
  const active = allProjects.filter((p) => !p.archived)
  const out: AudienceProject[] = []
  for (const p of active) {
    const access = resolveEffectiveAccess(vault, p, allProjects)
    if (access.mode === 'none') continue
    const reads = access.readPrefixes
    const canRead = !reads || reads.length === 0 || reads.some((pre) => pathMatchesPrefix(pagePath, pre))
    if (!canRead) continue
    out.push({ id: p.id, name: p.name, ...(p.parent ? { parent: p.parent } : {}), mode: access.mode })
  }
  return out
}

export type FolderTreeNode = {
  path: string; segment: string; label: string; count: number; children: FolderTreeNode[]
}

export function buildFolderScopeTree(
  folders: ReadonlyArray<VaultFolderEntry>,
  selected: ReadonlyArray<string>,
  folderLabels: Readonly<Record<string, string>>,
): FolderTreeNode[] {
  const countMap = new Map<string, number>()
  const allPaths = new Set<string>()
  for (const f of folders) {
    const clean = normalizeFolderPrefix(f.path)
    if (!clean) continue
    allPaths.add(clean)
    countMap.set(clean, Math.max(countMap.get(clean) ?? 0, f.count))
  }
  for (const sel of selected) {
    const clean = normalizeFolderPrefix(sel)
    if (clean) allPaths.add(clean)
  }
  const nodeMap = new Map<string, FolderTreeNode>()
  const roots: FolderTreeNode[] = []
  const ensureNode = (fullPath: string): FolderTreeNode => {
    const existing = nodeMap.get(fullPath)
    if (existing) return existing
    const parts = fullPath.split('/')
    const seg = parts[parts.length - 1]!
    const node: FolderTreeNode = {
      path: fullPath,
      segment: seg,
      label: folderLabels[fullPath] ?? folderLabels[seg] ?? seg,
      count: countMap.get(fullPath) ?? 0,
      children: [],
    }
    nodeMap.set(fullPath, node)
    if (parts.length > 1) ensureNode(parts.slice(0, -1).join('/')).children.push(node)
    else roots.push(node)
    return node
  }
  for (const p of allPaths) ensureNode(p)
  const sortNodes = (list: FolderTreeNode[]) => {
    list.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }))
    for (const n of list) sortNodes(n.children)
  }
  sortNodes(roots)
  return roots
}

export function filterFolderScopeTree(
  nodes: ReadonlyArray<FolderTreeNode>,
  query: string,
  folderLabels: Readonly<Record<string, string>>,
  lang: Language,
): FolderTreeNode[] {
  if (!query) return [...nodes]
  const q = query.toLowerCase()
  const out: FolderTreeNode[] = []
  for (const node of nodes) {
    const human = humanizeFolderPath(node.path, folderLabels, lang).toLowerCase()
    const selfHit = node.path.toLowerCase().includes(q) || node.label.toLowerCase().includes(q) || human.includes(q)
    const childHits = filterFolderScopeTree(node.children, query, folderLabels, lang)
    if (selfHit || childHits.length > 0) out.push({ ...node, children: selfHit ? node.children : childHits })
  }
  return out
}

export function validateNewFolderPath(raw: string): { path?: string; error?: 'empty' | 'invalid' } {
  const clean = normalizeFolderPrefix(raw)
  if (!clean) return { error: 'empty' }
  const parts = clean.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || /[<>:"|?*\x00-\x1f]/.test(seg))) {
    return { error: 'invalid' }
  }
  return { path: parts.join('/') }
}

export function matchExistingVaultFolder(project: Project, folders: ReadonlyArray<VaultFolderEntry>): string | undefined {
  const nameLo = project.name.trim().toLowerCase()
  const slugLo = slugifyTitle(project.name).toLowerCase()
  return folders.find((f) => {
    const lo = f.path.toLowerCase()
    return lo === nameLo || lo === slugLo || lo === `projects/${nameLo}` || lo === `projects/${slugLo}`
  })?.path
}

export function formatWikiProjectLabel(project: Pick<Project, 'name' | 'parent'>, allProjects: ReadonlyArray<Project>): string {
  if (!project.parent) return project.name
  const parent = allProjects.find((p) => p.id === project.parent)
  return parent ? `${parent.name} · ${project.name}` : project.name
}

export function slugifyTitle(title: string): string {
  return (
    title.trim().replace(/[\\:*?"<>|@\x00-\x1f/]+/g, ' ').replace(/^\.+|\.+$/g, '')
      .replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 72) || 'untitled'
  )
}

export function buildPagePath(folderPrefix: string, slugOrName: string): string {
  const folder = folderPrefix.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  const raw = slugOrName.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  const base = raw.toLowerCase().endsWith('.md') ? raw : `${slugifyTitle(raw)}.md`
  return folder ? `${folder}/${base}` : base
}

export function normalizeLintIssues(raw: unknown): LintIssueRow[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item: unknown) => {
    if (typeof item === 'string') return { kind: 'other' as const, path: '', message: item }
    const obj = item as Record<string, unknown>, k = obj?.kind || obj?.type
    const kind: LintIssueRow['kind'] = k === 'broken_link' || k === 'overdue_review' || k === 'conflict_marker' ? k : 'other'
    return { kind, path: String(obj?.path ?? ''), message: String(obj?.message || obj?.target || ''), target: obj?.target ? String(obj.target) : undefined }
  })
}

export function buildWikiPageParams(opts: { vaultId: string; path: string; commit?: string; projectId?: string }): URLSearchParams {
  const cite = `wiki:${opts.vaultId}/${opts.path}${opts.commit ? `@${opts.commit}` : ''}`
  const params = new URLSearchParams({ vault_id: opts.vaultId, path: opts.path, cite })
  if (opts.commit) params.set('commit', opts.commit)
  if (opts.projectId) params.set('project', opts.projectId)
  return params
}
