import { execFile, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SideQuestionMode, SideQuestionQuote, SideQuestionResult, SideQuestionTurn } from '../contracts/browser.ts'
import { Fault, ensure } from '../contracts/errors.ts'
import type { InstalledDriver, ManagedAuthRuntime, Usage } from '../contracts/native.ts'
import { probeCli } from './acp.ts'
import { buildClaudeManagedEnv } from './claude-probe.ts'
import { normalizeClaudeUsage } from './claude.ts'
import { connect as connectCodex, Rejected } from './codex-rpc.ts'
import { normalizeCodexUsage } from './codex.ts'
import { pipe, scrubSecrets, type Row } from './stdio.ts'

export const SIDE_QUESTION_INSTRUCTIONS =
  'You are answering an ephemeral side question (/btw) about the ongoing conversation. ' +
  'This Q&A does not persist to the main thread. Answer concisely and directly.'

export const SIDE_QUESTION_READ_ONLY_INSTRUCTIONS =
  'You are answering an ephemeral, strictly read-only side question (/btw) about the ongoing conversation. ' +
  'Do NOT modify files, execute mutating commands, invoke state-changing tools, or assume this Q&A persists ' +
  'to the main thread. Answer concisely and directly.'

const CLAUDE_HELP_CACHE_TTL_MS = 300_000
const FORBIDDEN_CLAUDE_RE = /^--(?:allow-)?dangerously-skip-permissions(?:=|$)/

export type SideQuestionRunParams = {
  driver: InstalledDriver; cwd: string; question: string; threadId?: string
  quote?: SideQuestionQuote; history?: SideQuestionTurn[]; excerpt?: SideQuestionTurn[]; excerptTruncated?: boolean
  model?: string; effort?: string; settings?: Record<string, string>; readOnly?: boolean; auth?: ManagedAuthRuntime
}

type ClaudeHelpCaps = {
  noSessionPersistence: boolean; forkSession: boolean; strictMcpConfig: boolean
  readOnlyMode?: string; permissionModes: string[]; cachedAt: number
}

const claudeHelpCache = new Map<string, ClaudeHelpCaps>()
export const clearSideQuestionCaches = (): void => claudeHelpCache.clear()

export function isSideQuestionReadOnly(params: Pick<SideQuestionRunParams, 'readOnly' | 'settings'>): boolean {
  if (params.readOnly === true) return true
  const s = params.settings
  if (!s) return false
  return s.readOnly === 'true' || s.readOnly === '1' || s.mode === 'read_only' || s.mode === 'read-only'
}

const formatTurns = (turns: readonly SideQuestionTurn[]): string =>
  turns.slice(-12).map((t) => `[${t.role === 'assistant' ? 'Assistant' : 'User'}]\n${t.text}`).join('\n\n')

export function buildSideQuestionPrompt(opts: {
  question: string; quote?: SideQuestionQuote; history?: SideQuestionTurn[]; excerpt?: SideQuestionTurn[]
  includeExcerpt: boolean; includeInstructions: boolean; readOnly?: boolean
}): string {
  const sections: string[] = []
  if (opts.includeInstructions) {
    const instructions = opts.readOnly ? SIDE_QUESTION_READ_ONLY_INSTRUCTIONS : SIDE_QUESTION_INSTRUCTIONS
    sections.push(`<side_question_instructions>\n${instructions}\n</side_question_instructions>`)
  }
  if (opts.includeExcerpt && opts.excerpt?.length) {
    sections.push(`<recent_conversation_context>\n${formatTurns(opts.excerpt)}\n</recent_conversation_context>`)
  }
  if (opts.quote?.text) {
    const roleAttr = opts.quote.role ? ` role="${opts.quote.role}"` : ''
    sections.push(`<quoted_excerpt${roleAttr}>\n${opts.quote.text}\n</quoted_excerpt>`)
  }
  if (opts.history?.length) sections.push(`<prior_side_questions>\n${formatTurns(opts.history)}\n</prior_side_questions>`)
  sections.push(`<question>\n${opts.question}\n</question>`)
  return sections.join('\n\n')
}

export function makeResult(opts: {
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

export function killChildTree(child: ChildProcess | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    })
    return
  }
  child.kill()
}

export function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
  process.once('exit', cleanup)
  return fn(dir).finally(() => { process.off('exit', cleanup); cleanup() })
}

export const runtimeEnvOf = (driver: InstalledDriver): NodeJS.ProcessEnv | undefined =>
  driver.env ? { ...process.env, ...driver.env } : undefined

export function isAbortError(signal: AbortSignal): Fault {
  if (signal.reason instanceof Fault) return signal.reason
  if (signal.reason instanceof Error && signal.reason.name === 'TimeoutError') {
    return new Fault('侧边追问超时，请缩小范围后重试', 504, 'SIDE_QUESTION_TIMEOUT')
  }
  return new Fault('侧边追问已取消', 499, 'SIDE_QUESTION_CANCELLED')
}

const codexVisible = (item: Row): boolean =>
  !item.hidden && !item.isMeta && !item.moderation?.moderated && (!item.moderation?.display || item.moderation.display.mode === 'show')

const visibleAgentText = (entry: Row | undefined): string | undefined =>
  entry && codexVisible(entry) && entry.phase !== 'commentary' && entry.delivery !== 'async' && typeof entry.text === 'string' && entry.text
    ? entry.text
    : undefined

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

export async function runCodexSideQuestion(params: SideQuestionRunParams, signal: AbortSignal): Promise<SideQuestionResult> {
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
      cwd, ephemeral: true,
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
    readOnlyMode, permissionModes: permChoices, cachedAt: Date.now(),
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
  if (readOnly && caps.strictMcpConfig && !hasFlag('--strict-mcp-config') && !hasFlag('--mcp-config')) args.push('--strict-mcp-config')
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
      initWait.reject(err); resultWait.reject(err)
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

export async function runClaudeSideQuestion(params: SideQuestionRunParams, signal: AbortSignal): Promise<SideQuestionResult> {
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
