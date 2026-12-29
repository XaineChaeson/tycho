import { AlertTriangle, FolderGit2, Plus, RefreshCw, Server, UploadCloud } from 'lucide-react'
import { Suspense, lazy, useMemo, useState, type ComponentType } from 'react'
import type { Machine } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import type { DataColumn } from '../ui/DataTable.tsx'
import { Popover } from '../ui/overlays.tsx'
import {
  Button, Checkbox, EmptyState, FilterBar, LoadingState, Lozenge, StatusDot, Switch, Tooltip, cn,
} from '../ui/index.ts'
import {
  ICO, SPIN_CLS, fmtText, formatDriftTag, getCellSyncState, nodeHarnessProjection,
  type CatalogEntry, type MachineDrift,
} from './skills-types.ts'

export function QuickEnablePopover({
  entry, nodes, disabled, onConfirm,
}: {
  entry: CatalogEntry; nodes: ReadonlyArray<Machine>; disabled: boolean
  onConfirm: (entry: CatalogEntry, machines: string[]) => Promise<void>
}) {
  const { tr, trLabel } = useLocale()
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const handleOpenChange = (next: boolean) => {
    if (next) {
      const onlineIds = nodes.filter((n) => n.online).map((n) => n.id)
      setSelected(onlineIds.length > 0 ? onlineIds : nodes.map((n) => n.id))
    }
    setOpen(next)
  }
  const toggle = (id: string, checked: boolean) =>
    setSelected((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((x) => x !== id)))

  return (
    <Popover
      open={open} onOpenChange={handleOpenChange} align="end" className="w-[272px] p-3"
      trigger={
        <Button size="sm" variant="primary" disabled={disabled || entry.removedUpstream}>
          <Plus className={ICO} aria-hidden="true" />{trLabel(undefined, '启用并授权')}
        </Button>
      }
    >
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption font-semibold text-content">{trLabel(undefined, '选择授权机器')}</span>
          {nodes.some((n) => n.online) && (
            <Button size="sm" variant="ghost" onClick={() => setSelected(nodes.filter((n) => n.online).map((n) => n.id))}>
              {trLabel(undefined, '全选在线')}
            </Button>
          )}
        </div>
        {nodes.length === 0 ? (
          <p className="m-0 py-2 text-caption text-content-secondary">{tr('尚无执行机器')}</p>
        ) : (
          <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {nodes.map((node) => (
              <div key={node.id} className="flex items-center justify-between gap-2 rounded-control px-1.5 py-1 hover:bg-hover">
                <Checkbox
                  checked={selected.includes(node.id)}
                  onCheckedChange={(checked) => toggle(node.id, checked)}
                  label={<StatusDot tone={node.online ? 'online' : 'offline'} label={<span className="text-ui text-content">{node.name}</span>} />}
                />
              </div>
            ))}
          </div>
        )}
        <div className="flex items-center justify-end gap-2 border-t border-border-subtle pt-2.5">
          <Button size="sm" onClick={() => setOpen(false)}>{tr('取消')}</Button>
          <Button size="sm" variant="primary" disabled={disabled || selected.length === 0} onClick={async () => { await onConfirm(entry, selected); setOpen(false) }}>
            {trLabel(undefined, '确认启用')}
          </Button>
        </div>
      </div>
    </Popover>
  )
}

export function DriftActionBar({
  drifted, busyKey, onSyncMachines,
}: {
  drifted: ReadonlyArray<MachineDrift>
  busyKey: string | null
  onSyncMachines: (ids: string[]) => Promise<void>
}) {
  const { tr, trLabel } = useLocale()
  if (drifted.length === 0) return null
  const firstSyncLabel = trLabel(undefined, '待首次同步')
  const onlineDriftedIds = drifted.filter((d) => d.online).map((d) => d.nodeId)
  const syncingAll = Boolean(busyKey && busyKey.startsWith('sync:'))

  return (
    <div
      role="region" aria-label={trLabel(undefined, '待同步变更操作条')}
      className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-status-warning-stroke bg-status-warning-bg px-4 py-3 text-status-warning-fg"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-ui">
        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="font-semibold tabular">
          {fmtText(trLabel(undefined, '{0} 台机器有待同步变更：'), drifted.length)}
        </span>
        <div className="flex flex-wrap items-center gap-1.5 text-caption tabular">
          {drifted.map((d) => (
            <span
              key={d.nodeId}
              className="inline-flex items-center gap-1 rounded-lozenge border border-status-warning-stroke bg-card/80 px-2 py-0.5 text-content"
            >
              <span className="font-medium">{d.nodeName}</span>
              <span className="text-status-warning-fg">({formatDriftTag(d, firstSyncLabel)})</span>
            </span>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {drifted.length <= 4 && drifted.map((d) => (
          d.online ? (
            <Button key={d.nodeId} size="sm" disabled={busyKey !== null} onClick={() => void onSyncMachines([d.nodeId])}>
              <RefreshCw className={cn(ICO, busyKey === `sync:${d.nodeId}` && SPIN_CLS)} aria-hidden="true" />
              {d.nodeName}
            </Button>
          ) : (
            <Tooltip key={d.nodeId} content={trLabel(undefined, '机器当前离线，上线后可同步')}>
              <span className="inline-flex">
                <Button size="sm" disabled>{`${d.nodeName} · ${tr('离线')}`}</Button>
              </span>
            </Tooltip>
          )
        ))}
        {onlineDriftedIds.length > 0 ? (
          <Button size="sm" variant="primary" disabled={busyKey !== null} onClick={() => void onSyncMachines(onlineDriftedIds)}>
            <UploadCloud className={cn(ICO, syncingAll && SPIN_CLS)} aria-hidden="true" />
            {trLabel(undefined, '一键同步全部在线节点')}
          </Button>
        ) : (
          <Tooltip content={trLabel(undefined, '所有待同步机器当前均离线')}>
            <span className="inline-flex">
              <Button size="sm" variant="primary" disabled>
                <UploadCloud className={ICO} aria-hidden="true" />{trLabel(undefined, '一键同步全部在线节点')}
              </Button>
            </span>
          </Tooltip>
        )}
      </div>
    </div>
  )
}

type MatrixTableProps = {
  data: CatalogEntry[]
  columns: DataColumn<CatalogEntry>[]
  emptyText?: string
  className?: string
}

const MatrixDataTable = lazy(() =>
  import('../ui/DataTable.tsx').then((m) => ({
    default: m.DataTable as ComponentType<MatrixTableProps>,
  })),
)

export type SkillFleetMatrixProps = {
  catalog: ReadonlyArray<CatalogEntry>
  nodes: ReadonlyArray<Machine>
  driftMap: Map<string, MachineDrift>
  busyKey: string | null
  onToggleGrant: (entry: CatalogEntry, nodeId: string, enable: boolean) => Promise<void>
  onSyncMachines: (ids: string[]) => Promise<void>
  onOpenSkill: (entry: CatalogEntry) => void
}

export function SkillFleetMatrix({
  catalog,
  nodes,
  driftMap,
  busyKey,
  onToggleGrant,
  onSyncMachines,
  onOpenSkill,
}: SkillFleetMatrixProps) {
  const { tr, trLabel, fmtDate } = useLocale()
  const [selectedNodeId, setSelectedNodeId] = useState<string>('')
  const [search, setSearch] = useState('')
  const [includeUngranted, setIncludeUngranted] = useState(false)

  const selectedNode = useMemo(
    () => (selectedNodeId ? nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [nodes, selectedNodeId],
  )
  const visibleNodes = useMemo(
    () => (selectedNode ? [selectedNode] : [...nodes]),
    [nodes, selectedNode],
  )

  const matrixRows = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const filtered = catalog.filter((entry) => {
      if (needle) {
        const hay = `${entry.skill.name} ${entry.skill.slug} ${entry.source.name}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      if (includeUngranted) return true
      const hasGrant = entry.grantedMachines.length > 0 || entry.removedUpstream
      if (hasGrant) return true
      return visibleNodes.some((n) => getCellSyncState(entry, n.id, driftMap) === 'remove')
    })
    if (!selectedNode) return filtered
    return [...filtered].sort((a, b) => {
      const aActive =
        a.grantedMachines.includes(selectedNode.id) ||
        getCellSyncState(a, selectedNode.id, driftMap) === 'remove'
      const bActive =
        b.grantedMachines.includes(selectedNode.id) ||
        getCellSyncState(b, selectedNode.id, driftMap) === 'remove'
      if (aActive !== bActive) return aActive ? -1 : 1
      return a.skill.name.localeCompare(b.skill.name)
    })
  }, [catalog, search, includeUngranted, visibleNodes, selectedNode, driftMap])

  const columns = useMemo<DataColumn<CatalogEntry>[]>(() => {
    const firstSyncLabel = trLabel(undefined, '待首次同步')
    const baseCol: DataColumn<CatalogEntry> = {
      id: 'skill',
      accessorFn: (row) => row.skill.name,
      header: () => tr('技能'),
      cell: ({ row }) => {
        const entry = row.original
        return (
          <div className="flex min-w-[200px] max-w-[300px] flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => onOpenSkill(entry)}
                className="truncate text-left font-medium text-content hover:text-accent cursor-pointer [@media(pointer:coarse)]:min-h-[var(--control-touch)]"
              >
                {entry.skill.name}
              </button>
              {entry.removedUpstream && (
                <Lozenge tone="danger">{tr('上游已移除此技能')}</Lozenge>
              )}
              {!entry.removedUpstream && entry.pending && (
                <Lozenge tone="warning">{tr('待审核更新')}</Lozenge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-micro text-content-tertiary">
              <span className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-content-secondary">
                <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="max-w-[120px] truncate">{entry.source.name}</span>
              </span>
              <code className="truncate font-code">{entry.skill.slug}</code>
            </div>
          </div>
        )
      },
    }

    const nodeCols: DataColumn<CatalogEntry>[] = visibleNodes.map((node) => {
      const drift = driftMap.get(node.id)
      const isSyncing = busyKey === `sync:${node.id}`
      return {
        id: `node:${node.id}`,
        enableSorting: false,
        header: () => (
          <div className="flex min-w-[148px] flex-col gap-1 py-0.5">
            <div className="flex items-center justify-between gap-2">
              <StatusDot
                tone={node.online ? 'online' : 'offline'}
                label={<span className="font-semibold text-content">{node.name}</span>}
              />
              {node.online ? (
                <Button
                  size="sm"
                  variant={drift?.hasDrift ? 'primary' : 'ghost'}
                  disabled={busyKey !== null}
                  aria-label={`${tr('同步')} ${node.name}`}
                  onClick={() => void onSyncMachines([node.id])}
                >
                  <RefreshCw
                    className={cn(ICO, isSyncing && SPIN_CLS)}
                    aria-hidden="true"
                  />
                  {tr('同步')}
                </Button>
              ) : (
                <Tooltip content={trLabel(undefined, '机器当前离线，上线后可同步')}>
                  <span className="inline-flex">
                    <Button size="sm" variant="ghost" disabled>
                      {tr('离线')}
                    </Button>
                  </span>
                </Tooltip>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-micro font-normal text-content-tertiary tabular">
              <span>
                {tr('{0} 项', drift?.desiredCount ?? 0)}
              </span>
              {drift?.hasDrift ? (
                <Lozenge tone="warning">
                  {formatDriftTag(drift, firstSyncLabel)}
                </Lozenge>
              ) : (
                <span className="text-status-success-fg">{trLabel(undefined, '已同步')}</span>
              )}
            </div>
          </div>
        ),
        cell: ({ row }) => {
          const entry = row.original
          const granted = entry.grantedMachines.includes(node.id)
          const cell = getCellSyncState(entry, node.id, driftMap)
          const toggling = Boolean(busyKey && busyKey.startsWith(`grant:${entry.key}:`))
          return (
            <div className="flex items-center gap-2">
              <Switch
                checked={granted}
                disabled={entry.removedUpstream || toggling}
                ariaLabel={`${entry.skill.name} · ${node.name}`}
                onCheckedChange={(next) => void onToggleGrant(entry, node.id, next)}
              />
              {cell === 'synced' ? (
                <span className="text-micro text-status-success-fg">
                  {trLabel(undefined, '已同步')}
                </span>
              ) : cell === 'add' ? (
                <StatusDot tone="warn" label={trLabel(undefined, '待同步')} />
              ) : cell === 'update' ? (
                <StatusDot tone="warn" label={trLabel(undefined, '待更新')} />
              ) : cell === 'remove' ? (
                <StatusDot tone="danger" label={trLabel(undefined, '待移除')} />
              ) : null}
            </div>
          )
        },
      }
    })

    return [baseCol, ...nodeCols]
  }, [visibleNodes, driftMap, busyKey, onToggleGrant, onSyncMachines, onOpenSkill, tr, trLabel])

  if (nodes.length === 0) {
    return (
      <EmptyState
        icon={<Server className="h-5 w-5" aria-hidden="true" />}
        title={tr('尚无执行机器')}
        description={tr('还没有执行机器。')}
      />
    )
  }

  const selectedDrift = selectedNode ? driftMap.get(selectedNode.id) : undefined
  const selectedProjection = selectedNode ? nodeHarnessProjection(selectedNode) : null
  const firstSyncLabel = trLabel(undefined, '待首次同步')

  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-2.5 rounded-card border border-border bg-card p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption font-semibold text-content">
            {trLabel(undefined, '按机器视角筛选')}
          </span>
          <span className="text-caption text-content-tertiary tabular">
            {tr('{0} 台机器', nodes.length)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={selectedNodeId === ''}
            onClick={() => setSelectedNodeId('')}
            className={cn(
              'inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border px-3 py-1 text-caption font-medium cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui',
              selectedNodeId === ''
                ? 'border-accent bg-selected text-accent font-semibold'
                : 'border-border bg-card text-content hover:bg-hover',
            )}
          >
            <Server className={ICO} aria-hidden="true" />
            <span>{tr('全部机器')}</span>
            <span className="tabular text-micro text-content-tertiary">{nodes.length}</span>
          </button>

          {nodes.map((node) => {
            const drift = driftMap.get(node.id)
            const active = selectedNodeId === node.id
            return (
              <button
                key={node.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedNodeId(active ? '' : node.id)}
                className={cn(
                  'inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-2 rounded-control border px-3 py-1 text-caption font-medium cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui',
                  active
                    ? 'border-accent bg-selected text-accent font-semibold'
                    : drift?.hasDrift
                      ? 'border-status-warning-stroke bg-card text-content hover:bg-hover'
                      : 'border-border bg-card text-content hover:bg-hover',
                )}
              >
                <StatusDot tone={node.online ? 'online' : 'offline'} label={node.name} />
                <span className="tabular text-micro text-content-tertiary">
                  {drift?.desiredCount ?? 0}
                </span>
                {drift?.hasDrift && (
                  <Lozenge tone="warning" className="tabular">
                    {formatDriftTag(drift, firstSyncLabel)}
                  </Lozenge>
                )}
              </button>
            )
          })}
        </div>

        {selectedNode && selectedProjection && (
          <div className="mt-1 flex flex-col gap-3 rounded-card border border-border-subtle bg-rail/60 p-3.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-subtitle font-semibold text-content">
                    {selectedNode.name}
                  </span>
                  <StatusDot
                    tone={selectedNode.online ? 'online' : 'offline'}
                    label={selectedNode.online ? tr('在线') : tr('离线')}
                  />
                  <span className="text-caption text-content-tertiary">
                    {selectedNode.platform}
                  </span>
                  {selectedDrift?.hasDrift ? (
                    <Lozenge tone="warning" className="tabular">
                      {formatDriftTag(selectedDrift, firstSyncLabel)}
                    </Lozenge>
                  ) : (
                    <Lozenge tone="success">{trLabel(undefined, '已同步')}</Lozenge>
                  )}
                </div>
                <span className="text-caption text-content-secondary tabular">
                  {selectedDrift?.syncedAt
                    ? `${trLabel(undefined, '上次同步')}：${fmtDate(selectedDrift.syncedAt)}`
                    : trLabel(undefined, '尚未同步到该机器')}
                </span>
              </div>

              {selectedNode.online ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busyKey !== null}
                  onClick={() => void onSyncMachines([selectedNode.id])}
                >
                  <UploadCloud className={ICO} aria-hidden="true" />
                  {trLabel(undefined, '同步此机器')}
                </Button>
              ) : (
                <Tooltip content={trLabel(undefined, '机器当前离线，上线后可同步')}>
                  <span className="inline-flex">
                    <Button size="sm" disabled>
                      <UploadCloud className={ICO} aria-hidden="true" />
                      {trLabel(undefined, '同步此机器')}
                    </Button>
                  </span>
                </Tooltip>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-subtle pt-2.5 text-caption">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-content-secondary">{trLabel(undefined, '已装 Harness')}：</span>
                {selectedProjection.harnesses.length === 0 ? (
                  <span className="text-content-tertiary">—</span>
                ) : (
                  selectedProjection.harnesses.map((h) => (
                    <Lozenge key={h} tone="neutral">{h}</Lozenge>
                  ))
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-content-secondary">{trLabel(undefined, '投射目录')}：</span>
                {selectedProjection.dirs.map((d) => (
                  <code
                    key={d}
                    className="rounded-chip border border-border-subtle bg-card px-1.5 py-0.5 font-code text-micro text-content"
                  >
                    {d}
                  </code>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>

      <FilterBar
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder={tr('按技能名筛选')}
        hasActiveFilters={Boolean(search.trim() || includeUngranted)}
        onReset={() => {
          setSearch('')
          setIncludeUngranted(false)
        }}
        end={
          <Switch
            checked={includeUngranted}
            onCheckedChange={setIncludeUngranted}
            label={trLabel(undefined, '显示未启用技能')}
          />
        }
      />

      <Suspense fallback={<LoadingState />}>
        <MatrixDataTable
          data={matrixRows}
          columns={columns}
          emptyText={
            includeUngranted
              ? tr('无匹配技能。')
              : trLabel(undefined, '暂无已启用技能，请前往仓库市场启用或打开「显示未启用技能」。')
          }
        />
      </Suspense>
    </div>
  )
}
