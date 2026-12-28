import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import YAML from 'yaml'
import type { NativeCommand } from '../contracts/native.ts'

const MAX_FRONTMATTER_BYTES = 16 * 1024
const SAFE_SKILL_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/

export type SkillScanRoot = {
  dir: string
  scope: 'repo' | 'user' | 'system'
  flatMd?: boolean
}

export type SkillScanOptions = {
  prefix: string
  trigger: '/' | '$'
  respectDisableSlashCommand?: boolean
}

export function findGitRoot(cwd: string): string {
  let cur = resolve(cwd)
  for (let i = 0; i < 25; i++) {
    if (existsSync(join(cur, '.git'))) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return resolve(cwd)
}

export function ancestorDirsToGitRoot(cwd: string): string[] {
  const start = resolve(cwd)
  const stop = findGitRoot(start)
  const dirs: string[] = []
  let cur = start
  for (let i = 0; i < 25; i++) {
    dirs.push(cur)
    if (cur === stop) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return dirs
}

function readHeadUtf8(filePath: string, maxBytes = MAX_FRONTMATTER_BYTES): string | undefined {
  let fd: number | undefined
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return undefined
    const len = Math.min(st.size, maxBytes)
    const buf = Buffer.alloc(len)
    fd = openSync(filePath, 'r')
    const bytesRead = readSync(fd, buf, 0, len, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function parseFrontmatterOnly(head: string): Record<string, unknown> | undefined {
  const clean = head.replace(/^\uFEFF/, '')
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:[ \t]*(?:\r?\n|$))/.exec(clean)
  if (!match) return undefined
  const block = match[1] ?? ''
  try {
    const parsed = YAML.parse(block)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fallback for frontmatter with unquoted colons in descriptions
  }
  const fallback: Record<string, unknown> = {}
  for (const rawLine of block.split(/\r?\n/)) {
    const m = /^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine)
    if (!m) continue
    const key = m[1]!
    const rawVal = m[2]!.trim().replace(/^['"]|['"]$/g, '')
    if (rawVal === 'true') fallback[key] = true
    else if (rawVal === 'false') fallback[key] = false
    else fallback[key] = rawVal
  }
  return fallback
}

function isDirOrDirSymlink(fullPath: string, entry: { isDirectory(): boolean; isSymbolicLink(): boolean }): boolean {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return statSync(fullPath).isDirectory()
  } catch {
    return false
  }
}

/**
 * Read-only YAML frontmatter-only skill metadata scanner for harnesses whose
 * pre-chat discovery should never spawn a persistent session or read skill bodies.
 */
export function scanSkillFrontmatter(roots: SkillScanRoot[], opts: SkillScanOptions): NativeCommand[] {
  const out: NativeCommand[] = []
  const seenRoots = new Set<string>()
  const seenSkills = new Set<string>()

  const recordSkill = (fallbackName: string, filePath: string, scope: SkillScanRoot['scope']) => {
    const head = readHeadUtf8(filePath)
    if (!head) return
    const fm = parseFrontmatterOnly(head)
    if (fm) {
      if (opts.respectDisableSlashCommand && fm['disable-slash-command'] === true) return
      if (fm['user-invocable'] === false || fm['user_invocable'] === false) return
    }
    const rawFmName = typeof fm?.name === 'string' ? fm.name.trim() : ''
    const name = rawFmName && SAFE_SKILL_TOKEN_RE.test(rawFmName) ? rawFmName : fallbackName
    if (!name || !SAFE_SKILL_TOKEN_RE.test(name)) return
    const dedupeKey = name.toLowerCase()
    if (seenSkills.has(dedupeKey)) return
    seenSkills.add(dedupeKey)
    const rawDesc = typeof fm?.description === 'string' ? fm.description.replace(/\s+/g, ' ').trim() : ''
    const description = rawDesc ? rawDesc.slice(0, 240) : undefined
    out.push({
      id: `${opts.prefix}:skill:${name}`,
      name,
      trigger: opts.trigger,
      kind: 'skill',
      ...(description ? { description } : {}),
      source: 'filesystem',
      scope,
      acceptsArgs: true,
      multiSelect: true,
      meta: { path: filePath },
    })
  }

  for (const root of roots) {
    const resolvedDir = resolve(root.dir)
    const rootKey = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir
    if (seenRoots.has(rootKey) || !existsSync(resolvedDir)) continue
    seenRoots.add(rootKey)

    let entries
    try {
      entries = readdirSync(resolvedDir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(resolvedDir, entry.name)
      if (isDirOrDirSymlink(fullPath, entry)) {
        const skillMd = join(fullPath, 'SKILL.md')
        if (existsSync(skillMd)) {
          recordSkill(entry.name, skillMd, root.scope)
        }
      } else if (root.flatMd && entry.name.endsWith('.md')) {
        let isFile = entry.isFile()
        if (!isFile && entry.isSymbolicLink()) {
          try { isFile = statSync(fullPath).isFile() } catch { isFile = false }
        }
        if (isFile) {
          recordSkill(entry.name.slice(0, -3), fullPath, root.scope)
        }
      }
    }
  }

  return out
}
