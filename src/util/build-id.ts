import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AssetManifest, HostBuildInfo } from '../contracts/api.ts'
import { TYCHO_VERSION } from '../contracts/protocol.ts'

export const RUNTIME_SRC_DIRS = [
  'cli',
  'contracts',
  'drivers',
  'host',
  'migration',
  'modules',
  'node',
  'store',
  'util',
] as const

export const RUNTIME_SRC_DIR_SET: ReadonlySet<string> = new Set(RUNTIME_SRC_DIRS)
export const DEFAULT_APP_ROOT = resolve(import.meta.dirname, '..', '..')
export const DEFAULT_ASSETS_DIR = join(DEFAULT_APP_ROOT, 'dist')

export type RuntimeSourceFile = {
  path: string
  content: Buffer
  sha256: string
}

export type CodeBuildInfo = {
  buildId: string
  packageDepsHash: string
  fileCount: number
}

function comparePosix(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function isAllowedRuntimePath(relPosix: string): boolean {
  if (!relPosix || relPosix.startsWith('/') || relPosix.includes('\\') || relPosix.includes('\0')) {
    return false
  }
  if (relPosix === 'package.json' || relPosix === 'main.ts') return true
  const segments = relPosix.split('/')
  if (segments.length < 3 || segments[0] !== 'src') return false
  if (!RUNTIME_SRC_DIR_SET.has(segments[1]!)) return false
  if (!relPosix.endsWith('.ts')) return false
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
}

export function normalizeLfBuffer(raw: Buffer | string): Buffer {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8')
  return Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort(comparePosix)
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`
}

export function computePackageDepsHash(pkgJson: unknown): string {
  const rawDeps =
    pkgJson && typeof pkgJson === 'object' && !Array.isArray(pkgJson)
      ? (pkgJson as { dependencies?: unknown }).dependencies
      : undefined
  const deps =
    rawDeps && typeof rawDeps === 'object' && !Array.isArray(rawDeps)
      ? (rawDeps as Record<string, unknown>)
      : {}
  return createHash('sha256').update(canonicalJson(deps)).digest('hex')
}

function safeLstat(filePath: string) {
  try {
    return lstatSync(filePath)
  } catch {
    return null
  }
}

function readNormalizedFile(absPath: string, relPosix: string): RuntimeSourceFile {
  const content = normalizeLfBuffer(readFileSync(absPath, 'utf8'))
  const sha256 = createHash('sha256').update(content).digest('hex')
  return { path: relPosix, content, sha256 }
}

export function collectRuntimeSourceFiles(appRoot: string = DEFAULT_APP_ROOT): RuntimeSourceFile[] {
  const root = resolve(appRoot)
  const collected: RuntimeSourceFile[] = []

  for (const top of ['package.json', 'main.ts'] as const) {
    const abs = join(root, top)
    const st = safeLstat(abs)
    if (st && st.isFile() && !st.isSymbolicLink()) {
      collected.push(readNormalizedFile(abs, top))
    }
  }

  const srcRoot = join(root, 'src')
  const srcStat = safeLstat(srcRoot)
  if (srcStat && srcStat.isDirectory() && !srcStat.isSymbolicLink()) {
    const walk = (absDir: string, relPrefix: string) => {
      const entries = readdirSync(absDir).sort(comparePosix)
      for (const name of entries) {
        const absChild = join(absDir, name)
        const st = safeLstat(absChild)
        if (!st || st.isSymbolicLink()) continue
        const relChild = `${relPrefix}/${name}`
        if (st.isDirectory()) {
          walk(absChild, relChild)
        } else if (st.isFile() && name.endsWith('.ts') && isAllowedRuntimePath(relChild)) {
          collected.push(readNormalizedFile(absChild, relChild))
        }
      }
    }

    for (const dir of RUNTIME_SRC_DIRS) {
      const absSub = join(srcRoot, dir)
      const st = safeLstat(absSub)
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
      walk(absSub, `src/${dir}`)
    }
  }

  collected.sort((a, b) => comparePosix(a.path, b.path))
  return collected
}

export function computeCodeBuildId(appRoot: string = DEFAULT_APP_ROOT): CodeBuildInfo {
  const files = collectRuntimeSourceFiles(appRoot)
  const outer = createHash('sha256')
  let pkgJson: unknown = null

  for (const file of files) {
    outer.update(file.path)
    outer.update('\0')
    outer.update(file.sha256)
    outer.update('\n')
    if (file.path === 'package.json') {
      try {
        pkgJson = JSON.parse(file.content.toString('utf8'))
      } catch {
        pkgJson = null
      }
    }
  }

  return {
    buildId: outer.digest('hex').slice(0, 16),
    packageDepsHash: computePackageDepsHash(pkgJson),
    fileCount: files.length,
  }
}

let cachedDefaultCodeBuild: CodeBuildInfo | undefined

type WebBuildCacheEntry =
  | { kind: 'manifest'; mtimeMs: number; size: number; buildId: string }
  | { kind: 'fallback'; sig: string; buildId: string | undefined }

const webBuildCache = new Map<string, WebBuildCacheEntry>()

export function getCachedCodeBuildId(appRoot?: string): CodeBuildInfo {
  const resolved = appRoot ? resolve(appRoot) : DEFAULT_APP_ROOT
  if (resolved === DEFAULT_APP_ROOT) {
    cachedDefaultCodeBuild ??= computeCodeBuildId(DEFAULT_APP_ROOT)
    return cachedDefaultCodeBuild
  }
  return computeCodeBuildId(resolved)
}

export function syncCachedCodeBuildId(appRoot: string, info: CodeBuildInfo): void {
  if (resolve(appRoot) === DEFAULT_APP_ROOT) {
    cachedDefaultCodeBuild = info
  }
}

export function clearBuildIdCaches(): void {
  cachedDefaultCodeBuild = undefined
  webBuildCache.clear()
}

export function computeWebBuildId(assetsDir: string = DEFAULT_ASSETS_DIR): string | undefined {
  const dir = resolve(assetsDir)
  const manifestPath = join(dir, 'asset-manifest.json')
  const manifestStat = safeLstat(manifestPath)
  const cached = webBuildCache.get(dir)

  if (manifestStat && manifestStat.isFile() && !manifestStat.isSymbolicLink()) {
    if (
      cached?.kind === 'manifest' &&
      cached.mtimeMs === manifestStat.mtimeMs &&
      cached.size === manifestStat.size
    ) {
      return cached.buildId
    }
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<AssetManifest>
      if (typeof parsed?.buildId === 'string' && parsed.buildId.trim()) {
        const buildId = parsed.buildId.trim()
        webBuildCache.set(dir, {
          kind: 'manifest',
          mtimeMs: manifestStat.mtimeMs,
          size: manifestStat.size,
          buildId,
        })
        return buildId
      }
    } catch {
      // fall through to app.js + app.css hash fallback
    }
  }

  const assetStats = (['app.js', 'app.css'] as const).map((name) => {
    const abs = join(dir, name)
    const st = safeLstat(abs)
    return { name, abs, valid: Boolean(st && st.isFile() && !st.isSymbolicLink()), st }
  })
  const fallbackSig = [
    manifestStat ? `${manifestStat.mtimeMs}:${manifestStat.size}` : 'none',
    ...assetStats.map((a) => (a.valid && a.st ? `${a.st.mtimeMs}:${a.st.size}` : 'none')),
  ].join('|')
  if (cached?.kind === 'fallback' && cached.sig === fallbackSig) {
    return cached.buildId
  }

  const hash = createHash('sha256')
  let found = 0
  for (const item of assetStats) {
    if (!item.valid) continue
    hash.update(item.name)
    hash.update('\0')
    hash.update(readFileSync(item.abs))
    hash.update('\n')
    found++
  }
  const buildId = found > 0 ? hash.digest('hex').slice(0, 16) : undefined
  webBuildCache.set(dir, { kind: 'fallback', sig: fallbackSig, buildId })
  return buildId
}

export function canSelfUpdateRoot(appRoot: string = DEFAULT_APP_ROOT): boolean {
  if (process.env.TYCHO_DISABLE_SELF_UPDATE === '1') return false
  const root = resolve(appRoot)

  const mainStat = safeLstat(join(root, 'main.ts'))
  const pkgStat = safeLstat(join(root, 'package.json'))
  const srcStat = safeLstat(join(root, 'src'))
  if (
    !mainStat?.isFile() ||
    mainStat.isSymbolicLink() ||
    !pkgStat?.isFile() ||
    pkgStat.isSymbolicLink() ||
    !srcStat?.isDirectory() ||
    srcStat.isSymbolicLink()
  ) {
    return false
  }

  const gitStat = safeLstat(join(root, '.git'))
  if (gitStat && process.env.TYCHO_ALLOW_DEV_SELF_UPDATE !== '1') {
    return false
  }

  try {
    accessSync(root, constants.W_OK)
    accessSync(join(root, 'src'), constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function resolveHostBuildInfo(appRoot?: string, assetsDir?: string): HostBuildInfo {
  const code = getCachedCodeBuildId(appRoot)
  const webBuildId = computeWebBuildId(assetsDir ?? DEFAULT_ASSETS_DIR)
  return {
    version: TYCHO_VERSION,
    buildId: code.buildId,
    ...(webBuildId ? { webBuildId } : {}),
  }
}
