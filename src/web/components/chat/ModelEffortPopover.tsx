import { Check, ChevronDown, Monitor, RefreshCw, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Control, Driver, Machine, Option } from '../../../contracts/api.ts'
import { actualId, effectiveEffortControl, isEffortControl, isModelControl, optionLabel, resolveModelEfforts } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Popover } from '../ui/overlays.tsx'
import { Button, Lozenge, cn } from '../ui/primitives.tsx'

export function ModelEffortPopover({ node, driver, controls, settings, isNewTopic, disabled, caption, onSelectDriver, onSelectModel, onSelectEffort, onReprobe, onOpenLocation }: {
  node?: Machine; driver?: Driver; controls: Control[]; settings: Record<string, string>; isNewTopic: boolean; disabled?: boolean; caption?: string | null
  onSelectDriver: (driverId: string) => void; onSelectModel: (m: Control, e: Control | undefined, id: string | undefined) => void
  onSelectEffort: (e: Control, id: string | undefined) => void; onReprobe?: () => void; onOpenLocation: () => void
}) {
  const { tr } = useLocale(), [open, setOpen] = useState(false), [query, setQuery] = useState('')
  const modelCtrl = controls.find(isModelControl), rawEffortCtrl = controls.find(isEffortControl)
  const selectedModelId = modelCtrl ? settings[modelCtrl.id] : undefined
  const activeModelId = selectedModelId ?? (modelCtrl ? actualId(modelCtrl) : undefined)
  const effortInfo = useMemo(() => resolveModelEfforts(modelCtrl, rawEffortCtrl, selectedModelId), [modelCtrl, rawEffortCtrl, selectedModelId])
  const effortCtrl = useMemo(() => effectiveEffortControl(modelCtrl, rawEffortCtrl, selectedModelId), [modelCtrl, rawEffortCtrl, selectedModelId])
  const selectedEffortId = effortCtrl ? settings[effortCtrl.id] : undefined
  const activeEffortId = selectedEffortId === '' ? undefined : (selectedEffortId ?? (effortCtrl ? actualId(effortCtrl) : undefined))

  const driverLabel = driver?.label || tr('选择工具')
  const modelLabel = modelCtrl ? optionLabel(modelCtrl, activeModelId, controls) : undefined
  const effortLabel = effortInfo.supported && effortCtrl ? optionLabel(effortCtrl, activeEffortId, controls) : undefined
  const triggerText = [driverLabel, modelLabel, effortLabel].filter(Boolean).join(' · ')
  const triggerAria = effortLabel ? `${driverLabel}${modelLabel ? ` · ${modelLabel}` : ''} · ${tr('推理强度')} ${effortLabel}` : [driverLabel, modelLabel].filter(Boolean).join(' · ')

  const grouped = useMemo(() => {
    if (!modelCtrl) return [] as Array<{ family: string; items: Option[] }>
    const q = query.trim().toLowerCase(), map = new Map<string, Option[]>()
    for (const o of modelCtrl.options) {
      if (q && !o.label.toLowerCase().includes(q) && !o.id.toLowerCase().includes(q) && !(o.meta?.family || '').toLowerCase().includes(q)) continue
      const fam = o.meta?.family || '', list = map.get(fam) ?? []; list.push(o); map.set(fam, list)
    }
    return [...map.entries()].map(([family, items]) => ({ family, items }))
  }, [modelCtrl, query])

  const isCoarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches
  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setQuery('') }} align="end" side="top" className="w-[min(92vw,360px)] p-0"
      trigger={<Button variant="ghost" size="sm" disabled={disabled} aria-label={triggerAria} title={triggerText} className="control model max-w-[180px] xl:max-w-[260px] border border-transparent hover:border-border text-content"><span className="truncate">{triggerText}</span><ChevronDown className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" /></Button>}>
      <div className="flex flex-col divide-y divide-border-subtle">
        {isNewTopic && node && node.drivers.length > 0 && (
          <div className="flex flex-col gap-1.5 p-2.5">
            <div className="flex items-center justify-between gap-2"><span className="text-caption font-medium text-content-secondary">{tr('工具 / Harness')}</span>{driver?.probeStatus === 'provisional' && <Lozenge tone="warning">{tr('临时目录探测结果')}</Lozenge>}</div>
            <div className="flex flex-wrap gap-1" role="tablist" aria-label={tr('工具 / Harness')}>
              {node.drivers.map((d) => (
                <button key={d.id} type="button" role="tab" aria-selected={d.id === driver?.id} onClick={() => onSelectDriver(d.id)}
                  className={cn('inline-flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center gap-1 rounded-control border px-2 py-0.5 text-caption font-medium cursor-pointer', d.id === driver?.id ? 'border-accent-stroke bg-selected text-accent font-semibold' : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content')}>
                  <span>{d.label}</span>{d.login === false && <span className="h-1.5 w-1.5 rounded-pill bg-status-warning-fg" />}
                </button>
              ))}
            </div>
          </div>
        )}
        {driver?.probeStatus === 'failed' && <div className="flex items-center justify-between gap-2 bg-status-warning-bg px-3 py-2 text-caption text-status-warning-fg"><span className="min-w-0 flex-1 truncate">{driver.probeError || tr('工具能力探测失败')}</span>{onReprobe && <Button size="sm" variant="ghost" onClick={onReprobe}><RefreshCw className="h-3 w-3" aria-hidden="true" />{tr('重新探测')}</Button>}</div>}
        {modelCtrl ? (
          <div className="flex flex-col gap-1.5 p-2">
            {modelCtrl.options.length > 5 && (
              <div className="relative flex items-center"><Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" /><input value={query} autoFocus={!isCoarse} onChange={(e) => setQuery(e.target.value)} placeholder={tr('搜索模型…')} aria-label={tr('搜索模型…')} className="min-h-[30px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full rounded-control border border-border-strong bg-input pl-8 pr-2.5 text-caption text-content" /></div>
            )}
            <div role="listbox" aria-label={tr('模型')} className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto">
              <button type="button" role="option" aria-selected={selectedModelId === undefined} onClick={() => { onSelectModel(modelCtrl, effortCtrl, undefined); setOpen(false) }} className={cn('flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer hover:bg-hover', selectedModelId === undefined && 'bg-selected text-accent font-medium')}><span className="truncate">{tr('自动 / 沿用原生')}</span>{selectedModelId === undefined && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}</button>
              {grouped.map((grp) => (
                <div key={grp.family || '__flat'} className="flex flex-col gap-0.5">
                  {grp.family && <div className="px-2.5 pt-1.5 pb-0.5 text-caption font-semibold text-content-tertiary">{grp.family}</div>}
                  {grp.items.map((opt) => {
                    const isPicked = selectedModelId === opt.id, isLive = selectedModelId === undefined && actualId(modelCtrl) === opt.id, desc = opt.meta?.description || opt.description
                    return (
                      <button key={opt.id} type="button" role="option" aria-selected={isPicked} onClick={() => { onSelectModel(modelCtrl, effortCtrl, opt.id); setOpen(false) }} className={cn('flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer hover:bg-hover', isPicked && 'bg-selected text-accent font-medium')}>
                        <span className="min-w-0 flex-1"><span className="block truncate">{opt.label}</span>{desc && <span className="block truncate text-caption text-content-secondary">{desc}</span>}</span>
                        <span className="flex shrink-0 items-center gap-1 pt-0.5">{isLive && <Lozenge tone="neutral">{tr('当前')}</Lozenge>}{isPicked && <Check className="h-3.5 w-3.5" aria-hidden="true" />}</span>
                      </button>
                    )
                  })}
                </div>
              ))}
              {grouped.length === 0 && <div className="px-2.5 py-4 text-center text-caption text-content-secondary">{tr('没有匹配结果')}</div>}
            </div>
          </div>
        ) : <div className="px-3 py-3 text-caption text-content-secondary">{tr('当前原生会话尚未提供可切换选项。')}</div>}
        {effortInfo.supported && effortCtrl && (
          <div className="flex flex-col gap-1.5 p-2.5">
            <div className="flex items-center justify-between gap-2"><span className="text-caption font-medium text-content-secondary">{tr('推理强度')}</span>{caption && <span className="text-caption text-content-tertiary">{caption}</span>}</div>
            <div className="flex flex-wrap gap-1" role="group" aria-label={tr('推理强度')}>
              <button type="button" aria-pressed={selectedEffortId === undefined} onClick={() => onSelectEffort(effortCtrl, undefined)} className={cn('inline-flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-control border px-2 py-0.5 text-caption cursor-pointer', selectedEffortId === undefined ? 'border-accent-stroke bg-selected text-accent font-semibold' : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content')}>{tr('沿用原生会话')}</button>
              {effortInfo.options.map((opt) => (
                <button key={opt.id || '__reset'} type="button" aria-pressed={selectedEffortId === opt.id} onClick={() => onSelectEffort(effortCtrl, opt.id)} className={cn('inline-flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-control border px-2.5 py-0.5 text-caption cursor-pointer', selectedEffortId === opt.id ? 'border-accent-stroke bg-selected text-accent font-semibold' : 'border-border-subtle bg-card text-content hover:bg-hover')}>{opt.label}</button>
              ))}
            </div>
          </div>
        )}
        <div className="px-2.5 py-1.5"><Button variant="ghost" size="sm" onClick={() => { setOpen(false); onOpenLocation() }}><Monitor className="h-3.5 w-3.5" aria-hidden="true" />{isNewTopic ? tr('切换机器、目录或绑定原生会话') : tr('切换 Harness、账号或机器')}</Button></div>
      </div>
    </Popover>
  )
}
