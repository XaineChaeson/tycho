import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import type { DriverUpdatePlan, InstalledDriver } from '../contracts/native.ts'
import { resolveSpawn } from '../drivers/stdio.ts'
import { provider } from '../modules/identity/groups.ts'
import { inside } from '../util/path.ts'

export type DriverUpdateAttemptStatus = 'running' | 'succeeded' | 'failed' | 'busy'

export type DriverUpdateAttemptReceipt = {
  attemptId: string
  driver: string
  method: string
  planKey: string
  status: DriverUpdateAttemptStatus
  startedAt: number
  finishedAt?: number
  beforeVersion?: string
  afterVersion?: string
  activeExecutable?: string
  installedPrefix?: string
  exitCode?: number | null
  fallbackUsed?: string
  retriedDirect?: boolean
  error?: string
  outputTail?: string
}

type UpdaterOverride = { disabled?: boolean; argv?: string[]; env?: Record<string, string>; timeoutMs?: number }

export type ResolvedPlanInternal = {
  plan: DriverUpdatePlan
  adapter: string
  lockKey: string
  resolvedPath?: string
  argv?: string[]
  env?: Record<string, string>
  timeoutMs: number
  usesNpmCache?: boolean
  npmPackage?: string
  npmPrefix?: string
  allowTychoLocalFallback?: boolean
}

export type PlanResolveOptions = { homeDir?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; overridePath?: string }
export type CommandRunSpec = { argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number; cwd: string }
export type CommandRunResult = { exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; output: string; error?: string }
export type CommandRunner = (spec: CommandRunSpec) => Promise<CommandRunResult>

const DEFAULT_TIMEOUT_MS = 300_000
const PROXY_FIRST_ATTEMPT_TIMEOUT_MS = 90_000
const MAX_OUTPUT_TAIL_CHARS = 3072
const ATTEMPT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const NETWORK_ERR_RE = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE|fetch failed|socket hang up|timed out|network|proxy/i
const EACCES_RE = /EACCES|EPERM|permission denied|access is denied/i

const BREW_MARKERS = ['/opt/homebrew/', '/usr/local/cellar/', '/linuxbrew/', '/homebrew/']
const PNPM_MARKERS = ['/pnpm/', '/.pnpm/', '/pnpm-global/']
const BUN_MARKERS = ['/.bun/bin/', '/bun/install/global/']
const NPM_MARKERS = ['/node_modules/', '/appdata/roaming/npm/', '/.nvm/', '/fnm', '/volta/', '/npm-global/', '/.tycho/cli/', '/n/bin/', '/nodenv/']
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']

const activeInstallLocks = new Map<string, string>()

const normLower = (p: string) => p.replace(/\\/g, '/').toLowerCase()
const hashPlanKey = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)
const isFile = (p: string) => { try { return statSync(p).isFile() } catch { return false } }
const realOrSelf = (p: string) => { try { return realpathSync(p) } catch { return p } }

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string {
  const lower = key.toLowerCase()
  return Object.entries(env).find(([k, v]) => k.toLowerCase() === lower && typeof v === 'string')?.[1] ?? ''
}

function compareSemverLoose(a: string | undefined, b: string | undefined): number {
  const parse = (raw: string | undefined) => {
    const m = raw ? /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim()) : null
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''] as const : null
  }
  const pa = parse(a), pb = parse(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number)
  return pa[3] === pb[3] ? 0 : !pa[3] ? 1 : !pb[3] ? -1 : pa[3] < pb[3] ? -1 : 1
}

export function locateDriverExecutable(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const exts = platform === 'win32' ? (getEnvCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((s) => s.trim()).filter(Boolean) : ['']
  const check = (base: string): string | undefined => {
    if (platform !== 'win32') return isFile(base) ? base : undefined
    const lower = base.toLowerCase()
    if (exts.some((e) => lower.endsWith(e.toLowerCase())) && isFile(base)) return base
    for (const e of exts) if (!lower.endsWith(e.toLowerCase()) && isFile(`${base}${e}`)) return `${base}${e}`
    return isFile(base) ? base : undefined
  }
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const found = check(resolve(trimmed))
    return found ? realOrSelf(found) : undefined
  }
  for (const dir of getEnvCaseInsensitive(env, 'PATH').split(delimiter)) {
    if (!dir) continue
    const found = check(join(dir, trimmed))
    if (found) return realOrSelf(found)
  }
  return undefined
}

function readUpdaterOverride(adapter: string, driverId: string, opts: PlanResolveOptions): UpdaterOverride | undefined {
  const file = opts.overridePath ?? join(opts.homeDir ?? homedir(), '.tycho', 'executor-updaters.json')
  if (!existsSync(file)) return undefined
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const candidate = (raw[driverId] ?? raw[adapter]) as UpdaterOverride | undefined
    return candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

function inferNpmPrefix(realPath: string, platform: NodeJS.Platform): string | undefined {
  const norm = normLower(realPath)
  const nmIdx = norm.lastIndexOf('/node_modules/')
  if (nmIdx > 0) {
    const base = realPath.slice(0, nmIdx)
    return norm.slice(0, nmIdx).endsWith('/lib') ? dirname(base) : base
  }
  const dir = dirname(realPath)
  if (platform !== 'win32' && normLower(dir).endsWith('/bin')) return dirname(dir)
  if (platform === 'win32' && normLower(dir).includes('/appdata/roaming/npm')) return dir
  return undefined
}

function verifyPackageOwnership(pkgPath: string, expectedPkg: string, repoPattern?: RegExp): boolean {
  if (!isFile(pkgPath)) return false
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; repository?: unknown }
    if (pkg.name !== expectedPkg) return false
    if (!repoPattern) return true
    const repo = typeof pkg.repository === 'string' ? pkg.repository : typeof (pkg.repository as { url?: unknown } | undefined)?.url === 'string' ? String((pkg.repository as { url: string }).url) : ''
    return !repo || repoPattern.test(repo)
  } catch { return false }
}

function detectVerifiedNpmPrefix(realPath: string, expectedPkg: string, platform: NodeJS.Platform, repoPattern?: RegExp): string | undefined {
  const pkgParts = expectedPkg.split('/')
  for (let i = 0, dir = dirname(realPath); i < 8; i++) {
    const pkgPath = join(dir, 'package.json')
    if (verifyPackageOwnership(pkgPath, expectedPkg, repoPattern)) { const inferred = inferNpmPrefix(pkgPath, platform); if (inferred) return inferred }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const binDir = dirname(realPath), parentDir = dirname(binDir)
  for (const [prefix, pkgPath] of [
    [binDir, join(binDir, 'node_modules', ...pkgParts, 'package.json')],
    [parentDir, join(parentDir, 'lib', 'node_modules', ...pkgParts, 'package.json')],
    [parentDir, join(parentDir, 'node_modules', ...pkgParts, 'package.json')],
  ] as const) {
    if (verifyPackageOwnership(pkgPath, expectedPkg, repoPattern)) return prefix
  }
  return undefined
}

// A nearby package.json alone cannot prove that a command is an npm entry point.
// Only switch between the package's own POSIX bins, never a wrapper or an unrelated symlink.
function verifiedNpmBin(prefix: string, pkg: string, adapter: string, command: string) {
  const dir = join(realpathSync(prefix), 'lib', 'node_modules', pkg)
  const manifest = join(dir, 'package.json')
  ensure(realpathSync(manifest) === manifest, '工具安装目录异常')
  const info: { name?: string; version?: string; bin?: string | Record<string, string> } = JSON.parse(readFileSync(manifest, 'utf8'))
  const bin = typeof info.bin === 'string' ? info.bin : info.bin?.[adapter]
  ensure(info.name === pkg && typeof bin === 'string' && typeof info.version === 'string', '工具安装信息不匹配')
  const executable = realpathSync(command)
  ensure(isFile(executable) && inside(dir, executable) && realpathSync(resolve(dir, bin)) === executable, '工具入口与 npm 安装包不匹配')
  accessSync(executable, constants.X_OK)
  return { executable, version: info.version }
}

const verifyDshNpmPrefix = (realPath: string, platform: NodeJS.Platform) =>
  normLower(realPath).includes('.app/contents/') || normLower(realPath).includes('/resources/runtime/')
    ? undefined
    : detectVerifiedNpmPrefix(realPath, '@deepseek-ai/dsh', platform, /deepseek/i)

function resolveNpmInvoker(prefix: string | undefined, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (prefix) {
    const nodeBin = join(prefix, platform === 'win32' ? 'node.exe' : join('bin', 'node'))
    const npmCli = [join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(isFile)
    if (isFile(nodeBin) && npmCli) return [nodeBin, npmCli]
    const npmShim = join(prefix, platform === 'win32' ? 'npm.cmd' : join('bin', 'npm'))
    if (isFile(npmShim)) return [npmShim]
  }
  return [locateDriverExecutable('npm', env, platform) ?? 'npm']
}

const npmCommandArgs = (
  pkg: string,
  prefix: string | undefined,
  extra: string[] = [],
  invoker: string[] = ['npm'],
): string[] => [
  ...invoker, 'install', '-g', `${pkg}@latest`, '--no-audit', '--no-fund', '--prefer-online',
  ...extra, ...(prefix ? ['--prefix', prefix] : []),
]

function buildPlan(adapter: string, method: string, spec: { supported: boolean; reason?: string; argv?: string[]; env?: Record<string, string>; timeoutMs?: number; usesNpmCache?: boolean; npmPackage?: string; npmPrefix?: string; resolvedPath?: string; driverId?: string; allowTychoLocalFallback?: boolean }): ResolvedPlanInternal {
  const key = hashPlanKey({ adapter, method, supported: spec.supported, argv: spec.argv, prefix: spec.npmPrefix, reason: spec.reason })
  const lockKey = spec.npmPrefix ? `prefix:${normLower(spec.npmPrefix)}` : spec.resolvedPath ? `bin:${normLower(spec.resolvedPath)}` : `drv:${adapter}:${spec.driverId ?? ''}`
  return { adapter, lockKey, resolvedPath: spec.resolvedPath, plan: { supported: spec.supported, method, key, ...(spec.reason ? { reason: spec.reason } : {}) }, argv: spec.argv, env: spec.env, timeoutMs: spec.timeoutMs ?? DEFAULT_TIMEOUT_MS, usesNpmCache: spec.usesNpmCache, npmPackage: spec.npmPackage, npmPrefix: spec.npmPrefix, allowTychoLocalFallback: spec.allowTychoLocalFallback }
}

function officialInstallerArgv(platform: NodeJS.Platform, ps1Url: string, shUrl: string): string[] {
  return platform === 'win32'
    ? ['powershell', '-NoProfile', '-Command', `irm ${ps1Url} | iex`]
    : ['bash', '-c', `curl -fsSL ${shUrl} | bash`]
}

export function resolveDriverUpdatePlanInternal(installed: InstalledDriver, opts: PlanResolveOptions = {}): ResolvedPlanInternal {
  const adapter = provider(installed)
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? (installed.env ? { ...process.env, ...installed.env } : process.env)

  const override = readUpdaterOverride(adapter, installed.id, opts)
  if (override) {
    if (override.disabled) {
      return buildPlan(adapter, 'override-disabled', { supported: false, reason: '已通过 ~/.tycho/executor-updaters.json 禁用自动升级' })
    }
    if (Array.isArray(override.argv) && override.argv.length > 0 && override.argv.every((s) => typeof s === 'string' && s.length > 0)) {
      const timeoutMs =
        typeof override.timeoutMs === 'number' && Number.isFinite(override.timeoutMs) && override.timeoutMs >= 5_000
          ? Math.min(900_000, Math.trunc(override.timeoutMs))
          : DEFAULT_TIMEOUT_MS
      return buildPlan(adapter, 'custom-override', { supported: true, argv: [...override.argv], env: override.env, timeoutMs })
    }
  }

  const resolvedPath = locateDriverExecutable(installed.command, env, platform)
  const lowerPath = resolvedPath ? normLower(resolvedPath) : ''
  const hasMarker = (markers: string[]) => Boolean(lowerPath && markers.some((m) => lowerPath.includes(m)))
  const baseSpec = { resolvedPath, driverId: installed.id }
  const pkgManagerPlan = (brewPkg: string, npmPkg: string): ResolvedPlanInternal | undefined => {
    if (hasMarker(BREW_MARKERS)) return buildPlan(adapter, 'brew', { ...baseSpec, supported: true, argv: ['brew', 'upgrade', brewPkg], env: { HOMEBREW_NO_INSTALL_CLEANUP: '0' } })
    if (hasMarker(PNPM_MARKERS)) return buildPlan(adapter, 'pnpm', { ...baseSpec, supported: true, argv: ['pnpm', 'add', '-g', `${npmPkg}@latest`] })
    if (hasMarker(BUN_MARKERS)) return buildPlan(adapter, 'bun', { ...baseSpec, supported: true, argv: ['bun', 'add', '-g', `${npmPkg}@latest`] })
    return undefined
  }
  const npmPlan = (npmPkg: string, prefix?: string) =>
    buildPlan(adapter, 'npm', {
      ...baseSpec,
      supported: true,
      argv: npmCommandArgs(npmPkg, prefix, [], resolveNpmInvoker(prefix, env, platform)),
      usesNpmCache: true,
      npmPackage: npmPkg,
      npmPrefix: prefix,
      allowTychoLocalFallback: true,
    })

  if (adapter === 'codex') {
    if (platform === 'win32' && lowerPath.includes('/programs/openai/codex/bin/codex.exe')) {
      return buildPlan(adapter, 'codex-desktop-unsupported', { ...baseSpec, supported: false, reason: 'Windows 桌面版 Codex 请在应用内更新，或通过 ~/.tycho/executor-updaters.json 自定义' })
    }
    const pm = pkgManagerPlan('codex', '@openai/codex')
    if (pm) return pm
    const verifiedPrefix = resolvedPath ? detectVerifiedNpmPrefix(resolvedPath, '@openai/codex', platform) : undefined
    return npmPlan('@openai/codex', verifiedPrefix ?? (resolvedPath && hasMarker(NPM_MARKERS) ? inferNpmPrefix(resolvedPath, platform) : undefined))
  }

  if (adapter === 'claude') {
    if (!resolvedPath) {
      return buildPlan(adapter, 'claude-official-installer', { ...baseSpec, supported: true, argv: officialInstallerArgv(platform, 'https://claude.ai/install.ps1', 'https://claude.ai/install.sh') })
    }
    const pm = pkgManagerPlan('claude-code', '@anthropic-ai/claude-code')
    if (pm) return pm
    const verifiedPrefix = detectVerifiedNpmPrefix(resolvedPath, '@anthropic-ai/claude-code', platform)
    if (verifiedPrefix || hasMarker(NPM_MARKERS)) {
      return npmPlan('@anthropic-ai/claude-code', verifiedPrefix ?? inferNpmPrefix(resolvedPath, platform))
    }
    if (lowerPath.includes('/claude-data/')) {
      return buildPlan(adapter, 'claude-install-repair', { ...baseSpec, supported: true, argv: [resolvedPath, 'install', 'latest', '--force'], env: { NONINTERACTIVE: '1' } })
    }
    return buildPlan(adapter, 'claude-builtin', { ...baseSpec, supported: true, argv: [resolvedPath, 'update'], env: { NONINTERACTIVE: '1' } })
  }

  if (adapter === 'agy') {
    if (!resolvedPath) {
      return buildPlan(adapter, 'agy-official-installer', { ...baseSpec, supported: true, argv: officialInstallerArgv(platform, 'https://antigravity.google/cli/install.ps1', 'https://antigravity.google/cli/install.sh') })
    }
    if (hasMarker(BREW_MARKERS)) return buildPlan(adapter, 'brew', { ...baseSpec, supported: true, argv: ['brew', 'upgrade', 'antigravity'], env: { HOMEBREW_NO_INSTALL_CLEANUP: '0' } })
    return buildPlan(adapter, 'agy-builtin', { ...baseSpec, supported: true, argv: [resolvedPath, 'update'] })
  }

  if (adapter === 'dsh') {
    if (lowerPath.includes('.app/contents/') || lowerPath.includes('/resources/runtime/')) return buildPlan(adapter, 'dsh-desktop-unsupported', { ...baseSpec, supported: false, reason: '桌面版 dsh 请在应用内更新，或通过 ~/.tycho/executor-updaters.json 自定义' })
    const verifiedPrefix = resolvedPath ? verifyDshNpmPrefix(resolvedPath, platform) : undefined
    if (verifiedPrefix) {
      return buildPlan(adapter, 'npm-dsh', {
        ...baseSpec, supported: true, usesNpmCache: true, npmPackage: '@deepseek-ai/dsh', npmPrefix: verifiedPrefix,
        argv: npmCommandArgs('@deepseek-ai/dsh', verifiedPrefix, ['--registry=https://registry.npmjs.org', '--@deepseek-ai:registry=https://registry.npmjs.org'], resolveNpmInvoker(verifiedPrefix, env, platform)),
      })
    }
    return buildPlan(adapter, 'dsh-unsupported', { ...baseSpec, supported: false, reason: '桌面版或非 npm 版 dsh 请在应用内更新，或通过 ~/.tycho/executor-updaters.json 自定义' })
  }

  return buildPlan(adapter, 'unsupported', { ...baseSpec, supported: false, reason: '该工具暂不支持一键升级' })
}

export const resolveDriverUpdatePlan = (installed: InstalledDriver, opts?: PlanResolveOptions): DriverUpdatePlan =>
  resolveDriverUpdatePlanInternal(installed, opts).plan

export function scrubOutputTail(raw: string, maxChars = MAX_OUTPUT_TAIL_CHARS): string {
  const cleaned = stripVTControlCharacters(raw)
    .replace(/\r\n/g, '\n')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[redacted]@')
    .replace(/(authorization\s*[:=]\s*bearer\s+)\S+/gi, '$1[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|whsec|xox[baprs])_[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|AUTH_KEY)\s*[=:]\s*)([^\s"']+)/gi, '$1[redacted]')
    .trim()
  return cleaned.length <= maxChars ? cleaned : `…\n${cleaned.slice(cleaned.length - maxChars + 2)}`
}

function receiptPathOf(nodeDataDir: string, attemptId: string): string {
  ensure(ATTEMPT_ID_RE.test(attemptId), '升级任务编号无效', 400, 'INVALID_ATTEMPT_ID')
  const dir = resolve(nodeDataDir, 'driver-updates')
  const file = resolve(dir, `${attemptId}.json`)
  ensure(file !== dir && inside(dir, file), '升级回执路径无效', 400, 'INVALID_RECEIPT_PATH')
  return file
}

export function writeDriverUpdateReceipt(nodeDataDir: string, receipt: DriverUpdateAttemptReceipt): void {
  const file = receiptPathOf(nodeDataDir, receipt.attemptId)
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.tmp-${uid()}`)
  try {
    writeFileSync(tmp, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

export function readDriverUpdateReceipt(nodeDataDir: string, attemptId: string): DriverUpdateAttemptReceipt | null {
  if (!ATTEMPT_ID_RE.test(attemptId)) return null
  const file = receiptPathOf(nodeDataDir, attemptId)
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) as DriverUpdateAttemptReceipt } catch { return null }
}

function prependExecPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const nodeBin = dirname(process.execPath)
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  const current = env[key] ?? ''
  const parts = current ? current.split(delimiter) : []
  return { ...env, [key]: parts[0] === nodeBin ? current : [nodeBin, ...parts].join(delimiter) }
}

const hasProxyEnv = (env: NodeJS.ProcessEnv) => PROXY_ENV_KEYS.some((k) => Boolean(env[k]?.trim()))

function stripProxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  for (const k of PROXY_ENV_KEYS) delete next[k]
  next.NO_PROXY = '*'
  next.no_proxy = '*'
  return next
}

export async function defaultCommandRunner(spec: CommandRunSpec): Promise<CommandRunResult> {
  const [cmd, ...args] = spec.argv
  const target = resolveSpawn(cmd!, args)
  return new Promise<CommandRunResult>((resolveRun) => {
    let output = ''
    let timedOut = false
    let settled = false
    const finish = (res: CommandRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun(res)
    }
    const child = spawn(target.file, target.args, {
      cwd: spec.cwd,
      env: spec.env,
      windowsHide: true,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > 64_000) output = output.slice(output.length - 64_000)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => {
        try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') } catch { /* ignore */ }
      }, 3_000).unref()
    }, spec.timeoutMs)
    timer.unref()
    child.on('error', (err) => finish({ exitCode: null, signal: null, timedOut, output, error: err.message }))
    child.on('close', (code, signal) =>
      finish({ exitCode: code, signal, timedOut, output, error: timedOut ? `命令执行超时 (${Math.round(spec.timeoutMs / 1000)}s)` : undefined }),
    )
  })
}

export async function executeDriverUpdate(params: {
  nodeDataDir: string
  attemptId: string
  installed: InstalledDriver
  planKey?: string
  beforeVersion?: string
  planOpts?: PlanResolveOptions
  runner?: CommandRunner
  activateFallback?: (command: string, version: string) => Promise<void>
  onAfterSuccess?: () => Promise<string | undefined>
}): Promise<DriverUpdateAttemptReceipt> {
  const { nodeDataDir, attemptId, installed, planKey, beforeVersion, planOpts } = params
  const runner = params.runner ?? defaultCommandRunner
  const existing = readDriverUpdateReceipt(nodeDataDir, attemptId)
  if (existing) return existing

  const resolved = resolveDriverUpdatePlanInternal(installed, planOpts)
  const startedAt = Date.now()
  const baseReceipt = {
    attemptId,
    driver: installed.id,
    method: resolved.plan.method,
    planKey: resolved.plan.key,
    startedAt,
    beforeVersion: beforeVersion ?? installed.version,
  }
  if (!resolved.plan.supported || !resolved.argv?.length) {
    const failed: DriverUpdateAttemptReceipt = { ...baseReceipt, status: 'failed', finishedAt: Date.now(), error: resolved.plan.reason ?? '该工具暂不支持一键升级' }
    writeDriverUpdateReceipt(nodeDataDir, failed)
    return failed
  }
  if (planKey && resolved.plan.key !== planKey) {
    throw new Fault('本地安装方式已变更，请先重新探测后再升级', 409, 'PLAN_MISMATCH')
  }

  const existingLock = activeInstallLocks.get(resolved.lockKey)
  if (existingLock && existingLock !== attemptId) {
    return { ...baseReceipt, status: 'busy' }
  }
  activeInstallLocks.set(resolved.lockKey, attemptId)

  const running: DriverUpdateAttemptReceipt = { ...baseReceipt, status: 'running' }
  writeDriverUpdateReceipt(nodeDataDir, running)

  const platform = planOpts?.platform ?? process.platform
  const baseEnv = prependExecPath({ ...process.env, ...(installed.env ?? {}), ...(planOpts?.env ?? {}), ...(resolved.env ?? {}) })
  const deadline = startedAt + resolved.timeoutMs
  let cacheDir: string | undefined
  let combinedOutput = ''
  let retriedDirect = false
  let fallbackLock: string | undefined
  let fallbackUsed: string | undefined
  let installedPrefix = resolved.npmPrefix

  const runWithCache = (argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CommandRunResult> => {
    const runArgv = resolved.usesNpmCache && cacheDir ? [...argv, '--cache', cacheDir] : [...argv]
    const runEnv = resolved.usesNpmCache && cacheDir ? { ...env, npm_config_logs_dir: cacheDir } : { ...env }
    return runner({ argv: runArgv, env: runEnv, timeoutMs: Math.max(1_000, timeoutMs), cwd: tmpdir() })
  }

  try {
    if (resolved.usesNpmCache) cacheDir = mkdtempSync(join(tmpdir(), 'tycho-npm-cache-'))
    const usingProxy = hasProxyEnv(baseEnv)
    let res = await runWithCache(resolved.argv, baseEnv, usingProxy ? Math.min(PROXY_FIRST_ATTEMPT_TIMEOUT_MS, resolved.timeoutMs) : resolved.timeoutMs)
    combinedOutput = res.output

    if (res.exitCode !== 0 && usingProxy && (res.timedOut || NETWORK_ERR_RE.test(res.output) || (res.error ? NETWORK_ERR_RE.test(res.error) : false))) {
      const remaining = deadline - Date.now()
      if (remaining > 2_000) {
        retriedDirect = true
        res = await runWithCache(resolved.argv, stripProxyEnv(baseEnv), remaining)
        combinedOutput = `${combinedOutput}\n[direct retry]\n${res.output}`
      }
    }

    if (res.exitCode !== 0 && resolved.allowTychoLocalFallback && resolved.npmPackage && (res.exitCode === 243 || EACCES_RE.test(res.output))) {
      const localPrefix = join(planOpts?.homeDir ?? homedir(), '.tycho', 'cli')
      if (!resolved.npmPrefix || normLower(resolved.npmPrefix) !== normLower(localPrefix)) {
        mkdirSync(localPrefix, { recursive: true, mode: 0o700 })
        const remaining = deadline - Date.now()
        if (remaining > 2_000) {
          const key = `prefix:${normLower(localPrefix)}`
          ensure(!activeInstallLocks.has(key), '备用目录正在升级，请稍后再试')
          activeInstallLocks.set(key, attemptId)
          fallbackLock = key
          fallbackUsed = 'npm-tycho-local'
          installedPrefix = localPrefix
          const fallbackEnv = retriedDirect ? stripProxyEnv(baseEnv) : baseEnv
          res = await runWithCache(
            npmCommandArgs(resolved.npmPackage, localPrefix, [], resolveNpmInvoker(resolved.npmPrefix, fallbackEnv, platform)),
            fallbackEnv,
            remaining,
          )
          combinedOutput = `${combinedOutput}\n[npm-tycho-local fallback]\n${res.output}`
        }
      }
    }

    const tail = scrubOutputTail(combinedOutput)
    const activeExecutable = locateDriverExecutable(installed.command, baseEnv, platform) ?? resolved.resolvedPath
    const common = { ...running, finishedAt: Date.now(), exitCode: res.exitCode, ...(activeExecutable ? { activeExecutable } : {}), ...(installedPrefix ? { installedPrefix } : {}), ...(fallbackUsed ? { fallbackUsed } : {}), ...(retriedDirect ? { retriedDirect: true } : {}), ...(tail ? { outputTail: tail } : {}) }
    if (res.exitCode === 0) {
      let afterVersion: string | undefined
      if (fallbackUsed && installedPrefix && platform !== 'win32' && params.activateFallback && resolved.npmPackage) {
        try {
          ensure(resolved.npmPrefix && resolved.resolvedPath, '无法确认原命令的安装来源')
          const prior = verifiedNpmBin(resolved.npmPrefix, resolved.npmPackage, resolved.adapter, resolved.resolvedPath)
          const command = join(installedPrefix, 'bin', resolved.adapter)
          const { executable, version } = verifiedNpmBin(installedPrefix, resolved.npmPackage, resolved.adapter, command)
          ensure(compareSemverLoose(version, prior.version) > 0 && compareSemverLoose(version, baseReceipt.beforeVersion ?? prior.version) > 0, '备用工具版本未提升')
          await params.activateFallback(command, version)
          common.activeExecutable = executable
          afterVersion = version
        } catch (error) {
          const reason = error instanceof Fault ? error.message : '无法验证工具入口或保存节点配置'
          const failed: DriverUpdateAttemptReceipt = { ...common, status: 'failed', error: `备用目录未完成激活：${reason}` }
          writeDriverUpdateReceipt(nodeDataDir, failed)
          return failed
        }
      } else {
        afterVersion = await params.onAfterSuccess?.().catch(() => undefined)
      }
      common.finishedAt = Date.now()
      const versionAdvanced = Boolean(baseReceipt.beforeVersion && afterVersion && compareSemverLoose(afterVersion, baseReceipt.beforeVersion) > 0)
      const prefixMatchesActive = Boolean(installedPrefix && common.activeExecutable && inside(installedPrefix, common.activeExecutable))
      const shadowErr = fallbackUsed === 'npm-tycho-local' && !prefixMatchesActive && !versionAdvanced
        ? '升级包已写入备用目录 ~/.tycho/cli，但当前生效命令仍指向原路径，未完成激活'
        : resolved.npmPackage && resolved.resolvedPath && !prefixMatchesActive && !versionAdvanced && baseReceipt.beforeVersion
          ? '升级命令已退出，但当前生效可执行文件版本未更新（新包可能安装到了未生效的前缀目录）'
          : undefined
      const done: DriverUpdateAttemptReceipt = shadowErr
        ? { ...common, status: 'failed', afterVersion, error: shadowErr }
        : { ...common, status: 'succeeded', exitCode: 0, afterVersion }
      writeDriverUpdateReceipt(nodeDataDir, done)
      return done
    }
    const failed: DriverUpdateAttemptReceipt = { ...common, status: 'failed', error: res.error || `升级命令退出码 ${res.exitCode ?? 'unknown'}` }
    writeDriverUpdateReceipt(nodeDataDir, failed)
    return failed
  } catch (err) {
    const failed: DriverUpdateAttemptReceipt = {
      ...running,
      status: 'failed',
      finishedAt: Date.now(),
      error: err instanceof Error ? err.message : String(err),
      ...(combinedOutput ? { outputTail: scrubOutputTail(combinedOutput) } : {}),
    }
    writeDriverUpdateReceipt(nodeDataDir, failed)
    return failed
  } finally {
    if (fallbackLock && activeInstallLocks.get(fallbackLock) === attemptId) activeInstallLocks.delete(fallbackLock)
    if (activeInstallLocks.get(resolved.lockKey) === attemptId) activeInstallLocks.delete(resolved.lockKey)
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true })
  }
}
