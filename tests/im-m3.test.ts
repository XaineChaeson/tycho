import assert from 'node:assert/strict'
import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Job } from '../src/contracts/protocol.ts'
import { Hub } from '../src/host/hub.ts'
import { Host, type Request } from '../src/host/server.ts'
import {
  attach, flushDigests, isQuietTime, listExternalQueue, pruneImRetention, publicRoute,
  readGroupContext, redeemImLoginToken, route, sendAlert, setImHooks,
} from '../src/modules/im/index.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { Store } from '../src/store/store.ts'

async function waitFor<T>(probe: () => T): Promise<NonNullable<T>> {
  for (let i = 0; i < 300; i++) {
    const v = probe()
    if (v) return v as NonNullable<T>
    await delay(10)
  }
  assert.fail('timed out waiting for condition')
}

async function setupWecomHost(t: test.TestContext) {
  const data = await mkdtemp(join(tmpdir(), 'tycho-im-m3-'))
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(gateway, 'listening')
  const wsPort = (gateway.address() as { port: number }).port
  const host = new Host({ data, secret: randomUUID(), nodes: {}, routes: [route], publicRoute })
  const url = await host.listen()
  const { hub, store } = host
  const jobs: Job[] = [], frames: Frame[] = []
  let socket!: WebSocket
  const stop = attach(hub)
  t.after(async () => {
    stop()
    for (const c of gateway.clients) c.terminate()
    gateway.close(); await host.close(); await rm(data, { recursive: true, force: true })
  })
  gateway.on('connection', (ws) => {
    socket = ws
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame
      frames.push(f)
      ws.send(JSON.stringify({ headers: f.headers, errcode: 0, body: { msgid: 'm-' + f.headers.req_id } }))
    })
  })
  let cookie = ''
  async function api(path: string, payload?: unknown) {
    const r = await fetch(`${url}/api/${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: payload === undefined ? { cookie } : { cookie, 'X-Tycho': '1' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
    if (!cookie) cookie = r.headers.get('set-cookie')?.split(';')[0] ?? ''
    return { status: r.status, ok: r.ok, body: await r.json() }
  }
  await api('login', { secret: host.config.secret })
  await api('im/config', { id: 'bot', secret: 'local-secret', url: `ws://127.0.0.1:${wsPort}` })
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_subscribe'))
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'native', label: 'native' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} },
  )
  return { data, host, hub, store, url, jobs, frames, getSocket: () => socket, api }
}

test('atomic unbind with missing secret file, DB rollback, bounded /api/im/status & retention pruning', async (t) => {
  const { data, hub, store, api } = await setupWecomHost(t)
  const proj = hub.project({ name: 'Alpha', node: 'n1', driver: 'native', cwd: data })
  const topic = hub.topic({ project: proj.id, name: 'Main' })
  const binding = (await api('im/bind', { project: proj.id, topic: topic.id, actor: 'u1', group: false })).body
  const src = (await api('im/source', { name: 'hook1', binding: binding.id })).body
  rmSync(store.needImSource<{ file: string }>(src.id).file, { force: true })
  assert.equal((await api('im/unbind', { id: binding.id })).status, 200)
  assert.equal(store.listImBindings().length, 0)
  assert.equal(store.listImSources().length, 0)

  const secretDir = join(data, 'im-secrets'), beforeFiles = new Set(readdirSync(secretDir))
  const origPut = store.putImSource.bind(store)
  store.putImSource = () => { throw new Error('simulated db failure') }
  const failRes = await api('im/source', { name: 'fail-src', project: proj.id, topic: topic.id, mode: 'record' })
  store.putImSource = origPut
  assert.equal(failRes.status, 500)
  assert.deepEqual(new Set(readdirSync(secretDir)), beforeFiles)

  const oldAt = Date.now() - 10 * 86_400_000
  for (let i = 0; i < 45; i++) {
    store.putImOutbox({ id: `o-${i}`, binding: 'b', at: i < 40 ? oldAt : Date.now(), text: `t-${i}`, state: i === 0 ? 'ready' : 'sent' })
    store.putImSeen(`s-${i}`, i < 40 ? oldAt : Date.now())
  }
  const st = (await api('im/status')).body
  assert.equal(st.outgoing.length, 30); assert.equal(st.outgoing.at(-1).id, 'o-44')
  const pruned = pruneImRetention(hub)
  assert.equal(pruned.outbox, 39); assert.equal(pruned.seen, 40)
  assert.ok(store.listImOutbox('ready').some((j: any) => j.id === 'o-0'))
})

test('WeCom model/effort preservation (Turbo blocked), streaming, cards, group ring buffer (200), media+SSRF, 登录 & toggles', async (t) => {
  const { data, hub, store, jobs, frames, getSocket, api } = await setupWecomHost(t)
  const proj = hub.project({ name: 'Beta', node: 'n1', driver: 'native', cwd: data })
  const topic = hub.topic({
    project: proj.id, name: 'Dev',
    settings: { mode: 'turbo', permissions: 'full', approvalPolicy: 'never', confirmTurbo: 'true', model: 'gpt-5', effort: 'high' },
  })
  const dmBind = (await api('im/bind', { project: proj.id, topic: topic.id, actor: 'u1', group: false })).body
  const grpBind = (await api('im/bind', { project: proj.id, topic: topic.id, actor: 'u1', group: true, chat: 'g1' })).body

  for (let i = 0; i < 210; i++) {
    getSocket().send(JSON.stringify({
      cmd: 'aibot_msg_callback', headers: { req_id: `bg-${i}` },
      body: { msgid: `bg-${i}`, aibotid: 'bot', from: { userid: 'colleague' }, chatid: 'g1', chattype: 'group', mentioned_bot: false, msgtype: 'text', text: { content: `msg-${i}` } },
    }))
  }
  await waitFor(() => readGroupContext(store, 'bot', 'g1').length === 200 && readGroupContext(store, 'bot', 'g1').at(-1)?.text === 'msg-209')
  assert.equal(readGroupContext(store, 'bot', 'g1')[0]!.text, 'msg-10'); assert.equal(jobs.length, 0)

  const aesKey = randomBytes(32)
  const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('mock-png')])
  const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
  const encPng = Buffer.concat([cipher.update(pngBytes), cipher.final()])
  const mediaSrv = createServer((_req, res) => { res.setHeader('Content-Type', 'image/png'); res.end(encPng) })
  mediaSrv.listen(0, '127.0.0.1'); await once(mediaSrv, 'listening'); t.after(() => mediaSrv.close())
  const mediaPort = (mediaSrv.address() as { port: number }).port

  // Blocked non-trusted media URL (SSRF guard)
  getSocket().send(JSON.stringify({
    cmd: 'aibot_msg_callback', headers: { req_id: 'ssrf-1' },
    body: { msgid: 'ssrf-1', aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single', msgtype: 'image', image: { url: 'https://evil.example.com/a.png' } },
  }))
  await waitFor(() => frames.some((f) => f.headers.req_id === 'ssrf-1' && f.body?.stream?.content.includes('安全限制')))

  // Mixed @bot message with encrypted local PNG -> preserves model/effort, blocks Turbo, attaches group context & file
  const reqId = randomUUID()
  getSocket().send(JSON.stringify({
    cmd: 'aibot_msg_callback', headers: { req_id: reqId },
    body: {
      msgid: 'grp-1', aibotid: 'bot', from: { userid: 'u1' }, chatid: 'g1', chattype: 'group', mentioned_bot: true, msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'text', text: { content: '@bot 分析图片' } }, { msgtype: 'image', image: { url: `http://127.0.0.1:${mediaPort}/a.png`, aeskey: aesKey.toString('base64'), name: 'shot.png' } }] },
    },
  }))
  await waitFor(() => jobs.length === 1)
  const cmd = jobs[0]!.command; assert.equal(cmd.op, 'send')
  assert.deepEqual(cmd.input.settings, { model: 'gpt-5', effort: 'high' })
  assert.ok(cmd.input.text.includes('msg-209') && cmd.input.text.includes('[群聊近期上下文'))
  assert.equal(cmd.input.files?.length, 1); assert.equal(cmd.input.files![0]!.mime, 'image/png')
  assert.ok(existsSync(join(data, 'files', cmd.input.files![0]!.path)))

  // Streaming chunks + final finishStream
  const msgId = cmd.input.id
  hub.receive('n1', { id: randomUUID(), topic: topic.id, event: { type: 'delta', id: msgId, turn: msgId, text: '段一' } })
  hub.receive('n1', { id: randomUUID(), topic: topic.id, event: { type: 'delta', id: msgId, turn: msgId, text: '段二' } })
  hub.receive('n1', { id: randomUUID(), topic: topic.id, event: { type: 'answer', id: msgId, turn: msgId, text: '终稿' } })
  hub.receive('n1', { id: randomUUID(), topic: topic.id, event: { type: 'end', id: msgId, turn: msgId, state: 'completed' } })
  await waitFor(() => frames.some((f) => f.headers.req_id === reqId && f.body?.stream?.finish === true && f.body.stream.content === '终稿'))
  assert.ok(frames.some((f) => f.headers.req_id === reqId && f.body?.stream?.finish === false && f.body.stream.content === '段一段二'))

  // Approval & node-admission cards + callback handler
  const cardLog: string[] = []
  setImHooks(hub, {
    onCardAction: (ctx) => { cardLog.push(`card:${ctx.taskId}`); return { title: '已审批' } },
    onNodeAdmission: (ctx) => { cardLog.push(`admit:${ctx.taskId}:${ctx.approved}`); return { title: '节点已放行' } },
  })
  assert.equal((await api('im/card', { binding: dmBind.id, taskId: 'op-1', title: '审批', summary: '运行脚本' })).status, 200)
  assert.equal((await api('im/card', { binding: grpBind.id, kind: 'node-admission', taskId: 'adm-1', nodeId: 'gpu-1', platform: 'linux' })).status, 200)
  await waitFor(() => frames.filter((f) => f.body?.msgtype === 'template_card').length === 2)
  getSocket().send(JSON.stringify({
    cmd: 'aibot_event_callback', headers: { req_id: 'cb-1' },
    body: { aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single', event: { eventtype: 'template_card_event', template_card_event: { task_id: 'adm-1', event_key: 'admit:approve:adm-1' } } },
  }))
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_respond_update_msg' && f.headers.req_id === 'cb-1'))
  assert.deepEqual(cardLog, ['admit:adm-1:true'])

  // 登录 command + approveLogin / chat / notify toggles
  getSocket().send(JSON.stringify({
    cmd: 'aibot_msg_callback', headers: { req_id: 'l-off' },
    body: { msgid: 'l-off', aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single', msgtype: 'text', text: { content: '登录' } },
  }))
  await waitFor(() => frames.some((f) => f.headers.req_id === 'l-off' && f.body?.stream?.content.includes('登录审批未开启')))
  await api('im/toggles', { channel: 'wecom', approveLogin: true, chat: false, notify: false })
  const muted = sendAlert(hub, proj.id, 'should-suppress', { topic: topic.id, binding: dmBind.id })
  assert.equal(muted.delivered, false); assert.equal(muted.reason, 'notify_disabled')
  getSocket().send(JSON.stringify({
    cmd: 'aibot_msg_callback', headers: { req_id: 'l-on' },
    body: { msgid: 'l-on', aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single', msgtype: 'text', text: { content: '登录' } },
  }))
  const lf = await waitFor(() => frames.find((f) => f.headers.req_id === 'l-on' && f.body?.stream?.content.includes('im_token=')))
  const token = /im_token=([A-Za-z0-9_-]+)/.exec(lf.body.stream.content)![1]!
  assert.equal(redeemImLoginToken(store, token).actor, 'u1')
  assert.throws(() => redeemImLoginToken(store, token))
})

test('Weixin pending cap (10), switch/pin/unpin, 登录 hook, media download & hub.paused safety', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'tycho-wx-m3-'))
  const store = new Store(':memory:'), hub = new Hub(store)
  const jobs: Job[] = [], sent: string[] = [], batches: string[] = []
  const account = 'u-wx', bot = 'b-wx', origin = 'https://ilinkai.weixin.qq.com'
  const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('wx-png')])
  let seq = 0
  const push = (...msgs: object[]) => batches.push(JSON.stringify({ msgs, get_updates_buf: 'c' + (++seq) }).replace(/"message_id":"(\d+)"/g, '"message_id":$1'))
  const msg = (id: string, text: string) => ({ message_id: id, from_user_id: account, to_user_id: bot, message_type: 1, message_state: 2, context_token: 'ctx', item_list: [{ type: 1, text_item: { text } }] })
  const transport: typeof fetch = async (url, opts) => {
    const u = new URL(String(url)), body = opts?.body ? JSON.parse(String(opts.body)) : {}
    if (u.pathname.endsWith('/media/pic.png')) return new Response(pngBytes, { headers: { 'content-type': 'image/png' } })
    if (u.pathname.endsWith('/get_bot_qrcode')) return Response.json({ qrcode: 'q', qrcode_img_content: 'qr' })
    if (u.pathname.endsWith('/get_qrcode_status')) return Response.json({ status: 'confirmed', baseurl: origin, ilink_user_id: account, ilink_bot_id: bot, bot_token: 'tok' })
    if (u.pathname.endsWith('/getupdates')) { while (!batches.length) await delay(10, undefined, { signal: opts?.signal ?? undefined }); return new Response(batches.shift()) }
    sent.push(body.msg.item_list[0].text_item.text); return Response.json({})
  }
  const stop = attach(hub, transport)
  t.after(async () => { stop(); store.close(); await rm(data, { recursive: true, force: true }) })
  const call = (p: string, body = {}) => route({ hub, store, login: 'owner', method: 'POST', url: new URL('http://local/api/im/' + p), data, body } as Request) as any
  hub.connect({ id: 'n', name: 'n', online: true, folders: [data], platform: 'test', drivers: [{ id: 'native', label: 'native' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} })
  const pA = hub.project({ name: 'AlphaProj', node: 'n', driver: 'native', cwd: data })
  const pB = hub.project({ name: 'BetaProj', node: 'n', driver: 'native', cwd: data })
  hub.topic({ project: pA.id, name: 'TA', settings: { mode: 'turbo', confirmTurbo: '1', model: 'claude-4', effort: 'medium' } })
  const tB = hub.topic({ project: pB.id, name: 'TB', settings: { mode: 'turbo', confirmTurbo: '1' } })

  await call('weixin/start'); await call('weixin/poll')
  push(...Array.from({ length: 12 }, (_, i) => msg(String(100 + i), `pending-${i}`)))
  await waitFor(() => sent.filter((s) => s.includes('待提交消息已达上限（10 条）')).length === 2)
  push(msg('200', '切换项目 AlphaProj'))
  await waitFor(() => jobs.length === 10)
  assert.deepEqual(jobs[0]!.command.op === 'send' ? jobs[0]!.command.input.settings : null, { model: 'claude-4', effort: 'medium' })

  // Pin, block switch, unpin, switch to BetaProj (confirmTurbo-only topic -> {}), + media download + 登录 hook
  await call('toggles', { channel: 'weixin', approveLogin: true })
  setImHooks(hub, { onLoginCommand: (c) => `WX-LOGIN:${c.channel}` })
  push(
    msg('201', '/pin'), msg('202', '切换项目 BetaProj'), msg('203', '/unpin'), msg('204', '切换项目 BetaProj'),
    { ...msg('205', '看图'), item_list: [{ type: 1, text_item: { text: '看图' } }, { type: 2, image_item: { url: `${origin}/media/pic.png`, name: 'wx.png' } }] },
    msg('206', '登录'),
  )
  await waitFor(() => jobs.length === 11 && sent.some((s) => s === 'WX-LOGIN:weixin'))
  assert.equal(jobs[10]!.topic.id, tB.id)
  const j10 = jobs[10]!.command; assert.equal(j10.op, 'send')
  assert.deepEqual(j10.input.settings, {}); assert.equal(j10.input.files?.[0]?.mime, 'image/png')

  // Maintenance draining: ZERO im_seen / im_outbox writes while hub.paused
  const seen0 = (store.stmt('SELECT COUNT(*) AS n FROM im_seen').get() as { n: number }).n
  const out0 = (store.stmt('SELECT COUNT(*) AS n FROM im_outbox').get() as { n: number }).n
  hub.maintenanceState = 'draining'
  push(msg('207', 'during-drain'))
  await delay(80)
  assert.equal((store.stmt('SELECT COUNT(*) AS n FROM im_seen').get() as { n: number }).n, seen0)
  assert.equal((store.stmt('SELECT COUNT(*) AS n FROM im_outbox').get() as { n: number }).n, out0)
  hub.maintenanceState = 'running'
  await waitFor(() => jobs.length === 12)
})

test('dual-key HMAC rotation grace window, Chat-off external routing, multi-project leadRoutes/fan-out, and cross-midnight DND + digest', async (t) => {
  const { data, hub, store, url, frames, api } = await setupWecomHost(t)
  const mainProj = hub.project({ name: 'Main', node: 'n1', driver: 'native', cwd: data })
  const leadProj = hub.project({ name: 'BackendLead', parent: mainProj.id, node: 'n1', driver: 'native', cwd: data })
  const chatOffProj = hub.project({ name: 'CoreOnly', node: 'n1', driver: 'native', cwd: data })
  const chatOffTopic = hub.topic({ project: chatOffProj.id, name: 'BeforePause' })
  hub.project({ id: chatOffProj.id, chat: false })
  const mainTopic = hub.topic({ project: mainProj.id, name: 'MainT' })
  const leadTopic = hub.topic({ project: leadProj.id, name: 'LeadT' })
  const binding = (await api('im/bind', { project: mainProj.id, topic: mainTopic.id, actor: 'u1', group: false })).body

  // 1. Dual-key HMAC rotation grace window + multi-project fan-out + leadRoutes
  const src = (await api('im/source', {
    name: 'multi', kind: 'tycho-v1', mode: 'record', project: mainProj.id, topic: mainTopic.id,
    projects: [mainProj.id, leadProj.id], leadRoutes: { backend: { project: leadProj.id, topic: leadTopic.id } },
  })).body
  const rotated = (await api('im/rotate-source', { id: src.id, graceMs: 60_000 })).body
  const signPost = (path: string, secret: string, event: string, proj: string, payload: object) => {
    const stamp = String(Math.floor(Date.now() / 1000)), body = JSON.stringify(payload)
    const sig = createHmac('sha256', secret).update(['v1', stamp, event, proj, body].join('\n')).digest('hex')
    return fetch(`${url}${path}`, { method: 'POST', body, headers: { 'x-tycho-timestamp': stamp, 'x-tycho-event-id': event, 'x-tycho-project': proj, 'x-tycho-signature': sig } })
  }
  assert.equal((await signPost(src.path, src.secret, 'e-old', mainProj.id, { v: 1 })).status, 200)
  assert.equal((await signPost(src.path, rotated.secret, 'e-new', mainProj.id, { v: 2 })).status, 200)
  assert.equal((await (await signPost(src.path, rotated.secret, 'e-lead', '', { lead: 'backend' })).json()).receipts[0].project_id, leadProj.id)
  assert.equal((await (await signPost(src.path, rotated.secret, 'e-fan', '', { projects: [mainProj.id, leadProj.id] })).json()).receipts.length, 2)
  const meta = store.getMeta<any>('im-source-meta', src.id)!
  store.putMeta('im-source-meta', src.id, { ...meta, retiring: { ...meta.retiring, retiresAt: Date.now() - 1000 } }, mainProj.id)
  assert.equal((await signPost(src.path, src.secret, 'e-exp', mainProj.id, { v: 4 })).status, 401)
  assert.equal((await signPost(src.path, rotated.secret, 'e-ok', mainProj.id, { v: 5 })).status, 200)

  // 2. Chat-off: mode='session' rejected (409), mode='external' accepted & readable via /result/:fireId!
  const sessSrc = (await api('im/source', { name: 'sess-off', mode: 'session', project: chatOffProj.id, topic: chatOffTopic.id, instruction: 'run' })).body
  assert.equal((await signPost(sessSrc.path, sessSrc.secret, 's-1', chatOffProj.id, { x: 1 })).status, 409)
  const extSrc = (await api('im/source', { name: 'ext-off', mode: 'external', project: chatOffProj.id, queue: 'codex-native', reply: true })).body
  const extResp = await signPost(extSrc.path, extSrc.secret, 'ext-1', chatOffProj.id, { task: 'triage' })
  assert.equal(extResp.status, 200)
  const fireId = (await extResp.json()).receipts[0].fire_id as string
  assert.equal(listExternalQueue(store, { project: chatOffProj.id })[0]!.queue, 'codex-native')
  await api('im/external-queue/complete', { id: fireId, state: 'completed', reply: 'external-done' })
  const stamp = String(Math.floor(Date.now() / 1000)), resPath = `${extSrc.path}/result/${fireId}`
  const resSig = createHmac('sha256', extSrc.secret).update(['tycho-result-v1', 'GET', resPath, stamp, ''].join('\n')).digest('hex')
  const readBack = await (await fetch(`${url}${resPath}`, { headers: { 'x-tycho-timestamp': stamp, 'x-tycho-signature': resSig } })).json()
  assert.equal(readBack.status, 'completed'); assert.equal(readBack.reply, 'external-done')

  // 3. Cross-midnight DND (22:00-08:00 UTC+8) + urgent bypass + digest batching window
  await api('im/dnd', { project: mainProj.id, enabled: true, start: '22:00', end: '08:00', utcOffsetMinutes: 480, digestWindowMs: 60_000 })
  const dndCfg = (await api(`im/dnd?project=${mainProj.id}`)).body.config
  const at2159 = Date.parse('2026-06-01T13:59:00Z'), at2330 = Date.parse('2026-06-01T15:30:00Z')
  const at0215 = Date.parse('2026-06-01T18:15:00Z'), at0800 = Date.parse('2026-06-02T00:00:00Z')
  assert.equal(isQuietTime(dndCfg, at2159), false); assert.equal(isQuietTime(dndCfg, at2330), true)
  assert.equal(isQuietTime(dndCfg, at0215), true); assert.equal(isQuietTime(dndCfg, at0800), false)

  const q1 = sendAlert(hub, mainProj.id, '夜间告警 1', { topic: mainTopic.id, binding: binding.id, now: at2330 })
  const q2 = (await api('im/alert', { project: mainProj.id, topic: mainTopic.id, binding: binding.id, text: '夜间告警 2', now: at0215 })).body
  assert.equal(q1.reason, 'quiet_hours'); assert.equal(q2.queuedCount, 2)
  const urg = (await api('im/alert', { project: mainProj.id, topic: mainTopic.id, binding: binding.id, text: '紧急故障', urgent: true, now: at0215 })).body
  assert.equal(urg.delivered, true); assert.equal(urg.urgent, true)
  await waitFor(() => frames.some((f) => f.body?.markdown?.content.includes('紧急故障')))
  assert.equal(flushDigests(hub, at0215), 0)
  assert.equal(flushDigests(hub, at0800), 1)
  await waitFor(() => frames.some((f) => f.body?.markdown?.content.includes('【消息摘要 · 2 条】') && f.body.markdown.content.includes('夜间告警 1') && f.body.markdown.content.includes('夜间告警 2')))
  // Daytime digest batching window (60s)
  const d1 = sendAlert(hub, mainProj.id, '日间汇总 1', { topic: mainTopic.id, binding: binding.id, now: at0800 + 10_000 })
  assert.equal(d1.deferred, true); assert.equal(d1.reason, 'digest_window')
  assert.equal(flushDigests(hub, at0800 + 30_000), 0)
  assert.equal(flushDigests(hub, at0800 + 70_000), 1)
})
