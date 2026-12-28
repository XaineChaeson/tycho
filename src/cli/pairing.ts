import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import { TYCHO_VERSION } from '../contracts/protocol.ts'

export type LockRole = 'host' | 'node'
export type PidLock = {
  pid: number; role: LockRole; startedAt: number; version: string
  port?: number; url?: string; configPath?: string; nodeId?: string
}
export type LockState = PidLock & { alive: boolean; path: string }
export type AcquireLockInfo = Partial<Pick<PidLock, 'port' | 'url' | 'version' | 'configPath' | 'nodeId'>>
export type StopDaemonOptions = { drain?: boolean; timeoutMs?: number; secret?: string; cookie?: string; fetchImpl?: typeof fetch }
export type StopDaemonResult = { stopped: boolean; reason: 'stopped' | 'not_running' | 'stale_lock' | 'timeout'; pid?: number; drained?: boolean; staleCleaned?: boolean }
export type PairNodeOptions = {
  dir: string; name?: string; nodeId?: string; folders?: string[]; drivers?: unknown[]
  timeoutMs?: number; pollIntervalMs?: number; fetchImpl?: typeof fetch; signal?: AbortSignal
  onCode?: (info: { code: string; admissionId: string; expiresAt?: number }) => void
}
export type PairNodeResult = { configPath: string; nodeId: string; name: string; url: string; admissionId: string; code: string }

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
export const lockFilePath = (dir: string, role: LockRole) => join(resolve(dir), `${role}.pid.json`)

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException)?.code === 'EPERM' }
}

function parseLock(raw: string, fallbackRole: LockRole): PidLock | null {
  try {
    const p = JSON.parse(raw) as Partial<PidLock>
    if (!p || typeof p !== 'object' || typeof p.pid !== 'number' || !Number.isInteger(p.pid)) return null
    return {
      pid: p.pid, role: p.role === 'host' || p.role === 'node' ? p.role : fallbackRole,
      startedAt: typeof p.startedAt === 'number' ? p.startedAt : 0,
      version: typeof p.version === 'string' ? p.version : TYCHO_VERSION,
      ...(typeof p.port === 'number' ? { port: p.port } : {}),
      ...(typeof p.url === 'string' ? { url: p.url } : {}),
      ...(typeof p.configPath === 'string' ? { configPath: p.configPath } : {}),
      ...(typeof p.nodeId === 'string' ? { nodeId: p.nodeId } : {}),
    }
  } catch { return null }
}

async function atomicWriteSecure(filePath: string, content: string, expected?: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.tmp-${uid()}`
  try {
    await writeFile(temp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(temp, 0o600).catch(() => {})
    if (expected !== undefined) {
      ensure((await lstat(filePath)).isFile() && await readFile(filePath, 'utf8') === expected, '节点配置已变更，请重启节点后重试')
    }
    await rename(temp, filePath)
    await chmod(filePath, 0o600).catch(() => {})
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

// Persist only the command. Runtime drivers also contain discovery results and resolved environment values.
export function driverCommandWriter(filePath: string, source: string) {
  return async (id: string, previous: string, command: string) => {
    const config = JSON.parse(source)
    const matches = config.drivers.filter((d: { id: string }) => d.id === id)
    ensure(matches.length === 1 && matches[0].command === previous, '工具配置已变更或编号重复')
    matches[0].command = command
    const next = JSON.stringify(config, null, 2) + '\n'
    await atomicWriteSecure(filePath, next, source)
    source = next
  }
}

export async function readLock(dir: string, role: LockRole): Promise<LockState | null> {
  const path = lockFilePath(dir, role)
  let raw: string
  try { raw = await readFile(path, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
  const parsed = parseLock(raw, role)
  return parsed ? { ...parsed, alive: isProcessAlive(parsed.pid), path } : null
}

export async function acquireLock(dir: string, role: LockRole, info: AcquireLockInfo = {}): Promise<LockState> {
  const root = resolve(dir), path = lockFilePath(root, role)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const record: PidLock = {
    pid: process.pid, role, startedAt: Date.now(), version: info.version ?? TYCHO_VERSION,
    ...(info.port !== undefined ? { port: info.port } : {}), ...(info.url ? { url: info.url } : {}),
    ...(info.configPath ? { configPath: info.configPath } : {}), ...(info.nodeId ? { nodeId: info.nodeId } : {}),
  }
  const serialized = `${JSON.stringify(record, null, 2)}\n`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(path, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return { ...record, alive: true, path }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      const existing = parseLock(await readFile(path, 'utf8').catch(() => ''), role)
      if (existing && existing.pid === process.pid) {
        await atomicWriteSecure(path, serialized)
        return { ...record, alive: true, path }
      }
      ensure(!existing || !isProcessAlive(existing.pid), `已有运行中的 ${role} 进程 (PID ${existing?.pid})`, 409, 'LOCK_HELD')
      await rm(path, { force: true })
    }
  }
  throw new Fault(`无法获取 ${role} 锁文件`, 409, 'LOCK_HELD')
}

export async function updateLock(dir: string, role: LockRole, patch: Partial<Omit<PidLock, 'pid' | 'role'>>): Promise<LockState | null> {
  const current = await readLock(dir, role)
  if (!current || current.pid !== process.pid) return null
  const { alive: _alive, path, ...base } = current
  const next: PidLock = { ...base, ...patch, pid: process.pid, role }
  await atomicWriteSecure(path, `${JSON.stringify(next, null, 2)}\n`)
  return { ...next, alive: true, path }
}

export async function releaseLock(dir: string, role: LockRole, pid = process.pid): Promise<boolean> {
  const path = lockFilePath(dir, role)
  let raw: string
  try { raw = await readFile(path, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false
    throw err
  }
  const parsed = parseLock(raw, role)
  if (parsed && parsed.pid !== pid && isProcessAlive(parsed.pid)) return false
  await rm(path, { force: true })
  return true
}

async function tryGracefulDrain(dir: string, lock: LockState, opts: StopDaemonOptions, timeoutMs: number): Promise<boolean> {
  const baseUrl = (lock.url ?? (lock.port ? `http://127.0.0.1:${lock.port}` : '')).replace(/\/+$/, '')
  if (!baseUrl) return false
  const fetchImpl = opts.fetchImpl ?? fetch
  try {
    let cookie = opts.cookie
    if (!cookie) {
      let secret = opts.secret
      for (const file of [lock.configPath, join(resolve(dir), 'host.json')].filter((p): p is string => Boolean(p))) {
        if (secret || !existsSync(file)) continue
        const parsed = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as { secret?: unknown }
        if (typeof parsed.secret === 'string' && parsed.secret) secret = parsed.secret
      }
      if (!secret) return false
      const res = await fetchImpl(`${baseUrl}/api/login`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1' },
        body: JSON.stringify({ secret }), signal: AbortSignal.timeout(3_000),
      })
      if (!res.ok) return false
      cookie = res.headers.get('set-cookie')?.split(';')[0]
    }
    if (!cookie) return false
    const drainRes = await fetchImpl(`${baseUrl}/api/maintenance`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1', cookie },
      body: JSON.stringify({ action: 'drain', graceful: true }), signal: AbortSignal.timeout(3_000),
    })
    if (!drainRes.ok) return false
    const init = (await drainRes.json().catch(() => ({}))) as { state?: string }
    const deadline = Date.now() + Math.min(timeoutMs, 3_000)
    while (init.state !== 'paused' && Date.now() < deadline) {
      await delay(100)
      const check = await fetchImpl(`${baseUrl}/api/maintenance`, { headers: { cookie }, signal: AbortSignal.timeout(2_000) })
      if (!check.ok || ((await check.json().catch(() => ({}))) as { state?: string }).state === 'paused') break
    }
    return true
  } catch { return false }
}

export async function stopDaemon(dir: string, role: LockRole, opts: StopDaemonOptions = {}): Promise<StopDaemonResult> {
  const lock = await readLock(dir, role)
  if (!lock) return { stopped: false, reason: 'not_running' }
  if (!lock.alive) {
    await releaseLock(dir, role, lock.pid)
    return { stopped: false, staleCleaned: true, pid: lock.pid, reason: 'stale_lock' }
  }
  const timeoutMs = opts.timeoutMs ?? 5_000
  const drained = role === 'host' && opts.drain !== false ? await tryGracefulDrain(dir, lock, opts, timeoutMs) : false
  for (const [sig, waitMs] of [['SIGTERM', timeoutMs], ['SIGKILL', 1_000]] as const) {
    if (!isProcessAlive(lock.pid)) break
    try { process.kill(lock.pid, sig) } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') throw err }
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline && isProcessAlive(lock.pid)) await delay(50)
  }
  const exited = !isProcessAlive(lock.pid)
  if (exited) await releaseLock(dir, role, lock.pid)
  return { stopped: exited, pid: lock.pid, drained, reason: exited ? 'stopped' : 'timeout' }
}

export async function pairNodeWithHost(hostUrl: string, opts: PairNodeOptions): Promise<PairNodeResult> {
  let parsed: URL
  try { parsed = new URL(hostUrl.trim()) } catch { throw new Fault('主机地址格式无效', 400, 'INVALID_URL') }
  ensure(parsed.protocol === 'http:' || parsed.protocol === 'https:', '主机地址仅支持 http 或 https')
  const base = parsed.toString().replace(/\/+$/, '')
  const fetchImpl = opts.fetchImpl ?? fetch
  const name = (opts.name ?? hostname()).trim() || 'node'
  const dir = resolve(opts.dir)
  const pollMs = Math.max(20, opts.pollIntervalMs ?? 1_000)
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 300_000)

  const createRes = await fetchImpl(`${base}/api/admissions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1' }, signal: opts.signal,
    body: JSON.stringify({ kind: 'node', name, nodeName: name, device: name, ...(opts.nodeId ? { nodeId: opts.nodeId } : {}), platform: process.platform }),
  })
  const created = (await createRes.json().catch(() => ({}))) as Record<string, any>
  ensure(createRes.ok, created.error ?? `发起节点配对失败 (${createRes.status})`, createRes.status || 502)
  const admissionId = String(created.admissionId ?? created.id ?? '')
  const code = String(created.code ?? '')
  ensure(admissionId && /^\d{6}$/.test(code), '主机返回的配对验证码无效', 502)
  opts.onCode?.({ code, admissionId, expiresAt: typeof created.expiresAt === 'number' ? created.expiresAt : undefined })

  const deadline = Date.now() + timeoutMs
  let pairedNodeId = '', pairedSecret = ''
  while (Date.now() < deadline) {
    ensure(!opts.signal?.aborted, '节点配对已取消', 499, 'PAIRING_ABORTED')
    const claimRes = await fetchImpl(`${base}/api/admissions/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1' }, signal: opts.signal,
      body: JSON.stringify({ id: admissionId, admissionId, code }),
    })
    const claimed = (await claimRes.json().catch(() => ({}))) as Record<string, any>
    const status = String(claimed.status ?? claimed.state ?? '')
    if (claimRes.ok) {
      const secret = claimed.nodeSecret ?? claimed.secret ?? claimed.token ?? claimed.node?.secret
      if (typeof secret === 'string' && secret.length >= 16) {
        pairedSecret = secret
        pairedNodeId = String(claimed.nodeId ?? claimed.node?.id ?? opts.nodeId ?? `node-${uid().slice(0, 8)}`)
        break
      }
      if (status === 'denied' || status === 'rejected') throw new Fault('节点配对请求已被拒绝', 403, 'ADMISSION_DENIED')
      if (status === 'expired') throw new Fault('节点配对验证码已过期', 410, 'ADMISSION_EXPIRED')
    } else if (claimRes.status === 403 || status === 'denied' || status === 'rejected') {
      throw new Fault(claimed.error ?? '节点配对请求已被拒绝', 403, 'ADMISSION_DENIED')
    } else if (claimRes.status === 410 || claimRes.status === 404 || status === 'expired') {
      throw new Fault(claimed.error ?? '节点配对验证码已过期', 410, 'ADMISSION_EXPIRED')
    } else if (claimRes.status !== 202 && claimRes.status !== 409 && claimRes.status !== 425) {
      throw new Fault(claimed.error ?? `等待节点配对失败 (${claimRes.status})`, claimRes.status || 502)
    }
    await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())))
  }
  ensure(pairedSecret, '等待节点配对批准超时', 408, 'PAIRING_TIMEOUT')

  const configPath = join(dir, 'node.json')
  const existing = existsSync(configPath) ? (JSON.parse(await readFile(configPath, 'utf8').catch(() => '{}')) as Record<string, any>) : {}
  const folders = opts.folders?.length ? opts.folders.map((p) => resolve(p)) : Array.isArray(existing.folders) && existing.folders.length ? existing.folders : [process.cwd()]
  const nodeConfig = {
    data: typeof existing.data === 'string' && existing.data ? existing.data : join(dir, 'node'),
    id: pairedNodeId, name, url: base, secret: pairedSecret, folders,
    drivers: opts.drivers ?? (Array.isArray(existing.drivers) ? existing.drivers : []),
  }
  await atomicWriteSecure(configPath, `${JSON.stringify(nodeConfig, null, 2)}\n`)
  return { configPath, nodeId: pairedNodeId, name, url: base, admissionId, code }
}
