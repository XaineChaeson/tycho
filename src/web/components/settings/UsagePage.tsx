import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Gauge, Monitor, RefreshCw } from 'lucide-react'
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import type { QuotaEntry, Usage } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { dedupeQuotaEntries, extractQuotaMeters, formatQuotaUpdated } from '../../lib/quota.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectLabel, formatProjectNameById } from '../../lib/ui-helpers.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, EmptyState, ErrorState, FilterBar, KpiStrip, Lozenge, MeterBar, PageHeader,
  SegmentedControl, Select, Skeleton, SkeletonCard, SkeletonTable, StatusDot, Tooltip, cn, toast,
  type SelectOption, type StatusTone,
} from '../ui/index.ts'
import type { UsageDayPoint } from './UsageChart.tsx'

const UsageChart = lazy(() => import('./UsageChart.tsx').then((m) => ({ default: m.UsageChart })))

type UsageReply = { tz: string; summary: Usage; byRoute: Usage[]; byDay: UsageDayPoint[] }
type RangeKey = '7' | '30' | '0'

const fmtUsd = (cost: number) => (cost > 0 && cost < 0.01 ? `US$${cost.toFixed(4)}` : `US$${cost.toFixed(2)}`)

const statusBadgeTone = (s?: string): StatusTone =>
  s === 'confirmed' ? 'success' : s === 'quota_only' ? 'info' : s === 'signed_out' ? 'warning' : 'neutral'

export function UsagePage() {
  const { tr, fmtDate, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const [rangeKey, setRangeKey] = useState<RangeKey>('7')
  const [proj, setProj] = useState('')
  const [node, setNode] = useState('')
  const [drv, setDrv] = useState('')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const days = Number(rangeKey) as 7 | 30 | 0
  const range = useMemo(() => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    if (!days) return { tz }
    const now = new Date()
    return {
      from: new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1), 0, 0, 0, 0).getTime(),
      to: now.getTime(),
      tz,
    }
  }, [days])

  const quotaQ = useQuery({
    queryKey: ['quota'],
    queryFn: () => api<{ items?: QuotaEntry[] }>('/api/quota'),
  })

  const usageQ = useQuery({
    queryKey: ['usage', days, proj, node, drv, range.tz],
    queryFn: () => {
      const q = new URLSearchParams({ tz: range.tz })
      if (range.from) q.set('from', String(range.from))
      if (range.to) q.set('to', String(range.to))
      if (proj) q.set('project', proj)
      if (node) q.set('node', node)
      if (drv) q.set('driver', drv)
      return api<UsageReply>(`/api/usage?${q}`)
    },
  })

  const fmtNum = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const fmtCompact = useMemo(
    () => new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }),
    [lang],
  )

  const quotaCards = useMemo(
    () => dedupeQuotaEntries(quotaQ.data?.items ?? [], state.nodes),
    [quotaQ.data?.items, state.nodes],
  )

  const routes = useMemo(
    () => (usageQ.data?.byRoute ?? []).filter((r) => (!node || r.node === node) && (!drv || r.driver === drv)),
    [usageQ.data?.byRoute, node, drv],
  )

  const allDrivers = useMemo(() => {
    const map = new Map<string, string>()
    for (const n of state.nodes) {
      for (const d of n.drivers) {
        if (!map.has(d.id) || (map.get(d.id) === d.id && d.label)) {
          map.set(d.id, d.label || d.id)
        }
      }
    }
    return [...map.entries()].map(([id, label]) => ({ value: id, label }))
  }, [state.nodes])

  const projectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: tr('全部项目') },
      ...state.projects
        .filter((p) => !p.archived)
        .map((p) => ({ value: p.id, label: formatProjectLabel(p, state.projects) })),
    ],
    [state.projects, tr],
  )

  const nodeOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: tr('全部机器') },
      ...state.nodes.map((n) => ({
        value: n.id,
        label: n.name,
        statusDot: (n.online ? 'online' : 'offline') as 'online' | 'offline',
      })),
    ],
    [state.nodes, tr],
  )

  const driverOptions = useMemo<SelectOption[]>(
    () => [{ value: '', label: tr('全部工具') }, ...allDrivers],
    [allDrivers, tr],
  )

  const daysData = usageQ.data?.byDay ?? []
  const sum = usageQ.data?.summary
  const hasFilters = Boolean(proj || node || drv)

  const columns: DataColumn<Usage>[] = useMemo(
    () => [
      {
        id: 'project',
        header: tr('项目'),
        accessorFn: (r) => formatProjectNameById(r.project, state.projects, tr('已归档项目')),
        cell: ({ getValue }) => {
          const name = String(getValue())
          return (
            <span title={name} className="block max-w-[220px] truncate font-medium text-content">
              {name}
            </span>
          )
        },
      },
      {
        id: 'node',
        header: tr('机器'),
        accessorFn: (r) => state.nodes.find((n) => n.id === r.node)?.name || '—',
        cell: ({ row, getValue }) => {
          const name = String(getValue())
          const m = state.nodes.find((n) => n.id === row.original.node)
          const label = (
            <span title={name} className="block max-w-[155px] truncate">
              {name}
            </span>
          )
          return m ? (
            <StatusDot tone={m.online ? 'online' : 'offline'} label={label} />
          ) : (
            <span title={name} className="block max-w-[155px] truncate text-content-secondary">
              {name}
            </span>
          )
        },
      },
      {
        id: 'driver',
        header: tr('工具'),
        accessorFn: (r) =>
          state.nodes.find((n) => n.id === r.node)?.drivers.find((d) => d.id === r.driver)?.label
          || allDrivers.find((d) => d.value === r.driver)?.label
          || r.driver,
        cell: ({ getValue }) => <Lozenge tone="neutral">{String(getValue())}</Lozenge>,
      },
      {
        id: 'turns',
        header: () => <span className="ml-auto">{tr('回合')}</span>,
        accessorKey: 'turns',
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1.5 tabular">
            <span>{fmtNum.format(row.original.turns)}</span>
            {row.original.failed > 0 && (
              <Lozenge tone="danger">{tr('{0} 轮失败', row.original.failed)}</Lozenge>
            )}
          </div>
        ),
      },
      {
        id: 'tokens',
        header: () => <span className="ml-auto">{tr('输入 / 输出')}</span>,
        accessorFn: (r) => r.input + r.output,
        cell: ({ row }) => (
          <div className="text-right tabular">
            {row.original.billed
              ? `${fmtNum.format(row.original.input)} / ${fmtNum.format(row.original.output)}`
              : '—'}
          </div>
        ),
      },
      {
        id: 'cached',
        header: () => <span className="ml-auto">{tr('缓存')}</span>,
        accessorKey: 'cached',
        cell: ({ row }) => (
          <div className="text-right text-content-secondary tabular">
            {row.original.cached ? fmtNum.format(row.original.cached) : '—'}
          </div>
        ),
      },
      {
        id: 'cost',
        header: () => <span className="ml-auto">{tr('费用')}</span>,
        accessorKey: 'cost',
        cell: ({ row }) => (
          <div className="whitespace-nowrap text-right tabular">
            {row.original.cost ? fmtUsd(row.original.cost) : '—'}
          </div>
        ),
      },
      {
        id: 'duration',
        header: () => <span className="ml-auto whitespace-nowrap">{tr('平均耗时')}</span>,
        accessorFn: (r) => (r.durations ? r.duration / r.durations : 0),
        cell: ({ row }) => (
          <div className="whitespace-nowrap text-right text-content-secondary tabular">
            {row.original.durations ? `${(row.original.duration / row.original.durations / 1000).toFixed(1)}s` : '—'}
          </div>
        ),
      },
    ],
    [tr, state.projects, state.nodes, allDrivers, fmtNum],
  )

  const refreshQuota = async () => {
    setBusy(true)
    try {
      const r = await api<{ failed?: Array<{ error: string }> }>('/api/quota/refresh', {})
      toast(
        r?.failed?.length
          ? { title: `${tr('刷新失败')}: ${r.failed.map((f) => f.error).join('; ')}`, tone: 'warning' }
          : { title: tr('额度已刷新'), tone: 'success' },
      )
      await qc.invalidateQueries({ queryKey: ['quota'] })
    } catch (e) {
      toast(e as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('用量')}
        subtitle={tr('仅统计原生工具报告的数据。未报告用量的回合不计入令牌总数。')}
        actions={
          <Button size="sm" disabled={busy} onClick={() => void refreshQuota()}>
            <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
            <span>{tr('刷新额度')}</span>
          </Button>
        }
      />

      {quotaQ.isLoading ? (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
          <SkeletonCard rows={2} />
          <SkeletonCard rows={2} />
        </div>
      ) : quotaQ.error ? (
        <ErrorState message={(quotaQ.error as Error).message} onRetry={() => void quotaQ.refetch()} />
      ) : !quotaCards.length ? (
        <EmptyState icon={<Gauge className="h-5 w-5" />} title={tr('未检测到可用额度')} />
      ) : (
        <div className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-2">
          {quotaCards.map((card) => {
            const q = card.winner
            const { meters, notes } = extractQuotaMeters(q.usage, tr, fmtDate, {
              now,
              lang,
              compact: false,
            })
            const updatedLabel = q.updatedAt
              ? formatQuotaUpdated(q.updatedAt, { now, lang, fmtDateFn: fmtDate })
              : undefined
            const title = card.identified
              ? [q.label || q.driver, q.account].filter(Boolean).join(' · ')
              : [q.nodeName, q.label || q.driver].filter(Boolean).join(' · ')
            const visibleMembers = card.members.slice(0, 3)
            const extraMembers = card.members.length - visibleMembers.length

            return (
              <article
                key={card.groupKey}
                className="flex flex-col gap-3.5 rounded-card border border-border bg-card p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-[min(240px,100%)] flex-1 items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-subtle text-content-secondary"
                    >
                      <Gauge className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div title={title} className="truncate font-semibold text-content">
                        {title}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-content-secondary tabular">
                        {card.members.length > 1 ? (
                          <>
                            {visibleMembers.map((m) => (
                              <StatusDot
                                key={m.node}
                                tone={m.online ? 'online' : 'offline'}
                                label={m.nodeName}
                              />
                            ))}
                            {extraMembers > 0 && (
                              <span className="text-content-tertiary">+{extraMembers}</span>
                            )}
                            {updatedLabel && (
                              updatedLabel.exact ? (
                                <Tooltip content={updatedLabel.exact}>
                                  <span className="whitespace-nowrap text-content-tertiary tabular">
                                    {updatedLabel.text}
                                  </span>
                                </Tooltip>
                              ) : (
                                <span className="whitespace-nowrap text-content-tertiary tabular">
                                  {updatedLabel.text}
                                </span>
                              )
                            )}
                          </>
                        ) : (
                          <>
                            <StatusDot tone={q.online ? 'online' : 'offline'} label={q.nodeName} />
                            {updatedLabel && (
                              updatedLabel.exact ? (
                                <Tooltip content={updatedLabel.exact}>
                                  <span className="whitespace-nowrap text-content-tertiary tabular">
                                    {updatedLabel.text}
                                  </span>
                                </Tooltip>
                              ) : (
                                <span className="whitespace-nowrap text-content-tertiary tabular">
                                  {updatedLabel.text}
                                </span>
                              )
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {q.plan && <Lozenge tone="info">{q.plan}</Lozenge>}
                    {card.members.length > 1 && (
                      <Tooltip
                        content={
                          <div className="flex flex-col gap-1">
                            <div className="font-medium text-content">{tr('共享此账号额度的机器')}</div>
                            {card.members.map((m) => (
                              <div key={m.node} className="flex items-center justify-between gap-3 tabular">
                                <StatusDot tone={m.online ? 'online' : 'offline'} label={m.nodeName} />
                                {m.updatedAt && (
                                  <span className="text-content-tertiary tabular">{fmtDate(m.updatedAt)}</span>
                                )}
                              </div>
                            ))}
                          </div>
                        }
                      >
                        <button
                          type="button"
                          className="inline-flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center rounded-lozenge focus-visible:outline-2 focus-visible:outline-focus cursor-pointer"
                        >
                          <Lozenge tone="neutral" className="tabular">
                            <Monitor className="h-3 w-3" aria-hidden="true" />
                            <span>{tr('{0} 台机器共享', card.members.length)}</span>
                          </Lozenge>
                        </button>
                      </Tooltip>
                    )}
                    {q.status && (
                      <Lozenge tone={statusBadgeTone(q.status)}>
                        {q.status === 'confirmed'
                          ? tr('已登录')
                          : q.status === 'quota_only'
                            ? tr('仅额度')
                            : q.status === 'signed_out'
                              ? tr('尚未登录')
                              : tr('状态未知')}
                      </Lozenge>
                    )}
                  </div>
                </div>

                {meters.length > 0 && (
                  <div className="flex flex-col gap-3">
                    {meters.map((m) => (
                      <MeterBar
                        key={`${m.label}:${m.displayText}`}
                        value={m.pct}
                        tone="auto"
                        label={m.label}
                        caption={
                          <span className="inline-flex flex-wrap items-baseline gap-1.5">
                            <span
                              className={cn(
                                'font-semibold',
                                m.remainingPct <= 10
                                  ? 'text-status-danger-fg'
                                  : m.remainingPct <= 25
                                    ? 'text-status-warning-fg'
                                    : 'text-content',
                              )}
                            >
                              {m.displayText}
                            </span>
                            {m.resetText && (
                              m.resetExact ? (
                                <Tooltip content={m.resetExact}>
                                  <span className="font-normal text-content-tertiary">{m.resetText}</span>
                                </Tooltip>
                              ) : (
                                <span className="font-normal text-content-tertiary">{m.resetText}</span>
                              )
                            )}
                          </span>
                        }
                      />
                    ))}
                  </div>
                )}

                {notes.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-2.5">
                    {notes.map((n) => (
                      <span
                        key={n}
                        className="inline-flex items-center rounded-lozenge border border-border-subtle bg-subtle px-2 py-0.5 text-caption text-content-secondary"
                      >
                        {n}
                      </span>
                    ))}
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}

      <FilterBar
        ariaLabel={tr('用量')}
        hasActiveFilters={hasFilters}
        onReset={() => {
          setProj('')
          setNode('')
          setDrv('')
        }}
      >
        <SegmentedControl<RangeKey>
          size="sm"
          ariaLabel={tr('用量')}
          value={rangeKey}
          onValueChange={setRangeKey}
          options={[
            { value: '7', label: tr('最近 7 天') },
            { value: '30', label: tr('最近 30 天') },
            { value: '0', label: tr('全部时间') },
          ]}
        />
        <div className="w-full sm:w-[180px]">
          <Select
            size="sm"
            ariaLabel={tr('项目')}
            value={proj}
            onValueChange={setProj}
            options={projectOptions}
          />
        </div>
        <div className="w-full sm:w-[170px]">
          <Select
            size="sm"
            ariaLabel={tr('机器')}
            value={node}
            onValueChange={setNode}
            options={nodeOptions}
          />
        </div>
        <div className="w-full sm:w-[150px]">
          <Select
            size="sm"
            ariaLabel={tr('工具')}
            value={drv}
            onValueChange={setDrv}
            options={driverOptions}
          />
        </div>
      </FilterBar>

      {usageQ.isLoading ? (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Skeleton className="h-20 rounded-card" />
            <Skeleton className="h-20 rounded-card" />
            <Skeleton className="h-20 rounded-card" />
            <Skeleton className="h-20 rounded-card" />
          </div>
          <SkeletonTable rows={4} cols={6} />
        </div>
      ) : usageQ.error ? (
        <ErrorState message={(usageQ.error as Error).message} onRetry={() => void usageQ.refetch()} />
      ) : (
        <>
          {sum && (
            <KpiStrip
              columns={4}
              items={[
                {
                  label: tr('总回合'),
                  value: fmtNum.format(sum.turns),
                  hint: sum.failed > 0 ? tr('{0} 轮失败', sum.failed) : tr('全部成功'),
                  tone: sum.failed > 0 ? 'danger' : 'neutral',
                },
                {
                  label: tr('输入 / 输出令牌'),
                  value: sum.billed ? `${fmtCompact.format(sum.input)} / ${fmtCompact.format(sum.output)}` : '—',
                  hint: sum.billed ? `${fmtNum.format(sum.input)} / ${fmtNum.format(sum.output)}` : undefined,
                },
                {
                  label: tr('缓存命中令牌'),
                  value: sum.cached ? fmtCompact.format(sum.cached) : '—',
                  hint:
                    sum.cached && sum.input > 0
                      ? `${Math.round((sum.cached / (sum.input + sum.cached)) * 100)}%`
                      : undefined,
                },
                {
                  label: tr('估算费用'),
                  value: sum.cost ? fmtUsd(sum.cost) : tr('由订阅涵盖'),
                },
              ]}
            />
          )}

          {daysData.length > 0 && (
            <Suspense fallback={<Skeleton className="h-[296px] w-full rounded-card" />}>
              <UsageChart days={daysData} tz={usageQ.data?.tz} />
            </Suspense>
          )}

          <DataTable data={routes} columns={columns} emptyText={tr('还没有原生回合记录。')} />
        </>
      )}
    </div>
  )
}
