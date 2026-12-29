import { execFile, execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ensure, uid } from '../../contracts/errors.ts'

const execFileAsync = promisify(execFile)
const SAFE_REF = /^[a-zA-Z0-9_-]{8,96}$/
const ENVELOPE_PREFIX = 'v1:'
const MASTER_KEY_BYTES = 32
const GCM_IV_BYTES = 12
const GCM_TAG_BYTES = 16

function secretPath(hostDataDir: string, ref: string): string {
  ensure(SAFE_REF.test(ref), '密钥引用标识无效')
  const base = resolve(join(hostDataDir, 'secrets', 'accounts'))
  const file = resolve(join(base, ref))
  ensure(dirname(file) === base, '密钥路径无效', 403)
  return file
}

function masterKeyPath(hostDataDir: string): string {
  const base = resolve(join(hostDataDir, 'secrets'))
  return resolve(join(base, 'master.key'))
}

async function restrictWindowsAcl(filePath: string): Promise<void> {
  if (process.platform !== 'win32') return
  const user = userInfo().username
  if (!user) return
  try {
    await execFileAsync(
      'icacls',
      [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`],
      { windowsHide: true, timeout: 5_000 },
    )
  } catch {
    // Best-effort hardening when icacls is unavailable in constrained environments.
  }
}

function parseMasterKey(raw: string): Buffer | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, 'hex')
  }
  const b64 = Buffer.from(trimmed, 'base64')
  return b64.byteLength === MASTER_KEY_BYTES ? b64 : null
}

async function ensureMasterKey(hostDataDir: string): Promise<Buffer> {
  const keyFile = masterKeyPath(hostDataDir)
  if (existsSync(keyFile)) {
    const existing = parseMasterKey(await readFile(keyFile, 'utf8'))
    if (existing) return existing
  }
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 })
  const fresh = randomBytes(MASTER_KEY_BYTES)
  try {
    await writeFile(keyFile, `${fresh.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(keyFile, 0o600).catch(() => {})
    await restrictWindowsAcl(keyFile)
    return fresh
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const existing = parseMasterKey(await readFile(keyFile, 'utf8'))
      if (existing) return existing
    }
    throw err
  }
}

function restrictWindowsAclSync(filePath: string): void {
  if (process.platform !== 'win32') return
  let user: string
  try {
    user = userInfo().username
  } catch {
    return
  }
  if (!user) return
  try {
    execFileSync(
      'icacls',
      [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`],
      { windowsHide: true, timeout: 5_000, stdio: 'ignore' },
    )
  } catch {
    // Best-effort hardening when icacls is unavailable in constrained environments.
  }
}

function ensureMasterKeySync(hostDataDir: string): Buffer {
  const keyFile = masterKeyPath(hostDataDir)
  if (existsSync(keyFile)) {
    const existing = parseMasterKey(readFileSync(keyFile, 'utf8'))
    if (existing) return existing
  }
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
  const fresh = randomBytes(MASTER_KEY_BYTES)
  try {
    writeFileSync(keyFile, `${fresh.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try { chmodSync(keyFile, 0o600) } catch {}
    restrictWindowsAclSync(keyFile)
    return fresh
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const existing = parseMasterKey(readFileSync(keyFile, 'utf8'))
      if (existing) return existing
    }
    throw err
  }
}

function readMasterKeySync(hostDataDir: string): Buffer | null {
  const keyFile = masterKeyPath(hostDataDir)
  if (!existsSync(keyFile)) return null
  try {
    return parseMasterKey(readFileSync(keyFile, 'utf8'))
  } catch {
    return null
  }
}

export function isEncryptedSecretEnvelope(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed.startsWith(ENVELOPE_PREFIX)) return false
  const parts = trimmed.split(':')
  return parts.length === 4 && Boolean(parts[1] && parts[2] && parts[3])
}

function encryptEnvelope(masterKey: Buffer, ref: string, secret: string): string {
  const iv = randomBytes(GCM_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
  cipher.setAAD(Buffer.from(ref, 'utf8'))
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENVELOPE_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`
}

function decryptEnvelope(masterKey: Buffer, ref: string, raw: string): string | null {
  const parts = raw.trim().split(':')
  if (parts.length !== 4 || parts[0] !== 'v1') return null
  try {
    const iv = Buffer.from(parts[1]!, 'base64')
    const tag = Buffer.from(parts[2]!, 'base64')
    const ct = Buffer.from(parts[3]!, 'base64')
    if (iv.byteLength !== GCM_IV_BYTES || tag.byteLength !== GCM_TAG_BYTES || ct.byteLength === 0) return null
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
    decipher.setAAD(Buffer.from(ref, 'utf8'))
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8').trim()
    return plain || null
  } catch {
    return null
  }
}

export function maskSecretPreview(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length <= 6) return '****'
  const prefix = trimmed.length >= 12 ? trimmed.slice(0, 3) : ''
  return `${prefix}…${trimmed.slice(-4)}`
}

export async function writeAccountSecret(hostDataDir: string, ref: string, secret: string): Promise<string> {
  const cleaned = secret.trim()
  ensure(cleaned.length >= 1 && cleaned.length <= 4096, 'API Key 长度无效')
  const file = secretPath(hostDataDir, ref)
  const masterKey = await ensureMasterKey(hostDataDir)
  const envelope = encryptEnvelope(masterKey, ref, cleaned)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp-${uid()}`
  try {
    await writeFile(temp, `${envelope}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(temp, 0o600).catch(() => {})
    await rename(temp, file)
    await chmod(file, 0o600).catch(() => {})
    await restrictWindowsAcl(file)
    return file
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export function writeAccountSecretSync(hostDataDir: string, ref: string, secret: string): string {
  const cleaned = secret.trim()
  ensure(cleaned.length >= 1 && cleaned.length <= 4096, 'API Key 长度无效')
  const file = secretPath(hostDataDir, ref)
  const masterKey = ensureMasterKeySync(hostDataDir)
  const envelope = encryptEnvelope(masterKey, ref, cleaned)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp-${uid()}`
  try {
    writeFileSync(temp, `${envelope}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try { chmodSync(temp, 0o600) } catch {}
    renameSync(temp, file)
    try { chmodSync(file, 0o600) } catch {}
    restrictWindowsAclSync(file)
    return file
  } finally {
    try { rmSync(temp, { force: true }) } catch {}
  }
}

export function encryptLegacyAccountSecrets(hostDataDir: string): number {
  const base = resolve(join(hostDataDir, 'secrets', 'accounts'))
  if (!existsSync(base)) return 0
  let upgraded = 0
  let entries
  try {
    entries = readdirSync(base, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (!entry.isFile() || !SAFE_REF.test(entry.name)) continue
    try {
      const file = secretPath(hostDataDir, entry.name)
      const raw = readFileSync(file, 'utf8').trim()
      if (!raw || isEncryptedSecretEnvelope(raw)) continue
      writeAccountSecretSync(hostDataDir, entry.name, raw)
      upgraded++
    } catch {
      // Best-effort startup migration; skip unreadable/invalid entries.
    }
  }
  return upgraded
}

export function readAccountSecretSync(hostDataDir: string, ref: string): string | null {
  let file: string
  try {
    file = secretPath(hostDataDir, ref)
  } catch {
    return null
  }
  if (!existsSync(file)) return null
  try {
    const raw = readFileSync(file, 'utf8').trim()
    if (!raw) return null
    if (isEncryptedSecretEnvelope(raw)) {
      const masterKey = readMasterKeySync(hostDataDir)
      return masterKey ? decryptEnvelope(masterKey, ref, raw) : null
    }
    // Atomically upgrade legacy plaintext secrets on first sync read as well.
    try {
      writeAccountSecretSync(hostDataDir, ref, raw)
    } catch {
      // Best-effort atomic upgrade; still return the secret to avoid breaking live sends.
    }
    return raw
  } catch {
    return null
  }
}

export async function readAccountSecret(hostDataDir: string, ref: string): Promise<string | null> {
  let file: string
  try {
    file = secretPath(hostDataDir, ref)
  } catch {
    return null
  }
  if (!existsSync(file)) return null
  try {
    const raw = (await readFile(file, 'utf8')).trim()
    if (!raw) return null
    if (isEncryptedSecretEnvelope(raw)) {
      const masterKey = readMasterKeySync(hostDataDir)
      return masterKey ? decryptEnvelope(masterKey, ref, raw) : null
    }
    // Seamlessly upgrade legacy plaintext secret files to AES-256-GCM at rest.
    await writeAccountSecret(hostDataDir, ref, raw).catch(() => {})
    return raw
  } catch {
    return null
  }
}

export async function deleteAccountSecret(hostDataDir: string, ref: string): Promise<boolean> {
  const file = secretPath(hostDataDir, ref)
  const existed = existsSync(file)
  await rm(file, { force: true })
  return existed
}

export function hasAccountSecret(hostDataDir: string, ref: string): boolean {
  try {
    return existsSync(secretPath(hostDataDir, ref))
  } catch {
    return false
  }
}
