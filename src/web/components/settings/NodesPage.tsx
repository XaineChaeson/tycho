import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle, ChevronRight, Cpu, Laptop, Loader2, Monitor, Plus, RefreshCw, ShieldCheck,
  Terminal, Trash2,
} from 'lucide-react'
import { Suspense, lazy, useMemo, useState } from 'react'
import type { Machine, NodeUpdateResult } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import {
  Button, EmptyState, ErrorState, KpiStrip, Lozenge, PageHeader, SkeletonTable, StatusDot, Tabs,
  cn, toast,
} from '../ui/index.ts'
import { JoinNodeSheet } from './JoinNodeSheet.tsx'
import {
  NodeSheet, accessMatched, buildRemoveOfflineNodeConfirm, type NodeAccessRow,
} from './NodeSheet.tsx'
import { Callout, SimpleTable, useConfirm } from './shared.tsx'

const DriverUpdatesTab = lazy(() =>
  import('./DriverUpdatesTab.tsx').then((m) => ({ default: m.DriverUpdatesTab })),
)

function PlatformIcon({ platform }: { platform?: string }) {
  const low = (platform || '').toLowerCase()
  if (low.includes('darwin') || low.includes('mac')) {
    return <Laptop className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
  }
  if (low.includes('linux')) {
    return <Terminal className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
  }
  return <Monitor className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
}

export function NodesPage({ tab }: { tab: 'nodes' | 'updates' }) {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [joinOpen, setJoinOpen] = useState(false)
  const [probing, setProbing] = useState(false)
  const [updatingAll, setUpdatingAll] = useState(false)
  const [updatingIds, setUpdatingIds] = useState<Set<string>>(() => new Set())

  const accessQ = useQuery({
    queryKey: ['node-access'],
    queryFn: () => api<NodeAccessRow[]>('/api/operations/node-access'),
    enabled: tab === 'nodes',
  })

  const accessMap = useMemo(
    () => new Map((accessQ.data ?? []).map((r) => [r.nodeId, r])),
    [accessQ.data],
  )
  const selectedNode = selectedId ? state.nodes.find((n) => n.id === selectedId) ?? null : null

  const outdatedNodes = useMemo(
    () => state.nodes.filter((n) => n.online && n.buildOutdated),
    [state.nodes],
  )
  const updatableNodes = useMemo(
    () => outdatedNodes.filter((n) => n.canSelfUpdate === true),
    [outdatedNodes],
  )

  const stats = useMemo(() => {
    const online = state.nodes.filter((n) => n.online).length
    const drivers = state.nodes.reduce((sum, n) => sum + n.drivers.length, 0)
    let verified = 0
    let fpChanged = 0
    let verWarn = 0
    for (const n of state.nodes) {
      if (n.versionMismatch || (n.online && n.buildOutdated)) verWarn++
      const row = accessMap.get(n.id)
      if (row?.paired) {
        if (accessMatched(n, row)) verified++
        else fpChanged++
      }
    }
    return { online, drivers, verified, fpChanged, verWarn }
  }, [state.nodes, accessMap])

  const syncNode = async (node: Machine) => {
    setUpdatingIds((prev) => new Set(prev).add(node.id))
    try {
      const res = await api<NodeUpdateResult>('/api/machines/update', { node: node.id })
      await sessionStore.refresh()
      toast({
        title: res.alreadyCurrent
          ? tr('「{0}」已与主控版本一致', node.name)
          : tr('已向「{0}」下发同步更新，节点正在重启…', node.name),
        tone: 'success',
      })
    } catch (e) {
      toast(e as Error)
    } finally {
      setUpdatingIds((prev) => {
        const next = new Set(prev)
        next.delete(node.id)
        return next
      })
    }
  }

  const syncAllUpdatable = async () => {
    if (!updatableNodes.length) return
    setUpdatingAll(true)
    const failed: string[] = []
    let synced = 0
    try {
      for (const n of updatableNodes) {
        setUpdatingIds((prev) => new Set(prev).add(n.id))
        try {
          await api<NodeUpdateResult>('/api/machines/update', { node: n.id })
          synced++
        } catch (e) {
          failed.push(`${n.name} (${(e as Error).message})`)
        } finally {
          setUpdatingIds((prev) => {
            const next = new Set(prev)
            next.delete(n.id)
            return next
          })
        }
      }
      await sessionStore.refresh()
      toast(
        failed.length
          ? { title: tr('节点同步部分失败（成功 {0} 台）：{1}', synced, failed.join('; ')), tone: 'warning' }
          : { title: tr('已向 {0} 台机器下发同步更新，节点正在重启…', synced), tone: 'success' },
      )
    } finally {
      setUpdatingAll(false)
    }
  }

  const reprobeAll = async () => {
    const online = state.nodes.filter((n) => n.online)
    if (!online.length) {
      await sessionStore.refresh()
      toast(tr('在线机器为空，无法执行此操作。'))
      return
    }
    setProbing(true)
    try {
      const results = await Promise.allSettled(
        online.map((n) => api('/api/machines/reprobe', { node: n.id })),
      )
      const failed = results
        .map((r, i) =>
          r.status === 'rejected'
            ? `${online[i]!.name} (${(r.reason as Error)?.message ?? r.reason})`
            : null,
        )
        .filter(Boolean)
      await sessionStore.refresh()
      await qc.invalidateQueries({ queryKey: ['node-access'] })
      toast(
        failed.length
          ? { title: `${tr('刷新失败')}: ${failed.join('; ')}`, tone: 'warning' }
          : { title: tr('已刷新工具版本'), tone: 'success' },
      )
    } catch (e) {
      toast(e as Error)
    } finally {
      setProbing(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('节点与工具')}
        subtitle={<span className="tabular">{`${stats.online} / ${state.nodes.length}${tr(' 台在线')}`}</span>}
        actions={
          tab === 'nodes' && (
            <>
              <Button size="sm" disabled={probing} onClick={() => void reprobeAll()}>
                <RefreshCw className={cn('h-3.5 w-3.5', probing && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                <span>{tr('刷新机器')}</span>
              </Button>
              <Button size="sm" variant="primary" onClick={() => setJoinOpen(true)}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tr('接入新机器')}</span>
              </Button>
            </>
          )
        }
      />

      <Tabs
        value={tab}
        onValueChange={(v) => navigateSettings(v === 'updates' ? 'nodes/updates' : 'nodes')}
        items={[
          {
            value: 'nodes',
            label: tr('节点列表'),
            badge: <Lozenge tone="neutral" className="tabular">{`${stats.online}/${state.nodes.length}`}</Lozenge>,
          },
          { value: 'updates', label: tr('工具版本与升级') },
        ]}
      />

      {tab === 'updates' ? (
        <Suspense fallback={<SkeletonTable rows={4} cols={5} />}>
          <DriverUpdatesTab />
        </Suspense>
      ) : (
        <>
          <KpiStrip
            columns={4}
            items={[
              {
                label: tr('在线机器'),
                value: `${stats.online} / ${state.nodes.length}`,
                tone: stats.online > 0 ? 'success' : 'neutral',
                icon: <Cpu className="h-4 w-4" />,
              },
              {
                label: tr('工具 / Harness'),
                value: stats.drivers,
                icon: <Terminal className="h-4 w-4" />,
              },
              {
                label: tr('指纹已核验'),
                value: `${stats.verified} / ${state.nodes.length}`,
                tone: stats.fpChanged > 0 ? 'warning' : 'neutral',
                icon: <ShieldCheck className="h-4 w-4" />,
              },
              {
                label: tr('版本警告'),
                value: stats.verWarn,
                tone: stats.verWarn > 0 ? 'warning' : 'neutral',
              },
            ]}
          />

          {accessQ.error && (
            <ErrorState message={(accessQ.error as Error).message} onRetry={() => void accessQ.refetch()} />
          )}

          {outdatedNodes.length > 0 && (
            <Callout tone="warning">
              <div className="flex min-w-0 flex-1 items-center gap-2 text-caption font-medium">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">
                  {state.hostBuild?.buildId
                    ? tr(
                        '{0} 台在线机器的节点程序落后于主控版本（主控 {1}）',
                        outdatedNodes.length,
                        state.hostBuild.buildId.slice(0, 8),
                      )
                    : tr('{0} 台在线机器的节点程序落后于主控版本', outdatedNodes.length)}
                </span>
              </div>
              {updatableNodes.length > 0 && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={updatingAll || updatingIds.size > 0}
                  onClick={() => void syncAllUpdatable()}
                >
                  {updatingAll ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{updatingAll ? tr('正在同步节点…') : tr('一键同步可更新节点')}</span>
                </Button>
              )}
            </Callout>
          )}

          {state.nodes.length === 0 ? (
            <EmptyState
              icon={<Cpu className="h-5 w-5" />}
              title={tr('尚无执行机器')}
              description={tr('在执行机连接此 Host 后，刷新查看原生工具和工作目录。')}
              action={
                <Button size="sm" variant="primary" onClick={() => setJoinOpen(true)}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{tr('接入新机器')}</span>
                </Button>
              }
            />
          ) : (
            <SimpleTable
              label={tr('节点列表')}
              onRowClick={(i) => setSelectedId(state.nodes[i]!.id)}
              headers={[
                { label: tr('机器') },
                { label: tr('状态') },
                { label: tr('版本') },
                { label: tr('工具') },
                { label: tr('工作目录') },
                { label: tr('跨机操作与用户指纹') },
              ]}
              rows={state.nodes.map((n) => {
                const row = accessMap.get(n.id)
                const paired = row?.paired ?? null
                const matched = accessMatched(n, row)
                const shownDrivers = n.drivers.slice(0, 3)
                const extraDrivers = n.drivers.length - shownDrivers.length

                return {
                  key: n.id,
                  cells: [
                    <div className="flex items-center gap-2.5">
                      <PlatformIcon platform={n.platform} />
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedId(n.id)
                          }}
                          className="inline-flex items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-content hover:text-accent"
                        >
                          {n.name}
                        </button>
                        <div className="truncate text-caption text-content-secondary">
                          {[n.platform, n.user].filter(Boolean).join(' · ') || '—'}
                        </div>
                      </div>
                    </div>,
                    <StatusDot
                      tone={n.online ? 'online' : 'offline'}
                      label={n.online ? tr('在线') : tr('离线')}
                    />,
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <code translate="no" className="font-code text-caption text-content tabular">
                        {n.version || '—'}
                      </code>
                      {n.versionMismatch && (
                        <Lozenge tone="warning">{tr('版本不一致 · {0}', n.version || '?')}</Lozenge>
                      )}
                      {n.online && n.buildOutdated ? (
                        <Lozenge tone="warning">{tr('版本落后')}</Lozenge>
                      ) : n.online && !n.buildOutdated && n.buildId ? (
                        <Lozenge tone="success">
                          <span>{tr('已同步')}</span>
                          <code translate="no" className="font-code text-micro text-content-secondary">
                            {n.buildId.slice(0, 8)}
                          </code>
                        </Lozenge>
                      ) : null}
                    </span>,
                    <div className="flex flex-wrap items-center gap-1">
                      {shownDrivers.length === 0 ? (
                        <span className="text-caption text-content-tertiary">—</span>
                      ) : (
                        <>
                          {shownDrivers.map((d) => (
                            <span
                              key={d.id}
                              className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-caption text-content"
                            >
                              <span>{d.label}</span>
                              {d.version && (
                                <span className="font-code text-micro text-content-tertiary">
                                  {d.version}
                                </span>
                              )}
                            </span>
                          ))}
                          {extraDrivers > 0 && (
                            <span className="text-caption text-content-tertiary tabular">
                              +{extraDrivers}
                            </span>
                          )}
                        </>
                      )}
                    </div>,
                    <span className="text-content-secondary tabular">
                      {tr('{0} 个目录', n.folders.length)}
                    </span>,
                    <div className="flex items-center justify-between gap-2">
                      {!paired ? (
                        <Lozenge tone="neutral">{tr('尚未核验')}</Lozenge>
                      ) : matched ? (
                        <Lozenge tone="success">{tr('已核验')}</Lozenge>
                      ) : (
                        <Lozenge tone="warning">{tr('指纹已变化')}</Lozenge>
                      )}
                      <div className="flex items-center gap-1">
                        {n.online && n.buildOutdated && n.canSelfUpdate && (
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={updatingAll || updatingIds.has(n.id)}
                            onClick={(e) => {
                              e.stopPropagation()
                              void syncNode(n)
                            }}
                          >
                            {updatingIds.has(n.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            <span>{tr('同步更新')}</span>
                          </Button>
                        )}
                        {!n.online && (
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={tr('移除离线机器')}
                            title={tr('移除离线机器')}
                            className="text-content-tertiary hover:text-status-danger-fg"
                            onClick={(e) => {
                              e.stopPropagation()
                              ask(
                                buildRemoveOfflineNodeConfirm(n, state.projects, tr, async () => {
                                  if (selectedId === n.id) setSelectedId(null)
                                  await qc.invalidateQueries({ queryKey: ['node-access'] })
                                }),
                              )
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        )}
                        <ChevronRight
                          className="h-4 w-4 shrink-0 text-content-tertiary"
                          aria-hidden="true"
                        />
                      </div>
                    </div>,
                  ],
                }
              })}
            />
          )}
        </>
      )}

      <JoinNodeSheet
        open={joinOpen}
        onOpenChange={setJoinOpen}
        onOpenJoinedNode={(id) => {
          setJoinOpen(false)
          setSelectedId(id)
        }}
      />

      <NodeSheet
        node={selectedNode}
        access={selectedNode ? accessMap.get(selectedNode.id) : undefined}
        onClose={() => setSelectedId(null)}
        onUpdated={() => void qc.invalidateQueries({ queryKey: ['node-access'] })}
      />

      {confirmDialog}
    </div>
  )
}
