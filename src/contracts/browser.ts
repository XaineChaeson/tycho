// Browser-safe shared DTOs — ZERO Node.js types or Node-only imports.

export type Option = {
  id: string
  label: string
  description?: string
  risky?: boolean
  meta?: {
    efforts?: Option[]
    defaultEffort?: string
    description?: string
    family?: string
  }
}

export type Control = {
  id: string
  label: string
  options: Option[]
  current?: string
  actual?: string
  scope?: 'session' | 'launch' | 'turn'
  category?: 'model' | 'effort' | 'permission' | 'mode' | 'other'
  source?: 'session' | 'cli' | 'config' | 'catalog'
  sticky?: boolean
  warning?: string
  requiresConfirm?: boolean
}

export type FileRef = {
  name: string
  path: string
  mime?: string
}

export type Input = {
  id: string
  text: string
  files?: FileRef[]
  settings?: Record<string, string>
}

export type NativeEventType =
  | 'thread'
  | 'controls'
  | 'start'
  | 'progress'
  | 'delta'
  | 'answer'
  | 'request'
  | 'resolved'
  | 'end'
  | 'user'
  | 'error'
  | 'ack'
  | 'status'

export type NativeEvent = {
  type: NativeEventType
  text?: string
  thread?: string
  turn?: string
  id?: string
  request?: string
  options?: Option[]
  controls?: Control[]
  state?: string
  detail?: unknown
  key?: string
}

export type ThreadSummary = {
  id: string
  cwd?: string
  title?: string
  updatedAt?: number
  createdAt?: number
  active?: boolean
  turnCount?: number
  source?: string
}

export type ThreadPreviewTurn = {
  id: string
  role: 'user' | 'assistant'
  text: string
  at?: number
  state?: string
}

export type ThreadPreview = {
  id: string
  cwd?: string
  title?: string
  active?: boolean
  turns: ThreadPreviewTurn[]
  totalTurns?: number
  controls?: Control[]
}

export type GatewaySpec = {
  id?: string
  origin: string
  api: string
  model?: string
  key?: string
}

export interface DriverUpdatePlan {
  supported: boolean
  method: string
  key: string
  reason?: string
}

export type ProbeStatus = 'ok' | 'provisional' | 'failed'

export type DiscoverResult = {
  available: boolean
  version?: string
  login?: boolean
  account?: string
  identity?: string
  plan?: string
  note?: string
  usage?: Record<string, unknown>
  controls?: Control[]
  canSignIn?: boolean
  updatePlan?: DriverUpdatePlan
  probeStatus?: ProbeStatus
  probeError?: string
}

export type Usage = {
  input: number
  output: number
  cached?: number
  written?: number
  cost?: number
  durationMs?: number
  window?: string
}

export type PendingNativeRequest = {
  id: string
  topic: string
  project: string
}

export type StateActivity = {
  inflightTopicIds: string[]
  pendingNativeRequests: PendingNativeRequest[]
}

export type TopicMutation = {
  id?: string
  clientCreateId?: string
  revision?: number
  project?: string
  name?: string
  node?: string
  driver?: string
  cwd?: string
  thread?: string | null
  from?: string
  settings?: Record<string, string>
  archived?: boolean
}

export type SendRequest = {
  topic: string
  id: string
  text: string
  revision?: number
  files?: FileRef[]
  settings?: Record<string, string>
  confirmTurbo?: boolean
  clientCreateId?: string
}

export type AssetManifestEntry = {
  path: string
  mime: string
  immutable: boolean
}

export type AssetManifest = {
  version: 1
  files: Record<string, AssetManifestEntry>
}

export type ScheduleProjection = {
  ruleId: string
  projectId: string
  title: string
  at: number
}
