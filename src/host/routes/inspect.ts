import { ensure } from '../../contracts/errors.ts'
import type { Route } from '../server.ts'

export const route: Route = async ({ hub, login, store, body, method, url }) => {
  const { pathname, searchParams } = url

  if (method === 'POST') {
    if (pathname === '/api/sign-in') {
      const { id } = await hub.query(body.node, 'login', body.driver)
      store.putLoginAttempt(id, body.node, login)
      return { id }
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
      version: '3.0.0-dev.0',
      uptime: process.uptime(),
      connectionCount: hub.live.size,
      receipts: store.listRecentReceipts(200),
    }
  }
}
