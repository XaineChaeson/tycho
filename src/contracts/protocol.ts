import type { Machine, Topic } from './api.ts'
import type { Input, NativeEvent } from './browser.ts'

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
}

export type Packet = {
  id: string
  topic: string
  event: NativeEvent
}

export const TYCHO_VERSION = '3.0.0'
export const TYCHO_PROTOCOL_VERSION = 1

export type ToHost =
  | { type: 'profile'; machine: Machine }
  | { type: 'result'; id: string; value?: unknown; error?: string }
  | { type: 'hello'; machine: Machine; version?: string; protocolVersion?: number }
  | { type: 'accepted'; id: string }
  | { type: 'event'; packet: Packet }

export type InspectOp =
  | 'directories'
  | 'create_dir'
  | 'rename_dir'
  | 'login'
  | 'loginStatus'
  | 'cancel_sign_in'
  | 'operation'
  | 'control_op'
  | 'activity'
  | 'capture'
  | 'prepare'
  | 'list_threads'
  | 'preview_thread'
  | 'reprobe_drivers'
  | 'probe_controls'
  | 'driver_update_run'
  | 'driver_update_status'
  | 'sync_skills'
  | 'rollback_skill'

export type ProbeControlsRequest = {
  driver: string
  cwd?: string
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

export type ToNode =
  | { type: 'welcome'; version: string; protocolVersion: number; versionMismatch: boolean }
  | { type: 'inspect'; id: string; op: InspectOp; arg: string }
  | { type: 'job'; job: Job; grant?: string }
  | { type: 'stored'; id: string }

export const sizeLimit = 24 * 1024 * 1024
export const MAX_UPLOAD = 12 * 1024 * 1024
