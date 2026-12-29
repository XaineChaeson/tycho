import type { Machine } from '../../../contracts/api.ts'

export type Skill = {
  slug: string
  name: string
  description: string
  bytes: number
  files: number
  revision: string
}

export type Source = {
  id: string
  name: string
  remote: string
  branch: string
  subpath: string
  commit: string
  updated: number
  skills: Skill[]
}

export type SkillDiffSummary = {
  added: string[]
  removed: string[]
  modified: string[]
  bytesDelta: number
}

export type Grant = {
  source: string
  slug: string
  revision: string
  machines: string[]
  pendingRevision?: string
  removedUpstream?: boolean
  pendingDiff?: SkillDiffSummary
  previousRevision?: string
}

export type LegacySkill = {
  slug: string
  source: string
  machines: string[]
  projects?: string[]
  enabled?: boolean
  quarantined?: boolean
  loading?: string
  revision?: string
}

export type NodeSyncState = {
  syncedAt: number
  revisions: Record<string, string>
}

export type Registry = {
  sources: Source[]
  grants: Grant[]
  legacySkills?: LegacySkill[]
  nodeSync?: Record<string, NodeSyncState>
}

export type SkillDetailFile = {
  path: string
  size: number
  executable?: boolean
}

export type SkillDetailResponse = {
  source: string
  slug: string
  commit: string
  revision: string
  frontmatter: { name: string; description: string; [key: string]: unknown }
  content: string
  body: string
  truncated?: boolean
  files: SkillDetailFile[]
}

export type SkillFileResponse = {
  source: string
  slug: string
  path: string
  commit: string
  size: number
  executable?: boolean
  binary?: boolean
  truncated?: boolean
  content: string
}

export type SkillDiffResponse = {
  source: string
  slug: string
  baseCommit: string
  headCommit: string
  files: Array<{
    path: string
    status: 'added' | 'removed' | 'modified'
    before: string
    after: string
    binary?: boolean
    truncated?: boolean
  }>
}

export type CatalogEntry = {
  key: string
  source: Source
  skill: Skill
  grant?: Grant
  pending: boolean
  removedUpstream: boolean
  unfetched: boolean
  grantedMachines: string[]
  onlineGranted: string[]
}

export type MachineDrift = {
  nodeId: string
  nodeName: string
  online: boolean
  desiredCount: number
  syncedAt: number | null
  neverSynced: boolean
  added: string[]
  updated: string[]
  removed: string[]
  hasDrift: boolean
  desiredMap: Record<string, string>
  syncedMap: Record<string, string>
}

export type CellSyncState = 'synced' | 'add' | 'update' | 'remove' | 'ungranted'

export type SkillDriftSummary = {
  driftedNodes: string[]
  syncedNodes: string[]
  onlineDriftedNodes: string[]
}

export const ICO = 'h-3.5 w-3.5'
export const SPIN_CLS = 'animate-spin motion-reduce:animate-none'

export function fmtText(template: string, ...values: Array<string | number>): string {
  return template.replace(/\{(\d+)\}/g, (part, idx) => String(values[Number(idx)] ?? part))
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1048576).toFixed(1)} MB`
}

export function isMarkdownPath(relPath: string): boolean {
  return /\.(?:md|mdx|markdown)$/i.test(relPath)
}

export function basenameOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx === -1 ? relPath : relPath.slice(idx + 1)
}

export function nodeHarnessProjection(node: Machine): { harnesses: string[]; dirs: string[] } {
  const harnesses: string[] = []
  const seenH = new Set<string>()
  const dirs = new Set<string>(['~/.agents/skills'])
  for (const d of node.drivers) {
    const label = d.label || d.adapter || d.id
    if (!seenH.has(label)) {
      seenH.add(label)
      harnesses.push(label)
    }
    const key = `${d.adapter ?? ''} ${d.id} ${d.label}`.toLowerCase()
    if (key.includes('codex')) dirs.add('~/.codex/skills')
    if (key.includes('claude')) dirs.add('~/.claude/skills')
    if (key.includes('agy') || key.includes('antigravity') || key.includes('gemini')) {
      dirs.add('~/.gemini/config/skills')
    }
    if (key.includes('dsh')) dirs.add('~/.dsh/skills')
  }
  return { harnesses, dirs: [...dirs] }
}

export function buildCatalog(
  registry: Registry | undefined,
  nodes: ReadonlyArray<Machine>,
): CatalogEntry[] {
  const sources = registry?.sources ?? []
  const grants = registry?.grants ?? []
  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const sourceById = new Map(sources.map((s) => [s.id, s]))
  const grantByKey = new Map(grants.map((g) => [`${g.source}:${g.slug}`, g]))
  const seenKeys = new Set<string>()
  const out: CatalogEntry[] = []

  for (const source of sources) {
    for (const skill of source.skills) {
      const key = `${source.id}:${skill.slug}`
      seenKeys.add(key)
      const grant = grantByKey.get(key)
      const pending = Boolean(
        grant &&
          (grant.pendingRevision ||
            grant.removedUpstream ||
            (grant.revision && grant.revision !== skill.revision)),
      )
      const grantedMachines = grant?.machines ?? []
      out.push({
        key,
        source,
        skill,
        grant,
        pending,
        removedUpstream: Boolean(grant?.removedUpstream),
        unfetched: skill.files === 0 && skill.bytes === 0,
        grantedMachines,
        onlineGranted: grantedMachines.filter((id) => nodeById.get(id)?.online),
      })
    }
  }

  for (const grant of grants) {
    const key = `${grant.source}:${grant.slug}`
    if (seenKeys.has(key)) continue
    const source = sourceById.get(grant.source)
    if (!source) continue
    const grantedMachines = grant.machines ?? []
    out.push({
      key,
      source,
      skill: {
        slug: grant.slug,
        name: grant.slug,
        description: '',
        bytes: 0,
        files: 0,
        revision: grant.revision,
      },
      grant,
      pending: true,
      removedUpstream: true,
      unfetched: false,
      grantedMachines,
      onlineGranted: grantedMachines.filter((id) => nodeById.get(id)?.online),
    })
  }

  return out.sort((a, b) => {
    if (a.removedUpstream !== b.removedUpstream) return a.removedUpstream ? -1 : 1
    if (a.pending !== b.pending) return a.pending ? -1 : 1
    if ((a.grantedMachines.length > 0) !== (b.grantedMachines.length > 0)) {
      return a.grantedMachines.length > 0 ? -1 : 1
    }
    return a.skill.name.localeCompare(b.skill.name)
  })
}

export function buildLegacySkills(registry: Registry | undefined): LegacySkill[] {
  const sources = registry?.sources ?? []
  const grants = registry?.grants ?? []
  const sourceIds = new Set(sources.map((s) => s.id))
  const list: LegacySkill[] = [...(registry?.legacySkills ?? [])]
  const seen = new Set(list.map((x) => `${x.source}:${x.slug}`))
  for (const g of grants) {
    if (!sourceIds.has(g.source) && !seen.has(`${g.source}:${g.slug}`)) {
      seen.add(`${g.source}:${g.slug}`)
      list.push({ slug: g.slug, source: g.source, machines: g.machines, enabled: true })
    }
  }
  return list
}

export function computeFleetDrift(
  registry: Registry | undefined,
  nodes: ReadonlyArray<Machine>,
): Map<string, MachineDrift> {
  const sources = registry?.sources ?? []
  const grants = registry?.grants ?? []
  const nodeSync = registry?.nodeSync ?? {}
  const sourceIds = new Set(sources.map((s) => s.id))
  const result = new Map<string, MachineDrift>()

  for (const node of nodes) {
    const desiredMap: Record<string, string> = {}
    for (const grant of grants) {
      if (!sourceIds.has(grant.source)) continue
      if (!grant.machines.includes(node.id)) continue
      desiredMap[grant.slug] = grant.revision
    }
    const desiredSlugs = Object.keys(desiredMap)
    const syncState = nodeSync[node.id]
    const syncedMap = syncState?.revisions ?? {}
    const neverSynced = !syncState && desiredSlugs.length > 0

    const added: string[] = []
    const updated: string[] = []
    const removed: string[] = []

    for (const slug of desiredSlugs) {
      const syncedRev = syncedMap[slug]
      if (!syncedRev) added.push(slug)
      else if (syncedRev !== desiredMap[slug]) updated.push(slug)
    }
    for (const slug of Object.keys(syncedMap)) {
      if (!Object.hasOwn(desiredMap, slug)) removed.push(slug)
    }

    const hasDrift =
      neverSynced || added.length > 0 || updated.length > 0 || removed.length > 0

    result.set(node.id, {
      nodeId: node.id,
      nodeName: node.name,
      online: node.online,
      desiredCount: desiredSlugs.length,
      syncedAt: syncState?.syncedAt ?? null,
      neverSynced,
      added,
      updated,
      removed,
      hasDrift,
      desiredMap,
      syncedMap,
    })
  }

  return result
}

export function getCellSyncState(
  entry: CatalogEntry,
  nodeId: string,
  driftMap: Map<string, MachineDrift>,
): CellSyncState {
  const drift = driftMap.get(nodeId)
  const granted = entry.grantedMachines.includes(nodeId)
  const syncedRev = drift?.syncedMap[entry.skill.slug]

  if (granted) {
    const desiredRev = entry.grant?.revision ?? entry.skill.revision
    if (!drift || drift.neverSynced || !syncedRev) return 'add'
    if (syncedRev !== desiredRev) return 'update'
    return 'synced'
  }
  return drift?.removed.includes(entry.skill.slug) ? 'remove' : 'ungranted'
}

export function getSkillDriftSummary(
  entry: CatalogEntry,
  nodes: ReadonlyArray<Machine>,
  driftMap: Map<string, MachineDrift>,
): SkillDriftSummary {
  const driftedNodes: string[] = []
  const syncedNodes: string[] = []
  const onlineDriftedNodes: string[] = []

  for (const node of nodes) {
    const cell = getCellSyncState(entry, node.id, driftMap)
    if (cell === 'synced') {
      syncedNodes.push(node.id)
    } else if (cell === 'add' || cell === 'update' || cell === 'remove') {
      driftedNodes.push(node.id)
      if (node.online) onlineDriftedNodes.push(node.id)
    }
  }

  return { driftedNodes, syncedNodes, onlineDriftedNodes }
}

export function formatDriftTag(drift: MachineDrift, firstSyncText: string): string {
  if (drift.neverSynced) return `${firstSyncText} +${drift.desiredCount}`
  const parts: string[] = []
  if (drift.added.length > 0) parts.push(`+${drift.added.length}`)
  if (drift.updated.length > 0) parts.push(`~${drift.updated.length}`)
  if (drift.removed.length > 0) parts.push(`-${drift.removed.length}`)
  return parts.join(' ')
}
