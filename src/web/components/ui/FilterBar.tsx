import { RotateCcw, Search, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, INPUT_CLS, cn } from './primitives.tsx'

export type FilterBarProps = {
  search?: string
  onSearchChange?: (next: string) => void
  searchPlaceholder?: string
  ariaLabel?: string
  hasActiveFilters?: boolean
  onReset?: () => void
  end?: ReactNode
  children?: ReactNode
  className?: string
}

export function FilterBar({
  search,
  onSearchChange,
  searchPlaceholder,
  ariaLabel,
  hasActiveFilters,
  onReset,
  end,
  children,
  className,
}: FilterBarProps) {
  const { tr } = useLocale()
  const showReset = Boolean(onReset && (hasActiveFilters || (search && search.length > 0)))
  return (
    <search aria-label={ariaLabel || tr('搜索')} className={cn('flex flex-wrap items-center gap-2', className)}>
      {onSearchChange && (
        <div className="relative flex min-w-[180px] flex-1 items-center sm:max-w-[280px]">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" />
          <input
            type="search"
            value={search ?? ''}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={searchPlaceholder || tr('搜索')}
            aria-label={searchPlaceholder || tr('搜索')}
            className={cn(INPUT_CLS, 'w-full pl-8 pr-7 [@media(pointer:coarse)]:pr-11')}
          />
          {search && search.length > 0 && (
            <button
              type="button"
              aria-label={tr('清空')}
              onClick={() => onSearchChange('')}
              className="absolute right-1.5 [@media(pointer:coarse)]:right-0 inline-flex min-h-[24px] min-w-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
      {showReset && (
        <Button size="sm" variant="ghost" onClick={onReset}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{tr('重置筛选')}</span>
        </Button>
      )}
      {end && <div className="ml-auto flex items-center gap-2 text-caption text-content-secondary tabular">{end}</div>}
    </search>
  )
}
