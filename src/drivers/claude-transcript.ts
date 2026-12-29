import { lstat, open as openFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type {
  Control,
  DiscoverResult,
  InstalledDriver,
  NativeCommand,
  Option,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  Usage,
} from '../contracts/native.ts'
import { profileFromEmail } from '../modules/identity/discover.ts'
import { menuOrder, type Row } from './stdio.ts'

const MAX_JSONL_BYTES = 32 * 1024 * 1024
const SUMMARY_BYTES = 256 * 1024
const THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const INTERNAL_TAG_RE = /^\s*<(?:local-command-|command-|system-reminder|task-notification)/
const PLAN_NAMES: Record<string, string> = {
  pro: 'Pro',
  max: 'Max',
  team: 'Team',
  enterprise: 'Enterprise',
  free: 'Free',
}

export const nonNeg = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

export const choices = (helpText: string, flag: string): Option[] => {
  const block = helpText
    .split(/\n(?=\s*-(?:\w, )?-[\w-]+)/)
    .find((row) => row.includes('--' + flag + ' ') || row.includes('--' + flag + '='))
  const pick = block
    ?.split('(')
    .find((part) => (part.includes(',') || part.includes('|')) && part.includes(')'))
    ?.split(')')[0]
  return (pick ?? '')
    .replace(/^choices:/, '')
    .split(/[,|]/)
    .map((s) => s.trim().replaceAll('"', ''))
    .filter((s) => /^[a-zA-Z][\w-]*$/.test(s))
    .map((id) => ({ id, label: id }))
}

export function mapClaudeModelOptions(models: Row[]): Option[] {
  return models
    .filter((v): v is Row => Boolean(v && typeof v === 'object' && typeof v.value === 'string' && v.value))
    .map((v) => {
      const efforts: Option[] | undefined =
        v.supportsEffort === false
          ? []
          : Array.isArray(v.supportedEffortLevels)
            ? menuOrder(
                v.supportedEffortLevels
                  .filter((e: unknown): e is string => typeof e === 'string' && e.length > 0)
                  .map((id) => ({ id, label: id })),
              )
            : undefined
      const rawDefault = v.defaultEffortLevel ?? v.defaultEffort
      const defaultEffort = typeof rawDefault === 'string' && rawDefault ? rawDefault : undefined
      const meta =
        efforts !== undefined || defaultEffort
          ? { ...(efforts !== undefined ? { efforts } : {}), ...(defaultEffort ? { defaultEffort } : {}) }
          : undefined
      return {
        id: v.value,
        label: typeof v.displayName === 'string' && v.displayName ? v.displayName : v.value,
        ...(typeof v.description === 'string' && v.description ? { description: v.description } : {}),
        ...(meta ? { meta } : {}),
      }
    })
}

export function mapClaudeCommands(
  initCommands?: Row[],
  systemSlash?: unknown,
  systemSkills?: unknown,
): NativeCommand[] {
  const skillInfo = new Map<string, { name: string; description?: string }>()
  if (Array.isArray(systemSkills)) {
    for (const raw of systemSkills) {
      if (typeof raw === 'string') {
        const name = raw.replace(/^\//, '').trim()
        if (name) skillInfo.set(name.toLowerCase(), { name })
      } else if (raw && typeof raw === 'object' && typeof (raw as Row).name === 'string') {
        const name = String((raw as Row).name).replace(/^\//, '').trim()
        const desc =
          typeof (raw as Row).description === 'string' && (raw as Row).description.trim()
            ? (raw as Row).description.trim()
            : undefined
        if (name) skillInfo.set(name.toLowerCase(), { name, description: desc })
      }
    }
  }

  const byName = new Map<string, NativeCommand>()
  for (const raw of Array.isArray(initCommands) ? initCommands : []) {
    if (!raw || typeof raw !== 'object') continue
    const name = typeof raw.name === 'string' ? raw.name.replace(/^\//, '').trim() : ''
    if (!name) continue
    const lower = name.toLowerCase()
    const isSkill = raw.kind === 'skill' || raw.source === 'skill' || (skillInfo.has(lower) && raw.builtin !== true)
    const kind: 'command' | 'skill' = isSkill ? 'skill' : 'command'
    const description =
      (typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined) ??
      skillInfo.get(lower)?.description
    const rawHint = raw.argumentHint ?? raw.argument_hint
    const argumentHint = typeof rawHint === 'string' && rawHint.trim() ? rawHint.trim() : undefined
    const scope =
      raw.builtin === true
        ? 'builtin'
        : typeof raw.scope === 'string' && raw.scope.trim()
          ? raw.scope.trim()
          : undefined
    const aliases = Array.isArray(raw.aliases)
      ? raw.aliases.filter((a: unknown): a is string => typeof a === 'string' && a.trim().length > 0)
      : []
    byName.set(lower, {
      id: `claude:${name}`,
      name,
      trigger: '/',
      kind,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      source: 'claude-init',
      ...(scope ? { scope } : {}),
      acceptsArgs: Boolean(argumentHint) || kind === 'skill',
      multiSelect: kind === 'skill',
      ...(aliases.length ? { meta: { aliases } } : {}),
    })
  }

  for (const [lower, info] of skillInfo) {
    const existing = byName.get(lower)
    if (existing) {
      if (existing.scope !== 'builtin') {
        existing.kind = 'skill'
        existing.multiSelect = true
        existing.acceptsArgs = true
      }
      if (!existing.description && info.description) existing.description = info.description
      continue
    }
    byName.set(lower, {
      id: `claude:skill:${info.name}`,
      name: info.name,
      trigger: '/',
      kind: 'skill',
      ...(info.description ? { description: info.description } : {}),
      source: 'claude-init',
      acceptsArgs: true,
      multiSelect: true,
    })
  }

  if (Array.isArray(systemSlash)) {
    for (const raw of systemSlash) {
      if (typeof raw !== 'string') continue
      const name = raw.replace(/^\//, '').trim()
      if (!name) continue
      const lower = name.toLowerCase()
      if (byName.has(lower)) continue
      const kind: 'command' | 'skill' = skillInfo.has(lower) ? 'skill' : 'command'
      byName.set(lower, {
        id: `claude:${name}`,
        name,
        trigger: '/',
        kind,
        source: 'claude-init',
        multiSelect: kind === 'skill',
      })
    }
  }

  return [...byName.values()]
}

export function extractLocalCommandStdout(raw: string): string | undefined {
  if (!raw || !raw.includes('<local-command-stdout>')) return undefined
  const chunks: string[] = []
  const re = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const body = stripVTControlCharacters(m[1] ?? '').trim()
    if (body) chunks.push(body)
  }
  return chunks.length ? chunks.join('\n\n') : undefined
}

export function unwrapLocalCommandStdout(raw: string): string {
  if (!raw.includes('<local-command-stdout>')) return raw
  return raw
    .replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi, (_m, inner: string) =>
      stripVTControlCharacters(inner).trim(),
    )
    .trim()
}

export function buildClaudeCatalogControls(helpText: string, initModels?: Row[]): Control[] {
  const out: Control[] = []
  const modes = choices(helpText, 'permission-mode')
  if (modes.length) {
    out.push({
      id: 'mode',
      label: '权限模式',
      category: 'permission',
      scope: 'session',
      source: 'catalog',
      options: modes.map((o) => (o.id === 'bypassPermissions' || o.id === 'dontAsk' ? { ...o, risky: true } : o)),
    })
  }
  const mappedModels = Array.isArray(initModels) ? mapClaudeModelOptions(initModels) : []
  if (mappedModels.length) {
    out.push({
      id: 'model',
      label: '模型',
      category: 'model',
      scope: 'session',
      source: 'catalog',
      options: mappedModels,
    })
  }
  const declared = mappedModels.filter((m) => Array.isArray(m.meta?.efforts))
  const efforts = declared.length
    ? menuOrder([...new Map(declared.flatMap((m) => m.meta!.efforts!).map((e) => [e.id, e])).values()])
    : menuOrder(choices(helpText, 'effort'))
  if (efforts.length) {
    out.push({
      id: 'effort',
      label: '推理强度',
      category: 'effort',
      scope: 'launch',
      source: 'catalog',
      options: efforts,
    })
  }
  return out
}

export function parseClaudeStatus(output: string, exit: number | null): Partial<DiscoverResult> {
  const text = stripVTControlCharacters(output).trim()
  if (!text) return {}
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return {}
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const row = data as Row
  const rawPlan =
    typeof (row.subscriptionType ?? row.plan) === 'string' ? String(row.subscriptionType ?? row.plan).trim() : ''
  const plan = rawPlan ? (PLAN_NAMES[rawPlan.toLowerCase()] ?? rawPlan) : undefined
  if (row.loggedIn === false) return plan ? { login: false, plan } : { login: false }
  if (row.loggedIn === true && exit === 0) {
    if (row.authMethod !== 'claude.ai' || typeof row.orgId !== 'string' || !row.orgId.trim()) {
      return plan ? { login: true, plan } : { login: true }
    }
    const profile = profileFromEmail('claude', row.email, row.orgId.trim())
    return plan ? { ...profile, plan } : profile
  }
  return {}
}

export function normalizeClaudeUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Row
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : obj) as Row
  const input = nonNeg(u.input_tokens ?? u.inputTokens ?? u.input)
  const output = nonNeg(u.output_tokens ?? u.outputTokens ?? u.output)
  const cached = nonNeg(u.cache_read_input_tokens ?? u.cachedInputTokens ?? u.cached)
  const written = nonNeg(u.cache_creation_input_tokens ?? u.written)
  const cost = nonNeg(obj.total_cost_usd ?? obj.cost ?? u.total_cost_usd ?? u.cost)
  const durationMs = nonNeg(obj.duration_ms ?? obj.durationMs ?? u.duration_ms ?? u.durationMs)
  const window = typeof (obj.window ?? u.window) === 'string' ? String(obj.window ?? u.window) : undefined
  if (input === undefined && output === undefined && cached === undefined && written === undefined) return undefined
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cached !== undefined ? { cached } : {}),
    ...(written !== undefined ? { written } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(window !== undefined ? { window } : {}),
  }
}

export const extractText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : !Array.isArray(content)
      ? ''
      : content
          .filter((p) => p?.type === 'text' && typeof p.text === 'string' && p.text)
          .map((p) => p.text)
          .join('\n\n')

function claudeConfigRoot(installed: InstalledDriver): string {
  const env = installed.env ?? {}
  const explicit = env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR
  if (explicit) return resolve(explicit)
  const home = env.HOME ?? env.USERPROFILE ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  return resolve(join(home, '.claude'))
}

const sameWorkspace = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

export async function projectDirsForCwd(projectsRoot: string, cwd?: string): Promise<string[]> {
  if (!cwd) {
    return (await readdir(projectsRoot, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory())
      .map((e) => join(projectsRoot, e.name))
  }
  const variants = new Set<string>([cwd, resolve(cwd)])
  const real = await realpath(cwd).catch(() => undefined)
  if (real) variants.add(real)
  const dirs: string[] = []
  const seen = new Set<string>()
  for (const variant of variants) {
    const encoded = variant.replace(/[^a-zA-Z0-9]/g, '-')
    if (seen.has(encoded)) continue
    seen.add(encoded)
    const dir = join(projectsRoot, encoded)
    if ((await lstat(dir).catch(() => null))?.isDirectory()) dirs.push(dir)
  }
  return dirs
}

const parseTs = (v: unknown): number | undefined => {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(ms) ? ms : undefined
}

export function parseTranscriptJsonl(text: string, expectedCwd?: string, eof = true) {
  const rawLines = text.split(/\r?\n/)
  const end = eof ? rawLines.length : Math.max(0, rawLines.length - 1)
  const turnsOut: ThreadPreviewTurn[] = []
  let cwd: string | undefined
  let customTitle: string | undefined
  let createdAt: number | undefined
  let updatedAt: number | undefined
  let pendingUser = false
  let truncated = false
  let lastMsgId: string | undefined
  let lastIdx = -1

  for (let i = 0; i < end; i++) {
    const line = rawLines[i].trim()
    if (!line) continue
    let row: Row
    try {
      row = JSON.parse(line)
    } catch {
      if (eof && i === rawLines.length - 1) truncated = true
      continue
    }
    if (!row || typeof row !== 'object') continue
    if (typeof row.cwd === 'string' && isAbsolute(row.cwd)) {
      if (expectedCwd && !sameWorkspace(expectedCwd, row.cwd)) return null
      cwd ??= row.cwd
    }
    const ts = parseTs(row.timestamp)
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts)
      updatedAt = updatedAt === undefined ? ts : Math.max(updatedAt, ts)
    }
    if (row.type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) {
      customTitle = row.customTitle.trim()
      continue
    }
    if (row.type === 'summary' && typeof row.summary === 'string' && row.summary.trim() && !customTitle) {
      customTitle = row.summary.trim()
      continue
    }
    if (row.type !== 'user' && row.type !== 'assistant') continue
    if (
      row.isMeta ||
      row.isSidechain ||
      row.isCompactSummary ||
      row.toolUseResult ||
      row.sourceToolAssistantUUID ||
      row.isApiErrorMessage ||
      row.message?.model === '<synthetic>'
    ) {
      continue
    }
    if (row.message?.role && row.message.role !== row.type) continue
    const content = row.message?.content
    if (row.type === 'user' && Array.isArray(content) && content.every((p) => p?.type === 'tool_result')) continue
    const body = extractText(content).trim()
    if (!body || INTERNAL_TAG_RE.test(body)) {
      if (row.type === 'assistant' && row.message?.stop_reason === 'tool_use') pendingUser = true
      continue
    }
    if (row.type === 'user') {
      turnsOut.push({
        id: typeof row.uuid === 'string' ? row.uuid : `u-${turnsOut.length}`,
        role: 'user',
        text: body,
        ...(ts !== undefined ? { at: ts } : {}),
      })
      lastMsgId = undefined
      lastIdx = turnsOut.length - 1
      pendingUser = !row.interruptedByCancel
    } else {
      const msgId = typeof row.message?.id === 'string' ? row.message.id : undefined
      const stop = row.message?.stop_reason
      const state = row.interruptedByCancel
        ? 'interrupted'
        : stop === 'end_turn'
          ? 'completed'
          : stop === 'tool_use'
            ? 'running'
            : undefined
      if (msgId && msgId === lastMsgId && lastIdx >= 0 && turnsOut[lastIdx].role === 'assistant') {
        const prev = turnsOut[lastIdx]
        if (body !== prev.text) prev.text = body.startsWith(prev.text) ? body : `${prev.text}\n\n${body}`
        if (ts !== undefined) prev.at = ts
        if (state) prev.state = state
      } else {
        turnsOut.push({
          id: typeof row.uuid === 'string' ? row.uuid : msgId ?? `a-${turnsOut.length}`,
          role: 'assistant',
          text: body,
          ...(ts !== undefined ? { at: ts } : {}),
          ...(state ? { state } : {}),
        })
        lastMsgId = msgId
        lastIdx = turnsOut.length - 1
      }
      pendingUser = stop === 'tool_use'
    }
  }
  const firstUser = turnsOut.find((t) => t.role === 'user')?.text
  return {
    cwd: cwd ?? expectedCwd,
    title: customTitle ?? firstUser?.split(/\r?\n/)[0].trim().slice(0, 120),
    createdAt,
    updatedAt,
    active: pendingUser || truncated,
    turns: turnsOut,
  }
}

async function readBoundedFile(path: string, maxBytes: number) {
  const st = await lstat(path).catch(() => null)
  if (!st?.isFile() || st.size > MAX_JSONL_BYTES) return null
  const fh = await openFile(path, 'r')
  try {
    const len = Math.min(st.size, maxBytes)
    const buf = Buffer.alloc(len)
    let off = 0
    while (off < len) {
      const { bytesRead } = await fh.read(buf, off, len - off, off)
      if (!bytesRead) break
      off += bytesRead
    }
    return {
      text: buf.subarray(0, off).toString('utf8'),
      mtimeMs: st.mtimeMs,
      birthtimeMs: st.birthtimeMs,
      eof: off >= st.size,
    }
  } finally {
    await fh.close()
  }
}

export async function listClaudeThreads(
  installed: InstalledDriver,
  cwd?: string,
  limit = 50,
): Promise<ThreadSummary[]> {
  const candidates: Array<{ id: string; file: string; mtimeMs: number }> = []
  for (const dir of await projectDirsForCwd(join(claudeConfigRoot(installed), 'projects'), cwd)) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const id = entry.name.slice(0, -6)
      if (!THREAD_ID_RE.test(id)) continue
      const file = join(dir, entry.name)
      const st = await lstat(file).catch(() => null)
      if (st?.isFile()) candidates.push({ id, file, mtimeMs: st.mtimeMs })
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const cap = Math.max(1, Math.min(limit, 200))
  const out: ThreadSummary[] = []
  const seen = new Set<string>()
  for (const item of candidates) {
    if (out.length >= cap) break
    if (seen.has(item.id)) continue
    const raw = await readBoundedFile(item.file, SUMMARY_BYTES).catch(() => null)
    const parsed = raw ? parseTranscriptJsonl(raw.text, cwd, raw.eof) : null
    if (!raw || !parsed) continue
    seen.add(item.id)
    out.push({
      id: item.id,
      cwd: parsed.cwd,
      title: parsed.title,
      updatedAt: Math.max(Math.round(raw.mtimeMs), parsed.updatedAt ?? 0),
      createdAt: parsed.createdAt ?? Math.round(raw.birthtimeMs || raw.mtimeMs),
      active: parsed.active,
      turnCount: parsed.turns.length,
      source: 'claude-jsonl',
    })
  }
  return out
}

export async function previewClaudeThread(
  installed: InstalledDriver,
  threadId: string,
  cwd?: string,
  limit = 50,
): Promise<ThreadPreview | null> {
  if (!THREAD_ID_RE.test(threadId)) return null
  for (const dir of await projectDirsForCwd(join(claudeConfigRoot(installed), 'projects'), cwd)) {
    const raw = await readBoundedFile(join(dir, `${threadId}.jsonl`), MAX_JSONL_BYTES).catch(() => null)
    const parsed = raw ? parseTranscriptJsonl(raw.text, cwd, raw.eof) : null
    if (!parsed) continue
    const totalTurns = parsed.turns.length
    const cap = Math.max(1, Math.min(limit, 500))
    return {
      id: threadId,
      cwd: parsed.cwd,
      title: parsed.title,
      active: parsed.active,
      turns: totalTurns > cap ? parsed.turns.slice(-cap) : parsed.turns,
      totalTurns,
    }
  }
  return null
}
