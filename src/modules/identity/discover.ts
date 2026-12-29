import { createHash } from 'node:crypto'
import type { DiscoverResult, InstalledDriver } from '../../contracts/native.ts'
import { getAdapter } from '../../drivers/registry.ts'
import { provider } from './groups.ts'

export function isValidEmail(email: unknown): email is string {
  if (
    typeof email !== 'string' ||
    email.length > 254 ||
    email.includes('..') ||
    !/^[a-z0-9_+%-][a-z0-9._+%-]{0,63}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)
  ) {
    return false
  }
  const [local, domain] = email.split('@')
  return (
    !local.endsWith('.') &&
    !domain.split('.').some((segment) => segment.startsWith('-') || segment.endsWith('-') || segment.length > 63)
  )
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split('@')
  return `${local}@${domain[0]}***.${domain.split('.').at(-1)}`
}

export function hashIdentity(adapter: string, email: string, scope = ''): string {
  return createHash('sha256')
    .update(JSON.stringify([adapter, email.toLowerCase(), scope]))
    .digest('hex')
}

export function profileFromEmail(adapter: string, email: unknown, scope = ''): Partial<DiscoverResult> {
  if (!isValidEmail(email)) return { login: true }
  return {
    login: true,
    account: maskEmail(email),
    identity: hashIdentity(adapter, email, scope),
  }
}

// Adapter-delegated status parsing: zero provider switches in Core.
export function parseStatus(adapterId: string, output: string, exit: number | null): Partial<DiscoverResult> {
  return getAdapter(adapterId)?.parseStatus?.(output, exit) ?? {}
}

export function signInArgs(driver: InstalledDriver): string[] | undefined {
  if (driver.loginArgs?.length) return driver.loginArgs
  if (driver.gateway) return undefined
  return getAdapter(provider(driver))?.signInArgs?.(driver)
}

export function signOutArgs(driver: InstalledDriver): string[] | undefined {
  if (driver.gateway) return undefined
  return getAdapter(provider(driver))?.signOutArgs?.(driver)
}

export async function discover(driver: InstalledDriver): Promise<DiscoverResult> {
  const adapter = getAdapter(provider(driver))
  if (!adapter) return { available: false }
  try {
    return await adapter.discover(driver)
  } catch {
    // A failed probe says nothing about what the native client can do.
    return { available: false }
  }
}
