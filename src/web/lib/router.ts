import { useSyncExternalStore } from 'react'

export type SettingsSection =
  | 'general' | 'accounts' | 'usage'
  | 'nodes' | 'nodes/updates'
  | 'channels' | 'channels/notifications' | 'webhooks'
  | 'skills' | 'wiki'
  | 'security' | 'maintenance' | 'maintenance/receipts'
export type ProjectTab = 'chat' | 'work' | 'files' | 'wiki' | 'settings'
export type ProjectSettingsSection = 'general' | 'execution' | 'collaboration' | 'danger'
export type GlobalTab = 'overview' | 'inbox' | 'schedules' | 'wiki' | 'skills'
export type Route =
  | { kind: 'global'; tab: GlobalTab; projectFilter?: string }
  | { kind: 'project'; projectId: string; tab: ProjectTab; topicId?: string; settingsSection?: ProjectSettingsSection }
  | { kind: 'settings'; section: SettingsSection }

export const SETTINGS_SECTIONS = new Set<SettingsSection>([
  'general', 'accounts', 'usage', 'nodes', 'nodes/updates', 'channels', 'channels/notifications',
  'webhooks', 'skills', 'wiki', 'security', 'maintenance', 'maintenance/receipts',
])
const LEGACY_REDIRECT: Record<string, SettingsSection> = { machines: 'nodes', connections: 'channels', system: 'maintenance', knowledge: 'skills' }
const PROJECT_TABS = new Set<ProjectTab>(['chat', 'work', 'files', 'wiki', 'settings'])
const PROJECT_SECTIONS = new Set<ProjectSettingsSection>(['general', 'execution', 'collaboration', 'danger'])

export function parseHash(rawHash: string): Route {
  const hash = rawHash.replace(/^#/, '').trim()
  if (!hash) return { kind: 'project', projectId: '', tab: 'chat' }
  if (hash === 'settings' || hash.startsWith('settings/')) {
    const sec = (hash.slice('settings/'.length) || 'general') as SettingsSection
    return { kind: 'settings', section: SETTINGS_SECTIONS.has(sec) ? sec : 'general' }
  }
  if (Object.hasOwn(LEGACY_REDIRECT, hash)) return { kind: 'settings', section: LEGACY_REDIRECT[hash]! }
  if (hash === 'overview' || hash === 'inbox' || hash === 'wiki' || hash === 'skills') return { kind: 'global', tab: hash }
  if (hash.startsWith('wiki?')) return { kind: 'global', tab: 'wiki' }
  if (hash === 'schedules' || hash.startsWith('schedules?')) {
    const q = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '')
    return { kind: 'global', tab: 'schedules', projectFilter: q.get('p') || undefined }
  }
  const params = new URLSearchParams(hash)
  const v = params.get('v') || ''
  if (Object.hasOwn(LEGACY_REDIRECT, v)) return { kind: 'settings', section: LEGACY_REDIRECT[v]! }
  if (v === 'overview' || v === 'inbox' || v === 'skills') return { kind: 'global', tab: v }
  if (v === 'wiki' && !params.get('p')) return { kind: 'global', tab: 'wiki' }
  if (v === 'schedules' || v === 'schedule') return { kind: 'global', tab: 'schedules', projectFilter: params.get('p') || undefined }
  const tab: ProjectTab = PROJECT_TABS.has(v as ProjectTab) ? (v as ProjectTab) : 'chat'
  const s = params.get('s') as ProjectSettingsSection | null
  return {
    kind: 'project',
    projectId: params.get('p') || '',
    tab,
    topicId: params.get('t') || undefined,
    settingsSection: s && PROJECT_SECTIONS.has(s) ? s : undefined,
  }
}

export function formatRoute(route: Route): string {
  if (route.kind === 'settings') return `#settings/${route.section}`
  if (route.kind === 'global') return route.tab === 'schedules' && route.projectFilter ? `#schedules?p=${encodeURIComponent(route.projectFilter)}` : `#${route.tab}`
  const q = new URLSearchParams()
  if (route.projectId) q.set('p', route.projectId)
  q.set('v', route.tab)
  if (route.tab === 'chat' && route.topicId) q.set('t', route.topicId)
  if (route.tab === 'settings' && route.settingsSection) q.set('s', route.settingsSection)
  return `#${q.toString()}`
}

const subs = new Set<() => void>()
let current: Route = typeof location !== 'undefined' ? parseHash(location.hash) : { kind: 'global', tab: 'overview' }
let lastWorkspace: Route = current.kind === 'settings' ? { kind: 'global', tab: 'overview' } : current

function syncHash() {
  const next = parseHash(location.hash)
  const canon = formatRoute(next)
  if (location.hash && location.hash !== canon && next.kind === 'settings') history.replaceState(null, '', canon)
  current = next
  if (next.kind !== 'settings') { lastWorkspace = next; try { localStorage.setItem('tycho.route', canon) } catch {} }
  for (const fn of subs) fn()
}
if (typeof window !== 'undefined') window.addEventListener('hashchange', syncHash)

export function navigate(route: Route, replace = false): void {
  const hash = formatRoute(route)
  current = route
  if (route.kind !== 'settings') {
    lastWorkspace = route
    try {
      localStorage.setItem('tycho.route', hash)
      if (route.kind === 'project' && route.projectId) {
        localStorage.setItem('tycho.project', route.projectId)
        if (route.topicId && route.topicId !== 'new') localStorage.setItem(`tycho.topic.${route.projectId}`, route.topicId)
      }
    } catch {}
  }
  if (typeof location !== 'undefined') {
    if (replace) history.replaceState(null, '', hash)
    else if (location.hash !== hash) location.hash = hash
  }
  for (const fn of subs) fn()
}

export const navigateProject = (projectId: string, topicId?: string, tab: ProjectTab = 'chat', settingsSection?: ProjectSettingsSection) =>
  navigate({ kind: 'project', projectId, tab, topicId, settingsSection })
export const navigateSettings = (section: SettingsSection = 'general') => navigate({ kind: 'settings', section })
export const navigateGlobal = (tab: GlobalTab, projectFilter?: string) => navigate({ kind: 'global', tab, projectFilter })
export const getReturnRoute = (): Route => (lastWorkspace.kind === 'settings' ? { kind: 'global', tab: 'overview' } : lastWorkspace)
export const useRoute = (): Route => useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb) }, () => current, () => ({ kind: 'global', tab: 'overview' } as Route))
