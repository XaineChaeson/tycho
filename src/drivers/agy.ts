import { stripVTControlCharacters } from 'node:util'
import { ensure, required } from '../contracts/errors.ts'
import type { Control, DiscoverResult, GatewaySpec, HarnessAdapter, Input, InstalledDriver, Open, Option, ThreadPreview, ThreadSummary, Usage } from '../contracts/native.ts'
import { profileFromEmail } from '../modules/identity/discover.ts'
import { sanitizeGatewayUrl } from '../modules/identity/gateway.ts'
import { cliPrefix, extractSemver, listAcpSessions, normalizeAcpUsage, openACP, previewAcpSession, probeCli } from './acp.ts'
import { help } from './stdio.ts'

export const AGY_TURBO_FLAG = '--dangerously-skip-permissions'
export const AGY_TURBO_WARNING =
  'Turbo 会跳过大多数权限确认，仅对单次显式确认的回合生效；不会从会话/话题默认设置、定时任务或重试继承，回合结束、切换模式或重启后自动重置。'

const INTERNAL_TURBO_KEYS = new Set(['confirmTurbo', 'turboConfirm', 'turbo_confirm', 'confirm', 'trigger', 'origin', 'source', 'retry', 'schedule'])
const MAX_SEEN_TURN_IDS = 1000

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

function parseAgyModeOptions(helpText: string): Option[] {
  const match = /^\s*--mode\b[^\n]*\(([^)\n]+)\)/m.exec(helpText)
  if (!match || !/[,|]/.test(match[1]!)) return []
  return match[1]!
    .replace(/^choices:/i, '')
    .split(/[,|]/)
    .map((s) => s.trim().replaceAll('"', ''))
    .filter((s) => /^[a-zA-Z][\w-]*$/.test(s))
    .map((id) => ({ id, label: id }))
}

function buildAgyCatalogControls(mainHelp: string, acpHelp: string): Control[] {
  const supportsTurbo = /^\s*--dangerously-skip-permissions(?:\s|$)/m.test(acpHelp)
  const seen = new Set<string>()
  const options: Option[] = []
  for (const opt of [...parseAgyModeOptions(acpHelp), ...parseAgyModeOptions(mainHelp)]) {
    if (seen.has(opt.id)) continue
    seen.add(opt.id)
    options.push(opt)
  }
  if (supportsTurbo && !seen.has('turbo')) {
    options.push({
      id: 'turbo',
      label: 'Turbo',
      description: 'Antigravity 会跳过大多数权限确认，仅限单次显式确认开启，不会继承。',
      risky: true,
    })
  }
  if (!options.length) return []
  return [{
    id: 'mode',
    label: '权限模式',
    category: 'mode',
    scope: options.some((o) => o.id !== 'turbo') ? 'session' : 'launch',
    source: 'catalog',
    ...(supportsTurbo ? { requiresConfirm: true, warning: AGY_TURBO_WARNING } : {}),
    options,
  }]
}

async function probeAgyControls(installed: InstalledDriver, cwd?: string, signal = AbortSignal.timeout(7000)): Promise<Control[]> {
  const prefix = cliPrefix(installed.args)
  const [mainRes, acpRes] = await Promise.all([
    probeCli(installed.command, [...prefix, '--help'], installed.env, signal, cwd),
    probeCli(installed.command, [...prefix, 'acp', '--help'], installed.env, signal, cwd),
  ])
  const mainHelp = mainRes.exit === 0 ? `${mainRes.out}\n${mainRes.err}` : ''
  const acpHelp = acpRes.exit === 0 ? `${acpRes.out}\n${acpRes.err}` : ''
  return buildAgyCatalogControls(mainHelp, acpHelp)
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
  const seenTurnIds = new Set<string>()
  const decorateControls = (controls: Control[]): Control[] =>
    controls.map((c) =>
      c.id === 'mode' && supportsTurbo
        ? { ...c, requiresConfirm: true, warning: AGY_TURBO_WARNING, options: c.options.map((o) => (o.id === 'turbo' ? { ...o, risky: true } : o)) }
        : c,
    )

  const session = await openACP(
    { ...cfg, settings: safeBaseSettings },
    emit,
    launchOptions,
    (mode) => ({ args: mode === 'turbo' ? [...acpArgs, AGY_TURBO_FLAG] : acpArgs }),
    { decorateControls, normalizeUsage: normalizeAgyUsage },
  )

  return {
    async send(input: Input) {
      const rawSettings = input.settings ?? safeBaseSettings
      const isReadOnly =
        rawSettings.readOnly === 'true' ||
        rawSettings.readOnly === '1' ||
        safeBaseSettings.readOnly === 'true' ||
        safeBaseSettings.readOnly === '1'
      const requestedTurbo = input.settings?.mode === 'turbo'
      let allowTurbo = false
      if (requestedTurbo && !isReadOnly) {
        if (!supportsTurbo) throw Error('当前 Antigravity CLI 不支持 Turbo 模式')
        if (isAutomatedOrRetry(input, seenTurnIds)) allowTurbo = false
        else if (hasExplicitTurboConfirm(input.settings)) allowTurbo = true
        else if (baseRequestedTurbo) allowTurbo = false
        else throw Error('开启 Turbo 必须由本人单次显式确认（confirmTurbo=true）')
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
      try { await session.send({ ...input, settings: cleanSettings }) }
      finally { if (allowTurbo) await session.resetLaunchMode().catch(() => {}) }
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
  async discover(installed): Promise<DiscoverResult> {
    const canSignIn = Boolean(agyAdapter.signInArgs?.(installed))
    const signal = AbortSignal.timeout(7000)
    const prefix = cliPrefix(installed.args)
    const ver = await probeCli(installed.command, [...prefix, '--version'], installed.env, signal)
    const version = ver.exit === 0 ? extractSemver(`${ver.out}\n${ver.err}`) : undefined
    const result: DiscoverResult = { available: ver.exit === 0, version, canSignIn }
    if (!result.available) {
      if (ver.err.trim()) result.note = ver.err.trim().slice(-240)
      return result
    }
    const controlsPromise = probeAgyControls(installed, undefined, signal).catch(() => [])
    if (installed.gateway) {
      const controls = await controlsPromise
      return { ...result, account: installed.gateway.id ?? installed.gateway.origin, ...(controls.length ? { controls } : {}) }
    }
    if (installed.args?.some((arg) => !['acp', '--stdio', '--disable-telemetry'].includes(arg))) {
      const controls = await controlsPromise
      return controls.length ? { ...result, controls } : result
    }
    if (!isAtLeast164(version)) {
      const controls = await controlsPromise
      return { ...result, note: '需要 agy >= 1.6.4 以探测账号状态', ...(controls.length ? { controls } : {}) }
    }
    const [status, controls] = await Promise.all([
      probeCli(installed.command, [...prefix, 'login', '--status'], installed.env, signal),
      controlsPromise,
    ])
    Object.assign(result, parseAgyStatus([status.out, status.err].filter(Boolean).join('\n'), status.exit))
    if (result.login === false && status.err.trim()) result.note = stripVTControlCharacters(status.err).trim().slice(-200)
    if (controls.length) result.controls = controls
    return result
  },
  async listThreads(installed, cwd, limit = 20): Promise<ThreadSummary[]> {
    const acpArgs = resolveAcpArgs(installed.args)
    if (cwd) {
      const acpThreads = await listAcpSessions(installed, acpArgs, cwd, limit, 'agy-acp')
      if (acpThreads.length) return acpThreads
    }
    const res = await probeCli(installed.command, [...cliPrefix(installed.args), 'conversations', 'list', '--sort', 'age', '--limit', String(Math.max(1, limit))], installed.env, AbortSignal.timeout(6000))
    if (res.exit === 0) {
      const parsed = parseAgyConversations(res.out, limit)
      if (parsed.length || !cwd) return parsed
    }
    return listAcpSessions(installed, acpArgs, cwd, limit, 'agy-acp')
  },
  previewThread(installed, threadId, cwd, limit = 20): Promise<ThreadPreview | null> {
    return previewAcpSession(installed, resolveAcpArgs(installed.args), threadId, cwd, limit)
  },
  normalizeUsage: normalizeAgyUsage,
}
