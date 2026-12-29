import { isAbsolute, relative } from 'node:path'
import type { Emit, HarnessAdapter, Input, NativeEvent, Open } from '../contracts/native.ts'
import {
  activity,
  createCodexAdapter,
  fetchTurns,
  normalizeCodexUsage,
  parseCodexReviewTarget,
  parseCodexRpcCommand,
  parts,
  resolveCodexSkills,
  textOf,
  TURN_PAGE_SIZE,
  visible,
} from './codex-adapter.ts'
import {
  catalog,
  fetchCodexCommandsSnapshot,
  requests,
  turnOptions,
  type CatalogUpdater,
  type CodexCollaborationMode,
  type CodexSkillEntry,
} from './codex-controls.ts'
import { connect, isActiveWriterError, type Client } from './codex-rpc.ts'
import { mergeAuthModelsControl, scrubSecrets, secretsFromConfig, type Row } from './stdio.ts'

export { normalizeCodexUsage, parseCodexReviewTarget, parseCodexRpcCommand, resolveCodexSkills }

const MAX_SHOWN_KEYS = 4000
const MAX_TRACKED_TURNS = 500
const MAX_INITIAL_TURNS = 50
const IDLE_BACKOFF_MS = [1000, 1800, 3000, 5000]
const WRITER_YIELD_DELAY_MS = 900

function boundedAdd(set: Set<string>, key: string, max: number): void {
  set.add(key)
  while (set.size > max) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

function boundedSet<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

// Project both native history and live notifications through bounded sets/maps.
// A second app-server reports a live writer's turn as "interrupted" with no
// completedAt. Only an actual completion can fold that turn in the timeline.
function timeline(emit: Emit) {
  const shown = new Set<string>()
  const done = new Set<string>()
  const labels = new Map<string, string>()
  const answers = new Map<string, string>()
  const deliveries = new Map<string, string>()
  const pending = new Map<string, string>()
  const messages = new Map<string, Row>()
  const usage = new Map<string, Row>()
  let active: string | undefined

  function post(event: NativeEvent): boolean {
    if (event.key) {
      if (shown.has(event.key)) return false
      boundedAdd(shown, event.key, MAX_SHOWN_KEYS)
    }
    emit(event)
    return true
  }

  function start(turn: string, id?: string): boolean {
    if (!turn || done.has(turn)) return false
    active = turn
    if (id) boundedSet(labels, turn, id, MAX_TRACKED_TURNS)
    return post({ type: 'start', turn, id: labels.get(turn), key: `${turn}/start` })
  }

  function item(turn: string, entry: Row): boolean {
    if (!turn || !entry?.id || !visible(entry)) return false
    const key = `${turn}/${entry.type}/${entry.id}`
    if (shown.has(key)) return false
    if (entry.type === 'userMessage') {
      const text = textOf(entry.content)
      const id = entry.clientId ?? `native:${entry.id}`
      if (entry.clientId) {
        boundedSet(deliveries, id, text, MAX_TRACKED_TURNS)
        pending.delete(id)
      }
      boundedSet(labels, turn, id, MAX_TRACKED_TURNS)
      return post({ type: 'user', turn, id, text, key })
    }
    const id = labels.get(turn)
    if (entry.type === 'agentMessage' && entry.text) {
      const progress = entry.phase === 'commentary' || entry.delivery === 'async'
      const text = progress ? entry.text : [answers.get(turn), entry.text].filter(Boolean).join('\n\n')
      if (!progress) boundedSet(answers, turn, text, MAX_TRACKED_TURNS)
      return post({ type: progress ? 'progress' : 'answer', turn, id, key, text, state: entry.phase })
    }
    const text = activity(entry)
    if (entry.type === 'contextCompaction') {
      post({ type: 'status', turn, id, state: 'compacted', text: '已压缩上下文', key: `${turn}/compacted/${entry.id}` })
    }
    return text ? post({ type: 'progress', turn, id, key, text, state: entry.status, detail: { kind: entry.type } }) : false
  }

  function consume(turn: Row, live = false): boolean {
    if (!turn.id || done.has(turn.id)) return false
    let emitted = false
    const items: Row[] = turn.items ?? []
    for (const entry of items) {
      if (entry.type === 'userMessage' && item(turn.id, entry)) emitted = true
    }
    if (start(turn.id)) emitted = true
    for (const entry of items) {
      if (entry.type !== 'userMessage' && item(turn.id, entry)) emitted = true
    }
    if (!live && (turn.status === 'inProgress' || (turn.status === 'interrupted' && turn.completedAt == null))) {
      return emitted
    }
    boundedAdd(done, turn.id, MAX_TRACKED_TURNS)
    answers.delete(turn.id)
    if (active === turn.id) active = undefined
    const label = labels.get(turn.id)
    if (label) pending.delete(label)
    const turnUsage = usage.get(turn.id)
    usage.delete(turn.id)
    const ended = post({
      type: 'end',
      turn: turn.id,
      id: label,
      key: `${turn.id}/end`,
      state: turn.status,
      text: turn.error?.message,
      detail: { durationMs: turn.durationMs, usage: turnUsage },
    })
    return emitted || ended
  }

  return {
    get active() {
      return active
    },
    get id() {
      return active ? labels.get(active) : undefined
    },
    post,
    start,
    consume,
    deliveries,
    pending,
    trackPending(id: string, text: string) {
      if (!deliveries.has(id)) boundedSet(pending, id, text, MAX_TRACKED_TURNS)
    },
    clearActivity() {
      active = undefined
    },
    notify(method: string, p: Row) {
      const { turnId: turn, item: entry, itemId } = p
      switch (method) {
        case 'thread/tokenUsage/updated': {
          const last = p.tokenUsage?.last
          if (turn && !done.has(turn) && last) {
            boundedSet(
              usage,
              turn,
              {
                inputTokens: last.inputTokens,
                outputTokens: last.outputTokens,
                cachedInputTokens: last.cachedInputTokens,
                inputIncludesCache: true,
              },
              MAX_TRACKED_TURNS,
            )
          }
          break
        }
        case 'turn/started':
          start(p.turn.id)
          break
        case 'turn/completed':
          consume(p.turn, true)
          break
        case 'item/started':
          if (entry.type === 'agentMessage') boundedSet(messages, entry.id, entry, MAX_TRACKED_TURNS)
          if (entry.type === 'userMessage') item(turn, entry)
          break
        case 'item/completed':
          messages.delete(entry.id)
          item(turn, entry)
          break
        case 'item/agentMessage/delta': {
          const msg = messages.get(itemId)
          if (msg && visible(msg) && msg.phase !== 'commentary' && msg.delivery !== 'async') {
            post({ type: 'delta', turn, id: labels.get(turn), text: p.delta })
          }
          break
        }
        case 'thread/compacted': {
          const targetTurn = turn ?? active
          post({
            type: 'status',
            turn: targetTurn,
            id: targetTurn ? labels.get(targetTurn) : undefined,
            state: 'compacted',
            text: '已压缩上下文',
            detail: p,
          })
          break
        }
      }
    },
  }
}

export const open: Open = async (cfg, rawEmit) => {
  const redact = secretsFromConfig(cfg)
  const emit: Emit = (event) => {
    if (event.type === 'controls' && event.controls && cfg.auth?.models?.length) {
      rawEmit({ ...event, controls: mergeAuthModelsControl(event.controls, cfg.auth.models) })
      return
    }
    if ((event.type === 'error' || event.type === 'end') && event.text && redact.length) {
      rawEmit({ ...event, text: scrubSecrets(event.text, redact) })
      return
    }
    rawEmit(event)
  }
  const { cwd, signal } = cfg
  const config = cfg.mcp?.length
    ? { mcp_servers: Object.fromEntries(cfg.mcp.map(({ name, ...opts }) => [name, opts])) }
    : undefined
  const stream = timeline(emit)
  let threadId = cfg.thread
  let owner = false
  let closed = false
  let waiting = false
  let timer: NodeJS.Timeout | undefined
  let release: NodeJS.Timeout | undefined
  let client: Client
  let update: CatalogUpdater
  let idlePolls = 0
  let discoveredSkills: CodexSkillEntry[] = []
  let collaborationModes: CodexCollaborationMode[] = []
  let activeCollaborationMode: 'plan' | 'default' | undefined

  const prompts = requests(
    (e) => emit({ ...e, turn: stream.active, id: stream.id }),
    (packet) => client.write(packet),
  )

  function shutdown() {
    closed = true
    clearTimeout(timer)
    clearTimeout(release)
    prompts.forget()
  }

  function handleMessage(source: Client, method: string, params: Row, id?: string | number) {
    if (closed || source !== client) return
    if (params.threadId && params.threadId !== threadId) {
      if (id != null) source.write({ id, error: { code: -32602, message: 'Different thread' } })
      return
    }
    if (id != null) return prompts.request(method, params, id)
    if (method === 'serverRequest/resolved') prompts.forget(params.requestId)
    if (method === 'turn/completed') prompts.forget()
    if (method === 'thread/closed') {
      owner = false
      idlePolls = 0
      schedule()
    }
    if (method === 'thread/settings/updated' && params.threadSettings) update?.(params.threadSettings)
    if (method === 'skills/changed') {
      void refreshCommands(true).catch(() => {})
      return
    }
    stream.notify(method, params)
    if (method === 'turn/completed' && owner) {
      clearTimeout(release)
      release = setTimeout(() => void serialize(yieldWriter).catch(() => {}), WRITER_YIELD_DELAY_MS)
    }
  }

  async function begin(): Promise<Client> {
    let conn!: Client
    conn = await connect(
      cfg,
      (method, params, id) => handleMessage(conn, method, params, id),
      (reason) => {
        if (conn !== client) return
        const activeTurn = stream.active
        const activeId = stream.id
        shutdown()
        stream.clearActivity()
        emit({
          type: 'error',
          state: 'fatal',
          text: reason.message,
          id: activeId,
          turn: activeTurn,
          detail: { fatal: true, closed: true },
        })
      },
    )
    return conn
  }

  client = await begin()
  const call = (method: string, params: Row = {}) => client.call(method, params)

  async function refreshCommands(forceReload = false): Promise<void> {
    if (closed) return
    const snapshot = await fetchCodexCommandsSnapshot(client, cwd, { forceReload })
    if (closed) return
    discoveredSkills = snapshot.skills
    collaborationModes = snapshot.collaborationModes
    emit({ type: 'commands', thread: threadId, commands: snapshot.commands })
  }
  const verify = (thread: Row) => {
    if (
      !thread?.id ||
      thread.archived ||
      thread.ephemeral ||
      !isAbsolute(thread.cwd) ||
      relative(cwd, thread.cwd) !== '' ||
      (threadId && threadId !== thread.id)
    ) {
      throw Error('Codex 线程与指定目录不一致')
    }
  }

  async function inspect() {
    const { data } = await call('thread/list', {
      cwd,
      includedThreadIds: [threadId],
      modelProviders: [],
      currentAccountOnly: true,
    })
    const found = data.find((t: Row) => t.id === threadId)
    if (!found) throw Error('该原生登录或目录下找不到指定 Codex 线程')
    verify(found)
    const { thread } = await call('thread/read', { threadId, includeTurns: false })
    verify(thread)
    await recent()
    return thread
  }

  // Observe by reading only. A writer is requested only when submitting input.
  async function acquire() {
    try {
      const info = await call('thread/resume', { threadId, excludeTurns: true, config })
      verify(info.thread)
      owner = true
      idlePolls = 0
      if (info.thread.status?.type === 'idle') stream.clearActivity()
      clearTimeout(timer)
      update(info)
    } catch (err) {
      if (!isActiveWriterError(err, threadId)) throw err
    }
  }

  function schedule(delay = 450) {
    clearTimeout(timer)
    if (!closed && !owner && !signal.aborted) timer = setTimeout(poll, delay)
  }

  let last: string | undefined
  let failed = false
  let nextCheck = 0
  let chain = Promise.resolve()

  function serialize(job: () => Promise<void>) {
    const submitted = chain.then(job)
    chain = submitted.catch(() => {})
    return submitted
  }

  // Release idle exclusive writer cleanly so another native client (e.g. Desktop)
  // can resume the thread, serialized so in-flight requests never bind to a closed client.
  async function yieldWriter() {
    if (!owner || waiting || closed || stream.active || stream.pending.size || prompts.hasPending()) return
    const { data } = await call('thread/backgroundTerminals/list', { threadId, limit: 1 })
    if (data.length || (await queue()).length || prompts.hasPending()) return
    const { thread } = await call('thread/read', { threadId, includeTurns: false })
    if (closed || !owner || stream.active || prompts.hasPending() || thread.status?.type !== 'idle') return
    const observer = await begin()
    if (closed || !owner || waiting || stream.active || stream.pending.size || prompts.hasPending()) {
      await observer.close().catch(() => {})
      return
    }
    const writer = client
    owner = false
    client = observer
    idlePolls = 0
    await writer.close().catch(() => {})
    schedule(IDLE_BACKOFF_MS[0])
  }

  // Only start our unchanged head item; another owner may have modified the queue.
  async function startPending() {
    if (stream.active || closed || !stream.pending.size) return
    const [first] = await queue()
    if (
      !first?.id ||
      first.input?.length !== 1 ||
      first.input[0].type !== 'text' ||
      first.input[0].text_elements?.length ||
      stream.pending.get(first.clientUserMessageId) !== first.input[0].text
    ) {
      return
    }
    if (!owner) await acquire()
    if (!owner || stream.active) return
    const { turn } = await call('thread/queue/start', { threadId, queuedSubmissionId: first.id })
    if (turn?.id) stream.start(turn.id, first.clientUserMessageId)
  }

  async function recent(): Promise<boolean> {
    const turns = await fetchTurns(
      call,
      threadId!,
      MAX_INITIAL_TURNS,
      last ? 8 : TURN_PAGE_SIZE,
      last,
      () => closed || owner,
    )
    if (!turns) return false
    if (turns.length) last = turns[0].id
    let changed = false
    for (const turn of turns.reverse()) {
      if (stream.consume(turn)) changed = true
    }
    return changed
  }

  async function poll() {
    if (closed || owner || signal.aborted) return
    let changed = false
    try {
      changed = await recent()
      if ((waiting || stream.pending.size) && Date.now() >= nextCheck) {
        nextCheck = Date.now() + 2500
        await serialize(async () => {
          if (closed) return
          if (!stream.active && stream.pending.size) await startPending()
          if (waiting) await ready()
        })
      }
      failed = false
    } catch {
      if (!failed && !closed) emit({ type: 'status', state: 'queue', text: '正在重新读取 Codex 原线程' })
      failed = true
    }
    if (failed) {
      schedule(3000)
    } else if (stream.active || stream.pending.size || waiting) {
      idlePolls = 0
      schedule(350)
    } else if (changed) {
      idlePolls = 0
      schedule(IDLE_BACKOFF_MS[0])
    } else {
      const nextDelay = IDLE_BACKOFF_MS[Math.min(idlePolls, IDLE_BACKOFF_MS.length - 1)]
      idlePolls = Math.min(idlePolls + 1, IDLE_BACKOFF_MS.length - 1)
      schedule(nextDelay)
    }
  }

  async function queue() {
    let cursor: string | undefined
    const list: Row[] = []
    do {
      const page = await call('thread/queue/list', { threadId, cursor })
      if (Array.isArray(page.data)) list.push(...page.data)
      cursor = page.nextCursor
    } while (cursor)
    return list
  }

  function direct(input: Input): boolean {
    if (input.files?.length) return true
    if (input.skills?.length) return true
    if (parseCodexRpcCommand(input)) return true
    if (resolveCodexSkills(input, discoveredSkills).length > 0) return true
    if (activeCollaborationMode === 'plan') return true
    const requested = turnOptions(input.settings ?? cfg.settings, update)
    const observed = update?.actual ?? {}
    for (const [key, value] of Object.entries(requested)) {
      if (value == null || value === '') continue
      if (observed[key] !== undefined && observed[key] === value) continue
      return true
    }
    return false
  }

  async function ready() {
    if (!owner) await acquire()
    const ok = owner && !stream.active && !(await queue()).length
    if (ok && waiting) {
      waiting = false
      emit({ type: 'status', state: 'queue' })
    }
    return ok
  }

  async function prepare(input: Input) {
    if (closed) throw Error('Codex 进程已退出')
    clearTimeout(release)
    if (!direct(input)) return true
    let ok = false
    await serialize(async () => {
      ok = await ready()
      if (!ok) {
        waiting = true
        emit({
          type: 'status',
          id: input.id,
          state: 'wait',
          text: '原生队列仅接收沿用会话设置的文字。已保留本条消息，等原线程可用后发送。',
        })
        idlePolls = 0
        schedule(350)
      }
    })
    return ok
  }

  async function send(input: Input) {
    signal.throwIfAborted()
    if (closed) throw Error('Codex 进程已退出')
    clearTimeout(release)
    idlePolls = 0
    const { id, text } = input
    const ack = (state: string, turn?: string): void => {
      stream.post({ type: 'ack', id, state, turn, key: `ack/${id}` })
    }
    if (!owner) await inspect()
    const seen = stream.deliveries.get(id) ?? stream.pending.get(id)
    if (seen !== undefined) {
      if (text !== seen) throw Error('此投递编号已用于其他消息')
      return ack(stream.pending.has(id) ? 'queued' : 'accepted')
    }
    const queued = await queue()
    const match = queued.find((q) => q.clientUserMessageId === id)
    if (match) {
      if (textOf(match.input) !== text) throw Error('此投递编号已用于其他消息')
      stream.trackPending(id, text)
      return ack('queued')
    }
    if (!owner) await acquire()
    const rpcCmd = parseCodexRpcCommand(input)
    const resolvedSkills = resolveCodexSkills(input, discoveredSkills)
    const settings = input.settings ?? cfg.settings
    const opts = turnOptions(settings, update)

    const buildCollabPayload = (mode: 'plan' | 'default') => {
      const preset = collaborationModes.find((m) => m.mode === mode)
      if (collaborationModes.length > 0 && !preset) {
        throw Error(`当前 Codex 服务未启用 ${mode} 协作模式`)
      }
      return {
        mode,
        settings: {
          model: opts.model ?? preset?.model ?? update?.actual.model ?? null,
          reasoning_effort: opts.effort ?? preset?.reasoningEffort ?? update?.actual.effort ?? null,
          developer_instructions: null,
        },
      }
    }

    const completeLocalRpc = (state: string, answerText: string, detail?: unknown) => {
      ack('accepted')
      stream.post({ type: 'start', id, turn: id, key: `${id}/start` })
      stream.post({ type: 'status', id, turn: id, state, text: answerText, ...(detail !== undefined ? { detail } : {}) })
      stream.post({ type: 'answer', id, turn: id, text: answerText })
      stream.post({ type: 'end', id, turn: id, state: 'completed', key: `${id}/end` })
    }

    if (rpcCmd) {
      if (!owner || stream.active || queued.length) {
        throw Error('原生线程仍在使用，请稍后重试原生命令。')
      }
      if (rpcCmd.name === 'compact') {
        const res = await call('thread/compact/start', { threadId })
        const startedTurn = res?.turn?.id ?? stream.active
        if (startedTurn) {
          ack('accepted', startedTurn)
          stream.start(startedTurn, id)
        } else {
          completeLocalRpc('compacted', '已压缩上下文。', res)
        }
        return
      }
      if (rpcCmd.name === 'review') {
        const target = parseCodexReviewTarget(rpcCmd.args)
        const res = await call('review/start', { threadId, target, delivery: 'inline' })
        const startedTurn = res?.turn?.id ?? stream.active
        if (startedTurn) {
          ack('accepted', startedTurn)
          stream.start(startedTurn, id)
        } else {
          completeLocalRpc('review_started', '已启动原生代码评审。', res)
        }
        return
      }
      if (rpcCmd.name === 'fork') {
        const res = await call('thread/fork', { threadId })
        const forkedId = res?.thread?.id ?? res?.threadId
        const msg = forkedId ? `已从当前线程分叉新线程：${forkedId}` : '已分叉新线程。'
        completeLocalRpc('forked', msg, { ...(forkedId ? { forkedThreadId: forkedId } : {}), result: res })
        return
      }
      if (rpcCmd.name === 'revert') {
        const listed = rpcCmd.args
          ? null
          : await call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc' }).catch(() => null)
        const beforeTurnId =
          rpcCmd.args || (Array.isArray(listed?.data) && typeof listed.data[0]?.id === 'string' ? listed.data[0].id : '')
        if (!beforeTurnId) throw Error('请指定要回退的回合编号，例如 /revert <turnId>')
        const res = await call('thread/revert', { threadId, beforeTurnId })
        completeLocalRpc('reverted', '已回退当前原生线程。', res)
        return
      }
      if (rpcCmd.name === 'plan' || rpcCmd.name === 'default') {
        const turningOff = rpcCmd.name === 'default' || /^(?:off|exit|cancel|default)$/i.test(rpcCmd.args)
        const targetMode: 'plan' | 'default' = turningOff ? 'default' : 'plan'
        const collaborationMode = buildCollabPayload(targetMode)
        const promptText =
          rpcCmd.name === 'plan' && /^(?:off|exit|cancel|default)$/i.test(rpcCmd.args) ? '' : rpcCmd.args
        activeCollaborationMode = targetMode
        if (!promptText) {
          completeLocalRpc(
            'mode_changed',
            targetMode === 'plan' ? '已切换到原生 Plan 协作模式。' : '已切回原生 Default 协作模式。',
            { collaborationMode },
          )
          return
        }
        const planArgs = {
          threadId,
          clientUserMessageId: id,
          input: parts({ ...input, text: promptText }, resolvedSkills),
          ...opts,
          collaborationMode,
        }
        stream.trackPending(id, text)
        try {
          const { turn } = await call('turn/start', planArgs)
          if (!turn?.id) throw Error('Codex 未返回回合编号')
          ack('accepted', turn.id)
          stream.start(turn.id, id)
        } catch (err) {
          stream.pending.delete(id)
          throw err
        }
        return
      }
    }

    const args = { threadId, clientUserMessageId: id, input: parts(input, resolvedSkills) }
    if (!owner || stream.active || queued.length) {
      if (direct(input)) throw Error('原生线程仍在使用，所选设置和附件未发送。')
      const { queuedSubmission: q } = await call('thread/queue/add', args)
      if (!q?.id || q.clientUserMessageId !== id || textOf(q.input) !== text) throw Error('Codex 未确认入队')
      stream.trackPending(id, text)
      ack('queued')
      emit({
        type: 'status',
        state: 'queue',
        text:
          !owner && !stream.active
            ? '已进入 Codex 原生队列，当前由另一客户端持有。可在原客户端启动，或等待释放后继续。'
            : '已进入 Codex 原生队列，使用原线程的设置',
      })
      if (owner && !stream.active) {
        await startPending().catch(() => emit({ type: 'status', state: 'queue', text: '请在 Codex 查看排队消息' }))
      }
      return
    }
    const turnParams: Row = {
      ...args,
      ...opts,
      ...(activeCollaborationMode === 'plan' ? { collaborationMode: buildCollabPayload('plan') } : {}),
    }
    stream.trackPending(id, text)
    try {
      const { turn } = await call('turn/start', turnParams)
      if (!turn?.id) throw Error('Codex 未返回回合编号')
      ack('accepted', turn.id)
      stream.start(turn.id, id)
    } catch (err) {
      stream.pending.delete(id)
      throw err
    }
  }

  try {
    if (threadId) {
      const thread = await inspect()
      update = await catalog(client, cwd, emit)
      update(thread)
      schedule()
    } else {
      const info = await call('thread/start', { cwd, config })
      verify(info.thread)
      threadId = info.thread.id
      owner = true
      update = await catalog(client, cwd, emit)
      update(info)
    }
    emit({ type: 'thread', thread: threadId, key: `thread/${threadId}` })
    await refreshCommands(false).catch(() => {})
    emit({ type: 'status', state: 'queue' })
    return {
      prepare,
      send: (input) => serialize(() => send(input)),
      respond: prompts.respond,
      async cancel() {
        if (!owner || !stream.active) throw Error('请从当前持有线程的原生客户端中断')
        await call('turn/interrupt', { threadId, turnId: stream.active })
      },
      async close() {
        shutdown()
        await client.close()
      },
    }
  } catch (err) {
    shutdown()
    await client.close()
    throw err
  }
}

export const codex = open
export const codexAdapter: HarnessAdapter = createCodexAdapter(open)
