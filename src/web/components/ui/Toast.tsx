import { Toast as BaseToast } from '@base-ui/react'
import { AlertCircle, AlertTriangle, CheckCircle2, X } from 'lucide-react'
import { useEffect, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { cn } from './primitives.tsx'

export type ToastTone = 'neutral' | 'success' | 'warning' | 'danger'
const toastManager = BaseToast.createToastManager<{ tone?: ToastTone }>()

const TOAST_TIMEOUT_MS = 2800
const DANGER_TIMEOUT_MS = 5500
const MAX_TOASTS = 3
const SAFETY_GRACE_MS = 120

type SafetyEntry = {
  timer?: ReturnType<typeof setTimeout>
  remaining: number
  startedAt: number
}

const safetyTimers = new Map<string, SafetyEntry>()
let viewportHovered = false
let viewportFocused = false
const isViewportPaused = () => viewportHovered || viewportFocused

function clearSafetyTimer(id: string) {
  const entry = safetyTimers.get(id)
  if (entry) {
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    safetyTimers.delete(id)
  }
}

function armSafetyTimer(id: string, entry: SafetyEntry) {
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  entry.startedAt = Date.now()
  entry.timer = setTimeout(() => {
    if (isViewportPaused()) {
      entry.timer = undefined
      entry.remaining = Math.max(entry.remaining, SAFETY_GRACE_MS)
      return
    }
    safetyTimers.delete(id)
    toastManager.close(id)
  }, Math.max(0, entry.remaining))
}

function pauseSafetyTimers() {
  const now = Date.now()
  for (const entry of safetyTimers.values()) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
      entry.remaining = Math.max(SAFETY_GRACE_MS, entry.remaining - (now - entry.startedAt))
    }
  }
}

function resumeSafetyTimers() {
  if (isViewportPaused()) return
  for (const [id, entry] of safetyTimers) {
    if (entry.timer === undefined) armSafetyTimer(id, entry)
  }
}

export function toast(input: string | Error | { title: string; description?: string; tone?: ToastTone }): void {
  const tone: ToastTone = typeof input === 'string' ? 'neutral' : input instanceof Error ? 'danger' : (input.tone ?? 'neutral')
  const title = typeof input === 'string' ? input : input instanceof Error ? (input.message || String(input)) : input.title
  const description = typeof input === 'string' || input instanceof Error ? undefined : input.description
  const timeout = tone === 'danger' ? DANGER_TIMEOUT_MS : TOAST_TIMEOUT_MS

  let id = ''
  const clear = () => { if (id) clearSafetyTimer(id) }
  id = toastManager.add({
    title,
    description,
    timeout,
    data: { tone },
    onClose: clear,
    onRemove: clear,
  })
  clearSafetyTimer(id)
  const entry: SafetyEntry = { remaining: timeout + SAFETY_GRACE_MS, startedAt: Date.now() }
  safetyTimers.set(id, entry)
  if (!isViewportPaused()) armSafetyTimer(id, entry)
}

const BORDER: Record<ToastTone, string> = {
  neutral: 'border-border',
  success: 'border-status-success-stroke',
  warning: 'border-status-warning-stroke',
  danger: 'border-status-danger-stroke',
}

const TONE_ICON = {
  success: { Icon: CheckCircle2, cls: 'text-status-success-fg' },
  warning: { Icon: AlertTriangle, cls: 'text-status-warning-fg' },
  danger: { Icon: AlertCircle, cls: 'text-status-danger-fg' },
} as const

const TOAST_ROOT_CLS = [
  'pointer-events-auto toast flex w-auto max-w-[min(400px,calc(100vw-32px))] justify-between gap-2.5',
  'rounded-panel border bg-panel px-3 py-2 text-ui text-content shadow-popover select-none',
  'data-[limited]:hidden data-[swiping]:transition-none [transform:translateY(var(--toast-swipe-movement-y,0px))]',
  'transition-[opacity,scale,translate,transform] duration-[var(--duration-normal)] ease-enter',
  'data-[starting-style]:-translate-y-2 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0',
  'data-[ending-style]:-translate-y-2 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0',
  'data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit',
  'motion-reduce:data-[starting-style]:translate-y-0 motion-reduce:data-[starting-style]:scale-100',
  'motion-reduce:data-[ending-style]:translate-y-0 motion-reduce:data-[ending-style]:scale-100',
].join(' ')

function ToastList() {
  const { toasts } = BaseToast.useToastManager()
  const { tr } = useLocale()
  useEffect(() => {
    if (toasts.length === 0) {
      viewportHovered = false
      viewportFocused = false
    }
  }, [toasts.length])
  return (
    <BaseToast.Viewport
      id="notices"
      aria-live="polite"
      aria-label={tr('Tycho 通知')}
      onMouseEnter={() => {
        viewportHovered = true
        pauseSafetyTimers()
      }}
      onMouseLeave={() => {
        viewportHovered = false
        resumeSafetyTimers()
      }}
      onFocus={() => {
        viewportFocused = true
        pauseSafetyTimers()
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        viewportFocused = false
        resumeSafetyTimers()
      }}
      className="pointer-events-none fixed top-14 left-1/2 -translate-x-1/2 z-[var(--z-toast)] flex max-w-[calc(100vw-32px)] flex-col items-center gap-2 outline-none"
    >
      {toasts.map((item) => {
        const tone = ((item.data as { tone?: ToastTone } | undefined)?.tone) ?? 'neutral'
        const toneIcon = tone === 'neutral' ? null : TONE_ICON[tone]
        const hasDesc = Boolean(item.description)
        return (
          <BaseToast.Root
            key={item.id}
            toast={item}
            swipeDirection="up"
            className={cn(TOAST_ROOT_CLS, hasDesc ? 'items-start' : 'items-center', BORDER[tone])}
          >
            {toneIcon && (
              <toneIcon.Icon
                className={cn('h-4 w-4 shrink-0', hasDesc && 'mt-0.5', toneIcon.cls)}
                aria-hidden="true"
              />
            )}
            <BaseToast.Content className="min-w-0 flex-1">
              <BaseToast.Title className="m-0 font-medium text-content">{item.title}</BaseToast.Title>
              {item.description && (
                <BaseToast.Description className="m-0 mt-0.5 text-caption text-content-secondary">{item.description}</BaseToast.Description>
              )}
            </BaseToast.Content>
            <BaseToast.Close
              aria-label={tr('关闭')}
              className="inline-flex h-6 w-6 [@media(pointer:coarse)]:-mr-1.5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center rounded-control text-content-secondary hover:bg-hover hover:text-content transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </BaseToast.Close>
          </BaseToast.Root>
        )
      })}
    </BaseToast.Viewport>
  )
}

export const ToastProvider = ({ children }: { children: ReactNode }) => {
  useEffect(() => () => {
    for (const entry of safetyTimers.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
    }
    safetyTimers.clear()
    viewportHovered = false
    viewportFocused = false
  }, [])
  return (
    <BaseToast.Provider toastManager={toastManager} timeout={TOAST_TIMEOUT_MS} limit={MAX_TOASTS}>
      {children}
      <BaseToast.Portal><ToastList /></BaseToast.Portal>
    </BaseToast.Provider>
  )
}
