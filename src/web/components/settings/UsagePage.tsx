import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Gauge, RefreshCw } from 'lucide-react'
import { Suspense, lazy, useMemo, useState } from 'react'
import type { QuotaEntry, Usage } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, EmptyState, ErrorState, FilterBar, KpiStrip, Lozenge, MeterBar, PageHeader,
  SegmentedControl, Select, Skeleton, SkeletonCard, SkeletonTable, StatusDot, cn, toast,
  type SelectOption, type StatusTone,
} from '../ui/index.ts'
import type { UsageDayPoint } from './UsageChart.tsx'

const UsageChart = lazy(() => import('./UsageChart.tsx').then((m) => ({ default: m.UsageChart })))

type Rec = Record<string, unknown>
type UsageReply = { tz: string; summary: Usage; byRoute: Usage[]; byDay: UsageDayPoint[] }
type MeterRow = { label: string; pct: number; remainingPct: number; displayText: string; resetText?: string }
type RangeKey = '7' | '30' | '0'

const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const fmtUsd = (cost: number) => (cost > 0 && cost < 0.01 ? `US$${cost.toFixed(4)}` : `US$${cost.toFixed(2)}`)
const fmtDur = (m: unknown) =>
  typeof m !== 'number' || !Number.isFinite(m) || m <= 0
    ? ''
    : m % 1440 === 0
      ? `${m / 1440}d`
      : m % 60 === 0
        ? `${m / 60}h`
        : `${Math.round(m)}m`

const statusBadgeTone = (s?: string): StatusTone =>
  s === 'confirmed' ? 'success' : s === 'quota_only' ? 'info' : s === 'signed_out' ? 'warning' : 'neutral'

function extractMeters(
  usage: unknown,
  tr: (k: any, ...a: Array<string | number>) => string,
  fmtDate: (v: number | string) => string,
) {
  const meters: MeterRow[] = []
  const notes: string[] = []
  if (!isObj(usage)) return { meters, notes }

  const fmtReset = (v: unknown) =>
    typeof v === 'number' && v > 0
      ? fmtDate(v > 1e12 ? v : v > 1e9 ? v * 1000 : v)
      : typeof v === 'string' && v.trim()
        ? (Number.isFinite(Date.parse(v)) ? fmtDate(v) : v.trim())
        : ''

  const pushWin = (w: Rec, prefix: string, fb: string) => {
    const rRem =
      typeof w.remainingPercent === 'number'
        ? w.remainingPercent
        : typeof w.remaining_percent === 'number'
          ? w.remaining_percent
          : typeof w.remaining_fraction === 'number'
            ? w.remaining_fraction * 100
            : undefined
    const rUsed =
      typeof w.usedPercent === 'number'
        ? w.usedPercent
        : typeof w.used_percent === 'number'
          ? w.used_percent
          : undefined
    if (rRem === undefined && rUsed === undefined) return
    const rem = Math.max(0, Math.min(100, Math.round(rRem ?? 100 - rUsed!)))
    const rst = fmtReset(w.resetsAt ?? w.resets_at)
    meters.push({
      label: [prefix, fmtDur(w.windowDurationMins ?? w.window_duration_mins) || fb].filter(Boolean).join(' · '),
      pct: rem,
      remainingPct: rem,
      displayText: tr('剩余 {0}%', rem),
      resetText: rst ? tr('重置于 {0}', rst) : undefined,
    })
  }

  const visit = (o: Rec, fb = '') => {
    const name =
      typeof o.limitName === 'string'
        ? o.limitName
        : typeof o.limit_name === 'string'
          ? o.limit_name
          : fb
    const plan = o.planType ?? o.plan_type ?? o.plan
    if (typeof plan === 'string' && plan) notes.push([name, tr('方案 {0}', plan)].filter(Boolean).join(': '))
    if (isObj(o.primary)) pushWin(o.primary, name, '5h')
    if (isObj(o.secondary)) pushWin(o.secondary, name, '7d')
    if (isObj(o.credits)) {
      if (o.credits.unlimited === true) notes.push(tr('无限额度'))
      else if (o.credits.balance != null) notes.push(tr('余额 {0}', String(o.credits.balance)))
    }
    if (!isObj(o.primary) && !isObj(o.secondary)) pushWin(o, name, '')
  }

  const primary = isObj(usage.rateLimits) ? usage.rateLimits : undefined
  const pid = primary && typeof primary.limitId === 'string' ? primary.limitId : undefined
  if (primary) visit(primary)
  if (isObj(usage.rateLimitsByLimitId)) {
    for (const [id, v] of Object.entries(usage.rateLimitsByLimitId)) {
      if (!(id === pid && primary) && isObj(v)) visit(v, id)
    }
  }
  return { meters, notes: [...new Set(notes)] }
}

export function UsagePage() {
  const { tr, fmtDate, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const [rangeKey, setRangeKey] = useState<RangeKey>('7')
  const [proj, setProj] = useState('')
  const [node, setNode] = useState('')
  const [drv, setDrv] = useState('')
  const [busy, setBusy] = useState(false)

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
    queryKey: ['usage', days, proj, range.tz],
    queryFn: () => {
      const q = new URLSearchParams({ tz: range.tz })
      if (range.from) q.set('from', String(range.from))
      if (range.to) q.set('to', String(range.to))
      if (proj) q.set('project', proj)
      return api<UsageReply>(`/api/usage?${q}`)
    },
  })

  const fmtNum = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const fmtCompact = useMemo(
    () => new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }),
    [lang],
  )

  const quotaCards = useMemo(
    () => (quotaQ.data?.items ?? []).filter((q) => q.plan || (q.usage && Object.keys(q.usage).length > 0)),
    [quotaQ.data?.items],
  )

  const routes = useMemo(
    () => (usageQ.data?.byRoute ?? []).filter((r) => (!node || r.node === node) && (!drv || r.driver === drv)),
    [usageQ.data?.byRoute, node, drv],
  )

  const allDrivers = useMemo(
    () => [...new Set(state.nodes.flatMap((n) => n.drivers.map((d) => d.id)))],
    [state.nodes],
  )

  const projectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: tr('全部项目') },
      ...state.projects.filter((p) => !p.archived).map((p) => ({ value: p.id, label: p.name })),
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
    () => [
      { value: '', label: tr('全部工具') },
      ...allDrivers.map((d) => ({ value: d, label: d })),
    ],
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
        accessorFn: (r) => state.projects.find((p) => p.id === r.project)?.name || tr('已归档项目'),
        cell: ({ getValue }) => {
          const name = String(getValue())
          return (
            <span title={name} className="block max-w-[190px] truncate font-medium text-content">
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
          state.nodes.find((n) => n.id === r.node)?.drivers.find((d) => d.id === r.driver)?.label || r.driver,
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
    [tr, state.projects, state.nodes, fmtNum],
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
            <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} aria-hidden="true" />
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
          {quotaCards.map((q) => {
            const { meters, notes } = extractMeters(q.usage, tr, fmtDate)
            return (
              <article
                key={`${q.node}:${q.driver}`}
                className="flex flex-col gap-3.5 rounded-card border border-border bg-card p-4"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-subtle text-content-secondary"
                    >
                      <Gauge className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-semibold text-content">
                        {[q.nodeName, q.label || q.driver, q.account].filter(Boolean).join(' · ')}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption text-content-secondary tabular">
                        <StatusDot
                          tone={q.online ? 'online' : 'offline'}
                          label={q.updatedAt ? tr('更新于 {0}', fmtDate(q.updatedAt)) : q.online ? tr('在线') : tr('离线')}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-1">
                    {q.plan && <Lozenge tone="info">{q.plan}</Lozenge>}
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
                              <span className="font-normal text-content-tertiary">{m.resetText}</span>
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
