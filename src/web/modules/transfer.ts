import { ArrowLeft, ArrowRight, BookmarkCheck, FolderGit2, GitBranch, Plus, RefreshCw, SearchCheck } from 'lucide'
import type { Context, Topic } from '../../contracts/api.ts'
import type { TransferRecord } from '../../modules/handoff.ts'
import type { activity, Manifest } from '../../modules/transfer/index.ts'
import { fmtDate, tr } from '../i18n.ts'
import { button, confirmModal, dataTable, el, errorState, field, icon, idChip, input, lozenge, modal, modalActions, notice, select } from '../ui.ts'

type Status = Awaited<ReturnType<typeof activity>>
type Capture = { id: string; manifest: Manifest }
type HandbackReply = { topic: Topic; id: string; node: string; cwd: string; driver: string; switched: boolean; inPlace: boolean }
type ReconcileReply = TransferRecord & { probe?: { online?: boolean; cwd?: string; candidateFolders?: string[]; error?: string } }
const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason))

function change(v: string) {
  const map: Record<string, string> = { M: tr('修改'), A: tr('新增'), D: tr('删除'), T: tr('类型更改'), U: tr('有冲突'), '?': tr('未跟踪') }
  return map[v] ?? v
}
function transferStateBadge(state: TransferRecord['state']) {
  const tone = state === 'verified' ? 'success' : state === 'unconfirmed' ? 'warning' : state === 'failed' ? 'danger' : 'neutral'
  const label = state === 'verified' ? tr('已校验') : state === 'unconfirmed' ? tr('待确认') : state === 'failed' ? tr('失败') : tr('已取消')
  return lozenge(label, tone)
}

function confirmHandback(ctx: Context, copyTopic: Topic, record: TransferRecord | undefined, onDone: () => void, extraFiles: string[] = []) {
  const originTopic = copyTopic.from ? ctx.state.topics.find((t) => t.id === copyTopic.from) : undefined
  const destNodeId = record?.sourceNode || originTopic?.node || ''
  const destNode = ctx.state.nodes.find((n) => n.id === destNodeId)
  const originCwd = record?.sourceCwd || originTopic?.cwd || destNode?.folders[0] || ''
  const folders = destNode ? [...new Set([originCwd, ...destNode.folders].filter(Boolean))] : originCwd ? [originCwd] : []
  const inPlace = input(); inPlace.type = 'checkbox'; inPlace.checked = true
  const switchTopic = input(); switchTopic.type = 'checkbox'; switchTopic.checked = false
  const targetFolder = select(folders.map((f) => [f, f]), originCwd)
  const staging = select([['', tr('不指定暂存目录')], ...folders.map((f): [string, string] => [f, f])], '')
  const driver = select((destNode?.drivers ?? []).map((d) => [d.id, d.label]), originTopic?.driver || copyTopic.driver)
  const folderField = field(tr('原目标目录'), targetFolder)
  const stagingField = field(tr('暂存目录（可选，原目录有改动时使用）'), staging)
  const syncMode = () => { stagingField.hidden = !inPlace.checked; folderField.hidden = inPlace.checked }
  inPlace.onchange = syncMode; syncMode()
  const err = el('p', 'error')
  const submit = button(tr('确认带回'), async () => {
    submit.disabled = true; err.textContent = ''
    try {
      const res = await ctx.api<HandbackReply>('/api/handback', {
        topic: copyTopic.id, node: destNodeId || undefined, cwd: inPlace.checked ? originCwd : targetFolder.value,
        stagingCwd: inPlace.checked && staging.value ? staging.value : undefined, driver: driver.value || undefined,
        switchTopic: switchTopic.checked, inPlace: inPlace.checked, files: extraFiles.length ? extraFiles : undefined,
      })
      dialog.close(); notice(res.inPlace ? tr('已原位带回原工作区') : tr('已带回工作区副本'))
      await ctx.refresh(); onDone(); ctx.navigate(res.topic.project, res.topic.id)
    } catch (e) { err.textContent = message(e); submit.disabled = false }
  }, ArrowLeft, 'btn primary')
  const offline = !destNode || !destNode.online || !destNode.drivers.length
  submit.disabled = offline
  const dialog = modal(tr('确认带回原工作区'),
    el('b', '', `${copyTopic.name} → ${destNode?.name || '?'} · ${originCwd}`),
    el('label', 'check-row', inPlace, tr('原位应用回原工作目录（未改动时直接合并）')),
    folderField, stagingField, destNode?.drivers.length ? field(tr('原生工具'), driver) : null,
    el('label', 'check-row', switchTopic, tr('带回后切换当前话题到原工作区')),
    offline && el('p', 'module-callout warning', tr('原工作区机器离线，无法带回。')),
    err, modalActions(submit, button(tr('取消'), () => dialog.close(), undefined, 'btn')))
  return dialog
}

function confirmTransfer(ctx: Context, source: Topic, capture: Capture) {
  const { id, manifest: m } = capture
  const project = ctx.state.projects.find((p) => p.id === source.project)
  const parent = project?.parent ? ctx.state.projects.find((p) => p.id === project.parent) : undefined
  const target = ctx.state.nodes.filter((n) => n.online && n.id !== source.node && n.folders.length > 0 && n.drivers.length > 0 && [project, parent].every((scope) => !scope?.machines?.length || scope.machines.includes(n.id)))
  const node = select(target.map((n) => [n.id, n.name]), target[0]?.id)
  const config = el('div', 'stack')
  let cwd: HTMLSelectElement, driver: HTMLSelectElement
  const reload = () => {
    const n = target.find((x) => x.id === node.value)
    if (!n) return
    cwd = select(n.folders.map((f) => [f, f]))
    driver = select(n.drivers.map((d) => [d.id, d.label]), source.driver)
    config.replaceChildren(field(tr('目标父目录'), cwd), field(tr('原生工具'), driver))
  }
  node.onchange = reload; reload()
  const status = el('p', 'error')
  const submit = button(tr('确认创建独立副本'), async () => {
    submit.disabled = true; status.textContent = ''
    try {
      const next = await ctx.api<Topic>('/api/prepare', { topic: source.id, id, node: node.value, cwd: cwd.value, driver: driver.value })
      dialog.close(); await ctx.refresh(); ctx.navigate(next.project, next.id)
    } catch (e) { status.textContent = message(e); submit.disabled = false }
  }, ArrowRight, 'btn primary')
  submit.disabled = !target.length
  const list = el('details', 'stack', el('summary', '', tr('查看本次改动和校验编号')),
    el('div', 'meta-row', idChip(id, { prefix: tr('移交编号') })),
    el('pre', 'code-block', [...m.index.map((i) => tr('暂存 ') + i.path), ...m.work.map((i) => (m.files.includes(i.path) ? tr('额外文件 ') : tr('工作区 ')) + i.path)].join('\n') || tr('工作区与当前提交一致。')))
  const dialog = modal(tr('确认传送工作区'),
    el('div', 'row wrap', el('b', '', `${source.name} · ${m.branch ?? tr('分离头')}`), el('code', '', m.head.slice(0, 10))),
    el('p', 'muted tabular', tr('包含所选提交的全部 Git 历史、{0} 项暂存和 {1} 项未暂存改动、{2} 个额外文件，共 {3} MiB。未选的 {4} 个文件不会传送。', m.staged, m.unstaged, m.files.length, (m.bytes / 1048576).toFixed(2), m.omitted)),
    list, field(tr('目标机器'), node), config,
    el('p', 'muted', tr('仅在目标位置创建新目录与话题。原目录、原线程和正在运行的任务保持不变。不会发送消息。')),
    !target.length && el('p', 'module-callout warning', tr('尚无已登记工作目录的其他在线机器。')),
    status, modalActions(submit, button(tr('取消'), () => dialog.close(), undefined, 'btn')))
  return dialog
}

export function mountTransfer(root: HTMLElement, ctx: Context) {
  const getTopics = () => ctx.state.topics.filter((t) => !t.archived && t.project === ctx.project?.id)
  const panel = el('section', 'stack')
  root.append(panel)
  let version = 0, transfersRev = 0, lastTopicId = '', dialog: HTMLDialogElement | undefined
  let transferRecords: TransferRecord[] = []
  const selectTopic = select([], ctx.topic?.id)
  selectTopic.setAttribute('aria-label', tr('查看改动的话题'))
  const emptyNote = el('small', 'muted', tr('项目话题绑定 Git 仓库后，可查看改动并传送独立副本。'))
  const body = el('div', 'stack'), transfersBox = el('div', 'stack')
  const refresh = button(tr('查看改动'), () => void load(), RefreshCw, 'btn')
  panel.append(el('section', 'manage-block stack', el('div', 'row wrap', icon(FolderGit2), el('h2', 'grow', tr('Git 工作区')), refresh), emptyNote, selectTopic, body), transfersBox)
  const nodeName = (id?: string) => (id ? ctx.state.nodes.find((n) => n.id === id)?.name || '?' : '?')

  async function loadTransfers() {
    const pid = ctx.project?.id
    if (!pid) { transfersBox.replaceChildren(); return }
    const ticket = ++transfersRev
    try {
      const rows = await ctx.api<TransferRecord[]>('/api/transfers?project=' + encodeURIComponent(pid) + '&limit=20')
      if (ticket !== transfersRev || !panel.isConnected) return
      transferRecords = Array.isArray(rows) ? rows : []
      renderTransfers()
    } catch { if (ticket === transfersRev) transfersBox.replaceChildren() }
  }

  function renderTransfers() {
    if (!transferRecords.length) { transfersBox.replaceChildren(); return }
    const rows = transferRecords.map((rec) => {
      const copyTopic = rec.target ? ctx.state.topics.find((t) => t.id === rec.target && !t.archived) : undefined
      const route = `${nodeName(rec.sourceNode)}:${rec.sourceCwd || '?'} → ${nodeName(rec.node)}:${rec.targetPath || rec.cwd}`
      const meta = [rec.updatedAt || rec.createdAt ? fmtDate((rec.updatedAt || rec.createdAt)!) : '', rec.reused ? tr('复用副本') : '', rec.error || ''].filter(Boolean).join(' · ')
      const acts = el('div', 'table-actions')
      if (copyTopic) acts.append(button(tr('打开话题'), () => ctx.navigate(copyTopic.project, copyTopic.id), undefined, 'btn'))
      if (rec.state === 'verified' && rec.direction !== 'handback' && copyTopic) {
        acts.append(button(tr('带回原工作区'), () => { dialog = confirmHandback(ctx, copyTopic, rec, () => void loadTransfers()) }, ArrowLeft, 'btn primary'))
      }
      if (rec.state === 'unconfirmed') {
        const checkBtn = button(tr('核对状态'), async () => {
          checkBtn.disabled = true
          try {
            const res = await ctx.api<ReconcileReply>('/api/transfer/reconcile', { id: rec.id, action: 'check' })
            if (res?.probe?.error) notice(res.probe.error)
            else if (res?.probe?.candidateFolders?.length) notice(tr('目标目录发现候选副本：{0}', res.probe.candidateFolders.join(', ')))
            else notice(tr('已核对移交状态'))
            await loadTransfers()
          } catch (e) { notice(e) } finally { checkBtn.disabled = false }
        }, SearchCheck, 'btn')
        acts.append(checkBtn,
          button(tr('标记失败'), () => confirmModal(tr('确认标记移交失败'), tr('将这条未确认移交标记为失败？标记后将不再阻塞维护暂停。'), tr('标记失败'), async () => {
            await ctx.api('/api/transfer/reconcile', { id: rec.id, action: 'fail' }); notice(tr('已标记移交失败')); await loadTransfers()
          }, { danger: true }), undefined, 'btn danger'),
          button(tr('取消移交'), () => confirmModal(tr('确认取消未确认移交'), tr('取消这条未确认移交？目标目录不会被自动删除。'), tr('取消移交'), async () => {
            await ctx.api('/api/transfer/reconcile', { id: rec.id, action: 'cancel' }); notice(tr('已取消未确认移交')); await loadTransfers()
          }, { danger: true }), undefined, 'btn'))
      }
      return [
        el('div', 'stack', el('b', '', rec.direction === 'handback' ? tr('回传') : tr('副本移交')), idChip(rec.id)),
        el('div', 'stack', el('code', 'machine-path-code', route), meta ? el('small', 'muted tabular', meta) : null),
        transferStateBadge(rec.state),
        acts,
      ]
    })
    transfersBox.replaceChildren(el('section', 'stack',
      el('div', 'section-head', el('h2', 'grow', tr('最近移交与副本'))),
      dataTable([{ label: tr('类型'), className: 'col-nowrap' }, { label: tr('路径'), className: 'col-path' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], rows)))
  }

  function syncTopics() {
    const topics = getTopics()
    const current = topics.some((t) => t.id === selectTopic.value) ? selectTopic.value : topics.some((t) => t.id === ctx.topic?.id) ? ctx.topic!.id : (topics[0]?.id ?? '')
    selectTopic.replaceChildren(...topics.map((t) => new Option(t.name + ' · ' + t.cwd, t.id, false, t.id === current)))
    refresh.disabled = !topics.length; emptyNote.hidden = topics.length > 0; selectTopic.hidden = !topics.length
    if (!topics.length || (lastTopicId && current !== lastTopicId)) { version++; body.replaceChildren() }
    lastTopicId = current
  }
  syncTopics(); void loadTransfers()
  selectTopic.onchange = () => { lastTopicId = selectTopic.value; version++; body.replaceChildren(); refresh.disabled = false }

  async function load() {
    const current = ++version
    const topic = getTopics().find((t) => t.id === selectTopic.value)
    if (!topic) return
    const statusEl = el('small', 'muted', tr('正在读取执行机上的 Git 状态…')); statusEl.setAttribute('role', 'status')
    refresh.disabled = true; body.replaceChildren(statusEl)
    try {
      const r = await ctx.api<Status>('/api/activity?topic=' + encodeURIComponent(topic.id))
      if (current !== version) return
      const extras = new Set<string>(), rows = el('div', 'stack')
      for (const f of r.files) {
        const extra = f.index === '?'
        const label = el('label', extra ? 'manage-line check-row' : 'manage-line row')
        if (extra) {
          const pick = input(); pick.type = 'checkbox'; pick.setAttribute('aria-label', tr('携带 ') + f.path)
          pick.onchange = () => (pick.checked ? extras.add(f.path) : extras.delete(f.path)); label.append(pick)
        }
        const info = extra ? tr('未跟踪') : [f.index !== ' ' && tr('暂存') + change(f.index), f.work !== ' ' && tr('工作区') + change(f.work)].filter(Boolean).join(' · ')
        label.append(el('code', 'grow', f.path), lozenge(info, extra ? 'info' : 'neutral')); rows.append(label)
      }
      if (!r.files.length) rows.append(el('p', 'muted', tr('工作区与当前提交一致。')))
      const feedback = el('small', 'error')
      const captureBtn = button(tr('生成移交清单'), async () => {
        captureBtn.disabled = true; feedback.textContent = ''
        try { const snapshot = await ctx.api<Capture>('/api/capture', { topic: topic.id, files: [...extras] }); if (current === version) dialog = confirmTransfer(ctx, topic, snapshot) }
        catch (e) { feedback.textContent = message(e) } finally { captureBtn.disabled = false }
      }, Plus, 'btn primary')
      const checkpointBtn = button(tr('创建检查点'), async () => {
        checkpointBtn.disabled = true; feedback.textContent = ''
        try { await ctx.api('/api/checkpoint', { topic: topic.id, files: [...extras] }); notice(tr('已创建检查点')) }
        catch (e) { feedback.textContent = message(e) } finally { checkpointBtn.disabled = false }
      }, BookmarkCheck, 'btn')
      captureBtn.disabled = checkpointBtn.disabled = r.shallow
      const matchingTransfer = transferRecords.find((x) => x.target === topic.id && x.state === 'verified' && x.direction !== 'handback')
      const handbackBtn = matchingTransfer || topic.from ? button(tr('带回原工作区'), () => { dialog = confirmHandback(ctx, topic, matchingTransfer, () => void loadTransfers(), [...extras]) }, ArrowLeft, 'btn') : null
      body.replaceChildren(
        el('div', 'row wrap', icon(GitBranch), el('b', 'grow', r.branch ?? tr('分离头')), el('code', '', r.head.slice(0, 10))), rows,
        el('small', 'muted', r.shallow ? tr('浅仓库需补全历史后才能移交。') : tr('生成清单会将当前分支的完整历史和跟踪文件改动传到主机。额外文件仅携带勾选项，合计上限 12 MiB。')),
        el('div', 'row wrap', captureBtn, checkpointBtn, handbackBtn, feedback))
    } catch (e) { if (current === version) body.replaceChildren(errorState(e, () => void load())) }
    finally { if (current === version) refresh.disabled = false }
  }
  return {
    dispose: () => { version++; transfersRev++; dialog?.close(); panel.remove() },
    update: () => { syncTopics(); void loadTransfers() },
  }
}
