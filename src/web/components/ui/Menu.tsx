import { Menu as BaseMenu } from '@base-ui/react'
import { ChevronRight } from 'lucide-react'
import type { ReactElement, ReactNode } from 'react'
import { cn } from './primitives.tsx'

const POPUP_CLS = [
  'min-w-[172px] max-h-[min(76dvh,420px)] max-w-[min(94vw,280px)] overflow-y-auto',
  'rounded-panel border border-border bg-panel p-1 text-ui text-content shadow-popover outline-none',
  'origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter',
  'data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0',
  'data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:ease-exit',
  'motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100',
].join(' ')

const ITEM_BASE_CLS = [
  'flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full select-none',
  'items-center gap-2 rounded-control px-2 py-1 text-left text-ui outline-none cursor-pointer',
  'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
  'data-[disabled]:cursor-not-allowed data-[disabled]:text-content-disabled data-[disabled]:opacity-55',
].join(' ')

export type MenuProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  modal?: boolean
  trigger: ReactElement
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'bottom' | 'left' | 'right'
  sideOffset?: number
  className?: string
  children: ReactNode
}

export function Menu({
  open,
  onOpenChange,
  modal = false,
  trigger,
  align = 'end',
  side = 'bottom',
  sideOffset = 6,
  className,
  children,
}: MenuProps) {
  return (
    <BaseMenu.Root open={open} onOpenChange={onOpenChange} modal={modal}>
      <BaseMenu.Trigger render={trigger} />
      <BaseMenu.Portal>
        <BaseMenu.Positioner align={align} side={side} sideOffset={sideOffset} className="z-[var(--z-popover)]">
          <BaseMenu.Popup className={cn(POPUP_CLS, className)}>{children}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  )
}

export type MenuItemProps = {
  icon?: ReactNode
  trailing?: ReactNode
  danger?: boolean
  disabled?: boolean
  closeOnClick?: boolean
  onSelect?: () => void
  className?: string
  children: ReactNode
  'data-testid'?: string
}

export function MenuItem({
  icon,
  trailing,
  danger,
  disabled,
  closeOnClick = true,
  onSelect,
  className,
  children,
  'data-testid': testId,
}: MenuItemProps) {
  return (
    <BaseMenu.Item
      disabled={disabled}
      closeOnClick={closeOnClick}
      data-testid={testId}
      onClick={() => {
        if (!disabled) onSelect?.()
      }}
      className={cn(
        ITEM_BASE_CLS,
        danger
          ? 'text-status-danger-fg data-[highlighted]:bg-status-danger-bg'
          : 'text-content data-[highlighted]:bg-hover',
        className,
      )}
    >
      {icon !== undefined && (
        <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing !== undefined && (
        <span className="ml-auto inline-flex shrink-0 items-center text-caption text-content-secondary">
          {trailing}
        </span>
      )}
    </BaseMenu.Item>
  )
}

export function MenuSeparator({ className }: { className?: string }) {
  return <BaseMenu.Separator className={cn('my-1 h-px bg-border-subtle', className)} />
}

export type MenuSubmenuProps = {
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
  className?: string
  children: ReactNode
  'data-testid'?: string
}

export function MenuSubmenu({
  label,
  icon,
  disabled,
  className,
  children,
  'data-testid': testId,
}: MenuSubmenuProps) {
  return (
    <BaseMenu.SubmenuRoot>
      <BaseMenu.SubmenuTrigger
        disabled={disabled}
        data-testid={testId}
        className={cn(
          ITEM_BASE_CLS,
          'text-content data-[highlighted]:bg-hover data-[popup-open]:bg-hover',
        )}
      >
        {icon !== undefined && (
          <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
            {icon}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
      </BaseMenu.SubmenuTrigger>
      <BaseMenu.Portal>
        <BaseMenu.Positioner alignOffset={-4} sideOffset={4} className="z-[var(--z-popover)]">
          <BaseMenu.Popup className={cn(POPUP_CLS, className)}>{children}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.SubmenuRoot>
  )
}
