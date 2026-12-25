import type { NativeEvent, Option, FileRef, Control } from './native.ts'

export type { NativeEvent, Option, FileRef, Control }

export type Project = {
  id: string
  name: string
  parent?: string
  order?: number
  icon?: string
  group?: string
  note?: string
  node?: string
  driver?: string
  cwd?: string
  archived?: boolean
  mcp?: boolean
  chat?: boolean
  machines?: string[]
  contacts?: string[]
  settings?: Record<string, string>
}

export type DriverGateway = {
  id: string
  origin: string
  model?: string
  api?: string
}

export type DriverUsage = {
  input: number
  output: number
  window?: string
}

export type Driver = {
  id: string
  gateway?: DriverGateway
  adapter?: string
  usage?: DriverUsage
  label: string
  account?: string
  identity?: string
  version?: string
  login?: boolean
}

export type Machine = {
  id: string
  user?: string
  name: string
  online: boolean
  drivers: Driver[]
  folders: string[]
  platform: string
}

export type Topic = {
  id: string
  from?: string
  revision?: number
  project: string
  name: string
  node: string
  driver: string
  cwd: string
  thread?: string
  settings: Record<string, string>
  updated: number
  archived?: boolean
}

export type Entry = NativeEvent & {
  seq: number
  topic: string
  time: number
}

export type State = {
  projects: Project[]
  nodes: Machine[]
  topics: Topic[]
  seq: number
}

export type Context = {
  state: State
  project?: Project
  topic?: Topic
  api: <T = any>(path: string, body?: unknown) => Promise<T>
  refresh: () => Promise<void>
  navigate: (project: string, topic?: string, view?: string) => void
  notice: (message: string) => void
}

// Root-relative paths. JSON response. POST requires header X-Tycho: 1. Error { error: string }.
// POST /api/login { secret: string } -> { ok: true } (session cookie); POST /api/logout {}
// GET /api/state -> State. GET /api/entries?topic=...&after=0 -> Entry[].
// EventSource /api/stream?after=<seq> default message { type: 'entry', entry: Entry } or { type: 'state', seq: number }.
// POST /api/project Partial<Project> -> Project (create or patch)
// POST /api/topic { project, node, driver, cwd, name?, thread?, settings? } -> Topic, or { id, name?, settings?, archived? } to patch.
// POST /api/send { topic, id: crypto.randomUUID(), text, files?: FileRef[], settings? } -> { id: string }
// POST /api/respond { topic, request, choice, value? }, POST /api/cancel { topic } -> { ok: true }
// POST /api/upload?project=...&name=... binary body -> FileRef (path is opaque ID only), GET /api/file?id=...
// Native thread progress is 'start', 'progress', 'delta' (append), 'answer' (replace delta), 'end'. Controls from last controls event.
// 'request' with request ID, text, detail and options -> respond; 'resolved' with request ID. 'user' pending -> ack by matching id.
// Modules views: work, schedule, files, wiki, settings, overview, inbox, knowledge, machines, connections, system, search
