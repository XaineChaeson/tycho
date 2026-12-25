import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { DesktopOrigin } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { TYCHO_PROTOCOL_VERSION, TYCHO_VERSION } from '../contracts/protocol.ts'
import type { Store } from '../store/store.ts'
import type { Route } from './server.ts'

export type DesktopClientRecord = {
  installId: string
  name: string
  platform: string
  publicKey: string
  hostId: string
  executionOptIn: boolean
  machineUid?: string
  nodeId?: string
  boundAt: number
  lastSeenAt?: number
  revokedAt?: number
  revokeReason?: string
}

const MAX_SIG_SKEW_MS = 5 * 60_000
const SAFE_INSTALL_ID = /^[a-zA-Z0-9._:-]{8,128}$/

export function getHostId(store: Store): string {
  return store.getMeta<string>('desktop', 'host-id') ?? store.putMeta('desktop', 'host-id', `host_${uid()}`)
}

function parseEd25519Key(raw: string): KeyObject {
  const cleaned = required(raw, 'Ed25519 公钥', 4096).trim()
  let key: KeyObject
  try {
    if (cleaned.includes('-----BEGIN')) {
      key = createPublicKey(cleaned)
    } else {
      key = createPublicKey({ key: Buffer.from(cleaned, 'base64'), format: 'der', type: 'spki' })
    }
  } catch {
    throw new Fault('无效的 Ed25519 公钥格式', 400, 'INVALID_PUBLIC_KEY')
  }
  ensure(key.asymmetricKeyType === 'ed25519', '仅支持 Ed25519 桌面端公钥', 400, 'INVALID_PUBLIC_KEY')
  return key
}

function decodeSignature(sig: string): Buffer {
  const cleaned = sig.trim()
  if (/^[a-f0-9]{128}$/i.test(cleaned)) return Buffer.from(cleaned, 'hex')
  const buf = Buffer.from(cleaned, 'base64')
  ensure(buf.length === 64, 'Ed25519 签名格式无效', 403, 'INVALID_DESKTOP_SIGNATURE')
  return buf
}

export function listDesktopClients(store: Store): DesktopClientRecord[] {
  const rows = store
    .stmt("SELECT value_json FROM meta_kv WHERE namespace = 'desktop-client' ORDER BY rowid DESC")
    .all() as Array<{ value_json: string }>
  return rows.map((row) => JSON.parse(row.value_json) as DesktopClientRecord)
}

export function bindDesktopClient(
  store: Store,
  input: {
    installId: string
    name: string
    platform: string
    publicKey: string
    executionOptIn?: boolean
    machineUid?: string
    nodeId?: string
  },
): DesktopClientRecord {
  const installId = required(input.installId, '桌面端标识', 128).trim()
  ensure(SAFE_INSTALL_ID.test(installId), '桌面端标识格式无效', 400)
  parseEd25519Key(input.publicKey)
  const name = required(input.name, '桌面端名称', 120).trim()
  const platform = required(input.platform, '系统平台', 64).trim()

  return store.write(() => {
    const existing = store.getMeta<DesktopClientRecord>('desktop-client', installId)
    if (existing?.revokedAt) {
      // Immutable revocation tombstone: a revoked installId can NEVER be re-bound.
      throw new Fault('该桌面端标识已被永久吊销，无法重新绑定', 409, 'DESKTOP_CLIENT_REVOKED')
    }
    const now = Date.now()
    const record: DesktopClientRecord = {
      installId,
      name,
      platform,
      publicKey: input.publicKey.trim(),
      hostId: existing?.hostId ?? getHostId(store),
      executionOptIn: Boolean(input.executionOptIn),
      ...(input.machineUid ? { machineUid: String(input.machineUid).slice(0, 128) } : {}),
      ...(input.nodeId ? { nodeId: String(input.nodeId).slice(0, 64) } : {}),
      boundAt: existing?.boundAt ?? now,
      lastSeenAt: now,
    }
    store.putMeta('desktop-client', installId, record)
    return record
  })
}

export function revokeDesktopClient(store: Store, installId: string, reason?: string): DesktopClientRecord {
  const id = required(installId, '桌面端标识', 128).trim()
  return store.write(() => {
    const existing = store.getMeta<DesktopClientRecord>('desktop-client', id)
    ensure(existing, '未找到对应的桌面端记录', 404, 'DESKTOP_CLIENT_NOT_FOUND')
    if (existing.revokedAt) return existing
    const updated: DesktopClientRecord = {
      ...existing,
      executionOptIn: false,
      revokedAt: Date.now(),
      ...(reason ? { revokeReason: String(reason).slice(0, 300) } : {}),
    }
    store.putMeta('desktop-client', id, updated)
    return updated
  })
}

export function updateDesktopNode(
  store: Store,
  input: { installId: string; executionOptIn: boolean; machineUid?: string; nodeId?: string },
): DesktopClientRecord {
  const id = required(input.installId, '桌面端标识', 128).trim()
  return store.write(() => {
    const existing = store.getMeta<DesktopClientRecord>('desktop-client', id)
    ensure(existing, '未找到对应的桌面端记录', 404, 'DESKTOP_CLIENT_NOT_FOUND')
    ensure(!existing.revokedAt, '该桌面端已被吊销', 409, 'DESKTOP_CLIENT_REVOKED')
    const updated: DesktopClientRecord = {
      ...existing,
      executionOptIn: Boolean(input.executionOptIn),
      ...(input.machineUid !== undefined ? { machineUid: input.machineUid ? String(input.machineUid).slice(0, 128) : undefined } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId ? String(input.nodeId).slice(0, 64) : undefined } : {}),
      lastSeenAt: Date.now(),
    }
    store.putMeta('desktop-client', id, updated)
    return updated
  })
}

export function verifyDesktopSignature(
  store: Store,
  input: { installId: string; ts: number | string; signature: string; payload: string },
): DesktopOrigin & { platform: string; nodeId?: string; executionOptIn: boolean } {
  const installId = required(input.installId, '桌面端标识', 128).trim()
  const ts = Number(input.ts)
  ensure(Number.isFinite(ts) && Math.abs(Date.now() - ts) <= MAX_SIG_SKEW_MS, '桌面端签名时间戳已过期', 403, 'DESKTOP_SIG_EXPIRED')
  const record = store.getMeta<DesktopClientRecord>('desktop-client', installId)
  ensure(record, '未登记的桌面端标识', 403, 'DESKTOP_CLIENT_UNKNOWN')
  ensure(!record.revokedAt, '该桌面端已被吊销', 403, 'DESKTOP_CLIENT_REVOKED')

  const key = parseEd25519Key(record.publicKey)
  const sigBuf = decodeSignature(required(input.signature, '桌面端签名', 512))
  const message = `${installId}\n${ts}\n${input.payload}`
  const ok = verify(null, Buffer.from(message, 'utf8'), key, sigBuf)
  ensure(ok, '桌面端来源签名校验失败', 403, 'INVALID_DESKTOP_SIGNATURE')

  store.putMeta('desktop-client', installId, { ...record, lastSeenAt: Date.now() })
  return {
    installId: record.installId,
    name: record.name,
    machineUid: record.machineUid,
    nodeId: record.nodeId,
    platform: record.platform,
    executionOptIn: record.executionOptIn,
    thisMachine: true,
  }
}

export function verifyDesktopRequestHeaders(
  store: Store,
  req: IncomingMessage,
  pathname: string,
): (DesktopOrigin & { platform: string; nodeId?: string; executionOptIn: boolean }) | undefined {
  const id = req.headers['x-tycho-desktop-id']
  const ts = req.headers['x-tycho-desktop-ts']
  const sig = req.headers['x-tycho-desktop-sig']
  if (!id && !ts && !sig) return undefined
  ensure(typeof id === 'string' && typeof ts === 'string' && typeof sig === 'string', '桌面端签名请求头不完整', 403, 'INVALID_DESKTOP_SIGNATURE')
  const method = (req.method || 'GET').toUpperCase()
  return verifyDesktopSignature(store, {
    installId: id,
    ts,
    signature: sig,
    payload: `${method}\n${pathname}`,
  })
}

export const desktopBridgeRoute: Route = ({ method, url, req, body, store, hub }) => {
  const path = url.pathname
  if (!path.startsWith('/api/desktop/')) return

  if (path === '/api/desktop/status' && method === 'GET') {
    const clients = listDesktopClients(store)
    return {
      hostId: getHostId(store),
      version: TYCHO_VERSION,
      protocolVersion: TYCHO_PROTOCOL_VERSION,
      activeClients: clients.filter((c) => !c.revokedAt).length,
      revokedClients: clients.filter((c) => Boolean(c.revokedAt)).length,
    }
  }

  if (path === '/api/desktop/clients' && method === 'GET') {
    return { hostId: getHostId(store), clients: listDesktopClients(store) }
  }

  if (path === '/api/desktop/bind' && method === 'POST') {
    const record = bindDesktopClient(store, body ?? {})
    hub.changed()
    return record
  }

  if (path === '/api/desktop/revoke' && method === 'POST') {
    const record = revokeDesktopClient(store, required(body?.installId, '桌面端标识'), body?.reason)
    hub.changed()
    return record
  }

  if (path === '/api/desktop/node' && method === 'POST') {
    const record = updateDesktopNode(store, body ?? {})
    hub.changed()
    return record
  }

  if (path === '/api/desktop/verify-origin' && method === 'POST') {
    const fromHeaders = verifyDesktopRequestHeaders(store, req, path)
    if (fromHeaders) return { verified: true, ...fromHeaders }
    const verified = verifyDesktopSignature(store, {
      installId: required(body?.installId, '桌面端标识'),
      ts: required(String(body?.ts ?? ''), '时间戳'),
      signature: required(body?.signature, '签名'),
      payload: typeof body?.payload === 'string' ? body.payload : `POST\n${path}`,
    })
    return { verified: true, ...verified }
  }

  if (path === '/api/desktop/ping' && method === 'POST') {
    const origin = verifyDesktopRequestHeaders(store, req, path)
    if (!origin && body?.installId) {
      const id = required(body.installId, '桌面端标识')
      const rec = store.getMeta<DesktopClientRecord>('desktop-client', id)
      ensure(rec && !rec.revokedAt, '桌面端未绑定或已吊销', 403, 'DESKTOP_CLIENT_REVOKED')
      store.putMeta('desktop-client', id, { ...rec, lastSeenAt: Date.now() })
    }
    return { ok: true, hostId: getHostId(store), serverTime: Date.now(), ...(origin ? { desktopOrigin: origin } : {}) }
  }
}
