import { Switch as BaseSwitch, Tabs as BaseTabs, Tooltip as BaseTooltip } from '@base-ui/react'
import { Check, Copy, Loader2, RefreshCw } from 'lucide-react'
import { forwardRef, useState, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { toast } from './Toast.tsx'

export const cn = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ')
export const INPUT_CLS = 'min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] rounded-control border border-border-strong bg-input px-2.5 text-ui text-content'
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'
export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'secondary' | 'primary' | 'danger' | 'ghost'; size?: 'sm' | 'md' | 'lg' | 'icon'; active?: boolean }

const BTN_V = {
  secondary: 'border border-border bg-card text-content shadow-control hover:bg-hover hover:border-border-strong active:bg-active',
  primary: 'border border-accent bg-accent text-on-accent hover:bg-accent-hover hover:border-accent-hover active:bg-accent-active',
  danger: 'border border-status-danger-stroke bg-status-danger-bg text-status-danger-fg hover:bg-status-danger-hover active:bg-status-danger-hover',
  ghost: 'border border-transparent bg-transparent text-content-secondary hover:bg-hover hover:text-content active:bg-active',
} as const
const BTN_S = { sm: 'min-h-[var(--control-sm)] px-2 py-1 text-caption', md: 'min-h-[var(--control-md)] px-3 py-1 text-ui', lg: 'min-h-[var(--control-lg)] px-4 py-1.5 text-ui', icon: 'min-h-[var(--control-md)] min-w-[var(--control-md)] p-1.5 text-ui' } as const

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'secondary', size = 'md', active, type = 'button', className, ...props }, ref) {
  const hasHidden = /(?:^|\s)hidden(?:\s|$)/.test(className || '')
  return (
    <button ref={ref} type={type} className={cn(!hasHidden && 'inline-flex', 'shrink-0 items-center justify-center gap-1.5 rounded-control font-medium whitespace-nowrap cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui disabled:cursor-not-allowed disabled:text-content-disabled disabled:opacity-55 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)]', BTN_V[variant], BTN_S[size], active && 'bg-selected text-accent border-accent-stroke font-semibold', className)} {...props} />
  )
})

const TONES: Record<StatusTone, string> = {
  neutral: 'bg-status-neutral-bg text-status-neutral-fg border-status-neutral-stroke',
  info: 'bg-status-info-bg text-status-info-fg border-status-info-stroke',
  success: 'bg-status-success-bg text-status-success-fg border-status-success-stroke',
  warning: 'bg-status-warning-bg text-status-warning-fg border-status-warning-stroke',
  danger: 'bg-status-danger-bg text-status-danger-fg border-status-danger-stroke',
}

export const Lozenge = ({ tone = 'neutral', className, children }: { tone?: StatusTone; className?: string; children: ReactNode }) => (
  <span data-tone={tone} className={cn('inline-flex shrink-0 items-center gap-1 rounded-lozenge border px-2 py-0.5 text-caption font-medium whitespace-nowrap', TONES[tone], className)}>{children}</span>
)

export function IdChip({ id, prefix, label, className }: { id: string; prefix?: string; label?: string; className?: string }) {
  const { tr } = useLocale()
  const [copied, setCopied] = useState(false)
  const clean = String(id || '').trim(), compact = label || (clean.length > 16 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean)
  return (
    <span title={clean} className={cn('inline-flex max-w-full items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-caption text-content-secondary', className)}>
      {prefix && <span className="text-content-tertiary">{prefix}</span>}
      <code translate="no" className="truncate font-code text-caption text-content">{compact}</code>
      <button type="button" aria-label={tr('复制编号')} title={tr('复制编号')} className="inline-flex h-5 w-5 [@media(pointer:coarse)]:h-[var(--control-touch)] [@media(pointer:coarse)]:w-[var(--control-touch)] shrink-0 items-center justify-center rounded-chip text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
        onClick={async (e) => { e.stopPropagation(); try { await navigator.clipboard.writeText(clean); setCopied(true); window.setTimeout(() => setCopied(false), 1500) } catch { toast(tr('未能复制，请选中文字后复制。')) } }}>
        {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      </button>
    </span>
  )
}

export const Switch = ({ checked, onCheckedChange, label, ariaLabel, description, disabled, className }: { checked: boolean; onCheckedChange: (checked: boolean) => void; label?: string; ariaLabel?: string; description?: string; disabled?: boolean; className?: string }) => (
  <label className={cn('inline-flex items-center gap-2.5 cursor-pointer select-none', disabled && 'cursor-not-allowed opacity-55', className)}>
    <BaseSwitch.Root checked={checked} disabled={disabled} aria-label={ariaLabel} onCheckedChange={onCheckedChange} className={cn('relative inline-flex h-5 w-9 shrink-0 items-center rounded-pill border p-0.5 transition-[background-color,border-color] duration-[var(--duration-fast)] ease-ui', checked ? 'border-accent bg-accent' : 'border-border-strong bg-subtle')}>
      <BaseSwitch.Thumb className={cn('block h-3.5 w-3.5 rounded-pill transition-transform duration-[var(--duration-fast)] ease-ui', checked ? 'translate-x-4 bg-on-accent' : 'translate-x-0 bg-content-secondary')} />
    </BaseSwitch.Root>
    {(label || description) && <span className="flex flex-col text-left">{label && <span className="text-ui text-content">{label}</span>}{description && <span className="text-caption text-content-secondary">{description}</span>}</span>}
  </label>
)

export const Tabs = ({ value, onValueChange, items, className }: { value: string; onValueChange: (next: string) => void; items: Array<{ value: string; label: ReactNode; badge?: ReactNode }>; className?: string }) => (
  <BaseTabs.Root value={value} onValueChange={(v) => onValueChange(String(v))} className={className}>
    <BaseTabs.List className="inline-flex flex-wrap items-center gap-1 border-b border-border-subtle">
      {items.map((item) => (
        <BaseTabs.Tab key={item.value} value={item.value} className="inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 border-b-2 border-transparent px-3 py-1.5 text-ui font-medium text-content-secondary hover:text-content data-[active]:border-accent data-[active]:text-accent data-[active]:font-semibold transition-[color,border-color] duration-[var(--duration-fast)] ease-ui cursor-pointer">
          <span>{item.label}</span>{item.badge}
        </BaseTabs.Tab>
      ))}
    </BaseTabs.List>
  </BaseTabs.Root>
)

export const Tooltip = ({ content, children }: { content: ReactNode; children: ReactElement }) => (
  <BaseTooltip.Root>
    <BaseTooltip.Trigger render={children} />
    <BaseTooltip.Portal><BaseTooltip.Positioner sideOffset={6} className="z-[var(--z-popover)]"><BaseTooltip.Popup className="max-w-xs rounded-control border border-border bg-panel px-2.5 py-1.5 text-caption text-content shadow-popover">{content}</BaseTooltip.Popup></BaseTooltip.Positioner></BaseTooltip.Portal>
  </BaseTooltip.Root>
)

export const PageHeader = ({ title, subtitle, actions, className }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; className?: string }) => (
  <header className={cn('flex flex-col gap-3 pb-4 sm:flex-row sm:items-start sm:justify-between', className)}>
    <div className="min-w-0 sm:flex-1"><h1 className="m-0 text-page font-semibold tracking-[var(--tracking-tight)] leading-[var(--leading-title)] text-content">{title}</h1>{subtitle && <p className="mt-1 mb-0 text-ui text-content-secondary">{subtitle}</p>}</div>
    {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </header>
)

export const SettingsGroup = ({ title, description, actions, children, className }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) => (
  <section className={cn('rounded-card border border-border bg-card', className)}>
    {(title || description || actions) && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3"><div className="min-w-0">{title && <h2 className="m-0 text-subtitle font-semibold text-content">{title}</h2>}{description && <p className="mt-0.5 mb-0 text-caption text-content-secondary">{description}</p>}</div>{actions && <div className="flex items-center gap-2">{actions}</div>}</div>}
    <div className="divide-y divide-border-subtle">{children}</div>
  </section>
)

export const SettingRow = ({ label, description, children, className }: { label: ReactNode; description?: ReactNode; children: ReactNode; className?: string }) => (
  <div className={cn('flex flex-wrap items-center justify-between gap-3 px-4 py-3 min-h-[52px]', className)}>
    <div className="min-w-0 flex-1"><div className="text-ui font-medium text-content">{label}</div>{description && <div className="mt-0.5 text-caption text-content-secondary">{description}</div>}</div>
    <div className="flex shrink-0 items-center gap-2">{children}</div>
  </div>
)

export function LoadingState({ label }: { label?: string }) {
  const { tr } = useLocale()
  return <div role="status" className="flex items-center justify-center gap-2 py-12 text-ui text-content-secondary"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /><span>{label || tr('正在读取…')}</span></div>
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { tr } = useLocale()
  return <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-status-danger-stroke bg-status-danger-bg px-4 py-3 text-ui text-status-danger-fg"><span className="min-w-0 flex-1">{message}</span>{onRetry && <Button size="sm" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('重试')}</Button>}</div>
}

export const EmptyState = ({ title, description, action }: { title: ReactNode; description?: ReactNode; action?: ReactNode }) => (
  <div className="flex flex-col items-center justify-center gap-2 rounded-card border border-dashed border-border px-6 py-10 text-center">
    <div className="text-subtitle font-semibold text-content">{title}</div>{description && <p className="m-0 max-w-md text-ui text-content-secondary">{description}</p>}{action && <div className="mt-2">{action}</div>}
  </div>
)
