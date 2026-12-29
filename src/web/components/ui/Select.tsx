import { Select as BaseSelect } from '@base-ui/react'
import { Check, ChevronDown, Search } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { statusDotColorClass, type StatusDotTone } from './controls.tsx'
import { cn } from './primitives.tsx'

export type SelectOption<T extends string = string> = {
  value: T
  label: string
  description?: string
  group?: string
  icon?: ReactNode
  badge?: ReactNode
  statusDot?: StatusDotTone
  mono?: boolean
  disabled?: boolean
}

export type SelectProps<T extends string = string> = {
  value: T
  onValueChange: (value: T) => void
  options: ReadonlyArray<SelectOption<T>>
  placeholder?: string
  ariaLabel?: string
  id?: string
  disabled?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  emptyText?: string
  size?: 'sm' | 'md'
  className?: string
}

function OptionGlyph({ opt }: { opt: Pick<SelectOption, 'statusDot' | 'icon'> }) {
  if (opt.statusDot) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-block h-2 w-2 shrink-0 rounded-pill border border-transparent forced-colors:border-[CanvasText]',
          statusDotColorClass(opt.statusDot),
        )}
      />
    )
  }
  if (opt.icon) return <span aria-hidden="true" className="shrink-0 text-content-secondary">{opt.icon}</span>
  return null
}

function renderItem<T extends string>(opt: SelectOption<T>) {
  const filterText = opt.description ? `${opt.label} ${opt.description}` : opt.label
  return (
    <BaseSelect.Item
      key={opt.value}
      value={opt.value}
      label={filterText}
      disabled={opt.disabled}
      className={cn(
        'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2 py-1.5 text-ui text-content cursor-pointer select-none outline-none',
        'data-[highlighted]:bg-hover data-[selected]:bg-selected data-[selected]:text-accent data-[selected]:font-medium data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <OptionGlyph opt={opt} />
        <div className="min-w-0 flex-1">
          <BaseSelect.ItemText className={cn('block truncate', opt.mono && 'font-code text-caption')}>
            {opt.label}
          </BaseSelect.ItemText>
          {opt.description && <span className="block truncate text-caption font-normal text-content-secondary">{opt.description}</span>}
        </div>
        {opt.badge && <span className="shrink-0">{opt.badge}</span>}
      </div>
      <BaseSelect.ItemIndicator className="inline-flex shrink-0 items-center text-accent">
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
      </BaseSelect.ItemIndicator>
    </BaseSelect.Item>
  )
}

export function Select<T extends string = string>({
  value,
  onValueChange,
  options,
  placeholder,
  ariaLabel,
  id,
  disabled,
  searchable,
  searchPlaceholder,
  emptyText,
  size = 'md',
  className,
}: SelectProps<T>) {
  const { tr } = useLocale()
  const isSearchable = searchable ?? options.length > 8

  const { itemsMap, optionByValue, groups } = useMemo(() => {
    const map: Record<string, string> = {}
    const byVal = new Map<string, SelectOption<T>>()
    const order: Array<{ group: string | null; items: SelectOption<T>[] }> = []
    const groupIdx = new Map<string, number>()

    for (const opt of options) {
      map[opt.value] = opt.label
      byVal.set(opt.value, opt)
      if (!opt.group) {
        const last = order[order.length - 1]
        if (last && last.group === null) last.items.push(opt)
        else order.push({ group: null, items: [opt] })
      } else {
        const existing = groupIdx.get(opt.group)
        if (existing !== undefined) {
          order[existing]!.items.push(opt)
        } else {
          groupIdx.set(opt.group, order.length)
          order.push({ group: opt.group, items: [opt] })
        }
      }
    }
    return { itemsMap: map, optionByValue: byVal, groups: order }
  }, [options])

  const rootNode = (
    <BaseSelect.Root<T>
      id={id}
      value={value}
      disabled={disabled}
      items={itemsMap}
      onValueChange={(next) => { if (next !== null && next !== undefined) onValueChange(next) }}
    >
      <BaseSelect.Trigger
        aria-label={ariaLabel}
        className={cn(
          'inline-flex w-full items-center justify-between gap-2 rounded-control border border-border-strong bg-input px-2.5 text-left text-ui text-content cursor-pointer transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
          'hover:border-content-tertiary focus-visible:outline-2 focus-visible:outline-focus data-[popup-open]:border-accent data-[popup-open]:shadow-ring disabled:cursor-not-allowed disabled:opacity-55',
          size === 'sm' ? 'min-h-[var(--control-sm)] text-caption' : 'min-h-[var(--control-md)] text-ui',
          '[@media(pointer:coarse)]:min-h-[var(--control-touch)]',
          className,
        )}
      >
        <BaseSelect.Value className="flex min-w-0 flex-1 items-center gap-2 truncate">
          {(val: T | null) => {
            const picked = val !== null && val !== undefined ? optionByValue.get(val) : undefined
            if (!picked) return <span className="truncate text-content-secondary">{placeholder || tr('请选择')}</span>
            return (
              <span className="inline-flex min-w-0 flex-1 items-center gap-2 truncate">
                <OptionGlyph opt={picked} />
                <span className={cn('truncate', picked.mono && 'font-code text-caption')}>{picked.label}</span>
              </span>
            )
          }}
        </BaseSelect.Value>
        <BaseSelect.Icon className="inline-flex shrink-0 items-center text-content-secondary">
          <ChevronDown className="h-3.5 w-3.5 transition-transform duration-[var(--duration-fast)] ease-ui [[data-popup-open]_&]:rotate-180" aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner sideOffset={4} alignItemWithTrigger={false} className="z-[var(--z-select)] outline-none">
          <BaseSelect.Popup
            className={cn(
              'min-w-[var(--anchor-width)] max-w-[min(92vw,380px)] overflow-hidden rounded-panel border border-border bg-panel text-content shadow-popover outline-none origin-[var(--transform-origin)]',
              'transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0',
              'data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[ending-style]:ease-exit',
              'motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100',
            )}
          >
            {isSearchable && (
              <div className="flex items-center gap-2 border-b border-border-subtle bg-rail/60 px-2.5 py-1.5 focus-within:border-accent focus-within:shadow-ring">
                <Search className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
                <BaseSelect.Input
                  placeholder={searchPlaceholder || tr('筛选选项…')}
                  aria-label={searchPlaceholder || tr('筛选选项…')}
                  className="min-h-[var(--control-sm)] w-full border-0 bg-transparent text-caption text-content outline-none focus-visible:outline-none"
                />
              </div>
            )}
            <BaseSelect.List className="max-h-[min(56dvh,320px)] overflow-y-auto overscroll-contain p-1">
              {groups.map((section, idx) =>
                section.group === null ? (
                  section.items.map((opt) => renderItem(opt))
                ) : (
                  <BaseSelect.Group key={`${section.group}-${idx}`} className={cn(idx > 0 && 'mt-1 border-t border-border-subtle pt-1')}>
                    <BaseSelect.GroupLabel className="px-2 py-1 text-caption font-semibold text-content">
                      {section.group}
                    </BaseSelect.GroupLabel>
                    {section.items.map((opt) => renderItem(opt))}
                  </BaseSelect.Group>
                ),
              )}
              {isSearchable && (
                <BaseSelect.Empty className="px-3 py-4 text-center text-caption text-content-secondary">
                  {emptyText || tr('没有匹配结果')}
                </BaseSelect.Empty>
              )}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  )

  return isSearchable ? <BaseSelect.FilterProvider autoHighlight>{rootNode}</BaseSelect.FilterProvider> : rootNode
}
