import { AlertDialog as BaseAlertDialog, Dialog as BaseDialog, Popover as BasePopover } from '@base-ui/react'
import { X } from 'lucide-react'
import type { ReactElement, ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, cn } from './primitives.tsx'

const DIALOG_W = { sm: 'max-w-[400px]', md: 'max-w-[480px]', lg: 'max-w-[640px]', xl: 'max-w-[860px]' } as const
const ERR_CLS = 'mt-3 mb-0 rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg'
const BACKDROP_CLS = [
  'fixed inset-0 z-[var(--z-modal)] bg-backdrop transition-opacity duration-[var(--duration-normal)] ease-enter',
  'data-[starting-style]:opacity-0 data-[ending-style]:opacity-0',
  'data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit',
].join(' ')
const DIALOG_POPUP_CLS = [
  'fixed left-1/2 top-1/2 z-[var(--z-modal)] -translate-x-1/2 -translate-y-1/2 rounded-panel border border-border',
  'bg-panel text-content shadow-modal outline-none overscroll-contain data-[nested-dialog-open]:pointer-events-none',
  'transition-[opacity,scale] duration-[var(--duration-normal)] ease-enter',
  'data-[starting-style]:scale-95 data-[starting-style]:opacity-0',
  'data-[ending-style]:scale-95 data-[ending-style]:opacity-0',
  'data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit',
  'motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100',
].join(' ')
const SHEET_POPUP_CLS = [
  'fixed z-[var(--z-modal)] flex flex-col overflow-hidden border-border bg-panel text-content shadow-modal outline-none overscroll-contain data-[nested-dialog-open]:pointer-events-none',
  'inset-x-0 bottom-0 max-h-[88dvh] rounded-t-panel border-t',
  'sm:inset-y-0 sm:left-auto sm:right-0 sm:max-h-none sm:rounded-none sm:border-t-0 sm:border-l',
  'transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter',
  'data-[starting-style]:translate-y-full data-[starting-style]:opacity-0',
  'sm:data-[starting-style]:translate-y-0 sm:data-[starting-style]:translate-x-full',
  'data-[ending-style]:translate-y-full data-[ending-style]:opacity-0',
  'sm:data-[ending-style]:translate-y-0 sm:data-[ending-style]:translate-x-full',
  'data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit',
  'motion-reduce:data-[starting-style]:translate-y-0 motion-reduce:data-[starting-style]:translate-x-0',
  'motion-reduce:sm:data-[starting-style]:translate-x-0',
  'motion-reduce:data-[ending-style]:translate-y-0 motion-reduce:data-[ending-style]:translate-x-0',
  'motion-reduce:sm:data-[ending-style]:translate-x-0',
].join(' ')
const POPOVER_POPUP_CLS = [
  'rounded-panel border border-border bg-panel p-2 text-content shadow-popover outline-none',
  'max-h-[min(76dvh,560px)] max-w-[min(94vw,420px)] overflow-y-auto origin-[var(--transform-origin)]',
  'transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter',
  'data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0',
  'data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:ease-exit',
  'motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100',
].join(' ')

function OverlayShell({ open, onOpenChange, title, description, footer, error, popupClass, children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description?: ReactNode
  footer?: ReactNode; error?: string | null; popupClass: string; children: ReactNode
}) {
  const { tr } = useLocale()
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop forceRender className={BACKDROP_CLS} />
        <BaseDialog.Popup aria-modal="true" className={popupClass}>
          <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-5 py-4">
            <div className="min-w-0">
              <BaseDialog.Title className="m-0 text-dialog font-semibold tracking-[var(--tracking-tight)] text-content">{title}</BaseDialog.Title>
              {description && <BaseDialog.Description className="mt-1 mb-0 text-caption text-content-secondary">{description}</BaseDialog.Description>}
            </div>
            <BaseDialog.Close render={<Button variant="ghost" size="icon" aria-label={tr('关闭')}><X className="h-4 w-4" aria-hidden="true" /></Button>} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4">{children}{error && <p role="alert" className={ERR_CLS}>{error}</p>}</div>
          {footer && <div className="relative z-10 flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border-subtle bg-panel px-5 py-3">{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}

export function Dialog({ open, onOpenChange, title, description, footer, error, size = 'md', className, children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description?: ReactNode
  footer?: ReactNode; error?: string | null; size?: keyof typeof DIALOG_W; className?: string; children: ReactNode
}) {
  return (
    <OverlayShell
      open={open} onOpenChange={onOpenChange} title={title} description={description} footer={footer} error={error}
      popupClass={cn(DIALOG_POPUP_CLS, 'flex max-h-[88dvh] w-[min(94vw,100%)] flex-col overflow-hidden', DIALOG_W[size], className)}
    >
      {children}
    </OverlayShell>
  )
}

export function Sheet({ open, onOpenChange, title, description, footer, error, widthClass = 'sm:w-[min(520px,92vw)]', children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description?: ReactNode
  footer?: ReactNode; error?: string | null; widthClass?: string; children: ReactNode
}) {
  return (
    <OverlayShell
      open={open} onOpenChange={onOpenChange} title={title} description={description} footer={footer} error={error}
      popupClass={cn(SHEET_POPUP_CLS, widthClass)}
    >
      {children}
    </OverlayShell>
  )
}

export function AlertDialog({ open, onOpenChange, title, description, confirmLabel, cancelLabel, danger, busy, error, onConfirm }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description: ReactNode
  confirmLabel: string; cancelLabel?: string; danger?: boolean; busy?: boolean; error?: string | null; onConfirm: () => void | Promise<void>
}) {
  const { tr } = useLocale()
  return (
    <BaseAlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseAlertDialog.Portal>
        <BaseAlertDialog.Backdrop forceRender className={BACKDROP_CLS} />
        <BaseAlertDialog.Popup aria-modal="true" className={cn(DIALOG_POPUP_CLS, 'w-[min(92vw,440px)] p-5')}>
          <BaseAlertDialog.Title className="m-0 text-dialog font-semibold text-content">{title}</BaseAlertDialog.Title>
          <BaseAlertDialog.Description className="mt-2 mb-0 text-ui text-content-secondary">{description}</BaseAlertDialog.Description>
          {error && <p role="alert" className={ERR_CLS}>{error}</p>}
          <div className="mt-5 flex items-center justify-end gap-2">
            <BaseAlertDialog.Close render={<Button disabled={busy}>{cancelLabel || tr('取消')}</Button>} />
            <Button variant={danger ? 'danger' : 'primary'} disabled={busy} onClick={() => void onConfirm()}>{confirmLabel}</Button>
          </div>
        </BaseAlertDialog.Popup>
      </BaseAlertDialog.Portal>
    </BaseAlertDialog.Root>
  )
}

export function Popover({ open, onOpenChange, trigger, align = 'start', side = 'bottom', sideOffset = 6, className, children }: {
  open?: boolean; onOpenChange?: (open: boolean) => void; trigger: ReactElement
  align?: 'start' | 'center' | 'end'; side?: 'top' | 'bottom' | 'left' | 'right'; sideOffset?: number; className?: string; children: ReactNode
}) {
  return (
    <BasePopover.Root open={open} onOpenChange={onOpenChange}>
      <BasePopover.Trigger render={trigger} />
      <BasePopover.Portal>
        <BasePopover.Positioner align={align} side={side} sideOffset={sideOffset} className="z-[var(--z-popover)]">
          <BasePopover.Popup className={cn(POPOVER_POPUP_CLS, className)}>
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
