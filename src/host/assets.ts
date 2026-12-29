import type { IncomingMessage, ServerResponse } from 'node:http'
import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { AssetManifest, Topic } from '../contracts/api.ts'
import { Fault, ensure } from '../contracts/errors.ts'
import type { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'

export type ResolvedAssetEntry = {
  absPath: string
  mime: string
  immutable: boolean
}

export const STATIC_ASSETS: Record<string, { path: string; mime: string; immutable: boolean }> = {
  '/': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: false },
  '/index.html': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: false },
  '/app.js': { path: 'app.js', mime: 'text/javascript; charset=utf-8', immutable: false },
  '/app.css': { path: 'app.css', mime: 'text/css; charset=utf-8', immutable: false },
  '/favicon.svg': { path: 'favicon.svg', mime: 'image/svg+xml', immutable: false },
  '/manifest.webmanifest': {
    path: 'manifest.webmanifest',
    mime: 'application/manifest+json; charset=utf-8',
    immutable: false,
  },
  '/sw.js': { path: 'sw.js', mime: 'text/javascript; charset=utf-8', immutable: false },
  '/icon-192.png': { path: 'icon-192.png', mime: 'image/png', immutable: false },
  '/icon-512.png': { path: 'icon-512.png', mime: 'image/png', immutable: false },
}

export const ASSET_MANIFEST_FILE = 'asset-manifest.json'
const FORBIDDEN_RAW_PATH_RE = /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|\\|\0/i
const DEFAULT_ASSETS_DIR = join(import.meta.dirname, '..', '..', 'dist')

export const CSP_HEADER =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"

export const SAFE_INLINE_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export function isSafeRelativeAssetPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false
  const lower = rel.toLowerCase()
  if (lower === ASSET_MANIFEST_FILE || lower.endsWith(`/${ASSET_MANIFEST_FILE}`) || lower.endsWith('.map')) {
    return false
  }
  const segments = rel.split('/')
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
}

export function isSafeAssetUrlPath(urlPath: string): boolean {
  if (!urlPath.startsWith('/') || urlPath.includes('\\') || urlPath.includes('\0')) return false
  const lower = urlPath.toLowerCase()
  if (lower === `/${ASSET_MANIFEST_FILE}` || lower.endsWith('.map')) return false
  return !urlPath.split('/').includes('..')
}

export function buildFallbackAllowlist(assetsRoot: string): Map<string, ResolvedAssetEntry> {
  const out = new Map<string, ResolvedAssetEntry>()
  for (const [urlPath, entry] of Object.entries(STATIC_ASSETS)) {
    out.set(urlPath, {
      absPath: resolve(assetsRoot, entry.path),
      mime: entry.mime,
      immutable: false,
    })
  }
  return out
}

export function parseAssetManifest(assetsRoot: string, raw: string): Map<string, ResolvedAssetEntry> {
  const out = new Map<string, ResolvedAssetEntry>()
  let parsed: AssetManifest
  try {
    parsed = JSON.parse(raw) as AssetManifest
  } catch {
    return out
  }
  if (
    !parsed ||
    parsed.version !== 1 ||
    !parsed.files ||
    typeof parsed.files !== 'object' ||
    Array.isArray(parsed.files)
  ) {
    return out
  }
  for (const [urlPath, entry] of Object.entries(parsed.files)) {
    if (!isSafeAssetUrlPath(urlPath) || !entry || typeof entry !== 'object') continue
    if (typeof entry.path !== 'string' || !isSafeRelativeAssetPath(entry.path)) continue
    if (typeof entry.mime !== 'string' || !entry.mime.trim() || /[\r\n]/.test(entry.mime)) continue
    const absPath = resolve(assetsRoot, ...entry.path.split('/'))
    if (absPath === assetsRoot || !inside(assetsRoot, absPath)) continue
    const immutable =
      entry.immutable === true &&
      entry.path.startsWith('assets/') &&
      urlPath !== '/' &&
      urlPath !== '/index.html' &&
      urlPath !== '/sw.js'
    out.set(urlPath, { absPath, mime: entry.mime.trim(), immutable })
  }
  return out
}

export function detectFileMime(bytes: Buffer, declaredMime: string | undefined): string {
  const prefix = bytes.subarray(0, 16).toString('hex')
  if (prefix.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (prefix.startsWith('ffd8ff')) return 'image/jpeg'
  if (/^474946383[79]61/.test(prefix)) return 'image/gif'
  if (/^52494646.{8}57454250/.test(prefix)) return 'image/webp'
  if (prefix.startsWith('255044462d')) return 'application/pdf'
  if (declaredMime && ['application/json', 'text/csv', 'text/markdown', 'text/plain'].includes(declaredMime)) {
    return declaredMime
  }
  return 'application/octet-stream'
}

export function applyDefaultResponseHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', CSP_HEADER)
}

export async function serveStoredFile(
  store: Store,
  dataDir: string,
  fileId: string,
  res: ServerResponse,
  topic?: Topic,
  inline = false,
): Promise<void> {
  const file = store.needFile(fileId)
  ensure(!topic || topic.project === file.project, '附件不属于当前项目', 403)
  const filesRoot = resolve(dataDir, 'files')
  const target = resolve(filesRoot, file.path)
  ensure(target !== filesRoot && inside(filesRoot, target), '文件路径无效', 400, 'INVALID_FILE_PATH')
  const bytes = await readFile(target)
  const verifiedMime = inline ? detectFileMime(bytes, undefined) : 'application/octet-stream'
  if (inline && SAFE_INLINE_MIMES.has(verifiedMime)) {
    const asciiName = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'file'
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    )
    res.setHeader('Content-Type', verifiedMime)
    res.setHeader(
      'Content-Security-Policy',
      verifiedMime === 'application/pdf'
        ? "script-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
        : "default-src 'none'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    )
  } else {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    res.setHeader('Content-Type', 'application/octet-stream')
  }
  res.end(bytes)
}

export function parseMigratedPort(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined
}

export function parseMigratedPublicUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined
  } catch {
    return undefined
  }
}

export function resolveHostHttpConfig<
  T extends { publicUrl?: string; reverseProxyPort?: number; trustProxy?: boolean },
>(config: T, store: Store): T {
  const tunables = store.getMeta<Record<string, unknown>>('settings', 'tunables')
  const httpMeta = store.getMeta<Record<string, unknown>>('settings', 'http')
  const publicUrl =
    config.publicUrl !== undefined
      ? config.publicUrl
      : parseMigratedPublicUrl(tunables?.['http.publicUrl'] ?? httpMeta?.publicUrl)
  const reverseProxyPort =
    config.reverseProxyPort !== undefined
      ? config.reverseProxyPort
      : parseMigratedPort(tunables?.['http.reverseProxyPort'] ?? httpMeta?.reverseProxyPort)
  const trustProxy =
    config.trustProxy !== undefined
      ? config.trustProxy
      : reverseProxyPort !== undefined
        ? true
        : undefined
  return {
    ...config,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    ...(reverseProxyPort !== undefined ? { reverseProxyPort } : {}),
    ...(trustProxy !== undefined ? { trustProxy } : {}),
  }
}

export function resolvePublicUrl(
  configuredPublicUrl: string | undefined,
  isSecureRequest: (req: IncomingMessage) => boolean,
  req: IncomingMessage,
): string | undefined {
  if (configuredPublicUrl) return configuredPublicUrl.replace(/\/+$/, '')
  const host = req.headers.host?.trim()
  if (!host) return undefined
  try {
    const proto = isSecureRequest(req) ? 'https' : 'http'
    return new URL(`${proto}://${host}`).origin
  } catch {
    return undefined
  }
}

export class StaticAssetServer {
  private assetCache?: {
    root: string
    mtimeMs: number
    size: number
    allowlist: Map<string, ResolvedAssetEntry>
  }

  private async loadAllowlist(assetsDir?: string): Promise<Map<string, ResolvedAssetEntry>> {
    const assetsRoot = resolve(assetsDir ?? DEFAULT_ASSETS_DIR)
    const manifestPath = join(assetsRoot, ASSET_MANIFEST_FILE)
    const st = await lstat(manifestPath).catch(() => null)
    if (!st) {
      if (this.assetCache?.root === assetsRoot && this.assetCache.mtimeMs === -1) {
        return this.assetCache.allowlist
      }
      const fallback = buildFallbackAllowlist(assetsRoot)
      this.assetCache = { root: assetsRoot, mtimeMs: -1, size: -1, allowlist: fallback }
      return fallback
    }
    if (!st.isFile() || st.isSymbolicLink()) return new Map()
    if (
      this.assetCache?.root === assetsRoot &&
      this.assetCache.mtimeMs === st.mtimeMs &&
      this.assetCache.size === st.size
    ) {
      return this.assetCache.allowlist
    }
    const raw = await readFile(manifestPath, 'utf8').catch(() => '')
    const allowlist = parseAssetManifest(assetsRoot, raw)
    this.assetCache = { root: assetsRoot, mtimeMs: st.mtimeMs, size: st.size, allowlist }
    return allowlist
  }

  async tryServe(
    req: IncomingMessage,
    path: string,
    res: ServerResponse,
    assetsDir?: string,
  ): Promise<boolean> {
    const rawTarget = (req.url ?? '/').split('?')[0] ?? '/'
    const lowerPath = path.toLowerCase()
    if (
      FORBIDDEN_RAW_PATH_RE.test(rawTarget) ||
      lowerPath === `/${ASSET_MANIFEST_FILE}` ||
      lowerPath.endsWith('.map')
    ) {
      throw new Fault('找不到此资源', 404, 'NOT_FOUND')
    }
    const allowlist = await this.loadAllowlist(assetsDir)
    const entry = allowlist.get(path)
    if (!entry) {
      if (path === '/assets' || path.startsWith('/assets/')) {
        throw new Fault('找不到此资源', 404, 'NOT_FOUND')
      }
      return false
    }
    const assetsRoot = resolve(assetsDir ?? DEFAULT_ASSETS_DIR)
    ensure(entry.absPath !== assetsRoot && inside(assetsRoot, entry.absPath), '找不到此资源', 404, 'NOT_FOUND')
    const st = await lstat(entry.absPath).catch(() => null)
    ensure(st?.isFile() && !st.isSymbolicLink(), '找不到此资源', 404, 'NOT_FOUND')
    const bytes = await readFile(entry.absPath).catch(() => {
      throw new Fault('找不到此资源', 404, 'NOT_FOUND')
    })
    res.setHeader('Content-Type', entry.mime)
    res.setHeader('Cache-Control', entry.immutable ? 'public, max-age=31536000, immutable' : 'no-store')
    res.end(bytes)
    return true
  }
}
