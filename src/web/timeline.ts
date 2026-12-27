import { ArrowDown, ChevronRight, Clock3, Quote, Terminal } from 'lucide'
import type { Context, Control, Entry, FileRef } from '../contracts/api.ts'
import { copyButton, documentLink, markdown } from './content.ts'
import { language, tr } from './i18n.ts'
import { question } from './question.ts'
import { button, el, icon, lozenge, type StatusTone, tool } from './ui.ts'

const clockFmt = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit' })
const clock = (time: number) => clockFmt.format(time)
function elapsed(a: number, b: number) {
  const seconds = Math.max(0, Math.round((b - a) / 1000))
  return seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's' : seconds + 's'
}

type EntryDetail = {
  files?: FileRef[]
  legacy?: boolean
  legacyId?: string
  completed?: boolean
  unconfirmed?: boolean
  durationMs?: number
  toolCallId?: string
  tool_call_id?: string
}

type Row = {
  node: HTMLElement
  segments: string[]
  draft: string
  text: string
  renderedText: string
  time: number
  answer: HTMLElement
  details: HTMLDetailsElement
  title: HTMLElement
  process: HTMLElement
  actions: HTMLElement
  toolSteps: Map<string, HTMLElement>
  lastStepText: string
  lastStepNode?: HTMLElement
  final: boolean
  busy: boolean
  pending: number
  count: number
}

type ChatActions = {
  controls: (controls: Control[]) => void
  draft: (text: string, files?: FileRef[]) => void
  active: (busy: boolean) => void
}

export class Timeline {
  scroller = el('div', 'scroller')
  log = el('div', 'timeline')
  earlierWrap = el('div', 'timeline-earlier')
  earlierBtn: HTMLButtonElement
  down = tool(tr('跳到最新消息'), ArrowDown, () => this.bottom(), 'to-bottom')
  turns = new Map<string, Row>()
  messages = new Map<string, HTMLElement>()
  requests = new Map<string, { node: HTMLElement; turn?: string }>()
  current = ''
  key = ''
  ctx: Context
  actions: ChatActions
  attached = true
  observer: ResizeObserver
  scrolled = false
  lastScrollTop = 0
  userScrolling = false
  userScrollTimer = 0
  loadEarlierHandler?: () => Promise<void>
  loadingEarlier = false

  constructor(ctx: Context, actions: ChatActions) {
    this.ctx = ctx
    this.actions = actions
    // F-10: Unique scroll key per project + topic/new
    this.key = 'tycho.position.' + (ctx.project?.id || 'global') + '.' + (ctx.topic?.id || 'new')
    this.log.setAttribute('role', 'log')
    this.log.setAttribute('aria-label', tr('对话记录'))
    this.earlierBtn = button(tr('加载更早消息'), () => void this.triggerEarlier(), undefined, 'btn')
    this.earlierWrap.append(this.earlierBtn)
    this.earlierWrap.hidden = true
    this.log.append(this.earlierWrap)
    this.scroller.append(this.log)
    this.scroller.tabIndex = 0
    this.down.hidden = true

    const markUserIntent = () => {
      this.userScrolling = true
      clearTimeout(this.userScrollTimer)
      this.userScrollTimer = window.setTimeout(() => { this.userScrolling = false }, 220)
    }
    this.scroller.addEventListener('wheel', e => {
      markUserIntent()
      if (e.deltaY < 0) {
        this.attached = false
        this.down.hidden = false
      }
    }, { passive: true })
    this.scroller.addEventListener('pointerdown', markUserIntent, { passive: true })
    this.scroller.addEventListener('touchstart', markUserIntent, { passive: true })
    this.scroller.onscroll = () => {
      const s = this.scroller
      const dist = s.scrollHeight - s.scrollTop - s.clientHeight
      if (this.userScrolling && s.scrollTop < this.lastScrollTop - 2) {
        this.attached = false
      } else if (dist < 24) {
        this.attached = true
      }
      this.lastScrollTop = s.scrollTop
      this.down.hidden = this.attached || s.scrollHeight <= s.clientHeight + 24
    }
    this.observer = new ResizeObserver(() => {
      if (this.attached) this.bottom()
    })
    this.observer.observe(this.log)
    this.observer.observe(this.scroller)
  }

  setEarlier(hasMore: boolean, handler: () => Promise<void>) {
    this.loadEarlierHandler = handler
    this.earlierWrap.hidden = !hasMore
    this.earlierBtn.disabled = false
    this.earlierBtn.textContent = tr('加载更早消息')
  }

  async triggerEarlier() {
    if (!this.loadEarlierHandler || this.loadingEarlier) return
    this.loadingEarlier = true
    this.earlierBtn.disabled = true
    this.earlierBtn.textContent = tr('正在加载更早消息…')
    try {
      await this.loadEarlierHandler()
    } finally {
      this.loadingEarlier = false
      this.earlierBtn.disabled = false
      this.earlierBtn.textContent = tr('加载更早消息')
    }
  }

  replayPreservingScroll(entries: Entry[], intro: HTMLElement) {
    const s = this.scroller
    const distFromBottom = s.scrollHeight - s.scrollTop
    for (const row of this.turns.values()) if (row.pending) cancelAnimationFrame(row.pending)
    this.turns.clear()
    this.messages.clear()
    this.requests.clear()
    this.current = ''
    this.log.replaceChildren(this.earlierWrap, intro)
    for (const e of entries) this.push(e)
    this.flush()
    this.attached = false
    s.scrollTop = Math.max(0, s.scrollHeight - distFromBottom)
    this.lastScrollTop = s.scrollTop
    this.down.hidden = s.scrollHeight - s.scrollTop - s.clientHeight < 24
  }

  reconcileRequests(pendingIds: Set<string>) {
    for (const [reqId, r] of this.requests) {
      if (!pendingIds.has(reqId)) {
        r.node.replaceWith(el('p', 'status-note', tr('原生请求已处理')))
        this.requests.delete(reqId)
      }
    }
  }

  restore() {
    const last = Number(sessionStorage.getItem(this.key))
    if (last > 0 && !this.scrolled) {
      this.attached = false
      this.scroller.scrollTop = last - 1
      this.lastScrollTop = this.scroller.scrollTop
      this.down.hidden = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 24
    } else if (this.attached) {
      this.bottom()
    }
    this.scrolled = true
  }

  bottom() {
    this.attached = true
    this.down.hidden = true
    this.scroller.scrollTop = this.scroller.scrollHeight
    this.lastScrollTop = this.scroller.scrollTop
  }

  destroy() {
    clearTimeout(this.userScrollTimer)
    if (this.scrolled) sessionStorage.setItem(this.key, String(this.attached ? 0 : this.scroller.scrollTop + 1))
    this.observer.disconnect()
    for (const row of this.turns.values()) if (row.pending) cancelAnimationFrame(row.pending)
  }

  user(e: Entry) {
    const receipt = el('small', 'receipt')
    const detail = e.detail as EntryDetail | undefined
    const files = detail?.files || []
    const hasText = Boolean(e.text && e.text.trim())
    const metaItems: (Node | null | false)[] = [
      receipt,
      el('time', 'tabular', clock(e.time)),
      hasText && tool(tr('引用'), Quote, () => this.actions.draft('> ' + (e.text || '').replaceAll('\n', '\n> ') + '\n\n')),
      hasText && copyButton(() => e.text || ''),
    ]
    const node = el(
      'article',
      'user',
      files.length ? el('div', 'attachments', ...files.map((f, i) => documentLink(f, files, i))) : null,
      e.text && el('div', 'bubble', e.text),
      el('div', 'row message-meta', ...metaItems),
    )
    if (e.id) this.messages.set(e.id, receipt)
    if (detail?.unconfirmed || ['pending', 'queued', 'unconfirmed', 'failed', 'error', 'processing', 'unverified'].includes(e.state ?? '')) {
      this.receipt(detail?.unconfirmed ? { ...e, state: 'unconfirmed' } : e)
    }
    this.log.append(node)
  }

  receipt(e: Entry) {
    const n = e.id && this.messages.get(e.id)
    if (!n) return
    const detail = e.detail as EntryDetail | undefined
    const rawState = detail?.unconfirmed ? 'unconfirmed' : (e.type === 'status' || e.type === 'user' ? e.state : e.type)
    const state = rawState === 'processing' || rawState === 'unverified' ? 'unconfirmed' : rawState
    n.classList.remove('error', 'warning')
    if (state === 'unconfirmed' || state === 'failed' || state === 'error') {
      n.classList.add(state === 'unconfirmed' ? 'warning' : 'error')
      n.textContent = state === 'unconfirmed' ? tr('尚未确认送达，可继续发送') : tr('未能送达')
    } else if (state === 'pending' || state === 'queued') {
      n.replaceChildren(icon(Clock3, 12), state === 'queued' ? tr('已排队') : tr('等待投递'))
    } else if (state === 'ack') {
      n.textContent = e.text || tr('原生会话已接收')
    } else {
      n.textContent = ''
    }
    n.title = e.text && e.type !== 'user' ? e.text : ''
  }

  row(e: Entry) {
    const key = e.turn || this.current || e.id || String(e.seq)
    let row = this.turns.get(key)
    if (row) return row
    const title = el('span', '', tr('正在处理…'))
    const process = el('div', 'process')
    const details = el('details', 'steps', el('summary', '', icon(Terminal, 14), title, icon(ChevronRight, 14)), process)
    details.open = true
    const answer = el('div', 'markdown')
    const actions = el('div', 'row reply-actions')
    const node = el('article', 'turn', details, answer, actions)
    row = {
      node, segments: [], draft: '', text: '', renderedText: '', time: e.time,
      details, title, process, answer, actions, toolSteps: new Map(), lastStepText: '',
      final: false, busy: false, pending: 0, count: 0,
    }
    this.turns.set(key, row)
    this.current = key
    this.log.append(node)
    return row
  }

  /** P0-3: Timestamp sits flush-left first; Copy & Quote follow cleanly with zero 60px ghost gap and full opacity. */
  populateActions(row: Row, time: number, badge?: { tone: StatusTone; text: string }) {
    const items: Node[] = []
    if (row.text) {
      items.push(
        el('time', 'tabular', clock(time)),
        copyButton(() => row.text),
        tool(tr('引用'), Quote, () => this.actions.draft('> ' + row.text.replaceAll('\n', '\n> ') + '\n\n')),
      )
    } else {
      items.push(el('time', 'tabular', clock(time)))
    }
    if (badge) items.push(lozenge(badge.text, badge.tone))
    row.actions.replaceChildren(...items)
  }

  markUnconfirmed(row: Row, time: number) {
    row.busy = false
    row.node.classList.remove('running')
    row.details.open = true
    row.details.hidden = false
    row.title.textContent = tr('尚未确认送达')
    this.renderText(row)
    this.populateActions(row, time, { tone: 'warning', text: tr('尚未确认送达') })
    if (this.turns.get(this.current) === row) this.current = ''
    this.actions.active([...this.turns.values()].some(x => x.busy))
  }

  renderText(row: Row) {
    if (row.pending) cancelAnimationFrame(row.pending)
    row.pending = 0
    if (row.text === row.renderedText) return
    row.renderedText = row.text
    markdown(row.answer, row.text)
  }

  flush() {
    for (const row of this.turns.values()) if (row.pending) this.renderText(row)
  }

  push(e: Entry) {
    const detail = e.detail as EntryDetail | undefined
    if (e.type === 'controls') { this.actions.controls(e.controls || []); return }
    if (e.type === 'thread') return
    if (e.type === 'user') { this.user(e); return }
    if (['ack', 'status', 'start', 'end', 'error'].includes(e.type)) this.receipt(e)
    if (e.type === 'ack' || e.type === 'status') {
      if (e.type === 'status' && (e.state === 'unconfirmed' || detail?.unconfirmed)) {
        const existing = this.turns.get(e.turn || e.id || '')
        if (existing) this.markUnconfirmed(existing, e.time)
        const noteText = e.text || (!e.id || !this.messages.has(e.id) ? tr('尚未确认送达，可继续发送') : '')
        if (noteText) this.log.append(el('div', 'warning status-note', noteText))
        return
      }
      if (e.text && (e.type === 'status' || !e.id || !this.messages.has(e.id))) {
        this.log.append(el('div', e.state === 'failed' ? 'error status-note' : 'status-note', e.text))
      }
      return
    }
    if (e.type === 'resolved' && e.request) {
      this.requests.get(e.request)?.node.replaceWith(el('p', 'status-note', e.text || tr('原生请求已处理')))
      this.requests.delete(e.request)
      return
    }
    if (e.type === 'request' && e.request) {
      this.requests.get(e.request)?.node.remove()
      const node = question(this.ctx, e)
      this.requests.set(e.request, { node, turn: e.turn })
      this.log.append(node)
      return
    }
    if (e.type === 'error') {
      // F-10: Clear active turn spinner & stop state on fatal turn error
      const active = this.turns.get(e.turn || this.current || '')
      if (active && active.busy) {
        active.busy = false
        active.node.classList.remove('running')
        active.details.open = true
        active.details.hidden = !active.count
        active.title.textContent = tr('执行未完成')
        this.renderText(active)
        this.populateActions(active, e.time, { tone: 'danger', text: tr('执行失败') })
        if (this.turns.get(this.current) === active) this.current = ''
        this.actions.active([...this.turns.values()].some(x => x.busy))
      }
      this.log.append(el('div', 'error status-note', e.text || tr('原生会话返回错误')))
      return
    }
    const row = this.row(e)
    if (e.type === 'start') {
      row.busy = true
      this.actions.active(true)
      row.node.classList.add('running')
      if (e.text) row.title.textContent = e.text
    } else if (e.type === 'progress') {
      const stepText = e.text || tr('原生工具活动')
      const callId = typeof detail?.toolCallId === 'string' && detail.toolCallId
        ? detail.toolCallId
        : typeof detail?.tool_call_id === 'string' && detail.tool_call_id
          ? detail.tool_call_id
          : ''
      const fillStep = (target: HTMLElement) => {
        const wasOpen = Boolean(target.querySelector('details.step-extra')?.hasAttribute('open'))
        target.replaceChildren(stepText)
        if (e.detail) {
          const extra = el('details', 'step-extra disclosure', el('summary', '', tr('查看详情')), el('pre', '', JSON.stringify(e.detail, null, 2)))
          if (wasOpen) extra.open = true
          target.append(extra)
        }
      }
      const existing = callId
        ? row.toolSteps.get(callId)
        : (!callId && row.lastStepNode && row.lastStepText === stepText ? row.lastStepNode : undefined)
      if (existing) {
        fillStep(existing)
      } else {
        const item = el('div', 'step')
        fillStep(item)
        row.process.append(item)
        row.count++
        row.lastStepText = stepText
        row.lastStepNode = item
        if (callId) row.toolSteps.set(callId, item)
      }
      if (detail?.unconfirmed || e.state === 'unconfirmed') {
        this.markUnconfirmed(row, e.time)
      } else if (detail?.legacy && detail.completed && !row.busy) {
        row.title.textContent = tr('已完成')
      }
    } else if (e.type === 'delta' || e.type === 'answer') {
      if (e.type === 'delta') {
        row.draft += e.text || ''
        row.text = [...row.segments, row.draft].filter(Boolean).join('\n\n')
      } else {
        const incoming = e.text || ''
        const prevCommitted = row.segments.join('\n\n')
        if (incoming) {
          if (prevCommitted && (incoming === prevCommitted || incoming.startsWith(prevCommitted + '\n\n') || incoming.startsWith(prevCommitted + '\n'))) {
            row.segments = [incoming]
          } else {
            row.segments.push(incoming)
          }
        }
        row.draft = ''
        row.text = row.segments.join('\n\n')
        row.final = row.segments.some(s => Boolean(s.trim()))
      }
      if (e.type === 'answer' && (detail?.unconfirmed || e.state === 'unconfirmed')) {
        this.markUnconfirmed(row, e.time)
        return
      }
      if (e.type === 'answer' && (detail?.completed || (detail?.legacy && !row.busy))) {
        row.busy = false
        row.node.classList.remove('running')
        row.details.open = !row.final
        row.details.hidden = !row.count
        row.title.textContent = tr('已完成')
        this.renderText(row)
        this.populateActions(row, e.time)
        if (this.turns.get(this.current) === row) this.current = ''
        this.actions.active([...this.turns.values()].some(x => x.busy))
        return
      }
      if (!row.pending) row.pending = requestAnimationFrame(() => this.renderText(row))
    } else if (e.type === 'end') {
      row.busy = false
      row.node.classList.remove('running')
      if (e.text && !row.text) {
        row.segments = [e.text]
        row.draft = ''
        row.text = e.text
      }
      if (e.text?.trim()) row.final = true
      const unconfirmed = detail?.unconfirmed || e.state === 'unconfirmed'
      if (unconfirmed) {
        row.details.open = true
        row.details.hidden = false
        row.title.textContent = tr('尚未确认送达')
      } else {
        row.details.open = !(row.final && e.state === 'completed')
        row.details.hidden = !row.count
        const ms = detail?.durationMs
        row.title.textContent = tr('用时 ') + elapsed(row.time, ms != null && Number.isFinite(ms) ? row.time + ms : e.time)
        if (e.state === 'failed' || e.state === 'interrupted' || e.state === 'cancelled') row.title.textContent = tr('执行未完成')
      }
      this.renderText(row)
      const badge: { tone: StatusTone; text: string } | undefined = unconfirmed
        ? { tone: 'warning', text: tr('尚未确认送达') }
        : e.state === 'failed'
          ? { tone: 'danger', text: tr('执行失败') }
          : e.state === 'cancelled' || e.state === 'interrupted'
            ? { tone: 'warning', text: tr('已中断') }
            : undefined
      this.populateActions(row, e.time, badge)
      for (const [id, r] of this.requests) {
        if (!r.turn || r.turn === e.turn) {
          r.node.replaceWith(el('p', 'status-note', tr('原生请求已结束')))
          this.requests.delete(id)
        }
      }
      if (this.turns.get(this.current) === row) this.current = ''
      this.actions.active([...this.turns.values()].some(x => x.busy))
    }
  }
}
