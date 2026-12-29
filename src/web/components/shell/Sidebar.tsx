import {
  Activity, Archive, ArchiveRestore, CalendarClock, ChevronDown, ChevronRight, Ellipsis,
  GripVertical, Inbox, LogOut, Monitor, Moon, Pin, PinOff, Plus, Search, Settings, SquarePen, Sun, Trash2, X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { navigateGlobal, navigateProject, navigateSettings, type Route } from '../../lib/router.ts'
import { sessionStore, useSession } from '../../lib/store.ts'
import { AlertDialog, Dialog, Popover } from '../ui/overlays.tsx'
import { TychoLogo } from '../ui/BrandMark.tsx'
import { Button, INPUT_CLS, Lozenge, cn } from '../ui/primitives.tsx'
import { toast } from '../ui/Toast.tsx'
import { TypedDeleteDialog } from '../ui/TypedDeleteDialog.tsx'
import { SidebarQuotaDial } from './SidebarQuotaDial.tsx'

const toneOf = (id: string) => { let h = 0; for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0; return h % 6 }

export function ProjectBadge({ project }: { project: Project }) {
  const raw = (project.icon || Array.from(project.name)[0]?.toUpperCase() || 'T').trim(), t = toneOf(project.id)
  return <span aria-hidden="true" data-tone={t} style={{ backgroundColor: `var(--badge-${t}-bg)`, color: `var(--badge-${t}-fg)`, borderColor: `var(--badge-${t}-stroke)` }} className="inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-lozenge border px-1 text-micro font-semibold">{raw.slice(0, 4)}</span>
}

export function Sidebar({ route, activeProjectId, mobileOpen, onCloseMobile, onOpenCommand }: {
  route: Route; activeProjectId?: string; mobileOpen: boolean; onCloseMobile: () => void; onOpenCommand: () => void
}) {
  const { tr, lang, setLanguage } = useLocale(), { theme, setTheme } = useTheme(), { state, streamOnline } = useSession()
  const [folds, setFolds] = useState<Record<string, boolean>>({}), [archivedOpen, setArchivedOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<{ project?: Project; parent?: Project } | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<Project | null>(null), [deleteTarget, setDeleteTarget] = useState<Project | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)

  const visible = useMemo(() => state.projects.filter((p) => !p.archived).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)), [state.projects])
  const archived = useMemo(() => state.projects.filter((p) => Boolean(p.archived)).sort((a, b) => a.name.localeCompare(b.name, lang)), [state.projects, lang])
  const inflightProjects = useMemo(() => { const ids = new Set(state.activity?.inflightTopicIds ?? []), s = new Set<string>(); for (const t of state.topics) if (ids.has(t.id)) s.add(t.project); return s }, [state.activity?.inflightTopicIds, state.topics])
  const pendingCount = state.activity?.pendingNativeRequests.length ?? 0, onlineCount = state.nodes.filter((n) => n.online).length
  const roots = useMemo(() => visible.filter((p) => !p.parent || !visible.some((q) => q.id === p.parent)), [visible])
  const pinnedRoots = useMemo(() => roots.filter((p) => Boolean(p.pinned)), [roots])
  const groups = useMemo(() => {
    const m = new Map<string, Project[]>()
    for (const p of roots.filter((x) => !x.pinned)) { const k = p.group || ''; const l = m.get(k) ?? []; l.push(p); m.set(k, l) }
    return [...m.entries()]
  }, [roots])

  const persistOrder = async (p: Project, target: Project, below: boolean) => {
    if (p.parent !== target.parent || p.id === target.id) return
    const nextPinned = Boolean(target.pinned), nextGroup = nextPinned ? (p.group || '') : (target.group || '')
    const peers = visible.filter((x) => x.id !== p.id && x.parent === p.parent && Boolean(x.pinned) === nextPinned && (nextPinned || (x.group || '') === nextGroup))
    const idx = peers.findIndex((x) => x.id === target.id); if (idx < 0) return
    peers.splice(idx + Number(below), 0, p)
    try { await Promise.all(peers.map((v, i) => api('/api/project', { id: v.id, order: i, group: nextPinned ? (v.group || '') : nextGroup, ...(v.id === p.id && Boolean(p.pinned) !== nextPinned ? { pinned: nextPinned } : {}) }))); await sessionStore.refresh() }
    catch (err) { toast(err as Error) }
  }

  const renderProject = (p: Project, depth = 0) => {
    const isCur = route.kind === 'project' && activeProjectId === p.id, kids = visible.filter((x) => x.parent === p.id), expanded = folds[p.id] !== true
    const hasInflight = inflightProjects.has(p.id) || kids.some((k) => inflightProjects.has(k.id))
    const peers = visible.filter((x) => x.parent === p.parent && Boolean(x.pinned) === Boolean(p.pinned) && (p.pinned || (x.group || '') === (p.group || ''))), rank = peers.findIndex((x) => x.id === p.id)
    return (
      <div key={p.id}>
        <div data-testid={`project-row-${p.id}`} data-project-id={p.id} draggable onDragStart={() => setDragId(p.id)} onDragOver={(e) => { if (dragId && dragId !== p.id) e.preventDefault() }}
          onDrop={(e) => { e.preventDefault(); const from = visible.find((x) => x.id === dragId); setDragId(null); if (from) void persistOrder(from, p, e.clientY > e.currentTarget.getBoundingClientRect().top + e.currentTarget.offsetHeight / 2) }}
          className={cn('group flex items-center gap-1 rounded-control px-1.5 py-0.5 text-ui', depth > 0 && 'pl-5', isCur ? 'bg-selected text-accent font-semibold' : 'text-content hover:bg-hover')}>
          <button type="button" aria-label={tr('拖动排序')} className="hidden h-5 w-4 shrink-0 items-center justify-center text-content-tertiary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 sm:inline-flex cursor-grab"
            onKeyDown={(e) => { if (e.key === 'ArrowUp' && rank > 0) { e.preventDefault(); void persistOrder(p, peers[rank - 1]!, false) } else if (e.key === 'ArrowDown' && rank + 1 < peers.length) { e.preventDefault(); void persistOrder(p, peers[rank + 1]!, true) } }}><GripVertical className="h-3.5 w-3.5" aria-hidden="true" /></button>
          {kids.length > 0 && <button type="button" aria-expanded={expanded} aria-label={expanded ? tr('折叠子项目') : tr('展开子项目')} onClick={() => setFolds((f) => ({ ...f, [p.id]: !f[p.id] }))} className="inline-flex h-5 w-5 [@media(pointer:coarse)]:h-[var(--control-touch)] [@media(pointer:coarse)]:w-[var(--control-touch)] shrink-0 items-center justify-center rounded-chip text-content-secondary hover:bg-active cursor-pointer">{expanded ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}</button>}
          <button type="button" aria-current={isCur ? 'page' : undefined} onClick={() => { navigateProject(p.id); onCloseMobile() }} className="flex min-h-[30px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 items-center gap-2 text-left cursor-pointer">
            {depth === 0 ? <ProjectBadge project={p} /> : <span className="h-1.5 w-1.5 shrink-0 rounded-pill bg-content-tertiary" />}
            <span className="truncate">{p.name}</span>{p.pinned && <Pin className="h-3 w-3 shrink-0 text-content-tertiary" aria-hidden="true" />}
            {hasInflight && <span title={tr('正在处理…')} className="ml-auto h-2 w-2 shrink-0 rounded-pill bg-accent" />}
          </button>
          <Popover align="end" className="w-44 p-1" trigger={<button type="button" aria-label={p.name + tr(' 的操作')} className="inline-flex h-6 w-6 [@media(pointer:coarse)]:h-[var(--control-touch)] [@media(pointer:coarse)]:w-[var(--control-touch)] shrink-0 items-center justify-center rounded-control text-content-secondary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100 hover:bg-active hover:text-content cursor-pointer"><Ellipsis className="h-3.5 w-3.5" aria-hidden="true" /></button>}>
            <div className="flex flex-col gap-0.5 text-ui">
              {!p.parent && <Button variant="ghost" size="sm" className="justify-start" onClick={async () => { try { await api('/api/project', { id: p.id, pinned: !p.pinned }); await sessionStore.refresh() } catch (e) { toast(e as Error) } }}>{p.pinned ? <PinOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Pin className="h-3.5 w-3.5" aria-hidden="true" />}{p.pinned ? tr('取消置顶') : tr('置顶')}</Button>}
              <Button variant="ghost" size="sm" className="justify-start" onClick={() => setEditTarget({ project: p })}><SquarePen className="h-3.5 w-3.5" aria-hidden="true" />{tr('编辑项目')}</Button>
              {!p.parent && <Button variant="ghost" size="sm" className="justify-start" onClick={() => setEditTarget({ parent: p })}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('新建子项目')}</Button>}
              <Button variant="ghost" size="sm" className="justify-start" onClick={() => { navigateProject(p.id, undefined, 'settings'); onCloseMobile() }}><Settings className="h-3.5 w-3.5" aria-hidden="true" />{tr('项目设置')}</Button>
              <Button variant="ghost" size="sm" className="justify-start text-status-danger-fg hover:bg-status-danger-bg" onClick={() => setArchiveTarget(p)}><Archive className="h-3.5 w-3.5" aria-hidden="true" />{tr('归档项目')}</Button>
            </div>
          </Popover>
        </div>
        {kids.length > 0 && expanded && kids.map((k) => renderProject(k, depth + 1))}
      </div>
    )
  }

  const navBtn = (id: 'overview' | 'inbox' | 'schedules', label: string, Ico: typeof Activity, badge?: number) => (
    <button type="button" aria-current={route.kind === 'global' && route.tab === id ? 'page' : undefined} onClick={() => { navigateGlobal(id); onCloseMobile() }}
      className={cn('flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control px-2.5 text-ui cursor-pointer', route.kind === 'global' && route.tab === id ? 'bg-selected text-accent font-semibold' : 'text-content hover:bg-hover')}>
      <Ico className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="truncate">{label}</span>{Boolean(badge) && <Lozenge tone="warning" className="ml-auto tabular">{badge}</Lozenge>}
    </button>
  )

  const modKey = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'
  const rail = (
    <aside id="sidebar" aria-label={tr('导航')} className="flex h-full w-[min(82vw,300px)] md:w-[var(--sidebar-width-compact)] xl:w-[var(--sidebar-width)] shrink-0 flex-col overscroll-contain border-r border-border bg-rail text-content">
      <div className="flex h-[var(--topbar-height)] items-center gap-2.5 border-b border-border-subtle px-3">
        <TychoLogo size={22} />
        <b className="flex-1 text-subtitle font-semibold tracking-[var(--tracking-tight)] text-content">tycho</b>
        {mobileOpen && <Button variant="ghost" size="icon" aria-label={tr('关闭导航')} onClick={onCloseMobile} className="md:hidden"><X className="h-4 w-4" aria-hidden="true" /></Button>}
      </div>
      <nav aria-label={tr('工作台')} className="flex flex-col gap-0.5 p-2">{navBtn('overview', tr('工作概览'), Activity)}{navBtn('inbox', tr('收件箱'), Inbox, pendingCount)}{navBtn('schedules', tr('定时'), CalendarClock)}</nav>
      <div className="flex items-center justify-between border-t border-border-subtle px-3 pt-2.5 pb-1">
        <span className="text-ui font-semibold text-content">{tr('项目')}</span>
        <Button variant="ghost" size="icon" aria-label={tr('新建项目')} title={tr('新建项目')} onClick={() => setEditTarget({})} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"><Plus className="h-4 w-4" aria-hidden="true" /></Button>
      </div>
      <nav aria-label={tr('项目')} className="flex-1 overflow-y-auto px-2 pb-2">
        {pinnedRoots.length > 0 && <div className="mb-1"><div className="px-2 py-1 text-caption font-semibold text-content">{tr('置顶')}</div>{pinnedRoots.map((p) => renderProject(p))}</div>}
        {groups.map(([grp, list]) => {
          const showHdr = groups.length > 1 || Boolean(grp) || pinnedRoots.length > 0, key = `g:${grp || '__default'}`, open = !showHdr || folds[key] !== true
          return (
            <div key={key} className={showHdr ? 'mt-1 border-t border-border-subtle pt-1' : ''}>
              {showHdr && <button type="button" aria-expanded={open} onClick={() => setFolds((f) => ({ ...f, [key]: !f[key] }))} className="flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-1.5 rounded-control px-2 py-1 text-ui font-semibold text-content hover:bg-hover cursor-pointer">{open ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}<span className="truncate">{grp || tr('未分类')}</span><small className="ml-auto text-caption font-normal text-content-secondary tabular">{list.length}</small></button>}
              {open && list.map((p) => renderProject(p))}
            </div>
          )
        })}
        {archived.length > 0 && (
          <div className="mt-2 border-t border-border-subtle pt-1">
            <button type="button" aria-expanded={archivedOpen} onClick={() => setArchivedOpen((v) => !v)} className="flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-1.5 rounded-control px-2 py-1 text-caption font-medium text-content-secondary hover:bg-hover cursor-pointer">
              {archivedOpen ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}<span className="truncate">{tr('已归档项目')}</span><small className="ml-auto tabular">{archived.length}</small>
            </button>
            {archivedOpen && archived.map((ap) => (
              <div key={ap.id} className="flex items-center gap-1.5 rounded-control px-2 py-1 text-caption text-content-secondary">
                <ProjectBadge project={ap} /><span className="min-w-0 flex-1 truncate">{ap.name}</span>
                <Button variant="ghost" size="icon" aria-label={tr('恢复项目')} title={tr('恢复项目')} className="[@media(pointer:fine)]:h-6 [@media(pointer:fine)]:min-h-[24px] [@media(pointer:fine)]:w-6 [@media(pointer:fine)]:min-w-[24px]" onClick={async () => { try { await api('/api/project', { id: ap.id, archived: false }); toast({ title: tr('已恢复项目「{0}」', ap.name), tone: 'success' }); await sessionStore.refresh() } catch (e) { toast(e as Error) } }}><ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" /></Button>
                <Button variant="ghost" size="icon" aria-label={tr('永久删除项目')} title={tr('永久删除项目')} className="[@media(pointer:fine)]:h-6 [@media(pointer:fine)]:min-h-[24px] [@media(pointer:fine)]:w-6 [@media(pointer:fine)]:min-w-[24px] text-status-danger-fg" onClick={() => setDeleteTarget(ap)}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></Button>
              </div>
            ))}
          </div>
        )}
      </nav>
      <footer className="flex flex-col gap-1 border-t border-border-subtle p-2">
        <button type="button" onClick={() => { onOpenCommand(); onCloseMobile() }} className="flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control border border-border bg-card px-2.5 text-ui text-content-secondary hover:bg-hover hover:text-content cursor-pointer">
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="flex-1 truncate text-left">{tr('搜索')}</span><kbd className="hidden [@media(pointer:fine)]:inline-flex rounded-chip border border-border-subtle bg-subtle px-1.5 py-0.5 font-code text-micro text-content-secondary">{modKey}</kbd>
        </button>
        <button type="button" onClick={() => { navigateSettings('general'); onCloseMobile() }} className="flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control px-2.5 text-ui text-content hover:bg-hover cursor-pointer">
          <Settings className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" /><span className="flex-1 truncate text-left">{tr('设置')}</span>
          <span className="inline-flex items-center gap-1 text-caption text-content-secondary tabular"><span className={cn('h-2 w-2 rounded-pill', streamOnline && onlineCount ? 'bg-status-success-fg' : 'bg-content-disabled')} />{onlineCount}{tr(' 台在线')}</span>
        </button>
        <div className="flex items-center justify-between gap-1 pt-0.5">
          <div className="flex items-center gap-0.5 [@media(pointer:fine)]:gap-1">
            {([['auto', tr('跟随系统'), Monitor], ['light', tr('浅色'), Sun], ['dark', tr('深色'), Moon]] as const).map(([m, lbl, Ico]) => (
              <Button key={m} variant="ghost" size="icon" active={theme === m} aria-label={lbl} title={lbl} onClick={() => setTheme(m)} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"><Ico className="h-3.5 w-3.5" aria-hidden="true" /></Button>
            ))}
          </div>
          <div className="flex items-center gap-0.5 [@media(pointer:fine)]:gap-1">
            <SidebarQuotaDial onNavigate={onCloseMobile} />
            <Button variant="ghost" size="sm" aria-label={tr('切换到英文')} onClick={() => setLanguage(lang === 'en' ? 'zh-CN' : 'en')} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-2">{lang === 'en' ? 'EN' : '中'}</Button>
            <Button variant="ghost" size="icon" aria-label={tr('退出登录')} title={tr('退出登录')} onClick={() => void sessionStore.logout().catch((e) => toast(e as Error))} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"><LogOut className="h-3.5 w-3.5" aria-hidden="true" /></Button>
          </div>
        </div>
      </footer>
    </aside>
  )

  return (
    <>
      {mobileOpen && <div aria-hidden="true" onClick={onCloseMobile} className="fixed inset-0 z-[var(--z-drawer-backdrop)] bg-backdrop md:hidden" />}
      <div className={cn(mobileOpen ? 'fixed inset-y-0 left-0 z-[var(--z-drawer)] md:static' : 'hidden md:block')}>{rail}</div>
      <ProjectEditorDialog target={editTarget} onClose={() => setEditTarget(null)} />
      <AlertDialog open={Boolean(archiveTarget)} onOpenChange={(v) => { if (!v) setArchiveTarget(null) }} title={tr('归档项目')} description={archiveTarget ? tr('确定归档「{0}」？子项目与定时规则将停止自动执行，可随时从已归档项目恢复。', archiveTarget.name) : ''} confirmLabel={tr('归档项目')} danger
        onConfirm={async () => { if (!archiveTarget) return; await api('/api/project', { id: archiveTarget.id, archived: true }); toast({ title: tr('已归档项目「{0}」', archiveTarget.name), tone: 'success' }); setArchiveTarget(null); await sessionStore.refresh() }} />
      <TypedDeleteDialog project={deleteTarget} open={Boolean(deleteTarget)} onOpenChange={(v) => { if (!v) setDeleteTarget(null) }} />
    </>
  )
}

function ProjectEditorDialog({ target, onClose }: { target: { project?: Project; parent?: Project } | null; onClose: () => void }) {
  const { tr } = useLocale(), p = target?.project, parent = target?.parent, open = Boolean(target)
  const [name, setName] = useState(''), [icon, setIcon] = useState(''), [group, setGroup] = useState(''), [note, setNote] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [lastKey, setLastKey] = useState('')
  const key = `${p?.id || ''}:${parent?.id || ''}:${open}`
  if (lastKey !== key) { setLastKey(key); setName(p?.name || ''); setIcon(p?.icon || ''); setGroup(p?.group || ''); setNote(p?.note || ''); setError(null) }
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); const trimmed = name.trim(); if (!trimmed) { setError(tr('名称不能为空')); return }
    setBusy(true); setError(null)
    try { const saved = await api<Project>('/api/project', { id: p?.id, parent: parent?.id, name: trimmed, icon: icon.trim(), group: group.trim(), note }); await sessionStore.refresh(); onClose(); if (!p) navigateProject(saved.id, 'new', 'chat') }
    catch (err) { setError((err as Error).message) } finally { setBusy(false) }
  }
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }} title={p ? tr('编辑项目') : parent ? tr('在「{0}」中新建子项目', parent.name) : tr('新建项目')} error={error}
      footer={<><Button disabled={busy} onClick={onClose}>{tr('取消')}</Button><Button type="submit" form="tycho-proj-ed" variant="primary" disabled={busy}>{p ? tr('保存') : tr('创建')}</Button></>}>
      <form id="tycho-proj-ed" onSubmit={save} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('名称')}</span><input value={name} autoFocus placeholder={tr('项目名称')} onChange={(e) => setName(e.target.value)} className={INPUT_CLS} /></label>
        <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('图标')}</span><input value={icon} placeholder={tr('可选')} onChange={(e) => setIcon(e.target.value)} className={INPUT_CLS} /></label>
        {!parent && !p?.parent && <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('分组')}</span><input value={group} placeholder={tr('未分类')} onChange={(e) => setGroup(e.target.value)} className={INPUT_CLS} /></label>}
        <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('说明')}</span><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} className="rounded-control border border-border-strong bg-input p-2.5 text-ui text-content" /></label>
      </form>
    </Dialog>
  )
}
