import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'

export type Frame = { cmd: string; headers: { req_id: string }; body?: any; errcode?: number }
export type Address = { chat: string; group: boolean }
export const service = 'wss://openws.work.weixin.qq.com'
export type Bot = { id: string; secret: string; url: string }
export type Status = 'offline' | 'connecting' | 'ready' | 'displaced' | 'rejected'
export type Ack = 'sent' | 'rejected' | 'unconfirmed'
export type CardButton = { text: string; key: string; style?: 1 | 2 | 3 | 4 }
export type TemplateCard = {
  card_type: 'button_interaction' | 'text_notice'
  main_title: { title: string; desc?: string }
  sub_title_text?: string
  horizontal_content_list?: Array<{ keyname: string; value: string }>
  task_id: string
  button_list?: CardButton[]
}

function fit(text: string, limit: number) {
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return text
  const suffix = '…（请在 Tycho 查看全文）'
  let end = Math.max(0, limit - Buffer.byteLength(suffix))
  while (end > 0 && (bytes[end] & 192) === 128) end--
  return bytes.toString('utf8', 0, end) + suffix
}

export function buildApprovalCard(opts: {
  taskId: string; title: string; summary: string; project?: string; actor?: string
  approveKey?: string; rejectKey?: string; details?: Array<{ key: string; value: string }>
}): TemplateCard {
  const list = [
    ...(opts.project ? [{ keyname: '项目', value: opts.project }] : []),
    ...(opts.actor ? [{ keyname: '发起人', value: opts.actor }] : []),
    ...(opts.details ?? []).map((d) => ({ keyname: d.key, value: d.value })),
  ]
  return {
    card_type: 'button_interaction',
    main_title: { title: fit(opts.title, 128), desc: opts.project ? fit(opts.project, 128) : undefined },
    sub_title_text: fit(opts.summary, 512),
    horizontal_content_list: list.length ? list.slice(0, 6) : undefined,
    task_id: opts.taskId,
    button_list: [
      { text: '批准', key: opts.approveKey ?? `approve:${opts.taskId}`, style: 1 },
      { text: '拒绝', key: opts.rejectKey ?? `reject:${opts.taskId}`, style: 3 },
    ],
  }
}

export function buildNodeAdmissionCard(opts: {
  taskId: string; nodeId: string; nodeName?: string; platform?: string; user?: string; host?: string
  approveKey?: string; rejectKey?: string
}): TemplateCard {
  const label = opts.nodeName || opts.nodeId
  const list = [
    { keyname: '节点', value: label },
    ...(opts.platform ? [{ keyname: '平台', value: opts.platform }] : []),
    ...(opts.user ? [{ keyname: '用户', value: opts.user }] : []),
    ...(opts.host ? [{ keyname: '主机', value: opts.host }] : []),
  ]
  return {
    card_type: 'button_interaction',
    main_title: { title: '节点接入审批', desc: fit(opts.nodeId, 128) },
    sub_title_text: fit(`机器 ${label} 请求接入 Tycho，请确认是否放行。`, 512),
    horizontal_content_list: list.slice(0, 6),
    task_id: opts.taskId,
    button_list: [
      { text: '允许接入', key: opts.approveKey ?? `admit:approve:${opts.taskId}`, style: 1 },
      { text: '拒绝接入', key: opts.rejectKey ?? `admit:reject:${opts.taskId}`, style: 3 },
    ],
  }
}

export function wecom(bot: Bot, receive: (frame: Frame) => void, ready: () => void) {
  const pending = new Map<string, { timer: NodeJS.Timeout; done: (state: Ack, msgid?: string) => void }>()
  let socket: WebSocket | undefined, status: Status = 'offline', stop = false, backoff = 500
  let beat: NodeJS.Timeout | undefined, retry: NodeJS.Timeout | undefined
  function finish(id: string, state: Ack, msgid?: string) {
    const receipt = pending.get(id)
    if (!receipt) return
    pending.delete(id)
    clearTimeout(receipt.timer)
    receipt.done(state, msgid)
  }
  function write(cmd: string, body: any, id: string, done?: (state: Ack, msgid?: string) => void, replace = false) {
    if (socket?.readyState !== WebSocket.OPEN) return false
    if (pending.has(id)) {
      if (!replace) return false
      finish(id, 'unconfirmed')
    }
    if (done) pending.set(id, { done, timer: setTimeout(() => finish(id, 'unconfirmed'), 10_000) })
    try {
      socket.send(JSON.stringify({ cmd, headers: { req_id: id }, body }), (err) => { if (err) finish(id, 'unconfirmed') })
    } catch { finish(id, 'unconfirmed') }
    return true
  }
  function sever() {
    clearTimeout(retry); clearInterval(beat)
    for (const id of pending.keys()) finish(id, 'unconfirmed')
    socket?.terminate(); socket = undefined
  }
  function connect() {
    status = 'connecting'
    const ws = (socket = new WebSocket(bot.url, { handshakeTimeout: 10_000, maxPayload: 2 ** 20, followRedirects: false }))
    ws.on('open', () => {
      if (stop) return
      write('aibot_subscribe', { bot_id: bot.id, secret: bot.secret }, randomUUID(), (result) => {
        if (result === 'rejected') { status = 'rejected'; stop = true; ws.terminate(); return }
        if (result !== 'sent' || ws !== socket || stop) { ws.terminate(); return }
        status = 'ready'; backoff = 500
        beat = setInterval(() => write('ping', undefined, randomUUID(), (s) => { if (s !== 'sent') ws.terminate() }), 30_000)
        ready()
      })
    })
    ws.on('message', (raw) => {
      if (stop || ws !== socket) return
      let frame: Frame
      try { frame = JSON.parse(raw.toString()) } catch { return }
      const id = frame?.headers?.req_id
      if (typeof id !== 'string' || !id) return
      if (frame.cmd === 'aibot_msg_callback') {
        if (status === 'ready') receive(frame)
      } else if (frame.cmd === 'aibot_event_callback') {
        const type = frame.body?.event?.eventtype
        if (type === 'disconnected_event') { status = 'displaced'; stop = true; sever() }
        else if (type === 'template_card_event' && status === 'ready') receive(frame)
      } else if (Number.isInteger(frame.errcode)) {
        finish(id, frame.errcode === 0 ? 'sent' : 'rejected', frame.body?.msgid)
      }
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      if (ws !== socket) return
      sever()
      if (stop) return
      status = 'offline'
      retry = setTimeout(connect, backoff)
      backoff = Math.min(30_000, backoff * 2)
    })
  }
  connect()
  const stream = (req: string, id: string, content: string, end: boolean, done?: (state: Ack) => void) =>
    status === 'ready' && write('aibot_respond_msg', { msgtype: 'stream', stream: { id, content: fit(content, 20_000), finish: end } }, req, done, true)
  return {
    bot: bot.id,
    get status() { return status },
    push: (to: Address, text: string, id: string, done: (state: Ack, msgid?: string) => void) =>
      status === 'ready' && write('aibot_send_msg', { chatid: to.chat, chat_type: to.group ? 2 : 1, msgtype: 'markdown', markdown: { content: fit(text, 4096) } }, id, done),
    stream,
    sendStreamChunk: (req: string, id: string, content: string, done?: (state: Ack) => void) => stream(req, id, content, false, done),
    finishStream: (req: string, id: string, content: string, done?: (state: Ack) => void) => stream(req, id, content, true, done),
    sendCard: (to: Address, card: TemplateCard, id: string, done?: (state: Ack, msgid?: string) => void) =>
      status === 'ready' && write('aibot_send_msg', { chatid: to.chat, chat_type: to.group ? 2 : 1, msgtype: 'template_card', template_card: card }, id, done),
    respondCard: (req: string, card: TemplateCard, done?: (state: Ack) => void) =>
      status === 'ready' && write('aibot_respond_update_msg', { response_type: 'update_template_card', template_card: card }, req, done, true),
    close() { stop = true; sever(); status = 'offline' },
  }
}
export type Link = ReturnType<typeof wecom>
