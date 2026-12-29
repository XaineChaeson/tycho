import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'
import { ensure } from '../../contracts/errors.ts'
import type { ManagedAuthRuntime } from '../../contracts/native.ts'
import type { EncryptedWireAuth } from '../../contracts/protocol.ts'

const WIRE_AUTH_INFO_PREFIX = 'tycho-wire-auth-v1:'
const GCM_IV_BYTES = 12
const GCM_TAG_BYTES = 16
const KEY_BYTES = 32

export type WireKeyPair = {
  /** Base64-encoded SPKI DER X25519 public key for `hello.pubKey` / `welcome.pubKey`. */
  pubKey: string
  privateKey: KeyObject
}

export function generateWireKeyPair(): WireKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  return {
    pubKey: Buffer.from(spkiDer).toString('base64'),
    privateKey,
  }
}

export function wireAuthAad(nodeId: string, packetId: string): string {
  return `${nodeId}:${packetId}`
}

export function deriveWireKey(localPrivateKey: KeyObject, peerPubKeyBase64: string, nodeId: string): Buffer {
  ensure(typeof peerPubKeyBase64 === 'string' && peerPubKeyBase64.trim().length > 0, '缺少节点 X25519 公钥', 409, 'NODE_AUTH_ENCRYPTION_UNSUPPORTED')
  let peerPublicKey: KeyObject
  try {
    peerPublicKey = createPublicKey({
      key: Buffer.from(peerPubKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    })
  } catch {
    throw new Error('无效的 X25519 公钥格式')
  }
  ensure(peerPublicKey.asymmetricKeyType === 'x25519', '不支持的密钥交换算法', 400, 'INVALID_WIRE_KEY')
  const shared = diffieHellman({ privateKey: localPrivateKey, publicKey: peerPublicKey })
  try {
    const derived = hkdfSync(
      'sha256',
      shared,
      Buffer.alloc(0),
      Buffer.from(`${WIRE_AUTH_INFO_PREFIX}${nodeId}`, 'utf8'),
      KEY_BYTES,
    )
    return Buffer.from(derived)
  } finally {
    shared.fill(0)
  }
}

export function encryptWireAuth(wireKey: Buffer, payload: ManagedAuthRuntime, aad: string): EncryptedWireAuth {
  ensure(wireKey.byteLength === KEY_BYTES, '会话加密密钥长度无效', 500, 'INVALID_WIRE_KEY')
  const iv = randomBytes(GCM_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', wireKey, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  try {
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    }
  } finally {
    plaintext.fill(0)
  }
}

export function decryptWireAuth(wireKey: Buffer, envelope: EncryptedWireAuth, aad: string): ManagedAuthRuntime {
  ensure(wireKey.byteLength === KEY_BYTES, '会话加密密钥长度无效', 500, 'INVALID_WIRE_KEY')
  ensure(envelope && envelope.v === 1, '不支持的加密凭据版本', 400, 'INVALID_WIRE_AUTH')
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ct = Buffer.from(envelope.ct, 'base64')
  ensure(iv.byteLength === GCM_IV_BYTES && tag.byteLength === GCM_TAG_BYTES && ct.byteLength > 0, '加密凭据格式无效', 400, 'INVALID_WIRE_AUTH')

  const decipher = createDecipheriv('aes-256-gcm', wireKey, iv)
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(tag)
  let plainBuf: Buffer
  try {
    plainBuf = Buffer.concat([decipher.update(ct), decipher.final()])
  } catch {
    throw new Error('加密凭据校验失败')
  }
  try {
    const parsed = JSON.parse(plainBuf.toString('utf8')) as Partial<ManagedAuthRuntime>
    const resolvedId =
      typeof parsed.accountId === 'string' && parsed.accountId
        ? parsed.accountId
        : typeof parsed.id === 'string' && parsed.id
          ? parsed.id
          : ''
    ensure(
      parsed &&
        resolvedId.length > 0 &&
        typeof parsed.adapter === 'string' &&
        typeof parsed.api === 'string' &&
        typeof parsed.secret === 'string' &&
        parsed.secret.length > 0 &&
        typeof parsed.fingerprint === 'string' &&
        parsed.fingerprint.length > 0,
      '解密后的托管凭据不完整',
      400,
      'INVALID_WIRE_AUTH',
    )
    return {
      id: resolvedId,
      accountId: resolvedId,
      adapter: parsed.adapter,
      api: parsed.api,
      ...(parsed.authMode === 'api-key' || parsed.authMode === 'bearer' ? { authMode: parsed.authMode } : {}),
      ...(typeof parsed.providerUrl === 'string' && parsed.providerUrl ? { providerUrl: parsed.providerUrl } : {}),
      ...(Array.isArray(parsed.models) && parsed.models.length
        ? { models: parsed.models.filter((m): m is string => typeof m === 'string') }
        : {}),
      secret: parsed.secret,
      fingerprint: parsed.fingerprint,
    }
  } finally {
    plainBuf.fill(0)
  }
}
