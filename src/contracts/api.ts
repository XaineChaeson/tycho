import type {
  Control,
  DiscoverResult,
  DriverUpdatePlan,
  FileRef,
  GatewaySpec,
  NativeEvent,
  Option,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  Usage as TurnUsage,
} from './native.ts'

export type {
  Control,
  DiscoverResult,
  DriverUpdatePlan,
  FileRef,
  GatewaySpec,
  NativeEvent,
  Option,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  TurnUsage,
}

export type Project = {
  id: string
  name: string
  parent?: string
  order?: number
  pinned?: boolean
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
  id?: string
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
  usage?: DriverUsage | Record<string, unknown>
  label: string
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

export type Machine = {
  id: string
  user?: string
  name: string
  online: boolean
  drivers: Driver[]
  folders: string[]
  platform: string
  version?: string
  protocolVersion?: number
  versionMismatch?: boolean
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

export type DesktopOrigin = {
  installId: string
  name?: string
  machineUid?: string
  thisMachine: boolean
}

export type Entry = NativeEvent & {
  seq: number
  topic: string
  time: number
  desktopOrigin?: DesktopOrigin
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
