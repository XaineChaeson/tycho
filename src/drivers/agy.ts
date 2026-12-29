import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { ensure, required } from '../contracts/errors.ts'
import type { Control, DiscoverResult, GatewaySpec, HarnessAdapter, Input, InstalledDriver, ManagedAuthRuntime, NativeCommand, Open, Option, ProbeStatus, ThreadPreview, ThreadSummary, Usage } from '../contracts/native.ts'
import { profileFromEmail } from '../modules/identity/discover.ts'
import { sanitizeGatewayUrl } from '../modules/identity/gateway.ts'
import { cliPrefix, extractSemver, listAcpSessions, normalizeAcpUsage, openACP, parseAvailableCommands, previewAcpSession, probeCli } from './acp.ts'
import { ancestorDirsToGitRoot, scanSkillFrontmatter, type SkillScanRoot } from './skill-frontmatter.ts'
import { help, menuOrder, pipe, probeCwdOf, secretsFromConfig, type Row } from './stdio.ts'

export const AGY_TURBO_FLAG = '--dangerously-skip-permissions'
export const AGY_TURBO_WARNING =
  'Turbo 会跳过大多数权限确认；仅在本人显式确认的交互式会话中生效，绝不继承到项目默认、定时任务、重试或只读模式，切回 Default/Plan 后立即退出。'

const INTERNAL_TURBO_KEYS = new Set(['confirmTurbo', 'turboConfirm', 'turbo_confirm', 'turboSession', 'confirm', 'trigger', 'origin', 'source', 'retry', 'schedule'])
const MAX_SEEN_TURN_IDS = 1000
const AGY_BUILTIN_PROBE_TIMEOUT_MS = 4_000
const AGY_BUILTIN_WAIT_MS = 3_000

const agyBuiltinCommandsCache = new Map<string, NativeCommand[]>()
const agyBuiltinCommandsInflight = new Map<string, Promise<NativeCommand[]>>()

export function clearAgyBuiltinCommandsCache(): void {
  agyBuiltinCommandsCache.clear()
  agyBuiltinCommandsInflight.clear()
}

export function buildAgyManagedLaunch(
  baseEnv: NodeJS.ProcessEnv | undefined,
  auth: ManagedAuthRuntime | undefined,
): { env: NodeJS.ProcessEnv | undefined; authenticateMethodId?: string } {
  if (!auth) return { env: baseEnv }
  const env: NodeJS.ProcessEnv = { ...process.env, ...(baseEnv ?? {}) }
  if (auth.providerUrl && auth.api === 'agy-gateway') {
    delete env.GEMINI_API_KEY
    delete env.GOOGLE_GEMINI_BASE_URL
    env.AGY_ACP_ENABLE_GATEWAY_AUTH = '1'
    env.AGY_LLM_GATEWAY_URL = auth.providerUrl
    env.AGY_LLM_GATEWAY_API_KEY = auth.secret
    if (auth.models?.length) env.AGY_LLM_GATEWAY_MODELS = auth.models.join(',')
    else delete env.AGY_LLM_GATEWAY_MODELS
    return { env }
  }
  delete env.AGY_ACP_ENABLE_GATEWAY_AUTH
  delete env.AGY_LLM_GATEWAY_URL
  delete env.AGY_LLM_GATEWAY_API_KEY
  delete env.AGY_LLM_GATEWAY_MODELS
  env.GEMINI_API_KEY = auth.secret
  if (auth.providerUrl) env.GOOGLE_GEMINI_BASE_URL = auth.providerUrl
  else delete env.GOOGLE_GEMINI_BASE_URL
  return { env, authenticateMethodId: 'gemini-api-key' }
}

function hasTurboSessionFlag(s: Record<string, string> | undefined): boolean {
  if (!s) return false
  return s.turboSession === 'true' || s.turboSession === '1'
}

function isAtLeast164(version: string | undefined): boolean {
  if (!version) return false
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(Number)
  return Number.isFinite(major) && (major > 1 || (major === 1 && (minor > 6 || (minor === 6 && patch >= 4))))
}

function stripTurboSettings(settings: Record<string, string> | undefined): Record<string, string> {
  if (!settings) return {}
  return Object.fromEntries(Object.entries(settings).filter(([k, v]) => !INTERNAL_TURBO_KEYS.has(k) && !(k === 'mode' && v === 'turbo')))
}

function hasExplicitTurboConfirm(s: Record<string, string> | undefined): boolean {
  if (!s) return false
  const flag = s.confirmTurbo ?? s.turboConfirm ?? s.turbo_confirm
  return flag === 'true' || flag === '1' || flag === 'yes' || s.confirm === 'turbo'
}

function isAutomatedOrRetry(input: Input, seen: Set<string>): boolean {
  if (seen.has(input.id) || /^(?:timer|schedule|cron|retry):/i.test(input.id)) return true
  const s = input.settings
  if (!s) return false
  if (s.retry === 'true' || s.retry === '1' || s.schedule === 'true' || s.schedule === '1') return true
  return ['schedule', 'timer', 'cron', 'retry', 'auto'].includes((s.trigger ?? s.origin ?? s.source ?? '').toLowerCase())
}

const resolveAcpArgs = (args: string[] | undefined): string[] => {
  const list = [...(args ?? [])]
  return list.includes('acp') ? list : [...list, 'acp', '--stdio']
}

const AGY_PROBE_DEADLINE_MS = 15_000
const AGY_SUBPROBE_TIMEOUT_MS = 12_000
const KNOWN_EFFORT_SUFFIX_RE = /^(.+)-(off|none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i
const KNOWN_EFFORT_PAREN_RE = /\s*\((off|none|minimal|low|medium|high|xhigh|extra\s*high|max|ultra|persistent)\)\s*$/i
const VALID_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/

const normToken = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

export function parseAgyModels(output: string): { models: Option[]; efforts: Option[] } {
  const rawRows: Array<{ id: string; label: string }> = [], seenRaw = new Set<string>()
  for (const rawLine of stripVTControlCharacters(output.replace(/^\uFEFF/, '')).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = line.includes('\t') ? line.split('\t').map((c) => c.trim()) : /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)\s{2,}(.+)$/.exec(line)?.slice(1).map((c) => c.trim())
    const id = cols?.[0] ?? '', label = cols?.[1] ?? ''
    if (!id || !VALID_MODEL_ID_RE.test(id) || seenRaw.has(id)) continue
    if ((id.toLowerCase() === 'id' || id.toLowerCase() === 'model') && /^(?:label|name|display\s*name)$/i.test(label)) continue
    seenRaw.add(id); rawRows.push({ id, label: label || id })
  }
  type BaseEntry = { id: string; label: string; efforts: Map<string, Option>; hasKnownEffort: boolean; firstPos: number }
  const bases = new Map<string, BaseEntry>(), deferred: Array<{ id: string; label: string; pos: number }> = []
  const ensureBase = (id: string, label: string, hasKnownEffort: boolean, pos: number): BaseEntry => {
    let e = bases.get(id)
    if (!e) { e = { id, label, efforts: new Map(), hasKnownEffort, firstPos: pos }; bases.set(id, e) }
    else if (hasKnownEffort) e.hasKnownEffort = true
    return e
  }
  for (let i = 0; i < rawRows.length; i++) {
    const { id, label } = rawRows[i]!, m = KNOWN_EFFORT_SUFFIX_RE.exec(id)
    if (!m) { deferred.push({ id, label, pos: i }); continue }
    const [, baseId, effortId] = m, paren = KNOWN_EFFORT_PAREN_RE.exec(label)
    const entry = ensureBase(baseId!, (paren ? label.slice(0, paren.index).trim() : label) || baseId!, true, i)
    if (!entry.efforts.has(effortId!)) entry.efforts.set(effortId!, { id: effortId!, label: paren?.[1]?.trim() || effortId! })
  }
  for (const row of deferred) {
    const suf = /^(.+)-([a-zA-Z0-9_]+)$/.exec(row.id), paren = /\s*\(([^()]+)\)\s*$/.exec(row.label), existing = suf ? bases.get(suf[1]!) : undefined
    if (existing?.hasKnownEffort && suf && paren && normToken(paren[1]!) === normToken(suf[2]!)) {
      if (!existing.efforts.has(suf[2]!)) existing.efforts.set(suf[2]!, { id: suf[2]!, label: paren[1]!.trim() })
    } else ensureBase(row.id, row.label, false, row.pos)
  }
  const allEfforts = new Map<string, Option>()
  const models: Option[] = [...bases.values()].sort((a, b) => a.firstPos - b.firstPos).map((entry) => {
    const efforts = menuOrder([...entry.efforts.values()])
    for (const opt of efforts) if (!allEfforts.has(opt.id)) allEfforts.set(opt.id, opt)
    return { id: entry.id, label: entry.label, meta: { efforts } }
  })
  return { models, efforts: menuOrder([...allEfforts.values()]) }
}

export function parseAgyUsageQuota(stdout: string): Record<string, unknown> | undefined {
  const clean = stripVTControlCharacters(stdout.replace(/^\uFEFF/, '')).trim()
  if (!clean) return undefined
  let parsed: any
  try { parsed = JSON.parse(clean) } catch {
    const s = clean.indexOf('{'), e = clean.lastIndexOf('}')
    if (s < 0 || e <= s) return undefined
    try { parsed = JSON.parse(clean.slice(s, e + 1)) } catch { return undefined }
  }
  const groups = parsed?.command?.data?.groups
  if (!Array.isArray(groups) || !groups.length) return undefined
  const rateLimitsByLimitId: Record<string, Record<string, unknown>> = {}
  groups.forEach((grp: any, gi: number) => {
    if (!grp || typeof grp !== 'object' || !Array.isArray(grp.buckets)) return
    const limitName = typeof grp.name === 'string' && grp.name.trim() ? grp.name.trim() : `Group ${gi + 1}`
    const limitId = limitName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `agy-${gi}`
    const entry: Record<string, unknown> = { limitId, limitName }
    for (const b of grp.buckets) {
      if (!b || typeof b !== 'object' || typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue
      const remainingPercent = Math.round(Math.max(0, Math.min(1, b.remaining_fraction)) * 100)
      const win = typeof b.window === 'string' ? b.window.toLowerCase() : ''
      const windowDurationMins = win === '5h' ? 300 : win === 'weekly' ? 10080 : undefined
      const slot = { ...(windowDurationMins !== undefined ? { windowDurationMins } : {}), remainingPercent, usedPercent: 100 - remainingPercent, ...(typeof b.reset_time === 'string' && b.reset_time ? { resetsAt: b.reset_time } : {}) }
      if (win === '5h' || (!entry.primary && win !== 'weekly')) entry.primary = slot
      else if (win === 'weekly' || !entry.secondary) entry.secondary = slot
    }
    if (entry.primary || entry.secondary) rateLimitsByLimitId[limitId] = entry
  })
  return Object.keys(rateLimitsByLimitId).length ? { rateLimitsByLimitId } : undefined
}

function parseAgyModeOptions(helpText: string): Option[] {
  const match = /^\s*--mode\b[^\n]*\(([^)\n]+)\)/m.exec(helpText)
  if (!match || !/[,|]/.test(match[1]!)) return []
  return match[1]!.replace(/^choices:/i, '').split(/[,|]/).map((s) => s.trim().replaceAll('"', '')).filter((s) => /^[a-zA-Z][\w-]*$/.test(s)).map((id) => ({ id, label: id }))
}

export function buildAgyCatalogControls(mainHelp: string, acpHelp: string, modelsOut = ''): Control[] {
  const controls: Control[] = [], parsed = modelsOut ? parseAgyModels(modelsOut) : { models: [], efforts: [] }
  if (parsed.models.length) controls.push({ id: 'model', label: '模型', category: 'model', scope: 'session', source: 'catalog', options: parsed.models })
  if (parsed.efforts.length) controls.push({ id: 'effort', label: '推理强度', category: 'effort', scope: 'session', source: 'catalog', options: parsed.efforts })
  const supportsTurbo = /^\s*--dangerously-skip-permissions(?:\s|$)/m.test(acpHelp)
  const supportsAcpDefault = /^\s*--stdio(?:\s|$)/m.test(acpHelp) || /^\s+acp\s+/m.test(mainHelp) || parsed.models.length > 0
  const parsedModes = [...parseAgyModeOptions(acpHelp), ...parseAgyModeOptions(mainHelp)]
  const seen = new Set<string>(), options: Option[] = []
  if (supportsAcpDefault && (parsedModes.length > 0 || supportsTurbo)) { seen.add('default'); options.push({ id: 'default', label: 'Default' }) }
  for (const opt of parsedModes) { if (!seen.has(opt.id)) { seen.add(opt.id); options.push(opt) } }
  if (supportsTurbo && !seen.has('turbo')) options.push({ id: 'turbo', label: 'Turbo', description: 'Antigravity 会跳过大多数权限确认，仅限单次显式确认开启，不会继承。', risky: true })
  if (options.length) controls.push({ id: 'mode', label: '权限模式', category: 'mode', scope: options.some((o) => o.id !== 'turbo') ? 'session' : 'launch', source: 'catalog', ...(supportsTurbo ? { requiresConfirm: true, warning: AGY_TURBO_WARNING } : {}), options })
  return controls
}

const boundedSubSignal = (parent: AbortSignal, ms: number) => AbortSignal.any([parent, AbortSignal.timeout(ms)])

async function probeAgyControlsDetailed(installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(AGY_PROBE_DEADLINE_MS)): Promise<{ controls: Control[]; probeStatus?: ProbeStatus; probeError?: string }> {
  const prefix = cliPrefix(installed.args)
  const [mainRes, acpRes, modelsRes] = await Promise.all([
    probeCli(installed.command, [...prefix, '--help'], installed.env, boundedSubSignal(signal, AGY_SUBPROBE_TIMEOUT_MS), cwd),
    probeCli(installed.command, [...prefix, 'acp', '--help'], installed.env, boundedSubSignal(signal, AGY_SUBPROBE_TIMEOUT_MS), cwd),
    probeCli(installed.command, [...prefix, 'models'], installed.env, boundedSubSignal(signal, AGY_SUBPROBE_TIMEOUT_MS), cwd),
  ])
  const mainHelp = mainRes.exit === 0 ? `${mainRes.out}\n${mainRes.err}` : ''
  const acpHelp = acpRes.exit === 0 ? `${acpRes.out}\n${acpRes.err}` : ''
  const controls = buildAgyCatalogControls(mainHelp, acpHelp, modelsRes.exit === 0 ? modelsRes.out : '')
  if (controls.some((c) => c.id === 'model' && c.options.length > 0)) return { controls, probeStatus: 'ok' }
  if (modelsRes.exit !== 0) return { controls, probeStatus: 'failed', probeError: stripVTControlCharacters(modelsRes.err || modelsRes.out).trim().slice(-200) || 'agy models 探测失败' }
  if (/^\s+models\s+/m.test(mainHelp)) return { controls, probeStatus: 'failed', probeError: 'agy models 未返回可解析的模型列表' }
  return { controls }
}

const probeAgyControls = async (installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(AGY_PROBE_DEADLINE_MS)) =>
  (await probeAgyControlsDetailed(installed, cwd, signal)).controls

function agyBinaryCacheKey(installed: InstalledDriver): string {
  let sig = installed.command
  try {
    const st = statSync(installed.command)
    sig += `:${Math.trunc(st.mtimeMs)}:${st.size}`
  } catch { /* resolved via PATH */ }
  return `${sig}\0${(installed.args ?? []).join('\0')}\0${installed.version ?? ''}`
}

function tagBuiltinCommands(commands: NativeCommand[]): NativeCommand[] {
  return commands.map((cmd) => (cmd.kind === 'skill' ? cmd : { ...cmd, scope: cmd.scope ?? 'builtin' }))
}

function mergeAgyCommands(builtins: NativeCommand[], fsCommands: NativeCommand[]): NativeCommand[] {
  if (!builtins.length) return fsCommands
  if (!fsCommands.length) return builtins
  const out: NativeCommand[] = []
  const seen = new Set<string>()
  for (const cmd of [...builtins, ...fsCommands]) {
    const key = cmd.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cmd)
  }
  return out
}

/**
 * Fast (~263ms) cold-start AGY built-in command discovery (`/swarm`, `/plan`, `/goal`, `/usage`, etc.).
 * Runs in an isolated temp HOME/USERPROFILE with relative `--app-data-dir antigravity-probe` and
 * unreachable dummy gateway auth — ZERO network I/O, ZERO real credentials, ZERO real-home `.db` leaks!
 */
export async function probeAgyBuiltinCommands(
  installed: InstalledDriver,
  opts?: { forceReload?: boolean; signal?: AbortSignal },
): Promise<NativeCommand[]> {
  const cacheKey = agyBinaryCacheKey(installed)
  if (!opts?.forceReload) {
    const cached = agyBuiltinCommandsCache.get(cacheKey)
    if (cached) return cached
    const inflight = agyBuiltinCommandsInflight.get(cacheKey)
    if (inflight) return inflight
  }

  const run = (async (): Promise<NativeCommand[]> => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tycho-agy-cmd-'))
    let cleaned = false
    const cleanupDir = () => {
      if (cleaned) return
      cleaned = true
      try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
    }
    process.once('exit', cleanupDir)
    const timeoutSignal = AbortSignal.timeout(AGY_BUILTIN_PROBE_TIMEOUT_MS)
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
    const appData = join(tempDir, 'AppData', 'Roaming')
    const localAppData = join(tempDir, 'AppData', 'Local')
    mkdirSync(appData, { recursive: true })
    mkdirSync(localAppData, { recursive: true })
    const probeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(installed.env ?? {}),
      HOME: tempDir,
      USERPROFILE: tempDir,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      XDG_CONFIG_HOME: join(tempDir, '.config'),
      XDG_DATA_HOME: join(tempDir, '.local', 'share'),
      AGY_ACP_ENABLE_GATEWAY_AUTH: '1',
      AGY_LLM_GATEWAY_URL: 'http://127.0.0.1:1/v1',
      AGY_LLM_GATEWAY_API_KEY: 'tycho-probe',
    }
    delete probeEnv.GEMINI_API_KEY
    delete probeEnv.GOOGLE_GEMINI_BASE_URL

    const prefix = cliPrefix(installed.args)
    const acpArgs = [...prefix, 'acp', '--stdio', '--disable-telemetry', '--app-data-dir', 'antigravity-probe']
    const pending = new Map<number, { resolve: (r: Row) => void; reject: (e: Error) => void }>()
    let seq = 0
    let captured: NativeCommand[] = []
    let sessionId: string | undefined
    const commandsReady = Promise.withResolvers<NativeCommand[]>()
    let commandsSettled = false
    const resolveCommands = (list: NativeCommand[]) => {
      if (commandsSettled || !list.length) return
      commandsSettled = true
      captured = tagBuiltinCommands(list)
      commandsReady.resolve(captured)
    }

    let child: ReturnType<typeof pipe> | undefined
    try {
      child = pipe({ command: installed.command, env: probeEnv, cwd: tempDir, signal }, acpArgs, (msg) => {
        if (!msg.method && msg.id != null) {
          const req = pending.get(msg.id)
          if (!req) return
          pending.delete(msg.id)
          if (msg.error) req.reject(Error(String(msg.error.message ?? msg.error.code)))
          else req.resolve(msg.result ?? {})
          return
        }
        if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'available_commands_update') {
          resolveCommands(parseAvailableCommands(msg.params.update.availableCommands))
        }
      })
      void child.done.then((reason) => {
        for (const req of pending.values()) req.reject(reason)
        if (!commandsSettled) {
          commandsSettled = true
          commandsReady.resolve(captured)
        }
      })

      const rpc = (method: string, params: Row, ms = 2_500) => {
        const id = ++seq
        const wait = Promise.withResolvers<Row>()
        const timer = setTimeout(() => wait.reject(Error(`${method} timeout`)), ms)
        pending.set(id, wait)
        try { child!.write({ jsonrpc: '2.0', id, method, params }) }
        catch (err) { wait.reject(err instanceof Error ? err : Error(String(err))) }
        return wait.promise.finally(() => { clearTimeout(timer); pending.delete(id) })
      }

      const init = await rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'tycho', version: '3' }, clientCapabilities: {} })
      const caps = (init.agentCapabilities ?? {}) as Row
      const session = await rpc('session/new', { cwd: tempDir, mcpServers: [] })
      if (typeof session.sessionId === 'string') sessionId = session.sessionId
      if (Array.isArray(session.availableCommands)) {
        resolveCommands(parseAvailableCommands(session.availableCommands))
      }
      if (!commandsSettled) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
          commandsReady.promise,
          new Promise<void>((r) => {
            timer = setTimeout(r, AGY_BUILTIN_WAIT_MS)
            timer.unref()
          }),
        ])
        if (timer) clearTimeout(timer)
      }
      if (sessionId && (caps.sessionCapabilities?.close || caps.session_capabilities?.close)) {
        await rpc('session/close', { sessionId }, 1_000).catch(() => {})
      }
      if (captured.length) agyBuiltinCommandsCache.set(cacheKey, captured)
      return captured
    } catch {
      return captured
    } finally {
      await child?.close().catch(() => {})
      process.off('exit', cleanupDir)
      cleanupDir()
    }
  })()

  if (!opts?.forceReload) {
    agyBuiltinCommandsInflight.set(cacheKey, run)
    void run.finally(() => {
      if (agyBuiltinCommandsInflight.get(cacheKey) === run) agyBuiltinCommandsInflight.delete(cacheKey)
    })
  }
  return run
}

/**
 * Read-only pre-chat skill metadata scan for Antigravity (scans real cwd & user home).
 */
export function probeAgyCommands(installed: InstalledDriver, cwd?: string): NativeCommand[] {
  const env = installed.env
  const explicitHome = env?.HOME ?? env?.USERPROFILE
  const home = explicitHome ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const agentsHome = env?.AGENTS_HOME ?? (explicitHome ? join(home, '.agents') : process.env.AGENTS_HOME ?? join(home, '.agents'))
  const roots: SkillScanRoot[] = []
  if (cwd) {
    for (const dir of ancestorDirsToGitRoot(cwd)) {
      roots.push({ dir: join(dir, '.agents', 'skills'), scope: 'repo' })
      roots.push({ dir: join(dir, '.agent', 'skills'), scope: 'repo' })
    }
  }
  roots.push(
    { dir: join(home, '.gemini', 'config', 'skills'), scope: 'user' },
    { dir: join(home, '.gemini', 'antigravity-cli', 'skills'), scope: 'user' },
    { dir: join(agentsHome, 'skills'), scope: 'user' },
  )
  return scanSkillFrontmatter(roots, { prefix: 'agy', trigger: '/', respectDisableSlashCommand: true })
}

export function normalizeAgyUsage(raw: unknown): Usage | undefined {
  if (raw && typeof raw === 'object') {
    const agyMeta = (raw as Record<string, any>)._meta?.antigravity?.turnUsage
    if (agyMeta) return normalizeAcpUsage(agyMeta, (raw as Record<string, any>).durationMs)
  }
  return normalizeAcpUsage(raw)
}

export function parseAgyStatus(output: string, exit: number | null): Partial<DiscoverResult> {
  const text = stripVTControlCharacters(output).trim()
  const match = /^Signed in as (\S+) \(Google OAuth\)\.$/m.exec(text)
  if (match && exit === 0) return profileFromEmail('agy', match[1])
  return exit === 0 || exit === 1 ? { login: exit === 0 } : {}
}

export function parseAgyConversations(output: string, limit: number): ThreadSummary[] {
  const threads: ThreadSummary[] = []
  const rowRe = /^([0-9a-f-]{8,}|[\w-]+)\s+\S+(?:\s+[KMGT]?B)?\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i
  for (const raw of stripVTControlCharacters(output).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('Saved ') || line.startsWith('ID ') || line.startsWith('Showing ')) continue
    const match = rowRe.exec(line)
    if (!match) continue
    const [, id, modified, status, title] = match
    const updatedAt = Date.parse(modified!.replace(' ', 'T'))
    threads.push({ id: id!, title: title?.trim() || undefined, updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined, active: status !== 'idle', source: 'agy-cli' })
    if (threads.length >= limit) break
  }
  return threads
}

export const agy: Open = async (cfg, emit) => {
  const rawArgs = [...(cfg.args ?? [])]
  if (rawArgs.includes(AGY_TURBO_FLAG)) throw Error('禁止在静态启动参数中使用 Turbo，请在单次会话回合中显式确认开启')
  const acpArgs = resolveAcpArgs(rawArgs)
  const usage = await help(cfg, [...acpArgs.slice(0, acpArgs.indexOf('acp')), 'acp', '--help'])
  const supportsTurbo = /^\s*--dangerously-skip-permissions(?:\s|$)/m.test(usage)
  const launchOptions: Option[] = supportsTurbo
    ? [{ id: 'turbo', label: 'Turbo', description: 'Antigravity 会跳过大多数权限确认，仅限单次显式确认开启，不会继承。', risky: true }]
    : []

  const safeBaseSettings = stripTurboSettings(cfg.settings)
  const baseRequestedTurbo = cfg.settings?.mode === 'turbo'
  const baseTurboSession = baseRequestedTurbo && hasTurboSessionFlag(cfg.settings)
  const seenTurnIds = new Set<string>()
  const managed = buildAgyManagedLaunch(cfg.env, cfg.auth)
  const redact = secretsFromConfig(cfg)
  const decorateControls = (controls: Control[]): Control[] =>
    controls.map((c) =>
      c.id === 'mode' && supportsTurbo
        ? { ...c, requiresConfirm: true, warning: AGY_TURBO_WARNING, options: c.options.map((o) => (o.id === 'turbo' ? { ...o, risky: true } : o)) }
        : c,
    )

  const session = await openACP(
    { ...cfg, env: managed.env, redactSecrets: redact, settings: safeBaseSettings },
    emit,
    launchOptions,
    (mode) => ({ args: mode === 'turbo' ? [...acpArgs, AGY_TURBO_FLAG] : acpArgs, env: managed.env }),
    { decorateControls, normalizeUsage: normalizeAgyUsage, authenticateMethodId: managed.authenticateMethodId },
  )

  return {
    async send(input: Input) {
      const rawSettings = input.settings ?? cfg.settings ?? safeBaseSettings
      const isReadOnly =
        rawSettings.readOnly === 'true' ||
        rawSettings.readOnly === '1' ||
        safeBaseSettings.readOnly === 'true' ||
        safeBaseSettings.readOnly === '1'
      const requestedTurbo = rawSettings.mode === 'turbo'
      const isInteractiveSessionTurbo =
        requestedTurbo &&
        (hasTurboSessionFlag(input.settings) ||
          (input.settings?.mode === undefined && baseTurboSession) ||
          (input.settings?.mode === 'turbo' && hasTurboSessionFlag(cfg.settings) && hasTurboSessionFlag(rawSettings)))

      let allowTurbo = false
      let persistTurbo = false
      if (requestedTurbo && !isReadOnly) {
        if (!supportsTurbo) throw Error('当前 Antigravity CLI 不支持 Turbo 模式')
        if (isAutomatedOrRetry(input, seenTurnIds)) {
          allowTurbo = false
        } else if (isInteractiveSessionTurbo) {
          allowTurbo = true
          persistTurbo = true
        } else if (hasExplicitTurboConfirm(input.settings)) {
          allowTurbo = true
          persistTurbo = hasTurboSessionFlag(input.settings)
        } else if (baseRequestedTurbo) {
          allowTurbo = false
        } else {
          throw Error('开启 Turbo 必须由本人单次显式确认（confirmTurbo=true）')
        }
      }
      seenTurnIds.add(input.id)
      while (seenTurnIds.size > MAX_SEEN_TURN_IDS) seenTurnIds.delete(seenTurnIds.values().next().value!)

      const cleanSettings = stripTurboSettings(rawSettings)
      if (isReadOnly) {
        cleanSettings.readOnly = 'true'
        delete cleanSettings.mode
      } else if (allowTurbo) {
        cleanSettings.mode = 'turbo'
      }
      try {
        await session.send({ ...input, settings: cleanSettings })
      } finally {
        // Stay in Turbo launch mode across interactive turns when Session Turbo is active;
        // reset immediately for 1-turn confirmTurbo (no turboSession) or when disabled.
        if (allowTurbo && !persistTurbo) {
          await session.resetLaunchMode().catch(() => {})
        }
      }
    },
    respond: session.respond,
    cancel: session.cancel,
    close: session.close,
  }
}
export const open: Open = agy

export const agyAdapter: HarnessAdapter = {
  id: 'agy',
  label: 'Antigravity',
  open: agy,
  parseStatus: parseAgyStatus,
  signInArgs(installed) {
    if (installed.loginArgs?.length) return installed.loginArgs
    if (installed.gateway) return undefined
    const env = installed.env
    if (env?.TYCHO_HEADLESS === '1') return ['acp', '--login']
    if (env?.TYCHO_HEADLESS === '0') return ['login']
    const display = env && 'DISPLAY' in env ? env.DISPLAY : process.env.DISPLAY
    const wayland = env && 'WAYLAND_DISPLAY' in env ? env.WAYLAND_DISPLAY : process.env.WAYLAND_DISPLAY
    return process.platform === 'linux' && !display && !wayland ? ['acp', '--login'] : ['login']
  },
  signOutArgs(installed) {
    if (installed.gateway) return undefined
    return ['logout']
  },
  configureGateway(installed, gateway: GatewaySpec): InstalledDriver {
    const origin = sanitizeGatewayUrl(gateway.origin)
    const api = gateway.api ? required(gateway.api, '网关协议', 64) : 'gemini'
    ensure(api === 'gemini', '工具与网关协议不匹配')
    const id = gateway.id === undefined ? undefined : required(gateway.id, '网关编号', 128)
    if (id) ensure(/^[a-z0-9_][a-z0-9_.-]*$/i.test(id), '网关编号无效')
    const model = gateway.model === undefined ? undefined : required(gateway.model, '模型', 160)
    if (model) ensure(/^[\w:/.-]+$/.test(model), '模型名称无效')
    const existingEnv = installed.env ?? {}
    if (existingEnv.GOOGLE_GEMINI_BASE_URL) ensure(sanitizeGatewayUrl(existingEnv.GOOGLE_GEMINI_BASE_URL) === origin, '原生网关地址与本机登记不一致')
    const result: InstalledDriver = {
      ...installed,
      gateway: { ...gateway, id, origin, api, model },
      account: id ?? origin,
      env: { ...existingEnv, GOOGLE_GEMINI_BASE_URL: origin },
    }
    delete result.identity
    delete result.login
    return result
  },
  probeControls(installed, cwd) {
    return probeAgyControls(installed, cwd)
  },
  async probeCommands(installed, cwd, opts) {
    const [builtins, fsSkills] = await Promise.all([
      probeAgyBuiltinCommands(installed, { forceReload: opts?.forceReload }).catch(() => [] as NativeCommand[]),
      Promise.resolve(probeAgyCommands(installed, cwd)),
    ])
    return mergeAgyCommands(builtins, fsSkills)
  },
  async discover(installed): Promise<DiscoverResult> {
    const canSignIn = Boolean(agyAdapter.signInArgs?.(installed))
    const canSignOut = Boolean(agyAdapter.signOutArgs?.(installed))
    const probeCwd = probeCwdOf(installed), signal = AbortSignal.timeout(AGY_PROBE_DEADLINE_MS), prefix = cliPrefix(installed.args)
    const ver = await probeCli(installed.command, [...prefix, '--version'], installed.env, boundedSubSignal(signal, 7000), probeCwd)
    const version = ver.exit === 0 ? extractSemver(`${ver.out}\n${ver.err}`) : undefined
    const result: DiscoverResult = { available: ver.exit === 0, version, canSignIn, canSignOut }
    if (!result.available) { if (ver.err.trim()) result.note = ver.err.trim().slice(-240); return result }
    const scannedCommands = probeAgyCommands(installed, probeCwd)
    const builtinsPromise = probeAgyBuiltinCommands({ ...installed, version }, { signal }).catch(() => [] as NativeCommand[])
    const controlsPromise = probeAgyControlsDetailed(installed, probeCwd, signal).catch((err) => ({ controls: [] as Control[], probeStatus: 'failed' as const, probeError: err instanceof Error ? err.message.slice(0, 200) : 'agy 选项探测失败' }))
    const applyControls = (p: { controls: Control[]; probeStatus?: ProbeStatus; probeError?: string }, builtins: NativeCommand[]) => {
      const mergedCommands = mergeAgyCommands(builtins, scannedCommands)
      if (mergedCommands.length) result.commands = mergedCommands
      if (p.controls.length) result.controls = p.controls
      if (p.probeStatus) result.probeStatus = p.probeStatus
      if (p.probeError) result.probeError = p.probeError
    }
    if (installed.gateway) { const [probed, builtins] = await Promise.all([controlsPromise, builtinsPromise]); applyControls(probed, builtins); return { ...result, account: installed.gateway.id ?? installed.gateway.origin } }
    if (installed.args?.some((arg) => !['acp', '--stdio', '--disable-telemetry'].includes(arg))) { const [probed, builtins] = await Promise.all([controlsPromise, builtinsPromise]); applyControls(probed, builtins); return result }
    if (!isAtLeast164(version)) { const [probed, builtins] = await Promise.all([controlsPromise, builtinsPromise]); applyControls(probed, builtins); return { ...result, note: '需要 agy >= 1.6.4 以探测账号状态' } }
    const [status, probed, builtins, usageRes] = await Promise.all([
      probeCli(installed.command, [...prefix, 'login', '--status'], installed.env, boundedSubSignal(signal, 10_000), probeCwd),
      controlsPromise,
      builtinsPromise,
      probeCli(installed.command, [...prefix, 'usage', '--json'], installed.env, boundedSubSignal(signal, 10_000), probeCwd).catch(() => null),
    ])
    Object.assign(result, parseAgyStatus([status.out, status.err].filter(Boolean).join('\n'), status.exit))
    if (result.login === false && status.err.trim()) result.note = stripVTControlCharacters(status.err).trim().slice(-200)
    if (result.login !== false && usageRes?.exit === 0) { const quota = parseAgyUsageQuota(usageRes.out); if (quota) result.usage = quota }
    applyControls(probed, builtins)
    return result
  },
  async listThreads(installed, cwd, limit = 20): Promise<ThreadSummary[]> {
    const acpArgs = resolveAcpArgs(installed.args)
    if (cwd) {
      return listAcpSessions(installed, acpArgs, cwd, limit, 'agy-acp')
    }
    const acpThreads = await listAcpSessions(installed, acpArgs, undefined, limit, 'agy-acp')
    if (acpThreads.length) return acpThreads
    const res = await probeCli(installed.command, [...cliPrefix(installed.args), 'conversations', 'list', '--sort', 'age', '--limit', String(Math.max(1, limit))], installed.env, AbortSignal.timeout(6000))
    return res.exit === 0 ? parseAgyConversations(res.out, limit) : []
  },
  previewThread(installed, threadId, cwd, limit = 20): Promise<ThreadPreview | null> {
    return previewAcpSession(installed, resolveAcpArgs(installed.args), threadId, cwd, limit)
  },
  normalizeUsage: normalizeAgyUsage,
}
