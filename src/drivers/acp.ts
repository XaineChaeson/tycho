import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  Control,
  DiscoverResult,
  Emit,
  HarnessAdapter,
  Input,
  InstalledDriver,
  Native,
  NativeCommand,
  NativeConfig,
  Open,
  Option,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  Usage,
} from '../contracts/native.ts'
import { menuOrder, mergeAuthModelsControl, pipe, resolveSpawn, scrubSecrets, secretsFromConfig, turns, type Row } from './stdio.ts'

export type ProbeOutput = { out: string; err: string; exit: number | null }
export type BeforeDispatchError = Error & { beforeDispatch: true }

export function markBeforeDispatch(err: unknown): BeforeDispatchError {
  const e = err instanceof Error ? err : Error(String(err))
  ;(e as BeforeDispatchError).beforeDispatch = true
  return e as BeforeDispatchError
}

export function isBeforeDispatchError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { beforeDispatch?: unknown }).beforeDispatch === true)
}

export type AcpHooks = {
  decorateControls?: (controls: Control[], ctx: { processMode?: string }) => Control[]
  normalizeUsage?: (raw: unknown) => Usage | undefined
  authenticateMethodId?: string
}
export type AcpSession = Native & {
  configure(settings: Record<string, string>): Promise<void>
  resetLaunchMode(): Promise<void>
  respond: NonNullable<Native['respond']>
  cancel: NonNullable<Native['cancel']>
}

export function cliPrefix(args: string[] | undefined): string[] {
  if (!args?.length) return []
  const idx = args.indexOf('acp')
  return (idx >= 0 ? args.slice(0, idx) : args).filter((a) => a !== '--stdio' && a !== '--disable-telemetry')
}

export function probeCli(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv | undefined,
  signal: AbortSignal,
  cwd = tmpdir(),
): Promise<ProbeOutput> {
  const spawnEnv = env && !env.PATH && !env.Path ? { ...process.env, ...env } : env
  const target = resolveSpawn(command, args)
  return new Promise((resolve) => {
    const child = execFile(
      target.file,
      target.args,
      { cwd, env: spawnEnv, signal, windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments, encoding: 'utf8', maxBuffer: 256 * 1024 },
      (error, out, err) => {
        const exit = !error ? 0 : typeof (error as NodeJS.ErrnoException).code === 'number' ? Number(error.code) : null
        resolve({ out: out || '', err: err || '', exit })
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

export const extractSemver = (text: string): string | undefined => /\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(text)?.[1]
const nonNeg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

function pickUsageSource(raw: unknown): Row | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Row
  for (const item of [obj.usage?.last, obj.usage, obj.tokenUsage?.last, obj.tokenUsage, obj.usageMetadata, obj._meta?.turnUsage, obj._meta?.usage, obj.last, obj]) {
    if (!item || typeof item !== 'object') continue
    if (['input', 'output', 'inputTokens', 'outputTokens', 'input_tokens', 'output_tokens', 'promptTokenCount', 'candidatesTokenCount', 'prompt_tokens', 'completion_tokens'].some((k) => item[k] !== undefined)) {
      return item as Row
    }
  }
  return undefined
}

export function normalizeAcpUsage(raw: unknown, fallbackDurationMs?: number): Usage | undefined {
  const src = pickUsageSource(raw)
  if (!src) return undefined
  const obj = raw as Row
  const input = nonNeg(src.input ?? src.inputTokens ?? src.input_tokens ?? src.promptTokenCount ?? src.prompt_tokens)
  const output = nonNeg(src.output ?? src.outputTokens ?? src.output_tokens ?? src.candidatesTokenCount ?? src.completion_tokens)
  if (input === undefined && output === undefined) return undefined
  const cached = nonNeg(src.cached ?? src.cachedInputTokens ?? src.cached_input_tokens ?? src.cacheReadInputTokens ?? src.cache_read_input_tokens ?? src.cachedContentTokenCount ?? src.prompt_tokens_details?.cached_tokens)
  const written = nonNeg(src.written ?? src.cacheCreationInputTokens ?? src.cache_creation_input_tokens)
  const cost = nonNeg(obj.cost ?? src.cost ?? src.totalCostUsd ?? src.total_cost_usd)
  const durationMs = nonNeg(obj.durationMs ?? src.durationMs ?? fallbackDurationMs)
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cached !== undefined ? { cached } : {}),
    ...(written !== undefined ? { written } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function select(items: Row[], group = ''): Option[] {
  return items.flatMap((v): Option[] => {
    if (Array.isArray(v.options)) return select(v.options, v.name ?? v.group)
    const id = v.value ?? v.modeId ?? v.modelId ?? v.id
    return typeof id === 'string' ? [{ id, label: (group ? `${group} / ` : '') + (v.name || v.label || id), description: v.description }] : []
  })
}

const key = (id: string) => (['thought_level', 'reasoning_effort'].includes(id) ? 'effort' : id)

function inferCategory(id: string, rawCategory?: unknown): Control['category'] {
  const v = String(rawCategory ?? id).toLowerCase()
  if (v === 'model') return 'model'
  if (v === 'effort' || v === 'thought_level' || v === 'reasoning_effort') return 'effort'
  if (v === 'permission' || v === 'permissions' || v === 'approval' || v === 'sandbox') return 'permission'
  return v === 'mode' ? 'mode' : 'other'
}

function hasConfigPayload(data: Row): boolean {
  return Boolean(Array.isArray(data.configOptions) || data.models || data.modes || typeof data.currentModeId === 'string' || typeof data.currentModelId === 'string')
}

function extractText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') || undefined
  return content && typeof content === 'object' && typeof (content as Row).text === 'string' ? ((content as Row).text as string) : undefined
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 && value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function sameCwd(expected: string, actual: string | undefined): boolean {
  if (!actual || !isAbsolute(actual)) return false
  try {
    const rel = process.platform === 'win32'
      ? relative(expected.toLowerCase(), actual.toLowerCase())
      : relative(expected, actual)
    return rel === ''
  } catch { return false }
}

const VALID_ACP_THREAD_ID_RE = /^[^\x00-\x1f\\/\r\n]{1,256}$/

function isValidAcpThreadId(threadId: string): boolean {
  return Boolean(threadId && VALID_ACP_THREAD_ID_RE.test(threadId) && !threadId.includes('..'))
}

export function parseConfigOptions(list: Row[]): Control[] {
  return list.filter((f) => f?.id && Array.isArray(f.options)).map((f): Control => {
    const id = key(f.id)
    const options = select(f.options)
    const current = typeof f.currentValue === 'string' ? f.currentValue : undefined
    return {
      id,
      label: f.name ?? id,
      current,
      actual: current,
      options: id === 'effort' ? menuOrder(options) : options,
      scope: 'session',
      category: inferCategory(id, f.category),
      source: 'session',
    }
  })
}

export function parseAvailableCommands(list: unknown): NativeCommand[] {
  if (!Array.isArray(list)) return []
  const out: NativeCommand[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Row
    const name = typeof item.name === 'string' ? item.name.replace(/^\//, '').trim() : ''
    if (!name) continue
    const dedupeKey = name.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined
    const hint =
      typeof item.input?.hint === 'string' && item.input.hint.trim()
        ? item.input.hint.trim()
        : typeof item.argumentHint === 'string' && item.argumentHint.trim()
          ? item.argumentHint.trim()
          : undefined
    const metaObj = item._meta && typeof item._meta === 'object' && !Array.isArray(item._meta) ? (item._meta as Record<string, unknown>) : undefined
    const kind: 'command' | 'skill' =
      item.kind === 'skill' || metaObj?.kind === 'skill' || typeof metaObj?.skillPath === 'string' || typeof metaObj?.path === 'string'
        ? 'skill'
        : 'command'
    const scope = typeof metaObj?.scope === 'string' ? metaObj.scope : typeof item.scope === 'string' ? item.scope : undefined
    out.push({
      id: `acp:${name}`,
      name,
      trigger: '/',
      kind,
      ...(description ? { description } : {}),
      ...(hint ? { argumentHint: hint } : {}),
      source: 'acp',
      ...(scope ? { scope } : {}),
      acceptsArgs: Boolean(hint || item.input !== undefined),
      multiSelect: kind === 'skill',
      ...(metaObj ? { meta: metaObj } : {}),
    })
  }
  return out
}

export function resolveAcpReadOnlyMode(options?: readonly Option[]): string | undefined {
  if (!options?.length) return undefined
  return (
    options.find((o) => o.id === 'read-only')?.id ??
    options.find((o) => o.id === 'plan')?.id ??
    options.find((o) => o.id === 'default')?.id
  )
}

export const acp: Open = async (cfg, emit) => {
  const args = [...(cfg.args ?? [])]
  const acpArgs = args.includes('acp') ? args : [...args, 'acp', '--stdio']
  return openACP(cfg, emit, [], () => ({ args: acpArgs }))
}
export const open: Open = acp

export async function openACP(
  cfg: NativeConfig,
  emit: Emit,
  launchOptions: Option[],
  launch: (mode: string | undefined) => { args: string[]; env?: NodeJS.ProcessEnv },
  hooks?: AcpHooks,
): Promise<AcpSession> {
  let thread = cfg.thread, processMode: string | undefined, closed = false
  let child: ReturnType<typeof pipe> | undefined
  let sequence = 0, answer = '', turnUsage: unknown, caps: Row = {}
  let loading = false, connecting = false, sessionWasResumed = false, missingReconnectTried = false
  let passiveSeq = 0, passiveTurn: string | undefined, passiveUser = '', passiveAnswer = '', passiveStarted = false
  const redact = secretsFromConfig(cfg)

  const actor = turns(emit)
  const pending = new Map<number, { resolve: (r: Row) => void; reject: (e: Error) => void }>()
  const fields = new Map<string, { control: Control; id: string; api: string }>()
  const tools = new Map<string, Row>()
  const lastToolProgress = new Map<string, string>()
  const configWaiters = new Set<() => void>()

  const recordToolCall = (u: Row) => {
    const id = typeof u.toolCallId === 'string' && u.toolCallId ? u.toolCallId : undefined
    const call: Row = id ? { ...tools.get(id), ...u, toolCallId: id } : { ...u }
    if (id) tools.set(id, call)
    const text = call.title || call.name || call.kind
    const sig = `${text ?? ''}\0${call.status ?? ''}`
    if (id && lastToolProgress.get(id) === sig) return null
    if (id) lastToolProgress.set(id, sig)
    return { call, text }
  }

  const publish = () => {
    const display = new Map<string, Control>([...fields].map(([k, v]) => [k, { ...v.control }]))
    if (launchOptions.length) {
      const base = display.get('mode')
      const options = [...(base?.options ?? []), ...launchOptions.filter((o) => !base?.options.some((x) => x.id === o.id))]
      display.set('mode', {
        id: 'mode',
        label: base?.label ?? '权限模式',
        scope: processMode || !base ? 'launch' : 'session',
        category: base?.category ?? 'mode',
        source: processMode ? 'cli' : base?.source ?? 'cli',
        options,
        current: processMode ?? base?.current,
        actual: processMode ?? base?.actual ?? base?.current,
      })
    }
    const rawControls = mergeAuthModelsControl([...display.values()], cfg.auth?.models)
    emit({ type: 'controls', thread, controls: hooks?.decorateControls ? hooks.decorateControls(rawControls, { processMode }) : rawControls })
  }

  const ensurePassiveTurn = () => (passiveTurn ??= `${loading ? 'acp-load' : 'acp-obs'}:${thread ?? 'session'}:${++passiveSeq}`)
  const flushPassiveUser = () => {
    if (!passiveUser) return
    const turn = ensurePassiveTurn(), text = passiveUser
    passiveUser = ''
    emit({ type: 'user', thread, turn, id: turn, text, key: `${turn}/user` })
  }
  const flushPassiveTurn = (closeTurn: boolean) => {
    flushPassiveUser()
    if (passiveStarted && passiveTurn) {
      if (passiveAnswer) emit({ type: 'answer', thread, turn: passiveTurn, id: passiveTurn, text: passiveAnswer, key: `${passiveTurn}/answer` })
      if (closeTurn) emit({ type: 'end', thread, turn: passiveTurn, id: passiveTurn, state: 'completed', key: `${passiveTurn}/end` })
    }
    if (closeTurn) { passiveTurn = undefined; passiveAnswer = ''; passiveStarted = false; tools.clear(); lastToolProgress.clear() }
  }

  function projectPassiveUpdate(kind: string, u: Row): void {
    if (kind === 'user_message_chunk') {
      if (passiveStarted) flushPassiveTurn(true)
      const text = extractText(u.content) ?? (typeof u.text === 'string' ? u.text : '')
      if (!text) return
      if (loading) passiveUser += text
      else { const turn = ensurePassiveTurn(); emit({ type: 'user', thread, turn, id: turn, text }) }
      return
    }
    if (kind === 'turn_complete' || kind === 'end_turn' || kind === 'agent_turn_end') return flushPassiveTurn(true)
    if (!['agent_message_chunk', 'tool_call', 'tool_call_update', 'agent_thought_chunk', 'plan'].includes(kind)) return
    flushPassiveUser()
    const turn = ensurePassiveTurn()
    if (!passiveStarted) { passiveStarted = true; emit({ type: 'start', thread, turn, id: turn, key: `${turn}/start` }) }
    if (kind === 'agent_message_chunk') {
      const text = extractText(u.content)
      if (typeof text === 'string') { passiveAnswer += text; emit({ type: 'delta', thread, turn, id: turn, text }) }
      else if (u.content) emit({ type: 'progress', thread, turn, id: turn, detail: u.content })
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const entry = recordToolCall(u)
      if (entry) emit({ type: 'progress', thread, turn, id: turn, state: entry.call.status, text: entry.text, detail: entry.call })
    } else {
      emit({ type: 'progress', thread, turn, id: turn, text: extractText(u.content), detail: kind === 'plan' ? u : undefined })
    }
  }

  function ingest(data: Row): void {
    if (Array.isArray(data.configOptions)) {
      fields.clear()
      for (const field of data.configOptions) {
        if (!field?.id || !Array.isArray(field.options)) continue
        const [control] = parseConfigOptions([field])
        if (control) fields.set(control.id, { id: field.id, api: 'config', control })
      }
    }
    for (const id of ['mode', 'model'] as const) {
      const group = data[`${id}s`]
      const options = group?.[id === 'model' ? 'availableModels' : 'availableModes']
      if (!fields.has(id) && Array.isArray(options)) {
        const current = group[id === 'model' ? 'currentModelId' : 'currentModeId']
        fields.set(id, { id, api: id, control: { id, label: id, current, actual: current, options: select(options), scope: 'session', category: id, source: 'session' } })
      }
      const current = id === 'model' ? data.currentModelId : data.currentModeId
      if (typeof current === 'string' && fields.has(id)) {
        fields.get(id)!.control.current = current
        fields.get(id)!.control.actual = current
      }
    }
    if (hasConfigPayload(data)) {
      if (!connecting) publish()
      for (const notify of [...configWaiters]) notify()
    }
    if (Array.isArray(data.availableCommands)) {
      const cmdThread = thread ?? (typeof data.sessionId === 'string' ? data.sessionId : undefined)
      emit({ type: 'commands', thread: cmdThread, commands: parseAvailableCommands(data.availableCommands) })
    }
  }

  function receive(msg: Row): void {
    const { method, params: p = {}, id } = msg
    if (!method) {
      const req = pending.get(id)
      if (!req) return
      pending.delete(id)
      if (msg.error) req.reject(Error(scrubSecrets(String(msg.error.message ?? msg.error.code), redact)))
      else { try { ingest(msg.result ?? {}); req.resolve(msg.result ?? {}) } catch (e) { req.reject(e as Error) } }
      return
    }
    if (id != null) {
      const send = (value: Row) => child?.write({ jsonrpc: '2.0', id, ...value })
      if (method !== 'session/request_permission') return send({ error: { code: -32601, message: 'Method unavailable' } })
      if (!actor.active || p.sessionId !== thread) return send({ result: { outcome: { outcome: 'cancelled' } } })
      const raw = p.toolCall ?? {}, call = { ...tools.get(raw.toolCallId), ...raw }
      const options: Option[] = (p.options ?? []).map((o: Row) => ({ id: o.optionId, label: o.name, description: o.kind }))
      actor.start()
      actor.ask(id, call.title || call.name || '原生工具申请', { tool: call.name ?? call.kind, input: call.rawInput, call }, options, (choice) =>
        send({ result: { outcome: { outcome: 'selected', optionId: choice } } }),
      )
      return
    }
    if (method === '$/cancel_request' || method === '$/cancelRequest') return actor.forget(p.requestId ?? p.id)
    if (method !== 'session/update' || !p.update || (thread && p.sessionId && p.sessionId !== thread)) return
    const u = p.update, kind = u.sessionUpdate
    if (kind === 'config_option_update' || kind === 'current_mode_update') return ingest(u)
    if (kind === 'available_commands_update') {
      const cmdThread = thread ?? (typeof p.sessionId === 'string' ? p.sessionId : undefined)
      emit({ type: 'commands', thread: cmdThread, commands: parseAvailableCommands(u.availableCommands) })
      return
    }
    if (kind === 'session_info_update') {
      const title = typeof u.title === 'string' && u.title.trim() ? u.title.trim() : undefined
      if (title) emit({ type: 'status', thread, state: 'session_info', text: title, detail: u })
      return
    }
    if (kind === 'usage_update') {
      if (actor.active && (hooks?.normalizeUsage?.(u) || pickUsageSource(u))) turnUsage = u
      const text =
        typeof u.used === 'number' && typeof u.size === 'number' && u.size > 0
          ? `上下文使用 ${Math.round((u.used / u.size) * 100)}% (${u.used}/${u.size})`
          : undefined
      if (actor.active) actor.post({ type: 'status', state: 'usage', ...(text ? { text } : {}), detail: u })
      else emit({ type: 'status', thread, state: 'usage', ...(text ? { text } : {}), detail: u })
      return
    }
    if (actor.active && (hooks?.normalizeUsage?.(u) || pickUsageSource(u))) turnUsage = u
    if (!actor.active) return projectPassiveUpdate(kind, u)
    if (kind === 'agent_message_chunk') {
      actor.start()
      const text = extractText(u.content)
      if (typeof text === 'string') { answer += text; actor.post({ type: 'delta', text }) }
      else actor.post({ type: 'progress', detail: u.content })
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      actor.start()
      const entry = recordToolCall(u)
      if (entry) actor.post({ type: 'progress', state: entry.call.status, text: entry.text, detail: entry.call })
    } else if (kind === 'agent_thought_chunk' || kind === 'plan') {
      actor.start()
      actor.post({ type: 'progress', text: extractText(u.content), detail: kind === 'plan' ? u : undefined })
    }
  }

  function call(method: string, params: Row, timeout = 30_000): Promise<Row> {
    const id = ++sequence, wait = Promise.withResolvers<Row>()
    const timer = timeout ? setTimeout(() => wait.reject(Error(`${method} 未收到响应`)), timeout) : undefined
    pending.set(id, wait)
    try { child!.write({ jsonrpc: '2.0', id, method, params }) } catch (e) { wait.reject(e instanceof Error ? e : Error(String(e))) }
    return wait.promise.finally(() => { clearTimeout(timer); pending.delete(id) })
  }

  const launchMode = (value?: string) => (launchOptions.some((x) => x.id === value) ? value : undefined)

  async function stop(): Promise<void> {
    const old = child
    if (!old) return
    if (thread && caps.sessionCapabilities?.close && !actor.active) await call('session/close', { sessionId: thread }, 2000).catch(() => {})
    await old.close()
    if (old === child) child = undefined
  }

  function waitForFields(ids: readonly string[], timeoutMs: number): Promise<void> {
    if (ids.every((id) => fields.has(id))) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        configWaiters.delete(onUpdate)
        resolve()
      }
      const onUpdate = () => {
        if (!child || ids.every((id) => fields.has(id))) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      configWaiters.add(onUpdate)
    })
  }

  async function connect(mode?: string, expectedSettings?: Record<string, string>): Promise<void> {
    await stop()
    fields.clear()
    processMode = mode
    const { args, env } = launch(mode)
    const owner = pipe({ ...cfg, env: env ?? cfg.env, redactSecrets: redact }, args, receive)
    child = owner
    owner.done.then((reason) => {
      if (owner === child) {
        child = undefined
        for (const w of pending.values()) w.reject(reason)
        for (const notify of [...configWaiters]) notify()
      }
    })
    connecting = true
    try {
      const info = await call('initialize', { protocolVersion: 1, clientInfo: { name: 'tycho', version: '3' }, clientCapabilities: {} })
      caps = info.agentCapabilities ?? {}
      if (hooks?.authenticateMethodId) {
        await call('authenticate', { methodId: hooks.authenticateMethodId })
      }
      const method = !thread ? 'new' : caps.sessionCapabilities?.resume ? 'resume' : 'load'
      sessionWasResumed = method !== 'new'
      const mcpServers = (cfg.mcp ?? []).map((s) => ({ ...s, env: Object.entries(s.env).map(([name, value]) => ({ name, value })) }))
      if (method === 'load') loading = true
      let session: Row
      try { session = await call(`session/${method}`, { cwd: cfg.cwd, mcpServers, sessionId: thread }) }
      finally { if (loading) { flushPassiveTurn(true); loading = false } }
      if (!thread) thread = session.sessionId
      if (!thread || (session.sessionId && session.sessionId !== thread)) throw Error('未接续指定的原生会话')
      emit({ type: 'thread', thread })
      if (method !== 'new') {
        const wanted = expectedSettings ?? cfg.settings
        const missing = (['model', 'effort'] as const).filter((k) => Boolean(wanted?.[k]) && !fields.has(k))
        if (missing.length) await waitForFields(missing, 800)
        if (owner !== child) throw Error('原生程序连接已断开')
      }
      connecting = false
      publish()
    } catch (e) { await owner.close(); throw e }
    finally { connecting = false }
  }

  function waitConfig(id: string, target: string, timeoutMs: number): Promise<'matched' | 'changed' | 'timeout'> {
    if (fields.get(id)?.control.current === target) return Promise.resolve('matched')
    return new Promise((resolve) => {
      let done = false
      const finish = (outcome: 'matched' | 'changed' | 'timeout') => {
        if (done) return; done = true; clearTimeout(timer); configWaiters.delete(onUpdate); resolve(outcome)
      }
      const onUpdate = () => finish(fields.get(id)?.control.current === target ? 'matched' : 'changed')
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      configWaiters.add(onUpdate)
    })
  }

  async function configure(settings: Record<string, string>): Promise<void> {
    const isReadOnly = settings.readOnly === 'true' || settings.readOnly === '1'
    const effective: Record<string, string> = { ...settings }
    delete effective.readOnly
    delete effective.schedule
    if (isReadOnly) delete effective.mode
    const mode = isReadOnly ? undefined : launchMode(effective.mode)
    let justConnected = false
    if (!child || mode !== processMode) {
      missingReconnectTried = false
      await connect(mode, effective)
      justConnected = true
    }
    const needsResumedReconnect =
      !justConnected &&
      sessionWasResumed &&
      Boolean(thread) &&
      !missingReconnectTried &&
      (['model', 'effort'] as const).some((id) => Boolean(effective[id]) && !fields.has(id))
    if (needsResumedReconnect) {
      missingReconnectTried = true
      await connect(mode, effective)
    }
    if (isReadOnly || effective.mode === 'read-only') {
      const modeControl = fields.get('mode')?.control
      const resolved = resolveAcpReadOnlyMode(modeControl?.options)
      if (resolved) {
        effective.mode = resolved
      } else if (modeControl?.options.length) {
        throw markBeforeDispatch(Error('当前原生会话不支持只读模式，拒绝降级为可写模式'))
      } else if (effective.mode !== 'read-only') {
        delete effective.mode
      }
    }
    for (const id of new Set(['model', 'effort', 'mode', ...fields.keys()])) {
      const value = effective[id], f = fields.get(id)
      if (value === undefined || value === f?.control.current || (id === 'mode' && mode)) continue
      if (value === '' && !f?.control.options.some((x) => x.id === '')) continue
      if (!f) {
        if (sessionWasResumed && Boolean(thread) && (id === 'model' || id === 'effort')) continue
        throw markBeforeDispatch(Error(`当前原生会话不支持 ${id} = ${value}`))
      }
      if (!f.control.options.some((x) => x.id === value)) {
        throw markBeforeDispatch(Error(`当前原生会话不支持 ${id} = ${value}`))
      }
      const data = f.api === 'config' ? { configId: f.id, value } : { [`${id}Id`]: value }
      const res = await call(`session/set_${f.api === 'config' ? 'config_option' : id}`, { sessionId: thread, ...data })
      const hasPayload = hasConfigPayload(res)
      if (fields.get(id)?.control.current === value) continue
      const outcome = await waitConfig(id, value, hasPayload ? 150 : 350)
      const next = fields.get(id)
      if (outcome === 'matched' || next?.control.current === value) continue
      if (!hasPayload && outcome === 'timeout' && next) { next.control.current = value; publish(); continue }
      throw markBeforeDispatch(Error(`原生会话未切换 ${id}`))
    }
  }

  async function prompt(input: Input): Promise<Row[]> {
    const content: Row[] = [{ type: 'text', text: input.text }]
    for (const file of input.files ?? []) {
      if (file.mime?.startsWith('image/') && caps.promptCapabilities?.image) {
        content.push({ type: 'image', mimeType: file.mime, data: (await readFile(file.path)).toString('base64') })
      } else {
        content.push({ type: 'resource_link', uri: pathToFileURL(file.path).href, name: file.name, mimeType: file.mime })
      }
    }
    return content
  }

  async function resetLaunchMode(): Promise<void> {
    if (!processMode) return
    processMode = undefined
    await stop()
    if (!closed) publish()
  }

  const initReadOnly = cfg.settings?.readOnly === 'true' || cfg.settings?.readOnly === '1'
  await connect(initReadOnly ? undefined : launchMode(cfg.settings?.mode))
  return {
    configure,
    resetLaunchMode,
    async send(input: Input) {
      if (closed || actor.active) throw markBeforeDispatch(Error('会话已关闭或仍在运行'))
      if (passiveStarted || passiveUser) flushPassiveTurn(true)
      let blocks: Row[]
      try {
        await configure(input.settings ?? cfg.settings ?? {})
        answer = ''; turnUsage = undefined; tools.clear(); lastToolProgress.clear()
        blocks = await prompt(input)
      } catch (err) {
        throw markBeforeDispatch(err)
      }
      const startedAt = Date.now()
      actor.begin(input.id)
      try {
        const result = await call('session/prompt', { sessionId: thread, prompt: blocks }, 0)
        const durationMs = Math.max(0, Date.now() - startedAt)
        actor.start()
        if (answer) actor.post({ type: 'answer', text: answer })
        const reason = result.stopReason
        const state = reason === 'end_turn' ? 'completed' : reason === 'cancelled' ? 'cancelled' : 'failed'
        if (state === 'failed') actor.post({ type: 'error', text: reason ?? '原生回合结束原因不明' })
        const normalizer = hooks?.normalizeUsage ?? normalizeAcpUsage
        const usage = normalizer(result) ?? (turnUsage ? normalizer(turnUsage) : undefined)
        const normalizedUsage = usage ? { ...usage, durationMs: usage.durationMs ?? durationMs } : undefined
        actor.finish(state, { ...result, durationMs, ...(normalizedUsage ? { usage: normalizedUsage } : {}) })
      } finally { actor.reset(); tools.clear(); lastToolProgress.clear(); turnUsage = undefined }
    },
    respond: actor.respond,
    async cancel() { if (actor.active) child?.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: thread } }) },
    async close() { closed = true; await stop() },
  }
}

async function withAcpRpc<T>(
  installed: InstalledDriver,
  acpArgs: string[],
  cwd: string | undefined,
  onNotify: ((msg: Row) => void) | undefined,
  fn: (rpc: (method: string, params: Row, ms?: number) => Promise<Row>, caps: Row) => Promise<T>,
  fallback: T,
): Promise<T> {
  const signal = AbortSignal.timeout(9000)
  const pending = new Map<number, { resolve: (r: Row) => void; reject: (e: Error) => void }>()
  let seq = 0
  const child = pipe({ command: installed.command, args: installed.args, env: installed.env, cwd: cwd || tmpdir(), signal }, acpArgs, (msg) => {
    if (!msg.method && msg.id != null) {
      const req = pending.get(msg.id)
      if (!req) return
      pending.delete(msg.id)
      if (msg.error) req.reject(Error(scrubSecrets(String(msg.error.message ?? msg.error.code))))
      else req.resolve(msg.result ?? {})
    } else if (msg.method) onNotify?.(msg)
  })
  child.done.then((err) => { for (const req of pending.values()) req.reject(err) })
  const rpc = (method: string, params: Row, ms = 6500) => {
    const id = ++seq, w = Promise.withResolvers<Row>()
    const t = setTimeout(() => w.reject(Error(`${method} timeout`)), ms)
    pending.set(id, w)
    try { child.write({ jsonrpc: '2.0', id, method, params }) } catch (e) { w.reject(e instanceof Error ? e : Error(String(e))) }
    return w.promise.finally(() => { clearTimeout(t); pending.delete(id) })
  }
  try {
    const init = await rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'tycho', version: '3' }, clientCapabilities: {} })
    return await fn(rpc, init.agentCapabilities ?? {})
  } catch { return fallback }
  finally { await child.close().catch(() => {}) }
}

export function listAcpSessions(installed: InstalledDriver, acpArgs: string[], cwd?: string, limit = 20, source = 'acp'): Promise<ThreadSummary[]> {
  return withAcpRpc(installed, acpArgs, cwd, undefined, async (rpc, caps) => {
    if (!caps.sessionCapabilities?.list && !caps.session_capabilities?.list) return []
    const res = await rpc('session/list', cwd ? { cwd } : {})
    const items: ThreadSummary[] = []
    for (const row of (Array.isArray(res.sessions) ? res.sessions : []) as Row[]) {
      const id = row?.sessionId ?? row?.id
      if (typeof id !== 'string' || !id) continue
      const rowCwd = typeof row.cwd === 'string' && row.cwd ? row.cwd : undefined
      if (cwd && !sameCwd(cwd, rowCwd)) continue
      items.push({
        id,
        cwd: rowCwd,
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined,
        updatedAt: parseEpochMs(row.updatedAt ?? row.updated_at ?? row.modifiedAt),
        createdAt: parseEpochMs(row.createdAt ?? row.created_at),
        active: typeof row.active === 'boolean' ? row.active : undefined,
        source,
      })
    }
    return items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit)
  }, [])
}

export function previewAcpSession(installed: InstalledDriver, acpArgs: string[], threadId: string, cwd?: string, limit = 20): Promise<ThreadPreview | null> {
  if (!isValidAcpThreadId(threadId)) return Promise.resolve(null)
  if (cwd && !isAbsolute(cwd)) return Promise.resolve(null)
  const turnsOut: ThreadPreviewTurn[] = []
  let userBuf = '', assistantBuf = '', idx = 0
  const flushUser = () => { if (userBuf) { turnsOut.push({ id: `u-${++idx}`, role: 'user', text: userBuf }); userBuf = '' } }
  const flushAssistant = () => { if (assistantBuf) { turnsOut.push({ id: `a-${++idx}`, role: 'assistant', text: assistantBuf, state: 'completed' }); assistantBuf = '' } }
  return withAcpRpc(installed, acpArgs, cwd, (msg) => {
    const u = msg.method === 'session/update' ? msg.params?.update : undefined
    if (!u) return
    if (u.sessionUpdate === 'user_message_chunk') { flushAssistant(); userBuf += extractText(u.content) ?? (typeof u.text === 'string' ? u.text : '') }
    else if (u.sessionUpdate === 'agent_message_chunk') { flushUser(); assistantBuf += extractText(u.content) ?? '' }
  }, async (rpc, caps) => {
    if (!caps.loadSession && !caps.load_session && !caps.sessionCapabilities?.load && !caps.session_capabilities?.load) return null
    if (cwd && (caps.sessionCapabilities?.list || caps.session_capabilities?.list)) {
      const listed = await rpc('session/list', { cwd }).catch(() => null)
      if (listed && Array.isArray(listed.sessions)) {
        const matched = (listed.sessions as Row[]).find((r) => (r?.sessionId ?? r?.id) === threadId)
        if (matched ? !sameCwd(cwd, typeof matched.cwd === 'string' && matched.cwd ? matched.cwd : undefined) : !listed.nextCursor) return null
      }
    }
    const res = await rpc('session/load', { cwd: cwd || tmpdir(), mcpServers: [], sessionId: threadId })
    if (caps.sessionCapabilities?.close || caps.session_capabilities?.close) await rpc('session/close', { sessionId: threadId }, 1500).catch(() => {})
    if (cwd && typeof res.cwd === 'string' && res.cwd && !sameCwd(cwd, res.cwd)) return null
    flushUser(); flushAssistant()
    const controls = Array.isArray(res.configOptions) ? parseConfigOptions(res.configOptions) : undefined
    const title = typeof res.title === 'string' && res.title.trim() ? res.title.trim() : turnsOut.find((t) => t.role === 'user')?.text.slice(0, 120)
    return { id: threadId, cwd, title, turns: turnsOut.slice(-Math.max(1, limit)), totalTurns: turnsOut.length, ...(controls?.length ? { controls } : {}) }
  }, null)
}

export const acpAdapter: HarnessAdapter = {
  id: 'acp',
  label: 'ACP',
  open: acp,
  async discover(installed): Promise<DiscoverResult> {
    const { out, err, exit } = await probeCli(installed.command, [...cliPrefix(installed.args), '--version'], installed.env, AbortSignal.timeout(7000))
    const version = exit === 0 ? extractSemver(`${out}\n${err}`) : undefined
    const note = exit !== 0 ? err.trim().slice(-240) || undefined : undefined
    return { available: exit === 0, version, canSignOut: false, ...(note ? { note } : {}) }
  },
  listThreads(installed, cwd, limit = 20) {
    const base = [...(installed.args ?? [])]
    return listAcpSessions(installed, base.includes('acp') ? base : [...base, 'acp', '--stdio'], cwd, limit, 'acp')
  },
  previewThread(installed, threadId, cwd, limit = 20) {
    const base = [...(installed.args ?? [])]
    return previewAcpSession(installed, base.includes('acp') ? base : [...base, 'acp', '--stdio'], threadId, cwd, limit)
  },
  normalizeUsage: normalizeAcpUsage,
}
