import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { QuotaEntry, Usage } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import { Button, EmptyState, ErrorState, LoadingState, Lozenge, PageHeader, cn, toast, type StatusTone } from '../ui/index.ts'
import { KpiStrip, SELECT_CLS } from './shared.tsx'

type Rec = Record<string, unknown>
type UsageDay = Omit<Usage, 'node' | 'driver' | 'project'> & { day: string }
type UsageReply = { tz: string; summary: Usage; byRoute: Usage[]; byDay: UsageDay[] }
type MeterRow = { label: string; pct: number; remainingPct: number; displayText: string; resetText?: string }
const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const fmtDur = (m: unknown) => typeof m !== 'number' || !Number.isFinite(m) || m <= 0 ? '' : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${Math.round(m)}m`
const sTone = (s?: string): StatusTone => s === 'confirmed' ? 'success' : s === 'quota_only' ? 'info' : s === 'signed_out' ? 'warning' : 'neutral'

function extractMeters(usage: unknown, tr: (k: any, ...a: Array<string | number>) => string, fmtDate: (v: number | string) => string) {
  const meters: MeterRow[] = [], notes: string[] = []
  if (!isObj(usage)) return { meters, notes }
  const fmtReset = (v: unknown) => typeof v === 'number' && v > 0 ? fmtDate(v > 1e12 ? v : v > 1e9 ? v * 1000 : v) : typeof v === 'string' && v.trim() ? (Number.isFinite(Date.parse(v)) ? fmtDate(v) : v.trim()) : ''
  const pushWin = (w: Rec, prefix: string, fb: string) => {
    const rRem = typeof w.remainingPercent === 'number' ? w.remainingPercent : typeof w.remaining_percent === 'number' ? w.remaining_percent : typeof w.remaining_fraction === 'number' ? w.remaining_fraction * 100 : undefined
    const rUsed = typeof w.usedPercent === 'number' ? w.usedPercent : typeof w.used_percent === 'number' ? w.used_percent : undefined
    if (rRem === undefined && rUsed === undefined) return
    const rem = Math.max(0, Math.min(100, Math.round(rRem ?? 100 - rUsed!))), rst = fmtReset(w.resetsAt ?? w.resets_at)
    meters.push({ label: [prefix, fmtDur(w.windowDurationMins ?? w.window_duration_mins) || fb].filter(Boolean).join(' · '), pct: rem, remainingPct: rem, displayText: tr('剩余 {0}%', rem), resetText: rst ? tr('重置于 {0}', rst) : undefined })
  }
  const visit = (o: Rec, fb = '') => {
    const name = typeof o.limitName === 'string' ? o.limitName : typeof o.limit_name === 'string' ? o.limit_name : fb, plan = o.planType ?? o.plan_type ?? o.plan
    if (typeof plan === 'string' && plan) notes.push([name, tr('方案 {0}', plan)].filter(Boolean).join(': '))
    if (isObj(o.primary)) pushWin(o.primary, name, '5h')
    if (isObj(o.secondary)) pushWin(o.secondary, name, '7d')
    if (isObj(o.credits)) { if (o.credits.unlimited === true) notes.push(tr('无限额度')); else if (o.credits.balance != null) notes.push(tr('余额 {0}', String(o.credits.balance))) }
    if (!isObj(o.primary) && !isObj(o.secondary)) pushWin(o, name, '')
  }
  const primary = isObj(usage.rateLimits) ? usage.rateLimits : undefined, pid = primary && typeof primary.limitId === 'string' ? primary.limitId : undefined
  if (primary) visit(primary)
  if (isObj(usage.rateLimitsByLimitId)) for (const [id, v] of Object.entries(usage.rateLimitsByLimitId)) if (!(id === pid && primary) && isObj(v)) visit(v, id)
  return { meters, notes: [...new Set(notes)] }
}

export function UsagePage() {
  const { tr, fmtDate, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const [days, setDays] = useState<7 | 30 | 0>(7), [proj, setProj] = useState(''), [node, setNode] = useState(''), [drv, setDrv] = useState(''), [busy, setBusy] = useState(false)
  const range = useMemo(() => { const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; if (!days) return { tz }; const now = new Date(); return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1), 0, 0, 0, 0).getTime(), to: now.getTime(), tz } }, [days])
  const quotaQ = useQuery({ queryKey: ['quota'], queryFn: () => api<{ items?: QuotaEntry[] }>('/api/quota') })
  const usageQ = useQuery({ queryKey: ['usage', days, proj, range.tz], queryFn: () => { const q = new URLSearchParams({ tz: range.tz }); if (range.from) q.set('from', String(range.from)); if (range.to) q.set('to', String(range.to)); if (proj) q.set('project', proj); return api<UsageReply>(`/api/usage?${q}`) } })

  const fmtNum = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const quotaCards = (quotaQ.data?.items ?? []).filter((q) => q.plan || (q.usage && Object.keys(q.usage).length > 0))
  const routes = useMemo(() => (usageQ.data?.byRoute ?? []).filter((r) => (!node || r.node === node) && (!drv || r.driver === drv)), [usageQ.data?.byRoute, node, drv])
  const allDrivers = useMemo(() => [...new Set(state.nodes.flatMap((n) => n.drivers.map((d) => d.id)))], [state.nodes])
  const daysData = usageQ.data?.byDay ?? [], maxTurns = Math.max(1, ...daysData.map((d) => d.turns)), sum = usageQ.data?.summary

  const columns: DataColumn<Usage>[] = useMemo(() => [
    { id: 'project', header: tr('项目'), accessorFn: (r) => state.projects.find((p) => p.id === r.project)?.name || tr('已归档项目'), cell: ({ getValue }) => <span className="font-medium text-content">{String(getValue())}</span> },
    { id: 'node', header: tr('机器'), accessorFn: (r) => state.nodes.find((n) => n.id === r.node)?.name || '—' },
    { id: 'driver', header: tr('工具'), accessorFn: (r) => state.nodes.find((n) => n.id === r.node)?.drivers.find((d) => d.id === r.driver)?.label || r.driver, cell: ({ getValue }) => <Lozenge tone="neutral">{String(getValue())}</Lozenge> },
    { id: 'turns', header: tr('回合'), accessorKey: 'turns', cell: ({ row }) => <span className="inline-flex items-center gap-1.5 tabular">{row.original.turns}{row.original.failed > 0 && <Lozenge tone="danger">{tr('{0} 轮失败', row.original.failed)}</Lozenge>}</span> },
    { id: 'tokens', header: tr('输入 / 输出'), accessorFn: (r) => r.input + r.output, cell: ({ row }) => <span className="tabular">{row.original.billed ? `${fmtNum.format(row.original.input)} / ${fmtNum.format(row.original.output)}` : '—'}</span> },
    { id: 'cached', header: tr('缓存'), accessorKey: 'cached', cell: ({ row }) => <span className="tabular text-content-secondary">{row.original.cached ? fmtNum.format(row.original.cached) : '—'}</span> },
    { id: 'cost', header: tr('费用'), accessorKey: 'cost', cell: ({ row }) => <span className="tabular">{row.original.cost ? `US$${row.original.cost.toFixed(4)}` : '—'}</span> },
    { id: 'duration', header: tr('耗时'), accessorFn: (r) => (r.durations ? r.duration / r.durations : 0), cell: ({ row }) => <span className="tabular text-content-secondary">{row.original.durations ? `${(row.original.duration / row.original.durations / 1000).toFixed(1)}s` : '—'}</span> },
  ], [tr, state.projects, state.nodes, fmtNum])

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('用量')} subtitle={tr('仅统计原生工具报告的数据。未报告用量的回合不计入令牌总数。')} actions={<Button size="sm" disabled={busy} onClick={async () => { setBusy(true); try { const r = await api<{ failed?: Array<{ error: string }> }>('/api/quota/refresh', {}); toast(r?.failed?.length ? { title: `${tr('刷新失败')}: ${r.failed.map((f) => f.error).join('; ')}`, tone: 'warning' } : { title: tr('额度已刷新'), tone: 'success' }); await qc.invalidateQueries({ queryKey: ['quota'] }) } catch (e) { toast(e as Error) } finally { setBusy(false) } }}><RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} aria-hidden="true" />{tr('刷新额度')}</Button>} />
      {quotaQ.isLoading ? <LoadingState /> : quotaQ.error ? <ErrorState message={(quotaQ.error as Error).message} onRetry={() => void quotaQ.refetch()} /> : !quotaCards.length ? <EmptyState title={tr('未检测到可用额度')} /> : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {quotaCards.map((q) => {
            const { meters, notes } = extractMeters(q.usage, tr, fmtDate)
            return <article key={`${q.node}:${q.driver}`} className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0"><div className="truncate font-semibold text-content">{[q.nodeName, q.label || q.driver, q.account].filter(Boolean).join(' · ')}</div><div className="mt-0.5 text-caption text-content-secondary tabular">{q.updatedAt ? tr('更新于 {0}', fmtDate(q.updatedAt)) : q.online ? tr('在线') : tr('离线')}</div></div>
                <div className="flex flex-wrap items-center gap-1">{q.plan && <Lozenge tone="info">{q.plan}</Lozenge>}{q.status && <Lozenge tone={sTone(q.status)}>{q.status === 'confirmed' ? tr('已登录') : q.status === 'quota_only' ? tr('仅额度') : q.status === 'signed_out' ? tr('尚未登录') : tr('状态未知')}</Lozenge>}</div>
              </div>
              {meters.map((m) => <div key={`${m.label}:${m.displayText}`} className="flex flex-col gap-1"><div className="flex flex-wrap items-center justify-between gap-1 text-caption tabular"><span className="font-medium text-content">{m.label}</span><span className="text-content-secondary">{[m.displayText, m.resetText].filter(Boolean).join(' · ')}</span></div><div role="progressbar" aria-label={m.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={m.pct} className="h-2 w-full overflow-hidden rounded-pill bg-subtle"><div className={cn('h-full rounded-pill transition-[width] duration-[var(--duration-normal)] ease-ui', m.remainingPct <= 10 ? 'bg-status-danger-fg' : m.remainingPct <= 25 ? 'bg-status-warning-fg' : 'bg-accent')} style={{ width: `${m.pct}%` }} /></div></div>)}
              {notes.map((n) => <div key={n} className="text-caption text-content-secondary">{n}</div>)}
            </article>
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-1.5" role="group" aria-label={tr('用量')}>{([7, 30, 0] as const).map((d) => <Button key={d} size="sm" active={days === d} aria-pressed={days === d} onClick={() => setDays(d)}>{d === 7 ? tr('最近 7 天') : d === 30 ? tr('最近 30 天') : tr('全部时间')}</Button>)}</div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label={tr('项目')} value={proj} onChange={(e) => setProj(e.target.value)} className={cn(SELECT_CLS, 'w-full min-w-0 max-w-full sm:w-auto sm:max-w-[220px]')}><option value="">{tr('全部项目')}</option>{state.projects.filter((p) => !p.archived).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
          <select aria-label={tr('机器')} value={node} onChange={(e) => setNode(e.target.value)} className={cn(SELECT_CLS, 'w-full min-w-0 max-w-full sm:w-auto sm:max-w-[220px]')}><option value="">{tr('全部机器')}</option>{state.nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}</select>
          <select aria-label={tr('工具')} value={drv} onChange={(e) => setDrv(e.target.value)} className={cn(SELECT_CLS, 'w-full min-w-0 max-w-full sm:w-auto sm:max-w-[220px]')}><option value="">{tr('全部工具')}</option>{allDrivers.map((d) => <option key={d} value={d}>{d}</option>)}</select>
        </div>
      </div>
      {usageQ.isLoading ? <LoadingState /> : usageQ.error ? <ErrorState message={(usageQ.error as Error).message} onRetry={() => void usageQ.refetch()} /> : <>
        {sum && <KpiStrip items={[{ label: tr('回合'), value: fmtNum.format(sum.turns) }, { label: tr('输入 / 输出'), value: sum.billed ? `${fmtNum.format(sum.input)} / ${fmtNum.format(sum.output)}` : '—' }, { label: tr('缓存'), value: sum.cached ? fmtNum.format(sum.cached) : '—' }, { label: tr('费用'), value: sum.cost ? `US$${sum.cost.toFixed(4)}` : '—' }]} />}
        {daysData.length > 0 && <section className="rounded-card border border-border bg-card p-4"><div className="mb-2 flex items-center justify-between text-caption font-semibold text-content-secondary"><span>{tr('按日期统计')}</span><span className="tabular">{usageQ.data?.tz}</span></div><div className="flex h-16 items-end gap-1 overflow-x-auto pt-1">{daysData.slice(-30).map((d) => <div key={d.day} title={`${d.day}: ${d.turns}`} className="flex min-w-[10px] flex-1 flex-col items-center justify-end gap-1"><div className="w-full rounded-t-chip bg-accent" style={{ height: `${Math.max(8, Math.round((d.turns / maxTurns) * 48))}px` }} /><span className="text-micro text-content-tertiary tabular">{d.day.slice(5)}</span></div>)}</div></section>}
        <DataTable data={routes} columns={columns} emptyText={tr('还没有原生回合记录。')} />
      </>}
    </div>
  )
}
