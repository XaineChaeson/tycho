import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpCircle, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { DriverUpdatePlan } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import { Button, Dialog, EmptyState, ErrorState, LoadingState, Lozenge, Switch, Tooltip, toast } from '../ui/index.ts'
import { CODE_BLOCK_CLS, Field, INPUT_CLS } from './shared.tsx'

type Job = { id: string; node: string; driver: string; state: 'waiting_idle' | 'updating' | 'succeeded' | 'failed'; error?: string; outputTail?: string }
type Cell = { driverId?: string; adapter: string; installed: boolean; version?: string; referenceVersion?: string; behind: boolean; canUpgrade: boolean; updatePlan?: DriverUpdatePlan; job?: Job }
type Adapter = { adapter: string; label: string; referenceVersion?: string; source: 'npm' | 'fleet' | 'none'; outdatedCount: number; outdatedTargets: Array<{ node: string; driver: string }> }
type Policy = { enabled: boolean; windowStart: string; windowEnd: string; tz: string; adapters: string[] }
type MatrixRow = { nodeId: string; nodeName: string; online: boolean; platform: string; drivers: Record<string, Cell> }
type Snapshot = { adapters: Adapter[]; matrix: MatrixRow[]; jobs: Job[]; policy: Policy }

export function DriverUpdatesTab() {
  const { tr } = useLocale(), qc = useQueryClient()
  const [checking, setChecking] = useState(false), [runKey, setRunKey] = useState<string | null>(null), [logDlg, setLogDlg] = useState<{ title: string; detail: string } | null>(null), [savingPol, setSavingPol] = useState(false)
  const [pol, setPol] = useState<Policy>({ enabled: false, windowStart: '02:00', windowEnd: '05:00', tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', adapters: [] })
  const q = useQuery({ queryKey: ['driver-updates'], queryFn: () => api<Snapshot>('/api/drivers/updates'), refetchInterval: (s) => (s.state.data?.jobs.some((j) => j.state === 'waiting_idle' || j.state === 'updating') ? 3000 : false) })
  useEffect(() => { const p = q.data?.policy; if (p) setPol({ enabled: Boolean(p.enabled), windowStart: p.windowStart || '02:00', windowEnd: p.windowEnd || '05:00', tz: p.tz || 'UTC', adapters: p.adapters ?? [] }) }, [q.data?.policy?.enabled, q.data?.policy?.windowStart, q.data?.policy?.windowEnd, q.data?.policy?.tz, q.data?.policy?.adapters?.join(',')])

  const upgrade = async (targets: Array<{ node: string; driver: string }>, key: string) => {
    if (!targets.length) return; setRunKey(key)
    try { await api('/api/drivers/updates/run', { targets }); toast({ title: targets.length > 1 ? tr('已提交 {0} 项升级任务', targets.length) : tr('已提交升级任务'), tone: 'success' }); await qc.invalidateQueries({ queryKey: ['driver-updates'] }) }
    catch (e) { toast(e as Error) } finally { setRunKey(null) }
  }
  const snap = q.data
  const columns: DataColumn<MatrixRow>[] = useMemo(() => !snap ? [] : [
    { id: 'node', header: tr('机器'), accessorKey: 'nodeName', cell: ({ row }) => <div className="flex flex-col gap-0.5"><div className="flex items-center gap-1.5 font-medium text-content"><span>{row.original.nodeName}</span><Lozenge tone={row.original.online ? 'success' : 'neutral'}>{row.original.online ? tr('在线') : tr('离线')}</Lozenge></div><span className="text-caption text-content-secondary">{row.original.platform}</span></div> },
    ...snap.adapters.map<DataColumn<MatrixRow>>((col) => ({
      id: col.adapter, enableSorting: false,
      header: () => <div className="flex flex-col items-start gap-1"><span>{col.label}</span>{col.referenceVersion && <span className="text-micro font-normal text-content-tertiary tabular">{col.source === 'npm' ? tr('上游参考 {0}', col.referenceVersion) : tr('集群最高 {0}', col.referenceVersion)}</span>}{col.outdatedCount > 0 && <Button size="sm" variant="primary" disabled={runKey === `c:${col.adapter}`} onClick={() => void upgrade(col.outdatedTargets, `c:${col.adapter}`)}><ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />{tr('一键升级 ({0})', col.outdatedCount)}</Button>}</div>,
      cell: ({ row }) => {
        const cell = row.original.drivers[col.adapter]; if (!cell || !cell.installed) return <span className="text-caption text-content-tertiary">{tr('未安装')}</span>
        const job = cell.job, active = job && (job.state === 'waiting_idle' || job.state === 'updating'), ck = `${row.original.nodeId}:${col.adapter}`, fail = job?.state === 'failed' ? [job.error, job.outputTail].filter(Boolean).join('\n') : ''
        return (
          <div className="flex flex-col items-start gap-1">
            <div className="flex flex-wrap items-center gap-1.5"><span className="font-code text-caption text-content tabular">{cell.version || '—'}</span>{job?.state === 'waiting_idle' ? <Lozenge tone="warning">{tr('等待空闲')}</Lozenge> : job?.state === 'updating' ? <Lozenge tone="info">{tr('升级中')}</Lozenge> : job?.state === 'succeeded' ? <Lozenge tone="success">{tr('已升级')}</Lozenge> : job?.state === 'failed' ? <Lozenge tone="danger">{tr('升级失败')}</Lozenge> : cell.behind ? <Lozenge tone="warning">{tr('可升级')}</Lozenge> : cell.referenceVersion ? <Lozenge tone="success">{tr('已最新')}</Lozenge> : null}</div>
            {!active && (cell.updatePlan && !cell.updatePlan.supported ? <Tooltip content={cell.updatePlan.reason || tr('不支持远程升级')}><span className="inline-flex"><Lozenge tone="neutral">{tr('不支持远程升级')}</Lozenge></span></Tooltip> : (cell.canUpgrade || !row.original.online) && (cell.behind || col.source !== 'npm' || !cell.referenceVersion) ? <Button size="sm" variant={cell.behind ? 'primary' : 'secondary'} disabled={!row.original.online || !cell.canUpgrade || runKey === ck} onClick={() => void upgrade([{ node: row.original.nodeId, driver: cell.driverId || col.adapter }], ck)}><ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />{tr('升级')}</Button> : null)}
            {fail && <Button size="sm" variant="ghost" onClick={() => setLogDlg({ title: `${row.original.nodeName} · ${col.label}`, detail: fail })}>{tr('查看日志')}</Button>}
          </div>
        )
      },
    })),
  ], [snap, tr, runKey])

  if (q.isLoading) return <LoadingState />
  if (q.error) return <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
  if (!snap || !snap.adapters.length) return <EmptyState title={tr('工具版本矩阵')} description={tr('机器尚未报告可用工具。')} />
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2"><h2 className="m-0 text-subtitle font-semibold text-content">{tr('工具版本矩阵')}</h2><Button size="sm" disabled={checking} onClick={async () => { setChecking(true); try { qc.setQueryData(['driver-updates'], await api<Snapshot>('/api/drivers/updates/check', { reprobe: true })); await sessionStore.refresh(); toast({ title: tr('已刷新工具版本'), tone: 'success' }) } catch (e) { toast(e as Error) } finally { setChecking(false) } }}><RefreshCw className={checking ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} aria-hidden="true" />{tr('检查更新')}</Button></div>
      <DataTable data={snap.matrix} columns={columns} emptyText={tr('尚无执行机器')} />
      <details className="rounded-card border border-border bg-card p-4">
        <summary className="flex cursor-pointer list-none items-center gap-2 text-ui font-medium text-content"><span>{tr('自动更新策略')}</span><Lozenge tone={snap.policy?.enabled ? 'success' : 'neutral'}>{snap.policy?.enabled ? tr('已启用') : tr('未启用')}</Lozenge>{snap.policy?.enabled && <span className="text-caption text-content-secondary tabular">{`${snap.policy.windowStart}–${snap.policy.windowEnd} · ${snap.policy.tz}`}</span>}</summary>
        <div className="mt-4 flex flex-col gap-3">
          <Switch label={tr('启用空闲自动升级')} checked={pol.enabled} onCheckedChange={(enabled) => setPol((p) => ({ ...p, enabled }))} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3"><Field label={tr('空闲窗口开始')}><input type="time" value={pol.windowStart} onChange={(e) => setPol((p) => ({ ...p, windowStart: e.target.value }))} className={INPUT_CLS} /></Field><Field label={tr('空闲窗口结束')}><input type="time" value={pol.windowEnd} onChange={(e) => setPol((p) => ({ ...p, windowEnd: e.target.value }))} className={INPUT_CLS} /></Field><Field label={tr('时区')}><input value={pol.tz} onChange={(e) => setPol((p) => ({ ...p, tz: e.target.value }))} placeholder="Asia/Shanghai" className={INPUT_CLS} /></Field></div>
          <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex flex-wrap items-center gap-3">{snap.adapters.map((a) => <label key={a.adapter} className="inline-flex items-center gap-1.5 text-ui cursor-pointer"><input type="checkbox" checked={pol.adapters.includes(a.adapter)} onChange={(e) => setPol((p) => ({ ...p, adapters: e.target.checked ? [...new Set([...p.adapters, a.adapter])] : p.adapters.filter((x) => x !== a.adapter) }))} /><span>{a.label}</span></label>)}</div><Button size="sm" variant="primary" disabled={savingPol} onClick={async () => { setSavingPol(true); try { await api('/api/drivers/updates/policy', { ...pol, tz: pol.tz.trim() || 'UTC' }); toast({ title: tr('已保存自动升级策略'), tone: 'success' }); await qc.invalidateQueries({ queryKey: ['driver-updates'] }) } catch (e) { toast(e as Error) } finally { setSavingPol(false) } }}>{tr('保存策略')}</Button></div>
        </div>
      </details>
      <Dialog open={Boolean(logDlg)} onOpenChange={(o) => { if (!o) setLogDlg(null) }} title={logDlg?.title ?? tr('查看日志')} size="lg" footer={<Button variant="primary" onClick={() => setLogDlg(null)}>{tr('关闭')}</Button>}><pre className={CODE_BLOCK_CLS}>{logDlg?.detail}</pre></Dialog>
    </div>
  )
}
