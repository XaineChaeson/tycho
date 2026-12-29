import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isMap, parseDocument } from 'yaml'
import { ensure, required } from '../../contracts/errors.ts'
import type { Blob, Vault } from './git.ts'

export const sha = (text: string) => createHash('sha256').update(text).digest('hex')
type RecordValue = Record<string, unknown>
const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m
const RESERVED = /^(con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const CONFLICT_RE = /^(?:<{7}|>{7})(?:[ \t]|$)/m

export type AccessPolicy = {
  project: string; ownerProjects: string[]; readPrefixes?: string[]; writePrefixes?: string[]
  narrowPrefixes?: string[]; pinnedCommit?: string; parent?: AccessPolicy
}
export type LintIssue = { kind: 'broken_link' | 'overdue_review' | 'conflict_marker'; path: string; message: string; target?: string; review_after?: string }

function parse(raw: string) {
  const m = front.exec(raw)
  if (!m || m.index !== 0) return { body: raw, header: '', meta: {} as RecordValue, doc: undefined }
  const doc = parseDocument(m[1], { prettyErrors: false })
  ensure(!doc.errors.length && (!doc.contents || isMap(doc.contents)), '请检查页面的 YAML 文件头。')
  return { body: raw.slice(m[0].length), header: m[1], meta: (doc.toJS({ maxAliasCount: 32 }) ?? {}) as RecordValue, doc }
}

export const locked = (body: string) => [
  ...body.matchAll(/<!--\s*tycho:human-locked(?::[\w.-]+)?\s*-->[\s\S]*?(?:<!--\s*\/tycho:human-locked\s*-->|$)/g),
  ...body.matchAll(/^##[ \t]+My Notes[ \t]*\r?$[\s\S]*?(?=^##[ \t]|(?![\s\S]))/img),
].map((m) => m[0].trimEnd())

const field = (v: unknown, fb = '') => (typeof v === 'string' ? v.trim() : fb)
const safeSeg = (p: string) => Boolean(p) && !p.startsWith('.') && !/[. ]$|[\\:*?"<>|@\x00-\x1f]/.test(p) && !RESERVED.test(p)

function parseTags(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const out = [
      ...new Set(
        v.map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item).trim() : '')).filter(Boolean),
      ),
    ]
    return out.length ? out : undefined
  }
  if (typeof v === 'string') {
    const out = [...new Set(v.split(/[,，]/).map((item) => item.trim()).filter(Boolean))]
    return out.length ? out : undefined
  }
  return undefined
}

export function normalizePrefix(raw: string): string {
  const trimmed = required(raw, '目录前缀', 500).trim().replace(/\/+$/, '')
  ensure(trimmed && !trimmed.startsWith('/'), '前缀必须为非空相对路径')
  const parts = trimmed.split('/')
  ensure(parts.every(safeSeg), '前缀包含非法路径段')
  return parts.join('/')
}

export const matchesPrefix = (path: string, rawPrefix: string) => {
  const p = rawPrefix.replace(/\/+$/, '')
  if (!p) return false
  if (/\.md$/i.test(p)) return path === p
  return path === p || path.startsWith(p + '/')
}

export const isOtherProjectRoom = (prefix: string, projectId: string) => {
  const m = /^projects\/([^/]+)(?:\/|$)/i.exec(prefix)
  return Boolean(m && m[1] !== projectId)
}

export function expandVaultPrefixes(raw: unknown, projectId: string): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue
    const expanded = normalizePrefix(item.replaceAll('{project_slug}', projectId))
    if (!isOtherProjectRoom(expanded, projectId)) out.push(expanded)
  }
  return [...new Set(out)]
}

export function allProjectsReadPrefixes(
  defaultPathPrefixes: readonly string[],
  projectId: string,
  extraPrefixes: readonly string[] = [],
): string[] | undefined {
  const expandedDefaults = expandVaultPrefixes(defaultPathPrefixes, projectId)
  if (!expandedDefaults.length) return undefined
  return [
    ...new Set([
      'index.md',
      'SCHEMA.md',
      ...expandedDefaults,
      `projects/${projectId}`,
      ...expandVaultPrefixes(extraPrefixes, projectId),
    ]),
  ]
}

export function markdown(path: string) {
  ensure(required(path, 'Markdown 路径', 500).split('/').every(safeSeg) && /\.md$/i.test(path), '请使用仓库内的相对 Markdown 路径，如 notes/setup.md。')
  return path
}

export function allowed(v: Vault, project: string, path: string, write = false) {
  const room = /^projects\/([^/]+)\//i.exec(path)
  if (room) return room[1] === project
  return !write || Boolean(v.writePrefixes?.some((prefix) => matchesPrefix(path, prefix)))
}

function evalRead(policy: AccessPolicy, path: string, rooms: string[]): boolean {
  if (policy.parent && !evalRead(policy.parent, path, rooms)) return false
  const room = /^projects\/([^/]+)\//i.exec(path)
  if (room && !rooms.includes(room[1])) return false
  if (policy.readPrefixes !== undefined && !policy.readPrefixes.some((p) => matchesPrefix(path, p))) return false
  if (policy.narrowPrefixes !== undefined && !policy.narrowPrefixes.some((p) => matchesPrefix(path, p))) return false
  return true
}
export const canReadPath = (_v: Vault, policy: AccessPolicy, path: string) => evalRead(policy, path, policy.ownerProjects)

function evalWrite(v: Vault, policy: AccessPolicy, path: string, rooms: string[], manual: boolean): boolean {
  if (policy.pinnedCommit) return false
  if (policy.parent && !evalWrite(v, policy.parent, path, rooms, manual)) return false
  if (policy.writePrefixes !== undefined) {
    if (!policy.writePrefixes.some((p) => matchesPrefix(path, p))) return false
  } else if (!policy.parent) {
    const room = /^projects\/([^/]+)\//i.exec(path)
    if (room) { if (!rooms.includes(room[1])) return false }
    else if (!manual && !v.writePrefixes?.some((p) => matchesPrefix(path, p))) return false
  }
  if (policy.narrowPrefixes !== undefined && !policy.narrowPrefixes.some((p) => matchesPrefix(path, p))) return false
  return true
}
export const canWritePath = (v: Vault, policy: AccessPolicy, path: string, manual: boolean) =>
  !policy.pinnedCommit && !policy.parent?.pinnedCommit && canReadPath(v, policy, path) && evalWrite(v, policy, path, policy.ownerProjects, manual)

export const parseReviewAfter = (v: unknown) =>
  v instanceof Date ? v.getTime() : typeof v === 'string' && v.trim() ? Date.parse(v.trim()) : NaN

export function describe(file: Blob, commit: string, v: Vault) {
  const { meta, header, body } = parse(file.content), { path, blob } = file
  const page_id = field(meta.page_id, field(meta.id)) || path.replace(/\.md$/i, '')
  const content_sha256 = sha(file.content)
  const title = field(meta.title) || /^#[ \t]+(.+)$/m.exec(body)?.[1]?.trim() || page_id
  const summary = field(meta.summary) || body.replace(/^#+.*$/gm, '').trim().split(/\n\s*\n/)[0].slice(0, 240)
  const tags = parseTags(meta.tags)
  const always_load = meta.always_load === true || field(meta.loading) === 'resident'
  const loading = always_load ? 'resident' : (field(meta.loading) || 'on_demand')
  return {
    path, blob, commit, page_id, id: page_id, vault_id: v.id, vault_name: v.name,
    cite: 'wiki:' + v.id + '/' + path + '@' + commit,
    title, summary, status: field(meta.status) || 'active', loading, always_load,
    ...(tags ? { tags } : {}),
    owner: meta.owner, scope: meta.scope, projects: meta.projects, machines: meta.machines, review_after: meta.review_after,
    search_phrases: meta.search_phrases, sources: meta.sources, superseded_by: meta.superseded_by,
    links: [...new Set(Array.from(body.matchAll(/\[\[([^#|\]]+)(?:[|#][^\]]*)?\]\]/g), (m) => m[1].trim()))],
    body, raw_frontmatter: header, locked_sections: locked(body), content_sha256,
    base_content_sha256: content_sha256, base_blob: blob, base_commit: commit,
    mutation_version: parseInt(content_sha256.slice(0, 12), 16),
  }
}
export type Page = ReturnType<typeof describe>

export function visible(page: Page, v: Vault, projectOrPolicy: string | AccessPolicy) {
  const p = page.projects
  if (typeof projectOrPolicy === 'string') {
    return allowed(v, projectOrPolicy, page.path) &&
      (p == null || p === '*' || p === projectOrPolicy || (Array.isArray(p) && (!p.length || p.includes('*') || p.includes(projectOrPolicy))))
  }
  const rooms = projectOrPolicy.ownerProjects
  return canReadPath(v, projectOrPolicy, page.path) &&
    (p == null || p === '*' || (typeof p === 'string' && rooms.includes(p)) || (Array.isArray(p) && (!p.length || p.some((id) => id === '*' || rooms.includes(String(id))))))
}

export function summary(p: Page) {
  const { title, path, summary, page_id, cite, vault_id, status, loading, always_load, tags, review_after, commit, links } = p
  const due = parseReviewAfter(review_after)
  return {
    title, path, summary, page_id, cite, vault_id, status, loading, always_load,
    ...(tags ? { tags } : {}),
    review_after, commit, links, stale: Number.isFinite(due) && due < Date.now(),
  }
}

export function lintPages(targetPages: Page[], allPages: Page[], rawByPath: Map<string, string>, now = Date.now()): LintIssue[] {
  const targets = new Set<string>()
  for (const p of allPages) { targets.add(p.path); targets.add(p.path.replace(/\.md$/i, '')); targets.add(p.page_id); targets.add(p.title) }
  const issues: LintIssue[] = []
  for (const p of targetPages) {
    if (CONFLICT_RE.test(rawByPath.get(p.path) ?? p.body)) issues.push({ kind: 'conflict_marker', path: p.path, message: '发现未解决的 Git 冲突标记' })
    if (p.status === 'deprecated') continue
    for (const link of p.links) {
      if (!targets.has(link) && !targets.has(link.replace(/\.md$/i, ''))) {
        issues.push({ kind: 'broken_link', path: p.path, target: link, message: `断链目标 [[${link}]] 不存在` })
      }
    }
    const due = parseReviewAfter(p.review_after)
    if (Number.isFinite(due) && due < now) {
      const dueStr = p.review_after instanceof Date ? p.review_after.toISOString() : String(p.review_after)
      issues.push({ kind: 'overdue_review', path: p.path, review_after: dueStr, message: `页面复核日期已过期 (${dueStr})` })
    }
  }
  return issues
}

function combine(prev: string, body: string, patch: RecordValue) {
  const old = parse(prev), keys = Object.keys(patch)
  if (!keys.length) return prev.slice(0, prev.length - old.body.length) + body
  const doc = old.doc ?? parseDocument('{}')
  for (const key of keys) doc.set(key, patch[key])
  const eol = prev.includes('\r\n') ? '\r\n' : '\n'
  return (prev.startsWith('\uFEFF') ? '\uFEFF' : '') + '---' + eol + doc.toString({ lineWidth: 0 }).replace(/\n/g, eol) + '---' + eol + body
}

export function change(project: string, old: Blob | undefined, page: Page | undefined, a: RecordValue, manual: boolean) {
  ensure(!a.action || ['upsert', 'deprecate'].includes(String(a.action)), '请保存或废弃页面')
  if (page) {
    const checks = [['base_content_sha256', page.content_sha256], ['base_blob', page.blob], ['base_mutation_version', page.mutation_version], ['base_commit', page.commit]] as const
    const provided = checks.filter(([k]) => a[k] != null)
    ensure(provided.length > 0 && provided.every(([k, expected]) => a[k] === expected), '原页面发生变化或未提供版本。请重新读取后比较，草稿仍可保留。', 409)
    if (!manual) ensure(page.loading !== 'resident' && page.status !== 'deprecated', '常驻或废弃的页面请在知识与技能中编辑。')
  } else {
    ensure(a.action !== 'deprecate' && !a.base_blob && !a.base_content_sha256 && a.base_mutation_version == null, '原页面不存在，请重新读取。', 409)
  }
  if (a.action === 'deprecate') {
    return combine(old!.content, page!.body, { status: 'deprecated', ...(a.superseded_by ? { superseded_by: required(a.superseded_by, '替代页面') } : {}) })
  }
  const text = required(a.content, 'Markdown 正文', 1_900_000), next = parse(text)
  if (manual) return text
  if (old) {
    const before = parse(old.content)
    for (const key of ['owner', 'scope', 'projects', 'machines', 'id', 'page_id']) {
      if (Object.hasOwn(next.meta, key)) ensure(isDeepStrictEqual(before.meta[key], next.meta[key]), '请保留原有页面身份与访问范围。')
    }
    const after = locked(next.body)
    for (const block of page!.locked_sections) {
      const i = after.indexOf(block)
      ensure(i !== -1, '请原样保留 My Notes 和人工锁定区块。')
      after.splice(i, 1)
    }
  } else {
    ensure(!next.meta.machines && (!next.meta.projects || isDeepStrictEqual(next.meta.projects, [project])), '请勿变更新页面的项目范围。')
  }
  ensure(next.meta.loading !== 'resident' && next.meta.always_load !== true, '常驻资料请在知识与技能中手动编辑。')
  return old ? combine(old.content, next.body, next.meta) : text
}
