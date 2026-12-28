import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateGlobal, navigateProject, useRoute } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Button, Dialog, ErrorState, LoadingState, Lozenge, PageHeader, SettingsGroup, toast, type StatusTone } from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS, useConfirm } from '../settings/shared.tsx'

type Rule = { id: string; project: string; title: string; text: string; mode: 'independent' | 'conversation' | 'work'; work?: string; kind?: 'once' | 'interval' | 'cron'; next: number | null; cron?: string; everyMs?: number; expiresAt?: number; tz: string; missed: 'once' | 'skip'; enabled: boolean; error?: string; lastError?: string }
type Fire = { id: string; rule: string; project: string; at: number; topic?: string; status: string; result?: string }
type Work = { id: string; name: string; project: string; topic?: string; state: string }

const toLocal = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
const decompose = (ms?: number): { val: number; unit: 'm' | 'h' | 'd' } => !ms || ms <= 0 ? { val: 60, unit: 'm' } : ms % 86_400_000 === 0 ? { val: ms / 86_400_000, unit: 'd' } : ms % 3_600_000 === 0 ? { val: ms / 3_600_000, unit: 'h' } : { val: Math.max(1, Math.round(ms / 60_000)), unit: 'm' }
const fireTone = (s: string): StatusTone => ['completed', 'delivered', 'ack'].includes(s) ? 'success' : ['start', 'pending', 'queued'].includes(s) ? 'info' : ['unconfirmed', 'skipped'].includes(s) ? 'warning' : ['failed', 'cancelled'].includes(s) ? 'danger' : 'neutral'

export function SchedulesView({ project }: { project?: Project }) {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const route = useRoute()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const activeProjects = state.projects.filter((p) => !p.archived)
  const filterPid = project?.id ?? (route.kind === 'global' ? route.projectFilter : undefined) ?? '', qStr = filterPid ? `?project=${encodeURIComponent(filterPid)}` : ''

  const q = useQuery({ queryKey: ['schedules', filterPid], queryFn: async () => { const [s, works] = await Promise.all([api<{ rules: Rule[]; fires: Fire[] }>(`/api/schedule${qStr}`), api<Work[]>(`/api/work${qStr}`)]); return { rules: s.rules, fires: s.fires, works } } })
  const [editOpen, setEditOpen] = useState(false), [editId, setEditId] = useState<string | undefined>()
  const [f, setF] = useState({ project: '', title: '', mode: 'independent' as Rule['mode'], work: '', text: '', kind: 'once' as 'once' | 'interval' | 'cron', when: '', intVal: '60', intUnit: 'm' as 'm' | 'h' | 'd', cron: '', tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', expires: '', missed: 'once' as 'once' | 'skip' })
  const [runs, setRuns] = useState<number[] | null>(null), [runErr, setRunErr] = useState<string | null>(null), [saving, setSaving] = useState(false), [saveErr, setSaveErr] = useState<string | null>(null)

  const refresh = () => qc.invalidateQueries({ queryKey: ['schedules'] }), pName = (id: string) => state.projects.find((p) => p.id === id)?.name || tr('已归档')
  const modeLabel = (m: string) => ({ independent: tr('独立执行'), work: tr('跟进工作'), conversation: tr('接续原会话') }[m] ?? m)
  const everyMs = () => { const n = Number(f.intVal); return !Number.isFinite(n) || n <= 0 ? NaN : Math.round(n) * (f.intUnit === 'd' ? 86_400_000 : f.intUnit === 'h' ? 3_600_000 : 60_000) }
  const openEditor = (r?: Rule) => {
    const iv = decompose(r?.everyMs); setEditId(r?.id); setSaveErr(null)
    setF({ project: r?.project || filterPid || activeProjects[0]?.id || '', title: r?.title ?? '', mode: r?.mode ?? 'independent', work: r?.work ?? '', text: r?.text ?? '', kind: r?.kind ?? (r?.cron ? 'cron' : r?.everyMs ? 'interval' : 'once'), when: toLocal(r?.next || Date.now() + 3_600_000), intVal: String(iv.val), intUnit: iv.unit, cron: r?.cron ?? '', tz: r?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', expires: r?.expiresAt ? toLocal(r.expiresAt) : '', missed: r?.missed ?? 'once' })
    setEditOpen(true)
  }

  useEffect(() => {
    if (!editOpen) return; let alive = true
    const timer = window.setTimeout(async () => {
      const exp = f.expires ? new Date(f.expires).getTime() : undefined
      const payload = f.kind === 'cron' && f.cron.trim() ? { kind: 'cron', cron: f.cron.trim(), tz: f.tz.trim() || 'UTC', ...(exp ? { expiresAt: exp } : {}), count: 3 }
        : f.kind === 'interval' && Number.isFinite(everyMs()) && everyMs() >= 1000 ? { kind: 'interval', everyMs: everyMs(), ...(exp ? { expiresAt: exp } : {}), count: 3 }
        : f.kind === 'once' && f.when ? { kind: 'once', next: new Date(f.when).getTime(), ...(exp ? { expiresAt: exp } : {}), count: 3 } : null
      if (!payload) { setRuns(null); setRunErr(null); return }
      try { const res = await api<{ runs: number[] }>('/api/schedule/preview', payload); if (alive) { setRuns(res.runs ?? []); setRunErr(null) } }
      catch (e) { if (alive) { setRuns(null); setRunErr((e as Error).message) } }
    }, 200)
    return () => { alive = false; clearTimeout(timer) }
  }, [editOpen, f.kind, f.cron, f.tz, f.when, f.intVal, f.intUnit, f.expires])

  const eligibleWorks = (q.data?.works ?? []).filter((w) => w.project === f.project && ['open', 'active'].includes(w.state) && (f.mode !== 'conversation' || w.topic))
  const execRule = async (id: string, action: string) => { try { await api('/api/schedule', { id, action }); await refresh() } catch (e) { toast(e as Error) } }
  const saveRule = async () => {
    setSaving(true); setSaveErr(null)
    try { const exp = f.expires ? new Date(f.expires).getTime() : null; await api('/api/schedule', { id: editId, project: f.project, title: f.title.trim(), text: f.text, mode: f.mode, work: f.mode === 'independent' ? undefined : (f.work || eligibleWorks[0]?.id), kind: f.kind, next: f.kind === 'once' && f.when ? new Date(f.when).getTime() : undefined, everyMs: f.kind === 'interval' ? everyMs() : undefined, cron: f.kind === 'cron' ? f.cron.trim() : undefined, tz: f.tz.trim(), expiresAt: exp && Number.isFinite(exp) ? exp : null, missed: f.missed }); setEditOpen(false); await refresh() }
    catch (e) { setSaveErr((e as Error).message) } finally { setSaving(false) }
  }

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-6">
      <PageHeader title={tr('定时')} actions={<>{!project && <select aria-label={tr('筛选项目')} value={filterPid} onChange={(e) => navigateGlobal('schedules', e.target.value || undefined)} className={SELECT_CLS + ' w-auto'}><option value="">{tr('全部项目')}</option>{activeProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}{activeProjects.length > 0 && <Button size="sm" variant="primary" onClick={() => openEditor()}>{tr('新建定时')}</Button>}</>} />
      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} /> : q.data && <>
        <SettingsGroup title={tr('定时')}>
          {q.data.rules.length === 0 ? <div className="px-4 py-4 text-caption text-content-secondary">{tr('尚无规则')}</div> : q.data.rules.map((r) => {
            const errText = r.lastError || r.error, iv = decompose(r.everyMs), ivText = iv.unit === 'd' ? tr('每 {0} 天', iv.val) : iv.unit === 'h' ? tr('每 {0} 小时', iv.val) : tr('每 {0} 分钟', iv.val), needsReedit = !r.enabled && (Boolean(r.error) || !r.next)
            return (
              <div key={r.id} className="flex flex-col gap-2 px-4 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium text-content">{r.title}</span><div className="flex flex-wrap items-center gap-1.5">{r.kind === 'interval' || r.everyMs ? <Lozenge tone="info">{ivText}</Lozenge> : r.cron ? <code className="rounded-lozenge bg-subtle px-1.5 py-0.5 font-code text-caption">{r.cron}</code> : <Lozenge tone="neutral">{tr('只执行一次')}</Lozenge>}<Lozenge tone="neutral">{`${pName(r.project)} · ${modeLabel(r.mode)}`}</Lozenge><Lozenge tone={errText ? 'danger' : !r.enabled ? 'warning' : 'success'}>{errText ? tr('失败') : !r.enabled ? (r.next ? tr('已暂停') : tr('已结束')) : tr('下次执行 {0}', fmtDate(r.next!))}</Lozenge></div></div>
                <p className="m-0 text-ui text-content">{r.text}</p>
                {errText && <p className="m-0 text-caption text-status-danger-fg">{r.lastError ? tr('上次失败：{0}', r.lastError) : errText}</p>}
                {r.expiresAt && <div className="text-caption text-content-secondary tabular">{tr('到期 {0}', fmtDate(r.expiresAt))}</div>}
                <div className="flex flex-wrap items-center gap-1.5"><Button size="sm" onClick={() => openEditor(r)}>{tr('编辑')}</Button><Button size="sm" onClick={() => ask({ title: tr('立即执行'), desc: tr('立即提交一次这条消息？'), label: tr('立即执行'), run: () => execRule(r.id, 'run') })}>{tr('立即执行')}</Button>{needsReedit ? <Button size="sm" onClick={() => openEditor(r)}>{tr('恢复')}</Button> : <Button size="sm" onClick={() => void execRule(r.id, r.enabled ? 'pause' : 'resume')}>{r.enabled ? tr('暂停') : tr('恢复')}</Button>}<Button size="sm" variant="danger" onClick={() => ask({ title: tr('删除定时'), desc: tr('删除定时规则？已产生的记录将保留。'), label: tr('删除'), danger: true, run: () => execRule(r.id, 'delete') })}>{tr('删除')}</Button></div>
              </div>
            )
          })}
        </SettingsGroup>
        <SettingsGroup title={tr('执行记录')}>
          {q.data.fires.length === 0 ? <div className="px-4 py-4 text-caption text-content-secondary">—</div> : [...q.data.fires].reverse().map((fi) => <div key={fi.id} className="flex flex-col gap-1.5 px-4 py-3"><div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium text-content">{q.data.rules.find((r) => r.id === fi.rule)?.title || tr('已删除的定时')}</span><Lozenge tone={fireTone(fi.status)}>{trLabel(fi.status, fi.status)}</Lozenge></div><div className="text-caption text-content-secondary tabular">{fmtDate(fi.at)}</div>{fi.result && <p className="m-0 text-ui text-content">{fi.result}</p>}{fi.topic && <div><Button size="sm" onClick={() => navigateProject(fi.project, fi.topic, 'chat')}>{tr('打开记录')}</Button></div>}</div>)}
        </SettingsGroup>
      </>}
      <Dialog open={editOpen} onOpenChange={setEditOpen} title={editId ? tr('编辑定时') : tr('新建定时')} size="lg" error={saveErr} footer={<><Button disabled={saving} onClick={() => setEditOpen(false)}>{tr('取消')}</Button><Button variant="primary" disabled={saving || !f.title.trim() || !f.text.trim()} onClick={() => void saveRule()}>{tr('保存')}</Button></>}>
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={tr('项目')}><select disabled={Boolean(editId || project)} value={f.project} onChange={(e) => setF((p) => ({ ...p, project: e.target.value, work: '' }))} className={SELECT_CLS}>{activeProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
            <Field label={tr('名称')}><input value={f.title} onChange={(e) => setF((p) => ({ ...p, title: e.target.value }))} placeholder={tr('定时名称')} className={INPUT_CLS} /></Field>
            <Field label={tr('执行方式')}><select value={f.mode} onChange={(e) => setF((p) => ({ ...p, mode: e.target.value as Rule['mode'] }))} className={SELECT_CLS}><option value="independent">{tr('独立执行')}</option><option value="work">{tr('跟进工作')}</option><option value="conversation">{tr('接续原会话')}</option></select></Field>
            <Field label={tr('频率')}><select value={f.kind} onChange={(e) => setF((p) => ({ ...p, kind: e.target.value as typeof f.kind }))} className={SELECT_CLS}><option value="once">{tr('只执行一次')}</option><option value="interval">{tr('按间隔执行')}</option><option value="cron">{tr('定期执行')}</option></select></Field>
          </div>
          {f.mode !== 'independent' && (eligibleWorks.length > 0 ? <Field label={tr('工作')}><select value={f.work || eligibleWorks[0]!.id} onChange={(e) => setF((p) => ({ ...p, work: e.target.value }))} className={SELECT_CLS}>{eligibleWorks.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></Field> : <Callout tone="warning"><span>{tr('当前项目没有可用工作项。')}</span><Button size="sm" onClick={() => { setEditOpen(false); navigateProject(f.project, undefined, 'work') }}>{tr('前往创建工作')}</Button></Callout>)}
          <Field label={tr('消息')}><textarea rows={3} value={f.text} onChange={(e) => setF((p) => ({ ...p, text: e.target.value }))} className={TEXTAREA_CLS} /></Field>
          {f.kind === 'once' && <Field label={tr('执行时间')}><input type="datetime-local" value={f.when} onChange={(e) => setF((p) => ({ ...p, when: e.target.value }))} className={INPUT_CLS} /></Field>}
          {f.kind === 'interval' && <div className="grid grid-cols-2 gap-3"><Field label={tr('间隔时长')}><input type="number" min={1} value={f.intVal} onChange={(e) => setF((p) => ({ ...p, intVal: e.target.value }))} className={INPUT_CLS} /></Field><Field label={tr('间隔单位')}><select value={f.intUnit} onChange={(e) => setF((p) => ({ ...p, intUnit: e.target.value as 'm' | 'h' | 'd' }))} className={SELECT_CLS}><option value="m">{tr('分钟')}</option><option value="h">{tr('小时')}</option><option value="d">{tr('天')}</option></select></Field></div>}
          {f.kind === 'cron' && <div className="grid grid-cols-1 gap-3 sm:grid-cols-2"><Field label={tr('Cron 表达式')}><input value={f.cron} onChange={(e) => setF((p) => ({ ...p, cron: e.target.value }))} placeholder={tr('例如 0 9 * * 1-5')} className={INPUT_CLS} /></Field><Field label={tr('时区')}><input value={f.tz} onChange={(e) => setF((p) => ({ ...p, tz: e.target.value }))} className={INPUT_CLS} /></Field></div>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2"><Field label={tr('过期时间（可选）')}><input type="datetime-local" value={f.expires} onChange={(e) => setF((p) => ({ ...p, expires: e.target.value }))} className={INPUT_CLS} /></Field><Field label={tr('错过执行时间时')}><select value={f.missed} onChange={(e) => setF((p) => ({ ...p, missed: e.target.value as 'once' | 'skip' }))} className={SELECT_CLS}><option value="once">{tr('补执行一次')}</option><option value="skip">{tr('跳过')}</option></select></Field></div>
          <div className="rounded-card border border-border-subtle bg-subtle px-3 py-2 text-caption"><div className="font-medium text-content-secondary">{tr('未来 3 次执行预览')}</div>{runErr ? <div className="mt-1 text-status-danger-fg">{runErr}</div> : runs === null ? <div className="mt-1 text-content-tertiary">{tr('选择执行时间后可预览。')}</div> : runs.length === 0 ? <div className="mt-1 text-content-tertiary">{tr('所选时间已过，不会触发执行。')}</div> : runs.map((t, i) => <div key={t} className="mt-0.5 text-content tabular">{`${i + 1}. ${fmtDate(t)}`}</div>)}</div>
        </div>
      </Dialog>
      {confirmDialog}
    </div>
  )
}
