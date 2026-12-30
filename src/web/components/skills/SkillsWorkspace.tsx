import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle, CheckCircle2, Diff, FolderGit2, Layers, Plus, RefreshCw,
  Server, Settings2, Sparkles, Store,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Machine } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Callout, SimpleTable, useConfirm } from '../settings/shared.tsx'
import {
  Button, Collapsible, EmptyState, ErrorState, FilterBar, KpiStrip,
  Lozenge, PageHeader, SegmentedControl, SkeletonCard, StatusDot, cn, toast,
} from '../ui/index.ts'
import { SkillDetailView, type SkillDetailTab } from './SkillDetailView.tsx'
import { DriftActionBar, QuickEnablePopover, SkillFleetMatrix } from './SkillFleetMatrix.tsx'
import { SkillSourcesSheet } from './SkillSourcesSheet.tsx'
import {
  ICO, SPIN_CLS, buildCatalog, buildLegacySkills, computeFleetDrift, fmtText,
  formatBytes, getSkillDriftSummary,
  type CatalogEntry, type LegacySkill, type MachineDrift, type Registry, type Source,
} from './skills-types.ts'

type WorkspaceView = 'enabled' | 'matrix' | 'marketplace'
type EnabledFilter = 'all' | 'drifted' | 'pending'
type MarketFilter = 'all' | 'ungranted' | 'enabled'

const CARD_CLS =
  'flex flex-col justify-between gap-3 rounded-card border bg-card p-4 ' +
  'transition-[border-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong'
const SRC_PILL_CLS =
  'inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-content-secondary'

function EnabledSkillsPanel({
  entries, legacy, nodes, nodeById, driftMap, sourceCount, totalCatalog,
  search, onSearchChange, filter, onFilterChange, onOpenSkill, onGoMarket,
}: {
  entries: ReadonlyArray<CatalogEntry>; legacy: ReadonlyArray<LegacySkill>; nodes: ReadonlyArray<Machine>
  nodeById: Map<string, Machine>; driftMap: Map<string, MachineDrift>; sourceCount: number; totalCatalog: number
  search: string; onSearchChange: (next: string) => void; filter: EnabledFilter; onFilterChange: (next: EnabledFilter) => void
  onOpenSkill: (entry: CatalogEntry, tab: SkillDetailTab) => void; onGoMarket: () => void
}) {
  const { tr, trLabel } = useLocale()
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return entries.filter((entry) => {
      if (filter === 'pending' && !entry.pending) return false
      if (filter === 'drifted' && getSkillDriftSummary(entry, nodes, driftMap).driftedNodes.length === 0) return false
      if (needle && !`${entry.skill.name} ${entry.skill.slug} ${entry.skill.description} ${entry.source.name}`.toLowerCase().includes(needle)) return false
      return true
    })
  }, [entries, search, filter, nodes, driftMap])

  return (
    <div className="flex flex-col gap-4">
      {entries.length > 0 && (
        <FilterBar
          search={search} onSearchChange={onSearchChange} searchPlaceholder={tr('按技能名筛选')}
          hasActiveFilters={Boolean(search.trim() || filter !== 'all')}
          onReset={() => { onSearchChange(''); onFilterChange('all') }}
        >
          <SegmentedControl<EnabledFilter>
            size="sm" ariaLabel={tr('状态')} value={filter} onValueChange={onFilterChange}
            options={[{ value: 'all', label: tr('全部') }, { value: 'drifted', label: trLabel(undefined, '待同步') }, { value: 'pending', label: tr('待更新') }]}
          />
        </FilterBar>
      )}
      {entries.length === 0 ? (
        <EmptyState
          icon={<Sparkles className="h-5 w-5" aria-hidden="true" />} title={trLabel(undefined, '尚未启用任何技能')}
          description={fmtText(trLabel(undefined, '已发现 {0} 个仓库共 {1} 项技能，前往仓库市场按需浏览并授权启用。'), sourceCount, totalCatalog)}
          action={<Button size="sm" variant="primary" onClick={onGoMarket}><Store className={ICO} aria-hidden="true" />{trLabel(undefined, '浏览仓库市场')}</Button>}
        />
      ) : filtered.length === 0 ? (
        <EmptyState icon={<Sparkles className="h-5 w-5" aria-hidden="true" />} title={tr('无匹配技能。')} />
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filtered.map((entry) => {
            const drift = getSkillDriftSummary(entry, nodes, driftMap)
            const syncBadge = entry.removedUpstream ? <Lozenge tone="danger">{tr('上游已移除此技能')}</Lozenge>
              : entry.pending ? <Lozenge tone="warning">{tr('待审核更新')}</Lozenge>
                : drift.driftedNodes.length > 0 ? (
                  <Lozenge tone="warning" className="tabular">{fmtText(trLabel(undefined, '{0} 台待同步'), drift.driftedNodes.length)}</Lozenge>
                ) : <Lozenge tone="success">{trLabel(undefined, '已同步')}</Lozenge>
            return (
              <article key={entry.key} className={cn(CARD_CLS, entry.pending || drift.driftedNodes.length > 0 ? 'border-status-warning-stroke' : 'border-border')}>
                <div className="flex flex-col gap-2">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button" onClick={() => onOpenSkill(entry, entry.pending ? 'diff' : 'files')}
                      className="min-w-0 flex-1 text-left cursor-pointer [@media(pointer:coarse)]:min-h-[var(--control-touch)]"
                    >
                      <div className="truncate text-subtitle font-semibold text-content hover:text-accent">{entry.skill.name}</div>
                      <code className="block truncate font-code text-micro text-content-tertiary">{entry.skill.slug}</code>
                    </button>
                    {syncBadge}
                  </div>
                  <p className="m-0 line-clamp-2 text-caption text-content-secondary">{entry.skill.description || tr('暂无数据')}</p>
                  <div className="flex flex-wrap items-center gap-2 text-micro text-content-tertiary tabular">
                    <span className={SRC_PILL_CLS}>
                      <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="max-w-[140px] truncate">{entry.source.name}</span>
                    </span>
                    <span>{fmtText(trLabel(undefined, '{0} 文件'), entry.skill.files)}</span>
                    <span>· {formatBytes(entry.skill.bytes)}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {entry.grantedMachines.map((id) => {
                      const node = nodeById.get(id)
                      return (
                        <span key={id} className="inline-flex items-center rounded-lozenge border border-border-subtle bg-rail px-2 py-0.5">
                          <StatusDot tone={node?.online ? 'online' : 'offline'} label={node?.name || id} />
                        </span>
                      )
                    })}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {entry.pending && (
                      <Button size="sm" variant="primary" onClick={() => onOpenSkill(entry, 'diff')}>
                        <Diff className={ICO} aria-hidden="true" />{tr('审查差异')}
                      </Button>
                    )}
                    <Button size="sm" onClick={() => onOpenSkill(entry, 'files')}>{trLabel(undefined, '查看包文件')}</Button>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}
      {legacy.length > 0 && (
        <Collapsible
          defaultOpen={entries.length === 0} variant="card" title={tr('已迁移的本地技能')}
          description={tr('来自旧版迁移的本地或非 Git 技能授权记录。')}
          badge={<Lozenge tone="neutral" className="tabular">{tr('{0} 项', legacy.length)}</Lozenge>}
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
                  {it.machines.length === 0 ? <span className="text-content-secondary">{tr('未授权机器')}</span> : it.machines.map((id) => {
                    const node = nodeById.get(id)
                    return <StatusDot key={id} tone={node?.online ? 'online' : 'offline'} label={node?.name || id} />
                  })}
                </div>,
              ],
            }))}
          />
        </Collapsible>
      )}
    </div>
  )
}

function MarketplacePanel({
  sources, catalog, nodes, busyKey, search, onSearchChange, filter, onFilterChange,
  expandedRepos, onToggleRepo, onOpenSkill, onGrantMachines,
}: {
  sources: ReadonlyArray<Source>; catalog: ReadonlyArray<CatalogEntry>; nodes: ReadonlyArray<Machine>; busyKey: string | null
  search: string; onSearchChange: (next: string) => void; filter: MarketFilter; onFilterChange: (next: MarketFilter) => void
  expandedRepos: Record<string, boolean>; onToggleRepo: (sourceId: string, open: boolean) => void
  onOpenSkill: (entry: CatalogEntry) => void; onGrantMachines: (entry: CatalogEntry, machines: string[]) => Promise<void>
}) {
  const { tr, trLabel } = useLocale()
  const groups = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return sources
      .map((source) => {
        const items = catalog.filter((entry) => {
          if (entry.source.id !== source.id) return false
          if (filter === 'enabled' && entry.grantedMachines.length === 0) return false
          if (filter === 'ungranted' && entry.grantedMachines.length > 0) return false
          if (needle && !`${entry.skill.name} ${entry.skill.slug} ${entry.skill.description} ${source.name}`.toLowerCase().includes(needle)) return false
          return true
        })
        const enabledTotal = catalog.filter((e) => e.source.id === source.id && e.grantedMachines.length > 0).length
        return { source, items, enabledTotal }
      })
      .filter((g) => (needle || filter !== 'all' ? g.items.length > 0 : true))
  }, [sources, catalog, search, filter])

  return (
    <div className="flex flex-col gap-4">
      <FilterBar
        search={search} onSearchChange={onSearchChange} searchPlaceholder={trLabel(undefined, '搜索全部仓库中的技能…')}
        hasActiveFilters={Boolean(search.trim() || filter !== 'all')}
        onReset={() => { onSearchChange(''); onFilterChange('all') }}
      >
        <SegmentedControl<MarketFilter>
          size="sm" ariaLabel={tr('状态')} value={filter} onValueChange={onFilterChange}
          options={[{ value: 'all', label: tr('全部') }, { value: 'ungranted', label: trLabel(undefined, '未启用') }, { value: 'enabled', label: tr('已启用') }]}
        />
      </FilterBar>
      {groups.length === 0 ? (
        <EmptyState icon={<Store className="h-5 w-5" aria-hidden="true" />} title={tr('无匹配技能。')} />
      ) : (
        <div className="flex flex-col gap-3">
          {groups.map(({ source, items, enabledTotal }) => {
            const isOpen = search.trim().length > 0 || (expandedRepos[source.id] ?? source.skills.length <= 10)
            return (
              <Collapsible
                key={source.id} variant="card" open={isOpen} onOpenChange={(next) => onToggleRepo(source.id, next)}
                title={`${source.name} (${source.skills.length})`}
                description={`${source.branch} · ${source.subpath || tr('根目录')}`}
                badge={
                  <div className="flex flex-wrap items-center gap-1.5">
                    {enabledTotal > 0 && <Lozenge tone="success" className="tabular">{`${tr('已启用')} ${enabledTotal}`}</Lozenge>}
                    <Lozenge tone="neutral" className="tabular">{tr('{0} 项', items.length)}</Lozenge>
                  </div>
                }
              >
                {items.length === 0 ? (
                  <p className="m-0 py-2 text-caption text-content-secondary">{tr('没有找到 SKILL.md。请核对分支和技能目录。')}</p>
                ) : (
                  <div className="-mx-4 -my-3.5 divide-y divide-border-subtle">
                    {items.map((entry) => {
                      const isEnabled = entry.grantedMachines.length > 0
                      return (
                        <div key={entry.key} className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                          <button
                            type="button" onClick={() => onOpenSkill(entry)}
                            className="min-w-0 flex-1 text-left cursor-pointer [@media(pointer:coarse)]:min-h-[var(--control-touch)]"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-content hover:text-accent">{entry.skill.name}</span>
                              <code className="font-code text-micro text-content-tertiary">{entry.skill.slug}</code>
                              <span className="text-micro text-content-tertiary tabular">
                                {`${fmtText(trLabel(undefined, '{0} 文件'), entry.skill.files)} · ${formatBytes(entry.skill.bytes)}`}
                              </span>
                            </div>
                            {entry.skill.description && <p className="mt-0.5 mb-0 line-clamp-2 text-caption text-content-secondary">{entry.skill.description}</p>}
                          </button>
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            {isEnabled ? (
                              <>
                                <Lozenge tone="success" className="tabular">{tr('{0} 台机器', entry.grantedMachines.length)}</Lozenge>
                                <Button size="sm" onClick={() => onOpenSkill(entry)}>{trLabel(undefined, '查看详情')}</Button>
                              </>
                            ) : (
                              <>
                                <Button size="sm" variant="ghost" onClick={() => onOpenSkill(entry)}>{trLabel(undefined, '预览包')}</Button>
                                <QuickEnablePopover entry={entry} nodes={nodes} disabled={busyKey !== null} onConfirm={onGrantMachines} />
                              </>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </Collapsible>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function SkillsWorkspace({ embedded = false }: { embedded?: boolean }) {
  const { tr, trLabel } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const q = useQuery({ queryKey: ['skills'], queryFn: () => api<Registry>('/api/skill-sources') })

  const [view, setView] = useState<WorkspaceView>('enabled')
  const [activeSkillKey, setActiveSkillKey] = useState<string | null>(null)
  const [detailInitialTab, setDetailInitialTab] = useState<SkillDetailTab>('files')
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [enabledSearch, setEnabledSearch] = useState('')
  const [enabledFilter, setEnabledFilter] = useState<EnabledFilter>('all')
  const [marketSearch, setMarketSearch] = useState('')
  const [marketFilter, setMarketFilter] = useState<MarketFilter>('all')
  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({})

  const sources = q.data?.sources ?? []
  const grants = q.data?.grants ?? []
  const refresh = () => qc.invalidateQueries({ queryKey: ['skills'] })
  const nodeById = useMemo(() => new Map(state.nodes.map((n) => [n.id, n])), [state.nodes])
  const catalog = useMemo(() => buildCatalog(q.data, state.nodes), [q.data, state.nodes])
  const legacy = useMemo(() => buildLegacySkills(q.data), [q.data])
  const driftMap = useMemo(() => computeFleetDrift(q.data, state.nodes), [q.data, state.nodes])
  const driftedMachines = useMemo(() => [...driftMap.values()].filter((d) => d.hasDrift), [driftMap])
  const unfetchedSources = useMemo(() => sources.filter((src) => src.skills.some((sk) => sk.files === 0 && sk.bytes === 0)), [sources])
  const enabledEntries = useMemo(() => catalog.filter((c) => c.grantedMachines.length > 0 || c.removedUpstream), [catalog])
  const pendingCount = useMemo(() => catalog.filter((c) => c.pending).length, [catalog])
  const activeEntry = useMemo(() => (activeSkillKey ? catalog.find((c) => c.key === activeSkillKey) ?? null : null), [catalog, activeSkillKey])

  const openSkill = (entry: CatalogEntry, initialTab: SkillDetailTab = 'files') => {
    setDetailInitialTab(initialTab); setActiveSkillKey(entry.key)
  }

  const syncMachines = async (ids: string[]) => {
    const online = [...new Set(ids)].filter((id) => nodeById.get(id)?.online)
    if (!online.length) { toast(tr('在线机器为空，无法执行此操作。')); return }
    setBusyKey(`sync:${online.join(',')}`)
    try {
      let inst = 0, upd = 0, pres = 0
      for (const node of online) {
        const r = await api<{ installed?: string[]; updated?: string[]; preservedPersonal?: string[] }>('/api/skills/sync', { node })
        inst += r?.installed?.length ?? 0; upd += r?.updated?.length ?? 0; pres += r?.preservedPersonal?.length ?? 0
      }
      await refresh()
      toast({ title: tr('已同步技能（安装 {0} · 更新 {1} · 保留个人 {2}）', inst, upd, pres), tone: 'success' })
    } catch (e) { toast(e as Error) } finally { setBusyKey(null) }
  }

  const setSkillMachines = async (entry: CatalogEntry, machines: string[], nodeHint?: string) => {
    setBusyKey(`grant:${entry.key}:${nodeHint ?? 'batch'}`)
    try {
      await api('/api/skills', { source: entry.source.id, slug: entry.skill.slug, revision: entry.skill.revision, machines })
      await refresh()
    } catch (e) { toast(e as Error) } finally { setBusyKey(null) }
  }

  const toggleMachineGrant = async (entry: CatalogEntry, nodeId: string, enable: boolean) => {
    const next = enable ? [...new Set([...entry.grantedMachines, nodeId])] : entry.grantedMachines.filter((id) => id !== nodeId)
    await setSkillMachines(entry, next, nodeId)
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

  const confirmRollbackHostGrant = (entry: CatalogEntry) => ask({
    title: tr('回滚授权版本'), desc: tr('将主机授权「{0}」回滚到上一已采纳版本？', entry.skill.name), label: tr('回滚主机授权版本'),
    run: async () => {
      await api('/api/skills/rollback', { source: entry.source.id, slug: entry.skill.slug })
      toast({ title: tr('已回滚主机授权版本'), tone: 'success' }); await refresh()
    },
  })

  const confirmRollbackNodeMirror = (entry: CatalogEntry, node: Machine) => ask({
    title: tr('确认回滚技能'), desc: tr('在已授权在线机器上将「{0}」回滚到上一镜像版本？', entry.skill.name), label: tr('回滚镜像'),
    run: async () => {
      await api('/api/skills/rollback', { node: node.id, slug: entry.skill.slug })
      toast({ title: tr('已回滚技能版本'), tone: 'success' }); await refresh()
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

  const confirmRemoveSource = (src: Source) => ask({
    title: tr('移除技能源'), desc: tr('将移除「{0}」的索引并撤销全部授权。原始 Git 仓库不变。', src.name),
    label: tr('确认移除'), danger: true,
    run: async () => {
      await api('/api/skill-sources', { action: 'remove', id: src.id, commit: src.commit })
      if (activeEntry?.source.id === src.id) setActiveSkillKey(null)
      await refresh()
    },
  })

  const containerCls = embedded ? 'flex w-full flex-col gap-5' : 'mx-auto flex w-full max-w-[1280px] flex-col gap-5 px-4 py-6 sm:px-6'

  return (
    <div className={containerCls}>
      {activeEntry ? (
        <>
          <DriftActionBar drifted={driftedMachines} busyKey={busyKey} onSyncMachines={syncMachines} />
          <SkillDetailView
            entry={activeEntry} initialTab={detailInitialTab} nodes={state.nodes} driftMap={driftMap} busyKey={busyKey}
            onBack={() => setActiveSkillKey(null)} onToggleGrant={toggleMachineGrant} onSyncMachines={syncMachines}
            onAdopt={adoptSkill} onRollbackGrant={confirmRollbackHostGrant} onRollbackNodeMirror={confirmRollbackNodeMirror}
          />
        </>
      ) : (
        <>
          <PageHeader
            title={trLabel(undefined, '技能中心')}
            subtitle={trLabel(
              'Fetched from Git on registration and manual refresh; when upstream updates, preview the diff and adopt & sync to authorized machines in one click',
              '仅在登记和手动更新时从 Git 读取。上游有更新时，可预览差异后一键采纳并同步到已授权机器。',
            )}
            actions={
              <>
                <Button size="sm" onClick={() => setSourcesOpen(true)}>
                  <Settings2 className={ICO} aria-hidden="true" />{trLabel(undefined, '管理仓库源')}
                  <Lozenge tone={unfetchedSources.length > 0 ? 'warning' : 'neutral'} className="tabular">{sources.length}</Lozenge>
                </Button>
                {sources.length > 0 && (
                  <Button size="sm" variant="primary" disabled={refreshingAll || busyKey !== null} onClick={() => void refreshAllSources()}>
                    <RefreshCw className={cn(ICO, refreshingAll && SPIN_CLS)} aria-hidden="true" />{tr('刷新全部源')}
                  </Button>
                )}
              </>
            }
          />
          <DriftActionBar drifted={driftedMachines} busyKey={busyKey} onSyncMachines={syncMachines} />
          {unfetchedSources.length > 0 && (
            <Callout tone="warning">
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="font-medium">{tr('尚未拉取远端，点击刷新同步')}</span>
                <span className="truncate text-caption">({unfetchedSources.map((s) => s.name).join(', ')})</span>
              </div>
              <Button size="sm" disabled={refreshingAll || busyKey !== null} onClick={() => void refreshAllSources()}>
                <RefreshCw className={ICO} aria-hidden="true" />{tr('手动更新')}
              </Button>
            </Callout>
          )}
          {q.isLoading ? <SkeletonCard rows={4} /> : q.error ? (
            <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
          ) : !sources.length && !legacy.length ? (
            <EmptyState
              icon={<Sparkles className="h-5 w-5" aria-hidden="true" />} title={tr('还没有登记个人技能源。')}
              description={trLabel(
                'Fetched from Git on registration and manual refresh; when upstream updates, preview the diff and adopt & sync to authorized machines in one click',
                '仅在登记和手动更新时从 Git 读取。上游有更新时，可预览差异后一键采纳并同步到已授权机器。',
              )}
              action={<Button size="sm" variant="primary" onClick={() => setSourcesOpen(true)}><Plus className={ICO} aria-hidden="true" />{tr('登记技能源')}</Button>}
            />
          ) : (
            <>
              <KpiStrip
                items={[
                  {
                    label: tr('已授权启用'), value: enabledEntries.length, icon: <CheckCircle2 className="h-4 w-4" />,
                    tone: enabledEntries.length > 0 ? 'success' : 'neutral', active: view === 'enabled', onClick: () => setView('enabled'),
                  },
                  {
                    label: trLabel(undefined, '待同步机器'), value: driftedMachines.length, icon: <Server className="h-4 w-4" />,
                    tone: driftedMachines.length > 0 ? 'warning' : 'success', active: view === 'matrix', onClick: () => setView('matrix'),
                  },
                  {
                    label: tr('待审核更新'), value: pendingCount, icon: <Diff className="h-4 w-4" />,
                    tone: pendingCount > 0 ? 'warning' : 'neutral',
                    onClick: () => { setView('enabled'); setEnabledFilter(pendingCount > 0 ? 'pending' : 'all') },
                  },
                  {
                    label: trLabel(undefined, '仓库市场'),
                    value: fmtText(trLabel(undefined, '{0} 源 / {1} 项'), sources.length, catalog.length),
                    icon: <Store className="h-4 w-4" />, tone: 'info', active: view === 'marketplace', onClick: () => setView('marketplace'),
                  },
                ]}
              />
              <SegmentedControl<WorkspaceView>
                ariaLabel={trLabel(undefined, '技能视图切换')} value={view} onValueChange={setView}
                options={[
                  { value: 'enabled', icon: <Sparkles className={ICO} />, label: `${tr('已启用')} (${enabledEntries.length})` },
                  {
                    value: 'matrix', icon: <Layers className={ICO} />, label: trLabel(undefined, '机器分发矩阵'),
                    badge: driftedMachines.length > 0 ? <Lozenge tone="warning" className="tabular">{driftedMachines.length}</Lozenge> : undefined,
                  },
                  {
                    value: 'marketplace', icon: <Store className={ICO} />,
                    label: `${trLabel(undefined, '仓库市场')} (${fmtText(trLabel(undefined, '{0} 源 / {1} 项'), sources.length, catalog.length)})`,
                  },
                ]}
              />
              {view === 'enabled' && (
                <EnabledSkillsPanel
                  entries={enabledEntries} legacy={legacy} nodes={state.nodes} nodeById={nodeById} driftMap={driftMap}
                  sourceCount={sources.length} totalCatalog={catalog.length}
                  search={enabledSearch} onSearchChange={setEnabledSearch} filter={enabledFilter} onFilterChange={setEnabledFilter}
                  onOpenSkill={openSkill} onGoMarket={() => setView('marketplace')}
                />
              )}
              {view === 'matrix' && (
                <SkillFleetMatrix
                  catalog={catalog} nodes={state.nodes} driftMap={driftMap} busyKey={busyKey}
                  onToggleGrant={toggleMachineGrant} onSyncMachines={syncMachines} onOpenSkill={(e) => openSkill(e, 'files')}
                />
              )}
              {view === 'marketplace' && (
                <MarketplacePanel
                  sources={sources} catalog={catalog} nodes={state.nodes} busyKey={busyKey}
                  search={marketSearch} onSearchChange={setMarketSearch} filter={marketFilter} onFilterChange={setMarketFilter}
                  expandedRepos={expandedRepos} onToggleRepo={(id, next) => setExpandedRepos((p) => ({ ...p, [id]: next }))}
                  onOpenSkill={(e) => openSkill(e, 'files')} onGrantMachines={(e, ids) => setSkillMachines(e, ids)}
                />
              )}
            </>
          )}
        </>
      )}
      <SkillSourcesSheet
        open={sourcesOpen} onOpenChange={setSourcesOpen} sources={sources} grants={grants}
        busyKey={busyKey} refreshingAll={refreshingAll} onRefreshOne={refreshOneSource}
        onRefreshAll={refreshAllSources} onRemoveSource={confirmRemoveSource} onRegistered={refresh}
        onInspectSource={(sourceId) => { setActiveSkillKey(null); setView('marketplace'); setExpandedRepos((p) => ({ ...p, [sourceId]: true })) }}
      />
      {confirmDialog}
    </div>
  )
}

export default SkillsWorkspace
