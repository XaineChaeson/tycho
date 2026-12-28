import * as echarts from 'echarts/core'
import { GraphChart } from 'echarts/charts'
import { AriaComponent, TooltipComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import { Network } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { prefersReducedMotion, resolveChartTokens } from '../../lib/chart-theme.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { EmptyState, Lozenge, SegmentedControl, cn } from '../ui/index.ts'

echarts.use([GraphChart, TooltipComponent, AriaComponent, SVGRenderer])

export type WikiGraphPage = {
  page_id: string
  path: string
  title: string
  summary?: string
  status?: string
  loading?: string
  stale?: boolean
  links?: string[]
}

export type WikiGraphProps = {
  pages: ReadonlyArray<WikiGraphPage>
  activePath: string
  onSelectPage: (path: string) => void
  resolveTarget: (curPath: string, rawLink: string) => string | null
  className?: string
}

type GraphScope = 'global' | 'local'
type GraphLayout = 'force' | 'circular'
type NodeMeta = {
  path: string
  title: string
  summary: string
  folder: string
  inDeg: number
  outDeg: number
  resident: boolean
  stale: boolean
  deprecated: boolean
}

const MAX_GRAPH_NODES = 160
const FOLDER_DOT_CLS = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5'] as const

function topFolder(path: string): string {
  const clean = path.replaceAll('\\', '/').replace(/^\/+/, '')
  const idx = clean.indexOf('/')
  return idx > 0 ? clean.slice(0, idx) : '/'
}

function hashFolderIndex(folder: string): number {
  if (folder === '/') return 0
  let h = 0
  for (let i = 0; i < folder.length; i++) h = (h * 31 + folder.charCodeAt(i)) >>> 0
  return h % 5
}

/**
 * Strictly lazy-only Apache ECharts 6 SVG Knowledge Graph for Wiki `[[wikilink]]` topology.
 * Shares `echarts/core` + `SVGRenderer` with `ScheduleTimeline` (+0 B to `dist/app.js`).
 */
export function WikiGraph({ pages, activePath, onSelectPage, resolveTarget, className }: WikiGraphProps) {
  const { tr, lang } = useLocale()
  const { resolved: themeMode } = useTheme()
  const headingId = useId()
  const [scope, setScope] = useState<GraphScope>('global')
  const [layout, setLayout] = useState<GraphLayout>('force')
  const hostRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)
  const selectRef = useRef(onSelectPage)
  selectRef.current = onSelectPage
  const renderRef = useRef<() => void>(() => {})

  const effectiveScope: GraphScope = scope === 'local' && !activePath ? 'global' : scope

  const graph = useMemo(() => {
    const byPath = new Map(pages.map((p) => [p.path, p]))
    const edgeSet = new Set<string>()
    const allEdges: Array<{ source: string; target: string }> = []
    const inDeg = new Map<string, number>()
    const outDeg = new Map<string, number>()
    const neighbors = new Map<string, Set<string>>()

    const addNeighbor = (a: string, b: string) => {
      let set = neighbors.get(a)
      if (!set) {
        set = new Set()
        neighbors.set(a, set)
      }
      set.add(b)
    }

    for (const page of pages) {
      for (const raw of page.links ?? []) {
        const target = resolveTarget(page.path, raw)
        if (!target || target === page.path || !byPath.has(target)) continue
        const key = `${page.path}\0${target}`
        if (edgeSet.has(key)) continue
        edgeSet.add(key)
        allEdges.push({ source: page.path, target })
        outDeg.set(page.path, (outDeg.get(page.path) ?? 0) + 1)
        inDeg.set(target, (inDeg.get(target) ?? 0) + 1)
        addNeighbor(page.path, target)
        addNeighbor(target, page.path)
      }
    }

    let pickedPaths: Set<string>
    if (effectiveScope === 'local' && activePath && byPath.has(activePath)) {
      pickedPaths = new Set([activePath])
      const hop1 = neighbors.get(activePath) ?? new Set<string>()
      for (const p of hop1) pickedPaths.add(p)
      if (pickedPaths.size < 8) {
        for (const p of hop1) {
          for (const h2 of neighbors.get(p) ?? []) {
            pickedPaths.add(h2)
            if (pickedPaths.size >= 40) break
          }
          if (pickedPaths.size >= 40) break
        }
      }
    } else if (pages.length <= MAX_GRAPH_NODES) {
      pickedPaths = new Set(pages.map((p) => p.path))
    } else {
      const score = (p: WikiGraphPage) =>
        (p.path === activePath ? 10_000 : 0) +
        (p.loading === 'resident' ? 100 : 0) +
        (inDeg.get(p.path) ?? 0) * 3 +
        (outDeg.get(p.path) ?? 0) * 2
      const ranked = [...pages].sort((a, b) => score(b) - score(a))
      pickedPaths = new Set(ranked.slice(0, MAX_GRAPH_NODES).map((p) => p.path))
    }

    const folderMap = new Map<string, number>()
    const nodes: NodeMeta[] = []
    for (const p of pages) {
      if (!pickedPaths.has(p.path)) continue
      const folder = topFolder(p.path)
      if (!folderMap.has(folder)) folderMap.set(folder, hashFolderIndex(folder))
      nodes.push({
        path: p.path,
        title: p.title || p.path,
        summary: p.summary || '',
        folder,
        inDeg: inDeg.get(p.path) ?? 0,
        outDeg: outDeg.get(p.path) ?? 0,
        resident: p.loading === 'resident',
        stale: Boolean(p.stale),
        deprecated: p.status === 'deprecated',
      })
    }

    const edges = allEdges.filter((e) => pickedPaths.has(e.source) && pickedPaths.has(e.target))
    return { nodes, edges, folders: [...folderMap.entries()].slice(0, 5) }
  }, [pages, activePath, effectiveScope, resolveTarget])

  const hasNodes = graph.nodes.length > 0

  renderRef.current = () => {
    const chart = chartRef.current
    const host = hostRef.current
    if (!chart || !host || !hasNodes) return

    const t = resolveChartTokens(host)
    const reduced = prefersReducedMotion()
    const showAllLabels = graph.nodes.length <= 12
    const topHubPaths = new Set(
      [...graph.nodes]
        .sort((a, b) => (b.inDeg + b.outDeg) - (a.inDeg + a.outDeg))
        .slice(0, 5)
        .map((n) => n.path),
    )

    const tooltipNode = (meta: NodeMeta): HTMLElement => {
      const box = document.createElement('div')
      box.className = 'max-w-[280px] rounded-card border border-border bg-panel px-3 py-2 text-caption text-content shadow-popover tabular'
      const put = (text: string, cls: string) => {
        const el = document.createElement('div')
        el.className = cls
        el.textContent = text
        box.appendChild(el)
      }
      put(meta.title, 'font-semibold text-content break-words')
      put(meta.path, 'mt-0.5 font-code text-micro text-content-secondary break-all')
      if (meta.summary) {
        const clipped = meta.summary.length > 110 ? `${meta.summary.slice(0, 109)}…` : meta.summary
        put(clipped, 'mt-1 whitespace-normal break-words text-content-secondary')
      }
      const tags: string[] = []
      if (meta.resident) tags.push(tr('常驻注入'))
      if (meta.stale) tags.push(tr('复核过期'))
      if (meta.deprecated) tags.push(tr('含废弃'))
      if (tags.length) put(tags.join(' · '), 'mt-1 font-medium text-accent')
      put(`${tr('引用此页')}: ${meta.inDeg} · ${tr('出链')}: ${meta.outDeg}`, 'mt-1 text-content-tertiary')
      return box
    }

    const seriesData = graph.nodes.map((n) => {
      const isActive = n.path === activePath
      const degree = n.inDeg + n.outDeg
      const baseSize = Math.min(34, Math.max(14, 14 + degree * 3.2))
      const color = isActive ? t.accent : t.palette[hashFolderIndex(n.folder)] || t.chart1
      const borderColor = isActive ? t.ink : n.stale ? t.warning : n.resident ? t.info : t.card
      const borderWidth = isActive ? 2.5 : n.stale || n.resident ? 2 : 1.5
      return {
        id: n.path,
        name: n.title,
        symbol: n.resident ? 'roundRect' : 'circle',
        symbolSize: isActive ? baseSize + 5 : baseSize,
        meta: n,
        itemStyle: { color, borderColor, borderWidth, opacity: n.deprecated ? 0.52 : 0.96 },
        label: {
          show: showAllLabels || isActive || topHubPaths.has(n.path),
          fontWeight: isActive ? 600 : 400,
          color: isActive ? t.accent : t.ink,
        },
      }
    })

    const seriesLinks = graph.edges.map((e) => {
      const touchesActive = e.source === activePath || e.target === activePath
      return {
        source: e.source,
        target: e.target,
        lineStyle: {
          color: touchesActive ? t.accent : t.borderStrong,
          opacity: touchesActive ? 0.85 : 0.5,
          width: touchesActive ? 1.8 : 1.2,
        },
      }
    })

    chart.setOption(
      {
        animation: !reduced,
        animationDuration: 220,
        animationDurationUpdate: 160,
        aria: { enabled: true },
        tooltip: {
          trigger: 'item',
          confine: true,
          renderMode: 'html',
          padding: 0,
          borderWidth: 0,
          backgroundColor: 'transparent',
          className: '!shadow-none !border-0 !p-0 !bg-transparent',
          formatter: (raw: unknown) => {
            const item = raw as { dataType?: string; data?: { meta?: NodeMeta } }
            return item?.dataType === 'node' && item.data?.meta ? tooltipNode(item.data.meta) : ''
          },
        },
        series: [
          {
            name: tr('图谱'),
            type: 'graph',
            layout,
            roam: true,
            draggable: true,
            zoom: graph.nodes.length > 16 ? 0.86 : 0.96,
            center: ['50%', '50%'],
            cursor: 'pointer',
            edgeSymbol: ['none', 'arrow'],
            edgeSymbolSize: [0, 7],
            label: { position: 'top', distance: 6, fontSize: 12, overflow: 'truncate', width: 128 },
            labelLayout: { hideOverlap: true },
            lineStyle: { curveness: 0.14, color: t.borderStrong, opacity: 0.55 },
            emphasis: {
              focus: 'adjacency',
              scale: 1.15,
              label: { show: true },
              lineStyle: { color: t.accent, width: 2.4, opacity: 0.95 },
            },
            force: {
              repulsion: graph.nodes.length > 20 ? 420 : 460,
              edgeLength: [90, 155],
              gravity: 0.18,
              friction: 0.6,
              layoutAnimation: false,
            },
            circular: { rotateLabel: false },
            data: seriesData,
            links: seriesLinks,
          },
        ],
      },
      { notMerge: true },
    )
    chart.resize()
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host || !hasNodes) {
      chartRef.current?.dispose()
      chartRef.current = null
      return
    }
    const chart = echarts.init(host, undefined, { renderer: 'svg', locale: lang === 'en' ? 'EN' : 'ZH' })
    chartRef.current = chart
    chart.on('click', (params: { dataType?: string; data?: unknown }) => {
      if (params.dataType !== 'node') return
      const meta = (params.data as { meta?: NodeMeta } | undefined)?.meta
      if (meta?.path) selectRef.current(meta.path)
    })

    const ro = new ResizeObserver(() => renderRef.current())
    ro.observe(host)
    const mq =
      typeof window.matchMedia === 'function'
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
  }, [lang, hasNodes])

  useEffect(() => {
    renderRef.current()
  }, [graph, activePath, layout, themeMode, lang])

  return (
    <section aria-labelledby={headingId} className={cn('flex flex-col gap-3', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <Network className="h-4 w-4 text-accent" aria-hidden="true" />
          <h2 id={headingId} className="m-0 text-subtitle font-semibold text-content">{tr('图谱')}</h2>
          <Lozenge tone="neutral" className="tabular">{tr('{0} 页', graph.nodes.length)}</Lozenge>
          {graph.edges.length === 0 && hasNodes && <Lozenge tone="neutral">{tr('暂无图谱连线')}</Lozenge>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<GraphScope>
            size="sm"
            ariaLabel={tr('图谱')}
            value={effectiveScope}
            onValueChange={setScope}
            options={[
              { value: 'global', label: tr('全局图谱') },
              { value: 'local', label: tr('当前页邻域'), disabled: !activePath },
            ]}
          />
          <SegmentedControl<GraphLayout>
            size="sm"
            ariaLabel={tr('图谱')}
            value={layout}
            onValueChange={setLayout}
            options={[
              { value: 'force', label: tr('力导向') },
              { value: 'circular', label: tr('环形') },
            ]}
          />
        </div>
      </div>

      {!hasNodes ? (
        <EmptyState
          icon={<Network className="h-5 w-5" aria-hidden="true" />}
          title={tr('暂无图谱连线')}
          description={tr('当前目录下还没有页面。')}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-content-secondary">
            {graph.folders.map(([folder, idx]) => (
              <span key={folder} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className={cn('h-2.5 w-2.5 rounded-pill', FOLDER_DOT_CLS[idx] ?? 'bg-chart-1')} />
                <span className="font-code text-micro">{folder}</span>
              </span>
            ))}
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-lozenge border border-status-info-fg bg-status-info-bg" />
              <span>{tr('常驻注入')}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-pill border-2 border-status-warning-fg bg-status-warning-bg" />
              <span>{tr('复核过期')}</span>
            </span>
          </div>
          <div
            ref={hostRef}
            data-testid="wiki-knowledge-graph"
            className="h-[min(62dvh,540px)] min-h-[340px] w-full overflow-hidden rounded-card border border-border-subtle bg-rail/40"
          />
        </>
      )}
    </section>
  )
}

export default WikiGraph
