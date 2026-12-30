import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import type { Request, Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'
import {
  classifyWithheld,
  computeWorkspaceDigest,
  type ActivityResult,
  type Manifest,
  type PrepareSnapshot,
  type Snapshot,
  type WorkspaceStatus,
} from './transfer/index.ts'

export const CAPTURE_TTL_MS = 15 * 60_000
const CAPTURE_GC_INTERVAL_MS = 5 * 60_000
const ORPHAN_TEMP_TTL_MS = 5 * 60_000
const TRANSFER_META_NAMESPACE = 'transfer-meta'
const CHECKPOINT_NAMESPACE = 'checkpoint'
const HANDOFF_COPY_NAMESPACE = 'handoff-copy'
const HANDOFF_PATHS = new Set([
  '/api/activity',
  '/api/capture',
  '/api/prepare',
  '/api/checkpoint',
  '/api/handback',
  '/api/transfers',
  '/api/transfer/reconcile',
])

export type CaptureMetadata = {
  id: string
  project: string
  topic: string
  sourceNode: string
  sourceCwd: string
  manifest: Manifest
  filePath: string
  bytes: number
  createdAt: number
  expiresAt: number
  fromCheckpoint?: boolean
  checkpointAt?: number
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

type StoredCaptureRecord = {
  snapshot: CaptureMetadata
  scope: string
  owner: string
  expires: number
}

export type TransferState = 'unconfirmed' | 'verified' | 'failed' | 'cancelled'

type TransferRow = {
  id: string
  project_id: string
  topic_id: string
  snapshot_id: string
  node_id: string
  cwd: string
  state: TransferState
  target_topic_id: string | null
}

type TransferMeta = {
  driver?: string
  sourceNode?: string
  sourceCwd?: string
  bytes?: number
  targetPath?: string
  error?: string
  ambiguous?: boolean
  reused?: boolean
  fromCheckpoint?: boolean
  checkpointAt?: number
  direction?: 'forward' | 'handback'
  createdAt?: number
  updatedAt?: number
  reconciledAt?: number
  reconciledAction?: string
  reconciledReason?: string
}

export type TransferRecord = {
  id: string
  project: string
  topic: string
  snapshotId: string
  node: string
  cwd: string
  state: TransferState
  target?: string
  driver?: string
  sourceNode?: string
  sourceCwd?: string
  bytes?: number
  targetPath?: string
  error?: string
  ambiguous?: boolean
  reused?: boolean
  fromCheckpoint?: boolean
  checkpointAt?: number
  direction?: 'forward' | 'handback'
  createdAt?: number
  updatedAt?: number
  reconciledAt?: number
  reconciledAction?: string
  reconciledReason?: string
}

export type TransferReconcileProbe = {
  online: boolean
  cwd?: string
  candidateFolders: string[]
  error?: string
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

const stamp = (topic: Topic) =>
  JSON.stringify([topic.id, topic.node, topic.driver, topic.cwd, topic.thread, topic.project])

function workspaceKey(node: string, cwd: string): string {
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

async function withWorkspaceFence<T>(hub: Hub, targets: Array<{ node: string; cwd: string }>, fn: () => Promise<T>): Promise<T> {
  const set = getFenceSet(hub)
  const byKey = new Map<string, { node: string; cwd: string }>()
  for (const t of targets) if (t.node && t.cwd) byKey.set(workspaceKey(t.node, t.cwd), t)
  const ordered = [...byKey.keys()].sort()
  for (const key of ordered) {
    const t = byKey.get(key)!
    ensure(!set.has(key) && !hasInflightOnWorkspace(hub.store, t.node, t.cwd),
      '工作区正忙，存在并发移交或进行中的任务 (WORKSPACE_BUSY)', 409, 'WORKSPACE_BUSY')
  }
  for (const key of ordered) set.add(key)
  try { return await fn() } finally { for (const key of ordered) set.delete(key) }
}

const capturesDirOf = (hostData: string) => resolve(hostData, 'captures')
const checkpointsDirOf = (hostData: string) => resolve(hostData, 'checkpoints')
const isInsideDir = (root: string, filePath: string) => { const t = resolve(filePath); return t !== root && inside(root, t) }
const isInsideCapturesDir = (hostData: string, filePath: string) => isInsideDir(capturesDirOf(hostData), filePath)

function checkpointFileOf(hostData: string, topicId: string): string {
  const safe = required(topicId, '话题', 256)
  ensure(!/[\\/]/.test(safe) && safe !== '.' && safe !== '..', '检查点标识无效', 400, 'INVALID_CHECKPOINT_ID')
  const filePath = resolve(checkpointsDirOf(hostData), safe, 'latest.json')
  ensure(isInsideDir(checkpointsDirOf(hostData), filePath), '检查点路径无效', 400, 'INVALID_CHECKPOINT_PATH')
  return filePath
}

function safeRemoveCaptureFile(hostData: string, filePath: string | undefined): boolean {
  if (!filePath || !isInsideCapturesDir(hostData, filePath)) return false
  try { rmSync(filePath, { force: true }); return true } catch { return false }
}

function parseCaptureMetadata(raw: unknown): CaptureMetadata | undefined {
  try {
    const p = JSON.parse(String(raw)) as Partial<CaptureMetadata> | null
    return p && typeof p === 'object' && typeof p.filePath === 'string' && typeof p.id === 'string' ? (p as CaptureMetadata) : undefined
  } catch { return undefined }
}

function getCaptureRecord(store: Store, id: string): StoredCaptureRecord | undefined {
  const row = store.stmt('SELECT scope_stamp, owner, expires, snapshot_json FROM captures WHERE id = ?').get(id) as
    | { scope_stamp: string; owner: string; expires: number; snapshot_json: string }
    | undefined
  const snapshot = row ? parseCaptureMetadata(row.snapshot_json) : undefined
  return row && snapshot ? { snapshot, scope: String(row.scope_stamp), owner: String(row.owner), expires: Number(row.expires) } : undefined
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

async function writeSnapshotFile(hostData: string, snapshot: Snapshot): Promise<{ filePath: string; bytes: number }> {
  const filePath = join(capturesDirOf(hostData), `${uid()}.json`)
  return { filePath, bytes: await writeAtomicJsonFile(filePath, snapshot) }
}

async function readStoredSnapshot(rootDir: string, filePath: string, expectedId: string, kind: 'capture' | 'checkpoint'): Promise<Snapshot> {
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

async function saveCheckpoint(store: Store, hostData: string, topic: Topic, snapshot: Snapshot): Promise<CheckpointMetadata> {
  const filePath = checkpointFileOf(hostData, topic.id)
  const bytes = await writeAtomicJsonFile(filePath, snapshot)
  const meta: CheckpointMetadata = {
    id: snapshot.id, topicId: topic.id, project: topic.project, sourceNode: topic.node, sourceCwd: topic.cwd,
    manifest: snapshot.manifest, stateDigest: computeWorkspaceDigest(snapshot.manifest), filePath, bytes, checkpointAt: Date.now(),
  }
  store.putMeta(CHECKPOINT_NAMESPACE, topic.id, meta, topic.project)
  return meta
}

function getValidCheckpoint(store: Store, hostData: string, topic: Topic): CheckpointMetadata | undefined {
  const meta = store.getMeta<CheckpointMetadata>(CHECKPOINT_NAMESPACE, topic.id)
  if (!meta || meta.sourceNode !== topic.node || meta.sourceCwd !== topic.cwd) return undefined
  return isInsideDir(checkpointsDirOf(hostData), meta.filePath) && existsSync(meta.filePath) ? meta : undefined
}

const copyMetaKey = (targetNode: string, originTopicId: string) => `${targetNode}:${originTopicId}`
const findHandoffCopyForTarget = (store: Store, targetNode: string, originTopicId: string) =>
  store.getMeta<HandoffCopyProvenance>(HANDOFF_COPY_NAMESPACE, copyMetaKey(targetNode, originTopicId))
const saveHandoffCopy = (store: Store, prov: HandoffCopyProvenance, projectId: string) =>
  store.putMeta(HANDOFF_COPY_NAMESPACE, copyMetaKey(prov.targetNode, prov.topicId), prov, projectId)

function findHandoffCopyForSource(store: Store, topic: Topic): HandoffCopyProvenance | undefined {
  const rows = store.stmt('SELECT value_json FROM meta_kv WHERE namespace = ? AND scope = ?')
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
  try {
    entries = readdirSync(capturesDir)
  } catch {
    return { removedRows, removedFiles }
  }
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
    try {
      mtimeMs = statSync(fullPath).mtimeMs
    } catch {
      continue
    }
    const maxAge = name.startsWith('.tmp-') ? ORPHAN_TEMP_TTL_MS : CAPTURE_TTL_MS
    if (now - mtimeMs >= maxAge && safeRemoveCaptureFile(hostData, fullPath)) {
      removedFiles++
    }
  }

  return { removedRows, removedFiles }
}

function ensureCaptureGcTimer(store: Store, hostData: string): void {
  if (gcTimers.has(store)) return
  const ref = new WeakRef(store)
  const timer = setInterval(() => {
    const liveStore = ref.deref()
    if (!liveStore) {
      clearInterval(timer)
      return
    }
    try {
      pruneExpiredCaptures(liveStore, hostData)
    } catch (err) {
      if (err instanceof Error && /not open|closed/i.test(err.message)) {
        clearInterval(timer)
      }
    }
  }, CAPTURE_GC_INTERVAL_MS)
  timer.unref()
  gcTimers.set(store, timer)
}

function isAmbiguousTransferError(err: unknown): boolean {
  if (!(err instanceof Fault)) return false
  if (err.code === 'NODE_TIMEOUT' || err.status === 504) return true
  if (err.status === 503 && !err.code?.startsWith('MAINTENANCE_')) return true
  return false
}

function mapTransfer(store: Store, row: TransferRow): TransferRecord {
  const meta = store.getMeta<TransferMeta>(TRANSFER_META_NAMESPACE, row.id) ?? {}
  const record: TransferRecord = {
    id: String(row.id),
    project: String(row.project_id),
    topic: String(row.topic_id),
    snapshotId: String(row.snapshot_id),
    node: String(row.node_id),
    cwd: String(row.cwd),
    state: row.state,
  }
  if (row.target_topic_id) record.target = String(row.target_topic_id)
  for (const key of [
    'driver',
    'sourceNode',
    'sourceCwd',
    'bytes',
    'targetPath',
    'error',
    'ambiguous',
    'reused',
    'fromCheckpoint',
    'checkpointAt',
    'direction',
    'createdAt',
    'updatedAt',
    'reconciledAt',
    'reconciledAction',
    'reconciledReason',
  ] as const) {
    if (meta[key] !== undefined) (record as any)[key] = meta[key]
  }
  return record
}

function getTransferRow(store: Store, id: string): TransferRow | undefined {
  return store.stmt('SELECT * FROM transfers WHERE id = ?').get(id) as TransferRow | undefined
}

export function listTransfers(
  store: Store,
  filters: { project?: string; topic?: string; state?: string; limit?: number } = {},
): TransferRecord[] {
  const conditions: string[] = []
  const params: Array<string | number> = []
  if (filters.project) {
    conditions.push('project_id = ?')
    params.push(filters.project)
  }
  if (filters.topic) {
    conditions.push('topic_id = ?')
    params.push(filters.topic)
  }
  if (filters.state) {
    conditions.push('state = ?')
    params.push(filters.state)
  }
  const limit = Math.max(1, Math.min(200, filters.limit ?? 100))
  params.push(limit)
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')} ` : ''
  const rows = store
    .stmt(`SELECT * FROM transfers ${where}ORDER BY rowid DESC LIMIT ?`)
    .all(...params) as TransferRow[]
  return rows.map((row) => mapTransfer(store, row))
}

function saveTransferState(
  store: Store,
  row: {
    id: string
    project: string
    topic: string
    snapshotId: string
    node: string
    cwd: string
    state: TransferState
    target?: string
  },
  metaPatch: TransferMeta,
): TransferRecord {
  const existingMeta = store.getMeta<TransferMeta>(TRANSFER_META_NAMESPACE, row.id) ?? {}
  const mergedMeta: TransferMeta = { ...existingMeta, ...metaPatch }
  store.putTransfer(row)
  store.putMeta(TRANSFER_META_NAMESPACE, row.id, mergedMeta, row.project)
  return mapTransfer(store, {
    id: row.id,
    project_id: row.project,
    topic_id: row.topic,
    snapshot_id: row.snapshotId,
    node_id: row.node,
    cwd: row.cwd,
    state: row.state,
    target_topic_id: row.target ?? null,
  })
}

async function handleReconcile(req: Request): Promise<TransferRecord & { probe?: TransferReconcileProbe }> {
  const { method, body, store, hub } = req
  ensure(method === 'POST', '请确认操作', 405)
  const id = required(body?.id, '移交记录编号', 512)
  const rawAction = body?.action === undefined ? 'check' : required(body.action, '对账操作', 32)
  ensure(
    rawAction === 'check' || rawAction === 'fail' || rawAction === 'cancel',
    '不支持的对账操作，请使用 check、fail 或 cancel',
    400,
    'INVALID_RECONCILE_ACTION',
  )
  const reason =
    body?.reason !== undefined && body.reason !== ''
      ? required(body.reason, '对账说明', 500)
      : undefined

  const existing = getTransferRow(store, id)
  ensure(existing, '移交记录不存在', 404, 'TRANSFER_NOT_FOUND')
  ensure(existing.state === 'unconfirmed', '该移交记录已处理', 409, 'TRANSFER_ALREADY_RESOLVED')

  if (rawAction === 'fail' || rawAction === 'cancel') {
    const nextState: TransferState = rawAction === 'fail' ? 'failed' : 'cancelled'
    const now = Date.now()
    return store.write(() => {
      const latest = getTransferRow(store, id)
      ensure(latest && latest.state === 'unconfirmed', '该移交记录已处理', 409, 'TRANSFER_ALREADY_RESOLVED')
      const updated = saveTransferState(
        store,
        {
          id: latest.id,
          project: latest.project_id,
          topic: latest.topic_id,
          snapshotId: latest.snapshot_id,
          node: latest.node_id,
          cwd: latest.cwd,
          state: nextState,
          target: latest.target_topic_id ?? undefined,
        },
        {
          updatedAt: now,
          reconciledAt: now,
          reconciledAction: rawAction,
          reconciledReason: reason ?? (rawAction === 'cancel' ? '操作员已取消未确认移交' : '操作员已标记移交失败'),
          ambiguous: false,
        },
      )
      hub.changed()
      return updated
    })
  }

  // action === 'check': inspect target node landing folder without modifying target filesystem.
  if (!hub.live.has(existing.node_id)) {
    return {
      ...mapTransfer(store, existing),
      probe: {
        online: false,
        candidateFolders: [],
        error: '目标节点当前离线，可等待上线后查询或直接标记取消/失败。',
      },
    }
  }

  try {
    const listing = (await hub.query(existing.node_id, 'directories', existing.cwd)) as {
      path?: string
      folders?: string[]
    }
    const candidateFolders = Array.isArray(listing?.folders)
      ? listing.folders.filter((name) => typeof name === 'string' && name.startsWith('tycho-'))
      : []

    if (candidateFolders.length === 0) {
      const now = Date.now()
      const updated = store.write(() => {
        const latest = getTransferRow(store, id)
        ensure(latest, '移交记录不存在', 404, 'TRANSFER_NOT_FOUND')
        if (latest.state !== 'unconfirmed') return mapTransfer(store, latest)
        const resolved = saveTransferState(
          store,
          {
            id: latest.id,
            project: latest.project_id,
            topic: latest.topic_id,
            snapshotId: latest.snapshot_id,
            node: latest.node_id,
            cwd: latest.cwd,
            state: 'failed',
            target: latest.target_topic_id ?? undefined,
          },
          {
            updatedAt: now,
            reconciledAt: now,
            reconciledAction: 'check',
            reconciledReason: reason ?? '目标目录未发现移交副本',
            ambiguous: false,
          },
        )
        hub.changed()
        return resolved
      })
      return { ...updated, probe: { online: true, cwd: listing?.path ?? existing.cwd, candidateFolders: [] } }
    }

    const refreshed = store.write(() => {
      const latest = getTransferRow(store, id)
      ensure(latest, '移交记录不存在', 404, 'TRANSFER_NOT_FOUND')
      return saveTransferState(
        store,
        {
          id: latest.id,
          project: latest.project_id,
          topic: latest.topic_id,
          snapshotId: latest.snapshot_id,
          node: latest.node_id,
          cwd: latest.cwd,
          state: latest.state,
          target: latest.target_topic_id ?? undefined,
        },
        { updatedAt: Date.now() },
      )
    })
    return { ...refreshed, probe: { online: true, cwd: listing?.path ?? existing.cwd, candidateFolders } }
  } catch (err) {
    const latest = getTransferRow(store, id)
    return {
      ...(latest ? mapTransfer(store, latest) : mapTransfer(store, existing)),
      probe: {
        online: hub.live.has(existing.node_id),
        candidateFolders: [],
        error: err instanceof Error ? err.message : String(err),
      },
    }
  }
}

export class Handoff {
  hub: Hub
  store: Store
  data: string

  constructor(hub: Hub, data: string) {
    this.hub = hub
    this.store = hub.store
    this.data = data
  }

  private resolveTopic(topicId: string, requireChat = true) {
    const key = required(topicId, '话题')
    const topic = this.store.needTopic(key)
    const project = this.store.needProject(topic.project)
    this.hub.allowed(project, topic.node, { requireChat })
    return { key, topic, project }
  }

  private validateRequestedFiles(files: string[]): void {
    ensure(Array.isArray(files) && files.every((item) => typeof item === 'string'), '请选择文件')
    for (const file of files) {
      ensure(!classifyWithheld(file)?.hardBlocked, `禁止传输受保护的密钥或敏感文件：${file}`, 403, 'PROTECTED_FILE_BLOCKED')
    }
  }

  private async captureOrCheckpoint(
    topic: Topic,
    files: string[],
    useCheckpoint = true,
  ): Promise<{ snapshot: Snapshot; fromCheckpoint: boolean; checkpointAt?: number }> {
    this.validateRequestedFiles(files)
    if (!this.hub.live.has(topic.node)) {
      ensure(useCheckpoint !== false, '目标机器离线', 409, 'NODE_OFFLINE')
      const cp = getValidCheckpoint(this.store, this.data, topic)
      ensure(cp, '源机器离线且没有可用的已确认检查点', 409, 'CHECKPOINT_UNAVAILABLE')
      const snapshot = await readStoredSnapshot(checkpointsDirOf(this.data), cp.filePath, cp.id, 'checkpoint')
      return { snapshot, fromCheckpoint: true, checkpointAt: cp.checkpointAt }
    }
    const snapshot: Snapshot = await this.hub.query(topic.node, 'capture', JSON.stringify({ cwd: topic.cwd, files }))
    ensure(stamp(this.store.needTopic(topic.id)) === stamp(topic), '源话题已更改', 409)
    await saveCheckpoint(this.store, this.data, topic, snapshot)
    return { snapshot, fromCheckpoint: false }
  }

  private recordTransferError(
    row: { id: string; project: string; topic: string; snapshotId: string; node: string; cwd: string },
    err: unknown,
    direction: 'forward' | 'handback',
  ): void {
    const error = err instanceof Error ? err.message : String(err)
    const ambiguous = isAmbiguousTransferError(err)
    this.store.write(() => {
      saveTransferState(
        this.store,
        { ...row, state: ambiguous ? 'unconfirmed' : 'failed' },
        { updatedAt: Date.now(), error, ambiguous, direction },
      )
      this.hub.changed()
    })
  }

  async workspaceStatus(topicId: string, opts: { requireChat?: boolean } = {}): Promise<WorkspaceStatusView> {
    const { topic } = this.resolveTopic(topicId, opts.requireChat ?? false)
    const cp = getValidCheckpoint(this.store, this.data, topic)
    const checkpoint = cp ? { id: cp.id, checkpointAt: cp.checkpointAt, bytes: cp.bytes } : null
    const busy = isWorkspaceBusy(this.hub, topic.node, topic.cwd)

    if (!this.hub.live.has(topic.node)) {
      const m = cp?.manifest
      return {
        topic: topic.id, node: topic.node, cwd: topic.cwd, online: false, busy, fromCheckpoint: Boolean(cp), checkpoint,
        branch: m?.branch ?? null, head: m?.head ?? '', detached: m ? m.branch === null : false,
        staged: m ? m.index.map((e) => e.path) : [],
        unstaged: m ? m.work.filter((e) => !m.files.includes(e.path)).map((e) => e.path) : [],
        untracked: m ? [...m.files] : [], withheld: m?.withheld ?? [],
        clean: m ? m.staged === 0 && m.unstaged === 0 && m.files.length === 0 : false,
        digest: cp?.stateDigest ?? '',
      }
    }

    const act = (await this.hub.query(topic.node, 'activity', JSON.stringify({ cwd: topic.cwd }))) as ActivityResult
    return {
      topic: topic.id, node: topic.node, cwd: topic.cwd, online: true, busy, checkpoint,
      branch: act.branch, head: act.head, detached: act.detached,
      staged: act.staged, unstaged: act.unstaged, untracked: act.untracked,
      withheld: act.withheld, clean: act.clean, digest: act.digest,
    }
  }

  getCheckpoint(topicId: string, opts: { requireChat?: boolean } = {}) {
    const { topic } = this.resolveTopic(topicId, opts.requireChat ?? false)
    const meta = getValidCheckpoint(this.store, this.data, topic)
    return meta ? { exists: true as const, ...meta, checkpoint: meta } : { exists: false as const, topic: topic.id, checkpoint: null }
  }

  async checkpoint(topicId: string, opts: { files?: string[]; requireChat?: boolean } = {}): Promise<CheckpointMetadata> {
    const { key, topic } = this.resolveTopic(topicId, opts.requireChat ?? true)
    const files = opts.files ?? []
    this.validateRequestedFiles(files)
    ensure(this.hub.live.has(topic.node), '目标机器离线', 409, 'NODE_OFFLINE')
    return withWorkspaceFence(this.hub, [{ node: topic.node, cwd: topic.cwd }], async () => {
      const snapshot: Snapshot = await this.hub.query(topic.node, 'capture', JSON.stringify({ cwd: topic.cwd, files }))
      ensure(stamp(this.store.needTopic(key)) === stamp(topic), '源话题已更改', 409)
      return saveCheckpoint(this.store, this.data, topic, snapshot)
    })
  }

  async checkpointWorkspace(topicId: string, opts: { files?: string[]; requireChat?: boolean } = {}): Promise<CheckpointMetadata> {
    return this.checkpoint(topicId, { ...opts, requireChat: opts.requireChat ?? false })
  }

  async capture(
    topicId: string,
    opts: { login?: string; files?: string[]; useCheckpoint?: boolean; requireChat?: boolean } = {},
  ): Promise<{ id: string; manifest: Manifest; fromCheckpoint?: boolean; checkpointAt?: number }> {
    const { key, topic } = this.resolveTopic(topicId, opts.requireChat ?? true)
    const login = opts.login ?? 'mcp'
    const files = opts.files ?? []
    ensure(Array.isArray(files) && files.every((item) => typeof item === 'string'), '请选择文件')
    ensureCaptureGcTimer(this.store, this.data)
    pruneExpiredCaptures(this.store, this.data)

    return withWorkspaceFence(this.hub, [{ node: topic.node, cwd: topic.cwd }], async () => {
      const { snapshot, fromCheckpoint, checkpointAt } = await this.captureOrCheckpoint(topic, files, opts.useCheckpoint)
      const recordId = JSON.stringify([key, snapshot.id])
      const createdAt = Date.now(), expiresAt = createdAt + CAPTURE_TTL_MS
      const { filePath, bytes } = await writeSnapshotFile(this.data, snapshot)
      const metadata: CaptureMetadata = {
        id: snapshot.id, project: topic.project, topic: key, sourceNode: topic.node, sourceCwd: topic.cwd,
        manifest: snapshot.manifest, filePath, bytes, createdAt, expiresAt,
        ...(fromCheckpoint ? { fromCheckpoint: true, checkpointAt } : {}),
      }

      let previousFilePath: string | undefined
      try {
        this.store.write(() => {
          previousFilePath = getCaptureRecord(this.store, recordId)?.snapshot.filePath
          this.store.putCapture(recordId, key, snapshot.id, {
            snapshot: metadata, scope: stamp(topic), owner: login, expires: expiresAt,
          })
        })
      } catch (err) {
        safeRemoveCaptureFile(this.data, filePath)
        throw err
      }
      if (previousFilePath && resolve(previousFilePath) !== resolve(filePath)) {
        safeRemoveCaptureFile(this.data, previousFilePath)
      }
      return { id: snapshot.id, manifest: snapshot.manifest, ...(fromCheckpoint ? { fromCheckpoint: true, checkpointAt } : {}) }
    })
  }

  async prepare(input: PrepareInput): Promise<PrepareResult> {
    const requireChat = input.requireChat ?? true
    const { key, topic, project } = this.resolveTopic(input.topic, requireChat)
    const login = input.login ?? 'mcp'
    const node = required(input.node), driver = required(input.driver), cwd = required(input.cwd)
    const requestedId = input.id !== undefined ? required(input.id) : undefined
    ensureCaptureGcTimer(this.store, this.data)

    const now = Date.now()
    const captureKey = requestedId ? JSON.stringify([key, requestedId]) : undefined
    const saved = captureKey ? getCaptureRecord(this.store, captureKey) : undefined
    pruneExpiredCaptures(this.store, this.data, now)

    const captureValid = Boolean(saved && saved.owner === login && saved.scope === stamp(topic) && saved.expires > now)
    let snapshotId: string, sourceFilePath: string, sourceBytes: number
    let usingDirectCheckpoint = false, fromCheckpoint = false, checkpointAt: number | undefined

    if (captureValid && saved) {
      snapshotId = saved.snapshot.id; sourceFilePath = saved.snapshot.filePath; sourceBytes = saved.snapshot.bytes
      fromCheckpoint = Boolean(saved.snapshot.fromCheckpoint); checkpointAt = saved.snapshot.checkpointAt
    } else if (input.useCheckpoint === true || (!this.hub.live.has(topic.node) && input.useCheckpoint !== false)) {
      const cp = getValidCheckpoint(this.store, this.data, topic)
      ensure(cp, '源机器离线且没有可用的已确认检查点', 409, 'CHECKPOINT_UNAVAILABLE')
      if (requestedId) ensure(cp.id === requestedId, '请先重新预览本次移交', 409, 'CAPTURE_EXPIRED')
      snapshotId = cp.id; sourceFilePath = cp.filePath; sourceBytes = cp.bytes
      usingDirectCheckpoint = true; fromCheckpoint = true; checkpointAt = cp.checkpointAt
    } else {
      ensure(saved, '记录不存在', 404, 'NOT_FOUND')
      ensure(false, '请先重新预览本次移交', 409, 'CAPTURE_EXPIRED')
    }

    ensure(node !== topic.node, '跨机移交需要另一台已登记机器')
    const machine = this.store.needMachine(node)
    this.hub.allowed(project, node, { requireChat })
    ensure(machine.folders.includes(cwd) && machine.drivers.some((d) => d.id === driver), '目标环境已变化')
    ensure(this.hub.live.has(node), '目标节点离线', 409, 'NODE_OFFLINE')

    const existingCopy = input.reuseCopy === false ? undefined : findHandoffCopyForTarget(this.store, node, key)
    const canProbeReuse = Boolean(
      existingCopy && existingCopy.targetNode === node && machine.folders.includes(existingCopy.targetCwd) &&
        (existingCopy.targetCwd === cwd || inside(cwd, existingCopy.targetCwd)),
    )
    const fenceTargets = [
      { node: topic.node, cwd: topic.cwd },
      { node, cwd },
      ...(canProbeReuse && existingCopy ? [{ node, cwd: existingCopy.targetCwd }] : []),
    ]

    return withWorkspaceFence(this.hub, fenceTargets, async () => {
      const originNode = topic.node, originCwd = topic.cwd, originDriver = topic.driver
      const transferId = uid(), startedAt = Date.now()
      const baseRow = { id: transferId, project: topic.project, topic: key, snapshotId, node, cwd }

      this.store.write(() => {
        if (!usingDirectCheckpoint && captureKey) {
          ensure(getCaptureRecord(this.store, captureKey), '记录不存在', 404, 'NOT_FOUND')
          this.store.removeCapture(captureKey)
        }
        saveTransferState(this.store, { ...baseRow, state: 'unconfirmed' }, {
          driver, sourceNode: originNode, sourceCwd: originCwd, bytes: sourceBytes,
          fromCheckpoint, checkpointAt, direction: 'forward', createdAt: startedAt, updatedAt: startedAt,
        })
        this.hub.changed()
      })

      try {
        const snapshot = await readStoredSnapshot(
          usingDirectCheckpoint ? checkpointsDirOf(this.data) : capturesDirOf(this.data),
          sourceFilePath, snapshotId, usingDirectCheckpoint ? 'checkpoint' : 'capture',
        )
        const stateDigest = computeWorkspaceDigest(snapshot.manifest)
        let result: { path: string; id: string } | undefined
        let reused = false

        if (canProbeReuse && existingCopy) {
          const probe = (await this.hub.query(node, 'activity', JSON.stringify({ cwd: existingCopy.targetCwd })).catch(() => null)) as ActivityResult | null
          if (probe) {
            if (probe.digest === stateDigest) {
              result = { path: existingCopy.targetCwd, id: snapshotId }; reused = true
            } else if (probe.clean || probe.digest === existingCopy.snapshotHash) {
              const reusePayload: PrepareSnapshot = {
                ...snapshot, inPlace: 'reuse', targetPath: existingCopy.targetCwd, baseDigest: existingCopy.snapshotHash,
              }
              try {
                result = await this.hub.query(node, 'prepare', JSON.stringify({ cwd, snapshot: reusePayload, id: snapshotId }))
                reused = true
              } catch (reuseErr) {
                if (!(reuseErr instanceof Fault && reuseErr.code === 'TARGET_DIRTY')) throw reuseErr
              }
            }
          }
        }
        if (!result) result = await this.hub.query(node, 'prepare', JSON.stringify({ cwd, snapshot, id: snapshotId }))
        ensure(result && result.id === snapshotId && typeof result.path === 'string', '节点未确认相同副本', 409, 'TRANSFER_UNVERIFIED')

        const deliveredPath = result.path
        return this.store.write(() => {
          ensure(stamp(this.store.needTopic(key)) === stamp(topic), '源话题已更改', 409)
          const current = this.store.needMachine(node)
          if (!current.folders.includes(deliveredPath)) current.folders.push(deliveredPath)
          this.store.putMachine(current)

          let next: Topic
          if (input.switchTopic) {
            next = this.hub.topic({ id: topic.id, node, cwd: deliveredPath, driver, thread: '' })
          } else {
            const reusableTopic = reused && existingCopy?.copyTopicId ? this.store.getTopic(existingCopy.copyTopicId) : undefined
            const canReuseTopic = Boolean(
              reusableTopic && !reusableTopic.archived && reusableTopic.project === topic.project &&
                reusableTopic.node === node && reusableTopic.cwd === deliveredPath,
            )
            if (canReuseTopic && reusableTopic) {
              next = reusableTopic.driver === driver ? reusableTopic : this.hub.topic({ id: reusableTopic.id, node, cwd: deliveredPath, driver, thread: '' })
            } else {
              next = this.hub.topic({
                project: topic.project, from: topic.id, node, cwd: deliveredPath, driver,
                name: `${topic.name} · 副本`, settings: {},
              })
            }
          }

          const nowMs = Date.now()
          saveHandoffCopy(this.store, {
            topicId: topic.id, copyTopicId: next.id, originNode, originCwd, originDriver,
            targetNode: node, targetCwd: deliveredPath, targetDriver: driver, snapshotId, snapshotHash: stateDigest,
            createdAt: existingCopy?.targetCwd === deliveredPath ? existingCopy.createdAt : nowMs, updatedAt: nowMs,
          }, topic.project)
          saveTransferState(this.store, { ...baseRow, state: 'verified', target: next.id }, {
            updatedAt: nowMs, targetPath: deliveredPath, reused, fromCheckpoint, checkpointAt, ambiguous: false,
          })
          this.hub.record(next.id, {
            type: 'status', state: 'ready',
            text: reused ? '已复用目标工作区副本。原始话题和原生会话仍保留在原处。' : '已接收工作区副本。原始话题和原生会话仍保留在原处。',
          })
          return { ...next, reused, ...(fromCheckpoint ? { fromCheckpoint: true, checkpointAt } : {}) }
        })
      } catch (err) {
        this.recordTransferError(baseRow, err, 'forward')
        throw err
      } finally {
        if (!usingDirectCheckpoint) safeRemoveCaptureFile(this.data, sourceFilePath)
      }
    })
  }

  async copyWorkspace(input: CopyWorkspaceInput): Promise<PrepareResult> {
    const login = input.login ?? 'mcp', requireChat = input.requireChat ?? false
    if (input.id) return this.prepare({ ...input, login, requireChat })
    const captured = await this.capture(input.topic, { login, files: input.files, useCheckpoint: input.useCheckpoint, requireChat })
    return this.prepare({ ...input, id: captured.id, login, requireChat })
  }

  async handback(input: HandbackInput): Promise<HandbackResult> {
    const requireChat = input.requireChat ?? true
    const { key, topic: sourceTopic, project } = this.resolveTopic(input.topic, requireChat)
    const files = input.files ?? []
    ensure(Array.isArray(files) && files.every((item) => typeof item === 'string'), '请选择文件')

    const prov = findHandoffCopyForSource(this.store, sourceTopic)
    const originTopic = prov ? this.store.getTopic(prov.topicId) : sourceTopic.from ? this.store.getTopic(sourceTopic.from) : undefined
    const destNode = required(input.node ?? prov?.originNode ?? originTopic?.node, '原目标机器')
    const destCwd = required(input.cwd ?? prov?.originCwd ?? originTopic?.cwd, '原目标目录', 4000)
    const destDriver = required(input.driver ?? originTopic?.driver ?? prov?.originDriver ?? sourceTopic.driver, '工具')
    const stagingCwd = input.stagingCwd !== undefined ? required(input.stagingCwd, '暂存目录', 4000) : undefined

    ensure(destNode !== sourceTopic.node, '跨机回传需要另一台已登记机器')
    const destMachine = this.store.needMachine(destNode)
    this.hub.allowed(project, destNode, { requireChat })
    ensure(destMachine.folders.includes(destCwd) && destMachine.drivers.some((d) => d.id === destDriver), '目标环境已变化')
    if (stagingCwd) ensure(destMachine.folders.includes(stagingCwd), '暂存目录未登记')
    ensure(this.hub.live.has(destNode), '目标节点离线', 409, 'NODE_OFFLINE')

    const fenceTargets = [
      { node: sourceTopic.node, cwd: sourceTopic.cwd },
      { node: destNode, cwd: destCwd },
      ...(stagingCwd ? [{ node: destNode, cwd: stagingCwd }] : []),
    ]

    return withWorkspaceFence(this.hub, fenceTargets, async () => {
      const { snapshot, fromCheckpoint, checkpointAt } = await this.captureOrCheckpoint(sourceTopic, files, input.useCheckpoint)
      const newDigest = computeWorkspaceDigest(snapshot.manifest)
      const transferId = uid(), startedAt = Date.now()
      const baseRow = { id: transferId, project: sourceTopic.project, topic: key, snapshotId: snapshot.id, node: destNode, cwd: destCwd }

      this.store.write(() => {
        saveTransferState(this.store, { ...baseRow, state: 'unconfirmed' }, {
          driver: destDriver, sourceNode: sourceTopic.node, sourceCwd: sourceTopic.cwd, bytes: snapshot.manifest.bytes,
          fromCheckpoint, checkpointAt, direction: 'handback', createdAt: startedAt, updatedAt: startedAt,
        })
        this.hub.changed()
      })

      try {
        let result: { path: string; id: string }
        let inPlace = false
        if (input.inPlace === false) {
          const landing = stagingCwd ?? destCwd
          result = await this.hub.query(destNode, 'prepare', JSON.stringify({ cwd: landing, snapshot, id: snapshot.id }))
        } else {
          const destProbe = (await this.hub.query(destNode, 'activity', JSON.stringify({ cwd: destCwd })).catch(() => null)) as ActivityResult | null
          if (destProbe) {
            const canApply = destProbe.clean || destProbe.digest === newDigest || Boolean(prov?.snapshotHash && destProbe.digest === prov.snapshotHash)
            if (canApply) {
              const payload: PrepareSnapshot = { ...snapshot, inPlace: 'handback', baseDigest: prov?.snapshotHash }
              result = await this.hub.query(destNode, 'prepare', JSON.stringify({ cwd: destCwd, snapshot: payload, id: snapshot.id }))
              inPlace = true
            } else if (stagingCwd) {
              result = await this.hub.query(destNode, 'prepare', JSON.stringify({ cwd: stagingCwd, snapshot, id: snapshot.id }))
            } else {
              throw new Fault('原工作目录存在未提交的本地改动，拒绝覆盖，请先清理或指定暂存目录', 409, 'ORIGIN_DIRTY')
            }
          } else {
            result = await this.hub.query(destNode, 'prepare', JSON.stringify({ cwd: stagingCwd ?? destCwd, snapshot, id: snapshot.id }))
          }
        }
        ensure(result && result.id === snapshot.id && typeof result.path === 'string', '节点未确认相同副本', 409, 'TRANSFER_UNVERIFIED')

        const landedPath = result.path
        return this.store.write(() => {
          ensure(stamp(this.store.needTopic(key)) === stamp(sourceTopic), '源话题已更改', 409)
          const currentDest = this.store.needMachine(destNode)
          if (!currentDest.folders.includes(landedPath)) currentDest.folders.push(landedPath)
          this.store.putMachine(currentDest)

          let returnedTopic: Topic
          if (input.switchTopic) {
            returnedTopic = this.hub.topic({ id: sourceTopic.id, node: destNode, cwd: landedPath, driver: destDriver, thread: '' })
            this.hub.record(returnedTopic.id, { type: 'status', state: 'ready', text: '已将工作区更改安全带回，并原子切换当前话题。' })
          } else if (inPlace && originTopic && originTopic.node === destNode && originTopic.cwd === landedPath) {
            returnedTopic = originTopic
            this.hub.record(originTopic.id, { type: 'status', state: 'ready', text: '已接收来自副本工作区的回传更改。' })
          } else {
            returnedTopic = this.hub.topic({
              project: sourceTopic.project, from: sourceTopic.id, node: destNode, cwd: landedPath, driver: destDriver,
              name: `${sourceTopic.name} · 回传`, settings: {},
            })
            this.hub.record(returnedTopic.id, { type: 'status', state: 'ready', text: '已在目标位置完成回传校验。' })
          }

          const nowMs = Date.now()
          if (prov && inPlace) {
            saveHandoffCopy(this.store, { ...prov, snapshotId: snapshot.id, snapshotHash: newDigest, updatedAt: nowMs }, sourceTopic.project)
          }
          saveTransferState(this.store, { ...baseRow, state: 'verified', target: returnedTopic.id }, {
            updatedAt: nowMs, targetPath: landedPath, reused: inPlace, fromCheckpoint, checkpointAt, direction: 'handback', ambiguous: false,
          })
          return {
            topic: returnedTopic, id: returnedTopic.id, node: destNode, cwd: landedPath, driver: destDriver,
            snapshotId: snapshot.id, manifest: snapshot.manifest, switched: Boolean(input.switchTopic), inPlace, transferId,
            ...(fromCheckpoint ? { fromCheckpoint: true, checkpointAt } : {}),
          }
        })
      } catch (err) {
        this.recordTransferError(baseRow, err, 'handback')
        throw err
      }
    })
  }
}

export const route: Route = async (req) => {
  const { store, login, method, body, url, hub, data } = req
  if (!HANDOFF_PATHS.has(url.pathname)) return

  if (url.pathname === '/api/transfers') {
    ensure(method === 'GET', '请求方法不支持', 405)
    const project = url.searchParams.get('project') || undefined
    const topic = url.searchParams.get('topic') || undefined
    const state = url.searchParams.get('state') || undefined
    const rawLimit = url.searchParams.get('limit')
    const limit = rawLimit ? Number(rawLimit) : undefined
    return listTransfers(store, {
      project,
      topic,
      state,
      limit: Number.isInteger(limit) ? limit : undefined,
    })
  }

  if (url.pathname === '/api/transfer/reconcile') {
    return handleReconcile(req)
  }

  const handoff = new Handoff(hub, data)

  if (url.pathname === '/api/checkpoint') {
    if (method === 'GET') {
      return handoff.getCheckpoint(required(url.searchParams.get('topic')))
    }
    ensure(method === 'POST', '请确认操作', 405)
    return handoff.checkpoint(required(body?.topic), { files: body?.files })
  }

  if (url.pathname === '/api/activity') {
    ensure(method === 'GET', '请求方法不支持', 405)
    const topic = store.needTopic(required(url.searchParams.get('topic')))
    hub.allowed(store.needProject(topic.project), topic.node, { requireChat: false })
    return hub.query(topic.node, 'activity', JSON.stringify({ cwd: topic.cwd }))
  }

  ensure(method === 'POST', '请确认操作', 405)

  if (url.pathname === '/api/capture') {
    return handoff.capture(required(body?.topic), {
      login,
      files: body?.files,
      useCheckpoint: body?.useCheckpoint,
    })
  }

  if (url.pathname === '/api/handback') {
    return handoff.handback({
      topic: required(body?.topic),
      files: body?.files,
      node: body?.node,
      cwd: body?.cwd,
      stagingCwd: body?.stagingCwd,
      driver: body?.driver,
      switchTopic: Boolean(body?.switchTopic),
      useCheckpoint: body?.useCheckpoint,
      inPlace: typeof body?.inPlace === 'boolean' ? body.inPlace : undefined,
    })
  }

  // POST /api/prepare
  return handoff.prepare({
    topic: required(body?.topic),
    id: body?.id,
    node: required(body?.node),
    cwd: required(body?.cwd),
    driver: required(body?.driver),
    login,
    useCheckpoint: typeof body?.useCheckpoint === 'boolean' ? body.useCheckpoint : undefined,
    reuseCopy: typeof body?.reuseCopy === 'boolean' ? body.reuseCopy : undefined,
    switchTopic: Boolean(body?.switchTopic),
  })
}
