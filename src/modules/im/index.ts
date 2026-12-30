import { ensure, required, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Request, Route } from '../../host/server.ts'
import type { Store } from '../../store/store.ts'
import {
  alert,
  attach as coreAttach,
  getChannelToggles,
  pruneImRetention,
  readGroupContext,
  reconnect,
  redeemImLoginToken,
  rememberDataDir,
  safeUnlink,
  sendTestMessage,
  sendWecomApprovalCard,
  sendWecomCard,
  sendWecomNodeAdmissionCard,
  setChannelToggles,
  setImHooks,
  status,
  type Binding,
  type BotConfig,
  type ImChannel,
  type ImTestResult,
} from './core.ts'
import { flushDigests, getDndConfig, isQuietTime, listDigestBuckets, sendAlert, setDndConfig } from './dnd.ts'
import { wx } from './ilink.ts'
import {
  buildSourceConfig,
  DEFAULT_GRACE_MS,
  getSourceMeta,
  isPartialSourceToggle,
  listFirePreviews,
  listRejections,
  makeSecret,
  MAX_GRACE_MS,
  normalizeLeadRoutes,
  patchSourceMeta,
  progress,
  projectSource,
  publicRoute,
  saveKey,
  scrubInboundText,
  testSource,
  type ExternalDelivery,
  type Fire,
  type InboundDeliveryLog,
  type Source,
  type SourceMeta,
} from './sources.ts'
import { replayTurnBroadcastEvents, TURN_BROADCAST_NS, type TurnBroadcastRecord } from './broadcast.ts'
import { service } from './wecom.ts'

export {
  alert,
  flushDigests,
  getChannelToggles,
  getDndConfig,
  isQuietTime,
  normalizeLeadRoutes,
  pruneImRetention,
  publicRoute,
  readGroupContext,
  redeemImLoginToken,
  replayTurnBroadcastEvents,
  sendAlert,
  sendTestMessage,
  sendWecomApprovalCard,
  sendWecomCard,
  sendWecomNodeAdmissionCard,
  setChannelToggles,
  setDndConfig,
  setImHooks,
  TURN_BROADCAST_NS,
  type ExternalDelivery,
  type ImTestResult,
  type InboundDeliveryLog,
  type TurnBroadcastRecord,
}

export function attach(hub: Hub, transport?: typeof fetch): () => void {
  const stopCore = coreAttach(hub, transport)
  const digestTimer = setInterval(() => {
    try {
      if (!hub.paused) flushDigests(hub)
    } catch {
      // ignore
    }
  }, 30_000)
  digestTimer.unref()
  return () => {
    clearInterval(digestTimer)
    stopCore()
  }
}

export function listExternalQueue(
  store: Store,
  opts: { project?: string; state?: string; limit?: number } = {},
): ExternalDelivery[] {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50))
  const rows = (
    opts.project
      ? store
          .stmt("SELECT value_json FROM meta_kv WHERE namespace = 'im-external-queue' AND scope = ? ORDER BY rowid DESC LIMIT ?")
          .all(opts.project, limit)
      : store
          .stmt("SELECT value_json FROM meta_kv WHERE namespace = 'im-external-queue' ORDER BY rowid DESC LIMIT ?")
          .all(limit)
  ) as Array<{ value_json: string }>
  const items = rows.map((r) => JSON.parse(r.value_json) as ExternalDelivery)
  return opts.state ? items.filter((item) => item.state === opts.state) : items
}

function listRecentOutbox(store: Store, limit: number) {
  const rows = store
    .stmt('SELECT id, binding_id, state, at FROM im_outbox ORDER BY rowid DESC LIMIT ?')
    .all(limit) as Array<{ id: string; binding_id: string; state: string; at: number }>
  return rows.reverse().map((r) => ({
    id: String(r.id),
    binding: String(r.binding_id),
    state: String(r.state),
    at: Number(r.at),
  }))
}

function endpoint(value: unknown): string {
  if (!value || value === service) return service
  const url = new URL(required(value))
  ensure(
    url.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password,
    '自定义网关仅支持本机测试地址',
  )
  return url.href
}

function configure(req: Request) {
  const { store, body, hub, data } = req
  const previous = store.getImChannel<BotConfig>('bot')
  if (body.disabled) {
    store.write(() => store.removeImChannel('bot'))
    reconnect(hub)
    safeUnlink(previous?.file)
    return { ok: true }
  }
  const id = required(body.id, '机器人编号', 256)
  const url = endpoint(body.url)
  let createdFile: string | undefined
  const file = body.secret
    ? (createdFile = saveKey(data, required(body.secret, '机器人密钥', 2048)))
    : previous?.id === id && previous.url === url
      ? previous.file
      : undefined
  ensure(file, '请输入此机器人的密钥')
  try {
    store.write(() => {
      store.putImChannel<BotConfig>('bot', { id, url, file })
      const t = body.toggles ?? body
      if (t.chat !== undefined || t.notify !== undefined || t.approveLogin !== undefined) {
        setChannelToggles(store, 'wecom', t)
      }
    })
  } catch (err) {
    safeUnlink(createdFile)
    throw err
  }
  reconnect(hub)
  if (previous && previous.file !== file) safeUnlink(previous.file)
  return { id }
}

export const route: Route = (req) => {
  const { url, method, store, hub, body } = req
  if (!url.pathname.startsWith('/api/im/')) return
  rememberDataDir(hub, req.data)
  const action = url.pathname.slice('/api/im/'.length)
  const personal = wx(hub)

  if (method === 'GET' && action === 'status') {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 30) || 30))
    const bot = store.getImChannel<BotConfig>('bot')
    const publicUrl = req.publicUrl || (url.origin !== 'http://localhost' ? url.origin : undefined)
    const previews = listFirePreviews(store)
    const recentFires = store.listRecentImFires<Fire>(limit)
    const events = recentFires.map((f) => {
      const state = progress(req, f)
      const preview =
        previews.get(f.id) ?? scrubInboundText(store.getMeta<ExternalDelivery>('im-external-queue', f.id)?.text)
      return {
        id: f.id,
        fireId: f.id,
        topic: f.topic,
        topicId: f.topic || undefined,
        project: f.project,
        projectId: f.project,
        source: f.source,
        sourceId: f.source,
        event: f.event,
        ...(f.run ? { run: f.run } : {}),
        at: f.at,
        state,
        status: state,
        ...(preview ? { preview } : {}),
      }
    })
    const deliveries: InboundDeliveryLog[] = [
      ...events.map(
        (e): InboundDeliveryLog => ({
          fireId: e.fireId,
          sourceId: e.sourceId,
          status: e.status,
          httpStatus: 200,
          projectId: e.projectId,
          ...(e.topicId ? { topicId: e.topicId } : {}),
          ...(e.event ? { eventId: e.event } : {}),
          ...(e.preview ? { preview: e.preview } : {}),
          at: e.at,
        }),
      ),
      ...listRejections(hub),
    ]
      .sort((a, b) => b.at - a.at)
      .slice(0, limit)
    return {
      ...(publicUrl ? { publicUrl } : {}),
      bot: bot?.id,
      connection: status(hub),
      personal: { status: personal?.status ?? 'offline', id: personal?.id },
      toggles: { wecom: getChannelToggles(store, 'wecom'), weixin: getChannelToggles(store, 'weixin') },
      bindings: store.listImBindings<Binding>(),
      sources: store.listImSources<Source>().map((s) => projectSource(store, s)),
      events,
      deliveries,
      outgoing: listRecentOutbox(store, limit),
    }
  }
  if (method === 'GET' && action === 'dnd') {
    const project = url.searchParams.get('project') || undefined
    const config = getDndConfig(store, project)
    return { config, quiet: isQuietTime(config), pending: listDigestBuckets(store, project) }
  }
  if (method === 'GET' && action === 'external-queue') {
    return {
      items: listExternalQueue(store, {
        project: url.searchParams.get('project') || undefined,
        state: url.searchParams.get('state') || undefined,
        limit: Number(url.searchParams.get('limit') || 50) || 50,
      }),
    }
  }
  if (method !== 'POST') return

  if (action.startsWith('weixin/')) {
    ensure(personal, '微信连接未启用', 503)
    return personal.login(req, action.slice('weixin/'.length))
  }
  if (action === 'config') return configure(req)
  if (action === 'reconnect') {
    reconnect(hub)
    return { ok: true }
  }
  if (action === 'toggles') {
    ensure(body.channel === 'wecom' || body.channel === 'weixin', '不支持的 IM 渠道')
    return store.write(() => setChannelToggles(store, body.channel as ImChannel, body))
  }
  if (action === 'dnd') {
    if (body.action === 'flush') {
      return {
        flushed: flushDigests(
          hub,
          typeof body.now === 'number' ? body.now : Date.now(),
          body.project,
          body.force === true,
        ),
      }
    }
    return store.write(() => setDndConfig(store, body.project ?? 'global', body))
  }
  if (action === 'prune') return pruneImRetention(hub, body)
  if (action === 'card') {
    const binding = required(body.binding, '绑定编号')
    if (body.kind === 'node-admission') {
      return sendWecomNodeAdmissionCard(hub, binding, {
        taskId: body.taskId ?? uid(),
        nodeId: required(body.nodeId, '节点编号'),
        nodeName: body.nodeName,
        platform: body.platform,
        user: body.user,
        host: body.host,
      })
    }
    if (body.card) return sendWecomCard(hub, binding, body.card)
    return sendWecomApprovalCard(hub, binding, {
      taskId: body.taskId ?? uid(),
      title: required(body.title, '卡片标题', 128),
      summary: required(body.summary, '卡片摘要', 512),
      project: body.project,
      actor: body.actor,
      details: Array.isArray(body.details) ? body.details : undefined,
    })
  }
  if (action === 'bind') {
    const bot = store.needImChannel<BotConfig>('bot').id
    const topic = store.needTopic(required(body.topic))
    ensure(!topic.archived && topic.project === body.project, '话题不属于此项目')
    const actor = required(body.actor, '成员编号', 256)
    const group = body.group === true
    const chat = group ? required(body.chat, '群编号', 256) : actor
    const prior = store
      .listImBindings<Binding>(topic.id)
      .find((row) => row.bot === bot && row.chat === chat && row.actor === actor && row.group === group)
    if (prior) return prior
    return store.write(() =>
      store.putImBinding<Binding>({ id: uid(), bot, chat, actor, group, project: topic.project, topic: topic.id }),
    )
  }
  if (action === 'unbind') {
    const id = required(body.id)
    const filesToRemove: string[] = []
    store.write(() => {
      store.removeImBinding(id)
      for (const source of store.listImSources<Source>()) {
        const meta = getSourceMeta(store, source.id)
        if (source.binding === id) {
          filesToRemove.push(source.file)
          if (meta?.retiring?.file) filesToRemove.push(meta.retiring.file)
          store.removeImSource(source.id)
          store.removeMeta('im-source-meta', source.id)
        } else if (meta?.broadcastGroupIds?.includes(id)) {
          const rest = meta.broadcastGroupIds.filter((gid) => gid !== id)
          const next: SourceMeta = { ...meta }
          if (rest.length) next.broadcastGroupIds = rest
          else delete next.broadcastGroupIds
          store.putMeta('im-source-meta', source.id, next, source.project)
        }
      }
      store.after(() => {
        for (const f of filesToRemove) safeUnlink(f)
      })
    })
    return { ok: true }
  }
  if (action === 'alert') {
    return sendAlert(hub, required(body.project, '项目编号'), required(body.text, '报警正文', 100_000), {
      id: body.id,
      topic: body.topic,
      binding: body.binding,
      urgent: body.urgent === true,
      now: typeof body.now === 'number' ? body.now : undefined,
      digest: typeof body.digest === 'boolean' ? body.digest : undefined,
    })
  }
  if (action === 'test') {
    const channel = body.channel === 'wecom' || body.channel === 'weixin' ? (body.channel as ImChannel) : undefined
    return sendTestMessage(hub, {
      binding: typeof body.binding === 'string' && body.binding.trim() ? body.binding.trim() : undefined,
      channel,
      message: typeof body.message === 'string' ? body.message : undefined,
    })
  }
  const updateExistingSource = () => {
    const existing = store.needImSource<Source>(required(body.id, '来源编号'))
    const prevMeta = getSourceMeta(store, existing.id)
    if (isPartialSourceToggle(body)) {
      const nextMeta = patchSourceMeta(hub, store, existing, prevMeta, body)
      store.write(() => {
        if (Object.keys(nextMeta).length) store.putMeta('im-source-meta', existing.id, nextMeta, existing.project)
        else store.removeMeta('im-source-meta', existing.id)
      })
      return projectSource(store, existing)
    }
    const built = buildSourceConfig(hub, store, body, { source: existing, meta: prevMeta })
    const updated: Source = { ...built.source, id: existing.id, file: existing.file }
    store.write(() => {
      store.putImSource<Source>(updated)
      if (Object.keys(built.meta).length) store.putMeta('im-source-meta', existing.id, built.meta, updated.project)
      else store.removeMeta('im-source-meta', existing.id)
    })
    return projectSource(store, updated)
  }
  if (action === 'source') {
    if (typeof body.id === 'string' && body.id.trim()) return updateExistingSource()
    const built = buildSourceConfig(hub, store, body)
    const id = uid()
    const secret = makeSecret(built.source.kind)
    const file = saveKey(req.data, secret)
    try {
      store.write(() => {
        store.putImSource<Source>({ ...built.source, id, file })
        if (Object.keys(built.meta).length) store.putMeta('im-source-meta', id, built.meta, built.source.project)
      })
    } catch (err) {
      safeUnlink(file)
      throw err
    }
    return {
      id,
      secret,
      path: `/inbound/${id}`,
      topicMode: built.meta.topicMode ?? 'fixed',
      authMode: built.meta.authMode ?? 'hmac',
      pushFinal: built.meta.pushFinal === true,
    }
  }
  if (action === 'source/update') return updateExistingSource()
  if (action === 'source/test') {
    return testSource(req, body)
  }
  if (action === 'rotate-source' || action === 'source/rotate') {
    const source = store.needImSource<Source>(required(body.id, '来源编号'))
    const graceMs = body.graceMs === undefined ? DEFAULT_GRACE_MS : Number(body.graceMs)
    ensure(Number.isFinite(graceMs) && graceMs >= 0 && graceMs <= MAX_GRACE_MS, '轮换宽限期无效')
    const secret = makeSecret(source.kind)
    const newFile = saveKey(req.data, secret)
    const now = Date.now()
    const retiresAt = now + Math.trunc(graceMs)
    const stale: string[] = []
    try {
      store.write(() => {
        const prevMeta = getSourceMeta(store, source.id) ?? {}
        if (prevMeta.retiring?.file) stale.push(prevMeta.retiring.file)
        const nextMeta: SourceMeta = { ...prevMeta }
        if (nextMeta.needsSecret) {
          delete nextMeta.needsSecret
          if (nextMeta.enabled === false && nextMeta.legacyEnabled !== false) nextMeta.enabled = true
        }
        if (graceMs > 0 && source.file) {
          nextMeta.retiring = { file: source.file, retiresAt }
        } else {
          delete nextMeta.retiring
          if (source.file) stale.push(source.file)
        }
        store.putImSource<Source>({ ...source, file: newFile })
        if (Object.keys(nextMeta).length) store.putMeta('im-source-meta', source.id, nextMeta, source.project)
        else store.removeMeta('im-source-meta', source.id)
        store.after(() => {
          for (const f of stale) safeUnlink(f)
        })
      })
    } catch (err) {
      safeUnlink(newFile)
      throw err
    }
    return { id: source.id, secret, retiresAt, path: `/inbound/${source.id}` }
  }
  if (action === 'remove-source') {
    const source = store.needImSource<Source>(required(body.id))
    const filesToRemove: string[] = []
    store.write(() => {
      const meta = getSourceMeta(store, source.id)
      filesToRemove.push(source.file)
      if (meta?.retiring?.file) filesToRemove.push(meta.retiring.file)
      store.removeImSource(source.id)
      store.removeMeta('im-source-meta', source.id)
      store.after(() => {
        for (const f of filesToRemove) safeUnlink(f)
      })
    })
    return { ok: true }
  }
  if (action === 'external-queue/complete') {
    const id = required(body.id, '投递编号', 256)
    const nextState = body.state ?? 'completed'
    ensure(['claimed', 'completed', 'failed'].includes(nextState), '不支持的队列状态')
    const answer = body.reply !== undefined ? required(body.reply, '公开答复', 2000) : undefined
    return store.write(() => {
      const item = store.getMeta<ExternalDelivery>('im-external-queue', id)
      ensure(item, '外部队列投递不存在', 404, 'NOT_FOUND')
      const updated: ExternalDelivery = {
        ...item,
        state: nextState,
        ...(answer !== undefined ? { answer } : {}),
        updatedAt: Date.now(),
      }
      store.putMeta('im-external-queue', id, updated, item.project)
      const fire = store.getImFire<Fire>(id)
      if (fire?.run && fire.topic) {
        const rcpt = store.getReceipt(fire.run)
        if (rcpt) store.putReceipt({ ...rcpt, state: nextState })
      }
      hub.changed()
      return updated
    })
  }
}
