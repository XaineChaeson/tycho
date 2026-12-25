import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensure, uid } from '../contracts/errors.ts'
import { runStdioBridge } from './mcp-client.ts'

export type McpHarness = 'codex' | 'claude' | 'agy' | 'dsh' | 'dsh-headless'

export type McpConfigOptions = {
  homeDir?: string
  configDir?: string
  serverName?: string
  url?: string
  endpoint?: '/mcp' | '/wiki-mcp'
  command?: string
  args?: string[]
  tokenEnv?: string
}

export type McpServerEntry = { command: string; args: string[]; env: Record<string, string> }
export type McpInstallStatus = { harness: McpHarness; path: string; serverName: string; installed: boolean; entry?: McpServerEntry }

const DEFAULT_CLIENT_PATH = join(import.meta.dirname, 'mcp-client.ts')

function resolveTarget(harness: McpHarness, opts: McpConfigOptions) {
  const serverName = opts.serverName ?? (opts.endpoint === '/wiki-mcp' ? 'tycho-wiki' : 'tycho')
  ensure(/^[a-zA-Z0-9_-]{1,64}$/.test(serverName), 'MCP 服务名称无效')
  const home = opts.homeDir ?? homedir()
  const path =
    harness === 'codex'
      ? join(opts.configDir ?? join(home, '.codex'), 'config.toml')
      : harness === 'claude'
        ? join(opts.configDir ?? home, '.claude.json')
        : harness === 'agy'
          ? join(opts.configDir ?? join(home, '.gemini', 'antigravity'), 'mcp_config.json')
          : join(opts.configDir ?? join(home, '.dsh'), harness === 'dsh' ? 'mcp.json' : 'headless-mcp.json')
  return { serverName, path }
}

function buildEntry(opts: McpConfigOptions): McpServerEntry {
  const endpoint = opts.endpoint ?? '/mcp'
  const env: Record<string, string> = {
    TYCHO_MCP_URL: opts.url ?? 'http://127.0.0.1:38167',
    ...(endpoint === '/wiki-mcp' ? { TYCHO_MCP_ENDPOINT: '/wiki-mcp' } : {}),
  }
  // Never write raw bearer secrets to disk; optionally store only an env var name pointer.
  if (opts.tokenEnv) {
    ensure(/^[A-Z_][A-Z0-9_]*$/.test(opts.tokenEnv), '凭据环境变量名无效')
    env.TYCHO_MCP_TOKEN_ENV = opts.tokenEnv
  }
  return { command: opts.command ?? process.execPath, args: opts.args ?? [DEFAULT_CLIENT_PATH], env }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.tmp-${uid()}`
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' })
    await rename(temp, filePath)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

function renderCodexToml(serverName: string, entry: McpServerEntry): string {
  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ]
  const envPairs = Object.entries(entry.env)
  if (envPairs.length) {
    lines.push(`[mcp_servers.${serverName}.env]`, ...envPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`))
  }
  return lines.join('\n')
}

function stripCodexToml(toml: string, serverName: string): { text: string; removed: boolean } {
  const out: string[] = []
  const matchSection = new RegExp(`^\\[mcp_servers\\.${serverName}(?:\\.env)?\\]\\s*$`)
  let skipping = false
  let removed = false
  for (const line of toml.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (/^\[.+\]$/.test(trimmed)) {
      skipping = matchSection.test(trimmed)
      if (skipping) {
        removed = true
        continue
      }
    }
    if (!skipping) out.push(line)
  }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd(), removed }
}

function parseCodexToml(toml: string, serverName: string): McpServerEntry | undefined {
  let section: 'none' | 'main' | 'env' = 'none'
  let command: string | undefined
  let args: string[] = []
  const env: Record<string, string> = {}
  for (const line of toml.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (/^\[.+\]$/.test(trimmed)) {
      section =
        trimmed === `[mcp_servers.${serverName}]`
          ? 'main'
          : trimmed === `[mcp_servers.${serverName}.env]`
            ? 'env'
            : 'none'
      continue
    }
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    try {
      const val = JSON.parse(trimmed.slice(eq + 1).trim())
      const key = trimmed.slice(0, eq).trim()
      if (section === 'main' && key === 'command' && typeof val === 'string') command = val
      else if (section === 'main' && key === 'args' && Array.isArray(val)) args = val.map(String)
      else if (section === 'env' && typeof val === 'string') env[key] = val
    } catch {
      // ignore non-JSON TOML values in unrelated lines
    }
  }
  return command ? { command, args, env } : undefined
}

export async function installMcpConfig(harness: McpHarness, opts: McpConfigOptions = {}): Promise<McpInstallStatus> {
  const { serverName, path } = resolveTarget(harness, opts)
  const entry = buildEntry(opts)
  if (harness === 'codex') {
    const existing = existsSync(path) ? await readFile(path, 'utf8') : ''
    const { text: cleaned } = stripCodexToml(existing, serverName)
    const section = renderCodexToml(serverName, entry)
    await atomicWrite(path, cleaned ? `${cleaned}\n\n${section}\n` : `${section}\n`)
    return { harness, path, serverName, installed: true, entry }
  }
  const raw = existsSync(path) ? await readFile(path, 'utf8') : '{}'
  const doc = raw.trim() ? (JSON.parse(raw) as Record<string, any>) : {}
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) doc.mcpServers = {}
  doc.mcpServers[serverName] = { type: 'stdio', ...entry }
  await atomicWrite(path, `${JSON.stringify(doc, null, 2)}\n`)
  return { harness, path, serverName, installed: true, entry }
}

export async function statusMcpConfig(harness: McpHarness, opts: McpConfigOptions = {}): Promise<McpInstallStatus> {
  const { serverName, path } = resolveTarget(harness, opts)
  if (!existsSync(path)) return { harness, path, serverName, installed: false }
  const raw = await readFile(path, 'utf8')
  if (harness === 'codex') {
    const entry = parseCodexToml(raw, serverName)
    return { harness, path, serverName, installed: Boolean(entry), entry }
  }
  const found = (raw.trim() ? JSON.parse(raw) : {})?.mcpServers?.[serverName]
  if (!found || typeof found !== 'object' || !found.command) return { harness, path, serverName, installed: false }
  return {
    harness,
    path,
    serverName,
    installed: true,
    entry: {
      command: String(found.command),
      args: Array.isArray(found.args) ? found.args.map(String) : [],
      env: found.env && typeof found.env === 'object' ? { ...found.env } : {},
    },
  }
}

export async function removeMcpConfig(
  harness: McpHarness,
  opts: McpConfigOptions = {},
): Promise<{ harness: McpHarness; path: string; serverName: string; removed: boolean }> {
  const { serverName, path } = resolveTarget(harness, opts)
  if (!existsSync(path)) return { harness, path, serverName, removed: false }
  const raw = await readFile(path, 'utf8')
  if (harness === 'codex') {
    const { text, removed } = stripCodexToml(raw, serverName)
    if (removed) await atomicWrite(path, text ? `${text}\n` : '')
    return { harness, path, serverName, removed }
  }
  const doc = raw.trim() ? (JSON.parse(raw) as Record<string, any>) : {}
  if (!doc?.mcpServers || !Object.hasOwn(doc.mcpServers, serverName)) return { harness, path, serverName, removed: false }
  delete doc.mcpServers[serverName]
  await atomicWrite(path, `${JSON.stringify(doc, null, 2)}\n`)
  return { harness, path, serverName, removed: true }
}

export type ServeStdioOptions = {
  url: string
  token: string
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function serveMcpStdio(opts: ServeStdioOptions): Promise<void> {
  return runStdioBridge({ ...opts, url: new URL('/mcp', opts.url), secret: opts.token })
}

export function serveWikiMcpStdio(opts: ServeStdioOptions): Promise<void> {
  return runStdioBridge({ ...opts, url: new URL('/wiki-mcp', opts.url), secret: opts.token })
}
