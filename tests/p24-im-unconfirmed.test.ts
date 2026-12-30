import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Job } from '../src/contracts/protocol.ts'
import { available, type Binding } from '../src/modules/im/core.ts'
import {
  attach as attachIm,
  flushDigests,
  publicRoute as imPublicRoute,
  route as imRoute,
  sendAlert,
} from '../src/modules/im/index.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { attach as attachWork, fire as fireSchedule, route as workRoute } from '../src/modules/work.ts'
import { startTestHost } from './rig.ts'

async function waitFor<T>(probe: () => T): Promise<NonNullable<T>> {
  for (let i = 0; i < 300; i++) {
    const v = probe()
    if (v) return v as NonNullable<T>
    await delay(10)
  }
  assert.fail('timed out waiting for condition')
}

function signTychoV1(secret: string, eventId: string, body: string, project = '') {
  const stamp = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', secret).update(['v1', stamp, eventId, project, body].join('\n')).digest('hex')
  return {
    'content-type': 'application/json',
    'x-tycho-timestamp': stamp,
    'x-tycho-event-id': eventId,
    'x-tycho-project': project,
    'x-tycho-signature': sig,
  }
}

async function setupHost(t: test.TestContext) {
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(gateway, 'listening')
  const wsPort = (gateway.address() as { port: number }).port
  const rig = await startTestHost(undefined, {
    prefix: 'tycho-p24-im-',
    routes: [imRoute, workRoute],
    publicRoute: imPublicRoute,
  })
  const { data, hub, store, url, req: api, close } = rig
  const jobs: Job[] = []
  const frames: Frame[] = []
  let socket!: WebSocket
  const stopIm = attachIm(hub)
  const stopWork = attachWork(hub)

  t.after(async () => {
    stopIm()
    stopWork()
    for (const c of gateway.clients) c.terminate()
    gateway.close()
    await close()
  })

  gateway.on('connection', (ws) => {
    socket = ws
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame
      frames.push(f)
      ws.send(JSON.stringify({ headers: f.headers, errcode: 0, body: { msgid: `m-${f.headers.req_id}` } }))
    })
  })

  await api('im/config', { id: 'bot', secret: 'sec', url: `ws://127.0.0.1:${wsPort}` })
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_subscribe'))
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'native', label: 'native' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} },
  )

  const parent = hub.project({ name: 'TY-cluster', node: 'n1', driver: 'native', cwd: data })
  const child = hub.project({ name: '线上数据服务与任务', parent: parent.id, node: 'n1', driver: 'native', cwd: data })
  return { data, hub, store, url, api, jobs, frames, getSocket: () => socket, parent, child }
}

test('P24-1: group binding with topic_id="" passes available() and works end-to-end across Webhook session pushFinal, notify, Schedule, DND & test', async (t) => {
  const { hub, store, url, api, jobs, frames, getSocket, parent, child } = await setupHost(t)
  assert.equal(store.listTopics(parent.id).length, 0)
  assert.equal(store.listTopics(child.id).length, 0)

  // Non-group (DM) binding still requires a real topic
  const dmNoTopic = await api('im/bind', { project: parent.id, topic: '', actor: 'owner', group: false })
  assert.equal(dmNoTopic.status, 400)
  assert.equal(available(hub, { group: false, project: parent.id, topic: '' }), false)

  // Group binding with topic="" created cleanly with ZERO zombie topics
  const grpRes = await api('im/bind', { project: parent.id, topic: '', chat: 'wr-pure-broadcast', group: true })
  assert.equal(grpRes.status, 200)
  const grp = grpRes.body as Binding
  assert.equal(grp.group, true)
  assert.equal(grp.topic, '')
  assert.equal(grp.project, parent.id)
  assert.equal(available(hub, grp), true)
  assert.equal(store.listTopics(parent.id).length, 0)

  // 1. POST /api/im/test works on topicless group binding
  const testRes = await api('im/test', { binding: grp.id, message: '无话题群测试通知' })
  assert.equal(testRes.status, 200)
  assert.equal(testRes.body.ok, true)
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('无话题群测试通知')))

  // 2. Webhook notify (topic="", broadcastGroupIds=[grp.id]) delivers cleanly
  const notifySrc = (await api('im/source', {
    name: '纯群通知源', mode: 'notify', project: child.id, topic: '', broadcastGroupIds: [grp.id],
  })).body
  const notifyPayload = JSON.stringify({ msg: '盘后纯通知到达' })
  const rNotify = await fetch(`${url}${notifySrc.path}`, {
    method: 'POST', headers: signTychoV1(notifySrc.secret, 'p24-notify-1', notifyPayload), body: notifyPayload,
  })
  assert.equal(rNotify.status, 200)
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('盘后纯通知到达')))
  assert.equal(store.listTopics(child.id).length, 0)

  // 3. Webhook session (topicMode='new', pushFinal=true) broadcasts final AI answer cleanly to topicless Parent group
  const sessSrc = (await api('im/source', {
    name: '线上巡检AI', mode: 'session', project: child.id, topicMode: 'new',
    instruction: '汇总巡检结论', broadcastGroupIds: [grp.id], pushFinal: true,
  })).body
  const sessPayload = JSON.stringify({ title: '指标检查', cpu: 82 })
  assert.equal(
    (await fetch(`${url}${sessSrc.path}`, {
      method: 'POST', headers: signTychoV1(sessSrc.secret, 'p24-sess-1', sessPayload), body: sessPayload,
    })).status,
    200,
  )
  assert.equal(jobs.length, 1)
  const run1 = jobs[0]!.command.op === 'send' ? jobs[0]!.command.input.id : ''
  hub.receive('n1', { id: randomUUID(), topic: jobs[0]!.topic.id, event: { type: 'answer', id: run1, turn: run1, text: '巡检完成：服务正常' } })
  hub.receive('n1', { id: randomUUID(), topic: jobs[0]!.topic.id, event: { type: 'end', id: run1, turn: run1, state: 'completed' } })
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('巡检完成：服务正常')))

  // 4. Schedule (independent + broadcastGroups=[grp.id]) broadcasts cleanly to topicless Parent group
  const due = Date.now() + 30_000
  const rule = (await api('schedule', {
    project: child.id, mode: 'independent', title: '无话题定时播报', text: '生成日报',
    kind: 'once', runAt: due, broadcastGroups: [grp.id],
  })).body
  const fired = fireSchedule(hub, rule.id, false, due)!
  hub.receive('n1', { id: randomUUID(), topic: fired.topic!, event: { type: 'answer', id: fired.id, turn: fired.id, text: '定时日报已生成' } })
  hub.receive('n1', { id: randomUUID(), topic: fired.topic!, event: { type: 'end', id: fired.id, turn: fired.id, state: 'completed' } })
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('定时日报已生成')))

  // 5. DND defer + flushDigests works cleanly when binding.topic === ''
  await api('im/dnd', { project: parent.id, enabled: true, start: '00:00', end: '23:59', utcOffsetMinutes: 0 })
  const deferred = sendAlert(hub, parent.id, '免打扰摘要测试', { binding: grp.id })
  assert.equal(deferred.deferred, true)
  assert.equal(flushDigests(hub, Date.now(), parent.id, true), 1)
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('免打扰摘要测试')))
  await api('im/dnd', { project: parent.id, enabled: false })

  // 6. Inbound WeCom @bot in topicless broadcast group responds cleanly without crashing
  store.putMeta('im-group-policy', grp.id, { enabled: true, allowAllSenders: true, allowedSenders: [] }, parent.id)
  getSocket().send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-pure-grp' },
    body: {
      msgid: 'm-pure-grp', aibotid: 'bot', from: { userid: 'alice' },
      chatid: 'wr-pure-broadcast', chattype: 'group', mentioned_bot: true,
      msgtype: 'text', text: { content: '@bot hello' },
    },
  }))
  const replyFrame = await waitFor(() => frames.find((f) => f.headers.req_id === 'req-pure-grp' && f.body?.stream?.finish))
  assert.ok(replyFrame.body.stream.content.includes('仅绑定为通知广播目标'))

  // 7. Archiving the project makes the topicless group binding unavailable
  hub.project({ id: parent.id, archived: true })
  assert.equal(available(hub, grp), false)
})

test('P24-2: deleting a topic sets topic_id="" and PRESERVES group bindings (broadcast still succeeds), while deleting DM bindings & full project delete', async (t) => {
  const { hub, store, url, api, jobs, frames, parent, child } = await setupHost(t)
  const zombieTopic = hub.topic({ project: parent.id, name: '外部入站通道' })
  const grp = (await api('im/bind', {
    project: parent.id, topic: zombieTopic.id, actor: 'owner', chat: 'wr-keep-alive', group: true,
  })).body as Binding
  const dmTopic = hub.topic({ project: parent.id, name: '私聊话题' })
  const dm = (await api('im/bind', {
    project: parent.id, topic: dmTopic.id, actor: 'owner', group: false,
  })).body as Binding

  const sessSrc = (await api('im/source', {
    name: 'DM-生产播报', mode: 'session', project: child.id, topicMode: 'new',
    instruction: '分析生产播报', broadcastGroupIds: [grp.id], pushFinal: true,
  })).body
  const notifySrc = (await api('im/source', {
    name: '直连群通知', mode: 'notify', project: parent.id, topic: '', binding: grp.id,
  })).body

  // Delete zombieTopic WITHOUT cascadeIm -> succeeds cleanly, sets grp.topic = '', preserves grp & both webhooks!
  hub.deleteTopic({ id: zombieTopic.id })
  assert.equal(store.getTopic(zombieTopic.id), undefined)
  const survivingGrp = store.getImBinding<Binding>(grp.id)
  assert.ok(survivingGrp, 'group binding MUST survive topic deletion')
  assert.equal(survivingGrp.topic, '')
  assert.equal(available(hub, survivingGrp), true)
  assert.ok(store.getImSource(sessSrc.id), 'session webhook referencing preserved group must survive')
  assert.ok(store.getImSource(notifySrc.id), 'notify webhook bound to preserved group must survive')

  // Broadcast through survivingGrp STILL succeeds after zombieTopic is gone!
  const payload = JSON.stringify({ title: '删僵尸话题后播报' })
  assert.equal(
    (await fetch(`${url}${sessSrc.path}`, {
      method: 'POST', headers: signTychoV1(sessSrc.secret, 'after-del-1', payload), body: payload,
    })).status,
    200,
  )
  const sendJob = jobs.find((j) => j.command.op === 'send')!
  assert.ok(sendJob && sendJob.command.op === 'send')
  const runId = sendJob.command.input.id
  hub.receive('n1', { id: randomUUID(), topic: sendJob.topic.id, event: { type: 'answer', id: runId, turn: runId, text: '僵尸话题已删但群播报畅通' } })
  hub.receive('n1', { id: randomUUID(), topic: sendJob.topic.id, event: { type: 'end', id: runId, turn: runId, state: 'completed' } })
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('僵尸话题已删但群播报畅通')))

  // Direct notify webhook bound to preserved grp also delivers cleanly after zombieTopic is deleted
  const directPayload = JSON.stringify({ msg: '直连群通知依然可达' })
  assert.equal(
    (await fetch(`${url}${notifySrc.path}`, {
      method: 'POST', headers: signTychoV1(notifySrc.secret, 'after-del-notify-1', directPayload), body: directPayload,
    })).status,
    200,
  )
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('直连群通知依然可达')))

  // Deleting dmTopic STILL requires cascadeIm and deletes the DM binding
  assert.throws(() => hub.deleteTopic({ id: dmTopic.id }), (e: any) => e?.code === 'IM_BINDING_ACTIVE')
  hub.deleteTopic({ id: dmTopic.id, cascadeIm: true })
  assert.equal(store.getImBinding(dm.id), undefined)

  // Deleting the whole parent project (+ subprojects) deletes the preserved topicless group binding
  hub.deleteProject({ id: parent.id, confirmName: parent.name, includeSubprojects: true, cascadeIm: true })
  assert.equal(store.getImBinding(grp.id), undefined)
  assert.equal(store.getImSource(sessSrc.id), undefined)
  assert.equal(store.getImSource(notifySrc.id), undefined)
})

test('P24-3: POST /api/im/binding/unbind-topic detaches group topic cleanly and rejects non-group bindings', async (t) => {
  const { hub, store, api, parent } = await setupHost(t)
  const anchorTopic = hub.topic({ project: parent.id, name: '旧锚点话题' })
  const grp = (await api('im/bind', {
    project: parent.id, topic: anchorTopic.id, actor: 'owner', chat: 'wr-detach', group: true,
  })).body as Binding
  const dm = (await api('im/bind', {
    project: parent.id, topic: anchorTopic.id, actor: 'owner', group: false,
  })).body as Binding

  // Unbinding topic on a group binding succeeds and is idempotent
  const detached = await api('im/binding/unbind-topic', { id: grp.id })
  assert.equal(detached.status, 200)
  assert.equal(detached.body.id, grp.id)
  assert.equal(detached.body.topic, '')
  assert.equal(store.needImBinding<Binding>(grp.id).topic, '')
  assert.equal(available(hub, store.needImBinding<Binding>(grp.id)), true)

  const again = await api('im/binding/unbind-topic', { id: grp.id })
  assert.equal(again.status, 200)
  assert.equal(again.body.topic, '')

  // Non-group (DM) binding is rejected with 400 GROUP_BINDING_REQUIRED and untouched
  const rejected = await api('im/binding/unbind-topic', { id: dm.id })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.code, 'GROUP_BINDING_REQUIRED')
  assert.equal(store.needImBinding<Binding>(dm.id).topic, anchorTopic.id)

  // Missing binding returns 404
  const missing = await api('im/binding/unbind-topic', { id: 'nonexistent-binding' })
  assert.equal(missing.status, 404)
})

test('P24-4: legacy webhook modes (record/external) & external-queue are pruned; Webhooks & Timeline UX invariants hold', async (t) => {
  const { hub, api, parent } = await setupHost(t)
  const topic = hub.topic({ project: parent.id, name: 'Main' })
  const grp = (await api('im/bind', { project: parent.id, topic: '', chat: 'wr-p24-4', group: true })).body as Binding

  // Legacy modes rejected cleanly with 400
  assert.equal((await api('im/source', { name: 'BadRec', project: parent.id, topic: topic.id, mode: 'record' })).status, 400)
  assert.equal((await api('im/source', { name: 'BadExt', project: parent.id, mode: 'external' })).status, 400)

  // Default mode when omitted: 'session' with instruction, 'notify' with binding / group-only hint
  const defSess = await api('im/source', {
    name: 'DefaultSession', project: parent.id, topicMode: 'new', instruction: 'Handle event',
  })
  assert.equal(defSess.status, 200)
  const statusAfter = (await api('im/status')).body
  assert.equal(statusAfter.sources.find((s: any) => s.id === defSess.body.id)?.mode, 'session')

  const defNotify = await api('im/source', { name: 'DefaultNotify', project: parent.id, broadcastGroupIds: [grp.id] })
  assert.equal(defNotify.status, 200)
  const statusAfter2 = (await api('im/status')).body
  assert.equal(statusAfter2.sources.find((s: any) => s.id === defNotify.body.id)?.mode, 'notify')

  // Updating existing source to legacy mode is also rejected with 400
  assert.equal((await api('im/source/update', { id: defSess.body.id, mode: 'record' })).status, 400)
  assert.equal((await api('im/source/update', { id: defSess.body.id, mode: 'external' })).status, 400)

  // External-queue endpoints no longer exist (404)
  assert.equal((await api('im/external-queue')).status, 404)
  assert.equal((await api('im/external-queue/complete', { id: 'x', state: 'completed' })).status, 404)

  // Static contract check on WebhooksPage, WebhookEditDialog, ChannelsPage, Timeline, ChatView, and store
  const root = join(import.meta.dirname, '..')
  const [whPage, whDialog, channelsSrc, timelineSrc, turnActivitySrc, chatViewSrc, storeSrc] = await Promise.all([
    readFile(join(root, 'src/web/components/settings/WebhooksPage.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/settings/WebhookEditDialog.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/settings/ChannelsPage.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/chat/Timeline.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/chat/TurnActivity.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/chat/ChatView.tsx'), 'utf8'),
    readFile(join(root, 'src/web/lib/store.ts'), 'utf8'),
  ])
  for (const [label, src] of [['WebhooksPage.tsx', whPage], ['WebhookEditDialog.tsx', whDialog]] as const) {
    assert.doesNotMatch(src, /external-queue|leadRoutes|broadcastGroups|mode === 'record'|mode === 'external'|'record'|'external'/, `${label} still has legacy webhook references`)
  }
  assert.match(channelsSrc, /if \(b\.group && !b\.topic\)/)
  assert.match(channelsSrc, /trLabel\('Project group', '项目群聊'\)/)
  assert.match(timelineSrc, /resend-unconfirmed-btn/)
  assert.match(timelineSrc, /重新发送未确认消息/)
  assert.match(timelineSrc, /该消息尚未确认送达，直接重发可能重复执行。确认重新发送吗？/)
  assert.match(timelineSrc, /确认重新发送/)
  assert.match(timelineSrc, /!hasItems && initialLoaded &&/)
  assert.match(timelineSrc, /useLayoutEffect\(\(\) => \{\s*setSelMenu\(null\);/)
  assert.match(turnActivitySrc, /className="max-w-\[min\(460px,90vw\)\]"/)
  assert.match(chatViewSrc, /export function clearTopicEntriesCache\(\)/)
  assert.match(chatViewSrc, /sessionStore\.onDisconnect\(clearTopicEntriesCache\)/)
  assert.match(storeSrc, /for \(const fn of this\.disconnectListeners\) fn\(\)/)
})
