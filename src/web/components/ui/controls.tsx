import {
  Checkbox as BaseCheckbox,
  Collapsible as BaseCollapsible,
  Meter as BaseMeter,
  Radio as BaseRadio,
  RadioGroup as BaseRadioGroup,
  ScrollArea as BaseScrollArea,
  Separator as BaseSeparator,
  Toggle as BaseToggle,
  ToggleGroup as BaseToggleGroup,
} from '@base-ui/react'
import { Check, ChevronRight, Minus } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from './primitives.tsx'

export type StatusDotTone = 'ok' | 'warn' | 'danger' | 'info' | 'muted' | 'online' | 'offline' | 'warning'

const DOT_CLS: Record<StatusDotTone, string> = {
  ok: 'bg-dot-ok',
  online: 'bg-dot-ok',
  warn: 'bg-dot-warn',
  warning: 'bg-dot-warn',
  danger: 'bg-dot-danger',
  info: 'bg-dot-info',
  muted: 'bg-dot-muted',
  offline: 'bg-dot-muted',
}

export const statusDotColorClass = (tone: StatusDotTone = 'muted') => DOT_CLS[tone]

/** Semantic status dot always paired with an explicit visible label (WCAG 1.4.1 compliant). */
export function StatusDot({ tone = 'muted', label, className }: { tone?: StatusDotTone; label: ReactNode; className?: string }) {
  return (
    <span data-dot={tone} className={cn('inline-flex items-center gap-1.5 text-caption text-content-secondary whitespace-nowrap', className)}>
      <span
        aria-hidden="true"
        className={cn(
          'inline-block h-2 w-2 shrink-0 rounded-pill border border-transparent forced-colors:border-[CanvasText]',
          DOT_CLS[tone],
        )}
      />
      <span>{label}</span>
    </span>
  )
}

export type SegmentedOption<T extends string = string> = {
  value: T
  label: ReactNode
  icon?: ReactNode
  badge?: ReactNode
  disabled?: boolean
}

export type SegmentedControlProps<T extends string = string> = {
  value: T
  onValueChange: (value: T) => void
  options: ReadonlyArray<SegmentedOption<T>>
  size?: 'sm' | 'md'
  fullWidth?: boolean
  ariaLabel?: string
  disabled?: boolean
  className?: string
}

export function SegmentedControl<T extends string = string>({
  value, onValueChange, options, size = 'md', fullWidth, ariaLabel, disabled, className,
}: SegmentedControlProps<T>) {
  return (
    <BaseToggleGroup<T>
      multiple={false}
      disabled={disabled}
      aria-label={ariaLabel}
      value={[value]}
      onValueChange={(next) => { if (next[0] !== undefined) onValueChange(next[0]) }}
      className={cn(
        'inline-flex max-w-full items-center gap-0.5 rounded-control border border-border-subtle bg-subtle p-0.5',
        fullWidth && 'w-full',
        className,
      )}
    >
      {options.map((opt) => (
        <BaseToggle
          key={opt.value}
          value={opt.value}
          disabled={opt.disabled}
          className={cn(
            'inline-flex items-center justify-center gap-1.5 rounded-lozenge border border-transparent font-medium text-content-secondary whitespace-nowrap cursor-pointer transition-[background-color,color,border-color,box-shadow] duration-[var(--duration-fast)] ease-ui hover:text-content disabled:cursor-not-allowed disabled:opacity-45',
            'data-[pressed]:border-accent-stroke data-[pressed]:bg-accent-soft data-[pressed]:text-accent data-[pressed]:font-semibold data-[pressed]:shadow-control',
            size === 'sm' ? 'min-h-[26px] px-2 text-caption' : 'min-h-[28px] px-2.5 text-caption',
            '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)]',
            fullWidth && 'flex-1',
          )}
        >
          {opt.icon && <span aria-hidden="true" className="shrink-0">{opt.icon}</span>}
          <span>{opt.label}</span>
          {opt.badge}
        </BaseToggle>
      ))}
    </BaseToggleGroup>
  )
}

export type RadioCardOption<T extends string = string> = {
  value: T
  label: ReactNode
  description?: ReactNode
  icon?: ReactNode
  badge?: ReactNode
  preview?: ReactNode
  disabled?: boolean
}

export type RadioCardGroupProps<T extends string = string> = {
  value: T
  onValueChange: (value: T) => void
  options: ReadonlyArray<RadioCardOption<T>>
  columns?: 1 | 2 | 3
  ariaLabel?: string
  disabled?: boolean
  className?: string
}

const RADIO_COLS = {
  1: 'grid-cols-1',
  2: 'grid-cols-1 sm:grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-3',
} as const

export function RadioCardGroup<T extends string = string>({
  value, onValueChange, options, columns = 2, ariaLabel, disabled, className,
}: RadioCardGroupProps<T>) {
  return (
    <BaseRadioGroup<T>
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      onValueChange={(next) => onValueChange(next as T)}
      className={cn('grid gap-2.5', RADIO_COLS[columns], className)}
    >
      {options.map((opt) => {
        const selected = value === opt.value
        const isDisabled = disabled || opt.disabled
        return (
          <label
            key={opt.value}
            className={cn(
              'group flex flex-col gap-2.5 rounded-card border p-3 transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui select-none',
              isDisabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
              selected
                ? 'border-accent bg-selected/45'
                : 'border-border bg-card hover:border-border-strong hover:bg-hover/50',
            )}
          >
            {opt.preview && <div className="w-full">{opt.preview}</div>}
            <div className="flex items-start justify-between gap-2.5">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                {opt.icon && (
                  <span aria-hidden="true" className={cn('mt-0.5 shrink-0', selected ? 'text-accent' : 'text-content-secondary')}>
                    {opt.icon}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-ui font-medium text-content">
                    <span>{opt.label}</span>
                    {opt.badge}
                  </div>
                  {opt.description && <div className="mt-0.5 text-caption text-content-secondary">{opt.description}</div>}
                </div>
              </div>
              <BaseRadio.Root
                value={opt.value}
                disabled={opt.disabled}
                className="group/radio mt-0.5 inline-flex shrink-0 items-center justify-center rounded-pill [@media(pointer:coarse)]:-m-3 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] cursor-pointer"
              >
                <span
                  className={cn(
                    'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-pill border transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui',
                    'border-border-strong bg-input group-data-[checked]/radio:border-accent group-data-[checked]/radio:bg-accent',
                  )}
                >
                  <BaseRadio.Indicator className="h-1.5 w-1.5 rounded-pill bg-on-accent" />
                </span>
              </BaseRadio.Root>
            </div>
          </label>
        )
      })}
    </BaseRadioGroup>
  )
}

export type CheckboxProps = {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  label?: ReactNode
  description?: ReactNode
  ariaLabel?: string
  indeterminate?: boolean
  disabled?: boolean
  className?: string
}

export function Checkbox({
  checked, onCheckedChange, label, description, ariaLabel, indeterminate, disabled, className,
}: CheckboxProps) {
  return (
    <label
      className={cn(
        'inline-flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start gap-2 text-ui select-none',
        disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
        className,
      )}
    >
      <BaseCheckbox.Root
        checked={checked}
        indeterminate={indeterminate}
        disabled={disabled}
        aria-label={ariaLabel}
        onCheckedChange={onCheckedChange}
        className="group/chk mt-0.5 inline-flex shrink-0 items-center justify-center rounded-lozenge [@media(pointer:coarse)]:-m-2.5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] cursor-pointer"
      >
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-lozenge border border-border-strong bg-input transition-[background-color,border-color] duration-[var(--duration-fast)] ease-ui group-data-[checked]/chk:border-accent group-data-[checked]/chk:bg-accent group-data-[checked]/chk:text-on-accent group-data-[indeterminate]/chk:border-accent group-data-[indeterminate]/chk:bg-accent group-data-[indeterminate]/chk:text-on-accent">
          <BaseCheckbox.Indicator className="flex items-center justify-center">
            {indeterminate
              ? <Minus className="h-3 w-3 stroke-[2.5]" aria-hidden="true" />
              : <Check className="h-3 w-3 stroke-[2.5]" aria-hidden="true" />}
          </BaseCheckbox.Indicator>
        </span>
      </BaseCheckbox.Root>
      {(label || description) && (
        <span className="flex min-w-0 flex-col text-left">
          {label && <span className="text-ui text-content">{label}</span>}
          {description && <span className="text-caption text-content-secondary">{description}</span>}
        </span>
      )}
    </label>
  )
}

export type CollapsibleProps = {
  title: ReactNode
  description?: ReactNode
  badge?: ReactNode
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  variant?: 'card' | 'inline'
  className?: string
  children: ReactNode
}

export function Collapsible({
  title, description, badge, open, defaultOpen, onOpenChange, variant = 'card', className, children,
}: CollapsibleProps) {
  const isCard = variant === 'card'
  return (
    <BaseCollapsible.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      className={cn(isCard && 'overflow-hidden rounded-card border border-border bg-card', className)}
    >
      <BaseCollapsible.Trigger
        className={cn(
          'group flex w-full min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 text-left cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
          isCard
            ? 'px-4 py-3 hover:bg-hover/60'
            : 'rounded-control px-2 py-1.5 text-caption font-medium text-content-secondary hover:bg-hover hover:text-content',
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <ChevronRight
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-content-secondary transition-transform duration-[var(--duration-normal)] ease-ui group-data-[panel-open]:rotate-90"
          />
          <span className="min-w-0 flex-1">
            <span className={cn('block', isCard ? 'text-ui font-medium text-content' : 'text-caption font-medium')}>
              {title}
            </span>
            {description && <span className="mt-0.5 block text-caption text-content-secondary">{description}</span>}
          </span>
        </span>
        {badge && <span className="shrink-0">{badge}</span>}
      </BaseCollapsible.Trigger>
      {/* Per Modern Web Guidance: keep border/padding on nested inner wrapper so hidden="until-found" leaves zero visual artifact */}
      <BaseCollapsible.Panel
        hiddenUntilFound
        className="overflow-hidden transition-[height,opacity] duration-[var(--duration-normal)] ease-ui h-[var(--collapsible-panel-height)] data-[starting-style]:h-0 data-[starting-style]:opacity-0 data-[ending-style]:h-0 data-[ending-style]:opacity-0"
      >
        <div className={cn(isCard ? 'border-t border-border-subtle px-4 py-3.5' : 'pt-2 pl-6')}>
          {children}
        </div>
      </BaseCollapsible.Panel>
    </BaseCollapsible.Root>
  )
}

export type MeterBarTone = 'accent' | 'success' | 'warning' | 'danger' | 'auto'

export type MeterBarProps = {
  value: number
  min?: number
  max?: number
  label?: ReactNode
  caption?: ReactNode
  tone?: MeterBarTone
  ariaLabel?: string
  className?: string
}

const METER_FILL: Record<Exclude<MeterBarTone, 'auto'>, string> = {
  accent: 'bg-accent',
  success: 'bg-status-success-fg',
  warning: 'bg-status-warning-fg',
  danger: 'bg-status-danger-fg',
}

export function MeterBar({
  value, min = 0, max = 100, label, caption, tone = 'accent', ariaLabel, className,
}: MeterBarProps) {
  const span = Math.max(1e-6, max - min)
  const clamped = Math.min(max, Math.max(min, value))
  const pct = ((clamped - min) / span) * 100
  const resolvedTone: Exclude<MeterBarTone, 'auto'> =
    tone !== 'auto' ? tone : pct <= 10 ? 'danger' : pct <= 25 ? 'warning' : 'accent'

  return (
    <BaseMeter.Root value={clamped} min={min} max={max} aria-label={!label ? ariaLabel : undefined} className={cn('flex flex-col gap-1.5', className)}>
      {(label || caption !== undefined) && (
        <div className="flex items-baseline justify-between gap-2 text-caption">
          {label ? <BaseMeter.Label className="font-medium text-content-secondary">{label}</BaseMeter.Label> : <span />}
          {caption !== undefined
            ? <span className="font-medium text-content tabular">{caption}</span>
            : <BaseMeter.Value className="font-medium text-content tabular" />}
        </div>
      )}
      <BaseMeter.Track className="h-1.5 w-full overflow-hidden rounded-pill border border-border-subtle bg-subtle">
        <BaseMeter.Indicator
          className={cn(
            'h-full rounded-pill transition-[width,background-color] duration-[var(--duration-normal)] ease-ui forced-colors:bg-[Highlight]',
            METER_FILL[resolvedTone],
          )}
        />
      </BaseMeter.Track>
    </BaseMeter.Root>
  )
}

export function Separator({ orientation = 'horizontal', className }: { orientation?: 'horizontal' | 'vertical'; className?: string }) {
  return (
    <BaseSeparator
      orientation={orientation}
      className={cn(orientation === 'horizontal' ? 'h-px w-full bg-border-subtle' : 'w-px self-stretch bg-border-subtle', className)}
    />
  )
}

export function ScrollArea({ className, viewportClassName, children }: { className?: string; viewportClassName?: string; children: ReactNode }) {
  return (
    <BaseScrollArea.Root className={cn('relative overflow-hidden', className)}>
      <BaseScrollArea.Viewport className={cn('h-full w-full overscroll-contain', viewportClassName)}>
        <BaseScrollArea.Content>{children}</BaseScrollArea.Content>
      </BaseScrollArea.Viewport>
      <BaseScrollArea.Scrollbar orientation="vertical" className="flex w-2 touch-none p-0.5 select-none">
        <BaseScrollArea.Thumb className="w-full rounded-pill bg-border-strong/50 hover:bg-border-strong" />
      </BaseScrollArea.Scrollbar>
    </BaseScrollArea.Root>
  )
}
