import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import YAML from 'yaml'
import { ensure, required } from '../contracts/errors.ts'
import type {
  Control, DiscoverResult, GatewaySpec, HarnessAdapter, InstalledDriver, NativeCommand, NativeConfig,
  Open, Option, ProbeStatus, ThreadPreview, ThreadPreviewTurn, ThreadSummary,
} from '../contracts/native.ts'
import { profileFromEmail } from '../modules/identity/discover.ts'
import { sanitizeGatewayUrl } from '../modules/identity/gateway.ts'
import { cliPrefix, extractSemver, listAcpSessions, normalizeAcpUsage, openACP, parseConfigOptions, previewAcpSession, probeCli } from './acp.ts'
import { buildDshManagedEnv, createTempDshManagedPatch, headless } from './dsh-headless.ts'
import { findGitRoot, scanSkillFrontmatter, type SkillScanRoot } from './skill-frontmatter.ts'
import { help, mergeAuthModelsControl, pipe, probeCwdOf, secretsFromConfig, type Row } from './stdio.ts'

export const DSH_STICKY_WARNING =
  'DSH 权限预设会由原生端持久化写入会话文件（session.v4.jsonl.zstd）。' +
  '一旦切换到高权限（如 danger-full-access），后续留空/继承不会自动回退，必须显式切回安全模式（workspace-write 或 read-only）。'

const DSH_PROTOCOLS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages'])
const SAFE_RESET_ALIASES = new Set(['reset', 'safe', 'default', 'safe-reset'])
const PRESET_DESC: Record<string, string> = {
  'read-only': '只读沙箱，变更与执行需确认（安全模式）',
  'workspace-write': '工作区可写，高风险操作需确认（默认安全模式）',
  'danger-full-access': '完全访问且免确认（会持久化写入原生会话文件 session.v4.jsonl.zstd）',
}

const MAX_DSH_COMPRESSED_BYTES = 16 * 1024 * 1024, MAX_DSH_DECOMPRESSED_BYTES = 32 * 1024 * 1024
const MAX_DSH_CONFIG_FILE_BYTES = 1024 * 1024, DSH_PROBE_TIMEOUT_MS = 10_000
const DSH_SESSION_FILENAMES = ['session.v4.jsonl.zstd', 'session.v4.jsonl'] as const
const DSH_THREAD_ID_RE = /^[^\x00-\x1f\\/\r\n]{1,256}$/
const DSH_SYSTEM_REMINDER_RE = /^\s*<system-reminder>/i
const isRiskyPreset = (id: string) => /danger|full-access|never|bypass|yolo/i.test(id)
const resolveDshHome = (env: NodeJS.ProcessEnv | undefined) => env?.DSH_HOME || join(env?.HOME ?? env?.USERPROFILE ?? homedir(), '.dsh')
const sameWorkspace = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
const isZstdMagic = (buf: Buffer, o = 0) =>
  buf.length - o >= 4 &&
  ((buf[o] === 0x28 && buf[o + 1] === 0xb5 && buf[o + 2] === 0x2f && buf[o + 3] === 0xfd) ||
    ((buf[o]! & 0xf0) === 0x50 && buf[o + 1] === 0x2a && buf[o + 2] === 0x4d && buf[o + 3] === 0x18))

export function decompressDshSessionBuffer(buf: Buffer, maxOutputLength = MAX_DSH_DECOMPRESSED_BYTES): string | undefined {
  if (!buf.length || buf.length > MAX_DSH_COMPRESSED_BYTES) return undefined
  if (!isZstdMagic(buf, 0)) return buf.length <= maxOutputLength ? buf.toString('utf8') : undefined
  try { return zstdDecompressSync(buf, { maxOutputLength }).toString('utf8') }
  catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') return undefined }
  const boundaries: number[] = []
  for (let i = 4; i <= buf.length - 4; i++) if (isZstdMagic(buf, i)) boundaries.push(i)
  boundaries.push(buf.length)
  const parts: Buffer[] = []
  for (let pos = 0, total = 0; pos < buf.length && total < maxOutputLength; ) {
    let advanced = false
    for (const end of boundaries) {
      if (end <= pos) continue
      try {
        const out = zstdDecompressSync(buf.subarray(pos, end), { maxOutputLength: maxOutputLength - total })
        parts.push(out); total += out.length; pos = end; advanced = true; break
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') return undefined
      }
    }
    if (!advanced) break
  }
  return parts.length ? Buffer.concat(parts).toString('utf8') : undefined
}

const parseDshJsonl = (text: string): Row[] =>
  text.split(/\r?\n/).flatMap((raw) => {
    const line = raw.trim()
    if (!line) return []
    try { const v = JSON.parse(line); return v && typeof v === 'object' ? [v as Row] : [] } catch { return [] }
  })

type ParsedDshSession = { file: string; rows: Row[]; id?: string; cwd?: string; createdAt?: number; generation: number; mtimeMs: number }

function readDshSessionFile(
  file: string, expectedThreadId: string | undefined, expectedCwd: string | undefined, requireHeaderCwd: boolean,
): ParsedDshSession | undefined {
  let st
  try { st = lstatSync(file) } catch { return undefined }
  if (!st.isFile() || st.size === 0 || st.size > MAX_DSH_COMPRESSED_BYTES) return undefined
  let text: string | undefined
  try { text = decompressDshSessionBuffer(readFileSync(file)) } catch { return undefined }
  const rows = text ? parseDshJsonl(text) : []
  if (!rows.length) return undefined
  const header = rows.find((r) => r.type === 'session')
  const id = typeof header?.id === 'string' && header.id ? header.id : undefined
  const cwd = typeof header?.cwd === 'string' && header.cwd && isAbsolute(header.cwd) ? header.cwd : undefined
  if (expectedThreadId && id && id !== expectedThreadId) return undefined
  if (expectedCwd && (cwd ? !sameWorkspace(expectedCwd, cwd) : requireHeaderCwd)) return undefined
  const generation = typeof header?.generation === 'number' ? header.generation : typeof header?.version === 'number' ? header.version : 0
  const createdAt = typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : undefined
  return { file, rows, id, cwd, createdAt, generation, mtimeMs: st.mtimeMs }
}

function findDshSessionCandidates(dshHome: string, threadId: string): Array<{ file: string; twoLevel: boolean; mtimeMs: number }> {
  if (!threadId || !DSH_THREAD_ID_RE.test(threadId) || threadId.includes('..')) return []
  const root = join(dshHome, 'sessions')
  if (!existsSync(root)) return []
  const out: Array<{ file: string; twoLevel: boolean; mtimeMs: number }> = []
  const add = (file: string, twoLevel: boolean) => {
    try { const st = lstatSync(file); if (st.isFile()) out.push({ file, twoLevel, mtimeMs: st.mtimeMs }) } catch {}
  }
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      for (const name of DSH_SESSION_FILENAMES) add(e.name === threadId ? join(root, e.name, name) : join(root, e.name, threadId, name), e.name !== threadId)
    }
  } catch { return [] }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function loadDshSession(dshHome: string, threadId: string, cwd?: string): ParsedDshSession | undefined {
  let best: ParsedDshSession | undefined
  for (const cand of findDshSessionCandidates(dshHome, threadId)) {
    const parsed = readDshSessionFile(cand.file, threadId, cwd, cand.twoLevel)
    if (parsed && (!best || parsed.generation > best.generation || (parsed.generation === best.generation && parsed.mtimeMs > best.mtimeMs))) best = parsed
  }
  return best
}

export function computeEffectiveDshPermission(rows: Row[]): string | undefined {
  let preset: string | undefined, sandboxMode: string | undefined, approvalPolicy: string | undefined
  for (const row of rows) {
    if (row.type === 'permission/preset' && typeof row.data?.preset === 'string' && row.data.preset) {
      preset = row.data.preset
      sandboxMode = preset === 'read-only' || preset === 'workspace-write' || preset === 'danger-full-access' ? preset : undefined
      approvalPolicy = preset === 'danger-full-access' ? 'never' : sandboxMode ? 'ask' : undefined
    } else if (row.type === 'sandbox/mode' && typeof row.data?.mode === 'string' && row.data.mode) sandboxMode = row.data.mode
    else if (row.type === 'approval/policy' && typeof row.data?.policy === 'string' && row.data.policy) approvalPolicy = row.data.policy
  }
  if (sandboxMode === 'danger-full-access' || approvalPolicy === 'never') return 'danger-full-access'
  if (sandboxMode && (isRiskyPreset(sandboxMode) || sandboxMode === 'read-only' || sandboxMode === 'workspace-write')) return sandboxMode
  return preset
}

export function readPersistedDshPermission(dshHome: string, threadId: string, cwd?: string): string | undefined {
  const session = loadDshSession(dshHome, threadId, cwd)
  return session ? computeEffectiveDshPermission(session.rows) : undefined
}

function buildPresetOptions(dump: string): Option[] {
  const permission = dump.split(/^- id: /m).find((part) => /^permission\r?\n/.test(part))
  if (!permission?.includes('@deepseek-ai/dsh-permission-presets') || !dump.includes('DSH_PERMISSION_MODE')) return []
  return [...permission.matchAll(/^ {6}([\w-]+):\s*$/gm)].map(([, id]) => ({
    id: id!, label: id!, description: PRESET_DESC[id!], ...(isRiskyPreset(id!) ? { risky: true } : {}),
  }))
}

const DSH_MODEL_ID_RE = /^[a-zA-Z0-9][\w.:/-]*$/

function buildModelOptions(dump: string, installed?: InstalledDriver): Option[] {
  const found = new Map<string, Option>()
  const add = (rawId: unknown, rawLabel?: unknown, rawDesc?: unknown) => {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (!id || !DSH_MODEL_ID_RE.test(id) || found.has(id)) return
    const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : id
    const description = typeof rawDesc === 'string' && rawDesc.trim() ? rawDesc.trim() : undefined
    found.set(id, { id, label, ...(description ? { description } : {}) })
  }
  const collect = (entry: Row | undefined) => {
    if (!entry || typeof entry !== 'object' || entry.disabled === true) return
    const cfg = entry.config && typeof entry.config === 'object' ? (entry.config as Row) : entry
    const prov = typeof cfg.provider === 'string' && cfg.provider.trim() ? cfg.provider.trim() : undefined
    add(cfg.model, undefined, prov)
    if (Array.isArray(cfg.models)) {
      for (const m of cfg.models) {
        if (typeof m === 'string') add(m, undefined, prov)
        else if (m && typeof m === 'object') {
          const item = m as Row
          add(item.id ?? item.value ?? item.model, item.name ?? item.label, item.description ?? prov)
        }
      }
    } else if (cfg.models && typeof cfg.models === 'object') {
      for (const [k, v] of Object.entries(cfg.models as Row)) {
        const r = v && typeof v === 'object' ? (v as Row) : undefined
        add(r?.id ?? r?.model ?? k, r?.name ?? r?.label, r?.description ?? prov)
      }
    }
  }
  let parsedOk = false
  if (dump.trim()) {
    try {
      const parsed = YAML.parse(dump, { customTags: [{ tag: 'tag:yaml.org,2002:js', identify: () => false, resolve: () => undefined }] }) as unknown
      const rank = (e: Row) => (e?.id === 'acp' ? 0 : e?.id === 'agent-default-model' ? 1 : 2)
      if (Array.isArray(parsed)) { parsedOk = true; for (const item of [...parsed].sort((a, b) => rank(a as Row) - rank(b as Row))) collect(item as Row) }
      else if (parsed && typeof parsed === 'object') { parsedOk = true; collect(parsed as Row) }
    } catch {}
  }
  if (!parsedOk && dump.trim()) {
    const rank = (s: string) => (/^acp\r?\n/.test(s) ? 0 : /^agent-default-model\r?\n/.test(s) ? 1 : 2)
    for (const part of dump.split(/^- id: /m).sort((a, b) => rank(a) - rank(b))) {
      const prov = /^\s+provider:\s*['"]?([a-zA-Z0-9][\w.:/-]*)['"]?\s*$/m.exec(part)?.[1]
      for (const m of part.matchAll(/^\s+model:\s*['"]?([a-zA-Z0-9][\w.:/-]*)['"]?\s*$/gm)) add(m[1], undefined, prov)
    }
  }
  if (installed?.gateway?.model) add(installed.gateway.model)
  return [...found.values()]
}

function buildDshCatalogControls(dump: string, installed?: InstalledDriver): Control[] {
  const models = buildModelOptions(dump, installed), presets = buildPresetOptions(dump)
  return [
    ...(models.length
      ? [{ id: 'model', label: '模型', category: 'model' as const, scope: 'session' as const, source: 'catalog' as const, options: models }]
      : []),
    ...(presets.length
      ? [{
        id: 'mode', label: '权限模式', scope: 'launch' as const, category: 'permission' as const, source: 'catalog' as const,
        sticky: true, requiresConfirm: presets.some((p) => p.risky), warning: DSH_STICKY_WARNING, options: presets,
      }]
      : []),
  ]
}

export function copyMinimalDshConfig(realHome: string, tempHome: string): boolean {
  let copied = false
  const copySafe = (src: string, dst: string) => {
    try {
      const st = lstatSync(src)
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_DSH_CONFIG_FILE_BYTES) return
      mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); copied = true
    } catch {}
  }
  for (const n of ['.credentials.yaml', 'config.yaml', 'config.yml']) copySafe(join(realHome, n), join(tempHome, n))
  const copyProfiles = (srcDir: string, dstDir: string, depth: number) => {
    if (depth > 3) return
    try {
      if (!lstatSync(srcDir).isDirectory() || lstatSync(srcDir).isSymbolicLink()) return
      for (const e of readdirSync(srcDir, { withFileTypes: true })) {
        if (e.isSymbolicLink() || e.name === 'sessions' || e.name === 'storages') continue
        const s = join(srcDir, e.name), d = join(dstDir, e.name)
        if (e.isDirectory()) copyProfiles(s, d, depth + 1)
        else if (e.isFile() && /\.(?:ya?ml|json)$/i.test(e.name)) copySafe(s, d)
      }
    } catch {}
  }
  copyProfiles(join(realHome, 'profiles'), join(tempHome, 'profiles'), 0)
  return copied
}

async function probeDshAcpInIsolatedHome(
  resolved: NativeConfig, realHome: string, signal: AbortSignal,
): Promise<{ controls: Control[]; provisional: boolean; error?: string }> {
  const tempHome = mkdtempSync(join(tmpdir(), 'tycho-dsh-probe-'))
  let child: ReturnType<typeof pipe> | undefined
  try {
    const copied = copyMinimalDshConfig(realHome, tempHome)
    const apiKey = resolved.env === undefined ? process.env.DEEPSEEK_API_KEY : resolved.env.DEEPSEEK_API_KEY
    const hasEnv = Boolean(
      apiKey?.trim() || resolved.env?.OPENAI_BASE_URL || resolved.env?.DEEPSEEK_BASE_URL || resolved.env?.ANTHROPIC_BASE_URL,
    )
    const pending = new Map<number, { resolve: (r: Row) => void; reject: (e: Error) => void }>()
    let seq = 0
    const pipeCfg = {
      command: resolved.command, env: { ...process.env, ...(resolved.env ?? {}), DSH_HOME: tempHome }, cwd: tempHome, signal,
    }
    child = pipe(pipeCfg, [...(resolved.args ?? []), 'acp'], (msg) => {
      if (!msg.method && msg.id != null) {
        const req = pending.get(msg.id); if (!req) return; pending.delete(msg.id)
        if (msg.error) req.reject(Error(String(msg.error.message ?? msg.error.code)))
        else req.resolve(msg.result ?? {})
      }
    })
    child.done.then((err) => { for (const req of pending.values()) req.reject(err) })
    const rpc = (method: string, params: Row, ms = 6000) => {
      const id = ++seq, w = Promise.withResolvers<Row>(), t = setTimeout(() => w.reject(Error(`${method} timeout`)), ms)
      pending.set(id, w)
      try { child!.write({ jsonrpc: '2.0', id, method, params }) } catch (e) { w.reject(e instanceof Error ? e : Error(String(e))) }
      return w.promise.finally(() => { clearTimeout(t); pending.delete(id) })
    }
    const init = await rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'tycho', version: '3' }, clientCapabilities: {} }, 5000)
    const session = await rpc('session/new', { cwd: tempHome, mcpServers: [] }, 6000)
    if (typeof session.sessionId === 'string' && (init.agentCapabilities?.sessionCapabilities?.close || init.agentCapabilities?.session_capabilities?.close)) {
      await rpc('session/close', { sessionId: session.sessionId }, 1500).catch(() => {})
    }
    const rawOptions = Array.isArray(session.configOptions) ? parseConfigOptions(session.configOptions) : []
    const effortCtrl = rawOptions.find((c) => c.id === 'effort')
    const controls: Control[] = rawOptions.filter((c) => c.options.length > 0).map(({ current, actual: _a, ...rest }) => ({
      ...rest,
      source: 'catalog' as const,
      ...(rest.id === 'model' && effortCtrl?.options.length
        ? {
          options: rest.options.map((o) =>
            rest.options.length === 1 || o.id === current ? { ...o, meta: { ...(o.meta ?? {}), efforts: effortCtrl.options } } : o,
          ),
        }
        : {}),
    }))
    return { controls, provisional: !copied && !hasEnv }
  } catch (err) {
    return { controls: [], provisional: true, error: err instanceof Error ? err.message.slice(0, 200) : 'DSH ACP 探测失败' }
  } finally {
    await child?.close().catch(() => {})
    try { rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
}

async function probeDshControlsDetailed(
  installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(DSH_PROBE_TIMEOUT_MS),
): Promise<{ controls: Control[]; probeStatus?: ProbeStatus; probeError?: string }> {
  const realHome = resolveDshHome(installed.env)
  const resolved = dshCommand({ command: installed.command, args: cliPrefix(installed.args), env: installed.env, cwd: cwd || homedir(), signal })
  const [dumpRes, acpRes] = await Promise.all([
    probeCli(resolved.command, [...(resolved.args ?? []), 'acp', '--dump-default-config'], resolved.env, signal, cwd || homedir()),
    probeDshAcpInIsolatedHome(resolved, realHome, signal),
  ])
  const dumpControls = buildDshCatalogControls(dumpRes.exit === 0 ? `${dumpRes.out}\n${dumpRes.err}` : '', installed)
  const modeCtrl = dumpControls.find((c) => c.id === 'mode')
  if (acpRes.controls.some((c) => c.id === 'model' && c.options.length > 0)) {
    return {
      controls: [...acpRes.controls.filter((c) => c.id !== 'mode'), ...(modeCtrl ? [modeCtrl] : [])],
      probeStatus: acpRes.provisional && !installed.gateway ? 'provisional' : 'ok',
    }
  }
  return dumpControls.length
    ? { controls: dumpControls, probeStatus: 'provisional' }
    : { controls: [], probeStatus: 'failed', probeError: acpRes.error || 'DSH 选项探测失败' }
}

const probeDshControls = async (installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(DSH_PROBE_TIMEOUT_MS)) =>
  (await probeDshControlsDetailed(installed, cwd, signal)).controls

/**
 * Read-only YAML frontmatter scan of DSH's 4 native skill roots (`/<skill-name>`).
 * Honestly omits built-in TUI commands (`/compact`, `/plan`, `/goal`, `/feedback`) until upstream dsh-acp supports them.
 */
export function probeDshCommands(installed: InstalledDriver, cwd?: string): NativeCommand[] {
  const env = installed.env
  const explicitHome = env?.HOME ?? env?.USERPROFILE
  const home = explicitHome ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const dshHome = env?.DSH_HOME || (explicitHome ? join(home, '.dsh') : process.env.DSH_HOME || join(home, '.dsh'))
  const agentsHome = env?.AGENTS_HOME ?? (explicitHome ? join(home, '.agents') : process.env.AGENTS_HOME ?? join(home, '.agents'))
  const roots: SkillScanRoot[] = []
  if (cwd) {
    const gitRoot = findGitRoot(cwd)
    roots.push(
      { dir: join(cwd, '.dsh', 'skills'), scope: 'repo', flatMd: true },
      { dir: join(gitRoot, '.dsh', 'skills'), scope: 'repo', flatMd: true },
      { dir: join(cwd, '.agents', 'skills'), scope: 'repo', flatMd: true },
      { dir: join(gitRoot, '.agents', 'skills'), scope: 'repo', flatMd: true },
    )
  }
  roots.push(
    { dir: join(dshHome, 'skills'), scope: 'user', flatMd: true },
    { dir: join(agentsHome, 'skills'), scope: 'user', flatMd: true },
  )
  return scanSkillFrontmatter(roots, { prefix: 'dsh', trigger: '/' })
}

const safeResetPreset = (presets: Option[]) =>
  presets.find((p) => p.id === 'workspace-write')?.id ?? presets.find((p) => p.id === 'read-only')?.id ?? presets.find((p) => !p.risky)?.id

export function resolveDshSideQuestionMode(
  settings: Record<string, string> | undefined,
  controls?: readonly Control[],
): string | undefined {
  const modeOpts = controls?.find((c) => c.id === 'mode')?.options
  const presets: Option[] = modeOpts?.length
    ? [...modeOpts]
    : Object.keys(PRESET_DESC).map((id) => ({ id, label: id, ...(isRiskyPreset(id) ? { risky: true } : {}) }))
  const rawMode = settings?.mode?.trim()
  const reset = settings?.resetPermission === 'true' || settings?.resetPermission === '1'
  if (reset || (rawMode && SAFE_RESET_ALIASES.has(rawMode))) return safeResetPreset(presets)
  return rawMode && presets.some((p) => p.id === rawMode) ? rawMode : undefined
}

// The desktop installation puts a cmd wrapper on PATH. Invoke its bundled
// CLI directly, keeping all session content off the Windows command line.
export function dshCommand(cfg: NativeConfig): NativeConfig {
  if (process.platform !== 'win32' || (!isAbsolute(cfg.command) && cfg.command !== 'dsh')) return cfg
  const pathVal = cfg.env?.PATH ?? cfg.env?.Path ?? process.env.PATH ?? process.env.Path ?? ''
  const script = isAbsolute(cfg.command) ? cfg.command : pathVal.split(delimiter).filter(isAbsolute).map((d) => join(d, 'dsh.cmd')).find(existsSync)
  if (!script || !/[\\/]dsh\.cmd$/i.test(script)) return cfg
  const root = resolve(dirname(script), '../../../..')
  const command = join(root, 'DeepSeek Harness.exe')
  if (!existsSync(command)) return cfg
  const entry = join(root, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
  return { ...cfg, command, args: ['--expose-internals', entry, ...(cfg.args ?? [])], env: { ...process.env, ...cfg.env, ELECTRON_RUN_AS_NODE: '1' } }
}

export const dsh: Open = async (initial, emit) => {
  const baseCfg = dshCommand(initial)
  const managedPatch = baseCfg.auth ? await createTempDshManagedPatch(baseCfg.auth) : undefined
  if (managedPatch) {
    baseCfg.signal.addEventListener('abort', managedPatch.cleanupSync, { once: true })
  }
  const redact = secretsFromConfig(baseCfg)
  const prefix = baseCfg.args ?? []
  const baseAcpArgs = prefix.includes('acp') ? prefix : [...prefix, 'acp']
  const args = managedPatch ? [...baseAcpArgs, '--patch', managedPatch.patchPath] : baseAcpArgs
  const cfg: NativeConfig = {
    ...baseCfg,
    args,
    env: managedPatch ? buildDshManagedEnv(baseCfg.env, baseCfg.auth!, managedPatch.secretEnv) : baseCfg.env,
    redactSecrets: redact,
  }
  const presets = buildPresetOptions(
    await help(baseCfg, [...baseAcpArgs.slice(0, baseAcpArgs.indexOf('acp')), 'acp', '--dump-default-config']),
  )
  const dshHome = resolveDshHome(cfg.env)

  let thread = cfg.thread, handoff: AbortController | undefined, panel: Control[] = []
  let stickyMode = thread ? readPersistedDshPermission(dshHome, thread, cfg.cwd) : undefined

  const show = (current = stickyMode) => {
    const options = mergeAuthModelsControl(panel.filter((c) => c.id !== 'mode'), cfg.auth?.models)
    if (presets.length) {
      options.push({
        id: 'mode', label: '权限模式', scope: 'launch', category: 'permission', source: 'cli',
        sticky: true, requiresConfirm: presets.some((p) => p.risky), warning: DSH_STICKY_WARNING,
        current, actual: current, options: presets,
      })
    }
    emit({ type: 'controls', thread, controls: options })
  }

  const connect = () => openACP({ ...cfg, thread, settings: {} }, (e) => {
    if (e.type === 'thread') { thread = e.thread; if (!stickyMode && thread) stickyMode = readPersistedDshPermission(dshHome, thread, cfg.cwd) }
    if (e.type === 'controls') { panel = e.controls ?? []; show(); return }
    emit(e)
  }, [], () => ({ args }), { normalizeUsage: normalizeAcpUsage })

  let active: Awaited<ReturnType<typeof connect>> | undefined
  try {
    active = await connect()
  } catch (err) {
    if (managedPatch) {
      baseCfg.signal.removeEventListener('abort', managedPatch.cleanupSync)
      await managedPatch.cleanup().catch(() => {})
    }
    throw err
  }
  return {
    async send(input) {
      if (handoff) throw Error('DSH 仍在工作')
      const { mode: rawMode, resetPermission, readOnly, schedule: _schedule, ...settings } = input.settings ?? cfg.settings ?? {}
      const isReadOnly = readOnly === 'true' || readOnly === '1'
      let resolvedMode: string | undefined = rawMode
      if (isReadOnly) {
        resolvedMode = presets.find((p) => p.id === 'read-only')?.id
        if (!resolvedMode) throw Error('当前 DSH 未配置只读权限预设，拒绝降级为可写模式')
      } else if (resetPermission === 'true' || resetPermission === '1' || (rawMode && SAFE_RESET_ALIASES.has(rawMode))) {
        resolvedMode = safeResetPreset(presets)
        if (!resolvedMode) throw Error('当前 DSH 未配置可重置的安全权限预设')
      }
      if (!resolvedMode) { active ??= await connect(); return active.send({ ...input, settings }) }
      const targetMode = resolvedMode
      if (!thread) active ??= await connect()
      const sessionId = thread
      if (!presets.some((p) => p.id === targetMode) || !sessionId) throw Error('当前 DSH 不支持这个权限模式')
      handoff = new AbortController()
      try {
        if (Object.keys(settings).length) { active ??= await connect(); await active.configure(settings) }
        if (active) { await active.close(); active = undefined }
        await headless(cfg, (e) => { if (e.type === 'start') { stickyMode = targetMode; show(stickyMode) } emit(e) },
          sessionId, input, targetMode, handoff.signal, { approvalPolicy: isRiskyPreset(targetMode) ? undefined : 'ask' })
        stickyMode = readPersistedDshPermission(dshHome, sessionId, cfg.cwd) ?? targetMode
        show(stickyMode)
      } finally { handoff = undefined }
    },
    async respond(...respondArgs) {
      if (handoff) {
        throw Object.assign(
          Error('DSH headless 权限切换模式不支持交互式审批响应；请取消当前回合后切回 ACP 会话或显式选择安全权限模式。'),
          { code: 'DSH_HEADLESS_NO_INTERACTIVE_APPROVAL' },
        )
      }
      if (!active) throw Object.assign(Error('当前无活跃的 DSH ACP 会话，无法响应审批请求'), { code: 'DSH_NO_ACTIVE_SESSION' })
      await active.respond(...respondArgs)
    },
    async cancel() { handoff?.abort(); await active?.cancel() },
    async close() {
      handoff?.abort()
      await active?.close()
      if (managedPatch) {
        baseCfg.signal.removeEventListener('abort', managedPatch.cleanupSync)
        await managedPatch.cleanup().catch(() => {})
      }
    },
  }
}
export const open: Open = dsh

function inspectDshCredentials(env: NodeJS.ProcessEnv | undefined): Partial<DiscoverResult> {
  if ((env === undefined ? process.env.DEEPSEEK_API_KEY : env.DEEPSEEK_API_KEY)?.trim()) return { login: true, note: 'DEEPSEEK_API_KEY' }
  const credPath = join(resolveDshHome(env), '.credentials.yaml')
  if (!existsSync(credPath)) return { login: false }
  try {
    const parsed = YAML.parse(readFileSync(credPath, 'utf8')) as Row | null
    if (!parsed || typeof parsed !== 'object') return { login: false }
    for (const [k, v] of Object.entries((parsed.records ?? {}) as Row)) {
      if (!/^deepseek-account/i.test(k)) continue
      const payload = (v as Row)?.payload as Row | undefined
      if (typeof (payload?.token ?? payload?.accessToken) === 'string' && String(payload?.token ?? payload?.accessToken).trim()) {
        return payload?.email ? { ...profileFromEmail('dsh', payload.email), note: 'DeepSeek Account' } : { login: true, note: 'DeepSeek Account' }
      }
    }
    return typeof parsed.refs?.DEEPSEEK_API_KEY === 'string' && parsed.refs.DEEPSEEK_API_KEY.trim()
      ? { login: true, note: 'DEEPSEEK_API_KEY' }
      : { login: false }
  } catch { return {} }
}

function extractDshText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) {
    return value.filter((p) => p?.type === 'text' && typeof p.text === 'string' && p.text).map((p) => p.text as string).join('\n\n').trim() || undefined
  }
  return value && typeof value === 'object' ? extractDshText((value as Row).content ?? (value as Row).text) : undefined
}

function parseDshTurns(rows: Row[]): { title?: string; turns: ThreadPreviewTurn[]; preset?: string } {
  const turns: ThreadPreviewTurn[] = []
  let title: string | undefined, idx = 0
  for (const row of rows) {
    if (row.type === 'session/title' && typeof row.data?.title === 'string' && row.data.title.trim()) { title = row.data.title.trim(); continue }
    const at = typeof row.time === 'number' && Number.isFinite(row.time) ? Math.round(row.time) : undefined
    if (row.type === 'user/message' || row.type === 'message/user' || row.data?.role === 'user') {
      const kind = row.data?.source && typeof row.data.source === 'object' ? row.data.source.kind : undefined
      if (typeof kind === 'string' && kind !== 'user') continue
      const text = extractDshText(row.data?.content ?? row.data?.text)
      if (!text || (!kind && DSH_SYSTEM_REMINDER_RE.test(text))) continue
      turns.push({ id: typeof row.data?.id === 'string' ? row.data.id : `u-${++idx}`, role: 'user', text, ...(at !== undefined ? { at } : {}) })
    } else if (row.type === 'assistant/message' || row.type === 'message/assistant' || row.data?.role === 'assistant') {
      const text = extractDshText(row.data?.message ?? row.data?.content ?? row.data?.text)
      if (!text) continue
      const msgId = typeof row.data?.message?.id === 'string' ? row.data.message.id : undefined
      turns.push({ id: msgId ?? `a-${++idx}`, role: 'assistant', text, state: 'completed', ...(at !== undefined ? { at } : {}) })
    }
  }
  const fallbackTitle = turns.find((t) => t.role === 'user')?.text.split(/\r?\n/)[0]?.trim().slice(0, 120)
  return { title: title ?? fallbackTitle, turns, preset: computeEffectiveDshPermission(rows) }
}

function listLocalDshSessions(dshHome: string, cwd: string | undefined, limit: number): ThreadSummary[] {
  const dir = join(dshHome, 'sessions')
  if (!existsSync(dir)) return []
  const candidates: Array<{ id: string; file: string; mtimeMs: number }> = []
  const pickFile = (folder: string) => DSH_SESSION_FILENAMES.map((n) => join(folder, n)).find((f) => existsSync(f))
  const add = (id: string, file: string | undefined) => {
    if (!file) return
    try { const st = lstatSync(file); if (st.isFile()) candidates.push({ id, file, mtimeMs: st.mtimeMs }) } catch {}
  }
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const l1 = pickFile(join(dir, e.name))
      if (l1) { add(e.name, l1); continue }
      for (const sub of readdirSync(join(dir, e.name), { withFileTypes: true })) {
        if (sub.isDirectory()) add(sub.name, pickFile(join(dir, e.name, sub.name)))
      }
    }
  } catch { return [] }
  const items: ThreadSummary[] = [], seen = new Set<string>()
  for (const c of candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (items.length >= limit) break
    if (seen.has(c.id)) continue
    const session = readDshSessionFile(c.file, c.id, cwd, true)
    if (!session) continue
    const parsed = parseDshTurns(session.rows)
    seen.add(c.id)
    items.push({
      id: session.id ?? c.id, cwd: session.cwd, title: parsed.title, createdAt: session.createdAt,
      updatedAt: Math.round(c.mtimeMs), turnCount: parsed.turns.length, source: 'dsh-local',
    })
  }
  return items
}

function previewLocalDshSession(dshHome: string, threadId: string, cwd: string | undefined, limit: number): ThreadPreview | null {
  const session = loadDshSession(dshHome, threadId, cwd)
  if (!session) return null
  const { title, turns, preset } = parseDshTurns(session.rows)
  const controls: Control[] | undefined = preset
    ? [{
      id: 'mode', label: '权限模式', scope: 'launch', category: 'permission', source: 'cli',
      sticky: true, warning: DSH_STICKY_WARNING, current: preset, actual: preset,
      options: [{ id: preset, label: preset, ...(isRiskyPreset(preset) ? { risky: true } : {}) }],
    }]
    : undefined
  return {
    id: session.id ?? threadId, cwd: session.cwd ?? cwd, title,
    turns: turns.slice(-Math.max(1, limit)), totalTurns: turns.length, ...(controls ? { controls } : {}),
  }
}

export const dshAdapter: HarnessAdapter = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  open: dsh,
  signInArgs: (installed) => (installed.loginArgs?.length ? installed.loginArgs : undefined),
  configureGateway(installed, gateway: GatewaySpec): InstalledDriver {
    const origin = sanitizeGatewayUrl(gateway.origin)
    const api = gateway.api ? required(gateway.api, '网关协议', 64) : 'openai-completions'
    ensure(DSH_PROTOCOLS.has(api), '工具与网关协议不匹配')
    const id = gateway.id === undefined ? undefined : required(gateway.id, '网关编号', 128)
    if (id) ensure(/^[a-z0-9_][a-z0-9_.-]*$/i.test(id), '网关编号无效')
    const model = gateway.model === undefined ? undefined : required(gateway.model, '模型', 160)
    if (model) ensure(/^[\w:/.-]+$/.test(model), '模型名称无效')
    const existingEnv = installed.env ?? {}, nextEnv: NodeJS.ProcessEnv = { ...existingEnv }
    if (api === 'anthropic-messages') {
      if (existingEnv.ANTHROPIC_BASE_URL) ensure(sanitizeGatewayUrl(existingEnv.ANTHROPIC_BASE_URL) === origin, '原生网关地址与本机登记不一致')
      nextEnv.ANTHROPIC_BASE_URL = origin
      if (model) nextEnv.ANTHROPIC_MODEL = model
    } else {
      if (existingEnv.OPENAI_BASE_URL) ensure(sanitizeGatewayUrl(existingEnv.OPENAI_BASE_URL) === origin, '原生网关地址与本机登记不一致')
      if (existingEnv.DEEPSEEK_BASE_URL) ensure(sanitizeGatewayUrl(existingEnv.DEEPSEEK_BASE_URL) === origin, '原生网关地址与本机登记不一致')
      nextEnv.OPENAI_BASE_URL = origin
      nextEnv.DEEPSEEK_BASE_URL = origin
    }
    const result: InstalledDriver = { ...installed, gateway: { ...gateway, id, origin, api, model }, account: id ?? origin, env: nextEnv }
    delete result.identity
    delete result.login
    return result
  },
  probeControls(installed, cwd) {
    return probeDshControls(installed, cwd)
  },
  probeCommands(installed, cwd) {
    return Promise.resolve(probeDshCommands(installed, cwd))
  },
  async discover(installed): Promise<DiscoverResult> {
    const signal = AbortSignal.timeout(DSH_PROBE_TIMEOUT_MS)
    const probeCwd = probeCwdOf(installed)
    const resolved = dshCommand({ command: installed.command, args: cliPrefix(installed.args), env: installed.env, cwd: probeCwd || homedir(), signal })
    const ver = await probeCli(resolved.command, [...(resolved.args ?? []), '--version'], resolved.env, signal)
    const version = ver.exit === 0 ? extractSemver(`${ver.out}\n${ver.err}`) : undefined
    const result: DiscoverResult = { available: ver.exit === 0, version, canSignIn: false, canSignOut: false }
    if (!result.available) { if (ver.err.trim()) result.note = ver.err.trim().slice(-240); return result }
    const scannedCommands = probeDshCommands(installed, probeCwd)
    if (scannedCommands.length) result.commands = scannedCommands
    const probed = await probeDshControlsDetailed(installed, probeCwd, signal).catch((err) => ({
      controls: [] as Control[],
      probeStatus: 'failed' as const,
      probeError: err instanceof Error ? err.message.slice(0, 200) : 'DSH 选项探测失败',
    }))
    if (probed.controls.length) result.controls = probed.controls
    if (probed.probeStatus) result.probeStatus = probed.probeStatus
    if (probed.probeError) result.probeError = probed.probeError
    if (installed.gateway) return { ...result, account: installed.gateway.id ?? installed.gateway.origin }
    return { ...result, ...inspectDshCredentials(installed.env) }
  },
  async listThreads(installed, cwd, limit = 20): Promise<ThreadSummary[]> {
    const resolved = dshCommand({
      command: installed.command, args: installed.args, env: installed.env, cwd: cwd || homedir(), signal: AbortSignal.timeout(8000),
    })
    const prefix = resolved.args ?? []
    const acpArgs = prefix.includes('acp') ? prefix : [...prefix, 'acp']
    const acpList = await listAcpSessions(
      { ...installed, command: resolved.command, args: resolved.args, env: resolved.env }, acpArgs, cwd, limit, 'dsh-acp',
    )
    return acpList.length ? acpList : listLocalDshSessions(resolveDshHome(installed.env), cwd, limit)
  },
  async previewThread(installed, threadId, cwd, limit = 20): Promise<ThreadPreview | null> {
    const local = previewLocalDshSession(resolveDshHome(installed.env), threadId, cwd, limit)
    if (local) return local
    const resolved = dshCommand({
      command: installed.command, args: installed.args, env: installed.env, cwd: cwd || homedir(), signal: AbortSignal.timeout(8000),
    })
    const prefix = resolved.args ?? []
    const acpArgs = prefix.includes('acp') ? prefix : [...prefix, 'acp']
    return previewAcpSession(
      { ...installed, command: resolved.command, args: resolved.args, env: resolved.env }, acpArgs, threadId, cwd, limit,
    )
  },
  normalizeUsage: normalizeAcpUsage,
}
