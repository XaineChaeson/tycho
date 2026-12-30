import type { Project } from '../../../contracts/api.ts'
import type { Language } from '../../i18n.ts'
import {
  PINNED_WIKI_PATHS, formatWikiProjectLabel, humanizeFolderPath,
  normalizeFolderPrefix, resolveEffectiveAccess, type Vault,
} from './wiki-helpers.ts'

export const PAGE_NODE_W = 228
export const PAGE_NODE_H = 76
export const PAGE_GAP_X = 16
export const PAGE_GAP_Y = 12
export const GROUP_HEADER_H = 54
export const GROUP_PAD_X = 16
export const GROUP_PAD_BOTTOM = 16
export const GROUP_GAP_X = 32
export const GROUP_GAP_Y = 28
export const ALL_PROJECTS_LENS = '__all__'

export type GraphScope = 'global' | 'local'
export type GraphQuickFilter = 'all' | 'resident' | 'stale' | 'orphan' | 'broken'
export type LensAccessState = 'none' | 'write' | 'read' | 'outside'

export type WikiGraphPage = {
  page_id: string; path: string; title: string; summary?: string; status?: string
  loading?: string; always_load?: boolean; tags?: string[]; stale?: boolean
  links?: string[]; updated_at?: string
}

export type MountedProjectBadge = {
  projectId: string; label: string; mode: 'write' | 'read'; inherited?: boolean
}

export type GraphEdgeRecord = {
  id: string; source: string; target: string; sourceFolder: string; targetFolder: string
  crossFolder: boolean; isIndexEdge: boolean
  sourceHandle: 'src-t' | 'src-r' | 'src-b' | 'src-l'
  targetHandle: 'tgt-t' | 'tgt-r' | 'tgt-b' | 'tgt-l'
}

export type LayoutDomainGroup = {
  id: string; folder: string; label: string; colorIndex: number; pageCount: number
  mountedProjects: MountedProjectBadge[]; lensState: LensAccessState
  x: number; y: number; width: number; height: number
}

export type LayoutPageNode = {
  id: string; path: string; parentId: string; folder: string; folderLabel: string
  subtitle: string; title: string; summary: string; tags: string[]
  resident: boolean; stale: boolean; deprecated: boolean; isHubIndex: boolean
  brokenLinks: string[]; inDeg: number; outDeg: number; rawInDeg: number; rawOutDeg: number
  lensState: LensAccessState; lensResident: boolean; mountedProjects: MountedProjectBadge[]
  x: number; y: number; absX: number; absY: number; width: number; height: number
}

export type WikiGraphModel = {
  groups: LayoutDomainGroup[]
  pages: LayoutPageNode[]
  edges: GraphEdgeRecord[]
  allResolvedEdges: Array<{ source: string; target: string; isIndexEdge: boolean }>
  hubIndexPaths: Set<string>
  suppressedIndexEdgeCount: number
  incomingByPath: Map<string, string[]>
  outgoingByPath: Map<string, string[]>
  visibleNeighbors: Map<string, Set<string>>
  pageByPath: Map<string, LayoutPageNode>
  filterCounts: Record<GraphQuickFilter, number>
}

export type BuildWikiGraphInput = {
  pages: ReadonlyArray<WikiGraphPage>
  resolveTarget: (curPath: string, rawLink: string) => string | null
  vault?: Vault; projects?: ReadonlyArray<Project>; folderLabels?: Readonly<Record<string, string>>
  lang?: Language; scope: GraphScope; focusPath?: string
  showIndexEdges: boolean; lensProjectId?: string; quickFilter?: GraphQuickFilter
}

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

export function matchesWikiPrefix(path: string, rawPrefix: string): boolean {
  const cleanPath = path.replaceAll('\\', '/').replace(/^\/+/, '')
  const cleanPrefix = normalizeFolderPrefix(rawPrefix)
  if (!cleanPrefix) return false
  if (/\.md$/i.test(cleanPrefix)) return cleanPath === cleanPrefix
  return cleanPath === cleanPrefix || cleanPath.startsWith(`${cleanPrefix}/`)
}

export function getActiveWikiProjects(projects: ReadonlyArray<Project>): Project[] {
  const byId = new Map(projects.map((p) => [p.id, p]))
  return projects.filter((p) => {
    if (p.archived) return false
    if (p.parent) {
      const parent = byId.get(p.parent)
      if (!parent || parent.archived) return false
    }
    return true
  })
}

function getOwnerRooms(project: Project, allProjects: ReadonlyArray<Project>): Set<string> {
  const rooms = new Set<string>([project.id])
  let cur = project.parent
  while (cur && !rooms.has(cur)) {
    rooms.add(cur)
    cur = allProjects.find((p) => p.id === cur)?.parent
  }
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
  const canRead =
    access.readPrefixes === undefined ||
    access.readPrefixes.some((pre) => matchesWikiPrefix(cleanPath, pre))
  if (!canRead) return 'outside'
  if (access.pinnedCommit || !access.writable) return 'read'
  const canWrite =
    access.writePrefixes === undefined ||
    access.writePrefixes.some((pre) => matchesWikiPrefix(cleanPath, pre))
  return canWrite ? 'write' : 'read'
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

    const label = formatWikiProjectLabel(proj, allProjects)
    const inherited = access.mode === 'inherited'
    const canReadFolder =
      access.readPrefixes === undefined ||
      access.readPrefixes.some((pre) => folderPrefixMatchesExplicitGrant(folder, folderPagePaths, pre))
    if (!canReadFolder) continue

    const explicitWrite =
      !access.pinnedCommit && access.writable &&
      Boolean(access.writePrefixes?.some((pre) => folderPrefixMatchesExplicitGrant(folder, folderPagePaths, pre)))
    if (explicitWrite) {
      badges.push({ projectId: proj.id, label, mode: 'write', inherited })
      continue
    }
    const explicitRead =
      access.readPrefixes !== undefined &&
      access.readPrefixes.some((pre) => folderPrefixMatchesExplicitGrant(folder, folderPagePaths, pre))
    if (explicitRead) {
      badges.push({ projectId: proj.id, label, mode: 'read', inherited })
      continue
    }
    if (roomMatch && roomMatch[1] === proj.id) {
      const canWriteUnscoped = !access.pinnedCommit && access.writable && access.writePrefixes === undefined
      badges.push({ projectId: proj.id, label, mode: canWriteUnscoped ? 'write' : 'read', inherited })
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
    out.push({
      projectId: proj.id,
      label: formatWikiProjectLabel(proj, allProjects),
      mode: state,
      inherited: access.mode === 'inherited',
    })
  }
  return sortBadges(out)
}

export function detectHubIndexPaths(
  pages: ReadonlyArray<WikiGraphPage>, edges: ReadonlyArray<{ source: string; target: string }>,
): Set<string> {
  const total = pages.length
  const outCounts = new Map<string, number>()
  for (const e of edges) outCounts.set(e.source, (outCounts.get(e.source) ?? 0) + 1)
  const hubs = new Set<string>()
  for (const p of pages) {
    const norm = p.path.replaceAll('\\', '/').replace(/^\/+/, '')
    const outCount = outCounts.get(p.path) ?? 0
    if (!norm.includes('/') && outCount >= 5 && outCount * 2 >= total) hubs.add(p.path)
  }
  return hubs
}

function chooseHandles(
  src: { absX: number; absY: number; width: number; height: number },
  tgt: { absX: number; absY: number; width: number; height: number },
): { sourceHandle: GraphEdgeRecord['sourceHandle']; targetHandle: GraphEdgeRecord['targetHandle'] } {
  const dx = tgt.absX + tgt.width / 2 - (src.absX + src.width / 2)
  const dy = tgt.absY + tgt.height / 2 - (src.absY + src.height / 2)
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { sourceHandle: 'src-r', targetHandle: 'tgt-l' } : { sourceHandle: 'src-l', targetHandle: 'tgt-r' }
  }
  return dy >= 0 ? { sourceHandle: 'src-b', targetHandle: 'tgt-t' } : { sourceHandle: 'src-t', targetHandle: 'tgt-b' }
}

function computeGroupColumns(folder: string, count: number, totalFolders: number): number {
  if (folder === '/') return Math.min(Math.max(1, count), 4)
  if (count <= 1) return 1
  if (count <= 2) return totalFolders <= 3 ? 2 : 1
  if (count <= 6) return 2
  if (count <= 12) return 3
  return Math.min(4, Math.ceil(Math.sqrt(count)))
}

function pageSubtitle(path: string, folder: string): string {
  const clean = path.replaceAll('\\', '/').replace(/^\/+/, '')
  return folder === '/' ? clean : (clean.startsWith(`${folder}/`) ? clean.slice(folder.length + 1) : clean)
}

export function buildWikiGraphModel(input: BuildWikiGraphInput): WikiGraphModel {
  const {
    pages, resolveTarget, vault, projects = [], folderLabels = {}, lang = 'zh-CN',
    scope, focusPath, showIndexEdges, lensProjectId, quickFilter = 'all',
  } = input

  const byPath = new Map(pages.map((p) => [p.path, p]))
  const brokenByPath = new Map<string, string[]>()
  const edgeDedup = new Set<string>()
  const rawEdges: Array<{ source: string; target: string }> = []
  const incomingByPath = new Map<string, string[]>()
  const outgoingByPath = new Map<string, string[]>()
  const rawInDeg = new Map<string, number>()
  const rawOutDeg = new Map<string, number>()

  for (const page of pages) {
    const broken: string[] = []
    for (const raw of page.links ?? []) {
      const target = resolveTarget(page.path, raw)
      if (!target || !byPath.has(target)) { broken.push(raw); continue }
      if (target === page.path) continue
      const key = `${page.path}\0${target}`
      if (edgeDedup.has(key)) continue
      edgeDedup.add(key)
      rawEdges.push({ source: page.path, target })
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
  const visInDeg = new Map<string, number>()
  const visOutDeg = new Map<string, number>()
  const visibleNeighbors = new Map<string, Set<string>>()
  const rawNeighbors = new Map<string, Set<string>>()
  const linkNeighbor = (map: Map<string, Set<string>>, a: string, b: string) => {
    let s = map.get(a)
    if (!s) { s = new Set(); map.set(a, s) }
    s.add(b)
  }

  for (const e of allResolvedEdges) {
    linkNeighbor(rawNeighbors, e.source, e.target)
    linkNeighbor(rawNeighbors, e.target, e.source)
    if (e.isIndexEdge && !showIndexEdges) { suppressedIndexEdgeCount++; continue }
    activeEdges.push(e)
    visOutDeg.set(e.source, (visOutDeg.get(e.source) ?? 0) + 1)
    visInDeg.set(e.target, (visInDeg.get(e.target) ?? 0) + 1)
    linkNeighbor(visibleNeighbors, e.source, e.target)
    linkNeighbor(visibleNeighbors, e.target, e.source)
  }

  const isResident = (p: WikiGraphPage) => Boolean(p.always_load || p.loading === 'resident')
  const isOrphan = (p: WikiGraphPage) => !hubIndexPaths.has(p.path) && (visInDeg.get(p.path) ?? 0) + (visOutDeg.get(p.path) ?? 0) === 0
  const hasBroken = (p: WikiGraphPage) => (brokenByPath.get(p.path)?.length ?? 0) > 0

  let scopePaths: Set<string>
  if (scope === 'local' && focusPath && byPath.has(focusPath)) {
    scopePaths = new Set([focusPath])
    const visSet = visibleNeighbors.get(focusPath)
    const hop1 = visSet && visSet.size > 0 ? visSet : (rawNeighbors.get(focusPath) ?? new Set<string>())
    for (const n of hop1) scopePaths.add(n)
  } else {
    scopePaths = new Set(pages.map((p) => p.path))
  }

  const scopedPages = pages.filter((p) => scopePaths.has(p.path))
  const filterCounts: Record<GraphQuickFilter, number> = {
    all: scopedPages.length,
    resident: scopedPages.filter(isResident).length,
    stale: scopedPages.filter((p) => Boolean(p.stale)).length,
    orphan: scopedPages.filter(isOrphan).length,
    broken: scopedPages.filter(hasBroken).length,
  }
  const pickedPages = scopedPages.filter((p) =>
    quickFilter === 'resident' ? isResident(p)
      : quickFilter === 'stale' ? Boolean(p.stale)
        : quickFilter === 'orphan' ? isOrphan(p)
          : quickFilter === 'broken' ? hasBroken(p) : true,
  )
  const pickedSet = new Set(pickedPages.map((p) => p.path))
  const lensProject =
    lensProjectId && lensProjectId !== ALL_PROJECTS_LENS
      ? projects.find((p) => p.id === lensProjectId && !p.archived)
      : undefined

  const byFolder = new Map<string, WikiGraphPage[]>()
  for (const p of pickedPages) {
    const folder = getDomainFolder(p.path)
    const list = byFolder.get(folder) ?? []
    list.push(p)
    byFolder.set(folder, list)
  }

  const pinRank = new Map(PINNED_WIKI_PATHS.map((p, i) => [p.toLowerCase(), i]))
  const folderSpecs = [...byFolder.entries()].map(([folder, folderPages]) => {
    const sorted = [...folderPages].sort((a, b) => {
      const pa = pinRank.get(a.path.toLowerCase()), pb = pinRank.get(b.path.toLowerCase())
      if (pa !== undefined || pb !== undefined) return pa !== undefined && pb !== undefined ? pa - pb : pa !== undefined ? -1 : 1
      const ra = isResident(a) ? 1 : 0, rb = isResident(b) ? 1 : 0
      if (ra !== rb) return rb - ra
      const da = (visInDeg.get(a.path) ?? 0) + (visOutDeg.get(a.path) ?? 0)
      const db = (visInDeg.get(b.path) ?? 0) + (visOutDeg.get(b.path) ?? 0)
      if (da !== db) return db - da
      return a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })
    })
    const label = folder === '/' ? (lang === 'en' ? 'Root & Index' : '根目录与索引') : (folderLabels[folder] ?? humanizeFolderPath(folder, folderLabels, lang))
    const mountedProjects = computeFolderMountedProjects(folder, sorted.map((p) => p.path), vault, projects)
    const cols = computeGroupColumns(folder, sorted.length, byFolder.size)
    const rows = Math.max(1, Math.ceil(sorted.length / cols))
    const width = Math.max(280, GROUP_PAD_X * 2 + cols * PAGE_NODE_W + (cols - 1) * PAGE_GAP_X)
    const height = GROUP_HEADER_H + GROUP_PAD_BOTTOM + rows * PAGE_NODE_H + (rows - 1) * PAGE_GAP_Y
    return { folder, label, pages: sorted, mountedProjects, cols, width, height }
  })

  const rootSpec = folderSpecs.find((g) => g.folder === '/')
  const domainSpecs = folderSpecs
    .filter((g) => g.folder !== '/')
    .sort((a, b) => {
      const ma = a.mountedProjects.length > 0 ? 1 : 0, mb = b.mountedProjects.length > 0 ? 1 : 0
      if (ma !== mb) return mb - ma
      if (b.pages.length !== a.pages.length) return b.pages.length - a.pages.length
      return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
    })

  const positionedSpecs: Array<(typeof folderSpecs)[number] & { x: number; y: number }> = []
  let startY = 0
  if (rootSpec) {
    positionedSpecs.push({ ...rootSpec, x: 0, y: 0 })
    startY = rootSpec.height + GROUP_GAP_Y
  }
  if (domainSpecs.length > 0) {
    const maxW = Math.max(...domainSpecs.map((g) => g.width))
    const totalArea = domainSpecs.reduce((sum, g) => sum + (g.width + GROUP_GAP_X) * (g.height + GROUP_GAP_Y), 0)
    const targetRowW = Math.max(maxW, Math.min(1480, Math.round(Math.sqrt(totalArea * 1.45))))
    let curX = 0, curY = startY, rowH = 0
    for (const spec of domainSpecs) {
      if (curX > 0 && curX + spec.width > targetRowW) { curY += rowH + GROUP_GAP_Y; curX = 0; rowH = 0 }
      positionedSpecs.push({ ...spec, x: curX, y: curY })
      curX += spec.width + GROUP_GAP_X
      rowH = Math.max(rowH, spec.height)
    }
  }

  const groups: LayoutDomainGroup[] = []
  const layoutPages: LayoutPageNode[] = []
  const pageByPath = new Map<string, LayoutPageNode>()

  for (const spec of positionedSpecs) {
    const groupId = `domain:${spec.folder}`
    let groupLens: LensAccessState = lensProject ? 'outside' : 'none'
    for (let i = 0; i < spec.pages.length; i++) {
      const p = spec.pages[i]!
      const relX = GROUP_PAD_X + (i % spec.cols) * (PAGE_NODE_W + PAGE_GAP_X)
      const relY = GROUP_HEADER_H + Math.floor(i / spec.cols) * (PAGE_NODE_H + PAGE_GAP_Y)
      const resident = isResident(p)
      const pageLens: LensAccessState = lensProject ? classifyPageAccessForProject(p.path, vault, lensProject, projects) : 'none'
      if (pageLens === 'write') groupLens = 'write'
      else if (pageLens === 'read' && groupLens !== 'write') groupLens = 'read'
      const node: LayoutPageNode = {
        id: p.path, path: p.path, parentId: groupId, folder: spec.folder, folderLabel: spec.label,
        subtitle: pageSubtitle(p.path, spec.folder), title: p.title || p.path, summary: p.summary || '',
        tags: p.tags ?? [], resident, stale: Boolean(p.stale), deprecated: p.status === 'deprecated',
        isHubIndex: hubIndexPaths.has(p.path), brokenLinks: brokenByPath.get(p.path) ?? [],
        inDeg: visInDeg.get(p.path) ?? 0, outDeg: visOutDeg.get(p.path) ?? 0,
        rawInDeg: rawInDeg.get(p.path) ?? 0, rawOutDeg: rawOutDeg.get(p.path) ?? 0,
        lensState: pageLens, lensResident: Boolean(lensProject && resident && pageLens !== 'outside'),
        mountedProjects: computePageMountedProjects(p.path, vault, projects),
        x: relX, y: relY, absX: spec.x + relX, absY: spec.y + relY, width: PAGE_NODE_W, height: PAGE_NODE_H,
      }
      layoutPages.push(node)
      pageByPath.set(p.path, node)
    }
    groups.push({
      id: groupId, folder: spec.folder, label: spec.label, colorIndex: hashFolderColorIndex(spec.folder),
      pageCount: spec.pages.length, mountedProjects: spec.mountedProjects, lensState: groupLens,
      x: spec.x, y: spec.y, width: spec.width, height: spec.height,
    })
  }

  const edges: GraphEdgeRecord[] = []
  const edgePool =
    scope === 'local' && focusPath && activeEdges.filter((e) => pickedSet.has(e.source) && pickedSet.has(e.target)).length === 0
      ? allResolvedEdges : activeEdges
  for (const e of edgePool) {
    if (!pickedSet.has(e.source) || !pickedSet.has(e.target)) continue
    const srcNode = pageByPath.get(e.source), tgtNode = pageByPath.get(e.target)
    if (!srcNode || !tgtNode) continue
    edges.push({
      id: `${e.source}->${e.target}`, source: e.source, target: e.target,
      sourceFolder: srcNode.folder, targetFolder: tgtNode.folder,
      crossFolder: srcNode.folder !== tgtNode.folder, isIndexEdge: e.isIndexEdge,
      ...chooseHandles(srcNode, tgtNode),
    })
  }

  return {
    groups, pages: layoutPages, edges, allResolvedEdges, hubIndexPaths, suppressedIndexEdgeCount,
    incomingByPath, outgoingByPath, visibleNeighbors, pageByPath, filterCounts,
  }
}
