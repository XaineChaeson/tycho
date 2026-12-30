import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import type { Job } from '../src/contracts/protocol.ts'
import { Fault } from '../src/contracts/errors.ts'
import {
  attach as attachIm,
  flushDigests,
  publicRoute as imPublicRoute,
  route as imRoute,
  TURN_BROADCAST_NS,
} from '../src/modules/im/index.ts'
import { registerTurnBroadcast } from '../src/modules/im/broadcast.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { sendMail } from '../src/modules/mail.ts'
import { attach as attachWork, fire as fireSchedule, getRule, route as workRoute, saveRule } from '../src/modules/work.ts'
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

async function setupUnifiedHost(t: test.TestContext) {
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(gateway, 'listening')
  const wsPort = (gateway.address() as { port: number }).port
  const hostRig = await startTestHost(undefined, {
    prefix: 'tycho-p23-triggers-',
    routes: [imRoute, workRoute],
    publicRoute: imPublicRoute,
  })
  const { data, hub, store, url, req: api, close } = hostRig
  const jobs: Job[] = []
  const frames: Frame[] = []
  let stopIm = attachIm(hub)
  const stopWork = attachWork(hub)

  t.after(async () => {
    stopIm()
    stopWork()
    for (const c of gateway.clients) c.terminate()
    gateway.close()
    await close()
  })

  gateway.on('connection', (ws) => {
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
  const other = hub.project({ name: 'ExternalProj', node: 'n1', driver: 'native', cwd: data })
  const parentTopic = hub.topic({ project: parent.id, name: '集群主群会话' })
  const otherTopic = hub.topic({ project: other.id, name: '外部会话' })

  const parentGrp = (await api('im/bind', { project: parent.id, topic: parentTopic.id, actor: 'owner', chat: 'wr-cluster', group: true })).body
  const otherGrp = (await api('im/bind', { project: other.id, topic: otherTopic.id, actor: 'owner', chat: 'wr-other', group: true })).body

  const reattachIm = async () => {
    stopIm()
    stopIm = attachIm(hub)
    await waitFor(() => frames.filter((f) => f.cmd === 'aibot_subscribe').length >= 2)
  }

  return {
    data,
    hub,
    store,
    url,
    api,
    jobs,
    frames,
    parent,
    child,
    other,
    parentTopic,
    otherTopic,
    parentGrp,
    otherGrp,
    stopIm: () => stopIm(),
    startIm: () => { stopIm = attachIm(hub) },
    reattachIm,
  }
}

test('P23-1: notify webhook with empty topic delivers cleanly to Parent/own IM group with zero zombie topic', async (t) => {
  const ctx = await setupUnifiedHost(t)
  const { store, url, api, frames, child, parentGrp, otherGrp } = ctx
  assert.equal(store.listTopics(child.id).length, 0)

  // Unrelated project group binding must be rejected
  const bad = await api('im/source', {
    name: '越权群转发',
    mode: 'notify',
    project: child.id,
    topic: '',
    broadcastGroupIds: [otherGrp.id],
  })
  assert.equal(bad.status, 409)

  // Child Lead notify webhook with empty topic targeting Parent WeCom group
  const created = await api('im/source', {
    name: '盘后播报',
    mode: 'notify',
    project: child.id,
    topic: '',
    broadcastGroupIds: [parentGrp.id],
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.pushFinal, false)
  assert.equal(store.listTopics(child.id).length, 0)

  const payload = JSON.stringify({ title: '盘后结算完成', status: 'ok' })
  const res = await fetch(`${url}${created.body.path}`, {
    method: 'POST',
    headers: signTychoV1(created.body.secret, 'notify-empty-1', payload),
    body: payload,
  })
  assert.equal(res.status, 200)
  const json = (await res.json()) as any
  assert.equal(json.receipts[0].duplicate, false)
  assert.equal(json.receipts[0].topic_id, undefined)
  assert.equal(store.listTopics(child.id).length, 0, 'notify webhook must never create a zombie topic')

  const pushed = await waitFor(() =>
    frames.find((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('盘后结算完成')),
  )
  assert.equal(pushed.body.chatid, 'wr-cluster')
  assert.ok(pushed.body.markdown.content.includes(`【${child.name}】`), 'header must format cleanly without zombie topic')

  // Self-test also works cleanly on empty-topic notify source
  const selfTest = await api('im/source/test', { id: created.body.id, message: '自检通知测试' })
  assert.equal(selfTest.status, 200)
  assert.equal(selfTest.body.ok, true)
  assert.equal(selfTest.body.topicId, undefined)
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('自检通知测试')))
  assert.equal(store.listTopics(child.id).length, 0)
})

test('P23-2: session webhook pushFinal broadcasts AI final answer to Parent group, suppresses raw JSON, respects mid-flight toggle, DND & restart replay', async (t) => {
  const ctx = await setupUnifiedHost(t)
  const { hub, store, url, api, jobs, frames, child, parentGrp } = ctx

  // 1. Quiet-by-default session webhook (pushFinal omitted/false): NEVER pushes raw JSON or AI answer to group
  const quietSrc = (
    await api('im/source', {
      name: '静默告警分析',
      mode: 'session',
      project: child.id,
      topicMode: 'new',
      instruction: '仅在 Tycho 内部排查，不外发。',
      broadcastGroupIds: [parentGrp.id],
    })
  ).body
  assert.equal(quietSrc.pushFinal, false)
  const quietPayload = JSON.stringify({ secret_token: 'RAW_QUIET_SECRET', msg: 'quiet-alert' })
  assert.equal(
    (
      await fetch(`${url}${quietSrc.path}`, {
        method: 'POST',
        headers: signTychoV1(quietSrc.secret, 'evt-quiet-1', quietPayload),
        body: quietPayload,
      })
    ).status,
    200,
  )
  assert.equal(jobs.length, 1)
  const quietRun = jobs[0]!.command.op === 'send' ? jobs[0]!.command.input.id : ''
  assert.equal(store.getMeta(TURN_BROADCAST_NS, quietRun), undefined)
  hub.receive('n1', {
    id: randomUUID(),
    topic: jobs[0]!.topic.id,
    event: { type: 'answer', id: quietRun, turn: quietRun, text: '内部静默结论' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: jobs[0]!.topic.id,
    event: { type: 'end', id: quietRun, turn: quietRun, state: 'completed' },
  })
  await delay(60)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 0)

  // 2. Opt-in pushFinal: true on Child Lead (topicMode: 'new') -> broadcasts AI final answer (NOT raw JSON!) to Parent WeCom group
  const liveSrc = (
    await api('im/source', {
      name: '线上故障巡检',
      mode: 'session',
      project: child.id,
      topicMode: 'new',
      instruction: '分析根因并给出恢复结论',
      broadcastGroupIds: [parentGrp.id],
      pushFinal: true,
    })
  ).body
  assert.equal(liveSrc.pushFinal, true)
  const statusSrc = (await api('im/status')).body.sources.find((s: any) => s.id === liveSrc.id)
  assert.equal(statusSrc.pushFinal, true)
  assert.deepEqual(statusSrc.broadcastGroupIds, [parentGrp.id])

  const rawSecretPayload = JSON.stringify({ title: '磁盘告警', internal_raw: 'TOP_SECRET_RAW_JSON_999', host: 'gpu-07' })
  const r1 = await fetch(`${url}${liveSrc.path}`, {
    method: 'POST',
    headers: signTychoV1(liveSrc.secret, 'evt-push-1', rawSecretPayload),
    body: rawSecretPayload,
  })
  assert.equal(r1.status, 200)
  const fire1 = ((await r1.json()) as any).receipts[0]
  assert.equal(jobs.length, 2)
  const job1 = jobs[1]!
  assert.equal(job1.topic.id, fire1.topic_id)
  const run1 = job1.command.op === 'send' ? job1.command.input.id : ''

  // Verify user event detail.origin provenance
  const userEv1 = store
    .readEvents(0, job1.topic.id)
    .find((c) => c.type === 'entry' && c.entry.type === 'user' && c.entry.id === run1)
  assert.equal(userEv1?.type, 'entry')
  assert.deepEqual((userEv1.entry.detail as any)?.origin, {
    kind: 'webhook',
    label: '线上故障巡检',
    sourceId: liveSrc.id,
  })

  // Raw JSON MUST NOT be pushed before AI finishes
  await delay(50)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 0)
  assert.ok(store.getMeta(TURN_BROADCAST_NS, run1))

  // Intermediate answer overwritten by final answer; broadcast fires once on completed end
  hub.receive('n1', {
    id: randomUUID(),
    topic: job1.topic.id,
    event: { type: 'answer', id: run1, turn: run1, text: '正在检查磁盘日志…' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job1.topic.id,
    event: { type: 'answer', id: run1, turn: run1, text: '根因已确认：gpu-07 日志占满，已完成清理并恢复。' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job1.topic.id,
    event: { type: 'end', id: run1, turn: run1, state: 'completed' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job1.topic.id,
    event: { type: 'end', id: run1, turn: run1, state: 'completed' },
  })

  const sent1 = await waitFor(() =>
    frames.find((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('根因已确认')),
  )
  assert.equal(sent1.body.chatid, 'wr-cluster')
  assert.ok(sent1.body.markdown.content.includes(child.name))
  assert.ok(!sent1.body.markdown.content.includes('TOP_SECRET_RAW_JSON_999'), 'raw webhook JSON must never leak to group')
  assert.ok(!sent1.body.markdown.content.includes('正在检查磁盘日志'), 'must push final answer only')
  assert.equal(store.getMeta(TURN_BROADCAST_NS, run1), undefined)
  await delay(40)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 1, 'must fire at most once')

  // 3. Live mid-flight pushFinal: false toggle via lightweight POST /api/im/source { id, pushFinal: false }
  const r2 = await fetch(`${url}${liveSrc.path}`, {
    method: 'POST',
    headers: signTychoV1(liveSrc.secret, 'evt-push-2', JSON.stringify({ title: '敏感事件' })),
    body: JSON.stringify({ title: '敏感事件' }),
  })
  assert.equal(r2.status, 200)
  const job2 = jobs[2]!
  const run2 = job2.command.op === 'send' ? job2.command.input.id : ''
  assert.ok(store.getMeta(TURN_BROADCAST_NS, run2))

  // Flip pushFinal OFF mid-flight using partial toggle payload
  const toggledOff = await api('im/source', { id: liveSrc.id, pushFinal: false })
  assert.equal(toggledOff.status, 200)
  assert.equal(toggledOff.body.pushFinal, false)
  assert.equal(toggledOff.body.name, '线上故障巡检')
  assert.equal(toggledOff.body.instruction, '分析根因并给出恢复结论')
  assert.deepEqual(toggledOff.body.broadcastGroupIds, [parentGrp.id])

  hub.receive('n1', {
    id: randomUUID(),
    topic: job2.topic.id,
    event: { type: 'answer', id: run2, turn: run2, text: '机密排查细节_DO_NOT_BROADCAST' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job2.topic.id,
    event: { type: 'end', id: run2, turn: run2, state: 'completed' },
  })
  await delay(60)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 1, 'mid-flight pushFinal=false must block push')
  assert.equal(store.getMeta(TURN_BROADCAST_NS, run2), undefined)

  // 4. Re-enable pushFinal, verify cancelled/failed turns clean up without pushing partial output
  const toggledOn = await api('im/source', { id: liveSrc.id, pushFinal: true })
  assert.equal(toggledOn.status, 200)
  assert.equal(toggledOn.body.pushFinal, true)

  const r3 = await fetch(`${url}${liveSrc.path}`, {
    method: 'POST',
    headers: signTychoV1(liveSrc.secret, 'evt-push-3', JSON.stringify({ title: '取消测试' })),
    body: JSON.stringify({ title: '取消测试' }),
  })
  assert.equal(r3.status, 200)
  const job3 = jobs[3]!
  const run3 = job3.command.op === 'send' ? job3.command.input.id : ''
  hub.receive('n1', {
    id: randomUUID(),
    topic: job3.topic.id,
    event: { type: 'answer', id: run3, turn: run3, text: '半成品输出_NEVER_PUSH' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job3.topic.id,
    event: { type: 'end', id: run3, turn: run3, state: 'cancelled' },
  })
  await delay(50)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 1)
  assert.equal(store.getMeta(TURN_BROADCAST_NS, run3), undefined)

  // 5. DND quiet hours + digest flush works cleanly for Child Lead -> Parent group broadcast
  await api('im/dnd', { project: child.id, enabled: true, start: '00:00', end: '23:59', utcOffsetMinutes: 0 })
  const r4 = await fetch(`${url}${liveSrc.path}`, {
    method: 'POST',
    headers: signTychoV1(liveSrc.secret, 'evt-push-4', JSON.stringify({ title: '夜间告警' })),
    body: JSON.stringify({ title: '夜间告警' }),
  })
  assert.equal(r4.status, 200)
  const job4 = jobs[4]!
  const run4 = job4.command.op === 'send' ? job4.command.input.id : ''
  hub.receive('n1', {
    id: randomUUID(),
    topic: job4.topic.id,
    event: { type: 'answer', id: run4, turn: run4, text: '夜间巡检结论：延迟恢复正常' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job4.topic.id,
    event: { type: 'end', id: run4, turn: run4, state: 'completed' },
  })
  await delay(50)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 1, 'must defer during DND quiet hours')
  assert.equal(flushDigests(hub, Date.now(), child.id, true), 1)
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('夜间巡检结论')))
  await api('im/dnd', { project: child.id, enabled: false })

  // 6. Durable cursor replay after restart delivers missed turn-completion broadcast
  ctx.stopIm()
  const r5 = await fetch(`${url}${liveSrc.path}`, {
    method: 'POST',
    headers: signTychoV1(liveSrc.secret, 'evt-push-5', JSON.stringify({ title: '重启恢复测试' })),
    body: JSON.stringify({ title: '重启恢复测试' }),
  })
  assert.equal(r5.status, 200)
  const job5 = jobs[5]!
  const run5 = job5.command.op === 'send' ? job5.command.input.id : ''
  hub.receive('n1', {
    id: randomUUID(),
    topic: job5.topic.id,
    event: { type: 'answer', id: run5, turn: run5, text: '重启回放最终报告' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job5.topic.id,
    event: { type: 'end', id: run5, turn: run5, state: 'completed' },
  })
  assert.ok(store.getMeta(TURN_BROADCAST_NS, run5))
  ctx.startIm()
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('重启回放最终报告')))
  assert.equal(store.getMeta(TURN_BROADCAST_NS, run5), undefined)
})

test('P23-3: schedule conversation mode targets topic directly without work item and stamps schedule origin', async (t) => {
  const ctx = await setupUnifiedHost(t)
  const { hub, store, api, jobs, child, otherTopic } = ctx
  const directTopic = hub.topic({ project: child.id, name: '值班主对话' })
  const archivedCreated = hub.topic({ project: child.id, name: '已归档对话' })
  const archivedTopic = hub.topic({ id: archivedCreated.id, archived: true })
  assert.equal(archivedTopic.archived, true)
  assert.equal(store.listWork(child.id).length, 0)

  const due = Date.now() + 30_000
  // Owner-only guard remains enforced for direct-topic conversation schedules
  assert.throws(
    () =>
      saveRule(hub, {
        project: child.id,
        mode: 'conversation',
        topic: directTopic.id,
        title: 'AI 越权直连话题',
        text: 'nope',
        kind: 'once',
        runAt: due,
        source: 'ai',
      }),
    (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'CONVERSATION_SCHEDULE_OWNER_ONLY',
  )

  // Cross-project and archived topics rejected
  assert.throws(() =>
    saveRule(hub, { project: child.id, mode: 'conversation', topic: otherTopic.id, title: '跨项目', text: 'x', kind: 'once', runAt: due }),
  )
  assert.throws(() =>
    saveRule(hub, { project: child.id, mode: 'conversation', topic: archivedTopic.id, title: '已归档', text: 'x', kind: 'once', runAt: due }),
  )

  // Create direct-topic conversation schedule via HTTP API with ZERO work items
  const saved = await api('schedule', {
    project: child.id,
    mode: 'conversation',
    topic: directTopic.id,
    title: '每日收盘复盘',
    text: '汇总今日收盘与异常指标',
    kind: 'once',
    runAt: due,
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.work, undefined)
  assert.equal(saved.body.topic, directTopic.id)

  const topicsBefore = store.listTopics(child.id).length
  const run = fireSchedule(hub, saved.body.id, false, due)!
  assert.equal(run.topic, directTopic.id)
  assert.equal(store.listTopics(child.id).length, topicsBefore, 'conversation schedule must reuse target topic')
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]!.topic.id, directTopic.id)

  const userEv = store
    .readEvents(0, directTopic.id)
    .find((c) => c.type === 'entry' && c.entry.type === 'user' && c.entry.id === run.id)
  assert.equal(userEv?.type, 'entry')
  assert.deepEqual((userEv.entry.detail as any)?.origin, {
    kind: 'schedule',
    label: '每日收盘复盘',
    sourceId: saved.body.id,
  })
})

test('P23-4: schedule broadcastGroups + pushResult pushes completed answer to Parent group and respects pushResult=false', async (t) => {
  const ctx = await setupUnifiedHost(t)
  const { hub, store, api, jobs, frames, child, parentGrp, otherGrp } = ctx
  const due = Date.now() + 30_000

  // Unrelated project's group binding must be rejected
  assert.throws(
    () =>
      saveRule(hub, {
        project: child.id,
        mode: 'independent',
        title: '越权群广播',
        text: 'ping',
        kind: 'once',
        runAt: due,
        broadcastGroups: [otherGrp.id],
      }),
    (e: unknown) => e instanceof Fault && e.status === 409,
  )

  // 1. Default pushResult=true when broadcastGroups is provided on Child Lead -> broadcasts to Parent group
  const rPush = (
    await api('schedule', {
      project: child.id,
      mode: 'independent',
      title: '早盘健康巡检',
      text: '检查核心集群健康度',
      kind: 'once',
      runAt: due,
      broadcastGroups: [parentGrp.id],
    })
  ).body
  assert.equal(rPush.pushResult, true)
  assert.deepEqual(rPush.broadcastGroups, [parentGrp.id])

  const fire1 = fireSchedule(hub, rPush.id, false, due)!
  assert.equal(getRule(hub, rPush.id)?.enabled, false, 'one-shot rule disables after firing')
  assert.ok(store.getMeta(TURN_BROADCAST_NS, fire1.id))
  const job1 = jobs[0]!
  hub.receive('n1', {
    id: randomUUID(),
    topic: job1.topic.id,
    event: { type: 'answer', id: fire1.id, turn: fire1.id, text: '早盘巡检通过：全部服务 P99 < 20ms。' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: job1.topic.id,
    event: { type: 'end', id: fire1.id, turn: fire1.id, state: 'completed' },
  })

  const sent = await waitFor(() =>
    frames.find((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('早盘巡检通过')),
  )
  assert.equal(sent.body.chatid, 'wr-cluster')
  assert.ok(sent.body.markdown.content.includes('定时任务结果 · 早盘健康巡检'))
  assert.equal(store.getMeta(TURN_BROADCAST_NS, fire1.id), undefined)

  // 2. Explicit pushResult=false at creation time suppresses broadcast registration completely
  const rQuiet = (
    await api('schedule', {
      project: child.id,
      mode: 'independent',
      title: '内部静默巡检',
      text: '内部自检',
      kind: 'once',
      runAt: due,
      broadcastGroups: [parentGrp.id],
      pushResult: false,
    })
  ).body
  assert.equal(rQuiet.pushResult, false)
  const fire2 = fireSchedule(hub, rQuiet.id, false, due)!
  assert.equal(store.getMeta(TURN_BROADCAST_NS, fire2.id), undefined)
  hub.receive('n1', {
    id: randomUUID(),
    topic: fire2.topic!,
    event: { type: 'answer', id: fire2.id, turn: fire2.id, text: '静默巡检结果_NO_PUSH' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: fire2.topic!,
    event: { type: 'end', id: fire2.id, turn: fire2.id, state: 'completed' },
  })
  await delay(50)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 1)

  // 3. Mid-flight pushResult=false toggle via POST /api/schedule { id, pushResult: false } suppresses pending one-shot broadcast without re-arming rule
  const rMid = (
    await api('schedule', {
      project: child.id,
      mode: 'independent',
      title: '盘中风控巡检',
      text: '核对仓位',
      kind: 'once',
      runAt: due,
      broadcastGroups: [parentGrp.id],
      pushResult: true,
    })
  ).body
  const fire3 = fireSchedule(hub, rMid.id, false, due)!
  assert.equal(getRule(hub, rMid.id)?.enabled, false)
  assert.ok(store.getMeta(TURN_BROADCAST_NS, fire3.id))

  const patched = await api('schedule', { id: rMid.id, pushResult: false })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.pushResult, false)
  assert.equal(patched.body.enabled, false, 'partial pushResult toggle must not re-enable fired one-shot rule')
  assert.equal(patched.body.next, null)

  hub.receive('n1', {
    id: randomUUID(),
    topic: fire3.topic!,
    event: { type: 'answer', id: fire3.id, turn: fire3.id, text: '盘中风控机密_BLOCKED' },
  })
  hub.receive('n1', {
    id: randomUUID(),
    topic: fire3.topic!,
    event: { type: 'end', id: fire3.id, turn: fire3.id, state: 'completed' },
  })
  await delay(50)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 1)
  assert.equal(store.getMeta(TURN_BROADCAST_NS, fire3.id), undefined)
})

test('P23-5: cross-project sendMail wake stamps mail origin on both new wake topic and reply-to-existing topic', async (t) => {
  const ctx = await setupUnifiedHost(t)
  const { hub, store, parent, child, parentTopic } = ctx

  // 1. Parent -> Child wake creates new topic with detail.origin = { kind: 'mail', label: parent.name, sourceId: parent.id }
  const sent = sendMail(hub, parent.id, child.id, '请核查今晚数据任务延迟', { wake: true, fromTopic: parentTopic.id })
  assert.equal(sent.woken, true)
  assert.ok(sent.wakeTopicId)

  const wakeUserEv = store
    .readEvents(0, sent.wakeTopicId)
    .find((c) => c.type === 'entry' && c.entry.type === 'user' && c.entry.id === `mail:${sent.deliveryId}`)
  assert.equal(wakeUserEv?.type, 'entry')
  assert.deepEqual((wakeUserEv.entry.detail as any)?.origin, {
    kind: 'mail',
    label: parent.name,
    sourceId: parent.id,
  })

  // 2. Child -> Parent reply wakes directly back into parentTopic with detail.origin = { kind: 'mail', label: child.name, sourceId: child.id }
  const reply = sendMail(hub, child.id, parent.id, '已查明并恢复正常', {
    replyTo: sent.deliveryId,
    wake: true,
    fromTopic: sent.wakeTopicId,
  })
  assert.equal(reply.woken, true)
  assert.equal(reply.wakeTopicId, parentTopic.id)

  const replyUserEv = store
    .readEvents(0, parentTopic.id)
    .find((c) => c.type === 'entry' && c.entry.type === 'user' && c.entry.id === `mail:${reply.deliveryId}`)
  assert.equal(replyUserEv?.type, 'entry')
  assert.deepEqual((replyUserEv.entry.detail as any)?.origin, {
    kind: 'mail',
    label: child.name,
    sourceId: child.id,
  })
})

test('P23-6: im-turn-broadcast cleans up on un-id\'d fatal topic error (live + replay) and cascades across topic/project delete while pruning meta.broadcastGroupIds', async (t) => {
  const ctx = await setupUnifiedHost(t)
  const { data, hub, store, url, api, jobs, frames, child, parentGrp } = ctx

  // 1. Live & replay un-id'd topic error cleanup (without affecting other topics)
  const src = (
    await api('im/source', {
      name: '异常清理测试',
      mode: 'session',
      project: child.id,
      topicMode: 'new',
      instruction: '排查故障',
      broadcastGroupIds: [parentGrp.id],
      pushFinal: true,
    })
  ).body

  assert.equal(
    (
      await fetch(`${url}${src.path}`, {
        method: 'POST',
        headers: signTychoV1(src.secret, 'fatal-1', JSON.stringify({ title: 'A' })),
        body: JSON.stringify({ title: 'A' }),
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await fetch(`${url}${src.path}`, {
        method: 'POST',
        headers: signTychoV1(src.secret, 'fatal-2', JSON.stringify({ title: 'B' })),
        body: JSON.stringify({ title: 'B' }),
      })
    ).status,
    200,
  )
  const jobA = jobs[0]!, jobB = jobs[1]!
  const runA = jobA.command.op === 'send' ? jobA.command.input.id : ''
  const runB = jobB.command.op === 'send' ? jobB.command.input.id : ''
  assert.ok(store.getMeta(TURN_BROADCAST_NS, runA))
  assert.ok(store.getMeta(TURN_BROADCAST_NS, runB))

  // Un-id'd fatal topic error on topicA clears runA immediately while keeping runB intact
  hub.receive('n1', {
    id: randomUUID(),
    topic: jobA.topic.id,
    event: { type: 'error', text: 'fatal session crash without run id' },
  })
  assert.equal(store.getMeta(TURN_BROADCAST_NS, runA), undefined)
  assert.ok(store.getMeta(TURN_BROADCAST_NS, runB))
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 0)

  // Replay path: detach IM, emit un-id'd fatal error on topicB, reattach IM -> runB cleaned up
  ctx.stopIm()
  hub.receive('n1', {
    id: randomUUID(),
    topic: jobB.topic.id,
    event: { type: 'error', text: 'fatal offline crash without run id' },
  })
  assert.ok(store.getMeta(TURN_BROADCAST_NS, runB))
  ctx.startIm()
  assert.equal(store.getMeta(TURN_BROADCAST_NS, runB), undefined)

  // 2. Topic delete cascades im-turn-broadcast AND prunes deleted binding IDs from surviving im-source-meta.broadcastGroupIds
  const childGrpTopic = hub.topic({ project: child.id, name: '子群绑定话题' })
  const childGrp = (
    await api('im/bind', { project: child.id, topic: childGrpTopic.id, actor: 'owner', chat: 'wr-child', group: true })
  ).body
  const updatedSrc = await api('im/source/update', {
    id: src.id,
    broadcastGroupIds: [parentGrp.id, childGrp.id],
    pushFinal: true,
  })
  assert.equal(updatedSrc.status, 200)
  assert.deepEqual(store.getMeta<{ broadcastGroupIds?: string[] }>('im-source-meta', src.id)?.broadcastGroupIds, [
    parentGrp.id,
    childGrp.id,
  ])

  const delTopic = hub.topic({ project: child.id, name: '待删话题' })
  const keepTopic = hub.topic({ project: child.id, name: '保留话题' })
  registerTurnBroadcast(store, {
    kind: 'webhook', runId: 'inbound-topic-del', sourceId: src.id,
    projectId: child.id, topicId: delTopic.id, title: '删话题清理', bindingIds: [parentGrp.id], at: Date.now(),
  })
  registerTurnBroadcast(store, {
    kind: 'webhook', runId: 'inbound-topic-keep', sourceId: src.id,
    projectId: child.id, topicId: keepTopic.id, title: '保留记录', bindingIds: [parentGrp.id], at: Date.now(),
  })
  hub.deleteTopic({ id: delTopic.id })
  assert.equal(store.getMeta(TURN_BROADCAST_NS, 'inbound-topic-del'), undefined)
  assert.ok(store.getMeta(TURN_BROADCAST_NS, 'inbound-topic-keep'))

  // Deleting childGrpTopic preserves group binding with topic_id='' while keeping childGrp.id in broadcastGroupIds;
  // explicit im/unbind deletes childGrp and prunes childGrp.id from surviving source's meta.broadcastGroupIds
  hub.deleteTopic({ id: childGrpTopic.id })
  const preservedGrp = store.getImBinding<{ id: string; topic: string; group: boolean }>(childGrp.id)
  assert.ok(preservedGrp && preservedGrp.group === true && preservedGrp.topic === '')
  assert.deepEqual(store.getMeta<{ broadcastGroupIds?: string[] }>('im-source-meta', src.id)?.broadcastGroupIds, [
    parentGrp.id,
    childGrp.id,
  ])
  assert.equal((await api('im/unbind', { id: childGrp.id })).status, 200)
  assert.equal(store.getImBinding(childGrp.id), undefined)
  assert.deepEqual(store.getMeta<{ broadcastGroupIds?: string[] }>('im-source-meta', src.id)?.broadcastGroupIds, [
    parentGrp.id,
  ])

  // 3. Project delete cascades im-turn-broadcast AND deletes project's group bindings (pruning broadcastGroupIds)
  const tempProj = hub.project({ name: 'TempCascadeProj', node: 'n1', driver: 'native', cwd: data })
  const tempTopic = hub.topic({ project: tempProj.id, name: '临时话题' })
  const tempGrp = (
    await api('im/bind', { project: tempProj.id, topic: '', actor: 'owner', chat: 'wr-temp', group: true })
  ).body
  store.putMeta('im-source-meta', src.id, {
    ...store.getMeta<any>('im-source-meta', src.id),
    broadcastGroupIds: [parentGrp.id, tempGrp.id],
  }, child.id)
  registerTurnBroadcast(store, {
    kind: 'schedule', runId: 'timer:proj-del-1', ruleId: 'r-temp',
    projectId: tempProj.id, topicId: tempTopic.id, title: '删项目清理', bindingIds: [parentGrp.id], at: Date.now(),
  })
  assert.ok(store.getMeta(TURN_BROADCAST_NS, 'timer:proj-del-1'))
  hub.deleteProject({ id: tempProj.id, confirmName: tempProj.name, cascadeIm: true })
  assert.equal(store.getMeta(TURN_BROADCAST_NS, 'timer:proj-del-1'), undefined)
  assert.equal(store.getImBinding(tempGrp.id), undefined)
  assert.deepEqual(store.getMeta<{ broadcastGroupIds?: string[] }>('im-source-meta', src.id)?.broadcastGroupIds, [
    parentGrp.id,
  ])
})
