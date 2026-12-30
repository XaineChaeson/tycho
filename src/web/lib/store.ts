import { useSyncExternalStore } from 'react'
import type { Entry, Project, State, Topic } from '../../contracts/api.ts'
import { desktopBridge } from '../desktop.ts'
import { translator } from '../i18n.ts'
import { api, bumpSessionGen, getSessionGen, setAuthInvalidator } from './api.ts'
import { getLanguage } from './i18n-react.ts'
import { clearQueryCache, invalidateLiveQueries } from './query.ts'

export type SessionStatus = 'booting' | 'login' | 'ready'
export type SessionSnapshot = {
  status: SessionStatus
  loginError: string
  state: State
  streamOnline: boolean
  reconnecting: boolean
  desktopRevoked: boolean
  webUpdateAvailable: boolean
  hostWebBuildId: string
  webUpdateDismissed: boolean
}
const EMPTY_STATE: State = { projects: [], nodes: [], topics: [], seq: 0, activity: { inflightTopicIds: [], pendingNativeRequests: [] } }
const INITIAL_WEB_BUILD =
  typeof document !== 'undefined'
    ? (document.querySelector('meta[name="tycho-build"]')?.getAttribute('content')?.trim() ?? '')
    : ''
type EntryListener = (entry: Entry) => void

export class SessionStore {
  private snap: SessionSnapshot = {
    status: 'booting',
    loginError: '',
    state: EMPTY_STATE,
    streamOnline: false,
    reconnecting: false,
    desktopRevoked: desktopBridge.isRevoked(),
    webUpdateAvailable: false,
    hostWebBuildId: INITIAL_WEB_BUILD,
    webUpdateDismissed: false,
  }
  private listeners = new Set<() => void>()
  private entryListeners = new Map<string, Set<EntryListener>>()
  private reconnectListeners = new Set<() => void>()
  private disconnectListeners = new Set<() => void>()
  private stream?: EventSource
  private streamCursor = 0
  private refreshInFlight?: Promise<void>
  private refreshQueued = false
  private reloadTimer = 0
  private reconnectTimer = 0
  private watchdogTimer = 0
  private connectingSince = 0
  private hiddenSince = 0
  private backoff = 1000
  private unread = 0
  private bound = false

  constructor() { setAuthInvalidator((reason) => this.disconnect(this.snap.status === 'ready' ? reason : '')) }
  private patch(p: Partial<SessionSnapshot>) { this.snap = { ...this.snap, ...p }; for (const fn of this.listeners) fn() }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  getSnapshot = (): SessionSnapshot => this.snap
  subscribeEntries(topicId: string, fn: EntryListener): () => void {
    const set = this.entryListeners.get(topicId) ?? new Set<EntryListener>()
    this.entryListeners.set(topicId, set); set.add(fn)
    return () => { set.delete(fn); if (!set.size) this.entryListeners.delete(topicId) }
  }
  subscribeReconnect(fn: () => void): () => void { this.reconnectListeners.add(fn); return () => this.reconnectListeners.delete(fn) }
  onDisconnect(fn: () => void): () => void { this.disconnectListeners.add(fn); return () => this.disconnectListeners.delete(fn) }

  private bindWindow() {
    if (this.bound || typeof window === 'undefined') return
    this.bound = true
    window.addEventListener('online', () => {
      if (this.snap.status !== 'ready') return
      if (this.stream?.readyState !== EventSource.OPEN) { this.backoff = 1000; this.forceReconnect(getSessionGen()) }
      else void this.refresh().catch(() => {})
    })
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { this.hiddenSince = Date.now(); return }
      if (this.unread) { this.unread = 0; desktopBridge.setBadge(0) }
      const awayMs = this.hiddenSince ? Date.now() - this.hiddenSince : 0
      this.hiddenSince = 0
      if (this.snap.status === 'ready' && awayMs >= 10_000 && navigator.onLine !== false) {
        if (this.stream?.readyState !== EventSource.OPEN) { this.backoff = 1000; this.forceReconnect(getSessionGen()) }
        else this.refresh().catch(() => this.forceReconnect(getSessionGen()))
      }
    })
    window.addEventListener('tycho-desktop-revoked', () => this.patch({ desktopRevoked: desktopBridge.isRevoked() }))
  }

  async connect(): Promise<void> {
    this.bindWindow(); const gen = getSessionGen()
    try {
      await this.refresh()
      if (getSessionGen() !== gen) return
      this.patch({ status: 'ready', loginError: '', desktopRevoked: desktopBridge.isRevoked() })
      this.openStream(false)
    } catch (err) { if (getSessionGen() === gen && this.snap.status !== 'login') this.disconnect((err as Error).message || '') }
  }

  disconnect(reason = ''): void {
    bumpSessionGen(); clearQueryCache()
    for (const fn of this.disconnectListeners) fn()
    this.refreshInFlight = undefined; this.refreshQueued = false; this.unread = 0; this.backoff = 1000; this.streamCursor = 0; this.connectingSince = 0
    desktopBridge.setBadge(0)
    clearTimeout(this.reloadTimer); clearTimeout(this.reconnectTimer); clearInterval(this.watchdogTimer)
    this.reloadTimer = this.reconnectTimer = this.watchdogTimer = 0
    this.stream?.close(); this.stream = undefined
    this.patch({
      status: 'login',
      loginError: reason,
      state: EMPTY_STATE,
      streamOnline: false,
      reconnecting: false,
      desktopRevoked: desktopBridge.isRevoked(),
      webUpdateAvailable: false,
      hostWebBuildId: INITIAL_WEB_BUILD,
      webUpdateDismissed: false,
    })
  }

  async logout(): Promise<void> {
    await api('/api/logout', {})
    if (typeof sessionStorage !== 'undefined') for (const k of Object.keys(sessionStorage)) if (k.startsWith('tycho.')) sessionStorage.removeItem(k)
    this.disconnect('')
  }

  async refresh(): Promise<void> {
    this.refreshQueued = true
    if (this.refreshInFlight) return this.refreshInFlight
    const gen = getSessionGen()
    let run!: Promise<void>
    run = (async () => {
      try {
        while (this.refreshQueued && getSessionGen() === gen) {
          this.refreshQueued = false
          const next = await api<State>('/api/state')
          if (getSessionGen() !== gen) return
          if (next.seq > this.streamCursor) this.streamCursor = next.seq
          const nextWebBuild = next.hostBuild?.webBuildId?.trim() ?? ''
          const buildPatch: Partial<SessionSnapshot> = {}
          if (INITIAL_WEB_BUILD && nextWebBuild) {
            if (nextWebBuild !== INITIAL_WEB_BUILD) {
              buildPatch.webUpdateAvailable = true
              buildPatch.hostWebBuildId = nextWebBuild
              if (this.snap.hostWebBuildId !== nextWebBuild) buildPatch.webUpdateDismissed = false
            } else if (this.snap.webUpdateAvailable || this.snap.hostWebBuildId !== nextWebBuild) {
              buildPatch.webUpdateAvailable = false
              buildPatch.hostWebBuildId = nextWebBuild
              buildPatch.webUpdateDismissed = false
            }
          }
          this.patch({ state: next, desktopRevoked: desktopBridge.isRevoked(), ...buildPatch })
        }
      } finally { if (this.refreshInFlight === run) { this.refreshInFlight = undefined; this.refreshQueued = false } }
    })()
    return (this.refreshInFlight = run)
  }

  upsertTopic(topic: Topic): void {
    const prev = this.snap.state.topics, idx = prev.findIndex((t) => t.id === topic.id)
    this.patch({ state: { ...this.snap.state, topics: idx >= 0 ? prev.map((t, i) => (i === idx ? topic : t)) : [topic, ...prev] } })
  }
  updateProjectsLocal(updater: (projects: Project[]) => Project[]): void { this.patch({ state: { ...this.snap.state, projects: updater(this.snap.state.projects) } }) }
  clearRevokedBanner(): void { this.patch({ desktopRevoked: false }) }
  dismissWebUpdate(): void { this.patch({ webUpdateDismissed: true }) }

  private scheduleReload(source: EventSource) {
    if (!this.reloadTimer) this.reloadTimer = window.setTimeout(() => { this.reloadTimer = 0; if (source === this.stream && this.snap.status === 'ready') void this.refresh().then(invalidateLiveQueries).catch(() => {}) }, 120)
  }
  private scheduleReconnect(gen: number) {
    if (this.reconnectTimer || this.snap.status !== 'ready' || getSessionGen() !== gen) return
    const wait = this.backoff; this.backoff = Math.min(15_000, this.backoff * 2)
    this.reconnectTimer = window.setTimeout(async () => {
      this.reconnectTimer = 0
      if (this.snap.status !== 'ready' || getSessionGen() !== gen) return
      try {
        await this.refresh()
        if (this.snap.status !== 'ready' || getSessionGen() !== gen) return
        this.backoff = 1000; this.openStream(true)
        for (const fn of this.reconnectListeners) fn()
      } catch { if (this.snap.status === 'ready' && getSessionGen() === gen) { this.patch({ streamOnline: false, reconnecting: true }); this.scheduleReconnect(gen) } }
    }, wait)
  }
  private forceReconnect(gen: number) {
    if (this.snap.status !== 'ready' || getSessionGen() !== gen) return
    this.stream?.close(); this.stream = undefined; this.connectingSince = 0
    this.patch({ streamOnline: false, reconnecting: true }); this.scheduleReconnect(gen)
  }
  private openStream(recovered: boolean) {
    const gen = getSessionGen()
    this.stream?.close(); clearTimeout(this.reconnectTimer); clearInterval(this.watchdogTimer); this.reconnectTimer = this.watchdogTimer = 0
    const source = (this.stream = new EventSource(`/api/stream?after=${Math.max(this.streamCursor, this.snap.state.seq)}`))
    this.connectingSince = Date.now()
    let wasReconnecting = recovered
    source.onopen = () => {
      if (this.stream !== source || this.snap.status !== 'ready') return
      this.connectingSince = 0; this.backoff = 1000; this.patch({ streamOnline: true, reconnecting: false })
      if (wasReconnecting) { this.scheduleReload(source); for (const fn of this.reconnectListeners) fn() }
      wasReconnecting = false
    }
    source.onerror = () => {
      if (this.stream !== source || this.snap.status !== 'ready') return
      if (!this.connectingSince) this.connectingSince = Date.now()
      this.patch({ streamOnline: false, reconnecting: true }); wasReconnecting = true
      if (source.readyState === EventSource.CLOSED) { source.close(); if (this.stream === source) this.stream = undefined; this.connectingSince = 0; this.scheduleReconnect(gen) }
    }
    source.onmessage = (ev) => {
      if (this.stream !== source || this.snap.status !== 'ready') return
      this.connectingSince = 0
      const msg = JSON.parse(ev.data) as { type: 'entry'; entry: Entry } | { type: 'state'; seq: number }
      if (msg.type === 'state') { if (msg.seq > this.streamCursor) this.streamCursor = msg.seq; this.scheduleReload(source); return }
      const { entry } = msg
      if (entry.seq > this.streamCursor) this.streamCursor = entry.seq
      for (const fn of this.entryListeners.get(entry.topic) ?? []) fn(entry)
      const topics = this.snap.state.topics, idx = topics.findIndex((t) => t.id === entry.topic)
      if (idx >= 0) { const cur = topics[idx]!; this.patch({ state: { ...this.snap.state, topics: topics.map((t, i) => (i === idx ? { ...cur, updated: entry.time, ...(entry.thread ? { thread: entry.thread } : {}) } : t)) } }) }
      if (document.hidden && (entry.type === 'request' || entry.type === 'end')) {
        this.unread++; desktopBridge.setBadge(this.unread)
        const t = translator(getLanguage()); desktopBridge.notify(t('Tycho 通知'), entry.type === 'request' ? t('有新的原生审批请求') : t('对话回合已完成'))
      }
      if (idx < 0 || ['thread', 'start', 'end', 'request', 'resolved'].includes(entry.type)) this.scheduleReload(source)
    }
    this.watchdogTimer = window.setInterval(() => {
      if (this.stream === source && this.snap.status === 'ready' && getSessionGen() === gen && source.readyState === EventSource.CONNECTING && this.connectingSince && Date.now() - this.connectingSince > 10_000) this.forceReconnect(gen)
    }, 4000)
  }
}

export const sessionStore = new SessionStore()
export const useSession = () => useSyncExternalStore(sessionStore.subscribe, sessionStore.getSnapshot, sessionStore.getSnapshot)
export const useStateSnapshot = (): State => useSession().state
