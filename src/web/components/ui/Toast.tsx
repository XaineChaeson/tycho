import { Toast as BaseToast } from '@base-ui/react'
import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'

export type ToastTone = 'neutral' | 'success' | 'warning' | 'danger'
export const toastManager = BaseToast.createToastManager<{ tone?: ToastTone }>()

export function toast(input: string | Error | { title: string; description?: string; tone?: ToastTone }): void {
  if (typeof input === 'string') { toastManager.add({ title: input, data: { tone: 'neutral' } }); return }
  if (input instanceof Error) { toastManager.add({ title: input.message || String(input), data: { tone: 'danger' } }); return }
  toastManager.add({ title: input.title, description: input.description, data: { tone: input.tone ?? 'neutral' } })
}
export const useToast = () => ({ toast, manager: BaseToast.useToastManager() })

const BORDER: Record<ToastTone, string> = { neutral: 'border-border', success: 'border-status-success-stroke', warning: 'border-status-warning-stroke', danger: 'border-status-danger-stroke' }

function ToastList() {
  const { toasts } = BaseToast.useToastManager(), { tr } = useLocale()
  return (
    <BaseToast.Viewport id="notices" aria-live="polite" className="fixed top-14 left-1/2 -translate-x-1/2 z-[var(--z-toast)] flex w-[min(360px,calc(100vw-32px))] flex-col gap-2 outline-none">
      {toasts.map((item) => {
        const tone = ((item.data as { tone?: ToastTone } | undefined)?.tone) ?? 'neutral'
        return (
          <BaseToast.Root key={item.id} toast={item} className={`toast flex items-start justify-between gap-2 rounded-panel border bg-panel px-3.5 py-2.5 text-ui text-content shadow-popover ${BORDER[tone]}`}>
            <BaseToast.Content className="min-w-0 flex-1">
              <BaseToast.Title className="font-medium text-content">{item.title}</BaseToast.Title>
              {item.description && <BaseToast.Description className="mt-0.5 text-caption text-content-secondary">{item.description}</BaseToast.Description>}
            </BaseToast.Content>
            <BaseToast.Close aria-label={tr('关闭')} className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-content-secondary hover:bg-hover hover:text-content cursor-pointer"><X className="h-3.5 w-3.5" aria-hidden="true" /></BaseToast.Close>
          </BaseToast.Root>
        )
      })}
    </BaseToast.Viewport>
  )
}

export const ToastProvider = ({ children }: { children: ReactNode }) => (
  <BaseToast.Provider toastManager={toastManager} timeout={4500} limit={4}>{children}<BaseToast.Portal><ToastList /></BaseToast.Portal></BaseToast.Provider>
)
