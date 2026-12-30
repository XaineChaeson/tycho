import { QueryClientProvider } from '@tanstack/react-query'
import { FileText, MonitorDown, Plus } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project, SideQuestionQuote } from '../contracts/api.ts'
import { desktopBridge } from './desktop.ts'
import { api, isImeEvent } from './lib/api.ts'
import { useLocale } from './lib/i18n-react.ts'
import { queryClient } from './lib/query.ts'
import { navigate, navigateProject, parseHash, useRoute } from './lib/router.ts'
import { sessionStore, useSession } from './lib/store.ts'
import { ChatView } from './components/chat/ChatView.tsx'
import type { RemoteFileTarget } from './components/chat/remote-file-helpers.ts'
import { CommandPalette } from './components/shell/CommandPalette.tsx'
import { CompanionPane, type CompanionTab } from './components/shell/CompanionPane.tsx'
import { LoginGate } from './components/shell/LoginGate.tsx'
import { Sidebar } from './components/shell/Sidebar.tsx'
import { Topbar } from './components/shell/Topbar.tsx'
import { UpdateAvailableBanner } from './components/shell/UpdateAvailableBanner.tsx'
import { Button, Dialog, EmptyState, INPUT_CLS, LoadingState, Sheet, ToastProvider, toast } from './components/ui/index.ts'

const RemoteFilePreview = lazy(() => import('./components/chat/RemoteFilePreview.tsx'))

const SettingsShell = lazy(() => import('./components/settings/SettingsShell.tsx').then((m) => ({ default: m.SettingsShell })))
const ProjectSettings = lazy(() => import('./components/project/ProjectSettings.tsx').then((m) => ({ default: m.ProjectSettings })))
const OverviewView = lazy(() => import('./components/project/OverviewView.tsx').then((m) => ({ default: m.OverviewView })))
const InboxView = lazy(() => import('./components/project/InboxView.tsx').then((m) => ({ default: m.InboxView })))
const WorkView = lazy(() => import('./components/project/WorkView.tsx').then((m) => ({ default: m.WorkView })))
const SchedulesView = lazy(() => import('./components/project/SchedulesView.tsx').then((m) => ({ default: m.SchedulesView })))
const FilesTransferView = lazy(() => import('./components/project/FilesTransferView.tsx').then((m) => ({ default: m.FilesTransferView })))
const WikiView = lazy(() => import('./components/project/WikiView.tsx').then((m) => ({ default: m.WikiView })))
const WikiWorkspace = lazy(() => import('./components/wiki/WikiWorkspace.tsx').then((m) => ({ default: m.WikiWorkspace })))
const SkillsWorkspace = lazy(() => import('./components/skills/SkillsWorkspace.tsx').then((m) => ({ default: m.SkillsWorkspace })))

interface InstallPromptEvent extends Event { prompt(): Promise<unknown> }
const isEditable = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes((el as HTMLInputElement).type)))

function WorkspaceApp() {
  const { tr, trLabel } = useLocale()
  const session = useSession()
  const route = useRoute()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileSidebar, setMobileSidebar] = useState(false)
  const [mobileClosing, setMobileClosing] = useState(false)
  const mobileCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const openMobileSidebar = useCallback(() => {
    if (mobileCloseTimer.current) { clearTimeout(mobileCloseTimer.current); mobileCloseTimer.current = null }
    setMobileClosing(false)
    setMobileSidebar(true)
  }, [])
  const closeMobileSidebar = useCallback(() => {
    setMobileSidebar(false)
    if (sidebarCollapsed) {
      if (mobileCloseTimer.current) clearTimeout(mobileCloseTimer.current)
      setMobileClosing(true)
      mobileCloseTimer.current = setTimeout(() => { mobileCloseTimer.current = null; setMobileClosing(false) }, 180)
    }
  }, [sidebarCollapsed])
  useEffect(() => () => { if (mobileCloseTimer.current) clearTimeout(mobileCloseTimer.current) }, [])
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [welcomeOpen, setWelcomeOpen] = useState(false)
  const [welcomeName, setWelcomeName] = useState('')
  const [welcomeIcon, setWelcomeIcon] = useState('')
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null)
  const [companionOpen, setCompanionOpen] = useState(() => localStorage.getItem('tycho.companion.open') === '1')
  const [companionTab, setCompanionTab] = useState<CompanionTab>(() => {
    const s = localStorage.getItem('tycho.companion.tab')
    return s === 'preview' || s === 'files' || s === 'wiki' ? s : 'work'
  })
  const [previewTarget, setPreviewTarget] = useState<RemoteFileTarget | null>(null)
  const [previewExpanded, setPreviewExpanded] = useState(false)
  const [previewSheetOpen, setPreviewSheetOpen] = useState(false)

  useEffect(() => {
    void sessionStore.connect()
    if (window.isSecureContext && 'serviceWorker' in navigator && !desktopBridge.isDesktop()) {
      navigator.serviceWorker.register('/sw.js', { type: 'module', updateViaCache: 'none' }).catch(() => {})
    }
    const onInstall = (e: Event) => { e.preventDefault(); setInstallPrompt(e as InstallPromptEvent) }
    const onInstalled = () => setInstallPrompt(null)
    const preventDrop = (e: DragEvent) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() }
    window.addEventListener('beforeinstallprompt', onInstall); window.addEventListener('appinstalled', onInstalled)
    window.addEventListener('dragover', preventDrop); window.addEventListener('drop', preventDrop)
    return () => { window.removeEventListener('beforeinstallprompt', onInstall); window.removeEventListener('appinstalled', onInstalled); window.removeEventListener('dragover', preventDrop); window.removeEventListener('drop', preventDrop) }
  }, [])

  useEffect(() => { if (session.status === 'ready' && !location.hash) { const s = localStorage.getItem('tycho.route'); if (s) navigate(parseHash(s), true) } }, [session.status])

  const visibleProjects = useMemo(() => session.state.projects.filter((p) => !p.archived).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)), [session.state.projects])
  const activeProject = useMemo(() => {
    if (route.kind === 'project') { const w = route.projectId || localStorage.getItem('tycho.project') || ''; return visibleProjects.find((p) => p.id === w) ?? session.state.projects.find((p) => p.id === w) ?? visibleProjects[0] }
    return route.kind === 'global' && route.projectFilter ? session.state.projects.find((p) => p.id === route.projectFilter) : undefined
  }, [route, visibleProjects, session.state.projects])
  const activeTopic = useMemo(() => {
    if (route.kind !== 'project' || route.tab !== 'chat' || !activeProject || route.topicId === 'new') return undefined
    const all = session.state.topics.filter((t) => t.project === activeProject.id)
    if (route.topicId) return all.find((t) => t.id === route.topicId)
    const saved = localStorage.getItem(`tycho.topic.${activeProject.id}`), activeOnly = all.filter((t) => !t.archived).sort((a, b) => b.updated - a.updated)
    return activeOnly.find((t) => t.id === saved) ?? activeOnly[0]
  }, [route, activeProject, session.state.topics])

  const activeRouteTab = route.kind === 'project' ? route.tab : ''

  useEffect(() => {
    setPreviewTarget(null)
    setPreviewExpanded(false)
    setPreviewSheetOpen(false)
  }, [activeProject?.id])

  const openRemoteFile = useCallback((target: RemoteFileTarget) => {
    setPreviewTarget(target)
    const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 1280
    if (isDesktop && route.kind === 'project' && activeRouteTab === 'chat') {
      setCompanionOpen(true)
      setCompanionTab('preview')
      try {
        localStorage.setItem('tycho.companion.open', '1')
        localStorage.setItem('tycho.companion.tab', 'preview')
      } catch {}
    } else {
      setPreviewSheetOpen(true)
    }
  }, [route.kind, activeRouteTab])

  const expandPreviewModal = useCallback(() => {
    setPreviewSheetOpen(false)
    setPreviewExpanded(true)
  }, [])

  const dispatchPreviewQuote = useCallback((mode: 'quote' | 'sideq', quote: SideQuestionQuote) => {
    if (!activeProject?.id) return
    setPreviewExpanded(false)
    setPreviewSheetOpen(false)
    const fire = () => {
      window.dispatchEvent(new CustomEvent('tycho:chat-quote', {
        detail: { projectId: activeProject.id, mode, quote },
      }))
    }
    if (route.kind !== 'project' || activeRouteTab !== 'chat') {
      navigateProject(activeProject.id, activeTopic?.id, 'chat')
      window.setTimeout(fire, 60)
      return
    }
    fire()
  }, [activeProject?.id, activeTopic?.id, route.kind, activeRouteTab])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (session.status !== 'ready' || isImeEvent(e) || e.repeat || e.altKey || e.defaultPrevented || !(e.ctrlKey || e.metaKey)) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]:not([data-closed]),[role="alertdialog"]:not([data-closed])')) return
      const chord = (e.shiftKey ? 'shift+' : '') + e.key.toLowerCase()
      if (chord === 'b' && isEditable(e.target)) return
      if (chord === 'k') { e.preventDefault(); setPaletteOpen(true) }
      else if (chord === '/') { e.preventDefault(); setShortcutsOpen(true) }
      else if (chord === 'b') { e.preventDefault(); if (window.innerWidth < 768) { if (mobileSidebar) closeMobileSidebar(); else openMobileSidebar() } else setSidebarCollapsed((v) => !v) }
      else if (chord === 'o' && activeProject) { e.preventDefault(); navigateProject(activeProject.id, 'new', 'chat') }
      else if (chord === 'shift+f') { e.preventDefault(); window.dispatchEvent(new Event('tycho:focus-composer')) }
      else if (chord === 'shift+u') { e.preventDefault(); window.dispatchEvent(new Event('tycho:upload-composer')) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [session.status, activeProject?.id, mobileSidebar, openMobileSidebar, closeMobileSidebar])

  useEffect(() => {
    if (session.status !== 'ready') return
    const title = route.kind === 'settings' ? tr('设置')
      : route.kind === 'project' && activeProject ? activeProject.name
        : route.kind === 'global' && route.tab === 'wiki' ? tr('知识库')
          : route.kind === 'global' && route.tab === 'skills' ? tr('技能')
            : route.kind === 'global' && route.tab === 'inbox' ? tr('收件箱')
              : route.kind === 'global' && route.tab === 'schedules' ? tr('定时')
                : tr('工作概览')
    document.title = `${title} · tycho`
  }, [session.status, route, activeProject?.name, tr])

  if (session.status === 'booting') return <div id="boot" role="status" className="flex h-dvh w-full items-center justify-center bg-canvas"><LoadingState label={tr('正在连接…')} /></div>
  if (session.status === 'login') return <LoginGate initialError={session.loginError} />
  if (route.kind === 'settings') {
    return (
      <div className="flex h-dvh w-full flex-col bg-canvas">
        <Suspense fallback={<LoadingState />}><SettingsShell section={route.section} /></Suspense>
        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} activeProjectId={activeProject?.id} onOpenShortcuts={() => setShortcutsOpen(true)} />
      </div>
    )
  }

  const mod = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl + '
  const toggleCompanion = () => setCompanionOpen((v) => { const n = !v; try { localStorage.setItem('tycho.companion.open', n ? '1' : '0') } catch {} return n })
  const previewTitle =
    previewTarget?.label
    || previewTarget?.path.split(/[/\\]/).filter(Boolean).at(-1)
    || tr('预览')

  return (
    <div id="shell" className="flex h-dvh w-full overflow-hidden bg-canvas text-content">
      <a href="#view" className="fixed -left-[9999px] top-2 z-[var(--z-toast)] inline-flex items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] rounded-control bg-accent px-3 py-2 text-ui font-medium text-on-accent focus-visible:left-3">{tr('跳到主内容')}</a>
      {(!sidebarCollapsed || mobileSidebar || mobileClosing) && <Sidebar route={route} activeProjectId={activeProject?.id} mobileOpen={mobileSidebar} desktopCollapsed={sidebarCollapsed} onCloseMobile={closeMobileSidebar} onOpenCommand={() => setPaletteOpen(true)} />}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <Topbar route={route} project={activeProject} topic={activeTopic} sidebarCollapsed={sidebarCollapsed} companionOpen={companionOpen}
          onToggleMobileSidebar={openMobileSidebar} onToggleDesktopSidebar={() => setSidebarCollapsed((v) => !v)} onToggleCompanion={toggleCompanion} />
        <UpdateAvailableBanner />
        {session.desktopRevoked && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-status-danger-stroke bg-status-danger-bg px-4 py-2 text-caption text-status-danger-fg">
            <span>{tr('本机桌面身份已被吊销，请重置后重新绑定。')}</span>
            <Button size="sm" variant="primary" onClick={async () => { try { await desktopBridge.resetIdentity(); sessionStore.clearRevokedBanner(); toast(tr('已重置桌面身份，正在重新连接…')); await sessionStore.refresh() } catch (e) { toast(e as Error) } }}>{tr('重置本机桌面身份')}</Button>
          </div>
        )}
        <section id="view" tabIndex={-1} className="flex min-h-0 flex-1 overflow-hidden outline-none">
          <Suspense fallback={<div className="flex-1"><LoadingState /></div>}>
            {route.kind === 'global' ? (
              <div style={{ containerType: 'inline-size' }} className="flex-1 overflow-y-auto">
                {route.tab === 'overview' && <OverviewView />}
                {route.tab === 'inbox' && <InboxView />}
                {route.tab === 'schedules' && <SchedulesView project={activeProject} />}
                {route.tab === 'wiki' && <WikiWorkspace initialVaultId={route.wikiVault} initialPath={route.wikiPath} />}
                {route.tab === 'skills' && <SkillsWorkspace />}
              </div>
            ) : !activeProject ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState title={tr('创建你的第一个项目')} description={tr('选择执行机器和工作目录，开始原生会话。')} action={<Button variant="primary" onClick={() => setWelcomeOpen(true)}><Plus className="h-4 w-4" aria-hidden="true" />{tr('新建项目')}</Button>} />
              </div>
            ) : route.tab === 'chat' ? (
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <ChatView
                  key={activeProject.id}
                  project={activeProject}
                  topic={activeTopic}
                  onOpenFile={openRemoteFile}
                />
                {companionOpen && (
                  <CompanionPane
                    tab={companionTab}
                    hasPreview={Boolean(previewTarget)}
                    onTabChange={(t) => {
                      setCompanionTab(t)
                      try { localStorage.setItem('tycho.companion.tab', t) } catch {}
                    }}
                    onClose={toggleCompanion}
                  >
                    {companionTab === 'preview' && (
                      previewTarget ? (
                        <Suspense fallback={<LoadingState />}>
                          <RemoteFilePreview
                            target={previewTarget}
                            onNavigate={setPreviewTarget}
                            onClose={() => setPreviewTarget(null)}
                            onExpandModal={expandPreviewModal}
                            onQuote={(q) => dispatchPreviewQuote('quote', q)}
                            onSideQuestion={(q) => dispatchPreviewQuote('sideq', q)}
                            project={activeProject}
                          />
                        </Suspense>
                      ) : (
                        <div className="flex flex-1 items-center justify-center p-4">
                          <EmptyState
                            icon={<FileText className="h-5 w-5" aria-hidden="true" />}
                            title={trLabel(undefined, '暂无预览文件')}
                            description={trLabel(undefined, '点击对话里的文件链接或前往「文件」选择要预览的文档')}
                          />
                        </div>
                      )
                    )}
                    {companionTab === 'work' && <WorkView project={activeProject} compact />}
                    {companionTab === 'files' && (
                      <FilesTransferView project={activeProject} compact onOpenFile={openRemoteFile} />
                    )}
                    {companionTab === 'wiki' && <WikiView project={activeProject} compact />}
                  </CompanionPane>
                )}
              </div>
            ) : route.tab === 'settings' ? (
              <ProjectSettings project={activeProject} section={route.settingsSection} />
            ) : (
              <div style={{ containerType: 'inline-size' }} className="flex-1 overflow-y-auto">
                {route.tab === 'work' && <WorkView project={activeProject} />}
                {route.tab === 'files' && (
                  <FilesTransferView project={activeProject} onOpenFile={openRemoteFile} />
                )}
                {route.tab === 'wiki' && <WikiView project={activeProject} />}
              </div>
            )}
          </Suspense>
        </section>
      </main>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} activeProjectId={activeProject?.id} onOpenShortcuts={() => setShortcutsOpen(true)} />
      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} title={tr('键盘快捷键')} size="sm">
        <div className="flex flex-col gap-2 text-ui">
          {[
            [tr('搜索'), `${mod}K`],
            [tr('新建对话'), `${mod}O`],
            [tr('收起侧栏'), `${mod}B`],
            [tr('聚焦输入框'), `${mod}Shift + F`],
            [tr('添加附件'), `${mod}Shift + U`],
            [tr('侧边追问'), 'Alt + B'],
            [tr('发送消息'), 'Enter'],
            [tr('换行'), 'Shift + Enter'],
            [tr('键盘快捷键'), `${mod}/`],
          ].map(([lbl, k]) => (
            <div key={lbl} className="flex items-center justify-between gap-2"><span>{lbl}</span><kbd className="rounded-chip border border-border-subtle bg-subtle px-1.5 py-0.5 font-code text-micro text-content-secondary">{k}</kbd></div>
          ))}
          <small className="pt-1 text-caption text-content-secondary">{tr('将文件拖到对话，或直接粘贴到输入框。')}</small>
          {installPrompt && <Button onClick={() => { const p = installPrompt; setInstallPrompt(null); void p.prompt().catch((e) => toast(e as Error)) }}><MonitorDown className="h-4 w-4" aria-hidden="true" />{tr('安装 Tycho')}</Button>}
        </div>
      </Dialog>
      <Dialog
        open={Boolean(previewExpanded && previewTarget)}
        onOpenChange={(v) => { if (!v) setPreviewExpanded(false) }}
        title={previewTitle}
        size="xl"
        className="sm:max-w-[min(1200px,96vw)]"
      >
        {previewTarget && (
          <div className="flex h-[74dvh] min-h-0 flex-col overflow-hidden rounded-card border border-border-subtle">
            <Suspense fallback={<LoadingState />}>
              <RemoteFilePreview
                target={previewTarget}
                onNavigate={setPreviewTarget}
                onQuote={(q) => dispatchPreviewQuote('quote', q)}
                onSideQuestion={(q) => dispatchPreviewQuote('sideq', q)}
                project={activeProject}
                expanded
              />
            </Suspense>
          </div>
        )}
      </Dialog>
      <Sheet
        open={Boolean(previewSheetOpen && previewTarget)}
        onOpenChange={(v) => { if (!v) setPreviewSheetOpen(false) }}
        title={previewTitle}
        widthClass="sm:w-[min(860px,96vw)]"
      >
        {previewTarget && (
          <div className="flex h-[74dvh] sm:h-[calc(100dvh-108px)] min-h-0 flex-col overflow-hidden rounded-card border border-border-subtle">
            <Suspense fallback={<LoadingState />}>
              <RemoteFilePreview
                target={previewTarget}
                onNavigate={setPreviewTarget}
                onExpandModal={expandPreviewModal}
                onQuote={(q) => dispatchPreviewQuote('quote', q)}
                onSideQuestion={(q) => dispatchPreviewQuote('sideq', q)}
                project={activeProject}
              />
            </Suspense>
          </div>
        )}
      </Sheet>
      <Dialog open={welcomeOpen} onOpenChange={setWelcomeOpen} title={tr('新建项目')} size="sm"
        footer={<><Button onClick={() => setWelcomeOpen(false)}>{tr('取消')}</Button><Button variant="primary" disabled={!welcomeName.trim()} onClick={async () => { const p = await api<Project>('/api/project', { name: welcomeName.trim(), icon: welcomeIcon.trim() }); setWelcomeName(''); setWelcomeIcon(''); setWelcomeOpen(false); await sessionStore.refresh(); navigateProject(p.id, 'new', 'chat') }}>{tr('创建')}</Button></>}>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('名称')}</span><input value={welcomeName} autoFocus placeholder={tr('项目名称')} onChange={(e) => setWelcomeName(e.target.value)} className={`${INPUT_CLS} w-full`} /></label>
          <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('图标')}</span><input value={welcomeIcon} placeholder={tr('可选')} onChange={(e) => setWelcomeIcon(e.target.value)} className={`${INPUT_CLS} w-full`} /></label>
        </div>
      </Dialog>
    </div>
  )
}

export const App = () => <QueryClientProvider client={queryClient}><ToastProvider><WorkspaceApp /></ToastProvider></QueryClientProvider>
