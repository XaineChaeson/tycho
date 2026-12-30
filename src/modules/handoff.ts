import { resolve } from 'node:path'
import type { Topic } from '../contracts/api.ts'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import type { Route } from '../host/server.ts'
import type { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'
import { createHandoffRoute } from './handoff-routes.ts'
import {
  CAPTURE_TTL_MS,
  capturesDirOf,
  checkpointsDirOf,
  ensureCaptureGcTimer,
  findHandoffCopyForSource,
  findHandoffCopyForTarget,
  getCaptureRecord,
  getValidCheckpoint,
  isAmbiguousTransferError,
  isWorkspaceBusy,
  listTransfers,
  pruneExpiredCaptures,
  readStoredSnapshot,
  safeRemoveCaptureFile,
  saveCheckpoint,
  saveHandoffCopy,
  saveTransferState,
  stamp,
  withWorkspaceFence,
  writeSnapshotFile,
  type CaptureMetadata,
  type CheckpointMetadata,
  type CopyWorkspaceInput,
  type HandbackInput,
  type HandbackResult,
  type HandoffCopyProvenance,
  type PrepareInput,
  type PrepareResult,
  type TransferReconcileProbe,
  type TransferRecord,
  type TransferState,
  type WorkspaceStatusView,
} from './handoff-storage.ts'
import {
  classifyWithheld,
  computeWorkspaceDigest,
  type ActivityResult,
  type Manifest,
  type PrepareSnapshot,
  type Snapshot,
} from './transfer/index.ts'

export {
  CAPTURE_TTL_MS,
  isWorkspaceBusy,
  listTransfers,
  pruneExpiredCaptures,
  type CaptureMetadata,
  type CheckpointMetadata,
  type CopyWorkspaceInput,
  type HandbackInput,
  type HandbackResult,
  type HandoffCopyProvenance,
  type PrepareInput,
  type PrepareResult,
  type TransferReconcileProbe,
  type TransferRecord,
  type TransferState,
  type WorkspaceStatusView,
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
      ensure(
        !classifyWithheld(file)?.hardBlocked,
        `禁止传输受保护的密钥或敏感文件：${file}`,
        403,
        'PROTECTED_FILE_BLOCKED',
      )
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
    return meta
      ? { exists: true as const, ...meta, checkpoint: meta }
      : { exists: false as const, topic: topic.id, checkpoint: null }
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
      const createdAt = Date.now()
      const expiresAt = createdAt + CAPTURE_TTL_MS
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
      return {
        id: snapshot.id,
        manifest: snapshot.manifest,
        ...(fromCheckpoint ? { fromCheckpoint: true, checkpointAt } : {}),
      }
    })
  }

  async prepare(input: PrepareInput): Promise<PrepareResult> {
    const requireChat = input.requireChat ?? true
    const { key, topic, project } = this.resolveTopic(input.topic, requireChat)
    const login = input.login ?? 'mcp'
    const node = required(input.node)
    const driver = required(input.driver)
    const cwd = required(input.cwd)
    const requestedId = input.id !== undefined ? required(input.id) : undefined
    ensureCaptureGcTimer(this.store, this.data)

    const now = Date.now()
    const captureKey = requestedId ? JSON.stringify([key, requestedId]) : undefined
    const saved = captureKey ? getCaptureRecord(this.store, captureKey) : undefined
    pruneExpiredCaptures(this.store, this.data, now)

    const captureValid = Boolean(saved && saved.owner === login && saved.scope === stamp(topic) && saved.expires > now)
    let snapshotId: string
    let sourceFilePath: string
    let sourceBytes: number
    let usingDirectCheckpoint = false
    let fromCheckpoint = false
    let checkpointAt: number | undefined

    if (captureValid && saved) {
      snapshotId = saved.snapshot.id
      sourceFilePath = saved.snapshot.filePath
      sourceBytes = saved.snapshot.bytes
      fromCheckpoint = Boolean(saved.snapshot.fromCheckpoint)
      checkpointAt = saved.snapshot.checkpointAt
    } else if (input.useCheckpoint === true || (!this.hub.live.has(topic.node) && input.useCheckpoint !== false)) {
      const cp = getValidCheckpoint(this.store, this.data, topic)
      ensure(cp, '源机器离线且没有可用的已确认检查点', 409, 'CHECKPOINT_UNAVAILABLE')
      if (requestedId) ensure(cp.id === requestedId, '请先重新预览本次移交', 409, 'CAPTURE_EXPIRED')
      snapshotId = cp.id
      sourceFilePath = cp.filePath
      sourceBytes = cp.bytes
      usingDirectCheckpoint = true
      fromCheckpoint = true
      checkpointAt = cp.checkpointAt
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
      const originNode = topic.node
      const originCwd = topic.cwd
      const originDriver = topic.driver
      const transferId = uid()
      const startedAt = Date.now()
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
          const probe = (await this.hub
            .query(node, 'activity', JSON.stringify({ cwd: existingCopy.targetCwd }))
            .catch(() => null)) as ActivityResult | null
          if (probe) {
            if (probe.digest === stateDigest) {
              result = { path: existingCopy.targetCwd, id: snapshotId }
              reused = true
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
              next =
                reusableTopic.driver === driver
                  ? reusableTopic
                  : this.hub.topic({ id: reusableTopic.id, node, cwd: deliveredPath, driver, thread: '' })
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
    const login = input.login ?? 'mcp'
    const requireChat = input.requireChat ?? false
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
    const originTopic = prov
      ? this.store.getTopic(prov.topicId)
      : sourceTopic.from
        ? this.store.getTopic(sourceTopic.from)
        : undefined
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
      const transferId = uid()
      const startedAt = Date.now()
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
          const destProbe = (await this.hub
            .query(destNode, 'activity', JSON.stringify({ cwd: destCwd }))
            .catch(() => null)) as ActivityResult | null
          if (destProbe) {
            const canApply =
              destProbe.clean ||
              destProbe.digest === newDigest ||
              Boolean(prov?.snapshotHash && destProbe.digest === prov.snapshotHash)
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

export const route: Route = createHandoffRoute((hub, data) => new Handoff(hub, data))
