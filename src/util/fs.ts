import { execFile, execFileSync } from 'node:child_process'
import { rename } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export async function renameWithRetry(
  src: string,
  dest: string,
  maxAttempts = 8,
  renameImpl: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  const attempts = Math.max(1, maxAttempts)
  for (let i = 0; i < attempts; i++) {
    try {
      await renameImpl(src, dest)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || i === attempts - 1) throw err
      const delayMs = Math.min(500, 50 * 2 ** i)
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
}

export async function restrictWindowsAcl(filePath: string): Promise<void> {
  if (process.platform !== 'win32') return
  let user: string
  try {
    user = userInfo().username
  } catch {
    return
  }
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

export function restrictWindowsAclSync(filePath: string): void {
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
