import { FolderPlus } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Button, INPUT_CLS, cn } from './primitives.tsx'
import { Select, type SelectOption } from './Select.tsx'

export type CategorySelectProps = {
  value: string
  onValueChange: (value: string) => void
  groups?: ReadonlyArray<string>
  ariaLabel?: string
  placeholder?: string
  id?: string
  disabled?: boolean
  size?: 'sm' | 'md'
  className?: string
}

const CREATE_SENTINEL = '__TYCHO_CREATE_CATEGORY__'

export function CategorySelect({
  value,
  onValueChange,
  groups,
  ariaLabel,
  placeholder,
  id,
  disabled,
  size = 'md',
  className,
}: CategorySelectProps) {
  const { tr, trLabel } = useLocale()
  const state = useStateSnapshot()
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (creating) inputRef.current?.focus()
  }, [creating])

  const options = useMemo<SelectOption[]>(() => {
    const seen = new Set<string>()
    const ordered: string[] = []
    const push = (raw?: string) => {
      const clean = (raw ?? '').trim()
      if (!clean || seen.has(clean)) return
      seen.add(clean)
      ordered.push(clean)
    }

    if (groups) {
      for (const g of groups) push(g)
    } else {
      for (const g of state.projectGroupOrder ?? []) push(g)
      for (const p of state.projects) {
        if (!p.archived && !p.parent) push(p.group)
      }
    }
    push(value)

    const items: SelectOption[] = [
      { value: '', label: tr('未分类') },
      ...ordered.map((g) => ({ value: g, label: g })),
    ]
    if (!disabled) {
      items.push({
        value: CREATE_SENTINEL,
        label: trLabel('New category…', '新建分类…'),
        icon: <FolderPlus className="h-3.5 w-3.5 text-accent" />,
      })
    }
    return items
  }, [groups, state.projectGroupOrder, state.projects, value, disabled, tr, trLabel])

  const commitNew = () => {
    const trimmed = draft.trim()
    if (!trimmed) return
    onValueChange(trimmed)
    setDraft('')
    setCreating(false)
  }

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <Select
        id={id}
        size={size}
        disabled={disabled}
        ariaLabel={ariaLabel || tr('分组')}
        placeholder={placeholder || tr('未分类')}
        value={value}
        options={options}
        searchable
        searchPlaceholder={trLabel('Search categories…', '筛选分类…')}
        onValueChange={(next) => {
          if (next === CREATE_SENTINEL) {
            setDraft('')
            setCreating(true)
            return
          }
          setCreating(false)
          onValueChange(next)
        }}
      />
      {creating && (
        <div className="flex items-center gap-1.5">
          <input
            ref={inputRef}
            value={draft}
            aria-label={tr('新建分类')}
            placeholder={tr('例如：投研、工程')}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isImeEvent(e)) {
                e.preventDefault()
                e.stopPropagation()
                commitNew()
              } else if (e.key === 'Escape' && !isImeEvent(e)) {
                e.preventDefault()
                e.stopPropagation()
                setDraft('')
                setCreating(false)
              }
            }}
            className={cn(INPUT_CLS, 'min-w-0 flex-1')}
          />
          <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={commitNew}>
            {tr('确定')}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setDraft('')
              setCreating(false)
            }}
          >
            {tr('取消')}
          </Button>
        </div>
      )}
    </div>
  )
}
