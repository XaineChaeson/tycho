import {
  forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY,
  type SimulationLinkDatum, type SimulationNodeDatum,
} from 'd3-force'
import type { Project } from '../../../contracts/api.ts'
import type { Language } from '../../i18n.ts'
import {
  PINNED_WIKI_PATHS, formatWikiProjectLabel, humanizeFolderPath, normalizeFolderPrefix,
  resolveEffectiveAccess, resolveWikiTarget, type FullPage, type PageSummary, type Vault,
} from './wiki-helpers.ts'

export const ALL_PROJECTS_LENS = '__all__'
export const FORCE_SIMULATION_TICKS = 180
export const MIN_NODE_RADIUS = 5.5, MAX_NODE_RADIUS = 11
export const LOCAL_GRAPH_W = 212, LOCAL_GRAPH_H = 168, MAX_LOCAL_NEIGHBORS = 12

export type GraphScope = 'global' | 'local'
export type GraphQuickFilter = 'all' | 'resident' | 'stale' | 'orphan' | 'broken'
export type LensAccessState = 'none' | 'write' | 'read' | 'outside'

export type WikiGraphPage = {
  page_id: string; path: string; title: string; summary?: string; status?: string
  loading?: string; always_load?: boolean; tags?: string[]; stale?: boolean
  links?: string[]; updated_at?: string
}
export type MountedProjectBadge = { projectId: string; label: string; mode: 'write' | 'read'; inherited?: boolean }
export type GraphEdgeRecord = {
  id: string; source: string; target: string
  sourceFolder: string; targetFolder: string; crossFolder: boolean; isIndexEdge: boolean
}
export type ClusterAuraMeta = {
  id: string; folder: string; label: string; colorIndex: number
  pageCount: number; mountedProjects: MountedProjectBadge[]; lensState: LensAccessState
}
export type LayoutClusterAura = ClusterAuraMeta & {
  cx: number; cy: number; rx: number; ry: number; minX: number; minY: number; maxX: number; maxY: number
}
export type LayoutPageNode = {
  id: string; path: string; folder: string; folderLabel: string; colorIndex: number
  title: string; shortLabel: string; summary: string; tags: string[]
  resident: boolean; stale: boolean; deprecated: boolean; isHubIndex: boolean
  brokenLinks: string[]; inDeg: number; outDeg: number; rawInDeg: number; rawOutDeg: number
  lensState: LensAccessState; lensResident: boolean; mountedProjects: MountedProjectBadge[]
  x: number; y: number; radius: number
}
export type GraphBounds = { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number }
export type WikiGraphModel = {
  clusters: LayoutClusterAura[]; pages: LayoutPageNode[]; edges: GraphEdgeRecord[]
  allResolvedEdges: Array<{ source: string; target: string; isIndexEdge: boolean }>
  hubIndexPaths: Set<string>; suppressedIndexEdgeCount: number
  incomingByPath: Map<string, string[]>; outgoingByPath: Map<string, string[]>
  visibleNeighbors: Map<string, Set<string>>; pageByPath: Map<string, LayoutPageNode>
  filterCounts: Record<GraphQuickFilter, number>; bounds: GraphBounds
}
export type BuildWikiGraphInput = {
  pages: ReadonlyArray<WikiGraphPage>
  resolveTarget: (curPath: string, rawLink: string) => string | null
  vault?: Vault; projects?: ReadonlyArray<Project>; folderLabels?: Readonly<Record<string, string>>
  lang?: Language; scope: GraphScope; focusPath?: string
  showIndexEdges: boolean; lensProjectId?: string; quickFilter?: GraphQuickFilter
}
export type LocalGraphNode = {
  path: string; title: string; shortLabel: string; colorVar: string
  x: number; y: number; radius: number; isCenter: boolean
  relation: 'center' | 'outgoing' | 'incoming' | 'both'
}
export type LocalGraphEdge = { id: string; source: string; target: string; direction: 'outgoing' | 'incoming'; pathD: string }
export type LocalRadialGraph = {
  width: number; height: number; center: LocalGraphNode
  nodes: LocalGraphNode[]; edges: LocalGraphEdge[]; hiddenCount: number
}

type SimNode = SimulationNodeDatum & { id: string; folder: string; anchorX: number; anchorY: number; radius: number }
type SimLink = SimulationLinkDatum<SimNode> & { crossFolder: boolean; isIndexEdge: boolean }

const CHART_COLOR_VARS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)'] as const
const round1 = (n: number) => Math.round(n * 10) / 10

export function getDomainFolder(path: string): string {
  const parts = path.replaceAll('\\', '/').replace(/^\/+/, '').split('/').filter(Boolean)
  if (parts.length <= 1) return '/'
  return parts[0] === 'projects' && parts.length >= 3 ? `projects/${parts[1]}` : parts[0]!
}

export function hashFolderColorIndex(folder: string): number {
  if (folder === '/') return 0
  let h = 0
  for (let i = 0; i < folder.length; i++) h = (h * 31 + folder.charCodeAt(i)) >>> 0
  return h % 5
}

export function getFolderColorVar(folder: string, colorIndex?: number): string {
  if (folder === '/') return 'var(--accent)'
  const idx = colorIndex ?? hashFolderColorIndex(folder)
  return CHART_COLOR_VARS[((idx % 5) + 5) % 5]!
}

export function computeNodeRadius(degree: number): number {
  return round1(Math.min(MAX_NODE_RADIUS, Math.max(MIN_NODE_RADIUS, MIN_NODE_RADIUS + Math.sqrt(Math.max(0, degree)) * 1.65)))
}

export function truncateNodeLabel(title: string, maxChars = 18): string {
  const clean = title.trim(), chars = Array.from(clean)
  return chars.length <= maxChars ? clean : `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`
}

export function matchesWikiPrefix(path: string, rawPrefix: string): boolean {
  const cleanPath = path.replaceAll('\\', '/').replace(/^\/+/, ''), cleanPrefix = normalizeFolderPrefix(rawPrefix)
  if (!cleanPrefix) return false
  return /\.md$/i.test(cleanPrefix) ? cleanPath === cleanPrefix : cleanPath === cleanPrefix || cleanPath.startsWith(`${cleanPrefix}/`)
}

export function getActiveWikiProjects(projects: ReadonlyArray<Project>): Project[] {
  const byId = new Map(projects.map((p) => [p.id, p]))
  return projects.filter((p) => !p.archived && (!p.parent || Boolean(byId.get(p.parent) && !byId.get(p.parent)!.archived)))
}

function getOwnerRooms(project: Project, allProjects: ReadonlyArray<Project>): Set<string> {
  const rooms = new Set<string>([project.id])
  let cur = project.parent
  while (cur && !rooms.has(cur)) { rooms.add(cur); cur = allProjects.find((p) => p.id === cur)?.parent }
  return rooms
}

export function classifyPageAccessForProject(
  pagePath: string, vault: Vault | undefined, project: Project | undefined, allProjects: ReadonlyArray<Project>,
): Exclude<LensAccessState, 'none'> {
  if (!vault || !project) return 'outside'
  const access = resolveEffectiveAccess(vault, project, allProjects)
  if (access.mode === 'none') return 'outside'
  const cleanPath = pagePath.replaceAll('\\', '/').replace(/^\/+/, '')
  const roomMatch = /^projects\/([^/]+)\//i.exec(cleanPath)
  if (roomMatch && !getOwnerRooms(project, allProjects).has(roomMatch[1]!)) return 'outside'
  const canRead = access.readPrefixes === undefined || access.readPrefixes.some((pre) => matchesWikiPrefix(cleanPath, pre))
  if (!canRead) return 'outside'
  if (access.pinnedCommit || !access.writable) return 'read'
  return access.writePrefixes === undefined || access.writePrefixes.some((pre) => matchesWikiPrefix(cleanPath, pre)) ? 'write' : 'read'
}

function folderPrefixMatchesExplicitGrant(folder: string, folderPagePaths: ReadonlyArray<string>, rawPrefix: string): boolean {
  const pre = normalizeFolderPrefix(rawPrefix)
  if (!pre) return false
  if (folder === '/') return folderPagePaths.some((p) => matchesWikiPrefix(p, pre))
  return matchesWikiPrefix(folder, pre) || matchesWikiPrefix(pre, folder) || folderPagePaths.some((p) => matchesWikiPrefix(p, pre))
}

function sortBadges(badges: MountedProjectBadge[]): MountedProjectBadge[] {
  return badges.sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === 'write' ? -1 : 1
    if (Boolean(a.inherited) !== Boolean(b.inherited)) return a.inherited ? 1 : -1
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
  })
}

export function computeFolderMountedProjects(
  folder: string, folderPagePaths: ReadonlyArray<string>, vault: Vault | undefined, allProjects: ReadonlyArray<Project>,
): MountedProjectBadge[] {
  if (!vault || !allProjects.length) return []
  const badges: MountedProjectBadge[] = []
  for (const proj of getActiveWikiProjects(allProjects)) {
    const access = resolveEffectiveAccess(vault, proj, allProjects)
    if (access.mode === 'none') continue
    const roomMatch = /^projects\/([^/]+)$/i.exec(folder)
    if (roomMatch && !getOwnerRooms(proj, allProjects).has(roomMatch[1]!)) continue
    const label = formatWikiProjectLabel(proj, allProjects), inherited = access.mode === 'inherited'
    const canRead = access.readPrefixes === undefined || access.readPrefixes.some((pre) => folderPrefixMatchesExplicitGrant(folder, folderPagePaths, pre))
    if (!canRead) continue
    if (!access.pinnedCommit && access.writable && Boolean(access.writePrefixes?.some((pre) => folderPrefixMatchesExplicitGrant(folder, folderPagePaths, pre)))) {
      badges.push({ projectId: proj.id, label, mode: 'write', inherited }); continue
    }
    if (access.readPrefixes !== undefined && access.readPrefixes.some((pre) => folderPrefixMatchesExplicitGrant(folder, folderPagePaths, pre))) {
      badges.push({ projectId: proj.id, label, mode: 'read', inherited }); continue
    }
    if (roomMatch && roomMatch[1] === proj.id) {
      badges.push({ projectId: proj.id, label, mode: !access.pinnedCommit && access.writable && access.writePrefixes === undefined ? 'write' : 'read', inherited })
    }
  }
  return sortBadges(badges)
}

export function computePageMountedProjects(
  pagePath: string, vault: Vault | undefined, allProjects: ReadonlyArray<Project>,
): MountedProjectBadge[] {
  if (!vault || !allProjects.length) return []
  const out: MountedProjectBadge[] = []
  for (const proj of getActiveWikiProjects(allProjects)) {
    const state = classifyPageAccessForProject(pagePath, vault, proj, allProjects)
    if (state === 'outside') continue
    const access = resolveEffectiveAccess(vault, proj, allProjects)
    out.push({ projectId: proj.id, label: formatWikiProjectLabel(proj, allProjects), mode: state, inherited: access.mode === 'inherited' })
  }
  return sortBadges(out)
}

export function detectHubIndexPaths(
  pages: ReadonlyArray<WikiGraphPage>, edges: ReadonlyArray<{ source: string; target: string }>,
): Set<string> {
  const total = pages.length, outCounts = new Map<string, number>()
  for (const e of edges) outCounts.set(e.source, (outCounts.get(e.source) ?? 0) + 1)
  const hubs = new Set<string>()
  for (const p of pages) {
    const norm = p.path.replaceAll('\\', '/').replace(/^\/+/, ''), outCount = outCounts.get(p.path) ?? 0
    if (!norm.includes('/') && outCount >= 5 && outCount * 2 >= total) hubs.add(p.path)
  }
  return hubs
}

function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function computeClusterAnchors(folders: ReadonlyArray<string>, totalPages: number): Map<string, { x: number; y: number }> {
  const anchors = new Map<string, { x: number; y: number }>()
  if (!folders.length) return anchors
  if (folders.length === 1) return anchors.set(folders[0]!, { x: 0, y: 0 })
  const domains = folders.filter((f) => f !== '/')
  const hasRootHub = folders.includes('/') && domains.length >= 2
  const ring = hasRootHub ? domains : folders
  if (hasRootHub) anchors.set('/', { x: 0, y: 0 })
  const ringR = hasRootHub
    ? Math.max(210, 145 + ring.length * 26 + Math.sqrt(totalPages) * 24)
    : Math.max(165, 110 + ring.length * 28 + Math.sqrt(totalPages) * 20)
  const sx = hasRootHub ? 1.18 : 1.15, sy = hasRootHub ? 0.88 : 0.85
  ring.forEach((f, i) => {
    const a = !hasRootHub && ring.length === 2 ? i * Math.PI : -Math.PI / 2 + (i * Math.PI * 2) / ring.length
    anchors.set(f, { x: Math.cos(a) * ringR * sx, y: Math.sin(a) * ringR * sy })
  })
  return anchors
}

export function computeClusterAuras(
  clusterMeta: ReadonlyArray<ClusterAuraMeta>,
  nodes: ReadonlyArray<Pick<LayoutPageNode, 'folder' | 'x' | 'y' | 'radius'>>,
): LayoutClusterAura[] {
  const byFolder = new Map<string, Array<Pick<LayoutPageNode, 'x' | 'y' | 'radius'>>>()
  for (const n of nodes) (byFolder.get(n.folder) ?? (byFolder.set(n.folder, []), byFolder.get(n.folder)!)).push(n)
  const out: LayoutClusterAura[] = []
  for (const meta of clusterMeta) {
    const members = byFolder.get(meta.folder)
    if (!members?.length) continue
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const m of members) {
      minX = Math.min(minX, m.x - m.radius); maxX = Math.max(maxX, m.x + m.radius)
      minY = Math.min(minY, m.y - m.radius); maxY = Math.max(maxY, m.y + m.radius + 16)
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2 - 2
    let rx = Math.max(60, (maxX - minX) / 2 + 44), ry = Math.max(46, (maxY - minY) / 2 + 34), maxNorm = 0
    for (const m of members) {
      maxNorm = Math.max(maxNorm, Math.hypot((m.x - cx) / rx, (m.y - m.radius - cy) / ry), Math.hypot((m.x - cx) / rx, (m.y + m.radius + 14 - cy) / ry))
    }
    if (maxNorm > 0.82) { const scale = (maxNorm / 0.82) * 1.04; rx *= scale; ry *= scale }
    const rcx = round1(cx), rcy = round1(cy), rrx = round1(rx), rry = round1(ry)
    out.push({ ...meta, cx: rcx, cy: rcy, rx: rrx, ry: rry, minX: round1(rcx - rrx), minY: round1(rcy - rry), maxX: round1(rcx + rrx), maxY: round1(rcy + rry) })
  }
  return out
}

export function computeGraphBounds(
  nodes: ReadonlyArray<Pick<LayoutPageNode, 'x' | 'y' | 'radius'>>,
  clusters: ReadonlyArray<Pick<LayoutClusterAura, 'minX' | 'minY' | 'maxX' | 'maxY'>> = [],
): GraphBounds {
  if (nodes.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.radius - 40); maxX = Math.max(maxX, n.x + n.radius + 40)
    minY = Math.min(minY, n.y - n.radius - 24); maxY = Math.max(maxY, n.y + n.radius + 28)
  }
  for (const c of clusters) {
    minX = Math.min(minX, c.minX); maxX = Math.max(maxX, c.maxX)
    minY = Math.min(minY, c.minY); maxY = Math.max(maxY, c.maxY)
  }
  return { minX, minY, maxX, maxY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
}

export function buildCurvedEdgePath(
  sx: number, sy: number, tx: number, ty: number, sourceRadius: number, targetRadius: number,
  curveFactor = 0.14, maxBend = 44, endGap = 5.5,
): string {
  const dx = tx - sx, dy = ty - sy, dist = Math.hypot(dx, dy)
  if (dist < 1) return `M ${sx} ${sy} L ${tx} ${ty}`
  const bend = Math.min(maxBend, Math.max(8, dist * curveFactor))
  const cx = (sx + tx) / 2 - (dy / dist) * bend, cy = (sy + ty) / 2 + (dx / dist) * bend
  const sDx = cx - sx, sDy = cy - sy, sLen = Math.hypot(sDx, sDy) || 1
  const eDx = tx - cx, eDy = ty - cy, eLen = Math.hypot(eDx, eDy) || 1
  const x1 = sx + (sDx / sLen) * (sourceRadius + 1.5), y1 = sy + (sDy / sLen) * (sourceRadius + 1.5)
  const x2 = tx - (eDx / eLen) * (targetRadius + endGap), y2 = ty - (eDy / eLen) * (targetRadius + endGap)
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
}

export function buildLocalRadialGraph(
  page: Pick<FullPage, 'path' | 'title' | 'links' | 'backlinks'>,
  allPages: ReadonlyArray<PageSummary>,
): LocalRadialGraph {
  const byPath = new Map(allPages.map((p) => [p.path, p]))
  const outSet = new Set<string>(), inSet = new Set<string>(), titleMap = new Map<string, string>()
  for (const raw of page.links ?? []) {
    const hit = resolveWikiTarget(allPages, page.path, raw, 'wikilink')
    if (hit && hit !== page.path && byPath.has(hit)) { outSet.add(hit); titleMap.set(hit, byPath.get(hit)!.title || hit) }
  }
  for (const b of page.backlinks ?? []) {
    if (b.path && b.path !== page.path) { inSet.add(b.path); titleMap.set(b.path, b.title || byPath.get(b.path)?.title || b.path) }
  }
  for (const c of allPages) {
    if (c.path === page.path || inSet.has(c.path)) continue
    if ((c.links ?? []).some((raw) => resolveWikiTarget(allPages, c.path, raw, 'wikilink') === page.path)) {
      inSet.add(c.path); titleMap.set(c.path, c.title || c.path)
    }
  }
  const neighborPaths = [...new Set([...outSet, ...inSet])].sort((a, b) => {
    const ra = outSet.has(a) && inSet.has(a) ? 0 : outSet.has(a) ? 1 : 2
    const rb = outSet.has(b) && inSet.has(b) ? 0 : outSet.has(b) ? 1 : 2
    return ra !== rb ? ra - rb : (titleMap.get(a) ?? a).localeCompare(titleMap.get(b) ?? b, undefined, { sensitivity: 'base' })
  })
  const shown = neighborPaths.slice(0, MAX_LOCAL_NEIGHBORS), cx = LOCAL_GRAPH_W / 2, cy = LOCAL_GRAPH_H / 2
  const center: LocalGraphNode = {
    path: page.path, title: page.title || page.path, shortLabel: truncateNodeLabel(page.title || page.path, 12),
    colorVar: 'var(--accent)', x: cx, y: cy, radius: 7, isCenter: true, relation: 'center',
  }
  const nodes: LocalGraphNode[] = [center], edges: LocalGraphEdge[] = []
  const count = shown.length, sparse = count <= 4
  const rx = sparse ? (count === 4 ? 66 : 58) : 72, ry = sparse ? (count === 4 ? 46 : 44) : 50
  const startA = count === 4 ? -Math.PI / 4 : count <= 2 ? -Math.PI / 2 : count % 2 === 0 ? -Math.PI / 2 + Math.PI / count : -Math.PI / 2
  shown.forEach((nPath, i) => {
    const a = startA + (i * Math.PI * 2) / count, nx = round1(cx + Math.cos(a) * rx), ny = round1(cy + Math.sin(a) * ry)
    const isOut = outSet.has(nPath), isIn = inSet.has(nPath), title = titleMap.get(nPath) ?? nPath
    const node: LocalGraphNode = {
      path: nPath, title, shortLabel: truncateNodeLabel(title, sparse ? 8 : 12), colorVar: getFolderColorVar(getDomainFolder(nPath)),
      x: nx, y: ny, radius: 4.8, isCenter: false, relation: isOut && isIn ? 'both' : isOut ? 'outgoing' : 'incoming',
    }
    nodes.push(node)
    if (isOut) edges.push({ id: `out:${center.path}->${nPath}`, source: center.path, target: nPath, direction: 'outgoing', pathD: buildCurvedEdgePath(cx, cy, nx, ny, center.radius, node.radius, 0.16, 18, 4.5) })
    if (isIn) edges.push({ id: `in:${nPath}->${center.path}`, source: nPath, target: center.path, direction: 'incoming', pathD: buildCurvedEdgePath(nx, ny, cx, cy, node.radius, center.radius, 0.16, 18, 4.5) })
  })
  return { width: LOCAL_GRAPH_W, height: LOCAL_GRAPH_H, center, nodes, edges, hiddenCount: Math.max(0, neighborPaths.length - shown.length) }
}

export function buildWikiGraphModel(input: BuildWikiGraphInput): WikiGraphModel {
  const {
    pages, resolveTarget, vault, projects = [], folderLabels = {}, lang = 'zh-CN',
    scope, focusPath, showIndexEdges, lensProjectId, quickFilter = 'all',
  } = input

  const byPath = new Map(pages.map((p) => [p.path, p]))
  const brokenByPath = new Map<string, string[]>(), edgeDedup = new Set<string>()
  const rawEdges: Array<{ source: string; target: string }> = []
  const incomingByPath = new Map<string, string[]>(), outgoingByPath = new Map<string, string[]>()
  const rawInDeg = new Map<string, number>(), rawOutDeg = new Map<string, number>()

  for (const page of pages) {
    const broken: string[] = []
    for (const raw of page.links ?? []) {
      const target = resolveTarget(page.path, raw)
      if (!target || !byPath.has(target)) { broken.push(raw); continue }
      if (target === page.path || edgeDedup.has(`${page.path}\0${target}`)) continue
      edgeDedup.add(`${page.path}\0${target}`); rawEdges.push({ source: page.path, target })
      rawOutDeg.set(page.path, (rawOutDeg.get(page.path) ?? 0) + 1)
      rawInDeg.set(target, (rawInDeg.get(target) ?? 0) + 1)
      ;(outgoingByPath.get(page.path) ?? (outgoingByPath.set(page.path, []), outgoingByPath.get(page.path)!)).push(target)
      ;(incomingByPath.get(target) ?? (incomingByPath.set(target, []), incomingByPath.get(target)!)).push(page.path)
    }
    brokenByPath.set(page.path, broken)
  }

  const hubIndexPaths = detectHubIndexPaths(pages, rawEdges)
  const allResolvedEdges = rawEdges.map((e) => ({ ...e, isIndexEdge: hubIndexPaths.has(e.source) }))
  let suppressedIndexEdgeCount = 0
  const activeEdges: Array<{ source: string; target: string; isIndexEdge: boolean }> = []
  const visInDeg = new Map<string, number>(), visOutDeg = new Map<string, number>()
  const visibleNeighbors = new Map<string, Set<string>>(), rawNeighbors = new Map<string, Set<string>>()
  const linkNeighbor = (map: Map<string, Set<string>>, a: string, b: string) => {
    (map.get(a) ?? (map.set(a, new Set()), map.get(a)!)).add(b)
  }

  for (const e of allResolvedEdges) {
    linkNeighbor(rawNeighbors, e.source, e.target); linkNeighbor(rawNeighbors, e.target, e.source)
    if (e.isIndexEdge && !showIndexEdges) { suppressedIndexEdgeCount++; continue }
    activeEdges.push(e)
    visOutDeg.set(e.source, (visOutDeg.get(e.source) ?? 0) + 1)
    visInDeg.set(e.target, (visInDeg.get(e.target) ?? 0) + 1)
    linkNeighbor(visibleNeighbors, e.source, e.target); linkNeighbor(visibleNeighbors, e.target, e.source)
  }

  const isResident = (p: WikiGraphPage) => Boolean(p.always_load || p.loading === 'resident')
  const isOrphan = (p: WikiGraphPage) => !hubIndexPaths.has(p.path) && (visInDeg.get(p.path) ?? 0) + (visOutDeg.get(p.path) ?? 0) === 0
  const hasBroken = (p: WikiGraphPage) => (brokenByPath.get(p.path)?.length ?? 0) > 0

  let scopePaths: Set<string>
  if (scope === 'local' && focusPath && byPath.has(focusPath)) {
    scopePaths = new Set([focusPath])
    const visSet = visibleNeighbors.get(focusPath)
    for (const n of (visSet && visSet.size > 0 ? visSet : (rawNeighbors.get(focusPath) ?? new Set<string>()))) scopePaths.add(n)
  } else scopePaths = new Set(pages.map((p) => p.path))

  const scopedPages = pages.filter((p) => scopePaths.has(p.path))
  const filterCounts: Record<GraphQuickFilter, number> = {
    all: scopedPages.length, resident: scopedPages.filter(isResident).length,
    stale: scopedPages.filter((p) => Boolean(p.stale)).length, orphan: scopedPages.filter(isOrphan).length,
    broken: scopedPages.filter(hasBroken).length,
  }
  const pickedPages = scopedPages.filter((p) =>
    quickFilter === 'resident' ? isResident(p) : quickFilter === 'stale' ? Boolean(p.stale)
      : quickFilter === 'orphan' ? isOrphan(p) : quickFilter === 'broken' ? hasBroken(p) : true,
  )
  const pickedSet = new Set(pickedPages.map((p) => p.path))
  const lensProject = lensProjectId && lensProjectId !== ALL_PROJECTS_LENS ? projects.find((p) => p.id === lensProjectId && !p.archived) : undefined

  const byFolder = new Map<string, WikiGraphPage[]>()
  for (const p of pickedPages) {
    const folder = getDomainFolder(p.path)
    ;(byFolder.get(folder) ?? (byFolder.set(folder, []), byFolder.get(folder)!)).push(p)
  }

  const pinRank = new Map(PINNED_WIKI_PATHS.map((p, i) => [p.toLowerCase(), i]))
  const folderSpecs = [...byFolder.entries()]
    .map(([folder, folderPages]) => {
      const sorted = [...folderPages].sort((a, b) => {
        const pa = pinRank.get(a.path.toLowerCase()), pb = pinRank.get(b.path.toLowerCase())
        if (pa !== undefined || pb !== undefined) return pa !== undefined && pb !== undefined ? pa - pb : pa !== undefined ? -1 : 1
        const da = (visInDeg.get(a.path) ?? 0) + (visOutDeg.get(a.path) ?? 0), db = (visInDeg.get(b.path) ?? 0) + (visOutDeg.get(b.path) ?? 0)
        return da !== db ? db - da : a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' })
      })
      const label = folder === '/' ? (lang === 'en' ? 'Root & Index' : '根目录与索引') : (folderLabels[folder] ?? humanizeFolderPath(folder, folderLabels, lang))
      return { folder, label, pages: sorted, mountedProjects: computeFolderMountedProjects(folder, sorted.map((p) => p.path), vault, projects) }
    })
    .sort((a, b) => (a.folder === '/' ? -1 : b.folder === '/' ? 1 : b.pages.length !== a.pages.length ? b.pages.length - a.pages.length : a.folder.localeCompare(b.folder, undefined, { sensitivity: 'base' })))

  const anchors = computeClusterAnchors(folderSpecs.map((f) => f.folder), pickedPages.length)
  const edges: GraphEdgeRecord[] = []
  const edgePool = scope === 'local' && focusPath && activeEdges.filter((e) => pickedSet.has(e.source) && pickedSet.has(e.target)).length === 0 ? allResolvedEdges : activeEdges
  const folderByPath = new Map(pickedPages.map((p) => [p.path, getDomainFolder(p.path)]))
  for (const e of edgePool) {
    if (!pickedSet.has(e.source) || !pickedSet.has(e.target)) continue
    const sf = folderByPath.get(e.source) ?? '/', tf = folderByPath.get(e.target) ?? '/'
    edges.push({ id: `${e.source}->${e.target}`, source: e.source, target: e.target, sourceFolder: sf, targetFolder: tf, crossFolder: sf !== tf, isIndexEdge: e.isIndexEdge })
  }

  const simNodes: SimNode[] = []
  const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
  for (const spec of folderSpecs) {
    const anchor = anchors.get(spec.folder) ?? { x: 0, y: 0 }
    spec.pages.forEach((p, i) => {
      const deg = (visInDeg.get(p.path) ?? 0) + (visOutDeg.get(p.path) ?? 0)
      const r = i === 0 ? 0 : 28 * Math.sqrt(i), theta = i * GOLDEN_ANGLE
      simNodes.push({ id: p.path, folder: spec.folder, anchorX: anchor.x, anchorY: anchor.y, radius: computeNodeRadius(deg), x: anchor.x + Math.cos(theta) * r, y: anchor.y + Math.sin(theta) * r })
    })
  }

  if (simNodes.length > 1) {
    const simLinks: SimLink[] = edges.map((e) => ({ source: e.source, target: e.target, crossFolder: e.crossFolder, isIndexEdge: e.isIndexEdge }))
    forceSimulation<SimNode, SimLink>(simNodes)
      .randomSource(createSeededRandom(0x54796368)).stop()
      .force('link', forceLink<SimNode, SimLink>(simLinks).id((d) => d.id).distance((l) => (l.crossFolder ? 156 : 86)).strength((l) => (l.isIndexEdge ? 0.1 : l.crossFolder ? 0.25 : 0.62)))
      .force('charge', forceManyBody<SimNode>().strength((d) => -220 - d.radius * 12).distanceMax(420))
      .force('collide', forceCollide<SimNode>().radius((d) => d.radius + 32).strength(0.88).iterations(3))
      .force('x', forceX<SimNode>((d) => d.anchorX).strength(0.24))
      .force('y', forceY<SimNode>((d) => d.anchorY).strength(0.24))
      .tick(FORCE_SIMULATION_TICKS)
  }

  const posById = new Map(simNodes.map((n) => [n.id, { x: round1(n.x ?? 0), y: round1(n.y ?? 0), radius: n.radius }]))
  const clusterMeta: ClusterAuraMeta[] = [], layoutPages: LayoutPageNode[] = [], pageByPath = new Map<string, LayoutPageNode>()

  for (const spec of folderSpecs) {
    const colorIndex = hashFolderColorIndex(spec.folder)
    let groupLens: LensAccessState = lensProject ? 'outside' : 'none'
    for (const p of spec.pages) {
      const resident = isResident(p)
      const pageLens: LensAccessState = lensProject ? classifyPageAccessForProject(p.path, vault, lensProject, projects) : 'none'
      if (pageLens === 'write') groupLens = 'write'
      else if (pageLens === 'read' && groupLens !== 'write') groupLens = 'read'
      const pos = posById.get(p.path) ?? { x: 0, y: 0, radius: MIN_NODE_RADIUS }, title = p.title || p.path
      const node: LayoutPageNode = {
        id: p.path, path: p.path, folder: spec.folder, folderLabel: spec.label, colorIndex, title,
        shortLabel: truncateNodeLabel(title), summary: p.summary || '', tags: p.tags ?? [],
        resident, stale: Boolean(p.stale), deprecated: p.status === 'deprecated',
        isHubIndex: hubIndexPaths.has(p.path), brokenLinks: brokenByPath.get(p.path) ?? [],
        inDeg: visInDeg.get(p.path) ?? 0, outDeg: visOutDeg.get(p.path) ?? 0,
        rawInDeg: rawInDeg.get(p.path) ?? 0, rawOutDeg: rawOutDeg.get(p.path) ?? 0,
        lensState: pageLens, lensResident: Boolean(lensProject && resident && pageLens !== 'outside'),
        mountedProjects: computePageMountedProjects(p.path, vault, projects), x: pos.x, y: pos.y, radius: pos.radius,
      }
      layoutPages.push(node); pageByPath.set(p.path, node)
    }
    clusterMeta.push({ id: `cluster:${spec.folder}`, folder: spec.folder, label: spec.label, colorIndex, pageCount: spec.pages.length, mountedProjects: spec.mountedProjects, lensState: groupLens })
  }

  const clusters = computeClusterAuras(clusterMeta, layoutPages)
  return {
    clusters, pages: layoutPages, edges, allResolvedEdges, hubIndexPaths, suppressedIndexEdgeCount,
    incomingByPath, outgoingByPath, visibleNeighbors, pageByPath, filterCounts,
    bounds: computeGraphBounds(layoutPages, clusters),
  }
}
