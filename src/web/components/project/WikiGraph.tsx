import {
  Background, BackgroundVariant, Controls, MarkerType, MiniMap, ReactFlow,
  ReactFlowProvider, useReactFlow, type Edge, type NodeChangeset,
} from '@xyflow/react'
import { Eye, EyeOff, FolderGit2, Network, RotateCcw, Search, Sparkles, X } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { prefersReducedMotion } from '../../lib/chart-theme.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import {
  Button, EmptyState, INPUT_CLS, Lozenge, SegmentedControl, Select, cn, type SelectOption,
} from '../ui/index.ts'
import { WIKI_NODE_TYPES, WikiGraphPreviewDrawer, type WikiFlowNode } from '../wiki/WikiGraphNodes.tsx'
import {
  ALL_PROJECTS_LENS, buildWikiGraphModel, getActiveWikiProjects,
  type GraphQuickFilter, type GraphScope, type LayoutPageNode, type WikiGraphPage,
} from '../wiki/wiki-graph-layout.ts'
import { formatWikiProjectLabel, type Vault } from '../wiki/wiki-helpers.ts'

export type { WikiGraphPage }

export type WikiGraphProps = {
  pages: ReadonlyArray<WikiGraphPage>
  activePath: string
  onSelectPage: (path: string) => void
  onEditPage?: (path: string) => void
  resolveTarget: (curPath: string, rawLink: string) => string | null
  vault?: Vault
  projects?: ReadonlyArray<Project>
  currentProject?: Project
  folderLabels?: Readonly<Record<string, string>>
  readOnly?: boolean
  initialFocusPath?: string
  initialScope?: GraphScope
  className?: string
}

const ICO = 'h-3.5 w-3.5'
const CLEAR_BTN_CLS =
  'absolute right-1 [@media(pointer:coarse)]:right-0 inline-flex min-h-[24px] min-w-[24px] ' +
  '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] ' +
  'items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer'

function WikiGraphInner(props: WikiGraphProps) {
  const {
    pages, activePath, onSelectPage, onEditPage, resolveTarget, vault, projects = [],
    currentProject, folderLabels = {}, readOnly, initialFocusPath, initialScope, className,
  } = props
  const { tr, lang } = useLocale()
  const { resolved: themeMode } = useTheme()
  const headingId = useId()
  const rf = useReactFlow<WikiFlowNode, Edge>()

  const [scope, setScope] = useState<GraphScope>(initialScope ?? (initialFocusPath ? 'local' : 'global'))
  const [selectedPath, setSelectedPath] = useState<string | null>(initialFocusPath || null)
  const [showIndexEdges, setShowIndexEdges] = useState(false)
  const [lensProjectId, setLensProjectId] = useState<string>(currentProject?.id ?? ALL_PROJECTS_LENS)
  const [quickFilter, setQuickFilter] = useState<GraphQuickFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const mountedRef = useRef(false)

  useEffect(() => { setLensProjectId(currentProject?.id ?? ALL_PROJECTS_LENS) }, [currentProject?.id])
  useEffect(() => {
    if (initialFocusPath) { setSelectedPath(initialFocusPath); setScope(initialScope ?? 'local') }
    else if (initialScope) setScope(initialScope)
  }, [initialFocusPath, initialScope])

  const focusAnchor = selectedPath || activePath || initialFocusPath || ''
  const effectiveScope: GraphScope = scope === 'local' && !focusAnchor ? 'global' : scope
  const activeProjects = useMemo(() => getActiveWikiProjects(projects), [projects])
  const lensOptions = useMemo<SelectOption[]>(
    () => [
      { value: ALL_PROJECTS_LENS, label: tr('全部目录') },
      ...activeProjects.map((p) => ({ value: p.id, label: formatWikiProjectLabel(p, projects) })),
    ],
    [activeProjects, projects, tr],
  )
  const activeLensProject = useMemo(
    () => (lensProjectId !== ALL_PROJECTS_LENS ? activeProjects.find((p) => p.id === lensProjectId) : undefined),
    [lensProjectId, activeProjects],
  )

  const model = useMemo(
    () => buildWikiGraphModel({
      pages, resolveTarget, vault, projects, folderLabels, lang,
      scope: effectiveScope, focusPath: focusAnchor, showIndexEdges, lensProjectId, quickFilter,
    }),
    [pages, resolveTarget, vault, projects, folderLabels, lang, effectiveScope, focusAnchor, showIndexEdges, lensProjectId, quickFilter],
  )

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

  const selectedNode = selectedPath ? model.pageByPath.get(selectedPath) ?? null : null
  const activeNeighborSet = useMemo(() => {
    if (!selectedNode) return new Set<string>()
    const set = new Set<string>([selectedNode.path])
    for (const e of model.edges) {
      if (e.source === selectedNode.path) set.add(e.target)
      else if (e.target === selectedNode.path) set.add(e.source)
    }
    return set
  }, [selectedNode, model.edges])

  const flowNodes = useMemo<WikiFlowNode[]>(() => {
    const hasSearch = normalizedQuery.length > 0
    const hasSelection = Boolean(selectedNode)
    const hasLens = Boolean(activeLensProject)
    const activeGroupIds = new Set<string>()
    if (hasSelection) {
      for (const path of activeNeighborSet) {
        const p = model.pageByPath.get(path)
        if (p) activeGroupIds.add(p.parentId)
      }
    }
    const matchedGroupIds = new Set<string>()
    if (hasSearch) {
      for (const path of searchMatches) {
        const p = model.pageByPath.get(path)
        if (p) matchedGroupIds.add(p.parentId)
      }
    }

    const groupNodes: WikiFlowNode[] = model.groups.map((g) => ({
      id: g.id,
      type: 'domainGroup',
      position: { x: g.x, y: g.y },
      width: g.width,
      height: g.height,
      style: { width: g.width, height: g.height },
      selectable: false,
      focusable: false,
      draggable: false,
      zIndex: 0,
      data: {
        ...g,
        hasVault: Boolean(vault),
        dimmed: (hasLens && g.lensState === 'outside') || (hasSearch && !matchedGroupIds.has(g.id)) || (hasSelection && !activeGroupIds.has(g.id)),
      },
    }))

    const pageNodes: WikiFlowNode[] = model.pages.map((p) => {
      const isSelected = selectedNode?.path === p.path
      const isNeighbor = hasSelection && !isSelected && activeNeighborSet.has(p.path)
      const isSearchMatch = hasSearch && searchMatches.has(p.path)
      return {
        id: p.id,
        type: 'wikiPage',
        parentId: p.parentId,
        extent: 'parent',
        position: { x: p.x, y: p.y },
        width: p.width,
        height: p.height,
        style: { width: p.width, height: p.height },
        selected: isSelected,
        draggable: false,
        zIndex: isSelected || p.path === activePath ? 4 : 2,
        data: {
          ...p,
          isSelected,
          isActivePage: p.path === activePath,
          isNeighbor,
          isSearchMatch,
          dimmed: (hasLens && p.lensState === 'outside') || (hasSearch && !isSearchMatch) || (hasSelection && !isSelected && !isNeighbor),
        },
      }
    })
    return [...groupNodes, ...pageNodes]
  }, [model.groups, model.pages, model.pageByPath, vault, activePath, selectedNode, activeNeighborSet, normalizedQuery, searchMatches, activeLensProject])

  const flowEdges = useMemo<Edge[]>(() => {
    const hasSearch = normalizedQuery.length > 0
    const hasSelection = Boolean(selectedNode)
    const hasLens = Boolean(activeLensProject)
    return model.edges.map((e) => {
      const touchesSel = hasSelection && (e.source === selectedNode?.path || e.target === selectedNode?.path)
      const touchesSearch = hasSearch && (searchMatches.has(e.source) || searchMatches.has(e.target))
      const srcOutside = hasLens && model.pageByPath.get(e.source)?.lensState === 'outside'
      const tgtOutside = hasLens && model.pageByPath.get(e.target)?.lensState === 'outside'
      const dimmed = (hasSelection && !touchesSel) || (hasSearch && !touchesSearch) || (hasLens && (srcOutside || tgtOutside))
      const strokeColor = touchesSel || e.crossFolder ? 'var(--accent)' : 'var(--stroke-strong)'
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle,
        targetHandle: e.targetHandle,
        type: 'default',
        interactionWidth: 0,
        selectable: false,
        focusable: false,
        zIndex: 1,
        className: dimmed ? 'tycho-edge-dimmed' : undefined,
        style: {
          stroke: strokeColor,
          strokeWidth: touchesSel ? 2.25 : e.crossFolder ? 1.75 : 1.25,
          strokeDasharray: e.isIndexEdge ? '4 4' : undefined,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: e.crossFolder || touchesSel ? 14 : 11,
          height: e.crossFolder || touchesSel ? 14 : 11,
          color: strokeColor,
        },
      }
    })
  }, [model.edges, model.pageByPath, selectedNode, normalizedQuery, searchMatches, activeLensProject])

  const fitNodes = useCallback((ids?: string[]) => {
    const duration = prefersReducedMotion() ? 0 : 240
    window.requestAnimationFrame(() => {
      if (ids && ids.length > 0) {
        void rf.fitView({ nodes: ids.map((id) => ({ id })), padding: 0.26, maxZoom: 1.15, duration })
      } else {
        void rf.fitView({ padding: 0.14, minZoom: 0.25, maxZoom: 1.15, duration })
      }
    })
  }, [rf])

  useEffect(() => {
    if (!model.pages.length) return
    if (!mountedRef.current) {
      mountedRef.current = true
      fitNodes(initialFocusPath ? [initialFocusPath] : undefined)
      return
    }
    fitNodes()
  }, [effectiveScope, quickFilter, vault?.id, model.pages.length, initialFocusPath, fitNodes])

  useEffect(() => {
    if (normalizedQuery && searchMatches.size > 0) fitNodes([...searchMatches])
  }, [normalizedQuery, searchMatches, fitNodes])

  useEffect(() => {
    if (!selectedPath) return
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setSelectedPath(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedPath])

  const handleNodesChange = useCallback((changes: NodeChangeset<WikiFlowNode>) => {
    let nextSelected: string | null | undefined
    for (const ch of changes.getByType('select')) {
      if (ch.selected && model.pageByPath.has(ch.id)) nextSelected = ch.id
      else if (!ch.selected && ch.id === selectedPath && nextSelected === undefined) nextSelected = null
    }
    if (nextSelected !== undefined) setSelectedPath(nextSelected)
  }, [model.pageByPath, selectedPath])

  const focusNodeFromDrawer = useCallback((path: string) => {
    if (!model.pageByPath.has(path)) { setQuickFilter('all'); setScope('global') }
    setSelectedPath(path)
    fitNodes([path])
  }, [model.pageByPath, fitNodes])

  const drawerLinks = useMemo(() => {
    if (!selectedNode) return { incoming: [] as LayoutPageNode[], outgoing: [] as LayoutPageNode[] }
    const resolveList = (paths: string[] | undefined): LayoutPageNode[] =>
      (paths ?? [])
        .map((p) => {
          const hit = model.pageByPath.get(p)
          if (hit) return hit
          const raw = pages.find((x) => x.path === p)
          if (!raw) return null
          return {
            ...selectedNode, id: raw.path, path: raw.path, title: raw.title || raw.path,
            folderLabel: raw.path.includes('/') ? raw.path.split('/')[0]! : tr('根目录与索引'),
          }
        })
        .filter((x): x is LayoutPageNode => Boolean(x))
    return {
      incoming: resolveList(model.incomingByPath.get(selectedNode.path)),
      outgoing: resolveList(model.outgoingByPath.get(selectedNode.path)),
    }
  }, [selectedNode, model.pageByPath, model.incomingByPath, model.outgoingByPath, pages, tr])

  const hasNodes = model.pages.length > 0
  const hasHubEdges = model.hubIndexPaths.size > 0
  const resetFilters = () => { setQuickFilter('all'); setSearchQuery(''); setScope('global') }

  return (
    <section aria-labelledby={headingId} className={cn('flex flex-col gap-3', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <Network className="h-4 w-4 text-accent" aria-hidden="true" />
          <h2 id={headingId} className="m-0 text-subtitle font-semibold text-content">{tr('知识图谱')}</h2>
          <Lozenge tone="neutral" className="tabular">{tr('{0} 页', model.pages.length)}</Lozenge>
          {hasHubEdges && (
            <Button size="sm" active={showIndexEdges} onClick={() => setShowIndexEdges((prev) => !prev)}>
              {showIndexEdges ? <EyeOff className={ICO} aria-hidden="true" /> : <Eye className={ICO} aria-hidden="true" />}
              <span>{showIndexEdges ? tr('隐藏索引连线') : tr('显示索引连线')}</span>
              {!showIndexEdges && model.suppressedIndexEdgeCount > 0 && (
                <span className="rounded-chip bg-subtle px-1 text-micro text-content-secondary tabular">
                  {model.suppressedIndexEdgeCount}
                </span>
              )}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {vault && activeProjects.length > 0 && (
            <div className="flex items-center gap-1.5">
              <FolderGit2 className={`${ICO} shrink-0 text-content-secondary`} aria-hidden="true" />
              <span className="hidden sm:inline text-caption text-content-secondary">{tr('项目视角')}</span>
              <div className="w-[176px]">
                <Select size="sm" ariaLabel={tr('项目视角')} value={lensProjectId} options={lensOptions} onValueChange={setLensProjectId} />
              </div>
            </div>
          )}
          <SegmentedControl<GraphScope>
            size="sm" ariaLabel={tr('知识图谱')} value={effectiveScope} onValueChange={setScope}
            options={[
              { value: 'global', label: tr('全局') },
              { value: 'local', label: tr('当前页邻域'), disabled: !focusAnchor },
            ]}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative flex min-w-[200px] max-w-[300px] flex-1 items-center">
          <Search className={`pointer-events-none absolute left-2.5 ${ICO} text-content-tertiary`} aria-hidden="true" />
          <input
            type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
            aria-label={tr('搜索图谱节点…')} placeholder={tr('搜索图谱节点…')}
            className={cn(INPUT_CLS, 'min-h-[var(--control-sm)] w-full pl-8 pr-7 text-caption [@media(pointer:coarse)]:pr-11')}
          />
          {searchQuery && (
            <button type="button" aria-label={tr('清空')} onClick={() => setSearchQuery('')} className={CLEAR_BTN_CLS}>
              <X className={ICO} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {normalizedQuery && (
            <Lozenge tone={searchMatches.size > 0 ? 'info' : 'warning'} className="tabular">
              {tr('已匹配 {0} / {1} 页', searchMatches.size, model.pages.length)}
            </Lozenge>
          )}
          <SegmentedControl<GraphQuickFilter>
            size="sm" ariaLabel={tr('节点筛选')} value={quickFilter} onValueChange={setQuickFilter}
            options={[
              { value: 'all', label: `${tr('全部')} ${model.filterCounts.all}` },
              { value: 'resident', label: `${tr('AI 自动加载')} ${model.filterCounts.resident}` },
              { value: 'stale', label: `${tr('需复核')} ${model.filterCounts.stale}` },
              { value: 'orphan', label: `${tr('孤立页')} ${model.filterCounts.orphan}` },
              { value: 'broken', label: `${tr('含断链')} ${model.filterCounts.broken}` },
            ]}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-micro text-content-secondary">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-0.5 w-4 rounded-pill bg-border-strong" />
            <span>{tr('同目录引用')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-0.5 w-4 rounded-pill bg-accent" />
            <span>{tr('跨目录引用')}</span>
          </span>
          {activeLensProject && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="h-2.5 w-2.5 rounded-chip border border-accent bg-accent-soft" />
                <span>{tr('可写')}</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="h-2.5 w-2.5 rounded-chip border border-dashed border-status-info-fg bg-status-info-bg" />
                <span>{tr('只读')}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Sparkles className="h-3 w-3 text-status-info-fg" aria-hidden="true" />
                <span>{tr('AI 自动加载')}</span>
              </span>
            </>
          )}
        </div>
        <span className="hidden md:inline text-content-tertiary">{tr('双击节点可直接打开阅读')}</span>
      </div>

      {!hasNodes ? (
        <EmptyState
          icon={<Network className="h-5 w-5" aria-hidden="true" />}
          title={pages.length === 0 ? tr('当前目录下还没有页面。') : tr('没有符合筛选条件的页面')}
          description={pages.length === 0 ? tr('暂无图谱连线') : undefined}
          action={
            pages.length > 0 ? (
              <Button size="sm" onClick={resetFilters}>
                <RotateCcw className={ICO} aria-hidden="true" />
                <span>{tr('重置筛选')}</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div
          data-testid="wiki-knowledge-graph"
          className="tycho-wiki-flow relative flex h-[min(70dvh,680px)] min-h-[460px] w-full overflow-hidden rounded-card border border-border-subtle bg-ground"
        >
          <div className="relative min-w-0 flex-1 overflow-hidden">
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={WIKI_NODE_TYPES}
              forceColorMode={themeMode}
              zIndexMode="manual"
              fitView
              fitViewOptions={{ padding: 0.14, minZoom: 0.25, maxZoom: 1.15 }}
              minZoom={0.2}
              maxZoom={1.8}
              nodesDraggable={false}
              nodesConnectable={false}
              edgesFocusable={false}
              edgesReconnectable={false}
              elementsSelectable
              proOptions={{ hideAttribution: true }}
              onNodesChange={handleNodesChange}
              onNodeClick={(_, node) => { if (node.type === 'wikiPage') setSelectedPath(node.id) }}
              onNodeDoubleClick={(_, node) => { if (node.type === 'wikiPage') onSelectPage(node.id) }}
              onPaneClick={() => setSelectedPath(null)}
            >
              <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} />
              <Controls showInteractive={false} position="bottom-left" aria-label={tr('画布缩放控制')} />
              <MiniMap<WikiFlowNode>
                position="bottom-right"
                className="hidden xl:block"
                style={{ width: 160, height: 108 }}
                pannable
                zoomable
                ariaLabel={tr('图谱缩略图')}
                nodeColor={(n) => {
                  if (n.type === 'domainGroup') return 'var(--surface-subtle)'
                  if (n.data.isSelected || n.data.lensState === 'write') return 'var(--accent)'
                  if (n.data.lensState === 'read' || n.data.resident) return 'var(--status-info-fg)'
                  return 'var(--surface-card)'
                }}
                nodeStrokeColor={(n) => (n.type === 'domainGroup' ? 'var(--stroke-default)' : 'var(--stroke-strong)')}
              />
            </ReactFlow>
          </div>

          {selectedNode && (
            <WikiGraphPreviewDrawer
              node={selectedNode}
              incoming={drawerLinks.incoming}
              outgoing={drawerLinks.outgoing}
              showIndexEdges={showIndexEdges}
              readOnly={readOnly}
              lensLabel={activeLensProject ? formatWikiProjectLabel(activeLensProject, projects) : undefined}
              lensState={selectedNode.lensState}
              onFocusNode={focusNodeFromDrawer}
              onOpenPage={onSelectPage}
              onEditPage={onEditPage}
              onClose={() => setSelectedPath(null)}
            />
          )}
        </div>
      )}
    </section>
  )
}

/**
 * Strictly lazy-only `@xyflow/react` Structured Domain Map for Tycho Wiki.
 * Loaded only when Graph view opens (0 B added to `dist/app.js`).
 */
export function WikiGraph(props: WikiGraphProps) {
  return (
    <ReactFlowProvider>
      <WikiGraphInner {...props} />
    </ReactFlowProvider>
  )
}

export default WikiGraph
