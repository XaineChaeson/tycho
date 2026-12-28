// Implemented by a harness adapter in the node process. No server-side provider logic.

export type Option = {
  id: string
  label: string
  description?: string
  risky?: boolean
  meta?: {
    efforts?: Option[]
    defaultEffort?: string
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

export type McpServerConfig = {
  name: string
  command: string
  args: string[]
  env: Record<string, string>
}

export type NativeConfig = {
  cwd: string
  command: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  mcp?: McpServerConfig[]
  thread?: string
  settings?: Record<string, string>
  signal: AbortSignal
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

export type Emit = (event: NativeEvent) => void

export interface Native {
  prepare?(input: Input): Promise<boolean>
  send(input: Input): Promise<void>
  respond?(request: string, choice: string, value?: unknown): Promise<void>
  cancel?(): Promise<void>
  close(): Promise<void>
}

export type Open = (config: NativeConfig, emit: Emit) => Promise<Native>
export type DriverFactory = Open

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

export type InstalledDriver = {
  id: string
  label: string
  adapter?: string
  command: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  loginArgs?: string[]
  gateway?: {
    id?: string
    origin: string
    api?: string
    model?: string
    key?: string
  }
  account?: string
  identity?: string
  version?: string
  login?: boolean
  plan?: string
  note?: string
  available?: boolean
  controls?: Control[]
  canSignIn?: boolean
  updatePlan?: DriverUpdatePlan
}

export interface HarnessAdapter {
  readonly id: string
  readonly label: string
  open: DriverFactory
  discover(installed: InstalledDriver): Promise<DiscoverResult>
  probeControls?(installed: InstalledDriver, cwd?: string): Promise<Control[]>
  parseStatus?(output: string, exit: number | null): Partial<DiscoverResult>
  signInArgs?(installed: InstalledDriver): string[] | undefined
  configureGateway?(installed: InstalledDriver, gateway: GatewaySpec): InstalledDriver
  listThreads?(installed: InstalledDriver, cwd?: string, limit?: number): Promise<ThreadSummary[]>
  previewThread?(
    installed: InstalledDriver,
    threadId: string,
    cwd?: string,
    limit?: number,
  ): Promise<ThreadPreview | null>
  normalizeUsage?(raw: unknown): Usage | undefined
}
