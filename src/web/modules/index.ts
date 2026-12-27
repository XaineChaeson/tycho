import './modules.css'
import type { Context, Entry, Topic } from '../../contracts/api.ts'
import type { ActionCard } from '../../modules/action-cards.ts'
import type { DiffEntry } from '../../modules/proposals.ts'
import type { Fire, IncomingHandoff, MailMessage, Rule, Work } from '../../modules/work.ts'
import { fmtDate, tr, trLabel } from '../i18n.ts'
import { question } from '../question.ts'
import { button, confirmModal, el, errorState, field, idChip, input, isImeEvent, loadingState, lozenge, modal, modalActions, pageHeader, select, type StatusTone } from '../ui.ts'
import { mount as connections } from './connections.ts'
import { mount as manage } from './manage.ts'
import { mountOperations } from './operations.ts'
import { mountSkills } from './skills.ts'
import { mount as wiki } from './wiki.ts'

type ProposalItem = { id: string; project: string; actor: string; at: number; state: string; action: string; title: string; reason: string; params: Record<string, unknown>; page?: string; diff?: DiffEntry[]; reversible?: boolean }
type ContinuityPreview = { text: string; chars?: number; budget?: number; truncated?: boolean; sent?: { kind: string; label: string; chars: number; included: boolean; truncated?: boolean }[]; onDemand?: { kind: string; count: number; label: string }[]; receipted?: { id?: string; state?: string }[] }

function stateLabel(key: string) {
  const map: Record<string, string> = {
    open: tr('未接手'), active: tr('进行中'), done: tr('已完成'), cancelled: tr('已取消'), paused: tr('已暂停'),
    completed: tr('已完成'), delivered: tr('已投递'), failed: tr('失败'), unconfirmed: tr('未确认'), skipped: tr('已跳过'),
    pending: tr('排队中'), start: tr('执行中'), ack: tr('已收到'), queued: tr('已入队'), in_progress: tr('处理中'),
  }
  return map[key] ?? key
}
function stateTone(key: string): StatusTone {
  if (['done', 'completed', 'delivered', 'ack'].includes(key)) return 'success'
  if (['active', 'start', 'in_progress', 'pending', 'queued'].includes(key)) return 'info'
  if (['paused', 'unconfirmed', 'skipped'].includes(key)) return 'warning'
  return ['failed', 'cancelled'].includes(key) ? 'danger' : 'neutral'
}
const modeLabels = (): Record<string, string> => ({ independent: tr('独立执行'), work: tr('跟进工作'), conversation: tr('接续原会话') })
const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
const area = (value = '') => { const e = el('textarea'); e.rows = 4; e.value = value; e.required = true; return e }
function decomposeInterval(ms?: number): { value: number; unit: 'm' | 'h' | 'd' } {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return { value: 60, unit: 'm' }
  if (ms % 86_400_000 === 0) return { value: ms / 86_400_000, unit: 'd' }
  if (ms % 3_600_000 === 0) return { value: ms / 3_600_000, unit: 'h' }
  return { value: Math.max(1, Math.round(ms / 60_000)), unit: 'm' }
}
function formatInterval(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return ''
  const { value, unit } = decomposeInterval(ms)
  return unit === 'd' ? tr('每 {0} 天', value) : unit === 'h' ? tr('每 {0} 小时', value) : tr('每 {0} 分钟', value)
}
const bar = (...items: (HTMLElement | false | null | undefined)[]) => el('div', 'row wrap', ...items)
const title = (s: string) => el('h3', 'grow', s)
const hint = (s: string) => el('small', 'muted tabular', s)
const line = (...children: (string | Node | undefined | null | false)[]) => el('article', 'stack record', ...children)
const cardTab = (page: string) => (page === 'accounts' ? 'machines' : page === 'security' || page === 'maintenance' ? 'system' : page)

function renderDiff(diff: DiffEntry[] | undefined, fallbackParams: Record<string, unknown>) {
  if (!diff?.length) return el('pre', 'code-block', JSON.stringify(fallbackParams, null, 2))
  const box = el('div', 'diff-view')
  for (const d of diff) {
    const cls = d.op === 'add' ? 'diff-add' : d.op === 'remove' ? 'diff-del' : 'diff-mod'
    const prefix = d.op === 'add' ? '+ ' : d.op === 'remove' ? '- ' : '~ '
    box.append(el('div', 'diff-row ' + cls, d.op === 'replace' ? `${prefix}${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}` : `${prefix}${d.path}: ${JSON.stringify(d.op === 'add' ? d.after : d.before)}`))
  }
  return box
}

export type ModuleHandle = { dispose: () => void; update?: () => void }

export function mount(root: HTMLElement, view: string, ctx: Context): ModuleHandle {
  if (view === 'connections') return connections(root, view, ctx)
  if (view === 'knowledge') {
    let tab: 'skills' | 'wiki' = 'skills'
    const shell = el('div', 'knowledge-shell'), navBar = el('div', 'knowledge-nav'), skillsSlot = el('div'), wikiSlot = el('div')
    navBar.setAttribute('role', 'tablist'); wikiSlot.hidden = true
    const skillsTab = button(tr('个人技能'), () => { tab = 'skills'; syncTabs() }, undefined, 'on')
    const wikiTab = button(tr('Git 知识库'), () => { tab = 'wiki'; syncTabs() })
    skillsTab.setAttribute('role', 'tab'); wikiTab.setAttribute('role', 'tab')
    const syncTabs = () => {
      skillsTab.classList.toggle('on', tab === 'skills'); wikiTab.classList.toggle('on', tab === 'wiki')
      skillsTab.setAttribute('aria-selected', String(tab === 'skills')); wikiTab.setAttribute('aria-selected', String(tab === 'wiki'))
      skillsSlot.hidden = tab !== 'skills'; wikiSlot.hidden = tab !== 'wiki'
    }
    navBar.append(skillsTab, wikiTab); shell.append(navBar, skillsSlot, wikiSlot); root.replaceChildren(shell)
    const s = mountSkills(skillsSlot, ctx), w = wiki(wikiSlot, view, ctx); syncTabs()
    return { dispose: () => { w.dispose(); s.dispose(); shell.remove() }, update: () => { s.update(); w.update() } }
  }
  if (view === 'wiki') return wiki(root, view, ctx)
  if (['settings', 'system', 'files', 'machines'].includes(view)) return manage(root, view, ctx)

  let dead = false, rev = 0, loaded = false
  const openWorkNotes = new Set<string>(), scope = ctx.project?.id
  const query = scope && !['schedules', 'overview', 'search', 'inbox'].includes(view) ? '?project=' + encodeURIComponent(scope) : ''
  const activeProjectIds = () => new Set(ctx.state.projects.filter((p) => !p.archived).map((p) => p.id))
  const projectName = (id: string) => ctx.state.projects.find((p) => p.id === id)?.name || tr('已归档')
  const jump = (topic: Topic) => ctx.navigate(topic.project, topic.id)
  const getThreads = () => ctx.state.topics.filter((t) => t.project === scope && !t.archived)
  const api = ctx.api
  const panel = el('section', 'module-page stack'); root.replaceChildren(panel)
  const opsHost = view === 'inbox' ? el('div', 'stack') : undefined
  const opsHandle = opsHost ? mountOperations(opsHost, ctx) : undefined
  const asyncView = ['overview', 'inbox', 'schedule', 'schedules', 'work'].includes(view)
  const initialHeader = () => {
    if (view === 'overview') return pageHeader(tr('工作概览'))
    if (view === 'inbox') return pageHeader(tr('收件箱'))
    if (view === 'schedule' || view === 'schedules') return pageHeader(tr('定时'))
    return pageHeader(tr('工作记录'))
  }
  if (asyncView) panel.replaceChildren(initialHeader(), loadingState())

  function run(label: string, task: () => unknown, tone: 'default' | 'primary' | 'danger' = 'default') {
    const cls = tone === 'primary' ? 'btn primary' : tone === 'danger' ? 'btn danger' : 'btn'
    const b = button(label, async () => {
      b.disabled = true
      try { await task() } catch (e) { ctx.notice(e instanceof Error ? e.message : String(e)) } finally { b.disabled = false }
    }, undefined, cls)
    return b
  }
  function editor(name: string, fields: (HTMLElement | false | null | undefined)[], save: () => Promise<unknown>, submitLabel = tr('保存')) {
    const submit = el('button', 'btn primary', submitLabel); submit.type = 'submit'
    const form = el('form', 'form', ...fields, modalActions(submit, button(tr('取消'), () => dialog.close(), undefined, 'btn')))
    const dialog = modal(name, form)
    form.onsubmit = async (e) => {
      e.preventDefault(); submit.disabled = true
      try { await save(); dialog.close(); await reload() } catch (ex) { ctx.notice(ex instanceof Error ? ex.message : String(ex)) } finally { submit.disabled = false }
    }
    return dialog
  }

  function workView(works: Work[]) {
    const threads = getThreads()
    function create() {
      const name = input('', tr('工作名称'), true), text = area()
      const topic = select([['', tr('暂不关联')], ...getThreads().map((t) => [t.id, t.name] as [string, string])], ctx.topic?.id)
      editor(tr('记录工作'), [field(tr('名称'), name), field(tr('原始要求'), text), field(tr('关联话题'), topic), hint(tr('创建记录不会启动模型。'))],
        () => api('/api/work', { action: 'create', name: name.value.trim(), text: text.value, project: scope, topic: topic.value || undefined }))
    }
    const cards = [...works].sort((a, b) => b.at - a.at).map((w) => {
      const update = (action: string, extra = {}) => api('/api/work', { project: w.project, id: w.id, action, version: w.version, ...extra })
      const modify = (action: string) => async () => { await update(action); await reload() }
      const add = (label: string, action: string, ref?: string, content?: string) => { const text = area(content); editor(label, [field(tr('内容'), text)], () => update(action, { text: text.value, ref })) }
      const history = el('details', 'stack', el('summary', '', tr('{0} 条原文和进度', w.notes.length)))
      history.open = openWorkNotes.has(w.id); history.ontoggle = () => { if (history.open) openWorkNotes.add(w.id); else openWorkNotes.delete(w.id) }
      const retired = new Set(w.notes.map((n) => n.ref))
      for (const n of w.notes) {
        const valid = !retired.has(n.id)
        history.append(line(hint(`${fmtDate(n.at)} · ${n.by}${valid ? '' : ' · ' + tr('已失效')}`), el('p', valid ? '' : 'muted', n.text),
          valid && ['request', 'revision'].includes(n.kind) && bar(run(tr('更正'), () => add(tr('更正要求'), 'revision', n.id, n.text)),
            button(tr('撤回'), () => confirmModal(tr('撤回要求'), tr('撤回这条要求？历史记录将保留。'), tr('撤回'), async () => { await update('withdraw', { ref: n.id }); await reload() }, { danger: true }), undefined, 'btn danger'))))
      }
      const workTopic = threads.find((t) => t.id === w.topic), done = w.state === 'done' || w.state === 'cancelled', actions = bar()
      if (workTopic) actions.append(run(tr('打开话题'), () => jump(workTopic), 'primary'))
      const bindBtn = button(tr('关联话题'), () => {
        const opts: [string, string][] = [...(w.topic ? ([['', tr('解除关联话题')]] as [string, string][]) : []), ...getThreads().map((t) => [t.id, t.name] as [string, string])]
        const topicSel = select(opts, w.topic ?? '')
        editor(tr('关联已有话题'), [field(tr('话题'), topicSel)], () => topicSel.value ? update('bind', { topic: topicSel.value }) : update('unbind'))
      }, undefined, 'btn')
      if (!threads.length && !w.topic) { bindBtn.disabled = true; bindBtn.title = tr('请先创建对话') }
      actions.append(bindBtn)
      if (w.topic) actions.append(run(tr('解除关联话题'), modify('unbind')))
      actions.append(button(tr('重命名'), () => {
        const nameInput = input(w.name, tr('工作名称'), true)
        editor(tr('重命名工作'), [field(tr('名称'), nameInput)], () => { if (!nameInput.value.trim()) throw new Error(tr('名称不能为空')); return update('rename', { name: nameInput.value.trim() }) })
      }, undefined, 'btn'))
      if (w.state === 'open') actions.append(run(tr('接手'), modify('claim')))
      if (w.holder) actions.append(run(tr('交还'), modify('release')), button(tr('强制回收'), () => confirmModal(tr('确认强制回收接手权'), tr('强制释放「{0}」的当前接手租约？仅在原接手方失联时使用。', w.name), tr('强制回收'), async () => { await update('forceRecover'); await reload() }, { danger: true }), undefined, 'btn danger'))
      if (done || w.state === 'paused') actions.append(run(tr('恢复'), modify('resume')))
      else actions.append(run(tr('暂停'), modify('pause')), run(tr('补充'), () => add(tr('补充要求'), 'request')), run(tr('记录进度'), () => add(tr('记录进度'), 'progress')),
        run(tr('报告'), () => add(tr('记录报告'), 'report')), run(tr('完成'), modify('complete'), 'primary'),
        button(tr('取消工作'), () => confirmModal(tr('确认取消工作'), tr('取消「{0}」？历史记录将保留，可随时恢复。', w.name), tr('取消工作'), async () => { await update('cancel'); await reload() }, { danger: true }), undefined, 'btn danger'))
      const metaFields = [
        w.scope && el('div', 'kv-item', el('small', '', tr('范围')), el('span', '', w.scope)),
        w.acceptance && el('div', 'kv-item', el('small', '', tr('验收标准')), el('span', '', w.acceptance)),
        w.verdict && el('div', 'kv-item', el('small', '', tr('结论')), el('span', '', w.verdict)),
      ].filter((x): x is HTMLDivElement => Boolean(x))
      return el('section', 'module-card', bar(title(w.name), w.holder ? lozenge(`${tr('负责人')}: ${w.holder}`, 'info') : null, lozenge(stateLabel(w.state), stateTone(w.state))),
        metaFields.length ? el('div', 'kv-grid', ...metaFields) : null, history, actions)
    })
    const rows = threads.map((t) => {
      const previous = threads.find((x) => x.id === t.from)
      return line(bar(title(t.name), run(tr('查看对话'), () => jump(t))),
        el('div', 'meta-row', el('span', '', t.driver), t.thread ? idChip(t.thread) : lozenge(tr('尚未绑定'), 'neutral'), el('code', '', t.cwd)),
        previous && bar(run(tr('返回原话题'), () => jump(previous)), run(tr('预览交接内容'), async () => {
          const preview = await api<ContinuityPreview>('/api/continuity?topic=' + encodeURIComponent(t.id))
          const text = area(preview.text); text.rows = 14
          const warnings: HTMLElement[] = []
          if (preview.truncated) warnings.push(el('p', 'module-callout warning', tr('上下文已截断')))
          if ((preview.receipted ?? []).some((r) => r.state === 'unconfirmed' || r.state === 'failed')) warnings.push(el('p', 'module-callout warning', tr('存在未确认回执')))
          if (preview.onDemand?.length) warnings.push(el('p', 'module-callout', preview.onDemand.map((o) => o.label).join(' · ')))
          const win = modal(tr('交接到「{0}」', t.name), ...warnings, hint(tr('可编辑。确认后只发送到当前话题。')), text,
            modalActions(run(tr('发送交接内容'), async () => { await api('/api/send', { topic: t.id, id: crypto.randomUUID(), text: text.value, revision: t.revision ?? 0 }); win.close(); jump(t) }, 'primary'), button(tr('取消'), () => win.close(), undefined, 'btn')))
          win.classList.add('wiki-modal')
        })))
    })
    return [pageHeader(tr('工作记录'), { actions: [run(tr('新建工作'), create, 'primary')] }), ...cards, ...(!cards.length ? [el('section', 'module-card', hint(tr('尚无工作记录')))] : []), el('section', 'module-card', el('h2', '', tr('原生会话')), ...rows)]
  }

  function schedules(rules: Rule[], fires: Fire[], works: Work[]) {
    const modes = modeLabels()
    function edit(r?: Rule) {
      const project = select(ctx.state.projects.filter((p) => !p.archived).map((p) => [p.id, p.name]), r?.project || scope); project.disabled = !!r || !!query
      const name = input(r?.title, tr('定时名称'), true), text = area(r?.text), mode = select(Object.entries(modes), r?.mode)
      const work = select([]), emptyWorkNote = el('div', 'module-callout warning'), linked = el('div', 'stack', field(tr('工作'), work), emptyWorkNote)
      const repeat = select([['once', tr('只执行一次')], ['interval', tr('按间隔执行')], ['cron', tr('定期执行')]], r?.kind ?? (r?.cron ? 'cron' : r?.everyMs ? 'interval' : 'once'))
      const when = input(local(r?.next || Date.now() + 3_600_000)); when.type = 'datetime-local'
      const cron = input(r?.cron, tr('例如 0 9 * * 1-5')), zone = input(r?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone)
      const initInt = decomposeInterval(r?.everyMs)
      const intervalVal = input(String(initInt.value), '60'); intervalVal.type = 'number'; intervalVal.min = '1'
      const intervalUnit = select([['m', tr('分钟')], ['h', tr('小时')], ['d', tr('天')]], initInt.unit)
      const expires = input(r?.expiresAt ? local(r.expiresAt) : ''); expires.type = 'datetime-local'
      const missed = select([['once', tr('补执行一次')], ['skip', tr('跳过')]], r?.missed)
      const one = field(tr('执行时间'), when)
      const intervalBox = el('div', 'interval-row', field(tr('间隔时长'), intervalVal), field(tr('间隔单位'), intervalUnit))
      const many = el('div', 'stack', field(tr('Cron 表达式'), cron), field(tr('时区'), zone))
      const previewList = el('div', 'stack')
      let previewRev = 0, previewTimer = 0, dialogRef: HTMLDialogElement | undefined
      const computeEveryMs = () => {
        const n = Number(intervalVal.value)
        return !Number.isFinite(n) || n <= 0 ? NaN : Math.round(n) * (intervalUnit.value === 'd' ? 86_400_000 : intervalUnit.value === 'h' ? 3_600_000 : 60_000)
      }
      const loadPreview = async () => {
        clearTimeout(previewTimer); const ticket = ++previewRev, kind = repeat.value as 'once' | 'interval' | 'cron'
        const expTs = expires.value ? new Date(expires.value).getTime() : undefined
        let payload: Record<string, unknown>
        if (kind === 'cron') {
          if (!cron.value.trim()) { previewList.replaceChildren(hint(tr('输入 Cron 表达式后可预览未来 3 次执行时间。'))); return }
          payload = { kind: 'cron', cron: cron.value.trim(), tz: zone.value.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone, ...(expTs && Number.isFinite(expTs) ? { expiresAt: expTs } : {}), count: 3 }
        } else if (kind === 'interval') {
          const everyMs = computeEveryMs()
          if (!Number.isFinite(everyMs) || everyMs < 1000) { previewList.replaceChildren(hint(tr('选择执行时间后可预览。'))); return }
          payload = { kind: 'interval', everyMs, ...(expTs && Number.isFinite(expTs) ? { expiresAt: expTs } : {}), count: 3 }
        } else {
          const ts = when.value ? new Date(when.value).getTime() : NaN
          if (!Number.isFinite(ts)) { previewList.replaceChildren(hint(tr('选择执行时间后可预览。'))); return }
          payload = { kind: 'once', next: ts, ...(expTs && Number.isFinite(expTs) ? { expiresAt: expTs } : {}), count: 3 }
        }
        try {
          const res = await api<{ runs: number[] }>('/api/schedule/preview', payload)
          if (dead || ticket !== previewRev) return
          const runs = res?.runs ?? []
          previewList.replaceChildren(...(runs.length ? runs.map((t, i) => el('small', 'tabular', `${i + 1}. ${fmtDate(t)}`)) : [hint(tr('所选时间已过，不会触发执行。'))]))
        } catch (e) { if (!dead && ticket === previewRev) previewList.replaceChildren(el('small', 'error', e instanceof Error ? e.message : String(e))) }
      }
      const schedulePreview = () => { clearTimeout(previewTimer); previewTimer = window.setTimeout(() => { if (previewBox.isConnected) void loadPreview() }, 200) }
      const previewBox = el('div', 'schedule-preview stack', bar(el('small', 'grow muted', tr('未来 3 次执行预览')), button(tr('预览执行时间'), () => void loadPreview(), undefined, 'btn')), previewList)
      function update() {
        linked.hidden = mode.value === 'independent'; work.required = !linked.hidden
        const choices = works.filter((w) => w.project === project.value && ['open', 'active'].includes(w.state) && (mode.value !== 'conversation' || w.topic))
        work.replaceChildren(...choices.map((w) => new Option(w.name, w.id, false, r?.work === w.id)))
        emptyWorkNote.hidden = linked.hidden || choices.length > 0
        if (!emptyWorkNote.hidden) emptyWorkNote.replaceChildren(el('span', 'grow', tr('当前项目没有可用工作项。')), button(tr('前往创建工作'), () => { dialogRef?.close(); ctx.navigate(project.value, undefined, 'work') }, undefined, 'btn'))
        one.hidden = repeat.value !== 'once'; intervalBox.hidden = repeat.value !== 'interval'; many.hidden = repeat.value !== 'cron'
        void loadPreview()
      }
      mode.onchange = project.onchange = repeat.onchange = update
      when.onchange = when.oninput = expires.onchange = intervalUnit.onchange = () => void loadPreview()
      cron.oninput = zone.oninput = intervalVal.oninput = schedulePreview; update()
      dialogRef = editor(r ? tr('编辑定时') : tr('新建定时'), [
        field(tr('项目'), project), field(tr('名称'), name), field(tr('执行方式'), mode), linked, field(tr('消息'), text),
        field(tr('频率'), repeat), one, intervalBox, many, field(tr('过期时间（可选）'), expires), previewBox, field(tr('错过执行时间时'), missed),
      ], () => {
        const kind = repeat.value as 'once' | 'interval' | 'cron', expTs = expires.value ? new Date(expires.value).getTime() : null
        return api('/api/schedule', {
          title: name.value.trim(), id: r?.id, project: project.value, work: mode.value === 'independent' ? undefined : work.value,
          mode: mode.value, kind, next: kind === 'once' && when.value ? new Date(when.value).getTime() : undefined,
          everyMs: kind === 'interval' ? computeEveryMs() : undefined, tz: zone.value.trim(), cron: kind === 'cron' ? cron.value.trim() : undefined,
          expiresAt: expTs && Number.isFinite(expTs) ? expTs : null, missed: missed.value, text: text.value,
        })
      })
    }
    const rows = rules.map((r) => {
      const exec = (action: string) => async () => { await api('/api/schedule', { id: r.id, action }); await reload() }
      const errText = r.lastError || r.error, needsReedit = !r.enabled && (Boolean(r.error) || !r.next)
      const scheduleTag = r.kind === 'interval' || r.everyMs ? lozenge(formatInterval(r.everyMs), 'info') : r.cron ? el('code', '', r.cron) : lozenge(tr('只执行一次'), 'neutral')
      const statusBadge = errText ? lozenge(tr('失败'), 'danger') : !r.enabled ? lozenge(r.next ? tr('已暂停') : tr('已结束'), 'warning') : lozenge(tr('下次执行 {0}', fmtDate(r.next!)), 'success')
      return line(bar(title(r.title), scheduleTag, lozenge(`${projectName(r.project)} · ${modes[r.mode] ?? r.mode}`, 'neutral'), statusBadge),
        el('p', '', r.text), errText ? el('p', 'error', r.lastError ? tr('上次失败：{0}', r.lastError) : errText) : null,
        r.expiresAt ? hint(tr('到期 {0}', fmtDate(r.expiresAt))) : null,
        bar(run(tr('编辑'), () => edit(r)), button(tr('立即执行'), () => confirmModal(tr('立即执行'), tr('立即提交一次这条消息？'), tr('立即执行'), exec('run')), undefined, 'btn'),
          needsReedit ? button(tr('恢复'), () => edit(r), undefined, 'btn') : run(r.enabled ? tr('暂停') : tr('恢复'), exec(r.enabled ? 'pause' : 'resume')),
          button(tr('删除'), () => confirmModal(tr('删除定时'), tr('删除定时规则？已产生的记录将保留。'), tr('删除'), exec('delete'), { danger: true }), undefined, 'btn danger')))
    })
    const history = [...fires].reverse().map((f) => line(
      bar(title(rules.find((r) => r.id === f.rule)?.title || tr('已删除的定时')), lozenge(stateLabel(f.status), stateTone(f.status))),
      hint(fmtDate(f.at)), f.result && el('p', '', f.result), !!f.topic && bar(run(tr('打开记录'), () => ctx.navigate(f.project, f.topic)))))
    return [pageHeader(tr('定时'), { actions: [run(tr('新建定时'), () => edit(), 'primary')] }),
      el('section', 'module-card', ...(rows.length ? rows : [hint(tr('尚无规则'))])),
      el('section', 'module-card', el('h2', '', tr('执行记录')), ...history)]
  }

  const searchOut = view === 'search' ? el('div', 'stack') : undefined
  const searchTerm = view === 'search' ? input('', tr('输入关键词搜索项目、对话、工作与消息…')) : undefined
  searchTerm?.setAttribute('aria-label', tr('搜索对话'))
  const searchProject = view === 'search' ? select([]) : undefined
  let searchQueryId = 0, searchMounted = false
  const syncSearchProjects = () => {
    if (!searchProject) return
    const cur = searchProject.value
    searchProject.replaceChildren(new Option(tr('全部项目'), '', false, cur === ''), ...ctx.state.projects.filter((p) => !p.archived).map((p) => new Option(p.name, p.id, false, p.id === cur)))
    searchProject.setAttribute('aria-label', tr('筛选项目'))
  }
  const runSearch = async () => {
    if (!searchOut || !searchTerm) return
    const q = searchTerm.value.trim(), filterProj = searchProject?.value || ''
    if (!q) { searchOut.replaceChildren(el('section', 'module-card', hint(tr('输入关键词搜索项目、对话、工作与消息…')))); return }
    const id = ++searchQueryId, lower = q.toLowerCase(), activeIds = activeProjectIds()
    searchOut.replaceChildren(loadingState())
    let hits: Entry[], allWorks: Work[]
    try {
      [hits, allWorks] = await Promise.all([api<Entry[]>('/api/search?q=' + encodeURIComponent(q)), api<Work[]>('/api/work' + (filterProj ? '?project=' + encodeURIComponent(filterProj) : '')).catch(() => [] as Work[])])
    } catch (err) {
      if (!dead && id === searchQueryId) searchOut.replaceChildren(errorState(err, () => void runSearch()))
      return
    }
    if (dead || id !== searchQueryId) return
    const sections: HTMLElement[] = []
    const matchedProjects = ctx.state.projects.filter((p) => !p.archived && (!filterProj || p.id === filterProj) && `${p.name} ${p.note ?? ''} ${p.group ?? ''}`.toLowerCase().includes(lower))
    if (matchedProjects.length) sections.push(el('section', 'module-card', el('h2', '', tr('匹配项目')), ...matchedProjects.slice(0, 10).map((p) => line(bar(title(p.name), run(tr('查看项目'), () => ctx.navigate(p.id))), p.note ? hint(p.note.slice(0, 120)) : null))))
    const matchedTopics = ctx.state.topics.filter((t) => !t.archived && activeIds.has(t.project) && (!filterProj || t.project === filterProj) && `${t.name} ${t.cwd} ${t.driver}`.toLowerCase().includes(lower))
    if (matchedTopics.length) sections.push(el('section', 'module-card', el('h2', '', tr('匹配对话')), ...matchedTopics.slice(0, 15).map((t) => line(bar(title(t.name), run(tr('打开对话'), () => jump(t))), hint(`${projectName(t.project)} · ${fmtDate(t.updated)}`)))))
    const matchedWorks = allWorks.filter((w) => activeIds.has(w.project) && (!filterProj || w.project === filterProj) && `${w.name} ${w.scope ?? ''} ${w.notes.map((n) => n.text).join(' ')}`.toLowerCase().includes(lower))
    if (matchedWorks.length) sections.push(el('section', 'module-card', el('h2', '', tr('匹配工作')), ...matchedWorks.slice(0, 15).map((w) => line(bar(title(w.name), lozenge(stateLabel(w.state), stateTone(w.state)), run(tr('查看工作'), () => ctx.navigate(w.project, w.topic, 'work'))), hint(projectName(w.project))))))
    const visibleHits = hits.filter((e) => { const t = ctx.state.topics.find((x) => x.id === e.topic); return Boolean(t && !t.archived && activeIds.has(t.project) && (!filterProj || t.project === filterProj)) })
    if (visibleHits.length) sections.push(el('section', 'module-card', el('h2', '', tr('匹配消息')), ...visibleHits.map((e) => { const topic = ctx.state.topics.find((t) => t.id === e.topic); return line(hint((topic ? projectName(topic.project) + ' · ' + topic.name : '') + ' · ' + fmtDate(e.time)), el('p', '', e.text || tr('等待处理')), topic && bar(run(tr('打开对话'), () => jump(topic)))) })))
    searchOut.replaceChildren(...(sections.length ? sections : [el('section', 'module-card', hint(tr('未找到匹配结果')))]))
  }

  async function reload(showLoading = false) {
    const token = ++rev; let rows: HTMLElement[] = []
    if (showLoading && !loaded && asyncView) panel.replaceChildren(initialHeader(), loadingState())
    try {
    if (view === 'work') rows = workView(await api('/api/work' + query))
    else if (view === 'schedule' || view === 'schedules') {
      const [{ rules, fires }, works] = await Promise.all([api('/api/schedule' + query), api('/api/work' + query)])
      rows = schedules(rules, fires, works)
    } else if (view === 'overview') {
      const works = await api<Work[]>('/api/work'), s = ctx.state, activeIds = activeProjectIds()
      const activeWorks = works.filter((w) => activeIds.has(w.project) && !['done', 'cancelled'].includes(w.state))
      const onlineCount = s.nodes.filter((m) => m.online).length
      const allActiveTopics = s.topics.filter((t) => !t.archived && activeIds.has(t.project)).sort((a, b) => b.updated - a.updated)
      const shownTopics = allActiveTopics.slice(0, 25)
      rows = [
        pageHeader(tr('工作概览'), { subtitle: tr('{0} 项未完成 · {1} 台在线 · {2} 个项目', activeWorks.length, onlineCount, activeIds.size) }),
        el('div', 'kpi-strip',
          el('div', 'kpi-tile', el('span', 'kpi-label', tr('未完成工作')), el('span', 'kpi-value', String(activeWorks.length))),
          el('div', 'kpi-tile', el('span', 'kpi-label', tr('在线机器')), el('span', 'kpi-value', `${onlineCount} / ${s.nodes.length}`)),
          el('div', 'kpi-tile', el('span', 'kpi-label', tr('活跃项目')), el('span', 'kpi-value', String(activeIds.size))),
          el('div', 'kpi-tile', el('span', 'kpi-label', tr('最近对话')), el('span', 'kpi-value', String(allActiveTopics.length)))),
        el('section', 'module-card', el('h2', '', tr('工作记录')), ...(activeWorks.length ? activeWorks.map((w) => line(bar(title(w.name), lozenge(stateLabel(w.state), stateTone(w.state)), run(tr('查看工作'), () => ctx.navigate(w.project, w.topic, 'work'))), hint(projectName(w.project)))) : [hint(tr('尚无工作记录'))])),
        el('section', 'module-card', bar(el('h2', 'grow', tr('最近对话')), allActiveTopics.length > shownTopics.length ? hint(`${shownTopics.length} / ${allActiveTopics.length}`) : null),
          ...(shownTopics.length ? shownTopics.map((t) => line(bar(title(t.name), run(tr('继续'), () => jump(t))), hint(`${projectName(t.project)} · ${fmtDate(t.updated)}`))) : [hint(tr('暂无对话'))])),
      ]
    } else if (view === 'search') {
      syncSearchProjects()
      if (!searchMounted && searchTerm && searchOut && searchProject) {
        searchMounted = true
        searchTerm.onkeydown = (e) => { if (e.key === 'Enter' && !isImeEvent(e)) void runSearch().catch(ctx.notice) }
        searchProject.onchange = () => { if (searchTerm.value.trim()) void runSearch().catch(ctx.notice) }
        panel.replaceChildren(pageHeader(tr('搜索')), el('div', 'search-bar', searchTerm, searchProject, run(tr('搜索'), runSearch, 'primary')), searchOut)
        searchOut.replaceChildren(el('section', 'module-card', hint(tr('输入关键词搜索项目、对话、工作与消息…'))))
        setTimeout(() => searchTerm.focus(), 10)
      } else if (searchTerm?.value.trim()) await runSearch()
      return
    } else if (view === 'inbox') {
      const [hits, propRes, cardRes, handoffs, mailList] = await Promise.all([
        api<Entry[]>('/api/inbox'),
        api<{ items: ProposalItem[]; mail: MailMessage[] }>('/api/proposals?all=1').catch(() => ({ items: [] as ProposalItem[], mail: [] as MailMessage[] })),
        api<{ items: ActionCard[] }>('/api/action-cards').catch(() => ({ items: [] as ActionCard[] })),
        api<IncomingHandoff[]>('/api/handoffs').catch(() => [] as IncomingHandoff[]),
        api<MailMessage[]>('/api/mail').catch(() => null),
      ])
      rows = [
        pageHeader(tr('收件箱')),
        el('section', 'module-card', el('h2', '', tr('原生会话请求')), ...(hits.length ? hits.map((e) => {
          const topic = ctx.state.topics.find((t) => t.id === e.topic)
          return line(bar(hint((topic ? projectName(topic.project) + ' · ' + topic.name : '') + ' · ' + fmtDate(e.time)), topic && run(tr('打开对话'), () => jump(topic))), question(ctx, e))
        }) : [hint(tr('暂无待处理请求'))])),
      ]
      const openCards = cardRes.items.filter((c) => c.status === 'open' || c.status === 'in_progress')
      if (openCards.length) {
        const sec = el('section', 'module-card', el('h2', '', tr('安全操作卡')))
        for (const card of openCards) {
          const acts = card.status === 'open'
            ? bar(run(tr('开始处理'), async () => { await api('/api/action-card/start', { id: card.id }); await reload() }, 'primary'), run(tr('取消'), async () => { await api('/api/action-card/cancel', { id: card.id }); await reload() }, 'danger'))
            : bar(run(tr('打开设置页'), () => ctx.navigate(card.project || ctx.project?.id || '', undefined, cardTab(card.page))),
                run(tr('标记完成'), () => { const note = input('', tr('完成回执说明（可选）')); editor(tr('标记完成'), [field(tr('完成回执说明（可选）'), note)], () => api('/api/action-card/complete', { id: card.id, summary: note.value.trim() || undefined }), tr('标记完成')) }, 'primary'),
                run(tr('取消'), async () => { await api('/api/action-card/cancel', { id: card.id }); await reload() }, 'danger'))
          sec.append(line(bar(title(`${card.project ? projectName(card.project) : tr('全局')} · ${trLabel(card.kind, card.title)}`), lozenge(card.status === 'in_progress' ? tr('处理中') : tr('待开始'), card.status === 'in_progress' ? 'info' : 'warning')),
            hint(`${card.actor} · ${fmtDate(card.createdAt)} · ${tr('到期时间 ')}${fmtDate(card.expiresAt)}`), el('p', '', card.reason),
            Object.keys(card.params || {}).length > 0 && el('pre', 'code-block', JSON.stringify(card.params, null, 2)), acts))
        }
        rows.push(sec)
      }
      const pendingProps = propRes.items.filter((q) => q.state === 'pending')
      if (pendingProps.length) {
        const sec = el('section', 'module-card', el('h2', '', tr('配置提议')))
        for (const q of pendingProps) {
          const decide = async (decision: 'reject' | 'apply') => { await api('/api/proposals', { id: q.id, decision }); await reload() }
          sec.append(line(title(`${projectName(q.project)} · ${trLabel(q.action, q.title)}`), hint(`${q.actor} · ${fmtDate(q.at)}`), el('p', '', q.reason),
            !q.page && renderDiff(q.diff, q.params), bar(run(tr('拒绝'), () => decide('reject'), 'danger'), q.page ? run(tr('前往设置'), () => ctx.navigate(q.project, undefined, cardTab(q.page!)), 'primary') : run(tr('确认应用'), () => decide('apply'), 'primary'))))
        }
        rows.push(sec)
      }
      const appliedProps = propRes.items.filter((q) => q.state === 'applied' && q.reversible).slice(0, 10)
      if (appliedProps.length) {
        const sec = el('section', 'module-card', el('h2', '', tr('已应用提议')))
        for (const q of appliedProps) {
          const propTitle = trLabel(q.action, q.title)
          sec.append(line(bar(title(`${projectName(q.project)} · ${propTitle}`), lozenge(tr('已完成'), 'success')), hint(`${q.actor} · ${fmtDate(q.at)}`), renderDiff(q.diff, q.params),
            bar(button(tr('回滚变更'), () => confirmModal(tr('确认回滚配置'), tr('将把「{0}」恢复为应用前的状态。', propTitle), tr('回滚变更'), async () => { await api('/api/proposal/revert', { id: q.id }); ctx.notice(tr('已回滚配置变更')); await reload() }, { danger: true }), undefined, 'btn'))))
        }
        rows.push(sec)
      }
      const pendingHandoffs = handoffs.filter((h) => h.state === 'pending')
      if (pendingHandoffs.length) {
        rows.push(el('section', 'module-card', el('h2', '', tr('外部交接')), ...pendingHandoffs.map((h) => line(
          bar(title(`${projectName(h.project)} · ${h.title}`), hint(`${h.from} · ${fmtDate(h.createdAt)}`)), el('p', '', h.summary),
          bar(run(tr('纳入工作'), async () => { await api('/api/handoff/attach', { id: h.id }); await reload() }, 'primary'), run(tr('忽略'), async () => { await api('/api/handoff/dismiss', { id: h.id }); await reload() }))))))
      }
      const mails = mailList ?? propRes.mail
      if (mails.length) {
        rows.push(el('section', 'module-card', el('h2', '', tr('协作来信')), ...mails.map((m) => line(
          hint(`${projectName(m.from)} → ${projectName(m.to)} · ${fmtDate(m.at)}`), el('p', '', m.text),
          bar(run(tr('查看项目'), () => ctx.navigate(m.to)), Boolean(m.deliveryId && m.seal) && run(tr('回复来信'), () => {
            const replyBox = area(); editor(tr('回复协作来信'), [field(tr('内容'), replyBox)], () => api('/api/mail/reply', { deliveryId: m.deliveryId, seal: m.seal, project: m.to, text: replyBox.value }), tr('发送回复'))
          }, 'primary'))))))
      }
      if (opsHost) rows.push(opsHost)
    } else rows = [el('section', 'module-card', title(tr('此模块还未接入')))]
    if (!dead && rev === token) { loaded = true; panel.replaceChildren(...rows) }
    } catch (err) {
      if (dead || rev !== token) return
      if (!loaded && asyncView) panel.replaceChildren(initialHeader(), errorState(err, () => { void reload(true); opsHandle?.update() }))
      else ctx.notice(err instanceof Error ? err.message : String(err))
    }
  }
  void reload()
  return {
    dispose: () => { dead = true; opsHandle?.dispose() },
    update: () => {
      if (dead || document.querySelector('dialog[open]')) return
      const activeEl = document.activeElement
      if (activeEl && panel.contains(activeEl) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) return
      void reload(); opsHandle?.update()
    },
  }
}
