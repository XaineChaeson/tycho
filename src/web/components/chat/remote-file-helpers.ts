import { pathBasename, type NormalizedStep } from './timeline-model.ts'

export type RemoteFileTarget = {
  nodeId: string; nodeName?: string; cwd?: string; path: string
  lineStart?: number; lineEnd?: number; label?: string
}

export type TurnFileRef = {
  path: string; name: string; action: 'created' | 'modified' | 'read' | 'referenced'
  lineStart?: number; lineEnd?: number
}

export type NativeTakeoverInfo = { command: string; altCommand?: string; note?: string }

export type RemotePreviewKind =
  | 'markdown' | 'html' | 'code' | 'csv' | 'image' | 'svg' | 'pdf' | 'audio' | 'video' | 'binary'

export type RemoteDirEntry = {
  name: string; path: string; kind: 'file' | 'directory'; size: number; mtimeMs: number; ext: string
}

export type RemoteDirResponse = {
  kind: 'directory'; node: string; path: string; realPath: string; name: string
  parent?: string; entries: RemoteDirEntry[]; truncated?: boolean
}

export type RemoteFileResponse = {
  kind: 'file'; node: string; previewKind: RemotePreviewKind; path: string; realPath: string
  name: string; dir: string; size: number; mtimeMs: number; ext: string; mime: string
  lineStart?: number; lineEnd?: number; truncated?: boolean; loadedBytes?: number
  content?: string; previewUrl: string; downloadUrl: string
}

export type RemoteFileApiResponse = RemoteDirResponse | RemoteFileResponse

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const WIN_DRIVE_RE = /^[A-Za-z]:[/\\]/
const FILE_LINE_SUFFIX_RE = /^[^/\\:]+\.[A-Za-z0-9]{1,10}:\d+(?:[:-]\d+)?$/
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i
const PREVIEW_PREFIX_RE = /^(\/api\/machines\/preview\/[^/]+\/)/
const PATH_KEYS = [
  'Path', 'path', 'file_path', 'TargetFile', 'AbsolutePath',
  'filePath', 'target_file', 'uri', 'filename', 'file',
] as const
const CREATE_TOOLS = new Set(['write_file', 'write_to_file', 'create_file', 'write'])
const CREATE_KINDS = new Set(['add', 'added', 'create', 'created', 'new'])
const ACTION_RANK: Record<TurnFileRef['action'], number> = { created: 4, modified: 3, referenced: 2, read: 1 }

type Rec = Record<string, unknown>
const asRec = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined)
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const asPosInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : undefined)

function safeDecodeUri(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    try { return decodeURIComponent(seq) } catch { return seq }
  })
}

export function formatFileSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) return ''
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  if (sizeBytes < 1024 * 1024 * 1024) return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function isLocalFileHref(href: string): boolean {
  const trimmed = href.trim().replace(/^<(.+)>$/, '$1').trim()
  if (!trimmed || trimmed.length > 4000 || /[\x00-\x1f]/.test(trimmed)) return false
  if (trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('\\\\')) return false
  if (/^file:/i.test(trimmed)) return !/^file:\/\/(?!\/|localhost(?:\/|$)|[A-Za-z]:)/i.test(trimmed)
  if (WIN_DRIVE_RE.test(trimmed) || FILE_LINE_SUFFIX_RE.test(trimmed)) return true
  return !SCHEME_RE.test(trimmed)
}

export function parseFileHref(raw: string): { path: string; lineStart?: number; lineEnd?: number } | null {
  const trimmed = raw.trim().replace(/^<(.+)>$/, '$1').trim()
  if (!isLocalFileHref(trimmed)) return null

  let work = trimmed
  let lineStart: number | undefined
  let lineEnd: number | undefined

  const hashIdx = work.indexOf('#')
  if (hashIdx >= 0) {
    const frag = work.slice(hashIdx + 1).trim()
    work = work.slice(0, hashIdx)
    const lm = /^(?:L|line=)?(\d+)(?:-L?(\d+))?$/i.exec(frag)
    if (lm) {
      const start = Number(lm[1])
      const end = lm[2] ? Number(lm[2]) : undefined
      if (Number.isSafeInteger(start) && start >= 1) {
        lineStart = start
        if (end !== undefined && Number.isSafeInteger(end) && end >= start) lineEnd = end
      }
    }
  }

  if (/^file:/i.test(work)) {
    const qIdx = work.indexOf('?')
    if (qIdx >= 0) work = work.slice(0, qIdx)
    work = safeDecodeUri(work.replace(/^file:\/\/localhost/i, '').replace(/^file:\/\//i, '').replace(/^file:/i, ''))
    if (/^\/+[A-Za-z]:/.test(work)) work = work.replace(/^\/+/, '')
  } else {
    work = safeDecodeUri(work)
  }

  if (lineStart === undefined) {
    const cm = /^(.*):(\d+)(?:-(\d+)|:(\d+))$/.exec(work) ?? /^(.*):(\d+)$/.exec(work)
    if (cm && cm[1]!.length > 1 && !/^[A-Za-z]$/.test(cm[1]!)) {
      const start = Number(cm[2])
      const end = cm[3] ? Number(cm[3]) : undefined
      if (Number.isSafeInteger(start) && start >= 1) {
        work = cm[1]!
        lineStart = start
        if (end !== undefined && Number.isSafeInteger(end) && end >= start) lineEnd = end
      }
    }
  }

  const cleanPath = work.trim()
  if (!cleanPath || cleanPath.length > 4000 || /[\x00-\x1f]/.test(cleanPath) || cleanPath.startsWith('\\\\')) {
    return null
  }
  return { path: cleanPath, ...(lineStart !== undefined ? { lineStart } : {}), ...(lineEnd !== undefined ? { lineEnd } : {}) }
}

export function resolveSiblingPath(baseFilePath: string, relHref: string): string {
  const parsed = parseFileHref(relHref)
  const target = parsed ? parsed.path : relHref.trim()
  if (!target) return baseFilePath
  if (WIN_DRIVE_RE.test(target) || target.startsWith('/')) return target

  const useBackslash = /^[A-Za-z]:\\/.test(baseFilePath) && !baseFilePath.includes('/')
  const normBase = baseFilePath.replaceAll('\\', '/')
  const winPrefix = /^([A-Za-z]:)\/?(.*)$/.exec(normBase)
  const root = winPrefix ? winPrefix[1]! : normBase.startsWith('/') ? '/' : ''
  const rest = winPrefix ? winPrefix[2]! : normBase.startsWith('/') ? normBase.slice(1) : normBase
  const parts = rest.split('/').filter(Boolean)
  if (!normBase.endsWith('/') && parts.length > 0) parts.pop()

  for (const seg of target.replaceAll('\\', '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') { if (parts.length > 0) parts.pop() }
    else parts.push(seg)
  }

  const sep = useBackslash ? '\\' : '/'
  if (root === '/') return `/${parts.join('/')}`
  return root ? `${root}${sep}${parts.join(sep)}` : parts.join('/')
}

function relativeBetweenPaths(fromFile: string, toFile: string): string | null {
  const normA = fromFile.replaceAll('\\', '/')
  const normB = toFile.replaceAll('\\', '/')
  const winA = /^([A-Za-z]):\/(.*)$/.exec(normA)
  const winB = /^([A-Za-z]):\/(.*)$/.exec(normB)
  let partsA: string[]
  let partsB: string[]
  if (winA && winB) {
    if (winA[1]!.toLowerCase() !== winB[1]!.toLowerCase()) return null
    partsA = winA[2]!.split('/').filter(Boolean)
    partsB = winB[2]!.split('/').filter(Boolean)
  } else if (normA.startsWith('/') && normB.startsWith('/')) {
    partsA = normA.slice(1).split('/').filter(Boolean)
    partsB = normB.slice(1).split('/').filter(Boolean)
  } else {
    return null
  }
  if (partsA.length > 0) partsA.pop()
  const cmp = winA ? (x: string) => x.toLowerCase() : (x: string) => x
  let common = 0
  while (common < partsA.length && common < partsB.length && cmp(partsA[common]!) === cmp(partsB[common]!)) common++
  const rel = [...Array<string>(partsA.length - common).fill('..'), ...partsB.slice(common)]
  return rel.map((seg) => (seg === '..' ? seg : encodeURIComponent(seg))).join('/')
}

export function buildPreviewSubresourceUrl(previewUrl: string, rawSrc: string, baseFilePath?: string): string {
  const src = rawSrc.trim()
  if (!src || /[\x00-\x1f]/.test(src)) return ''
  if (SAFE_DATA_IMAGE_RE.test(src)) return src
  if (/^(?:javascript|vbscript|data|mailto|blob):/i.test(src) || src.startsWith('//')) return ''
  if (/^https?:\/\//i.test(src)) return src
  if (src.startsWith('/api/machines/preview/') || src.startsWith('/api/file?')) return src

  const prefixMatch = PREVIEW_PREFIX_RE.exec(previewUrl)
  if (!prefixMatch) return ''
  let relTarget = src
  if (/^file:/i.test(src) || WIN_DRIVE_RE.test(src) || src.startsWith('/')) {
    const parsed = baseFilePath ? parseFileHref(src) : null
    const rel = parsed && baseFilePath ? relativeBetweenPaths(baseFilePath, parsed.path) : null
    if (!rel) return ''
    relTarget = rel
  }
  try {
    const resolved = new URL(relTarget, `https://preview.invalid${previewUrl}`)
    if (resolved.origin !== 'https://preview.invalid' || !resolved.pathname.startsWith(prefixMatch[1]!)) return ''
    return resolved.pathname
  } catch {
    return ''
  }
}

function normalizeDedupKey(rawPath: string): string {
  const clean = rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return /^[A-Za-z]:\//.test(clean) ? clean.toLowerCase() : clean
}

function isUsableFilePath(p: string): boolean {
  if (!p || p.startsWith('…/') || p.endsWith('/') || p.endsWith('\\') || p.includes('*')) return false
  return p.includes('/') || p.includes('\\') || /\.[A-Za-z0-9]{1,12}$/.test(p)
}

function extractPathsFromStep(step: NormalizedStep) {
  const out: Array<{ raw: string; action: TurnFileRef['action']; lineStart?: number; lineEnd?: number }> = []
  const detail = asRec(step.detail)
  const rawInput = asRec(detail?.rawInput) ?? asRec(detail?.input) ?? asRec(detail?.arguments) ?? detail
  const toolLower = (asStr(detail?.name) || asStr(detail?.tool) || '').toLowerCase()
  const writeAct: 'created' | 'modified' =
    CREATE_TOOLS.has(toolLower) && rawInput?.Overwrite !== true && rawInput?.Append !== true ? 'created' : 'modified'
  const baseAct: TurnFileRef['action'] = step.kind === 'read' ? 'read' : writeAct
  const kindAct = (v: unknown): 'created' | 'modified' =>
    typeof v === 'string' && CREATE_KINDS.has(v.trim().toLowerCase()) ? 'created' : 'modified'
  const push = (raw: string | undefined, action: TurnFileRef['action'], lineStart?: number, lineEnd?: number) => {
    if (raw) out.push({ raw, action, lineStart, lineEnd })
  }

  const changes = detail?.changes ?? rawInput?.changes
  if (Array.isArray(changes)) {
    for (const item of changes) {
      if (typeof item === 'string') { push(item, writeAct); continue }
      const rec = asRec(item)
      push(asStr(rec?.path) ?? asStr(rec?.file) ?? asStr(rec?.file_path) ?? asStr(rec?.Path), kindAct(rec?.kind ?? rec?.type))
    }
  } else if (asRec(changes)) {
    for (const [k, v] of Object.entries(asRec(changes)!)) push(k, kindAct(asRec(v)?.kind ?? asRec(v)?.type))
  }

  if (Array.isArray(detail?.locations)) {
    for (const loc of detail.locations) {
      const rec = asRec(loc)
      push(asStr(rec?.path) ?? asStr(rec?.uri), baseAct, asPosInt(rec?.lineStart) ?? asPosInt(rec?.line), asPosInt(rec?.lineEnd))
    }
  }

  const files = detail?.files ?? rawInput?.files
  if (Array.isArray(files)) {
    for (const item of files) {
      if (typeof item === 'string') push(item, baseAct)
      else push(asStr(asRec(item)?.path) ?? asStr(asRec(item)?.file_path) ?? asStr(asRec(item)?.Path), baseAct)
    }
  }

  for (const srcRec of [rawInput, detail]) {
    if (!srcRec) continue
    const ls = asPosInt(srcRec.StartLine) ?? asPosInt(srcRec.start_line) ?? asPosInt(srcRec.line)
    const le = asPosInt(srcRec.EndLine) ?? asPosInt(srcRec.end_line)
    for (const key of PATH_KEYS) {
      const v = asStr(srcRec[key])
      if (v) { push(v, baseAct, ls, le); break }
    }
  }

  if (out.length === 0 && step.kind === 'write' && step.rawText) {
    for (const piece of step.rawText.split('、')) {
      const clean = piece.trim()
      if (isUsableFilePath(clean)) push(clean, writeAct)
    }
  }
  return out
}

function extractMarkdownFileLinks(text: string) {
  if (!text) return []
  const cleaned = text
    .replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g, '$1')
    .replace(/(`+)(?:(?!\1)[\s\S])+?\1/g, '')
  const out: Array<{ path: string; lineStart?: number; lineEnd?: number }> = []
  for (const m of cleaned.matchAll(/!?\[[^\]\n]+\]\((?:<([^>\n]+)>|([^)\n]+))\)/g)) {
    let rawHref = (m[1] ?? m[2] ?? '').trim()
    if (!m[1]) rawHref = rawHref.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim()
    const parsed = parseFileHref(rawHref)
    if (parsed && isUsableFilePath(parsed.path)) out.push(parsed)
  }
  return out
}

function splitPathSegments(rawPath: string): string[] {
  return rawPath
    .trim()
    .replace(/^["']|["']$/g, '')
    .replaceAll('\\', '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')
}

function disambiguateTurnFileNames(files: TurnFileRef[]): TurnFileRef[] {
  if (files.length < 2) return files
  const segments = files.map((f) => {
    const segs = splitPathSegments(f.path)
    return segs.length > 0 ? segs : [f.name]
  })
  const depths = files.map(() => 1)
  const labelOf = (i: number) => segments[i]!.slice(-depths[i]!).join('/')
  const labels = files.map((_, i) => labelOf(i))

  for (let guard = 0; guard < 64; guard++) {
    const groups = new Map<string, number[]>()
    for (let i = 0; i < labels.length; i++) {
      const key = labels[i]!.toLowerCase()
      const list = groups.get(key)
      if (list) list.push(i)
      else groups.set(key, [i])
    }
    let progressed = false
    for (const idxs of groups.values()) {
      if (idxs.length < 2) continue
      for (const i of idxs) {
        if (depths[i]! < segments[i]!.length) {
          depths[i] = depths[i]! + 1
          labels[i] = labelOf(i)
          progressed = true
        }
      }
    }
    if (!progressed) break
  }

  return files.map((f, i) => (depths[i]! > 1 ? { ...f, name: labels[i]! } : f))
}

export function extractTurnFiles(steps: ReadonlyArray<NormalizedStep>, text: string): TurnFileRef[] {
  const primary = new Map<string, TurnFileRef>()
  const reads = new Map<string, TurnFileRef>()

  const upsert = (
    bucket: Map<string, TurnFileRef>,
    rawPath: string,
    action: TurnFileRef['action'],
    lineStart?: number,
    lineEnd?: number,
  ) => {
    const parsed = parseFileHref(rawPath)
    if (!parsed || !isUsableFilePath(parsed.path)) return
    const key = normalizeDedupKey(parsed.path)
    if (!key) return
    const ls = parsed.lineStart ?? lineStart
    const le = parsed.lineEnd ?? lineEnd
    const cur = bucket.get(key)
    if (!cur) {
      bucket.set(key, {
        path: parsed.path,
        name: pathBasename(parsed.path),
        action,
        ...(ls !== undefined ? { lineStart: ls } : {}),
        ...(le !== undefined ? { lineEnd: le } : {}),
      })
      return
    }
    if (ACTION_RANK[action] > ACTION_RANK[cur.action]) cur.action = action
    if (cur.lineStart === undefined && ls !== undefined) {
      cur.lineStart = ls
      if (le !== undefined) cur.lineEnd = le
    }
  }

  for (const step of steps) {
    if (step.kind !== 'write' && step.kind !== 'read') continue
    for (const item of extractPathsFromStep(step)) {
      upsert(item.action === 'read' ? reads : primary, item.raw, item.action, item.lineStart, item.lineEnd)
    }
  }
  for (const link of extractMarkdownFileLinks(text)) {
    upsert(primary, link.path, 'referenced', link.lineStart, link.lineEnd)
  }

  const chosen = primary.size > 0 ? [...primary.values()] : [...reads.values()].slice(0, 6)
  chosen.sort((a, b) => ACTION_RANK[b.action] - ACTION_RANK[a.action])
  return disambiguateTurnFileNames(chosen.slice(0, 12))
}

export function buildNativeTakeoverInfo(
  driver?: string,
  threadId?: string,
  _nodeName?: string,
): NativeTakeoverInfo | null {
  const rawDriver = (driver || '').trim().toLowerCase()
  const tid = (threadId || '').trim()
  if (!rawDriver || !tid) return null
  const safeTid = /^[A-Za-z0-9._:@/-]+$/.test(tid) ? tid : `"${tid.replaceAll('"', '\\"')}"`

  if (rawDriver === 'agy' || rawDriver.startsWith('agy:') || rawDriver.includes('antigravity')) {
    return {
      command: `agy -r ${safeTid}`,
      altCommand: 'agy --hub',
      note: 'Antigravity CLI/ACP 会话存于 ~/.gemini/antigravity-cli，与 Desktop App 分库，可在执行机终端用 agy -r 或 agy --hub 接管。',
    }
  }
  if (rawDriver === 'codex' || rawDriver.startsWith('codex:') || rawDriver.includes('codex')) {
    return {
      command: `codex resume ${safeTid}`,
      note: '与同机 Codex Desktop / CLI 共享 ~/.codex/sessions 会话记录。',
    }
  }
  if (rawDriver === 'claude' || rawDriver.startsWith('claude:') || rawDriver.includes('claude')) {
    return {
      command: `claude --resume ${safeTid}`,
      note: '与同机 Claude Code CLI / Desktop 共享会话记录。',
    }
  }
  if (rawDriver === 'dsh' || rawDriver.startsWith('dsh:') || rawDriver.includes('dsh')) {
    return { command: `dsh --resume ${safeTid}` }
  }
  return null
}

function detectCsvDelimiter(sample: string): ',' | '\t' {
  let commas = 0, tabs = 0, inQuotes = false
  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i]!
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes) {
      if (ch === '\n' || ch === '\r') break
      if (ch === ',') commas++
      else if (ch === '\t') tabs++
    }
  }
  return tabs > commas ? '\t' : ','
}

export function parseCsvTable(
  raw: string,
  maxRows = 500,
): { headers: string[]; rows: string[][]; totalRows: number; truncated: boolean } {
  const src = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  if (!src.trim()) return { headers: [], rows: [], totalRows: 0, truncated: false }

  const delim = detectCsvDelimiter(src)
  const cap = Math.max(1, maxRows)
  let headers: string[] | null = null
  const rows: string[][] = []
  let totalRows = 0, curRow: string[] = [], cell = '', inQuotes = false

  const finishRow = () => {
    curRow.push(cell)
    cell = ''
    if (curRow.length === 1 && curRow[0] === '' && headers !== null) { curRow = []; return }
    if (headers === null) headers = curRow
    else { totalRows++; if (rows.length < cap) rows.push(curRow) }
    curRow = []
  }

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') inQuotes = false
      else cell += ch
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true
    } else if (ch === delim) {
      curRow.push(cell); cell = ''
    } else if (ch === '\r') {
      if (src[i + 1] === '\n') i++
      finishRow()
    } else if (ch === '\n') {
      finishRow()
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || curRow.length > 0) finishRow()
  return { headers: headers ?? [], rows, totalRows, truncated: totalRows > rows.length }
}
