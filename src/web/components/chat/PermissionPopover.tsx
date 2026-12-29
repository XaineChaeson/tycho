import { AlertTriangle, Check, ChevronDown, Shield, Zap } from 'lucide-react'
import { useState } from 'react'
import type { Control, Driver } from '../../../contracts/api.ts'
import { actualId, isPermissionControl, optionLabel } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Popover } from '../ui/overlays.tsx'
import { Button, Lozenge, cn } from '../ui/primitives.tsx'

export type PermissionPopoverProps = {
  driver?: Driver
  controls: Control[]
  settings: Record<string, string>
  turboActive: boolean
  nodeOnline: boolean
  disabled?: boolean
  caption?: string | null
  onChangeControl: (control: Control, value: string | undefined) => void
  onEnableTurbo: () => void
}

export function PermissionPopover({
  driver,
  controls,
  settings,
  turboActive,
  nodeOnline,
  disabled,
  caption,
  onChangeControl,
  onEnableTurbo,
}: PermissionPopoverProps) {
  const { tr, trLabel } = useLocale()
  const [open, setOpen] = useState(false)

  const permControls = controls.filter(isPermissionControl)
  const isCodex = (driver?.adapter || driver?.id || '').toLowerCase().includes('codex')
  const modeCtrl = permControls.find((c) => c.id === 'mode')

  const effectiveVal = (c: Control): string | undefined => {
    if (c.id === 'mode') {
      if (turboActive) return 'turbo'
      const raw = settings[c.id] ?? actualId(c)
      return raw === 'turbo' ? undefined : raw
    }
    return settings[c.id] ?? actualId(c)
  }

  const activeMode = turboActive ? 'turbo' : modeCtrl ? effectiveVal(modeCtrl) : undefined
  const summary =
    permControls
      .map((c) =>
        settings[c.id] === ''
          ? tr('自动 / 沿用原生')
          : optionLabel(c, effectiveVal(c), controls),
      )
      .filter(Boolean)
      .join(' · ') || tr('沿用原生会话')
  const triggerLabel = turboActive ? 'Turbo' : summary

  const axisLabel = (c: Control) =>
    isCodex && c.id === 'permissions'
      ? tr('文件与执行范围')
      : isCodex && c.id === 'approvalPolicy'
        ? tr('命令审批')
        : trLabel(c.id, c.label)

  const pick = (c: Control, optId: string | undefined) => {
    if (c.id === 'mode' && optId === 'turbo') {
      if (!nodeOnline) return
      setOpen(false)
      if (!turboActive) onEnableTurbo()
      return
    }
    setOpen(false)
    onChangeControl(c, optId)
  }

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      side="top"
      className="w-[min(92vw,360px)] p-0"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid="permission-trigger"
          data-mode={activeMode || undefined}
          aria-label={tr('权限 · ') + triggerLabel}
          title={tr('权限 · ') + triggerLabel}
          className={cn(
            'control permission max-w-[150px] xl:max-w-[200px] border border-transparent',
            turboActive
              ? 'text-status-warning-fg hover:border-border hover:bg-hover hover:text-status-warning-fg'
              : 'text-content-secondary hover:border-border hover:text-content',
          )}
        >
          {turboActive ? (
            <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">{triggerLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
        </Button>
      }
    >
      <div className="flex flex-col divide-y divide-border-subtle">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <span className="text-ui font-semibold text-content">{tr('原生权限模式')}</span>
          {caption && <span className="text-caption text-content-tertiary">{caption}</span>}
        </div>

        {!permControls.length ? (
          <div className="px-3 py-3 text-caption text-content-secondary">
            {tr('当前原生会话尚未提供可切换选项。')}
          </div>
        ) : (
          permControls.map((c) => {
            const cur =
              c.id === 'mode'
                ? turboActive
                  ? 'turbo'
                  : settings[c.id] === 'turbo'
                    ? undefined
                    : settings[c.id]
                : settings[c.id]
            const live = actualId(c)
            return (
              <div key={c.id} className="flex flex-col gap-1.5 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-content-secondary">{axisLabel(c)}</span>
                  {live && <Lozenge tone="neutral">{optionLabel(c, live, controls) || live}</Lozenge>}
                </div>

                <div className="flex flex-col gap-0.5" role="radiogroup" aria-label={axisLabel(c)}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={cur === undefined}
                    onClick={() => pick(c, undefined)}
                    className={cn(
                      'flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer hover:bg-hover',
                      cur === undefined && 'bg-selected text-accent font-medium',
                    )}
                  >
                    <span>{tr('沿用原生会话')}</span>
                    {cur === undefined && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  </button>

                  {c.options.map((opt) => {
                    const isTurboOpt = c.id === 'mode' && opt.id === 'turbo'
                    const active = cur === opt.id
                    const turboBlocked = isTurboOpt && !nodeOnline
                    const optDesc = isTurboOpt
                      ? tr(
                          '跳过本会话中的大多数权限确认，切回 Default 或新建对话前持续生效（不会继承到定时任务或其他会话）。',
                        )
                      : opt.description
                    return (
                      <button
                        key={opt.id || '__reset'}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={turboBlocked}
                        onClick={() => pick(c, opt.id)}
                        className={cn(
                          'flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50',
                          active &&
                            (opt.risky || isTurboOpt
                              ? 'bg-status-warning-bg text-status-warning-fg font-medium'
                              : 'bg-selected text-accent font-medium'),
                        )}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span>{opt.label}</span>
                            {isTurboOpt ? (
                              <Zap className="h-3.5 w-3.5 text-status-warning-fg" aria-hidden="true" />
                            ) : opt.risky ? (
                              <AlertTriangle
                                className="h-3.5 w-3.5 text-status-warning-fg"
                                aria-hidden="true"
                              />
                            ) : null}
                          </span>
                          {optDesc && (
                            <span className="mt-0.5 block text-caption text-content-secondary">
                              {optDesc}
                            </span>
                          )}
                          {turboBlocked && (
                            <span className="mt-0.5 block text-caption text-status-danger-fg">
                              {tr('节点离线时禁止开启 Turbo 模式')}
                            </span>
                          )}
                        </span>
                        {active && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      </button>
                    )
                  })}
                </div>

                {(c.sticky || (c.warning && !c.requiresConfirm)) && (
                  <p className="m-0 rounded-control bg-status-warning-bg px-2.5 py-1.5 text-caption text-status-warning-fg">
                    {c.warning || tr('此选项可能会被原生端持久化保存。')}
                  </p>
                )}
              </div>
            )
          })
        )}
      </div>
    </Popover>
  )
}
