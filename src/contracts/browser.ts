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

export type NativeCommand = {
  id: string
  name: string
  trigger: '/' | '$'
  kind: 'command' | 'skill'
  description?: string
  argumentHint?: string
  source?: string
  scope?: string
  acceptsArgs?: boolean
  multiSelect?: boolean
  meta?: Record<string, unknown>
}

export type SkillRef = {
  id?: string
  name: string
  path?: string
}

export type CommandInvocation = {
  id?: string
  name: string
  args?: string
  meta?: Record<string, unknown>
}

export type Input = {
  id: string
  text: string
  files?: FileRef[]
  settings?: Record<string, string>
  command?: CommandInvocation
  skills?: SkillRef[]
}

export type NativeEventType =
  | 'thread'
  | 'controls'
  | 'commands'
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
  commands?: NativeCommand[]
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

export type ManagedApiProtocol =
  | 'openai-responses'
  | 'openai-completions'
  | 'anthropic-messages'
  | 'gemini'
  | 'agy-gateway'
  | 'deepseek-official'

export type ManagedAuthMode = 'api-key' | 'bearer'

export type ManagedAccount = {
  id: string
  name: string
  adapter: string
  api?: ManagedApiProtocol
  authMode?: ManagedAuthMode
  providerUrl?: string
  models?: string[]
  nodes?: string[]
  secretRef: string
  hasSecret: boolean
  preview?: string
  lastTestedAt?: number
  lastTestOk?: boolean
  lastTestError?: string
  createdAt: number
  updatedAt: number
}

export type ManagedAccountTestRequest = {
  id?: string
  adapter?: string
  providerUrl?: string
  api?: ManagedApiProtocol
  authMode?: ManagedAuthMode
  apiKey?: string
  secret?: string
  allowLan?: boolean
}

export type ManagedAccountTestResult = {
  ok: boolean
  httpStatus: number
  status: number
  latencyMs: number
  models: string[]
  detectedModels?: string[]
  message: string
  error?: string
}

export type JoinAdmissionSummary = {
  id: string
  kind: string
  code?: string
  name?: string
  nodeId?: string
  platform?: string
  createdAt?: number
  expiresAt?: number
  status?: string
}

export type JoinInfo = {
  publicUrl: string
  hostVersion: string
  commands: {
    windows: string
    powershell: string
    unix: string
  }
  pendingAdmissions: JoinAdmissionSummary[]
}

export type FolderOpRequest = {
  node: string
  action: 'add' | 'remove'
  path: string
  force?: boolean
}

export type FolderOpResult = {
  ok: true
  folders: string[]
  path?: string
  changed: boolean
}

export type ImTestRequest = {
  binding?: string
  channel?: 'wecom' | 'weixin'
  message?: string
}

export type ImTestResult = {
  ok: true
  channel: 'wecom' | 'weixin'
  binding?: string
  state: 'sent' | 'unconfirmed'
  notifyDisabled?: boolean
  latencyMs: number
  at: number
  deliveredAt?: number
  detail?: string
}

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
  commands?: NativeCommand[]
  canSignIn?: boolean
  canSignOut?: boolean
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
  confirmTurbo?: boolean
  managedAccountId?: string | null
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
  command?: CommandInvocation
  skills?: SkillRef[]
}

export type AssetManifestEntry = {
  path: string
  mime: string
  immutable: boolean
}

export type AssetManifest = {
  version: 1
  buildId?: string
  files: Record<string, AssetManifestEntry>
}

export type HostBuildInfo = {
  version: string
  buildId: string
  webBuildId?: string
}

export type NodeUpdateResult = {
  ok: true
  node: string
  alreadyCurrent?: boolean
  previousBuildId?: string
  appliedBuildId: string
  restarting?: boolean
}

export type ScheduleProjection = {
  ruleId: string
  projectId: string
  title: string
  at: number
}

export type SideQuestionMode = 'native-fork' | 'ephemeral-excerpt'

export type SideQuestionQuote = {
  text: string
  role?: 'user' | 'assistant'
  entryId?: string
}

export type SideQuestionTurn = {
  role: 'user' | 'assistant'
  text: string
}

export type SideQuestionRequest = {
  projectId: string
  topicId?: string
  quote?: SideQuestionQuote
  question: string
  history?: SideQuestionTurn[]
  driver?: string
  node?: string
  cwd?: string
  model?: string
  effort?: string
  cancelId?: string
  requestId?: string
}

export type SideQuestionResult = {
  ok: true
  answer: string
  mode: SideQuestionMode
  driver: string
  model?: string
  usage?: Usage
  durationMs: number
  contextTurns?: number
  truncated?: boolean
}

export type SideQuestionCancelRequest = {
  cancelId: string
  node?: string
  projectId?: string
  topicId?: string
}
