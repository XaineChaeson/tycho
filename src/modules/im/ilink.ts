import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Fault, ensure, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Request } from '../../host/server.ts'
import type { Ack } from './wecom.ts'

const base = 'https://ilinkai.weixin.qq.com'
const base_info = { channel_version: '3.0.1/tycho', bot_agent: 'Tycho/3.0.0' }
type ObjectRow = Record<string, any>
type Profile = { bot: string; actor: string; token: string; base: string; context?: string; cursor: string; pending: ObjectRow[]; expired?: boolean }
type Ticket = { key: string; login: string; base: string; until: number; busy?: boolean }
export type WeixinMedia = { kind: 'image' | 'file'; url: string; name?: string; aeskey?: string; mime?: string }
type Receive = (owner: string, id: string, text?: string, media?: WeixinMedia[]) => void | Promise<void>
type State = 'offline' | 'ready' | 'expired' | 'retry' | 'awaiting' | 'storage'

const owners = new WeakMap<Hub, Weixin>()
export const wx = (hub: Hub) => owners.get(hub)
export const hash = (...args: string[]) => createHash('sha256').update(JSON.stringify(args)).digest('hex')

function origin(input: string): string {
  if (typeof input !== 'string' || !/^(?:https:\/\/)?(?:[a-z0-9-]+\.)+weixin\.qq\.com\/?$/i.test(input)) throw Error()
  return new URL(input.includes('://') ? input : `https://${input}`).origin
}

function extractItems(items: unknown): { text?: string; media?: WeixinMedia[]; unsupported?: boolean } {
  if (!Array.isArray(items) || !items.length) return { unsupported: true }
  const texts: string[] = [], media: WeixinMedia[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') return { unsupported: true }
    if (item.type === 1 && typeof item.text_item?.text === 'string') {
      texts.push(item.text_item.text)
    } else if (item.type === 2 && typeof item.image_item?.url === 'string' && item.image_item.url) {
      const m = item.image_item
      media.push({ kind: 'image', url: m.url, name: typeof m.name === 'string' ? m.name : undefined, aeskey: typeof m.aeskey === 'string' ? m.aeskey : undefined, mime: typeof m.mime === 'string' ? m.mime : undefined })
    } else if (item.type === 4 && typeof item.file_item?.url === 'string' && item.file_item.url) {
      const f = item.file_item
      media.push({ kind: 'file', url: f.url, name: typeof f.file_name === 'string' ? f.file_name : typeof f.name === 'string' ? f.name : undefined, aeskey: typeof f.aeskey === 'string' ? f.aeskey : undefined, mime: typeof f.mime === 'string' ? f.mime : undefined })
    } else {
      return { unsupported: true }
    }
  }
  const text = texts.join('\n').trim()
  return { text: text || undefined, media: media.length ? media : undefined }
}

class Denied extends Error {
  code: number
  constructor(code: number) { super(); this.code = code }
}

function parse(response: string): ObjectRow {
  const value = JSON.parse(response, (key: string, val: unknown, raw?: { source?: string }) => {
    if (key === 'message_id' && typeof val === 'number') {
      if (!raw?.source || !/^\d+$/.test(raw.source)) throw Error()
      return raw.source
    }
    return val
  })
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error()
  for (const code of [value.errcode, value.ret]) {
    if (code === undefined) continue
    if (!Number.isSafeInteger(code)) throw Error()
    if (code) throw new Denied(code)
  }
  return value
}

// Login challenges are tied to one signed-in browser. The host ledger holds
// only a file path. Even replay cursors and pending messages stay private.
class Weixin {
  #hub: Hub
  #transport: typeof fetch
  #onText: Receive
  #onReady: () => void
  #session?: Profile
  #file?: string
  #ticket?: Ticket
  #abort = new AbortController()
  #outgoing = Promise.resolve()
  status: State = 'offline'

  constructor(hub: Hub, callback: Receive, onReady: () => void, transport: typeof fetch) {
    this.#hub = hub; this.#onText = callback; this.#onReady = onReady; this.#transport = transport
    this.#file = hub.store.getImChannel<string>('weixin')
    if (this.#file) {
      try {
        const data: Profile = JSON.parse(readFileSync(this.#file, 'utf8'))
        if (![data.token, data.bot, data.actor].every((v) => typeof v === 'string' && v) || !Array.isArray(data.pending)) throw Error()
        origin(data.base)
        this.#session = data
        if (data.expired) this.status = 'expired'
      } catch {
        this.status = 'storage'
      }
    }
  }

  get id(): string | undefined { return this.#session ? `wx-${hash(this.#session.bot, this.#session.actor)}` : undefined }
  get transport(): typeof fetch { return this.#transport }

  #save(): void {
    const temp = `${this.#file!}.${uid()}`
    try {
      writeFileSync(temp, JSON.stringify(this.#session), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temp, this.#file!)
    } catch {
      this.status = 'storage'; this.close()
      throw new Fault('微信状态无法保存，收发已暂停', 503)
    } finally {
      rmSync(temp, { force: true })
    }
  }

  async #request(host: string, path: string, body?: ObjectRow, token?: string, wait = 15_000): Promise<ObjectRow> {
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(wait)])
    const headers: Record<string, string> = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196609' }
    if (body) {
      headers['Content-Type'] = 'application/json'
      headers.AuthorizationType = 'ilink_bot_token'
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')
    }
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await this.#transport(`${origin(host)}/ilink/bot/${path}`, {
      headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal, redirect: 'error',
    })
    if (!res.ok || res.redirected || !res.body) { await res.body?.cancel(); throw Error() }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const part of res.body) {
      size += part.byteLength
      if (size > 1024 * 1024) throw Error()
      chunks.push(part)
    }
    signal.throwIfAborted()
    return parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)))
  }

  async login(req: Request, op: string) {
    const { login, body, store } = req
    if (op === 'disconnect') {
      ensure(!this.#session?.pending.length, '仍有未入账的微信消息')
      this.close()
      const oldFile = this.#file
      store.write(() => store.removeImChannel('weixin'))
      if (oldFile) rmSync(oldFile, { force: true })
      this.#session = undefined; this.#file = undefined; this.#abort = new AbortController(); this.status = 'offline'
      return { ok: true }
    }
    ensure(this.status !== 'storage', '请先恢复微信本地状态文件', 409)
    try {
      if (op === 'start') {
        const info = await this.#request(base, 'get_bot_qrcode?bot_type=3', { local_token_list: [] })
        if (!info.qrcode || typeof info.qrcode !== 'string' || !info.qrcode_img_content || typeof info.qrcode_img_content !== 'string') throw Error()
        this.#ticket = { key: info.qrcode, login, base, until: Date.now() + 480_000 }
        return { qr: info.qrcode_img_content }
      }
      const ticket = this.#ticket
      ensure(ticket && ticket.login === login && Date.now() < ticket.until, '微信登录已过期', 409)
      if (op === 'cancel') { this.#ticket = undefined; return { ok: true } }
      ensure(op === 'poll' && !ticket.busy, '正在等待扫码', 409)
      const query = new URLSearchParams({ qrcode: ticket.key })
      if (body.pin) {
        ensure(typeof body.pin === 'string' && /^\d{4,12}$/.test(body.pin), '请输入手机显示的数字')
        query.set('verify_code', body.pin)
      }
      ticket.busy = true
      let result: ObjectRow
      try { result = await this.#request(ticket.base, `get_qrcode_status?${query}`, undefined, undefined, 35_000) }
      finally { ticket.busy = false }
      ensure(this.#ticket === ticket && Date.now() < ticket.until, '微信登录已取消', 409)
      if (result.status === 'scaned_but_redirect') ticket.base = origin(result.redirect_host)
      if (result.status === 'confirmed') {
        const { ilink_bot_id: bot, ilink_user_id: actor, bot_token: token } = result
        if (![bot, actor, token].every((v) => typeof v === 'string' && v.trim())) throw Error()
        const url = origin(result.baseurl), old = this.#session, same = old && old.bot === bot && old.actor === actor
        ensure(same || !old?.pending.length, '旧账号仍有未入账的消息', 409)
        this.close(); this.#abort = new AbortController()
        let createdFile: string | undefined
        if (!this.#file) {
          const dir = join(req.data, 'im-secrets')
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          this.#file = createdFile = join(dir, `weixin-${uid()}`)
        }
        this.#session = { cursor: '', pending: [], ...(same ? old : {}), bot, actor, token, base: url, expired: false }
        this.#save()
        try { store.write(() => store.putImChannel('weixin', this.#file!)) }
        catch (err) {
          if (createdFile) { rmSync(createdFile, { force: true }); this.#file = undefined }
          this.#session = old
          throw err
        }
        this.status = 'offline'; this.start()
        return { state: 'connected' }
      }
      if (['expired', 'verify_code_blocked', 'binded_redirect'].includes(result.status)) { this.#ticket = undefined; return { state: 'expired' } }
      return { state: result.status?.includes('need_verifycode') ? 'pin' : result.status === 'scaned' ? 'scanned' : 'waiting' }
    } catch (err) {
      if (err instanceof Fault) throw err
      throw new Fault('微信连接暂不可用，请稍后再试', 502)
    }
  }

  #reject(session: Profile, code: number): void {
    if (session !== this.#session) return
    if (code === -14) { this.status = 'expired'; session.expired = true }
    else if (code === -2) { this.status = 'awaiting'; delete session.context }
    else return
    this.#save()
  }

  async #drain(session: Profile): Promise<boolean> {
    while (session.pending.length) {
      if (this.#hub.paused || this.#abort.signal.aborted) return false
      const m = session.pending[0]
      if (
        m?.from_user_id === session.actor && (!m.to_user_id || m.to_user_id === session.bot) &&
        m.message_type === 1 && m.message_state === 2 && typeof m.message_id === 'string' && m.message_id
      ) {
        if (typeof m.context_token === 'string' && m.context_token) session.context = m.context_token
        const parsed = extractItems(m.item_list)
        if (this.#hub.paused) return false
        await this.#onText(this.id!, m.message_id, parsed.unsupported ? undefined : parsed.text, parsed.unsupported ? undefined : parsed.media)
        if (this.#hub.paused) return false
      }
      session.pending.shift()
      this.#save()
    }
    this.status = session.context ? 'ready' : 'awaiting'
    if (session.context && !this.#hub.paused) this.#onReady()
    return true
  }

  start(): void {
    const s = this.#session
    if (!s || s.expired || this.status === 'storage') return
    const { signal } = this.#abort
    const read = async () => {
      let pause = 500
      while (!signal.aborted && !s.expired) {
        if (this.#hub.paused) { await sleep(100, undefined, { signal }).catch(() => {}); continue }
        try {
          const drained = await this.#drain(s)
          if (!drained || signal.aborted || s.expired) continue
          const reply = await this.#request(s.base, 'getupdates', { get_updates_buf: s.cursor, base_info }, s.token, 45_000)
          if (signal.aborted || s.expired) return
          if (reply.msgs !== undefined && !Array.isArray(reply.msgs)) throw Error()
          s.pending = reply.msgs ?? []
          if (typeof reply.get_updates_buf === 'string' && reply.get_updates_buf) s.cursor = reply.get_updates_buf
          if (s.pending.length || reply.get_updates_buf) this.#save()
          pause = 500
          if (s.pending.length) continue
        } catch (err) {
          if (signal.aborted) return
          if (err instanceof Denied && err.code === -14) { this.#reject(s, err.code); return }
          this.status = 'retry'
          pause = Math.min(30_000, pause * 2)
        }
        await sleep(pause, undefined, { signal }).catch(() => {})
      }
    }
    void read().catch(() => { if (!signal.aborted) this.status = 'retry' })
  }

  send(id: string, text: string, done: (state: Ack) => void): boolean {
    const s = this.#session, signal = this.#abort.signal
    if (!s?.context || s.expired || signal.aborted) return false
    this.#outgoing = this.#outgoing
      .then(async () => {
        let state: Ack = 'unconfirmed'
        try {
          const parts = text.match(/[\s\S]{1,1400}/gu) ?? []
          for (const [i, part] of parts.entries()) {
            if (signal.aborted || s.expired || !s.context) return
            await this.#request(s.base, 'sendmessage', {
              base_info,
              msg: { from_user_id: '', to_user_id: s.actor, context_token: s.context, client_id: `${id}-${i}`, message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text: part } }] },
            }, s.token)
          }
          state = 'sent'
        } catch (err) {
          if (err instanceof Denied) { state = 'rejected'; this.#reject(s, err.code) }
        } finally {
          if (!signal.aborted) done(state)
        }
      })
      .catch(() => {})
    return true
  }

  close(): void { this.#ticket = undefined; this.#abort.abort() }
}

export function connectWeixin(hub: Hub, onText: Receive, onReady: () => void, transport = fetch) {
  const client = new Weixin(hub, onText, onReady, transport)
  owners.set(hub, client)
  client.start()
  return () => { client.close(); owners.delete(hub) }
}
