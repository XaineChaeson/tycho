import type { Machine, Topic } from './api.ts'
import type { Input, NativeEvent, SideQuestionQuote, SideQuestionTurn } from './browser.ts'

export type Command =
  | { op: 'send'; input: Input }
  | { op: 'respond'; request: string; choice: string; value?: unknown }
  | { op: 'cancel' }
  | { op: 'observe' }
  | { op: 'unobserve' }

export type Job = {
  id: string
  topic: Topic
  command: Command
  residentContext?: string
}

export type Packet = {
  id: string
  topic: string
  event: NativeEvent
}

export const TYCHO_VERSION = '3.0.0'
export const TYCHO_PROTOCOL_VERSION = 1

export type EncryptedWireAuth = {
  v: 1
  iv: string
  tag: string
  ct: string
}

export type ToHost =
  | { type: 'profile'; machine: Machine }
  | { type: 'result'; id: string; value?: unknown; error?: string; code?: string; status?: number }
  | {
      type: 'hello'
      machine: Machine
      version?: string
      protocolVersion?: number
      pubKey?: string
      buildId?: string
      canSelfUpdate?: boolean
    }
  | { type: 'accepted'; id: string }
  | { type: 'event'; packet: Packet }

export type InspectOp =
  | 'directories'
  | 'browse_dirs'
  | 'browse_mkdir'
  | 'create_dir'
  | 'rename_dir'
  | 'manage_folders'
  | 'stat_file'
  | 'read_file_chunk'
  | 'list_dir_files'
  | 'login'
  | 'loginStatus'
  | 'cancel_sign_in'
  | 'sign_out'
  | 'operation'
  | 'control_op'
  | 'activity'
  | 'capture'
  | 'prepare'
  | 'list_threads'
  | 'preview_thread'
  | 'reprobe_drivers'
  | 'probe_controls'
  | 'probe_commands'
  | 'driver_update_run'
  | 'driver_update_status'
  | 'sync_skills'
  | 'rollback_skill'
  | 'side_question'
  | 'self_update'

export type ProbeControlsRequest = {
  driver: string
  cwd?: string
}

export type ProbeCommandsRequest = {
  driver: string
  cwd?: string
  forceReload?: boolean
}

export type DriverUpdateRunRequest = {
  attemptId: string
  driver: string
  planKey?: string
  beforeVersion?: string
}

export type DriverUpdateStatusRequest = {
  attemptId: string
}

export type SideQuestionNodePayload = {
  cancelId: string
  driver: string
  cwd: string
  threadId?: string
  question: string
  quote?: SideQuestionQuote
  history?: SideQuestionTurn[]
  excerpt?: SideQuestionTurn[]
  excerptTruncated?: boolean
  model?: string
  effort?: string
}

export type SideQuestionCancelPayload = {
  cancelId: string
}

export type SideQuestionNodeError = {
  ok: false
  status: number
  code: string
  error: string
}

export type NodeSelfUpdatePayload = {
  expectedBuildId: string
  expectedBundleSha256: string
}

export type ToNode =
  | {
      type: 'welcome'
      version: string
      protocolVersion: number
      versionMismatch: boolean
      pubKey?: string
      buildId?: string
      buildMismatch?: boolean
    }
  | { type: 'inspect'; id: string; op: InspectOp; arg: string; auth?: EncryptedWireAuth }
  | { type: 'job'; job: Job; grant?: string; auth?: EncryptedWireAuth }
  | { type: 'stored'; id: string }

export const sizeLimit = 24 * 1024 * 1024
export const MAX_UPLOAD = 12 * 1024 * 1024
