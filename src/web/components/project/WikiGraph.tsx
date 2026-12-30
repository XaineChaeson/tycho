import {
  Check, Eye, EyeOff, FolderGit2, LocateFixed, Network, RotateCcw, Search,
  SlidersHorizontal, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, EmptyState, INPUT_CLS, Select, Tooltip, cn, type SelectOption } from '../ui/index.ts'
import { Popover } from '../ui/overlays.tsx'
import { WikiGraphHoverTooltip, WikiGraphPreviewDrawer } from '../wiki/WikiGraphNodes.tsx'
import {
  ALL_PROJECTS_LENS, buildCurvedEdgePath, buildWikiGraphModel, computeClusterAuras,
  computeGraphBounds, getActiveWikiProjects, getFolderColorVar,
  type GraphQuickFilter, type GraphScope, type LayoutPageNode, type WikiGraphPage,
} from '../wiki/wiki-graph-layout.ts'
import { formatWikiProjectLabel, type Vault } from '../wiki/wiki-helpers.ts'

export type { WikiGraphPage }

export type WikiGraphProps = {
  pages: ReadonlyArray<WikiGraphPage>; activePath: string
  onSelectPage: (path: string) => void; onEditPage?: (path: string) => void
  resolveTarget: (curPath: string, rawLink: string) => string | null
  vault?: Vault; projects?: ReadonlyArray<Project>; currentProject?: Project
  folderLabels?: Readonly<Record<string, string>>; readOnly?: boolean
  initialFocusPath?: string; initialScope?: GraphScope; className?: string
}

type ViewState = { tx: number; ty: number; k: number }
type DragState = {
  kind: 'pan' | 'node'; pointerId: number; startX: number; startY: number; moved: boolean
  nodePath?: string; origTx: number; origTy: number; origNodeX: number; origNodeY: number
}

const MIN_ZOOM = 0.35, MAX_ZOOM = 2.6, DRAG_THRESHOLD = 4
const ICO = 'h-3.5 w-3.5'
const FLOAT_BAR_CLS = 'flex items-center gap-1 rounded-panel border border-border bg-panel/92 p-1 shadow-popover backdrop-blur-sm'
const MICRO_BTN_CLS = 'h-7 w-7 min-h-[var(--control-sm)] min-w-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)]'
const SEARCH_CLEAR_CLS = 'absolute right-1 inline-flex h-5 w-5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer'
const clampZoom = (k: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, k))

// Strictly lazy-only d3-force SVG Knowledge Graph (0 B in dist/app.js).
export function WikiGraph(props: WikiGraphProps) {
  const {
    pages, activePath, onSelectPage, onEditPage, resolveTarget, vault, projects = [],
    currentProject, folderLabels = {}, readOnly, initialFocusPath, initialScope, className,
  } = props
  const { tr, lang } = useLocale()
  const rawSvgId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const gridId = `wiki-graph-grid-${rawSvgId}`, arrIntraId = `wiki-graph-arr-intra-${rawSvgId}`
  const arrCrossId = `wiki-graph-arr-cross-${rawSvgId}`, arrActiveId = `wiki-graph-arr-active-${rawSvgId}`
  const containerRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null), dragRef = useRef<DragState | null>(null)

  const [size, setSize] = useState({ width: 920, height: 580 })
  const [view, setView] = useState<ViewState>({ tx: 460, ty: 290, k: 1 })
  const [isDragging, setIsDragging] = useState(false), [showIndexEdges, setShowIndexEdges] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(initialFocusPath || null)
  const [hovered, setHovered] = useState<{ path: string; x: number; y: number } | null>(null)
  const [lensProjectId, setLensProjectId] = useState<string>(currentProject?.id ?? ALL_PROJECTS_LENS)
  const [quickFilter, setQuickFilter] = useState<GraphQuickFilter>('all')
  const [filterOpen, setFilterOpen] = useState(false), [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [nodeOverrides, setNodeOverrides] = useState<Record<string, { x: number; y: number }>>({})

  useEffect(() => { setLensProjectId(currentProject?.id ?? ALL_PROJECTS_LENS) }, [currentProject?.id])
  useEffect(() => { if (initialFocusPath) setSelectedPath(initialFocusPath) }, [initialFocusPath])

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => { const r = el.getBoundingClientRect(); if (r.width > 40 && r.height > 40) setSize({ width: r.width, height: r.height }) }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const activeProjects = useMemo(() => getActiveWikiProjects(projects), [projects])
  const lensOptions = useMemo<SelectOption[]>(
    () => [{ value: ALL_PROJECTS_LENS, label: tr('全部目录') }, ...activeProjects.map((p) => ({ value: p.id, label: formatWikiProjectLabel(p, projects) }))],
    [activeProjects, projects, tr],
  )
  const activeLensProject = useMemo(
    () => (lensProjectId !== ALL_PROJECTS_LENS ? activeProjects.find((p) => p.id === lensProjectId) : undefined),
    [lensProjectId, activeProjects],
  )

  const model = useMemo(
    () => buildWikiGraphModel({
      pages, resolveTarget, vault, projects, folderLabels, lang,
      scope: initialScope ?? 'global', focusPath: initialFocusPath || activePath,
      showIndexEdges, lensProjectId, quickFilter,
    }),
    [pages, resolveTarget, vault, projects, folderLabels, lang, initialScope, initialFocusPath, activePath, showIndexEdges, lensProjectId, quickFilter],
  )

  useEffect(() => { setNodeOverrides({}) }, [model])

  const liveNodes = useMemo(
    () => model.pages.map((n) => (nodeOverrides[n.path] ? { ...n, ...nodeOverrides[n.path] } : n)),
    [model.pages, nodeOverrides],
  )
  const liveNodeByPath = useMemo(() => new Map(liveNodes.map((n) => [n.path, n])), [liveNodes])
  const liveClusters = useMemo(() => computeClusterAuras(model.clusters, liveNodes), [model.clusters, liveNodes])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const searchMatches = useMemo(() => {
    if (!normalizedQuery) return new Set<string>()
    const hits = new Set<string>()
    for (const node of model.pages) {
      const hay = [node.title, node.path, node.summary, node.folderLabel, ...node.tags].join(' ').toLowerCase()
      if (hay.includes(normalizedQuery)) hits.add(node.path)
    }
    return hits
  }, [model.pages, normalizedQuery])

  const selectedNode = selectedPath ? liveNodeByPath.get(selectedPath) ?? null : null
  const drawerOpen = Boolean(selectedNode)
  const hoveredNode = hovered && !isDragging ? liveNodeByPath.get(hovered.path) ?? null : null
  const spotlightPath = hoveredNode?.path ?? selectedNode?.path ?? null

  const spotlightSet = useMemo(() => {
    if (!spotlightPath) return null
    const set = new Set<string>([spotlightPath])
    for (const e of model.edges) {
      if (e.source === spotlightPath) set.add(e.target)
      else if (e.target === spotlightPath) set.add(e.source)
    }
    return set
  }, [spotlightPath, model.edges])

  const fitViewport = useCallback(
    (targetPaths?: ReadonlyArray<string>, customNodes?: ReadonlyArray<LayoutPageNode>, reserveDrawer?: boolean) => {
      const pool = customNodes ?? liveNodes
      if (!pool.length) return
      const picked = targetPaths?.length ? pool.filter((n) => targetPaths.includes(n.path)) : pool
      const targetNodes = picked.length > 0 ? picked : pool
      const b = computeGraphBounds(targetNodes, targetPaths?.length ? [] : liveClusters)
      const drawerReserve = (reserveDrawer ?? drawerOpen) && size.width > 640 ? 308 : 0
      const availW = Math.max(160, size.width - drawerReserve - 48), availH = Math.max(160, size.height - 96)
      const k = clampZoom(Math.min(targetPaths?.length ? 1.35 : 1.18, Math.min(availW / Math.max(120, b.width), availH / Math.max(120, b.height))))
      setView({ tx: (size.width - drawerReserve) / 2 - ((b.minX + b.maxX) / 2) * k, ty: size.height / 2 + 14 - ((b.minY + b.maxY) / 2) * k, k })
    },
    [liveNodes, liveClusters, size.width, size.height, drawerOpen],
  )

  const prevDrawerOpenRef = useRef(drawerOpen)
  useEffect(() => { if (model.pages.length) fitViewport(initialFocusPath ? [initialFocusPath] : undefined, model.pages) }, [model, initialFocusPath, size.width, size.height])
  useEffect(() => { if (normalizedQuery && searchMatches.size > 0) fitViewport([...searchMatches]) }, [normalizedQuery, searchMatches])
  useEffect(() => {
    if (prevDrawerOpenRef.current === drawerOpen) return
    prevDrawerOpenRef.current = drawerOpen
    if (liveNodes.length) fitViewport(normalizedQuery && searchMatches.size > 0 ? [...searchMatches] : undefined, undefined, drawerOpen)
  }, [drawerOpen, fitViewport, liveNodes.length, normalizedQuery, searchMatches])
  useEffect(() => {
    if (!selectedPath && !searchOpen) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || filterOpen) return
      if (selectedPath) setSelectedPath(null)
      else if (searchOpen && !searchQuery) setSearchOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedPath, searchOpen, searchQuery, filterOpen])

  const zoomAt = useCallback((factor: number, ax: number, ay: number) => {
    setView((prev) => {
      const nextK = clampZoom(prev.k * factor)
      return { tx: ax - ((ax - prev.tx) / prev.k) * nextK, ty: ay - ((ay - prev.ty) / prev.k) * nextK, k: nextK }
    })
  }, [])

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault()
      const rect = svg.getBoundingClientRect()
      zoomAt(Math.exp(-ev.deltaY * 0.0014), ev.clientX - rect.left, ev.clientY - rect.top)
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [model.pages.length, zoomAt])

  const zoomAtCenter = (factor: number) => zoomAt(factor, size.width / 2, size.height / 2)

  const handleSvgPointerDown = (ev: React.PointerEvent<SVGSVGElement>) => {
    if (ev.button !== 0) return
    const nodeEl = (ev.target as Element | null)?.closest<SVGGElement>('[data-node-path]')
    const node = nodeEl?.dataset.nodePath ? liveNodeByPath.get(nodeEl.dataset.nodePath) : undefined
    dragRef.current = {
      kind: node ? 'node' : 'pan', pointerId: ev.pointerId, startX: ev.clientX, startY: ev.clientY,
      moved: false, nodePath: node?.path, origTx: view.tx, origTy: view.ty, origNodeX: node?.x ?? 0, origNodeY: node?.y ?? 0,
    }
    ev.currentTarget.setPointerCapture(ev.pointerId)
  }

  const handleSvgPointerMove = (ev: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== ev.pointerId) return
    const dx = ev.clientX - drag.startX, dy = ev.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) { drag.moved = true; setIsDragging(true); setHovered(null) }
    if (!drag.moved) return
    if (drag.kind === 'pan') setView((prev) => ({ ...prev, tx: drag.origTx + dx, ty: drag.origTy + dy }))
    else if (drag.nodePath) {
      const path = drag.nodePath
      setNodeOverrides((prev) => ({ ...prev, [path]: { x: Math.round((drag.origNodeX + dx / view.k) * 10) / 10, y: Math.round((drag.origNodeY + dy / view.k) * 10) / 10 } }))
    }
  }

  const finishPointer = (ev: React.PointerEvent<SVGSVGElement>, cancelled: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== ev.pointerId) return
    dragRef.current = null; setIsDragging(false)
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId)
    if (cancelled || drag.moved) return
    if (drag.kind === 'node' && drag.nodePath) { setHovered(null); setSelectedPath(drag.nodePath) }
    else if (drag.kind === 'pan') setSelectedPath(null)
  }

  const updateHoverPos = (path: string, ev: React.PointerEvent<SVGGElement>) => {
    if (isDragging) return
    const rect = containerRef.current?.getBoundingClientRect()
    if (rect) setHovered({ path, x: ev.clientX - rect.left, y: ev.clientY - rect.top })
  }

  const focusNodeFromDrawer = useCallback((path: string) => {
    setHovered(null)
    if (!liveNodeByPath.has(path)) setQuickFilter('all')
    setSelectedPath(path)
    fitViewport([path], undefined, true)
  }, [liveNodeByPath, fitViewport])

  const drawerLinks = useMemo(() => {
    if (!selectedNode) return { incoming: [] as LayoutPageNode[], outgoing: [] as LayoutPageNode[] }
    const resolveList = (paths?: string[]): LayoutPageNode[] =>
      (paths ?? []).map((p) => {
        const hit = liveNodeByPath.get(p)
        if (hit) return hit
        const raw = pages.find((x) => x.path === p)
        return raw ? { ...selectedNode, id: raw.path, path: raw.path, title: raw.title || raw.path, folderLabel: raw.path.includes('/') ? raw.path.split('/')[0]! : tr('根目录与索引') } : null
      }).filter((x): x is LayoutPageNode => Boolean(x))
    return { incoming: resolveList(model.incomingByPath.get(selectedNode.path)), outgoing: resolveList(model.outgoingByPath.get(selectedNode.path)) }
  }, [selectedNode, liveNodeByPath, model.incomingByPath, model.outgoingByPath, pages, tr])

  const filterItems: Array<{ value: GraphQuickFilter; label: string; count: number }> = [
    { value: 'all', label: tr('全部'), count: model.filterCounts.all },
    { value: 'resident', label: tr('AI 自动加载'), count: model.filterCounts.resident },
    { value: 'stale', label: tr('需复核'), count: model.filterCounts.stale },
    { value: 'orphan', label: tr('孤立页'), count: model.filterCounts.orphan },
    { value: 'broken', label: tr('含断链'), count: model.filterCounts.broken },
  ]
  const hasNodes = liveNodes.length > 0, hasHubEdges = model.hubIndexPaths.size > 0
  const resetFilters = () => { setQuickFilter('all'); setSearchQuery(''); setSearchOpen(false) }

  return (
    <section
      ref={containerRef}
      aria-label={tr('知识图谱')}
      data-testid="wiki-knowledge-graph"
      className={cn('relative h-[min(76dvh,720px)] min-h-[480px] w-full overflow-hidden rounded-card bg-ground', className)}
    >
      {hasNodes ? (
        <svg
          ref={svgRef}
          aria-label={tr('知识图谱')}
          onPointerDown={handleSvgPointerDown}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={(ev) => finishPointer(ev, false)}
          onPointerCancel={(ev) => finishPointer(ev, true)}
          className={cn('tycho-graph-svg', isDragging && 'is-dragging')}
        >
          <defs>
            <pattern id={gridId} width="24" height="24" patternUnits="userSpaceOnUse">
              <circle cx="1.5" cy="1.5" r="1" fill="var(--stroke-default)" fillOpacity={0.55} />
            </pattern>
            {[
              { id: arrIntraId, fill: 'var(--stroke-strong)', sz: 5 },
              { id: arrCrossId, fill: 'var(--accent)', sz: 5.5 },
              { id: arrActiveId, fill: 'var(--accent)', sz: 6 },
            ].map((m) => (
              <marker key={m.id} id={m.id} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth={m.sz} markerHeight={m.sz} orient="auto">
                <path d="M 0 1 L 7 4 L 0 7 z" fill={m.fill} />
              </marker>
            ))}
          </defs>

          <rect width="100%" height="100%" fill={`url(#${gridId})`} />

          <g transform={`translate(${view.tx}, ${view.ty}) scale(${view.k})`}>
            <g className="clusters">
              {liveClusters.map((c) => {
                const colorVar = getFolderColorVar(c.folder, c.colorIndex)
                const hasSpot = !spotlightSet || liveNodes.some((n) => n.folder === c.folder && spotlightSet.has(n.path))
                const lensOutside = Boolean(activeLensProject && c.lensState === 'outside')
                const strokeVar = c.lensState === 'write' ? 'var(--accent)' : c.lensState === 'read' ? 'var(--status-info-fg)' : colorVar
                return (
                  <g
                    key={c.id} data-cluster-folder={c.folder}
                    className={cn('tycho-graph-aura', !hasSpot && 'tycho-graph-dimmed', hasSpot && lensOutside && 'tycho-graph-lens-outside')}
                  >
                    <ellipse
                      cx={c.cx} cy={c.cy} rx={c.rx} ry={c.ry}
                      fill={colorVar} fillOpacity={0.06} stroke={strokeVar}
                      strokeOpacity={c.lensState === 'write' || c.lensState === 'read' ? 0.36 : 0.14}
                      strokeWidth={c.lensState === 'write' ? 1.4 : 1}
                      strokeDasharray={c.lensState === 'read' ? '4 3' : undefined}
                    />
                    <text x={c.cx} y={c.cy - c.ry + 16} textAnchor="middle" className="tycho-graph-watermark">{c.label}</text>
                  </g>
                )
              })}
            </g>

            <g className="edges tycho-graph-edges">
              {model.edges.map((e) => {
                const src = liveNodeByPath.get(e.source), tgt = liveNodeByPath.get(e.target)
                if (!src || !tgt) return null
                const touchesSpot = Boolean(spotlightPath && (e.source === spotlightPath || e.target === spotlightPath))
                const touchesSearch = Boolean(normalizedQuery && (searchMatches.has(e.source) || searchMatches.has(e.target)))
                const lensOutside = Boolean(activeLensProject && (src.lensState === 'outside' || tgt.lensState === 'outside'))
                const dimmed = (Boolean(spotlightPath) && !touchesSpot) || (!spotlightPath && Boolean(normalizedQuery) && !touchesSearch) || (!spotlightPath && lensOutside)
                const stroke = touchesSpot || e.crossFolder ? 'var(--accent)' : 'var(--stroke-strong)'
                const marker = touchesSpot ? arrActiveId : e.crossFolder ? arrCrossId : arrIntraId
                return (
                  <path
                    key={e.id} d={buildCurvedEdgePath(src.x, src.y, tgt.x, tgt.y, src.radius, tgt.radius)}
                    stroke={stroke} strokeWidth={touchesSpot ? 1.9 : e.crossFolder ? 1.35 : 1.05}
                    strokeDasharray={e.isIndexEdge ? '4 3' : undefined}
                    markerEnd={`url(#${marker})`}
                    className={cn('tycho-graph-edge', dimmed && 'tycho-graph-dimmed')}
                  />
                )
              })}
            </g>

            <g className="nodes">
              {liveNodes.map((node) => {
                const colorVar = getFolderColorVar(node.folder, node.colorIndex)
                const isSelected = selectedNode?.path === node.path, isSearchHit = Boolean(normalizedQuery && searchMatches.has(node.path))
                const dimmedBySpot = Boolean(spotlightSet && !spotlightSet.has(node.path))
                const dimmedBySearch = !spotlightSet && Boolean(normalizedQuery) && !isSearchHit
                const dimmedByLens = !spotlightSet && Boolean(activeLensProject && node.lensState === 'outside')
                const labelBold = isSelected || spotlightPath === node.path || isSearchHit
                const nodeCls = cn(
                  'tycho-graph-node',
                  dimmedBySpot || dimmedBySearch ? 'tycho-graph-dimmed' : dimmedByLens ? 'tycho-graph-lens-outside' : node.deprecated ? 'tycho-graph-deprecated' : undefined,
                )
                return (
                  <g
                    key={node.path} data-node-path={node.path} data-lens-state={node.lensState} transform={`translate(${node.x}, ${node.y})`}
                    role="button" tabIndex={0} aria-label={`${node.title} (${node.folderLabel})`} aria-pressed={isSelected}
                    onPointerEnter={(ev) => updateHoverPos(node.path, ev)} onPointerMove={(ev) => updateHoverPos(node.path, ev)}
                    onPointerLeave={() => setHovered((cur) => (cur?.path === node.path ? null : cur))}
                    onDoubleClick={(ev) => { ev.stopPropagation(); onSelectPage(node.path) }}
                    onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setHovered(null); setSelectedPath(node.path) } }}
                    className={nodeCls}
                  >
                    <circle r={Math.max(16, node.radius + 7)} fill="transparent" />
                    {node.lensResident && <circle r={node.radius + 6.8} fill="var(--status-info-fg)" fillOpacity={0.18} />}
                    {node.lensState === 'write' && <circle r={node.radius + 4.4} fill="none" stroke="var(--accent)" strokeWidth={1.75} />}
                    {node.lensState === 'read' && <circle r={node.radius + 4.4} fill="none" stroke="var(--status-info-fg)" strokeWidth={1.5} strokeDasharray="3 2.5" />}
                    {node.resident && <circle r={node.radius + 2.8} fill="none" stroke="var(--status-info-fg)" strokeWidth={1.2} />}
                    {node.stale && <circle r={node.radius + 3.6} fill="none" stroke="var(--status-warning-fg)" strokeWidth={1.25} strokeDasharray="2.5 2" />}
                    {(isSelected || isSearchHit || node.path === activePath) && (
                      <circle r={node.radius + 5} fill="none" stroke="var(--accent)" strokeWidth={isSelected ? 2 : 1.4} />
                    )}
                    <circle r={node.radius} fill={colorVar} stroke="var(--surface-canvas)" strokeWidth={1.6} className="tycho-graph-dot" />
                    {node.brokenLinks.length > 0 && <circle cx={node.radius * 0.72} cy={-node.radius * 0.72} r={2.8} fill="var(--status-danger-fg)" stroke="var(--surface-canvas)" strokeWidth={1} />}
                    <text y={node.radius + 14} textAnchor="middle" className={cn('tycho-graph-label', labelBold && 'is-emphasized')}>{node.shortLabel}</text>
                  </g>
                )
              })}
            </g>
          </g>
        </svg>
      ) : (
        <div className="flex h-full items-center justify-center p-6">
          <EmptyState
            icon={<Network className="h-5 w-5" aria-hidden="true" />}
            title={pages.length === 0 ? tr('当前目录下还没有页面。') : tr('没有符合筛选条件的页面')}
            description={pages.length === 0 ? tr('暂无图谱连线') : undefined}
            action={pages.length > 0 ? (
              <Button size="sm" onClick={resetFilters}><RotateCcw className={ICO} aria-hidden="true" /><span>{tr('重置筛选')}</span></Button>
            ) : undefined}
          />
        </div>
      )}

      {/* Single Floating Translucent Top Control Bar */}
      <div className={cn('absolute left-3 top-3 z-10 flex max-w-[calc(100%-24px)] flex-wrap items-center gap-1', FLOAT_BAR_CLS, selectedNode && 'sm:max-w-[calc(100%-324px)]')}>
        {vault && activeProjects.length > 0 && (
          <div className="flex items-center gap-1 pl-1">
            <FolderGit2 className={`${ICO} shrink-0 text-content-secondary`} aria-hidden="true" />
            <div className="w-[148px]">
              <Select size="sm" ariaLabel={tr('项目视角')} value={lensProjectId} options={lensOptions} onValueChange={setLensProjectId} />
            </div>
          </div>
        )}

        {hasHubEdges && (
          <Tooltip content={showIndexEdges ? tr('隐藏索引连线') : tr('显示索引连线')}>
            <Button size="sm" variant="ghost" active={showIndexEdges} aria-pressed={showIndexEdges} onClick={() => setShowIndexEdges((p) => !p)}>
              {showIndexEdges ? <Eye className={ICO} aria-hidden="true" /> : <EyeOff className={ICO} aria-hidden="true" />}
              <span className="hidden sm:inline">{tr('索引连线')}</span>
              {!showIndexEdges && model.suppressedIndexEdgeCount > 0 && (
                <span className="rounded-chip bg-subtle px-1 text-micro text-content-secondary tabular">{model.suppressedIndexEdgeCount}</span>
              )}
            </Button>
          </Tooltip>
        )}

        <Popover
          open={filterOpen} onOpenChange={setFilterOpen} align="start" side="bottom" className="w-[216px] p-1.5"
          trigger={
            <Button size="sm" variant="ghost" active={quickFilter !== 'all'} aria-label={tr('节点筛选')}>
              <span className="relative inline-flex">
                <SlidersHorizontal className={ICO} aria-hidden="true" />
                {quickFilter !== 'all' && <span aria-hidden="true" className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-pill bg-accent" />}
              </span>
              <span className="hidden sm:inline">{tr('筛选')}</span>
            </Button>
          }
        >
          <div role="radiogroup" aria-label={tr('节点筛选')} className="flex flex-col gap-0.5">
            {filterItems.map((item) => {
              const active = quickFilter === item.value
              return (
                <button
                  key={item.value} type="button" role="radio" aria-checked={active}
                  onClick={() => { setQuickFilter(item.value); setFilterOpen(false) }}
                  className={cn(
                    'flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2 py-1 text-caption cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                    active ? 'bg-selected font-semibold text-accent' : 'text-content hover:bg-hover',
                  )}
                >
                  <span className="inline-flex items-center gap-1.5"><Check className={cn('h-3 w-3', !active && 'invisible')} aria-hidden="true" /><span>{item.label}</span></span>
                  <span className="text-micro text-content-tertiary tabular">{item.count}</span>
                </button>
              )
            })}
          </div>
        </Popover>

        {searchOpen || searchQuery ? (
          <div className="relative flex items-center">
            <Search className={`pointer-events-none absolute left-2 ${ICO} text-content-tertiary`} aria-hidden="true" />
            <input
              autoFocus type="text" role="searchbox" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
              aria-label={tr('搜索图谱节点…')} placeholder={tr('搜索图谱节点…')}
              className={cn(INPUT_CLS, 'min-h-[var(--control-sm)] w-[164px] sm:w-[196px] pl-7 pr-7 text-caption [@media(pointer:coarse)]:pr-11')}
            />
            <button type="button" aria-label={tr('清空')} onClick={() => { setSearchQuery(''); setSearchOpen(false) }} className={SEARCH_CLEAR_CLS}><X className="h-3 w-3" aria-hidden="true" /></button>
          </div>
        ) : (
          <Tooltip content={tr('搜索图谱节点…')}>
            <Button size="icon" variant="ghost" aria-label={tr('搜索图谱节点…')} onClick={() => setSearchOpen(true)} className={MICRO_BTN_CLS}><Search className={ICO} aria-hidden="true" /></Button>
          </Tooltip>
        )}

        <span className="hidden md:inline px-1.5 text-micro text-content-tertiary tabular">
          {normalizedQuery ? `${searchMatches.size}/${liveNodes.length}` : tr('{0} 页', liveNodes.length)}
        </span>
      </div>

      {/* Bottom-Left Floating Zoom & Fit Micro Controls */}
      {hasNodes && (
        <div role="group" aria-label={tr('画布缩放控制')} className={cn('absolute bottom-3 left-3 z-10', FLOAT_BAR_CLS)}>
          <Tooltip content={tr('放大')}><Button size="icon" variant="ghost" aria-label={tr('放大')} onClick={() => zoomAtCenter(1.22)} className={MICRO_BTN_CLS}><ZoomIn className={ICO} aria-hidden="true" /></Button></Tooltip>
          <Tooltip content={tr('缩小')}><Button size="icon" variant="ghost" aria-label={tr('缩小')} onClick={() => zoomAtCenter(0.82)} className={MICRO_BTN_CLS}><ZoomOut className={ICO} aria-hidden="true" /></Button></Tooltip>
          <Tooltip content={tr('适配居中')}><Button size="icon" variant="ghost" aria-label={tr('适配居中')} onClick={() => { setNodeOverrides({}); fitViewport(undefined, model.pages) }} className={MICRO_BTN_CLS}><LocateFixed className={ICO} aria-hidden="true" /></Button></Tooltip>
        </div>
      )}

      {hoveredNode && hovered && hoveredNode.path !== selectedPath && (
        <WikiGraphHoverTooltip
          node={hoveredNode} x={hovered.x} y={hovered.y} containerHeight={size.height}
          containerWidth={drawerOpen && size.width > 640 ? size.width - 308 : size.width}
        />
      )}

      {selectedNode && (
        <WikiGraphPreviewDrawer
          node={selectedNode} incoming={drawerLinks.incoming} outgoing={drawerLinks.outgoing}
          showIndexEdges={showIndexEdges} readOnly={readOnly}
          lensLabel={activeLensProject ? formatWikiProjectLabel(activeLensProject, projects) : undefined}
          lensState={selectedNode.lensState}
          onFocusNode={focusNodeFromDrawer} onOpenPage={onSelectPage} onEditPage={onEditPage}
          onClose={() => setSelectedPath(null)}
        />
      )}
    </section>
  )
}

export default WikiGraph
