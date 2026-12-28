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

const ALLOWED_HEADERS = new Set(['x-tycho-desktop-id', 'x-tycho-desktop-ts', 'x-tycho-desktop-sig'])
const getShell = (): TychoDesktopGlobal | undefined =>
  typeof window !== 'undefined' ? (window as Window & { __TYCHO_DESKTOP__?: TychoDesktopGlobal }).__TYCHO_DESKTOP__ : undefined

function pickHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v && ALLOWED_HEADERS.has(k.toLowerCase())) out[k] = v
  return out
}

export const desktopBridge = {
  isDesktop: () => Boolean(getShell()),
  info: () => { const s = getShell(); return s ? { installId: s.installId, platform: s.platform, version: s.version } : null },
  isRevoked: () => { try { return Boolean(getShell()?.isRevoked?.()) } catch { return false } },
  async resetIdentity(): Promise<boolean> { const s = getShell(); if (!s?.resetIdentity) return false; await Promise.resolve(s.resetIdentity()); return true },
  setTheme(mode: ThemeChoice) { const s = getShell(); if (s?.setTheme) void Promise.resolve(s.setTheme(mode)).catch(() => {}) },
  async originHeaders(method: string, path: string): Promise<Record<string, string>> {
    const s = getShell()
    if (!s) return {}
    try {
      if (typeof s.originHeaders === 'function') return pickHeaders(await s.originHeaders(method, path))
      if (typeof s.signOrigin === 'function') {
        const ts = Date.now(), signed = await s.signOrigin({ method, path, ts })
        if (typeof signed === 'string' && signed && s.installId) return { 'X-Tycho-Desktop-Id': s.installId, 'X-Tycho-Desktop-Ts': String(ts), 'X-Tycho-Desktop-Sig': signed }
        if (signed && typeof signed === 'object') return pickHeaders(signed)
      }
    } catch { /* Never block API requests if desktop bridge signing fails */ }
    return {}
  },
  notify(title: string, body = '') {
    const s = getShell()
    if (s?.notify) { void Promise.resolve(s.notify(title, body)).catch(() => {}); return }
    if (typeof Notification !== 'undefined' && document.hidden && Notification.permission === 'granted') { try { new Notification(title, { body }) } catch {} }
  },
  setBadge(count: number) {
    const n = Math.max(0, Math.floor(count)), s = getShell()
    if (s?.setBadge) { void Promise.resolve(s.setBadge(n)).catch(() => {}); return }
    const nav = navigator as Navigator & { setAppBadge?: (c?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
    try { if (n > 0) void nav.setAppBadge?.(n).catch(() => {}); else void nav.clearAppBadge?.().catch(() => {}) } catch {}
  },
  async nodeStatus(): Promise<DesktopNodeStatus | null> {
    const s = getShell(); if (!s?.nodeStatus) return null
    try { return (await s.nodeStatus()) ?? null } catch { return null }
  },
  async openExternal(url: string): Promise<boolean> {
    const s = getShell(); if (!s?.openExternal) return false
    try { await Promise.resolve(s.openExternal(url)); return true } catch { return false }
  },
}
