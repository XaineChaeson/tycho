import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import type { SideQuestionMode, SideQuestionQuote, SideQuestionResult, SideQuestionTurn } from '../contracts/browser.ts'
import { Fault, ensure, required } from '../contracts/errors.ts'
import type { InstalledDriver, ManagedAuthRuntime, Option, Usage } from '../contracts/native.ts'
import type { SideQuestionNodeError, SideQuestionNodePayload } from '../contracts/protocol.ts'
import { provider } from '../modules/identity/groups.ts'
import type { NodeConfig } from '../node/node.ts'
import { inside } from '../util/path.ts'
import { cliPrefix, normalizeAcpUsage, parseConfigOptions, probeCli } from './acp.ts'
import { AGY_TURBO_FLAG, buildAgyManagedLaunch, normalizeAgyUsage } from './agy.ts'
import { buildClaudeManagedEnv } from './claude-probe.ts'
import { normalizeClaudeUsage } from './claude.ts'
import { connect as connectCodex, Rejected } from './codex-rpc.ts'
import { normalizeCodexUsage } from './codex.ts'
import { buildDshManagedEnv, createTempDshManagedPatch } from './dsh-headless.ts'
import { copyMinimalDshConfig, dshCommand, resolveDshSideQuestionMode } from './dsh.ts'
import { pipe, resolveSpawn, scrubSecrets, type Row } from './stdio.ts'

export { copyMinimalDshConfig }

export const SIDE_QUESTION_INSTRUCTIONS =
  'You are answering an ephemeral side question (/btw) about the ongoing conversation. ' +
  'This Q&A does not persist to the main thread. Answer concisely and directly.'

export const SIDE_QUESTION_READ_ONLY_INSTRUCTIONS =
  'You are answering an ephemeral, strictly read-only side question (/btw) about the ongoing conversation. ' +
  'Do NOT modify files, execute mutating commands, invoke state-changing tools, or assume this Q&A persists ' +
  'to the main thread. Answer concisely and directly.'

const MAX_CONCURRENT = 3
const DEFAULT_TIMEOUT_MS = 90_000
const CLAUDE_HELP_CACHE_TTL_MS = 300_000
const DSH_APPROVAL_EVENTS = new Set(['approval_request', 'permission_request', 'request_permission', 'user_approval', 'question'])
const DSH_APPROVAL_REASONS = new Set(['approval_required', 'permission_denied', 'approval_denied'])

export type SideQuestionRunParams = {
  driver: InstalledDriver; cwd: string; question: string; threadId?: string
  quote?: SideQuestionQuote; history?: SideQuestionTurn[]; excerpt?: SideQuestionTurn[]; excerptTruncated?: boolean
  model?: string; effort?: string; settings?: Record<string, string>; readOnly?: boolean; auth?: ManagedAuthRuntime
}

type SideQuestionWirePayload = SideQuestionNodePayload & {
  settings?: Record<string, string>
  readOnly?: boolean
}

function isSideQuestionReadOnly(params: Pick<SideQuestionRunParams, 'readOnly' | 'settings'>): boolean {
  if (params.readOnly === true) return true
  const s = params.settings
  if (!s) return false
  return s.readOnly === 'true' || s.readOnly === '1' || s.mode === 'read_only' || s.mode === 'read-only'
}

type ClaudeHelpCaps = {
  noSessionPersistence: boolean; forkSession: boolean; strictMcpConfig: boolean; readOnlyMode?: string; permissionModes: string[]; cachedAt: number
}

const activeControllers = new Map<string, AbortController>()
const claudeHelpCache = new Map<string, ClaudeHelpCaps>()

export const clearSideQuestionCaches = (): void => claudeHelpCache.clear()

export function cancelSideQuestion(cancelId: string): boolean {
  const controller = activeControllers.get(cancelId)
  if (!controller) return false
  activeControllers.delete(cancelId)
  controller.abort(new Fault('侧边追问已取消', 499, 'SIDE_QUESTION_CANCELLED'))
  return true
}

const formatTurns = (turns: readonly SideQuestionTurn[]): string =>
  turns.slice(-12).map((t) => `[${t.role === 'assistant' ? 'Assistant' : 'User'}]\n${t.text}`).join('\n\n')

export function buildSideQuestionPrompt(opts: {
  question: string
  quote?: SideQuestionQuote
  history?: SideQuestionTurn[]
  excerpt?: SideQuestionTurn[]
  includeExcerpt: boolean
  includeInstructions: boolean
  readOnly?: boolean
}): string {
  const sections: string[] = []
  if (opts.includeInstructions) {
    const instructions = opts.readOnly ? SIDE_QUESTION_READ_ONLY_INSTRUCTIONS : SIDE_QUESTION_INSTRUCTIONS
    sections.push(`<side_question_instructions>\n${instructions}\n</side_question_instructions>`)
  }
  if (opts.includeExcerpt && opts.excerpt?.length) sections.push(`<recent_conversation_context>\n${formatTurns(opts.excerpt)}\n</recent_conversation_context>`)
  if (opts.quote?.text) {
    const roleAttr = opts.quote.role ? ` role="${opts.quote.role}"` : ''
    sections.push(`<quoted_excerpt${roleAttr}>\n${opts.quote.text}\n</quoted_excerpt>`)
  }
  if (opts.history?.length) sections.push(`<prior_side_questions>\n${formatTurns(opts.history)}\n</prior_side_questions>`)
  sections.push(`<question>\n${opts.question}\n</question>`)
  return sections.join('\n\n')
}

function makeResult(opts: {
  answer: string; mode: SideQuestionMode; driver: string; model?: string; usage?: Usage
  durationMs: number; excerpt?: SideQuestionTurn[]; excerptTruncated?: boolean
}): SideQuestionResult {
  const { answer, mode, driver, model, usage, durationMs, excerpt, excerptTruncated } = opts
  return {
    ok: true, answer, mode, driver, durationMs,
    ...(model ? { model } : {}),
    ...(usage ? { usage: { ...usage, durationMs: usage.durationMs ?? durationMs } } : {}),
    ...(mode === 'ephemeral-excerpt' && excerpt?.length ? { contextTurns: excerpt.length } : {}),
    ...(mode === 'ephemeral-excerpt' && excerptTruncated ? { truncated: true } : {}),
  }
}

function killChildTree(child: ChildProcess | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    })
    return
  }
  child.kill()
}

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
  process.once('exit', cleanup)
  return fn(dir).finally(() => {
    process.off('exit', cleanup)
    cleanup()
  })
}

const runtimeEnvOf = (driver: InstalledDriver): NodeJS.ProcessEnv | undefined =>
  driver.env ? { ...process.env, ...driver.env } : undefined

const visibleAgentText = (entry: Row | undefined): string | undefined =>
  entry && codexVisible(entry) && entry.phase !== 'commentary' && entry.delivery !== 'async' && typeof entry.text === 'string' && entry.text
    ? entry.text
    : undefined

function resolveStrictReadOnlyMode(options?: readonly Option[]): string | undefined {
  return options?.find((o) => o.id === 'read-only')?.id ?? options?.find((o) => o.id === 'plan')?.id
}

function extractAcpText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === 'object' && typeof (c as Row).text === 'string' ? (c as Row).text : '')).join('')
  }
  return content && typeof content === 'object' && typeof (content as Row).text === 'string' ? String((content as Row).text) : ''
}

function isAbortError(signal: AbortSignal): Fault {
  if (signal.reason instanceof Fault) return signal.reason
  if (signal.reason instanceof Error && signal.reason.name === 'TimeoutError') {
    return new Fault('侧边追问超时，请缩小范围后重试', 504, 'SIDE_QUESTION_TIMEOUT')
  }
  return new Fault('侧边追问已取消', 499, 'SIDE_QUESTION_CANCELLED')
}

const codexVisible = (item: Row): boolean =>
  !item.hidden && !item.isMeta && !item.moderation?.moderated && (!item.moderation?.display || item.moderation.display.mode === 'show')

function isCodexForkFallbackError(err: unknown): boolean {
  if (!(err instanceof Rejected) || ![-32600, -32602, -32000].includes(err.code)) return false
  return /no rollout|not found|does not exist|unmaterialized|no turns|invalid thread|not loaded/i.test(err.message)
}

function declineCodexServerRequest(write: (packet: Row) => void, method: string, id: number | string): void {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    write({ id, result: { decision: 'decline' } })
  } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    write({ id, result: { decision: 'denied' } })
  } else if (method === 'item/permissions/requestApproval') {
    write({ id, result: { scope: 'turn', permissions: {} } })
  } else if (method === 'mcpServer/elicitation/request') {
    write({ id, result: { action: 'decline', content: null, _meta: null } })
  } else {
    write({ id, error: { code: -32601, message: 'Read-only side question does not allow interactive requests' } })
  }
}

async function runCodexSideQuestion(params: SideQuestionRunParams, signal: AbortSignal): Promise<SideQuestionResult> {
  const startedAt = Date.now()
  const { driver, cwd, threadId, question, quote, history, excerpt, excerptTruncated, model, effort } = params
  let sid: string | undefined, activeTurnId: string | undefined, tokenUsage: unknown, settled = false
  let client: Awaited<ReturnType<typeof connectCodex>> | undefined
  const itemMeta = new Map<string, Row>(), deltas = new Map<string, string>(), completedIds = new Set<string>(), completedTexts: string[] = []
  const turnDone = Promise.withResolvers<Row>()
  turnDone.promise.catch(() => {})

  const finishTurn = (err?: Error, turn?: Row) => {
    if (settled) return
    settled = true
    if (err) turnDone.reject(err)
    else turnDone.resolve(turn ?? {})
  }
  const onAbort = () => finishTurn(isAbortError(signal))
  signal.addEventListener('abort', onAbort, { once: true })

  try {
    client = await connectCodex(
      { command: driver.command, args: driver.args, env: driver.env, auth: params.auth, cwd, signal },
      (method, p, id) => {
        if (id != null) {
          if (p.threadId && sid && p.threadId !== sid) client!.write({ id, error: { code: -32602, message: 'Different thread' } })
          else declineCodexServerRequest(client!.write, method, id)
          return
        }
        if (p.threadId && sid && p.threadId !== sid) return
        if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.last) tokenUsage = p.tokenUsage
        else if (method === 'item/started' && p.item?.type === 'agentMessage' && p.item.id) itemMeta.set(String(p.item.id), p.item)
        else if (method === 'item/agentMessage/delta' && p.itemId && typeof p.delta === 'string') {
          const meta = itemMeta.get(String(p.itemId))
          if (!meta || (codexVisible(meta) && meta.phase !== 'commentary' && meta.delivery !== 'async')) {
            deltas.set(String(p.itemId), (deltas.get(String(p.itemId)) ?? '') + p.delta)
          }
        } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
          const entry = p.item as Row
          if (entry.id) { itemMeta.delete(String(entry.id)); deltas.delete(String(entry.id)); completedIds.add(String(entry.id)) }
          const text = visibleAgentText(entry)
          if (text) completedTexts.push(text)
        } else if (method === 'turn/completed') {
          const turn = (p.turn ?? {}) as Row
          if (!activeTurnId || !turn.id || turn.id === activeTurnId) finishTurn(undefined, turn)
        }
      },
      (reason) => finishTurn(signal.aborted ? isAbortError(signal) : reason),
    )

    let mode: SideQuestionMode = 'ephemeral-excerpt'
    let actualModel: string | undefined = model
    const readOnly = isSideQuestionReadOnly(params)
    const inheritedPermissions = !readOnly ? params.settings?.permissions : undefined
    const inheritedApproval = !readOnly ? params.settings?.approvalPolicy : undefined
    const baseThreadParams: Row = {
      cwd,
      ephemeral: true,
      developerInstructions: readOnly ? SIDE_QUESTION_READ_ONLY_INSTRUCTIONS : SIDE_QUESTION_INSTRUCTIONS,
      ...(readOnly ? { sandbox: 'read-only', approvalPolicy: 'on-request' } : inheritedApproval ? { approvalPolicy: inheritedApproval } : {}),
      ...(model ? { model } : {}),
    }

    if (threadId) {
      try {
        const forked = await client.call('thread/fork', { ...baseThreadParams, threadId, excludeTurns: true })
        const forkedId = typeof forked.thread?.id === 'string' ? forked.thread.id : undefined
        ensure(forkedId && forkedId !== threadId, 'Codex 分叉线程返回无效', 502, 'CODEX_FORK_INVALID')
        sid = forkedId
        if (typeof forked.model === 'string' && forked.model) actualModel = forked.model
        mode = 'native-fork'
      } catch (err) {
        if (signal.aborted) throw isAbortError(signal)
        if (!isCodexForkFallbackError(err)) throw err
      }
    }

    if (!sid) {
      const started = await client.call('thread/start', baseThreadParams)
      const startedId = typeof started.thread?.id === 'string' ? started.thread.id : undefined
      ensure(startedId, 'Codex 临时线程启动失败', 502, 'CODEX_START_FAILED')
      sid = startedId
      if (typeof started.model === 'string' && started.model) actualModel = started.model
      mode = 'ephemeral-excerpt'
    }

    const prompt = buildSideQuestionPrompt({
      question, quote, history, excerpt, includeExcerpt: mode === 'ephemeral-excerpt', includeInstructions: false, readOnly,
    })
    const startedTurn = await client.call('turn/start', {
      threadId: sid,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      ...(readOnly
        ? { sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request' }
        : {
            ...(inheritedPermissions ? { permissions: inheritedPermissions } : {}),
            ...(inheritedApproval ? { approvalPolicy: inheritedApproval } : {}),
          }),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    })
    if (typeof startedTurn.turn?.id === 'string' && startedTurn.turn.id) activeTurnId = startedTurn.turn.id

    const completed = await turnDone.promise
    if (signal.aborted) throw isAbortError(signal)
    if (completed.status === 'failed') throw new Fault(completed.error?.message || 'Codex 侧边追问失败', 502, 'SIDE_QUESTION_FAILED')
    for (const entry of (Array.isArray(completed.items) ? completed.items : []) as Row[]) {
      if (entry?.type !== 'agentMessage' || (entry.id && completedIds.has(String(entry.id)))) continue
      const text = visibleAgentText(entry)
      if (text) completedTexts.push(text)
    }
    const answer = (completedTexts.length ? completedTexts.join('\n\n') : [...deltas.values()].join('\n\n')).trim()
    ensure(answer, 'Codex 未返回有效回答', 502, 'EMPTY_ANSWER')
    return makeResult({
      answer, mode, driver: driver.id, model: actualModel, usage: normalizeCodexUsage(tokenUsage),
      durationMs: Math.max(0, Date.now() - startedAt), excerpt, excerptTruncated,
    })
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (client && sid && !signal.aborted) await client.call('thread/unsubscribe', { threadId: sid }, 2_000).catch(() => {})
    await client?.close().catch(() => {})
  }
}

function parseHelpChoices(helpText: string, flag: string): string[] {
  const block = helpText.split(/\n(?=\s*-(?:\w, )?-[\w-]+)/).find((row) => row.includes(`--${flag} `) || row.includes(`--${flag}=`))
  const pick = block?.split('(').find((part) => (part.includes(',') || part.includes('|')) && part.includes(')'))?.split(')')[0]
  return (pick ?? '').replace(/^choices:/i, '').split(/[,|]/).map((s) => s.trim().replaceAll('"', '')).filter((s) => /^[a-zA-Z][\w-]*$/.test(s))
}

async function getClaudeHelpCaps(driver: InstalledDriver, cwd: string, signal: AbortSignal): Promise<ClaudeHelpCaps> {
  let binSig = driver.command
  try { const st = statSync(driver.command); binSig += `:${Math.trunc(st.mtimeMs)}:${st.size}` } catch { /* on PATH */ }
  const cacheKey = `${binSig}\0${(driver.args ?? []).join('\0')}`
  const cached = claudeHelpCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < CLAUDE_HELP_CACHE_TTL_MS) return cached

  const helpSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  let res = await probeCli(driver.command, [...(driver.args ?? []), '--help'], driver.env, helpSignal, cwd)
  if (res.exit !== 0 && driver.args?.length) res = await probeCli(driver.command, ['--help'], driver.env, helpSignal, cwd)
  const text = `${res.out}\n${res.err}`
  const permChoices = parseHelpChoices(text, 'permission-mode')
  const readOnlyMode = permChoices.length
    ? permChoices.find((m) => m === 'read-only') ?? permChoices.find((m) => m === 'plan')
    : /(?:^|\s)--permission-mode(?:\s|,|=|$)/m.test(text) ? 'plan' : undefined
  const caps: ClaudeHelpCaps = {
    noSessionPersistence: /(?:^|\s)--no-session-persistence(?:\s|,|=|$)/m.test(text),
    forkSession: /(?:^|\s)--fork-session(?:\s|,|=|$)/m.test(text),
    strictMcpConfig: /(?:^|\s)--strict-mcp-config(?:\s|,|=|$)/m.test(text),
    readOnlyMode,
    permissionModes: permChoices,
    cachedAt: Date.now(),
  }
  claudeHelpCache.set(cacheKey, caps)
  return caps
}

async function invokeClaudeOnce(
  params: SideQuestionRunParams,
  caps: ClaudeHelpCaps,
  useFork: boolean,
  readOnly: boolean,
  signal: AbortSignal,
): Promise<{ answer: string; model?: string; usage?: Usage; durationMs: number }> {
  const startedAt = Date.now()
  const { driver, cwd, threadId, question, quote, history, excerpt, model, effort } = params
  const baseArgs = [...(driver.args ?? [])]
  const hasFlag = (flag: string) => baseArgs.some((a) => a === flag || a.startsWith(`${flag}=`))
  const rawMode = params.settings?.mode?.trim()
  const inheritedMode = rawMode && rawMode !== 'turbo' && caps.permissionModes.includes(rawMode) ? rawMode : undefined
  const desiredMode = readOnly ? caps.readOnlyMode : inheritedMode
  const args = [
    ...baseArgs, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio',
  ]
  if (desiredMode && !hasFlag('--permission-mode')) args.push('--permission-mode', desiredMode)
  if (!hasFlag('--no-session-persistence')) args.push('--no-session-persistence')
  if (readOnly && caps.strictMcpConfig && !hasFlag('--strict-mcp-config') && !hasFlag('--mcp-config')) {
    args.push('--strict-mcp-config')
  }
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (useFork && threadId) args.push('--resume', threadId, '--fork-session')

  const prompt = buildSideQuestionPrompt({
    question, quote, history, excerpt, includeExcerpt: !useFork, includeInstructions: true, readOnly,
  })
  const initId = randomUUID(), initWait = Promise.withResolvers<Row>(), resultWait = Promise.withResolvers<Row>()
  initWait.promise.catch(() => {})
  resultWait.promise.catch(() => {})

  let actualModel: string | undefined = model, observedSessionId = '', partial = ''
  const blocks: string[] = []
  let child: ReturnType<typeof pipe> | undefined
  const onAbort = () => { const err = isAbortError(signal); initWait.reject(err); resultWait.reject(err) }
  signal.addEventListener('abort', onAbort, { once: true })

  const redact = params.auth ? [params.auth.secret] : undefined
  try {
    child = pipe(
      { command: driver.command, env: buildClaudeManagedEnv(driver.env, params.auth), redactSecrets: redact, cwd, signal },
      args,
      (e) => {
        if (typeof e.session_id === 'string' && e.session_id) observedSessionId = e.session_id
        if (e.type === 'control_response' && e.response?.request_id === initId) {
          if (e.response.subtype === 'success') initWait.resolve(e.response.response ?? {})
          else initWait.reject(new Fault(String(e.response.error ?? 'Claude initialize 被拒绝'), 502, 'CLAUDE_INIT_FAILED'))
        } else if (e.type === 'control_request') {
          const response = e.request?.subtype === 'can_use_tool'
            ? {
                request_id: e.request_id, subtype: 'success',
                response: { behavior: 'deny', message: 'Read-only side question does not permit tool use', toolUseID: e.request.tool_use_id },
              }
            : { request_id: e.request_id, subtype: 'error', error: 'Unsupported control request in read-only side question' }
          child?.write({ type: 'control_response', response })
        } else if (e.type === 'system' && e.subtype === 'init' && typeof e.model === 'string' && e.model) {
          actualModel = e.model
        } else if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta' && typeof e.event.delta.text === 'string') {
          partial += e.event.delta.text
        } else if (e.type === 'assistant') {
          const texts = (e.message?.content ?? [])
            .filter((part: Row) => part?.type === 'text' && typeof part.text === 'string' && part.text)
            .map((part: Row) => String(part.text))
          if (texts.length) blocks.push(texts.join('\n\n'))
          partial = ''
        } else if (e.type === 'result') {
          resultWait.resolve(e)
        }
      },
    )

    void child.done.then((reason) => {
      const err = signal.aborted ? isAbortError(signal) : reason
      initWait.reject(err)
      resultWait.reject(err)
    })

    child.write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } })
    const initTimer = setTimeout(() => initWait.reject(new Fault('Claude initialize 超时', 504, 'CLAUDE_INIT_TIMEOUT')), 10_000)
    try {
      const initRes = await initWait.promise
      if (typeof initRes.model === 'string' && initRes.model) actualModel = initRes.model
    } finally { clearTimeout(initTimer) }

    child.write({
      type: 'user', session_id: observedSessionId, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    })

    const result = await resultWait.promise
    if (signal.aborted) throw isAbortError(signal)
    if (partial) blocks.push(partial)
    const assembled = blocks.filter(Boolean).join('\n\n')
    const resText = typeof result.result === 'string' ? result.result : ''
    if (result.is_error || result.subtype !== 'success') {
      const errMsg = Array.isArray(result.errors) && result.errors.length ? result.errors.join('\n') : resText || assembled
      throw new Fault(scrubSecrets(errMsg || 'Claude 侧边追问失败', redact), 502, 'SIDE_QUESTION_FAILED')
    }
    const answer = (!assembled
      ? resText
      : !resText || blocks.at(-1) === resText || assembled.endsWith(resText)
        ? assembled
        : resText.startsWith(assembled) ? resText : `${assembled}\n\n${resText}`
    ).trim()
    ensure(answer, 'Claude 未返回有效回答', 502, 'EMPTY_ANSWER')
    return { answer, model: actualModel, usage: normalizeClaudeUsage(result), durationMs: Math.max(0, Date.now() - startedAt) }
  } finally {
    signal.removeEventListener('abort', onAbort)
    await child?.close().catch(() => {})
  }
}

const FORBIDDEN_CLAUDE_RE = /^--(?:allow-)?dangerously-skip-permissions(?:=|$)/
async function runClaudeSideQuestion(params: SideQuestionRunParams, signal: AbortSignal): Promise<SideQuestionResult> {
  const readOnly = isSideQuestionReadOnly(params)
  if (readOnly && (params.driver.args ?? []).some((a) => FORBIDDEN_CLAUDE_RE.test(a))) {
    throw new Fault('只读侧边追问禁止使用跳过权限参数', 403, 'FORBIDDEN_DRIVER_ARGS')
  }
  const caps = await getClaudeHelpCaps(params.driver, params.cwd, signal)
  if (!caps.noSessionPersistence) {
    throw new Fault('当前 Claude CLI 不支持 --no-session-persistence，拒绝创建持久化会话文件', 422, 'CLAUDE_NO_PERSISTENCE_UNSUPPORTED')
  }
  if (readOnly && !caps.readOnlyMode) {
    throw new Fault('当前 Claude CLI 不支持只读权限模式，拒绝降级为可写模式', 422, 'CLAUDE_READ_ONLY_UNSUPPORTED')
  }
  if (params.threadId && caps.forkSession) {
    try {
      const res = await invokeClaudeOnce(params, caps, true, readOnly, signal)
      return makeResult({ ...res, mode: 'native-fork', driver: params.driver.id })
    } catch (err) {
      if (signal.aborted) throw isAbortError(signal)
      const msg = err instanceof Error ? err.message : ''
      if (!/no conversation found|session .* not found|no session found|does not exist/i.test(msg)) throw err
    }
  }
  const res = await invokeClaudeOnce(params, caps, false, readOnly, signal)
  return makeResult({
    ...res, mode: 'ephemeral-excerpt', driver: params.driver.id,
    excerpt: params.excerpt, excerptTruncated: params.excerptTruncated,
  })
}

function isAgyEnvOrGatewayAuth(driver: InstalledDriver, auth?: ManagedAuthRuntime): boolean {
  if (auth || driver.gateway) return true
  const keys = ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTIGRAVITY_API_KEY', 'AGY_ACP_ENABLE_GATEWAY_AUTH'] as const
  if (driver.env) return keys.some((k) => Boolean(driver.env![k]?.trim()))
  if (driver.identity) return false
  return keys.some((k) => Boolean(process.env[k]?.trim()))
}

type AcpFieldEntry = { api: 'config' | 'mode' | 'model'; rawId: string; current?: string; options: Option[] }

function extractAcpFields(session: Row): Map<string, AcpFieldEntry> {
  const fields = new Map<string, AcpFieldEntry>()
  for (const raw of (Array.isArray(session.configOptions) ? session.configOptions : []) as Row[]) {
    if (!raw?.id || !Array.isArray(raw.options)) continue
    const [parsed] = parseConfigOptions([raw])
    if (parsed) fields.set(parsed.id, { api: 'config', rawId: String(raw.id), current: parsed.current, options: parsed.options })
  }
  for (const [id, listKey, currentKey] of [
    ['mode', 'availableModes', 'currentModeId'],
    ['model', 'availableModels', 'currentModelId'],
  ] as const) {
    const group = session[`${id}s`]
    if (fields.has(id) || !Array.isArray(group?.[listKey])) continue
    const opts = (group[listKey] as Row[])
      .map((item): Option | null => {
        const val = item?.value ?? item?.modeId ?? item?.modelId ?? item?.id
        return typeof val === 'string' ? { id: val, label: String(item.name || item.label || val) } : null
      })
      .filter((x): x is Option => x !== null)
    fields.set(id, { api: id, rawId: id, current: typeof group[currentKey] === 'string' ? group[currentKey] : undefined, options: opts })
  }
  return fields
}

async function runAcpSideSession(opts: {
  params: SideQuestionRunParams
  acpArgs: string[]
  envOverride?: NodeJS.ProcessEnv
  authenticateMethodId?: string
  useFork: boolean
  forbidSessionNew: boolean
  normalizeUsage: (raw: unknown, fallbackDurationMs?: number) => Usage | undefined
  onForkedCleanup?: (forkedId: string) => Promise<void>
  signal: AbortSignal
}): Promise<SideQuestionResult> {
  const startedAt = Date.now()
  const { params, acpArgs, envOverride, authenticateMethodId, useFork, forbidSessionNew, normalizeUsage, onForkedCleanup, signal } = opts
  const { driver, cwd, threadId, question, quote, history, excerpt, excerptTruncated, model, effort } = params
  const readOnly = isSideQuestionReadOnly(params)
  const redact = params.auth ? [params.auth.secret] : undefined
  if (readOnly && acpArgs.includes(AGY_TURBO_FLAG)) {
    throw new Fault('只读侧边追问禁止使用跳过权限参数', 403, 'FORBIDDEN_DRIVER_ARGS')
  }

  const pending = new Map<number, { resolve: (r: Row) => void; reject: (e: Error) => void }>()
  let seq = 0, answer = '', turnUsage: unknown, sessionId: string | undefined, actualModel: string | undefined = model
  let child: ReturnType<typeof pipe> | undefined

  const failAll = (err: Error) => { for (const req of pending.values()) req.reject(err); pending.clear() }
  const onAbort = () => failAll(isAbortError(signal))
  signal.addEventListener('abort', onAbort, { once: true })

  const rpc = (method: string, reqParams: Row, timeoutMs = 20_000): Promise<Row> => {
    const id = ++seq, wait = Promise.withResolvers<Row>()
    const timer = timeoutMs ? setTimeout(() => wait.reject(new Fault(`${method} 未收到响应`, 504, 'ACP_TIMEOUT')), timeoutMs) : undefined
    pending.set(id, wait)
    try { child!.write({ jsonrpc: '2.0', id, method, params: reqParams }) }
    catch (err) { wait.reject(err instanceof Error ? err : Error(String(err))) }
    return wait.promise.finally(() => { clearTimeout(timer); pending.delete(id) })
  }

  try {
    child = pipe({ command: driver.command, env: envOverride ?? runtimeEnvOf(driver), redactSecrets: redact, cwd, signal }, acpArgs, (msg) => {
        if (!msg.method && msg.id != null) {
          const req = pending.get(msg.id)
          if (!req) return
          pending.delete(msg.id)
          if (msg.error) req.reject(new Fault(scrubSecrets(String(msg.error.message ?? msg.error.code), redact), 502, 'ACP_RPC_ERROR'))
          else req.resolve(msg.result ?? {})
        } else if (msg.id != null) {
          child?.write(
            msg.method === 'session/request_permission'
              ? { jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } }
              : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method unavailable' } },
          )
        } else if (msg.method === 'session/update' && msg.params?.update) {
          if (sessionId && msg.params.sessionId && msg.params.sessionId !== sessionId) return
          const u = msg.params.update as Row
          if (u.sessionUpdate === 'agent_message_chunk') answer += extractAcpText(u.content)
          else if (u.sessionUpdate === 'usage_update') turnUsage = u
        }
      },
    )
    void child.done.then((reason) => failAll(signal.aborted ? isAbortError(signal) : reason))

    const init = await rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'tycho', version: '3' }, clientCapabilities: {} })
    const caps = (init.agentCapabilities ?? {}) as Row
    if (authenticateMethodId) await rpc('authenticate', { methodId: authenticateMethodId })
    const supportsFork = Boolean(caps.sessionCapabilities?.fork || caps.session_capabilities?.fork)

    let mode: SideQuestionMode, session: Row
    if (useFork && threadId && supportsFork) {
      session = await rpc('session/fork', { sessionId: threadId, cwd, mcpServers: [] })
      const forkedId = typeof session.sessionId === 'string' ? session.sessionId : undefined
      ensure(forkedId && forkedId !== threadId, '原生会话分叉未返回独立会话编号', 502, 'ACP_FORK_INVALID')
      sessionId = forkedId
      mode = 'native-fork'
    } else if (forbidSessionNew) {
      throw new Fault('当前 Antigravity CLI 不支持 session/fork，无法在不污染本地存储的情况下执行 OAuth 侧边追问', 422, 'AGY_FORK_UNSUPPORTED')
    } else {
      session = await rpc('session/new', { cwd, mcpServers: [] })
      const createdId = typeof session.sessionId === 'string' ? session.sessionId : undefined
      ensure(createdId, 'ACP 临时会话创建失败', 502, 'ACP_SESSION_FAILED')
      sessionId = createdId
      mode = 'ephemeral-excerpt'
    }

    const fields = extractAcpFields(session)
    const setField = async (field: AcpFieldEntry, value: string) => {
      const data = field.api === 'config' ? { configId: field.rawId, value } : { [`${field.api}Id`]: value }
      await rpc(field.api === 'config' ? 'session/set_config_option' : `session/set_${field.api}`, { sessionId, ...data })
    }
    const modeField = fields.get('mode')
    if (modeField?.options.length) {
      if (readOnly) {
        const targetMode = resolveStrictReadOnlyMode(modeField.options)
        if (!targetMode) throw new Fault('当前原生会话不支持只读/规划模式，拒绝降级为可写模式', 422, 'READ_ONLY_MODE_UNAVAILABLE')
        if (modeField.current !== targetMode) await setField(modeField, targetMode)
      } else {
        const desiredMode = params.settings?.mode
        if (desiredMode && desiredMode !== 'turbo' && modeField.current !== desiredMode && modeField.options.some((o) => o.id === desiredMode)) {
          await setField(modeField, desiredMode)
        }
      }
    }
    for (const [id, desired] of [['model', model], ['effort', effort]] as const) {
      const field = desired ? fields.get(id) : undefined
      if (field && field.current !== desired && field.options.some((o) => o.id === desired)) {
        await setField(field, desired!)
        if (id === 'model') actualModel = desired
      }
    }
    if (!actualModel && fields.get('model')?.current) actualModel = fields.get('model')?.current

    const prompt = buildSideQuestionPrompt({
      question, quote, history, excerpt, includeExcerpt: mode === 'ephemeral-excerpt', includeInstructions: true, readOnly,
    })
    const res = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, 0)
    if (signal.aborted) throw isAbortError(signal)
    const finalAnswer = (answer || extractAcpText(res.content)).trim()
    if (res.stopReason && res.stopReason !== 'end_turn' && !finalAnswer) {
      throw new Fault(`原生会话结束异常 (${String(res.stopReason)})`, 502, 'SIDE_QUESTION_FAILED')
    }
    ensure(finalAnswer, '原生会话未返回有效回答', 502, 'EMPTY_ANSWER')
    const durationMs = Math.max(0, Date.now() - startedAt)
    return makeResult({
      answer: finalAnswer, mode, driver: driver.id, model: actualModel,
      usage: normalizeUsage(res, durationMs) ?? (turnUsage ? normalizeUsage(turnUsage, durationMs) : undefined),
      durationMs, excerpt, excerptTruncated,
    })
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (sessionId && child && !signal.aborted) await rpc('session/close', { sessionId }, 2_000).catch(() => {})
    await child?.close().catch(() => {})
    if (sessionId && sessionId !== threadId && onForkedCleanup) await onForkedCleanup(sessionId).catch(() => {})
  }
}

async function runAgySideQuestion(params: SideQuestionRunParams, signal: AbortSignal): Promise<SideQuestionResult> {
  const { driver, cwd, threadId, auth } = params
  const readOnly = isSideQuestionReadOnly(params)
  if (readOnly && driver.args?.includes(AGY_TURBO_FLAG)) {
    throw new Fault('只读侧边追问禁止使用跳过权限参数', 403, 'FORBIDDEN_DRIVER_ARGS')
  }
  const prefix = cliPrefix(driver.args)
  const turboArgs = !readOnly && params.settings?.mode === 'turbo' ? [AGY_TURBO_FLAG] : []

  if (isAgyEnvOrGatewayAuth(driver, auth)) {
    const managed = buildAgyManagedLaunch(driver.env, auth)
    return withTempDir('tycho-agy-sideq-', (tempDir) =>
      runAcpSideSession({
        params,
        acpArgs: [...prefix, 'acp', '--stdio', ...(readOnly ? ['--sandbox'] : turboArgs), '--app-data-dir', 'antigravity-probe'],
        envOverride: {
          ...process.env,
          ...(managed.env ?? {}),
          HOME: tempDir,
          USERPROFILE: tempDir,
          XDG_CONFIG_HOME: join(tempDir, '.config'),
          XDG_DATA_HOME: join(tempDir, '.local', 'share'),
        },
        authenticateMethodId: managed.authenticateMethodId,
        useFork: false, forbidSessionNew: false, normalizeUsage: normalizeAgyUsage, signal,
      }),
    )
  }

  if (!threadId) {
    throw new Fault('Antigravity OAuth 模式下需先在当前话题发送至少一条消息以绑定原生会话，方可进行侧边追问', 422, 'AGY_NO_THREAD_FOR_OAUTH')
  }

  return runAcpSideSession({
    params, acpArgs: [...prefix, 'acp', '--stdio', ...turboArgs], useFork: true, forbidSessionNew: true, normalizeUsage: normalizeAgyUsage,
    onForkedCleanup: async (forkedId) => {
      await probeCli(driver.command, [...prefix, 'conversations', 'clean', '--yes', forkedId], driver.env, AbortSignal.timeout(8_000), cwd)
    },
    signal,
  })
}

async function runDshSideQuestion(params: SideQuestionRunParams, signal: AbortSignal): Promise<SideQuestionResult> {
  const startedAt = Date.now()
  const { driver, cwd, question, quote, history, excerpt, excerptTruncated, model, auth } = params
  const readOnly = isSideQuestionReadOnly(params)
  const redact = auth ? [auth.secret] : undefined
  const realHome = driver.env?.DSH_HOME ||
    join(driver.env?.HOME ?? driver.env?.USERPROFILE ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir(), '.dsh')
  const resolved = dshCommand({ command: driver.command, args: cliPrefix(driver.args), env: driver.env, cwd, signal })
  return withTempDir('tycho-dsh-sideq-', async (tempHome) => {
    let child: ChildProcess | undefined
    let managedPatch: Awaited<ReturnType<typeof createTempDshManagedPatch>> | undefined
    const onAbort = () => killChildTree(child)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      signal.throwIfAborted()
      copyMinimalDshConfig(realHome, tempHome)
      const args = [...(resolved.args ?? []), 'headless']
      let childEnv: NodeJS.ProcessEnv = { ...process.env, ...(resolved.env ?? {}), DSH_HOME: tempHome }
      if (auth) {
        managedPatch = await createTempDshManagedPatch(auth)
        args.push('--patch', managedPatch.patchPath)
        childEnv = buildDshManagedEnv(childEnv, auth, managedPatch.secretEnv)
      }
      if (readOnly) {
        args.push('--json', '--permission-mode', 'read-only', '--approval-policy', 'ask', '-')
      } else {
        const dshMode = resolveDshSideQuestionMode(params.settings, driver.controls)
        if (dshMode) args.push('--json', '--permission-mode', dshMode, '-')
        else args.push('--json', '-')
      }
      const target = resolveSpawn(resolved.command, args)
      child = spawn(target.file, target.args, { cwd, env: childEnv, stdio: 'pipe', windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments })

      let deltaText = '', finalEvent: Row | undefined, problem: string | undefined, approvalBlocked = false, stderrTail = ''
      child.stderr?.on('data', (chunk: Buffer | string) => { stderrTail = (stderrTail + chunk.toString()).slice(-2048) })
      child.stdin?.on('error', () => {})

      const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
      lines.on('line', (line) => {
        let e: Row
        try { e = JSON.parse(line) } catch { return }
        if (e.type === 'error') problem = String(e.message ?? e.error?.message ?? 'DSH 返回错误')
        else if (DSH_APPROVAL_EVENTS.has(String(e.type ?? ''))) {
          approvalBlocked = true
          problem = 'DSH 侧边追问触发了权限审批请求，已自动拒绝'
          killChildTree(child)
        } else if (e.type === 'text' && typeof e.text === 'string') deltaText += e.text
        else if (e.type === 'final') finalEvent = e
      })

      const prompt = buildSideQuestionPrompt({ question, quote, history, excerpt, includeExcerpt: true, includeInstructions: true, readOnly })
      const closed = once(child, 'close')
      child.stdin!.end(prompt)
      const [code] = (await closed) as [number | null]
      lines.close()

      if (signal.aborted) throw isAbortError(signal)
      const reasonKind = typeof finalEvent?.reason?.kind === 'string' ? finalEvent.reason.kind : undefined
      if (approvalBlocked || (reasonKind && DSH_APPROVAL_REASONS.has(reasonKind))) {
        throw new Fault(problem ?? 'DSH 只读侧边追问触发了权限审批请求，已自动拒绝', 403, 'SIDE_QUESTION_APPROVAL_BLOCKED')
      }
      if (code !== 0 || (reasonKind && reasonKind !== 'completed')) {
        const detail = scrubSecrets(stripVTControlCharacters(String(finalEvent?.reason?.error?.message ?? problem ?? stderrTail.trim().slice(-300))), redact)
        throw new Fault(detail || `DSH 侧边追问退出异常 (${code ?? 'signal'})`, 502, 'SIDE_QUESTION_FAILED')
      }
      const answer = String(finalEvent?.text || deltaText).trim()
      ensure(answer, 'DSH 未返回有效回答', 502, 'EMPTY_ANSWER')
      const durationMs = Math.max(0, Date.now() - startedAt)
      return makeResult({
        answer, mode: 'ephemeral-excerpt', driver: driver.id, model,
        usage: normalizeAcpUsage(finalEvent?.usage, durationMs), durationMs, excerpt, excerptTruncated,
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
      killChildTree(child)
      await managedPatch?.cleanup().catch(() => {})
    }
  })
}

export async function runSideQuestion(
  params: SideQuestionRunParams,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
): Promise<SideQuestionResult> {
  signal.throwIfAborted()
  const kind = provider(params.driver)
  if (kind === 'codex') return runCodexSideQuestion(params, signal)
  if (kind === 'claude') return runClaudeSideQuestion(params, signal)
  if (kind === 'agy') return runAgySideQuestion(params, signal)
  if (kind === 'dsh') return runDshSideQuestion(params, signal)
  if (kind === 'acp') {
    const base = [...(params.driver.args ?? [])]
    return runAcpSideSession({
      params, acpArgs: base.includes('acp') ? base : [...base, 'acp', '--stdio'],
      useFork: Boolean(params.threadId), forbidSessionNew: false, normalizeUsage: normalizeAcpUsage, signal,
    })
  }
  throw new Fault(`当前工具 (${kind}) 暂不支持只读侧边追问`, 400, 'UNSUPPORTED_DRIVER')
}

async function resolveAllowedCwd(folders: string[], rawCwd: string): Promise<string> {
  let target: string
  try { target = await realpath(rawCwd) } catch { throw new Fault('目标工作目录不存在或无法访问', 404, 'CWD_NOT_FOUND') }
  const roots = (await Promise.all(folders.map((f) => realpath(f).catch(() => null)))).filter((r): r is string => r !== null)
  ensure(roots.some((root) => inside(root, target)), '只能访问已登记工作目录', 403, 'CWD_FORBIDDEN')
  return target
}

export async function runSideQuestionInspect(
  cfg: NodeConfig,
  rawArg: string,
  auth?: ManagedAuthRuntime,
): Promise<SideQuestionResult | SideQuestionNodeError | { ok: true; cancelled: boolean; cancelId: string }> {
  const redact = auth ? [auth.secret] : undefined
  let parsed: Record<string, unknown>
  try { parsed = JSON.parse(rawArg) as Record<string, unknown> } catch {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: '侧边追问参数无效' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: '侧边追问参数无效' }
  }
  if (typeof parsed.cancelId === 'string' && parsed.question === undefined) {
    const cancelId = parsed.cancelId.trim()
    return cancelId
      ? { ok: true, cancelled: cancelSideQuestion(cancelId), cancelId }
      : { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: '取消编号无效' }
  }

  const payload = parsed as unknown as SideQuestionWirePayload
  let cancelId = ''
  let controller: AbortController | undefined
  const trimOpt = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  try {
    cancelId = required(payload.cancelId, '请求编号', 160).trim()
    const installed = cfg.drivers.find((d) => d.id === required(payload.driver, '工具', 128).trim())
    ensure(installed, '机器没有该工具', 404, 'DRIVER_NOT_FOUND')
    const canonicalCwd = await resolveAllowedCwd(cfg.folders, required(payload.cwd, '工作目录', 4000).trim())
    const question = required(payload.question, '追问内容', 16_000).trim()
    ensure(!activeControllers.has(cancelId), '重复的侧边追问请求编号', 409, 'DUPLICATE_REQUEST')
    ensure(activeControllers.size < MAX_CONCURRENT, '当前节点同时进行的侧边追问过多，请稍后重试', 429, 'SIDE_QUESTION_BUSY')

    controller = new AbortController()
    activeControllers.set(cancelId, controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)])
    const settings =
      payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings)
        ? Object.fromEntries(
            Object.entries(payload.settings).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
          )
        : undefined
    return await runSideQuestion({
      driver: { ...installed, env: runtimeEnvOf(installed) }, cwd: canonicalCwd, question,
      threadId: trimOpt(payload.threadId), quote: payload.quote, history: payload.history,
      excerpt: payload.excerpt, excerptTruncated: payload.excerptTruncated,
      model: trimOpt(payload.model), effort: trimOpt(payload.effort),
      ...(settings ? { settings } : {}),
      ...(payload.readOnly === true ? { readOnly: true } : {}),
      auth,
    }, signal)
  } catch (err) {
    if (controller?.signal.aborted) return { ok: false, status: 499, code: 'SIDE_QUESTION_CANCELLED', error: '侧边追问已取消' }
    if (err instanceof Fault) return { ok: false, status: err.status, code: err.code ?? 'SIDE_QUESTION_FAILED', error: scrubSecrets(err.message, redact) }
    return { ok: false, status: 502, code: 'SIDE_QUESTION_FAILED', error: scrubSecrets(err instanceof Error ? err.message : '侧边追问执行失败', redact) }
  } finally {
    if (controller && activeControllers.get(cancelId) === controller) activeControllers.delete(cancelId)
  }
}
