import { Popover as BasePopover } from '@base-ui/react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, Monitor } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Machine } from '../../../contracts/api.ts'
import { loginStatusOf, provider, type QuotaEntry } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import {
  dedupeQuotaEntries,
  extractQuotaMeters,
  type DeduplicatedQuotaCard,
  type QuotaMeterRow,
} from '../../lib/quota.ts'
import { navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { MeterBar } from '../ui/controls.tsx'
import { Button, Lozenge, Tooltip, cn } from '../ui/primitives.tsx'

const MAX_POPOVER_ACCOUNTS = 4
const HOVER_OPEN_DELAY_MS = 100
const HOVER_CLOSE_DELAY_MS = 140

type DialTone = 'accent' | 'warning' | 'danger'

type QuotaDialItem = {
  card: DeduplicatedQuotaCard
  meters: QuotaMeterRow[]
  notes: string[]
  primaryRemainingPct: number | null
}

function toneForRemainingPct(remainingPct: number): DialTone {
  if (remainingPct <= 10) return 'danger'
  if (remainingPct <= 25) return 'warning'
  return 'accent'
}

function strokeForTone(tone: DialTone): string {
  if (tone === 'danger') return 'var(--status-danger-fg)'
  if (tone === 'warning') return 'var(--status-warning-fg)'
  return 'var(--accent)'
}

function toneTextClass(tone: DialTone, normalCls: string): string {
  if (tone === 'danger') return 'font-semibold text-status-danger-fg'
  if (tone === 'warning') return 'font-semibold text-status-warning-fg'
  return normalCls
}

function maskAccountEmail(value?: string): string {
  const raw = (value ?? '').trim()
  if (!raw || raw.includes('***')) return raw
  const at = raw.indexOf('@')
  if (at <= 0 || at === raw.length - 1) return raw
  const domain = raw.slice(at + 1)
  const dot = domain.lastIndexOf('.')
  return `${raw.slice(0, at)}@${domain[0]}***${dot > 0 ? domain.slice(dot) : ''}`
}

function fallbackQuotaFromNodes(nodes: ReadonlyArray<Machine>): QuotaEntry[] {
  const items: QuotaEntry[] = []
  for (const machine of nodes) {
    for (const driver of machine.drivers) {
      items.push({
        node: machine.id,
        nodeName: machine.name,
        online: Boolean(machine.online),
        driver: driver.id,
        adapter: provider(driver),
        label: driver.label,
        status: loginStatusOf(driver),
        account: driver.account,
        identity: driver.identity,
        plan: driver.plan,
        usage: driver.usage,
      })
    }
  }
  return items
}

function QuotaRing({
  remainingPct,
  tone,
  variant,
}: {
  remainingPct: number
  tone: DialTone
  variant: 'trigger' | 'account'
}) {
  const isTrigger = variant === 'trigger'
  const size = isTrigger ? 18 : 22
  const box = isTrigger ? 20 : 24
  const center = box / 2
  const radius = isTrigger ? 7.25 : 8.5
  const strokeWidth = isTrigger ? 2.2 : 2.5
  const circumference = 2 * Math.PI * radius
  const clamped = Math.max(0, Math.min(100, remainingPct))
  const dashOffset = circumference * (1 - clamped / 100)
  const color = strokeForTone(tone)

  return (
    <svg
      viewBox={`0 0 ${box} ${box}`}
      width={size}
      height={size}
      aria-hidden="true"
      className={cn(isTrigger ? 'h-[18px] w-[18px]' : 'h-[22px] w-[22px]', 'shrink-0')}
    >
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="var(--stroke-default)"
        strokeWidth={strokeWidth}
      />
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${center} ${center})`}
        style={{ opacity: clamped > 0 ? 1 : 0 }}
        className="transition-[stroke-dashoffset,stroke,opacity] duration-[var(--duration-normal)] ease-ui"
      />
      {isTrigger && (
        <circle
          cx={center}
          cy={center}
          r={2}
          fill={color}
          className="transition-[fill] duration-[var(--duration-normal)] ease-ui"
        />
      )}
    </svg>
  )
}

export function SidebarQuotaDial({ onNavigate }: { onNavigate?: () => void }) {
  const { tr, lang, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!open) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [open])

  const quotaQ = useQuery({
    queryKey: ['quota'],
    queryFn: () => api<{ items?: QuotaEntry[] }>('/api/quota'),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })

  const rows = useMemo<QuotaDialItem[]>(() => {
    const rawItems = quotaQ.data?.items ?? fallbackQuotaFromNodes(state.nodes)
    const cards = dedupeQuotaEntries(rawItems, state.nodes)
    const out: QuotaDialItem[] = []
    for (const card of cards) {
      const { meters, notes } = extractQuotaMeters(card.winner.usage, tr, fmtDate, {
        now,
        lang,
        compact: true,
      })
      if (!meters.length && !notes.length) continue
      out.push({
        card,
        meters,
        notes,
        primaryRemainingPct: meters[0] ? meters[0].remainingPct : null,
      })
    }
    return out
  }, [quotaQ.data?.items, state.nodes, tr, fmtDate, now, lang])

  if (!rows.length) return null

  const visibleRows = rows.slice(0, MAX_POPOVER_ACCOUNTS)
  const hiddenCount = rows.length - visibleRows.length
  const numericRemaining = rows
    .map((item) => item.primaryRemainingPct)
    .filter((pct): pct is number => pct !== null)
  const lowestRemainingPct = numericRemaining.length ? Math.min(...numericRemaining) : 100
  const lowestTone = toneForRemainingPct(lowestRemainingPct)
  const sep = lang === 'en' ? ', ' : '，'
  const summaryParts = visibleRows.map((item) => {
    const harness = item.card.winner.label || item.card.winner.driver
    return item.primaryRemainingPct !== null
      ? `${harness} ${tr('剩余 {0}%', item.primaryRemainingPct)}`
      : harness
  })
  const triggerAriaLabel = `${tr('账户额度')} · ${summaryParts.join(sep)}`

  const openUsage = () => {
    setOpen(false)
    navigateSettings('usage')
    onNavigate?.()
  }

  return (
    <BasePopover.Root open={open} onOpenChange={setOpen}>
      <BasePopover.Trigger
        openOnHover
        delay={HOVER_OPEN_DELAY_MS}
        closeDelay={HOVER_CLOSE_DELAY_MS}
        render={
          <Button
            variant="ghost"
            size="icon"
            active={open}
            data-testid="sidebar-quota-dial"
            data-quota-tone={lowestTone}
            data-quota-remaining={lowestRemainingPct}
            aria-label={triggerAriaLabel}
            className="p-1 [@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"
          >
            <QuotaRing remainingPct={lowestRemainingPct} tone={lowestTone} variant="trigger" />
          </Button>
        }
      />
      <BasePopover.Portal>
        <BasePopover.Positioner
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          collisionAvoidance={{ side: 'flip', align: 'shift' }}
          className="z-[var(--z-popover)]"
        >
          <BasePopover.Popup
            data-testid="quota-dial-popover"
            className="w-[min(272px,calc(100vw-16px))] max-h-[min(76dvh,520px)] overflow-y-auto rounded-panel border border-border bg-panel p-3 text-caption text-content shadow-popover outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[ending-style]:ease-exit motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100"
          >
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
              <BasePopover.Title className="m-0 text-ui font-semibold text-content">
                {tr('账户额度')}
              </BasePopover.Title>
              <button
                type="button"
                data-testid="quota-dial-view-all"
                onClick={openUsage}
                className="inline-flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1 rounded-control px-1.5 text-caption font-medium text-accent transition-[background-color,color] duration-[var(--duration-fast)] ease-ui hover:bg-hover hover:text-accent-hover cursor-pointer"
              >
                <span>{tr('查看全部')}</span>
                <ArrowRight aria-hidden="true" className="h-3 w-3 shrink-0" />
              </button>
            </div>

            <div className="flex flex-col gap-1.5">
              {visibleRows.map((item, idx) => {
                const q = item.card.winner
                const harness = q.label || q.driver
                const masked = maskAccountEmail(q.account)
                const remainingPct = item.primaryRemainingPct ?? 100
                const tone: DialTone =
                  item.primaryRemainingPct !== null
                    ? toneForRemainingPct(remainingPct)
                    : 'accent'
                const metricLabel =
                  item.primaryRemainingPct !== null
                    ? tr('剩余 {0}%', item.primaryRemainingPct)
                    : '∞'
                const extraNotes = item.notes.filter(
                  (note) => !(q.plan && note.includes(q.plan)),
                )

                return (
                  <div
                    key={item.card.groupKey}
                    className={idx > 0 ? 'border-t border-border-subtle pt-1.5' : ''}
                  >
                    <button
                      type="button"
                      data-testid="quota-dial-account"
                      data-quota-group={item.card.groupKey}
                      onClick={openUsage}
                      className="flex w-full min-w-0 flex-col gap-2 rounded-control p-1.5 text-left transition-[background-color] duration-[var(--duration-fast)] ease-ui hover:bg-hover active:bg-active cursor-pointer"
                    >
                      <div className="flex w-full min-w-0 items-start gap-2">
                        <QuotaRing remainingPct={remainingPct} tone={tone} variant="account" />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 truncate text-ui font-semibold text-content">
                              {harness}
                            </span>
                            {q.plan && (
                              <Lozenge tone="info" className="px-1.5 py-0 text-micro">
                                {q.plan}
                              </Lozenge>
                            )}
                          </div>
                          {(masked || item.card.sharedNodes.length > 1) && (
                            <div className="flex flex-wrap items-center gap-1.5 text-micro text-content-secondary">
                              {masked && <span className="min-w-0 truncate">{masked}</span>}
                              {item.card.sharedNodes.length > 1 && (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0 text-micro text-content-secondary tabular">
                                  <Monitor className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                  <span>{tr('{0} 台机器共享', item.card.sharedNodes.length)}</span>
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <span
                          className={cn(
                            'shrink-0 pt-0.5 text-caption whitespace-nowrap tabular',
                            toneTextClass(tone, 'font-medium text-content-secondary'),
                          )}
                        >
                          {metricLabel}
                        </span>
                      </div>

                      {item.meters.length > 0 && (
                        <div className="flex w-full flex-col gap-1.5">
                          {item.meters.map((meter) => {
                            const mTone = toneForRemainingPct(meter.remainingPct)
                            return (
                              <div
                                key={`${meter.label}:${meter.displayText}`}
                                className="flex flex-col gap-0.5"
                              >
                                <MeterBar
                                  value={meter.remainingPct}
                                  min={0}
                                  max={100}
                                  tone="auto"
                                  label={meter.label}
                                  caption={
                                    <span
                                      className={cn(
                                        'tabular',
                                        toneTextClass(mTone, 'font-semibold text-content'),
                                      )}
                                    >
                                      {meter.displayText}
                                    </span>
                                  }
                                />
                                {meter.resetText && (
                                  meter.resetExact ? (
                                    <Tooltip content={meter.resetExact}>
                                      <span className="w-fit text-micro text-content-tertiary tabular">
                                        {meter.resetText}
                                      </span>
                                    </Tooltip>
                                  ) : (
                                    <span className="text-micro text-content-tertiary tabular">
                                      {meter.resetText}
                                    </span>
                                  )
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}

                      {extraNotes.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {extraNotes.map((note) => (
                            <span
                              key={note}
                              className="inline-flex items-center rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-micro text-content-secondary"
                            >
                              {note}
                            </span>
                          ))}
                        </div>
                      )}
                    </button>
                  </div>
                )
              })}
            </div>

            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={openUsage}
                className="mt-2 flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center justify-center rounded-control border-t border-border-subtle pt-2 text-micro font-medium text-content-secondary tabular transition-[background-color,color] duration-[var(--duration-fast)] ease-ui hover:bg-hover hover:text-content cursor-pointer"
              >
                +{hiddenCount} {tr('更多账号')}
              </button>
            )}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
