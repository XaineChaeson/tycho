import { ensure, required } from '../contracts/errors.ts'
import type { Hub } from '../host/hub.ts'
import type { Request, Route } from '../host/server.ts'
import {
  getTransferRow,
  listTransfers,
  mapTransfer,
  saveTransferState,
  type HandbackInput,
  type PrepareInput,
  type TransferReconcileProbe,
  type TransferRecord,
  type TransferState,
} from './handoff-storage.ts'

const HANDOFF_PATHS = new Set([
  '/api/activity',
  '/api/capture',
  '/api/prepare',
  '/api/checkpoint',
  '/api/handback',
  '/api/transfers',
  '/api/transfer/reconcile',
])

export type HandoffRouteAdapter = {
  getCheckpoint: (topicId: string, opts?: { requireChat?: boolean }) => unknown
  checkpoint: (topicId: string, opts?: { files?: string[]; requireChat?: boolean }) => Promise<unknown>
  capture: (
    topicId: string,
    opts?: { login?: string; files?: string[]; useCheckpoint?: boolean; requireChat?: boolean },
  ) => Promise<unknown>
  prepare: (input: PrepareInput) => Promise<unknown>
  handback: (input: HandbackInput) => Promise<unknown>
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

export function createHandoffRoute(createHandoff: (hub: Hub, data: string) => HandoffRouteAdapter): Route {
  return async (req) => {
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

    const handoff = createHandoff(hub, data)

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
}
