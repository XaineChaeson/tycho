import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject, navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import { Button, Dialog, ErrorState, IdChip, LoadingState, Lozenge, PageHeader, SettingRow, SettingsGroup, Tabs, cn, toast, type StatusTone } from '../ui/index.ts'
import { CODE_BLOCK_CLS, Callout, KpiStrip, SELECT_CLS, SimpleTable, bytes, useConfirm } from './shared.tsx'

type Receipt = { state: string; id: string; topic: string; at: number }
type Admin = { version: string; uptime: number; connectionCount: number; receipts: Receipt[] }
type Maint = { state: 'running' | 'draining' | 'paused'; active: number; outbox: number; operations: number; transfers: number; imOutbox?: number }
type Backup = { id?: string; name?: string; label?: string; path?: string; createdAt?: number | string; at?: number | string; dbSize?: number; fileCount?: number; wikiCount?: number }
type BackupsReply = { restorePending?: { restoredAt?: string } | null; backups?: Backup[]; items?: Backup[] }
type DoctorReport = { ok?: boolean; healthy?: boolean; checkedAt?: string; issues?: string[]; checks?: Array<{ name: string; status: 'ok' | 'warn' | 'fail'; message: string }>; storage?: { totalBytes: number; dbBytes: number; walBytes?: number; filesBytes: number; wikiBytes: number; secretsBytes: number; backupsBytes: number } }

export function ReceiptsTab({ receipts }: { receipts: Receipt[] }) {
  const { tr, fmtDate } = useLocale(), state = useStateSnapshot()
  const [filter, setFilter] = useState(''), [expanded, setExpanded] = useState(false)
  const map: Record<string, string> = { pending: tr('等待投递'), unconfirmed: tr('尚未确认送达'), failed: tr('失败'), ack: tr('已送达'), delivered: tr('已投递'), end: tr('已结束'), start: tr('已开始'), completed: tr('已完成') }
  const filtered = useMemo(() => (filter ? receipts.filter((r) => r.state === filter) : receipts), [receipts, filter])
  const columns: DataColumn<Receipt>[] = useMemo(() => [
    { id: 'topic', header: tr('话题'), accessorFn: (r) => state.topics.find((t) => t.id === r.topic)?.name || tr('已关闭话题'), cell: ({ getValue }) => <span className="font-medium text-content">{String(getValue())}</span> },
    { id: 'at', header: tr('时间'), accessorKey: 'at', cell: ({ row }) => <span className="text-content-secondary tabular">{fmtDate(row.original.at)}</span> },
    { id: 'id', header: tr('回执'), enableSorting: false, cell: ({ row }) => <IdChip id={row.original.id} prefix={tr('回执编号')} /> },
    { id: 'state', header: tr('状态'), accessorKey: 'state', cell: ({ row }) => { const s = row.original.state; const t: StatusTone = s === 'failed' ? 'danger' : s === 'unconfirmed' ? 'warning' : ['ack', 'delivered', 'completed', 'end'].includes(s) ? 'success' : 'neutral'; return <Lozenge tone={t}>{map[s] || s}</Lozenge> } },
    { id: 'act', header: tr('操作'), enableSorting: false, cell: ({ row }) => { const t = state.topics.find((x) => x.id === row.original.topic); return t ? <div className="flex justify-end"><Button size="sm" onClick={() => navigateProject(t.project, t.id, 'chat')}>{tr('查看')}</Button></div> : null } },
  ], [tr, fmtDate, state.topics])
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="m-0 text-subtitle font-semibold text-content tabular">{`${tr('最近投递记录 · ')}${filtered.length}`}</h2><select aria-label={tr('状态')} value={filter} onChange={(e) => { setFilter(e.target.value); setExpanded(false) }} className={cn(SELECT_CLS, 'w-full min-w-0 max-w-full sm:w-auto sm:max-w-[220px]')}><option value="">{tr('全部状态')}</option>{[...new Set(receipts.map((r) => r.state))].map((s) => <option key={s} value={s}>{map[s] || s}</option>)}</select></div>
      <DataTable data={expanded ? filtered : filtered.slice(0, 20)} columns={columns} emptyText={tr('暂无投递记录。')} />
      {filtered.length > 20 && <div><Button size="sm" onClick={() => setExpanded((v) => !v)}>{expanded ? tr('收起至前 {0} 条', 20) : tr('展开全部（{0}）', filtered.length)}</Button></div>}
    </div>
  )
}

export function MaintenancePage({ tab }: { tab: 'maintenance' | 'receipts' }) {
  const { tr, fmtDate } = useLocale(), state = useStateSnapshot(), qc = useQueryClient(), { ask, dialog: confirmDialog } = useConfirm()
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null), [doctorBusy, setDoctorBusy] = useState(false), [backupBusy, setBackupBusy] = useState(false)
  const q = useQuery({
    queryKey: ['maintenance'],
    queryFn: async () => {
      const [admin, maint, admit, backups, doctor] = await Promise.all([api<Admin>('/api/admin'), api<Maint>('/api/maintenance').catch(() => null), api<Array<{ state: string }> | { items?: Array<{ state: string }>; admissions?: Array<{ state: string }> }>('/api/admissions').catch(() => null), api<Backup[] | BackupsReply>('/api/backups').catch(() => null), api<DoctorReport>('/api/doctor').catch(() => null)])
      return { admin, maint, doctor, pendingAdmissions: admit ? (Array.isArray(admit) ? admit : admit.items || admit.admissions || []).filter((x) => x.state === 'pending').length : 0, restorePending: backups && !Array.isArray(backups) ? backups.restorePending : null, backupList: backups ? (Array.isArray(backups) ? backups : backups.backups || backups.items || []) : [] }
    },
    refetchInterval: (s) => (s.state.data?.maint?.state === 'draining' ? 1500 : false),
  })
  const refresh = () => qc.invalidateQueries({ queryKey: ['maintenance'] })
  const runMaint = async (payload: object) => { try { await api('/api/maintenance', payload); await refresh() } catch (e) { toast(e as Error) } }
  const d = q.data, doctorOk = d?.doctor ? (d.doctor.ok ?? d.doctor.healthy ?? !(d.doctor.issues?.length)) : true

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('系统维护')} subtitle={d ? `Tycho ${d.admin.version}${tr(' · 已运行 ')}${Math.floor(d.admin.uptime / 60)}${tr(' 分钟 · ')}${d.admin.connectionCount}${tr(' 台机器在线')}` : undefined} actions={<Button size="sm" onClick={() => void q.refetch()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button>} />
      <Tabs value={tab} onValueChange={(v) => navigateSettings(v === 'receipts' ? 'maintenance/receipts' : 'maintenance')} items={[{ value: 'maintenance', label: tr('系统维护') }, { value: 'receipts', label: tr('投递日志'), badge: d ? <Lozenge tone="neutral">{d.admin.receipts.length}</Lozenge> : undefined }]} />
      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} /> : d && (tab === 'receipts' ? <ReceiptsTab receipts={d.admin.receipts} /> : <>
        <KpiStrip items={[{ label: tr('版本'), value: d.admin.version }, { label: tr('在线节点'), value: `${d.admin.connectionCount} / ${state.nodes.length}` }, { label: tr('执行中 / 队列'), value: `${d.maint?.active ?? 0} / ${d.maint?.outbox ?? 0}` }, { label: tr('待审批设备'), value: d.pendingAdmissions }]} />
        {d.restorePending && <Callout tone="warning"><div className="min-w-0 flex-1"><div className="font-semibold">{tr('恢复后待确认')}</div><div className="text-caption">{tr('系统已从备份恢复，定时任务当前处于暂停状态。请核对数据后确认恢复。')}</div></div><Button size="sm" variant="primary" onClick={async () => { try { const r = await api<{ enabledRules?: number }>('/api/restore/confirm', { enableRules: true }); toast({ title: tr('已确认恢复并重新启用 {0} 条定时', r?.enabledRules ?? 0), tone: 'success' }); await refresh() } catch (e) { toast(e as Error) } }}>{tr('确认恢复并重新启用定时')}</Button></Callout>}
        <SettingsGroup title={tr('运行与维护')}>
          {d.maint && <SettingRow label={<span className="inline-flex items-center gap-2">{tr('维护与排空')}<Lozenge tone={d.maint.state === 'running' ? 'success' : 'warning'}>{d.maint.state === 'paused' ? tr('已暂停') : d.maint.state === 'draining' ? tr('排空中') : tr('运行中')}</Lozenge></span>} description={tr('在途 {0} · 队列 {1} · 跨机操作 {2} · 移交 {3} · IM {4}', d.maint.active, d.maint.outbox, d.maint.operations, d.maint.transfers, d.maint.imOutbox ?? 0)}>{d.maint.state === 'running' ? <><Button size="sm" onClick={() => void runMaint({ action: 'drain', graceful: true })}>{tr('进入排空')}</Button><Button size="sm" variant="danger" onClick={() => ask({ title: tr('确认进入维护暂停'), desc: tr('暂停后将拒绝新写入与定时触发，已有独立原生会话不受影响。'), label: tr('立即暂停'), danger: true, run: () => runMaint({ action: 'drain' }) })}>{tr('立即暂停')}</Button></> : <Button size="sm" variant="primary" onClick={() => void runMaint({ action: 'resume' })}>{tr('恢复接单')}</Button>}</SettingRow>}
          <SettingRow label={<span className="inline-flex items-center gap-2">{tr('系统巡检')}{d.doctor && <Lozenge tone={doctorOk ? 'success' : 'warning'}>{doctorOk ? tr('巡检正常') : tr('发现异常')}</Lozenge>}</span>} description={d.doctor?.checkedAt ? tr('更新于 {0}', fmtDate(d.doctor.checkedAt)) : undefined}><Button size="sm" disabled={doctorBusy} onClick={async () => { setDoctorBusy(true); try { setDoctorReport(await api<DoctorReport>('/api/doctor?storage=1')) } catch (e) { toast(e as Error) } finally { setDoctorBusy(false) } }}>{tr('运行巡检')}</Button></SettingRow>
        </SettingsGroup>
        <SettingsGroup title={tr('在线备份与巡检')} actions={<Button size="sm" variant="primary" disabled={backupBusy} onClick={async () => { setBackupBusy(true); try { await api('/api/backup', {}); toast({ title: tr('已创建在线备份'), tone: 'success' }); await refresh() } catch (e) { toast(e as Error) } finally { setBackupBusy(false) } }}>{tr('立即备份')}</Button>}>
          <SimpleTable flush label={tr('在线备份与巡检')} empty={tr('暂未发现备份记录。')} headers={[{ label: tr('备份') }, { label: tr('时间') }, { label: tr('数据库') }, { label: tr('附件/知识库') }, { label: tr('路径') }]} rows={d.backupList.slice(0, 12).map((b, i) => ({ key: b.id || b.name || String(i), cells: [<span className="font-medium text-content">{b.label || b.name || b.id || 'backup'}</span>, <span className="text-content-secondary">{b.createdAt || b.at ? fmtDate((b.createdAt || b.at)!) : '—'}</span>, b.dbSize != null ? bytes(b.dbSize) : '—', <span className="text-content-secondary">{[b.fileCount != null ? tr('附件 {0} 个', b.fileCount) : '', b.wikiCount != null ? tr('知识库 {0} 个', b.wikiCount) : ''].filter(Boolean).join(' · ') || '—'}</span>, b.path ? <code className="font-code text-caption text-content-secondary break-all">{b.path}</code> : '—'] }))} />
        </SettingsGroup>
      </>)}
      <Dialog open={Boolean(doctorReport)} onOpenChange={(o) => { if (!o) setDoctorReport(null) }} title={tr('巡检结果')} size="lg" footer={<Button variant="primary" onClick={() => setDoctorReport(null)}>{tr('关闭')}</Button>}>
        {doctorReport && <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2"><Lozenge tone={(doctorReport.ok ?? doctorReport.healthy ?? !(doctorReport.issues?.length)) ? 'success' : 'warning'}>{(doctorReport.ok ?? doctorReport.healthy ?? !(doctorReport.issues?.length)) ? tr('巡检正常') : tr('发现异常')}</Lozenge>{doctorReport.checkedAt && <span className="text-caption text-content-secondary tabular">{fmtDate(doctorReport.checkedAt)}</span>}</div>
          {Array.isArray(doctorReport.checks) && doctorReport.checks.length > 0 && <SettingsGroup title={tr('巡检项目')}>{doctorReport.checks.map((c) => <SettingRow key={c.name} label={c.name} description={c.message}><Lozenge tone={c.status === 'ok' ? 'success' : c.status === 'warn' ? 'warning' : 'danger'}>{c.status === 'ok' ? tr('正常') : c.status === 'warn' ? tr('告警') : tr('失败')}</Lozenge></SettingRow>)}</SettingsGroup>}
          {doctorReport.storage && <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{[[tr('总占用'), doctorReport.storage.totalBytes], [tr('数据库'), doctorReport.storage.dbBytes + (doctorReport.storage.walBytes ?? 0)], [tr('附件'), doctorReport.storage.filesBytes], [tr('知识库'), doctorReport.storage.wikiBytes], [tr('备份'), doctorReport.storage.backupsBytes], [tr('密钥'), doctorReport.storage.secretsBytes]].map(([l, v]) => <div key={String(l)} className="rounded-card border border-border-subtle bg-subtle px-3 py-2"><div className="text-caption text-content-secondary">{l}</div><div className="font-semibold text-content tabular">{bytes(Number(v))}</div></div>)}</div>}
          <details><summary className="cursor-pointer text-caption font-medium text-content-secondary">JSON</summary><pre className={CODE_BLOCK_CLS + ' mt-2'}>{JSON.stringify(doctorReport, null, 2)}</pre></details>
        </div>}
      </Dialog>
      {confirmDialog}
    </div>
  )
}
