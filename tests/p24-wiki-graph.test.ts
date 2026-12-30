import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Project } from '../src/contracts/api.ts'
import type { Vault as GitVault } from '../src/modules/wiki/git.ts'
import { describe, extractLinks, lintPages, resolveWikiTarget } from '../src/modules/wiki/pages.ts'
import {
  ALL_PROJECTS_LENS,
  GROUP_HEADER_H,
  buildWikiGraphModel,
  classifyPageAccessForProject,
  computeFolderMountedProjects,
  detectHubIndexPaths,
  getDomainFolder,
  type WikiGraphPage,
} from '../src/web/components/wiki/wiki-graph-layout.ts'
import {
  buildFolderLabels,
  normalizePath as normalizeWebWikiPath,
  resolveWikiTarget as resolveWebWikiTarget,
  type Vault as WebVault,
} from '../src/web/components/wiki/wiki-helpers.ts'

const mockGitVault: GitVault = {
  id: 'v1',
  name: 'Team Wiki',
  branch: 'main',
  projects: ['p-cluster', 'p-research'],
}

function makePage(path: string, content: string) {
  return describe({ path, blob: `blob-${path}`, content }, 'commit-1', mockGitVault)
}

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  )
}

test('P24 Backend: extractLinks extracts wikilinks + relative .md links while ignoring code, URLs, anchors & images', () => {
  const body = [
    '# GPU Guide',
    '',
    'Wikilinks: [[ty-cluster/guardrails]] and [[index|Home Page]] and [[ty-research/exp#metrics]].',
    'Relative md: [Guardrails](guardrails.md), [Self Hash](./guardrails.md#limits), [Parent](../ty-research/notes.md#top),',
    '[Root](/SCHEMA.md), [Spaced](<./sub/run book.md> "Title"), [Encoded](./sub/run%20book.md?v=1),',
    '[Self](./gpu-guide.md#sec), [Escape](../../../outside.md).',
    '',
    'Ignored: [Web](https://example.com/a.md), [HTTP](http://localhost/b.md), [Mail](mailto:ops@example.com),',
    '[Anchor](#overview), ![Diagram](./diagram.md), [Script](./deploy.py), [Proto](//cdn.example.com/doc.md).',
    '',
    'Inline code ignored: `[NotLink](./fake1.md)` and `` `[[fake-wiki]]` `[NotLink2](../fake2.md)` ``.',
    '',
    '```markdown',
    '[FencedLink](./fake-fenced.md)',
    '[[fake-fenced-wiki]]',
    '```',
    '',
    '~~~md',
    '[TildeLink](../fake-tilde.md)',
    '~~~',
  ].join('\n')

  const links = extractLinks(body, 'ty-cluster/gpu-guide.md')
  assert.deepEqual(links, [
    'ty-cluster/guardrails',
    'index',
    'ty-research/exp',
    'ty-cluster/guardrails.md',
    'ty-research/notes.md',
    'SCHEMA.md',
    'ty-cluster/sub/run book.md',
  ])
})

test('P24 Backend: describe + resolveWikiTarget + lintPages handle wikilinks and resolved .md links without false alarms', () => {
  const index = makePage(
    'index.md',
    [
      '# Index',
      '- [Guardrails](./ty-cluster/guardrails.md)',
      '- [Research Notes](ty-research/notes.md#summary)',
      '- [[ty-cluster/gpu-guide|GPU]]',
    ].join('\n'),
  )
  const guardrails = makePage(
    'ty-cluster/guardrails.md',
    '---\ntitle: Cluster Guardrails\n---\nBack to [Index](../index.md) or [GPU](./gpu-guide.md#setup).',
  )
  const gpu = makePage(
    'ty-cluster/gpu-guide.md',
    '# GPU Guide\nSee [[Cluster Guardrails]] and [Notes](../ty-research/notes.md).',
  )
  const notes = makePage(
    'ty-research/notes.md',
    '# Research Notes\nCross-read [Cluster Guardrails](../ty-cluster/guardrails.md) and broken [Ghost](./ghost.md).',
  )
  const rootBroken = makePage(
    'broken-root.md',
    '# Broken Root\nPoints to wrong location [Wrong](guardrails.md) and [[missing-wiki]].',
  )

  const all = [index, guardrails, gpu, notes, rootBroken]
  const raw = new Map(all.map((p) => [p.path, p.body]))

  assert.equal(resolveWikiTarget(all, 'index.md', 'ty-cluster/guardrails.md'), 'ty-cluster/guardrails.md')
  assert.equal(resolveWikiTarget(all, 'ty-cluster/gpu-guide.md', './guardrails.md#sec'), 'ty-cluster/guardrails.md')
  assert.equal(resolveWikiTarget(all, 'ty-cluster/gpu-guide.md', 'Cluster Guardrails'), 'ty-cluster/guardrails.md')
  // Root-relative missing .md must NOT falsely match nested ty-cluster/guardrails.md
  assert.equal(resolveWikiTarget(all, 'broken-root.md', 'guardrails.md'), null)

  const cleanIssues = lintPages([index, guardrails, gpu], all, raw)
  assert.deepEqual(cleanIssues, [])

  const brokenIssues = lintPages([notes, rootBroken], all, raw)
  const targets = brokenIssues.filter((i) => i.kind === 'broken_link').map((i) => `${i.path}->${i.target}`)
  assert.deepEqual(targets, [
    'ty-research/notes.md->ty-research/ghost.md',
    'broken-root.md->missing-wiki',
    'broken-root.md->guardrails.md',
  ])
})

test('P24 Layout: Domain Map compound layout guarantees zero overlap, strict containment, and mounted project badges', () => {
  const projects: Project[] = [
    { id: 'p-cluster', name: 'TY-cluster' },
    { id: 'p-research', name: 'TY-research' },
    { id: 'p-child', name: 'GPU-Ops', parent: 'p-cluster' },
  ]
  const vault: WebVault = {
    id: 'default',
    name: 'Knowledge Vault',
    branch: 'main',
    projects: ['p-cluster', 'p-research'],
    grants: {
      'p-cluster': { readPrefixes: ['index.md', 'ty-cluster'], writePrefixes: ['ty-cluster'] },
      'p-research': {
        readPrefixes: ['index.md', 'ty-research', 'ty-cluster/guardrails.md'],
        writePrefixes: ['ty-research'],
      },
    },
  }

  const pages: WikiGraphPage[] = [
    { page_id: 'index', path: 'index.md', title: 'Index', links: ['ty-cluster/guardrails.md', 'ty-research/exp.md'] },
    { page_id: 'schema', path: 'SCHEMA.md', title: 'Schema', always_load: true, loading: 'resident', links: [] },
    { page_id: 'c1', path: 'ty-cluster/guardrails.md', title: 'Guardrails', always_load: true, loading: 'resident', links: ['ty-cluster/slurm.md'] },
    { page_id: 'c2', path: 'ty-cluster/slurm.md', title: 'Slurm Queue', links: ['ty-cluster/storage.md'] },
    { page_id: 'c3', path: 'ty-cluster/storage.md', title: 'Storage', stale: true, links: [] },
    { page_id: 'c4', path: 'ty-cluster/network.md', title: 'Network', links: [] },
    { page_id: 'r1', path: 'ty-research/exp.md', title: 'Experiments', links: ['ty-cluster/guardrails.md', 'ty-research/missing.md'] },
    { page_id: 'r2', path: 'ty-research/eval.md', title: 'Evaluation', links: ['ty-research/exp.md'] },
    { page_id: 'h1', path: 'health/sleep.md', title: 'Sleep Log', links: [] },
    { page_id: 'm1', path: 'media/books.md', title: 'Books', links: [] },
    { page_id: 't1', path: 'tycho/arch.md', title: 'Tycho Architecture', links: ['ty-cluster/guardrails.md'] },
  ]
  const folderLabels = buildFolderLabels(projects, 'zh-CN', pages)

  const model = buildWikiGraphModel({
    pages,
    resolveTarget: (cur, raw) => resolveWebWikiTarget(pages, cur, raw, 'wikilink'),
    vault,
    projects,
    folderLabels,
    lang: 'zh-CN',
    scope: 'global',
    showIndexEdges: false,
    lensProjectId: ALL_PROJECTS_LENS,
  })

  // Groups created for every distinct top-level domain
  const groupFolders = model.groups.map((g) => g.folder).sort()
  assert.deepEqual(groupFolders, ['/', 'health', 'media', 'ty-cluster', 'ty-research', 'tycho'])
  assert.equal(getDomainFolder('projects/p-cluster/doc.md'), 'projects/p-cluster')

  // Root banner sits strictly above all domain groups
  const rootGroup = model.groups.find((g) => g.folder === '/')!
  for (const g of model.groups) {
    if (g.folder !== '/') assert.ok(rootGroup.y + rootGroup.height < g.y, `${g.folder} must sit below root banner`)
  }

  // Zero overlap between ANY two domain groups
  for (let i = 0; i < model.groups.length; i++) {
    for (let j = i + 1; j < model.groups.length; j++) {
      assert.equal(
        rectsOverlap(model.groups[i]!, model.groups[j]!),
        false,
        `Groups ${model.groups[i]!.folder} and ${model.groups[j]!.folder} overlapped`,
      )
    }
  }

  // Every page strictly inside its parent domain container & zero overlap between ANY two pages
  const groupById = new Map(model.groups.map((g) => [g.id, g]))
  for (const p of model.pages) {
    const g = groupById.get(p.parentId)!
    assert.ok(p.x > 0 && p.x + p.width <= g.width, `${p.path} horizontal bounds out of parent`)
    assert.ok(p.y >= GROUP_HEADER_H && p.y + p.height <= g.height, `${p.path} vertical bounds out of parent`)
  }
  for (let i = 0; i < model.pages.length; i++) {
    const a = model.pages[i]!
    for (let j = i + 1; j < model.pages.length; j++) {
      const b = model.pages[j]!
      assert.equal(
        rectsOverlap(
          { x: a.absX, y: a.absY, width: a.width, height: a.height },
          { x: b.absX, y: b.absY, width: b.width, height: b.height },
        ),
        false,
        `Pages ${a.path} and ${b.path} overlapped`,
      )
    }
  }

  // Mounted project badges: ty-cluster has TY-cluster write + TY-research read; health/media have none (unmounted)
  const clusterBadges = computeFolderMountedProjects(
    'ty-cluster',
    ['ty-cluster/guardrails.md', 'ty-cluster/slurm.md'],
    vault,
    projects,
  )
  assert.ok(clusterBadges.some((b) => b.projectId === 'p-cluster' && b.mode === 'write'))
  assert.ok(clusterBadges.some((b) => b.projectId === 'p-research' && b.mode === 'read'))
  assert.deepEqual(computeFolderMountedProjects('health', ['health/sleep.md'], vault, projects), [])

  // Cross-folder vs intra-folder edge distinction
  const crossEdge = model.edges.find((e) => e.source === 'ty-research/exp.md' && e.target === 'ty-cluster/guardrails.md')
  const intraEdge = model.edges.find((e) => e.source === 'ty-cluster/guardrails.md' && e.target === 'ty-cluster/slurm.md')
  assert.equal(crossEdge?.crossFolder, true)
  assert.equal(intraEdge?.crossFolder, false)
})

test('P24 Hub Governance: suppresses root index fan-out edges (>= 50% & >= 5 targets) by default and restores on toggle', () => {
  const pages: WikiGraphPage[] = [
    {
      page_id: 'index',
      path: 'index.md',
      title: 'Vault Index',
      links: ['a/p1.md', 'a/p2.md', 'b/p3.md', 'b/p4.md', 'c/p5.md', 'c/p6.md'],
    },
    { page_id: 'p1', path: 'a/p1.md', title: 'P1', links: ['b/p3.md'] },
    { page_id: 'p2', path: 'a/p2.md', title: 'P2', links: [] },
    { page_id: 'p3', path: 'b/p3.md', title: 'P3', links: ['c/p5.md'] },
    { page_id: 'p4', path: 'b/p4.md', title: 'P4', links: [] },
    { page_id: 'p5', path: 'c/p5.md', title: 'P5', links: [] },
    { page_id: 'p6', path: 'c/p6.md', title: 'P6', links: [] },
  ]
  const resolveTarget = (cur: string, raw: string) => resolveWebWikiTarget(pages, cur, raw, 'wikilink')

  const hidden = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'global',
    showIndexEdges: false,
  })
  assert.ok(hidden.hubIndexPaths.has('index.md'))
  assert.equal(hidden.suppressedIndexEdgeCount, 6)
  assert.equal(hidden.edges.length, 2)
  assert.ok(hidden.edges.every((e) => e.source !== 'index.md'))
  // Non-hub pages only linked by index.md are detected as orphans when index edges are suppressed
  assert.equal(hidden.filterCounts.orphan, 3)

  const shown = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'global',
    showIndexEdges: true,
  })
  assert.equal(shown.suppressedIndexEdgeCount, 0)
  assert.equal(shown.edges.length, 8)
  assert.equal(shown.edges.filter((e) => e.isIndexEdge).length, 6)

  // Small wiki (< 5 targets from root) must NOT be suppressed
  const smallPages: WikiGraphPage[] = [
    { page_id: 'index', path: 'index.md', title: 'Index', links: ['a/1.md', 'a/2.md', 'a/3.md'] },
    { page_id: '1', path: 'a/1.md', title: '1', links: [] },
    { page_id: '2', path: 'a/2.md', title: '2', links: [] },
    { page_id: '3', path: 'a/3.md', title: '3', links: [] },
  ]
  assert.equal(
    detectHubIndexPaths(smallPages, [
      { source: 'index.md', target: 'a/1.md' },
      { source: 'index.md', target: 'a/2.md' },
      { source: 'index.md', target: 'a/3.md' },
    ]).size,
    0,
  )
})

test('P24 Project Mount Lens: classifies write, cross-folder read, resident highlight, child inheritance, pinned RO & outside', () => {
  const projects: Project[] = [
    { id: 'p-cluster', name: 'TY-cluster' },
    { id: 'p-research', name: 'TY-research' },
    { id: 'p-lead', name: 'Research-Alpha', parent: 'p-research' },
    { id: 'p-pinned', name: 'Pinned-Audit' },
  ]
  const vault: WebVault = {
    id: 'default',
    name: 'Vault',
    branch: 'main',
    projects: ['p-cluster', 'p-research', 'p-pinned'],
    grants: {
      'p-cluster': { readPrefixes: ['ty-cluster'], writePrefixes: ['ty-cluster'] },
      'p-research': {
        readPrefixes: ['ty-research', 'ty-cluster/guardrails.md'],
        writePrefixes: ['ty-research'],
      },
      'p-pinned': {
        readPrefixes: ['ty-cluster'],
        writePrefixes: ['ty-cluster'],
        pinnedCommit: 'a'.repeat(40),
      },
    },
  }
  const pages: WikiGraphPage[] = [
    { page_id: 'r1', path: 'ty-research/exp.md', title: 'Exp', always_load: true, loading: 'resident', links: ['ty-cluster/guardrails.md'] },
    { page_id: 'c1', path: 'ty-cluster/guardrails.md', title: 'Guardrails', always_load: true, loading: 'resident', links: [] },
    { page_id: 'c2', path: 'ty-cluster/internal.md', title: 'Cluster Internal', always_load: true, loading: 'resident', links: [] },
    { page_id: 'h1', path: 'health/diet.md', title: 'Diet', links: [] },
  ]

  // TY-research lens: write on ty-research/*, read on ty-cluster/guardrails.md, outside on ty-cluster/internal.md & health/*
  const resModel = buildWikiGraphModel({
    pages,
    resolveTarget: (cur, raw) => resolveWebWikiTarget(pages, cur, raw, 'wikilink'),
    vault,
    projects,
    scope: 'global',
    showIndexEdges: false,
    lensProjectId: 'p-research',
  })
  assert.equal(resModel.pageByPath.get('ty-research/exp.md')?.lensState, 'write')
  assert.equal(resModel.pageByPath.get('ty-research/exp.md')?.lensResident, true)
  assert.equal(resModel.pageByPath.get('ty-cluster/guardrails.md')?.lensState, 'read')
  assert.equal(resModel.pageByPath.get('ty-cluster/guardrails.md')?.lensResident, true)
  assert.equal(resModel.pageByPath.get('ty-cluster/internal.md')?.lensState, 'outside')
  assert.equal(resModel.pageByPath.get('ty-cluster/internal.md')?.lensResident, false)
  assert.equal(resModel.pageByPath.get('health/diet.md')?.lensState, 'outside')

  // Domain group states reflect highest visible access in container
  const byFolder = new Map(resModel.groups.map((g) => [g.folder, g.lensState]))
  assert.equal(byFolder.get('ty-research'), 'write')
  assert.equal(byFolder.get('ty-cluster'), 'read')
  assert.equal(byFolder.get('health'), 'outside')

  // Child lead inherits parent access cleanly
  assert.equal(
    classifyPageAccessForProject('ty-research/exp.md', vault, projects[2], projects),
    'write',
  )
  assert.equal(
    classifyPageAccessForProject('ty-cluster/guardrails.md', vault, projects[2], projects),
    'read',
  )
  assert.equal(
    classifyPageAccessForProject('ty-cluster/internal.md', vault, projects[2], projects),
    'outside',
  )

  // Pinned commit downgrades writable prefix to read-only
  assert.equal(
    classifyPageAccessForProject('ty-cluster/internal.md', vault, projects[3], projects),
    'read',
  )
})

test('P24 Local Scope & Quick Filters: 1-hop neighborhood and resident/stale/orphan/broken filters work accurately', () => {
  const pages: WikiGraphPage[] = [
    { page_id: 'a', path: 'd1/a.md', title: 'A', links: ['d2/b.md'] },
    { page_id: 'b', path: 'd2/b.md', title: 'B', always_load: true, loading: 'resident', links: ['d2/c.md', 'd2/broken.md'] },
    { page_id: 'c', path: 'd2/c.md', title: 'C', stale: true, links: ['d3/d.md'] },
    { page_id: 'd', path: 'd3/d.md', title: 'D', links: [] },
    { page_id: 'e', path: 'd3/e.md', title: 'Orphan', links: [] },
  ]
  const resolveTarget = (cur: string, raw: string) => resolveWebWikiTarget(pages, cur, raw, 'wikilink')

  // Local 1-hop around d2/b.md includes incoming (d1/a.md), self (d2/b.md), and outgoing (d2/c.md), excluding 2-hop (d3/d.md) & orphan (d3/e.md)
  const local = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'local',
    focusPath: 'd2/b.md',
    showIndexEdges: false,
  })
  assert.deepEqual(
    local.pages.map((p) => p.path).sort(),
    ['d1/a.md', 'd2/b.md', 'd2/c.md'],
  )

  // Quick filters on global scope
  const brokenOnly = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'global',
    showIndexEdges: false,
    quickFilter: 'broken',
  })
  assert.deepEqual(brokenOnly.pages.map((p) => p.path), ['d2/b.md'])
  assert.deepEqual(brokenOnly.filterCounts, { all: 5, resident: 1, stale: 1, orphan: 1, broken: 1 })

  const residentOnly = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'global',
    showIndexEdges: false,
    quickFilter: 'resident',
  })
  assert.deepEqual(residentOnly.pages.map((p) => p.path), ['d2/b.md'])

  const staleOnly = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'global',
    showIndexEdges: false,
    quickFilter: 'stale',
  })
  assert.deepEqual(staleOnly.pages.map((p) => p.path), ['d2/c.md'])

  const orphanOnly = buildWikiGraphModel({
    pages,
    resolveTarget,
    scope: 'global',
    showIndexEdges: false,
    quickFilter: 'orphan',
  })
  assert.deepEqual(orphanOnly.pages.map((p) => p.path), ['d3/e.md'])
})

test('P24 Gate Fixes: web resolveWikiTarget aligns with backend (.md non-basename fallback & %20 decode) and projects/<id> explicit prefix guard', async () => {
  const pages: WikiGraphPage[] = [
    { page_id: 'guardrails', path: 'ty-cluster/guardrails.md', title: 'Cluster Guardrails', links: [] },
    { page_id: 'runbook', path: 'ty-cluster/sub/run book.md', title: 'Run Book', links: [] },
    { page_id: 'outside', path: 'outside.md', title: 'Outside', links: [] },
  ]

  // URL-encoded spaces decode cleanly; malformed % does not throw; root traversal blocked
  assert.equal(normalizeWebWikiPath('ty-cluster/gpu.md', './sub/run%20book.md?v=1#top'), 'ty-cluster/sub/run book.md')
  assert.equal(normalizeWebWikiPath('ty-cluster/gpu.md', './sub/100%ZZ.md'), 'ty-cluster/sub/100%ZZ.md')
  assert.equal(normalizeWebWikiPath('ty-cluster/gpu.md', '../../../outside.md'), '')
  assert.equal(normalizeWebWikiPath('ty-cluster/gpu.md', './%2e%2e/%2e%2e/outside.md'), '')

  // Broken root-relative .md link must NOT falsely basename-match nested ty-cluster/guardrails.md
  assert.equal(resolveWebWikiTarget(pages, 'broken-root.md', 'guardrails.md', 'wikilink'), null)
  assert.equal(resolveWebWikiTarget(pages, 'broken-root.md', 'guardrails.md', 'link'), null)
  assert.equal(resolveWebWikiTarget(pages, 'ty-cluster/gpu.md', '../../../outside.md', 'link'), null)

  // Encoded relative path resolves cleanly, and non-.md wikilinks still allow basename/title fallback
  assert.equal(resolveWebWikiTarget(pages, 'ty-cluster/gpu.md', './sub/run%20book.md?v=1', 'wikilink'), 'ty-cluster/sub/run book.md')
  assert.equal(resolveWebWikiTarget(pages, 'ty-cluster/gpu.md', './sub/run%20book.md#step', 'link'), 'ty-cluster/sub/run book.md')
  assert.equal(resolveWebWikiTarget(pages, 'broken-root.md', 'Cluster Guardrails', 'wikilink'), 'ty-cluster/guardrails.md')
  assert.equal(resolveWebWikiTarget(pages, 'broken-root.md', 'guardrails', 'wikilink'), 'ty-cluster/guardrails.md')

  // computeFolderMountedProjects respects explicit readPrefixes / writePrefixes on projects/<id>
  const projects: Project[] = [
    { id: 'p-restricted', name: 'Restricted' },
    { id: 'p-unscoped-read', name: 'UnscopedRead' },
    { id: 'p-open', name: 'Open' },
  ]
  const vault: WebVault = {
    id: 'v1',
    name: 'Vault',
    branch: 'main',
    projects: ['p-restricted', 'p-unscoped-read', 'p-open'],
    grants: {
      'p-restricted': { readPrefixes: ['ty-cluster'], writePrefixes: ['ty-cluster'] },
      'p-unscoped-read': { unrestrictedRead: true, writePrefixes: ['ty-cluster'] },
      'p-open': { unrestrictedRead: true },
    },
  }
  assert.deepEqual(
    computeFolderMountedProjects('projects/p-restricted', ['projects/p-restricted/note.md'], vault, projects),
    [],
  )
  assert.deepEqual(
    computeFolderMountedProjects('projects/p-unscoped-read', ['projects/p-unscoped-read/note.md'], vault, projects)
      .map((b) => [b.projectId, b.mode]),
    [['p-unscoped-read', 'read']],
  )
  assert.deepEqual(
    computeFolderMountedProjects('projects/p-open', ['projects/p-open/note.md'], vault, projects)
      .map((b) => [b.projectId, b.mode]),
    [['p-open', 'write']],
  )

  // Static contract checks for ReactFlow manual z-index layering, non-intercepting edges, memoized resolveTarget, and dimmed opacity
  const root = join(import.meta.dirname, '..')
  const [graphSrc, cssSrc, wsSrc] = await Promise.all([
    readFile(join(root, 'src/web/components/project/WikiGraph.tsx'), 'utf8'),
    readFile(join(root, 'src/web/app.css'), 'utf8'),
    readFile(join(root, 'src/web/components/wiki/WikiWorkspace.tsx'), 'utf8'),
  ])
  assert.match(graphSrc, /zIndexMode="manual"/)
  assert.match(graphSrc, /edgesFocusable=\{false\}/)
  assert.match(graphSrc, /edgesReconnectable=\{false\}/)
  assert.match(graphSrc, /interactionWidth:\s*0/)
  assert.match(graphSrc, /zIndex:\s*1,/)
  assert.match(graphSrc, /onNodesChange=\{handleNodesChange\}/)
  assert.match(graphSrc, /className="relative min-w-0 flex-1 overflow-hidden"/)
  assert.match(graphSrc, /className="hidden xl:block"/)
  assert.match(cssSrc, /\.tycho-wiki-flow \.react-flow__edge\s*\{\s*pointer-events:\s*none;\s*\}/)
  assert.match(cssSrc, /\.tycho-flow-dimmed\s*\{\s*opacity:\s*0\.45;\s*\}/)
  assert.match(wsSrc, /const resolveGraphTarget = useCallback\(/)
  assert.match(wsSrc, /resolveTarget=\{resolveGraphTarget\}/)
})
