import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Fault, ensure } from '../contracts/errors.ts'
import { inside } from '../util/path.ts'

export const MAX_REMOTE_CHUNK_BYTES = 4 * 1024 * 1024
const MAX_PATH_LENGTH = 4000
const MAX_DIR_ENTRIES = 1000
const STAT_BATCH_SIZE = 64

export type ParsedRemotePath = { path: string; lineStart?: number; lineEnd?: number }

export type RemoteFileStat = {
  path: string; realPath: string; name: string; dir: string
  kind: 'file' | 'directory'; size: number; mtimeMs: number; ext: string; mime: string
  lineStart?: number; lineEnd?: number
}

export type RemoteFileChunk = {
  path: string; size: number; offset: number; length: number
  eof: boolean; mtimeMs: number; mime: string; dataBase64: string
}

export type RemoteDirFileEntry = {
  name: string; path: string; kind: 'file' | 'directory'; size: number; mtimeMs: number; ext: string
}

export type RemoteDirListResult = {
  path: string; parent?: string; entries: RemoteDirFileEntry[]; truncated: boolean
}

const MIME_TABLE: ReadonlyArray<readonly [string, string]> = [
  ['html htm', 'text/html'], ['js mjs cjs', 'text/javascript'], ['css', 'text/css'],
  ['json jsonc json5 map', 'application/json'], ['md mdx markdown', 'text/markdown'],
  ['csv', 'text/csv'], ['tsv', 'text/tab-separated-values'], ['svg', 'image/svg+xml'],
  ['png', 'image/png'], ['jpg jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif'],
  ['bmp', 'image/bmp'], ['ico', 'image/x-icon'], ['avif', 'image/avif'], ['pdf', 'application/pdf'],
  ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'], ['ogg oga', 'audio/ogg'],
  ['flac', 'audio/flac'], ['aac', 'audio/aac'], ['mp4 m4v', 'video/mp4'], ['webm', 'video/webm'],
  ['mov', 'video/quicktime'], ['woff2', 'font/woff2'], ['woff', 'font/woff'], ['ttf', 'font/ttf'],
  ['otf', 'font/otf'], ['wasm', 'application/wasm'], ['xml', 'application/xml'],
  ['yaml yml', 'text/yaml'], ['toml', 'text/toml'],
  ['txt log ts tsx jsx py rs go sh ps1 sql ini cfg conf env', 'text/plain'],
]

const MIME_BY_EXT = new Map<string, string>()
for (const [exts, mime] of MIME_TABLE) {
  for (const ext of exts.split(' ')) MIME_BY_EXT.set(ext, mime)
}

export function detectMimeByExt(ext: string): string {
  return MIME_BY_EXT.get(ext.replace(/^\./, '').toLowerCase()) ?? 'application/octet-stream'
}

function safeDecodeUri(input: string): string {
  try {
    return decodeURIComponent(input)
  } catch {
    return input.replace(/%(?:[0-9A-Fa-f]{2})+/g, (seq) => {
      try { return decodeURIComponent(seq) } catch { return seq }
    })
  }
}

function normalizeLineRange(startRaw?: string, endRaw?: string): { lineStart?: number; lineEnd?: number } {
  if (!startRaw) return {}
  const start = Number.parseInt(startRaw, 10)
  if (!Number.isSafeInteger(start) || start < 1) return {}
  if (!endRaw) return { lineStart: start }
  const end = Number.parseInt(endRaw, 10)
  if (!Number.isSafeInteger(end) || end < 1) return { lineStart: start }
  return { lineStart: Math.min(start, end), lineEnd: Math.max(start, end) }
}

export function parseRemotePathInput(rawPath: string): ParsedRemotePath {
  let text = rawPath.trim()
  let lineStart: number | undefined
  let lineEnd: number | undefined

  const hashLine = /#L(\d+)(?:-L?(\d+))?$/i.exec(text)
  if (hashLine) {
    ;({ lineStart, lineEnd } = normalizeLineRange(hashLine[1], hashLine[2]))
    text = text.slice(0, hashLine.index)
  }

  if (/^file:\/\//i.test(text)) {
    const hashIdx = text.indexOf('#')
    if (hashIdx >= 0) text = text.slice(0, hashIdx)
    const queryIdx = text.indexOf('?')
    if (queryIdx >= 0) text = text.slice(0, queryIdx)
    let rest = text.slice('file://'.length)
    if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length)
    else if (!rest.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(rest)) rest = `//${rest}`
    text = safeDecodeUri(rest)
    if (/^\/[A-Za-z]:[\\/]/.test(text)) text = text.slice(1)
  } else if (lineStart === undefined) {
    const colonCol = /^(.+):(\d+):(\d+)$/.exec(text)
    const colonLine = colonCol ?? /^(.+):(\d+)(?:-(\d+))?$/.exec(text)
    if (colonLine) {
      const prefix = colonLine[1]!
      if (!(prefix.length === 1 && /^[A-Za-z]$/.test(prefix)) && !/[\\/]$/.test(prefix)) {
        const range = normalizeLineRange(colonLine[2], colonCol ? undefined : colonLine[3])
        if (range.lineStart !== undefined) {
          ;({ lineStart, lineEnd } = range)
          text = prefix
        }
      }
    }
  }

  return {
    path: text,
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
  }
}

function isPlatformAbsolute(p: string): boolean {
  return process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/')
}

function assertSafePathChars(value: string, label: string): void {
  ensure(value.length > 0 && value.length <= MAX_PATH_LENGTH && !value.includes('\0'), `${label}路径无效`, 400, 'INVALID_PATH')
  ensure(!/^[\\/]{2}/.test(value), '不支持网络 UNC 路径', 400, 'INVALID_PATH')
  if (process.platform === 'win32') ensure(!/^[A-Za-z]:(?![\\/])/.test(value), `${label}路径无效`, 400, 'INVALID_PATH')
}

function mapFsError(err: unknown, label: string): never {
  if (err instanceof Fault) throw err
  const code = (err as { code?: string } | undefined)?.code
  if (code === 'EACCES' || code === 'EPERM') throw new Fault(`无权访问${label}`, 403, 'FILE_FORBIDDEN')
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new Fault(`${label}不存在或无法访问`, 404, 'FILE_NOT_FOUND')
  if (code === 'EISDIR') throw new Fault(`${label}是目录而非文件`, 400, 'IS_A_DIRECTORY')
  throw new Fault(`无法访问${label}`, 400, 'INVALID_PATH')
}

function parseJsonArg<T>(arg: string): T {
  try {
    const parsed = JSON.parse(arg || '{}')
    ensure(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '参数格式无效', 400, 'INVALID_ARGUMENT')
    return parsed as T
  } catch (err) {
    if (err instanceof Fault) throw err
    throw new Fault('参数格式无效', 400, 'INVALID_ARGUMENT')
  }
}

export async function resolveRemotePath(rawPath: string, cwd?: string, rootDir?: string) {
  ensure(
    typeof rawPath === 'string' && rawPath.trim().length > 0 && rawPath.length <= MAX_PATH_LENGTH && !rawPath.includes('\0'),
    '文件路径无效',
    400,
    'INVALID_PATH',
  )
  const parsed = parseRemotePathInput(rawPath)
  let target = parsed.path
  assertSafePathChars(target, '目标')

  let realRoot: string | undefined
  let resolved: string
  if (rootDir?.trim()) {
    const cleanRoot = rootDir.trim()
    assertSafePathChars(cleanRoot, '根目录')
    ensure(isPlatformAbsolute(cleanRoot), '根目录必须是绝对路径', 400, 'INVALID_PATH')
    realRoot = await realpath(cleanRoot).catch((e) => mapFsError(e, '根目录'))
    ensure(!/^[\\/]{2}/.test(realRoot), '根目录路径无效', 400, 'INVALID_PATH')
    resolved = resolve(realRoot, target)
    ensure(inside(realRoot, resolved), '路径超出预览根目录范围', 403, 'PATH_OUT_OF_ROOT')
  } else {
    if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
      target = target === '~' ? homedir() : join(homedir(), target.slice(2))
    }
    if (isPlatformAbsolute(target)) {
      resolved = resolve(target)
    } else if (cwd?.trim()) {
      const cleanCwd = cwd.trim()
      assertSafePathChars(cleanCwd, '工作目录')
      ensure(isPlatformAbsolute(cleanCwd), '工作目录必须是绝对路径', 400, 'INVALID_PATH')
      resolved = resolve(cleanCwd, target)
    } else {
      throw new Fault('相对路径需要提供工作目录', 400, 'INVALID_PATH')
    }
  }

  ensure(!/^[\\/]{2}/.test(resolved), '目标路径无效', 400, 'INVALID_PATH')
  const realPath = await realpath(resolved).catch((e) => mapFsError(e, '文件或目录'))
  ensure(!/^[\\/]{2}/.test(realPath), '目标路径无效', 400, 'INVALID_PATH')
  if (realRoot !== undefined) ensure(inside(realRoot, realPath), '目标超出预览根目录范围', 403, 'PATH_OUT_OF_ROOT')

  return {
    resolved,
    realPath,
    ...(realRoot !== undefined ? { realRoot } : {}),
    ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
    ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {}),
  }
}

export async function statRemoteFile(arg: string): Promise<RemoteFileStat> {
  const payload = parseJsonArg<{ path?: string; cwd?: string; rootDir?: string }>(arg)
  const { resolved, realPath, lineStart, lineEnd } = await resolveRemotePath(payload.path ?? '', payload.cwd, payload.rootDir)
  const st = await stat(realPath).catch((e) => mapFsError(e, '文件或目录'))
  ensure(st.isFile() || st.isDirectory(), '不支持的文件类型', 400, 'UNSUPPORTED_FILE_TYPE')
  const kind = st.isDirectory() ? 'directory' : 'file'
  const name = basename(resolved) || resolved
  const ext = kind === 'file' ? extname(name).replace(/^\./, '').toLowerCase() : ''
  return {
    path: resolved, realPath, name, dir: dirname(resolved), kind,
    size: st.size, mtimeMs: st.mtimeMs, ext,
    mime: kind === 'file' ? detectMimeByExt(ext) : 'inode/directory',
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
  }
}

export async function readRemoteFileChunk(arg: string): Promise<RemoteFileChunk> {
  const payload = parseJsonArg<{ path?: string; cwd?: string; rootDir?: string; offset?: number; length?: number }>(arg)
  const { realPath } = await resolveRemotePath(payload.path ?? '', payload.cwd, payload.rootDir)
  const offset = payload.offset === undefined ? 0 : Number(payload.offset)
  ensure(Number.isSafeInteger(offset) && offset >= 0, 'offset 参数无效', 400, 'INVALID_ARGUMENT')
  const rawLen = payload.length === undefined ? MAX_REMOTE_CHUNK_BYTES : Number(payload.length)
  ensure(Number.isFinite(rawLen), 'length 参数无效', 400, 'INVALID_ARGUMENT')
  const length = Math.max(1, Math.min(MAX_REMOTE_CHUNK_BYTES, Math.floor(rawLen)))

  const fh = await open(realPath, 'r').catch((e) => mapFsError(e, '文件'))
  try {
    const st = await fh.stat()
    ensure(st.isFile(), '目标不是普通文件', 400, 'NOT_A_FILE')
    const mime = detectMimeByExt(extname(realPath))
    if (offset >= st.size) {
      return { path: realPath, size: st.size, offset, length: 0, eof: true, mtimeMs: st.mtimeMs, mime, dataBase64: '' }
    }
    const toRead = Math.min(length, st.size - offset)
    const buf = Buffer.allocUnsafe(toRead)
    let totalRead = 0
    while (totalRead < toRead) {
      const { bytesRead } = await fh.read(buf, totalRead, toRead - totalRead, offset + totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
    const slice = totalRead === toRead ? buf : buf.subarray(0, totalRead)
    return {
      path: realPath, size: st.size, offset, length: totalRead,
      eof: offset + totalRead >= st.size, mtimeMs: st.mtimeMs, mime, dataBase64: slice.toString('base64'),
    }
  } catch (err) {
    mapFsError(err, '文件')
  } finally {
    await fh.close().catch(() => {})
  }
}

export async function listRemoteDirFiles(arg: string): Promise<RemoteDirListResult> {
  const payload = parseJsonArg<{ path?: string; cwd?: string; rootDir?: string; showHidden?: boolean }>(arg)
  const { realPath, realRoot } = await resolveRemotePath(payload.path ?? '', payload.cwd, payload.rootDir)
  const dirStat = await stat(realPath).catch((e) => mapFsError(e, '目录'))
  ensure(dirStat.isDirectory(), '目标路径不是目录', 400, 'NOT_A_DIRECTORY')
  const rawEntries = await readdir(realPath, { withFileTypes: true }).catch((e) => mapFsError(e, '目录'))

  const showHidden = payload.showHidden === true
  type Candidate = { name: string; fullPath: string; kind: 'file' | 'directory'; size?: number; mtimeMs?: number }
  const candidates: Candidate[] = []
  for (const entry of rawEntries) {
    if (!showHidden && entry.name.startsWith('.')) continue
    const fullPath = join(realPath, entry.name)
    if (entry.isDirectory()) candidates.push({ name: entry.name, fullPath, kind: 'directory' })
    else if (entry.isFile()) candidates.push({ name: entry.name, fullPath, kind: 'file' })
    else if (entry.isSymbolicLink()) {
      const t = await stat(fullPath).catch(() => null)
      if (t?.isDirectory()) candidates.push({ name: entry.name, fullPath, kind: 'directory', size: 0, mtimeMs: t.mtimeMs })
      else if (t?.isFile()) candidates.push({ name: entry.name, fullPath, kind: 'file', size: t.size, mtimeMs: t.mtimeMs })
    }
  }

  candidates.sort((a, b) =>
    a.kind !== b.kind
      ? (a.kind === 'directory' ? -1 : 1)
      : a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name),
  )

  const truncated = candidates.length > MAX_DIR_ENTRIES
  const slice = candidates.slice(0, MAX_DIR_ENTRIES)
  const entries: RemoteDirFileEntry[] = []
  for (let i = 0; i < slice.length; i += STAT_BATCH_SIZE) {
    const batch = await Promise.all(
      slice.slice(i, i + STAT_BATCH_SIZE).map(async (item): Promise<RemoteDirFileEntry> => {
        const info = item.mtimeMs === undefined ? await stat(item.fullPath).catch(() => null) : null
        const ext = item.kind === 'file' ? extname(item.name).replace(/^\./, '').toLowerCase() : ''
        return {
          name: item.name, path: item.fullPath, kind: item.kind,
          size: item.kind === 'file' ? (item.size ?? info?.size ?? 0) : 0,
          mtimeMs: item.mtimeMs ?? info?.mtimeMs ?? 0, ext,
        }
      }),
    )
    entries.push(...batch)
  }

  const up = dirname(realPath)
  const parent = up && up !== realPath && (!realRoot || inside(realRoot, up)) ? up : undefined
  return { path: realPath, ...(parent ? { parent } : {}), entries, truncated }
}
