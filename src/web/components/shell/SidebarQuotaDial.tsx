import { Tooltip as BaseTooltip } from '@base-ui/react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, Monitor } from 'lucide-react'
import { useMemo } from 'react'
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
import { Lozenge, cn } from '../ui/primitives.tsx'

const DIAL_RADIUS = 8.5
const DIAL_CIRCUMFERENCE = 2 * Math.PI * DIAL_RADIUS
const MAX_VISIBLE_ROWS = 3

type DialTone = 'accent' | 'warning' | 'danger'

type QuotaDialItem = {
  card: DeduplicatedQuotaCard
  meters: QuotaMeterRow[]
  notes: string[]
  primaryUsedPct: number | null
  windowBadge?: string
}

function toneForUsedPct(usedPct: number): DialTone {
  if (usedPct >= 90) return 'danger'
  if (usedPct >= 75) return 'warning'
  return 'accent'
}

function strokeForTone(tone: DialTone): string {
  if (tone === 'danger') return 'var(--status-danger-fg)'
  if (tone === 'warning') return 'var(--status-warning-fg)'
  return 'var(--accent)'
}

function usedPctOf(meter: QuotaMeterRow): number {
  return Math.max(0, Math.min(100, Math.round(100 - meter.remainingPct)))
}

function maskAccountEmail(value?: string): string {
  const raw = (value ?? '').trim()
  if (!raw || raw.includes('***')) return raw
  const at = raw.indexOf('@')
  if (at <= 0 || at === raw.length - 1) return raw
  const local = raw.slice(0, at)
  const domain = raw.slice(at + 1)
  const dot = domain.lastIndexOf('.')
  const tld = dot > 0 ? domain.slice(dot) : ''
  return `${local}@${domain[0]}***${tld}`
}

function shortWindowTag(label: string, tr: ReturnType<typeof useLocale>['tr']): string {
  const token = label.split('·').at(-1)?.trim() || label.trim()
  if (token === '7d') return tr('周')
  if (token === '1d') return tr('日')
  return token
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

function QuotaDialRing({ usedPct, tone }: { usedPct: number; tone: DialTone }) {
  const clamped = Math.max(0, Math.min(100, usedPct))
  const dashOffset = DIAL_CIRCUMFERENCE * (1 - clamped / 100)
  return (
    <svg
      viewBox="0 0 24 24"
      width={22}
      height={22}
      aria-hidden="true"
      className="h-[22px] w-[22px] shrink-0"
    >
      <circle
        cx="12"
        cy="12"
        r={DIAL_RADIUS}
        fill="none"
        stroke="var(--stroke-default)"
        strokeWidth="2.5"
      />
      <circle
        cx="12"
        cy="12"
        r={DIAL_RADIUS}
        fill="none"
        stroke={strokeForTone(tone)}
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={DIAL_CIRCUMFERENCE}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 12 12)"
        style={{ opacity: clamped > 0 ? 1 : 0 }}
        className="transition-[stroke-dashoffset,stroke,opacity] duration-[var(--duration-normal)] ease-ui"
      />
    </svg>
  )
}

export function SidebarQuotaDial({ onNavigate }: { onNavigate?: () => void }) {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()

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
      const { meters, notes } = extractQuotaMeters(card.winner.usage, tr, fmtDate)
      if (!meters.length && !notes.length) continue
      const primary = meters[0]
      const secondary = meters[1]
      const primaryUsedPct = primary ? usedPctOf(primary) : null
      const primaryTag = primary ? shortWindowTag(primary.label, tr) : ''
      const secondaryTag = secondary ? shortWindowTag(secondary.label, tr) : ''
      const windowBadge = secondary ? primaryTag || secondaryTag || undefined : undefined
      out.push({
        card,
        meters,
        notes,
        primaryUsedPct,
        windowBadge,
      })
    }
    return out
  }, [quotaQ.data?.items, state.nodes, tr, fmtDate])

  if (!rows.length) return null

  const visibleRows = rows.slice(0, MAX_VISIBLE_ROWS)
  const hiddenCount = rows.length - visibleRows.length

  const openUsage = () => {
    navigateSettings('usage')
    onNavigate?.()
  }

  return (
    <section
      data-testid="sidebar-quota-dial"
      aria-label={tr('额度消耗')}
      className="group/quota mb-1 flex min-w-0 max-w-full flex-col gap-1 overflow-hidden rounded-card border border-border-subtle bg-card px-2.5 py-2"
    >
      <button
        type="button"
        onClick={openUsage}
        aria-label={`${tr('额度消耗')} · ${tr('查看用量')}`}
        className="flex min-h-[22px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full min-w-0 items-center justify-between gap-2 rounded-lozenge px-0.5 text-caption text-content-secondary transition-[color] duration-[var(--duration-fast)] ease-ui hover:text-content cursor-pointer"
      >
        <span className="truncate font-medium text-content-secondary">{tr('额度消耗')}</span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-micro font-medium text-content-tertiary transition-[color] duration-[var(--duration-fast)] ease-ui group-hover/quota:text-accent">
          <span>{tr('用量')}</span>
          <ArrowRight
            aria-hidden="true"
            className="h-3 w-3 transition-transform duration-[var(--duration-fast)] ease-ui group-hover/quota:translate-x-0.5"
          />
        </span>
      </button>

      <BaseTooltip.Provider delay={150}>
        <div className="flex min-w-0 flex-col gap-0.5">
          {visibleRows.map((item) => {
            const q = item.card.winner
            const harness = q.label || q.driver
            const masked = maskAccountEmail(q.account)
            const usedPct = item.primaryUsedPct ?? 0
            const tone: DialTone = item.primaryUsedPct !== null ? toneForUsedPct(usedPct) : 'accent'
            const metricLabel = item.primaryUsedPct !== null ? `${usedPct}%` : '∞'
            const ariaLabel =
              item.primaryUsedPct !== null
                ? `${tr('额度消耗')} · ${tr('{0} 已用 {1}%', harness, usedPct)}`
                : `${tr('额度消耗')} · ${harness} · ${item.notes[0] ?? tr('额度详情')}`
            const extraNotes = item.notes.filter(
              (note) => !(q.plan && note.includes(q.plan)),
            )

            return (
              <BaseTooltip.Root key={item.card.groupKey}>
                <BaseTooltip.Trigger
                  render={
                    <button
                      type="button"
                      data-testid="quota-dial-row"
                      data-quota-group={item.card.groupKey}
                      onClick={openUsage}
                      aria-label={ariaLabel}
                      className="flex min-h-[30px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full min-w-0 items-center gap-2 rounded-control px-1 py-0.5 text-left transition-[background-color,color] duration-[var(--duration-fast)] ease-ui hover:bg-hover active:bg-active cursor-pointer"
                    >
                      <QuotaDialRing usedPct={usedPct} tone={tone} />
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="min-w-0 truncate text-caption font-medium text-content">
                          {harness}
                        </span>
                        {item.windowBadge && (
                          <span className="inline-flex shrink-0 items-center rounded-chip border border-border-subtle bg-subtle px-1 py-0 text-micro leading-[16px] font-medium text-content-tertiary tabular">
                            {item.windowBadge}
                          </span>
                        )}
                      </span>
                      <span
                        className={cn(
                          'shrink-0 whitespace-nowrap text-caption tabular',
                          tone === 'danger'
                            ? 'font-semibold text-status-danger-fg'
                            : tone === 'warning'
                              ? 'font-semibold text-status-warning-fg'
                              : 'font-medium text-content-secondary',
                        )}
                      >
                        {metricLabel}
                      </span>
                    </button>
                  }
                />
                <BaseTooltip.Portal>
                  <BaseTooltip.Positioner
                    side="right"
                    align="end"
                    sideOffset={10}
                    collisionPadding={8}
                    className="z-[var(--z-popover)]"
                  >
                    <BaseTooltip.Popup
                      data-testid="quota-dial-tooltip"
                      className="w-[min(272px,calc(100vw-24px))] rounded-panel border border-border bg-panel p-3 text-caption text-content shadow-popover outline-none"
                    >
                      <div className="flex flex-col gap-2.5">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-ui font-semibold text-content">
                              {harness}
                            </span>
                            {q.plan && <Lozenge tone="info">{q.plan}</Lozenge>}
                          </div>
                          {masked && (
                            <span className="truncate text-caption text-content-secondary">
                              {masked}
                            </span>
                          )}
                          {item.card.sharedNodes.length > 1 && (
                            <span className="inline-flex items-center gap-1 text-micro text-content-tertiary tabular">
                              <Monitor className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span>{tr('{0} 台机器共享', item.card.sharedNodes.length)}</span>
                            </span>
                          )}
                        </div>

                        {item.meters.length > 0 && (
                          <div className="flex flex-col gap-2 border-t border-border-subtle pt-2">
                            {item.meters.map((meter) => {
                              const mUsed = usedPctOf(meter)
                              const mTone = toneForUsedPct(mUsed)
                              return (
                                <div key={`${meter.label}:${meter.remainingPct}`} className="flex flex-col gap-0.5">
                                  <MeterBar
                                    value={mUsed}
                                    min={0}
                                    max={100}
                                    tone={mTone}
                                    label={meter.label}
                                    caption={
                                      <span
                                        className={cn(
                                          'font-semibold tabular',
                                          mTone === 'danger'
                                            ? 'text-status-danger-fg'
                                            : mTone === 'warning'
                                              ? 'text-status-warning-fg'
                                              : 'text-content',
                                        )}
                                      >
                                        {tr('已用 {0}%', mUsed)}
                                      </span>
                                    }
                                  />
                                  {meter.resetText && (
                                    <span className="text-micro text-content-tertiary tabular">
                                      {meter.resetText}
                                    </span>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}

                        {extraNotes.length > 0 && (
                          <div className="flex flex-wrap gap-1 border-t border-border-subtle pt-2">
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
                      </div>
                    </BaseTooltip.Popup>
                  </BaseTooltip.Positioner>
                </BaseTooltip.Portal>
              </BaseTooltip.Root>
            )
          })}
        </div>
      </BaseTooltip.Provider>

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={openUsage}
          className="flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center justify-center rounded-control text-micro font-medium text-content-tertiary tabular transition-[background-color,color] duration-[var(--duration-fast)] ease-ui hover:bg-hover hover:text-content cursor-pointer"
        >
          +{hiddenCount} {tr('更多账号')}
        </button>
      )}
    </section>
  )
}
