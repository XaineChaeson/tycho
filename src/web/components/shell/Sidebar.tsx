import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  ArchiveRestore,
  BookOpen,
  CalendarClock,
  ChevronRight,
  FolderPlus,
  Inbox,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { navigateGlobal, navigateProject, navigateSettings, type Route } from '../../lib/router.ts'
import { sessionStore, useSession } from '../../lib/store.ts'
import { formatProjectLabel } from '../../lib/ui-helpers.ts'
import { TychoLogo } from '../ui/BrandMark.tsx'
import { CategorySelect } from '../ui/CategorySelect.tsx'
import { Menu, MenuItem } from '../ui/Menu.tsx'
import { AlertDialog, Dialog } from '../ui/overlays.tsx'
import { Button, INPUT_CLS, Lozenge, cn } from '../ui/primitives.tsx'
import { toast } from '../ui/Toast.tsx'
import { TypedDeleteDialog } from '../ui/TypedDeleteDialog.tsx'
import { ProjectBadge, SidebarProjectTree } from './SidebarProjectTree.tsx'
import { SidebarQuotaDial } from './SidebarQuotaDial.tsx'

export { ProjectBadge }

type ProjectEditorTarget = {
  project?: Project
  parent?: Project
  defaultGroup?: string
}

type GroupDialogState =
  | { mode: 'create' }
  | { mode: 'rename'; name: string }

export function Sidebar({
  route,
  activeProjectId,
  mobileOpen,
  desktopCollapsed = false,
  onCloseMobile,
  onOpenCommand,
}: {
  route: Route
  activeProjectId?: string
  mobileOpen: boolean
  desktopCollapsed?: boolean
  onCloseMobile: () => void
  onOpenCommand: () => void
}) {
  const { tr, lang, setLanguage } = useLocale()
  const { theme, setTheme } = useTheme()
  const { state, status, streamOnline } = useSession()

  const [folds, setFolds] = useState<Record<string, boolean>>({})
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<ProjectEditorTarget | null>(null)
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null)
  const [dissolveTarget, setDissolveTarget] = useState<string | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<Project | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null)
  const drawerRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const wasMobileOpenRef = useRef(false)

  useEffect(() => {
    if (mobileOpen) {
      wasMobileOpenRef.current = true
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const focusIntoDrawer = () => {
        const focusTarget =
          (closeBtnRef.current && closeBtnRef.current.offsetParent !== null ? closeBtnRef.current : null) ??
          drawerRef.current?.querySelector<HTMLElement>('button:not([disabled]),[href],input:not([disabled])') ??
          drawerRef.current
        focusTarget?.focus({ preventScroll: true })
      }
      focusIntoDrawer()
      const raf = requestAnimationFrame(() => {
        if (!drawerRef.current?.contains(document.activeElement)) focusIntoDrawer()
      })
      return () => cancelAnimationFrame(raf)
    }
    if (wasMobileOpenRef.current) {
      wasMobileOpenRef.current = false
      const prev = prevFocusRef.current
      prevFocusRef.current = null
      const active = document.activeElement
      const activeInDrawer = !active || active === document.body || Boolean(drawerRef.current?.contains(active))
      const hasModal = Boolean(
        document.querySelector('[role="dialog"][aria-modal="true"]:not([data-closed]),[role="alertdialog"]:not([data-closed])'),
      )
      if (activeInDrawer && !hasModal && prev?.isConnected) {
        prev.focus({ preventScroll: true })
      }
    }
  }, [mobileOpen])

  useEffect(() => {
    if (!mobileOpen) return
    const overlayGuard =
      '[role="dialog"][aria-modal="true"]:not([data-closed]),[role="alertdialog"]:not([data-closed]),[role="menu"]:not([data-closed]),[role="listbox"]:not([data-closed]),[data-testid="quota-dial-popover"]'
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        if (document.querySelector(overlayGuard)) return
        e.preventDefault()
        onCloseMobile()
        return
      }
      if (e.key === 'Tab' && drawerRef.current && !document.querySelector(overlayGuard)) {
        const focusables = [
          ...drawerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
          ),
        ].filter((el) => el.offsetParent !== null)
        if (!focusables.length) return
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        if (e.shiftKey && (document.activeElement === first || !drawerRef.current.contains(document.activeElement))) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && (document.activeElement === last || !drawerRef.current.contains(document.activeElement))) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mobileOpen, onCloseMobile])

  const visible = useMemo(
    () =>
      state.projects
        .filter((p) => !p.archived)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
    [state.projects],
  )
  const archived = useMemo(
    () =>
      state.projects
        .filter((p) => Boolean(p.archived))
        .sort((a, b) => a.name.localeCompare(b.name, lang)),
    [state.projects, lang],
  )
  const inflightProjects = useMemo(() => {
    const ids = new Set(state.activity?.inflightTopicIds ?? [])
    const s = new Set<string>()
    for (const t of state.topics) if (ids.has(t.id)) s.add(t.project)
    return s
  }, [state.activity?.inflightTopicIds, state.topics])

  const inboxExtraQ = useQuery({
    queryKey: ['inbox', 'badge'],
    staleTime: 30_000,
    enabled: status === 'ready',
    queryFn: async () => {
      const [propRes, cardRes, handoffs, ops] = await Promise.all([
        api<{ items?: Array<{ state: string }> }>('/api/proposals').catch(() => ({ items: [] })),
        api<{ items?: Array<{ status: string }> }>('/api/action-cards').catch(() => ({ items: [] })),
        api<Array<{ state: string }>>('/api/handoffs').catch(() => []),
        api<Array<{ state: string; at: number }>>('/api/operations').catch(() => []),
      ])
      const cutoff = Date.now() - 900_000
      return (
        (propRes.items ?? []).filter((p) => p.state === 'pending').length +
        (cardRes.items ?? []).filter((c) => c.status === 'open' || c.status === 'in_progress').length +
        handoffs.filter((h) => h.state === 'pending').length +
        ops.filter((op) => op.state === 'pending' && op.at >= cutoff).length
      )
    },
  })

  const pendingCount = (state.activity?.pendingNativeRequests.length ?? 0) + (inboxExtraQ.data ?? 0)
  const onlineCount = state.nodes.filter((n) => n.online).length
  const projectGroupOrder = state.projectGroupOrder

  const toggleFold = useCallback((key: string) => {
    setFolds((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])

  const expandFold = useCallback((key: string) => {
    setFolds((prev) => (prev[key] ? { ...prev, [key]: false } : prev))
  }, [])

  const handleGroupRenamed = useCallback((oldName: string, newName: string) => {
    setFolds((prev) => {
      const oldKey = `g:${oldName}`
      if (!(oldKey in prev)) return prev
      const next = { ...prev, [`g:${newName}`]: prev[oldKey]! }
      delete next[oldKey]
      return next
    })
  }, [])

  const navBtn = (id: 'overview' | 'inbox' | 'schedules' | 'wiki' | 'skills', label: string, Ico: typeof Activity, badge?: number) => (
    <button
      type="button"
      aria-current={route.kind === 'global' && route.tab === id ? 'page' : undefined}
      onClick={() => {
        navigateGlobal(id)
        onCloseMobile()
      }}
      className={cn(
        'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control px-2.5 text-ui cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
        route.kind === 'global' && route.tab === id
          ? 'bg-selected text-accent font-semibold'
          : 'text-content hover:bg-hover',
      )}
    >
      <Ico className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
      {Boolean(badge) && (
        <Lozenge tone="warning" className="ml-auto tabular">
          {badge}
        </Lozenge>
      )}
    </button>
  )

  const modKey = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'

  const rail = (
    <aside
      id="sidebar"
      aria-label={tr('导航')}
      className="flex h-full w-[min(82vw,300px)] md:w-[var(--sidebar-width-compact)] xl:w-[var(--sidebar-width)] shrink-0 flex-col overscroll-contain border-r border-border bg-rail text-content"
    >
      <div className="flex h-[var(--topbar-height)] items-center gap-2.5 border-b border-border-subtle px-3">
        <TychoLogo size={22} />
        <b className="flex-1 text-subtitle font-semibold tracking-[var(--tracking-tight)] text-content">tycho</b>
        <Button
          ref={closeBtnRef}
          variant="ghost"
          size="icon"
          aria-label={tr('关闭导航')}
          onClick={onCloseMobile}
          className="md:hidden"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      <nav aria-label={tr('工作台')} className="flex flex-col gap-0.5 p-2">
        {navBtn('overview', tr('工作概览'), Activity)}
        {navBtn('inbox', tr('收件箱'), Inbox, pendingCount)}
        {navBtn('schedules', tr('定时'), CalendarClock)}
        {navBtn('wiki', tr('知识库'), BookOpen)}
        {navBtn('skills', tr('技能'), Sparkles)}
      </nav>

      <SidebarProjectTree
        visible={visible}
        projectGroupOrder={projectGroupOrder}
        route={route}
        activeProjectId={activeProjectId}
        inflightProjects={inflightProjects}
        folds={folds}
        headerAction={
          <Menu
            align="end"
            trigger={
              <Button
                variant="ghost"
                size="icon"
                data-testid="sidebar-add-menu"
                aria-label={tr('新建项目或分类')}
                title={tr('新建项目或分类')}
                className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </Button>
            }
          >
            <MenuItem icon={<Plus className="h-3.5 w-3.5" />} onSelect={() => setEditTarget({})}>
              {tr('新建项目')}
            </MenuItem>
            <MenuItem
              icon={<FolderPlus className="h-3.5 w-3.5" />}
              onSelect={() => setGroupDialog({ mode: 'create' })}
            >
              {tr('新建分类')}
            </MenuItem>
          </Menu>
        }
        archivedSlot={
          archived.length > 0 ? (
            <div className="mt-2 border-t border-border-subtle pt-1">
              <button
                type="button"
                aria-expanded={archivedOpen}
                onClick={() => setArchivedOpen((v) => !v)}
                className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-1.5 rounded-control px-2 py-1 text-caption font-medium text-content-secondary hover:bg-hover cursor-pointer"
              >
                <ChevronRight
                  className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform duration-[var(--duration-fast)] ease-ui',
                    archivedOpen && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span className="truncate">{tr('已归档项目')}</span>
                <small className="ml-auto tabular">{archived.length}</small>
              </button>
              {archivedOpen &&
                archived.map((ap) => {
                  const apLabel = formatProjectLabel(ap, state.projects)
                  return (
                  <div
                    key={ap.id}
                    className="flex items-center gap-1.5 rounded-control px-2 py-1 text-caption text-content-secondary"
                  >
                    <ProjectBadge project={ap} />
                    <span title={apLabel} className="min-w-0 flex-1 truncate">{apLabel}</span>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={tr('恢复项目')}
                      title={tr('恢复项目')}
                      className="[@media(pointer:fine)]:h-6 [@media(pointer:fine)]:min-h-[24px] [@media(pointer:fine)]:w-6 [@media(pointer:fine)]:min-w-[24px]"
                      onClick={async () => {
                        try {
                          await api('/api/project', { id: ap.id, archived: false })
                          toast({ title: tr('已恢复项目「{0}」', apLabel), tone: 'success' })
                          await sessionStore.refresh()
                        } catch (e) {
                          toast(e as Error)
                        }
                      }}
                    >
                      <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={tr('永久删除项目')}
                      title={tr('永久删除项目')}
                      className="[@media(pointer:fine)]:h-6 [@media(pointer:fine)]:min-h-[24px] [@media(pointer:fine)]:w-6 [@media(pointer:fine)]:min-w-[24px] text-status-danger-fg"
                      onClick={() => setDeleteTarget(ap)}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                  )
                })}
            </div>
          ) : undefined
        }
        onToggleFold={toggleFold}
        onExpandFold={expandFold}
        onCloseMobile={onCloseMobile}
        onEditProject={(project) => setEditTarget({ project })}
        onNewSubproject={(parent) => setEditTarget({ parent })}
        onNewProjectInGroup={(defaultGroup) => setEditTarget({ defaultGroup })}
        onArchiveProject={(project) => setArchiveTarget(project)}
        onRenameGroup={(name) => setGroupDialog({ mode: 'rename', name })}
        onDissolveGroup={(name) => setDissolveTarget(name)}
      />

      <footer className="flex flex-col gap-1 border-t border-border-subtle p-2">
        <button
          type="button"
          onClick={() => {
            onOpenCommand()
            onCloseMobile()
          }}
          className="flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control border border-border bg-card px-2.5 text-ui text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
        >
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="flex-1 truncate text-left">{tr('搜索')}</span>
          <kbd className="hidden [@media(pointer:fine)]:inline-flex rounded-chip border border-border-subtle bg-subtle px-1.5 py-0.5 font-code text-micro text-content-secondary">
            {modKey}
          </kbd>
        </button>

        <button
          type="button"
          onClick={() => {
            navigateSettings('general')
            onCloseMobile()
          }}
          className="flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control px-2.5 text-ui text-content hover:bg-hover cursor-pointer"
        >
          <Settings className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
          <span className="flex-1 truncate text-left">{tr('设置')}</span>
          <span className="inline-flex items-center gap-1 text-caption text-content-secondary tabular">
            <span
              className={cn(
                'h-2 w-2 rounded-pill',
                streamOnline && onlineCount ? 'bg-status-success-fg' : 'bg-content-disabled',
              )}
            />
            {onlineCount}
            {tr(' 台在线')}
          </span>
        </button>

        <div className="flex items-center justify-between gap-1 pt-0.5">
          <div className="flex items-center gap-0.5 [@media(pointer:fine)]:gap-1">
            {(
              [
                ['auto', tr('跟随系统'), Monitor],
                ['light', tr('浅色'), Sun],
                ['dark', tr('深色'), Moon],
              ] as const
            ).map(([m, lbl, Ico]) => (
              <Button
                key={m}
                variant="ghost"
                size="icon"
                active={theme === m}
                aria-label={lbl}
                title={lbl}
                onClick={() => setTheme(m)}
                className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"
              >
                <Ico className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-0.5 [@media(pointer:fine)]:gap-1">
            <SidebarQuotaDial onNavigate={onCloseMobile} />
            <Button
              variant="ghost"
              size="sm"
              aria-label={tr('切换到英文')}
              onClick={() => setLanguage(lang === 'en' ? 'zh-CN' : 'en')}
              className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-2"
            >
              {lang === 'en' ? 'EN' : '中'}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={tr('退出登录')}
              title={tr('退出登录')}
              onClick={() => void sessionStore.logout().catch((e) => toast(e as Error))}
              className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </footer>
    </aside>
  )

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onCloseMobile}
        className={cn(
          'fixed inset-0 z-[var(--z-drawer-backdrop)] bg-backdrop transition-opacity md:hidden',
          mobileOpen
            ? 'opacity-100 duration-[var(--duration-normal)] ease-enter starting:opacity-0'
            : 'pointer-events-none opacity-0 duration-[var(--duration-fast)] ease-exit',
        )}
      />
      <div
        ref={drawerRef}
        tabIndex={-1}
        className={cn(
          'fixed inset-y-0 left-0 z-[var(--z-drawer)] motion-reduce:translate-x-0',
          desktopCollapsed
            ? 'md:hidden'
            : 'md:static md:visible md:opacity-100 md:translate-x-0 md:pointer-events-auto md:transition-none',
          mobileOpen
            ? 'visible translate-x-0 opacity-100 transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter starting:-translate-x-full starting:opacity-0 motion-reduce:starting:translate-x-0'
            : 'invisible -translate-x-full opacity-0 pointer-events-none transition-[opacity,translate,visibility] duration-[var(--duration-fast)] ease-exit',
        )}
      >
        {rail}
      </div>

      <ProjectEditorDialog target={editTarget} onClose={() => setEditTarget(null)} />

      <GroupEditorDialog
        dialog={groupDialog}
        onClose={() => setGroupDialog(null)}
        onRenamed={handleGroupRenamed}
      />

      <AlertDialog
        open={Boolean(dissolveTarget)}
        onOpenChange={(v) => {
          if (!v) setDissolveTarget(null)
        }}
        title={tr('解散分类')}
        description={
          dissolveTarget
            ? tr('确定解散分类「{0}」？该分类下的项目不会被删除，将全部移至「未分类」。', dissolveTarget)
            : ''
        }
        confirmLabel={tr('解散分类')}
        danger
        onConfirm={async () => {
          if (!dissolveTarget) return
          const targetName = dissolveTarget
          try {
            await api('/api/projects/group', { action: 'dissolve', name: targetName })
            toast({ title: tr('已解散分类「{0}」', targetName), tone: 'success' })
            setDissolveTarget(null)
            await sessionStore.refresh()
          } catch (err) {
            toast(err as Error)
          }
        }}
      />

      <AlertDialog
        open={Boolean(archiveTarget)}
        onOpenChange={(v) => {
          if (!v) setArchiveTarget(null)
        }}
        title={tr('归档项目')}
        description={
          archiveTarget
            ? tr('确定归档「{0}」？子项目与定时规则将停止自动执行，可随时从已归档项目恢复。', archiveTarget.name)
            : ''
        }
        confirmLabel={tr('归档项目')}
        danger
        onConfirm={async () => {
          if (!archiveTarget) return
          const target = archiveTarget
          try {
            await api('/api/project', { id: target.id, archived: true })
            toast({ title: tr('已归档项目「{0}」', target.name), tone: 'success' })
            setArchiveTarget(null)
            await sessionStore.refresh()
          } catch (err) {
            toast(err as Error)
          }
        }}
      />

      <TypedDeleteDialog
        project={deleteTarget}
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => {
          if (!v) setDeleteTarget(null)
        }}
      />
    </>
  )
}

function GroupEditorDialog({
  dialog,
  onClose,
  onRenamed,
}: {
  dialog: GroupDialogState | null
  onClose: () => void
  onRenamed: (oldName: string, newName: string) => void
}) {
  const { tr } = useLocale()
  const open = Boolean(dialog)
  const isRename = dialog?.mode === 'rename'
  const initialName = isRename ? dialog.name : ''
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastKey, setLastKey] = useState('')

  const key = `${dialog?.mode ?? ''}:${initialName}:${open}`
  if (lastKey !== key) {
    setLastKey(key)
    setName(initialName)
    setError(null)
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) {
      setError(tr('名称不能为空'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (isRename && dialog) {
        await api('/api/projects/group', { action: 'rename', name: dialog.name, nextName: trimmed })
        onRenamed(dialog.name, trimmed)
        toast({ title: tr('已重命名分类为「{0}」', trimmed), tone: 'success' })
      } else {
        await api('/api/projects/group', { action: 'create', name: trimmed })
        toast({ title: tr('已新建分类「{0}」', trimmed), tone: 'success' })
      }
      await sessionStore.refresh()
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose()
      }}
      title={isRename ? tr('重命名分类') : tr('新建分类')}
      size="sm"
      error={error}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            {tr('取消')}
          </Button>
          <Button type="submit" form="tycho-grp-ed" variant="primary" disabled={busy}>
            {isRename ? tr('保存') : tr('创建')}
          </Button>
        </>
      }
    >
      <form id="tycho-grp-ed" onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{tr('分类名称')}</span>
          <input
            value={name}
            autoFocus
            placeholder={tr('例如：投研、工程')}
            onChange={(e) => setName(e.target.value)}
            className={INPUT_CLS}
          />
        </label>
      </form>
    </Dialog>
  )
}

function ProjectEditorDialog({
  target,
  onClose,
}: {
  target: ProjectEditorTarget | null
  onClose: () => void
}) {
  const { tr } = useLocale()
  const p = target?.project
  const parent = target?.parent
  const defaultGroup = target?.defaultGroup
  const open = Boolean(target)
  const [name, setName] = useState('')
  const [icon, setIcon] = useState('')
  const [group, setGroup] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastKey, setLastKey] = useState('')

  const key = `${p?.id || ''}:${parent?.id || ''}:${defaultGroup ?? ''}:${open}`
  if (lastKey !== key) {
    setLastKey(key)
    setName(p?.name || '')
    setIcon(p?.icon || '')
    setGroup(p?.group ?? defaultGroup ?? '')
    setNote(p?.note || '')
    setError(null)
  }

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) {
      setError(tr('名称不能为空'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const saved = await api<Project>('/api/project', {
        id: p?.id,
        parent: parent?.id,
        name: trimmed,
        icon: icon.trim(),
        group: group.trim(),
        note,
      })
      await sessionStore.refresh()
      onClose()
      if (!p) navigateProject(saved.id, 'new', 'chat')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose()
      }}
      title={
        p
          ? tr('编辑项目')
          : parent
            ? tr('在「{0}」中新建子项目', parent.name)
            : tr('新建项目')
      }
      error={error}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            {tr('取消')}
          </Button>
          <Button type="submit" form="tycho-proj-ed" variant="primary" disabled={busy}>
            {p ? tr('保存') : tr('创建')}
          </Button>
        </>
      }
    >
      <form id="tycho-proj-ed" onSubmit={save} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{tr('名称')}</span>
          <input
            value={name}
            autoFocus
            placeholder={tr('项目名称')}
            onChange={(e) => setName(e.target.value)}
            className={INPUT_CLS}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{tr('图标')}</span>
          <input
            value={icon}
            placeholder={tr('可选')}
            onChange={(e) => setIcon(e.target.value)}
            className={INPUT_CLS}
          />
        </label>
        {!parent && !p?.parent && (
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('分组')}</span>
            <CategorySelect
              ariaLabel={tr('分组')}
              value={group}
              onValueChange={setGroup}
            />
          </div>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{tr('说明')}</span>
          <textarea
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="rounded-control border border-border-strong bg-input p-2.5 text-ui text-content"
          />
        </label>
      </form>
    </Dialog>
  )
}
