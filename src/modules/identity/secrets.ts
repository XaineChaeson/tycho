import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ensure, uid } from '../../contracts/errors.ts'

const execFileAsync = promisify(execFile)
const SAFE_REF = /^[a-zA-Z0-9_-]{8,96}$/

function secretPath(hostDataDir: string, ref: string): string {
  ensure(SAFE_REF.test(ref), '密钥引用标识无效')
  const base = resolve(join(hostDataDir, 'secrets', 'accounts'))
  const file = resolve(join(base, ref))
  ensure(dirname(file) === base, '密钥路径无效', 403)
  return file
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
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp-${uid()}`
  try {
    await writeFile(temp, cleaned, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(temp, 0o600).catch(() => {})
    await rename(temp, file)
    await chmod(file, 0o600).catch(() => {})
    await restrictWindowsAcl(file)
    return file
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export async function readAccountSecret(hostDataDir: string, ref: string): Promise<string | null> {
  const file = secretPath(hostDataDir, ref)
  if (!existsSync(file)) return null
  try {
    return (await readFile(file, 'utf8')).trim()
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
