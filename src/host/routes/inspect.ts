import { ensure, required } from '../../contracts/errors.ts'
import { TYCHO_VERSION } from '../../contracts/protocol.ts'
import * as skills from '../../modules/skills/index.ts'
import type { SkillBundleItem } from '../../node/skills-sync.ts'
import type { Route } from '../server.ts'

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
      let bundles: SkillBundleItem[]
      if (Array.isArray(body.bundles)) {
        bundles = body.bundles as SkillBundleItem[]
      } else {
        const granted = skills.catalog(store, node)
        bundles = await Promise.all(
          granted.map(async (item) => {
            const packed = (await skills.bundle(store, node, item.source, item.slug, item.revision)) as any
            if (Array.isArray(packed.files)) {
              const files: Record<string, string> = {}
              for (const f of packed.files) {
                files[f.name] = Buffer.from(f.data, 'base64').toString('utf8')
              }
              return { slug: packed.slug, revision: packed.revision, files }
            }
            return { slug: packed.slug, revision: packed.revision, files: packed.files as Record<string, string> }
          }),
        )
      }
      const opts = {
        ...(Array.isArray(body.targetDirs) ? { targetDirs: body.targetDirs } : {}),
        ...(body.homeProjection === 'manage' || body.homeProjection === 'none'
          ? { homeProjection: body.homeProjection }
          : {}),
      }
      return hub.query(node, 'sync_skills', JSON.stringify({ bundles, opts }))
    }
    if (pathname === '/api/skills/rollback') {
      const node = required(body.node, '机器')
      store.needMachine(node)
      const slug = required(body.slug, '技能标识')
      const opts = Array.isArray(body.targetDirs) ? { targetDirs: body.targetDirs } : undefined
      return hub.query(node, 'rollback_skill', JSON.stringify({ slug, opts }))
    }
    if (pathname === '/api/revoke') {
      store.removeSession(body.id)
      return { ok: true }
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
