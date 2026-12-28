import {
  Activity, Archive, ArchiveRestore, BookOpen, CalendarClock, ChevronDown, ChevronRight, Cpu, Ellipsis,
  GripVertical, History, Inbox, LogOut, Menu, Monitor, Moon, PanelLeftClose, PanelLeftOpen,
  PanelRightClose, PanelRightOpen, Pin, PinOff, Plug, Plus, Search, Settings, SquarePen, Sun, Trash2, X,
} from 'lucide'
import type { Context, Entry, Project, State, Topic } from '../contracts/api.ts'
import { Chat } from './chat.ts'
import { desktop, desktopBridge, type ThemeChoice } from './desktop.ts'
import { fmtDate, language, tr, trError } from './i18n.ts'
import { mount, type ModuleHandle } from './modules/index.ts'
import { button, confirmModal, deleteProjectModal, el, field, get, icon, input, lozenge, modal, modalActions, notice, popover, toggleSwitch, tool } from './ui.ts'

const projectTabs = { chat: tr('对话'), work: tr('工作'), schedule: tr('定时'), files: tr('文件'), wiki: tr('项目知识'), settings: tr('设置') }
const globalTabs = { overview: tr('工作概览'), inbox: tr('收件箱'), schedules: tr('定时'), knowledge: tr('知识与技能'), machines: tr('账号与机器'), connections: tr('外部连接'), system: tr('系统'), search: tr('搜索') }
const companionTabs: readonly ['work' | 'files' | 'wiki', string][] = [['work', tr('工作')], ['files', tr('文件')], ['wiki', tr('项目知识')]]
const gate = get('gate'), shell = get('shell'), login = get<HTMLFormElement>('login'), view = get('view')
const media = matchMedia('(max-width:820px)'), wideMedia = matchMedia('(min-width:1200px)')
const darkMedia = matchMedia('(prefers-color-scheme: dark)')

let epoch = 0, stream: EventSource | undefined, chat: Chat | undefined, activeModule: ModuleHandle | undefined
let companionModule: ModuleHandle | undefined, companionPane: HTMLElement | undefined, companionProjectId = ''
let current = '', section = '', currentLabel = '', active = false, streamOnline = false, sseReconnecting = false
let refreshInFlight: Promise<void> | undefined, refreshQueued = false, refreshToken = 0
let reconnectTimer = 0, reloadTimer = 0, backoff = 1000, unread = 0
let streamConnectingSince = 0, hiddenSince = 0, watchdogTimer = 0
let orderTimer = 0
let lastSidebarSig = '', lastTopbarSig = '', sidebarDeferred = false
let currentThemeChoice: ThemeChoice = 'auto'
let revokedBanner: HTMLElement | undefined

const pendingOrder = new Map<string, { order: number; group: string; pinned?: boolean }>()
const newChatProjects = new Set<string>()
const ctx: Context = { state: { nodes: [], topics: [], projects: [], seq: 0 }, api, refresh, navigate, notice }

const visible = () => ctx.state.projects.filter(p => !p.archived).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
const archivedProjects = () => ctx.state.projects.filter(p => Boolean(p.archived)).sort((a, b) => a.name.localeCompare(b.name, language))
const threads = (p: string) => ctx.state.topics.filter(t => t.project === p && !t.archived).sort((a, b) => b.updated - a.updated)
const getPref = (key: string) => localStorage.getItem('tycho.' + key)
const setPref = (key: string, value: string) => localStorage.setItem('tycho.' + key, value)
const readList = (key: string): string[] => {
  try {
    const v = JSON.parse(getPref(key) || '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch { return [] }
}
const writeList = (key: string, items: string[]) => setPref(key, JSON.stringify(items))
const pinnedSet = () => new Set(readList('pinned'))
const isPinned = (p: Project) => typeof p.pinned === 'boolean' ? p.pinned : pinnedSet().has(p.id)

let companionOpen = getPref('companion.open') === '1'
let companionTab: 'work' | 'files' | 'wiki' = (
  ['work', 'files', 'wiki'].includes(getPref('companion.tab') || '') ? getPref('companion.tab') : 'work'
) as 'work' | 'files' | 'wiki'
let companionWidth = Number(getPref('companion.width')) || 0
let admissionTimer = 0

function stopAdmissionPoll() { clearTimeout(admissionTimer); admissionTimer = 0 }

function closeCompanion() {
  companionModule?.dispose()
  companionModule = undefined
  companionPane?.remove()
  companionPane = undefined
  companionProjectId = ''
}

function disconnect(text = '') {
  epoch++
  refreshInFlight = undefined
  refreshQueued = false
  active = false
  streamOnline = false
  sseReconnecting = false
  unread = 0
  streamConnectingSince = 0
  lastSidebarSig = ''
  lastTopbarSig = ''
  desktopBridge.setBadge(0)
  stopAdmissionPoll()
  clearTimeout(reconnectTimer); reconnectTimer = 0
  clearTimeout(reloadTimer); reloadTimer = 0
  clearTimeout(orderTimer); orderTimer = 0
  clearInterval(watchdogTimer); watchdogTimer = 0
  pendingOrder.clear()
  newChatProjects.clear()
  backoff = 1000
  stream?.close()
  stream = undefined
  closeCompanion()
  activeModule?.dispose()
  chat?.destroy()
  chat = undefined
  activeModule = undefined
  current = ''
  ctx.project = ctx.topic = undefined
  ctx.state = { nodes: [], topics: [], projects: [], seq: 0 }
  view.replaceChildren()
  for (const n of document.querySelectorAll('dialog,.popup')) n.remove()
  shell.hidden = get('boot').hidden = true
  gate.hidden = login.hidden = false
  get('login-error').hidden = !text
  get('login-error').textContent = text
  login.querySelector<HTMLInputElement>('input[name=password]')?.focus()
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const gen = epoch
  if (!path.startsWith('/api/')) throw new Error(tr('无效的地址'))
  const data = body instanceof Blob ? body : JSON.stringify(body)
  const method = data === undefined ? 'GET' : 'POST'
  const headers: Record<string, string> = data === undefined
    ? {}
    : { 'X-Tycho': '1', 'Content-Type': body instanceof Blob ? body.type || 'application/octet-stream' : 'application/json' }
  if (desktopBridge.isDesktop()) {
    Object.assign(headers, await desktopBridge.originHeaders(method, path.split('?')[0]))
  }
  const response = await fetch(path, { method, body: data, cache: 'no-store', headers })
  if (epoch !== gen) throw new Error(tr('连接已切换'))
  const publicAuth = path === '/api/login' || path === '/api/admissions' || path === '/api/admissions/claim'
  if (response.status === 401 && !publicAuth) disconnect(active ? tr('会话已失效，请重新连接。') : '')
  const reply = await response.json().catch(() => null)
  if (!response.ok) {
    throw Object.assign(
      new Error(trError(reply?.code, reply?.error || tr('请求未完成（{0}）', response.status))),
      { status: response.status, code: reply?.code, detail: reply?.detail },
    )
  }
  return reply
}

async function refresh() {
  refreshQueued = true
  if (refreshInFlight) return refreshInFlight
  const gen = epoch, token = ++refreshToken
  refreshInFlight = (async () => {
    try {
      while (refreshQueued && epoch === gen) {
        refreshQueued = false
        const state = await api<State>('/api/state')
        if (epoch !== gen) return
        ctx.state = state
        if (active) route()
      }
    } finally {
      if (refreshToken === token) {
        refreshInFlight = undefined
        refreshQueued = false
      }
    }
  })()
  return refreshInFlight
}

function scheduleReload(source: EventSource) {
  if (reloadTimer) return
  reloadTimer = window.setTimeout(() => {
    reloadTimer = 0
    if (source === stream && active) refresh().catch(err => { if (streamOnline) notice(err) })
  }, 120)
}

function scheduleReconnect(gen: number) {
  if (reconnectTimer || !active || epoch !== gen) return
  const wait = backoff
  backoff = Math.min(15000, backoff * 2)
  reconnectTimer = window.setTimeout(async () => {
    reconnectTimer = 0
    if (!active || epoch !== gen) return
    try {
      await refresh()
      if (!active || epoch !== gen) return
      backoff = 1000
      openStream(true)
      void chat?.sync()
      chat?.observe(true)
    } catch {
      if (!active || epoch !== gen) return
      streamOnline = false
      connection(false)
      if (currentLabel) topbar(currentLabel)
      scheduleReconnect(gen)
    }
  }, wait)
}

function forceReconnect(gen: number) {
  if (!active || epoch !== gen) return
  stream?.close()
  stream = undefined
  streamOnline = false
  sseReconnecting = true
  streamConnectingSince = 0
  connection(false)
  if (currentLabel) topbar(currentLabel)
  scheduleReconnect(gen)
}

function openStream(recovered = false) {
  const gen = epoch
  stream?.close()
  clearTimeout(reconnectTimer); reconnectTimer = 0
  clearInterval(watchdogTimer); watchdogTimer = 0
  const source = stream = new EventSource('/api/stream?after=' + ctx.state.seq)
  streamConnectingSince = Date.now()
  let reconnecting = recovered
  source.onopen = () => {
    if (stream !== source || !active) return
    streamOnline = true
    sseReconnecting = false
    streamConnectingSince = 0
    backoff = 1000
    connection(true)
    if (currentLabel) topbar(currentLabel)
    if (reconnecting) { scheduleReload(source); void chat?.sync(); chat?.observe(true) }
    reconnecting = false
  }
  source.onerror = () => {
    if (stream !== source || !active) return
    streamOnline = false
    sseReconnecting = true
    if (!streamConnectingSince) streamConnectingSince = Date.now()
    connection(false)
    if (currentLabel) topbar(currentLabel)
    reconnecting = true
    if (source.readyState === EventSource.CLOSED) {
      source.close()
      if (stream === source) stream = undefined
      streamConnectingSince = 0
      scheduleReconnect(gen)
    }
  }
  source.onmessage = e => {
    if (stream !== source || !active) return
    streamConnectingSince = 0
    const message = JSON.parse(e.data) as { type: 'entry'; entry: Entry } | { type: 'state'; seq: number }
    if (message.type === 'state') scheduleReload(source)
    else {
      const { entry } = message
      chat?.receive(entry)
      const target = ctx.state.topics.find(t => t.id === entry.topic)
      if (target) { target.updated = entry.time; if (entry.thread) target.thread = entry.thread }
      if (document.hidden && (entry.type === 'request' || entry.type === 'end')) {
        unread++
        desktopBridge.setBadge(unread)
        desktopBridge.notify(tr('Tycho 通知'), entry.type === 'request' ? tr('有新的原生审批请求') : tr('对话回合已完成'))
      }
      if (!target || ['thread', 'end', 'request', 'resolved'].includes(entry.type)) scheduleReload(source)
    }
  }
  // F-26: Watchdog catches EventSource stalled in CONNECTING (> 10s) after sleep/NAT drop
  watchdogTimer = window.setInterval(() => {
    if (stream !== source || !active || epoch !== gen) return
    if (source.readyState === EventSource.CONNECTING && streamConnectingSince && Date.now() - streamConnectingSince > 10000) {
      forceReconnect(gen)
    }
  }, 4000)
}

window.addEventListener('online', () => {
  if (!active) return
  if (!stream || stream.readyState !== EventSource.OPEN) {
    backoff = 1000
    forceReconnect(epoch)
  }
})

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenSince = Date.now()
    return
  }
  if (unread) { unread = 0; desktopBridge.setBadge(0) }
  if (active && hiddenSince && Date.now() - hiddenSince > 30000) {
    hiddenSince = 0
    if (!stream || stream.readyState !== EventSource.OPEN) {
      backoff = 1000
      forceReconnect(epoch)
    } else {
      refresh().catch(() => forceReconnect(epoch))
    }
  }
})

/** F-25: Render clear alert banner when Desktop client identity has been revoked. */
function syncRevokedBanner() {
  const revoked = desktopBridge.isRevoked()
  if (!revoked) {
    revokedBanner?.remove()
    revokedBanner = undefined
    return
  }
  if (revokedBanner?.isConnected) return
  const resetBtn = button(tr('重置本机桌面身份'), async () => {
    resetBtn.disabled = true
    try {
      await desktopBridge.resetIdentity()
      revokedBanner?.remove()
      revokedBanner = undefined
      notice(tr('已重置桌面身份，正在重新连接…'))
      if (active) await refresh()
    } catch (e) {
      notice(e)
      resetBtn.disabled = false
    }
  }, undefined, 'btn primary')
  revokedBanner = el(
    'div',
    'alert-banner alert-banner-danger desktop-revoked-banner row',
    el('span', 'grow', tr('本机桌面身份已被吊销，请重置后重新绑定。')),
    resetBtn,
  )
  revokedBanner.setAttribute('role', 'alert')
  get('top').after(revokedBanner)
}
window.addEventListener('tycho-desktop-revoked', () => syncRevokedBanner())

async function connect() {
  stopAdmissionPoll()
  await refresh()
  active = true
  gate.hidden = true
  shell.hidden = false
  syncRevokedBanner()
  if (!location.hash && getPref('route')) history.replaceState(null, '', getPref('route')!)
  route()
  openStream(false)
}

function setupLogin() {
  const errEl = get('login-error')
  const pwdField = login.querySelector<HTMLElement>('label.field')!
  const pwdInput = login.querySelector<HTMLInputElement>('input[name=password]')!
  const submitBtn = login.querySelector<HTMLButtonElement>('button.primary')!
  const usePassphrase = el('input'); usePassphrase.type = 'checkbox'; usePassphrase.name = 'usePassphrase'
  const rememberKey = el('input'); rememberKey.type = 'checkbox'; rememberKey.name = 'remember'
  const keyOpts = el(
    'div',
    'stack login-opts',
    el('label', 'row login-opt', usePassphrase, el('span', '', tr('使用登录口令'))),
    el('label', 'row login-opt', rememberKey, el('span', '', tr('保持登录 30 天'))),
  )
  const keyPane = el('div', 'stack', pwdField, keyOpts, submitBtn)

  const deviceInput = input('', tr('设备名称（可选）'))
  deviceInput.setAttribute('aria-label', tr('设备名称'))
  const rememberCode = el('input'); rememberCode.type = 'checkbox'
  const codeBox = el('div', 'admission-box stack')
  codeBox.hidden = true
  const requestBtn = button(tr('获取 6 位设备码'), () => void startAdmission(), undefined, 'btn primary')
  const codePane = el(
    'div',
    'stack',
    deviceInput,
    el('label', 'row login-opt', rememberCode, el('span', '', tr('保持登录 30 天'))),
    codeBox,
    requestBtn,
  )
  codePane.hidden = true

  let mode: 'key' | 'code' = 'key'
  const keyTab = button(tr('密钥登录'), () => setMode('key'), undefined, 'segmented-btn grow')
  const codeTab = button(tr('6位设备码'), () => setMode('code'), undefined, 'segmented-btn grow')
  const modeBar = el('div', 'row login-tabs segmented', keyTab, codeTab)
  function setMode(next: 'key' | 'code') {
    mode = next
    stopAdmissionPoll()
    errEl.hidden = true
    keyTab.setAttribute('aria-pressed', String(next === 'key'))
    codeTab.setAttribute('aria-pressed', String(next === 'code'))
    keyPane.hidden = next !== 'key'
    codePane.hidden = next !== 'code'
    pwdInput.required = next === 'key'
    if (next === 'key') pwdInput.focus()
  }
  async function startAdmission() {
    stopAdmissionPoll()
    errEl.hidden = true
    requestBtn.disabled = true
    try {
      const created = await api<{ id: string; code: string; expiresAt: number }>('/api/admissions', {
        kind: 'browser',
        device: deviceInput.value.trim() || navigator.userAgent.slice(0, 120),
        remember: rememberCode.checked,
      })
      const formatted = created.code.length === 6 ? `${created.code.slice(0, 3)} ${created.code.slice(3)}` : created.code
      const statusEl = el('small', 'muted', tr('等待控制台批准…'))
      codeBox.hidden = false
      codeBox.replaceChildren(
        el('div', 'admission-code tabular', formatted),
        el('small', 'muted', tr('请在已登录的控制台「系统」页批准此设备。')),
        el('small', 'muted tabular', tr('设备码有效至 {0}', fmtDate(created.expiresAt))),
        statusEl,
      )
      requestBtn.textContent = tr('重新获取设备码')
      const poll = async () => {
        if (active || mode !== 'code') return
        try {
          const claim = await api<{ state: string; ok?: boolean }>('/api/admissions/claim', { id: created.id, code: created.code })
          if (claim.state === 'claimed' || claim.ok) { await connect(); return }
          if (Date.now() >= created.expiresAt) throw new Error(tr('设备准入已过期或被拒绝，请重新获取。'))
          admissionTimer = window.setTimeout(() => void poll(), 2000)
        } catch (err) {
          stopAdmissionPoll()
          statusEl.textContent = ''
          errEl.hidden = false
          errEl.textContent = (err as Error).message || tr('设备准入已过期或被拒绝，请重新获取。')
        }
      }
      admissionTimer = window.setTimeout(() => void poll(), 1500)
    } catch (err) {
      errEl.hidden = false
      errEl.textContent = (err as Error).message
    } finally { requestBtn.disabled = false }
  }
  login.querySelector('h1')!.after(modeBar, keyPane, codePane)
  setMode('key')
  login.onsubmit = async e => {
    e.preventDefault()
    if (mode !== 'key') return
    submitBtn.disabled = true
    try {
      const val = pwdInput.value
      await api('/api/login', { [usePassphrase.checked ? 'passphrase' : 'secret']: val, remember: rememberKey.checked })
      login.reset()
      await connect()
    } catch (err) { disconnect((err as Error).message) }
    finally { submitBtn.disabled = false }
  }
}

function applyCompanionWidth(pane: HTMLElement) {
  if (companionWidth >= 320 && companionWidth <= 680) {
    pane.style.width = companionWidth + 'px'
  } else {
    pane.style.width = ''
  }
}

function syncCompanion() {
  if (section !== 'chat' || !ctx.project || !companionOpen || !wideMedia.matches) {
    closeCompanion()
    if (currentLabel) topbar(currentLabel)
    return
  }
  // F-12: Keep companion pane alive across same-project topic switches!
  if (companionPane && companionProjectId !== ctx.project.id) {
    closeCompanion()
  }
  if (!companionPane) {
    companionProjectId = ctx.project.id
    const body = el('div', 'companion-body')
    const tabBar = el('div', 'row companion-tabs')
    const header = el('div', 'row companion-head', tabBar, tool(tr('关闭分屏'), X, () => toggleCompanion()))
    const resizer = el('div', 'companion-resizer')
    resizer.setAttribute('role', 'separator')
    resizer.setAttribute('aria-orientation', 'vertical')
    resizer.setAttribute('aria-label', tr('调整分屏宽度'))
    resizer.tabIndex = 0
    companionPane = el('aside', 'companion-pane', resizer, header, body)
    applyCompanionWidth(companionPane)
    const setWidth = (next: number) => {
      const clamped = Math.max(320, Math.min(680, Math.round(next)))
      companionWidth = clamped
      setPref('companion.width', String(clamped))
      if (companionPane) applyCompanionWidth(companionPane)
    }
    resizer.onpointerdown = e => {
      if (e.button !== 0 || !companionPane) return
      e.preventDefault()
      resizer.setPointerCapture(e.pointerId)
      const startX = e.clientX
      const startW = companionPane.getBoundingClientRect().width
      const onMove = (ev: PointerEvent) => setWidth(startW + (startX - ev.clientX))
      const onDone = () => {
        resizer.removeEventListener('pointermove', onMove)
        resizer.removeEventListener('pointerup', onDone)
        resizer.removeEventListener('pointercancel', onDone)
      }
      resizer.addEventListener('pointermove', onMove)
      resizer.addEventListener('pointerup', onDone)
      resizer.addEventListener('pointercancel', onDone)
    }
    resizer.onkeydown = e => {
      if (!companionPane) return
      const w = companionPane.getBoundingClientRect().width
      if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth(w + 24) }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setWidth(w - 24) }
    }
    view.append(companionPane)
    const renderTabs = () => {
      tabBar.replaceChildren(...companionTabs.map(([id, lbl]) => button(lbl, () => {
        if (companionTab === id) return
        companionTab = id
        setPref('companion.tab', id)
        renderTabs()
        companionModule?.dispose()
        body.replaceChildren()
        companionModule = mount(body, id, ctx)
      }, undefined, id === companionTab ? 'on' : '')))
    }
    renderTabs()
    companionModule = mount(body, companionTab, ctx)
  } else {
    if (companionPane.parentElement !== view) view.append(companionPane)
    companionModule?.update?.()
  }
  if (currentLabel) topbar(currentLabel)
}

function toggleCompanion() {
  companionOpen = !companionOpen
  setPref('companion.open', companionOpen ? '1' : '0')
  syncCompanion()
}
wideMedia.addEventListener('change', () => { if (active && section === 'chat') syncCompanion() })

function navigate(project: string, topic?: string, tab = 'chat') {
  if (project && tab === 'chat') {
    if (topic === 'new') newChatProjects.add(project)
    else if (topic) newChatProjects.delete(project)
  }
  const args = Object.hasOwn(globalTabs, tab)
    ? new URLSearchParams({ v: tab })
    : new URLSearchParams({ p: project, v: tab, ...(topic && tab === 'chat' ? { t: topic } : {}) })
  const hash = '#' + args
  if (hash === location.hash) route()
  else location.hash = hash
  toggleSidebar(false)
}

function route() {
  if (!active) return
  const args = new URLSearchParams(location.hash.slice(1))
  section = args.get('v') || 'chat'
  if (!Object.hasOwn(projectTabs, section) && !Object.hasOwn(globalTabs, section)) section = 'chat'
  const isGlobal = Object.hasOwn(globalTabs, section)
  const projects = visible()
  const preferred = args.get('p') || getPref('project') || new URLSearchParams(getPref('route')?.slice(1)).get('p')
  const p = ctx.project = projects.find(x => x.id === preferred) || projects[0]
  const topicId = args.get('t')
  const topics = p ? threads(p.id) : []
  // F-12: Preserve #t=new across tab switches on the same project
  if (p && section === 'chat') {
    if (topicId === 'new') newChatProjects.add(p.id)
    else if (topicId) newChatProjects.delete(p.id)
  }
  const wantNew = Boolean(p && (topicId === 'new' || (!topicId && newChatProjects.has(p.id))))
  const t = ctx.topic = wantNew
    ? undefined
    : topics.find(x => x.id === topicId) || topics.find(x => x.id === getPref('topic.' + p?.id)) || topics[0]
  const label = currentLabel = (projectTabs as Record<string, string>)[section] || (globalTabs as Record<string, string>)[section]
  const key = isGlobal
    ? JSON.stringify([section])
    : section === 'chat'
      ? JSON.stringify([section, p?.id, t?.id || 'new'])
      : JSON.stringify([section, p?.id])
  if (isGlobal) {
    const canonical = '#' + new URLSearchParams({ v: section })
    if (location.hash !== canonical) history.replaceState(null, '', canonical)
    setPref('route', canonical)
  } else if (p) {
    const canonical = '#' + new URLSearchParams(section === 'chat' ? { p: p.id, v: section, t: t?.id || 'new' } : { p: p.id, v: section })
    if (location.hash !== canonical) history.replaceState(null, '', canonical)
    setPref('route', canonical)
    setPref('project', p.id)
  }
  if (p && t) setPref('topic.' + p.id, t.id)
  document.title = (isGlobal ? [label, 'tycho'] : [p?.name, label, 'tycho']).filter(Boolean).join(' · ')
  sidebar()
  topbar(label)
  if (current === key) {
    chat?.update()
    activeModule?.update?.()
    companionModule?.update?.()
    return
  }
  current = key
  const keepCompanion = Boolean(section === 'chat' && p && companionPane && companionProjectId === p.id && companionOpen && wideMedia.matches)
  if (!keepCompanion) closeCompanion()
  activeModule?.dispose()
  activeModule = undefined
  chat?.destroy()
  chat = undefined
  if (keepCompanion && companionPane) {
    // Keep companionPane alive in DOM while replacing only the chat pane
    for (const child of [...view.children]) if (child !== companionPane) child.remove()
  } else {
    view.replaceChildren()
  }
  view.className = ''
  if (!p && Object.hasOwn(projectTabs, section)) {
    view.append(el(
      'section',
      'empty welcome',
      el('h1', '', tr('创建你的第一个项目')),
      el('p', 'muted', tr('选择执行机器和工作目录，开始原生会话。')),
      button(tr('新建项目'), () => editProject(), Plus, 'btn primary'),
    ))
  } else if (section === 'chat' && p) {
    view.className = 'chat-stage'
    const pane = el('div', 'chat-pane')
    if (keepCompanion && companionPane) view.insertBefore(pane, companionPane)
    else view.append(pane)
    chat = new Chat(pane, ctx, p, t)
    pane.classList.add('chat-pane')
    syncCompanion()
  } else {
    const host = el('div', 'module')
    view.append(host)
    activeModule = mount(host, section, ctx)
  }
}

function toggleSidebar(open: boolean) {
  document.body.classList.toggle('nav-open', open)
  document.querySelector('main')!.inert = media.matches && open
  get('sidebar').inert = media.matches && !open
}
get('shade').onclick = () => toggleSidebar(false)
media.addEventListener('change', () => toggleSidebar(false))
toggleSidebar(false)

function connection(online: boolean) {
  const count = ctx.state.nodes.filter(n => n.online).length
  const node = ctx.state.nodes.find(n => n.id === ctx.topic?.node)
  const label = online ? (node?.name || tr('执行机器')) : tr('正在重连…')
  const btn = button(label, () => jump('machines'), Monitor, 'grow')
  btn.replaceChildren(icon(Monitor, 15), el('span', 'clip', label))
  btn.title = label
  btn.setAttribute('aria-label', label)
  get('connection').replaceChildren(
    btn,
    el('span', 'dot ' + (online && count ? 'up' : '')),
    el('small', 'muted tabular', count + tr(' 台在线')),
  )
}

function jump(tab: string) {
  const p = ctx.project
  const topicArg = p && tab === 'chat' && newChatProjects.has(p.id) ? 'new' : (ctx.topic?.id || 'new')
  navigate(p?.id || '', topicArg, tab)
}

function languageButton() {
  const b = button(language === 'en' ? 'EN' : '中', () => {
    setPref('language', language === 'en' ? 'zh-CN' : 'en')
    location.reload()
  })
  b.title = tr('切换到英文')
  b.setAttribute('aria-label', b.title)
  return b
}

function syncThemeColorMeta(mode: ThemeChoice) {
  const isDark = mode === 'dark' || (mode === 'auto' && darkMedia.matches)
  const hex = isDark ? '#11141b' : '#f5f7fa'
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.append(meta)
  }
  meta.content = hex
}

function theme(choice: string) {
  const mode: ThemeChoice = choice === 'light' || choice === 'dark' ? choice : 'auto'
  currentThemeChoice = mode
  setPref('theme', mode)
  document.documentElement.dataset.theme = mode
  syncThemeColorMeta(mode)
  desktopBridge.setTheme(mode)
  const prefs = get('prefs')
  prefs.replaceChildren(
    ...[tool(tr('跟随系统'), Monitor, () => theme('auto')), tool(tr('浅色'), Sun, () => theme('light')), tool(tr('深色'), Moon, () => theme('dark'))],
    el('span', 'grow'),
    desktopUi.install,
    desktopUi.shortcuts,
    languageButton(),
    tool(tr('退出登录'), LogOut, async () => {
      try {
        await api('/api/logout', {})
        for (const key of Object.keys(sessionStorage)) if (key.startsWith('tycho.')) sessionStorage.removeItem(key)
        disconnect()
      } catch (e) { notice(e) }
    }),
  )
  prefs.children[['auto', 'light', 'dark'].indexOf(mode)]?.setAttribute('aria-pressed', 'true')
}
darkMedia.addEventListener('change', () => {
  if (currentThemeChoice === 'auto') syncThemeColorMeta('auto')
})

function togglePin(p: Project) {
  const set = pinnedSet()
  const next = !isPinned(p)
  if (next) set.add(p.id); else set.delete(p.id)
  writeList('pinned', [...set])
  p.pinned = next
  sidebar(true)
  void api('/api/project', { id: p.id, pinned: next }).catch(notice)
}

function moveGroup(keys: string[], key: string, delta: number) {
  const i = keys.indexOf(key), j = i + delta
  if (i < 0 || j < 0 || j >= keys.length) return
  const next = [...keys]
  ;[next[i], next[j]] = [next[j], next[i]]
  writeList('group.order', next)
  sidebar(true)
}

function peerPartition(p: Project) {
  const pinned = isPinned(p)
  return visible().filter(x =>
    x.parent === p.parent &&
    isPinned(x) === pinned &&
    (pinned ? true : (x.group || '') === (p.group || '')),
  )
}

function sidebar(force = false) {
  connection(stream?.readyState === EventSource.OPEN)
  // F-08: Do not tear down sidebar while a sidebar-anchored popover is open
  const sidebarEl = get('sidebar')
  const openPop = document.querySelector<HTMLElement>('.popup:popover-open')
  if (!force && openPop && sidebarEl.querySelector('[aria-expanded="true"]')) {
    if (!sidebarDeferred) {
      sidebarDeferred = true
      const resume = () => {
        if (!sidebarDeferred) return
        sidebarDeferred = false
        sidebar(true)
      }
      openPop.addEventListener('tycho-popover-close', resume, { once: true })
      openPop.addEventListener('toggle', () => { if (!openPop.matches(':popover-open')) resume() }, { once: true })
    }
    return
  }

  const projects = visible()
  const archived = archivedProjects()
  const savedOrder = readList('group.order')
  const sig = JSON.stringify({
    section,
    pid: ctx.project?.id,
    parent: ctx.project?.parent,
    savedOrder,
    pinnedFold: getPref('group.fold.__pinned'),
    archivedFold: getPref('group.fold.__archived'),
    p: projects.map(p => [p.id, p.name, p.parent || '', p.order ?? 0, isPinned(p) ? 1 : 0, p.group || '', p.icon || '', getPref('fold.' + p.id) || '', getPref('group.fold.' + (p.group || '__default')) || '']),
    a: archived.map(p => [p.id, p.name, p.icon || '']),
  })
  if (!force && sig === lastSidebarSig) return
  lastSidebarSig = sig

  function entry(id: keyof typeof globalTabs, glyph: Parameters<typeof icon>[0]) {
    return button(globalTabs[id], () => jump(id), glyph, 'nav-item ' + (section === id ? 'chosen' : ''))
  }
  get('global').replaceChildren(entry('overview', Activity), entry('inbox', Inbox), entry('schedules', CalendarClock), entry('knowledge', BookOpen))
  get('tools').replaceChildren(entry('machines', Cpu), entry('connections', Plug), entry('system', Settings))
  const nav = get('projects')
  const roots = projects.filter(p => !p.parent || !projects.some(q => q.id === p.parent))
  const pinnedRoots = roots.filter(isPinned)
  const unpinnedRoots = roots.filter(p => !isPinned(p))
  const groups = new Map<string, Project[]>()
  for (const p of unpinnedRoots) { const k = p.group || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(p) }
  const groupKeys = [...groups.keys()].sort((a, b) => {
    const ia = savedOrder.indexOf(a), ib = savedOrder.indexOf(b)
    if (ia >= 0 && ib >= 0) return ia - ib
    if (ia >= 0) return -1
    if (ib >= 0) return 1
    return 0
  })
  const rows = document.createDocumentFragment()
  const appendTree = (list: Project[]) => {
    for (const p of list) {
      const children = projects.filter(x => x.parent === p.id)
      const fold = 'fold.' + p.id
      const open = getPref(fold) !== '1'
      const row = projectRow(p)
      if (children.length) {
        const toggle = tool(open ? tr('折叠子项目') : tr('展开子项目'), open ? ChevronDown : ChevronRight, () => { setPref(fold, open ? '1' : '0'); sidebar(true) }, 'fold-toggle')
        toggle.setAttribute('aria-expanded', String(open))
        row.prepend(toggle)
        row.classList.toggle('parent-active', ctx.project?.parent === p.id)
      }
      rows.append(row)
      if (children.length && open) rows.append(el('div', 'children', ...children.map(projectRow)))
    }
  }
  if (pinnedRoots.length) {
    const open = getPref('group.fold.__pinned') !== '1'
    const btn = button(tr('置顶'), () => { setPref('group.fold.__pinned', open ? '1' : '0'); sidebar(true) }, open ? ChevronDown : ChevronRight, 'group-toggle grow')
    btn.setAttribute('aria-expanded', String(open))
    btn.append(el('small', 'muted tabular', String(pinnedRoots.length)))
    rows.append(el('div', 'group-header row', btn))
    if (open) appendTree(pinnedRoots)
  }
  for (const [gi, group] of groupKeys.entries()) {
    const list = groups.get(group)!
    const showHeader = groupKeys.length > 1 || Boolean(group) || pinnedRoots.length > 0
    const foldKey = 'group.fold.' + (group || '__default')
    const open = !showHeader || getPref(foldKey) !== '1'
    if (showHeader) {
      const btn = button(group || tr('未分类'), () => { setPref(foldKey, open ? '1' : '0'); sidebar(true) }, open ? ChevronDown : ChevronRight, 'group-toggle grow')
      btn.setAttribute('aria-expanded', String(open))
      btn.append(el('small', 'muted tabular', String(list.length)))
      const move = groupKeys.length > 1
        ? tool(tr('分组上移'), Ellipsis, e => {
            const pop = popover(
              e.currentTarget as HTMLElement,
              group || tr('未分类'),
              gi > 0 && button(tr('分组上移'), () => { pop.hidePopover(); moveGroup(groupKeys, group, -1) }),
              gi + 1 < groupKeys.length && button(tr('分组下移'), () => { pop.hidePopover(); moveGroup(groupKeys, group, 1) }),
            )
          }, 'more')
        : null
      rows.append(el('div', 'group-header row', btn, move))
    }
    if (open) appendTree(list)
  }
  // F-02: Collapsible Archived Projects drawer for inspecting & restoring archived projects
  if (archived.length) {
    const open = getPref('group.fold.__archived') === '1'
    const btn = button(tr('已归档项目'), () => { setPref('group.fold.__archived', open ? '0' : '1'); sidebar(true) }, open ? ChevronDown : ChevronRight, 'group-toggle grow')
    btn.setAttribute('aria-expanded', String(open))
    btn.append(el('small', 'muted tabular', String(archived.length)))
    rows.append(el('div', 'group-header group-archived row', btn))
    if (open) {
      for (const ap of archived) {
        const restoreBtn = tool(tr('恢复项目'), ArchiveRestore, async () => {
          try {
            await api('/api/project', { id: ap.id, archived: false })
            notice(tr('已恢复项目「{0}」', ap.name))
            await refresh()
          } catch (e) { notice(e) }
        })
        const deleteBtn = tool(tr('永久删除项目'), Trash2, () => {
          void deleteProjectModal(ctx, ap)
        }, 'icon-danger')
        rows.append(el('div', 'project-row archived-row row', badge(ap), el('span', 'clip grow archived-name', ap.name), restoreBtn, deleteBtn))
      }
    }
  }
  nav.replaceChildren(rows)
}

function toneOf(id: string) {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return String(h % 6)
}

function badge(p: Project) {
  const raw = (p.icon || Array.from(p.name)[0]?.toUpperCase() || 'T').trim()
  const b = el('span', 'badge', raw)
  b.dataset.tone = toneOf(p.id)
  if (raw.length > 2) b.classList.add('badge-wide')
  return b
}

function flushOrderBatch() {
  clearTimeout(orderTimer)
  orderTimer = window.setTimeout(async () => {
    orderTimer = 0
    const items = [...pendingOrder.entries()]
    pendingOrder.clear()
    if (!items.length) return
    try {
      await Promise.all(items.map(([id, patch]) => api('/api/project', { id, ...patch })))
      await refresh()
    } catch (e) { notice(e); void refresh().catch(() => {}) }
  }, 80)
}

function arrange(p: Project, target: Project, below: boolean) {
  if (p.parent !== target.parent || target === p) return
  // F-11: Respect pinned vs unpinned partitions without accidentally overwriting group across pin boundaries
  const targetPinned = isPinned(target)
  const sourcePinned = isPinned(p)
  const nextGroup = targetPinned ? (p.group || '') : (target.group || '')
  if (targetPinned !== sourcePinned) {
    const set = pinnedSet()
    if (targetPinned) set.add(p.id); else set.delete(p.id)
    writeList('pinned', [...set])
    p.pinned = targetPinned
  }
  const peers = visible().filter(x =>
    x !== p &&
    x.parent === p.parent &&
    isPinned(x) === targetPinned &&
    (targetPinned ? true : (x.group || '') === nextGroup),
  )
  const index = peers.indexOf(target)
  if (index < 0) return
  peers.splice(index + Number(below), 0, p)
  for (const [i, v] of peers.entries()) {
    const changedPin = v === p && targetPinned !== sourcePinned
    const changedGroup = !targetPinned && (v.group || '') !== nextGroup
    if (v.order !== i || changedGroup || changedPin) {
      v.order = i
      if (!targetPinned) v.group = nextGroup
      pendingOrder.set(v.id, {
        order: i,
        group: v.group || '',
        ...(changedPin ? { pinned: targetPinned } : {}),
      })
    }
  }
  sidebar(true)
  flushOrderBatch()
}

function projectRow(p: Project) {
  const hit = button(p.name, () => navigate(p.id), undefined, 'project-hit grow')
  hit.replaceChildren(p.parent ? el('span', 'dot') : badge(p), el('span', 'clip', p.name), isPinned(p) ? icon(Pin, 12) : '')
  hit.title = p.name
  hit.setAttribute('aria-label', p.name)
  if (ctx.project?.id === p.id && Object.hasOwn(projectTabs, section)) hit.setAttribute('aria-current', 'page')
  const peers = peerPartition(p)
  const rank = peers.indexOf(p)
  const handle = tool(tr('拖动排序'), GripVertical, () => {}, 'drag-handle')
  handle.onkeydown = e => {
    if (e.key === 'ArrowUp' && rank > 0) { e.preventDefault(); arrange(p, peers[rank - 1], false) }
    else if (e.key === 'ArrowDown' && rank + 1 < peers.length) { e.preventDefault(); arrange(p, peers[rank + 1], true) }
  }
  const extra = tool(p.name + tr(' 的操作'), Ellipsis, e => {
    const pop = popover(
      e.currentTarget as HTMLElement,
      tr('项目操作'),
      !p.parent && button(isPinned(p) ? tr('取消置顶') : tr('置顶'), () => { pop.hidePopover(); togglePin(p) }, isPinned(p) ? PinOff : Pin),
      button(tr('编辑项目'), () => { pop.hidePopover(); editProject(p) }, SquarePen),
      rank > 0 && button(tr('上移'), () => { pop.hidePopover(); arrange(p, peers[rank - 1], false) }),
      rank + 1 < peers.length && button(tr('下移'), () => { pop.hidePopover(); arrange(p, peers[rank + 1], true) }),
      !p.parent && button(tr('新建子项目'), () => { pop.hidePopover(); editProject(undefined, p) }, Plus),
      button(tr('项目设置'), () => { pop.hidePopover(); navigate(p.id, undefined, 'settings') }, Settings),
      button(tr('归档项目'), () => {
        pop.hidePopover()
        confirmModal(
          tr('归档项目'),
          tr('确定归档「{0}」？子项目与定时规则将停止自动执行，可随时从已归档项目恢复。', p.name),
          tr('归档项目'),
          async () => {
            await api('/api/project', { id: p.id, archived: true })
            notice(tr('已归档项目「{0}」', p.name))
            await refresh()
          },
          { danger: true },
        )
      }, Archive, 'menu-danger'),
    )
  }, 'more')
  const row = el('div', 'project-row row', handle, hit, extra)
  row.dataset.projectId = p.id
  handle.onpointerdown = e => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    e.preventDefault()
    handle.setPointerCapture(e.pointerId)
    row.classList.add('dragging-row')
    let hoverRow: HTMLElement | null = null, dropBelow = false
    const clearHover = () => { hoverRow?.classList.remove('drag-over', 'drag-below'); hoverRow = null }
    const onMove = (ev: PointerEvent) => {
      const hitRow = document.elementsFromPoint(ev.clientX, ev.clientY).find(el => el instanceof HTMLElement && el.classList.contains('project-row') && !el.classList.contains('archived-row')) as HTMLElement | undefined
      if (!hitRow || hitRow === row) { clearHover(); return }
      const target = visible().find(v => v.id === hitRow.dataset.projectId)
      if (!target || target.parent !== p.parent) { clearHover(); return }
      const r = hitRow.getBoundingClientRect()
      dropBelow = ev.clientY > r.top + r.height / 2
      if (hoverRow && hoverRow !== hitRow) clearHover()
      hoverRow = hitRow
      hitRow.classList.toggle('drag-over', !dropBelow)
      hitRow.classList.toggle('drag-below', dropBelow)
    }
    const finish = (commit: boolean) => {
      row.classList.remove('dragging-row')
      const targetId = hoverRow?.dataset.projectId
      clearHover()
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      if (commit && targetId) {
        const target = visible().find(v => v.id === targetId)
        if (target) arrange(p, target, dropBelow)
      }
    }
    const onUp = () => finish(true)
    const onCancel = () => finish(false)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
  }
  hit.draggable = true
  hit.ondragstart = e => e.dataTransfer?.setData('application/x-tycho-project', p.id)
  row.ondragover = e => {
    if (!e.dataTransfer?.types.includes('application/x-tycho-project')) return
    e.preventDefault()
    const r = row.getBoundingClientRect()
    const below = e.clientY > r.top + r.height / 2
    row.classList.toggle('drag-over', !below)
    row.classList.toggle('drag-below', below)
  }
  row.ondragleave = () => row.classList.remove('drag-over', 'drag-below')
  row.ondrop = e => {
    e.preventDefault()
    row.classList.remove('drag-over', 'drag-below')
    const from = visible().find(v => v.id === e.dataTransfer?.getData('application/x-tycho-project'))
    if (from) arrange(from, p, e.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2)
  }
  return row
}

function toggleDesktopSidebar() {
  document.body.classList.toggle('hide-side')
  if (currentLabel) topbar(currentLabel, true)
}

function topbar(label: string, force = false) {
  const top = get('top')
  const p = ctx.project
  const hidden = document.body.classList.contains('hide-side')
  const isProjectView = Boolean(p && Object.hasOwn(projectTabs, section))
  const root = isProjectView && p ? (visible().find(x => x.id === p.parent) || p) : undefined
  const children = root ? visible().filter(x => x.parent === root.id) : []
  const sig = JSON.stringify({
    label, section, hidden, sseReconnecting, active,
    comp: companionOpen && wideMedia.matches,
    pid: isProjectView ? p?.id : '',
    pname: isProjectView ? p?.name : '',
    picon: isProjectView ? p?.icon : '',
    kids: children.map(c => [c.id, c.name]),
  })
  if (!force && sig === lastTopbarSig) return
  lastTopbarSig = sig

  const menu = tool(tr('打开导航'), Menu, () => { toggleSidebar(true); get('sidebar').querySelector('button')?.focus() }, 'mobile')
  const reopen = hidden ? tool(tr('展开侧栏'), PanelLeftOpen, toggleDesktopSidebar, 'desktop') : null
  const collapse = !hidden ? tool(tr('收起侧栏'), PanelLeftClose, toggleDesktopSidebar, 'desktop') : null
  const reconnecting = sseReconnecting && active ? el('span', 'reconnect-badge', el('span', 'dot'), tr('正在重连…')) : null
  if (!isProjectView || !p || !root) {
    top.replaceChildren(...[menu, reopen, el('b', 'page-title', label), el('span', 'grow'), reconnecting, collapse].filter((x): x is HTMLElement => Boolean(x)))
    return
  }
  const tabs = el('nav', 'tabs', ...Object.entries(projectTabs).map(([k, n]) => button(n, () => jump(k), undefined, k === section ? 'on' : '')))
  if (children.length) {
    tabs.append(
      el('span', 'divider'),
      ...[root, ...children].map(q => {
        const subLabel = q === root ? tr('主项目') : q.name
        const b = button(subLabel, () => navigate(q.id, undefined, section), undefined, 'subtab' + (q === p ? ' on' : ''))
        b.replaceChildren(el('span', 'clip', subLabel))
        b.title = subLabel
        b.setAttribute('aria-label', subLabel)
        return b
      }),
    )
  }
  const actions = el('div', 'row actions')
  if (reconnecting) actions.append(reconnecting)
  if (section === 'chat') {
    const compBtn = tool(tr('分屏侧栏'), companionOpen ? PanelRightClose : PanelRightOpen, toggleCompanion, 'desktop companion-toggle')
    compBtn.setAttribute('aria-pressed', String(companionOpen && wideMedia.matches))
    actions.append(button(tr('新建'), () => newChat(p), SquarePen, 'new-chat'), tool(tr('对话历史'), History, () => historyDialog(p)), compBtn)
  }
  if (collapse) actions.append(collapse)
  top.replaceChildren(...[menu, reopen, el('div', 'row page-title', badge(p), el('b', 'clip', p.name)), tabs, actions].filter((x): x is HTMLElement => Boolean(x)))
  tabs.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function historyDialog(p: Project) {
  const search = input('', tr('搜索对话'))
  search.classList.add('grow')
  search.setAttribute('aria-label', tr('筛选对话历史'))
  search.autofocus = true
  let showArchived = false
  const archivedToggle = toggleSwitch(tr('显示已归档'), false, checked => {
    showArchived = checked
    show()
  })
  const toolbar = el('div', 'row history-toolbar', search, archivedToggle)
  const list = el('div', 'stack history-list')
  const newBtn = button(tr('新建对话'), () => { win.close(); newChat(p) }, Plus, 'btn primary')
  const closeBtn = button(tr('取消'), () => win.close(), undefined, 'btn')
  const win = modal(tr('对话历史'), toolbar, list, modalActions(newBtn, closeBtn))
  const fmtUpdated = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' })
  const deleteTopic = (t: Topic) => {
    const finishDelete = async () => {
      notice(tr('已永久删除对话'))
      const wasCurrent = ctx.topic?.id === t.id
      await refresh()
      if (wasCurrent) navigate(p.id, 'new')
      if (win.open) show()
    }
    confirmModal(
      tr('确认永久删除对话'),
      tr('确定永久删除对话「{0}」？该对话的历史消息、回执与本地线程绑定将被永久移除，不会删除本地代码目录。', t.name),
      tr('永久删除对话'),
      async () => {
        try {
          await api('/api/topic/delete', { id: t.id })
        } catch (ex) {
          const err = ex as Error & { status?: number; code?: string }
          if (err.status === 409 && err.code === 'IM_BINDING_ACTIVE') {
            confirmModal(
              tr('确认永久删除对话'),
              tr('该对话仍关联外部聊天绑定或事件来源，确认一并解除并永久删除？'),
              tr('一并解除并永久删除'),
              async () => {
                await api('/api/topic/delete', { id: t.id, cascadeIm: true })
                await finishDelete()
              },
              { danger: true },
            )
            return
          }
          throw ex
        }
        await finishDelete()
      },
      { danger: true },
    )
  }
  const show = () => {
    const q = search.value.trim().toLowerCase()
    const pool = showArchived
      ? ctx.state.topics.filter(t => t.project === p.id).sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || b.updated - a.updated)
      : threads(p.id)
    const filtered = pool.filter(t => t.name.toLowerCase().includes(q))
    list.replaceChildren(...filtered.map(t => {
      const item = button(t.name, () => {
        if (t.archived) return
        win.close()
        navigate(p.id, t.id)
      }, undefined, 'history-row')
      const meta = el(
        'div',
        'row wrap',
        el('small', 'muted tabular', t.driver + ' · ' + fmtUpdated.format(t.updated)),
        t.archived ? lozenge(tr('已归档'), 'neutral') : null,
      )
      item.append(meta)
      const deleteBtn = tool(tr('永久删除对话'), Trash2, () => deleteTopic(t), 'icon-danger')
      if (t.archived) {
        const restoreBtn = tool(tr('恢复对话'), ArchiveRestore, async () => {
          try {
            await api('/api/topic', { id: t.id, archived: false })
            notice(tr('已恢复对话'))
            await refresh()
            if (win.open) show()
          } catch (ex) { notice(ex) }
        })
        return el('div', 'row history-item is-archived', item, restoreBtn, deleteBtn)
      }
      const renameBtn = tool(tr('重命名'), SquarePen, () => {
        const name = input(t.name, '', true)
        const err = el('p', 'error')
        const saveBtn = el('button', 'btn primary', tr('保存'))
        const cancelBtn = button(tr('取消'), () => d.close(), undefined, 'btn')
        const f = el('form', 'stack', field(tr('名称'), name), err, modalActions(saveBtn, cancelBtn))
        const d = modal(tr('重命名'), f)
        f.onsubmit = async e => {
          e.preventDefault()
          const trimmed = name.value.trim()
          if (!trimmed) { err.textContent = tr('名称不能为空'); name.focus(); return }
          saveBtn.disabled = true
          try {
            await api('/api/topic', { id: t.id, name: trimmed })
            await refresh()
            d.close()
            show()
          } catch (ex) { err.textContent = (ex as Error).message; saveBtn.disabled = false }
        }
      })
      const archiveBtn = tool(tr('归档对话'), Archive, () => {
        confirmModal(
          tr('确认归档对话'),
          tr('归档后将从活跃列表隐藏，可在对话历史中开启「显示已归档」随时恢复。'),
          tr('归档对话'),
          async () => {
            await api('/api/topic', { id: t.id, archived: true })
            notice(tr('已归档对话'))
            await refresh()
            show()
          },
          { danger: true },
        )
      })
      return el('div', 'row history-item', item, renameBtn, archiveBtn, deleteBtn)
    }))
    if (!filtered.length) list.append(el('p', 'muted', tr('暂无对话')))
  }
  search.oninput = show
  show()
}

function editProject(p?: Project, parent?: Project) {
  const name = input(p?.name, tr('项目名称'), true)
  name.autofocus = true
  const emoji = input(p?.icon, tr('可选'))
  const group = input(p?.group, tr('未分类'))
  const note = el('textarea')
  note.value = p?.note || ''
  const save = el('button', 'btn primary', p ? tr('保存') : tr('创建'))
  const cancel = button(tr('取消'), () => d.close(), undefined, 'btn')
  const error = el('div', 'error')
  const form = el(
    'form',
    'stack',
    field(tr('名称'), name),
    field(tr('图标'), emoji),
    !parent && !p?.parent && field(tr('分组'), group),
    field(tr('说明'), note),
    error,
    modalActions(save, cancel),
  )
  const d = modal(p ? tr('编辑项目') : parent ? tr('在「{0}」中新建子项目', parent.name) : tr('新建项目'), form)
  form.onsubmit = async e => {
    e.preventDefault()
    const trimmed = name.value.trim()
    if (!trimmed) { error.textContent = tr('名称不能为空'); name.focus(); return }
    save.disabled = true
    try {
      const saved = await api<Project>('/api/project', {
        id: p?.id, parent: parent?.id, name: trimmed, icon: emoji.value.trim(), group: group.value.trim(), note: note.value,
      })
      if (parent) setPref('fold.' + parent.id, '0')
      await refresh()
      d.close()
      if (!p) navigate(saved.id, 'new')
    } catch (e) { error.textContent = (e as Error).message }
    finally { save.disabled = false }
  }
}

function newChat(p: Project) {
  if (ctx.topic || !chat) navigate(p.id, 'new')
  else chat?.setup()
}

const search = button(tr('搜索'), () => jump('search'), Search, 'hotkey')
search.lastChild?.remove()
search.setAttribute('aria-label', tr('搜索'))
search.append(el('kbd', '', /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'))
get('mast').append(search, tool(tr('关闭导航'), X, () => toggleSidebar(false), 'mobile'))
get('project-title').append(tool(tr('新建项目'), Plus, () => editProject()))
window.addEventListener('hashchange', route)
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.body.classList.contains('nav-open')) toggleSidebar(false)
})

const desktopUi = desktop(() => active, {
  search: () => jump('search'),
  newChat: () => ctx.project && newChat(ctx.project),
  history: () => ctx.project && historyDialog(ctx.project),
  sidebar: () => media.matches ? toggleSidebar(!document.body.classList.contains('nav-open')) : toggleDesktopSidebar(),
  upload: () => {
    if (!chat && ctx.project) navigate(ctx.project.id, ctx.topic?.id || 'new', 'chat')
    chat?.attach.click()
  },
  focus: () => {
    if (!chat && ctx.project) navigate(ctx.project.id, ctx.topic?.id || 'new', 'chat')
    chat?.editor.focus()
  },
})

document.documentElement.lang = language
const skipLink = document.querySelector<HTMLElement>('.skip-link')
if (skipLink) skipLink.textContent = tr('跳到主内容')
get('login').querySelector('h1')!.textContent = tr('连接工作台')
get('login-key-label').textContent = tr('连接密钥')
get('login').querySelector<HTMLElement>('button.primary')!.textContent = tr('连接')
get('login').querySelector('.row')!.append(languageButton())
setupLogin()
get('boot-text').textContent = tr('正在连接…')
get('project-title').firstChild!.textContent = tr('项目')
get('projects').setAttribute('aria-label', tr('项目'))
get('global').setAttribute('aria-label', tr('工作台'))
get('sidebar').setAttribute('aria-label', tr('导航'))
get('tools').setAttribute('aria-label', tr('管理'))
theme(getPref('theme') || 'auto')
connect().catch(e => { if (!login.hidden) return; disconnect(e.message) })
