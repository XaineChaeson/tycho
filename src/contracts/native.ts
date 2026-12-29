// Implemented by a harness adapter in the node process. No server-side provider logic.

import type {
  Control,
  DiscoverResult as BrowserDiscoverResult,
  DriverUpdatePlan,
  GatewaySpec,
  Input,
  ManagedApiProtocol,
  ManagedAuthMode,
  NativeCommand,
  NativeEvent,
  ProbeStatus,
  ThreadPreview,
  ThreadSummary,
  Usage,
} from './browser.ts'

export type {
  CommandInvocation,
  Control,
  DriverUpdatePlan,
  FileRef,
  GatewaySpec,
  Input,
  ManagedApiProtocol,
  ManagedAuthMode,
  NativeCommand,
  NativeEvent,
  NativeEventType,
  Option,
  ProbeStatus,
  SkillRef,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  Usage,
} from './browser.ts'

export type DiscoverResult = BrowserDiscoverResult & {
  resolvedPath?: string
}

export type ManagedAuthRuntime = {
  id: string
  accountId: string
  adapter: string
  api: ManagedApiProtocol
  authMode?: ManagedAuthMode
  providerUrl?: string
  models?: string[]
  secret: string
  fingerprint: string
}

export type ResolvedManagedAuth = ManagedAuthRuntime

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
  auth?: ManagedAuthRuntime
  redactSecrets?: readonly string[]
  signal: AbortSignal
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
  commands?: NativeCommand[]
  canSignIn?: boolean
  canSignOut?: boolean
  updatePlan?: DriverUpdatePlan
  probeStatus?: ProbeStatus
  probeError?: string
}

export interface HarnessAdapter {
  readonly id: string
  readonly label: string
  open: DriverFactory
  discover(installed: InstalledDriver): Promise<DiscoverResult>
  probeControls?(installed: InstalledDriver, cwd?: string): Promise<Control[]>
  probeCommands?(
    installed: InstalledDriver,
    cwd?: string,
    opts?: { forceReload?: boolean },
  ): Promise<NativeCommand[]>
  parseStatus?(output: string, exit: number | null): Partial<DiscoverResult>
  signInArgs?(installed: InstalledDriver): string[] | undefined
  signOutArgs?(installed: InstalledDriver): string[] | undefined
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
