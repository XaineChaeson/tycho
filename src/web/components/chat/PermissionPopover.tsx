import { AlertTriangle, Check, ChevronDown, Shield, X } from 'lucide-react'
import { useState } from 'react'
import type { Control, Driver } from '../../../contracts/api.ts'
import { actualId, isPermissionControl, optionLabel } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Popover } from '../ui/overlays.tsx'
import { Button, Lozenge, cn } from '../ui/primitives.tsx'

export function PermissionPopover({ driver, controls, settings, pendingTurbo, nodeOnline, disabled, caption, onChangeControl, onArmTurbo, onDisarmTurbo }: {
  driver?: Driver; controls: Control[]; settings: Record<string, string>; pendingTurbo: boolean; nodeOnline: boolean; disabled?: boolean; caption?: string | null
  onChangeControl: (control: Control, value: string | undefined) => void; onArmTurbo: () => void; onDisarmTurbo: () => void
}) {
  const { tr, trLabel } = useLocale(), [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState<{ control: Control; optId: string; label: string; warning: string; isTurbo: boolean } | null>(null)
  const permControls = controls.filter(isPermissionControl), isCodex = (driver?.adapter || driver?.id || '').toLowerCase().includes('codex')
  const display = pendingTurbo ? { ...settings, mode: 'turbo' } : settings
  const summary = permControls.map((c) => (display[c.id] === '' ? tr('自动 / 沿用原生') : optionLabel(c, display[c.id] ?? actualId(c), controls))).filter(Boolean).join(' · ') || tr('沿用原生会话')
  const axisLabel = (c: Control) => (isCodex && c.id === 'permissions' ? tr('文件与执行范围') : isCodex && c.id === 'approvalPolicy' ? tr('命令审批') : trLabel(c.id, c.label))

  const pick = (c: Control, optId: string | undefined) => {
    setConfirm(null)
    if (c.id === 'mode' && optId === 'turbo') { if (nodeOnline) setConfirm({ control: c, optId: 'turbo', label: c.options.find((o) => o.id === 'turbo')?.label || 'Turbo', warning: tr('单次生效 · 仅当前内存有效，刷新或重连后自动解除'), isTurbo: true }); return }
    if (optId !== undefined && optId !== '') {
      const opt = c.options.find((o) => o.id === optId), cur = c.id === 'mode' && pendingTurbo ? 'turbo' : settings[c.id]
      if (optId !== cur && (c.requiresConfirm || opt?.risky)) { setConfirm({ control: c, optId, label: opt?.label || optId, warning: c.warning || opt?.description || tr('该选项会放宽原生权限限制，应用前需要确认。'), isTurbo: false }); return }
    }
    if (c.id === 'mode' && pendingTurbo) onDisarmTurbo()
    onChangeControl(c, optId)
  }

  return (
    <div className="inline-flex items-center gap-1">
      <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setConfirm(null) }} align="start" side="top" className="w-[min(92vw,360px)] p-0"
        trigger={
          <Button variant="ghost" size="sm" disabled={disabled} aria-label={pendingTurbo ? tr('已武装 Turbo（仅下条消息）') : tr('权限 · ') + summary} title={tr('权限 · ') + summary}
            className={cn('control permission max-w-[150px] xl:max-w-[220px] border', pendingTurbo ? 'border-status-danger-stroke bg-status-danger-bg text-status-danger-fg font-semibold' : 'border-transparent text-content-secondary hover:border-border hover:text-content')}>
            <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{pendingTurbo ? tr('已武装 Turbo（仅下条消息）') : summary}</span><ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </Button>
        }>
        <div className="flex flex-col divide-y divide-border-subtle">
          <div className="flex items-center justify-between gap-2 px-3 py-2"><span className="text-ui font-semibold text-content">{tr('原生权限模式')}</span>{caption && <span className="text-caption text-content-tertiary">{caption}</span>}</div>
          {!permControls.length ? <div className="px-3 py-3 text-caption text-content-secondary">{tr('当前原生会话尚未提供可切换选项。')}</div> : permControls.map((c) => {
            const cur = c.id === 'mode' && pendingTurbo ? 'turbo' : settings[c.id], live = actualId(c)
            return (
              <div key={c.id} className="flex flex-col gap-1.5 p-2.5">
                <div className="flex items-center justify-between gap-2"><span className="text-caption font-medium text-content-secondary">{axisLabel(c)}</span>{live && <Lozenge tone="neutral">{optionLabel(c, live, controls) || live}</Lozenge>}</div>
                <div className="flex flex-col gap-0.5" role="radiogroup" aria-label={axisLabel(c)}>
                  <button type="button" role="radio" aria-checked={cur === undefined} onClick={() => pick(c, undefined)} className={cn('flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer hover:bg-hover', cur === undefined && 'bg-selected text-accent font-medium')}><span>{tr('沿用原生会话')}</span>{cur === undefined && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}</button>
                  {c.options.map((opt) => {
                    const active = cur === opt.id, turboBlocked = c.id === 'mode' && opt.id === 'turbo' && !nodeOnline
                    return (
                      <button key={opt.id || '__reset'} type="button" role="radio" aria-checked={active} disabled={turboBlocked} onClick={() => pick(c, opt.id)}
                        className={cn('flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50', active && (opt.risky || opt.id === 'turbo' ? 'bg-status-danger-bg text-status-danger-fg font-medium' : 'bg-selected text-accent font-medium'))}>
                        <span className="min-w-0 flex-1"><span className="flex items-center gap-1.5"><span>{opt.label}</span>{(opt.risky || opt.id === 'turbo') && <AlertTriangle className="h-3.5 w-3.5 text-status-warning-fg" aria-hidden="true" />}</span>{opt.description && <span className="block text-caption text-content-secondary">{opt.description}</span>}{turboBlocked && <span className="block text-caption text-status-danger-fg">{tr('节点离线时禁止排队 Turbo 消息')}</span>}</span>
                        {active && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      </button>
                    )
                  })}
                </div>
                {(c.sticky || (c.warning && !c.requiresConfirm)) && confirm?.control.id !== c.id && <p className="m-0 rounded-control bg-status-warning-bg px-2.5 py-1.5 text-caption text-status-warning-fg">{c.warning || tr('此选项可能会被原生端持久化保存。')}</p>}
              </div>
            )
          })}
          {confirm && (
            <div role="alert" className="flex flex-col gap-2 bg-status-danger-bg p-3 text-caption text-status-danger-fg">
              <div className="font-semibold">{confirm.label}</div><div>{confirm.warning}</div>
              <div className="flex items-center justify-end gap-2">
                <Button size="sm" onClick={() => setConfirm(null)}>{tr('取消')}</Button>
                <Button size="sm" variant="danger" onClick={() => { const t = confirm; setConfirm(null); if (t.isTurbo) { onArmTurbo(); setOpen(false) } else { onChangeControl(t.control, t.optId); setOpen(false) } }}>{confirm.isTurbo ? tr('确认武装 Turbo（仅下条消息生效）') : tr('确认应用')}</Button>
              </div>
            </div>
          )}
        </div>
      </Popover>
      {pendingTurbo && <Button size="icon" variant="danger" aria-label={tr('解除 Turbo')} title={tr('解除 Turbo')} onClick={onDisarmTurbo} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"><X className="h-3.5 w-3.5" aria-hidden="true" /></Button>}
    </div>
  )
}
