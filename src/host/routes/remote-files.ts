import { randomBytes } from 'node:crypto'
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { posix, win32 } from 'node:path'
import { Fault, ensure, required } from '../../contracts/errors.ts'
import { MAX_REMOTE_CHUNK_BYTES, type RemoteDirListResult, type RemoteFileChunk, type RemoteFileStat } from '../../node/fs-read.ts'
import type { Store } from '../../store/store.ts'
import type { Hub } from '../hub.ts'

export type PreviewKind =
  | 'markdown' | 'html' | 'csv' | 'svg' | 'image'
  | 'pdf' | 'audio' | 'video' | 'code' | 'binary'

export type PreviewTokenRecord = {
  token: string; nodeId: string; rootDir: string; defaultRelPath: string
  sessionId: string; createdAt: number; expiresAt: number
}

const DEFAULT_TOKEN_TTL_MS = 2 * 60 * 60 * 1000
const MAX_PREVIEW_TOKENS = 256
const DEFAULT_TEXT_MAX_BYTES = 2 * 1024 * 1024
const FULL_TEXT_MAX_BYTES = 24 * 1024 * 1024
const MAX_INLINE_IMAGE_BYTES = 25 * 1024 * 1024
const BINARY_PROBE_BYTES = 8192
const PREVIEW_PREFIX = '/api/machines/preview/'
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/

const extSet = (words: string) => new Set(words.split(' '))
const MARKDOWN_EXTS = extSet('md mdx markdown')
const HTML_EXTS = extSet('html htm')
const CSV_EXTS = extSet('csv tsv')
const IMAGE_EXTS = extSet('png jpg jpeg webp gif bmp ico avif')
const INLINE_IMAGE_MIMES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  svg: 'image/svg+xml',
}
const AUDIO_EXTS = extSet('mp3 wav m4a ogg oga flac aac')
const VIDEO_EXTS = extSet('mp4 webm mov m4v')
const CODE_EXTS = extSet(
  'ts tsx mts cts js mjs cjs jsx json jsonc json5 css scss sass less xml yaml yml toml ini cfg conf env txt log ' +
  'sh bash zsh fish ps1 psm1 bat cmd py pyi rb go rs java kt kts scala c h cpp cc cxx hpp hh cs fs swift m mm ' +
  'php lua pl r jl sql graphql gql proto vue svelte astro tf hcl nix zig dart ex exs erl clj hs ml vim tex bib ' +
  'rst adoc diff patch gitignore gitattributes editorconfig npmrc nvmrc lock',
)
const TEXT_BASENAMES = extSet(
  'makefile dockerfile jenkinsfile procfile gemfile rakefile justfile readme license licence changelog ' +
  'authors contributing codeowners .gitignore .env .editorconfig .npmrc',
)
const BINARY_EXTS = extSet(
  'zip tar gz tgz bz2 xz 7z rar zst docx xlsx pptx doc xls ppt odt ods odp parquet arrow feather avro orc ' +
  'sqlite sqlite3 db wal shm exe dll so dylib bin dat o a lib class jar war pyc pyo wasm ttf otf woff woff2 ' +
  'eot dmg iso img apk ipa msi deb rpm pkl pickle npy npz pt pth onnx safetensors h5 hdf5 ckpt',
)

export class RemotePreviewTokenStore {
  private readonly tokens = new Map<string, PreviewTokenRecord>()
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TOKEN_TTL_MS
    this.maxEntries = opts.maxEntries ?? MAX_PREVIEW_TOKENS
  }

  mint(input: { nodeId: string; rootDir: string; defaultRelPath: string; sessionId: string; now?: number }): PreviewTokenRecord {
    const now = input.now ?? Date.now()
    for (const [k, v] of this.tokens) if (v.expiresAt <= now) this.tokens.delete(k)
    while (this.tokens.size >= this.maxEntries) {
      const oldest = this.tokens.keys().next().value
      if (oldest === undefined) break
      this.tokens.delete(oldest)
    }
    const record: PreviewTokenRecord = {
      token: randomBytes(32).toString('base64url'),
      nodeId: input.nodeId, rootDir: input.rootDir, defaultRelPath: input.defaultRelPath,
      sessionId: input.sessionId, createdAt: now, expiresAt: now + this.ttlMs,
    }
    this.tokens.set(record.token, record)
    return record
  }

  get(token: string, now = Date.now()): PreviewTokenRecord | undefined {
    const rec = this.tokens.get(token)
    if (!rec) return undefined
    if (rec.expiresAt <= now) { this.tokens.delete(token); return undefined }
    this.tokens.delete(token)
    this.tokens.set(token, rec)
    return rec
  }

  private revokeWhere(pred: (rec: PreviewTokenRecord) => boolean): number {
    let removed = 0
    for (const [k, rec] of this.tokens) if (pred(rec)) { this.tokens.delete(k); removed++ }
    return removed
  }

  revokeSession(sessionId: string): number { return this.revokeWhere((r) => r.sessionId === sessionId) }
  revokeNode(nodeId: string): number { return this.revokeWhere((r) => r.nodeId === nodeId) }
  clear(): void { this.tokens.clear() }
}

function isInsidePlatform(root: string, target: string, isWin: boolean): boolean {
  if (isWin) {
    const rel = win32.relative(win32.normalize(root).toLowerCase(), win32.normalize(target).toLowerCase())
    return !win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\')
  }
  const rel = posix.relative(posix.normalize(root), posix.normalize(target))
  return !posix.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')
}

function computePreviewMount(realPath: string, cwd: string | undefined, isWin: boolean) {
  const mod = isWin ? win32 : posix
  if (cwd?.trim()) {
    const normCwd = mod.normalize(cwd.trim())
    const normTarget = mod.normalize(realPath)
    if (isInsidePlatform(normCwd, normTarget, isWin)) {
      const rel = mod.relative(normCwd, normTarget).replaceAll('\\', '/')
      if (rel && !rel.startsWith('..') && !rel.startsWith('/')) return { rootDir: normCwd, relEntry: rel }
    }
  }
  return { rootDir: mod.dirname(realPath), relEntry: mod.basename(realPath) }
}

function encodePathSegments(relPath: string): string {
  return relPath.split('/').filter(Boolean).map((s) => encodeURIComponent(s)).join('/')
}

function classifyByExt(ext: string, name: string): { kind: PreviewKind; explicitText: boolean; unknown: boolean } {
  if (MARKDOWN_EXTS.has(ext)) return { kind: 'markdown', explicitText: true, unknown: false }
  if (HTML_EXTS.has(ext)) return { kind: 'html', explicitText: true, unknown: false }
  if (CSV_EXTS.has(ext)) return { kind: 'csv', explicitText: true, unknown: false }
  if (ext === 'svg') return { kind: 'svg', explicitText: true, unknown: false }
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', explicitText: false, unknown: false }
  if (ext === 'pdf') return { kind: 'pdf', explicitText: false, unknown: false }
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', explicitText: false, unknown: false }
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', explicitText: false, unknown: false }
  if (CODE_EXTS.has(ext) || TEXT_BASENAMES.has(name.toLowerCase())) return { kind: 'code', explicitText: true, unknown: false }
  if (BINARY_EXTS.has(ext)) return { kind: 'binary', explicitText: false, unknown: false }
  return { kind: 'binary', explicitText: false, unknown: true }
}

function formatContentType(mime: string): string {
  const utf8 = mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'image/svg+xml'
  return utf8 ? `${mime}; charset=utf-8` : mime
}

export function buildPreviewCsp(mime: string, download: boolean): string {
  if (download) return "default-src 'none'; sandbox"
  if (mime === 'application/pdf') return "script-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
  if (mime === 'text/html') return "sandbox allow-scripts allow-forms allow-popups allow-downloads; frame-ancestors 'self'"
  if (mime === 'image/svg+xml') {
    return "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'; sandbox"
  }
  if (mime === 'application/xml' || mime === 'text/xml') {
    return "default-src 'none'; script-src 'none'; object-src 'none'; frame-ancestors 'self'; sandbox"
  }
  return "default-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; frame-ancestors 'self'"
}

type RemoteFileOp = 'stat_file' | 'read_file_chunk' | 'list_dir_files'

export async function queryRemoteFileNode<T>(
  hub: Pick<Hub, 'query'>,
  node: string,
  op: RemoteFileOp,
  arg: string,
): Promise<T> {
  try {
    return (await hub.query(node, op, arg)) as T
  } catch (err) {
    if (
      err instanceof Fault &&
      (err.message === '该工具需在执行机的原生客户端登录' || err.code === 'UNSUPPORTED_INSPECT_OP')
    ) {
      throw new Fault(
        '目标机器节点版本过旧，请先在「账号与机器」执行一键同步更新',
        409,
        'NODE_UPDATE_REQUIRED',
      )
    }
    throw err
  }
}

type ParsedRange = { kind: 'full' | 'partial'; start: number; end: number } | { kind: 'invalid' }

export function parseHttpRange(header: string | undefined, size: number): ParsedRange {
  if (!header || !/^bytes=/i.test(header.trim())) return { kind: 'full', start: 0, end: size > 0 ? size - 1 : -1 }
  const spec = header.trim().slice('bytes='.length).trim()
  if (spec.includes(',')) return { kind: 'full', start: 0, end: size > 0 ? size - 1 : -1 }
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match || (!match[1] && !match[2]) || size <= 0) return { kind: 'invalid' }
  const [, startStr, endStr] = match

  if (!startStr) {
    const suffix = Number.parseInt(endStr!, 10)
    return Number.isSafeInteger(suffix) && suffix > 0
      ? { kind: 'partial', start: Math.max(0, size - suffix), end: size - 1 }
      : { kind: 'invalid' }
  }
  const start = Number.parseInt(startStr, 10)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { kind: 'invalid' }
  if (!endStr) return { kind: 'partial', start, end: size - 1 }
  const rawEnd = Number.parseInt(endStr, 10)
  return Number.isSafeInteger(rawEnd) && rawEnd >= start
    ? { kind: 'partial', start, end: Math.min(rawEnd, size - 1) }
    : { kind: 'invalid' }
}

function decodePreviewRelPath(rawRel: string): string {
  if (!rawRel) return ''
  const segments: string[] = []
  for (const part of rawRel.split('/')) {
    let decoded: string
    try { decoded = decodeURIComponent(part) } catch { throw new Fault('预览路径编码无效', 400, 'INVALID_PATH') }
    if (decoded === '' || decoded === '.') continue
    if (decoded === '..' || decoded.includes('\0') || decoded.includes('/') || decoded.includes('\\')) {
      throw new Fault('路径超出预览根目录范围', 403, 'PATH_OUT_OF_ROOT')
    }
    segments.push(decoded)
  }
  return segments.join('/')
}

async function readChunksUpTo(hub: Hub, node: string, realPath: string, limitBytes: number) {
  const parts: Buffer[] = []
  let offset = 0
  let eof = false
  while (offset < limitBytes) {
    const want = Math.min(MAX_REMOTE_CHUNK_BYTES, limitBytes - offset)
    const arg = JSON.stringify({ path: realPath, offset, length: want })
    const chunk = await queryRemoteFileNode<RemoteFileChunk>(hub, node, 'read_file_chunk', arg)
    const buf = chunk.dataBase64 ? Buffer.from(chunk.dataBase64, 'base64') : Buffer.alloc(0)
    if (buf.length > 0) { parts.push(buf); offset += buf.length }
    eof = chunk.eof || buf.length === 0
    if (eof) break
  }
  return { data: Buffer.concat(parts), eof }
}

export async function handleRemoteFileApiRoute(ctx: {
  url: URL; hub: Hub; store: Store; login: string; previewTokens: RemotePreviewTokenStore
}): Promise<unknown> {
  const { url, hub, store, login, previewTokens } = ctx
  const { pathname, searchParams } = url
  const node = required(searchParams.get('node'), '机器')
  const machine = store.needMachine(node)
  ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')
  const cwd = searchParams.get('cwd')?.trim() || undefined

  if (pathname === '/api/machines/files') {
    const rawPath = required(searchParams.get('path')?.trim() || cwd, '目录路径', 4000)
    const showHidden = searchParams.get('showHidden') === '1' || searchParams.get('showHidden') === 'true'
    const arg = JSON.stringify({ path: rawPath, ...(cwd ? { cwd } : {}), ...(showHidden ? { showHidden: true } : {}) })
    const listing = await queryRemoteFileNode<RemoteDirListResult>(hub, node, 'list_dir_files', arg)
    return { node, path: listing.path, ...(listing.parent ? { parent: listing.parent } : {}), entries: listing.entries, truncated: listing.truncated }
  }

  const rawPath = required(searchParams.get('path'), '文件路径', 4000)
  const statRes = await queryRemoteFileNode<RemoteFileStat>(hub, node, 'stat_file', JSON.stringify({ path: rawPath, ...(cwd ? { cwd } : {}) }))
  if (statRes.kind === 'directory') {
    const listing = await queryRemoteFileNode<RemoteDirListResult>(hub, node, 'list_dir_files', JSON.stringify({ path: statRes.realPath }))
    return {
      kind: 'directory' as const, node, path: statRes.path, realPath: statRes.realPath, name: statRes.name,
      ...(listing.parent ? { parent: listing.parent } : {}), entries: listing.entries, truncated: listing.truncated,
    }
  }

  const isWin = machine.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(statRes.realPath) || statRes.realPath.includes('\\')
  const { rootDir, relEntry } = computePreviewMount(statRes.realPath, cwd, isWin)
  const tokenRec = previewTokens.mint({ nodeId: node, rootDir, defaultRelPath: relEntry, sessionId: login })
  const previewUrl = `${PREVIEW_PREFIX}${tokenRec.token}/${encodePathSegments(relEntry)}`
  const downloadUrl = `${previewUrl}?download=1`

  const full = searchParams.get('full') === '1' || searchParams.get('full') === 'true'
  let maxBytes = full ? FULL_TEXT_MAX_BYTES : DEFAULT_TEXT_MAX_BYTES
  const maxBytesRaw = searchParams.get('maxBytes')
  if (maxBytesRaw?.trim()) {
    const parsed = Number(maxBytesRaw)
    ensure(Number.isFinite(parsed) && parsed > 0, 'maxBytes 参数无效', 400, 'INVALID_ARGUMENT')
    maxBytes = Math.max(1, Math.min(FULL_TEXT_MAX_BYTES, Math.floor(parsed)))
  }

  const classified = classifyByExt(statRes.ext, statRes.name)
  let previewKind: PreviewKind = classified.kind
  let content: string | undefined
  let loadedBytes = 0
  let truncated = false

  if (classified.explicitText || (classified.unknown && statRes.size <= DEFAULT_TEXT_MAX_BYTES)) {
    if (statRes.size === 0) {
      if (classified.unknown) previewKind = 'code'
      content = ''
    } else {
      const { data, eof } = await readChunksUpTo(hub, node, statRes.realPath, Math.min(statRes.size, maxBytes))
      if (!classified.explicitText && data.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        previewKind = 'binary'
      } else {
        if (classified.unknown) previewKind = 'code'
        content = data.toString('utf8')
        loadedBytes = data.length
        truncated = !eof && data.length < statRes.size
      }
    }
  }

  return {
    kind: 'file' as const, node, previewKind,
    path: statRes.path, realPath: statRes.realPath, name: statRes.name, dir: statRes.dir,
    size: statRes.size, mtimeMs: statRes.mtimeMs, ext: statRes.ext, mime: statRes.mime,
    ...(statRes.lineStart !== undefined ? { lineStart: statRes.lineStart } : {}),
    ...(statRes.lineEnd !== undefined ? { lineEnd: statRes.lineEnd } : {}),
    truncated, loadedBytes, ...(content !== undefined ? { content } : {}), previewUrl, downloadUrl,
  }
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); res.off('error', done); resolve() }
    res.once('drain', done)
    res.once('close', done)
    res.once('error', done)
  })
}

async function streamRemoteChunks(ctx: {
  res: ServerResponse
  hub: Hub
  node: string
  path: string
  rootDir?: string
  start: number
  byteLength: number
  writeHeaders: () => void
}): Promise<void> {
  const { res, hub, node, path, rootDir, start, byteLength, writeHeaders } = ctx
  let headersWritten = false
  let offset = start
  let remaining = byteLength
  try {
    while (remaining > 0) {
      if (res.destroyed || res.writableEnded) return
      const want = Math.min(MAX_REMOTE_CHUNK_BYTES, remaining)
      const arg = JSON.stringify({ path, ...(rootDir ? { rootDir } : {}), offset, length: want })
      const chunk = await queryRemoteFileNode<RemoteFileChunk>(hub, node, 'read_file_chunk', arg)
      if (res.destroyed || res.writableEnded) return
      const buf = chunk.dataBase64 ? Buffer.from(chunk.dataBase64, 'base64') : Buffer.alloc(0)
      if (!headersWritten) { writeHeaders(); headersWritten = true }
      if (buf.length === 0) break
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf
      const ok = res.write(slice)
      offset += slice.length
      remaining -= slice.length
      if (!ok && remaining > 0) await waitForDrainOrClose(res)
      if (chunk.eof) break
    }
    if (!headersWritten) writeHeaders()
    if (res.destroyed || res.writableEnded) return
    if (remaining > 0) res.destroy()
    else res.end()
  } catch (err) {
    if (res.headersSent) { if (!res.destroyed) res.destroy(); return }
    throw err
  }
}

function extractExtFromPath(filePath: string): string {
  const base = posix.basename(filePath.replaceAll('\\', '/'))
  return posix.extname(base).replace(/^\./, '').toLowerCase()
}

export async function handleRemoteImageRoute(ctx: {
  res: ServerResponse; url: URL; hub: Hub; store: Store
}): Promise<void> {
  const { res, url, hub, store } = ctx
  const node = required(url.searchParams.get('node'), '机器')
  store.needMachine(node)
  ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')
  const rawPath = required(url.searchParams.get('path'), '文件路径', 4000)
  const cwd = url.searchParams.get('cwd')?.trim() || undefined

  const st = await queryRemoteFileNode<RemoteFileStat>(
    hub,
    node,
    'stat_file',
    JSON.stringify({ path: rawPath, ...(cwd ? { cwd } : {}) }),
  )
  ensure(st.kind === 'file', '目标不是图片文件', 415, 'UNSUPPORTED_IMAGE_TYPE')
  const reqExt = st.ext.replace(/^\./, '').toLowerCase()
  const realExt = extractExtFromPath(st.realPath)
  const reqAllowed = IMAGE_EXTS.has(reqExt) || reqExt === 'svg'
  const realAllowed = IMAGE_EXTS.has(realExt) || realExt === 'svg'
  ensure(
    reqAllowed && realAllowed && (reqExt === 'svg') === (realExt === 'svg'),
    '仅支持内联读取图片文件',
    415,
    'UNSUPPORTED_IMAGE_TYPE',
  )
  const resolvedMime = INLINE_IMAGE_MIMES[realExt]
  ensure(resolvedMime, '仅支持内联读取图片文件', 415, 'UNSUPPORTED_IMAGE_TYPE')
  ensure(st.size <= MAX_INLINE_IMAGE_BYTES, '图片超出内联显示大小限制', 413, 'IMAGE_TOO_LARGE')

  const writeHeaders = () => {
    res.writeHead(200, {
      'Content-Type': formatContentType(resolvedMime),
      'Content-Length': String(st.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=60',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': buildPreviewCsp(resolvedMime, false),
    })
  }

  if (st.size === 0) { writeHeaders(); res.end(); return }
  await streamRemoteChunks({ res, hub, node, path: st.realPath, start: 0, byteLength: st.size, writeHeaders })
}

export async function handleRemotePreviewRoute(ctx: {
  req: IncomingMessage; res: ServerResponse; url: URL; rawPathname: string
  method: string; hub: Hub; previewTokens: RemotePreviewTokenStore
}): Promise<void> {
  const { req, res, url, rawPathname, method, hub, previewTokens } = ctx
  const rest = rawPathname.slice(PREVIEW_PREFIX.length)
  const slashIdx = rest.indexOf('/')
  const token = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest
  const rawRel = slashIdx >= 0 ? rest.slice(slashIdx + 1) : ''

  ensure(TOKEN_RE.test(token), '预览链接无效或已过期', 404, 'PREVIEW_TOKEN_INVALID')
  const record = previewTokens.get(token)
  ensure(record, '预览链接无效或已过期', 404, 'PREVIEW_TOKEN_INVALID')
  ensure(hub.live.has(record.nodeId), '目标机器离线', 409, 'NODE_OFFLINE')

  let relPath = decodePreviewRelPath(rawRel) || record.defaultRelPath
  const statAt = (p: string) =>
    queryRemoteFileNode<RemoteFileStat>(hub, record.nodeId, 'stat_file', JSON.stringify({ path: p, rootDir: record.rootDir }))

  let st = await statAt(relPath)
  if (st.kind === 'directory') {
    const indexRel = relPath ? `${relPath}/index.html` : 'index.html'
    st = await statAt(indexRel).catch(() => { throw new Fault('文件不存在', 404, 'FILE_NOT_FOUND') })
    ensure(st.kind === 'file', '文件不存在', 404, 'FILE_NOT_FOUND')
    relPath = indexRel
  }

  const range = parseHttpRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, st.size)
  if (range.kind === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Content-Length': '0' }).end()
    return
  }

  const byteLength = range.end >= range.start ? range.end - range.start + 1 : 0
  const download = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true'
  const writeHeaders = () => {
    const headers: OutgoingHttpHeaders = {
      'Content-Type': formatContentType(st.mime),
      'Accept-Ranges': 'bytes',
      'Content-Length': String(byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': buildPreviewCsp(st.mime, download),
    }
    if (!download) headers['Access-Control-Allow-Origin'] = '*'
    if (range.kind === 'partial') headers['Content-Range'] = `bytes ${range.start}-${range.end}/${st.size}`
    if (download) {
      const asciiName = st.name.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download'
      headers['Content-Disposition'] = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(st.name)}`
    }
    res.writeHead(range.kind === 'partial' ? 206 : 200, headers)
  }

  if (method === 'HEAD' || byteLength === 0) { writeHeaders(); res.end(); return }
  await streamRemoteChunks({
    res,
    hub,
    node: record.nodeId,
    path: relPath,
    rootDir: record.rootDir,
    start: range.start,
    byteLength,
    writeHeaders,
  })
}
