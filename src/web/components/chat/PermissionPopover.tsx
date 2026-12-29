import { AlertTriangle, Check, ChevronDown, Shield, X, Zap } from 'lucide-react'
import { useState } from 'react'
import type { Control, Driver } from '../../../contracts/api.ts'
import { actualId, isPermissionControl, optionLabel } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { AlertDialog, Popover } from '../ui/overlays.tsx'
import { Button, Lozenge, cn } from '../ui/primitives.tsx'

type ConfirmState = {
  control: Control
  optId: string
  title: string
  description: string
  confirmLabel: string
  isTurbo: boolean
}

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
  onExitTurbo: () => void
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
  onExitTurbo,
}: PermissionPopoverProps) {
  const { tr, trLabel } = useLocale()
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)

  const permControls = controls.filter(isPermissionControl)
  const isCodex = (driver?.adapter || driver?.id || '').toLowerCase().includes('codex')
  const display = turboActive ? { ...settings, mode: 'turbo' } : settings
  const summary =
    permControls
      .map((c) =>
        display[c.id] === ''
          ? tr('自动 / 沿用原生')
          : optionLabel(c, display[c.id] ?? actualId(c), controls),
      )
      .filter(Boolean)
      .join(' · ') || tr('沿用原生会话')

  const axisLabel = (c: Control) =>
    isCodex && c.id === 'permissions'
      ? tr('文件与执行范围')
      : isCodex && c.id === 'approvalPolicy'
        ? tr('命令审批')
        : trLabel(c.id, c.label)

  const pick = (c: Control, optId: string | undefined) => {
    if (c.id === 'mode' && optId === 'turbo') {
      if (!nodeOnline || turboActive) return
      setOpen(false)
      setConfirm({
        control: c,
        optId: 'turbo',
        title: tr('开启会话级 Turbo 模式？'),
        description: tr(
          '开启后，当前会话后续回合将跳过大多数文件编辑与命令执行确认，直到你点击 × 退出或切回 Default。不会继承到新对话、项目默认设置或定时任务。',
        ),
        confirmLabel: tr('确认开启 Turbo'),
        isTurbo: true,
      })
      return
    }

    if (optId !== undefined && optId !== '') {
      const opt = c.options.find((o) => o.id === optId)
      const cur = c.id === 'mode' && turboActive ? 'turbo' : settings[c.id]
      if (optId !== cur && (c.requiresConfirm || opt?.risky)) {
        setOpen(false)
        setConfirm({
          control: c,
          optId,
          title: opt?.label || optId,
          description:
            c.warning || opt?.description || tr('该选项会放宽原生权限限制，应用前需要确认。'),
          confirmLabel: tr('确认应用'),
          isTurbo: false,
        })
        return
      }
    }

    setOpen(false)
    if (c.id === 'mode' && turboActive && optId === 'default') {
      onExitTurbo()
      return
    }
    onChangeControl(c, optId)
  }

  const popupBody = (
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
          const cur = c.id === 'mode' && turboActive ? 'turbo' : settings[c.id]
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
                            ? 'bg-status-danger-bg text-status-danger-fg font-medium'
                            : 'bg-selected text-accent font-medium'),
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span>{opt.label}</span>
                          {isTurboOpt ? (
                            <Zap className="h-3.5 w-3.5 text-status-danger-fg" aria-hidden="true" />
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
  )

  return (
    <>
      {turboActive ? (
        <div
          role="group"
          aria-label={tr('Turbo 模式已开启')}
          data-testid="turbo-active-pill"
          className="inline-flex max-w-full shrink-0 items-center overflow-hidden whitespace-nowrap rounded-pill border border-status-danger-stroke bg-status-danger-bg text-status-danger-fg"
        >
          <Popover
            open={open}
            onOpenChange={setOpen}
            align="start"
            side="top"
            className="w-[min(92vw,360px)] p-0"
            trigger={
              <button
                type="button"
                disabled={disabled}
                aria-label={tr('Turbo · 本会话持续生效')}
                title={tr('Turbo · 本会话持续生效')}
                className="control permission inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] shrink-0 items-center gap-1.5 whitespace-nowrap pl-2.5 pr-2 text-caption font-semibold text-status-danger-fg hover:bg-status-danger-hover transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
              >
                <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{tr('Turbo · 本会话持续生效')}</span>
              </button>
            }
          >
            {popupBody}
          </Popover>

          <button
            type="button"
            disabled={disabled}
            aria-label={tr('退出 Turbo，切回 Default')}
            title={tr('退出 Turbo，切回 Default')}
            onClick={onExitTurbo}
            className="inline-flex min-h-[var(--control-sm)] min-w-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center whitespace-nowrap border-l border-status-danger-stroke/70 px-1.5 text-status-danger-fg hover:bg-status-danger-hover transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : (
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
              aria-label={tr('权限 · ') + summary}
              title={tr('权限 · ') + summary}
              className="control permission max-w-[150px] xl:max-w-[200px] border border-transparent text-content-secondary hover:border-border hover:text-content"
            >
              <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{summary}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </Button>
          }
        >
          {popupBody}
        </Popover>
      )}

      <AlertDialog
        open={Boolean(confirm)}
        onOpenChange={(next) => {
          if (!next) setConfirm(null)
        }}
        title={confirm?.title ?? ''}
        description={confirm?.description ?? ''}
        confirmLabel={confirm?.confirmLabel ?? tr('确定')}
        danger
        onConfirm={() => {
          const target = confirm
          setConfirm(null)
          if (!target) return
          if (target.isTurbo) onEnableTurbo()
          else onChangeControl(target.control, target.optId)
        }}
      />
    </>
  )
}
