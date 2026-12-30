import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpCircle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { DriverUpdatePlan } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, Checkbox, CodeSnippet, Collapsible, Dialog, EmptyState, ErrorState, Lozenge,
  SkeletonTable, StatusDot, Switch, TimezoneSelect, Tooltip, cn, toast,
} from '../ui/index.ts'
import { Field, INPUT_CLS } from './shared.tsx'

type Job = {
  id: string
  node: string
  driver: string
  state: 'waiting_idle' | 'updating' | 'succeeded' | 'failed'
  error?: string
  outputTail?: string
}
type Cell = {
  driverId?: string
  adapter: string
  installed: boolean
  version?: string
  resolvedPath?: string
  referenceVersion?: string
  behind: boolean
  canUpgrade: boolean
  updatePlan?: DriverUpdatePlan
  job?: Job
}
type Adapter = {
  adapter: string
  label: string
  referenceVersion?: string
  source: 'npm' | 'fleet' | 'none'
  outdatedCount: number
  outdatedTargets: Array<{ node: string; driver: string }>
}
type Policy = {
  enabled: boolean
  windowStart: string
  windowEnd: string
  tz: string
  adapters: string[]
}
type MatrixRow = {
  nodeId: string
  nodeName: string
  online: boolean
  platform: string
  drivers: Record<string, Cell>
}
type Snapshot = {
  checkedAt?: number
  adapters: Adapter[]
  matrix: MatrixRow[]
  jobs: Job[]
  policy: Policy
}

function formatCheckedTime(ts: number | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function DriverUpdatesTab() {
  const { tr } = useLocale()
  const qc = useQueryClient()
  const [checking, setChecking] = useState(false)
  const [runKey, setRunKey] = useState<string | null>(null)
  const [logDlg, setLogDlg] = useState<{ title: string; detail: string } | null>(null)
  const [savingPol, setSavingPol] = useState(false)
  const [pol, setPol] = useState<Policy>({
    enabled: false,
    windowStart: '02:00',
    windowEnd: '05:00',
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    adapters: [],
  })

  const q = useQuery({
    queryKey: ['driver-updates'],
    queryFn: () => api<Snapshot>('/api/drivers/updates'),
    refetchInterval: (s) =>
      s.state.data?.jobs.some((j) => j.state === 'waiting_idle' || j.state === 'updating') ? 3000 : false,
  })

  useEffect(() => {
    const p = q.data?.policy
    if (p) {
      setPol({
        enabled: Boolean(p.enabled),
        windowStart: p.windowStart || '02:00',
        windowEnd: p.windowEnd || '05:00',
        tz: p.tz || 'UTC',
        adapters: p.adapters ?? [],
      })
    }
  }, [
    q.data?.policy?.enabled,
    q.data?.policy?.windowStart,
    q.data?.policy?.windowEnd,
    q.data?.policy?.tz,
    q.data?.policy?.adapters?.join(','),
  ])

  const upgrade = async (targets: Array<{ node: string; driver: string }>, key: string) => {
    if (!targets.length) return
    setRunKey(key)
    try {
      await api('/api/drivers/updates/run', { targets })
      toast({
        title: targets.length > 1 ? tr('已提交 {0} 项升级任务', targets.length) : tr('已提交升级任务'),
        tone: 'success',
      })
      await qc.invalidateQueries({ queryKey: ['driver-updates'] })
    } catch (e) {
      toast(e as Error)
    } finally {
      setRunKey(null)
    }
  }

  const snap = q.data
  const allOutdatedTargets = useMemo(() => {
    if (!snap) return []
    const seen = new Set<string>()
    const out: Array<{ node: string; driver: string }> = []
    for (const a of snap.adapters) {
      for (const tgt of a.outdatedTargets) {
        const key = `${tgt.node}::${tgt.driver}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(tgt)
        }
      }
    }
    return out
  }, [snap])

  const columns: DataColumn<MatrixRow>[] = useMemo(() => {
    if (!snap) return []
    return [
      {
        id: 'node',
        header: tr('机器'),
        accessorKey: 'nodeName',
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2 font-medium text-content">
              <span>{row.original.nodeName}</span>
              <StatusDot
                tone={row.original.online ? 'online' : 'offline'}
                label={row.original.online ? tr('在线') : tr('离线')}
              />
            </div>
            <span className="text-caption text-content-secondary">{row.original.platform}</span>
          </div>
        ),
      },
      ...snap.adapters.map<DataColumn<MatrixRow>>((col) => ({
        id: col.adapter,
        enableSorting: false,
        header: () => (
          <div className="flex flex-col items-start gap-1">
            <span className="text-content">{col.label}</span>
            {col.referenceVersion && (
              <span className="font-code text-micro font-normal text-content-tertiary tabular">
                {col.source === 'npm'
                  ? tr('上游参考 {0}', col.referenceVersion)
                  : tr('集群最高 {0}', col.referenceVersion)}
              </span>
            )}
            {col.outdatedCount > 0 && (
              <Button
                size="sm"
                variant="secondary"
                disabled={runKey === `c:${col.adapter}`}
                onClick={() => void upgrade(col.outdatedTargets, `c:${col.adapter}`)}
              >
                <ArrowUpCircle className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>{tr('一键升级 ({0})', col.outdatedCount)}</span>
              </Button>
            )}
          </div>
        ),
        cell: ({ row }) => {
          const cell = row.original.drivers[col.adapter]
          if (!cell || !cell.installed) {
            return <span className="text-caption text-content-tertiary">{tr('未安装')}</span>
          }
          const job = cell.job
          const active = job && (job.state === 'waiting_idle' || job.state === 'updating')
          const ck = `${row.original.nodeId}:${col.adapter}`
          const fail =
            job?.state === 'failed'
              ? [job.error, job.outputTail].filter(Boolean).join('\n')
              : ''
          const highlightUpgrade = Boolean(!active && cell.behind && job?.state !== 'failed')

          const versionCode = (
            <code
              translate="no"
              tabIndex={cell.resolvedPath ? 0 : undefined}
              className={cn(
                'font-code text-caption text-content tabular',
                cell.resolvedPath &&
                  'cursor-help rounded-chip underline decoration-dotted decoration-border-strong underline-offset-4 focus-visible:outline-2 focus-visible:outline-focus',
              )}
            >
              {cell.version || '—'}
            </code>
          )

          return (
            <div
              className={cn(
                'flex flex-col items-start gap-1.5',
                highlightUpgrade &&
                  'rounded-control border border-status-warning-stroke/60 bg-status-warning-bg/35 px-2.5 py-2',
              )}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {cell.resolvedPath ? (
                  <Tooltip
                    content={
                      <div className="flex flex-col gap-0.5">
                        <span className="text-micro text-content-secondary">{tr('探测路径')}</span>
                        <code translate="no" className="break-all font-code text-micro text-content">
                          {cell.resolvedPath}
                        </code>
                      </div>
                    }
                  >
                    {versionCode}
                  </Tooltip>
                ) : (
                  versionCode
                )}
                {job?.state === 'waiting_idle' ? (
                  <Lozenge tone="warning">
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    <span>{tr('等待空闲')}</span>
                  </Lozenge>
                ) : job?.state === 'updating' ? (
                  <Lozenge tone="info">
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    <span>{tr('升级中')}</span>
                  </Lozenge>
                ) : job?.state === 'succeeded' ? (
                  <Lozenge tone="success">{tr('已升级')}</Lozenge>
                ) : job?.state === 'failed' ? (
                  <Lozenge tone="danger">{tr('升级失败')}</Lozenge>
                ) : cell.behind ? (
                  <Lozenge tone="warning">{tr('可升级')}</Lozenge>
                ) : cell.referenceVersion ? (
                  <span className="inline-flex items-center gap-1 text-caption text-status-success-fg">
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr('已最新')}</span>
                  </span>
                ) : null}
              </div>

              {!active && (
                cell.updatePlan && !cell.updatePlan.supported ? (
                  <Tooltip content={cell.updatePlan.reason || tr('不支持远程升级')}>
                    <span className="inline-flex">
                      <Lozenge tone="neutral">{tr('不支持远程升级')}</Lozenge>
                    </span>
                  </Tooltip>
                ) : (cell.canUpgrade || !row.original.online) &&
                  (cell.behind || col.source !== 'npm' || !cell.referenceVersion) ? (
                  <Button
                    size="sm"
                    variant={cell.behind ? 'primary' : cell.referenceVersion ? 'ghost' : 'secondary'}
                    disabled={!row.original.online || !cell.canUpgrade || runKey === ck}
                    onClick={() =>
                      void upgrade([{ node: row.original.nodeId, driver: cell.driverId || col.adapter }], ck)
                    }
                  >
                    {(cell.behind || !cell.referenceVersion) && (
                      <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{!cell.behind && cell.referenceVersion ? tr('强制更新') : tr('升级')}</span>
                  </Button>
                ) : null
              )}

              {fail && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setLogDlg({ title: `${row.original.nodeName} · ${col.label}`, detail: fail })}
                >
                  {tr('查看日志')}
                </Button>
              )}
            </div>
          )
        },
      })),
    ]
  }, [snap, tr, runKey])

  if (q.isLoading) return <SkeletonTable rows={4} cols={5} />
  if (q.error) return <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
  if (!snap || !snap.adapters.length) {
    return <EmptyState title={tr('工具版本矩阵')} description={tr('机器尚未报告可用工具。')} />
  }

  const checkUpdates = async () => {
    setChecking(true)
    try {
      qc.setQueryData(['driver-updates'], await api<Snapshot>('/api/drivers/updates/check', { reprobe: true }))
      await sessionStore.refresh()
      toast({ title: tr('已刷新工具版本'), tone: 'success' })
    } catch (e) {
      toast(e as Error)
    } finally {
      setChecking(false)
    }
  }

  const savePolicy = async () => {
    setSavingPol(true)
    try {
      await api('/api/drivers/updates/policy', { ...pol, tz: pol.tz.trim() || 'UTC' })
      toast({ title: tr('已保存自动升级策略'), tone: 'success' })
      await qc.invalidateQueries({ queryKey: ['driver-updates'] })
    } catch (e) {
      toast(e as Error)
    } finally {
      setSavingPol(false)
    }
  }

  const checkedLabel = formatCheckedTime(snap.checkedAt)

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-subtitle font-semibold text-content">{tr('工具版本矩阵')}</h2>
          {allOutdatedTargets.length > 0 && (
            <Lozenge tone="warning">{tr('可升级')} · {allOutdatedTargets.length}</Lozenge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {checkedLabel && snap.checkedAt !== undefined && (
            <time
              dateTime={new Date(snap.checkedAt).toISOString()}
              className="text-caption text-content-tertiary tabular tabular-nums"
            >
              {tr('上次检查 {0}', checkedLabel)}
            </time>
          )}
          <Button size="sm" disabled={checking} onClick={() => void checkUpdates()}>
            <RefreshCw className={cn('h-3.5 w-3.5', checking && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
            <span>{tr('检查更新')}</span>
          </Button>
          {allOutdatedTargets.length > 0 && (
            <Button
              size="sm"
              variant="primary"
              disabled={runKey === 'all'}
              onClick={() => void upgrade(allOutdatedTargets, 'all')}
            >
              <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('一键全部升级 ({0})', allOutdatedTargets.length)}</span>
            </Button>
          )}
        </div>
      </div>

      <DataTable data={snap.matrix} columns={columns} emptyText={tr('尚无执行机器')} />

      <Collapsible
        variant="card"
        title={tr('自动更新策略')}
        description={
          snap.policy?.enabled
            ? `${snap.policy.windowStart}–${snap.policy.windowEnd} · ${snap.policy.tz}`
            : tr('空闲窗口自动升级')
        }
        badge={
          <Lozenge tone={snap.policy?.enabled ? 'success' : 'neutral'}>
            {snap.policy?.enabled ? tr('已启用') : tr('未启用')}
          </Lozenge>
        }
      >
        <div className="flex flex-col gap-4">
          <Switch
            label={tr('启用空闲自动升级')}
            checked={pol.enabled}
            onCheckedChange={(enabled) => setPol((p) => ({ ...p, enabled }))}
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label={tr('空闲窗口开始')}>
              <input
                type="time"
                value={pol.windowStart}
                onChange={(e) => setPol((p) => ({ ...p, windowStart: e.target.value }))}
                className={INPUT_CLS}
              />
            </Field>
            <Field label={tr('空闲窗口结束')}>
              <input
                type="time"
                value={pol.windowEnd}
                onChange={(e) => setPol((p) => ({ ...p, windowEnd: e.target.value }))}
                className={INPUT_CLS}
              />
            </Field>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('时区')}</span>
              <TimezoneSelect
                ariaLabel={tr('时区')}
                value={pol.tz}
                onValueChange={(tz) => setPol((p) => ({ ...p, tz }))}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
            <div className="flex flex-wrap items-center gap-4">
              {snap.adapters.map((a) => (
                <Checkbox
                  key={a.adapter}
                  label={a.label}
                  checked={pol.adapters.includes(a.adapter)}
                  onCheckedChange={(checked) =>
                    setPol((p) => ({
                      ...p,
                      adapters: checked
                        ? [...new Set([...p.adapters, a.adapter])]
                        : p.adapters.filter((x) => x !== a.adapter),
                    }))
                  }
                />
              ))}
            </div>
            <Button size="sm" variant="primary" disabled={savingPol} onClick={() => void savePolicy()}>
              {tr('保存策略')}
            </Button>
          </div>
        </div>
      </Collapsible>

      <Dialog
        open={Boolean(logDlg)}
        onOpenChange={(o) => { if (!o) setLogDlg(null) }}
        title={logDlg?.title ?? tr('查看日志')}
        size="lg"
        footer={<Button variant="primary" onClick={() => setLogDlg(null)}>{tr('关闭')}</Button>}
      >
        {logDlg && <CodeSnippet title={logDlg.title} code={logDlg.detail} maxHeightClass="max-h-[55vh]" />}
      </Dialog>
    </div>
  )
}
