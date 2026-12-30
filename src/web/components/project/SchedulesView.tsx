import { useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { Project, ScheduleProjection } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateGlobal, navigateProject, useRoute } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectLabel, formatProjectNameById } from '../../lib/ui-helpers.ts'
import {
  Button, Dialog, ErrorState, LoadingState, Lozenge, PageHeader,
  SegmentedControl, Select, SettingsGroup, Sheet, TimezoneSelect, cn, toast, type StatusTone,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, TEXTAREA_CLS, useConfirm } from '../settings/shared.tsx'
import type { StatusFilter } from './ScheduleTimeline.tsx'

const ScheduleTimeline = lazy(() => import('./ScheduleTimeline.tsx').then((m) => ({ default: m.ScheduleTimeline })))

type Rule = {
  id: string
  project: string
  title: string
  text: string
  mode: 'independent' | 'conversation' | 'work'
  work?: string
  topic?: string
  kind?: 'once' | 'interval' | 'cron'
  next: number | null
  cron?: string
  everyMs?: number
  expiresAt?: number
  tz: string
  missed: 'once' | 'skip'
  enabled: boolean
  error?: string
  lastError?: string
}
type Fire = { id: string; rule: string; project: string; at: number; topic?: string; status: string; result?: string }
type Work = { id: string; name: string; project: string; topic?: string; state: string }

const toLocal = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
const decompose = (ms?: number): { val: number; unit: 'm' | 'h' | 'd' } => (
  !ms || ms <= 0
    ? { val: 60, unit: 'm' }
    : ms % 86_400_000 === 0
      ? { val: ms / 86_400_000, unit: 'd' }
      : ms % 3_600_000 === 0
        ? { val: ms / 3_600_000, unit: 'h' }
        : { val: Math.max(1, Math.round(ms / 60_000)), unit: 'm' }
)
const fireTone = (s: string): StatusTone => (
  ['completed', 'delivered', 'ack'].includes(s)
    ? 'success'
    : ['start', 'pending', 'queued'].includes(s)
      ? 'info'
      : ['unconfirmed', 'skipped', 'missed'].includes(s)
        ? 'warning'
        : ['failed', 'cancelled'].includes(s)
          ? 'danger'
          : 'neutral'
)

export function SchedulesView({ project }: { project?: Project }) {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const route = useRoute()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const activeProjects = state.projects.filter((p) => !p.archived)
  const filterPid = project?.id ?? (route.kind === 'global' ? route.projectFilter : undefined) ?? ''
  const qStr = filterPid ? `?project=${encodeURIComponent(filterPid)}` : ''

  const q = useQuery({
    queryKey: ['schedules', filterPid],
    queryFn: async () => {
      const qs = new URLSearchParams({
        until: String(Date.now() + 14 * 86_400_000),
        ...(filterPid ? { project: filterPid } : {}),
      })
      const [s, works] = await Promise.all([
        api<{ rules: Rule[]; fires: Fire[]; projections?: ScheduleProjection[]; truncatedRules?: string[] }>(`/api/schedule?${qs}`),
        api<Work[]>(`/api/work${qStr}`),
      ])
      return {
        rules: s.rules,
        fires: s.fires,
        projections: s.projections ?? [],
        truncatedRules: s.truncatedRules ?? [],
        works,
      }
    },
  })

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [inspected, setInspected] = useState<{ ruleId?: string; fireId?: string } | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [editId, setEditId] = useState<string | undefined>()
  const [f, setF] = useState({
    project: '',
    title: '',
    mode: 'independent' as Rule['mode'],
    work: '',
    text: '',
    kind: 'once' as 'once' | 'interval' | 'cron',
    when: '',
    intVal: '60',
    intUnit: 'm' as 'm' | 'h' | 'd',
    cron: '',
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    expires: '',
    missed: 'once' as 'once' | 'skip',
  })
  const [runs, setRuns] = useState<number[] | null>(null)
  const [runErr, setRunErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)

  const refresh = () => qc.invalidateQueries({ queryKey: ['schedules'] })
  const pName = (id: string) => formatProjectNameById(id, state.projects, tr('已归档'))
  const modeLabel = (m: string) => ({ independent: tr('独立执行'), work: tr('跟进工作'), conversation: tr('接续原会话') }[m] ?? m)
  const cronPresets = useMemo(
    () => [
      { label: trLabel('Daily 09:00', '每天 09:00'), cron: '0 9 * * *' },
      { label: trLabel('Weekdays 09:00', '工作日 09:00'), cron: '0 9 * * 1-5' },
      { label: trLabel('Hourly', '每小时'), cron: '0 * * * *' },
      { label: trLabel('Mondays 09:00', '每周一 09:00'), cron: '0 9 * * 1' },
    ],
    [trLabel],
  )

  const scheduleBadge = (r: Rule) => r.kind === 'interval' || r.everyMs
    ? (
      <Lozenge tone="info" className="tabular">
        {(() => {
          const iv = decompose(r.everyMs)
          return iv.unit === 'd' ? tr('每 {0} 天', iv.val) : iv.unit === 'h' ? tr('每 {0} 小时', iv.val) : tr('每 {0} 分钟', iv.val)
        })()}
      </Lozenge>
    )
    : r.cron
      ? <code className="rounded-lozenge bg-subtle px-1.5 py-0.5 font-code text-caption">{r.cron}</code>
      : <Lozenge tone="neutral">{tr('只执行一次')}</Lozenge>

  const statusBadge = (r: Rule, withNext: boolean) => {
    const err = Boolean(r.lastError || r.error)
    return (
      <Lozenge tone={err ? 'danger' : !r.enabled ? 'warning' : 'success'} className="tabular">
        {err ? tr('失败') : !r.enabled ? (r.next ? tr('已暂停') : tr('已结束')) : withNext ? tr('下次执行 {0}', fmtDate(r.next!)) : tr('已启用')}
      </Lozenge>
    )
  }

  const everyMs = () => {
    const n = Number(f.intVal)
    return !Number.isFinite(n) || n <= 0 ? NaN : Math.round(n) * (f.intUnit === 'd' ? 86_400_000 : f.intUnit === 'h' ? 3_600_000 : 60_000)
  }

  const openEditor = (r?: Rule) => {
    const iv = decompose(r?.everyMs)
    setEditId(r?.id)
    setSaveErr(null)
    setF({
      project: r?.project || filterPid || activeProjects[0]?.id || '',
      title: r?.title ?? '',
      mode: r?.mode ?? 'independent',
      work: r?.work ?? '',
      text: r?.text ?? '',
      kind: r?.kind ?? (r?.cron ? 'cron' : r?.everyMs ? 'interval' : 'once'),
      when: toLocal(r?.next || Date.now() + 3_600_000),
      intVal: String(iv.val),
      intUnit: iv.unit,
      cron: r?.cron ?? '',
      tz: r?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      expires: r?.expiresAt ? toLocal(r.expiresAt) : '',
      missed: r?.missed ?? 'once',
    })
    setEditOpen(true)
  }

  useEffect(() => {
    if (!editOpen) return
    let alive = true
    const timer = window.setTimeout(async () => {
      const exp = f.expires ? new Date(f.expires).getTime() : undefined
      const payload = f.kind === 'cron' && f.cron.trim()
        ? { kind: 'cron', cron: f.cron.trim(), tz: f.tz.trim() || 'UTC', ...(exp ? { expiresAt: exp } : {}), count: 3 }
        : f.kind === 'interval' && Number.isFinite(everyMs()) && everyMs() >= 1000
          ? { kind: 'interval', everyMs: everyMs(), ...(exp ? { expiresAt: exp } : {}), count: 3 }
          : f.kind === 'once' && f.when
            ? { kind: 'once', next: new Date(f.when).getTime(), ...(exp ? { expiresAt: exp } : {}), count: 3 }
            : null
      if (!payload) { setRuns(null); setRunErr(null); return }
      try {
        const res = await api<{ runs: number[] }>('/api/schedule/preview', payload)
        if (alive) { setRuns(res.runs ?? []); setRunErr(null) }
      } catch (e) {
        if (alive) { setRuns(null); setRunErr((e as Error).message) }
      }
    }, 200)
    return () => { alive = false; clearTimeout(timer) }
  }, [editOpen, f.kind, f.cron, f.tz, f.when, f.intVal, f.intUnit, f.expires])

  const eligibleWorks = (q.data?.works ?? []).filter(
    (w) => w.project === f.project && ['open', 'active'].includes(w.state) && (f.mode !== 'conversation' || w.topic),
  )

  const execRule = async (id: string, action: string) => {
    try {
      await api('/api/schedule', { id, action })
      if (action === 'delete' && inspected?.ruleId === id) setInspected(null)
      await refresh()
    } catch (e) {
      toast(e as Error)
    }
  }

  const saveRule = async () => {
    setSaving(true)
    setSaveErr(null)
    try {
      const exp = f.expires ? new Date(f.expires).getTime() : null
      await api('/api/schedule', {
        id: editId,
        project: f.project,
        title: f.title.trim(),
        text: f.text,
        mode: f.mode,
        work: f.mode === 'independent' ? undefined : (f.work || eligibleWorks[0]?.id),
        kind: f.kind,
        next: f.kind === 'once' && f.when ? new Date(f.when).getTime() : undefined,
        everyMs: f.kind === 'interval' ? everyMs() : undefined,
        cron: f.kind === 'cron' ? f.cron.trim() : undefined,
        tz: f.tz.trim(),
        expiresAt: exp && Number.isFinite(exp) ? exp : null,
        missed: f.missed,
      })
      setEditOpen(false)
      await refresh()
    } catch (e) {
      setSaveErr((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const ruleActions = (r: Rule, closeSheet = false) => {
    const needsReedit = !r.enabled && (Boolean(r.error) || !r.next)
    const edit = () => { if (closeSheet) setInspected(null); openEditor(r) }
    return (
      <>
        <Button size="sm" onClick={edit}>{tr('编辑')}</Button>
        <Button
          size="sm"
          onClick={() => ask({
            title: tr('立即执行'),
            desc: tr('立即提交一次这条消息？'),
            label: tr('立即执行'),
            run: () => execRule(r.id, 'run'),
          })}
        >
          {tr('立即执行')}
        </Button>
        {needsReedit
          ? <Button size="sm" onClick={edit}>{tr('恢复')}</Button>
          : <Button size="sm" onClick={() => void execRule(r.id, r.enabled ? 'pause' : 'resume')}>{r.enabled ? tr('暂停') : tr('恢复')}</Button>}
        <Button
          size="sm"
          variant="danger"
          onClick={() => ask({
            title: tr('删除定时'),
            desc: tr('删除定时规则？已产生的记录将保留。'),
            label: tr('删除'),
            danger: true,
            run: () => execRule(r.id, 'delete'),
          })}
        >
          {tr('删除')}
        </Button>
      </>
    )
  }

  const renderFire = (fi: Fire, opts: { title?: string; btnLabel: string; compact?: boolean; highlight?: boolean }) => (
    <div
      key={fi.id}
      className={opts.compact
        ? `flex flex-col gap-1 rounded-control border p-2.5 ${opts.highlight ? 'border-accent-stroke bg-selected/40' : 'border-border-subtle bg-subtle/40'}`
        : 'flex flex-col gap-1.5 px-4 py-3'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {opts.title
          ? <span className="font-medium text-content">{opts.title}</span>
          : <span className="text-caption text-content-secondary tabular">{fmtDate(fi.at)}</span>}
        <Lozenge tone={fireTone(fi.status)}>{trLabel(fi.status, fi.status)}</Lozenge>
      </div>
      {opts.title && <div className="text-caption text-content-secondary tabular">{fmtDate(fi.at)}</div>}
      {fi.result && <p className={opts.compact ? 'm-0 whitespace-pre-wrap text-caption text-content' : 'm-0 text-ui text-content'}>{fi.result}</p>}
      {fi.topic && (
        <div>
          <Button size="sm" onClick={() => { if (opts.compact) setInspected(null); navigateProject(fi.project, fi.topic, 'chat') }}>
            {opts.btnLabel}
          </Button>
        </div>
      )}
    </div>
  )

  const { filteredRules, filteredFires } = useMemo(() => {
    const allRules = q.data?.rules ?? []
    const allFires = q.data?.fires ?? []
    if (statusFilter === 'all') return { filteredRules: allRules, filteredFires: allFires }
    const failedIds = statusFilter === 'failed'
      ? new Set(allFires.filter((fi) => ['failed', 'cancelled'].includes(fi.status)).map((fi) => fi.rule))
      : null
    const nextRules = allRules.filter((r) => (
      statusFilter === 'enabled' ? r.enabled : Boolean(r.error || r.lastError) || Boolean(failedIds?.has(r.id))
    ))
    const ids = new Set(nextRules.map((r) => r.id))
    return { filteredRules: nextRules, filteredFires: allFires.filter((fi) => ids.has(fi.rule)) }
  }, [q.data?.rules, q.data?.fires, statusFilter])

  const detail = useMemo(() => {
    if (!inspected || !q.data) return null
    const rule = inspected.ruleId ? q.data.rules.find((r) => r.id === inspected.ruleId) : undefined
    const fire = inspected.fireId ? q.data.fires.find((fi) => fi.id === inspected.fireId) : undefined
    if (!rule && !fire) return null
    const fires = rule ? [...q.data.fires.filter((fi) => fi.rule === rule.id)].reverse() : [fire!]
    const times = rule ? q.data.projections.filter((p) => p.ruleId === rule.id).map((p) => p.at) : []
    if (rule?.enabled && rule.next !== null && !times.includes(rule.next)) times.unshift(rule.next)
    return {
      rule,
      fires,
      upcoming: [...new Set(times)].sort((a, b) => a - b).slice(0, 6),
      jumpTopic: fire?.topic || rule?.topic || fires.find((fi) => fi.topic)?.topic,
      jumpProject: fire?.project || rule?.project,
    }
  }, [inspected, q.data])

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-6">
      <PageHeader
        title={tr('定时')}
        actions={
          <>
            {!project && (
              <div className="w-44">
                <Select
                  size="sm"
                  ariaLabel={tr('筛选项目')}
                  value={filterPid}
                  onValueChange={(val) => navigateGlobal('schedules', val || undefined)}
                  options={[
                    { value: '', label: tr('全部项目') },
                    ...activeProjects.map((p) => ({ value: p.id, label: formatProjectLabel(p, state.projects) })),
                  ]}
                />
              </div>
            )}
            {activeProjects.length > 0 && (
              <Button size="sm" variant="primary" onClick={() => openEditor()}>{tr('新建定时')}</Button>
            )}
          </>
        }
      />

      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : q.data && (
        <>
          <Suspense fallback={<div className="rounded-card border border-border bg-card px-4 py-8"><LoadingState /></div>}>
            <ScheduleTimeline
              rules={filteredRules}
              fires={filteredFires}
              projections={q.data.projections}
              totalCount={q.data.rules.length + q.data.fires.length}
              projectScoped={Boolean(project || filterPid)}
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
              projectName={pName}
              onSelect={setInspected}
            />
          </Suspense>

          <SettingsGroup title={tr('定时')}>
            {filteredRules.length === 0 ? (
              <div className="px-4 py-4 text-caption text-content-secondary">{tr('尚无规则')}</div>
            ) : (
              filteredRules.map((r) => (
                <div key={r.id} className={`flex flex-col gap-2 px-4 py-3.5 ${inspected?.ruleId === r.id ? 'bg-selected/35' : ''}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setInspected({ ruleId: r.id })}
                      className="inline-flex items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] text-left font-medium text-content hover:text-accent cursor-pointer"
                    >
                      {r.title}
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {scheduleBadge(r)}
                      <Lozenge tone="neutral">{`${pName(r.project)} · ${modeLabel(r.mode)}`}</Lozenge>
                      {statusBadge(r, true)}
                    </div>
                  </div>
                  <p className="m-0 text-ui text-content">{r.text}</p>
                  {(r.lastError || r.error) && (
                    <p className="m-0 text-caption text-status-danger-fg">{r.lastError ? tr('上次失败：{0}', r.lastError) : r.error}</p>
                  )}
                  {r.expiresAt && <div className="text-caption text-content-secondary tabular">{tr('到期 {0}', fmtDate(r.expiresAt))}</div>}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button size="sm" onClick={() => setInspected({ ruleId: r.id })}>{tr('查看详情')}</Button>
                    {ruleActions(r)}
                  </div>
                </div>
              ))
            )}
          </SettingsGroup>

          <SettingsGroup title={tr('执行记录')}>
            {filteredFires.length === 0
              ? <div className="px-4 py-4 text-caption text-content-secondary">—</div>
              : [...filteredFires].reverse().map((fi) => renderFire(fi, {
                title: q.data.rules.find((r) => r.id === fi.rule)?.title || tr('已删除的定时'),
                btnLabel: tr('打开记录'),
              }))}
          </SettingsGroup>
        </>
      )}

      <Sheet
        open={Boolean(detail)}
        onOpenChange={(open) => { if (!open) setInspected(null) }}
        title={detail?.rule?.title || tr('已删除的定时')}
        description={detail?.rule ? `${pName(detail.rule.project)} · ${modeLabel(detail.rule.mode)}` : tr('规则详情')}
        footer={
          <>
            {detail?.jumpTopic && detail.jumpProject && (
              <Button size="sm" onClick={() => { setInspected(null); navigateProject(detail.jumpProject!, detail.jumpTopic, 'chat') }}>
                {tr('跳转到对话')}
              </Button>
            )}
            {detail?.rule && ruleActions(detail.rule, true)}
          </>
        }
      >
        {detail && (
          <div className="flex flex-col gap-4">
            {detail.rule && (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  {scheduleBadge(detail.rule)}
                  <Lozenge tone="neutral">{`${tr('时区')}: ${detail.rule.tz}`}</Lozenge>
                  {statusBadge(detail.rule, false)}
                </div>
                <p className="m-0 whitespace-pre-wrap text-ui text-content">{detail.rule.text}</p>
                {(detail.rule.lastError || detail.rule.error) && (
                  <Callout tone="danger">
                    <span>{detail.rule.lastError ? tr('上次失败：{0}', detail.rule.lastError) : detail.rule.error}</span>
                  </Callout>
                )}
                {detail.rule.expiresAt && (
                  <div className="text-caption text-content-secondary tabular">{tr('到期 {0}', fmtDate(detail.rule.expiresAt))}</div>
                )}
                <div className="flex flex-col gap-1.5">
                  <h3 className="m-0 text-ui font-semibold text-content">{tr('未来计划')}</h3>
                  {q.data?.truncatedRules.includes(detail.rule.id) && (
                    <div className="text-caption text-content-secondary">
                      {tr('高频规则：时间轴仅展示前 48 次预测触发，下方列出最近 6 次')}
                    </div>
                  )}
                  {detail.upcoming.length === 0 ? (
                    <div className="text-caption text-content-secondary">{tr('暂无数据')}</div>
                  ) : (
                    <ul className="m-0 list-none space-y-1 p-0 text-caption text-content tabular">
                      {detail.upcoming.map((ts, idx) => <li key={ts}>{`${idx + 1}. ${fmtDate(ts)}`}</li>)}
                    </ul>
                  )}
                </div>
              </>
            )}
            <div className="flex flex-col gap-2">
              <h3 className="m-0 text-ui font-semibold text-content">{tr('近期执行')}</h3>
              {detail.fires.length === 0
                ? <div className="text-caption text-content-secondary">{tr('暂无数据')}</div>
                : detail.fires.slice(0, 12).map((fi) => renderFire(fi, {
                  btnLabel: tr('跳转到对话'),
                  compact: true,
                  highlight: inspected?.fireId === fi.id,
                }))}
            </div>
          </div>
        )}
      </Sheet>

      <Dialog
        open={editOpen}
        onOpenChange={setEditOpen}
        title={editId ? tr('编辑定时') : tr('新建定时')}
        size="lg"
        error={saveErr}
        footer={
          <>
            <Button disabled={saving} onClick={() => setEditOpen(false)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={saving || !f.title.trim() || !f.text.trim()} onClick={() => void saveRule()}>
              {tr('保存')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('项目')}</span>
              <Select
                ariaLabel={tr('项目')}
                disabled={Boolean(editId || project)}
                value={f.project}
                options={activeProjects.map((p) => ({ value: p.id, label: formatProjectLabel(p, state.projects) }))}
                onValueChange={(val) => setF((p) => ({ ...p, project: val, work: '' }))}
              />
            </div>
            <Field label={tr('名称')}>
              <input
                value={f.title}
                onChange={(e) => setF((p) => ({ ...p, title: e.target.value }))}
                placeholder={tr('定时名称')}
                className={INPUT_CLS}
              />
            </Field>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('执行方式')}</span>
            <SegmentedControl<Rule['mode']>
              fullWidth
              ariaLabel={tr('执行方式')}
              value={f.mode}
              onValueChange={(val) => setF((p) => ({ ...p, mode: val }))}
              options={[
                { value: 'independent', label: tr('独立执行') },
                { value: 'work', label: tr('跟进工作') },
                { value: 'conversation', label: tr('接续原会话') },
              ]}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('频率')}</span>
            <SegmentedControl<'once' | 'interval' | 'cron'>
              fullWidth
              ariaLabel={tr('频率')}
              value={f.kind}
              onValueChange={(val) => setF((p) => ({ ...p, kind: val }))}
              options={[
                { value: 'once', label: tr('只执行一次') },
                { value: 'interval', label: tr('按间隔执行') },
                { value: 'cron', label: tr('定期执行') },
              ]}
            />
          </div>

          {f.mode !== 'independent' && (
            eligibleWorks.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('工作')}</span>
                <Select
                  ariaLabel={tr('工作')}
                  value={f.work || eligibleWorks[0]!.id}
                  options={eligibleWorks.map((w) => ({ value: w.id, label: w.name }))}
                  onValueChange={(val) => setF((p) => ({ ...p, work: val }))}
                />
              </div>
            ) : (
              <Callout tone="warning">
                <span>{tr('当前项目没有可用工作项。')}</span>
                <Button size="sm" onClick={() => { setEditOpen(false); navigateProject(f.project, undefined, 'work') }}>
                  {tr('前往创建工作')}
                </Button>
              </Callout>
            )
          )}

          <Field label={tr('消息')}>
            <textarea
              rows={3}
              value={f.text}
              onChange={(e) => setF((p) => ({ ...p, text: e.target.value }))}
              className={TEXTAREA_CLS}
            />
          </Field>

          {f.kind === 'once' && (
            <Field label={tr('执行时间')}>
              <input
                type="datetime-local"
                value={f.when}
                onChange={(e) => setF((p) => ({ ...p, when: e.target.value }))}
                className={INPUT_CLS}
              />
            </Field>
          )}

          {f.kind === 'interval' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={tr('间隔时长')}>
                <input
                  type="number"
                  min={1}
                  value={f.intVal}
                  onChange={(e) => setF((p) => ({ ...p, intVal: e.target.value }))}
                  className={INPUT_CLS}
                />
              </Field>
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('间隔单位')}</span>
                <SegmentedControl<'m' | 'h' | 'd'>
                  fullWidth
                  ariaLabel={tr('间隔单位')}
                  value={f.intUnit}
                  onValueChange={(val) => setF((p) => ({ ...p, intUnit: val }))}
                  options={[
                    { value: 'm', label: tr('分钟') },
                    { value: 'h', label: tr('小时') },
                    { value: 'd', label: tr('天') },
                  ]}
                />
              </div>
            </div>
          )}

          {f.kind === 'cron' && (
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={trLabel('Common schedules', '常用预设')}>
                {cronPresets.map((preset) => {
                  const active = f.cron.trim() === preset.cron
                  return (
                    <button
                      key={preset.cron}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setF((p) => ({ ...p, cron: preset.cron }))}
                      className={cn(
                        'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border px-2.5 py-1 text-caption font-medium cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui',
                        active
                          ? 'border-accent-stroke bg-selected text-accent font-semibold'
                          : 'border-border bg-card text-content-secondary hover:bg-hover hover:text-content',
                      )}
                    >
                      <span>{preset.label}</span>
                      <code translate="no" className={cn('font-code text-micro', !active && 'text-content-tertiary')}>
                        {preset.cron}
                      </code>
                    </button>
                  )
                })}
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={tr('Cron 表达式')}>
                  <input
                    value={f.cron}
                    onChange={(e) => setF((p) => ({ ...p, cron: e.target.value }))}
                    placeholder={tr('例如 0 9 * * 1-5')}
                    className={cn(INPUT_CLS, 'font-code')}
                  />
                </Field>
                <div className="flex flex-col gap-1">
                  <span className="text-caption font-medium text-content-secondary">{tr('时区')}</span>
                  <TimezoneSelect
                    ariaLabel={tr('时区')}
                    value={f.tz}
                    onValueChange={(tz) => setF((p) => ({ ...p, tz }))}
                  />
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={tr('过期时间（可选）')}>
              <input
                type="datetime-local"
                value={f.expires}
                onChange={(e) => setF((p) => ({ ...p, expires: e.target.value }))}
                className={INPUT_CLS}
              />
            </Field>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('错过执行时间时')}</span>
              <SegmentedControl<'once' | 'skip'>
                fullWidth
                ariaLabel={tr('错过执行时间时')}
                value={f.missed}
                onValueChange={(val) => setF((p) => ({ ...p, missed: val }))}
                options={[
                  { value: 'once', label: tr('补执行一次') },
                  { value: 'skip', label: tr('跳过') },
                ]}
              />
            </div>
          </div>

          <div className="rounded-card border border-border-subtle bg-subtle px-3 py-2 text-caption">
            <div className="font-medium text-content-secondary">{tr('未来 3 次执行预览')}</div>
            {runErr ? (
              <div className="mt-1 text-status-danger-fg">{runErr}</div>
            ) : runs === null ? (
              <div className="mt-1 text-content-tertiary">{tr('选择执行时间后可预览。')}</div>
            ) : runs.length === 0 ? (
              <div className="mt-1 text-content-tertiary">{tr('所选时间已过，不会触发执行。')}</div>
            ) : (
              runs.map((t, i) => <div key={t} className="mt-0.5 text-content tabular">{`${i + 1}. ${fmtDate(t)}`}</div>)
            )}
          </div>
        </div>
      </Dialog>

      {confirmDialog}
    </div>
  )
}
