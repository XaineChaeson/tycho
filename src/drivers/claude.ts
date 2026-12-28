import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { lstat, mkdtemp, open as openFile, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { ensure } from '../contracts/errors.ts'
import type {
  Control, DiscoverResult, GatewaySpec, HarnessAdapter, Input, InstalledDriver,
  McpServerConfig, NativeCommand, NativeConfig, Open, Option, ProbeStatus, ThreadPreview, ThreadPreviewTurn, ThreadSummary, Usage,
} from '../contracts/native.ts'
import { profileFromEmail } from '../modules/identity/discover.ts'
import { sanitizeGatewayUrl } from '../modules/identity/gateway.ts'
import { menuOrder, pipe, probeCwdOf, resolveSpawn, turns, type Row } from './stdio.ts'

const MAX_JSONL_BYTES = 32 * 1024 * 1024
const SUMMARY_BYTES = 256 * 1024
const THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const SECRET_ENV_RE = /(?:GRANT|TOKEN|SECRET|PASSWORD|API_KEY|AUTH|CREDENTIAL)/i
const PROFILE_FLAG_RE = /^--(?:settings|setting-sources|bare|mcp-config)(?:=|$)/
const INTERNAL_TAG_RE = /^\s*<(?:local-command-|command-|system-reminder|task-notification)/
const PLAN_NAMES: Record<string, string> = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', free: 'Free' }
const DEST_LABELS: Record<string, string> = { session: '本会话', localSettings: '本机设置', projectSettings: '本项目', userSettings: '用户设置' }

const nonNeg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

const choices = (helpText: string, flag: string): Option[] => {
  const block = helpText.split(/\n(?=\s*-(?:\w, )?-[\w-]+)/).find((row) => row.includes('--' + flag + ' ') || row.includes('--' + flag + '='))
  const pick = block?.split('(').find((part) => (part.includes(',') || part.includes('|')) && part.includes(')'))?.split(')')[0]
  return (pick ?? '').replace(/^choices:/, '').split(/[,|]/).map((s) => s.trim().replaceAll('"', ''))
    .filter((s) => /^[a-zA-Z][\w-]*$/.test(s)).map((id) => ({ id, label: id }))
}

const MAX_PROBE_STDOUT_BYTES = 512 * 1024, CLAUDE_PROBE_TIMEOUT_MS = 12_000, CLAUDE_INIT_PROBE_MS = 7_000

export function mapClaudeModelOptions(models: Row[]): Option[] {
  return models.filter((v): v is Row => Boolean(v && typeof v === 'object' && typeof v.value === 'string' && v.value)).map((v) => {
    const efforts: Option[] | undefined = v.supportsEffort === false ? [] : Array.isArray(v.supportedEffortLevels)
      ? menuOrder(v.supportedEffortLevels.filter((e: unknown): e is string => typeof e === 'string' && e.length > 0).map((id) => ({ id, label: id }))) : undefined
    const rawDefault = v.defaultEffortLevel ?? v.defaultEffort, defaultEffort = typeof rawDefault === 'string' && rawDefault ? rawDefault : undefined
    const meta = efforts !== undefined || defaultEffort ? { ...(efforts !== undefined ? { efforts } : {}), ...(defaultEffort ? { defaultEffort } : {}) } : undefined
    return { id: v.value, label: typeof v.displayName === 'string' && v.displayName ? v.displayName : v.value, ...(typeof v.description === 'string' && v.description ? { description: v.description } : {}), ...(meta ? { meta } : {}) }
  })
}

export function mapClaudeCommands(
  initCommands?: Row[],
  systemSlash?: unknown,
  systemSkills?: unknown,
): NativeCommand[] {
  const skillInfo = new Map<string, { name: string; description?: string }>()
  if (Array.isArray(systemSkills)) {
    for (const raw of systemSkills) {
      if (typeof raw === 'string') {
        const name = raw.replace(/^\//, '').trim()
        if (name) skillInfo.set(name.toLowerCase(), { name })
      } else if (raw && typeof raw === 'object' && typeof (raw as Row).name === 'string') {
        const name = String((raw as Row).name).replace(/^\//, '').trim()
        const desc = typeof (raw as Row).description === 'string' && (raw as Row).description.trim() ? (raw as Row).description.trim() : undefined
        if (name) skillInfo.set(name.toLowerCase(), { name, description: desc })
      }
    }
  }

  const byName = new Map<string, NativeCommand>()
  for (const raw of Array.isArray(initCommands) ? initCommands : []) {
    if (!raw || typeof raw !== 'object') continue
    const name = typeof raw.name === 'string' ? raw.name.replace(/^\//, '').trim() : ''
    if (!name) continue
    const lower = name.toLowerCase()
    const isSkill = raw.kind === 'skill' || raw.source === 'skill' || (skillInfo.has(lower) && raw.builtin !== true)
    const kind: 'command' | 'skill' = isSkill ? 'skill' : 'command'
    const description =
      (typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined) ??
      skillInfo.get(lower)?.description
    const rawHint = raw.argumentHint ?? raw.argument_hint
    const argumentHint = typeof rawHint === 'string' && rawHint.trim() ? rawHint.trim() : undefined
    const scope = raw.builtin === true ? 'builtin' : typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim() : undefined
    const aliases = Array.isArray(raw.aliases) ? raw.aliases.filter((a: unknown): a is string => typeof a === 'string' && a.trim().length > 0) : []
    byName.set(lower, {
      id: `claude:${name}`,
      name,
      trigger: '/',
      kind,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      source: 'claude-init',
      ...(scope ? { scope } : {}),
      acceptsArgs: Boolean(argumentHint) || kind === 'skill',
      multiSelect: kind === 'skill',
      ...(aliases.length ? { meta: { aliases } } : {}),
    })
  }

  for (const [lower, info] of skillInfo) {
    const existing = byName.get(lower)
    if (existing) {
      if (existing.scope !== 'builtin') {
        existing.kind = 'skill'
        existing.multiSelect = true
        existing.acceptsArgs = true
      }
      if (!existing.description && info.description) existing.description = info.description
      continue
    }
    byName.set(lower, {
      id: `claude:skill:${info.name}`,
      name: info.name,
      trigger: '/',
      kind: 'skill',
      ...(info.description ? { description: info.description } : {}),
      source: 'claude-init',
      acceptsArgs: true,
      multiSelect: true,
    })
  }

  if (Array.isArray(systemSlash)) {
    for (const raw of systemSlash) {
      if (typeof raw !== 'string') continue
      const name = raw.replace(/^\//, '').trim()
      if (!name) continue
      const lower = name.toLowerCase()
      if (byName.has(lower)) continue
      const kind: 'command' | 'skill' = skillInfo.has(lower) ? 'skill' : 'command'
      byName.set(lower, {
        id: `claude:${name}`,
        name,
        trigger: '/',
        kind,
        source: 'claude-init',
        multiSelect: kind === 'skill',
      })
    }
  }

  return [...byName.values()]
}

function extractLocalCommandStdout(raw: string): string | undefined {
  if (!raw || !raw.includes('<local-command-stdout>')) return undefined
  const chunks: string[] = []
  const re = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const body = stripVTControlCharacters(m[1] ?? '').trim()
    if (body) chunks.push(body)
  }
  return chunks.length ? chunks.join('\n\n') : undefined
}

function unwrapLocalCommandStdout(raw: string): string {
  if (!raw.includes('<local-command-stdout>')) return raw
  return raw.replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi, (_m, inner: string) =>
    stripVTControlCharacters(inner).trim(),
  ).trim()
}

export function buildClaudeCatalogControls(helpText: string, initModels?: Row[]): Control[] {
  const out: Control[] = [], modes = choices(helpText, 'permission-mode')
  if (modes.length) out.push({ id: 'mode', label: '权限模式', category: 'permission', scope: 'session', source: 'catalog', options: modes.map((o) => (o.id === 'bypassPermissions' || o.id === 'dontAsk' ? { ...o, risky: true } : o)) })
  const mappedModels = Array.isArray(initModels) ? mapClaudeModelOptions(initModels) : []
  if (mappedModels.length) out.push({ id: 'model', label: '模型', category: 'model', scope: 'session', source: 'catalog', options: mappedModels })
  const declared = mappedModels.filter((m) => Array.isArray(m.meta?.efforts))
  const efforts = declared.length ? menuOrder([...new Map(declared.flatMap((m) => m.meta!.efforts!).map((e) => [e.id, e])).values()]) : menuOrder(choices(helpText, 'effort'))
  if (efforts.length) out.push({ id: 'effort', label: '推理强度', category: 'effort', scope: 'launch', source: 'catalog', options: efforts })
  return out
}

const mergeSpawnEnv = (base?: NodeJS.ProcessEnv, extra?: Record<string, string>): NodeJS.ProcessEnv | undefined =>
  !base && (!extra || !Object.keys(extra).length) ? undefined : { ...process.env, ...(base ?? {}), ...(extra ?? {}) }

export function parseClaudeStatus(output: string, exit: number | null): Partial<DiscoverResult> {
  const text = stripVTControlCharacters(output).trim()
  if (!text) return {}
  let data: unknown
  try { data = JSON.parse(text) } catch { return {} }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const row = data as Row
  const rawPlan = typeof (row.subscriptionType ?? row.plan) === 'string' ? String(row.subscriptionType ?? row.plan).trim() : ''
  const plan = rawPlan ? (PLAN_NAMES[rawPlan.toLowerCase()] ?? rawPlan) : undefined
  if (row.loggedIn === false) return plan ? { login: false, plan } : { login: false }
  if (row.loggedIn === true && exit === 0) {
    if (row.authMethod !== 'claude.ai' || typeof row.orgId !== 'string' || !row.orgId.trim()) return plan ? { login: true, plan } : { login: true }
    const profile = profileFromEmail('claude', row.email, row.orgId.trim())
    return plan ? { ...profile, plan } : profile
  }
  return {}
}

export function normalizeClaudeUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Row, u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : obj) as Row
  const input = nonNeg(u.input_tokens ?? u.inputTokens ?? u.input)
  const output = nonNeg(u.output_tokens ?? u.outputTokens ?? u.output)
  const cached = nonNeg(u.cache_read_input_tokens ?? u.cachedInputTokens ?? u.cached)
  const written = nonNeg(u.cache_creation_input_tokens ?? u.written)
  const cost = nonNeg(obj.total_cost_usd ?? obj.cost ?? u.total_cost_usd ?? u.cost)
  const durationMs = nonNeg(obj.duration_ms ?? obj.durationMs ?? u.duration_ms ?? u.durationMs)
  const window = typeof (obj.window ?? u.window) === 'string' ? String(obj.window ?? u.window) : undefined
  if (input === undefined && output === undefined && cached === undefined && written === undefined) return undefined
  return {
    input: input ?? 0, output: output ?? 0,
    ...(cached !== undefined ? { cached } : {}), ...(written !== undefined ? { written } : {}),
    ...(cost !== undefined ? { cost } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
    ...(window !== undefined ? { window } : {}),
  }
}

function runProbe(command: string, prefix: string[] | undefined, env: NodeJS.ProcessEnv | undefined, args: string[], signal: AbortSignal, cwd = tmpdir()) {
  const target = resolveSpawn(command, [...(prefix ?? []), ...args])
  return new Promise<{ stdout: string; stderr: string; exit: number | null }>((done) => {
    const child = execFile(
      target.file, target.args,
      { cwd, env: mergeSpawnEnv(env), signal, windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments, encoding: 'utf8', maxBuffer: 65536 },
      (err, stdout, stderr) => done({ stdout: stdout || '', stderr: stderr || '', exit: !err ? 0 : typeof err.code === 'number' ? err.code : null }),
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

async function probeHelp(cfg: NativeConfig): Promise<string> {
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
  const args = [...baseArgs, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio']
  if (/(?:^|\s)--no-session-persistence(?:\s|,|=|$)/m.test(helpText) && !hasFlag('--no-session-persistence')) args.push('--no-session-persistence')
  if (/(?:^|\s)--strict-mcp-config(?:\s|,|=|$)/m.test(helpText) && !hasFlag('--strict-mcp-config') && !hasFlag('--mcp-config')) args.push('--strict-mcp-config')

  const target = resolveSpawn(installed.command, args)
  const child = spawn(target.file, target.args, { cwd: cwd || tmpdir(), env: mergeSpawnEnv(installed.env), windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments, stdio: 'pipe' })
  const requestId = randomUUID(), done = Promise.withResolvers<{ models?: Row[]; commands?: Row[]; error?: string }>()
  let stdoutBytes = 0, stderrTail = '', settled = false
  const finish = (res: { models?: Row[]; commands?: Row[]; error?: string }) => { if (!settled) { settled = true; done.resolve(res) } }
  const onAbort = () => finish({ error: 'Claude initialize 探测超时' })
  probeSignal.addEventListener('abort', onAbort, { once: true })
  child.stderr.on('data', (c: Buffer | string) => { stderrTail = (stderrTail + c.toString()).slice(-1024) })
  child.stdout.on('data', (c: Buffer | string) => {
    stdoutBytes += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c)
    if (stdoutBytes > MAX_PROBE_STDOUT_BYTES) finish({ error: 'Claude initialize 输出超出上限' })
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    if (settled) return
    let e: Row
    try { e = JSON.parse(line) } catch { return }
    if (e?.type === 'control_response' && e.response?.request_id === requestId) {
      finish(e.response.subtype === 'success'
        ? {
            models: Array.isArray(e.response.response?.models) ? (e.response.response.models as Row[]) : [],
            commands: Array.isArray(e.response.response?.commands) ? (e.response.response.commands as Row[]) : [],
          }
        : { error: typeof e.response.error === 'string' ? e.response.error : 'Claude initialize 被拒绝' })
    }
  })
  child.on('error', (err) => finish({ error: err.message }))
  child.stdin.on('error', () => {})
  child.once('close', (code) => finish({ error: stripVTControlCharacters(stderrTail).trim().slice(-200) || `Claude initialize 退出 (${code ?? 'signal'})` }))

  try {
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } })}\n`)
    return await done.promise
  } finally {
    probeSignal.removeEventListener('abort', onAbort); lines.close()
    try { child.stdin.end() } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { if (child.exitCode === null && child.signalCode === null) child.kill() })
      else child.kill()
    }
    await new Promise<void>((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r()
      const t = setTimeout(r, 1000)
      child.once('close', () => { clearTimeout(t); r() })
    })
  }
}

async function probeClaudeControlsDetailed(
  installed: InstalledDriver,
  cwd?: string,
  signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS),
): Promise<{ controls: Control[]; commands?: NativeCommand[]; probeStatus?: ProbeStatus; probeError?: string }> {
  const helpText = await probeHelp({ command: installed.command, args: installed.args, env: installed.env, cwd: cwd || tmpdir(), signal })
  const init = await probeClaudeInitialize(installed, helpText, signal, cwd).catch((err) => ({ models: undefined, commands: undefined, error: err instanceof Error ? err.message.slice(0, 200) : 'Claude initialize 探测失败' }))
  const controls = buildClaudeCatalogControls(helpText, init.models)
  const commands = mapClaudeCommands(init.commands)
  if (init.models?.length) return { controls, ...(commands.length ? { commands } : {}), probeStatus: 'ok' }
  if (controls.length) return { controls, ...(commands.length ? { commands } : {}), probeStatus: 'provisional', ...(init.error ? { probeError: init.error } : {}) }
  return { controls: [], ...(commands.length ? { commands } : {}), probeStatus: 'failed', probeError: init.error || 'Claude 选项探测失败' }
}

const probeClaudeControls = async (installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS)) =>
  (await probeClaudeControlsDetailed(installed, cwd, signal)).controls

async function probeClaudeCommands(
  installed: InstalledDriver,
  cwd?: string,
  signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS),
): Promise<NativeCommand[]> {
  const helpText = await probeHelp({ command: installed.command, args: installed.args, env: installed.env, cwd: cwd || tmpdir(), signal })
  const init = await probeClaudeInitialize(installed, helpText, signal, cwd).catch(() => ({ commands: undefined }))
  return mapClaudeCommands(init.commands)
}

async function discoverClaude(installed: InstalledDriver): Promise<DiscoverResult> {
  const canSignIn = Boolean(claudeAdapter.signInArgs?.(installed)), signal = AbortSignal.timeout(CLAUDE_PROBE_TIMEOUT_MS), probeCwd = probeCwdOf(installed) || tmpdir()
  const ver = await runProbe(installed.command, installed.args, installed.env, ['--version'], signal)
  if (ver.exit !== 0) { const note = stripVTControlCharacters(ver.stderr || ver.stdout).trim().slice(-500); return note ? { available: false, canSignIn, note } : { available: false, canSignIn } }
  const version = /\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(`${ver.stdout}\n${ver.stderr}`)?.[1]
  const controlsPromise = probeClaudeControlsDetailed(installed, probeCwd, signal).catch((err) => ({ controls: [] as Control[], commands: undefined as NativeCommand[] | undefined, probeStatus: 'failed' as const, probeError: err instanceof Error ? err.message.slice(0, 200) : 'Claude 选项探测失败' }))
  const result: DiscoverResult = { available: true, canSignIn, ...(version ? { version } : {}) }
  const applyControls = (p: { controls: Control[]; commands?: NativeCommand[]; probeStatus?: ProbeStatus; probeError?: string }) => {
    if (p.controls.length) result.controls = p.controls
    if (p.commands?.length) result.commands = p.commands
    if (p.probeStatus) result.probeStatus = p.probeStatus
    if (p.probeError) result.probeError = p.probeError
  }
  if (installed.gateway) { applyControls(await controlsPromise); return { ...result, account: installed.gateway.id ?? installed.gateway.origin } }
  if (installed.args?.some((arg) => PROFILE_FLAG_RE.test(arg))) { applyControls(await controlsPromise); return result }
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

function configureClaudeGateway(installed: InstalledDriver, gateway: GatewaySpec): InstalledDriver {
  const origin = sanitizeGatewayUrl(gateway.origin)
  const api = gateway.api || 'anthropic-messages'
  ensure(api === 'anthropic-messages', '工具与网关协议不匹配')
  if (gateway.model !== undefined) ensure(typeof gateway.model === 'string' && /^[\w:/.-]+$/.test(gateway.model), '模型名称无效')
  const existing = installed.env?.ANTHROPIC_BASE_URL
  ensure(!existing || sanitizeGatewayUrl(existing) === origin, '原生网关地址与本机登记不一致')

  const env: NodeJS.ProcessEnv = { ...(installed.env ?? {}), ANTHROPIC_BASE_URL: origin }
  if (gateway.model) env.ANTHROPIC_MODEL = gateway.model
  const { identity: _i, login: _l, ...rest } = installed
  const normalized: GatewaySpec = {
    ...(gateway.id ? { id: gateway.id } : {}), origin, api,
    ...(gateway.model ? { model: gateway.model } : {}), ...(gateway.key ? { key: gateway.key } : {}),
  }
  return { ...rest, gateway: normalized, account: normalized.id ?? origin, env }
}

function claudeConfigRoot(installed: InstalledDriver): string {
  const env = installed.env ?? {}
  const explicit = env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR
  if (explicit) return resolve(explicit)
  const home = env.HOME ?? env.USERPROFILE ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  return resolve(join(home, '.claude'))
}

const sameWorkspace = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

async function projectDirsForCwd(projectsRoot: string, cwd?: string): Promise<string[]> {
  if (!cwd) {
    return (await readdir(projectsRoot, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory()).map((e) => join(projectsRoot, e.name))
  }
  const variants = new Set<string>([cwd, resolve(cwd)])
  const real = await realpath(cwd).catch(() => undefined)
  if (real) variants.add(real)
  const dirs: string[] = [], seen = new Set<string>()
  for (const variant of variants) {
    const encoded = variant.replace(/[^a-zA-Z0-9]/g, '-')
    if (seen.has(encoded)) continue
    seen.add(encoded)
    const dir = join(projectsRoot, encoded)
    if ((await lstat(dir).catch(() => null))?.isDirectory()) dirs.push(dir)
  }
  return dirs
}

const extractText = (content: unknown): string =>
  typeof content === 'string' ? content : !Array.isArray(content) ? '' :
    content.filter((p) => p?.type === 'text' && typeof p.text === 'string' && p.text).map((p) => p.text).join('\n\n')

const parseTs = (v: unknown): number | undefined => {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(ms) ? ms : undefined
}

function parseTranscriptJsonl(text: string, expectedCwd?: string, eof = true) {
  const rawLines = text.split(/\r?\n/), end = eof ? rawLines.length : Math.max(0, rawLines.length - 1)
  const turnsOut: ThreadPreviewTurn[] = []
  let cwd: string | undefined, customTitle: string | undefined, createdAt: number | undefined, updatedAt: number | undefined
  let pendingUser = false, truncated = false, lastMsgId: string | undefined, lastIdx = -1

  for (let i = 0; i < end; i++) {
    const line = rawLines[i].trim()
    if (!line) continue
    let row: Row
    try { row = JSON.parse(line) } catch { if (eof && i === rawLines.length - 1) truncated = true; continue }
    if (!row || typeof row !== 'object') continue
    if (typeof row.cwd === 'string' && isAbsolute(row.cwd)) {
      if (expectedCwd && !sameWorkspace(expectedCwd, row.cwd)) return null
      cwd ??= row.cwd
    }
    const ts = parseTs(row.timestamp)
    if (ts !== undefined) { createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts); updatedAt = updatedAt === undefined ? ts : Math.max(updatedAt, ts) }
    if (row.type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) { customTitle = row.customTitle.trim(); continue }
    if (row.type === 'summary' && typeof row.summary === 'string' && row.summary.trim() && !customTitle) { customTitle = row.summary.trim(); continue }
    if (row.type !== 'user' && row.type !== 'assistant') continue
    if (row.isMeta || row.isSidechain || row.isCompactSummary || row.toolUseResult || row.sourceToolAssistantUUID || row.isApiErrorMessage || row.message?.model === '<synthetic>') continue
    if (row.message?.role && row.message.role !== row.type) continue
    const content = row.message?.content
    if (row.type === 'user' && Array.isArray(content) && content.every((p) => p?.type === 'tool_result')) continue
    const body = extractText(content).trim()
    if (!body || INTERNAL_TAG_RE.test(body)) { if (row.type === 'assistant' && row.message?.stop_reason === 'tool_use') pendingUser = true; continue }
    if (row.type === 'user') {
      turnsOut.push({ id: typeof row.uuid === 'string' ? row.uuid : `u-${turnsOut.length}`, role: 'user', text: body, ...(ts !== undefined ? { at: ts } : {}) })
      lastMsgId = undefined; lastIdx = turnsOut.length - 1; pendingUser = !row.interruptedByCancel
    } else {
      const msgId = typeof row.message?.id === 'string' ? row.message.id : undefined, stop = row.message?.stop_reason
      const state = row.interruptedByCancel ? 'interrupted' : stop === 'end_turn' ? 'completed' : stop === 'tool_use' ? 'running' : undefined
      if (msgId && msgId === lastMsgId && lastIdx >= 0 && turnsOut[lastIdx].role === 'assistant') {
        const prev = turnsOut[lastIdx]
        if (body !== prev.text) prev.text = body.startsWith(prev.text) ? body : `${prev.text}\n\n${body}`
        if (ts !== undefined) prev.at = ts
        if (state) prev.state = state
      } else {
        turnsOut.push({ id: typeof row.uuid === 'string' ? row.uuid : msgId ?? `a-${turnsOut.length}`, role: 'assistant', text: body, ...(ts !== undefined ? { at: ts } : {}), ...(state ? { state } : {}) })
        lastMsgId = msgId; lastIdx = turnsOut.length - 1
      }
      pendingUser = stop === 'tool_use'
    }
  }
  const firstUser = turnsOut.find((t) => t.role === 'user')?.text
  return { cwd: cwd ?? expectedCwd, title: customTitle ?? firstUser?.split(/\r?\n/)[0].trim().slice(0, 120), createdAt, updatedAt, active: pendingUser || truncated, turns: turnsOut }
}

async function readBoundedFile(path: string, maxBytes: number) {
  const st = await lstat(path).catch(() => null)
  if (!st?.isFile() || st.size > MAX_JSONL_BYTES) return null
  const fh = await openFile(path, 'r')
  try {
    const len = Math.min(st.size, maxBytes), buf = Buffer.alloc(len)
    let off = 0
    while (off < len) { const { bytesRead } = await fh.read(buf, off, len - off, off); if (!bytesRead) break; off += bytesRead }
    return { text: buf.subarray(0, off).toString('utf8'), mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, eof: off >= st.size }
  } finally { await fh.close() }
}

async function listClaudeThreads(installed: InstalledDriver, cwd?: string, limit = 50): Promise<ThreadSummary[]> {
  const candidates: Array<{ id: string; file: string; mtimeMs: number }> = []
  for (const dir of await projectDirsForCwd(join(claudeConfigRoot(installed), 'projects'), cwd)) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const id = entry.name.slice(0, -6)
      if (!THREAD_ID_RE.test(id)) continue
      const file = join(dir, entry.name), st = await lstat(file).catch(() => null)
      if (st?.isFile()) candidates.push({ id, file, mtimeMs: st.mtimeMs })
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const cap = Math.max(1, Math.min(limit, 200)), out: ThreadSummary[] = [], seen = new Set<string>()
  for (const item of candidates) {
    if (out.length >= cap) break
    if (seen.has(item.id)) continue
    const raw = await readBoundedFile(item.file, SUMMARY_BYTES).catch(() => null)
    const parsed = raw ? parseTranscriptJsonl(raw.text, cwd, raw.eof) : null
    if (!raw || !parsed) continue
    seen.add(item.id)
    out.push({
      id: item.id, cwd: parsed.cwd, title: parsed.title,
      updatedAt: Math.max(Math.round(raw.mtimeMs), parsed.updatedAt ?? 0),
      createdAt: parsed.createdAt ?? Math.round(raw.birthtimeMs || raw.mtimeMs),
      active: parsed.active, turnCount: parsed.turns.length, source: 'claude-jsonl',
    })
  }
  return out
}

async function previewClaudeThread(installed: InstalledDriver, threadId: string, cwd?: string, limit = 50): Promise<ThreadPreview | null> {
  if (!THREAD_ID_RE.test(threadId)) return null
  for (const dir of await projectDirsForCwd(join(claudeConfigRoot(installed), 'projects'), cwd)) {
    const raw = await readBoundedFile(join(dir, `${threadId}.jsonl`), MAX_JSONL_BYTES).catch(() => null)
    const parsed = raw ? parseTranscriptJsonl(raw.text, cwd, raw.eof) : null
    if (!parsed) continue
    const totalTurns = parsed.turns.length, cap = Math.max(1, Math.min(limit, 500))
    return { id: threadId, cwd: parsed.cwd, title: parsed.title, active: parsed.active, turns: totalTurns > cap ? parsed.turns.slice(-cap) : parsed.turns, totalTurns }
  }
  return null
}

function formatSuggestionOption(s: Row, index: number): Option {
  const dest = typeof s.destination === 'string' ? DEST_LABELS[s.destination] ?? s.destination : ''
  const tag = dest ? `（${dest}）` : ''
  let label = typeof s.label === 'string' && s.label.trim() ? s.label.trim() : ''
  let description = typeof s.description === 'string' ? s.description : undefined
  if (!label) {
    if (s.type === 'setMode' && typeof s.mode === 'string') { label = `切换到 ${s.mode} 模式${tag}`; description ??= `设置权限模式为 ${s.mode}` }
    else if ((s.type === 'addRules' || s.type === 'replaceRules') && Array.isArray(s.rules) && s.rules.length) {
      const text = s.rules.map((r: Row) => (r?.ruleContent ? `${r.toolName}(${r.ruleContent})` : r?.toolName)).filter(Boolean).join(', ')
      label = `允许${tag}${text ? `：${text}` : ''}`; description ??= text || undefined
    } else if (s.type === 'addDirectories' && Array.isArray(s.directories) && s.directories.length) {
      const dirs = s.directories.filter((d: unknown) => typeof d === 'string').join(', ')
      label = `允许目录${tag}${dirs ? `：${dirs}` : ''}`; description ??= dirs || undefined
    } else label = `应用建议${tag}：${typeof s.type === 'string' ? s.type : 'permission'}`
  }
  const risky = (s.type === 'setMode' && ['bypassPermissions', 'dontAsk'].includes(String(s.mode))) || s.destination === 'userSettings'
  return { id: `allow_suggestion_${index}`, label, ...(description ? { description } : {}), ...(risky ? { risky: true } : {}) }
}

function buildMcpConfig(mcp: McpServerConfig[]) {
  const secretEnv: Record<string, string> = {}, servers: Record<string, Row> = {}
  for (let i = 0; i < mcp.length; i++) {
    const { name, command, args, env } = mcp[i], safeEnv: Record<string, string> = {}
    for (const [key, val] of Object.entries(env ?? {})) {
      if (SECRET_ENV_RE.test(key)) {
        const ref = key in secretEnv && secretEnv[key] !== val ? `TYCHO_MCP_SECRET_${i}_${key}` : key
        secretEnv[ref] = val; safeEnv[key] = `\${${ref}}`
      } else safeEnv[key] = val
    }
    servers[name] = { type: 'stdio', command, args, env: safeEnv }
  }
  return { servers, secretEnv }
}

export const open: Open = async (cfg: NativeConfig, emit) => {
  const helpText = await probeHelp(cfg)
  const modes = choices(helpText, 'permission-mode')
  const actor = turns(emit)
  let thread = cfg.thread, launched = '', closed = false, cancelling = false, rpcExited = false
  let partial = '', blocks: string[] = [], lastMsgId: string | undefined, lastMsgText = ''
  let actualMode: string | undefined, actualModel: string | undefined, actualEffort: string | undefined
  let appliedMode: string | undefined, appliedModel: string | undefined, appliedEffort: string | undefined
  let models: Row[] = [], initCommands: Row[] = [], systemSlash: unknown, systemSkills: unknown
  let expectingSessionRotation = false, compactedInTurn = false, localCommandOutputs: string[] = []
  let current: Record<string, string> = {}, mcpSecretEnv: Record<string, string> = {}
  let rpc: ReturnType<typeof pipe> | undefined, lastRpc: ReturnType<typeof pipe> | undefined
  let done = Promise.withResolvers<Row>()
  const pending = new Map<string, PromiseWithResolvers<Row>>()

  const temp = cfg.mcp?.length ? await mkdtemp(join(tmpdir(), 'tycho-mcp-')) : undefined
  const configFile = temp ? join(temp, 'servers.json') : undefined
  const cleanupTempSync = () => { if (temp) try { rmSync(temp, { recursive: true, force: true }) } catch {} }
  if (temp) { process.once('exit', cleanupTempSync); cfg.signal.addEventListener('abort', cleanupTempSync, { once: true }) }

  function controls() {
    const all: Control[] = []
    if (modes.length) {
      all.push({
        id: 'mode', label: '权限模式', category: 'permission', scope: 'session',
        source: actualMode ? 'session' : 'cli', current: current.mode ?? actualMode, actual: actualMode,
        options: modes.map((o) => (o.id === 'bypassPermissions' || o.id === 'dontAsk' ? { ...o, risky: true } : o)),
      })
    }
    const model = current.model ?? actualModel ?? models[0]?.value
    if (models.length) {
      all.push({
        id: 'model', label: '模型', category: 'model', scope: 'session', source: 'session', current: model, actual: actualModel,
        options: mapClaudeModelOptions(models),
      })
    }
    const selected = models.find((v) => v.value === model)
    const efforts = selected?.supportsEffort === false
      ? []
      : Array.isArray(selected?.supportedEffortLevels)
        ? selected.supportedEffortLevels.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0).map((id: string) => ({ id, label: id }))
        : choices(helpText, 'effort')
    if (efforts.length) {
      all.push({
        id: 'effort', label: '推理强度', category: 'effort', scope: 'launch',
        source: selected?.supportedEffortLevels ? 'session' : 'cli',
        current: current.effort, actual: actualEffort ?? appliedEffort, options: menuOrder(efforts),
      })
    }
    emit({ type: 'controls', thread, controls: all })
  }

  function publishCommands() {
    const commands = mapClaudeCommands(initCommands, systemSlash, systemSkills)
    if (commands.length) emit({ type: 'commands', thread, commands })
  }

  function request(subtype: string, payload?: Row) {
    const id = randomUUID(), wait = Promise.withResolvers<Row>()
    const timer = setTimeout(() => wait.reject(Error('Claude 未确认 ' + subtype)), 30000)
    pending.set(id, wait)
    try { rpc!.write({ type: 'control_request', request_id: id, request: { subtype, ...(payload ?? {}) } }) } catch (e) { wait.reject(e) }
    return wait.promise.finally(() => { clearTimeout(timer); pending.delete(id) })
  }

  const reply = (id: string, response: Row) => rpc!.write({ type: 'control_response', response: { request_id: id, ...response } })

  function permit(id: string, req: Row) {
    if (!actor.active || req?.subtype !== 'can_use_tool') return reply(id, { subtype: 'error', error: 'Unsupported control request' })
    actor.start()
    const { tool_name: tool, input, tool_use_id: toolUseID } = req
    const questions = tool === 'AskUserQuestion' ? input?.questions : undefined
    const suggestions: Row[] = Array.isArray(req.permission_suggestions)
      ? req.permission_suggestions.filter((s: unknown): s is Row => Boolean(s && typeof s === 'object')) : []
    const options: Option[] = questions
      ? [{ id: 'answer', label: '回答' }, { id: 'deny', label: '取消' }]
      : [{ id: 'allow', label: '允许这一次' }, ...suggestions.map(formatSuggestionOption), { id: 'deny', label: '拒绝' }]
    const detail: Row = { tool, input, questions, reason: req.decision_reason, ...(suggestions.length ? { permission_suggestions: suggestions } : {}) }
    actor.ask(id, questions ? '需要你的回答' : tool, detail, options, (choice, value) => {
      if (choice === 'deny') return reply(id, { subtype: 'success', response: { behavior: 'deny', message: 'User declined', toolUseID } })
      if (choice.startsWith('allow_suggestion_')) {
        const picked = suggestions[Number(choice.slice('allow_suggestion_'.length))]
        if (!picked) throw Error('申请或选项已失效')
        reply(id, { subtype: 'success', response: { behavior: 'allow', updatedInput: input, updatedPermissions: [picked], toolUseID } })
        if (picked.type === 'setMode' && typeof picked.mode === 'string') {
          actualMode = appliedMode = picked.mode; current = { ...current, mode: picked.mode }
          launched = JSON.stringify([appliedMode, appliedModel, appliedEffort]); controls()
        }
        return
      }
      let updatedInput = input
      if (questions) {
        const answers = Object.fromEntries(questions.map((q: Row, i: number) => {
          const res = Array.isArray(value) ? value[i] : (value as Row)?.[q.id || q.question]
          const ans = q.multiSelect && Array.isArray(res) && res.every((v) => typeof v === 'string') ? res.join(', ') : res
          if (typeof ans !== 'string' || !ans.trim()) throw Error('请填写回答')
          return [q.question, ans]
        }))
        updatedInput = { ...input, answers }
      }
      reply(id, { subtype: 'success', response: { behavior: 'allow', updatedInput, toolUseID } })
    })
  }

  function receive(e: Row) {
    if (e.type === 'control_response') {
      const r = e.response, wait = pending.get(r?.request_id)
      if (r?.subtype === 'success') wait?.resolve(r.response ?? {})
      else wait?.reject(Error(r?.error ?? '原生控制请求未完成'))
      return
    }
    if (e.type === 'control_request') return permit(e.request_id, e.request)
    if (e.type === 'control_cancel_request') return actor.forget(e.request_id)
    if (e.session_id && thread && thread !== e.session_id) {
      if (expectingSessionRotation) {
        thread = e.session_id
        emit({ type: 'thread', thread })
      } else {
        throw Error('Claude 返回了其他会话')
      }
    } else if (e.session_id && !thread) {
      thread = e.session_id
      emit({ type: 'thread', thread })
    }
    if (e.type === 'system' && e.subtype === 'init') {
      if (typeof e.permissionMode === 'string') actualMode = e.permissionMode
      if (typeof e.model === 'string') actualModel = e.model
      if (typeof (e.effortLevel ?? e.effort) === 'string') actualEffort = e.effortLevel ?? e.effort
      controls()
      if (Array.isArray(e.slash_commands) || Array.isArray(e.skills)) {
        if (Array.isArray(e.slash_commands)) systemSlash = e.slash_commands
        if (Array.isArray(e.skills)) systemSkills = e.skills
        publishCommands()
      }
      return
    }
    if (e.type === 'system' && e.subtype === 'status') {
      const status = typeof e.status === 'string' ? e.status : ''
      if (actor.active && status) {
        actor.start()
        actor.post({
          type: 'progress',
          state: status,
          text: status === 'compacting' ? '正在压缩上下文…' : typeof e.message === 'string' && e.message ? e.message : status,
          detail: e,
        })
      }
      return
    }
    if (e.type === 'system' && e.subtype === 'compact_boundary') {
      compactedInTurn = true
      const meta = (e.compact_metadata && typeof e.compact_metadata === 'object' ? e.compact_metadata : undefined) as Row | undefined
      const pre = nonNeg(meta?.pre_tokens ?? meta?.preTokens)
      const post = nonNeg(meta?.post_tokens ?? meta?.postTokens)
      const summary =
        pre !== undefined && post !== undefined
          ? `已压缩上下文（${pre} → ${post} tokens）`
          : pre !== undefined
            ? `已压缩上下文（压缩前 ${pre} tokens）`
            : '已压缩上下文'
      if (actor.active) {
        actor.start()
        actor.post({ type: 'status', state: 'compacted', text: summary, detail: meta ?? e })
      } else {
        emit({ type: 'status', thread, state: 'compacted', text: summary, detail: meta ?? e })
      }
      return
    }
    if (e.type === 'system' && e.subtype === 'local_command_output') {
      const raw =
        typeof e.content === 'string'
          ? e.content
          : typeof e.output === 'string'
            ? e.output
            : typeof e.text === 'string'
              ? e.text
              : extractText(e.content)
      const cleaned = unwrapLocalCommandStdout(stripVTControlCharacters(raw)).trim()
      if (actor.active && cleaned) {
        actor.start()
        const sep = localCommandOutputs.length > 0 ? '\n\n' : ''
        localCommandOutputs.push(cleaned)
        actor.post({ type: 'delta', text: `${sep}${cleaned}` })
      }
      return
    }
    if (!actor.active) return
    if (e.type === 'stream_event') {
      actor.start()
      const piece = e.event?.delta
      if (piece?.type === 'text_delta' && typeof piece.text === 'string') {
        if (blocks.length > 0 && !partial) actor.post({ type: 'delta', text: '\n\n' })
        partial += piece.text; actor.post({ type: 'delta', text: piece.text })
      }
    } else if (e.type === 'assistant') {
      actor.start()
      const texts: string[] = []
      for (const part of e.message?.content ?? []) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
          const unwrapped = unwrapLocalCommandStdout(part.text)
          if (unwrapped) texts.push(unwrapped)
        }
        if (part.type === 'tool_use') actor.post({ type: 'progress', text: part.name, detail: part })
      }
      const blockText = texts.join('\n\n'), msgId = typeof e.message?.id === 'string' ? e.message.id : undefined
      let appended = ''
      if (blockText) {
        if (msgId && msgId === lastMsgId && blocks.length > 0) {
          if (blockText !== lastMsgText) {
            if (lastMsgText && blockText.startsWith(lastMsgText)) { appended = blockText.slice(lastMsgText.length); blocks[blocks.length - 1] = blockText }
            else { appended = blockText; blocks.push(blockText) }
            lastMsgText = blockText
          }
        } else { appended = blockText; blocks.push(blockText); lastMsgId = msgId; lastMsgText = blockText }
      }
      if (!partial && appended) actor.post({ type: 'delta', text: (blocks.length > 1 && appended === blockText ? '\n\n' : '') + appended })
      partial = ''
    } else if (e.type === 'user') {
      if (e.tool_use_result) {
        actor.post({ type: 'progress', detail: e.tool_use_result })
      } else {
        const stdout = extractLocalCommandStdout(extractText(e.message?.content ?? e.content))
        if (stdout) {
          actor.start()
          const sep = localCommandOutputs.length > 0 ? '\n\n' : ''
          localCommandOutputs.push(stdout)
          actor.post({ type: 'delta', text: `${sep}${stdout}` })
        }
      }
    } else if (e.type === 'result') done.resolve(e)
  }

  async function spawnSession(settings: Record<string, string>, tag: string) {
    const { mode: desired, model, effort } = settings
    if (rpc) await rpc.close()
    appliedMode = desired; appliedModel = model; appliedEffort = effort
    actualMode = actualModel = actualEffort = undefined; current = { ...settings }
    const args = [...(cfg.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio']
    if (configFile) args.push('--mcp-config', configFile)
    if (desired) args.push('--permission-mode', desired)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (thread) args.push('--resume', thread)

    const child = (rpc = lastRpc = pipe({ ...cfg, env: mergeSpawnEnv(cfg.env, mcpSecretEnv) }, args, receive))
    rpcExited = false
    child.done.then((reason) => {
      if (child !== rpc) return
      rpcExited = true; rpc = undefined
      for (const w of pending.values()) w.reject(reason)
      if (actor.active) cancelling ? done.resolve({ subtype: 'cancelled', _cancelledExit: true }) : done.reject(reason)
    })
    try {
      const info = await request('initialize')
      models = info.models ?? []
      initCommands = Array.isArray(info.commands) ? info.commands : []
      if (typeof info.permissionMode === 'string') actualMode = info.permissionMode
      if (typeof info.model === 'string') actualModel = info.model
      launched = tag; controls(); publishCommands()
    } catch (e) { await child.close(); throw e }
  }

  function resolveClaudeSettings(raw: Record<string, string>): Record<string, string> {
    const { readOnly, schedule: _schedule, ...rest } = raw
    const isReadOnly = readOnly === 'true' || readOnly === '1'
    if (isReadOnly || rest.mode === 'read-only') {
      const resolved = modes.length
        ? (modes.find((o) => o.id === 'read-only')?.id ?? modes.find((o) => o.id === 'plan')?.id)
        : 'plan'
      if (!resolved) throw Error('当前 Claude 会话不支持只读模式，拒绝降级为可写模式')
      rest.mode = resolved
    }
    return rest
  }

  async function connect(rawSettings: Record<string, string>) {
    const settings = resolveClaudeSettings(rawSettings)
    const { mode: desired, model, effort } = settings, tag = JSON.stringify([desired, model, effort])
    if (rpc && !rpcExited && tag === launched) return
    if (desired && modes.length && !modes.some((o) => o.id === desired)) throw Error('Claude 不支持此权限模式')
    const canUpdateLive = Boolean(rpc && !rpcExited) && effort === appliedEffort &&
      (desired === appliedMode || Boolean(desired)) && (model === appliedModel || Boolean(model))
    if (canUpdateLive) {
      try {
        if (desired !== appliedMode && desired) {
          const res = await request('set_permission_mode', { mode: desired })
          actualMode = typeof res.permissionMode === 'string' ? res.permissionMode : typeof res.mode === 'string' ? res.mode : desired
          appliedMode = desired
        }
        if (model !== appliedModel && model) {
          const res = await request('set_model', { model })
          actualModel = typeof res.model === 'string' ? res.model : model
          appliedModel = model
        }
        current = { ...settings }; launched = tag; controls(); return
      } catch { if (closed || cfg.signal.aborted) throw Error('会话已关闭') }
    }
    await spawnSession(settings, tag)
  }

  async function close() {
    closed = true
    process.off('exit', cleanupTempSync); cfg.signal.removeEventListener('abort', cleanupTempSync)
    const closing = new Set([rpc, lastRpc].filter((x): x is ReturnType<typeof pipe> => Boolean(x)))
    await Promise.allSettled([...closing].map((c) => c.close()))
    if (configFile && temp) { await rm(configFile, { force: true }).catch(() => {}); await rm(temp, { recursive: true, force: true }).catch(() => {}) }
  }

  try {
    if (configFile && cfg.mcp?.length) {
      const built = buildMcpConfig(cfg.mcp); mcpSecretEnv = built.secretEnv
      await writeFile(configFile, JSON.stringify({ mcpServers: built.servers }), { mode: 0o600, flag: 'wx' })
    }
    await connect(cfg.settings ?? {})
  } catch (e) { await close(); throw e }

  return {
    async send(input: Input) {
      if (closed || actor.active) throw Error('会话已关闭或仍在运行')
      await connect(input.settings ?? cfg.settings ?? {})
      const content: Row[] = [{ type: 'text', text: input.text }]
      for (const f of input.files ?? []) {
        const image = f.mime?.startsWith('image/')
        if (image || f.mime === 'application/pdf') {
          content.push({ type: image ? 'image' : 'document', source: { type: 'base64', media_type: f.mime, data: (await readFile(f.path)).toString('base64') } })
        } else content.push({ type: 'text', text: f.name + '\n' + f.path })
      }
      actor.begin(input.id)
      const cmdName = input.command?.name?.replace(/^\//, '').toLowerCase()
      const trimmedText = input.text.trim()
      expectingSessionRotation =
        cmdName === 'clear' || cmdName === 'reset' || /^\/(?:clear|reset)(?:\s|$)/i.test(trimmedText)
      compactedInTurn = false
      localCommandOutputs = []
      cancelling = false; partial = ''; blocks = []; lastMsgId = undefined; lastMsgText = ''
      done = Promise.withResolvers<Row>()
      const startedAt = Date.now()
      try {
        rpc!.write({ type: 'user', session_id: thread ?? '', parent_tool_use_id: null, message: { role: 'user', content } })
        const result = await done.promise
        actor.start()
        if (partial) { blocks.push(partial); partial = '' }
        const assembled = blocks.filter(Boolean).join('\n\n') || localCommandOutputs.filter(Boolean).join('\n\n')
        if (result._cancelledExit) { if (assembled) actor.post({ type: 'answer', text: assembled }); actor.finish('cancelled', { durationMs: Date.now() - startedAt }); return }
        const failure = Boolean(result.is_error || result.subtype !== 'success')
        const rawResText = typeof result.result === 'string' ? result.result : ''
        const resText = rawResText ? unwrapLocalCommandStdout(rawResText) : ''
        const detail = { usage: result.usage, cost: result.total_cost_usd, durationMs: nonNeg(result.duration_ms) ?? Date.now() - startedAt }
        if (failure && cancelling) { if (assembled) actor.post({ type: 'answer', text: assembled }); actor.finish('cancelled', detail); return }
        let text = failure ? (result.errors?.join('\n') || resText || assembled) : !assembled ? resText
          : !resText || blocks.at(-1) === resText || assembled.endsWith(resText) ? assembled
            : (resText === assembled || resText.startsWith(assembled)) ? resText : `${assembled}\n\n${resText}`
        if (!failure && !text) {
          if (compactedInTurn) text = '已压缩上下文。'
          else if (expectingSessionRotation) text = '已重置当前会话上下文。'
        }
        actor.post({ type: failure ? 'error' : 'answer', text })
        actor.finish(failure ? 'failed' : 'completed', detail)
      } finally { expectingSessionRotation = false; cancelling = false; actor.reset() }
    },
    async cancel() {
      if (!actor.active) return
      cancelling = true
      const currentRpc = rpc
      if (!currentRpc) return
      const reqPromise = request('interrupt')
      reqPromise.catch(() => {})
      try {
        await Promise.race([reqPromise, currentRpc.done.then(() => undefined)])
      } catch (err) {
        if (closed || !actor.active || rpc !== currentRpc || rpcExited) return
        const exitedNow = await Promise.race([currentRpc.done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 50))])
        if (exitedNow || !actor.active) return
        cancelling = false; throw err
      }
    },
    respond: actor.respond, close,
  }
}

export const claude: Open = open

export const claudeAdapter: HarnessAdapter = {
  id: 'claude', label: 'Claude Code', open, discover: discoverClaude,
  probeControls: (installed, cwd) => probeClaudeControls(installed, cwd),
  probeCommands: (installed, cwd) => probeClaudeCommands(installed, cwd),
  parseStatus: parseClaudeStatus,
  signInArgs: (installed) => (installed.gateway ? undefined : installed.loginArgs?.length ? [...installed.loginArgs] : ['auth', 'login']),
  configureGateway: configureClaudeGateway, listThreads: listClaudeThreads, previewThread: previewClaudeThread, normalizeUsage: normalizeClaudeUsage,
}
