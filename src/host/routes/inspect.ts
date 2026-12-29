import type { FolderOpResult, JoinAdmissionSummary, JoinInfo } from '../../contracts/api.ts'
import { ensure, required } from '../../contracts/errors.ts'
import { TYCHO_VERSION, type InspectOp } from '../../contracts/protocol.ts'
import * as skills from '../../modules/skills/index.ts'
import type { SkillBundleItem } from '../../node/skills-sync.ts'
import { faultWithDetail, type Store } from '../../store/store.ts'
import type { AdmissionRecord } from '../auth.ts'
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
      return hub.query(node, 'sync_skills', JSON.stringify({ bundles, opts }))
    }
    if (pathname === '/api/skills/rollback') {
      if (body.scope === 'grant' || (body.source && !body.node)) {
        return store.write(() => skills.rollbackSkillGrant(store, body.source, body.slug))
      }
      const node = required(body.node, '机器')
      store.needMachine(node)
      const slug = required(body.slug, '技能标识')
      const opts = Array.isArray(body.targetDirs) ? { targetDirs: body.targetDirs } : undefined
      return hub.query(node, 'rollback_skill', JSON.stringify({ slug, opts }))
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

  if (pathname === '/api/directories') {
    return hub.query(searchParams.get('node') ?? '', 'directories', searchParams.get('path') ?? '')
  }

  if (pathname === '/api/files') {
    return store.listFiles(searchParams.get('project') ?? '')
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
