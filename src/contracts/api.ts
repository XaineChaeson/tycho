import type {
  Control,
  DriverUpdatePlan,
  HostBuildInfo,
  NativeCommand,
  NativeEvent,
  ProbeStatus,
  StateActivity,
} from './browser.ts'

export type {
  AssetManifest,
  AssetManifestEntry,
  CommandInvocation,
  Control,
  DiscoverResult,
  DriverUpdatePlan,
  FileRef,
  FolderOpRequest,
  FolderOpResult,
  GatewaySpec,
  HostBuildInfo,
  ImTestRequest,
  ImTestResult,
  JoinAdmissionSummary,
  JoinInfo,
  ManagedAccount,
  ManagedAccountTestRequest,
  ManagedAccountTestResult,
  ManagedApiProtocol,
  ManagedAuthMode,
  NativeCommand,
  NativeEvent,
  NodeUpdateResult,
  Option,
  PendingNativeRequest,
  ProbeStatus,
  ScheduleProjection,
  SendRequest,
  SideQuestionCancelRequest,
  SideQuestionMode,
  SideQuestionQuote,
  SideQuestionRequest,
  SideQuestionResult,
  SideQuestionTurn,
  SkillRef,
  StateActivity,
  ThreadPreview,
  ThreadPreviewTurn,
  ThreadSummary,
  TopicMutation,
  Usage as TurnUsage,
} from './browser.ts'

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
  managedAccountId?: string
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
  resolvedPath?: string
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
  buildId?: string
  buildOutdated?: boolean
  canSelfUpdate?: boolean
  manualUpdateCommand?: string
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
  managedAccountId?: string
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

export type ProjectOrderUpdate = {
  id: string
  group?: string
  order: number
  pinned?: boolean
}

export type ProjectReorderRequest = {
  groupOrder?: string[]
  projects?: ProjectOrderUpdate[]
}

export type ProjectGroupMutationRequest =
  | { action: 'create'; name: string }
  | { action: 'rename'; name: string; nextName: string }
  | { action: 'dissolve'; name: string }

export type BrowseDirAnchor = {
  label: string
  path: string
  kind: 'home' | 'registered' | 'drive' | 'root'
}

export type BrowseDirEntry = {
  name: string
  path: string
  hidden: boolean
  registered: boolean
}

export type BrowseDirsResult = {
  path: string
  parent?: string
  platform: string
  registered: boolean
  anchors: BrowseDirAnchor[]
  dirs: BrowseDirEntry[]
  truncated?: boolean
}

export type BrowseMkdirResult = {
  path: string
  name: string
}

export type State = {
  projects: Project[]
  projectGroupOrder?: string[]
  nodes: Machine[]
  topics: Topic[]
  seq: number
  activity?: StateActivity
  hostBuild?: HostBuildInfo
}
