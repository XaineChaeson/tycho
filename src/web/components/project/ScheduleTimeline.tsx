import * as echarts from 'echarts/core'
import { ScatterChart } from 'echarts/charts'
import {
  AriaComponent, DataZoomInsideComponent, GridComponent, MarkAreaComponent, MarkLineComponent, TooltipComponent,
} from 'echarts/components'
import { LabelLayout } from 'echarts/features'
import { SVGRenderer } from 'echarts/renderers'
import { RotateCcw } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ScheduleProjection } from '../../../contracts/api.ts'
import { prefersReducedMotion, resolveChartTokens } from '../../lib/chart-theme.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { Button } from '../ui/index.ts'

echarts.use([
  ScatterChart, GridComponent, TooltipComponent, DataZoomInsideComponent,
  MarkLineComponent, MarkAreaComponent, AriaComponent, LabelLayout, SVGRenderer,
])

export type TimelineRule = { id: string; project: string; title: string; next: number | null; enabled: boolean }
export type TimelineFire = { id: string; rule: string; project: string; at: number; status: string; result?: string }
export type StatusFilter = 'all' | 'enabled' | 'failed'
type Horizon = 'auto' | '2h' | '6h' | '24h' | '7d'
type Item = {
  kind: 'fire' | 'next' | 'projected'; at: number; laneIdx: number; ruleId?: string
  fireId?: string; projectId: string; title: string; status?: string; result?: string
}
type Cluster = { laneIdx: number; at: number; items: Item[]; primary: Item }

const HOUR = 3_600_000, DAY = 86_400_000, MAX_LANES = 6
const HORIZONS: Horizon[] = ['auto', '2h', '6h', '24h', '7d']
const PRESET_HOURS: Record<Exclude<Horizon, 'auto'>, [number, number]> = {
  '2h': [0.5, 2], '6h': [1.5, 6], '24h': [6, 24], '7d': [24, 168],
}
const FIRE_COLOR: Record<string, 'success' | 'danger' | 'warning' | 'muted'> = {
  completed: 'success', delivered: 'success', ack: 'success',
  failed: 'danger', cancelled: 'danger', missed: 'warning', unconfirmed: 'warning', skipped: 'muted',
}
const LEGEND = [
  ['rounded-pill bg-status-success-fg', '成功'], ['rounded-pill bg-status-warning-fg', '跳过/未确认'],
  ['rounded-pill bg-status-danger-fg', '失败'], ['rotate-45 bg-accent', '下次触发'],
  ['rotate-45 border border-accent bg-accent-soft', '后续计划'],
] as const

function autoSpan(instants: number[], start: number): number {
  const sorted = [...new Set(instants.filter((t) => t >= start))].sort((a, b) => a - b)
  if (!sorted.length) return 24 * HOUR
  let furthest = sorted[0]!
  for (let i = 1, picked = 1; i < sorted.length && picked < 4; i++) {
    const t = sorted[i]!
    if (t - start > Math.max(6 * HOUR, (furthest - start) * 8) || t - start > 7 * DAY) break
    furthest = t; picked++
  }
  const raw = Math.max(2 * HOUR, Math.min(7 * DAY, (furthest - start) * 1.12))
  return [2, 6, 12, 24, 48, 72, 168].map((h) => h * HOUR).find((tk) => tk >= raw) ?? 7 * DAY
}

function clusterItems(items: Item[], thresholdMs: number): Cluster[] {
  const out: Cluster[] = []
  for (const item of [...items].sort((a, b) => a.laneIdx - b.laneIdx || a.at - b.at)) {
    const prev = out[out.length - 1]
    if (prev && prev.laneIdx === item.laneIdx && item.at - prev.at <= thresholdMs) prev.items.push(item)
    else out.push({ laneIdx: item.laneIdx, at: item.at, items: [item], primary: item })
  }
  return out
}

const fmtShort = (ts: number, locale: string, timeOnly = false) => new Intl.DateTimeFormat(
  locale,
  timeOnly
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false },
).format(new Date(ts))

function fmtDelta(diffMs: number, locale: string): string {
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' })
  if (diffMs < HOUR) return rtf.format(Math.max(1, Math.round(diffMs / 60_000)), 'minute')
  return diffMs < DAY ? rtf.format(Math.round(diffMs / HOUR), 'hour') : rtf.format(Math.round(diffMs / DAY), 'day')
}

export function ScheduleTimeline(props: {
  rules: TimelineRule[]; fires: TimelineFire[]; projections: ScheduleProjection[]; totalCount: number
  projectScoped: boolean; statusFilter: StatusFilter; onStatusFilterChange: (next: StatusFilter) => void
  projectName: (id: string) => string; onSelect: (sel: { ruleId?: string; fireId?: string }) => void
}) {
  const {
    rules, fires, projections, totalCount, projectScoped, statusFilter,
    onStatusFilterChange, projectName, onSelect,
  } = props
  const { lang, tr, trLabel, fmtDate } = useLocale()
  const { resolved: themeMode } = useTheme()
  const headingId = useId(), locale = lang === 'en' ? 'en-US' : 'zh-CN'
  const [horizon, setHorizon] = useState<Horizon>('auto')
  const [anchorAt, setAnchorAt] = useState<number | null>(null)
  const [showAllLanes, setShowAllLanes] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const hostRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)
  const selectRef = useRef(onSelect)
  const renderRef = useRef<() => void>(() => {})
  selectRef.current = onSelect

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [])

  const view = useMemo(() => {
    const ruleMap = new Map(rules.map((r) => [r.id, r]))
    const instants = [
      ...rules.flatMap((r) => (r.enabled && r.next !== null ? [r.next] : [])),
      ...projections.filter((p) => ruleMap.has(p.ruleId)).map((p) => p.at),
    ]
    const span = horizon === 'auto' ? autoSpan(instants, anchorAt ?? now) : PRESET_HOURS[horizon][1] * HOUR
    const winStart = anchorAt !== null
      ? anchorAt - Math.round(span * 0.12)
      : horizon === 'auto'
        ? now - Math.min(24 * HOUR, Math.max(HOUR, Math.round(span * 0.25)))
        : now - PRESET_HOURS[horizon][0] * HOUR
    const winEnd = anchorAt !== null ? winStart + span : now + span
    const inWin = (t: number) => t >= winStart && t <= winEnd
    const beyond = rules.filter((r) => r.enabled && r.next !== null && r.next > winEnd)
    const recentSet = new Set(fires.filter((f) => inWin(f.at)).map((f) => f.rule))
    const lanes = rules
      .map((r) => ({
        key: r.id,
        label: r.title,
        sortKey: r.enabled && r.next !== null ? r.next : recentSet.has(r.id) ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => a.sortKey - b.sortKey || a.label.localeCompare(b.label))
    if (statusFilter === 'all' && fires.some((f) => !ruleMap.has(f.rule) && inWin(f.at))) {
      lanes.push({ key: '__deleted__', label: tr('已删除的定时'), sortKey: Number.MAX_SAFE_INTEGER })
    }
    const visibleLanes = showAllLanes ? lanes : lanes.slice(0, MAX_LANES)
    const laneIdx = new Map(visibleLanes.map((l, idx) => [l.key, idx]))
    const threshold = Math.max(60_000, Math.round((winEnd - winStart) * 0.008))
    const past: Item[] = [], upcoming: Item[] = [], seen = new Set<string>()
    const add = (bucket: Item[], laneKey: string, it: Omit<Item, 'laneIdx'>) => {
      const idx = laneIdx.get(laneKey)
      if (idx !== undefined && inWin(it.at)) bucket.push({ ...it, laneIdx: idx })
    }
    for (const f of fires) {
      const rule = ruleMap.get(f.rule)
      add(past, rule ? rule.id : '__deleted__', {
        kind: 'fire', at: f.at, ruleId: rule?.id, fireId: f.id, projectId: f.project,
        title: rule?.title || tr('已删除的定时'), status: f.status, result: f.result,
      })
    }
    const candidates: Array<Omit<Item, 'laneIdx'>> = [
      ...rules.flatMap((r) => (r.enabled && r.next !== null ? [{ kind: 'next' as const, at: r.next, ruleId: r.id, projectId: r.project, title: r.title }] : [])),
      ...projections.map((p) => ({ kind: 'projected' as const, at: p.at, ruleId: p.ruleId, projectId: p.projectId, title: p.title })),
    ]
    for (const c of candidates) {
      const k = `${c.ruleId}:${c.at}`
      if (!seen.has(k)) { seen.add(k); add(upcoming, c.ruleId!, c) }
    }
    return {
      winStart, winEnd, allCount: lanes.length, visibleLanes,
      beyondCount: beyond.length,
      nextBeyondAt: beyond.length ? Math.min(...beyond.map((r) => r.next!)) : null,
      pastClusters: clusterItems(past, threshold),
      upcomingClusters: clusterItems(upcoming, threshold),
      upcomingCount: upcoming.length, recentCount: past.length,
    }
  }, [rules, fires, projections, horizon, anchorAt, now, projectScoped, projectName, statusFilter, showAllLanes, tr])

  const hasChart = view.visibleLanes.length > 0
  const chartHeight = Math.min(340, Math.max(152, view.visibleLanes.length * 38 + 64))

  renderRef.current = () => {
    const chart = chartRef.current, host = hostRef.current
    if (!chart || !host || !hasChart) return
    const t = resolveChartTokens(host), width = host.clientWidth || 720
    const [gridLeft, maxChars, splitNumber] = width < 540 ? [88, 9, 3] : width < 800 ? [128, 14, 5] : [164, 18, 6]
    const reduced = prefersReducedMotion()
    const detailOf = (it: Item) => (it.kind === 'fire' ? trLabel(it.status, it.status ?? '') : fmtDelta(it.at - now, locale))
    const tooltipNode = (cluster: Cluster): HTMLElement => {
      const box = document.createElement('div')
      box.className = 'max-w-[280px] rounded-card border border-border bg-panel px-2.5 py-2 text-caption text-content shadow-popover tabular'
      const put = (text: string, cls: string) => {
        const el = document.createElement('div'); el.className = cls; el.textContent = text; box.appendChild(el)
      }
      const head = cluster.primary
      put(head.title, 'font-semibold text-content break-words')
      if (!projectScoped) put(projectName(head.projectId), 'mt-0.5 text-content-secondary')
      if (cluster.items.length > 1) put(tr('共 {0} 项触发', cluster.items.length), 'mt-1 font-medium text-accent')
      for (const it of cluster.items.slice(0, 5)) {
        put(`${cluster.items.length > 1 ? '• ' : ''}${fmtDate(it.at)} · ${detailOf(it)}`, 'mt-0.5 text-content-secondary')
      }
      if (cluster.items.length === 1 && head.result) {
        put(head.result.length > 96 ? `${head.result.slice(0, 95)}…` : head.result, 'mt-1 whitespace-normal break-words text-content')
      }
      if (cluster.items.length > 5) put(tr('另有 {0} 项…', cluster.items.length - 5), 'mt-0.5 text-content-tertiary')
      put(tr('点击查看规则详情'), 'mt-1.5 text-content-tertiary')
      return box
    }
    const toPoints = (
      clusters: Cluster[],
      sizeOf: (c: Cluster) => number,
      styleOf: (c: Cluster) => Record<string, unknown>,
    ) => clusters.map((c) => ({
      value: [c.at, c.laneIdx],
      symbolSize: c.items.length > 1 ? sizeOf(c) + 4 : sizeOf(c),
      itemStyle: styleOf(c),
      meta: c,
      label: c.items.length > 1
        ? { show: true, position: 'top', distance: 3, formatter: `×${c.items.length}`, color: t.ink, fontSize: 11, fontWeight: 600 }
        : { show: false },
    }))
    const borderLine = { lineStyle: { color: t.border } }
    chart.setOption({
      animation: !reduced, animationDuration: 180, animationDurationUpdate: 140, aria: { enabled: true },
      grid: { left: gridLeft, right: 20, top: 32, bottom: 28 },
      tooltip: {
        trigger: 'item', confine: true, renderMode: 'html',
        extraCssText: 'padding:0;border:0;background:transparent;box-shadow:none;',
        formatter: (raw: unknown) => {
          const cluster = ((Array.isArray(raw) ? raw[0] : raw) as { data?: { meta?: Cluster } } | undefined)?.data?.meta
          return cluster ? tooltipNode(cluster) : ''
        },
      },
      dataZoom: [{ type: 'inside', xAxisIndex: 0, filterMode: 'none', zoomOnMouseWheel: true, moveOnMouseMove: true }],
      xAxis: {
        type: 'time', min: view.winStart, max: view.winEnd, splitNumber, axisLine: borderLine, axisTick: borderLine,
        splitLine: { show: true, lineStyle: { color: t.chartGrid || t.borderSubtle, type: 'dashed' } },
        axisLabel: {
          color: t.inkSecondary, fontSize: 11, hideOverlap: true,
          formatter: (v: number) => fmtShort(v, locale, view.winEnd - view.winStart <= 36 * HOUR),
        },
      },
      yAxis: {
        type: 'category', inverse: true, data: view.visibleLanes.map((l) => l.label),
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { show: true, lineStyle: { color: t.chartGrid || t.borderSubtle } },
        axisLabel: {
          color: t.ink, fontSize: 12, width: gridLeft - 14, overflow: 'truncate',
          formatter: (v: string) => (v.length > maxChars ? `${v.slice(0, maxChars - 1)}…` : v),
        },
      },
      series: [
        {
          name: tr('近期执行'), type: 'scatter', symbol: 'circle', cursor: 'pointer', z: 5,
          emphasis: { scale: 1.3 }, labelLayout: { hideOverlap: true, moveOverlap: 'shiftX' },
          markArea: now > view.winStart
            ? { silent: true, itemStyle: { color: t.rail, opacity: 0.6 }, data: [[{ xAxis: view.winStart }, { xAxis: Math.min(now, view.winEnd) }]] }
            : undefined,
          markLine: now >= view.winStart && now <= view.winEnd
            ? {
              silent: true, symbol: 'none', lineStyle: { color: t.accent, width: 1.5, type: 'dashed' },
              label: { show: true, position: 'start', formatter: tr('现在'), color: t.accent, fontSize: 11, fontWeight: 600, distance: 6 },
              data: [{ xAxis: now }],
            }
            : undefined,
          data: toPoints(view.pastClusters, () => 10, (c) => ({
            color: t[FIRE_COLOR[c.primary.status ?? ''] ?? 'info'], borderColor: t.card, borderWidth: 1.5,
          })),
        },
        {
          name: tr('未来计划'), type: 'scatter', symbol: 'diamond', cursor: 'pointer', z: 6,
          emphasis: { scale: 1.3 }, labelLayout: { hideOverlap: true, moveOverlap: 'shiftX' },
          data: toPoints(
            view.upcomingClusters,
            (c) => (c.items.some((i) => i.kind === 'next') ? 13 : 10),
            (c) => (c.items.some((i) => i.kind === 'next')
              ? { color: t.accent, borderColor: t.card, borderWidth: 1.5 }
              : { color: t.accentSoft, borderColor: t.accent, borderWidth: 1.75 }),
          ),
        },
      ],
    }, { notMerge: true })
    chart.resize()
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host || !hasChart) { chartRef.current?.dispose(); chartRef.current = null; return }
    const chart = echarts.init(host, undefined, { renderer: 'svg', locale: lang === 'en' ? 'EN' : 'ZH' })
    chartRef.current = chart
    chart.on('click', (p: { data?: unknown }) => {
      const first = (p.data as { meta?: Cluster } | undefined)?.meta?.primary
      if (first) selectRef.current({ ruleId: first.ruleId, fireId: first.fireId })
    })
    chart.on('datazoom', (ev: unknown) => {
      const z = ev as { start?: number; end?: number; batch?: Array<{ start?: number; end?: number }> }
      setZoomed((z.batch?.[0]?.start ?? z.start ?? 0) > 0.5 || (z.batch?.[0]?.end ?? z.end ?? 100) < 99.5)
    })
    const ro = new ResizeObserver(() => renderRef.current())
    ro.observe(host)
    const mq = typeof window.matchMedia === 'function'
      ? [window.matchMedia('(forced-colors: active)'), window.matchMedia('(prefers-reduced-motion: reduce)')]
      : []
    const onPref = () => renderRef.current()
    for (const m of mq) m.addEventListener('change', onPref)
    renderRef.current()
    return () => {
      ro.disconnect()
      for (const m of mq) m.removeEventListener('change', onPref)
      chart.dispose()
      chartRef.current = null
    }
  }, [lang, hasChart])

  useEffect(() => { renderRef.current() }, [view, themeMode, lang, projectScoped])

  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const seg = <T extends string>(ariaLabel: string, items: ReadonlyArray<readonly [T, string]>, current: T, onPick: (v: T) => void) => (
    <div role="group" aria-label={ariaLabel} className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-control border border-border-subtle bg-subtle p-0.5">
      {items.map(([k, lbl]) => (
        <Button key={k} size="sm" variant="ghost" active={current === k} aria-pressed={current === k} onClick={() => onPick(k)}>
          {lbl}
        </Button>
      ))}
    </div>
  )

  return (
    <section aria-labelledby={headingId} className="rounded-card border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
        <div className="min-w-0">
          <h2 id={headingId} className="m-0 text-subtitle font-semibold text-content">{tr('时间轴')}</h2>
          <div className="mt-0.5 text-caption text-content-secondary tabular">
            {`${fmtShort(view.winStart, locale)} – ${fmtShort(view.winEnd, locale)} · ${localTz}`}
          </div>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {seg(tr('状态'), [['all', tr('全部')], ['enabled', tr('仅启用')], ['failed', tr('有失败')]], statusFilter, onStatusFilterChange)}
          {seg(
            tr('定时时间轴'),
            HORIZONS.map((h) => [h, h === 'auto' ? tr('自动') : h] as const),
            horizon,
            (h) => { setHorizon(h); setAnchorAt(null); setZoomed(false) },
          )}
        </div>
      </div>
      {totalCount === 0 ? (
        <div className="px-4 py-8 text-center">
          <div className="text-ui font-medium text-content">{tr('尚无定时计划')}</div>
          <p className="mt-1 mb-0 text-caption text-content-secondary">{tr('创建定时规则后，这里会展示近期执行记录与未来触发计划。')}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-content-secondary">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {LEGEND.map(([cls, key]) => (
                <span key={key} className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className={`h-2.5 w-2.5 ${cls}`} />{tr(key)}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2 tabular">
              <span>{tr('未来 {0} 次 · 近期 {1} 次', view.upcomingCount, view.recentCount)}</span>
              {zoomed && (
                <Button size="sm" onClick={() => { chartRef.current?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 }); setZoomed(false) }}>
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />{tr('重置缩放')}
                </Button>
              )}
              {anchorAt !== null && <Button size="sm" onClick={() => { setAnchorAt(null); setZoomed(false) }}>{tr('回到现在')}</Button>}
              {view.beyondCount > 0 && view.nextBeyondAt !== null && (
                <Button size="sm" onClick={() => { setAnchorAt(view.nextBeyondAt); setZoomed(false) }}>
                  {tr('另有 {0} 项 · 跳至 {1} →', view.beyondCount, fmtShort(view.nextBeyondAt, locale))}
                </Button>
              )}
            </div>
          </div>
          {!hasChart ? (
            <div className="rounded-control border border-dashed border-border px-4 py-6 text-center text-caption text-content-secondary">
              {tr('当前时间窗内暂无触发')}
            </div>
          ) : (
            <div ref={hostRef} data-testid="schedule-timeline-chart" style={{ height: `${chartHeight}px` }} className="w-full overflow-hidden touch-pan-y" />
          )}
          {view.allCount > MAX_LANES && (
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" aria-expanded={showAllLanes} onClick={() => setShowAllLanes((v) => !v)}>
                {showAllLanes ? tr('收起') : tr('显示全部（{0}）', view.allCount)}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
