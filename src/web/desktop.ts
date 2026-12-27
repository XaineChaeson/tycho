import { Keyboard, MonitorDown } from 'lucide'
import { tr } from './i18n.ts'
import { button, el, isImeEvent, modal, notice, tool } from './ui.ts'

interface Install extends Event { prompt(): Promise<unknown> }
type Actions = {
  search(): void
  newChat(): void
  history(): void
  sidebar(): void
  upload(): void
  focus(): void
}

export type DesktopNodeStatus = {
  running: boolean
  nodeId?: string
  machineUid?: string
  version?: string
  executionOptIn?: boolean
}

export type ThemeChoice = 'auto' | 'light' | 'dark'

export type TychoDesktopGlobal = {
  installId?: string
  platform?: string
  version?: string
  originHeaders?: (method: string, path: string) => Promise<Record<string, string>> | Record<string, string>
  signOrigin?: (input: { method: string; path: string; ts: number }) => Promise<Record<string, string> | string> | Record<string, string> | string
  notify?: (title: string, body?: string) => Promise<void> | void
  setBadge?: (count: number) => Promise<void> | void
  setTheme?: (mode: ThemeChoice) => Promise<void> | void
  isRevoked?: () => boolean
  resetIdentity?: () => Promise<void> | void
  nodeStatus?: () => Promise<DesktopNodeStatus | null> | DesktopNodeStatus | null
  openExternal?: (url: string) => Promise<void> | void
}

const ALLOWED_DESKTOP_HEADERS = new Set(['x-tycho-desktop-id', 'x-tycho-desktop-ts', 'x-tycho-desktop-sig'])
const getShell = (): TychoDesktopGlobal | undefined =>
  typeof window !== 'undefined' ? (window as Window & { __TYCHO_DESKTOP__?: TychoDesktopGlobal }).__TYCHO_DESKTOP__ : undefined

function pickDesktopHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v && ALLOWED_DESKTOP_HEADERS.has(k.toLowerCase())) out[k] = v
  }
  return out
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'TEXTAREA' || (tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes((target as HTMLInputElement).type))
}

export const desktopBridge = {
  isDesktop: () => Boolean(getShell()),
  info: () => {
    const s = getShell()
    return s ? { installId: s.installId, platform: s.platform, version: s.version } : null
  },
  isRevoked: () => {
    try { return Boolean(getShell()?.isRevoked?.()) } catch { return false }
  },
  async resetIdentity(): Promise<boolean> {
    const s = getShell()
    if (!s?.resetIdentity) return false
    await Promise.resolve(s.resetIdentity())
    return true
  },
  setTheme(mode: ThemeChoice) {
    const s = getShell()
    if (s?.setTheme) void Promise.resolve(s.setTheme(mode)).catch(() => {})
  },
  async originHeaders(method: string, path: string): Promise<Record<string, string>> {
    const s = getShell()
    if (!s) return {}
    try {
      if (typeof s.originHeaders === 'function') return pickDesktopHeaders(await s.originHeaders(method, path))
      if (typeof s.signOrigin === 'function') {
        const ts = Date.now()
        const signed = await s.signOrigin({ method, path, ts })
        if (typeof signed === 'string' && signed && s.installId) {
          return { 'X-Tycho-Desktop-Id': s.installId, 'X-Tycho-Desktop-Ts': String(ts), 'X-Tycho-Desktop-Sig': signed }
        }
        if (signed && typeof signed === 'object') return pickDesktopHeaders(signed)
      }
    } catch { /* Never block API requests if desktop bridge signing fails */ }
    return {}
  },
  notify(title: string, body = '') {
    const s = getShell()
    if (s?.notify) { void Promise.resolve(s.notify(title, body)).catch(() => {}); return }
    if (typeof Notification !== 'undefined' && document.hidden && Notification.permission === 'granted') {
      try { new Notification(title, { body }) } catch {}
    }
  },
  setBadge(count: number) {
    const n = Math.max(0, Math.floor(count))
    const s = getShell()
    if (s?.setBadge) { void Promise.resolve(s.setBadge(n)).catch(() => {}); return }
    const nav = navigator as Navigator & { setAppBadge?: (c?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
    try {
      if (n > 0) void nav.setAppBadge?.(n).catch(() => {})
      else void nav.clearAppBadge?.().catch(() => {})
    } catch {}
  },
  async nodeStatus(): Promise<DesktopNodeStatus | null> {
    const s = getShell()
    if (!s?.nodeStatus) return null
    try { return (await s.nodeStatus()) ?? null } catch { return null }
  },
}

export function desktop(active: () => boolean, actions: Actions) {
  const keys = [
    ['k', tr('搜索'), actions.search],
    ['o', tr('新建对话'), actions.newChat],
    ['b', tr('收起侧栏'), actions.sidebar],
    ['shift+h', tr('对话历史'), actions.history],
    ['shift+u', tr('添加附件'), actions.upload],
    ['shift+f', tr('聚焦输入框'), actions.focus],
    ['/', tr('键盘快捷键'), show],
  ] as const
  let prompt: Install | undefined
  const triggerInstall = async () => {
    if (!prompt) return
    const pending = prompt
    prompt = undefined
    install.hidden = true
    installChip.hidden = true
    await pending.prompt().catch(notice)
  }
  const install = button(tr('安装 Tycho'), triggerInstall, MonitorDown, 'btn')
  const installChip = tool(tr('安装 Tycho'), MonitorDown, triggerInstall)
  install.hidden = true
  installChip.hidden = true
  function show() {
    const mod = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl + '
    const sendKey = matchMedia('(pointer:coarse)').matches ? mod + 'Enter' : 'Enter'
    const row = (label: string, key: string) => el('div', 'row shortcut-row', el('span', 'grow', label), el('kbd', '', key))
    const panel = modal(
      tr('键盘快捷键'),
      ...keys.map(([key, label]) => row(label, mod + key.toUpperCase().replace('SHIFT+', 'Shift + '))),
      row(tr('发送消息'), sendKey),
      row(tr('换行'), 'Shift + Enter'),
      el('small', 'muted', tr('将文件拖到对话，或直接粘贴到输入框。')),
      install,
    )
    panel.addEventListener('close', () => install.remove(), { once: true })
  }
  window.addEventListener('keydown', e => {
    if (!active() || isImeEvent(e) || e.repeat || e.altKey || e.defaultPrevented || !(e.ctrlKey || e.metaKey)) return
    if (document.querySelector('dialog[open],.popup:popover-open')) return
    const chord = (e.shiftKey ? 'shift+' : '') + e.key.toLowerCase()
    if (chord === 'b' && isEditableTarget(e.target)) return
    const binding = keys.find(([key]) => key === chord)
    if (binding) {
      e.preventDefault()
      binding[2]()
    }
  })
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault()
    prompt = e as Install
    install.hidden = false
    installChip.hidden = false
  })
  window.addEventListener('appinstalled', () => { prompt = undefined; install.hidden = true; installChip.hidden = true })
  for (const type of ['dragover', 'drop'] as const) {
    window.addEventListener(type, e => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    })
  }
  if (window.isSecureContext && 'serviceWorker' in navigator && !desktopBridge.isDesktop()) {
    navigator.serviceWorker.register('/sw.js', { type: 'module', updateViaCache: 'none' }).catch(() => {})
  }
  return { shortcuts: tool(tr('键盘快捷键'), Keyboard, show), install: installChip }
}

export function attachFiles(
  root: HTMLElement,
  editor: HTMLTextAreaElement,
  composer: HTMLElement,
  upload: (files: File[]) => void,
) {
  editor.onpaste = e => {
    if (editor.readOnly || !e.clipboardData) return
    const { files, items } = e.clipboardData
    const batch = files.length ? [...files] : [...items].flatMap(item => item.getAsFile() ?? [])
    if (batch.length) {
      e.preventDefault()
      upload(batch)
    }
  }
  root.ondragover = e => {
    if (!editor.readOnly && e.dataTransfer?.types.includes('Files')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      composer.classList.add('dragging')
    }
  }
  root.ondragleave = e => {
    if (!root.contains(e.relatedTarget as Node | null)) composer.classList.remove('dragging')
  }
  root.ondrop = e => {
    composer.classList.remove('dragging')
    if (!editor.readOnly && e.dataTransfer?.files.length) {
      e.preventDefault()
      upload([...e.dataTransfer.files])
      editor.focus()
    }
  }
  return () => { root.ondrop = root.ondragover = root.ondragleave = null }
}
