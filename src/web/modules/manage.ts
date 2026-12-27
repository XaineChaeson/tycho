import { Archive, ArchiveRestore, ArrowUp, BookText, ChevronRight, Cpu, FileText, Folder, FolderOpen, FolderPlus, LogIn, Pencil, RefreshCw, Trash2, Upload, UserRound, Users } from 'lucide'
import type { Context, Driver, FileRef, Machine, Project } from '../../contracts/api.ts'
import { groups } from '../../modules/identity/groups.ts'
import { download, preview } from '../content.ts'
import { desktopBridge } from '../desktop.ts'
import { fmtDate, tr } from '../i18n.ts'
import { button, confirmModal, el, errorState, field, icon, idChip, input, loadingState, lozenge, modal, modalActions, notice, pageHeader, select, tool } from '../ui.ts'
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
const blockHead = (title: string, ...extras: (HTMLElement | false | null | undefined)[]) => el('div', 'manage-block-head row wrap', el('h2', 'grow', title), ...extras)
function line(label: string, detail: string | Node | false | null | undefined, ...actions: (HTMLElement | false | null | undefined)[]) {
  const detailNode = typeof detail === 'string' ? (detail ? el('p', 'muted tabular', detail) : null) : detail || null
  return el('div', 'manage-line row wrap', el('div', 'grow', el('b', '', label), detailNode), ...actions.filter((a): a is HTMLElement => Boolean(a)))
}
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
function signInButton(ctx: Context, node: Machine, d: Driver, refresh: () => void) {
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
      const sep = folder.path.includes('\\') ? '\\' : '/'
      const joinPath = (name: string) => (folder.path.endsWith(sep) ? folder.path : folder.path + sep) + name
      const result = el('div', 'file-list')
      for (const name of folder.folders) {
        const fullPath = joinPath(name)
        const openBtn = button(name, () => void read(fullPath), Folder, 'dir-entry'); openBtn.append(icon(ChevronRight, 14))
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
  const tabs = el('div', 'manage-tabs row'), list = el('div', 'stack'), accountsSlot = el('div', 'stack')
  root.append(tabs, list, accountsSlot)
  const accountsHandle = mountAccounts(accountsSlot, ctx)
  let current: 'accounts' | 'nodes' = 'accounts', accessRev = 0
  const openNodes = new Set<string>()
  let accessMap = new Map<string, NodeAccessRow>()

  const loadAccess = async () => {
    const ticket = ++accessRev
    try {
      const rows = await ctx.api<NodeAccessRow[]>('/api/operations/node-access')
      if (ticket !== accessRev || !root.isConnected) return
      accessMap = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.nodeId, r]))
      if (current === 'nodes') render()
    } catch { /* optional */ }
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
        await ctx.refresh(); await loadAccess(); render()
        if (failures.length) notice(`${tr('刷新失败')}: ${failures.join('; ')}`)
      } catch (e) { notice(e) } finally { reprobeBtn.disabled = false }
    })
    tabs.replaceChildren(...([['accounts', tr('账号')], ['nodes', tr('机器节点')]] as const).map(([id, label]) =>
      button(label, () => { current = id; render(); if (id === 'nodes') void loadAccess(); else accountsHandle.update() }, id === 'accounts' ? UserRound : Cpu, id === current ? 'on' : '')), el('div', 'grow'), reprobeBtn)
    accountsSlot.hidden = current !== 'accounts'
    if (!nodes.length) { list.replaceChildren(heading(tr('尚无执行机器'), tr('在执行机连接此 Host 后，刷新查看原生工具和工作目录。'))); return }
    list.replaceChildren()
    if (current === 'nodes') {
      list.append(pageHeader(tr('在线机器与并发'), { subtitle: `${nodes.filter((n) => n.online).length} / ${nodes.length}${tr(' 台在线')}` }))
      for (const n of nodes) {
        const access = accessMap.get(n.id), paired = access?.paired ?? null, matched = accessMatched(n, access)
        const details = el('details', 'manage-block', el('summary', '', el('span', 'grow', `${n.name} · ${n.platform}`), tag(n.online),
          paired && !matched ? lozenge(tr('指纹已变化'), 'warning') : null,
          n.versionMismatch ? lozenge(tr('版本不一致 · {0}', n.version || '?'), 'warning') : n.version ? el('small', 'muted tabular', tr('版本 {0}', n.version)) : null))
        details.open = openNodes.has(n.id) || nodes.length === 1 || Boolean(paired && !matched)
        details.ontoggle = () => { if (details.open) openNodes.add(n.id); else openNodes.delete(n.id) }
        let savedMode: NodeAccessMode = paired?.accessMode ?? 'default_paired'
        const modeSelect = select([['default_paired', tr('默认配对')], ['restricted', tr('仅项目显式授权')], ['none', tr('禁用跨机操作')]], savedMode)
        modeSelect.setAttribute('aria-label', tr('跨机访问策略')); modeSelect.disabled = !n.user
        const saveAccess = async (toast: string) => {
          openNodes.add(n.id); const nextMode = modeSelect.value as NodeAccessMode; modeSelect.disabled = reverifyBtn.disabled = true
          try {
            const updated = await ctx.api<PairedNodeUser>('/api/operations/node-access', { node: n.id, accessMode: nextMode })
            savedMode = updated.accessMode; accessMap.set(n.id, { nodeId: n.id, currentUser: n.user, currentPlatform: n.platform, paired: updated, matched: true })
            notice(toast); render()
          } catch (e) { modeSelect.value = savedMode; notice(e); modeSelect.disabled = reverifyBtn.disabled = !n.user }
        }
        modeSelect.onchange = () => { void saveAccess(tr('已更新机器访问策略')) }
        const reverifyBtn = button(tr('重新核验指纹'), () => void saveAccess(tr('已重新核验机器指纹')), RefreshCw, 'btn'); reverifyBtn.disabled = !n.user
        const fpStatus = !paired ? lozenge(tr('尚未核验'), 'neutral') : matched ? lozenge(tr('已核验'), 'success') : lozenge(tr('指纹已变化'), 'warning')
        const liveDesc = [n.user, n.platform].filter(Boolean).join(' · '), pairedDesc = paired ? [paired.user, paired.platform].filter(Boolean).join(' · ') : ''
        details.append(line(tr('跨机操作与用户指纹'), [liveDesc, pairedDesc && pairedDesc !== liveDesc ? pairedDesc : '', paired?.verifiedAt ? tr('核验于 {0}', fmtDate(paired.verifiedAt)) : ''].filter(Boolean).join(' · '), fpStatus, modeSelect, reverifyBtn))
        for (const d of n.drivers) details.append(line([d.label, d.version].filter(Boolean).join(' '), [d.account, loginState(d)].filter(Boolean).join(' · '), signInButton(ctx, n, d, render)))
        for (const path of n.folders) { const b = button(tr('浏览'), () => directory(ctx, n, path), FolderOpen, 'btn'); b.disabled = !n.online; details.append(line(path, tr('工作目录'), b)) }
        list.append(details)
      }
      return
    }
    list.append(pageHeader(tr('Harness 与账号'), { subtitle: tr('同一身份在各台机器上的登录列在一起。登录与切换对话相互独立。') }))
    const grouped = groups(nodes)
    if (!grouped.length) list.append(el('p', 'muted', tr('机器尚未报告可用工具。')))
    for (const { members: group } of grouped) {
      const card = el('section', 'manage-block', el('h2', 'row', icon(UserRound), accountLabel(group[0].driver)))
      for (const { node, driver } of group) card.append(line(node.name, [driver.version, loginState(driver)].filter(Boolean).join(' · '), tag(node.online), signInButton(ctx, node, driver, render)))
      list.append(card)
    }
  }
  render(); void loadAccess()
  return {
    dispose: () => { accessRev++; accountsHandle.dispose() },
    update: () => { render(); if (current === 'nodes') void loadAccess(); else accountsHandle.update() },
  }
}

function accessOptions(ctx: Context, p: Project) {
  const status = el('small', 'muted')
  const create = button(tr('生成外部连接'), async () => {
    create.disabled = true
    try {
      const reply = await ctx.api<{ secret: string }>('/api/mcp', { project: p.id })
      const grant = input(reply.secret); grant.readOnly = true; grant.type = 'password'; grant.autocomplete = 'off'
      const copy = button(tr('复制密钥'), async () => {
        try { await navigator.clipboard.writeText(grant.value); copy.textContent = tr('已复制') } catch { grant.type = 'text'; grant.select() }
      }, undefined, 'btn primary')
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
  const name = input(p.name, '', true), emoji = input(p.icon), group = input(p.group)
  const note = el('textarea'); note.rows = 6; note.value = p.note || ''
  const chat = check(p.chat !== false), mcp = check(!!p.mcp)
  const contacts = ctx.state.projects.filter((q) => q.id !== p.id && !q.archived).map((q) => ({ project: q, on: check(p.contacts?.includes(q.id) || false) }))
  const allowlist = el('section', 'manage-block stack', el('h2', '', tr('允许联系的项目')),
    ...contacts.map(({ project: q, on }) => el('label', 'check-row', on, q.parent ? (ctx.state.projects.find((x) => x.id === q.parent)?.name || tr('主项目')) + ' · ' + q.name : q.name)))
  const limited = check(!!p.machines?.length)
  const candidates = getNodes().map((n) => ({ id: n.id, on: check(p.machines?.includes(n.id) || false), statusTag: tag(n.online) }))
  const members = el('div', 'stack'), position = select([]), driver = select([]), folder = select([]), login = el('div', 'row wrap')
  let initialized = false, dirty = false, activeTab = 0
  const liveNode = (id: string) => getNodes().find((n) => n.id === id)
  const currentNode = () => liveNode(position.value)
  const currentDriver = () => currentNode()?.drivers.find((d) => d.id === driver.value)

  function updateLogin() {
    const n = currentNode(), d = currentDriver()
    login.replaceChildren()
    if (n && d) login.append(el('small', 'grow muted', `${n.name} · ${loginState(d)}`), signInButton(ctx, n, d, updateLogin))
  }
  function chooseMachine(useInitial = false) {
    const n = currentNode()
    const prevDriver = useInitial ? (n && n.id === p.node ? p.driver || '' : '') : driver.value
    const prevFolder = useInitial ? (n && n.id === p.node ? p.cwd || '' : '') : folder.value
    const validDriver = n?.drivers.some((d) => d.id === prevDriver) ? prevDriver : ''
    const validFolder = n?.folders.includes(prevFolder) ? prevFolder : ''
    driver.replaceChildren(new Option(tr('使用机器默认工具'), '', false, validDriver === ''), ...(n?.drivers.map((d) => new Option(accountLabel(d), d.id, false, d.id === validDriver)) ?? []))
    folder.replaceChildren(new Option(tr('使用机器默认目录'), '', false, validFolder === ''), ...(n?.folders.map((path) => new Option(path, path, false, path === validFolder)) ?? []))
    driver.disabled = folder.disabled = !n; updateLogin()
  }
  function chooseScope(useInitial = false) {
    members.hidden = !limited.checked
    const selected = useInitial ? p.node || '' : position.value
    const eligible = candidates.filter((c) => !limited.checked || c.on.checked).map((c) => liveNode(c.id)).filter((n): n is Machine => Boolean(n))
    const validSelected = eligible.some((n) => n.id === selected) ? selected : ''
    position.replaceChildren(new Option(tr('跟随可用机器'), '', false, validSelected === ''), ...eligible.map((n) => new Option(n.name + (n.online ? '' : tr(' · 离线')), n.id, false, n.id === validSelected)))
    chooseMachine(useInitial)
  }
  for (const c of candidates) {
    const n = liveNode(c.id); if (!n) continue
    members.append(el('div', 'row wrap', el('label', 'check-row grow', c.on, n.name), c.statusTag))
    c.on.onchange = () => { dirty = true; chooseScope(false); syncSaveBar() }
  }
  limited.onchange = () => { dirty = true; chooseScope(false); syncSaveBar() }
  position.onchange = () => { dirty = true; chooseMachine(false); syncSaveBar() }
  driver.onchange = () => { dirty = true; updateLogin(); syncSaveBar() }
  chooseScope(true); initialized = true

  const archiveCard = el('section', 'danger-card')
  function renderArchiveCard() {
    const latest = getProject()
    archiveCard.replaceChildren(el('h2', '', tr('高级与归档')),
      el('p', 'muted', tr('归档后项目将从主列表隐藏，关联定时规则也会暂停。可在左侧「已归档项目」中恢复。')),
      el('div', 'row wrap', latest.archived
        ? button(tr('取消归档'), async () => { await ctx.api('/api/project', { id: latest.id, archived: false }); await ctx.refresh(); notice(tr('已恢复项目「{0}」', latest.name)); renderArchiveCard() }, ArchiveRestore, 'btn primary')
        : button(tr('归档项目'), () => confirmModal(tr('归档项目'), tr('确定归档「{0}」？子项目与定时规则将停止自动执行，可随时从已归档项目恢复。', latest.name), tr('归档项目'), async () => {
            await ctx.api('/api/project', { id: latest.id, archived: true }); await ctx.refresh(); notice(tr('已归档项目「{0}」', latest.name))
            const next = ctx.state.projects.find((x) => !x.archived && x.id !== latest.id); ctx.navigate(next?.id || '', undefined, next ? 'chat' : 'overview')
          }, { danger: true }), Archive, 'btn danger')))
  }
  renderArchiveCard()

  const generalFields: HTMLElement[] = [field(tr('项目名称'), name), field(tr('项目图标'), emoji)]
  if (!parent) generalFields.push(field(tr('项目分组'), group))
  generalFields.push(archiveCard)
  const tabs = [
    { label: tr('基础与外观'), body: generalFields },
    { label: tr('执行与模型'), body: [el('label', 'check-row', chat, tr('启用对话与定时')), field(tr('运行位置'), position), field(tr('Harness 与账号'), driver), field(tr('对话工作目录'), folder), login, el('small', 'muted', tr('这些设置用于新对话，正在运行的回合沿用原生设置。可在对话中切换原生模型和权限。'))] },
    { label: tr('职责与偏好'), body: [field(tr('项目说明'), note), el('label', 'check-row', mcp, tr('启用项目 MCP')), accessOptions(ctx, p)] },
    { label: tr('代码与机器'), body: [el('label', 'check-row', limited, tr('仅允许已勾选的执行机器')), members, el('small', 'muted', tr('取消限制后可用全部已登记机器。子项目仍需遵守主项目的范围。')), button(tr('前往账号与机器'), () => ctx.navigate(p.id, ctx.topic?.id, 'machines'), Cpu, 'btn')] },
    { label: tr('子项目与协作'), body: parent ? [button(tr('主项目 · ') + parent.name, () => ctx.navigate(parent.id, undefined, 'settings'), Users, 'btn')] : ctx.state.projects.filter((q) => q.parent === p.id && !q.archived).map((q) => button(q.name, () => ctx.navigate(q.id), Users, 'btn')) },
  ]
  const error = el('p', 'error'), submit = el('button', 'btn primary', tr('保存项目设置')); submit.type = 'submit'
  const buttons = el('div', 'row wrap', error, el('div', 'grow'), submit)
  const panels = tabs.map((t) => el('div', 'stack', heading(t.label, tr('项目级设置 · ') + p.name), ...t.body))
  if (!tabs.at(-1)!.body.length) panels.at(-1)!.append(el('p', 'muted', tr('在左侧项目菜单中选择「新建子项目」。')))
  if (contacts.length) panels.at(-1)!.append(allowlist)
  const syncSaveBar = () => { buttons.hidden = activeTab === 4 && !contacts.length && !dirty }
  const show = (i: number) => { activeTab = i; panels.forEach((panel, j) => { panel.hidden = i !== j; nav.children[j].classList.toggle('on', j === i) }); syncSaveBar() }
  tabs.forEach(({ label }, i) => nav.append(button(label, () => show(i)))); show(0)
  form.addEventListener('input', () => { if (initialized) { dirty = true; syncSaveBar() } })
  form.addEventListener('change', () => { if (initialized) { dirty = true; syncSaveBar() } })
  form.noValidate = true; form.append(...panels, buttons); root.classList.add('settings-layout'); root.append(nav, form)
  form.onsubmit = async (e) => {
    e.preventDefault()
    const selectedMachines = limited.checked ? candidates.filter((c) => c.on.checked).map((c) => c.id) : []
    if (!name.value.trim()) { show(0); error.textContent = tr('请填写项目名称'); name.focus(); return }
    if (limited.checked && !selectedMachines.length) { show(3); error.textContent = tr('请勾选至少一台机器。'); return }
    submit.disabled = true; error.textContent = ''
    try {
      await ctx.api('/api/project', {
        id: p.id, name: name.value.trim(), icon: emoji.value.trim(), ...(parent ? {} : { group: group.value.trim() }),
        note: note.value, chat: chat.checked, mcp: mcp.checked, contacts: contacts.filter((c) => c.on.checked).map((c) => c.project.id),
        machines: selectedMachines, node: position.value, driver: driver.value, cwd: folder.value,
      })
      dirty = false; await ctx.refresh(); notice(tr('项目设置已保存')); error.textContent = ''; syncSaveBar()
    } catch (ex) { error.textContent = (ex as Error).message } finally { submit.disabled = false }
  }
  return {
    update: () => {
      for (const c of candidates) { const n = liveNode(c.id); if (!n) continue; c.statusTag.className = 'machine-tag' + (n.online ? ' online' : ''); c.statusTag.textContent = n.online ? tr('在线') : tr('离线') }
      updateLogin(); renderArchiveCard()
    },
  }
}

function files(root: HTMLElement, ctx: Context, p: Project) {
  const picker = el('input'); picker.type = 'file'; picker.hidden = picker.multiple = true
  const list = el('div', 'stack'), buttonUpload = button(tr('上传文件'), () => picker.click(), Upload, 'btn primary')
  const filter = input('', tr('按文件名筛选')), result = el('small', 'muted tabular')
  filter.setAttribute('aria-label', tr('按文件名筛选'))
  list.replaceChildren(loadingState())
  root.append(pageHeader(tr('项目文件'), { subtitle: p.name, actions: [buttonUpload] }), filter, result, picker, list)
  let items: Asset[] = [], loaded = false
  function show() {
    const filtered = items.filter((f) => f.name.toLowerCase().includes(filter.value.trim().toLowerCase()))
    result.textContent = filtered.length + tr(' 个文件')
    const box = el('div', 'manage-block', ...filtered.map((f, i) => line(f.name, bytes(f.size), button(tr('预览'), () => void preview(f, filtered, i), BookText, 'btn'), download(f),
      button(tr('删除文件'), () => confirmModal(tr('确认删除文件'), tr('删除「{0}」？此操作不可撤销。', f.name), tr('删除文件'), async () => {
        await ctx.api('/api/file/delete', { project: p.id, path: f.path }); notice(tr('已删除文件')); await reload()
      }, { danger: true }), Trash2, 'btn danger'))))
    if (!filtered.length) box.append(el('small', 'muted', tr('没有匹配的文件。')))
    list.replaceChildren(box)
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
  let revision = 0, drainPoll = 0, receiptsOpen = false, loaded = false
  const stopDrainPoll = () => { if (drainPoll) { clearTimeout(drainPoll); drainPoll = 0 } }
  root.replaceChildren(pageHeader(tr('系统状态')), loadingState())
  function showDoctorModal(rep: DoctorReport) {
    const ok = rep.ok ?? rep.healthy ?? !(rep.issues?.length), body = el('div', 'stack')
    body.append(el('div', 'meta-row', lozenge(ok ? tr('巡检正常') : tr('发现异常'), ok ? 'success' : 'warning'), rep.checkedAt ? el('span', 'tabular', fmtDate(rep.checkedAt)) : null))
    if (Array.isArray(rep.checks) && rep.checks.length) {
      const checksCard = el('section', 'manage-block stack', el('h2', '', tr('巡检项目')))
      for (const c of rep.checks) {
        checksCard.append(el('div', 'doctor-check-row', lozenge(c.status === 'ok' ? tr('正常') : c.status === 'warn' ? tr('告警') : tr('失败'), c.status === 'ok' ? 'success' : c.status === 'warn' ? 'warning' : 'danger'),
          el('div', 'grow', el('b', '', c.name), el('p', 'muted', c.message))))
      }
      body.append(checksCard)
    }
    if (rep.storage) {
      const s = rep.storage
      body.append(el('section', 'stack', el('h3', '', tr('存储巡检')), el('div', 'kv-grid',
        el('div', 'kv-item', el('small', '', tr('总占用')), el('b', 'storage-size', bytes(s.totalBytes))),
        el('div', 'kv-item', el('small', '', tr('数据库')), el('b', 'storage-size', bytes(s.dbBytes + (s.walBytes ?? 0)))),
        el('div', 'kv-item', el('small', '', tr('附件')), el('b', 'storage-size', bytes(s.filesBytes))),
        el('div', 'kv-item', el('small', '', tr('知识库')), el('b', 'storage-size', bytes(s.wikiBytes))),
        el('div', 'kv-item', el('small', '', tr('备份')), el('b', 'storage-size', bytes(s.backupsBytes))),
        el('div', 'kv-item', el('small', '', tr('密钥')), el('b', 'storage-size', bytes(s.secretsBytes))))))
    }
    const rawDet = el('details', 'disclosure stack', el('summary', '', tr('巡检结果')), el('pre', 'code-block', JSON.stringify(rep, null, 2)))
    rawDet.open = true; body.append(rawDet)
    const win = modal(tr('巡检结果'), body); win.classList.add('wiki-modal')
  }

  async function load(showLoading = false) {
    stopDrainPoll(); const ticket = ++revision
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
      const sections: HTMLElement[] = [pageHeader(tr('系统状态'), { subtitle: `Tycho ${a.version}${tr(' · 已运行 ')}${Math.floor(a.uptime / 60)}${tr(' 分钟 · ')}${a.connectionCount}${tr(' 台机器在线')}` })]

      const restorePending = backupsRes && !Array.isArray(backupsRes) ? backupsRes.restorePending : null
      if (restorePending) {
        const confirmBtn = button(tr('确认恢复并重新启用定时'), async () => {
          confirmBtn.disabled = true
          try { const res = await ctx.api<{ enabledRules?: number }>('/api/restore/confirm', { enableRules: true }); notice(tr('已确认恢复并重新启用 {0} 条定时', res?.enabledRules ?? 0)); await load() }
          catch (ex) { notice(ex); confirmBtn.disabled = false }
        }, undefined, 'btn primary')
        sections.push(el('div', 'module-callout warning', el('div', 'grow stack', el('b', '', tr('恢复后待确认')), el('span', '', tr('系统已从备份恢复，定时任务当前处于暂停状态。请核对数据后确认恢复。'))), confirmBtn))
      }

      if (maint) {
        if (maint.state === 'draining') drainPoll = window.setTimeout(() => { if (ticket === revision && root.isConnected && !document.querySelector('dialog[open]')) void load() }, 1500)
        const stateLabel = maint.state === 'paused' ? tr('已暂停') : maint.state === 'draining' ? tr('排空中') : tr('运行中')
        const summary = tr('在途 {0} · 队列 {1} · 跨机操作 {2} · 移交 {3} · IM {4}', maint.active, maint.outbox, maint.operations, maint.transfers, maint.imOutbox ?? 0)
        const runMaint = async (payload: object) => { await ctx.api('/api/maintenance', payload); if (ticket === revision && root.isConnected) await load() }
        const actions = maint.state === 'running'
          ? [button(tr('进入排空'), () => void runMaint({ action: 'drain', graceful: true }).catch(notice), undefined, 'btn'),
             button(tr('立即暂停'), () => confirmModal(tr('确认进入维护暂停'), tr('暂停后将拒绝新写入与定时触发，已有独立原生会话不受影响。'), tr('立即暂停'), () => runMaint({ action: 'drain' }), { danger: true }), undefined, 'btn danger')]
          : [button(tr('恢复接单'), () => void runMaint({ action: 'resume' }).catch(notice), undefined, 'btn primary')]
        sections.push(el('section', 'manage-block', blockHead(tr('维护与排空'), lozenge(stateLabel, maint.state === 'running' ? 'success' : 'warning')), el('div', 'manage-line row wrap', el('p', 'grow muted tabular', summary), ...actions)))
      }

      if (admitRes !== null) {
        const items = (Array.isArray(admitRes) ? admitRes : admitRes.items || admitRes.admissions || []).filter((x) => x.state === 'pending')
        const admitSec = el('section', 'manage-block', blockHead(tr('新设备准入（6位码）'), items.length ? lozenge(String(items.length), 'warning') : null))
        if (!items.length) admitSec.append(el('p', 'muted', tr('暂无待批准的设备请求。')))
        for (const item of items) {
          const kindLabel = item.kind === 'node' ? tr('执行节点') : tr('浏览器')
          const nodeIdInput = item.kind === 'node' ? input('', tr('节点编号')) : null
          nodeIdInput?.setAttribute('aria-label', tr('节点 ID（可选，留空自动分配）'))
          const decide = async (decision: 'approve' | 'deny') => {
            await ctx.api('/api/admissions/decide', { id: item.id, code: item.code, decision, ...(decision === 'approve' && nodeIdInput?.value.trim() ? { nodeId: nodeIdInput.value.trim() } : {}) })
            if (ticket === revision && root.isConnected) await load()
          }
          admitSec.append(line(`${tr('准入码 {0}', item.code)} · ${kindLabel}`,
            el('div', 'meta-row', el('span', '', item.nodeName || item.device || kindLabel), el('span', 'tabular', tr('到期时间 ') + fmtDate(item.expiresAt))),
            nodeIdInput, button(tr('拒绝'), () => void decide('deny').catch(notice), undefined, 'btn danger'), button(tr('批准'), () => void decide('approve').catch(notice), undefined, 'btn primary')))
        }
        sections.push(admitSec)
      }

      if (passRes !== null) {
        const setPass = () => {
          const pwd = input('', tr('输入新口令（至少 8 位）'), true); pwd.type = 'password'; pwd.minLength = 8
          const err = el('p', 'error'), save = el('button', 'btn primary', tr('保存')); save.type = 'submit'
          const f = el('form', 'form', field(tr('登录口令'), pwd), err, modalActions(save, button(tr('取消'), () => d.close(), undefined, 'btn')))
          const d = modal(passRes.configured ? tr('修改口令') : tr('设置口令'), f)
          f.onsubmit = async (e) => {
            e.preventDefault(); save.disabled = true; err.textContent = ''
            try { await ctx.api('/api/auth/passphrase', { passphrase: pwd.value }); d.close(); notice(tr('已更新登录口令')); if (ticket === revision && root.isConnected) await load() }
            catch (ex) { err.textContent = (ex as Error).message; save.disabled = false }
          }
        }
        const passActions: HTMLElement[] = [button(passRes.configured ? tr('修改口令') : tr('设置口令'), setPass, undefined, 'btn')]
        if (passRes.configured) passActions.push(button(tr('清除口令'), () => confirmModal(tr('确认清除登录口令'), tr('清除后仅可使用连接密钥或 6 位设备码登录。'), tr('清除口令'), async () => {
          await ctx.api('/api/auth/passphrase', { clear: true }); notice(tr('已清除登录口令')); if (ticket === revision && root.isConnected) await load()
        }, { danger: true }), undefined, 'btn danger'))
        const passDetail = passRes.configured && passRes.updatedAt ? tr('更新于 {0}', fmtDate(passRes.updatedAt)) : tr('可与连接密钥并行使用，仅保存 scrypt 哈希文件，不写入数据库。')
        sections.push(el('section', 'manage-block', blockHead(tr('登录口令'), lozenge(passRes.configured ? tr('已设置登录口令') : tr('未设置登录口令'), passRes.configured ? 'success' : 'neutral')),
          el('div', 'manage-line row wrap', el('p', 'grow muted tabular', passDetail), ...passActions)))
      }

      if (backupsRes !== null || doctorRes !== null) {
        const backups = backupsRes ? (Array.isArray(backupsRes) ? backupsRes : backupsRes.backups || backupsRes.items || []) : []
        const ok = doctorRes ? (doctorRes.ok ?? doctorRes.healthy ?? !(doctorRes.issues?.length)) : true
        const backupBtn = button(tr('立即备份'), async () => {
          backupBtn.disabled = true
          try { await ctx.api('/api/backup', {}); notice(tr('已创建在线备份')); if (ticket === revision && root.isConnected) await load() } catch (ex) { notice(ex) } finally { backupBtn.disabled = false }
        }, undefined, 'btn primary')
        const doctorBtn = button(tr('运行巡检'), async () => {
          doctorBtn.disabled = true
          try { showDoctorModal(await ctx.api<DoctorReport>('/api/doctor?storage=1')) } catch (ex) { notice(ex) } finally { doctorBtn.disabled = false }
        }, undefined, 'btn')
        const bSec = el('section', 'manage-block', blockHead(tr('在线备份与巡检'), doctorRes ? lozenge(ok ? tr('巡检正常') : tr('发现异常'), ok ? 'success' : 'warning') : null, doctorBtn, backupBtn))
        if (!backups.length) bSec.append(el('p', 'muted', tr('暂未发现备份记录。')))
        for (const b of backups.slice(0, 10)) {
          const ts = b.createdAt || b.at
          const metaParts = [ts ? fmtDate(ts) : '', b.dbSize != null ? tr('数据库 {0}', bytes(b.dbSize)) : '', b.fileCount != null ? tr('附件 {0} 个', b.fileCount) : '', b.wikiCount != null ? tr('知识库 {0} 个', b.wikiCount) : ''].filter(Boolean)
          bSec.append(line(b.label || b.name || b.id || 'backup', el('div', 'meta-row', metaParts.length ? el('span', 'tabular', metaParts.join(' · ')) : null, b.path ? el('code', '', b.path) : null)))
        }
        sections.push(bSec)
      }

      if (deskRes !== null || localNode) {
        const clients = deskRes ? (Array.isArray(deskRes) ? deskRes : deskRes.clients || []) : []
        const dSec = el('section', 'manage-block', blockHead(tr('已绑定桌面端'), localNode?.running ? lozenge(tr('本机执行节点运行中'), 'success') : null))
        if (!clients.length) dSec.append(el('p', 'muted', tr('暂无已绑定的桌面端。')))
        for (const c of clients) {
          const revoked = Boolean(c.revokedAt), pill = lozenge(revoked ? tr('已永久吊销') : tr('已绑定'), revoked ? 'danger' : 'success')
          const detailNode = el('div', 'meta-row', el('span', '', c.platform), el('span', 'tabular', fmtDate(c.boundAt)), idChip(c.installId, { prefix: tr('桌面端标识') }), c.nodeId ? idChip(c.nodeId, { prefix: tr('节点编号') }) : null)
          dSec.append(line(c.name || c.platform, detailNode, pill, !revoked ? button(tr('永久吊销'), () => confirmModal(tr('确认永久吊销桌面端'), tr('吊销后该桌面端标识将永久失效，无法重新绑定。确认继续？'), tr('永久吊销'), async () => {
            await ctx.api('/api/desktop/revoke', { installId: c.installId }); notice(tr('已永久吊销桌面端')); if (ticket === revision && root.isConnected) await load()
          }, { danger: true }), undefined, 'btn danger') : null))
        }
        sections.push(dSec)
      }

      const sessions = el('section', 'manage-block', el('h2', '', tr('已登录的控制台')))
      for (const s of a.sessions) {
        sessions.append(line(s.device, tr('到期时间 ') + fmtDate(s.expires), s.current ? lozenge(tr('当前设备'), 'info')
          : button(tr('结束登录'), () => confirmModal(tr('结束登录'), s.device, tr('确认结束'), async () => { await ctx.api('/api/revoke', { id: s.id }); if (ticket === revision && root.isConnected) await load() }, { danger: true }), undefined, 'btn danger')))
      }
      const status: Record<string, string> = { pending: tr('等待投递'), unconfirmed: tr('尚未确认送达'), failed: tr('失败'), ack: tr('已送达'), delivered: tr('已投递'), end: tr('已结束'), start: tr('已开始'), completed: tr('已完成') }
      const receipts = el('details', 'manage-block', el('summary', '', tr('最近投递记录 · ') + a.receipts.length))
      receipts.open = receiptsOpen; receipts.ontoggle = () => { receiptsOpen = receipts.open }
      for (const r of a.receipts) {
        const t = ctx.state.topics.find((x) => x.id === r.topic)
        const tone = r.state === 'failed' ? 'danger' : r.state === 'unconfirmed' ? 'warning' : ['ack', 'delivered', 'completed', 'end'].includes(r.state) ? 'success' : 'neutral'
        receipts.append(line(t?.name || tr('已关闭话题'), el('div', 'meta-row', el('span', 'tabular', fmtDate(r.at)), idChip(r.id, { prefix: tr('回执编号') })),
          lozenge(status[r.state] || r.state, tone), t ? button(tr('查看'), () => ctx.navigate(t.project, t.id), undefined, 'btn') : null))
      }
      sections.push(sessions, receipts); loaded = true; root.replaceChildren(...sections)
    } catch (e) {
      if (ticket !== revision || !root.isConnected) return
      if (!loaded) root.replaceChildren(pageHeader(tr('系统状态')), errorState(e, () => void load(true)))
      else notice(e)
    }
  }
  void load()
  return { dispose: () => { revision++; stopDrainPoll() }, update: () => { if (!document.querySelector('dialog[open]')) void load() } }
}

export function mount(root: HTMLElement, view: string, ctx: Context) {
  const content = el('div', 'manage stack')
  root.replaceChildren(content)
  const disposers: (() => void)[] = [], updaters: (() => void)[] = []
  if (view === 'machines') { const m = machines(content, ctx); disposers.push(m.dispose); updaters.push(m.update) }
  if (view === 'settings' && ctx.project) { const s = projectSettings(content, ctx, ctx.project); updaters.push(s.update) }
  if (view === 'files' && ctx.project) {
    const f = files(content, ctx, ctx.project), transfer = el('section', 'stack'); content.append(transfer)
    const t = mountTransfer(transfer, ctx); disposers.push(t.dispose); updaters.push(f.update, t.update)
  }
  if (view === 'system') { const sys = system(content, ctx); disposers.push(sys.dispose); updaters.push(sys.update) }
  return { dispose: () => { for (const fn of disposers) fn(); content.remove() }, update: () => { for (const fn of updaters) fn() } }
}
