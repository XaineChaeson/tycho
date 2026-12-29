import { FolderOpen } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Machine } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { FolderBrowserDialog } from './FolderBrowserDialog.tsx'
import { Button, Tooltip, cn } from './primitives.tsx'
import { Select, type SelectOption } from './Select.tsx'

export type FolderPickerFieldProps = {
  node?: Machine | null
  value: string
  onChange?: (path: string) => void
  ariaLabel?: string
  placeholder?: string
  emptyOptionLabel?: string
  disabled?: boolean
  className?: string
}

const BROWSE_SENTINEL = '__TYCHO_BROWSE_FOLDER__'

export function FolderPickerField({
  node,
  value,
  onChange,
  ariaLabel,
  placeholder,
  emptyOptionLabel,
  disabled,
  className,
}: FolderPickerFieldProps) {
  const { tr } = useLocale()
  const [browserOpen, setBrowserOpen] = useState(false)

  const options = useMemo<SelectOption[]>(() => {
    const folders = node?.folders ?? []
    const items: SelectOption[] = []
    if (emptyOptionLabel) {
      items.push({ value: '', label: emptyOptionLabel })
    }
    for (const f of folders) {
      items.push({ value: f, label: f, mono: true })
    }
    if (value && !folders.includes(value)) {
      items.push({ value, label: value, mono: true })
    }
    if (node?.online && !disabled) {
      items.push({
        value: BROWSE_SENTINEL,
        label: tr('+ 浏览并添加新目录…'),
        icon: <FolderOpen className="h-3.5 w-3.5 text-accent" />,
      })
    }
    return items
  }, [node?.folders, node?.online, disabled, emptyOptionLabel, value, tr])

  const selectDisabled = Boolean(disabled || !node || options.length === 0)
  const browseDisabled = Boolean(disabled || !node || !node.online)
  const browseTip = !node
    ? tr('请先选择执行机器')
    : !node.online
      ? tr('执行机上线后可浏览远程目录')
      : tr('浏览或登记远程目录')

  return (
    <div className={cn('flex items-center gap-1.5', className)}>
      <div className="min-w-0 flex-1">
        <Select
          ariaLabel={ariaLabel || tr('工作目录')}
          placeholder={placeholder}
          value={value}
          disabled={selectDisabled}
          options={options}
          onValueChange={(next) => {
            if (next === BROWSE_SENTINEL) {
              setBrowserOpen(true)
              return
            }
            onChange?.(next)
          }}
        />
      </div>
      <Tooltip content={browseTip}>
        <span className="inline-flex shrink-0">
          <Button
            size="md"
            disabled={browseDisabled}
            onClick={() => setBrowserOpen(true)}
          >
            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('浏览')}</span>
          </Button>
        </span>
      </Tooltip>
      {node && (
        <FolderBrowserDialog
          open={browserOpen}
          onOpenChange={setBrowserOpen}
          node={node}
          initialPath={value || node.folders[0]}
          mode="select-and-register"
          onSelectFolder={(picked) => onChange?.(picked)}
        />
      )}
    </div>
  )
}
