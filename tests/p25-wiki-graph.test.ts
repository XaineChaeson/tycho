import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Project } from '../src/contracts/api.ts'
import {
  ALL_PROJECTS_LENS,
  MAX_NODE_RADIUS,
  MIN_NODE_RADIUS,
  buildCurvedEdgePath,
  buildLocalRadialGraph,
  buildWikiGraphModel,
  computeClusterAuras,
  computeNodeRadius,
  truncateNodeLabel,
  type WikiGraphPage,
} from '../src/web/components/wiki/wiki-graph-layout.ts'
import {
  buildFolderLabels,
  resolveWikiTarget,
  type PageSummary,
  type Vault,
} from '../src/web/components/wiki/wiki-helpers.ts'

async function collectFiles(dir: string, out: string[] = []): Promise<string[]> {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) await collectFiles(full, out)
    else if (ent.isFile() && /\.(ts|tsx|css)$/.test(ent.name)) out.push(full)
  }
  return out
}

const sampleProjects: Project[] = [
  { id: 'p-cluster', name: 'TY-cluster' },
  { id: 'p-research', name: 'TY-research' },
  { id: 'p-tycho', name: 'Tycho' },
]

const sampleVault: Vault = {
  id: 'default',
  name: 'Team Wiki',
  branch: 'main',
  projects: ['p-cluster', 'p-research', 'p-tycho'],
  grants: {
    'p-cluster': { readPrefixes: ['index.md', 'ty-cluster'], writePrefixes: ['ty-cluster'] },
    'p-research': {
      readPrefixes: ['index.md', 'ty-research', 'ty-cluster/guardrails.md'],
      writePrefixes: ['ty-research'],
    },
    'p-tycho': { readPrefixes: ['index.md', 'tycho'], writePrefixes: ['tycho'] },
  },
}

const samplePages: WikiGraphPage[] = [
  {
    page_id: 'index',
    path: 'index.md',
    title: 'Vault Home & Directory Index Overview',
    links: [
      'ty-cluster/guardrails.md',
      'ty-cluster/slurm.md',
      'ty-research/exp.md',
      'ty-research/eval.md',
      'tycho/arch.md',
      'health/sleep.md',
    ],
  },
  { page_id: 'c1', path: 'ty-cluster/guardrails.md', title: 'Guardrails', always_load: true, loading: 'resident', links: ['ty-cluster/slurm.md'] },
  { page_id: 'c2', path: 'ty-cluster/slurm.md', title: 'Slurm Queue', links: ['ty-cluster/guardrails.md'] },
  { page_id: 'r1', path: 'ty-research/exp.md', title: 'Experiments', links: ['ty-cluster/guardrails.md', 'ty-research/eval.md'] },
  { page_id: 'r2', path: 'ty-research/eval.md', title: 'Evaluation', stale: true, links: ['ty-research/missing.md'] },
  { page_id: 't1', path: 'tycho/arch.md', title: 'Tycho Architecture', links: ['ty-cluster/guardrails.md'] },
  { page_id: 'h1', path: 'health/sleep.md', title: 'Sleep Log', links: [] },
  { page_id: 'm1', path: 'media/books.md', title: 'Reading List', status: 'deprecated', links: [] },
]

test('P25 d3-force Layout: deterministic seeded positions, degree-scaled radii, clean labels, and curved edge geometry', () => {
  const folderLabels = buildFolderLabels(sampleProjects, 'zh-CN', samplePages)
  const resolveTarget = (cur: string, raw: string) => resolveWikiTarget(samplePages, cur, raw, 'wikilink')
  const runA = buildWikiGraphModel({
    pages: samplePages,
    resolveTarget,
    vault: sampleVault,
    projects: sampleProjects,
    folderLabels,
    scope: 'global',
    showIndexEdges: false,
    lensProjectId: ALL_PROJECTS_LENS,
  })
  const runB = buildWikiGraphModel({
    pages: samplePages,
    resolveTarget,
    vault: sampleVault,
    projects: sampleProjects,
    folderLabels,
    scope: 'global',
    showIndexEdges: false,
    lensProjectId: ALL_PROJECTS_LENS,
  })

  // Bit-for-bit deterministic coordinates & cluster aura bounds
  assert.deepEqual(
    runA.pages.map((p) => [p.path, p.x, p.y, p.radius]),
    runB.pages.map((p) => [p.path, p.x, p.y, p.radius]),
  )
  assert.deepEqual(
    runA.clusters.map((c) => [c.folder, c.cx, c.cy, c.rx, c.ry]),
    runB.clusters.map((c) => [c.folder, c.cx, c.cy, c.rx, c.ry]),
  )

  // Every node has finite coordinates, bounded radius, and clean short label (no .md filename)
  for (const node of runA.pages) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y))
    assert.ok(node.radius >= MIN_NODE_RADIUS && node.radius <= MAX_NODE_RADIUS)
    assert.ok(!node.shortLabel.endsWith('.md'))
  }
  assert.ok(computeNodeRadius(0) === MIN_NODE_RADIUS)
  assert.ok(computeNodeRadius(6) > computeNodeRadius(1))
  assert.ok(computeNodeRadius(50) === MAX_NODE_RADIUS)
  assert.equal(truncateNodeLabel('Short Title'), 'Short Title')
  assert.equal(Array.from(truncateNodeLabel('Vault Home & Directory Index Overview', 18)).length, 18)

  // Bidirectional curved edges bend on opposite sides (distinct control points)
  const forward = buildCurvedEdgePath(0, 0, 120, 0, 6, 6)
  const backward = buildCurvedEdgePath(120, 0, 0, 0, 6, 6)
  assert.match(forward, /^M [-\d.]+ [-\d.]+ Q [-\d.]+ [-\d.]+ [-\d.]+ [-\d.]+$/)
  assert.notEqual(forward, backward)
})

test('P25 Cluster Auras: enclose all member nodes and recompute live when a node is dragged', () => {
  const resolveTarget = (cur: string, raw: string) => resolveWikiTarget(samplePages, cur, raw, 'wikilink')
  const model = buildWikiGraphModel({
    pages: samplePages,
    resolveTarget,
    vault: sampleVault,
    projects: sampleProjects,
    scope: 'global',
    showIndexEdges: false,
  })

  const auraByFolder = new Map(model.clusters.map((c) => [c.folder, c]))
  for (const p of model.pages) {
    const a = auraByFolder.get(p.folder)!
    assert.ok(a, `Missing cluster aura for ${p.folder}`)
    assert.ok(a.rx >= 60 && a.ry >= 46)
    const distNorm = Math.hypot((p.x - a.cx) / a.rx, (p.y - a.cy) / a.ry)
    assert.ok(distNorm < 1, `${p.path} should sit strictly inside aura ellipse (norm=${distNorm})`)
  }

  // Simulate dragging ty-cluster/slurm.md far away: ty-cluster aura shifts/expands while health stays unchanged
  const beforeHealth = auraByFolder.get('health')!
  const draggedNodes = model.pages.map((n) =>
    n.path === 'ty-cluster/slurm.md' ? { ...n, x: n.x + 260, y: n.y + 180 } : n,
  )
  const updatedAuras = computeClusterAuras(model.clusters, draggedNodes)
  const afterCluster = updatedAuras.find((c) => c.folder === 'ty-cluster')!
  const afterHealth = updatedAuras.find((c) => c.folder === 'health')!
  const movedNode = draggedNodes.find((n) => n.path === 'ty-cluster/slurm.md')!

  assert.ok(Math.hypot((movedNode.x - afterCluster.cx) / afterCluster.rx, (movedNode.y - afterCluster.cy) / afterCluster.ry) < 1)
  assert.ok(afterCluster.rx > auraByFolder.get('ty-cluster')!.rx)
  assert.deepEqual(
    [afterHealth.cx, afterHealth.cy, afterHealth.rx, afterHealth.ry],
    [beforeHealth.cx, beforeHealth.cy, beforeHealth.rx, beforeHealth.ry],
  )
})

test('P25 Hub Suppression & Project Mount Lens: suppresses index fan-out by default and highlights write/read/resident/outside', () => {
  const resolveTarget = (cur: string, raw: string) => resolveWikiTarget(samplePages, cur, raw, 'wikilink')
  const hidden = buildWikiGraphModel({
    pages: samplePages,
    resolveTarget,
    vault: sampleVault,
    projects: sampleProjects,
    scope: 'global',
    showIndexEdges: false,
    lensProjectId: 'p-research',
  })

  assert.ok(hidden.hubIndexPaths.has('index.md'))
  assert.equal(hidden.suppressedIndexEdgeCount, 6)
  assert.ok(hidden.edges.every((e) => e.source !== 'index.md'))

  // Project Mount Lens for p-research: write on ty-research/*, read + lensResident on ty-cluster/guardrails.md, outside on tycho/health/media
  assert.equal(hidden.pageByPath.get('ty-research/exp.md')?.lensState, 'write')
  assert.equal(hidden.pageByPath.get('ty-cluster/guardrails.md')?.lensState, 'read')
  assert.equal(hidden.pageByPath.get('ty-cluster/guardrails.md')?.lensResident, true)
  assert.equal(hidden.pageByPath.get('ty-cluster/slurm.md')?.lensState, 'outside')
  assert.equal(hidden.pageByPath.get('tycho/arch.md')?.lensState, 'outside')
  assert.equal(hidden.pageByPath.get('health/sleep.md')?.lensState, 'outside')

  const clusterLens = new Map(hidden.clusters.map((c) => [c.folder, c.lensState]))
  assert.equal(clusterLens.get('ty-research'), 'write')
  assert.equal(clusterLens.get('ty-cluster'), 'read')
  assert.equal(clusterLens.get('tycho'), 'outside')

  const shown = buildWikiGraphModel({
    pages: samplePages,
    resolveTarget,
    vault: sampleVault,
    projects: sampleProjects,
    scope: 'global',
    showIndexEdges: true,
    lensProjectId: 'p-research',
  })
  assert.equal(shown.suppressedIndexEdgeCount, 0)
  assert.equal(shown.edges.filter((e) => e.isIndexEdge).length, 6)
})

test('P25 Local Radial Graph: builds centered 1-hop ring with bidirectional edges, cap overflow, and empty state', () => {
  const allPages: PageSummary[] = [
    { page_id: 'a', path: 'ty-cluster/guardrails.md', title: 'Guardrails', links: ['ty-cluster/slurm.md', 'ty-research/exp.md'] },
    { page_id: 'b', path: 'ty-cluster/slurm.md', title: 'Slurm Queue', links: ['ty-cluster/guardrails.md'] },
    { page_id: 'c', path: 'ty-research/exp.md', title: 'Experiments', links: ['ty-research/two-hop.md'] },
    { page_id: 'd', path: 'tycho/arch.md', title: 'Architecture', links: ['ty-cluster/guardrails.md'] },
    { page_id: 'e', path: 'ty-research/two-hop.md', title: 'Two Hop', links: [] },
    { page_id: 'f', path: 'health/lonely.md', title: 'Lonely Note', links: [] },
  ]

  const local = buildLocalRadialGraph(
    {
      path: 'ty-cluster/guardrails.md',
      title: 'Guardrails',
      links: ['ty-cluster/slurm.md', 'ty-research/exp.md'],
      backlinks: [{ page_id: 'b', path: 'ty-cluster/slurm.md', title: 'Slurm Queue' }],
    },
    allPages,
  )

  assert.equal(local.center.path, 'ty-cluster/guardrails.md')
  assert.equal(local.center.isCenter, true)
  assert.equal(local.center.colorVar, 'var(--accent)')
  // Includes outgoing (slurm, exp) + backlink (slurm) + inferred incoming from allPages (arch), excluding 2-hop (two-hop) & orphan (lonely)
  assert.deepEqual(
    local.nodes.map((n) => n.path).sort(),
    ['ty-cluster/guardrails.md', 'ty-cluster/slurm.md', 'ty-research/exp.md', 'tycho/arch.md'],
  )
  assert.equal(local.nodes.find((n) => n.path === 'ty-cluster/slurm.md')?.relation, 'both')
  assert.equal(local.nodes.find((n) => n.path === 'ty-research/exp.md')?.relation, 'outgoing')
  assert.equal(local.nodes.find((n) => n.path === 'tycho/arch.md')?.relation, 'incoming')
  // Bidirectional slurm creates 2 directed edges (1 out + 1 in), exp 1 out, arch 1 in => 4 edges
  assert.equal(local.edges.length, 4)
  assert.equal(local.hiddenCount, 0)

  // Empty 0-link page cleanly yields center-only graph
  const emptyLocal = buildLocalRadialGraph(
    { path: 'health/lonely.md', title: 'Lonely Note', links: [], backlinks: [] },
    allPages,
  )
  assert.equal(emptyLocal.nodes.length, 1)
  assert.equal(emptyLocal.edges.length, 0)

  // Hub overflow (> 12 neighbors) caps cleanly at 12 neighbors + reports hiddenCount
  const manyPages: PageSummary[] = [
    {
      page_id: 'hub',
      path: 'index.md',
      title: 'Hub',
      links: Array.from({ length: 15 }, (_, i) => `docs/p${i + 1}.md`),
    },
    ...Array.from({ length: 15 }, (_, i) => ({
      page_id: `p${i + 1}`,
      path: `docs/p${i + 1}.md`,
      title: `Page ${i + 1}`,
      links: [],
    })),
  ]
  const capped = buildLocalRadialGraph(
    { path: 'index.md', title: 'Hub', links: manyPages[0]!.links, backlinks: [] },
    manyPages,
  )
  assert.equal(capped.nodes.length, 13) // 1 center + 12 ring neighbors
  assert.equal(capped.hiddenCount, 3)
  assert.equal(capped.center.y, capped.height / 2)

  // Sparse rings (1..4 neighbors) keep non-overlapping label rects strictly inside viewBox
  for (const nCount of [1, 2, 3, 4]) {
    const sparsePages: PageSummary[] = [
      {
        page_id: 'root',
        path: 'ty-cluster/center.md',
        title: '集群安全红线',
        links: Array.from({ length: nCount }, (_, i) => `docs/n${i + 1}.md`),
      },
      ...Array.from({ length: nCount }, (_, i) => ({
        page_id: `n${i + 1}`,
        path: `docs/n${i + 1}.md`,
        title: `知识库规范文档标题示例${i + 1}`,
        links: [],
      })),
    ]
    const g = buildLocalRadialGraph(
      { path: 'ty-cluster/center.md', title: '集群安全红线', links: sparsePages[0]!.links, backlinks: [] },
      sparsePages,
    )
    const neighbors = g.nodes.filter((n) => !n.isCenter)
    assert.equal(neighbors.length, nCount)
    const boxes = neighbors.map((n) => {
      assert.ok(Array.from(n.shortLabel).length <= 8)
      const w = Array.from(n.shortLabel).length * 10
      const cx = Math.max(6 + w / 2, Math.min(g.width - 6 - w / 2, n.x))
      const top = n.y <= g.center.y ? n.y - n.radius - 17 : n.y + n.radius + 4
      const box = { l: cx - w / 2, r: cx + w / 2, t: top, b: top + 12 }
      assert.ok(box.l >= 4 && box.r <= g.width - 4 && box.t >= 4 && box.b <= g.height - 4)
      return box
    })
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!, b = boxes[j]!
        const overlaps = a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t
        assert.equal(overlaps, false, `sparse local labels overlapped for count=${nCount}`)
      }
    }
  }

  // Dense ring (12 neighbors) keeps dots strictly inset with generous spacing
  const denseDots = capped.nodes.filter((n) => !n.isCenter)
  for (const d of denseDots) {
    assert.ok(d.x >= 24 && d.x <= capped.width - 24 && d.y >= 24 && d.y <= capped.height - 24)
  }
  for (let i = 0; i < denseDots.length; i++) {
    for (let j = i + 1; j < denseDots.length; j++) {
      const a = denseDots[i]!, b = denseDots[j]!
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.radius + b.radius + 8)
    }
  }
})

test('P25 Architecture & Hygiene: zero @xyflow/react references, lazy d3-force isolation, CSS polish, and LOC caps', async () => {
  const root = join(import.meta.dirname, '..')
  const [pkgRaw, cssRaw, graphRaw, layoutRaw, nodesRaw, localRaw, readerRaw, wsRaw] = await Promise.all([
    readFile(join(root, 'package.json'), 'utf8'),
    readFile(join(root, 'src/web/app.css'), 'utf8'),
    readFile(join(root, 'src/web/components/project/WikiGraph.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/wiki/wiki-graph-layout.ts'), 'utf8'),
    readFile(join(root, 'src/web/components/wiki/WikiGraphNodes.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/wiki/WikiLocalGraph.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/wiki/WikiPageReader.tsx'), 'utf8'),
    readFile(join(root, 'src/web/components/wiki/WikiWorkspace.tsx'), 'utf8'),
  ])

  // Zero @xyflow/react anywhere in package.json or src/web
  assert.doesNotMatch(pkgRaw, /@xyflow\/react/)
  const webFiles = await collectFiles(join(root, 'src/web'))
  for (const file of webFiles) {
    const text = await readFile(file, 'utf8')
    assert.doesNotMatch(text, /@xyflow\/react/, `${file} must not reference @xyflow/react`)
  }

  // d3-force strictly isolated behind lazy WikiWorkspace/WikiGraph (never in dist/app.js)
  assert.match(layoutRaw, /from 'd3-force'/)
  assert.doesNotMatch(localRaw, /from 'd3-force'/)
  assert.doesNotMatch(readerRaw, /d3-force|wiki-graph-layout/)
  assert.match(wsRaw, /const WikiGraph = lazy\(\(\) => import\('\.\.\/project\/WikiGraph\.tsx'\)\)/)

  // Main SVG renders first inside wiki-knowledge-graph and edges render before nodes
  const graphHostIdx = graphRaw.indexOf('data-testid="wiki-knowledge-graph"')
  const firstSvgIdx = graphRaw.indexOf('<svg', graphHostIdx)
  const firstToolbarBtnIdx = graphRaw.indexOf('FLOAT_BAR_CLS', graphHostIdx)
  assert.ok(firstSvgIdx > graphHostIdx && firstSvgIdx < firstToolbarBtnIdx, 'Main graph <svg> must precede floating toolbar icons')
  assert.ok(graphRaw.indexOf('className="edges') < graphRaw.indexOf('className="nodes"'))

  // Reader embeds WikiLocalGraph
  assert.match(readerRaw, /<WikiLocalGraph\b/)

  // app.css removed xyflow and added katex-display + md-preview-img + semantic SVG classes + search/file-link polish
  assert.doesNotMatch(cssRaw, /@layer[^;]*xyflow|@xyflow|\.react-flow|\.tycho-wiki-flow/)
  assert.match(cssRaw, /\.katex-display\s*\{[^}]*overflow-x:\s*auto/)
  assert.match(cssRaw, /\.md-preview-img[\s\S]*cursor:\s*zoom-in[\s\S]*object-fit:\s*contain/)
  assert.match(cssRaw, /\.tycho-graph-edges\s*\{\s*pointer-events:\s*none;\s*\}/)
  assert.match(cssRaw, /input\[type="search"\]::-webkit-search-cancel-button/)
  assert.match(cssRaw, /\.markdown a\.file-link\s*\{[^}]*display:\s*inline-flex/)

  // Round 1 gate fixes: stale hover reset + caption footer, search drag & drawer tooltip/occlusion & Escape guard
  assert.match(localRaw, /useEffect\(\(\) => \{[\s\S]*setHoveredPath\(null\)[\s\S]*\}, \[page\.path\]\)/)
  assert.match(localRaw, /data-testid="wiki-local-graph-caption"/)
  assert.match(graphRaw, /for \(const node of model\.pages\)/)
  assert.match(graphRaw, /hoveredNode\.path !== selectedPath/)
  assert.match(graphRaw, /size\.width - 308/)
  assert.match(graphRaw, /ev\.defaultPrevented/)
  assert.match(graphRaw, /type="text"\s+role="searchbox"/)

  // Strict LOC budgets
  const countLines = (s: string) => s.replace(/\r?\n$/, '').split(/\r?\n/).length
  assert.ok(countLines(localRaw) <= 220, `WikiLocalGraph.tsx must be <= 220 LOC (got ${countLines(localRaw)})`)
  assert.ok(countLines(layoutRaw) <= 500, `wiki-graph-layout.ts must be <= 500 LOC (got ${countLines(layoutRaw)})`)
  assert.ok(countLines(nodesRaw) <= 500, `WikiGraphNodes.tsx must be <= 500 LOC (got ${countLines(nodesRaw)})`)
  assert.ok(countLines(graphRaw) <= 500, `WikiGraph.tsx must be <= 500 LOC (got ${countLines(graphRaw)})`)
})
