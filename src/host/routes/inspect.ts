import type { FolderOpResult, JoinAdmissionSummary, JoinInfo, NodeUpdateResult } from '../../contracts/api.ts'
import { Fault, ensure, required, uid } from '../../contracts/errors.ts'
import { TYCHO_VERSION, type InspectOp } from '../../contracts/protocol.ts'
import * as skills from '../../modules/skills/index.ts'
import type { SkillBundleItem } from '../../node/skills-sync.ts'
import { faultWithDetail, type Store } from '../../store/store.ts'
import { DEFAULT_APP_ROOT, getCachedCodeBuildId } from '../../util/build-id.ts'
import type { AdmissionRecord } from '../auth.ts'
import type { DriverUpdateManager } from '../driver-updates.ts'
import type { Hub } from '../hub.ts'
import { buildHostNodeBundle, formatManualNodeUpdateCommand } from '../node-bundle.ts'
import type { NodeVersionMeta } from '../node-link.ts'
import type { Route } from '../server.ts'

export function buildMachineJoinInfo(
  publicUrl: string,
  admissions: AdmissionRecord[],
): JoinInfo & { activeAdmissions: JoinAdmissionSummary[] } {
  const base = publicUrl.replace(/\/+$/, '')
  const psCmd =
    `tycho node join "${base}" --name "$env:COMPUTERNAME" --folder "$env:USERPROFILE\\workspace"\n` +
    `tycho node "$env:USERPROFILE\\.tycho\\node.json"`
  const unixCmd =
    `tycho node join '${base}' --name "$(hostname)" --folder "$HOME/workspace" && ` +
    `tycho node "$HOME/.tycho/node.json"`
  const activeAdmissions: JoinAdmissionSummary[] = admissions
    .filter((a) => a.kind === 'node')
    .map((a) => ({
      id: a.id,
      kind: a.kind,
      code: a.code,
      name: a.nodeName ?? a.device,
      nodeId: a.issuedNodeId ?? a.nodeId,
      createdAt: a.createdAt,
      expiresAt: a.expiresAt,
      status: a.state,
    }))
  return {
    publicUrl: base,
    hostVersion: TYCHO_VERSION,
    commands: { windows: psCmd, powershell: psCmd, unix: unixCmd },
    activeAdmissions,
    pendingAdmissions: activeAdmissions.filter((a) => a.status === 'pending'),
  }
}

function normFolderPath(p: string, isWin: boolean): string {
  const trimmed = p.replace(/[\\/]+$/, '') || p
  return isWin ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed
}

export async function manageMachineFolders(
  hub: {
    store: Store
    live: ReadonlyMap<string, unknown>
    query: (node: string, op: InspectOp, arg: string) => Promise<any>
    changed: () => void
  },
  body: Record<string, unknown>,
): Promise<FolderOpResult & { node: string; action: 'add' | 'remove' }> {
  const node = required(body.node, '机器')
  const action = body.action
  ensure(action === 'add' || action === 'remove', '操作类型仅支持 add 或 remove', 400, 'INVALID_ACTION')
  const folderPath = required(body.path, '工作目录', 4000).trim()
  const machine = hub.store.needMachine(node)
  ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')

  if (action === 'remove') {
    const isWin = machine.platform === 'win32'
    const targetNorm = normFolderPath(folderPath, isWin)
    const inflightCwds = hub.store
      .stmt('SELECT t.cwd FROM inflight i JOIN topics t ON t.id = i.topic_id WHERE i.node_id = ?')
      .all(node) as Array<{ cwd: string }>
    const hasInflight = inflightCwds.some((r) => r.cwd && normFolderPath(String(r.cwd), isWin) === targetNorm)
    ensure(!hasInflight, '该目录下仍有正在执行的对话，无法移除', 409, 'FOLDER_INFLIGHT')

    const refProjects = hub.store
      .listProjects()
      .filter((p) => !p.archived && p.node === node && p.cwd && normFolderPath(p.cwd, isWin) === targetNorm)
    if (refProjects.length > 0 && body.force !== true) {
      throw faultWithDetail('以下项目正在使用该工作目录，请确认强制移除', 409, 'FOLDER_REFERENCED_BY_PROJECTS', {
        projects: refProjects.map((p) => ({ id: p.id, name: p.name })),
        projectNames: refProjects.map((p) => p.name),
      })
    }
  }

  const res = (await hub.query(node, 'manage_folders', JSON.stringify({ action, path: folderPath }))) as
    | { folders?: string[]; path?: string; changed?: boolean }
    | undefined
  const latest = hub.store.getMachine(node)
  if (latest && Array.isArray(res?.folders)) {
    hub.store.putMachine({ ...latest, folders: res.folders })
    hub.changed()
  }
  const folders = Array.isArray(res?.folders) ? res.folders : hub.store.needMachine(node).folders
  return {
    ok: true,
    node,
    action,
    path: typeof res?.path === 'string' ? res.path : folderPath,
    folders,
    changed: res?.changed ?? true,
  }
}

export async function signOutMachineDriver(
  hub: {
    store: Store
    live: ReadonlyMap<string, unknown>
    query: (node: string, op: InspectOp, arg: string) => Promise<any>
    changed: () => void
  },
  body: Record<string, unknown>,
) {
  const node = required(body.node, '机器')
  const driver = required(body.driver, '工具')
  const machine = hub.store.needMachine(node)
  ensure(machine.drivers.some((d) => d.id === driver), '机器没有该工具', 404, 'DRIVER_NOT_FOUND')
  ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')

  const result = await hub.query(node, 'sign_out', driver)
  if (result && typeof result === 'object' && result.driver && typeof result.driver === 'object') {
    const latest = hub.store.getMachine(node)
    if (latest) {
      const nextDrivers = latest.drivers.map((d) => {
        if (d.id !== driver) return d
        const { account: _a, identity: _i, plan: _p, usage: _u, ...base } = d
        return result.driver.login === true
          ? { ...d, ...result.driver, id: d.id }
          : { ...base, ...result.driver, id: d.id }
      })
      hub.store.putMachine({ ...latest, drivers: nextDrivers })
    }
  }
  hub.changed()
  return result && typeof result === 'object' ? { ok: true, ...result } : { ok: true }
}

const updatingSelfNodes = new Set<string>()

async function dispatchNodeSelfUpdate(hub: Hub, nodeId: string, arg: string, timeoutMs = 60_000): Promise<any> {
  ensure(!hub.paused, '系统正在维护', 503, 'MAINTENANCE_PAUSED')
  const connection = hub.live.get(nodeId)
  ensure(connection, '目标机器离线', 409, 'NODE_OFFLINE')
  const id = uid()
  const { promise, resolve, reject } = Promise.withResolvers<any>()
  hub.probe.set(id, { node: nodeId, resolve, reject })
  const timer = setTimeout(
    () => reject(new Fault('机器未响应，自更新状态未知', 504, 'NODE_TIMEOUT')),
    timeoutMs,
  )
  try {
    connection.deliver({ type: 'inspect', op: 'self_update', arg, id })
    return await promise
  } finally {
    clearTimeout(timer)
    hub.probe.delete(id)
  }
}

export async function updateMachineNode(
  ctx: { hub: Hub; store: Store; driverUpdates: DriverUpdateManager; appRoot?: string },
  body: Record<string, unknown>,
): Promise<NodeUpdateResult> {
  const { hub, store, driverUpdates } = ctx
  const appRoot = ctx.appRoot ?? DEFAULT_APP_ROOT
  const nodeId = required(body.node ?? body.id, '机器')
  const machine = store.needMachine(nodeId)
  const impact = store.getMachineRemoveImpact(nodeId, { online: hub.live.has(nodeId) })

  ensure(impact.online, '目标机器离线，无法在线同步更新', 409, 'NODE_OFFLINE')
  ensure(impact.inflight === 0, '该机器仍有在途对话任务，请等待完成后再更新', 409, 'NODE_INFLIGHT')
  const hasActiveDriverUpdate = driverUpdates
    .listJobs()
    .some((job) => job.node === nodeId && (job.state === 'waiting_idle' || job.state === 'updating'))
  ensure(
    impact.runningOperations === 0 && !hasActiveDriverUpdate && !updatingSelfNodes.has(nodeId),
    '该机器仍有正在运行的操作或工具升级，请稍后再试',
    409,
    'NODE_BUSY',
  )

  const hostCode = getCachedCodeBuildId(appRoot)
  const nodeMeta = store.getMeta<NodeVersionMeta>('node-version', nodeId)
  if (nodeMeta?.buildId && nodeMeta.buildId === hostCode.buildId) {
    return {
      ok: true,
      node: nodeId,
      alreadyCurrent: true,
      appliedBuildId: hostCode.buildId,
    }
  }

  if (!nodeMeta?.canSelfUpdate) {
    const os = machine.platform || 'unknown'
    throw faultWithDetail(
      '该节点当前不支持一键在线自更新（旧版节点或开发仓库模式），请在目标机器手动更新一次',
      409,
      'NODE_SELF_UPDATE_UNSUPPORTED',
      {
        os,
        platform: os,
        manualCommand: formatManualNodeUpdateCommand(os),
      },
    )
  }

  const bundle = buildHostNodeBundle(appRoot)
  if (bundle.buildId !== hostCode.buildId) {
    hub.changed()
  }
  const arg = JSON.stringify({
    expectedBuildId: bundle.buildId,
    expectedBundleSha256: bundle.bundleSha256,
  })

  updatingSelfNodes.add(nodeId)
  try {
    const reply = await dispatchNodeSelfUpdate(hub, nodeId, arg, 60_000)
    if (reply && typeof reply === 'object' && reply.ok === false) {
      const status = typeof reply.status === 'number' ? reply.status : 500
      const code = typeof reply.code === 'string' ? reply.code : 'SELF_UPDATE_FAILED'
      const message = typeof reply.error === 'string' ? reply.error : '节点自更新失败'
      const os = machine.platform || 'unknown'
      const detail =
        code === 'DEPS_CHANGED_MANUAL_UPDATE' || code === 'NODE_SELF_UPDATE_UNSUPPORTED'
          ? {
              ...(reply.detail && typeof reply.detail === 'object' ? reply.detail : {}),
              os,
              platform: os,
              manualCommand: formatManualNodeUpdateCommand(os),
            }
          : reply.detail
      throw detail !== undefined
        ? faultWithDetail(message, status, code, detail)
        : new Fault(message, status, code)
    }
    return {
      ok: true,
      node: nodeId,
      ...(nodeMeta?.buildId ? { previousBuildId: nodeMeta.buildId } : {}),
      appliedBuildId: bundle.buildId,
      restarting: true,
    }
  } finally {
    updatingSelfNodes.delete(nodeId)
  }
}

export const route: Route = async ({ hub, login, store, body, method, url }) => {
  const { pathname, searchParams } = url

  if (method === 'POST') {
    if (pathname === '/api/sign-in') {
      const { id } = await hub.query(body.node, 'login', body.driver)
      store.putLoginAttempt(id, body.node, login)
      return { id }
    }
    if (pathname === '/api/sign-in/cancel') {
      const id = required(body.id, '登录编号')
      const info = store.needLoginAttempt(id)
      ensure(info.browser === login, '此请求属于另一个控制台', 403)
      return hub.query(info.node, 'cancel_sign_in', id)
    }
    if (pathname === '/api/threads') {
      const node = required(body.node, '机器')
      const driver = required(body.driver, '工具')
      const machine = store.needMachine(node)
      ensure(machine.drivers.some((d) => d.id === driver), '机器没有该工具', 404)
      const threads = await hub.query(
        node,
        'list_threads',
        JSON.stringify({ driver, cwd: body.cwd || undefined, limit: body.limit }),
      )
      return { threads }
    }
    if (pathname === '/api/thread/preview') {
      const node = required(body.node, '机器')
      const driver = required(body.driver, '工具')
      const threadId = required(body.threadId ?? body.thread, '原生会话编号')
      const machine = store.needMachine(node)
      ensure(machine.drivers.some((d) => d.id === driver), '机器没有该工具', 404)
      const preview = await hub.query(
        node,
        'preview_thread',
        JSON.stringify({ driver, threadId, cwd: body.cwd || undefined, limit: body.limit }),
      )
      return { preview }
    }
    if (pathname === '/api/machines/reprobe') {
      const node = required(body.node, '机器')
      store.needMachine(node)
      const drivers = await hub.query(node, 'reprobe_drivers', typeof body.driver === 'string' ? body.driver : '')
      return { node, drivers }
    }
    if (pathname === '/api/machines/browse/mkdir') {
      const node = required(body.node, '机器')
      store.needMachine(node)
      ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')
      const parent = required(body.parent, '父目录', 4000).trim()
      const name = required(body.name, '目录名称', 180)
      return hub.query(node, 'browse_mkdir', JSON.stringify({ parent, name }))
    }
    if (pathname === '/api/machines/dir/create') {
      const node = required(body.node, '机器')
      store.needMachine(node)
      return hub.query(node, 'create_dir', JSON.stringify({ parent: body.parent, name: required(body.name, '目录名称') }))
    }
    if (pathname === '/api/machines/dir/rename') {
      const node = required(body.node, '机器')
      store.needMachine(node)
      return hub.query(
        node,
        'rename_dir',
        JSON.stringify({ path: required(body.path, '目标目录'), newName: required(body.newName ?? body.name, '新目录名称') }),
      )
    }
    if (pathname === '/api/skills/sync') {
      const node = required(body.node, '机器')
      store.needMachine(node)
      const bundles: SkillBundleItem[] = Array.isArray(body.bundles)
        ? (body.bundles as SkillBundleItem[])
        : await skills.bundle(store, node)
      const opts = {
        ...(Array.isArray(body.targetDirs) ? { targetDirs: body.targetDirs } : {}),
        ...(body.homeProjection === 'manage' || body.homeProjection === 'none'
          ? { homeProjection: body.homeProjection }
          : {}),
      }
      const res = await hub.query(node, 'sync_skills', JSON.stringify({ bundles, opts }))
      skills.recordNodeSync(store, node, bundles)
      return res
    }
    if (pathname === '/api/skills/rollback') {
      if (body.scope === 'grant' || (body.source && !body.node)) {
        return store.write(() => skills.rollbackSkillGrant(store, body.source, body.slug))
      }
      const node = required(body.node, '机器')
      store.needMachine(node)
      const slug = required(body.slug, '技能标识')
      const opts = Array.isArray(body.targetDirs) ? { targetDirs: body.targetDirs } : undefined
      const res = (await hub.query(node, 'rollback_skill', JSON.stringify({ slug, opts }))) as
        | { slug?: string; restoredRevision?: string; current?: string }
        | undefined
      const restoredRevision =
        typeof res?.restoredRevision === 'string' && res.restoredRevision
          ? res.restoredRevision
          : typeof res?.current === 'string' && res.current
            ? res.current
            : undefined
      if (restoredRevision) {
        const targetSlug = typeof res?.slug === 'string' && res.slug ? res.slug : slug
        skills.recordNodeSkillRevision(store, node, targetSlug, restoredRevision)
      }
      return res
    }
    return
  }

  if (pathname === '/api/sign-in') {
    const id = searchParams.get('id') ?? ''
    const info = store.needLoginAttempt(id)
    ensure(info.browser === login, '此请求属于另一个控制台', 403)
    return hub.query(info.node, 'loginStatus', id)
  }

  if (pathname === '/api/topic/prior') {
    const topicId = required(searchParams.get('topic'), '话题')
    store.needTopic(topicId)
    return {
      topic: topicId,
      prior: store.getMeta<Record<string, unknown>>('priorThread', topicId) ?? null,
    }
  }

  if (pathname === '/api/machines/browse') {
    const node = required(searchParams.get('node'), '机器')
    store.needMachine(node)
    ensure(hub.live.has(node), '目标机器离线', 409, 'NODE_OFFLINE')
    const rawPath = searchParams.get('path')?.trim() || undefined
    const showHiddenRaw = searchParams.get('showHidden')
    const showHidden = showHiddenRaw === '1' || showHiddenRaw === 'true'
    return hub.query(
      node,
      'browse_dirs',
      JSON.stringify({
        ...(rawPath ? { path: rawPath } : {}),
        ...(showHidden ? { showHidden: true } : {}),
      }),
    )
  }

  if (pathname === '/api/directories') {
    return hub.query(searchParams.get('node') ?? '', 'directories', searchParams.get('path') ?? '')
  }

  if (pathname === '/api/files') {
    const project = searchParams.get('project')?.trim() || undefined
    if (project) store.needProject(project)
    return store.listFiles(project)
  }

  if (pathname === '/api/search') {
    const term = searchParams.get('q')?.trim()
    if (!term) return []
    return store.searchEvents(term, 100)
  }

  if (pathname === '/api/inbox') {
    const items = []
    for (const pending of store.listPendingRequests()) {
      const entry = store.findTopicRequestEvent(pending.topic, pending.request)
      if (entry) items.push(entry)
    }
    return items
  }

  if (pathname === '/api/admin') {
    const now = Date.now()
    const sessions = store.listActiveSessions(now).map((session) => ({
      ...session,
      current: session.id === login,
    }))
    return {
      sessions,
      version: TYCHO_VERSION,
      uptime: process.uptime(),
      connectionCount: hub.live.size,
      receipts: store.listRecentReceipts(200),
    }
  }
}
