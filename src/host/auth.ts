import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Fault, ensure } from '../contracts/errors.ts'
import type { Store } from '../store/store.ts'

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function timingSafeSecretEqual(candidate: string, expected: string): boolean {
  const left = createHash('sha256').update(candidate).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

export class AuthManager {
  private readonly consoleSecret: string
  private readonly authorizedNodes = new Map<string, string>()

  constructor(secret: string, nodes: Record<string, string>) {
    ensure(secret.length >= 16, '需要至少 16 位的控制台密钥', 400, 'WEAK_CONSOLE_SECRET')
    this.consoleSecret = secret
    for (const [nodeId, nodeSecret] of Object.entries(nodes)) {
      const digest = sha256Hex(nodeSecret)
      ensure(
        nodeSecret.length >= 16 && nodeSecret !== secret && !this.authorizedNodes.has(digest),
        '机器需要独立的连接密钥',
        400,
        'INVALID_NODE_SECRET',
      )
      this.authorizedNodes.set(digest, nodeId)
    }
  }

  identifyNode(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ')) return undefined
    return this.authorizedNodes.get(sha256Hex(auth.slice(7)))
  }

  verifyConsoleSecret(candidate: unknown): void {
    ensure(
      typeof candidate === 'string' && timingSafeSecretEqual(candidate, this.consoleSecret),
      '连接密钥不正确',
      401,
      'INVALID_CREDENTIALS',
    )
  }

  parseSessionHash(req: IncomingMessage): string {
    const token = req.headers.cookie?.match(/(?:^|;\s*)tycho=([a-f0-9]+)/)?.[1] ?? ''
    return sha256Hex(token)
  }

  isSignedIn(store: Store, sessionHash: string): boolean {
    const session = store.getSession(sessionHash)
    return Boolean(session && session.expires > Date.now())
  }

  createSession(store: Store, userAgent: string | undefined): { token: string; cookie: string } {
    const token = randomBytes(32).toString('hex')
    store.putSession(sha256Hex(token), Date.now() + 86_400_000, userAgent?.slice(0, 240) ?? '')
    return {
      token,
      cookie: `tycho=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`,
    }
  }

  destroySession(store: Store, sessionHash: string): string {
    store.removeSession(sessionHash)
    return 'tycho=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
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
    ensure(parsed.host === req.headers.host, '请求来源不匹配', 403, 'ORIGIN_MISMATCH')
  }
}
