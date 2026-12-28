import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { Suspense, lazy, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import { Button, EmptyState, ErrorState, LoadingState, Lozenge, PageHeader, Tabs, toast } from '../ui/index.ts'
import { NodeSheet, type NodeAccessRow, accessMatched } from './NodeSheet.tsx'
import { SimpleTable } from './shared.tsx'

const DriverUpdatesTab = lazy(() => import('./DriverUpdatesTab.tsx').then((m) => ({ default: m.DriverUpdatesTab })))

export function NodesPage({ tab }: { tab: 'nodes' | 'updates' }) {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const accessQ = useQuery({ queryKey: ['node-access'], queryFn: () => api<NodeAccessRow[]>('/api/operations/node-access'), enabled: tab === 'nodes' })
  const accessMap = new Map((accessQ.data ?? []).map((r) => [r.nodeId, r]))
  const selectedNode = selectedId ? state.nodes.find((n) => n.id === selectedId) ?? null : null

  const reprobeAll = async () => {
    const online = state.nodes.filter((n) => n.online)
    if (!online.length) { await sessionStore.refresh(); toast(tr('在线机器为空，无法执行此操作。')); return }
    setProbing(true)
    try {
      const results = await Promise.allSettled(online.map((n) => api('/api/machines/reprobe', { node: n.id })))
      const failed = results.map((r, i) => (r.status === 'rejected' ? `${online[i]!.name} (${(r.reason as Error)?.message ?? r.reason})` : null)).filter(Boolean)
      await sessionStore.refresh(); await qc.invalidateQueries({ queryKey: ['node-access'] })
      toast(failed.length ? { title: `${tr('刷新失败')}: ${failed.join('; ')}`, tone: 'warning' } : { title: tr('已刷新工具版本'), tone: 'success' })
    } catch (e) { toast(e as Error) } finally { setProbing(false) }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('节点与工具')} subtitle={`${state.nodes.filter((n) => n.online).length} / ${state.nodes.length}${tr(' 台在线')}`} actions={tab === 'nodes' && <Button size="sm" disabled={probing} onClick={() => void reprobeAll()}><RefreshCw className={probing ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} aria-hidden="true" />{tr('刷新机器')}</Button>} />
      <Tabs value={tab} onValueChange={(v) => navigateSettings(v === 'updates' ? 'nodes/updates' : 'nodes')} items={[{ value: 'nodes', label: tr('节点列表') }, { value: 'updates', label: tr('工具版本与升级') }]} />
      {tab === 'updates' ? <Suspense fallback={<LoadingState />}><DriverUpdatesTab /></Suspense> : <>
        {accessQ.error && <ErrorState message={(accessQ.error as Error).message} onRetry={() => void accessQ.refetch()} />}
        {state.nodes.length === 0 ? <EmptyState title={tr('尚无执行机器')} description={tr('在执行机连接此 Host 后，刷新查看原生工具和工作目录。')} /> : (
        <SimpleTable
          label={tr('节点列表')}
          onRowClick={(i) => setSelectedId(state.nodes[i]!.id)}
          headers={[{ label: tr('机器') }, { label: tr('状态') }, { label: tr('平台') }, { label: tr('版本') }, { label: tr('工具') }, { label: tr('工作目录') }, { label: tr('跨机操作与用户指纹') }]}
          rows={state.nodes.map((n) => {
            const row = accessMap.get(n.id), paired = row?.paired ?? null, matched = accessMatched(n, row)
            return {
              key: n.id,
              cells: [
                <button type="button" onClick={(e) => { e.stopPropagation(); setSelectedId(n.id) }} className="cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-content hover:text-accent">{n.name}</button>,
                <Lozenge tone={n.online ? 'success' : 'neutral'}>{n.online ? tr('在线') : tr('离线')}</Lozenge>,
                <span className="text-content-secondary">{n.platform}</span>,
                <span className="inline-flex items-center gap-1.5"><span>{n.version || '—'}</span>{n.versionMismatch && <Lozenge tone="warning">{tr('版本不一致 · {0}', n.version || '?')}</Lozenge>}</span>,
                tr('{0} 个工具', n.drivers.length),
                tr('{0} 个目录', n.folders.length),
                !paired ? <Lozenge tone="neutral">{tr('尚未核验')}</Lozenge> : matched ? <Lozenge tone="success">{tr('已核验')}</Lozenge> : <Lozenge tone="warning">{tr('指纹已变化')}</Lozenge>,
              ],
            }
          })}
        />
      )}</>}
      <NodeSheet node={selectedNode} access={selectedNode ? accessMap.get(selectedNode.id) : undefined} onClose={() => setSelectedId(null)} onUpdated={() => void qc.invalidateQueries({ queryKey: ['node-access'] })} />
    </div>
  )
}
