import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isAbsolute, relative } from 'node:path'
import { ensure, required } from '../contracts/errors.ts'
import type {
  Control,
  DiscoverResult,
  GatewaySpec,
  HarnessAdapter,
  Input,
  InstalledDriver,
  NativeCommand,
  NativeConfig,
  Open,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  Usage,
} from '../contracts/native.ts'
import { probeCodexCommands, probeCodexControls, type CodexSkillEntry } from './codex-controls.ts'
import { listRolloutThreads, readRolloutPreview, resolveCodexHome } from './codex-rollout.ts'
import { connect, type Client } from './codex-rpc.ts'
import { probeCwdOf, resolveSpawn, secretsFromConfig, type Row } from './stdio.ts'

export const TURN_PAGE_SIZE = 25

export function buildCodexManagedLaunch(
  cfg: Pick<NativeConfig, 'args' | 'env' | 'auth' | 'redactSecrets' | 'settings'>,
): { args: string[]; env: NodeJS.ProcessEnv | undefined; redactSecrets: string[] } {
  const baseArgs = [...(cfg.args ?? [])]
  const redact = secretsFromConfig(cfg)
  if (!cfg.auth) {
    return { args: baseArgs, env: cfg.env, redactSecrets: redact }
  }
  const baseUrl = cfg.auth.providerUrl || 'https://api.openai.com/v1'
  const wireApi = cfg.auth.api === 'openai-completions' ? 'chat' : 'responses'
  const overrideArgs = [
    '-c',
    'model_provider="tycho_managed"',
    '-c',
    'model_providers.tycho_managed.name="Tycho Managed"',
    '-c',
    `model_providers.tycho_managed.base_url=${JSON.stringify(baseUrl)}`,
    '-c',
    'model_providers.tycho_managed.env_key="TYCHO_MANAGED_API_KEY"',
    '-c',
    `model_providers.tycho_managed.wire_api=${JSON.stringify(wireApi)}`,
  ]
  if (cfg.auth.models?.[0] && !cfg.settings?.model) {
    ensure(/^[A-Za-z0-9._:/@+-]{1,128}$/.test(cfg.auth.models[0]), '托管模型标识无效', 400, 'INVALID_MODEL_ID')
    overrideArgs.push('-c', `model=${JSON.stringify(cfg.auth.models[0])}`)
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(cfg.env ?? {}),
    TYCHO_MANAGED_API_KEY: cfg.auth.secret,
  }
  return { args: [...baseArgs, ...overrideArgs], env, redactSecrets: redact }
}

export type CodexRpcCommandName = 'compact' | 'review' | 'plan' | 'default' | 'fork' | 'revert'
const CODEX_RPC_COMMANDS = new Set<CodexRpcCommandName>(['compact', 'review', 'plan', 'default', 'fork', 'revert'])

export function sanitizeGatewayOrigin(raw: unknown): string {
  const value = required(raw, '网关地址', 512)
  ensure(!/[\s?#\\@]/.test(value), '请仅填写网关服务地址')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw Error('网关地址无效')
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  ensure(url.protocol === 'https:' || (url.protocol === 'http:' && local), '远程网关需要 HTTPS')
  ensure(!url.username && !url.password && /^\/[a-z0-9./_-]*$/i.test(url.pathname), '网关地址不支持登录资料')
  return (url.origin + url.pathname).replace(/\/+$/, '')
}

export function codexProfileFromEmail(email: unknown): Partial<DiscoverResult> {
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
  return {
    login: true,
    account: `${local}@${domain[0]}***.${domain.split('.').at(-1)}`,
    identity: createHash('sha256').update(JSON.stringify(['codex', email.toLowerCase(), ''])).digest('hex'),
  }
}

export function toEpochMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return value > 0 && value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

export function resolveCodexSkills(input: Input, discovered: CodexSkillEntry[]): Array<{ name: string; path: string }> {
  const resolved: Array<{ name: string; path: string }> = []
  const seen = new Set<string>()
  const explicitNames = new Set<string>()
  const push = (name: string, path: string, explicit = false) => {
    const key = `${name}\0${path}`
    if (!name || !path || seen.has(key)) return
    seen.add(key)
    if (explicit) explicitNames.add(name)
    resolved.push({ name, path })
  }
  for (const ref of input.skills ?? []) {
    if (!ref?.name) continue
    const cleanName = ref.name.replace(/^\$/, '').trim()
    if (!cleanName) continue
    if (ref.path) {
      push(cleanName, ref.path, true)
    } else {
      const match = discovered.find((s) => s.name === cleanName)
      if (match?.path) push(match.name, match.path, true)
    }
  }
  if (discovered.length > 0 && input.text.includes('$')) {
    const tokenRe = /(?:^|[\s(])\$([a-zA-Z0-9][a-zA-Z0-9._:-]*)/g
    let m: RegExpExecArray | null
    while ((m = tokenRe.exec(input.text)) !== null) {
      const token = m[1]!
      if (explicitNames.has(token)) continue
      const match = discovered.find((s) => s.name === token)
      if (match?.path) push(match.name, match.path)
    }
  }
  return resolved
}

export function parseCodexRpcCommand(input: Input): { name: CodexRpcCommandName; args: string } | null {
  if (input.command) {
    const rawId = input.command.id?.trim() ?? ''
    let name = rawId.startsWith('codex:rpc:')
      ? rawId.slice('codex:rpc:'.length).toLowerCase()
      : input.command.name.replace(/^\//, '').trim().toLowerCase()
    if (name === 'undo') name = 'revert'
    if (CODEX_RPC_COMMANDS.has(name as CodexRpcCommandName)) {
      let args = typeof input.command.args === 'string' ? input.command.args.trim() : ''
      if (!args) {
        const m = /^\/[a-zA-Z0-9_-]+(?:\s+([\s\S]*))?$/.exec(input.text.trimStart())
        if (m?.[1]) args = m[1].trim()
      }
      return { name: name as CodexRpcCommandName, args }
    }
  }
  const m = /^\/(compact|review|plan|default|fork|revert)(?:\s+([\s\S]*))?$/i.exec(input.text.trimStart())
  if (!m) return null
  return { name: m[1]!.toLowerCase() as CodexRpcCommandName, args: (m[2] ?? '').trim() }
}

export function parseCodexReviewTarget(args: string): Row {
  const trimmed = args.trim()
  if (!trimmed || /^uncommitted(?:\s+changes)?$/i.test(trimmed)) {
    return { type: 'uncommittedChanges' }
  }
  const branchMatch = /^(?:branch|base|base-branch)\s+(\S+)$/i.exec(trimmed)
  if (branchMatch) {
    return { type: 'baseBranch', branch: branchMatch[1] }
  }
  const commitMatch = /^commit\s+([0-9a-f]{4,64})(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (commitMatch) {
    return {
      type: 'commit',
      sha: commitMatch[1],
      ...(commitMatch[2]?.trim() ? { title: commitMatch[2].trim() } : {}),
    }
  }
  return { type: 'custom', instructions: trimmed }
}

export function parts({ text, files }: Input, skills: Array<{ name: string; path: string }> = []) {
  return [
    { type: 'text', text, text_elements: [] },
    ...skills.map((s) => ({ type: 'skill', name: s.name, path: s.path })),
    ...(files ?? []).map((f) =>
      f.mime?.startsWith('image/')
        ? { type: 'localImage', path: f.path }
        : { type: 'mention', name: f.name, path: f.path },
    ),
  ]
}

export const textOf = (items: Row[]) => (items ?? []).filter((i) => i.type === 'text').map((i) => i.text).join('\n')

export const visible = (i: Row) =>
  !i.hidden && !i.isMeta && !i.moderation?.moderated && (!i.moderation?.display || i.moderation.display.mode === 'show')

export function activity(item: Row): string | undefined {
  switch (item.type) {
    case 'commandExecution':
      return '命令'
    case 'fileChange':
      return item.changes?.map((c: Row) => c.path).join('、') || '文件变更'
    case 'mcpToolCall':
      return [item.server, item.tool].join(' · ')
    case 'dynamicToolCall':
      return item.tool
    case 'collabAgentToolCall':
      return `子代理 · ${item.tool}`
    case 'webSearch':
      return item.query
    case 'plan':
      return item.text
    case 'contextCompaction':
      return '压缩上下文'
    case 'enteredReviewMode':
      return item.review ? `开始代码评审 · ${item.review}` : '开始代码评审'
    case 'exitedReviewMode':
      return item.review ? `完成代码评审 · ${item.review}` : '完成代码评审'
  }
}

const nonNeg = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

export function normalizeCodexUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, any>
  const nested = obj.usage?.last ?? obj.usage ?? obj.last ?? obj
  if (!nested || typeof nested !== 'object') return undefined
  const input = nonNeg(nested.inputTokens ?? nested.input_tokens ?? nested.promptTokenCount)
  const output = nonNeg(nested.outputTokens ?? nested.output_tokens ?? nested.candidatesTokenCount)
  if (input === undefined && output === undefined) return undefined
  const cached = nonNeg(nested.cachedInputTokens ?? nested.cached_input_tokens ?? nested.cache_read_input_tokens)
  const written = nonNeg(nested.cacheCreationInputTokens ?? nested.cache_creation_input_tokens)
  const cost = nonNeg(obj.cost ?? nested.cost)
  const durationMs = nonNeg(obj.durationMs ?? nested.durationMs)
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cached !== undefined ? { cached } : {}),
    ...(written !== undefined ? { written } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

export async function fetchTurns(
  call: (method: string, params?: Row) => Promise<Row>,
  threadId: string,
  maxTurns: number,
  pageSize: number,
  stopAtTurnId?: string,
  shouldAbort?: () => boolean,
): Promise<Row[] | null> {
  const turns: Row[] = []
  let cursor: string | undefined
  do {
    const limit = Math.min(pageSize, maxTurns - turns.length)
    if (limit <= 0) break
    const page = await call('thread/turns/list', { threadId, limit, cursor, itemsView: 'full', deferImages: true })
    if (shouldAbort?.()) return null
    if (Array.isArray(page.data)) turns.push(...page.data)
    cursor = page.nextCursor
  } while (cursor && turns.length < maxTurns && (!stopAtTurnId || !turns.some((t) => t.id === stopAtTurnId)))
  return turns
}

function buildChildEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined
  return env.PATH || env.Path ? env : { ...process.env, ...env }
}

async function withRpc<T>(
  installed: InstalledDriver,
  cwd: string,
  timeoutMs: number,
  run: (rpc: Client) => Promise<T>,
): Promise<T> {
  const cfg: NativeConfig = {
    command: installed.command,
    args: installed.args,
    cwd,
    env: buildChildEnv(installed.env),
    signal: AbortSignal.timeout(timeoutMs),
  }
  const rpc = await connect(cfg, () => {}, () => {})
  try {
    return await run(rpc)
  } finally {
    await rpc.close()
  }
}

function probeCommand(installed: InstalledDriver, args: string[], signal: AbortSignal) {
  const target = resolveSpawn(installed.command, [...(installed.args ?? []), ...args])
  return new Promise<{ out: string; err: string; exit: number | null }>((resolve) => {
    const child = execFile(
      target.file,
      target.args,
      {
        cwd: tmpdir(),
        env: buildChildEnv(installed.env) ?? process.env,
        signal,
        windowsHide: true,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        encoding: 'utf8',
        maxBuffer: 65536,
      },
      (error, stdout, stderr) =>
        resolve({
          out: stdout || '',
          err: stderr || '',
          exit: !error ? 0 : typeof error.code === 'number' ? error.code : null,
        }),
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

export function mapTurnsToPreview(turns: Row[]): ThreadPreviewTurn[] {
  const output: ThreadPreviewTurn[] = []
  for (const turn of turns) {
    const at = toEpochMs(turn.completedAt ?? turn.startedAt)
    for (const entry of (turn.items ?? []) as Row[]) {
      if (!visible(entry)) continue
      if (entry.type === 'userMessage') {
        const text = textOf(entry.content)
        if (text) output.push({ id: entry.id ?? `${turn.id}:user`, role: 'user', text, at })
      } else if (
        entry.type === 'agentMessage' &&
        entry.text &&
        entry.phase !== 'commentary' &&
        entry.delivery !== 'async'
      ) {
        const prev = output.at(-1)
        if (prev?.role === 'assistant' && prev.id === `${turn.id}:assistant`) {
          prev.text = `${prev.text}\n\n${entry.text}`
        } else {
          output.push({ id: `${turn.id}:assistant`, role: 'assistant', text: entry.text, at, state: turn.status })
        }
      }
    }
  }
  return output
}

export function createCodexAdapter(open: Open): HarnessAdapter {
  const adapter: HarnessAdapter = {
    id: 'codex',
    label: 'Codex',
    open,

    signInArgs(installed) {
      if (installed.loginArgs?.length) return installed.loginArgs
      if (installed.gateway) return undefined
      return ['login', '--device-auth']
    },

    signOutArgs(installed) {
      if (installed.gateway) return undefined
      return ['logout']
    },

    configureGateway(installed, gateway: GatewaySpec): InstalledDriver {
      const origin = sanitizeGatewayOrigin(gateway.origin)
      const api = gateway.api ? required(gateway.api, '网关协议', 64) : 'openai-responses'
      ensure(api === 'openai-responses', '工具与网关协议不匹配')
      const id = gateway.id ? required(gateway.id, '网关编号', 128) : undefined
      if (id) ensure(/^[a-z0-9_][a-z0-9_.-]*$/i.test(id), '网关编号无效')
      const model = gateway.model === undefined ? undefined : required(gateway.model, '模型', 160)
      if (model) ensure(/^[\w:/.-]+$/.test(model), '模型名称无效')

      const existingEnv = installed.env ?? {}
      if (existingEnv.OPENAI_BASE_URL) {
        ensure(sanitizeGatewayOrigin(existingEnv.OPENAI_BASE_URL) === origin, '原生网关地址与本机登记不一致')
      }
      const result: InstalledDriver = {
        ...installed,
        gateway: { ...gateway, id, origin, api, model },
        account: id ?? origin,
        env: { ...existingEnv, OPENAI_BASE_URL: origin },
      }
      delete result.identity
      delete result.login
      return result
    },

    async probeControls(installed, cwd): Promise<Control[]> {
      try {
        return await withRpc(installed, cwd || tmpdir(), 7000, (rpc) => probeCodexControls(rpc, cwd || tmpdir()))
      } catch {
        return []
      }
    },

    async probeCommands(installed, cwd, opts): Promise<NativeCommand[]> {
      try {
        return await withRpc(installed, cwd || tmpdir(), 7000, (rpc) =>
          probeCodexCommands(rpc, cwd || tmpdir(), { forceReload: opts?.forceReload }),
        )
      } catch {
        return []
      }
    },

    async discover(installed): Promise<DiscoverResult> {
      const canSignIn = Boolean(adapter.signInArgs?.(installed))
      const canSignOut = Boolean(adapter.signOutArgs?.(installed))
      const probeCwd = probeCwdOf(installed) || tmpdir()
      const { out, err, exit } = await probeCommand(installed, ['--version'], AbortSignal.timeout(7000))
      const version = exit === 0 ? /\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(`${out}\n${err}`)?.[1] : undefined
      const result: DiscoverResult = { available: exit === 0, version, canSignIn, canSignOut }
      if (!result.available) {
        const note = err.trim().slice(-240)
        if (note) result.note = note
        return result
      }
      if (installed.gateway || installed.args?.some((a) => !['acp', '--stdio', '--disable-telemetry'].includes(a))) {
        const probed = await withRpc(installed, probeCwd, 7000, async (rpc) => {
          const [controls, commands] = await Promise.all([
            probeCodexControls(rpc, probeCwd, 4000).catch(() => []),
            probeCodexCommands(rpc, probeCwd, { timeoutMs: 4000 }).catch(() => []),
          ])
          return { controls, commands }
        }).catch(() => ({ controls: [] as Control[], commands: [] as NativeCommand[] }))
        return {
          ...result,
          ...(installed.gateway ? { account: installed.gateway.id ?? installed.gateway.origin } : {}),
          ...(probed.commands.length ? { commands: probed.commands } : {}),
          ...(probed.controls.length
            ? { controls: probed.controls, probeStatus: 'ok' as const }
            : { probeStatus: 'failed' as const, probeError: 'Codex 选项探测失败' }),
        }
      }
      try {
        await withRpc(installed, probeCwd, 7000, async (rpc) => {
          const [acctRes, controls, commands] = await Promise.all([
            rpc.call('account/read', { refreshToken: false }, 5000).catch(() => undefined),
            probeCodexControls(rpc, probeCwd, 4000).catch(() => []),
            probeCodexCommands(rpc, probeCwd, { timeoutMs: 4000 }).catch(() => []),
          ])
          const account = acctRes?.account
          if (account === null) result.login = false
          else if (account?.type === 'apiKey') result.login = true
          else if (account?.type === 'chatgpt') {
            Object.assign(result, codexProfileFromEmail(account.email))
            if (typeof account.planType === 'string' && account.planType) result.plan = account.planType
          }
          if (result.login) {
            const limits = await rpc.call('account/rateLimits/read', {}, 3000).catch(() => undefined)
            if (limits && typeof limits === 'object') result.usage = limits as Record<string, unknown>
          }
          if (commands.length) result.commands = commands
          if (controls.length) {
            result.controls = controls
            result.probeStatus = 'ok'
          } else {
            result.probeStatus = 'failed'
            result.probeError = 'Codex 未返回可用选项'
          }
        })
      } catch (err) {
        result.probeStatus = 'failed'
        result.probeError = err instanceof Error ? err.message.slice(0, 200) : 'Codex RPC 探测失败'
      }
      return result
    },

    async listThreads(installed, cwd, limit = 30): Promise<ThreadSummary[]> {
      try {
        return await withRpc(installed, cwd || tmpdir(), 10_000, async (rpc) => {
          const threads: ThreadSummary[] = []
          let cursor: string | undefined
          do {
            const page = await rpc.call(
              'thread/list',
              { cwd, modelProviders: [], currentAccountOnly: false, limit: Math.min(limit, 50), cursor },
              8000,
            )
            for (const t of (page.data ?? []) as Row[]) {
              if (!t?.id || t.archived || t.ephemeral) continue
              threads.push({
                id: t.id,
                cwd: t.cwd,
                title: t.name ?? t.preview ?? undefined,
                createdAt: toEpochMs(t.createdAt),
                updatedAt: toEpochMs(t.updatedAt ?? t.recencyAt),
                active: Boolean(t.status?.type && t.status.type !== 'idle'),
                turnCount: Array.isArray(t.turns) && t.turns.length ? t.turns.length : undefined,
                source: t.source ?? 'app-server',
              })
              if (threads.length >= limit) break
            }
            cursor = page.nextCursor
          } while (cursor && threads.length < limit)
          return threads.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit)
        })
      } catch {
        return listRolloutThreads(resolveCodexHome(installed.env), cwd, limit)
      }
    },

    async previewThread(installed, threadId, cwd, limit = 20): Promise<ThreadPreview | null> {
      try {
        return await withRpc(installed, cwd || tmpdir(), 10_000, async (rpc) => {
          const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false }, 6000)
          if (!thread?.id) return null
          if (cwd && (!isAbsolute(thread.cwd) || relative(cwd, thread.cwd) !== '')) return null
          const turns =
            (await fetchTurns((m, p) => rpc.call(m, p, 6000), threadId, Math.max(limit, 1), TURN_PAGE_SIZE)) ?? []
          const previewTurns = mapTurnsToPreview(turns.reverse())
          return {
            id: thread.id,
            cwd: thread.cwd,
            title: thread.name ?? thread.preview ?? previewTurns.find((t) => t.role === 'user')?.text.slice(0, 120),
            active: Boolean(thread.status?.type && thread.status.type !== 'idle'),
            turns: previewTurns.slice(-limit),
            totalTurns: previewTurns.length,
          }
        })
      } catch {
        return readRolloutPreview(resolveCodexHome(installed.env), threadId, cwd, limit)
      }
    },

    normalizeUsage: normalizeCodexUsage,
  }
  return adapter
}
