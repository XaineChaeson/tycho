import { Tooltip as BaseTooltip } from '@base-ui/react'
import { Gauge } from 'lucide-react'
import { useMemo } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { MeterBar } from '../ui/controls.tsx'
import { cn } from '../ui/primitives.tsx'
import { formatCompactTokens, type ContextUsageSnapshot } from './timeline-model.ts'

const RING_RADIUS = 6.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function toneForPct(pct: number): 'accent' | 'warning' | 'danger' {
  if (pct >= 85) return 'danger'
  if (pct >= 65) return 'warning'
  return 'accent'
}

function strokeForTone(tone: 'accent' | 'warning' | 'danger'): string {
  if (tone === 'danger') return 'var(--status-danger-fg)'
  if (tone === 'warning') return 'var(--status-warning-fg)'
  return 'var(--accent)'
}

export function ContextMeter({
  usage,
  className,
}: {
  usage: ContextUsageSnapshot | null
  className?: string
}) {
  const { tr, lang } = useLocale()
  const fmtInt = useMemo(() => new Intl.NumberFormat(lang), [lang])

  if (!usage) return null

  const hasWindow = usage.pct != null && usage.used != null && usage.size != null && usage.size > 0
  const pct = hasWindow ? Math.min(100, Math.max(0, usage.pct!)) : 0
  const pctText = pct > 0 && pct < 1 ? pct.toFixed(1) : String(Math.round(pct))
  const tone = toneForPct(pct)
  const remaining = hasWindow ? Math.max(0, usage.size! - usage.used!) : 0
  const remainingPct = hasWindow ? Math.max(0, Math.round(100 - pct)) : 0
  const totalTokens = usage.sessionTotals
    ? usage.sessionTotals.input + usage.sessionTotals.output
    : (usage.lastTurn ? usage.lastTurn.input + usage.lastTurn.output : 0)

  const usedCompact = hasWindow ? formatCompactTokens(usage.used!) : formatCompactTokens(totalTokens)
  const sizeCompact = hasWindow ? formatCompactTokens(usage.size!) : ''
  const ariaLabel = hasWindow
    ? tr('上下文使用 {0}%（{1} / {2}）', pctText, usedCompact, sizeCompact)
    : `${tr('上下文窗口')} · ${usedCompact}`

  const dashOffset = RING_CIRCUMFERENCE * (1 - pct / 100)

  const pillCls = cn(
    'inline-flex shrink-0 whitespace-nowrap min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border px-2 text-caption font-medium tabular transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer',
    hasWindow && tone === 'danger'
      ? 'border-status-danger-stroke bg-status-danger-bg text-status-danger-fg font-semibold'
      : hasWindow && tone === 'warning'
        ? 'border-status-warning-stroke bg-status-warning-bg text-status-warning-fg'
        : 'border-transparent text-content-secondary hover:border-border hover:bg-hover hover:text-content',
    className,
  )

  return (
    <BaseTooltip.Provider delay={150}>
      <BaseTooltip.Root>
        <BaseTooltip.Trigger
          render={
            <button type="button" data-testid="context-meter" aria-label={ariaLabel} className={pillCls}>
              {hasWindow ? (
                <>
                  <svg
                    viewBox="0 0 18 18"
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  >
                    <circle
                      cx="9"
                      cy="9"
                      r={RING_RADIUS}
                      fill="none"
                      stroke="var(--stroke-default)"
                      strokeWidth="2"
                    />
                    <circle
                      cx="9"
                      cy="9"
                      r={RING_RADIUS}
                      fill="none"
                      stroke={strokeForTone(tone)}
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={dashOffset}
                      transform="rotate(-90 9 9)"
                      className="transition-[stroke-dashoffset,stroke] duration-[var(--duration-normal)] ease-ui"
                    />
                  </svg>
                  <span>{pctText}%</span>
                </>
              ) : (
                <>
                  <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{usedCompact}</span>
                </>
              )}
            </button>
          }
        />
        <BaseTooltip.Portal>
          <BaseTooltip.Positioner side="top" align="end" sideOffset={8} className="z-[var(--z-popover)]">
            <BaseTooltip.Popup className="w-[272px] rounded-panel border border-border bg-panel p-3 text-caption text-content shadow-popover outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:ease-exit motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100">
              <div className="flex flex-col gap-2.5">
                {hasWindow && (
                  <>
                    <MeterBar
                      value={pct}
                      min={0}
                      max={100}
                      tone={tone}
                      label={tr('上下文窗口')}
                      caption={`${pctText}%`}
                    />
                    <div className="flex flex-col gap-1 tabular">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-content-secondary">{tr('已使用')}</span>
                        <span className="font-medium text-content">{fmtInt.format(usage.used!)} tokens</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-content-secondary">{tr('窗口上限')}</span>
                        <span className="text-content">{fmtInt.format(usage.size!)} tokens</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-content-secondary">{tr('剩余空间')}</span>
                        <span className="text-content-secondary">
                          {fmtInt.format(remaining)} ({remainingPct}%)
                        </span>
                      </div>
                    </div>
                  </>
                )}

                {(usage.lastTurn || usage.sessionTotals) && (
                  <div
                    className={cn(
                      'flex flex-col gap-1 text-micro text-content-secondary tabular',
                      hasWindow && 'border-t border-border-subtle pt-2',
                    )}
                  >
                    {usage.lastTurn && (
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-medium text-content-secondary">{tr('最近回合')}</span>
                        <span>
                          {tr('输入')} {formatCompactTokens(usage.lastTurn.input)} · {tr('输出')}{' '}
                          {formatCompactTokens(usage.lastTurn.output)}
                          {usage.lastTurn.cached ? ` · ${tr('缓存')} ${formatCompactTokens(usage.lastTurn.cached)}` : ''}
                        </span>
                      </div>
                    )}
                    {usage.sessionTotals && (
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-medium text-content-secondary">{tr('会话累计')}</span>
                        <span>
                          {tr('{0} 轮', usage.sessionTotals.turns)}
                          {usage.sessionTotals.cost != null && usage.sessionTotals.cost > 0
                            ? ` · $${usage.sessionTotals.cost.toFixed(4)}`
                            : ''}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {hasWindow && pct >= 65 && (
                  <div className="rounded-control border border-status-warning-stroke bg-status-warning-bg px-2 py-1 text-micro text-status-warning-fg">
                    {tr('可使用 /compact 压缩历史上下文')}
                  </div>
                )}
              </div>
            </BaseTooltip.Popup>
          </BaseTooltip.Positioner>
        </BaseTooltip.Portal>
      </BaseTooltip.Root>
    </BaseTooltip.Provider>
  )
}
