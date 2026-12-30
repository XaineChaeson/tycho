import {
  Archive, ArchiveRestore, ChevronDown, History, Menu, PanelLeftClose,
  PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, SquarePen, Trash2,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Project, Topic } from '../../../contracts/api.ts'
import { api, type ApiError } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject, type ProjectTab, type Route } from '../../lib/router.ts'
import { sessionStore, useSession } from '../../lib/store.ts'
import { formatProjectLabel } from '../../lib/ui-helpers.ts'
import { AlertDialog, Dialog, Popover } from '../ui/overlays.tsx'
import { Button, INPUT_CLS, Lozenge, Switch, cn } from '../ui/primitives.tsx'
import { toast } from '../ui/Toast.tsx'
import { ProjectBadge } from './Sidebar.tsx'

export function Topbar({
  route,
  project,
  topic,
  sidebarCollapsed,
  companionOpen,
  onToggleMobileSidebar,
  onToggleDesktopSidebar,
  onToggleCompanion,
}: {
  route: Route
  project?: Project
  topic?: Topic
  sidebarCollapsed: boolean
  companionOpen: boolean
  onToggleMobileSidebar: () => void
  onToggleDesktopSidebar: () => void
  onToggleCompanion: () => void
}) {
  const { tr } = useLocale()
  const { state, reconnecting } = useSession()
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)

  const inflight = useMemo(
    () => new Set(state.activity?.inflightTopicIds ?? []),
    [state.activity?.inflightTopicIds],
  )
  const recent = useMemo(
    () =>
      project
        ? state.topics
            .filter((t) => t.project === project.id && !t.archived)
            .sort((a, b) => b.updated - a.updated)
        : [],
    [state.topics, project?.id],
  )
  const parentProject = useMemo(
    () => (project?.parent ? state.projects.find((p) => p.id === project.parent) : undefined),
    [project?.parent, state.projects],
  )
  const projectLabel = project ? formatProjectLabel(project, state.projects) : ''

  const tabs: Array<[ProjectTab, string]> = [
    ['chat', tr('对话')],
    ['work', tr('工作')],
    ['files', tr('文件')],
    ['wiki', tr('项目知识')],
    ['settings', tr('项目设置')],
  ]
  const globalTitles = {
    overview: tr('工作概览'),
    inbox: tr('收件箱'),
    schedules: tr('定时'),
    wiki: tr('知识库'),
    skills: tr('技能'),
  }

  const tabList = (cls: string) =>
    route.kind === 'project' && project ? (
      <nav aria-label={projectLabel} className={cls}>
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-current={route.tab === id ? 'page' : undefined}
            onClick={() => navigateProject(project.id, id === 'chat' ? topic?.id : undefined, id)}
            className={cn(
              'inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)]',
              '[@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center',
              'rounded-control px-2.5 text-ui whitespace-nowrap cursor-pointer',
              'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
              route.tab === id
                ? 'bg-selected text-accent font-semibold'
                : 'text-content-secondary hover:bg-hover hover:text-content',
            )}
          >
            {label}
          </button>
        ))}
      </nav>
    ) : null

  return (
    <header id="top" className="flex shrink-0 flex-col border-b border-border bg-canvas">
      <div className="flex min-h-[var(--topbar-height)] min-w-0 items-center gap-1.5 px-2.5 sm:gap-2 sm:px-3">
        <Button
          variant="ghost"
          size="icon"
          aria-label={tr('打开导航')}
          onClick={onToggleMobileSidebar}
          className="md:hidden"
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={sidebarCollapsed ? tr('展开侧栏') : tr('收起侧栏')}
          title={sidebarCollapsed ? tr('展开侧栏') : tr('收起侧栏')}
          onClick={onToggleDesktopSidebar}
          className="hidden md:inline-flex"
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>

        {route.kind === 'project' && project ? (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1 sm:flex-initial">
              {parentProject && (
                <>
                  <button
                    type="button"
                    title={parentProject.name}
                    onClick={() => navigateProject(parentProject.id)}
                    className={cn(
                      'hidden sm:inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)]',
                      'max-w-[110px] xl:max-w-[150px] shrink items-center rounded-control px-1.5 text-ui text-content-secondary',
                      'hover:bg-hover hover:text-content cursor-pointer',
                      'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                    )}
                  >
                    <span className="truncate">{parentProject.name}</span>
                  </button>
                  <span className="hidden sm:inline shrink-0 text-content-tertiary" aria-hidden="true">
                    /
                  </span>
                </>
              )}

              <Popover
                open={switcherOpen}
                onOpenChange={setSwitcherOpen}
                className="w-[min(92vw,320px)] p-1.5"
                trigger={
                  <button
                    type="button"
                    aria-label={tr('切换对话')}
                    title={projectLabel}
                    className={cn(
                      'page-title flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)]',
                      'min-w-0 flex-1 sm:flex-initial sm:max-w-[210px] xl:max-w-[320px] items-center gap-1.5',
                      'rounded-control px-2 text-ui hover:bg-hover cursor-pointer',
                      'transition-[background-color] duration-[var(--duration-fast)] ease-ui',
                    )}
                  >
                    <ProjectBadge project={project} />
                    {parentProject && (
                      <>
                        <span className="max-w-[72px] shrink truncate text-content-secondary sm:hidden">
                          {parentProject.name}
                        </span>
                        <span className="shrink-0 text-content-tertiary sm:hidden" aria-hidden="true">
                          /
                        </span>
                      </>
                    )}
                    <span
                      className={cn(
                        'truncate font-semibold text-content',
                        route.tab === 'chat' ? 'max-w-[84px] sm:max-w-[100px] xl:max-w-[120px] shrink' : 'min-w-0',
                      )}
                    >
                      {project.name}
                    </span>
                    {route.tab === 'chat' && (
                      <>
                        <span className="shrink-0 text-content-tertiary">/</span>
                        <span className="min-w-0 flex-1 truncate text-left text-content-secondary">
                          {topic ? topic.name : tr('新建对话')}
                        </span>
                      </>
                    )}
                    <ChevronDown
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 text-content-secondary transition-transform duration-[var(--duration-fast)] ease-ui',
                        switcherOpen && 'rotate-180',
                      )}
                      aria-hidden="true"
                    />
                  </button>
                }
              >
                <div className="flex flex-col gap-0.5">
                  {recent.slice(0, 5).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setSwitcherOpen(false)
                        navigateProject(project.id, t.id, 'chat')
                      }}
                      className={cn(
                        'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)]',
                        'items-center gap-2 rounded-control px-2.5 text-left text-ui cursor-pointer hover:bg-hover',
                        topic?.id === t.id && 'bg-selected text-accent font-semibold',
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{t.name}</span>
                      {inflight.has(t.id) && <span className="h-2 w-2 shrink-0 rounded-pill bg-accent" />}
                    </button>
                  ))}
                  {recent.length === 0 && (
                    <div className="px-2.5 py-2 text-caption text-content-secondary">{tr('暂无对话')}</div>
                  )}
                  <div className="my-1 border-t border-border-subtle" />
                  <Button
                    variant="ghost"
                    size="sm"
                    className="justify-start"
                    onClick={() => {
                      setSwitcherOpen(false)
                      navigateProject(project.id, 'new', 'chat')
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr('新建对话')}</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="justify-start"
                    onClick={() => {
                      setSwitcherOpen(false)
                      setHistoryOpen(true)
                    }}
                  >
                    <History className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr('全部历史…')}</span>
                  </Button>
                </div>
              </Popover>
            </div>

            {tabList('hidden min-w-0 items-center gap-0.5 overflow-x-auto sm:flex')}
            <span className="hidden sm:block sm:flex-1" />
            {reconnecting && <Lozenge tone="warning">{tr('正在重连…')}</Lozenge>}
            {route.tab === 'chat' && (
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={tr('新建')}
                  title={tr('新建')}
                  onClick={() => navigateProject(project.id, 'new', 'chat')}
                >
                  <SquarePen className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">{tr('新建')}</span>
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={tr('对话历史')}
                  title={tr('对话历史')}
                  onClick={() => setHistoryOpen(true)}
                >
                  <History className="h-4 w-4" aria-hidden="true" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  active={companionOpen}
                  aria-label={tr('分屏侧栏')}
                  title={tr('分屏侧栏')}
                  aria-pressed={companionOpen}
                  onClick={onToggleCompanion}
                  className="hidden xl:inline-flex"
                >
                  {companionOpen ? (
                    <PanelRightClose className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
            )}
            <TopicHistoryDialog
              project={project}
              currentTopicId={topic?.id}
              open={historyOpen}
              onOpenChange={setHistoryOpen}
            />
          </>
        ) : (
          <>
            <b className="page-title truncate text-subtitle font-semibold text-content">
              {route.kind === 'global' ? globalTitles[route.tab] : tr('设置')}
            </b>
            <span className="flex-1" />
            {reconnecting && <Lozenge tone="warning">{tr('正在重连…')}</Lozenge>}
          </>
        )}
      </div>
      {tabList('flex items-center gap-1 overflow-x-auto border-t border-border-subtle px-2 py-1 sm:hidden')}
    </header>
  )
}

function TopicHistoryDialog({
  project,
  currentTopicId,
  open,
  onOpenChange,
}: {
  project: Project
  currentTopicId?: string
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const { tr, trError, fmtDate } = useLocale()
  const { state } = useSession()
  const errToast = (err: unknown) =>
    toast({ tone: 'danger', title: trError((err as ApiError)?.code, (err as Error)?.message || String(err)) })
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [renameTarget, setRenameTarget] = useState<Topic | null>(null)
  const [renameVal, setRenameVal] = useState('')
  const [delTarget, setDelTarget] = useState<{ topic: Topic; cascadeIm?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)

  const list = useMemo(() => {
    const q = query.trim().toLowerCase()
    return state.topics
      .filter((t) => t.project === project.id && (showArchived || !t.archived) && (!q || t.name.toLowerCase().includes(q)))
      .sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || b.updated - a.updated)
  }, [state.topics, project.id, showArchived, query])

  const doDelete = async () => {
    if (!delTarget) return
    setBusy(true)
    try {
      await api('/api/topic/delete', {
        id: delTarget.topic.id,
        ...(delTarget.cascadeIm ? { cascadeIm: true } : {}),
      })
      toast({ title: tr('已永久删除对话'), tone: 'success' })
      const wasCur = currentTopicId === delTarget.topic.id
      setDelTarget(null)
      await sessionStore.refresh()
      if (wasCur) navigateProject(project.id, 'new', 'chat')
    } catch (err) {
      const ae = err as ApiError
      if (ae.status === 409 && ae.code === 'IM_BINDING_ACTIVE' && !delTarget.cascadeIm) {
        setDelTarget({ topic: delTarget.topic, cascadeIm: true })
      } else {
        toast(err as Error)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        title={tr('对话历史')}
        description={formatProjectLabel(project, state.projects)}
        size="lg"
        footer={
          <>
            <Button onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
            <Button
              variant="primary"
              onClick={() => {
                onOpenChange(false)
                navigateProject(project.id, 'new', 'chat')
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('新建对话')}</span>
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <input
              value={query}
              aria-label={tr('筛选对话历史')}
              placeholder={tr('搜索对话')}
              onChange={(e) => setQuery(e.target.value)}
              className={cn(INPUT_CLS, 'min-w-0 flex-1')}
            />
            <Switch checked={showArchived} onCheckedChange={setShowArchived} label={tr('显示已归档')} />
          </div>
          <div role="list" className="flex flex-col divide-y divide-border-subtle rounded-card border border-border-subtle">
            {list.length === 0 ? (
              <div className="px-4 py-8 text-center text-caption text-content-secondary">{tr('暂无对话')}</div>
            ) : (
              list.map((t) => (
                <div key={t.id} role="listitem" className="flex items-center gap-2 px-3 py-2 hover:bg-hover">
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false)
                      navigateProject(project.id, t.id, 'chat')
                    }}
                    className="min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-content">{t.name}</span>
                      {t.archived && <Lozenge tone="neutral">{tr('已归档')}</Lozenge>}
                    </div>
                    <div className="text-caption text-content-secondary tabular">
                      {t.driver} · {fmtDate(t.updated)}
                    </div>
                  </button>
                  {t.archived ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={tr('恢复对话')}
                      title={tr('恢复对话')}
                      onClick={async () => {
                        try {
                          await api('/api/topic', { id: t.id, archived: false })
                          toast({ title: tr('已恢复对话'), tone: 'success' })
                          await sessionStore.refresh()
                        } catch (err) {
                          errToast(err)
                        }
                      }}
                    >
                      <ArchiveRestore className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={tr('重命名')}
                        title={tr('重命名')}
                        onClick={() => {
                          setRenameTarget(t)
                          setRenameVal(t.name)
                        }}
                      >
                        <SquarePen className="h-4 w-4" aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={tr('归档对话')}
                        title={tr('归档对话')}
                        onClick={async () => {
                          try {
                            await api('/api/topic', { id: t.id, archived: true })
                            toast({ title: tr('已归档对话'), tone: 'success' })
                            await sessionStore.refresh()
                          } catch (err) {
                            errToast(err)
                          }
                        }}
                      >
                        <Archive className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={tr('永久删除对话')}
                    title={tr('永久删除对话')}
                    className="text-status-danger-fg"
                    onClick={() => setDelTarget({ topic: t })}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
              ))
            )}
          </div>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(v) => { if (!v) setRenameTarget(null) }}
        title={tr('重命名')}
        size="sm"
        footer={
          <>
            <Button onClick={() => setRenameTarget(null)}>{tr('取消')}</Button>
            <Button
              variant="primary"
              disabled={!renameVal.trim()}
              onClick={async () => {
                if (!renameTarget) return
                try {
                  await api('/api/topic', { id: renameTarget.id, name: renameVal.trim() })
                  setRenameTarget(null)
                  await sessionStore.refresh()
                } catch (err) {
                  errToast(err)
                }
              }}
            >
              {tr('保存')}
            </Button>
          </>
        }
      >
        <input
          value={renameVal}
          autoFocus
          aria-label={tr('重命名')}
          onChange={(e) => setRenameVal(e.target.value)}
          className={cn(INPUT_CLS, 'w-full')}
        />
      </Dialog>

      <AlertDialog
        open={Boolean(delTarget)}
        onOpenChange={(v) => { if (!v) setDelTarget(null) }}
        title={tr('确认永久删除对话')}
        description={
          delTarget?.cascadeIm
            ? tr('该对话仍关联外部聊天绑定或事件来源，确认一并解除并永久删除？')
            : delTarget
              ? tr(
                  '确定永久删除对话「{0}」？该对话的历史消息、回执与本地线程绑定将被永久移除，不会删除本地代码目录。',
                  delTarget.topic.name,
                )
              : ''
        }
        confirmLabel={delTarget?.cascadeIm ? tr('一并解除并永久删除') : tr('永久删除对话')}
        danger
        busy={busy}
        onConfirm={doDelete}
      />
    </>
  )
}
