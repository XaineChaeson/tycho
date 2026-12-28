import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle, CheckCircle2, Diff, FileText, FolderGit2, GitBranch, Plus, RefreshCw, RotateCcw,
  Server, Settings2, Sparkles, Trash2, UploadCloud,
} from 'lucide-react'
import { Suspense, lazy, useMemo, useState } from 'react'
import type { Machine } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { useAsyncForm } from '../../lib/ui-helpers.ts'
import { MarkdownContent } from '../chat/MarkdownContent.tsx'
import type { DiffFile } from '../ui/GitDiffViewer.tsx'
import {
  Button, Collapsible, EmptyState, ErrorState, FilterBar, INPUT_CLS, IdChip, KpiStrip,
  LoadingState, Lozenge, PageHeader, SegmentedControl, Select, SettingsGroup, Sheet, SkeletonCard,
  StatusDot, Switch, Tabs, cn, toast, type SelectOption,
} from '../ui/index.ts'
import { Callout, Field, SimpleTable, bytes, useConfirm, type ConfirmSpec } from './shared.tsx'

const GitDiffViewer = lazy(() => import('../ui/GitDiffViewer.tsx'))

type Skill = { slug: string; name: string; description: string; bytes: number; files: number; revision: string }
type Source = { id: string; name: string; remote: string; branch: string; subpath: string; commit: string; updated: number; skills: Skill[] }
type SkillDiffSummary = { added: string[]; removed: string[]; modified: string[]; bytesDelta: number }
type Grant = {
  source: string; slug: string; revision: string; machines: string[]
  pendingRevision?: string; removedUpstream?: boolean; pendingDiff?: SkillDiffSummary; previousRevision?: string
}
type LegacySkill = { slug: string; source: string; machines: string[]; enabled?: boolean; quarantined?: boolean; loading?: string }
type Registry = { sources: Source[]; grants: Grant[]; legacySkills?: LegacySkill[] }
type SkillDetailResponse = {
  source: string; slug: string; commit: string; revision: string
  frontmatter: { name: string; description: string; [key: string]: unknown }
  content: string; body: string; truncated?: boolean
  files: Array<{ path: string; size: number; executable?: boolean }>
}
type SkillDiffResponse = {
  source: string; slug: string; baseCommit: string; headCommit: string
  files: Array<{ path: string; status: 'added' | 'removed' | 'modified'; before: string; after: string; binary?: boolean; truncated?: boolean }>
}
type PageTab = 'catalog' | 'sources'
type StatusFilter = 'all' | 'enabled' | 'pending' | 'ungranted'
type InspectorTab = 'overview' | 'matrix' | 'diff'
type RegForm = { name: string; remote: string; branch: string; subpath: string }
type CatalogEntry = {
  key: string; source: Source; skill: Skill; grant?: Grant
  pending: boolean; removedUpstream: boolean; unfetched: boolean
  grantedMachines: string[]; onlineGranted: string[]
}

const ICO = 'h-3.5 w-3.5'
const SPIN_CLS = 'animate-spin motion-reduce:animate-none'
const CARD_CLS =
  'flex flex-col justify-between gap-3 rounded-card border bg-card p-4 ' +
  'transition-[border-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong'
const SOURCE_PILL_CLS =
  'inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-content-secondary'

function nodeHarnessProjection(node: Machine): { harnesses: string[]; dirs: string[] } {
  const harnesses: string[] = []
  const seenH = new Set<string>()
  const dirs = new Set<string>(['~/.agents/skills'])
  for (const d of node.drivers) {
    const label = d.label || d.adapter || d.id
    if (!seenH.has(label)) { seenH.add(label); harnesses.push(label) }
    const key = `${d.adapter ?? ''} ${d.id} ${d.label}`.toLowerCase()
    if (key.includes('codex')) dirs.add('~/.codex/skills')
    if (key.includes('claude')) dirs.add('~/.claude/skills')
    if (key.includes('agy') || key.includes('antigravity') || key.includes('gemini')) dirs.add('~/.gemini/config/skills')
    if (key.includes('dsh')) dirs.add('~/.dsh/skills')
  }
  return { harnesses, dirs: [...dirs] }
}

function SkillStatusLozenge({ entry }: { entry: CatalogEntry }) {
  const { tr } = useLocale()
  if (entry.removedUpstream) return <Lozenge tone="danger">{tr('上游已移除此技能')}</Lozenge>
  if (entry.pending) return <Lozenge tone="warning">{tr('待审核更新')}</Lozenge>
  if (entry.grantedMachines.length > 0) return <Lozenge tone="success">{tr('已启用')}</Lozenge>
  return <Lozenge tone="neutral">{tr('未授权')}</Lozenge>
}

function SkillInspectorSheet(props: {
  entry: CatalogEntry | null; tab: InspectorTab; onTabChange: (tab: InspectorTab) => void; onClose: () => void
  nodes: Machine[]; busyKey: string | null; fmtNum: Intl.NumberFormat
  onToggleGrant: (entry: CatalogEntry, nodeId: string, enable: boolean) => void
  onSyncMachines: (ids: string[]) => void; onAdopt: (entry: CatalogEntry, alsoSync: boolean) => void
  onRollbackGrant: (entry: CatalogEntry) => void; onRefresh: () => Promise<void>; ask: (spec: ConfirmSpec) => void
}) {
  const { tr } = useLocale()
  const { entry, tab, nodes, busyKey, fmtNum } = props
  const detailQ = useQuery({
    queryKey: ['skill-detail', entry?.source.id ?? '', entry?.skill.slug ?? '', entry?.grant?.revision ?? entry?.skill.revision ?? ''],
    queryFn: () => api<SkillDetailResponse>(`/api/skills/detail?${new URLSearchParams({ source: entry!.source.id, skill: entry!.skill.slug })}`),
    enabled: Boolean(entry && tab === 'overview'),
  })
  const diffQ = useQuery({
    queryKey: ['skill-diff', entry?.source.id ?? '', entry?.skill.slug ?? '', entry?.grant?.revision ?? '', entry?.grant?.pendingRevision ?? ''],
    queryFn: () => api<SkillDiffResponse>(`/api/skills/diff?${new URLSearchParams({ source: entry!.source.id, skill: entry!.skill.slug })}`),
    enabled: Boolean(entry && tab === 'diff' && entry.pending),
  })
  const diffFiles = useMemo<DiffFile[]>(
    () => (diffQ.data?.files ?? []).map((f) => ({ path: f.path, original: f.before, modified: f.after, status: f.status, binary: f.binary })),
    [diffQ.data],
  )
  const extraFrontmatter = useMemo(
    () => Object.entries(detailQ.data?.frontmatter ?? {}).filter(([k, v]) => k !== 'name' && k !== 'description' && v != null && v !== ''),
    [detailQ.data?.frontmatter],
  )
  const pDiff = entry?.grant?.pendingDiff

  return (
    <Sheet
      open={Boolean(entry)} onOpenChange={(open) => { if (!open) props.onClose() }}
      title={entry?.skill.name ?? ''} description={entry ? `${entry.source.name} · ${entry.skill.slug}` : undefined}
      widthClass="sm:w-[min(820px,96vw)]"
    >
      {entry && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <SkillStatusLozenge entry={entry} />
            <IdChip id={entry.grant?.revision ?? entry.skill.revision} label={(entry.grant?.revision ?? entry.skill.revision).slice(0, 12)} />
            <span className="text-caption text-content-secondary tabular">
              {tr('{0} 个文件 · {1} 字节', entry.skill.files, fmtNum.format(entry.skill.bytes))}
            </span>
          </div>

          <Tabs
            value={tab}
            onValueChange={(next) => props.onTabChange(next as InspectorTab)}
            items={[
              { value: 'overview', label: tr('文档与说明') },
              {
                value: 'matrix', label: tr('机器与工具矩阵'),
                badge: <Lozenge tone="neutral" className="tabular">{`${entry.grantedMachines.length}/${nodes.length}`}</Lozenge>,
              },
              { value: 'diff', label: tr('上游变更'), badge: entry.pending ? <Lozenge tone="warning">!</Lozenge> : undefined },
            ]}
          />

          {tab === 'overview' && (
            <div className="flex flex-col gap-4">
              {detailQ.isLoading ? (
                <LoadingState />
              ) : detailQ.error ? (
                <ErrorState message={(detailQ.error as Error).message} onRetry={() => void detailQ.refetch()} />
              ) : detailQ.data ? (
                <>
                  {extraFrontmatter.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {extraFrontmatter.map(([k, v]) => (
                        <Lozenge key={k} tone="neutral">{`${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`}</Lozenge>
                      ))}
                    </div>
                  )}
                  <div className="rounded-card border border-border-subtle bg-card p-4">
                    <MarkdownContent text={detailQ.data.body || detailQ.data.content} />
                  </div>
                  <Collapsible
                    defaultOpen variant="card" title={tr('文件清单')}
                    badge={<Lozenge tone="neutral" className="tabular">{tr('{0} 项', detailQ.data.files.length)}</Lozenge>}
                  >
                    <SimpleTable
                      flush label={tr('文件清单')} headers={[{ label: tr('文件名') }, { label: tr('大小'), align: 'right' }]}
                      rows={detailQ.data.files.map((f) => ({
                        key: f.path,
                        cells: [
                          <div className="flex items-center gap-2">
                            <FileText className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
                            <code className="font-code text-caption text-content">{f.path}</code>
                            {f.executable && <Lozenge tone="info">+x</Lozenge>}
                          </div>,
                          <span className="text-caption text-content-secondary tabular">{bytes(f.size)}</span>,
                        ],
                      }))}
                    />
                  </Collapsible>
                </>
              ) : null}
            </div>
          )}

          {tab === 'matrix' && (
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border-subtle bg-rail/60 px-3.5 py-2.5">
                <span className="text-ui font-medium text-content tabular">{tr('已授权 {0} / {1} 台机器', entry.grantedMachines.length, nodes.length)}</span>
                <Button
                  size="sm" variant="primary" disabled={entry.onlineGranted.length === 0 || busyKey !== null}
                  onClick={() => props.onSyncMachines(entry.onlineGranted)}
                >
                  <UploadCloud className={ICO} aria-hidden="true" />{tr('同步全部已授权在线机器')}
                </Button>
              </div>
              <SimpleTable
                label={tr('机器与工具矩阵')} empty={tr('尚无执行机器')}
                headers={[{ label: tr('机器') }, { label: tr('可用 Harness 与投射目录') }, { label: tr('授权') }, { label: tr('节点镜像'), align: 'right' }]}
                rows={nodes.map((node) => {
                  const granted = entry.grantedMachines.includes(node.id)
                  const proj = nodeHarnessProjection(node)
                  return {
                    key: node.id,
                    cells: [
                      <div className="flex flex-col gap-0.5">
                        <span className="font-medium text-content">{node.name}</span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusDot tone={node.online ? 'online' : 'offline'} label={node.online ? tr('在线') : tr('离线')} />
                          <span className="text-micro text-content-tertiary">{node.platform}</span>
                        </div>
                      </div>,
                      <div className="flex flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1">
                          {proj.harnesses.length === 0
                            ? <span className="text-caption text-content-tertiary">—</span>
                            : proj.harnesses.map((h) => <Lozenge key={h} tone="neutral">{h}</Lozenge>)}
                        </div>
                        <div className="flex flex-wrap items-center gap-1 font-code text-micro text-content-tertiary">
                          {proj.dirs.map((d) => <code key={d} className="rounded-chip bg-subtle px-1 py-0.5 text-content-secondary">{d}</code>)}
                        </div>
                      </div>,
                      <Switch
                        checked={granted} disabled={busyKey === `grant:${entry.key}:${node.id}`}
                        ariaLabel={`${tr('授权')} ${node.name}`}
                        onCheckedChange={(next) => props.onToggleGrant(entry, node.id, next)}
                      />,
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button size="sm" disabled={!granted || !node.online || busyKey !== null} onClick={() => props.onSyncMachines([node.id])}>
                          <UploadCloud className={ICO} aria-hidden="true" />{tr('同步')}
                        </Button>
                        <Button
                          size="sm" disabled={!granted || !node.online || busyKey !== null}
                          onClick={() =>
                            props.ask({
                              title: tr('确认回滚技能'), desc: tr('在已授权在线机器上将「{0}」回滚到上一镜像版本？', entry.skill.name),
                              label: tr('回滚镜像'),
                              run: async () => {
                                await api('/api/skills/rollback', { node: node.id, slug: entry.skill.slug })
                                toast({ title: tr('已回滚技能版本'), tone: 'success' }); await props.onRefresh()
                              },
                            })
                          }
                        >
                          <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚镜像')}
                        </Button>
                      </div>,
                    ],
                  }
                })}
              />
            </div>
          )}

          {tab === 'diff' && (
            <div className="flex flex-col gap-3.5">
              {!entry.pending ? (
                <EmptyState
                  icon={<CheckCircle2 className="h-5 w-5" aria-hidden="true" />} title={tr('当前无待审核的上游变更。')}
                  action={
                    entry.grant?.previousRevision ? (
                      <Button size="sm" onClick={() => props.onRollbackGrant(entry)}>
                        <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚主机授权版本')}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    {entry.grant && <IdChip id={entry.grant.revision} label={entry.grant.revision.slice(0, 12)} />}
                    {entry.grant?.pendingRevision && (
                      <>
                        <span className="text-content-secondary" aria-hidden="true">→</span>
                        <IdChip id={entry.grant.pendingRevision} label={entry.grant.pendingRevision.slice(0, 12)} />
                      </>
                    )}
                  </div>
                  {entry.removedUpstream && <Callout tone="warning"><span>{tr('上游已移除此技能')}</span></Callout>}
                  {pDiff && (
                    <div className="flex flex-wrap items-center gap-2 text-caption tabular">
                      {pDiff.added.length > 0 && <Lozenge tone="success">{`${tr('新增文件')} ${pDiff.added.length}`}</Lozenge>}
                      {pDiff.modified.length > 0 && <Lozenge tone="info">{`${tr('修改文件')} ${pDiff.modified.length}`}</Lozenge>}
                      {pDiff.removed.length > 0 && <Lozenge tone="danger">{`${tr('移除文件')} ${pDiff.removed.length}`}</Lozenge>}
                      <span className="text-content-secondary">
                        {tr('大小变化：{0} 字节', `${pDiff.bytesDelta > 0 ? '+' : ''}${fmtNum.format(pDiff.bytesDelta)}`)}
                      </span>
                    </div>
                  )}
                  {diffQ.isLoading ? (
                    <LoadingState />
                  ) : diffQ.error ? (
                    <ErrorState message={(diffQ.error as Error).message} onRetry={() => void diffQ.refetch()} />
                  ) : diffFiles.length > 0 ? (
                    <Suspense fallback={<LoadingState />}>
                      <GitDiffViewer
                        files={diffFiles} maxHeight="52dvh"
                        originalLabel={diffQ.data?.baseCommit.slice(0, 9)} modifiedLabel={diffQ.data?.headCommit.slice(0, 9)}
                      />
                    </Suspense>
                  ) : (
                    <p className="m-0 text-caption text-content-secondary">{tr('无详细文件差异记录。')}</p>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3">
                    {entry.grant?.previousRevision && (
                      <Button size="sm" onClick={() => props.onRollbackGrant(entry)}>
                        <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚主机授权版本')}
                      </Button>
                    )}
                    {entry.grant?.pendingRevision && (
                      <>
                        <Button size="sm" disabled={busyKey !== null} onClick={() => props.onAdopt(entry, false)}>{tr('仅采纳授权')}</Button>
                        <Button size="sm" variant="primary" disabled={busyKey !== null} onClick={() => props.onAdopt(entry, true)}>
                          <UploadCloud className={ICO} aria-hidden="true" />{tr('采纳并同步在线机器')}
                        </Button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </Sheet>
  )
}

export function SkillsPage() {
  const { tr, fmtDate, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const regFormCtrl = useAsyncForm()
  const fmtNum = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const q = useQuery({ queryKey: ['skills'], queryFn: () => api<Registry>('/api/skill-sources') })

  const [tab, setTab] = useState<PageTab>('catalog')
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [sourceFilter, setSourceFilter] = useState('')
  const [machineFilter, setMachineFilter] = useState('')
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [inspectedKey, setInspectedKey] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('overview')
  const [regOpen, setRegOpen] = useState(false)
  const [regForm, setRegForm] = useState<RegForm>({ name: '', remote: '', branch: 'main', subpath: '' })
  const [managedSourceId, setManagedSourceId] = useState<string | null>(null)
  const [sourceSheetFilter, setSourceSheetFilter] = useState('')

  const sources = q.data?.sources ?? []
  const grants = q.data?.grants ?? []
  const refresh = () => qc.invalidateQueries({ queryKey: ['skills'] })
  const nodeById = useMemo(() => new Map(state.nodes.map((n) => [n.id, n])), [state.nodes])

  const openReg = () => {
    regFormCtrl.reset()
    setRegForm({ name: '', remote: '', branch: 'main', subpath: '' })
    setRegOpen(true)
  }

  const catalog = useMemo<CatalogEntry[]>(() => {
    const out: CatalogEntry[] = []
    for (const source of sources) {
      for (const skill of source.skills) {
        const grant = grants.find((g) => g.source === source.id && g.slug === skill.slug)
        const pending = Boolean(grant && (grant.pendingRevision || grant.removedUpstream || (grant.revision && grant.revision !== skill.revision)))
        const grantedMachines = grant?.machines ?? []
        out.push({
          key: `${source.id}:${skill.slug}`, source, skill, grant, pending,
          removedUpstream: Boolean(grant?.removedUpstream), unfetched: skill.files === 0 && skill.bytes === 0,
          grantedMachines, onlineGranted: grantedMachines.filter((id) => nodeById.get(id)?.online),
        })
      }
    }
    return out.sort((a, b) => {
      if (a.pending !== b.pending) return a.pending ? -1 : 1
      if (a.removedUpstream !== b.removedUpstream) return a.removedUpstream ? -1 : 1
      if ((a.grantedMachines.length > 0) !== (b.grantedMachines.length > 0)) {
        return a.grantedMachines.length > 0 ? -1 : 1
      }
      return a.skill.name.localeCompare(b.skill.name)
    })
  }, [sources, grants, nodeById])

  const legacy = useMemo<LegacySkill[]>(() => {
    const sourceIds = new Set(sources.map((s) => s.id))
    const list: LegacySkill[] = [...(q.data?.legacySkills ?? [])]
    const seen = new Set(list.map((x) => `${x.source}:${x.slug}`))
    for (const g of grants) {
      if (!sourceIds.has(g.source) && !seen.has(`${g.source}:${g.slug}`)) {
        seen.add(`${g.source}:${g.slug}`)
        list.push({ slug: g.slug, source: g.source, machines: g.machines, enabled: true })
      }
    }
    return list
  }, [sources, grants, q.data?.legacySkills])

  const unfetchedSources = useMemo(() => sources.filter((src) => src.skills.some((sk) => sk.files === 0 && sk.bytes === 0)), [sources])
  const enabledCount = useMemo(() => catalog.filter((c) => c.grantedMachines.length > 0).length, [catalog])
  const pendingCount = useMemo(() => catalog.filter((c) => c.pending).length, [catalog])
  const onlineNodeCount = useMemo(() => state.nodes.filter((n) => n.online).length, [state.nodes])

  const filteredCatalog = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return catalog.filter((entry) => {
      if (sourceFilter && entry.source.id !== sourceFilter) return false
      if (machineFilter && !entry.grantedMachines.includes(machineFilter)) return false
      if (statusFilter === 'enabled' && entry.grantedMachines.length === 0) return false
      if (statusFilter === 'pending' && !entry.pending) return false
      if (statusFilter === 'ungranted' && entry.grantedMachines.length > 0) return false
      if (needle && !`${entry.skill.name} ${entry.skill.slug} ${entry.skill.description} ${entry.source.name}`.toLowerCase().includes(needle)) return false
      return true
    })
  }, [catalog, search, sourceFilter, machineFilter, statusFilter])

  const inspected = useMemo(() => (inspectedKey ? catalog.find((c) => c.key === inspectedKey) ?? null : null), [catalog, inspectedKey])
  const managedSource = useMemo(() => (managedSourceId ? sources.find((s) => s.id === managedSourceId) ?? null : null), [sources, managedSourceId])
  const openInspector = (entry: CatalogEntry, initialTab: InspectorTab) => { setInspectedKey(entry.key); setInspectorTab(initialTab) }

  const syncMachines = async (ids: string[]) => {
    const online = ids.filter((id) => nodeById.get(id)?.online)
    if (!online.length) { toast(tr('在线机器为空，无法执行此操作。')); return }
    setBusyKey(`sync:${online.join(',')}`)
    try {
      let inst = 0; let upd = 0; let pres = 0
      for (const node of online) {
        const r = await api<{ installed?: string[]; updated?: string[]; preservedPersonal?: string[] }>('/api/skills/sync', { node })
        inst += r?.installed?.length ?? 0; upd += r?.updated?.length ?? 0; pres += r?.preservedPersonal?.length ?? 0
      }
      toast({ title: tr('已同步技能（安装 {0} · 更新 {1} · 保留个人 {2}）', inst, upd, pres), tone: 'success' })
    } catch (e) { toast(e as Error) } finally { setBusyKey(null) }
  }

  const toggleMachineGrant = async (entry: CatalogEntry, nodeId: string, enable: boolean) => {
    const nextMachines = enable ? [...new Set([...entry.grantedMachines, nodeId])] : entry.grantedMachines.filter((id) => id !== nodeId)
    setBusyKey(`grant:${entry.key}:${nodeId}`)
    try {
      await api('/api/skills', { source: entry.source.id, slug: entry.skill.slug, revision: entry.skill.revision, machines: nextMachines })
      await refresh()
    } catch (e) { toast(e as Error) } finally { setBusyKey(null) }
  }

  const adoptSkill = async (entry: CatalogEntry, alsoSync: boolean) => {
    setBusyKey(`adopt:${entry.key}`)
    try {
      await api('/api/skills/adopt', { source: entry.source.id, slug: entry.skill.slug })
      await refresh()
      if (alsoSync && entry.onlineGranted.length > 0) await syncMachines(entry.onlineGranted)
      else toast({ title: tr('已采纳新版本，可立即同步到机器'), tone: 'success' })
    } catch (e) { toast(e as Error) } finally { setBusyKey(null) }
  }

  const confirmRollbackHostGrant = (entry: CatalogEntry) =>
    ask({
      title: tr('回滚授权版本'), desc: tr('将主机授权「{0}」回滚到上一已采纳版本？', entry.skill.name), label: tr('回滚主机授权版本'),
      run: async () => {
        await api('/api/skills/rollback', { source: entry.source.id, slug: entry.skill.slug })
        toast({ title: tr('已回滚主机授权版本'), tone: 'success' }); await refresh()
      },
    })

  const refreshOneSource = async (src: Source) => {
    setBusyKey(`refresh:${src.id}`)
    try {
      await api('/api/skill-sources', { action: 'refresh', id: src.id, commit: src.commit })
      toast({ title: tr('已更新技能源'), tone: 'success' }); await refresh()
    } catch (e) { toast(e as Error) } finally { setBusyKey(null) }
  }

  const refreshAllSources = async () => {
    if (!sources.length || refreshingAll) return
    setRefreshingAll(true)
    try {
      for (const src of sources) await api('/api/skill-sources', { action: 'refresh', id: src.id, commit: src.commit })
      toast({ title: tr('已更新技能源'), tone: 'success' }); await refresh()
    } catch (e) { toast(e as Error) } finally { setRefreshingAll(false) }
  }

  const submitRegister = async () => {
    const res = await regFormCtrl.run(() =>
      api('/api/skill-sources', { action: 'register', name: regForm.name, remote: regForm.remote, branch: regForm.branch, subpath: regForm.subpath }),
    )
    if (res !== undefined) { setRegOpen(false); setRegForm({ name: '', remote: '', branch: 'main', subpath: '' }); await refresh() }
  }

  const sourceOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: tr('全部来源') },
      ...sources.map((s) => ({ value: s.id, label: s.name, description: s.branch, badge: <Lozenge tone="neutral">{tr('{0} 项', s.skills.length)}</Lozenge> })),
    ],
    [sources, tr],
  )
  const machineOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: tr('全部机器') },
      ...state.nodes.map((n) => ({ value: n.id, label: n.name, statusDot: n.online ? ('online' as const) : ('offline' as const) })),
    ],
    [state.nodes, tr],
  )
  const statusOptions = [
    { value: 'all' as const, label: tr('全部') },
    { value: 'enabled' as const, label: tr('已启用') },
    { value: 'pending' as const, label: tr('待更新') },
    { value: 'ungranted' as const, label: tr('未授权') },
  ]
  const hasActiveFilters = Boolean(search.trim() || sourceFilter || machineFilter || statusFilter !== 'all')
  const filteredManagedSkills = useMemo(() => {
    if (!managedSource) return []
    const needle = sourceSheetFilter.trim().toLowerCase()
    return managedSource.skills.filter((sk) => !needle || `${sk.name} ${sk.slug} ${sk.description}`.toLowerCase().includes(needle))
  }, [managedSource, sourceSheetFilter])

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('个人技能')}
        subtitle={tr('仅在登记和手动更新时从 Git 读取。内容有变化时，请重新选择可用机器。')}
        actions={
          <>
            {sources.length > 0 && (
              <Button size="sm" disabled={refreshingAll} onClick={() => void refreshAllSources()}>
                <RefreshCw className={cn(ICO, refreshingAll && SPIN_CLS)} aria-hidden="true" />{tr('刷新全部源')}
              </Button>
            )}
            <Button size="sm" variant="primary" onClick={openReg}>
              <Plus className={ICO} aria-hidden="true" />{tr('登记技能源')}
            </Button>
          </>
        }
      />

      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next as PageTab)}
        items={[
          { value: 'catalog', label: tr('技能目录'), badge: <Lozenge tone="neutral" className="tabular">{catalog.length}</Lozenge> },
          {
            value: 'sources', label: tr('仓库源'),
            badge: <Lozenge tone={unfetchedSources.length > 0 ? 'warning' : 'neutral'} className="tabular">{sources.length}</Lozenge>,
          },
        ]}
      />

      {unfetchedSources.length > 0 && (
        <Callout tone="warning">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="font-medium">{tr('尚未拉取远端，点击刷新同步')}</span>
            <span className="truncate text-caption">{`(${unfetchedSources.map((s) => s.name).join(', ')})`}</span>
          </div>
          <Button size="sm" disabled={refreshingAll} onClick={() => void refreshAllSources()}>
            <RefreshCw className={ICO} aria-hidden="true" />{tr('手动更新')}
          </Button>
        </Callout>
      )}

      {q.isLoading ? (
        <SkeletonCard rows={4} />
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : !sources.length && !legacy.length ? (
        <EmptyState
          icon={<Sparkles className="h-5 w-5" aria-hidden="true" />} title={tr('还没有登记个人技能源。')}
          description={tr('仅在登记和手动更新时从 Git 读取。内容有变化时，请重新选择可用机器。')}
          action={<Button size="sm" variant="primary" onClick={openReg}><Plus className={ICO} aria-hidden="true" />{tr('登记技能源')}</Button>}
        />
      ) : tab === 'catalog' ? (
        <div className="flex flex-col gap-4">
          <KpiStrip
            items={[
              {
                label: tr('总技能'), value: catalog.length, icon: <Sparkles className="h-4 w-4" />,
                active: statusFilter === 'all', onClick: () => setStatusFilter('all'),
              },
              {
                label: tr('已授权启用'), value: enabledCount, icon: <CheckCircle2 className="h-4 w-4" />,
                tone: enabledCount > 0 ? 'success' : 'neutral', active: statusFilter === 'enabled',
                onClick: () => setStatusFilter((s) => (s === 'enabled' ? 'all' : 'enabled')),
              },
              {
                label: tr('待审核更新'), value: pendingCount, icon: <Diff className="h-4 w-4" />,
                tone: pendingCount > 0 ? 'warning' : 'neutral', active: statusFilter === 'pending',
                onClick: () => setStatusFilter((s) => (s === 'pending' ? 'all' : 'pending')),
              },
              {
                label: tr('在线机器'), value: `${onlineNodeCount} / ${state.nodes.length}`,
                icon: <Server className="h-4 w-4" />, tone: onlineNodeCount > 0 ? 'info' : 'neutral',
              },
            ]}
          />

          <FilterBar
            search={search} onSearchChange={setSearch} searchPlaceholder={tr('按技能名筛选')} hasActiveFilters={hasActiveFilters}
            onReset={() => { setSearch(''); setStatusFilter('all'); setSourceFilter(''); setMachineFilter('') }}
            end={
              sources.length > 0 ? (
                <Button size="sm" onClick={() => { setSourceSheetFilter(''); setManagedSourceId(sourceFilter || sources[0]!.id) }}>
                  <Settings2 className={ICO} aria-hidden="true" />{tr('管理技能')}
                </Button>
              ) : undefined
            }
          >
            <SegmentedControl<StatusFilter> size="sm" ariaLabel={tr('状态')} value={statusFilter} onValueChange={setStatusFilter} options={statusOptions} />
            {sources.length > 0 && (
              <div className="w-[164px]">
                <Select size="sm" ariaLabel={tr('来源')} value={sourceFilter} options={sourceOptions} onValueChange={setSourceFilter} />
              </div>
            )}
            {state.nodes.length > 0 && (
              <div className="w-[164px]">
                <Select size="sm" ariaLabel={tr('机器')} value={machineFilter} options={machineOptions} onValueChange={setMachineFilter} />
              </div>
            )}
          </FilterBar>

          {filteredCatalog.length === 0 ? (
            <EmptyState icon={<Sparkles className="h-5 w-5" aria-hidden="true" />} title={catalog.length ? tr('无匹配技能。') : tr('没有找到 SKILL.md。请核对分支和技能目录。')} />
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {filteredCatalog.map((entry) => (
                <article key={entry.key} className={cn(CARD_CLS, entry.pending ? 'border-status-warning-stroke' : 'border-border')}>
                  <div className="flex flex-col gap-2">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button" className="min-w-0 flex-1 text-left [@media(pointer:coarse)]:min-h-[var(--control-touch)] cursor-pointer"
                        onClick={() => openInspector(entry, entry.pending ? 'diff' : 'overview')}
                      >
                        <div className="truncate text-subtitle font-semibold text-content hover:text-accent">{entry.skill.name}</div>
                        <code className="block truncate font-code text-micro text-content-tertiary">{entry.skill.slug}</code>
                      </button>
                      <SkillStatusLozenge entry={entry} />
                    </div>
                    <p className="m-0 line-clamp-2 min-h-[2.5em] text-caption text-content-secondary">{entry.skill.description || tr('暂无数据')}</p>
                    <div className="flex flex-wrap items-center gap-1.5 text-micro text-content-tertiary tabular">
                      <span className={SOURCE_PILL_CLS}>
                        <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span className="truncate max-w-[140px]">{entry.source.name}</span>
                      </span>
                      <span>{tr('{0} 个文件 · {1} 字节', entry.skill.files, fmtNum.format(entry.skill.bytes))}</span>
                    </div>
                    {entry.unfetched && <Lozenge tone="warning" className="self-start">{tr('尚未拉取远端，点击刷新同步')}</Lozenge>}
                  </div>

                  <div className="flex flex-col gap-2.5 border-t border-border-subtle pt-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {entry.grantedMachines.length === 0 ? (
                        <span className="text-caption text-content-tertiary">{tr('未授权机器')}</span>
                      ) : (
                        entry.grantedMachines.map((id) => {
                          const node = nodeById.get(id)
                          return (
                            <span key={id} className="inline-flex items-center rounded-lozenge border border-border-subtle bg-rail px-2 py-0.5">
                              <StatusDot tone={node?.online ? 'online' : 'offline'} label={node?.name || id} />
                            </span>
                          )
                        })
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      {entry.pending ? (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => openInspector(entry, 'overview')}>{tr('查看与配置')}</Button>
                          <Button size="sm" variant="primary" onClick={() => openInspector(entry, 'diff')}>
                            <Diff className={ICO} aria-hidden="true" />{tr('审查差异')}
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" onClick={() => openInspector(entry, 'overview')}>
                          <Settings2 className={ICO} aria-hidden="true" />{tr('查看与配置')}
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}

          {legacy.length > 0 && (
            <Collapsible
              defaultOpen variant="card" title={tr('已迁移的本地技能')}
              description={tr('来自旧版迁移的本地或非 Git 技能授权记录。')}
              badge={<Lozenge tone="neutral">{tr('{0} 项', legacy.length)}</Lozenge>}
            >
              <SimpleTable
                flush label={tr('已迁移的本地技能')}
                headers={[{ label: tr('技能') }, { label: tr('状态') }, { label: tr('来源') }, { label: tr('授权机器') }]}
                rows={legacy.map((it) => ({
                  key: `${it.source}:${it.slug}`,
                  cells: [
                    <span className="font-medium text-content">{it.slug}</span>,
                    <Lozenge tone={it.quarantined ? 'warning' : it.enabled === false ? 'neutral' : 'success'}>
                      {it.quarantined ? tr('已隔离') : it.enabled === false ? tr('已停用') : tr('已启用')}
                    </Lozenge>,
                    <span className="text-content-secondary">{[it.source, it.loading].filter(Boolean).join(' · ') || '—'}</span>,
                    <div className="flex flex-wrap items-center gap-1.5">
                      {it.machines.length === 0 ? (
                        <span className="text-content-secondary">{tr('未授权机器')}</span>
                      ) : (
                        it.machines.map((id) => {
                          const node = nodeById.get(id)
                          return <StatusDot key={id} tone={node?.online ? 'online' : 'offline'} label={node?.name || id} />
                        })
                      )}
                    </div>,
                  ],
                }))}
              />
            </Collapsible>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {sources.length === 0 ? (
            <EmptyState title={tr('还没有登记个人技能源。')} />
          ) : (
            sources.map((src) => {
              const srcPending = src.skills.filter((sk) => {
                const g = grants.find((x) => x.source === src.id && x.slug === sk.slug)
                return Boolean(g && (g.pendingRevision || g.removedUpstream || (g.revision && g.revision !== sk.revision)))
              }).length
              const isUnfetched = src.skills.some((sk) => sk.files === 0 && sk.bytes === 0)
              return (
                <SettingsGroup
                  key={src.id} icon={<GitBranch className="h-4 w-4" />} title={src.name}
                  description={`${src.remote} · ${src.branch} · ${src.subpath || tr('根目录')}`}
                  badge={
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Lozenge tone="neutral">{tr('{0} 项', src.skills.length)}</Lozenge>
                      {isUnfetched && <Lozenge tone="warning">{tr('尚未拉取远端，点击刷新同步')}</Lozenge>}
                      {srcPending > 0 && <Lozenge tone="warning">{`${tr('有新版本待确认')} (${srcPending})`}</Lozenge>}
                    </div>
                  }
                  actions={
                    <>
                      <Button size="sm" variant="primary" onClick={() => { setSourceSheetFilter(''); setManagedSourceId(src.id) }}>
                        <Settings2 className={ICO} aria-hidden="true" />{tr('管理技能')}
                      </Button>
                      <Button size="sm" disabled={busyKey === `refresh:${src.id}`} onClick={() => void refreshOneSource(src)}>
                        <RefreshCw className={cn(ICO, busyKey === `refresh:${src.id}` && SPIN_CLS)} aria-hidden="true" />{tr('手动更新')}
                      </Button>
                      <Button
                        size="sm" variant="danger" aria-label={tr('移除 ') + src.name}
                        onClick={() =>
                          ask({
                            title: tr('移除技能源'), desc: tr('将移除「{0}」的索引并撤销全部授权。原始 Git 仓库不变。', src.name),
                            label: tr('确认移除'), danger: true,
                            run: async () => {
                              await api('/api/skill-sources', { action: 'remove', id: src.id, commit: src.commit })
                              if (managedSourceId === src.id) setManagedSourceId(null)
                              if (inspected?.source.id === src.id) setInspectedKey(null)
                              await refresh()
                            },
                          })
                        }
                      >
                        <Trash2 className={ICO} aria-hidden="true" />
                      </Button>
                    </>
                  }
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-caption text-content-secondary tabular">
                    <div className="flex flex-wrap items-center gap-2">
                      <IdChip id={src.commit} label={src.commit.slice(0, 12)} />
                      <span>{fmtDate(src.updated)}</span>
                    </div>
                    <span>{tr('{0} 项', src.skills.length)}</span>
                  </div>
                </SettingsGroup>
              )
            })
          )}
        </div>
      )}

      <SkillInspectorSheet
        entry={inspected} tab={inspectorTab} onTabChange={setInspectorTab} onClose={() => setInspectedKey(null)}
        nodes={state.nodes} busyKey={busyKey} fmtNum={fmtNum}
        onToggleGrant={(e, nodeId, enable) => void toggleMachineGrant(e, nodeId, enable)}
        onSyncMachines={(ids) => void syncMachines(ids)} onAdopt={(e, sync) => void adoptSkill(e, sync)}
        onRollbackGrant={confirmRollbackHostGrant} onRefresh={refresh} ask={ask}
      />

      <Sheet
        open={Boolean(managedSource)} onOpenChange={(open) => { if (!open) setManagedSourceId(null) }}
        title={managedSource?.name ?? ''} description={managedSource ? `${managedSource.remote} · ${managedSource.branch}` : undefined}
        widthClass="sm:w-[min(760px,95vw)]"
      >
        {managedSource && (
          <div className="flex flex-col gap-3">
            {managedSource.skills.length > 3 && (
              <input
                value={sourceSheetFilter} aria-label={tr('按技能名筛选')} placeholder={tr('按技能名筛选')}
                onChange={(e) => setSourceSheetFilter(e.target.value)} className={INPUT_CLS}
              />
            )}
            <SimpleTable
              label={managedSource.name}
              empty={managedSource.skills.length ? tr('无匹配技能。') : tr('没有找到 SKILL.md。请核对分支和技能目录。')}
              headers={[{ label: tr('技能') }, { label: tr('状态') }, { label: tr('授权机器') }, { label: tr('操作'), align: 'right' }]}
              rows={filteredManagedSkills.map((sk) => {
                const entry = catalog.find((c) => c.source.id === managedSource.id && c.skill.slug === sk.slug)!
                return {
                  key: sk.slug,
                  cells: [
                    <div>
                      <div className="font-medium text-content">{sk.name}</div>
                      {sk.description && <div className="line-clamp-2 text-caption text-content-secondary">{sk.description}</div>}
                      <div className="text-caption text-content-tertiary tabular">{tr('{0} 个文件 · {1} 字节', sk.files, fmtNum.format(sk.bytes))}</div>
                    </div>,
                    <SkillStatusLozenge entry={entry} />,
                    <span className="text-caption text-content-secondary tabular">
                      {entry.grantedMachines.length ? tr('{0} 台机器', entry.grantedMachines.length) : tr('未授权机器')}
                    </span>,
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      {entry.pending && (
                        <Button size="sm" variant="primary" onClick={() => { setManagedSourceId(null); openInspector(entry, 'diff') }}>
                          <Diff className={ICO} aria-hidden="true" />{tr('审查差异')}
                        </Button>
                      )}
                      <Button size="sm" onClick={() => { setManagedSourceId(null); openInspector(entry, 'overview') }}>{tr('查看与配置')}</Button>
                    </div>,
                  ],
                }
              })}
            />
          </div>
        )}
      </Sheet>

      <Sheet
        open={regOpen} onOpenChange={(open) => { if (!open) setRegOpen(false) }}
        title={tr('登记个人技能源')} description={tr('请使用主机已有的 Git 登录。只读取已提交的文件。')} error={regFormCtrl.error}
        footer={
          <>
            <Button disabled={regFormCtrl.busy} onClick={() => setRegOpen(false)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={regFormCtrl.busy || !regForm.name.trim() || !regForm.remote.trim()} onClick={() => void submitRegister()}>
              {tr('登记并读取')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <Field label={tr('名称')}>
            <input value={regForm.name} placeholder={tr('个人技能库')} className={INPUT_CLS} onChange={(e) => setRegForm((p) => ({ ...p, name: e.target.value }))} />
          </Field>
          <Field label={tr('Git 仓库')}>
            <input
              value={regForm.remote} placeholder={tr('HTTPS、SSH 或主机上的绝对路径')} className={INPUT_CLS}
              onChange={(e) => setRegForm((p) => ({ ...p, remote: e.target.value }))}
            />
          </Field>
          <Field label={tr('分支')}>
            <input value={regForm.branch} className={INPUT_CLS} onChange={(e) => setRegForm((p) => ({ ...p, branch: e.target.value }))} />
          </Field>
          <Field label={tr('技能子目录')} hint={tr('请使用主机已有的 Git 登录。只读取已提交的文件。')}>
            <input
              value={regForm.subpath} placeholder={tr('留空使用仓库根目录')} className={INPUT_CLS}
              onChange={(e) => setRegForm((p) => ({ ...p, subpath: e.target.value }))}
            />
          </Field>
        </div>
      </Sheet>

      {confirmDialog}
    </div>
  )
}
