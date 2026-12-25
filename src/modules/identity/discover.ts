import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import type { Driver } from '../../contracts/api.ts'
import type { NativeConfig } from '../../contracts/native.ts'
import { connect } from '../../drivers/codex-rpc.ts'
import { dshCommand } from '../../drivers/dsh.ts'
import type { Installed } from '../../node/node.ts'
import { provider } from './groups.ts'

type Result = Partial<Driver>

function profile(adapter: string, email: unknown, scope = ''): Result {
  if (
    typeof email !== 'string' ||
    email.length > 254 ||
    email.includes('..') ||
    !/^[a-z0-9_+%-][a-z0-9._+%-]{0,63}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)
  ) {
    return { login: true }
  }
  const [local, domain] = email.split('@')
  if (local.endsWith('.') || domain.split('.').some((s) => s.startsWith('-') || s.endsWith('-') || s.length > 63)) {
    return { login: true }
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([adapter, email.toLowerCase(), scope]))
    .digest('hex')
  const account = `${local}@${domain[0]}***.${domain.split('.').at(-1)}`
  return { login: true, account, identity: fingerprint }
}

// A terminal status command establishes membership. Labels, cached node names,
// and the presence of a binary never establish a user identity.
export function parseStatus(adapter: string, output: string, exit: number | null): Result {
  const text = stripVTControlCharacters(output).trim()
  if (adapter === 'agy') {
    const match = /^Signed in as (\S+) \(Google OAuth\)\.$/.exec(text)
    if (match && exit === 0) return profile(adapter, match[1])
    if (exit === 0 || exit === 1) return { login: exit === 0 }
  }
  if (adapter === 'claude') {
    let data: any
    try {
      data = JSON.parse(text)
    } catch {
      return {}
    }
    if (data?.loggedIn === false) return { login: false }
    if (data?.loggedIn === true && exit === 0) {
      if (data.authMethod !== 'claude.ai' || typeof data.orgId !== 'string' || !data.orgId) return { login: true }
      return profile(adapter, data.email, data.orgId)
    }
  }
  return {}
}

export function signInArgs(driver: Installed): string[] | undefined {
  if (driver.loginArgs?.length) return driver.loginArgs
  if (driver.gateway) return
  switch (provider(driver)) {
    case 'codex':
      return ['login', '--device-auth']
    case 'agy':
      return ['login']
    case 'claude':
      return ['auth', 'login']
  }
}

export async function discover(driver: Installed): Promise<Result> {
  const adapter = provider(driver)
  if (!['agy', 'codex', 'dsh', 'claude'].includes(adapter)) return {}
  const signal = AbortSignal.timeout(7000)
  const base: NativeConfig = { command: driver.command, cwd: tmpdir(), env: driver.env, signal }
  const cfg = adapter === 'dsh' ? dshCommand(base) : base
  const runCommand = (args: string[]) =>
    new Promise<{ text: string; exit: number | null }>((resolve) => {
      const child = execFile(
        cfg.command,
        [...(cfg.args ?? []), ...args],
        { cwd: cfg.cwd, env: cfg.env, signal, windowsHide: true, encoding: 'utf8', maxBuffer: 65536 },
        (err, text) => resolve({ text: text || '', exit: !err ? 0 : typeof err.code === 'number' ? err.code : null }),
      )
      child.stdin?.on('error', () => {})
      child.stdin?.end()
    })

  const result: Result = { login: undefined, identity: undefined, account: undefined }
  try {
    const { text, exit } = await runCommand(['--version'])
    const version = exit === 0 && /\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(text)?.[1]
    if (version) result.version = version
    if (driver.gateway) return { ...result, account: driver.gateway.id }
    // Handles that select a different profile must never inherit the owner's
    // default account. Probe only when the login command uses the same profile.
    if (driver.args?.some((arg) => !['acp', '--stdio', '--disable-telemetry'].includes(arg))) return result
    if (adapter === 'codex') {
      const client = await connect(base, () => {}, () => {})
      try {
        const { account } = await client.call('account/read', { refreshToken: false })
        if (account === null) result.login = false
        else if (account?.type === 'apiKey') result.login = true
        else if (account?.type === 'chatgpt') Object.assign(result, profile(adapter, account.email))
      } finally {
        await client.close()
      }
    }
    if (adapter === 'agy' || adapter === 'claude') {
      if (adapter === 'agy') {
        const [major, minor, patch] = String(version || '0.0.0')
          .split(/[.-]/)
          .map(Number)
        if (!major || (major === 1 && (minor < 6 || (minor === 6 && patch < 4)))) return result
      }
      const info = await runCommand(adapter === 'agy' ? ['login', '--status'] : ['auth', 'status'])
      Object.assign(result, parseStatus(adapter, info.text, info.exit))
    }
  } catch {
    // A failed probe says nothing about what the native client can do.
  }
  return result
}
