import { Maximize2, Network } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Tooltip, cn } from '../ui/index.ts'
import { buildLocalRadialGraph } from './wiki-graph-layout.ts'
import type { FullPage, PageSummary } from './wiki-helpers.ts'

export type WikiLocalGraphProps = {
  page: FullPage
  allPages: PageSummary[]
  onSelectPath: (path: string) => void
  onOpenGraph: (focusPath?: string) => void
}

const PILL_H = 18
const VIEW_PAD = 6

function estimateTextWidth(text: string): number {
  let w = 0
  for (const ch of text) w += ch.charCodeAt(0) > 0x2e7f ? 10.2 : 6.2
  return Math.ceil(w)
}

export function WikiLocalGraph({ page, allPages, onSelectPath, onOpenGraph }: WikiLocalGraphProps) {
  const { tr } = useLocale()
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const outMarkerId = `wiki-local-out-${rawId}`
  const inMarkerId = `wiki-local-in-${rawId}`
  const [hoveredPath, setHoveredPath] = useState<string | null>(null)
  const [focusedPath, setFocusedPath] = useState<string | null>(null)
  const graph = useMemo(() => buildLocalRadialGraph(page, allPages), [page, allPages])

  useEffect(() => {
    setHoveredPath(null)
    setFocusedPath(null)
  }, [page.path])

  const neighborCount = Math.max(0, graph.nodes.length - 1)
  const totalNeighbors = neighborCount + graph.hiddenCount
  const showSparseLabels = neighborCount <= 4
  const activePath = hoveredPath ?? focusedPath
  const activeNeighbor = activePath ? graph.nodes.find((n) => !n.isCenter && n.path === activePath) ?? null : null

  const denseCallout = useMemo(() => {
    if (showSparseLabels || !activeNeighbor) return null
    const pillW = Math.min(graph.width - VIEW_PAD * 2, Math.max(36, estimateTextWidth(activeNeighbor.shortLabel) + 12))
    const cx = Math.max(VIEW_PAD + pillW / 2, Math.min(graph.width - VIEW_PAD - pillW / 2, activeNeighbor.x))
    const placeAbove = activeNeighbor.y <= graph.center.y
    const rawTop = placeAbove
      ? activeNeighbor.y - activeNeighbor.radius - PILL_H - 4
      : activeNeighbor.y + activeNeighbor.radius + 4
    const top = Math.max(4, Math.min(graph.height - PILL_H - 4, rawTop))
    return { x: cx - pillW / 2, y: top, width: pillW, textX: cx, textY: top + 12.5, label: activeNeighbor.shortLabel }
  }, [showSparseLabels, activeNeighbor, graph.width, graph.height, graph.center.y])

  return (
    <div data-testid="wiki-local-graph" className="flex w-full flex-col gap-2 rounded-card border border-border-subtle bg-rail/50 p-3">
      <div className="flex items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-content">
          <Network className="h-3.5 w-3.5 text-content-secondary" aria-hidden="true" />
          <span>{tr('局部图谱')}</span>
        </span>
        <Tooltip content={tr('在全图中查看')}>
          <Button
            size="icon" variant="ghost" aria-label={tr('在全图中查看')}
            onClick={() => onOpenGraph(page.path)}
            className="h-6 w-6 min-h-[24px] min-w-[24px]"
          >
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>

      {graph.nodes.length <= 1 ? (
        <div className="rounded-control border border-dashed border-border-subtle bg-card/60 px-2.5 py-3 text-center text-micro text-content-tertiary">
          {tr('暂无关联文档')}
        </div>
      ) : (
        <div className="overflow-hidden rounded-control border border-border-subtle bg-canvas">
          <svg viewBox={`0 0 ${graph.width} ${graph.height}`} aria-label={tr('局部图谱')} className="block h-[168px] w-full select-none">
            <defs>
              <marker id={outMarkerId} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--accent)" />
              </marker>
              <marker id={inMarkerId} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--stroke-strong)" />
              </marker>
            </defs>
            <g className="tycho-graph-edges">
              {graph.edges.map((edge) => {
                const active = activePath && (edge.source === activePath || edge.target === activePath)
                const isOut = edge.direction === 'outgoing'
                return (
                  <path
                    key={edge.id} d={edge.pathD}
                    stroke={isOut ? 'var(--accent)' : 'var(--stroke-strong)'}
                    strokeWidth={active ? 1.7 : 1.1}
                    markerEnd={`url(#${isOut ? outMarkerId : inMarkerId})`}
                    className={cn('tycho-graph-edge', Boolean(activePath && !active) && 'tycho-graph-dimmed')}
                  />
                )
              })}
            </g>
            <g>
              {graph.nodes.map((node) => {
                const dimmed = Boolean(activePath && !node.isCenter && activePath !== node.path)
                const activate = () => {
                  if (node.isCenter) return
                  setHoveredPath(null)
                  setFocusedPath(null)
                  onSelectPath(node.path)
                }
                const halfLabelW = showSparseLabels && !node.isCenter ? estimateTextWidth(node.shortLabel) / 2 : 0
                const clampedDx = showSparseLabels && !node.isCenter
                  ? Math.max(VIEW_PAD + halfLabelW, Math.min(graph.width - VIEW_PAD - halfLabelW, node.x)) - node.x
                  : 0
                const labelDy = node.y <= graph.center.y ? -(node.radius + 7) : node.radius + 14
                return (
                  <g
                    key={node.path} transform={`translate(${node.x}, ${node.y})`}
                    role={node.isCenter ? undefined : 'button'} tabIndex={node.isCenter ? undefined : 0}
                    aria-label={node.isCenter ? undefined : node.title}
                    onMouseEnter={() => { if (!node.isCenter) setHoveredPath(node.path) }}
                    onMouseLeave={() => setHoveredPath((cur) => (cur === node.path ? null : cur))}
                    onFocus={() => { if (!node.isCenter) setFocusedPath(node.path) }}
                    onBlur={() => setFocusedPath((cur) => (cur === node.path ? null : cur))}
                    onClick={activate}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate() } }}
                    className={cn(node.isCenter ? 'pointer-events-none' : 'tycho-graph-node', dimmed && 'tycho-graph-dimmed')}
                  >
                    <title>{node.title}</title>
                    {!node.isCenter && <circle r={11} fill="transparent" />}
                    {node.isCenter && <circle r={node.radius + 4} fill="var(--accent)" fillOpacity={0.16} />}
                    <circle r={node.radius} fill={node.colorVar} stroke="var(--surface-canvas)" strokeWidth={1.5} className="tycho-graph-dot" />
                    {showSparseLabels && !node.isCenter && (
                      <text x={clampedDx} y={labelDy} textAnchor="middle" className="tycho-graph-local-label">
                        {node.shortLabel}
                      </text>
                    )}
                  </g>
                )
              })}
            </g>
            {denseCallout && (
              <g className="pointer-events-none">
                <rect
                  x={denseCallout.x} y={denseCallout.y} width={denseCallout.width} height={PILL_H} rx={4}
                  fill="var(--surface-overlay)" stroke="var(--stroke-default)" strokeWidth={0.85}
                />
                <text x={denseCallout.textX} y={denseCallout.textY} textAnchor="middle" className="tycho-graph-local-label">
                  {denseCallout.label}
                </text>
              </g>
            )}
          </svg>
          <div
            data-testid="wiki-local-graph-caption"
            className="flex items-center justify-between gap-1.5 border-t border-border-subtle bg-rail/50 px-2.5 py-1.5 text-micro text-content-secondary"
          >
            <span className="min-w-0 flex-1 truncate" title={activeNeighbor?.title}>
              {activeNeighbor
                ? tr('点击跳转：{0}', activeNeighbor.title)
                : tr('悬浮查看 · {0} 个关联文档', totalNeighbors)}
            </span>
            {!activeNeighbor && graph.hiddenCount > 0 && (
              <span className="shrink-0 text-content-tertiary tabular">{`+${graph.hiddenCount}`}</span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
