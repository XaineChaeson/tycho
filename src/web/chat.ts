import { ArrowUp, ChevronDown, FileText, Monitor, Plus, RefreshCw, Shield, Square, X } from 'lucide'
import type { Context, Control, Driver, Entry, FileRef, Machine, Option, Project, ThreadPreview, ThreadSummary, Topic } from '../contracts/api.ts'
import { MAX_UPLOAD } from '../contracts/protocol.ts'
import { attachFiles } from './desktop.ts'
import { language, tr, trLabel } from './i18n.ts'
import { Timeline } from './timeline.ts'
import { button, el, field, icon, input, isImeEvent, lozenge, modal, modalActions, notice, popover, select, tool } from './ui.ts'

type Draft = { text: string; files: FileRef[]; topic?: string; pending?: { id: string; topic: string; revision: number; settings: Record<string, string> } }
type PriorHint = { ref?: string; node?: string; cwd?: string; driver?: string }
const rank = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const PAGE_LIMIT = 200
const actualId = (c: Control) => c.actual ?? c.current
const optionLabel = (c: Control, id?: string, allControls?: Control[]) => {
  if (!id) return undefined
  const direct = c.options.find(x => x.id === id)?.label
  if (direct) return direct
  if (allControls && (c.category === 'effort' || c.id === 'effort')) {
    const mc = allControls.find(x => x.category === 'model' || x.id === 'model')
    for (const m of mc?.options ?? []) {
      const hit = m.meta?.efforts?.find(e => e.id === id)?.label
      if (hit) return hit
    }
  }
  return id
}

function cleanChoices(settings?: Record<string, string>): Record<string, string> {
  const next = { ...(settings || {}) }
  if (next.mode === 'turbo') delete next.mode
  delete next.confirmTurbo
  return next
}

function controlSummary(c: Control, settings: Record<string, string>, allControls?: Control[]) {
  const live = actualId(c)
  const next = settings[c.id]
  if (next && live && next !== live) return optionLabel(c, live, allControls) + ' → ' + optionLabel(c, next, allControls)
  return optionLabel(c, next || live, allControls)
}

function draft(key: string): Draft {
  try {
    const d = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof d?.text === 'string' && Array.isArray(d.files)) return d
  } catch {}
  return { text: '', files: [] }
}

function extFromMime(mime: string): string {
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'application/json': '.json',
  }
  return map[mime.toLowerCase()] || '.bin'
}

export class Chat {
  root: HTMLElement
  ctx: Context
  project: Project
  topic?: Topic
  timeline: Timeline
  key: string
  editor = el('textarea')
  picker = el('input')
  chips = el('div', 'attachments')
  priorBanner = el('div', 'prior-banner')
  help = el('div', 'hint')
  stop = tool(tr('停止当前回合'), Square, async () => {
    if (!this.topic || this.stopping) return
    this.stopping = true
    this.stop.disabled = true
    this.stop.classList.add('stopping')
    this.stop.title = tr('正在停止…')
    this.stop.setAttribute('aria-label', tr('正在停止…'))
    try {
      await this.ctx.api('/api/cancel', { topic: this.topic.id })
    } catch (e) {
      this.stopping = false
      this.stop.disabled = false
      this.stop.classList.remove('stopping')
      this.stop.title = tr('停止当前回合')
      this.stop.setAttribute('aria-label', tr('停止当前回合'))
      notice(e)
    }
  }, 'stop')
  submit = tool(tr('发送消息'), ArrowUp, () => this.send(), 'send')
  permission = button(tr('权限'), e => this.pick(e.currentTarget as HTMLElement, true), Shield, 'control')
  location = button(tr('执行环境'), () => this.setup(), Monitor, 'control')
  model = button(tr('模型'), e => this.pick(e.currentTarget as HTMLElement, false), undefined, 'control')
  attach = tool(tr('添加附件'), Plus, () => this.picker.click())
  composer = el('div', 'composer')
  intro = el('div', 'empty intro')
  controls: Control[] = []
  choices: Record<string, string> = {}
  choicesDirty = false
  data: Draft
  observing = false
  loading = false
  closed = false
  sending = false
  stopping = false
  preference?: { node: string; driver: string }
  draftEnv?: { node: string; driver: string; cwd: string }
  probedControls = new Map<string, Control[]>()
  probingKeys = new Set<string>()
  prior?: PriorHint
  createdTopic?: Topic
  pendingTurbo = false
  detachFiles: () => void
  uploadQueue: File[] = []
  uploadActive = false
  last = 0
  firstSeq = 0
  hasMore = false
  hydrated = false
  allEntries: Entry[] = []
  queue: Entry[] = []

  get uploading() { return this.uploadQueue.length + (this.uploadActive ? 1 : 0) }

  constructor(root: HTMLElement, ctx: Context, project: Project, topic?: Topic) {
    this.root = root
    this.ctx = ctx
    this.project = project
    this.topic = topic
    this.key = 'tycho.draft.' + project.id + '.' + (topic?.id || 'new')
    this.data = draft(this.key)
    this.choices = cleanChoices(topic?.settings || project.settings)
    this.timeline = new Timeline(ctx, {
      controls: items => { this.controls = items; this.labels() },
      active: busy => {
        this.stop.hidden = !busy
        if (!busy) {
          this.stopping = false
          this.stop.disabled = false
          this.stop.classList.remove('stopping')
          this.stop.title = tr('停止当前回合')
          this.stop.setAttribute('aria-label', tr('停止当前回合'))
        }
        this.submit.title = busy ? tr('排队发送') : tr('发送消息')
      },
      draft: text => {
        this.editor.setRangeText(text, this.editor.selectionStart, this.editor.selectionEnd, 'end')
        this.edit()
        this.editor.focus()
      },
    })
    this.stop.hidden = true
    this.picker.type = 'file'
    this.picker.multiple = true
    this.picker.hidden = true
    this.picker.onchange = () => { if (this.picker.files) this.upload([...this.picker.files]); this.picker.value = '' }
    const editor = this.editor
    editor.rows = 1
    editor.maxLength = 500000
    editor.value = this.data.text
    editor.setAttribute('aria-label', tr('消息'))
    editor.oninput = () => this.edit()
    editor.onkeydown = e => {
      if (e.key === 'Enter' && !isImeEvent(e) && !e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey || !matchMedia('(pointer:coarse)').matches)) {
        e.preventDefault()
        void this.send()
      }
    }
    this.detachFiles = attachFiles(root, editor, this.composer, files => this.upload(files))
    this.location.classList.add('location')
    this.model.classList.add('model')
    this.permission.classList.add('permission')
    const tools = el('div', 'row composer-tools', this.attach, this.picker, this.permission, this.location, el('span', 'grow'), this.model, this.stop, this.submit)
    this.composer.append(this.chips, editor, tools)
    this.priorBanner.hidden = true
    this.help.setAttribute('role', 'status')
    this.timeline.log.append(this.intro)
    root.className = 'chat'
    root.append(this.timeline.scroller, el('div', 'compose-wrap', this.timeline.down, this.priorBanner, this.help, this.composer))
    this.labels()
    this.files()
    this.resize()
    void this.sync()
    this.observe()
    if (!topic) void this.refreshDraftControls()
    if (topic && (!topic.node || !topic.thread)) void this.loadPrior()
    if (!topic && !project.driver && !project.node) {
      this.ctx.api<{ choice?: { node: string; driver: string } }>('/api/accounts').then(result => {
        if (this.closed || this.sending || this.draftEnv || this.data.text || this.data.files.length || this.data.pending) return
        const choice = result.choice
        if (choice && this.eligible.some(n => n.id === choice.node && n.online && n.drivers.some(d => d.id === choice.driver))) {
          this.preference = choice
          this.labels()
          void this.refreshDraftControls()
        }
      }, () => {})
    }
    if (!matchMedia('(pointer:coarse)').matches) editor.focus()
  }

  destroy() {
    this.closed = true
    this.detachFiles()
    this.timeline.destroy()
    for (const n of document.querySelectorAll<HTMLElement>('.popup:popover-open')) n.hidePopover()
  }

  observe(reconnect = false) {
    const t = this.topic
    const parent = this.ctx.state.projects.find(p => p.id === this.project.parent)
    if (!t?.thread || t.archived || this.project.archived || this.project.chat === false || parent?.archived || parent?.chat === false || !this.eligible.some(n => n.id === t.node && n.online)) {
      this.observing = false
      return
    }
    if (this.observing && !reconnect) return
    this.observing = true
    this.ctx.api('/api/observe', { topic: t.id }).catch(e => { if (!this.closed) notice(e) })
  }

  async loadPrior() {
    const t = this.topic
    if (!t || (t.node && t.thread)) return
    try {
      const res = await this.ctx.api<{ topic: string; prior: PriorHint | null }>('/api/topic/prior?topic=' + encodeURIComponent(t.id))
      if (this.closed || this.topic?.id !== t.id) return
      const prior = res.prior
      if (prior && (prior.ref || prior.node || prior.driver || prior.cwd)) {
        this.prior = prior
        this.labels()
      }
    } catch { /* Optional legacy metadata lookup */ }
  }

  update() {
    if (this.ctx.project) this.project = this.ctx.project
    if (this.ctx.topic) {
      const nextRev = this.ctx.topic.revision ?? 0
      const prevRev = this.topic?.revision ?? 0
      if (!this.topic || nextRev > prevRev) {
        this.topic = this.ctx.topic
        this.choices = cleanChoices(this.topic.settings)
      } else if (nextRev === prevRev) {
        this.topic = this.ctx.topic
      }
      if (this.topic.node && this.topic.thread) this.prior = undefined
    } else if (!this.choicesDirty) {
      // F-09: Keep #t=new choices fresh when Project Settings updates
      this.choices = cleanChoices(this.project.settings)
    }
    this.labels()
    this.observe()
    if (!this.controls.length) void this.refreshDraftControls()
  }

  get eligible() {
    const p = this.project
    const parent = this.ctx.state.projects.find(x => x.id === p.parent)
    return this.ctx.state.nodes.filter(n => [p, parent].every(x => !x?.machines?.length || x.machines.includes(n.id)))
  }

  /** F-01 & P11: Single validated environment resolver shared between labels(), effectiveControls(), pick(), and send(). */
  resolveLaunchEnv(): { node?: Machine; driver?: Driver; cwd?: string } {
    const p = this.project, t = this.topic
    if (t) {
      const node = this.ctx.state.nodes.find(n => n.id === t.node)
      const driver = node?.drivers.find(d => d.id === t.driver || d.adapter === t.driver)
      return { node, driver, cwd: t.cwd || undefined }
    }
    const nodes = this.eligible
    const draftNode = this.draftEnv ? nodes.find(n => n.id === this.draftEnv!.node) : undefined
    const node =
      draftNode ||
      nodes.find(n => n.id === (p.node || this.preference?.node)) ||
      (!p.node ? (nodes.find(n => n.online) || nodes[0]) : undefined)
    if (!node) return {}
    const draftDriverId = draftNode && this.draftEnv?.driver ? this.draftEnv.driver : undefined
    const wantedDriver = draftDriverId || p.driver || this.preference?.driver
    const driver = wantedDriver
      ? node.drivers.find(d => d.id === wantedDriver || d.adapter === wantedDriver) || (!p.driver && !draftDriverId ? node.drivers[0] : undefined)
      : node.drivers[0]
    const draftCwd = draftNode && this.draftEnv?.cwd
      ? node.folders.find(f => f === this.draftEnv!.cwd || f.toLowerCase() === this.draftEnv!.cwd.toLowerCase())
      : undefined
    const cwd = draftCwd || (p.cwd
      ? node.folders.find(f => f === p.cwd || f.toLowerCase() === p.cwd!.toLowerCase())
      : node.folders[0])
    return { node, driver, cwd }
  }

  /** Instant 0ms controls: live session controls if present, else CWD-probed or cached driver catalog. */
  effectiveControls(): Control[] {
    if (this.controls.length) return this.controls
    const { node, driver, cwd } = this.resolveLaunchEnv()
    if (!node || !driver) return []
    const key = `${node.id}\0${driver.id}\0${cwd || ''}`
    const probed = this.probedControls.get(key)
    if (probed?.length) return probed
    return driver.controls?.length ? driver.controls : []
  }

  /** Background CWD-aware control refresh (`POST /api/driver/controls`) without blocking instant UI. */
  async refreshDraftControls(onUpdated?: () => void) {
    if (this.closed || this.controls.length) return
    const { node, driver, cwd } = this.resolveLaunchEnv()
    if (!node?.online || !driver) return
    const hasCatalog = Boolean(driver.controls?.length)
    const customCwd = Boolean(cwd && node.folders[0] && cwd !== node.folders[0])
    if (hasCatalog && !customCwd) return
    const key = `${node.id}\0${driver.id}\0${cwd || ''}`
    if (this.probedControls.has(key) || this.probingKeys.has(key)) return
    this.probingKeys.add(key)
    try {
      const res = await this.ctx.api<{ controls?: Control[] }>('/api/driver/controls', {
        node: node.id,
        driver: driver.id,
        ...(cwd ? { cwd } : {}),
      })
      if (this.closed) return
      if (Array.isArray(res?.controls) && res.controls.length) {
        this.probedControls.set(key, res.controls)
        this.labels()
        onUpdated?.()
      }
    } catch {
      // Optional background enrichment; never surface noisy errors
    } finally {
      this.probingKeys.delete(key)
    }
  }

  labels() {
    const p = this.project, t = this.topic
    const { node, driver, cwd } = this.resolveLaunchEnv()
    const ctrls = this.effectiveControls()
    this.editor.placeholder = tr('发消息给「{0}」', p.name)
    this.intro.replaceChildren(el('h1', '', tr('开始与「{0}」对话', p.name)))
    const path = node ? [node.name, cwd].filter(Boolean).join(' · ') : tr('选择执行机器')
    this.location.title = path
    this.location.setAttribute('aria-label', path)
    this.location.replaceChildren(icon(Monitor, 15), el('span', 'clip', path), icon(ChevronDown, 13))
    const display = this.pendingTurbo ? { ...this.choices, mode: 'turbo' } : this.choices
    const access = ctrls.filter(c => this.access(c)).map(c => controlSummary(c, display, ctrls)).filter(Boolean).join(' · ') || tr('沿用原生会话')
    this.permission.title = tr('权限 · ') + access
    this.permission.setAttribute('aria-label', access)
    this.permission.replaceChildren(icon(Shield, 15), el('span', 'clip', access), icon(ChevronDown, 13))
    const model = [driver?.label || t?.driver || p.driver || tr('选择工具'), ...ctrls.filter(c => !this.access(c)).map(c => controlSummary(c, display, ctrls))].filter(Boolean).join(' · ')
    this.model.title = model
    this.model.replaceChildren(el('span', 'clip', model), icon(ChevronDown, 13))
    if (this.prior && t && (!t.node || !t.thread)) {
      const summary = [this.prior.ref, this.prior.driver, this.prior.cwd].filter(Boolean).join(' · ')
      this.priorBanner.hidden = false
      this.priorBanner.replaceChildren(
        el('span', 'grow', el('b', '', tr('原线程提示')), summary ? ' · ' + summary : ''),
        button(tr('预览并绑定原线程'), () => this.setup(this.prior), Monitor, 'btn'),
      )
    } else {
      this.priorBanner.hidden = true
      this.priorBanner.replaceChildren()
    }
    const parent = this.ctx.state.projects.find(x => x.id === p.parent)
    if (p.chat === false || parent?.chat === false || (node && !this.eligible.includes(node))) {
      const origin = parent?.chat === false ? parent : p
      this.help.replaceChildren(button(tr('检查项目对话与机器设置'), () => this.ctx.navigate(origin.id, undefined, 'settings'), Monitor, 'link'))
    } else if (!node || !driver || !cwd) {
      this.help.replaceChildren(button(tr('选择执行环境'), () => this.setup(), Monitor, 'link'))
    } else if (driver.login === false) {
      this.help.replaceChildren(button(tr('在「{0}」上登录', node.name), () => this.ctx.navigate(p.id, t?.id, 'machines'), undefined, 'link'))
    } else if (!node.online) {
      this.help.textContent = tr('执行机器已离线，新消息将排队。')
    } else {
      this.help.replaceChildren()
    }
  }

  receive(entry: Entry) {
    if (this.closed || entry.topic !== this.topic?.id || entry.seq <= this.last) return
    if (this.loading) { this.queue.push(entry); return }
    this.last = entry.seq
    if (!this.firstSeq || entry.seq < this.firstSeq) this.firstSeq = entry.seq
    this.allEntries.push(entry)
    if (this.data.pending?.id === entry.id && entry.type === 'user' && !this.sending) this.clear()
    if (entry.type === 'end' && this.pendingTurbo) { this.pendingTurbo = false; this.labels() }
    if (!['thread', 'controls', 'ack', 'resolved'].includes(entry.type)) this.intro.hidden = true
    this.timeline.push(entry)
  }

  async reconcileOpenRequests() {
    if (this.closed || !this.topic || !this.timeline.requests.size) return
    try {
      const inbox = await this.ctx.api<Entry[] | { requests?: Entry[] }>('/api/inbox')
      if (this.closed) return
      const list = Array.isArray(inbox) ? inbox : (inbox?.requests ?? [])
      const openIds = new Set(list.map(r => r.request).filter((x): x is string => Boolean(x)))
      this.timeline.reconcileRequests(openIds)
    } catch { /* Best-effort reconciliation */ }
  }

  async loadEarlier() {
    if (this.closed || !this.topic || !this.hasMore || !this.firstSeq) return
    const older = await this.ctx.api<Entry[]>(
      '/api/entries?topic=' + encodeURIComponent(this.topic.id) + '&before=' + this.firstSeq + '&limit=' + PAGE_LIMIT,
    )
    if (this.closed) return
    const existing = new Set(this.allEntries.map(e => e.seq))
    const fresh = older.filter(e => !existing.has(e.seq))
    if (fresh.length) {
      this.allEntries = [...fresh, ...this.allEntries].sort((a, b) => a.seq - b.seq)
      this.firstSeq = this.allEntries[0].seq
      this.timeline.replayPreservingScroll(this.allEntries, this.intro)
      void this.reconcileOpenRequests()
    }
    this.hasMore = older.length >= PAGE_LIMIT && this.firstSeq > 1
    this.timeline.setEarlier(this.hasMore, () => this.loadEarlier())
  }

  async sync() {
    if (this.loading || !this.topic) return
    this.loading = true
    try {
      const url = !this.hydrated
        ? '/api/entries?topic=' + encodeURIComponent(this.topic.id) + '&limit=' + PAGE_LIMIT
        : '/api/entries?topic=' + encodeURIComponent(this.topic.id) + '&after=' + this.last
      const entries = await this.ctx.api<Entry[]>(url)
      if (this.closed) return
      const initialLoad = !this.hydrated
      this.hydrated = true
      this.loading = false
      const sorted = entries.concat(this.queue).sort((a, b) => a.seq - b.seq)
      for (const e of sorted) this.receive(e)
      this.queue = []
      if (initialLoad && entries.length >= PAGE_LIMIT && this.firstSeq > 1) {
        this.hasMore = true
        this.timeline.setEarlier(true, () => this.loadEarlier())
      }
      this.timeline.flush()
      this.timeline.restore()
      if (initialLoad) void this.reconcileOpenRequests()
    } catch (e) {
      if (!this.closed) {
        this.help.replaceChildren(
          el('span', 'error', (e as Error).message),
          button(tr('重试'), () => { this.labels(); void this.sync() }, undefined, 'link'),
        )
      }
    } finally { this.loading = false }
  }

  resize() {
    this.editor.style.height = 'auto'
    this.editor.style.height = this.editor.scrollHeight + 'px'
    this.submit.disabled = this.sending || !!this.uploading || !(this.data.text.trim() || this.data.files.length)
    this.attach.disabled = this.sending || !!this.uploading
  }

  save() {
    try {
      if (!this.data.text && !this.data.files.length) sessionStorage.removeItem(this.key)
      else sessionStorage.setItem(this.key, JSON.stringify(this.data))
    } catch { notice(tr('此窗口无法保存草稿，请在切换前复制。')) }
  }

  edit() {
    this.data.text = this.editor.value
    delete this.data.pending
    this.save()
    this.resize()
  }

  clear() {
    this.createdTopic = undefined
    this.data = { text: '', files: [] }
    this.editor.value = ''
    this.files()
    this.edit()
  }

  files() {
    this.chips.replaceChildren(...this.data.files.map((file, i) => el('span', 'attachment', icon(FileText, 15), el('span', 'clip', file.name), tool(tr('移除 ') + file.name, X, () => {
      if (this.sending) return
      this.data.files.splice(i, 1)
      this.files()
      this.edit()
    }))))
    if (this.uploading) this.chips.append(el('small', 'muted', tr('正在上传…')))
  }

  async upload(files: File[]) {
    if (this.closed || this.sending || !files.length) return
    if (files.length + this.uploading + this.data.files.length > 12) { notice(tr('最多添加 12 个附件')); return }
    // F-30: Client-side size check & unnamed clipboard file fallback
    const limitMb = Math.round(MAX_UPLOAD / (1024 * 1024))
    const accepted: File[] = []
    for (const raw of files) {
      if (raw.size > MAX_UPLOAD) {
        notice(tr('文件过大，单文件上限 {0} MB', limitMb))
        continue
      }
      if (!raw.name || !raw.name.trim()) {
        accepted.push(new File([raw], `paste-${Date.now()}${extFromMime(raw.type)}`, { type: raw.type || 'application/octet-stream' }))
      } else {
        accepted.push(raw)
      }
    }
    if (!accepted.length) return
    this.uploadQueue.push(...accepted)
    this.files()
    this.resize()
    if (this.uploadActive) return
    this.uploadActive = true
    try {
      while (this.uploadQueue.length && !this.closed) {
        const file = this.uploadQueue.shift()!
        try {
          const query = new URLSearchParams({ project: this.project.id, name: file.name })
          const f = await this.ctx.api<FileRef>('/api/upload?' + query, file)
          if (this.closed) return
          this.data.files.push(f)
          this.edit()
        } catch (e) { notice(e) }
        finally { this.files(); this.resize() }
      }
    } finally {
      this.uploadActive = false
      this.files()
      this.resize()
    }
  }

  async send(explicitTarget?: Topic) {
    if (this.closed || this.sending) return
    if (!explicitTarget && this.submit.disabled) return
    if (!(this.data.text.trim() || this.data.files.length)) return
    this.sending = true
    this.editor.readOnly = true
    this.help.replaceChildren()
    this.resize()
    const body = this.data
    let target = explicitTarget || this.topic
    try {
      if (!target && this.createdTopic) target = this.ctx.state.topics.find(t => t.id === this.createdTopic!.id) || this.createdTopic
      if (!target && body.topic) target = this.ctx.state.topics.find(t => t.id === body.topic)
      if (!target && body.pending) target = this.ctx.state.topics.find(t => t.id === body.pending?.topic)
      if (!target) {
        const { node, driver, cwd } = this.resolveLaunchEnv()
        if (!node || !driver || !cwd) {
          this.sending = false
          this.editor.readOnly = false
          this.labels()
          this.resize()
          this.setup(undefined, { autoSend: true })
          return
        }
        target = await this.ctx.api<Topic>('/api/topic', { project: this.project.id, node: node.id, driver: driver.id, cwd, settings: cleanChoices(this.choices) })
        if (this.closed) return
        this.createdTopic = target
        body.topic = target.id
        this.save()
      }
      if (this.closed) return
      const sendSettings = cleanChoices(this.choices)
      const usingTurbo = this.pendingTurbo
      if (usingTurbo) { sendSettings.mode = 'turbo'; sendSettings.confirmTurbo = 'true' }
      const pending = body.pending ??= { id: crypto.randomUUID(), topic: target.id, revision: target.revision ?? 0, settings: sendSettings }
      this.save()
      await this.ctx.api('/api/send', { ...pending, text: body.text, files: body.files })
      if (usingTurbo) this.pendingTurbo = false
      if (!this.closed) {
        this.clear()
        this.labels()
        this.timeline.bottom()
        this.editor.focus()
      } else if (draft(this.key).pending?.id === pending.id) sessionStorage.removeItem(this.key)
      if (!this.topic && !this.closed) {
        this.upsertTopic(target)
        await this.ctx.refresh()
        this.upsertTopic(target)
        if (!this.closed) this.ctx.navigate(this.project.id, pending.topic)
      }
    } catch (e) {
      if (!this.closed && target && !this.topic) {
        // F-01: Remember already-created topic for in-place rebind/retry without blocking post-send navigation from #t=new
        this.createdTopic = target
        this.upsertTopic(target)
      }
      if (!this.closed && (e as { status?: number }).status === 409) {
        if (this.pendingTurbo) { this.pendingTurbo = false; this.labels() }
        delete this.data.pending
        this.save()
        await this.ctx.refresh().catch(notice)
        if (!this.closed && target) {
          const fresh = this.ctx.state.topics.find(t => t.id === target!.id)
          if (fresh) {
            if (this.topic) this.topic = fresh
            this.createdTopic = fresh
          }
        }
      }
      if (!this.closed) {
        this.help.replaceChildren(
          el('span', 'error', (e as Error).message),
          button(tr('重新选择执行环境'), () => this.setup(), undefined, 'link'),
        )
      }
    } finally {
      this.sending = false
      this.editor.readOnly = false
      this.resize()
    }
  }

  upsertTopic(t: Topic) {
    const idx = this.ctx.state.topics.findIndex(x => x.id === t.id)
    if (idx >= 0) this.ctx.state.topics[idx] = t
    else this.ctx.state.topics.unshift(t)
  }

  access(c: Control) {
    if (c.category) return c.category === 'permission' || c.category === 'mode'
    return ['mode', 'permissions', 'permission', 'approvalPolicy'].includes(c.id)
  }

  pick(anchor: HTMLElement, permissions: boolean) {
    const title = permissions ? tr('原生权限模式') : tr('模型与推理')
    const form = el('form', 'stack')
    const menu = popover(anchor, title, form)
    const closeMenu = () => { if (menu.isConnected && menu.matches(':popover-open')) menu.hidePopover() }

    const sortEfforts = (list: Option[]) => {
      const items = [...list]
      if (items.length && items.every(v => rank.includes(v.id))) {
        items.sort((a, b) => rank.indexOf(a.id) - rank.indexOf(b.id))
      }
      return items
    }

    const renderBody = () => {
      const allControls = this.effectiveControls()
      const controls = allControls.filter(c => this.access(c) === permissions)
      const pending: Record<string, string> = {}
      form.replaceChildren(el('b', '', title))

      if (!this.topic && !permissions) {
        const env = this.resolveLaunchEnv()
        if (env.node && env.node.drivers.length) {
          const driverSel = select(
            env.node.drivers.map((d): [string, string] => [
              d.id,
              [d.label, d.version, d.login === false ? tr('尚未登录') : d.account].filter(Boolean).join(' · '),
            ]),
            env.driver?.id,
          )
          driverSel.onchange = () => {
            const nextDriver = env.node!.drivers.find(d => d.id === driverSel.value)
            this.draftEnv = { node: env.node!.id, driver: driverSel.value, cwd: env.cwd || env.node!.folders[0] || '' }
            const nextCtrls = this.effectiveControls()
            const filtered: Record<string, string> = {}
            for (const [k, v] of Object.entries(cleanChoices(this.choices))) {
              const matched = nextCtrls.find(c => c.id === k)
              if (matched && matched.options.some(o => o.id === v)) filtered[k] = v
            }
            this.choices = filtered
            this.pendingTurbo = false
            this.labels()
            renderBody()
            if (nextDriver) {
              void this.refreshDraftControls(() => {
                if (menu.isConnected && menu.matches(':popover-open')) renderBody()
              })
            }
          }
          form.append(field(tr('工具 / Harness'), driverSel))
          if (env.driver) {
            const metaRow = el('div', 'row wrap')
            if (env.driver.version) metaRow.append(lozenge(env.driver.version, 'neutral'))
            if (env.driver.login === false) metaRow.append(lozenge(tr('尚未登录'), 'warning'))
            else if (env.driver.login === true) metaRow.append(lozenge(tr('已登录'), 'success'))
            if (metaRow.childElementCount) form.append(metaRow)
          }
        }
      }

      if (!controls.length) {
        const msg = !allControls.length
          ? tr('当前机器离线或尚未同步工具能力，请检查节点在线状态或在「账号与机器」中重新探测。')
          : tr('当前原生会话尚未提供可切换选项。')
        form.append(el('small', 'muted', msg))
      }

      let modelControl: Control | undefined
      let modelSelect: HTMLSelectElement | undefined
      let effortControl: Control | undefined
      let effortSelect: HTMLSelectElement | undefined
      let effortOptionsRef: Option[] = []

      const isModelCtrl = (c: Control) => c.category === 'model' || c.id === 'model'
      const isEffortCtrl = (c: Control) => c.category === 'effort' || c.id === 'effort'

      const syncEffortForModel = (modelId: string, preferredEffort?: string) => {
        if (!modelControl || !effortControl || !effortSelect) return
        const lookupId = modelId || actualId(modelControl)
        const modelOpt = lookupId ? modelControl.options.find(o => o.id === lookupId) : undefined
        const nextEfforts = sortEfforts(modelOpt?.meta?.efforts?.length ? modelOpt.meta.efforts : effortControl.options)
        effortOptionsRef = nextEfforts
        const prev = preferredEffort ?? effortSelect.value
        const keep = prev && nextEfforts.some(o => o.id === prev) ? prev : ''
        effortSelect.replaceChildren(
          new Option(tr('沿用原生会话'), '', false, keep === ''),
          ...nextEfforts.map(v => new Option(v.label, v.id, false, v.id === keep)),
        )
        pending[effortControl.id] = keep
        effortSelect.dispatchEvent(new Event('change'))
      }

      for (const c of controls) {
        const items = isEffortCtrl(c) ? sortEfforts(c.options) : [...c.options]
        const curVal = c.id === 'mode' && this.pendingTurbo ? 'turbo' : (this.choices[c.id] ?? '')
        const s = select([['', tr('沿用原生会话')], ...items.map((v): [string, string] => [v.id, v.label])], curVal)
        pending[c.id] = curVal
        if (isModelCtrl(c)) { modelControl = c; modelSelect = s }
        if (isEffortCtrl(c)) { effortControl = c; effortSelect = s; effortOptionsRef = items }
        const note = el('small', 'muted')
        const nextNote = el('small', 'control-pending')
        const riskNote = el('small', 'warning')
        const live = actualId(c)
        const active = optionLabel(c, live)
        const hasStaticWarn = Boolean(c.sticky || c.warning)
        s.onchange = () => {
          pending[c.id] = s.value
          const pool = isEffortCtrl(c) ? effortOptionsRef : items
          const opt = pool.find(o => o.id === s.value)
          note.textContent = opt?.description || ''
          nextNote.textContent = s.value && live && s.value !== live ? tr('下条生效 · ') + (opt?.label || s.value) : ''
          riskNote.textContent = s.value && (opt?.risky || c.requiresConfirm) && !hasStaticWarn
            ? tr('该选项会放宽原生权限限制，应用前需要确认。')
            : ''
          if (isModelCtrl(c)) syncEffortForModel(s.value)
        }
        form.append(field(trLabel(c.id, c.label), s))
        if (active) form.append(el('small', 'muted', tr('原生当前值 · ') + active))
        form.append(nextNote, note, riskNote)
        if (hasStaticWarn) form.append(el('small', 'warning', c.warning || tr('此选项可能会被原生端持久化保存。')))
        s.dispatchEvent(new Event('change'))
        if (c.scope === 'launch') form.append(el('small', 'warning', tr('该选项在下次启动原生进程时应用。')))
      }
      if (modelSelect && effortSelect && effortControl) syncEffortForModel(modelSelect.value, this.choices[effortControl.id] ?? '')

      const commitApply = async (reset = false) => {
        const wantsTurbo = !reset && pending.mode === 'turbo'
        const next = cleanChoices(this.choices)
        for (const [k, v] of Object.entries(pending)) {
          if (k === 'mode' && v === 'turbo') { delete next.mode; continue }
          if (v && !reset) next[k] = v
          else delete next[k]
        }
        const changed = JSON.stringify(next) !== JSON.stringify(cleanChoices(this.choices)) || this.topic?.settings?.mode === 'turbo'
        try {
          if (this.topic && changed) {
            // F-09: Read live revision right before commit instead of stale open-time snapshot
            const liveRev = this.ctx.state.topics.find(t => t.id === this.topic!.id)?.revision ?? this.topic.revision ?? 0
            const saved = await this.ctx.api<Topic>('/api/topic', { id: this.topic.id, revision: liveRev, settings: next })
            if (this.closed) return
            if ((saved.revision ?? 0) >= (this.topic.revision ?? 0)) this.topic = saved
          }
          this.choices = cleanChoices(this.topic && changed ? this.topic.settings : next)
          if (!this.topic) this.choicesDirty = !reset
          if (reset || 'mode' in pending) this.pendingTurbo = wantsTurbo
          this.labels()
          closeMenu()
        } catch (err) {
          if ((err as { status?: number }).status === 409) {
            closeMenu()
            await this.ctx.refresh().catch(notice)
          }
          notice(err)
        }
      }

      const apply = async (reset = false) => {
        if (!reset) {
          const risky = controls.flatMap(c => {
            const val = pending[c.id]
            const curVal = c.id === 'mode' && this.pendingTurbo ? 'turbo' : this.choices[c.id]
            if (!val || val === curVal) return []
            const opt = c.options.find(o => o.id === val)
            if (!c.requiresConfirm && !opt?.risky) return []
            return [{ control: c, label: opt?.label || val, warning: c.warning || opt?.description || tr('该选项会放宽原生权限限制，应用前需要确认。') }]
          })
          if (risky.length) {
            const confirmBtn = button(tr('确认应用'), () => {
              confirmWin.close()
              void commitApply(false)
            }, undefined, 'btn primary')
            const cancelBtn = button(tr('取消'), () => confirmWin.close(), undefined, 'btn')
            const confirmWin = modal(
              tr('确认更改原生权限'),
              ...risky.map(item => el('div', 'stack', el('b', '', trLabel(item.control.id, item.control.label) + ' · ' + item.label), el('p', 'warning', item.warning))),
              modalActions(confirmBtn, cancelBtn),
            )
            return
          }
        }
        await commitApply(reset)
      }

      if (controls.length) {
        form.append(
          el('small', 'muted', this.topic ? tr('用于下条消息，已排队的消息保持原样。') : tr('新对话预选配置，将在首条消息发送时生效。')),
          modalActions(
            el('button', 'btn primary', tr('应用选择')),
            undefined,
            button(tr('沿用原生会话'), () => void apply(true), undefined, 'link'),
          ),
        )
      }
      form.onsubmit = e => { e.preventDefault(); void apply() }
      if (!permissions) {
        const linkLabel = this.topic ? tr('切换 Harness、账号或机器') : tr('切换机器、目录或绑定原生会话')
        form.append(button(linkLabel, () => { menu.hidePopover(); this.setup() }, Monitor, 'link'))
      }
    }

    renderBody()
    if (!this.controls.length) {
      void this.refreshDraftControls(() => {
        if (menu.isConnected && menu.matches(':popover-open')) renderBody()
      })
    }
  }

  setup(prefill?: PriorHint, opts?: { autoSend?: boolean }) {
    const nodes = this.eligible
    if (!nodes.length) {
      const goBtn = button(tr('接入机器'), () => { d.close(); this.ctx.navigate(this.project.id, this.topic?.id, 'machines') }, Monitor, 'btn primary')
      const cancelBtn = button(tr('取消'), () => d.close(), undefined, 'btn')
      const d = modal(tr('执行环境'), el('p', '', tr('还没有执行机器。')), modalActions(goBtn, cancelBtn))
      return
    }
    const existingTopic = this.topic || this.createdTopic
    const chosen = {
      node: prefill?.node || existingTopic?.node || this.draftEnv?.node || this.project.node || this.preference?.node,
      driver: prefill?.driver || existingTopic?.driver || this.draftEnv?.driver || this.project.driver || this.preference?.driver,
      cwd: prefill?.cwd || existingTopic?.cwd || this.draftEnv?.cwd || this.project.cwd,
      thread: prefill?.ref || '',
    }
    const node = select(nodes.map(n => [n.id, n.name + (n.online ? '' : tr(' · 离线'))]), chosen.node)
    const driver = select([]), cwd = select([])
    const thread = input(chosen.thread, tr('留空会新建原生会话'))
    thread.autocomplete = 'off'
    const threadList = el('div', 'thread-list')
    const previewBox = el('div', 'thread-preview stack')
    previewBox.hidden = true
    const warning = el('div', 'warning')
    const manage = button(tr('账号与机器'), () => { dialog.close(); this.ctx.navigate(this.project.id, this.topic?.id, 'machines') }, Monitor, 'link')
    const note = el('small', 'muted', tr('可接续本机已有的原生线程。当前对话与草稿将保留，运行中的回合不受影响。'))
    const canRebind = Boolean(existingTopic)
    const submit = el('button', 'btn primary', canRebind ? tr('重新绑定当前话题') : tr('确定'))
    const createNew = canRebind ? button(tr('打开新对话'), () => void save(true), undefined, 'btn') : null
    const cancelBtn = button(tr('取消'), () => dialog.close(), undefined, 'btn')
    let listRev = 0, previewRev = 0
    const machine = () => nodes.find(n => n.id === node.value)!
    const loadPreview = async (threadId: string) => {
      const id = threadId.trim(), n = machine()
      if (!id || !n?.online || !driver.value) { previewBox.hidden = true; return }
      const ticket = ++previewRev
      previewBox.hidden = false
      previewBox.replaceChildren(el('small', 'muted', tr('正在读取预览…')))
      try {
        const { preview } = await this.ctx.api<{ preview: ThreadPreview | null }>('/api/thread/preview', {
          node: n.id, driver: driver.value, threadId: id, cwd: cwd.value || undefined, limit: 6,
        })
        if (!dialog.open || ticket !== previewRev) return
        if (!preview) { previewBox.replaceChildren(el('small', 'muted', tr('未找到该原生线程的预览。'))); return }
        const meta = [preview.active ? tr('运行中') : tr('空闲'), tr('{0} 轮', preview.totalTurns ?? preview.turns.length)].join(' · ')
        previewBox.replaceChildren(
          el('div', 'row', el('b', 'grow', preview.title || preview.id), el('small', 'muted tabular', meta)),
          ...preview.turns.map(turn => el(
            'div',
            'thread-turn',
            el('small', 'muted', turn.role === 'user' ? tr('用户') : tr('助手')),
            el('div', '', turn.text.slice(0, 260)),
          )),
        )
      } catch (err) {
        if (dialog.open && ticket === previewRev) previewBox.replaceChildren(el('small', 'error', (err as Error).message))
      }
    }
    const loadThreads = async () => {
      const n = machine()
      const ticket = ++listRev
      if (!n?.online || !driver.value) {
        threadList.replaceChildren(el('small', 'muted', !n?.online ? tr('机器离线，无法列出原生线程。') : tr('这台机器没有可用工具。')))
        return
      }
      threadList.replaceChildren(el('small', 'muted', tr('正在读取原线程…')))
      try {
        const { threads } = await this.ctx.api<{ threads: ThreadSummary[] }>('/api/threads', {
          node: n.id, driver: driver.value, cwd: cwd.value || undefined, limit: 20,
        })
        if (!dialog.open || ticket !== listRev) return
        if (!threads.length) { threadList.replaceChildren(el('small', 'muted', tr('当前目录未发现已有原生线程。'))); return }
        threadList.replaceChildren(...threads.map(t => {
          const meta = [
            t.active ? tr('运行中') : '',
            t.turnCount != null ? tr('{0} 轮', t.turnCount) : '',
            t.updatedAt ? new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' }).format(t.updatedAt) : '',
          ].filter(Boolean).join(' · ')
          const pickBtn = button(t.title || t.id, () => {
            thread.value = t.id
            for (const b of threadList.querySelectorAll('button.thread-item')) b.setAttribute('aria-pressed', String(b === pickBtn))
            void loadPreview(t.id)
          }, undefined, 'thread-item')
          pickBtn.replaceChildren(el('div', 'stack grow', el('b', 'clip', t.title || t.id), el('small', 'muted tabular', meta || t.id)))
          if (thread.value.trim() === t.id) pickBtn.setAttribute('aria-pressed', 'true')
          return pickBtn
        }))
      } catch (err) {
        if (dialog.open && ticket === listRev) threadList.replaceChildren(el('small', 'error', (err as Error).message))
      }
    }
    thread.setAttribute('aria-label', tr('原生线程编号（可选）'))
    const previewBtn = button(tr('预览线程'), () => void loadPreview(thread.value), undefined, 'btn')
    const reloadThreadsBtn = tool(tr('读取原线程'), RefreshCw, () => void loadThreads())
    const threadField = el('div', 'field', el('span', 'field-label', tr('原生线程编号（可选）')), el('div', 'row', thread, previewBtn, reloadThreadsBtn))
    const actionsRow = el('div', 'row modal-actions', manage, el('span', 'grow'), cancelBtn, createNew, submit)
    const form = el(
      'form',
      'stack',
      field(tr('执行机器'), node),
      field(tr('Harness 与账号'), driver),
      field(tr('工作目录'), cwd),
      threadField,
      threadList,
      previewBox,
      note,
      warning,
      actionsRow,
    )
    const dialog = modal(tr('选择执行环境'), form)
    dialog.classList.add('setup-modal')
    const update = () => {
      const n = machine(), d = n.drivers.find(x => x.id === driver.value)
      warning.textContent = !d
        ? tr('这台机器没有可用工具。')
        : !cwd.value
          ? tr('这台机器没有登记工作目录。')
          : d.login === false
            ? tr('请先在该机器上登录。')
            : !n.online
              ? tr('该机器当前离线，新消息将排队。')
              : ''
      manage.textContent = d?.login === false ? tr('前往登录') : tr('账号与机器')
      const disabled = !d || !cwd.value
      submit.disabled = disabled
      if (createNew) createNew.disabled = disabled
      previewBtn.disabled = !n.online || !d || !thread.value.trim()
      reloadThreadsBtn.disabled = !n.online || !d
    }
    node.onchange = () => {
      const n = machine()
      const matchedDriver = n.drivers.find(d => d.id === chosen.driver || d.adapter === chosen.driver)
      driver.replaceChildren(...n.drivers.map(d => new Option([d.label, d.account].filter(Boolean).join(' · '), d.id, false, d.id === matchedDriver?.id)))
      cwd.replaceChildren(...n.folders.map(path => new Option(path, path, false, path === chosen.cwd)))
      update()
      void loadThreads()
    }
    driver.onchange = () => { update(); void loadThreads() }
    cwd.onchange = () => { update(); void loadThreads() }
    thread.oninput = update
    node.dispatchEvent(new Event('change'))
    if (chosen.thread) void loadPreview(chosen.thread)
    const save = async (asNew: boolean) => {
      submit.disabled = true
      if (createNew) createNew.disabled = true
      warning.textContent = ''
      try {
        if (!asNew && existingTopic) {
          const rebound = await this.ctx.api<Topic>('/api/topic', {
            id: existingTopic.id,
            revision: existingTopic.revision ?? 0,
            node: node.value,
            driver: driver.value,
            cwd: cwd.value,
            thread: thread.value.trim(),
          })
          if (this.closed) return
          if (this.topic) this.topic = rebound
          else this.createdTopic = rebound
          this.controls = []
          this.pendingTurbo = false
          this.choices = cleanChoices(rebound.settings)
          this.prior = undefined
          this.upsertTopic(rebound)
          dialog.close()
          await this.ctx.refresh()
          this.labels()
          if (this.topic) {
            void this.sync()
            this.observe(true)
          }
          return
        }
        const env = this.resolveLaunchEnv()
        const sameDriver = driver.value === (env.driver?.id || this.project.driver) && node.value === (env.node?.id || this.project.node)
        const next = await this.ctx.api<Topic>('/api/topic', {
          project: this.project.id,
          from: this.topic?.id,
          node: node.value,
          driver: driver.value,
          cwd: cwd.value,
          thread: thread.value.trim() || undefined,
          settings: sameDriver ? cleanChoices(this.choices) : {},
        })
        if (this.closed) return
        // F-01: When setup was triggered by Send, deliver the pending message immediately instead of leaving it unsent
        if (opts?.autoSend && !this.topic && (this.data.text.trim() || this.data.files.length)) {
          this.createdTopic = next
          this.data.topic = next.id
          this.save()
          this.upsertTopic(next)
          dialog.close()
          await this.send(next)
          return
        }
        const to = 'tycho.draft.' + this.project.id + '.' + next.id
        if (!this.topic && !sessionStorage.getItem(to)) {
          delete this.data.pending
          sessionStorage.setItem(to, JSON.stringify(this.data))
          sessionStorage.removeItem(this.key)
        }
        this.upsertTopic(next)
        dialog.close()
        await this.ctx.refresh()
        this.upsertTopic(next)
        if (!this.closed) this.ctx.navigate(this.project.id, next.id)
      } catch (err) {
        warning.textContent = (err as Error).message
        submit.disabled = false
        if (createNew) createNew.disabled = false
      }
    }
    form.onsubmit = e => { e.preventDefault(); void save(!canRebind) }
  }
}
