import type {
  SideQuestionQuote,
  SideQuestionResult,
  SideQuestionTurn,
} from '../contracts/browser.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { SideQuestionNodeError, SideQuestionNodePayload } from '../contracts/protocol.ts'
import type { Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { truncateUtf16 } from './continuity.ts'
import { resolveManagedAuth } from './identity/managed.ts'

export const MAX_SIDE_QUESTION_CHARS = 16_000
export const MAX_SIDE_QUOTE_CHARS = 12_000
export const MAX_SIDE_HISTORY_TURNS = 12
export const MAX_SIDE_HISTORY_CHARS = 32_000
export const MAX_EXCERPT_TURNS = 12
export const MAX_EXCERPT_CHARS = 16_000

const activeRequests = new Map<string, { node: string; login: string }>()

function optionalString(value: unknown, name: string, limit: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return required(value, name, limit).trim()
}

function normalizeQuote(value: unknown): SideQuestionQuote | undefined {
  if (value === undefined || value === null) return undefined
  ensure(typeof value === 'object' && !Array.isArray(value), '引用格式错误', 400, 'INVALID_ARGUMENT')
  const row = value as Record<string, unknown>
  const text = required(row.text, '引用内容', MAX_SIDE_QUOTE_CHARS).trim()
  let role: 'user' | 'assistant' | undefined
  if (row.role !== undefined && row.role !== null && row.role !== '') {
    ensure(row.role === 'user' || row.role === 'assistant', '引用角色无效', 400, 'INVALID_ARGUMENT')
    role = row.role
  }
  const entryId = optionalString(row.entryId, '消息编号', 160)
  return {
    text,
    ...(role ? { role } : {}),
    ...(entryId ? { entryId } : {}),
  }
}

function normalizeHistory(value: unknown): SideQuestionTurn[] | undefined {
  if (value === undefined || value === null) return undefined
  ensure(Array.isArray(value) && value.length <= MAX_SIDE_HISTORY_TURNS, '追问历史条数超出上限', 400, 'INVALID_ARGUMENT')
  const out: SideQuestionTurn[] = []
  let totalChars = 0
  for (const item of value) {
    ensure(item && typeof item === 'object' && !Array.isArray(item), '追问历史格式错误', 400, 'INVALID_ARGUMENT')
    const row = item as Record<string, unknown>
    ensure(row.role === 'user' || row.role === 'assistant', '追问历史角色无效', 400, 'INVALID_ARGUMENT')
    const text = required(row.text, '追问历史内容', MAX_SIDE_QUESTION_CHARS).trim()
    totalChars += text.length
    ensure(totalChars <= MAX_SIDE_HISTORY_CHARS, '追问历史总长度超出上限', 400, 'INVALID_ARGUMENT')
    out.push({ role: row.role, text })
  }
  return out.length ? out : undefined
}

/**
 * 100% read-only SQLite query extracting at most 12 recent turns within 16,000 UTF-16 chars.
 * Never writes to any table in host.db.
 */
export function buildReadOnlyExcerpt(
  store: Store,
  topicId: string,
  maxTurns = MAX_EXCERPT_TURNS,
  maxChars = MAX_EXCERPT_CHARS,
): { turns: SideQuestionTurn[]; truncated: boolean } {
  const rows = store
    .stmt(
      `SELECT event_type, text_body FROM events
       WHERE topic_id = ? AND event_type IN ('user', 'answer') AND text_body IS NOT NULL
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(topicId, maxTurns + 1) as Array<{ event_type: string; text_body: string }>

  let truncated = rows.length > maxTurns
  const chronological = rows
    .slice(0, maxTurns)
    .reverse()
    .map((row): SideQuestionTurn => ({
      role: row.event_type === 'answer' ? 'assistant' : 'user',
      text: String(row.text_body).trim(),
    }))
    .filter((turn) => turn.text.length > 0)

  const selected: SideQuestionTurn[] = []
  let used = 0
  for (let i = chronological.length - 1; i >= 0; i--) {
    const turn = chronological[i]!
    const remaining = maxChars - used
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (turn.text.length <= remaining) {
      selected.push(turn)
      used += turn.text.length
    } else {
      const fitted = truncateUtf16(turn.text, remaining)
      if (fitted.text.trim()) selected.push({ role: turn.role, text: fitted.text })
      truncated = true
      used = maxChars
      if (i > 0) break
    }
  }
  selected.reverse()
  return { turns: selected, truncated }
}

export const route: Route = async ({ method, url, body, hub, store, login, data, req, res }) => {
  if (method !== 'POST') return

  if (url.pathname === '/api/side-question/cancel') {
    const cancelId = required(body?.cancelId ?? body?.requestId, '取消编号', 160).trim()
    const active = activeRequests.get(cancelId)
    let targetNode: string | undefined
    if (active) {
      ensure(active.login === login, '无权取消其他会话的侧边追问', 403, 'FORBIDDEN')
      targetNode = active.node
    } else {
      const explicitNode = optionalString(body?.node, '机器', 128)
      const topicId = optionalString(body?.topicId, '话题', 128)
      const projectId = optionalString(body?.projectId, '项目', 128)
      const topic = topicId ? store.needTopic(topicId) : undefined
      const project = projectId ? store.needProject(projectId) : topic ? store.needProject(topic.project) : undefined
      if (topic && project) ensure(topic.project === project.id, '话题不属于当前项目', 403, 'TOPIC_PROJECT_MISMATCH')
      if (explicitNode) {
        ensure(project, '缺少项目或话题上下文', 400, 'INVALID_ARGUMENT')
        store.needMachine(explicitNode)
        hub.allowed(project, explicitNode, { requireChat: true })
        targetNode = explicitNode
      } else if (topic && project) {
        if (topic.node) hub.allowed(project, topic.node, { requireChat: true })
        targetNode = topic.node
      } else if (project) {
        if (project.node) hub.allowed(project, project.node, { requireChat: true })
        targetNode = project.node
      }
    }
    if (!targetNode || !hub.live.has(targetNode)) {
      return { ok: true, cancelled: false, cancelId }
    }
    const result = (await hub.query(targetNode, 'side_question', JSON.stringify({ cancelId }))) as
      | { cancelled?: boolean }
      | undefined
    return { ok: true, cancelled: Boolean(result?.cancelled), cancelId }
  }

  if (url.pathname !== '/api/side-question') return

  const projectId = required(body?.projectId, '项目', 128).trim()
  const question = required(body?.question, '追问内容', MAX_SIDE_QUESTION_CHARS).trim()
  const topicId = optionalString(body?.topicId, '话题', 128)
  const quote = normalizeQuote(body?.quote)
  const history = normalizeHistory(body?.history)
  const cancelId = optionalString(body?.cancelId ?? body?.requestId, '请求编号', 160) ?? uid()
  const bodyNode = optionalString(body?.node, '机器', 128)
  const bodyDriver = optionalString(body?.driver, '工具', 128)
  const bodyCwd = optionalString(body?.cwd, '工作目录', 4000)
  const bodyModel = optionalString(body?.model, '模型', 160)
  const bodyEffort = optionalString(body?.effort, '推理强度', 64)

  const project = store.needProject(projectId)
  const topic = topicId ? store.needTopic(topicId) : undefined
  if (topic) {
    ensure(topic.project === project.id, '话题不属于当前项目', 403, 'TOPIC_PROJECT_MISMATCH')
    ensure(!topic.archived, '已归档，无法追问', 409, 'TOPIC_ARCHIVED')
  }

  const node = bodyNode ?? topic?.node ?? project.node
  const driver = bodyDriver ?? topic?.driver ?? project.driver
  const cwd = bodyCwd ?? topic?.cwd ?? project.cwd
  ensure(node, '请先选择目标机器', 400, 'NODE_REQUIRED')
  ensure(driver, '请先选择目标工具', 400, 'DRIVER_REQUIRED')
  ensure(cwd, '请先选择工作目录', 400, 'CWD_REQUIRED')

  hub.allowed(project, node, { requireChat: true })
  const machine = store.needMachine(node)
  ensure(machine.folders.includes(cwd), '请选择已登记的目录', 403, 'CWD_NOT_REGISTERED')
  const driverObj = machine.drivers.find((d) => d.id === driver)
  ensure(driverObj, '机器没有该工具', 404, 'DRIVER_NOT_FOUND')
  ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')
  ensure(!activeRequests.has(cancelId), '重复的侧边追问请求编号', 409, 'DUPLICATE_REQUEST')

  const explicitAccount = optionalString(body?.managedAccountId ?? body?.accountId, '托管账号', 160)
  const managedAuth = resolveManagedAuth(store, data, {
    accountKey: explicitAccount ?? topic?.managedAccountId,
    adapter: driverObj.adapter ?? driverObj.id,
    nodeId: node,
    projectId: project.id,
    topicSettings: topic?.settings,
    projectSettings: project.settings,
  })

  const threadId =
    topic && topic.node === node && topic.driver === driver && topic.cwd === cwd && topic.thread
      ? topic.thread
      : undefined

  const explicitReadOnly = body?.mode === 'read_only' || body?.readOnly === true
  const inheritedSettings: Record<string, string> = {
    ...(project.settings ?? {}),
    ...(topic?.settings ?? {}),
  }
  const model = bodyModel ?? (inheritedSettings.model || undefined)
  const effort = bodyEffort ?? (inheritedSettings.effort || undefined)
  const settings: Record<string, string> = {
    ...inheritedSettings,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(explicitReadOnly ? { readOnly: 'true' } : {}),
  }
  const excerptData = topic ? buildReadOnlyExcerpt(store, topic.id) : { turns: [], truncated: false }

  const payload: SideQuestionNodePayload & { settings?: Record<string, string>; readOnly?: boolean } = {
    cancelId,
    driver,
    cwd,
    question,
    ...(threadId ? { threadId } : {}),
    ...(quote ? { quote } : {}),
    ...(history ? { history } : {}),
    ...(excerptData.turns.length ? { excerpt: excerptData.turns } : {}),
    ...(excerptData.truncated ? { excerptTruncated: true } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(explicitReadOnly ? { readOnly: true } : {}),
  }

  let finished = false
  let cancelSent = false
  const sendCancel = () => {
    if (finished || cancelSent) return
    cancelSent = true
    if (hub.live.has(node)) {
      void hub.query(node, 'side_question', JSON.stringify({ cancelId })).catch(() => {})
    }
  }
  const onResClose = () => {
    if (!res.writableEnded) sendCancel()
  }
  const onReqClose = () => {
    if (!req.complete) sendCancel()
  }

  activeRequests.set(cancelId, { node, login })
  res.on('close', onResClose)
  req.on('aborted', sendCancel)
  req.on('close', onReqClose)

  try {
    const raw = (await hub.query(
      node,
      'side_question',
      JSON.stringify(payload),
      managedAuth ? { managedAuth } : undefined,
    )) as
      | SideQuestionResult
      | SideQuestionNodeError
      | undefined
    if (!raw || typeof raw !== 'object') {
      throw new Fault('侧边追问未返回有效结果', 502, 'SIDE_QUESTION_FAILED')
    }
    if (raw.ok === false) {
      throw new Fault(
        raw.error || '侧边追问执行失败',
        typeof raw.status === 'number' ? raw.status : 502,
        typeof raw.code === 'string' ? raw.code : 'SIDE_QUESTION_FAILED',
      )
    }
    return raw
  } finally {
    finished = true
    res.off('close', onResClose)
    req.off('aborted', sendCancel)
    req.off('close', onReqClose)
    activeRequests.delete(cancelId)
  }
}
