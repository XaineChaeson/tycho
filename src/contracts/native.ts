// Implemented by a harness adapter in the node process. No server-side provider logic.

export type Option = {
  id: string
  label: string
  description?: string
}

export type Control = {
  id: string
  label: string
  options: Option[]
  current?: string
  scope?: 'session' | 'launch' | 'turn'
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
