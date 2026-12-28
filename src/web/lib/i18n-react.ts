import { useSyncExternalStore } from 'react'
import { desktopBridge, type ThemeChoice } from '../desktop.ts'
import { fmtDate, trError, trLabel, translator, type Language, type english } from '../i18n.ts'

export type I18nKey = keyof typeof english

const langSubs = new Set<() => void>()
let currentLang: Language = typeof localStorage !== 'undefined' && localStorage.getItem('tycho.language') === 'en' ? 'en' : 'zh-CN'
export const getLanguage = (): Language => currentLang
export function setLanguage(next: Language): void {
  if (currentLang === next) return
  currentLang = next
  try { localStorage.setItem('tycho.language', next) } catch {}
  if (typeof document !== 'undefined') document.documentElement.lang = next
  for (const fn of langSubs) fn()
}

export function useLocale() {
  const lang = useSyncExternalStore((cb) => { langSubs.add(cb); return () => langSubs.delete(cb) }, () => currentLang, () => 'zh-CN' as Language)
  return {
    lang,
    setLanguage,
    tr: translator(lang),
    trLabel: (key: string | undefined, fallback: string) => trLabel(key, fallback, lang),
    trError: (code: string | undefined, fallback: string) => trError(code, fallback, lang),
    fmtDate: (value: number | string) => fmtDate(value, lang),
  }
}

const themeSubs = new Set<() => void>()
const darkMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
const readTheme = (): ThemeChoice => {
  const v = typeof localStorage !== 'undefined' ? localStorage.getItem('tycho.theme') : null
  return v === 'light' || v === 'dark' ? v : 'auto'
}
let currentTheme: ThemeChoice = readTheme()

function syncThemeDom(mode: ThemeChoice): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = mode
  const isDark = mode === 'dark' || (mode === 'auto' && Boolean(darkMedia?.matches))
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])')
  if (!meta) { meta = document.createElement('meta'); meta.name = 'theme-color'; document.head.append(meta) }
  meta.content = isDark ? '#11141b' : '#f5f7fa'
  desktopBridge.setTheme(mode)
}

if (typeof document !== 'undefined') {
  document.documentElement.lang = currentLang
  syncThemeDom(currentTheme)
  darkMedia?.addEventListener('change', () => { if (currentTheme === 'auto') { syncThemeDom('auto'); for (const fn of themeSubs) fn() } })
}

export const getTheme = (): ThemeChoice => currentTheme
export function setTheme(mode: ThemeChoice): void {
  currentTheme = mode
  try { localStorage.setItem('tycho.theme', mode) } catch {}
  syncThemeDom(mode)
  for (const fn of themeSubs) fn()
}
export function useTheme() {
  const theme = useSyncExternalStore((cb) => { themeSubs.add(cb); return () => themeSubs.delete(cb) }, () => currentTheme, () => 'auto' as ThemeChoice)
  const resolved: 'light' | 'dark' = theme === 'dark' || (theme === 'auto' && Boolean(darkMedia?.matches)) ? 'dark' : 'light'
  return { theme, resolved, setTheme }
}
