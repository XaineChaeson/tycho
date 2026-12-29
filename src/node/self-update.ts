import { createHash, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import type { NodeBundlePayload } from '../host/node-bundle.ts'
import {
  canSelfUpdateRoot,
  computeCodeBuildId,
  computePackageDepsHash,
  isAllowedRuntimePath,
} from '../util/build-id.ts'
import { inside } from '../util/path.ts'
import { validateLinkBaseUrl } from './link.ts'

export type ApplySelfUpdateOptions = {
  appRoot: string
  hostUrl: string
  nodeId: string
  nodeSecret: string
  expectedBuildId: string
  expectedBundleSha256: string
  fetchImpl?: typeof fetch
  assertIdle?: () => void
}

export type ApplySelfUpdateResult = {
  ok: true
  appliedBuildId: string
  restarting: true
  fileCount: number
}

const MAX_GZIP_BYTES = 16 * 1024 * 1024
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000
const BUILD_ID_RE = /^[a-f0-9]{16}$/i
const SHA256_RE = /^[a-f0-9]{64}$/i
const LOCK_FILE = 'install.lock'
const SWAP_ITEMS = ['src', 'main.ts', 'package.json'] as const
type SwapItem = (typeof SWAP_ITEMS)[number]

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function timingSafeHexEqual(expected: string, actual: string): boolean {
  if (!SHA256_RE.test(expected) || !SHA256_RE.test(actual)) return false
  return timingSafeEqual(Buffer.from(expected.toLowerCase(), 'hex'), Buffer.from(actual.toLowerCase(), 'hex'))
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

async function withInstallLock<T>(appRoot: string, action: string, work: () => Promise<T>): Promise<T> {
  const lockPath = join(appRoot, LOCK_FILE)
  const payload = JSON.stringify({ pid: process.pid, action, createdAt: new Date().toISOString() }) + '\n'
  for (let i = 0; i < 2; i++) {
    try {
      await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600 })
      break
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err
      const cur = await readFile(lockPath, 'utf8')
        .then((s) => JSON.parse(s))
        .catch(() => null)
      if (cur && typeof cur.pid === 'number' && isPidAlive(cur.pid)) {
        throw new Fault(`安装锁被占用 (PID ${cur.pid})`, 409, 'INSTALL_LOCKED')
      }
      if (i === 1) throw new Fault('无法获取安装锁 install.lock', 409, 'INSTALL_LOCKED')
      await rm(lockPath, { force: true }).catch(() => {})
    }
  }
  try {
    return await work()
  } finally {
    await rm(lockPath, { force: true }).catch(() => {})
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err: any) {
      const code = err?.code
      if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await delay(50 * (attempt + 1))
        continue
      }
      throw err
    }
  }
}

async function readBoundedResponse(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLen = Number(res.headers.get('content-length') ?? '')
  ensure(!Number.isFinite(contentLen) || contentLen <= maxBytes, '更新包体积超出 16 MB 限制', 413, 'BUNDLE_TOO_LARGE')

  if (!res.body) {
    const raw = Buffer.from(await res.arrayBuffer())
    ensure(raw.byteLength <= maxBytes, '更新包体积超出 16 MB 限制', 413, 'BUNDLE_TOO_LARGE')
    return raw
  }

  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Fault('更新包体积超出 16 MB 限制', 413, 'BUNDLE_TOO_LARGE')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function parseAndValidateBundle(
  gzipBytes: Buffer,
  expectedBuildId: string,
  expectedBundleSha256: string,
  localDepsHash: string,
): Array<{ path: string; content: Buffer }> {
  const actualBundleSha = sha256Hex(gzipBytes)
  ensure(
    timingSafeHexEqual(expectedBundleSha256, actualBundleSha),
    '更新包 SHA-256 校验失败，已中止更新',
    400,
    'BUNDLE_SHA256_MISMATCH',
  )

  let jsonBytes: Buffer
  try {
    jsonBytes = gunzipSync(gzipBytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES })
  } catch (err: any) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Fault('更新包解压体积超出 32 MB 安全限制', 413, 'BUNDLE_TOO_LARGE')
    }
    throw new Fault('更新包解压失败', 400, 'BUNDLE_INVALID')
  }

  let parsed: NodeBundlePayload
  try {
    parsed = JSON.parse(jsonBytes.toString('utf8')) as NodeBundlePayload
  } catch {
    throw new Fault('更新包 JSON 格式无效', 400, 'BUNDLE_INVALID')
  }

  ensure(
    parsed &&
      parsed.v === 1 &&
      typeof parsed.buildId === 'string' &&
      typeof parsed.packageDepsHash === 'string' &&
      Array.isArray(parsed.files) &&
      parsed.files.length > 0,
    '更新包结构无效',
    400,
    'BUNDLE_INVALID',
  )
  ensure(
    parsed.buildId.toLowerCase() === expectedBuildId.toLowerCase(),
    '更新包构建标识与预期不一致',
    400,
    'BUNDLE_BUILD_ID_MISMATCH',
  )
  ensure(
    timingSafeHexEqual(localDepsHash, parsed.packageDepsHash),
    '目标版本依赖清单已变化，请在目标机器手动更新并执行 npm install',
    409,
    'DEPS_CHANGED_MANUAL_UPDATE',
  )

  const seenPaths = new Set<string>()
  const decodedFiles: Array<{ path: string; content: Buffer }> = []
  let hasPkg = false
  let hasMain = false
  let hasSrc = false

  for (const item of parsed.files) {
    ensure(
      item &&
        typeof item.path === 'string' &&
        typeof item.sha256 === 'string' &&
        typeof item.contentBase64 === 'string',
      '更新包文件项格式无效',
      400,
      'BUNDLE_INVALID',
    )
    ensure(isAllowedRuntimePath(item.path), `更新包包含禁止写入的路径: ${item.path}`, 400, 'BUNDLE_PATH_FORBIDDEN')
    ensure(!seenPaths.has(item.path), `更新包存在重复文件路径: ${item.path}`, 400, 'BUNDLE_INVALID')
    seenPaths.add(item.path)

    const content = Buffer.from(item.contentBase64, 'base64')
    ensure(
      timingSafeHexEqual(item.sha256, sha256Hex(content)),
      `更新包文件校验失败: ${item.path}`,
      400,
      'BUNDLE_FILE_SHA256_MISMATCH',
    )

    if (item.path === 'package.json') {
      hasPkg = true
      let bundlePkg: unknown = null
      try {
        bundlePkg = JSON.parse(content.toString('utf8'))
      } catch {
        throw new Fault('更新包内 package.json 格式无效', 400, 'BUNDLE_INVALID')
      }
      ensure(
        timingSafeHexEqual(localDepsHash, computePackageDepsHash(bundlePkg)),
        '目标版本依赖清单已变化，请在目标机器手动更新并执行 npm install',
        409,
        'DEPS_CHANGED_MANUAL_UPDATE',
      )
    } else if (item.path === 'main.ts') {
      hasMain = true
    } else if (item.path.startsWith('src/')) {
      hasSrc = true
    }

    decodedFiles.push({ path: item.path, content })
  }

  ensure(hasPkg && hasMain && hasSrc, '更新包缺少核心运行时文件 (package.json / main.ts / src)', 400, 'BUNDLE_INCOMPLETE')
  return decodedFiles
}

export async function applyNodeSelfUpdate(opts: ApplySelfUpdateOptions): Promise<ApplySelfUpdateResult> {
  const root = resolve(opts.appRoot)
  const expectedBuildId = opts.expectedBuildId.trim().toLowerCase()
  const expectedBundleSha256 = opts.expectedBundleSha256.trim().toLowerCase()

  ensure(BUILD_ID_RE.test(expectedBuildId), '目标构建标识格式无效', 400, 'INVALID_BUILD_ID')
  ensure(SHA256_RE.test(expectedBundleSha256), '更新包 SHA-256 格式无效', 400, 'INVALID_BUNDLE_SHA256')
  ensure(
    canSelfUpdateRoot(root),
    '当前节点运行目录不支持在线自更新（例如开发仓库模式或只读目录）',
    409,
    'SELF_UPDATE_DISABLED_IN_DEV',
  )

  const localCode = computeCodeBuildId(root)
  const baseUrl = validateLinkBaseUrl(opts.hostUrl)
  const bundleUrl = new URL('/api/node/bundle', baseUrl)
  const fetchImpl = opts.fetchImpl ?? fetch

  const res = await fetchImpl(bundleUrl, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${opts.nodeSecret}`,
      'x-tycho-node': opts.nodeId,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  ensure(res.ok, `下载节点更新包失败 (HTTP ${res.status})`, res.status === 401 ? 401 : 502, 'BUNDLE_FETCH_FAILED')

  const gzipBytes = await readBoundedResponse(res, MAX_GZIP_BYTES)
  const decodedFiles = parseAndValidateBundle(gzipBytes, expectedBuildId, expectedBundleSha256, localCode.packageDepsHash)

  return withInstallLock(root, `self-update:${expectedBuildId}`, async () => {
    const token = uid()
    const stageDir = join(root, `.self-update-stage-${token}`)
    const backupDir = join(root, `.self-update-backup-${token}`)
    await mkdir(stageDir, { recursive: true, mode: 0o700 })

    try {
      for (const file of decodedFiles) {
        const targetPath = resolve(stageDir, ...file.path.split('/'))
        ensure(targetPath !== stageDir && inside(stageDir, targetPath), `暂存文件路径越界: ${file.path}`, 400, 'BUNDLE_PATH_FORBIDDEN')
        await mkdir(dirname(targetPath), { recursive: true, mode: 0o755 })
        await writeFile(targetPath, file.content, { flag: 'wx', mode: 0o644 })
      }

      const stagedCode = computeCodeBuildId(stageDir)
      ensure(
        stagedCode.buildId === expectedBuildId,
        '暂存目录构建哈希校验不匹配，已中止替换',
        500,
        'STAGE_BUILD_ID_MISMATCH',
      )

      opts.assertIdle?.()

      await mkdir(backupDir, { recursive: true, mode: 0o700 })
      const backedUp = new Set<SwapItem>()
      const swapped = new Set<SwapItem>()

      try {
        for (const item of SWAP_ITEMS) {
          const livePath = join(root, item)
          const st = await lstat(livePath).catch(() => null)
          if (st) {
            ensure(!st.isSymbolicLink(), `拒绝替换符号链接路径: ${item}`, 409, 'SELF_UPDATE_SYMLINK_BLOCKED')
            await renameWithRetry(livePath, join(backupDir, item))
            backedUp.add(item)
          }
        }
        for (const item of SWAP_ITEMS) {
          await renameWithRetry(join(stageDir, item), join(root, item))
          swapped.add(item)
        }
      } catch (swapErr) {
        let allRestored = true
        for (const item of swapped) {
          await rm(join(root, item), { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
        }
        for (const item of backedUp) {
          try {
            await renameWithRetry(join(backupDir, item), join(root, item))
          } catch {
            allRestored = false
          }
        }
        if (allRestored) {
          await rm(backupDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
        }
        throw swapErr
      }

      await rm(backupDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      return {
        ok: true,
        appliedBuildId: expectedBuildId,
        restarting: true,
        fileCount: decodedFiles.length,
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    }
  })
}
