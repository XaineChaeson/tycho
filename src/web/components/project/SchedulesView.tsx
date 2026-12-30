import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ShieldCheck } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { Project, ScheduleProjection } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateGlobal, navigateProject, useRoute } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectLabel, formatProjectNameById } from '../../lib/ui-helpers.ts'
import {
  Button, Checkbox, Dialog, ErrorState, LoadingState, Lozenge, PageHeader,
  SegmentedControl, Select, SettingsGroup, Sheet, Switch, TimezoneSelect, cn, toast, type StatusTone,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, TEXTAREA_CLS, useConfirm } from '../settings/shared.tsx'
import type { StatusFilter } from './ScheduleTimeline.tsx'

const ScheduleTimeline = lazy(() => import('./ScheduleTimeline.tsx').then((m) => ({ default: m.ScheduleTimeline })))

type Rule = {
  id: string; project: string; title: string; text: string; mode: 'independent' | 'conversation' | 'work'
  work?: string; topic?: string; kind?: 'once' | 'interval' | 'cron'; next: number | null
  cron?: string; everyMs?: number; expiresAt?: number; tz: string; missed: 'once' | 'skip'
  enabled: boolean; broadcastGroups?: string[]; pushResult?: boolean; error?: string; lastError?: string
}
type Fire = { id: string; rule: string; project: string; at: number; topic?: string; status: string; result?: string }
type Work = { id: string; name: string; project: string; topic?: string; state: string }
type ImBinding = { id: string; chat: string; actor: string; group: boolean; project: string; topic: string }

const toLocal = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
const decompose = (ms?: number): { val: number; unit: 'm' | 'h' | 'd' } => (
  !ms || ms <= 0 ? { val: 60, unit: 'm' }
    : ms % 86_400_000 === 0 ? { val: ms / 86_400_000, unit: 'd' }
      : ms % 3_600_000 === 0 ? { val: ms / 3_600_000, unit: 'h' }
        : { val: Math.max(1, Math.round(ms / 60_000)), unit: 'm' }
)
const fireTone = (s: string): StatusTone => (
  ['completed', 'delivered', 'ack'].includes(s) ? 'success'
    : ['start', 'pending', 'queued'].includes(s) ? 'info'
      : ['unconfirmed', 'skipped', 'missed'].includes(s) ? 'warning'
        : ['failed', 'cancelled'].includes(s) ? 'danger' : 'neutral'
)
const isPushActive = (r: Pick<Rule, 'broadcastGroups' | 'pushResult'>) =>
  Boolean(r.broadcastGroups?.length) && r.pushResult !== false

function eligibleGroupBindings(projectId: string, projects: ReadonlyArray<Project>, bindings: ReadonlyArray<ImBinding>) {
  if (!projectId) return []
  const proj = projects.find((p) => p.id === projectId)
  const allowed = new Set<string>([projectId, ...(proj?.parent ? [proj.parent] : [])])
  return bindings.filter((b) => b.group && allowed.has(b.project))
}

export function SchedulesView({ project }: { project?: Project }) {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const route = useRoute()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const activeProjects = useMemo(() => state.projects.filter((p) => !p.archived), [state.projects])
  const activeTopics = useMemo(() => state.topics.filter((t) => !t.archived), [state.topics])
  const filterPid = project?.id ?? (route.kind === 'global' ? route.projectFilter : undefined) ?? ''
  const qStr = filterPid ? `?project=${encodeURIComponent(filterPid)}` : ''

  const q = useQuery({
    queryKey: ['schedules', filterPid],
    queryFn: async () => {
      const qs = new URLSearchParams({ until: String(Date.now() + 14 * 86_400_000), ...(filterPid ? { project: filterPid } : {}) })
      const [s, works] = await Promise.all([
        api<{ rules: Rule[]; fires: Fire[]; projections?: ScheduleProjection[]; truncatedRules?: string[] }>(`/api/schedule?${qs}`),
        api<Work[]>(`/api/work${qStr}`),
      ])
      return { rules: s.rules, fires: s.fires, projections: s.projections ?? [], truncatedRules: s.truncatedRules ?? [], works }
    },
  })

  const imQ = useQuery({
    queryKey: ['im-status', 'groups'],
    queryFn: () => api<{ bindings?: ImBinding[] }>('/api/im/status').catch(() => ({ bindings: [] })),
  })
  const allBindings = imQ.data?.bindings ?? []

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [inspected, setInspected] = useState<{ ruleId?: string; fireId?: string } | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [editId, setEditId] = useState<string | undefined>()
  const [pushBusyId, setPushBusyId] = useState<string | null>(null)
  const [f, setF] = useState({
    project: '', title: '', mode: 'independent' as Rule['mode'], topic: '', work: '', text: '',
    kind: 'once' as 'once' | 'interval' | 'cron', when: '', intVal: '60', intUnit: 'm' as 'm' | 'h' | 'd',
    cron: '', tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', expires: '',
    missed: 'once' as 'once' | 'skip', pushResult: false, broadcastGroups: [] as string[],
  })
  const [runs, setRuns] = useState<number[] | null>(null)
  const [runErr, setRunErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)

  const refresh = () => qc.invalidateQueries({ queryKey: ['schedules'] })
  const pName = (id: string) => formatProjectNameById(id, state.projects, tr('已归档'))
  const tName = (id?: string) => (id ? state.topics.find((t) => t.id === id)?.name : undefined)
  const modeLabel = (r: Pick<Rule, 'mode' | 'topic'>) => {
    if (r.mode === 'independent') return trLabel('New isolated chat', '每次新建独立会话')
    if (r.mode === 'conversation') {
      const tn = tName(r.topic)
      return tn ? `${trLabel('Chat', '指定会话')}: ${tn}` : trLabel('Deliver to specific chat', '投递到指定会话')
    }
    return trLabel('Link to work item', '关联工作项')
  }
  const cronPresets = useMemo(() => [
    { label: trLabel('Daily 09:00', '每天 09:00'), cron: '0 9 * * *' },
    { label: trLabel('Weekdays 09:00', '工作日 09:00'), cron: '0 9 * * 1-5' },
    { label: trLabel('Hourly', '每小时'), cron: '0 * * * *' },
    { label: trLabel('Mondays 09:00', '每周一 09:00'), cron: '0 9 * * 1' },
  ], [trLabel])

  const scheduleBadge = (r: Rule) => r.kind === 'interval' || r.everyMs ? (
    <Lozenge tone="info" className="tabular">
      {(() => {
        const iv = decompose(r.everyMs)
        return iv.unit === 'd' ? tr('每 {0} 天', iv.val) : iv.unit === 'h' ? tr('每 {0} 小时', iv.val) : tr('每 {0} 分钟', iv.val)
      })()}
    </Lozenge>
  ) : r.cron ? (
    <code className="rounded-lozenge bg-subtle px-1.5 py-0.5 font-code text-caption">{r.cron}</code>
  ) : <Lozenge tone="neutral">{tr('只执行一次')}</Lozenge>

  const statusBadge = (r: Rule, withNext: boolean) => {
    const err = Boolean(r.lastError || r.error)
    return (
      <Lozenge tone={err ? 'danger' : !r.enabled ? 'warning' : 'success'} className="tabular">
        {err ? tr('失败') : !r.enabled ? (r.next ? tr('已暂停') : tr('已结束')) : withNext ? tr('下次执行 {0}', fmtDate(r.next!)) : tr('已启用')}
      </Lozenge>
    )
  }

  const pushBadge = (r: Rule) => {
    if (!isPushActive(r)) return null
    const n = r.broadcastGroups!.length
    return <Lozenge tone="info">{trLabel(`Push to ${n} ${n === 1 ? 'group' : 'groups'}`, `推送至 ${n} 个群`)}</Lozenge>
  }

  const everyMs = () => {
    const n = Number(f.intVal)
    return !Number.isFinite(n) || n <= 0 ? NaN : Math.round(n) * (f.intUnit === 'd' ? 86_400_000 : f.intUnit === 'h' ? 3_600_000 : 60_000)
  }

  const openEditor = (r?: Rule, opts?: { enablePush?: boolean }) => {
    const iv = decompose(r?.everyMs)
    const projId = r?.project || filterPid || activeProjects[0]?.id || ''
    const projTopics = activeTopics.filter((t) => t.project === projId)
    const legacyTopic = r?.topic || (r?.work ? (q.data?.works ?? []).find((w) => w.id === r.work)?.topic : undefined) || projTopics[0]?.id || ''
    setEditId(r?.id); setSaveErr(null)
    setF({
      project: projId, title: r?.title ?? '', mode: r?.mode ?? 'independent', topic: legacyTopic,
      work: r?.work ?? '', text: r?.text ?? '', kind: r?.kind ?? (r?.cron ? 'cron' : r?.everyMs ? 'interval' : 'once'),
      when: toLocal(r?.next || Date.now() + 3_600_000), intVal: String(iv.val), intUnit: iv.unit, cron: r?.cron ?? '',
      tz: r?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      expires: r?.expiresAt ? toLocal(r.expiresAt) : '', missed: r?.missed ?? 'once',
      pushResult: opts?.enablePush ? true : Boolean(r && isPushActive(r)),
      broadcastGroups: r?.broadcastGroups ?? [],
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
            ? { kind: 'once', next: new Date(f.when).getTime(), ...(exp ? { expiresAt: exp } : {}), count: 3 } : null
      if (!payload) { setRuns(null); setRunErr(null); return }
      try {
        const res = await api<{ runs: number[] }>('/api/schedule/preview', payload)
        if (alive) { setRuns(res.runs ?? []); setRunErr(null) }
      } catch (e) { if (alive) { setRuns(null); setRunErr((e as Error).message) } }
    }, 200)
    return () => { alive = false; clearTimeout(timer) }
  }, [editOpen, f.kind, f.cron, f.tz, f.when, f.intVal, f.intUnit, f.expires])

  const projectTopics = useMemo(() => activeTopics.filter((t) => t.project === f.project), [activeTopics, f.project])
  const eligibleWorks = useMemo(
    () => (q.data?.works ?? []).filter((w) => w.project === f.project && ['open', 'active'].includes(w.state)),
    [q.data?.works, f.project],
  )
  const dialogGroupBindings = useMemo(() => eligibleGroupBindings(f.project, state.projects, allBindings), [f.project, state.projects, allBindings])
  const selectedDialogProject = useMemo(() => state.projects.find((p) => p.id === f.project), [state.projects, f.project])

  const execRule = async (id: string, action: string) => {
    try {
      await api('/api/schedule', { id, action })
      if (action === 'delete' && inspected?.ruleId === id) setInspected(null)
      await refresh()
    } catch (e) { toast(e as Error) }
  }

  const toggleRulePush = async (r: Rule, next: boolean) => {
    const eligible = eligibleGroupBindings(r.project, state.projects, allBindings)
    const validIds = new Set(eligible.map((b) => b.id))
    const currentGroups = (r.broadcastGroups ?? []).filter((id) => validIds.has(id))
    let nextGroups: string[] | undefined
    if (next && currentGroups.length === 0) {
      if (eligible.length === 1) nextGroups = [eligible[0]!.id]
      else { openEditor(r, { enablePush: true }); return }
    }
    setPushBusyId(r.id)
    try {
      await api('/api/schedule', {
        id: r.id, pushResult: next,
        ...(nextGroups !== undefined ? { broadcastGroups: nextGroups } : {}),
      })
      toast({
        title: next
          ? trLabel('Group push enabled for this schedule', '已开启此定时的群聊推送')
          : trLabel('Group push disabled for this schedule', '已关闭此定时的群聊推送'),
        tone: 'success',
      })
      await refresh()
    } catch (e) { toast(e as Error) } finally { setPushBusyId(null) }
  }

  const saveRule = async () => {
    const validGroupIds = new Set(dialogGroupBindings.map((b) => b.id))
    const chosenGroups = f.broadcastGroups.filter((id) => validGroupIds.has(id))
    if (f.mode === 'conversation' && !(f.topic || projectTopics[0]?.id)) {
      setSaveErr(trLabel('This project has no active chats yet — create a chat or choose New isolated chat per run', '此项目暂无活跃会话，请先新建对话或改选「每次触发新建独立会话」。'))
      return
    }
    if (f.mode === 'work' && !(f.work || eligibleWorks[0]?.id)) { setSaveErr(tr('当前项目没有可用工作项。')); return }
    if (f.pushResult && chosenGroups.length === 0) {
      setSaveErr(trLabel('Select at least one group to push to, or turn off group push', '请至少选择一个推送群聊，或先关闭群聊推送开关'))
      return
    }
    setSaving(true); setSaveErr(null)
    try {
      const exp = f.expires ? new Date(f.expires).getTime() : null
      await api('/api/schedule', {
        id: editId, project: f.project, title: f.title.trim(), text: f.text, mode: f.mode,
        topic: f.mode === 'conversation' ? (f.topic || projectTopics[0]?.id) : undefined,
        work: f.mode === 'work' ? (f.work || eligibleWorks[0]?.id) : undefined,
        kind: f.kind, next: f.kind === 'once' && f.when ? new Date(f.when).getTime() : undefined,
        everyMs: f.kind === 'interval' ? everyMs() : undefined, cron: f.kind === 'cron' ? f.cron.trim() : undefined,
        tz: f.tz.trim(), expiresAt: exp && Number.isFinite(exp) ? exp : null, missed: f.missed,
        broadcastGroups: chosenGroups, pushResult: f.pushResult,
      })
      setEditOpen(false); await refresh()
    } catch (e) { setSaveErr((e as Error).message) } finally { setSaving(false) }
  }

  const ruleActions = (r: Rule, closeSheet = false) => {
    const needsReedit = !r.enabled && (Boolean(r.error) || !r.next)
    const edit = () => { if (closeSheet) setInspected(null); openEditor(r) }
    return (
      <>
        <Button size="sm" onClick={edit}>{tr('编辑')}</Button>
        <Button size="sm" onClick={() => ask({ title: tr('立即执行'), desc: tr('立即提交一次这条消息？'), label: tr('立即执行'), run: () => execRule(r.id, 'run') })}>
          {tr('立即执行')}
        </Button>
        {needsReedit
          ? <Button size="sm" onClick={edit}>{tr('恢复')}</Button>
          : <Button size="sm" onClick={() => void execRule(r.id, r.enabled ? 'pause' : 'resume')}>{r.enabled ? tr('暂停') : tr('恢复')}</Button>}
        <Button size="sm" variant="danger" onClick={() => ask({ title: tr('删除定时'), desc: tr('删除定时规则？已产生的记录将保留。'), label: tr('删除'), danger: true, run: () => execRule(r.id, 'delete') })}>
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
        {opts.title ? <span className="font-medium text-content">{opts.title}</span> : <span className="text-caption text-content-secondary tabular">{fmtDate(fi.at)}</span>}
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
    const allRules = q.data?.rules ?? [], allFires = q.data?.fires ?? []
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
      rule, fires, upcoming: [...new Set(times)].sort((a, b) => a - b).slice(0, 6),
      jumpTopic: fire?.topic || rule?.topic || fires.find((fi) => fi.topic)?.topic,
      jumpProject: fire?.project || rule?.project,
    }
  }, [inspected, q.data])

  const modeOptions = useMemo(() => {
    const base: Array<{ value: Rule['mode']; label: string }> = [
      { value: 'independent', label: trLabel('New isolated chat per run', '每次触发新建独立会话') },
      { value: 'conversation', label: trLabel('Deliver to specific chat', '投递到指定会话') },
    ]
    if (eligibleWorks.length > 0 || f.mode === 'work') base.push({ value: 'work', label: trLabel('Link to work item', '关联工作项') })
    return base
  }, [eligibleWorks.length, f.mode, trLabel])

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-6">
      <PageHeader
        title={tr('定时')}
        actions={
          <>
            {!project && (
              <div className="w-44">
                <Select
                  size="sm" ariaLabel={tr('筛选项目')} value={filterPid}
                  onValueChange={(val) => navigateGlobal('schedules', val || undefined)}
                  options={[{ value: '', label: tr('全部项目') }, ...activeProjects.map((p) => ({ value: p.id, label: formatProjectLabel(p, state.projects) }))]}
                />
              </div>
            )}
            {activeProjects.length > 0 && <Button size="sm" variant="primary" onClick={() => openEditor()}>{tr('新建定时')}</Button>}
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
              rules={filteredRules} fires={filteredFires} projections={q.data.projections}
              totalCount={q.data.rules.length + q.data.fires.length} projectScoped={Boolean(project || filterPid)}
              statusFilter={statusFilter} onStatusFilterChange={setStatusFilter} projectName={pName} onSelect={setInspected}
            />
          </Suspense>

          <SettingsGroup title={tr('定时')}>
            {filteredRules.length === 0 ? (
              <div className="px-4 py-4 text-caption text-content-secondary">{tr('尚无规则')}</div>
            ) : filteredRules.map((r) => (
                <div key={r.id} className={`flex flex-col gap-2 px-4 py-3.5 ${inspected?.ruleId === r.id ? 'bg-selected/35' : ''}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button" onClick={() => setInspected({ ruleId: r.id })}
                      className="inline-flex items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] text-left font-medium text-content hover:text-accent cursor-pointer"
                    >
                      {r.title}
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {scheduleBadge(r)}
                      <Lozenge tone="neutral">{`${pName(r.project)} · ${modeLabel(r)}`}</Lozenge>
                      {pushBadge(r)}
                      {statusBadge(r, true)}
                    </div>
                  </div>
                  <p className="m-0 text-ui text-content">{r.text}</p>
                  {(r.lastError || r.error) && (
                    <p className="m-0 text-caption text-status-danger-fg">{r.lastError ? tr('上次失败：{0}', r.lastError) : r.error}</p>
                  )}
                  {r.expiresAt && <div className="text-caption text-content-secondary tabular">{tr('到期 {0}', fmtDate(r.expiresAt))}</div>}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button size="sm" onClick={() => setInspected({ ruleId: r.id })}>{tr('查看详情')}</Button>
                      {ruleActions(r)}
                    </div>
                    <Switch
                      checked={isPushActive(r)} disabled={pushBusyId === r.id}
                      label={trLabel('Push to groups', '推送到群')}
                      ariaLabel={`${r.title} · ${trLabel('Push to groups', '推送到群')}`}
                      onCheckedChange={(checked) => void toggleRulePush(r, checked)}
                    />
                  </div>
                </div>
            ))}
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
        open={Boolean(detail)} onOpenChange={(open) => { if (!open) setInspected(null) }}
        title={detail?.rule?.title || tr('已删除的定时')}
        description={detail?.rule ? `${pName(detail.rule.project)} · ${modeLabel(detail.rule)}` : tr('规则详情')}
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
                  {pushBadge(detail.rule)}
                  {statusBadge(detail.rule, false)}
                </div>
                <p className="m-0 whitespace-pre-wrap text-ui text-content">{detail.rule.text}</p>
                {(detail.rule.lastError || detail.rule.error) && (
                  <Callout tone="danger"><span>{detail.rule.lastError ? tr('上次失败：{0}', detail.rule.lastError) : detail.rule.error}</span></Callout>
                )}
                {detail.rule.expiresAt && <div className="text-caption text-content-secondary tabular">{tr('到期 {0}', fmtDate(detail.rule.expiresAt))}</div>}
                <div className="flex flex-col gap-1.5">
                  <h3 className="m-0 text-ui font-semibold text-content">{tr('未来计划')}</h3>
                  {q.data?.truncatedRules.includes(detail.rule.id) && (
                    <div className="text-caption text-content-secondary">{tr('高频规则：时间轴仅展示前 48 次预测触发，下方列出最近 6 次')}</div>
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
                : detail.fires.slice(0, 12).map((fi) => renderFire(fi, { btnLabel: tr('跳转到对话'), compact: true, highlight: inspected?.fireId === fi.id }))}
            </div>
          </div>
        )}
      </Sheet>

      <Dialog
        open={editOpen} onOpenChange={setEditOpen} title={editId ? tr('编辑定时') : tr('新建定时')} size="lg" error={saveErr}
        footer={
          <>
            <Button disabled={saving} onClick={() => setEditOpen(false)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={saving || !f.title.trim() || !f.text.trim()} onClick={() => void saveRule()}>{tr('保存')}</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('项目')}</span>
              <Select
                ariaLabel={tr('项目')} disabled={Boolean(editId || project)} value={f.project}
                options={activeProjects.map((p) => ({ value: p.id, label: formatProjectLabel(p, state.projects) }))}
                onValueChange={(val) => {
                  const nextTopics = activeTopics.filter((t) => t.project === val)
                  const nextGroupIds = new Set(eligibleGroupBindings(val, state.projects, allBindings).map((b) => b.id))
                  setF((p) => ({ ...p, project: val, work: '', topic: nextTopics[0]?.id ?? '', broadcastGroups: p.broadcastGroups.filter((id) => nextGroupIds.has(id)) }))
                }}
              />
            </div>
            <Field label={tr('名称')}>
              <input value={f.title} onChange={(e) => setF((p) => ({ ...p, title: e.target.value }))} placeholder={tr('定时名称')} className={INPUT_CLS} />
            </Field>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{trLabel('Target conversation', '目标会话')}</span>
            <SegmentedControl<Rule['mode']>
              fullWidth ariaLabel={trLabel('Target conversation', '目标会话')} value={f.mode} options={modeOptions}
              onValueChange={(val) => setF((p) => ({ ...p, mode: val, topic: val === 'conversation' ? (p.topic || projectTopics[0]?.id || '') : p.topic }))}
            />
          </div>

          {f.mode === 'conversation' && (
            projectTopics.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('目标话题')}</span>
                <Select
                  ariaLabel={tr('目标话题')} value={f.topic || projectTopics[0]!.id}
                  options={projectTopics.map((t) => ({ value: t.id, label: t.name }))}
                  onValueChange={(val) => setF((p) => ({ ...p, topic: val }))}
                />
              </div>
            ) : (
              <Callout tone="warning">
                <span>{trLabel('This project has no active chats yet — create a chat or choose New isolated chat per run', '此项目暂无活跃会话，请先新建对话或改选「每次触发新建独立会话」。')}</span>
              </Callout>
            )
          )}

          {f.mode === 'work' && (
            eligibleWorks.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('工作')}</span>
                <Select
                  ariaLabel={tr('工作')} value={f.work || eligibleWorks[0]!.id}
                  options={eligibleWorks.map((w) => ({ value: w.id, label: w.name }))}
                  onValueChange={(val) => setF((p) => ({ ...p, work: val }))}
                />
              </div>
            ) : (
              <Callout tone="warning">
                <span>{tr('当前项目没有可用工作项。')}</span>
                <Button size="sm" onClick={() => { setEditOpen(false); navigateProject(f.project, undefined, 'work') }}>{tr('前往创建工作')}</Button>
              </Callout>
            )
          )}

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('频率')}</span>
            <SegmentedControl<'once' | 'interval' | 'cron'>
              fullWidth ariaLabel={tr('频率')} value={f.kind} onValueChange={(val) => setF((p) => ({ ...p, kind: val }))}
              options={[{ value: 'once', label: tr('只执行一次') }, { value: 'interval', label: tr('按间隔执行') }, { value: 'cron', label: tr('定期执行') }]}
            />
          </div>

          <Field label={tr('消息')}>
            <textarea rows={3} value={f.text} onChange={(e) => setF((p) => ({ ...p, text: e.target.value }))} className={TEXTAREA_CLS} />
          </Field>

          {f.kind === 'once' && (
            <Field label={tr('执行时间')}>
              <input type="datetime-local" value={f.when} onChange={(e) => setF((p) => ({ ...p, when: e.target.value }))} className={INPUT_CLS} />
            </Field>
          )}

          {f.kind === 'interval' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={tr('间隔时长')}>
                <input type="number" min={1} value={f.intVal} onChange={(e) => setF((p) => ({ ...p, intVal: e.target.value }))} className={INPUT_CLS} />
              </Field>
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('间隔单位')}</span>
                <SegmentedControl<'m' | 'h' | 'd'>
                  fullWidth ariaLabel={tr('间隔单位')} value={f.intUnit} onValueChange={(val) => setF((p) => ({ ...p, intUnit: val }))}
                  options={[{ value: 'm', label: tr('分钟') }, { value: 'h', label: tr('小时') }, { value: 'd', label: tr('天') }]}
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
                      key={preset.cron} type="button" aria-pressed={active} onClick={() => setF((p) => ({ ...p, cron: preset.cron }))}
                      className={cn(
                        'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border px-2.5 py-1 text-caption font-medium cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui',
                        active ? 'border-accent-stroke bg-selected text-accent font-semibold' : 'border-border bg-card text-content-secondary hover:bg-hover hover:text-content',
                      )}
                    >
                      <span>{preset.label}</span>
                      <code translate="no" className={cn('font-code text-micro', !active && 'text-content-tertiary')}>{preset.cron}</code>
                    </button>
                  )
                })}
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={tr('Cron 表达式')}>
                  <input value={f.cron} onChange={(e) => setF((p) => ({ ...p, cron: e.target.value }))} placeholder={tr('例如 0 9 * * 1-5')} className={cn(INPUT_CLS, 'font-code')} />
                </Field>
                <div className="flex flex-col gap-1">
                  <span className="text-caption font-medium text-content-secondary">{tr('时区')}</span>
                  <TimezoneSelect ariaLabel={tr('时区')} value={f.tz} onValueChange={(tz) => setF((p) => ({ ...p, tz }))} />
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2.5 rounded-card border border-border bg-subtle/40 p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <span className="text-ui font-medium text-content">{trLabel('Push run result to WeCom groups', '推送执行结果到企微群')}</span>
                  <p className="mt-0.5 mb-0 text-caption text-content-secondary">
                    {trLabel('When enabled, AI sends its completed answer to selected groups; toggle off anytime in the list', '开启后，定时完成时将 AI 结论推送至已选群聊；可随时在列表一键关闭。')}
                  </p>
                </div>
              </div>
              <Switch
                checked={f.pushResult} ariaLabel={trLabel('Push run result to WeCom groups', '推送执行结果到企微群')}
                onCheckedChange={(checked) => setF((p) => ({
                  ...p, pushResult: checked,
                  broadcastGroups: checked && p.broadcastGroups.length === 0 && dialogGroupBindings.length === 1 ? [dialogGroupBindings[0]!.id] : p.broadcastGroups,
                }))}
              />
            </div>
            {f.pushResult && (
              dialogGroupBindings.length > 0 ? (
                <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2">
                  {dialogGroupBindings.map((gb) => (
                    <Checkbox
                      key={gb.id} checked={f.broadcastGroups.includes(gb.id)}
                      onCheckedChange={(checked) => setF((p) => ({
                        ...p, broadcastGroups: checked ? [...new Set([...p.broadcastGroups, gb.id])] : p.broadcastGroups.filter((id) => id !== gb.id),
                      }))}
                      label={`${tr('群聊')} · ${gb.chat}`}
                      description={gb.project !== f.project && gb.project === selectedDialogProject?.parent ? `${pName(gb.project)} · ${trLabel('Parent project group', '主项目群')}` : pName(gb.project)}
                    />
                  ))}
                </div>
              ) : (
                <Callout tone="info">
                  <span className="text-caption">{trLabel('No WeCom or Weixin group is bound to this project or its parent yet', '当前项目及其主项目尚未绑定企微/微信群聊，请先在「消息渠道」绑定群聊。')}</span>
                </Callout>
              )
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={tr('过期时间（可选）')}>
              <input type="datetime-local" value={f.expires} onChange={(e) => setF((p) => ({ ...p, expires: e.target.value }))} className={INPUT_CLS} />
            </Field>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('错过执行时间时')}</span>
              <SegmentedControl<'once' | 'skip'>
                fullWidth ariaLabel={tr('错过执行时间时')} value={f.missed} onValueChange={(val) => setF((p) => ({ ...p, missed: val }))}
                options={[{ value: 'once', label: tr('补执行一次') }, { value: 'skip', label: tr('跳过') }]}
              />
            </div>
          </div>

          <div className="rounded-card border border-border-subtle bg-subtle px-3 py-2 text-caption">
            <div className="font-medium text-content-secondary">{tr('未来 3 次执行预览')}</div>
            {runErr ? <div className="mt-1 text-status-danger-fg">{runErr}</div>
              : runs === null ? <div className="mt-1 text-content-tertiary">{tr('选择执行时间后可预览。')}</div>
                : runs.length === 0 ? <div className="mt-1 text-content-tertiary">{tr('所选时间已过，不会触发执行。')}</div>
                  : runs.map((t, i) => <div key={t} className="mt-0.5 text-content tabular">{`${i + 1}. ${fmtDate(t)}`}</div>)}
          </div>
        </div>
      </Dialog>

      {confirmDialog}
    </div>
  )
}
