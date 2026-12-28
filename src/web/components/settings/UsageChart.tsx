import * as echarts from 'echarts/core'
import { BarChart } from 'echarts/charts'
import { AriaComponent, GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import { BarChart3 } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Usage } from '../../../modules/identity/groups.ts'
import { prefersReducedMotion, resolveChartTokens } from '../../lib/chart-theme.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { Lozenge, SegmentedControl, type SegmentedOption } from '../ui/index.ts'

echarts.use([BarChart, GridComponent, TooltipComponent, LegendComponent, AriaComponent, SVGRenderer])

export type UsageDayPoint = Omit<Usage, 'node' | 'driver' | 'project'> & { day: string }
type MetricKind = 'tokens' | 'cost' | 'turns'

export function UsageChart({ days, tz }: { days: UsageDayPoint[]; tz?: string }) {
  const { tr, lang } = useLocale()
  const { resolved: themeMode } = useTheme()
  const headingId = useId()

  const hasBilled = useMemo(() => days.some((d) => d.billed > 0 || d.input > 0 || d.output > 0), [days])
  const hasCost = useMemo(() => days.some((d) => d.cost > 0), [days])
  const [metric, setMetric] = useState<MetricKind>(() => (hasBilled ? 'tokens' : 'turns'))

  useEffect(() => {
    if (metric === 'cost' && !hasCost) setMetric(hasBilled ? 'tokens' : 'turns')
    else if (metric === 'tokens' && !hasBilled) setMetric('turns')
  }, [metric, hasBilled, hasCost])

  const hostRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)
  const renderRef = useRef<() => void>(() => {})

  const slice = useMemo(() => days.slice(-30), [days])
  const fmtInt = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const fmtCompact = useMemo(
    () => new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }),
    [lang],
  )

  const metricOptions = useMemo<SegmentedOption<MetricKind>[]>(() => {
    const opts: SegmentedOption<MetricKind>[] = []
    if (hasBilled) opts.push({ value: 'tokens', label: tr('令牌') })
    if (hasCost) opts.push({ value: 'cost', label: tr('费用') })
    opts.push({ value: 'turns', label: tr('回合') })
    return opts
  }, [hasBilled, hasCost, tr])

  const legendItems = useMemo(() => {
    if (metric === 'tokens') {
      return [
        { label: tr('输入令牌'), dotCls: 'bg-chart-1' },
        { label: tr('输出令牌'), dotCls: 'bg-chart-2' },
        { label: tr('缓存命中令牌'), dotCls: 'bg-chart-3' },
      ]
    }
    if (metric === 'cost') {
      return [{ label: tr('费用'), dotCls: 'bg-chart-4' }]
    }
    return [
      { label: tr('成功回合'), dotCls: 'bg-chart-1' },
      { label: tr('失败回合'), dotCls: 'bg-chart-5' },
    ]
  }, [metric, tr])

  renderRef.current = () => {
    const chart = chartRef.current
    const host = hostRef.current
    if (!chart || !host || slice.length === 0) return

    const t = resolveChartTokens(host)
    const reduced = prefersReducedMotion()
    const xLabels = slice.map((d) => d.day.slice(5))

    const buildTooltip = (idx: number): HTMLElement => {
      const d = slice[idx]!
      const box = document.createElement('div')
      box.className = 'min-w-[180px] rounded-card border border-border bg-panel px-3 py-2 text-caption text-content shadow-popover tabular'

      const head = document.createElement('div')
      head.className = 'font-semibold text-content'
      head.textContent = d.day
      box.appendChild(head)

      const addRow = (label: string, val: string, toneCls = 'text-content') => {
        const row = document.createElement('div')
        row.className = 'mt-1 flex items-center justify-between gap-4'
        const k = document.createElement('span')
        k.className = 'text-content-secondary'
        k.textContent = label
        const v = document.createElement('span')
        v.className = `font-medium ${toneCls}`
        v.textContent = val
        row.appendChild(k)
        row.appendChild(v)
        box.appendChild(row)
      }

      addRow(tr('回合'), fmtInt.format(d.turns))
      if (d.failed > 0) addRow(tr('失败回合'), fmtInt.format(d.failed), 'text-status-danger-fg')
      if (d.billed || d.input || d.output) {
        addRow(tr('输入令牌'), fmtInt.format(d.input))
        addRow(tr('输出令牌'), fmtInt.format(d.output))
      }
      if (d.cached > 0) addRow(tr('缓存命中令牌'), fmtInt.format(d.cached))
      if (d.cost > 0) addRow(tr('费用'), d.cost < 0.01 ? `US$${d.cost.toFixed(4)}` : `US$${d.cost.toFixed(2)}`)
      return box
    }

    const barMaxWidth = slice.length <= 7 ? 32 : 18

    const series =
      metric === 'tokens'
        ? [
            {
              name: tr('输入令牌'),
              type: 'bar',
              stack: 'tok',
              barMaxWidth,
              itemStyle: { color: t.chart1, borderRadius: [0, 0, 0, 0] },
              data: slice.map((d) => d.input),
            },
            {
              name: tr('输出令牌'),
              type: 'bar',
              stack: 'tok',
              barMaxWidth,
              itemStyle: { color: t.chart2, borderRadius: [0, 0, 0, 0] },
              data: slice.map((d) => d.output),
            },
            {
              name: tr('缓存命中令牌'),
              type: 'bar',
              stack: 'tok',
              barMaxWidth,
              itemStyle: { color: t.chart3, borderRadius: [3, 3, 0, 0] },
              data: slice.map((d) => d.cached),
            },
          ]
        : metric === 'cost'
          ? [
              {
                name: tr('费用'),
                type: 'bar',
                barMaxWidth,
                itemStyle: { color: t.chart4, borderRadius: [3, 3, 0, 0] },
                data: slice.map((d) => Number(d.cost.toFixed(4))),
              },
            ]
          : [
              {
                name: tr('成功回合'),
                type: 'bar',
                stack: 'turns',
                barMaxWidth,
                itemStyle: { color: t.chart1, borderRadius: [0, 0, 0, 0] },
                data: slice.map((d) => Math.max(0, d.turns - d.failed)),
              },
              {
                name: tr('失败回合'),
                type: 'bar',
                stack: 'turns',
                barMaxWidth,
                itemStyle: { color: t.chart5, borderRadius: [3, 3, 0, 0] },
                data: slice.map((d) => d.failed),
              },
            ]

    chart.setOption(
      {
        animation: !reduced,
        animationDuration: 180,
        animationDurationUpdate: 140,
        aria: { enabled: true },
        grid: { left: 62, right: 16, top: 14, bottom: 32 },
        legend: { show: false },
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow', shadowStyle: { color: t.subtle, opacity: 0.45 } },
          confine: true,
          renderMode: 'html',
          padding: 0,
          borderWidth: 0,
          backgroundColor: 'transparent',
          className: '!shadow-none !border-0 !p-0 !bg-transparent',
          formatter: (raw: unknown) => {
            const first = (Array.isArray(raw) ? raw[0] : raw) as { dataIndex?: number } | undefined
            if (typeof first?.dataIndex !== 'number' || !slice[first.dataIndex]) return ''
            return buildTooltip(first.dataIndex)
          },
        },
        xAxis: {
          type: 'category',
          data: xLabels,
          axisLine: { lineStyle: { color: t.border } },
          axisTick: { show: false },
          axisLabel: { color: t.inkSecondary, fontSize: 11, margin: 12, hideOverlap: true },
        },
        yAxis: {
          type: 'value',
          minInterval: metric === 'turns' ? 1 : 0,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { lineStyle: { color: t.chartGrid, type: 'dashed' } },
          axisLabel: {
            color: t.inkSecondary,
            fontSize: 11,
            margin: 10,
            formatter: (v: number) =>
              metric === 'cost' ? `$${v < 1 ? v.toFixed(2) : v.toFixed(1)}` : fmtCompact.format(v),
          },
        },
        series,
      },
      { notMerge: true },
    )
    chart.resize()
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host || slice.length === 0) {
      chartRef.current?.dispose()
      chartRef.current = null
      return
    }
    const chart = echarts.init(host, undefined, {
      renderer: 'svg',
      locale: lang === 'en' ? 'EN' : 'ZH',
    })
    chartRef.current = chart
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
  }, [lang, slice.length > 0])

  useEffect(() => {
    renderRef.current()
  }, [slice, metric, themeMode, lang])

  if (slice.length === 0) return null

  return (
    <section aria-labelledby={headingId} className="overflow-hidden rounded-card border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-subtle text-content-secondary"
          >
            <BarChart3 className="h-4 w-4" />
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="m-0 text-subtitle font-semibold text-content">
              {tr('每日趋势')}
            </h2>
            {tz && <Lozenge tone="neutral">{tz}</Lozenge>}
          </div>
        </div>
        {metricOptions.length > 1 && (
          <SegmentedControl<MetricKind>
            size="sm"
            ariaLabel={tr('按日期统计')}
            value={metric}
            onValueChange={setMetric}
            options={metricOptions}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 pt-3 text-caption text-content-secondary">
        {legendItems.map((item) => (
          <span key={item.label} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 shrink-0 rounded-chip ${item.dotCls}`} />
            <span>{item.label}</span>
          </span>
        ))}
      </div>
      <div className="px-3 pb-3 pt-1">
        <div
          ref={hostRef}
          data-testid="usage-daily-chart"
          className="h-[240px] w-full overflow-hidden"
        />
      </div>
    </section>
  )
}
