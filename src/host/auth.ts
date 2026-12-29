import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Store } from '../store/store.ts'

const execFileAsync = promisify(execFile)

export const TEMP_SESSION_TTL_MS = 12 * 3_600_000
export const PERSISTENT_SESSION_TTL_MS = 30 * 86_400_000
export const DEFAULT_LOGIN_TOKEN_TTL_MS = 5 * 60_000
export const ADMISSION_TTL_MS = 5 * 60_000

export type AuthOptions = {
  dataDir?: string
  publicUrl?: string
  trustProxy?: boolean
  maxFailedAttempts?: number
  rateWindowMs?: number
}

export type AdmissionKind = 'browser' | 'node'
export type AdmissionState = 'pending' | 'approved' | 'denied' | 'claimed'

export type AdmissionRecord = {
  id: string
  code: string
  kind: AdmissionKind
  device: string
  ip: string
  nodeId?: string
  nodeName?: string
  remember?: boolean
  state: AdmissionState
  createdAt: number
  expiresAt: number
  decidedAt?: number
  issuedNodeId?: string
}

type LoginTokenRecord = {
  expiresAt: number
  remember: boolean
  label?: string
  createdAt: number
}

type PassphraseFile = {
  algo: 'scrypt'
  N: number
  r: number
  p: number
  salt: string
  hash: string
  updatedAt: number
}

type PairedNodeAuthRecord = {
  nodeId: string
  secretHash: string
  pairedAt: number
}

type SessionMeta = {
  createdAt: number
  remember: boolean
  ip: string
  device: string
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function timingSafeSecretEqual(candidate: string, expected: string): boolean {
  const left = createHash('sha256').update(candidate).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

function deriveScrypt(passphrase: string, salt: Buffer, N = 16384, r = 8, p = 1, keylen = 64): Promise<Buffer> {
  return new Promise((resolveBuf, reject) => {
    scrypt(passphrase, salt, keylen, { N, r, p }, (err, derived) => {
      if (err) reject(err)
      else resolveBuf(derived)
    })
  })
}

async function restrictWindowsAcl(filePath: string): Promise<void> {
  if (process.platform !== 'win32') return
  const user = userInfo().username
  if (!user) return
  try {
    await execFileAsync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`], {
      windowsHide: true,
      timeout: 5_000,
    })
  } catch {
    // Best-effort hardening in constrained environments.
  }
}

export class AuthManager {
  private readonly consoleSecret: string
  private readonly authorizedNodes = new Map<string, string>()
  private readonly staticNodeIds = new Set<string>()
  private readonly dataDir?: string
  private readonly publicOrigin?: string
  private readonly trustProxy: boolean
  private readonly maxFailedAttempts: number
  private readonly rateWindowMs: number
  private readonly failures = new Map<string, number[]>()
  private readonly pendingNodeSecrets = new Map<string, { secret: string; expiresAt: number }>()

  constructor(secret: string, nodes: Record<string, string>, opts: AuthOptions = {}) {
    ensure(secret.length >= 16, '需要至少 16 位的控制台密钥', 400, 'WEAK_CONSOLE_SECRET')
    this.consoleSecret = secret
    this.dataDir = opts.dataDir
    this.trustProxy = Boolean(opts.trustProxy)
    this.maxFailedAttempts = opts.maxFailedAttempts ?? 10
    this.rateWindowMs = opts.rateWindowMs ?? 5 * 60_000
    if (opts.publicUrl) {
      const parsed = new URL(opts.publicUrl)
      ensure(parsed.protocol === 'https:' || parsed.protocol === 'http:', '公开地址必须是 HTTP(S) URL')
      this.publicOrigin = parsed.origin
    }
    for (const [nodeId, nodeSecret] of Object.entries(nodes)) {
      const digest = sha256Hex(nodeSecret)
      ensure(
        nodeSecret.length >= 16 && nodeSecret !== secret && !this.authorizedNodes.has(digest),
        '机器需要独立的连接密钥',
        400,
        'INVALID_NODE_SECRET',
      )
      this.authorizedNodes.set(digest, nodeId)
      this.staticNodeIds.add(nodeId)
    }
  }

  private passphraseFilePath(): string {
    ensure(this.dataDir, '需要持久化数据目录以保存口令')
    return resolve(join(this.dataDir, 'secrets', 'passphrase'))
  }

  clientIp(req: IncomingMessage): string {
    if (this.trustProxy) {
      const xff = req.headers['x-forwarded-for']
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
      if (first) return first.slice(0, 128)
    }
    return req.socket?.remoteAddress || 'local'
  }

  isSecureRequest(req?: IncomingMessage): boolean {
    if (!req) return false
    if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true
    if (this.trustProxy) {
      const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase()
      if (proto === 'https') return true
    }
    return false
  }

  checkRateLimit(key: string, now = Date.now()): void {
    const cutoff = now - this.rateWindowMs
    const recent = (this.failures.get(key) ?? []).filter((ts) => ts > cutoff)
    if (recent.length) this.failures.set(key, recent)
    else this.failures.delete(key)
    ensure(recent.length < this.maxFailedAttempts, '失败次数过多，请稍后再试', 429, 'RATE_LIMITED')
  }

  recordFailure(key: string, now = Date.now()): void {
    const cutoff = now - this.rateWindowMs
    const recent = (this.failures.get(key) ?? []).filter((ts) => ts > cutoff)
    recent.push(now)
    this.failures.set(key, recent)
  }

  clearFailures(key: string): void {
    this.failures.delete(key)
  }

  identifyNode(req: IncomingMessage, store?: Store): string | undefined {
    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ')) return undefined
    const digest = sha256Hex(auth.slice(7))
    const staticNode = this.authorizedNodes.get(digest)
    if (staticNode) return staticNode
    if (!store) return undefined
    const rows = store
      .stmt("SELECT value_json FROM meta_kv WHERE namespace = 'paired-node-auth'")
      .all() as Array<{ value_json: string }>
    for (const row of rows) {
      const rec = JSON.parse(row.value_json) as PairedNodeAuthRecord
      if (rec.secretHash === digest) {
        this.authorizedNodes.set(digest, rec.nodeId)
        return rec.nodeId
      }
    }
    return undefined
  }

  registerPairedNode(store: Store, nodeId: string, nodeSecret: string): void {
    const hash = sha256Hex(nodeSecret)
    this.authorizedNodes.set(hash, nodeId)
    store.putMeta<PairedNodeAuthRecord>('paired-node-auth', nodeId, {
      nodeId,
      secretHash: hash,
      pairedAt: Date.now(),
    })
  }

  isStaticNode(nodeId: string): boolean {
    return this.staticNodeIds.has(nodeId)
  }

  revokePairedNode(nodeId: string, store?: Store): { revoked: boolean; staticConfigWarning: boolean } {
    let revoked = false
    for (const [digest, mappedId] of [...this.authorizedNodes.entries()]) {
      if (mappedId === nodeId) {
        this.authorizedNodes.delete(digest)
        revoked = true
      }
    }
    if (store) {
      store.removeMeta('paired-node-auth', nodeId)
      const rows = store
        .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'admission'")
        .all() as Array<{ key: string; value_json: string }>
      for (const row of rows) {
        try {
          const rec = JSON.parse(row.value_json) as AdmissionRecord
          if (rec.issuedNodeId === nodeId) {
            this.pendingNodeSecrets.delete(row.key)
            store.removeMeta('admission', row.key)
          }
        } catch {
          // ignore malformed admission
        }
      }
    }
    return { revoked, staticConfigWarning: this.staticNodeIds.has(nodeId) }
  }

  verifyConsoleSecret(candidate: unknown): void {
    ensure(
      typeof candidate === 'string' && timingSafeSecretEqual(candidate, this.consoleSecret),
      '连接密钥不正确',
      401,
      'INVALID_CREDENTIALS',
    )
  }

  // --- Optional scrypt Passphrase (stored ONLY in 0o600 file, never in SQLite) ---

  hasPassphrase(): boolean {
    return Boolean(this.dataDir && existsSync(this.passphraseFilePath()))
  }

  getPassphraseStatus(): { configured: boolean; updatedAt?: number } {
    if (!this.hasPassphrase()) return { configured: false }
    try {
      const parsed = JSON.parse(readFileSync(this.passphraseFilePath(), 'utf8')) as PassphraseFile
      return { configured: Boolean(parsed.hash && parsed.salt), updatedAt: parsed.updatedAt }
    } catch {
      return { configured: false }
    }
  }

  async setPassphrase(passphrase: string): Promise<{ configured: true; updatedAt: number }> {
    const cleaned = required(passphrase, '口令', 256)
    ensure(cleaned.length >= 8, '口令长度需至少 8 位', 400, 'WEAK_PASSPHRASE')
    const file = this.passphraseFilePath()
    const salt = randomBytes(16)
    const derived = await deriveScrypt(cleaned, salt)
    const updatedAt = Date.now()
    const payload: PassphraseFile = {
      algo: 'scrypt',
      N: 16384,
      r: 8,
      p: 1,
      salt: salt.toString('hex'),
      hash: derived.toString('hex'),
      updatedAt,
    }
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.tmp-${uid()}`
    try {
      await writeFile(temp, JSON.stringify(payload) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await chmod(temp, 0o600).catch(() => {})
      await rename(temp, file)
      await chmod(file, 0o600).catch(() => {})
      await restrictWindowsAcl(file)
      return { configured: true, updatedAt }
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  async clearPassphrase(): Promise<{ configured: false; cleared: boolean }> {
    if (!this.dataDir) return { configured: false, cleared: false }
    const file = this.passphraseFilePath()
    const existed = existsSync(file)
    await rm(file, { force: true })
    return { configured: false, cleared: existed }
  }

  async verifyPassphrase(candidate: unknown): Promise<boolean> {
    if (typeof candidate !== 'string' || !candidate || !this.hasPassphrase()) return false
    try {
      const raw = JSON.parse(readFileSync(this.passphraseFilePath(), 'utf8')) as PassphraseFile
      if (raw.algo !== 'scrypt' || !raw.salt || !raw.hash) return false
      const expected = Buffer.from(raw.hash, 'hex')
      if (expected.length !== 32 && expected.length !== 64) return false
      const derived = await deriveScrypt(candidate, Buffer.from(raw.salt, 'hex'), raw.N || 16384, raw.r || 8, raw.p || 1, expected.length)
      return derived.length === expected.length && timingSafeEqual(derived, expected)
    } catch {
      return false
    }
  }

  // --- One-time Login Tokens ---

  createLoginToken(
    store: Store,
    opts: { ttlMs?: number; remember?: boolean; label?: string } = {},
  ): { token: string; expiresAt: number } {
    const ttlMs = Math.max(10_000, Math.min(30 * 60_000, opts.ttlMs ?? DEFAULT_LOGIN_TOKEN_TTL_MS))
    const token = randomBytes(32).toString('hex')
    const now = Date.now()
    const expiresAt = now + ttlMs
    store.putMeta<LoginTokenRecord>('login-token', sha256Hex(token), {
      expiresAt,
      remember: Boolean(opts.remember),
      label: opts.label?.slice(0, 120),
      createdAt: now,
    })
    return { token, expiresAt }
  }

  redeemLoginToken(store: Store, token: unknown): { remember: boolean; label?: string } {
    ensure(typeof token === 'string' && token.length >= 16, '一次性登录链接无效或已过期', 401, 'INVALID_LOGIN_TOKEN')
    const hash = sha256Hex(token)
    return store.write(() => {
      const rec = store.getMeta<LoginTokenRecord>('login-token', hash)
      if (rec) store.removeMeta('login-token', hash)
      ensure(rec && rec.expiresAt > Date.now(), '一次性登录链接无效或已过期', 401, 'INVALID_LOGIN_TOKEN')
      return { remember: rec.remember, label: rec.label }
    })
  }

  // --- 6-Digit New-Device & Node Admission ---

  private pruneExpiredAdmissions(store: Store, now = Date.now()): AdmissionRecord[] {
    const rows = store
      .stmt("SELECT key, value_json FROM meta_kv WHERE namespace = 'admission' ORDER BY rowid DESC")
      .all() as Array<{ key: string; value_json: string }>
    const active: AdmissionRecord[] = []
    for (const row of rows) {
      const item = JSON.parse(row.value_json) as AdmissionRecord
      if (item.expiresAt <= now) {
        store.removeMeta('admission', row.key)
        this.pendingNodeSecrets.delete(row.key)
      } else {
        active.push(item)
      }
    }
    for (const [id, entry] of this.pendingNodeSecrets) {
      if (entry.expiresAt <= now) this.pendingNodeSecrets.delete(id)
    }
    return active
  }

  createAdmission(
    store: Store,
    input: { kind?: AdmissionKind; device?: string; ip: string; nodeId?: string; nodeName?: string; remember?: boolean },
  ): AdmissionRecord {
    const kind: AdmissionKind = input.kind === 'node' ? 'node' : 'browser'
    const now = Date.now()
    return store.write(() => {
      this.pruneExpiredAdmissions(store, now)
      const record: AdmissionRecord = {
        id: uid(),
        code: String(randomInt(0, 1_000_000)).padStart(6, '0'),
        kind,
        device: (input.device ?? '').slice(0, 200) || (kind === 'node' ? '新节点' : '新设备'),
        ip: input.ip.slice(0, 128),
        ...(input.nodeId ? { nodeId: input.nodeId.slice(0, 64) } : {}),
        ...(input.nodeName ? { nodeName: input.nodeName.slice(0, 120) } : {}),
        remember: Boolean(input.remember),
        state: 'pending',
        createdAt: now,
        expiresAt: now + ADMISSION_TTL_MS,
      }
      store.putMeta('admission', record.id, record)
      return record
    })
  }

  listAdmissions(store: Store): AdmissionRecord[] {
    return this.pruneExpiredAdmissions(store)
  }

  decideAdmission(
    store: Store,
    input: { id?: string; code?: string; decision: 'approve' | 'deny'; remember?: boolean; nodeId?: string },
  ): AdmissionRecord {
    ensure(input.decision === 'approve' || input.decision === 'deny', '请选择批准或拒绝')
    const now = Date.now()
    return store.write(() => {
      const items = this.pruneExpiredAdmissions(store, now)
      const target = input.id
        ? items.find((item) => item.id === input.id)
        : input.code
          ? items.find((item) => item.state === 'pending' && timingSafeSecretEqual(item.code, String(input.code).trim()))
          : undefined
      ensure(target, '设备准入请求不存在或已过期', 404, 'ADMISSION_NOT_FOUND')
      ensure(target.state === 'pending', '该设备准入请求已处理', 409, 'ADMISSION_ALREADY_DECIDED')

      target.state = input.decision === 'approve' ? 'approved' : 'denied'
      target.decidedAt = now
      if (input.remember !== undefined) target.remember = Boolean(input.remember)

      if (target.state === 'approved' && target.kind === 'node') {
        const assignedId = (input.nodeId || target.nodeId || `node-${uid().slice(0, 8)}`).trim()
        ensure(/^[a-zA-Z0-9._-]{1,64}$/.test(assignedId), '节点编号无效')
        const nodeSecret = randomBytes(32).toString('hex')
        this.registerPairedNode(store, assignedId, nodeSecret)
        target.issuedNodeId = assignedId
        this.pendingNodeSecrets.set(target.id, { secret: nodeSecret, expiresAt: target.expiresAt })
      }
      store.putMeta('admission', target.id, target)
      return target
    })
  }

  claimAdmission(
    store: Store,
    input: { id: string; code: string; req?: IncomingMessage },
  ):
    | { state: 'pending' }
    | { ok: true; state: 'claimed'; kind: 'browser'; cookie: string; expiresAt: number; remember: boolean }
    | { ok: true; state: 'claimed'; kind: 'node'; nodeId: string; secret: string } {
    const id = required(input.id, '准入编号')
    const code = required(input.code, '6位设备码')
    const now = Date.now()

    return store.write(() => {
      const item = store.getMeta<AdmissionRecord>('admission', id)
      ensure(item, '设备准入请求不存在或已过期', 410, 'ADMISSION_EXPIRED')
      if (item.expiresAt <= now) {
        store.removeMeta('admission', id)
        this.pendingNodeSecrets.delete(id)
        throw new Fault('设备准入请求已过期', 410, 'ADMISSION_EXPIRED')
      }
      ensure(timingSafeSecretEqual(code.trim(), item.code), '6位设备码不匹配', 403, 'INVALID_ADMISSION_CODE')
      if (item.state === 'pending') return { state: 'pending' as const }
      if (item.state === 'denied') throw new Fault('主人已拒绝此次设备准入', 403, 'ADMISSION_DENIED')
      ensure(item.state === 'approved', '该准入请求已被领取', 409, 'ADMISSION_ALREADY_CLAIMED')

      item.state = 'claimed'
      store.putMeta('admission', item.id, item)

      if (item.kind === 'node') {
        const pending = this.pendingNodeSecrets.get(item.id)
        this.pendingNodeSecrets.delete(item.id)
        ensure(pending && item.issuedNodeId, '节点配对凭据已失效', 410, 'ADMISSION_EXPIRED')
        return {
          ok: true as const,
          state: 'claimed' as const,
          kind: 'node' as const,
          nodeId: item.issuedNodeId,
          secret: pending.secret,
        }
      }

      const session = this.createSession(store, input.req?.headers['user-agent'] ?? item.device, {
        remember: Boolean(item.remember),
        req: input.req,
        ip: item.ip,
      })
      return {
        ok: true as const,
        state: 'claimed' as const,
        kind: 'browser' as const,
        cookie: session.cookie,
        expiresAt: session.expiresAt,
        remember: session.remember,
      }
    })
  }

  // --- Sessions & Cookies ---

  parseSessionHash(req: IncomingMessage): string {
    const token = req.headers.cookie?.match(/(?:^|;\s*)tycho=([a-f0-9]+)/)?.[1] ?? ''
    return sha256Hex(token)
  }

  isSignedIn(store: Store, sessionHash: string): boolean {
    const session = store.getSession(sessionHash)
    return Boolean(session && session.expires > Date.now())
  }

  createSession(
    store: Store,
    userAgent: string | undefined,
    opts: { remember?: boolean; req?: IncomingMessage; ip?: string } = {},
  ): { token: string; cookie: string; expiresAt: number; remember: boolean } {
    const remember = Boolean(opts.remember)
    const ttlMs = remember ? PERSISTENT_SESSION_TTL_MS : TEMP_SESSION_TTL_MS
    const maxAgeSec = Math.floor(ttlMs / 1000)
    const token = randomBytes(32).toString('hex')
    const hash = sha256Hex(token)
    const now = Date.now()
    const expiresAt = now + ttlMs
    const device = userAgent?.slice(0, 240) ?? ''
    store.putSession(hash, expiresAt, device)
    store.putMeta<SessionMeta>('session-meta', hash, {
      createdAt: now,
      remember,
      ip: opts.ip ?? (opts.req ? this.clientIp(opts.req) : 'local'),
      device,
    })
    const secure = this.isSecureRequest(opts.req) ? '; Secure' : ''
    return {
      token,
      expiresAt,
      remember,
      cookie: `tycho=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`,
    }
  }

  destroySession(store: Store, sessionHash: string, req?: IncomingMessage): string {
    store.removeSession(sessionHash)
    store.removeMeta('session-meta', sessionHash)
    const secure = this.isSecureRequest(req) ? '; Secure' : ''
    return `tycho=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`
  }

  listSessions(store: Store, currentHash?: string) {
    return store.listActiveSessions(Date.now()).map((session) => {
      const meta = store.getMeta<SessionMeta>('session-meta', session.id)
      return {
        ...session,
        current: session.id === currentHash,
        remember: meta?.remember ?? false,
        ip: meta?.ip,
        createdAt: meta?.createdAt,
      }
    })
  }

  verifyOrigin(req: IncomingMessage): void {
    const originHeader = req.headers.origin
    if (!originHeader) return
    let parsed: URL
    try {
      parsed = new URL(originHeader)
    } catch {
      throw new Fault('请求来源不匹配', 403, 'ORIGIN_MISMATCH')
    }
    if (parsed.host === req.headers.host) return
    if (this.publicOrigin && parsed.origin === this.publicOrigin) return
    if (this.trustProxy) {
      const fwdHost = String(req.headers['x-forwarded-host'] ?? '').split(',')[0]?.trim()
      if (fwdHost && parsed.host === fwdHost) return
    }
    throw new Fault('请求来源不匹配', 403, 'ORIGIN_MISMATCH')
  }
}
