import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import type { ThreadPreview, ThreadPreviewTurn, ThreadSummary } from '../contracts/native.ts'
import type { Row } from './stdio.ts'

export type RolloutTurnMatch = {
  turnId: string
  clientId?: string
  status: 'completed' | 'inProgress' | 'interrupted'
  answer?: string
  durationMs?: number
  usage?: Row
}

type ParsedRollout = {
  id?: string
  cwd?: string
  createdAt?: number
  updatedAt?: number
  source?: string
  turns: ThreadPreviewTurn[]
  records: Map<string, RolloutTurnMatch>
}

const SYNTHETIC_PREFIXES = [
  '<environment_context>',
  '<skills_instructions>',
  '<permissions instructions>',
  '<INSTRUCTIONS>',
  '# AGENTS.md',
  '<user_instructions>',
]

export function resolveCodexHome(env?: NodeJS.ProcessEnv): string {
  const home = env?.CODEX_HOME ?? process.env.CODEX_HOME
  if (home) return home
  const base = env?.HOME ?? env?.USERPROFILE ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  return join(base, '.codex')
}

const sameCwd = (expected: string, actual?: string) =>
  Boolean(actual && isAbsolute(actual) && isAbsolute(expected) && relative(expected, actual) === '')

const isSyntheticUserText = (text: string) => {
  const trimmed = text.trimStart()
  return SYNTHETIC_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part: Row) => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n')
}

async function listRolloutFiles(codexHome: string, maxFiles = 200): Promise<string[]> {
  const files: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (files.length >= maxFiles || depth > 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => b.name.localeCompare(a.name))
    for (const entry of entries) {
      if (files.length >= maxFiles) break
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  await walk(join(codexHome, 'sessions'), 0)
  return files
}

async function parseRolloutFile(filePath: string): Promise<ParsedRollout | null> {
  let raw: string
  let mtimeMs: number
  try {
    const [text, info] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
    raw = text
    mtimeMs = info.mtimeMs
  } catch {
    return null
  }

  const parsed: ParsedRollout = { updatedAt: mtimeMs, turns: [], records: new Map() }
  const seenUserTurns = new Set<string>()
  const seenAssistantTurns = new Set<string>()
  let currentTurnId: string | undefined

  const getRecord = (turnId: string, status: RolloutTurnMatch['status'] = 'inProgress'): RolloutTurnMatch => {
    let rec = parsed.records.get(turnId)
    if (!rec) {
      rec = { turnId, status }
      parsed.records.set(turnId, rec)
    }
    return rec
  }

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let entry: Row
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }

    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) || undefined : undefined
    const payload: Row = entry.payload ?? {}

    if (entry.type === 'session_meta') {
      parsed.id = payload.id ?? payload.session_id ?? parsed.id
      parsed.cwd = payload.cwd ?? parsed.cwd
      parsed.source = payload.source ?? parsed.source
      parsed.createdAt = at ?? (typeof payload.timestamp === 'string' ? Date.parse(payload.timestamp) || undefined : undefined)
    } else if (entry.type === 'turn_context') {
      if (typeof payload.turn_id === 'string') currentTurnId = payload.turn_id
      if (!parsed.cwd && typeof payload.cwd === 'string') parsed.cwd = payload.cwd
    } else if (entry.type === 'token_usage_record') {
      const turnId = payload.turn_id ?? currentTurnId
      if (turnId) getRecord(turnId).usage = payload.turn_token_usage ?? payload.usage ?? getRecord(turnId).usage
    } else if (entry.type === 'event_msg') {
      if (payload.type === 'task_started' && typeof payload.turn_id === 'string') {
        currentTurnId = payload.turn_id
        getRecord(currentTurnId)
      } else if (payload.type === 'item_completed') {
        const turnId = payload.turn_id ?? currentTurnId ?? `turn-${parsed.turns.length}`
        const item: Row = payload.item ?? {}
        const itemType = String(item.type ?? '').toLowerCase()
        if (itemType === 'usermessage' || itemType === 'user_message') {
          const text = extractMessageText(item.content)
          const clientId = item.client_id ?? item.clientId ?? item.clientUserMessageId
          const rec = getRecord(turnId)
          if (typeof clientId === 'string') rec.clientId = clientId
          if (text && !isSyntheticUserText(text) && !seenUserTurns.has(turnId)) {
            seenUserTurns.add(turnId)
            parsed.turns.push({ id: `${turnId}:user`, role: 'user', text, at })
          }
        }
      } else if (payload.type === 'task_complete') {
        const turnId = payload.turn_id ?? currentTurnId ?? `turn-${parsed.turns.length}`
        const rec = getRecord(turnId, 'completed')
        rec.status = 'completed'
        if (typeof payload.duration_ms === 'number') rec.durationMs = payload.duration_ms
        if (typeof payload.last_agent_message === 'string' && payload.last_agent_message) {
          rec.answer = payload.last_agent_message
          if (!seenAssistantTurns.has(turnId)) {
            seenAssistantTurns.add(turnId)
            parsed.turns.push({
              id: `${turnId}:assistant`,
              role: 'assistant',
              text: payload.last_agent_message,
              at,
              state: 'completed',
            })
          }
        }
      }
    } else if (entry.type === 'response_item' && payload.type === 'message') {
      const turnId = currentTurnId ?? `msg-${payload.id ?? parsed.turns.length}`
      const text = extractMessageText(payload.content)
      if (!text) continue
      if (payload.role === 'user' && !isSyntheticUserText(text) && !seenUserTurns.has(turnId)) {
        seenUserTurns.add(turnId)
        parsed.turns.push({ id: payload.id ?? `${turnId}:user`, role: 'user', text, at })
      } else if (payload.role === 'assistant' && payload.phase !== 'commentary') {
        const rec = getRecord(turnId)
        rec.answer = rec.answer ? `${rec.answer}\n\n${text}` : text
        const idx = parsed.turns.findIndex((t) => t.id === `${turnId}:assistant`)
        if (idx >= 0) {
          parsed.turns[idx] = { ...parsed.turns[idx], text: rec.answer, at }
        } else {
          seenAssistantTurns.add(turnId)
          parsed.turns.push({ id: `${turnId}:assistant`, role: 'assistant', text, at })
        }
      }
    }
  }

  return parsed.id ? parsed : null
}

async function locateRolloutFile(codexHome: string, threadId: string): Promise<string | null> {
  const files = await listRolloutFiles(codexHome, 500)
  const direct = files.find((file) => file.endsWith(`-${threadId}.jsonl`))
  if (direct) return direct
  for (const file of files) {
    if ((await parseRolloutFile(file))?.id === threadId) return file
  }
  return null
}

export async function listRolloutThreads(codexHome: string, cwd?: string, limit = 30): Promise<ThreadSummary[]> {
  const files = await listRolloutFiles(codexHome, Math.max(limit * 4, 100))
  const summaries: ThreadSummary[] = []
  for (const file of files) {
    if (summaries.length >= limit) break
    const parsed = await parseRolloutFile(file)
    if (!parsed?.id || (cwd && !sameCwd(cwd, parsed.cwd))) continue
    summaries.push({
      id: parsed.id,
      cwd: parsed.cwd,
      title: parsed.turns.find((t) => t.role === 'user')?.text.slice(0, 120),
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      active: false,
      turnCount: parsed.records.size || parsed.turns.filter((t) => t.role === 'user').length,
      source: 'rollout',
    })
  }
  return summaries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit)
}

export async function readRolloutPreview(
  codexHome: string,
  threadId: string,
  cwd?: string,
  limit = 20,
): Promise<ThreadPreview | null> {
  const file = await locateRolloutFile(codexHome, threadId)
  if (!file) return null
  const parsed = await parseRolloutFile(file)
  if (!parsed?.id || (cwd && !sameCwd(cwd, parsed.cwd))) return null
  return {
    id: parsed.id,
    cwd: parsed.cwd,
    title: parsed.turns.find((t) => t.role === 'user')?.text.slice(0, 120),
    active: false,
    turns: parsed.turns.slice(-limit),
    totalTurns: parsed.turns.length,
  }
}

export async function findRolloutTurnByClientId(
  codexHome: string,
  threadId: string,
  clientId: string,
): Promise<RolloutTurnMatch | null> {
  const file = await locateRolloutFile(codexHome, threadId)
  if (!file) return null
  const parsed = await parseRolloutFile(file)
  if (!parsed) return null
  for (const rec of parsed.records.values()) {
    if (rec.clientId === clientId) return rec
  }
  return null
}
