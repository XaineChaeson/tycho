import type { Entry, FileRef, TurnUsage } from '../../../contracts/api.ts'
import type { translator } from '../../i18n.ts'

export type TrFn = ReturnType<typeof translator>
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

export type TurnTokenStats = {
  input: number; output: number; cached?: number; written?: number; cost?: number; durationMs?: number
}

export type ContextUsageSnapshot = {
  used?: number; size?: number; pct?: number; rawText?: string
  updatedAt: number; compactedAt?: number
  cost?: { amount?: number; currency?: string }
  lastTurn?: TurnTokenStats
  sessionTotals?: { turns: number; input: number; output: number; cached: number; cost?: number }
}

export type ContextSnapshot = ContextUsageSnapshot

export type StepKind =
  | 'read' | 'write' | 'shell' | 'search' | 'mcp'
  | 'agent' | 'plan' | 'think' | 'permission' | 'compact' | 'tool'

export type StepStatus = 'running' | 'completed' | 'failed'

export type NormalizedStep = {
  key: string; kind: StepKind; status: StepStatus; verb: string
  target?: string; sublabel?: string; rawText: string
  detail?: unknown; output?: unknown; startedAt: number; endedAt?: number
}

export type TurnCallout = { tone: 'warning' | 'danger'; title: string; detail?: string }

export type TurnBlock =
  | { kind: 'steps'; key: string; steps: NormalizedStep[] }
  | { kind: 'text'; key: string; text: string }

export type TurnItem = {
  kind: 'turn'; key: string; time: number; endTime: number; durationMs?: number
  busy: boolean; title: string; text: string
  steps: NormalizedStep[]; blocks: TurnBlock[]
  defaultOpen: boolean; callout?: TurnCallout; badge?: { tone: StatusTone; text: string }
}

export type TimelineItem =
  | { kind: 'user'; key: string; entry: Entry; receipt?: { state: string; text?: string }; files: FileRef[] }
  | TurnItem
  | { kind: 'request'; key: string; entry: Entry }
  | { kind: 'divider'; key: string; icon: 'compact'; text: string; detail?: string }
  | { kind: 'callout'; key: string; tone: 'warning' | 'danger'; title: string; detail?: string }
  | { kind: 'note'; key: string; text: string; tone: 'muted' | 'warning' | 'danger' }

type Rec = Record<string, unknown>
const asRec = (v: unknown): Rec | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined
const asNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
const asStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

const clampText = (s: string, max = 72): string => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 3600) {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60)
    return m ? `${h}h ${m}m` : `${h}h`
  }
  if (s >= 60) {
    const m = Math.floor(s / 60), rem = s % 60
    return rem ? `${m}m ${rem}s` : `${m}m`
  }
  return `${s}s`
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) {
    if (n >= 999_500) return '1M'
    if (n >= 100_000) return `${Math.round(n / 1000)}K`
    return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`
  }
  const binaryM = n / 1_048_576
  if (Math.abs(binaryM - Math.round(binaryM)) < 0.005) return `${Math.round(binaryM)}M`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

export function pathBasename(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replace(/^file:\/\//i, '')
    .replace(/^\/([A-Za-z]:[/\\])/, '$1')
    .replace(/^["']|["']$/g, '')
    .replace(/[/\\]+$/, '')
  if (!cleaned) return rawPath.trim()
  if (/^[A-Za-z]:$/.test(cleaned)) return `${cleaned}\\`
  return cleaned.split(/[/\\]/).filter(Boolean).at(-1) || cleaned
}

function normalizeFilePath(rawPath: string): { target: string; sublabel?: string } {
  const cleaned = rawPath
    .trim()
    .replace(/^file:\/\//i, '')
    .replace(/^\/([A-Za-z]:[/\\])/, '$1')
    .replace(/^["']|["']$/g, '')
  const parts = cleaned.split(/[/\\]/).filter(Boolean)
  const target = parts.at(-1) || cleaned
  if (parts.length <= 1) return { target }
  const tail = parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : parts.join('/')
  return { target, sublabel: tail !== target ? tail : undefined }
}

export function formatShortLocation(
  nodeName?: string,
  cwd?: string,
): { shortNode: string; shortCwd: string; display: string } {
  const shortNode = (nodeName || '').trim()
  const shortCwd = cwd ? pathBasename(cwd) : ''
  return { shortNode, shortCwd, display: [shortNode, shortCwd].filter(Boolean).join(' · ') }
}

export function splitLeadingBlockquote(
  text: string,
): { quoteText: string; bodyText: string } | null {
  if (!text || !text.startsWith('>')) return null
  const lines = text.split(/\r?\n/)
  let idx = 0
  const quoteLines: string[] = []
  while (idx < lines.length) {
    const m = /^>(?:\s?(.*))?$/.exec(lines[idx]!)
    if (!m) break
    quoteLines.push(m[1] ?? '')
    idx++
  }
  const quoteText = quoteLines.join('\n').trim()
  if (!quoteText) return null
  while (idx < lines.length && lines[idx]!.trim() === '') idx++
  return { quoteText, bodyText: lines.slice(idx).join('\n').trim() }
}

const READ_TOOLS = new Set([
  'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'open_file', 'read_resource', 'read_wiki', 'get_file',
])
const WRITE_TOOLS = new Set([
  'edit', 'write', 'write_file', 'edit_file', 'replace_file_content',
  'multi_replace_file_content', 'write_to_file', 'apply_patch', 'notebookedit',
  'write_wiki', 'create_file',
])
const SHELL_TOOLS = new Set([
  'bash', 'run_command', 'shell', 'exec', 'terminal', 'execute_command',
  'powershell', 'pwsh', 'command_status', 'send_command_input',
])
const SEARCH_TOOLS = new Set([
  'grep', 'glob', 'grep_search', 'find_by_name', 'search_web', 'websearch',
  'webfetch', 'web_fetch', 'ripgrep', 'list_dir', 'search_wiki',
])
const AGENT_TOOLS = new Set([
  'agent', 'task', 'invoke_subagent', 'subagent', 'collabagenttoolcall',
])

const SHELL_CMD_RE =
  /^(?:Get-ChildItem|Get-Content|Select-String|Set-Location|New-Item|Remove-Item|pwsh|powershell|cmd|bash|sh|zsh|git|npm|npx|pnpm|yarn|node|python|python3|pip|uv|cargo|rustc|go|rg|grep|find|ls|cat|dir|cd|mkdir|rm|cp|mv|curl|wget|docker|kubectl|ssh|tar|sed|awk)\b/i
const SNAKE_TOOL_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/

function parseStepStatus(raw?: string, fallback: StepStatus = 'running'): StepStatus {
  const s = (raw || '').trim().toLowerCase()
  if (!s) return fallback
  if (['failed', 'error', 'denied', 'cancelled', 'canceled', 'rejected'].includes(s)) return 'failed'
  if (['completed', 'done', 'ok', 'succeeded', 'success', 'finished'].includes(s)) return 'completed'
  if (['running', 'in_progress', 'inprogress', 'pending', 'started', 'working'].includes(s)) return 'running'
  return fallback
}

const pickInputRec = (d?: Rec) =>
  d ? (asRec(d.rawInput) ?? asRec(d.input) ?? asRec(d.arguments) ?? d) : undefined
const pickPath = (inp?: Rec) =>
  inp
    ? (asStr(inp.file_path) ?? asStr(inp.path) ?? asStr(inp.Path) ?? asStr(inp.AbsolutePath) ??
       asStr(inp.TargetFile) ?? asStr(inp.filePath) ?? asStr(inp.uri))
    : undefined
const pickCmd = (inp?: Rec) =>
  inp ? (asStr(inp.command) ?? asStr(inp.CommandLine) ?? asStr(inp.cmd)) : undefined
const pickQuery = (inp?: Rec) =>
  inp
    ? (asStr(inp.query) ?? asStr(inp.Query) ?? asStr(inp.pattern) ?? asStr(inp.Pattern) ??
       asStr(inp.url) ?? asStr(inp.SearchPath))
    : undefined

export type HumanizeStepInput = {
  key: string; text?: string; state?: string; detail?: unknown; time?: number; defaultStatus?: StepStatus
}

export function humanizeStep(input: HumanizeStepInput, tr: TrFn): NormalizedStep {
  const detailRec = asRec(input.detail)
  const rawChunk = input.text ?? ''
  const rawText = rawChunk.trim()
  const rawKind = (asStr(detailRec?.kind) || asStr(detailRec?.type) || '').toLowerCase()
  const rawName = (asStr(detailRec?.name) || asStr(detailRec?.tool) || '').trim()
  const toolLower = rawName.toLowerCase()
  const sessionUpdate = (asStr(detailRec?.sessionUpdate) || '').toLowerCase()
  const inputRec = pickInputRec(detailRec)
  const status = parseStepStatus(asStr(detailRec?.status) ?? input.state, input.defaultStatus ?? 'running')
  const base = { key: input.key, status, rawText, detail: input.detail, startedAt: input.time ?? 0 }

  if (sessionUpdate === 'plan' || rawKind === 'plan') {
    const entries = Array.isArray(detailRec?.entries) ? detailRec.entries : undefined
    return {
      ...base,
      kind: 'plan',
      verb: tr('规划步骤'),
      target: entries ? tr('{0} 项计划', entries.length) : clampText(rawText, 72) || undefined,
    }
  }

  if (sessionUpdate === 'agent_thought_chunk' || rawKind === 'think' || input.state === 'commentary') {
    return {
      ...base,
      rawText: rawChunk,
      kind: 'think',
      verb: tr('思考过程'),
      target: clampText(rawText.split(/\r?\n/)[0] || '', 72) || undefined,
    }
  }

  if (rawKind === 'contextcompaction' || input.state === 'compacting' || rawText === '压缩上下文') {
    return { ...base, kind: 'compact', verb: tr('已压缩上下文') }
  }

  const fileMatch = /^(?:File|Read|View)\s+(.+)$/i.exec(rawText)
  if (rawKind === 'read' || READ_TOOLS.has(toolLower) || fileMatch) {
    const pathStr = fileMatch?.[1] ?? pickPath(inputRec) ?? rawText
    const norm = pathStr ? normalizeFilePath(pathStr) : { target: '' }
    return { ...base, kind: 'read', verb: tr('读取'), target: norm.target || undefined, sublabel: norm.sublabel }
  }

  if (rawKind === 'edit' || rawKind === 'write' || rawKind === 'filechange' || WRITE_TOOLS.has(toolLower)) {
    const pathStr = pickPath(inputRec)
    if (pathStr) {
      const norm = normalizeFilePath(pathStr)
      return { ...base, kind: 'write', verb: tr('编辑文件'), target: norm.target, sublabel: norm.sublabel }
    }
    const multi = rawText ? rawText.split('、').map((x) => x.trim()).filter(Boolean) : []
    if (multi.length > 1) {
      return {
        ...base,
        kind: 'write',
        verb: tr('编辑文件'),
        target: tr('{0} 个文件', multi.length),
        sublabel: multi.map(pathBasename).join(', '),
      }
    }
    const single = multi[0] ? normalizeFilePath(multi[0]) : undefined
    return {
      ...base,
      kind: 'write',
      verb: tr('编辑文件'),
      target: single?.target || clampText(rawText, 72) || undefined,
      sublabel: single?.sublabel,
    }
  }

  // Explicit Search tools checked BEFORE heuristic shell command regex (so `Grep` tool -> search)
  if (rawKind === 'search' || rawKind === 'websearch' || SEARCH_TOOLS.has(toolLower)) {
    const q = pickQuery(inputRec) ?? rawText
    return {
      ...base,
      kind: 'search',
      verb: tr('搜索'),
      target: q && q.toLowerCase() !== toolLower ? clampText(q, 72) : undefined,
    }
  }

  if (rawKind === 'collabagenttoolcall' || AGENT_TOOLS.has(toolLower) || rawText.startsWith('子代理 ·')) {
    const clean = rawText.replace(/^子代理\s*·\s*/, '').trim()
    return {
      ...base,
      kind: 'agent',
      verb: tr('子代理'),
      target: clampText(clean || asStr(inputRec?.description) || rawName, 72) || undefined,
    }
  }

  const looksLikeShell =
    SHELL_CMD_RE.test(rawText) ||
    rawText.includes('$env:') ||
    /\|\s*(?:Select-Object|Format-Table|Where-Object|ForEach-Object)\b/i.test(rawText)
  if (rawKind === 'execute' || rawKind === 'commandexecution' || SHELL_TOOLS.has(toolLower) || looksLikeShell) {
    const cmd = pickCmd(inputRec) ?? (rawText === '命令' ? '' : rawText)
    return { ...base, kind: 'shell', verb: tr('执行命令'), target: cmd ? clampText(cmd, 72) : undefined }
  }

  const mcpPrefixed = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/i.exec(rawName || rawText)
  if (mcpPrefixed) {
    return { ...base, kind: 'mcp', verb: tr('调用 MCP'), target: `${mcpPrefixed[1]} · ${mcpPrefixed[2]}` }
  }
  const serverToolDot = /^([A-Za-z0-9_-]+)\s*·\s*([A-Za-z0-9_.-]+)$/.exec(rawText)
  const detailServer = asStr(detailRec?.server)
  if (rawKind === 'mcptoolcall' || Boolean(detailServer) || Boolean(serverToolDot) || SNAKE_TOOL_RE.test(rawName || rawText)) {
    const label = detailServer && rawName
      ? `${detailServer} · ${rawName}`
      : serverToolDot ? `${serverToolDot[1]} · ${serverToolDot[2]}` : rawName || rawText
    return { ...base, kind: 'mcp', verb: tr('调用 MCP'), target: clampText(label, 72) || undefined }
  }

  if (input.detail === undefined && !input.state && rawText) {
    return {
      ...base,
      rawText: rawChunk,
      kind: 'think',
      verb: tr('思考过程'),
      target: clampText(rawText.split(/\r?\n/)[0] || '', 72) || undefined,
    }
  }

  return { ...base, kind: 'tool', verb: tr('调用工具'), target: clampText(rawText || rawName || tr('原生工具活动'), 72) }
}

function isErrorPayload(detail: unknown): boolean {
  const rec = asRec(detail)
  return Boolean(rec && (rec.is_error === true || rec.isError === true || rec.status === 'failed' || rec.status === 'error'))
}

function parseUsageStatus(e: Entry) {
  const d = asRec(e.detail)
  let used = asNum(d?.used)
  let size = asNum(d?.size)
  if ((used === undefined || size === undefined) && e.text) {
    const m = /\((\d+)\s*\/\s*(\d+)\)/.exec(e.text)
    if (m) { used = Number(m[1]); size = Number(m[2]) }
  }
  let pct: number | undefined
  if (used !== undefined && size !== undefined && size > 0) pct = Math.min(100, Math.max(0, (used / size) * 100))
  else if (e.text) {
    const pm = /(\d+(?:\.\d+)?)%/.exec(e.text)
    if (pm) pct = Math.min(100, Math.max(0, Number(pm[1])))
  }
  const costRec = asRec(d?.cost), costAmount = asNum(costRec?.amount)
  const cost = costAmount !== undefined ? { amount: costAmount, currency: asStr(costRec?.currency) } : undefined
  if (used === undefined && size === undefined && pct === undefined && !cost) return null
  return { used, size, pct, cost }
}

function formatCompactionDetail(detail: unknown): string | undefined {
  const rec = asRec(detail)
  if (!rec) return undefined
  const pre = asNum(rec.pre_tokens) ?? asNum(rec.preTokens)
  const post = asNum(rec.post_tokens) ?? asNum(rec.postTokens)
  if (pre !== undefined && post !== undefined) return `${formatCompactTokens(pre)} → ${formatCompactTokens(post)}`
  return pre !== undefined ? formatCompactTokens(pre) : undefined
}

export function extractContextUsage(entries: ReadonlyArray<Entry>): ContextUsageSnapshot | null {
  let used: number | undefined, size: number | undefined, pct: number | undefined
  let rawText: string | undefined, updatedAt = 0, compactedAt: number | undefined
  let cost: { amount?: number; currency?: string } | undefined
  let lastTurn: TurnTokenStats | undefined
  let turns = 0, totalIn = 0, totalOut = 0, totalCached = 0, totalCost = 0, hasCost = false

  for (const e of entries) {
    if (e.type === 'status' && e.state === 'usage') {
      const parsed = parseUsageStatus(e)
      if (parsed) {
        if (parsed.used !== undefined) used = parsed.used
        if (parsed.size !== undefined) size = parsed.size
        if (parsed.pct !== undefined) pct = parsed.pct
        if (parsed.cost) cost = parsed.cost
        rawText = e.text
        updatedAt = Math.max(updatedAt, e.time)
        if (compactedAt && e.time >= compactedAt) compactedAt = undefined
      }
      continue
    }
    if (e.type === 'status' && e.state === 'compacted') {
      compactedAt = e.time
      const d = asRec(e.detail)
      const post = asNum(d?.post_tokens) ?? asNum(d?.postTokens)
      if (post !== undefined) {
        used = post
        if (size && size > 0) pct = Math.min(100, Math.max(0, (used / size) * 100))
        updatedAt = Math.max(updatedAt, e.time)
      }
      continue
    }
    if (e.type === 'end') {
      const d = asRec(e.detail), u = asRec(d?.usage) as Partial<TurnUsage> | undefined
      if (!u) continue
      const input = asNum(u.input), output = asNum(u.output)
      const cached = asNum(u.cached), written = asNum(u.written), turnCost = asNum(u.cost)
      const durationMs = asNum(u.durationMs) ?? asNum(d?.durationMs)
      if (input !== undefined || output !== undefined || turnCost !== undefined) {
        lastTurn = {
          input: input ?? 0,
          output: output ?? 0,
          ...(cached !== undefined ? { cached } : {}),
          ...(written !== undefined ? { written } : {}),
          ...(turnCost !== undefined ? { cost: turnCost } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        }
        turns++; totalIn += input ?? 0; totalOut += output ?? 0; totalCached += cached ?? 0
        if (turnCost !== undefined) { totalCost += turnCost; hasCost = true }
        updatedAt = Math.max(updatedAt, e.time)
      }
    }
  }

  if (used === undefined && size === undefined && pct === undefined && !lastTurn) return null
  return {
    ...(used !== undefined ? { used } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(pct !== undefined ? { pct } : {}),
    ...(rawText ? { rawText } : {}),
    updatedAt,
    ...(compactedAt !== undefined ? { compactedAt } : {}),
    ...(cost ? { cost } : {}),
    ...(lastTurn ? { lastTurn } : {}),
    ...(turns > 0
      ? { sessionTotals: { turns, input: totalIn, output: totalOut, cached: totalCached, ...(hasCost ? { cost: totalCost } : {}) } }
      : {}),
  }
}

type EntryDetail = {
  files?: FileRef[]; legacy?: boolean; completed?: boolean; unconfirmed?: boolean
  durationMs?: number; toolCallId?: string; tool_call_id?: string; tool_use_id?: string; id?: string
}
type TrackedReq = {
  reqId: string; item: Extract<TimelineItem, { kind: 'request' }>
  turnKey?: string; label: string; detail?: unknown; time: number
}

function coalesceThoughtText(prev: string, next: string, isCommentary: boolean): string {
  if (!prev) return next
  if (!next) return prev
  if (isCommentary) return `${prev.trimEnd()}\n\n${next.trimStart()}`
  const looksFragment =
    !prev.endsWith('\n') &&
    (/\s$/.test(prev) || /^[\s,.;:!?，。；：！？)]/.test(next) || !/[.!?。！？]$/.test(prev.trim()))
  return looksFragment ? `${prev}${next}` : `${prev}\n${next}`
}

export function reduceTimeline(
  entries: Entry[],
  openRequestIds: Set<string> | null,
  tr: TrFn,
): { items: TimelineItem[]; activeBusy: boolean; contextUsage: ContextUsageSnapshot | null } {
  type StepsBlock = Extract<TurnBlock, { kind: 'steps' }>
  type TextBlock = Extract<TurnBlock, { kind: 'text' }>
  type TurnRec = {
    item: TurnItem; segments: string[]; draft: string; stepById: Map<string, number>
    blockSeq: number; blockRefById: Map<string, { block: StepsBlock; idx: number }>
    curText?: { block: TextBlock; segments: string[]; draft: string }
  }
  const items: TimelineItem[] = []
  const userById = new Map<string, Extract<TimelineItem, { kind: 'user' }>>()
  const turnByKey = new Map<string, TurnRec>()
  const reqById = new Map<string, TrackedReq>()
  const transientNoteKeys = new Set<string>()
  let curKey = '', lastTurnKey = ''

  const pushStepBlock = (rec: TurnRec, step: NormalizedStep): { block: StepsBlock; idx: number } => {
    const last = rec.item.blocks.at(-1)
    if (last?.kind === 'steps') {
      last.steps.push(step)
      return { block: last, idx: last.steps.length - 1 }
    }
    const block: StepsBlock = { kind: 'steps', key: `${rec.item.key}-sb-${++rec.blockSeq}`, steps: [step] }
    rec.item.blocks.push(block)
    rec.curText = undefined
    return { block, idx: 0 }
  }

  const ensureTextBlock = (rec: TurnRec) => {
    const last = rec.item.blocks.at(-1)
    if (last?.kind === 'text' && rec.curText?.block === last) return rec.curText
    const block: TextBlock = { kind: 'text', key: `${rec.item.key}-tb-${++rec.blockSeq}`, text: '' }
    rec.item.blocks.push(block)
    rec.curText = { block, segments: [], draft: '' }
    return rec.curText
  }

  const markUnconfirmed = (item: TurnItem, detail?: string) => {
    item.busy = false
    item.title = tr('尚未确认送达')
    item.badge = { tone: 'warning', text: tr('尚未确认送达') }
    item.callout = { tone: 'warning', title: tr('尚未确认送达'), detail: detail || tr('尚未确认送达，可继续发送') }
  }

  const clearTransientNotes = () => {
    if (!transientNoteKeys.size) return
    for (let i = items.length - 1; i >= 0; i--) {
      if (transientNoteKeys.has(items[i]!.key)) items.splice(i, 1)
    }
    transientNoteKeys.clear()
  }

  const ensureTurn = (e: Entry) => {
    const key = e.turn || curKey || e.id || String(e.seq)
    let rec = turnByKey.get(key)
    if (!rec) {
      const item: TurnItem = {
        kind: 'turn', key: `t-${key}`, time: e.time, endTime: e.time,
        busy: false, title: tr('正在处理…'), text: '', steps: [], blocks: [], defaultOpen: true,
      }
      rec = { item, segments: [], draft: '', stepById: new Map(), blockSeq: 0, blockRefById: new Map() }
      turnByKey.set(key, rec); curKey = key; lastTurnKey = key; items.push(item)
    }
    return rec
  }

  const foldResolvedRequest = (req: TrackedReq, resolvedAt?: number) => {
    const idx = items.indexOf(req.item)
    if (idx >= 0) items.splice(idx, 1)
    const owner = (req.turnKey || curKey || lastTurnKey) ? turnByKey.get(req.turnKey || curKey || lastTurnKey) : undefined
    if (!owner) return
    const stepKey = `perm-${req.reqId}`
    const step: NormalizedStep = {
      key: stepKey, kind: 'permission', status: 'completed', verb: tr('权限确认'),
      target: clampText(req.label, 72) || undefined, rawText: req.label,
      detail: req.detail, startedAt: req.time, endedAt: resolvedAt ?? req.time,
    }
    const existingIdx = owner.stepById.get(stepKey)
    if (existingIdx != null) {
      owner.item.steps[existingIdx] = step
      const bRef = owner.blockRefById.get(stepKey)
      if (bRef) bRef.block.steps[bRef.idx] = step
    } else {
      owner.stepById.set(stepKey, owner.item.steps.length)
      owner.item.steps.push(step)
      owner.blockRefById.set(stepKey, pushStepBlock(owner, step))
    }
  }

  const setReceipt = (e: Entry) => {
    const u = e.id ? userById.get(e.id) : undefined
    if (!u) return
    const d = e.detail as EntryDetail | undefined
    const raw = d?.unconfirmed ? 'unconfirmed' : (e.type === 'status' || e.type === 'user' ? e.state : e.type)
    u.receipt = {
      state: raw === 'processing' || raw === 'unverified' ? 'unconfirmed' : raw || '',
      text: e.type !== 'user' ? e.text : undefined,
    }
  }

  for (const e of entries) {
    const d = e.detail as EntryDetail | undefined
    if (e.type === 'controls' || e.type === 'thread' || e.type === 'commands') continue

    if (e.type === 'user') {
      const u: Extract<TimelineItem, { kind: 'user' }> = { kind: 'user', key: `u-${e.seq}`, entry: e, files: d?.files || [] }
      if (e.id) userById.set(e.id, u)
      if (d?.unconfirmed || ['pending', 'queued', 'unconfirmed', 'failed', 'error', 'processing', 'unverified'].includes(e.state ?? '')) {
        setReceipt(e)
      }
      items.push(u)
      continue
    }

    if (['ack', 'status', 'start', 'end', 'error'].includes(e.type)) setReceipt(e)

    if (e.type === 'ack' || e.type === 'status') {
      if (e.type === 'status' && (e.state === 'usage' || e.state === 'session_info')) continue
      if (e.type === 'status' && e.state === 'compacted') {
        items.push({ kind: 'divider', key: `div-${e.seq}`, icon: 'compact', text: e.text || tr('已压缩上下文'), detail: formatCompactionDetail(e.detail) })
        continue
      }
      if (e.type === 'status' && (e.state === 'unconfirmed' || d?.unconfirmed)) {
        const r = turnByKey.get(e.turn || e.id || '')
        if (r) {
          markUnconfirmed(r.item, e.text)
          if (curKey === (e.turn || e.id)) curKey = ''
        } else if (!e.id || !userById.has(e.id)) {
          items.push({ kind: 'callout', key: `c-${e.seq}`, tone: 'warning', title: tr('尚未确认送达'), detail: e.text || tr('尚未确认送达，可继续发送') })
        }
        continue
      }
      if (e.type === 'status' && (e.state === 'failed' || e.state === 'approval_blocked')) {
        const tone = e.state === 'failed' ? 'danger' : 'warning'
        const owner = turnByKey.get(e.turn || curKey || '')
        if (owner) {
          owner.item.callout = { tone, title: e.text || tr('执行失败') }
          if (tone === 'danger') owner.item.badge = { tone: 'danger', text: tr('执行失败') }
        } else if (e.text && (e.state !== 'failed' || !e.id || !userById.has(e.id))) {
          items.push({ kind: 'callout', key: `c-${e.seq}`, tone, title: e.text })
        }
        continue
      }
      if (e.type === 'status' && (e.state === 'queue' || e.state === 'waiting')) {
        if (e.text?.trim()) {
          const noteKey = `n-${e.seq}`
          transientNoteKeys.add(noteKey)
          items.push({ kind: 'note', key: noteKey, text: e.text, tone: 'muted' })
        }
        continue
      }
      if (e.type === 'ack') continue
      if (e.text?.trim()) items.push({ kind: 'note', key: `n-${e.seq}`, text: e.text, tone: 'muted' })
      continue
    }

    if (e.type === 'resolved' && e.request) {
      const r = reqById.get(e.request)
      if (r) { reqById.delete(e.request); foldResolvedRequest(r, e.time) }
      continue
    }

    if (e.type === 'request' && e.request) {
      const item: Extract<TimelineItem, { kind: 'request' }> = { kind: 'request', key: `rq-${e.seq}`, entry: e }
      reqById.set(e.request, {
        reqId: e.request, item, turnKey: e.turn || curKey || undefined,
        label: e.text || tr('原生会话请求'), detail: e.detail, time: e.time,
      })
      items.push(item)
      continue
    }

    if (e.type === 'error') {
      const r = turnByKey.get(e.turn || curKey || '')
      if (r) {
        r.item.busy = false; r.item.defaultOpen = true; r.item.title = tr('执行未完成')
        r.item.badge = { tone: 'danger', text: tr('执行失败') }
        r.item.callout = { tone: 'danger', title: tr('执行失败'), detail: e.text || tr('原生会话返回错误') }
        for (const s of r.item.steps) if (s.status === 'running') s.status = 'failed'
        if (curKey === (e.turn || curKey)) curKey = ''
      } else {
        items.push({ kind: 'callout', key: `err-${e.seq}`, tone: 'danger', title: tr('执行失败'), detail: e.text || tr('原生会话返回错误') })
      }
      continue
    }

    const rec = ensureTurn(e)
    if (e.type === 'start') {
      clearTransientNotes(); rec.item.busy = true
      if (e.text) rec.item.title = e.text
    } else if (e.type === 'progress') {
      const cid =
        (typeof d?.toolCallId === 'string' && d.toolCallId) ||
        (typeof d?.tool_call_id === 'string' && d.tool_call_id) ||
        (typeof d?.id === 'string' && asRec(e.detail)?.type === 'tool_use' ? d.id : '') || ''

      if (!e.text?.trim() && e.detail != null) {
        const resultId =
          (typeof d?.tool_use_id === 'string' && d.tool_use_id) ||
          (typeof d?.toolCallId === 'string' && d.toolCallId) ||
          (typeof d?.tool_call_id === 'string' && d.tool_call_id) || ''
        const matchedIdx = resultId ? rec.stepById.get(resultId) : undefined
        let targetStep = matchedIdx != null ? rec.item.steps[matchedIdx] : undefined
        if (!targetStep) {
          for (let i = rec.item.steps.length - 1; i >= 0; i--) {
            if (rec.item.steps[i]!.kind !== 'think') { targetStep = rec.item.steps[i]; break }
          }
        }
        if (targetStep) {
          targetStep.output = e.detail
          targetStep.status = isErrorPayload(e.detail) ? 'failed' : 'completed'
          targetStep.endedAt = e.time
          continue
        }
      }

      const step = humanizeStep(
        { key: `s-${e.seq}`, text: e.text, state: e.state, detail: e.detail, time: e.time, defaultStatus: rec.item.busy ? 'running' : 'completed' },
        tr,
      )
      const idx = cid ? rec.stepById.get(cid) : undefined
      const lastBlk = rec.item.blocks.at(-1)
      const tailBlockStep = lastBlk?.kind === 'steps' ? lastBlk.steps.at(-1) : undefined

      if (idx != null) {
        const prev = rec.item.steps[idx]!
        const updated: NormalizedStep = {
          ...step, key: prev.key, startedAt: prev.startedAt,
          output: prev.output ?? step.output, endedAt: step.status !== 'running' ? e.time : prev.endedAt,
        }
        rec.item.steps[idx] = updated
        const bRef = cid ? rec.blockRefById.get(cid) : undefined
        if (bRef) bRef.block.steps[bRef.idx] = updated
      } else if (!cid && step.kind === 'think' && tailBlockStep?.kind === 'think') {
        const merged = coalesceThoughtText(tailBlockStep.rawText, step.rawText, e.state === 'commentary')
        tailBlockStep.rawText = merged
        tailBlockStep.target = clampText(merged.split(/\r?\n/)[0] || '', 72) || tailBlockStep.target
        tailBlockStep.endedAt = e.time
      } else if (cid || !tailBlockStep || tailBlockStep.rawText !== step.rawText || tailBlockStep.kind !== step.kind || e.detail != null || tailBlockStep.detail != null) {
        if (cid) rec.stepById.set(cid, rec.item.steps.length)
        rec.item.steps.push(step)
        const ref = pushStepBlock(rec, step)
        if (cid) rec.blockRefById.set(cid, ref)
      }

      if (d?.unconfirmed || e.state === 'unconfirmed') {
        markUnconfirmed(rec.item)
      } else if (d?.legacy && d.completed && !rec.item.busy) {
        rec.item.title = tr('已完成')
        for (const s of rec.item.steps) if (s.status === 'running') s.status = 'completed'
      }
    } else if (e.type === 'delta' || e.type === 'answer') {
      clearTransientNotes()
      if (e.type === 'delta') {
        const chunk = e.text || ''
        rec.draft += chunk
        rec.item.text = [...rec.segments, rec.draft].filter(Boolean).join('\n\n')
        if (chunk) {
          const tb = ensureTextBlock(rec)
          tb.draft += chunk
          tb.block.text = [...tb.segments, tb.draft].filter(Boolean).join('\n\n')
        }
      } else {
        const inc = e.text || '', prev = rec.segments.join('\n\n')
        if (inc) {
          if (prev && (inc === prev || inc.startsWith(`${prev}\n`))) {
            rec.segments = [inc]
            const suffix = inc.slice(prev.length).trim()
            const textBlocks = rec.item.blocks.filter((b): b is TextBlock => b.kind === 'text')
            if (rec.item.blocks.at(-1)?.kind === 'text' && textBlocks.length === 1 && rec.curText) {
              rec.curText.segments = [inc]; rec.curText.draft = ''; rec.curText.block.text = inc
            } else if (suffix) {
              const tb = ensureTextBlock(rec)
              tb.segments.push(suffix); tb.draft = ''; tb.block.text = tb.segments.join('\n\n')
            }
          } else {
            rec.segments.push(inc)
            const tb = ensureTextBlock(rec)
            tb.segments.push(inc); tb.draft = ''; tb.block.text = tb.segments.join('\n\n')
          }
        }
        rec.draft = ''
        rec.item.text = rec.segments.join('\n\n')
      }
      rec.item.endTime = e.time
      if (e.type === 'answer' && (d?.completed || (d?.legacy && !rec.item.busy))) {
        rec.item.busy = false; rec.item.title = tr('已完成'); rec.item.defaultOpen = !rec.item.text.trim()
        for (const s of rec.item.steps) if (s.status === 'running') s.status = 'completed'
      }
    } else if (e.type === 'end') {
      clearTransientNotes(); rec.item.busy = false; rec.item.endTime = e.time
      if (e.text && !rec.item.text) {
        rec.segments = [e.text]; rec.draft = ''; rec.item.text = e.text
        const tb = ensureTextBlock(rec)
        tb.segments = [e.text]; tb.draft = ''; tb.block.text = e.text
      }
      const unconf = Boolean(d?.unconfirmed || e.state === 'unconfirmed')
      const failed = e.state === 'failed'
      const interrupted = e.state === 'cancelled' || e.state === 'interrupted'

      for (const s of rec.item.steps) {
        if (s.status === 'running') { s.status = failed ? 'failed' : 'completed'; s.endedAt = e.time }
      }
      const ms = d?.durationMs != null && Number.isFinite(d.durationMs)
        ? Math.max(0, d.durationMs) : Math.max(0, e.time - rec.item.time)
      rec.item.durationMs = ms

      if (unconf) {
        markUnconfirmed(rec.item, e.text)
        rec.item.defaultOpen = true
      } else {
        rec.item.defaultOpen = !(rec.item.text.trim() && e.state === 'completed')
        rec.item.title = failed || interrupted ? tr('执行未完成') : tr('用时 ') + formatElapsed(ms)
        if (failed) {
          rec.item.badge = { tone: 'danger', text: tr('执行失败') }
          rec.item.callout = { tone: 'danger', title: tr('执行失败'), detail: e.text || rec.item.callout?.detail }
        } else if (interrupted) {
          rec.item.badge = { tone: 'warning', text: tr('已中断') }
          rec.item.callout = { tone: 'warning', title: tr('本回合已中断'), detail: tr('可继续发送指令接续') }
        }
      }

      for (const [id, r] of [...reqById.entries()]) {
        if (!r.turnKey || r.turnKey === (e.turn || curKey)) { reqById.delete(id); foldResolvedRequest(r, e.time) }
      }
      if (curKey === (e.turn || curKey)) curKey = ''
    }
  }

  if (openRequestIds) {
    for (const [id, r] of [...reqById.entries()]) {
      if (!openRequestIds.has(id)) { reqById.delete(id); foldResolvedRequest(r) }
    }
  }

  return {
    items,
    activeBusy: [...turnByKey.values()].some((r) => r.item.busy),
    contextUsage: extractContextUsage(entries),
  }
}
