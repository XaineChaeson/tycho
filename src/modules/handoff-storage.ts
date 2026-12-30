import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import type { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'
import {
  computeWorkspaceDigest,
  type Manifest,
  type Snapshot,
  type WorkspaceStatus,
} from './transfer/index.ts'

export const CAPTURE_TTL_MS = 15 * 60_000
const CAPTURE_GC_INTERVAL_MS = 5 * 60_000
const ORPHAN_TEMP_TTL_MS = 5 * 60_000
const TRANSFER_META_NAMESPACE = 'transfer-meta'
const CHECKPOINT_NAMESPACE = 'checkpoint'
const HANDOFF_COPY_NAMESPACE = 'handoff-copy'

export type CaptureMetadata = {
  id: string; project: string; topic: string; sourceNode: string; sourceCwd: string
  manifest: Manifest; filePath: string; bytes: number; createdAt: number; expiresAt: number
  fromCheckpoint?: boolean; checkpointAt?: number
}

export type CheckpointMetadata = {
  id: string; topicId: string; project: string; sourceNode: string; sourceCwd: string
  manifest: Manifest; stateDigest: string; filePath: string; bytes: number; checkpointAt: number
}

export type HandoffCopyProvenance = {
  topicId: string; copyTopicId?: string; originNode: string; originCwd: string; originDriver?: string
  targetNode: string; targetCwd: string; targetDriver?: string; snapshotId: string; snapshotHash: string
  createdAt: number; updatedAt?: number
}

export type StoredCaptureRecord = { snapshot: CaptureMetadata; scope: string; owner: string; expires: number }
export type TransferState = 'unconfirmed' | 'verified' | 'failed' | 'cancelled'

export type TransferRow = {
  id: string; project_id: string; topic_id: string; snapshot_id: string
  node_id: string; cwd: string; state: TransferState; target_topic_id: string | null
}

export type TransferMeta = {
  driver?: string; sourceNode?: string; sourceCwd?: string; bytes?: number; targetPath?: string
  error?: string; ambiguous?: boolean; reused?: boolean; fromCheckpoint?: boolean; checkpointAt?: number
  direction?: 'forward' | 'handback'; createdAt?: number; updatedAt?: number
  reconciledAt?: number; reconciledAction?: string; reconciledReason?: string
}

export type TransferRecord = TransferMeta & {
  id: string; project: string; topic: string; snapshotId: string
  node: string; cwd: string; state: TransferState; target?: string
}

export type TransferReconcileProbe = {
  online: boolean; cwd?: string; candidateFolders: string[]; error?: string
}

export type PrepareInput = {
  topic: string; id?: string; node: string; cwd: string; driver: string
  login?: string; useCheckpoint?: boolean; reuseCopy?: boolean; switchTopic?: boolean; requireChat?: boolean
}
export type CopyWorkspaceInput = PrepareInput & { files?: string[] }
export type HandbackInput = {
  topic: string; files?: string[]; node?: string; cwd?: string; stagingCwd?: string
  driver?: string; switchTopic?: boolean; useCheckpoint?: boolean; requireChat?: boolean; inPlace?: boolean
}
export type WorkspaceStatusView = WorkspaceStatus & {
  topic: string; node: string; cwd: string; online: boolean; busy: boolean
  fromCheckpoint?: boolean; checkpoint: { id: string; checkpointAt: number; bytes: number } | null
}
export type PrepareResult = Topic & { reused: boolean; fromCheckpoint?: boolean; checkpointAt?: number }
export type HandbackResult = {
  topic: Topic; id: string; node: string; cwd: string; driver: string
  snapshotId: string; manifest: Manifest; switched: boolean; inPlace: boolean
  transferId: string; fromCheckpoint?: boolean; checkpointAt?: number
}

const gcTimers = new WeakMap<Store, NodeJS.Timeout>()
const workspaceFences = new WeakMap<Hub, Set<string>>()

export const stamp = (topic: Topic) =>
  JSON.stringify([topic.id, topic.node, topic.driver, topic.cwd, topic.thread, topic.project])

export function workspaceKey(node: string, cwd: string): string {
  const normalized = resolve(cwd)
  return `${node}\0${process.platform === 'win32' ? normalized.toLowerCase() : normalized}`
}

function getFenceSet(hub: Hub): Set<string> {
  let set = workspaceFences.get(hub)
  if (!set) workspaceFences.set(hub, (set = new Set()))
  return set
}

function hasInflightOnWorkspace(store: Store, node: string, cwd: string): boolean {
  const target = workspaceKey(node, cwd)
  const rows = store
    .stmt('SELECT DISTINCT t.node, t.cwd FROM inflight i JOIN topics t ON t.id = i.topic_id WHERE i.node_id = ? OR t.node = ?')
    .all(node, node) as Array<{ node: string; cwd: string }>
  return rows.some((row) => workspaceKey(String(row.node), String(row.cwd)) === target)
}

export function isWorkspaceBusy(hub: Hub, node: string, cwd: string): boolean {
  return getFenceSet(hub).has(workspaceKey(node, cwd)) || hasInflightOnWorkspace(hub.store, node, cwd)
}

export async function withWorkspaceFence<T>(
  hub: Hub,
  targets: Array<{ node: string; cwd: string }>,
  fn: () => Promise<T>,
): Promise<T> {
  const set = getFenceSet(hub)
  const byKey = new Map<string, { node: string; cwd: string }>()
  for (const t of targets) if (t.node && t.cwd) byKey.set(workspaceKey(t.node, t.cwd), t)
  const ordered = [...byKey.keys()].sort()
  for (const key of ordered) {
    const t = byKey.get(key)!
    ensure(
      !set.has(key) && !hasInflightOnWorkspace(hub.store, t.node, t.cwd),
      '工作区正忙，存在并发移交或进行中的任务 (WORKSPACE_BUSY)',
      409,
      'WORKSPACE_BUSY',
    )
  }
  for (const key of ordered) set.add(key)
  try { return await fn() } finally { for (const key of ordered) set.delete(key) }
}

export const capturesDirOf = (hostData: string) => resolve(hostData, 'captures')
export const checkpointsDirOf = (hostData: string) => resolve(hostData, 'checkpoints')
const isInsideDir = (root: string, filePath: string) => { const t = resolve(filePath); return t !== root && inside(root, t) }
const isInsideCapturesDir = (hostData: string, filePath: string) => isInsideDir(capturesDirOf(hostData), filePath)

function checkpointFileOf(hostData: string, topicId: string): string {
  const safe = required(topicId, '话题', 256)
  ensure(!/[\\/]/.test(safe) && safe !== '.' && safe !== '..', '检查点标识无效', 400, 'INVALID_CHECKPOINT_ID')
  const filePath = resolve(checkpointsDirOf(hostData), safe, 'latest.json')
  ensure(isInsideDir(checkpointsDirOf(hostData), filePath), '检查点路径无效', 400, 'INVALID_CHECKPOINT_PATH')
  return filePath
}

export function safeRemoveCaptureFile(hostData: string, filePath: string | undefined): boolean {
  if (!filePath || !isInsideCapturesDir(hostData, filePath)) return false
  try { rmSync(filePath, { force: true }); return true } catch { return false }
}

function parseCaptureMetadata(raw: unknown): CaptureMetadata | undefined {
  try {
    const p = JSON.parse(String(raw)) as Partial<CaptureMetadata> | null
    return p && typeof p === 'object' && typeof p.filePath === 'string' && typeof p.id === 'string' ? (p as CaptureMetadata) : undefined
  } catch { return undefined }
}

export function getCaptureRecord(store: Store, id: string): StoredCaptureRecord | undefined {
  const row = store.stmt('SELECT scope_stamp, owner, expires, snapshot_json FROM captures WHERE id = ?').get(id) as
    | { scope_stamp: string; owner: string; expires: number; snapshot_json: string }
    | undefined
  const snapshot = row ? parseCaptureMetadata(row.snapshot_json) : undefined
  return row && snapshot
    ? { snapshot, scope: String(row.scope_stamp), owner: String(row.owner), expires: Number(row.expires) }
    : undefined
}

async function writeAtomicJsonFile(filePath: string, snapshot: Snapshot): Promise<number> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = join(dir, `.tmp-${uid()}`)
  const payload = Buffer.from(JSON.stringify(snapshot), 'utf8')
  try {
    await writeFile(tempPath, payload, { flag: 'wx', mode: 0o600 })
    await rename(tempPath, filePath)
    return payload.byteLength
  } catch (err) {
    rmSync(tempPath, { force: true })
    throw err
  }
}

export async function writeSnapshotFile(hostData: string, snapshot: Snapshot): Promise<{ filePath: string; bytes: number }> {
  const filePath = join(capturesDirOf(hostData), `${uid()}.json`)
  return { filePath, bytes: await writeAtomicJsonFile(filePath, snapshot) }
}

export async function readStoredSnapshot(
  rootDir: string,
  filePath: string,
  expectedId: string,
  kind: 'capture' | 'checkpoint',
): Promise<Snapshot> {
  const label = kind === 'checkpoint' ? '检查点' : '移交'
  const prefix = kind === 'checkpoint' ? 'CHECKPOINT' : 'CAPTURE'
  ensure(isInsideDir(rootDir, filePath), `${label}快照文件路径无效`, 409, `${prefix}_INVALID_PATH`)
  let raw: string
  try { raw = await readFile(filePath, 'utf8') }
  catch { throw new Fault(`${label}快照文件已失效，请重新预览本次移交`, 409, `${prefix}_MISSING`) }
  try {
    const parsed = JSON.parse(raw) as Snapshot
    if (parsed && parsed.id === expectedId && parsed.manifest && Array.isArray(parsed.data)) return parsed
  } catch {}
  throw new Fault(`${label}快照文件已损坏，请重新预览本次移交`, 409, `${prefix}_CORRUPT`)
}

export async function saveCheckpoint(
  store: Store,
  hostData: string,
  topic: Topic,
  snapshot: Snapshot,
): Promise<CheckpointMetadata> {
  const filePath = checkpointFileOf(hostData, topic.id)
  const bytes = await writeAtomicJsonFile(filePath, snapshot)
  const meta: CheckpointMetadata = {
    id: snapshot.id, topicId: topic.id, project: topic.project, sourceNode: topic.node, sourceCwd: topic.cwd,
    manifest: snapshot.manifest, stateDigest: computeWorkspaceDigest(snapshot.manifest), filePath, bytes, checkpointAt: Date.now(),
  }
  store.putMeta(CHECKPOINT_NAMESPACE, topic.id, meta, topic.project)
  return meta
}

export function getValidCheckpoint(store: Store, hostData: string, topic: Topic): CheckpointMetadata | undefined {
  const meta = store.getMeta<CheckpointMetadata>(CHECKPOINT_NAMESPACE, topic.id)
  if (!meta || meta.sourceNode !== topic.node || meta.sourceCwd !== topic.cwd) return undefined
  return isInsideDir(checkpointsDirOf(hostData), meta.filePath) && existsSync(meta.filePath) ? meta : undefined
}

const copyMetaKey = (targetNode: string, originTopicId: string) => `${targetNode}:${originTopicId}`
export const findHandoffCopyForTarget = (store: Store, targetNode: string, originTopicId: string) =>
  store.getMeta<HandoffCopyProvenance>(HANDOFF_COPY_NAMESPACE, copyMetaKey(targetNode, originTopicId))
export const saveHandoffCopy = (store: Store, prov: HandoffCopyProvenance, projectId: string) =>
  store.putMeta(HANDOFF_COPY_NAMESPACE, copyMetaKey(prov.targetNode, prov.topicId), prov, projectId)

export function findHandoffCopyForSource(store: Store, topic: Topic): HandoffCopyProvenance | undefined {
  const rows = store
    .stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ?')
    .all(HANDOFF_COPY_NAMESPACE, topic.project) as Array<{ value_json: string }>
  let byWorkspace: HandoffCopyProvenance | undefined
  const topicWs = workspaceKey(topic.node, topic.cwd)
  for (const row of rows) {
    try {
      const prov = JSON.parse(row.value_json) as HandoffCopyProvenance
      if (prov.copyTopicId === topic.id) return prov
      if (prov.targetNode && prov.targetCwd && workspaceKey(prov.targetNode, prov.targetCwd) === topicWs) byWorkspace = prov
    } catch {}
  }
  return byWorkspace
}

export function pruneExpiredCaptures(
  store: Store,
  hostData: string,
  now = Date.now(),
): { removedRows: number; removedFiles: number } {
  const expiredRows = store
    .stmt('SELECT id, snapshot_json FROM captures WHERE expires <= ?')
    .all(now) as Array<{ id: string; snapshot_json: string }>

  const filesToDelete = new Set<string>()
  let removedRows = 0
  if (expiredRows.length > 0) {
    store.write(() => {
      for (const row of expiredRows) {
        const meta = parseCaptureMetadata(row.snapshot_json)
        if (meta?.filePath) filesToDelete.add(meta.filePath)
        store.removeCapture(String(row.id))
        removedRows++
      }
    })
  }

  let removedFiles = 0
  for (const filePath of filesToDelete) {
    if (safeRemoveCaptureFile(hostData, filePath)) removedFiles++
  }

  // Sweep orphaned files left behind by interrupted writes or crashed processes.
  const capturesDir = capturesDirOf(hostData)
  let entries: string[]
  try { entries = readdirSync(capturesDir) } catch { return { removedRows, removedFiles } }
  if (entries.length === 0) return { removedRows, removedFiles }

  const activeFiles = new Set<string>()
  const activeRows = store.stmt('SELECT snapshot_json FROM captures').all() as Array<{ snapshot_json: string }>
  for (const row of activeRows) {
    const meta = parseCaptureMetadata(row.snapshot_json)
    if (meta?.filePath) activeFiles.add(resolve(meta.filePath))
  }

  for (const name of entries) {
    const fullPath = resolve(capturesDir, name)
    if (activeFiles.has(fullPath)) continue
    let mtimeMs: number
    try { mtimeMs = statSync(fullPath).mtimeMs } catch { continue }
    const maxAge = name.startsWith('.tmp-') ? ORPHAN_TEMP_TTL_MS : CAPTURE_TTL_MS
    if (now - mtimeMs >= maxAge && safeRemoveCaptureFile(hostData, fullPath)) removedFiles++
  }

  return { removedRows, removedFiles }
}

export function ensureCaptureGcTimer(store: Store, hostData: string): void {
  if (gcTimers.has(store)) return
  const ref = new WeakRef(store)
  const timer = setInterval(() => {
    const liveStore = ref.deref()
    if (!liveStore) { clearInterval(timer); return }
    try { pruneExpiredCaptures(liveStore, hostData) }
    catch (err) { if (err instanceof Error && /not open|closed/i.test(err.message)) clearInterval(timer) }
  }, CAPTURE_GC_INTERVAL_MS)
  timer.unref()
  gcTimers.set(store, timer)
}

export function isAmbiguousTransferError(err: unknown): boolean {
  if (!(err instanceof Fault)) return false
  if (err.code === 'NODE_TIMEOUT' || err.status === 504) return true
  if (err.status === 503 && !err.code?.startsWith('MAINTENANCE_')) return true
  return false
}

export function mapTransfer(store: Store, row: TransferRow): TransferRecord {
  const meta = store.getMeta<TransferMeta>(TRANSFER_META_NAMESPACE, row.id) ?? {}
  const record: TransferRecord = {
    id: String(row.id), project: String(row.project_id), topic: String(row.topic_id),
    snapshotId: String(row.snapshot_id), node: String(row.node_id), cwd: String(row.cwd), state: row.state,
  }
  if (row.target_topic_id) record.target = String(row.target_topic_id)
  for (const key of [
    'driver', 'sourceNode', 'sourceCwd', 'bytes', 'targetPath', 'error', 'ambiguous', 'reused',
    'fromCheckpoint', 'checkpointAt', 'direction', 'createdAt', 'updatedAt',
    'reconciledAt', 'reconciledAction', 'reconciledReason',
  ] as const) {
    if (meta[key] !== undefined) (record as any)[key] = meta[key]
  }
  return record
}

export function getTransferRow(store: Store, id: string): TransferRow | undefined {
  return store.stmt('SELECT * FROM transfers WHERE id = ?').get(id) as TransferRow | undefined
}

export function listTransfers(
  store: Store,
  filters: { project?: string; topic?: string; state?: string; limit?: number } = {},
): TransferRecord[] {
  const conditions: string[] = []
  const params: Array<string | number> = []
  if (filters.project) { conditions.push('project_id = ?'); params.push(filters.project) }
  if (filters.topic) { conditions.push('topic_id = ?'); params.push(filters.topic) }
  if (filters.state) { conditions.push('state = ?'); params.push(filters.state) }
  const limit = Math.max(1, Math.min(200, filters.limit ?? 100))
  params.push(limit)
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')} ` : ''
  const rows = store.stmt(`SELECT * FROM transfers ${where}ORDER BY rowid DESC LIMIT ?`).all(...params) as TransferRow[]
  return rows.map((row) => mapTransfer(store, row))
}

export function saveTransferState(
  store: Store,
  row: {
    id: string; project: string; topic: string; snapshotId: string
    node: string; cwd: string; state: TransferState; target?: string
  },
  metaPatch: TransferMeta,
): TransferRecord {
  const existingMeta = store.getMeta<TransferMeta>(TRANSFER_META_NAMESPACE, row.id) ?? {}
  const mergedMeta: TransferMeta = { ...existingMeta, ...metaPatch }
  store.putTransfer(row)
  store.putMeta(TRANSFER_META_NAMESPACE, row.id, mergedMeta, row.project)
  return mapTransfer(store, {
    id: row.id, project_id: row.project, topic_id: row.topic, snapshot_id: row.snapshotId,
    node_id: row.node, cwd: row.cwd, state: row.state, target_topic_id: row.target ?? null,
  })
}
