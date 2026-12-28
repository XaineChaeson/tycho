import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import YAML from 'yaml'
import { ensure, required } from '../contracts/errors.ts'
import type { Control, DiscoverResult, GatewaySpec, HarnessAdapter, InstalledDriver, NativeConfig, Open, Option, ThreadPreview, ThreadPreviewTurn, ThreadSummary } from '../contracts/native.ts'
import { profileFromEmail } from '../modules/identity/discover.ts'
import { sanitizeGatewayUrl } from '../modules/identity/gateway.ts'
import { cliPrefix, extractSemver, listAcpSessions, normalizeAcpUsage, openACP, previewAcpSession, probeCli } from './acp.ts'
import { headless } from './dsh-headless.ts'
import { help, type Row } from './stdio.ts'

export const DSH_STICKY_WARNING =
  'DSH 权限预设会由原生端持久化写入会话文件（session.v4.jsonl.zstd）。一旦切换到高权限（如 danger-full-access），后续留空/继承不会自动回退，必须显式切回安全模式（workspace-write 或 read-only）。'

const DSH_PROTOCOLS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages'])
const SAFE_RESET_ALIASES = new Set(['reset', 'safe', 'default', 'safe-reset'])
const PRESET_DESC: Record<string, string> = {
  'read-only': '只读沙箱，变更与执行需确认（安全模式）',
  'workspace-write': '工作区可写，高风险操作需确认（默认安全模式）',
  'danger-full-access': '完全访问且免确认（会持久化写入原生会话文件 session.v4.jsonl.zstd）',
}

const isRiskyPreset = (id: string) => /danger|full-access|never|bypass|yolo/i.test(id)
const resolveDshHome = (env: NodeJS.ProcessEnv | undefined) => env?.DSH_HOME || join(env?.HOME ?? env?.USERPROFILE ?? homedir(), '.dsh')

function readPersistedDshEvents(dshHome: string, threadId: string): Row[] | undefined {
  if (!threadId || /[\\/]|\.\./.test(threadId)) return undefined
  const file = join(dshHome, 'sessions', threadId, 'session.v4.jsonl.zstd')
  if (!existsSync(file)) return undefined
  try {
    const raw = zstdDecompressSync(readFileSync(file)).toString('utf8').trim()
    return raw ? raw.split(/\r?\n/).flatMap((l) => { try { return l.trim() ? [JSON.parse(l) as Row] : [] } catch { return [] } }) : []
  } catch { return undefined }
}

export function readPersistedDshPermission(dshHome: string, threadId: string): string | undefined {
  let preset: string | undefined
  for (const row of readPersistedDshEvents(dshHome, threadId) ?? []) {
    if (row.type === 'permission/preset' && typeof row.data?.preset === 'string') preset = row.data.preset
  }
  return preset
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
    if (typeof rawId !== 'string') return
    const id = rawId.trim()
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
        else if (m && typeof m === 'object') add((m as Row).id ?? (m as Row).value ?? (m as Row).model, (m as Row).name ?? (m as Row).label, (m as Row).description ?? prov)
      }
    } else if (cfg.models && typeof cfg.models === 'object') {
      for (const [k, v] of Object.entries(cfg.models as Row)) {
        const row = v && typeof v === 'object' ? (v as Row) : undefined
        add(row?.id ?? row?.model ?? k, row?.name ?? row?.label, row?.description ?? prov)
      }
    }
  }
  let parsedOk = false
  if (dump.trim()) {
    try {
      const parsed = YAML.parse(dump, { customTags: [{ tag: 'tag:yaml.org,2002:js', identify: () => false, resolve: () => undefined }] }) as unknown
      if (Array.isArray(parsed)) {
        parsedOk = true
        const rank = (e: Row) => (e?.id === 'acp' ? 0 : e?.id === 'agent-default-model' ? 1 : 2)
        for (const item of [...parsed].sort((a, b) => rank(a as Row) - rank(b as Row))) collect(item as Row)
      } else if (parsed && typeof parsed === 'object') {
        parsedOk = true
        collect(parsed as Row)
      }
    } catch {
      // Fall back to line scan below.
    }
  }
  if (!parsedOk && dump.trim()) {
    const parts = dump.split(/^- id: /m)
    const ordered = [...parts].sort((a, b) => (/^acp\r?\n/.test(a) ? 0 : /^agent-default-model\r?\n/.test(a) ? 1 : 2) - (/^acp\r?\n/.test(b) ? 0 : /^agent-default-model\r?\n/.test(b) ? 1 : 2))
    for (const part of ordered) {
      const prov = /^\s+provider:\s*['"]?([a-zA-Z0-9][\w.:/-]*)['"]?\s*$/m.exec(part)?.[1]
      for (const m of part.matchAll(/^\s+model:\s*['"]?([a-zA-Z0-9][\w.:/-]*)['"]?\s*$/gm)) add(m[1], undefined, prov)
    }
  }
  if (installed?.gateway?.model) add(installed.gateway.model)
  return [...found.values()]
}

function buildDshCatalogControls(dump: string, installed?: InstalledDriver): Control[] {
  const controls: Control[] = []
  const models = buildModelOptions(dump, installed)
  if (models.length) {
    controls.push({ id: 'model', label: '模型', category: 'model', scope: 'session', source: 'catalog', options: models })
  }
  const presets = buildPresetOptions(dump)
  if (presets.length) {
    controls.push({
      id: 'mode', label: '权限模式', scope: 'launch', category: 'permission', source: 'catalog',
      sticky: true, requiresConfirm: presets.some((p) => p.risky), warning: DSH_STICKY_WARNING, options: presets,
    })
  }
  return controls
}

async function probeDshControls(installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(7000)): Promise<Control[]> {
  const resolved = dshCommand({ command: installed.command, args: cliPrefix(installed.args), env: installed.env, cwd: cwd || homedir(), signal })
  const res = await probeCli(resolved.command, [...(resolved.args ?? []), 'acp', '--dump-default-config'], resolved.env, signal, cwd || homedir())
  return buildDshCatalogControls(res.exit === 0 ? `${res.out}\n${res.err}` : '', installed)
}

const safeResetPreset = (presets: Option[]) =>
  presets.find((p) => p.id === 'workspace-write')?.id ?? presets.find((p) => p.id === 'read-only')?.id ?? presets.find((p) => !p.risky)?.id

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
  const cfg = dshCommand(initial), prefix = cfg.args ?? []
  const args = prefix.includes('acp') ? prefix : [...prefix, 'acp']
  const presets = buildPresetOptions(await help(cfg, [...args.slice(0, args.indexOf('acp')), 'acp', '--dump-default-config']))
  const dshHome = resolveDshHome(cfg.env)

  let thread = cfg.thread, handoff: AbortController | undefined, panel: Control[] = []
  let stickyMode = thread ? readPersistedDshPermission(dshHome, thread) : undefined

  const show = (current = stickyMode) => {
    const options = panel.filter((c) => c.id !== 'mode')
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
    if (e.type === 'thread') { thread = e.thread; if (!stickyMode && thread) stickyMode = readPersistedDshPermission(dshHome, thread) }
    if (e.type === 'controls') { panel = e.controls ?? []; show(); return }
    emit(e)
  }, [], () => ({ args }), { normalizeUsage: normalizeAcpUsage })

  let active: Awaited<ReturnType<typeof connect>> | undefined = await connect()
  return {
    async send(input) {
      if (handoff) throw Error('DSH 仍在工作')
      const { mode: rawMode, resetPermission, readOnly, schedule: _schedule, ...settings } = input.settings ?? cfg.settings ?? {}
      const isReadOnly = readOnly === 'true' || readOnly === '1'
      let resolvedMode: string | undefined = rawMode
      if (isReadOnly) {
        resolvedMode = presets.find((p) => p.id === 'read-only')?.id ?? safeResetPreset(presets)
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
        stickyMode = readPersistedDshPermission(dshHome, sessionId) ?? targetMode
        show(stickyMode)
      } finally { handoff = undefined }
    },
    async respond(...respondArgs) {
      if (handoff) throw Object.assign(Error('DSH headless 权限切换模式不支持交互式审批响应；请取消当前回合后切回 ACP 会话或显式选择安全权限模式。'), { code: 'DSH_HEADLESS_NO_INTERACTIVE_APPROVAL' })
      if (!active) throw Object.assign(Error('当前无活跃的 DSH ACP 会话，无法响应审批请求'), { code: 'DSH_NO_ACTIVE_SESSION' })
      await active.respond(...respondArgs)
    },
    async cancel() { handoff?.abort(); await active?.cancel() },
    async close() { handoff?.abort(); await active?.close() },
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

function listLocalDshSessions(dshHome: string, limit: number): ThreadSummary[] {
  const dir = join(dshHome, 'sessions')
  if (!existsSync(dir)) return []
  const items: ThreadSummary[] = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name, 'session.v4.jsonl.zstd')
      if (entry.isDirectory() && existsSync(file)) items.push({ id: entry.name, updatedAt: Math.round(statSync(file).mtimeMs), source: 'dsh-local' })
    }
  } catch { return [] }
  return items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit)
}

function previewLocalDshSession(dshHome: string, threadId: string, cwd: string | undefined, limit: number): ThreadPreview | null {
  const rows = readPersistedDshEvents(dshHome, threadId)
  if (!rows) return null
  const turns: ThreadPreviewTurn[] = []
  let preset: string | undefined, idx = 0
  for (const row of rows) {
    if (row.type === 'permission/preset' && typeof row.data?.preset === 'string') preset = row.data.preset
    const text = typeof row.data?.text === 'string' ? row.data.text : typeof row.data?.content === 'string' ? row.data.content : undefined
    if (!text) continue
    if (row.type === 'user/message' || row.type === 'message/user' || row.data?.role === 'user') turns.push({ id: `u-${++idx}`, role: 'user', text })
    else if (row.type === 'assistant/message' || row.type === 'message/assistant' || row.data?.role === 'assistant') turns.push({ id: `a-${++idx}`, role: 'assistant', text, state: 'completed' })
  }
  const controls: Control[] | undefined = preset
    ? [{ id: 'mode', label: '权限模式', scope: 'launch', category: 'permission', source: 'cli', sticky: true, warning: DSH_STICKY_WARNING, current: preset, actual: preset, options: [{ id: preset, label: preset, ...(isRiskyPreset(preset) ? { risky: true } : {}) }] }]
    : undefined
  return { id: threadId, cwd, title: turns.find((t) => t.role === 'user')?.text.slice(0, 120), turns: turns.slice(-Math.max(1, limit)), totalTurns: turns.length, ...(controls ? { controls } : {}) }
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
  async discover(installed): Promise<DiscoverResult> {
    const signal = AbortSignal.timeout(7000)
    const resolved = dshCommand({ command: installed.command, args: cliPrefix(installed.args), env: installed.env, cwd: homedir(), signal })
    const ver = await probeCli(resolved.command, [...(resolved.args ?? []), '--version'], resolved.env, signal)
    const version = ver.exit === 0 ? extractSemver(`${ver.out}\n${ver.err}`) : undefined
    const result: DiscoverResult = { available: ver.exit === 0, version, canSignIn: false }
    if (!result.available) { if (ver.err.trim()) result.note = ver.err.trim().slice(-240); return result }
    const controls = await probeDshControls(installed, undefined, signal).catch(() => [])
    if (controls.length) result.controls = controls
    if (installed.gateway) return { ...result, account: installed.gateway.id ?? installed.gateway.origin }
    return { ...result, ...inspectDshCredentials(installed.env) }
  },
  async listThreads(installed, cwd, limit = 20): Promise<ThreadSummary[]> {
    const resolved = dshCommand({ command: installed.command, args: installed.args, env: installed.env, cwd: cwd || homedir(), signal: AbortSignal.timeout(8000) })
    const prefix = resolved.args ?? []
    const acpList = await listAcpSessions({ ...installed, command: resolved.command, args: resolved.args, env: resolved.env }, prefix.includes('acp') ? prefix : [...prefix, 'acp'], cwd, limit, 'dsh-acp')
    return acpList.length ? acpList : listLocalDshSessions(resolveDshHome(installed.env), limit)
  },
  async previewThread(installed, threadId, cwd, limit = 20): Promise<ThreadPreview | null> {
    const local = previewLocalDshSession(resolveDshHome(installed.env), threadId, cwd, limit)
    if (local) return local
    const resolved = dshCommand({ command: installed.command, args: installed.args, env: installed.env, cwd: cwd || homedir(), signal: AbortSignal.timeout(8000) })
    const prefix = resolved.args ?? []
    return previewAcpSession({ ...installed, command: resolved.command, args: resolved.args, env: resolved.env }, prefix.includes('acp') ? prefix : [...prefix, 'acp'], threadId, cwd, limit)
  },
  normalizeUsage: normalizeAcpUsage,
}
