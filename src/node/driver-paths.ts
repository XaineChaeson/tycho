import { execFile } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { DiscoverResult } from '../contracts/native.ts'
import { cliPrefix, extractSemver, probeCli } from '../drivers/acp.ts'
import { dshCommand } from '../drivers/dsh.ts'

export const DEFAULT_REPROBE_INTERVAL_MS = 15 * 60_000
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_REGISTRY_TIMEOUT_MS = 1_500
const DEFAULT_MAX_ALTERNATIVES = 4
const RUNTIME_HOST_BASENAMES = new Set(['node', 'node.exe', 'bun', 'bun.exe', 'deno', 'deno.exe', 'python', 'python3', 'python.exe'])

export type DshCandidateOptions = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  exists?: (filePath: string) => boolean
  realpath?: (filePath: string) => string
  readRegistry?: () => Promise<string[]>
  locate?: (command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | undefined
  probeVersion?: (candidatePath: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>
  probeTimeoutMs?: number
  maxAlternatives?: number
}

export type FindNewerDshOptions = DshCandidateOptions & {
  currentCommand: string
  currentResolvedPath?: string
  currentVersion?: string
  currentAvailable?: boolean
  args?: string[]
}

export type DshCandidateMatch = {
  command: string
  resolvedPath: string
  version: string
}

type ParsedSemver = { major: number; minor: number; patch: number; prerelease: string[] }

function parseSemver(raw: string | undefined): ParsedSemver | null {
  if (!raw) return null
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim())
  return m
    ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split('.') : [] }
    : null
}

export function compareDshSemver(a: string | undefined, b: string | undefined): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (!pa.prerelease.length && !pb.prerelease.length) return 0
  if (!pa.prerelease.length) return 1
  if (!pb.prerelease.length) return -1
  for (let i = 0; i < Math.max(pa.prerelease.length, pb.prerelease.length); i++) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    if (ia === ib) continue
    const na = /^\d+$/.test(ia) ? Number(ia) : NaN
    const nb = /^\d+$/.test(ib) ? Number(ib) : NaN
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
    if (!Number.isNaN(na)) return -1
    if (!Number.isNaN(nb)) return 1
    return ia < ib ? -1 : 1
  }
  return 0
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

const realOrSelf = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

function getEnvCI(env: NodeJS.ProcessEnv, key: string): string {
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v
  }
  return ''
}

function normKey(p: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p
}

function pathApi(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix
}

function cleanPathSegment(raw: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim()
  if (platform === 'win32' && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function pathExtsOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return ['']
  const raw = getEnvCI(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD'
  return raw.split(';').map((s) => s.trim()).filter(Boolean)
}

function checkExecutable(
  base: string,
  platform: NodeJS.Platform,
  exts: string[],
  exists: (p: string) => boolean,
): string | undefined {
  if (platform !== 'win32') return exists(base) ? base : undefined
  const lower = base.toLowerCase()
  if (exts.some((e) => lower.endsWith(e.toLowerCase())) && exists(base)) return base
  for (const e of exts) {
    if (!lower.endsWith(e.toLowerCase()) && exists(`${base}${e}`)) return `${base}${e}`
  }
  return exists(base) ? base : undefined
}

function locateWithFs(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (p: string) => boolean,
  real: (p: string) => string,
): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const p = pathApi(platform)
  const exts = pathExtsOf(env, platform)
  if (p.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const found = checkExecutable(p.resolve(trimmed), platform, exts, exists)
    return found ? real(found) : undefined
  }
  const delim = platform === 'win32' ? ';' : ':'
  for (const dir of getEnvCI(env, 'PATH').split(delim)) {
    const cleanDir = cleanPathSegment(dir, platform)
    if (!cleanDir || !p.isAbsolute(cleanDir)) continue
    const found = checkExecutable(p.join(cleanDir, trimmed), platform, exts, exists)
    if (found) return real(found)
  }
  return undefined
}

export function resolveDriverPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: DshCandidateOptions,
): string | undefined {
  const platform = opts?.platform ?? process.platform
  const effectiveEnv = opts?.env ?? env
  if (opts?.locate) return opts.locate(command, effectiveEnv, platform)
  const exists = opts?.exists ?? isFile
  const real = opts?.realpath ?? (opts?.exists ? (p: string) => p : realOrSelf)
  return locateWithFs(command, effectiveEnv, platform, exists, real)
}

function isCustomDshLauncher(command: string, args: string[] | undefined, platform: NodeJS.Platform): boolean {
  if (cliPrefix(args).length > 0) return true
  const base = pathApi(platform).basename(command.trim()).toLowerCase()
  return RUNTIME_HOST_BASENAMES.has(base)
}

export function readWindowsDshRegistryLocations(timeoutMs = DEFAULT_REGISTRY_TIMEOUT_MS): Promise<string[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  return new Promise((resolveLocations) => {
    try {
      const child = execFile(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/v', 'InstallLocation'],
        { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024 },
        (error, stdout) => {
          if (error || !stdout) return resolveLocations([])
          const locations: string[] = []
          for (const line of stdout.split(/\r?\n/)) {
            const match = /^\s*InstallLocation\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line)
            const loc = match?.[1] ? cleanPathSegment(match[1], 'win32') : ''
            if (loc && win32.isAbsolute(loc)) locations.push(loc)
          }
          resolveLocations(locations)
        },
      )
      child.stdin?.on('error', () => {})
      child.stdin?.end()
    } catch {
      resolveLocations([])
    }
  })
}

async function defaultProbeDshVersion(
  candidatePath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | undefined> {
  const signal = AbortSignal.timeout(timeoutMs)
  const resolved = dshCommand({
    command: candidatePath,
    args: [],
    env,
    cwd: tmpdir(),
    signal,
  })
  const res = await probeCli(resolved.command, [...(resolved.args ?? []), '--version'], resolved.env, signal)
  return res.exit === 0 ? extractSemver(`${res.out}\n${res.err}`) : undefined
}

export async function collectDshCandidates(
  currentCommand: string,
  opts: DshCandidateOptions = {},
): Promise<Array<{ command: string; resolvedPath: string; key: string }>> {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const p = pathApi(platform)
  const exists = opts.exists ?? isFile
  const real = opts.realpath ?? (opts.exists ? (f: string) => f : realOrSelf)
  const exts = pathExtsOf(env, platform)
  const home = opts.homeDir ?? (getEnvCI(env, 'HOME') || getEnvCI(env, 'USERPROFILE') || homedir())
  const seen = new Set<string>()
  const candidates: Array<{ command: string; resolvedPath: string; key: string }> = []

  const addCandidate = (rawPath: string | undefined) => {
    if (!rawPath) return
    const trimmed = cleanPathSegment(rawPath, platform)
    if (!trimmed || !p.isAbsolute(trimmed)) return
    const found = checkExecutable(trimmed, platform, exts, exists)
    if (!found) return
    const resolvedPath = real(found)
    const key = normKey(resolvedPath, platform)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ command: found, resolvedPath, key })
  }

  // 1. Current configured driver.command
  const currentLocated = resolveDriverPath(currentCommand, env, opts)
  if (currentLocated) {
    const key = normKey(currentLocated, platform)
    seen.add(key)
    candidates.push({ command: currentLocated, resolvedPath: currentLocated, key })
  }

  // 2. Standard Desktop install locations
  if (platform === 'win32') {
    const localAppData = cleanPathSegment(getEnvCI(env, 'LOCALAPPDATA'), platform)
    if (localAppData && p.isAbsolute(localAppData)) {
      addCandidate(p.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
    }
    if (home) {
      addCandidate(p.join(home, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
    }
    let regLocations: string[] = []
    if (opts.readRegistry) {
      regLocations = await opts.readRegistry().catch(() => [])
    } else if (process.platform === 'win32' && !opts.exists) {
      regLocations = await readWindowsDshRegistryLocations().catch(() => [])
    }
    for (const loc of regLocations) {
      const cleaned = cleanPathSegment(loc, platform)
      if (!cleaned || !p.isAbsolute(cleaned)) continue
      if (/[\\/]dsh(?:\.(?:cmd|exe|bat))?$/i.test(cleaned)) {
        addCandidate(cleaned)
      } else {
        addCandidate(p.join(cleaned, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
      }
    }
  } else if (platform === 'darwin') {
    addCandidate('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
    if (home) {
      addCandidate(p.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
    }
  }

  // 3. All dsh executables across every PATH directory + ~/.tycho/cli/bin/dsh
  const delim = platform === 'win32' ? ';' : ':'
  for (const dir of getEnvCI(env, 'PATH').split(delim)) {
    const cleanDir = cleanPathSegment(dir, platform)
    if (!cleanDir || !p.isAbsolute(cleanDir)) continue
    addCandidate(p.join(cleanDir, 'dsh'))
  }
  if (home) {
    addCandidate(p.join(home, '.tycho', 'cli', 'bin', 'dsh'))
    if (platform === 'win32') addCandidate(p.join(home, '.tycho', 'cli', 'dsh'))
  }

  return candidates
}

export async function findNewerDshCandidate(opts: FindNewerDshOptions): Promise<DshCandidateMatch | undefined> {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  if (isCustomDshLauncher(opts.currentCommand, opts.args, platform)) return undefined

  const real = opts.realpath ?? (opts.exists ? (f: string) => f : realOrSelf)
  const currentResolved = opts.currentResolvedPath ?? resolveDriverPath(opts.currentCommand, env, opts)
  const currentKey = currentResolved ? normKey(real(currentResolved), platform) : undefined
  const maxAlternatives = Math.max(0, opts.maxAlternatives ?? DEFAULT_MAX_ALTERNATIVES)
  if (maxAlternatives === 0) return undefined

  const candidates = await collectDshCandidates(opts.currentCommand, opts)
  const alternatives = candidates.filter((c) => c.key !== currentKey).slice(0, maxAlternatives)
  if (!alternatives.length) return undefined

  const timeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const probe = opts.probeVersion ?? ((candidatePath: string, probeEnv: NodeJS.ProcessEnv) =>
    defaultProbeDshVersion(candidatePath, probeEnv, timeoutMs))

  const probed = await Promise.all(
    alternatives.map(async (cand) => {
      try {
        const version = await probe(cand.command, env)
        return version && version.trim() ? { ...cand, version: version.trim() } : undefined
      } catch {
        return undefined
      }
    }),
  )

  let best: { command: string; resolvedPath: string; version: string } | undefined
  for (const item of probed) {
    if (!item) continue
    if (!best) {
      best = item
      continue
    }
    const itemParsed = Boolean(parseSemver(item.version))
    const bestParsed = Boolean(parseSemver(best.version))
    if (itemParsed && (!bestParsed || compareDshSemver(item.version, best.version) > 0)) {
      best = item
    }
  }
  if (!best) return undefined

  const currentUnavailable = opts.currentAvailable === false || !currentResolved
  if (currentUnavailable) {
    return { command: best.command, resolvedPath: best.resolvedPath, version: best.version }
  }
  if (!parseSemver(opts.currentVersion)) {
    return parseSemver(best.version)
      ? { command: best.command, resolvedPath: best.resolvedPath, version: best.version }
      : undefined
  }
  if (parseSemver(best.version) && compareDshSemver(best.version, opts.currentVersion) > 0) {
    return { command: best.command, resolvedPath: best.resolvedPath, version: best.version }
  }
  return undefined
}

export async function healDshDriver(params: {
  driver: { id: string; command: string; args?: string[] }
  currentResolvedPath?: string
  currentDiscovered: DiscoverResult
  runtimeEnv: NodeJS.ProcessEnv
  discoverNext: (nextCommand: string) => Promise<DiscoverResult>
  saveDriverCommand?: (id: string, previous: string, command: string) => Promise<void>
  isStale?: () => boolean
  opts?: DshCandidateOptions
}): Promise<{ command: string; resolvedPath?: string; discovered: DiscoverResult; healed: boolean }> {
  const { driver, currentResolvedPath, currentDiscovered, runtimeEnv, discoverNext, saveDriverCommand, isStale, opts } = params
  const prevCommand = driver.command
  const candidate = await findNewerDshCandidate({
    ...opts,
    env: opts?.env ?? runtimeEnv,
    currentCommand: prevCommand,
    currentResolvedPath,
    currentVersion: currentDiscovered.version,
    currentAvailable: currentDiscovered.available,
    args: driver.args,
  })
  if (!candidate || candidate.command === prevCommand || isStale?.()) {
    return { command: prevCommand, resolvedPath: currentResolvedPath, discovered: currentDiscovered, healed: false }
  }
  const nextDiscovered = await discoverNext(candidate.command).catch((): DiscoverResult => ({ available: false }))
  if (isStale?.() || (!nextDiscovered.available && currentDiscovered.available)) {
    return { command: prevCommand, resolvedPath: currentResolvedPath, discovered: currentDiscovered, healed: false }
  }
  const nextResolvedPath = resolveDriverPath(candidate.command, runtimeEnv, opts) ?? candidate.resolvedPath
  if (saveDriverCommand) {
    await saveDriverCommand(driver.id, prevCommand, candidate.command).catch(() => {})
  }
  return { command: candidate.command, resolvedPath: nextResolvedPath, discovered: nextDiscovered, healed: true }
}

export function driverFreshnessSignature(
  drivers: ReadonlyArray<{
    id: string
    version?: string
    available?: boolean
    resolvedPath?: string
    updatePlan?: { key?: string }
    login?: boolean
  }>,
): string {
  return JSON.stringify(
    drivers.map((d) => [d.id, d.version ?? null, d.available ?? null, d.resolvedPath ?? null, d.updatePlan?.key ?? null, d.login ?? null]),
  )
}

export function createIdleReprobeTimer(
  intervalMs: number | undefined,
  canRun: () => boolean,
  run: () => Promise<unknown>,
): NodeJS.Timeout | undefined {
  const ms = intervalMs ?? DEFAULT_REPROBE_INTERVAL_MS
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  let busy = false
  const timer = setInterval(() => {
    if (busy || !canRun()) return
    busy = true
    void run().catch(() => {}).finally(() => { busy = false })
  }, ms)
  timer.unref()
  return timer
}
