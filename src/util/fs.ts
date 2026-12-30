import { rename } from 'node:fs/promises'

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
