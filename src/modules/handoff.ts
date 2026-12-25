import { readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Request, Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'
import type { Manifest, Snapshot } from './transfer/index.ts'

export const CAPTURE_TTL_MS = 15 * 60_000
const CAPTURE_GC_INTERVAL_MS = 5 * 60_000
const ORPHAN_TEMP_TTL_MS = 5 * 60_000
const TRANSFER_META_NAMESPACE = 'transfer-meta'
const HANDOFF_PATHS = new Set([
  '/api/activity',
  '/api/capture',
  '/api/prepare',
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

const gcTimers = new WeakMap<Store, NodeJS.Timeout>()

const stamp = (topic: Topic) =>
  JSON.stringify([topic.id, topic.node, topic.driver, topic.cwd, topic.thread, topic.project])

function capturesDirOf(hostData: string): string {
  return resolve(hostData, 'captures')
}

function isInsideCapturesDir(hostData: string, filePath: string): boolean {
  const root = capturesDirOf(hostData)
  const target = resolve(filePath)
  return target !== root && inside(root, target)
}

function safeRemoveCaptureFile(hostData: string, filePath: string | undefined): boolean {
  if (!filePath || !isInsideCapturesDir(hostData, filePath)) return false
  try {
    rmSync(filePath, { force: true })
    return true
  } catch {
    return false
  }
}

function parseCaptureMetadata(raw: unknown): CaptureMetadata | undefined {
  try {
    const parsed = JSON.parse(String(raw)) as Partial<CaptureMetadata> | null
    if (!parsed || typeof parsed !== 'object') return undefined
    if (typeof parsed.filePath !== 'string' || typeof parsed.id !== 'string') return undefined
    return parsed as CaptureMetadata
  } catch {
    return undefined
  }
}

function getCaptureRecord(store: Store, id: string): StoredCaptureRecord | undefined {
  const row = store.stmt('SELECT scope_stamp, owner, expires, snapshot_json FROM captures WHERE id = ?').get(id) as
    | { scope_stamp: string; owner: string; expires: number; snapshot_json: string }
    | undefined
  if (!row) return undefined
  const metadata = parseCaptureMetadata(row.snapshot_json)
  if (!metadata) return undefined
  return {
    snapshot: metadata,
    scope: String(row.scope_stamp),
    owner: String(row.owner),
    expires: Number(row.expires),
  }
}

async function writeSnapshotFile(
  hostData: string,
  snapshot: Snapshot,
): Promise<{ filePath: string; bytes: number }> {
  const capturesDir = capturesDirOf(hostData)
  await mkdir(capturesDir, { recursive: true, mode: 0o700 })
  const captureFileId = uid()
  const filePath = join(capturesDir, `${captureFileId}.json`)
  const tempPath = join(capturesDir, `.tmp-${captureFileId}-${uid()}`)
  const payload = Buffer.from(JSON.stringify(snapshot), 'utf8')
  try {
    await writeFile(tempPath, payload, { flag: 'wx', mode: 0o600 })
    await rename(tempPath, filePath)
    return { filePath, bytes: payload.byteLength }
  } catch (err) {
    rmSync(tempPath, { force: true })
    throw err
  }
}

async function readSnapshotFile(hostData: string, metadata: CaptureMetadata): Promise<Snapshot> {
  ensure(
    isInsideCapturesDir(hostData, metadata.filePath),
    '移交快照文件路径无效，请重新预览本次移交',
    409,
    'CAPTURE_INVALID_PATH',
  )
  let raw: string
  try {
    raw = await readFile(metadata.filePath, 'utf8')
  } catch {
    throw new Fault('移交快照文件已失效，请重新预览本次移交', 409, 'CAPTURE_MISSING')
  }
  try {
    const parsed = JSON.parse(raw) as Snapshot
    if (parsed && parsed.id === metadata.id && parsed.manifest && Array.isArray(parsed.data)) {
      return parsed
    }
  } catch {
    // fall through to invalid capture fault
  }
  throw new Fault('移交快照文件已损坏，请重新预览本次移交', 409, 'CAPTURE_CORRUPT')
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
    if (safeRemoveCaptureFile(hostData, filePath)) {
      removedFiles++
    }
  }

  // Sweep orphaned files left behind by interrupted writes or crashed processes.
  const capturesDir = capturesDirOf(hostData)
  let entries: string[]
  try {
    entries = readdirSync(capturesDir)
  } catch {
    return { removedRows, removedFiles }
  }

  if (entries.length === 0) {
    return { removedRows, removedFiles }
  }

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
  if (meta.driver !== undefined) record.driver = meta.driver
  if (meta.sourceNode !== undefined) record.sourceNode = meta.sourceNode
  if (meta.sourceCwd !== undefined) record.sourceCwd = meta.sourceCwd
  if (meta.bytes !== undefined) record.bytes = meta.bytes
  if (meta.targetPath !== undefined) record.targetPath = meta.targetPath
  if (meta.error !== undefined) record.error = meta.error
  if (meta.ambiguous !== undefined) record.ambiguous = meta.ambiguous
  if (meta.createdAt !== undefined) record.createdAt = meta.createdAt
  if (meta.updatedAt !== undefined) record.updatedAt = meta.updatedAt
  if (meta.reconciledAt !== undefined) record.reconciledAt = meta.reconciledAt
  if (meta.reconciledAction !== undefined) record.reconciledAction = meta.reconciledAction
  if (meta.reconciledReason !== undefined) record.reconciledReason = meta.reconciledReason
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
    const current = mapTransfer(store, existing)
    return {
      ...current,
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
      return {
        ...updated,
        probe: {
          online: true,
          cwd: listing?.path ?? existing.cwd,
          candidateFolders: [],
        },
      }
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
    return {
      ...refreshed,
      probe: {
        online: true,
        cwd: listing?.path ?? existing.cwd,
        candidateFolders,
      },
    }
  } catch (err) {
    const latest = getTransferRow(store, id)
    const current = latest ? mapTransfer(store, latest) : mapTransfer(store, existing)
    return {
      ...current,
      probe: {
        online: hub.live.has(existing.node_id),
        candidateFolders: [],
        error: err instanceof Error ? err.message : String(err),
      },
    }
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

  const key = required(method === 'GET' ? url.searchParams.get('topic') : body?.topic)
  const readTopic = () => store.needTopic(key)
  const topic = readTopic()
  const project = store.needProject(topic.project)
  hub.allowed(project, topic.node)

  if (url.pathname === '/api/activity') {
    ensure(method === 'GET', '请求方法不支持', 405)
    return hub.query(topic.node, 'activity', JSON.stringify({ cwd: topic.cwd }))
  }

  ensure(method === 'POST', '请确认操作', 405)
  ensureCaptureGcTimer(store, data)

  if (url.pathname === '/api/capture') {
    pruneExpiredCaptures(store, data)
    const files: string[] = body.files || []
    ensure(Array.isArray(files) && files.every((item) => typeof item === 'string'), '请选择文件')
    const snapshot: Snapshot = await hub.query(topic.node, 'capture', JSON.stringify({ cwd: topic.cwd, files }))
    ensure(stamp(readTopic()) === stamp(topic), '源话题已更改', 409)

    const recordId = JSON.stringify([key, snapshot.id])
    const createdAt = Date.now()
    const expiresAt = createdAt + CAPTURE_TTL_MS
    const { filePath, bytes } = await writeSnapshotFile(data, snapshot)
    const metadata: CaptureMetadata = {
      id: snapshot.id,
      project: topic.project,
      topic: key,
      sourceNode: topic.node,
      sourceCwd: topic.cwd,
      manifest: snapshot.manifest,
      filePath,
      bytes,
      createdAt,
      expiresAt,
    }

    let previousFilePath: string | undefined
    try {
      store.write(() => {
        previousFilePath = getCaptureRecord(store, recordId)?.snapshot.filePath
        store.putCapture(recordId, key, snapshot.id, {
          snapshot: metadata,
          scope: stamp(topic),
          owner: login,
          expires: expiresAt,
        })
      })
    } catch (err) {
      safeRemoveCaptureFile(data, filePath)
      throw err
    }

    if (previousFilePath && resolve(previousFilePath) !== resolve(filePath)) {
      safeRemoveCaptureFile(data, previousFilePath)
    }

    return { id: snapshot.id, manifest: snapshot.manifest }
  }

  // POST /api/prepare
  const node = required(body.node)
  const driver = required(body.driver)
  const cwd = required(body.cwd)
  const id = required(body.id)
  const captureKey = JSON.stringify([key, id])
  const now = Date.now()

  const saved = getCaptureRecord(store, captureKey)
  pruneExpiredCaptures(store, data, now)
  ensure(saved, '记录不存在', 404, 'NOT_FOUND')
  ensure(
    saved.owner === login && saved.scope === stamp(topic) && saved.expires > now,
    '请先重新预览本次移交',
    409,
    'CAPTURE_EXPIRED',
  )
  ensure(node !== topic.node, '跨机移交需要另一台已登记机器')

  const machine = store.needMachine(node)
  hub.allowed(project, node)
  ensure(machine.folders.includes(cwd) && machine.drivers.some((d) => d.id === driver), '目标环境已变化')
  ensure(hub.live.has(node), '目标节点离线', 409, 'NODE_OFFLINE')

  const captureMeta = saved.snapshot
  const transferId = uid()
  const startedAt = Date.now()

  store.write(() => {
    const currentCapture = getCaptureRecord(store, captureKey)
    ensure(currentCapture, '记录不存在', 404, 'NOT_FOUND')
    store.removeCapture(captureKey)
    saveTransferState(
      store,
      {
        id: transferId,
        project: topic.project,
        topic: key,
        snapshotId: id,
        node,
        cwd,
        state: 'unconfirmed',
      },
      {
        driver,
        sourceNode: topic.node,
        sourceCwd: topic.cwd,
        bytes: captureMeta.bytes,
        createdAt: startedAt,
        updatedAt: startedAt,
      },
    )
    hub.changed()
  })

  try {
    const snapshot = await readSnapshotFile(data, captureMeta)
    const result = await hub.query(node, 'prepare', JSON.stringify({ cwd, snapshot, id }))
    ensure(result && result.id === id && typeof result.path === 'string', '节点未确认相同副本', 409, 'TRANSFER_UNVERIFIED')

    return store.write(() => {
      ensure(stamp(readTopic()) === stamp(topic), '源话题已更改', 409)
      const current = store.needMachine(node)
      if (!current.folders.includes(result.path)) current.folders.push(result.path)
      store.putMachine(current)
      const next = hub.topic({
        project: topic.project,
        from: topic.id,
        node,
        cwd: result.path,
        driver,
        name: `${topic.name} · 副本`,
        settings: {},
      })
      saveTransferState(
        store,
        {
          id: transferId,
          project: topic.project,
          topic: key,
          snapshotId: id,
          node,
          cwd,
          state: 'verified',
          target: next.id,
        },
        {
          updatedAt: Date.now(),
          targetPath: result.path,
          ambiguous: false,
        },
      )
      hub.record(next.id, {
        type: 'status',
        state: 'ready',
        text: '已接收工作区副本。原始话题和原生会话仍保留在原处。',
      })
      return next
    })
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    const ambiguous = isAmbiguousTransferError(err)
    store.write(() => {
      saveTransferState(
        store,
        {
          id: transferId,
          project: topic.project,
          topic: key,
          snapshotId: id,
          node,
          cwd,
          state: ambiguous ? 'unconfirmed' : 'failed',
        },
        {
          updatedAt: Date.now(),
          error: errorMessage,
          ambiguous,
        },
      )
      hub.changed()
    })
    throw err
  } finally {
    safeRemoveCaptureFile(data, captureMeta.filePath)
  }
}
