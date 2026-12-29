import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { Control, HarnessAdapter, Input, NativeConfig, Open, Option } from '../contracts/native.ts'
import {
  buildClaudeManagedEnv,
  buildMcpConfig,
  claudeSignInArgs,
  claudeSignOutArgs,
  configureClaudeGateway,
  discoverClaude,
  formatSuggestionOption,
  probeClaudeCommands,
  probeClaudeControls,
  probeHelp,
} from './claude-probe.ts'
import {
  buildClaudeCatalogControls,
  choices,
  extractLocalCommandStdout,
  extractText,
  listClaudeThreads,
  mapClaudeCommands,
  mapClaudeModelOptions,
  nonNeg,
  normalizeClaudeUsage,
  parseClaudeStatus,
  previewClaudeThread,
  unwrapLocalCommandStdout,
} from './claude-transcript.ts'
import { menuOrder, mergeAuthModelsControl, pipe, scrubSecrets, secretsFromConfig, turns, type Row } from './stdio.ts'

export {
  buildClaudeCatalogControls,
  mapClaudeCommands,
  mapClaudeModelOptions,
  normalizeClaudeUsage,
  parseClaudeStatus,
}

export const open: Open = async (cfg: NativeConfig, emit) => {
  const helpText = await probeHelp(cfg)
  const modes = choices(helpText, 'permission-mode')
  const redact = secretsFromConfig(cfg)
  const actor = turns(emit)
  let thread = cfg.thread
  let launched = ''
  let closed = false
  let cancelling = false
  let rpcExited = false
  let partial = ''
  let blocks: string[] = []
  let lastMsgId: string | undefined
  let lastMsgText = ''
  let actualMode: string | undefined
  let actualModel: string | undefined
  let actualEffort: string | undefined
  let appliedMode: string | undefined
  let appliedModel: string | undefined
  let appliedEffort: string | undefined
  let models: Row[] = []
  let initCommands: Row[] = []
  let systemSlash: unknown
  let systemSkills: unknown
  let expectingSessionRotation = false
  let compactedInTurn = false
  let localCommandOutputs: string[] = []
  let current: Record<string, string> = {}
  let mcpSecretEnv: Record<string, string> = {}
  let rpc: ReturnType<typeof pipe> | undefined
  let lastRpc: ReturnType<typeof pipe> | undefined
  let done = Promise.withResolvers<Row>()
  const pending = new Map<string, PromiseWithResolvers<Row>>()

  const temp = cfg.mcp?.length ? await mkdtemp(join(tmpdir(), 'tycho-mcp-')) : undefined
  const configFile = temp ? join(temp, 'servers.json') : undefined
  const cleanupTempSync = () => {
    if (temp) {
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {}
    }
  }
  if (temp) {
    process.once('exit', cleanupTempSync)
    cfg.signal.addEventListener('abort', cleanupTempSync, { once: true })
  }

  function controls() {
    const all: Control[] = []
    if (modes.length) {
      all.push({
        id: 'mode',
        label: '权限模式',
        category: 'permission',
        scope: 'session',
        source: actualMode ? 'session' : 'cli',
        current: current.mode ?? actualMode,
        actual: actualMode,
        options: modes.map((o) => (o.id === 'bypassPermissions' || o.id === 'dontAsk' ? { ...o, risky: true } : o)),
      })
    }
    const model = current.model ?? actualModel ?? models[0]?.value
    if (models.length) {
      all.push({
        id: 'model',
        label: '模型',
        category: 'model',
        scope: 'session',
        source: 'session',
        current: model,
        actual: actualModel,
        options: mapClaudeModelOptions(models),
      })
    }
    const selected = models.find((v) => v.value === model)
    const efforts =
      selected?.supportsEffort === false
        ? []
        : Array.isArray(selected?.supportedEffortLevels)
          ? selected.supportedEffortLevels
              .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
              .map((id: string) => ({ id, label: id }))
          : choices(helpText, 'effort')
    if (efforts.length) {
      all.push({
        id: 'effort',
        label: '推理强度',
        category: 'effort',
        scope: 'launch',
        source: selected?.supportedEffortLevels ? 'session' : 'cli',
        current: current.effort,
        actual: actualEffort ?? appliedEffort,
        options: menuOrder(efforts),
      })
    }
    emit({ type: 'controls', thread, controls: mergeAuthModelsControl(all, cfg.auth?.models) })
  }

  function publishCommands() {
    const commands = mapClaudeCommands(initCommands, systemSlash, systemSkills)
    if (commands.length) emit({ type: 'commands', thread, commands })
  }

  function request(subtype: string, payload?: Row) {
    const id = randomUUID()
    const wait = Promise.withResolvers<Row>()
    const timer = setTimeout(() => wait.reject(Error('Claude 未确认 ' + subtype)), 30000)
    pending.set(id, wait)
    try {
      rpc!.write({ type: 'control_request', request_id: id, request: { subtype, ...(payload ?? {}) } })
    } catch (e) {
      wait.reject(e)
    }
    return wait.promise.finally(() => {
      clearTimeout(timer)
      pending.delete(id)
    })
  }

  const reply = (id: string, response: Row) =>
    rpc!.write({ type: 'control_response', response: { request_id: id, ...response } })

  function permit(id: string, req: Row) {
    if (!actor.active || req?.subtype !== 'can_use_tool') {
      return reply(id, { subtype: 'error', error: 'Unsupported control request' })
    }
    actor.start()
    const { tool_name: tool, input, tool_use_id: toolUseID } = req
    const questions = tool === 'AskUserQuestion' ? input?.questions : undefined
    const suggestions: Row[] = Array.isArray(req.permission_suggestions)
      ? req.permission_suggestions.filter((s: unknown): s is Row => Boolean(s && typeof s === 'object'))
      : []
    const options: Option[] = questions
      ? [
          { id: 'answer', label: '回答' },
          { id: 'deny', label: '取消' },
        ]
      : [{ id: 'allow', label: '允许这一次' }, ...suggestions.map(formatSuggestionOption), { id: 'deny', label: '拒绝' }]
    const detail: Row = {
      tool,
      input,
      questions,
      reason: req.decision_reason,
      ...(suggestions.length ? { permission_suggestions: suggestions } : {}),
    }
    actor.ask(id, questions ? '需要你的回答' : tool, detail, options, (choice, value) => {
      if (choice === 'deny') {
        return reply(id, { subtype: 'success', response: { behavior: 'deny', message: 'User declined', toolUseID } })
      }
      if (choice.startsWith('allow_suggestion_')) {
        const picked = suggestions[Number(choice.slice('allow_suggestion_'.length))]
        if (!picked) throw Error('申请或选项已失效')
        reply(id, {
          subtype: 'success',
          response: { behavior: 'allow', updatedInput: input, updatedPermissions: [picked], toolUseID },
        })
        if (picked.type === 'setMode' && typeof picked.mode === 'string') {
          actualMode = appliedMode = picked.mode
          current = { ...current, mode: picked.mode }
          launched = JSON.stringify([appliedMode, appliedModel, appliedEffort])
          controls()
        }
        return
      }
      let updatedInput = input
      if (questions) {
        const answers = Object.fromEntries(
          questions.map((q: Row, i: number) => {
            const res = Array.isArray(value) ? value[i] : (value as Row)?.[q.id || q.question]
            const ans =
              q.multiSelect && Array.isArray(res) && res.every((v) => typeof v === 'string') ? res.join(', ') : res
            if (typeof ans !== 'string' || !ans.trim()) throw Error('请填写回答')
            return [q.question, ans]
          }),
        )
        updatedInput = { ...input, answers }
      }
      reply(id, { subtype: 'success', response: { behavior: 'allow', updatedInput, toolUseID } })
    })
  }

  function receive(e: Row) {
    if (e.type === 'control_response') {
      const r = e.response
      const wait = pending.get(r?.request_id)
      if (r?.subtype === 'success') wait?.resolve(r.response ?? {})
      else wait?.reject(Error(scrubSecrets(String(r?.error ?? '原生控制请求未完成'), redact)))
      return
    }
    if (e.type === 'control_request') return permit(e.request_id, e.request)
    if (e.type === 'control_cancel_request') return actor.forget(e.request_id)
    if (e.session_id && thread && thread !== e.session_id) {
      if (expectingSessionRotation) {
        thread = e.session_id
        emit({ type: 'thread', thread })
      } else {
        throw Error('Claude 返回了其他会话')
      }
    } else if (e.session_id && !thread) {
      thread = e.session_id
      emit({ type: 'thread', thread })
    }
    if (e.type === 'system' && e.subtype === 'init') {
      if (typeof e.permissionMode === 'string') actualMode = e.permissionMode
      if (typeof e.model === 'string') actualModel = e.model
      if (typeof (e.effortLevel ?? e.effort) === 'string') actualEffort = e.effortLevel ?? e.effort
      controls()
      if (Array.isArray(e.slash_commands) || Array.isArray(e.skills)) {
        if (Array.isArray(e.slash_commands)) systemSlash = e.slash_commands
        if (Array.isArray(e.skills)) systemSkills = e.skills
        publishCommands()
      }
      return
    }
    if (e.type === 'system' && e.subtype === 'status') {
      const status = typeof e.status === 'string' ? e.status : ''
      if (actor.active && status) {
        actor.start()
        actor.post({
          type: 'progress',
          state: status,
          text:
            status === 'compacting'
              ? '正在压缩上下文…'
              : typeof e.message === 'string' && e.message
                ? e.message
                : status,
          detail: e,
        })
      }
      return
    }
    if (e.type === 'system' && e.subtype === 'compact_boundary') {
      compactedInTurn = true
      const meta = (
        e.compact_metadata && typeof e.compact_metadata === 'object' ? e.compact_metadata : undefined
      ) as Row | undefined
      const pre = nonNeg(meta?.pre_tokens ?? meta?.preTokens)
      const post = nonNeg(meta?.post_tokens ?? meta?.postTokens)
      const summary =
        pre !== undefined && post !== undefined
          ? `已压缩上下文（${pre} → ${post} tokens）`
          : pre !== undefined
            ? `已压缩上下文（压缩前 ${pre} tokens）`
            : '已压缩上下文'
      if (actor.active) {
        actor.start()
        actor.post({ type: 'status', state: 'compacted', text: summary, detail: meta ?? e })
      } else {
        emit({ type: 'status', thread, state: 'compacted', text: summary, detail: meta ?? e })
      }
      return
    }
    if (e.type === 'system' && e.subtype === 'local_command_output') {
      const raw =
        typeof e.content === 'string'
          ? e.content
          : typeof e.output === 'string'
            ? e.output
            : typeof e.text === 'string'
              ? e.text
              : extractText(e.content)
      const cleaned = unwrapLocalCommandStdout(stripVTControlCharacters(raw)).trim()
      if (actor.active && cleaned) {
        actor.start()
        const sep = localCommandOutputs.length > 0 ? '\n\n' : ''
        localCommandOutputs.push(cleaned)
        actor.post({ type: 'delta', text: `${sep}${cleaned}` })
      }
      return
    }
    if (!actor.active) return
    if (e.type === 'stream_event') {
      actor.start()
      const piece = e.event?.delta
      if (piece?.type === 'text_delta' && typeof piece.text === 'string') {
        if (blocks.length > 0 && !partial) actor.post({ type: 'delta', text: '\n\n' })
        partial += piece.text
        actor.post({ type: 'delta', text: piece.text })
      }
    } else if (e.type === 'assistant') {
      actor.start()
      const texts: string[] = []
      for (const part of e.message?.content ?? []) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
          const unwrapped = unwrapLocalCommandStdout(part.text)
          if (unwrapped) texts.push(unwrapped)
        }
        if (part.type === 'tool_use') actor.post({ type: 'progress', text: part.name, detail: part })
      }
      const blockText = texts.join('\n\n')
      const msgId = typeof e.message?.id === 'string' ? e.message.id : undefined
      let appended = ''
      if (blockText) {
        if (msgId && msgId === lastMsgId && blocks.length > 0) {
          if (blockText !== lastMsgText) {
            if (lastMsgText && blockText.startsWith(lastMsgText)) {
              appended = blockText.slice(lastMsgText.length)
              blocks[blocks.length - 1] = blockText
            } else {
              appended = blockText
              blocks.push(blockText)
            }
            lastMsgText = blockText
          }
        } else {
          appended = blockText
          blocks.push(blockText)
          lastMsgId = msgId
          lastMsgText = blockText
        }
      }
      if (!partial && appended) {
        actor.post({ type: 'delta', text: (blocks.length > 1 && appended === blockText ? '\n\n' : '') + appended })
      }
      partial = ''
    } else if (e.type === 'user') {
      if (e.tool_use_result) {
        actor.post({ type: 'progress', detail: e.tool_use_result })
      } else {
        const stdout = extractLocalCommandStdout(extractText(e.message?.content ?? e.content))
        if (stdout) {
          actor.start()
          const sep = localCommandOutputs.length > 0 ? '\n\n' : ''
          localCommandOutputs.push(stdout)
          actor.post({ type: 'delta', text: `${sep}${stdout}` })
        }
      }
    } else if (e.type === 'result') {
      done.resolve(e)
    }
  }

  async function spawnSession(settings: Record<string, string>, tag: string) {
    const { mode: desired, model, effort } = settings
    if (rpc) await rpc.close()
    appliedMode = desired
    appliedModel = model
    appliedEffort = effort
    actualMode = actualModel = actualEffort = undefined
    current = { ...settings }
    const args = [
      ...(cfg.args ?? []),
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
    ]
    if (configFile) args.push('--mcp-config', configFile)
    if (desired) args.push('--permission-mode', desired)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (thread) args.push('--resume', thread)

    const child = (rpc = lastRpc = pipe(
      { ...cfg, env: buildClaudeManagedEnv(cfg.env, cfg.auth, mcpSecretEnv), redactSecrets: redact },
      args,
      receive,
    ))
    rpcExited = false
    child.done.then((reason) => {
      if (child !== rpc) return
      rpcExited = true
      rpc = undefined
      for (const w of pending.values()) w.reject(reason)
      if (actor.active) cancelling ? done.resolve({ subtype: 'cancelled', _cancelledExit: true }) : done.reject(reason)
    })
    try {
      const info = await request('initialize')
      models = info.models ?? []
      initCommands = Array.isArray(info.commands) ? info.commands : []
      if (typeof info.permissionMode === 'string') actualMode = info.permissionMode
      if (typeof info.model === 'string') actualModel = info.model
      launched = tag
      controls()
      publishCommands()
    } catch (e) {
      await child.close()
      throw e
    }
  }

  function resolveClaudeSettings(raw: Record<string, string>): Record<string, string> {
    const { readOnly, schedule: _schedule, ...rest } = raw
    const isReadOnly = readOnly === 'true' || readOnly === '1'
    if (isReadOnly || rest.mode === 'read-only') {
      const resolved = modes.length
        ? (modes.find((o) => o.id === 'read-only')?.id ?? modes.find((o) => o.id === 'plan')?.id)
        : 'plan'
      if (!resolved) throw Error('当前 Claude 会话不支持只读模式，拒绝降级为可写模式')
      rest.mode = resolved
    }
    return rest
  }

  async function connect(rawSettings: Record<string, string>) {
    const settings = resolveClaudeSettings(rawSettings)
    const { mode: desired, model, effort } = settings
    const tag = JSON.stringify([desired, model, effort])
    if (rpc && !rpcExited && tag === launched) return
    if (desired && modes.length && !modes.some((o) => o.id === desired)) throw Error('Claude 不支持此权限模式')
    const canUpdateLive =
      Boolean(rpc && !rpcExited) &&
      effort === appliedEffort &&
      (desired === appliedMode || Boolean(desired)) &&
      (model === appliedModel || Boolean(model))
    if (canUpdateLive) {
      try {
        if (desired !== appliedMode && desired) {
          const res = await request('set_permission_mode', { mode: desired })
          actualMode =
            typeof res.permissionMode === 'string'
              ? res.permissionMode
              : typeof res.mode === 'string'
                ? res.mode
                : desired
          appliedMode = desired
        }
        if (model !== appliedModel && model) {
          const res = await request('set_model', { model })
          actualModel = typeof res.model === 'string' ? res.model : model
          appliedModel = model
        }
        current = { ...settings }
        launched = tag
        controls()
        return
      } catch {
        if (closed || cfg.signal.aborted) throw Error('会话已关闭')
      }
    }
    await spawnSession(settings, tag)
  }

  async function close() {
    closed = true
    process.off('exit', cleanupTempSync)
    cfg.signal.removeEventListener('abort', cleanupTempSync)
    const closing = new Set([rpc, lastRpc].filter((x): x is ReturnType<typeof pipe> => Boolean(x)))
    await Promise.allSettled([...closing].map((c) => c.close()))
    if (configFile && temp) {
      await rm(configFile, { force: true }).catch(() => {})
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  }

  try {
    if (configFile && cfg.mcp?.length) {
      const built = buildMcpConfig(cfg.mcp)
      mcpSecretEnv = built.secretEnv
      await writeFile(configFile, JSON.stringify({ mcpServers: built.servers }), { mode: 0o600, flag: 'wx' })
    }
    await connect(cfg.settings ?? {})
  } catch (e) {
    await close()
    throw e
  }

  return {
    async send(input: Input) {
      if (closed || actor.active) throw Error('会话已关闭或仍在运行')
      await connect(input.settings ?? cfg.settings ?? {})
      const content: Row[] = [{ type: 'text', text: input.text }]
      for (const f of input.files ?? []) {
        const image = f.mime?.startsWith('image/')
        if (image || f.mime === 'application/pdf') {
          content.push({
            type: image ? 'image' : 'document',
            source: { type: 'base64', media_type: f.mime, data: (await readFile(f.path)).toString('base64') },
          })
        } else {
          content.push({ type: 'text', text: f.name + '\n' + f.path })
        }
      }
      actor.begin(input.id)
      const cmdName = input.command?.name?.replace(/^\//, '').toLowerCase()
      const trimmedText = input.text.trim()
      expectingSessionRotation =
        cmdName === 'clear' || cmdName === 'reset' || /^\/(?:clear|reset)(?:\s|$)/i.test(trimmedText)
      compactedInTurn = false
      localCommandOutputs = []
      cancelling = false
      partial = ''
      blocks = []
      lastMsgId = undefined
      lastMsgText = ''
      done = Promise.withResolvers<Row>()
      const startedAt = Date.now()
      try {
        rpc!.write({
          type: 'user',
          session_id: thread ?? '',
          parent_tool_use_id: null,
          message: { role: 'user', content },
        })
        const result = await done.promise
        actor.start()
        if (partial) {
          blocks.push(partial)
          partial = ''
        }
        const assembled = blocks.filter(Boolean).join('\n\n') || localCommandOutputs.filter(Boolean).join('\n\n')
        if (result._cancelledExit) {
          if (assembled) actor.post({ type: 'answer', text: assembled })
          actor.finish('cancelled', { durationMs: Date.now() - startedAt })
          return
        }
        const failure = Boolean(result.is_error || result.subtype !== 'success')
        const rawResText = typeof result.result === 'string' ? result.result : ''
        const resText = rawResText ? unwrapLocalCommandStdout(rawResText) : ''
        const detail = {
          usage: result.usage,
          cost: result.total_cost_usd,
          durationMs: nonNeg(result.duration_ms) ?? Date.now() - startedAt,
        }
        if (failure && cancelling) {
          if (assembled) actor.post({ type: 'answer', text: assembled })
          actor.finish('cancelled', detail)
          return
        }
        let text = failure
          ? (result.errors?.join('\n') || resText || assembled)
          : !assembled
            ? resText
            : !resText || blocks.at(-1) === resText || assembled.endsWith(resText)
              ? assembled
              : resText === assembled || resText.startsWith(assembled)
                ? resText
                : `${assembled}\n\n${resText}`
        if (!failure && !text) {
          if (compactedInTurn) text = '已压缩上下文。'
          else if (expectingSessionRotation) text = '已重置当前会话上下文。'
        }
        if (failure && text) text = scrubSecrets(text, redact)
        actor.post({ type: failure ? 'error' : 'answer', text })
        actor.finish(failure ? 'failed' : 'completed', detail)
      } finally {
        expectingSessionRotation = false
        cancelling = false
        actor.reset()
      }
    },
    async cancel() {
      if (!actor.active) return
      cancelling = true
      const currentRpc = rpc
      if (!currentRpc) return
      const reqPromise = request('interrupt')
      reqPromise.catch(() => {})
      try {
        await Promise.race([reqPromise, currentRpc.done.then(() => undefined)])
      } catch (err) {
        if (closed || !actor.active || rpc !== currentRpc || rpcExited) return
        const exitedNow = await Promise.race([
          currentRpc.done.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), 50)),
        ])
        if (exitedNow || !actor.active) return
        cancelling = false
        throw err
      }
    },
    respond: actor.respond,
    close,
  }
}

export const claude: Open = open

export const claudeAdapter: HarnessAdapter = {
  id: 'claude',
  label: 'Claude Code',
  open,
  discover: discoverClaude,
  probeControls: (installed, cwd) => probeClaudeControls(installed, cwd),
  probeCommands: (installed, cwd) => probeClaudeCommands(installed, cwd),
  parseStatus: parseClaudeStatus,
  signInArgs: claudeSignInArgs,
  signOutArgs: claudeSignOutArgs,
  configureGateway: configureClaudeGateway,
  listThreads: listClaudeThreads,
  previewThread: previewClaudeThread,
  normalizeUsage: normalizeClaudeUsage,
}
