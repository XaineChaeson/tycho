import { desktopBridge } from '../desktop.ts'
import { trError, translator } from '../i18n.ts'
import { getLanguage } from './i18n-react.ts'

export type ApiError = Error & { status?: number; code?: string; detail?: unknown }

let sessionGen = 0
let onUnauthorized: ((reason: string) => void) | undefined
let lastCompositionEnd = 0
if (typeof window !== 'undefined') window.addEventListener('compositionend', () => { lastCompositionEnd = performance.now() }, true)

export const getSessionGen = () => sessionGen
export const bumpSessionGen = () => ++sessionGen
export const setAuthInvalidator = (fn: (reason: string) => void) => { onUnauthorized = fn }

/** Guard keyboard handlers against CJK IME composition commit Enter / Escape glitches. */
export function isImeEvent(e: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean {
  const ne = e.nativeEvent ?? e
  return Boolean(ne.isComposing || ne.keyCode === 229 || (lastCompositionEnd > 0 && performance.now() - lastCompositionEnd < 50))
}

/** RFC 4122 v4 UUID safe on non-secure HTTP LAN origins where `crypto.randomUUID()` is absent. */
export function randomId(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
    if (typeof crypto.getRandomValues === 'function') {
      const b = new Uint8Array(16)
      crypto.getRandomValues(b)
      b[6] = (b[6]! & 0x0f) | 0x40
      b[8] = (b[8]! & 0x3f) | 0x80
      const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
    }
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const PUBLIC_AUTH = new Set(['/api/login', '/api/admissions', '/api/admissions/claim'])

export async function api<T = unknown>(
  path: string,
  body?: unknown,
  opts?: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; signal?: AbortSignal },
): Promise<T> {
  const gen = sessionGen, t = translator(getLanguage())
  if (!path.startsWith('/api/')) throw new Error(t('无效的地址'))
  const data = body instanceof Blob ? body : body !== undefined ? JSON.stringify(body) : undefined
  const method = opts?.method ?? (data === undefined ? 'GET' : 'POST')
  const headers: Record<string, string> = method === 'GET' ? {} : {
    'X-Tycho': '1',
    ...(data !== undefined ? { 'Content-Type': body instanceof Blob ? body.type || 'application/octet-stream' : 'application/json' } : {}),
  }
  const pathname = path.split('?')[0]!
  if (desktopBridge.isDesktop()) Object.assign(headers, await desktopBridge.originHeaders(method, pathname))
  const res = await fetch(path, { method, body: data, cache: 'no-store', headers, signal: opts?.signal })
  if (sessionGen !== gen) throw new Error(t('连接已切换'))
  if (res.status === 401 && !PUBLIC_AUTH.has(pathname)) onUnauthorized?.(t('会话已失效，请重新连接。'))
  const reply = await res.json().catch(() => null)
  if (!res.ok) {
    const msg = trError(reply?.code, reply?.error || t('请求未完成（{0}）', res.status), getLanguage())
    throw Object.assign(new Error(msg), { status: res.status, code: reply?.code, detail: reply?.detail }) as ApiError
  }
  return reply as T
}
