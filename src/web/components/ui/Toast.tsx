import { Toast as BaseToast } from '@base-ui/react'
import { X } from 'lucide-react'
import { useEffect, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'

export type ToastTone = 'neutral' | 'success' | 'warning' | 'danger'
export const toastManager = BaseToast.createToastManager<{ tone?: ToastTone }>()

const TOAST_TIMEOUT_MS = 2800
const DANGER_TIMEOUT_MS = 5500
const MAX_TOASTS = 3
const SAFETY_GRACE_MS = 120
const safetyTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearSafetyTimer(id: string) {
  const timer = safetyTimers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    safetyTimers.delete(id)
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
  safetyTimers.set(
    id,
    setTimeout(() => {
      safetyTimers.delete(id)
      toastManager.close(id)
    }, timeout + SAFETY_GRACE_MS),
  )
}
export const useToast = () => ({ toast, manager: BaseToast.useToastManager() })

const BORDER: Record<ToastTone, string> = {
  neutral: 'border-border',
  success: 'border-status-success-stroke',
  warning: 'border-status-warning-stroke',
  danger: 'border-status-danger-stroke',
}

function ToastList() {
  const { toasts } = BaseToast.useToastManager()
  const { tr } = useLocale()
  return (
    <BaseToast.Viewport
      id="notices"
      aria-live="polite"
      aria-label={tr('Tycho 通知')}
      className="fixed top-14 left-1/2 -translate-x-1/2 z-[var(--z-toast)] flex w-[min(360px,calc(100vw-32px))] flex-col gap-2 outline-none"
    >
      {toasts.map((item) => {
        const tone = ((item.data as { tone?: ToastTone } | undefined)?.tone) ?? 'neutral'
        return (
          <BaseToast.Root
            key={item.id}
            toast={item}
            className={`toast flex items-start justify-between gap-2 rounded-panel border bg-panel px-3.5 py-2.5 text-ui text-content shadow-popover data-[limited]:hidden data-[ending-style]:hidden ${BORDER[tone]}`}
          >
            <BaseToast.Content className="min-w-0 flex-1">
              <BaseToast.Title className="font-medium text-content">{item.title}</BaseToast.Title>
              {item.description && (
                <BaseToast.Description className="mt-0.5 text-caption text-content-secondary">{item.description}</BaseToast.Description>
              )}
            </BaseToast.Content>
            <BaseToast.Close
              aria-label={tr('关闭')}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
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
    for (const timer of safetyTimers.values()) clearTimeout(timer)
    safetyTimers.clear()
  }, [])
  return (
    <BaseToast.Provider toastManager={toastManager} timeout={TOAST_TIMEOUT_MS} limit={MAX_TOASTS}>
      {children}
      <BaseToast.Portal><ToastList /></BaseToast.Portal>
    </BaseToast.Provider>
  )
}
