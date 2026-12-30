import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowUpRight, BookOpen, Check, ChevronDown, Clock, Ellipsis, FolderTree as FolderTreeIcon,
  Home, Network, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, Settings, Sparkles, X,
} from 'lucide-react'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateGlobal } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Field, useConfirm } from '../settings/shared.tsx'
import type { FolderTreeItem } from '../ui/FolderTree.tsx'
import {
  Button, Dialog, EmptyState, ErrorState, INPUT_CLS, LoadingState, Lozenge,
  Menu, MenuItem, MenuSeparator, Select, Sheet, SkeletonCard, StatusDot,
  Tooltip, cn, toast, type SelectOption,
} from '../ui/index.ts'
import { WikiHomeView } from './WikiHomeView.tsx'
import { WikiPageEditor } from './WikiPageEditor.tsx'
import { WikiPageReader } from './WikiPageReader.tsx'
import { WikiVaultManageSheet } from './WikiVaultManageSheet.tsx'
import {
  PINNED_WIKI_PATHS, buildFolderLabels, buildPagePath, buildWikiPageParams,
  extractFolderOptions, extractTopLevelFolders, getProjectDefaultFolder,
  isProjectVaultReadOnly, normalizeLintIssues, resolveWikiTarget, slugifyTitle, wt,
  type FullPage, type LintIssueRow, type PageSummary, type Vault, type WikiMode,
} from './wiki-helpers.ts'

const FolderTree = lazy(() => import('../ui/FolderTree.tsx'))
const WikiGraph = lazy(() => import('../project/WikiGraph.tsx'))

const ICO = 'h-3.5 w-3.5'
const EMPTY_PAGES: PageSummary[] = []
const NEW_FOLDER_VAL = '__tycho_new_folder__'
const CLEAR_BTN_CLS =
  'absolute right-1.5 [@media(pointer:coarse)]:right-0 inline-flex min-h-[24px] min-w-[24px] ' +
  '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] ' +
  'items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer'
const PICKER_CLS =
  'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 items-center justify-between gap-2 ' +
  'rounded-control border border-border bg-rail px-3 py-1.5 text-left text-ui text-content cursor-pointer hover:bg-hover ' +
  'transition-[background-color] duration-[var(--duration-fast)] ease-ui'

export type WikiWorkspaceProps = {
  project?: Project; compact?: boolean; defaultManageOpen?: boolean; initialVaultId?: string; initialPath?: string
}

type PathDialogState =
  | { kind: 'create'; title: string; folder: string; customFolder: string; slug: string; editSlug: boolean; busy: false; err: null }
  | { kind: 'move'; page: FullPage; folder: string; customFolder: string; slug: string; busy: boolean; err: string | null }

function readHashWikiParams(): { vaultId: string; path: string } {
  if (typeof location === 'undefined') return { vaultId: '', path: '' }
  const idx = location.hash.indexOf('?')
  if (idx < 0) return { vaultId: '', path: '' }
  const q = new URLSearchParams(location.hash.slice(idx + 1))
  return {
    vaultId: (q.get('vault') || q.get('vault_id') || '').trim(),
    path: (q.get('path') || '').trim(),
  }
}

export function WikiWorkspace({ project, compact, defaultManageOpen, initialVaultId, initialPath }: WikiWorkspaceProps) {
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const initHash = !project ? readHashWikiParams() : { vaultId: '', path: '' }
  const startVaultId = initialVaultId?.trim() || initHash.vaultId
  const startPath = initialPath?.trim() || initHash.path
  const [vaultId, setVaultId] = useState(startVaultId)
  const [mode, setMode] = useState<WikiMode>(startPath ? 'read' : 'home')
  const [activePath, setActivePath] = useState(startPath)
  const [treeSearch, setTreeSearch] = useState('')
  const [inclDep, setInclDep] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(Boolean(defaultManageOpen))
  const [syncBusy, setSyncBusy] = useState(false)
  const [lintBusy, setLintBusy] = useState(false)
  const [lintResult, setLintResult] = useState<{ scanned: number; issues: LintIssueRow[] } | null>(null)
  const [editorDirty, setEditorDirty] = useState(false)
  const [editTarget, setEditTarget] = useState<{ path: string; title?: string; page?: FullPage } | null>(null)
  const [pathDlg, setPathDlg] = useState<PathDialogState | null>(null)
  const [graphFocus, setGraphFocus] = useState<{ path?: string; scope: 'global' | 'local' }>({ scope: 'global' })

  const prevScopeRef = useRef({ projectId: project?.id, initialVaultId, initialPath })
  useEffect(() => { if (defaultManageOpen) setManageOpen(true) }, [defaultManageOpen])
  useEffect(() => {
    const prev = prevScopeRef.current
    if (prev.projectId === project?.id && prev.initialVaultId === initialVaultId && prev.initialPath === initialPath) return
    prevScopeRef.current = { projectId: project?.id, initialVaultId, initialPath }
    const hashParams = !project ? readHashWikiParams() : { vaultId: '', path: '' }
    const nextVault = initialVaultId?.trim() || hashParams.vaultId
    const nextPath = initialPath?.trim() || hashParams.path
    if (nextVault) setVaultId(nextVault)
    setActivePath(nextPath); setMode(nextPath ? 'read' : 'home'); setEditTarget(null); setEditorDirty(false); setLintResult(null)
  }, [project?.id, initialVaultId, initialPath])

  useEffect(() => {
    if (project || typeof window === 'undefined') return
    const onHash = () => {
      const { vaultId: hv, path: hp } = readHashWikiParams()
      if (hv) setVaultId(hv)
      if (hp) { setActivePath(hp); setMode('read'); setEditTarget(null); setEditorDirty(false) }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [project])

  const invalidateWikiLists = () =>
    Promise.all(['wiki-vaults', 'wiki-pages', 'wiki-home-search', 'wiki-vault-folders'].map((k) => qc.invalidateQueries({ queryKey: [k] })))
  const invalidateWiki = () =>
    Promise.all([invalidateWikiLists(), qc.invalidateQueries({ queryKey: ['wiki-page'] })])

  const vaultsQ = useQuery({
    queryKey: ['wiki-vaults', project?.id ?? 'global'],
    queryFn: () => api<{ vaults: Vault[] }>(project ? `/api/wiki?${new URLSearchParams({ project: project.id })}` : '/api/wiki'),
  })
  const vaults = vaultsQ.data?.vaults ?? []

  useEffect(() => {
    if (!vaults.length) return
    if (!vaults.some((v) => v.id === vaultId)) { setVaultId(vaults[0]?.id ?? ''); setLintResult(null) }
  }, [vaults, vaultId])

  const vault = vaults.find((v) => v.id === vaultId)
  const readOnly = useMemo(() => isProjectVaultReadOnly(vault, project, state.projects), [vault, project, state.projects])
  const defaultFolder = useMemo(() => getProjectDefaultFolder(vault, project, state.projects), [vault, project, state.projects])

  const pagesQ = useQuery({
    queryKey: ['wiki-pages', project?.id ?? 'global', vaultId, inclDep],
    queryFn: () => {
      const qs = new URLSearchParams({ vault_id: vaultId, include_deprecated: String(inclDep) })
      if (project) qs.set('project', project.id)
      return api<{ pages?: PageSummary[]; items?: PageSummary[] }>(`/api/wiki/pages?${qs}`)
    },
    enabled: Boolean(vaultId),
  })
  const pages = pagesQ.data?.pages ?? pagesQ.data?.items ?? EMPTY_PAGES
  const resolveGraphTarget = useCallback(
    (cur: string, raw: string) => resolveWikiTarget(pages, cur, raw, 'wikilink'),
    [pages],
  )

  const pageQ = useQuery({
    queryKey: ['wiki-page', project?.id ?? 'global', vaultId, activePath],
    queryFn: () => api<FullPage>(`/api/wiki/page?${buildWikiPageParams({ vaultId, path: activePath, projectId: project?.id })}`),
    enabled: Boolean(vaultId && activePath && mode === 'read'),
  })

  const folderLabels = useMemo(() => buildFolderLabels(state.projects, lang, pages), [state.projects, lang, pages])
  const folderOptions = useMemo(
    () => extractFolderOptions(pages, folderLabels, lang, defaultFolder ? [defaultFolder] : undefined),
    [pages, folderLabels, lang, defaultFolder],
  )
  const topLevelFolders = useMemo(() => extractTopLevelFolders(pages), [pages])

  const guardUnsaved = (action: () => void) => {
    if (mode !== 'edit' || !editorDirty) { action(); return }
    ask({
      title: tr('未保存的修改'), desc: tr('未保存的编辑内容将被丢弃，确认离开？'), label: tr('放弃编辑'), danger: true,
      run: () => { setEditorDirty(false); setEditTarget(null); action() },
    })
  }

  const openPage = (path: string) => guardUnsaved(() => { setEditTarget(null); setActivePath(path); setMode('read'); setPickerOpen(false) })
  const openHome = () => guardUnsaved(() => { setEditTarget(null); setMode('home'); setPickerOpen(false) })
  const openGraph = (focusPath?: string) => guardUnsaved(() => {
    setEditTarget(null)
    setGraphFocus(focusPath ? { path: focusPath, scope: 'local' } : { scope: 'global' })
    setMode('graph')
    setPickerOpen(false)
  })
  const editPageFromGraph = async (path: string) => {
    if (!vault || readOnly) return
    try {
      const full = await qc.fetchQuery({
        queryKey: ['wiki-page', project?.id ?? 'global', vault.id, path],
        queryFn: () => api<FullPage>(`/api/wiki/page?${buildWikiPageParams({ vaultId: vault.id, path, projectId: project?.id })}`),
      })
      setActivePath(full.path)
      setEditTarget({ path: full.path, title: full.title, page: full })
      setEditorDirty(false)
      setMode('edit')
    } catch (err) { toast(err as Error) }
  }

  const openCreateDialog = (prefill?: string) => guardUnsaved(() => {
    const initial = prefill !== undefined ? prefill : defaultFolder
    const hasOpt = folderOptions.some((o) => o.value === initial)
    setPathDlg({
      kind: 'create', title: '', folder: hasOpt ? initial : initial ? NEW_FOLDER_VAL : '',
      customFolder: hasOpt ? '' : initial, slug: '', editSlug: false, busy: false, err: null,
    })
    setPickerOpen(false)
  })

  const openMoveDialog = (p: FullPage) => {
    const parts = p.path.split('/'), dir = parts.slice(0, -1).join('/'), file = parts[parts.length - 1] ?? ''
    const hasOpt = folderOptions.some((o) => o.value === dir)
    setPathDlg({
      kind: 'move', page: p, folder: hasOpt ? dir : dir ? NEW_FOLDER_VAL : '',
      customFolder: hasOpt ? '' : dir, slug: file.replace(/\.md$/i, ''), busy: false, err: null,
    })
  }

  const dlgFolder = pathDlg ? (pathDlg.folder === NEW_FOLDER_VAL ? pathDlg.customFolder.trim() : pathDlg.folder) : ''
  const resolvedDlgPath = pathDlg
    ? buildPagePath(
        dlgFolder,
        pathDlg.kind === 'create'
          ? (pathDlg.editSlug && pathDlg.slug.trim() ? pathDlg.slug.trim() : pathDlg.title.trim() || 'untitled')
          : (pathDlg.slug.trim() || 'untitled'),
      )
    : ''

  const submitPathDialog = async () => {
    if (!pathDlg || !vault) return
    if (pathDlg.kind === 'create') {
      if (!pathDlg.title.trim()) return
      setEditTarget({ path: resolvedDlgPath, title: pathDlg.title.trim() })
      setActivePath(resolvedDlgPath); setEditorDirty(false); setPathDlg(null); setMode('edit')
      return
    }
    if (resolvedDlgPath === pathDlg.page.path) { setPathDlg(null); return }
    setPathDlg({ ...pathDlg, busy: true, err: null })
    try {
      const oldPath = pathDlg.page.path
      await api('/api/wiki/page/move', {
        vault_id: vault.id, from_path: oldPath, to_path: resolvedDlgPath,
        base_commit: pathDlg.page.commit, ...(project ? { project: project.id } : {}),
      })
      toast({ title: t('已移动页面', 'Page moved'), tone: 'success' })
      const scopeKey = project?.id ?? 'global'
      qc.removeQueries({ queryKey: ['wiki-page', scopeKey, vault.id, oldPath] })
      qc.removeQueries({ queryKey: ['wiki-page', scopeKey, vault.id, resolvedDlgPath] })
      setPathDlg(null); setActivePath(resolvedDlgPath); setMode('read')
      await invalidateWikiLists()
    } catch (err) {
      setPathDlg((p) => (p && p.kind === 'move' ? { ...p, busy: false, err: (err as Error).message } : p))
    }
  }

  const confirmDeletePage = (p: FullPage) => {
    if (!vault || readOnly) return
    ask({
      title: t('删除页面', 'Delete page'),
      desc: t('确认删除「{0}」？页面会从当前目录移除，Git 历史仍保留可恢复记录。', 'Delete “{0}”? The page is removed from HEAD while Git history remains recoverable.', p.title),
      label: t('删除页面', 'Delete page'), danger: true,
      run: async () => {
        await api('/api/wiki/page/delete', {
          vault_id: vault.id, path: p.path,
          ...(p.content_sha256 ? { base_content_sha256: p.content_sha256 } : {}),
          base_commit: p.commit, ...(project ? { project: project.id } : {}),
        })
        toast({ title: t('已删除页面', 'Page deleted'), tone: 'success' })
        qc.removeQueries({ queryKey: ['wiki-page', project?.id ?? 'global', vault.id, p.path] })
        setActivePath(''); setMode('home')
        await invalidateWikiLists()
      },
    })
  }

  const syncVault = async () => {
    if (!vault) return
    if (!vault.remote) { await invalidateWiki(); return }
    setSyncBusy(true)
    try {
      const r = await api<{ state?: string; status?: string }>('/api/wiki/sync', { vault_id: vault.id })
      const st = r?.state ?? r?.status ?? 'current'
      toast({ title: st === 'pushed' ? tr('已推送本地提交') : st === 'pulled' ? tr('已更新本地版本') : tr('与远端一致'), tone: 'success' })
      await invalidateWiki()
    } catch (err) { toast(err as Error) } finally { setSyncBusy(false) }
  }

  const runLint = async () => {
    if (!vault) return
    setLintBusy(true)
    try {
      const qs = new URLSearchParams({ vault_id: vault.id, ...(project ? { project: project.id } : {}) })
      const r = await api<{ scanned?: number; issues?: unknown[] }>(`/api/wiki/lint?${qs}`)
      const issues = normalizeLintIssues(r?.issues)
      setLintResult({ scanned: r?.scanned ?? pages.length, issues })
      toast({
        title: issues.length ? t('巡检发现 {0} 项待处理问题', 'Health check found {0} issue(s)', issues.length) : tr('未发现断链、过期页或冲突标记。'),
        tone: issues.length ? 'warning' : 'success',
      })
    } catch (err) { toast(err as Error) } finally { setLintBusy(false) }
  }

  const vaultSelectOptions = useMemo<SelectOption[]>(() => vaults.map((v) => ({ value: v.id, label: v.name, description: v.branch })), [vaults])
  const folderSelectOptions = useMemo<SelectOption[]>(
    () => [...folderOptions.map((o) => ({ value: o.value, label: o.label })), { value: NEW_FOLDER_VAL, label: t('新建目录…', 'New folder…') }],
    [folderOptions, lang, trLabel],
  )

  const treeItems = useMemo<FolderTreeItem[]>(() => pages.map((p) => {
    const resident = Boolean(p.always_load || p.loading === 'resident')
    return {
      id: p.path, path: p.path, label: (p.status === 'deprecated' ? tr('已废弃 · ') : '') + p.title,
      meta: p.summary, deprecated: p.status === 'deprecated',
      badge: resident || p.stale ? (
        <span className="inline-flex items-center gap-1">
          {resident && <Tooltip content={t('AI 自动加载', 'AI auto-load')}><span className="inline-flex text-status-info-fg"><Sparkles className="h-3 w-3" aria-hidden="true" /></span></Tooltip>}
          {p.stale && <Tooltip content={t('需复核', 'Review due')}><span className="inline-flex text-status-warning-fg"><Clock className="h-3 w-3" aria-hidden="true" /></span></Tooltip>}
        </span>
      ) : undefined,
    }
  }), [pages, tr, lang, trLabel])

  const activeSummary = pages.find((p) => p.path === activePath)
  const renderSidebar = (inSheet: boolean) => (
    <div className="flex flex-col gap-2.5">
      {vault && (
        <div className="flex items-center gap-1">
          {vaults.length > 1 ? (
            <div className="min-w-0 flex-1">
              <Select
                size="sm" ariaLabel={tr('选择知识库')} value={vault.id} options={vaultSelectOptions}
                onValueChange={(nextId) => guardUnsaved(() => { setVaultId(nextId); setActivePath(''); setMode('home'); setLintResult(null) })}
              />
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
              <span className="truncate text-ui font-semibold text-content">{vault.name}</span>
              <StatusDot tone={vault.remote ? 'ok' : 'muted'} label={vault.remote ? t('已连接', 'Synced') : t('本地', 'Local')} />
            </div>
          )}
          <Tooltip content={t('知识库设置', 'Vault settings')}>
            <Button size="icon" variant="ghost" aria-label={t('知识库设置', 'Vault settings')} onClick={() => { setPickerOpen(false); setManageOpen(true) }}>
              <Settings className={ICO} aria-hidden="true" />
            </Button>
          </Tooltip>
          {!inSheet && (
            <Tooltip content={t('收起目录', 'Hide sidebar')}>
              <Button size="icon" variant="ghost" aria-label={t('收起目录', 'Hide sidebar')} onClick={() => setSidebarOpen(false)}>
                <PanelLeftClose className={ICO} aria-hidden="true" />
              </Button>
            </Tooltip>
          )}
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <Button size="sm" active={mode === 'home'} className="flex-1 justify-start" onClick={openHome}>
          <Home className={ICO} aria-hidden="true" /><span>{t('首页总览', 'Home')}</span>
        </Button>
        {!readOnly && <Button size="sm" variant="primary" onClick={() => openCreateDialog()}><Plus className={ICO} aria-hidden="true" /><span>{tr('新建')}</span></Button>}
      </div>
      <div className="relative flex items-center">
        <Search className={`pointer-events-none absolute left-2.5 ${ICO} text-content-tertiary`} aria-hidden="true" />
        <input
          type="search" value={treeSearch} onChange={(e) => setTreeSearch(e.target.value)}
          aria-label={tr('搜索知识库')} placeholder={t('搜索标题、标签或正文…', 'Filter pages…')}
          className={cn(INPUT_CLS, 'w-full pl-8 pr-7 [@media(pointer:coarse)]:pr-11')}
        />
        {treeSearch && <button type="button" aria-label={tr('清空')} onClick={() => setTreeSearch('')} className={CLEAR_BTN_CLS}><X className={ICO} aria-hidden="true" /></button>}
      </div>
      <div className={cn('overflow-y-auto overscroll-contain', inSheet ? 'max-h-[60dvh]' : 'max-h-[calc(100dvh-290px)]')}>
        {pagesQ.isLoading ? <SkeletonCard rows={4} />
          : pagesQ.error ? <ErrorState message={(pagesQ.error as Error).message} onRetry={() => void pagesQ.refetch()} />
            : (
              <Suspense fallback={<SkeletonCard rows={4} />}>
                <FolderTree
                  items={treeItems} activeId={mode === 'read' || mode === 'edit' ? activePath : null}
                  onSelect={(item) => openPage(item.path)} query={treeSearch} folderLabels={folderLabels} pinnedPaths={PINNED_WIKI_PATHS}
                  ariaLabel={tr('目录树')} emptyText={treeSearch ? tr('未找到匹配的页面。') : tr('当前目录下还没有页面。')}
                />
              </Suspense>
            )}
      </div>
      <div className="flex items-center justify-between gap-1 border-t border-border-subtle pt-2">
        <Button size="sm" variant="ghost" active={mode === 'graph'} onClick={() => openGraph()}><Network className={ICO} aria-hidden="true" /><span>{t('知识图谱', 'Graph')}</span></Button>
        <Menu align="end" side="top" trigger={<Button size="icon" variant="ghost" aria-label={t('目录选项', 'Tree options')}><Ellipsis className={ICO} aria-hidden="true" /></Button>}>
          <MenuItem icon={inclDep ? <Check className={ICO} /> : undefined} onSelect={() => setInclDep((prev) => !prev)}>{t('包含历史废弃页', 'Include deprecated pages')}</MenuItem>
          <MenuSeparator />
          <MenuItem icon={<RefreshCw className={ICO} />} onSelect={() => void syncVault()}>{vault?.remote ? t('同步远端', 'Sync remote') : tr('刷新')}</MenuItem>
          <MenuItem icon={<Settings className={ICO} />} onSelect={() => { setPickerOpen(false); setManageOpen(true) }}>{t('知识库设置', 'Vault settings')}</MenuItem>
        </Menu>
      </div>
    </div>
  )

  return (
    <div className={cn('@container mx-auto flex w-full max-w-[1440px] flex-col gap-3.5', compact ? 'px-2 py-3' : 'px-4 py-4 sm:px-6')}>
      {(project || !sidebarOpen) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {!compact && vault && !sidebarOpen && (
              <Button size="sm" variant="ghost" className="hidden @[760px]:inline-flex" aria-label={t('展开目录', 'Show sidebar')} onClick={() => setSidebarOpen(true)}>
                <PanelLeftOpen className={ICO} aria-hidden="true" /><span>{t('展开目录', 'Show tree')}</span>
              </Button>
            )}
            {project && (
              <div className="flex items-center gap-1.5 text-subtitle font-semibold text-content">
                <BookOpen className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                <span>{tr('项目知识')}</span>
                {readOnly && <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>}
              </div>
            )}
          </div>
          {project && (
            <Button size="sm" onClick={() => navigateGlobal('wiki')}>
              <span>{t('在全局知识库查看', 'Open global wiki')}</span>
              <ArrowUpRight className={ICO} aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {vaultsQ.isLoading ? <SkeletonCard rows={4} />
        : vaultsQ.error ? <ErrorState message={(vaultsQ.error as Error).message} onRetry={() => void vaultsQ.refetch()} />
          : !vault ? (
            <EmptyState
              icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
              title={tr('连接 Git 仓库，开始整理知识')}
              description={t(
                '从已有仓库读取 Markdown，或在主机建立本地知识库。AI 助手会自动检索并维护项目知识。',
                'Read Markdown from an existing Git repo or create a local vault on Host. AI assistants automatically search and maintain project knowledge.',
              )}
              action={<Button variant="primary" size="sm" onClick={() => setManageOpen(true)}><Settings className={ICO} aria-hidden="true" /><span>{t('知识库设置', 'Vault settings')}</span></Button>}
            />
          ) : (
            <>
              <div className={cn('flex items-center gap-2', !compact && '@[760px]:hidden')}>
                <button type="button" onClick={() => setPickerOpen(true)} className={PICKER_CLS}>
                  <span className="flex min-w-0 items-center gap-2">
                    <FolderTreeIcon className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                    <span className="truncate font-medium">{mode === 'home' ? t('首页总览', 'Home') : (activeSummary?.title || activePath || tr('目录树'))}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-caption text-content-secondary tabular">
                    <span>{tr('{0} 页', pages.length)}</span><ChevronDown className={ICO} aria-hidden="true" />
                  </span>
                </button>
              </div>

              <div className={cn('grid grid-cols-1 gap-4 items-start', !compact && sidebarOpen && '@[760px]:grid-cols-[260px_minmax(0,1fr)]')}>
                {!compact && sidebarOpen && (
                  <aside
                    aria-label={tr('目录树')}
                    className="hidden @[760px]:flex flex-col rounded-card border border-border bg-rail p-3 sticky top-4 max-h-[calc(100dvh-120px)] overflow-y-auto"
                  >
                    {renderSidebar(false)}
                  </aside>
                )}

                <main className="min-w-0">
                  {mode === 'graph' ? (
                    <div className="rounded-card border border-border bg-card p-4 sm:p-5">
                      <Suspense fallback={<LoadingState />}>
                        <WikiGraph
                          pages={pages}
                          activePath={activePath}
                          onSelectPage={openPage}
                          onEditPage={readOnly ? undefined : (p) => void editPageFromGraph(p)}
                          resolveTarget={resolveGraphTarget}
                          vault={vault}
                          projects={state.projects}
                          currentProject={project}
                          folderLabels={folderLabels}
                          readOnly={readOnly}
                          initialFocusPath={graphFocus.path}
                          initialScope={graphFocus.scope}
                        />
                      </Suspense>
                    </div>
                  ) : mode === 'edit' && editTarget && !readOnly ? (
                    <div className="rounded-card border border-border bg-card p-4 sm:p-6">
                      <WikiPageEditor
                        key={`${vault.id}:${editTarget.path}:${editTarget.page?.commit ?? 'new'}`}
                        vault={vault} page={editTarget.page} targetPath={editTarget.path} initialTitle={editTarget.title}
                        allPages={pages} folderLabels={folderLabels} project={project} projects={state.projects} onDirtyChange={setEditorDirty}
                        onCancel={() => guardUnsaved(() => { setEditTarget(null); setEditorDirty(false); setMode(editTarget.page ? 'read' : 'home') })}
                        onSaved={async (savedPath, status) => {
                          setEditTarget(null); setEditorDirty(false); setActivePath(savedPath)
                          if (status === 'deprecated') setInclDep(true)
                          setMode('read')
                          await invalidateWiki()
                        }}
                      />
                    </div>
                  ) : mode === 'home' || !activePath ? (
                    <WikiHomeView
                      vault={vault} pages={pages} projects={state.projects} folderLabels={folderLabels}
                      project={project} readOnly={readOnly} includeDeprecated={inclDep}
                      syncBusy={syncBusy} lintBusy={lintBusy} lintResult={lintResult}
                      onSelectPage={openPage} onCreatePage={(f) => openCreateDialog(f)}
                      onSync={() => void syncVault()} onRunLint={() => void runLint()}
                      onOpenManage={() => setManageOpen(true)} onOpenGraph={() => openGraph()}
                    />
                  ) : pageQ.isLoading ? (
                    <div className="rounded-card border border-border bg-card p-6"><LoadingState label={tr('正在读取页面…')} /></div>
                  ) : pageQ.error ? (
                    <ErrorState message={(pageQ.error as Error).message} onRetry={() => void pageQ.refetch()} />
                  ) : pageQ.data ? (
                    <div className="rounded-card border border-border bg-card p-4 sm:p-6">
                      <WikiPageReader
                        vault={vault} page={pageQ.data} allPages={pages} folderLabels={folderLabels}
                        project={project} projects={state.projects} readOnly={readOnly} compact={compact}
                        onSelectPath={openPage} onGoHome={openHome}
                        onEdit={(p) => { if (!readOnly) { setEditTarget({ path: p.path, title: p.title, page: p }); setEditorDirty(false); setMode('edit') } }}
                        onMove={openMoveDialog} onDelete={confirmDeletePage} onOpenGraph={(p) => openGraph(p)}
                        onReverted={async () => { await invalidateWiki() }}
                      />
                    </div>
                  ) : null}
                </main>
              </div>
            </>
          )}

      <Sheet
        open={pickerOpen} onOpenChange={setPickerOpen} widthClass="sm:w-[min(360px,92vw)]"
        title={vault?.name || tr('目录树')} description={vault ? `${vault.branch} · ${tr('{0} 页', pages.length)}` : undefined}
      >
        {renderSidebar(true)}
      </Sheet>

      <Dialog
        open={Boolean(pathDlg)} onOpenChange={(o) => { if (!o) setPathDlg(null) }} error={pathDlg?.err}
        title={pathDlg?.kind === 'move' ? t('移动 / 重命名', 'Move / Rename') : tr('新建页面')}
        description={pathDlg?.kind === 'move' ? pathDlg.page.title : t('输入标题并选择所属目录，无需手写 Markdown 路径。', 'Enter a title and choose a folder — no manual .md path needed.')}
        footer={(
          <>
            <Button disabled={pathDlg?.busy} onClick={() => setPathDlg(null)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={pathDlg?.busy || (pathDlg?.kind === 'create' ? !pathDlg.title.trim() : !pathDlg?.slug.trim())} onClick={() => void submitPathDialog()}>
              {pathDlg?.kind === 'move' ? t('确认移动', 'Move page') : t('开始编写', 'Start writing')}
            </Button>
          </>
        )}
      >
        {pathDlg && (
          <div className="flex flex-col gap-3">
            {pathDlg.kind === 'create' && (
              <Field label={t('页面标题', 'Page title')}>
                <input
                  autoFocus value={pathDlg.title} placeholder={t('例如：服务部署指南', 'e.g. Deployment Runbook')} className={INPUT_CLS}
                  onChange={(e) => setPathDlg((p) => (p && p.kind === 'create' ? { ...p, title: e.target.value } : p))}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !isImeEvent(e) && pathDlg.title.trim()) void submitPathDialog() }}
                />
              </Field>
            )}
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{pathDlg.kind === 'move' ? t('目标目录', 'Destination folder') : t('所属空间 / 目录', 'Space / Folder')}</span>
              <Select
                ariaLabel={pathDlg.kind === 'move' ? t('目标目录', 'Destination folder') : t('所属空间 / 目录', 'Space / Folder')}
                value={pathDlg.folder} options={folderSelectOptions}
                onValueChange={(v) => setPathDlg((p) => (p ? { ...p, folder: v } : p))}
              />
            </div>
            {pathDlg.folder === NEW_FOLDER_VAL && (
              <Field label={t('新目录名称', 'New folder name')}>
                <input
                  value={pathDlg.customFolder} placeholder={t('例如：playbooks 或 ty-cluster', 'e.g. playbooks')}
                  onChange={(e) => setPathDlg((p) => (p ? { ...p, customFolder: e.target.value } : p))}
                  className={cn(INPUT_CLS, 'font-code text-caption')}
                />
              </Field>
            )}
            {(pathDlg.kind === 'move' || pathDlg.editSlug) && (
              <Field label={pathDlg.kind === 'move' ? t('文件名', 'File name') : t('自定义文件名', 'Custom filename')}>
                <input
                  value={pathDlg.slug} placeholder="my-page" className={cn(INPUT_CLS, 'font-code text-caption')}
                  onChange={(e) => setPathDlg((p) => (p ? { ...p, slug: e.target.value } : p))}
                />
              </Field>
            )}
            <div className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-rail/60 px-3 py-2 text-caption">
              <span className="min-w-0 truncate text-content-secondary">
                {pathDlg.kind === 'move' ? t('目标路径：', 'Target path: ') : t('文件路径：', 'Path: ')}
                <code translate="no" className="font-code text-content">{resolvedDlgPath}</code>
              </span>
              {pathDlg.kind === 'create' && (
                <button
                  type="button" className="shrink-0 text-caption font-medium text-accent hover:underline cursor-pointer"
                  onClick={() => setPathDlg((p) => (p && p.kind === 'create' ? { ...p, editSlug: !p.editSlug, slug: p.slug || slugifyTitle(p.title) } : p))}
                >
                  {pathDlg.editSlug ? t('自动生成', 'Auto') : t('自定义文件名', 'Custom slug')}
                </button>
              )}
            </div>
          </div>
        )}
      </Dialog>

      <WikiVaultManageSheet
        open={manageOpen} onOpenChange={setManageOpen} vaults={vaults} activeVaultId={vaultId}
        projects={state.projects} suggestedFolders={topLevelFolders} pages={pages} folderLabels={folderLabels}
        onSelectVault={(nextId) => { setVaultId(nextId); setActivePath(''); setMode('home') }}
        onSelectPage={(vid, path) => { setVaultId(vid); setActivePath(path); setMode('read') }}
        onRefresh={async () => { await invalidateWiki() }}
      />

      {confirmDialog}
    </div>
  )
}

export default WikiWorkspace
