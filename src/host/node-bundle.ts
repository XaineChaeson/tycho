import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ensure } from '../contracts/errors.ts'
import { TYCHO_VERSION } from '../contracts/protocol.ts'
import type { Store } from '../store/store.ts'
import {
  collectRuntimeSourceFiles,
  computePackageDepsHash,
  DEFAULT_APP_ROOT,
  isAllowedRuntimePath,
  syncCachedCodeBuildId,
} from '../util/build-id.ts'
import type { AuthManager } from './auth.ts'

export type NodeBundleFile = {
  path: string
  sha256: string
  contentBase64: string
}

export type NodeBundlePayload = {
  v: 1
  version: string
  buildId: string
  packageDepsHash: string
  files: NodeBundleFile[]
}

export type BuiltNodeBundle = {
  version: string
  buildId: string
  packageDepsHash: string
  bundleSha256: string
  gzipBytes: Buffer
  fileCount: number
}

const bundleCache = new Map<string, BuiltNodeBundle>()

export function buildHostNodeBundle(
  appRoot: string = DEFAULT_APP_ROOT,
  opts: { version?: string; force?: boolean } = {},
): BuiltNodeBundle {
  const root = resolve(appRoot)
  const version = opts.version ?? TYCHO_VERSION
  const sourceFiles = collectRuntimeSourceFiles(root)
  const outer = createHash('sha256')
  let pkgJson: unknown = null

  for (const file of sourceFiles) {
    ensure(isAllowedRuntimePath(file.path), `非法更新包文件路径: ${file.path}`, 500, 'BUNDLE_INVALID_PATH')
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

  const buildId = outer.digest('hex').slice(0, 16)
  const packageDepsHash = computePackageDepsHash(pkgJson)
  syncCachedCodeBuildId(root, { buildId, packageDepsHash, fileCount: sourceFiles.length })
  const cacheKey = `${root}\0${version}`
  const existing = bundleCache.get(cacheKey)
  if (!opts.force && existing && existing.buildId === buildId && existing.packageDepsHash === packageDepsHash) {
    return existing
  }

  const payload: NodeBundlePayload = {
    v: 1,
    version,
    buildId,
    packageDepsHash,
    files: sourceFiles.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      contentBase64: file.content.toString('base64'),
    })),
  }

  const gzipBytes = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 })
  const bundleSha256 = createHash('sha256').update(gzipBytes).digest('hex')
  const built: BuiltNodeBundle = {
    version,
    buildId,
    packageDepsHash,
    bundleSha256,
    gzipBytes,
    fileCount: sourceFiles.length,
  }
  bundleCache.set(cacheKey, built)
  return built
}

export function clearNodeBundleCache(): void {
  bundleCache.clear()
}

export function verifyNodeBundleRequest(req: IncomingMessage, auth: AuthManager, store: Store): string {
  ensure(!req.headers.origin, '请求来源无效', 403, 'ORIGIN_FORBIDDEN')
  const authedNodeId = auth.identifyNode(req, store)
  ensure(authedNodeId, '节点认证失败', 401, 'NODE_UNAUTHORIZED')
  const rawClaimed = req.headers['x-tycho-node']
  const claimedNodeId = typeof rawClaimed === 'string' ? rawClaimed.trim() : ''
  ensure(claimedNodeId && claimedNodeId === authedNodeId, '节点标识认证失败', 401, 'NODE_UNAUTHORIZED')
  return authedNodeId
}

export function serveHostNodeBundle(
  req: IncomingMessage,
  res: ServerResponse,
  auth: AuthManager,
  store: Store,
  appRoot: string = DEFAULT_APP_ROOT,
): void {
  verifyNodeBundleRequest(req, auth, store)
  const bundle = buildHostNodeBundle(appRoot)
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/gzip')
  res.setHeader('Content-Length', String(bundle.gzipBytes.byteLength))
  res.setHeader('X-Tycho-Build-Id', bundle.buildId)
  res.setHeader('X-Tycho-Bundle-Sha256', bundle.bundleSha256)
  res.setHeader('Cache-Control', 'no-store')
  res.end(bundle.gzipBytes)
}

export function formatManualNodeUpdateCommand(os?: string, version: string = TYCHO_VERSION): string {
  const plat = (os ?? '').trim().toLowerCase()
  if (plat.includes('darwin') || plat.includes('mac')) {
    return [
      `# Update ~/.tycho/app/versions/${version} via release dir (or install.sh --version ${version})`,
      `tycho update --from <release-dir> --version ${version} --force`,
      'label="$(launchctl list | awk \'/tycho/{print $3; exit}\')"',
      'launchctl kickstart -k "gui/$(id -u)/${label:-io.tycho.tycho-node}"',
    ].join('\n')
  }
  if (plat.includes('win32') || plat.startsWith('win')) {
    return [
      `# Update %USERPROFILE%\\.tycho\\app\\versions\\${version} via release dir (or install.ps1 -Version ${version})`,
      `tycho update --from <release-dir> --version ${version} --force`,
      "$tasks = Get-ScheduledTask -TaskName 'tycho-node*' -ErrorAction SilentlyContinue",
      'if ($tasks) { $tasks | ForEach-Object { Stop-ScheduledTask -TaskName $_.TaskName; Start-ScheduledTask -TaskName $_.TaskName } } else { tycho stop --node }',
    ].join('\n')
  }
  return [
    `# Update ~/.tycho/app/versions/${version} via release dir (or install.sh --version ${version})`,
    `tycho update --from <release-dir> --version ${version} --force`,
    'systemctl --user restart tycho-node.service',
  ].join('\n')
}

export const manualNodeUpdateCommand = formatManualNodeUpdateCommand
