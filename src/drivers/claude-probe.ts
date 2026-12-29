import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { ensure } from '../contracts/errors.ts'
import type {
  Control,
  DiscoverResult,
  GatewaySpec,
  InstalledDriver,
  ManagedAuthRuntime,
  McpServerConfig,
  NativeCommand,
  NativeConfig,
  Option,
  ProbeStatus,
} from '../contracts/native.ts'
import { sanitizeGatewayUrl } from '../modules/identity/gateway.ts'
import {
  buildClaudeCatalogControls,
  mapClaudeCommands,
  parseClaudeStatus,
} from './claude-transcript.ts'
import { probeCwdOf, resolveSpawn, type Row } from './stdio.ts'

const SECRET_ENV_RE = /(?:GRANT|TOKEN|SECRET|PASSWORD|API_KEY|AUTH|CREDENTIAL)/i
const PROFILE_FLAG_RE = /^--(?:settings|setting-sources|bare|mcp-config)(?:=|$)/
const DEST_LABELS: Record<string, string> = {
  session: '本会话',
  localSettings: '本机设置',
  projectSettings: '本项目',
  userSettings: '用户设置',
}
const MAX_PROBE_STDOUT_BYTES = 512 * 1024
const CLAUDE_PROBE_TIMEOUT_MS = 12_000
const CLAUDE_INIT_PROBE_MS = 7_000

export const mergeSpawnEnv = (
  base?: NodeJS.ProcessEnv,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv | undefined =>
  !base && (!extra || !Object.keys(extra).length) ? undefined : { ...process.env, ...(base ?? {}), ...(extra ?? {}) }

function deleteEnvKeys(env: NodeJS.ProcessEnv, names: readonly string[]): void {
  const targets = new Set(names.map((n) => n.toUpperCase()))
  for (const key of Object.keys(env)) {
    if (targets.has(key.toUpperCase())) delete env[key]
  }
}

export function buildClaudeManagedEnv(
  base?: NodeJS.ProcessEnv,
  auth?: ManagedAuthRuntime,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv | undefined {
  if (!auth) return mergeSpawnEnv(base, extra)
  const env: NodeJS.ProcessEnv = { ...process.env, ...(base ?? {}), ...(extra ?? {}) }
  deleteEnvKeys(env, ['CLAUDE_CODE_OAUTH_TOKEN'])
  if (auth.authMode === 'bearer') {
    deleteEnvKeys(env, ['ANTHROPIC_API_KEY'])
    env.ANTHROPIC_AUTH_TOKEN = auth.secret
  } else {
    deleteEnvKeys(env, ['ANTHROPIC_AUTH_TOKEN'])
    env.ANTHROPIC_API_KEY = auth.secret
  }
  if (auth.providerUrl) env.ANTHROPIC_BASE_URL = auth.providerUrl
  else deleteEnvKeys(env, ['ANTHROPIC_BASE_URL'])
  if (auth.models?.[0]) env.ANTHROPIC_MODEL = auth.models[0]
  return env
}

export function runProbe(
  command: string,
  prefix: string[] | undefined,
  env: NodeJS.ProcessEnv | undefined,
  args: string[],
  signal: AbortSignal,
  cwd = tmpdir(),
) {
  const target = resolveSpawn(command, [...(prefix ?? []), ...args])
  return new Promise<{ stdout: string; stderr: string; exit: number | null }>((done) => {
    const child = execFile(
      target.file,
      target.args,
      {
        cwd,
        env: mergeSpawnEnv(env),
        signal,
        windowsHide: true,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        encoding: 'utf8',
        maxBuffer: 65536,
      },
      (err, stdout, stderr) =>
        done({
          stdout: stdout || '',
          stderr: stderr || '',
          exit: !err ? 0 : typeof err.code === 'number' ? err.code : null,
        }),
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

export async function probeHelp(cfg: NativeConfig): Promise<string> {
  const res = await runProbe(cfg.command, cfg.args, cfg.env, ['--help'], cfg.signal, cfg.cwd)
  if (res.exit === 0) return `${res.stdout}\n${res.stderr}`
  if (cfg.args?.length) {
    const plain = await runProbe(cfg.command, undefined, cfg.env, ['--help'], cfg.signal, cfg.cwd)
    if (plain.exit === 0) return `${plain.stdout}\n${plain.stderr}`
  }
  return ''
}

async function probeClaudeInitialize(
  installed: InstalledDriver,
  helpText: string,
  signal: AbortSignal,
  cwd?: string,
): Promise<{ models?: Row[]; commands?: Row[]; error?: string }> {
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(CLAUDE_INIT_PROBE_MS)])
  const baseArgs = [...(installed.args ?? [])]
  const hasFlag = (name: string) => baseArgs.some((a) => a === name || a.startsWith(`${name}=`))
  const args = [
    ...baseArgs,
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
  ]
  if (/(?:^|\s)--no-session-persistence(?:\s|,|=|$)/m.test(helpText) && !hasFlag('--no-session-persistence')) {
    args.push('--no-session-persistence')
  }
  if (
    /(?:^|\s)--strict-mcp-config(?:\s|,|=|$)/m.test(helpText) &&
    !hasFlag('--strict-mcp-config') &&
    !hasFlag('--mcp-config')
  ) {
    args.push('--strict-mcp-config')
  }

  const target = resolveSpawn(installed.command, args)
  const child = spawn(target.file, target.args, {
    cwd: cwd || tmpdir(),
    env: mergeSpawnEnv(installed.env),
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
    stdio: 'pipe',
  })
  const requestId = randomUUID()
  const done = Promise.withResolvers<{ models?: Row[]; commands?: Row[]; error?: string }>()
  let stdoutBytes = 0
  let stderrTail = ''
  let settled = false
  const finish = (res: { models?: Row[]; commands?: Row[]; error?: string }) => {
    if (!settled) {
      settled = true
      done.resolve(res)
    }
  }
  const onAbort = () => finish({ error: 'Claude initialize 探测超时' })
  probeSignal.addEventListener('abort', onAbort, { once: true })
  child.stderr.on('data', (c: Buffer | string) => {
    stderrTail = (stderrTail + c.toString()).slice(-1024)
  })
  child.stdout.on('data', (c: Buffer | string) => {
    stdoutBytes += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c)
    if (stdoutBytes > MAX_PROBE_STDOUT_BYTES) finish({ error: 'Claude initialize 输出超出上限' })
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    if (settled) return
    let e: Row
    try {
      e = JSON.parse(line)
    } catch {
      return
    }
    if (e?.type === 'control_response' && e.response?.request_id === requestId) {
      finish(
        e.response.subtype === 'success'
          ? {
              models: Array.isArray(e.response.response?.models) ? (e.response.response.models as Row[]) : [],
              commands: Array.isArray(e.response.response?.commands) ? (e.response.response.commands as Row[]) : [],
            }
          : { error: typeof e.response.error === 'string' ? e.response.error : 'Claude initialize 被拒绝' },
      )
    }
  })
  child.on('error', (err) => finish({ error: err.message }))
  child.stdin.on('error', () => {})
  child.once('close', (code) =>
    finish({
      error: stripVTControlCharacters(stderrTail).trim().slice(-200) || `Claude initialize 退出 (${code ?? 'signal'})`,
    }),
  )

  try {
    child.stdin.write(
      `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } })}\n`,
    )
    return await done.promise
  } finally {
    probeSignal.removeEventListener('abort', onAbort)
    lines.close()
    try {
      child.stdin.end()
    } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
          if (child.exitCode === null && child.signalCode === null) child.kill()
        })
      } else {
        child.kill()
      }
    }
    await new Promise<void>((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r()
      const t = setTimeout(r, 1000)
      child.once('close', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

async function probeClaudeControlsDetailed(
  installed: InstalledDriver,
  cwd?: string,
  signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS),
): Promise<{ controls: Control[]; commands?: NativeCommand[]; probeStatus?: ProbeStatus; probeError?: string }> {
  const helpText = await probeHelp({
    command: installed.command,
    args: installed.args,
    env: installed.env,
    cwd: cwd || tmpdir(),
    signal,
  })
  const init = await probeClaudeInitialize(installed, helpText, signal, cwd).catch((err) => ({
    models: undefined,
    commands: undefined,
    error: err instanceof Error ? err.message.slice(0, 200) : 'Claude initialize 探测失败',
  }))
  const controls = buildClaudeCatalogControls(helpText, init.models)
  const commands = mapClaudeCommands(init.commands)
  if (init.models?.length) return { controls, ...(commands.length ? { commands } : {}), probeStatus: 'ok' }
  if (controls.length) {
    return {
      controls,
      ...(commands.length ? { commands } : {}),
      probeStatus: 'provisional',
      ...(init.error ? { probeError: init.error } : {}),
    }
  }
  return {
    controls: [],
    ...(commands.length ? { commands } : {}),
    probeStatus: 'failed',
    probeError: init.error || 'Claude 选项探测失败',
  }
}

export const probeClaudeControls = async (
  installed: InstalledDriver,
  cwd?: string,
  signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS),
) => (await probeClaudeControlsDetailed(installed, cwd, signal)).controls

export async function probeClaudeCommands(
  installed: InstalledDriver,
  cwd?: string,
  signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS),
): Promise<NativeCommand[]> {
  const helpText = await probeHelp({
    command: installed.command,
    args: installed.args,
    env: installed.env,
    cwd: cwd || tmpdir(),
    signal,
  })
  const init = await probeClaudeInitialize(installed, helpText, signal, cwd).catch(() => ({ commands: undefined }))
  return mapClaudeCommands(init.commands)
}

export function claudeSignInArgs(installed: InstalledDriver): string[] | undefined {
  return installed.gateway ? undefined : installed.loginArgs?.length ? [...installed.loginArgs] : ['auth', 'login']
}

export function claudeSignOutArgs(installed: InstalledDriver): string[] | undefined {
  return installed.gateway ? undefined : ['auth', 'logout']
}

export async function discoverClaude(installed: InstalledDriver): Promise<DiscoverResult> {
  const canSignIn = Boolean(claudeSignInArgs(installed))
  const canSignOut = Boolean(claudeSignOutArgs(installed))
  const signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS)
  const probeCwd = probeCwdOf(installed) || tmpdir()
  const ver = await runProbe(installed.command, installed.args, installed.env, ['--version'], signal)
  if (ver.exit !== 0) {
    const note = stripVTControlCharacters(ver.stderr || ver.stdout).trim().slice(-500)
    return note ? { available: false, canSignIn, canSignOut, note } : { available: false, canSignIn, canSignOut }
  }
  const version = /\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(`${ver.stdout}\n${ver.stderr}`)?.[1]
  const controlsPromise = probeClaudeControlsDetailed(installed, probeCwd, signal).catch((err) => ({
    controls: [] as Control[],
    commands: undefined as NativeCommand[] | undefined,
    probeStatus: 'failed' as const,
    probeError: err instanceof Error ? err.message.slice(0, 200) : 'Claude 选项探测失败',
  }))
  const result: DiscoverResult = { available: true, canSignIn, canSignOut, ...(version ? { version } : {}) }
  const applyControls = (p: {
    controls: Control[]
    commands?: NativeCommand[]
    probeStatus?: ProbeStatus
    probeError?: string
  }) => {
    if (p.controls.length) result.controls = p.controls
    if (p.commands?.length) result.commands = p.commands
    if (p.probeStatus) result.probeStatus = p.probeStatus
    if (p.probeError) result.probeError = p.probeError
  }
  if (installed.gateway) {
    applyControls(await controlsPromise)
    return { ...result, account: installed.gateway.id ?? installed.gateway.origin }
  }
  if (installed.args?.some((arg) => PROFILE_FLAG_RE.test(arg))) {
    applyControls(await controlsPromise)
    return result
  }
  let auth = await runProbe(installed.command, installed.args, installed.env, ['auth', 'status', '--json'], signal)
  let parsed = parseClaudeStatus(auth.stdout || auth.stderr, auth.exit)
  if (parsed.login === undefined && /unknown option|unrecognized|--json/i.test(auth.stderr)) {
    auth = await runProbe(installed.command, installed.args, installed.env, ['auth', 'status'], signal)
    parsed = parseClaudeStatus(auth.stdout || auth.stderr, auth.exit)
  }
  Object.assign(result, parsed)
  const note = stripVTControlCharacters(auth.stderr).trim().slice(-500)
  if (note && result.login !== true) result.note = note
  applyControls(await controlsPromise)
  return result
}

export function configureClaudeGateway(installed: InstalledDriver, gateway: GatewaySpec): InstalledDriver {
  const origin = sanitizeGatewayUrl(gateway.origin)
  const api = gateway.api || 'anthropic-messages'
  ensure(api === 'anthropic-messages', '工具与网关协议不匹配')
  if (gateway.model !== undefined) {
    ensure(typeof gateway.model === 'string' && /^[\w:/.-]+$/.test(gateway.model), '模型名称无效')
  }
  const existing = installed.env?.ANTHROPIC_BASE_URL
  ensure(!existing || sanitizeGatewayUrl(existing) === origin, '原生网关地址与本机登记不一致')

  const env: NodeJS.ProcessEnv = { ...(installed.env ?? {}), ANTHROPIC_BASE_URL: origin }
  if (gateway.model) env.ANTHROPIC_MODEL = gateway.model
  const { identity: _i, login: _l, ...rest } = installed
  const normalized: GatewaySpec = {
    ...(gateway.id ? { id: gateway.id } : {}),
    origin,
    api,
    ...(gateway.model ? { model: gateway.model } : {}),
    ...(gateway.key ? { key: gateway.key } : {}),
  }
  return { ...rest, gateway: normalized, account: normalized.id ?? origin, env }
}

export function formatSuggestionOption(s: Row, index: number): Option {
  const dest = typeof s.destination === 'string' ? DEST_LABELS[s.destination] ?? s.destination : ''
  const tag = dest ? `（${dest}）` : ''
  let label = typeof s.label === 'string' && s.label.trim() ? s.label.trim() : ''
  let description = typeof s.description === 'string' ? s.description : undefined
  if (!label) {
    if (s.type === 'setMode' && typeof s.mode === 'string') {
      label = `切换到 ${s.mode} 模式${tag}`
      description ??= `设置权限模式为 ${s.mode}`
    } else if ((s.type === 'addRules' || s.type === 'replaceRules') && Array.isArray(s.rules) && s.rules.length) {
      const text = s.rules
        .map((r: Row) => (r?.ruleContent ? `${r.toolName}(${r.ruleContent})` : r?.toolName))
        .filter(Boolean)
        .join(', ')
      label = `允许${tag}${text ? `：${text}` : ''}`
      description ??= text || undefined
    } else if (s.type === 'addDirectories' && Array.isArray(s.directories) && s.directories.length) {
      const dirs = s.directories.filter((d: unknown) => typeof d === 'string').join(', ')
      label = `允许目录${tag}${dirs ? `：${dirs}` : ''}`
      description ??= dirs || undefined
    } else {
      label = `应用建议${tag}：${typeof s.type === 'string' ? s.type : 'permission'}`
    }
  }
  const risky =
    (s.type === 'setMode' && ['bypassPermissions', 'dontAsk'].includes(String(s.mode))) ||
    s.destination === 'userSettings'
  return {
    id: `allow_suggestion_${index}`,
    label,
    ...(description ? { description } : {}),
    ...(risky ? { risky: true } : {}),
  }
}

export function buildMcpConfig(mcp: McpServerConfig[]) {
  const secretEnv: Record<string, string> = {}
  const servers: Record<string, Row> = {}
  for (let i = 0; i < mcp.length; i++) {
    const { name, command, args, env } = mcp[i]
    const safeEnv: Record<string, string> = {}
    for (const [key, val] of Object.entries(env ?? {})) {
      if (SECRET_ENV_RE.test(key)) {
        const ref = key in secretEnv && secretEnv[key] !== val ? `TYCHO_MCP_SECRET_${i}_${key}` : key
        secretEnv[ref] = val
        safeEnv[key] = `\${${ref}}`
      } else {
        safeEnv[key] = val
      }
    }
    servers[name] = { type: 'stdio', command, args, env: safeEnv }
  }
  return { servers, secretEnv }
}
