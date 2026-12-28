import { Archive, ArchiveRestore, ArrowUp, ArrowUpCircle, BookText, ChevronRight, Cpu, FileText, Folder, FolderOpen, FolderPlus, LogIn, Pencil, RefreshCw, Trash2, Upload, UserRound, Users } from 'lucide'
import type { Context, Control, Driver, DriverUpdatePlan, FileRef, Machine, Project } from '../../contracts/api.ts'
import { groups } from '../../modules/identity/groups.ts'
import { download, preview } from '../content.ts'
import { desktopBridge } from '../desktop.ts'
import { fmtDate, tr, trLabel } from '../i18n.ts'
import { button, confirmModal, dataTable, deleteProjectModal, el, errorState, field, icon, idChip, input, loadingState, lozenge, modal, modalActions, notice, pageHeader, select, settingRow, settingsGroup, toggleSwitch, tool } from '../ui.ts'
import { mountAccounts } from './accounts.ts'
import './manage.css'
import { mountTransfer } from './transfer.ts'

type Asset = FileRef & { size: number }
type Directory = { path: string; folders: string[]; files: { name: string; size: number }[]; parent?: string }
type Admin = { sessions: { id: string; device: string; expires: number; current: boolean }[]; version: string; uptime: number; connectionCount: number; receipts: { state: string; id: string; topic: string; at: number }[] }
type Maintenance = { state: 'running' | 'draining' | 'paused'; paused: boolean; operations: number; outbox: number; active: number; transfers: number; imOutbox?: number; queries: number; writers: number }
type AdmissionItem = { id: string; code: string; kind: 'browser' | 'node'; device?: string; nodeName?: string; state: string; expiresAt: number }
type PassphraseStatus = { configured: boolean; updatedAt?: number }
type DesktopClient = { installId: string; name: string; platform: string; executionOptIn?: boolean; nodeId?: string; boundAt: number; revokedAt?: number }
type BackupEntry = { id?: string; name?: string; label?: string; path?: string; createdAt?: number | string; at?: number | string; dbSize?: number; verified?: boolean; fileCount?: number; wikiCount?: number }
type BackupsReply = { backupsDir?: string; restorePending?: { restoredAt?: string; backupId?: string } | null; backups?: BackupEntry[]; items?: BackupEntry[] }
type DoctorCheck = { name: string; status: 'ok' | 'warn' | 'fail'; message: string; details?: Record<string, unknown> }
type StorageBreakdown = { totalBytes: number; dbBytes: number; walBytes?: number; filesBytes: number; wikiBytes: number; secretsBytes: number; backupsBytes: number; otherBytes?: number }
type DoctorReport = { ok?: boolean; healthy?: boolean; checkedAt?: string; hostData?: string; schemaVersion?: number; restorePending?: unknown; issues?: string[]; warnings?: string[]; checks?: DoctorCheck[]; storage?: StorageBreakdown }
type NodeAccessMode = 'default_paired' | 'restricted' | 'none'
type PairedNodeUser = { nodeId: string; user: string; platform: string; accessMode: NodeAccessMode; verifiedAt: number }
type NodeAccessRow = { nodeId: string; currentUser?: string; currentPlatform?: string; paired: PairedNodeUser | null; matched?: boolean }
type DriverUpdateJob = { id: string; node: string; driver: string; adapter?: string; state: 'waiting_idle' | 'updating' | 'succeeded' | 'failed'; beforeVersion?: string; afterVersion?: string; method?: string; error?: string; outputTail?: string; updatedAt?: number; startedAt?: number }
type DriverUpdateCell = { driverId?: string; adapter: string; label?: string; installed: boolean; available?: boolean; version?: string; referenceVersion?: string; behind: boolean; canUpgrade: boolean; updatePlan?: DriverUpdatePlan; job?: DriverUpdateJob }
type DriverUpdateAdapter = { adapter: string; label: string; referenceVersion?: string; source: 'npm' | 'fleet' | 'none'; outdatedCount: number; outdatedTargets: Array<{ node: string; driver: string }> }
type DriverUpdatePolicy = { enabled: boolean; windowStart: string; windowEnd: string; tz: string; adapters: string[]; updatedAt?: number }
type DriverUpdatesSnapshot = { upstream: Record<string, { package?: string; version?: string; checkedAt?: number; error?: string }>; adapters: DriverUpdateAdapter[]; matrix: Array<{ nodeId: string; nodeName: string; online: boolean; platform: string; version?: string; drivers: Record<string, DriverUpdateCell> }>; jobs: DriverUpdateJob[]; policy: DriverUpdatePolicy }

const basePlatform = (p?: string) => (p || '').trim().toLowerCase().split(/\s+/)[0] || ''
function accessMatched(n: Machine, row?: NodeAccessRow) {
  if (!row?.paired) return true
  if (typeof row.matched === 'boolean') return row.matched
  const p1 = basePlatform(row.paired.platform), p2 = basePlatform(row.currentPlatform || n.platform)
  if (p1 !== p2) return false
  const u1 = row.paired.user, u2 = row.currentUser || n.user || ''
  return p2 === 'win32' ? u1.slice(u1.lastIndexOf('\\') + 1).toLowerCase() === u2.slice(u2.lastIndexOf('\\') + 1).toLowerCase() : u1 === u2
}
const heading = (title: string, note = '') => el('div', 'manage-heading', el('h1', '', title), note && el('p', 'muted', note))
const flatGroup = (...rows: Node[]) => { const g = settingsGroup(...rows); g.classList.add('flat'); return g }
const secHead = (tagName: 'h2' | 'h3', title: string, ...extras: (HTMLElement | false | null | undefined)[]) => el('div', 'section-head', el(tagName, 'grow', title), ...extras)
const kpiTile = (label: string, value: string) => el('div', 'kpi-tile', el('span', 'kpi-label', label), el('span', 'kpi-value', value))
const check = (value: boolean) => { const n = input(); n.type = 'checkbox'; n.checked = value; return n }
const tag = (online: boolean) => el('span', 'machine-tag' + (online ? ' online' : ''), online ? tr('在线') : tr('离线'))
const accountLabel = (d: Driver) => [d.label, d.account].filter(Boolean).join(' · ')
const loginState = (d: Driver) => (d.login === false ? tr('尚未登录') : d.login === true ? tr('已登录') : tr('由原生工具管理'))
const bytes = (size: number) => size < 1024 ? size + ' B' : size < 1048576 ? (size / 1024).toFixed(1) + ' KB' : (size / 1048576).toFixed(1) + ' MB'

function signIn(ctx: Context, node: Machine, driver: Driver, done: () => void) {
  const status = el('p', 'muted', tr('正在打开原生登录…')), actions = el('div', 'row')
  const d = modal(tr('登录 ') + driver.label, el('b', '', node.name), status, actions)
  let timer = 0, signInId = '', settled = false
  const cancelRemote = () => { if (settled || !signInId) return; const id = signInId; settled = true; signInId = ''; void ctx.api('/api/sign-in/cancel', { id }).catch(() => {}) }
  const cancelBtn = () => button(tr('取消'), () => { cancelRemote(); d.close() }, undefined, 'btn')
  actions.replaceChildren(modalActions(cancelBtn()))
  d.addEventListener('close', () => { clearTimeout(timer); cancelRemote() })
  const error = (err: unknown) => {
    settled = true; if (!d.open) return
    status.textContent = (err as Error).message
    actions.replaceChildren(modalActions(button(tr('重试'), () => { d.close(); signIn(ctx, node, driver, done) }, RefreshCw, 'btn primary'), button(tr('关闭'), () => d.close(), undefined, 'btn')))
  }
  const poll = async (id: string) => {
    if (!d.open || settled) return
    try {
      const r = await ctx.api<{ state: string; text: string; url?: string }>('/api/sign-in?id=' + encodeURIComponent(id))
      if (!d.open || settled) return
      status.textContent = r.text || tr('请在执行机上完成原生验证。')
      if (r.state === 'completed') { settled = true; await ctx.refresh(); done(); actions.replaceChildren(modalActions(button(tr('完成'), () => d.close(), undefined, 'btn primary'))) }
      else if (r.state === 'cancelled') { settled = true; status.textContent = r.text || tr('已取消登录'); actions.replaceChildren(modalActions(button(tr('关闭'), () => d.close(), undefined, 'btn'))) }
      else if (r.state === 'waiting') {
        const extra = r.url && /^https:\/\//i.test(r.url) ? (() => { const a = el('a', 'btn primary', tr('打开登录页面')); a.href = r.url!; a.rel = 'noopener noreferrer'; a.target = '_blank'; return a })() : undefined
        if (actions.querySelector('a')?.href !== (r.url || undefined) || !actions.childElementCount) actions.replaceChildren(extra ? modalActions(extra, cancelBtn()) : modalActions(cancelBtn()))
        timer = window.setTimeout(() => void poll(id), 1600)
      } else error(new Error(r.text || tr('原生登录未完成。')))
    } catch (e) { error(e) }
  }
  ctx.api<{ id: string }>('/api/sign-in', { node: node.id, driver: driver.id }).then((r) => {
    if (!d.open) { void ctx.api('/api/sign-in/cancel', { id: r.id }).catch(() => {}); return }
    signInId = r.id; void poll(r.id)
  }, error)
}

function driverAuthControl(ctx: Context, node: Machine, d: Driver, refresh: () => void): HTMLElement {
  if (d.canSignIn === false) {
    const pill = lozenge(d.gateway ? tr('网关配置') : tr('客户端登录'), 'neutral')
    pill.title = d.note || tr('该工具需在执行机的原生客户端登录')
    return pill
  }
  const b = button(d.login === true ? tr('重新登录') : tr('登录'), () => signIn(ctx, node, d, refresh), LogIn, 'btn')
  b.disabled = !node.online; b.title = b.disabled ? tr('执行机上线后可登录') : d.label + ' · ' + node.name
  return b
}

function directory(ctx: Context, node: Machine, root: string) {
  const body = el('div', 'stack'), d = modal(node.name + tr(' · 工作目录'), body)
  d.classList.add('file-window'); let revision = 0
  function promptFolderName(title: string, initial: string, onSave: (value: string) => Promise<void>) {
    const nameInput = input(initial, tr('目录名称'), true), err = el('p', 'error'), submit = el('button', 'btn primary', tr('保存')); submit.type = 'submit'
    const form = el('form', 'form', field(tr('目录名称'), nameInput), err, modalActions(submit, button(tr('取消'), () => win.close(), undefined, 'btn')))
    const win = modal(title, form); nameInput.focus()
    form.onsubmit = async (e) => {
      e.preventDefault(); const cleaned = nameInput.value.trim()
      if (!cleaned) { err.textContent = tr('名称不能为空'); nameInput.focus(); return }
      submit.disabled = true; err.textContent = ''
      try { await onSave(cleaned); win.close() } catch (ex) { err.textContent = ex instanceof Error ? ex.message : String(ex); submit.disabled = false }
    }
  }
  async function read(path: string) {
    const current = ++revision; body.replaceChildren(el('p', 'muted', tr('正在读取…')))
    try {
      const folder = await ctx.api<Directory>('/api/directories?' + new URLSearchParams({ node: node.id, path }))
      if (!d.open || revision !== current) return
      const sep = folder.path.includes('\\') ? '\\' : '/', joinPath = (name: string) => (folder.path.endsWith(sep) ? folder.path : folder.path + sep) + name
      const result = el('div', 'file-list')
      for (const name of folder.folders) {
        const fullPath = joinPath(name), openBtn = button(name, () => void read(fullPath), Folder, 'dir-entry'); openBtn.append(icon(ChevronRight, 14))
        result.append(el('div', 'dir-row', openBtn, tool(tr('重命名目录'), Pencil, () => promptFolderName(tr('重命名目录'), name, async (newName) => {
          await ctx.api('/api/machines/dir/rename', { node: node.id, path: fullPath, newName }); await read(folder.path)
        }))))
      }
      for (const f of folder.files) result.append(el('span', 'dir-entry row', icon(FileText), el('span', 'grow', f.name), el('small', 'file-size muted', bytes(f.size))))
      const createBtn = button(tr('新建子目录'), () => promptFolderName(tr('新建子目录'), '', async (name) => {
        await ctx.api('/api/machines/dir/create', { node: node.id, parent: folder.path, name }); await read(folder.path)
      }), FolderPlus, 'btn')
      body.replaceChildren(el('div', 'row wrap', folder.parent && tool(tr('上级目录'), ArrowUp, () => void read(folder.parent!)), el('code', 'grow', folder.path), createBtn),
        result.childElementCount ? result : el('p', 'muted', tr('空目录')))
    } catch (e) { body.replaceChildren(el('p', 'error', (e as Error).message), button(tr('返回工作区'), () => void read(root), undefined, 'btn')) }
  }
  void read(root)
}

function machines(root: HTMLElement, ctx: Context) {
  root.classList.add('manage-wide')
  const tabs = el('div', 'manage-tabs row'), list = el('div', 'stack'), accountsSlot = el('div', 'stack')
  root.append(tabs, list, accountsSlot)
  const accountsHandle = mountAccounts(accountsSlot, ctx)
  let current: 'accounts' | 'nodes' = 'accounts', accessRev = 0, updatesRev = 0, updatesPoll = 0, policyOpen = false
  const openNodes = new Set<string>()
  let accessMap = new Map<string, NodeAccessRow>(), updatesSnap: DriverUpdatesSnapshot | null = null

  const stopUpdatesPoll = () => { if (updatesPoll) { clearTimeout(updatesPoll); updatesPoll = 0 } }
  const loadAccess = async () => {
    const ticket = ++accessRev
    try {
      const rows = await ctx.api<NodeAccessRow[]>('/api/operations/node-access')
      if (ticket !== accessRev || !root.isConnected) return
      accessMap = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.nodeId, r]))
      if (current === 'nodes') render()
    } catch { /* optional */ }
  }
  const loadUpdates = async () => {
    stopUpdatesPoll(); const ticket = ++updatesRev
    try {
      const snap = await ctx.api<DriverUpdatesSnapshot>('/api/drivers/updates')
      if (ticket !== updatesRev || !root.isConnected) return
      updatesSnap = snap
      if (snap.jobs.some((j) => j.state === 'waiting_idle' || j.state === 'updating') && current === 'nodes') {
        updatesPoll = window.setTimeout(() => { if (ticket === updatesRev && root.isConnected && current === 'nodes') void loadUpdates() }, 3000)
      }
      if (current === 'nodes') render()
    } catch { /* optional on minimal hosts */ }
  }
  const runUpgradeTargets = async (targets: Array<{ node: string; driver: string }>, btn?: HTMLButtonElement) => {
    if (!targets.length) return
    if (btn) btn.disabled = true
    try {
      await ctx.api('/api/drivers/updates/run', { targets })
      notice(targets.length > 1 ? tr('已提交 {0} 项升级任务', targets.length) : tr('已提交升级任务')); await loadUpdates()
    } catch (e) { notice(e) } finally { if (btn) btn.disabled = false }
  }

  function renderFleetMatrix(snap: DriverUpdatesSnapshot): HTMLElement {
    const checkBtn = button(tr('检查更新'), async () => {
      checkBtn.disabled = true
      try {
        updatesSnap = await ctx.api<DriverUpdatesSnapshot>('/api/drivers/updates/check', { reprobe: true })
        await ctx.refresh(); notice(tr('已刷新工具版本')); render()
      } catch (e) { notice(e) } finally { checkBtn.disabled = false }
    }, RefreshCw, 'btn')

    const theadRow = el('tr', '', (() => { const th = el('th', '', tr('机器')); th.setAttribute('scope', 'col'); return th })())
    for (const col of snap.adapters) {
      const refText = col.referenceVersion ? (col.source === 'npm' ? tr('上游参考 {0}', col.referenceVersion) : col.source === 'fleet' ? tr('集群最高 {0}', col.referenceVersion) : '') : ''
      const batchBtn = col.outdatedCount > 0 ? button(tr('一键升级 ({0})', col.outdatedCount), (e) => void runUpgradeTargets(col.outdatedTargets, e.currentTarget as HTMLButtonElement), ArrowUpCircle, 'btn primary matrix-batch-btn') : null
      const th = el('th', '', el('div', 'matrix-col-head', el('span', 'matrix-col-title', col.label), refText ? el('span', 'matrix-ref', refText) : null, batchBtn))
      th.setAttribute('scope', 'col'); theadRow.append(th)
    }

    const tbody = el('tbody')
    for (const row of snap.matrix) {
      const nodeTitle = el('b', 'matrix-node-name', row.nodeName); nodeTitle.title = row.nodeName
      const trEl = el('tr', '', el('td', '', el('div', 'stack', el('div', 'row', nodeTitle, tag(row.online)), el('small', 'muted', row.platform))))
      for (const col of snap.adapters) {
        const cell = row.drivers[col.adapter], td = el('td')
        if (!cell || !cell.installed) { td.append(el('span', 'muted', tr('未安装'))) }
        else {
          const job = cell.job, cellBox = el('div', 'matrix-cell')
          const badge = job?.state === 'waiting_idle' ? lozenge(tr('等待空闲'), 'warning')
            : job?.state === 'updating' ? lozenge(tr('升级中'), 'info')
            : job?.state === 'succeeded' ? lozenge(tr('已升级'), 'success')
            : job?.state === 'failed' ? lozenge(tr('升级失败'), 'danger')
            : cell.behind ? lozenge(tr('可升级'), 'warning')
            : cell.referenceVersion ? lozenge(tr('已最新'), 'success') : null
          cellBox.append(el('div', 'matrix-cell-row', el('span', 'matrix-ver', cell.version || '—'), badge))
          if (!(job && (job.state === 'waiting_idle' || job.state === 'updating'))) {
            if (cell.updatePlan && !cell.updatePlan.supported) {
              const unsup = lozenge(tr('不支持远程升级'), 'neutral'); unsup.title = cell.updatePlan.reason || tr('不支持远程升级'); cellBox.append(unsup)
            } else if ((cell.canUpgrade || !row.online) && (cell.behind || col.source !== 'npm' || !cell.referenceVersion)) {
              const upBtn = button(tr('升级'), (e) => void runUpgradeTargets([{ node: row.nodeId, driver: cell.driverId || col.adapter }], e.currentTarget as HTMLButtonElement), ArrowUpCircle, cell.behind ? 'btn primary matrix-act-btn' : 'btn matrix-act-btn')
              upBtn.disabled = !row.online || !cell.canUpgrade; upBtn.title = !row.online ? tr('离线') : (cell.updatePlan?.method || col.label); cellBox.append(upBtn)
            }
          }
          const failDetail = job?.state === 'failed' ? [job.error, job.outputTail].filter(Boolean).join('\n') : ''
          if (failDetail) cellBox.append(el('details', 'matrix-log', el('summary', '', tr('查看日志')), el('pre', 'code-block', failDetail)))
          td.append(cellBox)
        }
        trEl.append(td)
      }
      tbody.append(trEl)
    }
    const tableWrap = el('div', 'table-wrap', el('table', 'data-table fleet-matrix-table', el('thead', '', theadRow), tbody)); tableWrap.tabIndex = 0

    const pol = snap.policy ?? { enabled: false, windowStart: '02:00', windowEnd: '05:00', tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', adapters: [] }
    let polEnabled = Boolean(pol.enabled)
    const winStart = input(pol.windowStart || '02:00'); winStart.type = 'time'
    const winEnd = input(pol.windowEnd || '05:00'); winEnd.type = 'time'
    const polTz = input(pol.tz || 'UTC', 'Asia/Shanghai'), polAdapters = new Set(pol.adapters ?? [])
    const adapterChecks = snap.adapters.map((a) => { const box = check(polAdapters.has(a.adapter)); box.onchange = () => { if (box.checked) polAdapters.add(a.adapter); else polAdapters.delete(a.adapter) }; return el('label', 'check-row', box, a.label) })
    const savePolBtn = button(tr('保存策略'), async () => {
      savePolBtn.disabled = true
      try {
        const res = await ctx.api<{ policy: DriverUpdatePolicy }>('/api/drivers/updates/policy', { enabled: polEnabled, windowStart: winStart.value, windowEnd: winEnd.value, tz: polTz.value.trim() || 'UTC', adapters: [...polAdapters] })
        if (updatesSnap && res?.policy) updatesSnap = { ...updatesSnap, policy: res.policy }
        notice(tr('已保存自动升级策略')); render()
      } catch (e) { notice(e) } finally { savePolBtn.disabled = false }
    }, undefined, 'btn primary')
    const polDet = el('details', 'policy-disclosure stack',
      el('summary', '', el('span', '', tr('自动更新策略')), lozenge(pol.enabled ? tr('已启用') : tr('未启用'), pol.enabled ? 'success' : 'neutral'), pol.enabled ? el('small', 'muted tabular', `${pol.windowStart}–${pol.windowEnd} · ${pol.tz}`) : null),
      el('div', 'stack', toggleSwitch(tr('启用空闲自动升级'), polEnabled, (v) => { polEnabled = v }),
        el('div', 'policy-grid', field(tr('空闲窗口开始'), winStart), field(tr('空闲窗口结束'), winEnd), field(tr('时区'), polTz)),
        el('div', 'row wrap', el('div', 'policy-adapters grow', ...adapterChecks), savePolBtn)))
    polDet.open = policyOpen; polDet.ontoggle = () => { policyOpen = polDet.open }

    return el('section', 'manage-block fleet-matrix-card stack', el('div', 'manage-block-head row wrap', el('h2', 'grow', tr('工具版本矩阵')), checkBtn), tableWrap, polDet)
  }

  function render() {
    if (!root.isConnected) return
    const nodes = ctx.state.nodes
    const reprobeBtn = tool(tr('刷新机器'), RefreshCw, async () => {
      reprobeBtn.disabled = true
      try {
        const online = ctx.state.nodes.filter((n) => n.online)
        if (!online.length) { await ctx.refresh(); notice(tr('在线机器为空，无法执行此操作。')); return }
        const results = await Promise.allSettled(online.map((n) => ctx.api('/api/machines/reprobe', { node: n.id })))
        const failures = results.map((res, idx) => res.status === 'rejected' ? `${online[idx].name} (${res.reason instanceof Error ? res.reason.message : String(res.reason)})` : null).filter((x): x is string => Boolean(x))
        await ctx.refresh(); await Promise.all([loadAccess(), current === 'nodes' ? loadUpdates() : Promise.resolve()]); render()
        if (failures.length) notice(`${tr('刷新失败')}: ${failures.join('; ')}`)
      } catch (e) { notice(e) } finally { reprobeBtn.disabled = false }
    })
    tabs.replaceChildren(...([['accounts', tr('账号')], ['nodes', tr('机器节点')]] as const).map(([id, label]) =>
      button(label, () => { current = id; if (id !== 'nodes') stopUpdatesPoll(); render(); if (id === 'nodes') { void loadAccess(); void loadUpdates() } else accountsHandle.update() }, id === 'accounts' ? UserRound : Cpu, id === current ? 'on' : '')), el('div', 'grow'), reprobeBtn)
    accountsSlot.hidden = current !== 'accounts'
    if (!nodes.length) { list.replaceChildren(heading(tr('尚无执行机器'), tr('在执行机连接此 Host 后，刷新查看原生工具和工作目录。'))); return }
    list.replaceChildren()

    if (current === 'nodes') {
      list.append(pageHeader(tr('在线机器与并发'), { subtitle: `${nodes.filter((n) => n.online).length} / ${nodes.length}${tr(' 台在线')}` }))
      if (updatesSnap?.adapters.length) list.append(renderFleetMatrix(updatesSnap))

      const grid = el('div', 'fleet-grid')
      for (const n of nodes) {
        const access = accessMap.get(n.id), paired = access?.paired ?? null, matched = accessMatched(n, access)
        const summaryMeta = el('div', 'machine-card-meta', el('span', '', n.platform), n.version ? el('span', '', tr('版本 {0}', n.version)) : null, el('span', '', tr('{0} 个工具', n.drivers.length)), el('span', '', tr('{0} 个目录', n.folders.length)))
        const details = el('details', 'manage-block machine-card', el('summary', '', el('div', 'machine-card-summary grow', el('span', 'machine-card-title', n.name), summaryMeta), tag(n.online),
          paired && !matched ? lozenge(tr('指纹已变化'), 'warning') : null, n.versionMismatch ? lozenge(tr('版本不一致 · {0}', n.version || '?'), 'warning') : null))
        details.open = openNodes.has(n.id) || nodes.length === 1 || Boolean(paired && !matched)
        details.ontoggle = () => { if (details.open) openNodes.add(n.id); else openNodes.delete(n.id) }

        let savedMode: NodeAccessMode = paired?.accessMode ?? 'default_paired'
        const modeSelect = select([['default_paired', tr('默认配对')], ['restricted', tr('仅项目显式授权')], ['none', tr('禁用跨机操作')]], savedMode)
        modeSelect.classList.add('access-mode-select'); modeSelect.setAttribute('aria-label', tr('跨机访问策略')); modeSelect.disabled = !n.user
        const saveAccess = async (toast: string) => {
          openNodes.add(n.id); const nextMode = modeSelect.value as NodeAccessMode; modeSelect.disabled = reverifyBtn.disabled = true
          try {
            const updated = await ctx.api<PairedNodeUser>('/api/operations/node-access', { node: n.id, accessMode: nextMode })
            savedMode = updated.accessMode; accessMap.set(n.id, { nodeId: n.id, currentUser: n.user, currentPlatform: n.platform, paired: updated, matched: true }); notice(toast); render()
          } catch (e) { modeSelect.value = savedMode; notice(e); modeSelect.disabled = reverifyBtn.disabled = !n.user }
        }
        modeSelect.onchange = () => { void saveAccess(tr('已更新机器访问策略')) }
        const reverifyBtn = button(tr('重新核验指纹'), () => void saveAccess(tr('已重新核验机器指纹')), RefreshCw, 'btn'); reverifyBtn.disabled = !n.user
        const fpStatus = !paired ? lozenge(tr('尚未核验'), 'neutral') : matched ? lozenge(tr('已核验'), 'success') : lozenge(tr('指纹已变化'), 'warning')
        const liveDesc = [n.user, n.platform].filter(Boolean).join(' · '), pairedDesc = paired ? [paired.user, paired.platform].filter(Boolean).join(' · ') : ''
        details.append(el('div', 'machine-card-body', flatGroup(
          settingRow(tr('跨机操作与用户指纹'), el('div', 'row wrap', modeSelect, reverifyBtn), { badge: fpStatus, desc: [liveDesc, pairedDesc && pairedDesc !== liveDesc ? pairedDesc : '', paired?.verifiedAt ? tr('核验于 {0}', fmtDate(paired.verifiedAt)) : ''].filter(Boolean).join(' · ') }),
          ...n.drivers.map((d) => settingRow([d.label, d.version].filter(Boolean).join(' '), driverAuthControl(ctx, n, d, render), { desc: [d.account, loginState(d)].filter(Boolean).join(' · ') })),
          ...n.folders.map((path) => { const b = button(tr('浏览'), () => directory(ctx, n, path), FolderOpen, 'btn'); b.disabled = !n.online; return settingRow(path, b, { desc: tr('工作目录') }) }),
        )))
        grid.append(details)
      }
      list.append(grid)
      return
    }

    list.append(pageHeader(tr('Harness 与账号'), { subtitle: tr('同一身份在各台机器上的登录列在一起。登录与切换对话相互独立。') }))
    const grouped = groups(nodes)
    if (!grouped.length) { list.append(el('p', 'muted', tr('机器尚未报告可用工具。'))); return }
    list.append(el('div', 'fleet-grid', ...grouped.map(({ members: group }) => el('section', 'manage-block stack',
      el('h2', 'row', icon(UserRound), accountLabel(group[0].driver)),
      flatGroup(...group.map(({ node, driver }) => settingRow(node.name, el('div', 'row wrap', tag(node.online), driverAuthControl(ctx, node, driver, render)), { desc: [driver.version, loginState(driver)].filter(Boolean).join(' · ') })))))))
  }
  render(); void loadAccess()
  return {
    dispose: () => { accessRev++; updatesRev++; stopUpdatesPoll(); accountsHandle.dispose() },
    update: () => { render(); if (current === 'nodes') { void loadAccess(); void loadUpdates() } else accountsHandle.update() },
  }
}

function accessOptions(ctx: Context, p: Project) {
  const status = el('small', 'muted')
  const create = button(tr('生成外部连接'), async () => {
    create.disabled = true
    try {
      const reply = await ctx.api<{ secret: string }>('/api/mcp', { project: p.id })
      const grant = input(reply.secret); grant.readOnly = true; grant.type = 'password'; grant.autocomplete = 'off'
      const copy = button(tr('复制密钥'), async () => { try { await navigator.clipboard.writeText(grant.value); copy.textContent = tr('已复制') } catch { grant.type = 'text'; grant.select() } }, undefined, 'btn primary')
      const win = modal(tr('连接「{0}」', p.name), el('p', '', tr('在外部客户端中使用以下启动命令，按名称分别设置两个环境变量。')),
        el('code', '', 'node <tycho-native>/mcp-client.ts'), el('code', '', 'TYCHO_MCP_URL = ' + location.origin), field('TYCHO_MCP_GRANT', grant),
        el('p', 'module-callout warning', tr('密钥仅显示一次，请保存到客户端的私有配置。')),
        modalActions(copy, button(tr('关闭'), () => win.close(), undefined, 'btn'), button(tr('显示或隐藏'), () => { grant.type = grant.type === 'password' ? 'text' : 'password' }, undefined, 'btn')))
      win.addEventListener('close', () => { grant.value = '' })
    } catch (e) { status.textContent = (e as Error).message } finally { create.disabled = false }
  }, undefined, 'btn')
  const revoke = button(tr('撤销全部连接'), () => confirmModal(tr('撤销项目连接'), tr('所有使用本项目连接密钥的客户端都将失去访问权。'), tr('撤销'), async () => {
    await ctx.api('/api/mcp', { project: p.id, revoke: true }); status.textContent = tr('已撤销全部项目连接。')
  }, { danger: true }), undefined, 'btn danger')
  return el('section', 'manage-block stack', el('h2', '', tr('外部客户端')),
    el('small', 'muted', tr('先启用项目 MCP 并保存设置，再为每个外部客户端单独生成密钥。关闭 MCP 并保存会撤销已有密钥。')), el('div', 'row wrap', create, revoke), status)
}

function projectSettings(root: HTMLElement, ctx: Context, initialProject: Project) {
  const getProject = () => ctx.state.projects.find((x) => x.id === initialProject.id) ?? initialProject
  const getParent = () => { const cur = getProject(); return cur.parent ? ctx.state.projects.find((q) => q.id === cur.parent) : undefined }
  const getNodes = () => { const par = getParent(); return ctx.state.nodes.filter((n) => !par?.machines?.length || par.machines.includes(n.id)) }
  const p = getProject(), parent = getParent(), nav = el('div', 'manage-tabs'), form = el('form', 'stack')
  const name = input(p.name, '', true), emoji = input(p.icon), group = input(p.group), note = el('textarea'); note.rows = 6; note.value = p.note || ''
  let chatEnabled = p.chat !== false, mcpEnabled = !!p.mcp, limitedEnabled = !!p.machines?.length
  const draftSettings: Record<string, string> = { ...(p.settings ?? {}) }
  const contacts = ctx.state.projects.filter((q) => q.id !== p.id && !q.archived).map((q) => ({ project: q, on: check(p.contacts?.includes(q.id) || false) }))
  const allowlist = el('section', 'manage-block stack', el('h2', '', tr('允许联系的项目')),
    el('div', 'checklist-grid', ...contacts.map(({ project: q, on }) => el('div', 'checklist-item', el('label', 'check-row grow', on, q.parent ? (ctx.state.projects.find((x) => x.id === q.parent)?.name || tr('主项目')) + ' · ' + q.name : q.name)))))
  const candidates = getNodes().map((n) => ({ id: n.id, on: check(p.machines?.includes(n.id) || false), statusTag: tag(n.online) }))
  const members = el('div', 'checklist-grid'), position = select([]), driver = select([]), folder = select([])
  const loginSlot = el('div', 'inline-auth-cell'), defaultsSlot = el('div', 'stack')
  let initialized = false, dirty = false, activeTab = 0
  const liveNode = (id: string) => getNodes().find((n) => n.id === id), currentNode = () => liveNode(position.value)
  const currentDriver = () => { const n = currentNode(); return !n ? undefined : driver.value ? n.drivers.find((d) => d.id === driver.value) : (n.drivers.length === 1 ? n.drivers[0] : undefined) }

  function updateLoginAndDefaults() {
    const n = currentNode(), d = currentDriver()
    loginSlot.replaceChildren()
    if (n && d) loginSlot.append(el('small', 'muted', `${n.name} · ${loginState(d)}`), driverAuthControl(ctx, n, d, updateLoginAndDefaults))
    defaultsSlot.replaceChildren()
    const controls: Control[] = d?.controls ?? []
    if (!controls.length) return
    const grid = el('div', 'form-grid-2'), selectsById = new Map<string, HTMLSelectElement>()
    const modelCtrl = controls.find((c) => c.category === 'model' || c.id === 'model'), effortCtrl = controls.find((c) => c.category === 'effort' || c.id === 'effort')
    const syncEffortForModel = () => {
      if (!modelCtrl || !effortCtrl) return
      const mSel = selectsById.get(modelCtrl.id), eSel = selectsById.get(effortCtrl.id)
      if (!mSel || !eSel) return
      const opts = modelCtrl.options.find((o) => o.id === mSel.value)?.meta?.efforts?.length ? modelCtrl.options.find((o) => o.id === mSel.value)!.meta!.efforts! : effortCtrl.options
      const curVal = draftSettings[effortCtrl.id] ?? '', validVal = opts.some((o) => o.id === curVal) ? curVal : ''
      if (curVal && !validVal) delete draftSettings[effortCtrl.id]
      eSel.replaceChildren(new Option(tr('沿用原生会话'), '', false, validVal === ''), ...opts.map((o) => new Option(o.label, o.id, false, o.id === validVal)))
    }
    for (const c of controls) {
      const safeOpts = c.options.filter((o) => !(o.id === 'turbo' && c.requiresConfirm))
      if (!safeOpts.length) continue
      const cur = draftSettings[c.id] ?? '', sel = select([['', tr('沿用原生会话')], ...safeOpts.map((o): [string, string] => [o.id, o.label])], safeOpts.some((o) => o.id === cur) ? cur : '')
      sel.onchange = () => { if (sel.value) draftSettings[c.id] = sel.value; else delete draftSettings[c.id]; if (c === modelCtrl) syncEffortForModel(); dirty = true; syncSaveBar() }
      selectsById.set(c.id, sel); grid.append(field(trLabel(c.id, c.label), sel))
    }
    syncEffortForModel()
    if (grid.childElementCount) defaultsSlot.append(el('section', 'manage-block stack', el('h2', '', tr('新对话默认选项')), grid))
  }

  function chooseMachine(useInitial = false) {
    const n = currentNode()
    const prevDriver = useInitial ? (n && n.id === p.node ? p.driver || '' : '') : driver.value
    const prevFolder = useInitial ? (n && n.id === p.node ? p.cwd || '' : '') : folder.value
    const validDriver = n?.drivers.some((d) => d.id === prevDriver) ? prevDriver : '', validFolder = n?.folders.includes(prevFolder) ? prevFolder : ''
    driver.replaceChildren(new Option(tr('使用机器默认工具'), '', false, validDriver === ''), ...(n?.drivers.map((d) => new Option(accountLabel(d), d.id, false, d.id === validDriver)) ?? []))
    folder.replaceChildren(new Option(tr('使用机器默认目录'), '', false, validFolder === ''), ...(n?.folders.map((path) => new Option(path, path, false, path === validFolder)) ?? []))
    driver.disabled = folder.disabled = !n; updateLoginAndDefaults()
  }
  function chooseScope(useInitial = false) {
    members.hidden = !limitedEnabled
    const selected = useInitial ? p.node || '' : position.value
    const eligible = candidates.filter((c) => !limitedEnabled || c.on.checked).map((c) => liveNode(c.id)).filter((n): n is Machine => Boolean(n))
    const validSelected = eligible.some((n) => n.id === selected) ? selected : ''
    position.replaceChildren(new Option(tr('跟随可用机器'), '', false, validSelected === ''), ...eligible.map((n) => new Option(n.name + (n.online ? '' : tr(' · 离线')), n.id, false, n.id === validSelected)))
    chooseMachine(useInitial)
  }
  for (const c of candidates) { const n = liveNode(c.id); if (!n) continue; members.append(el('div', 'checklist-item', el('label', 'check-row grow', c.on, n.name), c.statusTag)); c.on.onchange = () => { dirty = true; chooseScope(false); syncSaveBar() } }
  position.onchange = () => { dirty = true; chooseMachine(false); syncSaveBar() }
  driver.onchange = () => { dirty = true; updateLoginAndDefaults(); syncSaveBar() }
  chooseScope(true); initialized = true

  const dangerSection = el('section', 'stack')
  function renderDangerSection() {
    const latest = getProject(), leaveProject = () => { const next = ctx.state.projects.find((x) => !x.archived && x.id !== latest.id); ctx.navigate(next?.id || '', undefined, next ? 'chat' : 'overview') }
    const archiveBtn = latest.archived
      ? button(tr('取消归档'), async () => { await ctx.api('/api/project', { id: latest.id, archived: false }); await ctx.refresh(); notice(tr('已恢复项目「{0}」', latest.name)); renderDangerSection() }, ArchiveRestore, 'btn primary')
      : button(tr('归档项目'), () => confirmModal(tr('归档项目'), tr('确定归档「{0}」？子项目与定时规则将停止自动执行，可随时从已归档项目恢复。', latest.name), tr('归档项目'), async () => {
          await ctx.api('/api/project', { id: latest.id, archived: true }); await ctx.refresh(); notice(tr('已归档项目「{0}」', latest.name)); leaveProject()
        }, { danger: true }), Archive, 'btn danger')
    const deleteBtn = button(tr('永久删除项目'), () => void deleteProjectModal(ctx, latest, leaveProject), Trash2, 'btn danger')
    const grp = settingsGroup(
      settingRow(latest.archived ? tr('取消归档') : tr('归档项目'), archiveBtn, { desc: latest.archived ? tr('已归档，可随时恢复。') : tr('归档后项目将从侧栏隐藏，可随时恢复。') }),
      settingRow(tr('永久删除项目'), deleteBtn, { desc: tr('永久删除此项目及其话题、消息和上传附件。不会删除本地代码目录和 Git 知识库。') }),
    )
    grp.classList.add('danger-group')
    dangerSection.replaceChildren(el('h2', 'danger-section-title', tr('危险操作')), grp)
  }
  renderDangerSection()

  const generalCard = el('section', 'manage-block stack', el('div', 'form-grid-2', field(tr('项目名称'), name), field(tr('项目图标'), emoji), !parent ? (() => { const f = field(tr('项目分组'), group); f.classList.add('span-2'); return f })() : null))
  const chatSwitch = settingsGroup(toggleSwitch(tr('启用对话与定时'), chatEnabled, (v) => { chatEnabled = v; dirty = true; syncSaveBar() }, { desc: tr('允许此项目的对话和定时规则运行。') }))
  const execCard = el('section', 'manage-block stack', el('div', 'form-grid-2', field(tr('运行位置'), position), field(tr('对话工作目录'), folder), field(tr('Harness 与账号'), driver), loginSlot),
    el('small', 'muted', tr('这些设置用于新对话，正在运行的回合沿用原生设置。可在对话中切换原生模型和权限。')))
  const mcpSwitch = settingsGroup(toggleSwitch(tr('启用项目 MCP'), mcpEnabled, (v) => { mcpEnabled = v; dirty = true; syncSaveBar() }, { desc: tr('允许外部 MCP 客户端访问此项目。') }))
  const limitedSwitch = settingsGroup(toggleSwitch(tr('仅允许已勾选的执行机器'), limitedEnabled, (v) => { limitedEnabled = v; dirty = true; chooseScope(false); syncSaveBar() }, { desc: tr('限定允许运行此项目的机器范围。') }))

  const childProjects = ctx.state.projects.filter((q) => q.parent === p.id && !q.archived)
  const subBody: HTMLElement[] = parent ? [button(tr('主项目 · ') + parent.name, () => ctx.navigate(parent.id, undefined, 'settings'), Users, 'btn')]
    : childProjects.length ? [dataTable([tr('项目'), tr('位置'), { label: tr('操作'), align: 'right' }], childProjects.map((q) => [
        el('b', '', q.name), el('span', 'muted', [ctx.state.nodes.find((n) => n.id === q.node)?.name, q.driver].filter(Boolean).join(' · ') || '—'),
        el('div', 'table-actions', button(tr('查看项目'), () => ctx.navigate(q.id), undefined, 'btn')),
      ]))] : [el('p', 'muted', tr('在左侧项目菜单中选择「新建子项目」。'))]

  const tabs = [
    { label: tr('基础与外观'), body: [generalCard, dangerSection] },
    { label: tr('执行与模型'), body: [chatSwitch, execCard, defaultsSlot] },
    { label: tr('职责与偏好'), body: [el('section', 'manage-block stack', field(tr('项目说明'), note)), mcpSwitch, accessOptions(ctx, p)] },
    { label: tr('代码与机器'), body: [limitedSwitch, members, el('small', 'muted', tr('取消限制后可用全部已登记机器。子项目仍需遵守主项目的范围。')), el('div', 'row', button(tr('前往账号与机器'), () => ctx.navigate(p.id, ctx.topic?.id, 'machines'), Cpu, 'btn'))] },
    { label: tr('子项目与协作'), body: [...subBody, ...(contacts.length ? [allowlist] : [])] },
  ]
  const error = el('p', 'error'), submit = el('button', 'btn primary', tr('保存项目设置')); submit.type = 'submit'
  const buttons = el('div', 'row wrap', error, el('div', 'grow'), submit)
  const panels = tabs.map((t) => el('div', 'stack', heading(t.label, tr('项目级设置 · ') + p.name), ...t.body))
  const syncSaveBar = () => { buttons.hidden = activeTab === 4 && !contacts.length && !dirty }
  const show = (i: number) => { activeTab = i; panels.forEach((panel, j) => { panel.hidden = i !== j; nav.children[j].classList.toggle('on', j === i) }); syncSaveBar() }
  tabs.forEach(({ label }, i) => nav.append(button(label, () => show(i)))); show(0)
  form.addEventListener('input', () => { if (initialized) { dirty = true; syncSaveBar() } })
  form.addEventListener('change', () => { if (initialized) { dirty = true; syncSaveBar() } })
  form.noValidate = true; form.append(...panels, buttons); root.classList.add('settings-layout'); root.append(nav, form)
  form.onsubmit = async (e) => {
    e.preventDefault()
    const selectedMachines = limitedEnabled ? candidates.filter((c) => c.on.checked).map((c) => c.id) : []
    if (!name.value.trim()) { show(0); error.textContent = tr('请填写项目名称'); name.focus(); return }
    if (limitedEnabled && !selectedMachines.length) { show(3); error.textContent = tr('请勾选至少一台机器。'); return }
    submit.disabled = true; error.textContent = ''
    try {
      const cleanSettings: Record<string, string> = {}
      for (const [k, v] of Object.entries(draftSettings)) if (v && !(k === 'mode' && v === 'turbo')) cleanSettings[k] = v
      await ctx.api('/api/project', {
        id: p.id, name: name.value.trim(), icon: emoji.value.trim(), ...(parent ? {} : { group: group.value.trim() }),
        note: note.value, chat: chatEnabled, mcp: mcpEnabled, contacts: contacts.filter((c) => c.on.checked).map((c) => c.project.id),
        machines: selectedMachines, node: position.value, driver: driver.value, cwd: folder.value, settings: cleanSettings,
      })
      dirty = false; await ctx.refresh(); notice(tr('项目设置已保存')); error.textContent = ''; syncSaveBar()
    } catch (ex) { error.textContent = (ex as Error).message } finally { submit.disabled = false }
  }
  return {
    update: () => {
      for (const c of candidates) { const n = liveNode(c.id); if (!n) continue; c.statusTag.className = 'machine-tag' + (n.online ? ' online' : ''); c.statusTag.textContent = n.online ? tr('在线') : tr('离线') }
      updateLoginAndDefaults(); renderDangerSection()
    },
  }
}

function files(root: HTMLElement, ctx: Context, p: Project) {
  const picker = el('input'); picker.type = 'file'; picker.hidden = picker.multiple = true
  const list = el('div', 'stack'), buttonUpload = button(tr('上传文件'), () => picker.click(), Upload, 'btn primary')
  const filter = input('', tr('按文件名筛选')), result = el('small', 'muted tabular'); filter.setAttribute('aria-label', tr('按文件名筛选'))
  list.replaceChildren(loadingState())
  root.append(pageHeader(tr('项目文件'), { subtitle: p.name, actions: [buttonUpload] }), el('div', 'files-filter-row', filter, result), picker, list)
  let items: Asset[] = [], loaded = false
  function show() {
    const filtered = items.filter((f) => f.name.toLowerCase().includes(filter.value.trim().toLowerCase()))
    result.textContent = filtered.length + tr(' 个文件')
    list.replaceChildren(dataTable([{ label: tr('文件名'), className: 'col-text' }, { label: tr('大小'), align: 'right', className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], filtered.map((f, i) => [
      el('b', '', f.name), el('span', 'file-size muted tabular', bytes(f.size)),
      el('div', 'table-actions', button(tr('预览'), () => void preview(f, filtered, i), BookText, 'btn'), download(f),
        button(tr('删除文件'), () => confirmModal(tr('确认删除文件'), tr('删除「{0}」？此操作不可撤销。', f.name), tr('删除文件'), async () => {
          await ctx.api('/api/file/delete', { project: p.id, path: f.path }); notice(tr('已删除文件')); await reload()
        }, { danger: true }), Trash2, 'btn danger')),
    ]), { empty: tr('没有匹配的文件。') }))
  }
  const reload = async (showLoading = false) => {
    if (showLoading && !loaded) list.replaceChildren(loadingState())
    try { items = await ctx.api('/api/files?project=' + encodeURIComponent(p.id)); loaded = true; show() }
    catch (e) { if (!loaded) { result.textContent = ''; list.replaceChildren(errorState(e, () => void reload(true))) } else notice(e) }
  }
  filter.oninput = () => { if (loaded) show() }
  picker.onchange = async () => {
    const queue = Array.from(picker.files || []); if (!queue.length) return
    buttonUpload.disabled = true; let succeeded = 0
    for (let i = 0; i < queue.length; i++) {
      const f = queue[i]; result.textContent = tr('正在上传 {0} / {1}…', i + 1, queue.length)
      try { await ctx.api('/api/upload?' + new URLSearchParams({ project: p.id, name: f.name }), f); succeeded++ }
      catch (e) { notice(`${f.name}: ${e instanceof Error ? e.message : String(e)}`) }
    }
    if (succeeded < queue.length && succeeded > 0) notice(tr('部分文件上传失败（成功 {0} / {1}）', succeeded, queue.length))
    picker.value = ''; buttonUpload.disabled = false; await reload()
  }
  void reload()
  return { update: () => { if (!document.querySelector('dialog[open]')) void reload() } }
}

function system(root: HTMLElement, ctx: Context) {
  root.classList.add('manage-wide')
  let revision = 0, drainPoll = 0, loaded = false, receiptsExpanded = false, receiptFilter = '', activeSection = 'sys-runtime', observer: IntersectionObserver | undefined
  const stopDrainPoll = () => { if (drainPoll) { clearTimeout(drainPoll); drainPoll = 0 } }
  const stopObserver = () => { observer?.disconnect(); observer = undefined }
  root.replaceChildren(pageHeader(tr('系统状态')), loadingState())

  function showDoctorModal(rep: DoctorReport) {
    const ok = rep.ok ?? rep.healthy ?? !(rep.issues?.length), body = el('div', 'stack')
    body.append(el('div', 'meta-row', lozenge(ok ? tr('巡检正常') : tr('发现异常'), ok ? 'success' : 'warning'), rep.checkedAt ? el('span', 'tabular', fmtDate(rep.checkedAt)) : null))
    if (Array.isArray(rep.checks) && rep.checks.length) {
      const checksCard = el('section', 'manage-block stack', el('h2', '', tr('巡检项目')))
      for (const c of rep.checks) checksCard.append(el('div', 'doctor-check-row', lozenge(c.status === 'ok' ? tr('正常') : c.status === 'warn' ? tr('告警') : tr('失败'), c.status === 'ok' ? 'success' : c.status === 'warn' ? 'warning' : 'danger'), el('div', 'grow', el('b', '', c.name), el('p', 'muted', c.message))))
      body.append(checksCard)
    }
    if (rep.storage) {
      const s = rep.storage
      const kv = (k: string, v: number) => el('div', 'kv-item', el('small', '', k), el('b', 'storage-size', bytes(v)))
      body.append(el('section', 'stack', el('h3', '', tr('存储巡检')), el('div', 'kv-grid', kv(tr('总占用'), s.totalBytes), kv(tr('数据库'), s.dbBytes + (s.walBytes ?? 0)), kv(tr('附件'), s.filesBytes), kv(tr('知识库'), s.wikiBytes), kv(tr('备份'), s.backupsBytes), kv(tr('密钥'), s.secretsBytes))))
    }
    const rawDet = el('details', 'disclosure stack', el('summary', '', tr('巡检结果')), el('pre', 'code-block', JSON.stringify(rep, null, 2))); rawDet.open = true; body.append(rawDet)
    const win = modal(tr('巡检结果'), body); win.classList.add('wiki-modal')
  }

  async function load(showLoading = false) {
    stopDrainPoll(); stopObserver(); const ticket = ++revision
    if (showLoading && !loaded) root.replaceChildren(pageHeader(tr('系统状态')), loadingState())
    try {
      const [a, maint, admitRes, passRes, deskRes, backupsRes, doctorRes, localNode] = await Promise.all([
        ctx.api<Admin>('/api/admin'),
        ctx.api<Maintenance>('/api/maintenance').catch(() => null),
        ctx.api<AdmissionItem[] | { items?: AdmissionItem[]; admissions?: AdmissionItem[] }>('/api/admissions').catch(() => null),
        ctx.api<PassphraseStatus>('/api/auth/passphrase').catch(() => null),
        ctx.api<DesktopClient[] | { clients?: DesktopClient[] }>('/api/desktop/clients').catch(() => null),
        ctx.api<BackupEntry[] | BackupsReply>('/api/backups').catch(() => null),
        ctx.api<DoctorReport>('/api/doctor').catch(() => null),
        desktopBridge.nodeStatus(),
      ])
      if (ticket !== revision || !root.isConnected) return
      const pendingAdmissions = admitRes !== null ? (Array.isArray(admitRes) ? admitRes : admitRes.items || admitRes.admissions || []).filter((x) => x.state === 'pending') : []
      const restorePending = backupsRes && !Array.isArray(backupsRes) ? backupsRes.restorePending : null

      const topHeader = pageHeader(tr('系统状态'), { subtitle: `Tycho ${a.version}${tr(' · 已运行 ')}${Math.floor(a.uptime / 60)}${tr(' 分钟 · ')}${a.connectionCount}${tr(' 台机器在线')}` })
      const kpiStrip = el('div', 'kpi-strip', kpiTile(tr('版本'), a.version), kpiTile(tr('在线节点'), `${a.connectionCount} / ${ctx.state.nodes.length}`), kpiTile(tr('执行中 / 队列'), `${maint?.active ?? 0} / ${maint?.outbox ?? 0}`), kpiTile(tr('待审批设备'), String(pendingAdmissions.length)))

      const runtimeRows: Node[] = []
      if (maint) {
        if (maint.state === 'draining') drainPoll = window.setTimeout(() => { if (ticket === revision && root.isConnected && !document.querySelector('dialog[open]')) void load() }, 1500)
        const stateLabel = maint.state === 'paused' ? tr('已暂停') : maint.state === 'draining' ? tr('排空中') : tr('运行中')
        const summary = tr('在途 {0} · 队列 {1} · 跨机操作 {2} · 移交 {3} · IM {4}', maint.active, maint.outbox, maint.operations, maint.transfers, maint.imOutbox ?? 0)
        const runMaint = async (payload: object) => { await ctx.api('/api/maintenance', payload); if (ticket === revision && root.isConnected) await load() }
        const maintActions = maint.state === 'running'
          ? [button(tr('进入排空'), () => void runMaint({ action: 'drain', graceful: true }).catch(notice), undefined, 'btn'),
             button(tr('立即暂停'), () => confirmModal(tr('确认进入维护暂停'), tr('暂停后将拒绝新写入与定时触发，已有独立原生会话不受影响。'), tr('立即暂停'), () => runMaint({ action: 'drain' }), { danger: true }), undefined, 'btn danger')]
          : [button(tr('恢复接单'), () => void runMaint({ action: 'resume' }).catch(notice), undefined, 'btn primary')]
        runtimeRows.push(settingRow(tr('维护与排空'), el('div', 'row wrap', ...maintActions), { desc: summary, badge: lozenge(stateLabel, maint.state === 'running' ? 'success' : 'warning') }))
      }
      if (doctorRes !== null || backupsRes !== null) {
        const ok = doctorRes ? (doctorRes.ok ?? doctorRes.healthy ?? !(doctorRes.issues?.length)) : true
        const doctorBtn = button(tr('运行巡检'), async () => { doctorBtn.disabled = true; try { showDoctorModal(await ctx.api<DoctorReport>('/api/doctor?storage=1')) } catch (ex) { notice(ex) } finally { doctorBtn.disabled = false } }, undefined, 'btn')
        runtimeRows.push(settingRow(tr('系统巡检'), doctorBtn, { desc: doctorRes?.checkedAt ? tr('更新于 {0}', fmtDate(doctorRes.checkedAt)) : undefined, badge: doctorRes ? lozenge(ok ? tr('巡检正常') : tr('发现异常'), ok ? 'success' : 'warning') : undefined }))
      }
      const runtimeSec = el('section', 'system-section', secHead('h2', tr('运行与维护')), runtimeRows.length ? settingsGroup(...runtimeRows) : null); runtimeSec.id = 'sys-runtime'

      const secParts: HTMLElement[] = [secHead('h2', tr('设备与安全'))]
      if (admitRes !== null) {
        const admitRows: Node[] = pendingAdmissions.map((item) => {
          const kindLabel = item.kind === 'node' ? tr('执行节点') : tr('浏览器'), nodeIdInput = item.kind === 'node' ? input('', tr('节点编号')) : null
          if (nodeIdInput) { nodeIdInput.classList.add('admit-node-input'); nodeIdInput.setAttribute('aria-label', tr('节点 ID（可选，留空自动分配）')) }
          const decide = async (decision: 'approve' | 'deny') => {
            await ctx.api('/api/admissions/decide', { id: item.id, code: item.code, decision, ...(decision === 'approve' && nodeIdInput?.value.trim() ? { nodeId: nodeIdInput.value.trim() } : {}) })
            if (ticket === revision && root.isConnected) await load()
          }
          return settingRow(`${tr('准入码 {0}', item.code)} · ${kindLabel}`, el('div', 'row wrap', nodeIdInput, button(tr('拒绝'), () => void decide('deny').catch(notice), undefined, 'btn danger'), button(tr('批准'), () => void decide('approve').catch(notice), undefined, 'btn primary')), { desc: `${item.nodeName || item.device || kindLabel} · ${tr('到期时间 ')}${fmtDate(item.expiresAt)}` })
        })
        secParts.push(secHead('h3', tr('新设备准入（6位码）'), pendingAdmissions.length ? lozenge(String(pendingAdmissions.length), 'warning') : null),
          admitRows.length ? settingsGroup(...admitRows) : el('section', 'manage-block', el('small', 'muted', tr('暂无待批准的设备请求。'))))
      }
      if (passRes !== null) {
        const setPass = () => {
          const pwd = input('', tr('输入新口令（至少 8 位）'), true); pwd.type = 'password'; pwd.minLength = 8
          const err = el('p', 'error'), save = el('button', 'btn primary', tr('保存')); save.type = 'submit'
          const f = el('form', 'form', field(tr('登录口令'), pwd), err, modalActions(save, button(tr('取消'), () => d.close(), undefined, 'btn'))), d = modal(passRes.configured ? tr('修改口令') : tr('设置口令'), f)
          f.onsubmit = async (e) => {
            e.preventDefault(); save.disabled = true; err.textContent = ''
            try { await ctx.api('/api/auth/passphrase', { passphrase: pwd.value }); d.close(); notice(tr('已更新登录口令')); if (ticket === revision && root.isConnected) await load() }
            catch (ex) { err.textContent = (ex as Error).message; save.disabled = false }
          }
        }
        const passActions: HTMLElement[] = [button(passRes.configured ? tr('修改口令') : tr('设置口令'), setPass, undefined, 'btn')]
        if (passRes.configured) passActions.push(button(tr('清除口令'), () => confirmModal(tr('确认清除登录口令'), tr('清除后仅可使用连接密钥或 6 位设备码登录。'), tr('清除口令'), async () => { await ctx.api('/api/auth/passphrase', { clear: true }); notice(tr('已清除登录口令')); if (ticket === revision && root.isConnected) await load() }, { danger: true }), undefined, 'btn danger'))
        secParts.push(settingsGroup(settingRow(tr('登录口令'), el('div', 'row wrap', ...passActions), {
          desc: passRes.configured && passRes.updatedAt ? tr('更新于 {0}', fmtDate(passRes.updatedAt)) : tr('可与连接密钥并行使用，仅保存 scrypt 哈希文件，不写入数据库。'),
          badge: lozenge(passRes.configured ? tr('已设置登录口令') : tr('未设置登录口令'), passRes.configured ? 'success' : 'neutral'),
        })))
      }
      if (deskRes !== null || localNode) {
        const clients = deskRes ? (Array.isArray(deskRes) ? deskRes : deskRes.clients || []) : []
        secParts.push(secHead('h3', tr('已绑定桌面端'), localNode?.running ? lozenge(tr('本机执行节点运行中'), 'success') : null),
          dataTable([{ label: tr('设备名称'), className: 'col-text' }, { label: tr('平台'), className: 'col-nowrap' }, { label: tr('标识'), className: 'col-nowrap' }, { label: tr('绑定时间'), className: 'col-nowrap' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], clients.map((c) => {
            const revoked = Boolean(c.revokedAt)
            return [el('b', '', c.name || c.platform), el('span', 'muted', c.platform), el('div', 'meta-row', idChip(c.installId, { prefix: tr('桌面端标识') }), c.nodeId ? idChip(c.nodeId, { prefix: tr('节点编号') }) : null), el('span', 'muted tabular', fmtDate(c.boundAt)), lozenge(revoked ? tr('已永久吊销') : tr('已绑定'), revoked ? 'danger' : 'success'),
              el('div', 'table-actions', !revoked ? button(tr('永久吊销'), () => confirmModal(tr('确认永久吊销桌面端'), tr('吊销后该桌面端标识将永久失效，无法重新绑定。确认继续？'), tr('永久吊销'), async () => { await ctx.api('/api/desktop/revoke', { installId: c.installId }); notice(tr('已永久吊销桌面端')); if (ticket === revision && root.isConnected) await load() }, { danger: true }), undefined, 'btn danger') : null)]
          }), { empty: tr('暂无已绑定的桌面端。') }))
      }
      secParts.push(secHead('h3', tr('已登录的控制台')), dataTable([{ label: tr('设备'), className: 'col-text' }, { label: tr('到期时间'), className: 'col-nowrap' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], a.sessions.map((s) => [
        el('b', '', s.device), el('span', 'muted tabular', fmtDate(s.expires)), s.current ? lozenge(tr('当前设备'), 'info') : lozenge(tr('已登录'), 'neutral'),
        el('div', 'table-actions', !s.current ? button(tr('结束登录'), () => confirmModal(tr('结束登录'), s.device, tr('确认结束'), async () => { await ctx.api('/api/revoke', { id: s.id }); if (ticket === revision && root.isConnected) await load() }, { danger: true }), undefined, 'btn danger') : null),
      ])))
      const securitySec = el('section', 'system-section', ...secParts); securitySec.id = 'sys-security'

      const backupParts: HTMLElement[] = []
      if (restorePending) {
        const confirmBtn = button(tr('确认恢复并重新启用定时'), async () => { confirmBtn.disabled = true; try { const res = await ctx.api<{ enabledRules?: number }>('/api/restore/confirm', { enableRules: true }); notice(tr('已确认恢复并重新启用 {0} 条定时', res?.enabledRules ?? 0)); await load() } catch (ex) { notice(ex); confirmBtn.disabled = false } }, undefined, 'btn primary')
        backupParts.push(el('div', 'module-callout warning', el('div', 'grow stack', el('b', '', tr('恢复后待确认')), el('span', '', tr('系统已从备份恢复，定时任务当前处于暂停状态。请核对数据后确认恢复。'))), confirmBtn))
      }
      const backups = backupsRes ? (Array.isArray(backupsRes) ? backupsRes : backupsRes.backups || backupsRes.items || []) : []
      const backupBtn = button(tr('立即备份'), async () => { backupBtn.disabled = true; try { await ctx.api('/api/backup', {}); notice(tr('已创建在线备份')); if (ticket === revision && root.isConnected) await load() } catch (ex) { notice(ex) } finally { backupBtn.disabled = false } }, undefined, 'btn primary')
      backupParts.push(secHead('h2', tr('在线备份与巡检'), backupBtn), dataTable([{ label: tr('备份'), className: 'col-text' }, { label: tr('时间'), className: 'col-nowrap' }, { label: tr('数据库'), align: 'right', className: 'col-nowrap' }, { label: tr('附件/知识库'), className: 'col-nowrap' }, { label: tr('路径'), className: 'col-path' }], backups.slice(0, 12).map((b) => {
        const ts = b.createdAt || b.at, counts = [b.fileCount != null ? tr('附件 {0} 个', b.fileCount) : '', b.wikiCount != null ? tr('知识库 {0} 个', b.wikiCount) : ''].filter(Boolean).join(' · ')
        return [el('b', '', b.label || b.name || b.id || 'backup'), el('span', 'muted tabular', ts ? fmtDate(ts) : '—'), el('span', 'tabular', b.dbSize != null ? bytes(b.dbSize) : '—'), el('span', 'muted tabular', counts || '—'), b.path ? el('code', 'machine-path-code', b.path) : el('span', 'muted', '—')]
      }), { empty: tr('暂未发现备份记录。') }))
      const backupsSec = el('section', 'system-section', ...backupParts); backupsSec.id = 'sys-backups'

      const statusMap: Record<string, string> = { pending: tr('等待投递'), unconfirmed: tr('尚未确认送达'), failed: tr('失败'), ack: tr('已送达'), delivered: tr('已投递'), end: tr('已结束'), start: tr('已开始'), completed: tr('已完成') }
      const filterSel = select([['', tr('全部状态')], ...[...new Set(a.receipts.map((r) => r.state))].map((s): [string, string] => [s, statusMap[s] || s])], receiptFilter)
      filterSel.classList.add('receipt-filter'); filterSel.setAttribute('aria-label', tr('状态'))
      const receiptBody = el('div', 'stack'), receiptHeadTitle = el('h2', 'grow')
      const renderReceipts = () => {
        const filtered = receiptFilter ? a.receipts.filter((r) => r.state === receiptFilter) : a.receipts
        receiptHeadTitle.textContent = tr('最近投递记录 · ') + filtered.length
        const shown = receiptsExpanded ? filtered : filtered.slice(0, 15)
        const toggleBtn = filtered.length > 15 ? el('div', 'row', button(receiptsExpanded ? tr('收起至前 {0} 条', 15) : tr('展开全部（{0}）', filtered.length), () => { receiptsExpanded = !receiptsExpanded; renderReceipts() }, undefined, 'btn')) : null
        receiptBody.replaceChildren(dataTable([{ label: tr('话题'), className: 'col-text' }, { label: tr('时间'), className: 'col-nowrap' }, { label: tr('回执'), className: 'col-nowrap' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], shown.map((r) => {
          const t = ctx.state.topics.find((x) => x.id === r.topic), tone = r.state === 'failed' ? 'danger' : r.state === 'unconfirmed' ? 'warning' : ['ack', 'delivered', 'completed', 'end'].includes(r.state) ? 'success' : 'neutral'
          return [el('b', '', t?.name || tr('已关闭话题')), el('span', 'muted tabular', fmtDate(r.at)), idChip(r.id, { prefix: tr('回执编号') }), lozenge(statusMap[r.state] || r.state, tone), el('div', 'table-actions', t ? button(tr('查看'), () => ctx.navigate(t.project, t.id), undefined, 'btn') : null)]
        }), { empty: tr('暂无投递记录。') }), ...(toggleBtn ? [toggleBtn] : []))
      }
      filterSel.onchange = () => { receiptFilter = filterSel.value; receiptsExpanded = false; renderReceipts() }
      renderReceipts()
      const receiptsSec = el('section', 'system-section', el('div', 'section-head', receiptHeadTitle, filterSel), receiptBody); receiptsSec.id = 'sys-receipts'

      const secDefs = [
        { id: 'sys-runtime', label: tr('运行与维护'), sec: runtimeSec, badge: null as HTMLElement | null },
        { id: 'sys-security', label: tr('设备与安全'), sec: securitySec, badge: pendingAdmissions.length ? lozenge(String(pendingAdmissions.length), 'warning') : null },
        { id: 'sys-backups', label: tr('备份与恢复'), sec: backupsSec, badge: restorePending ? lozenge('!', 'warning') : null },
        { id: 'sys-receipts', label: tr('投递日志'), sec: receiptsSec, badge: a.receipts.length ? lozenge(String(a.receipts.length), 'neutral') : null },
      ]
      const railBtns = new Map<string, HTMLButtonElement>()
      const setActive = (id: string) => { activeSection = id; for (const [k, b] of railBtns) { b.classList.toggle('on', k === id); if (k === id) b.setAttribute('aria-current', 'location'); else b.removeAttribute('aria-current') } }
      const rail = el('nav', 'subnav-rail'); rail.setAttribute('aria-label', tr('系统分区导航'))
      for (const def of secDefs) {
        if (def.badge) def.badge.classList.add('subnav-badge')
        const b = button(def.label, () => { setActive(def.id); def.sec.scrollIntoView({ behavior: 'smooth', block: 'start' }) })
        if (def.badge) b.append(def.badge)
        railBtns.set(def.id, b); rail.append(b)
      }
      setActive(activeSection); loaded = true
      root.replaceChildren(topHeader, kpiStrip, el('div', 'subnav-shell', rail, el('div', 'subnav-content', runtimeSec, securitySec, backupsSec, receiptsSec)))

      if (typeof IntersectionObserver !== 'undefined') {
        observer = new IntersectionObserver((entries) => {
          const visible = entries.filter((e) => e.isIntersecting).sort((x, y) => x.boundingClientRect.top - y.boundingClientRect.top)
          if (visible[0]?.target?.id) setActive(visible[0].target.id)
        }, { root: root.closest('.module') || document.getElementById('view'), rootMargin: '-12% 0px -65% 0px', threshold: 0 })
        for (const def of secDefs) observer.observe(def.sec)
      }
    } catch (e) {
      if (ticket !== revision || !root.isConnected) return
      if (!loaded) root.replaceChildren(pageHeader(tr('系统状态')), errorState(e, () => void load(true)))
      else notice(e)
    }
  }
  void load()
  return { dispose: () => { revision++; stopDrainPoll(); stopObserver() }, update: () => { if (!document.querySelector('dialog[open]')) void load() } }
}

export function mount(root: HTMLElement, view: string, ctx: Context) {
  const content = el('div', 'manage stack'); root.replaceChildren(content)
  const disposers: (() => void)[] = [], updaters: (() => void)[] = []
  if (view === 'machines') { const m = machines(content, ctx); disposers.push(m.dispose); updaters.push(m.update) }
  if (view === 'settings' && ctx.project) { const s = projectSettings(content, ctx, ctx.project); updaters.push(s.update) }
  if (view === 'files' && ctx.project) {
    content.classList.add('manage-wide')
    const left = el('div', 'files-col'), right = el('div', 'files-col')
    content.append(el('div', 'files-workspace', left, right))
    const f = files(left, ctx, ctx.project), t = mountTransfer(right, ctx)
    disposers.push(t.dispose); updaters.push(f.update, t.update)
  }
  if (view === 'system') { const sys = system(content, ctx); disposers.push(sys.dispose); updaters.push(sys.update) }
  return { dispose: () => { for (const fn of disposers) fn(); content.remove() }, update: () => { for (const fn of updaters) fn() } }
}
