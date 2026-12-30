import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity, AlertTriangle, CheckCircle2, Copy, DatabaseBackup, RefreshCw, Stethoscope, XCircle,
} from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import {
  Button, CodeSnippet, Collapsible, ErrorState, KpiStrip, Lozenge, MeterBar, PageHeader,
  SettingRow, SettingsGroup, SkeletonCard, StatusDot, Tabs, cn, toast,
} from '../ui/index.ts'
import { ReceiptsTab, type Receipt } from './ReceiptsTab.tsx'
import { Callout, SimpleTable, bytes, useConfirm } from './shared.tsx'

export { ReceiptsTab }

type Admin = { version: string; uptime: number; connectionCount: number; receipts: Receipt[] }
type Maint = {
  state: 'running' | 'draining' | 'paused'
  active: number
  outbox: number
  operations: number
  transfers: number
  imOutbox?: number
}
type Backup = {
  id?: string
  name?: string
  label?: string
  path?: string
  createdAt?: number | string
  at?: number | string
  dbSize?: number
  fileCount?: number
  wikiCount?: number
}
type BackupsReply = {
  restorePending?: { restoredAt?: string } | null
  backups?: Backup[]
  items?: Backup[]
}
type DoctorCheck = {
  name: string
  status: 'ok' | 'warn' | 'fail'
  message: string
  details?: Record<string, unknown>
}
type DoctorStorage = {
  totalBytes: number
  dbBytes: number
  walBytes?: number
  filesBytes: number
  wikiBytes: number
  secretsBytes: number
  backupsBytes: number
}
type DoctorReport = {
  ok?: boolean
  healthy?: boolean
  checkedAt?: string
  issues?: string[]
  checks?: DoctorCheck[]
  storage?: DoctorStorage
}

function DoctorCheckIcon({ status }: { status: DoctorCheck['status'] }) {
  if (status === 'ok') {
    return <CheckCircle2 className="h-4 w-4 text-status-success-fg" aria-hidden="true" />
  }
  if (status === 'warn') {
    return <AlertTriangle className="h-4 w-4 text-status-warning-fg" aria-hidden="true" />
  }
  return <XCircle className="h-4 w-4 text-status-danger-fg" aria-hidden="true" />
}

function doctorMessage(c: DoctorCheck, lang: string): string {
  if (lang !== 'en') return c.message
  const d = (c.details ?? {}) as Record<string, any>
  if (c.name === 'sqlite') {
    if (c.status === 'ok' && d.userVersion != null) return `SQLite healthy (schema v${d.userVersion})`
    if (d.userVersion != null) return `SQLite anomaly (user_version=${d.userVersion})`
    return 'SQLite check failed'
  }
  if (c.name === 'restore_review') {
    return c.status === 'ok'
      ? 'No pending restore review'
      : `Restore confirmation pending (${d.pausedRules ?? 0} paused rule(s))`
  }
  if (c.name === 'files') {
    if (c.status === 'ok') return `Attachments consistent (${d.tracked ?? 0})`
    if (Array.isArray(d.missingOnDisk) && d.missingOnDisk.length) return `Missing ${d.missingOnDisk.length} attachment(s)`
    if (Array.isArray(d.orphanedOnDisk) && d.orphanedOnDisk.length) return `${d.orphanedOnDisk.length} orphaned attachment(s)`
    return 'Attachment check issue'
  }
  if (c.name === 'wiki') {
    if (c.status === 'ok') return `Wikis healthy (${d.count ?? 0})`
    if (Array.isArray(d.unhealthy) && d.unhealthy.length) return `${d.unhealthy.length} unhealthy wiki(s)`
    if (Array.isArray(d.warnings) && d.warnings.length) return `${d.warnings.length} wiki branch warning(s)`
    return 'Wiki check issue'
  }
  if (c.name === 'secrets') {
    if (c.status === 'ok') return d.count != null ? `Secrets hygiene OK (${d.count})` : 'No secrets directory yet'
    return `${Array.isArray(d.issues) ? d.issues.length : 1} secrets warning(s)`
  }
  if (c.name === 'storage' && typeof d.totalBytes === 'number') {
    return `Total ${bytes(d.totalBytes)}`
  }
  return c.message
}

export function MaintenancePage({ tab }: { tab: 'maintenance' | 'receipts' }) {
  const { tr, trLabel, fmtDate, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const doctorCheckLabel = (name: string): string => {
    if (name === 'sqlite') return trLabel('SQLite database', '数据库 (SQLite)')
    if (name === 'restore_review') return trLabel('Restore confirmation', '备份恢复确认')
    if (name === 'files') return trLabel('Attachment storage', '附件存储')
    if (name === 'wiki') return trLabel('Wiki repositories', '知识库仓库')
    if (name === 'secrets') return trLabel('Secrets hygiene', '密钥文件安全')
    if (name === 'storage') return trLabel('Disk usage', '存储占用')
    return trLabel(name, name)
  }

  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)

  const q = useQuery({
    queryKey: ['maintenance'],
    queryFn: async () => {
      const [admin, maint, admit, backups, doctor] = await Promise.all([
        api<Admin>('/api/admin'),
        api<Maint>('/api/maintenance').catch(() => null),
        api<Array<{ state: string }> | { items?: Array<{ state: string }>; admissions?: Array<{ state: string }> }>(
          '/api/admissions',
        ).catch(() => null),
        api<Backup[] | BackupsReply>('/api/backups').catch(() => null),
        api<DoctorReport>('/api/doctor').catch(() => null),
      ])
      return {
        admin,
        maint,
        doctor,
        pendingAdmissions: admit
          ? (Array.isArray(admit) ? admit : admit.items || admit.admissions || []).filter(
              (x) => x.state === 'pending',
            ).length
          : 0,
        restorePending: backups && !Array.isArray(backups) ? backups.restorePending : null,
        backupList: backups
          ? Array.isArray(backups)
            ? backups
            : backups.backups || backups.items || []
          : [],
      }
    },
    refetchInterval: (s) => (s.state.data?.maint?.state === 'draining' ? 1500 : false),
  })

  const refresh = () => qc.invalidateQueries({ queryKey: ['maintenance'] })
  const runMaint = async (payload: object) => {
    try {
      await api('/api/maintenance', payload)
      await refresh()
    } catch (e) {
      toast(e as Error)
    }
  }

  const runDoctor = async () => {
    setDoctorBusy(true)
    try {
      const rep = await api<DoctorReport>('/api/doctor?storage=1')
      setDoctorReport(rep)
    } catch (e) {
      toast(e as Error)
    } finally {
      setDoctorBusy(false)
    }
  }

  const d = q.data
  const activeDoctor = doctorReport ?? d?.doctor ?? null
  const doctorOk = activeDoctor
    ? (activeDoctor.ok ?? activeDoctor.healthy ?? !(activeDoctor.issues?.length))
    : true

  const storageRows = activeDoctor?.storage
    ? [
        { label: tr('数据库'), value: activeDoctor.storage.dbBytes + (activeDoctor.storage.walBytes ?? 0) },
        { label: tr('附件'), value: activeDoctor.storage.filesBytes },
        { label: tr('知识库'), value: activeDoctor.storage.wikiBytes },
        { label: tr('备份'), value: activeDoctor.storage.backupsBytes },
        { label: tr('密钥'), value: activeDoctor.storage.secretsBytes },
      ]
    : []

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('系统维护')}
        subtitle={d ? <span className="tabular">{`Tycho ${d.admin.version}${tr(' · 已运行 ')}${Math.floor(d.admin.uptime / 60)}${tr(' 分钟 · ')}${d.admin.connectionCount}${tr(' 台机器在线')}`}</span> : undefined}
        actions={
          <Button size="sm" onClick={() => void q.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('刷新')}</span>
          </Button>
        }
      />

      <Tabs
        value={tab}
        onValueChange={(v) => navigateSettings(v === 'receipts' ? 'maintenance/receipts' : 'maintenance')}
        items={[
          { value: 'maintenance', label: tr('系统维护') },
          {
            value: 'receipts',
            label: trLabel('Delivery receipts', '投递回执'),
            badge: d ? <Lozenge tone="neutral" className="tabular">{d.admin.receipts.length}</Lozenge> : undefined,
          },
        ]}
      />

      {q.isLoading ? (
        <div className="flex flex-col gap-4">
          <SkeletonCard rows={2} />
          <SkeletonCard rows={3} />
        </div>
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : d ? (
        tab === 'receipts' ? (
          <ReceiptsTab receipts={d.admin.receipts} />
        ) : (
          <>
            <KpiStrip
              columns={4}
              items={[
                { label: tr('版本'), value: d.admin.version },
                {
                  label: tr('在线节点'),
                  value: `${d.admin.connectionCount} / ${state.nodes.length}`,
                  tone: d.admin.connectionCount > 0 ? 'success' : 'neutral',
                },
                {
                  label: tr('执行中 / 队列'),
                  value: `${d.maint?.active ?? 0} / ${d.maint?.outbox ?? 0}`,
                  tone: d.maint && d.maint.state !== 'running' ? 'warning' : 'neutral',
                },
                {
                  label: tr('待审批设备'),
                  value: d.pendingAdmissions,
                  tone: d.pendingAdmissions > 0 ? 'warning' : 'neutral',
                  onClick: () => navigateSettings('security'),
                },
              ]}
            />

            {d.restorePending && (
              <Callout tone="warning">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{tr('恢复后待确认')}</div>
                  <div className="text-caption">
                    {tr('系统已从备份恢复，定时任务当前处于暂停状态。请核对数据后确认恢复。')}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    try {
                      const r = await api<{ enabledRules?: number }>('/api/restore/confirm', {
                        enableRules: true,
                      })
                      toast({
                        title: tr('已确认恢复并重新启用 {0} 条定时', r?.enabledRules ?? 0),
                        tone: 'success',
                      })
                      await refresh()
                    } catch (e) {
                      toast(e as Error)
                    }
                  }}
                >
                  {tr('确认恢复并重新启用定时')}
                </Button>
              </Callout>
            )}

            {d.maint && (
              <SettingsGroup
                icon={<Activity className="h-4 w-4" />}
                title={tr('运行与维护')}
                badge={
                  <StatusDot
                    tone={d.maint.state === 'running' ? 'ok' : 'warn'}
                    label={
                      d.maint.state === 'paused'
                        ? tr('已暂停')
                        : d.maint.state === 'draining'
                          ? tr('排空中')
                          : tr('运行中')
                    }
                  />
                }
              >
                <SettingRow
                  label={tr('维护与排空')}
                  description={<span className="tabular">{tr('在途 {0} · 队列 {1} · 跨机操作 {2} · 移交 {3} · IM {4}', d.maint.active, d.maint.outbox, d.maint.operations, d.maint.transfers, d.maint.imOutbox ?? 0)}</span>}
                >
                  {d.maint.state === 'running' ? (
                    <>
                      <Button size="sm" onClick={() => void runMaint({ action: 'drain', graceful: true })}>
                        {tr('进入排空')}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() =>
                          ask({
                            title: tr('确认进入维护暂停'),
                            desc: tr('暂停后将拒绝新写入与定时触发，已有独立原生会话不受影响。'),
                            label: tr('立即暂停'),
                            danger: true,
                            run: () => runMaint({ action: 'drain' }),
                          })
                        }
                      >
                        {tr('立即暂停')}
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="primary" onClick={() => void runMaint({ action: 'resume' })}>
                      {tr('恢复接单')}
                    </Button>
                  )}
                </SettingRow>
              </SettingsGroup>
            )}

            <SettingsGroup
              icon={<Stethoscope className="h-4 w-4" />}
              title={tr('系统巡检')}
              description={activeDoctor?.checkedAt ? <span className="tabular">{tr('更新于 {0}', fmtDate(activeDoctor.checkedAt))}</span> : undefined}
              badge={
                activeDoctor ? (
                  <Lozenge tone={doctorOk ? 'success' : 'warning'}>
                    {doctorOk ? tr('巡检正常') : tr('发现异常')}
                  </Lozenge>
                ) : undefined
              }
              actions={
                <Button size="sm" disabled={doctorBusy} onClick={() => void runDoctor()}>
                  <RefreshCw className={cn('h-3.5 w-3.5', doctorBusy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                  <span>{tr('运行巡检')}</span>
                </Button>
              }
            >
              {activeDoctor?.checks && activeDoctor.checks.length > 0 && (
                <div className="divide-y divide-border-subtle">
                  {activeDoctor.checks.map((c) => (
                    <SettingRow
                      key={c.name}
                      icon={<DoctorCheckIcon status={c.status} />}
                      label={doctorCheckLabel(c.name)}
                      description={doctorMessage(c, lang)}
                    >
                      <Lozenge
                        tone={c.status === 'ok' ? 'success' : c.status === 'warn' ? 'warning' : 'danger'}
                      >
                        {c.status === 'ok' ? tr('正常') : c.status === 'warn' ? tr('告警') : tr('失败')}
                      </Lozenge>
                    </SettingRow>
                  ))}
                </div>
              )}

              {activeDoctor?.storage && (
                <div className="flex flex-col gap-3 p-4">
                  <div className="flex items-baseline justify-between gap-2 text-caption">
                    <span className="font-semibold text-content">{tr('总占用')}</span>
                    <span className="font-semibold text-content tabular">
                      {bytes(activeDoctor.storage.totalBytes)}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {storageRows.map((item) => {
                      const total = Math.max(1, activeDoctor.storage!.totalBytes)
                      const pct = Math.min(100, Math.round((item.value / total) * 100))
                      return (
                        <div
                          key={item.label}
                          className="rounded-control border border-border-subtle bg-subtle/40 px-3 py-2.5"
                        >
                          <MeterBar
                            value={pct}
                            tone="accent"
                            label={item.label}
                            caption={bytes(item.value)}
                          />
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {activeDoctor && (
                <div className="px-4 py-3">
                  <Collapsible variant="inline" title={tr('原始诊断 JSON')}>
                    <CodeSnippet
                      language="json"
                      title={tr('巡检结果')}
                      code={JSON.stringify(activeDoctor, null, 2)}
                      maxHeightClass="max-h-72"
                    />
                  </Collapsible>
                </div>
              )}
            </SettingsGroup>

            <SettingsGroup
              icon={<DatabaseBackup className="h-4 w-4" />}
              title={tr('在线备份与巡检')}
              actions={
                <Button
                  size="sm"
                  variant="primary"
                  disabled={backupBusy}
                  onClick={async () => {
                    setBackupBusy(true)
                    try {
                      await api('/api/backup', {})
                      toast({ title: tr('已创建在线备份'), tone: 'success' })
                      await refresh()
                    } catch (e) {
                      toast(e as Error)
                    } finally {
                      setBackupBusy(false)
                    }
                  }}
                >
                  {tr('立即备份')}
                </Button>
              }
            >
              <SimpleTable
                flush
                label={tr('在线备份与巡检')}
                empty={tr('暂未发现备份记录。')}
                headers={[
                  { label: tr('备份') },
                  { label: tr('时间') },
                  { label: tr('数据库'), align: 'right' },
                  { label: tr('附件/知识库') },
                  { label: tr('路径') },
                ]}
                rows={d.backupList.slice(0, 12).map((b, i) => ({
                  key: b.id || b.name || String(i),
                  cells: [
                    <span className="font-medium text-content">{b.label || b.name || b.id || 'backup'}</span>,
                    <span className="text-content-secondary tabular">
                      {b.createdAt || b.at ? fmtDate((b.createdAt || b.at)!) : '—'}
                    </span>,
                    <span className="tabular">{b.dbSize != null ? bytes(b.dbSize) : '—'}</span>,
                    <span className="text-content-secondary tabular">
                      {[
                        b.fileCount != null ? tr('附件 {0} 个', b.fileCount) : '',
                        b.wikiCount != null ? tr('知识库 {0} 个', b.wikiCount) : '',
                      ]
                        .filter(Boolean)
                        .join(' · ') || '—'}
                    </span>,
                    b.path ? (
                      <div className="flex items-center gap-1.5">
                        <code translate="no" className="max-w-[260px] truncate font-code text-caption text-content-secondary">
                          {b.path}
                        </code>
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={tr('复制')}
                          onClick={() => void copyText(b.path!)}
                        >
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    ) : (
                      '—'
                    ),
                  ],
                }))}
              />
            </SettingsGroup>
          </>
        )
      ) : null}

      {confirmDialog}
    </div>
  )
}
